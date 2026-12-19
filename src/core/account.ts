// One account per order. On one side, the money still owed to the customer: refunds that never reached the
// card, and the proactive refunds queued in their place by any incident. On the other, the money its disputes
// returned. Every disputed amount is spent once, in a fixed order, and what it settled is recorded by dispute
// id, so a repeat run, a second incident, a new evidence collection or a moved work item cannot spend it
// again. A dispute settles only money owed on the charge it returns.
//
// Each charge also has one balance, always its own: what was agreed on it, never more than the charge, less what the
// processor returned and what disputes and people settled. Cancelling a refund, queueing one in its place, holding or
// lowering it are in none of those, so they cannot change what is left. A queued refund that replaced refunds on several
// charges is the sum of its parts, one per charge, and each part fits in its own charge. For every charge, what is left
// is what can be paid, what is on hold and what is named for a person: no more and no less.
// Pure and tested: the plan, the accept step, the held refunds and the notes all use these answers.

/**
 * accepted and lost both returned the disputed amount. unknown: it ended, or its work item is gone, and
 * nothing says how. A dispute still being taken in is open.
 */
export type DisputeOutcome = 'open' | 'accepted' | 'lost' | 'won' | 'unknown';

export interface AccountDispute {
  /** The processor's dispute id, which never changes. */
  id: string;
  /** Null while intake is still creating the work item. */
  issueKey: string | null;
  /** The disputed amount, or null when its record could not be read. */
  amount: number | null;
  currency: string | null;
  outcome: DisputeOutcome;
  /**
   * The charges whose refunds it pays back: its own and, where a charge was taken twice, the other half while a
   * refund, or the one queued in its place, is still owed there. Empty when its record
   * could not be read or names no charge.
   */
  charges: readonly string[];
  /** Accepted or lost, and this account is the order it only names: the money went back on another order's charge. */
  returnedElsewhere?: true;
}

/**
 * Why a refund of one half of a payment taken twice is in doubt. true: the processor returned money on the other half.
 * 'owed': the refunds recorded on both halves are for more than is owed back, and the other half comes first.
 */
export type OtherHalf = true | 'owed';

/** A refund still to be paid that no queued refund replaces. */
export interface AccountRefund {
  id: string;
  /** What the processor has not returned of it yet, in minor units. */
  amount: number;
  currency: string;
  chargeId: string;
  /** What the processor refunded on the charge in all, kept with a settlement (totalItem). */
  credited?: number;
  /** Set when a credit may have paid this refund, or another that shares it: the most the processor may still owe on it. */
  unclear?: number;
  otherHalf?: OtherHalf;
}

/** What a queued refund is for on one charge: the same figures as on the whole, for the refunds it replaced there. */
export type RowPart = Pick<AccountRow, 'chargeId' | 'owed' | 'unclear'>;

/** A proactive refund in the queue, payable or on hold. */
export interface AccountRow {
  incidentKey: string;
  amount: number;
  currency: string;
  status: 'queued' | 'held';
  /** What the processor has not returned yet of the refunds this one replaced. */
  owed: number;
  /** False when the processor has no record of the charge, so what is owed cannot be checked. */
  checked: boolean;
  /** The refunds it replaced. */
  refundIds: string[];
  /** The one charge it pays back, or null when those refunds are on several charges, or none is on record. */
  chargeId: string | null;
  /** As on a refund, for all the refunds it replaced together: the sure part and the most of what is in doubt. */
  unclear?: number;
  otherHalf?: OtherHalf;
  /** One for each charge, when those refunds are on several. */
  parts?: readonly RowPart[];
}

/** Part of one item settled earlier: by a dispute (its id), the processor's credit, or a person. */
export interface Settlement {
  /** Null for one made before the payer was recorded; it counts against the order's disputes together. */
  by: string | null;
  item: string;
  amount: number;
  currency: string;
  /** How much of it was for each charge, written down for a queued refund that is on several. */
  on?: readonly OnCharge[];
  /** The most a shared or reduced row can still release after this settlement. */
  remaining?: number;
}

export interface OnCharge {
  chargeId: string;
  amount: number;
}

/** The processor's total on the charge when a dispute settled this refund: should that stop counting, what came later can have paid it. */
export const totalItem = (refundId: string) => `total:${refundId}`;

export const BY_PROCESSOR = 'processor';
export const BY_PERSON = 'person';

/** What was agreed on one charge and what came back of it, whatever Exhibita did to the refunds and the queue since. */
export interface ChargeBalance {
  chargeId: string;
  currency: string;
  /**
   * Every refund on record except a declined one, or one cancelled for another reason than Exhibita's own, and never
   * more than the charge.
   */
  agreed: number;
  /** How much more than the charge those refunds come to, for example because one that got stuck was recorded again. */
  over?: number;
  /** What the processor returned of them. */
  credited: number;
  /** The refunds and queued refunds on it, cancelled ones too. A queued refund on several charges is in each balance. */
  items: ReadonlySet<string>;
  /** For those on several charges: what they were queued for on this one. */
  queuedFor?: ReadonlyMap<string, number>;
  /** What is left may have been paid, or be paid, on the other half of a payment taken twice. */
  otherHalf?: OtherHalf;
  /** The charges for the same money on its order, and whether an incident names them as one payment taken twice. */
  twins?: { ids: readonly string[]; takenTwice: boolean };
}

export interface OrderAccount {
  orderId: string;
  /** Left out, nothing limits what may be paid beyond each refund's own amount. */
  balances?: readonly ChargeBalance[];
  refunds: AccountRefund[];
  rows: AccountRow[];
  disputes: AccountDispute[];
  settled: Settlement[];
}

export const refundItem = (refundId: string) => `refund:${refundId}`;
export const rowItem = (incidentKey: string, orderId: string) => `queue:${incidentKey}:${orderId}`;

/** What the processor had paid of a refund when one was queued in its place. Kept so that later it is never worked out anew. */
export const creditItem = (refundId: string) => `credit:${refundId}`;

