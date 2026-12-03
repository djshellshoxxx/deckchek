// Real verification reports and production screen builders, with an injected native
// storage boundary. These are Node/DOM-fixture checks, not native or browser execution.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deferred, installCertificateDom, settle } from './fixtures/certificate-screen-dom.mjs';
import { verifyCertificateText } from '../app/certificate.js';

const document = installCertificateDom({ after });
window.__TAURI__ = { core: { invoke: async () => [] } };
const { createVerifyScreen } = await import('../app/ui/screens/verify.js');
const original = readFileSync(new URL('./fixtures/certificate/valid-v1.deckchek-cert.json', import.meta.url), 'utf8');
const stored = JSON.parse(original);
const row = { id: 'local-certificate', contentHash: stored.integrity.contentHash };
const section = document.createElement('section');
document.getElementById('main').append(section);
const now = Date.parse('2026-10-28T12:00:00Z');

async function nativeReport(json, options = {}) {
  const { payload, ...report } = await verifyCertificateText(json, { now, isLocal: () => true, ...options });
  return report;
}

function edited(change) {
  const file = structuredClone(stored);
  change(file);
  return JSON.stringify(file);
}

function mount(report, overrides = {}) {
  const calls = { verify: [], list: 0, get: [] };
  const api = {
    native: true,
    verify: async json => { calls.verify.push(json); return structuredClone(report); },
    list: async () => { calls.list++; return [row]; },
    get: async id => { calls.get.push(id); return { ...row, fileJson: original }; },
    ...overrides,
  };
  section.replaceChildren(); section.hidden = false;
  createVerifyScreen(section, { api });
  const byId = id => section.querySelector(`#${id}`);
  return {
    calls, byId,
    async open(json, name = 'imported.deckchek-cert.json') {
      const bytes = new TextEncoder().encode(json);
      const input = byId('verify-file');
      input.files = [{ name, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer }];
      input.dispatch('change');
      await settle();
    },
  };
}

for (const [name, change, field] of [
  ['edited copy', file => { file.payload.measurements[0].value = '9.99'; }, 'payload.measurements[0].value'],
  ['unrelated payload carrying a copied hash', file => {
    file.payload.unit.serial = 'UNRELATED-UNIT';
    file.payload.unit.model = 'Unrelated equipment';
    file.payload.tester = 'Unrelated tester';
    file.payload.measurements = [];
  }, 'payload.unit.serial'],
]) {
  test(`#98 ${name}: a claimed-hash comparison cannot attribute the imported file to this installation`, async () => {
    const json = edited(change), report = await nativeReport(json);
    assert.equal(report.status, 'modified');
    assert.equal(report.declaredHash, row.contentHash);
    assert.equal(report.issuedByThisInstall, false);
    const screen = mount(report); await screen.open(json);
    assert.equal(screen.byId('verify-badge').dataset.status, 'modified');
    assert.match(screen.byId('verify-reasons').textContent, /content hash mismatch/);
    assert.ok(screen.byId('verify-diff').textContent.includes(field), `the comparison includes ${field}`);
    const view = screen.byId('verify-result').textContent;
    assert.doesNotMatch(view, /Changed since this install signed it|issued by this DeckChek install/);
    assert.match(view, /Comparison with a local certificate/);
    assert.match(view, /claims.*hash/i);
    assert.match(view, /relationship is unverified/i);
    assert.deepEqual(screen.calls.get, ['local-certificate']);
    assert.deepEqual(screen.calls.verify, [json], 'raw imported certificate bytes are unchanged');
  });
}

test('#98 no available local match is distinct from an authenticated relationship or no differences', async () => {
  const json = edited(file => { file.payload.unit.serial = 'EDITED'; });
  const screen = mount(await nativeReport(json), { list: async () => [] });
  await screen.open(json);
  assert.equal(screen.byId('verify-badge').dataset.status, 'modified');
  assert.equal(screen.byId('verify-diff'), null);
  assert.match(screen.byId('verify-comparison').textContent, /No matching certificate was found in the available local records/);
  assert.doesNotMatch(screen.byId('verify-comparison').textContent, /No payload differences/);
  assert.deepEqual(screen.calls.get, []);
});

test('#98 the valid signed fixture retains verified local-issuer attribution without a comparison lookup', async () => {
  const report = await nativeReport(original);
  assert.equal(report.status, 'valid');
  assert.equal(report.issuedByThisInstall, true);
  const screen = mount(report); await screen.open(original);
  assert.equal(screen.byId('verify-badge').dataset.status, 'valid');
  assert.match(screen.byId('verify-result').textContent, /issued by this DeckChek install/);
  assert.equal(screen.byId('verify-comparison'), null);
  assert.equal(screen.calls.list, 0);
});

