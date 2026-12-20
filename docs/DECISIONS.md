# Decision log

Each decision has an ID that commit subjects reference, for example `(D-04)`. A decision is never edited after the fact; a later one supersedes it.

---

## D-01: Decisions are deterministic code; Rovo explains them
**Date:** 26 Nov 2026
**Context:** A Forge backend cannot call a Rovo agent and read the result, and a dispute recommendation has to be repeatable and auditable.
**Decision:** Rubric evaluation, contradiction checks, clustering and triage are pure, unit-tested functions. The Rovo agent reads their output through GET actions and explains or challenges it.
**Consequence:** The same dispute always gets the same recommendation. The agent cannot invent a verdict.

## D-02: No paid AI; a phrase lexicon classifies customer text
**Date:** 26 Nov 2026
**Context:** The Forge LLM module has no free allowance, and an external LLM API would be a paid dependency and a data-sharing concern.
**Decision:** Customer messages are classified (acknowledged receipt, complained, asked for a refund, mentioned the bank) by a tested phrase lexicon with negation handling. Every result is labelled *Inference*.
**Consequence:** Classification is cheap, explainable and testable, at the cost of recall on unusual phrasing.

## D-03: Orders and customers live in Forge SQL, not Assets
**Date:** 26 Nov 2026
**Context:** Forge apps cannot create an Assets object schema.
**Decision:** Orders, customers, merchants, historical outcomes and the audit log are Forge SQL tables. Assets may be mirrored later behind a probe, but nothing depends on it.

## D-04: The dispute record lives in an issue property
**Date:** 26 Nov 2026
**Context:** The panel, the workflow validator, the agent actions and the MCP tools must all agree on the evidence.
**Decision:** Each dispute's record, evidence and raw webhook payload are stored in the issue property `exhibita`.
**Consequence:** One read gives every surface the same view, and the record moves with the issue.

## D-05: Demo data comes from an admin wizard, not install-time seeding
**Date:** 26 Nov 2026
**Context:** Install-time seeding is fragile, and some admin-only REST calls fail when made as the app.
**Decision:** An admin page offers "Set up demo data" and "Remove demo data". The wizard is idempotent, runs as the admin user, and shows progress.

## D-06: Agent tools are read-only; state changes need a human
**Date:** 26 Nov 2026
**Context:** Jira Automation only runs GET actions, and accepting a dispute moves money.
**Decision:** Every Rovo and MCP tool is `actionVerb: GET`. Accepting, bulk accepting, building the pack and queuing refunds are panel buttons with confirmation.

## D-07: The submit gate lives in the workflow and fails closed
**Date:** 26 Nov 2026
**Context:** A banner in a panel can be ignored. A workflow rule cannot.
**Decision:** A `jira:workflowValidator` on "Submit to network" rejects the transition until the rubric passes, and names what is missing. If it cannot load or evaluate the record, it rejects.

**19 Dec 2026.** When Jira reports more ticket comments than it returns and the next page is empty, collection is incomplete. Before approval, compare the saved evidence by immutable work item id with the snapshot used for the check. After slow page lookups, a pack also requires the same visible, open work item and unchanged evidence before publication or reuse.

**19 Dec 2026, live setup.** Jira shares named workflows across a site. Forge validators read the records of one environment. Setup may reuse a workflow only if every Submit to network transition has the right check and none has a conflicting Exhibita check. Otherwise use a workflow named for this environment. Verify a newly created workflow before mapping it. Stop if this check cannot be verified or if publishing would overwrite an unrelated draft.

## D-08: Never show a win percentage
**Date:** 26 Nov 2026
**Context:** Seeded or small-sample outcome data cannot support a probability, and a false number would undermine trust in everything else.
**Decision:** Exhibita reports evidence coverage ("4 of 5 required items met") and a Strong, Partial or Weak label. No win percentage anywhere.

## D-09: TypeScript throughout
**Date:** 26 Nov 2026
**Context:** The evidence model has many states, and confusing "refund initiated" with "refund completed" is exactly the bug the product exists to catch.
**Decision:** The app is written in TypeScript with strict mode. The pure core compiles and tests without Forge.

## D-10: Build the core story end to end first
**Date:** 26 Nov 2026
**Context:** Building one layer at a time would leave the main story (webhook to verdict flip to cluster) unproven until late.
**Decision:** After the platform spikes, build a thin vertical slice of the full story first, then widen each part. Every milestone leaves a working demo.

## D-11: Exhibita's own storage holds the authoritative dispute record
**Date:** 26 Nov 2026
**Supersedes:** the storage part of D-04.
**Context:** Spike S8 showed that anyone who can edit a work item can rewrite its issue properties through the REST API. Evidence typed into the property by hand passed the submit gate.
**Decision:** The record is stored in Forge app storage under `record:{issueId}`, which only the app can write, and mirrored to the issue property `exhibita` for JQL and display. The panel, the validator and the agent actions read the stored copy only. If the mirror differs from it, the panel and agent say so. If only a mirror exists, nothing is evaluated and submission is blocked. A redelivered webhook restores a missing stored record from the authenticated payload, with evidence collected again.
**Consequence:** Evidence can only enter a record through Exhibita's own code paths. Each read costs one extra storage call, and records are keyed by issue id so they survive a project move.

## D-12: Submission follows the final verdict, after the challenge
**Date:** 26 Nov 2026
**Context:** The rubric can say Fight with every required item met while the challenge finds something that makes fighting unsafe, such as the customer saying the parcel never arrived. Gating on the rubric alone would let that case through.
**Decision:** The panel, the validator and the agent actions share one verdict: the rubric's result, then the challenge. "Submit to network" needs every required item met and a final recommendation of Fight. When the challenge changes the recommendation, the panel says so and shows the case against.
**Consequence:** The challenge can block a submission, never unblock one. The checklist still explains what is missing.

## D-13: The setup wizard is driven step by step from the admin's browser
**Date:** 26 Nov 2026
**Context:** Creating projects, workflows and Confluence spaces must run as the admin, takes minutes in total, and each resolver call has a short time limit. Queue consumers do not run as the user.
**Decision:** "Set up demo data" runs as a list of find-or-create steps. The page calls one bounded step at a time and shows progress. State, including everything created, is saved in app storage after every step, so a failed run resumes where it stopped and "Remove demo data" removes exactly what was made. Disputes are pushed through the same queue the webhook uses, so the demo exercises the real intake path.
**Consequence:** The admin keeps the page open for a few minutes. Nothing half-made is left untracked.

## D-14: Demo world layout
**Date:** 26 Nov 2026
**Context:** Jira assigns issue keys, so the story cannot rely on keys such as INC-231. Service projects made through the REST API need the right template (spike S3, revisited).
**Decision:** Disputes in a service project (default DSP), support tickets in a second service project (SUP), incidents and deploys in two company-managed software projects (INC, DEP), policies in a Confluence space (EXHPOL), and payment records in Forge SQL. Ticket and incident details that Jira cannot hold natively (original message times, incident windows) are stored as issue properties, and policy effective dates as a page property, because Jira and Confluence timestamps cannot be backdated.
**Consequence:** The story's keys depend on the site, for example "INC-1 caused by DEP-2". Causes are recorded only as Jira "Causes" links and SQL impact rows.

## D-15: Exhibita keeps its own ledger of the disputes it takes in
**Date:** 27 Nov 2026
**Context:** Two deliveries of one dispute could both create a work item, and the list of disputed orders used by Compelling Evidence 3.0 came from issue properties anyone can edit (review round 1).
**Decision:** Intake claims each processor dispute id with an atomic insert into a SQL `disputes` table before creating anything, then records the work item key. A claim left pending by a crash is taken over after ten minutes. The ledger is the trusted answer to "which orders were disputed" and to "which work items did the demo create".
**Consequence:** Redeliveries and concurrent deliveries are harmless, removal never needs to select by an editable label, and legacy disputes are still found through the older marker and JQL.

## D-16: Dispute webhooks are signed, not shared-secret
**Date:** 27 Nov 2026
**Context:** A static secret in a header can leak into logs and be replayed indefinitely.
**Decision:** Requests carry a Stripe-style signature: `t=<unix time>,v1=<HMAC-SHA256 of "t.body">` in `x-exhibita-signature` or `stripe-signature`, made with the webhook secret. Requests more than five minutes from the current time are refused.
**Consequence:** The secret never travels with a request, a captured request cannot be replayed later, and processors that already sign this way work unchanged.

