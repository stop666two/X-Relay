const PREFIX = 'xrelay.';

export const storage = {
  get(key, fallback = null) {
    try {
      if (typeof window === 'undefined' || typeof localStorage === 'undefined') return fallback;
      const value = localStorage.getItem(PREFIX + key);
      return value === null ? fallback : value;
    } catch (_) {
      return fallback;
    }
  },
  set(key, value) {
    try {
      if (typeof window === 'undefined' || typeof localStorage === 'undefined') return false;
      localStorage.setItem(PREFIX + key, String(value));
      return true;
    } catch (_) {
      return false;
    }
  },
  remove(key) {
    try {
      if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
      localStorage.removeItem(PREFIX + key);
    } catch (_) {
      // private mode or storage blocked; ignore
    }
  },
};
