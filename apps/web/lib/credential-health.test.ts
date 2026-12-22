import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCredentialHealth, healthCheckFields } from './credential-health.ts';

test('a provider that never answers ends in an error result, not an endless check', { timeout: 2000 }, async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    })) as typeof fetch;

  const result = await checkCredentialHealth('openai', { api_key: 'sk-test' }, 50);
  assert.equal(result.status, 'error');
  assert.equal(result.message, 'No answer from the provider');
});

test('a provider answer is still parsed', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;

  const result = await checkCredentialHealth('openai', { api_key: 'sk-test' });
  assert.equal(result.status, 'invalid');
});

test('saved fields are read from a JSON string, an object or the flat item', () => {
  assert.deepEqual(healthCheckFields({ credentials: '{"api_key":"k1"}' }), { api_key: 'k1' });
  assert.deepEqual(healthCheckFields({ credentials: { api_key: 'k2' } }), { api_key: 'k2' });
  assert.deepEqual(healthCheckFields({ keyValue: 'k3', providerId: 'openai' }), {
    api_key: 'k3',
    keyValue: 'k3',
    providerId: 'openai',
  });
});

test('unreadable saved fields give null instead of throwing', () => {
  assert.equal(healthCheckFields({ credentials: '{not json' }), null);
  assert.equal(healthCheckFields({ credentials: '42' }), null);
});
