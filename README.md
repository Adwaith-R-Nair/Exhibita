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
- **Visa rules, and it says so.** Disputes on other card networks are shown as not supported yet rather than judged by the wrong rules. When the network is unknown, Exhibita will not recommend fighting until someone confirms it is Visa, and missing data never counts as evidence.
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
  - the Exhibita Analyst agent, with six read-only tools, explains and challenges recommendations in chat, in the panel and in Automation (it triages each new dispute with a cited internal note);
  - the same six tools are available to MCP clients.

## Judge quick start
**Install.** Exhibita needs both Jira (with Jira Service Management) and Confluence on the site.

1. Open the **[installation link](https://developer.atlassian.com/console/install/0c0185eb-c3c6-4f56-a94d-39c45b26a884?signature=AYABeAlb1yqdNAWwzI9k9rmWvKkAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBdJNxyQCfoa8BJcvE%2F6UotQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDA0icltrAEryHlJ5dgIBEIA7Aj0yIEfdR7%2FmvbDGaSjkq3LqrXjRdFd1Sur35h%2B5Vjx%2BfwnLkQUUimhUrHzVuQWUiWYrB1i0cx%2BGa8sAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFl7v5ER8UyggnfKSzyXKJPAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMPYkvWEt21beFFxi9AgEQgDu67H3jYXLexdRqw6X4%2FrmIycM%2B6tOIO4XGy2oWI0c4CCdBxRNHX7RCtYympWJ5orgM15BXmPLFhEKczAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAaHP2rlRL%2B3waz%2FW5WuazCUAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxcsnyBPDWcPcglTvMCARCAO3AmDvBOYSHAFTR4igKIL4BAlUMCBaibZ9bwUGoF94o3QvXJ5zVr5UkWbRIDq5%2FkbCrrkAntZGL0J7n2AgAAAAAMAAAQAAAAAAAAAAAAAAAAALhPbVYk2T3KiTwsqJ7xBGL%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJilMTN3Y7EdQ1St15gxKIG0g1gAYcfGmTMFGU0nkxaMRMqdFXok7afFXsERHS9cjeVay%2F4VmGrYEuvcIu%2Bjph4tRo%3D&product=jira&product=confluence)** and install Exhibita in **Jira**.
2. Open the same link again and install it in **Confluence**.

If you skip Confluence, setup tells you to install it.

**Try it.**
1. Open Jira settings, then Apps, then **Exhibita setup**.
2. Click **Set up demo data** and keep the page open. It runs 11 steps: projects, the dispute workflow, Confluence policies, incidents and deploys, support tickets, payment records, and 63 disputes sent through the real webhook queue. It takes a few minutes and can be resumed if it stops.
3. Click **Check the demo disputes** (63 of 63 should reach their intended recommendation), then **Run validation suite** (10 of 10).
4. **The flip.** Search Jira for `ORD-10001` and open the $249.00 "Credit not processed" dispute. In the **Exhibita evidence** panel, click **Collect evidence again** and watch the header: the tracker reads each source, both rows say Fight once the checklist's sources are in, and the Exhibita row turns to Accept the moment the processor check lands, because the refund the merchant's system marked as sent never reached the card. The Checklist row keeps showing Fight. Then try to submit it: choose **Start collecting evidence**, then **Submit to network**, from the work item's status button. The workflow refuses, and says why.
5. **The incident behind it.** Follow **See every dispute and customer it affected**. The Incidents tab traces 38 disputes and 212 customers who have not disputed yet to one incident and the deploy that caused it. Each action asks for confirmation: **Accept 38 disputes** (cancelling the stuck refunds, so nobody is paid twice), **Queue 212 refunds**, and **File cost bug** on the deploy. To see a held refund in step 7, queue the refunds first.
6. **The defense pack.** Search for `ORD-10252` ("Item not received", which Exhibita says to fight) and click **Build the defense pack**. It writes a Confluence page with numbered exhibits and a SHA-256 fingerprint of the evidence. Moving it to **Collecting evidence** and then **Submit to network** is allowed here.
7. **A live dispute.** Back on the setup page, click **Send a test dispute**. It signs a new dispute with this site's webhook secret and sends it through the webhook's own code. The page says how many seconds the work item took to appear, and whether this customer had a proactive refund queued; if so, the new dispute carries a note that the refund is on hold. Open the work item to see the evidence collected and the recommendation. With the Automation rule below, Exhibita Analyst adds a cited triage note within a minute.

**The command center**, on the Exhibita page under Apps, shows open disputes by deadline, money at stake, and why disputes are lost.

**Rovo.** Rovo is not included on free Cloud developer sites; on a site with Rovo:
- In the evidence panel, **Ask Rovo to argue the cardholder's side** and **Ask Rovo to explain this recommendation** open Exhibita Analyst on that dispute.
- In Rovo chat, choose **Exhibita Analyst** and ask, for example: "Which disputes are due this week with weak evidence?", "Why are we losing Item not received disputes?", or "Which other disputes share the root cause of DSP-12?" (use the key of the ORD-10001 dispute on your site). Good answers cite exhibits by letter, label inferences, name disputes by key, and never give a win probability or odds.
- **Triage every new dispute (Automation, about two minutes, once):** in the Disputes project, open **Project settings**, then **Automation**, and create a rule:
  1. Trigger: **Work item created**. If Jira asks who can trigger the rule, include apps, because Exhibita creates the disputes.
  2. Action: **Use agent**, choose **Exhibita Analyst**, with a prompt such as: "Triage the new card dispute {{issue.key}}. Give Exhibita's recommendation, why, the exhibits that support it by letter, and the strongest point against us. Never give a win probability or odds."
  3. Action: **Comment on work item**, internal only, with `Exhibita Analyst triage (AI generated; check each cited exhibit in the Exhibita panel): {{agentResponse}}`.
  4. Turn the rule on. The first time, Jira asks a site admin to connect Automation to Rovo.

  The agent only reads. It explains Exhibita's decision; it never makes one, and it cannot change anything.

**MCP (optional):** an organization admin turns on "Expose tools to MCP-compatible apps" for Exhibita in Atlassian Administration (Apps, then Sites, then your site, then Connected apps). The same six tools are available to Exhibita Analyst in Rovo, so MCP is not needed to try them. See [mcp/skill.md](mcp/skill.md), which also covers a known Atlassian issue for apps installed in both Jira and Confluence.

**Remove demo data** on the setup page deletes only what setup created.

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
