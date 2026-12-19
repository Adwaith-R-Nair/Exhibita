// The little grammar the classifier needs: what kinds of words there are, who does what, and whether something is
// said not to have happened. It reads tokens only and decides no label.

import { PUNCTUATION, SENTENCE_ENDS, type Token } from './tokens';

const set = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/));

export const GOODS = ['package', 'parcel', 'order', 'item', 'delivery', 'box'];
const GOODS_WORDS = set('package parcel order item delivery box packages parcels orders items deliveries boxes goods shipment product products purchase stuff things');
/** Everyday wares, so that "the jacket arrived" is understood. Anything not listed is simply not taken as confirmed. */
export const WARES = set(
  'jacket coat shirt tshirt dress trousers jeans jumper sweater hoodie skirt shoes shoe boots trainers sneakers socks hat scarf gloves belt bag backpack purse wallet watch ring necklace bracelet glasses ' +
    'phone laptop tablet computer monitor keyboard mouse printer camera headphones earphones speaker charger cable battery console game toy toys book books notebook lamp light chair table desk sofa bed mattress pillow blanket throw towel towels rug curtains mirror clock ' +
    'blender kettle toaster mixer grinder fridge oven microwave vacuum pan pans pot pots plate plates mug mugs cup cups glass bottle set kit tool tools drill bike helmet tent perfume cream makeup shampoo coffee tea wine food snacks flowers plant gift present',
);
export const REFUND_WORDS = set('refund refunds money credit reimbursement penny cent dime');
export const isGoodsWord = (word: string): boolean => GOODS_WORDS.has(word) || WARES.has(word);

/** Things a customer can "receive" that are not the goods. */
export const NOT_GOODS = set(
  'reply replies response responses email emails answer answers update updates call calls confirmation message messages return invoice receipt help support information info notification acknowledgement apology apologies explanation feedback letter login password link code voucher quote newsletter text sms manual chance proof reminder',
);
/** Straight after the goods, these make it paperwork: "my order number" is not the order, but "my order number 1234" is. */
export const PAPERWORK = set('number id details reference');
/** These too, but only against a confirmation: in "never received my package note says left at door" the denial must stand. */
export const SLIPS = new Set([...PAPERWORK, 'slip', 'notice', 'notification', 'note', 'card', 'date', 'estimate']);

export const PRONOUNS = set('it they them one this that');
const SUBJECT_PRONOUNS = set('i we you he she they it this everything all both someone somebody everyone who which');
export const DETERMINERS = set('my the this that your an a our their his her these those no every each');
export const AUXILIARIES = set('is are was were has have had do does did can could will would should');
const ALL_AUXILIARIES = new Set([...AUXILIARIES, ...set('am be been being may might must shall ought get got')]);
export const PREPOSITIONS = set('for of on from about with in at by to into as despite after before since until till without during contrary regarding concerning per via like than');
/** Words that only add emphasis or time. Straight after a negator they do not push it out of reach. */
export const FILLERS = set('in fact ever actually even still yet at all really');
const ADVERBS = new Set([...FILLERS, ...set('just now already finally eventually also then only today yesterday tonight never not so far honestly simply clearly definitely certainly most absolutely literally recently again once')]);
const TIMES = set('morning afternoon evening night week month year day days weeks months monday tuesday wednesday thursday friday saturday sunday noon time moment january february march april june july august september october november december');

export const CLAUSE_BREAKS = new Set(['but', 'however', 'although', 'though', 'because', 'since', ...PUNCTUATION]);
const CONTRAST = set('but however although though whereas');
/** Where another statement may start. It does only if it has a subject of its own. */
const JOINTS = new Set([...CLAUSE_BREAKS, ...set('and so while when after before until till why how what which where as once unless if whether')]);
const OPENS_DOUBT = set('if whether');

const NEGATORS = set('not no never without nothing none nor neither nobody zero');
/** As good as a "not" in front of "it arrived", and only there. */
const DENIES = set('deny denies denied denying doubt doubts doubtful dispute disputes disputed disputing false untrue lie lies lying impossible incorrect fail fails failed failing unable hardly unaware refuse refuses refused refusing declined');
/** "No problem" and the like say no to nothing that matters here. */
const HARMLESS_NO = set('problem problems issue issues worry worries trouble troubles complaint complaints rush hurry doubt longer wonder damage damages delay delays');
const HARMLESS_NOT = set('only just merely');
/** "I did not want, ask or expect": what follows is a wish, not what happened. */
const WISHES = set('want wanted wanting wish need needed ask asked asking expect expected expecting mind care like request requested have-to');
/** "I do not think it arrived" denies that it did, across a comma too. */
const THINKS = set('think believe say accept recall remember agree admit confirm');
const THINKS_OR_KNOWS = new Set([...THINKS, ...set('know sure certain aware tell see')]);

