<a id="xiaobai--v0510"></a>

# xiaobai

[中文](README.md) · English

xiaobai is a human-led open-source AI engineering collaboration framework and Skill toolkit designed to curb structural drift, silent constraint loss, and opaque execution in **multi-module, multi-revision, cross-session** software projects.

**Scope & Distinction.** One-off scripts, single-file tweaks, and quick Q&A belong directly in your host's native chat—no kernel needed. xiaobai pays off when work spans multiple contracts and modules, requirements change mid-stream, sessions hand off unfinished work, or maintainers need verifiable evidence before adopting changes. Unlike plain Markdown notes or chat-summary memory plugins, xiaobai binds requirements, ownership, candidate versions, independent checks, human approvals, and external delivery receipts to exact traceable digests.

## 1. Five Engineering Problems We Address

Modern frontier models are strong at single-turn coding, yet five failure modes persist across long-horizon, multi-module engineering:

| Problem | Typical Failure in Long-Horizon Work | How xiaobai Addresses It |
| --- | --- | --- |
| **Constraint & Handoff Loss** | Late in a long session a model still sees earlier rules in context yet silently drops them downstream; across handoffs, the next session lacks the original basis—producing green local tests that violate earlier constraints. | Persists applicable rules, versions, and open items in a local project ledger so fresh sessions restore exact scope and SHA-256 `drifted_docs` notices. |
| **Unclear Architecture & Ownership** | Local patches compile, but neither maintainers nor models can clearly trace who owns a shared contract, who consumes it, or what a change breaks. | Separates project-level shared contracts from module-level autonomy, registering ownership, interface versions, and dependencies. |
| **Opaque Execution & Side Effects** | A plain “done” summary hides what changed, which rule version applied, what failed, and whether external targets actually updated. | Separates proposals, independent checks, human snapshot approvals, and side-effect reconciliation, inspectable directly in the workbench. |
| **Unreusable Fixes & Counterexamples** | Debugging lessons stay trapped in one chat; on a superficially similar task whose prerequisites shifted, the model repeats the mistake or misapplies the old fix. | Versioned Skills and Error records bind prerequisites, counterexamples, and stop conditions so models know when to reuse and when to stop. |
| **Unverified Provenance for Learning** | Raw chat logs mix speculation with verified results and cannot serve directly as trustworthy semantic learning material. | Project records and conversation traces pair goals, attempts, corrections, and verified outcomes into a provenance-backed semantic foundation. |

## 2. Core Design Rationale

**1. Logical L0 / L1 Dual-Layer Store & Progressive Loading.** Humans set the overall design. The project layer (L0) holds shared constraints, module boundaries, and public contracts; the module layer (L1) holds team-local candidates, verification status, and open items inside the same Store. Rather than stuffing full history into every window, fresh sessions load progressively (`overview -> directory -> targeted docs`) and surface only documents whose digests actually drifted (`drifted_docs`).

**2. Scope-Tiered Execution Without Slowing Routine Edits.** Routine edits take a light path with local module patches and result confirmation; design-only decisions can close with a scoped design completion; formal deliveries route through frozen dispatch, branch checks, candidate comparison, snapshot-bound human approval, and side-effect reconciliation. Supported hosts can also route sessions dynamically between light execution and scoped design (`designgate`).

**3. Multi-Candidate Retention, Composition (`A+B->C`) & Cross-Module Combination Locks.** A module can retain competing candidates and combine verified parts (e.g., core logic from A with edge-case handling from B) into a new candidate C that undergoes its own independent check. For joint releases, maintainers lock exact verified module versions together—making the re-verification blast radius explicit whenever a single module is later replaced.

**4. Counterexample-Backed Skill Growth.** Proven troubleshooting and engineering workflows are captured as versioned Skills with explicit prerequisites, counterexamples, and stop conditions instead of naive post-hoc summaries.

**5. Engineering Ledger & Semantic Learning Boundary.** The engineering ledger and workbench serve traceable collaboration today, while paired project and conversation records build a provenance-backed semantic foundation for open research into external or native semantic learners. Corpus capture stays off by default and requires explicit authorization and provenance verification.

## 3. Capabilities & Workbench Previews

