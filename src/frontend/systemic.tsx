import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  Heading,
  Icon,
  Inline,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
} from '@forge/react';
import { byCount, plural, wasOrWere } from '../core/cluster/words';
import { formatAmount } from '../core/money';
import { deadlineText, notInTheMoney } from '../core/queue';
import { NO_ANSWER, type Notice } from '../core/shown';
import { realtime, view as bridgeView } from '@forge/bridge';
import { messageOf, ReadFailed, useRead, type Read } from './asked';
import { call, NoAnswerError } from './call';

interface ClusterView {
  cluster: { incidentKey: string; deployKey: string | null };
  // Null: the figure covers disputes this user cannot see, so it is unavailable, never zero (F-12).
  blast: { disputesSoFar: number | null; customersNotYetDisputed: number | null; analystHoursSavedByBulkAccept: number | null };
  plan: { accept: { issueKey: string; token: string }[]; review: { issueKey: string; why: string }[]; costBug: { summary: string } | null };
  tokens: { refunds: string; bug: string; held?: string } | null;
  incidentTitle: string | null;
  deployTitle: string | null;
  disputes: { issueKey: string; amount: number; currency: string; status: string; done: boolean }[];
  openToAccept: number;
  repairs: string[];
  pendingRepairs: number;
  refundsToCancel: number;
  // The ones among them on the disputes to accept; the rest are on disputes already accepted or lost.
  refundsOnAccept?: number;
  // Disputes on an order this incident affected whose evidence was not all read, and whether any, seen or not, is open.
  unread?: { issueKey: string; done: boolean }[];
  unreadOpen?: boolean;
  hiddenFromYou: number;
  totalsWithheld: boolean;
  actions: {
    accepted?: { at: string; count: number | null };
    // unlinked: work items Jira did not link to it.
    refundsQueued?: { at: string; count: number | null; trackingKey: string | null; unlinked?: string[] };
    costBug?: { at: string; key: string; unlinked?: string[] };
  };
  queuedRefunds: number | null;
  heldRefunds: number | null;
  // Refunds on hold because the customer disputed, by whether that dispute is open, won or
  // lost. Null when totals are withheld; an older answer without it is read the same way.
  // credited: won, but the processor already returned the refund. byHand: ended, but a person must decide.
  // person: a person cancelled it, but that run stopped before finishing.
  held?: { open: number; won: number; lost: number; credited?: number; person?: number; byHand?: number } | null;
  // Held refunds a person finishes one by one; release is null when nothing is left to pay or it is not known.
  byHand?: ByHand[];
  // Refunds the queue does not cover, such as a second one on an order in another currency. With `why`, it may
  // have been paid already, so a person checks first.
  notQueued?: { orderId: string; amount: string; why?: string }[];
  // Refunds that were cancelled although money is still owed on them. unsure: a dispute may have paid part of it. Without
  // why, an earlier version queued nothing in its place; won: for a dispute that is won now; returned-less: an earlier
  // version cancelled it for a dispute that returned less; less-credit: the processor shows less refunded than it did
  // then. otherHalf: unsure because of money returned on the other half of a payment taken twice, or 'owed' there; credit: on its charge.
  cancelledUnpaid?: { orderId: string; amount: string; unsure?: boolean; otherHalf?: boolean | 'owed'; credit?: boolean; why?: CancelledWhy }[];
  // What queueing refunds puts in the queue: one refund per order, so a customer can have more than one. already: the
  // ones a run that stopped queued. holdFirst: the orders whose refund goes on hold first, because a dispute was won.
  toQueue: { refunds: number; customers: number; total: string; already?: number; holdFirst?: string[] } | null;
  // Refunds in the queue to be held, or lowered to what is owed, before they are paid. unclear: nothing on record stands behind it.
  // credit: a credit may have paid it or another one. otherHalf: money went back on the other half of a payment taken twice.
  // bothHalves: a refund of the other half comes first.
  queueFixes?: { hold: number; reduce: number; unclear?: number; credit?: number; otherHalf?: number; bothHalves?: number } | null;
  // Refunds changed by a run that stopped before it wrote their audit entry and notes.
  untold?: number | null;
  awaitingNetwork?: number;
  // Replaced refunds that can still be paid, because an earlier queue run stopped half way.
  unfinished?: number | null;
  // The incident's work item was deleted: only its refunds are left to settle.
  incidentGone?: boolean;
  labels: { disputed: string; cost: string; owed: string };
}

interface ByHand {
  orderId: string;
  issueKeys: string[];
  why: string;
  amount: string;
  release: string | null;
  // A credit may have paid it or another refund: the most that can be owed, to be checked and paid by hand.
  most?: string;
  token: string;
}

interface View {
  clusters: ClusterView[];
  // Disputes in no cluster yet, because their evidence was not all read.
  unread?: number;
  // Disputes linked on record to an incident that could not be read.
  linkUnknown?: number;
  insights: { sentence: string }[];
  assumptions: { disputeFee: string; analystMinutesPerDispute: number };
}

type Action = 'accept' | 'refunds' | 'bug' | 'link' | 'held' | 'release' | 'cancel';
/** The confirmation in progress, with the cluster exactly as it was when the dialog opened (F-01). */
type Pending = { action: Action; reviewed: ClusterView; refund?: ByHand } | null;

/** What an action on an incident did. Kept by the page, not the card: settling the last refund takes the card away. */
interface Outcome {
  done?: { title: string; text: string; partly?: boolean };
  error?: string;
  /** Whether the run that failed had already done something. Only then is "kept" true. */
  kept?: boolean;
  /** The step that failed gave no answer, so it may have been done. */
  unsure?: boolean;
  skipped: { issueKey: string; why: string }[];
  arrived: string[];
  /** The disputes without a note, with what was done to each. */
  unnoted: Record<string, string>;
}
type Report = (incidentKey: string, outcome: Outcome | null) => void;

/** What one call that works through refunds answers; the page calls again while something remains. */
interface Progress {
  remaining?: number;
  stopped?: boolean;
  token?: string;
  recorded?: number;
  /** Changes of this press still to be recorded, sent back so the next call does not take them for another run's. */
  pending?: string[];
  notesMissing?: string[];
}

/** Matches DISPUTE_CREATED_CHANNEL in the intake consumer. */
const DISPUTE_CREATED_CHANNEL = 'exhibita-dispute-created';
/** Wait this long after the last new dispute before reloading, so a burst causes one reload. */
const RELOAD_AFTER_MS = 2500;

const browse = (key: string) => `/browse/${key}`;
const money = formatAmount;
const count = (n: number | null, noun: string) => (n === null ? `an unavailable number of ${noun}s` : plural(n, noun));

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <Stack space="space.050">
      <Heading size="large">{value}</Heading>
      <Text color="color.text.subtle">{label}</Text>
    </Stack>
  );
}

const NODE = { borderColor: 'color.border', borderStyle: 'solid', borderWidth: 'border.width', borderRadius: 'radius.medium', padding: 'space.200' } as const;

/** One link in the causal chain: big identifiers or numbers, and at most one short line under them. */
function ChainNode({ big, small, emphasis = false }: { big: string[]; small: React.ReactNode; emphasis?: boolean }) {
  return (
    <Box
      xcss={
        emphasis
          ? { ...NODE, borderColor: 'color.border.bold', borderWidth: 'border.width.selected', backgroundColor: 'color.background.neutral' }
          : NODE
      }
    >
      <Stack space="space.150">
        {big.map((b) => (
          <Heading key={b} size="xxlarge">
            {b}
          </Heading>
        ))}
        {/* A capped width wraps a long title inside its node, so the four nodes stay on one row. */}
        <Box xcss={{ maxWidth: '240px' }}>
          <Text color="color.text.subtle">{small}</Text>
        </Box>
      </Stack>
    </Box>
  );
}

