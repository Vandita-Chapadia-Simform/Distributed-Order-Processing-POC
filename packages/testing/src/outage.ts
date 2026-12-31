import type { Pool } from '@dop/db';

/** A pool whose database can be taken away and brought back: while `down`, every query and connection is refused. */
export function outage(pool: Pool): { pool: Pool; down: boolean } {
  const state = {
    down: false,
    pool: new Proxy(pool, {
      get(target, prop) {
        if (state.down && (prop === 'query' || prop === 'connect')) return () => Promise.reject(new Error('connect ECONNREFUSED (outage)'));
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }),
  };
  return state;
}
