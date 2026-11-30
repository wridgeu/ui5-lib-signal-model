import type BaseObject from "sap/ui/base/Object";
import ClientPropertyBinding from "sap/ui/model/ClientPropertyBinding";
import ChangeReason from "sap/ui/model/ChangeReason";
import type Context from "sap/ui/model/Context";
import deepEqual from "sap/base/util/deepEqual";
import { Signal } from "signal-polyfill";
import type SignalModel from "./SignalModel";
import { cancelFlush, deliverOne, flushNow, isFlushing, isQueued } from "./FlushQueue";

// Runtime properties/methods not exposed by @openui5/types.
// setValue and initialize are @ui5-protected on PropertyBinding and don't need casting.
type ClientPropertyBindingInternal = ClientPropertyBinding & {
  bSuspended: boolean;
  oValue: unknown;
  oContext: Context | undefined;
  sPath: string;
  checkUpdate(forceUpdate?: boolean): void;
  getDataState(): { setValue(v: unknown): void; getControlMessages(): unknown[] };
  checkDataState(): void;
  _getValue(): unknown;
  _fireChange(event: { reason: ChangeReason }): void;
};

/**
 * Casts to an internal type that includes UI5 runtime properties not exposed
 * by `@openui5/types` (e.g. `oValue`, `bSuspended`, `_fireChange`).
 */
function asInternal(self: SignalPropertyBinding): ClientPropertyBindingInternal {
  return self as unknown as ClientPropertyBindingInternal;
}

function timeOf(value: unknown): number | undefined {
  return value instanceof Date ? value.getTime() : undefined;
}

/**
 * Property binding that subscribes to a signal for push-based change notification.
 *
 * @namespace ui5.model.signal
 * @since 0.1.0
 */
export default class SignalPropertyBinding extends ClientPropertyBinding {
  declare oModel: SignalModel;
  /** Flush delivery order assigned in addBinding(). @internal */
  _order = 0;
  private _watchedComputed: Signal.Computed<unknown> | null = null;
  private _subscribedPath: string | null = null;
  private _previousResolvedPath: string | undefined = undefined;
  private _isDirectSignal = false;
  /**
   * A refresh of the binding or the model found an update queued for the binding: see
   * checkUpdate().
   *
   * @internal
   */
  _owed = false;
  /**
   * Set by the registry: something below the object the binding is on was written, or the
   * same object was set again at its path. No comparison can see that.
   *
   * @internal
   */
  _sameAgain = false;
  /** The time of the Date the binding shows: the Date itself can be changed in place */
  private _time = timeOf(asInternal(this).oValue);
  /** The object written by setValue, while the model still has to tell of that write */
  private _shown: unknown = undefined;

  /**
   * @param forceUpdate - Whether to force a change event regardless of value comparison.
   * @since 0.1.0
   */
  checkUpdate(forceUpdate?: boolean): void {
    const self = asInternal(this);
    if (self.bSuspended && !forceUpdate) {
      return;
    }

    this._shown = undefined;
    // The check covers what is queued for the binding. Left in place, it would be a second
    // event for an object, and a step back to a signal that lags an asynchronous write.
    const queued = cancelFlush(this) || this._owed;
    this._owed = false;
    const value = self._getValue();
    // Without a write that a signal has reported, the values are compared as in JSONModel
    const written = this._writtenBelow(value) && queued;
    this._applyUpdate(self, value, forceUpdate || written || !this._same(self, value));
  }

  /**
   * Fast-path update invoked by FlushQueue with the already-read signal value.
   * Avoids redundant getProperty/_getObject traversal when watching the exact bound path.
   *
   * @internal
   */
  _checkUpdateFromSignal(signalValue: unknown): void {
    const self = asInternal(this);
    if (self.bSuspended) {
      return;
    }

    // Whatever the binding hears, what it showed before is no longer the news
    this._shown = undefined;
    const value = this._isDirectSignal ? signalValue : self._getValue();
    const changed =
      this._writtenBelow(value) ||
      (typeof value === "object" && value !== null
        ? !this._same(self, value)
        : !Object.is(self.oValue, value));
    this._applyUpdate(self, value, changed);
  }

