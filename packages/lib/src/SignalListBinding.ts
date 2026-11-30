import type BaseObject from "sap/ui/base/Object";
import ClientListBinding from "sap/ui/model/ClientListBinding";
import ChangeReason from "sap/ui/model/ChangeReason";
import type Context from "sap/ui/model/Context";
import deepEqual from "sap/base/util/deepEqual";
import deepExtend from "sap/base/util/deepExtend";
import extend from "sap/base/util/extend";
import { Signal } from "signal-polyfill";
import type SignalModel from "./SignalModel";
import { cancelFlush, flushNow, isQueued, deliverOne } from "./FlushQueue";

// Runtime properties/methods not exposed by @openui5/types.
// getResolvedPath, isRelative are on the public API and don't need casting.
type ListBindingInternal = ClientListBinding & {
  oList: unknown[] | Record<string, unknown>;
  aIndices: (number | string)[];
  iLength: number;
  bUseExtendedChangeDetection: boolean;
  bDetectUpdates: boolean;
  aLastContexts: Context[] | undefined;
  aLastContextData: unknown[] | undefined;
  iLastStartIndex: number | undefined;
  iLastLength: number | undefined;
  sPath: string;
  oContext: Context | undefined;
  bSuspended: boolean;
  bIgnoreSuspend: boolean;
  updateIndices(): void;
  applyFilter(): void;
  applySort(): void;
  _getLength(): number;
  _getContexts(startIndex?: number, length?: number): Context[];
  getContextData(context: Context): string;
  _fireChange(params: { reason: string }): void;
};

/**
 * Casts to an internal type that includes UI5 runtime properties not exposed
 * by `@openui5/types` (e.g. `oList`, `bSuspended`, `_fireChange`).
 */
function asInternal(self: SignalListBinding): ListBindingInternal {
  return self as unknown as ListBindingInternal;
}

/** The model's row that a row of a list is a copy of (see holdOwnRows) */
const copyOf = new WeakMap<object, object>();
/** The row the list held before it took that copy */
const heldBefore = new WeakMap<object, unknown>();
/** Rows a copy does not render: a key that holds undefined, a class instance */
const notCopied = new WeakSet<object>();

/**
 * For a list whose rows are equal to the model's but other objects: the rows it holds may
 * live on elsewhere in the data (rows that changed places) and change there. Each such row
 * is replaced by a copy of the model's row, as JSONModel's list holds a row that is not the
 * model's: it notices the next change in that row, and in no other.
 */
function holdOwnRows(
  held: unknown[] | Record<string, unknown>,
  rows: unknown[] | Record<string, unknown>,
): void {
  const mine = held as Record<string, unknown>;
  const theirs = rows as Record<string, unknown>;
  for (const key in theirs) {
    const row = theirs[key];
    const old = mine[key];
    if (old === row || typeof row !== "object" || row === null) continue;
    const copied = typeof old === "object" && old !== null && copyOf.has(old);
    if (copied && copyOf.get(old as object) === row) continue;
    // The row it held is the model's again (an undo): that one, as JSONModel's list
    const before = copied ? heldBefore.get(old as object) : old;
    if (before === row) {
      mine[key] = row;
      continue;
    }
    // Another equal object again (data that is polled): the copy is one of that as well
    if (copied) {
      copyOf.set(old as object, row);
      continue;
    }
    if (notCopied.has(row)) continue;
    const copy = deepExtend(Array.isArray(row) ? [] : {}, row) as object;
    if (!deepEqual(copy, row)) {
      notCopied.add(row);
      continue;
    }
    copyOf.set(copy, row);
    heldBefore.set(copy, before);
    mine[key] = copy;
  }
}

/**
 * List binding that subscribes to a signal for push-based change notification.
 * Reuses ClientListBinding's filter/sort/extended-change-detection.
 *
 * @namespace ui5.model.signal
 * @since 0.1.0
 */
