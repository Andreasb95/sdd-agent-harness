---
name: node-testing-best-practices
description: Best practices for fast, deterministic unit and integration tests using node:test and node:assert/strict. Use when writing, updating, or reviewing automated tests in tests/.
license: MIT
compatibility: Requires Node.js >=20.0.0 with built-in node:test runner
metadata:
  author: sdd-agent-harness
  version: "1.0"
allowed-tools: load_skill list_project_files read_project_file write_project_file
---

# Node.js Testing Best Practices

## When to Use
Load this skill before writing or reviewing unit and integration tests in `tests/`.

## Instructions
1. Use Node's built-in `node:test` (`describe`, `it`) and `node:assert/strict` with zero external test framework dependencies.
2. Isolate all filesystem tests inside temporary directories created with `fs.mkdtemp(path.join(os.tmpdir(), ...))` and remove them in `finally` blocks.
3. Cover both valid paths and negative/boundary cases: invalid schemas, path traversal attempts, dependency cycles, and error-routing edge cases.
4. Keep assertions deterministic without relying on wall-clock timing, network calls, or local machine paths.

## References
- Reusable test patterns and fixtures: [references/test-patterns.md](references/test-patterns.md)
