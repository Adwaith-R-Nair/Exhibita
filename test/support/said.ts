// Customer messages whose meaning is known because of how they are put together. Nothing here is taken from the
// classifier's word lists: it is written from how people write, so that the two can disagree.

import type { MessageLabel } from '../../src/core/classify/lexicon';

export interface Said {
  text: string;
  /** At least one of these must be found. */
  needs: readonly MessageLabel[];
  /** None of these may be found. */
  never: readonly MessageLabel[];
}

export const CONFIRMS: readonly MessageLabel[] = ['acknowledged-receipt', 'acknowledged-refund'];
export const AGAINST: readonly MessageLabel[] = [
  'denied-receipt', 'received-incomplete', 'refund-not-received', 'refund-promised', 'cancelled', 'tried-to-cancel', 'requested-refund', 'complained',
];

/** A small seeded generator (mulberry32), so a failure can be made again. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Make = (pick: <T>(from: readonly T[]) => T, chance: (p: number) => boolean) => string;

const GOODS = ['my order', 'my parcel', 'my package', 'the order', 'the parcel', 'the package', 'my item', 'the item', 'it', 'my delivery', 'my shoes', 'the blender', 'my new jacket', 'the goods'] as const;
const THINGS = ['My order', 'My parcel', 'The package', 'The parcel', 'The order', 'It', 'My delivery', 'The item', 'My jacket', 'The lamp I ordered', 'My order ORD-10001', 'The parcel'] as const;

/** Said in the middle of a sentence without changing what it means. */
const ASIDES = [
  '', '', '', ' still', ' yet', ' so far', ' to this day', ', as of today,', ', to this day,', ' as of this morning', ' - despite three emails -', ' \u2013 and I have checked \u2013', ' \u2014 as you know \u2014',
  ' (as of tonight)', ', to my knowledge,', ' in all this time', ' even after three weeks', ', I am sorry to say,', ' actually', ' honestly', ', despite your promises,', ' at any point', ', contrary to your email,',
  ' until now', ' since Monday', ' as of 9 a.m.', '... ', ' in fact ever', ' at all', ', believe me,', ' because of the strike', ' despite your message', ', my friend,',
] as const;

const HAVE_NOT = ['have not', "haven't", 'havent', 'have never', 'have still not', 'have NOT', "still haven't", 'haven t', "'ve not", 'have n\u2019t', 'haven;t'] as const;
const HAS_NOT = ['has not', "hasn't", 'hasnt', 'has never', 'has still not', "still hasn't", 'hasn t', 'has NOT'] as const;
const DID_NOT = ['did not', "didn't", 'didnt', 'never did', 'did never', 'didn t'] as const;

