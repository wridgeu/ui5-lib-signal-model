<p align="center">
  <a href="https://www.npmjs.com/package/ui5-lib-signal-model"><img src="https://img.shields.io/npm/v/ui5-lib-signal-model.svg" alt="npm"></a>
  <a href="https://npmx.dev/package/ui5-lib-signal-model"><img src="https://img.shields.io/npm/v/ui5-lib-signal-model?label=npmx.dev&color=0a0a0a" alt="npmx"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
  <a href="https://openui5.org/"><img src="https://img.shields.io/badge/OpenUI5-1.143%2B-green.svg" alt="UI5"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-strict-blue.svg" alt="TypeScript"></a>
  <a href="https://github.com/wridgeu/ui5-lib-signal-model/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wridgeu/ui5-lib-signal-model/ci.yml?branch=main&label=CI" alt="CI"></a>
</p>

<h1 align="center">ui5-lib-signal-model</h1>

<p align="center">A reactive, signal-based UI5 model that replaces JSONModel as a drop-in. Uses the <a href="https://github.com/tc39/proposal-signals">TC39 Signals proposal</a> polyfill internally, replacing poll-based <code>checkUpdate()</code> with push-based, path-specific signal notifications.</p>

> [!CAUTION]
> This is an **experimental proof of concept** and not a production-ready library. Minor releases may be published to npm for testing, and the API surface can change without notice between releases.

## Quick start

### 1. Install

```bash
npm install ui5-lib-signal-model
```

