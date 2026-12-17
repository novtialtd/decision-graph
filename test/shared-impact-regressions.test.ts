import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/api', () => ({ default: {}, route: () => '' }));

import { MemoryStore } from '../src/storage/memory';
import { withSharedDecisions } from '../src/storage/shared-decisions';
import { decisionImpact } from '../src/services/impact';
import { evaluate } from '../src/services/checks';
import type { DecisionException } from '../src/domain/types';
import type { Edge } from '../src/domain/graph';
import { FakeProperties } from './fake-properties';
import { action, decision, NOW, OWNER } from './fixtures';

const approval = (id: string, issueKey = 'PAY-1'): DecisionException => ({
  id, decisionId: 'd-card', issueKey, grantedByAccountId: OWNER, reason: 'Approved', createdAt: NOW.toISOString(),
});

let revision = 0;
function install(shared: FakeProperties, local = new MemoryStore()) {
  return { local, store: withSharedDecisions(local, shared, () => `rev-${++revision}`) };
}

function largeApprovals() {
  const labels = Array.from({ length: 60 }, (_, i) => `${String(i).padStart(3, '0')}${'x'.repeat(197)}`);
  const covers = [0, 1].map((part) => ({ constraintId: `rule-${part}`, evidence: labels.slice(part * 30, (part + 1) * 30).map((label) => `label:${label}`) }));
  const bucket = (id: string) => {
    let hash = 2166136261;
    for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
    return (hash >>> 0) % 10;
  };
  const ids: string[] = [];
  for (let i = 0; ids.length < 21; i++) if (bucket(`large-${i}`) === 0) ids.push(`large-${i}`);
  return { labels, covers, ids, large: (id: string, issueKey = 'PAY-1') => ({ ...approval(id, issueKey), reason: 'r'.repeat(1900), covers }) };
}

