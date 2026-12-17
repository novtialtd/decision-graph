# DecisionGraph: Codegeist 2026 submission draft

Field-by-field text for the Devpost "Enter a Submission" form. Items marked **[CHECK]** need confirming before submitting.

---

## Project name

DecisionGraph

## Tagline (short description)

Stops Jira work and AI agents from breaking decisions your team already made.

## Category

Apps for Software Teams

## Bonus prizes

- Best Agents (Rovo)
- Best app with Atlassian MCP
- Best apps with Teamwork Graph integration
- (Best Marketplace published app: only if a Marketplace listing is submitted before the deadline. See the note at the end.)

## Installation link

https://developer.atlassian.com/console/install/03cb301f-8c97-48ca-a2ec-8201bddee0e6?signature=AYABeHQpxjxSoxJjg9RIaV7wOB8AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB4YScHWunevFvjD4SqKlfwQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDBtV9472RSuYuXFg6gIBEIA7XcPQruhFl7%2BRCGzCYKsqBRxrjxghQM8EROaLpNinyqY8rgNICKvqhycgrUO2CYGOQoSlnV5xuUaczzwAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFBQUej7v3bAgpWhqpVzM53AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMnDSP6G6gwB8oYiFNAgEQgDvybb2cLOvvzYa3o0LHrpFf%2FXclkeKjemEkXGKFnJa5KKr7jVyShbOnbGaniF58%2BX%2BlpUHi2%2B2pvIy47QAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAV1j8%2BwKQ6BWy4lSy5rUDcwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAzjSKP%2BgwiyL7xYCkgCARCAO7e2kGecYBTi1V%2FgCxf0I%2B%2Br5X%2BWnYscovUWIJjjr%2FU5NgDlieKNWmcmstq4nJXp0psYBZf8vadaBH0wAgAAAAAMAAAQAAAAAAAAAAAAAAAAAIzlTIoRvDFtIb4XXAKtfqj%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ%2FvpJDOI%2B3FT43k%2FBOSHomxr3kje70HxCq7JLhcbMEadIkQ%2FJJdjzAbuXYgHkoaKEj6KYAkSIwe7ial1mkx7pcMc8%3D&product=confluence&product=jira&product=compass&product=ecosystem

## Video

[YouTube link, public, under 5 minutes]

---

## About the project

### Inspiration

Software teams make decisions in Confluence ("we never store card numbers", "all mobile traffic goes through the API gateway"), then forget them. Months later someone does the opposite, and nobody notices until a review or an incident. AI agents make this worse: they work fast, they don't read old decision pages, and they now create and move Jira work themselves.

Decision-log tools record decisions. Nothing checks new work against them.

### What it does

DecisionGraph turns a decision into a rule that Jira enforces, for people and agents alike.

1. **Record.** A decision gets an owner, a scope (projects, labels, components) and rules. Teams record it with the **Decision record** macro on the Confluence page where it was made, from the Jira app page, or by asking the Rovo agent to draft it. Every rule shows a plain-English preview, such as *Blocks issues in PAY that mention "store card"*.
2. **Check.** Every new issue, edit, status change and agent plan is checked against accepted decisions. A Jira workflow validator stops a status change that breaks a blocking decision and says why. Creates and edits can't be blocked, so the conflict is recorded and the owner is @mentioned on the issue. The checks are deterministic. There is no LLM in the decision path, so the same work always gets the same verdict.
3. **Resolve.** The owner gets the conflict in **My review queue** and upholds the decision, grants an exception for that one issue, or supersedes the decision. Nobody can approve an exception for a conflict they raised.
4. **Prove.** Every check writes a SHA-256 hash-chained receipt. Anyone can verify the chain from the **Activity** tab, and Jira administrators can export audit evidence for change-control reviews (SOC 2 CC8.1, ISO 27001 A.8.32).

**Decisions follow linked work.** A decision on a Confluence page also applies to issues linked to that page, and to their children (up to two steps). Each match explains itself, such as *applies via PAY-7 → parent PAY-12 → decision page*. A match found only through links warns until the owner confirms it, so linked matching can't create surprise blocks.