/** Marks that a dispute was weighed when this queued refund was released. Its amount is always 0: it paid for nothing. */
export const releaseItem = (incidentKey: string, orderId: string) => `released:${incidentKey}:${orderId}`;
/** The same, when that dispute had returned money on another order's charge by then and a person released it all the same. */
export const knownReturnItem = (incidentKey: string, orderId: string) => `known:${incidentKey}:${orderId}`;

const same = (a: string | null, b: string | null) => a !== null && b !== null && a.toUpperCase() === b.toUpperCase();
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const returned = (d: Pick<AccountDispute, 'outcome'>) => d.outcome === 'accepted' || d.outcome === 'lost';

/** Whether money this dispute returns pays back this charge. */
export const paysBack = (d: Pick<AccountDispute, 'charges'>, chargeId: string | null): boolean => chargeId !== null && d.charges.includes(chargeId);
/** The same, or nothing on record rules it out. */
export const mayPayBack = (d: Pick<AccountDispute, 'charges'>, chargeId: string | null): boolean => chargeId === null || d.charges.length === 0 || d.charges.includes(chargeId);
const mayShareCharge = (a: Pick<AccountDispute, 'charges'>, b: Pick<AccountDispute, 'charges'>) => a.charges.length === 0 || b.charges.length === 0 || a.charges.some((c) => b.charges.includes(c));
const balancesOf = (account: OrderAccount, item: string) => (account.balances ?? []).filter((b) => b.items.has(item));
const wonBy = (account: OrderAccount, by: string | null) => account.disputes.some((d) => d.id === by && d.outcome === 'won');

/** The charges a queued refund pays back, with what is owed on each. One whose refunds are not on record has one part with no charge. */
export const partsOf = (row: AccountRow): readonly RowPart[] => row.parts ?? [row];

/** An amount and the charge it is on; null when there is only one it can be on. */
type Share = { chargeId: string | null; amount: number };

/**
 * Which charges a settlement was for. Only one of a queued refund on several charges can be for more than one, and then
 * it was written down. Where an earlier version did not, the charges its dispute returned come first, each for no more
 * than was queued there.
 */
function sharesOf(account: OrderAccount, s: Settlement): Share[] {
  if (s.on) return [...s.on];
  const on = balancesOf(account, s.item);
  if (on.length <= 1) return [{ chargeId: null, amount: s.amount }];
  const payer = account.disputes.find((d) => d.id === s.by);
  const returnedHere = (b: ChargeBalance) => payer !== undefined && paysBack(payer, b.chargeId);
  let left = s.amount;
  return [...on.filter(returnedHere), ...on.filter((b) => !returnedHere(b))].map((b) => {
    const amount = Math.min(left, b.queuedFor?.get(s.item) ?? left);
    left -= amount;
    return { chargeId: b.chargeId, amount };
  });
}
/** What these come to on one charge, or on all of them when none is given. */
const onCharge = (shares: readonly Share[], chargeId: string | null): number => sum(shares.filter((s) => chargeId === null || s.chargeId === null || s.chargeId === chargeId).map((s) => s.amount));

/** Everything written down as settled of an item, whether or not it still counts. */
const recordedOn = (account: OrderAccount, item: string, chargeId: string | null): number => sum(account.settled.filter((s) => s.item === item).map((s) => onCharge(sharesOf(account, s), chargeId)));

/**
 * What was settled of one item and still counts, on one charge or in all. A dispute that is won now returned nothing,
 * whatever was settled with it while it was lost, and one whose payer was never recorded counts for what the returned
 * disputes cover.
 */
const settledOn = (account: OrderAccount, item: string, chargeId: string | null): number => {
  const mine = account.settled.filter((s) => s.item === item);
  return sum(mine.filter((s) => s.by !== null && !wonBy(account, s.by)).map((s) => onCharge(sharesOf(account, s), chargeId))) + (mine.some((s) => s.by === null) ? onCharge(payersOf(account).covered.get(item) ?? [], chargeId) : 0);
};

/** What was settled of one item and does not count any more: a person pays it by hand, and it is never queued by itself. */
const uncounted = (account: OrderAccount, item: string, chargeId: string): number => recordedOn(account, item, chargeId) - settledOn(account, item, chargeId);

/** An open dispute counts as if it returned its amount: what it does not dispute is owed however it ends. */
const asReturned = (disputes: readonly AccountDispute[]) => disputes.map((d): AccountDispute => (d.outcome === 'open' ? { ...d, outcome: 'accepted' } : d));

/** A refund that was cancelled for a dispute before the payer was written down. */
export type SettledBefore = Pick<AccountRefund, 'id' | 'amount' | 'currency' | 'chargeId'>;

/**
 * How much of what disputes settled of an item on a charge still counts. The same rule as for the balance, for sharing
 * the processor's credit: that comes first, because the rest of the account is worked out from it.
 */
export function settledNow(settled: readonly Settlement[], disputes: readonly AccountDispute[], before: readonly SettledBefore[]): (item: string, chargeId: string) => number {
  const account: OrderAccount = {
    orderId: '', refunds: [], rows: [], disputes: asReturned(disputes),
    settled: [...settled, ...before.map((r) => ({ by: null, item: refundItem(r.id), amount: r.amount, currency: r.currency }))],
    balances: before.map((r) => ({ chargeId: r.chargeId, currency: r.currency, agreed: r.amount, credited: 0, items: new Set([refundItem(r.id)]) })),
  };
  return (item, chargeId) => settledOn(account, item, chargeId);
}

/** What is left to pay on a charge: the one figure everything payable, and everything named for a person, must fit in. */
export const leftOn = (account: OrderAccount, b: ChargeBalance): number => {
  const settling = { ...account, settled: account.settled.filter((s) => s.by !== BY_PROCESSOR) };
  return Math.max(0, b.agreed - b.credited - sum([...b.items].map((item) => settledOn(settling, item, b.chargeId))));
};
const balanceFor = (account: OrderAccount, item: string, chargeId: string | null) => balancesOf(account, item).find((b) => chargeId === null || b.chargeId === chargeId);
const leftFor = (account: OrderAccount, item: string, chargeId: string | null): number => {
  const b = balanceFor(account, item, chargeId);
  return b ? leftOn(account, b) : Infinity;
};

