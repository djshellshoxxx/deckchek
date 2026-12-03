import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { deferred, installCertificateDom, settle } from './fixtures/certificate-screen-dom.mjs';

const document = installCertificateDom({ after });
const { certificateScreenDefs, createCertificateScreen } = await import('../app/ui/screens/certificate.js');
const { registerScreens, go } = await import('../app/ui/shell.js');
const { takeHandoff } = await import('../app/ui/crosslinks.js');
const { active, settings, store } = await import('../app/ui/state.js');
const { bindSettings } = await import('../app/features.js');
const { lib, ensureLibrary } = await import('../app/ui/devices/library-state.js');
bindSettings(settings);
certificateScreenDefs();
await ensureLibrary();

const profile = { id: 'p1', manufacturer: 'Acme', model: 'Deck', version: 1, tests: [{ id: 't1', title: 'Controls', method: 'manual:check' }] };
const assets = ['a', 'b'].map(id => ({ id, productId: 'product1', nickname: `Deck ${id}`, serialNumber: `SERIAL-${id}` }));
const identity = char => ({ fingerprint: char.repeat(16), protection: 'file-user-only' });
const failure = code => Object.assign(new Error(code === 'key_corrupt' ? 'Stored signing key is corrupt' : 'Identity read failed'), { code });

async function mount(t, overrides = {}) {
  window.__TAURI__ = { core: { invoke: async () => [] } };
  t.mock.method(store, 'list', async () => assets);
  t.mock.method(store, 'listDeviceTestResults', async () => []);
  Object.assign(lib, { ready: true, profiles: [profile], products: new Map([['p1', 'product1']]), assets, results: [] });
  settings.features = { certificates: true };
  active.screen = null;
  takeHandoff('certificate');
  const section = document.getElementById('screen-certificate');
  section.replaceChildren(); section.hidden = true;
  const calls = { reads: 0, creates: 0 };
  let instance;
  const api = {
    native: true, list: async () => [],
    identity: () => { calls.reads++; return overrides.identity?.(calls.reads) ?? Promise.resolve(identity('a')); },
    newIdentity: () => { calls.creates++; return overrides.newIdentity?.(calls.creates) ?? Promise.resolve(identity('b')); },
  };
  registerScreens([
    { id: 'other', title: 'Other', icon: 'info', create: () => ({}) },
    { id: 'certificate', title: 'Certificates', icon: 'file', create: node => (instance = createCertificateScreen(node, { api })) },
  ]);
  go('certificate'); await settle();
  t.after(() => instance.dispose());
  return {
    section, calls, byId: id => section.querySelector(`#${id}`), navigate: go,
    dispose: () => instance.dispose(),
    select(id) { const picker = section.querySelector('#cert-unit'); picker.value = `p1::${id}`; picker.dispatch('change'); },
  };
}

function closeConfirmation(confirm = true) {
  const dialog = document.getElementById('confirm-dialog');
  assert.equal(dialog.open, true, 'explicit replacement confirmation is visible');
  dialog.returnValue = confirm ? 'confirm' : 'cancel'; dialog.open = false; dialog.dispatch('close');
}

for (const code of ['db', 'io', 'random_unavailable', undefined, 'KEY_CORRUPT']) {
  test(`identity failure ${String(code)} offers a non-destructive read retry`, async t => {
    const screen = await mount(t, { identity: n => n === 1 ? Promise.reject(failure(code)) : Promise.resolve(identity('a')) });
    assert.equal(!!screen.byId('cert-new-identity'), false, 'an unavailable read is not proof of a damaged key');
    const retry = screen.byId('cert-retry-identity');
    assert.ok(retry, 'retry the existing identity without changing it');
    retry.click(); await settle();
    assert.equal(screen.calls.reads, 2);
    assert.equal(screen.calls.creates, 0);
    assert.equal(screen.byId('cert-fp')?.textContent, 'aaaa aaaa aaaa aaaa');
  });
}

test('unstructured bridge errors do not authorize key replacement', async t => {
  const screen = await mount(t, { identity: () => Promise.reject('transport disconnected') });
  assert.equal(!!screen.byId('cert-new-identity'), false);
  assert.ok(screen.byId('cert-retry-identity'));
  assert.equal(screen.calls.creates, 0);
});

test('a failed refresh labels a retained fingerprint as last confirmed, not current', async t => {
  const screen = await mount(t, { identity: n => n === 1 ? Promise.resolve(identity('a')) : Promise.reject(failure('io')) });
  assert.equal(screen.byId('cert-fp')?.textContent, 'aaaa aaaa aaaa aaaa');
  screen.navigate('other'); screen.navigate('certificate'); await settle();
  assert.equal(!!screen.byId('cert-fp'), false);
  assert.equal(screen.byId('cert-last-fp')?.textContent, 'aaaa aaaa aaaa aaaa');
  assert.match(screen.byId('cert-identity').textContent, /last confirmed fingerprint/i);
  assert.match(screen.byId('cert-identity').textContent, /current identity.*unavailable/i);
});

