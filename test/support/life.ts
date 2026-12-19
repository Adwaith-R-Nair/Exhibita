// One random life of a site: the demo is set up, disputes arrive in pieces, evidence changes, people accept, submit,
// build packs, press the buttons of the incidents page, move, delete and edit things, the demo is removed and set up
// again. Calls fail or lose their answer, and some overlap. After every step each surface must say the same, the
// submit gate must agree with it, and nothing anybody owns may be gone or written to. Used by
// test/lib/journey.test.ts, which installs the stand-ins this needs.

import { vi } from 'vitest';
import * as actions from '../../src/actions/index';
import { collectEvidence } from '../../src/core/collect';
import { generateWorld } from '../../src/core/demo';
import { signPayload } from '../../src/core/intake/signature';
import { canonicalJson, collectionComplete } from '../../src/core/record';
import type { Dispute } from '../../src/core/types';
import { processIntake } from '../../src/intake/consumer';
import { handleIntake } from '../../src/intake/webtrigger';
import { buildCollectInput } from '../../src/lib/collect-input';
import { getConfig } from '../../src/lib/config';
import { evaluateRecord, verdictNow } from '../../src/lib/evaluate-issue';
import { reportAccounts } from '../../src/lib/privacy';
import { loadOpenQueue } from '../../src/lib/queue';
import { readStoredRecord } from '../../src/lib/records';
import type { SeedState } from '../../src/lib/seed';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { validateSubmit } from '../../src/validator/submit';
import { arm, dead, disarm, fault, type Err } from './faulty';
import { addCommentTo, addIssue, addProject, apiModule, archived, findIssue, gate, hidden, httpHooks, invoke, issues, kvHooks, moveIssue, pages, projects, queued, renameProject, reply, reset, runSql, sqlHooks, store, type FakeIssue } from './forge';
import { admin, installFullSite, kvKeys, resetSite, site } from './fullsite';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- answers of the app, read as a page would
interface Delivery { body: Json; retryCount: number; retryData?: unknown; due: number }
interface LedgerDispute { id: string; order: string | null; chargeOrder: string | null; key: string }
type LiveDispute = LedgerDispute & { issue: FakeIssue };
/** What the processor's events said of one dispute so far. `conflict` once two of them disagreed, or it was deleted. */
interface Told { facts: Record<string, string>; conflict: boolean; order: Json; charge: Json; reason: string; code: string; created: number }

const REASONS = [['product_not_received', '13.1'], ['product_unacceptable', '13.3'], ['duplicate', '12.6.1'], ['fraudulent', '10.4'], ['subscription_canceled', '13.2'], ['credit_not_processed', '13.6']] as const;
const SAID = ['I never received my order, nothing arrived.', 'I cancelled this and you still charged me', 'It stopped working, very disappointed. I want a refund please', 'Thanks, it arrived fine'];
const DONE = ['Won', 'Lost', 'Accepted'];
const OVER = ['Submitted', ...DONE];
const STATE = 'demo:seed:v1';
const isDemoId = (id: string) => /^dp_(demo|test)_/.test(id);
/** The dispute a work item was made for, as intake writes it in the description. */
const madeForOf = (i: FakeIssue) => /Processor dispute: (\S+?)"/.exec(JSON.stringify(i.description))?.[1];
const projectOf = (key: string) => key.split('-')[0]!;

/** xorshift: small, and the same on every machine. */
export const random = (seed: number) => {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
};

export class Life {
  readonly wrong: string[] = [];
  readonly log: string[] = [];
  /** What this life got to see, so a run can show that it tested something. */
  readonly seen = { submitted: 0, packs: 0, faults: 0, judged: 0, removals: 0, pages: 0, presses: 0, lost: 0, slow: 0 };
  private readonly rnd: () => number;
  private world!: ReturnType<typeof generateWorld>;
  private pending: Delivery[] = [];
  private sent = 0;
  private readonly told = new Map<string, Told>();
  /** Events the processor gave up on, as Forge drops one after a day. */
  private readonly dropped = new Set<string>();
  /** Real ones among them that got no work item, until it has been checked that somebody is told. */
  private readonly lost = new Set<string>();
  /** Work items, pages and refunds people made. The first two must never be deleted by the app. */
  private readonly ownItems = new Set<string>();
  private readonly ownPages = new Set<string>();
  private ownRefunds: string[] = [];
  /** Which dispute each pack page was made for, also when the answer to making it was lost. */
  private readonly packPages = new Map<string, string>();
  private readonly closedPages = new Set<string>();
  /** Work items whose last collection failed in front of the person who asked for it: it stays incomplete until they ask again. */
  private readonly toldIncomplete = new Set<string>();
  /** Orders whose refund a person released by hand, whatever became of the dispute. */
  private readonly releasedByHand = new Set<string>();
  private readonly packedWith = new Map<string, { builtAt: string; evidence: string }>();

  constructor(private readonly seed: number) { this.rnd = random(seed); }

  async run(steps: number): Promise<string[]> {
    await this.start();
    for (let i = 0; i < steps && !this.wrong.length; i++) await this.step();
    if (!this.wrong.length) { await this.deliverAll(); await this.checkAll(true); }
    return this.wrong;
  }

  // --- Chance and time --------------------------------------------------------------------------------

  private int(n: number) { return Math.floor(this.rnd() * n); }
  private pick<T>(from: readonly T[]): T { return from[this.int(from.length)]!; }
  private chance(p: number) { return this.rnd() < p; }
  private wait(ms: number) { vi.setSystemTime(new Date(Date.now() + ms)); }
  private fail(what: string) { if (process.env.LIFE_LOG) (require('node:fs') as typeof import('node:fs')).writeFileSync(process.env.LIFE_LOG, this.log.join('\n')); this.wrong.push(`[life ${this.seed}, step ${this.log.length}] ${what}\n  after: ${this.log.slice(-8).join('\n         ')}`); }

  /** One of the next `within` calls fails, before or after it took effect. Sometimes every later one fails too. */
  private breakOne(within: number) {
    const before = this.chance(0.5);
    arm(1 + this.int(within), before ? 'before' : 'after', this.pick<Err>(before ? ['timeout', 500, 429] : ['timeout', 500]));
    dead.want = this.chance(0.3);
  }
  private mend() {
    if (fault.hit && fault.fired) { this.seen.faults++; this.log.push(`  failed: ${fault.firedKind}`); }
    disarm();
  }
  /** Two things at once, their calls taking turns at random. */
  private async together(a: () => Promise<unknown>, b: () => Promise<unknown>) {
    if (this.chance(0.4)) { this.breakOne(120); dead.want = false; }
    const turn = async () => { for (let i = this.int(4); i > 0; i--) await new Promise((r) => setImmediate(r)); };
    const http = async () => { await turn(); };
    kvHooks.push(turn); sqlHooks.push(turn); httpHooks.unshift(http);
    await Promise.all([a(), b()]);
    kvHooks.splice(kvHooks.indexOf(turn), 1); sqlHooks.splice(sqlHooks.indexOf(turn), 1); httpHooks.splice(httpHooks.indexOf(http), 1);
  }

  // --- The site ---------------------------------------------------------------------------------------

