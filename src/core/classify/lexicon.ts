// Customer-message classifier: a phrase lexicon with negation handling (D-02).
// No model, no network call. Every label it produces is an Inference, never a Record, and carries
// the exact phrase it matched so the UI can quote it.
//
// Labels are independent facets of a message, not exclusive states: "It arrived broken" is both an
// acknowledgement and a complaint (review B3).
//
// Two rules carry everything, and they lean the same way:
// 1. A confirmation (acknowledged receipt or refund) is quoted to a bank as the customer's own words. It is given
//    only when the whole sentence, and what follows it, plainly says so for this order. That is one test, in
//    confirm.ts, and what does not pass it is dropped. A message that denies something confirms nothing about it.
// 2. What speaks against the merchant is dropped only when the text plainly says the opposite or plainly speaks of
//    something else. In doubt it stays, so that a person reads it. A "not" that may belong to a receipt verb makes a
//    denial (negatorOf), and one that may belong to something else does not take back a cancellation, a request or
//    a complaint (plainlyNegated).
//
// What a denial is about, the goods or the refund, is its own object or subject, then whatever "it" last referred
// to. When that is not clear, both denials are recorded. Questions assert nothing ("Has it arrived yet?"), except
// those that only make sense when it has not ("Where is my order?", "Why has it not arrived?").

import { namesOrderAt } from '../sources/ticket-text';
import { ANOTHER, plainlySays } from './confirm';
import { deniedAfter, DETERMINERS, FILLERS, GOODS, isGoodsWord, negates, negatorOf, NOT_GOODS, onlyAsked, ownSubject, PAPERWORK, plainlyNegated, PREPOSITIONS, PRONOUNS, REFUND_WORDS, CLAUSE_BREAKS, REACH, Sentences } from './grammar';
import { PUNCTUATION, tokenize, type Token } from './tokens';

export type MessageLabel =
  | 'acknowledged-receipt'
  | 'denied-receipt'
  | 'complained'
  /** Only part of the order came, or an empty box: a complaint, and not a receipt. */
  | 'received-incomplete'
  | 'requested-refund'
  | 'acknowledged-refund'
  | 'refund-not-received'
  | 'refund-promised'
  | 'cancelled'
  /** Wanted to cancel and was not able to. */
  | 'tried-to-cancel'
  | 'mentioned-bank';

export interface LabelMatch {
  label: MessageLabel;
  /** The matched text, as written by the customer. */
  phrase: string;
  /** Character offsets into the original message. */
  start: number;
  end: number;
  negated: boolean;
}

interface Entry {
  phrase: string;
  /** Label when the phrase is not negated. Null: the phrase only means something when negated. */
  label: MessageLabel | null;
  /** Label when the phrase is negated ("never arrived"). Null: negation cancels it. */
  negated: MessageLabel | null;
  /** Words that, straight after the phrase, mean it is about something else ("got it working"). */
  notBefore?: readonly string[];
  /** A receipt verb that can be about the goods or the refund, depending on the words around it. */
  receiptVerb?: boolean;
  /** Counts only when the goods or a refund are named with it ("never got a refund", "have not sent my parcel"). */
  named?: boolean;
  /** What arrives, rather than what someone receives: its subject is the thing that did not come. */
  comes?: boolean;
  /** Something the merchant does. Negated, it counts only when the merchant failed to do it. */
  merchantDoes?: boolean;
  /** Only ever about money ("paid back"), or only about goods ("shipped"). */
  about?: 'refund' | 'goods';
  /** An empty box or a part delivery. */
  incomplete?: boolean;
}

/** After "got it" or "get it", these mean the customer is talking about something other than a parcel. */
const NOT_A_PARCEL = ['working', 'work', 'wrong', 'right', 'fixed', 'sorted', 'done', 'running', 'to', 'figured', 'installed', 'set', 'open', 'opened', 'off', 'out', 'started', 'start', 'charged', 'connected', 'together', 'assembled', 'clean', 'resolved'];
/** After "come" or "came". "It did not come with a charger" is about what was in the box. */
const NOT_ARRIVING = ['with', 'off', 'out', 'apart', 'undone', 'loose', 'clean', 'close', 'across'];

const receipt = (phrase: string, notBefore?: readonly string[]): Entry => ({ phrase, label: 'acknowledged-receipt', negated: 'denied-receipt', receiptVerb: true, ...(notBefore ? { notBefore } : {}) });
const receiptIfNegated = (phrase: string, notBefore?: readonly string[]): Entry => ({ ...receipt(phrase, notBefore), label: null });
/** A verb that says many things, so it counts only with the goods or the refund beside it. */
const namedOnly = (phrase: string, about?: 'refund' | 'goods'): Entry => ({ ...receiptIfNegated(phrase), named: true, ...(about ? { about } : {}) });
const sending = (phrase: string, about?: 'refund' | 'goods'): Entry => ({ ...namedOnly(phrase, about), merchantDoes: true });
const denial = (phrase: string): Entry => ({ phrase, label: 'denied-receipt', negated: null });
/** A denial about the goods unless a refund word sits beside it ("still waiting for my refund"). */
const denialVerb = (phrase: string, notBefore?: readonly string[]): Entry => ({ ...denial(phrase), receiptVerb: true, ...(notBefore ? { notBefore } : {}) });
const complaint = (phrase: string): Entry => ({ phrase, label: 'complained', negated: null });
const complaintIfNegated = (phrase: string): Entry => ({ phrase, label: null, negated: 'complained' });
const incomplete = (phrase: string): Entry => ({ ...complaint(phrase), incomplete: true });
const refundRequest = (phrase: string): Entry => ({ phrase, label: 'requested-refund', negated: null });
/** "Refund me" asks for one; "you did not refund me" says it never came. */
const refundDemand = (phrase: string): Entry => ({ phrase, label: 'requested-refund', negated: 'refund-not-received', merchantDoes: true });
const refundNotMade = (phrase: string): Entry => ({ phrase, label: null, negated: 'refund-not-received', merchantDoes: true });
const refundThanks = (phrase: string): Entry => ({ phrase, label: 'acknowledged-refund', negated: 'refund-not-received' });
const cancellation = (phrase: string): Entry => ({ phrase, label: 'cancelled', negated: null });
const blockedCancel = (phrase: string): Entry => ({ phrase, label: 'tried-to-cancel', negated: null });
/** A bank mention signals dispute risk whether or not it is negated ("I don't want to call my bank"). */
const bank = (phrase: string): Entry => ({ phrase, label: 'mentioned-bank', negated: 'mentioned-bank' });

/** "my parcel", "the order": every way these phrases name the goods. */
const theGoods = (before: string, goods: readonly string[] = GOODS): string[] => goods.flatMap((g) => [`${before} my ${g}`, `${before} the ${g}`]);
/** What a customer confirms receiving. "The delivery" and "the box" can be a slip or an empty box, so they only count in a denial. */
const CONFIRMABLE = ['package', 'parcel', 'order', 'item'];

const ARRIVING = /^(?:arrived?|came|came today|come|show(?:ed|n)? up|turn(?:ed)? up|(?:yet|still) to (?:arrive|be delivered|show up|appear|come)|g[eo]t here|gotten here|appear(?:ed)?|landed|ma[dk]e it|left (?:the|your) (?:warehouse|depot)|c[ao]me through|g(?:o|one) through|went through|(?:reach(?:ed)?|hit) (?:me|us|my))$/;
const arriving = (e: Entry): Entry => (ARRIVING.test(e.phrase) ? { ...e, comes: true } : e);
const NEVER_THERE = ['yet to', 'still to'];

