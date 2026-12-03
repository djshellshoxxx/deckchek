// Production Equipment screen and browser catalog store; only the DOM/storage host is replaced.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { installServiceDom, deferred, settle } from './fixtures/service-screen-dom.mjs';
import { createCatalogStore, emptyState, CATALOG_STORAGE_KEY } from '../app/catalog-store.js';

const document = installServiceDom({ after });
window.addEventListener = () => {}; window.removeEventListener = () => {};
const createElement = document.createElement.bind(document);
document.createElement = tag => {
  const element = createElement(tag);
  if (tag === 'form') Object.defineProperty(element, 'elements', { get: () => Object.fromEntries(element.querySelectorAll('[name]').map(input => [input.name, input])) });
  if (tag === 'textarea') Object.defineProperty(element, 'value', { get() { return this._value ?? this.textContent; }, set(value) { this._value = String(value); } });
  return element;
};
const dialog = document.createElement('dialog'); dialog.id = 'confirm-dialog';
dialog.innerHTML = '<h2 id="confirm-title"></h2><p id="confirm-body"></p><button id="confirm-ok"></button><button id="confirm-cancel"></button>';
document.body.append(dialog);
const { createEquipmentScreen } = await import('../app/ui/screens/equipment.js');

function catalog() {
  const data = emptyState();
  data.catalog.asset = [{ id: 'a', nickname: 'Saved deck' }];
  data.catalog.venue = [{ id: 'v', name: 'Saved venue' }];
  return data;
}
function mount(t, { raw = JSON.stringify(catalog()), wrap = store => store, readFailureAt = null } = {}) {
  t.mock.method(globalThis, 'setTimeout', () => 0);
  for (const id of ['toasts', 'sr-polite', 'sr-assertive']) document.getElementById(id).replaceChildren();
  const storage = { raw, failWrite: false, reads: 0,
    getItem(key) { assert.equal(key, CATALOG_STORAGE_KEY); if (++this.reads === readFailureAt) throw new Error('Temporary catalog read failure'); return this.raw; },
    setItem(key, value) { assert.equal(key, CATALOG_STORAGE_KEY); if (this.failWrite) throw new DOMException('Storage is full', 'QuotaExceededError'); this.raw = value; },
  };
  const durable = createCatalogStore({ invoke: null, storage }), store = wrap(durable);
  const host = document.createElement('section'); document.body.append(host);
  const screen = createEquipmentScreen(host, { store });
  t.after(() => { screen.onHide(); host.remove(); });
  return { host, screen, store: durable, storage,
    choose(entity) { host.querySelector(`#eq-tab-${entity}`).dispatch('click'); },
    add() { host.querySelector('#eq-add').dispatch('click'); },
    open(name) { const button = host.querySelectorAll('.record-main').find(button => button.textContent.includes(name)); assert.ok(button); button.dispatch('click'); },
    field(name) { const input = host.querySelector('#eq-editor').querySelector(`[name="${name}"]`); assert.ok(input, name); return input; },
    submit() { host.querySelector('#eq-editor').querySelector('form').dispatch('submit'); },
    editor() { return host.querySelector('#eq-editor'); },
    rows() { return host.querySelector('#eq-rows'); },
    retry() { const button = host.querySelector('#eq-load-retry'); assert.ok(button, 'the failed collection needs an explicit retry'); button.dispatch('click'); return button; },
  };
}

test('corrupt Equipment storage is a visible load failure with recovery, never a fresh empty catalog', async t => {
  const s = mount(t, { raw: '{broken' }); await settle();
  assert.match(s.rows().textContent, /could not.*load|could not be loaded/i);
  assert.doesNotMatch(s.rows().textContent, /No assets yet/);
  assert.equal(s.host.querySelector('#eq-add').disabled, true);
  assert.equal(s.storage.raw, '{broken');
  s.storage.raw = JSON.stringify(catalog()); const restored = s.storage.raw;
  s.retry(); await settle();
  assert.match(s.rows().textContent, /Saved deck/);
  assert.equal(s.host.querySelector('#eq-add').disabled, false);
  assert.equal(s.host.querySelector('#eq-load-retry'), null);
  assert.equal(s.storage.raw, restored, 'retry reads the recovered catalog without rewriting it');
});

