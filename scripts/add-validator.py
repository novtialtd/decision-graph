"""Attach the DecisionGraph workflow validator to one transition of a company-managed project's workflow.

Usage (credentials from .secrets/jira.env, never printed):
  python -I scripts/add-validator.py <site> <projectKey> "<transition name>"
  python -I scripts/add-validator.py one-atlas-ormi.atlassian.net MOBL "In Progress"

Uses Jira's workflow REST API: reads the project's workflow, finds DecisionGraph's Forge rule in
/workflows/capabilities, adds it to the transition (idempotent) and saves with /workflows/update.
"""
import base64
import json
import pathlib
import sys
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent


def creds():
    env = {}
    for line in (ROOT / '.secrets' / 'jira.env').read_text(encoding='utf-8').splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            env[k.strip()] = v.strip()
    return base64.b64encode(f"{env['JIRA_EMAIL']}:{env['JIRA_TOKEN']}".encode()).decode()


def call(site, method, path, body=None):
    req = urllib.request.Request(
        f'https://{site}{path}',
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={'Authorization': f'Basic {creds()}', 'Accept': 'application/json', 'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read() or b'null')
    except urllib.error.HTTPError as e:
        sys.exit(f'{method} {path} failed: {e.code} {e.read()[:500].decode(errors="replace")}')


def main():
    site, key, transition = sys.argv[1], sys.argv[2], sys.argv[3]
    project = call(site, 'GET', f'/rest/api/3/project/{key}')
    schemes = call(site, 'GET', f'/rest/api/3/workflowscheme/project?projectId={project["id"]}')['values']
    name = schemes[0]['workflowScheme']['defaultWorkflow']
    data = call(site, 'POST', '/rest/api/3/workflows', {'workflowNames': [name]})
    wf = data['workflows'][0]
    caps = call(site, 'GET', f'/rest/api/3/workflows/capabilities?workflowId={wf["id"]}')
    rule = next((r for r in caps.get('forgeRules', []) if r.get('name') == 'DecisionGraph decision check'), None)
    if not rule:
        sys.exit('DecisionGraph validator not offered for this workflow. Is the app installed in Jira on this site?')
    t = next((t for t in wf['transitions'] if t['name'] == transition), None)
    if not t:
        sys.exit(f'No transition named {transition!r}. Have: {[x["name"] for x in wf["transitions"]]}')
    if any(v.get('parameters', {}).get('key') == rule['id'] for v in t.get('validators', [])):
        print(f'{key}: already on "{transition}" in {name}')
        return
    t.setdefault('validators', []).append({'ruleKey': rule['ruleKey'], 'parameters': {'key': rule['id']}})
    keep = ('id', 'version', 'name', 'description', 'statuses', 'transitions', 'startPointLayout', 'loopedTransitionContainerLayout')
    body = {
        'statuses': [{k: s[k] for k in ('id', 'statusReference', 'name', 'statusCategory', 'description') if k in s} for s in data['statuses']],
        'workflows': [{k: wf[k] for k in keep if k in wf}],
    }
    call(site, 'POST', '/rest/api/3/workflows/update', body)
    print(f'{key}: DecisionGraph check added to "{transition}" in {name}')


if __name__ == '__main__':
    main()
