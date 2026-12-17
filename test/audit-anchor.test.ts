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
      getSetting: (key) => store.getSetting(key),
      setSetting: (key, value) => store.setSetting(key, value),
      listReceipts: (opts) => store.listReceipts(opts),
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

  it('remembers a completed import across cold runtimes while legacy properties are down', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    let id = 0;
    const bare = { store, now: () => NOW, newId: () => `offline-${++id}` };
    for (let i = 0; i < 5; i++) await runCheck(bare, action());
    await shared.put('dg-audit-head', { sequence: 2, hash: store.receipts[1].hash });
    const anchor = auditAnchor(store, shared);
    expect((await anchor.read())?.sequence).toBe(2);
    // Publish the newest valid receipt after importing the old checkpoint.
    await anchor.advance({ sequence: 5, hash: store.receipts[4].hash });
    const cold = auditAnchor(store, shared);
    shared.down = true;
    const calls = shared.calls;
    await runCheck({ ...bare, anchor: cold }, action());
    expect((await cold.read())?.sequence).toBe(6);
    expect(shared.calls).toBe(calls);
  });

  it('does not replace legacy evidence when the first upgrade check runs during an outage', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    let id = 0;
    const bare = { store, now: () => NOW, newId: () => `upgrade-${++id}` };
    await runCheck(bare, action());
    const original = store.receipts[0];
    await shared.put('dg-audit-head', { sequence: 1, hash: original.hash });
    store.receipts.length = 0;
    shared.down = true;
    const deps = { ...bare, anchor: auditAnchor(store, shared) };
    await runCheck(deps, action());
    expect(await store.readAuditHead()).toBeNull();
    await expect(deps.anchor.read()).rejects.toThrow(/unavailable/);
    shared.down = false;
    expect(await deps.anchor.read()).toEqual({ sequence: 1, hash: original.hash });
    expect((await verifyAuditTrail(deps)).brokenAt).toBe(1);
    // Further work must not overwrite the evidence of the first mismatch.
    await runCheck(deps, action());
    expect((await verifyAuditTrail(deps)).brokenAt).toBe(1);
  });

  it('retains a legacy mismatch even if an earlier release already advanced the SQL head', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    let id = 0;
    const bare = { store, now: () => NOW, newId: () => `prior-${++id}` };
    await runCheck(bare, action());
    const original = store.receipts[0];
    await shared.put('dg-audit-head', { sequence: 1, hash: original.hash });
    store.receipts.length = 0;
    await runCheck(bare, action());
    await runCheck(bare, action());
    await store.advanceAuditHead({ sequence: 2, hash: store.receipts[1].hash });
    const deps = { ...bare, anchor: auditAnchor(store, shared) };
    expect((await verifyAuditTrail(deps)).brokenAt).toBe(1);
    await runCheck(deps, action());
    expect((await verifyAuditTrail({ ...deps, anchor: auditAnchor(store, shared) })).brokenAt).toBe(1);
  });

  it('refuses to re-anchor a rewritten SQL tail when another check is recorded', async () => {
    const store = new MemoryStore();
    let id = 0;
    const deps = { store, now: () => NOW, newId: () => `tail-${++id}`, anchor: auditAnchor(store) };
    await runCheck(deps, action());
    const original = await deps.anchor.read();
    store.receipts.length = 0;
    await runCheck(deps, action());
    await runCheck(deps, action());
    expect(await deps.anchor.read()).toEqual(original);
    expect((await verifyAuditTrail(deps)).brokenAt).toBe(1);
  });
});
