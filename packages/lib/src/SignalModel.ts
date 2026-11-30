import ClientModel from "sap/ui/model/ClientModel";
import Log from "sap/base/Log";
import deepEqual from "sap/base/util/deepEqual";
import deepExtend from "sap/base/util/deepExtend";
import ui5IsPlainObject from "sap/base/util/isPlainObject";
import type Binding from "sap/ui/model/Binding";
import type Context from "sap/ui/model/Context";
import SignalRegistry, { type Subscriber } from "./SignalRegistry";
import {
  cancelFlush,
  flushNow,
  listWaits,
  isFlushing,
  isQueued,
  nextOrder,
  scheduleFlush,
  type FlushableBinding,
} from "./FlushQueue";
import SignalPropertyBinding from "./SignalPropertyBinding";
import SignalListBinding from "./SignalListBinding";
import SignalTreeBinding from "./SignalTreeBinding";
import type { SignalModelOptions, ModelPath, PathValue } from "./types";
import { Signal } from "signal-polyfill";

// Runtime properties/methods on ClientModel not exposed by @openui5/types stubs.
type ClientModelInternal = ClientModel & {
  resolve(path: string, oContext?: Context): string | undefined;
  checkUpdate(bForceUpdate?: boolean, bAsync?: boolean): number;
  getBindings(): FlushableBinding[];
  fireRequestSent(parameters: Record<string, unknown>): ClientModel;
  fireRequestCompleted(parameters: Record<string, unknown>): ClientModel;
  bDestroyed: boolean;
  bCache: boolean;
};

/** What a failed loadData reports, as JSONModel does */
type LoadFailure = {
  message: string;
  statusCode: number;
  statusText: string;
  responseText?: string;
};

/** A `{}`-style object: what a merge descends into (not Date, class instances, arrays). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  // The usual case first. UI5's check, which JSONModel uses, decides the rest: an object
  // of another window is plain, one with a Symbol.toStringTag is not.
  return (proto === Object.prototype || proto === null) && !(Symbol.toStringTag in value)
    ? true
    : ui5IsPlainObject(value);
}

/** Number of segments in an absolute path: "/" is 0, "/a" is 1, "/a/b" is 2. */
function depthOf(path: string): number {
  if (path === "/") return 0;
  let depth = 1;
  for (let idx = path.indexOf("/", 1); idx !== -1; idx = path.indexOf("/", idx + 1)) depth++;
  return depth;
}

/** Whether an array holds more than its elements, like a `total` set on it. */
function hasNamedKeys(array: unknown[]): boolean {
  for (const key in array) {
    // An array index, as the language defines it: "-1", "1.5" and "4294967295" are names
    if (String(Number(key) >>> 0) !== key || key === "4294967295") return true;
  }
  return false;
}

/** Thrown by a merge for data that refuses a write (frozen, for example): it then rebuilds the data. */
class NotWritable extends Error {}

/** A TypeError from a write to the data is that write refused; any other error stays what it is. */
const refused = (error: unknown): unknown =>
  error instanceof TypeError ? new NotWritable() : error;

/** Path of an array's `length`, for the array at `arrayPath`. */
function lengthPath(arrayPath: string): string {
  return arrayPath === "/" ? "/length" : `${arrayPath}/length`;
}

function asInternal(self: ClientModel): ClientModelInternal {
  return self as unknown as ClientModelInternal;
}

type BindingKeeper = { addBinding(binding: Binding): void; removeBinding(binding: Binding): void };
type Held = FlushableBinding & {
  _held: boolean;
  _seenWrites: number;
  _seenMerges?: number;
  _missedMerge?(): void;
  _sameAgain?: boolean;
  _subscribedPath: string | null;
  subscribe(): void;
  unsubscribe(): void;
};

