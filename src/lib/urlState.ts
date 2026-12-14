import { useCallback, useState } from 'react';

/** Set (or remove) one query parameter on the current address without adding a history entry. */
export function writeUrlParam(key: string, value: string | null | undefined) {
  if (typeof window === 'undefined') return;
  try {
    const u = new URL(window.location.href);
    if (value) u.searchParams.set(key, value);
    else u.searchParams.delete(key);
    const next = `${u.pathname}${u.search}${u.hash}`;
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  } catch { /* address could not be updated: the page still works */ }
}

export function readUrlParam(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try { return new URLSearchParams(window.location.search).get(key); } catch { return null; }
}

/**
 * useState that is also kept in the page address (?key=value), so a refresh — or a shared link —
 * opens the same tab. Only values in `allowed` are accepted from the address, when given.
 */
export function useUrlState<T extends string>(key: string, initial: T, allowed?: readonly T[]) {
  const [value, setValue] = useState<T>(() => {
    const q = readUrlParam(key);
    return q && (!allowed || (allowed as readonly string[]).includes(q)) ? (q as T) : initial;
  });
  const set = useCallback((next: T | ((cur: T) => T)) => {
    setValue((cur) => {
      const v = typeof next === 'function' ? (next as (c: T) => T)(cur) : next;
      writeUrlParam(key, v);
      return v;
    });
  }, [key]);
  return [value, set] as const;
}