export default class SignalListBinding extends ClientListBinding {
  declare oModel: SignalModel;
  /** Flush delivery order assigned in addBinding(). @internal */
  _order = 0;
  private _watchedComputed: Signal.Computed<unknown> | null = null;
  private _subscribedPath: string | null = null;
  /** The path of the rows with a slash, "" while not subscribed. @internal */
  _below = "";
  /**
   * A merge reached this list since the last update(). JSONModel then compares with the
   * rows from before the merge, so it notices the next change in a row.
   */
  private _merged = false;
  /**
   * A merge changed a value below this list. Set by `MergeEngine` and `_onRowChange`.
   *
   * @internal
   */
  _rowChanged = false;
  /** Like _merged, but only until the bindings were updated after the merge */
  private _mergedNow = false;
  /** Row key when a single-row mergeProperty reached this list; null when the whole list was merged */
  private _mergedRow: string | null = null;
  /** Counts the merges, so that the end of one does not take the mark of a later one */
  private _merges = 0;
  /** A change event is owed for rows that were taken ahead of a merge (see _beforeMerge) */
  private _owed = false;
  /** The rows are to be copied again at the next check (see _missedMerge) */
  private _missed = false;
  /** The rows are a copy of the model's (see _copyRows), taken since the last update() */
  private _ownRows = false;
  /** The rows as they were before _onRowChange() copied them in the merge that is running */
  private _sharedRows?: unknown[] | Record<string, unknown>;

  /**
   * A merge is about to take place. A write from before it that the list has not been told
   * of is taken now, as JSONModel's list has it by then: what the merge does is then seen
   * against the rows of that write. The change event follows with the queued update.
   * Used by SignalModel, not part of the public API.
   *
   * @internal
   */
  _beforeMerge(): void {
    const internal = asInternal(this);
    if (internal.bUseExtendedChangeDetection || internal.bSuspended || !isQueued(this)) return;
    const list = this.oModel._getObject(internal.sPath, internal.oContext) || [];
    if (deepEqual(internal.oList, list) && !(this._merged && this._rowChanged)) return;
    this.update();
    this._owed = true;
  }

  /**
   * A merge at `path` took place. JSONModel's merge rebuilds the merged data, so the row
   * objects a list binding holds are no longer the model's, and it notices the next change
   * in a row. Here rows are merged in place, so the binding has to be told.
   * Used by SignalModel, not part of the public API.
   *
   * @param path - Resolved root path of the merge.
   * @param sharedCopies - Per-merge cache so multiple non-suspended list bindings on the
   *   same path share one read-only pre-merge row copy.
   * @internal
   */
  _onMerge(path: string, sharedCopies?: Map<string, unknown[] | Record<string, unknown>>): void {
    const own = this._subscribedPath;
    if (!own) return;
    const below = this._below;
    const wholeList = path === "/" || path === own || own.startsWith(`${path}/`);
    const singleRow = !wholeList && path.startsWith(below) && !path.includes("/", below.length);
    const reached = wholeList || singleRow;
    const internal = asInternal(this);
    const shared = this._sharedRows;
    this._sharedRows = undefined;
    if (!reached) {
      // A change the merge made below a row counts only with a merge that reaches the list
      if (!this._merged) this._rowChanged = false;
      if (shared) {
        internal.oList = shared;
        this._ownRows = false;
      }
      return;
    }
    if (!internal.bUseExtendedChangeDetection && !this._merged && !this._rowChanged) {
      this._copyRows(internal.bSuspended ? undefined : sharedCopies);
    }
    this._merged = true;
    if (wholeList) {
      this._mergedNow = true;
      this._mergedRow = null;
    } else {
      const rowKey = path.slice(below.length);
      if (this._mergedNow || (this._mergedRow !== null && this._mergedRow !== rowKey)) {
        this._mergedNow = true;
        this._mergedRow = null;
      } else {
        this._mergedRow = rowKey;
      }
    }
    const merge = ++this._merges;
    // Until the bindings were updated after the merge. Two hops, so that an update queued
    // later in this task still runs first. A list suspended by then is checked at resume().
    queueMicrotask(() =>
      queueMicrotask(() => {
        if (merge === this._merges && !internal.bSuspended) {
          this._mergedNow = false;
          this._mergedRow = null;
        }
      }),
    );
  }

