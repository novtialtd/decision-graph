import { check, evidenceKeys } from '../domain/engine';
import { DomainError } from '../domain/lifecycle';
import { buildReceipt, type Receipt } from '../domain/receipt';
import type { CheckResult, Covered, Decision, ProposedAction, Violation } from '../domain/types';
import type { Conflict } from '../storage/store';
import type { Deps } from './context';
import { connectionsForItem } from './graph';
import { conflictAliasSetting, loadConflict, reconcileOpenConflicts } from './conflict-groups';

export interface CheckOutcome {
  result: CheckResult;
  receipt: Receipt;
  conflicts: Conflict[];
  /** The conflicts this call created, as opposed to ones that already existed. */
  created: Conflict[];
}

const MAX_RECEIPT_RETRIES = 25;
/** Checks that collide wait a random moment, so a burst spreads out instead of colliding again. */
const backoff = (attempt: number) => new Promise((r) => setTimeout(r, Math.random() * Math.min(400, 25 * attempt)));

/**
 * Append a receipt to the chain. With a fixed id (imported agent checks), a receipt that is
 * already in the chain is returned with `existed: true` instead of being written twice.
 */
async function appendReceipt(
  deps: Deps,
  action: ProposedAction,
  result: CheckResult,
  graphAt: string | null,
  fixedId?: string,
): Promise<{ receipt: Receipt; existed: boolean }> {
  if (fixedId) {
    const found = await deps.store.getReceipt(fixedId);
    if (found) return { receipt: found, existed: true };
  }
  for (let attempt = 0; attempt < MAX_RECEIPT_RETRIES; attempt++) {
    const prev = await deps.store.latestReceipt();
    const receipt = buildReceipt(action, result, prev, fixedId ?? deps.newId(), graphAt);
    try {
      await deps.store.insertReceipt(receipt);
      await publishHead(deps, receipt);
      return { receipt, existed: false };
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'CONFLICT')) throw e;
      // Another writer took the sequence, or (fixed id) this receipt was already imported.
      if (fixedId) {
        const found = await deps.store.getReceipt(fixedId);
        if (found) return { receipt: found, existed: true };
      }
      await backoff(attempt + 1);
    }
  }
  throw new Error('Could not record the audit receipt after several attempts. Try again.');
}

/** Best effort: the check itself must not fail because its anchor could not be moved. */
async function publishHead(deps: Deps, r: Receipt): Promise<void> {
  try {
    await deps.anchor?.advance({ sequence: r.sequence, hash: r.hash });
  } catch (e) {
    console.warn(`Could not move the audit anchor to receipt #${r.sequence}: ${(e as Error).message}`);
  }
}

const coversOf = (vs: Violation[]): Covered[] => vs.map((v) => ({ constraintId: v.constraintId, evidence: v.evidence }));

/**
 * The same conflicting work was tried again: remember who tried, and show the owner anything new
 * it now contains, so an exception never covers something the owner has not seen.
 */
/** What a later attempt added to a conflict, without repeating what the owner was already told. */
export function addedMessage(v: Violation, known: Set<string>): string {
  const added = v.evidence.filter((e) => {
    const k = evidenceKeys([e])[0];
    return k !== undefined && !known.has(`${v.constraintId}|${k}`);
  });
  const plain = (prefix: string) => added.map((e) => e.replace(prefix, '')).join(', ');
  switch (v.constraintKind) {
    case 'forbid_terms':
      return `Later also mentions: ${added.join(', ')}.`;
    case 'forbid_labels':
      return `Later also carries label(s): ${plain('label:')}.`;
    case 'forbid_components':
      return `Later also in component(s): ${plain('component:')}.`;
    default:
      return v.message;
  }
}

