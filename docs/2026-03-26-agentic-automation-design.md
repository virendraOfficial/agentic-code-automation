# Agentic Code Automation — Design Spec

**Date:** 2026-03-26
**Author:** Virendra Pratap
**Status:** Draft

---

## Overview

Automated multi-agent development pipeline that connects ClickUp task management to Claude Code developer agents. Tasks assigned on ClickUp trigger a team-lead agent (Virendra) that plans and distributes work to up to 5 developer agents (Apollo, Athena, Hephaestus, Hermes, Artemis) — each working in isolated git worktrees. All approvals and progress notifications flow through Telegram.

## Architecture

```
ClickUp (task assigned)
    | webhook
    v
Webhook Receiver (Express, localhost:3050, exposed via ngrok)
    |--- Telegram notification with [Approve] [Reject] [View on ClickUp] buttons
    |--- Saves task to ~/.claude/task-queue/pending/<taskId>.json
    v
Telegram [Approve] tapped
    |--- Updates ClickUp status -> "approved"
    |--- Moves task JSON to approved/
    |--- Spawns: claude -p "/team-lead <taskId>" --dangerously-skip-permissions --cwd ~/Fretron/...
    v
Team Lead: Virendra (Claude Code session)
    |--- Reads task from ClickUp MCP
    |--- Parses remarks for services + base branches
    |--- Asks Telegram for missing base branches (per microservice)
    |--- Explores codebase autonomously
    |--- Creates implementation plan
    |--- Sends plan to Telegram for approval
    v
Telegram [Approve Plan] tapped
    |--- Creates git worktrees per developer agent
    |--- Spawns developer agents (max 5, parallel where possible)
    v
Developer Agents: Apollo, Athena, Hephaestus, Hermes, Artemis
    |--- Each works in isolated worktree
    |--- Implements -> 3 QA rounds -> commits -> creates PR
    |--- Reports back to Virendra
    v
Virendra collects results
    |--- Updates ClickUp with PR links
    |--- Moves task status -> "in review"
    |--- Cleans up worktrees
    |--- Sends Telegram completion summary
```

## Components

### 1. Webhook Receiver

**Location:** `~/Fretron/agentic-code-automation/webhook-receiver/`

**Tech:** Express.js, node-telegram-bot-api, ngrok

**Responsibilities:**
- Listen on `localhost:3050` for ClickUp webhooks
- Filter events for user ID `88871996` (Virendra Pratap)
- On **task assignment**:
  - Save task payload to `~/.claude/task-queue/pending/<taskId>.json`
  - Send Telegram notification with inline buttons
- On **Telegram Approve callback**:
  - Call ClickUp API -> move task status to "approved"
  - Move task JSON from `pending/` to `approved/`
  - Spawn Claude Code CLI: `claude -p "/team-lead <taskId>" --dangerously-skip-permissions --cwd ~/Fretron/...`
  - Send Telegram: "Team lead spawned"
- On **Telegram Reject callback**:
  - Move task status back to "to do" on ClickUp
  - Add ClickUp comment: "Needs more details"
  - Delete task from queue
- On **startup**:
  - Start ngrok tunnel on port 3050
  - Read ngrok public URL
  - Register/update ClickUp webhook via API

**Task queue file format:**
```json
{
  "taskId": "86d2d47dn",
  "name": "VR report - pending - DIA wise",
  "list": "JSPL",
  "assignedAt": "2026-03-26T10:00:00Z",
  "approvedAt": null,
  "status": "pending",
  "description": "...",
  "remarks": "services: integration_jspl_patratu, fretron-order-manager\nbranches: jspl: main, order-manager: feat/vr-pending-report"
}
```

**Directory structure:**
```
~/.claude/task-queue/
    pending/        # tasks assigned, awaiting approval
    approved/       # tasks approved, ready for team-lead
    in-progress/    # team-lead working on it
    completed/      # done
```

### 2. Telegram Bot

**Setup:** Create bot via @BotFather, store token in `.env`

**Messages and actions:**

