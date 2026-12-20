import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Code,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  ProgressBar,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
} from '@forge/react';
import { realtime } from '@forge/bridge';
import { plural } from '../core/cluster/words';
import { messageOf, ReadFailed, useAction, useRead, type Read } from './asked';
import { call, NoAnswerError } from './call';

interface Setup {
  config: { projectKey: string; signatureThresholdMinor: number };
  /** False while the project the settings name is not in Jira; null when Jira would not say. */
  projectExists?: boolean | null;
  /** Disputes the webhook accepted that have no work item, and will get none unless somebody acts. */
  waiting?: string[];
  webhookUrl: string | null;
}

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

const SPIKE_CHANNEL = 'exhibita-platform-check';

interface SeedProgress {
  /** The setup shown to this admin, including the start time for demos saved before run ids. */
  run: string | null;
  status: 'idle' | 'running' | 'done' | 'failed';
  step: number;
  creatingProjects?: boolean;
  steps: string[];
  label: string;
  message: string;
  notes: string[];
  error: string | null;
  /** A removal was started and has not finished. */
  removing: boolean;
  /** Only while no demo is set up: how the last removal ended, and what it left for the admin to do. */
  removed?: string | null;
}

interface DemoCheck {
  total: number;
  found: number;
  matching: number;
  mismatches: { issueKey: string | null; externalId: string; scenario: string; expected: string; actual: string }[];
}

interface ValidationReport {
  passed: number;
  total: number;
  results: { id: number; title: string; expected: string; observed: string; passed: boolean }[];
}

/** Drives "Set up demo data": one bounded step per call until done or failed. */
type DemoWork = 'seed' | 'remove' | null;

interface Failure {
  text: string;
  /** No answer came back and the status could not be read either, so nobody knows how it ended. */
  unsure: boolean;
}

/** Why an action stopped, given what the status said afterwards, if it could be read. */
const failureOf = (e: unknown, now: SeedProgress | null): Failure => ({ text: messageOf(e), unsure: !now && e instanceof NoAnswerError });

interface DemoDataProps {
  work: DemoWork;
  setWork: (w: DemoWork) => void;
  status: Read<SeedProgress>;
  /** A test dispute is on its way: it belongs to the demo, so neither set-up nor removal may start under it. */
  testing: boolean;
}

