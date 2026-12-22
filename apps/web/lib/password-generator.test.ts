import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimatePasswordEntropy, strengthLabel } from './password-generator.ts';

const rate = (password: string) => strengthLabel(estimatePasswordEntropy(password)).label;

test('a typed password is rated by the characters it uses, not by its length alone', () => {
  // 12 lowercase letters: about 56 bits, not the 77 a full 88-character set would give.
  assert.equal(rate('aaaaaaaaaaaa'), 'Fair');
  // 12 digits: about 39 bits.
  assert.equal(rate('123456789012'), 'Weak');
  assert.equal(rate('password'), 'Weak');
});

test('a password mixing every class keeps a high rating', () => {
  assert.equal(rate('Tr0ub4dor&3xyz!Q'), 'Excellent');
});

test('the estimate counts characters, not UTF-16 units, and is 0 for an empty password', () => {
  assert.equal(estimatePasswordEntropy(''), 0);
  assert.equal(estimatePasswordEntropy('ééé'), estimatePasswordEntropy('!!!'));
});