test('read retries coalesce and obsolete retry buttons cannot start a later request', async t => {
  const pending = deferred();
  const screen = await mount(t, { identity: n => n === 1 ? Promise.reject(failure('db')) : n === 2 ? pending.promise : Promise.resolve(identity('a')) });
  const retry = screen.byId('cert-retry-identity');
  assert.ok(retry);
  retry.click(); retry.click(); await settle();
  assert.equal(screen.calls.reads, 2);
  assert.equal(!!screen.byId('cert-new-identity'), false);
  assert.match(screen.byId('cert-identity').textContent, /checking|loading/i);
  screen.navigate('other'); screen.navigate('certificate'); await settle();
  assert.equal(screen.calls.reads, 3);
  retry.click(); await settle();
  assert.equal(screen.calls.reads, 3);
  pending.reject(failure('key_corrupt')); await settle();
  assert.equal(screen.byId('cert-fp')?.textContent, 'aaaa aaaa aaaa aaaa');
  assert.equal(!!screen.byId('cert-new-identity'), false);
});

for (const next of ['healthy', 'corrupt', 'unavailable', 'pending']) {
  test(`a confirmation from earlier corruption is invalidated by a newer ${next} identity read`, async t => {
    const pending = deferred();
    const screen = await mount(t, {
      identity: n => n === 1 ? Promise.reject(failure('key_corrupt'))
        : next === 'healthy' ? Promise.resolve(identity('a'))
          : next === 'pending' ? pending.promise : Promise.reject(failure(next === 'corrupt' ? 'key_corrupt' : 'db')),
    });
    screen.byId('cert-new-identity').click();
    screen.navigate('other'); screen.navigate('certificate'); await settle();
    closeConfirmation(); await settle();
    assert.equal(screen.calls.creates, 0, 'the prior confirmation cannot authorize a changed recovery state');
    pending.resolve(identity('a')); await settle();
  });
}

test('explicit current corruption permits one confirmed replacement and locks before the dialog awaits', async t => {
  const replacement = deferred();
  const screen = await mount(t, { identity: () => Promise.reject(failure('key_corrupt')), newIdentity: () => replacement.promise });
  const dialog = document.getElementById('confirm-dialog');
  const show = t.mock.method(dialog, 'showModal');
  const button = screen.byId('cert-new-identity');
  button.click(); button.click();
  assert.equal(show.mock.callCount(), 1, 'double activation must not create a second confirmation');
  assert.equal(screen.calls.creates, 0, 'no destructive call before explicit confirmation');
  closeConfirmation(); await settle();
  assert.equal(screen.calls.creates, 1);
  button.click(); await settle();
  assert.equal(screen.calls.creates, 1);
  assert.equal(dialog.open, false);
  replacement.resolve(identity('b')); await settle();
  assert.equal(screen.byId('cert-fp')?.textContent, 'bbbb bbbb bbbb bbbb');
  assert.equal(!!screen.byId('cert-new-identity'), false);
});

test('cancelled replacement leaves explicit recovery available without accepting a detached button', async t => {
  const screen = await mount(t, { identity: () => Promise.reject(failure('key_corrupt')) });
  const button = screen.byId('cert-new-identity');
  button.click(); closeConfirmation(false); await settle();
  assert.equal(screen.calls.creates, 0);
  assert.ok(screen.byId('cert-new-identity'));
  assert.ok(screen.byId('cert-retry-identity'));
  button.click(); await settle();
  assert.equal(document.getElementById('confirm-dialog').open, false);
});

for (const outcome of ['resolve', 'reject']) {
  test(`an older read ${outcome} cannot replace a subsequently confirmed new identity`, async t => {
    const pending = deferred();
    const screen = await mount(t, { identity: n => n === 1 ? pending.promise : Promise.reject(failure('key_corrupt')) });
    screen.navigate('other'); screen.navigate('certificate'); await settle();
    screen.byId('cert-new-identity').click(); closeConfirmation(); await settle();
    assert.equal(screen.calls.creates, 1);
    if (outcome === 'resolve') pending.resolve(identity('a')); else pending.reject(failure('db'));
    await settle();
    assert.equal(screen.byId('cert-fp')?.textContent, 'bbbb bbbb bbbb bbbb');
    assert.equal(!!screen.byId('cert-new-identity'), false);
  });
}

test('replacement failure offers a read retry rather than another destructive attempt', async t => {
  const screen = await mount(t, {
    identity: n => n === 1 ? Promise.reject(failure('key_corrupt')) : Promise.resolve(identity('a')),
    newIdentity: () => Promise.reject(failure('db')),
  });
  screen.byId('cert-new-identity').click(); closeConfirmation(); await settle();
  assert.equal(screen.calls.creates, 1);
  assert.equal(!!screen.byId('cert-new-identity'), false);
  screen.byId('cert-retry-identity').click(); await settle();
  assert.equal(screen.byId('cert-fp')?.textContent, 'aaaa aaaa aaaa aaaa');
  assert.equal(screen.calls.creates, 1);
});

