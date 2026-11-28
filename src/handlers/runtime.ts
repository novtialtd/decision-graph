import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/lifecycle';
import { SqlStore, runMigrations } from '../storage/sql';
import { JiraError } from '../adapters/jira';
import { jiraAppProperties } from '../adapters/app-properties';
import { withSharedDecisions } from '../storage/shared-decisions';
import type { Deps } from '../services/context';
import { importOutbox } from '../services/agent-outbox';

let cached: Deps | null = null;

const MISSING_TABLE = /doesn't exist|does not exist|no such table|Unknown table/i;

/**
 * The install event can arrive minutes after installation, so the first request may beat
 * the migrations. If a query fails on a missing table, run migrations once and retry.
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
          if (!MISSING_TABLE.test((e as Error)?.message ?? '')) throw e;
          healed ??= migrate();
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
    const store = withSharedDecisions(selfHealing(new SqlStore(), runMigrations), jiraAppProperties, () => randomUUID());
    cached = { store, now: () => new Date(), newId: () => randomUUID() };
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

/**
 * Bring agent checks made in either installation into this one (see services/agent-outbox.ts).
 * Only the Jira installation imports; a failure is logged and never breaks the page.
 */
export async function syncAgentChecks(context?: { installContext?: string }): Promise<void> {
  if (context?.installContext && !context.installContext.startsWith('ari:cloud:jira')) return;
  try {
    const n = await importOutbox(deps(), jiraAppProperties);
    if (n) console.log(`Imported ${n} agent outbox entr${n === 1 ? 'y' : 'ies'} (install ${context?.installContext ?? 'unknown'})`);
  } catch (e) {
    console.error('Importing agent checks failed; will retry on the next read', e);
  }
}
