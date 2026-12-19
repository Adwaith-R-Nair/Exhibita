// The one test a confirmation has to pass. "Customer acknowledged receipt" is quoted to a bank as the customer's
// own words, so it is given only when the sentence plainly says so about this order. What may stand in such a
// sentence is listed; anything else drops the confirmation. Dropping one costs a supporting item, and a wrong one
// would put words in the customer's mouth.

import { AUXILIARIES, deniedAfter, DETERMINERS, isGoodsWord, negates, ownSubject, PAPERWORK, REACH, REFUND_WORDS, SLIPS, type Sentences } from './grammar';
import { PUNCTUATION } from './tokens';

const set = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/));

const GREETINGS = set('hi hello hey dear good morning afternoon evening day team all there thanks thank you many much so very again sir madam yes yep yeah yup ok okay great news update ps edit well perfect brilliant lovely wonderful for your the help reply quick just to let know fyi');
const WHEN = set('today yesterday tonight this morning afternoon evening night week month monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december am pm noon now');
/** Everything that may stand before the verb in the statement itself, besides the goods. */
const PLAIN = new Set([...WHEN, ...set('i we it my the our these both all whole entire complete and have has had was is am been just finally already also eventually actually happily thankfully luckily recently safely successfully yes yep yeah hi hello hey thanks thank so well ordered bought on at in order number new did')]);
/** "I can confirm that", "happy to say", "just to let you know": they only introduce it. */
const INTRODUCES = /^(?:(?:yes|so|well|hi|hello|hey) )*(?:(?:i|we) (?:can |do |hereby |just )*(?:confirm|want to confirm|wanted to (?:confirm|say|let you know)|am (?:happy|pleased|glad) to (?:say|report|confirm)|am writing to (?:say|confirm|let you know))|(?:happy|pleased|glad) to (?:say|report|confirm)|to let you know|just to (?:let you know|say|confirm)|letting you know)(?: that)? ?/;

/** "No problem at all received it on Tuesday." */
const NO_TROUBLE = /^no (?:problems?|issues?|worries|trouble|complaints?) (?:at all )?/;

/** Words that turn a statement into somebody's claim, a condition, a guess or a wish, or that give it to others. */
const CLAIMS = set(
  'say says said saying claim claims claimed claiming tell tells told state states stated show shows showing shown according allegedly supposedly apparently reportedly reckon reckons insist insists insisted write writes wrote written mark marked list listed report reported ' +
    'confirms confirmed notified informed advised heard hear read kidding joking joke tracking website app system status record records quote quoted subject words version story',
);
const DOUBTS = set(
  'if unless soon long far once until till when whenever whether suppose supposing supposed assume assuming assumed provided should would could might may must will shall ought cannot can think thinks thought believe believes guess hope hoped hoping wish wished expect expected expecting doubt wonder wondering suspect seem seems seemed ' +
    'maybe perhaps probably possibly presumably hopefully seemingly imagine pretend proof prove sure why how what who which where case before explain mean meant',
);
const DOUBTS_AFTER = set('if unless or minus mine proof prove think thinks thought guess hope suppose supposed assume presume presumably believe maybe perhaps probably possibly');
const OTHERS = set('you he she they his her their neighbour neighbours neighbor neighbors someone somebody stranger courier driver postman postwoman carrier depot warehouse wife husband son daughter brother sister mother father friend colleague tenant customer people person reception concierge');
const OTHERS_AFTER = set('neighbour neighbours neighbor neighbors someone somebody stranger sender');
export const ANOTHER = set('another other others different wrong previous second third last else next');

/** What may follow straight after "I received my order" or "it arrived". */
const FOLLOWS = new Set([...WHEN, ...set(
  'thanks thank thx cheers and but so safely fine ok okay well perfectly in on at with from by to as i it we my the last early late quick already finally just here great perfect good all brilliant lovely a about two three very too much many please no without ' +
    'damaged broken cracked smashed scratched bent crushed torn wet dirty used faulty defective leaking intact undamaged unharmed unopened empty open though however because',
)]);
const ALWAYS_DOUBTFUL = /^(?:allegedly|supposedly|apparently|reportedly|presumably|possibly|probably|hopefully|hardly|barely|partly|partially|only|seemingly|nearly|early)$/;