function DemoData({ work, setWork, status, testing }: DemoDataProps) {
  const progress = status.data;
  const running = work === 'seed';
  const removing = work === 'remove';
  const [setupError, setSetupError] = useState<Failure | null>(null);
  const [removeError, setRemoveError] = useState<Failure | null>(null);
  // Why a removal did not start, while the demo is as it was.
  const [notRemoved, setNotRemoved] = useState<string | null>(null);
  const check = useAction();

  useEffect(() => void status.reload(), []);

  /** What was said about an earlier press is not about the one that starts now. */
  const startAfresh = () => {
    setSetupError(null);
    setRemoveError(null);
    setNotRemoved(null);
    setRemoveMessage(null);
    setRemoveDone(false);
    setDemoCheck(null);
    check.clear();
  };

  const go = async () => {
    setWork('seed');
    startAfresh();
    let previous: SeedProgress | null = null;
    let retriedProject = false;
    /** Setup ended because the demo went, which this page would otherwise pass over in silence. */
    const removedMeanwhile = async (p: SeedProgress | null) => {
      if (!previous || !p || !(p.status === 'idle' || p.removing)) return false;
      setSetupError({ text: 'The demo data was removed while setup was running, perhaps in another tab.', unsure: false });
      // Only a status read says how that removal ended.
      await status.reload();
      return true;
    };
    try {
      do {
        try {
          previous = previous
            ? await call<SeedProgress>('seedStep', { run: previous.run })
            : await call<SeedProgress>('seedStart');
        } catch (e) {
          // A lost reply can mean the work finished. Only resume a timed-out project step in the same running demo.
          const now = await call<SeedProgress>('seedStatus').catch(() => null);
          if (
            !retriedProject && e instanceof NoAnswerError && e.timedOut && previous?.creatingProjects && previous.run &&
            now?.status === 'running' && !now.removing && now.creatingProjects && now.run === previous.run && now.step === previous.step
          ) {
            retriedProject = true;
            status.set({ ...now, message: 'Jira is taking longer than usual. Retrying automatically. Keep this page open.' });
            await pause(2000);
            continue;
          }
          if (now) status.set(now);
          if (now?.status !== 'done' && !(await removedMeanwhile(now))) setSetupError(failureOf(e, now));
          return;
        }
        status.set(previous);
        // Another tab holds the lock, or Jira is still publishing: wait a moment instead of hammering.
        if (/another tab|still publishing/.test(previous.message)) await pause(2000);
      } while (previous.status === 'running' && !previous.removing);
      await removedMeanwhile(previous);
    } finally {
      setWork(null);
    }
  };

  const [confirmation, setConfirmation] = useState<{ run: string | null } | null>(null);
  const [demoCheck, setDemoCheck] = useState<DemoCheck | null>(null);
  const [removeMessage, setRemoveMessage] = useState<string | null>(null);
  const [removeDone, setRemoveDone] = useState(false);

  const remove = async () => {
    const run = progress?.run;
    setConfirmation(null);
    setWork('remove');
    startAfresh();
    if (paused) {
      // It may have moved on, or even finished, since the page last looked: what was confirmed is not there any more.
      try {
        const now = await call<SeedProgress>('seedStatus');
        if (now.status !== 'running' || now.step !== progress.step) {
          status.set(now);
          setNotRemoved('The demo has moved on since this page last looked, so another tab may be working on it. If one is, let it finish there. Otherwise see where it stands now, then try again.');
          setWork(null);
          return;
        }
      } catch (e) {
        setNotRemoved(`Exhibita could not check whether setup is still running: ${messageOf(e)}`);
        setWork(null);
        return;
      }
    }
    try {
      for (;;) {
        const r = await call<{ status: string; message: string; busy?: boolean; settingUp?: boolean; changed?: boolean }>('removeStep', { run });
        if (r.changed) {
          setNotRemoved(r.message);
          await status.reload();
          return;
        }
        if (r.settingUp) {
          setNotRemoved('Setup is still running, perhaps in another tab. Let it finish there. If no tab is running it, try again in a minute.');
          await status.reload();
          return;
        }
        setRemoveMessage(r.message);
        if (r.status !== 'running') break;
        if (r.busy) await pause(2000);
      }
      setRemoveDone(true);
      // It is gone whatever the status read below says, so a failure there is not a failed removal.
      status.set(null);
      await call<SeedProgress>('seedStatus').then(status.set, () => undefined);
    } catch (e) {
      // Once started, only finishing the removal is possible. Assume it did start if the status cannot be read.
      const now = await call<SeedProgress>('seedStatus').catch(() => null);
      status.set(now ?? (progress && { ...progress, removing: true }));
      // When only the last answer was lost, the status says how the removal ended: that is not a failure.
      if (!(now?.status === 'idle' && now.removed)) setRemoveError(failureOf(e, now));
    } finally {
      setWork(null);
    }
  };

  const total = progress?.steps.length ?? 1;
  const unfinished = !!progress?.removing && !removing;
  const done = progress?.status === 'done' && !progress.removing;
  // Only an error the server caught makes it "failed": a step that was cut off, or a page that was closed, leaves it
  // "running" with nobody running it. Nor can this page tell that from another tab at work, so it says both.
  const paused = progress?.status === 'running' && !progress.removing && !running && !removing;
  const closing = !progress || progress.status === 'idle' ? progress?.removed || (removeDone && removeMessage) || null : null;
  return (
    <Stack space="space.100">
      <Heading size="medium">Demo data</Heading>
      <Text>
        Builds a synthetic demo world: the Disputes, Customer support, Incidents and Deploys projects, policy pages in Confluence, orders and
        payments, and 63 disputes with their evidence. Takes about 2 minutes. Keep this page open while it runs.
      </Text>
      <Box>
        <Button appearance="primary" isDisabled={running || removing || unfinished || done || testing} onClick={go}>
          {running ? 'Setting up…' : done ? 'Demo data is set up' : paused || (progress?.status === 'failed' && !progress.removing) ? 'Resume demo setup' : 'Set up demo data'}
        </Button>
      </Box>
      <ReadFailed read={status} title="Exhibita could not read whether the demo is set up" />
      {progress && progress.status !== 'idle' && !removing && !unfinished && (
        <Stack space="space.050">
          <ProgressBar value={done ? 1 : progress.step / total} appearance={done ? 'success' : 'default'} ariaLabel="Demo setup progress" />
          <Text>
            {done ? 'Done.' : `Step ${progress.step + 1} of ${total}: ${progress.label}.`} {progress.message}
          </Text>
        </Stack>
      )}
      {progress?.notes.map((n) => (
        <SectionMessage key={n} appearance="warning">
          <Text>{n}</Text>
        </SectionMessage>
      ))}
      {done && !running && !removing && (
        <Stack space="space.075">
          <Box>
            <Button
              onClick={() =>
                check.run(async () => {
                  setDemoCheck(null);
                  const result = await call<DemoCheck | null>('checkDemo');
                  setDemoCheck(result);
                  // No demo to check any more: it was removed elsewhere, so show where things stand.
                  if (!result) await status.reload();
                })
              }
              isDisabled={check.busy}
            >
              {check.busy ? 'Checking every demo dispute…' : 'Check the demo disputes'}
            </Button>
          </Box>
          {check.error && (
            <SectionMessage appearance="error" title="The demo disputes could not be checked">
              <Text>{check.error}</Text>
            </SectionMessage>
          )}
          {demoCheck && (
            <SectionMessage appearance={demoCheck.mismatches.length === 0 ? 'success' : 'warning'}>
              <Text>
                {demoCheck.matching} of {demoCheck.total} demo disputes reach the recommendation the scenario intends.
              </Text>
              {demoCheck.mismatches.slice(0, 10).map((m) => (
                <Text key={m.externalId}>
                  {m.issueKey ?? m.externalId}: expected {m.expected}, got {m.actual} ({m.scenario})
                </Text>
              ))}
            </SectionMessage>
          )}
        </Stack>
      )}
      {unfinished && (
        <SectionMessage appearance="warning" title="Removal was not finished">
          <Text>
            Part of the demo data is already gone. If the removal is still running in another tab, let it finish there. Otherwise continue it
            here: it carries on where it stopped.
          </Text>
          <Button appearance="primary" isDisabled={testing} onClick={remove}>
            Continue removing
          </Button>
        </SectionMessage>
      )}
      {paused && !setupError && (
        <SectionMessage appearance="warning" title="Setup was not finished">
          <Text>If it is still running in another tab, let it finish there. Otherwise resume it here: it carries on where it stopped.</Text>
        </SectionMessage>
      )}
      {(done || paused || progress?.status === 'failed') && !running && !removing && !unfinished && (
        <Box>
          {confirmation && confirmation.run === progress.run ? (
            <SectionMessage appearance="warning" title="Remove all demo data?">
              {paused && <Text>Setup was not finished. If another tab is still running it, let it finish there first.</Text>}
              <Text>
                Permanently deletes the projects and the Confluence space that setup created, the demo disputes with their defense packs and
                stored records, and the demo rows in the payment tables. This cannot be undone: with the one exception
                below, projects and spaces deleted here do not go to the trash. Comments and
                edits people made on demo work items and pages go with them.
              </Text>
              <Text>
                A project or space where Exhibita finds anything else, such as a real dispute, a work item, a page or a blog post someone added,
                archived ones too, is kept, and only the demo's own items in it are deleted. When it is done, a message here names whatever was kept and anything
                you need to delete by hand.
              </Text>
              <Text>
                Exhibita finds only what you or its own account can open. Whiteboards, databases, unpublished drafts, pages already in the trash and pages restricted so that
                neither can open them are not checked and are deleted with the space. So are work items neither can see, with their project. Move
                anything you want to keep first. If Jira shows that a project may hold such work items, or Exhibita could not check every
                work item number in it for archived ones, the project goes to the Jira trash instead, where it can be restored.
              </Text>
              <Text>
                Check the archive before continuing. Beyond the highest known work item number, Exhibita stops after 400 or more consecutive unused numbers.
                Any archived work items beyond that gap can be permanently deleted with the project. Move them out of the project first.
              </Text>
              <Inline space="space.100">
                <Button appearance="danger" isDisabled={testing} onClick={remove}>
                  Remove demo data
                </Button>
                <Button appearance="subtle" onClick={() => setConfirmation(null)}>
                  Cancel
                </Button>
              </Inline>
            </SectionMessage>
          ) : (
            <Button appearance="subtle" isDisabled={testing} onClick={() => setConfirmation({ run: progress.run })}>
              Remove demo data
            </Button>
          )}
        </Box>
      )}
      {removing && (
        <Inline space="space.100" alignBlock="center">
          <Spinner label="Removing demo data" />
          <Text>{removeMessage ?? 'Removing demo data…'}</Text>
        </Inline>
      )}
      {!removing && !running && closing && (
        <SectionMessage appearance="success" title="Removal finished">
          <Text>{closing}</Text>
        </SectionMessage>
      )}
      {notRemoved && (
        <SectionMessage appearance="warning" title="Nothing was removed">
          <Text>{notRemoved}</Text>
        </SectionMessage>
      )}
      {removeError && (
        <SectionMessage appearance={removeError.unsure ? 'warning' : 'error'} title={removeError.unsure ? 'No answer came back, so the demo data may have been removed' : 'Demo data could not be removed'}>
          <Text>{removeError.text}</Text>
          <Text>{`Whatever was removed stays removed.${unfinished ? ' Continue to carry on from there.' : ''}`}</Text>
        </SectionMessage>
      )}
      {!removing && !removeError && ((!unfinished && progress?.error) || setupError) && (
        <SectionMessage appearance={setupError?.unsure ? 'warning' : 'error'} title={setupError?.unsure ? 'No answer came back, so setup may have gone on' : 'Demo setup stopped'}>
          <Text>{setupError?.unsure ? setupError.text : (!unfinished && progress?.error) || setupError?.text}</Text>
          {setupError?.unsure ? (
            <Text>Everything done so far is kept. Press the button above to carry on: steps that are done are not done twice.</Text>
          ) : (
            progress && progress.status !== 'idle' && !unfinished && <Text>Everything done so far is kept. Fix the cause, then resume.</Text>
          )}
        </SectionMessage>
      )}
    </Stack>
  );
}

