# ui5-lib-signal-model

A reactive, signal-based UI5 model that replaces JSONModel as a drop-in. Uses the [TC39 Signals proposal](https://github.com/tc39/proposal-signals) polyfill internally, replacing poll-based `checkUpdate()` with push-based, path-specific signal notifications.

> [!CAUTION]
> This is an **experimental proof of concept** exploring reactive primitives in the UI5 ecosystem. Treat it as a technical exploration and learning exercise, not a production-ready library.
>
> A minor version may be published to npm so that others can try it out and experiment. This does **not** indicate production readiness. The API surface may change without notice between releases.

## Install

```bash
npm install ui5-lib-signal-model
```

> [!NOTE]
> The npm package ships both `dist/` and `src/` -- see [Serving the library](#serving-the-library) for why and when each is used.

### TypeScript

Add the library to `compilerOptions.types` so TypeScript can resolve the type declarations. If your app does not already depend on UI5 typings, install them too (`@sapui5/types` works as well):

```bash
npm install -D @openui5/types
```

```json
{
  "compilerOptions": {
    "types": ["@openui5/types", "ui5-lib-signal-model"]
  }
}
```

### Serving the library

The npm package ships both pre-built distributables (`dist/`) and TypeScript sources (`src/`). There are three ways to serve the library in your app:

#### Option A: Pre-built (recommended)

The package includes a [UI5 build manifest](https://github.com/SAP/ui5-tooling/blob/main/rfcs/0006-local-dependency-resolution.md) (`dist/.ui5/build-manifest.json`). UI5 Tooling v4+ detects it automatically and serves the pre-built JavaScript from `dist/` with no extra configuration:

```bash
npm install ui5-lib-signal-model
# That's it. `ui5 serve` picks up the build manifest.
```

No transpile tooling, no middleware, no additional `ui5.yaml` changes.

#### Option B: Transpile from source

If you prefer to serve from TypeScript sources (e.g. for debugging with source maps), install [`ui5-tooling-transpile`](https://github.com/ui5-community/ui5-ecosystem-showcase/tree/main/packages/ui5-tooling-transpile) and enable `transpileDependencies` in your app's `ui5.yaml`:

```bash
npm install -D ui5-tooling-transpile
```

```yaml
# ui5.yaml
server:
  customMiddleware:
    - name: ui5-tooling-transpile-middleware
      afterMiddleware: compression
      configuration:
        transpileDependencies: true
```

This transpiles the library's `.ts` sources on the fly during `ui5 serve`.

#### Option C: Static serving (workaround)

If neither option works for your setup, you can mount the pre-built resources manually using [`ui5-middleware-servestatic`](https://github.com/ui5-community/ui5-ecosystem-showcase/tree/main/packages/ui5-middleware-servestatic) (or a similar community middleware) and point it at the `dist/resources` folder in `node_modules`:

```bash
npm install -D ui5-middleware-servestatic
```

```yaml
# ui5.yaml
server:
  customMiddleware:
    - name: ui5-middleware-servestatic
      afterMiddleware: compression
      configuration:
        rootPath: node_modules/ui5-lib-signal-model/dist/resources
```

## Setup

Add the library dependency to your `manifest.json`:

```json
{
  "sap.ui5": {
    "dependencies": {
      "libs": {
        "ui5.model.signal": {}
      }
    }
  }
}
```

### UI5 Version Compatibility

- **Minimum supported version:** OpenUI5 / SAPUI5 **`1.143.0+`** (developed and verified against `1.154.0`).
- **OpenUI5 / SAPUI5 `1.120 LTS` – `1.142`:** `SignalModel`, `SignalPropertyBinding`, `SignalListBinding`, `Lib.init({ apiVersion: 2 })`, and `Messaging` all work on `1.120+`. The **only** API requiring `1.143.0+` is `ClientTreeBinding.prototype.cloneData` (and `oTreeData` snapshotting in `ClientTreeBinding`'s constructor), which `SignalTreeBinding` delegates to directly without shipping a fallback shim. If you need to target `1.120 LTS` and use `bindTree()`, you can either avoid `SignalTreeBinding` or add a small `cloneData` (`structuredClone` + fallback symbol) and `oTreeData` snapshot shim in a subclass/fork.

## Usage

```typescript
import SignalModel from "ui5/model/signal/SignalModel";

// Drop-in replacement for JSONModel
const model = new SignalModel({
  customer: { name: "Alice", age: 28 },
  orders: [],
});

// Works with standard XML view bindings
// {/customer/name}, {/orders}, etc.
```

### Typed Model

```typescript
interface AppData {
  customer: { name: string; age: number };
  orders: Array<{ id: number; total: number }>;
}

const model = new SignalModel<AppData>({
  customer: { name: "Alice", age: 28 },
  orders: [],
});

model.getProperty("/customer/name"); // string (typed)
model.getSignal("/customer/age"); // Signal<number>
```

The types give a known path its value type and completion in the editor. They do not reject anything: a path that is not in the type, or a value of another type, falls back to the untyped signature of JSONModel (`path: string, value: unknown`), because paths are often built at run time.

Path types follow the same conventions as UI5's typed model patterns from `@openui5/types`.

### Declarative Binding

SignalModel works with standard UI5 declarative bindings in XML views, one-way and two-way:

```xml
<!-- Property binding -->
<Input value="{/customer/name}" />
<Text text="{/customer/name}" />

<!-- List binding -->
<List items="{/orders}">
  <StandardListItem title="{id}" description="{total}" />
</List>

<!-- Tree binding -->
<Tree items="{path: '/org', parameters: {arrayNames: ['children']}}">
  <StandardTreeItem title="{name}" />
</Tree>

<!-- Named model -->
<Text text="{signals>/customer/name}" />

<!-- Expression binding -->
<Text text="{= ${/customer/name} + ' (' + ${/customer/age} + ')'}" />
```

## Computed Signals

Derived values that update automatically when dependencies change:

```typescript
model.createComputed("/fullName", ["/firstName", "/lastName"], (first, last) => `${first} ${last}`);

// Bind to it like any other path
// <Text text="{/fullName}" />
```

### Computed Signal Immutability

Computed signals are **define-once**: `createComputed` throws a `TypeError` on a path that already holds a computed, on a path or a dependency that is not absolute or ends with a slash, on dependencies that lead back to the path, and on a path that was already read as plain data on exactly that path: through a binding with a change handler (every binding of a control), through `getSignal`, or as a dependency of another computed. So create a computed before the computeds that depend on it. A binding on a path below it (`/user/name` before `createComputed("/user", …)`) is fine and follows the computed. To redefine a computed, call `removeComputed` first. The path can get a new one as long as a binding that was on it stays, or nothing has read it as plain data since; a binding or a `getSignal` that arrives after the removal makes it a path like any other.

```typescript
model.createComputed("/total", ["/price", "/tax"], (p, t) => p * (1 + t));

// Throws -- computed already exists at /total:
model.createComputed("/total", ["/price"], (p) => p);

// Correct -- remove first, then redefine:
model.removeComputed("/total");
model.createComputed("/total", ["/price"], (p) => p);
```

> **Why define-once?** Both the [TC39 Signals proposal](https://github.com/tc39/proposal-signals) and [MobX 6](https://mobx.js.org/computeds.html) treat computed values as immutable. A `Signal.Computed`'s derivation function is fixed at construction. MobX 6 enforces "every field can be annotated only once" and provides no public API to replace a `ComputedValue`'s derivation. UI5 formatters, the closest existing equivalent, are also fixed in code and never replaced at runtime.
>
> **Declarative binding bridge.** UI5 bindings declared in XML views are managed by the framework. While developers _can_ access bindings programmatically (`getBinding`, `unbindProperty`, etc.), the common pattern in Fiori/UI5 applications is declarative -- bindings are declared in XML and the developer never touches them directly. Bindings therefore move to a redefined computed by themselves (see [below](#creating-removing-and-redefining-while-bound)), regardless of how they were created.

### Computed Signals That Throw

An error thrown by a computed's function is not turned into a value:

- `getProperty`, `getObject` and a new binding on the path rethrow the error until a dependency changes and the function succeeds again. This is how `Signal.Computed` behaves, and how JSONModel behaves when a formatter throws.
- A binding that already shows a value keeps it. The error is logged, and other bindings update as usual. `model.refresh()` throws the error, as it throws the error of a change handler; the other bindings still update, in the next microtask. `refresh()` and `resume()` of a binding on the failing computed throw it as well.
- `createComputed` runs the function once. If that first run throws, `createComputed` throws and nothing changes (after a `removeComputed`, the bindings keep following the data), so the function must handle the data the model holds at that moment (for example before `loadData` has finished).

### Creating, Removing and Redefining While Bound

A `Signal.Computed` has a fixed function, so changing what a path derives means another signal object at that path. Whatever used the old one has to move to the new one. The model does that whenever `createComputed` or `removeComputed` is called:

| What exists                                             | After `createComputed(path)`        | After `removeComputed(path)`        |
| ------------------------------------------------------- | ----------------------------------- | ----------------------------------- |
| Bindings on the path or below it (property, list, tree) | follow the computed                 | follow the model's data at the path |
| Computeds that depend on the path or on a path below it | run again with the computed's value | run again with the model's data     |

A binding on exactly the path makes `createComputed` throw, as described above, unless it was on the path already when a computed there was removed. The bindings re-subscribe at once and check their value in the next microtask, so a control shows the new value without a write to one of the inputs.

```mermaid
flowchart LR
  S1["State: /users"] --> C1["Computed: /currentUser"]
  S2["State: /selectedId"] --> C1
  C1 -->|"watched by"| B1["Binding: {/currentUser/name}"]
  C1 -->|"read by"| D1["Computed: /greeting"]
  Redef["removeComputed / createComputed('/currentUser')"] -.->|"re-subscribes, then checks"| B1
  Redef -.->|"runs again"| D1
```

```typescript
// XML view has: <Text text="{/total}" />

model.removeComputed("/total");
model.createComputed("/total", ["/newPrice", "/newTax"], (p, t) => p * (1 + t));
// The text shows the new formula's value and follows /newPrice and /newTax.

model.removeComputed("/total");
// The text shows the model's data at /total (undefined if there is none) and follows writes to it.
```

A dependency can be the path of plain data, of a computed, or a path inside a computed's value:

```typescript
model.createComputed("/currentUser", ["/users", "/selectedId"], (users, id) => users[id]);
model.createComputed("/greeting", ["/currentUser/name"], (name) => `Hello ${name}`);
// /greeting follows /currentUser, also after /currentUser is redefined or removed.
```

One limit: **a binding on exactly the path, or a computed that depends on it, before the first `createComputed`** makes that call throw (define-once, see above). Create the computed before the view binds to it and before the computeds that depend on it, for example in `onInit` or in the component. After `removeComputed`, a computed can be created at the path again as long as a binding stays on it; once the path has lost its bindings, it is a path like any other. A computed at the root path `/` is refused.

**Cost.** Per `createComputed` or `removeComputed`, one pass over the paths that have bindings and over the state signals below the path; `removeComputed` also passes over the other computeds once. A computed that no other computed depends on costs nothing extra, and nothing is kept after `removeComputed` once the path has no binding; one that others depend on (itself or a path inside it) gets one small signal that tells them when it was replaced.

### Computed Sub-Path Traversal

When a computed signal returns an object or array, you can bind to paths **inside** that return value. The model traverses into the computed value automatically:

```typescript
model.createComputed("/currentUser", ["/users", "/selectedId"], (users, id) => users[id]);

// Bind to sub-paths -- these read through the computed's return value
// <Text text="{/currentUser/name}" />
// <Text text="{/currentUser/email}" />

// List binding on a computed array works too
model.createComputed("/activeItems", ["/items"], (items: unknown) =>
  (items as Item[]).filter((item) => item.active),
);
// <List items="{/activeItems}"> <StandardListItem title="{name}" /> </List>
```

In a path like `/currentUser/name`, the model resolves `/currentUser` as a computed signal, calls its derivation function, then navigates `.name` within the returned object. A path resolves through the closest computed at or above it; below that it is plain object traversal. A computed created below another computed is accepted and answers for its own path.

**Computed paths are read-only.** `setProperty`, `mergeProperty`, and two-way bindings on computed paths (or their sub-paths) return `false` and log a warning. This matches the industry consensus: [Vue](https://vuejs.org/guide/essentials/computed.html), [MobX](https://mobx.js.org/computeds.html), [SolidJS](https://docs.solidjs.com/reference/basic-reactivity/create-memo), and [Angular Signals](https://angular.dev/guide/signals) all treat computeds as read-only.

```typescript
model.setProperty("/currentUser/name", "Bob"); // returns false -- computed path is read-only
```

To update the data, write to the **source** path. The computed re-derives automatically and all sub-path bindings update:

```typescript
model.setProperty("/users/0/name", "Bob"); // writes to source data -- /currentUser/name updates
```

### Computed Re-Evaluation and Sub-Path Notifications

When a computed re-evaluates, all bindings that resolve through it are notified, including bindings on its sub-paths. Each compares its old value to the new one and updates only if it differs. A computed is one unit: it is re-evaluated as a whole when a dependency changes, so keep the dependencies as narrow as the value needs.

Why that is, what it costs and how to split a computed: [Computed Signals: Re-Evaluation and Notifications](https://github.com/wridgeu/ui5-lib-signal-model/blob/main/docs/computed-signals.md).

## Configuration Modes

By default `setProperty` returns `false` for nonexistent parent paths, as in JSONModel. Two options extend this behavior, each for one level of the path; a third (`observe`) is JSONModel's `bObserve`:

```
model.setProperty("/a/b/c", value)
                   ↑   ↑
                   │   └── LEAF: "c" on parent {b}     ← strictLeafCheck controls this
                   └────── INTERMEDIATE: {a}, {b}       ← autoCreatePaths controls this
```

- **`autoCreatePaths: true`**: Auto-creates intermediate objects when setting a deeply nested path. `model.setProperty("/a/b/c", value)` creates `{a: {b: {}}}` if the parent path doesn't exist, instead of returning `false`. Useful for dynamic form models where the schema isn't known upfront. Only missing parents (`undefined` or `null`) are created. An existing value is never replaced: with `name: ""`, `setProperty("/name/first", "x")` still returns `false`, and with `name: "Al"` it throws a `TypeError`, as in JSONModel. Together with `strictLeafCheck`, a write to a missing path returns `false` and leaves the parents it created behind.
- **`observe: true`** (or `true` as the second constructor argument, like JSONModel's `bObserve`): an assignment to a property of the data object (`model.getData().name = "x"`) updates the bindings without `refresh()`. As in JSONModel, the properties of the data are replaced by getters and setters and every such assignment checks all bindings, so writes get slower. Off by default. Four bugs of JSONModel are not copied (see [the differences](https://github.com/wridgeu/ui5-lib-signal-model/blob/main/docs/jsonmodel-differences.md#observe-covers-more)).
- **`strictLeafCheck: true`**: Rejects `setProperty` writes to leaf properties that don't exist on the parent object (returns `false`). JSONModel allows creating new properties on existing parents; this flag prevents it. `mergeProperty` with an object and a `setData` that merges still add new properties. Useful for catching typos in property names against a known schema. A key that holds `undefined` is gone after a merge (as in JSONModel), so declare the properties of such a schema with `null`.

| `autoCreatePaths` | `strictLeafCheck` | Missing parent | New leaf on existing parent | Use case                         |
| ----------------- | ----------------- | -------------- | --------------------------- | -------------------------------- |
| `false` (default) | `false` (default) | `false`        | creates it                  | JSONModel parity                 |
| `true`            | `false`           | creates it     | creates it                  | Dynamic forms                    |
| `false`           | `true`            | `false`        | `false`                     | Typed schemas                    |
| `true`            | `true`            | creates it     | `false`                     | Scaffold structure, guard leaves |

All other APIs (`setData`, `getData`, `getProperty`, `bindProperty`, `bindList`, `bindTree`) behave the same with and without these two options.

### Synchronous Updates

By default the bindings update in a microtask, once for all writes until then. A write that reaches a list or tree binding is the exception: it updates the bindings before it returns (see [the differences](../../docs/jsonmodel-differences.md#lists-are-told-with-every-write)). In the task of a write a control therefore still shows the old value. Code that sets that old value on the control right after the write (`model.setProperty("/name", "Server"); input.setValue("Bob")` on an input that shows "Bob") writes nothing, because for the control nothing changes; with JSONModel "Bob" is written.

Change handlers that write are the other case: the handlers of what a handler writes run when it has returned, not in the middle of it as with JSONModel, so handlers that depend on each other's order can end with other data. Writes that reach a list are followed inside the write in both.

Write to the model instead of the control where you can, and write dependent values in one handler. Where you cannot, or when you move an application with many such handlers, `syncUpdates` makes every write update the bindings before it returns, as JSONModel does:

```js
const model = new SignalModel(data, { syncUpdates: true });
```

The price is that writes are no longer collected: each one updates the bindings it reaches. See [the differences](../../docs/jsonmodel-differences.md#syncupdates-bindings-update-inside-the-write) for what the option covers.

### Known Differences from JSONModel

The same operations run against both models in a randomized test, and UI5's own tests of the JSON model run against SignalModel. Eleven differences remain on purpose:

- **A merge works on the data in place.** The data after `setData(data, true)` or `mergeProperty` equals JSONModel's, but the existing objects are changed instead of rebuilt: `getData()` stays the same object. Data you changed directly needs `refresh()` before a merge drops its `undefined` keys.
- **Bindings update in a microtask**, not inside `setProperty`, unless the write reaches a list or tree binding. A control outside of a list shows the new value one microtask later, a control setter called before that with the value the control still shows writes nothing (the `syncUpdates` option is for such code), and an error in a formatter is logged instead of thrown out of `setProperty`.
- **A binding on an object or array fires for every write below it that changes a value**, and when the same object is set again at its path; equal content that arrives again is no change, as in JSONModel. A formatter that reads from the object always shows current content; JSONModel can keep the old text.
- **A list binding keyed by the row object** does not fire after a merge that changed nothing. JSONModel's does, because its merge replaces every row object.
- **Data changed directly in `getData()` needs `refresh()`.** JSONModel checks all bindings on every write and so finds such a change with the next write anywhere; SignalModel tells only the bindings at, above and below the written path.
- **An asynchronous `loadData` uses `fetch`**, not `jQuery.ajax`: `MockServer` and a fake `XMLHttpRequest` do not see the request. They do see a synchronous load (`loadData(url, params, false)`).
- **A write into a prototype is refused.** `setProperty("/__proto__/x", 1)` returns `false`; JSONModel writes to `Object.prototype`.
- **The `observe` option covers more.** A key created by `setProperty` is observed, a filled array hole stays visible, and data that refers to itself works. JSONModel loses updates or throws in these cases.
- **It is not an instance of JSONModel.** SignalModel extends `ClientModel`, so `model instanceof JSONModel` and `isA("sap.ui.model.json.JSONModel")` are `false`.
- **A context whose path has a doubled slash** (`/a//`) or is `""` is read as part of one absolute path, which stops at the empty segment; JSONModel reads the context first. Build context paths without a doubled slash.
- **The second constructor argument is `true` or an options object.** JSONModel observes for anything truthy, also for a `settings` object next to a `uri` in the manifest; here that needs `observe: true`. A subclass must not use the names of the model's own fields (`registry`, `observe`, `syncUpdates`, `autoCreatePaths`, `strictLeafCheck`).

Details, the reason for each and what to do about it: [Differences from JSONModel](https://github.com/wridgeu/ui5-lib-signal-model/blob/main/docs/jsonmodel-differences.md).

### Merge Writes

`mergeProperty` performs a **recursive merge** at a specific path. It updates only the properties you provide and leaves the rest untouched. Compare with `setProperty`, which **replaces** the entire value:

```typescript
// Given: /customer = { name: "Alice", age: 28, city: "Berlin" }

// setProperty REPLACES the entire object -- name and city are gone:
model.setProperty("/customer", { age: 30 });
// Result: /customer = { age: 30 }

// mergeProperty MERGES into the existing object -- name and city survive:
model.mergeProperty("/customer", { age: 30 });
// Result: /customer = { name: "Alice", age: 30, city: "Berlin" }
```

`mergeProperty` only fires signals for paths that actually changed (here, only `/customer/age`). Bindings to `/customer/name` and `/customer/city` are not notified. The exception is data that cannot be written to, like a frozen object: the data is then rebuilt and every binding checks.

`setData(partial, true)` uses the same merge logic starting at the root. `mergeProperty("/", partial)` delegates to `setData(partial, true)` internally. Below the root, `mergeProperty` merges only two arrays or two plain objects, like that merge does with the values inside the data. Any other combination (a `Date`, a class instance, an array into an object) replaces the value, as `setProperty` does.

A sorted, filtered or grouped list sorts and filters again after a merge that changed one of its rows, as it does with JSONModel. That holds for a list on the path the merge reached. A list without extended change detection on another array of the same row objects, like a computed that filters those rows, does not notice the merge: call `refresh(true)` on its binding (see [the differences](../../docs/jsonmodel-differences.md)). A plain `setProperty` on a row does not make a list binding without extended change detection sort again, in either model; call `refresh(true)` on the list binding for that.

## API

### Constructor

```typescript
// Data constructor (most common)
new SignalModel<T>(data?: T, options?: { autoCreatePaths?: boolean; strictLeafCheck?: boolean; observe?: boolean; syncUpdates?: boolean } | boolean)

// URL constructor -- loads JSON from a URL (calls loadData internally)
new SignalModel(url: string, options?: { autoCreatePaths?: boolean; strictLeafCheck?: boolean; observe?: boolean; syncUpdates?: boolean } | boolean)
```

### JSONModel-Compatible Methods

```typescript
model.setProperty("/path", value);        // returns boolean (true if successful)
model.getProperty("/path");
model.setData(data);                       // replace all data
model.setData(partial, true);              // merge into existing data
model.getData();
model.isList("/path");                     // true if value at path is an array
model.bindProperty("/path");
model.bindList("/path");
model.bindTree("/path", context, filters, { arrayNames: ["children"] }, sorters);

// Load JSON from a URL (fires requestSent/requestCompleted/requestFailed events).
// Like JSONModel, the returned promise rejects with { message, statusCode, statusText,
// responseText } when the request fails. params go into the URL for GET and HEAD and into
// the body otherwise. abortSignal is an extension: an abort fails with the message "abort".
model.loadData(url, params?, async?, method?, merge?, cache?, headers?, abortSignal?);

// Promise that resolves when all pending loadData calls complete
await model.dataLoaded();

// Serialize / parse JSON
model.getJSON();                       // returns JSON string
model.setJSON(json);                   // parse and set
model.setJSON(json, true);             // parse and merge

// Cache control
model.forceNoCache(true);              // append cache-buster to loadData URLs
```

### Extended Methods

```typescript
// Merge writes (only fire changed paths)
model.mergeProperty("/customer", { age: 30 });

// Computed signals
model.createComputed("/fullName", ["/firstName", "/lastName"], (first, last) => `${first} ${last}`);
model.removeComputed("/fullName");

// Direct signal access
const signal = model.getSignal("/path");
signal.get(); // read current value
if ("set" in signal) signal.set(1); // a state signal: the same as model.setProperty("/path", 1); a refused write is logged

// Lifecycle
model.destroy(); // aborts in-flight requests, clears all subscriptions
```

As in JSONModel, the model holds a binding from its first change handler to its last. A binding that is only read from (`model.bindList("/items", null, sorters, filters).getContexts()`) is not updated and needs no `destroy()`.

Four things to know about a signal you keep:

- Below a computed, `getSignal` returns that computed: `getSignal("/user/name")` with a computed at `/user` is the signal of the whole `/user` value.
- A state signal is the signal of plain data. If a computed is created at its path or above it later, the signal takes the value of the computed once and no longer follows; call `getSignal` again.
- A write with `bAsyncUpdate` (what a two-way binding does) reaches a signal you kept, state or computed, when its timer runs. `getSignal`, `getProperty` on a computed and every synchronous write bring the signals in line before that.
- The model keeps a state signal that `getSignal` handed out until `destroy()`. Signals it creates for bindings and for the dependencies of computeds go when the last of those is gone.

### Binding Classes

| Class                   | Extends                 | Purpose                                              |
| ----------------------- | ----------------------- | ---------------------------------------------------- |
| `SignalPropertyBinding` | `ClientPropertyBinding` | Single-value bindings, updated by push               |
| `SignalListBinding`     | `ClientListBinding`     | List bindings with filter/sort, updated by push      |
| `SignalTreeBinding`     | `ClientTreeBinding`     | Tree bindings with hierarchy traversal, push updates |

## Feature Comparison: SignalModel vs JSONModel

| Feature                        | JSONModel                                                         | SignalModel                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update mechanism**           | Poll-based: `checkUpdate()` iterates all bindings on every change | Push-based: only bindings to changed paths are notified via signals                                                                            |
| **Notification granularity**   | O(_n_) per `setProperty` call                                     | O(_k_) per `setProperty` call                                                                                                                  |
| **Change detection**           | `deepEqual` comparison on every binding                           | Signal-based: `Object.is` for primitives; an object fires for a write below it, and is compared otherwise; extended change detection for lists |
| **Property binding**           | `{/path}` in XML views                                            | Identical                                                                                                                                      |
| **List binding**               | Filter + Sort via FilterProcessor/SorterProcessor                 | Same (reuses ClientListBinding internals)                                                                                                      |
| **Tree binding**               | JSONTreeBinding with arrayNames                                   | SignalTreeBinding with same arrayNames support                                                                                                 |
| **Expression binding**         | Supported                                                         | Supported                                                                                                                                      |
| **Two-way binding**            | Supported                                                         | Supported (same behavior)                                                                                                                      |
| **Declarative XML binding**    | Supported                                                         | Supported (full lifecycle: one-way, two-way, list, tree)                                                                                       |
| **Named models**               | `{modelName>/path}`                                               | Identical                                                                                                                                      |
| **Binding modes**              | OneWay, TwoWay, OneTime                                           | Same (inherits from ClientModel)                                                                                                               |
| **Nested bindings**            | Relative paths with context                                       | Same (relative and absolute)                                                                                                                   |
| **setProperty / getProperty**  | Standard API                                                      | Same signatures, typed overloads with generics                                                                                                 |
| **setData (replace)**          | Replaces data, notifies all bindings                              | Replaces data, fires all signals                                                                                                               |
| **setData (merge)**            | Merges data, notifies all bindings                                | Merges data, fires only changed signals                                                                                                        |
| **mergeProperty**              | Not available                                                     | Surgical merge at any path, fires only changed signals                                                                                         |
| **Computed/derived values**    | Not available (use formatters)                                    | `createComputed("/path", deps, fn)` for model-layer derived state                                                                              |
| **Programmatic signal access** | Not available                                                     | `getSignal("/path")` returns underlying `Signal.State` or `Signal.Computed`                                                                    |
| **Path auto-creation**         | Returns `false` for nonexistent parent paths                      | Same by default; `{ autoCreatePaths: true }` creates intermediates automatically                                                               |
| **Leaf property guard**        | Not available                                                     | `{ strictLeafCheck: true }` rejects writes to nonexistent leaf properties                                                                      |
| **TypeScript generics**        | Via TypedJSONModel wrapper                                        | Built-in: `new SignalModel<T>(data)` with path autocompletion                                                                                  |
| **TC39 Signals alignment**     | N/A                                                               | Uses signal-polyfill; swap for native Signal when spec ships                                                                                   |

> **Algorithmic complexity legend:**
>
> - **_n_** = total number of bindings registered on the model (all paths combined)
> - **_k_** = number of bindings affected by a single change: the changed path itself, plus its parent paths (e.g. `/customer` when changing `/customer/name`), plus its child paths (e.g. `/customer/name` and `/customer/age` when replacing the `/customer` object)
>
> JSONModel's `checkUpdate()` iterates **all** _n_ bindings on every write, even if only one path changed. SignalModel notifies only the _k_ bindings whose paths are affected. When _k_ ≪ _n_ (typical in large models), SignalModel avoids O(_n_) work per change.

### TypeScript Generics

SignalModel's typed path system builds on the patterns from UI5's `TypedJSONModel` wrapper in `@openui5/types`. The `ModelPath<T>` and `PathValue<T, P>` utility types follow the same conventions for extracting absolute binding paths and resolving value types. `TypedJSONModel` requires a separate wrapper class; SignalModel has generics built in, so `new SignalModel<T>(data)` gives typed `getProperty` and `setProperty` with path autocompletion directly.

## License

MIT
