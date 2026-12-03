import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogStore, CATALOG_STORAGE_KEY } from '../app/catalog-store.js';
import { loadProfiles } from '../app/devices/library.js';
import { ensureLibrary, lib, refreshUnits } from '../app/ui/devices/library-state.js';
import { createDevicesScreen } from '../app/ui/screens/devices.js';
import { store, on, settings } from '../app/ui/state.js';
import { deferred, installServiceDom, settle } from './fixtures/service-screen-dom.mjs';

const profile = id => ({
  schemaVersion: 1, id, manufacturer: 'Integrity fixture', model: id, category: 'controller',
  summary: `Profile for ${id}`, documents: [],
  specs: [{ key: 'test-value', value: 1, confidence: 'confirmed', source: 'Self-authored fixture' }],
  tests: [{ id: 'inspection', title: 'Inspect the unit', method: 'manual:inspection', category: 'mechanical', steps: ['Inspect'] }],
});
const PROFILES = ['unit-a', 'unit-b', 'unit-c'].map(profile);
const index = profiles => ({ schemaVersion: 1, profiles });

async function fixture(t, { native = false } = {}) {
  const previous = { ...lib }, records = new Map();
  const storage = { getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, String(value)) };
  const browser = createCatalogStore({ invoke: null, storage });
  const synced = await browser.syncDeviceProfiles(PROFILES, { createAssets: true });
  const assets = await browser.list('asset');
  for (const asset of assets) await browser.upsert('asset', { ...asset, serialNumber: `serial-${asset.id}`, fixtureMetadata: { preserve: true } });
  await browser.saveDeviceTestResult({ assetId: synced[2].assetId, profileId: PROFILES[2].id, testId: 'inspection', status: 'pass', detail: { original: true } });
  await browser.saveMidiMap(synced[2].assetId, PROFILES[2].id, { controls: [{ id: 'original-control' }], original: true });
  const nativeCalls = [];
  const nativeStore = createCatalogStore({ invoke: async (command, args) => {
    nativeCalls.push([command, args]);
    if (command === 'wizard_has_user_data') return true;
    if (command === 'catalog_list') return browser.list(args.entity);
    if (command === 'device_test_results') return browser.listDeviceTestResults(args.assetId);
    if (command === 'device_profiles_sync') return args.profiles.map(p => ({ profileId: p.id, productId: synced.find(row => row.profileId === p.id)?.productId, created: false, changed: false, assetId: null }));
    throw new Error(`Unexpected native call: ${command}`);
  }, storage: { getItem() { throw new Error('Native sync must not read browser storage'); } } });
  const catalog = native ? nativeStore : browser;
  const syncCalls = [], fetched = [];
  let manifest = index(PROFILES.map(p => p.id)), failures = new Set(), replacements = new Map(), indexPending = null, syncPending = null;
  t.mock.method(globalThis, 'fetch', async url => {
    const path = String(url); fetched.push(path);
    if (path === './devices/index.json') {
      const selected = structuredClone(manifest);
      if (indexPending) await indexPending;
      return { ok: true, json: async () => selected };
    }
    const id = path.match(/^\.\/devices\/profiles\/([^/]+)\.json$/)?.[1];
    if (failures.has(id)) return { ok: false, status: 503 };
    const value = replacements.has(id) ? replacements.get(id) : PROFILES.find(p => p.id === id);
    return { ok: value !== undefined, status: 404, json: async () => structuredClone(value) };
  });
  t.mock.method(store, 'syncDeviceProfiles', async (...args) => {
    syncCalls.push(structuredClone(args));
    if (syncPending) await syncPending;
    return catalog.syncDeviceProfiles(...args);
  });
  t.mock.method(store, 'list', (...args) => catalog.list(...args));
  t.mock.method(store, 'listDeviceTestResults', (...args) => catalog.listDeviceTestResults(...args));
  await ensureLibrary({ force: true });
  syncCalls.length = 0; nativeCalls.length = 0; fetched.length = 0;
  let catalogEvents = 0;
  const off = on('catalog', () => { catalogEvents++; });
  t.after(() => { off(); Object.assign(lib, previous); });
  return {
    browser, synced, storage, syncCalls, nativeCalls, fetched,
    raw: () => storage.getItem(CATALOG_STORAGE_KEY),
    saved: () => JSON.parse(storage.getItem(CATALOG_STORAGE_KEY)),
    events: () => catalogEvents,
    setManifest(value) { manifest = value; },
    fail(...ids) { failures = new Set(ids); },
    replace(id, value) { replacements.set(id, value); },
    recover() { failures.clear(); replacements.clear(); manifest = index(PROFILES.map(p => p.id)); },
    holdIndex(promise) { indexPending = promise; },
    holdSync(promise) { syncPending = promise; },
  };
}

