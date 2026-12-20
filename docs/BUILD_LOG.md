# Build log

This is the engineering log for Exhibita, a Forge app for Jira Service Management that builds card-chargeback defenses from evidence already in Jira, JSM and Confluence. It records what was built, what broke, how it was found and how it was fixed, in enough detail that the whole workflow can be followed later.

**How to read it.**
- "At a glance" lists every bug, breakage and blocker so far in one table, then the milestones reached.
- The chronology that follows is newest first. Each entry is split into Built, Broke, Fixed, Blocked and Learned where those apply.
- Short hashes such as `efbf8a7` are commits in this repository. Decision IDs such as D-11 point to [DECISIONS.md](DECISIONS.md); spike IDs such as S8 point to [SPIKES.md](SPIKES.md); milestones such as M2 point to [ROADMAP.md](ROADMAP.md).
- All data is synthetic. Work item keys (DSP-47, INC-1, REF-1001) are the ones the development site assigned.
- Git records every commit so far with the date 26 Nov 2026. Entries marked "overnight" ran past midnight into 27 Nov.

---

## At a glance

### Bugs, breakages and blockers

| # | What broke | Root cause | Fix | Commit(s) | How it was found |
|---|---|---|---|---|---|
| 1 | First `forge deploy` failed: "TypeScript emitted no output" | ts-loader emits nothing when `tsconfig.json` sets `noEmit` | Removed `noEmit` from tsconfig; the `typecheck` script still passes `--noEmit` | `887731d` | Live deploy |
| 2 | Second deploy failed: "Can't resolve './intake/consumer.js'" | Forge's webpack config does not map `.js` import paths to `.ts` files | Relative imports made extensionless | `887731d` | Live deploy |
| 3 | Setup page stuck on a loading skeleton; "Failed to open iframe bridge: Handshake timeout" | The local DNS resolver answered `REFUSED` for Forge's CDN hosts (`*.cdn.prod.atlassian-dev.net`) | Machine and browser switched to public DNS (environment fix, no code change) | recorded in `db6cd7c` | Live run |
| 4 | Platform check failed: disputes project DSP missing | No project had been created yet | Setup page can create the disputes project | `99a49de` | Live platform check |
| 5 | Teamwork Graph rejected the check query: "You must set an operation name of the shape [company]_[operation]" | The API requires named operations | Query named `exhibita_platformCheck` | `99a49de` | Live platform check |
| 6 | Disputes were created as Epics | Intake took the first work type the project listed | `chooseWorkType` skips epics and subtasks and prefers Dispute, Service request or Task (5 tests) | `54cbca9` | Live run |
| 7 | A redelivered webhook created a duplicate work item | JQL cannot search an issue property until a `jira:entityProperty` module indexes it | Indexed the dispute id, plus a KVS read-your-writes marker checked before JQL | `54cbca9` | Live run |
| 8 | Issue panel missing on work items (first cause) | The admin was not in the project's agent role; JSM hides app panels from non-agents | Setup adds the admin to Administrators and Service Desk Team | `99a49de` | Live run |
| 9 | Issue panel still missing (second cause) | The REST-created service project was a shell (Epic and Story only, no service desk), from template `simplified-general-service-desk` | Deleted with the site owner's approval and recreated from Jira's UI; later, the correct REST template key was found | `49cc631`, `1e1a595`, `d2f9d29` | Live run |
| 10 | A resent dispute was skipped and never came back | A stale KVS intake marker pointed at a work item that had been deleted | Consumer checks that the recorded work item still exists before trusting the marker | `8cf4549` | Live run |
| 11 | `workflows/create` rejected the payload: "The reference new is not a UUID" | Status references in the request must be UUIDs | Status references sent as UUIDs | recorded in `5d75d7e` | Live REST call |
| 12 | Publishing the workflow scheme draft failed: "missing the mappings required for statuses with IDs 1,3,4,5,6" | Jira demands status mappings even when no work items of the type exist | Status mappings supplied on publish | recorded in `5d75d7e` | Live REST call |
| 13 | The submit gate could be passed with hand-typed evidence | Issue properties are writable by anyone who can edit the work item | Authoritative record moved to Forge app storage; issue property is only a mirror (D-11) | `efbf8a7`, `caaf650` | Live test of the gate (S8) |
| 14 | Confluence calls failed for the app | The app had no Confluence scopes and was not installed in Confluence | Added scopes (major version 3.0.0), approved the major version rule, upgraded installs | `1e1a595` | Live spike (S12) |
| 15 | Policy effective dates could not come from Confluence versions | Confluence version timestamps are always the time of writing | Effective dates stored in a page property (D-14) | `d2f9d29` | Live spike (S12) |
| 16 | The story's planned keys (INC-231, DEP-88) could not be created | Jira assigns issue keys; they cannot be chosen | Story uses site-assigned keys such as INC-1 and DEP-n (D-14) | `d2f9d29` | Live spike |
| 17 | TypeScript compile error in the setup library | `asApp()` and `asUser()` requester types differ | Wrappers narrowed to a `requestJira`-only type | `40753a9` | Typecheck |
| 18 | Five mismatches between the live evidence fetcher and the reference observer (see M2 entry) | Window anchored on the wrong charge, unsorted lists, a comment header leaking into classified text, links via the first ticket only, wrong ticket key on refunds | Each fixed before going live; ticket header stripping is round-trip tested | `5592f92` | Comparing fetcher with reference observer |
| 19 | "Remove demo data" would have cleaned only the first 20 stored records before trashing the project | A single page of app storage was read | Paged sweep of app storage | `40753a9` | Reading the code before running it |
| 20 | `forge logs` showed too little to count results | It prints 20 lines by default | Counts checked with JQL, later with `--limit` | none | Live run |
| 21 | Explanations read wrongly: a conceded non-refund item said "Evidence cancelled before the charge"; a check with only evidence against us was called a conflict; a dropped-refund incident was titled "charge problem"; policy exhibits showed a page id | Explanation text did not distinguish these cases | Tests written first, then the wording fixed | `c5bb4ec` | Reading the panel's explanations |
| 22 | An unread source would have looked empty (an unread refunds table becomes "no refund owed") | Collectors could not tell "not read yet" from "read and empty" | Collectors take a list of pending sources and emit nothing from them | `a6727b9` | Design review before shipping |
| 23 | `app.rovo` metadata required for `rovo:mcp` from 5 Jan 2027 is rejected by `@forge/manifest` 13.9.1 | Schema lags the documentation | Resolved 29 Nov: the current schema accepts it and a deploy succeeded (`2cc697b`) | `b52e221`, `a698c2d` | Documentation check |
| 24 | New apps need a Developer Space, which the CLI cannot create | Platform limitation | Created once in the developer console | `1fb3d02` | Documentation check |
| 25 | Review round 1 findings (see that entry) | Various | Fixed, except items deliberately deferred (dispute stages, other networks) | `5a97064`, `5783af0`, `8d7605d`, `1e9f426` | Internal and external review |
| 26 | `Causes` links were stored backwards: INC-1 read "causes DEP-1", and support tickets appeared to cause the incident | Jira's issue-link create call reads opposite to its field names (the `inwardIssue` performs the outward verb) | Links written with the cause as `inwardIssue`; readers follow only "is caused by" | `5783af0` | Reading a live incident's links while fixing review items |
| 27 | Setting up demo data again after removing it failed: "Project 'Customer support' uses this project key" | Projects in the Jira trash keep their keys and names | Setup picks the next free key (SUP2, INC2, DEP2) and records its choice | `1e9f426` | Live run (remove, then set up again) |
| 28 | The demo made before the review could not be removed by the new removal code | It predated the dispute ledger and was generated by an older generator | A narrow legacy path: deletes only work items that carry the demo label and whose app-stored record names a demo dispute id | `1e9f426` | Live run |
| 29 | The panel never showed the checklist's Fight before Accept during a live re-collection | The processor check did no work of its own, so the record moved past Fight within milliseconds, and the panel's follow-up request always arrived after it | Evidence kept per stage of each run; a light resolver answers for the stage an event names; the processor check reads the processor's view at that stage (D-21) | `f7a1441` | Frame-by-frame capture of a live take |
| 30 | The rebuilt demo counted 211 customers not yet disputed instead of 212 | A ledger entry from a dispute sent by hand in an early live webhook test (`dp_live_0039`) survived resets, because removal only knew demo and test ids, though its project was trashed. Its key (DSP-64) would also have collided with the next dispute | Removal also deletes ledger entries for test disputes and for every work item in a disputes project it trashes; the prefix check compares exactly, since LIKE escaping depends on the SQL mode | `86b0129`, `379bda4` | Logging the excluded order, then the orphaned ledger row, on the live incident page |
| 31 | "Remove demo data" stopped twice with a 25 second timeout | The last call deleted intake markers one by one, four projects, a space and the SQL rows in one request; the extra ledger queries tipped it over | The record sweep deletes a page in parallel, and the end of removal is one bounded call per phase, resumable | `20d9a56`, `71c2a64` | Live run |
| 32 | After a rebuild, every dispute lost its customer messages; 60 of 63 reached their intended recommendation | The app's JQL resolved the reused key SUP to the deleted project that had held it (as the app, the ticket opened and Browse was granted, yet "project = SUP" found nothing and "project = <id>" found it); a search as a user was correct | Source projects are searched by their current id from the project API, falling back to the key | `437f649` | "Check the demo disputes" after a rebuild, then narrowing the query live |
| 33 | MCP clients signed in but could not list tools again ("not allowed to expose its tools") on the development site | Atlassian's MCP endpoint refuses an app installed in both Jira and Confluence on a site (known Atlassian issue). The 29 Nov workaround no longer survives reinstalling Confluence | None in the app. Tools list whenever the site has the Jira install only, so the MCP shot is filmed in that state and Confluence is installed again afterwards; `mcp/skill.md` says so | none | Live MCP client |
| 34 | Right after "Collect evidence again" finished, the hero panel briefly showed "Record edited outside Exhibita" | A save writes app storage and then the work item copy; the panel read both between the two writes, saw them differ and called it an outside edit | A mismatch is read again after 1.5 seconds before it is reported; a real edit still differs on the second read | `0050b0d` | Frame-by-frame review of a rehearsal take of the flip |
| 35 | At 250% zoom the exhibit lozenges read "Re..." and "Rec...", "Exhibit C" broke over two lines, and "Met" read "M.." | Each exhibit and checklist row is one row that does not wrap, so on a narrow page the browser shrank every item in it, labels included | Short labels, lozenges and exhibit citations keep their full width; the longer description beside them wraps | `39c004c` | 250% layout test in rehearsal |
| 36 | On a brand-new site, Check the demo disputes reported 28 of 63; the flip dispute's neighbours read Investigate instead of Accept | Setup files 63 disputes at once and each collection writes the dispute record after every source, about 440 property writes in two seconds. Jira answered 429 to 45 of them; the write threw on the first 429, so 35 records were left half read | The record write retries 429 and brief 502/503/504 with Retry-After or backoff plus jitter (5 tests); the demo check names an unfinished collection instead of calling it a wrong recommendation | `a20bb9d` | Judge dry run on a fresh site, then `forge logs` |
| 37 | Submit to network failed with Jira's own "couldn't find validator" message on the older demo site | That site's dispute workflow was created by the development install, so its validator points at the development environment. Setup reused it and warned that the submit check was missing | None needed for judges: a fresh site gets a workflow bound to the installed environment (checked). The warning on the setup page already says what to do | none | Judge dry run |
| 38 | An empty final search page could let a dispute through after support disappeared | A missing project returned the same empty list as a project with no matches | Verify the numeric id again on empty or multi-page results | Local, D-56 | Jira user search and a local validator reproduction |
| 39 | A week included an overdue $32 and a status count included the current dispute | The read tools gave combined totals and individual rows | Give separate deadline totals and current statuses of the other disputes | Local, D-55 | Live answers and local checks of the tool output |
| 40 | An old confirmation removed a new demo | Removal followed whichever setup was current | Check the setup the admin saw on every step | Local, D-58 | Two admin tabs before and during removal |
| 41 | A $7 balance appeared as $22 | A legacy cancellation on the uncertain half of a duplicate took the $15 return | Count the return against the confirmed debt first | Local, D-51 | Refund histories and a reduced Incidents case |
| 42 | Retried intake replaced another dispute or filed it twice | A reused Jira key outlived its project | Check the original id and the timing of an interrupted create | Local, D-52 | Eight combinations of moves, deletions, receipts and retry order |
| 43 | Submit passed after a new collection failed or found a denial | The last read had started before the new collection | Recheck the saved record by id before approval | Local, D-07 | Delayed source reply |
| 44 | A pack used evidence from before the case changed | Looking up an earlier page took time | Recheck the open case and evidence before publishing or reusing a pack | Local, D-07 | Delayed page lookup |
| 45 | An incomplete support conversation passed the gate | Jira reported a comment but returned an empty page | Stop collection when the page ends early | Local, D-07 | Truncated response and recovery |
| 46 | The panel still said Fight after collection ended | A preview outlived the run | Clear previews at completion or failure and ignore late replies | Local, D-21 | Reordered events and replies |
| 47 | The queue missed a deadline or a change of day | The view only refreshed on user action | Schedule the next read from all visible deadlines and UTC midnight | Local, D-55 | Clock tests including a row beyond the first 15 |
| 48 | An interrupted cancellation offered the refund again | The decision was saved before the queue update | Finish that row's cancellation on retry | Local, D-51 | Stories 2422001 and 2422005 |
| 49 | Setup reused the wrong submit check on a site with two installations | Workflow names are global but each validator reads one environment | Verify the validator, isolate incompatible workflows and check the draft before publishing | D-07 | Live development setup and six failing tests |

