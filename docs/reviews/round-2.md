# Review round 2 (29 Nov 2026)

Round 2 covered everything built since round 1: the incidents page and its bulk actions, Rovo and MCP, the defense pack, the command center, and the hardening for a fresh install (33 commits, `1e9f426` to `2ef917f`). It was reviewed five ways, each without seeing the others' conclusions:

- three independent internal reviews: platform correctness and security; the deterministic core, attacked with adversarial inputs in throwaway tests; and a judge's read of the README and the interface, which checked the README's numbers by running the demo generator with four seeds;
- two external adversarial reviewers, briefed as a payments-dispute expert, a Forge security reviewer and a Codegeist judge. One read the public repository; the other was given the 26 files that mattered.

Every finding was checked against the code before it was accepted. Progress is tracked in [BUILD_LOG.md](../BUILD_LOG.md).

**Status (29 Nov 2026):** sections A, B and C are fixed and verified live on the development site (commits `8fad33c`, `9bb0741`, `5348de5`, `243f4ad`, `48b11a6`; decision D-20). Section D is done (`31e0a6d`, `350226d`, `0b71255`) except the installation link, which goes in the README once copied from the developer console.

## What the reviews agreed on

1. **The bulk actions could still pay a customer twice**, by paths round 1 had not considered: refunds owed for other reasons, refunds that settled after the evidence was collected, the proactive refund queue, and repairs that never ran.
2. **The app must not say more than Jira lets a user see.** The incidents page and one agent tool were built as the app and showed data from disputes a user could not see.
3. **Missing data must never count as evidence.** An unknown card network and an empty cancellation field both let a dispute reach Fight.
4. **A judge following the README never sees the AI inside the workflow.** The Automation rule cannot be reproduced from the repository, and nothing makes a new dispute arrive.

## Fixes

### A. Never pay a customer twice (`8fad33c`)
| # | Finding | What we did |
|---|---|---|
| A1 | Accepting cancelled only refunds linked to this incident; other refunds owed on the same payment survived. | Cancel every refund still owed on an accepted payment, and say which were stuck by the incident and which were owed for other reasons. |
| A2 | The void marked refunds that had already reached the card as void, hiding a real payment. | Only refunds the processor has not refunded change. A dispute whose refund settled after its evidence was collected is skipped and named for a person. |
| A3 | Accepting left the order in the proactive refund queue; a customer who disputed after being queued kept their queued refund. | Accepting cancels the queue row; intake holds a queued refund when its customer disputes, with a note on the new dispute. |
| A4 | Queueing a proactive refund left the stuck refund owed, so a replay would pay again. | The queued refund replaces the stuck one, which is cancelled. |
| A5 | Orders disputed outside the cluster could be refunded proactively. | Every order in the dispute ledger is left out. |
| A6 | A failed cancel was never retried once every dispute was accepted, and disputes accepted by hand in Jira never had refunds cancelled. | The page shows refunds still owed on accepted disputes and cancels them. |
| A7 | One dispute that could not be accepted stopped the whole run. | It is skipped with the reason, and the rest carry on. |
| A8 | A deleted work item failed the whole page: a JQL key list rejects unknown keys. | Work items are read live with bulk fetch, which reports missing keys one by one. |
| A9 | A double click could open two tracking items or cost bugs. | Each action takes an atomic SQL claim (migration v013), and saves what it created at once. |
| A10 | An order with two stuck refunds was counted twice but queued once, with half the money. | One entry per order and currency. |

### B. Decisions and data (`9bb0741`, `243f4ad`, D-20)
| # | Finding | What we did |
|---|---|---|
| B1 | An unknown card network was judged by Visa rules and could pass the submit gate. | A Fight on an unconfirmed network becomes Investigate, blocked until the network is confirmed as Visa. |
| B2 | For Visa 13.2, an empty cancellation field counted as proof the customer never cancelled. | It is "no cancellation on record", which does not meet the requirement. |
| B3 | Amounts assumed two decimal places: 5000 JPY showed as 50. | Every amount uses its currency's own minor unit. |
| B4 | Loss insights added yen to dollars. | Totals per currency. |
| B5 | The queue used the day-only Jira due date (up to a day late), sorted by whole days, dropped unreadable deadlines, and listed disputes by an editable label. | The processor's exact respond-by time, sorted by that time; unreadable deadlines kept in "due soon" lists; disputes from the app's ledger, read live as the user. |
| B6 | The defense pack could cite the wrong exhibit when an id repeated, showed blank dates, claimed "everything is backed" on an incomplete record, and could leave an orphan page if linking failed. | Each fixed, with a test. |
| B7 | The cost bug named an incident as its own cause when no deploy was linked. | It says no deploy is linked. |
| B8 | Account ids stored with a time zone were dropped from personal data reporting. | Read correctly. |

### C. Access (`5348de5`, `48b11a6`)
| # | Finding | What we did |
|---|---|---|
| C1 | The panel's resolvers trusted the work item in their context. | Each call checks the user can see the work item. The validation suite and setup progress require a site admin. |
| C2 | The incidents page and the related-disputes tool showed disputes, titles and totals from work items the user cannot see. | Only visible disputes, incidents and deploys are listed. When a cluster includes any hidden dispute, its totals are withheld with a note. The customer list never reaches the page, and the tool no longer returns who ran each action. |

### D. The judge's path
- **Install link in the README**, once copied from the developer console.
- **A live dispute a judge can trigger:** a "Send a test dispute" button that signs a synthetic event and sends it through the real webhook code, so signed intake, the agent's Automation note and the command center update are all visible.
- **The Automation rule written down** as click steps in the quick start, since rules cannot be shipped in a Forge app.
- **A "Try Rovo" section** with the hero dispute, example questions, and what a good answer cites.
- **A "Try Submit to network" step** that shows the gate blocking and then allowing.
- **Smaller things:** the panel's link should open the Incidents tab; the hero should be findable by order number; the spec's statuses are out of date; platform checks read like developer diagnostics; a few panel wording and error-display fixes.

## Checked and not changed
- **CE 3.0 date windows.** One reviewer said the 365-day window is measured from the disputed transaction. Visa's merchant FAQ says "120–365 days prior to the dispute processing date", and Stripe requires the earlier payments to be undisputed. Exhibita follows both.

## Considered and deferred
- **3-D Secure detail.** The evidence records the processor's authentication result (authenticated, attempted, not attempted, failed), not the ECI value or the cryptogram, so it cannot prove liability shift on its own. A merchant integration would carry those fields; the demo data does not.
- **Refunds allocated across a charge.** "Has this refund reached the card" compares the charge's total refunded with the refund. With several refunds on one charge it would need allocation per refund; the demo has one refund per charge.
- **Payment records from a real processor.** The webhook takes in the dispute; orders, payments and refunds are read from the app's own tables, which the demo fills. A merchant would sync them from their order system, which is not built. The README says so.
- **Cost assumptions.** The dispute fee and analyst time are fixed assumptions, shown on the page next to the totals they produce.
- **Defense packs go to the demo space.** A setting for the merchant's own space is not built; the message says so.
