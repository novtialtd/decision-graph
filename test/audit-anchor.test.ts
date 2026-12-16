import { describe, expect, it } from 'vitest';
import { auditAnchor, type AuditAnchorStore } from '../src/adapters/audit-anchor';
import { runCheck } from '../src/services/checks';
import { verifyAuditTrail } from '../src/services/audit';
import { MemoryStore } from '../src/storage/memory';
import { FakeProperties } from './fake-properties';
import { action, NOW } from './fixtures';

describe('durable audit anchor', () => {
  it('keeps the newest head when an older writer finishes last, and detects tail deletion', async () => {
    const store = new MemoryStore();
    let release!: () => void;
    let entered!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const saved: AuditAnchorStore = {
      readAuditHead: () => store.readAuditHead(),
      async advanceAuditHead(head) {
        if (head.sequence === 1) {
          entered();
          await delayed;
        }
        await store.advanceAuditHead(head);
      },
    };
    const anchor = auditAnchor(saved);
    let id = 0;
    const deps = { store, anchor, now: () => NOW, newId: () => `audit-${++id}` };
    const first = runCheck(deps, action());
    await waiting;
    await runCheck(deps, action());
    release();
    await first;
    expect((await anchor.read())?.sequence).toBe(2);
    store.receipts.pop();
    expect(await verifyAuditTrail(deps)).toEqual({ checked: 1, brokenAt: 2 });
  });

  it('imports the previous shared anchor without resetting it to a shorter receipt chain', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    await shared.put('dg-audit-head', { sequence: 9, hash: 'legacy-hash' });
    const anchor = auditAnchor(store, shared);
    await anchor.advance({ sequence: 3, hash: 'older' });
    expect(await anchor.read()).toEqual({ sequence: 9, hash: 'legacy-hash' });
    expect(await verifyAuditTrail({ store, anchor, now: () => NOW, newId: () => 'unused' })).toEqual({ checked: 0, brokenAt: 1 });
    expect(JSON.parse(shared.data.get('dg-audit-head')!)).toEqual({ sequence: 9, hash: 'legacy-hash' });
  });

  it('imports the legacy head before the first check can anchor a rewritten receipt at the same sequence', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    await shared.put('dg-audit-head', { sequence: 1, hash: 'original-receipt-hash' });
    const anchor = auditAnchor(store, shared);
    const deps = { store, anchor, now: () => NOW, newId: () => 'replacement-receipt' };
    await runCheck(deps, action());
    expect(await anchor.read()).toEqual({ sequence: 1, hash: 'original-receipt-hash' });
    expect(await verifyAuditTrail(deps)).toEqual({ checked: 1, brokenAt: 1 });
  });

  it('serves the durable head while the legacy property is down, and retries the import later', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    await shared.put('dg-audit-head', { sequence: 2, hash: 'old' });
    await store.advanceAuditHead({ sequence: 5, hash: 'new' });
    const anchor = auditAnchor(store, shared);
    shared.down = true;
    expect(await anchor.read()).toEqual({ sequence: 5, hash: 'new' });
    shared.down = false;
    const calls = shared.calls;
    expect(await anchor.read()).toEqual({ sequence: 5, hash: 'new' });
    expect(shared.calls).toBeGreaterThan(calls); // the import was retried, not skipped
  });
});
