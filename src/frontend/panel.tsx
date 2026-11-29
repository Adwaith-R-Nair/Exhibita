import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Link,
  Lozenge,
  ProgressBar,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Tooltip,
} from '@forge/react';
import { realtime, rovo } from '@forge/bridge';
import { formatAmount } from '../core/money';
import { call } from './call';
import type { Finding } from '../core/challenge/challenge';
import { COPY_CHANGED_MESSAGE, UNTRUSTED_RECORD_MESSAGE } from '../core/record';
import { describeState, KIND_LABEL } from '../core/rubric/states';
import type { CheckResult, Dispute, Evaluation, EvidenceItem, Recommendation } from '../core/types';

interface Verdict {
  recommendation: Recommendation;
  why: string;
  canSubmit: boolean;
  changed: boolean;
}

type PanelState =
  | { state: 'no-issue' }
  | { state: 'not-a-dispute'; issueKey: string }
  | { state: 'unverified'; issueKey: string }
  | {
      state: 'ready';
      issueKey: string;
      issueId: string | null;
      copyChanged: boolean;
      dispute: Dispute;
      evidence: EvidenceItem[];
      collectedAt: string | null;
      evaluation: Evaluation;
      findings: Finding[];
      verdict: Verdict;
      linkedIncident: string | null;
      pageUrl: string | null;
      pack: { url: string | null; builtAt: string; matches: boolean } | null;
    };

const VERDICT = {
  fight: { text: 'Fight', appearance: 'success' },
  accept: { text: 'Accept', appearance: 'removed' },
  investigate: { text: 'Investigate', appearance: 'moved' },
} as const;

const STATUS = {
  met: { text: 'Met', appearance: 'success' },
  conceded: { text: 'Customer is right', appearance: 'removed' },
  contradicted: { text: 'Conflicting', appearance: 'moved' },
  failed: { text: 'Against us', appearance: 'removed' },
  missing: { text: 'Missing', appearance: 'default' },
} as const;

const SEVERITY = {
  decisive: { text: 'Decisive', appearance: 'removed' },
  weakens: { text: 'Weakens', appearance: 'moved' },
  note: { text: 'Note', appearance: 'default' },
} as const;

/** What the collector is reading, as the panel says it while evidence arrives. */
const STAGE_TEXT: Record<string, string> = {
  order: 'Read the order and payment records',
  tickets: 'Read the customer\'s support tickets',
  refunds: 'Read our refund records',
  settlements: 'Checked our refunds against the processor',
  incidents: 'Read incidents and deploys',
  policies: 'Read the policies',
};

const EVIDENCE_CHANNEL = 'exhibita-evidence';

const EVIDENCE_LABEL: Record<string, string> = {
  delivery: 'Delivery',
  'delivery-signature': 'Signature at delivery',
  'customer-message': 'Customer message',
  refund: 'Refund',
  policy: 'Policy',
  'product-description': 'Product description',
  'order-pair': 'Charges on the order',
  incident: 'Incident',
  deploy: 'Deploy',
  '3ds': '3-D Secure',
  avs: 'Address check',
  cvv: 'Security code check',
  'prior-orders': 'Earlier orders',
  cancellation: 'Cancellation',
};

/** Exhibit letters: A to Z, then AA, AB and so on. */
const letter = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : letter(Math.floor(i / 26) - 1) + letter(i % 26));

const money = (d: Dispute) => formatAmount(d.amount, d.currency);
const day = (iso: string) => iso.slice(0, 10);

