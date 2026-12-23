import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, RateLimitLow } from '../src/client.mjs';

const ok = (remaining = 4000) => ({ status: 200, headers: { 'x-ratelimit-remaining': String(remaining) }, body: {} });
const base = { minIntervalMs: 0, sleep: async () => {} };

test('counts calls and tracks remaining', async () => {
  const api = createClient({ ...base, call: async () => ok(3999) });
  await api('repos/o/r');
  await api('repos/o/r');
  assert.equal(api.state.calls, 2);
  assert.equal(api.state.remaining, 3999);
});

test('stops cleanly when the limit is low, and keeps refusing', async () => {
  const api = createClient({ ...base, reserve: 100, call: async () => ok(50) });
  await api('repos/o/r');
  await assert.rejects(api('repos/o/r'), RateLimitLow);
  await assert.rejects(api('repos/o/r'), /50 API calls left/);
  assert.equal(api.state.calls, 1);
});

test('secondary rate limit: waits retry-after, then succeeds', async () => {
  let n = 0;
  const waits = [];
  const api = createClient({ ...base, sleep: async (ms) => waits.push(ms), call: async () => (n++ === 0 ? { status: 403, headers: { 'retry-after': '7' }, body: { message: 'secondary rate limit' } } : ok()) });
  const r = await api('repos/o/r');
  assert.equal(r.status, 200);
  assert.deepEqual(waits, [7000]);
  assert.equal(api.state.retries, 1);
});

test('secondary rate limit: a wait longer than the bound stops the run', async () => {
  const api = createClient({ ...base, call: async () => ({ status: 429, headers: { 'retry-after': '600' }, body: {} }) });
  await assert.rejects(api('repos/o/r'), RateLimitLow);
});

test('secondary rate limit: gives up after the retry bound', async () => {
  const api = createClient({ ...base, maxRetries: 2, call: async () => ({ status: 403, headers: { 'retry-after': '1' }, body: {} }) });
  await assert.rejects(api('repos/o/r'), RateLimitLow);
  assert.equal(api.state.calls, 3);
});

test('a plain 403 (plan limit) is returned, not treated as a rate limit', async () => {
  const api = createClient({ ...base, call: async () => ({ status: 403, headers: { 'x-ratelimit-remaining': '4000' }, body: { message: 'Upgrade to GitHub Pro' } }) });
  assert.equal((await api('repos/o/r')).status, 403);
});

test('never runs more than the concurrency limit', async () => {
  let active = 0;
  let peak = 0;
  const api = createClient({ ...base, concurrency: 10, call: async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    return ok();
  } });
  await Promise.all(Array.from({ length: 40 }, () => api('repos/o/r')));
  assert.equal(peak, 10);
});

test('retries once on a 5xx and once on a network failure', async () => {
  let n = 0;
  const api = createClient({ ...base, call: async () => (n++ === 0 ? { status: 502, headers: {}, body: null } : ok()) });
  assert.equal((await api('repos/o/r')).status, 200);
  let m = 0;
  const api2 = createClient({ ...base, call: async () => {
    if (m++ === 0) throw new Error('network');
    return ok();
  } });
  assert.equal((await api2('repos/o/r')).status, 200);
});

test('a second failure is not retried again', async () => {
  const api = createClient({ ...base, call: async () => ({ status: 503, headers: {}, body: null }) });
  assert.equal((await api('repos/o/r')).status, 503); // returned to the caller after one retry
  assert.equal(api.state.calls, 2);
});
