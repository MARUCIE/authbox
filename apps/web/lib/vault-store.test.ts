import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { register } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useVaultStore, type DecryptedVaultItem } from './vault-store.ts';

const WEB_DIR = fileURLToPath(new URL('..', import.meta.url));
const SOURCE_DIRS = ['app', 'components', 'lib'].map((dir) => join(WEB_DIR, dir));

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

function webPath(file: string): string {
  return relative(WEB_DIR, file).split('\\').join('/');
}

function reset(): void {
  useVaultStore.getState().clearSession();
}

function accountItem(id: string): DecryptedVaultItem {
  return {
    id,
    vaultId: 'account-vault',
    itemType: 'login',
    name: id,
    data: {},
    favorite: false,
    revision: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

// Opens a seed key over the given state and returns every state the store
// published along the way, so a split update cannot hide a mixed state.
function openSeedKeyAndRecord(seedKey: Uint8Array) {
  const published: ReturnType<typeof useVaultStore.getState>[] = [];
  const unsubscribe = useVaultStore.subscribe((state) => published.push(state));
  try {
    useVaultStore.getState().openLocalVault(seedKey);
  } finally {
    unsubscribe();
  }
  return published;
}

function assertSignedOutWithSeedKey(seedKey: Uint8Array): void {
  const after = useVaultStore.getState();
  assert.equal(after.sessionToken, null);
  assert.equal(after.userId, null);
  assert.equal(after.lastSync, null);
  assert.equal(after.items.size, 0);
  assert.equal(after.vaultKey, seedKey);
  assert.equal(after.status, 'unlocked');
}

function assertNoMixedState(published: ReturnType<typeof useVaultStore.getState>[], seedKey: Uint8Array): void {
  assert.ok(published.length > 0, 'openLocalVault must publish a state');
  for (const state of published) {
    assert.ok(
      !(state.vaultKey === seedKey && state.sessionToken !== null),
      'a seed key was published next to a server session',
    );
  }
}

test('a seed key over an unlocked account drops the session, items and cursor in the same update', () => {
  reset();
  const store = useVaultStore.getState();
  store.setSession('server-session', 'user-1');
  store.unlockVault(new Uint8Array([1, 1, 1]));
  store.addItem(accountItem('account-item'));
  store.setLastSync('cursor-1');
  assert.equal(useVaultStore.getState().items.size, 1);

  const seedKey = new Uint8Array([2, 2, 2]);
  const published = openSeedKeyAndRecord(seedKey);

  assertNoMixedState(published, seedKey);
  assertSignedOutWithSeedKey(seedKey);
});

// The DP-01 path: a signed-in user locks, then runs /create or /restore.
test('a seed key over a locked account session unlocks only the local vault', () => {
  reset();
  const store = useVaultStore.getState();
  store.setSession('server-session', 'user-1');
  store.unlockVault(new Uint8Array([1, 1, 1]));
  store.setLastSync('cursor-1');
  useVaultStore.getState().lockVault();
  assert.equal(useVaultStore.getState().status, 'locked');
  assert.equal(useVaultStore.getState().sessionToken, 'server-session');

  const seedKey = new Uint8Array([4, 4, 4]);
  const published = openSeedKeyAndRecord(seedKey);

  assertNoMixedState(published, seedKey);
  assertSignedOutWithSeedKey(seedKey);
});

test('the account path keeps its session', () => {
  reset();
  const store = useVaultStore.getState();
  store.setSession('server-session', 'user-1');
  store.unlockVault(new Uint8Array([3]));
  assert.equal(useVaultStore.getState().sessionToken, 'server-session');
  assert.equal(useVaultStore.getState().status, 'unlocked');
});

// Only pages that unwrap the account's own key may reach the store's
// unlockVault, whether by call, selector or destructuring. Any other caller
// (a seed or imported key) must use openLocalVault, which signs out first.
// lib/auth.ts exports an unrelated unlockVault (the crypto unwrap); a
// reference to the store action is a property access or a destructured name.
const STORE_UNLOCK_REF = /\.unlockVault\b|\{[^}]*\bunlockVault\b[^}]*\}\s*=\s*useVaultStore\b|getState\(\)\s*\[\s*['"]unlockVault['"]\s*\]/;

test('only the login and unlock pages reach the store unlockVault', () => {
  const callers = sourceFiles(SOURCE_DIRS[0])
    .concat(sourceFiles(SOURCE_DIRS[1]), sourceFiles(SOURCE_DIRS[2]))
    .filter((file) => !file.endsWith(join('lib', 'vault-store.ts')))
    .filter((file) => STORE_UNLOCK_REF.test(readFileSync(file, 'utf-8')))
    .map(webPath)
    .sort();
  assert.deepEqual(callers, ['app/(auth)/login/page.tsx', 'app/(auth)/unlock/page.tsx']);
});

test('/create and /restore install their seed key with openLocalVault', () => {
  for (const page of ['app/(auth)/create/page.tsx', 'app/(auth)/restore/page.tsx']) {
    const source = readFileSync(join(WEB_DIR, page), 'utf-8');
    assert.match(source, /useVaultStore\(\(s\) => s\.openLocalVault\)/, `${page} selects openLocalVault`);
    assert.match(source, /\bopenLocalVault\(keys\.vaultKey\)/, `${page} opens the seed key`);
  }
});

// lib/vault-service.ts imports its siblings without an extension (Next's
// bundler resolution); Node needs '.ts' added to load it here.
const SIBLING_TS_HOOK = `export async function resolve(specifier, context, next) {
  if (/^\\.\\.?\\//.test(specifier) && !/\\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.includes('/apps/web/lib/')) {
    return next(specifier + '.ts', context);
  }
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(SIBLING_TS_HOOK)}`);

// A create or update that began under the account key must not land in the
// vault that replaced it while the request was in flight (seed vault, locked
// vault): the account's plaintext would sit in a store it does not belong to.
for (const replace of [
  { name: 'openLocalVault', run: () => useVaultStore.getState().openLocalVault(new Uint8Array(32).fill(9)) },
  { name: 'lockVault', run: () => useVaultStore.getState().lockVault() },
]) {
  test(`an in-flight account write stays out of the store after ${replace.name}`, async () => {
    const service = await import('./vault-service.ts');
    const { vaultApi } = await import('./api.ts');
    const original = { createItem: vaultApi.createItem, updateItem: vaultApi.updateItem };
    // Each request signals when it reaches the API, so the vault is replaced
    // only once both writes are really in flight (no fixed sleep to race).
    let releaseCreate = () => {};
    let releaseUpdate = () => {};
    let createSent = () => {};
    let updateSent = () => {};
    const bothSent = Promise.all([
      new Promise<void>((resolve) => { createSent = resolve; }),
      new Promise<void>((resolve) => { updateSent = resolve; }),
    ]);
    vaultApi.createItem = (() =>
      new Promise((resolve) => {
        releaseCreate = () => resolve({ id: 'created-item', vaultId: 'account-vault' });
        createSent();
      })) as typeof vaultApi.createItem;
    vaultApi.updateItem = (() =>
      new Promise((resolve) => {
        releaseUpdate = () => resolve(undefined);
        updateSent();
      })) as typeof vaultApi.updateItem;
    try {
      reset();
      const store = useVaultStore.getState();
      store.setSession('server-session', 'user-1');
      store.unlockVault(new Uint8Array(32).fill(1));
      store.addItem(accountItem('existing-item'));

      const creating = service.createVaultItem('login', 'account login', { password: 'account-secret' });
      const updating = service.updateVaultItem('existing-item', 'renamed', { password: 'account-secret-2' });
      await bothSent;

      replace.run();
      const replaced = useVaultStore.getState().items;
      releaseCreate();
      releaseUpdate();
      await Promise.all([creating, updating]);

      assert.equal(useVaultStore.getState().items, replaced, 'the replacing vault kept its own items');
      assert.equal(useVaultStore.getState().items.size, 0);
    } finally {
      vaultApi.createItem = original.createItem;
      vaultApi.updateItem = original.updateItem;
      reset();
    }
  });
}