test('partial device loading never syncs or retires persisted equipment, and a full retry preserves identity', async t => {
  const f = await fixture(t), before = f.raw(), original = f.saved(), products = new Map(lib.products);
  f.fail('unit-b'); f.replace('unit-c', { ...PROFILES[2], specs: null });
  await ensureLibrary({ force: true });
  assert.equal(f.raw(), before, 'every saved catalog byte survives mixed fetch/validation failure');
  assert.equal(f.syncCalls.length, 0, 'partial profiles are not retirement authority');
  assert.equal(f.events(), 0);
  assert.deepEqual(lib.products, products);
  assert.deepEqual(lib.profiles.map(p => p.id), ['unit-a']);
  assert.deepEqual(lib.problems.map(p => p.id).sort(), ['unit-b', 'unit-c']);
  assert.match(lib.syncError, /incomplete|did not load completely/i);
  assert.equal(lib.created, 0);
  f.recover(); await ensureLibrary({ force: true });
  assert.equal(f.syncCalls.length, 1); assert.equal(lib.syncError, null); assert.equal(lib.error, null);
  const recovered = f.saved();
  assert.deepEqual(recovered.catalog.asset, original.catalog.asset, 'unit IDs, serials, metadata and active state are unchanged');
  assert.deepEqual(recovered.deviceResults, original.deviceResults);
  assert.deepEqual(recovered.midiMaps, original.midiMaps);
  assert.deepEqual(recovered.productSpecs.map(({ retrievedAt, ...row }) => row), original.productSpecs.map(({ retrievedAt, ...row }) => row));
});

test('all failed profiles leave persistence untouched and keep a visible retryable sync failure', async t => {
  const f = await fixture(t), before = f.raw();
  f.fail(...PROFILES.map(p => p.id));
  await ensureLibrary({ force: true });
  assert.equal(f.raw(), before); assert.equal(f.syncCalls.length, 0);
  assert.equal(lib.problems.length, 3); assert.equal(lib.profiles.length, 0);
  assert.match(lib.syncError, /incomplete|did not load completely/i);
});

test('a profile with a different identity cannot authorize retirement of its expected identity', async t => {
  const f = await fixture(t), before = f.raw();
  f.replace('unit-b', { ...PROFILES[1], id: 'unexpected-profile' });
  await ensureLibrary({ force: true });
  assert.equal(f.raw(), before); assert.equal(f.syncCalls.length, 0);
  assert.deepEqual(lib.problems.map(p => p.id), ['unit-b']);
});

test('the profile index must have the supported version and unique valid identities before any profile fetch', async () => {
  for (const manifest of [null, [], {}, { profiles: ['unit-a'] }, { schemaVersion: 2, profiles: ['unit-a'] },
    { schemaVersion: 1, profiles: null }, index(['unit-a', 'unit-a']), index(['unit-a', '../other']),
    index(['unit-a', null]), index(['unit-a', 1]), index(['unit-a', {}]), index(['unit-a', ''])]) {
    const paths = [];
    await assert.rejects(loadProfiles({ fetchJson: async path => { paths.push(path); return path.endsWith('index.json') ? manifest : PROFILES[0]; } }), /device profile index/i);
    assert.deepEqual(paths, ['./devices/index.json']);
  }
});

test('a malformed index is never an apparently successful catalog sync', async t => {
  const f = await fixture(t), before = f.raw();
  f.setManifest(index(['unit-a', 'unit-a']));
  await ensureLibrary({ force: true });
  assert.equal(f.raw(), before); assert.equal(f.syncCalls.length, 0);
  assert.match(lib.error, /device profile index/i);
  assert.deepEqual(f.fetched, ['./devices/index.json']);
});

test('a completely loaded intentional subset still retires unshipped profiles and preserves referenced history', async t => {
  const f = await fixture(t), original = f.saved();
  f.setManifest(index(['unit-a']));
  await ensureLibrary({ force: true });
  assert.equal(f.syncCalls.length, 1); assert.equal(lib.error, null); assert.equal(lib.syncError, null);
  const next = f.saved();
  assert.ok(!next.catalog.asset.some(row => row.id === f.synced[1].assetId));
  assert.equal(next.catalog.asset.find(row => row.id === f.synced[2].assetId).isDeleted, true);
  assert.deepEqual(next.deviceResults, original.deviceResults);
  assert.deepEqual(next.midiMaps, original.midiMaps);
});

test('a valid empty manifest retains the existing empty-set no-retirement behavior', async t => {
  const f = await fixture(t), before = f.raw();
  f.setManifest(index([])); await ensureLibrary({ force: true });
  assert.equal(f.raw(), before); assert.equal(lib.error, null); assert.equal(lib.syncError, null);
});

