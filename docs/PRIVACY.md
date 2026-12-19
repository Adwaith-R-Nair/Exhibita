# Exhibita privacy policy

Last updated: 19 December 2026

Exhibita is a Forge app for Jira Service Management, built for Codegeist 2026. This page explains what data it handles and where that data goes.

## Where data lives
Exhibita runs entirely on Atlassian's Forge platform and is eligible for Atlassian's **Runs on Atlassian** program. Its code runs in Atlassian's infrastructure, and everything it stores is kept in Forge storage (key-value storage and Forge SQL) inside your Atlassian site's data residency. The developer of Exhibita has no copy of it and no access to it.

Exhibita declares **no external network access**. It does not call any service outside Atlassian, including any AI or machine-learning service. The dispute webhook answers with fixed, predefined replies, so nothing Exhibita reads can leave through it.

## What Exhibita reads and stores
- **Dispute events** your payment processor sends to the Exhibita webhook: dispute ids, amounts, reason codes, dates, and the order and customer identifiers the processor includes. The original event is also kept unchanged, for audit, with the dispute record in app storage and in the copy of the latest finished run. It holds whatever customer details the processor put in it, which can include a name, an email address or an IP address. An event too large to keep (over about 90 KB) is replaced by its size and SHA-256.
- **Evidence it collects for each dispute** from your site: Jira and Jira Service Management work items and comments (for example support tickets, incidents and deploys), Confluence policy pages, and the order, payment and refund records held in the app's own Forge SQL tables.
- **An evidence record per dispute**: the dispute, the original event, and the evidence found with its source, timestamp and state, including short quotes from support messages. It is stored in Forge storage. The recommendation is not stored: it is worked out from the record each time. The work item carries only the dispute id, the customer id, the collection time and a fingerprint of the record, in a Jira issue property. Versions before this one put the whole record there; those copies are replaced when the evidence is next collected, or by the weekly job.
- **A record of the support tickets the demo setup creates:** the work item, customer, order and refund ids, and who wrote each message (customer or support) and when. It holds no message text and is deleted with the demo data.
- **An audit log** of setup and bulk actions: who acted, when, on which work item, and what changed, such as the settings before and after, or the orders and refunds concerned. Entries stay until the app's storage is deleted.
- **The refund queue and what each dispute settled**, in Forge SQL: order, customer and refund ids, amounts, and the account id of who queued each refund. Exhibita never moves money.
- **Working state in app storage:** the evidence after each stage of the latest run, a copy of the evidence record it finished with and a random value that tells an open panel which live updates are its own (`progress:` entries), the defense pack's page, its title, its fingerprint and the account id of who built it (`pack:`), which processor dispute ids have been taken in (`intake:`), the app's settings and the webhook secret, which is kept encrypted, and a record of each bulk action with the account id of who ran it (`cluster:`). The closing message of the last demo removal is kept too (`last-demo-removal`); it names projects, pages and work items.

## Personal data
**Atlassian users.** The only personal data Exhibita stores about them is their **account id**: who acted in the audit log, who queued proactive refunds, who built a defense pack and who ran a cluster action. It stores no names or email addresses of theirs.

Each week Exhibita reports these account ids to Atlassian through the personal data reporting API. When Atlassian says an account has been closed, Exhibita replaces that id everywhere it is stored with `closed-account`. Site admins can run the same report at any time with **Run checks** on the setup page.

**Your customers.** The original dispute events can hold personal data of your customers, as described above, and so can the evidence: order, customer and payment identifiers, and short quotes from support messages. The app's SQL tables have columns for a customer's name and email address and for an order's IP address, device, payment card fingerprint and shipping address hash. Only the demo setup fills those tables, with synthetic customers, not real people. The weekly report above covers Atlassian accounts only, so it does not erase customer data. There is no button that erases the record of a single real dispute: it is kept until the app's storage is deleted (see "Deleting data").

Exhibita reads Jira and Confluence data only through Atlassian's APIs and, where an action is taken on a user's behalf, with that user's permissions. Evidence is collected as the app, so what Exhibita stores can name an incident, deploy, ticket or page a given user cannot open. Before anything is shown to a user, in the panel, to Rovo or over MCP, the titles of items that user cannot open are replaced, and a defense pack carries only titles its builder could open.

## Rovo and MCP
If your site has Rovo, the Exhibita Analyst agent and the app's MCP tools read the same evidence to explain a recommendation. They are read-only and respect each user's Jira permissions. Rovo is provided by Atlassian under Atlassian's own terms; Exhibita sends nothing to any other AI service. MCP access is off until an admin (site or organization) turns it on in Atlassian Administration: Apps, then Sites, then your site, then Connected apps, then Exhibita.

## Logs
Exhibita writes operational logs (for example a refused webhook and why) to Forge's logging. If a site admin allows log sharing in Atlassian Administration, the developer can see those logs for up to 30 days to fix problems. Logs are written to avoid personal data.

## Demo data
The demo data Exhibita can create is entirely synthetic: generated names, orders and payments, with no real merchant, customer or company data. **Remove demo data** on the setup page permanently deletes what setup created, including the stored record, original event and working state of each demo dispute. Audit log entries stay. It keeps a project or space where it finds anything else, and lists any demo page you need to delete by hand. A project that may hold work items neither you nor Exhibita can see, or that Exhibita could not check in full for archived ones, goes to the Jira trash, where it stays until you delete it or Jira does.

## Deleting data
Deleting a dispute's work item in Jira does not delete Exhibita's own record of it. Uninstalling Exhibita removes its access, and Atlassian deletes the app's Forge storage according to Atlassian's data retention for Forge apps. Jira work items and Confluence pages Exhibita created stay in your site until you delete them.

## Contact
Questions about this policy: open an issue at https://github.com/Adwaith-R-Nair/Exhibita/issues.