const LEXICON: readonly Entry[] = [
  receipt('got it', NOT_A_PARCEL),
  ...[...theGoods('got', CONFIRMABLE), ...theGoods('received', CONFIRMABLE), 'received it', 'arrived', 'came today', 'picked it up', 'have it now',
    'showed up', 'turned up'].map((p) => receipt(p)).map(arriving),
  receiptIfNegated('get it', NOT_A_PARCEL),
  // Not "have the box": "I don't have the box any more" is from someone who received it.
  ...[...theGoods('get'), 'got my box', 'got the box', 'got my delivery', 'got the delivery', ...theGoods('have', ['package', 'parcel', 'order', 'item', 'delivery']), 'received', 'receive', 'receiving', 'have it', 'have anything', 'got anything', 'received anything', 'get anything',
    'had it', 'had anything', 'seen it', 'seen anything', 'delivered', 'deliver', 'arrive', 'gotten', 'shown up', 'show up', 'turn up', 'got here', 'get here', 'gotten here', 'come through', 'came through', 'reached me', 'reach me', 'reached us', 'reach us', 'reached my', 'reach my', 'hit my', 'left the warehouse', 'left your warehouse', 'left the depot',
    'picked up my parcel'].map((p) => receiptIfNegated(p)).map(arriving),
  ...['came', 'come'].map((p) => arriving(receiptIfNegated(p, NOT_ARRIVING))),
  ...['appeared', 'appear', 'landed'].map((p) => arriving(namedOnly(p))),
  ...['made it', 'make it'].map((p) => arriving({ ...namedOnly(p), notBefore: ['right', 'clear', 'work', 'up', 'fit', 'easy', 'worse', 'better'] })),
  ...['go through', 'gone through', 'went through'].map((p) => arriving(namedOnly(p, 'refund'))),
  ...['given', 'seen', 'saw', 'had', 'handed'].map((p) => namedOnly(p)),
  // "I cannot see my order in the app" is about the app.
  namedOnly('see', 'refund'),
  // "I do not have the item any more" is from someone who received it.
  namedOnly('have', 'refund'),
  ...['have any parcel', 'have any package', 'have any order', 'have any delivery', 'left at my door', 'left at the door', 'left on my doorstep'].map((p) => receiptIfNegated(p)),
  ...['get what i ordered', 'received what i ordered', 'receive what i ordered', 'get what i paid for', 'receive what i paid for', 'get what i bought', 'receive what i bought'].map((p) => receiptIfNegated(p)),
  ...['sent', 'send', 'gave', 'give', 'brought', 'bring'].map((p) => sending(p)),
  ...['shipped', 'ship', 'dispatched', 'dispatch'].map((p) => sending(p, 'goods')),
  ...['processed', 'process', 'issued', 'issue', 'paid', 'pay', 'credited', 'credit', 'made', 'make', 'done', 'completed', 'returned', 'return'].map((p) => sending(p, 'refund')),
  // Receiving nothing, or yet to receive: the negator is part of the phrase, not before it.
  ...['received', 'got', 'receive', 'get', 'had', 'have'].flatMap((v) => [`${v} nothing`, `${v} none`]).map((p) => denialVerb(p, ['but', 'except', 'other', 'apart', 'to', 'against', 'wrong', 'else', 'bad'])),
  ...['got', 'received', 'get'].map((v) => denialVerb(v + ' absolutely nothing', ['but', 'except', 'to', 'against', 'wrong', 'else'])),
  ...NEVER_THERE.flatMap((p) => [`${p} receive`, `${p} get`, `${p} see`, `${p} arrive`, `${p} be delivered`, `${p} show up`, `${p} appear`, `${p} come`]).map((p) => denialVerb(p)).map(arriving),
  // "got" and "get" say many things: "I never got through to anyone".
  { ...receipt('got'), named: true },
  namedOnly('get'),
  ...['refunded', 'reimbursed', 'repaid', 'paid me back', 'pay me back', 'paid us back', 'paid back', 'refund the payment', 'refund my order'].map(refundNotMade),
  ...['still waiting', 'been waiting', 'am waiting'].map((p) => ({ ...denialVerb(p), ...(p === 'still waiting' ? {} : { named: true }) })),
  ...['mail', 'post'].map((by) => denial(`lost in the ${by}`)),
  ...['nothing at my door', 'delivery never happened', 'delivery did not happen'].map(denial),
  ...GOODS.map((g) => denial(`missing ${g}`)),
  ...['broken', 'cracked', 'damaged', 'defective', 'faulty', 'not as described', 'not what i ordered', 'wrong item',
    'wrong size', 'poor quality', 'disappointed', 'unhappy', 'not happy', 'terrible', 'misleading', 'does not work',
    'not working', 'stopped working', 'fake', 'scam', 'ripped off', 'complaint', 'does not match', 'did not match',
    'nothing like', 'different from', 'missing'].map(complaint),
  ...['arrived empty', 'came empty', 'box was empty', 'package was empty', 'parcel was empty', 'it was empty', 'empty box', 'empty package', 'empty parcel', 'empty envelope'].map(incomplete),
  ...['get it to work', 'get it working'].map(complaintIfNegated),
  ...['want a refund', 'want my refund', 'need a refund', 'request a refund', 'requesting a refund',
    'refund please', 'please refund', 'like a refund',
    'demand a refund', 'money back', 'return it', 'send it back', 'want to return'].map(refundRequest),
  { ...refundRequest('get a refund'), negated: 'refund-not-received' },
  ...['refund me', 'issue a refund', 'give me a refund', 'give me my refund', 'give me my money back'].map(refundDemand),
  ...['thanks for the refund', 'thank you for the refund', 'refund came through', 'got the refund',
    'got my refund', 'received the refund', 'received my refund', 'refund arrived'].map(refundThanks),
  ...['cancelled', 'cancel my subscription', 'cancel my order', 'want to cancel', 'please cancel',
    'unsubscribed'].map(cancellation),
  ...['can not cancel', 'could not cancel', 'unable to cancel', 'not able to cancel', 'not let me cancel', 'not letting me cancel', 'not allow me to cancel', 'not possible to cancel',
    'no way to cancel', 'no option to cancel', 'can i not cancel', 'tried to cancel', 'trying to cancel'].map(blockedCancel),
  ...['bank', 'chargeback', 'charge back', 'dispute', 'disputing', 'disputed', 'card company',
    'unauthorized', 'unauthorised', 'fraud', 'fraudulent', 'report you', 'file a claim'].map(bank),
];

const ENTRIES_BY_WORD = new Map<string, { entry: Entry; words: string[] }[]>();
for (const entry of LEXICON) {
  const words = entry.phrase.split(' ');
  ENTRIES_BY_WORD.set(words[0]!, [...(ENTRIES_BY_WORD.get(words[0]!) ?? []), { entry, words }]);
}

/** How many words may say what a verb is about. */
const TOPIC_BACK = 5;
const TOPIC_AHEAD = 5;
const PARTIAL_WORDS = new Set(['half', 'partially', 'partial', 'incomplete']);
const PARTIAL_BIGRAMS: readonly [string, string][] = [['part', 'of'], ['some', 'of'], ['one', 'of'], ['most', 'of'], ['apart', 'from']];
/** What ends the reach of a topic, besides a clause break. Not for negation: "has not as yet arrived". */
const TOPIC_BREAKS = new Set(['as', 'so', 'and', 'or', 'nor']);
/** After these, the goods only say what something else is about ("the refund for my order"). */
const ABOUT = new Set(['for', 'of', 'on', 'from', 'about', 'with']);
const HELPERS = new Set([...FILLERS, 'is', 'was', 'were', 'are', 'has', 'have', 'had', 'been', 'be', 'did', 'does', 'do', 'will', 'would', 'not', 'never', 'just', 'now', 'already']);
/** Where a customer looks for their money. */
const ACCOUNTS = new Set(['card', 'account', 'bank', 'statement']);
/** Labels a question cannot assert. */
const NOT_IN_QUESTIONS = new Set<MessageLabel>(['denied-receipt', 'refund-not-received', 'refund-promised']);

