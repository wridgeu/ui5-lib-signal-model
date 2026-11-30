# Computed Signals: Re-Evaluation and Notifications

Background to the [computed signals](../packages/lib/README.md#computed-signals) of SignalModel: what is notified when a computed re-evaluates, why a computed is one unit, and how to keep its dependencies narrow.

When a computed re-evaluates, **all** bindings that resolve through it are notified, including sub-path bindings. Each notified binding on a primitive compares its old value to its new value, and only bindings whose value actually changed trigger a DOM update. A binding on an object or array counts as changed each time the computed has run again.

```typescript
model.createComputed("/computedRows", ["/sourceRows"], (rows) =>
  rows.map((r) => ({ ...r, display: `${r.name} ($${r.price})` })),
);

// Grid table bound to /computedRows, each cell bound to {name}, {price}, etc.
// When /sourceRows is replaced (setProperty("/sourceRows", newArray)):
// 1. The computed re-evaluates → returns a new array
// 2. ALL cell bindings are notified (they resolve through the computed)
// 3. Each cell runs checkUpdate and compares old vs new value
// 4. Only cells whose value actually changed trigger a DOM update
```

**Rendering is correct**: unchanged cells do not re-render. Every binding still performs the comparison check, though. For a table with 2000 rendered rows and 3 columns, 6000 bindings are checked even if only 1 value changed.

## Why Computed Signals Are Atomic

The [TC39 Signals proposal](https://github.com/tc39/proposal-signals) defines `Signal.Computed` as a single, atomic reactive node. A computed produces one value, compares it as a whole (by default with `Object.is`; SignalModel's computeds count every object or array as changed, see below), and notifies all downstream consumers uniformly. There is no sub-path or partial notification in the specification.

Other signal libraries follow the same split:

- **SolidJS** separates [`createSignal`](https://docs.solidjs.com/reference/basic-reactivity/create-signal) (atomic, single value) from [`createStore`](https://docs.solidjs.com/concepts/stores) (Proxy-based, per-property tracking).
- **Angular Signals** are atomic; narrowing notifications means decomposing large objects into smaller signals.
- **Preact Signals** are atomic; [`deepsignal`](https://github.com/luisherranz/deepsignal) adds Proxy-based tracking as an opt-in layer.

SignalModel follows the TC39 model: a `Signal.Computed` is one reactive node, and all observers are notified when it changes.

## Signals vs Proxy-Based Reactivity

MobX and Vue wrap objects in JavaScript `Proxy` instances that intercept property `get` and `set`. When a computed getter reads `state.items[3].name`, the Proxy's `get` trap records that specific property access so only computations that read `state.items[3].name` are notified on change.

| Aspect                     | TC39 Signals (SignalModel, SolidJS signals, Angular) | Proxy-based (MobX, Vue `reactive()`, SolidJS stores) |
| -------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| **Unit of tracking**       | The entire signal value                              | Individual properties on an object                   |
| **Dependency granularity** | "I depend on signal X"                               | "I depend on property `a` of object X"               |
| **Notification**           | All subscribers of signal X                          | Only subscribers of `X.a`                            |
| **Mechanism**              | Value comparison via `equals`                        | Proxy `get`/`set` traps                              |

Proxies give finer granularity by default, at the cost of proxy identity mismatches (the proxy is not the underlying object), per-access trap overhead, and non-plain serialization. TC39 Signals keeps the primitive atomic so plain objects stay plain and fine-grained tracking stays opt-in.

## Notification Cost

When a computed re-evaluates, the notification cost is O(N) where N is the number of bindings that resolve through the computed:

1. `SignalRegistry`'s single shared `Signal.subtle.Watcher` wakes up and schedules every subscriber of each dirty computed
2. Each binding is deduplicated in `FlushQueue`
3. Each binding's `checkUpdate` re-reads its value and compares with the previous value
4. Only bindings whose value actually changed trigger a DOM update (O(k) where k <= N)

For primitive leaf values (strings, numbers, booleans), the comparison is `Object.is`, which treats `NaN` as equal to itself. For direct property bindings, the flush queue passes the already-read signal value directly to the binding, avoiding redundant path traversal.

## Dependency Granularity

A computed that depends on a parent path (e.g., `/sourceRows`) re-evaluates both when that path is replaced (`setProperty("/sourceRows", newArray)`) **and** when a child path is updated via `setProperty("/sourceRows/3/name", "new")`, because ancestor state signals are invalidated and both state and computed signals use `signalEquals` (which always notifies for non-null objects). If you want narrower invalidation for large arrays, split dependencies onto specific paths or bind directly to leaf paths.

```typescript
// Re-evaluates when /sourceRows is replaced OR a child path is updated via setProperty:
model.createComputed("/computed", ["/sourceRows"], (rows) => transform(rows));

model.setProperty("/sourceRows/3/name", "updated"); // invalidates /sourceRows -> computed re-evaluates
model.setProperty("/sourceRows", [...newArray]); // invalidates /sourceRows -> computed re-evaluates
```
