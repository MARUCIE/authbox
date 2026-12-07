// Run with: npm test (node --experimental-strip-types --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TabBadges, type BadgeApi } from './badge.ts';

interface Call { tabId?: number; text?: string; color?: string }

function setup(counts: Record<string, number>, openTabs: number[] = []) {
  const texts: Call[] = [];
  const colors: Call[] = [];
  /** Documents the tabs still show. */
  const shownDocs = new Set<string>();
  const api: BadgeApi = {
    setBadgeText: async (d) => { texts.push(d); },
    setBadgeBackgroundColor: async (d) => { colors.push(d); },
    openTabIds: async () => openTabs,
    documentShown: async (_tabId, documentId) => shownDocs.has(documentId),
  };
  const state = { counts };
  const badges = new TabBadges(api, (url) => state.counts[url] ?? 0);
  return { badges, texts, colors, state, shownDocs };
}

const form = (
  tabId: number,
  url: string,
  documentId = `doc-${tabId}`,
  documentLifecycle = 'active',
) => ({
  tabId,
  url,
  documentId,
  documentLifecycle,
});

test('FORM_DETECTED sets the badge for the sending tab only', async () => {
  const { badges, texts, colors } = setup({ 'https://a.com/login': 2 });
  badges.formDetected(form(7, 'https://a.com/login'));
  assert.deepEqual(texts, [{ tabId: 7, text: '2' }]);
  assert.equal(colors.length, 1);
  assert.equal(colors[0].tabId, 7);
});

test('a tab with no match gets an empty badge for that tab', async () => {
  const { badges, texts } = setup({});
  badges.formDetected(form(3, 'https://b.com/'));
  assert.deepEqual(texts, [{ tabId: 3, text: '' }]);
});

test('every badge call names a tab: a background tab never sets the global badge', async () => {
  const { badges, texts, colors } = setup({ 'https://a.com/': 1, 'https://b.com/': 4 });
  badges.formDetected(form(1, 'https://a.com/'));
  badges.formDetected(form(2, 'https://b.com/'));
  await badges.refreshAll();
  badges.activated(1);
  for (const c of [...texts, ...colors]) assert.equal(typeof c.tabId, 'number');
});

test('activating a tab recomputes its badge from the current vault state', async () => {
  const { badges, texts, state } = setup({});
  badges.formDetected(form(5, 'https://a.com/'));
  assert.deepEqual(texts.at(-1), { tabId: 5, text: '' });
  state.counts = { 'https://a.com/': 3 }; // vault unlocked meanwhile
  badges.activated(5);
  assert.deepEqual(texts.at(-1), { tabId: 5, text: '3' });
});

test('activating a tab with no detected form changes nothing', async () => {
  const { badges, texts } = setup({});
  badges.activated(9);
  assert.deepEqual(texts, []);
});

test('refreshAll clears every tracked tab once the vault locks', async () => {
  const { badges, texts, state } = setup({ 'https://a.com/': 1, 'https://b.com/': 2 });
  badges.formDetected(form(1, 'https://a.com/'));
  badges.formDetected(form(2, 'https://b.com/'));
  texts.length = 0;
  state.counts = {};
  await badges.refreshAll();
  assert.deepEqual(
    texts.sort((x, y) => x.tabId! - y.tabId!),
    [{ tabId: 1, text: '' }, { tabId: 2, text: '' }],
  );
});

test('a finished load that replaced the document clears the tab and stops tracking it', async () => {
  const { badges, texts } = setup({ 'https://a.com/': 1 }, [1]);
  badges.formDetected(form(1, 'https://a.com/'));
  await badges.loaded(1); // doc-1 is no longer shown
  assert.deepEqual(texts.at(-1), { tabId: 1, text: '' });
  texts.length = 0;
  badges.activated(1);
  await badges.refreshAll();
  assert.deepEqual(texts, [{ tabId: 1, text: '' }]); // cleared, not recounted
});

test('a finished load that kept the document keeps its count', async () => {
  const { badges, texts, shownDocs } = setup({ 'https://a.com/': 1 });
  badges.formDetected(form(1, 'https://a.com/', 'd'));
  shownDocs.add('d');
  texts.length = 0;
  await badges.loaded(1);
  assert.deepEqual(texts, []);
  badges.activated(1);
  assert.deepEqual(texts, [{ tabId: 1, text: '1' }]);
});