const topicEnds = (word: string): boolean => CLAUSE_BREAKS.has(word) || TOPIC_BREAKS.has(word);

interface Topic {
  goods: boolean;
  refund: boolean;
  /** Where the words that name it end, for what stands after the verb. */
  end?: number;
}

/** A message being read: its words, and what each "it" can refer to. */
class Reading extends Sentences {
  /** For each token, the last place before it where a refund, or the goods, were named. */
  private readonly lastRefund: number[] = [];
  private readonly lastGoods: number[] = [];
  private readonly lastOther: number[] = [];
  constructor(tokens: readonly Token[], others: ReadonlySet<number>, own: ReadonlySet<number>) {
    const headings = new Set<number>();
    super(tokens, headings);
    let other = -1;
    let refund = -1;
    let goods = -1;
    for (let i = 0; i <= tokens.length; i++) {
      this.lastRefund.push(refund);
      this.lastGoods.push(goods);
      this.lastOther.push(other);
      if (this.word(i) === ':' && own.has(i - 1)) {
        let j = i - 1;
        while (j >= this.start[i]! && own.has(j)) j--;
        for (let n = 0; n < 4 && j >= this.start[i]! && !tokens[j + 1]?.newLine && /^(?:order|number|re|about)$/.test(this.word(j)); n++) j--;
        if (j < this.start[i]! || tokens[j + 1]?.newLine) headings.add(i);
      }
      if (others.has(i) || NOT_GOODS.has(this.word(i)) || this.word(i) === 'card' ||
          (isGoodsWord(this.word(i)) && (ANOTHER.has(this.word(i - 1)) || this.isPaperwork(i)))) other = i;
      else if (own.has(i)) goods = i;
      else if (i < tokens.length && this.isRefundNoun(i)) refund = i;
      else if (i < tokens.length && this.isGoodsNoun(i)) goods = i;
    }
  }

  /** "Refund me" and "please refund" ask for one. They do not name the thing that did not come. */
  isRefundNoun(i: number): boolean {
    return REFUND_WORDS.has(this.word(i)) && !/^(?:me|us)$/.test(this.word(i + 1)) && this.word(i - 1) !== 'please';
  }

  /** Goods named as the thing itself: not "the refund for my order", and not "my order refund". */
  isGoodsNoun(i: number): boolean {
    if (!isGoodsWord(this.word(i)) || REFUND_WORDS.has(this.word(i + 1))) return false;
    const lead = DETERMINERS.has(this.word(i - 1)) ? i - 2 : i - 1;
    return !ABOUT.has(this.word(lead)) || this.word(lead - 1) === 'none' || this.word(lead - 1) === 'sign';
  }

  /** Whether the goods named at `i` are only paperwork about them: "my order number", "the parcel tracking number". */
  isPaperwork(i: number): boolean {
    if (!isGoodsWord(this.word(i))) return false;
    const at = this.word(i + 1) === 'tracking' ? i + 2 : i + 1;
    if (NOT_GOODS.has(this.word(at))) return true;
    // Followed by the number itself, it names the goods ("my order number ORD-1234 never came").
    return PAPERWORK.has(this.word(at)) && ![1, 2, 3].some((n) => /\d/.test(this.word(at + n)));
  }

  /** What "it", or nothing at all, refers to: the last thing named. An earlier refund leaves it unclear, so both. */
  lastNamed(from: number): Topic {
    return { goods: true, refund: this.lastRefund[from]! > this.lastGoods[from]! };
  }

  /** A pronoun referring to paperwork or a different order cannot support a confirmation.
   * Denials remain visible even when their subject is ambiguous. */
  refersElsewhere(from: number, to: number, comes: boolean): boolean {
    if (this.lastOther[from]! <= Math.max(this.lastGoods[from]!, this.lastRefund[from]!)) return false;
    if (comes) return !this.subject(from);
    return this.tokens.slice(from, to).some((t) => PRONOUNS.has(t.word));
  }

  /** The words after a verb that could be its object, starting at `i`: in the same clause, before any "and" or "with". */
  private objectFrom(i: number): number[] {
    const out: number[] = [];
    for (let k = i; k < this.tokens.length && out.length < TOPIC_AHEAD; k++) {
      const word = this.word(k);
      if (topicEnds(word) || (PREPOSITIONS.has(word) && word !== 'like')) break;
      // A wrapped line goes on with what it was saying. Anything else on a new line is a new thought.
      if (this.tokens[k]!.newLine && !(k === i ? DETERMINERS.has(word) : DETERMINERS.has(this.word(k - 1)) || this.word(k - 1) === 'any' || (k > i && (REFUND_WORDS.has(word) || isGoodsWord(word))))) break;
      out.push(k);
    }
    return out;
  }

  /** What is named after a verb, with everything joined to it by "or": "a reply or my parcel". Null: something else. */
  object(to: number): Topic | 'other' | null {
    const found: Topic = { goods: false, refund: false, end: to };
    let other = false;
    let at = to;
    for (let first = true; ; first = false) {
      const words = this.objectFrom(at);
      const last = words[words.length - 1] ?? at - 1;
      const next = this.word(last + 1);
      // After a comma it belongs to the list only if the list goes on.
      if (!first && this.word(at - 1) === ',' && next !== ',' && next !== 'or' && next !== 'nor') break;
      const tracking = (i: number) => this.word(i) === 'tracking' && /^(?:number|numbers|id|code|details|)$/.test(this.word(i + 1));
      if (words.some((i) => NOT_GOODS.has(this.word(i)) || this.isPaperwork(i) || tracking(i))) other = true;
      else {
        for (const i of words) {
          if (this.isRefundNoun(i)) found.refund = true;
          // Right after the verb it is the object, whatever stands before it ("waiting for my order").
          else if (this.isGoodsNoun(i) || (isGoodsWord(this.word(i)) && i - at < 2 && !REFUND_WORDS.has(this.word(i + 1)))) found.goods = true;
          else continue;
          found.end = i + 1;
        }
      }
      if (words.length === 0 || (next !== 'or' && next !== 'nor' && next !== ',') || last - to > REACH) break;
      at = last + 2;
    }
    return found.goods || found.refund ? found : other ? 'other' : null;
  }

  /** The subject of a verb, read backwards from `from` to the last "it" or topic break. */
  subject(from: number): Topic | 'other' | null {
    const found: Topic = { goods: false, refund: false };
    let other = false;
    for (let i = from - 1, seen = 0; i >= 0 && seen < TOPIC_BACK && !topicEnds(this.word(i)) && !PRONOUNS.has(this.word(i)); i--) {
      if (!HELPERS.has(this.word(i))) seen += 1;
      if (this.isRefundNoun(i)) found.refund = true;
      else if (this.isGoodsNoun(i)) found.goods = true;
      else if (NOT_GOODS.has(this.word(i)) && !found.goods && !found.refund) other = true;
      if (other || this.tokens[i]!.newLine) break;
    }
    return found.goods || found.refund ? found : other ? 'other' : null;
  }