## D-17: Reconcile the merchant's refund records against the processor
**Date:** 27 Nov 2026
**Context:** Review round 1 showed the original hero was modelled on the wrong reason (a refund that was promised and never paid is Visa 13.6) and that the Fight-to-Accept flip never appeared. A real and common failure is a refund system that records a refund as sent when the processor never received it.
**Decision:** Collect the processor's view of refunds (the charge's amount refunded) as its own source, read after the merchant's refund records. When the refund service says completed but the processor shows no refund, the challenge raises a decisive finding that names any explicitly linked incident and deploy. The hero is a $249 Visa 13.6 dispute whose checklist says Fight until that reconciliation flips it to Accept.
**Consequence:** The flip is genuine and visible live as the settlements source is read. Accepting a cluster must also cancel the stuck refunds for those payments, so no customer is paid twice (planned for the bulk accept in M3).

## D-18: The rubrics are Visa rules, and say so
**Date:** 27 Nov 2026
**Context:** Mastercard and other networks have different reason codes, stages and evidence rules. Applying Visa rules to them would give confident wrong answers.
**Decision:** Every dispute carries its card network from the processor event. Visa disputes are judged and labelled "Judged against Visa dispute rules"; Mastercard, Amex and Discover disputes are marked not supported yet and recommended for review by hand; an unknown network gets Visa rules with a note.
**Consequence:** Coverage is narrower but every answer the app gives is one it can stand behind. Dispute stages (pre-arbitration, arbitration fees) are recorded as deferred.

