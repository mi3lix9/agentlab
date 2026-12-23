// Answers that are slow to make, kept per key: one younger than `freshMs` is used as it is, one younger than `keepMs`
// answers at once while a new one is read behind it, and an older or forgotten one is waited for. When the one read behind
// says something else (or failed), `changed` is told, so what shows the older one asks again.
export interface KeptOptions<T> {
  readonly freshMs: number;
  readonly keepMs: number;
  readonly changed?: (key: string) => void;
  readonly same?: (before: T, now: T) => boolean; // default: nothing in it differs
}

interface Held<T> {
  readonly asked: number; // when it was asked for
  readonly value: T;
}

interface Reading<T> {
  readonly answer: Promise<T>;
}

export class KeptAnswers<T> {
  private readonly held = new Map<string, Held<T>>();
  private readonly reading = new Map<string, Reading<T>>();
  private readonly options: KeptOptions<T>;

  constructor(options: KeptOptions<T>) {
    this.options = options;
  }

  // the last answer, however old
  last(key: string): T | undefined {
    return this.held.get(key)?.value;
  }

  get(key: string, read: () => Promise<T>): Promise<T> {
    const held = this.held.get(key);
    const age = held ? performance.now() - held.asked : Infinity;
    if (held && age < this.options.freshMs) return Promise.resolve(held.value);
    const next = this.read(key, read);
    if (!held || age >= this.options.keepMs) return next;
    next.catch(() => undefined); // `read` dropped the kept one: the next ask fails with why
    return Promise.resolve(held.value);
  }

  // Drops a key's answer, and the one being read: it may be from before the change that made it old.
  forget(key: string): void {
    this.held.delete(key);
    this.reading.delete(key);
  }

  private read(key: string, read: () => Promise<T>): Promise<T> {
    const running = this.reading.get(key);
    if (running) return running.answer;
    const asked = performance.now();
    const before = this.held.get(key);
    const same = this.options.same ?? ((a: T, b: T) => Bun.deepEquals(a, b));
    const settle = (value?: Held<T>): void => {
      if (this.reading.get(key) !== mine) return;
      this.reading.delete(key);
      if (value) this.held.set(key, value);
      else this.held.delete(key);
      if (before && !(value && same(before.value, value.value))) this.options.changed?.(key);
    };
    const mine: Reading<T> = {
      answer: read().then(
        (value) => {
          settle({ asked, value });
          return value;
        },
        (error: unknown) => {
          settle();
          throw error;
        },
      ),
    };
    this.reading.set(key, mine);
    return mine.answer;
  }
}