  /**
   * The list shares its rows with the model, so its comparison is blind to a change in a
   * row. JSONModel's list is left with the rows from before the merge: give this one its
   * own rows too. They stay until the next update(), also over further merges.
   */
  private _copyRows(sharedCopies?: Map<string, unknown[] | Record<string, unknown>>): void {
    if (this._ownRows) return;
    const internal = asInternal(this);
    const key = this._subscribedPath;
    if (sharedCopies && key) {
      const existing = sharedCopies.get(key);
      if (existing) {
        internal.oList = existing;
        this._ownRows = true;
        return;
      }
    }
    const rows = internal.oList;
    const copy = deepExtend(Array.isArray(rows) ? [] : {}, rows) as
      | unknown[]
      | Record<string, unknown>;
    // The copy leaves out a hole at the end
    if (Array.isArray(rows)) (copy as unknown[]).length = rows.length;
    if (sharedCopies && key) sharedCopies.set(key, copy);
    internal.oList = copy;
    this._ownRows = true;
  }

  /**
   * A merge is about to change a value below this list. Used by `MergeEngine`, not part of
   * the public API.
   *
   * @internal
   */
  _onRowChange(): void {
    const internal = asInternal(this);
    if (internal.bSuspended && !internal.bUseExtendedChangeDetection) {
      // Compared at resume() only, and as in JSONModel with the rows from before: a change
      // that a later merge takes back is none
      if (!this._ownRows) this._sharedRows = internal.oList;
      this._copyRows();
    } else {
      this._rowChanged = true;
    }
  }

  /**
   * Whether `path` is below this list. Used by `MergeEngine`, not part of the public API.
   *
   * @internal
   */
  _isAbove(path: string): boolean {
    return path.startsWith(this._below);
  }

  /** As in JSONModel, a write from before is told before the binding is suspended. */
  override suspend(): void {
    if (cancelFlush(this)) deliverOne(() => this.checkUpdate());
    super.suspend();
  }

  /** @since 0.1.0 */
  update(): void {
    const internal = asInternal(this);
    this._merged = this._rowChanged = this._ownRows = this._owed = this._missed = false;
    this._sharedRows = undefined;
    const list = this.oModel._getObject(internal.sPath, internal.oContext);
    if (list) {
      // Copied with the functions JSONListBinding uses
      if (Array.isArray(list)) {
        internal.oList = internal.bUseExtendedChangeDetection
          ? (deepExtend([], list) as unknown[])
          : list.slice();
      } else {
        internal.oList = (internal.bUseExtendedChangeDetection ? deepExtend : extend)(
          {},
          list,
        ) as Record<string, unknown>;
      }
      this.updateIndices();
      internal.applyFilter();
      internal.applySort();
      internal.iLength = internal._getLength();
    } else {
      internal.oList = [];
      internal.aIndices = [];
      internal.iLength = 0;
    }
  }

  /**
   * Override ClientListBinding.updateIndices to handle both arrays and objects.
   * ClientListBinding only handles arrays (numeric indices). JSONListBinding
   * overrides this to also handle objects (string keys via for...in).
   *
   * @since 0.1.0
   */
  updateIndices(): void {
    const internal = asInternal(this);
    internal.aIndices = [];
    if (Array.isArray(internal.oList)) {
      for (let i = 0; i < internal.oList.length; i++) {
        internal.aIndices.push(i);
      }
    } else {
      for (const key in internal.oList) {
        internal.aIndices.push(key);
      }
    }
  }

