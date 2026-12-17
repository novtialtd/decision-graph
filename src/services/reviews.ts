import { DomainError } from '../domain/lifecycle';
import { str } from '../domain/validate';
import type { DecisionException } from '../domain/types';
import { evidenceKeys } from '../domain/engine';
import type { Conflict, ConflictGrant } from '../storage/store';
import type { Deps } from './context';
import { loadConflict as loadCanonicalConflict } from './conflict-groups';

async function loadConflict(deps: Deps, id: string): Promise<Conflict> {
  const c = await loadCanonicalConflict(deps.store, id);
  if (!c) throw new DomainError('Conflict not found.', 'NOT_FOUND');
  return c;
}

/** The person who hit the conflict (or anyone who can see it) explains why an exception is needed. */
export async function requestException(deps: Deps, conflictId: string, noteRaw: unknown, actorAccountId: string): Promise<Conflict> {
  const note = str(noteRaw, 'note', { max: 2000 });
  for (let attempt = 0; attempt < 25; attempt++) {
    const c = await loadConflict(deps, conflictId);
    if (c.status !== 'open') throw new DomainError('This conflict is already resolved.', 'CONFLICT');
    const next = { ...c, version: (c.version ?? 0) + 1, requestNote: `${note} (requested by ${actorAccountId})` };
    try {
      await deps.store.updateConflict(next, 'open', c.version ?? 0);
      return next;
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'CONFLICT')) throw e;
    }
  }
  throw new DomainError('This conflict is changing frequently. Try again.', 'CONFLICT');
}

export type Resolution = 'uphold' | 'grant_exception' | 'withdraw';

export interface ApprovalPolicy {
  /** The person who raised a conflict may not approve their own exception (segregation of duties). */
  independentApproval: boolean;
  /** The actor is a Jira administrator. Admins may approve when the owner raised the conflict themselves. */
  actorIsAdmin: boolean;
}

const DEFAULT_POLICY: ApprovalPolicy = { independentApproval: true, actorIsAdmin: false };

/** New evidence may arrive while the approved exception is being durably published. */
function grantCoversConflict(c: Conflict, grant: ConflictGrant): boolean {
  if (grant.exception.covers === undefined) return true;
  if (c.covers === undefined) return false;
  const allowed = new Set(grant.exception.covers.flatMap((v) => evidenceKeys(v.evidence).map((key) => `${v.constraintId}|${key}`)));
  return c.covers.every((v) => evidenceKeys(v.evidence).every((key) => allowed.has(`${v.constraintId}|${key}`)));
}

/** Complete a persisted approval; retries always publish the same immutable exception ID/payload. */
async function finishGrant(deps: Deps, id: string, grant: ConflictGrant): Promise<{ conflict: Conflict; exception: DecisionException }> {
  // A failure leaves the conflict open, with its key and approved intent reserved for a retry.
  await deps.store.insertException(grant.exception);
  for (let attempt = 0; attempt < 50; attempt++) {
    const c = await loadConflict(deps, id);
    if (c.completedGrants?.some((g) => g.exception.id === grant.exception.id)) return { conflict: c, exception: grant.exception };
    if (c.status !== 'open' || c.pendingGrant?.exception.id !== grant.exception.id) {
      throw new DomainError('The pending exception changed. Reload and try again.', 'CONFLICT');
    }
    const completedGrants = [...(c.completedGrants ?? []), grant];
    const fullyCovered = grantCoversConflict(c, grant);
    const conflict: Conflict = {
      ...c,
      version: (c.version ?? 0) + 1,
      pendingGrant: undefined,
      completedGrants,
      ...(fullyCovered ? {
        status: 'excepted',
        resolutionNote: grant.exception.reason,
        resolvedByAccountId: grant.exception.grantedByAccountId,
        resolvedAt: grant.exception.createdAt,
      } : {}),
    };
    try {
      await deps.store.updateConflict(conflict, 'open', c.version ?? 0);
      return { conflict, exception: grant.exception };
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'CONFLICT')) throw e;
    }
  }
  throw new DomainError('This conflict is changing frequently. Retry to finish recording the exception.', 'CONFLICT');
}