**Agents ask first.** The **Decision Keeper** Rovo agent checks a plan before acting. If the plan breaks a decision, it names the decision, the owner and the page, proposes a compliant plan, or files an exception request. The same checks are exposed as MCP tools, so Claude, Cursor and other external agents get the same answer. Each decision can require a person to approve conflicting work done by agents and automations, while people keep the decision's normal enforcement.

### How we built it

- **Forge, Runs on Atlassian.** No external servers and no data leaves Atlassian. Receipts, conflicts and the link graph live in Forge SQL. Decisions and exceptions live in Jira app properties, so the Jira and Confluence installations share one set of decisions.
- **Modules:** `jira:issuePanel`, `jira:workflowValidator`, `jira:globalPage`, Confluence `macro`, `trigger` and `scheduledTrigger` (issue and issue-link events, daily sweep), `consumer` (queued graph refresh), `sql`, `rovo:agent` with five `action`s, and `rovo:mcp` with four tools.
- **Rovo:** the Decision Keeper agent uses `check-plan`, `list-decisions`, `explain-decision`, `request-exception` and `draft-decision`. Agents can draft decisions but never accept them.
- **MCP:** `rovo:mcp` exposes `check-plan-tool`, `list-decisions`, `explain-decision` and `request-exception` to external agents.
- **Teamwork Graph:** when an admin switches it on in **Setup**, DecisionGraph reads the Teamwork Graph API to show a decision owner's teams on the issue panel and to suggest an owner for a decision recorded on a Confluence page. It is off by default and nothing from it is stored.
- **Engine:** a pure TypeScript domain layer (scope matching, five rule types, verdicts, lifecycle, receipts) with ports for storage and Jira, covered by more than 240 regression tests.
- **Identity** comes only from the Forge context, so a user can't claim to be a decision's owner from the browser.

### Challenges we ran into

