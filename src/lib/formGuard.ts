import { useCallback, useEffect, useRef } from 'react';

/**
 * Protects what someone typed in a popup form.
 * - Watches typing inside the popup (inputs, text areas, selects).
 * - `guard(close)` runs `close` straight away when nothing was typed, and asks first when something was.
 * Popups never close from a click outside them; only ✕, Escape or their own buttons close them.
 */
export function useFormGuard<T extends HTMLElement = HTMLElement>(open: boolean) {
  const ref = useRef<T | null>(null);
  const dirty = useRef(false);

  useEffect(() => {
    if (!open) return;
    dirty.current = false;
    const el = ref.current;
    if (!el) return;
    const mark = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      const tag = t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) dirty.current = true;
    };
    el.addEventListener('input', mark, true);
    el.addEventListener('change', mark, true);
    return () => {
      el.removeEventListener('input', mark, true);
      el.removeEventListener('change', mark, true);
    };
  }, [open]);

  const guard = useCallback((close: () => void) => {
    if (!dirty.current || window.confirm('Discard your changes? What you typed in this form will be lost.')) {
      dirty.current = false;
      close();
    }
  }, []);

  return { ref, guard };
}
