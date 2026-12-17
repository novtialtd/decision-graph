import Resolver from '@forge/resolver';
import { DomainError } from '../domain/lifecycle';
import { str } from '../domain/validate';
import type { DecisionStatus } from '../domain/types';
import { withVisibleCheckResult, withVisiblePaths, fetchWorkItem, browsableIssues, browsableProjects, jiraNotifier, requiredFieldIds, isJiraAdmin, forgeDemoJira, forgeWorkSearch, forgeGraphSource, accountInfo } from '../adapters/jira';
import { refreshNeighbourhood, setPathOverride, reportsForOwner } from '../services/graph';
import { enforceNow, confirmStillValid, reassignOwner } from '../services/decisions';
import { decisionImpact, previewImpact, type ImpactResult } from '../services/impact';
import { ownerTeams, pageOwnerAccountIds } from '../adapters/teamwork-graph';
import { runCheck } from '../services/checks';
import { changeStatus, createDecision, getDecisionWithHistory, listDecisions, supersedeDecision, decisionsDueForReview } from '../services/decisions';
import { requestAndNotify } from '../services/agent-outbox';
import { myReviewQueue, resolveConflict, type ApprovalPolicy, type Resolution } from '../services/reviews';
import type { Conflict } from '../storage/store';
import type { Deps } from '../services/context';
import { health, verifyAuditTrail } from '../services/audit';
import { evidenceReport } from '../services/evidence';
import { getSettings, updateSettings } from '../services/settings';
import { demoLoaded, seedDemo } from '../services/demo';
import { deps, safely, syncAgentChecks } from './runtime';

/**
 * Backend for the UI Kit surfaces. The caller's identity always comes from the Forge
 * context (never from the payload), so ownership checks can't be spoofed by the frontend.
 */

interface Ctx {
  accountId?: string;
  extension?: { issue?: { key?: string }; content?: { id?: string }; space?: { key?: string } };
  cloudId?: string;
  /** e.g. ari:cloud:jira::site/<cloudId> */
  installContext?: string;
}
type Req = { payload: Record<string, unknown>; context: Ctx };

function actor(ctx: Ctx): string {
  if (!ctx.accountId) throw new DomainError('You need to be signed in.', 'FORBIDDEN');
  return ctx.accountId;
}

const STATUSES: DecisionStatus[] = ['proposed', 'accepted', 'superseded', 'deprecated', 'rejected'];

/** Owning a decision does not grant access to the Jira work it affects. */
async function visibleWork<T extends { issueKey?: string; projectKey: string }>(rows: T[]): Promise<T[]> {
  const [issues, projects] = await Promise.all([
    browsableIssues(rows.flatMap((r) => r.issueKey ? [r.issueKey] : [])),
    browsableProjects(rows.filter((r) => !r.issueKey).map((r) => r.projectKey)),
  ]);
  return rows.filter((r) => r.issueKey ? issues.has(r.issueKey) : projects.has(r.projectKey));
}

async function accessibleConflict(d: Deps, id: string): Promise<Conflict> {
  const conflict = await d.store.getConflict(id);
  if (!conflict) throw new DomainError('Conflict not found.', 'NOT_FOUND');
  if (!(await visibleWork([conflict])).length) throw new DomainError('You cannot access this work item.', 'FORBIDDEN');
  return conflict;
}

/** Searches authorize the returned work; its connected paths need their own public projection. */
async function visibleImpact(report: ImpactResult): Promise<ImpactResult> {
  const shown = await withVisiblePaths(report.affected.flatMap((item) => item.violations));
  let offset = 0;
  return {
    ...report,
    affected: report.affected.map((item) => {
      const violations = shown.slice(offset, offset + item.violations.length);
      offset += item.violations.length;
      return { ...item, violations };
    }),
  };
}

/** The UI offers the same owner/independent-administrator actions that the service authorizes. */
async function conflictActions(d: Deps, conflicts: Conflict[], me: string, policy: ApprovalPolicy) {
  const decisions = new Map((await d.store.listDecisions()).map((decision) => [decision.id, decision]));
  return Object.fromEntries(conflicts.map((c) => {
    const owner = decisions.get(c.decisionId)?.ownerAccountId;
    const raised = (id: string) => c.actorAccountId === id || (c.raisedBy ?? []).includes(id);
    const own = owner === me;
    const adminApproval = Boolean(owner && policy.independentApproval && policy.actorIsAdmin && raised(owner) && !raised(me));
    const pending = c.pendingGrant;
    const canResume = Boolean(pending && pending.exception.grantedByAccountId === me && (own || policy.actorIsAdmin) && (!policy.independentApproval || !pending.participants.includes(me)));
    return [c.id, {
      uphold: own && !pending,
      grantException: Boolean(c.issueKey && (pending ? canResume : (own || adminApproval) && (!policy.independentApproval || !raised(me)))),
      withdraw: !pending && (own || c.actorAccountId === me),
      supersede: own && !pending,
      needsIndependentApproval: Boolean(!pending && owner && policy.independentApproval && raised(owner)),
    }];
  }));
}

