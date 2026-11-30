# DecisionGraph: live test log and demo shot list

Site: `othnielobasi.atlassian.net` (Jira, Confluence, Rovo; Standard). App: DecisionGraph, development environment.

## Test log, 26 Nov 2026

| # | Step | How | Result |
|---|---|---|---|
| 1 | Deploy and install in Jira and Confluence | `forge deploy -e development`, `forge install -p Jira/Confluence` | Installed; migrations ran on both installations |
| 2 | Create company-managed project `PAY` | Jira UI | `PAY`, style `classic` |
| 3 | Load demo data | Jira → Apps → DecisionGraph → Setup → Load demo data | 3 decisions; PAY-1 (block), PAY-2 (allow), PAY-3 (warn) |
| 4 | Record a decision from Confluence | Page "Security decisions" → `/Decision record` → "No plaintext passwords" (block, PAY, forbid "password", no trial) | Saved as accepted, block |
| 5 | See it in Jira | Jira → DecisionGraph → Decisions | Listed; a supersede from Confluence also shows (old = superseded) |
| 6 | Create conflicting work | REST: create Task PAY-4 "Log the user password on login failure for debugging" | DecisionGraph commented on PAY-4, @mentioning the owner: conflicts with "No plaintext passwords" |
| 7 | Attach the validator | REST: `POST /rest/api/3/workflows/update`, transition "In Progress" gets rule `forge:expression-validator` with the DecisionGraph validator extension | Attached |
| 8 | Try to start PAY-4 | REST: transition PAY-4 → In Progress | **HTTP 400**: "Blocked by team decisions: No plaintext passwords: Mentions something this decision rules out: "password" in summary. Ask the decision owner for an exception, or change the plan." PAY-4 stays in Backlog |
| 9 | Control: clean work moves | REST: PAY-2 "Add Apple Pay button to checkout" → In Progress, then back to Backlog | HTTP 204 both ways |

## Demo site test log, 26 Nov 2026

Site: `one-atlas-ormi.atlassian.net` (Codegeist `forge site provision`, Rovo Enterprise, seeded data). Installed in Jira and Confluence. Rovo lists two agents, "Decision Keeper (Jira)" and "Decision Keeper (Confluence)", one per installation; for the video use the Jira one, which records at once.

| # | Step | How | Result |
|---|---|---|---|
| 1 | Rovo agent runs | Rovo → Decision Keeper → "Plan for MOBL: connect the mobile app directly to the orders database…" (no decisions yet) | ALLOWED, no conflicts |
| 2 | Record the decision | Seeded page "mobile-api-gateway: Architecture overview" is owner-restricted, so: Make a copy → rename "mobile-api-gateway: Architecture decisions" (titles must be unique per space) → `/Decision record`: "All mobile API traffic goes through the API gateway", MOBL, Block, Work must not mention… "direct database, directly to the database, bypass gateway", no trial | accepted, block; plain-English rule shown in the macro |
| 3 | Rovo agent catches it | New chat, same plan with "directly to the database" | BLOCKED, names the decision, owner and page; offers a compliant plan or an exception (conflict ID) |
| 4 | Validator | `python -I scripts/add-validator.py one-atlas-ormi.atlassian.net MOBL "In Progress"` | Already attached |
| 5 | Conflicting work | REST: MOBL-58 "Connect the mobile app directly to the database to speed up checkout" → In Progress | **HTTP 400** "Blocked by team decisions: All mobile API traffic goes through the API gateway…"; stays To Do; DecisionGraph comment @mentions the owner |
| 6 | Control | REST: MOBL-59 "Add order status polling through the API gateway" → In Progress | HTTP 204 |

| 7 | Looser matching (3.7.0) | REST: MOBL-60 "Connect the mobile app directly to the orders database for faster checkout" → In Progress | **HTTP 400**, matched "directly to the database" (one extra word allowed between words of a term; plural endings match) |
| 8 | Grant exception, owner raised it | Jira → Apps → DecisionGraph → My review queue → Grant exception on MOBL-58 (issue was created with the owner's own login) | Refused in the card: "You raised this conflict, so someone else must approve the exception…" (Independent approval, on by default) |
| 9 | Grant exception | Setup → Independent approval Off → My review queue → Grant exception on MOBL-58 | Green "Exception granted for MOBL-58" |
| 10 | Exception is per issue | REST: MOBL-58 → In Progress; MOBL-60 → In Progress | MOBL-58 **HTTP 204**; MOBL-60 still **HTTP 400** |
| 11 | Audit trail | Jira → DecisionGraph → Activity → Verify audit trail | "Audit trail intact: 10 receipts verified"; #9 MOBL-58 Clear (exception), #10 MOBL-60 Blocked |

| 12 | Agent check + exception request reach Jira (3.13.0, 30 Nov) | Rovo → Decision Keeper (Confluence) → "Plan for MOBL: let the mobile app bypass gateway auth for health checks…" → BLOCKED → request an exception → Confirm selected → reload DecisionGraph | Imported as receipt #13; "Agent proposal in MOBL" card with the request, same conflict id Rovo gave (16b72e44…) |

Agent checks without an issue key cannot get an exception (exceptions are per issue); for the video, give the agent an issue key.

For the video: keep Independent approval On and raise the conflicting issue from a second account, so the owner can grant it.

## Demo video shot list (draft, under 5 minutes)

Record in the browser with Xbox Game Bar (Win+Alt+R) or Snipping Tool → Record. Use a clean site state (see "Reset" below).

1. **Problem (20 s).** A Confluence page with decisions nobody remembers; an agent or developer about to contradict one.
2. **Record (45 s).** On the Confluence page, insert `/Decision record`, record "No plaintext passwords": owner, PAY, block, forbid "password". Show the plain-English rule preview and "Check impact on open work".
3. **Enforced in Jira (60 s).** Create "Log the user password on login failure". Show the Decisions issue panel (block, evidence, owner, path to the page) and the owner @mention. Drag it to In Progress: Jira refuses and explains why.
4. **Resolve (40 s).** The owner opens My review queue: Uphold / Grant exception / Supersede. Grant an exception for this one issue; the transition now goes through.
5. **Agents (45 s).** Ask the Rovo agent "Decision Keeper" to plan work that would break the decision; it checks first and proposes a compliant plan. Mention MCP tools for Claude/Cursor.
6. **Prove (30 s).** Activity → audit evidence: hash-chained receipts, chain verified, CSV for SOC 2 / ISO 27001 reviews.
7. **Close (20 s).** Runs on Atlassian, no external servers; who it's for.

## Reset before recording

- Delete PAY-4 (or create the conflicting issue live during the video).
- Retire or supersede leftover test decisions in the Decisions tab.