### Milestones reached

| Milestone | Reached | Evidence |
|---|---|---|
| Docs-first repo: spec, architecture, D-01 to D-10, invariants, roadmap | 26 Nov | `0ebcdce`, `bf9861c`, `8901e92` |
| 15 platform facts checked against the Forge docs | 26 Nov | `0ed1847`, SPIKES part 1 |
| Deterministic core: rubrics for five reasons, normaliser, lexicon, 66 tests | 26 Nov | `7022e40` to `7a506ff` |
| First deploy and install on the development site | 26 Nov (evening) | `1fb3d02`, `887731d` |
| M1 slice live: webhook to work item to panel | 26 Nov (evening) | S4, S5 |
| Submit gate live on the dispute workflow, then hardened (D-11) | 26 Nov (night) | S8, `efbf8a7` |
| Demo world built on the site by the 11-step wizard: 60 disputes, 29 tickets, 3 incidents, 3 deploys | overnight | `40753a9` |
| Hero dispute (DSP-47) shows Accept with cited sources | overnight | `5592f92` |
| 60 of 60 demo disputes reach their intended recommendation live; validation suite 10/10 live | overnight | `fee1af5` |
| Live evidence arrival in the panel (S10) | overnight | `a6727b9` |
| Live spikes: 9 of 13 pass (S1 to S5, S8, S10 to S12); S6, S7, S9, S13 pending | overnight | SPIKES part 2 |
| 224 unit and validation tests passing | overnight (`a6727b9`) | `npm test` |
| Review round 1 fixed and verified live: 63 of 63 demo disputes as intended, validation 10/10, all 8 platform checks, the hero flips Fight to Accept, signed webhooks enforced | 27 Nov | `5a97064` to `1e9f426` |
| 364 unit and validation tests passing | 27 Nov | `npm test` |
| Panel header, causal chain and confirmation dialogs verified live; 437 tests passing | 2 Dec | `e892efc` to `20d9a56` |
| 441 tests passing | 5 Dec | `npm test` |
| 443 tests passing (31 files) | 5 Dec (`32e54c7`) | `npm test` |
| 544 tests passing (38 files), local branch only | 18 Dec | `npm test` |
| 3,497 tests passing in 100 files, local branch only | 19 Dec | Full suite, type check, Forge lint and two consecutive reviews without a high or medium finding |
| 3,505 tests passing in 100 files, local branch only | 19 Dec | Setup concurrency, site-specific evidence links and three simulations of the judging dates |
| 3,519 tests passing in 100 files, local branch only | 19 Dec | Empty search pages, deadline and status counts, full suite, type check and Forge lint |
| 3,552 tests passing in 101 files, local branch only | 19 Dec | Three judge dates, overlapping actions, refund and intake retries, type check and Forge lint |
| Demo world rebuilt for the film (hero DSP-4); first filming session recorded; MCP shot recorded with the Confluence workaround, then all nine platform checks pass | 5 Dec | live |
| Second filming session: gate refused the hero, DSP-56 pack built and submitted, 38 accepted, 212 refunds queued (SUP-28), cost bug DEP-4, test dispute DSP-64 with hold and triage notes | 5 Dec | live |
| Voiceover recorded (70 takes, 43 lines, two lines re-recorded); full cut with sound, 3:59, -14 LUFS, captions, 4K master | 6 Dec | cut v1 |
| Film rebuilt as motion graphics around the real footage (evidence room, the amber thread, 87 self-made sound effects) | 7 Dec | film v2 |

---

## Recovering from a slow service project (20 Dec 2026)

- The 2.2.0 development setup finished without intervention. Production 3.13.0 reached the 25-second limit while creating Customer support. One Resume let it finish after the earlier request's claim expired. All 63 recommendations, ten validation cases and nine platform checks then passed.
- Two page tests failed before automatic continuation. A second timeout still leaves the admin in control. Three backend tests exposed the missing project-step signal and a delayed request that could create a project for a replacement run, including a change between the two state reads. The page now sends the run id and setup checks it before and after taking the claim (D-62).

## Project creation and refund guidance (20 Dec 2026)

- Creating a service project and assigning its roles used to share one invocation. After a timeout, the lock message assumed another tab was open. Setup now saves the project id and verifies it before role assignment on the next call. An interrupted request can hold the lock for up to one minute (D-61).
- Jira suggested completing a held refund after accepting the same dispute. The evidence panel, internal note and analyst guidance now warn against paying twice. The separate Jira suggestions are outside the app's control. A retry recognises an existing hold note from the previous release.
- Seven new tests failed first. They cover the two project types that need roles, a replaced project, an interrupted request, Accept versus Fight guidance, the hold note and a retry across the upgrade.

## Refund tracking after a new dispute (20 Dec 2026)

- On a fresh installation, all 63 decisions, ten validation cases and nine platform checks passed. The workflow blocked the missing refund and allowed the signed delivery. The incident reached 39 accepted disputes and $6,166.00 including fees.
- After acceptance, the queue correctly excluded ORD-10039. The tracking ticket still listed the order and encouraged payment. A second test interrupted the run after Jira created the ticket and before any queue entry existed. The ticket incorrectly claimed cancellation had succeeded. Both tests failed first.
- The change labels the original figures, removes the sample payment list and directs the reader to check the current records. Exceptions retain their order references for review. The change only affects newly created tickets (D-60).

## Development installation on the judge test site (19 Dec 2026)

The release review reopened before the submission deadline. An isolated development environment avoided changing either of the older installations on the filmed site. Jira and Confluence shared a single installation on the judge test site. All nine platform checks passed. Setup reached 63 of 63 recommendations and 10 of 10 validation cases, but step 5 warned that the existing workflow lacked this installation's submit check.

Six new cases failed before the repair. Setup had treated the global workflow name as enough to map the dispute type. It now verifies the validator and uses an environment-specific workflow when the name is occupied by a different one. A missing or conflicting check on that second workflow stops publication. Existing workflow definitions are left alone.

## End-to-end checks with simulated services (19 Dec 2026)

The rendered pages drove the real handlers and intake consumer against synthetic Jira, Confluence, storage and queue responses. The walkthrough ran on 5 January, 31 January and 3 February 2027. Each run restored the demo after accepting 39 disputes and recording $6,166.00. All three kept 63 of 63 recommendations, 10 of 10 validation cases and the change from Fight to Accept for ORD-10001.

The overlap test SHOWN-2 used to accept a pack built during an unfinished collection. It now expects the build to stop, then checks that a fresh build succeeds after collection. The final recommendation stays Fight. The last record checks narrow the interval where a change can be missed. Jira transitions and Confluence writes remain separate operations.

## Search results and read-only answers (19 Dec 2026)

### Observed on the submitted version
- The existing demo matched 63 of 63 disputes, 10 of 10 validation cases and nine platform checks. Refreshing ORD-10001 showed Fight and then Accept. INC-1 had 38 disputes, $6,062.00 in cost and 212 customers owed $30,859.00. All three action dialogs were cancelled.
- Signed-in Jira requests for a missing project returned 404 for the project and 200 with no matches for its search. An existing dispute was found by external id without a project clause. These requests do not establish app permissions or indexing time after creation.
- One answer called five weak disputes worth $608.00 due this week, including $32.00 already overdue. Another gave 38 other disputes and listed statuses adding up to 39. Explicit follow-ups separated the groups correctly.

### Reproduced and repaired locally
- The validator allowed submission if support disappeared between lookup and an empty result. The first fix still trusted a match on an earlier page. Eight tests failed before their respective fixes. The reader now checks the numeric id and verifies it again after empty or multi-page searches. A separate check covered unchanged, renamed, replaced and missing projects with a nonempty last page.
- The read tools now report upcoming, overdue and unknown deadline totals, plus the other disputes by current status when the whole incident is visible. Three tests failed before the change. One additional test checks four upcoming disputes worth $576.00 plus one overdue for $32.00. A 31-item check covered the list limit and visibility.
- All 3,519 tests passed, as did type checking and Forge lint. Two shuffled follow-up runs passed 975 and 1,075 tests. A simulated judge run on each of 5 January, 31 January and 3 February reached the original demo numbers, accepted 39, filed the $6,166.00 cost bug and restored all 63 disputes after reset.
- The fixes remain local. Check the extra project read against validator timing and verify the new answers in a development installation once releases are permitted.

---

## Evidence links on a reused process, local checks (19 Dec 2026)

