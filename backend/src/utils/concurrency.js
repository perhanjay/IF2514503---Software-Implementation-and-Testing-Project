/**
 * Execute async tasks over items with a bounded concurrency limit while preserving input order.
 */
export async function runWithConcurrency(items, concurrency, iteratee) {
  // Normalize iterables before handing their items to the worker pool.
  const list = Array.isArray(items) ? items : Array.from(items || []);
  if (list.length === 0) return [];

  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  const errors = new Array(list.length);
  let nextIndex = 0;

  /** Take the next available task until this group has no work left. */
  async function worker() {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= list.length) return;
      try {
        results[idx] = await iteratee(list[idx], idx);
      } catch (err) {
        errors[idx] = err;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));

  for (let i = 0; i < errors.length; i += 1) {
    if (errors[i] !== undefined) {
      throw errors[i];
    }
  }
  return results;
}
