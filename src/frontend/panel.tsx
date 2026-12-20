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
import { call, NoAnswerError } from './call';
import type { Finding } from '../core/challenge/challenge';
import { COPY_CHANGED_MESSAGE, UNTRUSTED_RECORD_MESSAGE } from '../core/record';
import { describeReason } from '../core/rubric/reasons';
import { describeState, KIND_LABEL } from '../core/rubric/states';
import { NO_ANSWER, NOT_ALL_READ, whyBlocked, type Notice } from '../core/shown';
import { isOwnSearch, isWorkItemKey } from '../core/sources/item-key';
import { COLLECT_SOURCES, type CollectSource } from '../core/sources/types';
import type { CheckResult, Dispute, Evaluation, EvidenceCriterion, EvidenceItem, Recommendation } from '../core/types';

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
  outdated: boolean;
}

type PanelState =
  | { state: 'no-issue' }
  | { state: 'not-a-dispute'; issueKey: string }
  | { state: 'unverified'; issueKey: string }
  | {
      state: 'ready';
      issueKey: string;
      issueId: string | null;
      /** What this dispute's live events carry. Null when it could not be read: then the quiet period and the buttons refresh the panel. */
      signal: string | null;
      copyChanged: boolean;
      dispute: Dispute;
      evidence: EvidenceItem[];
      collectedAt: string | null;
      evaluation: Evaluation;
      findings: Finding[];
      verdict: Verdict;
      notice: Notice | null;
      /** What to say once the dispute was submitted or closed. Null, or missing, while it is open. */
      over?: Notice | null;
      linkedIncident: string | null;
      pageUrl: string | null;
      /** matches is null when that cannot be said, because the evidence is not all read. */
      pack: { url: string | null; title: string | null; builtAt: string; matches: boolean | null } | null;
      /** False when Jira says this person may only view. Missing means allowed; the server decides on every press. */
      canWork?: boolean;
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
/**
 * How long another session's run may be silent before its result is read without being told. Longer than one
 * source takes, retries included; a run that is only slow puts the panel back to reading with its next event.
 */
const QUIET_MS = 60_000;

const EVIDENCE_LABEL: Record<string, string> = {
  delivery: 'Delivery',
  'delivery-signature': 'Signature at delivery',
  'customer-message': 'Customer message',
  'unattributed-message': 'Message, author not confirmed',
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
/** When a collection run started: run ids begin with the time in milliseconds. */
const runStart = (run: string) => Number(run.split('-')[0]) || 0;

// Keeps a short label or lozenge at its full width in a row, so on a narrow page the longer text beside it
// wraps instead of the label being cut to "Re...".
const Keep = ({ children }: { children: React.ReactNode }) => <Box xcss={{ minWidth: 'max-content' }}>{children}</Box>;

/**
 * Where an exhibit's source can be opened (F-22). A stored address wins; a Jira or JSM issue key is
 * always openable; anything else is one of Exhibita's own records or searches, which have no page to open.
 */
const sourceLink = (item: EvidenceItem): string | null =>
  item.source.url ?? ((item.source.kind === 'jira' || item.source.kind === 'jsm') && isWorkItemKey(item.source.key) ? `/browse/${item.source.key}` : null);
const isOwnRecord = (item: EvidenceItem) => item.source.kind === 'sql' || item.source.kind === 'webhook';

/** The Compelling Evidence 3.0 comparison that decides the case, one line per criterion, in words (F-20). */
function Criteria({ criteria }: { criteria: EvidenceCriterion[] }) {
  return (
    <Stack space="space.025">
      <Text weight="bold">Earlier orders compared with this one</Text>
      {criteria.map((c) => (
        <Text key={c.id} color="color.text.subtle">
          {c.passed ? 'Met' : 'Not met'}: {c.label} ({c.detail})
        </Text>
      ))}
    </Stack>
  );
}

function Exhibit({ item, index }: { item: EvidenceItem; index: number }) {
  // Confluence page ids mean nothing to a reader; Jira keys and table rows do.
  const name = item.source.kind === 'confluence' && item.source.title ? item.source.title : item.source.key;
  const version = item.meta?.version ? ` (${item.meta.version})` : '';
  const link = sourceLink(item);
  const own = isOwnRecord(item) ? 'record' : isOwnSearch(item.source) ? 'search' : null;
  const source = own ? `Exhibita's own ${own}: ${item.source.title ?? name}${version}` : `${name}${version}`;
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
      {item.meta?.criteria && item.meta.criteria.length > 0 && <Criteria criteria={item.meta.criteria} />}
      <Inline space="space.100">
        {link ? <Link href={link} openNewTab>{source}</Link> : <Text color="color.text.subtle">{source}</Text>}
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

/** The button that makes a pack, or reads the address of one again, with its confirmation, which goes when the button does. */
function PackButton({ linkMissing, running, onConfirm }: { linkMissing: boolean; running: 'collect' | 'pack' | null; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  const confirm = () => {
    setAsking(false);
    onConfirm();
  };
  const label = linkMissing ? 'Get the link to the pack' : 'Build the defense pack';
  return (
    <Box>
      <Button appearance="primary" isDisabled={running !== null} onClick={() => setAsking(true)}>
        {running !== 'pack' ? label : linkMissing ? 'Getting the link…' : 'Building the defense pack…'}
      </Button>
      <ModalTransition>
        {asking && (
          <Modal onClose={() => setAsking(false)}>
            <ModalHeader>
              <ModalTitle>{label}?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Text>
                {linkMissing
                  ? 'The pack is in Confluence, but its address could not be read. This reads it again and links the page on this work item. If the page was deleted, a new one is made.'
                  : 'Creates a Confluence page with every exhibit numbered and sourced and a fingerprint of the evidence, links it on this work item, and adds a comment.'}
              </Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setAsking(false)}>
                Cancel
              </Button>
              <Button appearance="primary" onClick={confirm}>
                {linkMissing ? 'Get it' : 'Build it'}
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Box>
  );
}

/** The collection run the panel follows. */
interface Followed {
  run: string | null;
  /** Known to have ended, done or failed: its later events are stale and change nothing. */
  ended: boolean;
  /** Believed to be reading still: from each source it says it read until it ends, or until it has been silent too long. */
  going: boolean;
  /** The sources it has read. */
  read: readonly CollectSource[];
  /** The newest run left behind by pressing Collect again: anything still arriving from it is over. */
  retired: string | null;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isUnread = (view: PanelState | null) => view?.state === 'ready' && !view.collectedAt;

function App() {
  const [data, setData] = useState<PanelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Which button's call is open. Both wait for it, and each says only what it is doing itself.
  const [running, setRunning] = useState<'collect' | 'pack' | null>(null);
  // A failed collection is shown above the dispute, not instead of it, so it can be tried again (F-06).
  const [collectError, setCollectError] = useState<string | null>(null);
  // Collection progress, from the realtime events. The tracker moves as each event arrives. While
  // collecting, the verdict rows show the answer for the latest stage the server has answered for (each
  // event's stage, evaluated on the evidence as it stood then), never an answer from before the click.
  const [collecting, setCollecting] = useState(false);
  const [readStages, setReadStages] = useState<readonly CollectSource[]>([]);
  const [answer, setAnswer] = useState<StageAnswer | null>(null);
  const followed = useRef<Followed>({ run: null, ended: false, going: false, read: [], retired: null });
  // True once "done" has arrived, until the finished record is on screen.
  const [runDone, setRunDone] = useState(false);
  // Every view is asked for under a number, and the number of the one on screen is kept.
  const asked = useRef(0);
  const onScreen = useRef(0);
  // Counts what was heard from a run, so that each event starts the quiet period again.
  const [heard, setHeard] = useState(0);
  // Rovo is optional: the chat buttons appear only where Rovo is enabled (spec 9, graceful degradation).
  const [rovoOn, setRovoOn] = useState(false);
  const [packNote, setPackNote] = useState<string | null>(null);
  const [rovoNote, setRovoNote] = useState<string | null>(null);

  /**
   * The only way a view gets on screen. One asked for before the view on screen is older, so it is dropped (false).
   * A view puts right whatever failed to load before it, and evidence that was all read also whatever an earlier run
   * or pack failed on, so the message of a press that failed is set after this.
   */
  const show = (view: PanelState, number: number): boolean => {
    if (number <= onScreen.current) return false;
    onScreen.current = number;
    setData(view);
    setError(null);
    if (view.state === 'ready' && view.collectedAt) {
      setCollectError(null);
      setPackNote(null);
    }
    return true;
  };

  /**
   * Read the stored record: at first, when a press failed, and once a run has ended or gone quiet. The header leaves
   * the collecting state here, so it never shows a part-way view as final: not while the run followed is going and the
   * evidence is unread, and not when a newer run began meanwhile. If this fails, the quiet period tries again.
   * Answers with what it read, so a press that got no answer can tell whether it was done all the same.
   */
  const readResult = async (onFailure: (message: string) => void = () => setHeard((n) => n + 1)): Promise<PanelState | null> => {
    const { run } = followed.current;
    const mine = ++asked.current;
    try {
      const view = await call<PanelState>('getEvaluation');
      if (show(view, mine) && followed.current.run === run) setCollecting(followed.current.going && isUnread(view));
      return view;
    } catch (e) {
      if (mine > onScreen.current) onFailure(messageOf(e));
      return null;
    }
  };

  const load = () => {
    setError(null);
    // Trying again: what is under the error can be the answer from before a collection that failed.
    setData(null);
    void readResult(setError);
  };
  useEffect(load, []);

  // An event can be lost, and a run can be killed before it says how it ended, so unread evidence is looked at again
  // after a quiet period. This session's own run needs no such watch while its call is open: that always returns.
  const waiting = collecting || isUnread(data);
  useEffect(() => {
    if (!waiting || running === 'collect') return;
    const timer = setTimeout(() => {
      followed.current = { ...followed.current, going: false };
      void readResult();
    }, QUIET_MS);
    return () => clearTimeout(timer);
  }, [waiting, running, heard]);

  // Evidence arrives source by source; refresh as each one lands (spec 5.3).
  const signal = data?.state === 'ready' ? data.signal : null;
  useEffect(() => {
    if (!signal) return;
    const askedBefore = asked.current;
    let gone = false;
    const sub = realtime.subscribeGlobal(EVIDENCE_CHANNEL, (message: string | Record<string, unknown>) => {
      let event: { signal?: string; stage?: string; run?: string } = {};
      try {
        event = (typeof message === 'string' ? JSON.parse(message) : message) as typeof event;
      } catch {
        return;
      }
      const { run } = event;
      if (event.signal !== signal || !event.stage || !run) return;
      const done = event.stage === 'done';
      const failed = event.stage === 'failed';
      const stage = (COLLECT_SOURCES as readonly string[]).includes(event.stage) ? (event.stage as CollectSource) : null;
      if (!done && !failed && !stage) return;
      if (run !== followed.current.run) {
        // A run that started before the one on screen is over: its events change nothing.
        const { retired } = followed.current;
        const latest = followed.current.run ?? retired;
        if (latest && (run === retired || runStart(run) < runStart(latest))) return;
        // A new run: anything read or answered for an earlier one no longer applies.
        followed.current = { run, ended: false, going: true, read: [], retired };
        setAnswer(null);
        setRunDone(false);
      }
      // After its end the record is as that run left it; an event that arrives late must not restart the reading.
      if (followed.current.ended) return;
      const read = done ? COLLECT_SOURCES : stage ? [...new Set([...followed.current.read, stage])] : followed.current.read;
      followed.current = { ...followed.current, ended: !stage, going: !!stage, read };
      setHeard((n) => n + 1);
      setCollecting(true);
      // The end can arrive ahead of the processor check. Retire a provisional verdict while the
      // saved result is on its way, even if that read needs another try.
      if (done || failed) setAnswer(null);
      if (failed) return void readResult();
      if (done) setRunDone(true);
      setReadStages(read);
      const at = stage ? { run, stage } : undefined;
      // The rows can only answer once every checklist source is in, so only those stages are asked about,
      // and they skip the full view, so nothing else competes with them at the moment that matters.
      const answers = at && CHECKLIST_SOURCES.every((s) => COLLECT_SOURCES.indexOf(s) <= COLLECT_SOURCES.indexOf(at.stage));
      if (at && answers) {
        call<StageAnswer | null>('stageAnswer', at)
          .then((a) => {
            if (!a || a.run !== followed.current.run || followed.current.ended) return;
            setAnswer((prev) => (prev && prev.run === a.run && COLLECT_SOURCES.indexOf(prev.stage) >= COLLECT_SOURCES.indexOf(a.stage) ? prev : a));
          })
          .catch(() => undefined);
      }
      if (answers) return;
      if (done) return void readResult();
      // Earlier stages refresh the exhibits as they arrive.
      const mine = ++asked.current;
      call<PanelState>('getEvaluation', at)
        .then((view) => show(view, mine))
        .catch(() => undefined);
    });
    // A run can have ended between the view on screen and this moment, with nobody here to be told.
    void sub.then(() => {
      if (!gone && isUnread(data) && asked.current === askedBefore) void readResult();
    });
    return () => {
      gone = true;
      void sub.then((s) => s.unsubscribe());
    };
  }, [signal]);

  const collectAgain = async () => {
    const before = followed.current;
    const collectedBefore = data?.state === 'ready' ? data.collectedAt : null;
    setRunning('collect');
    setCollectError(null);
    // The record is being read again from the start, so say so at once rather than show the old answer, nor one still on its way.
    onScreen.current = ++asked.current;
    followed.current = { run: null, ended: false, going: false, read: [], retired: before.run ?? before.retired };
    setRunDone(false);
    setReadStages([]);
    setAnswer(null);
    setCollecting(true);
    try {
      const { run, ...view } = await call<PanelState & { run?: string }>('collectAgain');
      const heardOf = followed.current.run;
      // A newer run is on screen already: its own events and result say what to show, not this answer.
      if (run && heardOf && runStart(heardOf) > runStart(run)) return;
      // This answer is how the run ended, so events of it that arrive later have nothing to add.
      followed.current = { ...followed.current, run: run ?? heardOf, ended: true, going: false, read: COLLECT_SOURCES };
      // Unread evidence after a run that did not fail means a newer run, not heard yet, is reading: keep waiting for it.
      if (isUnread(view)) return;
      setCollecting(false);
      setReadStages(COLLECT_SOURCES);
      show(view, ++asked.current);
    } catch (e) {
      // Nothing was heard of any run since the press: the one followed until now is followed again.
      if (!followed.current.run) {
        followed.current = before;
        setReadStages(before.read);
      }
      // The record can be incomplete now: show that, never the answer from before the click.
      const now = await readResult((message) => {
        setError(message);
        setCollecting(followed.current.going);
      });
      // Only the answer was lost: the evidence was read to the end since the press.
      const collected = e instanceof NoAnswerError && now?.state === 'ready' && !!now.collectedAt && now.collectedAt !== collectedBefore;
      if (!collected) setCollectError(messageOf(e));
    } finally {
      setRunning(null);
    }
  };

  const buildPack = async (linkWasMissing: boolean) => {
    const mine = ++asked.current;
    const builtBefore = data?.state === 'ready' ? data.pack?.builtAt : undefined;
    setRunning('pack');
    setPackNote(null);
    let note: string | null = null;
    try {
      const { result, view } = await call<{ result: { ok: boolean; reason?: string; note?: string }; view: PanelState | null }>('buildPack');
      if (!result.ok) note = result.reason ?? 'The pack could not be built.';
      else if (result.note || !view) note = [result.note ?? 'The pack is built.', ...(view ? [] : ['Reload the page to see it.'])].join(' ');
      // Nothing tells which is newer, this view or one asked for since the press. So then the record is read again,
      // unless a run is still going, whose end does that.
      if (view && mine === asked.current) show(view, mine);
      else if (view && !followed.current.going) await readResult(() => (note ??= 'The pack is built. Reload the page to see it.'));
    } catch (e) {
      // The dispute is still on screen and still good; only the pack failed.
      note = `${linkWasMissing ? 'The link could not be read' : 'The pack could not be built'}: ${messageOf(e)}`;
      if (e instanceof NoAnswerError) {
        // The pack may be there all the same, so the record is asked before anything is called a failure.
        const now = await readResult(() => undefined);
        const pack = now?.state === 'ready' ? now.pack : null;
        if (pack && (linkWasMissing ? !!pack.url : pack.builtAt !== builtBefore)) note = null;
        else if (!now && !linkWasMissing) note = `No answer came back, so the pack may have been built all the same. Reload the page to see. ${messageOf(e)}`;
      }
    } finally {
      setPackNote(note);
      setRunning(null);
    }
  };

  useEffect(() => {
    rovo.isEnabled().then(setRovoOn).catch(() => setRovoOn(false));
  }, []);

  const askRovo = (prompt: string) => {
    setRovoNote(null);
    return rovo
      .open({ type: 'forge', agentKey: 'exhibita-analyst', agentName: 'Exhibita Analyst', prompt })
      .catch((e: unknown) => setRovoNote(`Rovo could not be opened: ${messageOf(e)}`));
  };

  if (error) {
    return (
      <SectionMessage appearance="error" title="Exhibita couldn't load this dispute">
        <Stack space="space.100">
          <Text>{error}</Text>
          <Inline>
            <Button onClick={load}>Try again</Button>
          </Inline>
        </Stack>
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
  if (data.state === 'no-issue') {
    return <Text>Open this panel from a work item to see its evidence.</Text>;
  }
  if (data.state !== 'ready') {
    return <Text>This work item isn't an Exhibita dispute. Disputes arrive through the dispute webhook.</Text>;
  }

  const { dispute, evaluation, verdict, evidence, findings } = data;
  // The evidence was never all read (a failed or interrupted collection): there is no answer to show (D-07), and
  // nothing worked out from part of it either. While a run is going on, the panel follows it (D-38).
  const incomplete = !collecting && !data.collectedAt;
  const checks = incomplete ? [] : evaluation.checks;
  const required = checks.filter((c) => c.required);
  const supporting = checks.filter((c) => !c.required);
  const exhibitOf = (e: EvidenceItem) => {
    const i = evidence.findIndex((x) => x.id === e.id);
    return i < 0 ? null : letter(i);
  };
  // The server names an incident only while it still causes harm: never one that was repaired or only overlaps in
  // time (F-19, invariant 7).
  const cause = incomplete ? null : data.linkedIncident;
  const against = incomplete ? [] : findings.filter((f) => f.severity !== 'note');
  const notes = incomplete ? [] : findings.filter((f) => f.severity === 'note');

  // What the header can say. While collecting, both answers wait until every checklist source is in.
  // A source counts as read on screen only once the answer that includes it is on screen too (F-26): from
  // the last checklist source on, each stage waits for its own answer, or for "done".
  const answersFrom = Math.max(...CHECKLIST_SOURCES.map((s) => COLLECT_SOURCES.indexOf(s)));
  const answeredTo = answer ? COLLECT_SOURCES.indexOf(answer.stage) : -1;
  const shown = readStages.filter((s) => runDone || COLLECT_SOURCES.indexOf(s) < answersFrom || COLLECT_SOURCES.indexOf(s) <= answeredTo);
  const read = new Set<CollectSource>(collecting ? shown : data.collectedAt ? COLLECT_SOURCES : []);
  const lastShown = [...COLLECT_SOURCES].reverse().find((s) => read.has(s)) ?? null;
  const viewOnly = data.canWork === false;
  // Only an open dispute can still be submitted, so nothing is said or offered about submitting any other.
  const open = !data.over;
  // Whether a pack still fits can only be said of evidence that was all read.
  const packMatches = collecting || incomplete ? null : (data.pack?.matches ?? null);
  // The pack's page is there, but nobody can get to it from here. The same button reads its address again.
  const linkMissing = !!packMatches && !data.pack?.url;
  // While collecting, the rows answer only once the server has answered for a stage at or after the last
  // checklist source; until then the honest answer is that the sources are still being read.
  const live = answer && CHECKLIST_SOURCES.every((s) => COLLECT_SOURCES.indexOf(s) <= COLLECT_SOURCES.indexOf(answer.stage)) ? answer : null;
  const waitingFor = runDone ? 'Checking result' : 'Reading sources';
  const answered = !incomplete && (!collecting || live !== null);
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
    ? lastShown
      ? `${STAGE_TEXT[lastShown]}.`
      : `Reading every source again.${open ? ' Submission waits until they are all read.' : ''}`
    : collecting || data.collectedAt
      ? 'Every source read.'
      : `The evidence has not all been read.${open ? ' Submission stays blocked until it is.' : ''}`;
  const checklist = VERDICT[rows.checklist];
  const final = VERDICT[rows.recommendation];
  const coverage = rows.supported ? `${rows.coverage.met} of ${rows.coverage.total} required met · ${rows.coverage.label}` : 'Reason not covered by a checklist';

  return (
    <Stack space="space.200">
      {collectError && (
        // Only the evidence on screen says whether it is unread: a press can fail while the record is complete.
        <SectionMessage appearance="error" title={incomplete ? 'The evidence could not all be read' : 'Your request to collect the evidence again failed'}>
          <Text>{collectError}</Text>
          {incomplete && <Text>{open ? 'Submission stays blocked until every source is read. ' : ''}Use "Collect evidence again" to retry.</Text>}
        </SectionMessage>
      )}
      {data.copyChanged && (
        <SectionMessage appearance="warning" title="The copy on the work item does not match">
          <Text>{COPY_CHANGED_MESSAGE}</Text>
        </SectionMessage>
      )}

      <Box xcss={{ borderColor: 'color.border', borderStyle: 'solid', borderWidth: 'border.width', borderRadius: 'radius.medium', padding: 'space.200' }}>
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Text weight="bold">
              {money(dispute)} · {describeReason(dispute)}
            </Text>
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
            {answered ? <Lozenge appearance={checklist.appearance}>{checklist.text}</Lozenge> : <Lozenge>{incomplete ? NOT_ALL_READ.label : waitingFor}</Lozenge>}
            <Text color="color.text.subtle">{answered ? coverage : '\u00a0'}</Text>
          </Inline>
          <Inline space="space.150" alignBlock="center">
            <Box xcss={{ width: '96px' }}>
              <Text color="color.text.subtle">Exhibita</Text>
            </Box>
            <Heading size="xxlarge">{answered ? final.text : incomplete ? NO_ANSWER : waitingFor}</Heading>
          </Inline>
          <Box xcss={{ height: '40px', overflowY: 'hidden' }}>
            <Text maxLines={2}>{answered ? rows.why : incomplete ? `${NOT_ALL_READ.text} ${viewOnly ? 'Ask someone who can work this dispute to collect the evidence again.' : 'If this stays for a minute, use Collect evidence again.'}` : '\u00a0'}</Text>
          </Box>
          <Inline space="space.100" alignBlock="center">
            <Button onClick={collectAgain} isDisabled={running !== null || viewOnly}>
              {running === 'collect' ? 'Collecting evidence…' : 'Collect evidence again'}
            </Button>
            <Text color="color.text.subtlest">{data.collectedAt && !collecting ? `Last collected ${data.collectedAt.slice(0, 16).replace('T', ' ')} UTC` : '\u00a0'}</Text>
          </Inline>
          {viewOnly && <Text color="color.text.subtle">You can view this dispute. Collecting evidence and building the defense pack need permission to work disputes.</Text>}
        </Stack>
      </Box>

      {data.over && (
        <SectionMessage appearance="information" title={data.over.label}>
          <Text>{data.over.text}</Text>
        </SectionMessage>
      )}

      {!collecting && answered && data.notice && (
        <SectionMessage appearance="warning" title={data.notice.label}>
          <Text>{data.notice.text}</Text>
        </SectionMessage>
      )}

      {answered && !collecting && !incomplete && rows.recommendation === 'accept' && (
        <SectionMessage appearance="warning" title="Do not refund the same amount twice">
          <Text>Check the dispute outcome and processor credits. If the bank returned the money, do not pay it again, even if Jira suggests a refund.</Text>
        </SectionMessage>
      )}

      {answered && rows.changed && (
        <SectionMessage appearance={rows.recommendation === 'accept' ? 'discovery' : 'warning'} title={`Changed from ${checklist.text} to ${final.text}`}>
          <Text>The checklist alone said {checklist.text.toLowerCase()}. The challenge found the case against us below.</Text>
        </SectionMessage>
      )}

      {open && !collecting && !incomplete && !verdict.canSubmit && verdict.recommendation !== 'accept' && (
        <SectionMessage appearance="warning" title="Submit to network is blocked">
          <Text>
            {whyBlocked({ dispute, evaluation, findings, verdict })}
          </Text>
        </SectionMessage>
      )}

      {data.pack && (
        <SectionMessage
          appearance={packMatches === null ? 'information' : packMatches ? 'success' : 'warning'}
          title={packMatches === null ? 'Defense pack built' : packMatches ? 'Defense pack ready' : 'Evidence changed since the defense pack'}
        >
          <Text>
            {data.pack.url ? <Link href={data.pack.url}>Open the defense pack</Link> : 'Defense pack'} built {data.pack.builtAt.slice(0, 16).replace('T', ' ')} UTC.{' '}
            {packMatches === null
              ? 'It is checked again once every source is read.'
              : packMatches
              ? 'Its fingerprint still matches the evidence.'
              : `Its fingerprint no longer matches the evidence, so it may be out of date.${open ? ' Build a new one before submitting.' : ''}`}
            {!open && !data.pack.url && data.pack.title && ` Its page in Confluence is called "${data.pack.title}".`}
          </Text>
        </SectionMessage>
      )}
      {open && !collecting && !incomplete && !viewOnly && verdict.canSubmit && (!packMatches || linkMissing) && (
        <PackButton linkMissing={linkMissing} running={running} onConfirm={() => buildPack(linkMissing)} />
      )}
      {packNote && (
        <SectionMessage appearance="warning">
          <Text>{packNote}</Text>
        </SectionMessage>
      )}

      {rovoNote && (
        <SectionMessage appearance="warning">
          <Text>{rovoNote}</Text>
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

      {cause && (
        <SectionMessage appearance="information" title={`Linked to ${cause}`}>
          <Text>
            An explicit link names {cause} as the cause.{' '}
            {/* Not "every dispute it affected": an incident behind one dispute has no card there, and what the card shows depends on the reader. */}
            {'Disputes that share a cause are grouped on '}
            {data.pageUrl ? <Link href={`${data.pageUrl}/incidents`}>the Exhibita page</Link> : 'the Exhibita page under Apps'}.
          </Text>
        </SectionMessage>
      )}

      {required.length > 0 && (
        <Box>
          <Heading size="xsmall">Required</Heading>
          <Stack space="space.075">
            {required.map((c) => (
              <Requirement key={c.id} check={c} exhibitOf={exhibitOf} />
            ))}
          </Stack>
        </Box>
      )}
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