const notReceived: readonly Make[] = [
  (p) => `I ${p(HAVE_NOT)}${p(ASIDES)} ${p(['received', 'got', 'had', 'gotten', 'been given', 'seen'])} ${p(GOODS)}`,
  (p) => `We ${p(HAVE_NOT)}${p(ASIDES)} received ${p(GOODS)}`,
  (p) => `I ${p(DID_NOT)}${p(ASIDES)} ${p(['receive', 'get'])} ${p(GOODS)}`,
  (p) => `I never${p(ASIDES)} ${p(['received', 'got', 'had'])} ${p(GOODS)}`,
  (p) => `I never, ${p(['ever', 'not once', 'never'])}, ${p(['received', 'got'])} ${p(GOODS)}`,
  (p) => `${p(THINGS)} ${p(HAS_NOT)}${p(ASIDES)} ${p(['arrived', 'come', 'turned up', 'shown up', 'been delivered', 'reached me', 'got here', 'appeared', 'been received'])}`,
  (p) => `${p(THINGS)} ${p(DID_NOT)}${p(ASIDES)} ${p(['arrive', 'come', 'turn up', 'show up', 'get here', 'reach me'])}`,
  (p) => `${p(THINGS)} never${p(ASIDES)} ${p(['arrived', 'came', 'turned up', 'showed up', 'got here', 'reached me'])}`,
  (p) => `${p(THINGS)} ${p(['was never', "wasn't", 'was not', 'has not been'])} ${p(['delivered', 'received', 'handed to me', 'delivered to me', 'delivered to my house'])}`,
  (p) => `${p(['None of my order', 'None of it', 'None of the items', 'Nothing', 'Nothing at all', 'No parcel', 'No package', 'No order', 'Not a single item', 'Not one item', 'Neither parcel'])} ${p(['arrived', 'has arrived', 'came', 'was delivered', 'has come', 'ever arrived', 'has been delivered', 'turned up'])}`,
  (p) => `${p(['Nobody', 'No one', 'No-one', 'Noone'])} ${p(['has delivered', 'delivered', 'ever delivered', 'has brought me', 'gave me'])} ${p(['my order', 'my parcel', 'the package', 'the parcel'])}`,
  (p) => `I ${p(['received', 'have received', 'got', 'have had', 'had', "'ve received", 'have'])} ${p(['no parcel', 'no package', 'no order', 'no such parcel', 'no delivery', 'no item', 'nothing', 'none of it', 'none of my order', 'nothing at all', 'no goods'])}`,
  (p) => `I ${p(['received', 'have received', 'got'])} neither ${p(['my order nor a reply', 'the parcel nor an email', 'a reply nor my parcel'])}`,
  (p) => `${p(['Still no parcel', 'No parcel yet', 'There is no parcel', 'No sign of my parcel', 'Still no sign of my order', 'No order yet', 'Still no package', 'No sign of the delivery'])}`,
  (p) => `I ${p(['got', 'received'])} ${p(['an email', 'the delivery slip', 'a card', 'the invoice', 'a notification', 'the tracking number'])} but ${p(['not my parcel', 'no parcel', 'not the parcel', 'never my order', 'no order'])}`,
  (p) => `I ${p(['have yet to', 'am yet to', 'am still to'])} ${p(['receive', 'get', 'see'])} ${p(GOODS)}`,
  (p) => `I ${p(["don't think", 'do not believe', 'cannot say that', "can't confirm that", 'do not accept that', 'am not aware that', 'do not agree that', "don't see how you can say", 'deny that', 'dispute that', "don't recall that"])} ${p(['I received my order', 'my parcel arrived', 'it arrived', 'I got my parcel', 'I received it'])}`,
  (p) => `It is ${p(['not true that', 'false that', 'not the case that', 'not correct to say that', 'a lie that', 'untrue that', 'simply not true, as you claim, that'])} ${p(['I received my order', 'my parcel arrived', 'it arrived', 'I got my parcel', 'the parcel was delivered'])}`,
  (p) => `${p(['My order', 'The parcel', 'The courier', 'You', 'It'])} failed to ${p(['arrive', 'turn up', 'deliver my parcel', 'deliver it', 'deliver'])}`,
  (p) => `I ${p(["don't have", 'do not have', 'never had', "haven't got", 'still do not have', 'have not got'])} ${p(['my order', 'my parcel', 'the package', 'it'])}`,
  (p) => `I have not received ${p(['it despite your message', 'it after your call', 'anything despite your email', 'confirmation or my order', 'any email or the parcel', 'a reply or my parcel', 'my order or an answer', 'an update, a call or my parcel'])}`,
  (p) => `${p(['You', 'You guys', 'Your company', 'The courier', 'They'])} ${p(['never delivered', 'did not deliver', 'have not delivered', "didn't deliver", 'never brought', 'never sent', 'have not sent', 'still have not shipped'])} ${p(['my order', 'my parcel', 'the package'])}`,
  (p) => `${p(['Where is my order', "Where's my parcel", 'Wheres my package', 'Where is my delivery', 'Where is my stuff', 'Where are my shoes', 'Where on earth is my parcel'])}?`,
  (p) => `${p(['My parcel is missing', 'My order went missing', 'The package got lost in the post', 'My parcel is lost', 'I am still waiting for my order', 'Still waiting for the parcel', 'I am still waiting for it to arrive', 'The parcel has gone missing'])}`,
  (p) => `No${p(['', ',', '.', ' -'])} ${p(['I got nothing', 'my order is missing', 'I never got it', 'it never arrived', 'I did not receive it', 'I have not received my parcel', 'it did not arrive'])}`,
  (p) => `${p(['Can you help as', 'Please check since', 'Could you look into this,', 'Do you know why', 'Can you tell me why', 'I am writing because', 'Just to say'])} ${p(['my parcel has not arrived', 'I have not received my order', 'it never came', 'my order never turned up'])}`,
  (p) => `${p(['My order', 'My parcel', 'It', 'The package'])} ${p(['never made it to me', "hasn't even left the warehouse", 'is nowhere to be found', 'has not been dispatched', 'is still not here', 'is not here yet', 'was stolen before I got home and I never saw it', 'did not come in the post', "didn't come with the post"])}`,
  (p) => `${p(['Not once has my parcel arrived', 'At no point did I receive my order', 'Under no circumstances was it delivered to me', 'Neither I nor my wife received the order', 'No trace of my order', 'There has been no delivery', 'Zero parcels arrived', 'I have been waiting three weeks for my order', 'It was due on Monday but nothing so far', "I'm still without my order", 'I do not have any parcel', 'I received everything except my order', 'Only one of the two items arrived'])}`,
  (p) => `${p(['my order havent arrived', 'I not receive my order', 'I didnt received my order', "My order didn't arrived", 'it not arrived', 'parcel not here', 'Not received', 'Never turned up', 'Item not received', 'Parcel not delivered', 'does not arrived', 'order not recieved'])}`,
  (p) => `I was ${p(['at home all day', 'not at work', 'in all day'])} and ${p(['nothing came', 'nothing arrived', 'nobody delivered my parcel', 'no parcel arrived', 'the parcel never came'])}`,
];

