import React, { useState } from 'react';
import ForgeReconciler, { Button, Inline, Stack, Text, useProductContext } from '@forge/react';
import type { Decision } from '../domain/types';
import { DecisionForm } from './decision-form';
import { AffectedWork, OwnerActions, TrialPanel } from './impact';
import { DecisionSummary, ErrorBox, Loading, useResolver } from './shared';

interface PageData {
  me: string;
  pageId: string;
  decisions: Decision[];
  suggestedOwner: string;
  isAdmin: boolean;
}

function App() {
  const context = useProductContext();
  const { loading, data, error, reload } = useResolver<PageData>('pageDecisions');
  const [mode, setMode] = useState<{ kind: 'view' } | { kind: 'new' } | { kind: 'supersede'; d: Decision }>({ kind: 'view' });

  if (loading && !data) return <Loading what="decision record" />;
  if (error) return <ErrorBox error={error} onRetry={() => void reload()} />;
  if (!data) return null;

  const siteUrl = (context as { siteUrl?: string } | undefined)?.siteUrl;
  const sourceUrl = siteUrl ? `${siteUrl}/wiki/pages/viewpage.action?pageId=${data.pageId}` : undefined;
  const done = () => {
    setMode({ kind: 'view' });
    void reload();
  };

  if (mode.kind !== 'view') {
    return (
      <DecisionForm
        title={mode.kind === 'new' ? 'Record a decision from this page' : `Supersede "${mode.d.title}"`}
        me={data.me}
        defaultOwner={mode.kind === 'supersede' ? mode.d.ownerAccountId : data.suggestedOwner}
        sourcePageId={data.pageId}
        sourceUrl={sourceUrl}
        supersedes={mode.kind === 'supersede' ? mode.d : undefined}
        onDone={done}
        onCancel={() => setMode({ kind: 'view' })}
      />
    );
  }

  const live = data.decisions.filter((d) => d.status === 'accepted' || d.status === 'proposed');
  const past = data.decisions.filter((d) => d.status !== 'accepted' && d.status !== 'proposed');

  return (
    <Stack space="space.150">
      <Inline spread="space-between" alignBlock="center">
        <Text weight="bold">Decision record</Text>
        <Button appearance="primary" onClick={() => setMode({ kind: 'new' })}>Record a decision</Button>
      </Inline>
      {live.length === 0 ? <Text>No decisions recorded on this page yet. Record one so Jira work and agents stay consistent with it.</Text> : null}
      {live.map((d) => (
        <Stack key={d.id} space="space.075">
          <DecisionSummary d={d} />
          <OwnerActions d={d} me={data.me} isAdmin={data.isAdmin} onChange={reload} onSupersede={() => setMode({ kind: 'supersede', d })} />
          {d.status === 'accepted' && d.trialUntil && Date.parse(d.trialUntil) > Date.now() ? (
            <TrialPanel decisionId={d.id} isOwner={d.ownerAccountId === data.me} onEnforced={reload} />
          ) : null}
          {d.status === 'accepted' ? <AffectedWork decisionId={d.id} /> : null}
        </Stack>
      ))}
      {past.length ? <Text size="small">History: {past.map((d) => `${d.title} (${d.status})`).join(' · ')}</Text> : null}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
