import { check } from '../domain/engine';
import { DomainError } from '../domain/lifecycle';
import { buildReceipt, type Receipt } from '../domain/receipt';
import type { CheckResult, Decision, ProposedAction, Violation } from '../domain/types';
import type { Conflict } from '../storage/store';
import type { Deps } from './context';
import { connectionsForItem } from './graph';

export interface CheckOutcome {
  result: CheckResult;
  receipt: Receipt;
  conflicts: Conflict[];
}

const MAX_RECEIPT_RETRIES = 5;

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
  for (let attempt = 0; attempt < MAX_RECEIPT_RETRIES; attempt++) {
    const prev = await deps.store.latestReceipt();
    const receipt = buildReceipt(action, result, prev, fixedId ?? deps.newId(), graphAt);
    try {
      await deps.store.insertReceipt(receipt);
      return { receipt, existed: false };
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'CONFLICT')) throw e;
      // Another writer took the sequence, or (fixed id) this receipt was already imported.
      if (fixedId) {
        const recent = await deps.store.listReceipts({ fromSequence: Math.max(1, (prev?.sequence ?? 0) - 5), limit: 50 });
        const found = recent.find((r) => r.id === fixedId);
        if (found) return { receipt: found, existed: true };
      }
    }
  }
  throw new Error('Could not record the audit receipt after several attempts. Try again.');
}

export const conflictAliasKey = (id: string) => `conflict_alias_${id}`;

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
): Promise<Conflict[]> {
  const byDecision = new Map<string, Violation[]>();
  for (const v of violations) byDecision.set(v.decisionId, [...(byDecision.get(v.decisionId) ?? []), v]);

  const existing = action.item.key
    ? await deps.store.listConflicts({ status, issueKey: action.item.key, limit: 100 })
    : [];

  const out: Conflict[] = [];
  for (const [decisionId, vs] of byDecision) {
    // An imported agent check may already have been recorded by another reader.
    const told = fixedIds[decisionId];
    const already = told ? await deps.store.getConflict(told) : null;
    if (already) {
      out.push(already);
      continue;
    }
    const open = existing.find((c) => c.decisionId === decisionId);
    if (open) {
      // An agent was already told the id it chose; point that id at the conflict being reused.
      if (told && told !== open.id) await deps.store.setSetting(conflictAliasKey(told), open.id);
      out.push(open);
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
      ...(vs[0].path ? { path: vs[0].path } : {}),
      status,
      receiptId,
      createdAt: at,
    };
    try {
      await deps.store.insertConflict(c);
    } catch (e) {
      // Two readers importing the same agent check: the other one inserted it first.
      const won = told ? await deps.store.getConflict(told) : null;
      if (!won) throw e;
      out.push(won);
      continue;
    }
    out.push(c);
  }
  return out;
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
): Promise<{ result: CheckResult; graphAt: string | null }> {
  const [decisions, exceptions] = await Promise.all([
    accepted ? Promise.resolve(accepted.filter((d) => d.status === 'accepted')) : deps.store.listDecisions({ statuses: ['accepted'] }),
    action.item.key ? deps.store.listExceptions({ issueKey: action.item.key }) : Promise.resolve([]),
  ]);
  const graph = await connectionsForItem(deps, action.item.key, decisions);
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
  const conflicts =
    wantConflicts && result.violations.length ? await openConflicts(deps, action, result.violations, receipt.id, 'open', opts.fixed?.conflictIds, result.evaluatedAt) : [];
  // Trial-run hits have no fixed ids, so only the reader that wrote the receipt records them.
  if (wantConflicts && result.shadow.length && !existed) await openConflicts(deps, action, result.shadow, receipt.id, 'shadow', {}, result.evaluatedAt);
  return { result, receipt, conflicts, existed };
}

export async function runCheck(deps: Deps, action: ProposedAction, opts: CheckOptions = {}): Promise<CheckOutcome | { result: CheckResult; receipt: null; conflicts: [] }> {
  const { result, graphAt } = await evaluate(deps, action, opts.decisions);
  if (!(opts.record ?? true)) return { result, receipt: null, conflicts: [] };
  const { existed: _existed, ...outcome } = await recordCheck(deps, action, result, graphAt, { openConflicts: opts.openConflicts });
  return outcome;
}
