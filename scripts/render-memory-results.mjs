/**
 * Renders published memory benchmark results from their raw data.
 *
 * Reads the JSON written by `npm run bench:memory -- --json docs/memory-results.json`
 * and regenerates `docs/memory-results.svg` deterministically.
 *
 * @example
 *   npm run bench:memory -- --json docs/memory-results.json
 *   npm run bench:memory:render
 *
 * @see {@link measure-memory.mjs} Produces the input
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataFile = join(root, "docs/memory-results.json");
const svgFile = join(root, "docs/memory-results.svg");

const data = JSON.parse(await readFile(dataFile, "utf8"));
const { environment, N, C, rows } = data;

const byName = new Map();
for (const r of rows) {
  let pair = byName.get(r.name);
  if (!pair) {
    pair = {};
    byName.set(r.name, pair);
  }
  pair[r.label] = r;
}

const CHART_ITEMS = [
  {
    key: "data only",
    label: `${N.toLocaleString("en-US")} rows of data, nothing bound`,
    metric: (r) => r.dataOnly / 1e6,
    fmt: (v) => `${v.toFixed(2)} MB`,
    diff: (j, s) => {
      const d = s - j;
      if (Math.abs(d) < 0.05) return { text: "same", kind: "badge-eq" };
      return { text: `+${d.toFixed(2)} MB`, kind: "badge-warn" };
    },
  },
  {
    key: "one list binding, all rows read",
    label: `One list binding over ${N.toLocaleString("en-US")} rows (per row)`,
    metric: (r) => (r.withBindings - r.dataOnly) / r.count,
    fmt: (v) => `${Math.round(v)} B`,
    diff: (j, s) => {
      const d = Math.round(s - j);
      if (Math.abs(d) <= 4) return { text: "same", kind: "badge-eq" };
      return { text: `${d > 0 ? "+" : ""}${d} B`, kind: d > 0 ? "badge-warn" : "badge" };
    },
  },
  {
    key: "/kN (top level)",
    label: "Property binding: /kN (top level)",
    metric: (r) => (r.withBindings - r.dataOnly) / r.count,
    fmt: (v) => `${Math.round(v)} B`,
    diff: (j, s) => {
      const d = Math.round(s - j);
      const pct = Math.round(((s - j) / j) * 100);
      return { text: `+${d} B (+${pct}%)`, kind: "badge-warn" };
    },
  },
  {
    key: "/items/N/name",
    label: "Property binding: /items/N/name (3 segments)",
    metric: (r) => (r.withBindings - r.dataOnly) / r.count,
    fmt: (v) => `${Math.round(v)} B`,
    diff: (j, s) => {
      const d = Math.round(s - j);
      const pct = Math.round(((s - j) / j) * 100);
      return { text: `+${d} B (+${pct}%)`, kind: "badge-warn" };
    },
  },
  {
    key: "5 bindings per row (/items/N/*)",
    label: "Property binding: 5 bindings per row (/items/N/*)",
    metric: (r) => (r.withBindings - r.dataOnly) / r.count,
    fmt: (v) => `${Math.round(v)} B`,
    diff: (j, s) => {
      const d = Math.round(s - j);
      const pct = Math.round(((s - j) / j) * 100);
      return { text: `+${d} B (+${pct}%)`, kind: "badge-warn" };
    },
  },
  {
    key: "/a/b/c/d/items/N/meta/name (8 segments)",
    label: "Property binding: 8-segment path",
    metric: (r) => (r.withBindings - r.dataOnly) / r.count,
    fmt: (v) => `${Math.round(v)} B`,
    diff: (j, s) => {
      const d = Math.round(s - j);
      const pct = Math.round(((s - j) / j) * 100);
      return { text: `+${d} B (+${pct}%)`, kind: "badge-warn" };
    },
  },
  {
    key: "sap.m.Text bound to /items/N/name",
    label: `sap.m.Text bound to /items/N/name (${(C ?? 5000).toLocaleString("en-US")} controls)`,
    metric: (r) => (r.withBindings - r.dataOnly) / r.count,
    fmt: (v) => `${Math.round(v)} B`,
    diff: (j, s) => {
      const d = Math.round(s - j);
      const pct = Math.round(((s - j) / j) * 100);
      return { text: `+${d} B (+${pct}%)`, kind: "badge-warn" };
    },
  },
];

const chrome = environment.userAgent.match(/Chrome\/(\d+)/)?.[1] ?? "?";
const browser = `${environment.userAgent.includes("Headless") ? "headless " : ""}Chrome ${chrome}`;

const WIDTH = 760;
const ROW_HEIGHT = 60;
const ROWS_TOP = 84;
const BAR_WIDTH = 590;
const HEIGHT = ROWS_TOP + CHART_ITEMS.length * ROW_HEIGHT + 78;

const esc = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

const chartRows = CHART_ITEMS.map((item, row) => {
  const pair = byName.get(item.key);
  if (!pair?.JSONModel || !pair?.SignalModel) {
    throw new Error(`Missing memory measurement for "${item.key}"`);
  }
  const jVal = item.metric(pair.JSONModel);
  const sVal = item.metric(pair.SignalModel);
  const max = Math.max(jVal, sVal);
  const bar = (cls, y, val) => {
    const width = Math.max(3, Math.round((val / max) * BAR_WIDTH));
    return `<rect class="${cls}" x="0" y="${y}" width="${width}" height="10" rx="${width < 8 ? 1.5 : 4}" />`;
  };
  const { text, kind } = item.diff(jVal, sVal);
  const badgeWidth = Math.round(text.length * 6.7 + 14);
  return `
  <g transform="translate(32, ${ROWS_TOP + row * ROW_HEIGHT})">
    <text class="label" x="0" y="12">${esc(item.label)}</text>
    <rect class="${kind}-bg" x="${696 - badgeWidth}" y="0" width="${badgeWidth}" height="17" rx="4" />
    <text class="${kind}-txt" x="${696 - badgeWidth / 2}" y="12" text-anchor="middle">${esc(text)}</text>
    <rect class="track" x="0" y="21" width="600" height="10" rx="4" />
    ${bar("bar-json", 21, jVal)}
    <text class="val" x="696" y="30" text-anchor="end">${item.fmt(jVal)}</text>
    <rect class="track" x="0" y="35" width="600" height="10" rx="4" />
    ${bar("bar-sig", 35, sVal)}
    <text class="val-sig" x="696" y="44" text-anchor="end">${item.fmt(sVal)}</text>
  </g>`;
}).join("\n");

const sans = '-apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif';
const mono = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="title desc">
  <title id="title">SignalModel vs JSONModel Memory Footprint</title>
  <desc id="desc">Horizontal bar comparison of JS heap usage after GC (lower is better) across ${CHART_ITEMS.length} scenarios on OpenUI5 ${environment.ui5} in ${browser}. Unbound data and list bindings have the same footprint; bound property paths trade extra RAM for O(1) push updates.</desc>
  <style>
    .bg { fill: #0d1117; }
    .card { fill: #161b22; stroke: #30363d; stroke-width: 1; }
    .track { fill: #21262d; }
    .title { font: 600 15px ${sans}; fill: #e6edf3; }
    .sub { font: 400 11.5px ${sans}; fill: #8b949e; }
    .label { font: 500 12.5px ${sans}; fill: #e6edf3; }
    .val { font: 400 11.5px ${mono}; fill: #8b949e; }
    .val-sig { font: 600 11.5px ${mono}; fill: #e6edf3; }
    .badge-bg { fill: rgba(46, 160, 67, 0.16); }
    .badge-txt { font: 600 11px ${mono}; fill: #3fb950; }
    .badge-warn-bg { fill: rgba(210, 153, 34, 0.16); }
    .badge-warn-txt { font: 600 11px ${mono}; fill: #d29922; }
    .badge-eq-bg { fill: rgba(139, 148, 158, 0.15); }
    .badge-eq-txt { font: 500 11px ${mono}; fill: #8b949e; }
    .bar-json { fill: #6e7681; }
    .bar-sig { fill: #2f81f7; }
    .foot { font: 400 11px ${sans}; fill: #8b949e; }
    @media (prefers-color-scheme: light) {
      .bg { fill: #ffffff; }
      .card { fill: #f6f8fa; stroke: #d0d7de; }
      .track { fill: #eaeef2; }
      .title { fill: #1f2328; }
      .sub { fill: #656d76; }
      .label { fill: #1f2328; }
      .val { fill: #656d76; }
      .val-sig { fill: #1f2328; }
      .badge-bg { fill: rgba(26, 127, 55, 0.12); }
      .badge-txt { fill: #1a7f37; }
      .badge-warn-bg { fill: rgba(154, 103, 0, 0.12); }
      .badge-warn-txt { fill: #9a6700; }
      .badge-eq-bg { fill: rgba(101, 109, 118, 0.12); }
      .badge-eq-txt { fill: #656d76; }
      .bar-json { fill: #8c959f; }
      .bar-sig { fill: #0969da; }
      .foot { fill: #656d76; }
    }
  </style>

  <rect class="bg" width="${WIDTH}" height="${HEIGHT}" rx="10" />
  <rect class="card" x="12" y="12" width="${WIDTH - 24}" height="${HEIGHT - 24}" rx="8" />

  <text class="title" x="32" y="42">SignalModel vs JSONModel: Memory Footprint</text>
  <text class="sub" x="32" y="60">OpenUI5 ${environment.ui5} · ${browser} · stress-tested at ${N.toLocaleString("en-US")} bindings (median of 3 runs, lower is better)</text>

  <rect class="bar-json" x="548" y="31" width="10" height="10" rx="2" />
  <text class="sub" x="564" y="40">JSONModel</text>
  <rect class="bar-sig" x="638" y="31" width="10" height="10" rx="2" />
  <text class="sub" x="654" y="40">SignalModel</text>
${chartRows}

  <text class="foot" x="32" y="${HEIGHT - 58}">Space-time trade-off: SignalModel stores a path slot, subscriber entry, and path index per bound path for O(1) push updates.</text>
  <text class="foot" x="32" y="${HEIGHT - 42}">Unbound data and list bindings have zero overhead; slots are released when the last binding on a path detaches.</text>
  <text class="foot" x="32" y="${HEIGHT - 26}">Note: ${N.toLocaleString("en-US")} simultaneous bindings is a stress test for clean heap deltas; typical UI5 apps (~100-2,000 bindings) add ~0.02-0.4 MB.</text>
</svg>
`;
await writeFile(svgFile, svg);

console.log(`Rendered ${CHART_ITEMS.length} memory scenarios to docs/memory-results.svg.`);
