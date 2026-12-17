import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/storage/memory';
import { withSharedDecisions } from '../src/storage/shared-decisions';
import type { PathOverride } from '../src/domain/graph';
import { FakeProperties } from './fake-properties';
import { NOW } from './fixtures';

const judgement = (n: number, state: PathOverride['state'] = 'confirmed'): PathOverride => ({
  decisionId: 'd-card', issueKey: `PAY-${n}`, state, byAccountId: 'owner', note: 'x'.repeat(9_000), at: new Date(NOW.getTime() + n).toISOString(),
});

/** Fill every owner-judgement property with older confirmations. */
function fillOwnerStore(shared: FakeProperties) {
  for (let b = 0; b < 6; b++) {
    const v = [0, 1, 2].map((i) => judgement(100 + b * 3 + i));
    shared.data.set(`dg-oo-${String(b).padStart(2, '0')}`, JSON.stringify({ v }));
  }
}

const ownerRecords = (shared: FakeProperties) =>
  [...shared.data.entries()].filter(([k]) => k.startsWith('dg-oo-')).flatMap(([, v]) => (JSON.parse(v) as { v: PathOverride[] }).v.map((o) => o.issueKey));

describe('owner link judgements under storage pressure', () => {
  it('never evicts an existing confirmation; a new one is refused and not applied locally', async () => {
    const shared = new FakeProperties();
    fillOwnerStore(shared);
    const before = ownerRecords(shared).sort();
    const local = new MemoryStore();
    const store = withSharedDecisions(local, shared, () => 'rev');

    await expect(store.putOverride(judgement(1))).rejects.toThrow(/no room/);
    expect(ownerRecords(shared).sort()).toEqual(before);
    expect(await local.listOverrides({ issueKey: 'PAY-1' })).toEqual([]);
  });

  it('a full store does not stop the rest of the sync', async () => {
    const shared = new FakeProperties();
    fillOwnerStore(shared);
    const local = new MemoryStore();
    // A judgement this installation holds but the shared store has no room for.
    await local.putOverride(judgement(2));
    const store = withSharedDecisions(local, shared, () => 'rev');
    await expect(store.listDecisions()).resolves.toBeDefined();
    expect((await store.listOverrides({})).length).toBeGreaterThan(1);
  });

  it('keeps the old layout until every record in it has moved', async () => {
    const shared = new FakeProperties();
    fillOwnerStore(shared);
    shared.data.set('dg-o-00', JSON.stringify({ v: [judgement(3)] }));
    const store = withSharedDecisions(new MemoryStore(), shared, () => 'rev');
    await store.listDecisions();
    expect(shared.data.has('dg-o-00')).toBe(true);
  });
});
