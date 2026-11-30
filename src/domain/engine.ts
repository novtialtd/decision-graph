import { evaluateConstraint } from './constraints';
import { isEnforceable, scopeMatches } from './scope';
import { isExpired } from './time';
import type { CheckResult, Connection, Decision, DecisionException, DecisionScope, ProposedAction, Reach, Verdict, Violation } from './types';

export interface CheckInput {
  action: ProposedAction;
  decisions: Decision[];
  exceptions: DecisionException[];
  now: Date;
  /** Connections from this work item to decisions, keyed by decision id (from the graph). */
  connections?: Map<string, Connection>;
  /** The graph was too old to trust; connected matching is off for this check. */
  graphStale?: boolean;
}

/** Actors that are not a person acting directly. */
export const AGENT_ACTORS = new Set<ProposedAction['actorType']>(['rovo_agent', 'mcp_client', 'automation']);

const scopeIsEmpty = (s: DecisionScope) => !s.projectKeys.length && !s.issueTypes.length && !s.components.length && !s.labels.length;

/**
 * A decision recorded on a Confluence page with no scope reaches work through links only;
 * with a scope as well, either way. Without a page it uses its scope (empty scope = everywhere).
 */
export function reachOf(d: Pick<Decision, 'reach' | 'sourcePageId' | 'scope'>): Reach {
  if (d.reach) return d.reach;
  if (!d.sourcePageId) return 'scope';
  return scopeIsEmpty(d.scope) ? 'connected' : 'both';
}

export function inTrial(d: Pick<Decision, 'trialUntil'>, now: Date): boolean {
  return d.trialUntil !== undefined && Date.parse(d.trialUntil) > now.getTime();
}

/** Evidence compared without its field or the time, so moving a term from summary to description changes nothing. */
export function evidenceKeys(evidence: string[]): string[] {
  return evidence.filter((e) => !e.startsWith('at:')).map((e) => e.replace(/" in (summary|description|proposal)$/, '"').toLowerCase());
}

/**
 * The exception that covers a violation, if the owner's exceptions for this issue allow everything
 * the rule found. New conflicting content needs a new exception.
 */
function coveringException(exceptions: DecisionException[], decisionId: string, issueKey: string | undefined, constraintId: string, evidence: string[], now: Date) {
  if (!issueKey) return undefined;
  const active = exceptions.filter((e) => e.decisionId === decisionId && e.issueKey === issueKey && !isExpired(e.expiresAt, now));
  const whole = active.find((e) => !e.covers);
  if (whole) return whole;
  const allowed = new Map<string, DecisionException>();
  for (const e of active) {
    for (const c of e.covers ?? []) if (c.constraintId === constraintId) for (const k of evidenceKeys(c.evidence)) allowed.set(k, e);
  }
  const needed = evidenceKeys(evidence);
  return needed.length && needed.every((k) => allowed.has(k)) ? allowed.get(needed[0]) : undefined;
}

/** Can block work in any project: accepting one needs a Jira administrator. */
export function isSiteWideBlock(d: Pick<Decision, 'reach' | 'sourcePageId' | 'scope' | 'enforcement' | 'agentPolicy'>): boolean {
  return (d.enforcement === 'block' || d.agentPolicy === 'require_human') && reachOf(d) !== 'connected' && d.scope.projectKeys.length === 0;
}

export function verdictFor(violations: Violation[]): Verdict {
  if (violations.some((v) => v.enforcement === 'block')) return 'block';
  if (violations.length > 0) return 'warn';
  return 'allow';
}

interface Applicability {
  decision: Decision;
  via: 'scope' | 'connected';
  connection?: Connection;
}

function applicability(d: Decision, input: CheckInput): Applicability | null {
  if (!isEnforceable(d)) return null;
  const reach = reachOf(d);
  if ((reach === 'scope' || reach === 'both') && scopeMatches(d.scope, input.action.item)) return { decision: d, via: 'scope' };
  if ((reach === 'connected' || reach === 'both') && !input.graphStale) {
    const connection = input.connections?.get(d.id);
    if (connection) return { decision: d, via: 'connected', connection };
  }
  return null;
}

/**
 * Check a proposed action against accepted decisions. Pure and deterministic.
 * Two gates: a decision must apply (scope or a graph connection), and one of its rules must fire.
 * Matches inferred through the graph only warn unless the owner confirmed that path.
 * Decisions in their trial run record conflicts in `shadow` and never affect the verdict.
 */
export function check(input: CheckInput): CheckResult {
  const { action, decisions, exceptions, now } = input;
  const applicable = decisions.map((d) => applicability(d, input)).filter((a): a is Applicability => a !== null);
  const violations: Violation[] = [];
  const waived: Violation[] = [];
  const shadow: Violation[] = [];

  for (const { decision: d, via, connection } of applicable) {
    const agentStrict = AGENT_ACTORS.has(action.actorType) && d.agentPolicy === 'require_human';
    const capped = !agentStrict && via === 'connected' && !connection?.confirmed && d.enforcement === 'block';
    const enforcement = agentStrict ? 'block' : capped ? 'warn' : d.enforcement;
    for (const c of d.constraints) {
      const hit = evaluateConstraint(c, action, now);
      if (!hit) continue;
      const exception = coveringException(exceptions, d.id, action.item.key, c.id, hit.evidence, now);
      const v: Violation = {
        decisionId: d.id,
        decisionTitle: d.title,
        constraintId: c.id,
        constraintKind: c.kind,
        enforcement,
        ownerAccountId: d.ownerAccountId,
        message: hit.message,
        evidence: hit.evidence,
        sourceUrl: d.sourceUrl,
        via,
        ...(connection ? { path: connection.path } : {}),
        ...(capped ? { capped: true } : {}),
        ...(agentStrict ? { agentStrict: true } : {}),
      };
      if (inTrial(d, now)) shadow.push(v);
      else if (exception) waived.push({ ...v, exceptionId: exception.id });
      else violations.push(v);
    }
  }

  return {
    verdict: verdictFor(violations),
    violations,
    waived,
    shadow,
    applicableDecisionIds: applicable.map((a) => a.decision.id),
    ...(input.graphStale ? { graphStale: true } : {}),
    evaluatedAt: now.toISOString(),
  };
}

/** A short, plain explanation suitable for a Jira validator error or an agent response. */
export function summarise(result: CheckResult): string {
  if (result.verdict === 'allow') {
    return result.waived.length
      ? `Allowed. ${result.waived.length} conflict(s) covered by an owner-approved exception.`
      : 'Allowed. No conflicts with accepted decisions.';
  }
  const lead = result.verdict === 'block' ? 'Blocked by team decisions' : 'Conflicts with team decisions';
  const lines = result.violations.map((v) => {
    const why = v.via === 'connected' && v.path?.length ? ` (applies via ${v.path.join(' → ')})` : '';
    return `- ${v.decisionTitle}: ${v.message}${why}`;
  });
  const agentNote = result.violations.some((v) => v.agentStrict)
    ? '\nAgents and automations need a person to approve work that conflicts with this decision.'
    : '';
  return `${lead}:\n${lines.join('\n')}${agentNote}\nAsk the decision owner for an exception, or change the plan.`;
}