for (const entity of ['manufacturer', 'product', 'asset', 'venue', 'setup']) {
  test(`${entity} save retains its draft after failed persistence and retries once without a false success`, async t => {
    const ids = [];
    const s = mount(t, { wrap: durable => ({ ...durable, upsert: async (kind, record) => { ids.push(record.id); return durable.upsert(kind, record); } }) });
    await settle(); s.choose(entity); s.add();
    const field = entity === 'asset' ? 'nickname' : entity === 'product' ? 'model' : 'name';
    s.field(field).value = 'Unsaved draft';
    const before = s.storage.raw; s.storage.failWrite = true; s.submit(); await settle();
    assert.equal(s.storage.raw, before);
    assert.match(s.editor().textContent, /Could not save.*Storage is full/);
    assert.equal(s.field(field).value, 'Unsaved draft');
    assert.equal(s.editor().querySelector('[type="submit"]').disabled, false);
    assert.equal(document.getElementById('toasts').querySelectorAll('.toast-success').length, 0);
    s.storage.failWrite = false; s.submit(); await settle();
    assert.equal(ids.length, 2); assert.equal(ids[0], ids[1], 'retry keeps one draft identity');
    assert.equal((await s.store.list(entity)).filter(record => record[field] === 'Unsaved draft').length, 1);
    assert.equal(document.getElementById('toasts').querySelectorAll('.toast-success').length, 1);
  });
}

test('Equipment deletion cannot remove a displayed record or announce success after a rejected write', async t => {
  const s = mount(t); await settle();
  const remove = () => { s.host.querySelectorAll('button').find(button => button.getAttribute('aria-label') === 'Delete Saved deck').dispatch('click'); dialog.close('confirm'); };
  const before = s.storage.raw; s.storage.failWrite = true; remove(); await settle();
  assert.equal(s.storage.raw, before); assert.match(s.rows().textContent, /Saved deck/);
  assert.match(document.getElementById('toasts').textContent, /Delete failed.*Storage is full/);
  assert.doesNotMatch(document.getElementById('toasts').textContent, /Deleted Saved deck/);
  s.storage.failWrite = false; remove(); await settle();
  assert.deepEqual(await s.store.list('asset'), []);
  assert.match(document.getElementById('toasts').textContent, /Deleted Saved deck/);
});

test('a failed collection retry cannot reselect its tab or replace a newer unsaved form', async t => {
  const retry = deferred(); let assetReads = 0;
  const s = mount(t, { wrap: durable => ({ ...durable, list: entity => {
    if (entity !== 'asset') return durable.list(entity);
    assetReads++;
    return assetReads === 1 ? Promise.reject(new Error('Asset inventory unavailable')) : retry.promise.then(() => durable.list(entity));
  } }) });
  await settle(); assert.match(s.rows().textContent, /Asset inventory unavailable/); s.retry();
  s.choose('venue'); s.open('Saved venue'); s.field('name').value = 'Current venue draft';
  retry.resolve(); await settle();
  assert.equal(s.host.querySelector('#eq-tab-venue').getAttribute('aria-selected'), 'true');
  assert.equal(s.field('name').value, 'Current venue draft');
  assert.doesNotMatch(s.rows().textContent, /Asset inventory unavailable/);
  s.choose('asset'); assert.match(s.rows().textContent, /Saved deck/);
});

test('a detached retry control cannot start a load for a different current tab', async t => {
  let reads = 0;
  const s = mount(t, { wrap: durable => ({ ...durable, list: entity => {
    reads++; return entity === 'asset' ? Promise.reject(new Error('Asset inventory unavailable')) : durable.list(entity);
  } }) });
  await settle(); const old = s.host.querySelector('#eq-load-retry'); assert.ok(old);
  s.choose('venue'); const before = reads; old.dispatch('click'); await settle();
  assert.equal(reads, before); assert.equal(s.host.querySelector('#eq-tab-venue').getAttribute('aria-selected'), 'true');
});