  /**
   * @param forceUpdate - Whether to force a change event regardless of suspension state.
   * @since 0.1.0
   */
  checkUpdate(forceUpdate?: boolean): void {
    const internal = asInternal(this);
    if (internal.bSuspended && !internal.bIgnoreSuspend && !forceUpdate) {
      return;
    }

    const list = (this.oModel._getObject(internal.sPath, internal.oContext) || []) as
      | unknown[]
      | Record<string, unknown>;

    if (!internal.bUseExtendedChangeDetection) {
      // A merge that changed a row did so in place, where the comparison cannot see it
      const missed = this._missed;
      const owed = this._owed;
      this._missed = this._owed = false;
      // A merge that changed a row did so in place, where the comparison cannot see it,
      // unless the rows are a copy from before
      const inPlace = this._merged && this._rowChanged && !this._ownRows;
      if (!deepEqual(internal.oList, list) || inPlace || forceUpdate) {
        this.update();
        if (missed) {
          // As after a merge it was told of: its own rows, so that it notices the next
          // change in a row, which JSONModel's list does with its rows from before
          this._copyRows();
          this._merged = true;
        }
        internal._fireChange({ reason: ChangeReason.Change });
      } else {
        if (!this._ownRows) holdOwnRows(internal.oList, list);
        if (owed) internal._fireChange({ reason: ChangeReason.Change });
      }
      return;
    }

    let changeDetected = (internal.oList as unknown[]).length !== (list as unknown[]).length;
    if (!deepEqual(internal.oList, list)) {
      // Where the key of a row is an object (e.g. the row itself), JSONModel compares by
      // identity, and its merge replaces the merged rows (whole list for setData, one row
      // for a single-row mergeProperty).
      if (!internal.bDetectUpdates && internal.aLastContextData) {
        if (this._mergedNow) {
          changeDetected ||= internal.aLastContextData.some(
            (key) => typeof key === "object" && key !== null,
          );
        } else if (this._mergedRow !== null && internal.aLastContexts) {
          const rowPath = `${this._below}${this._mergedRow}`;
          const idx = internal.aLastContexts.findIndex((ctx) => ctx.getPath() === rowPath);
          if (idx >= 0) {
            const key = internal.aLastContextData[idx];
            changeDetected ||= typeof key === "object" && key !== null;
          }
        }
      }
      this.update();
    }

    this._mergedNow = false;
    this._mergedRow = null;

    const contexts = internal._getContexts(internal.iLastStartIndex, internal.iLastLength);
    if (internal.aLastContexts) {
      if (internal.aLastContexts.length !== contexts.length) {
        changeDetected = true;
      } else if (internal.aLastContextData) {
        for (let i = 0; i < internal.aLastContextData.length; i++) {
          if (internal.getContextData(contexts[i]) !== internal.aLastContextData[i]) {
            changeDetected = true;
            break;
          }
        }
      }
    } else {
      changeDetected = true;
    }

    if (changeDetected || forceUpdate) {
      internal._fireChange({ reason: ChangeReason.Change });
    }
  }

  /**
   * Checks the binding against the data, as in JSONModel. The data may have changed without
   * the model, so the signals at the binding's path and below it are brought in line first;
   * otherwise a later write of the value they still hold would be no change.
   *
   * @param forceUpdate - Whether to fire a change event regardless of value comparison.
   */
  override refresh(forceUpdate?: boolean): void {
    // As JSONModel: a suspended binding does nothing unless forced
    if (this.isSuspended() && !forceUpdate) return;
    // Cancel this binding before flushing when forced so it fires once (in super.refresh)
    // instead of twice (once in flushNow and once in super.refresh)
    if (forceUpdate) cancelFlush(this);
    // As filter(): queued writes of other bindings are told before this refresh fires
    flushNow(this.oModel);
    if (this._subscribedPath) {
      this.oModel._syncSignals(this._subscribedPath);
      // The check below covers this binding: a queued update would be a second event
      cancelFlush(this);
    }
    super.refresh(forceUpdate);
  }