> [!NOTE]
> The npm package (~1.1 MB unpacked) ships both `dist/` (minified, `-dbg.js`, source maps, and `.d.ts`) and `src/` to support multiple serving options (pre-built, transpile-from-source, static serving). At runtime, a UI5 app only loads `library-preload.js`: **~64 kB minified (~17 kB gzipped)**, including the bundled `signal-polyfill`. See the [library README](packages/lib/README.md#serving-the-library) for details.

For TypeScript, add `"ui5-lib-signal-model"` to `compilerOptions.types` in your `tsconfig.json` (alongside `@openui5/types`).

### 2. Configure manifest.json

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

### 3. Use

```typescript
import SignalModel from "ui5/model/signal/SignalModel";

const model = new SignalModel({ customer: { name: "Alice", age: 28 }, orders: [] });
// Works with standard XML view bindings: {/customer/name}, {/orders}, etc.
```

For the full API reference, usage examples, computed signals, and configuration options, see the **[library documentation](packages/lib/README.md)**. The eleven places where it differs from JSONModel on purpose, each with what to do about it, are in [Differences from JSONModel](docs/jsonmodel-differences.md); the internals are in the [architecture notes](docs/architecture.md).

## Demo

7 interactive showcase pages covering property bindings, list/tree bindings, computed signals, programmatic signal access, strict mode, and a side-by-side comparison. Run with `npm run start`.

## Repository structure

```
packages/
  lib/          ui5.model.signal library (SignalModel + bindings)
  demo-app/     Demo app with 7 showcase pages
docs/           Differences from JSONModel, architecture notes, specs
scripts/        Benchmark runners and CI helpers
```

## Development

### Prerequisites

- Node.js >= 24

### Install and run

```bash
npm install         # install all dependencies
npm start           # demo app
npm run start:lib   # library dev server
npm run start:bench # benchmark page
```

### Tests

```bash
npm test            # everything below
npm run test:qunit  # QUnit via WDIO + headless Chrome
npm run test:ui5    # UI5's own JSONModel tests against SignalModel (downloads them from GitHub)
npm run fuzz        # the parity fuzz with 800 seeds instead of 8 (about 25 minutes; FUZZ_FROM, FUZZ_COUNT)
```

### Quality checks

```bash
npm run typecheck  # TypeScript strict mode
npm run lint       # oxlint
npm run fmt:check  # oxfmt
npm run check      # fmt:check + lint + typecheck
npm run fmt        # auto-format
npm run lint:fix   # auto-fix lint issues
```

### Build

```bash
npm run build               # library → packages/lib/dist/
npm run build --workspaces  # demo app and library
npm run clean               # remove dist and .ui5 caches
```

#### Why the library builds declarations separately

Use `npm run build` for a publishable library. Running `ui5 build` alone skips
declaration generation. The generator in `ui5-tooling-transpile` 3.14.1 calls
`ts.createCompilerHost`, which TypeScript 7.1 no longer exposes. UI5 can report
success even when that call fails and `dist/index.d.ts` is missing.

The [library configuration](packages/lib/ui5.yaml) disables that generator.
After UI5 builds the JavaScript, [build-declarations.mjs](scripts/build-declarations.mjs)
uses `typescript/sync` to emit declarations and maps. It wraps each declaration
in an ambient module, rewrites relative imports to UI5 resource names, adjusts
the maps and lists the modules in `dist/index.d.ts`. This lets consumers import
`ui5/model/signal/SignalModel` without copying the demo's source aliases.

After building, run the CI check that compiles the demo against `dist/index.d.ts`
with the library source alias disabled.

```bash
npm exec -- tsc --noEmit -p packages/demo-app/tsconfig.built.json
```

Once the plugin supports TypeScript 7, remove `generateDts: false` and the
post-build script together. Verify the consumer check on a clean build and
confirm that the declaration maps still point to the packaged sources.

### Benchmark

24 scenarios on OpenUI5 1.154.0, timed from model write until UI5 re-renders affected controls (excluding browser layout and paint):

- **Overall**: 19 faster, 5 no clear difference, 0 slower.
- **Biggest wins**: 2,000 sync `setProperty` calls (~17 ms vs ~1.0 s, **59x faster**) and pinpoint `setData` merge into 20,000 items (~33 µs vs ~18 ms, **550x faster**).
- **Where they match**: full `bAsyncUpdate` batches (~17 ms both) and whole list, table, or tree replacements (UI5 rendering dominates).
- **Caveat**: loops writing to rows of a bound list still notify the list on each write, matching JSONModel on growing lists ([details](docs/jsonmodel-differences.md#lists-are-told-with-every-write)).

![SignalModel vs JSONModel Benchmark](docs/benchmark-results.svg)

Full methodology and all 24 scenarios: [benchmark documentation](packages/lib/test/benchmark/README.md) · Raw data: [docs/benchmark-results.json](docs/benchmark-results.json).

### Memory & trade-offs

SignalModel trades a small amount of memory per bound path for O(1) push updates (the same **space-time trade-off** as a database index):

- **Unbound data and list bindings**: identical heap to JSONModel (3.75 MB for 20,000 rows; ~80 B per list row).
- **Bound property paths**: ~108 to 333 B extra per binding depending on depth (~0.6 to 0.8 kB vs ~0.5 kB in JSONModel). `Signal.State` is materialized lazily only for `getSignal()` or `createComputed()`, and slots are freed when the last binding on a path detaches.
- **When to prefer JSONModel**: very small models (dozens of bindings) or read-only/write-once models where O(N) `checkUpdate` is already sub-millisecond.

![SignalModel vs JSONModel Memory](docs/memory-results.svg)

Implementation details: [docs/architecture.md](docs/architecture.md#memory) · Raw data: [docs/memory-results.json](docs/memory-results.json).

```bash
npm run bench                                         # CLI, headless
npm run bench -- --bindings 1000 --json results.json  # custom config
npm run bench:stable                                  # multi-run stability
npm run bench:render                                  # regenerate speed chart + table from docs/benchmark-results.json
npm run bench:memory                                  # heap per binding, both models (needs npm run start:lib)
npm run bench:memory:render                           # regenerate memory chart from docs/memory-results.json
```

### Commits

This repo uses [Conventional Commits](https://www.conventionalcommits.org/). Native Git hooks in `.githooks/` (configured automatically via `core.hooksPath` on `npm install`, or manually with `git config core.hooksPath .githooks`) run [commitlint](https://commitlint.js.org/) on `commit-msg`, and `lint-staged` (`oxlint --fix` and `oxfmt` on staged files) plus `npm run typecheck` on `pre-commit`.

## Contributing

Issues and pull requests are always welcome. If you spot a bug or want to propose an improvement, please [file an issue](https://github.com/wridgeu/ui5-lib-signal-model/issues) or open a PR directly.

## A note on how this was built

Large parts of this project were _vibe coded_. I built it with heavy AI assistance while recovering from wrist surgery, one hand and speech-to-text only. If you find rough edges, that is probably why.

The goal was deliberately modest: treat it as a pure experiment to see whether the underlying state mechanism of a JSON model can be swapped to a signal-based variant while remaining a drop-in replacement. No breaking changes, no new API surface, no deviation from how UI5 models and property bindings already work: just swap the engine underneath and see what happens. It is a proof of concept, nothing more.

## License

[MIT](LICENSE)