  /**
   * What the verb at `from`..`to` says did or did not come, or null when it is plainly something else ("I have not
   * received a reply"). `before` is where the words about it start, when a "not" stands far from the verb.
   */
  topic(from: number, to: number, entry: Entry, before: number): Topic | null {
    const last = this.word(to - 1);
    const only = (t: Topic): Topic => (entry.about ? { ...t, goods: t.goods && entry.about === 'goods', refund: t.refund && entry.about === 'refund' } : t);
    if (last === 'anything' && /^(?:like|about|else|wrong)$/.test(this.word(to))) return null;
    if (/^(?:have|had|get|got)$/.test(this.word(from)) && this.word(to) === 'any' && /^(?:more|longer)$/.test(this.word(to + 1))) return null;
    if (this.word(to) === 'anymore' && this.word(from) === 'have') return null;
    if (entry.comes) {
      if (last === 'my') return ACCOUNTS.has(this.word(to)) ? { goods: false, refund: true } : HOMES.has(this.word(to)) ? { goods: true, refund: false } : null;
      const subject = this.subject(before) ?? (before === from || ownSubject(this, before, true) !== -1 ? null : this.subject(from));
      if (subject === 'other') return null;
      if (subject) return only(subject);
      if (/^(?:i|we|he|she|you)$/.test(this.word(ownSubject(this, from, true))) && !/ (?:me|us)$/.test(entry.phrase) && !this.word(from - 1).startsWith('been')) return null;
      if (entry.named) return PRONOUNS.has(this.word(ownSubject(this, from, true))) || PRONOUNS.has(this.word(ownSubject(this, before, true))) ? this.lastNamed(from) : null;
      const object = this.object(to);
      return object && object !== 'other' ? object : this.lastNamed(from);
    }
    const within = [...this.tokens.slice(from, to).keys()].some((k) => isGoodsWord(this.word(from + k)));
    if (within) {
      if (this.isPaperwork(to - 1)) return this.joined(to);
      if (REFUND_WORDS.has(this.word(to))) return { goods: false, refund: true, end: to + 1 };
      return { goods: true, refund: this.joined(to)?.refund ?? false };
    }
    if (last === 'it' || last === 'anything' || last === 'nothing' || last === 'none') {
      // "Received nothing": of what, if anything, stands after it.
      const of = last === 'none' && this.word(to) === 'of' ? this.object(to + 1) : null;
      if (of) return of === 'other' ? null : of;
      const named = this.lastNamed(from);
      return { ...named, refund: named.refund || (this.joined(to)?.refund ?? false) };
    }
    // "Waiting three weeks for my order."
    const waits = last === 'waiting' ? ([0, 1, 2, 3, 4].map((n) => to + n).find((k) => /^(?:for|on|to)$/.test(this.word(k))) ?? to - 1) + 1 : to;
    const gets = /^(?:receive|get|see)$/.test(this.word(waits)) ? waits + 1 : waits;
    const object = this.object(/^(?:me|us)$/.test(this.word(gets)) ? gets + 1 : gets);
    if (object === 'other') return null;
    if (object) return only(object);
    const subject = this.subject(before) ?? (before === from || ownSubject(this, before, true) !== -1 ? null : this.subject(from));
    if (subject === 'other') return entry.named ? null : /\b(?:your?|email)\b/.test(this.word(before - 1)) ? null : { goods: true, refund: false };
    if (subject) return only(subject);
    if (!entry.named) return this.lastNamed(from);
    const refers = PRONOUNS.has(this.word(to)) || this.word(to) === 'any' || PRONOUNS.has(this.word(ownSubject(this, from, true)));
    const named = this.lastNamed(from);
    // "I asked for a refund and never got one."
    return refers ? only(named.refund ? { goods: false, refund: true } : named) : null;
  }

  /** What "or" and "nor" add: "the package or a refund": both are missing. */
  private joined(to: number): Topic | null {
    if (!/^(?:or|nor)$/.test(this.word(to))) return null;
    const object = this.object(to + 1);
    return object === 'other' ? null : object;
  }
}

const HOMES = new Set(['house', 'home', 'door', 'address', 'place', 'office', 'flat', 'doorstep', 'apartment']);

/** "You did not", "they have never": the merchant failed to. Not "do not", "should not" or "I have not". */
function merchantFailedTo(s: Reading, at: number, from: number): boolean {
  if (s.word(at) !== 'not') return s.word(at) !== 'no' || s.word(at + 1) === 'one' || s.word(at + 1) === 'refund';
  // "Why have you not": the subject may stand between.
  const back = [at - 1, at - 2, at - 3].find((i) => !/^(?:you|they|i|we|it|still|yet)$/.test(s.word(i))) ?? at - 1;
  const aux = s.word(back);
  const passive = /^(?:was|were|is|are|am)$/.test(aux) || s.tokens.slice(at, from).some((t) => t.word === 'been');
  if (passive) return true;
  if ([at - 1, at - 2, at - 3].some((i) => i > back - 3 && /^(?:i|we)$/.test(s.word(i)))) return false;
  return /^(?:did|have|has|had|will|would)$/.test(aux) || back < (s.start[at] ?? 0) || PUNCTUATION.has(aux) || /^(?:but|and|so|because|)$/.test(aux);
}

/** "I have not sent it": what the customer did or did not do says nothing about the merchant. */
const customerDoes = (s: Reading, from: number): boolean => /^(?:i|we)$/.test(s.word(ownSubject(s, from, false))) && !/^(?:been|was|were)$/.test(s.word(from - 1));

/** Where a partial-delivery qualifier starts ("half of my order arrived"), or null. */
function partialFrom(s: Reading, from: number): number | null {
  let found: number | null = null;
  for (let i = from - 1; i >= Math.max(0, from - TOPIC_BACK) && !CLAUSE_BREAKS.has(s.word(i)); i--) {
    const next = s.word(i + 1);
    if (PARTIAL_WORDS.has(s.word(i)) || PARTIAL_BIGRAMS.some(([a, b]) => a === s.word(i) && b === next)) found = i;
    // "Only the case arrived", but not "I only received it yesterday".
    else if (s.word(i) === 'only' && (DETERMINERS.has(next) || /^(?:one|two|three|\d+)$/.test(next))) found = i;
  }
  return found;
}

/** The same after the verb: "received half of my order", "got everything except the lamp". Returns where it ends. */
function partialTo(s: Reading, to: number): number | null {
  if (/^(?:everything|all)$/.test(s.word(to)) && /^(?:except|but|bar|apart)$/.test(s.word(to + 1))) return to + 2;
  const only = s.word(to) === 'only';
  const at = only ? to + 1 : to;
  const word = s.word(at);
  const part = PARTIAL_WORDS.has(word) || (/^(?:part|some|one|most)$/.test(word) && s.word(at + 1) === 'of' && DETERMINERS.has(s.word(at + 2)));
  if (!part && !(only && /^(?:one|two|three|the|\d+)$/.test(word))) return null;
  for (let i = at + 1; i <= at + 4; i++) {
    if (NOT_GOODS.has(s.word(i))) return null;
    if (isGoodsWord(s.word(i))) return i + 1;
  }
  return part ? at + 1 : null;
}

/** A statement that is known by its shape rather than by one phrase. */
interface Found {
  from: number;
  to: number;
  labels: MessageLabel[];
  /** Still asserted inside a question ("Where is my order?"). */
  inQuestion?: boolean;
}

const NO_MORE = new Set(['yet', 'here', 'still', 'so', 'today', 'and', 'or', 'nor', 'but', 'after', 'since', 'despite', 'whatsoever', 'anywhere', 'ever', 'at', 'until', 'either', 'has', 'again']);
const WANTED = new Set(['want', 'need', 'for', 'wanted', 'needed', 'request', 'requested']);