  private ledger(): LedgerDispute[] {
    return runSql('SELECT external_id, order_id, charge_order_id, issue_key FROM disputes').map((r) => ({ id: String(r.external_id), order: r.order_id as string | null, chargeOrder: r.charge_order_id as string | null, key: String(r.issue_key) }));
  }
  /** Real disputes that were accepted and have no work item yet. */
  private notMade() { return this.ledger().filter((d) => !isDemoId(d.id) && d.key.startsWith('pending:')).map((d) => d.id); }
  /** Those with a work item. The key of a deleted one can be another's by now, and then its row says nothing of that one. */
  private live(): LiveDispute[] { return this.ledger().flatMap((d) => { const issue = findIssue(d.key); return issue && madeForOf(issue) === d.id ? [{ ...d, issue }] : []; }); }
  private someDispute(): LiveDispute | undefined { const all = this.live(); return all.length ? this.pick(all) : undefined; }
  /** The dispute a work item says it holds, as Jira answers. Anybody can edit that. */
  private holds(i: FakeIssue) { return String((i.properties.exhibita as Json)?.dispute?.externalId ?? ''); }
  /** Made before the demo that is set up now, by more than two clocks can differ. */
  private isOlder(i: FakeIssue) { const s = this.setup(); return s !== undefined && Date.parse(i.created) < Date.parse(s.startedAt); }
  private setup() { return store.get(STATE) as SeedState | undefined; }

  private async start() {
    reset(); resetSite(); disarm();
    vi.setSystemTime(new Date('2026-12-18T00:00:00.000Z'));
    httpHooks.push((q) => {
      const page = q.as === 'user' && q.product === 'confluence' ? /\/wiki\/api\/v2\/pages\/(\w+)/.exec(q.path)?.[1] : undefined;
      if (page && this.closedPages.has(page)) return reply(404, {});
      return q.path.includes('/remotelink') ? reply(201, {}) : undefined;
    });
    installFullSite();
    httpHooks.unshift((q) => this.notToOthers(q.method, q.path, q.body as Json));
    addProject('OPS');
    site.names.set('OPS', 'Operations');
    for (let i = 0; i < 2; i++) this.ownItems.add(addIssue('OPS', { summary: `ops ${i}` }).id);
    // Work of somebody's own from projects that are gone. Its old keys are ones the demo is about to use again.
    for (const [project, n] of [['DSP', 8], ['SUP', 24], ['INC', 1], ['DEP', 3]] as const) {
      for (let i = 1; i <= n; i++) if (this.chance(0.3)) this.ownItems.add(addIssue(project, { key: `${project}-${i}`, summary: 'ours' }).id);
      for (const i of [...issues.values()]) if (projectOf(i.key) === project) moveIssue(i.key, 'OPS');
      await apiModule.default.asUser().requestJira(`/rest/api/3/project/${project}`, { method: 'DELETE' } as never);
    }
    await this.setUpDemo();
  }

  private async setUpDemo() {
    await admin('seedStart').catch(() => undefined);
    for (let i = 0; ; i++) {
      if (i === 500) throw new Error('setup never finished');
      if (this.chance(0.04)) this.breakOne(8);
      const at = await admin<Json>('seedStep').catch((e: Error) => ({ status: 'threw', message: e.message }));
      this.mend();
      if (at.status === 'done') break;
      if (/another tab/.test(at.message ?? '')) this.wait(30_000);
      if (at.status === 'failed' || at.__exhibitaError) { this.wait(61_000); await admin('seedStart').catch(() => undefined); }
    }
    const { seed, now, notes, disputesKey } = this.setup()!;
    this.world = generateWorld({ seed, now });
    // What an earlier demo left in the disputes project is never taken over (LIFE-5), so a note has to say it is there.
    const older = [...issues.values()].filter((i) => projectOf(i.key) === disputesKey && !archived.has(i.id) && i.labels.includes('exhibita-demo') && isDemoId(this.holds(i)) && this.isOlder(i));
    if (older.length && !notes.some((n) => n.startsWith(`${disputesKey} still holds `))) this.fail(`setup does not say that ${older.map((i) => i.key)} of an earlier demo are there: ${notes}`);
    // A few of the demo's disputes are enough, always with two of the cluster. Which ones is chance.
    const byId = new Map(queued.splice(0).map((q) => [(q.body as Json).dispute.externalId as string, q.body as Json]));
    const shuffled = [...byId.values()].map((body) => ({ body, at: this.rnd() })).sort((a, b) => a.at - b.at).map(({ body }) => body);
    const inCluster = (b: Json) => b.dispute.reasonCode === 'visa-13.6';
    for (const body of [...shuffled.filter((b) => !inCluster(b)).slice(0, 6), ...shuffled.filter(inCluster).slice(0, 2)]) this.pending.push({ body, retryCount: 0, due: Date.now() });
    this.log.push('the demo is set up');
  }

  // --- Deliveries -------------------------------------------------------------------------------------

  private takeQueued() { for (const { body } of queued.splice(0)) this.pending.push({ body, retryCount: 0, due: Date.now() }); }

  private async deliver(p: Delivery) {
    const id = p.body.dispute.externalId as string;
    this.pending = this.pending.filter((x) => x !== p);
    if (p.due > Date.now()) vi.setSystemTime(new Date(p.due));
    let again: Json;
    let error = '';
    try {
      again = await processIntake({ body: p.body, retryContext: { retryCount: p.retryCount, retryReason: '', retryData: p.retryData } } as never);
    } catch (e) {
      error = (e as Error).message;
      again = { retryOptions: { retryAfter: 30 } };
      this.log.push(`  taking in ${id} failed: ${error.slice(0, 80)}`);
    }
    // Forge drops an event after a day. One for a project that is gone would otherwise be asked for until then.
    if (p.retryCount > 5 && /not found. Set the project/.test(error)) {
      this.dropped.add(id);
      if (!isDemoId(id) && !this.live().some((d) => d.id === id)) this.lost.add(id);
      return;
    }
    if (again) this.pending.push({ body: p.body, retryCount: p.retryCount + 1, retryData: again.retryOptions.retryData, due: Date.now() + again.retryOptions.retryAfter * 1000 });
    if (p.retryCount === 40) this.fail(`the event of ${id} was asked for ${p.retryCount} times`);
  }
  private async deliverAll() {
    this.takeQueued();
    for (let i = 0; this.pending.length && i < 400; i++) await this.deliver(this.pending.reduce((a, b) => (b.due < a.due ? b : a)));
    if (this.pending.length) this.fail(`the queue never empties: ${this.pending.map((p) => p.body.dispute.externalId)}`);
  }

  /** The event of a dispute the ledger does not have yet, if possible one of the merchant's own. */
  private async notTakenIn(): Promise<Delivery | undefined> {
    if (!this.pending.some((p) => !isDemoId(p.body.dispute.externalId))) await this.sendEvent();
    this.takeQueued();
    const known = new Set(this.ledger().map((d) => d.id));
    const fresh = this.pending.filter((p) => !known.has(p.body.dispute.externalId));
    const real = fresh.filter((p) => !isDemoId(p.body.dispute.externalId));
    return fresh.length ? this.pick(real.length ? real : fresh) : undefined;
  }

