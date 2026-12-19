# Architecture

Exhibita is a single Forge app. Its decisions come from deterministic, unit-tested code. Rovo sits on top to explain and challenge those decisions in chat, in Jira Automation, and through MCP.

This page describes what is built as of review round 2 (29 Nov 2026), updated for the 18 Dec 2026 changes (D-23 to D-25). See [SPEC.md](SPEC.md) for behaviour and [DECISIONS.md](DECISIONS.md) for why.

![Exhibita architecture: a signed webhook feeds intake, a deterministic core decides from live evidence, people act in the panel, the submit gate, the defense pack and the Exhibita page, and Rovo explains on top, read-only](architecture.svg)

A larger PNG for slides is [architecture.png](architecture.png).

## 1. Principles

1. **Deterministic core, AI on top.** Forge backends cannot call a Rovo agent and read its answer. Rovo is involved in exactly three ways: Jira Automation's "Use Rovo agent" step, the user chatting with the agent, and `rovo.open()` from the UI, which opens chat with a prefilled prompt. So every decision lives in tested code.
2. **One source of truth per dispute.** The dispute record and its evidence live in Forge app storage under `record:{issueId}`, which only the app can write (D-11). A small copy in the issue property `exhibita` serves JQL and display: the dispute and customer ids, when the evidence was collected, and a SHA-256 of the stored record. It holds no evidence, titles or webhook payload, because anyone who can open the work item can read it, and it is never trusted, because anyone who can edit the work item can rewrite it. The panel, the validator and the agent actions read the stored record, and the panel and the agent flag a copy that differs. Full copies left by earlier versions still count as matching; they are replaced at the next save, or by the weekly job. Other app storage keys: `progress:{issueId}` (which collection run is the latest), `progress:{issueId}:{stage}` (the evidence after each of its stages, for the panel's per-stage answers; losing one never stops a run), `progress:{issueId}:final:{run}` (the record the latest run finished with, so an older run it overtook can put it back), `pack:{issueId}` (the defense pack's page, title, fingerprint and builder), `pack:{issueId}:sent` (the title of a page being made, so a retry finds it when Confluence's answer was lost), `last-demo-removal` (the closing message of the last demo removal, shown while no demo is set up), `copies:small` (how far the weekly job has got through older full copies), and `cluster:{incidentId}:{action}` (one record per bulk action, so two finishing together cannot overwrite each other; an older shared `cluster:{incidentId}` record is still read). Packs and cluster records hold account ids and are covered by the weekly privacy report. The merchant's payment records, Exhibita's own record of the support tickets it created, the dispute ledger and the audit log live in Forge SQL. Configuration and setup state live in Forge KVS.
3. **Agent tools are read-only.** Actions use `actionVerb: GET`, return well under 1 MB and finish in under 15 seconds. Jira Automation only runs GET actions. Anything that changes state is a button with human confirmation.
4. **Long work is split into bounded pieces.** Intake runs on a queue. Evidence is collected one source at a time, the record is saved after each, and a Realtime event tells the open panel to refresh. Everyone with a panel open receives those events, so they carry a random value per dispute, which only its readers are given, and no work item. The setup wizard is driven from the admin's browser one bounded resolver call at a time, with state saved after every create, so a failure resumes where it stopped (D-13). Clustering at scale and pack building are planned as async events.
5. **An unread source is never an empty source.** A record that is still being collected, or where a source failed, is shown as incomplete and cannot be submitted. `whatToShow` in `src/core/shown.ts` decides this for the agent tools, the queue and the pages, so none of them gives a recommendation, coverage or reason for it. A failed run announces a last `failed` stage if it is still the latest. The record is incomplete from the moment a run starts reading, not from when it fails (D-25).
6. **Graceful degradation.** No dependency on Teamwork Graph, Rovo or Assets is allowed to break the core flow.
7. **Free tier.** No paid AI. Forge SQL compute on the free tier is small, so inserts are batched `INSERT IGNORE`, queries are lean, and nothing polls in the background.

## 2. Security and trust boundaries

| Boundary | What is enforced |
|---|---|
| Webhook | Stripe-style signature: `t=<unix time>,v1=<HMAC-SHA256 of "t.body">` in `x-exhibita-signature` or `stripe-signature`, made with the webhook secret. Requests outside a five-minute window are refused. The secret never travels with a request (D-16) |
| Duplicate delivery | The consumer claims each dispute id with an atomic insert into the SQL `disputes` ledger before creating anything. A claim left pending by a crash is taken over after one minute, or three once a work item may have been created (D-15, D-26). When no disputes project exists, a pending claim lets the setup page name disputes that still need work items. A work item found by its editable issue property, or named by the ledger, is used only if its stored record names this dispute or, when it has no record, the app created it, not as part of the demo's setup, and the ledger has it for no other dispute (`src/lib/dispute-item.ts`). The search covers every project, because the disputes project setting may have changed or the work item may have been moved since it was made; it stays where it is. A new demo excludes work items from before its setup. A failed delivery restores the claim it took over, except that a missing project and a vanished work item leave a visible pending claim. A late delivery retries a failed duplicate check by item id. If the winner vanished, it can recover the survivor while the run is current. |
| End of a delivery | Every delivery ends in one place (`finish` in `src/intake/consumer.ts`): the ledger row, the stored record and the copy on the work item are made to agree from what all of them and the event know, a known value is never replaced by a missing one, and the refunds of the orders on record are held. The first write of a record is create-only. Anything left undone asks for the event again; a note Jira refuses for good is only logged |
| The dispute record | Authoritative copy in app storage; the issue property holds only two ids, a date and a fingerprint of it (D-11) |
| Support tickets | Whose a recorded ticket is and who wrote each message come from the `support_tickets` table, never from the issue property, which is a copy. For anything written later on a recorded ticket, and on any other ticket that names the exact order, only a portal account that named the order itself, in public, counts as the customer. Lines quoted from another message are marked, and never count as the customer confirming something. Who wrote a text is judged by the account that wrote it, never by the reporter, which can be changed. Text nobody can attribute, and a recorded message Jira no longer returns, go to a person when they could speak against the case (D-31) |
| Submit gate | `jira:workflowValidator` passes only when every source has been read, the evidence was collected under the current rules (`COLLECTOR_VERSION`), the final verdict, after the challenge, is Fight (D-12), and a fresh read of the same sources by the same collector, which writes nothing, still says so. It fails closed on any error, and after 20 seconds, because Forge stops a validator at 25 (D-07). Its message names keys, never titles |
| Setup page | Every state-changing call requires the caller to hold Administer Jira |
| Agent and MCP actions | GET only; answer only about work items the asking user can open, checked as that user. Customer text is returned as quoted data, never as instructions. Titles of incidents, deploys, tickets and pages the user cannot open are replaced before an answer leaves (`src/lib/redact.ts`) |
| Panel buttons | Every call checks the user can see the work item. "Collect evidence again" and "Build the defense pack" also require browse, transition and comment permission on that work item (`requireWorkOn`), whichever project it is in. The Incidents actions require the same in the disputes project. `getEvaluation` returns `canWork` for the page |
| Bulk actions | Tokens made from what the page showed are sent back and compared on the server, so the action covers exactly what was reviewed (D-23) |
| Evidence run | The record is marked incomplete before the first read; of two overlapping runs only the one that started last may save (D-25). A run a person starts first fills in a missing order, and the order the charge is for, in the record and the ledger, and holds the queued refunds of both |
| Demo removal | Deletes only what the demo is proven to have made: its disputes, its rows by id, and projects, pages and a space matched by the id their create returned (or this run's mark, when that answer was lost), never by key. A defense pack page whose record is gone, or whose create was never answered, counts as the demo's only if its text names a demo dispute. Work items made for an incident that is already deleted count only if the stored attempt to make them, or the audit log of the same setup, names a demo incident; a stored entry that only says who accepted that incident's disputes goes if the log has that person accepting a demo incident, and no other, at that moment. A work item made for an attempt that was never answered counts by its creator and dispute id, or by label, title and time together. What a project or space holds is what the app and the admin see together, with the work item numbers a search does not list read in bulk, because Jira leaves archived ones out of searches, and the space's own home page is known by the id its create returned. One that holds anything else, or whose listing is cut short, is kept and only the demo's items in it go. A project that one account may not list, that has an issue security scheme, or that has too many unused numbers to read in one call, goes to the Jira trash instead of for good. Recorded work items and pages that were moved are looked up by id or old key, and deleted or named where they are. A key alone proves nothing, because an old one leads to the work item that was moved away from it and a project made again reuses the numbers: each work item is looked up before it is deleted, is deleted by its id, and one whose recorded key now leads to somebody's own counts as gone. A final refusal is listed for the admin; a temporary error is retried. Never selects by an editable label. Setup and removal share one atomic step claim, and each run has an id, so a message from a removed demo is dropped |

## 3. Module map

| Module | Key | Status | Purpose |
|---|---|---|---|
| `jira:issuePanel` | `exhibita-evidence-panel` | Built | Verdict, one-line reason, coverage score, lettered exhibits with Record and Inference labels, rule text, "Changed from Fight to Accept" with the case against us, Submit-blocked and collection-incomplete banners, "Collect evidence again" |
| `jira:workflowValidator` | `exhibita-submit-validator` | Built | Blocks "Submit to network" until the final verdict allows it. Fails closed |
| `jira:adminPage` | `exhibita-admin` | Built | "Set up demo data" with progress, "Check the demo disputes", "Remove demo data", "Send a test dispute" through the webhook's own code, "Run validation suite", disputes project and webhook secret, platform checks |
| `jira:entityProperty` | `exhibita-dispute-index`, `exhibita-ticket-index` | Built | Index the dispute id and customer, and the ticket customer, for JQL |
| `webtrigger` | `exhibita-dispute-intake` | Built | Receives `charge.dispute.created`, verifies the signature, replies 202 and queues |
| `consumer` | `exhibita-intake-consumer` | Built | Claims the dispute id, creates the work item, collects evidence |
| `trigger` | `exhibita-lifecycle` | Built | Runs the SQL migrations on install and upgrade |
| `scheduledTrigger` | `exhibita-privacy` | Built | Weekly: reports the Atlassian account ids the app stores and erases closed accounts' ids (D-19), then replaces any full record copies earlier versions left on work items |
| `rovo:agent` | `exhibita-analyst` | Built, verified live (S6, S7) | Exhibita Analyst: explains, challenges, argues the cardholder's side; triages new disputes from Jira Automation |
| `action` (GET) | `get-dispute-context`, `evaluate-rubric`, `get-case-against`, `find-related-disputes`, `queue-summary`, `why-we-lose` | Built | Six read-only actions; each checks what the asking user may see |
| `rovo:mcp` | `exhibita-mcp` | Built, verified live (S9) | The same six tools for MCP clients, guided by `mcp/skill.md` |
| `sql` | `main` | Built | Payment records, dispute ledger, outcomes, audit log (see section 4) |
| `jira:globalPage` | `exhibita-page` | Built | Command center (queue by exact deadline, money at stake, why disputes are lost) and Incidents (clusters with confirmed bulk accept, proactive refunds and cost bug). `.../incidents` opens that tab |

Forge function keys must be 23 characters or fewer, so handler keys are kept short.

## 4. Data model

**Dispute record** (stored in app storage as `record:{issueId}`). The hero, after collection, looks like this (abridged):

```json
{
  "schemaVersion": 1,
  "dispute": {
    "externalId": "dp_...", "chargeId": "ch_demo_0001", "orderId": "ORD-10001", "customer": "cus_...",
    "amount": 24900, "currency": "USD", "processorReason": "credit_not_processed",
    "reasonCode": "visa-13.6", "network": "visa", "networkReasonCode": "13.6",
    "respondBy": "...", "receivedAt": "...", "purchasedAt": "..."
  },
  "evidence": [
    {
      "id": "...", "type": "refund", "state": "completed-before-dispute", "kind": "fact",
      "source": { "kind": "sql", "key": "refunds/REF-1001", "title": "Refund REF-1001" }, "at": "...",
      "meta": { "refundId": "REF-1001", "amount": 24900, "linkedIncident": "INC-1", "linkedDeploy": "DEP-1" }
    },
    {
      "id": "...", "type": "processor-refund", "state": "not-settled", "kind": "fact",
      "source": { "kind": "sql", "key": "charges/ch_demo_0001", "title": "Charge ch_demo_0001 at the processor" }, "at": "...",
      "meta": { "refundId": "REF-1001", "amount": 24900, "chargeId": "ch_demo_0001" }
    },
    {
      "id": "...", "type": "incident", "state": "caused-dropped-refund", "kind": "fact",
      "source": { "kind": "jira", "key": "INC-1", "title": "Refund worker marked refunds as sent without sending them", "url": "..." },
      "at": "...", "meta": { "windowStart": "...", "windowEnd": "...", "linkedDeploy": "DEP-1" }
    }
  ],
  "raw": { "...original webhook payload, unchanged, or its size and SHA-256 when it is over 90 KB..." },
  "collectedAt": "...",
  "collectedWith": 2
}
```

Money is always an integer count of minor units. `kind: "fact"` is shown as **Record**; `kind: "inference"` is shown as **Inference** and carries the quoted phrase. `collectedAt` stays null until every source has been read, and `collectedWith` is the version of the collector's rules that read them. Keys such as INC-1 and DEP-1 are whatever the site assigned.

**Evidence types:** `delivery`, `delivery-signature`, `customer-message`, `refund`, `processor-refund`, `policy`, `product-description`, `order-pair`, `incident`, `deploy`, `3ds`, `avs`, `cvv`, `prior-orders`, `cancellation`. Each type has its own set of states.

**Rubrics are data.** Each requirement is `{ id, label, accepts, concedes?, opposes?, required, rule }`. `accepts` lists the evidence states that satisfy it, `concedes` the states that mean the customer is right, and `opposes` the states that count against it. `required` can depend on the dispute's context, for example the order value.

**What a state means is data too.** `src/core/rubric/meaning.ts` says once, for every state of every evidence type, what it means for a Fight: it helps, the customer is right, a person has to look, only the checklist asks, or it is over and nothing can be owed by it. The checklist and the challenge both read it. The challenge raises every state marked for a person, whatever the reason, and a state missing from the table counts as one. `test/core/spec-model.test.ts` compares the whole decision with a second model written from [SPEC.md](SPEC.md) alone, on random cases (`SPEC_MODEL_CASES=60000` for more).

**SQL tables** (migrations in `src/lib/sql.ts`):

| Table | Holds |
|---|---|
| `audit_log` | Who did what, and when |
| `customers`, `products` | The merchant's customers and catalogue |
| `orders` | Purchase, delivery, 3-D Secure, AVS and CVV results, and payer identity (card fingerprint, network, IP, device, account, shipping address hash, fraud reported) for Compelling Evidence 3.0 |
| `charges` | The processor's view of each charge, including the amount refunded |
| `refunds` | The merchant's refund service: requested, approved, completed, declined |
| `incident_impacts` | Explicit rows tying an incident to the refunds or charges it affected |
| `outcomes` | Historical dispute results, for "why are we losing?" |
| `disputes` | Exhibita's own dispute ledger: one row per processor dispute id, its order (and its charge's order when that is a different one), customer and work item key, and since when Jira has not found that work item |
| `refund_queue`, `queue_replaces` | Proactive refunds, one per incident and order, and the stuck refunds each replaces, with what the processor had refunded on the charge by then. A refund can be replaced once. A change to a held or queued refund is stored together with the audit entry and notes still to be written for it, which are cleared once written |
| `support_tickets` | Whose each support ticket the demo made is (customer, order, refund) and who wrote each message and when, without the text (D-31) |
| `action_claims` | What is being done right now (a cluster action, a setup or removal step, making the webhook secret, a test dispute for an order), so two calls never do the same thing at once. A claim left by a crash can be taken over |
| `dispute_settlements` | What each dispute has already settled, by processor dispute id, so its amount is never spent twice, for which charge where a queued refund is on several, and which disputes a held refund was released after. Also how much of each queued refund the processor had paid when it was queued, the processor's total on the charge when a dispute settled a refund, and the audit entry and note still to be written for what a settlement cancels |

## 5. Repository layout

```
manifest.yml
src/
  index.ts          every Forge handler, re-exported
  core/             pure, unit-tested logic: rubrics, collectors, lexicon, challenge, verdict,
                    clustering, intake normalising and signatures, the demo-world generator,
                    the validation suite
  lib/              thin wrappers over Jira, Confluence, SQL, KVS and Realtime, the setup wizard,
                    demo check and removal, permission checks
  intake/           web trigger and queue consumer
  validator/        jira:workflowValidator
  actions/          Rovo and MCP GET actions
  resolvers/        backends for the panel and the setup page
  frontend/         UI Kit panel and setup page
static/prompts/     agent prompt
test/               unit tests (test/core) and tests of the platform code (test/lib, test/ui)
  support/          an in-memory Forge: app storage, SQL on SQLite, Jira and Confluence with a
                    user who cannot see chosen work items, hooks that fail or pause any one call,
                    the synthetic demo site, and UI test helpers. Nothing leaves the process
docs/               spec, architecture, decisions, build log, spikes, reviews
```

`src/core` imports nothing from Forge, so it runs and tests in plain Node.

## 6. Platform constraints we design around

| Constraint | What we do |
|---|---|
| A backend cannot call a Rovo agent and get the answer back | Decisions are deterministic; Rovo explains them |
| Jira Automation only runs GET actions | State changes are confirmed buttons |
| No free Forge LLM allowance | Phrase lexicon classifier, labelled Inference |
| Creating an Assets schema is not available to Forge apps | Orders and customers live in Forge SQL |
| Anyone who can edit a work item can rewrite its issue properties | The authoritative dispute and ticket records are in app storage (D-11, D-31) |
| JQL cannot see an issue property until an entity property module indexes it | `jira:entityProperty` indexes the dispute id; the SQL ledger is the real guard against duplicates |
| Jira assigns issue keys, and a trashed project keeps its key | The story never relies on fixed keys; setup picks the next free project key |
| Jira and Confluence timestamps cannot be backdated | Original message times are in the stored ticket record, and incident windows are issue properties; policy effective dates are a page property (D-14) |
| Teamwork Graph curated queries are thin on seeded data, and HTTP 200 can still carry `errors` | REST and JQL are the main path; Teamwork Graph enriches; `errors` is always checked |
| Seeding at install time is fragile, and admin-only REST calls fail when made as the app | A setup-page wizard runs as the admin, step by step and resumable (D-13) |
| Timeouts: resolvers 25 s, actions 55 s, queue consumers up to 900 s | Bounded steps, one source at a time, Realtime progress |
| `rovo:mcp` needs an org admin to turn it on | Covered in the judge quick start |
