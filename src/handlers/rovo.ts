import { summarise } from '../domain/engine';
import { DomainError } from '../domain/lifecycle';
import { str } from '../domain/validate';
import type { ActorType, ProposedAction, WorkItem } from '../domain/types';
import { accountInfo, fetchWorkItem, forgeGraphSource, jiraNotifier, requiredFieldIds, withVisibleCheckResult } from '../adapters/jira';
import { refreshNeighbourhood } from '../services/graph';
import { checkForAgent, requestExceptionForAgent } from '../services/agent-outbox';
import { jiraAppProperties } from '../adapters/app-properties';
import { proposeDecision, getDecisionWithHistory } from '../services/decisions';
import { scopeMatches } from '../domain/scope';
import { deps, runsInJira, safely } from './runtime';

/**
 * Rovo actions. The same functions back the Rovo agent and the rovo:mcp tools, so any agent
 * (Rovo, Claude, Cursor...) can ask "may I do this?" before acting.
 * Actions return plain text: agents relay it to the user.
 */

interface ActionContext {
  jira?: { issueKey?: string; projectKey?: string };
}
interface Payload extends Record<string, unknown> {
  context?: ActionContext;
}
interface RequestContext {
  principal?: { accountId?: string };
  installContext?: string;
  accountId?: string;
}

const accountOf = (ctx?: RequestContext) => ctx?.principal?.accountId ?? ctx?.accountId;
const list = (v: unknown) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

function render<T>(r: { ok: true; data: T } | { ok: false; error: string }, ok: (d: T) => string): string {
  return r.ok ? ok(r.data) : `DecisionGraph could not complete this: ${r.error}`;
}

/** The platform says whether Rovo or MCP called; an MCP client's own name is only what it claims. */
function agentLabel(actorType: ActorType, claimed: string): string {
  if (actorType === 'rovo_agent') return 'Rovo agent';
  return claimed ? `${claimed} (self-reported)` : 'MCP client';
}

function checkPlan(actorType: ActorType) {
  return async (payload: Payload, ctx?: RequestContext): Promise<string> => {
    const r = await safely(async () => {
      const plan = str(payload.plan, 'plan', { max: 8000 });
      const rawKey = str(payload.issueKey, 'issueKey', { required: false, max: 40 }) || payload.context?.jira?.issueKey || '';
      const issueKey = rawKey.toUpperCase();
      if (issueKey && !ISSUE_KEY.test(issueKey)) throw new DomainError(`"${rawKey}" is not a Jira issue key.`, 'INVALID');
      const d = deps();
      let item: WorkItem;
      let linksFresh = false;
      const decisions = await d.store.listDecisions({ statuses: ['accepted'] });
      if (issueKey) {
        // Read as the invoking user so the agent can't learn about issues the user can't see.
        const issue = await fetchWorkItem(issueKey, requiredFieldIds(decisions), 'user');
        // Labels and components the plan would add count as well as those already there.
        item = {
          ...issue,
          proposal: plan,
          labels: [...new Set([...issue.labels, ...list(payload.labels)])],
          components: [...new Set([...issue.components, ...list(payload.components)])],
        };
        try {
          await refreshNeighbourhood(d, forgeGraphSource, issueKey);
          linksFresh = true;
        } catch (e) {
          console.warn(`agent link refresh failed for ${issueKey}: ${(e as Error).message}`);
        }
      } else {
        const projectKey = (str(payload.projectKey, 'projectKey', { required: false, max: 20 }) || payload.context?.jira?.projectKey || '').toUpperCase();
        if (!projectKey) throw new DomainError('Give either issueKey or projectKey so I know which decisions apply.', 'INVALID');
        item = { projectKey, proposal: plan, labels: list(payload.labels), components: list(payload.components), fields: {} };
      }
      const action: ProposedAction = {
        type: 'proposal',
        actorType,
        actorAccountId: accountOf(ctx),
        actorName: agentLabel(actorType, str(payload.agentName, 'agentName', { required: false, max: 80 })),
        toStatus: str(payload.targetStatus, 'targetStatus', { required: false, max: 60 }) || undefined,
        item,
      };
      const inJira = runsInJira(ctx) ? { notify: jiraNotifier } : undefined;
      const checked = await checkForAgent(d, jiraAppProperties, action, { accepted: decisions, linksFresh, inJira });
      // The answer goes back to the user: never name connected issues they cannot open.
      const result = await withVisibleCheckResult(checked.result);
      const owners = await ownerLabels(result.violations.map((v) => v.ownerAccountId));
      return { ...checked, result, issueKey, owners };
    });
    return render(r, (o) => {
      const res = o.result;
      const lines = [summarise(res)];
      for (const v of res.violations) {
        const via = v.via === 'connected' && v.path ? ` applies via ${v.path.join(' → ')}${v.capped ? ' (unconfirmed link, warning only)' : ''}` : '';
        lines.push(`Decision ${v.decisionId} "${v.decisionTitle}" (${o.owners.get(v.ownerAccountId) ?? `owner account ${v.ownerAccountId}`})${via}${v.sourceUrl ? ` - ${v.sourceUrl}` : ''}`);
      }
      for (const c of o.conflicts) lines.push(`Conflict ${c.id} is open for the owner to review. To ask for an exception, call request-exception with this id.`);
      if (o.conflicts.length && !o.issueKey) {
        lines.push('This plan has no Jira issue. Exceptions are granted per issue, so tell the user: to get an exception, a person creates the issue, then asks again with its issue key. A request without an issue still reaches the owner, who can only uphold or change the decision.');
      }
      lines.push(`Verdict: ${res.verdict.toUpperCase()}. Recorded in the DecisionGraph audit trail (receipt ${o.receiptId}).`);
      if (res.verdict === 'block') lines.push('Do not carry out this plan unless the owner grants an exception.');
      return lines.join('\n');
    });
  };
}

