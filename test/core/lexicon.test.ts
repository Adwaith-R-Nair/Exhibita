import { describe, expect, it } from 'vitest';
import { classifyMessage, type MessageLabel } from '../../src/core/classify/lexicon';

const labels = (text: string): MessageLabel[] => [...new Set(classifyMessage(text).map((m) => m.label))].sort();

describe('classifyMessage', () => {
  it.each<[string, MessageLabel[]]>([
    ['Got it, thanks!', ['acknowledged-receipt']],
    ['The package arrived this morning, all good.', ['acknowledged-receipt']],
    ['I received my order yesterday', ['acknowledged-receipt']],
    ['It arrived at the wrong address', ['denied-receipt']],
    ['It never arrived.', ['denied-receipt']],
    ["I haven't received anything yet", ['denied-receipt']],
    ['I did not receive my order', ['denied-receipt']],
    ['Where is my order? Still waiting.', ['denied-receipt']],
    ['It arrived broken and I want a refund', ['acknowledged-receipt', 'complained', 'requested-refund']],
    ['This is not as described at all', ['complained']],
    ['The item is defective', ['complained']],
    ["I'm not happy with this", ['complained']],
    ["I'll just call my bank and dispute it", ['mentioned-bank']],
    ['I will file a chargeback', ['mentioned-bank']],
    ['Thanks for the refund, it came through', ['acknowledged-refund']],
    ['Can I get my money back?', ['requested-refund']],
    ['Hi, just checking my invoice address.', []],
  ])('%s', (text, expected) => {
    expect(labels(text)).toEqual(expected);
  });

  describe('reviewer phrasings (review B1)', () => {
    it.each<[string, MessageLabel[]]>([
      // "yet" does not end the negation.
      ['It has not yet arrived', ['denied-receipt']],
      ['I have not yet received it', ['denied-receipt']],
      ['Not yet received', ['denied-receipt']],
      // More ways to say it never came.
      ['It was never delivered', ['denied-receipt']],
      ['The parcel did not arrive', ['denied-receipt']],
      ["It didn't arrive", ['denied-receipt']],
      ['It never came', ['denied-receipt']],
      ["It hasn't come", ['denied-receipt']],
      ["I still haven't gotten it", ['denied-receipt']],
      ['I did not get the package', ['denied-receipt']],
      ['It never showed up', ['denied-receipt']],
      ['My package is missing', ['denied-receipt']],
      ['The order went missing', ['denied-receipt']],
      ['It showed up today', ['acknowledged-receipt']],
      // Questions assert nothing.
      ['Has it arrived yet?', []],
      ['Did it arrive?', []],
      ['Have you received my return?', []],
      // About the refund, not the goods.
      ["My refund hasn't arrived", ['refund-not-received']],
      ['My refund still has not arrived on my card.', ['refund-not-received']],
      ["I haven't received my refund", ['refund-not-received']],
      ['Has my refund arrived?', []],
      ['Where is my refund?', ['refund-not-received']],
      ['Still no sign of my refund.', ['refund-not-received']],
      ['My refund arrived, thanks', ['acknowledged-refund']],
      // "Got it" that is not about a parcel.
      ['I got it working', []],
      ['I got it wrong, sorry', []],
      ["I can't get it to work", ['complained']],
      // Receipt that is really a complaint.
      ['The box arrived empty', ['complained', 'received-incomplete']],
      ['Only half of my order arrived', ['complained', 'received-incomplete']],
      // Complaint phrases.
      ['The screen is cracked', ['complained']],
      ['It came broken', ['complained']],
      ['The handle was damaged', ['complained']],
      ["It doesn't match the photos", ['complained']],
      ['It does not match the description', ['complained']],
      ['The colour is nothing like the listing', ['complained']],
      // Refund requests.
      ["I'd like a refund", ['requested-refund']],
      ['Please refund me', ['requested-refund']],
      ['I demand a refund', ['requested-refund']],
      // Cancellation (Visa 13.2).
      ['I cancelled my subscription', ['cancelled']],
      ['I canceled last week', ['cancelled']],
      ['Please cancel my subscription', ['cancelled']],
      ['I never cancelled anything', []],
      // Not about the goods at all.
      ["I haven't received a reply to my email", []],
    ])('%s', (text, expected) => {
      expect(labels(text)).toEqual(expected);
    });

    it('quotes the whole partial-delivery phrase', () => {
      for (const m of classifyMessage('Only half of my order arrived')) expect(m.phrase).toBe('half of my order arrived');
    });
  });

  describe('negation', () => {
    it('does not treat "not broken" as a complaint', () => {
      expect(labels('Good news, it is not broken after all')).toEqual([]);
    });

    it('does not treat "no refund needed" as a refund request', () => {
      expect(labels('No refund needed, I will keep it')).toEqual([]);
    });

    it("does not treat \"don't want a refund\" as a refund request", () => {
      expect(labels("I don't want a refund")).toEqual([]);
    });

    it('stops negation at a clause boundary', () => {
      expect(labels("It wasn't easy to open, but it arrived fine")).toEqual(['acknowledged-receipt']);
    });

    it('only looks a few words back', () => {
      expect(labels('Not sure why the tracking was late but the box arrived')).toEqual(['acknowledged-receipt']);
    });

    it('still flags a bank mention even when negated, because it signals dispute risk', () => {
      expect(labels("I don't want to go to my bank over this")).toEqual(['mentioned-bank']);
    });
  });

  describe('everyday ways of saying it never came', () => {
    it.each(['I havent received my order', 'It hasnt arrived', 'I didnt receive my package', "Where's my order?", 'Wheres my parcel?', 'I have not in fact ever received my order',
      'I never actually even got it', "It hasn't turned up.", 'It never turned up', "It didn't turn up", 'I still do not have my order', 'I never got my parcel', 'It got lost in the post',
      'Where is the parcel?', 'It wasnt delivered', 'I never received my order number 10252', 'I havent received my order number: ORD-10252'])('%s', (text) => {
      expect(labels(text)).toEqual(['denied-receipt']);
    });

    it.each<[string, MessageLabel[]]>([
      ["I don't have my order number", []],
      ["I don't have my order tracking number to hand", []],
      ['I never got my order number', []],
      ['Do you not have my order?', []],
      ["I don't have the box any more", []],
      ['Got my parcel, thanks', ['acknowledged-receipt']],
      ['It turned up this morning', ['acknowledged-receipt']],
      ["My parcel's here, got it today", ['acknowledged-receipt']],
      ["Where's my refund?", ['refund-not-received']],
      ['I havent got my money back', ['refund-not-received']],
      ['I never received my package tracking says delivered', ['denied-receipt']],
      // A slip, a notice or an empty box is not the goods.
      ['I got the delivery slip but not my parcel', ['denied-receipt']],
      ['I got the delivery notification but nothing was there', ['denied-receipt']],
      ['I received the delivery notice but no parcel', ['denied-receipt']],
      ['I received the box but it was empty', ['complained', 'received-incomplete']],
      ['I got the parcel slip through my door', []],
      ['I got my package notification this morning', []],
      ['I got the parcel card 2 days ago', []],
      ['I never received my package note says left at door', ['denied-receipt']],
      ["I haven't received the delivery", ['denied-receipt']],
      ['I never got the box', ['denied-receipt']],
      // "No problem at all" is not a denial.
      ['No problem at all received it on Tuesday', ['acknowledged-receipt']],
      ['No issues at all got the package yesterday', ['acknowledged-receipt']],
      ['Where is the item made?', []],
      ['Where is my item?', ['denied-receipt']],
    ])('%s', (text, expected) => {
      expect(labels(text)).toEqual(expected);
    });
  });

  // Each of these used to lose the customer's denial, so the dispute could be submitted against their own words.
  describe('a denial survives the words around it', () => {
    it.each<[string, MessageLabel[]]>([
      // A refund named nearby does not make the parcel about the refund.
      ['I want a refund as my order never arrived.', ['denied-receipt', 'requested-refund']],
      ['Please refund me as it never arrived.', ['denied-receipt', 'requested-refund']],
      ['Refund please\nMy parcel never arrived', ['denied-receipt', 'requested-refund']],
      ['My order never arrived so please refund me', ['denied-receipt', 'requested-refund']],
      ['I paid good money and my parcel never arrived', ['denied-receipt']],
      ['You have my money but I have not received my order', ['denied-receipt']],
      // A line wrapped by a mail program is still one sentence.
      ['I have never\nreceived my order', ['denied-receipt']],
      ['It has not as yet arrived', ['denied-receipt']],
      // A question after it, or one that takes it as given, does not take it back.
      ['I never received my order, can you help?', ['denied-receipt']],
      ['My parcel has not arrived, where is it?', ['denied-receipt']],
      ['Why has my order still not arrived?', ['denied-receipt']],
      ['Can you tell me why my parcel has not arrived?', ['denied-receipt']],
      ['Is it normal that I have not received my order?', ['denied-receipt']],
      ['Still waiting for my order, any news?', ['denied-receipt']],
      ['The refund has not arrived, can you check?', ['refund-not-received']],
      // Nor does a second complaint about silence.
      ['My parcel never arrived and no reply to my emails.', ['denied-receipt']],
      ['I never received my order or any response from you.', ['denied-receipt']],
      // Both, when the customer says both or it is not clear which they mean.
      ['I have not received the package or a refund', ['denied-receipt', 'refund-not-received']],
      ['You said the refund was sent. I have not received it.', ['denied-receipt', 'refund-not-received']],
      ['I never got it or a refund', ['denied-receipt', 'refund-not-received']],
      ['My parcel never arrived so refund me', ['denied-receipt', 'requested-refund']],
      ['I have not so far received my order', ['denied-receipt']],
      ['I have never been so disappointed', ['complained']],
      ['You promised a refund and it never arrived', ['denied-receipt', 'refund-not-received', 'refund-promised']],
    ])('%s', (text, expected) => {
      expect(labels(text)).toEqual(expected);
    });

    it.each<[string, MessageLabel[]]>([
      ['The refund for my order never came', ['refund-not-received']],
      ['My order refund never arrived', ['refund-not-received']],
      ['I returned the order and have not received a refund', ['refund-not-received']],
      ['I have not received my refund and no reply to my emails', ['refund-not-received']],
      ['I never received my order confirmation email', []],
      ['I have not received an email about my order', []],
      ['Has it not arrived yet?', []],
      ['Have you not received my parcel?', []],
      ['Has my order arrived, or not?', []],
      ['I asked for a refund and never got a reply', []],
    ])('%s is left as it was', (text, expected) => {
      expect(labels(text)).toEqual(expected);
    });

    it('never reads a confirmation into a message where the topic is unclear', () => {
      for (const t of ['You sent the refund. Got it, thanks', 'Has my order arrived, or not?', 'I got the refund and it arrived today']) expect(labels(t)).not.toContain('acknowledged-receipt');
    });
  });

  describe('the merchant did not refund', () => {
    it.each(['You did not refund me.', 'You still have not given me a refund.', 'You have not issued a refund.', 'You never gave me a refund', 'Why have you not refunded me?', 'You will not give me my money back',
      'You never refunded me'])('%s', (text) => {
      expect(labels(text)).toContain('refund-not-received');
    });

    it.each(['Please do not refund me', 'Do not refund me, I will keep it', 'You do not have to refund me', 'There is no need to refund me', 'I did not ask for a refund', 'I do not want a refund', 'Can you refund me?', 'You have not been asked to issue a refund'])('%s is not that', (text) => {
      expect(labels(text)).not.toContain('refund-not-received');
    });
  });

  describe('a blocked attempt to cancel', () => {
    it.each(['Your site will not let me cancel my subscription.', "I can't cancel my subscription.", 'I cannot cancel my subscription', 'I was unable to cancel', 'I am not able to cancel my order', "It won't let me cancel", 'There is no way to cancel'])('%s', (text) => {
      expect(labels(text)).toEqual(['tried-to-cancel']);
    });

    it.each(['I did not cancel my subscription', 'Please do not cancel my order', 'I never cancelled anything', 'I will not cancel my subscription'])('%s is not one', (text) => {
      expect(labels(text)).toEqual([]);
    });
  });

  it.each(['It arrived but the box was empty.', 'Only half of my order arrived.', 'Got my parcel but the box was empty', 'The box arrived empty'])('an empty or part delivery is a complaint, not a receipt: %s', (text) => {
    expect(labels(text)).toEqual(['complained', 'received-incomplete']);
  });

  // T1 to T9 and T12 of the review: each of these was read as the opposite of what it says, or lost.
  describe('said plainly, or not at all', () => {
    it.each([
      'Tracking says it arrived. It did not.', 'You say my parcel arrived on Tuesday, but that is not true.', 'You claim that I received my order. I did not.', 'Order arrived: no', 'The case arrived but the phone did not.',
      'I have not, as of today, received my order.', 'I never, ever received my order.', 'It has never, to my knowledge, arrived.', 'I have not as of this morning received my order', 'I have not - despite three emails - received my order', 'None of my order arrived.',
      'I haven\u00b4t received my order.', 'I haven`t received my order', 'It hasn\u02bct arrived', 'It hasn t arrived', 'No I got nothing', 'No my order is missing',
      'I have not received it despite your message.', 'I never got it after your call', 'I have not received confirmation or my order', 'I have not received any email or the parcel', 'I have not received it, only a message', 'I have not received anything despite your email',
      'I have received no parcel.', 'Nobody has delivered my order.', 'No one has delivered my order', 'I havent recieved my order', 'You say it was delivered. It was not.', 'Did it arrive? No.', 'Can you help as my parcel has not arrived?', 'I do not think my parcel arrived',
      "I don't know why you say it arrived", 'I have not since Monday received my order',
      'It got lost in transit', 'Still no sign of it', 'The delivery never happened', 'I did not get what I ordered', 'My order never made it to me', 'It was supposed to arrive on Monday but nothing so far',
    ])('a denial: %s', (text) => {
      expect(labels(text)).toEqual(['denied-receipt']);
    });

    it.each([
      'It should have arrived last week, please help.', 'If my order had arrived I would not be asking.', 'Tracking says it arrived', 'It arrived, or so you say', 'It arrived. That is what the tracking says.', 'You wrote "my parcel arrived"', 'Has it arrived', 'I hope it arrived',
      "Ok got it, I'll wait until Friday.", 'Got it. I will wait for the parcel then.', 'Got it, thanks for letting me know it is lost.', 'My neighbour received it and kept it.', 'Parcel arrived at sorting centre on Monday, no movement since.', 'Your email arrived',
      "I'm not angry, my parcel arrived yesterday", 'No I received it yesterday', 'Thank you for the refund in advance', 'I got my refund refused', 'My refund arrived, minus the money', 'This has never happened before', 'What happened to the discount?',
    ])('neither a confirmation nor a denial: %s', (text) => {
      expect(labels(text)).toEqual([]);
    });

    it.each<[string, MessageLabel[]]>([
      ['You promised me a refund, where is it?', ['refund-promised']],
      ['You promised me a refund, when will I get it?', ['refund-promised']],
      ['I was promised a refund, what happened to it?', ['refund-promised']],
      ['I was promised a refund. Where is it?', ['refund-promised']],
      ['Was I promised a refund?', []],
      ['You said I would get my money back', ['refund-promised']],
      ['The refund you promised is late', ['refund-promised']],
      ['You never promised me a refund', []],
      ['I was not happy and cancelled my subscription in September', ['cancelled', 'complained']],
      ['I got no reply and cancelled my subscription in September', ['cancelled']],
      ['No I cancelled in September', ['cancelled']],
      ['Not happy and want a refund', ['complained', 'requested-refund']],
      ["I'm not joking I want a refund", ['requested-refund']],
      ['I have received no refund', ['refund-not-received']],
      ['The refund has yet to appear', ['refund-not-received']],
      ['You said you would credit my card', ['refund-promised']],
      ["I didn't get a refund", ['refund-not-received']],
      ['You have not, as promised, refunded me', ['refund-not-received']],
      ['You say the refund arrived. It did not.', ['refund-not-received']],
      ['It has not reached my card, the refund I mean', ['refund-not-received']],
      ['I got no reply', []],
      ['I received no damage', []],
      ['I have no complaint', []],
      ['I received half of my order', ['complained', 'received-incomplete']],
    ])('%s', (text, expected) => {
      expect(labels(text)).toEqual(expected);
    });

    it('takes no confirmation from what the customer quotes, and keeps what it says against us', () => {
      for (const quoted of ['> Our courier confirms your parcel arrived on Tuesday.', '> I received my order', 'On 1 Dec 2026, Support wrote:\nMy parcel arrived.', '-----Original Message-----\nMy parcel arrived.'])
        expect(labels(`That is wrong, I was in all day.\n${quoted}`)).toEqual([]);
      expect(labels('See below.\n> I never received my order')).toEqual(['denied-receipt']);
      expect(labels('> Did it arrive?\nMy parcel arrived yesterday, thanks')).toEqual(['acknowledged-receipt']);
    });

    it('confirms only the order the dispute is about', () => {
      const about = (text: string) => classifyMessage(text, 'ORD-10252').map((m) => m.label);
      expect(about('ORD-99999 arrived, thanks. When will ORD-10252 be here?')).toEqual([]);
      expect(about('My order #99999 arrived')).toEqual([]);
      expect(about('My other order arrived')).toEqual([]);
      for (const own of ['ORD-10252 arrived, thanks.', 'My order #10252 arrived', 'My order ord-10252 arrived', 'My order arrived']) expect(about(own)).toEqual(['acknowledged-receipt']);
    });

    it('quotes the customer exactly, with the denial that answers the claim', () => {
      const quote = (text: string) => classifyMessage(text).map((m) => m.phrase);
      expect(quote('Tracking says it arrived. It did not.')).toEqual(['arrived. It did not']);
      expect(quote('I have not, as of today, recieved it')).toEqual(['not, as of today, recieved it']);
      expect(quote('I haven\u00b4t received my order.')).toEqual(['received my order']);
    });

    it.each(['not received my order arrived and it ', 'where is my ', 'refund promised you said would ', 'I have not, ', 'arrived. ', 'got it " \' ', '> on x\n', 'received a reply, or a call, or ', 'a.', 'n', '((( ', 'on '])('a message of 30,000 characters is read quickly: %j', (part) => {
      const text = part.repeat(Math.ceil(30_000 / part.length));
      const start = performance.now();
      classifyMessage(text, 'ORD-10252');
      expect(performance.now() - start).toBeLessThan(1500);
    });
  });

  it('returns the matched phrase and its position for citation', () => {
    const [m] = classifyMessage('Hello. Got it, thanks!');
    expect(m).toMatchObject({ label: 'acknowledged-receipt', phrase: 'Got it' });
    expect('Hello. Got it, thanks!'.slice(m!.start, m!.end)).toBe('Got it');
  });

  it('prefers the longer phrase when two overlap', () => {
    const found = classifyMessage('thanks for the refund');
    expect(found.map((m) => m.label)).toEqual(['acknowledged-refund']);
  });

  it('handles curly apostrophes and odd spacing', () => {
    expect(labels('I haven’t   received   it')).toEqual(['denied-receipt']);
  });

  it('is deterministic', () => {
    const t = 'It arrived broken and I want a refund';
    expect(classifyMessage(t)).toEqual(classifyMessage(t));
  });
});