/** Somebody else says it came, and the customer answers that it did not. */
const CLAIMS = [
  'Tracking says it arrived', 'You say my parcel arrived on Tuesday', 'You claim that I received my order', 'The courier says it was delivered', 'Your email said my order arrived', 'The website shows it was delivered',
  'You told me my parcel had arrived', 'According to you I received it', 'Apparently it arrived', 'It says it has been delivered', 'I was told that it arrived yesterday', 'Your message said the parcel came today', 'The app says it arrived at 9.30',
  'Supposedly I received it on Monday', 'The driver insists I got my parcel',
];
const ANSWERS = [
  'It did not', "It didn't", 'it hasnt', 'That is not true', 'that is false', "That's wrong", 'This is not true', 'I did not', "I didn't", 'it has not', 'No it did not', 'No', 'not true', 'It never did', 'That is simply untrue',
  'It most certainly did not', 'that isn\u2019t correct', 'I have not', 'I never did', 'It is not here', "It isn't", 'That is a lie', 'No, it did not', 'Wrong', 'Not yet', 'this is incorrect', 'It really did not', "that's not right", 'nope', 'Well it did not', 'It did no such thing',
];
const denialsAfter: readonly Make[] = [
  (p) => `${p(CLAIMS)}${p(['. ', ', but ', ' but ', '; ', ' - ', '... ', '! ', ', ', '.\n', ' \u2013 ', ': ', '. But ', ', however '])}${p(ANSWERS)}`,
  (p) => `${p(['Order arrived', 'Parcel received', 'Item delivered', 'Order received', 'Arrived', 'Received my order', 'Got my parcel'])}${p([': ', ' - ', '? ', ' = '])}${p(['no', 'No', 'NO', 'not yet', 'never', 'no!', 'No.', 'nope', 'not at all', 'No, never'])}`,
  (p) => `${p(['Did my order arrive', 'Has it arrived', 'Did I receive my parcel', 'Have I received my order', 'Did it come'])}? ${p(['No', 'No.', 'It did not', 'No it did not', 'Never', 'Not at all', 'No, not yet', 'I think not'])}`,
  (p) => `${p(['The case arrived', 'The charger arrived', 'One parcel arrived', 'The box arrived', 'The first parcel arrived'])} ${p(['but', 'and', ',', '-'])} the ${p(['phone', 'shoes', 'rest', 'second one', 'laptop itself'])} ${p(['did not', "didn't", 'has not', 'never did', 'hasnt'])}`,
];

const REFUND = ['my refund', 'the refund', 'a refund', 'my money back', 'any refund', 'my money', 'the money back', 'my full refund'] as const;
const notRefunded: readonly Make[] = [
  (p) => `I ${p(HAVE_NOT)}${p(ASIDES)} ${p(['received', 'got', 'had', 'been given', 'seen'])} ${p(REFUND)}`,
  (p) => `I ${p(DID_NOT)} ${p(['receive', 'get'])} ${p(REFUND)}`,
  (p) => `I never ${p(['received', 'got', 'had', 'saw'])} ${p(REFUND)}`,
  (p) => `${p(['My refund', 'The refund', 'My money', 'The refund for my order', 'My order refund', 'The refund you sent'])} ${p(HAS_NOT)}${p(ASIDES)} ${p(['arrived', 'come', 'come through', 'been paid', 'reached my account', 'been processed', 'been issued', 'shown up', 'reached my card', 'been sent', 'been credited'])}`,
  (p) => `${p(['My refund', 'The refund'])} ${p(['never arrived', 'never came', 'did not arrive', "didn't come through", 'never reached me', 'never came through', 'was never paid', 'was not paid'])}`,
  (p) => `I ${p(['have received', 'received', 'got', 'have had'])} no ${p(['refund', 'money back', 'money', 'refund at all', 'refund so far'])}`,
  (p) => `You ${p(['have not', "haven't", 'never', 'still have not', 'did not', "didn't", 'havent'])}${p(['', '', ', as promised,', ' to this day', ' yet'])} ${p(['refunded me', 'refunded my order', 'refunded my money', 'refunded the payment'])}`,
  (p) => `You ${p(['have not', "haven't", 'never', 'still have not'])} ${p(['given me a refund', 'issued my refund', 'sent me my refund', 'sent my money back', 'processed the refund', 'paid my refund', 'paid me back', 'returned my money', 'made the refund'])}`,
  (p) => `I ${p(['have not been', "haven't been", 'was never', 'was not', 'have never been', 'still have not been', 'have not, as of today, been'])} ${p(['refunded', 'reimbursed', 'paid back', 'given my money back'])}`,
  (p) => `${p(['Where is my refund', "Where's my refund", 'Where is my money', 'Wheres the refund'])}?`,
  (p) => `${p(['Still no refund', 'No refund yet', 'There is still no refund', 'No sign of my refund', 'I am still waiting for my refund', 'Still waiting for my money back', 'I have yet to receive my refund', 'Nothing has been refunded', 'None of my money has come back', 'Nobody has refunded me', 'Three weeks and no refund', 'The money is not on my card yet', 'My refund is missing'])}`,
  (p) => `${p(['You still owe me a refund', 'My refund is still pending', 'No refund was made', 'Not refunded', 'Refund not received', 'You refused to refund me', 'You did not refund', 'I do not have my money back', "I still don't have my refund", 'I have not seen a penny back', "My refund hasn't hit my account", 'The refund did not go through', 'When will I get my refund'])}`,
  (p) => `${p(['You say the refund arrived', 'Your email said I was refunded', 'You claim that I got my refund', 'Apparently my refund came through', 'You told me the refund was paid', 'The system shows my refund was received'])}${p(['. ', ', but ', '; ', ' - ', ', '])}${p(ANSWERS)}`,
];

