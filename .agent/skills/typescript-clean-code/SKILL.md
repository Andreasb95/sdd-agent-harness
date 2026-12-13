---
name: typescript-clean-code
description: Standards for clean, strictly typed TypeScript and Node.js modules.
---
# TypeScript Clean Code Standards
1. Prefer explicit return types on exported functions and strict type safety (avoid `any` unless narrowing unknown external input).
2. Validate external or untrusted inputs with schemas (e.g., Zod) at module boundaries.
3. Keep functions small, single-purpose, and free of duplicated logic; use early returns to keep nesting shallow.
4. Normalize paths and handle cross-platform differences cleanly when working with `node:path` and `node:fs`.
