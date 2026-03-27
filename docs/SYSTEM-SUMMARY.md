# Agni Code Bot — Full System Summary

**Date:** 2026-03-27
**Author:** Virendra Pratap
**Purpose:** Complete reference for reviewing the multi-agent automation system

---

## What This System Does

Automates software development tasks from ClickUp task assignment to PR creation. When a task is assigned to Virendra on ClickUp, the system:

1. Sends a Telegram notification with Approve/Reject buttons
2. On approval, spawns a team-lead agent (Virendra) that explores the codebase
3. Team-lead creates an implementation plan, sends to Telegram for approval
4. On plan approval, spawns developer agents (Apollo, Athena, etc.) in isolated git worktrees
5. Each developer implements + 3 QA rounds + real API tests against QA org
6. Prometheus (L7 Staff Engineer reviewer) reviews each agent's code
7. PRs created with review summary
8. ClickUp task updated with comments at every milestone
9. All progress visible via Telegram commands (/status, /logs, /stop, /pause)

---

## Directory Layout

### 1. Webhook Receiver — `~/Fretron/agentic-code-automation/`

The runtime server that bridges ClickUp, Telegram, and Claude Code.

```
~/Fretron/agentic-code-automation/
├── docs/
│   ├── 2026-03-26-agentic-automation-design.md   # Original design spec
│   └── SYSTEM-SUMMARY.md                         # This file
├── start.sh                                       # Start ngrok + server + register webhook
├── stop.sh                                        # Stop everything
└── webhook-receiver/
    ├── .env                    # Tokens: Telegram, ClickUp, workspace config
    ├── package.json            # Dependencies: express, node-telegram-bot-api, axios, ngrok
    ├── config.js               # Config loader from .env
    ├── index.js                # Express server — ClickUp webhook + Telegram Gateway API + State API
    ├── telegram.js             # Telegram bot — buttons, commands, free-form messages, /interrupt
    ├── clickup.js              # ClickUp API + task queue + session-based team-lead spawning
    ├── state.js                # Shared state file (state.json) for /status tracking
    └── cleanup.js              # 2-day retention cleanup for stale files
```

**Key APIs exposed by the server (localhost:3050):**

| Endpoint | Purpose |
|---|---|
| `POST /webhook/clickup` | ClickUp webhook receiver |
| `POST /api/telegram/notify` | Send Telegram message (fire-and-forget) |
| `POST /api/telegram/ask-branch` | Ask user for branch + poll response |
| `POST /api/telegram/send-plan` | Send plan for approval + poll response |
| `GET /api/telegram/response/:id` | Poll for Telegram callback response |
| `POST /api/clickup/comment` | Post ClickUp comment |
| `POST /api/clickup/status` | Update ClickUp task status |
| `POST /api/state/task` | Update task state (drives /status) |
| `POST /api/state/agent` | Update agent state |
| `GET /api/state/signals/:taskId` | Check control signals (stop/pause/skip) |
| `GET /api/instructions/:taskId` | Read + clear queued user instructions |
| `POST /api/respawn` | Respawn team-lead with extra context |
| `GET /health` | Health check |

**Telegram Commands:**

| Command | Action |
|---|---|
| `/status` | Agent status + Stop/Pause/Refresh buttons |
| `/stop` | Kill team-lead, start next queued task |
| `/pause` | Pause after current step |
| `/resume` | Resume paused task |
| `/queue` | View active + waiting tasks |
| `/logs` | Structured activity log (team-lead + agents) |
| `/logs <agent>` | Agent-specific details (status, branch, review, PR) |
| `/skip_review <agent>` | Skip Prometheus, create PR directly |
| `/override <agent>` | Approve agent's code as-is |
| `/interrupt <msg>` | Kill team-lead, restart with urgent instruction |
| `/help` | All commands |
| (any text) | Queued as instruction for team-lead (non-destructive) |

---

### 2. Team Lead Skill — `~/.claude/plugins/skills/team-lead/`