/** How far back or ahead a single look goes, so that a very long sentence costs no more than a long one. */
export const REACH = 60;

export class Sentences {
  /** For each token, where its sentence starts and where it ends (its full stop, or the length of the text). */
  readonly start: number[] = [];
  readonly end: number[] = [];
  constructor(readonly tokens: readonly Token[], readonly orderHeadings: ReadonlySet<number> = new Set()) {
    let start = 0;
    for (let i = 0; i < tokens.length; i++) {
      this.start.push(start);
      if (SENTENCE_ENDS.has(tokens[i]!.word)) start = i + 1;
    }
    let end = tokens.length;
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (SENTENCE_ENDS.has(tokens[i]!.word)) end = i;
      this.end[i] = end;
    }
  }
  word(i: number): string {
    return this.tokens[i]?.word ?? '';
  }
  /** Whether the sentence that token `i` is in ends with a question mark. */
  asks(i: number): boolean {
    return this.word(this.end[i] ?? this.tokens.length) === '?';
  }
  /** Skip words of these kinds, forwards. */
  skip(i: number, words: ReadonlySet<string>): number {
    while (i < this.tokens.length && words.has(this.word(i))) i += 1;
    return i;
  }
}

/** "No" as an answer, before a statement of its own: "No I cancelled in September", "No my order is missing". */
function answersNo(s: Sentences, i: number): boolean {
  if (s.word(i) !== 'no') return false;
  const next = s.word(i + 1);
  return next === '' || PUNCTUATION.has(next) || (SUBJECT_PRONOUNS.has(next) && next !== 'all') || DETERMINERS.has(next);
}

function harmless(s: Sentences, i: number): boolean {
  const word = s.word(i);
  const next = s.word(i + 1);
  if (answersNo(s, i)) return true;
  if (word === 'no' || word === 'without' || word === 'never') return HARMLESS_NO.has(next === 'any' || next === 'a' ? s.word(i + 2) : next);
  if (word !== 'not') return false;
  // "Could not be happier."
  return HARMLESS_NOT.has(next) || (next === 'be' && /^(?:happier|better|more)$/.test(s.word(i + 2))) || (next === 'a' && HARMLESS_NO.has(s.word(i + 2)));
}

/** A word that says no to what follows it. `denies` adds words that do so only to a claim ("I deny that it arrived"). */
export function negates(s: Sentences, i: number, denies = true): boolean {
  const word = s.word(i);
  return (NEGATORS.has(word) || (denies && DENIES.has(word))) && !harmless(s, i);
}

const isVerbless = (word: string): boolean => word === '' || PUNCTUATION.has(word) || PREPOSITIONS.has(word) || word === 'because' || word === 'and' || word === 'but';

/** Where the subject of the verb at `from` starts, when it has one of its own right before it. -1 when it has none. */
export function ownSubject(s: Sentences, from: number, comes: boolean): number {
  const start = s.start[from] ?? 0;
  let j = from - 1;
  let helped = false;
  while (j >= start && (ADVERBS.has(s.word(j)) || ALL_AUXILIARIES.has(s.word(j)))) {
    helped ||= ALL_AUXILIARIES.has(s.word(j));
    j -= 1;
  }
  if (j < start) return -1;
  const word = s.word(j);
  if (SUBJECT_PRONOUNS.has(word)) return word === 'it' && !comes && !helped ? -1 : j;
  if (PUNCTUATION.has(word) || JOINTS.has(word) || PREPOSITIONS.has(word) || NEGATORS.has(word) || TIMES.has(word) || word === 'that' || word === 'or') return -1;
  for (let k = j - 1; k >= Math.max(start, j - 4) && !JOINTS.has(s.word(k)) && !PREPOSITIONS.has(s.word(k)); k--) {
    // "Despite your message received it": the message is not what received it.
    if (DETERMINERS.has(s.word(k))) return PREPOSITIONS.has(s.word(k - 1)) && !JOINTS.has(s.word(k - 1)) ? -1 : k;
  }
  return isGoodsWord(word) || REFUND_WORDS.has(word) || /\d/.test(word) ? j : -1;
}

