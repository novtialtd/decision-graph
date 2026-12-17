import { Queue } from '@forge/events';
import { summarise } from '../domain/engine';
import type { CheckResult, ProposedAction } from '../domain/types';
import { fetchWorkItem, normaliseModifiedFields, requiredFieldIds, statusName, forgeGraphSource, jiraNotifier, accountInfo, classifyActor } from '../adapters/jira';
import { refreshNeighbourhood, sweep } from '../services/graph';
import { evaluate } from '../services/checks';
import { notifyCreated, recordOrQueue } from '../services/agent-outbox';
import { jiraAppProperties } from '../adapters/app-properties';
import { deps, failClosed, installContextOf, syncAgentChecks } from './runtime';

/** Content the rules read, plus fields that change which decisions apply (type, project, parent). */
const WATCHED_FIELDS = new Set([
  'summary', 'description', 'labels', 'Component', 'components',
  'issuetype', 'project', 'parent', 'IssueParentAssociation', 'Parent', 'Epic Link',
]);

/** True when an edit can change a verdict: its content, or which decisions apply. */
export const changesWatchedField = (items: { field: string; fieldId?: string }[]): boolean =>
  items.some((i) => WATCHED_FIELDS.has(i.field) || WATCHED_FIELDS.has(i.fieldId ?? ''));

/** Record a decided check and tell owners. Never throws, so it cannot change the verdict. */
async function record(action: ProposedAction, result: CheckResult, graphAt: string | null): Promise<void> {
  const outcome = await recordOrQueue(deps(), jiraAppProperties, action, result, graphAt);
  if (outcome) await notifyCreated(outcome, jiraNotifier);
}

interface ValidatorArgs {
  issue: { key: string };
  user?: { accountId?: string };
  transition: { from?: { id: string }; to: { id: string } };
  modifiedFields?: Record<string, unknown>;
}

/**
 * jira:workflowValidator. Blocks a transition that breaks an accepted decision.
 * Runs on every transition it is attached to, so it fetches only the fields the decisions need.
 */
export async function validateTransition(args: ValidatorArgs): Promise<{ result: boolean; errorMessage?: string }> {
  let action: ProposedAction;
  let checked: { result: CheckResult; graphAt: string | null };
  try {
    const d = deps();
    const decisions = await d.store.listDecisions({ statuses: ['accepted'] });
    if (decisions.length === 0) return { result: true };
    const toStatus = await statusName(args.transition.to.id);
    const item = await fetchWorkItem(args.issue.key, requiredFieldIds(decisions), 'app', normaliseModifiedFields(args.modifiedFields));
    const accountId = args.user?.accountId;
    const who = classifyActor(await accountInfo(accountId));
    action = { type: 'transition', ...who, actorAccountId: accountId, toStatus, item };
    checked = await evaluate(d, action, decisions);
  } catch (e) {
    console.error('validateTransition failed', e);
    return failClosed()
      ? { result: false, errorMessage: 'DecisionGraph could not check this transition. Try again or contact your admin.' }
      : { result: true };
  }
  // The verdict is settled: nothing below may turn a block into an allow.
  await record(action, checked.result, checked.graphAt);
  // Validators do not establish access to connected issues or pages. Keep their
  // paths in the stored receipt, and omit them from the transition error.
  const shown = { ...checked.result, violations: checked.result.violations.map(({ path: _path, ...v }) => v) };
  return checked.result.verdict === 'block' ? { result: false, errorMessage: summarise(shown).slice(0, 900) } : { result: true };
}

interface IssueEvent {
  eventType: string;
  issue: { key: string };
  atlassianId?: string;
  changelog?: { items?: { field: string; fieldId?: string }[] };
}

/**
 * avi:jira:created:issue / avi:jira:updated:issue. Creating or editing an issue can't be blocked
 * by Forge, so conflicts are recorded and the owner is notified straight away.
 */
