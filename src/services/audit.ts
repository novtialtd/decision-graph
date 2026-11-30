import { dueForReview } from '../domain/lifecycle';
import { verifyChain, type Receipt } from '../domain/receipt';
import type { Deps } from './context';

export interface HealthSummary {
  accepted: number;
  proposed: number;
  superseded: number;
  dueForReview: number;
  openConflicts: number;
  recentChecks: number;
  recentBlocked: number;
  recentWarned: number;
  recentWaived: number;
  byActor: Record<string, number>;
}

const PAGE = 500;

/**
 * Verify the full receipt chain page by page, from receipt 1 to at least the anchored newest one.
 * Returns the first broken or missing sequence, or null.
 */
export async function verifyAuditTrail(deps: Deps): Promise<{ checked: number; brokenAt: number | null }> {
  // Read before the receipts, so a receipt written meanwhile cannot look missing.
  const head = deps.anchor ? await deps.anchor.read() : null;
  let from = 1;
  let checked = 0;
  let prev: Receipt | null = null;
  const end = () => {
    const last = prev?.sequence ?? 0;
    return { checked, brokenAt: head && head.sequence > last ? last + 1 : null };
  };
  for (;;) {
    const page = await deps.store.listReceipts({ fromSequence: from, limit: PAGE });
    if (page.length === 0) return end();
    if (!prev && page[0].sequence !== 1) return { checked: page.length, brokenAt: 1 };
    const anchored = head && page.find((r) => r.sequence === head.sequence);
    if (anchored && anchored.hash !== head.hash) return { checked: checked + page.length, brokenAt: head.sequence };
    const run = prev ? [prev, ...page] : page;
    const broken = verifyChain(run);
    if (broken !== null) return { checked: checked + page.length, brokenAt: broken };
    checked += page.length;
    prev = page[page.length - 1];
    if (page.length < PAGE) return end();
    from = prev.sequence + 1;
  }
}

export async function health(deps: Deps): Promise<HealthSummary> {
  const [decisions, open, latest] = await Promise.all([
    deps.store.listDecisions(),
    deps.store.listConflicts({ status: 'open', limit: 500 }),
    deps.store.latestReceipt(),
  ]);
  const from = latest ? Math.max(1, latest.sequence - 499) : 1;
  const recent = latest ? await deps.store.listReceipts({ fromSequence: from, limit: 500 }) : [];
  const byActor: Record<string, number> = {};
  for (const r of recent) byActor[r.actorType] = (byActor[r.actorType] ?? 0) + 1;
  const count = (s: string) => decisions.filter((d) => d.status === s).length;
  return {
    accepted: count('accepted'),
    proposed: count('proposed'),
    superseded: count('superseded'),
    dueForReview: dueForReview(decisions, deps.now()).length,
    openConflicts: open.length,
    recentChecks: recent.length,
    recentBlocked: recent.filter((r) => r.verdict === 'block').length,
    recentWarned: recent.filter((r) => r.verdict === 'warn').length,
    recentWaived: recent.filter((r) => r.waivedCount > 0).length,
    byActor,
  };
}