const resolver = new Resolver();

resolver.define('whoami', async ({ context }: Req) =>
  safely(async () => {
    console.log(`DecisionGraph page opened (install ${context.installContext ?? 'unknown'})`);
    return { accountId: actor(context), isAdmin: await isJiraAdmin() };
  }),
);

/** Issue panel: what applies, what conflicts (preview, not recorded), open conflicts, owner teams. */
resolver.define('issuePanel', async ({ context }: Req) =>
  safely(async () => {
    const me = actor(context);
    const key = context.extension?.issue?.key;
    if (!key) throw new DomainError('No issue in context.', 'INVALID');
    const d = deps();
    // Bring this issue's links up to date so the "why this applies" path is current.
    try {
      await refreshNeighbourhood(d, forgeGraphSource, key);
    } catch (e) {
      console.warn(`panel graph refresh failed for ${key}: ${(e as Error).message}`);
    }
    const all = await d.store.listDecisions({ statuses: ['accepted'] });
    const item = await fetchWorkItem(key, requiredFieldIds(all), 'user');
    const preview = await runCheck(d, { type: 'update', actorType: 'human', actorAccountId: me, item }, { record: false, decisions: all });
    const [conflicts, exceptions, overrides] = await Promise.all([
      d.store.listConflicts({ issueKey: key, limit: 20 }),
      d.store.listExceptions({ issueKey: key }),
      d.store.listOverrides({ issueKey: key }),
    ]);
    const applicable = all.filter((x) => preview.result.applicableDecisionIds.includes(x.id));
    const owners = [...new Set(preview.result.violations.map((v) => v.ownerAccountId))].slice(0, 3);
    const [settings, actorIsAdmin] = await Promise.all([getSettings(d), isJiraAdmin()]);
    const teams = settings.teamworkGraph ? Object.fromEntries(await Promise.all(owners.map(async (o) => [o, await ownerTeams(o)] as const))) : {};
    const shown = conflicts.filter((c) => c.status !== 'shadow');
    const [result, shownConflicts] = await Promise.all([withVisibleCheckResult(preview.result), withVisiblePaths(shown)]);
    return {
      me,
      issueKey: key,
      result,
      applicable,
      conflicts: shownConflicts,
      conflictActions: await conflictActions(d, conflicts, me, { independentApproval: settings.independentApproval, actorIsAdmin }),
      exceptions,
      overrides,
      ownerTeams: teams,
    };
  }),
);

resolver.define('listDecisions', async ({ payload }: Req) =>
  safely(async () => {
    const statuses = Array.isArray(payload.statuses) ? payload.statuses.filter((s): s is DecisionStatus => STATUSES.includes(s as DecisionStatus)) : undefined;
    const ownerAccountId = str(payload.ownerAccountId, 'ownerAccountId', { required: false, max: 128 }) || undefined;
    return listDecisions(deps(), { statuses, ownerAccountId });
  }),
);

resolver.define('getDecision', async ({ payload }: Req) => safely(async () => getDecisionWithHistory(deps(), str(payload.id, 'id', { max: 64 }))));

resolver.define('createDecision', async ({ payload, context }: Req) => safely(async () => createDecision(deps(), payload.draft, actor(context), await isJiraAdmin())));

resolver.define('changeStatus', async ({ payload, context }: Req) =>
  safely(async () => {
    const to = payload.to;
    if (to !== 'accepted' && to !== 'rejected' && to !== 'deprecated') throw new DomainError('Unsupported status change.', 'INVALID');
    return changeStatus(deps(), str(payload.id, 'id', { max: 64 }), to, actor(context), await isJiraAdmin());
  }),
);

resolver.define('supersede', async ({ payload, context }: Req) =>
  safely(async () => supersedeDecision(deps(), str(payload.id, 'id', { max: 64 }), payload.draft, actor(context), await isJiraAdmin())),
);