function Exhibit({ item, index }: { item: EvidenceItem; index: number }) {
  // Confluence page ids mean nothing to a reader; Jira keys and table rows do.
  const name = item.source.kind === 'confluence' && item.source.title ? item.source.title : item.source.key;
  const source = `${name}${item.meta?.version ? ` (${item.meta.version})` : ''}`;
  return (
    <Stack space="space.025">
      <Inline space="space.100" alignBlock="center">
        <Text weight="bold">Exhibit {letter(index)}</Text>
        <Text>
          {EVIDENCE_LABEL[item.type] ?? item.type}: {describeState(item.state)}
        </Text>
        <Lozenge appearance={item.kind === 'inference' ? 'new' : 'default'}>{KIND_LABEL[item.kind]}</Lozenge>
      </Inline>
      {item.meta?.quote && <Text>"{item.meta.quote}"</Text>}
      <Inline space="space.100">
        {item.source.url ? <Link href={item.source.url} openNewTab>{source}</Link> : <Text color="color.text.subtle">{source}</Text>}
        <Text color="color.text.subtlest">{day(item.at)}</Text>
      </Inline>
    </Stack>
  );
}

function Requirement({ check, exhibitOf }: { check: CheckResult; exhibitOf: (e: EvidenceItem) => string | null }) {
  const s = STATUS[check.status];
  const cited = [check.evidence, ...check.contradictions].filter((e): e is EvidenceItem => !!e).map(exhibitOf).filter(Boolean);
  return (
    <Inline space="space.100" alignBlock="center">
      <Lozenge appearance={s.appearance}>{s.text}</Lozenge>
      <Tooltip content={check.rule}>
        <Text>
          {check.label}
          {check.required ? '' : ' (supporting)'}
        </Text>
      </Tooltip>
      {cited.length > 0 && <Text color="color.text.subtlest">Exhibit {[...new Set(cited)].join(', ')}</Text>}
    </Inline>
  );
}

