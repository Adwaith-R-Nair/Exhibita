# Exhibita

**Every claim, an exhibit.**

Exhibita is a Forge app for Jira Service Management that builds card-chargeback defenses from evidence your team already has in Jira, JSM and Confluence. It cites every claim, blocks submission until the evidence is complete, and tells you when the evidence says to accept a dispute instead of fighting it. When many disputes share one root cause, it traces them to the incident or deploy behind them so the customers who haven't disputed yet can be refunded first.

> Built for Codegeist 2026 (Apps for Specialized Industries). All demo data is synthetic.

## Why
A lost dispute costs the sale, a fee, and a mark against your dispute ratio. The evidence that decides it is already in your support tickets, policy pages, refund records and incident reports, but nobody has time to assemble it under deadline, and nobody notices when the evidence says the customer is right.

## The story it tells
A $249 "Credit not processed" dispute arrives. The refund service says refund REF-1001 was sent, so the checklist alone says Fight. As each source is read, Exhibita reconciles the refund service against the processor's charge, finds the money never reached the card, and the verdict changes from Fight to Accept, naming the incident ("Refund worker marked refunds as sent without sending them") and the deploy that caused it. 37 more disputes and 212 customers who have not disputed yet trace to the same incident.

## How it works
![Exhibita architecture: a signed webhook feeds intake, a deterministic core decides from live evidence, people act in the panel, the submit gate, the defense pack and the Exhibita page, and Rovo explains on top, read-only](docs/architecture.svg)

- **Deterministic core, AI on top.** Reason-code rubrics, contradiction checks, refund reconciliation, clustering and triage are tested code. The Rovo agent *Exhibita Analyst* explains and challenges those decisions; it never makes them.
- **Every claim has a source.** Evidence is lettered Exhibit A, B, C, with source, timestamp and state, and labelled Record or Inference.
- **The gate is in the workflow.** A workflow validator blocks "Submit to network" until every source has been read and the final verdict is Fight. It fails closed.
- **Visa rules, and it says so.** Disputes on other card networks are shown as not supported yet rather than judged by the wrong rules. When the network is unknown, Exhibita will not recommend fighting until the event is sent again with the card brand, and missing data never counts as evidence.
- **Signed intake.** Disputes arrive by a Stripe-compatible webhook signed with HMAC-SHA256, and each dispute id is claimed once.
- **Runs on Atlassian, no paid AI.** No external network access at all; the webhook answers with fixed replies.

## What it does
- **Intake:** a Stripe-compatible webhook, signed with HMAC-SHA256, files each dispute in Jira Service Management once, with its respond-by date.
- **Evidence panel:** collects evidence live from support tickets, refunds, payment records, incidents and Confluence policies. It shows numbered exhibits, the Fight, Accept or Investigate verdict, the case against you, and what is missing.
- **Six Visa reasons:** 13.1, 13.3, 13.6, 12.6.1, 10.4 (with Compelling Evidence 3.0) and 13.2.
- **Submit gate:** a workflow validator blocks "Submit to network" until the evidence is complete and the verdict is Fight.
- **Defense pack:** a Confluence page with numbered exhibits and a SHA-256 fingerprint of the evidence. The panel warns if the evidence changes after the pack is built.
- **Exhibita page:**
  - a command center showing deadlines, money at stake and why disputes are lost;
  - an incidents view that traces disputes to the incident and deploy behind them, with confirmed bulk actions: accept the cluster, queue proactive refunds for customers who have not disputed, and file a cost bug on the deploy.
- **Rovo:**
  - the Exhibita Analyst agent, with six read-only tools, explains and challenges recommendations in chat and in the panel, and, with a Jira Automation rule you add in about two minutes (steps below), triages each new dispute with a cited internal note;
  - the same six tools are available to MCP clients.

## Judge quick start
**Requires:** a Cloud site with Jira, Jira Service Management and Confluence, and site admin rights (Jira and Confluence admin). Rovo is needed only for the Rovo part.

