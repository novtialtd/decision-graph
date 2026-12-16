/**
 * Forge SQL reports every failed statement as "Unknown SQL execution error"; the database's own
 * message and code are in context.debug. Look there as well as at the message.
 */
export function sqlErrorText(err: unknown): string {
  const e = err as { message?: string; cause?: unknown; context?: { debug?: { message?: string; code?: string; sqlMessage?: string } } } | null | undefined;
  const debug = e?.context?.debug;
  const parts = [e?.message ?? String(err), debug?.code, debug?.sqlMessage, debug?.message];
  if (e?.cause) parts.push(sqlErrorText(e.cause));
  return parts.filter(Boolean).join(' | ');
}

export function isDuplicateError(err: unknown): boolean {
  return /duplicate entry|ER_DUP_ENTRY/i.test(sqlErrorText(err));
}

export function isMissingTableError(err: unknown): boolean {
  return /doesn't exist|does not exist|no such table|Unknown table|ER_NO_SUCH_TABLE/i.test(sqlErrorText(err));
}

export function isMissingColumnError(err: unknown): boolean {
  return /unknown column|no such column|ER_BAD_FIELD_ERROR/i.test(sqlErrorText(err));
}