const Arrow = () => <Icon glyph="arrow-right" label="then" />;

/**
 * The deploy, the incident it caused, the disputes so far and the customers still owed, left to right.
 * Every link in it is an explicit Jira link; the card says so above. Money only where it is the point.
 */
function Chain({ view }: { view: ClusterView }) {
  const { cluster, blast, labels } = view;
  return (
    <Inline space="space.150" alignBlock="center" shouldWrap>
      {cluster.deployKey && (
        <>
          <ChainNode big={[cluster.deployKey]} small={<Link href={browse(cluster.deployKey)}>{view.deployTitle ?? 'Open the deploy'}</Link>} />
          <Arrow />
        </>
      )}
      <ChainNode big={[cluster.incidentKey]} small={<Link href={browse(cluster.incidentKey)}>{view.incidentTitle ?? 'Open the incident'}</Link>} />
      {!view.totalsWithheld && (
        <>
          <Arrow />
          <ChainNode big={[count(blast.disputesSoFar, 'dispute'), labels.cost]} small={`including dispute fees (${labels.disputed} disputed)`} />
          <Arrow />
          <ChainNode big={[count(blast.customersNotYetDisputed, 'customer'), `owed ${labels.owed}`]} small={`${byCount(blast.customersNotYetDisputed ?? 0, 'has', 'have')} not disputed yet`} emphasis />
        </>
      )}
    </Inline>
  );
}

/** Parts of a message that apply, as one text. */
const sentences = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' ');

/** What working through refunds did so far: the changes, the records an earlier run left unwritten, and whether it stopped. */
const doneSoFar = (title: string, text: string, recorded: number, stopped = false): Outcome['done'] => ({
  title: stopped ? 'Partly done' : text ? title : 'Missing records written',
  partly: stopped,
  text: sentences(
    text,
    recorded > 0 && `The missing audit entry and notes for ${plural(recorded, 'refund')} were written.`,
    stopped && 'It stopped part way, so some are left. Run it again to carry on from there.',
  ),
});

/** For a press that found nothing left to do. */
const NOTHING_LEFT = { title: 'Nothing left to do', text: 'This was already done, perhaps by someone else. Nothing was changed.' };

/** What was cancelled on disputes that were closed before, and what was done to the ones accepted, for a missing note. */
const ACCEPTED = 'accepted, and the refunds were settled';
const REPAIRED = 'what was still owed on it was cancelled';

/** Whether customers are left to queue refunds for; doing that also puts right what is queued already. */
const canQueue = (c: ClusterView) => !!c.toQueue?.refunds && !c.actions.refundsQueued;
/** Whose refunds queueing adds, counted once per customer; one customer can be owed on more than one order. */
const queuedFor = (c: ClusterView) =>
  !c.toQueue || c.toQueue.refunds === c.toQueue.customers ? count(c.toQueue?.customers ?? null, 'customer') : `${plural(c.toQueue.refunds, 'refund')} for ${plural(c.toQueue.customers, 'customer')}`;
/** What a settle would act on: refunds whose dispute is decided. */
const settleableIn = ({ held }: ClusterView) => (held ? held.won + held.lost + (held.credited ?? 0) + (held.person ?? 0) : 0);
const untoldText = (c: ClusterView) =>
  `${count(c.untold ?? 0, 'refund')} ${wasOrWere(c.untold ?? 0)} changed by a run that stopped before it wrote the audit entry and the notes.`;
/** The links Jira did not make, one sentence for each work item Exhibita created. */
const unlinked = ({ actions: { costBug, refundsQueued } }: ClusterView): string[] =>
  [{ key: costBug?.key, missing: costBug?.unlinked }, { key: refundsQueued?.trackingKey, missing: refundsQueued?.unlinked }].flatMap(({ key, missing }) =>
    key && missing?.length ? [`Jira did not link ${key} to ${missing.join(' and ')}. You can also add ${missing.length === 1 ? 'the link' : 'the links'} by hand.`] : []);
/** The refunds that go on hold as they are queued, for the confirmation: named while that is short. */
const holdsFirst = (orders: readonly string[]) =>
  orders.length === 0 ? '' : orders.length === 1 ? `The refund for ${orders[0]} goes on hold first, because its dispute was won. It is released with the held refunds.`
    : `${orders.length > 5 ? plural(orders.length, 'refund') : `The refunds for ${orders.join(', ')}`} go on hold first, because their disputes were won. They are released with the held refunds.`;
/** Disputes on this incident's orders that are in none of its figures. */
const uncounted = (c: ClusterView) => {
  const n = c.unread?.length ?? 0;
  return n === 0 ? '' : `${plural(n, 'dispute')} on ${byCount(n, 'an order', 'orders')} this incident affected ${byCount(n, 'is', 'are')} not counted, because the evidence has not all been read.`;
};
/** Stuck refunds on the disputes to accept. */
const onAccept = (c: ClusterView) => c.refundsOnAccept ?? c.refundsToCancel;
/** What is owed on disputes closed earlier, which the accept step cancels as well. */
const closedOwing = (c: ClusterView) => `${c.repairs.length === 1 ? 'a dispute' : plural(c.repairs.length, 'dispute')} already accepted or lost (${c.repairs.join(', ')})`;
/** Refunds in the queue that must not be paid as they stand. */
const toCorrect = (c: ClusterView) => (c.queueFixes?.hold ?? 0) + (c.queueFixes?.unclear ?? 0) + (c.queueFixes?.credit ?? 0) + (c.queueFixes?.otherHalf ?? 0) + (c.queueFixes?.bothHalves ?? 0) + (c.queueFixes?.reduce ?? 0);
/** What correcting the queue does to them, as both confirmations that do it say it. */
const corrections = ({ queueFixes: f }: ClusterView): string[] =>
  f
    ? [
        ...(f.hold ? [`${count(f.hold, 'refund')} ${f.hold === 1 ? 'goes' : 'go'} on hold, because the customer disputed and may be paid, or was already paid, through the dispute.`] : []),
        ...(f.unclear ? [`${count(f.unclear, 'refund')} ${f.unclear === 1 ? 'goes' : 'go'} on hold for you to decide, because nothing on record says which refund ${f.unclear === 1 ? 'it' : 'each'} replaced, so another one may already pay it.`] : []),
        ...(f.credit ? [`${count(f.credit, 'refund')} ${f.credit === 1 ? 'goes' : 'go'} on hold for you to decide, because the processor refunded money on the same charge, and the records do not show which refund that paid.`] : []),
        ...(f.otherHalf ? [`${count(f.otherHalf, 'refund')} ${f.otherHalf === 1 ? 'goes' : 'go'} on hold for you to decide, because the processor refunded money on the other half of a payment taken twice.`] : []),
        ...(f.bothHalves ? [`${count(f.bothHalves, 'refund')} ${f.bothHalves === 1 ? 'goes' : 'go'} on hold for you to decide, because refunds are recorded on both halves of a payment taken twice, for more than is owed back.`] : []),
        ...(f.reduce ? [`${count(f.reduce, 'refund')} ${f.reduce === 1 ? 'is' : 'are'} lowered to the most that can still be owed, or taken out when nothing is, because the processor already returned the rest.`] : []),
      ]
    : [];

type CancelledWhy = 'won' | 'returned-less' | 'less-credit';

/** What is in doubt there is whether a dispute paid it. */
const byDispute = (o: { unsure?: boolean; otherHalf?: boolean | 'owed'; credit?: boolean }) => o.unsure === true && !o.otherHalf && !o.credit;

