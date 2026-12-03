// Real certificate screen/serialization/photo preparation with native and image-codec seams.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { deferred, installCertificateDom, settle } from './fixtures/certificate-screen-dom.mjs';

const document = installCertificateDom({ after });
const { createCertificateScreen } = await import('../app/ui/screens/certificate.js');
const { settings, store } = await import('../app/ui/state.js');
const { bindSettings } = await import('../app/features.js');
const { lib, ensureLibrary } = await import('../app/ui/devices/library-state.js');
bindSettings(settings);
await ensureLibrary();

const jpeg = seed => Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
  0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0,
  0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, seed, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0xff, 0xd9,
]);
const until = async (check, message = 'operation completed') => {
  for (let i = 0; i < 100; i++) { if (check()) return; await settle(); }
  assert.ok(check(), message);
};

async function mount(t, { stage, attachError = false, cancelFirst = false, listErrorAfterStore = false } = {}) {
  const gate = deferred(), entered = deferred(), calls = { version: 0, calibration: 0, chooser: 0, signs: [], writes: [], stores: [], attachments: [], lists: [] };
  let held = false;
  const pause = async (name, value) => {
    if (name === stage && !held) { held = true; entered.resolve(); await gate.promise; }
    return value;
  };
  const announcements = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => { if (delay === 40) announcements.push(callback); return 0; });
  const previous = Object.fromEntries(['createImageBitmap', 'OffscreenCanvas'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async blob => pause('decode', { width: 1, height: 1, bytes: new Uint8Array(await blob.arrayBuffer()), close() {} }) });
  Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: class {
    getContext() { return { fillRect() {}, drawImage: bitmap => { this.bytes = bitmap.bytes; } }; }
    async convertToBlob() { return new Blob([this.bytes]); }
  } });
  const profile = { id: 'p1', manufacturer: 'Acme', model: 'Deck', version: 1, tests: [{ id: 't1', title: 'Controls', method: 'manual:check' }] };
  const assets = ['a', 'b'].map(id => ({ id, productId: 'product1', nickname: `Deck ${id}`, serialNumber: `SERIAL-${id}` }));
  const results = assets.map(asset => ({ id: `result-${asset.id}`, assetId: asset.id, profileId: 'p1', testId: 't1', status: 'pass', createdAt: '2026-12-02T12:00:00Z', sessionId: `run-${asset.id}`, detail: { measurements: [{ metricId: 'sample', value: 1, unit: 'count', calibrated: false }] } }));
  t.mock.method(store, 'list', async () => assets);
  t.mock.method(store, 'listDeviceTestResults', async () => results);
  t.mock.method(store, 'getRun', async () => { calls.calibration++; return pause('calibration', { measurements: [] }); });
  window.__TAURI__ = { core: { invoke: async () => [] }, app: { getVersion: async () => { calls.version++; return pause('version', '0.1.0'); } } };
  Object.assign(lib, { ready: true, profiles: [profile], products: new Map([['p1', 'product1']]), assets, results });
  settings.features = { certificates: true, pdfExport: false }; settings.certTester = 'Tester';
  for (const id of ['toasts', 'sr-polite', 'sr-assertive']) document.getElementById(id).replaceChildren();
  const api = {
    native: true,
    identity: async () => ({ fingerprint: 'a'.repeat(16), protection: 'file-user-only' }),
    list: async id => {
      calls.lists.push(id);
      if (listErrorAfterStore && calls.stores.length) { listErrorAfterStore = false; throw new Error('Certificate list refresh unavailable'); }
      return [];
    },
    sign: async payload => { calls.signs.push(structuredClone(payload)); return pause('sign', { contentHash: 'a'.repeat(64), signatureB64: btoa('s'.repeat(64)), publicKeyB64: btoa('p'.repeat(32)), fingerprint: 'a'.repeat(16) }); },
    writeFolder: async (dir, files, allowed) => { calls.writes.push({ dir, files: structuredClone(files), allowed }); return pause('export', {}); },
    store: async record => { calls.stores.push(structuredClone(record)); return pause('store', { id: `certificate-${record.assetId}` }); },
  };
  const photoStore = { attach: async input => { calls.attachments.push({ ...input, bytes: input.bytes.slice() }); await pause('attachment'); if (attachError) throw new Error('Gallery is unavailable'); return {}; } };
  const dialog = { open: async () => { calls.chooser++; return pause('chooser', cancelFirst && calls.chooser === 1 ? null : '/tmp/certificates'); } };
  const section = document.createElement('section'); document.body.append(section);
  const screen = createCertificateScreen(section, { api, photoStore, dialog });
  await screen.onShow(); await settle();
  const byId = id => section.querySelector(`#${id}`);
  const choosePhoto = (name, seed) => {
    const input = byId('cert-photo-input');
    const file = new Blob([jpeg(seed)], { type: 'image/jpeg' }); file.name = name;
    input.files = [file]; input.dispatch('change');
  };
  const add = async (name, seed) => {
    const count = byId('cert-photo-list').children.length;
    choosePhoto(name, seed);
    await until(() => byId('cert-photo-list').children.length === count + 1, `photo ${name} prepared: ${byId('cert-status').textContent}`);
  };
  t.after(async () => {
    gate.resolve(); await settle(); await settle(); await settle();
    screen.onHide?.(); screen.dispose?.(); section.remove();
    for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  });
  return { section, screen, byId, calls, gate, entered, profile, assets, results, add, choosePhoto,
    announcePending: () => { for (const callback of announcements.splice(0)) callback(); },
    sign: () => byId('cert-form').dispatch('submit'),
    select: id => { const picker = byId('cert-unit'); picker.value = `p1::${id}`; picker.dispatch('change'); },
    done: async () => { await settle(); await settle(); await until(() => !byId('cert-sign').disabled, 'signing lock released'); },
  };
}

