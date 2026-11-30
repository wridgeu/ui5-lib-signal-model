import SignalModel from "ui5/model/signal/SignalModel";
import JSONModel from "sap/ui/model/json/JSONModel";
import ComboBox from "sap/m/ComboBox";
import type DatePicker from "sap/m/DatePicker";
import Input from "sap/m/Input";
import List from "sap/m/List";
import RadioButton from "sap/m/RadioButton";
import RadioButtonGroup from "sap/m/RadioButtonGroup";
import StandardListItem from "sap/m/StandardListItem";
import StepInput from "sap/m/StepInput";
import Text from "sap/m/Text";
import VBox from "sap/m/VBox";
import Item from "sap/ui/core/Item";
import Messaging from "sap/ui/core/Messaging";
import XMLView from "sap/ui/core/mvc/XMLView";
import Sorter from "sap/ui/model/Sorter";
import Column from "sap/ui/table/Column";
import Table from "sap/ui/table/Table";
import TreeTable from "sap/ui/table/TreeTable";
import nextUIUpdate from "sap/ui/test/utils/nextUIUpdate";
import type DataState from "sap/ui/model/DataState";
import type Context from "sap/ui/model/Context";
import type SignalRegistry from "ui5/model/signal/SignalRegistry";

type Model = JSONModel | SignalModel<Record<string, unknown>>;

/** Runs `scenario` with each model and returns what it recorded: [JSONModel, SignalModel]. */
async function withBoth(
  data: () => Record<string, unknown>,
  scenario: (model: Model, record: (label: string, state: unknown) => void) => Promise<void>,
): Promise<string[][]> {
  const logs: string[][] = [];
  for (const model of [new JSONModel(data()), new SignalModel<Record<string, unknown>>(data())]) {
    const log: string[] = [];
    await scenario(model, (label, state) => log.push(`${label}: ${JSON.stringify(state)}`));
    model.destroy();
    logs.push(log);
  }
  return logs;
}

/** The table updates its rows in timers of its own. */
async function settled(): Promise<void> {
  await nextUIUpdate();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await nextUIUpdate();
}

/**
 * Controls the parity fuzz does not use, with the same steps on both models: what they
 * show after each step has to be the same.
 */