interface SentTestDispute {
  externalId: string;
  orderId: string;
  amount: number;
  currency: string;
  /** The incident this customer's proactive refund was queued after, if one was queued. */
  queuedAfter: string | null;
  /** False when the queue gave no answer: the dispute may still arrive. */
  confirmed?: boolean;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends a signed test dispute through the real webhook code and follows it to its work item. */
function TestDispute({ locked, busy, setBusy }: { locked: boolean; busy: boolean; setBusy: (busy: boolean) => void }) {
  const [sent, setSent] = useState<SentTestDispute | null>(null);
  const [issueKey, setIssueKey] = useState<string | null>(null);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [waitedOut, setWaitedOut] = useState(false);
  const [error, setError] = useState<{ text: string; unsure: boolean } | null>(null);
  // Failing to check on a dispute that was already sent is not the same as failing to send it.
  const [statusError, setStatusError] = useState<string | null>(null);

  /** Wait for the work item of a dispute that was sent. `timed`: from the press that sent it, so the time means something. */
  const follow = async (externalId: string, from: number, timed: boolean) => {
    setStatusError(null);
    setWaitedOut(false);
    try {
      // Every second for the first half minute, so the time shown is close to when the work item appeared.
      while (Date.now() - from < 60_000) {
        await pause(Date.now() - from < 30_000 ? 1000 : 3000);
        const status = await call<{ issueKey: string | null }>('testDisputeStatus', { externalId });
        if (status.issueKey) {
          setSeconds(timed ? Math.round((Date.now() - from) / 1000) : null);
          setIssueKey(status.issueKey);
          return;
        }
      }
      setWaitedOut(true);
    } catch (e) {
      setStatusError(messageOf(e));
    }
  };

  const lookAgain = async () => {
    if (!sent) return;
    setBusy(true);
    try {
      await follow(sent.externalId, Date.now(), false);
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    setBusy(true);
    setError(null);
    setStatusError(null);
    setSent(null);
    setIssueKey(null);
    setSeconds(null);
    setWaitedOut(false);
    const clicked = Date.now();
    try {
      let s: SentTestDispute;
      try {
        s = await call<SentTestDispute>('sendTestDispute');
      } catch (e) {
        setError({ text: messageOf(e), unsure: e instanceof NoAnswerError });
        return;
      }
      setSent(s);
      await follow(s.externalId, clicked, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack space="space.100">
      <Heading size="medium">Try a live dispute</Heading>
      <Text>
        Sends a new "credit not processed" dispute for a demo customer whose refund an incident stopped. It is signed with this site's webhook secret and goes through the same code
        as a processor's webhook: signature check, validation, the queue, a new work item, evidence collection and any Automation rule. It runs inside Exhibita, so nothing leaves Atlassian.
      </Text>
      <Box>
        <Button appearance="primary" isDisabled={busy || locked} onClick={send}>
          {busy ? (sent ? 'Waiting for the work item…' : 'Sending…') : 'Send a test dispute'}
        </Button>
      </Box>
      {busy && <Spinner label={sent ? 'Waiting for the work item' : 'Sending a test dispute'} />}
      {sent && (
        <Stack space="space.050">
          <Text>
            {sent.confirmed === false
              ? `Sent ${sent.externalId} for order ${sent.orderId}, but the queue gave no answer. It may still arrive. "Remove demo data" removes it if it does.`
              : `Sent ${sent.externalId} for order ${sent.orderId}. The webhook verified the signature and queued it.`}
          </Text>
          {sent.queuedAfter && <Text>{`This customer is one of those queued for a proactive refund after ${sent.queuedAfter}.`}</Text>}
        </Stack>
      )}
      {issueKey && (
        <SectionMessage appearance="success" title={`Jira case appeared as ${issueKey}${seconds === null ? '' : ` after ${plural(seconds, 'second')}`}`}>
          <Text>
            <Link href={`/browse/${issueKey}`}>{`Open ${issueKey}`}</Link>
            {' and its Exhibita evidence panel to see what Exhibita found. This customer was hit by the same incident as the cluster on the Exhibita page, so the dispute traces to it. If you added the Automation rule in the quick start, Exhibita Analyst posts a cited internal note within a minute.'}
          </Text>
        </SectionMessage>
      )}
      {waitedOut && (
        <Text>
          {sent?.confirmed === false
            ? 'No work item has appeared, so the dispute was probably not queued. You can send another.'
            : 'The work item is taking longer than usual. Look in the disputes project in a minute.'}
        </Text>
      )}
      {statusError && (
        <SectionMessage appearance="warning" title="The test dispute was sent, but Exhibita could not check for its work item">
          <Text>{`${statusError} Look in the disputes project in a minute.`}</Text>
        </SectionMessage>
      )}
      {(statusError || waitedOut) && (
        <Box>
          <Button isDisabled={busy || locked} onClick={lookAgain}>
            Look again
          </Button>
        </Box>
      )}
      {error && (
        <SectionMessage appearance={error.unsure ? 'warning' : 'error'} title={error.unsure ? 'No answer came back, so the test dispute may have been sent' : 'The test dispute was not sent'}>
          <Text>{error.text}</Text>
          {error.unsure && <Text>Look in the disputes project in a minute. "Remove demo data" removes it if it arrives.</Text>}
        </SectionMessage>
      )}
    </Stack>
  );
}

function ValidationSuite({ locked }: { locked: boolean }) {
  const [report, setReport] = useState<ValidationReport | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Stack space="space.100">
      <Heading size="medium">Validation suite</Heading>
      <Text>Ten synthetic disputes, each checking one behaviour of the decision engine. The same cases run in the app's automated tests.</Text>
      <Box>
        <Button
          isDisabled={busy || locked}
          onClick={() =>
            run(async () => {
              setReport(null);
              setReport(await call<ValidationReport>('runValidation'));
            })
          }
        >
          {busy ? 'Running…' : 'Run validation suite'}
        </Button>
      </Box>
      {error && (
        <SectionMessage appearance="error" title="The validation suite did not run">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      {report && (
        <Stack space="space.075">
          <Text weight="bold">
            {report.passed} of {report.total} passed
          </Text>
          {report.results.map((r) => (
            <Inline key={r.id} space="space.100" alignBlock="center">
              <Lozenge appearance={r.passed ? 'success' : 'removed'}>{r.passed ? 'Pass' : 'Fail'}</Lozenge>
              <Text>
                {r.id}. {r.title}: {r.observed}
              </Text>
            </Inline>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

function App() {
  const setup = useRead(() => call<Setup>('getSetup'));
  const demo = useRead(() => call<SeedProgress>('seedStatus'));
  const savedKey = setup.data?.config.projectKey;
  // What was typed and not saved yet. Null: the field shows the saved key.
  const [typed, setTyped] = useState<string | null>(null);
  const projectKey = typed ?? savedKey ?? '';
  const [secret, setSecret] = useState<string | null>(null);
  const [checks, setChecks] = useState<CheckResult[] | null>(null);
  const [realtimeSeen, setRealtimeSeen] = useState(false);
  // Only a message that arrives after the checks were started counts for this run of them.
  const armed = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [confirmSecret, setConfirmSecret] = useState(false);
  const [demoWork, setDemoWork] = useState<DemoWork>(null);
  const [testing, setTesting] = useState(false);
  const locked = demoWork !== null;
  // Each says what became of itself; they only wait for each other.
  const saving = useAction();
  const making = useAction();
  const replacing = useAction();
  const checking = useAction();
  const busy = saving.busy || making.busy || replacing.busy || checking.busy;
  // "Set up this project" works on the saved key, so it must be the one on screen.
  const keyUnsaved = setup.data !== null && projectKey !== savedKey;

  useEffect(() => {
    void setup.reload();
    const sub = realtime.subscribeGlobal(SPIKE_CHANNEL, () => {
      if (armed.current) setRealtimeSeen(true);
    });
    return () => {
      void sub.then((s) => s.unsubscribe());
    };
  }, []);

  const save = () =>
    saving.run(async () => {
      setSaved(null);
      const done = ({ config, projectExists, waiting, webhookUrl = setup.data?.webhookUrl ?? null }: Pick<Setup, 'config' | 'projectExists' | 'waiting'> & { webhookUrl?: string | null }) => {
        setup.set({ config, projectExists, waiting, webhookUrl });
        setTyped(null);
        setSaved(projectExists === false ? 'Saved.' : `Saved. New disputes are created in ${config.projectKey}.`);
        making.clear();
      };
      try {
        done(await call<Pick<Setup, 'config' | 'projectExists' | 'waiting'>>('saveSetup', { projectKey }));
      } catch (e) {
        if (!(e instanceof NoAnswerError)) throw e;
        // Only the answer may be lost: the key that is stored now says whether it was saved.
        const now = await call<Setup>('getSetup').catch(() => null);
        if (!now) throw e;
        if (now.config.projectKey !== projectKey) throw new Error(e.message);
        done(now);
      }
    });

  // Setting up or removing the demo can make or delete the disputes project.
  const worked = useRef(false);
  useEffect(() => {
    if (demoWork) worked.current = true;
    else if (worked.current) void setup.reload();
  }, [demoWork]);

  if (!setup.data && !setup.error) return <Spinner label="Loading Exhibita setup" />;

  return (
    <Stack space="space.300">
      <DemoData work={demoWork} setWork={setDemoWork} status={demo} testing={testing} />

      <TestDispute locked={locked || !!demo.data?.removing} busy={testing} setBusy={setTesting} />

      <ValidationSuite locked={locked} />

      <Stack space="space.050">
        <Heading size="large">Using real disputes</Heading>
        <Text>Not needed for the demo. Point a Stripe-compatible processor at the webhook below and choose the project disputes are created in.</Text>
      </Stack>

      <ReadFailed read={setup} title="Exhibita could not read the settings" isDisabled={saving.busy} />

      <Stack space="space.100">
        <Heading size="medium">Disputes project</Heading>
        <Text>The Jira Service Management project where disputes are created.</Text>
        {setup.data?.projectExists === false && !locked && (
          <SectionMessage appearance="warning" title={`There is no project ${setup.data?.config.projectKey} that Exhibita can find`}>
            <Text>
              Real disputes cannot be taken in: the webhook refuses them until the project exists or you save another key. Processors send a
              refused dispute again for a while. Afterwards, send any they gave up on again from there.
            </Text>
          </SectionMessage>
        )}
        {!!setup.data?.waiting?.length && !locked && (
          <SectionMessage appearance="warning" title={`${setup.data.waiting.length === 1 ? '1 accepted dispute has' : `${setup.data.waiting.length} accepted disputes have`} no work item yet`}>
            <Text>{setup.data.waiting.join(', ')}</Text>
            <Text>
              Exhibita tries to make one for 24 hours after a dispute arrived, and needs the disputes project for it. Send any that are older again
              from the processor: a dispute that did get its work item is not made twice.
            </Text>
          </SectionMessage>
        )}
        <Label labelFor="projectKey">Disputes project key</Label>
        <Inline space="space.100" alignBlock="end">
          <Textfield
            id="projectKey"
            name="projectKey"
            value={projectKey}
            isDisabled={!setup.data}
            onChange={(e) => {
              setTyped(e.target.value.toUpperCase());
              setSaved(null);
            }}
          />
          {/* A save and a read of the settings wait for each other, so neither undoes what the other brought. */}
          <Button isDisabled={busy || locked || !setup.data || setup.loading} onClick={save}>
            Save
          </Button>
        </Inline>
        {saved && (
          <SectionMessage appearance="success">
            <Text>{saved}</Text>
          </SectionMessage>
        )}
        {saving.error && (
          <SectionMessage appearance={saving.unsure ? 'warning' : 'error'} title={saving.unsure ? 'No answer came back, so the key may have been saved' : 'The project key could not be saved'}>
            <Text>{saving.error}</Text>
            {saving.unsure && <Text>Press Save again to be sure. Saving the same key twice does no harm.</Text>}
          </SectionMessage>
        )}
        <Box>
          <Button
            isDisabled={busy || locked || keyUnsaved || !setup.data}
            onClick={() =>
              making.run(async () => {
                setNotice(null);
                const r = await call<{ project: { key: string; name: string }; created: boolean; rolesAdded: string[] }>('createProject');
                void setup.reload();
                const roles = r.rolesAdded.length ? ` Added you to ${r.rolesAdded.join(' and ')}.` : ' You already have the admin and agent roles.';
                setNotice(`${r.created ? 'Created' : 'Found'} ${r.project.name} (${r.project.key}).${roles}`);
              })
            }
          >
            {making.busy ? 'Setting up the project…' : 'Set up this project'}
          </Button>
        </Box>
        {keyUnsaved && <Text>Save the new key first. This button sets up the saved project.</Text>}
        {notice && (
          <SectionMessage appearance="success">
            <Text>{notice}</Text>
          </SectionMessage>
        )}
        {making.error && (
          <SectionMessage appearance="error" title="The project could not be set up">
            <Text>{making.error}</Text>
            {making.unsure && <Text>No answer came back, so it may have been made all the same. Press the button again to see: a project that is there is found, not made twice.</Text>}
          </SectionMessage>
        )}
      </Stack>

      <Stack space="space.100">
        <Heading size="medium">Dispute webhook</Heading>
        <Text>{'Send dispute events in a Stripe-compatible format to this address. Sign each one with the webhook secret the way Stripe does: an x-exhibita-signature (or stripe-signature) header of t=<unix time>,v1=<HMAC-SHA256 of "t.body">. Requests older than five minutes are refused.'}</Text>
        {setup.data?.webhookUrl && <Code>{setup.data.webhookUrl}</Code>}
        {setup.data && !setup.data.webhookUrl && !setup.error && (
          <Inline space="space.100" alignBlock="center">
            <Text>The address could not be read.</Text>
            <Button isDisabled={setup.loading || saving.busy} onClick={() => void setup.reload()}>
              {setup.loading ? 'Trying again…' : 'Try again'}
            </Button>
          </Inline>
        )}
        <Box>
          {confirmSecret ? (
            <SectionMessage appearance="warning" title="Replace the webhook secret?">
              <Text>The current secret stops working at once. Update the processor with the new one, or its webhooks will be refused.</Text>
              <Inline space="space.100">
                <Button
                  appearance="danger"
                  isDisabled={busy}
                  onClick={() =>
                    void replacing.run(async () => {
                      setConfirmSecret(false);
                      // From here on the one on screen may be dead, and only this call's answer can name the new one.
                      setSecret(null);
                      setSecret((await call<{ secret: string }>('rotateSecret')).secret);
                    })
                  }
                >
                  Replace the secret
                </Button>
                <Button appearance="subtle" onClick={() => setConfirmSecret(false)}>
                  Cancel
                </Button>
              </Inline>
            </SectionMessage>
          ) : (
            <Button isDisabled={busy || locked} onClick={() => setConfirmSecret(true)}>
              Create new webhook secret
            </Button>
          )}
        </Box>
        {replacing.busy && <Spinner label="Replacing the webhook secret" />}
        {replacing.error && (
          <SectionMessage appearance="error" title="Exhibita cannot show a new webhook secret">
            <Text>{replacing.error}</Text>
            <Text>The secret may or may not have been replaced, and neither the old one nor a new one can be shown. Create another one and give it to the processor. Until then its webhooks may be refused.</Text>
          </SectionMessage>
        )}
        {secret && (
          <SectionMessage appearance="warning" title="Copy this secret now">
            <Text>It won't be shown again. Creating a new one, here or in another tab, replaces it.</Text>
            <Code>{secret}</Code>
          </SectionMessage>
        )}
      </Stack>

      <Stack space="space.100">
        <Heading size="medium">Platform checks</Heading>
        <Box>
          <Button
            appearance="primary"
            isDisabled={busy || locked}
            onClick={() =>
              checking.run(async () => {
                setChecks(null);
                // A message seen during an earlier run says nothing about this one.
                armed.current = true;
                setRealtimeSeen(false);
                setChecks((await call<{ results: CheckResult[] }>('runChecks')).results);
              })
            }
          >
            {checking.busy ? 'Running checks…' : 'Run checks'}
          </Button>
        </Box>
        {checking.error && (
          <SectionMessage appearance="error" title="The checks did not run">
            <Text>{checking.error}</Text>
          </SectionMessage>
        )}
        {checks?.map((c) => (
          <Inline key={c.name} space="space.100" alignBlock="center">
            <Lozenge appearance={c.ok ? 'success' : 'removed'}>{c.ok ? 'Pass' : 'Fail'}</Lozenge>
            <Text>
              {c.name}: {c.detail}
            </Text>
          </Inline>
        ))}
        {checks && (
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={realtimeSeen ? 'success' : 'moved'}>{realtimeSeen ? 'Pass' : 'Waiting'}</Lozenge>
            <Text>Realtime message received by this page</Text>
          </Inline>
        )}
      </Stack>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
