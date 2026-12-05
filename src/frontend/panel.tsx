import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  ProgressTracker,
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
import { COLLECT_SOURCES, type CollectSource } from '../core/sources/types';
import type { CheckResult, Dispute, Evaluation, EvidenceItem, Recommendation } from '../core/types';

/** What the checklist and Exhibita said after one stage of a collection run (the stageAnswer resolver). */
interface StageAnswer {
  run: string;
  stage: CollectSource;
  checklist: Recommendation;
  supported: boolean;
  coverage: Evaluation['coverage'];
  recommendation: Recommendation;
  why: string;
  changed: boolean;
}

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

/** What the collector just read, as the panel says it while evidence arrives. */
const STAGE_TEXT: Record<CollectSource, string> = {
  order: 'Read the order and payment',
  tickets: "Read the customer's support tickets",
  refunds: 'Read our refund records',
  policies: 'Read the policy in force at purchase',
  settlements: 'Checked whether our refunds reached the card',
  incidents: 'Read linked incidents and deploys',
};

/** Short names for the source tracker, in collection order. */
const STAGE_LABEL: Record<CollectSource, string> = {
  order: 'Order',
  tickets: 'Tickets',
  refunds: 'Refunds',
  policies: 'Policies',
  settlements: 'Processor check',
  incidents: 'Incidents',
};

/** The sources the checklist uses. Until they are all read, its answer would only reflect what has arrived. */
const CHECKLIST_SOURCES: readonly CollectSource[] = ['order', 'tickets', 'refunds', 'policies'];

const EVIDENCE_CHANNEL = 'exhibita-evidence';

