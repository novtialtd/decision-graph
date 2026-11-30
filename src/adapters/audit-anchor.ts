import type { AuditAnchor } from '../services/context';
import { readShared, type SharedProperties } from '../storage/shared-map';

const HEAD_KEY = 'dg-audit-head';

/** The newest receipt, kept outside the receipt table (see AuditAnchor). */
export function auditAnchor(shared: SharedProperties): AuditAnchor {
  const read: AuditAnchor['read'] = async () => {
    const v = (await readShared(shared, HEAD_KEY)) as { sequence?: unknown; hash?: unknown } | null;
    return v && typeof v.sequence === 'number' && typeof v.hash === 'string' ? { sequence: v.sequence, hash: v.hash } : null;
  };
  return {
    read,
    async advance(head) {
      const cur = await read();
      if (!cur || cur.sequence < head.sequence) await shared.put(HEAD_KEY, head);
    },
  };
}