/** Why money is still owed on refunds that were cancelled, and that nothing else will pay it. */
const cancelledBecause = (why: CancelledWhy | undefined, n: number): string =>
  why === 'won' ? 'A dispute had returned this money, so it was taken out of the refund queue or never sent. That dispute is won now, so nothing else will pay it.'
    : why === 'returned-less' ? `An earlier version of Exhibita cancelled ${n === 1 ? 'this refund' : 'these refunds'} for a dispute that returned less, so nothing else will pay the rest.`
    : why === 'less-credit' ? 'The processor shows less refunded on the charge than it did when a refund was cancelled or lowered for that, so nothing else will pay this.'
      : `An earlier version of Exhibita cancelled ${n === 1 ? 'this refund' : 'these refunds'} and queued nothing in ${n === 1 ? 'its' : 'their'} place, so nothing else will pay ${n === 1 ? 'it' : 'them'}.`;

/** The result of the last action on an incident: in its card, or above the list once the card is gone. */
function OutcomeMessages({ outcome }: { outcome: Outcome }) {
  const { done, error, kept, unsure, skipped, arrived, unnoted } = outcome;
  const noteless = Object.keys(unnoted);
  return (
    <>
      {skipped.length > 0 && (
        <SectionMessage appearance="warning" title={`${skipped.length} ${skipped.length === 1 ? 'dispute was' : 'disputes were'} left for you to decide`}>
          {skipped.map((s) => (
            <Text key={s.issueKey}>
              <Link href={browse(s.issueKey)}>{s.issueKey}</Link>
              {`: ${s.why}`}
            </Text>
          ))}
        </SectionMessage>
      )}
      {arrived.length > 0 && (
        <SectionMessage appearance="information" title={`${count(arrived.length, 'dispute')} ${wasOrWere(arrived.length)} not in the list you confirmed`}>
          <Text>{`${arrived.join(', ')}: not accepted, because you had not reviewed ${byCount(arrived.length, 'it', 'them')}. ${byCount(arrived.length, 'It', 'Each')} may be new, or its evidence was read again since.`}</Text>
        </SectionMessage>
      )}
      {noteless.length > 0 && (
        <SectionMessage appearance="warning" title="Done, but the note is missing">
          {[...new Set(Object.values(unnoted))].map((what) => (
            <Text key={what}>{`${noteless.filter((key) => unnoted[key] === what).join(', ')}: ${what}, but Jira would not take the note that says why. Add one by hand.`}</Text>
          ))}
        </SectionMessage>
      )}
      {done && (
        <SectionMessage appearance={done.partly ? 'warning' : 'success'} title={done.title}>
          <Text>{done.text}</Text>
        </SectionMessage>
      )}
      {error && (
        <SectionMessage appearance="error" title="That did not finish">
          <Text>{error}</Text>
          {unsure && <Text>No answer came back for the last step, so it may have been done all the same. Check the figures here before you run it again.</Text>}
          {kept && <Text>Whatever was done is kept; running it again carries on from there.</Text>}
        </SectionMessage>
      )}
    </>
  );
}

const saysSomething = ({ done, error, skipped, arrived, unnoted }: Outcome) => !!done || !!error || skipped.length + arrived.length + Object.keys(unnoted).length > 0;

