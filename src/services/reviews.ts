import { DomainError } from '../domain/lifecycle';
import { str } from '../domain/validate';
import type { DecisionException } from '../domain/types';
import type { Conflict } from '../storage/store';
import type { Deps } from './context';

async function loadConflict(deps: Deps, id: string): Promise<Conflict> {
  const c = await deps.store.getConflict(id);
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
  if (c.status !== 'open') throw new DomainError('This conflict is already resolved.', 'CONFLICT');
  const decision = await deps.store.getDecision(c.decisionId);
  if (!decision) throw new DomainError('The decision behind this conflict no longer exists.', 'NOT_FOUND');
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
  // Resolve first: only one of two simultaneous resolutions may win, and nothing is granted if it lost.
  const conflict: Conflict = { ...c, version: (c.version ?? 0) + 1, status: 'excepted', resolutionNote: note, resolvedByAccountId: actorAccountId, resolvedAt: now };
  await deps.store.updateConflict(conflict, 'open', c.version ?? 0);
  try {
    await deps.store.insertException(exception);
  } catch (e) {
    await deps.store.updateConflict({ ...c, version: conflict.version! + 1 }, 'excepted', conflict.version!); // put it back in the queue
    throw e;
  }
  return { conflict, exception };
}

/** Owner reviews, plus independent approvals an administrator can grant for an owner. */
export async function myReviewQueue(deps: Deps, actorAccountId: string, policy: ApprovalPolicy = DEFAULT_POLICY): Promise<Conflict[]> {
  if (!policy.independentApproval || !policy.actorIsAdmin) {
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
      if (owner === actorAccountId || (c.issueKey && owner && raised(owner) && !raised(actorAccountId))) result.push(c);
      if (result.length === 100) break;
    }
    if (page.length < 500) break;
  }
  return result;
}