const HOME = set('door doorstep house home address place office work flat apartment desk');
const digits = (word: string): boolean => /^\d/.test(word);
/** After each of these, only an object that leaves the goods with this customer. */
const PLACES: Record<string, (s: Sentences, i: number) => boolean> = {
  at: (s, i) => ['home', 'work', 'last', 'noon', 'midnight', 'lunchtime', 'about', 'around'].includes(s.word(i)) || (['my', 'our', 'the'].includes(s.word(i)) && HOME.has(s.word(i + 1))) || (digits(s.word(i)) && !/^[a-z]/.test(s.word(i + 1).replace(/^(?:am|pm|oclock|o|today|yesterday|this|on|in|thanks|thank|and|but|and)$/, ''))),
  in: (s, i) => /^(?:good|perfect|great|excellent|bad|poor|terrible|awful|mint|fine|one|time|pieces|bits|working|record|a|january|february|march|april|may|june|july|august|september|october|november|december)$/.test(s.word(i)) || digits(s.word(i)) || (s.word(i) === 'the' && /^(?:morning|afternoon|evening|post|mail|end)$/.test(s.word(i + 1))),
  to: (s, i) => ['me', 'us'].includes(s.word(i)) || (['my', 'our', 'the'].includes(s.word(i)) && HOME.has(s.word(i + 1))),
  with: (s, i) => /^(?:thanks|no|a|the|many|damage|all|everything)$/.test(s.word(i)),
  from: (s, i) => /^(?:you|your|the)$/.test(s.word(i)),
  by: (s, i) => /^(?:post|mail|courier|noon|the)$/.test(s.word(i)),
  on: (s, i) => WHEN.has(s.word(i)) || digits(s.word(i)) || s.word(i) === 'time' || (['my', 'the'].includes(s.word(i)) && (HOME.has(s.word(i + 1)) || digits(s.word(i + 1)) || WHEN.has(s.word(i + 1)))),
  through: (s, i) => /^(?:the|my)$/.test(s.word(i)),
  as: (s, i) => /^(?:expected|promised|described|planned|agreed)$/.test(s.word(i)),
  for: (s, i) => /^(?:me|us)$/.test(s.word(i)),
  last: (s, i) => WHEN.has(s.word(i)),
  of: () => false, into: () => false, near: () => false, outside: () => false, inside: () => false, behind: () => false, next: () => false, via: () => false, under: () => false, against: () => false,
};

/** After "got it", these show that the customer only understood, and that the goods are still to come or lost. */
const STILL_TO_COME = set('wait waiting await awaiting will when until till lost delayed delay letting update explaining explanation clarifying clarification info information tomorrow soon ship ships shipping expect eta coming comes noted understood understand then');
const UNDERSTOOD = set('ok okay ah oh right alright understood sure');

/** Words from `from` to `to` (exclusive), only up to a point: a statement this long is not a plain one. */
const between = (s: Sentences, from: number, to: number): string[] => s.tokens.slice(from, to).map((t) => t.word);
const CONTRAST = set('but however although though');
const JOINS = set('and so because as while');

/**
 * Whether the phrase at `from`..`to` plainly says that the goods, or the refund, came to this customer for this
 * order. `otherIds` are tokens that name some other order.
 */
export function plainlySays(s: Sentences, from: number, to: number, comes: boolean, otherIds: ReadonlySet<number>): boolean {
  const start = s.start[from]!;
  const end = s.end[to - 1]!;
  if (s.asks(from) || s.tokens.slice(from, to).some((t) => t.quoted) || end - start > 4 * REACH) return false;
  for (let i = start; i < end; i++) if (otherIds.has(i)) return false;
  if (deniedAfter(s, to) !== -1 || deniedBefore(s, start)) return false;
  if (s.word(from) === 'got' && s.word(from + 1) === 'it' && onlyUnderstood(s, from, to)) return false;
  return statedBefore(s, start, from, comes) && leftStanding(s, to, end) && !takenBackNext(s, end);
}

/** "No. I received a card": what stands after a bare "no" is an answer to it. */
function deniedBefore(s: Sentences, start: number): boolean {
  if (start === 0) return false;
  const before = between(s, s.start[start - 1]!, start - 1);
  return before.length <= 4 && before.length > 0 && (before[before.length - 1] === 'no' || before[before.length - 1] === 'not' || before[before.length - 1] === 'never');
}

const onlyUnderstood = (s: Sentences, from: number, to: number): boolean => {
  for (let i = 1; i <= 2; i++) if (from - i >= 0 && UNDERSTOOD.has(s.word(from - i))) return true;
  return s.tokens.slice(Math.max(0, from - REACH), to + 4 * REACH).some((t, i, all) => STILL_TO_COME.has(t.word) || (t.word === 'let' && /^(?:me|us)$/.test(all[i + 1]?.word ?? '')));
};

