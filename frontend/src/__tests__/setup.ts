/**
 * Vitest setup.
 *
 * Node >= 22 defines an experimental global `localStorage` that stays
 * `undefined` unless the process is started with `--localstorage-file`.
 * Vitest's jsdom environment does not override it, so `localStorage` is
 * missing in tests and store constructors throw on `localStorage.getItem`.
 *
 * Provide a minimal in-memory Storage so stores behave like in the browser.
 */
class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

for (const name of ['localStorage', 'sessionStorage'] as const) {
  Object.defineProperty(globalThis, name, {
    value: new MemoryStorage(),
    configurable: true,
    writable: true,
  });
}
