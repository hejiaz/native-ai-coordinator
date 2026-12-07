// What a test holds is released by one after-hook: Node's runner skips a test's later after-hooks once one fails, so
// a resource left to a hook of its own would stay held, and an open server would keep the test's file from exiting.
const releases = new WeakMap();

/**
 * Releases what `release` holds once the test `t` ends. Every release registered on `t` runs, in the order registered,
 * even after one before it failed; the test then fails with the first failure.
 */
export function releaseAfter(t, release) {
  if (!releases.has(t)) {
    const pending = [];
    releases.set(t, pending);
    t.after(async () => {
      const failures = [];
      for (const each of pending) await Promise.resolve().then(each).catch((error) => { failures.push(error); });
      if (failures.length > 0) throw failures[0];
    });
  }
  releases.get(t).push(release);
}
