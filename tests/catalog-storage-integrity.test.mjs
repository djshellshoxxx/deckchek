import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogStore, emptyState, CATALOG_STORAGE_KEY } from '../app/catalog-store.js';

const ordinary = ['manufacturer', 'product', 'asset', 'venue', 'setup'];
const draft = entity => ({ id: `${entity}-one`, ...(entity === 'asset' ? { nickname: 'Deck' }
  : entity === 'product' ? { model: 'Deck' } : { name: 'Saved record' }), ...(entity === 'setup' ? { components: [] } : {}) });
const validState = () => {
  const state = emptyState();
  for (const entity of ordinary) state.catalog[entity] = [draft(entity)];
  state.catalog.legacyBucket = { untouched: ['catalog metadata'] };
  state.legacyMetadata = { retain: [false, null, 'operator notes'] };
  return state;
};
function memory(raw = null) {
  return { raw, writes: 0, readError: null, writeError: null,
    getItem(key) { assert.equal(key, CATALOG_STORAGE_KEY); if (this.readError) throw this.readError; return this.raw; },
    setItem(key, text) { assert.equal(key, CATALOG_STORAGE_KEY); this.writes++; if (this.writeError) throw this.writeError; this.raw = text; },
  };
}
const invalidValues = () => [
  '{broken', 'null', '[]', '{}', '', '{"catalog":null}', '{"catalog":[]}', '{"catalog":false}', '{"catalog":{}}', '{"catalog":{"asset":[]}}',
  ...[false, {}, [null], [{ id: '' }], [{ id: 'duplicate' }, { id: 'duplicate' }]].map(asset => JSON.stringify({ ...validState(), catalog: { ...validState().catalog, asset } })),
];
async function rejectedWithoutWrite(storage, action, expected) {
  const before = storage.raw, writes = storage.writes;
  let failure;
  try { await action(); } catch (error) { failure = error; }
  assert.equal(storage.raw, before, 'failed storage must retain its exact original bytes');
  assert.ok(failure, 'a failed read or write must reject rather than acknowledge success');
  if (expected) assert.equal(failure, expected, 'retain the original storage error');
  else assert.match(failure.message, /storage|catalog|invalid|unavailable/i);
  if (!storage.writeError) assert.equal(storage.writes, writes, 'invalid or unreadable state must not reach setItem');
}

for (const entity of ordinary) {
  test(`${entity} upsert preserves corrupt or incomplete catalog bytes`, async () => {
    for (const raw of invalidValues()) {
      const storage = memory(raw), store = createCatalogStore({ invoke: null, storage });
      await rejectedWithoutWrite(storage, () => store.upsert(entity, draft(entity)));
    }
  });
  test(`${entity} remove preserves corrupt or incomplete catalog bytes`, async () => {
    for (const raw of invalidValues()) {
      const storage = memory(raw), store = createCatalogStore({ invoke: null, storage });
      await rejectedWithoutWrite(storage, () => store.remove(entity, draft(entity).id));
    }
  });
}

test('ordinary collection reads distinguish malformed saved state from an absent key', async () => {
  for (const raw of invalidValues()) {
    const storage = memory(raw), store = createCatalogStore({ invoke: null, storage });
    for (const entity of ordinary) await rejectedWithoutWrite(storage, () => store.list(entity));
  }
  const storage = memory(), store = createCatalogStore({ invoke: null, storage });
  for (const entity of ordinary) assert.deepEqual(await store.list(entity), []);
  assert.equal(storage.raw, null); assert.equal(storage.writes, 0);
});

test('denied reads reject every ordinary CRUD path without overwriting existing metadata', async () => {
  const storage = memory(JSON.stringify(validState())), error = new Error('Storage permission denied');
  const store = createCatalogStore({ invoke: null, storage }); storage.readError = error;
  for (const entity of ordinary) for (const action of [() => store.list(entity), () => store.upsert(entity, draft(entity)), () => store.remove(entity, draft(entity).id)]) {
    await rejectedWithoutWrite(storage, action, error);
  }
});

for (const name of ['QuotaExceededError', 'SecurityError']) {
  test(`${name} never acknowledges ordinary inserts, edits or removals`, async () => {
    const storage = memory(JSON.stringify(validState())), error = new DOMException('Storage write rejected', name);
    const store = createCatalogStore({ invoke: null, storage }); storage.writeError = error;
    for (const entity of ordinary) for (const action of [
      () => store.upsert(entity, { ...draft(entity), id: 'new-record' }),
      () => store.upsert(entity, { ...draft(entity), notes: 'Unsaved edit' }),
      () => store.remove(entity, draft(entity).id),
    ]) await rejectedWithoutWrite(storage, action, error);
  });
}