async function addAttempt(deps: Deps, c: Conflict, action: ProposedAction, vs: Violation[]): Promise<Conflict> {
  for (let attempt = 0; attempt < 25; attempt++) {
    if (c.status !== 'open') return c; // resolved while this check was recording
    const who = action.actorAccountId;
    const others = who && who !== c.actorAccountId && !c.raisedBy?.includes(who) ? [...(c.raisedBy ?? []), who] : c.raisedBy;
    const known = new Set((c.covers ?? []).flatMap((x) => evidenceKeys(x.evidence).map((k) => `${x.constraintId}|${k}`)));
    // Conflicts from before `covers` existed stay as they are: their exception covers the whole decision.
    const fresh = c.covers ? vs.filter((v) => evidenceKeys(v.evidence).some((k) => !known.has(`${v.constraintId}|${k}`))) : [];
    if (others === c.raisedBy && !fresh.length) return c;
    const next: Conflict = {
      ...c,
      version: (c.version ?? 0) + 1,
      ...(others ? { raisedBy: others } : {}),
      ...(fresh.length
        ? {
            covers: [...c.covers!, ...coversOf(fresh)],
            evidence: [...new Set([...c.evidence, ...fresh.flatMap((v) => v.evidence)])],
            message: [c.message, ...fresh.map((v) => addedMessage(v, known))].join(' ').slice(0, 4000),
          }
        : {}),
    };
    try {
      await deps.store.updateConflict(next, c.status, c.version ?? 0);
      return next;
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'CONFLICT')) throw e;
      const current = await deps.store.getConflict(c.id);
      if (!current) throw e;
      c = current;
    }
  }
  throw new DomainError('This conflict is changing frequently. Try again.', 'CONFLICT');
}

export const conflictAliasKey = conflictAliasSetting;

/**
 * Open one conflict per violated decision per work item. An existing conflict with the same
 * status for the same decision and issue is reused, so repeated attempts don't spam owners.
 * Trial-run ("shadow") conflicts are kept separately and never notified.
 */
async function openConflicts(
  deps: Deps,
  action: ProposedAction,
  violations: Violation[],
  receiptId: string,
  status: 'open' | 'shadow' = 'open',
  fixedIds: Record<string, string> = {},
  /** When the check was made; an agent's check may be imported some time later. */
  at: string = deps.now().toISOString(),
): Promise<{ conflicts: Conflict[]; created: Conflict[] }> {
  const byDecision = new Map<string, Violation[]>();
  for (const v of violations) byDecision.set(v.decisionId, [...(byDecision.get(v.decisionId) ?? []), v]);

  const existing = action.item.key && status === 'shadow'
    ? await deps.store.listConflicts({ status, issueKey: action.item.key, limit: 100 })
    : [];

  const out: Conflict[] = [];
  const created: Conflict[] = [];
  for (const [decisionId, vs] of byDecision) {
    // An imported agent check may already have been recorded by another reader.
    const told = fixedIds[decisionId];
    const already = told ? await loadConflict(deps.store, told) : null;
    if (already) {
      out.push(already);
      continue;
    }
    const open = action.item.key && status === 'open'
      ? await reconcileOpenConflicts(deps.store, decisionId, action.item.key)
      : existing.find((c) => c.decisionId === decisionId);
    if (open) {
      // An agent was already told the id it chose; point that id at the conflict being reused.
      if (told && told !== open.id) await deps.store.setSetting(conflictAliasKey(told), open.id);
      out.push(status === 'open' ? await addAttempt(deps, open, action, vs) : open);
      continue;
    }
    const c: Conflict = {
      id: fixedIds[decisionId] ?? deps.newId(),
      decisionId,
      issueKey: action.item.key,
      projectKey: action.item.projectKey,
      actorType: action.actorType,
      actorAccountId: action.actorAccountId,
      actorName: action.actorName,
      message: vs.map((v) => v.message).join(' '),
      evidence: vs.flatMap((v) => v.evidence),
      covers: coversOf(vs),
      ...(vs[0].path ? { path: vs[0].path } : {}),
      status,
      receiptId,
      createdAt: at,
    };
    try {
      await deps.store.insertConflict(c);
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'CONFLICT')) throw e;
      // Two readers importing the same agent check: the other one inserted it first.
      const won = told ? await loadConflict(deps.store, told) : null;
      if (won) {
        out.push(won);
        continue;
      }
      // A simultaneous check opened the conflict first: join it, so everyone who tried is recorded
      // and independent approval still applies to all of them.
      const raced = status === 'open' && c.issueKey
        ? await reconcileOpenConflicts(deps.store, decisionId, c.issueKey)
        : undefined;
      if (!raced) throw e;
      if (told && told !== raced.id) await deps.store.setSetting(conflictAliasKey(told), raced.id);
      out.push(await addAttempt(deps, raced, action, vs));
      continue;
    }
    out.push(c);
    created.push(c);
  }
  return { conflicts: out, created };
}

