import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => ({ prepare: vi.fn(), executeRaw: vi.fn() }));
vi.mock('@forge/sql', () => ({ sql: query, migrationRunner: {} }));

import { SqlStore } from '../src/storage/sql';
import type { Conflict } from '../src/storage/store';
import { action, NOW } from './fixtures';
import { buildReceipt } from '../src/domain/receipt';

const conflict: Conflict = {
  id: 'c-1', decisionId: 'd-1', issueKey: 'PAY-1', projectKey: 'PAY', actorType: 'human',
  message: 'Conflict', evidence: [], status: 'open', receiptId: 'r-1', createdAt: NOW.toISOString(),
};

beforeEach(() => { query.prepare.mockReset(); query.executeRaw.mockReset(); });

describe('SQL optimistic conflict updates', () => {
  it('rejects an unchanged status when another writer already changed the body', async () => {
    const bindUpdate = vi.fn(() => ({ execute: async () => ({ rows: { affectedRows: 0 } }) }));
    const bindRead = vi.fn(() => ({ execute: async () => ({ rows: [{ body: JSON.stringify({ ...conflict, version: 2, raisedBy: ['acc-owner'] }) }] }) }));
    query.prepare.mockReturnValueOnce({ bindParams: bindUpdate }).mockReturnValueOnce({ bindParams: bindRead });

    await expect(new SqlStore().updateConflict({ ...conflict, status: 'excepted' }, 'open', 1)).rejects.toThrow(/changed/);
    expect(query.prepare.mock.calls[0][0]).toMatch(/WHERE id = \? AND status = \? AND version = \?/);
    expect(bindUpdate.mock.calls[0]).toEqual(['excepted', expect.any(String), 2, null, 'c-1', 'open', 1]); // leaving open clears open_key
  });

  it('increments version zero for a legacy row in the atomic update and JSON record', async () => {
    const bind = vi.fn(() => ({ execute: async () => ({ rows: { affectedRows: 1 } }) }));
    query.prepare.mockReturnValue({ bindParams: bind });
    await new SqlStore().updateConflict(conflict, 'open', 0);
    const params = bind.mock.calls[0] as unknown as unknown[];
    expect(JSON.parse(params[1] as string).version).toBe(1);
    expect(params.slice(2)).toEqual([1, 'd-1|PAY-1', 'c-1', 'open', 0]); // still open: keeps its open_key
  });
});

describe('receipt lookup by durable identity', () => {
  it('finds an old receipt directly rather than searching a recent sequence range', async () => {
    const receipt = buildReceipt(action(), { verdict: 'allow', violations: [], waived: [], shadow: [], applicableDecisionIds: [], evaluatedAt: NOW.toISOString() }, null, 'old-receipt');
    const bind = vi.fn(() => ({ execute: async () => ({ rows: [{ body: JSON.stringify(receipt) }] }) }));
    query.prepare.mockReturnValue({ bindParams: bind });
    expect(await new SqlStore().getReceipt('old-receipt')).toEqual(receipt);
    expect(bind).toHaveBeenCalledWith('old-receipt');
  });
});

describe('independent SQL audit head', () => {
  it('normalises a BIGINT returned as text and rejects unsafe sequences', async () => {
    query.executeRaw.mockResolvedValueOnce({ rows: [{ sequence: '42', hash: 'hash-42' }] });
    expect(await new SqlStore().readAuditHead()).toEqual({ sequence: 42, hash: 'hash-42' });
    query.executeRaw.mockResolvedValueOnce({ rows: [{ sequence: '9007199254740993', hash: 'unsafe' }] });
    await expect(new SqlStore().readAuditHead()).rejects.toThrow(/Invalid audit anchor/);
  });

  it('moves the head with one conditional statement rather than a separate read and write', async () => {
    const bind = vi.fn(() => ({ execute: async () => ({ rows: { affectedRows: 1 } }) }));
    query.prepare.mockReturnValue({ bindParams: bind });
    await new SqlStore().advanceAuditHead({ sequence: 42, hash: 'hash-42' });
    expect(query.executeRaw).not.toHaveBeenCalled();
    expect(query.prepare).toHaveBeenCalledTimes(1);
    expect(query.prepare.mock.calls[0][0]).toContain('hash = IF(VALUES(sequence) > sequence, VALUES(hash), hash)');
    expect(query.prepare.mock.calls[0][0]).toContain('sequence = GREATEST(sequence, VALUES(sequence))');
    expect(bind).toHaveBeenCalledWith(42, 'hash-42');
  });
});