test('unavailable or non-string storage cannot create a pretend Equipment record', async () => {
  for (const storage of [null, {}, { getItem: () => null }, { getItem: () => undefined, setItem() {} }, { getItem: () => 0, setItem() {} }]) {
    const store = createCatalogStore({ invoke: null, storage });
    for (const entity of ordinary) {
      await assert.rejects(store.upsert(entity, draft(entity)), /storage|catalog|invalid|unavailable/i);
      await assert.rejects(store.remove(entity, draft(entity).id), /storage|catalog|invalid|unavailable/i);
    }
  }
});

test('fresh and original-format catalogs keep successful return shapes and legacy metadata', async () => {
  for (const existing of [false, true]) {
    const legacy = validState();
    delete legacy.catalog.supportConfiguration;
    for (const field of ['deviceProfiles', 'productSpecs', 'deviceResults', 'midiMaps']) delete legacy[field];
    const storage = memory(existing ? JSON.stringify(legacy) : null), store = createCatalogStore({ invoke: null, storage });
    for (const entity of ordinary) {
      const saved = await store.upsert(entity, { ...draft(entity), notes: 'Persisted' });
      assert.equal(saved.id, draft(entity).id);
      assert.deepEqual((await createCatalogStore({ invoke: null, storage }).list(entity))[0], saved);
      if (entity === 'setup') assert.deepEqual(saved.components, []);
      else assert.equal(typeof saved.updatedAt, 'string');
      assert.equal(await store.remove(entity, saved.id), true);
      assert.equal(await store.remove(entity, saved.id), false);
    }
    if (existing) {
      const saved = JSON.parse(storage.raw);
      assert.deepEqual(saved.legacyMetadata, legacy.legacyMetadata);
      assert.deepEqual(saved.catalog.legacyBucket, legacy.catalog.legacyBucket);
    }
  }
});

const relatedWriters = store => [
  () => store.saveRun({ id: 'run', measurements: [], findings: [] }),
  () => store.syncDeviceProfiles([], { createAssets: false }),
  () => store.applyGear([], { retire: false }),
  () => store.saveDeviceTestResult({ assetId: 'asset-one', profileId: 'deck', testId: 'check', status: 'pass' }),
  () => store.saveMidiMap('asset-one', 'deck', { cc: 1 }),
  () => store.saveScanAlignment({ confidence: 1, scanA: { id: 'a' }, scanB: { id: 'b' } }),
];
test('other writers of the shared catalog key cannot bypass corrupt-state preservation', async () => {
  for (let i = 0; i < 6; i++) {
    const storage = memory('{broken'), store = createCatalogStore({ invoke: null, storage });
    await rejectedWithoutWrite(storage, relatedWriters(store)[i]);
  }
});
test('other writers of the shared catalog key propagate write acknowledgement failures', async () => {
  for (let i = 0; i < 6; i++) {
    const storage = memory(JSON.stringify(validState())), error = new Error('Quota exceeded');
    const store = createCatalogStore({ invoke: null, storage }); storage.writeError = error;
    await rejectedWithoutWrite(storage, relatedWriters(store)[i], error);
  }
});

test('a malformed shared container cannot silently discard an acknowledged learned map', async () => {
  const state = validState(); state.midiMaps = [];
  const storage = memory(JSON.stringify(state)), store = createCatalogStore({ invoke: null, storage });
  await rejectedWithoutWrite(storage, () => store.saveMidiMap('asset-one', 'deck', { cc: 1 }));
});

test('malformed known shared containers remain untouched by an otherwise valid Equipment edit', async () => {
  for (const [field, value] of [['runs', {}], ['alignments', null], ['deviceProfiles', []], ['productSpecs', false], ['deviceResults', {}], ['midiMaps', []]]) {
    const state = validState(); state[field] = value;
    const storage = memory(JSON.stringify(state)), store = createCatalogStore({ invoke: null, storage });
    await rejectedWithoutWrite(storage, () => store.upsert('asset', { ...draft('asset'), nickname: 'Unsaved' }));
  }
});

test('native ordinary CRUD keeps its commands and never touches browser storage', async () => {
  const calls = [], storage = { getItem() { assert.fail('native read used browser storage'); }, setItem() { assert.fail('native write used browser storage'); } };
  const store = createCatalogStore({ storage, invoke: async (command, args) => { calls.push([command, args]); return command === 'catalog_upsert' ? args.record : command === 'catalog_delete' ? true : []; } });
  for (const entity of ordinary) {
    assert.deepEqual(await store.list(entity), []);
    assert.deepEqual(await store.upsert(entity, draft(entity)), draft(entity));
    assert.equal(await store.remove(entity, draft(entity).id), true);
  }
  assert.deepEqual(calls.map(([command]) => command), ordinary.flatMap(() => ['catalog_list', 'catalog_upsert', 'catalog_delete']));
});
