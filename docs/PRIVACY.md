# Exhibita privacy policy

Last updated: 29 November 2026

Exhibita is a Forge app for Jira Service Management, built for Codegeist 2026. This page explains what data it handles and where that data goes.

## Where data lives
Exhibita runs entirely on Atlassian's Forge platform and is eligible for Atlassian's **Runs on Atlassian** program. Its code runs in Atlassian's infrastructure, and everything it stores is kept in Forge storage (key-value storage and Forge SQL) inside your Atlassian site's data residency. The developer of Exhibita has no copy of it and no access to it.

Exhibita declares **no external network access**. It does not call any service outside Atlassian, including any AI or machine-learning service. The dispute webhook answers with fixed, predefined replies, so nothing Exhibita reads can leave through it.

## What Exhibita reads and stores
- **Dispute events** your payment processor sends to the Exhibita webhook: dispute ids, amounts, reason codes, dates, and the order and customer identifiers the processor includes.
- **Evidence it collects for each dispute** from your site: Jira and Jira Service Management work items and comments (for example support tickets, incidents and deploys), Confluence policy pages, and the order, payment and refund records held in the app's own Forge SQL tables.
- **An evidence record per dispute**: the evidence found, its source, timestamp and state, and the resulting recommendation. It is stored in Forge storage and mirrored to a Jira issue property.
- **An audit log** of setup and bulk actions: who acted, when, and on which work item.

## Personal data
The only personal data Exhibita stores about Atlassian users is their **account id**: who acted in the audit log, who queued proactive refunds, who built a defense pack and who ran a cluster action. It stores no user names or email addresses.

Each week Exhibita reports these account ids to Atlassian through the personal data reporting API. When Atlassian says an account has been closed, Exhibita replaces that id everywhere it is stored with `closed-account`. Site admins can run the same report at any time with **Run checks** on the setup page.

The customer names and emails in the demo data belong to synthetic customers, not to real people.

Exhibita reads Jira and Confluence data only through Atlassian's APIs and, where an action is taken on a user's behalf, with that user's permissions.

## Rovo and MCP
If your site has Rovo, the Exhibita Analyst agent and the app's MCP tools read the same evidence to explain a recommendation. They are read-only and respect each user's Jira permissions. Rovo is provided by Atlassian under Atlassian's own terms; Exhibita sends nothing to any other AI service. MCP access is off until an admin (site or organization) turns it on in Atlassian Administration: Apps, then Sites, then your site, then Connected apps, then Exhibita.

## Logs
Exhibita writes operational logs (for example a refused webhook and why) to Forge's logging. If a site admin allows log sharing in Atlassian Administration, the developer can see those logs for up to 30 days to fix problems. Logs are written to avoid personal data.

## Demo data
The demo data Exhibita can create is entirely synthetic: generated names, orders and payments, with no real merchant, customer or company data. **Remove demo data** on the setup page deletes what setup created.

## Deleting data
Uninstalling Exhibita removes its access, and Atlassian deletes the app's Forge storage according to Atlassian's data retention for Forge apps. Jira work items and Confluence pages Exhibita created stay in your site until you delete them.

## Contact
Questions about this policy: open an issue at https://github.com/Adwaith-R-Nair/Exhibita/issues.