  /** Whether the model holds the binding: it has a change handler. @internal */
  _held = false;
  /** The model's count of writes when the binding last heard of them. @internal */
  _seenWrites = 0;
  /** The model's count of merges when the binding last heard of them. @internal */
  _seenMerges = 0;

  /**
   * A merge took place while the model did not hold the binding. It changed rows in place,
   * where the comparison cannot see it: the next check takes the rows as changed.
   *
   * @internal
   */
  _missedMerge(): void {
    this._merged = this._rowChanged = this._missed = true;
  }

  /** @since 0.1.0 */
  subscribe(): void {
    this.unsubscribe();
    if (!this._held) return;

    const resolvedPath = this.getResolvedPath();
    if (!resolvedPath) return;

    const signal = this.oModel._getBindingSignal(resolvedPath);

    // The model tells the bindings on a state slot itself; computeds share one watcher on the registry
    if (signal instanceof Signal.Computed) {
      this._watchedComputed = signal;
      this.oModel._watchComputed(signal, this);
    }

    this._subscribedPath = resolvedPath;
    this._below = resolvedPath === "/" ? "/" : `${resolvedPath}/`;
    this.oModel._listBindings.add(this);
    this.oModel._subscribe(resolvedPath, this);
  }

  /** @since 0.1.0 */
  unsubscribe(): void {
    if (this._subscribedPath) {
      this.oModel._unsubscribe(this._subscribedPath, this);
      this._subscribedPath = null;
      this._below = "";
    }
    if (this._watchedComputed) {
      this.oModel._unwatchComputed(this._watchedComputed, this);
      this._watchedComputed = null;
    }
    this.oModel._listBindings.delete(this);
    cancelFlush(this, true);
  }

  /**
   * @returns The binding instance for chaining.
   * @since 0.1.0
   */
  override initialize(): this {
    if (!this._subscribedPath) {
      this.subscribe();
    }
    // Nothing while suspended, as Binding.initialize: resume() compares with the rows
    // from before
    const internal = asInternal(this);
    if (internal.bSuspended) return this;
    // This is the check: an update queued for the binding would be a second event
    cancelFlush(this);
    this.update();
    // Fire initial change so controls (e.g. sap.m.List) populate their aggregation
    internal._fireChange({ reason: ChangeReason.Change });
    return this;
  }

  /**
   * @param context - The new binding context.
   * @since 0.1.0
   */
  setContext(context?: object): void {
    const internal = asInternal(this);
    if (internal.oContext != context) {
      internal.oContext = context as Context;
      if (this.isRelative()) {
        this.update();
        this.subscribe();
        internal._fireChange({ reason: ChangeReason.Context });
      }
    }
  }

  /** @since 0.1.0 */
  override isA<U extends BaseObject = BaseObject>(typeName: string | string[]): this is U {
    if (
      typeName === "sap.ui.model.json.JSONListBinding" ||
      (Array.isArray(typeName) && typeName.includes("sap.ui.model.json.JSONListBinding"))
    ) {
      return true;
    }
    return super.isA(typeName);
  }

  /** @since 0.1.0 */
  override destroy(): void {
    this.unsubscribe();
    super.destroy();
  }

  /** See listWaits() in FlushQueue. @internal */
  readonly _ofRows = true;

  /**
   * filter() and sort() fire their change event at once, and a list rebuilds its items in
   * it. A write from before is told first, as JSONModel has done by then: an item would
   * hear of it with the row it has moved to.
   */
  override filter(...args: Parameters<ClientListBinding["filter"]>): this {
    flushNow(this.oModel);
    return super.filter(...args);
  }

  override sort(...args: Parameters<ClientListBinding["sort"]>): this {
    flushNow(this.oModel);
    return super.sort(...args);
  }
}