/** The words before the verb: the statement itself may hold only plain words, and what stands before it no doubt. */
function statedBefore(s: Sentences, start: number, from: number, comes: boolean): boolean {
  const subject = ownSubject(s, from, comes);
  let clause = start;
  let open = start;
  for (let i = start; i < from; i++) {
    const word = s.word(i);
    // "I am not sure why it was late, but it arrived": what stands before the "but" is another matter.
    if (CONTRAST.has(word) && i === subject - 1) open = clause = i + 1;
    else if (PUNCTUATION.has(word) || (JOINS.has(word) && i + 1 <= from)) clause = i + 1;
  }
  let words = between(s, clause, from).filter((w) => !PUNCTUATION.has(w));
  if (words.length > 25) return false;
  const told = INTRODUCES.exec(`${words.join(' ')} `) ?? NO_TROUBLE.exec(`${words.join(' ')} `);
  if (told) words = `${words.join(' ')} `.slice(told[0].length).trim().split(' ').filter(Boolean);
  // "Has it arrived", without its question mark.
  if (AUXILIARIES.has(words[0] ?? '') && words.length > 1 && (DETERMINERS.has(words[1]!) || /^(?:i|we|it|they|you)$/.test(words[1]!) || isGoodsWord(words[1]!))) return false;
  if (!words.every((w, i) => isPlain(w, words[i + 1]) || (w === 'you' && words[i - 1] === 'thank'))) return false;

  const earlier = between(s, open, Math.max(open, clause - 1));
  const introduced = s.orderHeadings.has(clause - 1) || earlier.length === 0 || earlier.every((w) => GREETINGS.has(w) || PUNCTUATION.has(w) || /^(?:and|i)$/.test(w)) || /^(?:hi|hello|hey|dear|thanks|thank|good)$/.test(earlier[0]!);
  if (INTRODUCES.test(`${earlier.filter((w) => !PUNCTUATION.has(w)).join(' ')} `)) return true;
  for (let i = open; i < clause; i++) {
    const word = s.word(i);
    if (introduced && GREETINGS.has(word)) continue;
    if (CLAIMS.has(word) || DOUBTS.has(word) || negates(s, i)) return false;
    // "My neighbour was in, received it": without a subject of its own, the verb takes the one before.
    if (OTHERS.has(word) && subject === -1) return false;
  }
  if (s.word(clause - 1) === ':' && !introduced) return false;
  return introduced || subject !== -1 || /^(?:i|we)$/.test(earlier[0] ?? '') || earlier.every((w, i) => PUNCTUATION.has(w) || w === 'here' || isPlain(w, earlier[i + 1]));
}

/** "The last order" is another one; "last night" is not. "My new order" may be another, "my new jacket" is not. */
function isPlain(word: string, next: string | undefined): boolean {
  if (word === 'last') return WHEN.has(next ?? '');
  if (word === 'may') return digits(next ?? '');
  if (word === 'new') return next !== undefined && isGoodsWord(next) && !/^(?:order|orders|parcel|package|delivery|item)$/.test(next);
  return PLAIN.has(word) || isGoodsWord(word) || REFUND_WORDS.has(word) || digits(word) || /^(?:ord|last|full)$/.test(word) || /^[a-z]{2,10}$/.test(word) && digits(next ?? '');
}

/** The words after the verb, to the end of the sentence. */
function leftStanding(s: Sentences, to: number, end: number): boolean {
  const next = s.word(to);
  if (to < end && !PUNCTUATION.has(next) && !(s.tokens[to]!.newLine && s.tokens[to]!.capital)) {
    const follows = FOLLOWS.has(next) || digits(next) || (next.endsWith('ly') && !ALWAYS_DOUBTFUL.test(next)) || (/^[a-z]+$/.test(next) && digits(s.word(to + 1)) && !PAPERWORK.has(next));
    if (!(follows || (PAPERWORK.has(next) && digits(s.word(to + 1).replace(/^(?:ord|is)$/, '0')))) || ALWAYS_DOUBTFUL.test(next) && next !== 'early') return false;
    if (SLIPS.has(next) && !PAPERWORK.has(next)) return false;
  }
  let here = true;
  for (let i = to; i < end; i++) {
    const word = s.word(i);
    if (PUNCTUATION.has(word) || /^(?:and|but|so|thanks|thank|i|it|we|please|though|however|because)$/.test(word)) here = false;
    const place = here && Object.hasOwn(PLACES, word) ? PLACES[word] : undefined;
    if (place && !place(s, i + 1)) return false;
    if (here && OTHERS.has(word) && word !== 'you' && word !== 'courier') return false;
    if (word === 'not' && here) return false;
    if (CLAIMS.has(word) || DOUBTS_AFTER.has(word) || OTHERS_AFTER.has(word) || ALWAYS_DOUBTFUL.test(word) && word !== 'early' && word !== 'only') return false;
    if (ANOTHER.has(word) && /^(?:order|parcel|package|address|house|flat|person|people|customer|door|one|else)$/.test(s.word(i + 1))) return false;
    if (word === 'next' && s.word(i + 1) === 'door') return false;
  }
  return true;
}

/** The sentence after it: "That is what the tracking says", "Or so I am told", "According to the courier". */
function takenBackNext(s: Sentences, end: number): boolean {
  if (end + 1 >= s.tokens.length) return false;
  const next = between(s, end + 1, s.end[end + 1]!);
  return next.length <= 12 && (/^(?:according|apparently|allegedly|supposedly)$/.test(next[0] ?? '') || next.some((w) => CLAIMS.has(w) && /^(?:say|says|said|told|claim|claims|claimed)$/.test(w)));
}
