import React, { useState } from 'react';
import ForgeReconciler, {
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Link,
  SectionMessage,
  Stack,
  Text,
  TextArea,
  User,
  Lozenge,
} from '@forge/react';
import type { CheckResult, Decision, DecisionException, Violation } from '../domain/types';
import type { PathOverride } from '../domain/graph';
import type { Conflict } from '../storage/store';
import type { TeamRef } from '../adapters/teamwork-graph';
import { ActorLine, call, DecisionSummary, ErrorBox, Loading, RequestNote, useResolver, VerdictLozenge } from './shared';

interface PanelData {
  me: string;
  issueKey: string;
  result: CheckResult;
  applicable: Decision[];
  conflicts: Conflict[];
  conflictActions: Record<string, { uphold: boolean; grantException: boolean; withdraw: boolean; needsIndependentApproval: boolean }>;
  exceptions: DecisionException[];
  overrides: PathOverride[];
  ownerTeams: Record<string, TeamRef[]>;
}

/** Why a linked decision applies here, and what the owner or anyone else can do about the link. */
function LinkControls({ v, issueKey, me, override, onChange }: { v: Violation; issueKey: string; me: string; override?: PathOverride; onChange: () => void }) {
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string>();
  const isOwner = v.ownerAccountId === me;
  const set = async (state: string) => {
    const r = await call('setPathOverride', { decisionId: v.decisionId, issueKey, state, note });
    if (!r.ok) return setError(r.error);
    setOpen(false);
    setNote('');
    onChange();
  };
  return (
    <Stack space="space.075">
      <Text size="small">Applies via {v.path?.join(' → ')}</Text>
      {v.capped ? <Text size="small">Warning only: this link was found automatically and the owner hasn't confirmed it.</Text> : null}
      {override?.state === 'confirmed' ? <Text size="small">Link confirmed by the decision owner.</Text> : null}
      {override?.state === 'reported' ? <Text size="small">Reported as not relevant: {override.note}</Text> : null}
      {error ? <Text color="color.text.danger">{error}</Text> : null}
      {isOwner ? (
        <ButtonGroup>
          {override?.state !== 'confirmed' ? (
            <Button appearance="subtle" onClick={() => set('confirmed')}>Confirm link (may block)</Button>
          ) : null}
          <Button appearance="subtle" onClick={() => set('excluded')}>Doesn't apply to this issue</Button>
        </ButtonGroup>
      ) : open ? (
        <Stack space="space.050">
          <TextArea placeholder="Why doesn't this decision belong on this issue?" value={note} onChange={(e) => setNote(e.target.value)} />
          <ButtonGroup>
            <Button isDisabled={!note.trim()} onClick={() => set('reported')}>Tell the owner</Button>
            <Button appearance="subtle" onClick={() => setOpen(false)}>Cancel</Button>
          </ButtonGroup>
        </Stack>
      ) : (
        <Button appearance="subtle" onClick={() => setOpen(true)}>Not relevant?</Button>
      )}
    </Stack>
  );
}

function ConflictCard({ c, d, actions, onChange }: { c: Conflict; d?: Decision; actions?: PanelData['conflictActions'][string]; onChange: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const canResolve = actions?.uphold || actions?.grantException;

  async function act(fn: string, payload: Record<string, unknown>) {
    setBusy(true);
    setError(undefined);
    const r = await call(fn, payload);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setNote('');
    onChange();
  }

  return (
    <SectionMessage appearance={c.status === 'open' ? 'warning' : 'information'} title={`Conflict with "${d?.title ?? c.decisionId}"`}>
      <Stack space="space.100">
        <Text>{c.message}</Text>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge>{c.status}</Lozenge>
          <ActorLine prefix="Raised by" type={c.actorType} name={c.actorName} accountId={c.actorAccountId} />
        </Inline>
        {c.requestNote ? <RequestNote label="Exception request" note={c.requestNote} /> : null}
        {c.resolutionNote ? <Text size="small">Owner note: {c.resolutionNote}</Text> : null}
        {error ? <Text color="color.text.danger">{error}</Text> : null}
        {c.status === 'open' ? (
          <Stack space="space.100">
            {c.pendingGrant ? (
              <Text size="small">An exception approval is being recorded. Its approver can retry to finish.</Text>
            ) : (
              <TextArea
                placeholder={canResolve ? 'Note to the team (required to grant an exception)' : 'Why is an exception needed?'}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            )}
            <ButtonGroup>
              {actions?.uphold ? (
                <Button appearance="primary" isDisabled={busy} onClick={() => act('resolveConflict', { conflictId: c.id, resolution: 'uphold', note })}>
                  Uphold decision
                </Button>
              ) : null}
              {actions?.grantException ? (
                <Button isDisabled={busy || (!c.pendingGrant && !note.trim())} onClick={() => act('resolveConflict', { conflictId: c.id, resolution: 'grant_exception', note: c.pendingGrant?.exception.reason ?? note })}>
                  {c.pendingGrant ? 'Finish recording exception' : 'Grant exception for this issue'}
                </Button>
              ) : null}
              {!canResolve && !c.pendingGrant ? (
                <Button appearance="primary" isDisabled={busy || !note.trim()} onClick={() => act('requestException', { conflictId: c.id, note })}>
                  Ask owner for an exception
                </Button>
              ) : null}
              {actions?.withdraw ? (
                <Button appearance="subtle" isDisabled={busy} onClick={() => act('resolveConflict', { conflictId: c.id, resolution: 'withdraw', note })}>
                  I changed the plan
                </Button>
              ) : null}
            </ButtonGroup>
            {actions?.needsIndependentApproval && !actions.grantException ? <Text size="small">An independent Jira administrator must grant this exception.</Text> : null}
          </Stack>
        ) : null}
      </Stack>
    </SectionMessage>
  );
}

/** One compact row per applicable decision; expands to the full card. */
function ApplicableRow({ d }: { d: Decision }) {
  const [open, setOpen] = useState(false);
  const trial = Boolean(d.trialUntil && Date.parse(d.trialUntil) > Date.now());
  return (
    <Stack space="space.075">
      <Inline space="space.100" alignBlock="center" spread="space-between">
        <Button appearance="subtle" onClick={() => setOpen((o) => !o)}>
          {d.title}
        </Button>
        {trial ? (
          <Lozenge appearance="new">trial run</Lozenge>
        ) : (
          <Lozenge appearance={d.enforcement === 'block' ? 'removed' : 'moved'}>{d.enforcement}</Lozenge>
        )}
      </Inline>
      {open ? <DecisionSummary d={d} /> : null}
    </Stack>
  );
}

function App() {
  const { loading, data, error, reload } = useResolver<PanelData>('issuePanel');
  if (loading && !data) return <Loading what="decisions" />;
  if (error) return <ErrorBox error={error} onRetry={() => void reload()} />;
  if (!data) return null;

  const byId = new Map(data.applicable.map((d) => [d.id, d]));
  const open = data.conflicts.filter((c) => c.status === 'open');
  const { result } = data;

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" spread="space-between">
        <Inline space="space.100" alignBlock="center">
          <VerdictLozenge verdict={result.verdict} />
          <Text>
            {data.applicable.length} decision{data.applicable.length === 1 ? '' : 's'} apply to this work
          </Text>
        </Inline>
        <Button appearance="subtle" onClick={reload}>
          Recheck
        </Button>
      </Inline>

      {result.violations.map((v) => (
        <SectionMessage key={`${v.decisionId}-${v.constraintId}`} appearance={v.enforcement === 'block' ? 'error' : 'warning'} title={v.decisionTitle}>
          <Stack space="space.075">
            <Text>{v.message}</Text>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text size="small">Owner:</Text>
              <User accountId={v.ownerAccountId} />
              {(data.ownerTeams[v.ownerAccountId] ?? []).slice(0, 2).map((t) => (
                <Lozenge key={t.id}>{t.name}</Lozenge>
              ))}
              {v.sourceUrl ? (
                <Link href={v.sourceUrl} openNewTab>
                  Read the decision
                </Link>
              ) : null}
            </Inline>
            {v.via === 'connected' ? (
              <LinkControls v={v} issueKey={data.issueKey} me={data.me} override={data.overrides.find((o) => o.decisionId === v.decisionId)} onChange={reload} />
            ) : null}
          </Stack>
        </SectionMessage>
      ))}

      {result.graphStale ? (
        <SectionMessage appearance="information">
          <Text>Link data is being refreshed, so decisions that apply through linked pages are paused for now.</Text>
        </SectionMessage>
      ) : null}

      {result.shadow.length ? (
        <SectionMessage appearance="discovery" title="Trial run">
          <Text>
            {[...new Set(result.shadow.map((v) => v.decisionTitle))].join(', ')} would flag this work once enforced. Nothing is blocked during the trial.
          </Text>
        </SectionMessage>
      ) : null}

      {result.waived.length ? (
        <SectionMessage appearance="information" title="Covered by an exception">
          <Text>
            {result.waived.length} conflict{result.waived.length === 1 ? ' is' : 's are'} allowed here by the decision owner.
          </Text>
        </SectionMessage>
      ) : null}

      {open.length ? <Heading size="xsmall">Waiting on the owner</Heading> : null}
      {open.map((c) => (
        <ConflictCard key={c.id} c={c} d={byId.get(c.decisionId)} actions={data.conflictActions[c.id]} onChange={reload} />
      ))}

      {data.applicable.length ? <Heading size="xsmall">Decisions that apply</Heading> : null}
      {data.applicable.map((d) => (
        <ApplicableRow key={d.id} d={d} />
      ))}
      {data.applicable.length === 0 ? (
        <Text>
          No recorded decisions cover this work yet. Record one with the Decision record macro in Confluence, or in Apps → DecisionGraph.
        </Text>
      ) : null}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
