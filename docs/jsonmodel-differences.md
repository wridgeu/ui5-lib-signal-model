# Differences from JSONModel

SignalModel is meant as a drop-in replacement for `sap.ui.model.json.JSONModel`. Eleven differences remain on purpose. Each is listed here with what to do about it. The Comparison page of the demo app (`npm start`) shows the first five live, next to a JSONModel.

| Difference                                                                                        | Who notices                                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [A merge works on the data in place](#a-merge-works-on-the-data-in-place)                         | Code that keeps a reference to `getData()` or to an object it passed in, or changes data directly before a merge                                |
| [Bindings update in a microtask](#bindings-update-in-a-microtask)                                 | Code that reads or sets a control right after a write, or catches a formatter's error around `setProperty`                                      |
| [Change events for objects](#change-events-for-objects)                                           | Change handlers and formatters on a binding to an object or array                                                                               |
| [Change events of list bindings around a merge](#change-events-of-list-bindings-around-a-merge)   | List bindings that use the row object itself as change detection key                                                                            |
| [Data changed without the model needs `refresh()`](#data-changed-without-the-model-needs-refresh) | Code that changes `getData()` directly and relies on a later write to update the bindings                                                       |
| [`loadData` uses `fetch`](#loaddata-uses-fetch)                                                   | Tests and apps that intercept an asynchronous load with `MockServer` or a fake `XMLHttpRequest`, or configure `jQuery.ajax`                     |
| [A write into a prototype is refused](#a-write-into-a-prototype-is-refused)                       | Nobody on purpose: JSONModel changes `Object.prototype` there                                                                                   |
| [`observe` covers more](#observe-covers-more)                                                     | Nobody on purpose: JSONModel loses updates or throws there                                                                                      |
| [Not an instance of JSONModel](#not-an-instance-of-jsonmodel)                                     | Code that checks `instanceof JSONModel` (`isA("sap.ui.model.json.JSONModel")` returns `true`)                                                   |
| [Subclasses](#subclasses)                                                                         | A subclass that overrides how the model reads, uses one of its field names, or relies on any second constructor argument switching on `observe` |
| [A context path with an empty segment](#a-context-path-with-an-empty-segment)                     | Code that builds a context path with a doubled slash, or uses a context with the path `""`                                                      |

## How parity is tested

A randomized test runs the same operations against both models and compares them after every step: the data, property, list and tree bindings (including sorted, filtered and suspended ones), computeds, messages, the change events of property and list bindings, and rendered controls. The controls cover expression, composite, typed, two-way, element and aggregation bindings, a second and a named model, a growing and a grouped list, `sap.ui.table.Table`, `sap.ui.table.TreeTable`, `sap.m.Tree` and two instances of an XML view on one model. UI5's own tests of the JSON model and its bindings (194 tests) run against SignalModel as well (`npm run test:ui5`), with the binding updates flushed at once because they assert right after a write. All pass except eleven that mock JSONModel's internals (`jQuery.ajax`, `checkUpdate` of the prototype, the binding's constructor); those are listed in `packages/lib/test/ui5native/expected-failures.json`.

### What parity does not cover

Parity is promised and tested for data as JSON has it: plain objects, arrays, strings, numbers, booleans and `null`, read and written through paths as UI5 builds them. Outside of that the two models can differ, in what a merge stores and in which bindings are told. These cases are differences on purpose; they are not compared by the tests and not treated as defects:

- **Values JSON does not have:** a `BigInt`, a `Symbol` as value or as key, an object with `Symbol.toStringTag`.
- **Properties of your own on built-in objects:** on a `Map`, a `Set`, a `Date`, or named keys on an array. An array with named keys is merged in place, see [A merge works on the data in place](#a-merge-works-on-the-data-in-place).
- **Holes in arrays**, and arrays with only a few entries far apart.
- **Data that is frozen or sealed**, as a whole or in parts.
- **Keys that hold `undefined`:** which of them a merge keeps and which it drops.
- **What `deepExtend` does besides merging.** JSONModel merges with it into a copy, which separates an object that the data holds at two paths into two. SignalModel merges in place and keeps it one.
- **Data nested thousands of levels deep.** Both models overflow the stack in a merge of such data, at depths that differ.
- **Paths with a doubled slash**, beyond what [A context path with an empty segment](#a-context-path-with-an-empty-segment) describes.
- **Change handlers that write more than 500 levels deep**, with `syncUpdates` or in writes that reach a list, see [`syncUpdates`](#syncupdates-bindings-update-inside-the-write).

An application that relies on one of these should test that case with SignalModel.

A difference that is not on this page counts as a defect when it concerns ordinary JSON data, UI5 bindings and controls, sorting, filtering, grouping and growing lists, two-way bindings, `loadData` and `refresh`, computeds, memory that is not released, or a write that reaches a prototype.

## A merge works on the data in place

After `setData(data, true)` or `mergeProperty` the data equals JSONModel's: same values, same keys in the same order, and keys that hold `undefined` and trailing `undefined` array entries are dropped. JSONModel gets there by building new objects for all data. SignalModel changes the existing ones, which is why a small merge does not depend on the data size. One case ends with other data: an object that the data holds at two paths (a selected row that is also in the list) is changed at both by a merge here, where JSONModel's copy separates the two and the second path keeps the old values. The consequences:

- `getData()` returns the same object as before the merge.
- An object you passed to `setData` or `setProperty` earlier is merged into.
- An array of plain values is the exception: when a merge from above changes it, the model stores a new array, as JSONModel does (`mergeProperty` at the array itself changes that array, and so does a merge of an array that holds more than its elements, like a `total` set on it, or of one longer than a million). A control holds the array it wrote (the selected keys of a `sap.m.MultiComboBox`) and would take a changed one for its old value.
- Data that cannot be changed in place is rebuilt, as JSONModel does with all data: a class instance as root, or a frozen object. `setData(data, true)` finds a frozen object anywhere in the data when it looks for `undefined` and rebuilds `getData()`. `mergeProperty` replaces just its path with a merged copy when its parent is writable, and rebuilds `getData()` only when the parent itself refuses the write; when `getData()` is rebuilt, it is a new object and every binding checks its value (one on an object fires if its content differs, as in JSONModel).
- SignalModel looks for `undefined` only when something was written through the model that can hold it (new data, an object, `undefined`, a `length`) or after `refresh()`. JSONModel passes over all data on every merge (about 18 ms for 20,000 rows), SignalModel only when it has to (about 12 ms then, about 30 µs otherwise). `mergeProperty` looks only below its path and cannot clear that state for the whole model, so it passes over the data below its path on each call until a `setData(data, true)` has run. So a key holding `undefined` that you assigned to `getData()` directly survives a merge until `refresh()` is called.

Two more consequences of working in place:

- A merge that fails half way, because a getter of the payload throws or the payload refers to itself, leaves the part that was merged until then. JSONModel builds its copy first and leaves the data untouched.
- Data that refers to itself can be merged into. JSONModel ends in a stack overflow there.

**What to do.** Call `refresh()` after a direct change to `getData()` (see [below](#data-changed-without-the-model-needs-refresh)); the same call covers this. Or write through the model (`setProperty`, `mergeProperty`), or use the `observe` option, which makes an assignment to an existing property count as a write.

```js
model.getData().draft = undefined; // direct change
model.refresh(); // updates the bindings; also lets the next merge drop `draft`
model.setData({ saved: true }, true);
```

## Bindings update in a microtask

JSONModel updates its bindings inside `setProperty`. SignalModel queues them and updates them in a microtask, once for all writes made until then. The data is written at once in both: `getProperty` returns the new value on the next line. What comes one microtask later is everything a binding does: the control's property, a formatter, a change handler. A write that reaches a list or tree binding is not collected: see [Lists are told with every write](#lists-are-told-with-every-write).

```js
model.setProperty("/name", "Bob");
model.getProperty("/name"); // "Bob"
text.getText(); // still the old name
await Promise.resolve();
text.getText(); // "Bob"
```

The order of the change events is JSONModel's: the bindings are told in the order in which they got their first change handler. Controls rely on it. A `sap.m.MultiComboBox`, for one, has to hear of its selected keys before its items, or it writes the old keys back. A write made while the bindings are told, by a change handler or by a control that writes its value back, is told in the same round, when the handler has returned: first to the bindings of the model written to, in that order, then to those still waiting. JSONModel tells a control's write to the bindings earlier in the order in a timer, which shows only where controls contradict each other (a table and a radio button group on one index, with rows that flag several buttons). What differs is what one round covers: all writes until the microtask, where JSONModel has a round per write. A control that reads one binding while it handles the event of another, like `sap.m.ComboBox` with the text of its selected item, can therefore end with another text when several of its bindings change in one task.

A binding that lost its last change handler and gets one again has missed the writes in between. JSONModel's binding notices at the next write anywhere in the model, SignalModel's in the next microtask after the handler is attached. That also holds for a first handler that is attached in the task after a write: it hears of that write, in JSONModel it does not. A list binding fires then if a merge took place in between, also when that merge did not change its rows, and once more at the next change in one of its rows. A write in the same task as the removal of the last handler reaches the binding, but not that handler. Once it has a handler again, a `setValue` on a binding that has not caught up yet is compared with the value the model holds (without a handler, with its stale value in both models); JSONModel compares with the stale one and may drop the write, or write a value the model holds already and fire `propertyChange` for it (a `sap.m.StepInput` that passes its `editable` on to its inner field). That event is missing here, in both modes. The same holds after the `refresh()` of any binding, which tells the asynchronous writes so far.

The setter of a control is affected too: see [A control setter right after a model write](#a-control-setter-right-after-a-model-write). The [`syncUpdates` option](#syncupdates-bindings-update-inside-the-write) updates the bindings inside the write, as JSONModel does.

### Lists are told with every write

A write that reaches a list or tree binding is told before it returns, with everything that was queued until then, as JSONModel tells every write. It reaches such a binding when it is made at the binding's path, above it or below it, so a write to a field of a row counts, and when it changes what a computed returns that the binding is on. A merge reaches a list only when it changes a value at the list's path or below it (a `mergeProperty` below a row counts like a `setProperty` there); `setProperty` and a `setData` without merge above a list always do. Only bindings with a change handler count, which every bound aggregation of a control has; a relative binding without its context is on no path. A write that reaches none, like a field of a form, is collected as described above, and is told with the next write that reaches one. The two are then told together, in the order of the bindings and not of the writes:

```js
// A sap.ui.table.Table: rows bound to /rows, then selectedIndex bound to /selected
model.setProperty("/selected", 0); // collected
model.setProperty("/rows", fewerRows); // tells both: the rows first, then the index
// A table without a selection selects row 0. With JSONModel it has selected row 0 inside the first write,
// and clears the selection when the number of its rows changes: /selected is -1.
```

Write the rows first, or create the model with `syncUpdates`. Change handlers that such a write runs are followed inside it, with the limit of 500 levels that [`syncUpdates`](#syncupdates-bindings-update-inside-the-write) has.

The reason is what a list does when it is told: it moves its items to other rows. An item has to hear of each write with the row it has at that moment. A `sap.m.List` keeps its selection by that, and a `sap.m.Select` in a row its entry. Telling a list and its rows once for several writes gives other results than JSONModel's, whichever of them is told first.

What it costs: a loop of writes to the rows of a list checks that list once per write, as with JSONModel. For a list with extended change detection that is expensive: a growing `sap.m.List` or `sap.m.Table` compares all its rows each time, so 1,000 writes to the rows of such a list of 1,000 cost about what they cost with JSONModel (seconds). Where many rows of a growing list change, set the array in one write: `model.setProperty("/rows", rows)`. A list without it (a `sap.m.List` or `sap.m.Table` that is not growing, the rows of a `sap.ui.table.Table`) is only checked: the same loop takes about 20 ms, and some twenty times as long with JSONModel. Writes to paths without a list take a few milliseconds.

A list with extended change detection compares the keys of its rows, as in JSONModel. Two rows that change places in one write leave a sorted or filtered list with the same keys in the same order, so no event fires and the controls stay on the old rows, in both models.

A relative tree binding with filters applies them when its context changes. JSONModel's applies them at the next write to the model and shows no nodes until then.

`loadData` is an exception to the microtask: the bindings are updated before `requestCompleted` fires, as with JSONModel. A synchronous `loadData` that a change handler calls is not, unless the model has a list or tree binding: its bindings follow when that handler has returned.

For the same reason an error in a formatter, sorter or filter does not come out of `setProperty`. JSONModel throws it there and skips the remaining bindings; SignalModel logs it and continues with the other bindings.

**What to do.** Read from the model, not from the control, in code that runs right after a write, or wait a microtask. Rendering is asynchronous in both models, so a test that waits for the render pass needs no change; one that renders synchronously right after a write does. A binding answers like its control: `getValue()` returns the state from before the write until the binding is told, which is the microtask, or the next write that reaches a list. `filter()` and `sort()` of a list or tree binding, `refresh()` of a list binding, and `expand()`, `collapse()`, `expandToLevel()` and `collapseToLevel()` of the tree binding of a control (what its `collapseAll()` calls) fire their event at once, so they tell the writes from before first. A `try`/`catch` around `setProperty` does not see a formatter's error: catch inside the formatter, sorter or filter, where the error belongs to one binding, and return a fallback value there.

### A change handler that writes

**What differs.** With JSONModel a write inside a change handler tells its bindings before it returns, so the handlers of what was written run in the middle of the first handler. Here they run when that handler has returned:

```js
regionBinding.attachChange(() => {
  model.setProperty("/town", ""); // JSONModel: the handler of the town runs here
  model.setProperty("/step", 2);
});
townBinding.attachChange(() => model.setProperty("/step", 3));
// After a change of the region: step is 2 with JSONModel, 3 with SignalModel.
```

The same holds for what a handler reads after its write: a control bound to the written path still shows the old value inside the handler. Handlers that do not depend on each other, and handlers that only write, end the same in both models.

**Why.** Collecting the writes is what the model is fast for: a handler that writes 3,000 fields tells each binding once, in about 3 ms, where JSONModel checks all bindings 3,000 times and takes most of a second. Writes that reach a list are the exception (see [Lists are told with every write](#lists-are-told-with-every-write)): their handlers run inside the write, as with JSONModel.

**What to do.** Write the dependent values in one handler, in the order they should win, and let no other change handler write one of them (its write comes later and wins), or create the model with `syncUpdates`: handlers then run in JSONModel's order.

Handlers that answer every update with a write never come to an end. With synchronous writes JSONModel overflows the stack there, after about a thousand of them. SignalModel stops when the chain of updates, each caused by the handler of the one before, is 10,000 long: it logs an error and drops the updates that are still queued. A handler that writes a lot, like one that loops over all rows, is no such chain. Controls that write their value back count as well: from 9,000 on, the write of a control is told in a timer, as JSONModel tells it, and no longer in the round that is running.

### A control setter right after a model write

**What differs.** A control compares a new value with the one it shows and does nothing if they are equal. In the task of a model write the control still shows the old value, so setting that old value on the control writes nothing:

```js
// the input shows "Bob"
model.setProperty("/name", "Server");
input.setValue("Bob"); // no change for the input, so nothing is written
// A microtask later the input shows "Server", and the model holds "Server".
// With JSONModel both end with "Bob".
```

This holds for every bound property of a control outside of a list: `CheckBox.setSelected`, `Select.setSelectedKey`. A cell of a table or a field of a list item that is bound to a field of its row is told inside the write, so its setter writes as with JSONModel; one bound to a path outside of the rows is like a control outside of a list. A value other than the one the control still shows is written in both models, and so is any value set a microtask after the write.

**Why.** The control returns before it asks its binding, so the model cannot step in. With JSONModel the input shows "Server" when `setValue` runs, because `setProperty` has updated it.

**What to do.** Write the value to the model: `model.setProperty("/name", "Bob")` is the last write in both models. Where the code has to go through the control, wait for the bindings first (`await Promise.resolve()`), or create the model with `syncUpdates`.

A setter that needs the rows a write has brought (`list.selectAll()`, `table.setSelectedIndex(0)`, `select.setSelectedKey` with a key of the new items) finds them, as with JSONModel: rows are told inside the write.

A control that is removed from its parent before a collected write of the same task does not hear of that write; with JSONModel it does, because UI5 takes its bindings away a microtask later. A view or dialog that is destroyed in the task of a collected write takes its controls along before they have heard of it: a control that would have written something back inside the write no longer does. Destroy the view a microtask later, or reset such values in the code that destroys it. The same holds for `model.destroy()` in the task of a collected write: its bindings are not told.

Other controls and handlers that act between two writes of JSONModel are in the same position: a `sap.m.MultiComboBox` whose selected keys are written before the items they belong to, when its items were bound before its keys (it ends with the keys it had before the task, and the written ones are lost), an `sap.m.Input` whose text and `selectedKey` are, a control that gets two values for one field in a task and does not have the second one as a key, like a `sap.m.SegmentedButton` (it goes back to the value from before the task, not to the first of the two, and writes that one), a change handler that resets a flag the second write sets (the handler runs after both writes here and its reset wins), an item of a `sap.m.SelectDialog` whose `selected` is bound to a value that the confirm handler writes (the dialog clears its selection after the handler, and the binding selects the item again after that), a `sap.m.List` whose `updateFinished` handler unbinds a detail area (it runs after the controls of that area have rendered, so a `sap.m.Select` there can write its first key into the row that moved under it).

A change handler that writes while the bindings of a view are created is in the same position: a control that is set up right after it (a `MultiComboBox` receiving its items) has not heard of that write yet and can write its own value over it.

### `syncUpdates`: bindings update inside the write

```js
const model = new SignalModel(data, { syncUpdates: true });

model.setProperty("/name", "Server"); // the input shows "Server" when this returns
input.setValue("Bob"); // written, as with JSONModel
```

With this option a write of the model updates the bindings before it returns, as JSONModel does: `setProperty`, `setData`, `mergeProperty`, `setJSON`, `loadData`, `createComputed`, `removeComputed`, and `set()` on a signal from `getSignal()`. A write made while the bindings are being updated, by a change handler or a formatter, updates them before it returns too. An asynchronous `setProperty` (fourth argument `true`, which a two-way binding uses) updates them in its timer, as in JSONModel, or in the round that is running when a control makes it there. Code that reads or sets a control right after a write then finds what it finds with JSONModel, and a sorted or filtered list is checked at every write.

What it costs: writes are no longer collected. A loop of 1,000 writes to a path updates its bindings 1,000 times and runs a computed that reads it as often, where the default does both once. A write still reaches only the bindings at, above and below its path, not every binding of the model.

What stays as described on this page: an error of a formatter or change handler, which is logged and not thrown out of `setProperty`. Change handlers that write are followed inside the write, each write telling the bindings of its own model as in JSONModel. Every handler that writes while another one runs adds a level, also one handler per row of a list. Beyond 500 levels a write returns before its bindings are updated; they follow when the handlers above it return, still inside the first write. JSONModel overflows the stack at a thousand or so, fewer with controls. A write or `refresh()` of one model delivers only that model's queued updates and leaves other SignalModels for their own microtask. A handler that calls `model.refresh()` while the bindings are told makes the bindings after it hear in the order of that refresh, which can differ from JSONModel's when two of them write the same path.

## Change events for objects

A binding on an object or array fires a change event whenever a write through the model changes something below it, and when the same object or array is set again at its path (`rows.push(row); model.setProperty("/rows", rows)`). JSONModel fires only when a deep comparison finds a difference, and its binding holds the same object as the model, so it finds none there.

A formatter or expression that reads from a bound object (`{= Object.keys(${/obj}).length }`) therefore shows the new content with SignalModel and can keep the old text with JSONModel.

Everything else is compared, as in JSONModel. Another object or array with equal content is no change, and neither is the same object that a write above it brings along again (the rows when their array is set, the data in `setData`), nor a `Date` with the same time. A field on an array or a `Date`, like the selected keys of a `sap.m.MultiComboBox` or a date field, therefore keeps what the user is typing when equal data arrives again. A `Date` is compared with the time it had when the binding last showed it, so one that is changed in place and set again is a change; JSONModel misses that. A write below the object of the value that is there already (`setProperty("/tags/0", "a")` when it is `"a"`, or a `Date` with the same time) is no change either, unless the write has the asynchronous flag. One comparison is stricter than JSONModel's: `0` and `-0` are two values, so a write of one over the other is a change. A binding on an object or array that gets its first change handler after a write somewhere in the model fires once, since it cannot tell whether the write was below it. And when equal content has arrived in other objects, JSONModel's binding still holds the objects from before: if one of them lives on elsewhere in the data (a selected row kept at `/selected`, rows that changed places) and is written there, JSONModel's binding or list fires although nothing at its path changed. SignalModel's holds what is at its path and does not.

This is the one difference that is an improvement for most code: what is written through the model is shown. Matching JSONModel would mean keeping a deep copy of every bound object and comparing it on every write below, to end up with fewer and sometimes missing updates. What can surprise is a change handler on an object binding that runs more often. A binding on a computed that returns an object, an array or a `Date` fires each time the computed runs again: when an input changes, and at every write to or below an input that is an object or array, also when that write changes nothing.

One case is as in JSONModel: an asynchronous write (the write of a control) followed by `model.refresh()` in the same task gives the object binding no event, because the refresh takes the place of the update the write would have sent.

**What to do.** If a handler should run only for one value, bind that value instead of its parent. If it should run only when the content really differs, compare in the handler. A handler that writes below the object it is bound to triggers itself, so write only when the value differs.

```js
import deepEqual from "sap/base/util/deepEqual";
import deepClone from "sap/base/util/deepClone";

const binding = model.bindProperty("/address");
let last = deepClone(binding.getValue());
binding.attachChange(() => {
  const value = binding.getValue();
  if (deepEqual(value, last)) return; // written, but the same content
  last = deepClone(value);
  onAddressChanged(value);
});
```

## Change events of list bindings around a merge

JSONModel's merge replaces every row object. A list binding whose change detection uses the row object itself as key (`enableExtendedChangeDetection(false, "")`) therefore fires after each merge, also when no row changed; with SignalModel it fires after a merge that changed something below it. The list bindings of controls compare the data of their rows and behave the same in both models. After a merge, JSONModel notices the next change in a row because it compares with the rows from before the merge; a SignalModel list binding takes its own copy of the rows at a merge with `setData` (at a `mergeProperty` only when that changes a row of the list) and notices the same changes (but not a `Date` of a row that is changed in place afterwards, which the copy shares). A sorted, filtered or grouped list shows the same rows in both. A suspended list binding compares at `resume()` with the rows from before, in both models.

JSONModel's event after a merge that changed nothing is a side effect of rebuilding the data: the binding reports every row as removed and inserted again, and a control with such a binding renders all rows again. SignalModel leaves the rows alone. Firing it here as well would only bring that work back.

A list that is sorted or filtered, bound after a change handler that merges the rows back to what they were, and told in the round of that merge does not notice the next change inside a row; in JSONModel it does. Call `refresh()` on that list binding in the handler. The opposite happens too: a list that was still to be told of a write when a merge started notices the next change inside a row and sorts again, where JSONModel's keeps its order.

**What to do.** If code used that event as a "merge is done" signal, run it after your own `setData(data, true)` call instead, or in the `requestCompleted` handler of a `loadData` with merge. If a control has to rebuild its rows regardless, force it:

```js
model.setData(partial, true);
list.getBinding("items").refresh(true); // fires a change event also when no row changed
```

## Data changed without the model needs `refresh()`

JSONModel checks every binding of the model on every write. A change made directly to `getData()` is therefore picked up by the next `setProperty` or `setData` anywhere in the model, without a `refresh()`. SignalModel tells only the bindings of the written path, the paths above it and the paths below it; that is where its speed comes from. A direct change stays unseen until `refresh()`, or until a write that covers its path. Such a write tells the bindings on values below it and on the object or array it sets. A binding on an object further down that was changed directly and comes along as the same object (a formatter on a row, after `rows[2].name = "x"; model.setProperty("/rows", rows)`) is not told, as in JSONModel, and a `refresh()` compares it with itself: write the field through the model instead of changing it directly, or call `refresh(true)`.

```js
model.getData().items.push(newItem); // direct change
model.setProperty("/busy", false);
// JSONModel: the list shows the new item. SignalModel: it does not.
```

The write need not come later. JSONModel checks its bindings in a timer after a control has written, so a direct change made in the change handler of that control is picked up there (`row.total = row.qty * row.price` in the handler of the quantity field). Here it needs a `refresh()`, or a `setProperty` for the total, also with `syncUpdates`.

A merge compares its payload with the data, not with what the bindings show. After a direct change, a merge that carries the same values therefore tells nobody. The exception is the data itself as payload: `setData(model.getData(), true)`, or `mergeProperty(path, model.getProperty(path))`, checks every binding like `refresh()`. A binding on an object is not told by either: the object is the same as before. JSONModel's binding holds a copy from before the last merge, so there the first direct change after each merge is noticed and later ones are not.

The same holds for a value that is calculated from other paths when it is read: a getter in the data (`get full() { return this.first + " " + this.last; }`), or a subclass whose `getProperty()` returns such a value. JSONModel reads it again at every write and so follows what it is calculated from. SignalModel tells a binding on `/full` when `/full` is written, not when `/first` is. Define such a value with `createComputed`, which knows what it reads, or call `model.refresh()` after the write.

The same holds for one object that the data holds at two paths, like a selected row that is also in the list: a write through `/selected/name` tells the bindings of `/selected`, not those of `/items/0/name`. JSONModel updates both. A merge shows it with lists: it changes rows in place, so a sorted, filtered or grouped list binding without extended change detection on a second array of the same row objects (a computed that filters the rows, or an array the application derives and sets) does not sort or filter again after a merge of the rows. `refresh(true)` on the list binding brings the list up to date. With JSONModel the second array no longer shares its rows with the first after a merge, so it does not get the merged values at all.

A binding's own `refresh()` does the same for its path and the paths below it, and lets the lists and trees above its path check their rows. That binding checks its value at once, as in JSONModel, and does nothing while it is suspended. Other bindings on those paths update in the next microtask; in JSONModel they wait for the next write. A computed whose dependencies were changed directly needs `model.refresh()`.

**What to do.** Write through the model (`setProperty("/items", [...items, newItem])`), or call `model.refresh()` after the direct change. With the `observe` option an assignment to an existing property counts as a write for the bindings on that property; a binding on the object above it is not told, and a `push` or a new key is not noticed, all as in JSONModel.

```js
model.getData().items.push(newItem);
model.refresh(); // both models: every binding checks
```

## `loadData` uses `fetch`

JSONModel loads with `jQuery.ajax`. SignalModel loads asynchronously with `fetch` and synchronously (`loadData(url, params, false)`) with `XMLHttpRequest`. The parameters, events, error objects and log entries are the same, with three small exceptions: for an asynchronous request that cannot be built (an invalid URL, header name or method) the `statusText` is `"error"`, where JSONModel has the text of the exception; if `parameters` cannot be serialized (for example a `BigInt` or circular object), an asynchronous `loadData` rejects the returned promise instead of throwing synchronously (synchronous `loadData` still throws); and a URL with credentials in it (`http://user:password@host/`) is refused by `fetch`, so the load fails where JSONModel's succeeds. What differs is what can intercept an asynchronous request:

- `sap.ui.core.util.MockServer` and sinon's fake `XMLHttpRequest` do not see it. They do see a synchronous load.
- The `X-Requested-With: XMLHttpRequest` header is not sent, and `Accept` is `application/json` unless you pass your own.

For both kinds of load, `jQuery.ajaxSetup`, prefilters and global ajax events do not apply.

**What to do.** In a test with `MockServer` or a fake `XMLHttpRequest`, load synchronously, or stub `window.fetch`, or serve the file. In an app, mock at the network level (a service worker or the dev server), or load the data yourself and pass it to `setData`. Send headers you need with the `headers` parameter of `loadData`.

## A write into a prototype is refused

JSONModel follows a path wherever it leads. `setProperty("/__proto__/isAdmin", true)` or `setProperty("/constructor/prototype/isAdmin", true)` therefore writes to `Object.prototype`, and every object in the page has the property afterwards. A path built from user input or from a backend key is enough for that.

SignalModel refuses such a write: `setProperty` and `mergeProperty` return `false` and log a warning when the path has a `__proto__` segment, or goes on through something the data only inherits: a `constructor`, or a method as in `/hasOwnProperty/call`. A key of that name that the data holds itself is data and stays writable. Reading is unchanged.

This covers data made of plain objects and arrays, like parsed JSON. Where the data holds live objects, such as a DOM node, an event or a class instance with getters, a path can lead wherever those objects lead, as in JSONModel.

**What to do.** Nothing, unless code relied on reaching a prototype through the model; change the prototype directly then.

## `observe` covers more

With the `observe` option (JSONModel's `bObserve`) both models put getters and setters on the data. JSONModel has four gaps there that SignalModel does not copy:

- A key created by `setProperty` is observed, and so is everything below it, including the objects `autoCreatePaths` creates on the way. JSONModel observes only what `setData` saw, so a later assignment to such a property updates nothing.
- A hole in an array stays visible after it was filled. In JSONModel filling it through `setProperty` throws a `TypeError`, and the index stays hidden from `Object.keys`.
- Data that refers to itself is observed. JSONModel ends in a stack overflow.
- A frozen or sealed object in the data, or a single property that cannot be redefined, is left as it is. JSONModel throws a `TypeError`.

A key added by a direct assignment and a `push` are not observed in either model; call `refresh()` after those. Of two observing models on one data object only the one created last hears of assignments, in both models; here a merge by the other one ends that as well. `setValue()` on a binding of an observed property fires no change event for that binding; JSONModel fires one, and so does a model with `syncUpdates`.

An asynchronous `setProperty`, which is what a control writes with, tells the bindings like a synchronous one when the property is observed (a key that the write creates is told in the timer, as in JSONModel): in the microtask, or inside the write with `syncUpdates`. JSONModel's observed setter checks all bindings inside the write there. When a control writes again inside that check, JSONModel's binding is left with the outer value, which the model no longer holds, and the next check sends the control a change. A `sap.m.Input` with suggestions clears its `selectedKey` that way after a `setData` that replaces its items; with SignalModel it keeps the key.

## Not an instance of JSONModel

SignalModel extends `sap.ui.model.ClientModel`, the base class of JSONModel, and its bindings extend the client bindings, keeping `JSONModel` and `jQuery.ajax` out of the module graph. `isA("sap.ui.model.json.JSONModel")` (and `isA` for `JSONPropertyBinding`, `JSONListBinding`, `JSONTreeBinding`) returns `true`, so SAPUI5 `SmartField`, Support Assistant rules, and UI5 `isA()` guards recognize SignalModel as a JSONModel drop-in. Only a strict JavaScript `model instanceof JSONModel` check returns `false`; prefer `model.isA("sap.ui.model.json.JSONModel")` or `sap.ui.model.ClientModel`.

## Subclasses

A subclass works as one of JSONModel does: the constructor passes its data to `setData()`, and overrides of `setData`, `setProperty`, `loadData`, the `bind…` methods, `refresh` and `destroy` are called in the same places. Three things differ:

- **Reads.** A model whose subclass overrides `getProperty()` or `_getObject()` is read through them by its property bindings whenever they are told, as in JSONModel. They are told of writes at, above and below their path: an override that calculates a value from other paths is not followed, see [Data changed without the model](#data-changed-without-the-model-needs-refresh). `getSignal()` and computeds see the data as it is stored, not what the override returns. An override that is put on the model after bindings were created is not seen by those bindings. Other overrides are not consulted on a write: a `checkUpdate()` of the model or of a binding subclass runs only for `refresh()`, and an overridden `_getValue()` of a property binding subclass is not called when its path is written: the binding takes the written value.
- **Names.** The model keeps its own internal state in fields that start with an underscore (`_registry`, `_observe`, `_syncUpdates`, `_autoCreatePaths`, `_strictLeafCheck`, etc.), so unprefixed subclass fields will not collide with it. JSONModel's own private fields `bObserve` and `pSequentialImportCompleted` and its method `observeData()` do not exist here. A subclass of `SignalTreeBinding` that defines `expand`, `collapse`, `expandToLevel` or `collapseToLevel` as a method of an ES class takes the step away that tells earlier writes before a tree control opens or closes nodes.
- **The second constructor argument.** JSONModel takes anything truthy there for `bObserve`. SignalModel observes for `true` or `{ observe: true }` and reads any other object as its options. A model declared in the manifest with a `uri` and a `settings` object is created that way: with JSONModel it observes its data, here it does not unless the settings say so.

## A context path with an empty segment

A doubled slash in a path comes from joining two parts that both bring one, like `context.getPath() + "/name"` for the root context `/`. JSONModel reads such a path up to the empty segment. For absolute paths SignalModel does the same: `getProperty("//name")` returns the root object in both models, and `setProperty("//name", value)` writes `/name` in both and tells the bindings there.

What differs is a context whose own path has the empty segment (`/a//`, `//a`), or whose path is `""`. JSONModel reads the context first and the relative path from there, so a binding on `b` under the context `/a//` shows `/a/b`. SignalModel joins the two paths and reads the result as one absolute path, which stops at the empty segment: the binding shows the object at `/a`, and is not told of a write to `/a/b`. With the context path `""` JSONModel reads `null`, SignalModel reads the relative path as an absolute one. A list binding on `//rows` is not told of a write to `/rows`.

**What to do.** Build paths without a doubled slash; for the root context that is `"/" + name`. The contexts that a list binding creates never have one.