| Event | Message | Buttons |
|---|---|---|
| Task assigned | "New task: <name> (<list>)\nAssigned by: <creator>\nDescription: <200 chars>" | `[Approve]` `[Reject]` `[View on ClickUp]` |
| You tap Approve | Message updates to "Approved. Team lead spawned." | — |
| You tap Reject | Message updates to "Rejected. Moved back to 'to do'" | — |
| Missing base branches | "Base branch missing for:\n- fretron-order-manager — ?\nReply with branch name" | `[Use main for all]` |
| Plan ready | "Plan for: <task>\n\nApollo: <scope>\nAthena: <scope>\n\n2 agents, parallel" | `[Approve Plan]` `[Edit]` `[Reject]` |
| Edit plan | "What changes?" -> you reply -> revised plan sent | `[Approve Plan]` `[Edit]` `[Reject]` |
| Agent started | "Apollo started: <subtask description>" | — |
| Agent done | "Apollo done: PR #43 — <description>" | `[View PR]` |
| Agent failed (auto-retry) | "Apollo failed, retrying with error context..." | — |
| Agent failed (final) | "Apollo failed: <error>" | `[Retry]` `[Skip]` |
| All done | "All done: <task>\n\nPRs: #43, #44, #45\nTask moved to 'in review'" | `[View on ClickUp]` |

### 3. Team Lead: Virendra

**Implementation:** Claude Code custom skill at `~/.claude/plugins/skills/team-lead/`

**Trigger:** `/team-lead <taskId>` — invoked automatically by webhook receiver via `claude -p`

**Flow:**

1. **Read task** — scan `~/.claude/task-queue/approved/<taskId>.json`, fetch full details from ClickUp MCP (description, comments, subtasks, remarks)

2. **Parse remarks** — extract from ClickUp task:
   - Services involved (e.g., `services: integration_jspl_patratu, fretron-order-manager`)
   - Base branches per service (e.g., `branches: jspl: main, order-manager: feat/vr-pending-report`)

3. **Resolve missing branches** — for each service mentioned without a branch:
   - Send Telegram notification asking for base branch for that specific service
   - Wait for reply or `[Use main]` button tap

4. **Explore codebase** — using the service list from remarks:
   - Read CLAUDE.md files of involved services
   - Glob/Grep for relevant files
   - Understand code structure and dependencies

5. **Create plan** — break task into subtasks:
   - 1 subtask per developer agent
   - Assign files/scope per agent — ensure NO file overlap
   - If two subtasks must touch same file -> make them sequential
   - Decide agent count (1-5) based on task complexity

6. **Send plan to Telegram** — with `[Approve Plan]` `[Edit]` `[Reject]` buttons. Wait for approval.

7. **On plan approval** — for each subtask:
   - Create git worktree from the resolved base branch
   - Branch name: `agent/<taskId>/<subtask-slug>`
   - Spawn developer agent via Agent tool with `isolation: "worktree"`
   - Pass: task context, file scope, QA checklist, CLAUDE.md content, service-specific skills

8. **Track progress** — monitor agent completion/failure:
   - Send Telegram updates per agent
   - Auto-retry failed agents once with error context
   - On second failure -> Telegram `[Retry]` `[Skip]` buttons

8.5. **Prometheus Code Review** — for each completed agent:
   - Spawn Prometheus (Google L7 Staff Engineer reviewer) in same worktree
   - Prometheus reviews full diff, produces verdict: APPROVE / REQUEST_CHANGES / BLOCK
   - APPROVE → proceed to create PR
   - REQUEST_CHANGES/BLOCK → respawn developer with review feedback, re-review
   - Max 3 review rounds, then create PR with remaining issues noted
   - Telegram updates: "Prometheus reviewing...", "Prometheus approved" / "REQUEST_CHANGES (round N/3)"

9. **Create PRs** — for each agent that passed review:
   - Create PR with review summary in body
   - Include Prometheus verdict + rounds in PR description

10. **Completion** —
   - Collect all PR URLs
   - Update ClickUp: add comment with PR links + review summary, move status to "in review"
   - Clean up worktrees
   - Move task JSON to `completed/`
   - Send Telegram completion summary

### 4. Developer Agents: Apollo, Athena, Hephaestus, Hermes, Artemis

**Execution:** Claude Code sub-agents via Agent tool with `isolation: "worktree"`

**Agent assignment order:** Apollo (1st), Athena (2nd), Hephaestus (3rd), Hermes (4th), Artemis (5th)

**Each agent receives from Virendra:**
- Task description from ClickUp
- Specific files/scope (no overlap with other agents)
- Base branch and worktree path
- Service CLAUDE.md content (coding standards)
- QA checklist
- Branch name: `agent/<taskId>/<subtask-slug>`

