import api, { route } from '@forge/api';
import { JiraError } from './jira';
import type { SharedProperties } from '../storage/shared-decisions';

/**
 * Jira app properties: key-value storage owned by this app on the site. Only the app can read or
 * write them, and the Jira and Confluence installations both reach the same set, which is why
 * decisions are kept here (see storage/shared-decisions.ts). Needs DecisionGraph installed in Jira.
 */
async function fail(res: { status: number; text: () => Promise<string> }, what: string): Promise<never> {
  const detail = (await res.text().catch(() => '')).slice(0, 600);
  console.error(`App property ${what} failed: ${res.status} ${detail}`);
  throw new JiraError(
    res.status === 401 || res.status === 403 || res.status === 404
      ? 'DecisionGraph could not reach its Jira data. Make sure the app is installed in Jira on this site.'
      : 'DecisionGraph could not reach its Jira data. Please try again.',
    res.status,
  );
}

export const jiraAppProperties: SharedProperties = {
  async listKeys() {
    const res = await api.asApp().requestJira(route`/rest/forge/1/app/properties`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return fail(res, 'list');
    const body = (await res.json()) as { keys?: { key: string }[] };
    return (body.keys ?? []).map((k) => k.key);
  },
  async get(key) {
    const res = await api.asApp().requestJira(route`/rest/forge/1/app/properties/${key}`, { headers: { Accept: 'application/json' } });
    if (res.status === 404) {
      // 404 means "no such key" only when the body says so; otherwise the app is not reachable.
      const text = await res.text().catch(() => '');
      if (/not\s*found|does not exist|no property/i.test(text) || !text) return null;
      console.error(`App property get failed: 404 ${text.slice(0, 200)}`);
      throw new JiraError('DecisionGraph could not reach its Jira data. Make sure the app is installed in Jira on this site.', 404);
    }
    if (!res.ok) return fail(res, 'get');
    const body = (await res.json()) as { value?: unknown };
    return body.value ?? null;
  },
  async put(key, value) {
    const send = () =>
      api.asApp().requestJira(route`/rest/forge/1/app/properties/${key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(value),
      });
    let res = await send();
    // Two requests creating the same new key at once: Jira's insert loses the race with a 500.
    // The key exists by then, so a retry is a plain update.
    for (let attempt = 1; res.status >= 500 && attempt <= 2; attempt++) {
      await new Promise((r) => setTimeout(r, 150 * attempt));
      res = await send();
    }
    if (!res.ok) return fail(res, 'put');
  },
  async remove(key) {
    const res = await api.asApp().requestJira(route`/rest/forge/1/app/properties/${key}`, { method: 'DELETE' });
    if (res.status === 404) return;
    if (!res.ok) return fail(res, 'delete');
  },
};