/** "No parcel", "still no refund", "got the slip but not my parcel": the thing itself with a "no" before it. */
function withoutIt(s: Reading, i: number): Found | null {
  const word = s.word(i);
  const without = word === 'without' && /^(?:still|am|are|left)$/.test(s.word(i - 1));
  if (word !== 'no' && word !== 'not' && word !== 'never' && !without) return null;
  let at = i + 1;
  if (word === 'no' && /^(?:sign|trace)$/.test(s.word(at)) && s.word(at + 1) === 'of') at += 2;
  else if (word === 'no' && /^(?:such|actual|single)$/.test(s.word(at))) at += 1;
  else if (word !== 'no') {
    if (!/^(?:my|the|our)$/.test(s.word(at))) return null;
    // Only where a receipt verb came before it in the sentence, which it takes over.
    const start = Math.max(s.start[i]!, i - REACH);
    if (!without && (!s.tokens.slice(start, i).some((t) => /^(?:received|got|had|have|arrived|came|delivered)$/.test(t.word)) || !CLAUSE_BREAKS.has(s.word(i - 1)))) return null;
  }
  if (DETERMINERS.has(s.word(at))) at += 1;
  if (WANTED.has(s.word(i - 1)) || /^(?:only|just)$/.test(s.word(i + 1))) return null;
  const refund = REFUND_WORDS.has(s.word(at));
  // After a "no", only what is on its way: "no items in my basket", "no coffee".
  const named = s.word(i + 2) === 'of' && s.word(at) === 'it';
  const goods = named || (word === 'no' ? /^(?:parcels?|packages?|order|item|delivery|shipment|goods)$/.test(s.word(at)) : isGoodsWord(s.word(at)));
  if (!refund && (!goods || s.isPaperwork(at))) return null;
  const end = refund && s.word(at + 1) === 'back' ? at + 2 : at + 1;
  const next = s.word(end);
  if (goods && word === 'no' && (next === 'when' || (next === 'was' && /^(?:left|made|delivered)$/.test(s.word(end + 1))))) {
    return { from: i, to: end, labels: ['denied-receipt'] };
  }
  if (next !== '' && !PUNCTUATION.has(next) && !NO_MORE.has(next) && !s.tokens[end]!.newLine && !(/^(?:on|in|from|for|to|with)$/.test(next) && /^(?:my|me|you|your|us)$/.test(s.word(end + 1)))) return null;
  // "No order has been placed", and a verb that says it better: "no parcel has arrived".
  if (next === 'has') return null;
  return { from: i, to: end, labels: [refund ? 'refund-not-received' : 'denied-receipt'] };
}

/** "Neither the parcel nor a reply", after "received". */
function neitherOf(s: Reading, i: number): Found | null {
  if (s.word(i) !== 'neither' || !/^(?:received|got|had|have|receive|get|seen)$/.test(s.word(i - 1))) return null;
  const object = s.object(i + 1);
  if (!object || object === 'other') return null;
  return { from: i - 1, to: object.end ?? i + 1, labels: [...(object.goods ? (['denied-receipt'] as const) : []), ...(object.refund ? (['refund-not-received'] as const) : [])] };
}

/** "Where is my order?", "Where are my shoes?", "Where on earth is the parcel?" */
function whereIsIt(s: Reading, i: number): Found | null {
  if (s.word(i) !== 'where') return null;
  let at = i + 1;
  while (/^(?:on|earth|in|the|hell|world|exactly|then|is|are|has|have|did)$/.test(s.word(at)) && at < i + 7) at += 1;
  if (!/^(?:is|are|has|have|did|the)$/.test(s.word(at - 1))) return null;
  // "Where is the item made?" is an ordinary question, so "the" counts only for what is on its way.
  const the = s.word(at - 1) === 'the' && s.word(at) !== 'my';
  if (!the && !/^(?:my|our)$/.test(s.word(at))) return null;
  for (let k = the ? at : at + 1; k < at + 4; k++) {
    if (NOT_GOODS.has(s.word(k))) return null;
    const refund = REFUND_WORDS.has(s.word(k));
    if (!refund && (!isGoodsWord(s.word(k)) || isGoodsWord(s.word(k + 1)) || REFUND_WORDS.has(s.word(k + 1)))) continue;
    if (s.isPaperwork(k) || (the && !refund && !/^(?:parcel|package|order|delivery|shipment)$/.test(s.word(k)))) return null;
    return { from: i, to: k + 1, labels: [refund ? 'refund-not-received' : 'denied-receipt'], inQuestion: true };
  }
  return null;
}

/** "My parcel is missing", "the refund got lost", "my refund is still pending", "it is nowhere to be found". */
function goneMissing(s: Reading, i: number): Found | null {
  const late = /^(?:pending|outstanding|overdue|delayed)$/.test(s.word(i));
  if (!late && !/^(?:missing|lost|stolen|nowhere|undelivered)$/.test(s.word(i))) return null;
  let at = i - 1;
  while (at > i - 5 && /^(?:is|are|was|were|has|have|been|got|gone|went|still|now|seems|to|be|completely|probably|apparently)$/.test(s.word(at))) at -= 1;
  if (at === i - 1) return null;
  const refund = REFUND_WORDS.has(s.word(at));
  // An order can be pending before it is sent.
  if (!refund && (late || !(s.isGoodsNoun(at) || (s.word(i) === 'nowhere' && s.word(at) === 'it') || (/^(?:got|was|gone)$/.test(s.word(i - 1)) && s.word(i) !== 'missing' && s.word(at) === 'it')))) return null;
  return plainlyNegated(s, at + 1, true) || s.tokens.slice(at, i).some((t) => t.word === 'not' || t.word === 'never') ? null : { from: at, to: i + 1, labels: [refund ? 'refund-not-received' : 'denied-receipt'] };
}

/** "It is not here", "the parcel is still not here". Not "I am not here". */
function notHere(s: Reading, i: number): Found | null {
  const at = s.skip(i + 1, FILLERS);
  if (s.word(i) !== 'not' || s.word(at) !== 'here' || /^(?:to|for|if|when)$/.test(s.word(at + 1))) return null;
  const subject = s.subject(i);
  if (subject === 'other' || (!subject && !/^(?:it|its|still)$/.test(s.word(ownSubject(s, i, true))))) return null;
  return { from: i, to: at + 1, labels: [subject?.refund ? 'refund-not-received' : 'denied-receipt'] };
}

/** "You did not refund", with nothing after it, or "did not refund my order". */
function didNotRefund(s: Reading, i: number): Found | null {
  if (s.word(i) !== 'refund' || /^(?:me|us)$/.test(s.word(i + 1))) return null;
  let at = i - 1;
  while (FILLERS.has(s.word(at)) && at > 0) at -= 1;
  const says = s.word(at) === 'not' && merchantFailedTo(s, at, i) && /^(?:did|have|has|had|will|would)$/.test(s.word(at - 1));
  return says || s.word(at) === 'never' ? { from: at, to: i + 1, labels: ['refund-not-received'] } : null;
}

/** "Supposed to arrive on Monday, but nothing so far." */
function nothingYet(s: Reading, i: number): Found | null {
  if (s.word(i) !== 'nothing') return null;
  const next = s.word(i + 1);
  let to = -1;
  if (next === 'yet') to = i + 2;
  else if ((next === 'so' && s.word(i + 2) === 'far') || (next === 'was' && s.word(i + 2) === 'there')) to = i + 3;
  else if (s.word(i - 1) === 'still' && (next === '' || PUNCTUATION.has(next))) to = i + 1;
  if (to === -1) return null;
  return { from: i, to, labels: ['denied-receipt', ...(s.lastNamed(i).refund ? (['refund-not-received'] as const) : [])] };
}

