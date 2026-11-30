'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runConformance, createStubAxios, createStubContext } = require('../testing/index.cjs');
const fixture = require('./fixtures/throwaway.cjs');
const { PluginError } = require('../index.cjs');

/** @param {{ failed: Array<{ id: string }> }} report */
const failedIds = (report) => report.failed.map((f) => f.id);

test('the throwaway definition, every tracker offer bound, passes every case with 0 failures', async () => {
    const axios = createStubAxios(fixture.sourceHandler);
    const report = await runConformance({
        WrapperClass: fixture.descriptor.WrapperClass,
        descriptor: fixture.descriptor,
        manifest: fixture.manifest,
        initOptions: { context: createStubContext({ axios }) },
        axios,
        credentials: [{ apiKey: 'good' }, { apiKey: 'good' }],
    });
    assert.deepEqual(report.failed, []);
    for (const id of [
        'F12.search.lookup.has-lookup',
        'IV.no-public-method-outside-the-contract',
        'result.pullProgress',
        'result.summarizeEntries',
        'status.returned-is-the-source-token',
        'status.subscribe-refuses-a-host-status',
        'F3.getReadingList-without-a-credential-is-rejected',
        'perEntry.unsubscribe-never-throws-for-the-batch',
        'unsubscribe.is-idempotent',
        'F11.no-identity-leaks-across-calls',
        'F11.cache-keys-name-the-scope',
        'A35.allHits-answers-at-least-the-filtered-hits-and-at-most-the-cap',
        'A38.every-candidate-resolves-by-lookup',
    ]) {
        assert.ok(report.passed.includes(id), `ran and passed ${id}`);
    }
});

/**
 * A 3.x-style wrapper with the analysis's defects: a held credential, a list cache keyed by nothing,
 * the host status on the wire, a silent [] without a credential, a batch throw, a method outside the
 * contract, a declared offer with no method, and a synchronous getStatus.
 */
class Legacy {
    static async init(/** @type {any} */ options) {
        const instance = new Legacy();
        instance.http = options.httpClientFactory();
        instance.cache = options.context.cache;
        return instance;
    }
    /** @param {any} credential */
    setCredentials(credential) { this.credential = credential; }
    async initialize() { return { status: 'ok' }; }
    getStatus() { return { status: 'ok' }; }
    async search() { return [{ trackerId: '1', title: 'One', confidence: 90 }]; }
    async getReadingList() {
        if (!this.credential) return [];
        const cached = await this.cache.getValue('_library_list');
        if (cached) return cached;
        const login = await this.http.post('/login', { apiKey: this.credential.apiKey });
        await this.http.get('/me/library', { headers: { Authorization: login.data.token } });
        const list = [{ pluginEntryId: '1', title: null, canonicalUrl: null, status: 'READING', chapter: null, rating: null, volume: null, listId: null, priority: null, lastUpdated: null }];
        await this.cache.setValue('_library_list', list);
        return list;
    }
    async unsubscribe() { throw new Error('remove failed'); }
    compareProgress() { return {}; }
}
const legacyManifest = {
    pluginName: 'legacy',
    capabilities: ['credential', 'search.query', 'search.lookup', 'sync.list', 'subscribe.remove'],
    syncOptions: { statusVocabulary: { READING: 'reading', COMPLETED: 'completed', PLAN_TO_READ: 'planned', ON_HOLD: 'paused', DROPPED: 'dropped', RE_READING: null } },
};

test('the 3.x harness runs a legacy wrapper red, case by case, against the analysis\'s findings', async () => {
    const report = await runConformance({ WrapperClass: Legacy, manifest: legacyManifest, harness: '3.x' });
    const ids = failedIds(report);
    for (const expected of [
        'F12.search.lookup.has-lookup',
        'IV.no-public-method-outside-the-contract',
        'lifecycle.getStatus-is-cheap',
        'result.search',
        'status.returned-is-the-source-token',
        'F3.getReadingList-without-a-credential-is-rejected',
        'perEntry.unsubscribe-never-throws-for-the-batch',
        'F11.no-identity-leaks-across-calls',
        'F11.cache-keys-name-the-scope',
        'callContext.search-refuses-a-call-without-one',
    ]) {
        assert.ok(ids.includes(expected), `red: ${expected} (got ${ids.join(', ')})`);
    }
    assert.equal(report.failed.find((f) => f.id === 'harness.init'), undefined, 'the harness built it');
    const kinds = new Set(report.failed.map((f) => f.kind));
    assert.ok(kinds.has('structure') && kinds.has('shape') && kinds.has('behaviour'));
    assert.equal(report.failed.find((f) => f.id === 'F3.getReadingList-without-a-credential-is-rejected')?.finding, 'F3');
    assert.match(JSON.stringify(report.failed.find((f) => f.id === 'IV.no-public-method-outside-the-contract')), /compareProgress.*A13/);
});