/** Scheduled/read-time recovery replays already-approved intents after a process stopped. */
export async function recoverPendingGrants(deps: Deps, limit = 100): Promise<number> {
  const ids: string[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = await deps.store.listConflicts({ status: 'open', limit: 500, offset });
    ids.push(...page.filter((c) => c.pendingGrant).map((c) => c.id).slice(0, limit - ids.length));
    if (page.length < 500 || ids.length >= limit) break;
  }
  let recovered = 0;
  const seen = new Set<string>();
  for (const id of ids) {
    try {
      const c = await loadConflict(deps, id);
      if (!c.pendingGrant || seen.has(c.id)) continue;
      seen.add(c.id);
      await finishGrant(deps, c.id, c.pendingGrant);
      recovered++;
    } catch (e) {
      console.warn(`Could not finish recording exception on ${id}: ${(e as Error).message}`);
    }
  }
  return recovered;
}

/**
 * Resolve a conflict. Upholding and granting exceptions are owner-only;
 * the person who triggered a conflict may withdraw it (they changed their plan).
 * With independent approval on, nobody approves an exception for a conflict they raised;
 * if the owner raised it, a Jira administrator approves instead.
 */
export async function resolveConflict(
  deps: Deps,
  input: { conflictId: string; resolution: Resolution; note?: unknown; expiresAt?: unknown },
  actorAccountId: string,
  policy: ApprovalPolicy = DEFAULT_POLICY,
): Promise<{ conflict: Conflict; exception?: DecisionException }> {
  const c = await loadConflict(deps, input.conflictId);
  const decision = await deps.store.getDecision(c.decisionId);
  if (!decision) throw new DomainError('The decision behind this conflict no longer exists.', 'NOT_FOUND');
  if (c.pendingGrant) {
    if (input.resolution !== 'grant_exception') throw new DomainError('An approved exception is still being recorded. Retry that grant to finish it first.', 'CONFLICT');
    const grant = c.pendingGrant;
    if (actorAccountId !== grant.exception.grantedByAccountId || (actorAccountId !== decision.ownerAccountId && !policy.actorIsAdmin)) {
      throw new DomainError('Only the original approver can retry recording this exception.', 'FORBIDDEN');
    }
    if (policy.independentApproval && grant.participants.includes(actorAccountId)) {
      throw new DomainError('This exception requires an independent approver.', 'FORBIDDEN');
    }
    return finishGrant(deps, c.id, grant);
  }
  if (c.status !== 'open') {
    const recorded = input.resolution === 'grant_exception' && c.completedGrants?.find((g) => g.exception.grantedByAccountId === actorAccountId);
    if (recorded && (actorAccountId === decision.ownerAccountId || policy.actorIsAdmin)) return { conflict: c, exception: recorded.exception };
    throw new DomainError('This conflict is already resolved.', 'CONFLICT');
  }
  const now = deps.now().toISOString();
  const note = str(input.note, 'note', { required: input.resolution === 'grant_exception', max: 2000 });

  if (input.resolution === 'withdraw') {
    if (actorAccountId !== c.actorAccountId && actorAccountId !== decision.ownerAccountId) {
      throw new DomainError('Only the person who raised this, or the decision owner, can withdraw it.', 'FORBIDDEN');
    }
    const conflict: Conflict = { ...c, version: (c.version ?? 0) + 1, status: 'withdrawn', resolutionNote: note || undefined, resolvedByAccountId: actorAccountId, resolvedAt: now };
    await deps.store.updateConflict(conflict, 'open', c.version ?? 0);
    return { conflict };
  }

  // Everyone who tried this work counts, not only the first: otherwise an owner could approve their
  // own work whenever someone else had hit the same conflict before.
  const raised = (id: string) => c.actorAccountId === id || (c.raisedBy ?? []).includes(id);
  const ownerRaisedIt = raised(decision.ownerAccountId);
  const adminStandsIn =
    input.resolution === 'grant_exception' && policy.independentApproval && ownerRaisedIt && policy.actorIsAdmin && !raised(actorAccountId);
  if (actorAccountId !== decision.ownerAccountId && !adminStandsIn) {
    throw new DomainError('Only the decision owner can resolve this conflict.', 'FORBIDDEN');
  }
  if (input.resolution === 'grant_exception' && policy.independentApproval && raised(actorAccountId)) {
    throw new DomainError(
      'You raised this conflict, so someone else must approve the exception. Ask a Jira administrator, or switch off independent approval in Setup.',
      'FORBIDDEN',
    );
  }

  if (input.resolution === 'uphold') {
    const conflict: Conflict = { ...c, version: (c.version ?? 0) + 1, status: 'upheld', resolutionNote: note || undefined, resolvedByAccountId: actorAccountId, resolvedAt: now };
    await deps.store.updateConflict(conflict, 'open', c.version ?? 0);
    return { conflict };
  }

  if (!c.issueKey) throw new DomainError('Exceptions can only be granted for a specific work item.', 'INVALID');
  const expiresAt = str(input.expiresAt, 'expiresAt', { required: false, max: 40 });
  if (expiresAt && (Number.isNaN(Date.parse(expiresAt)) || Date.parse(expiresAt) <= deps.now().getTime())) {
    throw new DomainError('expiresAt must be a future date.', 'INVALID');
  }
  const exception: DecisionException = {
    id: deps.newId(),
    decisionId: c.decisionId,
    issueKey: c.issueKey,
    grantedByAccountId: actorAccountId,
    reason: note,
    ...(c.covers ? { covers: c.covers } : {}),
    expiresAt: expiresAt || undefined,
    createdAt: now,
  };
  const grant: ConflictGrant = {
    exception,
    participants: [...new Set([c.actorAccountId, ...(c.raisedBy ?? [])].filter((id): id is string => !!id))],
  };
  // Reserve this exact approval while keeping open_key held. A crash or failed publication can
  // be retried without manufacturing a resolved conflict or another exception.
  const conflict: Conflict = { ...c, version: (c.version ?? 0) + 1, pendingGrant: grant };
  await deps.store.updateConflict(conflict, 'open', c.version ?? 0);
  return finishGrant(deps, c.id, grant);
}

