import { useCallback, useSyncExternalStore } from 'react';

/**
 * Admin pages keep the last data they loaded in this browser (localStorage), so opening or
 * refreshing an admin page never queries a database. New data is fetched only when the
 * admin clicks Reload on that page. Logout removes everything saved here (clearAdminCache).
 *
 * Use only in client components.
 */

const PREFIX = 'gummadii-admin:';

// `raw` is the localStorage text the value was parsed from (or what storage still held when a
// write failed). It lets read() return the same object until storage changes, which
// useSyncExternalStore needs, and keeps a fresh value usable when storage is full or blocked.
type Entry = { raw: string | null; value: unknown };
const memory = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();

function storageGet(key: string): string | null {
    try {
        return window.localStorage.getItem(PREFIX + key);
    } catch {
        return null; // storage blocked (e.g. strict privacy settings)
    }
}

function read<T>(key: string): T | null {
    const raw = storageGet(key);
    const entry = memory.get(key);
    if (entry && entry.raw === raw) return entry.value as T;

    let value: T | null = null;
    if (raw !== null) {
        try {
            value = JSON.parse(raw) as T;
        } catch {
            value = null; // unreadable leftover: treat as nothing saved
        }
    }
    memory.set(key, { raw, value });
    return value;
}

function write<T>(key: string, value: T) {
    const raw = JSON.stringify(value);
    let stored: string | null = raw;
    try {
        window.localStorage.setItem(PREFIX + key, raw);
    } catch {
        stored = storageGet(key); // not saved: keep the new value in memory for this tab
    }
    memory.set(key, { raw: stored, value });
    listeners.get(key)?.forEach((notify) => notify());
}

/**
 * Returns [saved value, save].
 * The value is `undefined` while the page is still hydrating (not read yet) and `null` when
 * nothing is saved on this device.
 */
export function useAdminCache<T>(key: string): [T | null | undefined, (value: T) => void] {
    const subscribe = useCallback(
        (notify: () => void) => {
            let set = listeners.get(key);
            if (!set) {
                set = new Set();
                listeners.set(key, set);
            }
            set.add(notify);
            // Another admin tab saved or logged out.
            const onStorage = (event: StorageEvent) => {
                if (event.key === null || event.key === PREFIX + key) notify();
            };
            window.addEventListener('storage', onStorage);
            return () => {
                set.delete(notify);
                window.removeEventListener('storage', onStorage);
            };
        },
        [key],
    );

    const value = useSyncExternalStore(
        subscribe,
        () => read<T>(key),
        () => undefined,
    );
    const save = useCallback((next: T) => write(key, next), [key]);
    return [value, save];
}

/** Removes every admin page's saved data from this browser. Call on logout. */
export function clearAdminCache() {
    try {
        for (const storageKey of Object.keys(window.localStorage)) {
            if (storageKey.startsWith(PREFIX)) window.localStorage.removeItem(storageKey);
        }
    } catch {
        // storage blocked: nothing was saved there
    }
    memory.clear();
}
