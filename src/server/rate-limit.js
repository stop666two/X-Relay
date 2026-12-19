export function createLimiter({ windowMs, max, now = Date.now }) {
  if (!(windowMs > 0) || !(max > 0)) throw new Error('createLimiter requires positive windowMs and max');
  const buckets = new Map();

  const timer = setInterval(() => {
    const current = now();
    for (const [key, bucket] of buckets) {
      if (current >= bucket.reset) buckets.delete(key);
    }
  }, Math.max(1000, Math.min(windowMs, 60000)));
  timer.unref?.();

  function take(key) {
    const current = now();
    let bucket = buckets.get(key);
    if (!bucket || current >= bucket.reset) {
      bucket = { count: 0, reset: current + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count++;
    return bucket.count <= max;
  }

  function retryAfterMs(key) {
    const bucket = buckets.get(key);
    if (!bucket) return 0;
    return Math.max(0, bucket.reset - now());
  }

  function reset(key) {
    if (key === undefined) buckets.clear();
    else buckets.delete(key);
  }

  function dispose() {
    clearInterval(timer);
    buckets.clear();
  }

  return { take, retryAfterMs, reset, dispose };
}
