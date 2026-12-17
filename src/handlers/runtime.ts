import { randomUUID } from 'node:crypto';
import { getAppContext } from '@forge/api';
import { DomainError } from '../domain/lifecycle';
import { SqlStore, runMigrations } from '../storage/sql';
import { isMissingColumnError, isMissingTableError } from '../storage/sql-errors';
import { JiraError, jiraNotifier } from '../adapters/jira';
import { jiraAppProperties } from '../adapters/app-properties';
import { auditAnchor } from '../adapters/audit-anchor';
import { withSharedDecisions } from '../storage/shared-decisions';
import type { Deps } from '../services/context';
import { importOutbox, publishOpenConflicts } from '../services/agent-outbox';
import { recoverPendingGrants } from '../services/reviews';

let cached: Deps | null = null;

/**
 * The install event can arrive minutes after installation, so the first request may beat
 * the migrations. If a query fails on a missing table or column, run migrations once and retry.
 */
export function selfHealing<T extends object>(store: T, migrate: () => Promise<unknown>): T {
  let healed: Promise<unknown> | null = null;
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        try {
          return await value.apply(target, args);
        } catch (e) {
          if (!isMissingTableError(e) && !isMissingColumnError(e)) throw e;
          healed ??= migrate().catch((err: unknown) => {
            healed = null; // retry on the next request instead of repeating this failure
            throw err;
          });
          await healed;
          return value.apply(target, args);
        }
      };
    },
  });
}

export function deps(): Deps {
  if (!cached) {
    // Decisions are shared across the Jira and Confluence installations; everything else is local SQL.
    const local = selfHealing(new SqlStore(), runMigrations);
    const store = withSharedDecisions(local, jiraAppProperties, () => randomUUID());
    cached = { store, now: () => new Date(), newId: () => randomUUID(), anchor: auditAnchor(local, jiraAppProperties) };
  }
  return cached;
}

export type Ok<T> = { ok: true; data: T };
export type Err = { ok: false; error: string; code: string };

/** Convert thrown errors into a safe, user-readable result. Internal errors are logged, not leaked. */
export async function safely<T>(fn: () => Promise<T>): Promise<Ok<T> | Err> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message, code: e.code };
    // Jira adapter messages are written for users and contain no secrets.
    if (e instanceof JiraError) return { ok: false, error: e.message, code: 'JIRA' };
    console.error('Unhandled error', e);
    return { ok: false, error: 'Something went wrong. Please try again.', code: 'INTERNAL' };
  }
}

/**
 * What to do when the decision check itself cannot run (e.g. storage unavailable).
 * Set with `forge variables set FAIL_MODE closed` to block instead of allowing.
 */
export function failClosed(): boolean {
  return (process.env.FAIL_MODE ?? 'open').toLowerCase() === 'closed';
}

/** Where this invocation runs, e.g. ari:cloud:jira::site/<cloudId>. Undefined when Forge does not say. */
export function installContextOf(...contexts: ({ installContext?: string } | undefined)[]): string | undefined {
  const given = contexts.find((c) => typeof c?.installContext === 'string')?.installContext;
  if (given) return given;
  try {
    return getAppContext().installation?.contexts?.map(String)[0];
  } catch {
    return undefined;
  }
}

/** Jira holds the audit trail and review queue. When in doubt the answer is no: the check is queued instead. */
export const runsInJira = (...contexts: ({ installContext?: string } | undefined)[]): boolean =>
  installContextOf(...contexts)?.startsWith('ari:cloud:jira') ?? false;

/**
 * Bring agent checks made in either installation into this one (see services/agent-outbox.ts).
 * Only the Jira installation imports; a failure is logged and never breaks the page.
 */
export async function syncAgentChecks(...contexts: ({ installContext?: string } | undefined)[]): Promise<void> {
  if (!runsInJira(...contexts)) return;
  const d = deps();
  try {
    // Resume the exact approval already authorized before a crash or publication failure.
    // Run independently of the outbox, so a blocked receipt cannot strand an approval.
    await recoverPendingGrants(d);
  } catch (e) {
    console.error('Recovering pending approvals failed; will retry on the next sync', e);
  }
  try {
    const n = await importOutbox(d, jiraAppProperties, jiraNotifier);
    if (n) console.log(`Imported ${n} agent outbox entr${n === 1 ? 'y' : 'ies'} (install ${installContextOf(...contexts)})`);
    await publishOpenConflicts(d, jiraAppProperties);
  } catch (e) {
    console.error('Importing agent checks failed; will retry on the next read', e);
  }
}