The brain of the system. Defines how Virendra orchestrates work.

```
~/.claude/plugins/skills/team-lead/
├── skill.md                      # Main orchestration skill (11 steps)
│                                 #   - Task type detection (debug/feature/refactor)
│                                 #   - Playbook-driven workflow
│                                 #   - Context persistence across respawns
│                                 #   - State API updates at every step
│                                 #   - ClickUp comments at milestones
│                                 #   - Instruction queue reading
│                                 #   - Control signal checking (stop/pause/skip)
│
├── playbooks/                    # Task-type-specific workflows
│   ├── debug.md                  # Bug/fix flow: evidence → trace → RCA → validate → fix
│   ├── feature.md                # Feature flow: understand → study patterns → plan → implement
│   └── refactor.md               # Refactor flow: measure → scope → implement → verify
│
├── templates/                    # Prompt templates for sub-agents
│   ├── developer-prompt.md       # Developer agent (Apollo/Athena/etc) prompt
│   │                             #   - QA env credentials injection
│   │                             #   - 3 self-QA rounds
│   │                             #   - Phase 3.5: real API testing (3+ scenarios)
│   │                             #   - Phase 5: fix Prometheus review issues
│   ├── qa-checklist.md           # 3-round QA: functional → code quality → integration
│   └── reviewer-prompt.md        # Prometheus (L7 reviewer) prompt
│                                 #   - 6 review phases
│                                 #   - P0/P1/P2/P3 severity
│                                 #   - APPROVE / REQUEST_CHANGES / BLOCK verdicts
│
├── services/                     # Comprehensive architecture docs per microservice
│   ├── fretron-order-manager.md            # 42KB — Kotlin/Vert.x, 71 sections
│   ├── fretron-shipment-manager.md         # 44KB — LSM, TransRail, 75 sections
│   ├── shipment-cost-manager.md            # 41KB — vendor bills, GST, COA, 92 sections
│   ├── integration_jspl_patratu.md         # 39KB — Node.js, order plan, VR builder, 80 sections
│   ├── fretron-one-ui.md                   # 38KB — Angular 15, 54 modules, 85 sections
│   ├── fretron-central-notification-manager.md  # 27KB — WhatsApp/email/SMS, 29 sections
│   ├── fretron-consignment-manager.md      # 21KB — CN lifecycle, POD
│   ├── fretron-freight-pricing.md          # 21KB — pricing engine
│   ├── fretron-issue-manager.md            # 25KB — issues, automation rules
│   ├── LBS.md                              # 28KB — location services, 40+ endpoints
│   ├── fretron-shipment-vew.md             # 28KB — shipment view service
│   └── _integration_template.md            # Template for new integrations
│
└── evolution/
    └── log.md                    # Learnings from past task executions
                                  #   - Captures: task type, playbook used, agents, outcome
                                  #   - Feeds back: playbook improvements
                                  #   - Updated after every completed task
```

**Skill Key Features:**

- **Task type auto-detection** — classifies bug/feature/refactor from title keywords
- **Playbook-driven** — each type follows its own flow (no generic steps)
- **No narration** — reports findings, not process ("Found CME at line 435" not "Let me look at...")
- **Context persistence** — saves `~/.claude/task-queue/context/<taskId>.json` after every step
- **Session-based** — uses `claude -p --session-id` for first run, `--resume` for follow-ups
- **Self-evolving** — updates playbooks + evolution log after each task

---

### 3. Task Queue — `~/.claude/task-queue/`

File-based task lifecycle management.

```
~/.claude/task-queue/
├── pending/              # Tasks assigned, awaiting Telegram approval
├── approved/             # Tasks approved, ready for team-lead
├── in-progress/          # Team-lead actively working
├── completed/            # Done
├── context/              # Saved team-lead context per task (for respawn)
├── activity/             # Activity log files (virendra-<taskId>.md)
├── instructions/         # Queued user instructions per task
│   └── <taskId>/         #   One .json file per queued message
├── telegram-responses/   # Telegram callback responses (button presses, text replies)
└── state.json            # Shared state file (drives /status command)
```