/** "You still owe me a refund", "When will I get my money back?" */
function stillOwed(s: Reading, i: number): Found | null {
  const owes = /^(?:owe|owes|owed)$/.test(s.word(i));
  const asks = s.word(i) === 'when' && /^(?:will|can|do|am|is|would)$/.test(s.word(i + 1));
  if ((!owes && !asks) || (owes && negates(s, i - 1, false))) return null;
  for (let k = i + 1; k < i + 9 && !CLAUSE_BREAKS.has(s.word(k)); k++) {
    if (asks && /^(?:request|ask|if|order)$/.test(s.word(k))) return null;
    if (s.isRefundNoun(k) && (owes || /^(?:my|the)$/.test(s.word(k - 1)))) return { from: i, to: k + 1, labels: ['refund-not-received'], inQuestion: true };
  }
  return null;
}

/** "The money is not on my card yet." */
function notOnCard(s: Reading, i: number): Found | null {
  if (!negates(s, i, false)) return null;
  const at = s.skip(i + 1, FILLERS) - (s.word(i + 1) === 'in' || s.word(i + 1) === 'at' ? 1 : 0);
  const on = [at, at + 1].find((k) => /^(?:on|in|at)$/.test(s.word(k)) && s.word(k + 1) === 'my');
  if (on === undefined || !ACCOUNTS.has(s.word(on + 2))) return null;
  const subject = s.subject(i);
  return (subject && subject !== 'other' ? subject.refund : s.lastNamed(i).refund) ? { from: i, to: on + 3, labels: ['refund-not-received'] } : null;
}

const PROMISED = new Set(['promised', 'guaranteed', 'assured', 'agreed', 'offered']);
/** These promise only with a "would" or a "will": "you said I would be refunded". */
const TOLD = new Set(['said', 'told', 'confirmed', 'assured', 'stated', 'wrote', 'informed', 'advised', 'says', 'say']);
/** "You said a refund would be issued." */
const wouldFollow = (s: Reading, k: number): boolean => [1, 2].some((n) => /^(?:would|will)$/.test(s.word(k + n)));
const WOULD = new Set(['would', 'will', 'going', 'can', 'could', 'should', 'shall', 'getting', 'expect']);
const REFUNDS = new Set([...REFUND_WORDS, 'refunded', 'reimbursed', 'reimburse', 'refunding']);

/** "You promised me a refund", "I was told you would refund me", "the refund you promised". */
function promisedRefund(s: Reading, i: number): Found | null {
  const promised = PROMISED.has(s.word(i));
  if (!promised && !TOLD.has(s.word(i))) return null;
  if (plainlyNegated(s, i)) return null;
  const subject = s.word(ownSubject(s, i, false));
  // "I told you I would get a refund from my bank" promises nothing.
  if (/^(?:i|we)$/.test(subject) && !/^(?:was|were|been|am|got)$/.test(s.word(i - 1))) return null;
  let would = false;
  let aside = /^(?:me|us)$/.test(s.word(i + 1)) ? i + 2 : i + 1;
  for (let k = i + 1; k < i + 14 && k < s.end[i]!; k++) {
    const word = s.word(k);
    // "Promised, as you may recall, a refund": only a pair of commas straight after it is passed over.
    if (word === ',' && k === aside) {
      const close = [...Array(9).keys()].map((n) => k + 1 + n).find((n) => s.word(n) === ',');
      if (close === undefined) break;
      k = close;
      aside = -1;
      continue;
    }
    if (PUNCTUATION.has(word) || /^(?:but|because|and|not|never|no|sent|paid|issued)$/.test(word)) break;
    would ||= WOULD.has(word);
    if (!REFUNDS.has(word) || (word === 'credit' && !promised && !WOULD.has(s.word(k - 1)))) continue;
    if (!promised && !would && !wouldFollow(s, k)) return null;
    return { from: i, to: s.word(k + 1) === 'back' || s.word(k + 1) === 'me' ? k + 2 : k + 1, labels: ['refund-promised'] };
  }
  if (!promised) return null;
  for (let k = i - 1; k >= Math.max(s.start[i]!, i - 6) && !PUNCTUATION.has(s.word(k)); k--) {
    if (s.isRefundNoun(k)) return { from: k, to: i + 1, labels: ['refund-promised'] };
  }
  return null;
}

/** Missing goods, as opposed to missing paperwork, login details or delivery instructions. */
function deliveryFailure(s: Reading, i: number): Found | null {
  const word = s.word(i);
  const denial = (to: number): Found => ({ from: i, to, labels: ['denied-receipt'] });
  if (word === 'lost' || word === 'find') {
    const at = i + 2;
    if (!/^(?:my|our|the)$/.test(s.word(i + 1)) || !isGoodsWord(s.word(at)) || s.isPaperwork(at)) return null;
    if (word === 'lost') {
      if (customerDoes(s, i) || plainlyNegated(s, i)) return null;
    } else if (s.word(i - 1) !== 'not' || !/^(?:can|could)$/.test(s.word(i - 2)) || /^(?:in|on)$/.test(s.word(at + 1))) return null;
    return denial(at + 1);
  }
  if (word === 'have' && /^(?:my|our|the)$/.test(s.word(i + 1)) && negatorOf(s, i, false) !== -1) {
    const at = i + (s.word(i + 2) === 'new' ? 3 : 2);
    if (isGoodsWord(s.word(at)) && !s.isPaperwork(at) && s.word(at) !== 'box' && !/^(?:any|anymore|back|with|here)$/.test(s.word(at + 1))) return denial(at + 1);
  }
  if (word === 'wrong' && HOMES.has(s.word(i + 1))) {
    const prep = i - (s.word(i - 1) === 'the' ? 2 : 1);
    if (!/^(?:at|to|outside)$/.test(s.word(prep)) || s.word(prep - 1) === 'not' || s.word(prep - 2) === 'not') return null;
    const start = Math.max(0, s.start[s.start[i]! - 1] ?? 0, i - REACH);
    if (s.tokens.slice(start, prep).some((t) => /^(?:delivered|left|sent|shipped|arrived|came|dropped)$/.test(t.word))) return denial(i + 2);
  }
  return null;
}

/** The container arrived but some or all of its contents did not. */
function missingContents(s: Reading, i: number): Found | null {
  const word = s.word(i);
  if (!/^(?:no|nothing|without|half|part|everything|all|missing|empty|inside)$/.test(word)) return null;
  const missing = (to: number): Found => ({ from: i, to, labels: ['complained', 'received-incomplete'] });
  const next = s.word(i + 1);
  // Keep each look within the current and previous sentence, even for a very long ticket.
  const container = (w: string) => /^(?:box|parcel|package|envelope|bag)$/.test(w);
  if (word === 'empty' || word === 'missing' || word === 'inside' || (word === 'no' && next === 'contents')) {
    const start = Math.max(0, s.start[s.start[i]! - 1] ?? 0, i - REACH);
    const delivery = s.tokens.slice(start, i).some((t) => /^(?:arrived|came|delivered|received|got)$/.test(t.word));
    if (word === 'empty') {
      const verb = i - (/^(?:completely|totally|entirely|absolutely)$/.test(s.word(i - 1)) ? 2 : 1);
      const subject = s.word(verb - 1);
      if (/^(?:is|was)$/.test(s.word(verb)) && (container(subject) || (delivery && /^(?:it|but|and|,)$/.test(subject)))) {
        return { ...missing(i + 1), from: verb - 1 };
      }
    } else if (word === 'inside' && s.word(i - 1) === 'not' && /^(?:is|was|are|were)$/.test(s.word(i - 2)) && isGoodsWord(s.word(i - 3))) {
      return { ...missing(i + 1), from: i - 3 };
    } else if (delivery && word === 'missing' && !plainlyNegated(s, i, true)) {
      const item = i + (DETERMINERS.has(next) ? 2 : 1);
      if (isGoodsWord(s.word(item)) && !s.isPaperwork(item)) return missing(item + 1);
    } else if (delivery && next === 'contents') return missing(i + 2);
    return null;
  }
  if (/^(?:half|part)$/.test(word) && /^(?:is|was)$/.test(next) && s.word(i + 2) === 'missing') return missing(i + 3);
  if (/^(?:all|everything)$/.test(word) && /^(?:except|but)$/.test(next)) {
    const item = i + (DETERMINERS.has(s.word(i + 2)) ? 3 : 2);
    if (isGoodsWord(s.word(item)) && /^(?:arrived|came|turned|was|has)$/.test(s.word(item + 1))) return missing(item + 1);
  }
  if (word === 'without' && DETERMINERS.has(next) && isGoodsWord(s.word(i + 2)) && !s.isPaperwork(i + 2)) {
    const start = Math.max(s.start[i]!, i - REACH);
    if (s.tokens.slice(start, i).some((t) => /^(?:arrived|came|delivered|received|got)$/.test(t.word))) return missing(i + 3);
  }
  const at = word === 'nothing' ? i + 1 : word === 'no' && isGoodsWord(next) ? i + 2 : -1;
  if (at !== -1 && s.word(at) === 'inside') return missing(at + 1);
  if (at !== -1 && s.word(at) === 'in') {
    if (s.word(at + 1) === 'it') return missing(at + 2);
    const box = at + (DETERMINERS.has(s.word(at + 1)) ? 2 : 1);
    if (container(s.word(box))) return missing(box + 1);
  }
  return null;
}