/** Whether what this dispute returned of the queued refund can be worked out: its charge, amount and currency are on record and fit. */
export const countsFor = (d: AccountDispute, row: AccountRow): boolean => returnsOf(d, row) && d.amount !== null && same(d.currency, row.currency);
/** Whether money this dispute returns pays back a charge of this queued refund. */
export const returnsOf = (d: Pick<AccountDispute, 'charges'>, row: AccountRow): boolean => partsOf(row).some((p) => paysBack(d, p.chargeId));
/** The same, or nothing on record rules it out. */
export const mayReturnOf = (d: Pick<AccountDispute, 'charges'>, row: AccountRow): boolean => partsOf(row).some((p) => mayPayBack(d, p.chargeId));

/** One refund, or a queued one's part on one charge: what it can still pay there. */
interface Item {
  item: string;
  kind: 'refund' | 'row';
  /** What is surely owed on it, with every part of a credit counted once. */
  need: number;
  /** The most that can still be owed on it. More than the need only when the records do not show which refund a credit paid. */
  most: number;
  currency: string;
  chargeId: string | null;
  unclear: boolean;
  /** Set when more refunds are recorded on the charge than it was for, and the others leave no room for all of this one. */
  surplus?: true;
  /** Settling this part must not restore what the queue already took off. */
  reduced?: true;
  /** In doubt because of the other half of a payment taken twice. */
  otherHalf: boolean;
}

/** What is owed of these figures after what was settled, and never more than is left on the charge, less what comes first there. */
const owedOf = (account: OrderAccount, item: string, chargeId: string | null, amount: number, first = 0): number =>
  Math.max(0, Math.min(amount - settledOn(account, item, chargeId), leftFor(account, item, chargeId) - first));

/** Share an amount out, in this order: to each first what it was for, then what is left to whoever has room. */
function spread(amount: number, room: readonly number[], first: readonly number[], order: readonly number[]): number[] {
  let left = amount;
  const out = room.map(() => 0);
  for (const upTo of [first, room]) {
    for (const i of order) {
      const part = Math.max(0, Math.min(left, Math.min(room[i]!, upTo[i]!) - out[i]!));
      out[i]! += part;
      left -= part;
    }
  }
  return out;
}

/**
 * What a queued refund can still pay on each of its charges, together never more than its amount. That was last set for
 * what had not been settled by then, also where such a settlement does not count any more. Where more refunds are
 * recorded on a charge than it was for, the queued refunds before this one come first: payable ones, then by incident.
 * An amount too small for all its parts goes first to the ones no dispute pays, so that one is not closed for a dispute
 * on another charge.
 */
function rowItems(account: OrderAccount, row: AccountRow): Item[] {
  const item = rowItem(row.incidentKey, account.orderId);
  const parts = partsOf(row);
  const before = (r: AccountRow) => (r.status === row.status ? r.incidentKey < row.incidentKey : r.status === 'queued');
  // A retry can see the settlement before the queue update. The remainder belongs to
  // that split, even if the row still holds its old amount and another charge has room.
  const amount = account.settled.reduce((left, s) =>
    s.item === item && s.remaining !== undefined && !wonBy(account, s.by) ? Math.min(left, s.remaining) : left, row.amount);
  const first = parts.map((p) => {
    const b = balanceFor(account, item, p.chargeId);
    return b?.over ? sum(rowsOn(account, b, account.rows.filter((r) => r !== row && before(r))).map((i) => i.most)) : 0;
  });
  const disputed = (i: number) => account.disputes.some((d) => d.outcome !== 'won' && paysBack(d, parts[i]!.chargeId));
  const all = parts.map((_, i) => i);
  const order = [...all.filter((i) => !disputed(i)), ...all.filter(disputed)];
  const payable = (of: (p: RowPart) => number, upTo?: readonly number[]) =>
    spread(amount, parts.map((p, i) => Math.min(owedOf(account, item, p.chargeId, of(p), first[i]), upTo?.[i] ?? Infinity)), parts.length === 1 ? [0] : parts.map((p) => of(p) - recordedOn(account, item, p.chargeId)), order);
  const most = payable((p) => p.unclear ?? p.owed);
  // What is in doubt on one charge does not make more certain on another.
  const need = payable((p) => p.owed, most);
  return parts.map((p, i): Item => ({
    item, kind: 'row', need: need[i]!, most: most[i]!, currency: row.currency, chargeId: p.chargeId,
    unclear: p.unclear !== undefined, otherHalf: row.otherHalf !== undefined,
    ...(amount < (p.unclear ?? p.owed) ? { reduced: true } : {}),
  }));
}

/** What is still owed on a queued refund, after the processor's credit and what disputes already settled of it, and never more than is left. */
export const rowOwed = (account: OrderAccount, row: AccountRow): number => sum(rowItems(account, row).map((i) => i.need));

/** The most that can still be owed on it. More than rowOwed only when the records do not show which refund a credit paid. */
export const rowAtMost = (account: OrderAccount, row: AccountRow): number => sum(rowItems(account, row).map((i) => i.most));

const refundItems = (account: OrderAccount, r: AccountRefund): Item => {
  const item = refundItem(r.id);
  return { item, kind: 'refund', need: owedOf(account, item, r.chargeId, r.amount), most: owedOf(account, item, r.chargeId, r.unclear ?? r.amount), currency: r.currency, chargeId: r.chargeId, unclear: r.unclear !== undefined, otherHalf: r.otherHalf !== undefined };
};

/** A payable refund in the queue that should not be paid as it stands. */
export interface QueueFix {
  row: AccountRow;
  /**
   * 'hold': a dispute on the order may return, or already returned, the money. The next three hold it for a person.
   * 'unclear': no refund on record stands behind it, for example because another incident's queued refund took that
   * one over. 'credit': with what else can be paid on its charge it is more than is left, and the records do not show
   * which of them a credit paid. 'other-half': the processor returned money on the other half of a payment taken
   * twice. 'both-halves': a refund of the other half comes first. 'reduce': it is for more than can be owed.
   */
  fix: 'hold' | 'unclear' | 'credit' | 'other-half' | 'both-halves' | 'reduce';
  /** What should stay in the queue when it is reduced; 0 takes it out. */
  owed: number;
  /** The disputes it is held for. */
  issueKeys: string[];
}