const EVIDENCE_LABEL: Record<string, string> = {
  delivery: 'Delivery',
  'delivery-signature': 'Signature at delivery',
  'customer-message': 'Customer message',
  refund: 'Refund record',
  'processor-refund': 'Refund at the processor',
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

// Keeps a short label or lozenge at its full width in a row, so on a narrow page the longer text beside it
// wraps instead of the label being cut to "Re...".
const Keep = ({ children }: { children: React.ReactNode }) => <Box xcss={{ minWidth: 'max-content' }}>{children}</Box>;

function Exhibit({ item, index }: { item: EvidenceItem; index: number }) {
  // Confluence page ids mean nothing to a reader; Jira keys and table rows do.
  const name = item.source.kind === 'confluence' && item.source.title ? item.source.title : item.source.key;
  const source = `${name}${item.meta?.version ? ` (${item.meta.version})` : ''}`;
  // A refund record says what the merchant's system recorded, not that the money arrived: the processor
  // exhibit says that. So a completed state reads as "marked completed".
  const state = describeState(item.state);
  const described = item.type === 'refund' && item.state.startsWith('completed') ? `marked ${state}` : state;
  return (
    <Stack space="space.025">
      <Inline space="space.100" alignBlock="center">
        <Keep>
          <Text weight="bold">Exhibit {letter(index)}</Text>
        </Keep>
        <Text>
          {EVIDENCE_LABEL[item.type] ?? item.type}: {described}
        </Text>
        <Keep>
          <Lozenge appearance={item.kind === 'inference' ? 'new' : 'default'}>{KIND_LABEL[item.kind]}</Lozenge>
        </Keep>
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
      <Keep>
        <Lozenge appearance={s.appearance}>{s.text}</Lozenge>
      </Keep>
      <Tooltip content={check.rule}>
        <Text>
          {check.label}
          {check.required ? '' : ' (supporting)'}
        </Text>
      </Tooltip>
      {cited.length > 0 && (
        <Keep>
          <Text color="color.text.subtlest">Exhibit {[...new Set(cited)].join(', ')}</Text>
        </Keep>
      )}
    </Inline>
  );
}

function App() {
  const [data, setData] = useState<PanelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Collection progress, from the realtime events. The tracker moves as each event arrives. While
  // collecting, the verdict rows show the answer for the latest stage the server has answered for (each
  // event's stage, evaluated on the evidence as it stood then), never an answer from before the click.
  const [collecting, setCollecting] = useState(false);
  const [readStages, setReadStages] = useState<readonly CollectSource[]>([]);
  const [lastStage, setLastStage] = useState<CollectSource | null>(null);
  const [answer, setAnswer] = useState<StageAnswer | null>(null);
  const readRef = useRef<CollectSource[]>([]);
  const runRef = useRef<string | null>(null);
  const requested = useRef(0);
  const applied = useRef(0);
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
      let event: { issueId?: string; stage?: string; run?: string } = {};
      try {
        event = (typeof message === 'string' ? JSON.parse(message) : message) as typeof event;
      } catch {
        return;
      }
      if (event.issueId !== issueId || !event.stage) return;
      const done = event.stage === 'done';
      const stage = (COLLECT_SOURCES as readonly string[]).includes(event.stage) ? (event.stage as CollectSource) : null;
      if (!done && !stage) return;
      if (event.run && event.run !== runRef.current) {
        // A new run: anything read or answered for an earlier one no longer applies.
        runRef.current = event.run;
        readRef.current = [];
        setAnswer(null);
      }
      readRef.current = done ? [...COLLECT_SOURCES] : [...new Set([...readRef.current, stage!])];
      setReadStages(readRef.current);
      setLastStage(stage);
      if (!done) setCollecting(true);
      const at = stage && event.run ? { run: event.run, stage } : undefined;
      // The rows can only answer once every checklist source is in, so only those stages are asked about,
      // and they skip the full view, so nothing else competes with them at the moment that matters.
      const answers = at && CHECKLIST_SOURCES.every((s) => COLLECT_SOURCES.indexOf(s) <= COLLECT_SOURCES.indexOf(at.stage));
      if (at && answers) {
        call<StageAnswer | null>('stageAnswer', at)
          .then((a) => {
            if (!a || a.run !== runRef.current) return;
            setAnswer((prev) => (prev && prev.run === a.run && COLLECT_SOURCES.indexOf(prev.stage) >= COLLECT_SOURCES.indexOf(a.stage) ? prev : a));
          })
          .catch(() => undefined);
      }
      if (answers) return;
      // Earlier stages refresh the exhibits as they arrive; "done" loads the finished record, and only
      // then does the header leave the collecting state, so it never shows a part-way view as final.
      const mine = ++requested.current;
      call<PanelState>('getEvaluation', at)
        .then((view) => {
          if (mine <= applied.current) return;
          applied.current = mine;
          setData(view);
          if (done) setCollecting(false);
        })
        .catch(() => (done ? setCollecting(false) : undefined));
    });
    return () => {
      void sub.then((s) => s.unsubscribe());
    };
  }, [issueId]);

  const collectAgain = async () => {
    setBusy(true);
    setError(null);
    // The record is being read again from the start, so say so at once rather than show the old answer.
    applied.current = ++requested.current;
    runRef.current = null;
    readRef.current = [];
    setReadStages([]);
    setAnswer(null);
    setLastStage(null);
    setCollecting(true);
    try {
      const view = await call<PanelState>('collectAgain');
      applied.current = ++requested.current;
      readRef.current = [...COLLECT_SOURCES];
      setData(view);
      setReadStages(readRef.current);
      setLastStage(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCollecting(false);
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
  const required = evaluation.checks.filter((c) => c.required);
  const supporting = evaluation.checks.filter((c) => !c.required);
  const exhibitOf = (e: EvidenceItem) => {
    const i = evidence.findIndex((x) => x.id === e.id);
    return i < 0 ? null : letter(i);
  };
  const against = findings.filter((f) => f.severity !== 'note');
  const notes = findings.filter((f) => f.severity === 'note');

  // What the header can say. While collecting, both answers wait until every checklist source is in.
  const read = new Set<CollectSource>(collecting ? readStages : data.collectedAt ? COLLECT_SOURCES : []);
  // While collecting, the rows answer only once the server has answered for a stage at or after the last
  // checklist source; until then the honest answer is that the sources are still being read.
  const live = answer && CHECKLIST_SOURCES.every((s) => COLLECT_SOURCES.indexOf(s) <= COLLECT_SOURCES.indexOf(answer.stage)) ? answer : null;
  const answered = !collecting || live !== null;
  const rows = collecting && live
    ? { checklist: live.checklist, supported: live.supported, coverage: live.coverage, recommendation: live.recommendation, why: live.why, changed: live.changed }
    : { checklist: evaluation.recommendation, supported: evaluation.supported, coverage: evaluation.coverage, recommendation: verdict.recommendation, why: verdict.why, changed: verdict.changed };
  const next = COLLECT_SOURCES.find((s) => !read.has(s));
  const tracker = COLLECT_SOURCES.map((s) => ({
    id: s,
    label: STAGE_LABEL[s],
    status: read.has(s) ? ('visited' as const) : collecting && s === next ? ('current' as const) : ('unvisited' as const),
    percentageComplete: read.has(s) ? 100 : 0,
  }));
  const line = collecting && read.size < COLLECT_SOURCES.length
    ? lastStage
      ? `${STAGE_TEXT[lastStage]}.`
      : 'Reading every source again. Submission waits until they are all read.'
    : collecting || data.collectedAt
      ? 'Every source read.'
      : 'Not every source was read. Submission stays blocked; collect the evidence again.';
  const checklist = VERDICT[rows.checklist];
  const final = VERDICT[rows.recommendation];
  const coverage = rows.supported ? `${rows.coverage.met} of ${rows.coverage.total} required met · ${rows.coverage.label}` : 'Reason not covered by a checklist';

  return (
    <Stack space="space.200">
      {data.copyChanged && (
        <SectionMessage appearance="warning" title="Record edited outside Exhibita">
          <Text>{COPY_CHANGED_MESSAGE}</Text>
        </SectionMessage>
      )}

      <Box xcss={{ borderColor: 'color.border', borderStyle: 'solid', borderWidth: 'border.width', borderRadius: 'radius.medium', padding: 'space.200' }}>
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Text weight="bold">
              {money(dispute)} · {evaluation.reasonLabel ?? dispute.processorReason}
            </Text>
            {evaluation.reasonCode && <Text color="color.text.subtlest">{evaluation.reasonCode}</Text>}
          </Inline>
          <Box xcss={{ overflowX: 'hidden' }}>
            <ProgressTracker label="Evidence sources" items={tracker} />
          </Box>
          <Text maxLines={1} color="color.text.subtle">
            {line}
          </Text>
          <Inline space="space.150" alignBlock="center">
            <Box xcss={{ width: '96px' }}>
              <Text color="color.text.subtle">Checklist</Text>
            </Box>
            {answered ? <Lozenge appearance={checklist.appearance}>{checklist.text}</Lozenge> : <Lozenge>Reading sources</Lozenge>}
            <Text color="color.text.subtle">{answered ? coverage : '\u00a0'}</Text>
          </Inline>
          <Inline space="space.150" alignBlock="center">
            <Box xcss={{ width: '96px' }}>
              <Text color="color.text.subtle">Exhibita</Text>
            </Box>
            <Heading size="xxlarge">{answered ? final.text : 'Reading sources'}</Heading>
            {answered && <Lozenge appearance={final.appearance}>{final.text}</Lozenge>}
          </Inline>
          <Box xcss={{ height: '40px', overflowY: 'hidden' }}>
            <Text maxLines={2}>{answered ? rows.why : '\u00a0'}</Text>
          </Box>
          <Inline space="space.100" alignBlock="center">
            <Button onClick={collectAgain} isDisabled={busy}>
              {busy ? 'Collecting evidence…' : 'Collect evidence again'}
            </Button>
            <Text color="color.text.subtlest">{data.collectedAt && !collecting ? `Last collected ${data.collectedAt.slice(0, 16).replace('T', ' ')} UTC` : '\u00a0'}</Text>
          </Inline>
        </Stack>
      </Box>

      {answered && rows.changed && (
        <SectionMessage appearance={rows.recommendation === 'accept' ? 'discovery' : 'warning'} title={`Changed from ${checklist.text} to ${final.text}`}>
          <Text>The checklist alone said {checklist.text.toLowerCase()}. The challenge found the case against us below.</Text>
        </SectionMessage>
      )}

      {!collecting && !verdict.canSubmit && verdict.recommendation !== 'accept' && (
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
          <Button appearance="primary" isDisabled={busy} onClick={() => setConfirmPack(true)}>
            Build the defense pack
          </Button>
          <ModalTransition>
            {confirmPack && (
              <Modal onClose={() => setConfirmPack(false)}>
                <ModalHeader>
                  <ModalTitle>Build the defense pack?</ModalTitle>
                </ModalHeader>
                <ModalBody>
                  <Text>Creates a Confluence page with every exhibit numbered and sourced and a fingerprint of the evidence, links it on this work item, and adds a comment.</Text>
                </ModalBody>
                <ModalFooter>
                  <Button appearance="subtle" onClick={() => setConfirmPack(false)}>
                    Cancel
                  </Button>
                  <Button appearance="primary" onClick={buildPack}>
                    Build it
                  </Button>
                </ModalFooter>
              </Modal>
            )}
          </ModalTransition>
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
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