function linkedCatalog() {
  const data = catalog();
  data.catalog.manufacturer = [{ id: 'maker-a', name: 'Saved maker' }, { id: 'maker-b', name: 'Other maker' }];
  data.catalog.product = [{ id: 'product-a', model: 'Saved product', category: 'turntable', manufacturerId: 'maker-a' }, { id: 'product-b', model: 'Other product', category: 'turntable' }];
  data.catalog.asset[0].productId = 'product-a';
  data.catalog.asset.push({ id: 'b', nickname: 'Other deck', productId: 'product-b' });
  data.catalog.venue.push({ id: 'other-venue', name: 'Other venue' });
  data.catalog.setup = [{ id: 'setup-a', name: 'Saved setup', venueId: 'v', components: [{ id: 'component-a', role: 'turntable', assetId: 'a', position: 'left', settingsSnapshotId: 'settings-a' }] }];
  return data;
}
const references = [
  { entity: 'asset', label: 'Saved deck', text: 'nickname', field: 'productId', dependency: 'product', original: 'product-a', other: 'product-b', readFailureAt: 2 },
  { entity: 'product', label: 'Saved product', text: 'model', field: 'manufacturerId', dependency: 'manufacturer', original: 'maker-a', other: 'maker-b', readFailureAt: 3 },
  { entity: 'setup', label: 'Saved setup', text: 'name', field: 'venueId', dependency: 'venue', original: 'v', other: 'other-venue', readFailureAt: 5 },
];

for (const ref of references) {
  test(`a one-time ${ref.dependency} read failure cannot clear ${ref.entity}.${ref.field} on a text edit`, async t => {
    const s = mount(t, { raw: JSON.stringify(linkedCatalog()), readFailureAt: ref.readFailureAt });
    await settle(); s.choose(ref.entity); s.open(ref.label); s.field(ref.text).value = 'Rename only';
    s.submit(); await settle();
    assert.equal((await s.store.list(ref.entity))[0][ref.field], ref.original, 'editing text cannot discard the existing association');
  });

  test(`${ref.entity} reference recovery preserves the draft and focus before allowing deliberate reference edits`, async t => {
    const s = mount(t, { raw: JSON.stringify(linkedCatalog()), readFailureAt: ref.readFailureAt });
    await settle(); s.choose(ref.entity); s.open(ref.label);
    const form = s.editor().querySelector('form'), select = s.field(ref.field), input = s.field(ref.text);
    input.value = 'Unsaved rename'; input.focus();
    assert.equal(select.value, ref.original); assert.equal(select.disabled, true);
    assert.equal(form.querySelector('[type="submit"]').disabled, true);
    assert.match(s.host.textContent, /Temporary catalog read failure/);
    const before = s.storage.raw; s.submit(); await settle(); assert.equal(s.storage.raw, before);
    const retry = s.host.querySelector(`#eq-reference-retry-${ref.dependency}`); assert.ok(retry);
    retry.dispatch('click'); await settle();
    assert.equal(s.editor().querySelector('form'), form); assert.equal(s.field(ref.field), select);
    assert.equal(select.value, ref.original); assert.equal(select.disabled, false);
    assert.equal(input.value, 'Unsaved rename'); assert.equal(document.activeElement, input);
    assert.equal(form.querySelector('[type="submit"]').disabled, false);
    assert.equal(s.host.querySelector(`#eq-reference-retry-${ref.dependency}`), null);
    assert.ok(select.options.some(option => option.value === ref.other), 'recovery refreshes all reference choices in place');
    s.submit(); await settle();
    let record = (await s.store.list(ref.entity))[0];
    assert.equal(record[ref.text], 'Unsaved rename'); assert.equal(record[ref.field], ref.original);
    s.field(ref.field).value = ref.other; s.submit(); await settle();
    assert.equal((await s.store.list(ref.entity))[0][ref.field], ref.other);
    s.field(ref.field).value = ''; s.submit(); await settle();
    assert.equal((await s.store.list(ref.entity))[0][ref.field], null, 'an explicit clear remains available after a verified load');
  });
}