function App() {
  const [data, setData] = useState<PanelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  // Rovo is optional: the chat buttons appear only where Rovo is enabled (spec 9, graceful degradation).
  const [rovoOn, setRovoOn] = useState(false);
  const [confirmPack, setConfirmPack] = useState(false);
  const [packNote, setPackNote] = useState<string | null>(null);

  const buildPack = async () => {
    setConfirmPack(false);
    setBusy(true);
    setPackNote(null);
    try {
      const r = await call<{ result: { ok: boolean; reason?: string }; view: PanelState }>('buildPack');
      setData(r.view);
      if (!r.result.ok) setPackNote(r.result.reason ?? 'The pack could not be built.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    rovo.isEnabled().then(setRovoOn).catch(() => setRovoOn(false));
  }, []);

  const askRovo = (prompt: string) =>
    rovo.open({ type: 'forge', agentKey: 'exhibita-analyst', agentName: 'Exhibita Analyst', prompt }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  const issueId = data?.state === 'ready' ? data.issueId : null;

  useEffect(() => {
    call<PanelState>('getEvaluation')
      .then(setData)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  // Evidence arrives source by source; refresh as each one lands (spec 5.3).
  useEffect(() => {
    if (!issueId) return;
    const sub = realtime.subscribeGlobal(EVIDENCE_CHANNEL, (message: string | Record<string, unknown>) => {
      let event: { issueId?: string; stage?: string } = {};
      try {
        event = (typeof message === 'string' ? JSON.parse(message) : message) as typeof event;
      } catch {
        return;
      }
      if (event.issueId !== issueId) return;
      setStage(event.stage === 'done' ? null : (event.stage ?? null));
      call<PanelState>('getEvaluation').then(setData).catch(() => undefined);
    });
    return () => {
      void sub.then((s) => s.unsubscribe());
    };
  }, [issueId]);

  const collectAgain = async () => {
    setBusy(true);
    setError(null);
    try {
      setData(await call<PanelState>('collectAgain'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (error) {
    return (
      <SectionMessage appearance="error" title="Exhibita couldn't load this dispute">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }
  if (!data) return <Spinner label="Checking the evidence" />;
  if (data.state === 'unverified') {
    return (
      <SectionMessage appearance="error" title="Exhibita can't trust this record">
        <Text>{UNTRUSTED_RECORD_MESSAGE.unverified} Submission is blocked.</Text>
      </SectionMessage>
    );
  }
  if (data.state !== 'ready') {
    return <Text>This work item isn't an Exhibita dispute. Disputes arrive through the dispute webhook.</Text>;
  }

  const { dispute, evaluation, verdict, evidence, findings } = data;
  const shown = VERDICT[verdict.recommendation];
  const required = evaluation.checks.filter((c) => c.required);
  const supporting = evaluation.checks.filter((c) => !c.required);
  const exhibitOf = (e: EvidenceItem) => {
    const i = evidence.findIndex((x) => x.id === e.id);
    return i < 0 ? null : letter(i);
  };
  const against = findings.filter((f) => f.severity !== 'note');
  const notes = findings.filter((f) => f.severity === 'note');

  return (
    <Stack space="space.200">
      {(stage || !data.collectedAt) && (
        <SectionMessage appearance="information" title="Collecting evidence">
          <Text>
            {stage
              ? `${STAGE_TEXT[stage] ?? stage}. More sources to come.`
              : 'Not every source has been read yet, or one failed. Submission stays blocked until collection finishes; use "Collect evidence again" if this persists.'}
          </Text>
        </SectionMessage>
      )}
      {data.copyChanged && (
        <SectionMessage appearance="warning" title="Record edited outside Exhibita">
          <Text>{COPY_CHANGED_MESSAGE}</Text>
        </SectionMessage>
      )}

      <Stack space="space.050">
        <Inline space="space.100" alignBlock="center">
          <Lozenge appearance={shown.appearance} isBold>
            {shown.text}
          </Lozenge>
          <Text weight="bold">
            {money(dispute)} · {evaluation.reasonLabel ?? dispute.processorReason}
          </Text>
          {evaluation.reasonCode && <Text color="color.text.subtlest">{evaluation.reasonCode}</Text>}
        </Inline>
        <Text>{verdict.why}</Text>
      </Stack>

      {verdict.changed && (
        <SectionMessage appearance={verdict.recommendation === 'accept' ? 'discovery' : 'warning'} title={`Changed from ${VERDICT[evaluation.recommendation].text} to ${shown.text}`}>
          <Text>
            The checklist alone said {VERDICT[evaluation.recommendation].text.toLowerCase()}. The challenge found the case against us below.
          </Text>
        </SectionMessage>
      )}

      {evaluation.supported && (
        <Stack space="space.050">
          <Text>
            Evidence coverage: {evaluation.coverage.met} of {evaluation.coverage.total} required ({evaluation.coverage.label})
          </Text>
          <ProgressBar
            value={evaluation.coverage.total === 0 ? 0 : evaluation.coverage.met / evaluation.coverage.total}
            appearance={verdict.canSubmit ? 'success' : 'default'}
            ariaLabel="Evidence coverage"
          />
        </Stack>
      )}

      {!verdict.canSubmit && verdict.recommendation !== 'accept' && (
        <SectionMessage appearance="warning" title="Submit to network is blocked">
          <Text>
            {evaluation.blockers.length > 0 ? `Add: ${evaluation.blockers.join('; ')}` : `Resolve first: ${against.map((f) => f.title).join('; ') || verdict.why}`}
          </Text>
        </SectionMessage>
      )}

      {data.pack && (
        <SectionMessage appearance={data.pack.matches ? 'success' : 'warning'} title={data.pack.matches ? 'Defense pack ready' : 'Evidence changed since the defense pack'}>
          <Text>
            {data.pack.url ? <Link href={data.pack.url}>Open the defense pack</Link> : 'Defense pack'} built {data.pack.builtAt.slice(0, 16).replace('T', ' ')} UTC.{' '}
            {data.pack.matches
              ? 'Its fingerprint still matches the evidence.'
              : 'Its fingerprint no longer matches the evidence, so it may be out of date. Build a new one before submitting.'}
          </Text>
        </SectionMessage>
      )}
      {verdict.canSubmit && (!data.pack || !data.pack.matches) && (
        <Box>
          {confirmPack ? (
            <SectionMessage appearance="information" title="Build the defense pack?">
              <Text>Creates a Confluence page with every exhibit numbered and sourced and a fingerprint of the evidence, links it on this work item, and adds a comment.</Text>
              <Inline space="space.100">
                <Button appearance="primary" onClick={buildPack}>
                  Build it
                </Button>
                <Button appearance="subtle" onClick={() => setConfirmPack(false)}>
                  Cancel
                </Button>
              </Inline>
            </SectionMessage>
          ) : (
            <Button appearance="primary" isDisabled={busy} onClick={() => setConfirmPack(true)}>
              Build the defense pack
            </Button>
          )}
        </Box>
      )}
      {packNote && (
        <SectionMessage appearance="warning">
          <Text>{packNote}</Text>
        </SectionMessage>
      )}

      {rovoOn && (
        <Inline space="space.100" shouldWrap>
          <Button
            onClick={() =>
              askRovo(`Argue the cardholder's side of ${data.issueKey} as their bank would, using the case against us, then say what we would need to rebut each point.`)
            }
          >
            Ask Rovo to argue the cardholder's side
          </Button>
          <Button appearance="subtle" onClick={() => askRovo(`Explain Exhibita's recommendation for ${data.issueKey}, citing each exhibit.`)}>
            Ask Rovo to explain this recommendation
          </Button>
        </Inline>
      )}

      {data.linkedIncident && (
        <SectionMessage appearance="information" title={`Linked to ${data.linkedIncident}`}>
          <Text>
            An explicit link names {data.linkedIncident} as the cause.{' '}
            {data.pageUrl ? <Link href={`${data.pageUrl}/incidents`}>See every dispute and customer it affected</Link> : 'See the Exhibita page under Apps.'}
          </Text>
        </SectionMessage>
      )}

      <Box>
        <Heading size="xsmall">Required</Heading>
        <Stack space="space.075">
          {required.map((c) => (
            <Requirement key={c.id} check={c} exhibitOf={exhibitOf} />
          ))}
        </Stack>
      </Box>
      {supporting.length > 0 && (
        <Box>
          <Heading size="xsmall">Supporting</Heading>
          <Stack space="space.075">
            {supporting.map((c) => (
              <Requirement key={c.id} check={c} exhibitOf={exhibitOf} />
            ))}
          </Stack>
        </Box>
      )}

      {against.length > 0 && (
        <Box>
          <Heading size="xsmall">Case against us</Heading>
          <Stack space="space.100">
            {against.map((f, i) => (
              <Stack key={`${f.rule}-${i}`} space="space.025">
                <Inline space="space.100" alignBlock="center">
                  <Lozenge appearance={SEVERITY[f.severity].appearance}>{SEVERITY[f.severity].text}</Lozenge>
                  <Text weight="bold">{f.title}</Text>
                </Inline>
                <Text>{f.detail}</Text>
                {f.evidence.length > 0 && <Text color="color.text.subtlest">Exhibit {f.evidence.map(exhibitOf).filter(Boolean).join(', ')}</Text>}
              </Stack>
            ))}
          </Stack>
        </Box>
      )}

      <Box>
        <Heading size="xsmall">Exhibits</Heading>
        {evidence.length === 0 ? (
          <Text>No evidence collected yet. Exhibita never invents evidence; missing items stay missing.</Text>
        ) : (
          <Stack space="space.150">
            {evidence.map((e, i) => (
              <Exhibit key={e.id} item={e} index={i} />
            ))}
          </Stack>
        )}
      </Box>

      {notes.length > 0 && (
        <Stack space="space.050">
          {notes.map((f, i) => (
            <Text key={`${f.rule}-${i}`} color="color.text.subtle">
              Note: {f.detail}
            </Text>
          ))}
        </Stack>
      )}

      <Inline space="space.100" alignBlock="center">
        <Button onClick={collectAgain} isDisabled={busy}>
          {busy ? 'Collecting evidence…' : 'Collect evidence again'}
        </Button>
        {data.collectedAt && <Text color="color.text.subtlest">Last collected {data.collectedAt.slice(0, 16).replace('T', ' ')} UTC</Text>}
      </Inline>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