resolver.define('requestException', async ({ payload, context }: Req) =>
  safely(async () => {
    const me = actor(context);
    const d = deps();
    const conflict = await accessibleConflict(d, str(payload.conflictId, 'conflictId', { max: 64 }));
    const requested = await requestAndNotify(d, conflict.id, payload.note, me, jiraNotifier);
    return (await withVisiblePaths([requested]))[0];
  }),
);

resolver.define('resolveConflict', async ({ payload, context }: Req) =>
  safely(async () => {
    const resolution = payload.resolution as Resolution;
    if (!['uphold', 'grant_exception', 'withdraw'].includes(resolution)) throw new DomainError('Unknown resolution.', 'INVALID');
    const d = deps();
    const me = actor(context);
    const conflict = await accessibleConflict(d, str(payload.conflictId, 'conflictId', { max: 64 }));
    const [settings, actorIsAdmin] = await Promise.all([getSettings(d), resolution === 'grant_exception' ? isJiraAdmin() : Promise.resolve(false)]);
    const resolved = await resolveConflict(
      d,
      { conflictId: conflict.id, resolution, note: payload.note, expiresAt: payload.expiresAt },
      me,
      { independentApproval: settings.independentApproval, actorIsAdmin },
    );
    return { ...resolved, conflict: (await withVisiblePaths([resolved.conflict]))[0] };
  }),
);

resolver.define('reviewQueue', async ({ context }: Req) =>
  safely(async () => {
    const me = actor(context);
    await syncAgentChecks(context);
    const d = deps();
    const [settings, actorIsAdmin] = await Promise.all([getSettings(d), isJiraAdmin()]);
    const policy = { independentApproval: settings.independentApproval, actorIsAdmin };
    const [conflicts, reports, due] = await Promise.all([myReviewQueue(d, me, policy), reportsForOwner(d, me), decisionsDueForReview(d)]);
    const [visibleConflicts, visibleIssueKeys] = await Promise.all([visibleWork(conflicts), browsableIssues(reports.map((r) => r.issueKey))]);
    return {
      conflicts: await withVisiblePaths(visibleConflicts),
      conflictActions: await conflictActions(d, visibleConflicts, me, policy),
      reports: reports.filter((r) => visibleIssueKeys.has(r.issueKey)),
      due: due.filter((x) => x.ownerAccountId === me),
    };
  }),
);

/** Owner confirms or excludes a connected path for one issue; anyone may report it as not relevant. */
resolver.define('setPathOverride', async ({ payload, context }: Req) =>
  safely(async () => {
    const me = actor(context);
    const key = str(payload.issueKey, 'issueKey', { max: 64 }).toUpperCase();
    if (!(await browsableIssues([key])).has(key)) throw new DomainError('You cannot access this work item.', 'FORBIDDEN');
    return setPathOverride(deps(), { decisionId: payload.decisionId, issueKey: key, state: payload.state, note: payload.note }, me);
  }),
);

/** Owner ends a decision's trial run; enforcement starts now. */
resolver.define('enforceNow', async ({ payload, context }: Req) => safely(async () => enforceNow(deps(), str(payload.id, 'id', { max: 64 }), actor(context))));

/** What a decision in its trial run would have flagged so far. */
resolver.define('trialHits', async ({ payload, context }: Req) =>
  safely(async () => {
    actor(context);
    const id = str(payload.id, 'id', { max: 64 });
    const hits = await deps().store.listConflicts({ status: 'shadow', ownerDecisionIds: [id], limit: 50 });
    return withVisiblePaths(await visibleWork(hits));
  }),
);

resolver.define('health', async ({ context }: Req) =>
  safely(async () => {
    await syncAgentChecks(context);
    const d = deps();
    const [summary, due, accepted] = await Promise.all([health(d), decisionsDueForReview(d), d.store.listDecisions({ statuses: ['accepted', 'proposed'] })]);
    // Decisions whose owner has left: nobody can approve exceptions or review them.
    const owners = [...new Set(accepted.map((x) => x.ownerAccountId))].slice(0, 50);
    const infos = await Promise.all(owners.map((o) => accountInfo(o)));
    const gone = new Set(owners.filter((_, i) => infos[i] !== null && !infos[i]!.active));
    return { summary, dueForReview: due, ownerless: accepted.filter((x) => gone.has(x.ownerAccountId)) };
  }),
);

