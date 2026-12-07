// Run with: npm test (node --experimental-strip-types --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { USERNAME_SELECTOR } from './autofill-selectors.ts';

const parts = USERNAME_SELECTOR.split(',').map((s) => s.trim());

test('has no bare text-input fallback that would catch any text box', () => {
  assert.ok(!parts.includes('input[type="text"]'));
  for (const p of parts) {
    if (p.startsWith('input[type="text"]')) {
      assert.notEqual(p, 'input[type="text"]', p);
      assert.match(p, /^input\[type="text"\]\[[^\]]+\]$/, p);
    }
  }
});

test('keeps email, autocomplete=username and name/id-hinted text inputs', () => {
  for (const p of [
    'input[type="email"]',
    'input[type="text"][autocomplete="username"]',
    'input[type="text"][name*="user" i]',
    'input[type="text"][name*="email" i]',
    'input[type="text"][id*="user" i]',
    'input[type="text"][id*="email" i]',
  ]) {
    assert.ok(parts.includes(p), `missing ${p}`);
  }
});
