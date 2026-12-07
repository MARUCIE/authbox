import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useVaultStore } from './vault-store.ts';

const APP_DIR = fileURLToPath(new URL('../app', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

function reset(): void {
  useVaultStore.getState().clearSession();
}

test('a seed key drops the server session in the same update', () => {
  reset();
  const store = useVaultStore.getState();
  store.setSession('server-session', 'user-1');
  store.unlockVault(new Uint8Array([1, 1, 1]));
  store.setLastSync('cursor-1');

  const seedKey = new Uint8Array([2, 2, 2]);
  useVaultStore.getState().openLocalVault(seedKey);

  const after = useVaultStore.getState();
  assert.equal(after.sessionToken, null);
  assert.equal(after.userId, null);
  assert.equal(after.lastSync, null);
  assert.equal(after.items.size, 0);
  assert.equal(after.vaultKey, seedKey);
  assert.equal(after.status, 'unlocked');
});

test('the account path keeps its session', () => {
  reset();
  const store = useVaultStore.getState();
  store.setSession('server-session', 'user-1');
  store.unlockVault(new Uint8Array([3]));
  assert.equal(useVaultStore.getState().sessionToken, 'server-session');
  assert.equal(useVaultStore.getState().status, 'unlocked');
});

// Only pages that unwrap the account's own key may call unlockVault. Any other
// caller (a seed or imported key) must use openLocalVault, which signs out first.
test('only the login and unlock pages install a key next to a server session', () => {
  const callers = sourceFiles(APP_DIR)
    .filter((file) => /\bunlockVault\s*\(/.test(readFileSync(file, 'utf-8').replace(/unlockVault as \w+/g, '')))
    .map((file) => relative(APP_DIR, file).split('\\').join('/'))
    .sort();
  assert.deepEqual(callers, ['(auth)/login/page.tsx', '(auth)/unlock/page.tsx']);
});