/**
 * Queued refunds that break the one rule, that each amount owed is paid once: whoever queued them, and whatever
 * failed since. One whose every dispute was won, or was weighed when the refund was released, stays payable.
 * Holding comes first: how a held refund ends is decided with its disputes (core/held).
 */
export function queueFixes(account: OrderAccount): QueueFix[] {
  const settling = settleAccount(account);
  const fixes = account.rows.filter((r) => r.status === 'queued').sort((a, b) => byText(a.incidentKey, b.incidentKey)).map((row): QueueFix | { row: AccountRow; fix: null; owed: number } => {
    const weighed = new Set(account.settled.filter((s) => s.item === releaseItem(row.incidentKey, account.orderId)).map((s) => s.by));
    // Weighed while it was won, and open again or lost since. A refund is never released next to an open dispute, nor
    // next to a returned one that cannot be counted, so either says so; one that can be counted has money left. One
    // that pays this refund in full settles it instead.
    const parts = rowItems(account, row);
    const changedSince = (d: AccountDispute) =>
      d.outcome === 'open' ||
      (d.returnedElsewhere === true && !account.settled.some((s) => s.by === d.id && s.item === knownReturnItem(row.incidentKey, account.orderId))) ||
      (returned(d) &&
        (countsFor(d, row)
          ? !settling.spent.some((s) => s.item === rowItem(row.incidentKey, account.orderId)) && settling.payers.some((p) => p.dispute === d && p.left > 0) && parts.some((p) => p.most > 0 && paysBack(d, p.chargeId))
          : mayReturnOf(d, row)));
    const against = account.disputes.filter((d) => d.outcome !== 'won' && (!weighed.has(d.id) || changedSince(d)));
    // Where a credit may have paid this one or another, down to the most that can be owed: then a person looks (D-43).
    const owed = sum(parts.map((p) => p.most));
    if (against.length > 0) return { row, fix: 'hold', owed, issueKeys: against.flatMap((d) => d.issueKey ?? []) };
    if (row.refundIds.length === 0) return { row, fix: 'unclear', owed, issueKeys: [] };
    if (row.otherHalf && owed > 0) return { row, fix: row.otherHalf === 'owed' ? 'both-halves' : 'other-half', owed, issueKeys: [] };
    return { row, fix: null, owed };
  });
  const surplus = beyondLeft(account, fixes.flatMap((f) => (f.fix === null ? [f] : [])));
  return fixes.flatMap((f): QueueFix[] => {
    if (f.fix !== null) return [f];
    // Lowered, it would pay by itself what was named for a person to pay by hand.
    const paysByHand = f.row.checked && f.owed > 0 && f.owed < f.row.amount && toPayByHand(account, f.row);
    if (surplus.has(f.row) || paysByHand) return [{ ...f, fix: 'credit', issueKeys: [] }];
    return f.row.checked && f.owed < f.row.amount ? [{ ...f, fix: 'reduce', issueKeys: [] }] : [];
  });
}

/** Whether a charge this queued refund was lowered on has money a person was asked to pay by hand, besides what it took over itself. */
function toPayByHand(account: OrderAccount, row: AccountRow): boolean {
  const mine = rowItem(row.incidentKey, account.orderId);
  const own = new Set(row.refundIds.map(refundItem));
  return rowItems(account, row).some(({ chargeId, most }) => {
    const b = balanceFor(account, mine, chargeId);
    const lowered = b?.queuedFor === undefined || most < (b.queuedFor.get(mine) ?? 0) - recordedOn(account, mine, b.chargeId);
    return b !== undefined && lowered && [...b.items].some((item) => !own.has(item) && uncounted(account, item, b.chargeId) > 0);
  });
}

/**
 * The queued refunds that no longer fit in what is left on one of their charges. First comes what can be paid whatever
 * happens to the queue, the refunds that were not queued, without what is recorded beyond the charge; then the queued
 * refunds that are surely owed; then the ones a credit may have paid, by incident. The ones that do not fit are the same
 * whoever asks.
 */
function beyondLeft(account: OrderAccount, payable: readonly { row: AccountRow; owed: number }[]): Set<AccountRow> {
  const out = new Set<AccountRow>();
  const room = new Map((account.balances ?? []).map((b) => [b, leftOn(account, b) - Math.max(0, sum(refundsOn(account, b).map((r) => r.most)) - (b.over ?? 0))]));
  for (const { row } of [...payable.filter((r) => r.row.unclear === undefined), ...payable.filter((r) => r.row.unclear !== undefined)]) {
    const pays = rowItems(account, row).flatMap((i) => { const b = balanceFor(account, i.item, i.chargeId); return b && i.most > 0 ? [{ b, amount: i.most }] : []; });
    if (pays.some(({ b, amount }) => amount > room.get(b)!)) out.add(row);
    else for (const { b, amount } of pays) room.set(b, room.get(b)! - amount);
  }
  return out;
}

const refundsOn = (account: OrderAccount, b: ChargeBalance): Item[] => account.refunds.filter((r) => b.items.has(refundItem(r.id))).map((r) => refundItems(account, r));
/** What these queued refunds can pay on a charge. */
const rowsOn = (account: OrderAccount, b: ChargeBalance, rows: readonly AccountRow[]): Item[] =>
  rows.filter((r) => b.items.has(rowItem(r.incidentKey, account.orderId))).flatMap((r) => rowItems(account, r).filter((i) => i.chargeId === null || i.chargeId === b.chargeId));

/**
 * The most that refunds not in the queue may still be queued for on a charge: what is left there. Where more refunds are
 * recorded than the charge was for, the ones queued already come first. `raising`: an incident whose own one is replaced.
 */
export function roomOn(account: OrderAccount, chargeId: string, currency: string, raising?: string): number {
  const b = account.balances?.find((x) => x.chargeId === chargeId && same(x.currency, currency));
  if (!b) return Infinity;
  return Math.max(0, leftOn(account, b) - (b.over ? sum(rowsOn(account, b, account.rows.filter((r) => r.incidentKey !== raising)).map((i) => i.most)) : 0));
}