export async function onIssueEvent(event: IssueEvent): Promise<void> {
  const isCreate = event.eventType === 'avi:jira:created:issue';
  // Keep the graph current for this issue on every create or edit (parent and links may have changed).
  try {
    await refreshNeighbourhood(deps(), forgeGraphSource, event.issue.key);
  } catch (e) {
    console.warn(`graph refresh failed for ${event.issue?.key}: ${(e as Error).message}`);
  }
  if (!isCreate) {
    const items = event.changelog?.items ?? [];
    if (!changesWatchedField(items)) return;
  }
  try {
    const d = deps();
    const decisions = await d.store.listDecisions({ statuses: ['accepted'] });
    if (decisions.length === 0) return;
    const item = await fetchWorkItem(event.issue.key, requiredFieldIds(decisions), 'app');
    const who = classifyActor(await accountInfo(event.atlassianId));
    const action: ProposedAction = { type: isCreate ? 'create' : 'update', ...who, actorAccountId: event.atlassianId, item };
    const { result, graphAt } = await evaluate(d, action, decisions);
    await record(action, result, graphAt);
  } catch (e) {
    console.error(`onIssueEvent failed for ${event.issue?.key}`, e);
  }
}

interface IssueLinkEvent {
  eventType: string;
  /** Documented shape: the IDs are at the root of the event. */
  sourceIssueId?: string | number;
  destinationIssueId?: string | number;
  /** Accepted too, in case a payload nests them. */
  issueLink?: { sourceIssueId?: string | number; destinationIssueId?: string | number };
}

/** avi:jira:created:issuelink / avi:jira:deleted:issuelink: refresh both ends of the link. */
export async function onIssueLinkEvent(event: IssueLinkEvent): Promise<void> {
  const ids = [event.sourceIssueId ?? event.issueLink?.sourceIssueId, event.destinationIssueId ?? event.issueLink?.destinationIssueId]
    .filter((x): x is string | number => x !== undefined && x !== null)
    .map(String)
    .filter((x) => /^\d+$/.test(x));
  for (const id of ids) {
    try {
      await refreshNeighbourhood(deps(), forgeGraphSource, id);
    } catch (e) {
      console.warn(`graph refresh failed for issue id ${id}: ${(e as Error).message}`);
    }
  }
}

/** One line per warm runtime: enough to see it runs, without a line every five minutes. */
let syncLogged = false;

/** Every five minutes: record what agents checked elsewhere, so owners hear about it without opening the app. */
export async function agentSync(event?: { context?: { installContext?: string } }, context?: { installContext?: string }): Promise<void> {
  const where = installContextOf(context, event?.context);
  if (!where) console.warn('agentSync: Forge did not say which installation this is; skipped');
  else if (!syncLogged) console.log(`agentSync running in ${where}`);
  syncLogged = true;
  await syncAgentChecks(context, event?.context);
}

const SWEEP_QUEUE = 'graph-sweep-queue';

/**
 * Install trigger and daily schedule. Triggers are limited to 25 seconds, so this only queues
 * the sweep; graphSweepWorker (a queue consumer, up to 900 seconds) does the work.
 */
export async function graphSweep(event?: { eventType?: string }): Promise<void> {
  const installing = event?.eventType === 'avi:forge:installed:app';
  await new Queue({ key: SWEEP_QUEUE }).push({ body: { installing } });
}

/**
 * Queue consumer for graph-sweep-queue: refresh of recently changed work. On install it looks back
 * 30 days so the graph is useful at once; daily runs look back 2 days. Marks the graph fresh only
 * on full success.
 */
export async function graphSweepWorker(event?: { body?: { installing?: unknown } }): Promise<void> {
  const installing = event?.body?.installing === true;
  const r = await sweep(deps(), forgeGraphSource, { days: installing ? 30 : 2, cap: installing ? 1000 : 500 });
  console.log(`graph sweep: ${r.refreshed} refreshed, ${r.failed} failed`);
}
