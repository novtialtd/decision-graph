import { createHash } from 'node:crypto';
import { DomainError } from '../domain/lifecycle';
import { str } from '../domain/validate';
import type { CheckResult, Decision, ProposedAction, Violation } from '../domain/types';
import { byteLength, MAX_VALUE_BYTES, readShared, safeParse, type SharedProperties } from '../storage/shared-map';
import type { Conflict } from '../storage/store';
import type { Deps } from './context';
import { conflictAliasKey, evaluate, recordCheck, type CheckOutcome } from './checks';
import { requestException } from './reviews';

/**
 * Agent checks go through Jira.
 *
 * Rovo lists one "Decision Keeper" per installation (Jira and Confluence), and each installation
 * has its own SQL database. The audit trail and the review queue live in Jira's. An agent running in
 * Jira records there directly. One running in Confluence (or an MCP client served by it) evaluates
 * the plan where it runs, answers at once, and leaves the check in a shared outbox (Jira app
 * properties) that Jira imports every few minutes and whenever its pages are opened. Ids are chosen
 * up front, so the conflict id the agent hands to the user is the one the owner sees, and importing
 * the same entry twice is harmless.
 *
 * The Jira validator also uses the outbox when it cannot write a receipt, so a check is not lost.
 */

export const OUTBOX_PREFIX = 'dg-outbox-';
/** Part of the 100-property budget (storage/shared-decisions.ts). */
export const MAX_WAITING = 25;
/** Open conflict ids, published by Jira so other installations can tell a real id from a wrong one. */
export const OPEN_CONFLICTS_KEY = 'dg-open';
const OPEN_HASH_SETTING = 'open_conflicts_hash';

interface CheckEntry {
  kind: 'check';
  action: ProposedAction;
  result: CheckResult;
  graphAt: string | null;
  receiptId: string;
  /** decisionId -> conflict id told to the agent */
  conflictIds: Record<string, string>;
}
interface RequestEntry {
  kind: 'request';
  conflictId: string;
  note: string;
  actorAccountId: string;
}
type Entry = CheckEntry | RequestEntry;

/** Tells the decision owner, through Jira, about work that has an issue. */
export interface OwnerNotifier {
  conflict(c: Conflict, v: Violation): Promise<void>;
  request(c: Conflict, ownerAccountId: string, note: string, requesterAccountId: string): Promise<void>;
}

/** Keys sort in the order entries were written, so a request is never imported before its check. */
function outboxKey(deps: Deps): string {
  return `${OUTBOX_PREFIX}${String(deps.now().getTime()).padStart(15, '0')}-${deps.newId()}`;
}

/** Only what the receipt and the conflict need: the issue's own text never leaves Jira's issue. */
function compact(entry: CheckEntry): CheckEntry {
  const { item, ...action } = entry.action;
  const build = (evidence: number, message: number, shadow: number): CheckEntry => {
    const trim = (v: Violation): Violation => ({
      ...v,
      message: v.message.slice(0, message),
      evidence: v.evidence.slice(0, evidence).map((e) => e.slice(0, 250)),
      ...(v.path ? { path: v.path.slice(0, 6).map((p) => p.slice(0, 200)) } : {}),
    });
    return {
      ...entry,
      action: { ...action, item: { key: item.key, projectKey: item.projectKey, labels: [], components: [], fields: {} } },
      result: { ...entry.result, violations: entry.result.violations.map(trim), waived: entry.result.waived.map(trim), shadow: entry.result.shadow.slice(0, shadow).map(trim) },
    };
  };
  for (const [e, m, s] of [[20, 2000, 20], [5, 500, 5], [1, 150, 0]] as const) {
    const c = build(e, m, s);
    if (byteLength(c) <= MAX_VALUE_BYTES) return c;
  }
  throw new DomainError('This plan conflicts with too many decisions to record. Split it and check each part.', 'INVALID');
}

async function enqueue(deps: Deps, shared: SharedProperties, entry: Entry): Promise<string> {
  const waiting = (await shared.listKeys()).filter((k) => k.startsWith(OUTBOX_PREFIX)).length;
  if (waiting >= MAX_WAITING) {
    throw new DomainError('Too many agent checks are waiting to be recorded. Try again in a few minutes; do not carry out the plan before it has been checked.', 'CONFLICT');
  }
  const key = outboxKey(deps);
  await shared.put(key, entry.kind === 'check' ? compact(entry) : entry);
  return key;
}

export interface AgentCheck {
  result: CheckResult;
  receiptId: string;
  /** One per violated decision, in the order of the violations. */
  conflicts: { decisionId: string; id: string }[];
}

export interface AgentOptions {
  accepted?: Decision[];
  /** This item's links were just read, so linked decisions can be trusted. */
  linksFresh?: boolean;
  /** Set when running in the Jira installation: record here and now. */
  inJira?: { notify?: OwnerNotifier };
}