**Lifecycle per agent:**

```
Phase 1: Understand
    - Read assigned files + related imports/dependencies
    - Understand existing patterns and conventions

Phase 2: Implement
    - Write code following CLAUDE.md conventions
    - Use existing skills (nodejs-coder / kotlin-developer)
    - Commit incrementally (small logical commits)
    - Stay within assigned scope — no scope creep

Phase 3: Self-QA Round 1 (Functional)
    - Re-read task requirements vs implementation
    - Run tests if available (npm test / gradle test)
    - Run linting if configured
    - Fix issues -> commit

Phase 4: Self-QA Round 2 (Code Quality)
    - Invoke code-review skill on own diff
    - Check: security, async pitfalls, resource leaks
    - Check: OWASP top 10, injection risks
    - Check: naming and patterns match codebase
    - Fix issues -> commit

Phase 5: Self-QA Round 3 (Integration)
    - Check for breakage outside assigned scope
    - Verify imports/exports correctness
    - Edge cases: null, empty arrays, concurrency
    - Final diff — no debug logs, no leftover TODOs
    - Fix issues -> commit

Phase 6: Ready for Review
    - Finalize commits (no debug logs, no TODOs)
    - Do NOT create PR — Prometheus reviews first
    - Return summary to Virendra

Phase 7: Fix Review Issues (if Prometheus requests changes)
    - Fix all P0 + P1 issues
    - Fix P2 if straightforward
    - Commit: fix/review: <what was fixed>
    - Return updated summary
```

### 5. Code Reviewer: Prometheus

**Role:** Google L7 Staff Engineer-level code reviewer. Final quality gate before any PR.

**Execution:** Claude Code sub-agent spawned in the SAME worktree as the developer agent (no isolation needed — reads the same code).

**Review phases:**
1. Understand the change (full diff + surrounding context)
2. Correctness review (logic, data integrity, edge cases)
3. Security review (injection, auth, secrets, input validation)
4. Performance review (N+1 queries, unbounded ops, connection pools)
5. Code quality (Google standards — SRP, naming, abstraction, consistency)
6. Integration review (API contracts, backwards compat, rollback safety)

**Issue severity:**
- P0 (Blocker): production break / security vuln → MUST fix
- P1 (Must Fix): bug under normal usage → MUST fix
- P2 (Should Fix): code smell / edge case → should fix
- P3 (Nit): style / minor → optional

**Verdicts:**
- APPROVE: only P2/P3 or clean → PR can be created
- REQUEST_CHANGES: P1 found → developer fixes, Prometheus re-reviews
- BLOCK: P0 found → developer fixes, Prometheus re-reviews

**Max 3 review rounds.** After round 3, PR is created with remaining issues in "Known Issues" section.

**Review output file:** `/tmp/review-<taskId>-<agentName>.md`

**Failure handling:**
- Agent fails during implementation -> Virendra retries once with error context appended
- Retry fails -> Telegram notification with `[Retry]` `[Skip]`
- Skip -> Virendra continues with remaining agents, flags subtask incomplete on ClickUp

### 5. Base Branch Resolution

**Priority order:**

1. **ClickUp task remarks/description** — first priority. Parse for branch specifications per service.
   - Format: `branches: jspl: main, order-manager: feat/vr-pending-report`

2. **Missing branches** — for any service mentioned in remarks WITHOUT a branch specified:
   - Send Telegram: "Base branch missing for: <service>. Reply with branch name"
   - Provide `[Use main]` button as quick default
   - Wait for reply

3. **Never guess** — no heuristics, no git branch searching. Either you specify it or the system asks.

### 6. File Structure

```
~/Fretron/agentic-code-automation/
    webhook-receiver/
        index.js              # Express server + ngrok + ClickUp webhook
        telegram.js           # Telegram bot with inline buttons
        clickup.js            # ClickUp API helpers (status update, webhook register)
        config.js             # Environment config
        package.json
        .env                  # TELEGRAM_BOT_TOKEN, CLICKUP_API_TOKEN, etc.
    docs/
        2026-03-26-agentic-automation-design.md   # this file

~/.claude/plugins/skills/team-lead/
    skill.md                  # /team-lead skill definition
    templates/
        developer-prompt.md   # Prompt template for developer agents
        qa-checklist.md       # 3-round QA checklist

~/.claude/task-queue/
    pending/                  # awaiting approval
    approved/                 # approved, ready for team-lead
    in-progress/              # team-lead working
    completed/                # done
```