function ClusterCard({ view, outcome, report, onChanged }: { view: ClusterView; outcome?: Outcome; report: Report; onChanged: () => Promise<void> }) {
  const { cluster, blast, actions } = view;
  const [confirm, setConfirm] = useState<Pending>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const incidentKey = cluster.incidentKey;

  /** Accept the reviewed disputes a few per call. What was left for a person is not sent again, so each call gets further. */
  const acceptAll = async (reviewed: ClusterView, out: Outcome) => {
    const left = new Map<string, string>();
    let list = [
      ...reviewed.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })),
      // Already accepted or lost: listed so the refunds still owed on them are cancelled.
      ...reviewed.repairs.filter((key) => !reviewed.plan.accept.some((a) => a.issueKey === key)).map((issueKey) => ({ issueKey, token: '' })),
    ];
    const sent = new Set(list.map((r) => r.issueKey));
    const sum = { accepted: 0, cancelled: 0, repaired: 0, dequeued: 0 };
    let remaining: number | null = null;
    while (remaining !== 0 && list.length > 0) {
      setBusy(reviewed.openToAccept > 0 ? `Accepting disputes, ${remaining ?? reviewed.openToAccept} to go…` : 'Cancelling refunds still owed…');
      const step: { accepted?: string[]; cancelled?: number; repaired?: number; dequeued?: number; remaining: number; skipped: { issueKey: string; why: string }[]; unreviewed: string[]; notesMissing?: string[] } = await call('acceptStep', { incidentKey, reviewed: list });
      out.kept = true;
      for (const s of step.skipped) left.set(s.issueKey, s.why);
      out.skipped = [...left].map(([issueKey, why]) => ({ issueKey, why }));
      out.arrived = [...new Set([...out.arrived, ...step.unreviewed.filter((key) => !sent.has(key))])];
      for (const key of step.notesMissing ?? []) out.unnoted[key] = (step.accepted ? step.accepted.includes(key) : !reviewed.repairs.includes(key)) ? ACCEPTED : REPAIRED;
      sum.accepted += step.accepted?.length ?? 0;
      sum.cancelled += step.cancelled ?? 0;
      sum.repaired += step.repaired ?? 0;
      sum.dequeued += step.dequeued ?? 0;
      const text = sentences(
        sum.accepted > 0 && `${plural(sum.accepted, 'dispute')} ${wasOrWere(sum.accepted)} accepted${sum.cancelled > 0 ? `, and ${plural(sum.cancelled, 'refund')} still owed on ${byCount(sum.accepted, 'it', 'them')} ${wasOrWere(sum.cancelled)} cancelled` : ''}.`,
        sum.repaired > 0 && `${plural(sum.repaired, 'refund')} still owed on closed disputes ${wasOrWere(sum.repaired)} cancelled.`,
        sum.dequeued > 0 && `${plural(sum.dequeued, 'refund')} ${wasOrWere(sum.dequeued)} taken out of the refund queue.`,
      );
      if (text) out.done = { title: sum.accepted > 0 ? 'Disputes accepted' : 'Refunds cancelled', text };
      list = list.filter((r) => !left.has(r.issueKey));
      const moved = !!step.accepted?.length || step.skipped.length > 0 || !!step.repaired || remaining === null || step.remaining < remaining;
      if (step.remaining > 0 && !moved) throw new Error('Exhibita could not get any further with the disputes that are left. Reload the page and try again.');
      remaining = step.remaining;
    }
    if (!saysSomething(out)) out.done = NOTHING_LEFT;
  };

  /** Call again while the answer says something is left. `onAnswer` says what is done so far, so a later call that fails does not hide it. */
  const repeat = async <T extends Progress>(action: string, reviewedToken: string | undefined, out: Outcome, unnotedWhat: string, onAnswer: (answer: T) => void) => {
    let token = reviewedToken;
    let pending: string[] | undefined;
    let answer: T | undefined;
    do {
      answer = await call<T | undefined>(action, { incidentKey, token, ...(pending ? { pending } : {}) });
      if (!answer) return;
      // Covers what is left of what was confirmed; without one, the first still does.
      token = answer.token ?? token;
      pending = answer.pending ?? pending;
      out.kept = true;
      for (const key of answer.notesMissing ?? []) out.unnoted[key] = unnotedWhat;
      onAnswer(answer);
    } while (answer.remaining && !answer.stopped);
  };
  const queueAll = async (reviewed: ClusterView, out: Outcome) => {
    const sum = { queued: 0, raised: 0, held: 0, reduced: 0, cancelled: 0, recorded: 0 };
    // Set only by the run that filled the queue, also when an earlier one that stopped had added every refund.
    let filled = false;
    await repeat<Progress & { queued?: number; raised?: number; held?: number; reduced?: number; cancelled?: number }>('queueRefunds', reviewed.tokens?.refunds, out, 'its refund was put on hold', (r) => {
      for (const what of Object.keys(sum) as (keyof typeof sum)[]) sum[what] += r[what] ?? 0;
      filled ||= r.queued !== undefined;
      const corrected = [
        ...(sum.held > 0 ? [`${plural(sum.held, 'refund')} ${wasOrWere(sum.held)} put on hold`] : []),
        ...(sum.reduced > 0 ? [`${plural(sum.reduced, 'refund')} ${wasOrWere(sum.reduced)} lowered to what is owed or taken out`] : []),
      ].join(' and ');
      const text = sentences(
        filled && (sum.queued > 0 ? `${plural(sum.queued, 'refund')} ${wasOrWere(sum.queued)} added to the refund queue.` : 'An earlier run had already queued these refunds, and this one finished it.'),
        sum.raised > 0 && `${plural(sum.raised, 'refund')} queued earlier ${wasOrWere(sum.raised)} raised to what is owed now.`,
        corrected && `${corrected}.`,
        sum.cancelled > 0 && `${plural(sum.cancelled, 'replaced refund')} ${wasOrWere(sum.cancelled)} cancelled.`,
      );
      if (text || sum.recorded > 0) out.done = doneSoFar(filled ? 'Refunds queued' : 'Refund queue corrected', text, sum.recorded, r.stopped);
      else if (!r.remaining) out.done = canQueue(reviewed) ? { ...NOTHING_LEFT, text: 'These refunds were already queued, perhaps by someone else. Nothing was changed.' } : NOTHING_LEFT;
    });
  };
  const settleAll = async (reviewed: ClusterView, out: Outcome) => {
    const sum = { released: 0, cancelled: 0, recorded: 0 };
    await repeat<Progress & { released: number; cancelled: number }>('settleHeld', reviewed.tokens?.held, out, 'the refund was settled', (r) => {
      sum.released += r.released;
      sum.cancelled += r.cancelled;
      sum.recorded += r.recorded ?? 0;
      const nothing = sum.released + sum.cancelled === 0 && sum.recorded > 0;
      out.done = doneSoFar('Held refunds settled', nothing ? '' : `${plural(sum.released, 'refund')} went back in the refund queue and ${plural(sum.cancelled, 'refund')} ${wasOrWere(sum.cancelled)} cancelled.`, sum.recorded, r.stopped);
    });
  };

  // Everything sent is from the snapshot the dialog showed, never from a view that reloaded behind it.
  const run = async (action: Action, reviewed: ClusterView, refund?: ByHand) => {
    setConfirm(null);
    report(incidentKey, null);
    const out: Outcome = { skipped: [], arrived: [], unnoted: {} };
    try {
      if (action === 'accept') {
        await acceptAll(reviewed, out);
      } else if (action === 'refunds') {
        setBusy(canQueue(reviewed) ? 'Queueing proactive refunds…' : 'Correcting the refund queue…');
        await queueAll(reviewed, out);
      } else if (action === 'bug') {
        setBusy('Filing the cost bug…');
        const filed = await call<{ key: string; unlinked?: string[] }>('fileCostBug', { incidentKey, token: reviewed.tokens?.bug });
        const missing = filed.unlinked ?? [];
        out.done = {
          title: 'Cost bug filed',
          text: sentences(`${filed.key} is the cost bug for ${incidentKey}.`, missing.length > 0 && `Jira would not link it to ${missing.join(' and ')}.`),
          partly: missing.length > 0,
        };
      } else if (action === 'link') {
        setBusy('Adding the missing links…');
        const missing = (await call<{ unlinked?: string[] }>('addLinks', { incidentKey })).unlinked ?? [];
        out.done = missing.length > 0
          ? { title: 'Jira refused the links again', text: `${byCount(missing.length, 'The link', 'The links')} to ${missing.join(' and ')} ${byCount(missing.length, 'is', 'are')} still missing. You can add ${byCount(missing.length, 'it', 'them')} by hand.`, partly: true }
          : { title: 'Links added', text: 'No link is missing any more.' };
      } else if (refund && (action === 'release' || action === 'cancel')) {
        setBusy(action === 'release' ? 'Releasing the refund…' : 'Cancelling the refund…');
        const r = await call<{ released: string | null; notesMissing?: string[] }>('settleByHand', { incidentKey, orderId: refund.orderId, choice: action, token: refund.token });
        for (const key of r.notesMissing ?? []) out.unnoted[key] = 'the refund was settled';
        out.done = { title: 'Held refunds settled', text: r.released ? `${r.released} for ${refund.orderId} went back in the refund queue.` : `The refund for ${refund.orderId} was cancelled.` };
      } else {
        setBusy('Settling held refunds…');
        await settleAll(reviewed, out);
      }
    } catch (e) {
      out.error = messageOf(e);
      out.unsure = e instanceof NoAnswerError;
    }
    // Reported to the page before it reloads: this card may not be there afterwards. A run that failed part way
    // reports what it did, and the reload shows what is true now, so the next confirmation is about that.
    report(incidentKey, out);
    await onChanged();
    setBusy(null);
  };

  // Each confirmation leads with its consequence in one sentence, then the detail.
  const confirmText = (seen: ClusterView, refund?: ByHand): Record<Action, { title: string; lead: string; detail: string; go: string }> => ({
    accept:
      seen.openToAccept > 0
        ? {
            title: `Accept ${count(seen.openToAccept, 'dispute')}?`,
            lead:
              onAccept(seen) > 0
                ? `Their banks have already returned the money. Exhibita cancels the ${count(onAccept(seen), 'stuck refund')} on those payments, so no customer is paid twice.`
                : 'Their banks have already returned the money. No stuck refund is left to cancel on those payments.',
            detail: `${seen.pendingRepairs > 0 ? `Exhibita also cancels ${count(seen.pendingRepairs, 'refund')} still owed on ${closedOwing(seen)}, and posts a note ${byCount(seen.repairs.length, 'there', 'on each')}. ` : ''}` +
              "They are marked accepted in Jira as you, with the reason posted on each, and taken out of the proactive refund queue. Exhibita does not contact the processor: accept them in your processor's portal too. A dispute whose refund has reached the card since, or that was already submitted, is left for you to decide.",
            go: 'Accept them',
          }
        : {
            title: `Cancel ${count(seen.pendingRepairs, 'refund')} still owed?`,
            lead: `${byCount(seen.repairs.length, 'This dispute was', 'These disputes were')} already accepted or lost, so the bank returned the money. Exhibita cancels the ${count(seen.pendingRepairs, 'refund')} still owed on ${byCount(seen.repairs.length, 'it', 'them')}, so no customer is paid twice.`,
            detail: 'Only refunds that have not reached the card are cancelled.',
            go: 'Cancel them',
          },
    refunds: !canQueue(seen) && toCorrect(seen) > 0 ? {
      title: `Correct ${count(toCorrect(seen), 'queued refund')}?`,
      lead: sentences(
        ...corrections(seen),
        !!seen.unfinished && `${count(seen.unfinished, 'refund')} the queue replaced ${seen.unfinished === 1 ? 'is' : 'are'} cancelled, so a replay of the refund worker cannot pay twice.`,
      ),
      detail: 'Nothing new is queued, and each dispute gets a note that says why. Exhibita does not move money: ask the payments team whether any of these was already paid.',
      go: 'Correct them',
    } : !canQueue(seen) ? {
      title: `Cancel ${count(seen.unfinished ?? 0, 'replaced refund')}?`,
      lead: 'The refund queue took these over, but an earlier run stopped before cancelling them. Left as they are, a replay of the refund worker could pay the customer twice.',
      detail: 'Nothing new is queued. Only refunds that have not reached the card are cancelled.',
      go: 'Cancel them',
    } : {
      title: seen.toQueue && seen.toQueue.refunds !== seen.toQueue.customers ? `Queue ${queuedFor(seen)}?` : `Queue refunds for ${queuedFor(seen)}?`,
      lead: seen.toQueue?.already
        ? `Puts ${queuedFor(seen)} (${seen.toQueue.total}) in the proactive refund queue for the payments team, counting ${plural(seen.toQueue.already, 'refund')} an earlier run already queued. Exhibita does not move money.`
        : `Adds ${queuedFor(seen)} (${seen.toQueue?.total ?? 'withheld'}) to the proactive refund queue for the payments team. Exhibita does not move money.`,
      detail: sentences(
        'It opens one tracking work item and cancels their stuck refunds, which the queued refunds replace.',
        holdsFirst(seen.toQueue?.holdFirst ?? []),
        ...(toCorrect(seen) > 0 ? ['Refunds queued earlier are corrected too:', ...corrections(seen)] : []),
        !!seen.unfinished && `${count(seen.unfinished, 'refund')} that an earlier run replaced but did not cancel ${byCount(seen.unfinished, 'is', 'are')} cancelled.`,
      ),
      go: 'Queue them',
    },
    link: {
      title: 'Add the missing links?',
      lead: sentences(...unlinked(seen)),
      detail: 'Exhibita asks Jira again, as you. If you already added them by hand, this only clears the message.',
      go: 'Add them',
    },
    held: settleableIn(seen) === 0 ? {
      title: 'Write the missing records?',
      lead: untoldText(seen),
      detail: 'No refund is changed.',
      go: 'Write them',
    } : {
      title: 'Settle the held refunds?',
      lead: `Refunds held for ${count(seen.held?.won ?? 0, 'won dispute')} go back in the refund queue. Refunds held for ${count(seen.held?.lost ?? 0, 'lost dispute')} are cancelled, because the bank already returned the money.${seen.held?.credited ? ` ${count(seen.held.credited, 'refund')} the processor already returned ${seen.held.credited === 1 ? 'is' : 'are'} cancelled too.` : ''}${seen.held?.person ? ` ${count(seen.held.person, 'refund')} a person already chose to cancel ${seen.held.person === 1 ? 'is' : 'are'} cancelled, as they decided.` : ''}`,
      detail: 'Refunds whose disputes are still open, or that need a decision by hand, stay on hold. Exhibita does not move money.',
      go: 'Settle them',
    },
    release: {
      title: `Release ${refund?.release ?? ''} for ${refund?.orderId ?? ''}?`,
      lead: `Puts ${refund?.release ?? ''} back in the refund queue for the payments team. That is all that is still owed on this refund.`,
      detail: 'Check first that the customer was not already paid another way. Exhibita does not move money.',
      go: 'Release it',
    },
    cancel: {
      title: `Cancel the ${refund?.amount ?? ''} refund for ${refund?.orderId ?? ''}?`,
      lead: 'Takes it out of the refund queue for good. Do this when the customer has been paid, or is owed nothing more.',
      detail: refund?.release ? `Exhibita's records show ${refund.release} still owed on it.` : refund?.most ? `Up to ${refund.most} may still be owed on it. Check the charge at the processor first.` : 'Exhibita cannot show that anything is still owed on it.',
      go: 'Cancel it',
    },
    bug: {
      title: `File the cost bug on ${cluster.deployKey ?? incidentKey}?`,
      lead: `"${seen.plan.costBug?.summary ?? ''}"`,
      detail: sentences('Creates a bug with the cost breakdown, linked to the incident.', uncounted(seen)),
      go: 'File it',
    },
  });
  const dialog = confirm ? confirmText(confirm.reviewed, confirm.refund)[confirm.action] : null;
  const ask = (action: Action, refund?: ByHand) => setConfirm({ action, reviewed: view, ...(refund ? { refund } : {}) });

  const shown = view.disputes.slice(0, 12);
  // Disputes whose money settles a refund this incident dropped, although they are not linked to it themselves.
  const elsewhere = view.repairs.filter((key) => !view.disputes.some((d) => d.issueKey === key));
  // What a settle would act on: refunds whose dispute is decided. Nothing to do if none is.
  const settleable = settleableIn(view);
  // One on hold with no dispute is there because nothing on record stands behind it; its own line says so.
  const byHand = Math.max(0, (view.held?.byHand ?? 0) - (view.byHand ?? []).filter((r) => r.issueKeys.length === 0).length);
  const leftOut = (view.notQueued ?? []).filter((o) => !o.why);
  // While customers are left to queue, queueing them finishes this as well.
  const finishQueue = (!!view.unfinished || toCorrect(view) > 0) && view.tokens !== null && !canQueue(view);
  const missingLinks = unlinked(view);
  const notRead = (view.unread ?? []).filter((d) => !d.done);
  const onHold = view.held ? view.held.open + settleable + byHand : 0;
  return (
    <Box xcss={{ borderColor: 'color.border', borderStyle: 'solid', borderWidth: 'border.width', borderRadius: 'radius.medium', padding: 'space.200' }}>
      <Stack space="space.200">
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance="removed">Incident</Lozenge>
            <Link href={browse(incidentKey)}>{incidentKey}</Link>
            <Text weight="bold">{view.incidentTitle ?? ''}</Text>
          </Inline>
          {cluster.deployKey && (
            <Inline space="space.100" alignBlock="center">
              <Text color="color.text.subtle">Caused by</Text>
              <Link href={browse(cluster.deployKey)}>{cluster.deployKey}</Link>
              <Text color="color.text.subtle">{view.deployTitle ?? ''}</Text>
              <Text color="color.text.subtlest">(an explicit Jira link, not timing)</Text>
            </Inline>
          )}
        </Stack>

        {view.totalsWithheld && (
          <SectionMessage appearance="information" title="Some totals are withheld">
            <Text>{`This incident includes ${count(view.hiddenFromYou, 'dispute')} you do not have access to in Jira, so the cluster's totals are not shown to you.${view.openToAccept > 0 ? ' You can accept the disputes you can see.' : ''} Queueing refunds and filing the cost bug need someone who can see all of them.`}</Text>
          </SectionMessage>
        )}
        {view.incidentGone ? <Text>{`${incidentKey} can no longer be read as an incident, so only its refunds are left to settle here.`}</Text> : <Chain view={view} />}
        {!view.totalsWithheld && !!blast.disputesSoFar && view.openToAccept > 0 && <Stat value={`about ${plural(blast.analystHoursSavedByBulkAccept ?? 0, 'hour')}`} label="of analyst time saved by accepting together" />}

        {view.held && onHold > 0 && (
          <Text>{`${count(onHold, 'refund')} on hold because the customer disputed: ${view.held.open} still open, ${view.held.won} won, ${view.held.lost} lost${view.held.credited ? `, ${view.held.credited} already refunded` : ''}${view.held.person ? `, ${view.held.person} a person already chose to cancel` : ''}${byHand ? `, ${byHand} to decide by hand` : ''}.`}</Text>
        )}
        {byHand > 0 && (
          <Text color="color.text.subtle">{`${count(byHand, 'refund')} to decide by hand: the dispute ended, but it was smaller than the refund, part of the refund was already paid, or Exhibita could not check it.`}</Text>
        )}
        {(view.byHand ?? []).map((r) => (
          <Inline key={r.orderId} space="space.100" alignBlock="center" shouldWrap>
            <Text>{`${r.orderId}, ${r.amount} on hold: ${r.why}. ${r.release ? `${r.release} is still owed.` : r.most ? `Up to ${r.most} may still be owed. Look the charge up at the processor, pay by hand what it did not pay, then cancel this one.` : 'Exhibita cannot show that anything is still owed.'}`}</Text>
            {r.release && (
              <Button spacing="compact" isDisabled={!!busy} onClick={() => ask('release', r)}>
                {`Release ${r.release}`}
              </Button>
            )}
            <Button spacing="compact" appearance="subtle" isDisabled={!!busy} onClick={() => ask('cancel', r)}>
              Cancel this refund
            </Button>
          </Inline>
        ))}
        {toCorrect(view) > 0 && (
          <Text>
            {`${count(toCorrect(view), 'queued refund')} should not be paid as ${toCorrect(view) === 1 ? 'it stands' : 'they stand'}: ${[
              ...(view.queueFixes!.hold ? [`for ${view.queueFixes!.hold} the customer disputed`] : []),
              ...(view.queueFixes!.unclear ? [`for ${view.queueFixes!.unclear} nothing on record says which refund it replaced`] : []),
              ...(view.queueFixes!.credit ? [`for ${view.queueFixes!.credit} a credit on the charge may have paid it already, or another refund there`] : []),
              ...(view.queueFixes!.otherHalf ? [`for ${view.queueFixes!.otherHalf} the other half of the payment was refunded`] : []),
              ...(view.queueFixes!.bothHalves ? [`for ${view.queueFixes!.bothHalves} the other half of the payment has a refund as well, and only one is owed back`] : []),
              ...(view.queueFixes!.reduce ? [`${view.queueFixes!.reduce} ${view.queueFixes!.reduce === 1 ? 'is' : 'are'} for more than is still owed`] : []),
            ].join(', and ')}.`}
          </Text>
        )}
        {!!view.untold && <Text>{untoldText(view)}</Text>}
        {missingLinks.map((text) => (
          <Text key={text}>{text}</Text>
        ))}
        {!!view.unfinished && (
          <Text>{`${count(view.unfinished, 'refund')} that the queue replaced can still be paid, because an earlier run stopped before cancelling ${view.unfinished === 1 ? 'it' : 'them'}.`}</Text>
        )}
        {leftOut.length > 0 && (
          <Text>{`Pay by hand: ${leftOut.map((o) => `${o.orderId} (${o.amount})`).join(', ')}. The refund queue does not cover ${leftOut.length === 1 ? 'this refund' : 'these refunds'}, and nothing was cancelled for ${leftOut.length === 1 ? 'it' : 'them'}.`}</Text>
        )}
        {[...new Set((view.notQueued ?? []).flatMap((o) => o.why ?? []))].map((why) => (
          <Text key={why}>{`Check before paying: ${view.notQueued!.filter((o) => o.why === why).map((o) => `${o.orderId} (up to ${o.amount})`).join(', ')}, because ${why}. Look the charge up at the processor, then pay only what the customer is still missing.`}</Text>
        ))}
        {([undefined, 'returned-less', 'won', 'less-credit'] as const).map((why) => ({ why, list: (view.cancelledUnpaid ?? []).filter((o) => o.why === why) })).filter(({ list }) => list.length > 0).map(({ why, list }) => (
          <Text key={why ?? 'dropped'}>{`Pay by hand: ${list.map((o) => `${o.orderId} (${o.amount})`).join(', ')}. ${cancelledBecause(why, list.length)} Check first that the customer was not already paid another way.${list.some(byDispute) ? ` For ${list.filter(byDispute).map((o) => o.orderId).join(', ')}, a dispute may have paid some of it, or may still: take that off first.` : ''}${list.some((o) => o.otherHalf === true) ? ` For ${list.filter((o) => o.otherHalf === true).map((o) => o.orderId).join(', ')}, the processor refunded money on the other half of a payment taken twice, so the customer may have it back already.` : ''}${list.some((o) => o.otherHalf === 'owed') ? ` For ${list.filter((o) => o.otherHalf === 'owed').map((o) => o.orderId).join(', ')}, refunds are recorded on both halves of a payment taken twice, for more than is owed back: pay only one of them.` : ''}${list.some((o) => o.credit) ? ` For ${list.filter((o) => o.credit).map((o) => o.orderId).join(', ')}, money the processor refunded on the charge may have been this already: correct the refund queue first.` : ''}`}</Text>
        ))}
        {view.openToAccept > 0 && view.pendingRepairs > 0 && <Text>{`${count(view.pendingRepairs, 'refund')} ${byCount(view.pendingRepairs, 'is', 'are')} still owed on ${closedOwing(view)}.`}</Text>}
        {notRead.length > 0 && (
          <Text>{`${plural(notRead.length, 'open dispute')} not read yet (${notRead.map((d) => d.issueKey).join(', ')}) ${byCount(notRead.length, 'is on an order', 'are on orders')} this incident affected. The figures here do not count ${byCount(notRead.length, 'it', 'them')}.`}</Text>
        )}
        {!!view.awaitingNetwork && <Text color="color.text.subtle">{`${count(view.awaitingNetwork, 'dispute')} already submitted, waiting for the network's answer.`}</Text>}
        <Text>
          {shown.map((d, i) => (
            <React.Fragment key={d.issueKey}>
              {i > 0 ? ', ' : ''}
              <Link href={browse(d.issueKey)}>{d.issueKey}</Link>
              {` ${money(d.amount, d.currency)}${d.done ? ` (${d.status})` : ''}`}
            </React.Fragment>
          ))}
          {view.disputes.length > shown.length ? ` and ${view.disputes.length - shown.length} more` : ''}
          {view.hiddenFromYou ? `${shown.length > 0 ? `, plus ${view.hiddenFromYou}` : count(view.hiddenFromYou, 'dispute')} you do not have access to` : ''}
          {elsewhere.length > 0 ? `${shown.length > 0 || view.hiddenFromYou ? '; ' : ''}refunds are still open on closed ${elsewhere.length === 1 ? 'dispute' : 'disputes'} ${elsewhere.join(', ')}` : ''}
        </Text>

        <ModalTransition>
          {confirm && dialog && (
            <Modal onClose={() => setConfirm(null)}>
              <ModalHeader>
                <ModalTitle>{dialog.title}</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <Text weight="bold">{dialog.lead}</Text>
                  <Text>{dialog.detail}</Text>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={() => setConfirm(null)}>
                  Cancel
                </Button>
                <Button appearance="primary" onClick={() => run(confirm.action, confirm.reviewed, confirm.refund)}>
                  {dialog.go}
                </Button>
              </ModalFooter>
            </Modal>
          )}
        </ModalTransition>
        {busy && (
          <Inline space="space.100" alignBlock="center">
            <Spinner label={busy} />
            <Heading size="medium">{busy}</Heading>
          </Inline>
        )}
        {view.plan.review.length > 0 && (
          <SectionMessage appearance="information" title={`${count(view.plan.review.length, 'dispute')} here ${view.plan.review.length === 1 ? 'needs' : 'need'} a separate decision`}>
            {view.plan.review.map((r) => (
              <Text key={r.issueKey}>
                <Link href={browse(r.issueKey)}>{r.issueKey}</Link>
                {`: ${r.why}.`}
              </Text>
            ))}
          </SectionMessage>
        )}
        {outcome && <OutcomeMessages outcome={outcome} />}

        <Inline space="space.100" shouldWrap>
          {view.openToAccept > 0 ? (
            <Button appearance="primary" isDisabled={!!busy} onClick={() => ask('accept')}>
              {`Accept ${count(view.openToAccept, 'dispute')}`}
            </Button>
          ) : view.pendingRepairs > 0 ? (
            <Button appearance="primary" isDisabled={!!busy} onClick={() => ask('accept')}>
              {`Cancel ${count(view.pendingRepairs, 'refund')} still owed on closed disputes`}
            </Button>
          ) : view.disputes.length === 0 && view.hiddenFromYou ? null : view.unreadOpen || view.disputes.some((d) => !d.done) ? (
            <Lozenge appearance="moved">No dispute left to accept together</Lozenge>
          ) : view.disputes.length === 0 ? null : (
            <Lozenge appearance="success">{view.totalsWithheld ? 'Every dispute you can see is closed' : 'All disputes closed'}</Lozenge>
          )}
          {actions.refundsQueued ? (
            <Inline space="space.050" alignBlock="center">
              <Lozenge appearance="success">
                {view.queuedRefunds === null ? 'Refunds queued' : `${count(view.queuedRefunds, 'refund')} queued${!view.held && view.heldRefunds ? `, ${view.heldRefunds} on hold` : ''}`}
              </Lozenge>
              {actions.refundsQueued.trackingKey && <Link href={browse(actions.refundsQueued.trackingKey)}>{actions.refundsQueued.trackingKey}</Link>}
            </Inline>
          ) : view.tokens === null || view.incidentGone || finishQueue ? null : (
            <Button isDisabled={!!busy || !canQueue(view)} onClick={() => ask('refunds')}>
              {`Queue ${count(view.toQueue?.refunds ?? null, 'refund')}`}
            </Button>
          )}
          {finishQueue && (
            <Button isDisabled={!!busy} onClick={() => ask('refunds')}>
              {toCorrect(view) > 0 ? `Correct ${count(toCorrect(view), 'queued refund')}` : `Cancel ${count(view.unfinished!, 'replaced refund')}`}
            </Button>
          )}
          {(settleable > 0 || !!view.untold) && view.tokens?.held && (
            <Button isDisabled={!!busy} onClick={() => ask('held')}>
              {settleable > 0 ? 'Settle held refunds' : 'Write missing records'}
            </Button>
          )}
          {missingLinks.length > 0 && (
            <Button isDisabled={!!busy} onClick={() => ask('link')}>
              Add missing links
            </Button>
          )}
          {actions.costBug ? (
            <Inline space="space.050" alignBlock="center">
              <Lozenge appearance="success">Cost bug filed</Lozenge>
              <Link href={browse(actions.costBug.key)}>{actions.costBug.key}</Link>
            </Inline>
          ) : view.tokens === null || !blast.disputesSoFar ? null : (
            <Button isDisabled={!!busy} onClick={() => ask('bug')}>
              File cost bug
            </Button>
          )}
        </Inline>
      </Stack>
    </Box>
  );
}

