import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classifyUrl, installLinkInterceptor, interceptTarget, linkConfirmDialog, openExternal, resetLinkState, sessionAllowedHosts,
} from '../app/external-links.js';
import { installServiceDom } from './fixtures/service-screen-dom.mjs';

beforeEach(() => resetLinkState());

// Both opening boundaries are in-memory recorders. No URL is opened or fetched.
function rig(native) {
  let clock = 0, choice = 'always';
  const log = { invokes: [], confirms: [], opened: [], copied: [] };
  return {
    log,
    choose(value) { choice = value; },
    deps: {
      native,
      now: () => (clock += 1000),
      confirm: async details => { log.confirms.push(details); return choice; },
      copy: async url => { log.copied.push(url); return true; },
      toast: () => {},
      invoke: native ? async (command, args) => {
        assert.equal(command, 'open_external_url');
        log.invokes.push({ ...args });
        if (!args.confirmed) return { opened: false, reason: 'needs_confirm' };
        log.opened.push(args.url);
        return { opened: true };
      } : undefined,
      windowOpen: (url, target, features) => {
        assert.equal(target, '_blank');
        assert.equal(features, 'noopener,noreferrer');
        log.opened.push(url);
      },
    },
  };
}

const ordinary = 'https://review.example.test/first';
const cdlUrl = 'https://djshellshoxxx.github.io/circuitdriftlabs/';
const special = [
  ['nondefault port', 'https://review.example.test:8443/details', false, '8443'],
  ['userinfo', 'https://operator:example@review.example.test/details', true, ''],
  ['userinfo and port', 'https://operator:example@review.example.test:8443/details', true, '8443'],
];

for (const native of [false, true]) {
  const mode = native ? 'native-invoke boundary' : 'browser-mode boundary';

  test(`${mode}: ordinary host consent survives normalisation and remains host/session scoped`, async () => {
    const t = rig(native);
    assert.equal((await openExternal(ordinary, t.deps)).opened, true);
    assert.deepEqual(sessionAllowedHosts(), ['review.example.test']);
    for (const url of ['https://review.example.test/second', 'https://REVIEW.EXAMPLE.TEST.:443/third']) {
      assert.equal((await openExternal(url, t.deps)).opened, true);
      if (native) assert.equal(t.log.invokes.at(-1).confirmed, true);
    }
    assert.equal(t.log.confirms.length, 1);
    t.choose('cancel');
    for (const url of ['https://different.example.test/', 'https://sub.review.example.test/']) {
      assert.equal((await openExternal(url, t.deps)).reason, 'cancelled');
      if (native) assert.equal(t.log.invokes.at(-1).confirmed, false);
    }
    assert.equal(t.log.opened.length, 3);
    assert.equal(t.log.confirms.length, 3);
    assert.equal((await openExternal('http://review.example.test/', t.deps)).reason, 'blocked_scheme');
    assert.equal(t.log.opened.length, 3);
    assert.equal(t.log.confirms.length, 3);
    resetLinkState();
    assert.deepEqual(sessionAllowedHosts(), []);
    assert.equal((await openExternal(ordinary, t.deps)).reason, 'cancelled');
    assert.equal(t.log.confirms.length, 4);
  });

  for (const [label, url, hasUserinfo, port] of special) {
    test(`${mode}: remembered host requires fresh ${label} confirmation for cancel, copy and open`, async () => {
      const t = rig(native);
      assert.equal((await openExternal(ordinary, t.deps)).opened, true);
      assert.equal(classifyUrl(url).allowlisted, false);
      for (const [choice, reason] of [['cancel', 'cancelled'], ['copy', 'copied']]) {
        t.choose(choice);
        assert.equal((await openExternal(url, t.deps)).reason, reason);
        assert.equal(t.log.opened.length, 1);
        assert.deepEqual(t.log.confirms.at(-1), { url, host: 'review.example.test', punycodeHost: 'review.example.test', hasUserinfo, port });
        if (native) assert.equal(t.log.invokes.at(-1).confirmed, false);
      }
      assert.deepEqual(t.log.copied, [url]);
      t.choose('open');
      assert.equal((await openExternal(url, t.deps)).opened, true);
      assert.deepEqual(t.log.opened, [ordinary, url]);
      assert.equal(t.log.confirms.length, 4);
      if (native) assert.deepEqual(t.log.invokes.slice(-2).map(call => call.confirmed), [false, true]);
      t.choose('cancel');
      assert.equal((await openExternal(url, t.deps)).reason, 'cancelled');
      assert.equal(t.log.confirms.length, 5, 'Open approves only that attempt');
      assert.equal(t.log.opened.length, 2);
      assert.deepEqual(sessionAllowedHosts(), ['review.example.test']);
    });
  }

  test(`${mode}: an injected always choice for a special authority never creates host consent`, async () => {
    for (const [, url] of special) {
      resetLinkState();
      const t = rig(native);
      assert.equal((await openExternal(url, t.deps)).opened, true);
      assert.equal((await openExternal(url, t.deps)).opened, true);
      assert.equal(t.log.confirms.length, 2);
      assert.deepEqual(sessionAllowedHosts(), []);
      if (native) assert.deepEqual(t.log.invokes.map(call => call.confirmed), [false, true, false, true]);
      t.choose('cancel');
      assert.equal((await openExternal(ordinary, t.deps)).reason, 'cancelled');
      assert.equal(t.log.confirms.length, 3);
      assert.equal(t.log.opened.length, 2);
    }
  });
}

