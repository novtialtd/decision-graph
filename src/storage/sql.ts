import { isDuplicateError } from './sql-errors';
import { sql, migrationRunner } from '@forge/sql';
import { DomainError } from '../domain/lifecycle';
import type { Decision, DecisionException } from '../domain/types';
import type { Receipt } from '../domain/receipt';
import type { Edge, EdgeBatch, PathOverride } from '../domain/graph';
import type { Conflict, DecisionFilter, Store } from './store';
import type { AuditHead } from '../services/context';
import { reconcileOpenConflicts } from '../services/conflict-groups';
import { canonicalJson } from '../domain/receipt';

/**
 * Forge SQL store. Each table keeps the full record as JSON in `body`, plus the
 * columns we filter or sort on. This keeps schema changes cheap while the domain evolves.
 */

const MIGRATIONS: [string, string][] = [
  [
    'v001_decisions',
    `CREATE TABLE IF NOT EXISTS decisions (
      id VARCHAR(64) PRIMARY KEY,
      status VARCHAR(16) NOT NULL,
      owner_account_id VARCHAR(128) NOT NULL,
      source_page_id VARCHAR(64) NULL,
      version INT NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      body LONGTEXT NOT NULL,
      INDEX idx_decisions_status (status),
      INDEX idx_decisions_owner (owner_account_id),
      INDEX idx_decisions_page (source_page_id)
    )`,
  ],
  [
    'v002_exceptions',
    `CREATE TABLE IF NOT EXISTS decision_exceptions (
      id VARCHAR(64) PRIMARY KEY,
      decision_id VARCHAR(64) NOT NULL,
      issue_key VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      body LONGTEXT NOT NULL,
      INDEX idx_exc_issue (issue_key),
      INDEX idx_exc_decision (decision_id)
    )`,
  ],
  [
    'v003_receipts',
    `CREATE TABLE IF NOT EXISTS receipts (
      sequence BIGINT PRIMARY KEY,
      id VARCHAR(64) NOT NULL,
      issue_key VARCHAR(64) NULL,
      created_at VARCHAR(32) NOT NULL,
      body LONGTEXT NOT NULL,
      UNIQUE INDEX idx_receipts_id (id),
      INDEX idx_receipts_issue (issue_key)
    )`,
  ],
  [
    'v004_conflicts',
    `CREATE TABLE IF NOT EXISTS conflicts (
      id VARCHAR(64) PRIMARY KEY,
      decision_id VARCHAR(64) NOT NULL,
      issue_key VARCHAR(64) NULL,
      status VARCHAR(16) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      body LONGTEXT NOT NULL,
      INDEX idx_conf_status (status),
      INDEX idx_conf_decision (decision_id),
      INDEX idx_conf_issue (issue_key)
    )`,
  ],
  [
    'v005_settings',
    `CREATE TABLE IF NOT EXISTS settings (
      setting_key VARCHAR(64) PRIMARY KEY,
      setting_value VARCHAR(1024) NOT NULL,
      updated_at VARCHAR(32) NOT NULL
    )`,
  ],
  [
    'v006_edges',
    `CREATE TABLE IF NOT EXISTS graph_edges (
      from_node VARCHAR(160) NOT NULL,
      to_node VARCHAR(160) NOT NULL,
      edge_type VARCHAR(16) NOT NULL,
      link_type VARCHAR(100) NULL,
      to_label VARCHAR(255) NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (from_node, to_node, edge_type),
      INDEX idx_edges_to (to_node)
    )`,
  ],
  [
    'v007_path_overrides',
    `CREATE TABLE IF NOT EXISTS path_overrides (
      decision_id VARCHAR(64) NOT NULL,
      issue_key VARCHAR(64) NOT NULL,
      state VARCHAR(16) NOT NULL,
      body LONGTEXT NOT NULL,
      PRIMARY KEY (decision_id, issue_key),
      INDEX idx_overrides_issue (issue_key)
    )`,
  ],
  ['v008_conflict_versions', 'ALTER TABLE conflicts ADD COLUMN version INT NOT NULL DEFAULT 0'],
  [
    'v009_audit_head',
    `CREATE TABLE IF NOT EXISTS audit_head (
      id INT PRIMARY KEY,
      sequence BIGINT NOT NULL,
      hash VARCHAR(64) NOT NULL
    )`,
  ],
  // At most one open conflict per decision and issue, even for simultaneous first checks.
  // Existing rows keep NULL (MySQL allows many NULLs in a unique index).
  ['v010_conflict_open_key', 'ALTER TABLE conflicts ADD COLUMN open_key VARCHAR(140) NULL'],
  ['v011_conflict_open_key_unique', 'CREATE UNIQUE INDEX idx_conf_open_key ON conflicts (open_key)'],
];

