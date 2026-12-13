---
name: node-testing-best-practices
description: Best practices for fast, deterministic unit and integration tests using node:test and node:assert/strict.
---
# Node.js Testing Best Practices
1. Use `node:test` (`describe`, `it`) and `node:assert/strict` with zero external test runner overhead.
2. Isolate filesystem tests with `fs.mkdtemp` in `os.tmpdir()` and clean up in `after` / `finally` blocks.
3. Test both happy paths and failure/boundary cases (invalid config, path traversal, cyclic dependencies, error routing).