test('actual confirm dialog offers session consent for ordinary HTTPS links and restores focus', async t => {
  const document = installServiceDom(t);
  const trigger = document.createElement('button');
  document.body.append(trigger);
  trigger.focus();
  const pending = linkConfirmDialog({ url: ordinary, ...classifyUrl(ordinary) }, document);
  const dialog = document.querySelector('dialog');
  assert.ok(dialog?.open);
  assert.equal(document.activeElement?.getAttribute('value'), 'cancel');
  const checkbox = dialog.querySelector('input[type="checkbox"]');
  assert.ok(checkbox);
  assert.match(dialog.textContent, /Always allow standard HTTPS links to review\.example\.test/);
  checkbox.checked = true;
  dialog.close('open');
  assert.equal(await pending, 'always');
  assert.equal(document.activeElement, trigger);
  assert.equal(document.querySelector('dialog'), null);
});

for (const [label, url] of special) {
  test(`actual confirm dialog requires each ${label} decision and preserves cancel/copy/open`, async t => {
    const document = installServiceDom(t);
    for (const [closeValue, result] of [['', 'cancel'], ['copy', 'copy'], ['open', 'open']]) {
      const pending = linkConfirmDialog({ url, ...classifyUrl(url) }, document);
      const dialog = document.querySelector('dialog');
      assert.ok(dialog?.open);
      assert.equal(document.activeElement?.getAttribute('value'), 'cancel');
      assert.equal(dialog.querySelector('input[type="checkbox"]'), null);
      assert.match(dialog.textContent, /This link requires confirmation each time\./);
      assert.ok(dialog.textContent.includes(url));
      if (classifyUrl(url).hasUserinfo) assert.match(dialog.textContent, /contains a username or password/);
      if (classifyUrl(url).port) assert.match(dialog.textContent, /port 8443/);
      dialog.close(closeValue);
      assert.equal(await pending, result);
      assert.equal(document.querySelector('dialog'), null);
    }
  });
}

function anchor(href, attrs = {}) {
  const a = {
    closest: selector => selector === 'a[href]' ? a : null,
    hasAttribute: key => key === 'href' || Object.hasOwn(attrs, key),
    getAttribute: key => key === 'href' ? href : attrs[key] ?? null,
  };
  return a;
}

test('CDL branding marks its destination as external even when the browser shell shares its host', () => {
  const html = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  const markup = html.match(/<a\b[^>]*\bclass="[^"]*\bcdl-rail-home\b[^"]*"[^>]*>/)?.[0];
  assert.ok(markup);
  assert.match(markup, /\sdata-external(?:\s|=|>)/);
  assert.ok(markup.includes(`href="${cdlUrl}"`));
  const base = 'https://djshellshoxxx.github.io/deckchek/index.html';
  const origin = new URL(base).origin;
  for (const href of [cdlUrl, '../circuitdriftlabs/']) {
    assert.equal(interceptTarget(anchor(href, { 'data-external': '' }), base, origin), href);
  }
  for (const href of ['help.html', '#results', '/deckchek/report.html']) {
    assert.equal(interceptTarget(anchor(href), base, origin), null);
  }
});

test('shared-host external links keep keyboard, modified-click, middle-click and context-menu policy', async t => {
  const listeners = {};
  const root = {
    addEventListener: (name, callback) => { listeners[name] = callback; },
    removeEventListener: name => { delete listeners[name]; },
  };
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: {
    origin: 'https://djshellshoxxx.github.io', href: 'https://djshellshoxxx.github.io/deckchek/index.html',
  } });
  const f = rig(false), off = installLinkInterceptor(root, f.deps);
  t.after(() => {
    off();
    if (location) Object.defineProperty(globalThis, 'location', location); else delete globalThis.location;
  });
  const target = anchor('../circuitdriftlabs/', { 'data-external': '' });
  const fire = async (type, properties, node = target) => {
    const event = { type, target: node, button: 0, prevented: false, stopped: false,
      preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...properties };
    listeners[type](event);
    await new Promise(resolve => setImmediate(resolve));
    return event;
  };
  f.choose('cancel');
  const keyboard = await fire('click', { detail: 0 });
  assert.equal(keyboard.prevented && keyboard.stopped, true);
  assert.deepEqual(f.log.opened, []);
  assert.equal(f.log.confirms.at(-1)?.url, cdlUrl);
  f.choose('open');
  for (const [type, properties] of [['click', { ctrlKey: true }], ['auxclick', { button: 1 }]]) {
    const event = await fire(type, properties);
    assert.equal(event.prevented && event.stopped, true);
  }
  assert.deepEqual(f.log.opened, [cdlUrl, cdlUrl]);
  const menu = await fire('contextmenu', { button: 2 });
  assert.equal(menu.prevented, true);
  assert.equal(f.log.opened.length, 2, 'context menus never open a destination');
  for (const href of ['help.html', '#results']) {
    assert.equal((await fire('click', {}, anchor(href))).prevented, false);
    assert.equal((await fire('contextmenu', { button: 2 }, anchor(href))).prevented, false);
  }
});