### 7. Error Scenarios

| Scenario | Behavior |
|---|---|
| Agent fails, 1st attempt | Virendra auto-retries with error context |
| Agent fails, 2nd attempt | Telegram: "Agent failed: <error>" `[Retry]` `[Skip]` |
| You tap Skip | Virendra continues, flags subtask incomplete on ClickUp |
| ngrok URL changes (restart) | Webhook receiver auto-re-registers ClickUp webhook on startup |
| Claude Code session dies mid-run | Task stays in `approved/` or `in-progress/`, re-run `/team-lead` to resume |
| ClickUp webhook missed | `/team-lead` can be run manually — reads ClickUp directly |
| Two agents assigned same file | Virendra prevents this — makes them sequential |
| Max 5 agents exceeded | Virendra queues remaining subtasks, processes when an agent slot frees up |
| Telegram bot unreachable | Webhook receiver logs locally, retries Telegram send 3 times |

### 8. Tech Stack

| Component | Tech |
|---|---|
| Webhook receiver | Node.js, Express.js |
| Tunnel | ngrok (free tier) |
| Telegram bot | node-telegram-bot-api |
| ClickUp integration | ClickUp API v2 + MCP (in Claude Code) |
| Team lead | Claude Code custom skill |
| Developer agents | Claude Code Agent tool (isolation: worktree) |
| Git isolation | git worktrees |
| Task queue | File-based JSON (~/.claude/task-queue/) |
| CLI trigger | `claude -p "/team-lead <taskId>" --dangerously-skip-permissions` |

### 9. Configuration (.env)

```
TELEGRAM_BOT_TOKEN=<from @BotFather>
TELEGRAM_CHAT_ID=<your personal chat ID>
CLICKUP_API_TOKEN=<personal API token>
CLICKUP_TEAM_ID=<workspace ID>
CLICKUP_USER_ID=88871996
NGROK_AUTHTOKEN=<optional, for stable tunnels>
WEBHOOK_PORT=3050
MAX_CONCURRENT_AGENTS=5
```

### 10. Team Lead Skill — Evolution Mechanism

After every task completion, Virendra appends a learning entry to `~/.claude/plugins/skills/team-lead/evolution/log.md`:

```markdown
## <date> — <task name> (<taskId>)

**Agents:** <count>
**Parallel:** <count> | **Sequential:** <count>
**Services:** <list>
**Outcome:** all succeeded / N failed
**Learnings:**
- <what went well>
- <what failed and why>
- <pattern discovered>
**Plan accuracy:** did initial plan hold or needed revision?
```

At the START of every new task, Virendra reads this log to:
- Avoid repeating mistakes
- Reuse successful patterns
- Improve plan accuracy over time

The skill itself (`skill.md`) should be updated when systemic improvements are identified — not per-task tweaks, but fundamental workflow improvements (e.g., "always make Kotlin agents sequential when touching the same Gradle module").

### 11. Skill File Structure

```
~/.claude/plugins/skills/team-lead/
    skill.md                           # Main skill definition (10 steps)
    evolution/
        log.md                         # Learning log (newest first)
    templates/
        developer-prompt.md            # Prompt template with {{placeholders}}
        qa-checklist.md                # 3-round QA checklist

~/.claude/.env.telegram                # BOT_TOKEN + CHAT_ID
~/.claude/task-queue/
    pending/                           # tasks assigned, awaiting approval
    approved/                          # approved, ready for team-lead
    in-progress/                       # team-lead currently working
    completed/                         # done
    telegram-responses/                # callback responses from webhook receiver
```

### 12. Future Enhancements (Not in scope now)

- **Infra isolation** — separate DB/Redis namespaces per agent
- **Cloud deployment** — move webhook receiver to cloud VM for always-on
- **Agent SDK migration** — replace Claude Code CLI spawning with Agent SDK for better lifecycle control
- **Dashboard** — web UI for monitoring all agents in real-time
- **Auto-assignment** — team-lead pulls unassigned tasks from ClickUp backlog
- **Learning** — agents remember past task patterns for faster planning