test('a new document that reports while the old one is being checked keeps its count', async () => {
  let answer!: (shown: boolean) => void;
  const texts: Call[] = [];
  const api: BadgeApi = {
    setBadgeText: async (d) => { texts.push(d); },
    setBadgeBackgroundColor: async () => {},
    openTabIds: async () => [],
    documentShown: () => new Promise((r) => { answer = r; }),
  };
  const badges = new TabBadges(api, () => 2);
  badges.formDetected(form(1, 'https://a.com/', 'old'));
  const done = badges.loaded(1);
  badges.formDetected(form(1, 'https://b.com/', 'new'));
  answer(false); // 'old' is gone
  await done;
  assert.deepEqual(texts.at(-1), { tabId: 1, text: '2' });
});

test('a failed document check counts as replaced', async () => {
  const texts: Call[] = [];
  const api: BadgeApi = {
    setBadgeText: async (d) => { texts.push(d); },
    setBadgeBackgroundColor: async () => {},
    openTabIds: async () => [],
    documentShown: () => Promise.reject(new Error('No tab with id: 1')),
  };
  const badges = new TabBadges(api, () => 1);
  badges.formDetected(form(1, 'https://a.com/'));
  await badges.loaded(1);
  assert.deepEqual(texts.at(-1), { tabId: 1, text: '' });
});

test('a closed tab is forgotten without touching its badge', async () => {
  const { badges, texts } = setup({ 'https://a.com/': 1 });
  badges.formDetected(form(1, 'https://a.com/'));
  texts.length = 0;
  badges.removed(1);
  await badges.refreshAll();
  badges.activated(1);
  assert.deepEqual(texts, []);
});

test('a rejected badge call (tab already gone) does not throw', async () => {
  const api: BadgeApi = {
    setBadgeText: () => Promise.reject(new Error('No tab with id: 4')),
    setBadgeBackgroundColor: () => Promise.reject(new Error('No tab with id: 4')),
    openTabIds: () => Promise.reject(new Error('tabs.query failed')),
    documentShown: () => Promise.reject(new Error('No tab with id: 4')),
  };
  const badges = new TabBadges(api, () => 1);
  badges.formDetected(form(4, 'https://a.com/'));
  await badges.loaded(4);
  await badges.refreshAll();
  await new Promise((r) => setTimeout(r, 0)); // an unhandled rejection would fail the run
});

test('a fresh instance (worker restart) clears badges an earlier instance set', async () => {
  const earlier = setup({ 'https://a.com/': 2 }, [1, 2]);
  earlier.badges.formDetected(form(1, 'https://a.com/'));
  assert.deepEqual(earlier.texts, [{ tabId: 1, text: '2' }]);
  const fresh = setup({}, [1, 2]); // nothing tracked, vault locked
  await fresh.badges.refreshAll();
  assert.deepEqual(fresh.texts, [{ tabId: 1, text: '' }, { tabId: 2, text: '' }]);
});

test('refreshAll recounts tracked tabs and clears every other open tab', async () => {
  const { badges, texts } = setup({ 'https://a.com/': 2 }, [1, 2, 3]);
  badges.formDetected(form(2, 'https://a.com/'));
  texts.length = 0;
  await badges.refreshAll();
  assert.deepEqual(texts, [{ tabId: 1, text: '' }, { tabId: 2, text: '2' }, { tabId: 3, text: '' }]);
});

test('a finished load clears a tab this instance never tracked', async () => {
  const { badges, texts } = setup({});
  await badges.loaded(6);
  assert.deepEqual(texts, [{ tabId: 6, text: '' }]);
});

test('reports from a document that is not active are ignored', async () => {
  const { badges, texts } = setup({ 'https://a.com/': 1 });
  for (const lifecycle of ['prerender', 'cached', 'pending_deletion', undefined]) {
    badges.formDetected({ ...form(1, 'https://a.com/', 'd'), documentLifecycle: lifecycle });
  }
  assert.deepEqual(texts, []);
  badges.formDetected(form(1, 'https://a.com/', 'd', 'active'));
  assert.deepEqual(texts, [{ tabId: 1, text: '1' }]);
});

test('a document back from the back/forward cache counts again when it reports', async () => {
  const { badges, texts } = setup({ 'https://a.com/': 1 });
  badges.formDetected(form(1, 'https://a.com/', 'a'));
  await badges.loaded(1); // a -> b: 'a' is cached, not shown
  badges.formDetected(form(1, 'https://a.com/', 'a', 'cached'));
  assert.deepEqual(texts.at(-1), { tabId: 1, text: '' });
  badges.formDetected(form(1, 'https://a.com/', 'a')); // back to a
  assert.deepEqual(texts.at(-1), { tabId: 1, text: '1' });
});
