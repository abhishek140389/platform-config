// Rate-aware client: at most `concurrency` calls at once, spaced out, stops cleanly when the limit is low,
// waits (bounded) on secondary rate limits. `call(path)` returns { status, headers, body }.
export class RateLimitLow extends Error {}

export function createClient({ call, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), reserve = 100, concurrency = 10, minIntervalMs = 90, maxWaitS = 90, maxRetries = 3 }) {
  const state = { calls: 0, remaining: null, stopped: null, waitedS: 0, retries: 0 };
  let active = 0;
  let nextSlot = 0;
  const queue = [];

  const pump = () => {
    while (active < concurrency && queue.length) {
      active++;
      const job = queue.shift();
      job().finally(() => {
        active--;
        pump();
      });
    }
  };
  const limited = (fn) => new Promise((resolve, reject) => {
    queue.push(() => fn().then(resolve, reject));
    pump();
  });

  const one = async (path) => {
    for (let attempt = 0; ; attempt++) {
      if (state.stopped) throw new RateLimitLow(state.stopped);
      if (state.remaining != null && state.remaining < reserve) {
        state.stopped = `only ${state.remaining} API calls left this hour`;
        throw new RateLimitLow(state.stopped);
      }
      const slot = Math.max(Date.now(), nextSlot);
      nextSlot = slot + minIntervalMs;
      if (slot > Date.now()) await sleep(slot - Date.now());
      state.calls++;
      let res;
      try {
        res = await call(path);
        if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      } catch (e) {
        // one retry on a network failure or 5xx
        await sleep(1000);
        state.retries++;
        state.calls++;
        res = await call(path);
      }
      const rem = res.headers['x-ratelimit-remaining'];
      if (rem != null) state.remaining = Number(rem);
      const msg = (res.body && res.body.message) || '';
      const limited403 = res.status === 429 || (res.status === 403 && (res.headers['retry-after'] != null || /secondary rate limit|abuse/i.test(msg)));
      if (limited403) {
        const wanted = Number(res.headers['retry-after']) || 60;
        if (attempt >= maxRetries || wanted > maxWaitS) {
          state.stopped = 'GitHub secondary rate limit, waiting would be too long';
          throw new RateLimitLow(state.stopped);
        }
        state.retries++;
        state.waitedS += wanted;
        await sleep(wanted * 1000);
        continue;
      }
      if (res.status === 403 && state.remaining === 0) {
        state.stopped = 'GitHub hourly rate limit reached';
        throw new RateLimitLow(state.stopped);
      }
      return res;
    }
  };
  const api = (path) => limited(() => one(path));
  api.state = state;
  return api;
}
