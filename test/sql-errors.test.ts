import { describe, expect, it } from 'vitest';
import { isDuplicateError, isMissingColumnError, isMissingTableError } from '../src/storage/sql-errors';

/** The shape Forge SQL throws in production (copied from the app logs, 30 Nov 2026). */
const forgeError = (debug: Record<string, unknown>) =>
  Object.assign(new Error('Unknown SQL execution error'), { code: 'SQL_EXECUTION_ERROR', context: { debug, queryType: 'insert' } });

describe('Forge SQL errors', () => {
  it('recognises a duplicate key from the debug details', () => {
    expect(isDuplicateError(forgeError({ code: 'ER_DUP_ENTRY', message: "ERROR 1062 (23000): Duplicate entry '?' for key 'receipts.idx_receipts_id'" }))).toBe(true);
    expect(isDuplicateError(new Error("Duplicate entry '1' for key 'PRIMARY'"))).toBe(true);
  });
  it('recognises a missing table from the debug details', () => {
    expect(isMissingTableError(forgeError({ code: 'ER_NO_SUCH_TABLE', message: "Table 'x.receipts' doesn't exist" }))).toBe(true);
  });
  it('recognises an upgrade that still needs a column migration', () => {
    expect(isMissingColumnError(forgeError({ code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'version' in 'field list'" }))).toBe(true);
    expect(isMissingColumnError(new Error('connection unavailable'))).toBe(false);
  });
  it('does not confuse other failures with either', () => {
    const e = forgeError({ code: 'ER_PARSE_ERROR', message: 'You have an error in your SQL syntax' });
    expect([isDuplicateError(e), isMissingTableError(e), isDuplicateError(undefined)]).toEqual([false, false, false]);
  });
});