const startsStatement = (s: Sentences, i: number): boolean => {
  const at = s.skip(i, ADVERBS);
  const word = s.word(at);
  if (word === 'that') return false;
  return SUBJECT_PRONOUNS.has(word) || DETERMINERS.has(word) || isGoodsWord(word);
};

/** Nothing stands after it that it could belong to: "I have not, as of today, ...". */
const leftOpen = (s: Sentences, at: number): boolean => isVerbless(s.word(s.skip(s.skip(at + 1, FILLERS), AUXILIARIES)));

/** Whether the negator at `at` belongs to another statement than the verb at `from`, whose subject starts at `subject`. */
function apart(s: Sentences, at: number, from: number, subject: number): boolean {
  let thinks = false;
  let knows = false;
  let lastComma = -1;
  for (let i = subject - 1; i > at && lastComma === -1; i--) if (PUNCTUATION.has(s.word(i))) lastComma = i;
  for (let b = at + 1; b < from; b++) {
    const word = s.word(b);
    // "Not cheap but arrived quickly" is two statements even without a second subject.
    if (CONTRAST.has(word) && (subject > b || !leftOpen(s, at))) return true;
    if (subject > b && JOINTS.has(word) && (b === subject - 1 || (b >= lastComma && startsStatement(s, b + 1)))) {
      // "I do not see how you can say it arrived" doubts what is said, not how.
      const contested = /^(?:how|why|what|where|when)$/.test(word) && s.tokens.slice(b, subject).some((t) => /^(?:say|claim|think|state|believe|tell)$/.test(t.word));
      const doubted = contested || (PUNCTUATION.has(word) ? thinks : OPENS_DOUBT.has(word) && knows);
      if (!doubted) return true;
    }
    thinks ||= THINKS.has(word);
    knows ||= THINKS_OR_KNOWS.has(word);
  }
  return false;
}

/**
 * The word that says the verb at `from` did not happen, or -1. In doubt it does: only a negator that belongs to
 * another statement, or to a wish, is passed over. So nothing between the two can hide one, whatever it is.
 */
export function negatorOf(s: Sentences, from: number, comes: boolean): number {
  const start = s.start[from] ?? 0;
  const subject = ownSubject(s, from, comes);
  for (let i = from - 1; i >= Math.max(start, from - REACH); i--) {
    if (!negates(s, i) || apart(s, i, from, subject)) continue;
    const next = s.skip(s.skip(i + 1, FILLERS), new Set(['been', 'be']));
    if (WISHES.has(s.word(next)) && next < from) continue;
    // Anticipation, surprise at the speed, and instructions say nothing about actual delivery.
    if (s.word(next) === 'wait' && /^(?:can|could)$/.test(s.word(i - 1)) && /^(?:for|to)$/.test(s.word(next + 1))) continue;
    if (s.word(next) === 'think' && s.word(from + 1) === 'so' && /^(?:fast|soon|quickly|early)$/.test(s.word(from + 2))) continue;
    if (next === from && /^(?:deliver|send|ship)$/.test(s.word(from)) && s.word(i - 1) === 'do' &&
        (i - 1 === start || s.word(i - 2) === 'please' || PUNCTUATION.has(s.word(i - 2)))) continue;
    // "I will not be at home to receive it" is about a day to come.
    if (s.word(i - 1) === 'will' && s.word(i + 1) === 'be' && s.word(from - 1) === 'to') continue;
    return i;
  }
  // "I have not as of 9 a.m. Received it": a sentence cut in two by a full stop.
  if (subject === -1 && start > 1 && from - start <= 3) {
    for (let i = start - 2; i >= (s.start[start - 1] ?? 0) && i > start - REACH; i--) if (NEGATORS.has(s.word(i)) && !harmless(s, i) && leftOpen(s, i)) return i;
  }
  return -1;
}

/** Between a "not" and what it plainly takes back there are only words like these. */
const CARRIES_NOT = new Set([...FILLERS, ...set('i to be been being have had has want wanted wish wished like need needed ask asked asking think believe say said saying claim going planning plan trying intend intending looking my the a an any is was were are you for of way')]);
const CARRIES_TO_FAULTS = new Set([...CARRIES_NOT, 'it', 'they', 'arrived', 'come', 'came', 'very', 'too', 'so-called']);

