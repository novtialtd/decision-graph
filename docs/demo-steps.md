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
