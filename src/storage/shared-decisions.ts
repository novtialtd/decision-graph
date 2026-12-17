import { DomainError } from '../domain/lifecycle';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../domain/receipt';
import type { PathOverride } from '../domain/graph';
import type { Decision, DecisionException } from '../domain/types';
import { byteLength, mapLimit, readShared, SharedMap, type SharedProperties } from './shared-map';
import type { Conflict, Store } from './store';

export { safeParse, type SharedProperties } from './shared-map';

/** A local store whose decisions can be filled from the shared copy. */
export interface DecisionCache {
  replaceAllDecisions(ds: Decision[]): Promise<void>;
  upsertDecision(d: Decision): Promise<void>;
}

/*
 * Property budget (Jira allows 100 per app): 40 decision buckets, 10 exception, 9 override and
 * 6 trial buckets, 4 single keys, and at most 25 waiting agent checks (services/agent-outbox.ts).
 * The six legacy override properties fit within the remaining space during migration.
 */
export const DECISION_BUCKETS = 'dg-d-';
export const DECISIONS_REV_KEY = 'dg-decisions-rev';
export const SETTINGS_KEY = 'dg-settings';
/** One property per decision, and one per trial: the layout before buckets. Moved on first read. */
export const LEGACY_DECISION_PREFIX = 'dg-decision-';
export const LEGACY_TRIAL_PREFIX = 'dg-trial-';
/** Local setting: which shared revision the local copy holds. */
export const LOCAL_REV_SETTING = 'shared_rev_v4';
const PREVIOUS_OVERRIDE_REV_SETTING = 'shared_rev_v3';
const PREVIOUS_LOCAL_REV_SETTING = 'shared_rev_v2';
const SETTINGS_SHARED_SETTING = 'shared_settings_uploaded';
const PENDING_EXCEPTIONS_SETTING = 'shared_exceptions_pending';

/** Site-wide settings, the same in every installation. */
export const SHARED_SETTINGS = ['teamworkGraph.enabled', 'approvals.independent', 'graph.strongIssueLinks'];

const MAX_DECISION_BYTES = 20_000;

const isDecision = (d: unknown): d is Decision => !!d && typeof d === 'object' && typeof (d as Decision).id === 'string';
const overrideId = (o: PathOverride) => `${o.decisionId}|${o.issueKey}`;
/** SQL setting keys are limited to 64 characters, including for externally supplied ids. */
const exceptionPublicationKey = (id: string) => `shared_exc_${createHash('sha256').update(id).digest('hex').slice(0, 48)}`;

/** Higher version wins; a tie (two writers at once) is settled the same way everywhere. */
export function newerDecision(a: Decision, b: Decision): boolean {
  if (a.version !== b.version) return a.version > b.version;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  return JSON.stringify(a) > JSON.stringify(b);
}

function newerOverride(a: PathOverride, b: PathOverride): boolean {
  if ((a.state === 'reported') !== (b.state === 'reported')) return a.state !== 'reported';
  return a.at !== b.at ? a.at > b.at : JSON.stringify(a) > JSON.stringify(b);
}

function trialSummary(c: Conflict): Conflict {
  const { requestNote: _r, resolutionNote: _n, covers: _c, raisedBy: _b, ...rest } = c;
  return { ...rest, message: c.message.slice(0, 300), evidence: c.evidence.slice(0, 3).map((e) => e.slice(0, 200)), path: c.path?.slice(0, 4) };
}

/**
 * Jira and Confluence installations of a Forge app each get their own SQL database. Decisions,
 * exceptions, link confirmations and settings must be the same in both, or an agent in Confluence
 * would judge work differently from the Jira validator. They are therefore kept in shared
 * properties, and each installation's SQL holds a copy.
 *
 * Every write updates the shared copy, the writer's own copy and then a revision token. A reader
 * whose token differs merges both copies: newer records win, and records the shared copy lacks
 * (another writer overwrote the bucket) are written back. Nothing is ever deleted, so merging in
 * any order gives the same result.
 *
 * If Jira cannot be reached, reads use the local copy, so enforcement keeps working.
 *
 * Two owners changing the same decision at the same instant could both succeed; decision changes
 * are rare, owner-only actions, so this is accepted, and every installation settles on the same one.
 */