## D-19: Report the account ids Exhibita stores, and erase closed ones
**Date:** 29 Nov 2026
**Context:** Sharing the app by installation link asks whether it stores personal data. Exhibita stores Atlassian account ids, and nothing else about users: who acted in the audit log and the refund queue, who built a defense pack, and who ran a cluster action. Atlassian requires every app that stores personal data to report it through the personal data reporting API.
**Decision:** Declare that the app stores personal data. A weekly scheduled trigger (Atlassian's default reporting cycle) collects every stored account id with the time it was last stored, reports them with `privacy.reportPersonalData`, and replaces the ids of closed accounts with `closed-account`, keeping the record of what happened but not who did it. "Updated" accounts need nothing, because no names or emails are stored. Run checks on the setup page runs the same report, so it is verified live.
**Consequence:** A new scope, `report:personal-data`, which is a major version, so existing installs had to be upgraded. Storing a name or email later would need the "updated" case handled too.

## D-20: Missing data is never evidence for fighting
**Date:** 29 Nov 2026
**Context:** Review round 2 found two ways a dispute reached Fight on the absence of a fact: an unknown card network was judged by Visa rules and could pass the submit gate with only a note (amending D-18), and an empty cancellation field counted as proof a subscriber never cancelled.
**Decision:** A Fight on a network not confirmed as Visa becomes Investigate, with "Card network confirmed as Visa" as a blocker; Accept stands, because accepting is safe whatever the network. An empty cancellation field is recorded as "no cancellation on record", which no requirement accepts. In general, a collector emits an affirmative state only from a recorded fact.
**Consequence:** Fewer automatic Fights on thin data, and each one that remains rests on something recorded. Every synthetic dispute in tests and the validation suite now states its network.

## D-21: The panel shows each stage's real answer, and never holds one on screen
**Date:** 2 Dec 2026
**Context:** The film and judges need to see the checklist say Fight and Exhibita then say Accept, live. The record only holds its newest state, and the panel's request after each realtime event arrived after later stages had been saved, so the Fight in between was never shown. Holding it on screen, or replaying it, would have been a fake.
**Decision:** Each collection run keeps the evidence as it stood after every stage, beside the record. Events name their run and stage, and a light resolver evaluates exactly that stage, after the same permission check as every panel call. The panel shows a stage's answer as it arrives and ignores one older than what it already shows. The processor check reads the processor's view of the charges at its own stage. Nothing delays, holds or animates a state that the data does not show.
**Consequence:** The Fight moment lasts as long as the processor check really takes, well under a second on the demo data; the Checklist row keeps showing Fight beside Exhibita's Accept, which is what the film's settled hold and the testing steps rely on. One more stored entry per dispute, removed with the demo data.

**19 Dec 2026.** A completion or failure ends the preview immediately, including replies still in flight. While the panel reads the saved answer it shows that the result is being checked.

## D-22: One installation across Jira and Confluence
**Date:** 8 Dec 2026
**Context:** Exhibita was installed separately in Jira and in Confluence. Atlassian's MCP endpoint refuses to list tools for an app installed that way ("not allowed to expose its tools over the external MCP endpoint"), so a judge using the one-link install saw no MCP tools without a five-step workaround. A developer community thread showed an app that declares its compatibility (one installation across both products) listing its tools, and Atlassian staff there confirmed the error is unintended.
**Decision:** The manifest declares `app.compatibility` with Jira required and Confluence optional. Jira and Confluence become one installation with one app storage; the install dialog installs Jira and offers Confluence as a box to tick. Tried in staging first, then production: the two demo sites lost their separate Confluence installs and had Confluence connected to the Jira installation instead.
**Consequence:** MCP lists all six tools on a fresh install with no workaround. Setup, Confluence policies and defense packs work as before. The install step now says to tick Confluence. The change is one-way while installations exist, and the development environment keeps its old separate installs until they are removed.

## D-23: A bulk action does exactly what was reviewed
**Date:** 18 Dec 2026
**Context:** Regression testing after submission showed that a confirmation named one set of disputes while the server acted on whatever the cluster held by the time it ran. It also offered every dispute in a cluster for accepting, whatever Exhibita said about it, and let someone queue refunds or file the cost bug for disputes they cannot see in Jira.
**Decision:** Each dispute, the refund list and the cost figures carry a token made from what the page showed. The confirmation sends back the tokens it showed, and the server acts only where they still match; a new dispute is named and left alone, a changed one is skipped with the reason. Only disputes on a covered reason, with complete evidence and an Accept verdict, can be accepted together. The processor's live credit on the charge is read just before each one is accepted. Queueing refunds and filing the cost bug need someone who can see every dispute in the cluster; for anyone else the totals are shown as unavailable, never as zero.
**Consequence:** A dispute that arrives during a confirmation needs a second look, which is the point. People with partial access can still accept the disputes they can see.

## D-24: One rule for who a processor credit belongs to
**Date:** 18 Dec 2026
**Context:** The processor reports one refunded total per charge, while the merchant may hold several refunds on it. The evidence and the refund queue each worked out what was still owed in their own way, and both treated a part payment as either nothing or everything.
**Decision:** One pure function shares a credit out: refunds recorded as sent come first, whole refunds before parts, and the remainder is a part payment of the first one still short. The evidence and the queue both use it. A part payment, a credit nothing explains, and a charge the processor does not have each send the dispute to a person. A full credit is a defense only on the disputed charge and only when the processor's own date is before the dispute.
**Consequence:** The queue holds only what is still owed. Fewer disputes are decided automatically when money has partly moved; the demo verdicts are unchanged.

## D-25: Evidence is incomplete from the moment it is read again
**Date:** 18 Dec 2026
**Context:** Collecting again kept the last run's completed mark until the new one finished, so a failed or overlapping run could leave submission open on old evidence. A policy page that could not be read was treated as no policy.
**Decision:** A run marks the record incomplete before its first read. When two overlap, only the one that started last may save. Every source that cannot be read fails the run, policies included; only a page that no longer exists counts as no policy. Later public customer replies on a ticket are read from Jira as well as the recorded messages.
**Consequence:** An outage in Confluence blocks submission until evidence is collected again, which fits D-07. The panel says what failed and keeps the retry button.

## D-26: Claims move by compare-and-set, and a lost answer is never read as a failure
**Date:** 19 Dec 2026
**Context:** Stress testing failed one call at a time, including calls that took effect but whose answer was lost. A dispute could be dropped for good, because a second delivery saw another's claim and reported success. One dispute could get two work items, and a retried bulk action a second tracking item or cost bug.
**Decision:** The ledger row holds a dated marker, and every change to it is a compare-and-set on the marker last seen. A delivery that finds a pending claim asks the queue for the event again; it never reports success. Once a create request may have been sent, the claim is kept, and a takeover first searches for the work item by the dispute id, which is on it from creation. A worker overtaken while creating deletes its own duplicate. Tracking items and cost bugs record the intent first and carry a label for their incident, so a retry finds them. A record too large for a Jira property is mirrored without the raw payload; the stored copy stays whole.
A failed takeover restores the earlier claim and its order. If both the old item and the project have disappeared, a pending marker replaces the stale key so setup can report the wait. A retry that only finishes collection never recreates a deleted item.

**Consequence:** After a crash part way, a dispute can appear a few minutes late instead of never. A search index more than three minutes behind could still allow a duplicate.

## D-27: A person settles the refunds on hold
**Date:** 19 Dec 2026
**Context:** A proactive refund is put on hold when its customer disputes (D-23). Nothing said what happened next, so a won dispute left the customer owed and the refund stuck.
**Decision:** Once the disputes on an order have ended, the incident page offers to settle them, behind a confirmation checked against live statuses and the processor's credit. Won puts the refund back in the queue. Lost, for at least the refund's amount, cancels it. Won but already refunded by the processor cancels it. The rest are listed with what is still owed, and a person releases exactly that amount or cancels; if the amount cannot be worked out, only cancelling is offered. An incident stays on the page while it has refunds on hold.
**Consequence:** Nothing is released or cancelled because a status changed. Exhibita still never moves money.

## D-28: A dispute settles only what it covers, and only what can be checked
**Date:** 19 Dec 2026
**Context:** Accepting returns exactly the disputed amount, but it cancelled every refund owed on the payment, so a small dispute could cancel a larger refund. Amounts in different currencies were compared as numbers. Where the customer had written that a refund was promised, its absence from the records was used as a defense.
**Decision:** Accepting cancels only refunds the disputed amount covers in full, in the same currency. These go to a person: a refund larger than the dispute, amounts in different currencies, a promised refund with no record of it, a duplicate charge only partly refunded, and a disputed charge the processor has no record of. A cancelled refund keeps its recorded reason, or is shown as cancelled with none recorded.
**Consequence:** D-20's rule that Accept always stands no longer holds: it needs a supported network and reason, and money that can be checked. More mixed cases are Investigate. The demo verdicts are unchanged at 40 Accept, 12 Fight and 11 Investigate.

## D-29: What a person may see and do is checked where the answer leaves the app
**Date:** 19 Dec 2026
**Context:** The app reads Jira as itself, so evidence could quote the title of an incident or deploy the reader cannot open. Someone with view access could restart evidence collection, which blocks submission while it runs.
**Decision:** Every answer to the panel, the agent tools and the pack passes through one function that replaces titles the reader cannot see and keeps the key. Collecting again and building a pack need the same permission as working the dispute, and the panel says so.
**Consequence:** Two people can see the same evidence with different titles. The decision is the same for both.

## D-30: Setup and removal touch only what the demo made
**Date:** 19 Dec 2026
**Context:** Setup and removal trusted project, space and page keys, so something the user made later under a demo key could be deleted, and so could real work added to a demo project. Two tabs could run one step twice, demo messages still in the queue recreated disputes after removal, and one page Confluence would not let the app delete blocked removal for good.
**Decision:** A thing is the demo's only with proof: the id Jira or Confluence returned when setup created it or, if that answer was lost, this run's mark in its description. Setup and removal share one claim, and a message from an earlier run is dropped. Just before deleting a project or space, removal lists what it holds as the app and as the admin, because Jira and Confluence leave out what an account may not open without saying so. If it holds anything else, or the list is cut short, it is kept and only the demo's own items in it are deleted. A project goes to the Jira trash, not for good, when one account may not list it, or when it has an issue security scheme or Jira would not say. The space's home page is known by the id its create returned or, with none on record, by not having been written to since. Recorded work items and pages that were moved are looked up where they are now, and deleted there only with proof, otherwise named. A dispute that counts as the demo's only through its order counts only inside a project setup made: moved out, it stays with its record, and its ledger row follows it. A create that was never answered is found by its creator and dispute id, or by label, title and time together. Temporary errors are tried again; a final refusal is written down and passed over, so removal always finishes. Setup never publishes a workflow scheme draft it did not make, and the site's earlier evidence sources are restored.
**Consequence:** The closing message names what was kept, and what the admin must delete by hand. The app does not ask for the scope to delete single Confluence pages, so demo pages in a space that stays are listed, not deleted, and pages the released version may have found rather than made are listed for checking. A trashed project holds its key, so setting up again may use SUP2. An item added between the listing and the delete can still be lost, and so can whiteboards, databases, drafts, and pages or work items neither account can open; the confirmation says so.

## D-31: Who wrote a ticket message comes from Exhibita's own record
**Date:** 19 Dec 2026
**Context:** Whose ticket it was and who wrote each message came from an issue property that anyone who can edit the ticket can rewrite, so a complaint could be hidden or invented. Tickets opened after setup were never read, while the record said there were none.
**Decision:** Setup records each ticket it creates in the `support_tickets` table, and evidence is read from there. Any other ticket that names the exact order is read too, and the customer is whoever named the order in public from a portal account. Text nobody can attribute, and a recorded message Jira no longer returns, never support the case; where they could speak against it, a person decides. Any ticket naming the order stops the claim that the customer never complained.
**Consequence:** Editing a property, the reporter or a label changes nothing. Message text is still read live, so someone allowed to edit another person's comment can change what it says. Incidents and policies stay the word of the people who maintain them: an incident's effect and dates, and a policy's dates, are read from the incident and the page. Which refunds and charges an incident affected comes from app storage.

## D-32: Nothing a customer or the processor sends may outgrow Forge's limits
**Date:** 19 Dec 2026
**Context:** Long ticket threads pushed a stored entry over 240 KiB, unusual dispute ids made invalid storage keys, and large webhooks exceeded the queue's event size.
**Decision:** Collection progress is split into a small marker, one entry per stage and one for the finished evidence of each run. A record lists the earliest five and latest five messages of each kind and says how many more there are. An id with characters Forge refuses is stored by its fingerprint. A webhook over 90,000 bytes is queued without its original, keeping the size and SHA-256.
**Consequence:** A dispute always arrives and its collection can always finish, but the original of a very large webhook must be looked up at the processor.

## D-33: The evidence for a dispute is about its own charge
**Date:** 19 Dec 2026
**Context:** Refunds, incidents and duplicate payments were read per order, so a small refund, a refund on another charge, or a duplicate already refunded could concede a whole dispute. Extends D-20, D-24 and D-28.
**Decision:** The collector decides once, by state, whether a record is about the disputed charge. One on another charge neither concedes nor defends. A charge taken twice is owed back once: a refund of either half, or a lost or accepted dispute on the other half, means it is no longer owed. A dispute in another currency, for more than the charge took, or naming another order's charge goes to a person. A network with no checklist is named, not guessed, and a network code must match the checklist that answers it.
**Consequence:** Clustering, bulk accept and refund cancelling follow the same states without special cases. When both halves of a duplicate are disputed, one can be accepted in bulk and a person decides the other. Evidence stored before this has no charge on its refunds and is read as being about the disputed charge.

## D-34: One account per order, and each disputed amount is spent once
**Date:** 19 Dec 2026
**Context:** Stuck refunds, queued refunds and disputes on one order were judged alone and per incident, so one disputed amount could cancel several refunds, and two disputes could be accepted against one refund.
**Decision:** One pure module (`src/core/account.ts`) works out what is owed and what disputes returned, across incidents. A dispute settles only money owed on the charge it returns, in the same currency and in full. What it settled is written to `dispute_settlements` before anything is cancelled, and `queue_replaces` lets a stuck refund be replaced only once and cancels it before its replacement moves. Accepting, queueing and settling share one lock and read everything again inside it. A dispute whose stored evidence rests on a refund the records no longer show as owed is sent back for a new collection.
**Consequence:** The page, the action and the notes give one answer, and a run that stops part way is finished from what it recorded. Partial cover and refunds in two currencies go to a person. Two people acting at once take turns.

## D-35: Work that stops part way finishes by itself
**Date:** 19 Dec 2026
**Context:** A fresh install whose migration checkpoint was lost could never finish, and two migration runs at once passed the 25 schema changes Forge allows a minute. Intake reported success when evidence could not be read. Every record was read with its own storage request.
**Decision:** Every migration can be repeated (v009 and v010 were edited to allow it, with the same resulting tables), and a site that is up to date changes no tables. One migration run goes at a time; the others wait up to 15 seconds, and exactly one caller takes over from a run that died. Intake judges by the record that is left: while its evidence is incomplete it asks the queue for the event again, from 30 seconds up to 15 minutes apart, until Forge drops it after 24 hours. It stops when the evidence is too large to store, the work item is finished or deleted, or the demo was removed. Records are read 16 at a time, and one that cannot be read is an error, never "no record".
**Consequence:** A burst of disputes or a short outage heals without a person, perhaps some minutes late. After 24 hours a person uses "Collect evidence again". While tables are being made, a page may ask the user to try again in a minute. One unreadable record fails the whole page instead of leaving a dispute out.

## D-36: The submit gate looks at the evidence again
**Date:** 19 Dec 2026
**Context:** Evidence is collected on arrival and may be submitted days later, so a customer's denial or an approved refund recorded in between did not block submission. Evidence stored by an earlier version cannot contain what newer rules look for, and its absence read as "no problem". Extends D-07, D-12 and D-25.
**Decision:** A dispute may be submitted only when the stored evidence allows it, that evidence was collected under the current rules, and a fresh read of the same sources, which writes nothing, still allows it. Any error blocks. A finished collection stores the version of its rules (`COLLECTOR_VERSION`). A missing or older version makes the verdict "outdated", which takes away only submission and the defense pack. The gate answers within 20 seconds, because Atlassian's general limit for a function is 25; its page does not name workflow validators, so applying that limit here is our reading.
**Consequence:** Submitting takes as long as one collection's reads, and an outage in any source blocks it until the source recovers. After an upgrade, every Fight dispute must be collected again before it is submitted. Recommendations, clusters and bulk accept do not change. Raise the version whenever the collector starts recording something the rules rely on.

## D-37: The work item holds a fingerprint, not the record
**Date:** 19 Dec 2026
**Context:** Anyone who can open a work item can read its properties, and the full copy of the record held titles that D-29 hides, and the original webhook. Amends D-04, D-11 and D-26.
**Decision:** The property holds only the dispute id, the customer id, the collection time and a SHA-256 of the stored record. Full copies by earlier versions that match still count as verified. Every full copy, matching or not, is replaced at the next save or by the weekly job; one that differed leaves its own hash, which cannot match.
**Consequence:** Old copies keep their titles for up to a week, longer on a large site. The panel goes on reporting a copy that differed until the evidence is collected again. It no longer says the copy was edited, because a save that never reached Jira looks the same.

## D-38: No answer from part of the evidence, on any surface
**Date:** 19 Dec 2026
**Context:** The panel said "No answer yet" while the agent, MCP and the Command center reported Fight, Strong for the same dispute. Disputes answered in time turned overdue. A panel watching someone else's collection waited for ever when that run failed.
**Decision:** One pure function (`whatToShow` in `src/core/shown.ts`) decides what may be shown. While the evidence is not all read there is no recommendation, coverage or reason anywhere, the defense pack's refusal included, only one plain sentence. The panel's answers per stage during a run are the one exception. A submitted dispute waits for the network: it has no days left, is never overdue, and sorts last. A run that fails announces it if it is still the latest, and a panel ends only the run it started itself and reads the stored result after 60 seconds without news.
**Consequence:** `queue-summary` returns null for recommendation and coverage on such a dispute and counts it as `notAllRead`, so fight, accept and investigate no longer add up to the total. An Automation note written during collection says there is no answer yet, where before it could give a wrong one.

## D-39: The right to work a dispute is asked about that dispute
**Date:** 19 Dec 2026
**Context:** The panel checked the project named on the setup page, which can differ from the dispute's own. The submit gate removed cited titles from finished sentences, so an incident called "Duplicate charges" damaged the app's own words. Extends D-29.
**Decision:** "Collect evidence again", "Build the defense pack" and `canWork` ask Jira about the work item itself; actions on a cluster still ask about the disputes project. The gate judges the stored evidence with titles left out, so its message names keys only. The signal that a dispute arrived names nothing, because everyone with the page open hears it.
**Consequence:** Changing the project on the setup page neither gives nor takes away the right to work older disputes. The gate's message is the same for every reader. No rule may ever decide on a title.

## D-40: A link made on a ticket asks a person, and lists stay bounded
**Date:** 19 Dec 2026
**Context:** A ticket about the order could be linked to an incident while the record said none was linked. A customer with hundreds of equal charges made a record too large to save. Disputes on a network an earlier version did not know were stored as unknown.
**Decision:** An incident linked only through a ticket is listed as that. It is never a cause, never concedes a dispute and never joins a cluster; on a Charged twice dispute it sends a case that would otherwise be a Fight to a person, and a duplicate that is still unrefunded stays an Accept. Every charge on the disputed order is listed, and on other orders the nearest five in each state with a count of the rest. An unknown network is read again from the original event, in one place, when a record is loaded. Outside text is cut to one line of 255 characters only where it becomes a work item summary; ids are never rewritten.
**Consequence:** One link made by staff can hold a Charged twice dispute for review. An older dispute on a network with no checklist says so without a new collection, unless its original event was too large to keep.

## D-41: A lost answer during setup, removal or a pack is said, not guessed
**Date:** 19 Dec 2026
**Context:** Starting setup wrote its state without the claim its steps share, so a slow write could undo a removal. A test dispute whose queue answer was lost counted as never sent. A pack was recorded only after its page had been read back, so a retry made a second page. A collection still writing when removal swept its dispute left a record nothing would clear. The closing message of a removal existed only in an answer that could be lost. Extends D-25, D-26 and D-30.
**Decision:** Starting and resuming the demo hold the same claim as its steps. Only the queue's own failure leaves a test dispute on record as one that may still arrive, with its order held for up to an hour; any other failure forgets it and shows the reason. A pack's title is saved before its page is requested and the pack is recorded straight after; the link and the comment are best effort and reported in words. Building again for evidence that already has a pack returns that pack and fills in a missing address; a new page is made only when the old one is in the trash, or when neither the person nor the app can find it. If only the app can open it, the pack stands and the person is told to ask for access. If neither can and somebody else built it, the new pack carries a note that an earlier one may exist. A collection that finds its dispute removed deletes what it wrote; a 404 from Jira alone is never taken as proof of removal. Intake checks again, after storing a demo dispute, that its demo still exists, and otherwise deletes only what it made. The closing message is stored and shown on the setup page while no demo is set up.
**Consequence:** Pressing a setup button while another tab is working gives a plain message to try again. An id may be on record for a test dispute that never came. A pack whose address could not be read shows "Get the link to the pack" instead. A pack comment that failed is not posted later.

## D-42: Every queued refund follows the one account, whoever queued it
**Date:** 19 Dec 2026
**Context:** The released version could leave a refund payable after its customer disputed, queue more than was owed, or cancel a second refund without queueing one. A call could die between settling a refund and recording it. Settling every held refund in one call, or checking a long run of disputes that cannot be accepted, could run out of time and lose the result. Extends D-27, D-28 and D-34.
**Decision:** Every read works out, without writing, which queued refunds must be held or lowered and which cancelled ones nothing will pay. One confirmed button holds first and then lowers, under the money lock; a cancelled refund with nothing in its place is listed for a person to pay by hand, less what disputes on its charge returned or may still return. If that cannot be worked out it is listed in full, with a warning. A queued refund with no refund on record behind it, such as a second one queued for the same refund by another incident, is held, and a person can only take it out of the queue. The audit entry and note of a change are stored in the same statement as the change and cleared once written, so the next press writes what is missing. Held refunds are settled one at a time. Each call looks at up to six disputes or refunds and returns what it did and what is left, and the page calls again under the same confirmation. A work item Jira cannot find is remembered for seven days, only by confirmed actions, and the mark goes when it is found. A failed visibility check is an error, never "nothing you can see". No reason names another dispute. Adding missing links to the tracking item and the cost bug is its own confirmed action and changes nothing else.
**Consequence:** An upgraded site is put right by a person's press, not by a migration, and a refund that may have been paid another way is never queued again. A dispute or credit that changes between two calls stops the next one. An audit entry written late says so and names whoever pressed the button then. If comments cannot be read, a note may be posted twice rather than never. During a Jira outage the Incidents page shows an error with "Try again" instead of partial figures. The line for a refund paid by hand stays until the processor shows it as paid, because Exhibita cannot see a payment made another way.

## D-43: Every amount owed is paid once, where disputes, credits and the queue meet
**Date:** 19 Dec 2026
**Context:** The processor reports one refunded total per charge, so paying one incident's queued refund made another incident's unpaid refund on that charge look paid. A refund that was never queued stayed payable after its dispute was lost. An order disputed before queueing was never offered again after the dispute was won. A retry after a stopped run could cancel newly owed refunds without adding them to the queued amount. With a payment taken twice, the other half could be paid again. Amends D-24 and D-28, extends D-33.
**Decision:**
- Queueing a refund stores the charge's refunded total at that moment. Credit above it may have paid the queued refund or another one still short, so a refund counts as paid only if every way to share that credit agrees. Otherwise it goes to a person, with the most that may be owed, and one already queued is lowered to that. A refund nobody approved yet, and what a dispute already settled, are not in doubt.
- A lost dispute settles a refund it covers in full, like an accepted one, whether or not the refund was queued. Its incident stays on the page while that refund is open, and the same confirmed step cancels it, also when the refund was agreed after the evidence was collected. When every dispute on an order has ended, not all won, a refund they did not settle in full is listed with the most that is left of it.
- An order is left out of the refunds to queue only while a dispute on it is not won.
- A refund still queued is raised to the confirmed amount before anything is linked to it or cancelled. One on hold, cancelled or released, or with any credit on its charge since it was queued, is never raised.
- A dispute that rests on a payment taken twice, and asks for a missing credit (Visa 12.6.1 or 13.6), also pays back the refund of the other half.
**Consequence:** Refunds queued before this have no stored total and keep the old rule. An unclear credit blocks the order until the processor's total covers both refunds. A stop between raising a refund and linking it leaves one that the page offers to lower again. A dispute about the goods on one half leaves the refund of the other half alone. Nothing is cancelled without a person confirming.

## D-44: Hidden titles are left out of the evidence, not searched for in the answer
**Date:** 19 Dec 2026
**Context:** The panel, the agent tools and the defense pack replaced hidden titles in finished text. An incident called "Decisive" blanked the panel, and a page called "Refund Policy" damaged packs. Extends D-29 and D-39.
**Decision:** What the reader cannot open is worked out first, with one Jira check and one read of each cited page, and its title is replaced in the evidence before anything is judged or written. Exhibita's own words, ids and values are never searched. A pack's fingerprint still comes from the stored evidence. Work items are matched by id, or by the key that was asked for, so a moved one is still the same one. Confluence ends a page's address with its title, so a hidden page's address is cut after its id. Only Jira's refusal, or an item it does not find, means a person cannot see something: a check that could not be made is an error that asks to try again. Only titles are hidden: a phrase quoted from a ticket the reader cannot open is shown with its key and date, because the recommendation rests on it.
**Consequence:** Everyone gets the same recommendation and pack status. A hidden title that a customer typed in a message is not removed from the quote. A pack carries the titles and full addresses its builder could open, for anyone who can read the pack.

## D-45: Every surface says whether a dispute can be submitted, and why not, from the same functions
**Date:** 19 Dec 2026
**Context:** The agent called submitted and closed disputes ready. The gate said "3 of 3 required" was incomplete when only the card network was unknown. The panel and the Command center blamed findings when the network was the reason. Extends D-12, D-20 and D-38.
**Decision:** Pure functions in `src/core/shown.ts` decide where a dispute stands (open, submitted or closed), whether it can be submitted now, and the sentence that says why not. A network that is unknown or not supported comes before any finding, and the sentence for an unknown one says to send the event again with the card brand. While the evidence is not all read, the panel shows exhibits only, and the agent does not say whether an incident is linked. Nothing about submitting is said of a dispute that is submitted or closed, and the server refuses to build a pack for one. The queue tool counts unread disputes before a filter that cannot match them, says how many were left out, and refuses a recommendation it does not know. The panel puts each answer on screen only if it is the newest one asked for.
**Consequence:** The panel, the gate and `evaluate-rubric` give the same sentence. `evaluate-rubric` has the new fields `awaitingOutcome` and `closed`.

## D-46: Old stored data is put right once, where it is read or delivered again
**Date:** 19 Dec 2026
**Context:** Records from the released version, or stored before an order or card network was known, gave different answers on different surfaces, and some could never be repaired. The note that a refund is on hold was lost when the first delivery failed. Removal could not recognise its own items once their incident was gone, or a pack page whose create answer was lost. Extends D-25, D-30, D-35, D-36 and D-41.
**Decision:** Wording that changed is corrected as a record is loaded, never in the stored copy, so the work item's fingerprint still matches. A gap is filled only from proof: the order from the stored record, the ledger, the event or the disputed charge, in that order, and the charge, network, reason and network code from an authenticated event. A reason is never taken from an event about another network, and nothing already known is replaced. Every delivery ends in one function that makes the ledger row, the record and the work item's copy agree, also when two events name different orders, and a collection a person starts follows the same rule for orders. A work item is used for a dispute only if its stored record names that dispute or, with no record, the app created it and no other dispute holds it, because the property a search reads can be edited. A delivery is used up only when nothing it knows is missing from the record: one overtaken by another collection leaves that record exactly as it is and asks for the event again. Each delivery looks for the hold note among the dispute's newest 100 comments and posts it if it is missing. A note Jira refuses for a moment asks for the event again, and one it refuses for good is logged. Removal takes a stored cluster entry as the demo's only if its incident no longer exists and the audit log names one of its items for a demo incident, or, when the entry names no item, shows that every accept by that person within 10 seconds was for a demo incident. Entries of a demo removed earlier are cleared the same way after a new setup. Which setup an entry belongs to is read from when it was written, and the work items an earlier one names are never taken for the present demo's, because a rebuilt demo uses the same keys. An attempt to make a tracking work item or a cost bug records its incident's key, so it can still be matched once the incident is deleted. It looks for an unconfirmed pack page by its title and proves it by its text.
**Consequence:** Collecting again, or sending the event again, repairs such a dispute. A failed lookup leaves the record incomplete and submission blocked. The hold note may appear twice, and is missing only where Jira refuses it for good. An edit to the work item's copy made while a delivery is retried is written over; decisions never rest on that copy. The page data keeps two empty fields for one release, so that a page left open from the released version does not go blank.

## D-47: What is confirmed on an incident is what is done, said and recorded
**Date:** 19 Dec 2026
**Context:** Correcting the refund queue checked no token, so it also changed refunds that became wrong after the confirmation opened. The audit log recorded a queueing for every press, also one that only cancelled or corrected something. An incident with a dispute that could not be read said that all its disputes were closed. Extends D-23 and D-42.
**Decision:** The corrections to the queue have their own token, checked before anything changes, returned for what is left after each call, and part of the first run's token. Every step returns what it really did, and the page's message and the audit entry are both made from that. Every run that changes refunds writes its own entry, made from its result, before the action is marked done, so a failed audit write leaves the button to finish it. Before many refunds are queued or cancelled in one go, an entry whose action ends in `-started` says what is about to be done and by whom. The tracking work item and the cost bug are recorded by key. The Incidents tab says how many disputes the user can see are not counted, and the card says how many are on its orders. While one of them is open, also one the user cannot see, the card says only that no dispute is left to accept together. Refunds in doubt are named apart, as the most that may be owed. One rule, used by the page and by the queue run, says whether a queued refund can still be raised: not when it is on hold, released, cancelled, credited since or in another currency. What is agreed after that is listed to pay by hand, before anything is confirmed. A dispute whose work item Jira has not made yet also keeps its incident from looking closed.
**Consequence:** A change that arrives during a run waits for a second confirmation. With nothing left to correct no token is needed, so a retry after a lost answer still finishes. A hidden dispute is never counted or named, so the cost bug confirmation cannot warn about one the user cannot see. An order can be in the queue and in the list to pay by hand, with the two amounts adding up to what is owed. A `-started` entry with no result after it means the run stopped, or its result could not be written.

## D-48: One table says what each recorded state means for a Fight
**Date:** 19 Dec 2026
**Context:** Nine ways were found to lose or misread a fact: the reason code did not ask for it, another item was cited first, its date was missing, or it was about another charge. Each rule knew only its own states, so a new or rare state was dropped without a word. A duplicate charge that was only partly refunded could be shown as Fight.
**Decision:** `src/core/rubric/meaning.ts` gives every state of every evidence type one meaning: it helps, helps only if dated before the dispute, shows the customer is right, needs a person, is only for the checklist, is said against us, is over, or is context. The checklist and the challenge both read it. Every state marked for a person is raised whatever the reason, and a state missing from the table counts as one. "Over" means nothing can be owed by it here, so it is the same as no record: a closed refund on another charge, or a cancelled refund on a charge the processor had refunded in full before the dispute. On "Credit not processed" a person still checks which charge was meant. Proof counts only with a date: the delivery dates the delivery, its signature and the description check, and an incident's extra charge is over only when the processor shows it was back before the dispute arrived. Such a fact stops a Fight, not an Accept, except where accepting could return the wrong amount (D-28).
**Consequence:** More disputes go to a person where a refund on the disputed charge was requested, cancelled, replaced, paid late or has no date. Proven disputes are no longer blocked by a closed refund on another charge. A cancelled-subscription dispute no longer shows the refund policy as the cancellation terms. `COLLECTOR_VERSION` is 4, so a Fight must be collected again before it is submitted (D-36). Stored refunds on another charge are read in today's terms, so they do not change its recommendation meanwhile. The demo verdicts stay at 40 Accept, 12 Fight and 11 Investigate.

## D-49: The decision is compared with a second model of the spec
**Date:** 19 Dec 2026
**Context:** Tests written next to the code share its blind spots.
**Decision:** `test/support/spec-model.ts` answers Fight, Accept or Investigate from the source records. It is written from `docs/SPEC.md` alone and quotes the sentence that decides each case. A test requires it to agree with the code on 5,000 seeded random disputes, with more or others through `SPEC_MODEL_CASES` and `SPEC_MODEL_SEED`, and checks that every quoted sentence still stands in the spec and that the model imports only types.
**Consequence:** There is no list of accepted differences. Each one is settled in the code, the model or the spec. Rewording a quoted sentence fails the test until the model is read again.

## D-50: Reads and writes do not grow with the number of incidents
**Date:** 19 Dec 2026
**Context:** The Incidents page and the agent's related-disputes answer read every incident on its own, so 300 incidents cost about 2,400 SQL requests at once, against a documented limit of 150 a second. A renamed disputes project cost one write per dispute before any confirmed work, and every deleted work item was looked up singly on every load. A work item Jira said it could not return just now was treated as deleted or hidden. Extends D-06, D-26 and D-42.
**Decision:** What is kept per incident is read once for all incidents, and a question about one dispute builds one cluster. Changed keys and missing orders are written 200 rows per statement, each key still checked against its old value. A work item Jira lists under `issueErrors` is asked for once more on its own, and if Jira still cannot return it the read fails as "could not check just now". Only an absent work item or a 404 means deleted or hidden. At most 100 work items are looked up singly in one call, and only confirmed actions remember the ones that are gone.
**Consequence:** While Jira cannot return one dispute, the queue and the Incidents page show an error, not figures without it. After a mass deletion each confirmed action clears up to 100. A dispute not asked about yet counts as unknown, so a person decides.

## D-51: Each charge has one balance, and only a real settlement changes it
**Date:** 19 Dec 2026
**Context:** The processor reports one refunded total per charge. Which refund that total had paid was worked out again on every read, from states that Exhibita's own actions change. Four review rounds each found a new way for an amount still owed to drop out of the queue, or for two queued refunds to add up to more than was left. Amends D-34, D-42 and D-43, and extends D-33.
**Decision:**
- **One balance per charge** (`src/core/account.ts`): what was agreed, less what the processor returned, less what disputes and people settled. Queueing, holding, lowering and cancelling are in none of these, so they never change what is left.
- **Everything payable on a charge fits in what is left.** Refunds that were not queued claim it first, then queued ones that are surely owed, then those in doubt. One that does not fit goes on hold for a person with the reason, where D-43 lowered it. Every "up to" amount is capped by the balance, and what is left and not payable is named for a person.
- **A credit's share is stored once it was used.** Queueing a refund records how much of the credit was counted for it, and a settlement records what it paid, so neither is worked out again.
- **The two halves of a payment an incident took twice are one payment.** Once money went back on one half, a refund of the other is neither offered nor kept payable, and a person decides, because it may have been for returned goods.
- **A settlement counts only while its dispute returned the money.** One whose dispute is now won does not count. One with no recorded payer, from the released version, counts for no more than the disputes on its charge returned. The difference is listed for a person and never queued by itself.
- **What a settlement cancels is stored with its audit entry and note** in the same statement, as for queued refunds (D-42).
- **Sharing out the processor's credit uses the same answer** to which settlements count. What a settlement no longer pays for can be paid again, and credit since then counts there first. For that, the processor's total is stored with each settlement.
- **What a person was asked to pay by hand is never paid by the queue instead.** A credit that would lower a queued refund puts it on hold when its charge also has money listed for paying by hand, and no release is for more than is left on the charge.
- **A released refund goes back on hold when a dispute weighed at its release changed since** (extends D-27): one that is open again, or that returned money that cannot be counted.
- **A queued refund takes over the refund it replaced**, even one a dispute had settled before, so the original is always cancelled and the amount is named once.
- **Every charge keeps its own balance, also under one refund queued for several.** Such a refund is the sum of its parts, one per charge, worked out from the refunds it replaced and their stored credit. What can be paid, held, lowered, cancelled or released is worked out per part. A settlement on several charges is shared by the charges its dispute returned, and written per charge in the same statement.
- **Nobody is owed more on a charge than the charge.** A refund recorded twice with no room left is listed for a person.
- **What is left is always somewhere a person can see:** payable, on hold, or listed to pay by hand. A listed amount is in doubt while a queued refund on the same charge waits to be lowered, and the page says to correct the refund queue first.
- **A dispute that only names an order counts there as returned money nobody can place.** A refund released after it was won goes back on hold when it is lost after all.
- **A retry keeps the amount the person reviewed.** For a refund spanning charges or a row already reduced, the settlement records the remaining limit in the same insert as the payment and any charge shares. A retry between that insert and the queue update reads the limit. A later Won outcome stops that payer's limit from counting. Earlier rows without a limit remain readable.
- **Older queue entries can identify a replacement through the cancellation note.** A dispute's settlement of that entry counts before the remaining processor credit is shared. Cancelling an entry with no identifiable replacements gives up no debt on a charge. Money omitted by an earlier queue remains visible, including when another refund was recorded in a different currency.
- **Two refunds for a payment taken twice compete for the same money.** When both halves together exceed what is owed, prefer money already returned, then queued, then held or cancelled. Charge id breaks ties. The other refund goes to a person. A dispute can cover the other half even if it also names another order. Certain obligations take priority when an earlier decision is reversed.
- **Every incident retains its own refund links.** Collection and the challenge use those links to check both the charge and the amount. Bulk acceptance checks the live balance again, including when the earlier version cancelled a refund and the dispute outcome was later corrected.

A refund is put in the queue as held if its order has a dispute at that moment, in the same statement. A run that stops before it looks for disputed refunds leaves none of them payable.
**Consequence:** More refunds in doubt wait for a person, and cancelling one does not take money from another. A dispute that covers one part of a refund queued for several charges is not accepted in bulk. For older links, only a known settlement can reduce the charge balance. A dispute that changes from won to a status that says neither won nor lost is not noticed after a release, because the outcome at release is not stored. A test applies every one of the app's own writes and requires that what is left does not move, and random stories over several orders, incidents and currencies check the same against a separate count.

**19 Dec 2026.** An older cancellation without a named payer cannot take a return away from an established debt on the other half of the same duplicate payment. If a person confirmed a cancellation and the decision was saved before a queue write failed, a retry finishes cancelling that row once any open dispute is resolved. Other refunds keep their own balances.

## D-52: A Jira key is not an identity
**Date:** 19 Dec 2026
**Context:** After a move, a work item's old key keeps answering with the moved work item, and a project made again under the same key reuses its numbers. Removing a second demo could therefore delete a person's work item for good, and a resumed setup could write to one. The row of a deleted dispute also stays in the ledger, and its key can belong to another dispute later. Extends D-30.
**Decision:** Before removal deletes a work item by a stored, listed or logged key, it looks the key up, acts only on what it can tie to the demo, deletes by numeric id and checks that id afterwards. Setup records the id of each work item it makes and writes by id, and uses its projects by id. A key known only from the ledger counts as the demo's only if the work item there holds a demo dispute, and the dispute queue lists each work item once. A dispute that arrives late in a removal is looked for before the last step as well, and the stored records are swept again when one is found. What a work item says of itself proves nothing, because anyone can write it: only the stored record, or the app being known as its creator, does. A pack page whose title was kept when it was sent for a demo dispute is the demo's.

Elsewhere, a ledger row's key is used only when the stored record of the work item it leads to names that dispute. A row whose key leads elsewhere counts as a deleted work item: its outcome is unknown, and a person decides. Copies of the record, notes, transitions, links and deletions go by id.

Each other kind of work item is proven by something a move does not change and a reused key does not bring along. An incident carries the incident property. A deploy is named by id in the incident's own "is caused by" link. A cost bug or tracking item has the id stored when it was made. A ticket of an earlier demo was made by the app, holds no dispute, and has the recorded key or title. One that fails its proof counts as deleted. An old ledger row does not take a new work item away from its dispute: the copy written when the item was made decides.

One dispute has one work item, in whichever project it is. The search for one already made covers every project, so a lost answer does not lead to a second one after the disputes project was changed or the item was moved. One that is found stays where it is and is used, with the same proof as before. The project in the settings is needed only to make a new one. A worker whose answer came late compares work items by id before it deletes its own as a duplicate.
A temporary failure while reading the winner or deleting a duplicate carries the second item's id and key into the next delivery. The worker checks again before deleting. If the winner has disappeared, the surviving item can be recovered by id even before search finds it. A removed demo never takes that recovery path. A permanent refusal to delete can leave a duplicate in Jira. The ledger still identifies the active item.

**Consequence:** Somebody's own work item is neither deleted, written to nor named as the demo's. Setup states saved before this have no ids, so there the current key, title, creator or stored dispute must prove it. Setup cannot resume once something it still has to write to was deleted; it says to remove the demo data and set it up again. When Jira will not say who the app is, removal may keep a project and name what it holds. An incident without the incident property has no card, because Exhibita has no record of its harm. A cost bug or tracking item from an earlier version has no stored id, so its missing links are given up.

**19 Dec 2026.** If an app-created item names a different dispute, only the original numeric id can establish it belongs to this one. A conflicting old receipt with only a key can outlive the project. To recover a lost create reply in that case, the matching item must have been made since the recorded create attempt began.

## D-53: What somebody who cannot see a dispute may learn of it
**Date:** 19 Dec 2026
**Context:** A card's totals were withheld only for hidden disputes in its cluster or behind a held or open refund. One whose evidence was part read still moved the totals, put its order on the page and let the person queue refunds for the whole incident. The note of a cancelled refund named the other dispute, and the live signal carried a work item id to every open page. Extends D-39, D-42 and D-47.
**Decision:**
- **Every dispute that moves a figure, list or action of a card is worked out in one place, by order, whatever state it is in.** With one of them hidden, totals and lists are withheld and actions on the whole incident are refused. Cards are ordered by what the reader can see. Whether any dispute was accepted, and when, is withheld with the totals. The page, the agent and the buttons use one check of what a person can see, which also follows work items that were moved.
- **Somebody who sees neither an incident nor a dispute behind it is answered as if it did not exist**, by the page and by every action.
- **No note names another dispute.** It says only how the refund was settled. The reason in SQL keeps the key, and stored notes are corrected when a record is loaded.
- **The live signal carries a random value per dispute**, given only to people who can see that dispute.
- **The agent counts unread disputes as the page does:** only those the person can see.
- **Changes to the setup are in the audit log**, with the settings before and after.
**Consequence:** More people get a withheld card. Two things can still show: a card may say that a dispute is left, and a visible dispute on the same order as a hidden one goes to a person, with a reason that names nobody, because accepting both could pay twice. A panel left open across the upgrade hears no live progress until it is reloaded, and still updates by polling. docs/PRIVACY.md now says that the original event is kept whole, and that no button erases the record of one real dispute.

## D-54: What a part refund, a late message and an old pack prove
**Date:** 19 Dec 2026
**Context:** A charge that was half refunded before the dispute was used to fight a dispute of the other half, because only the two amounts were compared. A customer who confirmed receipt after disputing made a proven Fight impossible to submit, and nothing could clear it. Amounts in some currencies were shown 100 times too large, also in the defense pack. Amends D-24, D-28, D-44, D-46 and D-48, and extends D-25.
**Decision:**
- **A part of a charge is never assumed to be the same part** (`src/core/rubric/part.ts`). A refund defends only when the whole charge went back before the dispute, in one refund or several. Otherwise the rest of the checklist decides, and on Credit not processed a person does. The same holds the other way: a refund still owed on a charge that is only partly disputed goes to a person, except on Charged twice and Credit not processed, which ask for that credit.
- **Evidence from after the dispute blocks only what rests on it.** It stops a Fight only when a required item rests on it. Otherwise it is a note in the panel and the pack, and evidence from before the dispute is cited first. States that only say there is nothing against us have their own meaning, and their date never counts. What a customer writes against the merchant still counts, whatever its date.
- **What is cited for a requirement has one order:** what is on record for the disputed charge before a refund on another one, then what still says something before what is over, then earlier proof before later proof.
- **When a full credit answers the dispute, it is the only required item.** Every other item is supporting, met or not, and the pack marks it so. Coverage then reads 1 of 1.
- **Amounts in another currency are never shown or compared as the dispute's.** The finding names the currencies instead.
- **Currency decimals come from the processor's published list** (`src/core/money.ts`), not from the language runtime.
- **Times and the site address are read like any other source.** Times from Jira and Confluence become UTC where they are read, and a failed address read fails the run. Each collection and submission check reads the current site address once. Forge can reuse a process across sites. On evidence from the released collector, the reader hides restricted titles first and shows Jira and Confluence links relative to the current site. Stored records and existing pack pages stay unchanged.
- **A pack matches the evidence as it was stored or as it is read today**, and a new pack's fingerprint comes from the record as stored.
**Consequence:** More part-amount disputes go to a person, and some can no longer be accepted in bulk. The collector version is 5, so every Fight must be collected again before it is submitted. The currency list has to be checked when the processor changes it.

## D-55: A page says only what it knows of each read and action
**Date:** 19 Dec 2026
**Context:** One error variable served several reads and actions. A failed incidents read hid the dispute queue, a later button press turned the setup page into an endless spinner and lost a new webhook secret, and a setup that was cut off offered no way on. Extends D-26 and D-41.
**Decision:**
- **Each read and each action has its own state** (`src/frontend/asked.tsx`). A read keeps its last answer and its own error, with its own Try again. An action reports only on itself and ignores a second press while it runs. A full-page error is shown only when nothing could be read, and an empty state never stands over a failed read without saying so.
- **No answer is not a refusal.** Where the stored state can tell what happened, the page reads it first. Otherwise it says the work may have been done, and what to press next. "Could not" is used only when the server refused or the stored state shows that it was not done.
- **A webhook secret leaves the screen before its replacement is asked for.** If the replacement fails, the page says that neither can be shown and to create another.
- **A setup that was cut off can be resumed or removed.** The server refuses a removal while a setup step holds the claim, or while setup is running and started or finished a step in the last 15 seconds. Nothing is changed then, and the page says that setup is still running.
- **Saving the settings and reading them wait for each other**, so neither puts back an older value.
- **One function says how a deadline reads** (`src/core/queue.ts`). Days are counted between UTC dates, and overdue compares exact moments. "Due this week" leaves out overdue disputes, which have their own figure.
- **Deadline totals use the same cutoff everywhere.** A queue filtered by days keeps overdue disputes and unreadable deadlines visible. The tool separates counts and money for upcoming, overdue and unknown deadlines before limiting the returned list to 25. Only the upcoming group answers how much is due this week.
- **The current dispute belongs in the incident total.** Exclude it when counting other disputes by current status. Withhold this breakdown whenever the incident totals are withheld. An earlier bulk action describes only the disputes accepted at that time.
**Consequence:** A lost answer can cost one more secret replacement, never a dead secret in the processor. A replacement made in another tab cannot be noticed. A running setup cannot be stopped from another tab. After its page is closed a removal waits up to 15 seconds, or up to a minute if a step was cut off. The agent's `dueWithinDays` filter still includes overdue disputes.

**19 Dec 2026.** The open queue asks the server when a deadline will next pass or the UTC day will change. Include dated rows beyond the first 15 that the reader may see. Refresh on that schedule and offer a retry if the read fails.

## D-56: What the app has recorded against the merchant is never dropped
**Date:** 19 Dec 2026
**Context:** The impact table names an incident by the key it had when the record was written, and collection matched that key against the incidents project as listed now. An incident that was moved, deleted, or renamed with its project dropped out without a word. An Accept became a Fight, the submit gate let it through, and the evidence said that no incident was linked. Extends D-25, D-31 and D-52.
**Decision:**
- **A recorded key missing from the list is looked up by itself.** If the work item carries the incident property, it keeps its full effect under its current key.
- **Otherwise it is a recorded link whose effect is unknown.** A person decides, the gate refuses and says why, and the incident is never named as a cause. A temporary error fails the collection.
- **Evidence shows the current key and keeps the recorded one.** The Incidents page, the impact table and the refund queue go on using the recorded key, so a moved incident keeps one card with the same figures.
- **A ticket caused by a work item outside the incidents project** counts if that item is an incident or if Exhibita cannot open it. It asks a person and is never a cause.
- **A source project that answers 404 is gone, and nothing is searched by its old key.** Without the incidents project, each recorded incident is looked up by itself and other disputes are judged as before; the evidence says that others could not be looked for. Without the support project, a person decides every dispute with a known order, because no complaint may be claimed from a list nobody could read. A rate limit or server error still fails the collection.
- **An empty search does not establish that the project exists.** Search by numeric project id. When the final page is empty or the search spans several pages, check the project id again. This costs one additional read per such search. A missing or changed id means the search is unverified, even if an earlier page returned work items. A key change that keeps the id is safe.
- **What is on record for the disputed charge is always read,** whichever order the charge is on.
**Consequence:** Each recorded key or outside link that is not in the list costs one request per collection. A dispute whose incident was deleted cannot be submitted through Exhibita; the finding says to accept it or to answer in the processor's portal. A ticket caused by a work item Exhibita cannot open now stops a Fight until access is given or the link is removed.

## D-57: An answer that is not complete says so
**Date:** 19 Dec 2026
**Context:** The agent said that no incident was linked when several disputes were recorded against one whose work item was gone. The queue left out an open dispute whose record could not be saved. The webhook called an updated or closed dispute "not a dispute event". Extends D-38, D-52, D-53 and D-56.
**Decision:**
- **What is on record is never denied.** When an incident recorded for a dispute and others can no longer be read, the agent says that they are tied to one and that what it did is not known. It names only disputes the person can see, gives no totals, and does not name the incident, because the key of a deleted one can lead to somebody's own work item.
- **An open dispute with no stored record is in the queue,** with Jira's due date, no amount and no recommendation. It counts as not all read, and its amount is said to be missing from the money at stake.
- **A sentence for an empty answer says what was looked at,** not that nothing exists.
- **The webhook says that it takes in only `charge.dispute.created`,** and other dispute events are noted in the log.
- **A total says what it leaves out.** Money at stake is "nothing" only when there is no dispute. Otherwise it names how many amounts are not known. An incident's card and the agent say when a dispute on record for it is not counted yet, and the agent says when a dispute has other incidents with a card.
- **Hidden disputes are told of only in the field made for it,** never in a sentence.
**Consequence:** The agent can answer that disputes are related without naming an incident. A queue row can have no amount, and the queue then costs one more request. Outcomes and new deadlines sent by webhook are still not recorded.

## D-58: Removal deletes a project only when everything in it is accounted for
**Date:** 19 Dec 2026
**Context:** Jira's search leaves out archived work items, so a project could be deleted for good with a person's archived work item in it. The closing message said that records stay where an older version had already deleted them. Removing the demo could delete the disputes project the settings name, and later disputes were accepted and then dropped. Extends D-30 and D-52.
**Decision:**
- **Every work item number the search did not list is read,** as the admin and as the app, up to the highest known number and on until 400 in a row lead to nothing. If a read is refused, or more than 4,000 numbers would have to be read, the project goes to the Jira trash and the message says why.
- **Each kept item is a dispute, a work item or unclear,** and each sentence of the closing message covers only the items it is true of. A dispute without a stored record is named, with what to do.
- **A missing disputes project is said everywhere.** The setting is not changed. The setup page warns for as long as the project does not exist, and the webhook answers 503, so that the processor sends the dispute again.
- **A demo never takes over a work item older than its own setup.** Setup notes how many older ones are in the project.
- **A key that setup may still use cannot be saved as the disputes project,** and setup never picks the configured one for its own data.
- **Removal checks the project id and its current and former keys again before deletion.** A rename during an interrupted removal must not hide archived items. If Jira permanently refuses the identity and search requests, removal records the uncertainty and can finish.
- **The closing message uses the latest known state.** It distinguishes kept disputes with records from other work items. Setup names pending real disputes immediately if their project is missing and after an hour without progress otherwise. A demo dispute needs a creation time at or after the start of the current run to identify an unrecorded work item.
- **The confirmation warns about gaps in the archive.** The owner chose to keep the immediate reset for a project that passes the checks. Moving such a project to the trash could reserve its key and prevent setup from starting again.

**Consequence:** Each real webhook costs one more Jira request. Beyond the highest known number, an archived item after 400 consecutive unused numbers can be missed and permanently deleted. Check the archive and move such items first. Confluence drafts cannot be listed, so the confirmation names them as an exception.

**19 Dec 2026.** The confirmation identifies the setup the admin saw, using its start time for older setups. Each removal step checks it before and after claiming the work. A page without that identity or for another setup must reload and get fresh confirmation.

## D-59: A customer's message confirms something only when it plainly says so
**Date:** 19 Dec 2026
**Context:** Reviews kept finding sentences that the phrase list read as their opposite, such as "Tracking says it arrived. It did not." Adding phrases never ended it. Extends D-02, D-20 and D-31.
**Decision:**
- **A confirmation has one positive test.** A receipt or refund is confirmed only when the whole sentence, and what follows it, plainly says so about this order in the customer's own words. Anything else is not a confirmation.
- **What speaks against the merchant is kept in doubt.** It is dropped only when the text plainly says the opposite or speaks of something else. A doubtful negation never confirms, and with a verb of receiving it is a denial.
- **Quoted lines confirm nothing,** but a denial in them is kept.
- **A portal account is the customer only if it named the order itself,** in public, on that ticket. What anyone else says against the merchant goes to a person as an unattributed message.
- **A policy version whose date is missing or cannot be read is not taken to be in force.** The finding says which date to correct, and the dispute goes to a person until then.
- **Both reading rules are checked by generated messages** whose meaning is known from how they were made.
- **A reply can answer an earlier claim.** Repeated short answers are read iteratively. A denial of a delivery claim, an empty box, missing contents or a wrong destination prevents an unsupported confirmation. Wishes, instructions and comments about having no problems do not deny receipt.
- **The subject and author have to match.** An earlier reference to an email, card or different order can rule out a confirmation. Quoted mail cannot establish the speaker's identity. An exact order number followed by a colon can introduce a reply.
- **A denial about a separately named order stays with it.** A simple reference to a previous or other order is set aside only alongside a clear confirmation naming this order. Shared or ambiguous denials still count. Evidence collected before reader version 7 must be collected again before submission.

**Consequence:** Some true confirmations are lost, such as a bare "Received, thanks", which costs a supporting item only. Some harmless sentences go to a person. A few ways to say that something is missing, such as "My package is MIA", are not recognised, but none of them is read as a confirmation. Evidence collected under the old rules has to be collected again.

## D-60: Treat the refund tracking ticket as a record of the review

Jira can create the tracking ticket before the queue write succeeds. Once the queue exists, a new dispute, processor credit or manual decision can still change what is owed.

Label the original totals in the title. Do not put a sample payment list or a claim that cancellation succeeded in the ticket. Direct the reader to check the current queue, disputes and processor credits. Keep the references and amounts needed to investigate exceptions, with a warning to verify the balance. Existing tickets retain their original text.

## D-61: Give service project roles their own setup call

A project create and the reads and writes needed for service roles shared one 25-second invocation. Two live setup runs stopped during project creation. The logs did not identify the slow call.

Save the id returned by Jira before assigning roles. On the next setup call, check that the same key still names the recorded id. Stop if the project is missing or has been replaced. Keep the same eleven steps, ownership checks and one-minute claim. A delay can mean another tab is working or the previous request ended before releasing its claim.

## D-62: Continue a timed-out project step once in the same demo

Even with role assignment in a separate request, creating a service project can take longer than the 25 seconds Forge allows. The project may already exist when the page loses the reply.

After a project step times out at 25 seconds, read the saved progress. Continue automatically once per press only if the same demo is still running on the same project step and removal has not begun. Use the ordinary step claim and ownership checks. Check the run again under the claim so a delayed request cannot advance a replacement demo. Keep manual resume for a second timeout and stop on other failures. Never replay the start or removal actions automatically.