**Task lifecycle:** `pending → approved → in-progress → completed`

**Retention:** 2 days — cleanup runs on startup + every 6 hours

**Sequential execution:** Only one task runs at a time. Additional approved tasks queue and auto-start when the current one finishes.

---

### 4. Memory — `~/.claude/projects/.../memory/`

Persistent memory across conversations.

```
memory/
├── MEMORY.md                         # Index file
├── user_clickup_identity.md          # Virendra Pratap, ID 88871996
├── reference_yellow_diamond_qa.md    # QA org credentials (orgId + token)
├── feedback_single_session.md        # One session per task, never kill+respawn
├── feedback_analyze_attachments_rca.md  # Always analyze ClickUp attachments in RCA
└── feedback_evolve_skills.md         # Auto-update skills on workflow feedback
```

---

### 5. Config — `~/.claude/.env.telegram`

Telegram bot credentials (shared between webhook receiver and team-lead skill).

```
BOT_TOKEN=7653821788:AAHDwHRW6NoN-hOOQL6JXEer6eYoHLMdudc
CHAT_ID=1093868254
```

---

## Architecture Flow

```
ClickUp (task assigned to Virendra)
    │ webhook
    ▼
Webhook Receiver (localhost:3050, exposed via ngrok)
    ├── Saves to pending/
    ├── Sends Telegram: [Approve] [Reject] [View on ClickUp]
    │
    ▼ (user taps Approve)
    ├── Moves to approved/
    ├── Updates ClickUp status → "in progress"
    ├── Spawns: claude -p --session-id <uuid> --dangerously-skip-permissions
    │
    ▼
Team Lead: Virendra (persistent Claude session)
    ├── Reads playbook (debug/feature/refactor based on task type)
    ├── Reads service architecture docs for involved services
    ├── Reads evolution log for past learnings
    ├── Explores codebase → creates plan
    ├── Posts ClickUp comments at each milestone
    ├── Sends plan to Telegram → user approves
    ├── Spawns developer agents in git worktrees
    │
    ▼
Developer Agents: Apollo, Athena, Hephaestus, Hermes, Artemis (max 5)
    ├── Implement in isolated git worktrees
    ├── 3 self-QA rounds (functional → code quality → integration)
    ├── Real API tests (3+ scenarios against QA org)
    │
    ▼
Code Reviewer: Prometheus (L7 Staff Engineer)
    ├── 6-phase review (correctness, security, performance, quality, integration)
    ├── P0-P3 severity classification
    ├── APPROVE → create PR
    ├── REQUEST_CHANGES → developer fixes → re-review (max 3 rounds)
    │
    ▼
PRs Created
    ├── PR body includes: review summary, QA notes, test results
    ├── ClickUp: comment with all PR links
    ├── Telegram: completion summary
    │
    ▼
Evolution
    ├── Append learnings to evolution/log.md
    └── Update playbook if systemic improvement found
```

---

## Agents

| Agent | Role | Named After |
|---|---|---|
| **Virendra** | Team lead — orchestrates, plans, monitors | User's namesake |
| **Apollo** | Developer agent 1 | God of knowledge |
| **Athena** | Developer agent 2 | Goddess of wisdom |
| **Hephaestus** | Developer agent 3 | God of craftsmanship |
| **Hermes** | Developer agent 4 | Messenger god |
| **Artemis** | Developer agent 5 | Goddess of the hunt |
| **Prometheus** | Code reviewer (L7 Staff Engineer) | Titan who gave fire to humanity |

---

## Service Architecture Knowledge Base

12 comprehensive architecture documents (355KB, 9,554 lines total) covering every Fretron microservice:

