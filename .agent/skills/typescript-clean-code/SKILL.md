---
name: typescript-clean-code
description: Standards for clean, strictly typed TypeScript and Node.js modules. Use when implementing, refactoring, or reviewing TypeScript source files, schemas, or CLI/IDE adapters.
license: MIT
compatibility: Requires Node.js >=20.0.0 and TypeScript >=5.0
metadata:
  author: sdd-agent-harness
  version: "1.0"
allowed-tools: load_skill list_project_files read_project_file write_project_file
---

# TypeScript Clean Code

## When to Use
Load this skill before authoring or reviewing any TypeScript module in `src/`.

## Instructions
1. Declare explicit return types on exported functions and keep `strict` TypeScript types free of unnecessary `any`.
2. Validate external, CLI, config, or LLM outputs with Zod schemas at module boundaries.
3. Keep functions small and focused using early returns instead of deep nesting; extract shared helpers rather than duplicating logic.
4. Normalize file paths across platforms (`path.resolve`, `path.relative`, forward-slash normalization) and enforce workspace boundary checks on all user/agent-supplied paths.

## References
- Detailed typing, validation, and path-safety checklist: [references/typescript-checklist.md](references/typescript-checklist.md)