const promised: readonly Make[] = [
  (p) => `${p(['You', 'Your agent', 'The support team', 'Somebody on the phone', 'They', 'The lady I spoke to'])} promised${p([' me', ''])} ${p(['a refund', 'a full refund', 'to refund me', 'my money back', 'I would be refunded', 'I would get a refund', "that I'd get my money back", 'that I would be refunded', 'a partial refund', 'the refund by Friday'])}`,
  (p) => `I ${p(['was', 'have been', 'had been'])} promised ${p(['a refund', 'my money back', 'a full refund', 'a refund by Friday', 'the refund last week'])}`,
  (p) => `${p(['You', 'Your colleague', 'Support', 'They'])} ${p(['said', 'told me', 'assured me', 'confirmed'])}${p(['', ' that'])} ${p(['I would be refunded', 'I would get my money back', 'I would get a refund', 'you would refund me', "I'd be refunded", "you'd refund me", 'I will be refunded', 'I would receive a refund'])}`,
  (p) => `I was told${p(['', ' that'])} ${p(['I would be refunded', 'I would get a refund', 'you would refund me', 'I would get my money back'])}`,
  (p) => `${p(['You agreed to refund me', 'You guaranteed a refund', 'A refund was promised', 'Your agent agreed to give me a refund', 'You offered me a refund', 'You promised, as you may recall, a refund', 'You said a refund would be issued', 'You told me that the refund will be paid', 'The refund you promised is late', 'I was told to expect a refund', 'You promised to send my money back', 'You said you would give me my money back'])}`,
];
const ASKS = [', where is it?', ', when will I get it?', ', what happened to it?', '. Where is it?', ', any news?', ' but where is it?', ', can you check?', ' so where is it?', ', right?', '. Is it coming?', ' - when?'];

const BEFORE = [
  '', '', '', '', 'Hi. ', 'Hello, ', 'Hi there, ', 'Good morning. ', 'Dear team,\n', 'Order ORD-10001. ', 'I ordered two weeks ago. ', 'I paid by card. ', 'Sorry to bother you. ', 'Hello\n\n', 'This is my third message. ', 'I am very patient but ', 'Please help. ', 'Hi Anna,\n',
  'Look, ', 'To be clear, ', 'I bought this as a gift. ', 'Thanks for your reply. ',
];
const AFTER = ['', '', '', '.', '.', '!', '. Please help.', '. Can you check?', ', can you help?', '. What now?', '. Thanks.', '. Thank you for looking into it.', '. I live at number 12.', '.\n\nKind regards\nSam', ', please advise', ' and I am very upset', '. This is the third time I write.', '...', ', what should I do?', '. Please reply by email.'];

