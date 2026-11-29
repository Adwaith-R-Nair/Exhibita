# Exhibita

**Every claim, an exhibit.**

Exhibita is a Forge app for Jira Service Management that builds card-chargeback defenses from evidence your team already has in Jira, JSM and Confluence. It cites every claim, blocks submission until the evidence is complete, and tells you when the evidence says to accept a dispute instead of fighting it. When many disputes share one root cause, it traces them to the incident or deploy behind them so the customers who haven't disputed yet can be refunded first.

> Built for Codegeist 2026 (Apps for Specialized Industries). All demo data is synthetic.

## Why
A lost dispute costs the sale, a fee, and a mark against your dispute ratio. The evidence that decides it is already in your support tickets, policy pages, refund records and incident reports, but nobody has time to assemble it under deadline, and nobody notices when the evidence says the customer is right.

## The story it tells
A $249 "Credit not processed" dispute arrives. The refund service says refund REF-1001 was sent, so the checklist alone says Fight. As each source is read, Exhibita reconciles the refund service against the processor's charge, finds the money never reached the card, and the verdict changes from Fight to Accept, naming the incident ("Refund worker marked refunds as sent without sending them") and the deploy that caused it. 37 more disputes and 212 customers who have not disputed yet trace to the same incident.

## How it works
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

1. Open the installation link and install Exhibita in **Jira**.
2. Open the same link again and install it in **Confluence**.

If you skip Confluence, setup tells you to install it.

**Try it.**
1. Open Jira settings, then Apps, then **Exhibita setup**.
2. Click **Set up demo data** and keep the page open. It runs 11 steps: projects, the dispute workflow, Confluence policies, incidents and deploys, support tickets, payment records, and 63 disputes sent through the real webhook queue. It takes a few minutes and can be resumed if it stops.
3. Click **Check the demo disputes** (63 of 63 should reach their intended recommendation), then **Run validation suite** (10 of 10), then **Run checks**.
4. In the Disputes project, open the $249.00 "Credit not processed" dispute on order ORD-10001. Open the **Exhibita evidence** panel and click **Collect evidence again**. The verdict changes from Fight to Accept as the sources are read.
5. Follow **See every dispute and customer it affected** to the Exhibita page: the command center, then the INC-1 cluster and its actions.
6. Open a dispute Exhibita says to fight, for example "Item not received" on ORD-10252, and click **Build the defense pack**.

**Remove demo data** on the setup page deletes only what setup created.

**What is real and what is demo.** The webhook takes in real Stripe-compatible dispute events, and evidence is read live from Jira, Jira Service Management and Confluence. Orders, payments and refunds are read from Exhibita's own tables, which the demo fills with synthetic data; a merchant would sync them from their order and payment systems, which is not built yet. Defense packs go in the space demo setup creates.

**Rovo (optional):** Rovo is not included on free Cloud developer sites. On a site with Rovo, Exhibita Analyst appears in Rovo chat, and the panel shows **Ask Rovo** buttons.

**MCP (optional):** an organization admin turns on "Expose tools to MCP-compatible apps" for Exhibita in Atlassian Administration (Apps, then Sites, then your site, then Connected apps). See [mcp/skill.md](mcp/skill.md), which also covers a known Atlassian issue for apps installed in both Jira and Confluence.

## Docs
- [Product spec](docs/SPEC.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Decision log](docs/DECISIONS.md)
- [Roadmap](docs/ROADMAP.md)
- [Build log](docs/BUILD_LOG.md)
- [Privacy policy](docs/PRIVACY.md) and [terms of use](docs/TERMS.md)

## License
[MIT](LICENSE)