/** Owner reviews, plus independent approvals an administrator can grant for an owner. */
export async function myReviewQueue(deps: Deps, actorAccountId: string, policy: ApprovalPolicy = DEFAULT_POLICY): Promise<Conflict[]> {
  if (!policy.actorIsAdmin) {
    const owned = await deps.store.listDecisions({ ownerAccountId: actorAccountId });
    return deps.store.listConflicts({ status: 'open', ownerDecisionIds: owned.map((d) => d.id), limit: 100 });
  }
  const decisions = new Map((await deps.store.listDecisions()).map((d) => [d.id, d]));
  const result: Conflict[] = [];
  for (let offset = 0; result.length < 100; offset += 500) {
    const page = await deps.store.listConflicts({ status: 'open', limit: 500, offset });
    for (const c of page) {
      const owner = decisions.get(c.decisionId)?.ownerAccountId;
      const raised = (id: string) => c.actorAccountId === id || (c.raisedBy ?? []).includes(id);
      const pendingRetry = c.pendingGrant?.exception.grantedByAccountId === actorAccountId && (!policy.independentApproval || !c.pendingGrant.participants.includes(actorAccountId));
      if (owner === actorAccountId || pendingRetry || (policy.independentApproval && c.issueKey && owner && raised(owner) && !raised(actorAccountId))) result.push(c);
      if (result.length === 100) break;
    }
    if (page.length < 500) break;
  }
  return result;
}