interface QueueView {
  refreshAfterMs?: number | null;
  counts: { total: number; fight: number; accept: number; investigate: number; notAllRead?: number; readyToSubmit: number; overdue: number; awaitingOutcome?: number };
  atStake: string;
  // Open disputes whose amount is in none of these totals.
  amountsNotKnown?: number;
  dueThisWeek: number;
  dueThisWeekAtStake: string;
  // Open disputes in neither of the due figures, as their deadline is missing or cannot be read.
  deadlinesNotKnown?: number;
  setupUrl: string | null;
  items: { issueKey: string; dueDate: string | null; daysLeft: number | null; overdue: boolean; amountLabel: string; reasonLabel: string | null; recommendation: 'fight' | 'accept' | 'investigate' | null; coverage: string | null; notice?: Notice | null; canSubmit: boolean; submitted?: boolean; stoppedBy?: string | null }[];
}

const VERDICT = {
  fight: { text: 'Fight', appearance: 'success' },
  accept: { text: 'Accept', appearance: 'removed' },
  investigate: { text: 'Investigate', appearance: 'moved' },
} as const;

function CommandCenter({ view, read, onRetry, onOpenIncidents }: { view: View | null; read: Read<QueueView>; onRetry: () => void; onOpenIncidents: () => void }) {
  const queue = read.data;
  if (!queue) return read.error ? <ReadFailed read={read} title="The queue couldn't load" onRetry={onRetry} /> : <Spinner label="Reading the dispute queue" />;
  // Above whatever is shown from the last answer, an empty queue as well.
  const stale = <ReadFailed read={read} appearance="warning" title="These figures may be out of date" text={(error) => `Exhibita could not refresh the queue: ${error}`} onRetry={onRetry} />;
  // The queue lists open disputes only, so an empty one cannot tell a new site from one where every
  // dispute is closed: the wording is true of both.
  if (queue.counts.total === 0 && !view?.clusters.length) {
    return (
      <Stack space="space.200">
        {stale}
        <SectionMessage appearance="discovery" title={read.error ? 'No open disputes you could see when the queue was last read' : 'No open disputes you can see'}>
          <Stack space="space.100">
            <Text>
              {read.error ? '' : 'Nothing is waiting for a decision among the disputes you can see. '}Exhibita works on card disputes that arrive from your payment processor. To try it without one, a Jira admin can build a synthetic
              demo world (63 disputes with their evidence) from the setup page. To use it for real, send your processor's dispute webhooks to
              the address on the same page.
            </Text>
            {queue.setupUrl && <Link href={queue.setupUrl}>Open the Exhibita setup page</Link>}
          </Stack>
        </SectionMessage>
      </Stack>
    );
  }
  // A card can stay only for its held refunds: one dispute, or none, is no systemic cause.
  const top = view?.clusters.find((c) => c.blast.disputesSoFar === null || c.blast.disputesSoFar > 1);
  const head = {
    cells: ['Dispute', 'Due', 'Amount', 'Reason', 'Exhibita says', 'Evidence'].map((h) => ({ key: h, content: h })),
  };
  const rows = queue.items.map((i) => ({
    key: i.issueKey,
    cells: [
      { key: 'k', content: <Link href={`/browse/${i.issueKey}`}>{i.issueKey}</Link> },
      {
        key: 'd',
        content: (
          <Text color={i.overdue ? 'color.text.danger' : i.daysLeft !== null && i.daysLeft <= 3 ? 'color.text.warning' : 'color.text'}>
            {deadlineText(i)}
          </Text>
        ),
      },
      { key: 'a', content: i.amountLabel },
      { key: 'r', content: i.reasonLabel ?? '' },
      { key: 'v', content: i.recommendation ? <Lozenge appearance={VERDICT[i.recommendation].appearance}>{VERDICT[i.recommendation].text}</Lozenge> : <Lozenge>{NO_ANSWER}</Lozenge> },
      {
        key: 'c',
        // For Accept the checklist score is beside the point: the customer is right on something decisive.
        content:
          i.submitted
            ? 'Submitted, waiting for the outcome'
            : i.notice
            ? i.notice.label
            : i.recommendation === 'accept'
            ? 'Customer is right on a key point'
            : i.coverage === 'Not assessed'
              ? 'Review by hand'
              : `${i.coverage}${i.canSubmit ? ', ready to submit' : i.stoppedBy ? `, but ${i.stoppedBy}` : ''}`,
      },
    ],
  }));
  return (
    <Stack space="space.300">
      <Inline space="space.400" shouldWrap>
        <Stat value={`${queue.counts.total} open`} label={`At stake: ${queue.atStake}`} />
        <Stat value={`${queue.dueThisWeek} due this week`} label={`At stake: ${queue.dueThisWeekAtStake}`} />
        <Stat value={`${queue.counts.overdue} overdue`} label="past the respond-by date" />
        <Stat value={`${queue.counts.readyToSubmit} ready to submit`} label={`All open: ${queue.counts.fight} fight, ${queue.counts.accept} accept, ${queue.counts.investigate} investigate${queue.counts.notAllRead ? `, ${queue.counts.notAllRead} not all read` : ''}`} />
        {queue.counts.awaitingOutcome !== undefined && <Stat value={`${queue.counts.awaitingOutcome} awaiting an outcome`} label="submitted, not yet won or lost" />}
      </Inline>
      {!!queue.amountsNotKnown && <Text>{`${notInTheMoney(queue.amountsNotKnown)} If this stays, send the dispute event again.`}</Text>}
      {!!queue.deadlinesNotKnown && (
        <Text>{`${plural(queue.deadlinesNotKnown, 'dispute')} ${byCount(queue.deadlinesNotKnown, 'is', 'are')} not counted as due this week or as overdue, because ${byCount(queue.deadlinesNotKnown, 'its deadline is', 'their deadlines are')} not known.`}</Text>
      )}
      {stale}

      {top && (
        <SectionMessage appearance="warning" title={`Biggest systemic cause: ${top.cluster.incidentKey}${top.incidentTitle ? `, ${top.incidentTitle}` : ''}`}>
          <Text>
            {top.totalsWithheld
              ? `${top.disputes.length > 0 ? `${count(top.disputes.length, 'dispute')} you can see ${byCount(top.disputes.length, 'traces', 'trace')} to it. ` : ''}Its totals are unavailable to you, because it includes disputes you do not have access to.`
              : `${count(top.blast.disputesSoFar, 'dispute')} (${top.labels.cost} with fees) and ${count(top.blast.customersNotYetDisputed, 'customer')} not yet disputed (owed ${top.labels.owed}) trace to it.`}
          </Text>
          <Box>
            <Button appearance="subtle" onClick={onOpenIncidents}>
              See the incident and act on it
            </Button>
          </Box>
        </SectionMessage>
      )}

      <Stack space="space.100">
        <Heading size="medium">Next deadlines</Heading>
        <DynamicTable head={head} rows={rows} emptyView={<Text>No open disputes to list.</Text>} />
        {queue.counts.total > queue.items.length && <Text color="color.text.subtle">{`Showing the ${queue.items.length} soonest of ${queue.counts.total}.`}</Text>}
      </Stack>

      {view && view.insights.length > 0 && (
        <Stack space="space.100">
          <Heading size="medium">Why we lose disputes</Heading>
          <Text color="color.text.subtle">From closed disputes in the payment records. Counts only, never a prediction.</Text>
          {view.insights.map((i) => (
            <Text key={i.sentence}>{i.sentence}</Text>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

function Incidents({ view, outcomes, report, onChanged }: { view: View; outcomes: Record<string, Outcome>; report: Report; onChanged: () => Promise<void> }) {
  const listed = new Set(view.clusters.map((c) => c.cluster.incidentKey));
  return (
    <Stack space="space.400">
      <Text>
        Disputes grouped under the incident an explicit link says caused them, with the customers the same incident affected who have not disputed
        yet. Nothing here is grouped by timing alone.
      </Text>
      {!!view.unread && <Text>{`${plural(view.unread, 'dispute')} ${byCount(view.unread, 'is', 'are')} not counted here, because the evidence has not all been read.`}</Text>}
      {!!view.linkUnknown && (
        <Text>{`${plural(view.linkUnknown, 'dispute')} ${byCount(view.linkUnknown, 'is', 'are')} linked on record to an incident that cannot be read now, or could not be when ${byCount(view.linkUnknown, 'its', 'their')} evidence was collected. ${byCount(view.linkUnknown, 'It is', 'They are')} not counted for that incident here.`}</Text>
      )}
      {Object.entries(outcomes).filter(([key, outcome]) => !listed.has(key) && saysSomething(outcome)).map(([key, outcome]) => (
        <Stack key={key} space="space.100">
          <Text weight="bold">{`${key} is no longer listed here. The last action on it:`}</Text>
          <OutcomeMessages outcome={outcome} />
        </Stack>
      ))}
      {view.clusters.length === 0 ? (
        <SectionMessage appearance="information" title="No incident clusters to show">
          <Text>
            An incident is shown here when at least two disputes whose evidence has been read are linked to it, its work item can still be opened, and you can see it
            or one of its disputes.
          </Text>
        </SectionMessage>
      ) : (
        view.clusters.map((c) => <ClusterCard key={c.cluster.incidentKey} view={c} outcome={outcomes[c.cluster.incidentKey]} report={report} onChanged={onChanged} />)
      )}
      <Text color="color.text.subtlest">
        {`Assumptions: a dispute fee of ${view.assumptions.disputeFee} per your processor agreement, and ${view.assumptions.analystMinutesPerDispute} minutes of analyst time per dispute worked by hand.`}
      </Text>
    </Stack>
  );
}

function App() {
  const view = useRead(() => call<View>('getView'));
  const queue = useRead(() => call<QueueView>('getQueue', { watchDeadlines: true }));
  const [tab, setTab] = useState(0);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const report: Report = (incidentKey, outcome) => setOutcomes(({ [incidentKey]: _last, ...others }) => (outcome ? { ...others, [incidentKey]: outcome } : others));
  // The queue is read with the view, so the two tabs agree (F-29), but each may fail alone and hides only its own part.
  const load = async () => {
    await Promise.all([view.reload(), queue.reload()]);
  };
  useEffect(() => {
    void load();
    // The issue panel links straight to the incidents: .../incidents opens that tab.
    bridgeView
      .createHistory()
      .then((history) => {
        if (history.location.pathname.replace(/\/+$/, '').endsWith('/incidents')) setTab(1);
      })
      .catch(() => undefined);
    // A dispute that arrives while the page is open changes every figure on it (F-01).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sub = realtime.subscribeGlobal(DISPUTE_CREATED_CHANNEL, () => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), RELOAD_AFTER_MS);
    });
    return () => {
      clearTimeout(timer);
      void sub.then((s) => s.unsubscribe()).catch(() => undefined);
    };
  }, []);

  // The server knows about every deadline, including those beyond the first 15. Use its delay
  // rather than the browser clock, and leave a failed read for Try again.
  useEffect(() => {
    const delay = queue.data?.refreshAfterMs;
    if (delay == null || queue.loading || queue.error) return;
    const timer = setTimeout(() => void queue.reload(), Math.max(1000, delay));
    return () => clearTimeout(timer);
  }, [queue.data, queue.loading, queue.error]);

  const retry = () => void load();
  // Nothing at all to show: said once, not in each tab.
  if (view.error && queue.error && !view.data && !queue.data) {
    const why = [...new Set([view.error, queue.error])].join(' ');
    return <ReadFailed read={{ ...view, loading: view.loading || queue.loading }} title="Exhibita couldn't load this page" text={() => why} onRetry={retry} />;
  }

  // A failed reload keeps the page: replacing it would also drop the result of an action still running on it.
  return (
    <Stack space="space.100">
      {view.data ? (
        <ReadFailed read={view} appearance="warning" title="These figures may be out of date" text={(error) => `Exhibita could not refresh this page: ${error}`} onRetry={retry} />
      ) : (
        <ReadFailed read={view} title="The incidents couldn't load" onRetry={retry} />
      )}
      <Tabs id="exhibita-tabs" selected={tab} onChange={(i: number) => {
          setTab(i);
          void load();
        }}>
        <TabList>
          <Tab>Command center</Tab>
          <Tab>Incidents</Tab>
        </TabList>
        <TabPanel>
          <Box xcss={{ paddingBlock: 'space.200' }}>
            <CommandCenter view={view.data} read={queue} onRetry={retry} onOpenIncidents={() => {
                setTab(1);
                void load();
              }} />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={{ paddingBlock: 'space.200' }}>
            {view.data ? (
              <Incidents view={view.data} outcomes={outcomes} report={report} onChanged={load} />
            ) : view.error ? (
              <Text>No incidents are shown here, because they could not be read.</Text>
            ) : (
              <Spinner label="Tracing disputes to their causes" />
            )}
          </Box>
        </TabPanel>
      </Tabs>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