export interface CheckOptions {
  /** Record a receipt (default true). Read-only previews, like the issue panel, pass false. */
  record?: boolean;
  /** Open conflicts for owners to review (default: only when recording). */
  openConflicts?: boolean;
  /** Accepted decisions already loaded by the caller, to avoid a second read. */
  decisions?: Decision[];
}

/** Evaluate an action against accepted decisions without recording anything. */
export async function evaluate(
  deps: Deps,
  action: ProposedAction,
  accepted?: Decision[],
  /** The caller has just read this item's links, so the age of the last full refresh does not matter. */
  linksFresh = false,
): Promise<{ result: CheckResult; graphAt: string | null }> {
  const [decisions, exceptions] = await Promise.all([
    accepted ? Promise.resolve(accepted.filter((d) => d.status === 'accepted')) : deps.store.listDecisions({ statuses: ['accepted'] }),
    action.item.key ? deps.store.listExceptions({ issueKey: action.item.key }) : Promise.resolve([]),
  ]);
  const graph = await connectionsForItem(deps, action.item.key, decisions, linksFresh);
  const result = check({ action, decisions, exceptions, now: deps.now(), connections: graph.connections, graphStale: graph.stale });
  return { result, graphAt: graph.connections.size ? graph.graphAt : null };
}

/**
 * Record an evaluated check: receipt, then conflicts for the owners. `fixed` carries ids chosen
 * when an agent's check was evaluated elsewhere (see agent-outbox.ts); recording the same
 * check twice is then a no-op.
 */
export async function recordCheck(
  deps: Deps,
  action: ProposedAction,
  result: CheckResult,
  graphAt: string | null,
  opts: { openConflicts?: boolean; fixed?: { receiptId: string; conflictIds: Record<string, string> } } = {},
): Promise<CheckOutcome & { existed: boolean }> {
  const { receipt, existed } = await appendReceipt(deps, action, result, graphAt, opts.fixed?.receiptId);
  // Even when the receipt was already imported, make sure its conflicts exist: the reader that
  // imported it may still be writing them, or may have failed in between.
  const wantConflicts = opts.openConflicts ?? true;
  const { conflicts, created } =
    wantConflicts && result.violations.length
      ? await openConflicts(deps, action, result.violations, receipt.id, 'open', opts.fixed?.conflictIds, result.evaluatedAt)
      : { conflicts: [], created: [] };
  // Trial-run hits have no fixed ids, so only the reader that wrote the receipt records them.
  if (wantConflicts && result.shadow.length && !existed) await openConflicts(deps, action, result.shadow, receipt.id, 'shadow', {}, result.evaluatedAt);
  return { result, receipt, conflicts, created, existed };
}

export async function runCheck(deps: Deps, action: ProposedAction, opts: CheckOptions = {}): Promise<CheckOutcome | { result: CheckResult; receipt: null; conflicts: []; created: [] }> {
  const { result, graphAt } = await evaluate(deps, action, opts.decisions);
  if (!(opts.record ?? true)) return { result, receipt: null, conflicts: [], created: [] };
  const { existed: _existed, ...outcome } = await recordCheck(deps, action, result, graphAt, { openConflicts: opts.openConflicts });
  return outcome;
}