  /** Jira makes a work item and its answer is lost. Before the event comes again, the disputes project may be another, or the work item moved. */
  private async loseCreate() {
    const p = await this.notTakenIn();
    if (!p) return;
    const id = p.body.dispute.externalId as string;
    arm('http jira POST /rest/api/3/issue$', 'after', this.pick<Err>(['timeout', 500]));
    await this.deliver(p);
    const lost = fault.fired;
    this.mend();
    const made = [...issues.values()].find((i) => madeForOf(i) === id);
    this.log.push(`the answer to making the work item of ${id} is ${lost ? `lost: ${made?.key}` : 'not lost'}`);
    if (!lost || !made) return;
    this.seen.lost++;
    if (this.chance(0.3)) this.log.push(`somebody moves it to ${moveIssue(made.key, 'OPS')}`);
    if (this.chance(0.6)) await this.sendDisputesTo(this.pick(['OPS', 'DSP']));
  }

  /** Jira carries a create out only after another delivery made the work item, and one call about the two may fail. */
  private async slowCreate() {
    const p = await this.notTakenIn();
    if (!p) return;
    const g = gate();
    let held = false;
    const hold = async (q: { method: string; path: string }) => {
      if (!held && q.method === 'POST' && q.path === '/rest/api/3/issue') { held = true; await g.hold(); }
      return undefined;
    };
    httpHooks.unshift(hold);
    const slow = this.deliver(p);
    await Promise.race([g.arrived, slow]);
    if (held) {
      this.wait(4 * 60_000);
      await this.deliver({ ...p, due: Date.now() });
      const call = this.pick(['GET', 'DELETE', null]);
      if (call) arm(`http jira ${call} /rest/api/3/issue/`, this.chance(0.5) ? 'before' : 'after', this.pick<Err>(['timeout', 500, 429]));
      this.seen.slow++;
      this.log.push(`making the work item of ${p.body.dispute.externalId} took minutes${call ? `, and a ${call} fails` : ''}`);
      g.open();
    }
    await slow;
    httpHooks.splice(httpHooks.indexOf(hold), 1);
    this.mend();
  }

  private async sendDisputesTo(projectKey: string) {
    await admin('saveSetup', { ...(await getConfig()), projectKey });
    this.log.push(`disputes go to ${projectKey}`);
  }

  /** A new dispute from the processor, or another event of one it sent before. Each event names only some of the facts. */
  private async sendEvent() {
    let id: string;
    if (this.told.size && this.chance(0.6)) id = this.pick([...this.told.keys()]);
    else {
      const taken = new Set([...this.told.values()].map((t) => t.order.id));
      const disputed = new Map(this.world.disputes.map((d) => [(d.payload as Json).data.object.metadata.order_id as string, d as Json]));
      const wanted = this.chance(0.6);
      const order = this.pick(this.world.orders.filter((o) => !taken.has(o.id) && disputed.has(o.id) === wanted));
      const charges = this.world.charges.filter((c) => c.orderId === order.id);
      if (!charges.length) return;
      const like = disputed.get(order.id);
      const [reason, code] = (like && this.chance(0.7) ? REASONS.find((r) => `visa-${r[1]}` === like.reasonCode) : undefined) ?? this.pick(REASONS);
      id = `dp_real_${this.seed}_${this.sent++}`;
      this.told.set(id, { facts: {}, conflict: false, order, charge: this.pick(charges), reason, code, created: Math.floor(Date.now() / 1000) });
    }
    const t = this.told.get(id)!;
    const facts: Record<string, string> = {};
    if (this.chance(0.55)) facts.order = t.order.id;
    if (this.chance(0.55)) facts.charge = t.charge.id;
    if (this.chance(0.55)) facts.brand = 'visa';
    if (this.chance(0.6)) facts.reason = t.reason;
    if (facts.brand && this.chance(0.7)) facts.code = t.code;
    if (this.chance(0.15)) {
      t.conflict = true;
      this.pick([
        () => { facts.order = this.pick(this.world.orders).id; },
        () => { facts.charge = this.pick(this.world.charges).id; },
        () => { facts.brand = 'mastercard'; delete facts.code; },
        () => { facts.order = 'ORD-UNKNOWN-1'; },
      ])();
    }
    const { order, charge, reason, brand, code } = facts;
    const body = JSON.stringify({
      id: `evt_${this.log.length}`, type: 'charge.dispute.created', created: t.created,
      data: { object: {
        id, amount: t.charge.amount, currency: 'usd', ...(reason ? { reason } : {}), ...(charge ? { charge } : {}),
        evidence_details: { due_by: t.created + 14 * 86400 },
        payment_method_details: { card: { ...(brand ? { brand } : {}), ...(code ? { network_reason_code: code } : {}) } },
        metadata: { ...(order ? { order_id: order } : {}), customer: t.order.customerId, purchased_at: t.order.purchasedAt },
      } },
    });
    if (!store.has('secret:webhook-secret:v1')) await admin('rotateSecret');
    const signature = signPayload(body, store.get('secret:webhook-secret:v1') as string, Math.floor(Date.now() / 1000));
    const out = await handleIntake({ method: 'POST', headers: { 'x-exhibita-signature': [signature] }, body } as never).catch((e: Error) => ({ outputKey: `threw ${e.message}` }));
    // Without a disputes project it is refused, and what was not taken in says nothing.
    const refused = !projects.has((await getConfig()).projectKey);
    if (out.outputKey !== (refused ? 'not-configured' : 'queued')) this.fail(`${id} was sent and answered ${out.outputKey}`);
    if (out.outputKey === 'queued') for (const [name, value] of Object.entries(facts)) t.facts[name] ??= value;
    this.takeQueued();
    this.log.push(`the processor sends ${id} ${JSON.stringify(facts)}: ${out.outputKey}`);
  }

  // --- What people do ---------------------------------------------------------------------------------

  private async panel(fn: string, issue: FakeIssue): Promise<Json> {
    const r: Json = await invoke(panelHandler, fn, {}, { extension: { issue: { key: issue.key, id: issue.id } }, localId: 'ari:cloud:ecosystem::extension/app-id/env-id/static/panel' });
    if (r?.__exhibitaError) throw new Error(JSON.stringify(r));
    return r;
  }
  private async collect(issue: FakeIssue) {
    try { await this.panel('collectAgain', issue); this.toldIncomplete.delete(issue.id); }
    catch (e) { this.toldIncomplete.add(issue.id); this.log.push(`  collecting on ${issue.key} failed: ${(e as Error).message.slice(0, 90)}`); }
  }
  private validate = (issue: FakeIssue) => validateSubmit({ issue: { key: issue.key, id: issue.id } });

  private async workflow() {
    const d = this.someDispute();
    if (!d) return;
    if (d.issue.status === 'New') d.issue.status = 'Collecting evidence';
    else if (d.issue.status === 'Submitted') d.issue.status = this.pick(['Won', 'Lost']);
    else if (d.issue.status === 'Collecting evidence') {
      const { result } = await this.validate(d.issue);
      if (result) { this.seen.submitted++; d.issue.status = 'Submitted'; }
    } else return;
    this.log.push(`${d.id} is ${d.issue.status}`);
  }