- **Concurrency without transactions across stores.** Two checks on the same issue at the same moment must not open two conflicts or lose who tried the work. We used optimistic versioning, a unique key for open conflicts, and merge-and-retry.
- **An audit trail you can trust.** Receipts are hash-chained, and the chain's head is anchored in a separate table that only moves forward. Deleting the newest receipts is detected.
- **Telling agents from people.** Rovo agents, other apps and Jira Automation act through `app` accounts. We look up who acted and record agents by name on every receipt.
- **False alarms.** Text rules are negation-aware ("we must not store card numbers" doesn't trip a *store card* rule), links only warn until confirmed, and new decisions can start with a 7-day trial that records "would have flagged" without blocking.

### Accomplishments that we're proud of

- A blocked status change in Jira that tells the person which decision, who owns it, and how to get an exception.
- The same verdict from the workflow, the issue panel, the Rovo agent and an external MCP agent, because they share one engine.
- An audit trail a compliance reviewer can verify themselves.

### What we learned

Enforcement only works if it is explainable and fair. Every block carries its reason, its owner and a way out, and nobody approves their own exception.

### What's next

- A Marketplace listing.
- More rule types (for example, required reviewers for a component).
- Decisions suggested from existing Confluence pages, still confirmed by a person.

## Built with

Atlassian Forge, Forge SQL, UI Kit, Jira, Confluence, Rovo, Atlassian MCP (`rovo:mcp`), Teamwork Graph, TypeScript, Vitest

---

## Testing instructions for judges

**Before you start**

- Install into **Jira and Confluence** on the same site. The person installing must be an **organization admin**, because the Teamwork Graph permissions require it.
- The **Decision Keeper** agent needs a site with Rovo, such as a Codegeist development site from `forge site provision`. Everything else works without Rovo.
- Use a **company-managed** Jira project. **[CHECK: confirm team-managed workflows can't take Forge validators, or remove this line]**

**1. Install.** Open the installation link, choose your site, and approve the install for Jira and for Confluence.

**2. Load the demo.** In Jira, open **Apps → DecisionGraph → Setup**. Under **Demo data**, enter your project key and click **Load demo data**. This creates three decisions owned by you and three issues: one blocked, one clear and one with a warning. The decisions appear under **Decisions**.

**3. See a conflict.** Create an issue in that project with the summary `Store card numbers in the orders table`. Open it: the **Decisions** panel shows the blocking decision, the matching words, and the owner. The conflict also appears in **Apps → DecisionGraph → My review queue**, and DecisionGraph @mentions the owner on the issue.

**4. Block a status change (optional, needs one workflow change).** Add the validator to a transition: **Project settings → Workflows**, edit the workflow, select the transition into **In Progress**, add a validator and choose **DecisionGraph decision check**, then publish. **[CHECK: walk through on the demo site and quote Jira's exact labels]** Now move the issue from step 3 to **In Progress**: Jira refuses and shows the decision and how to get an exception.

**5. Resolve.** In **My review queue**, choose **Uphold**, **Grant exception** or **Supersede**. Independent approval is on by default, so an exception for a conflict you raised yourself must be approved by someone else. To try it alone, switch **Independent approval** off in **Setup**. **[CHECK: button labels against the review card]**

**6. Ask the agent (Rovo sites).** In Rovo, open **Decision Keeper** and ask: *"For <issue key>, the plan is to store card numbers in the orders table. Does this conflict with any of our decisions?"* It answers BLOCKED, names the decision and owner, and offers to request an exception.

**7. Verify the audit trail.** **Apps → DecisionGraph → Activity → Verify audit trail** checks every receipt's hash chain.

**8. Confluence.** On any page, type `/Decision record` to record a decision where it was made. It is enforced in Jira at once.

**MCP:** the MCP server **DecisionGraph** appears with the site's Atlassian MCP server tools once installed. **[CHECK: how a judge connects an external client, and the exact name shown]**

Privacy policy: https://nov-tia.com/decisiongraph/privacy.html · Support: contact@nov-tia.com

---

## Bonus prize write-ups

**Best Agents.** DecisionGraph ships a `rovo:agent`, Decision Keeper, with five actions. Before an agent creates or moves work, it calls `check-plan`, which runs the same deterministic engine as the Jira workflow. It gets a verdict, the decision, the owner and the source page. If blocked, it can propose a compliant plan or call `request-exception`, which puts a request in the owner's review queue with the agent named on the audit receipt. `draft-decision` turns a Confluence page into a proposed decision, but only a person can accept it. Owners can require a person's approval for conflicting work done by agents, while people keep normal enforcement.

**Best app with Atlassian MCP.** The `rovo:mcp` module exposes `check-plan-tool`, `list-decisions`, `explain-decision` and `request-exception`. Claude, Cursor or any MCP client connected to the Atlassian MCP server can check a plan against the team's decisions before writing code or editing Jira. It gets the same verdict a Rovo agent or the Jira workflow would. Each check is recorded on the hash-chained audit trail. The client's self-reported agent name is shown and marked as self-reported.

**Best apps with Teamwork Graph integration.** DecisionGraph reads the Teamwork Graph API (`read:graph:user`, `read:graph:team`, `read:graph:page:confluence`) to show which teams a decision's owner belongs to, next to each conflict on the issue panel, and to suggest an owner for a decision recorded on a Confluence page. The integration is off by default: an admin switches it on in **Setup**, and nothing read from the graph is stored. The app's own link graph (issues, parents, issue links and Confluence pages) is what carries a decision from its page to connected work.

---

## Before submitting

- **Video:** upload to YouTube as **Public**, under 5 minutes, with no copyrighted music. Record on one-atlas-ormi, the site with Rovo.
- **Code repository:** the rules don't ask for one, so the GitHub repo can stay private.
- **Rovo change on 5 January 2027:** judging starts the same day. Forge CLI 16.2.0 still rejects the new `app.rovo` setting. If Atlassian makes it mandatory then, the agent and MCP modules could stop working on judges' sites. Check for a Forge release that accepts it before 22 December, and again in early January.
- **Marketplace bonus:** "submitted for listing" also qualifies, with a link to the Marketplace review ticket. This needs a Marketplace partner account for NOVTIA Ltd and a listing, which is an account-level step.