export async function checkForAgent(deps: Deps, shared: SharedProperties, action: ProposedAction, opts: AgentOptions = {}): Promise<AgentCheck> {
  const { result, graphAt } = await evaluate(deps, action, opts.accepted, opts.linksFresh);
  const receiptId = deps.newId();
  const conflictIds: Record<string, string> = {};
  for (const v of result.violations) conflictIds[v.decisionId] ??= deps.newId();

  if (opts.inJira) {
    try {
      const r = await recordCheck(deps, action, result, graphAt, { fixed: { receiptId, conflictIds } });
      await notifyCreated(r, opts.inJira.notify);
      await publishOpenConflicts(deps, shared).catch((e: unknown) => console.warn('Could not publish open conflicts', e));
      return { result, receiptId, conflicts: r.conflicts.map((c) => ({ decisionId: c.decisionId, id: c.id })) };
    } catch (e) {
      console.error('Recording an agent check failed; queueing it instead', e);
    }
  }
  const key = await enqueue(deps, shared, { kind: 'check', action, result, graphAt, receiptId, conflictIds });
  console.log(`Agent check queued ${key}: ${result.verdict}, conflicts ${Object.values(conflictIds).join(', ') || 'none'}`);
  return { result, receiptId, conflicts: Object.entries(conflictIds).map(([decisionId, id]) => ({ decisionId, id })) };
}

/**
 * Record a check that has already been decided. Never throws: a verdict must not change because
 * its receipt could not be written. What cannot be recorded now is queued and recorded later.
 */
export async function recordOrQueue(
  deps: Deps,
  shared: SharedProperties,
  action: ProposedAction,
  result: CheckResult,
  graphAt: string | null,
): Promise<CheckOutcome | null> {
  const fixed = { receiptId: deps.newId(), conflictIds: {} as Record<string, string> };
  for (const v of result.violations) fixed.conflictIds[v.decisionId] ??= deps.newId();
  try {
    return await recordCheck(deps, action, result, graphAt, { fixed });
  } catch (e) {
    console.error(`Could not record a ${result.verdict} for ${action.item.key ?? action.item.projectKey}; queueing it`, e);
  }
  try {
    const key = await enqueue(deps, shared, { kind: 'check', action, result, graphAt, ...fixed });
    console.warn(`Check queued ${key}`);
  } catch (e) {
    console.error(`UNRECORDED CHECK: ${result.verdict} for ${action.item.key ?? action.item.projectKey} (receipt ${fixed.receiptId})`, e);
  }
  return null;
}

/** Tell owners about conflicts this call created, once each. */
export async function notifyCreated(r: Pick<CheckOutcome, 'created' | 'result'>, notify?: OwnerNotifier): Promise<void> {
  if (!notify) return;
  for (const c of r.created) {
    const v = r.result.violations.find((x) => x.decisionId === c.decisionId);
    if (!v || !c.issueKey || c.status !== 'open') continue;
    try {
      await notify.conflict(c, v);
    } catch (e) {
      console.warn(`Could not notify the owner about conflict ${c.id}: ${(e as Error).message}`);
    }
  }
}

/** Ask for an exception on a conflict held by this installation, and tell the owner once. */
export async function requestAndNotify(deps: Deps, conflictId: string, note: unknown, actorAccountId: string, notify?: OwnerNotifier): Promise<Conflict> {
  const before = await deps.store.getConflict(conflictId);
  const c = await requestException(deps, conflictId, note, actorAccountId);
  if (notify && c.issueKey && before?.requestNote !== c.requestNote) {
    try {
      const d = await deps.store.getDecision(c.decisionId);
      if (d) await notify.request(c, d.ownerAccountId, String(note).trim(), actorAccountId);
    } catch (e) {
      console.warn(`Could not notify the owner about a request on ${c.id}: ${(e as Error).message}`);
    }
  }
  return c;
}

const resolveAlias = async (deps: Deps, id: string) => (await deps.store.getSetting(conflictAliasKey(id))) ?? id;
const unknownConflict = (id: string) =>
  new DomainError(`There is no open conflict ${id}. Check the plan again and use the conflict id it returns. Nothing was requested.`, 'NOT_FOUND');

/** Returns the conflict when it was recorded here and now, or null when it was queued for Jira. */
export async function requestExceptionForAgent(
  deps: Deps,
  shared: SharedProperties,
  conflictId: string,
  noteRaw: unknown,
  actorAccountId: string,
  inJira?: { notify?: OwnerNotifier },
): Promise<Conflict | null> {
  const note = str(noteRaw, 'note', { max: 2000 });
  if (inJira) {
    await importOutbox(deps, shared, inJira.notify);
    const id = await resolveAlias(deps, conflictId);
    if (!(await deps.store.getConflict(id))) throw unknownConflict(conflictId);
    return requestAndNotify(deps, id, note, actorAccountId, inJira.notify);
  }
  if (!(await isKnownConflict(shared, conflictId))) throw unknownConflict(conflictId);
  const key = await enqueue(deps, shared, { kind: 'request', conflictId, note, actorAccountId });
  console.log(`Agent exception request queued ${key} for conflict ${conflictId}`);
  return null;
}

