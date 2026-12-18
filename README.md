# SDD Agent Harness Template

A config-driven **Spec-Driven Development (SDD)** multi-agent swarm orchestrator built with TypeScript, Zod, and GitHub Copilot SDK / VS Code Language Model APIs.

Use this repository as a reusable template for new software projects. Each project is configured declaratively via `sdd.config.json`, role prompts in `.agent/roles/`, and domain skills in `.agent/skills/`.

## Architecture

1. **Architect Phase**: Reads `.agent/roles/architect.md` and available skills, then generates a validated `SwarmPlan` (dependency DAG of conflict-free `WorkPackage`s).
2. **Human-in-the-Loop (HITL) Approval**: Displays the plan and requests confirmation before modifying project files.
3. **Parallel Swarm Execution**: Runs independent `WorkPackage`s concurrently up to `maxConcurrency`, enforcing scoped file access (`allowedFiles`) and workspace path safety.
4. **Verification Gate & Auto-Repair Loop**: Runs the configured `verificationGate` (TypeScript + tests, custom shell command, or none). If failures map to specific package files, affected packages and their downstream dependents are automatically re-run with error diagnostics.
5. **Code Review Phase**: Runs `.agent/roles/reviewer.md` against the task specification, architecture summary, and a compact `git diff` of modified files.
6. **Pipeline Telemetry**: Prints a Markdown summary table with phase-by-phase token estimates (or adapter-reported usage), tool calls, and duration.

## Token & Cost Optimizations

- **Targeted edits (`edit_project_file`)**: Developers apply search/replace patches instead of rewriting entire files during repairs.
- **Scoped discovery (`search_project_files`, bounded `read_project_file` / `list_project_files`)**: Line-range reads and character/file caps prevent oversized context bloat.
- **Pre-loaded required skills**: Required developer skills are injected once into a shared system prompt across parallel workers to eliminate extra tool roundtrips and maximize prompt caching.
- **Compact schemas & fast-tier retries**: The Architect receives a minified JSON Schema, and pure JSON syntax errors retry on the `fast` model tier.
- **Smart repair loop**: Only broken packages are re-run (without losing completed upstream summaries), and `typescript` test stack traces are parsed back to owning packages.
- **Configurable budgets (`limits`)**: Set `maxToolIterations`, `maxReadChars`, `maxListFiles`, `maxSummaryChars`, and optional `maxTotalEstimatedTokens` in `sdd.config.json`.

## Quick Start

```bash
npm install
npm run build
npm test
```

Run via CLI:

```bash
node dist/cli.js "Add a rate limiter utility with unit tests" --yes
# or with a custom config file:
node dist/cli.js "Implement user service" --config ./sdd.config.json
```

### VS Code Copilot Chat & Command Palette

The VS Code extension uses the modern **Language Model Tool** (`vscode.lm.registerTool`) and **Custom Agent** APIs (avoiding deprecated Chat Participants):

- **Copilot Chat Custom Agent**: Select **SDD Swarm** from the Copilot Chat Agent Picker (defined in [.github/agents/sdd.agent.md](.github/agents/sdd.agent.md)).
- **Copilot Chat Tool Reference**: In Agent Mode, reference `#sddPipeline` directly in your prompt.
- **Command Palette**: Run `SDD: Run Swarm Pipeline` (`Ctrl+Shift+P` / `Cmd+Shift+P`) to execute the pipeline with live output in the `SDD Agent Harness` Output Channel.

## Configuration (`sdd.config.json`)

The harness reads `sdd.config.json` from the workspace root (falling back to the `typescript-node` preset if missing).

```json
{
  "preset": "typescript-node",
  "projectName": "my-service",
  "allowedPathPrefixes": ["src/", "tests/"],
  "specialties": ["backend", "frontend", "core", "tests"],
  "maxPackages": 6,
  "maxConcurrency": 3,
  "maxRepairAttempts": 3,
  "rolesDir": ".agent/roles",
  "skillsDir": ".agent/skills",
  "limits": {
    "maxToolIterations": 20,
    "maxReadChars": 24000,
    "maxListFiles": 250,
    "maxSummaryChars": 1200
  },
  "verificationGate": {
    "type": "typescript",
    "tsconfigPath": "tsconfig.json",
    "testCommand": "node --test dist/tests/*.test.cjs",
    "timeoutMs": 120000
  }
}
```

### Presets

- **`typescript-node`** (default): Configures `src/` & `tests/`, TypeScript + Node skills, and the `typescript` verification gate (`tsc --noEmit` + optional `testCommand`).
- **`custom`**: Minimal generic baseline (`src/`, `core` & `tests` specialties, `none` gate by default) ready to customize for any stack.

### Custom Verification Gate Examples

**Python (`pytest`)**:

```json
{
  "preset": "custom",
  "projectName": "my-python-app",
  "allowedPathPrefixes": ["app/", "tests/"],
  "specialties": ["api", "core", "tests"],
  "verificationGate": {
    "type": "command",
    "command": "pytest",
    "args": ["-q"],
    "timeoutMs": 120000
  }
}
```

**Go (`go test`)**:

```json
{
  "preset": "custom",
  "projectName": "my-go-service",
  "allowedPathPrefixes": ["cmd/", "internal/", "pkg/"],
  "specialties": ["api", "core", "tests"],
  "verificationGate": {
    "type": "command",
    "command": "go",
    "args": ["test", "./..."],
    "timeoutMs": 120000
  }
}
```

**Salesforce (`sf project deploy validate`)**:

```json
{
  "preset": "custom",
  "projectName": "my-sf-project",
  "allowedPathPrefixes": ["force-app/"],
  "specialties": ["apex-backend", "lwc-frontend", "metadata", "apex-test"],
  "verificationGate": {
    "type": "command",
    "command": "sf",
    "args": ["project", "deploy", "validate", "--source-dir", "force-app", "--target-org", "dev-scratch", "--json"],
    "timeoutMs": 180000
  }
}
```

## Customizing Roles & Skills (Agent Skills Open Standard)

- **Roles** (`.agent/roles/`): Edit `architect.md`, `developer.md`, and `reviewer.md` to match your project's architecture and conventions.
- **Skills** (`.agent/skills/<skill-name>/`): Skills follow the [Agent Skills Open Standard](https://agentskills.io) with 3-tier progressive disclosure:
  ```text
  .agent/skills/<skill-name>/
  ├── SKILL.md       # Required: YAML frontmatter (name, description, optional license/compatibility/metadata/allowed-tools) + instructions
  ├── references/    # Optional: Detailed docs (start each file with a `## Table of Contents`) loaded on demand via load_skill(skillName, resourcePath)
  ├── scripts/       # Optional: Executable helper scripts
  └── assets/        # Optional: Templates or static assets
  ```
  The folder name must be lowercase alphanumeric with single hyphens and match the `name` field in `SKILL.md` frontmatter.
- **MCP Servers**: Add project-specific MCP servers in `.mcp.json` as needed.