/** Owner confirms a decision is still right after review; the next review date moves forward. */
resolver.define('confirmStillValid', async ({ payload, context }: Req) =>
  safely(async () => confirmStillValid(deps(), str(payload.id, 'id', { max: 64 }), actor(context), payload.nextReviewBy)),
);

/** Current owner, or a Jira administrator when the owner has left, hands the decision to someone else. */
resolver.define('reassignOwner', async ({ payload, context }: Req) =>
  safely(async () => reassignOwner(deps(), str(payload.id, 'id', { max: 64 }), payload.ownerAccountId, actor(context), await isJiraAdmin())),
);

/** Change-control evidence for a period. Jira administrators only: it lists everyone's activity. */
resolver.define('evidenceReport', async ({ payload, context }: Req) =>
  safely(async () => {
    if (!(await isJiraAdmin())) throw new DomainError('Only Jira administrators can export audit evidence.', 'FORBIDDEN');
    await syncAgentChecks(context);
    return evidenceReport(deps(), { from: payload.from, to: payload.to, projectKey: payload.projectKey });
  }),
);

resolver.define('verifyAudit', async ({ context }: Req) =>
  safely(async () => {
    await syncAgentChecks(context);
    return verifyAuditTrail(deps());
  }),
);

resolver.define('recentReceipts', async ({ context }: Req) =>
  safely(async () => {
    await syncAgentChecks(context);
    const d = deps();
    const latest = await d.store.latestReceipt();
    if (!latest) return [];
    const rows = await d.store.listReceipts({ fromSequence: Math.max(1, latest.sequence - 24), limit: 25 });
    rows.reverse();
    // Issue security still applies even when the caller can browse the project or administer Jira.
    const visible = new Set((await visibleWork(rows)).map((r) => r.id));
    return rows.map((r) => {
      if (!visible.has(r.id)) return { id: r.id, sequence: r.sequence, verdict: r.verdict, actorType: r.actorType, actionType: r.actionType, projectKey: 'Hidden', createdAt: r.createdAt };
      // Paths are part of the signed receipt. Omit them from this public projection;
      // verification always uses the complete stored receipt and its original hash.
      const { paths: _paths, ...shown } = r;
      return shown;
    });
  }),
);

/** Confluence macro: decisions recorded on this page, plus a suggested owner from Teamwork Graph. */
resolver.define('pageDecisions', async ({ context }: Req) =>
  safely(async () => {
    const me = actor(context);
    const pageId = context.extension?.content?.id;
    if (!pageId) throw new DomainError('No page in context.', 'INVALID');
    const decisions = await listDecisions(deps(), { sourcePageId: pageId });
    const twg = (await getSettings(deps())).teamworkGraph;
    const owners = twg && context.cloudId ? await pageOwnerAccountIds(`ari:cloud:confluence:${context.cloudId}:page/${pageId}`) : [];
    return { me, pageId, decisions, suggestedOwner: owners[0] ?? me, isAdmin: await isJiraAdmin() };
  }),
);

/** Setup tab: settings, admin status and whether demo data is loaded. */
resolver.define('setup', async ({ context }: Req) =>
  safely(async () => {
    actor(context);
    const [settings, isAdmin, demo] = await Promise.all([getSettings(deps()), isJiraAdmin(), demoLoaded(deps())]);
    return { settings, isAdmin, demoLoaded: demo };
  }),
);

resolver.define('updateSettings', async ({ payload, context }: Req) =>
  safely(async () => {
    actor(context);
    return updateSettings(deps(), payload.patch, await isJiraAdmin());
  }),
);

resolver.define('seedDemo', async ({ payload, context }: Req) =>
  safely(async () => seedDemo(deps(), forgeDemoJira, { projectKey: payload.projectKey, isAdmin: await isJiraAdmin() }, actor(context))),
);

/** Open work that already contradicts a saved decision (runs as the user). */
resolver.define('decisionImpact', async ({ payload, context }: Req) =>
  safely(async () => {
    actor(context);
    return visibleImpact(await decisionImpact(deps(), forgeWorkSearch, str(payload.id, 'id', { max: 64 })));
  }),
);

/** What a draft decision would affect, before saving. Stores nothing. */
resolver.define('previewImpact', async ({ payload, context }: Req) =>
  safely(async () => {
    actor(context);
    return visibleImpact(await previewImpact(deps(), forgeWorkSearch, payload.draft));
  }),
);

export const handler = resolver.getDefinitions();
