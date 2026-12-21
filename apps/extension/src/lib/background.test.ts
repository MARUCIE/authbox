// Run with: npm test (node --experimental-strip-types --test)
//
// Drives the real background/index.ts with a stubbed `chrome` and a fake
// vault, so the wiring (which paths clear or re-render badges, which selector
// autofill sends) is tested, not only the helpers. Badge text lives in the
// stub, outside the module, the way Chrome keeps per-tab badges across a
// service-worker restart; a restart is a fresh import of index.ts.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { USERNAME_SELECTOR } from './autofill-selectors.ts';

const SRC = new URL('../', import.meta.url).href;
const FAKE_VAULT = 'authbox-test:vault-cache';

// Resolve the `@/` alias to the .ts sources and swap the vault cache (which
// needs crypto, the API and Vite env) for a fake backed by globalThis.
const hooks = `
const SRC = ${JSON.stringify(SRC)};
const FAKE = ${JSON.stringify(FAKE_VAULT)};
export async function resolve(spec, ctx, next) {
  if (spec === '@/lib/vault-cache') return { url: FAKE, shortCircuit: true };
  if (spec.startsWith('@/')) return { url: new URL(spec.slice(2) + '.ts', SRC).href, shortCircuit: true };
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (url === FAKE) {
    const names = ['unlock', 'lock', 'isUnlocked', 'itemCount', 'setSessionToken', 'clearSession', 'search', 'getItem'];
    const source = names.map((n) => 'export const ' + n + ' = (...a) => globalThis.__authboxVault.' + n + '(...a);').join('\\n');
    return { format: 'module', source, shortCircuit: true };
  }
  return next(url, ctx);
}`;
register('data:text/javascript,' + encodeURIComponent(hooks));

const RUNTIME_ID = 'authbox-ext';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;
const POPUP = { id: RUNTIME_ID, url: `${EXT_ORIGIN}src/popup/index.html` };
const PASSWORD = 'correct horse';

interface Item { id: string; name: string; username: string; password: string; uri: string[] }
const ITEM: Item = { id: 'i1', name: 'A', username: 'alice', password: 'pw', uri: ['https://a.com'] };

const vault = {
  unlocked: false,
  items: [ITEM],
  async unlock(pw: string) { this.unlocked = pw === PASSWORD; return this.unlocked; },
  lock() { this.unlocked = false; },
  isUnlocked() { return this.unlocked; },
  itemCount() { return this.unlocked ? this.items.length : 0; },
  async setSessionToken() {},
  async clearSession() { this.unlocked = false; },
  search(_q: string, uri?: string) {
    if (!this.unlocked || !uri) return [];
    const origin = new URL(uri).origin;
    return this.items.filter((i) => i.uri.some((u) => new URL(u).origin === origin));
  },
  getItem(id: string) { return this.unlocked ? this.items.find((i) => i.id === id) : undefined; },
};
(globalThis as Record<string, unknown>).__authboxVault = vault;

type Listener = (...args: any[]) => unknown;
/** Per-tab badge text as Chrome would show it; survives a worker restart. */
const shown = new Map<number, string>();
const openTabs = [{ id: 1, active: true }, { id: 2, active: false }];
let listeners: Record<string, Listener[]>;
let sentToTabs: Array<{ tabId: number; msg: any; opts: any }>;
/** Documents a message addressed by documentId still reaches (the tab's current top document). */
const liveDocuments = new Set<string>();

function event(name: string) {
  return { addListener: (fn: Listener) => { (listeners[name] ??= []).push(fn); } };
}

function installChrome(): void {
  listeners = {};
  sentToTabs = [];
  (globalThis as Record<string, unknown>).chrome = {
    runtime: {
      id: RUNTIME_ID,
      getURL: (p: string) => EXT_ORIGIN + p,
      onMessage: event('message'),
      onInstalled: event('installed'),
    },
    alarms: { create() {}, clear: async () => true, onAlarm: event('alarm') },
    action: {
      setBadgeText: async ({ tabId, text }: { tabId?: number; text: string }) => {
        if (tabId === undefined) throw new Error('test: global badge write');
        shown.set(tabId, text);
      },
      setBadgeBackgroundColor: async () => {},
    },
    tabs: {
      query: async (q: { active?: boolean }) =>
        q.active ? openTabs.filter((t) => t.active).map((t) => ({ ...t, url: 'https://a.com/login' })) : openTabs.map((t) => ({ ...t })),
      sendMessage: async (tabId: number, msg: unknown, opts: { documentId?: string }) => {
        if (opts.documentId !== undefined && !liveDocuments.has(opts.documentId)) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        sentToTabs.push({ tabId, msg, opts });
      },
      create: async () => ({}),
      onActivated: event('activated'),
      onUpdated: event('updated'),
      onRemoved: event('removed'),
    },
  };
}

let worker = 0;
/** Start a fresh service worker: new module instance, vault memory gone. */
async function startWorker(): Promise<void> {
  installChrome();
  vault.unlocked = false;
  worker += 1;
  await import(new URL(`background/index.ts?worker=${worker}`, SRC).href);
  await flush();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

function send(msg: unknown, sender: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    for (const fn of listeners.message ?? []) fn(msg, sender, resolve);
  }).then(async (res) => { await flush(); return res; });
}

