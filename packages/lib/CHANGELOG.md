# Changelog

## [0.2.0](https://github.com/wridgeu/ui5-lib-signal-model/compare/v0.1.2...v0.2.0) (2026-11-30)


### ⚠ BREAKING CHANGES

* **lib:** close JSONModel parity gaps and index signals by path ([#31](https://github.com/wridgeu/ui5-lib-signal-model/issues/31))
* setProperty and mergeProperty refuse a path that leads into a prototype (JSONModel writes to Object.prototype there); createComputed("/") throws.

### Features

* **lib:** support JSONModel isA(), prefix internal fields, reject bad loadData params ([#43](https://github.com/wridgeu/ui5-lib-signal-model/issues/43)) ([474f985](https://github.com/wridgeu/ui5-lib-signal-model/commit/474f9859a62a7d78189e383631fed6ef999c96cf))


### Bug Fixes

* **lib:** avoid spurious change events on mergeProperty (seeds 622 and 704) ([#37](https://github.com/wridgeu/ui5-lib-signal-model/issues/37)) ([92ce015](https://github.com/wridgeu/ui5-lib-signal-model/commit/92ce015dd1c32edcbe2a085af8bf5bc65a9092d6))
* **lib:** close JSONModel parity gaps and index signals by path ([#31](https://github.com/wridgeu/ui5-lib-signal-model/issues/31)) ([71eae29](https://github.com/wridgeu/ui5-lib-signal-model/commit/71eae29831cb28af0198411af2492394703a144e))


### Performance Improvements

* **lib:** lazily materialize Signal.State via PathSlot ([#45](https://github.com/wridgeu/ui5-lib-signal-model/issues/45)) ([ff34990](https://github.com/wridgeu/ui5-lib-signal-model/commit/ff34990b482cfdb554e01cfb2bdf764c6f361014)), closes [#34](https://github.com/wridgeu/ui5-lib-signal-model/issues/34)
* **lib:** share one lazy Signal.subtle.Watcher per model for computed bindings ([#40](https://github.com/wridgeu/ui5-lib-signal-model/issues/40)) ([e6e3b70](https://github.com/wridgeu/ui5-lib-signal-model/commit/e6e3b70a7dcd44a7a222a8180bad5eccde60bd8d))
* **lib:** share pre-merge row snapshots across list bindings on the same path ([#44](https://github.com/wridgeu/ui5-lib-signal-model/issues/44)) ([f5fae79](https://github.com/wridgeu/ui5-lib-signal-model/commit/f5fae797826aab46420336406ccb8d3da37a116a))


### Documentation

* measured cost of the rows a list binding copies at a merge ([71eae29](https://github.com/wridgeu/ui5-lib-signal-model/commit/71eae29831cb28af0198411af2492394703a144e))

## [0.1.2](https://github.com/wridgeu/ui5-lib-signal-model/compare/v0.1.1...v0.1.2) (2026-11-24)


### Bug Fixes

* **ci:** disable wdio autoXvfb to avoid Node 24 IPC EINVAL on Linux ([181b914](https://github.com/wridgeu/ui5-lib-signal-model/commit/181b9143aa687eb020bea717d3fb87ddbade1d28))
* **lib:** align signal equality, flush isolation, perf, and UI5 parity; the minimum UI5 version is 1.143.0, not 1.120 as the commit title says ([74a41a8](https://github.com/wridgeu/ui5-lib-signal-model/commit/74a41a8d05263e04e9f5fdb63fd98777c1039b77))

## [0.1.1](https://github.com/wridgeu/ui5-lib-signal-model/compare/v0.1.0...v0.1.1) (2026-04-07)


### Bug Fixes

* add `loadData` overloads to deprecate no-op `_async` parameter ([f602fe3](https://github.com/wridgeu/ui5-lib-signal-model/commit/f602fe32afa5e8e5fe04aab6855b0a576511702e))