for (const stage of ['version', 'calibration', 'chooser', 'sign', 'export', 'store', 'attachment']) {
  test(`signing owns unit A evidence and cannot repaint unit B after deferred ${stage}`, async t => {
    const f = await mount(t, { stage });
    await f.add('A1.jpg', 1); await f.add('A2.jpg', 2);
    f.sign(); await f.entered.promise;
    f.select('b'); await settle(); await f.add('B.jpg', 3);
    const status = f.byId('cert-status').textContent, focus = document.activeElement;
    f.gate.resolve(); await f.done();
    assert.equal(f.calls.signs.length, 1); assert.equal(f.calls.stores.length, 1);
    const file = JSON.parse(f.calls.stores[0].fileJson);
    assert.equal(f.calls.stores[0].assetId, 'a'); assert.equal(file.payload.unit.serial, 'SERIAL-a');
    assert.deepEqual(file.payload.unit.photos.map(photo => photo.name), ['A1.jpg', 'A2.jpg']);
    assert.deepEqual(f.calls.attachments.map(photo => [photo.ownerId, photo.caption]), [['certificate-a', 'A1.jpg'], ['certificate-a', 'A2.jpg']]);
    assert.deepEqual(f.calls.attachments.map(photo => [...photo.bytes]), [[...jpeg(1)], [...jpeg(2)]]);
    assert.equal(f.byId('cert-unit').value, 'p1::b'); assert.equal(f.byId('cert-preview-card').hidden, true);
    assert.equal(f.byId('cert-status').textContent, status); assert.equal(document.activeElement, focus);
    assert.equal(f.calls.lists.filter(id => id === 'b').length, 1, 'old completion must not refresh the replacement unit');
  });
}

for (const stage of ['version', 'calibration']) {
  test(`repeated signing submissions acquire ownership before deferred ${stage}`, async t => {
    const f = await mount(t, { stage });
    f.sign(); f.sign(); await f.entered.promise; await settle();
    assert.equal(f.calls.version, 1, 'a second submit must not enter preliminary work');
    assert.equal(f.byId('cert-sign').disabled, true);
    f.gate.resolve(); await f.done();
    assert.equal(f.calls.signs.length, 1); assert.equal(f.calls.stores.length, 1);
  });
}

test('later same-unit photo edits cannot alter the signed gallery snapshot', async t => {
  const f = await mount(t, { stage: 'chooser' });
  await f.add('A1.jpg', 1); await f.add('A2.jpg', 2);
  f.sign(); await f.entered.promise;
  f.byId('cert-photo-list').querySelector('button').click(); await f.add('Later.jpg', 3);
  f.gate.resolve(); await f.done();
  assert.deepEqual(f.calls.attachments.map(photo => photo.caption), ['A1.jpg', 'A2.jpg']);
  assert.deepEqual(f.calls.signs[0].unit.photos.map(photo => photo.name), ['A1.jpg', 'A2.jpg']);
});

test('changing the unit without replacement photos does not drop signed gallery evidence', async t => {
  const f = await mount(t, { stage: 'store' }); await f.add('A.jpg', 1);
  f.sign(); await f.entered.promise; f.select('b'); await settle();
  f.gate.resolve(); await f.done();
  assert.deepEqual(f.calls.attachments.map(photo => photo.caption), ['A.jpg']);
});

test('gallery attachment failure remains a warning after signed files and certificate storage succeed', async t => {
  const f = await mount(t, { attachError: true }); await f.add('A.jpg', 1);
  f.sign(); await until(() => f.calls.stores.length === 1); await f.done();
  assert.equal(f.calls.signs.length, 1); assert.equal(f.calls.stores.length, 1);
  assert.match(f.byId('cert-status').textContent, /Gallery is unavailable/);
  assert.match(f.byId('cert-status').textContent, /embedded in the signed certificate/);
  assert.doesNotMatch(f.byId('cert-status').textContent, /was not created/);
});