/**
 * The part of a held refund that a person takes off a charge by cancelling it. In doubt, or where more refunds are
 * recorded than the charge was for, only what nothing else on the charge may still be owed: cancelling the one that a
 * credit paid must not take the money from the other.
 */
export function givenUp(account: OrderAccount, row: AccountRow, paid: number, chargeId: string | null = row.chargeId): number {
  // Removing an untraceable entry from an old queue forgives no debt. After cancellation the
  // incident's impacts could otherwise assign that whole amount to unrelated refunds.
  if (!row.refundIds.length) return 0;
  const item = rowItem(row.incidentKey, account.orderId);
  const mine = rowItems(account, row).find((i) => i.chargeId === chargeId)!;
  const b = balanceFor(account, item, chargeId);
  if (!b || (!mine.unclear && !b.over)) return Math.max(0, (mine.unclear ? mine.need : mine.most) - paid);
  const others = [...refundsOn(account, b), ...rowsOn(account, b, account.rows.filter((r) => r !== row))];
  return Math.max(0, Math.min(mine.most - paid, leftOn(account, b) - paid - sum(others.map((i) => i.most))));
}

/** What is written down when a person cancels a held refund of which the disputes paid this much. */
export function cancelledByPerson(account: OrderAccount, row: AccountRow, paid: readonly Settlement[]): Settlement {
  const on = partsOf(row).map(({ chargeId }) => ({ chargeId: chargeId!, amount: givenUp(account, row, sum(paid.map((s) => onCharge(sharesOf(account, s), chargeId))), chargeId) }));
  return { by: BY_PERSON, item: rowItem(row.incidentKey, account.orderId), amount: sum(on.map((o) => o.amount)), currency: row.currency, ...(row.parts ? { on } : {}) };
}

/**
 * Everything owed on the order: refunds first by id, then queued refunds by incident, part by part, and then in the same
 * order what is in doubt because of the other half of its payment, so a dispute settles the half that is owed. Where more
 * refunds are recorded on a charge than it was for, the last of those not in the queue are left with what the others leave.
 */
export function itemsOf(account: OrderAccount): Item[] {
  const items = [
    ...[...account.refunds].sort((a, b) => byText(a.id, b.id)).map((r) => refundItems(account, r)),
    ...[...account.rows].sort((a, b) => byText(a.incidentKey, b.incidentKey)).flatMap((r) => rowItems(account, r)),
  ];
  for (const b of account.balances ?? []) {
    if (!b.over) continue;
    const here = items.filter((i) => i.chargeId === b.chargeId && b.items.has(i.item));
    let beyond = sum(here.map((i) => i.need)) - leftOn(account, b);
    for (const i of here.filter((x) => x.kind === 'refund').reverse()) {
      const off = Math.max(0, Math.min(i.need, beyond));
      beyond -= off;
      // With nothing left on the charge either, this one is not owed to anybody.
      if (off > 0 || leftOn(account, b) === 0) Object.assign(i, { need: i.need - off, surplus: true });
    }
  }
  return [...items.filter((i) => !i.otherHalf), ...items.filter((i) => i.otherHalf)];
}

interface Payer {
  dispute: AccountDispute;
  left: number;
}

/**
 * What each accepted or lost dispute returned and has not settled anything with yet, in dispute id order. Something
 * settled before the payer was recorded is taken from the ones on its charge; `covered` is how much of it they returned.
 */
function payersOf(account: OrderAccount): { payers: Payer[]; covered: Map<string, Share[]> } {
  const payers = account.disputes
    .filter((d) => returned(d) && d.amount !== null)
    .sort((a, b) => byText(a.id, b.id))
    .map((dispute): Payer => ({ dispute, left: dispute.amount! - sum(account.settled.filter((s) => s.by === dispute.id).map((s) => s.amount)) }));
  const covered = new Map<string, Share[]>();
  // First the ones whose charge is on record: another may be a second queued refund for the same money.
  const before = account.settled.filter((s) => s.by === null);
  const placed = (s: Settlement) => balancesOf(account, s.item).length > 0;
  for (const s of [...before.filter(placed), ...before.filter((x) => !placed(x))]) {
    const only = balancesOf(account, s.item)[0]?.chargeId;
    covered.set(s.item, sharesOf(account, s).map(({ chargeId, amount }) => {
      const charge = chargeId ?? only;
      // The released version cancelled a whole queue without recording its payer. A doubtful half of a
      // duplicate cannot claim the chargeback ahead of a certain debt on the other half (D-51).
      const doubtful = balanceFor(account, s.item, charge ?? null)?.otherHalf;
      const certain = doubtful && charge ? account.balances?.filter((b) =>
        !b.otherHalf && b.twins?.takenTwice && b.twins.ids.includes(charge) && b.agreed > b.credited) : undefined;
      const able = payers.filter((p) => same(p.dispute.currency, s.currency) && (charge === undefined || paysBack(p.dispute, charge))
        && !certain?.some((b) => paysBack(p.dispute, b.chargeId)));
      return { chargeId, amount: sum(take(able, amount).map((t) => t.amount)) };
    }));
  }
  return { payers, covered };
}

/** Spend up to this amount from the payers in order; returns who paid how much. */
function take(payers: readonly Payer[], amount: number): { by: string; amount: number }[] {
  const out: { by: string; amount: number }[] = [];
  let due = amount;
  for (const p of payers) {
    const part = Math.min(Math.max(0, p.left), due);
    if (part <= 0) continue;
    p.left -= part;
    due -= part;
    out.push({ by: p.dispute.id, amount: part });
  }
  return out;
}

export interface Settling {
  /** Newly covered, to be recorded and then cancelled. An item is covered in full or not at all. */
  spent: Settlement[];
  /** Covered by an earlier run that stopped before cancelling it. */
  unfinished: string[];
  /** What is left of each returned dispute afterwards. */
  payers: Payer[];
}

const ableToPay = (payers: readonly Payer[], { currency, chargeId }: Item) => payers.filter((p) => same(p.dispute.currency, currency) && paysBack(p.dispute, chargeId));