export function withSharedDecisions<S extends Store & DecisionCache>(local: S, shared: SharedProperties, newToken: () => string): S {
  const decisions = new SharedMap<Decision>(shared, { prefix: DECISION_BUCKETS, buckets: 40, idOf: (d) => d.id, newer: newerDecision, whenFull: 'error' });
  // An exception still in force is never evicted; only expired ones make room.
  const inForce = (e: DecisionException) => !e.expiresAt || Date.parse(e.expiresAt) > Date.now();
  const exceptions = new SharedMap<DecisionException>(shared, { prefix: 'dg-x-', buckets: 10, probes: 10, idOf: (e) => e.id, newer: (a, b) => a.createdAt > b.createdAt, whenFull: 'drop_oldest', keep: inForce });
  // Reports use different properties: a stale report writer cannot overwrite a bucket that
  // contains an owner's confirmation or exclusion, even before installations next merge.
  // An owner's confirmation or exclusion changes verdicts, so it is never evicted: a full store
  // refuses new ones instead, and every installation keeps judging work the same way.
  const ownerOverrides = new SharedMap<PathOverride>(shared, { prefix: 'dg-oo-', buckets: 6, idOf: overrideId, newer: newerOverride, whenFull: 'drop_oldest', keep: () => true });
  const reportedOverrides = new SharedMap<PathOverride>(shared, { prefix: 'dg-or-', buckets: 3, idOf: overrideId, newer: newerOverride, whenFull: 'drop_oldest' });
  const legacyOverrides = new SharedMap<PathOverride>(shared, { prefix: 'dg-o-', buckets: 6, idOf: overrideId, newer: newerOverride, whenFull: 'drop_oldest' });
  const trials = new SharedMap<Conflict>(shared, { prefix: 'dg-t-', buckets: 6, idOf: (c) => c.id, newer: (a, b) => a.createdAt > b.createdAt, whenFull: 'drop_oldest' });

  const putSharedOverride = (o: PathOverride) => (o.state === 'reported' ? reportedOverrides : ownerOverrides).put(o);
  /** During sync, a full store must not stop decisions and exceptions from syncing. */
  const trySharedOverride = async (o: PathOverride): Promise<boolean> => {
    try {
      await putSharedOverride(o);
      return true;
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'INVALID')) throw e;
      console.warn(`A link decision could not be shared: ${e.message}`);
      return false;
    }
  };
  const readSharedOverrides = async (keys: string[]): Promise<Map<string, PathOverride>> => {
    const merged = new Map<string, PathOverride>();
    for (const records of await Promise.all([ownerOverrides.readAll(keys), reportedOverrides.readAll(keys)])) {
      for (const [id, o] of records) {
        const cur = merged.get(id);
        if (!cur || newerOverride(o, cur)) merged.set(id, o);
      }
    }
    return merged;
  };

  const bumpRevision = () => shared.put(DECISIONS_REV_KEY, { rev: newToken() });
  const readRevision = async () => {
    const o = await readShared(shared, DECISIONS_REV_KEY);
    return o && typeof o === 'object' && typeof (o as { rev?: unknown }).rev === 'string' ? (o as { rev: string }).rev : '';
  };

  const write = async (d: Decision) => {
    if (byteLength(d) > MAX_DECISION_BYTES) throw new DomainError('This decision is too large to save. Shorten its rules or rationale.', 'INVALID');
    await decisions.put(d);
    await local.upsertDecision(d);
    await bumpRevision();
  };

  /** Share a record that is already saved locally. A failure is retried by the next refresh. */
  const publish = async (what: string, put: () => Promise<void>) => {
    try {
      await put();
      await bumpRevision();
    } catch (e) {
      console.warn(`Could not share ${what} yet: ${(e as Error).message}`);
      await local.setSetting(LOCAL_REV_SETTING, '');
    }
  };

  const readSettings = async (): Promise<Record<string, string>> => {
    const v = await readShared(shared, SETTINGS_KEY);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
  };

  /** First run: publish settings an installation stored before they were shared. */
  const uploadSettings = async () => {
    if (await local.getSetting(SETTINGS_SHARED_SETTING)) return;
    const cur = await readSettings();
    const mine: Record<string, string> = {};
    for (const k of SHARED_SETTINGS) {
      const v = await local.getSetting(k);
      if (v !== null && cur[k] === undefined) mine[k] = v;
    }
    if (Object.keys(mine).length) await shared.put(SETTINGS_KEY, { ...cur, ...mine });
    await local.setSetting(SETTINGS_SHARED_SETTING, 'yes');
  };

  const sync = async (rev: string) => {
    await uploadSettings();
    const keys = await shared.listKeys();

    // Layout before buckets: copy every record locally first, so nothing is lost if this stops half way.
    const legacyKeys = keys.filter((k) => k.startsWith(LEGACY_DECISION_PREFIX));
    const legacyTrials = keys.filter((k) => k.startsWith(LEGACY_TRIAL_PREFIX));
    const legacy = (await mapLimit(legacyKeys, 8, (k) => readShared(shared, k))).filter(isDecision);
    for (const d of legacy) {
      const mine = await local.getDecision(d.id);
      if (!mine || newerDecision(d, mine)) await local.upsertDecision(d);
    }
    // Trial hits are kept by Jira's own database; freeing these keys makes room for buckets.
    await mapLimit(legacyTrials, 8, (k) => shared.remove(k));
    // A nearly full old layout leaves no room to create buckets. Free just enough; this installation
    // has every record and puts it back below, or on its next read if this stops half way.
    const room = 100 - (keys.length - legacyTrials.length);
    if (legacyKeys.length) await mapLimit(legacyKeys.slice(0, Math.max(0, 75 - room)), 8, (k) => shared.remove(k));

    let pushed = 0;
    const merged = await decisions.readAll(keys);
    for (const d of await local.listDecisions()) {
      const s = merged.get(d.id);
      if (s && !newerDecision(d, s)) continue;
      await decisions.put(d);
      merged.set(d.id, d);
      pushed += 1;
    }
    await local.replaceAllDecisions([...merged.values()]);
    await mapLimit(legacyKeys, 8, (k) => shared.remove(k));

    const sharedExc = await exceptions.readAll(keys);
    const localExc = new Map((await local.listExceptions({})).map((e) => [e.id, e]));
    let pendingExceptions = false;
    const confirmExceptions: string[] = [];
    const publicationStates = new Map(await mapLimit([...sharedExc.keys()], 8, async (id) => [id, await local.getSetting(exceptionPublicationKey(id))] as const));
    // If this sync stops midway, a later read must retry even if the shared revision is unchanged.
    await local.setSetting(PENDING_EXCEPTIONS_SETTING, 'yes');
    for (const [id, e] of sharedExc) {
      const cached = localExc.get(id);
      if (cached) {
        const same = canonicalJson(cached) === canonicalJson(e);
        if (same) {
          if (publicationStates.get(id) !== 'confirmed') confirmExceptions.push(id);
        } else {
          await local.setSetting(exceptionPublicationKey(id), 'pending');
        }
        pendingExceptions ||= !same;
        continue;
      }
      // Another request may be syncing too; the row is the same either way.
      await local.insertException(e).catch(async (err: unknown) => {
        if (!(await local.listExceptions({ issueKey: e.issueKey })).some((x) => x.id === id)) throw err;
      });
      confirmExceptions.push(id);
    }
    // Repair every active approval, including older records lost by a previous layout or writer.
    // Expired records remain in the local audit history and need no shared enforcement copy.
    const active = [...localExc.values()].filter(inForce).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const e of active) {
      if (sharedExc.has(e.id)) continue;
      // A legacy local-only grant must not permit work while another installation blocks it.
      // Preserve the raw row, but make this state durable before attempting to publish it.
      await local.setSetting(exceptionPublicationKey(e.id), 'pending');
      try {
        await exceptions.put(e);
        confirmExceptions.push(e.id);
      } catch (e) {
        pendingExceptions = true;
        console.warn(`An exception is pending shared publication: ${(e as Error).message}`);
      }
    }
    if (confirmExceptions.length) {
      // An earlier put may have committed before its revision update failed. Invalidate readers
      // before enabling any newly confirmed local copy, including those discovered on a retry.
      await bumpRevision();
      await mapLimit(confirmExceptions, 8, (id) => local.setSetting(exceptionPublicationKey(id), 'confirmed'));
    }
    await local.setSetting(PENDING_EXCEPTIONS_SETTING, pendingExceptions ? 'yes' : 'no');

    const sharedOv = await readSharedOverrides(keys);
    // The previous layout mixed reports and owner judgements. Move its records before
    // removing those properties. Owner judgements retain their previous six-bucket capacity.
    const legacyOv = await legacyOverrides.readAll(keys);
    let movedAll = true;
    for (const [id, o] of legacyOv) {
      if (!(await trySharedOverride(o))) {
        movedAll = false;
        continue;
      }
      const cur = sharedOv.get(id);
      if (!cur || newerOverride(o, cur)) sharedOv.set(id, o);
      pushed += 1;
    }
    // Remove the old layout only once every record in it has a new home.
    if (movedAll) await mapLimit(keys.filter((k) => k.startsWith('dg-o-')), 8, (k) => shared.remove(k));
    const localOv = new Map((await local.listOverrides({})).map((o) => [overrideId(o), o]));
    for (const [id, o] of sharedOv) {
      const mine = localOv.get(id);
      if (!mine || newerOverride(o, mine)) await local.putOverride(o);
    }
    for (const [id, o] of localOv) {
      const s = sharedOv.get(id);
      if (s && !newerOverride(o, s)) continue;
      if (await trySharedOverride(o)) pushed += 1;
    }

    if (pushed) await bumpRevision();
    // Keep the revision read before the copy: a change that landed meanwhile has a newer one.
    await local.setSetting(LOCAL_REV_SETTING, rev);
  };

  let inFlight: Promise<void> | null = null;
  const refresh = (): Promise<void> => {
    inFlight ??= (async () => {
      const mine = await local.getSetting(LOCAL_REV_SETTING);
      try {
        // 'none' marks a completed first sync of a site that has no decisions yet.
        const rev = (await readRevision()) || 'none';
        if (mine !== rev || await local.getSetting(PENDING_EXCEPTIONS_SETTING) === 'yes') await sync(rev);
      } catch (e) {
        if (mine === null && await local.getSetting(PREVIOUS_OVERRIDE_REV_SETTING) === null && await local.getSetting(PREVIOUS_LOCAL_REV_SETTING) === null) throw e; // never synced: the local copy cannot be trusted
        console.warn(`Using this installation's copy of the decisions: ${(e as Error).message}`);
      }
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const getDecision = async (id: string): Promise<Decision | null> => {
    await refresh();
    const [mine, theirs] = await Promise.all([local.getDecision(id), decisions.get(id)]);
    if (mine && theirs) return newerDecision(theirs, mine) ? theirs : mine;
    return theirs ?? mine;
  };

  const replaced: Partial<Store> = {
    async listDecisions(filter) {
      await refresh();
      return local.listDecisions(filter);
    },
    getDecision,
    async insertDecision(d) {
      if (await getDecision(d.id)) throw new DomainError('Decision already exists.', 'CONFLICT');
      await write(d);
    },
    async updateDecision(d, expectedVersion) {
      const cur = await getDecision(d.id);
      if (!cur) throw new DomainError('Decision not found.', 'NOT_FOUND');
      if (cur.version !== expectedVersion) throw new DomainError('Decision was changed by someone else. Reload and try again.', 'CONFLICT');
      await write(d);
    },
    async listExceptions(f) {
      await refresh();
      const cached = await local.listExceptions(f);
      const confirmed = await mapLimit(cached, 8, async (e) => await local.getSetting(exceptionPublicationKey(e.id)) === 'confirmed');
      return cached.filter((_e, index) => confirmed[index]);
    },
    async insertException(e) {
      const existing = await exceptions.get(e.id);
      if (existing && canonicalJson(existing) !== canonicalJson(e)) throw new DomainError('An exception with this id already exists.', 'CONFLICT');
      // A grant succeeds only after its enforcement copy is shared. Capacity and network
      // failures propagate to the pending approval workflow without creating a local exception.
      await exceptions.put(e);
      await bumpRevision();
      try {
        await local.insertException(e);
      } catch (err) {
        // A retry after a committed write or a partial cache failure uses the same exception id.
        const saved = (await local.listExceptions({ issueKey: e.issueKey })).find((x) => x.id === e.id);
        if (!saved || canonicalJson(saved) !== canonicalJson(e)) throw err;
      }
      await local.setSetting(exceptionPublicationKey(e.id), 'confirmed');
    },
    async listOverrides(f) {
      await refresh();
      return local.listOverrides(f);
    },
    async putOverride(o) {
      if (o.state !== 'reported') {
        // Share an owner's judgement first: if it cannot be shared, the owner sees why, and no
        // installation applies a link decision that the others do not know about.
        await ownerOverrides.put(o);
        await bumpRevision();
        await local.putOverride(o);
        return;
      }
      await local.putOverride(o);
      const saved = (await local.listOverrides({ decisionId: o.decisionId, issueKey: o.issueKey }))[0];
      if (saved) await publish('a link decision', () => putSharedOverride(saved));
    },
    async insertConflict(c) {
      await local.insertConflict(c);
      if (c.status !== 'shadow') return;
      try {
        await trials.put(trialSummary(c));
      } catch (e) {
        // Best effort: a failed publish must never fail the check that recorded the hit.
        console.warn(`Could not publish trial hit for ${c.decisionId}: ${(e as Error).message}`);
      }
    },
    async listConflicts(f) {
      const localHits = await local.listConflicts(f);
      // Trial hits are recorded by the Jira installation; other installations read the shared copy.
      if (f.status !== 'shadow' || f.ownerDecisionIds?.length !== 1) return localHits;
      const [decisionId] = f.ownerDecisionIds;
      const seen = new Set(localHits.map((c) => c.id));
      const theirs = [...(await trials.readAll()).values()].filter((c) => c.decisionId === decisionId && !seen.has(c.id));
      return [...localHits, ...theirs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, f.limit);
    },
    async getSetting(key) {
      if (!SHARED_SETTINGS.includes(key)) return local.getSetting(key);
      try {
        const v = (await readSettings())[key];
        if (v !== undefined) return v;
      } catch (e) {
        console.warn(`Using this installation's copy of ${key}: ${(e as Error).message}`);
      }
      return local.getSetting(key);
    },
    async setSetting(key, value) {
      if (SHARED_SETTINGS.includes(key)) await shared.put(SETTINGS_KEY, { ...(await readSettings()), [key]: value });
      await local.setSetting(key, value);
    },
  };

  return new Proxy(local, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in replaced) return replaced[prop as keyof Store];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