interface OpenConflicts {
  ids: string[];
  /** Ids agents were told for a conflict that already existed under another id. */
  told: string[];
}

async function readOpen(shared: SharedProperties): Promise<OpenConflicts> {
  const v = (await readShared(shared, OPEN_CONFLICTS_KEY)) as Partial<OpenConflicts> | null;
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((i): i is string => typeof i === 'string') : []);
  return { ids: list(v?.ids), told: list(v?.told) };
}

async function isKnownConflict(shared: SharedProperties, id: string): Promise<boolean> {
  // Published by Jira, or told by a check that is still waiting to be imported. Look at the waiting
  // checks on both sides of the published list, in case Jira imports one in between.
  const waiting = async () => {
    for (const k of (await shared.listKeys()).filter((x) => x.startsWith(OUTBOX_PREFIX))) {
      const e = (await readShared(shared, k)) as Entry | null;
      if (e?.kind === 'check' && Object.values(e.conflictIds).includes(id)) return true;
    }
    return false;
  };
  if (await waiting()) return true;
  const { ids, told } = await readOpen(shared);
  return ids.includes(id) || told.includes(id);
}

/** Jira only: keep the published list of open conflicts current. Written only when it changed. */
export async function publishOpenConflicts(deps: Deps, shared: SharedProperties, newlyTold: string[] = []): Promise<void> {
  const conflicts = await deps.store.listConflicts({ status: 'open', limit: 500 });
  const ids = conflicts.map((c) => c.id);
  const aliases = conflicts.flatMap((c) => c.aliasIds ?? []);
  const told = [...new Set([...newlyTold, ...aliases, ...(await readOpen(shared)).told])].slice(0, 200);
  // A legacy duplicate can acquire an alias without changing the canonical open ID.
  const hash = createHash('sha256').update(JSON.stringify({ ids, told })).digest('hex');
  if ((await deps.store.getSetting(OPEN_HASH_SETTING)) === hash) return;
  await shared.put(OPEN_CONFLICTS_KEY, { ids, told });
  await deps.store.setSetting(OPEN_HASH_SETTING, hash);
}

/**
 * Import pending agent checks and requests into this installation's database. Call it only in
 * the Jira installation. An entry is removed only once it has been processed. Stops at the first
 * unexpected failure so later entries keep their order.
 */
export async function importOutbox(deps: Deps, shared: SharedProperties, notify?: OwnerNotifier): Promise<number> {
  const keys = (await shared.listKeys()).filter((k) => k.startsWith(OUTBOX_PREFIX)).sort();
  let imported = 0;
  for (const key of keys) {
    const raw = await shared.get(key);
    if (raw === null) {
      console.log(`Outbox entry ${key} has no value; another reader probably imported it`);
      continue;
    }
    const entry = (typeof raw === 'string' ? safeParse(raw) : raw) as Entry | null;
    if (entry?.kind === 'check') {
      const r = await recordCheck(deps, entry.action, entry.result, entry.graphAt, { fixed: { receiptId: entry.receiptId, conflictIds: entry.conflictIds } });
      console.log(`Imported ${key}: receipt #${r.receipt.sequence}${r.existed ? ' (already there)' : ''}, conflicts ${r.conflicts.map((c) => c.id).join(', ') || 'none'}`);
      const real = new Set(r.conflicts.map((c) => c.id));
      // Published before the entry is removed, so a told id is always known somewhere.
      await publishOpenConflicts(deps, shared, Object.values(entry.conflictIds).filter((id) => !real.has(id)));
      await notifyCreated(r, notify);
    } else if (entry?.kind === 'request') {
      const id = await resolveAlias(deps, entry.conflictId);
      try {
        await requestAndNotify(deps, id, entry.note, entry.actorAccountId, notify);
        console.log(`Imported ${key}: exception request on conflict ${id}`);
      } catch (e) {
        // Resolved between the request and the import: nothing left for the owner to do.
        if (!(e instanceof DomainError)) throw e;
        console.warn(`Agent exception request for ${entry.conflictId} dropped: ${e.message}`);
      }
    } else {
      // Never discard what could be an audit record.
      console.error(`Outbox entry ${key} is unreadable (${typeof raw}); left in place`);
      continue;
    }
    await shared.remove(key);
    imported++;
  }
  return imported;
}