test('an unavailable component asset list preserves the asset and settings association through recovery', async t => {
  const s = mount(t, { raw: JSON.stringify(linkedCatalog()), readFailureAt: 1 });
  await settle(); s.choose('setup'); s.open('Saved setup');
  const form = s.editor().querySelector('form'), row = form.querySelector('.component-row');
  const asset = row.querySelector('[name="assetId"]'), position = row.querySelector('[name="position"]');
  position.value = 'front left'; position.focus();
  assert.equal(asset.value, 'a'); assert.equal(asset.disabled, true);
  assert.equal(form.querySelector('[type="submit"]').disabled, true);
  const before = s.storage.raw; s.submit(); await settle(); assert.equal(s.storage.raw, before);
  const retry = s.host.querySelector('#eq-reference-retry-asset'); assert.ok(retry); retry.dispatch('click'); await settle();
  assert.equal(form.querySelector('.component-row'), row); assert.equal(asset.disabled, false);
  assert.equal(asset.value, 'a'); assert.equal(position.value, 'front left'); assert.equal(document.activeElement, position);
  s.submit(); await settle();
  const saved = (await s.store.list('setup'))[0].components[0];
  assert.equal(saved.assetId, 'a'); assert.equal(saved.settingsSnapshotId, 'settings-a'); assert.equal(saved.position, 'front left');
  s.editor().querySelector('.component-row').querySelector('[name="assetId"]').value = 'b'; s.submit(); await settle();
  const replaced = (await s.store.list('setup'))[0].components[0];
  assert.equal(replaced.assetId, 'b'); assert.equal(replaced.settingsSnapshotId, null, 'deliberately replacing the asset still clears the old settings association');
});

test('a genuinely missing reference is distinguished from an unreadable collection and retained until explicitly cleared', async t => {
  const data = linkedCatalog(); data.catalog.asset[0].productId = 'missing-product';
  const s = mount(t, { raw: JSON.stringify(data) }); await settle(); s.open('Saved deck');
  const product = s.field('productId');
  assert.equal(product.value, 'missing-product'); assert.equal(product.disabled, false);
  assert.match(product.options.find(option => option.value === 'missing-product').textContent, /not found/i);
  assert.equal(s.host.querySelector('#eq-reference-retry-product'), null);
  s.field('nickname').value = 'Still associated'; s.submit(); await settle();
  assert.equal((await s.store.list('asset'))[0].productId, 'missing-product');
  s.field('productId').value = ''; s.submit(); await settle();
  assert.equal((await s.store.list('asset'))[0].productId, null);
});

for (const navigation of ['tab', 'hide']) {
  test(`a delayed reference retry respects ${navigation} ownership and retires its old control`, async t => {
    const gate = deferred(); let productReads = 0;
    const s = mount(t, { raw: JSON.stringify(linkedCatalog()), wrap: durable => ({ ...durable, list: entity => {
      if (entity !== 'product') return durable.list(entity);
      productReads++;
      return productReads === 1 ? Promise.reject(new Error('Products unavailable')) : gate.promise.then(() => durable.list(entity));
    } }) });
    await settle(); s.open('Saved deck'); const old = s.host.querySelector('#eq-reference-retry-product'); assert.ok(old);
    old.dispatch('click');
    if (navigation === 'tab') { s.choose('venue'); s.open('Saved venue'); s.field('name').value = 'Newer venue draft'; s.field('name').focus(); }
    else s.screen.onHide();
    const before = s.host.textContent, focus = document.activeElement, reads = productReads;
    old.dispatch('click'); assert.equal(productReads, reads, 'retired retry controls cannot start another load');
    gate.resolve(); await settle();
    if (navigation === 'tab') {
      assert.equal(s.host.querySelector('#eq-tab-venue').getAttribute('aria-selected'), 'true');
      assert.equal(s.field('name').value, 'Newer venue draft'); assert.equal(document.activeElement, focus);
    } else assert.equal(s.host.textContent, before, 'hidden completion must not repaint the cached screen');
  });
}

for (const close of ['cancel', 'escape']) {
  test(`reference recovery remains usable after ${close} closes the draft`, async t => {
    const s = mount(t, { raw: JSON.stringify(linkedCatalog()), readFailureAt: 2 });
    await settle(); s.open('Saved deck');
    if (close === 'cancel') s.editor().querySelectorAll('button').find(button => button.textContent === 'Cancel').dispatch('click');
    else s.screen.onEscape();
    const retry = s.host.querySelector('#eq-reference-retry-product'); assert.ok(retry);
    const before = s.storage.reads; retry.dispatch('click'); await settle();
    assert.ok(s.storage.reads > before, 'the current reference retry must still read storage');
    assert.equal(s.host.querySelector('#eq-reference-retry-product'), null);
    s.open('Saved deck'); assert.equal(s.field('productId').value, 'product-a');
    assert.equal(s.editor().querySelector('[type="submit"]').disabled, false);
  });
}