/** What disputes paid of one item's parts, as it is written down: once for each dispute, with the charges where there are several. */
function paidOf(parts: readonly Item[], taken: readonly { by: string; amount: number; chargeId: string | null }[]): Settlement[] {
  const { item, currency } = parts[0]!;
  const remaining = sum(parts.map((p) => p.most)) - sum(taken.map((t) => t.amount));
  return [...new Set(taken.map((t) => t.by))].map((by) => {
    const on = taken.filter((t) => t.by === by).map(({ chargeId, amount }) => ({ chargeId: chargeId!, amount }));
    return {
      by, item, amount: sum(on.map((o) => o.amount)), currency,
      ...(parts.length > 1 ? { on } : {}),
      ...(parts.length > 1 || parts[0]!.reduced ? { remaining } : {}),
    };
  });
}

const byItem = (items: readonly Item[]): Item[][] => [...new Set(items.map((i) => i.item))].map((item) => items.filter((i) => i.item === item));

/**
 * Which owed items the order's returned disputes settle now. An accepted dispute and a lost one returned the money
 * alike, so either settles a refund, whether or not one was queued in its place (D-43). A queued refund on several
 * charges is settled once every part of it is.
 */
export function settleAccount(account: OrderAccount): Settling {
  const { payers } = payersOf(account);
  const spent: Settlement[] = [];
  const unfinished: string[] = [];
  const items = byItem(itemsOf(account));
  for (const parts of items) {
    const { item } = parts[0]!;
    if (parts.every((p) => p.need === 0)) {
      if (account.settled.some((s) => s.item === item && !wonBy(account, s.by))) unfinished.push(item);
      continue;
    }
    // A cancelled refund can become owed again. A dispute of that same payment
    // must cover it before a second, uncertain refund on the other half.
    const owesTwin = (part: Item) => part.otherHalf && account.balances?.some((b) =>
      part.chargeId !== null && b.twins?.takenTwice && b.twins.ids.includes(part.chargeId) &&
      !b.otherHalf && leftOn(account, b) > 0);
    if (parts.some(owesTwin)) continue;
    const before = payers.map((p) => p.left);
    const taken = parts.flatMap((p) => take(ableToPay(payers, p), p.need).map((t) => ({ ...t, chargeId: p.chargeId })));
    if (sum(taken.map((t) => t.amount)) === sum(parts.map((p) => p.need))) spent.push(...paidOf(parts, taken));
    else payers.forEach((p, i) => { p.left = before[i]!; });
  }
  // Nobody can say whether a credit paid this one, or it is more than the charge was for. It need not matter: once the
  // disputes cover all that was left on the charge, it must not be paid either way.
  for (const parts of items) {
    const { item, currency } = parts[0]!;
    if (!parts.some((p) => p.unclear || p.surplus) || parts.some((p) => p.need > 0 || stillOwedOn(account, spent, p.chargeId)) || unfinished.includes(item)) continue;
    const payer = payers.find((p) => parts.some((x) => paysBack(p.dispute, x.chargeId)));
    if (payer) spent.push({ by: payer.dispute.id, item, amount: 0, currency });
  }
  return { spent, unfinished, payers };
}

/**
 * What the returned disputes have left pays part of what they do not cover in full. Held refunds share it first, by
 * incident, then the refunds that were not queued, by id, so two of them never both count on it. What is in doubt
 * because of the other half of its payment comes after both.
 */
export function partlySettled(account: OrderAccount, { spent, payers }: Settling): Map<string, Settlement[]> {
  const left = payers.map((p) => ({ ...p }));
  const done = new Set([...spent.map((s) => s.item), ...account.rows.filter((r) => r.status === 'queued').map((r) => rowItem(r.incidentKey, account.orderId))]);
  const items = byItem(itemsOf(account)).filter(([i]) => !done.has(i!.item));
  const last = (i: Item) => (i.otherHalf ? 2 : 0) + (i.kind === 'refund' ? 1 : 0);
  return new Map(
    items.sort(([a], [b]) => last(a!) - last(b!))
      .map((parts) => [parts[0]!.item, paidOf(parts, parts.flatMap((p) => take(ableToPay(left, p), p.need).map((t) => ({ ...t, chargeId: p.chargeId }))))]),
  );
}

/** A refund that was not queued and that the order's ended disputes did not settle, for a person to look at. */
export interface LeftOpen {
  refundId: string;
  chargeId: string;
  /** The most that can still be owed on it. */
  amount: number;
  /** What is left on its charge for all of these together. */
  left: number;
  currency: string;
  why: 'unclear' | 'other-half' | 'both-halves' | 'part' | 'unknown' | 'elsewhere' | 'not-returned' | 'surplus';
}

/**
 * The refunds nothing else settles once every dispute on the order has ended and not all were won. Queueing one
 * could pay again what a dispute returned, and the refund itself is for more than is left, so a person pays the rest.
 * So is one that the charge has no room for, next to what is queued there, whatever disputes there were.
 */
export function leftAfterDisputes(account: OrderAccount): LeftOpen[] {
  const { disputes, refunds } = account;
  if (disputes.some((d) => d.outcome === 'open')) return [];
  const allWon = disputes.every((d) => d.outcome === 'won');
  const settling = settleAccount(account);
  const parts = partlySettled(account, settling);
  const after: OrderAccount = { ...account, settled: [...account.settled, ...settling.spent, ...[...parts.values()].flat()] };
  // Where more is recorded on a charge than it was for, all its lines together are for no more than is left there.
  const listed = new Map<ChargeBalance, number>();
  return refunds.flatMap((r): LeftOpen[] => {
    const { item, most } = refundItems(account, r);
    if (settling.unfinished.includes(item) || settling.spent.some((s) => s.item === item)) return [];
    const part = sum((parts.get(item) ?? []).map((s) => s.amount));
    const b = balanceFor(account, item, r.chargeId);
    const surplus = b?.over !== undefined && roomOn(after, r.chargeId, r.currency) === 0;
    if (allWon && !surplus) return [];
    const left = b && surplus ? leftOn(after, b) : roomOn(after, r.chargeId, r.currency);
    const amount = Math.min(left - (b?.over ? (listed.get(b) ?? 0) : 0), most - part);
    if (b && amount > 0) listed.set(b, (listed.get(b) ?? 0) + amount);
    const line = { refundId: r.id, chargeId: r.chargeId, amount, left, currency: r.currency };
    if (surplus) return amount > 0 ? [{ ...line, why: 'surplus' }] : [];
    const unknown = disputes.filter((d) => d.outcome === 'unknown');
    const why = r.otherHalf === 'owed' ? 'both-halves' : r.otherHalf ? 'other-half' : r.unclear !== undefined ? 'unclear' : unknown.length > 0 ? (unknown.every((d) => d.returnedElsewhere) ? 'elsewhere' : 'unknown') : part > 0 ? 'part' : 'not-returned';
    return amount > 0 ? [{ ...line, why }] : [];
  });
}