/**
 * Whether a cancellation, a request or a complaint at `from` is plainly taken back ("I never asked for my money
 * back"). In doubt it is not: a "not" about anything else leaves it standing.
 */
export function plainlyNegated(s: Sentences, from: number, fault = false): boolean {
  const start = s.start[from] ?? 0;
  const carries = fault ? CARRIES_TO_FAULTS : CARRIES_NOT;
  for (let i = from - 1, unknown = 0; i >= Math.max(start, from - 10); i--) {
    if (NEGATORS.has(s.word(i)) && !answersNo(s, i) && !HARMLESS_NOT.has(s.word(i + 1))) return unknown === 0 || (s.word(i) === 'no' && unknown === 1 && s.word(i + 1) !== 'reply' && !NOT_GOODS.has(s.word(i + 1)));
    if (answersNo(s, i)) return false;
    if (carries.has(s.word(i))) continue;
    // "No items were damaged."
    unknown += 1;
    if (!fault || unknown > 1 || JOINTS.has(s.word(i))) return false;
  }
  return false;
}

const LEADS = set('but and however well sorry actually then honestly clearly yes again in fact , : ;');
const ENDS_CLAUSE = new Set([...PUNCTUATION, ...set('but and so because as since though although please thanks thank kind can could i we')]);
const STRESS = set('still really certainly most definitely simply actually clearly just absolutely ever even also totally completely plain quite total complete very obviously a an even');
const UNTRUE = set('false wrong untrue incorrect lie lies nonsense rubbish impossible inaccurate mistaken mistake error');
const TRUE = set('true correct right accurate so possible');
const BARE = set('no never not nothing none false wrong untrue incorrect rubbish nonsense lies liar impossible');
const DID = set('did has have had was is are were');
const TAIL = new Set([...FILLERS, ...set('here there ever so once today me anything nothing happen happened')]);

/**
 * A short denial at `at`, answering what was said just before it: "it did not", "that is not true", "the phone did
 * not", "no". Returns where it ends, or -1. "It did not fit" is not one: there the "not" has a verb of its own.
 */
function shortDenial(s: Sentences, at: number, asked: boolean): number {
  const ends = (i: number): boolean => i >= s.tokens.length || ENDS_CLAUSE.has(s.word(i)) || s.tokens[i]!.newLine;
  // An answer may run to thousands of "no," pairs. Keep the last definite answer and look
  // only a bounded distance for a more informative ending such as "I did not".
  let i = s.skip(at, LEADS);
  let answer = -1;
  while (s.word(i) === 'no' && i < at + REACH) {
    if (s.word(i + 1) === ',') {
      answer = i + 1;
      i = s.skip(i + 2, LEADS);
    } else {
      if (ends(i + 1)) break;
      if (asked && answersNo(s, i)) return i + 1;
      i = s.skip(i + 1, LEADS);
    }
  }
  if (i >= at + REACH) return answer;
  const longer = denialTail(s, i, ends);
  return longer === -1 ? answer : longer;
}

