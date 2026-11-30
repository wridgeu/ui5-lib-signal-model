import SignalModel from "ui5/model/signal/SignalModel";
import JSONModel from "sap/ui/model/json/JSONModel";
import List from "sap/m/List";
import StandardListItem from "sap/m/StandardListItem";
import Table from "sap/m/Table";
import Select from "sap/m/Select";
import MultiComboBox from "sap/m/MultiComboBox";
import VBox from "sap/m/VBox";
import Item from "sap/ui/core/Item";
import Tree from "sap/m/Tree";
import TreeTable from "sap/ui/table/TreeTable";
import GridColumn from "sap/ui/table/Column";
import StandardTreeItem from "sap/m/StandardTreeItem";
import Column from "sap/m/Column";
import ColumnListItem from "sap/m/ColumnListItem";
import Text from "sap/m/Text";
import type ListBase from "sap/m/ListBase";
import type ListBinding from "sap/ui/model/ListBinding";
import Filter from "sap/ui/model/Filter";
import Sorter from "sap/ui/model/Sorter";
import nextUIUpdate from "sap/ui/test/utils/nextUIUpdate";

type Row = Record<string, unknown>;
type Model = JSONModel | SignalModel<Record<string, unknown>>;

async function settled(): Promise<void> {
  await nextUIUpdate();
  await new Promise((resolve) => setTimeout(resolve, 30));
  await nextUIUpdate();
}

/**
 * Runs the steps with JSONModel, SignalModel and SignalModel with `syncUpdates`, and
 * returns for each what the list ends with: the rows of the model, the items with their
 * row and selection, the selection the list remembers, and what the control wrote.
 */
async function ends(
  rows: () => Row[],
  create: () => ListBase,
  act: (model: Model, list: ListBase) => void,
  extra: Record<string, unknown> = {},
): Promise<string[]> {
  const results: string[] = [];
  for (const model of [
    new JSONModel({ ...extra, rows: rows() }),
    new SignalModel<Record<string, unknown>>({ ...extra, rows: rows() }),
    new SignalModel<Record<string, unknown>>({ ...extra, rows: rows() }, { syncUpdates: true }),
  ]) {
    const list = create();
    list.setModel(model);
    list.placeAt("qunit-fixture");
    await settled();
    const writes: string[] = [];
    const setProperty = model.setProperty.bind(model) as (...args: unknown[]) => boolean;
    (model as { setProperty: unknown }).setProperty = (...args: unknown[]) => {
      // The fourth argument: a control writes its value back
      if (args[3]) {
        const context = args[2] as { getPath(): string } | undefined;
        writes.push(
          `${context ? `${context.getPath()}/` : ""}${String(args[0])}=${String(args[1])}`,
        );
      }
      return setProperty(...args);
    };
    act(model, list);
    await settled();
    results.push(
      JSON.stringify({
        data: model.getProperty("/rows"),
        items: list
          .getItems()
          .map((item) => `${item.getBindingContext()?.getPath()}${item.getSelected() ? "*" : ""}`),
        // oxlint-disable-next-line unicorn/no-array-sort -- a new array; toSorted() is too new for UI5's browsers
        remembered: [...remembered(list)].sort(),
        writes,
      }),
    );
    list.destroy();
    model.destroy();
  }
  return results;
}

/** Not in the types of sap.m.ListBase */
const remembered = (list: ListBase): string[] =>
  (list as unknown as { getSelectedContextPaths(): string[] }).getSelectedContextPaths();

function same(assert: Assert, results: string[]): void {
  assert.strictEqual(results[1], results[0], "default mode as JSONModel");
  assert.strictEqual(results[2], results[0], "syncUpdates as JSONModel");
}

const item = (title = "{n}") => new StandardListItem({ title, selected: "{sel}" });
const three = (): Row[] => [
  { n: "b", sel: true, num: 5 },
  { n: "c", sel: false, num: 5 },
  { n: "d", sel: false, num: 5 },
];
const replace = (change: (rows: Row[]) => void) => (model: Model) => {
  const rows = JSON.parse(JSON.stringify(model.getProperty("/rows"))) as Row[];
  change(rows);
  (model as JSONModel).setProperty("/rows", rows);
};

