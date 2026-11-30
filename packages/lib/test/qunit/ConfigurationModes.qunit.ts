import SignalModel from "ui5/model/signal/SignalModel";
import JSONModel from "sap/ui/model/json/JSONModel";
import Input from "sap/m/Input";
import MultiComboBox from "sap/m/MultiComboBox";
import Item from "sap/ui/core/Item";

QUnit.module("Configuration Modes", () => {
  // =========================================================================
  // Default mode: JSONModel parity
  // =========================================================================

  QUnit.test("default: returns false for nonexistent parent path (JSONModel parity)", (assert) => {
    const model = new SignalModel({});
    const result = model.setProperty("/a/b/c", "deep");
    assert.notOk(result, "returns false for nonexistent parent");
    assert.strictEqual(model.getProperty("/a/b/c"), undefined, "path not created");
    model.destroy();
  });

  QUnit.test("default: allows setting new leaf on existing parent (JSONModel parity)", (assert) => {
    const model = new SignalModel({ customer: { name: "Alice" } });
    const result = model.setProperty("/customer/email", "alice@example.com");
    assert.ok(result, "returns true for new leaf on existing parent");
    assert.strictEqual(
      model.getProperty("/customer/email"),
      "alice@example.com",
      "property created",
    );
    model.destroy();
  });

  // =========================================================================
  // autoCreatePaths: true -- extended mode
  // =========================================================================

  QUnit.test("autoCreatePaths: creates intermediate objects for deep paths", (assert) => {
    const model = new SignalModel({}, { autoCreatePaths: true });
    const result = model.setProperty("/a/b/c", "deep");
    assert.ok(result, "returns true");
    assert.strictEqual(model.getProperty("/a/b/c"), "deep", "path auto-created");
    model.destroy();
  });

  QUnit.test("autoCreatePaths: existing paths still work normally", (assert) => {
    const model = new SignalModel({ name: "Alice" }, { autoCreatePaths: true });
    const result = model.setProperty("/name", "Bob");
    assert.ok(result, "returns true");
    assert.strictEqual(model.getProperty("/name"), "Bob", "value updated");
    model.destroy();
  });

  for (const existing of ["Al", "", 0, false]) {
    QUnit.test(`autoCreatePaths: does not replace ${JSON.stringify(existing)}`, (assert) => {
      const model = new SignalModel<Record<string, unknown>>(
        { name: existing },
        { autoCreatePaths: true },
      );
      if (existing) {
        // a truthy primitive is written to, which throws: as in JSONModel
        assert.throws(() => model.setProperty("/name/first", "x"), TypeError, "direct parent");
      } else {
        assert.notOk(model.setProperty("/name/first", "x"), "direct parent: returns false");
      }
      assert.notOk(model.setProperty("/name/a/b", "x"), "further up: returns false");
      assert.strictEqual(model.getProperty("/name"), existing, "value kept");
      model.destroy();
    });
  }

  QUnit.test("autoCreatePaths: does not replace primitive root data", (assert) => {
    const model = new SignalModel<Record<string, unknown>>({}, { autoCreatePaths: true });
    model.setData(0 as never);
    assert.notOk(model.setProperty("/a/b", 1), "returns false");
    assert.strictEqual(model.getData() as unknown, 0, "root data kept");
    model.destroy();
  });

  QUnit.test("autoCreatePaths: creates below null, in root data and below a function", (assert) => {
    const fn = (): number => 1;
    const model = new SignalModel<Record<string, unknown>>(
      { nothing: null, fn },
      { autoCreatePaths: true },
    );
    assert.ok(model.setProperty("/nothing/a/b", 1), "below null: returns true");
    assert.strictEqual(model.getProperty("/nothing/a/b"), 1, "below null: created");
    assert.ok(model.setProperty("/fn/a/b", 2), "below a function: returns true");
    assert.strictEqual(model.getProperty("/fn"), fn, "function kept");
    assert.strictEqual(model.getProperty("/fn/a/b"), 2, "below a function: created");

    const empty = new SignalModel<Record<string, unknown>>({}, { autoCreatePaths: true });
    empty.setData(null as never);
    assert.ok(empty.setProperty("/a/b", 3), "null root data: returns true");
    assert.deepEqual(empty.getData(), { a: { b: 3 } }, "null root data: created");
    model.destroy();
    empty.destroy();
  });

  QUnit.test("autoCreatePaths: bindings below a created object are refreshed", (assert) => {
    const done = assert.async();
    const model = new SignalModel<Record<string, unknown>>(
      { nothing: null },
      { autoCreatePaths: true },
    );
    model.setProperty("/rows", []);
    const length = model.bindProperty("/rows/length");
    length.attachChange(() => {});
    const sibling = model.bindProperty("/nothing/other");
    const rootModel = new SignalModel<Record<string, unknown>>({}, { autoCreatePaths: true });
    rootModel.setData(null as never);
    const belowRoot = rootModel.bindProperty("/other");
    assert.strictEqual(sibling.getValue(), null, "reads the null above it");
    assert.strictEqual(belowRoot.getValue(), null, "reads the null root data");
    sibling.attachChange(() => {});
    belowRoot.attachChange(() => {});

    model.setProperty("/nothing/a/b", 1);
    model.setProperty("/rows/0/name", "x");
    rootModel.setProperty("/a/b", 1);

    setTimeout(() => {
      assert.strictEqual(sibling.getValue(), undefined, "now a missing property");
      assert.strictEqual(length.getValue(), 1, "length of an array that got a new element");
      assert.strictEqual(belowRoot.getValue(), undefined, "now a missing property of the root");
      model.destroy();
      rootModel.destroy();
      done();
    }, 50);
  });

  // =========================================================================
  // strictLeafCheck: true -- reject nonexistent leaf properties
  // =========================================================================

  QUnit.test("strictLeafCheck: returns false for nonexistent leaf on existing parent", (assert) => {
    const model = new SignalModel({ customer: { name: "Alice" } }, { strictLeafCheck: true });
    const result = model.setProperty("/customer/email", "alice@example.com");
    assert.notOk(result, "returns false for missing leaf");
    assert.strictEqual(model.getProperty("/customer/email"), undefined, "property not created");
    model.destroy();
  });

  QUnit.test("strictLeafCheck: allows setting existing leaf properties", (assert) => {
    const model = new SignalModel({ customer: { name: "Alice" } }, { strictLeafCheck: true });
    const result = model.setProperty("/customer/name", "Bob");
    assert.ok(result, "returns true");
    assert.strictEqual(model.getProperty("/customer/name"), "Bob", "value updated");
    model.destroy();
  });

  QUnit.test(
    "strictLeafCheck: returns false for nonexistent parent (default behavior)",
    (assert) => {
      const model = new SignalModel({}, { strictLeafCheck: true });
      const result = model.setProperty("/a/b/c", "deep");
      assert.notOk(result, "returns false for nonexistent parent");
      model.destroy();
    },
  );

  // =========================================================================
  // Both options combined
  // =========================================================================

  QUnit.test(
    "autoCreatePaths + strictLeafCheck: creates parents, rejects unknown leaves",
    (assert) => {
      const model = new SignalModel(
        { existing: { known: "a" } },
        { autoCreatePaths: true, strictLeafCheck: true },
      );

      // autoCreatePaths creates intermediates, but strictLeafCheck still
      // rejects the final leaf if the property doesn't exist on the parent
      const result1 = model.setProperty("/new/path", "value");
      assert.notOk(result1, "leaf rejected by strictLeafCheck");
      assert.deepEqual(model.getProperty("/new"), {}, "parent created without the leaf");

      // Existing leaf on existing parent: allowed
      const result2 = model.setProperty("/existing/known", "updated");
      assert.ok(result2, "existing leaf accepted");

      // New leaf on existing parent: rejected
      const result3 = model.setProperty("/existing/newProp", "value");
      assert.notOk(result3, "new leaf on existing parent rejected");

      model.destroy();
    },
  );

  QUnit.test(
    "both options: a created parent reaches its binding though the leaf is rejected",
    (assert) => {
      const done = assert.async();
      const model = new SignalModel<Record<string, unknown>>(
        {},
        { autoCreatePaths: true, strictLeafCheck: true },
      );
      const parent = model.bindProperty("/new");
      const root = model.bindProperty("/");
      let rootChanges = 0;
      parent.attachChange(() => {});
      root.attachChange(() => rootChanges++);

      assert.notOk(model.setProperty("/new/leaf", "value"), "leaf rejected");

      setTimeout(() => {
        assert.deepEqual(parent.getValue(), {}, "binding shows the created parent");
        assert.strictEqual(rootChanges, 1, "binding above it fired");
        model.destroy();
        done();
      }, 50);
    },
  );

  QUnit.test("syncUpdates: a control setter right after a model write", (assert) => {
    const ends = [
      new JSONModel({ name: "Bob" }),
      new SignalModel({ name: "Bob" }, { syncUpdates: true }),
      new SignalModel({ name: "Bob" }),
    ].map((model) => {
      const input = new Input({ value: "{/name}" });
      input.setModel(model);
      model.setProperty("/name", "Server");
      // What the input showed before: no change for it unless it was updated
      input.setValue("Bob");
      const end = model.getProperty("/name") as string;
      input.destroy();
      model.destroy();
      return end;
    });
    assert.deepEqual(ends, ["Bob", "Bob", "Server"], "JSONModel, syncUpdates, default");
  });

  QUnit.test("syncUpdates: every write updates the bindings before it returns", (assert) => {
    const model = new SignalModel<Record<string, unknown>>(
      { a: 1, b: 0, o: { x: 1 }, rows: [1] },
      { syncUpdates: true },
    );
    const binding = model.bindProperty("/a");
    const other = model.bindProperty("/b");
    const list = model.bindList("/rows");
    const seen: unknown[] = [];
    binding.attachChange(() => {
      seen.push(binding.getValue());
      // A write in a handler is delivered with the write that called it
      model.setProperty("/b", binding.getValue());
    });
    binding.initialize();
    other.attachChange(() => {});
    other.initialize();
    list.attachChange(() => {});
    list.initialize();
    seen.length = 0;

    model.setProperty("/a", 2);
    model.setProperty("/a", 3);
    assert.deepEqual(seen, [2, 3], "an event per write");
    assert.strictEqual(other.getValue(), 3, "what the handler wrote");

    model.setData({ a: 4, b: 0, o: { x: 1 }, rows: [1, 2] });
    assert.deepEqual([binding.getValue(), list.getLength()], [4, 2], "setData");
    model.setData({ a: 5 }, true);
    model.mergeProperty("/rows", [1, 2, 3]);
    assert.deepEqual([binding.getValue(), list.getLength()], [5, 3], "merges");

    model.createComputed("/c", ["/a"], (a) => a + 1);
    const computed = model.bindProperty("/c");
    computed.attachChange(() => {});
    computed.initialize();
    model.removeComputed("/c");
    model.createComputed("/c", ["/a"], (a) => a * 2);
    assert.strictEqual(computed.getValue(), 10, "a computed that is defined anew");
    model.setProperty("/a", 6);
    assert.strictEqual(computed.getValue(), 12, "a computed");
    model.removeComputed("/c");
    assert.strictEqual(computed.getValue(), undefined, "a removed computed");

    // An asynchronous write is told in its timer, as in JSONModel: run the timer by hand
    const original = window.setTimeout;
    let timer = (): void => {};
    window.setTimeout = ((callback: () => void) => {
      timer = callback;
      return 0;
    }) as typeof window.setTimeout;
    try {
      model.setProperty("/a", 7, undefined, true);
    } finally {
      window.setTimeout = original;
    }
    assert.strictEqual(binding.getValue(), 6, "not yet");
    timer();
    assert.strictEqual(binding.getValue(), 7, "in the timer");
    model.destroy();
  });

  QUnit.test(
    "syncUpdates: a write in a change handler is delivered before it returns",
    (assert) => {
      const run = (model: JSONModel | SignalModel<Record<string, unknown>>): string => {
        const first = model.bindProperty("/a");
        const second = model.bindProperty("/b");
        const third = model.bindProperty("/c");
        const seen: unknown[] = [];
        first.attachChange(() => {
          model.setProperty("/b", (first.getValue() as number) * 10);
          seen.push(`b ${second.getValue()}`, `c ${third.getValue()}`);
        });
        second.attachChange(() => model.setProperty("/c", (second.getValue() as number) + 1));
        third.attachChange(() => {});
        for (const binding of [first, second, third]) binding.initialize();
        seen.length = 0;
        model.setProperty("/a", 2);
        seen.push(`after ${third.getValue()}`);
        model.destroy();
        return seen.join();
      };
      const expected = "b 20,c 21,after 21";
      assert.strictEqual(run(new JSONModel({ a: 1, b: 1, c: 1 })), expected, "JSONModel");
      assert.strictEqual(
        run(new SignalModel({ a: 1, b: 1, c: 1 }, { syncUpdates: true })),
        expected,
        "syncUpdates",
      );
    },
  );

  QUnit.test(
    "syncUpdates: a long chain of handlers, and a default model that writes",
    async (assert) => {
      const data: Record<string, number> = {};
      for (let i = 0; i <= 150; i++) data[`a${i}`] = 0;
      const model = new SignalModel<Record<string, unknown>>(data, { syncUpdates: true });
      for (let i = 0; i < 150; i++) {
        const binding = model.bindProperty(`/a${i}`);
        binding.attachChange(() => model.setProperty(`/a${i + 1}`, binding.getValue()));
        binding.initialize();
      }
      model.setProperty("/a0", 7);
      assert.strictEqual(model.getProperty("/a90"), 7, "the chain in the write");
      await Promise.resolve();
      await Promise.resolve();
      assert.strictEqual(model.getProperty("/a150"), 7, "and beyond 100 steps in microtasks");

      // From a handler that the microtask of a default model runs
      const other = new SignalModel({ x: 1 });
      const source = other.bindProperty("/x");
      const target = model.bindProperty("/a0");
      target.attachChange(() => {});
      target.initialize();
      let shown: unknown;
      source.attachChange(() => {
        model.setProperty("/a0", 20);
        shown = target.getValue();
      });
      source.initialize();
      other.setProperty("/x", 2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.strictEqual(shown, 20, "delivered inside the write");

      // A write that fails after autoCreatePaths has created objects
      const strict = new SignalModel<Record<string, unknown>>(
        { a: null },
        { syncUpdates: true, autoCreatePaths: true, strictLeafCheck: true },
      );
      const object = strict.bindProperty("/a");
      object.attachChange(() => {});
      object.initialize();
      assert.strictEqual(strict.setProperty("/a/b/c", 1), false);
      assert.deepEqual(object.getValue(), { b: {} }, "the created objects are shown");
      for (const each of [model, other, strict]) each.destroy();
    },
  );

  QUnit.test(
    "syncUpdates: a check inside a nested delivery takes the update of the outer one",
    async (assert) => {
      const outer = new SignalModel<Record<string, unknown>>({ p: { v: 1 }, q: { v: 1 } });
      const inner = new SignalModel({ t: 0 }, { syncUpdates: true });
      const objects = [outer.bindProperty("/p"), outer.bindProperty("/q")];
      const target = inner.bindProperty("/t");
      let events = 0;
      let writes = 0;
      // Delivered by the microtask of the outer model; each writes to the model that
      // delivers at once
      for (const object of objects) {
        object.attachChange(() => {
          events++;
          inner.setProperty("/t", ++writes);
        });
        object.initialize();
      }
      // Checks both: the one whose update still waits in the batch of the microtask too
      target.attachChange(() => objects.forEach((object) => object.checkUpdate()));
      target.initialize();
      events = 0;
      outer.setProperty("/p", { v: 2 });
      outer.setProperty("/q", { v: 2 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.strictEqual(events, 2, "one event for each object, none again from the batch");
      outer.destroy();
      inner.destroy();
    },
  );

  QUnit.test(
    "syncUpdates: a write in a handler also updates what waits from the outer write",
    async (assert) => {
      const run = (model: JSONModel | SignalModel<Record<string, unknown>>): unknown => {
        const first = model.bindProperty("/a");
        const second = model.bindProperty("/b");
        let shown: unknown;
        first.attachChange(() => {
          model.setProperty("/y", 1);
          shown = second.getValue();
        });
        second.attachChange(() => {});
        first.initialize();
        second.initialize();
        model.setData({ a: 2, b: 2, y: 0 });
        model.destroy();
        return shown;
      };
      assert.strictEqual(run(new JSONModel({ a: 1, b: 1, y: 0 })), 2, "JSONModel");
      assert.strictEqual(run(new SignalModel({ a: 1, b: 1, y: 0 }, { syncUpdates: true })), 2);

      // A chain of handlers deeper than the stack holds goes on in microtasks
      const model = new SignalModel<Record<string, unknown>>({ n: 0 }, { syncUpdates: true });
      const binding = model.bindProperty("/n");
      binding.attachChange(() => {
        const n = binding.getValue() as number;
        if (n < 800) model.setProperty("/n", n + 1);
      });
      binding.initialize();
      model.setProperty("/n", 1);
      assert.deepEqual(
        [model.getProperty("/n"), binding.getValue()],
        [800, 800],
        "all of it inside the write",
      );
      model.destroy();
    },
  );

  QUnit.test("syncUpdates: many bindings whose handlers write, in one write", (assert) => {
    // More than the stack holds when every handler's write is nested in the one before
    const count = 20000;
    const data = (value: number): Record<string, number> => {
      const all: Record<string, number> = { y: 0 };
      for (let i = 0; i < count; i++) all[`p${i}`] = value;
      return all;
    };
    const model = new SignalModel<Record<string, unknown>>(data(0), { syncUpdates: true });
    let events = 0;
    for (let i = 0; i < count; i++) {
      const binding = model.bindProperty(`/p${i}`);
      binding.attachChange(() => {
        events++;
        model.setProperty("/y", (model.getProperty("/y") as number) + 1);
      });
      binding.initialize();
    }
    events = 0;
    model.setData(data(1));
    assert.deepEqual([events, model.getProperty("/y")], [count, count], "all inside the write");
    model.destroy();
  });

  QUnit.test(
    "bindings are told in JSONModel's order: a MultiComboBox keeps loaded keys",
    async (assert) => {
      const data = (): Record<string, unknown> => ({
        form: { k1: ["b", "c"], keys: ["b", "c"] },
        opts: [
          { k: "a", t: "A" },
          { k: "b", t: "B" },
          { k: "c", t: "C" },
        ],
      });
      const ends: unknown[] = [];
      for (const model of [
        new JSONModel(data()),
        new SignalModel(data()),
        new SignalModel(data(), { syncUpdates: true }),
      ]) {
        // The second box hears of the items path through the binding of the first
        const boxes = ["/form/k1", "/form/keys"].map((path) => {
          const box = new MultiComboBox({
            selectedKeys: `{${path}}`,
            items: { path: "/opts", template: new Item({ key: "{k}", text: "{t}" }) },
          });
          box.setModel(model);
          return box;
        });
        // One selected key leaves the list with the load
        model.setData({
          form: { keys: ["a"], k1: ["a"] },
          opts: [
            { k: "a", t: "A" },
            { k: "b", t: "B" },
          ],
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        ends.push(model.getProperty("/form/keys"));
        for (const box of boxes) box.destroy();
        model.destroy();
      }
      assert.deepEqual(ends, [["a"], ["a"], ["a"]], "JSONModel, default, syncUpdates");
    },
  );

  QUnit.test(
    "bindings of one delivery are told in the order of their first handler",
    async (assert) => {
      const model = new SignalModel<Record<string, unknown>>({ a: 1, b: 1, c: 1 });
      const heard: string[] = [];
      // Registered against the order of the paths and of the writes
      for (const name of ["c", "a", "b"]) {
        const binding = model.bindProperty(`/${name}`);
        binding.attachChange(() => heard.push(name));
        binding.initialize();
      }
      heard.length = 0;
      model.setProperty("/b", 2);
      model.setProperty("/a", 2);
      model.setProperty("/c", 2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(heard, ["c", "a", "b"]);
      model.destroy();
    },
  );

  QUnit.test(
    "the write of a change handler is told before the bindings after it",
    async (assert) => {
      const seen: unknown[] = [];
      for (const model of [
        new JSONModel({ cat: "a", key: "old", opts: 1 }),
        new SignalModel({ cat: "a", key: "old", opts: 1 }),
        new SignalModel({ cat: "a", key: "old", opts: 1 }, { syncUpdates: true }),
      ]) {
        const key = model.bindProperty("/key");
        let shown: unknown;
        key.attachChange(() => (shown = key.getValue()));
        key.initialize();
        const cat = model.bindProperty("/cat");
        let armed = false;
        cat.attachChange(() => {
          if (armed) model.setProperty("/key", "new");
        });
        cat.initialize();
        const opts = model.bindProperty("/opts");
        opts.attachChange(() => {
          if (armed) seen.push(shown);
        });
        opts.initialize();
        armed = true;
        model.setData({ cat: "b", opts: 2 }, true);
        await new Promise((resolve) => setTimeout(resolve, 20));
        model.destroy();
      }
      assert.deepEqual(seen, ["new", "new", "new"], "JSONModel, default, syncUpdates");
    },
  );

  QUnit.test("syncUpdates: a long chain started by a handler of another model", async (assert) => {
    const count = 450;
    const data: Record<string, number> = {};
    for (let i = 0; i <= count; i++) data[`p${i}`] = 0;
    const chain = new SignalModel<Record<string, unknown>>(data, { syncUpdates: true });
    for (let i = 0; i < count; i++) {
      const binding = chain.bindProperty(`/p${i}`);
      binding.attachChange(() => chain.setProperty(`/p${i + 1}`, 1));
      binding.initialize();
    }
    const other = new SignalModel<Record<string, unknown>>({ go: 0 });
    const starter = other.bindProperty("/go");
    let after: unknown;
    starter.attachChange(() => {
      chain.setProperty("/p0", 1);
      after = chain.getProperty(`/p${count}`);
    });
    starter.initialize();
    other.setProperty("/go", 1);
    await Promise.resolve();
    assert.strictEqual(after, 1, "all of it inside the write of the handler");
    chain.destroy();
    other.destroy();
  });

  QUnit.test(
    "a handler's write to another model is told before the bindings that wait",
    async (assert) => {
      const seen: unknown[] = [];
      for (const [data, view] of [
        [new JSONModel({ rows: 1, opts: 1 }), new JSONModel({ key: "old" })],
        [new SignalModel({ rows: 1, opts: 1 }), new SignalModel({ key: "old" })],
        [
          new SignalModel({ rows: 1, opts: 1 }, { syncUpdates: true }),
          new SignalModel({ key: "old" }, { syncUpdates: true }),
        ],
      ]) {
        // The binding of the other model is the last to get its handler
        const rows = data.bindProperty("/rows");
        rows.attachChange(() => view.setProperty("/key", "new"));
        rows.initialize();
        const opts = data.bindProperty("/opts");
        let armed = false;
        opts.attachChange(() => {
          if (armed) seen.push(shown);
        });
        opts.initialize();
        const key = view.bindProperty("/key");
        let shown: unknown;
        key.attachChange(() => (shown = key.getValue()));
        key.initialize();
        view.setProperty("/key", "old");
        armed = true;
        (data as JSONModel).setData({ rows: 2, opts: 2 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        data.destroy();
        view.destroy();
      }
      assert.deepEqual(seen, ["new", "new", "new"], "JSONModel, default, syncUpdates");
    },
  );

  QUnit.test(
    "a control's write during the round is told to the bindings after it",
    async (assert) => {
      const seen: unknown[] = [];
      for (const model of [
        new JSONModel({ a: 1, x: "old", d: 1 }),
        new SignalModel({ a: 1, x: "old", d: 1 }),
        new SignalModel({ a: 1, x: "old", d: 1 }, { syncUpdates: true }),
      ]) {
        let armed = false;
        const a = model.bindProperty("/a");
        a.attachChange(() => {
          // As a control writes: asynchronously
          if (armed) model.setProperty("/x", "written", undefined, true);
        });
        a.initialize();
        const x = model.bindProperty("/x");
        let shown: unknown;
        x.attachChange(() => (shown = x.getValue()));
        x.initialize();
        const d = model.bindProperty("/d");
        d.attachChange(() => {
          if (armed) seen.push(shown);
        });
        d.initialize();
        armed = true;
        model.setData({ a: 2, d: 2 }, true);
        await new Promise((resolve) => setTimeout(resolve, 20));
        model.destroy();
      }
      assert.deepEqual(seen, ["written", "written", "written"], "JSONModel, default, syncUpdates");
    },
  );

  QUnit.test(
    "a handler that writes: told after it by default, inside the write with syncUpdates",
    async (assert) => {
      const ends: unknown[] = [];
      for (const model of [
        new JSONModel({ region: "", town: "", step: 0 }),
        new SignalModel({ region: "", town: "", step: 0 }),
        new SignalModel({ region: "", town: "", step: 0 }, { syncUpdates: true }),
      ]) {
        let armed = false;
        const region = model.bindProperty("/region");
        region.attachChange(() => {
          if (!armed) return;
          model.setProperty("/town", "paris");
          // In JSONModel after the handler of the town, as the write above has told it
          model.setProperty("/step", 2);
        });
        region.initialize();
        const town = model.bindProperty("/town");
        town.attachChange(() => {
          if (armed) model.setProperty("/step", 3);
        });
        town.initialize();
        armed = true;
        model.setProperty("/region", "idf");
        await new Promise((resolve) => setTimeout(resolve, 20));
        ends.push(model.getProperty("/step"));
        model.destroy();
      }
      assert.deepEqual(ends, [2, 3, 2], "JSONModel, default (documented), syncUpdates");
    },
  );

  QUnit.test(
    "syncUpdates: a handler's write tells its own model, not what waits in others",
    (assert) => {
      const ends: unknown[] = [];
      for (const Model of [JSONModel, SignalModel]) {
        const options = Model === SignalModel ? { syncUpdates: true } : undefined;
        const data = new (Model as typeof SignalModel)({ rows: 0, sel: 0, total: 5 }, options);
        const view = new (Model as typeof SignalModel)({ busy: false }, options);
        let armed = false;
        const rows = data.bindProperty("/rows");
        rows.attachChange(() => {
          if (!armed) return;
          // The binding of the selection waits: it is not told by a write to the other model
          view.setProperty("/busy", true);
          data.setProperty("/total", 0);
        });
        rows.initialize();
        const sel = data.bindProperty("/sel");
        sel.attachChange(() => {
          if (armed) data.setProperty("/total", (data.getProperty("/total") as number) + 1);
        });
        sel.initialize();
        armed = true;
        data.setData({ rows: 1, sel: 1, total: 5 });
        ends.push(data.getProperty("/total"));
        data.destroy();
        view.destroy();
      }
      assert.deepEqual(ends, [1, 1], "JSONModel, syncUpdates");
    },
  );

  QUnit.test("handlers that never stop writing are stopped", async (assert) => {
    const model = new SignalModel<Record<string, unknown>>({ n: 0 });
    const binding = model.bindProperty("/n");
    binding.attachChange(() => model.setProperty("/n", (model.getProperty("/n") as number) + 1));
    binding.initialize();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stopped = model.getProperty("/n") as number;
    assert.ok(stopped >= 10_000 && stopped < 20_000, "when the chain is 10,000 long");
    await new Promise((resolve) => setTimeout(resolve, 20));
    model.setProperty("/n", -5);
    await Promise.resolve();
    assert.ok((model.getProperty("/n") as number) > -5, "the binding is told of the next write");
    model.destroy();
  });

  QUnit.test(
    "a handler that writes a lot is not taken for one that never stops",
    async (assert) => {
      for (const syncUpdates of [false, true]) {
        const model = new SignalModel<Record<string, unknown>>(
          { go: 0, count: 0 },
          { syncUpdates },
        );
        const count = model.bindProperty("/count");
        let told = 0;
        count.attachChange(() => told++);
        count.initialize();
        const go = model.bindProperty("/go");
        go.attachChange(() => {
          const base = (go.getValue() as number) * 1_000_000;
          for (let i = 1; i <= 100_001; i++) model.setProperty("/count", base + i);
        });
        go.initialize();
        await new Promise((resolve) => setTimeout(resolve, 0));
        told = 0;
        model.setProperty("/go", 1);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.strictEqual(
          count.getValue(),
          1_100_001,
          `syncUpdates ${syncUpdates}: the last value`,
        );
        assert.strictEqual(told, syncUpdates ? 100_001 : 1, "told per write only with syncUpdates");
        model.destroy();
      }
    },
  );

  QUnit.test(
    "syncUpdates: a write tells what waits in its own model, whatever it queues",
    (assert) => {
      const ends: unknown[] = [];
      for (const Model of [JSONModel, SignalModel]) {
        const options = Model === SignalModel ? { syncUpdates: true } : undefined;
        const a = new (Model as typeof SignalModel)({ x: 0, y: 0, z: "", u: 0 }, options);
        const b = new (Model as typeof SignalModel)({ p: 0, seen: "" }, options);
        let armed = false;
        const x = a.bindProperty("/x");
        x.attachChange(() => {
          if (armed) b.setProperty("/p", x.getValue());
        });
        x.initialize();
        const y = a.bindProperty("/y");
        y.attachChange(() => {
          if (armed) a.setProperty("/z", "told");
        });
        y.initialize();
        const p = b.bindProperty("/p");
        p.attachChange(() => {
          if (!armed) return;
          // Nothing is bound to /u: the write still tells the binding of /y, which waits
          a.setProperty("/u", 1);
          b.setProperty("/seen", a.getProperty("/z"));
        });
        p.initialize();
        armed = true;
        a.setData({ x: 1, y: 1 }, true);
        ends.push(b.getProperty("/seen"));
        a.destroy();
        b.destroy();
      }
      assert.deepEqual(ends, ["told", "told"], "JSONModel, syncUpdates");
    },
  );

  QUnit.test("a long chain of asynchronous writes comes to its end", async (assert) => {
    for (const syncUpdates of [false, true]) {
      const model = new SignalModel<Record<string, unknown>>({ n: 0 }, { syncUpdates });
      const binding = model.bindProperty("/n");
      binding.attachChange(() => {
        const n = binding.getValue() as number;
        // As a control writes: asynchronously
        if (n > 0 && n < 15_000) model.setProperty("/n", n + 1, undefined, true);
      });
      binding.initialize();
      model.setProperty("/n", 1);
      for (let i = 0; i < 400 && model.getProperty("/n") !== 15_000; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(
        [model.getProperty("/n"), binding.getValue()],
        [15_000, 15_000],
        `syncUpdates ${syncUpdates}`,
      );
      model.destroy();
    }
  });

  QUnit.test(
    "syncUpdates: 1,500 controls that each write the next one, inside the write",
    (assert) => {
      const rows = Array.from({ length: 1500 }, () => ({ v: "" }));
      const model = new SignalModel({ rows }, { syncUpdates: true });
      const writers = rows.map((_row, i) => model.bindProperty(`/rows/${i}/v`));
      writers.forEach((writer, i) => {
        writer.initialize();
        const listener = model.bindProperty(`/rows/${i}/v`);
        listener.attachChange(() => writers[i + 1]?.setValue(listener.getValue()));
        listener.initialize();
      });
      model.setProperty("/rows/0/v", "t1");
      assert.strictEqual(model.getProperty("/rows/1499/v"), "t1");
      model.destroy();
    },
  );

  QUnit.test("syncUpdates: a new model with data does not tell what waits in others", (assert) => {
    const other = new SignalModel({ a: 1 });
    const binding = other.bindProperty("/a");
    let told = 0;
    binding.attachChange(() => told++);
    binding.initialize();
    told = 0;
    other.setProperty("/a", 2);
    new SignalModel({ b: 1 }, { syncUpdates: true }).destroy();
    assert.strictEqual(told, 0);
    other.destroy();
  });
});