/** Set only while a conflict on an issue is open; NULL otherwise. */
export const openKeyOf = (c: Pick<Conflict, 'status' | 'decisionId' | 'issueKey'>): string | null =>
  c.status === 'open' && c.issueKey ? `${c.decisionId}|${c.issueKey}` : null;

export async function runMigrations(): Promise<string[]> {
  let runner = migrationRunner;
  for (const [name, ddl] of MIGRATIONS) runner = runner.enqueue(name, ddl);
  const applied = await runner.run();
  await new SqlStore().repairLegacyConflicts();
  return applied;
}

type BodyRow = { body: string };
const parse = <T>(rows: BodyRow[]): T[] => rows.map((r) => JSON.parse(r.body) as T);

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

const clampLimit = (n: number): number => Math.max(1, Math.min(500, Math.floor(n)));

export class SqlStore implements Store {
  async listDecisions(f: DecisionFilter = {}): Promise<Decision[]> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (f.statuses?.length) {
      where.push(`status IN (${placeholders(f.statuses.length)})`);
      params.push(...f.statuses);
    }
    if (f.ownerAccountId) {
      where.push('owner_account_id = ?');
      params.push(f.ownerAccountId);
    }
    if (f.sourcePageId) {
      where.push('source_page_id = ?');
      params.push(f.sourcePageId);
    }
    const q = `SELECT body FROM decisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT 1000`;
    const res = await sql.prepare<BodyRow>(q).bindParams(...params).execute();
    return parse<Decision>(res.rows);
  }

  async getDecision(id: string): Promise<Decision | null> {
    const res = await sql.prepare<BodyRow>('SELECT body FROM decisions WHERE id = ?').bindParams(id).execute();
    return parse<Decision>(res.rows)[0] ?? null;
  }

  async insertDecision(d: Decision): Promise<void> {
    try {
      await sql
        .prepare('INSERT INTO decisions (id, status, owner_account_id, source_page_id, version, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bindParams(d.id, d.status, d.ownerAccountId, d.sourcePageId ?? null, d.version, d.updatedAt, JSON.stringify(d))
        .execute();
    } catch (e) {
      if (isDuplicateError(e)) throw new DomainError('Decision already exists.', 'CONFLICT');
      throw e;
    }
  }

  async updateDecision(d: Decision, expectedVersion: number): Promise<void> {
    const res = await sql
      .prepare<import('@forge/sql').UpdateQueryResponse>(
        'UPDATE decisions SET status = ?, owner_account_id = ?, source_page_id = ?, version = ?, updated_at = ?, body = ? WHERE id = ? AND version = ?',
      )
      .bindParams(d.status, d.ownerAccountId, d.sourcePageId ?? null, d.version, d.updatedAt, JSON.stringify(d), d.id, expectedVersion)
      .execute();
    if (res.rows.affectedRows === 0) {
      const exists = await this.getDecision(d.id);
      if (!exists) throw new DomainError('Decision not found.', 'NOT_FOUND');
      throw new DomainError('Decision was changed by someone else. Reload and try again.', 'CONFLICT');
    }
  }

  async upsertDecision(d: Decision): Promise<void> {
    await sql
      .prepare(
        'INSERT INTO decisions (id, status, owner_account_id, source_page_id, version, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
          'ON DUPLICATE KEY UPDATE status = VALUES(status), owner_account_id = VALUES(owner_account_id), source_page_id = VALUES(source_page_id), ' +
          'version = VALUES(version), updated_at = VALUES(updated_at), body = VALUES(body)',
      )
      .bindParams(d.id, d.status, d.ownerAccountId, d.sourcePageId ?? null, d.version, d.updatedAt, JSON.stringify(d))
      .execute();
  }

  /** Refill the local cache from the shared copy (storage/shared-decisions.ts). */
  async replaceAllDecisions(ds: Decision[]): Promise<void> {
    for (const d of ds) await this.upsertDecision(d);
    if (ds.length) {
      await sql.prepare(`DELETE FROM decisions WHERE id NOT IN (${placeholders(ds.length)})`).bindParams(...ds.map((d) => d.id)).execute();
    } else {
      await sql.prepare('DELETE FROM decisions').execute();
    }
  }

  async listExceptions(f: { issueKey?: string; decisionId?: string }): Promise<DecisionException[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (f.issueKey) {
      where.push('issue_key = ?');
      params.push(f.issueKey);
    }
    if (f.decisionId) {
      where.push('decision_id = ?');
      params.push(f.decisionId);
    }
    const q = `SELECT body FROM decision_exceptions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`;
    const res = await sql.prepare<BodyRow>(q).bindParams(...params).execute();
    return parse<DecisionException>(res.rows);
  }

  async insertException(e: DecisionException): Promise<void> {
    try {
      await sql
      .prepare('INSERT INTO decision_exceptions (id, decision_id, issue_key, created_at, body) VALUES (?, ?, ?, ?, ?)')
      .bindParams(e.id, e.decisionId, e.issueKey, e.createdAt, JSON.stringify(e))
      .execute();
    } catch (err) {
      if (!isDuplicateError(err)) throw err;
      const found = await sql.prepare<BodyRow>('SELECT body FROM decision_exceptions WHERE id = ?').bindParams(e.id).execute();
      if (found.rows[0] && canonicalJson(JSON.parse(found.rows[0].body)) === canonicalJson(e)) return;
      throw new DomainError('This exception id already belongs to another grant.', 'CONFLICT');
    }
  }

  async latestReceipt(): Promise<Receipt | null> {
    const res = await sql.executeRaw<BodyRow>('SELECT body FROM receipts ORDER BY sequence DESC LIMIT 1');
    return parse<Receipt>(res.rows)[0] ?? null;
  }

  async getReceipt(id: string): Promise<Receipt | null> {
    const res = await sql.prepare<BodyRow>('SELECT body FROM receipts WHERE id = ?').bindParams(id).execute();
    return parse<Receipt>(res.rows)[0] ?? null;
  }

  async readAuditHead(): Promise<AuditHead | null> {
    const res = await sql.executeRaw<{ sequence: number | string; hash: string }>('SELECT sequence, hash FROM audit_head WHERE id = 1');
    const row = res.rows[0];
    if (!row) return null;
    const sequence = Number(row.sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid audit anchor sequence.');
    return { sequence, hash: row.hash };
  }

  async advanceAuditHead(head: AuditHead): Promise<void> {
    // One atomic statement: a delayed older writer cannot move the anchor backwards.
    await sql.prepare(
      'INSERT INTO audit_head (id, sequence, hash) VALUES (1, ?, ?) ON DUPLICATE KEY UPDATE ' +
      'hash = IF(VALUES(sequence) > sequence, VALUES(hash), hash), sequence = GREATEST(sequence, VALUES(sequence))',
    ).bindParams(head.sequence, head.hash).execute();
  }

  async insertReceipt(r: Receipt): Promise<void> {
    try {
      await sql
        .prepare('INSERT INTO receipts (sequence, id, issue_key, created_at, body) VALUES (?, ?, ?, ?, ?)')
        .bindParams(r.sequence, r.id, r.issueKey ?? null, r.createdAt, JSON.stringify(r))
        .execute();
    } catch (e) {
      if (isDuplicateError(e)) throw new DomainError('Receipt sequence taken.', 'CONFLICT');
      throw e;
    }
  }

  async listReceipts(o: { fromSequence?: number; limit: number; issueKey?: string }): Promise<Receipt[]> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (o.fromSequence !== undefined) {
      where.push('sequence >= ?');
      params.push(o.fromSequence);
    }
    if (o.issueKey) {
      where.push('issue_key = ?');
      params.push(o.issueKey);
    }
    const q = `SELECT body FROM receipts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY sequence ASC LIMIT ${clampLimit(o.limit)}`;
    const res = await sql.prepare<BodyRow>(q).bindParams(...params).execute();
    return parse<Receipt>(res.rows);
  }

  async insertConflict(c: Conflict): Promise<void> {
    try {
      await sql
        .prepare('INSERT INTO conflicts (id, decision_id, issue_key, status, created_at, version, open_key, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bindParams(c.id, c.decisionId, c.issueKey ?? null, c.status, c.createdAt, c.version ?? 0, openKeyOf(c), JSON.stringify(c))
        .execute();
    } catch (e) {
      if (isDuplicateError(e)) throw new DomainError('An open conflict already exists for this decision and issue.', 'CONFLICT');
      throw e;
    }
  }

  async getConflict(id: string): Promise<Conflict | null> {
    const res = await sql.prepare<BodyRow>('SELECT body FROM conflicts WHERE id = ?').bindParams(id).execute();
    return parse<Conflict>(res.rows)[0] ?? null;
  }

  async getConflictReservation(decisionId: string, issueKey: string): Promise<Conflict | null> {
    const res = await sql.prepare<BodyRow>('SELECT body FROM conflicts WHERE open_key = ?').bindParams(`${decisionId}|${issueKey}`).execute();
    return parse<Conflict>(res.rows)[0] ?? null;
  }

  /** Idempotent upgrade repair; services also repair their own group before checks or approvals. */
  async repairLegacyConflicts(): Promise<void> {
    for (;;) {
      const page = await sql.executeRaw<BodyRow>("SELECT body FROM conflicts WHERE status = 'open' AND issue_key IS NOT NULL AND open_key IS NULL LIMIT 100");
      if (!page.rows.length) return;
      for (const c of parse<Conflict>(page.rows)) await reconcileOpenConflicts(this, c.decisionId, c.issueKey!);
    }
  }

  async updateConflict(c: Conflict, expectedStatus: Conflict['status'], expectedVersion: number): Promise<void> {
    let res;
    try {
      res = await sql
      .prepare<import('@forge/sql').UpdateQueryResponse>('UPDATE conflicts SET status = ?, body = ?, version = ?, open_key = ? WHERE id = ? AND status = ? AND version = ?')
      .bindParams(c.status, JSON.stringify({ ...c, version: expectedVersion + 1 }), expectedVersion + 1, openKeyOf(c), c.id, expectedStatus, expectedVersion)
      .execute();
    } catch (e) {
      if (isDuplicateError(e)) throw new DomainError('Another open conflict holds this issue reservation.', 'CONFLICT');
      throw e;
    }
    if (res.rows.affectedRows > 0) return;
    const cur = await this.getConflict(c.id);
    if (!cur) throw new DomainError('Conflict not found.', 'NOT_FOUND');
    if (cur.status !== expectedStatus) throw new DomainError('This conflict is already resolved.', 'CONFLICT');
    throw new DomainError('This conflict changed. Reload and try again.', 'CONFLICT');
  }

  async getSetting(key: string): Promise<string | null> {
    const res = await sql
      .prepare<{ setting_value: string }>('SELECT setting_value FROM settings WHERE setting_key = ?')
      .bindParams(key)
      .execute();
    return res.rows[0]?.setting_value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await sql
      .prepare('INSERT INTO settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = VALUES(updated_at)')
      .bindParams(key, value, new Date().toISOString())
      .execute();
  }

  async replaceEdgesFrom(from: string, edges: Edge[], at: string): Promise<void> {
    if (edges.some((e) => e.from !== from)) throw new DomainError('Edge does not start at the replaced node.', 'INVALID');
    // No transactions in Forge SQL: delete then insert. A reader in between sees fewer edges,
    // which can only make a check quieter, never stricter.
    await sql.prepare('DELETE FROM graph_edges WHERE from_node = ?').bindParams(from).execute();
    for (const e of edges) {
      await sql
        .prepare(
          'INSERT INTO graph_edges (from_node, to_node, edge_type, link_type, to_label, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE link_type = VALUES(link_type), to_label = VALUES(to_label), updated_at = VALUES(updated_at)',
        )
        .bindParams(e.from, e.to, e.type, e.linkType?.slice(0, 100) ?? null, e.toLabel?.slice(0, 255) ?? null, at)
        .execute();
    }
  }

  async listEdgesFrom(nodes: string[]): Promise<Edge[]> {
    if (nodes.length === 0) return [];
    const res = await sql
      .prepare<{ from_node: string; to_node: string; edge_type: Edge['type']; link_type: string | null; to_label: string | null }>(
        `SELECT from_node, to_node, edge_type, link_type, to_label FROM graph_edges WHERE from_node IN (${placeholders(nodes.length)}) LIMIT 2000`,
      )
      .bindParams(...nodes)
      .execute();
    return res.rows.map((r) => ({
      from: r.from_node,
      to: r.to_node,
      type: r.edge_type,
      ...(r.link_type ? { linkType: r.link_type } : {}),
      ...(r.to_label ? { toLabel: r.to_label } : {}),
    }));
  }

  async listEdgesTo(nodes: string[]): Promise<Edge[]> {
    return (await this.listEdgesToResult(nodes)).edges;
  }

  async listEdgesToResult(nodes: string[]): Promise<EdgeBatch> {
    if (nodes.length === 0) return { edges: [], truncated: false };
    const res = await sql
      .prepare<{ from_node: string; to_node: string; edge_type: Edge['type']; link_type: string | null; to_label: string | null }>(
        `SELECT from_node, to_node, edge_type, link_type, to_label FROM graph_edges WHERE to_node IN (${placeholders(nodes.length)}) LIMIT 2001`,
      )
      .bindParams(...nodes)
      .execute();
    const edges = res.rows.slice(0, 2000).map((r) => ({
      from: r.from_node,
      to: r.to_node,
      type: r.edge_type,
      ...(r.link_type ? { linkType: r.link_type } : {}),
      ...(r.to_label ? { toLabel: r.to_label } : {}),
    }));
    return { edges, truncated: res.rows.length > 2000 };
  }

  async listOverrides(f: { issueKey?: string; decisionId?: string }): Promise<PathOverride[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (f.issueKey) {
      where.push('issue_key = ?');
      params.push(f.issueKey);
    }
    if (f.decisionId) {
      where.push('decision_id = ?');
      params.push(f.decisionId);
    }
    const q = `SELECT body FROM path_overrides ${where.length ? `WHERE ${where.join(' AND ')}` : ''} LIMIT 500`;
    const res = await sql.prepare<BodyRow>(q).bindParams(...params).execute();
    return parse<PathOverride>(res.rows);
  }

  async putOverride(o: PathOverride): Promise<void> {
    await sql
      .prepare('INSERT INTO path_overrides (decision_id, issue_key, state, body) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE ' +
        "body = IF(VALUES(state) = 'reported' AND state <> 'reported', body, VALUES(body)), " +
        "state = IF(VALUES(state) = 'reported' AND state <> 'reported', state, VALUES(state))")
      .bindParams(o.decisionId, o.issueKey, o.state, JSON.stringify(o))
      .execute();
  }

  async listConflicts(f: { status?: Conflict['status']; ownerDecisionIds?: string[]; issueKey?: string; limit: number; offset?: number }): Promise<Conflict[]> {
    if (f.ownerDecisionIds && f.ownerDecisionIds.length === 0) return [];
    const where: string[] = [];
    const params: string[] = [];
    if (f.status) {
      where.push('status = ?');
      params.push(f.status);
    }
    if (f.ownerDecisionIds) {
      where.push(`decision_id IN (${placeholders(f.ownerDecisionIds.length)})`);
      params.push(...f.ownerDecisionIds);
    }
    if (f.issueKey) {
      where.push('issue_key = ?');
      params.push(f.issueKey);
    }
    const q = `SELECT body FROM conflicts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id LIMIT ${clampLimit(f.limit)} OFFSET ${Math.max(0, Math.floor(f.offset ?? 0))}`;
    const res = await sql.prepare<BodyRow>(q).bindParams(...params).execute();
    return parse<Conflict>(res.rows);
  }
}
