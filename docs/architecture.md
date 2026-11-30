# Architecture

Implementation-level details of SignalModel's reactive architecture. For usage documentation, see the [library README](../packages/lib/README.md).

## Overview

```mermaid
flowchart TD
  Views["XML View Bindings<br/>{/customer/name}, {/orders}, {path: '/tree'}"]
  Bindings["SignalPropertyBinding / SignalListBinding / SignalTreeBinding<br/>Subscribed via BindingLifecycle (0 watchers per binding)"]
  Queue["FlushCoordinator (FlushQueue.ts)<br/>Deduplicates into Map and flushes once per microtask"]
  Registry["SignalRegistry<br/>Lazy PathSlot + on-demand Signal.State + Signal.Computed<br/>Shared lazy Signal.subtle.Watcher for computeds<br/>Index: path -> slots below it | Subscribers: path -> bindings"]
  Model["SignalModel (extends ClientModel)<br/>oData = plain JS object | helpers: pathUtils, DataLoader, MergeEngine"]

  Views -->|"bindProperty / bindList / bindTree"| Bindings
  Bindings -->|"_getBindingSignal(path) & subscribe"| Registry
  Registry -->|"sync notify callback"| Queue
  Queue -->|"slot.get() -> _checkUpdateFromSignal"| Bindings
  Model -->|"setProperty / setData / mergeProperty"| Registry
```

## Unified Microtask Flush Queue

Each binding type (property, list, tree) subscribes to its path in the registry when it gets its first change handler, and leaves with its last one or with `destroy()`: the time JSONModel holds a binding. A binding without a handler costs nothing and can be dropped. The registry is the only writer of state signals, so when it sets one to a changed value it queues the bindings of that path itself. Bindings on computeds share a single lazy `Signal.subtle.Watcher` on the registry, so no binding ever allocates its own watcher.

For the same reason `set()` on a state signal from `getSignal()` does not set the signal directly: it calls `setProperty` for the signal's path, so the data, the bindings and the computeds stay in line; `set()` returns nothing, so a write the model refuses is logged as a warning.

