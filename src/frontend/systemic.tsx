import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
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
  SectionMessage,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
} from '@forge/react';
import { formatAmount } from '../core/money';
import { view as bridgeView } from '@forge/bridge';
import { call } from './call';

interface ClusterView {
  cluster: { incidentKey: string; deployKey: string | null; disputes: { issueKey: string }[] };
  blast: { disputesSoFar: number; customersNotYetDisputed: number; analystHoursSavedByBulkAccept: number };
  plan: { accept: { issueKey: string; refundIds: string[] }[]; voidRefunds: { refundId: string }[]; costBug: { summary: string } };
  incidentTitle: string | null;
  deployTitle: string | null;
  disputes: { issueKey: string; amount: number; currency: string; status: string; done: boolean }[];
  openToAccept: number;
  pendingRepairs: number;
  hiddenFromYou?: number;
  totalsWithheld?: boolean;
  actions: {
    accepted?: { at: string; count: number };
    refundsQueued?: { at: string; count: number; trackingKey: string | null };
    costBug?: { at: string; key: string };
  };
  queuedRefunds: number;
  labels: { disputed: string; cost: string; owed: string };
}

interface View {
  clusters: ClusterView[];
  insights: { sentence: string }[];
  assumptions: { disputeFee: string; analystMinutesPerDispute: number };
}

type Pending = { incidentKey: string; action: 'accept' | 'refunds' | 'bug' } | null;

const browse = (key: string) => `/browse/${key}`;
const money = formatAmount;
/** "1 dispute", "2 disputes": a count with its noun in the right number. */
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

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

const Arrow = () => <Heading size="xxlarge">→</Heading>;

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
          <ChainNode big={[count(blast.customersNotYetDisputed, 'customer'), `owed ${labels.owed}`]} small="have not disputed yet" emphasis />
        </>
      )}
    </Inline>
  );
}