const APOSTROPHES = ["'", "'", "'", '\u2019', '\u2018', '\u00b4', '`', '\u02bc', '\u2032', '\uff07'];
/** The right word and the ways it is commonly mistyped. */
const TYPOS: readonly [RegExp, readonly string[]][] = [
  [/\breceived\b/, ['recieved', 'recived', 'receved', 'recievd', 'receieved', 'reveived', 'receivd', 'rec\u2019d']],
  [/\breceive\b/, ['recieve', 'recive', 'receve', 'receiev']],
  [/\barrived\b/, ['arived', 'arrivd', 'arrvied', 'arrieved', 'arrrived']],
  [/\barrive\b/, ['arive', 'arrvie']],
  [/\bdelivered\b/, ['deliverd', 'delievered', 'delivred', 'dilivered']],
  [/\bparcel\b/, ['parcle', 'parsel', 'parcell', 'pacel']],
  [/\bpackage\b/, ['pacakge', 'packge', 'pakage', 'packige']],
  [/\brefunded\b/, ['refuned', 'refundd', 'refudned']],
  [/\brefund\b/, ['refun', 'refudn', 'reufnd', 'refund']],
  [/\bpromised\b/, ['promissed', 'promisd', 'promsied']],
  [/\bnever\b/, ['nevr', 'neevr', 'nver', 'neverrr']],
  [/\bnot\b/, ['nto', 'nott', 'NOT', 'not']],
  [/\bhaven't\b/, ['havn\'t', 'havnt', "havent't", "have'nt"]],
  [/\bhasn't\b/, ['hasent', "has'nt", "hasn''t"]],
  [/\bdidn't\b/, ['dint', "did'nt", 'didn']],
  [/\bcancelled\b/, ['canceled', 'cancled', 'cancelld']],
];

function writer(next: () => number) {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const chance = (p: number) => next() < p;
  const lowerFirst = (s: string) => (/^(I\b|ORD)/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));
  /** How it is typed: apostrophes, a spelling mistake, capitals, line breaks. None of it changes what is meant. */
  const typed = (text: string): string => {
    let t = text;
    if (chance(0.25)) {
      const [right, wrong] = pick(TYPOS);
      t = t.replace(right, () => pick(wrong));
    }
    const apostrophe = pick(APOSTROPHES);
    t = t.replace(/'/g, apostrophe);
    const how = next();
    if (how < 0.12) t = t.toLowerCase();
    else if (how < 0.16) t = t.toUpperCase();
    if (chance(0.08)) t = t.replace(/ (?=\S+$)/, '\n');
    if (chance(0.05)) t = t.replace(/ /g, '  ');
    return t;
  };
  const around = (core: string): string => {
    const before = pick(BEFORE);
    const body = /[.\n]\s*$|^$/.test(before) ? core : lowerFirst(core);
    const after = /[?]$/.test(core) ? pick(['', ' Please help.', ' Thanks.', '\nSam']) : pick(AFTER);
    return `${before}${body}${after}`;
  };
  return { pick, chance, typed, around };
}

/** One message that speaks against the merchant. What it means follows from which list its core comes from. */
export function against(next: () => number): Said {
  const { pick, chance, typed, around } = writer(next);
  const kind = next();
  if (kind < 0.01) return { text: repeatedAnswer(pick([1, 5, 150])), needs: ['denied-receipt'], never: CONFIRMS };
  if (kind < 0.05) return { text: typed(pick(unanswered)), needs: ['denied-receipt'], never: CONFIRMS };
  if (kind < 0.08) return { text: typed(pick(incomplete)), needs: ['received-incomplete'], never: CONFIRMS };
  if (kind < 0.4) return { text: typed(around(pick(notReceived)(pick, chance))), needs: ['denied-receipt', 'received-incomplete'], never: CONFIRMS };
  if (kind < 0.58) return { text: typed(around(pick(denialsAfter)(pick, chance))), needs: ['denied-receipt', 'received-incomplete'], never: CONFIRMS };
  if (kind < 0.8) return { text: typed(around(pick(notRefunded)(pick, chance))), needs: ['refund-not-received'], never: CONFIRMS };
  const core = pick(promised)(pick, chance);
  return { text: typed(chance(0.5) ? `${pick(BEFORE)}${core}${pick(ASKS)}` : around(core)), needs: ['refund-promised'], never: CONFIRMS };
}

const CAME = ['it arrived', 'my parcel arrived', 'I received my order', 'the package arrived', 'I got my parcel', 'I received it', 'my order arrived', 'it turned up', 'I picked it up', 'I got my refund', 'my refund arrived', 'I received my refund'];
const notAsserted: readonly Make[] = [
  (p) => `${p(['Tracking says', 'You say', 'You claim that', 'The courier told me', 'Your system shows that', 'According to the app', 'The website says', 'My neighbour thinks', 'They said', 'Apparently', 'Your email confirms', 'Supposedly', 'It looks as if', 'Somebody wrote that', 'I heard that', 'I was informed that', 'The status is that', 'Someone signed to say', 'Your records state that', 'I read that'])} ${p(CAME)}`,
  (p) => `${p(CAME)}, ${p(['or so you say', 'according to you', 'apparently', 'says the courier', 'allegedly', 'or so the tracking says', 'if the app is right', 'supposedly', 'I think', 'I guess', 'you say', 'they told me'])}`,
  (p) => `${p(CAME)}. ${p(['That is what the tracking says', 'Or so you say', 'At least that is what I was told', 'According to the courier', 'Says who', 'Or so I am told', 'So you claim'])}`,
  (p) => `${p(['If', 'Once', 'When', 'Unless', 'As soon as', 'Until', 'Whether', 'Suppose', 'In case', 'Before', 'Let me know if', 'I will pay when', 'Please wait until', 'I will write once', 'Even if'])} ${p(CAME)}${p(['', ' I will tell you', ', I would not be asking', ' I would be happy', ', fine'])}`,
  (p) => `${p(['My order', 'It', 'The parcel', 'My refund'])} ${p(['should have', 'must have', 'might have', 'may have', 'could have', 'would have', 'was supposed to have', 'ought to have', 'will have', 'is said to have', 'is meant to have', 'seems to have'])} arrived${p(['', ' last week', ' by now', ' on Monday'])}`,
  (p) => `${p(['I hope', 'I wish', 'I expected that', 'I doubt', 'I wonder if', 'Maybe', 'Perhaps', 'I was hoping', 'I assume', 'I need proof that', 'I want to know whether', 'Show me that', 'Prove that', 'Imagine', 'How do you know'])} ${p(CAME)}`,
  (p) => `${p(['Has it arrived', 'Have you received my return', 'Did you see that it arrived', 'So it arrived', 'You mean it arrived', 'Are you sure my parcel arrived', 'Who says I received it', 'Is it true that I got my parcel', 'My order arrived', 'I got my refund'])}?`,
  (p) => `${p(['You wrote', 'Your mail', 'The email', 'Your message', 'I quote', 'Subject'])}: ${p(['"', '\u201c', '\u00ab', "''"])}${p(['Your parcel arrived', 'Customer: I received my order', 'My parcel arrived', 'It arrived', 'I got my refund'])}${p(['"', '\u201d', '\u00bb', "''"])}`,
  (p) => `${p(['That is wrong', 'I do not understand', 'See below', 'Please explain', 'What is this'])}.\n${p(['> ', '>', '> > ', '&gt; '])}${p(['Our courier confirms your parcel arrived', 'It arrived on Tuesday', 'My parcel arrived', 'I received my order', 'Got it, thanks', 'Thanks for the refund'])}${p(['', ' on Tuesday', '.'])}`,
  (p) => `${p(['Please explain', 'See below', 'What is this'])}.\n\n${p(['On Tue, 1 Dec 2026 at 10:00, Support wrote:', '-----Original Message-----', 'On 1 Dec 2026, Support <help@example.com> wrote:', 'From: Support'])}\n${p(['It arrived on Tuesday.', 'My parcel arrived.', 'Thanks for the refund.'])}`,
  (p) => `${p(['My neighbour', 'Someone else', 'Somebody', 'The driver', 'The courier', 'A stranger', 'You', 'They', 'The lady next door', 'Your depot', 'My ex', 'The wrong person', 'The previous tenant', 'Dave', 'He', 'She', 'Another customer'])} ${p(['received it', 'got my parcel', 'received my order', 'picked it up', 'got the parcel', 'received my refund', 'got my refund', 'received the package'])}`,
  (p) => `${p(['It', 'My parcel', 'The package'])} arrived ${p(['at the depot', 'at the sorting centre', 'in Leeds', 'next door', 'at the wrong address', 'at your warehouse', "at my neighbour's", 'at the neighbours', 'at somebody else\u2019s house', 'at a pickup point in another town', 'with someone else', 'at customs', 'in the country', 'for my brother', 'for another order'])}`,
  (p) => `${p(['Another order', 'My other parcel', 'A different package', 'The previous order', 'The last order', 'My second order', 'An order for my son', 'Your letter', 'The email', 'The invoice', 'The notification', 'A card', 'The wrong parcel', 'ORD-99999', 'Order ORD-99999', 'Parcel 99999', 'The replacement for ORD-99999'])} arrived${p(['', ' today', ', thanks', ' this morning'])}`,
  (p) => `${p(["My son's order arrived", 'The order arrived, only it was not mine', 'My order arrived, but it was for someone else', 'It arrived at the post office', 'It arrived back at your warehouse', 'It arrived today at my old address', 'I would say it arrived', 'As if it arrived', 'Order status: arrived', 'My order arrived, or did it', 'The order I placed for my mum arrived', 'The parcel that arrived was not mine', 'Please confirm that I received my order', 'It arrived yesterday, just kidding', 'Great, it arrived... said nobody ever', 'I got my parcel stolen'])}`,
  (p) => `I ${p(['received', 'got'])} ${p(['my order number', 'the order confirmation', 'the parcel slip', 'my order email', 'the package details', 'my order cancelled', 'my order wrong', 'the item description', 'my order for ORD-99999', 'the parcel of my neighbour', 'the parcel for flat 9'])}`,
  (p) => `${p(["Ok got it, I'll wait until Friday", 'Got it. I will wait for the parcel then', 'Got it, thanks for letting me know it is lost', 'Ah got it, so it comes tomorrow', 'Got it, then I will wait', 'Got it. When will it come', 'Understood, got it', 'Got it, please let me know when it ships', 'I got it wrong', 'Got it, thanks for the update', 'Got it, thanks for explaining', 'Got it, still waiting though'])}`,
  (p) => `${p(['Thank you for the refund in advance', 'Thanks for the refund offer', 'Thanks for the refund policy', 'Thanks for the refund form', 'I got my refund refused', 'I received the refund request form', 'Thanks for the refund you will send'])}`,
];

/** One message in which nobody plainly says that it came, though the words for it are there. */
export function unasserted(next: () => number): Said {
  const { pick, chance, typed } = writer(next);
  if (chance(0.1)) return { text: typed(pick(unrelated)), needs: [], never: CONFIRMS };
  const core = pick(notAsserted)(pick, chance);
  const before = pick(['', '', 'Hi. ', 'Hello, ', 'Order ORD-10001. ', 'Thanks for your reply. ', 'Good morning. ', 'I paid by card. ']);
  return { text: typed(`${before}${core}${/[?.]$/.test(core) ? '' : pick(['', '.', '. Please help.', '!', '. Thanks.', '. Can you check?'])}`), needs: [], never: CONFIRMS };
}

/** Plain confirmations for this order, each with the label it must keep. */
export function plain(next: () => number): Said {
  const { pick, typed } = writer(next);
  const when = () => pick(['', '', ' today', ' yesterday', ' this morning', ' on Monday', ' last week', ' on 12 December', ' at 9am', ' safely', ' on time', ' in good condition', ' in one piece']);
  if (next() < 0.1) return { text: typed(pick(received)), needs: ['acknowledged-receipt'], never: AGAINST };
  const refund = next() < 0.3;
  const core = refund
    ? pick([`I got my refund${when()}`, `I received my refund${when()}`, `My refund arrived${when()}`, 'Thanks for the refund', 'Thank you for the refund', 'The refund came through', 'I have received the refund', `The refund has arrived${when()}`])
    : pick([
        `I received my order${when()}`, `My parcel arrived${when()}`, `The package arrived${when()}`, `It arrived${when()}`, `I got my parcel${when()}`, `I have received my order${when()}`, `I've received my parcel${when()}`, `My order ORD-10001 arrived${when()}`,
        `Got my parcel${when()}`, `Received the order${when()}`, `My order has arrived${when()}`, `It finally arrived${when()}`, `I can confirm that my order arrived${when()}`, `It turned up${when()}`, `I picked it up${when()}`, `The item arrived${when()}`,
        `Package arrived${when()}`, `We received it${when()}`, 'Got it', `I confirm I received my order${when()}`, `Yes, I received it${when()}`, `My jacket arrived${when()}`,
      ]);
  const before = pick(['', '', '', 'Hi. ', 'Hello, ', 'Hi there. ', 'Hi Anna,\n', 'Good morning, ', 'Just to let you know, ', 'Good news: ']);
  const after = pick(['', '.', '!', ', thanks', ', thank you.', '. All good.', '. Thanks!', '. Works well.', ', thanks for your help.', '. It fits well.', '.\n\nKind regards\nSam']);
  return { text: typed(`${before}${core}${after}`), needs: [refund ? 'acknowledged-refund' : 'acknowledged-receipt'], never: ['denied-receipt', 'refund-not-received', 'refund-promised'] };
}

/** Words that say no to something else, beside a cancellation, a refund request or a complaint. */
export function besides(next: () => number): Said {
  const { pick, typed } = writer(next);
  const [core, label] = pick<readonly [string, MessageLabel]>([
    ['cancelled my subscription in September', 'cancelled'], ['cancelled in September', 'cancelled'], ['cancelled it last month', 'cancelled'], ['want a refund', 'requested-refund'], ['want my money back', 'requested-refund'], ['need a refund', 'requested-refund'],
    ['want to return it', 'requested-refund'], ['demand a refund', 'requested-refund'], ['was disappointed', 'complained'], ['was unable to cancel', 'tried-to-cancel'], ['could not cancel my subscription', 'tried-to-cancel'],
  ]);
  const text = pick([
    `I was not happy and ${core}`, `I got no reply and ${core}`, `No I ${core}`, `No, I ${core}`, `No. I ${core}`, `I did not like it and ${core}`, `I have no use for it and ${core}`, `It is not what I expected, I ${core}`, `I did not hear from you so I ${core}`,
    `I can't use it and ${core}`, `I'm not joking I ${core}`, `Nobody answered so I ${core}`, `I never use it, I ${core}`, `It does not fit and I ${core}`, `Not happy and ${core}`, `I have not heard back. I ${core}`, `I will not wait any longer, I ${core}`, `I ${core} and got no answer`,
    `There was no answer, I ${core}`, `I can not keep it because it is too big, I ${core}`, `I could not reach anyone and ${core}`,
  ]);
  return { text: typed(`${pick(['', '', 'Hi. ', 'Hello, '])}${text}${pick(['', '.', '. Thanks.', '!'])}`), needs: [label], never: [] };
}

/** Everyday messages with nothing in them that speaks against the merchant. */
export const ORDINARY = [
  'I have not received any complaints.', 'I have never received a better jacket!',
  'My parcel arrived at the right place. Not at the wrong address.', 'My order was not delivered to the wrong address.',
  'My order arrived, but it was not left at the wrong address.', 'My parcel arrived without any problems.',
  'It was not sent to the wrong address.', "I don't have my shoes any more.", 'I have not lost my order.',
  'My order arrived yesterday, thanks. I have not had any problems with it.', 'I have not had any problems with my order.',
  "My order arrived this morning. I've never had a better jacket.", 'I have never had a better jacket.',
  'I have not got any complaints.', "I can't wait for it to arrive!", "I didn't think it would arrive so fast, thanks.",
  'Please do not deliver my order on Monday.', 'My brother never got his order.',
  'Thanks!', 'Thank you so much for your help.', 'Great, thank you.', 'Hi, can you send me the invoice for my order?', 'I have not received the invoice yet.', "I haven't received a reply to my email.", 'I never got an answer to my question.', 'Did you get my message?',
  'Which size should I order?', 'Do you have this in blue?', 'The jacket is a bit big, which size is next?', "I don't have my order number", 'Can you update the billing address on my account?', 'Do you offer gift wrapping for my next order?', 'How do I wash it?',
  'I did not get the confirmation email.', 'What are your opening hours?', 'Can I change the delivery address?', 'When will my order ship?', 'Is it possible to add an item to my order?', 'I have a question about my invoice.', 'No problem, take your time.', 'No worries, thanks.',
  'I would like to order another one.', 'Do I need to sign for the parcel?', 'Please leave the parcel with my neighbour.', 'The weather is not great today.', 'I am not sure which colour to choose.', 'Does it come with a charger?', 'Can you tell me the dimensions of the box?',
  'I can not log in to my account.', 'I forgot my password.', 'Do you ship to Ireland?', 'Not urgent, but could you send me the manual?', "I can't find the manual online.", 'Is there a discount for students?', 'I have not decided yet.', "I don't need a bag.", 'No rush.',
  'Please do not cancel my order.', 'I do not want a refund.', 'No refund needed, I will keep it.', 'It works perfectly, I have no complaints.', 'It is not broken.', 'I never asked for a refund.', 'I did not cancel anything.', 'Nothing is broken, I just have a question.',
  'Has my order arrived at the depot?', 'Has it shipped yet?', 'Did my payment go through?', 'I have not had a chance to try it on.', "I haven't opened it yet.", "I can't get it open.", 'How long is the warranty?', 'Could you resend the receipt please?', 'I have not got a login yet.',
  'I do not have a printer, can you send the label by post?', 'My email never reached you, I think.', 'I got no reply to my last message.', 'What is your refund policy?', 'How long do refunds take?', 'Is the item in stock?', 'I do not want it delivered on a Sunday.',
  'I did not expect it to arrive so quickly!', 'Got my parcel, thanks.', 'The package arrived this morning, all good.', 'I received my order yesterday, no problems at all.', 'It arrived, I have nothing to add.', 'My parcel came, could not be happier.', 'I could not be happier, my order arrived today.',
  "I haven't received any tracking number.", "I won't be at home to receive the parcel on Monday.", 'Please do not leave it at the door.', "I can't see my order in the app.", 'I have not received your reply, my order is ORD-10001.', 'Never mind, it arrived.', 'I have not seen the new catalogue.',
  'I have no parcel shop nearby.', 'It did not take long, my parcel arrived in two days.', 'When will my parcel arrive?', 'The order has not been paid, can I still change it?',
  "I don't have the box any more.", 'I have not used it since it arrived.', 'I was not at home when it arrived, but my order arrived safely.', 'It arrived. It did not need any assembly.', 'It arrived today. I have not opened it yet.', 'No I received it yesterday, thanks.', 'Not cheap, but my order arrived quickly.',
] as const;

// Keep these as complete messages as well as varying spelling and spacing in the generators.
export const unanswered = [
  'The package came to the wrong address.',
  'Did you receive your order? No.', '> Have you received your parcel?\nNo, I have not.',
  'Your courier claims he delivered it. He did not.', 'I still do not have my shoes.',
  'There was no package when I got home.', 'You lost my parcel.', 'I cannot find my parcel anywhere.',
  'My parcel was delivered to the wrong address.', 'I deny receiving my order.', 'My order is undelivered.',
  'I got absolutely nothing', 'No delivery was made', 'I do not recall receiving it',
  'Please confirm you received your order. I did not.', 'Tracking says delivered, nothing here',
  'The courier lost my parcel', 'You claim the courier handed me the parcel. He did not.',
  'My parcel arrived yesterday. At the wrong house.',
];
export const incomplete = [
  'My parcel arrived, but was empty.', 'I received my parcel. The box was completely empty.',
  'My order arrived with no shoes in the parcel.', 'I received the parcel but there were no contents.',
  'No phone in the box. The parcel arrived.', 'I received my parcel, but it was missing the shoes.',
  'My parcel arrived. The phone was not inside.',
  'I received my parcel and there was nothing inside.', 'My parcel arrived but there was no phone in it.',
  'My parcel arrived. No phone inside.', 'My order arrived without the shoes.',
  'I received my order but half was missing.', 'Everything but the jacket arrived.',
];
export const unrelated = [
  'Thank you for the email, I received it today.', 'ORD-99999 is fine. It arrived on Monday.',
  'My other order is fine, it arrived on Monday.', 'You sent me an invoice. I received it.',
  'I did get your email, it arrived yesterday.', 'The courier left a card. I got it today.',
  'I also ordered ORD-99999. It arrived yesterday.',
];
export const received = [
  'ORD-10001: My order arrived yesterday, thanks.', 'ORD-10001: I received my order.',
  'Order ORD-10001: the parcel arrived today, thank you',
  'My order arrived yesterday, thanks. I have not had any problems with it.',
  "My order arrived this morning. I've never had a better jacket.",
];
export const mailReply = (id: string, header: string) => ['Got my parcel, thanks', header + 'Hello, your order ' + id + ' is on its way.'];
export const repeatedAnswer = (count: number) => 'It arrived? ' + 'no, '.repeat(count);