QUnit.module("Control Parity", () => {
  QUnit.test("sap.ui.table.TreeTable", async (assert) => {
    const [json, signal] = await withBoth(
      () => ({
        nodes: [
          { name: "a", nodes: [{ name: "a1" }, { name: "a2" }] },
          { name: "b", nodes: [{ name: "b1" }] },
        ],
      }),
      async (model, record) => {
        const table = new TreeTable({
          rows: { path: "/", parameters: { arrayNames: ["nodes"] } },
          columns: [new Column({ template: new Text({ text: "{name}" }) })],
        });
        table.setRowMode("Fixed");
        table.setModel(model);
        table.placeAt("qunit-fixture");
        const rows = (): unknown[] => [
          (table.getBinding("rows") as unknown as { getLength(): number }).getLength(),
          ...table
            .getRows()
            .filter((row) => row.getBindingContext())
            .map(
              (row) =>
                `${row.getBindingContext()!.getPath()}=${(row.getCells()[0] as Text).getText()}`,
            ),
        ];
        const step = async (label: string, action: () => void): Promise<void> => {
          action();
          await settled();
          record(label, rows());
        };

        await step("initial", () => {});
        await step("expand", () => table.expand(0));
        await step("write to a visible child", () =>
          model.setProperty("/nodes/0/nodes/1/name", "A2"),
        );
        await step("merge that adds a child", () =>
          model.setData({ nodes: [{ nodes: [{}, {}, { name: "a3" }] }] }, true),
        );
        await step("replace the children", () =>
          model.setProperty("/nodes/0/nodes", [{ name: "z" }]),
        );
        await step("expand the second node", () => table.expand(2));
        await step("change without the model, then refresh", () => {
          (model.getData() as { nodes: { name: string }[] }).nodes[1].name = "B";
          model.refresh();
        });
        await step("collapse", () => table.collapse(0));
        await step("replace all", () => model.setData({ nodes: [{ name: "only", nodes: [] }] }));
        table.destroy();
      },
    );
    assert.ok(json.length === 9 && json[1] !== json[0], "the steps change what the table shows");
    assert.deepEqual(signal, json, "same rows after every step");
  });

  QUnit.test("two views on one model, and the data state of an input", async (assert) => {
    const first = `<mvc:View xmlns="sap.m" xmlns:mvc="sap.ui.core.mvc">
      <Input id="name" value="{/name}"/>
      <Input id="count" value="{path: '/count', type: 'sap.ui.model.type.Integer'}"/>
      <List id="items" items="{/items}"><StandardListItem title="{label}"/></List>
    </mvc:View>`;
    const second = `<mvc:View xmlns="sap.m" xmlns:mvc="sap.ui.core.mvc">
      <Text id="name" text="{/name}"/>
      <Text id="sum" text="{= \${/count} + \${/items}.length }"/>
      <Text id="row" text="{label}"/>
    </mvc:View>`;
    const [json, signal] = await withBoth(
      () => ({ name: "n", count: 1, items: [{ label: "x" }, { label: "y" }] }),
      async (model, record) => {
        const views = [
          await XMLView.create({ definition: first }),
          await XMLView.create({ definition: second }),
        ];
        views.forEach((view) => view.setModel(model).placeAt("qunit-fixture"));
        views[1].byId("row")!.bindElement("/items/1");
        const count = views[0].byId("count") as Input;
        const state = (): unknown => {
          const dataState = (
            count.getBinding("value") as unknown as { getDataState(): DataState }
          ).getDataState();
          return {
            name: [
              (views[0].byId("name") as Input).getValue(),
              (views[1].byId("name") as Text).getText(),
            ],
            sum: (views[1].byId("sum") as Text).getText(),
            row: (views[1].byId("row") as Text).getText(),
            items: (views[0].byId("items") as List)
              .getItems()
              .map((item) => item.getBindingContext()!.getProperty("label") as unknown),
            count: [count.getValue(), model.getProperty("/count") as unknown],
            dataState: [
              dataState.getValue(),
              dataState.getOriginalValue(),
              dataState.getInvalidValue(),
              dataState.isDirty(),
              dataState.isControlDirty(),
              dataState.isLaundering(),
            ],
          };
        };
        const step = async (label: string, action: () => void): Promise<void> => {
          action();
          await settled();
          record(label, state());
        };

        await step("initial", () => {});
        await step("type into the first view", () =>
          (views[0].byId("name") as Input).setValue("typed"),
        );
        await step("type a number", () => count.setValue("5"));
        await step("type something that is no number", () => {
          count.setValue("abc");
        });
        await step("write the count through the model", () => model.setProperty("/count", 7));
        await step("add a row by merge", () =>
          model.setData({ items: [{}, {}, { label: "z" }] }, true),
        );
        await step("write to the row the second view shows", () =>
          model.setProperty("/items/1/label", "Y"),
        );
        await step("replace all", () => model.setData({ name: "new", count: 2, items: [] }));
        views.forEach((view) => view.destroy());
      },
    );
    assert.ok(json.length === 8 && json[1] !== json[0], "the steps change what the views show");
    assert.deepEqual(signal, json, "same state after every step");
  });

  QUnit.test(
    "the recipe for a formatter that can throw: catch in the formatter",
    async (assert) => {
      const format = (value: unknown): string => (value as number).toFixed(2);
      const safe = (value: unknown): string => {
        try {
          return format(value);
        } catch {
          return "n/a";
        }
      };
      const [json, signal] = await withBoth(
        () => ({ price: 1, other: "a" }),
        async (model, record) => {
          const price = new Text({ text: { path: "/price", formatter: safe } });
          const other = new Text({ text: "{/other}" });
          price.setModel(model);
          other.setModel(model);
          model.setProperty("/price", "no number");
          model.setProperty("/other", "b");
          await settled();
          record("after a value the formatter cannot handle", [price.getText(), other.getText()]);
          price.destroy();
          other.destroy();
        },
      );
      assert.deepEqual(signal, ['after a value the formatter cannot handle: ["n/a","b"]']);
      assert.deepEqual(signal, json, "the same in both models");

      // Without the recipe, the difference: no error out of setProperty, the other binding updates
      const model = new SignalModel({ price: 1, other: "a" });
      const price = new Text({ text: { path: "/price", formatter: format } });
      const other = new Text({ text: "{/other}" });
      price.setModel(model);
      other.setModel(model);
      model.setProperty("/price", "no number");
      model.setProperty("/other", "b");
      assert.deepEqual(
        [model.getProperty("/other"), other.getText()],
        ["b", "a"],
        "the data is written at once, the control follows",
      );
      await Promise.resolve();
      assert.strictEqual(
        other.getText(),
        "b",
        "one microtask later, also after an unsafe formatter",
      );
      for (const each of [price, other, model]) each.destroy();
    },
  );

  QUnit.test(
    "Messaging + CompositeBinding (Currency) + DatePicker + bindElement cleanup",
    async (assert) => {
      const def = `<mvc:View xmlns="sap.m" xmlns:mvc="sap.ui.core.mvc">
        <VBox id="form" binding="{/rows/0}">
          <Input id="qty" value="{path: 'qty', type: 'sap.ui.model.type.Integer', constraints: { minimum: 1 }}"/>
        </VBox>
        <Input id="money" value="{parts: [{path: '/amount'}, {path: '/currency'}], type: 'sap.ui.model.type.Currency'}"/>
        <DatePicker id="when" dateValue="{/when}"/>
      </mvc:View>`;
      const [json, signal] = await withBoth(
        () => ({
          rows: [{ qty: 2 }, { qty: 5 }],
          amount: 10,
          currency: "EUR",
          when: new Date(Date.UTC(2026, 0, 15)),
        }),
        async (model, record) => {
          Messaging.removeAllMessages();
          const view = await XMLView.create({ definition: def });
          Messaging.registerObject(view, true);
          view.setModel(model).placeAt("qunit-fixture");
          await settled();

          const form = view.byId("form") as VBox;
          const qty = view.byId("qty") as Input;
          const money = view.byId("money") as Input;
          const when = view.byId("when") as DatePicker;

          // Trigger validation error on Integer minimum: 1
          qty.setValue("0");
          await settled();
          record("validation error messages", Messaging.getMessageModel().getData().length);

          // Switch bindElement context -> stale control message should be cleared
          form.bindElement("/rows/1");
          await settled();
          record("after bindElement switch", [
            qty.getValue(),
            Messaging.getMessageModel().getData().length,
          ]);

          // Two-way Currency composite edit updates both /amount and /currency
          money.setValue("42.50 USD");
          await settled();
          record("after currency edit", [
            model.getProperty("/amount"),
            model.getProperty("/currency"),
          ]);

          // DatePicker round-trip and equal-time Date replacement
          const nextDate = new Date(Date.UTC(2026, 5, 1));
          when.setDateValue(nextDate);
          await settled();
          record("after DatePicker setDateValue", (model.getProperty("/when") as Date).getTime());

          Messaging.unregisterObject(view);
          Messaging.removeAllMessages();
          view.destroy();
        },
      );
      assert.deepEqual(signal, json, "Messaging, Currency, and DatePicker match JSONModel");
    },
  );

  QUnit.test("RadioButtonGroup, ComboBox, and StepInput parity", async (assert) => {
    const [json, signal] = await withBoth(
      () => ({
        choice: 1,
        selected: "b",
        items: [
          { key: "a", text: "Alpha" },
          { key: "b", text: "Beta" },
          { key: "c", text: "Gamma" },
        ],
        step: 5,
        min: 0,
        max: 10,
      }),
      async (model, record) => {
        const group = new RadioButtonGroup({
          selectedIndex: "{/choice}",
          buttons: [
            new RadioButton({ text: "One" }),
            new RadioButton({ text: "Two" }),
            new RadioButton({ text: "Three" }),
          ],
        });
        const combo = new ComboBox({
          selectedKey: "{/selected}",
          items: { path: "/items", template: new Item({ key: "{key}", text: "{text}" }) },
        });
        const step = new StepInput({ value: "{/step}", min: "{/min}", max: "{/max}" });
        for (const ctrl of [group, combo, step]) ctrl.setModel(model).placeAt("qunit-fixture");
        await settled();
        record("initial", [group.getSelectedIndex(), combo.getSelectedKey(), step.getValue()]);

        group.setSelectedIndex(2);
        combo.setSelectedKey("c");
        step.setValue(8);
        await settled();
        record("after user edits", [
          model.getProperty("/choice"),
          model.getProperty("/selected"),
          model.getProperty("/step"),
        ]);

        model.setProperty("/choice", 0);
        model.setProperty("/items", [
          { key: "a", text: "Alpha" },
          { key: "d", text: "Delta" },
        ]);
        model.setProperty("/selected", "d");
        model.setProperty("/max", 6);
        model.setProperty("/step", 6);
        await settled();
        record("after model updates", [
          group.getSelectedIndex(),
          combo.getSelectedKey(),
          combo.getItems().length,
          step.getValue(),
          step.getMax(),
        ]);

        for (const ctrl of [group, combo, step]) ctrl.destroy();
      },
    );
    assert.deepEqual(signal, json, "RadioButtonGroup, ComboBox, and StepInput match JSONModel");
  });

  QUnit.test(
    "ManagedObject lifecycle: factory aggregation, clone, setModel swap, and zero leaked subscriptions",
    async (assert) => {
      const model = new SignalModel<Record<string, unknown>>({
        title: "Hello",
        rows: [
          { kind: "input", text: "Editable" },
          { kind: "text", text: "Static" },
        ],
      });
      const box = new VBox();
      box.bindAggregation("items", {
        path: "/rows",
        factory: (id: string, context: Context) =>
          context.getProperty("kind") === "input"
            ? new Input(id, { value: "{text}" })
            : new Text(id, { text: "{text}" }),
      });
      const label = new Text();
      label.bindProperty("text", { path: "/title" });
      box.setModel(model).placeAt("qunit-fixture");
      label.setModel(model).placeAt("qunit-fixture");
      await settled();

      assert.strictEqual(box.getItems().length, 2, "factory created 2 heterogeneous controls");
      assert.ok(box.getItems()[0] instanceof Input, "first row is an Input");
      assert.ok(box.getItems()[1] instanceof Text, "second row is a Text");

      const cloned = label.clone();
      cloned.setModel(model).placeAt("qunit-fixture");
      model.setProperty("/title", "Updated");
      await settled();
      assert.strictEqual(label.getText(), "Updated");
      assert.strictEqual(cloned.getText(), "Updated", "cloned control follows model");

      // Swap model and destroy with an in-flight microtask update
      model.setProperty("/title", "InFlight");
      label.unbindProperty("text", true);
      cloned.setModel(null);
      box.unbindAggregation("items", true);
      box.destroy();
      label.destroy();
      cloned.destroy();
      await settled();

      const registry = (model as unknown as { _registry: SignalRegistry })._registry;
      assert.strictEqual(
        registry.subscribers.size,
        0,
        "no leaked signal subscriptions after unbind/destroy",
      );
      model.destroy();
    },
  );

  QUnit.test(
    "sap.ui.table.Table virtual scrolling + setSizeLimit + grouped sap.m.List re-grouping",
    async (assert) => {
      const makeRows = (): { id: number; group: string; label: string }[] =>
        Array.from({ length: 120 }, (_, i) => ({
          id: i,
          group: i % 2 === 0 ? "Even" : "Odd",
          label: `Row ${i}`,
        }));

      const [json, signal] = await withBoth(
        () => ({ rows: makeRows() }),
        async (model, record) => {
          const table = new Table({
            rows: "{/rows}",
            visibleRowCount: 5,
            columns: [new Column({ template: new Text({ text: "{label}" }) })],
          });
          table.setModel(model).placeAt("qunit-fixture");
          await settled();
          // Default ClientModel sizeLimit is 100
          const binding = table.getBinding("rows") as unknown as { getLength(): number };
          record("default sizeLimit", binding.getLength());

          model.setSizeLimit(150);
          model.refresh(true);
          await settled();
          record("after setSizeLimit(150)", binding.getLength());

          table.setFirstVisibleRow(110);
          await settled();
          record(
            "scrolled to 110",
            table.getRows().map((r) => (r.getCells()[0] as Text).getText()),
          );
          table.destroy();

          // Grouped sap.m.List re-grouping on property write
          model.setData({
            rows: [
              { id: 1, group: "A", label: "One" },
              { id: 2, group: "B", label: "Two" },
            ],
          });
          const list = new List({
            items: {
              path: "/rows",
              sorter: new Sorter("group", false, true),
              template: new StandardListItem({ title: "{label}" }),
            },
          });
          list.setModel(model).placeAt("qunit-fixture");
          await settled();
          record(
            "grouped initial",
            list.getItems().map((it) => it.getMetadata().getName()),
          );

          model.setProperty("/rows/1/group", "A");
          list.getBinding("items")?.refresh(true);
          await settled();
          record(
            "after regrouping to single group",
            list.getItems().map((it) => it.getMetadata().getName()),
          );
          list.destroy();
        },
      );
      assert.deepEqual(signal, json, "virtual scrolling, sizeLimit, and grouping match JSONModel");
    },
  );

  QUnit.test(
    "OneTime binding detaches subscription, nested bindElement, and named model in XMLView",
    async (assert) => {
      const def = `<mvc:View xmlns="sap.m" xmlns:mvc="sap.ui.core.mvc">
        <Text id="once" text="{path: '/once', mode: 'OneTime'}"/>
        <VBox id="outer" binding="{/parent}">
          <VBox id="inner" binding="{child}">
            <Text id="leaf" text="{val}"/>
          </VBox>
        </VBox>
        <Text id="named" text="{extra>/greeting}"/>
      </mvc:View>`;
      const main = new SignalModel<Record<string, unknown>>({
        once: "Initial",
        parent: { child: { val: "Nested" } },
      });
      const extra = new SignalModel<Record<string, unknown>>({ greeting: "Hi" });
      const view = await XMLView.create({ definition: def });
      view.setModel(main).setModel(extra, "extra").placeAt("qunit-fixture");
      await settled();

      assert.strictEqual((view.byId("once") as Text).getText(), "Initial");
      assert.strictEqual((view.byId("leaf") as Text).getText(), "Nested");
      assert.strictEqual((view.byId("named") as Text).getText(), "Hi");

      main.setProperty("/once", "Changed");
      main.setProperty("/parent/child/val", "Updated");
      extra.setProperty("/greeting", "Bye");
      await settled();

      assert.strictEqual(
        (view.byId("once") as Text).getText(),
        "Initial",
        "OneTime ignores updates",
      );
      assert.strictEqual((view.byId("leaf") as Text).getText(), "Updated");
      assert.strictEqual((view.byId("named") as Text).getText(), "Bye");

      const registry = (main as unknown as { _registry: SignalRegistry })._registry;
      assert.notOk(
        registry.subscribers.has("/once"),
        "OneTime binding does not retain a signal subscription",
      );

      (view.byId("outer") as VBox).unbindElement();
      await settled();
      assert.strictEqual((view.byId("leaf") as Text).getText(), "", "unbindElement clears leaf");

      view.destroy();
      main.destroy();
      extra.destroy();
    },
  );

  QUnit.test(
    "isA() recognizes JSONModel & JSON*Bindings, subclass field names do not collide, and loadData rejects bad params",
    async (assert) => {
      class CustomSubModel extends SignalModel<Record<string, unknown>> {
        registry = "user-field";
        observe = "user-field";
        syncUpdates = "user-field";
        autoCreatePaths = "user-field";
        strictLeafCheck = "user-field";
      }
      const model = new CustomSubModel({ name: "Alice", items: [], tree: [] });
      assert.ok(model.isA("sap.ui.model.json.JSONModel"), "model.isA(JSONModel)");
      assert.ok(
        model.isA(["sap.ui.model.odata.v2.ODataModel", "sap.ui.model.json.JSONModel"]),
        "model.isA(array containing JSONModel)",
      );
      assert.ok(model.isA("sap.ui.model.ClientModel"), "model.isA(ClientModel) still works");
      assert.notOk(model.isA("sap.ui.model.xml.XMLModel"), "unrelated type is false");

      const prop = model.bindProperty("/name");
      const list = model.bindList("/items");
      const tree = model.bindTree("/tree");
      assert.ok(prop.isA("sap.ui.model.json.JSONPropertyBinding"), "prop.isA(JSONPropertyBinding)");
      assert.ok(list.isA("sap.ui.model.json.JSONListBinding"), "list.isA(JSONListBinding)");
      assert.ok(tree.isA("sap.ui.model.json.JSONTreeBinding"), "tree.isA(JSONTreeBinding)");

      // Subclass unprefixed fields must not break model writes
      assert.ok(model.setProperty("/name", "Bob"));
      assert.strictEqual(model.getProperty("/name"), "Bob");
      assert.strictEqual(model.registry, "user-field");

      // Unserializable params (Symbol) reject instead of throwing synchronously
      let rejected = false;
      try {
        await model.loadData("/never", { bad: Symbol("x") });
      } catch {
        rejected = true;
      }
      assert.ok(rejected, "loadData rejects asynchronously on unserializable params");

      prop.destroy();
      list.destroy();
      tree.destroy();
      model.destroy();
    },
  );
});