function ClusterCard({ view, onChanged }: { view: ClusterView; onChanged: () => Promise<void> }) {
  const { cluster, blast, plan, actions } = view;
  const [confirm, setConfirm] = useState<Pending>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<{ issueKey: string; why: string }[]>([]);
  const incidentKey = cluster.incidentKey;
  const stuck = plan.voidRefunds.length;

  const run = async (action: 'accept' | 'refunds' | 'bug') => {
    setConfirm(null);
    setError(null);
    try {
      if (action === 'accept') {
        const left = new Map<string, string>();
        let remaining = Math.max(view.openToAccept, 1);
        while (remaining > 0) {
          setBusy(`Accepting disputes, ${remaining} to go…`);
          const step = await call<{ remaining: number; skipped: { issueKey: string; why: string }[] }>('acceptStep', { incidentKey });
          for (const s of step.skipped) left.set(s.issueKey, s.why);
          remaining = step.remaining;
        }
        setSkipped([...left].map(([issueKey, why]) => ({ issueKey, why })));
      } else if (action === 'refunds') {
        setBusy('Queueing proactive refunds…');
        await call('queueRefunds', { incidentKey });
      } else {
        setBusy('Filing the cost bug…');
        await call('fileCostBug', { incidentKey });
      }
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // Each confirmation leads with its consequence in one sentence, then the detail.
  const CONFIRM: Record<'accept' | 'refunds' | 'bug', { title: string; lead: string; detail: string; go: string }> = {
    accept:
      view.openToAccept > 0
        ? {
            title: `Accept ${count(view.openToAccept, 'dispute')}?`,
            lead: `Their banks have already returned the money. Exhibita cancels the ${count(stuck, 'stuck refund')} on those payments, so no customer is paid twice.`,
            detail:
              "They are marked accepted in Jira as you, with the reason posted on each, and taken out of the proactive refund queue. Exhibita does not contact the processor: accept them in your processor's portal too. A dispute whose refund has reached the card since, or that was already submitted, is left for you to decide.",
            go: 'Accept them',
          }
        : {
            title: `Cancel ${count(view.pendingRepairs, 'refund')} still owed?`,
            lead: `These disputes were already accepted. Exhibita cancels the ${count(view.pendingRepairs, 'refund')} still owed on them, so no customer is paid twice.`,
            detail: 'Only refunds that have not reached the card are cancelled.',
            go: 'Cancel them',
          },
    refunds: {
      title: `Queue refunds for ${count(blast.customersNotYetDisputed, 'customer')}?`,
      lead: `Adds ${count(blast.customersNotYetDisputed, 'customer')} (${view.labels.owed}) to the proactive refund queue for the payments team. Exhibita does not move money.`,
      detail: 'It opens one tracking work item and cancels their stuck refunds, which the queued refunds replace.',
      go: 'Queue them',
    },
    bug: {
      title: `File the cost bug on ${cluster.deployKey ?? incidentKey}?`,
      lead: `"${plan.costBug.summary}"`,
      detail: 'Creates a bug with the cost breakdown, linked to the incident.',
      go: 'File it',
    },
  };

  const shown = view.disputes.slice(0, 12);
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
            <Text>{`This incident includes ${count(view.hiddenFromYou ?? 0, 'dispute')} you do not have access to in Jira, so the cluster's totals are not shown to you. Actions you take apply only to the disputes you can see.`}</Text>
          </SectionMessage>
        )}
        <Chain view={view} />
        {!view.totalsWithheld && <Stat value={`about ${blast.analystHoursSavedByBulkAccept} hours`} label="of analyst time saved by accepting together" />}

        <Text>
          {shown.map((d, i) => (
            <React.Fragment key={d.issueKey}>
              {i > 0 ? ', ' : ''}
              <Link href={browse(d.issueKey)}>{d.issueKey}</Link>
              {` ${money(d.amount, d.currency)}${d.done ? ` (${d.status})` : ''}`}
            </React.Fragment>
          ))}
          {view.disputes.length > shown.length ? ` and ${view.disputes.length - shown.length} more` : ''}
          {view.hiddenFromYou ? `, plus ${view.hiddenFromYou} you do not have access to` : ''}
        </Text>

        <ModalTransition>
          {confirm && (
            <Modal onClose={() => setConfirm(null)}>
              <ModalHeader>
                <ModalTitle>{CONFIRM[confirm.action].title}</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <Text weight="bold">{CONFIRM[confirm.action].lead}</Text>
                  <Text>{CONFIRM[confirm.action].detail}</Text>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={() => setConfirm(null)}>
                  Cancel
                </Button>
                <Button appearance="primary" onClick={() => run(confirm.action)}>
                  {CONFIRM[confirm.action].go}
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
        {error && (
          <SectionMessage appearance="error" title="That did not finish">
            <Text>{error}</Text>
            <Text>Whatever was done is kept; running it again carries on from there.</Text>
          </SectionMessage>
        )}

        <Inline space="space.100" shouldWrap>
          {view.openToAccept > 0 ? (
            <Button appearance="primary" isDisabled={!!busy} onClick={() => setConfirm({ incidentKey, action: 'accept' })}>
              {`Accept ${count(view.openToAccept, 'dispute')}`}
            </Button>
          ) : view.pendingRepairs > 0 ? (
            <Button appearance="primary" isDisabled={!!busy} onClick={() => setConfirm({ incidentKey, action: 'accept' })}>
              {`Cancel ${count(view.pendingRepairs, 'refund')} still owed on accepted disputes`}
            </Button>
          ) : (
            <Lozenge appearance="success">All disputes accepted</Lozenge>
          )}
          {actions.refundsQueued ? (
            <Inline space="space.050" alignBlock="center">
              <Lozenge appearance="success">{`${count(actions.refundsQueued.count, 'refund')} queued`}</Lozenge>
              {actions.refundsQueued.trackingKey && <Link href={browse(actions.refundsQueued.trackingKey)}>{actions.refundsQueued.trackingKey}</Link>}
            </Inline>
          ) : (
            <Button isDisabled={!!busy || blast.customersNotYetDisputed === 0} onClick={() => setConfirm({ incidentKey, action: 'refunds' })}>
              {`Queue ${count(blast.customersNotYetDisputed, 'refund')}`}
            </Button>
          )}
          {actions.costBug ? (
            <Inline space="space.050" alignBlock="center">
              <Lozenge appearance="success">Cost bug filed</Lozenge>
              <Link href={browse(actions.costBug.key)}>{actions.costBug.key}</Link>
            </Inline>
          ) : (
            <Button isDisabled={!!busy} onClick={() => setConfirm({ incidentKey, action: 'bug' })}>
              File cost bug
            </Button>
          )}
        </Inline>
      </Stack>
    </Box>
  );
}

interface QueueView {
  counts: { total: number; fight: number; accept: number; investigate: number; readyToSubmit: number; overdue: number };
  atStake: string;
  dueThisWeek: number;
  dueThisWeekAtStake: string;
  setupUrl: string | null;
  items: { issueKey: string; dueDate: string | null; daysLeft: number | null; overdue: boolean; amountLabel: string; reasonLabel: string | null; recommendation: 'fight' | 'accept' | 'investigate'; coverage: string; canSubmit: boolean }[];
}

const VERDICT = {
  fight: { text: 'Fight', appearance: 'success' },
  accept: { text: 'Accept', appearance: 'removed' },
  investigate: { text: 'Investigate', appearance: 'moved' },
} as const;

function CommandCenter({ view, onOpenIncidents }: { view: View | null; onOpenIncidents: () => void }) {
  const [queue, setQueue] = useState<QueueView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<QueueView>('getQueue').then(setQueue).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  if (error) {
    return (
      <SectionMessage appearance="error" title="The queue couldn't load">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }
  if (!queue) return <Spinner label="Reading the dispute queue" />;
  if (queue.counts.total === 0 && !view?.clusters.length) {
    return (
      <SectionMessage appearance="discovery" title="No disputes yet">
        <Stack space="space.100">
          <Text>
            Exhibita works on card disputes that arrive from your payment processor. To try it without one, a Jira admin can build a synthetic
            demo world (63 disputes with their evidence) from the setup page. To use it for real, send your processor's dispute webhooks to
            the address on the same page.
          </Text>
          {queue.setupUrl && <Link href={queue.setupUrl}>Open the Exhibita setup page</Link>}
        </Stack>
      </SectionMessage>
    );
  }
  const top = view?.clusters[0];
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
            {i.dueDate ? `${i.dueDate.slice(0, 10)} (${i.overdue ? `${-i.daysLeft!} days overdue` : `${i.daysLeft} days`})` : 'No date'}
          </Text>
        ),
      },
      { key: 'a', content: i.amountLabel },
      { key: 'r', content: i.reasonLabel ?? '' },
      { key: 'v', content: <Lozenge appearance={VERDICT[i.recommendation].appearance}>{VERDICT[i.recommendation].text}</Lozenge> },
      {
        key: 'c',
        // For Accept the checklist score is beside the point: the customer is right on something decisive.
        content:
          i.recommendation === 'accept'
            ? 'Customer is right on a key point'
            : i.coverage === 'Not assessed'
              ? 'Review by hand'
              : i.recommendation === 'investigate' && i.coverage === 'Strong'
                ? 'Strong, but the challenge found a problem'
                : `${i.coverage}${i.canSubmit ? ', ready to submit' : ''}`,
      },
    ],
  }));
  return (
    <Stack space="space.300">
      <Inline space="space.400" shouldWrap>
        <Stat value={`${queue.counts.total} open`} label={`${queue.atStake} at stake`} />
        <Stat value={`${queue.dueThisWeek} due this week`} label={`${queue.dueThisWeekAtStake} at stake`} />
        <Stat value={`${queue.counts.overdue} overdue`} label="past the respond-by date" />
        <Stat value={`${queue.counts.readyToSubmit} ready to submit`} label={`All open: ${queue.counts.fight} fight, ${queue.counts.accept} accept, ${queue.counts.investigate} investigate`} />
      </Inline>

      {top && (
        <SectionMessage appearance="warning" title={`Biggest systemic cause: ${top.cluster.incidentKey}${top.incidentTitle ? `, ${top.incidentTitle}` : ''}`}>
          <Text>
            {`${count(top.blast.disputesSoFar, 'dispute')} (${top.labels.cost} with fees) and ${count(top.blast.customersNotYetDisputed, 'customer')} not yet disputed (${top.labels.owed} owed) trace to it.`}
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
        <DynamicTable head={head} rows={rows} emptyView={<Text>No open disputes.</Text>} />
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

function Incidents({ view, onChanged }: { view: View; onChanged: () => Promise<void> }) {
  return (
    <Stack space="space.400">
      <Text>
        Disputes grouped under the incident an explicit link says caused them, with the customers the same incident affected who have not disputed
        yet. Nothing here is grouped by timing alone.
      </Text>
      {view.clusters.length === 0 ? (
        <SectionMessage appearance="information" title="No incident clusters">
          <Text>No two disputes are linked to the same incident. Clusters appear here when they are.</Text>
        </SectionMessage>
      ) : (
        view.clusters.map((c) => <ClusterCard key={c.cluster.incidentKey} view={c} onChanged={onChanged} />)
      )}
      <Text color="color.text.subtlest">
        {`Assumptions: a dispute fee of ${view.assumptions.disputeFee} per your processor agreement, and ${view.assumptions.analystMinutesPerDispute} minutes of analyst time per dispute worked by hand.`}
      </Text>
    </Stack>
  );
}

function App() {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState(0);
  const load = async () => {
    try {
      setView(await call<View>('getView'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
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
  }, []);

  if (error) {
    return (
      <SectionMessage appearance="error" title="Exhibita couldn't load this page">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }

  return (
    <Tabs id="exhibita-tabs" selected={tab} onChange={(i: number) => setTab(i)}>
      <TabList>
        <Tab>Command center</Tab>
        <Tab>Incidents</Tab>
      </TabList>
      <TabPanel>
        <Box xcss={{ paddingBlock: 'space.200' }}>
          <CommandCenter view={view} onOpenIncidents={() => setTab(1)} />
        </Box>
      </TabPanel>
      <TabPanel>
        <Box xcss={{ paddingBlock: 'space.200' }}>{view ? <Incidents view={view} onChanged={load} /> : <Spinner label="Tracing disputes to their causes" />}</Box>
      </TabPanel>
    </Tabs>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
