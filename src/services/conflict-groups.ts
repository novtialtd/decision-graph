import { DomainError } from '../domain/lifecycle';
import type { Conflict, ConflictGrant, Store } from '../storage/store';

export const conflictAliasSetting = (id: string) => `conflict_alias_${id}`;

const unique = <T>(values: T[]) => [...new Set(values)];
const byId = <T extends { id: string }>(items: T[]): T[] => [...new Map(items.map((x) => [x.id, x])).values()];

/** Read every open legacy duplicate, rather than just the first issue-panel page. */
async function openGroup(store: Store, decisionId: string, issueKey: string): Promise<Conflict[]> {
  const rows: Conflict[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = await store.listConflicts({ status: 'open', issueKey, ownerDecisionIds: [decisionId], limit: 500, offset });
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}

function merge(canonical: Conflict, rows: Conflict[]): Conflict {
  const pending = byId(rows.flatMap((c) => c.pendingGrant ? [{ id: c.pendingGrant.exception.id, grant: c.pendingGrant }] : []));
  if (pending.length > 1) throw new DomainError('These older conflicts contain different pending grants. An administrator must review them.', 'CONFLICT');
  const grants = new Map<string, ConflictGrant>();
  for (const c of rows) for (const grant of c.completedGrants ?? []) grants.set(grant.exception.id, grant);
  const others = rows.filter((c) => c.id !== canonical.id);
  return {
    ...canonical,
    raisedBy: unique(rows.flatMap((c) => [c.actorAccountId, ...(c.raisedBy ?? [])]).filter((id): id is string => !!id && id !== canonical.actorAccountId)),
    evidence: unique(rows.flatMap((c) => c.evidence)),
    // An old conflict without covers represented the whole decision. Preserve that meaning.
    ...(rows.every((c) => c.covers !== undefined)
      ? { covers: [...new Map(rows.flatMap((c) => c.covers!).map((c) => [JSON.stringify(c), c])).values()] }
      : { covers: undefined }),
    message: unique(rows.map((c) => c.message).filter(Boolean)).join('\n'),
    ...(rows.some((c) => c.requestNote) ? { requestNote: unique(rows.map((c) => c.requestNote).filter((note): note is string => !!note)).join('\n') } : {}),
    aliasIds: unique([...canonical.aliasIds ?? [], ...others.flatMap((c) => [c.id, ...c.aliasIds ?? []])]),
    ...(pending[0] ? { pendingGrant: pending[0].grant } : {}),
    ...(grants.size ? { completedGrants: [...grants.values()] } : {}),
  };
}

/**
 * Repair old NULL-key conflicts without dropping any participation or evidence. Claim the unique
 * reservation first, merge into its holder with CAS, then retire duplicates with CAS. A crash at
 * any point leaves either an open duplicate to merge again or an alias to the completed merge.
 * Checks and approvals both call this before acting, so a partial migration is never approvable.
 */
export async function reconcileOpenConflicts(store: Store, decisionId: string, issueKey: string): Promise<Conflict | null> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const rows = await openGroup(store, decisionId, issueKey);
    if (!rows.length) return null;
    const reserved = await store.getConflictReservation(decisionId, issueKey);
    const canonical = reserved?.status === 'open'
      ? reserved
      : [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
    // Include the latest reservation body if it changed after the group snapshot.
    const currentRows = [canonical, ...rows.filter((c) => c.id !== canonical.id)];
    if (reserved && currentRows.length === 1) return canonical;
    const next = { ...merge(canonical, currentRows), version: (canonical.version ?? 0) + 1 };
    try {
      // Also claims open_key when the canonical row came from the old schema.
      await store.updateConflict(next, 'open', canonical.version ?? 0);
      for (const c of currentRows) {
        if (c.id === canonical.id) continue;
        await store.updateConflict({ ...c, mergedInto: canonical.id, status: 'superseded', version: (c.version ?? 0) + 1 }, 'open', c.version ?? 0);
        await store.setSetting(conflictAliasSetting(c.id), canonical.id);
      }
      // A duplicate might have acquired another attempt during the merge. Re-read before returning.
      const remaining = await openGroup(store, decisionId, issueKey);
      if (remaining.length === 1 && remaining[0].id === canonical.id) return remaining[0];
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'CONFLICT')) throw e;
    }
  }
  throw new DomainError('This conflict is changing frequently. Try again.', 'CONFLICT');
}

/** Resolve historical IDs before the caller authorizes or mutates the conflict. */
export async function loadConflict(store: Store, id: string): Promise<Conflict | null> {
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(id)) throw new DomainError('This conflict has an invalid history. Contact your administrator.', 'CONFLICT');
    seen.add(id);
    const c = await store.getConflict(id);
    if (!c) return null;
    if (c.mergedInto) { id = c.mergedInto; continue; }
    if (c.status === 'open' && c.issueKey) return (await reconcileOpenConflicts(store, c.decisionId, c.issueKey)) ?? loadConflict(store, id);
    return c;
  }
}
