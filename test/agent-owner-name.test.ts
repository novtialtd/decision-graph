import { describe, expect, it, vi } from 'vitest';

// Regression: agent answers gave only the owner's account id, and Rovo named the person asking
// as the owner. Answers now carry Jira's display name, or say plainly that the name is unknown.
const h = vi.hoisted(() => ({ jira: vi.fn() }));

vi.mock('@forge/sql', () => ({ sql: {}, migrationRunner: {}, ForgeSQLAPIError: class extends Error {} }));
vi.mock('@forge/events', () => ({ Queue: class {} }));
vi.mock('@forge/api', () => ({
  default: { asApp: () => ({ requestJira: h.jira }), asUser: () => ({ requestJira: h.jira }) },
  route: (parts: TemplateStringsArray, ...values: unknown[]) => parts.reduce((out, part, i) => out + part + (values[i] ?? ''), ''),
  getAppContext: () => ({}),
}));

import { ownerLabels } from '../src/handlers/rovo';

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });

describe('agent answers name the decision owner', () => {
  it("uses the owner's Jira display name, not the caller's", async () => {
    h.jira.mockImplementation(async (url: string) =>
      url.includes('owner-1')
        ? ok({ accountId: 'owner-1', accountType: 'atlassian', displayName: 'Decision Owner', active: true })
        : ok({ accountId: 'x', accountType: 'atlassian', displayName: 'Someone Else', active: true }));
    const labels = await ownerLabels(['owner-1', 'owner-1']);
    expect(labels.get('owner-1')).toBe('owner Decision Owner (account owner-1)');
    expect(h.jira).toHaveBeenCalledTimes(1);
  });

  it('says the name is unavailable instead of inviting a guess', async () => {
    h.jira.mockImplementation(async () => ({ ok: false, status: 503, json: async () => null, text: async () => '' }));
    const labels = await ownerLabels(['owner-2']);
    expect(labels.get('owner-2')).toBe('owner account owner-2; name unavailable, do not guess it');
  });
});