> **About 15 minutes.**
> 1. Install from one link (about 2 minutes).
> 2. Set up demo data (about 2 minutes), then run the two checks.
> 3. Walk the path below: the flip, the defense pack, the incident behind it, a live dispute from one of its customers, then accept them all.

**Install.** Exhibita needs both Jira (with Jira Service Management) and Confluence on the site.

1. Open the **[installation link](https://developer.atlassian.com/console/install/0c0185eb-c3c6-4f56-a94d-39c45b26a884?signature=AYABeAlb1yqdNAWwzI9k9rmWvKkAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBdJNxyQCfoa8BJcvE%2F6UotQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDA0icltrAEryHlJ5dgIBEIA7Aj0yIEfdR7%2FmvbDGaSjkq3LqrXjRdFd1Sur35h%2B5Vjx%2BfwnLkQUUimhUrHzVuQWUiWYrB1i0cx%2BGa8sAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFl7v5ER8UyggnfKSzyXKJPAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMPYkvWEt21beFFxi9AgEQgDu67H3jYXLexdRqw6X4%2FrmIycM%2B6tOIO4XGy2oWI0c4CCdBxRNHX7RCtYympWJ5orgM15BXmPLFhEKczAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAaHP2rlRL%2B3waz%2FW5WuazCUAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxcsnyBPDWcPcglTvMCARCAO3AmDvBOYSHAFTR4igKIL4BAlUMCBaibZ9bwUGoF94o3QvXJ5zVr5UkWbRIDq5%2FkbCrrkAntZGL0J7n2AgAAAAAMAAAQAAAAAAAAAAAAAAAAALhPbVYk2T3KiTwsqJ7xBGL%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJilMTN3Y7EdQ1St15gxKIG0g1gAYcfGmTMFGU0nkxaMRMqdFXok7afFXsERHS9cjeVay%2F4VmGrYEuvcIu%2Bjph4tRo%3D&product=jira&product=confluence)**. Choose your site. The dialog installs Exhibita in **Jira** and offers **Confluence** as an extra app to connect: tick **Confluence**, then click **Install**. Jira and Confluence become one installation with one set of data.
2. On a brand-new site the Confluence part can show "Installation failed". If Jira is already installed, reopen the installation link, select the same site, tick **Confluence** and click **Install** again. Check that the dialog confirms both products.

If Confluence was not ticked, setup tells you to add it: open the installation link again and tick Confluence.

**Try it.**
1. Open Jira settings (the gear) and choose the menu that lists your installed apps. It is called **Jira apps** on some sites and **Marketplace apps** on others. Then choose **Exhibita setup** in the left sidebar. (The **Apps** menu in the top navigation is for the Exhibita page, used later.)
2. Click **Set up demo data** and keep the page open. It runs 11 steps: storage, payment records, projects and work types, the dispute workflow, Confluence policies, deploys and incidents, support tickets, links between incidents and refunds, where the evidence lives, and 63 disputes sent through the real webhook queue. It takes about 2 minutes. If Jira is slow to create a project, leave the page open while Exhibita checks progress and retries once. If it stops, or if you closed the page part way, open the page again and click **Resume demo setup**. Finished steps are kept. A request that stopped early can keep the next step busy for up to a minute. After clicking Resume once, leave the page open while it retries.
3. When the page says **Done**, wait about a minute while the last disputes are filed, then click **Check the demo disputes**. It should report 63 of 63 reaching their intended recommendation; if it reports fewer, run it again after a minute. A dispute still listed as "evidence not fully collected; open it and choose Collect evidence again" is fixed by doing exactly that. Then click **Run validation suite** (10 of 10).

**Finding your way.** If the evidence panel is not open on a dispute, click the **Exhibita evidence** button under the work item's title. The status button near the top of the work item (it starts at **New**) holds the transitions: choose **Start collecting evidence** first, then click it again for **Submit to network**.

**Walk the story (in this order).**

4. **The flip.** Search Jira for `ORD-10001` and open the $249.00 "Credit not processed" dispute. In the **Exhibita evidence** panel, click **Collect evidence again** and watch the header while the tracker reads each source. The result: the **Checklist** row says **Fight**, the **Exhibita** row says **Accept**, and a banner says "Changed from Fight to Accept", because the refund the merchant's system marked as sent never reached the card. Before the processor check lands, the Exhibita row also shows Fight, but often for under a second, so it is easy to miss. Then try to submit it: from the work item's status button choose **Start collecting evidence** (changes the demo), then **Submit to network**. The workflow refuses, and says why.
5. **The defense pack.** Search for `ORD-10252` ("Item not received", which Exhibita says to fight) and click **Build the defense pack**, then **Build it** (changes the demo). It writes a Confluence page with numbered exhibits and a SHA-256 fingerprint of the evidence, and the panel shows "Defense pack ready". Here the workflow allows submission: from the status button choose **Start collecting evidence**, then **Submit to network** (changes the demo). The work item moves to Submitted; Exhibita does not send anything to a processor.
6. **The incident behind it.** Back in the `ORD-10001` panel, follow the link to **the Exhibita page** (or open **Apps**, then **Exhibita**, then the **Incidents** tab). The Incidents tab traces 38 disputes and 212 customers who have not disputed yet to one incident and the deploy that caused it. It has three buttons, each asking for confirmation: **Accept 38 disputes** (cancelling the stuck refunds, so nobody is paid twice), **Queue 212 refunds**, and **File cost bug** on the deploy. Click only **Queue 212 refunds** for now (changes the demo), so the next step can show a held refund.

   Accepting together covers only disputes Exhibita says to accept, on a reason it covers, with every source read. Anything else is named and left for a person. What you confirm is exactly the figures shown: a dispute that arrives while you are reading, or one whose evidence has changed, is left alone and named, so a second look is needed.
7. **A live dispute from one of those customers.** Back on the setup page, click **Send a test dispute** (changes the demo). It signs a new dispute with this site's webhook secret and sends it through the webhook's own code. The page says how many seconds the work item took to appear, and that this customer had a proactive refund queued; the new dispute carries a note that the refund is on hold. A held refund is not sent while its customer's dispute is open. The Incidents tab counts held refunds by whether their dispute is still open, won or lost, and a confirmed action settles them. Open the work item to see the evidence collected and the recommendation (Accept, linked to the same incident). The Incidents tab now shows 39 disputes and 211 customers. If you set up the Automation rule in the Rovo section below before sending, Exhibita Analyst adds a cited triage note within a minute.
   **Refund safety.** The tracking ticket records the original review. Use the current refund queue, dispute outcome and processor credits to check what is still owed. Never send or request a held refund. If a chargeback has already returned the money, do not refund it again, even if Jira suggests doing so.

8. **Accept them all.** On the Incidents tab, click **Accept 39 disputes** (the 38 plus the test dispute), then **Accept them** (changes the demo). Then click **File cost bug**, then **File it** (changes the demo); the bug's summary gives the deploy's cost so far, now including the test dispute (on a fresh site, "DEP-1 has cost $6,166.00 in disputes so far": the amounts of all 39 disputes plus a $15 fee on each).

**Not a scripted path: spot-check any of these.** Type the order id in Jira's search box and open the dispute, whose summary starts with an amount and ends "on ORD-xxxxx" (a support ticket for the same order may also match).
- `ORD-10253`: an incident overlaps the purchase in time but is unrelated. Fight, and no cause is named.
- `ORD-10258`: the order records a policy version that took effect after the purchase. The checklist says Fight; Exhibita says Investigate.
- `ORD-10273`: card-not-present fraud with no 3-D Secure, but the customer's history meets Compelling Evidence 3.0. Fight.
- `ORD-10277`: the same history, except the earlier orders were on a different card. Investigate.
- `ORD-10283`: a Mastercard dispute. Not supported yet, so a person reviews it by hand (Investigate).

**The command center**, on the Exhibita page under Apps, shows open disputes by deadline, money at stake, and why disputes are lost.

**Rovo** needs a site with Rovo enabled. Forge demo sites created with `forge site provision` include it; some older free developer sites do not. Without Rovo, the two Ask Rovo buttons in the panel are hidden and everything else works. On a site with Rovo:
- In the evidence panel, **Ask Rovo to argue the cardholder's side** and **Ask Rovo to explain this recommendation** open Exhibita Analyst on that dispute.
- In Rovo chat, choose **Exhibita Analyst**. If it is listed twice, as Exhibita Analyst (Jira) and Exhibita Analyst (Confluence), either works. Ask, for example: "Which disputes are due this week with weak evidence?", "Why are we losing Item not received disputes?", or "Which other disputes share the root cause of DSP-12?" (use the key of the ORD-10001 dispute on your site). Good answers cite exhibits by letter, label inferences, name disputes by key, and never give a win probability or odds.
- **Triage every new dispute (Automation, about two minutes, once):** in the Disputes project, open **Project settings**, then **Automation**, and create a rule:
  1. Trigger: **Work item created**. If Jira asks who can trigger the rule, include apps, because Exhibita creates the disputes.
  2. Action: **Use agent**, choose **Exhibita Analyst**, with a prompt such as: "Triage the new card dispute {{issue.key}}. Give Exhibita's recommendation, why, the exhibits that support it by letter, and the strongest point against us. Never give a win probability or odds."
  3. Action: **Comment on work item**, internal only, with `Exhibita Analyst triage (AI generated; check each cited exhibit in the Exhibita panel): {{agentResponse}}`.
  4. Turn the rule on. The first time, Jira asks a site admin to connect Automation to Rovo.

  The agent only reads. It explains Exhibita's decision; it never makes one, and it cannot change anything.

**MCP (optional):** an admin (site or organization) turns on "Expose tools to MCP-compatible apps" for Exhibita in Atlassian Administration: Apps, then Sites, then your site, then Connected apps, then Exhibita. Then add the server in your MCP client and sign in, as [mcp/skill.md](mcp/skill.md) shows; the six tools list. Answers follow each person's Jira permissions. The same tools are available to Exhibita Analyst in Rovo, so MCP is not needed to try them.

**Remove demo data** on the setup page deletes only what setup created: the demo's disputes, rows, pages, projects and space. Disputes sent for one of the demo's own orders count as the demo's in a project setup made. If a demo project or the space also holds anything else, such as a real dispute from your webhook, a work item or a page someone added, it is kept and only the demo's own items in it are deleted. Otherwise it is deleted permanently, not moved to the trash, except for a project that may hold work items neither you nor Exhibita can see, or that has too many unused work item numbers to check for archived ones: that one goes to the Jira trash, and the message says so. The message at the end says what was kept and why, and lists any Confluence page you need to delete by hand, because the app has no permission to delete single pages. Evidence sources you had set before go back to what they were. To undo the steps marked "changes the demo", remove it and click **Set up demo data** again.

**What is real and what is demo.** The webhook takes in real Stripe-compatible dispute events, and evidence is read live from Jira, Jira Service Management and Confluence. Orders, payments and refunds are read from Exhibita's own tables, which the demo fills with synthetic data; a merchant would sync them from their order and payment systems, which is not built yet. Defense packs go in the space demo setup creates.

## Docs
- [Product spec](docs/SPEC.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Decision log](docs/DECISIONS.md)
- [Roadmap](docs/ROADMAP.md)
- [Build log](docs/BUILD_LOG.md)
- [Privacy policy](docs/PRIVACY.md) and [terms of use](docs/TERMS.md)

## License
[MIT](LICENSE)
