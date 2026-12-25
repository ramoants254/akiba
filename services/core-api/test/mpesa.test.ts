import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestStkPush } from '../src/payments/mpesa.js';

const required = ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'MPESA_CALLBACK_URL'] as const;
const input = { phone: '254712345678', amountKes: 10, accountReference: 'AK1234567890', description: 'Akiba deposit', callbackUrl: 'https://example.test/callback' };

test('M-Pesa requests fail closed when provider configuration is missing', async () => {
  const previous = Object.fromEntries(required.map((key) => [key, process.env[key]]));
  for (const key of required) delete process.env[key];
  try {
    await assert.rejects(requestStkPush(input), (error: any) => error.definite === true && /not configured/.test(error.message));
  } finally {
    for (const key of required) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('an incomplete successful provider response stays pending for reconciliation', async () => {
  const previous = Object.fromEntries(required.map((key) => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  Object.assign(process.env, {
    MPESA_CONSUMER_KEY: 'key', MPESA_CONSUMER_SECRET: 'secret', MPESA_SHORTCODE: '123456',
    MPESA_PASSKEY: 'passkey', MPESA_CALLBACK_URL: 'https://example.test/callback'
  });
  let callCount = 0;
  globalThis.fetch = (async () => {
    callCount += 1;
    const body = callCount === 1 ? { access_token: 'test-token', expires_in: '3600' } : { ResponseCode: '0' };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    await assert.rejects(requestStkPush(input), (error: any) => error.definite === false && /incomplete response/.test(error.message));
    assert.equal(callCount, 2);
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of required) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
