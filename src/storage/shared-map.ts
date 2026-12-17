import { DomainError } from '../domain/lifecycle';

/**
 * Key-value storage that every installation of the app on a site can reach.
 * In production this is Jira app properties (see adapters/app-properties.ts).
 *
 * Limits measured on a live site (30 Nov 2026): 100 properties per app, 32,768 bytes per value,
 * and values come back as JSON text.
 */
export interface SharedProperties {
  listKeys(): Promise<string[]>;
  /** The stored value, or null if the key does not exist. Jira returns it as a JSON string. */
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  /** Delete a key; deleting a missing key is not an error. */
  remove(key: string): Promise<void>;
}

export const MAX_VALUE_BYTES = 32_000;

export const byteLength = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');

export function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** Read a property, decoding the JSON text Jira returns. */
export async function readShared(shared: SharedProperties, key: string): Promise<unknown> {
  const v = await shared.get(key);
  return typeof v === 'string' ? safeParse(v) : v;
}

export async function mapLimit<T, R>(items: T[], limit: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const PROBES = 4;
const pause = (attempt: number) => new Promise((r) => setTimeout(r, 40 * attempt + Math.random() * 60));

export interface SharedMapOptions<T> {
  prefix: string;
  buckets: number;
  /** Number of neighbouring buckets to search; defaults to four. */
  probes?: number;
  idOf(item: T): string;
  /** Deterministic: true when `a` should replace `b`. */
  newer(a: T, b: T): boolean;
  /** What to do when a bucket and its neighbours are full. */
  whenFull: 'error' | 'drop_oldest';
  /** Records that must never be evicted (for example exceptions still in force). */
  keep?: (item: T) => boolean;
}

/**
 * A map of records packed into a fixed number of properties, so the number of records is not
 * limited by the number of properties. There is no compare-and-set, so two writers can overwrite
 * each other's bucket; callers keep their own records and `put` them again when they are missing
 * (see storage/shared-decisions.ts). Records are never removed, so merging is always safe.
 */
export class SharedMap<T> {
  constructor(
    private readonly shared: SharedProperties,
    private readonly o: SharedMapOptions<T>,
  ) {}

  private key(i: number): string {
    return `${this.o.prefix}${String(i % this.o.buckets).padStart(2, '0')}`;
  }

  private probeKeys(id: string): string[] {
    const h = hash(id) % this.o.buckets;
    return [...new Set(Array.from({ length: Math.min(this.o.probes ?? PROBES, this.o.buckets) }, (_, i) => this.key(h + i)))];
  }

  private async bucket(key: string): Promise<T[]> {
    const v = await readShared(this.shared, key);
    const items = v && typeof v === 'object' ? (v as { v?: unknown }).v : undefined;
    return Array.isArray(items) ? (items as T[]).filter((x) => x && typeof this.o.idOf(x) === 'string') : [];
  }

  private merge(lists: T[][]): Map<string, T> {
    const out = new Map<string, T>();
    for (const x of lists.flat()) {
      const cur = out.get(this.o.idOf(x));
      if (!cur || this.o.newer(x, cur)) out.set(this.o.idOf(x), x);
    }
    return out;
  }

  /** Every record. Pass the listed keys when they are already known, to skip empty buckets. */
  async readAll(keys?: string[]): Promise<Map<string, T>> {
    const all = keys ?? (await this.shared.listKeys());
    const mine = all.filter((k) => k.startsWith(this.o.prefix));
    return this.merge(await mapLimit(mine, 8, (k) => this.bucket(k)));
  }

  async get(id: string): Promise<T | null> {
    return this.merge(await Promise.all(this.probeKeys(id).map((k) => this.bucket(k)))).get(id) ?? null;
  }

  async put(item: T): Promise<void> {
    const id = this.o.idOf(item);
    const keys = this.probeKeys(id);
    for (let attempt = 1; ; attempt++) {
      let written: string | null = null;
      const buckets = new Map<string, Map<string, T>>();
      const snapshots = await mapLimit(keys, 8, async (key) => ({ key, records: this.merge([await this.bucket(key)]) }));
      for (const { key: k, records: cur } of snapshots) {
        const existing = cur.get(id);
        if (existing && !this.o.newer(item, existing)) return; // already there, or superseded
        buckets.set(k, cur);
      }
      // First a bucket with room: nothing is evicted while any probed bucket has space.
      for (const [k, cur] of buckets) {
        const next = { v: [...new Map(cur).set(id, item).values()] };
        if (byteLength(next) > MAX_VALUE_BYTES) continue;
        await this.shared.put(k, next);
        written = k;
        break;
      }
      // Then, if allowed, make room by dropping the oldest records that are not protected.
      if (!written && this.o.whenFull === 'drop_oldest') {
        for (const [k, cur] of buckets) {
          let next = { v: [...new Map(cur).set(id, item).values()] };
          while (byteLength(next) > MAX_VALUE_BYTES) {
            const evictable = next.v.filter((x) => this.o.idOf(x) !== id && !this.o.keep?.(x));
            if (!evictable.length) break;
            const oldest = evictable.reduce((a, b) => (this.o.newer(a, b) ? b : a));
            next = { v: next.v.filter((x) => x !== oldest) };
          }
          if (byteLength(next) > MAX_VALUE_BYTES) continue;
          await this.shared.put(k, next);
          written = k;
          break;
        }
      }
      if (!written) throw new DomainError('DecisionGraph has no room for this record. Retire or shorten older decisions.', 'INVALID');
      // Another writer may have replaced the bucket between our read and our write.
      const back = (await this.bucket(written)).find((x) => this.o.idOf(x) === id);
      if (back && !this.o.newer(item, back)) return;
      if (attempt >= 5) throw new Error(`Could not store ${id} in ${this.o.prefix} after ${attempt} attempts.`);
      await pause(attempt);
    }
  }
}