- Two synthetic sites used the same work item keys in one process. The second site's Jira and Confluence evidence links pointed to the first. A later submission also passed when the site address was unavailable. [Forge can reuse a process across sites](https://developer.atlassian.com/platform/forge/shared-responsibility-model/). These tests establish the code path only.
- Removed the shared address cache. Every collection and fresh submission check asks Jira for the address once. The panel uses local paths for evidence from the released collector and keeps policy version numbers (D-54). Existing Confluence pages are unchanged.
- Four new tests failed first. The full suite then passed 3,505 tests in 100 files. Type checking and Forge lint passed. Eight extra cases covered reused processes, site address failures, recovery and restricted pages.
- Two more local reviews ran 910 tests in 31 files and 1,021 tests in 28 files in shuffled order. The first checked setup races, intake, source access and decisions. The second checked the gate, older records, removal, scale and page actions. Neither identified another high or medium defect.
- With the local clock set to 5 January, 31 January and 3 February 2027, each demo reached 63 of 63 and 10 of 10. The recommendation split, the change for ORD-10001, submission checks, pack, refund hold, acceptance of 39 disputes, $6,166.00 cost bug and reset all passed.

---

## Overlapping setup requests, local checks (19 Dec 2026)

- The installed SQL runner calls the schema endpoint twice for its own table and once for each of 23 migrations. That leaves no spare call if Forge counts all 25 against the [per-minute limit](https://developer.atlassian.com/platform/forge/limits-sql/).
- A page that read the list just before the install event finished tried to make call 26. It now checks the list again after taking the lock. A missed storage read now retries the claim, and a call without confirmed ownership never releases another caller's lock (D-35).
- Four new cases failed first, then passed. All 3,501 tests passed, as did type checking, Forge lint and 25 extra checks of overlapping calls and failed reads. Live quota accounting is still unverified.

---

## Stress testing and repeated review, not released (19 Dec 2026)

Same local branch as the entry below. Nothing here is deployed, and none of it has been checked on a live site.

### How it was tested
- Every call the app makes was failed in turn, before and after it took effect, through setup, intake, collection, the bulk actions and removal. Random disputes were checked against rules that must always hold, and the real page code was run with slow, failed and repeated answers.
- Then rounds of independent review: each reviewer attacks one area of the merged code, a second tries to disprove each finding, and only findings reproduced by a failing test or an unavoidable code path are fixed. Round 1 confirmed 66 reports, about 45 separate defects once repeats were removed. Round 2 confirmed 57 more, round 3 another 20, round 4 about 55 reports, six of them high, round 5 another 16, two of them high, and round 6 another 55, twelve of them high. Each set of fixes was itself attacked before it was merged, which caught one serious regression.
- Random stories (refunds, disputes, credits and lost answers in any order) are checked against a separate count of what the customer is owed.

### Broke
- **Money:** accepting a small dispute could cancel a larger refund, one disputed amount could settle several refunds or both halves of a duplicate payment, and a refund on another charge could concede a dispute it had nothing to do with.
- **Lost or doubled work:** a dispute could be dropped for good when a saved call lost its reply, or get two work items. Two incidents could queue one refund.
- **Evidence:** who wrote a ticket message came from a property anyone who can edit the ticket can change, and a ticket opened after setup was never read while the record said there were none.
- **Removal:** it trusted project keys, so it could delete something a person made later under the same key, and one refused page delete blocked it for good.
- **Keys:** a Jira key was taken for the work item it once named. After a move and a project made again, removal could delete a person's own work item.
- **Refund credits:** the processor gives one refunded total per charge, and the app kept working out again which refund that total had paid, from states its own actions change. An amount still owed could drop out of the queue, or two queued refunds could add up to more than was left. Four rounds each found a new form of this.
- **Recorded facts:** an incident that was moved or deleted dropped out of the evidence without a word, so an Accept became a Fight that the submit gate let through.
- **What a person sees:** a dispute somebody cannot open could be worked out from totals or action results. One failed read could hide the dispute queue, or leave the setup page loading for good.
- **Merging found three more.** Each fix passed alone. Together, removing the demo deleted the collection progress of real disputes, because one change had split that entry into several and the other still looked for a single one; a retry was asked for with no valid delay, which could lose a dispute; and the reader for many records skipped a correction the reader for one makes, so two pages could name different card networks.

### Fixed
- D-26 to D-59 record the decisions. Each fix has a test that failed first.

### Learned
- When each round finds a new form of the same fault, the structure is wrong, not the last fix. Random stories with one order hid the refund faults that need two orders or two incidents.
- A stand-in hides what it leaves out. The test Jira never moved a work item, and the test database dropped the indexes, so neither the key fault nor the cost of a query could show.
- Parts that each pass their own tests can still disagree about a shared format, so the full suite, the failure sweep and a fresh review run again after every merge.

### Result
- The integration baseline passed 3,282 tests in 99 files. After the fixes, 3,497 tests in 100 files passed. Type checking and Forge lint passed.
- In story 1200037 the worker could stop between the settlement and the queue update. Recalculating from the old row put $25 back on a charge the dispute already covered. Both the interrupted and uninterrupted paths now release $96 in the reported case. The test also varies the amount returned on the first charge.
- New histories 1010029, 1010091 and 1010184 exposed stale keys and duplicate cleanup during removal. Refund stories 1300026, 1300088, 1630821, 1644069 and 1714474 exposed missing or misapplied balances after older writes. The last let an $89 dispute through for $40 of refunds. Each case passed on replay after the repairs.
- The complete long run passed all seven failure scenarios, both money models over 130 seeds starting at 1809000, 200 site histories from 1554000, 60,000 decision comparisons with seed 111882 and 240,000 messages with seed 494105.
- Round 7 found a high severity error. A denial about another order blocked submission on a confirmed delivery. Four failing ticket cases now pass, as do the six cases that must still block. The revised reader passed 240,000 further messages with seed 750913.
- Rounds 8 and 9 were separate self-reviews of the merged code. Neither found a high or medium defect. Round 8 ran 822 tests plus 9,600 balance and ordering checks and five retry probes. Round 9 ran 1,100 tests plus 552 settlement cases, six archive checks and four policy changes after collection.
- The local demo still gives 40 Accept, 12 Fight and 11 Investigate out of 63. ORD-10001 changes from Fight to Accept. INC-1 starts at 38 disputes, 212 customers and $6,062.00. The test dispute takes it to 39, 211 and $6,166.00.

### Open
- **To check live after the freeze**, because tests here run against stand-ins for Jira, Confluence and Forge:
  - the new table changes, nested queries, conditional inserts, unions and changed row counts on Forge SQL, with 25 calls to the schema endpoint on a fresh site;
  - how Jira reports a missing project or archived item, and a project without a security scheme;
  - whether a delete follows a moved key and a recreated project reuses numbers;
  - the actual workflow validator timeout;
  - that Jira accepts the dispute id when a work item is created and finds it by search soon after, including after a lost reply;
  - deleting single work items, projects and the Confluence space with the app's own permissions, and whether a deleted project's key is free at once;
  - finding a later support ticket by the order id in its text;
  - how long the queue really waits before it delivers a failed event again;
  - page layout, work item links and screen reader labels in a real browser, and the agent's answers.
- **Archive limit.** The owner kept the judge reset. The confirmation warns that an archived item after a gap of 400 numbers can be lost permanently.
- **Retention.** The owner has yet to decide whether to add deletion of an individual real dispute.
- **Owner's decision:** the app does not ask for the scope to delete single Confluence pages. Adding it makes a new major version that every site must approve. Without it, removal lists the demo pages left in a space that stays.

---

## Regression fixes, not released (18 Dec 2026)

Work on a local branch. Production stays frozen until judging ends, so nothing here is deployed and none of it has been checked on a live site.

### Broke
- A second round of testing, aimed at failures and unusual data and not at the demo path, reported 32 findings, 16 of them serious. The common thread was money and timing: a part payment read as none or all, a confirmation that acted on more than it showed, a submit gate that stayed open on old evidence, and totals shown to people who cannot see every dispute.
- Earlier testing missed them because the demo data has no part payments, no failing sources and no overlapping runs, and because the code between the pure core and Jira had no automated tests.

### Built
- An in-memory site for tests: app storage, SQL, Jira, Confluence, queue events and realtime, with a way to pause or fail any call. The real intake, collection, page and setup code runs against it, with all 63 demo disputes.

### Fixed
- **Verdicts (D-24):** part payments, unexplained credits, credits on another charge or after the dispute, charges the processor does not have, conflicting purchase dates, and networks or reasons with no checklist. Each now goes to a person.
- **Submit gate (D-25):** stale evidence, overlapping runs, unreadable policies and later customer replies.
- **Bulk actions (D-23):** reviewed tokens, eligibility, live credit check, access to the whole cluster, separate records for each action, plain messages when Jira refuses, and counts of only what is left to cancel.
- **Duplicate payments:** a proactive refund goes on hold whether the dispute or the queueing comes first. If the hold fails, the event is delivered again.
- **Queue and setup:** every open dispute is ranked before the list is cut, a Mastercard dispute is no longer labelled with a Visa code, setup refuses to start over existing records, and removal deletes only test disputes the setup page recorded.
- Three independent reviews of the changes then found more, also fixed: a credit could hide a refund that was never sent, a refund with no charge on record dropped out of what is owed, a failed page reload discarded the result of a running action, and one count still reached the agent's answer.

### Result
- 544 tests pass, up from 448. Each fix had a test that failed first, apart from the page itself, which has no automated tests. The demo path gives the same figures as before: 40 Accept, 12 Fight and 11 Investigate, 212 customers, then 39 accepted for $6,166.00.

### Open
- A refund on hold has no way back to the queue if the dispute is fought and won. The dispute's note tells the team to pay it, but nothing tracks that.
- To check live after the freeze: how Jira marks customer replies, redelivery after a failed hold, and the changed page and panel.

---

## Submitted to Codegeist 2026 (8 Dec 2026)

### Built
- **Submitted** to Codegeist 2026 in Apps for Specialized Industries, with the bonus entry Best app with Atlassian MCP. Project page: https://devpost.com/software/exhibita. Film: https://youtu.be/iZug8ibNJ7E.
- The installation link in the submission is the production link from the README, with both products (`product=jira&product=confluence`), so judges get one installation and MCP lists the tools without a workaround (D-22).

### Changed
- Production is frozen from here until judging ends: no further production deploys. Fixes, if any, go to development and staging only.

---

## One installation across Jira and Confluence, now in production (7 to 8 Dec 2026)

A developer community thread pointed the way. Its reporter's app declares `app.compatibility` (Jira required, Confluence optional), so Jira and Confluence are one installation, and its MCP tools listed when the toggle was turned on while that installation was Jira only. Atlassian staff replied that the error is unintended and that a fix was rolling out. Declaring the same compatibility makes Exhibita one installation with one storage rather than two, which clears the MCP issue above. (D-22)

### Built
- **Staging first (7 Dec):** on the brand-new test site, staging installed in Jira with Confluence connected to the same installation. Setup gave 63 of 63 with the Confluence policy pages.
- **MCP proven (8 Dec):** after a fresh OAuth sign-in for that site, the MCP client listed all six staging tools and `queue-summary` returned the queue (63 disputes, 12 Fight, 40 Accept, 11 Investigate). The error came from the two-installation layout, not the tools.
- **Production moved (8 Dec):** removed the separate production Confluence installs on the two demo sites, deployed production with the new manifest, and connected Confluence to each Jira installation. Both show one installation, "Jira (required)" plus Confluence. This deploy also shipped the plural and setup-copy fixes from the judge-readiness review.
- **Judge path, end to end:** on the test site, removed the demo data and the staging install, then installed from the public link. The dialog now installs Jira and offers Confluence as a box to tick (unticked by default); ticked it, and both installed in one go. Setup finished 63 of 63. Turned on the tools in Connected apps, where Exhibita shows "2 connections". The MCP client listed the six production tools, and `evaluate-rubric` answered in 4.2 s, including the "overlapped, but is not linked" note.

### Broke
- **Setup stopped once** at step 3 ("Jira took longer than Forge allows for one request") right after the previous demo projects were deleted on that site. Clicking the button again resumed and finished. The setup page already explains this.

### Changed in the docs
- Install steps say to tick Confluence. `mcp/skill.md` drops the five-step workaround and keeps one paragraph for sites installed before 8 Dec.

## Judge-readiness review (7 Dec 2026)

### Fixed
- `b150a34`: the incidents view read "Accept 1 disputes" when one dispute was left; counts of disputes, refunds and customers now take the right number. The workflow no longer says Submit to network sends the defense to the card network: it marks the defense as submitted in the processor's portal, which is all Exhibita does. Setup copy gives the real 63 disputes and about 2 minutes.
- `ad1cf9f`: the README walked the incident before the test dispute, so it said Accept 38 where the testing steps said Accept 39. Both now follow one order: the flip, the defense pack, queue the refunds, a test dispute, then accept all 39 and file the cost bug. A scratch run of `generateWorld` (seed 20261126) confirmed the counts in that order: the test dispute goes to ORD-10039 ($89.00), giving 39 disputes, 211 customers not yet disputed and a cost bug of $6,166.00 with fees.

---

## Judge dry run (7 Dec 2026)

### Built
- Installed the production app from the judge link on two clean sites: a brand-new free site with no Rovo, and the older demo site with its development install and demo data removed first.
- Walked the whole judge path. Setup took 1 min 50 s on both. On the older site: 63 of 63, validation 10 of 10, the flip, the incident (queue 212, accept 38, cost bug filed as DEP-4), the defense pack with a SHA-256 fingerprint, a test dispute that appeared in 7 s with the held-refund note, the command center, and both Rovo agent entries answering from live data. On the fresh site: the flip and the submit refusal with Exhibita's own reason.
- Docs brought in line with what judges see: one install dialog now adds Jira and Confluence together, setup is about 2 minutes, the Rovo agent is listed twice on a site with both products, a requirements line, a 15-minute orientation box, and a list of spot-check orders that are not on the scripted path.
- Command center: the ready-to-submit tile's subline now says it counts all open disputes.

### Broke
- 28 of 63 on the fresh site (row 36). Collect evidence again fixed each one, which pointed at collection rather than the decision engine; the logs showed 45 rate-limited record writes in two seconds.
- On a brand-new site the Confluence half of the install failed once; Install again succeeded. Probably the site was still provisioning. Documented.

### Fixed
- `a20bb9d`: the record write retries rate limits. The new tests failed before the change. Deployed to production as 3.10.0, then verified on the fresh site: Remove demo data, Set up demo data again (2 min 5 s), and the first check read 63 of 63. `forge logs` for the run showed 63 disputes created, no failed collections and no 429s. The defense pack, Submit to network on ORD-10252 and a test dispute (5 s) all worked there too.

### Learned
- A site that has had demo data before does not show load problems that a brand-new site does. Dry runs need a fresh site.
- Typing into Rovo's agent search while focus is on the work item sends Jira keyboard shortcuts ("i" assigns the item to you). Harmless, but click into the field first.

---

## Film v2 (7 Dec 2026)

**Built**
- The first cut was honest but plain: small crops of the app floating on black. The film is now rebuilt around one idea, Exhibita's own line "Every claim, an exhibit." It is set in a dark evidence room. The real app fills the frame, with the proof in focus and the rest of the page dimmed behind it, and kraft evidence tags name each exhibit.
- One motif runs through it, an amber thread that only ever connects things that are really linked, the same rule the product follows. It stops short of the card in the opening, hits the workflow gate and stops, passes through when the gate opens, runs from the deploy to the incident to the disputes, and fans out to the 212 customers who never disputed.
- Numbers count up, a field of 250 dots shows the 38 who disputed and the 212 who did not, and the lines that carry the argument land as full-frame type.
- 87 sound effects (whooshes, stamps, a gate latch, ticks), all synthesised from noise and sine waves, placed from cue lists written next to each scene.
- The voice, the music and every honest-timing rule from the first cut are unchanged: the flip still plays uncut in real time, and compressed waits are still labelled.

**Broke, then fixed**
- The first full render ran out of memory (ten renderers each decoding the footage twice). Four renderers with a capped frame cache finished in 23 minutes.
- Blurring the page behind the proof was not enough to hide the twist in the opening: the word "Accept" was still readable. The opening shots use a heavier blur, and the FIGHT stamp lands where the word sits.

---

## Editing (6 Dec 2026)

**Built**
- The voiceover: 64 takes for 43 lines. Each take was transcribed locally and compared with the script to find slips; the clearest take of each line was kept.
- A cut timed to the voice. Every shot grows or shrinks by moving its in or out point, never its speed, so nothing on screen happens faster than it did live. The flip still runs uncut at real speed from the click to three seconds after Accept.
- Sound: room tone under everything, a royalty-free music bed placed so it drops out for the flip and fades on the last line, a few self-made tones, and captions. The film measures -14 LUFS, the level YouTube plays at.

**Broke, then fixed**
- The delivery ran slower than the script, which put the film at about 4:25. A gentle 10% tempo change (pitch unchanged) and shorter pauses inside lines bring it to 3:58.
- Two clean-up filters (a time-stretcher and noise reduction) made some words harder to make out. Re-transcribing every processed line caught it; both were dropped.
- Stretching one shot to fit a longer line ran past a click into the next page. The shot now grows from its other piece.
- Crop marks landed in the middle of words. They now snap to whole words read from the frame, and are left off where running text has no room for them.

- Two lines were re-recorded. "Refund" is now heard clearly. "Accept" and "except" differ only in their first vowel, and the transcriber still guesses "except" on every take, so the take was chosen by measuring that vowel: the most open one, matching an "accept" earlier in the film that the transcriber does hear correctly. The dialog on screen and the caption both say Accept.

**Open**
- Superseded by film v2 (above).

---

## Filming (5 Dec 2026)

### Built
- **The demo world was rebuilt for the film** on the development site (4.41.0, the same commit as production 3.9.0). Jira assigned new keys: the hero is now **DSP-4** (249.00 USD, credit not processed, order ORD-10001), the fight case is **DSP-56** (189.00 USD, item not received), and the hero's support ticket is SUP-4.
- The first filming session covered the queue, the customer's story, the hero at rest and its flip, the fight case, the incident chain, the triage rule and the agent's tools. Neither dispute's status was changed, so the second session (accepting, building the defense pack, the submit gate) starts from the same state.

### Verified live (development site, 4.41.0)
- **The hero flip on DSP-4**, five takes: the panel showed Fight for 0.4 to 0.5 seconds in three takes before Accept, and no take showed the "Record edited outside Exhibita" warning or a layout jump.
- **The Incidents tab** reads 38 disputes, $6,062.00, and 212 customers owed $30,859.00, matching the rehearsal.
- **Rovo on DSP-56** argued the cardholder's side with cited exhibits (B, and E marked Inference), named no outside products and gave no odds.
- **MCP**, with the workaround from "The MCP issue returns": uninstalling Exhibita from Confluence and turning tools off and on in Connected apps listed all six tools again, and `evaluate-rubric` on DSP-4 returned accept, checklist fight, `changedByChallenge` true, with the same reason as the panel, in 3.9 seconds. Exhibita was then installed in Confluence again, and all nine platform checks pass.

### Verified live in the second session (the one-way actions, each done once)
- **The submit gate refused the hero.** Moving DSP-4 from Collecting evidence to Submit to network failed with "Exhibita recommends accepting this dispute: The refund service marked REF-1001 as sent, but the processor shows no refund on the charge ch_demo_0001. ..." and the status stayed Collecting evidence.
- **The defense pack for DSP-56** was built in under 3 seconds. The panel said "Defense pack ready ... Its fingerprint still matches the evidence", and the Confluence page is titled with DSP-56 and carries the SHA-256 line. DSP-56 then moved to Submitted with no refusal.
- **Accept 38 disputes** counted down in steps of six (38, 32, 26, 20, 14, 8, 2) and finished in about 66 seconds with "All disputes accepted": no dispute left for review and no unfinished run. **Queue 212 refunds** finished in about 8 seconds and opened SUP-28. **File cost bug** created DEP-4, "DEP-1 has cost $6,062.00 in disputes so far", whose description says causation comes from explicit links, not from timing.
- **The first test dispute since the rebuild** became DSP-64 after 7 seconds. Exhibita's note on the held refund is an internal note, as fixed in `d912b02`, and the Exhibita Analyst triage note (Recommendation: Accept, exhibits B and C cited, coverage Weak, no odds) had landed by the time the comments were opened, about 30 seconds after the send.

### Open
- **The Incidents tab jump** is still not explained. It happened again right after confirming Accept and right after confirming Queue, and not after File cost bug, as in the rehearsal. The film's shots frame the bottom of the tab, and the view was put back within a second each time.

---

## Rehearsal fixes (5 Dec 2026)

### Fixed
- **A false "Record edited outside Exhibita" warning after collecting evidence.** In the first rehearsal take of the hero flip, the panel showed the warning for one frame as collection finished, then dropped it. Saving a record writes Exhibita's own storage first and the work item copy second, and the panel's final read landed between the two writes. Reconciling now reads again after 1.5 seconds before it reports a changed copy (`reconcileSettled` in `src/core/record.ts`). Four new tests cover it, and they failed before the change. The next four takes, at 200% and 175%, showed no warning.

- **Exhibit lozenges cut short on a narrow page.** At 250% zoom (a 768 px wide page) the exhibit rows showed "Re..." for Record, and the checklist showed "M.." for Met. These rows are single lines that do not wrap, so the browser shrank every item in them. The short items (exhibit letter, lozenge, exhibit citation) now keep their full width and the description wraps. Checked live at 250%: every label reads whole.

- **Exhibita's own notes were replies to the customer.** The rehearsal's test dispute showed the note on the held refund ("Accepting this dispute returns the money; fighting it means the queued refund should be paid instead") as a public reply, not an internal note. Every comment Exhibita posted was public in a service project: the held-refund note, the defense pack note and the reason posted on each accepted dispute. Each call now states who may read it (`commentRequest` in `src/core/comment.ts`): Exhibita's notes are internal, and only the demo's seeded customer messages stay public. Two new tests cover it, and they failed before the change. Checked live: the next test dispute's note is internal.

- **Rovo named real products.** One of three rehearsal answers on DSP-47 suggested searching "Zendesk or Intercom logs". The agent instructions now say to name only the systems, companies and people the tools return, and to describe a record instead of suggesting an outside product. The next answer named none and cited exhibits E, B and A.

### Verified live (development site, 4.35.0)
- 63 of 63 demo disputes as intended; validation suite 10 of 10; the Incidents tab reads 38 disputes, $6,062.00, and 212 customers owed $30,859.00.

- Session B run end to end: the submit gate refused the hero ("Exhibita recommends accepting this dispute: The refund service marked REF-1001 as sent, ..."), the defense pack for DSP-47 built in under 2.5 seconds and its page names DSP-47 with the SHA-256 line, DSP-47 then submitted. Accept 38 disputes finished with every dispute accepted and none left for review, Queue 212 refunds opened SUP-28, and File cost bug created DEP-4, "DEP-1 has cost $6,062.00 in disputes so far", linked to DEP-1.
- The MCP shot works with the Jira install alone: six tools, and `evaluate-rubric` on DSP-12 returns accept, checklist fight, changed by the challenge.

### Open
- **The Incidents tab jumped to the top of the page** a quarter of a second after confirming Accept and after confirming Queue, so the progress line and the result went off screen. File cost bug did not jump. A temporary probe on the development site (a dialog and a fake busy state, with the trigger disabled or not, a spinner, and a read-only resolver call) did not jump in six runs, so the cause is not found yet.

### Learned
- How long the panel shows Fight before Accept depends on when the server answers: about half a second in three takes, not at all in one. The edit can hold that frame if the cut needs it.
- Stopping `forge tunnel` by killing its process leaves Forge routing the development app to the local machine, and the page never loads. Only Ctrl+C in a terminal ("Tunnel stopped.") clears it.

---

## The MCP issue returns (5 Dec 2026)

### Blocked
- **An MCP client could sign in but not list tools** on the development site: "App ... is not allowed to expose its tools over the external MCP endpoint on this site" (error -32014). It is the Atlassian issue from M4, part 3, which is still open (Atlassian staff last wrote on 4 Nov that a fix was rolling out).
- **The 29 Nov workaround now holds only while Confluence is absent.** Uninstalling the Confluence install and turning tools off and on in Connected apps made the client list all six tools, and `evaluate-rubric` on DSP-12 returned Accept with the same reason as the panel. Installing Confluence again brought the error back at once, and it was still there a minute later.
- **Turning on tools for the Confluence install is not a fix.** The tools then list, but calls run in the Confluence installation's context, whose app storage holds no dispute records, so `evaluate-rubric` on DSP-12 answered that the record was not written by Exhibita.

### Verified live (development site)
- After reinstalling Confluence: all nine platform checks pass, including "Confluence: spaces readable as the app and as you", and 63 of 63 demo disputes reach the recommendation the scenario intends.

### Learned
- Exhibita Analyst in Rovo exposes the same six tools and is unaffected. For the film, the MCP shot is recorded with the Jira install only, and Confluence is installed again before the defense pack is built.

---

## UI upgrade for the film and for judges (2 Dec 2026)

### Built
- **A fixed panel header** (`f7a1441`): a tracker of the six sources in collection order, a one-line sentence for the source just read, the checklist's own answer with its coverage, Exhibita's answer as a large word with its reason, and the Collect button, in one block that keeps its height in every state. While collecting, both answers read "Reading sources" until every checklist source is in.
- **The policy is read before the processor check** (`e892efc`), so the checklist's Fight is the complete checklist's answer when the reconciliation overturns it. The Fight sentence no longer reads "All 1 required items for Visa 13.6": it names the reason in plain words. Both new tests failed first.
- **Plain labels:** "Refund record: marked completed before the dispute" (the merchant's record, not proof the money arrived) and "Refund at the processor".
- **The incident as a chain** (`8febc06`): DEP-1, INC-1, 38 disputes and $6,062.00, 212 customers owed $30,859.00, as headings in four nodes. Larger Command center stats. The three bulk actions confirm in dialogs that lead with the consequence, under short labels.
- **The test dispute states its own timing** (`73c6225`): "Jira case appeared as DSP-64 after 7 seconds", measured in the page, and says when the customer was one of those queued for a proactive refund. The hold comment leads with "This customer's queued refund is on hold to prevent a duplicate payment" and names the incident. The MCP `evaluate-rubric` result lists the three verdict fields together.

### Broke, and fixed
- **The flip could not be seen honestly** (D-21). The first build showed the tracker stuck on Order, then the final answer. Applying each stage only when its follow-up request returned threw nearly all of them away; showing stages at once still skipped Fight, because by the time the panel asked, the record had moved on. The processor check did no work of its own (the charges were read with the order). Now each run keeps the evidence as it stood after every stage, a light resolver evaluates the stage each realtime event names, and the processor check reads the processor's view at that stage. Server logs on a live take: policies answered 0.65 s after its event, the processor check 0.58 s after its own, half a second later. A frame-by-frame capture shows Reading sources, then Fight on both rows, then Accept with the Checklist row still Fight. The Fight moment lasts about as long as the processor check really takes, a fraction of a second; nothing holds it on screen.
- **211 instead of 212** after the rebuild. The first guess (a stray test dispute, `86b0129`) was wrong: logging the ledger rows without work items showed `dp_live_0039`, a dispute sent by hand in an early live webhook test. Removal now clears every ledger entry in a disputes project it trashes (`379bda4`).
- **Removal timed out** twice. Its last call did too much in one request; it is now one bounded, resumable call per phase (`20d9a56`, `71c2a64`).
- **Customer messages vanished after a rebuild** (60 of 63). The app could open the new SUP tickets and had Browse permission, yet its search for "project = SUP" found nothing, because the key still resolved to the deleted project; by id it found them. Earlier rebuilds had used fresh keys, so this never showed. Tickets and incidents are now searched by project id (`437f649`), and the demo was rebuilt once more to collect every record with it.

### Verified live (development site)
- The take above, the chain and the queue dialog (cancelled with nothing changed), then for real: 211 refunds queued (SUP-24), a test dispute (DSP-64) that reported 7 seconds and the queued refund, the new hold comment, and the Automation triage note about 11 seconds after the work item was created. The demo was then removed and set up again for recording.
- 437 tests pass; `forge lint` reports no issues.

### Production
- Deployed as 3.3.0 (no new scopes, so installs upgrade on their own). On the production site the hero dispute shows the new header, a live re-collection steps through every source and turns to Accept, and its three customer messages are found in that site's renamed support project (SUP3), by project id.

---

## M5, part 4: the judge's path from review round 2 (29 Nov 2026)

### Built
- **"Send a test dispute"** on the setup page (`31e0a6d`). It builds a Stripe-compatible event for a demo customer an incident stopped a refund for, signs it with the site's webhook secret, and hands it to the webhook handler itself, inside the app. Calling the public webhook URL instead would have meant declaring external network access and losing Runs on Atlassian; in-process, the event still goes through the same signature check, validation and queue. Test disputes are recorded so removing the demo removes them.
- **The panel links straight to the Incidents tab** (`350226d`). The Exhibita page reads its own sub-path through the bridge's `createHistory`, so `.../incidents` opens that tab.
- **A README quick start that shows the AI in the workflow** (`0b71255`): the hero by order number, the submit gate refusing it, the incident and its actions, the defense pack, a live dispute, and a Rovo section with example questions and the Automation rule as four click steps, since Forge apps cannot ship rules. The spec's statuses now say built, cut or deferred.
- **Architecture diagram** (`docs/architecture.svg`, with a 2x PNG for slides), in the README and the architecture doc, whose module map now matches what is built.
- Smaller, from the judge review: the Fight-to-Accept banner is a discovery rather than a red error, validation suite errors are shown, error messages lose their "Error:" prefix, and the settings for real disputes sit under their own heading.

### Verified live
- **Development site (with Rovo and the Automation rule):** the test dispute became DSP-65 within seconds. Exhibita put the customer's queued proactive refund on hold with a note (they were one of the 211 queued earlier), and 11 seconds later the Automation rule posted Exhibita Analyst's triage note: Accept, citing the explicit link to INC-1. Signed intake, the double-payment guard and Rovo in the workflow, in one click.
- **Production (fresh install, no Rovo):** the test dispute became DSDP-64 and recommends Accept, traced to that site's incident and deploy.
- 433 tests pass (the three new ones cover the test-dispute event).

---

## M5, part 3: review round 2 (29 Nov 2026)

Everything since round 1 was reviewed five ways: three independent internal reviews (platform and security, the core under adversarial inputs, a judge's read of the README and interface) and the two external reviewers. Findings and decisions are in [reviews/round-2.md](reviews/round-2.md).

### Broke (found by review), and how it was fixed
- **The bulk actions could still pay a customer twice**, by six separate paths: refunds owed for reasons other than the incident survived an accept; refunds that had already reached the card were marked void; accepted orders stayed in the proactive refund queue; a queued proactive refund left the stuck refund owed; disputed orders outside the cluster could be refunded proactively; and a failed cancel was never retried. All closed, with tests that failed first (`8fad33c`).
- **One dispute that could not be accepted stopped the whole run**, and **a single deleted work item broke the page**, because a JQL key list rejects unknown keys. Disputes are now skipped with a reason, and work items are read live with bulk fetch.
- **Unknown card networks and empty cancellation fields could reach Fight** (D-20, `243f4ad`).
- **The incidents page showed totals over disputes a user cannot see** (`5348de5`, `48b11a6`).
- Smaller: 5000 JPY showed as 50; insights added currencies; deadlines read up to a day late; the queue listed disputes by an editable label; the pack could cite the wrong exhibit (`9bb0741`).

### Broke (found while verifying live), and how it was fixed
- **Queueing proactive refunds made the page say "0 customers not disputed yet, owed nothing".** The fix that cancels the replaced stuck refunds also removed those customers from "affected", which was defined as "stuck refund still owed". Orders queued for the incident now count as affected.
- **The deadline table listed a dispute due on 4 Dec below ones due on 5 Dec**, because it sorted by whole days left. It now sorts by the exact deadline.

### Verified live (development site)
Queued 211 proactive refunds (tracking item SUP-28), accepted all 39 disputes with none skipped and no refund left owed, and filed the cost bug (DEP-4). The command center and incidents page load from the ledger with bulk fetch; the panel loads with its new access check; the validation suite passes 10 of 10. 430 tests pass.

### Checked and not changed
One reviewer said Compelling Evidence 3.0 measures the 365-day window from the disputed transaction. Visa's merchant FAQ says 120 to 365 days before the dispute processing date, which is what Exhibita does.

### Learned
- Every fix to the money path needs a live run of all three actions in order. The "0 customers" regression was invisible to unit tests, because each piece was correct on its own.
- "Not recorded" and "recorded as none" are different facts. Both bugs in D-20 came from treating them the same.

---

## M5, part 2: sharing by installation link, and personal data reporting (29 Nov 2026)

### Built
- **Sharing turned on** for the production app in the developer console, "Sharing with anyone", for Jira and Confluence, with the GitHub issues page as the support contact and the privacy policy and terms in this repository. Judges install from one link.
- **Personal data reporting** (D-19). The sharing form asks whether the app stores personal data. Exhibita stores Atlassian account ids (who acted, who built a pack, who ran a cluster action), so the honest answer is yes, and Atlassian requires such apps to report those ids. A weekly scheduled trigger now reports every stored id and replaces closed accounts' ids with `closed-account`; Run checks runs the same report (`425f010`).

### Broke, and how it was fixed
- **"Personal data reporting: [object Response]".** The first live run failed with no useful message: the Forge library rejects with the raw HTTP response instead of an Error. The response is now read and turned into a plain message.
- That message then named the real problem: HTTP 401, "2LO scope not specified: 'report:personal-data'". The scope was added. A scope change is a major version, so the deploy needed `--approve MAJOR_VERSION_RULE` and every install (development and production, Jira and Confluence) was upgraded.

### Verified live
Run checks on the development site: "1 account id reported to Atlassian; 0 closed and erased", with every other check passing. Production is version 3.0.0 and still eligible for Runs on Atlassian. The erase path is covered by unit tests using Atlassian's published closed test account id.

### Learned
- Answering a console form honestly can create engineering work. The question "does your app store personal data?" turned into a scheduled job, a scope and a major version.

---

## M5, part 1: the judge's path on a fresh install (29 Nov 2026)

The first production deploy, installed on a site where production had never run, walked exactly as a judge would. It found more than any review had.

### Broke, and how it was fixed
- **Not eligible for Runs on Atlassian.** `forge eligibility` said the web trigger "can egress data", because the function built its own replies. The intake now declares its ten replies in the manifest (`response.type: static`) and only picks one by key; a test fails if the code and manifest disagree. Every reply was checked live with signed and unsigned requests. Production and development are now eligible (`9e3d2af`).
- **The Exhibita page failed on a fresh install** with "Unknown SQL execution error": the page was opened at 14:21:18, and Forge delivered the install event that runs the migrations at 14:22:11. Every query now goes through one helper that runs the migrations and retries once on a missing table (`071feee`).
- **A fresh install showed a command center of zeros** with nothing to say what to do. It now explains where disputes come from and links to setup (`9e494fe`).
- **Jira-only install:** setup failed with a raw Confluence 403, "The app is not installed on this instance". Setup now checks Confluence first and says to install Exhibita in Confluence too.
- **Messages cut in half:** Forge prefixes errors thrown by resolvers and truncates them to about 150 characters. Resolvers now return failures as data and the page rethrows the full text; platform timeouts are reworded plainly.
- **Project name taken:** setup stopped with "A project with that name already exists" because the site had a "Disputes" project under another key. Names like Disputes, Incidents and Customer support are common on real sites. The disputes project now tries labelled names, one try per setup step.
- **A fix that broke the time limit:** the first version tried every name inside one call, and a step hit Forge's 25 second limit live. The retry moved into setup's resumable steps (`0afabb4`).
- **The panel showed on every work item,** including support tickets. A display condition now limits it to disputes (`fcaaa83`), checked with Jira's expression API and live.

### Found, not fixed (and why)
- A site with both the development and production installs shares one dispute workflow, which carries only the first environment's submit check. A judge's site has one install, so this only affects our own test site.
- A webhook body with a trailing newline failed its signature check, which suggests the platform trims the body before the app sees it. Processors send JSON without one, so this is noted, not worked around.

### Verified live (production, fresh install)
Demo setup finished, 63 of 63 demo disputes reach their intended recommendation, and 10 of 10 validation cases pass. Platform checks all pass once Exhibita is also installed in Confluence.

---

## M4, part 3: Exhibita over MCP (29 Nov 2026)

### Blocked, and how it was cleared
- **An Atlassian bug blocked MCP for apps on both Jira and Confluence.** With "Expose tools to MCP-compatible apps" enabled (Atlassian Administration, Apps, Sites, the site, Connected apps, Exhibita, Details), the endpoint `https://mcp.atlassian.com/forge/<appId>` signed in fine but refused to list tools: "App ... is not allowed to expose its tools over the external MCP endpoint on this site. An admin must enable external MCP access for this app." Another developer reported the same on 3 Nov and Atlassian staff confirmed it as unintended on 4 Nov, with a fix rolling out.
- **Workaround that worked:** uninstall only the Confluence install (`forge uninstall -i <confluence installation id>`), turn tools off and on again in admin, then install for Confluence again. The tools stayed listed afterwards. Jira data was untouched, and all eight platform checks, including Confluence reads, passed after the reinstall. A judge's site might hit the same bug, so the README will carry this note until Atlassian's fix lands.

### Verified live (S9 passed)
- An MCP client listed all six read-only tools.
- `queue-summary` (due within 7 days, fight) returned DSP-30, DSP-15 and DSP-9, all ready to submit, $253.00 at stake, matching the command center.
- `evaluate-rubric` on DSP-63 returned Fight with 3 of 3 required items (Strong), each requirement with its rule and source, and no win percentage.

---

## M4, part 2: defense pack, command center, MCP guide (29 Nov 2026)

### Built
- **Defense pack** (`9623f40`): for a dispute Exhibita says to fight, a confirmed panel button builds a Confluence page with the summary, each requirement mapped to its exhibit, every exhibit numbered with its Record or Inference label, source, date and any quote, and a SHA-256 fingerprint of the evidence snapshot. The panel later says whether the evidence still matches the pack. Built only when the verdict allows submission; every value on the page is escaped.
- **Command center** (`86e0e4a`): the Exhibita page opens on open disputes and money at stake, due this week, overdue, ready to submit, the biggest systemic cause, the next deadlines and why disputes are lost. The queue is read as the user. The dispute-ratio gauge is left out on review advice, since without sales volume it would be invented.
- **MCP**: `app.rovo` metadata added, which the schema now accepts; `mcp/skill.md` documents the six read-only tools (`2cc697b`).

### Broke, and how it was found
- The first command-center table put "Accept" beside "Strong" coverage and left the Mastercard dispute's reason blank, which read as contradictions. Accept rows now say the customer is right on a key point, unsupported networks say so, and a strong case the challenge downgraded says that too. Found by looking at the live page.

### Verified live (demo site)
- Built a defense pack for DSP-63 (Item not received, signed proof of delivery): 3 of 3 required items, four numbered exhibits, fingerprint shown, page linked on the work item.
- The command center showed 64 open disputes with $8,276.00 at stake, 14 due this week, 12 ready to submit, and INC-1 as the biggest cause (39 disputes, 211 customers not yet disputed).

---

## M4, part 1: Rovo in chat, in Automation and in the panel (29 Nov 2026)

### Blocked, and how it was cleared
- **The free Cloud developer site has no Rovo.** There was no chat button, and "Rovo" in Home redirected to the marketing page. Other Codegeist entrants reported the same; an Atlassian reply in the developer community says "The Cloud developer site does not include Rovo" and recommends a Forge demo site. With the owner's approval a demo site was provisioned (`forge site provision`): enterprise Jira, Confluence, JSM and Rovo for 90 days, until 27 Feb 2027. Exhibita was installed with `forge install --demo-site` for Jira and Confluence.

### Broke, and how it was found
- **Status names already in use** (found on the demo site, which has realistic data): setup failed with "Status name 'Accepted' already in use", because the site's own Accepted status was not a done status. Setup now reuses a status only when its meaning matches, and otherwise uses a clearly named variant such as "Accepted (dispute)" (`108ed41`). A judge's site could have hit this.
- A `forge deploy` timed out once on the Forge side; the retry deployed.

### Built
- Four more read-only agent tools (`3b1f8c9`): queue summary ("due this week and weak"), related disputes and blast radius, the case against, and why we lose disputes. Lists come from searches run as the asking user; the prompt treats customer text as quoted data, never instructions.
- "Ask Rovo to argue the cardholder's side" and "explain this recommendation" buttons in the panel, shown only where Rovo is on.

### Verified live (demo site)
- **S6:** Exhibita Analyst appears in Rovo chat and, asked "Should we fight or accept this dispute?", answered Accept with Exhibits C, D and E cited, labelled the complaint as an inference and gave no win percentage.
- **S7:** an Automation flow (work item created, then Use agent, then an internal comment) triaged a new signed live dispute (DSP-64, ORD-10039) within about a minute, with a cited note.
- The queue tool found the one dispute due within a week with weak coverage; the related-disputes tool reported 39 disputes and 211 customers not yet disputed, one more and one fewer than before, because the live dispute had moved that customer into the cluster.
- The panel button opened the agent, which argued the cardholder's case from the challenge's findings with exhibits.

---

## M3: the systemic view (27 Nov 2026)

### Built
- **The Exhibita page** (`jira:globalPage`): disputes grouped under the incident an explicit link names as the cause, with the blast radius (disputes and their cost with fees, customers affected who have not disputed and what they are owed, analyst time) and a "why we lose disputes" card from closed outcomes (counts only, never a prediction). `b06a960`, `94961b6`
- **Three confirmed actions, planned in tested core code first** (`217a71d`):
  - Accept the cluster: each dispute is accepted as the user with a comment, and its stuck refund is cancelled only after the chargeback is accepted, so no customer can be paid twice when the refund worker is replayed. A half-finished step is repaired on the next call.
  - Queue proactive refunds for the customers who have not disputed, in a new `refund_queue` table with one tracking work item. Exhibita never moves money.
  - File the cost bug on the deploy, linked to it and to the incident.
- The dispute panel links to the page when an incident is linked as the cause.
- Removal now deletes demo projects outright instead of trashing them, so their keys stay free for the next set-up (`74b6659`).

### Broke, and how it was found
- **My own ordering mistake, caught before running:** the first draft cancelled the stuck refund before accepting the dispute. If the transition then failed, the customer would be owed nothing while the dispute stayed open. Reversed: accept first, then cancel, with a repair pass on each call.
- **Atlassian site maintenance** (found live): mid-removal and mid-setup, Jira answered 403 "Tenant is restricted: migration". A permission check reported this as a refusal and stopped the removal; setup showed the raw error. Checks now retry temporary answers and setup explains the maintenance (`3b36141`). Both runs resumed without losing work, which is what the resumable design was for.
- Opening the panel once failed with Jira's generic "We couldn't perform the action"; a retry opened it. Platform-side, not reproduced.
- **Stale cluster state after a rebuild** (found live): the page showed the previous demo's refunds as queued and its cost bug as filed, because actions were stored under the incident key and the rebuilt INC-1 reused it; titles were also missing because the search index had not caught up with the new issues. Actions are now stored under the incident's issue id, which is never reused, and titles are read directly (`6f86c7b`).

### Verified live
- The demo was rebuilt through intermittent "Tenant is restricted" refusals by resuming several times: exactly 27 tickets, no duplicate comments, 63 disputes, clean keys, and 63 of 63 as intended. The hero's panel links to the page.
- The page traced INC-1 ("Refund worker marked refunds as sent without sending them") to DEP-1: 38 disputes, $5,492.00 disputed, $6,062.00 with fees, 212 customers not yet disputed owed $30,859.00, about 15.8 analyst hours.
- Accept: all 38 disputes moved to Accepted with the explanation comment; collecting the hero's evidence again showed REF-1001 as "cancelled because the accepted chargeback settles it".
- Queue: 212 refunds queued with tracking item SUP-28 linked to INC-1.
- Cost bug: DEP-4 "DEP-1 has cost $6,062.00 in disputes so far", linked to DEP-1 and INC-1.

---

## Housekeeping and a clean rebuild (27 Nov 2026)

### Done
- **Repository history tidied.** With the owner's approval, two commit messages were reworded and the working-notes file was renamed to `AGENTS.md` in every commit, then the history was force-pushed. Code, authors and dates are unchanged; every commit hash after the second commit changed, and the hashes cited in this log were remapped to match.
- **Clean project keys again.** Projects in the Jira trash keep their keys, so the demo had been running on SUP2, INC2 and DEP2. The three old demo projects (synthetic data only) were permanently deleted from the trash with the owner's approval; the demo was then removed and set up again.

### Verified live
- The new ledger-based removal ran for the first time on a ledger-era demo: "Removed SUP2, INC2, DEP2, space EXHPOL and the demo records".
- A fresh setup created SUP, INC and DEP again. INC-1 now reads "is caused by DEP-1" and "causes SUP-5", confirming the link-direction fix (row 26).
- 63 of 63 demo disputes reach their intended recommendation. The hero is DSP-155.

---

## Review round 1 fixes (27 Nov 2026)

### Built
- **A real flip for the hero (D-17).** The hero is now a $249 Visa 13.6 "credit not processed" dispute. The merchant's refund service marked REF-1001 as sent, so the checklist alone says Fight. A new source, the processor's view of refunds (the charge's amount refunded), is read after the refund records; when the two disagree the challenge raises a decisive finding naming the incident and the deploy, and the panel shows "Changed from Fight to Accept". 36 demo disputes show this flip.
- **A dispute ledger (D-15).** Intake claims each dispute id with an atomic SQL insert before creating anything; the ledger also answers which orders were disputed and which work items the demo created.
- **Signed webhooks (D-16).** Stripe-style HMAC-SHA256 signatures with a five-minute window replace the shared-secret header.
- **Visa rules, labelled (D-18).** Card network is read from the processor event; non-Visa disputes are marked not supported instead of judged by Visa rules. Visa 13.6 added; Compelling Evidence 3.0 implemented to Visa's full rule with each criterion shown.
- Due dates from the processor's respond-by date; "Record" instead of "Fact" for system records.

### Broke, and how it was found
- Reading INC-1's links live while fixing the review items showed every `Causes` link stored backwards (at-a-glance row 26).
- Removing the demo and setting it up again failed because trashed projects keep their keys (row 27).
- The old demo could not be removed by the new removal code (row 28).

### Fixed
Every review item below except the two deliberately deferred. Core decision fixes in `5a97064` (each with a failing test first), the gate, permission and intake fixes in `5783af0`, signed webhooks in `8d7605d`, setup and removal in `1e9f426`.

### Verified live
- Remove demo data (legacy path) cleared the earlier demo; a fresh setup ran all 11 steps, choosing SUP2, INC2 and DEP2 because the earlier projects are in the trash.
- "Check the demo disputes": 63 of 63 reach their intended recommendation. Validation suite 10 of 10. All 8 platform checks pass, including the three new migrations.
- DSP-90 (the hero) shows Accept with "Changed from Fight to Accept", citing REF-1001, the charge, INC2-1 and DEP2-1; due date set.
- Webhook: unsigned requests, the old secret header, and a mismatched signature are refused; a signed request is queued.

---

## Review round 1 (26 Nov 2026): findings

### What happened
With M2 working live, the build paused for review before widening further. Five reviews ran:
- Three independent internal reviews, each with a narrow brief: platform correctness and security, core logic, and product against the spec.
- Adversarial reviews by two external reviewers, asked to attack the product's claims and the dispute logic.

Each finding was verified by reading or running the code before being listed. The triage and decisions are in [reviews/round-1.md](reviews/round-1.md). **All are fixed** (see "Review round 1 fixes" above) **except** dispute stages and arbitration fees, and networks other than Visa, which are deliberately deferred (D-18).

### Critical
1. **A partly collected record is evaluated as complete.** Collection saves the record after each source with `collectedAt` still null, but evaluation does not check for that. The submit check could pass while later sources (refunds, incidents) are unread or have failed. This is the same class of risk that `a6727b9` closed for collectors, one layer up.
2. **The lexicon misreads denials of receipt.** "It has not yet arrived" was read as acknowledged receipt, and common denials ("never delivered", "did not arrive", "still haven't gotten it") were missed.
3. **A "no complaint" inference could satisfy a required item for 13.3 (not as described).** A complaint the lexicon missed therefore became a Fight.

### Important: platform and security
- Admin resolvers do not check that the caller is a site admin.
- Agent and MCP actions read any work item as the app without checking the user's browse permission. They also need a prompt-injection boundary around customer text.
- Compelling Evidence 3.0 prior orders were read from the issue-property copies of other disputes, which are untrusted (the same hole D-11 closed for the dispute's own record).
- Two simultaneous deliveries of one dispute could create two work items: there is no atomic claim on the dispute id.
- The webhook uses a static shared secret. It should move to HMAC signature verification with a replay window.

### Important: setup and removal
- Wizard resume after a timeout or a partial bulk create can duplicate tickets and comments and lose track of created projects. There is no lock.
- "Remove demo data" could permanently delete any work item carrying the demo label, and empties whole SQL tables instead of only demo rows.
- Removal reads the disputes project key from current config rather than the key recorded at setup time.
- The workflow step could exceed the resolver time limit while polling the scheme publish.

### Important: dispute logic
- **The hero has no visible Fight to Accept flip.** The checklist itself already concedes the refund, so the "the challenge changed the recommendation" banner never shows. M2's done-when ("the $249 case flips to Accept") is met in outcome but not in what the analyst sees.
- **The hero is properly a "credit not processed" case.** A refund promised but never processed fits Visa 13.6, not 13.3. Delivery and "got it" prove receipt, not that the goods conformed to the description, so they should not carry a 13.3 defense.
- **The Compelling Evidence 3.0 rule is too loose.** It needs at least two matching data elements, at least one of them IP address or device, the same card, and prior transactions not reported as fraud. Card brand is also ignored, though CE 3.0 is Visa only.
- Accepting a dispute whose approved refund is still pending could pay the customer twice when the refund worker is replayed. Stuck refunds must be voided when a dispute is accepted.
- An explicit incident link conceded the case even after the refund was later completed.
- Refund amounts were ignored, so partial refunds were not handled.
- A full refund before the dispute was not treated as a defense.
- Customer-message labels were treated as mutually exclusive states, though one message can carry several.
- Support tickets were matched per customer, not per order.
- Near-simultaneous identical orders read as distinct orders rather than possible duplicates.
- The policy-in-force check depended on optional webhook metadata.
- Blast radius de-duplicated by customer instead of order, and summed amounts in mixed currencies.
- Dispute stages (representment, pre-arbitration, arbitration fees) are not modelled.
- Monitoring thresholds must use Visa's current program, not retired ones.

### Product gaps
- Spec story numbers and several docs are out of date (for example the roadmap still names INC-231 and twelve spikes).
- Due dates and queue views are missing.
- The biggest gaps for the submission are the systemic view (M3), the defense pack, and Rovo inside the workflow (M4).

---

## Polish (overnight)

### Built
- **Live evidence arrival** (`a6727b9`, spike S10). Collection now reads one source at a time (order, support tickets, refunds, incidents, policies), saves the record and publishes a Realtime event on `exhibita-evidence` after each. The open panel shows "Collecting evidence" with the source just read, then refreshes. Seen live on DSP-47 from "Collect evidence again"; the intake consumer runs the same code and logged no publish failures across the 60-dispute demo run.

### Broke
- Explanation wording, found by reading the panel's explanations:
  - A conceded item that was not a refund read "Evidence cancelled before the charge".
  - A check with only evidence against us was reported as a conflict, though nothing conflicted.
  - An incident that dropped a refund was titled as a "charge problem".
  - Policy exhibits were named by Confluence page id.

### Fixed
- `c5bb4ec`: concessions now read as sentences ("The customer cancelled before the charge"), failed checks say the evidence is against us, the dropped-refund incident is titled that way, and policy exhibits use the page title. The new explanation tests failed before the change.
- `a6727b9`: a design risk caught before shipping. Reading sources one at a time means a record exists while some sources are unread, and an unread refunds table would look like "no refund owed", which could wrongly support a Fight. Collectors now take a list of pending sources and emit nothing from them. The new collector tests failed before the change.

### Learned
- Any staged or partial read needs an explicit "not read yet" state, separate from "read and empty". (Review round 1 found the same gap one layer up, in evaluation.)

---

## M2 build: evidence, demo world and setup wizard (overnight)

Commits `e1222be` to `fee1af5`.

### Built
- **Source-record contract** (`e1222be`). One definition shared by the demo generator, the setup wizard and the collectors: the SQL rows, the Jira and Confluence records the wizard creates, and the observed records the collectors read back with real keys. An incident is a cause only through an explicit impact row or link, never through timing.
- **Evidence collectors with provenance** (`4a130d8`). Orders, charges, refunds, tickets, incidents and policy versions become lettered evidence. Every item names its source and the time of the underlying fact; inferences from customer text carry the quoted phrase; an absence is evidence only when it is a recorded query result.
- **Seeded demo-world generator** (`3798652`) with a reference observer and a story test. The world has 60 disputes, including the $249 hero whose approved refund was dropped by an incident, a cluster of 38 disputes (the hero plus 37) totalling $5,492, and 212 customers not yet disputed who are owed $30,859. The story test checks every dispute's recommendation, the cluster and the blast radius on six seeds and asserts the dollar totals are identical across them; a one-off 300-seed sweep also held.
- **Verdict after challenge gates submission** (`3ca49b6`, D-12). The panel, validator and agent actions share one verdict: every required item met and a final recommendation of Fight. The new test covers a complete case where the customer says the parcel never arrived, which the checklist alone would have let through.
- **SQL schema** (`50b698c`, D-03): customers, products, orders, charges, refunds, incident_impacts and outcomes. Row codecs live in the pure core with round-trip tests, so false and unknown stay distinct and times stay UTC. Inserts are batched `INSERT IGNORE`, so a seeding step can be re-run after a partial failure.
- **Evidence gathering on intake** (`5592f92`). Orders and refunds from Forge SQL, tickets and linked incidents from Jira, the policy version in force from Confluence. The panel shows lettered exhibits with sources, Fact and Inference labels, the case against us, whether the challenge changed the recommendation, and "Collect evidence again".
- **Jira and Confluence setup library and the setup wizard** (`40753a9`, D-13). "Set up demo data" runs 11 resumable find-or-create steps from the admin's browser, one bounded resolver call at a time, with progress saved after each: projects, the Dispute work type, the dispute workflow with the submit check, policy pages, deploys and incidents with their causal links, support tickets, payment records, and 60 disputes pushed through the real webhook queue. "Remove demo data" removes only what setup recorded creating and moves projects and the space to the trash. The page also runs the ten-case validation suite.
- **"Check the demo disputes"** (`fee1af5`). Evaluates every demo dispute on the site from its stored record and live sources, and compares each verdict with what the generator intended. It catches drift between the reference observer and what the site returns.
- **Decision records** (`d2f9d29`): D-12, D-13 and D-14.

### Broke
- **Typecheck.** `asApp()` and `asUser()` return requester types that differ, so a wrapper accepting either did not compile. Wrappers were narrowed to a type with only `requestJira` (`40753a9`).
- **Fetcher versus reference observer.** Before going live, the live fetcher's output was compared with what the reference observer says the collectors should see. Five mismatches, all fixed in `5592f92`:
  1. The duplicate-charge window was anchored on the purchase instead of the disputed charge.
  2. Refunds, tickets and incidents were not sorted.
  3. A "Customer (time):" header on ticket comments leaked into the text being classified. It is now stripped, with a round-trip test.
  4. Refund to incident links were followed only through the first ticket.
  5. A refund's ticket key was set by the last ticket instead of the first.
- **Removal bug, caught by reading the code before running it.** When setup had created the disputes project, only the first 20 stored records would have been cleaned before the project was trashed, leaving orphaned records in app storage. Replaced with a paged sweep (`40753a9`).

### Verified live
- The wizard completed all 11 steps with no errors: 60 disputes, 29 tickets, 3 incidents, 3 deploys.
- The hero, DSP-47, shows Accept, citing refund REF-1001 (approved but never completed) and INC-1.
- "Check the demo disputes": 60 of 60 reach their intended recommendation.
- Validation suite: 10 of 10 on the site.

### Learned
- `forge logs` prints only 20 lines by default, which is not enough to count a 60-dispute run. Counts were checked with JQL instead, and later with `--limit`.
- A reference observer that is independent of the fetchers is worth its cost: it found five bugs that no unit test targeted.

---

## M2 platform spikes (overnight)

### Built
- Confluence scopes and a Confluence install (`1e1a595`). A new platform check reads Confluence both as the app and as the admin; both pass.

### Fixed
- **S3 revisited.** REST project creation was tested again. Template `com.atlassian.servicedesk:simplified-finance-service-desk` creates a real, company-managed service desk that the service desk API lists. The earlier shell project came from the wrong template key, not from a platform limit. Company-managed software projects come from `gh-simplified-kanban-classic`. Throwaway test projects were moved to the trash.

### Blocked, then unblocked
- The app could not call Confluence until it had Confluence scopes and was installed in Confluence as well as Jira. The scope change made a major version (3.0.0). The deploy required approving the `MAJOR_VERSION_RULE`, and the installs had to be upgraded with the new scopes confirmed. After that, platform checks read Confluence as the app and as the admin.

### Learned
- **S12.** As the admin, created a space and a page, updated it, and read back both versions with their messages. Version timestamps are always the time of writing and cannot be backdated, so policy effective dates live in a page property.
- Jira issue keys cannot be chosen, so the story uses site-assigned keys (INC-1, DEP-n) instead of the planned INC-231 and DEP-88 (D-14).

---

## 26 Nov 2026 (night): the submit gate

### Built
- A Dispute work type and an "Exhibita dispute workflow" (New, Collecting evidence, Ready to submit, Submitted, Won, Lost, Accepted) on DSP. The statuses, workflow, work type and scheme mapping were made through the REST API. Intake now picks Dispute automatically.
- The validator was attached to "Submit to network" in the workflow editor, then read back through the API (spike S8, `5d75d7e`).

### Broke
- `POST /rest/api/3/workflows/create` rejected the request: "The reference new is not a UUID". Status references must be UUIDs.
- Publishing the workflow scheme draft failed: "missing the mappings required for statuses with IDs 1,3,4,5,6". Jira requires status mappings even when no work items of the type exist yet. Supplying them fixed it.
- **Integrity hole.** The pass case was tested by adding evidence to DSP-3's record, and that is exactly the problem: issue properties are writable by anyone who can edit the work item, so evidence could be typed in by hand to pass the gate.

### Fixed
- D-11 (`efbf8a7`, `caaf650`). The authoritative record lives in Forge app storage under `record:{issueId}`, which only the app can write. The issue property `exhibita` is a mirror for JQL and display. The panel, validator and agent actions read only the stored copy. A mirror that differs is flagged "Record edited outside Exhibita"; a mirror with no stored record is "unverified" and never evaluated, so submission stays blocked. A resent webhook restores the stored record from the authenticated payload. The new `reconcileRecord` tests failed before the change.

### Verified live
- DSP-3 with no evidence: "Submit to network" fails in the UI and over REST with "Evidence incomplete (0 of 2 required). Add: Proof of delivery to the customer's address; No refund is still owed to the customer". With both exhibits on the record, it passes and moves to Submitted.
- After D-11: evidence typed into DSP-4's property by hand is rejected, and the panel says the record was edited outside Exhibita. DSP-1, created before the change, showed as untrusted until its webhook was resent, which restored the stored record.

### Learned
- Jira stores a Forge validator as rule `forge:expression-validator`, with parameter `key` set to the extension ARI, which includes the environment id. The seed wizard can therefore create the whole workflow, validator included, through `workflows/create`, taking the environment id from the request context.
- A gate is only as strong as the data it reads. Anything a user can edit is input, not a record.

---

## 26 Nov 2026 (evening): first deploy and live run

### Built
- Registered the app in the Developer Space (`1fb3d02`), deployed to development, and installed on the demo site.
- Setup page actions to create the disputes project and put the admin in its Administrators and Service Desk Team roles (`99a49de`).
- Live spikes S1, S2, S4, S5, S10 (published from a resolver) and S11 pass ([SPIKES.md](SPIKES.md)). For S4: GET returns 405, no secret 503, a wrong secret 401, a good post 202, and the consumer creates the work item with the record attached.

### Broke
- **Deploy, twice** (`887731d`):
  1. "TypeScript emitted no output". ts-loader emits nothing when tsconfig sets `noEmit`. Removed it; the `typecheck` script still passes `--noEmit`.
  2. "Can't resolve './intake/consumer.js'". Forge's webpack config does not map `.js` import paths to `.ts` files. Relative imports are now extensionless, which both Bundler resolution and Vitest accept.
- **Setup page stuck on a loading skeleton**, with "Failed to open iframe bridge: Handshake timeout" in the console. Forge serves app UIs from per-app hosts under `*.cdn.prod.atlassian-dev.net`, and the local DNS resolver answered `REFUSED` for them, so the UI frame never loaded. Public resolvers answered normally.
- **Platform checks:** the Jira project DSP did not exist yet, and Teamwork Graph rejected the query with "You must set an operation name of the shape [company]_[operation]".
- **Intake bugs that unit tests could not catch:**
  - Disputes were created as Epics, because intake took the first work type the project listed.
  - A redelivered webhook created a duplicate, because JQL cannot search an issue property until a `jira:entityProperty` module indexes it.
- **Panel missing on work items**, for two separate reasons found one after the other:
  1. The admin was not in the project's agent role. A project created through the REST API makes the caller its lead but not an agent, and JSM hides app panels from non-agents.
  2. Even with the role, the REST-created service project was a shell: Epic and Story only, no service desk behind it (template `simplified-general-service-desk`).
- **A resent dispute was skipped.** After DSP was replaced, the KVS intake marker still pointed at a deleted work item, so the consumer believed the dispute already existed.

### Fixed
- Pointed the machine and browser at public DNS. Ordinary networks are not affected, but the demo machine must use public DNS.
- Added project setup (`99a49de`), and named the Teamwork Graph query `exhibita_platformCheck` (`99a49de`).
- `chooseWorkType` never picks epics or subtasks and prefers Dispute, Service request or Task; its 5 new tests fail against the old pick (`54cbca9`).
- The manifest indexes `dispute.externalId` (alias `exhibitaDisputeId`), and the consumer records each dispute id in KVS, which is read-your-writes, before falling back to JQL. Values in JQL are now quoted safely (`54cbca9`).
- Role setup for the admin (`99a49de`).
- Deleted the shell project with the site owner's approval and recreated DSP from Jira's UI using the Finance service management template, company-managed so that Forge workflow validators apply. The "Exhibita evidence" panel then appeared and rendered the live rubric: Investigate, 0 of 2 required (Insufficient evidence), submit blocked with both missing items named (S5, `49cc631`).
- The consumer checks that the recorded work item still exists before trusting the marker (`8cf4549`).

### Result
- The M1 slice runs live: webhook, queue, work item, panel. The workflow validator was next.

### Learned
- Live runs find a different class of bug from unit tests: platform defaults (work type order, search indexing, roles, templates) that no test of our own code can see.
- Read-your-writes markers need to be checked against reality when the thing they point to can be deleted.

---

## 26 Nov 2026 (day): foundations

### Built
- **Docs first.** Product spec, architecture, ten decision records (D-01 to D-10), a short list of invariants every change must keep, and a six-milestone roadmap with feature freeze on 15 Dec (`0ebcdce`, `bf9861c`, `8901e92`).
- **TypeScript in strict mode with Vitest** (`0c2f567`, D-09), with unchecked index access, because the evidence model is full of string states where a typo is a silent wrong verdict.
- **Deterministic core** (D-01), all pure and tested without Forge:
  - Reason-code rubrics and Fight, Accept or Investigate triage for five reasons: item not received, not as described, charged twice, card-not-present fraud, and a cancelled-subscription stub (`7022e40`). A refund approved but never completed concedes the case; one only initiated leads to Investigate. A test fails if anything resembling a win percentage appears (D-08).
  - A webhook normaliser for Stripe-compatible dispute payloads that checks every field (`e2317d5`).
  - A negation-aware phrase lexicon for customer text, with no model and no network call (`7a506ff`, D-02).
  - 66 tests at this point.
- Later the same day: the evidence red team (`52efe19`), clustering and blast radius (`278765d`), the ten-case validation suite that runs both in tests and in the app (`f428aec`), the webhook intake through a queue (`179f394`), the workflow validator (`f3a3813`), the issue panel (`a9c1c3b`), the setup page with platform checks (`812fee7`), and the Exhibita Analyst agent with two read-only GET actions for Rovo and MCP (`b52e221`, D-06).

### Learned
- **Fifteen platform facts checked against the Forge docs** before writing Forge code (SPIKES part 1, `0ed1847`). All three load-bearing assumptions held: function keys are 23 characters at most, Automation runs only GET actions, and a backend cannot read a Rovo reply. New find: Jira's experimental agents API can *start* an agent on issues, now spike S13.
- **Package majors had moved** well past the early scaffold (`@forge/api` 8, `@forge/bridge` 7, `@forge/react` 12), so every API call was checked against the installed type definitions rather than older examples.
- Chose an end-to-end slice before widening each layer (D-10).

### Blocked
- **Open risk:** the docs require `app.rovo` metadata for apps with `rovo:mcp` from 5 Jan 2027, but `@forge/manifest` 13.9.1 (the newest) rejects it. Left out of the manifest with a comment; re-check the schema before submission.
- Every new Forge app needs a Developer Space, and the CLI can only list spaces, not create one. That is a one-time console step before the first deploy.

---

## How this log is kept

This log is updated after every meaningful step: a deploy, a live check, a bug found or fixed, a decision made, or a review finding. Entries say what was verified and how (unit test, live run on the development site, or review), cite the commits involved, and record failures as plainly as successes. New decisions go in [DECISIONS.md](DECISIONS.md) and platform checks in [SPIKES.md](SPIKES.md); this log links to them rather than repeating them.