/**
 * These lines as one card lists them: those of one charge come to no more than is left there. Where a credit may have
 * paid any of them, each alone can still be owed in full, so the card of another incident lists its own the same way.
 */
export function withinLeft<T extends LeftOpen & { orderId: string }>(lines: readonly T[]): T[] {
  const used = new Map<string, number>();
  return lines.flatMap((l) => {
    const key = [l.orderId, l.chargeId, l.currency].join('\u0000');
    const amount = Math.min(l.amount, l.left - (used.get(key) ?? 0));
    if (amount <= 0) return [];
    used.set(key, (used.get(key) ?? 0) + amount);
    return [{ ...l, amount }];
  });
}

/**
 * Whether anything on this charge is still owed after what the disputes settle, or cannot be ruled out. A refund
 * a person cancelled counts: that does not say which refund an unclear credit paid.
 */
export const stillOwedOn = (account: OrderAccount, spent: readonly Settlement[], chargeId: string | null): boolean =>
  chargeId === null ||
  account.settled.some((s) => s.by === BY_PERSON) ||
  itemsOf(account).some((i) => i.chargeId === chargeId && i.need > 0 && !spent.some((s) => s.item === i.item));

/** A refund that was cancelled although money is still owed on it, so nothing in the queue will ever pay that. */
export interface Unpaid {
  /** The refund, or the incident of the queued refund. */
  item: string;
  /** The charge it is owed on, or null when that is not on record. */
  chargeId: string | null;
  /** What is owed and nothing else on the charge will pay. */
  amount: number;
  currency: string;
  /**
   * 'dropped': cancelled for a queued one that was never queued. 'returned-less': an earlier version cancelled it for a
   * dispute that returned less. 'won': the dispute it was cancelled for is won now. 'less-credit': it was cancelled or
   * lowered for what the processor had returned, and the processor shows less now.
   */
  why: 'dropped' | 'returned-less' | 'won' | 'less-credit';
  /** It may have been paid in part or in full, but how much cannot be worked out. */
  unsure: boolean;
  otherHalf?: OtherHalf;
  /** In doubt because a credit that the records take off a queued refund may have been this, paid by hand. */
  credit?: true;
}

/**
 * What a person must still pay of refunds that were cancelled: what is left on their charge once everything that can
 * still be paid there is taken off, and then what its disputes returned or may still return. Everything else on the
 * account has first call on that money. What is left on a charge after that is named as well, so nothing owed is ever
 * out of sight: the processor's total went down after a refund was cancelled or lowered for it.
 */
export function leftUnpaid(account: OrderAccount, dropped: readonly AccountRefund[]): Unpaid[] {
  const open: OrderAccount = { ...account, disputes: asReturned(account.disputes) };
  const { covered } = payersOf(open);
  const { spent, payers } = settleAccount(open);
  const ended: OrderAccount = { ...open, settled: [...open.settled, ...spent] };
  const balances = account.balances ?? [];
  const pay = (chargeId: string | null, currency: string, amount: number) => sum(take(payers.filter((p) => same(p.dispute.currency, currency) && paysBack(p.dispute, chargeId)), amount).map((t) => t.amount));
  const items = itemsOf(ended);
  // Not what the other half of a payment puts in doubt: what a dispute returned of that payment is not for both.
  for (const i of items) if (!i.otherHalf) pay(i.chargeId, i.currency, i.need);

  type Line = Pick<Unpaid, 'item' | 'chargeId' | 'amount' | 'currency' | 'why'>;
  const cancelled: Line[] = dropped.map((r) => ({ item: refundItem(r.id), chargeId: r.chargeId, amount: r.amount, currency: r.currency, why: 'dropped' }));
  for (const s of account.settled) {
    const why = wonBy(account, s.by) ? 'won' : s.by === null ? 'returned-less' : null;
    if (!why) continue;
    const only = balancesOf(account, s.item)[0]?.chargeId ?? null;
    for (const { chargeId, amount } of sharesOf(account, s)) {
      const left = why === 'won' ? amount : amount - onCharge(covered.get(s.item) ?? [], chargeId);
      if (left > 0) cancelled.push({ item: s.item, chargeId: chargeId ?? only, amount: left, currency: s.currency, why });
    }
  }
  const spare = new Map(balances.map((b) => [b, leftOn(ended, b) - stillPayable(ended, items, b)]));
  const named = cancelled.sort((a, b) => byText(a.item, b.item)).map((c): Line => {
    const b = balanceFor(account, c.item, c.chargeId);
    const most = Math.max(0, Math.min(c.amount, b ? spare.get(b)! : c.amount));
    if (b) spare.set(b, spare.get(b)! - most);
    return { ...c, amount: most };
  });
  const rest = balances.flatMap((b): Line[] => {
    // What a person sees on hold, or is told to check first, is shown for the most that may be owed.
    const shown = sum(items.filter((i) => i.chargeId === b.chargeId && b.items.has(i.item)).map((i) => i.most - i.need)) - sum(rowsOn(ended, b, queuedRows(ended)).map((i) => i.most - i.need));
    const amount = spare.get(b)! - shown;
    return amount > 0 ? [{ item: cancelledFor(account, b), chargeId: b.chargeId, amount, currency: b.currency, why: 'less-credit' }] : [];
  });
  return [...named, ...rest].flatMap((c): Unpaid[] => {
    const amount = c.amount - pay(c.chargeId, c.currency, c.amount);
    const inDoubt = account.disputes.some((d) => d.outcome !== 'won' && mayPayBack(d, c.chargeId) && (d.outcome === 'unknown' || d.amount === null || !paysBack(d, c.chargeId) || !same(d.currency, c.currency)));
    const otherHalf = balanceFor(account, c.item, c.chargeId)?.otherHalf;
    const credit = !inDoubt && !otherHalf && notLoweredYet(account, balanceFor(account, c.item, c.chargeId));
    return amount > 0 ? [{ ...c, amount, unsure: inDoubt || otherHalf !== undefined || credit, ...(otherHalf && !inDoubt ? { otherHalf } : {}), ...(credit ? { credit } : {}) }] : [];
  });
}

