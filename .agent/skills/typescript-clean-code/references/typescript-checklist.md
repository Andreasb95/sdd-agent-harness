# TypeScript & Node.js Clean Code Checklist

## Table of Contents
- [Type Safety](#type-safety)
- [Module Boundaries & Error Handling](#module-boundaries--error-handling)
- [Cross-Platform Path Handling (Windows & POSIX)](#cross-platform-path-handling-windows--posix)

## Type Safety
- Avoid `any` in public interfaces; use `unknown` for untrusted JSON and narrow via Zod or type guards.
- Use `import type` for type-only imports to prevent circular runtime dependencies.
- Use discriminated unions (`type: 'typescript' | 'command' | 'none'`) for variant configuration and exhaustive `switch` statements.

## Module Boundaries & Error Handling
- Parse untrusted JSON with `try/catch` and validate structure with `Schema.safeParse` or `Schema.parse`.
- Include contextual identifiers (file path, package ID, config key) in thrown `Error` messages.
- Clean up resources (`readline.Interface`, temporary directories) in `finally` blocks.

## Cross-Platform Path Handling (Windows & POSIX)
- Convert `\` to `/` when comparing relative paths against `allowedFiles` or `allowedPathPrefixes`.
- Reject absolute paths and `..` segments using `path.resolve` + `path.relative(root, resolved)`.
