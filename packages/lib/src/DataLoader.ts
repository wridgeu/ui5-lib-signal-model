import Log from "sap/base/Log";
import { flushNow } from "./FlushQueue";

/** What a failed loadData reports, as JSONModel does */
export type LoadFailure = {
  message: string;
  statusCode: number;
  statusText: string;
  responseText?: string;
};

/** Host callbacks needed by DataLoader to apply loaded data and fire UI5 request events. */
export interface DataLoaderHost<T extends object> {
  isDestroyed(): boolean;
  isCacheEnabled(): boolean;
  setData(data: T | Partial<T>, merge?: boolean): void;
  fireRequestSent(parameters: Record<string, unknown>): void;
  fireRequestCompleted(parameters: Record<string, unknown>): void;
  fireRequestFailed(errorInfo: LoadFailure): void;
}

// What jQuery's toType() does not call "object"
const NON_PLAIN_TYPES = new Set([
  "Boolean",
  "Number",
  "String",
  "Date",
  "RegExp",
  "Error",
  "Symbol",
]);

/** Parameters as jQuery.param writes them, which is what JSONModel sends. */
function toQuery(parameters: Record<string, unknown> | unknown[]): string {
  const pairs: string[] = [];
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
      !NON_PLAIN_TYPES.has(Object.prototype.toString.call(value).slice(8, -1))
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
 * HTTP/JSON transport layer for SignalModel (`loadData`, `dataLoaded`, abort handling).
 */
export default class DataLoader<T extends object> {
  private _importChain: Promise<void> = Promise.resolve();
  private _abortController: AbortController | null = new AbortController();

  constructor(private readonly host: DataLoaderHost<T>) {}

  load(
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
    const effectiveCache = cache === undefined ? this.host.isCacheEnabled() : cache;
    const info = "cache=" + effectiveCache + ";bMerge=" + merge;
    const infoObject = { cache: effectiveCache, merge };

    // Requests without a body carry the parameters in the URL, as jQuery.ajax
    const inUrl = method === "GET" || method === "HEAD";
    // Empty for an empty object: no "?" without a query then, and no body
    let paramString: string;
    try {
      paramString =
        typeof parameters === "string" ? parameters : parameters ? toQuery(parameters) : "";
    } catch (error) {
      if (isAsync) return Promise.reject(error);
      throw error;
    }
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

    this.host.fireRequestSent({
      url,
      type: sentType,
      async: isAsync,
      headers: customHeaders,
      info,
      infoObject,
    });
    // The model is destroyed, also by a requestSent handler: no request, and the promise
    // stays pending, as JSONModel's
    if (this.host.isDestroyed()) {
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
        this.host.setData(data as Partial<T>, true);
      } else {
        this.host.setData(data as T);
      }
      // A requestCompleted handler finds the bindings updated, as with JSONModel
      flushNow();
      this.host.fireRequestCompleted({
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
      this.host.fireRequestCompleted({
        url,
        type: sentType,
        async: isAsync,
        headers: customHeaders,
        info,
        infoObject,
        success: false,
        errorobject: errorInfo,
      });
      this.host.fireRequestFailed(errorInfo);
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
          if (this.host.isDestroyed()) return never();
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
          if (this.host.isDestroyed()) return never();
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

  dataLoaded(): Promise<void> {
    return this._importChain;
  }

  destroy(): void {
    this._abortController?.abort();
    this._abortController = null;
  }
}