test('a late replacement result updates global identity without stealing another unit view focus or status', async t => {
  const replacement = deferred();
  const screen = await mount(t, { identity: () => Promise.reject(failure('key_corrupt')), newIdentity: () => replacement.promise });
  screen.byId('cert-new-identity').click(); closeConfirmation(); await settle();
  screen.select('b');
  const focused = document.activeElement;
  const status = screen.byId('cert-status').textContent;
  replacement.resolve(identity('b')); await settle();
  assert.equal(screen.byId('cert-fp')?.textContent, 'bbbb bbbb bbbb bbbb');
  assert.ok(document.activeElement === focused, 'the existing focus remains owned by the current view');
  assert.equal(screen.byId('cert-status').textContent, status);
});

test('disposed screens ignore a late replacement failure', async t => {
  const replacement = deferred();
  const screen = await mount(t, { identity: () => Promise.reject(failure('key_corrupt')), newIdentity: () => replacement.promise });
  screen.byId('cert-new-identity').click(); closeConfirmation(); await settle();
  const card = screen.byId('cert-identity'), status = screen.byId('cert-status').textContent, focused = document.activeElement;
  screen.dispose(); replacement.reject(failure('io')); await settle();
  assert.ok(screen.byId('cert-identity') === card, 'disposal prevents DOM replacement');
  assert.equal(screen.byId('cert-status').textContent, status);
  assert.ok(document.activeElement === focused, 'the existing focus remains owned by the current view');
});

test('a failed confirmation dialog reports the error, releases recovery and permits a fresh confirmed retry', async t => {
  const screen = await mount(t, { identity: () => Promise.reject(failure('key_corrupt')) });
  const dialog = document.getElementById('confirm-dialog');
  const showModal = dialog.showModal.bind(dialog);
  let attempts = 0;
  t.mock.method(dialog, 'showModal', () => {
    if (++attempts === 1) throw new Error('Dialog unavailable');
    showModal();
  });
  screen.byId('cert-new-identity').click(); await settle();
  assert.equal(screen.calls.creates, 0);
  assert.equal(!!screen.byId('cert-new-identity').disabled, false);
  assert.match(screen.byId('cert-status').textContent, /could not confirm.*Dialog unavailable/i);
  assert.ok(document.activeElement === screen.byId('cert-retry-identity'), 'focus returns to the current non-destructive read retry');
  screen.byId('cert-new-identity').click(); closeConfirmation(); await settle();
  assert.equal(screen.calls.creates, 1);
  assert.equal(screen.byId('cert-fp')?.textContent, 'bbbb bbbb bbbb bbbb');
});

test('confirmation failure cannot announce or focus after its view has been hidden', async t => {
  const screen = await mount(t, { identity: () => Promise.reject(failure('key_corrupt')) });
  t.mock.method(document.getElementById('confirm-dialog'), 'showModal', () => { throw new Error('Dialog unavailable'); });
  screen.byId('cert-new-identity').click();
  screen.navigate('other');
  const status = screen.byId('cert-status').textContent, focused = document.activeElement;
  await settle();
  assert.equal(screen.calls.creates, 0);
  assert.equal(screen.byId('cert-status').textContent, status);
  assert.ok(document.activeElement === focused, 'hidden recovery must not take focus');
});

test('confirmation failure releases the identity lock on another visible unit without stealing its focus', async t => {
  const screen = await mount(t, { identity: () => Promise.reject(failure('key_corrupt')) });
  const dialog = document.getElementById('confirm-dialog'), showModal = dialog.showModal.bind(dialog);
  let attempts = 0;
  t.mock.method(dialog, 'showModal', () => {
    if (++attempts === 1) throw new Error('Dialog unavailable');
    showModal();
  });
  screen.byId('cert-new-identity').click();
  screen.select('b');
  const status = screen.byId('cert-status').textContent, focused = document.activeElement;
  await settle();
  assert.equal(screen.calls.creates, 0);
  assert.equal(!!screen.byId('cert-new-identity').disabled, false, 'the shared identity recovery lock is released in the visible view');
  assert.equal(screen.byId('cert-status').textContent, status);
  assert.ok(document.activeElement === focused, 'the selected unit retains focus');
  screen.byId('cert-new-identity').click(); closeConfirmation(); await settle();
  assert.equal(attempts, 2);
  assert.equal(screen.calls.creates, 1);
  assert.equal(screen.byId('cert-unit').value, 'p1::b');
  assert.equal(screen.byId('cert-fp')?.textContent, 'bbbb bbbb bbbb bbbb');
});