  /**
   * Asked once when the model tells of an asynchronous write: whether this binding shows
   * that object already. Only that one notification is skipped, a write below the object
   * is told as ever.
   *
   * @internal
   */
  _showsAlready(value: unknown): boolean {
    const shown = this._shown;
    this._shown = undefined;
    return typeof value === "object" && value !== null && value === shown;
  }

  /**
   * An object stays the same object when something below it is written: the registry
   * says so, and the binding has news then. So has one on a computed, whose inputs have
   * changed when it is told. Anything else is compared, as in JSONModel: equal data that
   * arrives again does not take away what a user is typing into a field on it.
   */
  private _writtenBelow(value: unknown): boolean {
    const below = this._sameAgain;
    this._sameAgain = false;
    return (
      typeof value === "object" &&
      value !== null &&
      ((below && !(value instanceof Date)) || this._watchedComputed !== null)
    );
  }

  /** The comparison of JSONModel, and for a Date the time the binding showed */
  private _same(self: ClientPropertyBindingInternal, value: unknown): boolean {
    return value instanceof Date && self.oValue instanceof Date && this._time !== undefined
      ? // Also the time it has now: it may have been changed in place since
        Object.is(value.getTime(), this._time) && Object.is(value.getTime(), self.oValue.getTime())
      : deepEqual(self.oValue, value);
  }

  private _keep(self: ClientPropertyBindingInternal, value: unknown): void {
    self.oValue = value;
    this._time = timeOf(value);
  }

  private _applyUpdate(
    self: ClientPropertyBindingInternal,
    value: unknown,
    hasChanged: boolean,
  ): void {
    const isRelative = this.isRelative();
    const currentResolvedPath = isRelative ? this.getResolvedPath() : undefined;
    const pathChanged = isRelative && this._previousResolvedPath !== currentResolvedPath;

    if (hasChanged || pathChanged) {
      this._keep(self, value);
      self.getDataState().setValue(self.oValue);
      self.checkDataState();
      if (isRelative) {
        this._previousResolvedPath = currentResolvedPath;
      }
      self._fireChange({ reason: ChangeReason.Change });
    } else if (self.oValue !== value && typeof value === "object" && value !== null) {
      // Equal content in another object: no event, but that object is the one to hold.
      // The one from before may live on elsewhere in the data (a row that moved) and
      // change there, which nothing tells this binding.
      this._keep(self, value);
    }
  }

  /**
   * Takes the update that was queued for the binding. The value is that of the signal: an
   * asynchronous write the model has not told of yet is not in it, as in JSONModel.
   */
  private _hear(): void {
    if (this._subscribedPath) {
      let value: unknown;
      try {
        value = this.oModel._getSignal(this._subscribedPath).get();
      } catch {
        // A computed that fails
        return;
      }
      if (this._isDirectSignal) {
        this._checkUpdateFromSignal(value);
        return;
      }
    }
    this.checkUpdate();
  }

  /** As in JSONModel, a write from before is told before the binding is suspended. */
  override suspend(): void {
    if (cancelFlush(this)) deliverOne(() => this._hear());
    super.suspend();
  }