const SHAPES = [deliveryFailure, missingContents, withoutIt, neitherOf, whereIsIt, goneMissing, notHere, nothingYet, didNotRefund, stillOwed, notOnCard, promisedRefund];

/** Map ordered text spans to the words they cover in one pass. */
function coveredTokens(tokens: readonly Token[], spans: readonly { from: number; to: number }[]): ReadonlySet<number> {
  const found = new Set<number>();
  let next = 0;
  for (const [i, t] of tokens.entries()) {
    while (next < spans.length && spans[next]!.to <= t.start) next++;
    if (next < spans.length && spans[next]!.from < t.end) found.add(i);
  }
  return found;
}

/** Match the exact order for headings, and recognise other ids even when the letters are left out. */
function orderMentions(text: string, tokens: readonly Token[], orderId: string | null) {
  if (!orderId) return { own: new Set<number>(), others: new Set<number>() };
  const own = namesOrderAt(text, orderId);
  let next = 0;
  const ownDigits = orderId.replace(/\D/g, '');
  const ids = [...text.matchAll(/(?<![\p{L}\p{N}])(?:[a-z]{2,10}[-_]\d{2,}[\w-]*|#\s?\d{3,}|(?:order|parcel|package|number)\s+#?\d{4,})/giu)]
    .map((m) => ({ from: m.index, to: m.index + m[0].length, digits: m[0].replace(/\D/g, '') }))
    .filter((id) => {
      while (next < own.length && own[next]!.to <= id.from) next++;
      return id.digits !== ownDigits && (next === own.length || own[next]!.from >= id.to);
    });
  return { own: coveredTokens(tokens, own), others: coveredTokens(tokens, ids) };
}

/** Longer than anybody needs to read to see what was meant. A quote beyond this is cut back to the verb itself. */
const LONGEST_QUOTE = 160;

/**
 * Only a whole, unambiguous sentence about one different order can set aside a denial.
 * A bare "previous order" can be this one. It needs a separate confirmation naming this order.
 */
function denialAbout(s: Reading, at: number, others: ReadonlySet<number>): 'different' | 'relative' | 'uncertain' {
  const start = s.start[at]!;
  const end = s.end[at]!;
  if (end - start > 12) return 'uncertain';
  const words = s.tokens.slice(start, end).map((t) => t.word).join(' ');
  const object = words.match(/^(?:i|we) (?:did not|have not|never|have never) (?:receive|received|get|got) (.+)$/)?.[1];
  const subject = words.match(/^(.+) (?:never arrived|did not arrive|has not arrived|was not delivered)$/)?.[1];
  const order = object ?? subject ?? '';
  if (/^(?:my |our |the )?(?:other|previous|different) order$/.test(order)) return 'relative';
  if (/^(?:order )?ord \d+$/.test(order) && others.has(object ? end - 1 : start + (order.startsWith('order ') ? 1 : 0))) return 'different';
  return 'uncertain';
}

/** The labels of a customer's message. With the order the dispute is about, a confirmation that names another one is dropped. */
export function classifyMessage(text: string, orderId: string | null = null): LabelMatch[] {
  const tokens = tokenize(text);
  const { others, own } = orderMentions(text, tokens, orderId);
  const s = new Reading(tokens, others, own);
  /** With neither an entry nor a shape, the words mean something else and no shorter phrase in them counts. */
  const candidates: { from: number; to: number; entry?: Entry; found?: Found }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    for (const { entry, words } of ENTRIES_BY_WORD.get(tokens[i]!.word) ?? []) {
      if (!words.every((w, k) => s.word(i + k) === w)) continue;
      candidates.push({ from: i, to: i + words.length, ...(elsewhere(s, entry, i + words.length) ? {} : { entry }) });
    }
    for (const shape of SHAPES) {
      const found = shape(s, i);
      if (found) candidates.push({ from: found.from, to: found.to, found });
    }
  }

  // Longest phrase wins where matches overlap ("thanks for the refund" over a shorter match inside it).
  candidates.sort((a, b) => b.to - b.from - (a.to - a.from) || a.from - b.from);
  const taken: boolean[] = new Array(tokens.length).fill(false);
  const results: LabelMatch[] = [];
  const aboutThis = new Set([...own].map((i) => s.start[i]));
  let confirmedThis = false;
  const relative = new Set<LabelMatch>();
  /** The money that a denial is about: "I have not received my money back" does not also ask for it. */
  const denied: { from: number; to: number }[] = [];
  const add = (labels: readonly MessageLabel[], from: number, to: number, negated: boolean, inQuestion = false, core = { from, to }) => {
    const cut = tokens[to - 1]!.end - tokens[from]!.start > LONGEST_QUOTE;
    const start = tokens[cut ? core.from : from]!.start;
    const end = tokens[(cut ? core.to : to) - 1]!.end;
    for (const label of labels) {
      if (!inQuestion && NOT_IN_QUESTIONS.has(label) && onlyAsked(s, core.from, core.to)) continue;
      const match = { label, phrase: text.slice(start, end), start, end, negated };
      if (label === 'acknowledged-receipt' && aboutThis.has(s.start[core.from])) confirmedThis = true;
      if (label === 'denied-receipt' && orderId) {
        const about = denialAbout(s, core.from, others);
        if (about === 'different') continue;
        if (about === 'relative') relative.add(match);
      }
      results.push(match);
    }
  };

  for (const { from, to, entry, found } of candidates) {
    let free = true;
    for (let k = from; k < to; k++) free &&= !taken[k];
    if (!free) continue;
    const judged: Judged | null = !found && !entry ? { labels: [], from, to, negated: false } : found ? { labels: found.labels, from, to, negated: false, inQuestion: found.inQuestion ?? false } : judge(s, from, to, entry!, others);
    // A phrase that says nothing here does not stand in the way of a shorter one inside it.
    if (!judged) continue;
    for (let k = from; k < to; k++) taken[k] = true;
    if (judged.money) denied.push(judged.money);
    add(judged.labels, judged.from, judged.to, judged.negated, judged.inQuestion, { from, to });
  }

  const relevant = confirmedThis ? results.filter((m) => !relative.has(m)) : results;
  const says = new Set(relevant.map((m) => m.label));
  const overlapsDenied = (m: LabelMatch) => denied.some((d) => tokens[d.from]!.start < m.end && m.start < tokens[d.to - 1]!.end);
  return relevant
    .filter((m) => {
      // Whoever says that it did not come, or that the box was empty, is not confirming that it did.
      if (m.label === 'acknowledged-receipt') return !says.has('denied-receipt') && !says.has('received-incomplete');
      if (m.label === 'acknowledged-refund') return !says.has('refund-not-received');
      return m.label !== 'requested-refund' || !overlapsDenied(m);
    })
    .sort((a, b) => a.start - b.start);
}

/** Whether the next word gives the phrase another meaning. "It did not come with the post" is still about the parcel. */
function elsewhere(s: Reading, entry: Entry, to: number): boolean {
  if (!entry.notBefore?.includes(s.word(to))) return false;
  return s.word(to) !== 'with' || ![1, 2, 3].some((n) => /^(?:post|mail|courier|postman|driver|delivery)$/.test(s.word(to + n)));
}

interface Judged {
  labels: MessageLabel[];
  /** What to quote. */
  from: number;
  to: number;
  negated: boolean;
  inQuestion?: boolean;
  /** Where the refund that did not come is named. */
  money?: { from: number; to: number };
}

/** What one phrase means where it stands, or null when it means nothing here. */
function judge(s: Reading, from: number, to: number, entry: Entry, others: ReadonlySet<number>): Judged | null {
  if (entry.receiptVerb) return judgeReceipt(s, from, to, entry, others);
  const plain = (label: MessageLabel | null, negated = false): Judged | null => (label ? { labels: [label, ...(entry.incomplete ? (['received-incomplete'] as const) : [])], from, to, negated } : null);

  if (entry.negated === 'refund-not-received') {
    let at = negatorOf(s, from, false);
    // "It never arrived so refund me" is a new demand.
    if (entry.label === 'requested-refund' && s.tokens.slice(at, from).some((t) => /^(?:so|and|as|please)$/.test(t.word))) at = -1;
    const failed = at !== -1 && (entry.label === 'acknowledged-refund' || entry.phrase === 'get a refund' || merchantFailedTo(s, at, from));
    if (failed && !(entry.label === 'requested-refund' && onlyAsked(s, from, to))) return { ...plain('refund-not-received', true)!, from: quoteFrom(s, at, from) };
    if (entry.label === 'requested-refund') return plainlyNegated(s, from) ? null : plain(entry.label);
    if (at !== -1) return null;
    const answered = deniedAfter(s, to);
    if (answered !== -1) return { ...plain('refund-not-received', true)!, to: answered, inQuestion: true };
    return entry.label && plainlySays(s, from, to, true, others) ? plain(entry.label) : null;
  }
  // "It never worked so please refund me": nothing before "please" takes the request back.
  const negated = s.word(from) !== 'please' && plainlyNegated(s, from, entry.label === 'complained' || entry.negated === 'complained' || entry.label === 'denied-receipt');
  return plain(negated ? entry.negated : entry.label, negated);
}

/** A "not" near the verb goes without saying. One far from it is quoted too, or nobody would see why it counts. */
const quoteFrom = (s: Reading, at: number, from: number): number => (from - s.skip(at + 1, FILLERS) < 3 ? from : at);

function judgeReceipt(s: Reading, from: number, to: number, entry: Entry, others: ReadonlySet<number>): Judged | null {
  const denies = (before: number, quote: { from: number; to: number }, negated: boolean): Judged | null => {
    if (entry.merchantDoes && customerDoes(s, from)) return null;
    // "You have not received my return" is about what the merchant received.
    if (quote.to === to && /^receive/.test(entry.phrase) && s.word(ownSubject(s, from, false)) === 'you') return null;
    const objectStart = from + (/^(?:a|any|such)$/.test(s.word(from + 1)) ? 2 : 1);
    if (/^(?:problems?|complaints?|issues?|better|nicer|faster)$/.test(s.word(objectStart))) return null;
    if (/^(?:his|her|their)$/.test(s.word(from + 1)) && isGoodsWord(s.word(from + 2))) return null;
    if (/^(?:given|seen|saw|had|handed|got|get)$/.test(entry.phrase) && s.word(to) !== 'to') {
      // These verbs also take unrelated objects such as "any problems with my order".
      let object = to;
      if (/^(?:me|us)$/.test(s.word(object))) object++;
      if (DETERMINERS.has(s.word(object)) || s.word(object) === 'any') object++;
      if (/^(?:new|full)$/.test(s.word(object))) object++;
      if (!isGoodsWord(s.word(object)) && !REFUND_WORDS.has(s.word(object)) && !PRONOUNS.has(s.word(object)) &&
          !/^(?:anything|nothing|none)$/.test(s.word(object)) && !s.tokens.slice(to, to + TOPIC_AHEAD).some((t) => t.word === 'or' || t.word === 'nor')) return null;
    }
    const topic = s.topic(from, to, entry, before);
    if (!topic) return null;
    const labels: MessageLabel[] = [...(topic.goods ? (['denied-receipt'] as const) : []), ...(topic.refund ? (['refund-not-received'] as const) : [])];
    if (labels.length === 0) return null;
    const end = topic.end ?? to;
    return { labels, ...quote, negated, ...(topic.refund ? { money: { from, to: Math.max(to, s.word(end) === 'back' ? end + 1 : end) } } : {}) };
  };
  // "Received nothing", "yet to receive", "still waiting": they deny by themselves.
  if (entry.label === 'denied-receipt') return plainlyNegated(s, from) ? null : denies(from, { from, to }, false);

  const at = negatorOf(s, from, entry.comes ?? false);
  // Negating a specific misdelivery does not deny receipt.
  if (at === from - 1 && at >= 0 && s.word(at) === 'not' && /^(?:to|at)$/.test(s.word(to))) {
    const where = to + (s.word(to + 1) === 'the' ? 2 : 1);
    if (s.word(where) === 'wrong' && HOMES.has(s.word(where + 1))) return null;
  }
  if (at !== -1) return entry.merchantDoes && !merchantFailedTo(s, at, from) ? null : denies(at, { from: quoteFrom(s, at, from), to }, true);

  const partial = partialFrom(s, from) ?? -1;
  const partialEnd = /^(?:received|got|delivered|arrived|came)$/.test(entry.phrase) ? partialTo(s, to) : null;
  const past = !/^(?:have|get|see|seen|come|show|turn|reach|appear|had|given|saw|send|give|bring|ship|dispatch|process|issue|pay|credit|make|made|return|returned)\b/.test(entry.phrase) || entry.phrase === 'have it now';
  if (partialEnd !== null && !onlyAsked(s, from, to)) return { labels: ['complained', 'received-incomplete'], from, to: partialEnd, negated: false };
  if (past || (s.asks(from) && /^(?:get|come|show up|turn up)/.test(entry.phrase))) {
    const answered = deniedAfter(s, to);
    if (answered !== -1) {
      const said = denies(from, { from, to: answered }, true);
      return said && { ...said, inQuestion: true };
    }
  }
  if (entry.label !== 'acknowledged-receipt' || s.refersElsewhere(from, to, entry.comes ?? false)) return null;

  const topic = s.topic(from, to, entry, from);
  if (!topic) return null;
  const refund = topic.refund;
  if (entry.named && !refund) return null;
  if (!refund && partial !== -1) return { labels: ['complained', 'received-incomplete'], from: partial, to, negated: false };
  // "Got" says nothing without what was got, so that has to pass the test too.
  const said = entry.named ? (topic.end ?? to + 1) : to;
  return plainlySays(s, from, said, entry.comes ?? false, others) ? { labels: [refund ? 'acknowledged-refund' : 'acknowledged-receipt'], from, to, negated: false } : null;
}