describe('durable shared exceptions', () => {
  it('propagates a sharing failure without enabling an exception only in the origin', async () => {
    const shared = new FakeProperties();
    const origin = install(shared);
    const e = approval('retry');
    shared.down = true;
    await expect(origin.store.insertException(e)).rejects.toThrow(/unavailable/);
    expect(origin.local.exceptions).toEqual([]);
    shared.down = false;
    await origin.store.insertException(e);
    await origin.store.insertException(e);
    expect(origin.local.exceptions).toEqual([e]);
    expect(await install(shared).store.listExceptions({ issueKey: e.issueKey })).toEqual([e]);
  });

  it('retries the same durable approval after its local cache write failed', async () => {
    const shared = new FakeProperties();
    const origin = install(shared);
    const insert = origin.local.insertException.bind(origin.local);
    let fail = true;
    origin.local.insertException = async (e) => {
      if (fail) { fail = false; throw new Error('Temporary SQL outage'); }
      return insert(e);
    };
    const e = approval('cache-retry');
    await expect(origin.store.insertException(e)).rejects.toThrow(/SQL outage/);
    expect(origin.local.exceptions).toEqual([]);
    await origin.store.insertException(e);
    expect(origin.local.exceptions).toEqual([e]);
    expect(await install(shared).store.listExceptions({})).toEqual([e]);
  });

  it('retries an approval whose shared write committed before revision publication failed', async () => {
    const shared = new FakeProperties();
    const origin = install(shared);
    const put = shared.put.bind(shared);
    let fail = true;
    shared.put = async (key, value) => {
      if (key === 'dg-decisions-rev' && fail) { fail = false; throw new Error('Revision publication failed'); }
      return put(key, value);
    };
    const e = approval('revision-retry');
    await expect(origin.store.insertException(e)).rejects.toThrow(/Revision publication/);
    expect(origin.local.exceptions).toEqual([]);
    await origin.store.insertException(e);
    expect(origin.local.exceptions).toEqual([e]);
    expect(await install(shared).store.listExceptions({})).toEqual([e]);
  });

  it('repairs active approvals older than the newest one hundred local records', async () => {
    const shared = new FakeProperties();
    const local = new MemoryStore();
    const oldest = approval('oldest');
    await local.insertException(oldest);
    for (let i = 1; i <= 101; i++) {
      await local.insertException({ ...approval(`recent-${i}`, `PAY-${i + 1}`), createdAt: new Date(NOW.getTime() + i).toISOString() });
    }
    await install(shared, local).store.listExceptions({});
    expect(await install(shared).store.listExceptions({ issueKey: oldest.issueKey })).toEqual([oldest]);
  });

  it('uses all ten buckets and refuses excess active approvals without a local-only grant', async () => {
    const shared = new FakeProperties();
    const origin = install(shared);
    const { ids, large } = largeApprovals();
    for (const id of ids.slice(0, 20)) await origin.store.insertException(large(id));
    expect([...shared.data.keys()].filter((key) => key.startsWith('dg-x-'))).toHaveLength(10);
    await expect(origin.store.insertException(large(ids[20]))).rejects.toThrow(/no room/);
    expect(origin.local.exceptions).toHaveLength(20);
    expect(await install(shared).store.listExceptions({})).toHaveLength(20);
    expect(origin.local.exceptions.some((e) => e.id === ids[20])).toBe(false);
  });

  it('withholds an old local-only approval across cold/offline reads until capacity permits publication', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    try {
      const shared = new FakeProperties();
      const writer = install(shared);
      const { ids, large, labels } = largeApprovals();
      const d = decision({ constraints: [0, 1].map((part) => ({ id: `rule-${part}`, kind: 'forbid_labels' as const, labels: labels.slice(part * 30, (part + 1) * 30) })) });
      await writer.store.insertDecision(d);
      for (let i = 0; i < 20; i++) {
        await writer.store.insertException({ ...large(ids[i], `PAY-${i + 1}`), ...(i === 0 ? { expiresAt: new Date(NOW.getTime() + 1000).toISOString() } : {}) });
      }
      const legacy = new MemoryStore();
      await legacy.insertDecision(d);
      await legacy.setSetting('shared_rev_v3', 'older-installation');
      const old = large(ids[20], 'PAY-21');
      await legacy.insertException(old);
      const origin = install(shared, legacy);
      const peer = install(shared);
      const deps = (store: typeof origin.store) => ({ store, now: () => new Date(Date.now()), newId: () => 'id' });
      const work = action({}, { key: old.issueKey, labels });
      expect((await evaluate(deps(origin.store), work)).result.verdict).toBe('block');
      expect((await evaluate(deps(peer.store), work)).result.verdict).toBe('block');
      expect(legacy.exceptions.find((e) => e.id === old.id)).toEqual(old);
      expect([...legacy.settings.keys()].filter((key) => key.startsWith('shared_exc_')).every((key) => key.length <= 64)).toBe(true);

      shared.down = true;
      const cold = install(shared, legacy);
      expect((await evaluate(deps(cold.store), work)).result.verdict).toBe('block');
      // A previously confirmed approval remains usable from the same cache while offline.
      expect((await evaluate(deps(cold.store), action({}, { key: 'PAY-2', labels }))).result.verdict).toBe('allow');
      shared.down = false;
      clock.mockReturnValue(NOW.getTime() + 2000);
      // No revision changed when the first approval expired. The pending marker still retries.
      expect((await evaluate(deps(origin.store), work)).result.verdict).toBe('allow');
      expect((await evaluate(deps(peer.store), work)).result.verdict).toBe('allow');
      expect(legacy.exceptions.find((e) => e.id === old.id)).toEqual(old);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('impact truncation metadata', () => {
  it('marks a dense reverse graph incomplete when SQL truncates edges below the node cap', async () => {
    const store = new MemoryStore();
    const d = decision({ sourcePageId: '123', reach: 'connected' });
    await store.insertDecision(d);
    await store.setSetting('graph.refreshedAt', NOW.toISOString());
    await store.setSetting('graph.strongIssueLinks', JSON.stringify(['Blocks']));
    const edges: Edge[] = [];
    for (let i = 1; i <= 499; i++) {
      edges.push({ from: `issue:PAY-${i}`, to: 'page:123', type: 'page_link' });
      for (let j = 0; j < (i <= 4 ? 5 : 4); j++) {
        edges.push({ from: `issue:PAY-${i}`, to: `issue:PAY-${((i + j) % 499) + 1}`, type: 'issue_link', linkType: 'Blocks' });
      }
    }
    // The one open conflicting issue is past 2,000 incoming links among completed issues.
    edges.push({ from: 'issue:PAY-9999', to: 'issue:PAY-1', type: 'parent' });
    store.edges = edges;
    const report = await decisionImpact(
      { store, now: () => NOW, newId: () => 'id' },
      { async search() { return { items: [], truncated: false }; } },
      d.id,
    );
    expect(report.connectedCount).toBe(499);
    expect(report.affected).toEqual([]);
    expect(report.truncated).toBe(true);
    expect(report).not.toHaveProperty('jql');
  });
});