- **Five Backend Interfaces**: (1) Zero-install project Skills (`$records`, `$sync`, `$grow`); (2) trusted Python factories; (3) private JSONL stdio host; (4) official MCP stdio bridge (`ordinary-light` 2–3 tool handoff, `compact` 6-tool gateway, and `legacy` surface); (5) standalone review, combination, and recovery CLIs plus a stateless Node protocol bridge.
- **Desktop Workbench & Preliminary DSH / Hannes Integration**: Six core views covering project overview, module & dependency map, conversation/attempt swimlanes, version comparison, four-dimension Skill view, and Error library. Preliminary DSH and Hannes integration supports embedded native host conversations beside work details (preserving per-session drafts and focus), low-distraction top-bar cross-work attention cues, the optional Big Fish desktop companion, and `Ctrl+K` / `Cmd+K` quick navigation.
- **Delivery Reconciliation & Offline Recovery**: Timeouts and disconnects never fabricate success—operations stay `unknown` and reconcile read-only against targets via original idempotency keys (including local test Git delivery checks), alongside consistent SQLite backup and offline recovery.

[![Daily module view in the sample workbench showing owned work, versions, and linked conversations](screenshots/02-module-light.png)](screenshots/02-module-light.png)

Selecting a linked session in a supported desktop host embeds the native conversation history and composer right beside work details; when another work item raises an approval or turn error, a restrained banner appears beneath the toolbar with one-click return to your draft. [DSH native inline chat](screenshots/08-inline-conversation-dark.png) · [Cross-work background attention](screenshots/10-workbench-attention.png)

<details>
<summary>More workbench screenshots</summary>

[Project overview](screenshots/01-overview-light.png) · [Conversations and parallel attempts](screenshots/03-conversation-swimlane-light.png) · [Version comparison](screenshots/04-versions-light.png) · [Skill conditions](screenshots/05-skills-light.png) · [Error context](screenshots/06-errors-light.png) · [Big Fish companion status](screenshots/07-whale-workbench-light.png) · [Hannes in-page reply](screenshots/09-hannes-inline-conversation.png)

</details>

## 4. Quick Start

### Track A: Zero-Install Project Skills

In a Codex workspace configured with project Skills, invoke the short names directly or ask your assistant to read the corresponding `SKILL.md`:

| Engineering Situation | What to Ask |
| --- | --- |
| Handing unfinished work to the next session | [`$records`](skills/kernel-maintain-records/SKILL.md) Record the original shared-contract change, what passed verification, and what downstream modules still owe. |
| A shared interface or constraint changed | [`$sync`](skills/kernel-sync-module-design/SKILL.md) Identify every module depending on this contract, stale design bases, and the joint verification scope. |
| Turning a hard-won fix into a reusable method | [`$grow`](skills/kernel-grow-skills/SKILL.md) Distill this regression investigation into a Skill with prerequisites, counterexamples, and stop conditions. |

### Track B: Standard MIT Package (`v0.51.0`) & One-Click DSH Setup

To share a local SQLite ledger across sessions via MCP or the desktop workbench, install the standard MIT `v0.51.0` bundle (requires Python >= 3.12):

- **Install Kernel & MCP Bridge**: Unpack `xiaobai-v0.51.0-win-x64.zip`, run `./install.ps1` in a Python 3.12+ virtual environment (or `pip install "project_kernel-0.51.0-py3-none-any.whl[mcp]"`), and point your MCP stdio client to it. [Installation guide](docs/release.md) · [Client & workbench setup](docs/integration.md)
- **One-Click DSH Desktop Setup**: Quit DSH Desktop and run `.\project-package\extensions\dsh-kernel-frontend\install-dsh-plugin.ps1` from the unpacked bundle or full source checkout (or run with `-PrepareOnly` while DSH is open and paste the printed `link:` path in DSH Plugin Manager).

## 5. Directions, Verified Scope & License

- **High-Level Directions**: Advance multi-host real-project collaboration stability and handoffs, mature the desktop workbench and delivery/recovery workflows, and explore provenance-verified semantic foundations and learners under explicit authorization.
- **Verified Scope & Honest Limits**: Isolated verification covers the kernel, protocol bridge, `ordinary-light` / `compact` MCP, workbench inline conversation and cross-work attention, and clean-room `v0.51.0` installation; the `2026-11-20` baseline snapshot also records 2,636 passing engineering checks. Hosted production deployment, multi-user sign-off, and long-horizon net-benefit studies remain open (`release_approved=false`). [Public benchmark data (2026-11-20 snapshot)](public-benchmark.json)
- **License & Academic Attribution**: Repository sources and the `v0.51.0` standard bundle use the standard [MIT License](LICENSE) (historical `v0.50.0` compiled distributions remain under their bundled terms). The author retains independent academic publication and attribution rights over xiaobai's problem-definition framework, dual-layer collaboration and combination mechanisms, and semantic foundation concepts; if you use these ideas, architecture, or public materials in papers or technical reports, please cite per [CITATION.cff](CITATION.cff).