/**
 * Owner label for agent answers. The agent must not resolve account ids itself: given only an id,
 * it has named the person asking as the owner. Use Jira's display name; fall back to the id alone.
 */
export async function ownerLabels(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all([...new Set(ids)].map(async (id) => {
    const info = await accountInfo(id);
    out.set(id, info?.displayName ? `owner ${info.displayName} (account ${id})` : `owner account ${id}; name unavailable, do not guess it`);
  }));
  return out;
}

export const checkPlanRovo = checkPlan('rovo_agent');
export const checkPlanMcp = checkPlan('mcp_client');

export async function listApplicableDecisions(payload: Payload): Promise<string> {
  const r = await safely(async () => {
    const projectKey = (str(payload.projectKey, 'projectKey', { required: false, max: 20 }) || payload.context?.jira?.projectKey || '').toUpperCase();
    const all = await deps().store.listDecisions({ statuses: ['accepted'] });
    const probe: WorkItem = { projectKey, labels: list(payload.labels), components: list(payload.components), fields: {} };
    return projectKey ? all.filter((d) => scopeMatches({ ...d.scope, issueTypes: [] }, probe)) : all;
  });
  return render(r, (ds) =>
    ds.length
      ? ds.slice(0, 30).map((d) => `- [${d.id}] ${d.title} (${d.enforcement}): ${d.statement}`).join('\n')
      : 'No accepted decisions apply here.',
  );
}

export async function explainDecision(payload: Payload): Promise<string> {
  const r = await safely(async () => {
    const found = await getDecisionWithHistory(deps(), str(payload.decisionId, 'decisionId', { max: 64 }));
    return { ...found, owner: (await ownerLabels([found.decision.ownerAccountId])).get(found.decision.ownerAccountId) };
  });
  return render(r, ({ decision: d, history, owner }) =>
    [
      `${d.title} (${d.status}, ${d.enforcement})`,
      `Decided: ${d.statement}`,
      d.rationale ? `Why: ${d.rationale}` : '',
      `Decision ${owner ?? `owner account ${d.ownerAccountId}`}`,
      d.sourceUrl ? `Source: ${d.sourceUrl}` : '',
      history.length ? `Replaces: ${history.map((h) => `${h.title} (${h.id})`).join(' <- ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

export async function requestExceptionAction(payload: Payload, ctx?: RequestContext): Promise<string> {
  const actor = accountOf(ctx);
  const r = await safely(async () => {
    if (!actor) throw new DomainError('Could not identify the requesting user.', 'FORBIDDEN');
    const conflictId = str(payload.conflictId, 'conflictId', { max: 64 });
    const inJira = runsInJira(ctx) ? { notify: jiraNotifier } : undefined;
    const done = await requestExceptionForAgent(deps(), jiraAppProperties, conflictId, payload.reason, actor, inJira);
    return { conflictId, done };
  });
  return render(r, ({ conflictId: id, done }) =>
    done
      ? `Exception requested on conflict ${id}. It is in the decision owner's review queue in Jira; the plan stays blocked until they decide.`
      : `Exception request sent for conflict ${id}. It reaches the decision owner's review queue in Jira within a few minutes; the plan stays blocked until they decide.`,
  );
}

/**
 * Agents may draft decisions, never accept them: a decision drafted on someone's behalf stays
 * 'proposed' until its owner accepts it in the app.
 */
export async function draftDecision(payload: Payload, ctx?: RequestContext): Promise<string> {
  const actor = accountOf(ctx);
  const r = await safely(async () => {
    if (!actor) throw new DomainError('Could not identify the requesting user.', 'FORBIDDEN');
    let constraints: unknown;
    try {
      constraints = JSON.parse(str(payload.constraintsJson, 'constraintsJson', { max: 8000 }));
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError('constraintsJson must be valid JSON.', 'INVALID');
    }
    const ownerAccountId = str(payload.ownerAccountId, 'ownerAccountId', { required: false, max: 128 }) || actor;
    const draft = {
      title: payload.title,
      statement: payload.statement,
      rationale: payload.rationale,
      ownerAccountId,
      enforcement: payload.enforcement ?? 'block',
      scope: { projectKeys: list(payload.projectKeys), labels: list(payload.labels), components: list(payload.components) },
      constraints,
      sourceUrl: payload.sourceUrl,
    };
    const d = await proposeDecision(deps(), draft);
    return d;
  });
  return render(r, (d) => `Drafted decision ${d.id} "${d.title}" as ${d.status.toUpperCase()}. The owner must review and accept it in DecisionGraph before it is enforced.`);
}
