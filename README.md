# @manga-list/plugin-sdk

The plugin side of the manga-list host capability contract (`docs/plugins/host-capability-contract.md` in the
host repo). A plugin ships a **definition**; the SDK builds the descriptor the host's loader expects, so a plugin
cannot expose a method the contract does not name. Host-owned; built by
`docs/history/Plan-2026Q4-tracker-plugin-standardization.md` (Phase 1).

**The SDK's version is the contract version.** A manifest's `pluginContractVersion` names the SDK version the
plugin was built against; the host compares majors and refuses a newer minor than its own.

## Install

A plugin repo takes it as a devDependency pinned to the contract's tag; the host as a dependency, the same way:

```json
"@manga-list/plugin-sdk": "git+https://github.com/dcostaz/manga-list-plugin-sdk.git#v4.10.0"
```

Keep the lockfile's `resolved` URL on `git+https://`: npm may write `git+ssh://`, which a CI runner without SSH keys cannot fetch.

A plugin's zip never bundles it: the host places its own installed copy beside the plugin runtime root, where a
plugin's `require('@manga-list/plugin-sdk')` finds it.

## What a plugin writes

```
client-<id>.cjs   L4  reach and exchange: endpoints, the auth strategy, throttle names, pagination
mapping-<id>.cjs  L3b map: pure functions, source shape ↔ contract DTO
plugin-<id>.cjs   L3a declare and bind: definePlugin({ manifest, settings, auth, createClient, methods })
```

```js
const { definePlugin, perEntry } = require('@manga-list/plugin-sdk');

module.exports = definePlugin({
  manifest: require('./plugin-package.json'),
  settings: require('./<id>-api-settings.json'),   // { metadata, schema, settings }
  auth,                                             // { exchange, apply, isAuthFailure? }, or null
  createClient,                                     // ({ settings, utils, sqlite, addNormalizer }) => (view) => client
  methods: {                                        // keyed by contract METHOD name
    search:         async (view, query, options) => map.candidates(await view.client.search(query, options)),
    getReadingList: async (view) => map.readingList(await view.client.library()),   // sync.list + watch.list
    subscribe:      async (view, entries) => perEntry(entries, (e) => view.client.addToList(e)),
    unsubscribe:    async (view, ids) => perEntry(ids, (id) => view.client.removeFromList(id)),
  },
});
// → { pluginName, displayName, WrapperClass, SettingsClass }
```

- **One definition for every plugin type.** `definePlugin` builds a tracker and an adapter alike
  (`defineTrackerPlugin` and `defineAdapterPlugin` are aliases); what must be bound follows the manifest: its
  access offer (exactly one, `credential` or `file-path`), each operation offer, `filterable`, and a
  `workspace.entry` block. An adapter is built for contract 4.1.0 or later.
- **Bindings are keyed by method.** The SDK holds the contract's offer → method table and fails at `require`
  time, by name, for a declared offer whose method has no binding and for a binding no declared offer needs.
  A `workspace.entry` block needs `listEntries` and `getEntry` (contract §5.4).
- **What the manifest promises (4.2.0).** A plugin declaring `subscribe.add` declares `subscribe.remove` (A29);
  `watchOptions.wholeHolding` is a boolean, `true` only where a `watch.list` plugin's system list is its source's
  whole holding (A28); every `getReadingList` entry carries `altTitles`, `string[]` or `null` (A30).
  `sync.list` and `watch.list` share `getReadingList`: bind it once; the plugin never knows which offer called.
- **Bindings by convention.** Give `mapping` instead of (or beside) `methods`, and every method without an explicit
  binding is bound as `mapping[method](await view.client[method](...args), ...args)`; an array method calls the
  client once per entry through `perEntry`. The client then exposes one source call per contract method, named
  after it, and the mapping one function per method whose answer needs translating. An explicit binding always
  wins. The template uses the convention, so a new tracker edits only its client, mapping, manifest and settings.