/**
 * Lists with a bound selection while their rows change, on real controls. Each case went
 * wrong at some point: an item heard of a row that was no longer its own and the control
 * wrote over the flag of another row, or it never heard that its row was deselected.
 */
QUnit.module("List Selection Parity", () => {
  QUnit.test("one write puts a row in front of the selected one", async (assert) => {
    same(
      assert,
      await ends(
        three,
        () =>
          new List({
            mode: "SingleSelectLeft",
            items: { path: "/rows", template: item(), filters: [new Filter("num", "GT", 2)] },
          }),
        replace((rows) => rows.unshift({ n: "hidden", sel: false, num: 0 })),
      ),
    );
    same(
      assert,
      await ends(
        three,
        () =>
          new List({
            mode: "SingleSelectLeft",
            items: { path: "/rows", template: item(), sorter: new Sorter("n") },
          }),
        replace((rows) => rows.unshift({ n: "z", sel: false, num: 5 })),
      ),
    );
    same(
      assert,
      await ends(
        three,
        () =>
          new List({
            mode: "SingleSelectLeft",
            growing: true,
            items: { path: "/rows", template: item(), key: "n" },
          }),
        replace((rows) => rows.unshift({ n: "a", sel: false, num: 5 })),
      ),
    );
  });

  QUnit.test(
    "a sorted single-selection table whose rows are reordered by one write",
    async (assert) => {
      const rows = (): Row[] => [
        { n: "A", sel: false },
        { n: "B", sel: true },
        { n: "C", sel: false },
        { n: "D", sel: false },
      ];
      const table = () =>
        new Table({
          mode: "SingleSelectMaster",
          columns: [new Column()],
          items: {
            path: "/rows",
            sorter: new Sorter("n"),
            template: new ColumnListItem({ selected: "{sel}", cells: [new Text({ text: "{n}" })] }),
          },
        });
      for (const change of [
        (all: Row[]) => void all.splice(2, 0, all.splice(1, 1)[0]),
        // oxlint-disable-next-line unicorn/no-array-reverse -- the copy is changed in place, as by the other steps
        (all: Row[]) => void all.reverse(),
        (all: Row[]) => void all.unshift({ n: "N", sel: false }),
      ]) {
        same(assert, await ends(rows, table, replace(change)));
      }
    },
  );

  QUnit.test("a formatter sees only rows that exist when a row is removed", async (assert) => {
    const seen: unknown[] = [];
    const results = await ends(
      () => [{ n: "r0" }, { n: "r1" }, { n: "r2" }, { n: "r3" }],
      () =>
        new List({
          items: {
            path: "/rows",
            sorter: new Sorter("n", true),
            template: new StandardListItem({
              title: {
                path: "n",
                formatter: (value: unknown) => {
                  seen.push(value);
                  return String(value).toUpperCase();
                },
              },
            }),
          },
        }),
      replace((rows) => rows.splice(1, 1)),
    );
    same(assert, results);
    assert.notOk(seen.includes(undefined), "no formatter call for a row that is gone");
  });

  QUnit.test("several writes in one task swap two rows of a growing list", async (assert) => {
    same(
      assert,
      await ends(
        () => [
          { n: "Gamma", sel: true },
          { n: "Alpha", sel: false },
        ],
        () =>
          new List({
            mode: "MultiSelect",
            growing: true,
            items: { path: "/rows", template: item() },
          }),
        (model) => {
          const write = (path: string, value: unknown) =>
            (model as JSONModel).setProperty(path, value);
          write("/rows/0/n", "Delta");
          write("/rows/0/sel", false);
          write("/rows/1/n", "Gamma");
          write("/rows/1/sel", true);
        },
      ),
    );
  });

  QUnit.test(
    "a row is deselected, then a second write changes the rows of a sorted list",
    async (assert) => {
      same(
        assert,
        await ends(
          () => [
            { n: "r0", sel: true },
            { n: "r1", sel: false },
            { n: "r2", sel: true },
          ],
          () =>
            new List({
              mode: "MultiSelect",
              items: { path: "/rows", template: item(), sorter: new Sorter("n", true) },
            }),
          (model) => {
            (model as JSONModel).setProperty("/rows/0/sel", false);
            const rows = model.getProperty("/rows") as Row[];
            (model as JSONModel).setProperty("/rows", rows.concat([{ n: "z", sel: false }]));
          },
        ),
      );
    },
  );

  QUnit.test("a change handler deselects a row and filters the list", async (assert) => {
    same(
      assert,
      await ends(
        () => [
          { n: "r0", sel: true },
          { n: "x1", sel: false },
          { n: "x2", sel: true },
        ],
        () => new List({ mode: "MultiSelect", items: { path: "/rows", template: item() } }),
        (model, list) => {
          const query = model.bindProperty("/q");
          query.attachChange(() => {
            (model as JSONModel).setProperty("/rows/0/sel", false);
            (list.getBinding("items") as ListBinding).filter([new Filter("n", "Contains", "x")]);
          });
          // Not initialized: the handler must run inside the round of the write below, not now
          (model as JSONModel).setProperty("/q", "x");
        },
        { q: "" },
      ),
    );
  });

  QUnit.test("a node of a tree is deselected, then the tree is collapsed", async (assert) => {
    same(
      assert,
      await ends(
        () => [
          { n: "n0", sel: false, nodes: [{ n: "n00", sel: true }] },
          { n: "x1", sel: true, nodes: [{ n: "n10", sel: true }] },
        ],
        () =>
          new Tree({
            mode: "MultiSelect",
            items: {
              path: "/rows",
              parameters: { arrayNames: ["nodes"], numberOfExpandedLevels: 1 },
              template: new StandardTreeItem({ title: "{n}", selected: "{sel}" }),
            },
          }),
        (model, tree) => {
          (model as JSONModel).setProperty("/rows/0/nodes/0/sel", false);
          (tree as Tree).collapseAll();
        },
      ),
    );
  });

  QUnit.test("one write selects a row of a growing, sorted list", async (assert) => {
    same(
      assert,
      await ends(
        () => [
          { n: "r0", sel: true },
          { n: "r1", sel: false },
          { n: "r2", sel: false },
          { n: "r3", sel: true },
          { n: "r4", sel: false },
        ],
        () =>
          new List({
            mode: "MultiSelect",
            growing: true,
            growingThreshold: 3,
            items: { path: "/rows", template: item(), sorter: new Sorter("sel") },
          }),
        // The row moves out of the part that is loaded
        (model) => void (model as JSONModel).setProperty("/rows/2/sel", true),
      ),
    );
  });

  /** As ends(), for controls that are not lists: what `scenario` returns with each model. */
  async function each(
    data: () => Record<string, unknown>,
    scenario: (model: Model) => Promise<unknown>,
  ): Promise<string[]> {
    const results: string[] = [];
    for (const model of [
      new JSONModel(data()),
      new SignalModel<Record<string, unknown>>(data()),
      new SignalModel<Record<string, unknown>>(data(), { syncUpdates: true }),
    ]) {
      results.push(JSON.stringify(await scenario(model)));
      model.destroy();
    }
    return results;
  }

  for (const act of ["expand", "collapse", "expandToLevel", "collapseAll"] as const) {
    QUnit.test(
      `a tree table gets its selected index, then ${act}() moves the rows`,
      async (assert) => {
        same(
          assert,
          await each(
            () => ({
              selected: -1,
              tree: [
                { n: "A", nodes: [{ n: "A1", nodes: [{ n: "A1a" }] }, { n: "A2" }] },
                { n: "B", nodes: [{ n: "B1" }] },
              ],
            }),
            async (model) => {
              const table = new TreeTable({
                selectionMode: "Single",
                selectedIndex: "{/selected}",
                columns: [new GridColumn({ template: new Text({ text: "{n}" }) })],
              });
              table.setModel(model);
              table.bindRows({
                path: "/tree",
                parameters: { arrayNames: ["nodes"], numberOfExpandedLevels: 1 },
              });
              table.placeAt("qunit-fixture");
              await settled();
              (model as JSONModel).setProperty("/selected", 2);
              if (act === "expand") table.expand(1);
              else if (act === "collapse") table.collapse(0);
              else if (act === "expandToLevel") table.expandToLevel(2);
              else table.collapseAll();
              await settled();
              const index = table.getSelectedIndex();
              const end = [
                index,
                index < 0 ? null : table.getContextByIndex(index)?.getProperty("n"),
                model.getProperty("/selected"),
              ];
              table.destroy();
              return end;
            },
          ),
        );
      },
    );
  }

  QUnit.test("a Select gets new options, then its key is reset", async (assert) => {
    same(
      assert,
      await each(
        () => ({ cities: [{ k: "a" }, { k: "b" }, { k: "c" }], form: { city: "b" } }),
        async (model) => {
          const select = new Select();
          // The options are told first, as with items before selectedKey in an XML view
          select.bindAggregation("items", {
            path: "/cities",
            template: new Item({ key: "{k}", text: "{k}" }),
          });
          select.bindProperty("selectedKey", { path: "city" });
          const form = new VBox({ items: [select] });
          form.setModel(model);
          form.bindElement("/form");
          form.placeAt("qunit-fixture");
          await settled();
          (model as JSONModel).setProperty("/cities", [{ k: "c" }, { k: "b" }, { k: "a" }]);
          (model as JSONModel).setProperty("/form/city", "");
          await settled();
          const end = [select.getSelectedItem()?.getKey(), model.getProperty("/form/city")];
          form.destroy();
          return end;
        },
      ),
    );
  });

  QUnit.test(
    "a merge changes the key of an item that a MultiComboBox has selected",
    async (assert) => {
      same(
        assert,
        await each(
          () => ({ keys: ["c"], tabs: [{ k: "a" }, { k: "b" }, { k: "c" }] }),
          async (model) => {
            const box = new MultiComboBox({
              selectedKeys: "{/keys}",
              items: { path: "/tabs", template: new Item({ key: "{k}", text: "{k}" }) },
            });
            box.setModel(model);
            box.placeAt("qunit-fixture");
            await settled();
            (model as JSONModel).setData({ tabs: [{}, {}, { k: "z" }] }, true);
            await settled();
            const end = model.getProperty("/keys");
            box.destroy();
            return end;
          },
        ),
      );
    },
  );

  QUnit.test("listBinding.refresh(true) fires one change event, like JSONModel", async (assert) => {
    same(
      assert,
      await each(
        () => ({ rows: [{ on: true }, { on: false }] }),
        async (model) => {
          const list = new List({
            items: {
              path: "/rows",
              template: new StandardListItem({ title: "{on}" }),
            },
          });
          list.setModel(model);
          list.placeAt("qunit-fixture");
          await settled();
          const binding = list.getBinding("items");
          let changes = 0;
          binding?.attachChange(() => changes++);
          (model as JSONModel).setProperty("/rows/0/on", false);
          (model.getData() as { rows: { on: boolean }[] }).rows.push({ on: true });
          binding?.refresh(true);
          await settled();
          list.destroy();
          return changes;
        },
      ),
    );
  });

  QUnit.test("treeBinding.refresh() tells queued writes before refreshing", async (assert) => {
    const model = new SignalModel({
      label: "old",
      nodes: [{ text: "a" }],
    });
    const order: string[] = [];
    const prop = model.bindProperty("/label");
    prop.attachChange(() => order.push(`prop:${String(prop.getValue())}`));
    const tree = model.bindTree("/nodes");
    tree.attachChange(() => order.push("tree"));

    model.setProperty("/label", "new");
    tree.refresh(true);
    await settled();

    assert.deepEqual(
      order,
      ["prop:new", "tree"],
      "queued property write is delivered before tree refresh",
    );
    prop.destroy();
    tree.destroy();
    model.destroy();
  });

  QUnit.test("flushing one model does not flush unrelated SignalModels", async (assert) => {
    const modelA = new SignalModel({ a: 1 }, { syncUpdates: true });
    const modelB = new SignalModel({ b: 1 });
    let bFired = 0;
    const bindingB = modelB.bindProperty("/b");
    bindingB.attachChange(() => bFired++);
    bindingB.initialize();
    bFired = 0;

    modelB.setProperty("/b", 2);
    modelA.setProperty("/a", 2);
    modelA.refresh();
    assert.strictEqual(bFired, 0, "modelB waits for its own microtask");

    await Promise.resolve();
    assert.strictEqual(bFired, 1, "modelB is delivered in the microtask");
    bindingB.destroy();
    modelA.destroy();
    modelB.destroy();
  });
});