/** Whether the processor returned money on this charge and a queued refund there is still for more than can be owed on it. */
const notLoweredYet = (account: OrderAccount, b: ChargeBalance | undefined): boolean =>
  b !== undefined && b.credited > 0 && account.rows.some((r) => r.checked && b.items.has(rowItem(r.incidentKey, account.orderId)) && rowAtMost(account, r) < r.amount);

const queuedRows = (account: OrderAccount) => account.rows.filter((r) => r.status === 'queued');

/** What the refunds and queued refunds on this charge that are not cancelled will pay. */
const stillPayable = (account: OrderAccount, items: readonly Item[], b: ChargeBalance): number =>
  sum(items.filter((i) => i.kind === 'refund' && b.items.has(i.item)).map((i) => i.need)) +
  sum(rowsOn(account, b, queuedRows(account)).map((i) => i.most)) +
  sum(rowsOn(account, b, account.rows.filter((r) => r.status === 'held')).map((i) => i.need));

/** The queued refund on this charge that was cancelled or lowered for the processor's credit, or else any refund there. */
const cancelledFor = (account: OrderAccount, b: ChargeBalance): string => {
  const items = [...b.items].sort(byText);
  const paid = (item: string) => account.settled.some((s) => s.by === BY_PROCESSOR && s.item === item);
  return items.find(paid) ?? items.find((item) => item.startsWith('queue:')) ?? items[0]!;
};

export interface AcceptOffer {
  /** Why a person must decide this one, or null when accepting it returns no more than is owed. */
  blocked: string | null;
  /** The items accepting it would settle. */
  settles: string[];
}

/**
 * Whether one open dispute may be accepted together with others, and what that settles. Accepting returns the
 * disputed amount whatever else happens on the charge, so next to any other dispute on it that is not won it is
 * safe only when what is owed covers them all. Money owed beyond what the disputes return needs a person too.
 * What is owed on another charge is left alone. Two disputes on the halves of one duplicate: see collect/pairs.
 */
export function offerAccept(account: OrderAccount, disputeId: string): AcceptOffer {
  const d = account.disputes.find((x) => x.id === disputeId);
  if (!d || d.amount === null) return { blocked: 'its amount could not be read', settles: [] };
  // Open disputes are taken in id order, each after the ones before it, so two never count on the same refund.
  let after: OrderAccount = account;
  let settles: string[] = [];
  const settle = () => {
    const { spent } = settleAccount(after);
    after = { ...after, settled: [...after.settled, ...spent] };
    return spent.map((s) => s.item);
  };
  settle();
  for (const { id } of [...account.disputes].filter((x) => x.outcome === 'open').sort((a, b) => byText(a.id, b.id))) {
    after = { ...after, disputes: after.disputes.map((x) => (x.id === id ? { ...x, outcome: 'accepted' } : x)) };
    const items = settle();
    if (id === disputeId) settles = [...new Set(items)];
  }
  const blocked = (why: string): AcceptOffer => ({ blocked: why, settles });

  const here = itemsOf(account).filter((i) => mayPayBack(d, i.chargeId));
  const half = [...account.refunds.filter((r) => mayPayBack(d, r.chargeId)), ...account.rows.filter((r) => mayReturnOf(d, r))].flatMap((r) => r.otherHalf ?? []);
  if (half.includes(true)) return blocked('the processor refunded money on the other half of a payment taken twice');
  if (half.length > 0) return blocked('refunds are recorded on both halves of a payment taken twice, for more than is owed back');
  if (here.some((i) => i.unclear)) return blocked('the processor refunded money on its charge, and the records do not show which refund that paid');
  const items = here.filter((i) => i.need > 0);
  if (items.some((i) => !same(i.currency, d.currency))) return blocked('a refund is owed on its order in another currency');
  const others = account.disputes.filter((x) => x !== d && x.outcome !== 'won' && mayShareCharge(x, d));
  const unclear = others.some((x) => x.outcome === 'unknown' || x.amount === null || !same(x.currency, d.currency));
  const owed = sum(items.map((i) => i.need));
  // What the disputes return that has not settled anything yet, counting this one and every other open one.
  const returning = d.amount + sum(others.filter((x) => x.outcome === 'open').map((x) => x.amount ?? 0)) + sum(payersOf(account).payers.filter((p) => mayShareCharge(p.dispute, d)).map((p) => Math.max(0, p.left)));
  if (others.length > 0 && (unclear || returning > owed)) return blocked('there is another dispute on the same payment, and accepting both could return more than is owed');
  // A cancellation may have left no live refund, even though an older record still links
  // this dispute to the incident. A known balance puts an upper bound on any bulk return.
  const balances = account.balances?.filter((b) => paysBack(d, b.chargeId)) ?? [];
  if (balances.length && d.amount > sum(balances.filter((b) => same(b.currency, d.currency)).map((b) => leftOn(account, b)))) {
    return blocked('accepting would return more than is left on its payment');
  }
  if (owed > returning) return blocked('more is still owed on its payment than it disputes');
  if (account.rows.some((r) => r.parts && returnsOf(d, r) && items.some((i) => i.item === rowItem(r.incidentKey, account.orderId)) && !settles.includes(rowItem(r.incidentKey, account.orderId)))) return blocked('the refund queued for its order also pays back another charge');
  return { blocked: null, settles };
}