  private async buildPack() {
    const d = this.someDispute();
    if (!d) return;
    const before = (await readStoredRecord(d.issue.id));
    const there = new Set(pages.keys());
    if (this.chance(0.3)) this.breakOne(40);
    const { result } = await this.panel('buildPack', d.issue).catch(() => ({ result: null }));
    this.mend();
    for (const id of pages.keys()) if (!there.has(id)) this.packPages.set(id, d.id);
    this.log.push(`build a pack for ${d.id}: ${result?.ok ?? 'failed'}`);
    if (!result?.ok) return;
    this.seen.packs++;
    const { dispute, evidence } = (await readStoredRecord(d.issue.id))!;
    if (this.packedWith.get(d.issue.id)?.builtAt !== result.pack.builtAt) this.packedWith.set(d.issue.id, { builtAt: result.pack.builtAt, evidence: canonicalJson([dispute, evidence]) });
    if (!(await evaluateRecord(before!)).verdict.canSubmit) this.fail(`a pack was built for ${d.id}, which cannot be submitted`);
    if (OVER.includes(d.issue.status)) this.fail(`a pack was built for ${d.id}, which is ${d.issue.status}`);
  }

  /** Nothing the app sends may change a work item that is somebody's own, under whatever id or key. */
  private notToOthers(method: string, path: string, body: Json): undefined {
    if (method === 'GET') return;
    const ends = path.endsWith('/issueLink') ? [body.inwardIssue, body.outwardIssue].map((x: Json) => x.id ?? x.key) : [/\/issue\/([^/?]+)/.exec(path)?.[1] ?? ''];
    for (const end of ends) {
      const issue = findIssue(String(end));
      if (issue && this.ownItems.has(issue.id)) this.fail(`${method} ${path} changes somebody's own ${issue.key}`);
    }
  }

  private async systemic(fn: string, payload: unknown = {}): Promise<Json> {
    const r: Json = await invoke(systemicHandler, fn, payload);
    if (r?.__exhibitaError) throw new Error(r.__exhibitaError);
    return r;
  }

  /** The incidents page lists disputes that are there, each once and as it stands, and takes nothing else for one. */
  private async checkPage(): Promise<Json> {
    const { projectKey } = await getConfig();
    const gone = !projects.has(projectKey);
    // With no disputes project the page says so, and so does the setup page.
    if ((await admin<Json>('getSetup')).projectExists === gone) this.fail(`the setup page is wrong about project ${projectKey}`);
    const view = await this.systemic('getView').catch((e: Error) => (gone && e.message.includes(`no project ${projectKey}`) ? undefined : this.fail(`the incidents page failed: ${e.message}`)));
    if (!view) return null;
    this.seen.pages++;
    const live = new Map(this.live().map((d) => [d.issue.key, d.issue]));
    for (const c of view.clusters) {
      const keys = [...c.disputes, ...c.unread].map((d: Json) => d.issueKey as string);
      const { incidentKey } = c.cluster;
      if ([c.incidentTitle, c.deployTitle].includes('own work')) this.fail(`${incidentKey} takes somebody's own work item for the incident or the deploy`);
      if (new Set(keys).size < keys.length) this.fail(`${incidentKey} lists a dispute twice: ${keys}`);
      for (const key of [...keys, ...c.repairs, ...c.byHand.flatMap((b: Json) => b.issueKeys)]) if (!live.has(key)) this.fail(`${incidentKey} names ${key}, which is no dispute`);
      for (const d of c.disputes) if (live.get(d.issueKey)?.status !== d.status) this.fail(`${incidentKey} says ${d.issueKey} is ${d.status}`);
    }
    const notRead = (await Promise.all([...live.values()].map((i) => readStoredRecord(i.id)))).filter((r) => !r || !collectionComplete(r)).length;
    if (view.unread > notRead) this.fail(`the incidents page counts ${view.unread} disputes that were not all read, and there are ${notRead}`);
    return view;
  }

  /** Somebody presses a button of the incidents page, with what the page shows at that moment. */
  private async press() {
    const view = await this.checkPage();
    if (!view?.clusters.length) return;
    const c = this.pick<Json>(view.clusters);
    const { incidentKey } = c.cluster;
    const byHand = c.byHand.length ? this.pick<Json>(c.byHand) : undefined;
    const choice = byHand?.release && this.chance(0.5) ? 'release' : 'cancel';
    const buttons: [string, Json][] = [
      ['acceptStep', { reviewed: [...c.plan.accept.map(({ issueKey, token }: Json) => ({ issueKey, token })), ...c.repairs.map((issueKey: string) => ({ issueKey, token: '' }))] }],
      ['queueRefunds', { token: c.tokens?.refunds }],
      ['settleHeld', { token: c.tokens?.held }],
      ['fileCostBug', { token: c.tokens?.bug }],
      ['addLinks', {}],
      ...(byHand ? [['settleByHand', { orderId: byHand.orderId, choice, token: byHand.token }] as [string, Json]] : []),
    ];
    const [fn, payload] = this.pick(buttons);
    if (fn === 'settleByHand' && choice === 'release') this.releasedByHand.add(byHand.orderId);
    const run = async () => {
      const out = await this.systemic(fn, { incidentKey, ...payload }).catch((e: Error) => e.message);
      this.log.push(`${fn} on ${incidentKey}: ${JSON.stringify(out).slice(0, 160)}`);
    };
    this.seen.presses++;
    this.takeQueued();
    if (this.pending.length && this.chance(0.3)) {
      const p = this.pick(this.pending);
      this.log.push(`deliver ${p.body.dispute.externalId} and press ${fn} at once`);
      return this.together(run, () => this.deliver(p));
    }
    if (this.chance(0.3)) this.breakOne(80);
    await run();
  }