test('a class whose init throws is one harness failure, and nothing else runs', async () => {
    class Broken { static async init() { throw new Error('needs a factory'); } }
    const report = await runConformance({ WrapperClass: Broken, manifest: { pluginName: 'b', capabilities: ['search.query'] } });
    assert.deepEqual(report.failed.map((f) => [f.id, f.kind]), [['F12.search.query.has-search', 'structure'], ['harness.init', 'harness']]);
});

/**
 * 4.4.0's search cases: a search whose `allHits` answers fewer hits than without it, and whose candidates do not
 * resolve by `lookup`.
 */
class Lossy {
    static async init() { return new Lossy(); }
    async initialize() { return { status: 'ok' }; }
    async getStatus() { return { status: 'ok' }; }
    /** @param {string} _query @param {{ allHits?: boolean } | undefined} options @param {unknown} ctx */
    async search(_query, options, ctx) {
        if (!ctx) throw new PluginError('host_contract_violation', 'no callContext');
        return options && options.allHits ? [] : [{ pluginEntryId: 'site-list:1', title: 'One', confidence: 1, canonicalUrl: null }];
    }
    /** @param {string} id @param {unknown} ctx */
    async lookup(id, ctx) {
        if (!ctx) throw new PluginError('host_contract_violation', 'no callContext');
        throw new PluginError('not_found', `no entry '${id}'`);
    }
}
const lossyManifest = { pluginName: 'lossy', capabilities: ['search.query', 'search.lookup'] };

test('A35, A38: allHits answering fewer hits, and a candidate lookup cannot resolve, each fail their case', async () => {
    const report = await runConformance({ WrapperClass: Lossy, manifest: lossyManifest, source: () => ({ status: 200, data: {} }) });
    const failed = failedIds(report);
    assert.ok(failed.includes('A35.allHits-answers-at-least-the-filtered-hits-and-at-most-the-cap'), failed.join(', '));
    assert.ok(failed.includes('A38.every-candidate-resolves-by-lookup'), failed.join(', '));
    assert.deepEqual(report.skipped, []);
});

test('A35, A38: against the generic source, which answers nothing, both are skipped, never passed', async () => {
    const report = await runConformance({ WrapperClass: Lossy, manifest: lossyManifest });
    assert.ok(report.skipped.includes('A35.allHits-answers-at-least-the-filtered-hits-and-at-most-the-cap'));
    assert.ok(report.skipped.includes('A38.every-candidate-resolves-by-lookup'));
    assert.ok(!report.passed.some((id) => id.startsWith('A35.') || id.startsWith('A38.')));
});

test('A41 (4.7.0): given the settings document, its placement is a case, and a setting without a label a warning', async () => {
    const axios = createStubAxios(fixture.sourceHandler);
    const base = {
        WrapperClass: fixture.descriptor.WrapperClass,
        descriptor: fixture.descriptor,
        manifest: fixture.manifest,
        initOptions: { context: createStubContext({ axios }) },
        axios,
        credentials: /** @type {[unknown, unknown]} */ ([{ apiKey: 'good' }, { apiKey: 'good' }]),
    };
    const without = await runConformance(base);
    assert.deepEqual(without.warnings, []);
    assert.ok(!without.passed.includes('A41.settingsPlacement'));
    const report = await runConformance({
        ...base,
        settingsDocument: {
            metadata: { componentName: 'ThrowawayAPI', settingsContractVersion: '1.1.0', categories: [{ id: 'general', page: 'Throwaway', group: 'Plugin settings' }] },
            schema: { 'search.resultCap': { type: 'number', category: 'general' } },
            settings: {},
        },
    });
    assert.deepEqual(report.failed, []);
    assert.ok(report.passed.includes('A41.settingsPlacement'));
    assert.deepEqual(report.warnings, ["setting 'search.resultCap' has no label: the Settings modal shows its key"]);
});

test('A42 (4.8.0): a page icon or sentence that is not a non-empty string fails the placement case', async () => {
    const axios = createStubAxios(fixture.sourceHandler);
    const card = { id: 'general', page: 'Throwaway', order: 10 };
    const run = (/** @type {Record<string, any>} */ extra) => runConformance({
        WrapperClass: fixture.descriptor.WrapperClass,
        descriptor: fixture.descriptor,
        manifest: fixture.manifest,
        initOptions: { context: createStubContext({ axios }) },
        axios,
        credentials: /** @type {[unknown, unknown]} */ ([{ apiKey: 'good' }, { apiKey: 'good' }]),
        settingsDocument: {
            metadata: { componentName: 'ThrowawayAPI', settingsContractVersion: '1.2.0', categories: [{ ...card, ...extra }] },
            schema: { 'search.resultCap': { type: 'number', category: 'general', label: 'Results kept per search' } },
            settings: {},
        },
    });
    const good = await run({ pageIcon: 'package', pageDescription: 'How Manga List works with Throwaway.' });
    assert.deepEqual(good.failed, []);
    assert.ok(good.passed.includes('A41.settingsPlacement'));
    const bad = await run({ pageIcon: '', pageDescription: 42 });
    assert.ok(bad.failed.some((f) => f.id === 'A41.settingsPlacement'));
});