test('#98 expiration remains independent of the valid signature and local-issuer evidence', async () => {
  const report = await nativeReport(original, { now: Date.parse('2100-01-01T12:00:00Z') });
  const screen = mount(report); await screen.open(original);
  assert.equal(screen.byId('verify-badge').dataset.status, 'valid');
  assert.equal(screen.byId('verify-expired').textContent, '⏱EXPIRED');
  assert.match(screen.byId('verify-result').textContent, /issued by this DeckChek install/);
  assert.equal(screen.byId('verify-comparison'), null);
  assert.equal(screen.calls.list, 0);
});

test('#98 an unverifiable file never obtains origin from a copied local hash', async () => {
  const json = edited(file => { file.version = 999; });
  const report = await nativeReport(json);
  assert.equal(report.status, 'unverifiable');
  const screen = mount(report); await screen.open(json);
  assert.equal(screen.byId('verify-badge').dataset.status, 'unverifiable');
  assert.equal(screen.byId('verify-comparison'), null);
  assert.equal(screen.calls.list, 0);
});

for (const [name, overrides, detail] of [
  ['list failure', { list: async () => { throw new Error('Database busy'); } }, /Database busy/],
  ['malformed list', { list: async () => null }, /Local certificate list is unavailable/],
  ['record failure', { get: async () => { throw new Error('Record unreadable'); } }, /Record unreadable/],
  ['malformed record JSON', { get: async () => ({ fileJson: '{' }) }, /Could not load/],
  ['record without a payload', { get: async () => ({ fileJson: '{}' }) }, /Stored certificate payload is unavailable/],
]) {
  test(`#98 ${name}: comparison failure preserves the verification result and reports unavailable evidence`, async () => {
    const json = edited(file => { file.payload.unit.serial = 'EDITED'; });
    const screen = mount(await nativeReport(json), overrides); await screen.open(json);
    assert.equal(screen.byId('verify-badge').dataset.status, 'modified');
    assert.match(screen.byId('verify-reasons').textContent, /content hash mismatch/);
    assert.match(screen.byId('verify-comparison').textContent, /Local comparison unavailable/);
    assert.match(screen.byId('verify-comparison').textContent, detail);
    assert.equal(screen.byId('verify-diff'), null);
  });
}

test('#98 comparison error details remain text and cannot inject markup', async () => {
  const json = edited(file => { file.payload.unit.serial = 'EDITED'; });
  const detail = '<img src="x" onerror="alert(1)">';
  const screen = mount(await nativeReport(json), { get: async () => { throw new Error(detail); } });
  await screen.open(json);
  const comparison = screen.byId('verify-comparison');
  assert.ok(comparison.textContent.includes(detail));
  assert.equal(comparison.querySelector('img'), null);
  assert.equal(screen.byId('verify-badge').dataset.status, 'modified');
});

test('#98 matching payload with an invalid signature does not gain trust from a no-differences comparison', async () => {
  const json = edited(file => { file.integrity.signature = btoa('x'.repeat(64)); });
  const report = await nativeReport(json);
  assert.equal(report.status, 'modified');
  assert.equal(report.contentHash, row.contentHash);
  const screen = mount(report); await screen.open(json);
  assert.equal(screen.byId('verify-badge').dataset.status, 'modified');
  assert.match(screen.byId('verify-reasons').textContent, /signature does not match/);
  assert.match(screen.byId('verify-comparison').textContent, /No payload differences/);
  assert.match(screen.byId('verify-comparison').textContent, /relationship is unverified/i);
  assert.doesNotMatch(screen.byId('verify-result').textContent, /issued by this DeckChek install/);
});

test('#98 an old pending comparison cannot replace a newly selected verification result', async () => {
  const json = edited(file => { file.payload.unit.serial = 'EDITED'; });
  const report = await nativeReport(json), valid = await nativeReport(original), pending = deferred();
  const screen = mount(report, {
    verify: async text => structuredClone(text === original ? valid : report),
    list: () => pending.promise,
  });
  await screen.open(json);
  await screen.open(original, 'valid.deckchek-cert.json');
  pending.resolve([row]); await settle();
  assert.equal(screen.byId('verify-badge').dataset.status, 'valid');
  assert.equal(screen.byId('verify-comparison'), null);
  assert.match(screen.byId('verify-result').textContent, /valid.deckchek-cert.json/);
});
