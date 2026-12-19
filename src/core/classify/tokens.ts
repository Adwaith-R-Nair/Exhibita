// A customer's message as words. What people type is put into one form here (apostrophes of every kind, missing
// letters, dashes, quotes), so that the rules about meaning never have to think of it. Offsets always point into
// the text as it was written, because a label quotes it.

export interface Token {
  word: string;
  start: number;
  end: number;
  /** First word on its line. A mail program wraps lines mid-sentence, so this ends a topic and not a clause. */
  newLine: boolean;
  /** Written with a capital, as the first word of something new is. */
  capital: boolean;
  /** Inside quotation marks, or in the mail that this one answers: somebody else's words. */
  quoted: boolean;
}

export const SENTENCE_ENDS = new Set(['.', '!', '?']);
export const PUNCTUATION = new Set(['.', ',', '!', '?', ';', ':']);

/** Contractions, read without their apostrophe. Cut short ("haven t"), the rest of the word follows on its own. */
const NOT_FORMS: Record<string, string> = {
  havent: 'have', havnt: 'have', haventt: 'have', haveent: 'have', haven: 'have', havn: 'have', hasnt: 'has', hasent: 'has', hasn: 'has', hadnt: 'had', hadn: 'had',
  didnt: 'did', dident: 'did', dint: 'did', didn: 'did', dont: 'do', doesnt: 'does', dosent: 'does', dosnt: 'does', doesn: 'does', wasnt: 'was', wasent: 'was', wasn: 'was', werent: 'were', weren: 'were',
  isnt: 'is', isn: 'is', arent: 'are', aren: 'are', aint: 'is', cant: 'can', cannot: 'can', wont: 'will', shant: 'shall', wouldnt: 'would', wouldn: 'would', couldnt: 'could', couldn: 'could',
  shouldnt: 'should', shouldn: 'should', mustnt: 'must', mightnt: 'might', neednt: 'need', nt: '',
};
/** Words of their own, so they count only when the "t" does follow. */
const NOT_FORMS_WITH_T: Record<string, string> = { don: 'do', won: 'will', can: 'can' };
const CLITICS: Record<string, string> = { m: 'am', re: 'are', ll: 'will', ve: 'have', d: 'would' };

/** Other ways to write a word. */
const SPELLINGS: Record<string, string> = {
  recd: 'received', rcvd: 'received', recvd: 'received', reccieved: 'received', receieved: 'received', receieve: 'receive', recieived: 'received', recievd: 'received', recivd: 'received', receiced: 'received', receiev: 'receive',
  arrieved: 'arrived', delieverd: 'delivered', delievred: 'delivered', dilivered: 'delivered', pkg: 'package', pckg: 'package', pckage: 'package', nto: 'not', nott: 'not', noot: 'not', nver: 'never', nevr: 'never',
  neva: 'never', nvr: 'never', canceled: 'cancelled', cancled: 'cancelled', canselled: 'cancelled', oder: 'order', ordr: 'order', odrer: 'order', parsel: 'parcel', pacel: 'parcel', refun: 'refund', refnd: 'refund', nope: 'no', nah: 'no',
};
/** The words a label hangs on. One slip of the finger in them (a letter lost, added, changed or swapped) is put right. */
const KEY_WORDS = ['received', 'receive', 'arrived', 'arrive', 'delivered', 'deliver', 'parcel', 'package', 'refunded', 'refund', 'cancelled', 'never', 'nothing', 'promised'];
/** Right as they are, though one letter away from a key word. */
const RIGHT = new Set(['receives', 'receiver', 'arrives', 'delivers', 'delivery', 'parcels', 'packages', 'packaged', 'refunds', 'refunder', 'promises', 'promise', 'promiser', 'newer', 'nerve', 'sever', 'noting', 'canceller', 'arrival', 'relieved', 'reprieve', 'believed', 'deceive', 'revive', 'revived', 'derived', 'fever', 'lever', 'ever', 'arrived', 'thrived']);

function oneSlipApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

function spelled(raw: string): string {
  // "neverrr": nobody means a third letter.
  const word = raw.replace(/([a-z])\1{2,}/g, '$1');
  const known = SPELLINGS[word];
  if (known) return known;
  if (word.length < 5 || word.length > 10 || RIGHT.has(word)) return word;
  return KEY_WORDS.find((k) => k === word) ?? KEY_WORDS.find((k) => k[0] === word[0] && oneSlipApart(k, word)) ?? word;
}

const APOSTROPHES = /[\u2018\u2019\u201B\u0060\u00B4\u02B9\u02BB\u02BC\u2032\uFF07]/g;
/** The key beside the apostrophe: haven;t, haven"t, haven.t. */
const NEAR_APOSTROPHE = /\b(haven|hasn|hadn|didn|don|doesn|wasn|weren|isn|aren|wouldn|couldn|shouldn|won|can)[;:"\u201C\u201D.,/\]]t\b/gi;

const WORD = "[a-z0-9]+(?:(?:'{1,2}|&#0?39;|&apos;|&[rl]squo;|&#x27;|&#8217;)[a-z]+)*";
/** Full stops that do not end a sentence are part of the word before them, or are left out (3.5). */
const PARTS = new RegExp(`[ap]\\.m\\b\\.?|\\b(?:e\\.g|i\\.e|etc|approx|mrs?|ms|dr|vs)\\.|(?<=\\d)[.,:](?=\\d)|${WORD}|\\.{2,}|\\u2026|--+|[\\u2013\\u2014()\\[\\]=]|(?<=\\s)-(?=\\s)|''|["\\u201C\\u201D\\u201E\\u00AB\\u00BB]|'|[.,!?;:]`, 'gi');

/** Where the mail being answered starts, when it is pasted in without marks of its own. */
const REPLY_HEAD = /^\s*(?:on\b.{4,200}\bwrote:|-{2,}\s*(?:original|forwarded)\s+message\b.*|from:\s.*|_{10,})\s*$/i;
const QUOTED_LINE = /^\s*(?:>|&gt;)/i;

/** The stretches of the text that stand in lines quoted from another message. */
export function quotedLines(text: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let at = 0;
  const lines = text.split('\n').map((line) => ({ line, from: at, to: (at += line.length + 1) }));
  for (const [i, { line, from, to }] of lines.entries()) {
    const before = lines[i - 1];
    // A quoted line that a mail program wrapped goes on without its mark.
    const wrapped = before !== undefined && out[out.length - 1]?.to === from && line.trim() !== '' && !/[.!?]\s*$/.test(before.line.slice(-20));
    if (QUOTED_LINE.test(line) || wrapped) {
      out.push({ from, to });
    } else if (line.length < 300 && (REPLY_HEAD.test(line) || (/^\s*on\b/i.test(line) && REPLY_HEAD.test(`${line} ${(lines[i + 1]?.line ?? '').slice(0, 300)}`)))) {
      // With marks of their own below, the lines speak for themselves, and an answer may follow them.
      if (!lines.slice(i + 1, i + 4).some((l) => QUOTED_LINE.test(l.line))) return [...out, { from, to: text.length }];
      out.push({ from, to });
    }
  }
  return out;
}

/** Split into lower-case words and punctuation, with contractions written out ("haven't", "havent" → have, not). */
export function tokenize(text: string): Token[] {
  const normalised = text.replace(APOSTROPHES, "'").replace(NEAR_APOSTROPHE, "$1't"); // same length, so offsets still line up
  const lines = quotedLines(text);
  const out: Token[] = [];
  let last = 0;
  let line = 0;
  let inLine = false;
  let closing: string | null = null;
  for (const m of normalised.matchAll(PARTS)) {
    const raw = m[0].toLowerCase();
    const start = m.index;
    const end = start + raw.length;
    const gap = normalised.slice(last, start);
    let newLine = gap.includes('\n');
    last = end;
    while (line < lines.length && lines[line]!.to <= start) line += 1;
    const wasInLine: boolean = inLine;
    inLine = line < lines.length && lines[line]!.from <= start;
    const push = (word: string) => {
      out.push({ word, start, end, newLine, capital: /^(?:I\b|[A-Z](?![A-Z]))/.test(text.slice(start, start + 2)), quoted: inLine || closing !== null });
      newLine = false;
    };
    // An empty line, or the edge of a quoted mail, ends a sentence whether or not it has a full stop.
    if (out.length > 0 && !PUNCTUATION.has(out[out.length - 1]!.word) && (wasInLine !== inLine || /\n[^\S\n]*\n/.test(gap))) out.push({ word: '.', start, end: start, newLine: false, capital: false, quoted: false });

    if (/^["\u201c\u201d\u201e\u00ab\u00bb]$|^''$/.test(raw)) {
      closing = closing === null ? (raw === '\u201d' ? null : raw) : null;
    } else if (raw === "'") {
      // As a quotation mark it stands before a word and, at the end, after one.
      const opens = /^$|[\s:,(]/.test(normalised[start - 1] ?? '') && /[a-z0-9]/i.test(normalised[end] ?? '') && !/^(?:ve|re|m|ll|d|s|t)\b/i.test(normalised.slice(end, end + 3));
      if (closing === "'") closing = null;
      else if (closing === null && opens && /[a-z0-9.,!?]'(?![a-z0-9])/i.test(normalised.slice(end, end + 300))) closing = "'";
    } else if (/^[.,:]$/.test(raw) && /\d/.test(normalised[start - 1] ?? '') && /\d/.test(normalised[end] ?? '')) {
      continue;
    } else if (PUNCTUATION.has(raw)) {
      push(raw);
    } else if (!/[a-z0-9]/.test(raw)) {
      // Dashes, brackets and dots set something apart, as commas do.
      push(',');
    } else if (raw.endsWith('.') || /^[ap]\.m$/.test(raw)) {
      push(raw.replace(/\./g, ''));
      if (/^\s+[A-Z]/.test(normalised.slice(end, end + 3))) out.push({ word: '.', start: end, end, newLine: false, capital: false, quoted: false });
    } else {
      readWord(raw.replace(/&[#a-z0-9]+;|''/g, "'"), start, out, push);
    }
  }
  return out;
}

function readWord(raw: string, start: number, out: readonly Token[], push: (word: string) => void): void {
  const previous = out[out.length - 1];
  const bare = raw.replace(/'/g, '').replace(/([a-z])\1{2,}/g, '$1');
  // The "t" of "haven t": the word before it is already read as "have not", except where that was not certain.
  if (bare === 't' && previous && start - previous.end <= 2) {
    const whole = NOT_FORMS_WITH_T[previous.word];
    if (whole) {
      previous.word = whole;
      push('not');
      return;
    }
    if (previous.word === 'not') return;
  }
  const negated = NOT_FORMS[bare];
  if (negated !== undefined) {
    if (negated) push(negated);
    push('not');
  } else if (/^where'?s$/.test(raw)) {
    // Only here is 's surely "is": on most words it marks an owner.
    push('where');
    push('is');
  } else if (raw === 'noone') {
    push('no');
    push('one');
  } else {
    const clitic = /^(.+)'(m|re|ll|ve|d)$/.exec(raw);
    if (raw === "rec'd") push('received');
    else if (clitic) {
      push(spelled(clitic[1]!));
      push(CLITICS[clitic[2]!]!);
    } else if (/^(?:ve|ll)$/.test(raw) && normalisedBefore(previous, start)) push(CLITICS[raw]!);
    else push(spelled(raw.replace(/'s$/, '').replace(/'/g, '')));
  }
}

/** "I 've": the rest of a contraction, set apart by a space. */
const normalisedBefore = (previous: Token | undefined, start: number): boolean => !!previous && start - previous.end <= 3;