function formFrom(tabId: number, url: string, documentId: string, documentLifecycle = 'active') {
  if (documentLifecycle === 'active') liveDocuments.add(documentId);
  return send(
    { type: 'FORM_DETECTED', payload: { uri: 'https://ignored.example/', fields: [] } },
    { id: RUNTIME_ID, tab: { id: tabId }, frameId: 0, url, documentId, documentLifecycle },
  );
}

async function fire(name: string, ...args: unknown[]): Promise<void> {
  for (const fn of listeners[name] ?? []) fn(...args);
  await flush();
}

beforeEach(async () => {
  shown.clear();
  liveDocuments.clear();
  await startWorker();
});

test('LOCK_VAULT clears the per-tab count', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a');
  assert.equal(shown.get(1), '1');
  await send({ type: 'LOCK_VAULT' }, POPUP);
  assert.equal(shown.get(1), '');
});

test('LOGOUT clears the per-tab count', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a');
  await send({ type: 'LOGOUT' }, POPUP);
  assert.equal(shown.get(1), '');
});

test('the auto-lock alarm clears the per-tab count', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a');
  await fire('alarm', { name: 'authbox-auto-lock' });
  assert.equal(shown.get(1), '');
});

test('a count set before a worker restart is cleared once the new worker locks', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a');
  assert.equal(shown.get(1), '1');
  await startWorker(); // the vault is gone; the badge Chrome holds is not
  await fire('alarm', { name: 'authbox-auto-lock' });
  assert.equal(shown.get(1), '');
});

test('a worker restart alone clears counts left by the previous worker', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a');
  await startWorker();
  assert.equal(shown.get(1), '');
});

test('LOCK_VAULT after a worker restart clears an untracked tab', async () => {
  shown.set(2, '3'); // left by an earlier worker
  await send({ type: 'LOCK_VAULT' }, POPUP);
  assert.equal(shown.get(2), '');
});

test('UNLOCK_VAULT re-renders a tab whose form was seen while locked', async () => {
  await formFrom(1, 'https://a.com/login', 'doc-a');
  assert.equal(shown.get(1), '');
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  assert.equal(shown.get(1), '1');
});

test('a finished page load clears the tab even when this worker never tracked it', async () => {
  shown.set(1, '2'); // left by an earlier worker
  await fire('updated', 1, { status: 'loading' });
  await fire('updated', 1, { status: 'complete' });
  assert.equal(shown.get(1), '');
});

test('a load that keeps the document (hash change, pushState, late iframe) keeps its count', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a');
  await fire('updated', 1, { status: 'loading' });
  assert.equal(shown.get(1), '1');
  await fire('updated', 1, { status: 'complete' }); // no new FORM_DETECTED follows
  assert.equal(shown.get(1), '1');
  // The check is a reply-only message to that document: no field matches, nothing is filled.
  assert.deepEqual(sentToTabs, [
    { tabId: 1, msg: { type: 'INJECT_AUTOFILL', payload: { selector: ':not(*)', value: '' } }, opts: { documentId: 'doc-a' } },
  ]);
  await formFrom(1, 'https://a.com/login', 'doc-a'); // a later report from the same document still counts
  assert.equal(shown.get(1), '1');
});

test('a load that replaced the document clears its count, even after a late report from it', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a');
  await fire('updated', 1, { status: 'loading' });
  await formFrom(1, 'https://a.com/login', 'doc-a'); // debounced report before the new page commits
  liveDocuments.delete('doc-a'); // the new page (no login form) commits
  await fire('updated', 1, { status: 'complete' });
  assert.equal(shown.get(1), '');
  await fire('activated', { tabId: 1 });
  assert.equal(shown.get(1), '', 'the old count is not brought back');
  await formFrom(1, 'https://a.com/login', 'doc-a', 'pending_deletion'); // after the commit
  assert.equal(shown.get(1), '');
  await formFrom(1, 'https://a.com/login', 'doc-a2'); // a new page that has a form
  assert.equal(shown.get(1), '1');
});

test('FORM_DETECTED without a documentId is refused', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  const res = await send(
    { type: 'FORM_DETECTED', payload: { uri: 'https://a.com/login', fields: [] } },
    { id: RUNTIME_ID, tab: { id: 1 }, frameId: 0, url: 'https://a.com/login', documentLifecycle: 'active' },
  );
  assert.deepEqual(res, { ok: false, error: 'Not allowed' });
  assert.notEqual(shown.get(1), '1');
});

test('FORM_DETECTED from a document that is no longer active is ignored', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  await formFrom(1, 'https://a.com/login', 'doc-a', 'pending_deletion');
  assert.notEqual(shown.get(1), '1');
  await formFrom(1, 'https://a.com/login', 'doc-b', 'cached');
  assert.notEqual(shown.get(1), '1');
});

test('autofill sends the username with USERNAME_SELECTOR to the top frame only', async () => {
  await send({ type: 'UNLOCK_VAULT', payload: { password: PASSWORD } }, POPUP);
  const res = await send({ type: 'AUTOFILL_REQUEST', payload: { itemId: 'i1' } }, POPUP);
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(
    sentToTabs.map((s) => [s.tabId, s.msg.payload.selector, s.msg.payload.value, s.opts.frameId]),
    [
      [1, USERNAME_SELECTOR, 'alice', 0],
      [1, 'input[type="password"]', 'pw', 0],
    ],
  );
});
