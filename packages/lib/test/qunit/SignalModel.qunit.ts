import deepClone from "sap/base/util/deepClone";
import deepEqual from "sap/base/util/deepEqual";
import Sorter from "sap/ui/model/Sorter";
import type { Signal } from "signal-polyfill";
import SignalModel from "ui5/model/signal/SignalModel";
import JSONModel from "sap/ui/model/json/JSONModel";
import Text from "sap/m/Text";
import VBox from "sap/m/VBox";

QUnit.module(
  "SignalModel",
  {
    afterEach() {
      const fixture = document.getElementById("qunit-fixture");
      if (fixture) fixture.innerHTML = "";
    },
  },
  () => {
    QUnit.test("constructor sets initial data", (assert) => {
      const data = { name: "Alice", age: 28 };
      const model = new SignalModel(data);
      assert.deepEqual(model.getData(), data, "getData returns initial data");
      model.destroy();
    });

    QUnit.test("getProperty returns value at path", (assert) => {
      const model = new SignalModel({ customer: { name: "Alice" } });
      assert.strictEqual(model.getProperty("/customer/name"), "Alice", "nested property");
      model.destroy();
    });

    QUnit.test("getProperty returns undefined for missing path", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      assert.strictEqual(model.getProperty("/missing"), undefined, "undefined for missing");
      model.destroy();
    });

    QUnit.test("setProperty updates data and returns true", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      const result = model.setProperty("/name", "Bob");
      assert.ok(result, "returns true on success");
      assert.strictEqual(model.getProperty("/name"), "Bob", "value updated");
      model.destroy();
    });

    QUnit.test("setProperty at root uses setData", (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ old: true });
      const newData = { new: true };
      model.setProperty("/", newData);
      assert.deepEqual(model.getData(), newData, "root replaced via setData");
      model.destroy();
    });

    QUnit.test("setData replaces all data", (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ name: "Alice" });
      model.setData({ name: "Bob", extra: true });
      assert.strictEqual(model.getProperty("/name"), "Bob", "data replaced");
      assert.strictEqual(model.getProperty("/extra"), true, "new properties available");
      model.destroy();
    });

    QUnit.test("setData with merge preserves existing properties", (assert) => {
      const model = new SignalModel({ name: "Alice", age: 28 });
      model.setData({ age: 30 }, true);
      assert.strictEqual(model.getProperty("/name"), "Alice", "name preserved");
      assert.strictEqual(model.getProperty("/age"), 30, "age updated");
      model.destroy();
    });

    QUnit.test("setData with merge only fires changed signals", (assert) => {
      const done = assert.async();
      const model = new SignalModel({ name: "Alice", age: 28 });
      const nameBinding = model.bindProperty("/name");
      const ageBinding = model.bindProperty("/age");
      let nameChanged = 0;
      let ageChanged = 0;

      nameBinding.attachChange(() => {
        nameChanged++;
      });
      ageBinding.attachChange(() => {
        ageChanged++;
      });

      model.setData({ age: 30 }, true);

      setTimeout(() => {
        assert.strictEqual(nameChanged, 0, "name binding NOT notified");
        assert.strictEqual(ageChanged, 1, "age binding notified");
        model.destroy();
        done();
      }, 50);
    });

    QUnit.test("bindProperty returns a SignalPropertyBinding", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      const binding = model.bindProperty("/name");
      assert.ok(
        binding.isA("ui5.model.signal.SignalPropertyBinding"),
        "is a SignalPropertyBinding",
      );
      assert.strictEqual(binding.getValue(), "Alice", "binding has correct value");
      model.destroy();
    });

    QUnit.test(
      "refresh() picks up data changed without the model, like JSONModel",
      async (assert) => {
        for (const Model of [JSONModel, SignalModel]) {
          const name = Model === JSONModel ? "JSONModel" : "SignalModel";
          const model = new Model({ name: "Alice", list: [{ id: 1 }] });
          const binding = model.bindProperty("/name");
          const list = model.bindList("/list");
          let changes = 0;
          let listChanges = 0;
          binding.attachChange(() => changes++);
          list.attachChange(() => listChanges++);
          binding.initialize();
          list.initialize();
          changes = listChanges = 0;

          const data = model.getData() as { name: string; list: { id: number }[] };
          data.name = "Bob";
          data.list.push({ id: 2 });
          model.refresh();
          assert.strictEqual(binding.getValue(), "Bob", `${name}: value right after refresh()`);
          assert.strictEqual(list.getContexts(0, 10).length, 2, `${name}: list after refresh()`);
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.strictEqual(
            `${changes}, ${listChanges}`,
            "1, 1",
            `${name}: one change event each`,
          );

          data.name = "Carol";
          model.updateBindings(false);
          assert.strictEqual(binding.getValue(), "Carol", `${name}: updateBindings()`);

          const whole = model.bindProperty("/list");
          let wholeChanges = 0;
          whole.attachChange(() => wholeChanges++);
          whole.initialize();
          wholeChanges = 0;
          data.list.push({ id: 3 });
          model.refresh(true);
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.strictEqual(wholeChanges, 1, `${name}: one change event for a forced refresh`);
          model.destroy();
        }
      },
    );

    QUnit.test(
      "refresh() compares like JSONModel and keeps what a handler writes",
      async (assert) => {
        for (const Model of [JSONModel, SignalModel]) {
          const name = Model === JSONModel ? "JSONModel" : "SignalModel";
          const model = new Model({ obj: { x: 1 }, list: [{ x: 1 }], a: 1, b: 1 });
          const counts = { obj: 0, list: 0 };
          const obj = model.bindProperty("/obj");
          obj.attachChange(() => counts.obj++);
          obj.initialize();
          const list = model.bindList("/list");
          list.attachChange(() => counts.list++);
          list.initialize();
          // registered before the binding whose handler writes to its path
          const b = model.bindProperty("/b");
          b.attachChange(() => {});
          b.initialize();
          const a = model.bindProperty("/a");
          a.attachChange(() => model.setProperty("/b", 2));
          a.initialize();
          await new Promise((resolve) => setTimeout(resolve, 0));
          counts.obj = counts.list = 0;

          model.refresh();
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.strictEqual(counts.obj, 0, `${name}: an unchanged object does not fire`);
          assert.strictEqual(counts.list, 0, `${name}: nor does an unchanged list`);

          // a merge that changes nothing, then a row changed without the model
          model.setData({ a: 1 }, true);
          const data = model.getData() as { a: number; list: { x: number }[] };
          data.list[0].x = 2;
          data.a = 3;
          model.refresh();
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.strictEqual(counts.list, 1, `${name}: the list notices the row`);
          assert.strictEqual(b.getValue(), 2, `${name}: the write of a change handler arrives`);

          // a refresh that finds nothing new in the rows leaves the list as after the merge
          model.setData({ a: 1 }, true);
          model.refresh();
          await new Promise((resolve) => setTimeout(resolve, 0));
          counts.list = 0;
          model.setProperty("/list/0/x", 5);
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.strictEqual(counts.list, 1, `${name}: the list notices the next row write`);
          model.destroy();
        }
      },
    );

    QUnit.test("a refresh that throws leaves no trace in a merged list", async (assert) => {
      const model = new SignalModel({ list: [{ x: 1 }], a: 1 });
      const list = model.bindList("/list");
      let fired = 0;
      list.attachChange(() => fired++);
      list.initialize();
      const thrower = model.bindProperty("/a");
      const fail = (): never => {
        throw new Error("handler");
      };
      thrower.attachChange(fail);

      model.getData().a = 2;
      assert.throws(() => model.refresh(), /handler/, "the error of the handler");
      thrower.detachChange(fail);
      fired = 0;
      model.setData({ a: 2 }, true);
      model.setProperty("/list/0/x", 1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.strictEqual(fired, 0, "no change event for a write of the same value");
      model.destroy();
    });

    QUnit.test("a merge of an equal Date into a row is no change for a list", async (assert) => {
      for (const Model of [JSONModel, SignalModel]) {
        const model = new Model({ list: [{ at: new Date(0) }] });
        const list = model.bindList("/list");
        list.initialize();
        let fired = 0;
        list.attachChange(() => fired++);
        const name = Model === JSONModel ? "JSONModel" : "SignalModel";
        model.setData({ list: [{ at: new Date(0) }] }, true);
        model.refresh();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.strictEqual(fired, 0, `${name}: an equal Date`);
        model.setData({ list: [{ at: new Date(1) }] }, true);
        model.refresh();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.strictEqual(fired, 1, `${name}: another Date`);
        model.destroy();
      }
    });

    QUnit.test("a merged list fires at a refresh only for a changed row", async (assert) => {
      for (const Model of [JSONModel, SignalModel]) {
        const name = Model === JSONModel ? "JSONModel" : "SignalModel";
        const model = new Model({ list: [{ x: 1 }], a: 1 });
        const list = model.bindList("/list");
        let fired = 0;
        list.attachChange(() => fired++);
        list.initialize();
        model.setData({ a: 2 }, true);
        model.refresh();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.strictEqual(fired, 1, `${name}: first refresh`);

        fired = 0;
        model.refresh();
        model.refresh();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.strictEqual(fired, 0, `${name}: not at the next ones`);

        (model.getData() as { list: { x: number }[] }).list[0].x = 2;
        model.refresh();
        model.refresh();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.strictEqual(fired, 1, `${name}: once for a row changed without the model`);

        // the rows of the first merge are kept over a second one
        fired = 0;
        model.setData({ a: 3 }, true);
        (model.getData() as { list: { x: number }[] }).list[0].x = 3;
        model.setData({ a: 4 }, true);
        model.refresh();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.strictEqual(fired, 1, `${name}: a change between two merges`);
        model.destroy();
      }
    });

    QUnit.test("observed data: a merge updates bindings once it is complete", async (assert) => {
      assert.strictEqual(
        new SignalModel({ a: 1 }, null as unknown as undefined).getProperty("/a"),
        1,
        "null as options is accepted",
      );
      for (const Model of [JSONModel, SignalModel]) {
        const name = Model === JSONModel ? "JSONModel" : "SignalModel";
        const model = new Model({ items: [{ name: "b" }, { name: "a" }], a: 1, b: 1 }, true);
        const list = model.bindList("/items", undefined, new Sorter("name"));
        let fired = 0;
        list.attachChange(() => fired++);
        list.initialize();
        const seen: string[] = [];
        const a = model.bindProperty("/a");
        a.attachChange(() =>
          seen.push(`a=${model.getProperty("/a")} b=${model.getProperty("/b")}`),
        );
        a.initialize();
        seen.length = fired = 0;

        model.setData({ items: [{ name: "z" }], a: 2, b: 2 }, true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.deepEqual(seen, ["a=2 b=2"], `${name}: a handler sees the whole merge`);
        assert.strictEqual(
          `${list
            .getContexts()
            .map((context) => context.getPath())
            .join(" ")}, ${fired}`,
          "/items/1 /items/0, 1",
          `${name}: a sorted list sorts again, once`,
        );
        model.destroy();
      }
    });

    QUnit.test("refresh() updates a binding on a computed once", async (assert) => {
      const model = new SignalModel({ price: 2 });
      model.createComputed("/pair", ["/price"], (price) => ({ double: (price as number) * 2 }));
      const binding = model.bindProperty("/pair");
      let changes = 0;
      binding.attachChange(() => changes++);
      binding.initialize();
      changes = 0;

      model.getData().price = 3;
      model.refresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(binding.getValue(), { double: 6 }, "the new value");
      assert.strictEqual(changes, 1, "one change event");
      model.destroy();
    });

    QUnit.test(
      "the observe option updates bindings on assignment, like bObserve",
      async (assert) => {
        for (const model of [
          new JSONModel({ name: "a", obj: { x: 1 }, list: [{ x: 1 }] }, true),
          new SignalModel({ name: "a", obj: { x: 1 }, list: [{ x: 1 }] }, true),
          new SignalModel({ name: "a", obj: { x: 1 }, list: [{ x: 1 }] }, { observe: true }),
        ]) {
          const label = model instanceof JSONModel ? "JSONModel" : "SignalModel";
          const fired: string[] = [];
          const bindings = ["/name", "/obj", "/obj/x", "/list/0/x"].map((path) => {
            const binding = model.bindProperty(path);
            binding.attachChange(() => fired.push(path));
            binding.initialize();
            return binding;
          });
          fired.length = 0;
          const data = model.getData() as {
            name: string;
            obj: { x: number };
            list: { x: number }[];
          };

          data.name = "b";
          data.obj.x = 2;
          data.list[0].x = 3;
          assert.deepEqual(
            bindings.map((binding) => binding.getValue() as unknown),
            ["b", data.obj, 2, 3],
            `${label}: values right after the assignments`,
          );
          data.obj = { x: 4 };
          assert.strictEqual(bindings[2].getValue(), 4, `${label}: a new object is observed`);
          data.obj.x = 5;
          assert.strictEqual(bindings[2].getValue(), 5, `${label}: also below it`);
          model.setData({ name: "c", obj: { x: 6 }, list: [{ x: 6 }] });
          (model.getData() as typeof data).name = "d";
          assert.strictEqual(bindings[0].getValue(), "d", `${label}: after setData`);
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.deepEqual(
            fired,
            [
              "/name",
              "/obj/x",
              "/list/0/x",
              "/obj",
              "/obj/x",
              "/obj/x",
              "/name",
              "/obj",
              "/obj/x",
              "/list/0/x",
              "/name",
            ],
            `${label}: change events`,
          );
          model.destroy();
        }
      },
    );

    QUnit.test(
      "refresh() brings computeds in line with data changed without the model",
      (assert) => {
        const model = new SignalModel({ price: 2 });
        model.createComputed("/double", ["/price"], (price) => (price as number) * 2);
        (model.getData() as { price: number }).price = 5;
        model.refresh();
        assert.strictEqual(model.getProperty("/double"), 10, "computed sees the new value");
        model.destroy();
      },
    );

    QUnit.test("set() on a state signal writes through the model", async (assert) => {
      const model = new SignalModel({ price: 2, customer: { name: "Alice" } });
      model.createComputed("/double", ["/price"], (price) => (price as number) * 2);
      const binding = model.bindProperty("/price");
      let changes = 0;
      binding.attachChange(() => changes++);
      binding.initialize();
      changes = 0;

      (model.getSignal("/price") as Signal.State<number>).set(5);
      assert.strictEqual(model.getProperty("/price"), 5, "the data");
      assert.strictEqual(model.getSignal("/price").get(), 5, "the signal");
      assert.strictEqual(model.getProperty("/double"), 10, "a computed on it");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.strictEqual(`${binding.getValue()}, ${changes}`, "5, 1", "the binding, once");

      const name = model.bindProperty("/customer/name");
      name.attachChange(() => {});
      name.initialize();
      (model.getSignal("/customer") as Signal.State<{ name: string }>).set({ name: "Bob" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.strictEqual(name.getValue(), "Bob", "a binding below the written path");
      model.destroy();
    });

    QUnit.test("getSignal returns the signal for a path", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      model.bindProperty("/name");
      const signal = model.getSignal("/name");
      assert.ok(signal, "signal exists");
      assert.strictEqual(signal.get(), "Alice", "signal has correct value");
      model.destroy();
    });

    QUnit.test("getSignal creates signal on demand without prior bind", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      const signal = model.getSignal("/name");
      assert.ok(signal, "signal created on demand");
      assert.strictEqual(signal.get(), "Alice", "signal has correct value");
      model.destroy();
    });

    QUnit.test("parent path signals fire on leaf write", (assert) => {
      const done = assert.async();
      const model = new SignalModel({ customer: { name: "Alice", age: 28 } });
      const customerBinding = model.bindProperty("/customer");
      let customerChanged = 0;

      customerBinding.attachChange(() => {
        customerChanged++;
      });

      model.setProperty("/customer/name", "Bob");

      setTimeout(() => {
        assert.strictEqual(customerChanged, 1, "parent binding notified on child change");
        model.destroy();
        done();
      }, 50);
    });

    QUnit.test("branch replace fires all child signals", (assert) => {
      const done = assert.async();
      const model = new SignalModel({ customer: { name: "Alice", age: 28 } });
      const nameBinding = model.bindProperty("/customer/name");
      const ageBinding = model.bindProperty("/customer/age");
      let nameChanged = 0;
      let ageChanged = 0;

      nameBinding.attachChange(() => {
        nameChanged++;
      });
      ageBinding.attachChange(() => {
        ageChanged++;
      });

      model.setProperty("/customer", { name: "Bob", age: 30 });

      setTimeout(() => {
        assert.strictEqual(nameChanged, 1, "name binding notified on branch replace");
        assert.strictEqual(ageChanged, 1, "age binding notified on branch replace");
        model.destroy();
        done();
      }, 50);
    });

    QUnit.test("replacing object with primitive notifies child bindings", (assert) => {
      const done = assert.async();
      const model = new SignalModel({ customer: { name: "Alice", age: 28 } });
      const nameBinding = model.bindProperty("/customer/name");
      let nameChanged = 0;

      nameBinding.attachChange(() => {
        nameChanged++;
      });

      // Replace the object at /customer with a primitive
      model.setProperty("/customer", "deleted");

      setTimeout(() => {
        assert.strictEqual(nameChanged, 1, "child binding notified when parent becomes primitive");
        model.destroy();
        done();
      }, 50);
    });

    QUnit.test("setData merge invalidates root signal", (assert) => {
      const done = assert.async();
      const model = new SignalModel({ name: "Alice", age: 28 });
      const rootBinding = model.bindProperty("/");
      let rootChanged = 0;

      rootBinding.attachChange(() => {
        rootChanged++;
      });

      model.setData({ age: 30 }, true);

      setTimeout(() => {
        assert.strictEqual(rootChanged, 1, "root binding notified on merge");
        model.destroy();
        done();
      }, 50);
    });

    QUnit.test("destroy cleans up registry", (assert) => {
      const done = assert.async();
      const model = new SignalModel({ name: "Alice" });
      const binding = model.bindProperty("/name");
      let changeCount = 0;

      // Verify binding is wired up before we test destroy
      assert.strictEqual(binding.getValue(), "Alice", "binding has initial value");

      binding.attachChange(() => changeCount++);
      model.destroy();

      // After destroy, setting property should not notify binding
      // (registry is cleared, signals no longer exist).
      // setProperty may throw or silently succeed -- either is acceptable.
      // The key assertion is that changeCount stays 0 regardless.
      let threw = 0;
      try {
        model.setProperty("/name", "Bob");
      } catch {
        threw++;
      }

      setTimeout(() => {
        assert.strictEqual(changeCount, 0, "no change events after destroy");
        if (!threw) {
          assert.ok(true, "setProperty did not throw -- cleanup prevented notification");
        }
        done();
      }, 50);
    });

    // =========================================================================
    // setJSON / getJSON (JSONModel parity)
    // =========================================================================

    QUnit.test("getJSON returns model data as JSON string", (assert) => {
      const model = new SignalModel({ name: "Alice", age: 28 });
      const json = model.getJSON();
      assert.deepEqual(JSON.parse(json), { name: "Alice", age: 28 }, "getJSON round-trips");
      model.destroy();
    });

    QUnit.test("setJSON parses string and replaces model data", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      model.setJSON('{"name":"Bob","age":30}');
      assert.strictEqual(model.getProperty("/name"), "Bob", "name replaced");
      assert.strictEqual(model.getProperty("/age"), 30, "age set");
      model.destroy();
    });

    QUnit.test("setJSON with merge preserves existing data", (assert) => {
      const model = new SignalModel({ name: "Alice", age: 28 });
      model.setJSON('{"age":30}', true);
      assert.strictEqual(model.getProperty("/name"), "Alice", "name preserved");
      assert.strictEqual(model.getProperty("/age"), 30, "age merged");
      model.destroy();
    });

    QUnit.test("setJSON with invalid JSON does not throw", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      model.setJSON("{ this is not valid }");
      assert.strictEqual(model.getProperty("/name"), "Alice", "data unchanged after invalid JSON");
      model.destroy();
    });

    QUnit.test("setJSON with invalid JSON fires parseError event", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      let errorFired = 0;
      let srcText: unknown;

      model.attachParseError((event: { getParameter(name: string): unknown }) => {
        errorFired++;
        srcText = event.getParameter("srcText");
      });

      model.setJSON("{ not valid json }");

      assert.strictEqual(errorFired, 1, "parseError event fired for invalid JSON");
      assert.ok(srcText instanceof SyntaxError, "srcText is the error, as in JSONModel");
      assert.strictEqual(
        model.getProperty("/name"),
        "Alice",
        "data NOT updated when JSON is invalid",
      );
      model.destroy();
    });

    QUnit.test("setJSON with valid JSON does not fire parseError", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      let errorFired = 0;

      model.attachParseError(() => {
        errorFired++;
      });

      model.setJSON('{"name":"Bob","age":30}');

      assert.strictEqual(errorFired, 0, "parseError NOT fired for valid JSON");
      assert.strictEqual(model.getProperty("/name"), "Bob", "name updated");
      assert.strictEqual(model.getProperty("/age"), 30, "age set");
      model.destroy();
    });

    // =========================================================================
    // getProperty edge cases
    // =========================================================================

    QUnit.test("getProperty with null path returns null (JSONModel parity)", (assert) => {
      const model = new SignalModel({ name: "Alice" });
      // @ts-expect-error -- testing runtime behavior with null path
      const result = model.getProperty(null);
      assert.strictEqual(result, null, "null path returns null");
      model.destroy();
    });

    QUnit.test("getProperty with null path and context returns context node", (assert) => {
      const model = new SignalModel({
        teamMembers: [{ firstName: "Alice" }, { firstName: "Bob" }],
      });
      const ctx = model.createBindingContext("/teamMembers");
      // @ts-expect-error -- testing runtime behavior with null path
      const result = model.getProperty(null, ctx);
      assert.ok(Array.isArray(result), "returns the array at context path");
      assert.strictEqual(
        (result as { firstName: string }[])[0].firstName,
        "Alice",
        "first member is Alice",
      );
      model.destroy();
    });

    // =========================================================================
    // createBindingContext (inherited from ClientModel)
    // =========================================================================

    QUnit.test("createBindingContext returns context for valid path", (assert) => {
      const model = new SignalModel({ customer: { name: "Alice" } });
      const ctx = model.createBindingContext("/customer");
      assert.ok(ctx, "context created");
      assert.strictEqual(ctx!.getPath(), "/customer", "context path is correct");
      assert.strictEqual(
        model.getProperty("name", ctx!),
        "Alice",
        "getProperty with context works",
      );
      model.destroy();
    });

    // =========================================================================
    // setProperty with invalid binding context (JSONModel parity)
    // =========================================================================

    QUnit.test("setProperty with invalid context and relative path returns false", (assert) => {
      const model = new SignalModel({
        teamMembers: { Alice: { firstName: "Alice" } },
      });
      // Create context to a path that does not exist
      const ctx = model.createBindingContext("/teamMembers/NonExistent");
      const result = model.setProperty("firstName", "Peter", ctx!);
      assert.notOk(result, "setProperty returns false for invalid context path");
      model.destroy();
    });

    // =========================================================================
    // Two models on the same control (JSONModel parity)
    // =========================================================================

    QUnit.test("createBindingContext with two models -- child model takes precedence", (assert) => {
      const done = assert.async();
      const parentModel = new SignalModel({
        teamMembers: [{ firstName: "Alice" }],
      });
      const childModel = new SignalModel({
        pets: [{ type: "ape" }, { type: "bird" }],
      });

      const container = new VBox();
      const text = new Text();
      container.addItem(text);

      container.setModel(parentModel);
      container.setBindingContext(parentModel.createBindingContext("/teamMembers")!);

      // Child model overrides on the text control
      text.setModel(childModel);
      text.bindProperty("text", "/pets/0/type");

      assert.strictEqual(text.getText(), "ape", "text reads from child model");

      childModel.setProperty("/pets/0/type", "hamster");

      // Signal-based update fires via microtask, not synchronously
      setTimeout(() => {
        assert.strictEqual(text.getText(), "hamster", "text updates from child model");
        container.destroy();
        childModel.destroy();
        parentModel.destroy();
        done();
      }, 50);
    });

    // =========================================================================
    // Context inheritance (JSONModel parity)
    // =========================================================================

    QUnit.test("context inheritance -- child inherits parent context via model", (assert) => {
      const done = assert.async();
      const model = new SignalModel({
        pets: [{ type: "ape" }, { type: "bird" }],
      });

      const text = new Text();
      text.setModel(model);

      const ctx = model.createBindingContext("/pets");
      text.setBindingContext(ctx!);
      assert.strictEqual(text.getBindingContext()!.getPath(), "/pets", "context set correctly");

      text.bindProperty("text", "0/type");
      assert.strictEqual(text.getText(), "ape", "relative path resolved through context");

      model.setProperty("0/type", "rat", text.getBindingContext()!);

      setTimeout(() => {
        assert.strictEqual(text.getText(), "rat", "text updated via context-relative setProperty");
        text.destroy();
        model.destroy();
        done();
      }, 50);
    });

    // =========================================================================
    // bindElement (JSONModel parity)
    // =========================================================================

    QUnit.test("bindElement resolves relative path against context", (assert) => {
      const done = assert.async();
      const model = new SignalModel({
        data: {
          level1: { text: "L1", level2: { text: "L2" } },
        },
      });

      const container = new VBox();
      const text = new Text();
      container.addItem(text);
      container.setModel(model);
      container.placeAt("qunit-fixture");

      const ctx = model.createBindingContext("/data");
      container.setBindingContext(ctx!);
      text.bindElement("level1");
      assert.strictEqual(
        text.getBindingContext()!.getPath(),
        "/data/level1",
        "bindElement creates combined context path",
      );

      text.bindProperty("text", "text");

      // bindElement triggers async re-subscription; wait for microtask flush
      setTimeout(() => {
        assert.strictEqual(text.getText(), "L1", "text reads from element binding path");

        text.bindElement("level1/level2");

        setTimeout(() => {
          assert.strictEqual(text.getText(), "L2", "deeper bindElement updates text");
          container.destroy();
          model.destroy();
          done();
        }, 50);
      }, 50);
    });

    QUnit.test("bindElement before setBindingContext -- order independent", (assert) => {
      const model = new SignalModel({
        data: {
          level1: { text: "L1", level2: { text: "L2" } },
        },
      });

      const text = new Text();
      text.setModel(model);
      text.placeAt("qunit-fixture");

      // bindElement first, then set context
      text.bindElement("level1");
      const ctx = model.createBindingContext("/data");
      text.setBindingContext(ctx!);
      assert.strictEqual(
        text.getBindingContext()!.getPath(),
        "/data/level1",
        "context resolves even when bindElement is called first",
      );

      text.bindProperty("text", "text");
      assert.strictEqual(text.getText(), "L1", "text reads correctly");

      text.destroy();
      model.destroy();
    });

    // =========================================================================
    // unbindElement context cleanup (issue #8)
    // =========================================================================

    QUnit.test("unbindElement clears stale value from property binding", (assert) => {
      const done = assert.async();
      const model = new SignalModel({
        data: {
          level1: { text: "L1" },
        },
      });

      const container = new VBox();
      const text = new Text();
      container.addItem(text);
      container.setModel(model);
      container.placeAt("qunit-fixture");

      const ctx = model.createBindingContext("/data");
      container.setBindingContext(ctx!);
      text.bindElement("level1");
      text.bindProperty("text", "text");

      setTimeout(() => {
        assert.strictEqual(text.getText(), "L1", "text reads from element binding path");

        (text as any).unbindElement();

        setTimeout(() => {
          // After unbindElement, "text" relative to "/data" → undefined → empty string
          assert.strictEqual(
            text.getText(),
            "",
            "text clears after unbindElement (value at /data/text is undefined)",
          );
          container.destroy();
          model.destroy();
          done();
        }, 50);
      }, 50);
    });

    QUnit.test("unbindElement falls back to parent context", (assert) => {
      const done = assert.async();
      const model = new SignalModel({
        data: {
          text: "from-parent",
          level1: { text: "L1" },
        },
      });

      const container = new VBox();
      const text = new Text();
      container.addItem(text);
      container.setModel(model);
      container.placeAt("qunit-fixture");

      const ctx = model.createBindingContext("/data");
      container.setBindingContext(ctx!);
      text.bindElement("level1");
      text.bindProperty("text", "text");

      setTimeout(() => {
        assert.strictEqual(text.getText(), "L1", "text reads from element binding");

        (text as any).unbindElement();

        setTimeout(() => {
          // After unbindElement, "text" relative to "/data" → "from-parent"
          assert.strictEqual(
            text.getText(),
            "from-parent",
            "text falls back to parent context value",
          );
          container.destroy();
          model.destroy();
          done();
        }, 50);
      }, 50);
    });

    QUnit.test("unbindElement then re-bindElement picks up new path", (assert) => {
      const done = assert.async();
      const model = new SignalModel({
        data: {
          level1: { text: "L1" },
          level2: { text: "L2" },
        },
      });

      const container = new VBox();
      const text = new Text();
      container.addItem(text);
      container.setModel(model);
      container.placeAt("qunit-fixture");

      container.setBindingContext(model.createBindingContext("/data")!);
      text.bindElement("level1");
      text.bindProperty("text", "text");

      setTimeout(() => {
        assert.strictEqual(text.getText(), "L1", "initial");

        (text as any).unbindElement();

        setTimeout(() => {
          assert.strictEqual(text.getText(), "", "cleared after unbind");

          text.bindElement("level2");

          setTimeout(() => {
            assert.strictEqual(text.getText(), "L2", "re-bound to level2");
            container.destroy();
            model.destroy();
            done();
          }, 50);
        }, 50);
      }, 50);
    });

    QUnit.test("setProperty updates binding after unbindElement", (assert) => {
      const done = assert.async();
      const model = new SignalModel({
        data: {
          text: "parent-text",
          level1: { text: "L1" },
        },
      });

      const container = new VBox();
      const text = new Text();
      container.addItem(text);
      container.setModel(model);
      container.placeAt("qunit-fixture");

      container.setBindingContext(model.createBindingContext("/data")!);
      text.bindElement("level1");
      text.bindProperty("text", "text");

      setTimeout(() => {
        assert.strictEqual(text.getText(), "L1", "initial from element binding");

        (text as any).unbindElement();

        setTimeout(() => {
          assert.strictEqual(text.getText(), "parent-text", "falls back to parent context");

          model.setProperty("/data/text", "updated-parent");

          setTimeout(() => {
            assert.strictEqual(
              text.getText(),
              "updated-parent",
              "reacts to setProperty on new path",
            );
            container.destroy();
            model.destroy();
            done();
          }, 50);
        }, 50);
      }, 50);
    });

    // =========================================================================
    // Prototype pollution guards
    // =========================================================================

    QUnit.test("setData merge skips __proto__ keys in payload", (assert) => {
      const model = new SignalModel({ safe: 1 });
      model.setData(JSON.parse('{"__proto__": {"polluted": true}, "safe": 2}'), true);
      assert.strictEqual(model.getProperty("/safe"), 2, "safe key merged");
      assert.strictEqual(
        (Object.prototype as Record<string, unknown>)["polluted"],
        undefined,
        "Object.prototype not polluted via setData merge",
      );
      model.destroy();
    });

    QUnit.test("a merge drops keys that hold undefined, like JSONModel", async (assert) => {
      const run = async (Model: typeof JSONModel | typeof SignalModel): Promise<string[]> => {
        const named = Object.assign([1, undefined, 3], { extra: undefined });
        const model = new Model({
          a: undefined,
          b: 1,
          list: [1, undefined, undefined],
          deep: { x: undefined, y: 1 },
          rows: [{ n: 1, gone: undefined }, undefined],
          named,
        });
        const fired: Record<string, number> = { length: 0, rows: 0, deepY: 0, list: 0 };
        const list = model.bindList("/list");
        list.attachChange(() => fired.list++);
        list.initialize();
        const length = model.bindProperty("/list/length");
        length.attachChange(() => fired.length++);
        length.initialize();
        const rows = model.bindList("/rows");
        rows.attachChange(() => fired.rows++);
        rows.initialize();
        const deepY = model.bindProperty("/deep/y");
        deepY.attachChange(() => fired.deepY++);
        deepY.initialize();
        fired.length = fired.rows = fired.deepY = fired.list = 0;
        // JSONModel's merge replaces the data object
        const state = (): string => {
          const data = model.getData() as Record<string, unknown[] & Record<string, unknown>>;
          return JSON.stringify({
            keys: Object.keys(data),
            deep: Object.keys(data.deep),
            list: [data.list.length, length.getValue()],
            rows: [data.rows.length, Object.keys(data.rows[0] as object), rows.getLength()],
            named: [Object.keys(data.named), 1 in data.named],
            fired,
          });
        };
        const log: string[] = [];

        model.setData({ b: 2 }, true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        log.push(state());
        // written again, and merged elsewhere: gone again, at the end of the keys when set
        model.setProperty("/deep/y", undefined);
        model.setProperty("/a", 1);
        model.setData({ b: 3 }, true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        log.push(state());
        model.destroy();
        return log;
      };
      const [json, signal] = [await run(JSONModel), await run(SignalModel)];
      assert.strictEqual(
        signal[0],
        '{"keys":["b","list","deep","rows","named"],"deep":["y"],"list":[1,1],"rows":[1,["n"],1],"named":[["0","2"],false],"fired":{"length":1,"rows":1,"deepY":0,"list":1}}',
        "after the first merge",
      );
      assert.deepEqual(signal, json, "same data and change events as JSONModel");

      const edge = async (Model: typeof JSONModel | typeof SignalModel): Promise<string> => {
        const model = new Model({
          a: undefined,
          odd: Object.assign([1, undefined, undefined], { "1.5": "x" }),
          map: { a: { v: 1 }, b: undefined },
        });
        let fired = 0;
        const map = model.bindList("/map");
        map.attachChange(() => fired++);
        map.initialize();
        // nothing to merge in: the keys go all the same
        model.setData(null as unknown as object, true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const data = model.getData() as { odd: unknown[] };
        // observed: the hole at the end is a property with a getter
        const holey = [1];
        holey.length = 2;
        const observed = new Model({ list: holey }, true);
        observed.setData({ x: 1 } as object, true);
        const state = JSON.stringify([
          Object.keys(data),
          data.odd.length,
          Object.keys(data.odd),
          fired,
          (observed.getData() as { list: unknown[] }).list.length,
        ]);
        model.destroy();
        observed.destroy();
        return state;
      };
      const signalEdge = await edge(SignalModel);
      assert.strictEqual(signalEdge, '[["odd","map"],1,["0","1.5"],1,1]', "edge cases");
      assert.strictEqual(signalEdge, await edge(JSONModel), "edge cases as in JSONModel");

      const part = new SignalModel<Record<string, unknown>>({
        here: { x: undefined, k: 1 },
        there: { z: undefined },
      });
      part.mergeProperty("/here", { k: 2 });
      assert.deepEqual(
        [
          Object.keys(part.getProperty("/here") as object),
          "z" in (part.getProperty("/there") as object),
        ],
        [["k"], true],
        "mergeProperty drops them in the part it merges",
      );
      let partFired = 0;
      const rows = part.bindList("/");
      rows.attachChange(() => partFired++);
      rows.initialize();
      part.setProperty("/here/k", undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      partFired = 0;
      part.mergeProperty("/here", {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.strictEqual(partFired, 1, "and a list above notices the dropped key");

      // undefined that came in with new data, or without the model and a refresh
      part.setData({}, true);
      part.setData({ fresh: undefined });
      part.setData({}, true);
      assert.deepEqual(Object.keys(part.getData()), [], "dropped from new data");
      part.getData().direct = undefined;
      part.refresh();
      part.setData({}, true);
      assert.deepEqual(Object.keys(part.getData()), [], "dropped after a refresh");
      part.destroy();
    });

    QUnit.test("a merge of data it cannot change in place, like JSONModel", async (assert) => {
      class Row {
        a = 1;
        gone = undefined;
      }
      const run = async (Model: typeof JSONModel | typeof SignalModel): Promise<string> => {
        const instance = new Model(new Row());
        instance.setData({ b: 2 } as object, true);
        // an object of another window is a plain object too
        const frame = document.body.appendChild(document.createElement("iframe"));
        const foreign = (frame.contentWindow as unknown as { JSON: JSON }).JSON.parse(
          '{"a":1}',
        ) as object;
        const other = new Model({ o: foreign });
        other.setData({ o: { b: 2 } } as object, true);
        const frozen = new Model(Object.freeze({ a: 1, o: Object.freeze({ x: 1 }) }));
        frozen.setData({ a: 2, o: { x: 2 } } as object, true);
        const nested = new Model({ a: 1, o: Object.freeze({ x: 1, gone: undefined }) });
        nested.setData({ b: 2 } as object, true);
        nested.setData({ o: { x: 2 } } as object, true);
        // a merge elsewhere leaves nothing frozen behind
        const thawed = new Model({ a: 1 });
        thawed.setProperty("/o", Object.freeze({ x: 1 }));
        thawed.setData({ a: 2 } as object, true);
        thawed.setProperty("/o/x", 2);
        // a list on the root, a key of the root dropped by a merge, then a change in a row
        const rooted = new Model({ rows: [{ n: 1 }], gone: undefined });
        let rootFired = 0;
        const rootList = rooted.bindList("/");
        rootList.attachChange(() => rootFired++);
        rootList.initialize();
        rootList.getContexts(0, 10);
        rooted.setData({} as object, true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        rootFired = 0;
        rooted.setProperty("/rows/0/n", 2);
        await new Promise((resolve) => setTimeout(resolve, 0));
        // not a plain object for UI5: replaced, not merged into
        const tagged = new Model({ o: { a: 1, [Symbol.toStringTag]: "T" } });
        tagged.setData({ o: { b: 2 } } as object, true);
        const text = new Model({ a: 1 });
        text.setData("xy" as unknown as object, true);

        // a suspended list: a change taken back by a second merge is none at resume()
        const model = new Model({ rows: [{ x: 1 }] });
        let fired = 0;
        const list = model.bindList("/rows");
        list.attachChange(() => fired++);
        list.initialize();
        const counts: number[] = [];
        for (const last of [1, 3]) {
          fired = 0;
          list.suspend();
          model.setData({ rows: [{ x: 2 }] }, true);
          model.setData({ rows: [{ x: last }] }, true);
          list.resume();
          await new Promise((resolve) => setTimeout(resolve, 0));
          counts.push(fired);
        }
        const state = JSON.stringify([
          instance.getData(),
          other.getData(),
          Object.getPrototypeOf(instance.getData()) === Object.prototype,
          frozen.getData(),
          nested.getData(),
          tagged.getData(),
          thawed.getData(),
          rootFired,
          text.getData(),
          counts,
          typeof (model as unknown as { checkUpdate(): unknown }).checkUpdate(),
        ]);
        for (const each of [instance, frozen, nested, tagged, thawed, rooted, text, model, other])
          each.destroy();
        frame.remove();
        return state;
      };
      const signal = await run(SignalModel);
      assert.strictEqual(
        signal,
        '[{"a":1,"b":2},{"o":{"a":1,"b":2}},true,{"a":2,"o":{"x":2}},{"a":1,"o":{"x":2},"b":2},{"o":{"b":2}},{"a":2,"o":{"x":2}},1,{"0":"x","1":"y","a":1},[0,1],"number"]',
        "class instance and frozen data are rebuilt, the list compares first and last state",
      );
      assert.strictEqual(signal, await run(JSONModel), "as in JSONModel");

      const partly = new SignalModel<Record<string, unknown>>({
        o: Object.freeze({ x: 1, deep: Object.freeze({ y: 1 }) }),
      });
      let seen: unknown;
      const y = partly.bindProperty("/o/deep/y");
      y.attachChange(() => (seen = y.getValue()));
      partly.mergeProperty("/o", { deep: { y: 2 } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(
        [partly.getProperty("/o"), seen],
        [{ x: 1, deep: { y: 2 } }, 2],
        "mergeProperty into a frozen object writes a merged copy",
      );
      partly.destroy();

      // all of it frozen, and a list whose row is merged before the frozen object is met
      const deep = new SignalModel<Record<string, unknown>>(
        Object.freeze({ a: Object.freeze({ items: [{ n: 1 }], z: Object.freeze({ x: 1 }) }) }),
      );
      let rowsFired = 0;
      const items = deep.bindList("/a/items");
      items.attachChange(() => rowsFired++);
      items.initialize();
      items.getContexts(0, 10);
      await new Promise((resolve) => setTimeout(resolve, 0));
      rowsFired = 0;
      assert.ok(deep.mergeProperty("/a", { items: [{ n: 2 }], z: { x: 2 } }), "merged");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(
        [deep.getData(), rowsFired],
        [{ a: { items: [{ n: 2 }], z: { x: 2 } } }, 1],
        "mergeProperty into data frozen at every level, and the list fires once",
      );
      deep.destroy();

      // mergeProperty below a row does not reach the list, suspended or not
      const part = new SignalModel({ rows: [{ deep: { v: 1 } }] });
      let fired = 0;
      const list = part.bindList("/rows");
      list.attachChange(() => fired++);
      list.initialize();
      // the first check of a list that was never read fires
      part.mergeProperty("/rows/0/deep", { v: 9 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      fired = 0;
      part.mergeProperty("/rows/0/deep", { v: 2 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const awake = fired;
      list.suspend();
      part.mergeProperty("/rows/0/deep", { v: 3 });
      list.resume();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(
        [awake, fired - awake],
        [0, 0],
        "mergeProperty in a row, awake and suspended",
      );
      part.destroy();
    });

    QUnit.test(
      "a suspended list after a merge that drops undefined, like JSONModel",
      async (assert) => {
        const run = async (Model: typeof JSONModel | typeof SignalModel): Promise<string> => {
          const counts: number[] = [];
          for (const rows of [
            [{ n: 1, gone: undefined }],
            [{ n: 1, tags: [1, undefined] }],
            [{ n: 1 }, undefined],
            [{ n: 1 }],
          ]) {
            const model = new Model({ rows });
            let fired = 0;
            const list = model.bindList("/rows");
            list.attachChange(() => fired++);
            list.initialize();
            list.getContexts();
            await new Promise((resolve) => setTimeout(resolve, 0));
            fired = 0;
            list.suspend();
            model.setData({ z: 1 } as object, true);
            list.resume();
            await new Promise((resolve) => setTimeout(resolve, 0));
            counts.push(fired);
            model.destroy();
          }
          return counts.join();
        };
        assert.strictEqual(await run(SignalModel), await run(JSONModel));
      },
    );

    QUnit.test("the recipes of docs/jsonmodel-differences.md", async (assert) => {
      const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
      const model = new SignalModel({
        address: { street: "Main St 1", city: "Berlin" },
        rows: [{ n: 1 }],
      });

      // A handler on an object that acts only on new content
      const binding = model.bindProperty("/address");
      let last = deepClone(binding.getValue());
      const seen = { events: 0, real: 0 };
      binding.attachChange(() => {
        seen.events++;
        const value = binding.getValue() as unknown;
        if (deepEqual(value, last)) return;
        last = deepClone(value);
        seen.real++;
      });
      model.setProperty("/address/city", "Paris");
      await tick();
      assert.strictEqual(JSON.stringify(seen), '{"events":1,"real":1}', "a write below the object");
      model.setProperty("/address", { street: "Main St 1", city: "Paris" });
      await tick();
      assert.strictEqual(JSON.stringify(seen), '{"events":1,"real":1}', "an equal object");
      model.setProperty("/address", model.getProperty("/address"));
      await tick();
      assert.strictEqual(JSON.stringify(seen), '{"events":2,"real":1}', "the same object again");

      // A list keyed by the row object after a merge that changed nothing
      const list = model.bindList("/rows");
      (
        list as unknown as { enableExtendedChangeDetection(detect: boolean, key: string): void }
      ).enableExtendedChangeDetection(false, "");
      let fired = 0;
      list.attachChange(() => fired++);
      list.initialize();
      list.getContexts(0, 10);
      await tick();
      fired = 0;
      model.setData({ rows: [{ n: 1 }] }, true);
      await tick();
      assert.strictEqual(fired, 0, "no event by itself");
      list.refresh(true);
      await tick();
      assert.strictEqual(fired, 1, "refresh(true) fires it");
      model.destroy();

      // Data changed without the model
      const shown = async (Model: typeof JSONModel | typeof SignalModel): Promise<string> => {
        const direct = new Model({ items: [1], busy: true });
        const items = direct.bindList("/items");
        items.attachChange(() => {});
        items.getContexts(0, 10);
        const rows: number[] = [];
        (direct.getData() as { items: number[] }).items.push(2);
        direct.setProperty("/busy", false);
        await tick();
        rows.push(items.getContexts(0, 10).length);
        direct.refresh();
        await tick();
        rows.push(items.getContexts(0, 10).length);
        direct.destroy();
        return rows.join();
      };
      assert.strictEqual(await shown(JSONModel), "2,2", "JSONModel: found by any write");
      assert.strictEqual(await shown(SignalModel), "1,2", "SignalModel: found by refresh()");
    });

    QUnit.test("a merge with keys named like parts of the prototype chain", (assert) => {
      const payload = (): object =>
        JSON.parse(
          '{"__proto__": {"x": 1}, "constructor": {"prototype": {"y": 2}}, "prototype": {"z": 3}, "a": 99}',
        ) as object;
      const results = [new JSONModel({ a: 1 }), new SignalModel({ a: 1 })].map((model) => {
        model.setData(payload(), true);
        // into the key the first merge created
        model.setData({ constructor: { again: 4 } } as never, true);
        // the payload's __proto__ must not become the prototype of the data either
        const data = JSON.stringify(model.getData()) + String(model.getProperty("/x"));
        model.destroy();
        return data;
      });
      assert.strictEqual(
        results[1],
        '{"a":99,"constructor":{"prototype":{"y":2},"again":4},"prototype":{"z":3}}undefined',
        "own keys, without __proto__",
      );
      assert.strictEqual(results[1], results[0], "same data as JSONModel");
      const probe = Object.prototype as Record<string, unknown>;
      assert.deepEqual(
        [probe.x, probe.y, (Object as unknown as Record<string, unknown>).again],
        [undefined, undefined, undefined],
        "nothing written to Object or its prototype",
      );

      const created = new SignalModel<Record<string, unknown>>({}, { autoCreatePaths: true });
      created.setProperty("/new/constructor/x", 1);
      assert.strictEqual(
        JSON.stringify(created.getData()),
        '{"new":{"constructor":{"x":1}}}',
        "autoCreatePaths creates an own key",
      );
      assert.strictEqual(
        (Object as unknown as Record<string, unknown>).x,
        undefined,
        "not on Object",
      );
      created.destroy();
    });

    QUnit.test("a write that leads into a prototype is refused", (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ a: {}, constructor: { own: 1 } });
      const plain = new SignalModel<Record<string, unknown>>({ a: {} });
      const polluted = (): unknown => ({}) as Record<string, unknown>;
      try {
        for (const path of [
          "/__proto__/polluted",
          "/a/__proto__/polluted",
          "/a/constructor/prototype/polluted",
        ]) {
          assert.strictEqual(model.setProperty(path, 1), false, path);
        }
        assert.strictEqual(plain.setProperty("/constructor/prototype/polluted", 1), false);
        assert.strictEqual(plain.mergeProperty("/__proto__", { polluted: 1 }), false);
        assert.strictEqual(plain.mergeProperty("/constructor/prototype", { polluted: 1 }), false);
        assert.strictEqual((polluted() as { polluted?: number }).polluted, undefined);

        // Through a primitive, which has a prototype too
        const primitives = new SignalModel<Record<string, unknown>>({ n: 1, s: "hi", f: () => 1 });
        assert.strictEqual(primitives.setProperty("/n/constructor/prototype/polluted", 1), false);
        assert.strictEqual(primitives.setProperty("/f/constructor/prototype/polluted", 1), false);
        assert.strictEqual((Function.prototype as { polluted?: number }).polluted, undefined);
        assert.strictEqual(
          primitives.mergeProperty("/s/constructor/prototype", { polluted: 1 }),
          false,
        );
        assert.strictEqual((1 as unknown as { polluted?: number }).polluted, undefined);
        assert.strictEqual(("hi" as unknown as { polluted?: number }).polluted, undefined);
        primitives.destroy();

        // Behind objects that autoCreatePaths would create first
        const creating = new SignalModel<Record<string, unknown>>({}, { autoCreatePaths: true });
        assert.strictEqual(creating.setProperty("/a/b/__proto__", { polluted: 1 }), false);
        assert.strictEqual(creating.setProperty("/a/b/__proto__/polluted", 1), false);
        assert.deepEqual(creating.getData(), {}, "nothing was created");
        creating.destroy();
      } finally {
        delete (Object.prototype as { polluted?: number }).polluted;
        delete (Number.prototype as { polluted?: number }).polluted;
        delete (String.prototype as { polluted?: number }).polluted;
      }
      // A key of the data with that name is data
      assert.strictEqual(model.setProperty("/constructor/own", 2), true);
      assert.strictEqual(model.getProperty("/constructor/own"), 2);
      assert.strictEqual(plain.setProperty("/a/constructor", "x"), true, "as a new key");
      assert.deepEqual(plain.getData(), { a: { constructor: "x" } });
      model.destroy();
      plain.destroy();
    });

    QUnit.test("a computed at the root is refused", (assert) => {
      const model = new SignalModel({ val: 1 });
      assert.throws(() => model.createComputed("/", ["/val"], (v) => v), TypeError);
      assert.strictEqual(model.setProperty("/", { val: 2 }), true, "the root stays writable");
      model.destroy();
    });

    QUnit.test("a write onto an inherited method is refused", (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ list: [1], own: () => 1 });
      for (const path of ["/hasOwnProperty/call", "/list/push/apply", "/own/call/x"]) {
        assert.notOk(model.setProperty(path, "x"), path);
        assert.notOk(model.mergeProperty(path, "x"), `${path} (merge)`);
      }
      model.mergeProperty("/toString", { call: "x" });
      assert.strictEqual(typeof Object.prototype.toString.call, "function", "a merge into one");
      assert.strictEqual(typeof Object.prototype.hasOwnProperty.call, "function");
      assert.strictEqual(typeof Array.prototype.push.apply, "function");
      assert.ok(model.setProperty("/own/label", "x"), "a function of the data takes a property");
      model.destroy();
    });

    QUnit.test("mergeProperty with what is there tells of a direct change", async (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ o: { x: 1 } });
      const binding = model.bindProperty("/o/x");
      binding.attachChange(() => {});
      binding.initialize();
      (model.getData().o as { x: number }).x = 2;
      model.mergeProperty("/o", model.getProperty("/o"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.strictEqual(binding.getValue(), 2);
      model.destroy();
    });

    QUnit.test("a merge stores a new array for plain values, keeps an array of rows", (assert) => {
      const model = new SignalModel<Record<string, unknown>>({
        keys: ["b", "c"],
        same: [1, 2],
        rows: [{ n: 1 }],
      });
      const { keys, same, rows } = model.getData() as Record<string, unknown[]>;
      model.setData({ keys: ["a"], same: [1], rows: [{ n: 2 }] }, true);
      assert.deepEqual(model.getProperty("/keys"), ["a", "c"], "merged by index, as JSONModel");
      assert.deepEqual(keys, ["b", "c"], "the array a control may hold is as it was");
      assert.strictEqual(model.getProperty("/same"), same, "nothing changed: the same array");
      assert.strictEqual(model.getProperty("/rows"), rows, "rows are merged in place");
      assert.deepEqual(rows, [{ n: 2 }]);
      model.destroy();
    });

    QUnit.test(
      "a merge keeps what an array of plain values holds besides its elements",
      (assert) => {
        const results: unknown[][] = [];
        for (const Model of [JSONModel, SignalModel]) {
          const tags = Object.assign(["x", "y"], { total: 2, meta: { page: 1, size: 20 } });
          const odd = Object.assign(["x"], { "-1": "neg", "1.5": "half" });
          const model = new Model({ tags, odd, plain: ["x"] } as Record<string, unknown>);
          model.setData(
            {
              tags: Object.assign(["z"], { meta: { page: 2 } }),
              odd: ["y"],
              plain: Object.assign(["x"], { total: 3 }),
            },
            true,
          );
          const merged = model.getProperty("/tags") as string[] & { total: number; meta: object };
          const plain = model.getProperty("/plain") as string[] & { total: number };
          const kept = model.getProperty("/odd") as Record<string, unknown>;
          results.push([
            [...merged],
            merged.total,
            merged.meta,
            plain.total,
            kept["-1"],
            kept["1.5"],
          ]);
          model.destroy();
        }
        assert.deepEqual(results[1], results[0], "as JSONModel");
        assert.deepEqual(results[1], [["z", "y"], 2, { page: 2, size: 20 }, 3, "neg", "half"]);
      },
    );

    QUnit.test("a subclass that overrides setData() gets the data of the constructor", (assert) => {
      const seen: unknown[] = [];
      for (const Model of [JSONModel, SignalModel]) {
        class FormModel extends (Model as typeof JSONModel) {
          setData(data: object, merge?: boolean): void {
            super.setData({ ...data, derived: true }, merge);
          }
        }
        const model = new FormModel({ first: "Ada" });
        seen.push(model.getProperty("/derived"));
        model.destroy();
      }
      assert.deepEqual(seen, [true, true], "JSONModel, SignalModel");
    });

    QUnit.test("a merge of an array with one entry far out returns", (assert) => {
      const sparse = (): number[] => {
        const far = [7];
        far[4294967294] = 8;
        return far;
      };
      const model = new SignalModel<Record<string, unknown>>({ a: [1, 2], b: sparse() });
      model.setData({ a: sparse(), b: [9] }, true);
      assert.deepEqual(
        [model.getProperty("/a/0"), model.getProperty("/a/4294967294"), model.getProperty("/b/0")],
        [7, 8, 9],
      );
      model.destroy();
    });

    QUnit.test(
      "bindings read through a subclass's getProperty() at every update",
      async (assert) => {
        const seen: unknown[] = [];
        for (const Model of [JSONModel, SignalModel]) {
          class Upper extends (Model as typeof JSONModel) {
            getProperty(path: string, context?: object): unknown {
              const value: unknown = super.getProperty(path, context as undefined);
              return typeof value === "string" ? value.toUpperCase() : value;
            }
          }
          const model = new Upper({ name: "bolt" });
          const binding = model.bindProperty("/name");
          binding.attachChange(() => seen.push(binding.getValue()));
          binding.initialize();
          model.setProperty("/name", "gear");
          await new Promise((resolve) => setTimeout(resolve, 0));
          model.destroy();
        }
        assert.deepEqual(seen, ["BOLT", "GEAR", "BOLT", "GEAR"], "JSONModel, SignalModel");
      },
    );

    QUnit.test(
      "a read override that arrives after the constructor, or changes the value",
      async (assert) => {
        const seen: unknown[] = [];
        for (const Model of [JSONModel, SignalModel]) {
          // A class field is assigned after the constructor of the base class
          class Tenfold extends (Model as typeof JSONModel) {
            getProperty = (path: string, context?: object): unknown => {
              const base = Model.prototype.getProperty as (
                path: string,
                context?: object,
              ) => unknown;
              const value = base.call(this, path, context);
              return typeof value === "number" ? value * 10 : value;
            };
          }
          class Negated extends (Model as typeof JSONModel) {
            _getObject(path: string, context?: object): unknown {
              // @ts-expect-error -- protected in UI5, not in the types
              const value: unknown = super._getObject(path, context);
              return typeof value === "number" ? -value : value;
            }
          }
          for (const [model, next] of [
            [new Tenfold({ n: 1 }), 2],
            // What the override has returned so far is new as data
            [new Negated({ n: 5 }), -5],
          ] as const) {
            const binding = model.bindProperty("/n");
            binding.attachChange(() => seen.push(binding.getValue()));
            binding.initialize();
            model.setProperty("/n", next);
            await new Promise((resolve) => setTimeout(resolve, 0));
            model.destroy();
          }
        }
        assert.deepEqual(seen, [10, 20, -5, 5, 10, 20, -5, 5], "JSONModel, SignalModel");
      },
    );

    QUnit.test("filter() and sort() tell the writes from before first", (assert) => {
      const model = new SignalModel({ rows: [{ on: true }, { on: true }] });
      const row = model.bindProperty("/rows/0/on");
      let told = 0;
      row.attachChange(() => told++);
      row.initialize();
      told = 0;
      const list = model.bindList("/rows");
      list.attachChange(() => {});
      list.initialize();
      model.setProperty("/rows/0/on", false);
      list.filter([]);
      assert.strictEqual(told, 1, "filter");
      model.setProperty("/rows/0/on", true);
      list.sort([]);
      assert.strictEqual(told, 2, "sort");
      model.destroy();
    });

    QUnit.test("an item that its list moves hears only of its new row", async (assert) => {
      const rows = () => [{ n: "a" }, { n: "b" }, { n: "c" }];
      const traces: unknown[][] = [];
      for (const model of [
        new JSONModel({ rows: rows() }),
        new SignalModel({ rows: rows() }),
        new SignalModel({ rows: rows() }, { syncUpdates: true }),
      ]) {
        const events: unknown[] = [];
        const context = (path: string) => (model as JSONModel).createBindingContext(path)!;
        const item = model.bindProperty("n", context("/rows/2"));
        const move = item as unknown as { setContext(to: object): void };
        let armed = false;
        // The list is told first, as the list of a control is, and moves its item
        const list = model.bindList("/rows");
        list.attachChange(() => {
          if (armed) move.setContext(context("/rows/0"));
        });
        list.initialize();
        item.attachChange(() => events.push(item.getValue()));
        item.initialize();
        events.length = 0;
        armed = true;
        // One write from above: the old path of the item is gone, its row is now the first
        (model as JSONModel).setProperty("/rows", [{ n: "c" }, { n: "a" }]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        traces.push([...events, item.getValue()]);
        model.destroy();
      }
      assert.deepEqual(traces[0], ["c", "c"], "JSONModel: one event, for the row the item is on");
      assert.deepEqual(traces[1], traces[0], "default");
      assert.deepEqual(traces[2], traces[0], "syncUpdates");
    });

    QUnit.test(
      "mergeProperty() with an empty segment merges where setProperty() writes",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ a: { q: 1 } });
        const binding = model.bindProperty("/a/q");
        binding.attachChange(() => {});
        binding.initialize();
        model.mergeProperty("//a", { q: "M" });
        await Promise.resolve();
        assert.deepEqual([model.getProperty("/a/q"), binding.getValue()], ["M", "M"]);
        assert.strictEqual(model.getProperty("/q"), undefined, "not into the root");
        model.destroy();
      },
    );

    QUnit.test(
      "a write through a path with an empty segment reaches the bindings",
      async (assert) => {
        const seen: unknown[] = [];
        for (const model of [
          new JSONModel({ name: "a", a: { b: 1 } }),
          new SignalModel({ name: "a", a: { b: 1 } }),
        ]) {
          const name = model.bindProperty("/name");
          const b = model.bindProperty("/a/b");
          for (const binding of [name, b]) {
            binding.attachChange(() => {});
            binding.initialize();
          }
          // What `context.getPath() + "/name"` gives for the root context
          (model as JSONModel).setProperty("//name", "b");
          (model as JSONModel).setProperty("/a//b", 2);
          await new Promise((resolve) => setTimeout(resolve, 0));
          seen.push(name.getValue(), b.getValue());
          model.destroy();
        }
        assert.deepEqual(seen, ["b", 2, "b", 2], "JSONModel, SignalModel");
      },
    );

    QUnit.test(
      "a tree binding's filter() and a list binding's refresh() tell earlier writes",
      (assert) => {
        const model = new SignalModel({ nodes: [{ on: true, k: "a" }] });
        const row = model.bindProperty("/nodes/0/on");
        let told = 0;
        row.attachChange(() => told++);
        row.initialize();
        told = 0;
        const tree = model.bindTree("/", undefined, [], { arrayNames: ["nodes"] });
        const list = model.bindList("/nodes");
        for (const binding of [tree, list]) {
          binding.attachChange(() => {});
          binding.initialize();
        }
        model.setProperty("/nodes/0/on", false);
        tree.filter([]);
        assert.strictEqual(told, 1, "tree filter");
        model.setProperty("/nodes/0/on", true);
        list.refresh(true);
        assert.strictEqual(told, 2, "list refresh");
        model.destroy();
      },
    );

    QUnit.test(
      "with a read override, the signal of a removed computed holds the data",
      (assert) => {
        class Negated extends SignalModel<Record<string, unknown>> {
          _getObject(path: string, context?: object): unknown {
            const value = super._getObject(path, context);
            return typeof value === "number" ? -value : value;
          }
        }
        const model = new Negated({ n: 5, c: 7 });
        model.createComputed("/c", ["/n"], (n) => n);
        model.createComputed("/b", ["/c"], (c) => `c=${c as number}`);
        model.removeComputed("/c");
        assert.strictEqual(model.getProperty("/b"), "c=7");
        model.destroy();
      },
    );

    QUnit.test(
      "a row hears of a write to it before a later write makes its list move it",
      async (assert) => {
        const traces: unknown[][] = [];
        for (const model of [
          new JSONModel({ rows: [{ on: true }, { on: true }] }),
          new SignalModel({ rows: [{ on: true }, { on: true }] }),
          new SignalModel({ rows: [{ on: true }, { on: true }] }, { syncUpdates: true }),
        ]) {
          const events: unknown[] = [];
          const context = (path: string) => (model as JSONModel).createBindingContext(path)!;
          const item = model.bindProperty("on", context("/rows/0"));
          const move = item as unknown as { setContext(to: object): void };
          // The list is told first, as the list of a control is; with a third row it moves its item
          const list = model.bindList("/rows");
          list.attachChange(() => {
            if (list.getLength() === 3) move.setContext(context("/rows/1"));
          });
          list.initialize();
          item.attachChange(() =>
            events.push(`${item.getValue()} at ${item.getContext()?.getPath()}`),
          );
          item.initialize();
          events.length = 0;
          // As a sap.m.List sees it: its item is deselected, then a row arrives and the item moves
          (model as JSONModel).setProperty("/rows/0/on", false);
          (model as JSONModel).setProperty("/rows", [{ on: false }, { on: true }, { on: true }]);
          await new Promise((resolve) => setTimeout(resolve, 0));
          traces.push(events);
          model.destroy();
        }
        assert.deepEqual(traces[0], ["false at /rows/0", "true at /rows/1"], "JSONModel");
        assert.deepEqual(traces[1], traces[0], "default");
        assert.deepEqual(traces[2], traces[0], "syncUpdates");
      },
    );

    QUnit.test("a merge does not keep the list bindings it did not reach", (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ rows: [{ n: 1 }], other: [] });
      for (const path of ["/rows", "/other"]) {
        const list = model.bindList(path);
        list.attachChange(() => {});
        list.initialize();
      }
      model.setData({ rows: [{ n: 2 }] }, true);
      model.mergeProperty("/rows", [{ n: 3 }]);
      // The bindings of /other would stay alive with it after their destroy()
      assert.strictEqual((model as unknown as { _mergeLists: unknown })._mergeLists, undefined);
      model.destroy();
    });

    QUnit.test(
      "a write to a list tells what was queued before it, in the order of the handlers",
      (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ form: { e: 1 }, b: 1, rows: [] });
        const told: string[] = [];
        const list = model.bindList("/rows");
        list.attachChange(() => told.push("list"));
        list.initialize();
        const other = model.bindProperty("/b");
        other.attachChange(() => told.push("b"));
        other.initialize();
        // Relative with a context, as the binding of a row is, but not below the list
        const field = model.bindProperty("e", model.createBindingContext("/form"));
        field.attachChange(() => told.push("field"));
        field.initialize();
        told.length = 0;
        model.setProperty("/form/e", 2);
        model.setProperty("/b", 2);
        model.setProperty("/rows", [{}]);
        assert.deepEqual(told, ["list", "b", "field"], "inside the write to the rows");
        model.destroy();
      },
    );

    QUnit.test(
      "a write that reaches a list is told before it returns, others are collected",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({
          form: { a: 1 },
          rows: [{ n: 1 }],
        });
        const told: string[] = [];
        const field = model.bindProperty("/form/a");
        field.attachChange(() => told.push("field"));
        field.initialize();
        const list = model.bindList("/rows");
        list.attachChange(() => told.push("list"));
        list.initialize();
        list.getContexts(0, 10);
        const cell = model.bindProperty("n", model.createBindingContext("/rows/0"));
        cell.attachChange(() => told.push("cell"));
        cell.initialize();
        told.length = 0;

        model.setProperty("/form/a", 2);
        assert.deepEqual(told, [], "a field of a form: collected");
        model.setProperty("/rows/0/n", 2);
        assert.deepEqual(told, ["field", "cell"], "a row: told, with what was queued");
        told.length = 0;
        model.setProperty("/rows", [{ n: 3 }, { n: 4 }]);
        assert.deepEqual(told, ["list", "cell"], "the rows: told");
        await Promise.resolve();
        assert.deepEqual(told, ["list", "cell"], "and not again");
        model.destroy();
      },
    );

    QUnit.test(
      "a tree binding without a control has no expand(), a subclass keeps its own",
      (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ tree: [{ n: 1 }] });
        const binding = model.bindTree("/tree") as unknown as Record<string, unknown>;
        assert.strictEqual(binding.expand, undefined, "as in JSONModel");
        assert.deepEqual(
          Object.getOwnPropertyNames(binding).filter((k) => /expand|collapse/.test(k)),
          [],
        );
        const Sub = (
          binding.constructor as unknown as {
            extend(n: string, o: object): new (...a: unknown[]) => { expand(): string };
          }
        ).extend("test.SubTree", { expand: () => "own" });
        assert.strictEqual(new Sub(model, "/tree").expand(), "own");
        // What a tree control does to one binding leaves the others of the class alone
        const adapted = new Sub(model, "/tree") as unknown as Record<string, unknown>;
        adapted.expand = () => "adapter";
        assert.strictEqual((adapted.expand as () => string)(), "adapter");
        assert.strictEqual(new Sub(model, "/tree").expand(), "own", "after another was adapted");
        model.destroy();
      },
    );

    QUnit.test(
      "a handler that throws something without a string form does not stop the others",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ a: 1, b: 1 });
        const told: unknown[] = [];
        const first = model.bindProperty("/a");
        first.initialize();
        first.attachChange(() => {
          throw Object.create(null);
        });
        const second = model.bindProperty("/b");
        second.attachChange(() => told.push(second.getValue()));
        second.initialize();
        model.setProperty("/a", 2);
        model.setProperty("/b", 2);
        await Promise.resolve();
        assert.deepEqual(told, [1, 2], "the binding after it is told");
        model.destroy();
      },
    );

    QUnit.test(
      "dataLoaded() of a destroyed model stays pending after a loadData",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({});
        model.destroy();
        void model.loadData("data:application/json,{}");
        let settled = false;
        void model.dataLoaded().then(() => (settled = true));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.notOk(settled, "as JSONModel's");
      },
    );

    QUnit.test(
      "equal data in another object is no change for a binding, as in JSONModel",
      async (assert) => {
        const data = (): Record<string, unknown> => ({
          row: { due: new Date(2026, 1, 2), keys: ["a"], at: { x: 1 } },
        });
        for (const model of [
          new JSONModel(data()),
          new SignalModel<Record<string, unknown>>(data()),
          new SignalModel<Record<string, unknown>>(data(), { syncUpdates: true }),
        ]) {
          const events: string[] = [];
          for (const name of ["due", "keys", "at"]) {
            const binding = model.bindProperty("/row/" + name);
            binding.initialize();
            binding.attachChange(() => events.push(name));
          }
          const signal = model instanceof SignalModel;
          model.setProperty("/row/due", new Date(2026, 1, 2));
          model.setProperty("/row/keys", ["a"]);
          model.setProperty("/row", data().row);
          model.setData(data());
          model.setData(data(), true);
          await Promise.resolve();
          // The same objects, brought along by a write above them
          const row = model.getProperty("/row") as Record<string, unknown>;
          model.setProperty("/row", { ...row });
          model.setData({ ...(model.getData() as object) });
          model.setProperty("/row/due", model.getProperty("/row/due"));
          await Promise.resolve();
          // Also for the check a refresh makes while the update is still queued
          model.setProperty("/row/keys", ["a"]);
          model.refresh();
          await Promise.resolve();
          assert.deepEqual(events, [], "equal data");
          model.setProperty("/row/due", new Date(2026, 1, 3));
          model.setProperty("/row/keys", ["b"]);
          await Promise.resolve();
          assert.deepEqual(events.splice(0), ["due", "keys"], "other data");
          // Where the two differ on purpose: a write below the object
          model.setProperty("/row/at/x", 2);
          await Promise.resolve();
          // JSONModel sees it only where its binding holds an older copy, as after the merge above
          if (signal) assert.deepEqual(events, ["at"], "a write below");
          events.length = 0;
          // The write below is not lost when an equal object replaces the one it changed
          model.setProperty("/row/at/x", 3);
          model.setProperty("/row/at", { x: 3 });
          await Promise.resolve();
          assert.ok(!signal || events.includes("at"), "a write below, then an equal object");
          model.destroy();
        }
      },
    );

    QUnit.test(
      "a handler that throws an Error without a string form does not stop the others",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ a: 1, b: 1 });
        const told: unknown[] = [];
        const first = model.bindProperty("/a");
        first.initialize();
        first.attachChange(() => {
          const error = new Error("x");
          error.toString = () => {
            throw new Error("no");
          };
          Object.defineProperty(error, "message", {
            get: () => {
              throw new Error("no");
            },
          });
          throw error;
        });
        const second = model.bindProperty("/b");
        second.initialize();
        second.attachChange(() => told.push(second.getValue()));
        model.setProperty("/a", 2);
        model.setProperty("/b", 2);
        await Promise.resolve();
        assert.deepEqual(told, [2], "the binding after it is told");
        model.destroy();
      },
    );

    QUnit.test(
      "a binding on a computed hears of a write below and an equal object after it",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ cfg: { unit: "kg" } });
        model.createComputed("/config", ["/cfg"], (cfg) => cfg);
        const seen: unknown[] = [];
        const binding = model.bindProperty("/config");
        binding.initialize();
        binding.attachChange(() => seen.push((binding.getValue() as { unit: string }).unit));
        model.mergeProperty("/cfg", { unit: "t" });
        model.setProperty("/cfg", { unit: "t" });
        await Promise.resolve();
        assert.deepEqual(seen, ["t"]);
        model.destroy();
      },
    );

    QUnit.test("a computed that returns the same Date again tells its binding", async (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ x: 0 });
      const date = new Date(0);
      model.createComputed("/c", ["/x"], (x) => {
        date.setTime(x as number);
        return date;
      });
      let events = 0;
      const binding = model.bindProperty("/c");
      binding.initialize();
      binding.attachChange(() => events++);
      model.setProperty("/x", 1);
      await Promise.resolve();
      model.setProperty("/x", 2);
      await Promise.resolve();
      assert.strictEqual(events, 2);
      model.destroy();
    });

    QUnit.test(
      "a merge of an equal Date does not tell the binding of its parent",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ o: { d: new Date(5), n: 1 } });
        let events = 0;
        const binding = model.bindProperty("/o");
        binding.initialize();
        binding.attachChange(() => events++);
        model.setData({ o: { d: new Date(5), n: 1 } }, true);
        model.mergeProperty("/o", { d: new Date(5) });
        await Promise.resolve();
        assert.strictEqual(events, 0, "equal");
        model.mergeProperty("/o", { d: new Date(6) });
        await Promise.resolve();
        assert.strictEqual(events, 1, "another time");
        model.destroy();
      },
    );

    QUnit.test("a Date changed in place and set again is a change", async (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ d: new Date(1000) });
      let events = 0;
      const binding = model.bindProperty("/d");
      binding.initialize();
      binding.attachChange(() => events++);
      const date = model.getProperty("/d") as Date;
      model.setProperty("/d", date);
      await Promise.resolve();
      assert.strictEqual(events, 0, "the same Date, unchanged");
      date.setTime(2000);
      model.setProperty("/d", date);
      await Promise.resolve();
      assert.strictEqual(events, 1, "changed in place");
      model.setProperty("/d", new Date(2000));
      await Promise.resolve();
      assert.strictEqual(events, 1, "an equal one");
      model.destroy();
    });

    QUnit.test(
      "a binding without a handler during a write below its object hears of it later",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ w: { k: 1 } });
        let events = 0;
        const handler = (): void => void events++;
        const binding = model.bindProperty("/w");
        binding.initialize();
        binding.attachChange(handler);
        binding.detachChange(handler);
        model.setProperty("/w/k", 2);
        await Promise.resolve();
        binding.attachChange(handler);
        await Promise.resolve();
        assert.strictEqual(events, 1);
        model.destroy();
      },
    );

    QUnit.test(
      "a write of a binding leaves no mark that makes equal data a change",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ w: { k: 1 } });
        let events = 0;
        const binding = model.bindProperty("/");
        binding.initialize();
        binding.attachChange(() => events++);
        model.setProperty("/w/k", 2, undefined, true);
        binding.setValue({ w: { k: 3 } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        events = 0;
        model.setData({ w: { k: 3 } });
        await Promise.resolve();
        assert.strictEqual(events, 0);
        model.destroy();
      },
    );

    QUnit.test(
      "a write below an object of the value that is there is no change for it",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ f: { tags: ["a", "b"], n: 1 } });
        const events: string[] = [];
        for (const path of ["/f", "/f/tags", "/f/tags/0", "/"]) {
          const binding = model.bindProperty(path);
          binding.initialize();
          binding.attachChange(() => events.push(path));
        }
        model.setProperty("/f/tags/0", "a");
        model.setProperty("/f/tags/length", 2);
        model.setProperty("/f/n", 1);
        await Promise.resolve();
        assert.deepEqual(events, [], "the same values");
        model.setProperty("/f/m", undefined);
        await Promise.resolve();
        assert.deepEqual(
          events.splice(0).toSorted(),
          ["/", "/f"],
          "a new key that holds undefined",
        );
        model.setProperty("/f/tags/0", "c");
        await Promise.resolve();
        assert.deepEqual(events.toSorted(), ["/", "/f", "/f/tags", "/f/tags/0"], "another value");
        model.destroy();
      },
    );

    QUnit.test(
      "a Date changed in place is a change for a binding that was never initialized",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({ d: new Date(1000), o: 1 });
        let events = 0;
        const binding = model.bindProperty("/d");
        binding.attachChange(() => events++);
        model.setProperty("/o", 2);
        await Promise.resolve();
        assert.strictEqual(events, 0, "a write elsewhere");
        const date = model.getProperty("/d") as Date;
        date.setTime(2000);
        model.setProperty("/d", date);
        await Promise.resolve();
        assert.strictEqual(events, 1);
        model.destroy();
      },
    );

    QUnit.test(
      "a write of the value that is there makes a list check its rows, as in JSONModel",
      (assert) => {
        for (const model of [
          new JSONModel({ rows: [{ n: "a" }, { n: "b" }] }),
          new SignalModel<Record<string, unknown>>({ rows: [{ n: "a" }, { n: "b" }] }),
        ]) {
          const list = model.bindList("/rows", undefined, new Sorter("n"));
          // As a growing list does
          (
            list as unknown as { enableExtendedChangeDetection(): void }
          ).enableExtendedChangeDetection();
          let events = 0;
          list.attachChange(() => events++);
          list.getContexts(0, 10);
          const rows = model.getProperty("/rows") as { n: string }[];
          rows[0]!.n = "z";
          model.setProperty("/rows/0/n", "z");
          assert.strictEqual(events, 1, "told");
          assert.deepEqual(
            list.getContexts(0, 10).map((context) => context.getProperty("n") as string),
            ["b", "z"],
          );
          model.destroy();
        }
      },
    );

    QUnit.test("an invalid Date that arrives again is no change", async (assert) => {
      const date = new Date("x");
      const model = new SignalModel<Record<string, unknown>>({ f: { d: date } });
      let events = 0;
      const binding = model.bindProperty("/f/d");
      binding.initialize();
      binding.attachChange(() => events++);
      model.setProperty("/f", { d: date });
      model.setProperty("/f/d", date);
      await Promise.resolve();
      assert.strictEqual(events, 0);
      model.destroy();
    });

    QUnit.test("a write of a binding is not lost after its Date was changed in place", (assert) => {
      const date = new Date(1000);
      const model = new SignalModel<Record<string, unknown>>({ d: date });
      const binding = model.bindProperty("/d");
      binding.initialize();
      date.setTime(2000);
      binding.setValue(new Date(1000));
      assert.strictEqual((model.getProperty("/d") as Date).getTime(), 1000);
      model.destroy();
    });

    QUnit.test("a merge tells the list of a changed row among many lists", (assert) => {
      const rows = (n: number): unknown[] =>
        Array.from({ length: 50 }, (_, i) => ({ n: i + n, options: [{ k: i + n }] }));
      const model = new SignalModel<Record<string, unknown>>({ rows: rows(0) });
      const told: string[] = [];
      for (const path of ["/rows", "/rows/7/options", "/rows/8/options"]) {
        const list = model.bindList(path);
        list.attachChange(() => told.push(path));
        list.getContexts(0, 100);
      }
      const next = rows(0) as { options: { k: number }[] }[];
      next[7]!.options[0]!.k = -1;
      model.setData({ rows: next }, true);
      assert.deepEqual(told.toSorted(), ["/rows", "/rows/7/options"]);
      model.destroy();
    });

    QUnit.test(
      "the refresh of one list lets another list on the path sort again",
      async (assert) => {
        const model = new SignalModel<Record<string, unknown>>({
          rows: [{ n: "a" }, { n: "b", subs: [] }, { n: "c" }],
        });
        const plain = model.bindList("/rows");
        plain.attachChange(() => {});
        plain.getContexts(0, 10);
        const sorted = model.bindList("/rows", undefined, new Sorter("n", true));
        // As a growing list does
        (
          sorted as unknown as { enableExtendedChangeDetection(): void }
        ).enableExtendedChangeDetection();
        sorted.attachChange(() => {});
        sorted.getContexts(0, 10);
        (model.getProperty("/rows") as { n: string }[])[0]!.n = "z";
        const inner = model.bindList("/rows/1/subs");
        inner.attachChange(() => {});
        inner.getContexts(0, 10);
        (model.getProperty("/rows/1/subs") as unknown[]).push({});
        plain.refresh();
        await Promise.resolve();
        assert.strictEqual(inner.getLength(), 1, "a list below, whose array got a row");
        assert.deepEqual(
          sorted.getContexts(0, 10).map((context) => context.getProperty("n") as string),
          ["z", "c", "b"],
        );
        model.destroy();
      },
    );

    QUnit.test("an equal Date written below an object is no change for it", async (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ o: { d: new Date(5000) } });
      let events = 0;
      const binding = model.bindProperty("/o");
      binding.initialize();
      binding.attachChange(() => events++);
      model.setProperty("/o/d", new Date(5000));
      model.setProperty("/o/d", model.getProperty("/o/d"));
      await Promise.resolve();
      assert.strictEqual(events, 0, "equal");
      model.setProperty("/o/d", new Date(6000));
      await Promise.resolve();
      assert.strictEqual(events, 1, "another time");
      model.destroy();
    });

    QUnit.test("a handler that throws does not take away the write of its binding", (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ n: "old", m: "old" });
      const binding = model.bindProperty("/n");
      binding.initialize();
      binding.attachChange(() => {
        throw new Error("handler");
      });
      model.setProperty("/n", "server");
      binding.setValue("typed");
      assert.strictEqual(model.getProperty("/n"), "typed");
      const other = model.bindProperty("/m");
      other.initialize();
      other.attachChange(() => {
        throw new Error("handler");
      });
      model.setProperty("/m", "server");
      other.suspend();
      assert.ok(other.isSuspended(), "suspended");
      model.destroy();
    });

    QUnit.test("strictLeafCheck refuses a name the object only inherits", (assert) => {
      const model = new SignalModel<Record<string, unknown>>(
        { a: { b: 1 }, list: [1] },
        { strictLeafCheck: true },
      );
      assert.notOk(model.setProperty("/a/toString", 1));
      assert.notOk(Object.hasOwn(model.getProperty("/a") as object, "toString"));
      assert.ok(model.setProperty("/a/b", 2));
      assert.ok(model.setProperty("/list/length", 0));
      model.destroy();
    });

    QUnit.test(
      "a binding on an object of a row that moved follows its own path",
      async (assert) => {
        for (const model of [
          new JSONModel({ rows: [{ st: { s: "None" } }, { st: { s: "None" } }] }),
          new SignalModel<Record<string, unknown>>({
            rows: [{ st: { s: "None" } }, { st: { s: "None" } }],
          }),
        ]) {
          const seen: string[] = [];
          const binding = model.bindProperty("/rows/0/st");
          binding.initialize();
          binding.attachChange(() => seen.push((binding.getValue() as { s: string }).s));
          const rows = model.getProperty("/rows") as unknown[];
          model.setProperty("/rows", [rows[1], rows[0]]);
          await Promise.resolve();
          model.setProperty("/rows/1/st/s", "Error");
          await Promise.resolve();
          // JSONModel's binding, which still holds the row that moved away, fires here
          model.setProperty("/rows/0/st", { s: "Error" });
          await Promise.resolve();
          assert.strictEqual(seen.at(-1), "Error", "its own row");
          // And the write of a control is compared with its own row
          model.setProperty("/rows", [rows[0], rows[1]]);
          await Promise.resolve();
          model.setProperty("/rows/1/st/s", "Warning");
          await Promise.resolve();
          binding.setValue({ s: "Warning" });
          assert.strictEqual(
            model.getProperty("/rows/0/st/s"),
            "Warning",
            "a write of the binding",
          );
          model.destroy();
        }
      },
    );

    QUnit.test("a list on the rows of a row that moved follows its own path", async (assert) => {
      for (const model of [
        new JSONModel({
          rows: [{ kids: [{ n: "a" }, { n: "c" }] }, { kids: [{ n: "a" }, { n: "c" }] }],
        }),
        new SignalModel<Record<string, unknown>>({
          rows: [{ kids: [{ n: "a" }, { n: "c" }] }, { kids: [{ n: "a" }, { n: "c" }] }],
        }),
      ]) {
        const list = model.bindList("/rows/0/kids", undefined, new Sorter("n"));
        let events = 0;
        list.attachChange(() => events++);
        list.getContexts(0, 10);
        const rows = model.getProperty("/rows") as unknown[];
        model.setProperty("/rows", [rows[1], rows[0]]);
        model.setProperty("/rows/1/kids/0/n", "z");
        await Promise.resolve();
        events = 0;
        model.setProperty("/rows/0/kids", [{ n: "z" }, { n: "c" }]);
        await Promise.resolve();
        assert.strictEqual(events, 1, "told");
        assert.deepEqual(
          list.getContexts(0, 10).map((context) => context.getProperty("n") as string),
          ["c", "z"],
        );
        model.destroy();
      }
    });

    QUnit.test(
      "a list holds the model's rows again after equal copies and an undo",
      async (assert) => {
        for (const model of [
          new JSONModel({ rows: [{ n: "a" }, { n: "b" }, { n: "c" }] }),
          new SignalModel<Record<string, unknown>>({ rows: [{ n: "a" }, { n: "b" }, { n: "c" }] }),
        ]) {
          const list = model.bindList("/rows", undefined, new Sorter("n"));
          let events = 0;
          list.attachChange(() => events++);
          list.getContexts(0, 10);
          const rows = (model.getProperty("/rows") as unknown[]).slice();
          model.setProperty("/rows", structuredClone(rows));
          await Promise.resolve();
          model.setProperty("/rows", rows.slice());
          await Promise.resolve();
          model.setProperty("/rows/0/n", "z");
          await Promise.resolve();
          assert.strictEqual(events, 0, "its rows are the model's: no change it can see");
          model.destroy();
        }
      },
    );
  },
);
