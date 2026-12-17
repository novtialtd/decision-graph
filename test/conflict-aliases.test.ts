import { describe, expect, it } from 'vitest';
import { publishOpenConflicts, requestExceptionForAgent, OPEN_CONFLICTS_KEY } from '../src/services/agent-outbox';
import { MemoryStore } from '../src/storage/memory';
import { FakeProperties } from './fake-properties';
import { NOW } from './fixtures';

describe('legacy conflict aliases reach external agents', () => {
  it('publishes repaired IDs and republishes aliases added to an existing canonical conflict', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    let id = 0;
    const deps = { store, now: () => NOW, newId: () => `alias-request-${++id}` };
    await store.insertConflict({
      id: 'canonical', decisionId: 'decision', issueKey: 'PAY-1', projectKey: 'PAY',
      actorType: 'human', message: 'Conflict', evidence: [], status: 'open',
      receiptId: 'receipt', createdAt: NOW.toISOString(), aliasIds: ['old-conflict'],
    });
    await publishOpenConflicts(deps, shared);
    expect(JSON.parse(shared.data.get(OPEN_CONFLICTS_KEY)!).told).toContain('old-conflict');
    expect(await requestExceptionForAgent(deps, shared, 'old-conflict', 'Please review', 'developer')).toBeNull();

    const current = (await store.getConflict('canonical'))!;
    await store.updateConflict({ ...current, aliasIds: ['old-conflict', 'another-old-conflict'] }, 'open', current.version ?? 0);
    await publishOpenConflicts(deps, shared);
    expect(JSON.parse(shared.data.get(OPEN_CONFLICTS_KEY)!).told).toContain('another-old-conflict');
    expect(await requestExceptionForAgent(deps, shared, 'another-old-conflict', 'Please review', 'developer')).toBeNull();
  });
});
