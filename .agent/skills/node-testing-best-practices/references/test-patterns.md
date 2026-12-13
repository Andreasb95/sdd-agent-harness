# Node.js Test Patterns (`node:test`)

## Table of Contents
- [Isolated Filesystem Fixture](#isolated-filesystem-fixture)
- [Async Rejection Assertions](#async-rejection-assertions)
- [Schema Validation Assertions](#schema-validation-assertions)

## Isolated Filesystem Fixture
```ts
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-test-'));
try {
  // write test files and run assertions
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
```

## Async Rejection Assertions
```ts
await assert.rejects(
  () => writeTool.execute({ filePath: 'src/forbidden.ts', content: 'x' }),
  /ACCESS DENIED/
);
```

## Schema Validation Assertions
- Assert both `safeParse(...).success === true` for valid inputs and `safeParse(...).success === false` with expected issue messages for invalid inputs.