/** Parameters as jQuery.param writes them, which is what JSONModel sends. */
function toQuery(parameters: Record<string, unknown> | unknown[]): string {
  const pairs: string[] = [];
  // What jQuery's toType() does not call "object"
  const other = new Set(["Boolean", "Number", "String", "Date", "RegExp", "Error", "Symbol"]);
  const add = (key: string, value: unknown): void => {
    if (Array.isArray(value)) {
      // By index: a hole is sent as an empty value
      // but not holes at the end, which jQuery's copy of the options drops
      let length = value.length;
      while (length > 0 && !(length - 1 in value)) length--;
      for (let i = 0; i < length; i++) {
        const item: unknown = value[i];
        const indexed = typeof item === "object" && item !== null;
        if (key.endsWith("[]")) put(key, item);
        else add(`${key}[${indexed ? i : ""}]`, item);
      }
    } else if (
      typeof value === "object" &&
      value !== null &&
      !other.has(Object.prototype.toString.call(value).slice(8, -1))
    ) {
      const object = value as Record<string, unknown>;
      for (const name in object) {
        if (object[name] !== undefined) add(`${key}[${name}]`, object[name]);
      }
    } else {
      put(key, value);
    }
  };
  const put = (key: string, value: unknown): void => {
    const text = typeof value === "function" ? value() : value;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(text == null ? "" : text)}`);
  };
  if (Array.isArray(parameters)) {
    // An array is one of form elements
    for (const field of parameters as { name: string; value: unknown }[])
      put(field.name, field.value);
  } else {
    // jQuery.ajax leaves out what is undefined, here and in the objects below
    for (const name in parameters) {
      if (parameters[name] !== undefined) add(name, parameters[name]);
    }
  }
  return pairs.join("&");
}

/**
 * The text of a response in the charset its byte order mark or its Content-Type names, as
 * XMLHttpRequest reads it: Response.text() takes everything for UTF-8.
 */
async function bodyText(response: Response): Promise<string> {
  const charset = /charset\s*=\s*"?([^;"\s]+)/i.exec(
    response.headers.get("Content-Type") ?? "",
  )?.[1];
  const bytes = new Uint8Array(await response.arrayBuffer());
  // A byte order mark goes before the header
  const marked =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? "utf-8"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : bytes[0] === 0xff && bytes[1] === 0xfe
          ? "utf-16le"
          : undefined;
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(marked ?? charset ?? "utf-8");
  } catch {
    // A label the browser does not know
    decoder = new TextDecoder();
  }
  return decoder.decode(bytes);
}

/**
 * Reactive UI5 model using TC39 Signals for push-based change notification.
 * Drop-in replacement for JSONModel.
 *
 * @namespace ui5.model.signal
 * @since 0.1.0
 */
export default class SignalModel<T extends object = Record<string, unknown>> extends ClientModel {
  private registry: SignalRegistry;
  /** The subscribed list bindings: a merge has to reach them. Used by SignalListBinding. @internal */
  readonly _listBindings = new Set<SignalListBinding>();
  /** Nesting depth of model-owned writes: with `observe`, setters must not check while > 0. */
  private _writeDepth = 0;
  /**
   * The data may hold what a merge drops (see _dropUndefined). False after a merge has
   * looked, until something is written that could bring it back.
   */
  private _mayHoldUndefined = true;
  private autoCreatePaths: boolean;
  private strictLeafCheck: boolean;
  private syncUpdates: boolean;
  /**
   * Whether nothing has overridden how the model reads: only then may a binding take the
   * value of a signal for what getProperty() returns. Asked when a binding subscribes, as
   * a class field or a patch arrives after the constructor.
   *
   * @internal
   */
  _plainReads(): boolean {
    return this.getProperty === baseGetProperty && this._getObject === baseGetObject;
  }
  private observe: boolean;
  private _importChain: Promise<void> = Promise.resolve();
  private _abortController: AbortController | null = new AbortController();
  declare oData: T;

  constructor(url: string, options?: SignalModelOptions | boolean);
  constructor(data?: T, options?: SignalModelOptions | boolean);
  constructor(dataOrUrl?: T | string, options?: SignalModelOptions | boolean) {
    super();
    this.registry = new SignalRegistry((path, value) => {
      // set() returns nothing, so a refused write is at least logged
      if (!this.setProperty(path, value)) {
        Log.warning(
          `set() on the signal of "${path}" changed nothing: the model refused the write`,
          undefined,
          "ui5.model.signal.SignalModel",
        );
      }
    });
    // JSONModel's second argument is bObserve
    const settings = typeof options === "boolean" ? { observe: options } : (options ?? {});
    this.autoCreatePaths = settings.autoCreatePaths ?? false;
    this.strictLeafCheck = settings.strictLeafCheck ?? false;
    this.observe = settings.observe ?? false;
    this.syncUpdates = false;

    if (typeof dataOrUrl === "string") {
      this.oData = {} as T;
      this.loadData(dataOrUrl);
    } else {
      this.oData = {} as T;
      // As JSONModel: anything but an object is no data, and a subclass that overrides
      // setData() sees the first data too
      if (dataOrUrl && typeof dataOrUrl === "object") this.setData(dataOrUrl);
    }
    // Only now: the first data has no bindings to tell, and those of other models can wait
    this.syncUpdates = settings.syncUpdates ?? false;
  }

  /** An assignment by the model itself: the setter of observed data must not check. */
  private _assign(target: Record<string, unknown>, key: string, value: unknown): void {
    if (!this.observe) {
      target[key] = value;
      return;
    }
    this._writeDepth++;
    try {
      target[key] = value;
    } finally {
      this._writeDepth--;
    }
  }

  /**
   * With the `observe` option: replaces the properties of the data by getters and setters,
   * as JSONModel's observeData() does. A setter observes the new value and calls
   * checkUpdate().
   */
  private _observeData(root: unknown, at?: object, atKey?: string | number): void {
    if (!this.observe) return;
    // Each object once: data may refer to itself
    const seen = new WeakSet<object>();
    const observe = (value: unknown, parent?: object, key: string | number = ""): void => {
      if (typeof value === "object" && value !== null && !seen.has(value)) {
        seen.add(value);
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) observe(value[i], value, i);
        } else if (isPlainObject(value)) {
          for (const name in value) observe(value[name], value, name);
        }
      }
      if (!parent) return;
      // Nothing to observe on a property that cannot be redefined, like one of a frozen object
      const own = Object.getOwnPropertyDescriptor(parent, key);
      if (own ? !own.configurable : !Object.isExtensible(parent)) return;
      Object.defineProperty(
        parent,
        key,
        // A function stays a plain value, as in JSONModel
        typeof value === "function"
          ? { value, writable: true, configurable: true, enumerable: true }
          : {
              // An array hole becomes a property here: a merge has to be able to cut it
              configurable: true,
              // Stated for such a hole, which would be hidden from a merge otherwise
              enumerable: true,
              get: () => value,
              set: (next: unknown) => {
                if (next !== null && (typeof next === "object" || typeof next === "function")) {
                  this._observeData(next, parent, key);
                } else {
                  // Nothing below it to observe: the property stays as it is
                  value = next;
                }
                this.checkUpdate();
              },
            },
      );
    };
    observe(root, at, atKey);
  }

  /**
   * Load data from a URL. JSONModel-compatible API.
   *
   * Uses `fetch()`, or a blocking `XMLHttpRequest` if `async` is `false`. Fires
   * `requestSent`, `requestCompleted` and `requestFailed` events matching the JSONModel
   * contract.
   * Calls are chained sequentially, matching JSONModel's `pSequentialImportCompleted` behavior.
   *
   * @param url URL to load JSON from
   * @param parameters Query parameters (appended to the URL for GET and HEAD, sent as body otherwise)
   * @param async `false` loads synchronously, as in JSONModel (deprecated there as well)
   * @param type HTTP method: "GET" (default) or "POST"
   * @param merge Whether to merge loaded data instead of replacing
   * @param cache Set to false to append a cache-busting timestamp
   * @param customHeaders Additional HTTP headers
   * @param abortSignal AbortSignal to cancel the request (SignalModel extension)
   * @returns Promise that resolves when data is loaded and, like JSONModel, rejects with
   *   `{ message, statusCode, statusText, responseText }` when the request fails;
   *   `undefined` for a synchronous load
   * @since 0.1.0
   */
  loadData(
    url: string,
    parameters?: Record<string, unknown> | string,
    async?: true,
    type?: string,
    merge?: boolean,
    cache?: boolean,
    customHeaders?: Record<string, string>,
    abortSignal?: AbortSignal,
  ): Promise<void>;
  /**
   * @deprecated A synchronous request blocks the page. JSONModel has deprecated it as well;
   *   use the overload without `async` instead.
   */
  loadData(
    url: string,
    parameters: Record<string, unknown> | string | undefined,
    async: boolean,
    type?: string,
    merge?: boolean,
    cache?: boolean,
    customHeaders?: Record<string, string>,
    abortSignal?: AbortSignal,
  ): Promise<void> | undefined;
  loadData(
    url: string,
    parameters?: Record<string, unknown> | string,
    async?: boolean,
    type?: string,
    merge?: boolean,
    cache?: boolean,
    customHeaders?: Record<string, string>,
    abortSignal?: AbortSignal,
  ): Promise<void> | undefined {
    const isAsync = async !== false;
    // The events carry the type as given
    const sentType = type || "GET";
    // Upper case, as jQuery.ajax does
    const method = sentType.toUpperCase();
    // Without the fragment, as jQuery.ajax: parameters behind it would not be sent
    // Whatever turns into a string, like a URL object
    let fullURL = String(url).replace(/#.*$/, "");
    // Fall back to model-level cache setting (set via forceNoCache), matching JSONModel.
    const effectiveCache = cache === undefined ? asInternal(this).bCache : cache;
    const info = "cache=" + effectiveCache + ";bMerge=" + merge;
    const infoObject = { cache: effectiveCache, merge };

    // Requests without a body carry the parameters in the URL, as jQuery.ajax
    const inUrl = method === "GET" || method === "HEAD";
    // Empty for an empty object: no "?" without a query then, and no body
    const paramString =
      typeof parameters === "string" ? parameters : parameters ? toQuery(parameters) : "";
    if (paramString && inUrl) {
      fullURL += (fullURL.includes("?") ? "&" : "?") + paramString;
    }

    // Only where a browser would cache, as jQuery.ajax
    if (effectiveCache === false && inUrl) {
      // In place of one the URL has already
      fullURL = fullURL.replace(/([?&])_=[^&]*/, "$1");
      fullURL += (fullURL.includes("?") ? "&" : "?") + "_=" + Date.now();
    }

    // Header names are case-insensitive: a custom "accept" replaces the default
    const headers: Record<string, string> = {};
    for (const name in customHeaders) {
      // As jQuery.ajax: no header for undefined
      if (customHeaders[name] !== undefined) headers[name] = customHeaders[name];
    }
    if (!Object.keys(headers).some((name) => name.toLowerCase() === "accept")) {
      headers.Accept = "application/json";
    }

    // POST body: form-encoded to match JSONModel (jQuery.ajax processData default).
    // JSONModel sends object params as "key=val&key2=val2" with
    // Content-Type: application/x-www-form-urlencoded. String params are sent as-is.
    // Callers wanting JSON POST must stringify manually and set Content-Type via customHeaders.
    let body: string | undefined;
    if (!inUrl && paramString) {
      body = paramString;
      const form = "application/x-www-form-urlencoded";
      const given = Object.keys(headers).find((name) => name.toLowerCase() === "content-type");
      if (!given) headers["Content-Type"] = `${form}; charset=UTF-8`;
      // As jQuery.ajax for a form body, and only for that: a JSON text stays as it is
      if (!given || String(headers[given]).startsWith(form)) body = body.replace(/%20/g, "+");
    }

    asInternal(this).fireRequestSent({
      url,
      type: sentType,
      async: isAsync,
      headers: customHeaders,
      info,
      infoObject,
    });
    // The model is destroyed, also by a requestSent handler: no request, and the promise
    // stays pending, as JSONModel's
    if (asInternal(this).bDestroyed) {
      if (!isAsync) return undefined;
      // dataLoaded() stays pending with it
      return (this._importChain = new Promise<void>(() => {}));
    }

    // The same error object as JSONModel, which takes the message from jQuery.ajax
    const parse = (statusCode: number, statusText: string, responseText: string): T | undefined => {
      // jQuery.ajax fills in an empty status text (HTTP/2 has none) with the message
      const failure = {
        message: "error",
        statusCode,
        statusText: statusText || "error",
        responseText,
      };
      // Not modified and no content are a success without data, as with jQuery.ajax
      if (statusCode === 204 || statusCode === 304) return undefined;
      if (statusCode < 200 || statusCode >= 300) throw failure;
      if (method === "HEAD") return undefined;
      try {
        return JSON.parse(responseText) as T;
      } catch {
        throw { ...failure, message: "parsererror", statusText: statusText || "parsererror" };
      }
    };
    const noResponse = (message: string): LoadFailure => ({
      message,
      statusCode: 0,
      statusText: message,
      responseText: undefined,
    });
    const succeed = (data: T | undefined): void => {
      if (!data) {
        Log.fatal("The following problem occurred: No data was retrieved by service: " + url);
      }
      if (merge) {
        this.setData(data as Partial<T>, true);
      } else {
        this.setData(data as T);
      }
      // A requestCompleted handler finds the bindings updated, as with JSONModel
      flushNow();
      asInternal(this).fireRequestCompleted({
        url,
        type: sentType,
        async: isAsync,
        headers: customHeaders,
        info,
        infoObject,
        success: true,
      });
    };
    const fail = (errorInfo: LoadFailure): void => {
      Log.fatal(
        "The following problem occurred: " + errorInfo.message,
        `${errorInfo.responseText},${errorInfo.statusCode},${errorInfo.statusText}`,
      );
      asInternal(this).fireRequestCompleted({
        url,
        type: sentType,
        async: isAsync,
        headers: customHeaders,
        info,
        infoObject,
        success: false,
        errorobject: errorInfo,
      });
      this.fireRequestFailed(errorInfo);
    };

    if (!isAsync) {
      // A blocking request cannot be aborted while it runs, only before it starts
      if (abortSignal?.aborted) {
        fail(noResponse("abort"));
        return undefined;
      }
      // fetch cannot block, so this is the request JSONModel makes. The response is
      // taken from the load event, as jQuery.ajax does: it fires during send().
      const request = new XMLHttpRequest();
      let loaded = false;
      request.addEventListener("load", () => {
        loaded = true;
        let data: T | undefined;
        try {
          // Status 0 is a response without HTTP, as from file://: a success for jQuery.ajax
          data = parse(request.status || 200, request.statusText, request.responseText);
        } catch (failure) {
          fail(failure as LoadFailure);
          return;
        }
        succeed(data);
      });
      try {
        request.open(method, fullURL, false);
        for (const [name, value] of Object.entries(headers)) {
          request.setRequestHeader(name, value);
        }
        request.send(body);
      } catch (error) {
        // No response: a blocking request throws instead of firing an error event, and
        // jQuery.ajax reports what it threw. After the response it is an error of a handler,
        // which jQuery.ajax drops as well.
        if (!loaded) fail({ ...noResponse("error"), statusText: String(error) });
      }
      return undefined;
    }

    // Combine the model's internal abort signal with any user-provided signal.
    // AbortSignal.any() fires when either signal aborts -- on destroy() or caller abort.
    // oxlint-disable-next-line typescript/no-non-null-assertion -- initialized in constructor
    const abortSignals = [this._abortController!.signal, abortSignal].filter(
      Boolean,
    ) as AbortSignal[];
    const combinedSignal =
      abortSignals.length === 1 ? abortSignals[0] : AbortSignal.any(abortSignals);

    // A request that cannot be built (an invalid URL, header name or method) rejects with
    // the native fetch and throws with the one UI5 wraps around it from 1.152 on
    let response: Promise<Response>;
    try {
      response = fetch(fullURL, { method, headers, signal: combinedSignal, body });
    } catch (error) {
      response = Promise.reject(error);
    }
    const importPromise = response
      .then(async (res) => parse(res.status, res.statusText, await bodyText(res)))
      .catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "statusCode" in error) throw error;
        // A failure of the request itself, also while the body is read. An abort rejects
        // with its reason, which can be any value.
        const aborted = combinedSignal.aborted || (error as Error | null)?.name === "AbortError";
        throw noResponse(aborted ? "abort" : "error");
      });

    // It may fail while an earlier request is still loading: handled below, once the chain
    // gets here
    importPromise.catch(() => {});

    // After destroy() the promise stays pending, as JSONModel's
    const never = (): Promise<undefined> => new Promise(() => {});
    // Chain sequentially: wait for previous imports, then process this one.
    // Matches JSONModel's pSequentialImportCompleted pattern.
    const returnPromise = this._importChain.then(() =>
      importPromise.then(
        (data) => {
          if (asInternal(this).bDestroyed) return never();
          // Aborted while it waited for an earlier load
          if (abortSignal?.aborted) {
            const aborted = noResponse("abort");
            fail(aborted);
            return Promise.reject(aborted);
          }
          succeed(data);
          return undefined;
        },
        (errorInfo: LoadFailure) => {
          if (asInternal(this).bDestroyed) return never();
          fail(errorInfo);
          return Promise.reject(errorInfo);
        },
      ),
    );

    // Caught so that the chain stays alive for subsequent calls
    this._importChain = returnPromise.catch(() => {
      Log.error("Loading of data failed: " + url);
    });

    return returnPromise;
  }

  /**
   * Returns a Promise that resolves when all pending loadData calls complete.
   * Calls queued after this point are not included.
   * JSONModel-compatible API.
   *
   * @returns Promise that resolves when pending imports finish
   * @since 0.1.0
   */
  dataLoaded(): Promise<void> {
    return this._importChain;
  }

  /**
   * Set whether `loadData` calls should bypass the browser cache.
   * JSONModel-compatible API.
   *
   * @param noCache When true, a cache-buster parameter is appended to every `loadData` URL.
   * @since 0.1.0
   */
  forceNoCache(noCache: boolean): void {
    asInternal(this).bCache = !noCache;
  }

  /**
   * Serialize model data as a JSON string. JSONModel-compatible API.
   *
   * @returns JSON stringified model data
   * @since 0.1.0
   */
  getJSON(): string {
    return JSON.stringify(this.oData);
  }

  /**
   * Parse a JSON string and set it as model data. JSONModel-compatible API.
   *
   * @param json JSON string to parse
   * @param merge Whether to merge into existing data instead of replacing
   * @since 0.1.0
   */
  setJSON(json: string, merge?: boolean): void {
    try {
      const data = JSON.parse(json) as T;
      if (merge) {
        this.setData(data as Partial<T>, true);
      } else {
        this.setData(data);
      }
    } catch (e) {
      Log.fatal("The following problem occurred: JSON parse Error: " + e);
      this.fireParseError({
        url: "",
        errorCode: -1,
        reason: "",
        // The error itself, as JSONModel, whatever the type of the parameter says
        srcText: e as string,
        line: -1,
        linepos: -1,
        filepos: -1,
      });
    }
  }

  /** @since 0.1.0 */
  setData(data: T): void;
  /** @since 0.1.0 */
  setData(data: Partial<T>, merge: true): void;
  /** @since 0.1.0 */
  setData(data: T | Partial<T>, merge?: boolean): void;
  setData(data: T | Partial<T>, merge?: boolean): void {
    this._writes++;
    // Before the asynchronous writes so far are told, which JSONModel does after the merge
    if (merge) this._startMerge();
    this._syncPending();
    if (merge) {
      this._merges++;
      // Nothing to merge in, but JSONModel still rebuilds its data: see _dropUndefined().
      // Of a string, the characters are merged in, as there.
      if (!data || typeof data !== "object") {
        data = Object(data ?? {}) as Partial<T>;
      }
      // Data that cannot be merged in place is rebuilt, as JSONModel does with all data:
      // no object or a class instance here, frozen data below
      const current = this.oData as unknown;
      if (!(Array.isArray(current) || isPlainObject(current))) {
        this.oData = deepExtend({}, current as object) as T;
        this._mayHoldUndefined = false;
        if (this.registry.size > 0) this.registry.invalidateAll(this._readPath);
      }
      // In-place merge: walk the payload and apply changes directly to this.oData
      this._writeDepth++;
      try {
        if (this._mayHoldUndefined) {
          this._dropUndefined(this.oData, "/");
          this._mayHoldUndefined = false;
        }
        this._mergeInPlace(
          this.oData as Record<string, unknown>,
          data as Record<string, unknown>,
          "",
        );
      } catch (error) {
        // Data that cannot be written to, like a frozen object. What was merged so far is
        // merged again.
        if (!(error instanceof NotWritable)) throw error;
        this.oData = deepExtend(Array.isArray(this.oData) ? [] : {}, this.oData, data) as T;
        this._mayHoldUndefined = false;
        if (this.registry.size > 0) this.registry.invalidateAll(this._readPath);
      } finally {
        this._writeDepth--;
        this._mergeLists = undefined;
        // Also after an error of the payload: the rows it changed until then are changed
        for (const binding of this._listBindings) binding._onMerge("/");
      }
      this._observeData(this.oData);
      // The data itself as payload, after changes made to it directly: nothing to merge,
      // every binding checks. JSONModel does that on every write.
      if (data === this.oData) this.checkUpdate();
    } else {
      this.oData = data as T;
      this._mayHoldUndefined = true;
      this._observeData(this.oData);
      if (this.registry.size > 0) {
        this.registry.invalidateAll(this._readPath);
      }
    }
    this._told();
  }

  /**
   * @returns The model data
   * @since 0.1.0
   */
  getData(): T {
    return this.oData;
  }

  /** @since 0.1.0 */
  getProperty<P extends string & ModelPath<T>>(path: P, context?: undefined): PathValue<T, P>;
  /** @since 0.1.0 */
  getProperty(path: string, context?: object): unknown;
  getProperty(path: string, context?: object): unknown {
    return this._getObject(path, context);
  }

  /** @since 0.1.0 */
  setProperty<P extends string & ModelPath<T>>(
    path: P,
    value: PathValue<T, P>,
    context?: undefined,
    asyncUpdate?: boolean,
  ): boolean;
  /** @since 0.1.0 */
  setProperty(path: string, value: unknown, context?: Context, asyncUpdate?: boolean): boolean;
  setProperty(path: string, value: unknown, context?: Context, asyncUpdate?: boolean): boolean {
    this._writes++;
    const resolved = this._resolvePath(path, context);
    if (!resolved) {
      return false;
    }
    const resolvedPath = resolved.includes("//") ? withoutEmptySegment(resolved) : resolved;

    const computedAncestor = this._findComputedAncestor(resolvedPath);
    if (computedAncestor) {
      Log.warning(
        `Cannot set value at "${resolvedPath}": ` +
          (computedAncestor === resolvedPath
            ? "path is a computed signal (read-only)"
            : `ancestor "${computedAncestor}" is a computed signal (read-only)`),
        undefined,
        "ui5.model.signal.SignalModel",
      );
      return false;
    }

    if (resolvedPath === "/") {
      this.setData(value as T);
      return true;
    }

    const lastSlash = resolvedPath.lastIndexOf("/");
    const objectPath = resolvedPath.substring(0, lastSlash || 1);
    const propertyName = resolvedPath.substring(lastSlash + 1);

    let parent = this._getObject(objectPath) as Record<string, unknown> | undefined;
    // A function can be one the data only inherits, like /hasOwnProperty
    if (this._leadsIntoPrototype(resolvedPath, typeof parent === "function")) {
      Log.warning(
        `Cannot write at "${resolvedPath}": the path leads into a prototype`,
        undefined,
        "ui5.model.signal.SignalModel",
      );
      return false;
    }

    if (
      value === undefined ||
      (typeof value === "object" && value !== null) ||
      propertyName === "length"
    ) {
      this._mayHoldUndefined = true;
    }
    if (!parent) {
      const created = this.autoCreatePaths && this._createPath(objectPath);
      if (!created) {
        return false;
      }
      parent = created;
    }

    // Not `in`: a name the object only inherits (toString) is no property of the data. A
    // primitive as parent is left to the assignment, which throws.
    if (this.strictLeafCheck && Object(parent) === parent && !Object.hasOwn(parent, propertyName)) {
      // Objects that autoCreatePaths created on the way are there
      this._told();
      return false;
    }
    // The setter of observed data checks the bindings at once, in JSONModel also for an
    // asynchronous write. A key that is new has no setter yet.
    if (asyncUpdate && this.observe && Object.getOwnPropertyDescriptor(parent, propertyName)?.set) {
      asyncUpdate = false;
    }
    // While the bindings are being told, JSONModel's later ones read the data as it is,
    // so they show the write of a control at once. Controls rely on it: a RadioButton that
    // another control has just deselected would deselect its group when it renders.
    const during = asyncUpdate && isFlushing();
    if (during) asyncUpdate = false;
    // Only a write that takes place tells the asynchronous writes so far
    if (!asyncUpdate) this._syncPending();
    const had = Object.hasOwn(parent, propertyName);
    const before = had ? parent[propertyName] : undefined;
    // Also to a truthy primitive, as in JSONModel: the assignment throws a TypeError
    this._assign(parent, propertyName, value);
    if (this.observe) {
      // A new key has no setter yet. JSONModel leaves it and what is below it unobserved.
      const written = Object.getOwnPropertyDescriptor(parent, propertyName);
      // Only on plain data, as everywhere: not on a class instance or a function
      if (
        written?.configurable &&
        !written.get &&
        (Array.isArray(parent) || isPlainObject(parent))
      ) {
        this._observeData(parent[propertyName], parent, propertyName);
      }
    }

    if (this.registry.size > 0) {
      if (asyncUpdate) {
        // Deferred mode: record dirty path and schedule a single batched sync.
        // Avoids synchronous watcher notifications during a batch of writes,
        // and syncs only the dirty paths instead of scanning the entire registry.
        this._pendingAsyncPaths.add(resolvedPath);
        if (Array.isArray(parent)) {
          this._pendingAsyncPaths.add(
            propertyName === "length" ? objectPath : lengthPath(objectPath),
          );
        }
        this._scheduleBulkSync();
      } else {
        // What the data holds now: a setter or a typed array can store another value
        const stored = parent[propertyName];
        this.registry.set(resolvedPath, stored);
        // The value that was there: the objects above it are only brought along. A list
        // checks its rows, a binding on one of the objects compares; told of a change, it
        // would take away what a user is typing into its field.
        const kept =
          had &&
          (typeof stored !== "object" || stored === null
            ? Object.is(before, stored)
            : before instanceof Date &&
              stored instanceof Date &&
              Object.is(before.getTime(), stored.getTime()));
        this._invalidateParentSignals(resolvedPath, kept);
        // Also for primitives: a binding may point below one (e.g. "/name/length")
        this.registry.invalidateChildren(resolvedPath, this._readPath);
        // An array write changes more than the written path: its length, or,
        // when the length itself is written, which elements exist.
        if (Array.isArray(parent)) {
          if (propertyName === "length") {
            this.registry.invalidateChildren(objectPath, this._readPath);
          } else {
            this.registry.set(lengthPath(objectPath), parent.length);
          }
        }
      }
    }

    if (!asyncUpdate && !during) this._told();
    return true;
  }

  /**
   * With the `syncUpdates` option, the bindings are updated before the write returns, and
   * without it after a write that reached a list or tree binding: see listWaits().
   */
  private _told(): void {
    if (this.syncUpdates || listWaits(this)) flushNow(this);
  }

  private _bulkSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private _pendingAsyncPaths = new Set<string>();
  /** For a signal: a computed above its path that fails leaves it nothing to hold. */
  private readonly _readPath = (path: string): unknown => {
    try {
      // The data, not what an override makes of it: a write is compared with it
      return baseGetObject.call(this, path);
    } catch {
      return undefined;
    }
  };
  /** For a computed: the error of a computed it reads is its own. */
  private readonly _readDependency = (path: string): unknown => baseGetObject.call(this, path);

  /**
   * Schedule a single deferred sync of all dirty paths from `bAsyncUpdate=true` writes.
   *
   * Instead of scanning the entire registry (`invalidateAll`), only the paths written
   * during the batch, the signals below them and their ancestor state signals
   * (deduplicated) are synced.
   */
  private _scheduleBulkSync(): void {
    if (this._bulkSyncTimer === null) {
      this._bulkSyncTimer = setTimeout(() => {
        this._bulkSyncTimer = null;
        if (asInternal(this).bDestroyed) {
          this._pendingAsyncPaths.clear();
          return;
        }
        this._syncPending();
        this._told();
      }, 0);
    }
  }

  /**
   * Brings the signals in line with the asynchronous writes so far. Also before a
   * synchronous write: it compares with the signals, and a signal that lags behind would
   * hide a write back to the value from before the asynchronous one.
   */
  private _syncForRead(): void {
    // A computed reads signals: an asynchronous write so far has to be in them. Not while
    // a computed runs: a signal set then, which it has read already, would not make it run
    // again. The timer of the write does that.
    if (this._pendingAsyncPaths.size > 0 && !Signal.subtle.currentComputed()) this._syncPending();
  }

  private _syncPending(): void {
    if (this._pendingAsyncPaths.size === 0) return;
    // Told now: a binding that is not held at this moment has to catch up on it
    this._writes++;
    const dirty = this._pendingAsyncPaths;
    this._pendingAsyncPaths = new Set();
    // Called by a synchronous write: the timer has nothing left to do
    if (this._bulkSyncTimer !== null) {
      clearTimeout(this._bulkSyncTimer);
      this._bulkSyncTimer = null;
    }
    const invalidatedParents = new Set<string>();

    for (const path of dirty) {
      // Forced: a binding that wrote the path itself (setValue) shows that value, while the
      // signal may already hold the one written since
      this.registry.refresh(path, this._readPath, true);
      this.registry.invalidateChildren(path, this._readPath);
      if (this.registry.minDepth >= depthOf(path)) {
        continue; // no signal above this path
      }
      // Deduplicated ancestor invalidation
      let idx = path.lastIndexOf("/");
      while (idx > 0) {
        const parentPath = path.substring(0, idx);
        if (invalidatedParents.has(parentPath)) {
          break;
        }
        invalidatedParents.add(parentPath);
        this.registry.refresh(parentPath, this._readPath);
        idx = path.lastIndexOf("/", idx - 1);
      }
      if (!invalidatedParents.has("/")) {
        invalidatedParents.add("/");
        this.registry.refresh("/", this._readPath);
      }
    }
  }

  /** @since 0.1.0 */
  mergeProperty<P extends string & ModelPath<T>>(path: P, value: Partial<PathValue<T, P>>): boolean;
  /** @since 0.1.0 */
  mergeProperty(path: string, value: unknown, context?: Context): boolean;
  mergeProperty(path: string, value: unknown, context?: Context): boolean {
    this._writes++;
    this._merges++;
    const resolved = this._resolvePath(path, context);
    if (!resolved) {
      return false;
    }
    // Where setProperty() writes
    const resolvedPath = resolved.includes("//") ? withoutEmptySegment(resolved) : resolved;

    // Root path: delegate to setData with merge
    if (resolvedPath === "/") {
      if (typeof value === "object" && value !== null) {
        this.setData(value as T, true);
        return true;
      }
      return false;
    }

    const computedAncestor = this._findComputedAncestor(resolvedPath);
    if (computedAncestor) {
      Log.warning(
        `Cannot merge value at "${resolvedPath}": ` +
          (computedAncestor === resolvedPath
            ? "path is a computed signal (read-only)"
            : `ancestor "${computedAncestor}" is a computed signal (read-only)`),
        undefined,
        "ui5.model.signal.SignalModel",
      );
      return false;
    }

    if (this._leadsIntoPrototype(resolvedPath)) {
      Log.warning(
        `Cannot write at "${resolvedPath}": the path leads into a prototype`,
        undefined,
        "ui5.model.signal.SignalModel",
      );
      return false;
    }

    this._startMerge();
    this._syncPending();
    const existing = this._getObject(resolvedPath);
    // Like a merge with setData: only two arrays or two plain objects are merged
    if (
      (Array.isArray(existing) && Array.isArray(value)) ||
      (isPlainObject(existing) && isPlainObject(value))
    ) {
      // In-place merge: walk the payload, compare, overwrite, and fire signals in one pass.
      let changed = false;
      let frozen = false;
      this._writeDepth++;
      try {
        // Only this part of the data was looked at, so the flag stays
        const dropped = this._mayHoldUndefined && this._dropUndefined(existing, resolvedPath);
        changed =
          this._mergeInPlace(
            existing as Record<string, unknown>,
            value as Record<string, unknown>,
            resolvedPath,
          ) || dropped;
      } catch (error) {
        if (!(error instanceof NotWritable)) {
          // An error of the payload: the rows it changed until then are changed
          for (const binding of this._listBindings) binding._onMerge(resolvedPath);
          throw error;
        }
        frozen = true;
      } finally {
        this._writeDepth--;
        this._mergeLists = undefined;
      }
      // Data that cannot be written to, like a frozen object: rebuild all data, as a merge
      // with setData does, and put a merged copy at the path. A copy, since the rebuild
      // keeps a class instance above the path as it is, with what is frozen inside.
      if (frozen) {
        this.oData = deepExtend(Array.isArray(this.oData) ? [] : {}, this.oData) as T;
        this._mayHoldUndefined = false;
        const lastSlash = resolvedPath.lastIndexOf("/");
        const parent = this._getObject(resolvedPath.substring(0, lastSlash || 1));
        try {
          (parent as Record<string, unknown>)[resolvedPath.substring(lastSlash + 1)] = deepExtend(
            Array.isArray(existing) ? [] : {},
            this._getObject(resolvedPath) as object,
            value as object,
          );
        } finally {
          if (this.registry.size > 0) this.registry.invalidateAll(this._readPath);
          for (const binding of this._listBindings) binding._onMerge("/");
          this._observeData(this.oData);
        }
        this._told();
        return true;
      }
      if (changed && this.registry.size > 0) {
        for (const binding of this._listBindings) binding._onMerge(resolvedPath);
        this._invalidateParentSignals(resolvedPath);
      }
      // Objects the merge added are observed too
      if (changed) this._observeData(existing);
      // What is there already as payload, after changes made to it directly
      if (existing === value) this.checkUpdate();
      this._told();
      return true;
    }

    return this.setProperty(path, value, context);
  }

  /** @since 0.1.0 */
  override bindProperty(
    path: string,
    context?: Context,
    parameters?: object,
  ): SignalPropertyBinding {
    // ClientPropertyBinding's constructor is protected in type stubs but callable from subclasses at runtime
    const binding = new (SignalPropertyBinding as unknown as new (
      // oxlint-disable-next-line typescript/no-explicit-any -- UI5 type stubs: protected constructor workaround
      model: SignalModel<any>,
      path: string,
      context?: Context,
      params?: object,
    ) => SignalPropertyBinding)(this, path, context, parameters);
    binding._seenWrites = this._writes;
    return binding;
  }

  /**
   * A binding follows its path from its first change handler to its last: that is when
   * JSONModel holds a binding. One that is only read from, and never destroyed, costs nothing.
   *
   * @internal
   */
  addBinding(binding: Binding): void {
    (ClientModel.prototype as unknown as BindingKeeper).addBinding.call(this, binding);
    // Not a context binding, which follows no path
    if (!("_held" in binding)) return;
    const held = binding as unknown as Held;
    held._held = true;
    held._order = nextOrder();
    held.subscribe();
    // Written since the binding was last held: it has not heard of that. JSONModel's
    // binding hears at the next write anywhere, this one in the next microtask.
    if (held._seenWrites !== this._writes && held._subscribedPath) {
      // A merge changes rows in place, where the comparison of a list cannot see it
      if (held._seenMerges !== this._merges) held._missedMerge?.();
      // The write may have been below an object the binding is on: it cannot tell, and
      // fires once
      held._sameAgain = true;
      scheduleFlush(held, this._getSignal(held._subscribedPath));
    }
  }

  /** @internal */
  removeBinding(binding: Binding): void {
    (ClientModel.prototype as unknown as BindingKeeper).removeBinding.call(this, binding);
    if (!("_held" in binding)) return;
    const held = binding as unknown as Held;
    // An update still queued is taken now, as JSONModel's binding has it. The handler that
    // was removed is not told. A suspended binding checks at resume().
    held._seenWrites = this._writes;
    if (cancelFlush(held)) {
      try {
        held.checkUpdate();
      } catch {
        // A computed that fails: nothing to show
      }
    }
    held._seenMerges = this._merges;
    held._held = false;
    held.unsubscribe();
  }

  /** @since 0.1.0 */
  override bindList(
    path: string,
    context?: Context,
    sorters?: object | object[],
    filters?: object | object[],
    parameters?: object,
  ): SignalListBinding {
    const binding = new (SignalListBinding as unknown as new (
      // oxlint-disable-next-line typescript/no-explicit-any -- UI5 type stubs: protected constructor workaround
      model: SignalModel<any>,
      path: string,
      context?: Context,
      sorters?: object | object[],
      filters?: object | object[],
      params?: object,
    ) => SignalListBinding)(this, path, context, sorters, filters, parameters);
    binding._seenWrites = this._writes;
    binding._seenMerges = this._merges;
    return binding;
  }

  /** @since 0.1.0 */
  override bindTree(
    path: string,
    context?: Context,
    filters?: object | object[],
    parameters?: object,
    sorters?: object | object[],
  ): SignalTreeBinding {
    const binding = new (SignalTreeBinding as unknown as new (
      // oxlint-disable-next-line typescript/no-explicit-any -- UI5 type stubs: protected constructor workaround
      model: SignalModel<any>,
      path: string,
      context?: Context,
      filters?: object | object[],
      params?: object,
      sorters?: object | object[],
    ) => SignalTreeBinding)(this, path, context, filters, parameters, sorters);
    binding._seenWrites = this._writes;
    return binding;
  }

  /**
   * @param path Binding path to check
   * @param context Optional binding context for relative paths
   * @returns Whether the value at the given path is an array
   * @since 0.1.0
   */
  isList(path: string, context?: Context): boolean {
    const absolutePath = this._resolvePath(path, context);
    if (!absolutePath) return false;
    return Array.isArray(this._getObject(absolutePath));
  }

  /**
   * @param forceUpdate Whether to force bindings to re-evaluate
   * @param asyncMode Whether to update asynchronously
   * @returns The number of bindings, as Model.checkUpdate
   * @since 0.1.0
   */
  checkUpdate(forceUpdate?: boolean, asyncMode?: boolean): number {
    // The setter of observed data, called by a write of the model: the write notifies
    if (this._writeDepth > 0) return 0;
    this._writes++;
    this._mayHoldUndefined = true;
    // Bindings are told about writes through the model. This is for data changed without
    // it (refresh() after a change to getData(), or an assignment to observed data): bring
    // the signals in line, then let every binding check, as JSONModel does.
    if (!asyncMode && this.registry.size > 0) {
      flushNow();
      // What is still queued then, in a flush that is running: for a binding on an object
      // the only sign of a write below it. Noted before the signals are brought in line,
      // which queues the bindings on computeds without any write.
      for (const binding of asInternal(this).getBindings()) {
        if (binding instanceof SignalPropertyBinding && isQueued(binding)) binding._owed = true;
      }
      // Without notifying: every binding checks below. That covers the asynchronous
      // writes so far, as JSONModel's check cancels its timer.
      this.registry.invalidateAll(this._readPath, false);
      this._pendingAsyncPaths.clear();
      if (this._bulkSyncTimer !== null) {
        clearTimeout(this._bulkSyncTimer);
        this._bulkSyncTimer = null;
      }
      // Every binding checks below, so what is queued for one is dropped: the update of a
      // computed, which notifies its watchers itself, and those of a flush that is running
      // when a change handler has called this
      for (const binding of asInternal(this).getBindings()) {
        cancelFlush(binding);
        binding.watcher?.watch();
      }
    }
    try {
      return (ClientModel.prototype as unknown as ClientModelInternal).checkUpdate.call(
        this,
        forceUpdate,
        asyncMode,
      );
    } catch (error) {
      // A change handler or a computed threw, so the bindings after it were not checked.
      // Their signals are in line already and would not tell them: they check in the flush.
      for (const [subscribedPath, subscribed] of this.registry.subscribers) {
        const signal = this._getSignal(subscribedPath);
        for (const binding of subscribed instanceof Set ? subscribed : [subscribed]) {
          scheduleFlush(binding, signal);
        }
      }
      // A computed that is not read again never notifies its watcher again: read those now.
      for (const binding of asInternal(this).getBindings()) {
        for (const pending of binding.watcher?.getPending() ?? []) {
          try {
            pending.get();
          } catch {
            // a failing computed throws again at its next read
          }
        }
      }
      throw error;
    }
  }

  /** @since 0.1.0 */
  getSignal<P extends string & ModelPath<T>>(
    path: P,
  ): Signal.State<PathValue<T, P>> | Signal.Computed<PathValue<T, P>>;
  /** @since 0.1.0 */
  getSignal(path: string): Signal.State<unknown> | Signal.Computed<unknown>;
  getSignal(path: string): Signal.State<unknown> | Signal.Computed<unknown> {
    // The caller reads it: an asynchronous write so far has to be in it
    this._syncForRead();
    return this._getSignal(path, true);
  }

  /**
   * The signal a binding on `path` follows. With `pin`, a state signal stays when no binding
   * is on the path: for a caller that keeps it.
   *
   * @internal
   */
  _getSignal(path: string, pin = false): Signal.State<unknown> | Signal.Computed<unknown> {
    // If a parent path is a computed signal, subscribe to it instead, also if the path
    // has a state signal from before that computed was created.
    // Search bottom-up (closest ancestor first) so bindings track the
    // most specific computed. Uses lastIndexOf to avoid array allocation.
    if (this.registry.hasComputeds && !this.registry.isComputed(path)) {
      let idx = path.lastIndexOf("/");
      while (idx > 0) {
        const above = this.registry.computedAt(path, idx);
        if (above) return above;
        idx = path.lastIndexOf("/", idx - 1);
      }
    }

    const computed = this.registry.hasComputeds && this.registry.getComputed(path);
    return computed || this.registry.getOrCreate(path, baseGetObject.call(this, path), pin);
  }

  /** Per computed: its dependencies, and the state signals among them that it keeps alive */
  private readonly _deps = new Map<string, { all: string[]; pinned: Set<string> }>();
  /** Counts the writes and checks: a binding that was not held meanwhile has to catch up */
  private _writes = 0;
  /** Counts the merges among them */
  private _merges = 0;
  /** Per path: how many dependencies of computeds are there or below it */
  private readonly _readAt = new Map<string, number>();

  private _countReads(deps: string[], by: 1 | -1): void {
    for (const dep of deps) {
      for (let at = dep; at.length > 1; at = at.substring(0, at.lastIndexOf("/"))) {
        const count = (this._readAt.get(at) ?? 0) + by;
        if (count) this._readAt.set(at, count);
        else this._readAt.delete(at);
      }
    }
  }

  /** @since 0.1.0 */
  createComputed(
    path: string,
    deps: string[],
    // oxlint-disable-next-line typescript/no-explicit-any -- the values at `deps`, which no type relates to the paths
    fn: (...args: any[]) => unknown,
  ): Signal.Computed<unknown> {
    // Ensure dependency signals exist before creating the computed.
    // Skip deps that already exist -- they may be computed signals from
    // a chained computed, and getOrCreate would shadow them with orphaned state signals.
    if (path === "/") {
      // Reads and bindings below the root would not follow it
      throw new TypeError('Cannot create computed signal at "/": the root holds the data');
    }
    if (!path.startsWith("/") || path.endsWith("/")) {
      // No read would find it: reads resolve their path
      throw new TypeError(
        `Cannot create computed signal at "${path}": not an absolute path without trailing slash`,
      );
    }
    for (const dep of deps) {
      if (dep !== "/" && (!dep.startsWith("/") || dep.endsWith("/"))) {
        // No write would reach it
        throw new TypeError(
          `Cannot create computed signal at "${path}": dependency "${dep}" is not an absolute path without trailing slash`,
        );
      }
      if (this._reads(dep, path, new Set())) {
        throw new TypeError(`Cannot create computed signal at "${path}": it depends on itself`);
      }
    }
    // A copy: the caller's array may change, the dependencies of the computed do not
    deps = [...deps];
    // Its first run reads signals: the asynchronous writes so far have to be in them
    this._syncPending();
    const nested = this._findComputedAncestor(path) !== null;
    const pinned = new Set(deps.filter((dep) => !this.registry.isComputed(dep)));
    for (const dep of pinned) this.registry.getOrCreate(dep, this._readPath(dep), true);
    let result: Signal.Computed<unknown>;
    try {
      result = this.registry.addComputed(path, deps, fn, this._readDependency);
    } catch (error) {
      // Nothing has changed: the signals created for its dependencies go again, and what
      // its first run made the registry keep
      for (const dep of pinned) this.registry.unpin(dep);
      this._forgetUnread(deps);
      throw error;
    }
    // The state signal of the path is gone, and with it the pins the readers of a computed
    // removed here before had on it
    if (this._readAt.has(path)) {
      for (const other of this._deps.values()) other.pinned.delete(path);
    }
    this._writes++;
    this._deps.set(path, { all: deps, pinned });
    this._countReads(deps, 1);
    // Bindings at this path or below it have to follow the new computed. They are on state
    // signals, which the index lists, unless they follow a computed further up.
    this._resubscribe(nested ? this._subscribedAt(path) : [path, ...this.registry.below(path)]);
    this._told();
    return result;
  }

  /**
   * @param path Path of the computed signal to remove
   * @since 0.1.0
   */
  removeComputed(path: string): void {
    if (!this.registry.removeComputed(path, this._readDependency)) return;
    this._writes++;
    const own = this._deps.get(path);
    this._deps.delete(path);
    this._countReads(own?.all ?? [], -1);
    // The computeds that read exactly this path follow its state signal from now on, and
    // keep it alive as they do with their other dependencies
    for (const other of this._readAt.has(path) ? this._deps.values() : []) {
      if (other.all.includes(path) && !other.pinned.has(path)) {
        this.registry.getOrCreate(path, this._readPath(path), true);
        other.pinned.add(path);
      }
    }
    this.registry.release(path);
    for (const dep of own?.pinned ?? []) this.registry.unpin(dep);
    // What the registry keeps for the readers of a path goes with the last of them: here
    // for the path itself, and for the paths this computed read
    this._forgetUnread([path, ...(own?.all ?? [])]);
    // Bindings at the path or below it follow the data again. Those below had no signal
    // of their own, so no index lists them.
    this._resubscribe(this._subscribedAt(path));
    this._told();
  }

  /**
   * Used by a binding's refresh(): the signals at `path` and below it follow the data, and
   * the bindings of those that changed are told.
   *
   * @internal
   */
  _syncSignals(path: string): void {
    this._writes++;
    this._mayHoldUndefined = true;
    // As a synchronous write: the asynchronous ones so far are told now. Told again by
    // their timer, a binding on an object would fire twice.
    this._syncPending();
    this.registry.sync(path, this._readPath);
    // A list below whose array got a row is the same array: it checks itself
    this.registry.tellBelow(path);
    // What has changed below is news for the lists at the path and above it, which sort
    // and filter by it: they check their rows. The signals stay as they are: a computed on
    // an object that is still the same does not run.
    for (let at = path; ; at = at.substring(0, at.lastIndexOf("/")) || "/") {
      this.registry.tell(at);
      if (at === "/") break;
    }
  }

  /** Lets the registry forget `paths` and the paths above them, where no computed reads them. */
  private _forgetUnread(paths: string[]): void {
    for (const start of paths) {
      for (let at = start; at.length > 1; at = at.substring(0, at.lastIndexOf("/"))) {
        if (this.registry.remembers(at) && !this._isRead(at)) this.registry.forget(at);
      }
    }
  }

  /** Whether a read of `dep` reads `path`: itself, or through the computeds on the way. */
  private _reads(dep: string, path: string, seen: Set<string>): boolean {
    if (dep === path || dep.startsWith(`${path}/`)) return true;
    // The closest computed at `dep` or above it is the one a read goes through
    for (let at = dep; at.length > 1; at = at.substring(0, at.lastIndexOf("/"))) {
      const computed = this._deps.get(at);
      if (!computed) continue;
      if (seen.has(at)) return false;
      seen.add(at);
      return computed.all.some((next) => this._reads(next, path, seen));
    }
    return false;
  }

  /** Whether a computed reads `path` or a path below it. */
  private _isRead(path: string): boolean {
    return this._readAt.has(path);
  }

  /** Used by binding classes to check whether a signal is registered directly at `path`. @internal */
  _getExactSignal(path: string): Signal.State<unknown> | Signal.Computed<unknown> | undefined {
    return this.registry.get(path);
  }

  /**
   * Fast path for resolving a path with optional context.
   * Avoids calling ClientModel.prototype.resolve when the path is already an
   * absolute path without a trailing slash (the common case).
   */
  private _resolvePath(path: string, context?: Context): string | undefined {
    if (
      !context &&
      typeof path === "string" &&
      path.length > 0 &&
      path.charCodeAt(0) === 47 &&
      (path.length === 1 || path.charCodeAt(path.length - 1) !== 47)
    ) {
      return path;
    }
    return asInternal(this).resolve(path, context);
  }

  /** Used by binding classes, not part of the public API. @internal */
  _getObject(path: string, context?: object): unknown {
    // If context is a raw data object (not a Context instance), navigate into it directly.
    // This is needed for FilterProcessor/SorterProcessor which pass raw list items as context.
    // A falsy item ("" or 0 in a sorted list) is a context too, as in JSONModel.
    // An absolute path ignores the context and is resolved below.
    if (
      context != null &&
      typeof (context as Context).getPath !== "function" &&
      path?.charCodeAt(0) !== 47
    ) {
      // A filter with only a test function reads without a path
      if (!path) return context;
      let node: unknown = context;
      let start = 0;
      while (start < path.length) {
        const end = path.indexOf("/", start);
        const part = end === -1 ? path.substring(start) : path.substring(start, end);
        if (!part) break;
        if (!node) return node;
        node = (node as Record<string, unknown>)[part];
        if (end === -1) break;
        start = end + 1;
      }
      return node;
    }

    let node: unknown = this.oData;

    const resolvedPath = this._resolvePath(path, context as Context | undefined);
    if (!resolvedPath) {
      return null;
    }

    // Computed signals live in the registry, not in oData.
    // Return the computed value so list/tree bindings can see it.
    const computed = this.registry.hasComputeds && this.registry.getComputed(resolvedPath);
    if (computed) {
      this._syncForRead();
      return computed.get();
    }

    if (resolvedPath === "/") {
      return this.oData;
    }

    let start = 1;
    if (this.registry.hasComputeds) {
      // The closest computed above the path. One above that one is not read: it would
      // become a dependency of the reader, and its error the reader's.
      for (
        let idx = resolvedPath.lastIndexOf("/");
        idx > 0;
        idx = resolvedPath.lastIndexOf("/", idx - 1)
      ) {
        const above = this.registry.computedAt(resolvedPath, idx);
        if (above) {
          this._syncForRead();
          node = above.get();
          start = idx + 1;
          break;
        }
      }
    }
    while (start < resolvedPath.length) {
      const end = resolvedPath.indexOf("/", start);
      const part = end === -1 ? resolvedPath.substring(start) : resolvedPath.substring(start, end);
      if (!part) break;
      if (!node) {
        return node;
      }
      node = (node as Record<string, unknown>)[part];
      if (end === -1) break;
      start = end + 1;
    }
    return node;
  }

  /**
   * Returns the computed ancestor path if the resolved path, or any ancestor
   * of it, is a computed signal. Returns `null` if no computed is in the path.
   */
  private _findComputedAncestor(resolvedPath: string): string | null {
    if (!this.registry.hasComputeds) {
      return null;
    }
    if (this.registry.isComputed(resolvedPath)) {
      return resolvedPath;
    }
    // From the top, without an array of the segments: this runs on every write
    for (
      let idx = resolvedPath.indexOf("/", 1);
      idx !== -1;
      idx = resolvedPath.indexOf("/", idx + 1)
    ) {
      if (this.registry.computedAt(resolvedPath, idx)) return resolvedPath.substring(0, idx);
    }
    return null;
  }

  /**
   * Whether a write at `path` would land in a prototype instead of in the data: through a
   * `__proto__` segment, or through something the data only inherits, like `constructor` or
   * a method. JSONModel makes such a write. `walk`: the caller has seen a reason to look.
   */
  private _leadsIntoPrototype(path: string, walk = false): boolean {
    // Runs on every write, and nearly every path ends here
    if (!walk && !path.includes("__proto__") && !path.includes("constructor")) return false;
    const parts = path.substring(1).split("/");
    // Wherever it is: autoCreatePaths may create the objects before it
    if (parts.includes("__proto__")) return true;
    let node: unknown = this.oData;
    // Walked as _getObject does, so also through a truthy primitive: it has a prototype too.
    // Not the last segment: there, "constructor" becomes a property of the data.
    for (let i = 0; i < parts.length - 1 && node; i++) {
      if (!Object.hasOwn(node, parts[i]) && parts[i] in Object(node)) return true;
      node = (node as Record<string, unknown>)[parts[i]];
    }
    return false;
  }

  /**
   * Creates the missing objects along `path` and returns the last one.
   * Only null and undefined count as missing: an existing value is never replaced, so the
   * result is `undefined` when a primitive is in the way.
   */
  private _createPath(path: string): Record<string, unknown> | undefined {
    const isContainer = (value: unknown): boolean =>
      value !== null && (typeof value === "object" || typeof value === "function");
    let createdAt = "";
    if (this.oData == null) {
      this.oData = {} as T;
      createdAt = "/";
    } else if (!isContainer(this.oData)) {
      return undefined;
    }
    let node = this.oData as Record<string, unknown>;
    let current = "";

    for (const part of path.substring(1).split("/")) {
      if (part === "" || part === "__proto__") {
        continue;
      }
      // Own properties only: "constructor" must not lead into Object
      if (!Object.hasOwn(node, part) || node[part] == null) {
        this._assign(node, part, {});
        if (Array.isArray(node) || isPlainObject(node)) this._observeData(node[part], node, part);
        createdAt ||= current + "/" + part;
        // A new element can grow the array
        if (Array.isArray(node)) {
          this.registry.set(lengthPath(current), node.length);
        }
      } else if (!isContainer(node[part])) {
        return undefined;
      }
      node = node[part] as Record<string, unknown>;
      current += "/" + part;
    }
    // Notified here, because strictLeafCheck can still reject the write itself.
    // Bindings below a created object showed the null that was there before.
    if (createdAt && this.registry.size > 0) {
      this.registry.set(createdAt, baseGetObject.call(this, createdAt));
      this._invalidateParentSignals(createdAt);
      this.registry.invalidateChildren(createdAt, this._readPath);
    }
    return node;
  }

  private _invalidateParentSignals(path: string, above = false): void {
    if (this.registry.minDepth >= depthOf(path)) {
      return;
    }
    let idx = path.lastIndexOf("/");
    while (idx > 0) {
      const parentPath = path.substring(0, idx);
      this.registry.refresh(parentPath, this._readPath, false, above);
      idx = path.lastIndexOf("/", idx - 1);
    }
    this.registry.refresh("/", this._readPath, false, above);
  }

  /**
   * JSONModel's merge rebuilds the data and leaves out every key that holds undefined, and
   * with them the trailing undefined entries of an array (other undefined entries become
   * holes). Does the same in place at `path` and below.
   *
   * @returns Whether anything was dropped.
   */
  private _dropUndefined(root: object, path: string): boolean {
    const keys: string[] = [];
    let noticed = false;
    let lists: Map<string, SignalListBinding[]> | undefined;
    const changed = (node: object, shorter: boolean): void => {
      noticed = true;
      if (this.registry.size === 0) return;
      const below = path === "/" ? "" : path;
      const at = keys.length > 0 ? `${below}/${keys.join("/")}` : path;
      // A list above has a changed row. A list on a shorter array itself as well: it must
      // not take that array for its own. Other keys of an array are nothing a list compares.
      // Not _onRowChange(): the rows have changed already, a copy would be of the new ones.
      // The root is no row of any list.
      if (shorter || (!Array.isArray(node) && at !== "/")) {
        // By path, not every list of the model for each node
        lists ??= this._listsByPath();
        const full = shorter ? `${at}/` : at;
        for (let slash = 0; slash !== -1; slash = full.indexOf("/", slash + 1)) {
          for (const binding of lists.get(full.substring(0, slash + 1)) ?? []) {
            binding._rowChanged = true;
          }
        }
      }
      this.registry.set(at, node);
      if (Array.isArray(node)) this.registry.set(lengthPath(at), node.length);
      this._invalidateParentSignals(at);
    };
    const visit = (child: unknown, key: string): void => {
      if (typeof child !== "object" || child === null) return;
      keys.push(key);
      walk(child);
      keys.pop();
    };
    // Each object once: data may refer to itself
    const seen = new WeakSet<object>();
    const walk = (node: object): void => {
      const list = Array.isArray(node);
      if ((!list && !isPlainObject(node)) || seen.has(node)) return;
      seen.add(node);
      // JSONModel's rebuild leaves nothing frozen behind. Thrown like the write that such
      // an object refuses: the merge then rebuilds the data. Not for mergeProperty, which
      // rebuilds only if its own write fails.
      if (path === "/" && !Object.isExtensible(node)) throw new NotWritable();
      const entries = node as Record<string, unknown>;
      let dropped = false;
      let used = 0;
      // for...in, as JSONModel's merge: it skips the holes of an array and sees its other keys
      for (const key in entries) {
        if (entries[key] === undefined || key === "__proto__") {
          try {
            delete entries[key];
          } catch (error) {
            throw refused(error);
          }
          dropped = true;
        } else {
          // Only an array index counts for the length, not a key like "1.5"
          const index = Number(key);
          if (list && index >= used && String(index >>> 0) === key) used = index + 1;
          visit(entries[key], key);
        }
      }
      const shorter = list && used < node.length;
      if (shorter) {
        try {
          node.length = used;
        } catch (error) {
          throw refused(error);
        }
      }
      if (dropped || shorter) changed(node, shorter);
    };
    walk(root);
    return noticed;
  }

  /**
   * In-place merge + signal notification in a single pass.
   *
   * Walks the payload, compares against existing data, overwrites in-place,
   * and fires signals for changed paths, instead of a deep clone of all data.
   *
   * Incoming object/array values are cloned via deepExtend to prevent
   * the caller from holding references into the model's internal data.
   *
   * @returns `true` if any property within this subtree changed.
   */
  /** The list bindings that a merge has not yet told of a changed row, by the path above their rows */
  private _mergeLists: Map<string, SignalListBinding[]> | undefined;

  private _startMerge(): void {
    for (const binding of this._listBindings) binding._beforeMerge();
  }

  private _listsByPath(): Map<string, SignalListBinding[]> {
    const lists = new Map<string, SignalListBinding[]>();
    for (const binding of this._listBindings) {
      const below = binding._below;
      // Not subscribed: above nothing
      if (!below) continue;
      const same = lists.get(below);
      if (same) same.push(binding);
      else lists.set(below, [binding]);
    }
    return lists;
  }

  private _mergeInPlace(
    target: Record<string, unknown>,
    source: Record<string, unknown>,
    basePath: string,
  ): boolean {
    let changed = false;
    const hasSignals = this.registry.size > 0;

    // for...in, as JSONModel's merge: inherited keys of the payload are merged too
    for (const key in source) {
      // Like JSONModel's merge
      if (key === "__proto__") {
        continue;
      }
      const childPath = basePath ? `${basePath}/${key}` : `/${key}`;
      // Own properties only: an inherited one ("constructor") is not merged into
      const oldValue = Object.hasOwn(target, key) ? target[key] : undefined;
      let newValue = source[key];
      // Like JSONModel's deepExtend: an undefined value in the payload changes nothing.
      // Nor does the object that is there already; data that refers to itself ends here.
      if (newValue === undefined || (newValue === oldValue && typeof newValue === "object")) {
        continue;
      }
      // An array of plain values is not changed in place: a control holds the array it
      // wrote (the selected keys of a sap.m.MultiComboBox) and takes it for its old value
      let replaced = false;
      if (
        Array.isArray(oldValue) &&
        Array.isArray(newValue) &&
        // shortcut: the copy below walks the length, which for an array with one entry
        // far out is most of it holes; such an array is merged in place by its keys
        oldValue.length <= 1_000_000 &&
        newValue.length <= 1_000_000 &&
        !oldValue.some((item) => item !== null && typeof item === "object") &&
        // An array that holds more than its elements is merged in place, key by key
        !hasNamedKeys(oldValue) &&
        !hasNamedKeys(newValue)
      ) {
        const merged: unknown[] = oldValue.slice();
        newValue.forEach((item, index) => {
          if (item !== undefined) merged[index] = item;
        });
        if (
          merged.length === oldValue.length &&
          merged.every((item, index) => Object.is(item, oldValue[index]))
        ) {
          continue;
        }
        newValue = merged;
        replaced = true;
      }

      if (
        !replaced &&
        ((Array.isArray(oldValue) && Array.isArray(newValue)) ||
          (isPlainObject(oldValue) && isPlainObject(newValue)))
      ) {
        // Same container type (both arrays or both plain objects): recurse in-place.
        // Arrays are merged by index, matching deepExtend behavior.
        if (
          this._mergeInPlace(
            oldValue as Record<string, unknown>,
            newValue as Record<string, unknown>,
            childPath,
          )
        ) {
          changed = true;
        }
      } else if (
        !Object.is(oldValue, newValue) &&
        // Equal non-merged objects (e.g. two Dates with the same time or two equal class
        // instances) are no change for bindings or JSONModel
        !(
          typeof oldValue === "object" &&
          oldValue !== null &&
          typeof newValue === "object" &&
          newValue !== null &&
          deepEqual(oldValue, newValue)
        )
      ) {
        changed = true;
        // A list binding compares values: another instance with the same content is no change
        let rowChanged: boolean | undefined;
        // Dropped at the end of the merge: see the finally of its callers
        const lists = (this._mergeLists ??= this._listsByPath());
        // The paths above the value, not every list of the model: a table with a Select in
        // each row has thousands
        for (let at = 0; at !== -1 && lists.size > 0; at = childPath.indexOf("/", at + 1)) {
          const below = childPath.substring(0, at + 1);
          const bindings = lists.get(below);
          if (bindings && (rowChanged ??= !deepEqual(oldValue, newValue))) {
            for (const binding of bindings) binding._onRowChange();
            // Once per merge is enough
            lists.delete(below);
          }
        }
        // Clone incoming arrays and plain objects to prevent external mutation, with the
        // function JSONModel's merge uses: class instances inside stay the same instances.
        let stored = newValue;
        if (Array.isArray(newValue)) {
          stored = deepExtend([], newValue);
        } else if (isPlainObject(newValue)) {
          stored = deepExtend({}, newValue);
        }
        try {
          target[key] = stored;
        } catch (error) {
          throw refused(error);
        }
        if (hasSignals) {
          this.registry.set(childPath, target[key]);
          this.registry.invalidateChildren(childPath, this._readPath);
          // A merged length decides which elements exist
          if (key === "length" && Array.isArray(target)) {
            this.registry.invalidateChildren(basePath || "/", this._readPath);
          }
        }
      }
    }
    if (changed && hasSignals) {
      // Update the base path signal (the object reference hasn't changed, but contents have).
      // Parent invalidation above the merge root is handled once by the top-level caller.
      const effectivePath = basePath || "/";
      this.registry.set(effectivePath, target);
      if (Array.isArray(target)) {
        this.registry.set(lengthPath(effectivePath), target.length);
      }
    }
    return changed;
  }

  /** Used by binding classes, not part of the public API. @internal */
  _subscribe(path: string, binding: Subscriber): void {
    this.registry.subscribe(path, binding);
  }

  /** Used by binding classes, not part of the public API. @internal */
  _unsubscribe(path: string, binding: Subscriber): void {
    this.registry.unsubscribe(path, binding);
  }

  /** Re-subscribes the bindings at `path` and below it: they have to follow another signal. */
  /** The paths at `path` or below it that have a binding: a scan of all of them. */
  private _subscribedAt(path: string): string[] {
    const prefix = path + "/";
    return [...this.registry.subscribers.keys()].filter(
      (at) => at === path || at.startsWith(prefix),
    );
  }

  private _resubscribe(paths: string[]): void {
    // Collected first: subscribe() changes the map
    const bindings: [string, Subscriber][] = [];
    for (const subscribedPath of new Set(paths)) {
      const subscribed = this.registry.subscribers.get(subscribedPath);
      if (!subscribed) continue;
      for (const binding of subscribed instanceof Set ? subscribed : [subscribed]) {
        bindings.push([subscribedPath, binding]);
      }
    }
    for (const [subscribedPath, binding] of bindings) {
      // Leaving and coming back is no leaving: the path can get a computed again
      const released = this.registry.isReleased(subscribedPath);
      binding.subscribe();
      if (released) this.registry.keepReleased(subscribedPath);
      // The other signal may hold another value
      scheduleFlush(binding, this._getSignal(subscribedPath));
    }
  }

  /** @since 0.1.0 */
  override destroy(): void {
    // Cancel any pending async bulk sync timer
    if (this._bulkSyncTimer !== null) {
      clearTimeout(this._bulkSyncTimer);
      this._bulkSyncTimer = null;
    }
    this._pendingAsyncPaths.clear();
    // Abort all in-flight loadData requests (matching JSONModel's XHR abort behavior)
    this._abortController?.abort();
    this._abortController = null;
    // No change event after destroy()
    for (const binding of asInternal(this).getBindings()) cancelFlush(binding);
    this._listBindings.clear();
    this._deps.clear();
    this._readAt.clear();
    this.registry.destroy();
    super.destroy();
  }
}

/**
 * The path a write with an empty segment goes to: JSONModel reads the parent up to that
 * segment, so "//name" is written at "/name", where the bindings are.
 */
function withoutEmptySegment(path: string): string {
  const lastSlash = path.lastIndexOf("/");
  const name = path.substring(lastSlash + 1);
  if (!name) return path;
  let parent = path.substring(0, lastSlash);
  const empty = parent.indexOf("//");
  if (empty >= 0) parent = parent.substring(0, empty);
  return `${parent.replace(/\/+$/, "")}/${name}`;
}

// eslint-disable-next-line @typescript-eslint/unbound-method -- compared, and called with the model
const baseGetProperty: unknown = SignalModel.prototype.getProperty;
// eslint-disable-next-line @typescript-eslint/unbound-method -- as above
const baseGetObject: (path: string, context?: object) => unknown = SignalModel.prototype._getObject;