  /**
   * @param value - The new value to set on the bound property.
   * @since 0.1.0
   */
  setValue(value: unknown): void {
    const self = asInternal(this);
    if (self.bSuspended) {
      return;
    }
    // A write the binding has not heard of yet is told first, as JSONModel has done by
    // now: the value is compared with what the binding shows
    if (cancelFlush(this)) deliverOne(() => this._hear());

    if (!this._same(self, value)) {
      // Deliver any other bindings' pending synchronous writes before this async write
      // updates the shared signal, so sibling bindings see the prior sync write first
      if (!isFlushing()) flushNow(this.oModel);
      if (this.oModel.setProperty(self.sPath, value, self.oContext, true)) {
        this._keep(self, value);
        // An update queued by a change handler of the check above is of a write that this
        // one replaces (including the deferred update from setProperty(..., true) above)
        cancelFlush(this, true);
        this._sameAgain = false;
        // The model tells of this write later: no event for the binding that made it
        this._shown = value;
        self.getDataState().setValue(self.oValue);
        this.oModel.firePropertyChange({
          reason: ChangeReason.Binding,
          path: self.sPath,
          context: self.oContext,
          value,
        });
        // The model can hold something else than was written, e.g. the length of an array
        if (!Object.is(self._getValue(), value)) {
          // A propertyChange handler wrote to the path: the check covers that write. Before
          // the check, whose change handlers may write again.
          cancelFlush(this);
          this.checkUpdate();
          // What it shows now is what the model will tell of
          this._shown = self.oValue;
        }
      }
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
    if (this._subscribedPath) {
      // A write that is still to be told counts in the check below; what the signals find
      // changed in the data does not, as the check compares that
      this._owed = isQueued(this);
      this.oModel._syncSignals(this._subscribedPath);
      cancelFlush(this);
    }
    super.refresh(forceUpdate);
  }

  /** Whether the model holds the binding: it has a change handler. @internal */
  _held = false;
  /** The model's count of writes when the binding last heard of them. @internal */
  _seenWrites = 0;

  /** @since 0.1.0 */
  subscribe(): void {
    this.unsubscribe();
    if (!this._held) return;

    const resolvedPath = this.getResolvedPath();
    if (this.isRelative()) {
      this._previousResolvedPath = resolvedPath;
    }
    if (!resolvedPath) return;

    const signal = this.oModel._getBindingSignal(resolvedPath);
    const self = asInternal(this);
    const propName = self.sPath.substring(self.sPath.lastIndexOf("/") + 1);
    this._isDirectSignal =
      propName !== "__name__" &&
      this.oModel._plainReads() &&
      this.oModel._getExactSignal(resolvedPath) === signal;

    // The model tells the bindings on a state slot itself; computeds share one watcher on the registry
    if (signal instanceof Signal.Computed) {
      this._watchedComputed = signal;
      this.oModel._watchComputed(signal, this);
    }

    this._subscribedPath = resolvedPath;
    this.oModel._subscribe(resolvedPath, this);
  }

  /** @since 0.1.0 */
  unsubscribe(): void {
    if (this._subscribedPath) {
      this.oModel._unsubscribe(this._subscribedPath, this);
      this._subscribedPath = null;
    }
    if (this._watchedComputed) {
      this.oModel._unwatchComputed(this._watchedComputed, this);
      this._watchedComputed = null;
    }
    this._isDirectSignal = false;
    this._shown = undefined;
    cancelFlush(this, true);
    this._sameAgain = false;
  }

  /**
   * @returns The binding instance for chaining.
   * @since 0.1.0
   */
  override initialize(): this {
    if (!this._subscribedPath) {
      this.subscribe();
    }
    // Not while suspended, as Binding.initialize. This is the check: an update queued for
    // the binding would be a second event.
    if (!asInternal(this).bSuspended) {
      cancelFlush(this);
      this.checkUpdate(true);
    }
    return this;
  }

  /**
   * @param context - The new binding context.
   * @since 0.1.0
   */
  setContext(context?: Context): void {
    const self = asInternal(this);
    if (self.oContext != context) {
      // Match ClientPropertyBinding: clear stale control messages before context switch
      const Messaging = sap.ui.require("sap/ui/core/Messaging") as
        | { removeMessages(messages: unknown[], keepMessages: boolean): void }
        | undefined;
      if (Messaging) {
        Messaging.removeMessages(self.getDataState().getControlMessages(), true);
      }
      const oldResolved = this.getResolvedPath();
      self.oContext = context;
      const newResolved = this.getResolvedPath();
      // Before the check: a change handler may write to the new path
      if (oldResolved !== newResolved) {
        this.subscribe();
        // The check still has to see that the path changed
        this._previousResolvedPath = oldResolved;
      }
      if (this.isRelative()) {
        this.checkUpdate();
      }
    }
  }

  /** @since 0.1.0 */
  override isA<U extends BaseObject = BaseObject>(typeName: string | string[]): this is U {
    if (
      typeName === "sap.ui.model.json.JSONPropertyBinding" ||
      (Array.isArray(typeName) && typeName.includes("sap.ui.model.json.JSONPropertyBinding"))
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
}