  /** Something the evidence of a dispute is read from changes. */
  private changeEvidence() {
    const d = this.someDispute();
    if (!d?.order) return;
    const { order } = d;
    const { projectKeys, refs } = this.setup() ?? {};
    const say = this.pick(SAID);
    const ticket = () => { const rows = runSql('SELECT issue_id FROM support_tickets WHERE order_id = ?', order); return rows.length ? findIssue(String(this.pick(rows).issue_id)) : undefined; };
    const [charge] = runSql('SELECT id, customer_id, amount FROM charges WHERE order_id = ?', order);
    const incident = [...issues.values()].find((i) => projectOf(i.key) === projectKeys?.incidents);
    const changes: [number, string, () => unknown][] = [
      [2, 'a customer writes in', () => projectKeys && projects.has(projectKeys.tickets) && this.ownItems.add(addIssue(projectKeys.tickets, { summary: 'about my order', description: `${order}: ${say}`, reporter: { accountId: 'portal-customer', accountType: 'customer' }, created: new Date().toISOString() }).id)],
      [1, 'a customer comments', () => { const t = ticket(); if (t) addCommentTo(t.key, say); }],
      [1, 'a ticket is deleted or moved', () => { const t = ticket(); if (t && this.chance(0.5)) issues.delete(t.key); else if (t) moveIssue(t.key, 'OPS'); }],
      [1, 'a refund is decided', () => {
        if (!charge) return;
        const id = `REF-9${this.log.length}${this.seed}`;
        runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at) VALUES (?, ?, ?, ?, 'USD', ?, '2026-12-10 00:00:00.000', '2026-12-11 00:00:00.000')", id, order, String(charge.id), Number(charge.amount), this.pick(['approved', 'declined']));
        this.ownRefunds.push(id);
      }],
      [1, 'an incident is found to have hit the charge', () => incident && charge && runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, NULL, ?)', incident.key, String(charge.id))],
      [1, 'that is taken back', () => runSql('DELETE FROM incident_impacts WHERE charge_id IN (SELECT id FROM charges WHERE order_id = ?) AND refund_id IS NULL', order)],
      [1, 'an incident or a deploy is moved, or deleted so that its key leads to what had it in an earlier project', () => {
        const at = this.pick([...issues.values()].filter((i) => projectKeys && [projectKeys.incidents, projectKeys.deploys].includes(projectOf(i.key)) && !this.ownItems.has(i.id)));
        if (!at) return;
        const { key } = at;
        if (this.chance(0.5)) { moveIssue(key, 'OPS'); return; }
        issues.delete(key);
        if (this.chance(0.3)) return;
        this.ownItems.add(addIssue(projectOf(key), { key, summary: 'own work' }).id);
        moveIssue(key, 'OPS');
      }],
      [1, 'a policy gets another date', () => {
        const page = pages.get(this.pick(Object.entries(refs ?? { none: '' }).filter(([ref]) => ref.startsWith('policy') || ref === 'none').map(([, id]) => id)));
        if (!page?.property) return;
        const property = structuredClone(page.property) as Json;
        property.versions[0].effectiveFrom = this.pick(['2024-01-01T00:00:00.000Z', '2026-12-17T00:00:00.000Z', property.versions[0].effectiveFrom]);
        page.property = property;
      }],
      [1, 'agreed refunds are voided', () => runSql("UPDATE refunds SET status = 'voided', decline_reason = 'by hand' WHERE order_id = ? AND status = 'approved'", order)],
      [2, 'a refund is queued', () => {
        if (!charge || !incident) return;
        const on = this.chance(0.5) ? order : this.pick(this.world.orders).id;
        const disputed = this.ledger().some((x) => x.order === on || x.chargeOrder === on);
        runSql("INSERT OR IGNORE INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES (?, ?, ?, ?, 'USD', ?, '2026-12-17 00:00:00.000', 'me', NULL)", incident.key, on, String(charge.customer_id), Number(charge.amount), disputed ? 'held' : 'queued');
      }],
    ];
    const [, what, change] = this.weighted(changes);
    change();
    this.log.push(`${order}: ${what}`);
  }

  private weighted<T extends [number, ...unknown[]]>(from: readonly T[]): T {
    let at = this.rnd() * from.reduce((n, [weight]) => n + weight, 0);
    return from.find(([weight]) => (at -= weight) < 0)!;
  }

  private async step() {
    const steps: [number, () => unknown][] = [
      [5, () => this.sendEvent()],
      [10, async () => {
        this.takeQueued();
        if (!this.pending.length) return;
        const p = this.pick(this.pending);
        this.log.push(`deliver ${p.body.dispute.externalId}, try ${p.retryCount + 1}`);
        if (this.chance(0.3)) this.breakOne(60);
        await this.deliver(p);
      }],
      [3, async () => {
        this.takeQueued();
        if (this.pending.length < 2) return;
        const p = this.pick(this.pending);
        const others = this.pending.filter((x) => x !== p);
        const other = others.find((x) => x.body.dispute.externalId === p.body.dispute.externalId) ?? this.pick(others);
        this.log.push(`deliver ${p.body.dispute.externalId} and ${other.body.dispute.externalId} at once`);
        await this.together(() => this.deliver(p), () => this.deliver(other));
      }],
      [2, () => this.loseCreate()],
      [1, () => this.slowCreate()],
      [4, async () => {
        const d = this.someDispute();
        if (!d) return;
        this.log.push(`collect ${d.id}`);
        if (this.chance(0.3)) this.breakOne(60);
        await this.collect(d.issue);
      }],
      [2, async () => {
        this.takeQueued();
        if (!this.pending.length) return;
        const p = this.pick(this.pending);
        const d = this.live().find((x) => x.id === p.body.dispute.externalId) ?? this.someDispute();
        if (!d) return;
        this.log.push(`collect ${d.id} while ${p.body.dispute.externalId} is delivered`);
        await this.together(() => this.collect(d.issue), () => this.deliver(p));
      }],
      [5, () => this.changeEvidence()],
      [4, () => this.workflow()],
      [2, () => this.buildPack()],
      [5, () => this.press()],
      [1, async () => { this.log.push('the weekly job'); if (this.chance(0.3)) this.breakOne(40); await reportAccounts().catch(() => undefined); }],
      [1, async () => { if (this.chance(0.3)) this.breakOne(30); await admin('sendTestDispute').catch(() => undefined); this.mend(); this.takeQueued(); this.log.push('a test dispute'); }],
      [1, async () => { const d = this.someDispute(); if (!d) return; await actions.findRelatedDisputes({ issueKey: d.issue.key }); await actions.queueSummary({}); await admin('checkDemo'); }],
      [1, () => this.sendDisputesTo(this.pick(['OPS', 'DSP']))],
      [2, () => {
        // Anyone who can edit a work item can rewrite or remove the app's copy of the record, and the labels.
        const [d, other] = [this.someDispute(), this.someDispute()];
        if (!d || !other) return;
        this.pick([() => { delete d.issue.properties.exhibita; }, () => { d.issue.properties.exhibita = { ...(d.issue.properties.exhibita as object), dispute: { externalId: other.id, customer: 'x' } }; }, () => { d.issue.labels = []; }])();
        this.log.push(`${d.id}: its copy or labels are edited`);
      }],
      [1, () => {
        const ids = [...this.told.keys(), ...this.pending.map((p) => p.body.dispute.externalId as string)];
        if (!ids.length) return;
        const externalId = this.pick(ids);
        const forged = addIssue(this.pick([...projects.keys()]), { summary: 'mine', labels: ['exhibita', 'dispute'], properties: { exhibita: { schemaVersion: 1, dispute: { externalId, customer: null }, evidence: [], raw: null, collectedAt: null } } });
        this.ownItems.add(forged.id);
        this.log.push(`somebody's ${forged.key} says it holds ${externalId}`);
      }],
      [1, () => {
        const space = [...site.spaces.values()].find((s) => s.key === 'EXHPOL');
        if (this.chance(0.5)) { const i = addIssue(this.pick([...projects.keys()]), { summary: this.pick(['my work', 'Deploy notes']) }); this.ownItems.add(i.id); this.log.push(`somebody makes ${i.key}`); }
        else if (space) { const id = `77${this.log.length}${this.seed}`; pages.set(id, { title: `My page ${id}`, property: undefined, body: '<p>ours</p>' }); site.pageSpace.set(id, space.id); this.ownPages.add(id); this.log.push(`somebody writes page ${id}`); }
      }],
      [1, () => {
        // Somebody archives a work item, of the demo or their own, or brings one back. Searches leave it out from then on.
        const at = this.pick([...issues.values()]);
        // One of a dispute whose key was never saved would be made again: intake can only search for it.
        if (madeForOf(at) && !this.live().some((d) => d.issue === at)) return;
        if (!archived.delete(at.id)) archived.add(at.id);
        this.log.push(`${at.key} is ${archived.has(at.id) ? 'archived' : 'brought back'}`);
      }],
      [1, () => { const own = [...issues.values()].filter((i) => this.ownItems.has(i.id)); if (own.length) { const from = this.pick(own).key; this.log.push(`somebody moves ${from} to ${moveIssue(from, 'OPS')}`); } }],
      [1, () => { const d = this.someDispute(); if (!d || OVER.includes(d.issue.status)) return; d.issue.status = 'Accepted'; this.log.push(`${d.id} is accepted`); }],
      [2, () => this.wait(this.int(600) * 1000)],
      [1, () => { const d = this.someDispute(); if (d) { const from = d.issue.key; this.log.push(`${d.id} is moved from ${from} to ${moveIssue(from, 'OPS')}`); } }],
      [1, () => { const d = this.someDispute(); if (!d) return; issues.delete(d.issue.key); const t = this.told.get(d.id); if (t) t.conflict = true; this.log.push(`${d.id} (${d.issue.key}) is deleted`); }],
      [1, () => this.removeDemo()],
    ];
    this.wait(1 + this.int(3000));
    await this.weighted(steps)[1]();
    this.mend();
    await this.checkAll();
  }

  // --- What must be true -----------------------------------------------------------------------------

  private async checkAll(atTheEnd = false) {
    const madeFor = new Map<string, string[]>();
    for (const i of issues.values()) {
      const id = madeForOf(i);
      // One an earlier demo left is no work item of this demo's dispute, though their ids are the same.
      // A second one whose delete failed is there until the event that names it comes again.
      const isGoing = this.pending.some((p) => (p.retryData as Json)?.second?.id === i.id);
      if (id && !isGoing && !(isDemoId(id) && this.isOlder(i))) madeFor.set(id, [...(madeFor.get(id) ?? []), i.key]);
    }
    for (const [id, keys] of madeFor) if (keys.length > 1) this.fail(`${id} has ${keys.length} work items: ${keys}`);
    for (const id of this.ownItems) if (!findIssue(id)) { this.fail(`somebody's own work item ${id} is gone`); this.ownItems.delete(id); }
    for (const id of this.ownPages) if (!pages.has(id)) { this.fail(`somebody's own page ${id} is gone`); this.ownPages.delete(id); }
    if (this.lost.size) {
      const [{ waiting }, pending] = [await admin<Json>('getSetup'), this.notMade()];
      const { projectKey } = await getConfig();
      // With a project there it is named once the queue has not tried for an hour.
      const told = (id: string) => (projects.has(projectKey) ? pending : waiting).includes(id);
      for (const id of this.lost) if (!told(id)) this.fail(`${id} was accepted and dropped, and the setup page does not name it`);
      this.lost.clear();
    }
    const all = this.live();
    if (atTheEnd || this.chance(0.2)) await this.checkPage();
    for (const d of atTheEnd || all.length < 4 ? all : [this.pick(all), this.pick(all), this.pick(all)]) await this.check(d, atTheEnd);
  }

  private async check(d: LiveDispute, atTheEnd: boolean) {
    const { issue } = d;
    const record = await readStoredRecord(issue.id);
    if (!record) return; // still being taken in
    this.seen.judged++;
    const { dispute, evidence } = record;
    if (isDemoId(d.id) && this.isOlder(issue)) return this.fail(`${d.id} is filed on ${issue.key}, which an earlier demo left`);
    if (dispute.externalId !== d.id) return this.fail(`${issue.key} was made for ${d.id}, and its record is ${dispute.externalId}'s`);
    const inQueue = this.pending.some((p) => p.body.dispute.externalId === d.id);
    // The incidents page completes the ledger from the charge; the record gets that order when its evidence is next read.
    // The demo's charges may have been removed since.
    const byPage = dispute.orderId === null && dispute.chargeId !== null && this.world.charges.find((c) => c.id === dispute.chargeId)?.orderId === d.order;
    if (!inQueue && !byPage && !this.toldIncomplete.has(issue.id) && !this.dropped.has(d.id) && !OVER.includes(issue.status) && dispute.orderId !== d.order) this.fail(`${d.id}: the ledger says order ${d.order}, the record ${dispute.orderId}`);
    const ids = new Set(evidence.map((e) => e.id));
    if (ids.size < evidence.length) this.fail(`${d.id}: two pieces of evidence have one id`);
    for (const e of evidence) if (!e.source?.key || !e.state || Number.isNaN(Date.parse(e.at))) this.fail(`${d.id}: evidence without a source, state or time: ${JSON.stringify(e)}`);

    hidden.clear(); this.closedPages.clear();
    const shown = await this.surfaces(d);
    if (this.chance(0.5)) {
      for (const i of issues.values()) if (i !== issue && this.chance(0.5)) hidden.add(i.key);
      for (const id of pages.keys()) if (this.chance(0.6)) this.closedPages.add(id);
      const less = await this.surfaces(d);
      if (less.answer !== shown.answer) this.fail(`${d.id}: somebody who may open less gets another answer\n  ${shown.answer}\n  ${less.answer}`);
      for (const { source } of evidence) {
        const closed = ['jira', 'jsm', 'confluence'].includes(source.kind) && (hidden.has(source.key) || this.closedPages.has(source.key));
        // These are Exhibita's own words for a search, not a title.
        if (closed && source.title && source.title.length > 8 && !/^(Incident search|Support tickets about)/.test(source.title) && less.text.includes(source.title)) this.fail(`${d.id}: the title "${source.title}" is shown to somebody who may not open it`);
      }
      hidden.clear(); this.closedPages.clear();
    }

    // The submit gate agrees with the page and with the sources as they are now.
    const gate = await this.validate(issue);
    const now = await verdictNow(record);
    if (gate.result && !shown.canSubmit) this.fail(`${d.id}: the gate lets through what the panel says cannot be submitted`);
    if (gate.result && !now.canSubmit) this.fail(`${d.id}: the gate lets old evidence through`);
    if (!gate.result && shown.canSubmit && now.canSubmit) this.fail(`${d.id}: the gate stops a dispute that is ready: ${gate.errorMessage}`);
    if (gate.result && dispute.network !== 'visa') this.fail(`${d.id}: the gate lets through network ${dispute.network}`);
    if (gate.result && runSql("SELECT id FROM refunds WHERE order_id = ? AND status = 'approved'", String(d.order)).length) this.fail(`${d.id}: the gate lets it through although a refund is owed`);

    const pack = store.get(`pack:${issue.id}`) as { builtAt: string } | undefined;
    const packed = this.packedWith.get(issue.id);
    if (pack && pack.builtAt === packed?.builtAt && shown.packMatches !== null) {
      const same = packed.evidence === canonicalJson([dispute, evidence]);
      if (same !== shown.packMatches) this.fail(`${d.id}: the panel says the pack ${shown.packMatches ? 'matches' : 'does not match'}, and the evidence is ${same ? 'the same' : 'different'}`);
    }
    const payable = runSql("SELECT order_id FROM refund_queue WHERE status = 'queued' AND order_id IN (?, ?)", d.order ?? '', d.chargeOrder ?? '');
    if (!inQueue && payable.some((r) => !this.releasedByHand.has(String(r.order_id))) && issue.status !== 'Won') this.fail(`${d.id}: the queued refund of ${payable.map((r) => r.order_id)} is not held`);
    if (atTheEnd) await this.checkSettled(d);
  }

  /** What the panel, the agent's three tools and the queue say of one dispute, which must be the same. */
  private async surfaces({ id, issue }: LiveDispute) {
    const { key: issueKey, status } = issue;
    const panel = await this.panel('getEvaluation', issue);
    const tool: Json = await actions.evaluateRubric({ issueKey });
    const against: Json = await actions.getCaseAgainst({ issueKey });
    const context: Json = await actions.getDisputeContext({ issueKey });
    const rows = (await loadOpenQueue()).filter((i) => i.issueKey === issueKey);
    const [row] = rows;
    const [done, over] = [DONE.includes(status), OVER.includes(status)];
    const differ = (what: string) => this.fail(`${id} (${status}): ${what}\n  panel ${JSON.stringify(panel.verdict)}\n  tool ${JSON.stringify(tool).slice(0, 400)}\n  queue ${JSON.stringify(row)}`);
    if (panel.state !== 'ready') { differ(`the panel is ${panel.state}`); return { answer: '', text: '', canSubmit: false, packMatches: null }; }
    const { verdict, evaluation } = panel;
    if (rows.length !== (done ? 0 : 1)) differ(`it is in the queue ${rows.length} times`);
    if (!!panel.over !== over) differ('the panel is wrong about it being over');
    if (verdict.incomplete) {
      if (tool.recommendation !== undefined || against.finalRecommendation !== undefined || (row && row.recommendation !== null) || tool.canSubmit !== false || row?.canSubmit) differ('an answer from part of the evidence');
    } else {
      const answers = [tool.recommendation, against.finalRecommendation, ...(row ? [row.recommendation] : [])];
      if (answers.some((a) => a !== verdict.recommendation)) differ(`the recommendation is ${verdict.recommendation}, or ${answers}`);
      if (!String(tool.coverage).startsWith(`${evaluation.coverage.met} of ${evaluation.coverage.total} `) || (row && row.coverage !== evaluation.coverage.label)) differ('the coverage differs');
      const can = verdict.canSubmit && !over;
      if (tool.canSubmit !== can || (row && row.canSubmit !== can)) differ('whether it can be submitted differs');
    }
    if (context.evidence.length !== panel.evidence.length) differ('the evidence differs');
    if ([tool, against, context].some((x) => !!x.recordWarning !== !!panel.copyChanged)) differ('only some say that the copy was changed');
    if (issue.properties.exhibita === undefined && !panel.copyChanged) differ('nothing says that the copy is gone');
    if (panel.dispute.orderId !== context.dispute.orderId || panel.dispute.network !== context.dispute.network) differ('the order or the network differs');
    return {
      answer: JSON.stringify([verdict.recommendation, verdict.canSubmit, verdict.incomplete, evaluation.coverage, row?.recommendation, row?.stoppedBy, panel.pack?.matches, panel.findings.map((f: Json) => [f.rule, f.severity])]),
      text: JSON.stringify([panel, tool, against, context, row]),
      canSubmit: verdict.canSubmit as boolean,
      packMatches: (panel.pack?.matches ?? null) as boolean | null,
    };
  }

  /** With nothing left in the queue, the events together and the sources as they are decide what the record says. */
  private async checkSettled(d: LiveDispute) {
    const record = (await readStoredRecord(d.issue.id))!;
    const { issue } = d;
    if (OVER.includes(issue.status)) return;
    if (!record.collectedAt && !this.toldIncomplete.has(issue.id) && !this.dropped.has(d.id)) this.fail(`${d.id}: its evidence was never read to the end, and nothing will`);
    const told = this.told.get(d.id);
    if (told && !told.conflict && !this.dropped.has(d.id)) {
      const { order, charge, brand, reason, code } = told.facts;
      const orderOfCharge = charge ? runSql('SELECT order_id FROM charges WHERE id = ?', charge)[0]?.order_id : undefined;
      const want = [order ?? orderOfCharge ?? null, charge ?? null, brand ?? 'unknown', reason ?? 'general', code ?? null];
      const { orderId, chargeId, network, processorReason, networkReasonCode } = record.dispute;
      const got = [orderId, chargeId, network, processorReason, networkReasonCode];
      if (JSON.stringify(want) !== JSON.stringify(got)) this.fail(`${d.id}: the events said ${JSON.stringify(want)}, the record ${JSON.stringify(got)}`);
    }
    await this.panel('collectAgain', issue);
    const after = (await readStoredRecord(issue.id))!;
    if (canonicalJson(collectEvidence(await buildCollectInput(after.dispute as Dispute, (await getConfig()).projectKey))) !== canonicalJson(after.evidence)) this.fail(`${d.id}: the evidence just collected is not what the sources say`);
    const panel = await this.panel('getEvaluation', issue);
    if (panel.copyChanged) this.fail(`${d.id}: the copy differs after a full collection`);
    const gate = await this.validate(issue);
    if (gate.result !== panel.verdict.canSubmit) this.fail(`${d.id}: just collected, the panel says ${panel.verdict.canSubmit} and the gate ${gate.result}: ${gate.errorMessage}`);
  }

  // --- Removal ---------------------------------------------------------------------------------------

  /** The ids of the app's work items that a finished removal left behind. */
  private readonly leftBefore = new Set<string>();

  private async removeDemo() {
    const made = new Set(this.setup()!.createdProjects);
    // Often somebody's only work item in a demo project is an archived one, which no search shows.
    const inProject = this.pick([...made].filter((key) => projects.has(key)));
    if (inProject && this.chance(0.4)) {
      const own = addIssue(inProject, { summary: 'our old work' });
      this.ownItems.add(own.id);
      archived.add(own.id);
      this.log.push(`somebody makes ${own.key} and archives it`);
    }
    const demoOrders = new Set(this.world.orders.map((o) => o.id));
    // One sent by hand for a demo order counts as the demo's while it is in a project setup made (D-23).
    const before = this.live().map((d) => ({ ...d, demo: isDemoId(d.id), mayGo: !!d.order && demoOrders.has(d.order) && made.has(projectOf(d.issue.key)) }));
    const willName = new Set(this.pending.filter((p) => p.body.dispute.orderId || p.body.dispute.chargeId).map((p) => p.body.dispute.externalId));
    // What an earlier removal left was told then, and belongs to no later demo.
    const byApp = [...issues.values()].filter((i) => i.creator.accountId === 'app' && !this.leftBefore.has(i.id));
    this.log.push('the demo is removed');
    this.seen.removals++;
    // Now and then Jira will not tell the app who it is. Then removal may leave more, but never deletes more.
    const knowsItself = this.chance(0.85);
    const refuse = (q: { as: string; path: string }) => (q.as === 'app' && q.path.endsWith('/myself') ? reply(403, {}) : undefined);
    if (!knowsItself) { httpHooks.unshift(refuse); this.log.push('  Jira will not say who the app is'); }
    const packsOfDemo = [...this.packPages].flatMap(([id, of]) => (isDemoId(of) && pages.has(id) ? [pages.get(id)!.title] : []));
    const ended = await this.runRemoval();
    if (!knowsItself) httpHooks.splice(httpHooks.indexOf(refuse), 1);
    if (!ended) return;
    const { message, broken } = ended;
    this.log.push(`  ${message}`);
    const { projectKey } = await getConfig();
    if (!broken && !projects.has(projectKey) !== message.includes(`there was no project ${projectKey}`)) this.fail(`the closing message is wrong about project ${projectKey}: ${message}`);
    // Nor does anything keep quiet about a dispute that was accepted and now has no project to go to. The message can
    // only name those that were in the ledger before the last step.
    if (!projects.has(projectKey)) {
      const { waiting } = await admin<Json>('getSetup');
      for (const id of this.notMade()) {
        if (!waiting.includes(id)) this.fail(`${id} was accepted and has no work item, and the setup page does not name it`);
        if (!broken && ended.notMade.includes(id) && !message.includes(id)) this.fail(`${id} was accepted and has no work item, and the message does not say so: ${message}`);
      }
    }
    // It never says that the record of a dispute stays when there is none.
    for (const d of this.live()) if (!isDemoId(d.id) && made.has(projectOf(d.issue.key)) && !store.has(`record:${d.issue.id}`) && / (its|their) records stay|the records of the disputes? stay/.test(message) && !this.pending.some((p) => p.body.dispute.externalId === d.id)) this.fail(`${d.id} has no record, and the message says records stay: ${message}`);

    const there = (i: FakeIssue) => findIssue(i.id) !== undefined;
    for (const d of before) {
      const { key, id } = d.issue;
      if (d.demo && knowsItself && there(d.issue) && !message.includes(key)) this.fail(`demo dispute ${d.id} (${key}) is left and not named: ${message}`);
      if (d.demo) continue;
      const gotItsOrder = made.has(projectOf(d.key)) && willName.has(d.id);
      if (!d.mayGo && !gotItsOrder && !there(d.issue)) this.fail(`removal deleted the real dispute ${d.id} (${d.key}, order ${d.order}): ${message}`);
      // One still being taken in had no record to lose, and gets its row back when its event comes again.
      if (this.pending.some((p) => p.body.dispute.externalId === d.id)) continue;
      if (there(d.issue) && !store.has(`record:${id}`)) this.fail(`the real dispute ${d.id} lost its record`);
      if (there(d.issue) && !this.ledger().some((r) => r.id === d.id)) this.fail(`the real dispute ${d.id} lost its ledger row`);
    }
    // A real dispute's can be there before the ledger knows of it, when the answer to making it was lost.
    const isReal = (i: FakeIssue) => madeForOf(i)?.startsWith('dp_real') ?? false;
    if (!knowsItself) for (const i of byApp) {
      const id = madeForOf(i);
      // Of a long list the message names three and counts the rest, so only the disputes are looked for by name.
      if (there(i) && !isReal(i) && id && isDemoId(id) && !message.includes(i.key) && !message.includes(id)) this.fail(`the work item ${i.key} of demo dispute ${id} is left and not named: ${message}`);
    }
    if (knowsItself) for (const i of byApp) if (there(i) && !isReal(i) && !message.includes(i.key)) this.fail(`the app's ${i.key} "${i.summary}" is left and not named: ${message}`);
    // One made while it ran is among them.
    for (const i of issues.values()) if (i.creator.accountId === 'app') this.leftBefore.add(i.id);
    // Somebody's own is never named as what the demo may have left behind, unless it says it holds a dispute.
    const left = [...message.matchAll(/Left ([A-Z0-9, -]+?)(?: and \d+ more)? alone/g)].flatMap((m) => m[1]!.split(', '));
    if (knowsItself) for (const id of this.ownItems) { const i = findIssue(id); if (i && !i.properties.exhibita && left.includes(i.key)) this.fail(`somebody's own ${i.key} is named as the demo's: ${message}`); }
    const notOurs = /not part of the demo \(("[^.]*)/.exec(message.slice(message.indexOf('Kept the space')))?.[1] ?? '';
    for (const title of packsOfDemo) if (notOurs.includes(`"${title}"`)) this.fail(`the pack "${title}" of a demo dispute is called somebody's own: ${message}`);
    // The admin does what the message asks.
    if (message.includes('by hand')) for (const [id, page] of pages) if (!this.ownPages.has(id) && message.includes(`"${page.title}"`)) pages.delete(id);

    const kept = new Set(this.live().map((d) => d.issue.id));
    for (const key of kvKeys()) {
      const id = /^(?:record|progress|pack|cluster):(\d+)/.exec(key)?.[1];
      // The record of a real dispute whose work item somebody deleted stays, as its ledger row does.
      const ofReal = id !== undefined && (store.get(`record:${id}`) as Json)?.dispute.externalId.startsWith('dp_real');
      // When the last call fails right after the demo's state was cleared, its log stays. No later removal reads it.
      const isOldLog = broken && key === 'demo:remove-phase';
      if ((id !== undefined && !kept.has(id) && !ofReal) || (key.startsWith('demo:') && !isOldLog)) this.fail(`left in storage: ${key}`);
    }
    // Messages of the old demo can still be in the queue. They must do nothing.
    const ids = new Set(this.ledger().map((d) => d.id));
    await this.deliverAll();
    for (const { id } of this.ledger()) if (!ids.has(id) && isDemoId(id)) this.fail(`${id} was taken in after its demo was removed`);
    this.told.clear();
    await this.checkAll();
    for (const id of this.ownRefunds.splice(0)) runSql('DELETE FROM refunds WHERE id = ?', id);
    this.wait(3600_000);
    await this.setUpDemo();
  }

  /** Step removal to its end, with failures, and with deliveries and collections between the steps and beside them. */
  private async runRemoval(): Promise<{ message: string; broken: boolean; notMade: string[] } | null> {
    // Now and then an admin changes the key of a project that is being removed. The one in the settings stays: the
    // settings name it by its key.
    const { projectKey } = await getConfig();
    const renamed = this.chance(0.3) ? this.pick(this.setup()!.createdProjects.filter((key) => key !== projectKey)) : undefined;
    const renameAt = this.int(12);
    for (let i = 0; i < 600; i++) {
      if (renamed && i >= renameAt && projects.has(renamed)) { renameProject(renamed, `${renamed}X`); this.log.push(`  project ${renamed} is now ${renamed}X`); }
      if (this.chance(0.15)) this.breakOne(25);
      let at: Json;
      const notMade = this.notMade();
      const remove = async () => { at = await admin<Json>('removeStep').catch((e: Error) => ({ status: 'threw', message: e.message })); };
      this.takeQueued();
      const [d, p] = [this.someDispute(), this.pending.length ? this.pick(this.pending) : undefined];
      const beside = p && (!d || this.chance(0.6)) ? () => this.deliver(p) : d && (() => this.collect(d.issue));
      if (beside && this.chance(0.25)) {
        this.log.push(`  a step, and ${p ? p.body.dispute.externalId : d!.id} at once`);
        await this.together(remove, beside);
      } else await remove();
      this.log.push(`  ${at.status}: ${at.message}`);
      const broken = fault.hit !== null && fault.fired;
      this.mend();
      this.takeQueued();
      if (this.pending.length && this.chance(0.1)) await this.deliver(this.pick(this.pending));
      if (at.status === 'done') return { message: at.message, broken, notMade };
      // The answer to the last step was lost: the page then shows how it ended.
      if (at.status === 'idle') return { message: (await admin<Json>('seedStatus')).removed, broken: true, notMade };
      if (at.busy || at.status === 'threw' || at.__exhibitaError) this.wait(20_000);
    }
    this.fail('removal never finished');
    return null;
  }
}
