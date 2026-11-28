import { cache } from 'react';

/**
 * Per-request memoization using React `cache()` in server runtimes.
 * Never shares data across separate HTTP requests or tenants.
 * Automatically bypassed when `NODE_ENV === 'test'` so Jest mocks remain exact per call.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function requestCache<T extends (...args: any[]) => any>(fn: T): T {
  if (process.env.NODE_ENV === 'test' || typeof cache !== 'function') {
    return fn;
  }
  return cache(fn);
}