Data changed without the model is picked up at `refresh()`, not at the next write as in JSONModel (see [the differences](jsonmodel-differences.md#data-changed-without-the-model-needs-refresh)). At a `refresh()` the model first delivers the updates still queued, then reads every signal's value again without notifying and lets all bindings check; such a check compares the values as JSONModel does. A binding's own `refresh()` reads only the signals at its path and below, and notifies the other bindings of those whose value differs; a suspended binding does nothing, as in JSONModel. A binding's `refresh()` also tells the asynchronous writes so far, as a synchronous write does. A property binding that wrote an object with `setValue` skips the one notification of that write. The `observe` option (JSONModel's `bObserve`) uses the model's path: the setters put on the data (as JSONModel's `observeData` does) call it.

All bindings share a single flush queue (`FlushQueue.ts`) that batches updates into one `queueMicrotask`:

```mermaid
sequenceDiagram
  participant App as App Code
  participant Model as SignalModel
  participant Sig as SignalRegistry
  participant Queue as FlushQueue
  participant UI as UI5 Binding / Control

  App->>Model: setProperty("/a", 1)
  Model->>Sig: write("/a", 1)
  Sig->>Queue: scheduleFlush -> pending.set(bindingA, slotA)
  Queue-->>Queue: queueMicrotask(flush)
  App->>Model: setProperty("/a", 2)
  Model->>Sig: write("/a", 2)
  Note over Sig,Queue: bindingA is already queued: the entry is replaced
  Note over App,UI: End of synchronous JS turn -> Microtask runs BEFORE browser paint
  Queue->>Sig: val = slotA.get() (inside try/catch)
  Queue->>UI: _checkUpdateFromSignal(val) -> single DOM update
```

- **One microtask per synchronous block**, regardless of how many bindings are notified, for writes that reach no list or tree binding.
- **JSONModel's order within a flush.** The bindings of a flush are told in the order in which they got their first change handler, which is the order JSONModel checks them in. Controls rely on it (see [the differences](jsonmodel-differences.md#bindings-update-in-a-microtask)).
- **Inside the write for lists.** A write that queues a list or tree binding flushes when it ends (`listWaits()` in `FlushQueue.ts`), like every write of a model with `syncUpdates`. A list moves its items to other rows when it is told, and an item has to hear of each write with the row it has then; no order of telling the list and its rows once for several writes gives JSONModel's results.
- **Inside the write with `syncUpdates`.** A model created with that option flushes at the end of every write, also when the write is made by a change handler during a flush: the bindings of that model are told, those that wait in the running flush included, as JSONModel's write checks all bindings of its model. Beyond 500 levels a write returns, and its updates follow as the handlers above it return.
- **Map-based deduplication**: `Map<binding, signal>` ensures each binding appears at most once. Rapid-fire `setProperty` calls (e.g., updating 10 fields in a loop) produce exactly one `checkUpdate` per affected binding.
- **Error isolation**: The flush reads the current value (`signal.get()`, inside `try/catch` so a throwing computed cannot abort the batch), then updates the binding. Computed bindings share a single lazy `Signal.subtle.Watcher` on `SignalRegistry`, which re-arms itself in its own notification callback. For direct property bindings, the already-read value is passed straight to `_checkUpdateFromSignal`, avoiding a second path traversal.
- **Cancelled updates**: An update earlier in a batch can destroy a binding or move it to another path (a list re-using an item for a different row). `cancelFlush()` then removes the binding from the batch being processed as well, so the value of its old path is not applied to it.

When `bAsyncUpdate=true` is passed to `setProperty`, signals are still updated synchronously (so `getSignal()` and computeds never lag behind `oData`), while binding notifications are routed to `FlushQueue`'s deferred `setTimeout(0)` macrotask queue. See [Batching and `bAsyncUpdate`](#batching-and-basyncupdate).

## When the Signal of a Path Is Replaced

`createComputed` and `removeComputed` put another signal object at a path: a computed where there was none or another computed, or a state signal where there was a computed. Two kinds of readers hold the old object and are moved:

- **Bindings.** `getSignal(path)` returns the closest computed at or above the path before it looks for a state signal, so a binding created before a computed above its path finds that computed when it subscribes again. The model re-subscribes every binding at the path or below it and queues a check for each, since the other signal may hold another value.
- **Computeds.** A computed reads each dependency by path every time it runs: from the closest computed at or above the path (through the model for a path inside that computed's value), otherwise from the path's state signal. It only runs again when a signal it read changes, and the old signal object does not change when it is replaced. Two things make it run again. For a computed it read, the registry keeps one small state signal per computed path, created the first time another computed reads at or below that path and set whenever a computed is created or removed there. For state signals below a path that gets a computed (or loses one), the registry sets each of them to a placeholder object and then to its value, so that a computed that read one runs again even if the value is equal. At `removeComputed` the registry creates the state signal for the path's data before it tells them, if a computed depends on exactly that path, so those computeds have something to follow. A model whose computeds do not depend on each other has none of these extra signals; the cost is a walk up the dependency's path on each run, one map lookup per segment.

A path whose computed was removed is remembered: a later `createComputed` there takes the place of the state signal instead of throwing "path already holds raw data", which keeps `removeComputed` + `createComputed` working while bindings are on the path. The new computed runs once before anything is replaced, so a function that throws leaves the bindings and computeds on the data.

## Write Cost: Only the Signals a Write Can Affect

A write to a path can change three groups of signals: the path itself, its ancestors (`/a` when `/a/b` is written), and everything below it (`/a/b/c`). `setProperty` updates exactly these and never scans the registry.

- **The path itself:** one `Map` lookup.
- **Ancestors:** one lookup per path segment. The registry tracks the depth of its shallowest signal; when no signal can exist above the written path, the walk is skipped.
- **Signals below:** the registry keeps an index from each path to the state signals below it, filled when a signal is created. A write looks up its own path in that index and refreshes what it finds. Signals below a path exist even when the value is a primitive: a binding to `/name/length` shows the length of a string.
- **Arrays:** writing an element also refreshes the array's `length` signal, because a write past the end grows the array. Writing `length` refreshes the elements.

For a leaf with no signals below it, this is a constant number of lookups. Combined with a zero-allocation `indexOf("/")` traversal in `_getObject`, the cost of a write does not depend on how many bindings the model has.

```mermaid
flowchart LR
  Write["setProperty(path, value)"] --> Update["Write parent[prop] = value"]
  Update --> Mode{"bAsyncUpdate?"}
  Mode -->|"false (default)"| Self["set(path)"]
  Self --> Up{"any signal<br/>above path?"}
  Up -->|"Yes"| Anc["set each ancestor signal"]
  Up -->|"No"| Below
  Anc --> Below["index lookup: refresh<br/>signals below path"]
  Below --> Arr{"parent is<br/>an array?"}
  Arr -->|"Yes"| Len["refresh length<br/>(or elements, if length was written)"]
  Mode -->|"true"| Defer["Update signals synchronously;<br/>route binding flushes to setTimeout(0)"]
  Defer --> Sync["FlushQueue delivers deduplicated<br/>deferred bindings in one macrotask"]
```

Cost of the index: creating a signal adds one entry per ancestor path (about 0.2 µs per binding in a model-only measurement with 2000 bindings). Before the index existed, a write of an object or array value scanned every signal in the registry, which made "replace every row object" quadratic: 2000 row writes with 2000 bindings took about 75 ms and now take about 1.3 ms.

## Memory

Memory grows with the number of bound paths, not with the amount of data. The data is one plain object in both models, and SignalModel creates a signal only for a path that a binding or `getSignal` asks for. Measured in headless Chrome 158 with `npm run bench:memory` (heap after garbage collection, 20,000 property bindings each, 5,000 for the control):

![SignalModel vs JSONModel Memory](memory-results.svg)

| What                                                       | JSONModel | SignalModel |
| ---------------------------------------------------------- | --------- | ----------- |
| 20,000 rows of data (2.3 MB as JSON text), nothing bound   | 3.75 MB   | 3.75 MB     |
| One property binding on a top-level path (`/k1`)           | ~0.5 kB   | ~0.6 kB     |
| One property binding on `/items/1/name`                    | ~0.5 kB   | ~0.68 kB    |
| One property binding on an 8-segment path                  | ~0.5 kB   | ~0.8 kB     |
| A `sap.m.Text` property bound to `/items/1/name` (binding) | ~1.1 kB   | ~1.34 kB    |
| One list binding over 20,000 rows, per row                 | ~80 B     | ~80 B       |

So a property binding costs about 0.1 to 0.3 kB more than with JSONModel (~108 B on a top-level path): a lightweight `PathSlot`, the subscription, and the entries of the path index. The index is the part that grows with the path depth. A full `Signal.State` is materialized lazily on a slot only when `getSignal()` is called or a `Signal.Computed` depends on that path, so plain UI5 bindings do not pay for `signal-polyfill` state nodes they never observe as TC39 signals. All computed bindings share a single lazy `Signal.subtle.Watcher` on the registry rather than one watcher per binding. As a range: 1,000 bound paths are about 0.68 MB instead of 0.5 MB, 10,000 about 6.8 MB instead of 5 MB. A list binding costs the same in both models, and unbound data costs nothing extra. A slot goes with the last binding on its path, unless `getSignal` handed its signal out or a computed depends on it, so 100,000 rows shown through a table with 20 visible rows need slots only for the cells of those rows, also after scrolling. The entries of the path index are removed in sweeps, once more than half of them are stale. The state signal of a dependency goes with the last computed that reads it. What the registry keeps about a removed computed (that the path held one, and a counter for the computeds that read it) goes with the last binding on the path and the last computed that reads it. The numbers are from one machine and one Chrome version.

Up to version 0.1.2 every binding had its own watcher and a property binding cost about 1.5 kB.

## In-Place Merge (Eliminating `deepExtend`)

UI5's `JSONModel.setData(data, true)` uses `sap/base/util/deepExtend` to deep-clone the entire model data and then overlay the merge payload. For a model with 1000 items where you merge 5, this clones all 1000, doing O(n) work for an O(k) operation.

```mermaid
flowchart LR
  subgraph JSON["JSONModel.setData(partial, true): O(n)"]
    J1["deepExtend(oData, partial)<br/>clones ALL n items"] --> J2["checkUpdate()<br/>diffs ALL bindings"]
  end
  subgraph SIG["SignalModel.setData(partial, true): O(k), see below"]
    S1["mergeInPlace(oData, partial)<br/>walks ONLY k payload keys"] --> S2["Updates signals for<br/>changed paths only"]
  end
```

SignalModel replaces this with an **in-place recursive merge** (`mergeInPlace` in `MergeEngine.ts`) that:

1. Walks only the merge payload keys (not the entire data tree)
2. Compares old vs new values inline (`Object.is`, and two Dates by their time)
3. Overwrites changed values directly in `this.oData`
4. Fires signals only for subtrees that actually changed, invalidating ancestors once at the merge root
5. Clones incoming plain-object/array values with `deepExtend` to prevent external mutation

The result matches `JSONModel.setData(data, true)`: payload keys whose value is `undefined` are skipped, and the merge descends only into arrays and plain objects. A `Date` or class instance in the payload replaces the existing value; class instances keep their identity and prototype.

JSONModel's rebuild also leaves out every key that holds `undefined` and the trailing `undefined` entries of every array, anywhere in the data. `dropUndefined` in `MergeEngine.ts` does that in place before the merge, with one pass over the data. The pass runs only when the data may hold such a value: after new data, a `refresh()`, or a `setProperty` with an object, `undefined` or `length`. One pass over 20,000 rows of three properties takes about 12 ms; a `setData` merge after writes of primitives or after another such merge skips it. `mergeProperty` passes over the data below its path only, and therefore cannot tell that the rest is clean: it makes its pass on every call until a `setData` merge has run.

This reduces `setData(partial, true)` from O(n) to O(k) where k is the payload size, for every merge that can skip that pass.

Data that cannot be changed in place is rebuilt with `deepExtend`, as JSONModel does with all data: a root that is a class instance or no object, and data that holds an object the merge cannot write to (frozen, for example). For a `setData` merge, the pass that drops `undefined` looks for such objects, since JSONModel's rebuild leaves nothing frozen behind; the in-place merge stops (only for a write the data refuses; any other error comes out of the merge as it is), the model rebuilds the data including the payload, and all signals read their value again. For `mergeProperty`, when its write hits a frozen object it replaces just that path with a merged copy if the parent is writable (updating only signals at, below, and above that path), and rebuilds all data only when the parent itself refuses the write. The improvement is largest for shallow merges into large datasets, common in form-based Fiori apps that update a few fields at a time.

## List Copies

`SignalListBinding.update()` copies the list with the same functions as `JSONListBinding`: `slice()` for arrays, `extend` for objects, and `deepExtend` for extended change detection. An earlier version used `structuredClone()`. It was faster for extended change detection (about 0.75 ms instead of 0.96 ms per update of 2,000 flat rows) but gave different results for keys holding `undefined` and for properties set on a `Map`, `Set` or `Date`.

A non-detecting copy shares its row objects with the model, in both models. A write to a row is therefore not a change for the list binding, and a sorted list does not sort again. JSONModel's merge is the exception: it rebuilds the data, so the binding's rows are no longer the model's rows and the binding notices the difference.

SignalModel merges in place, so the model tells its list bindings about a merge (`SignalListBinding._onMerge`): a `setData` merge reaches every list binding, a `mergeProperty` that changed something reaches the bindings at or below the merged path, and the binding whose row is the merged path. If the merge changed a row of the list, the binding updates. Otherwise it takes a pre-merge copy of the rows, as JSONModel's binding is left with the rows from before the merge, and its comparison then sees the next change in a row, whether written through the model or found at a `refresh()`. Multiple non-suspended list bindings on the same resolved path share one read-only pre-merge copy via `sharedCopies` instead of duplicating the array per binding. The copy is made once and kept until the binding's next update, also over further merges.

A suspended binding is compared only at `resume()`, so it takes that copy before the first merge that changes one of its rows; a change that a later merge takes back is then no change, as in JSONModel. Extended change detection compares the data or the key of each row. Only where the key is the row object itself does JSONModel's merge make a difference, and there it counts only for the update that directly follows it.

The cost is one loop over the list bindings per merge and one per value the merge changes, plus that shared copy of the rows for list bindings without change detection that still share them; property bindings are not involved. Measured without controls on a model with one such list binding over 20,000 rows: the first merge elsewhere in the data takes 6.9 ms (the copy), further ones are below the timer's resolution, and a merge that changes a row takes 0.01 ms. JSONModel takes 7-8 ms for each of the three.

## Batching and `bAsyncUpdate`

JSONModel's `setProperty` accepts a `bAsyncUpdate` flag that defers `checkUpdate` into a `setTimeout`, collapsing N synchronous `setProperty` calls into a single binding check pass. This is SAP's recommended workaround for the O(N²) problem documented in [openui5 issue 2600](https://github.com/UI5/openui5/issues/2600).

SignalModel supports this flag without splitting truth between `oData` and signals: when `bAsyncUpdate=true`, `oData` and the affected signals are updated immediately, while `FlushQueue` routes the resulting binding notifications into a deferred `setTimeout(0)` queue. Any subsequent synchronous write, merge, or `refresh()` promotes or clears pending deferred updates for that model (matching JSONModel cancelling its timer), and `destroy()` clears them. Because signals stay live, `getSignal()` and computeds always see the latest value immediately.

## Microtask vs Macrotask Scheduling

SignalModel has two scheduling paths depending on how `setProperty` is called:

- **Default (no `bAsyncUpdate`):** signals update synchronously, and `FlushQueue` batches binding updates via `queueMicrotask`. Microtasks run before the browser paints, so the first frame always shows correct data.
- **`bAsyncUpdate=true`:** signals still update synchronously, while `FlushQueue` defers binding delivery to a single `setTimeout(0)` macrotask. This matches JSONModel's `setTimeout`-based batching, where the browser may render one stale frame before bindings update.

The browser event loop processes work in this order:

```mermaid
flowchart LR
  JS["1. Current JS Turn<br/>setProperty() writes"] --> Micro["2. Microtask Queue<br/>FlushQueue (default path)<br/>updates bindings"]
  Micro --> Paint["3. Browser Paint<br/>Frame renders"]
  Paint --> Macro["4. Next Macrotask<br/>setTimeout(0) (bAsyncUpdate=true)<br/>updates bindings"]
```
