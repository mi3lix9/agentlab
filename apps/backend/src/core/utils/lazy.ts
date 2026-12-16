// A handle that reads what a module registered at start only when it is used, so a module's spy or reload is seen at once.
export function lazy<T extends object>(get: () => T): T {
  return new Proxy({} as T, {
    get: (_, name) => {
      const target = get();
      const value = Reflect.get(target, name) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    set: (_, name, value) => Reflect.set(get(), name, value),
    has: (_, name) => Reflect.has(get(), name),
    deleteProperty: (_, name) => Reflect.deleteProperty(get(), name),
  });
}

// What a process registers at start; `use` throws until it has.
export function registry<T>(notStarted: string): { register: (value: T) => void; use: () => T } {
  let registered: T | undefined;
  return {
    register: (value) => {
      registered = value;
    },
    use: () => {
      if (!registered) throw new Error(notStarted);
      return registered;
    },
  };
}
