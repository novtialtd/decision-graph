import { DomainError } from '../domain/lifecycle';
import type { Decision } from '../domain/types';
import type { Conflict, Store } from './store';

/**
 * Key-value storage that every installation of the app on a site can reach.
 * In production this is Jira app properties (see adapters/app-properties.ts).
 */
export interface SharedProperties {
  listKeys(): Promise<string[]>;
  /** The stored value, or null if the key does not exist. Jira may return it as a JSON string. */
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  /** Delete a key; deleting a missing key is not an error. */
  remove(key: string): Promise<void>;
}

/** A local store that can be refilled wholesale from the shared copy. */
export interface DecisionCache {
  replaceAllDecisions(ds: Decision[]): Promise<void>;
}

export const DECISION_PREFIX = 'dg-decision-';
export const DECISIONS_REV_KEY = 'dg-decisions-rev';
/** Local settings: which shared revision the local cache holds, and whether local rows were uploaded. */
export const LOCAL_REV_SETTING = 'shared_decisions_rev';
export const UPLOADED_SETTING = 'shared_decisions_uploaded';

/** Jira app property values are limited to 32 KB. */
const MAX_BYTES = 32_000;

const keyFor = (id: string) => `${DECISION_PREFIX}${id}`;

/** Trial-run hits per decision, so the Confluence macro can show what a trial would have flagged. */
export const TRIAL_PREFIX = 'dg-trial-';
const MAX_TRIAL_HITS = 40;
const trialKey = (decisionId: string) => `${TRIAL_PREFIX}${decisionId}`;

function trialSummary(c: Conflict): Conflict {
  const { requestNote: _r, resolutionNote: _n, ...rest } = c;
  return { ...rest, message: c.message.slice(0, 300), evidence: c.evidence.slice(0, 3).map((e) => e.slice(0, 200)), path: c.path?.slice(0, 4) };
}

function asConflicts(v: unknown): Conflict[] {
  const o = typeof v === 'string' ? safeParse(v) : v;
  const hits = o && typeof o === 'object' ? (o as { hits?: unknown }).hits : undefined;
  return Array.isArray(hits) ? (hits as Conflict[]).filter((c) => c && typeof c.id === 'string') : [];
}

export function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function asDecision(v: unknown): Decision | null {
  if (v === null || v === undefined) return null;
  const o = typeof v === 'string' ? safeParse(v) : v;
  return o && typeof o === 'object' && typeof (o as Decision).id === 'string' ? (o as Decision) : null;
}

async function mapLimit<T, R>(items: T[], limit: number, f: (t: T) => Promise<R>): Promise<R[]> {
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

/**
 * Jira and Confluence installations of a Forge app each get their own SQL database, so a decision
 * recorded from a Confluence page would never reach the Jira checks. Decisions therefore live in
 * shared properties (one per decision), and each installation's SQL table is only a cache.
 *
 * Every write stores the decision and then a new revision token. Reads fetch the token first and
 * reload the cache when it differs, so a cache is never silently stale: a change that lands after
 * the token was read also writes a newer token, which the next read sees.
 *
 * Trial-run conflicts are recorded where checks run (Jira) and also published per decision, so the
 * Confluence macro can show what a trial would have flagged.
 *
 * Single-decision reads and version checks go to the shared copy directly. The version check and
 * the write are two calls, so two owners changing the same decision at the same instant could both
 * succeed; decision changes are rare, owner-only actions, so this is accepted.
 */
export function withSharedDecisions<S extends Store & DecisionCache>(local: S, shared: SharedProperties, newToken: () => string): S {
  const bumpRevision = () => shared.put(DECISIONS_REV_KEY, { rev: newToken() });
  const readRevision = async () => {
    const v = await shared.get(DECISIONS_REV_KEY);
    const o = typeof v === 'string' ? safeParse(v) : v;
    return o && typeof o === 'object' && typeof (o as { rev?: unknown }).rev === 'string' ? (o as { rev: string }).rev : '';
  };

  const write = async (d: Decision) => {
    if (JSON.stringify(d).length > MAX_BYTES) throw new DomainError('This decision is too large to save. Shorten its rules or rationale.', 'INVALID');
    await shared.put(keyFor(d.id), d);
    await bumpRevision();
  };

  /** First run of this installation: publish decisions it stored before sharing existed. */
  const uploadLocal = async () => {
    if (await local.getSetting(UPLOADED_SETTING)) return;
    let uploaded = 0;
    for (const d of await local.listDecisions()) {
      if (asDecision(await shared.get(keyFor(d.id)))) continue;
      await shared.put(keyFor(d.id), d);
      uploaded += 1;
    }
    if (uploaded) await bumpRevision();
    await local.setSetting(UPLOADED_SETTING, new Date().toISOString());
  };

  const refresh = async () => {
    await uploadLocal();
    const rev = await readRevision();
    if (rev && rev === (await local.getSetting(LOCAL_REV_SETTING))) return;
    const keys = (await shared.listKeys()).filter((k) => k.startsWith(DECISION_PREFIX));
    const all = (await mapLimit(keys, 8, async (k) => asDecision(await shared.get(k)))).filter((d): d is Decision => d !== null);
    await local.replaceAllDecisions(all);
    await local.setSetting(LOCAL_REV_SETTING, rev);
  };

  /** Best effort: a failed publish must never fail the check that recorded the hit. */
  const publishTrialHit = async (c: Conflict) => {
    try {
      const cur = asConflicts(await shared.get(trialKey(c.decisionId)));
      const hits = [trialSummary(c), ...cur.filter((x) => x.id !== c.id)].slice(0, MAX_TRIAL_HITS);
      await shared.put(trialKey(c.decisionId), { hits });
    } catch (e) {
      console.warn(`Could not publish trial hit for ${c.decisionId}: ${(e as Error).message}`);
    }
  };

  const overrides: Partial<Store> = {
    async listDecisions(filter) {
      await refresh();
      return local.listDecisions(filter);
    },
    async getDecision(id) {
      return asDecision(await shared.get(keyFor(id)));
    },
    async insertDecision(d) {
      if (asDecision(await shared.get(keyFor(d.id)))) throw new DomainError('Decision already exists.', 'CONFLICT');
      await write(d);
    },
    async insertConflict(c) {
      await local.insertConflict(c);
      if (c.status === 'shadow') await publishTrialHit(c);
    },
    async listConflicts(f) {
      const localHits = await local.listConflicts(f);
      // Trial hits are recorded by the Jira installation; other installations read the shared copy.
      if (f.status !== 'shadow' || f.ownerDecisionIds?.length !== 1) return localHits;
      const sharedHits = asConflicts(await shared.get(trialKey(f.ownerDecisionIds[0])));
      const seen = new Set(localHits.map((c) => c.id));
      return [...localHits, ...sharedHits.filter((c) => !seen.has(c.id))]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, f.limit);
    },
    async updateDecision(d, expectedVersion) {
      const cur = asDecision(await shared.get(keyFor(d.id)));
      if (!cur) throw new DomainError('Decision not found.', 'NOT_FOUND');
      if (cur.version !== expectedVersion) throw new DomainError('Decision was changed by someone else. Reload and try again.', 'CONFLICT');
      await write(d);
    },
  };

  return new Proxy(local, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in overrides) return overrides[prop as keyof Store];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