test('the real native bridge receives no pruning command for an incomplete library', async t => {
  const f = await fixture(t, { native: true });
  f.fail('unit-b'); await ensureLibrary({ force: true });
  assert.equal(f.syncCalls.length, 0);
  assert.ok(!f.nativeCalls.some(([command]) => command === 'device_profiles_sync'));
  f.recover(); await ensureLibrary({ force: true });
  const calls = f.nativeCalls.filter(([command]) => command === 'device_profiles_sync');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].profiles.map(p => p.id), PROFILES.map(p => p.id));
  assert.equal(calls[0][1].createAssets, false, 'the setup wizard still owns gear creation');
});

for (const stage of ['index', 'sync']) {
  test(`forced library retries coalesce during pending ${stage}, so competing authoritative syncs cannot race`, async t => {
    const f = await fixture(t), pending = deferred();
    if (stage === 'index') f.holdIndex(pending.promise); else f.holdSync(pending.promise);
    const first = ensureLibrary({ force: true });
    await settle();
    const second = ensureLibrary({ force: true });
    await settle(); pending.resolve();
    await Promise.all([first, second]);
    assert.equal(first, second, 'a forced retry shares the still-running request');
    assert.equal(f.syncCalls.length, 1); assert.equal(lib.loading, false);
    f.holdIndex(null); f.holdSync(null);
    await ensureLibrary({ force: true });
    assert.equal(f.syncCalls.length, 2, 'an explicit retry after completion starts a new attempt');
  });
}

async function screenFixture(t) {
  installServiceDom(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t), previousSelection = settings.deviceUnits;
  settings.deviceUnits = {};
  const extra = await f.browser.upsert('asset', { productId: lib.products.get('unit-a'), nickname: 'Second unit A', serialNumber: 'second-unit-a' });
  await refreshUnits();
  const section = document.createElement('section'); document.getElementById('main').append(section);
  const screen = createDevicesScreen(section);
  t.after(() => {
    screen.onHide(); section.hidden = true; section.remove();
    if (previousSelection === undefined) delete settings.deviceUnits; else settings.deviceUnits = previousSelection;
  });
  return { ...f, section, screen, extra };
}

test('Devices offers an explicit library Retry and preserves the selected unit without reviving a retired view', async t => {
  const f = await screenFixture(t);
  f.section.querySelector('[data-device="unit-a"]').querySelector('.dev-card-main').dispatch('click');
  const select = f.section.querySelector('#dev-unit'); select.value = f.extra.id; select.dispatch('change');
  await settle();
  f.fail('unit-b'); await ensureLibrary({ force: true });
  const retry = f.section.querySelector('#dev-library-retry');
  assert.ok(retry, 'a partial-load warning has a Retry control even in device detail');
  assert.match(f.section.querySelector('#dev-alerts').textContent, /incomplete|did not load completely/i);
  f.recover(); const pending = deferred(); f.holdIndex(pending.promise);
  retry.dispatch('click'); retry.dispatch('click'); await settle();
  assert.equal(retry.disabled, true); assert.equal(lib.loading, true);
  pending.resolve(); await ensureLibrary(); await settle(); f.holdIndex(null);
  assert.equal(f.section.querySelector('h1').textContent, 'unit-a');
  assert.equal(f.section.querySelector('#dev-unit').value, f.extra.id);
  assert.equal(f.section.querySelector('#dev-library-retry'), null);
  const fetches = f.fetched.length;
  retry.dispatch('click'); await settle(); assert.equal(f.fetched.length, fetches, 'a detached old Retry has no authority');

  f.fail('unit-b'); await ensureLibrary({ force: true });
  f.recover(); const later = deferred(); f.holdIndex(later.promise);
  f.section.querySelector('#dev-library-retry').dispatch('click');
  f.section.querySelector('#dev-back').dispatch('click');
  later.resolve(); await ensureLibrary(); await settle();
  assert.equal(f.section.querySelector('h1').textContent, 'Devices', 'completion refreshes the current view instead of reopening old detail');
  f.section.querySelector('[data-device="unit-a"]').querySelector('.dev-card-main').dispatch('click');
  assert.equal(f.section.querySelector('#dev-unit').value, f.extra.id);
});

test('Devices distinguishes all profile fetches failing from a genuinely empty manifest and can retry', async t => {
  const f = await screenFixture(t), before = f.raw();
  f.fail(...PROFILES.map(p => p.id)); await ensureLibrary({ force: true });
  assert.equal(f.raw(), before);
  assert.match(f.section.textContent, /No device profiles could be loaded/);
  assert.doesNotMatch(f.section.textContent, /index\.json lists no profiles/);
  const retry = f.section.querySelector('#dev-library-retry'); assert.ok(retry);
  f.recover(); retry.dispatch('click'); await ensureLibrary(); await settle();
  assert.ok(f.section.querySelector('[data-device="unit-b"]'));
  assert.equal(f.section.querySelector('#dev-library-retry'), null);
  assert.deepEqual((await f.browser.list('asset')).map(row => row.id).sort(), JSON.parse(before).catalog.asset.map(row => row.id).sort());
});