test('a failed post-storage history refresh cannot turn successful signing into failed storage or repeat signing on retry', async t => {
  const f = await mount(t, { listErrorAfterStore: true });
  f.sign(); await until(() => f.calls.stores.length === 1); await f.done();
  assert.equal(f.calls.signs.length, 1); assert.equal(f.calls.stores.length, 1);
  assert.match(f.byId('cert-status').textContent, /Certificate signed/);
  assert.doesNotMatch(f.byId('cert-status').textContent, /was not created/);
  assert.match(f.byId('cert-history-list').textContent, /Certificate list refresh unavailable/);
  assert.doesNotMatch(f.byId('cert-history-list').textContent, /No certificates yet/);
  f.byId('cert-retry-history').click(); await settle();
  assert.equal(f.calls.signs.length, 1); assert.equal(f.calls.stores.length, 1);
  assert.equal(f.calls.lists.length, 3);
  assert.match(f.byId('cert-history-list').textContent, /No certificates yet/);
  assert.match(f.byId('cert-status').textContent, /Certificate signed/);
});

test('cancelling the chooser releases operation ownership for an explicit retry', async t => {
  const f = await mount(t, { stage: 'chooser', cancelFirst: true });
  f.sign(); await f.entered.promise; f.gate.resolve(); await f.done();
  assert.equal(f.calls.signs.length, 0); assert.equal(f.calls.stores.length, 0);
  assert.equal(f.byId('cert-status').textContent, 'Export cancelled.');
  f.sign(); await until(() => f.calls.stores.length === 1); await f.done();
  assert.equal(f.calls.signs.length, 1); assert.match(f.byId('cert-status').textContent, /Certificate signed/);
});

for (const stage of ['chooser', 'sign', 'export', 'store']) {
  test(`failed ${stage} preserves its error and releases ownership for an explicit retry`, async t => {
    const f = await mount(t, { stage }); await f.add('A.jpg', 1);
    f.sign(); await f.entered.promise; f.gate.reject(new Error(`${stage} unavailable`)); await f.done();
    assert.match(f.byId('cert-status').textContent, new RegExp(`${stage} unavailable`));
    f.sign(); await until(() => f.calls.attachments.length === 1); await f.done();
    assert.equal(f.calls.signs.length, stage === 'chooser' ? 1 : 2);
    assert.match(f.byId('cert-status').textContent, /Certificate signed/);
    assert.equal(f.calls.attachments[0].ownerId, 'certificate-a');
  });
}

for (const navigation of ['round-trip', 'hide-return']) {
  test(`completion cannot repaint or refresh a newer ${navigation} view of the same unit`, async t => {
    const f = await mount(t, { stage: 'store' }); await f.add('A.jpg', 1);
    f.sign(); await f.entered.promise;
    if (navigation === 'round-trip') { f.select('b'); f.select('a'); await settle(); }
    else { f.screen.onHide?.(); await f.screen.onShow(); await settle(); }
    f.byId('cert-serial').focus();
    const status = f.byId('cert-status').textContent, focus = document.activeElement, historyReads = f.calls.lists.length;
    f.gate.resolve(); await f.done();
    assert.equal(f.calls.attachments[0].ownerId, 'certificate-a');
    assert.equal(f.byId('cert-preview-card').hidden, true);
    assert.equal(f.byId('cert-status').textContent, status); assert.equal(document.activeElement, focus);
    assert.equal(f.calls.lists.length, historyReads, 'old operation must not refresh a newer view');
  });
}

for (const navigation of ['unit-change', 'hide-return']) {
  test(`photo decoding cannot attach or announce into a newer ${navigation} view`, async t => {
    const f = await mount(t, { stage: 'decode' });
    f.choosePhoto('Old.jpg', 1); await f.entered.promise;
    if (navigation === 'unit-change') f.select('b');
    else { f.screen.onHide?.(); await f.screen.onShow(); }
    await settle(); const status = f.byId('cert-status').textContent;
    f.gate.resolve(); await settle(); await settle();
    assert.equal(f.byId('cert-photo-list').children.length, 0);
    assert.equal(f.byId('cert-status').textContent, status);
    await f.add('Current.jpg', 2); f.sign(); await until(() => f.calls.stores.length === 1); await f.done();
    assert.deepEqual(f.calls.signs[0].unit.photos.map(photo => photo.name), ['Current.jpg']);
    assert.deepEqual(f.calls.attachments.map(photo => photo.caption), ['Current.jpg']);
  });
}

test('an invalid photo cannot announce its error after another unit is selected', async t => {
  const f = await mount(t);
  const file = new Blob(['not an image']); file.name = 'Invalid.jpg';
  const input = f.byId('cert-photo-input'); input.files = [file]; input.dispatch('change');
  await until(() => f.byId('cert-status').textContent.includes('Only PNG or JPEG'));
  f.select('b'); f.announcePending();
  assert.equal(document.getElementById('sr-assertive').textContent, '');
});

test('removing the selected unit cannot carry its photos into the fallback unit', async t => {
  const f = await mount(t); await f.add('A.jpg', 1);
  f.screen.onHide?.(); f.assets.splice(0, 1); await f.screen.onShow(); await settle();
  assert.equal(f.byId('cert-unit').value, 'p1::b');
  assert.equal(f.byId('cert-photo-list').children.length, 0);
  assert.equal(f.byId('cert-status').textContent, '');
  f.sign(); await until(() => f.calls.stores.length === 1); await f.done();
  assert.equal(f.calls.stores[0].assetId, 'b');
  assert.deepEqual(f.calls.signs[0].unit.photos, []); assert.deepEqual(f.calls.attachments, []);
});