function denialTail(s: Sentences, i: number, ends: (i: number) => boolean): number {
  i = s.skip(i, STRESS);
  if (BARE.has(s.word(i)) && ends(i + 1) && s.word(i + 1) !== 'as') return i + 1;
  if (s.word(i) === 'i' && (/^(?:disagree|deny|dispute|doubt)$/.test(s.word(i + 1)) || (s.word(i + 1) === 'think' && s.word(i + 2) === 'not'))) return i + 2;
  if (s.word(i) === 'i' && s.word(i + 1) === 'do' && s.word(i + 2) === 'not' && /^(?:think|believe)$/.test(s.word(i + 3)) && /^(?:so|it|that|this|you)$/.test(s.word(i + 4)) && ends(i + 5)) return i + 5;
  if (s.word(i) === 'not' && /^(?:to|at|by)$/.test(s.word(i + 1))) {
    if (s.word(i + 2) === 'the' && s.word(i + 3) === 'wrong') return -1;
    return i + 2;
  }
  if (s.word(i) === 'i' && s.word(i + 1) === 'beg') return i + 2;

  const said = s.word(i);
  const notAt = (from: number): number => {
    // From after the subject, if any: "did not", "has still not", "never did", "is not true", "is a lie".
    let j = s.skip(from, STRESS);
    const helped = DID.has(s.word(j));
    if (helped) j = s.skip(j + 1, STRESS);
    if (UNTRUE.has(s.word(j)) && ends(j + 1)) return j + 1;
    if (s.word(j) === 'no' && s.word(j + 1) === 'such') return j + 2;
    if (s.word(j) !== 'not' && s.word(j) !== 'never') return -1;
    const never = s.word(j) === 'never';
    j += 1;
    if (never && !helped && DID.has(s.word(j))) j += 1;
    else if (!helped && from !== i && !/^(?:it|its|this|that|thats)$/.test(said)) return -1; // "that's not right" has lost its 's
    while (!ends(j) && (TAIL.has(s.word(j)) || STRESS.has(s.word(j)))) j += 1;
    if (s.word(j) === 'the' && s.word(j + 1) === 'case') j += 2;
    else if (TRUE.has(s.word(j))) j += 1;
    return ends(j) ? j : -1;
  };
  const bare = notAt(i);
  if (bare !== -1) return bare;
  if (said === 'nothing' && /^(?:here|there)$/.test(s.word(i + 1)) && ends(i + 2)) return i + 2;
  if (/^(?:it|its|i|we|he|she|ups|fedex|dhl|this|that|thats|which|they|everything|mine|none|nothing)$/.test(said)) return notAt(i + 1);
  // "There was nothing there."
  if (said === 'there' && DID.has(s.word(i + 1)) && s.word(i + 2) === 'nothing' && ends(s.skip(i + 3, TAIL))) return s.skip(i + 3, TAIL);
  if (DETERMINERS.has(said)) for (let n = 2; n <= 4; n++) if (DID.has(s.word(i + n)) || s.word(i + n) === 'never' || s.word(i + n) === 'still') return notAt(i + n);
  return -1;
}

/**
 * Where a denial ends that answers the claim ending at `to`: "You say it arrived, but that is not true", "Tracking
 * says it arrived. It did not", "Order arrived: no". -1 when nothing denies it.
 */
export function deniedAfter(s: Sentences, to: number): number {
  const first = s.end[to - 1]!;
  const asked = s.word(first) === '?';
  let last = s.end[Math.min(first + 1, s.tokens.length - 1)] ?? first;
  // "Really? It did not." A word or two in between change nothing.
  if (last - first <= 3 || s.word(last) === '?') last = s.end[Math.min(last + 1, s.tokens.length - 1)] ?? last;
  for (let i = to; i <= Math.min(last, to + REACH); i++) {
    const before = s.word(i - 1);
    if (i !== to && !PUNCTUATION.has(before) && before !== 'but' && before !== 'and' && before !== 'however' && !s.tokens[i]?.newLine) continue;
    const end = shortDenial(s, i, asked && i > first);
    if (end !== -1) return end;
  }
  // "It arrived today no." Not "or not" or "why not".
  const tail = s.word(first - 1);
  if (first - 1 >= to && (tail === 'no' || tail === 'never' || tail === 'not') && !/^(?:or|why|if|whether|and)$/.test(s.word(first - 2))) return first;
  return -1;
}

/**
 * Whether the statement at `from` is only being asked about ("Has it not arrived yet?", "Was I promised a refund?").
 * A question that follows it, asks why, or has another verb of its own takes it as given.
 */
export function onlyAsked(s: Sentences, from: number, to: number): boolean {
  let end = to;
  while (end < s.tokens.length && !CLAUSE_BREAKS.has(s.word(end))) end += 1;
  if (s.word(end) !== '?') return false;
  let start = from;
  while (start > 0 && !CLAUSE_BREAKS.has(s.word(start - 1))) start -= 1;
  if (!AUXILIARIES.has(s.word(start))) return false;
  let i = s.skip(start + 1, new Set(['not', ...FILLERS]));
  if (SUBJECT_PRONOUNS.has(s.word(i))) i += 1;
  else if (DETERMINERS.has(s.word(i))) {
    i += 2;
    for (let n = 0; n < 3 && i < from && !ADVERBS.has(s.word(i)); n++) i += 1;
  } else if (i < from && !isGoodsWord(s.word(i))) return false;
  while (i < from && (ADVERBS.has(s.word(i)) || isGoodsWord(s.word(i)) || s.word(i) === 'been')) i += 1;
  return i >= from;
}
