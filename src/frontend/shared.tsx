import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { Box, Button, Inline, Link, Lozenge, SectionMessage, Spinner, Stack, Text, User, xcss } from '@forge/react';
import type { Decision, Verdict } from '../domain/types';
import { describeDecisionRules } from '../domain/describe';

export type Result<T> = { ok: true; data: T } | { ok: false; error: string; code: string };

export async function call<T>(fn: string, payload: Record<string, unknown> = {}): Promise<Result<T>> {
  try {
    const r = await invoke<Result<T>>(fn, payload);
    // invoke only wraps the body when request metadata is asked for; we never ask, but stay safe.
    return r && typeof r === 'object' && 'ok' in r ? r : (r as { body: Result<T> }).body;
  } catch {
    return { ok: false, error: 'Could not reach DecisionGraph. Refresh and try again.', code: 'NETWORK' };
  }
}

/** A page load that gets no answer in this time is retried once, then reported. */
const LOAD_TIMEOUT_MS = 15_000;

/**
 * Like call, for loading data only. A call that the browser never delivers would otherwise leave
 * the page on its spinner for good. Repeating a load is safe; never use this for changes.
 */
async function load<T>(fn: string, payload: Record<string, unknown>): Promise<Result<T>> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), LOAD_TIMEOUT_MS);
    });
    const r = await Promise.race([call<T>(fn, payload), late]);
    clearTimeout(timer);
    if (r) return r;
  }
  return { ok: false, error: 'DecisionGraph did not answer. Try again, or refresh the page.', code: 'TIMEOUT' };
}

/** Load data from a resolver with loading, error and reload state. */
export function useResolver<T>(fn: string, payload: Record<string, unknown> = {}) {
  const [state, setState] = useState<{ loading: boolean; data?: T; error?: string }>({ loading: true });
  const key = JSON.stringify(payload);
  const reload = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }));
    const r = await load<T>(fn, JSON.parse(key));
    setState(r.ok ? { loading: false, data: r.data } : { loading: false, error: r.error });
  }, [fn, key]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { ...state, reload };
}

export function Loading({ what }: { what: string }) {
  return (
    <Inline space="space.100" alignBlock="center">
      <Spinner size="small" label={`Loading ${what}`} />
      <Text>Loading {what}…</Text>
    </Inline>
  );
}

export function ErrorBox({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <SectionMessage appearance="error" title="Something went wrong">
      <Text>{error}</Text>
      {onRetry ? <Button onClick={onRetry}>Try again</Button> : null}
    </SectionMessage>
  );
}

const VERDICT: Record<Verdict, { appearance: 'success' | 'moved' | 'removed'; label: string }> = {
  allow: { appearance: 'success', label: 'Clear' },
  warn: { appearance: 'moved', label: 'Conflicts' },
  block: { appearance: 'removed', label: 'Blocked' },
};

export function VerdictLozenge({ verdict }: { verdict: Verdict }) {
  const v = VERDICT[verdict];
  return (
    <Lozenge appearance={v.appearance} isBold>
      {v.label}
    </Lozenge>
  );
}

const STATUS_APPEARANCE: Record<Decision['status'], 'success' | 'inprogress' | 'default' | 'removed' | 'moved'> = {
  accepted: 'success',
  proposed: 'inprogress',
  superseded: 'default',
  deprecated: 'default',
  rejected: 'removed',
};

export function StatusLozenge({ status }: { status: Decision['status'] }) {
  return <Lozenge appearance={STATUS_APPEARANCE[status]}>{status}</Lozenge>;
}

const card = xcss({
  padding: 'space.150',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
});

export function DecisionSummary({ d }: { d: Decision }) {
  return (
    <Box xcss={card}>
      <Stack space="space.075">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text weight="bold">{d.title}</Text>
          <StatusLozenge status={d.status} />
          <Lozenge appearance={d.enforcement === 'block' ? 'removed' : 'moved'}>{d.enforcement}</Lozenge>
          {d.status === 'accepted' && d.trialUntil && Date.parse(d.trialUntil) > Date.now() ? (
            <Lozenge appearance="new">Trial run until {d.trialUntil.slice(0, 10)}</Lozenge>
          ) : null}
        </Inline>
        <Text>{d.statement}</Text>
        {d.rationale ? <Text size="small">Why: {d.rationale}</Text> : null}
        {d.agentPolicy === 'require_human' ? (
          <Text size="small" color="color.text.subtle">
            • Agents and automations always need a person to approve conflicting work.
          </Text>
        ) : null}
        {d.reviewBy ? (
          <Text size="small" color={Date.parse(d.reviewBy) <= Date.now() ? 'color.text.warning' : 'color.text.subtle'}>
            {Date.parse(d.reviewBy) <= Date.now() ? 'Due for review since' : 'Review by'} {d.reviewBy.slice(0, 10)}
            {d.revisitIf ? ` · Revisit if ${d.revisitIf}` : ''}
          </Text>
        ) : d.revisitIf ? (
          <Text size="small" color="color.text.subtle">
            Revisit if {d.revisitIf}
          </Text>
        ) : null}
        {describeDecisionRules(d).map((line, i) => (
          <Text key={i} size="small" color="color.text.subtle">
            • {line}
          </Text>
        ))}
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text size="small">Owner:</Text>
          <User accountId={d.ownerAccountId} />
          {d.sourceUrl ? <Link href={d.sourceUrl} openNewTab>Source</Link> : null}
        </Inline>
      </Stack>
    </Box>
  );
}

/** An exception request, with the requester shown by name. Notes are stored as "reason (requested by <account id>)". */
export function RequestNote({ label, note }: { label: string; note: string }) {
  const m = /^([\s\S]*) \(requested by ([^\s()]+)\)$/.exec(note);
  return (
    <Stack space="space.050">
      <Text size="small">
        {label}: {m ? m[1] : note}
      </Text>
      {m ? (
        <Inline space="space.100" alignBlock="center">
          <Text size="small">Requested by</Text>
          <User accountId={m[2]} />
        </Inline>
      ) : null}
    </Stack>
  );
}

/** The viewer's locale, so date pickers read the same way as the dates shown in tables. */
export const LOCALE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return 'en-US';
  }
})();

const ACTOR: Record<string, string> = { human: 'Person', rovo_agent: 'Rovo agent', mcp_client: 'MCP client', automation: 'Automation', system: 'DecisionGraph' };
const ACTION: Record<string, string> = { create: 'Create', update: 'Edit', transition: 'Move', proposal: 'Plan check' };
export const actorLabel = (type: string, name?: string) => name || ACTOR[type] || type.replace(/_/g, ' ');
export const actionLabel = (type: string) => ACTION[type] ?? type;

/** "From Othniel Obasi" for a person; "From Rovo agent for Othniel Obasi" for an agent acting for someone. */
export function ActorLine({ prefix, type, name, accountId }: { prefix: string; type: string; name?: string; accountId?: string }) {
  const lead = type === 'human' ? prefix : `${prefix} ${actorLabel(type, name)}${accountId ? ' for' : ''}`;
  return (
    <>
      <Text size="small">{lead}</Text>
      {accountId ? <User accountId={accountId} /> : null}
    </>
  );
}

export const commaList = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);