| Service | Type | Size | Coverage |
|---|---|---|---|
| fretron-order-manager | Kotlin/Vert.x | 42KB | Sales orders, auctions, freight units, indent, DI, state machines, optimistic locking |
| fretron-shipment-manager | Kotlin/Vert.x | 44KB | LSM, task lifecycle, TransRail, TransShipment, pre-hooks, gateways |
| shipment-cost-manager | Kotlin | 41KB | Vendor bills, invoices, GST, COA, GL posting, credit/debit notes |
| integration_jspl_patratu | Node.js/Express | 39KB | Order plan, VR builder, plant events, DP load allocation, Redis queues |
| fretron-one-ui | Angular 15 | 38KB | 54 modules, NgRx state, 200+ components, routing, API integration |
| fretron-central-notification-manager | Kotlin | 27KB | WhatsApp (Facebook Graph API), email, SMS, push, quotas, 12 known bugs |
| fretron-consignment-manager | Kotlin | 21KB | CN lifecycle, POD tracking, Kafka consumers |
| fretron-freight-pricing | Kotlin | 21KB | Pricing engine, condition records, charge types |
| fretron-issue-manager | Kotlin | 25KB | Issues, automation rules, email (SendGrid), escalation |
| LBS / fretron-shipment-vew | Node.js | 28KB | 40+ REST resources, location tracking, reports, load builder |

---

## Key Design Decisions

1. **Single session per task** — `claude -p --session-id` on first run, `--resume` for follow-ups. No kill+respawn on user messages.

2. **Context persistence** — Team-lead saves exploration results to `context/<taskId>.json` after every step. Respawns read this instead of re-exploring.

3. **Playbook-driven** — Bug, feature, and refactor tasks follow different flows. Playbooks evolve after each task.

4. **Non-destructive messaging** — Regular Telegram messages queue as instructions. Only `/interrupt` kills the team-lead.

5. **Sequential task execution** — One task at a time. Additional approved tasks auto-queue and start when current finishes.

6. **Prometheus review gate** — Every PR requires L7 code review. Max 3 review rounds, then ships with known issues documented.

7. **Real API testing** — Developer agents test against QA org with real entities. QA credentials must be in ClickUp task description.

8. **ClickUp as source of truth** — Task details, branches, QA creds all read from ClickUp. Comments posted at every milestone.

9. **2-day retention** — State, activity logs, responses auto-cleaned after 48 hours.

10. **Service architecture docs** — 355KB of comprehensive per-service documentation that agents read before working on any service.

---

## Known Limitations

1. **`claude -p` is single-shot** — each `--resume` is a separate response cycle. Team-lead can't maintain a truly interactive session.

2. **ngrok free tier** — URL changes on restart. `start.sh` handles re-registration but ClickUp webhook has a ~5s delay.

3. **No infra isolation** — Developer agents share the same DB/Redis. Phase 2 enhancement.

4. **Telegram Markdown parsing** — Some messages fail to render. Fixed by falling back to plain text.

5. **Activity log depends on team-lead cooperation** — If the team-lead doesn't call the APIs, /status shows stale data.

6. **Max context window** — Very large tasks may exceed Claude's context. The service architecture docs (355KB) are read selectively, not all at once.

---

## How to Start

```bash
# Start the system
bash ~/Fretron/agentic-code-automation/start.sh

# Stop the system
bash ~/Fretron/agentic-code-automation/stop.sh

# View logs
tail -f /tmp/agni-code-bot.log

# Check health
curl http://localhost:3050/health
```

Then assign a task on ClickUp → approve on Telegram → watch agents work.

---

## File Sizes Summary

| Component | Files | Total Size |
|---|---|---|
| Webhook receiver (code) | 8 | ~25KB |
| Team lead skill | 1 | ~30KB |
| Playbooks | 3 | ~5KB |
| Agent templates | 3 | ~15KB |
| Service architecture docs | 12 | ~355KB |
| Design spec | 1 | ~15KB |
| This summary | 1 | ~12KB |
| **Total** | **29** | **~457KB** |