- **The per-call view.** Every method's last argument from the host is `callContext { credential, identity,
  scope, signal }`; the facade pops it and hands the binding `view = { client, http, cache, credential, paths,
  sqlite, identity, scope, signal, settings, utils }`. `view.http` is the instance's HTTP bound to this call;
  `view.client` is your client built over that view. Nothing is retained after the call.
- **A `file-path` plugin's paths** arrive in each call (A19): the manifest's `filePathOptions.fields` names them,
  `callContext.credential` carries `{ [key]: absolute path }`, and the binding reads `view.paths`. Those keys are
  removed from `view.settings`, so a path is never read from settings. A call without the grant is
  `host_contract_violation`. A local database is opened through `view.sqlite`, the host's driver
  (`context.sqlite`); a network call goes through `view.http`, never a global `fetch`.
- **`queryFilter`** (`filterable`) returns the matching ids; the facade answers `{ applicable, pluginEntryIds }`,
  and a spec naming no `filterSchema` field is `{ applicable: false, pluginEntryIds: [] }` without calling the
  binding. **`getEntry`** throwing `not_found` answers `null`.
- **An unreadable source is `source_error`**, never an empty answer (A25).
- **`http`** wraps the host's injected HTTP client with the plugin's settings: timeouts
  (`connection.timeout.*`), keep-alive pool, retry with backoff, `429` + `Retry-After`, the global limiter,
  per-endpoint throttle (`api.endpoints.<name>.throttle`, pass `endpoint: '<name>'`), circuit breaker, and the
  call's abort signal. Failures are `PluginError`s with the contract's codes.
- **`http.authed(fn)` / `http.authedRequest(config)`** — the one 401 shape: token set from the in-memory token
  cache (keyed by `identity`), else `auth.exchange(credential, { http, settings, previous, reason })`; `auth.apply(tokens,
  config)` per request; on an auth failure, re-exchange once under the same credential and replay once.
  `previous` carries the old set, so a refresh token survives an expired access token. A client may register
  response normalizers (`addNormalizer`), never a replay.
- **`view.cache`** — the host cache keyed by the call's `scope` (the acting user, or `system`). Never a token.
  `view.cache.readThrough(key, { fresh, ttlSeconds }, fetch)` (4.3.0) answers from the cache unless `fresh`, and
  returns `{ value, cached, fetchedAt }`: read every key a plugin caches through it.
- **A fresh `enrich` (4.3.0, A31).** `enrich(pluginEntryIds, options)` carries `options.refresh` when the user asks for
  the source's own answer; a convention binding passes it to `client.enrich(id, options)`. A contribution answered
  from the plugin's cache sets `cached: true` and `fetchedAt`, as a search candidate does (§2.4).
- **A package's own version (4.6.0, A40).** A manifest may carry `packageVersion`, the package's own version
  (`MAJOR.MINOR.PATCH`), written by the plugin's build from its `package.json`, never by hand; `definePlugin` checks its
  shape when present. With two packages of one plugin on disk, the host loads the newest it can load (`packageVersion`,
  then `pluginContractVersion`, then the zip's own time) and sets the other aside. A host before 4.6.0 ignores the
  field, so writing it moves no plugin's `pluginContractVersion`.
- **Asked before a Bookmark (4.10.0, A46).** Nothing in this package changes: the change is the host's. A `bookmark`
  entry whose match is a mangalist entry already linked to another of the plugin's entries is answered `success: false`
  with `ask: { reason: 'linked_elsewhere', entry: { uuid, title }, message }` and nothing is written; sending `bookmark`
  again with `bookmarkEntry: uuid` makes the user's Bookmark of that entry, with no link, if the match still reaches it.
  A plugin built against 4.9.0 loads on a 4.10.0 host unchanged and shows the answer's `error`.
- **Reading from a workspace, and the user's acts (4.9.0, A43–A45).** Nothing in this package changes: the three
  are the host's. `read-now` opens the host's reader on the host's content or the plugin's, through the plugin's
  `retrieve.chapterList` and `retrieve.chapterPages` (A43); `find-in-mangalist` hands the entry's title to the host's
  global search (A44); and the host's bridge script tells a workspace which of its declared acts the signed-in user
  may use, `getUserActs()` and `onUserActsChanged(callback)` (A45). A plugin built against 4.8.0 loads on a 4.9.0
  host unchanged.
- **A page's icon and sentence (4.8.0, A42).** The settings document, at `settingsContractVersion` `1.2.0`, may say
  how its page reads: each card of `metadata.categories` may declare `pageIcon` (a Lucide icon name, kebab-case) and
  `pageDescription` (one plain sentence shown under the page's title). The first card on a page, by `order`, that
  declares one gives it; a page declaring neither shows the package icon and no sentence. Both optional; a `1.0.0` or
  `1.1.0` document still loads. `checkSettingsPlacement(doc)` reports either one present but not a non-empty string
  as a problem.
- **Where settings show (4.7.0, A41).** The settings document, at `settingsContractVersion` `1.1.0`, says where its
  settings show in the Settings modal: each card of `metadata.categories` may declare `page`, `pageOrder`, `group` and
  `groupOrder`, and each setting a `label` and plain `helpText`, shown as written. All optional; a `1.0.0` document
  still loads, its settings on one page named after the plugin. `checkSettingsPlacement(doc)` reports wrong types as
  problems and a setting without a label as a warning; `runConformance({ settingsDocument })` runs it as the
  `A41.settingsPlacement` case and returns the warnings.
- **A chapter's number and pages (4.5.0, A39).** A `listChapters` chapter may carry `chapterNumber` (the source's
  number, a decimal kept) and `pageCount` (the pages it states), each left out where the source states none, never
  `0` or a number read from the label; `validateResult` checks each when present. A plugin that offers no
  `retrieve.chapterList` builds at 4.4.0 unchanged.
- **What a source holds, and every hit (4.4.0, A32–A38).** A search candidate may carry `detail`
  (`PluginEntryRecord`): the record as far as the search response holds it, without its identity (the candidate
  keeps `pluginEntryId`, `canonicalUrl`, `cached`, `fetchedAt`; a search invents no `syncedAt`). `lookup` answers
  `PluginEntryDetail` with its `display` part (`PluginEntryDisplay`): everything the source holds for the entry, a
  second read of the source included, for Presenting only. A field the source does not hold is absent, never
  `null`, `''` or `[]`; `validateResult` says so. `seriesStatus` gains `cancelled` (`SERIES_STATUSES`).
  `search(query, options)` may carry `options.allHits` (Tracker Search only): answer every hit, your own filtering
  of hits skipped, at most the plugin's result cap, `resultCapOf(settings)` (its `search.resultCap` setting, 1–25,
  25 by default). Every candidate is an entry your `lookup` and `enrich` resolve by its `pluginEntryId` (A38): what
  the source holds about the series elsewhere is display information on it (`display.links`), never a candidate.
- **Results** — `perEntry()` for array offers (one result per entry, in order; a failure stays with its
  entry), `PluginError` (closed codes: `not_found`, `credential_rejected`, `rate_limited`, `offline`,
  `source_error`), `markCached()` for §2.4, `notFoundEntry()`. Never classify a `PluginError` with
  `instanceof`: use `isPluginError()` (two SDK copies exist at runtime).
- **The settings class** is generic: no plugin writes one.
- **The contract's tables** (`KNOWN_CAPABILITIES`, `OFFER_METHODS`, `OWN_READ_METHODS`, `OFFER_DOMAIN`,
  `DOMAIN_SIDE`, the version constants) and `validateResult` are exported; the host dispatches and validates with
  them.

## Testing

```js
const { runConformance, createStubAxios, createStubContext, callContext } = require('@manga-list/plugin-sdk/testing');
```

`runConformance({ WrapperClass, manifest, descriptor, initOptions, axios, context, credentials })` runs the
contract cases against a loaded `WrapperClass` — built by the SDK or by hand — and returns `{ passed, failed,
skipped }`. The cases that read what a source answers (4.4.0: `allHits` answers at least the filtered hits and at
most the cap; every candidate resolves by `lookup`) run against the plugin's own source fixture (`source` or
`axios`, or a `file-path` plugin's grant); against the generic source, which answers nothing, they are `skipped`.
For a `file-path` plugin, `credentials` are two path grants over fixture files, and the adapter cases run: the
grant required on every call, an unreadable source never answered empty, an unknown summary entry `not_found`,
a filter naming no schema field not applicable, `getEntry` of an unknown id `null`.

The subpath ships its type declarations (`testing/index.d.ts`, the `types` condition in the exports map), so a
checked test types the harness and its options (`RunConformanceOptions`, `ConformanceResult`).

```
npm test          # node --test
npm run typecheck # tsc --noEmit, strict, checkJs
```

## Delivery

No runtime dependencies: `http` wraps the host's injected client, the cache wraps the host's adapter. The host
depends on this package and, at start, install and reload, copies its installed copy to
`<appData>/plugins/node_modules/@manga-list/plugin-sdk`, where a plugin's plain
`require('@manga-list/plugin-sdk')` resolves by Node's walk-up from `<appData>/plugins/runtime/<package>/`.
