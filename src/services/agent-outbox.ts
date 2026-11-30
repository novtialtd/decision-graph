import { DomainError } from '../domain/lifecycle';
import { str } from '../domain/validate';
import type { CheckResult, Decision, ProposedAction } from '../domain/types';
import { safeParse, type SharedProperties } from '../storage/shared-decisions';
import type { Deps } from './context';
import { conflictAliasKey, evaluate, recordCheck } from './checks';
import { requestException } from './reviews';

/**
 * Agent checks go through Jira.
 *
 * Rovo lists one "Decision Keeper" per installation (Jira and Confluence), and each installation
 * has its own SQL database. A check made by the Confluence one used to land in Confluence's
 * database, so its receipt was missing from the Jira audit trail and its exception requests never
 * reached the owner's review queue in Jira.
 *
 * Now both agents evaluate the plan where they run (decisions are shared), answer at once, and
 * leave the check in a shared outbox (Jira app properties). The Jira installation imports the
 * outbox into its receipt chain and review queue whenever those are read. Ids are chosen up front,
 * so the conflict id the agent hands to the user is the one the owner sees, and importing the same
 * entry twice is harmless.
 */

export const OUTBOX_PREFIX = 'dg-outbox-';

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

/** Keys sort in the order entries were written, so a request is never imported before its check. */
function outboxKey(deps: Deps): string {
  return `${OUTBOX_PREFIX}${String(deps.now().getTime()).padStart(15, '0')}-${deps.newId()}`;
}

export interface AgentCheck {
  result: CheckResult;
  receiptId: string;
  /** One per violated decision, in the order of the violations. */
  conflicts: { decisionId: string; id: string }[];
}

export async function checkForAgent(deps: Deps, shared: SharedProperties, action: ProposedAction, accepted?: Decision[]): Promise<AgentCheck> {
  const { result, graphAt } = await evaluate(deps, action, accepted);
  const receiptId = deps.newId();
  const conflictIds: Record<string, string> = {};
  for (const v of result.violations) conflictIds[v.decisionId] ??= deps.newId();
  const entry: CheckEntry = { kind: 'check', action, result, graphAt, receiptId, conflictIds };
  const key = outboxKey(deps);
  await shared.put(key, entry);
  console.log(`Agent check queued ${key}: ${result.verdict}, conflicts ${Object.values(conflictIds).join(', ') || 'none'}`);
  return { result, receiptId, conflicts: Object.entries(conflictIds).map(([decisionId, id]) => ({ decisionId, id })) };
}

export async function requestExceptionForAgent(deps: Deps, shared: SharedProperties, conflictId: string, noteRaw: unknown, actorAccountId: string): Promise<void> {
  const note = str(noteRaw, 'note', { max: 2000 });
  const entry: RequestEntry = { kind: 'request', conflictId, note, actorAccountId };
  const key = outboxKey(deps);
  await shared.put(key, entry);
  console.log(`Agent exception request queued ${key} for conflict ${conflictId}`);
}

/**
 * Import pending agent checks and requests into this installation's database. Call it only in
 * the Jira installation. An entry is removed only once it has been processed. Stops at the first unexpected failure so later entries keep their order.
 */
export async function importOutbox(deps: Deps, shared: SharedProperties): Promise<number> {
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
    } else if (entry?.kind === 'request') {
      const id = (await deps.store.getSetting(conflictAliasKey(entry.conflictId))) ?? entry.conflictId;
      try {
        await requestException(deps, id, entry.note, entry.actorAccountId);
        console.log(`Imported ${key}: exception request on conflict ${id}`);
      } catch (e) {
        // Already resolved, or not a real conflict id: nothing for the owner to do.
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
