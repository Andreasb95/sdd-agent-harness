import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadSddConfig } from '../src/config/sddConfig';
import { resolveEffectiveTier } from '../src/config/agentPolicies';
import { createSwarmPlanSchema, type WorkPackage } from '../src/config/schemas/swarmPlan';
import { parseTestFailurePaths, parseTscDiagnostics } from '../src/core/gates/typescriptGate';
import { parseFilePathsFromOutput } from '../src/core/gates/outputParser';
import { routeCompilerErrorsToPackages } from '../src/core/gates/errorRouter';
import { runDependencyAwareSwarm } from '../src/core/swarmScheduler';
import { runFullSDDPipeline } from '../src/core/sddOrchestrator';
import { extractJsonString } from '../src/utils/jsonExtractor';
import {
  clearCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
} from '../src/core/checkpoint';
import {
  assertNotAborted,
  invokeAdapterCompletion,
  isTransientApiError,
  PipelineAbortedError,
  PipelineTelemetry,
} from '../src/core/telemetry';
import { PRESETS } from '../src/config/presets';
import type { IdeHostAdapter } from '../src/core/hostAdapter';
import { createScopedTools, resolveSafePath, type SearchMatch } from '../src/tools/scopedFileTools';
import {
  discoverSkills,
  loadSkillContent,
  loadSkillResource,
  parseSkillFrontmatter,
} from '../src/core/skillLoader';

describe('loadSddConfig', () => {
  it('falls back to typescript-node preset when sdd.config.json is missing', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-config-missing-'));
    try {
      const cfg = await loadSddConfig(tmpDir);
      assert.equal(cfg.preset, 'typescript-node');
      assert.deepEqual(cfg.allowedPathPrefixes, ['src/', 'tests/']);
      assert.equal(cfg.verificationGate.type, 'typescript');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('merges custom overrides on top of the selected preset', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-config-custom-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'sdd.config.json'),
        JSON.stringify({
          preset: 'custom',
          projectName: 'python-api',
          allowedPathPrefixes: ['app/', 'tests/'],
          specialties: ['api', 'tests'],
          models: { fast: 'gpt-4.1-mini' },
          verificationGate: { type: 'command', command: 'pytest', args: ['-q'] },
        }),
        'utf-8'
      );

      const cfg = await loadSddConfig(tmpDir);
      assert.equal(cfg.preset, 'custom');
      assert.equal(cfg.projectName, 'python-api');
      assert.deepEqual(cfg.allowedPathPrefixes, ['app/', 'tests/']);
      assert.equal(cfg.models.fast, 'gpt-4.1-mini');
      assert.equal(cfg.models.reasoning, 'claude-opus-4.6');
      assert.equal(cfg.verificationGate.type, 'command');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('createSwarmPlanSchema', () => {
  const schema = createSwarmPlanSchema({
    specialties: ['core', 'tests'],
    allowedPathPrefixes: ['src/', 'tests/'],
    maxPackages: 4,
  });

  it('accepts a valid conflict-free SwarmPlan', () => {
    const res = schema.safeParse({
      architectureSummary: 'Core module with unit tests.',
      packages: [
        {
          id: 'wp-core',
          specialty: 'core',
          title: 'Implement core module',
          instructions: 'Implement the core parser module cleanly.',
          allowedFiles: ['src/parser.ts'],
          dependsOn: [],
        },
        {
          id: 'wp-tests',
          specialty: 'tests',
          title: 'Write parser unit tests',
          instructions: 'Write thorough unit tests for the parser.',
          allowedFiles: ['tests/parser.test.ts'],
          dependsOn: ['wp-core'],
        },
      ],
    });
    assert.equal(res.success, true);
  });

  it('rejects disallowed path prefixes and path traversal', () => {
    const res = schema.safeParse({
      architectureSummary: 'Invalid paths.',
      packages: [
        {
          id: 'wp-bad',
          specialty: 'core',
          title: 'Bad path package',
          instructions: 'Attempt to write outside allowed directories.',
          allowedFiles: ['../outside.ts', 'etc/passwd'],
          dependsOn: [],
        },
      ],
    });
    assert.equal(res.success, false);
  });

  it('rejects file ownership conflicts and circular dependencies', () => {
    const conflict = schema.safeParse({
      architectureSummary: 'Conflict.',
      packages: [
        {
          id: 'wp-a',
          specialty: 'core',
          title: 'Package A title',
          instructions: 'Implement feature A in shared file.',
          allowedFiles: ['src/shared.ts'],
          dependsOn: ['wp-b'],
        },
        {
          id: 'wp-b',
          specialty: 'tests',
          title: 'Package B title',
          instructions: 'Implement feature B in shared file.',
          allowedFiles: ['src/shared.ts'],
          dependsOn: ['wp-a'],
        },
      ],
    });
    assert.equal(conflict.success, false);
    if (!conflict.success) {
      const messages = conflict.error.issues.map((i) => i.message).join(' | ');
      assert.match(messages, /File conflict/);
      assert.match(messages, /Circular dependency/);
    }
  });
});

describe('parseTscDiagnostics', () => {
  it('parses tsc error lines into normalized VerificationFailure objects', () => {
    const output = [
      'src\\core\\demo.ts(14,5): error TS2322: Type \'string\' is not assignable to type \'number\'.',
      'tests/demo.test.ts(3,1): error TS2304: Cannot find name \'missing\'.',
    ].join('\n');

    const failures = parseTscDiagnostics(output, process.cwd());
    assert.equal(failures.length, 2);
    assert.deepEqual(failures[0], {
      filePath: 'src/core/demo.ts',
      lineNumber: 14,
      problem: "TS2322: Type 'string' is not assignable to type 'number'.",
      source: 'tsc',
    });
    assert.equal(failures[1].filePath, 'tests/demo.test.ts');
    assert.equal(failures[1].lineNumber, 3);
  });
});

describe('routeCompilerErrorsToPackages', () => {
  const packages: WorkPackage[] = [
    {
      id: 'wp-core',
      specialty: 'core',
      title: 'Core implementation',
      instructions: 'Implement core module.',
      allowedFiles: ['src/core.ts'],
      dependsOn: [],
    },
    {
      id: 'wp-tests',
      specialty: 'tests',
      title: 'Core unit tests',
      instructions: 'Add tests for core module.',
      allowedFiles: ['tests/core.test.ts'],
      dependsOn: ['wp-core'],
    },
    {
      id: 'wp-docs',
      specialty: 'core',
      title: 'Independent docs helper',
      instructions: 'Implement helper module.',
      allowedFiles: ['src/helper.ts'],
      dependsOn: [],
    },
  ];

  it('routes owned failures, propagates to dependents, and collects unowned failures', () => {
    const routed = routeCompilerErrorsToPackages(packages, [
      { filePath: 'src\\core.ts', lineNumber: 10, problem: 'TS2322: Type error', source: 'tsc' },
      { filePath: 'src/other.ts', lineNumber: 1, problem: 'TS1005: Unowned error', source: 'tsc' },
      { problem: 'Global test runner failure', source: 'test' },
    ]);

    assert.equal(routed.brokenPackages.size, 1);
    assert.ok(routed.brokenPackages.has('wp-core'));
    assert.deepEqual(
      routed.packagesToRerun.map((p) => p.id),
      ['wp-core', 'wp-tests']
    );
    assert.equal(routed.unownedFailures.length, 2);
  });
});

describe('resolveSafePath and scoped tools', () => {
  it('blocks path traversal and absolute paths', () => {
    const root = path.resolve(os.tmpdir(), 'sdd-safe-root');
    assert.throws(() => resolveSafePath(root, '../secret.txt'), /Path traversal denied/);
    assert.throws(() => resolveSafePath(root, path.resolve(os.tmpdir(), 'abs.txt')), /Path traversal denied/);
    const safe = resolveSafePath(root, 'src/index.ts');
    assert.equal(safe, path.join(root, 'src', 'index.ts'));
  });

  it('enforces allowedWriteFiles and supports list_project_files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-tools-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf-8');

      const tools = createScopedTools(tmpDir, ['src/b.ts']);
      const listTool = tools.find((t) => t.name === 'list_project_files')!;
      const writeTool = tools.find((t) => t.name === 'write_project_file')!;

      const files = (await listTool.execute({})) as string[];
      assert.deepEqual(files, ['src/a.ts']);

      await assert.rejects(
        () => writeTool.execute({ filePath: 'src/a.ts', content: 'bad' }),
        /ACCESS DENIED/
      );

      const writeRes = await writeTool.execute({ filePath: 'src/b.ts', content: 'export const b = 2;\n' });
      assert.deepEqual(writeRes, { status: 'written', filePath: 'src/b.ts' });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Agent Skills Open Standard (skillLoader)', () => {
  it('parses all standard frontmatter fields including nested metadata', () => {
    const md = [
      '---',
      'name: my-skill-1',
      'description: "Validates inputs. Use when handling forms."',
      'license: MIT',
      'compatibility: Node.js >=20',
      'metadata:',
      '  author: team-core',
      '  version: "1.2"',
      'allowed-tools: load_skill read_project_file',
      '---',
      '# Body',
    ].join('\r\n');

    const { frontmatter, body } = parseSkillFrontmatter(md, 'my-skill-1');
    assert.equal(frontmatter.name, 'my-skill-1');
    assert.equal(frontmatter.description, 'Validates inputs. Use when handling forms.');
    assert.equal(frontmatter.license, 'MIT');
    assert.equal(frontmatter.compatibility, 'Node.js >=20');
    assert.deepEqual(frontmatter.metadata, { author: 'team-core', version: '1.2' });
    assert.equal(frontmatter['allowed-tools'], 'load_skill read_project_file');
    assert.match(body, /# Body/);
  });

  it('rejects invalid skill names, directory mismatches, and missing descriptions', () => {
    assert.throws(
      () => parseSkillFrontmatter('---\nname: Bad_Name\ndescription: ok\n---\n'),
      /lowercase alphanumeric/
    );
    assert.throws(
      () => parseSkillFrontmatter('---\nname: --bad\ndescription: ok\n---\n'),
      /lowercase alphanumeric/
    );
    assert.throws(
      () => parseSkillFrontmatter('---\nname: alpha\ndescription: ok\n---\n', 'beta'),
      /must match directory name/
    );
    assert.throws(
      () => parseSkillFrontmatter('---\nname: alpha\n---\n'),
      /description/
    );
  });

  it('discovers workspace skills and supports progressive resource loading', async () => {
    const skills = await discoverSkills(process.cwd());
    assert.equal(skills.length, 2);

    const tsSkill = skills.find((s) => s.name === 'typescript-clean-code');
    assert.ok(tsSkill);
    assert.equal(tsSkill.license, 'MIT');
    assert.deepEqual(tsSkill.resources.references, ['references/typescript-checklist.md']);

    const loaded = await loadSkillContent(process.cwd(), 'typescript-clean-code');
    assert.match(loaded, /## Bundled Resources/);
    assert.match(loaded, /references\/typescript-checklist\.md/);

    const refContent = await loadSkillResource(
      process.cwd(),
      'typescript-clean-code',
      'references/typescript-checklist.md'
    );
    assert.match(refContent, /TypeScript & Node\.js Clean Code Checklist/);

    await assert.rejects(
      () => loadSkillResource(process.cwd(), 'typescript-clean-code', '../node-testing-best-practices/SKILL.md'),
      /Path traversal denied/
    );
  });
});

describe('VS Code extension manifest', () => {
  it('uses modern Language Model Tool and Custom Agent instead of deprecated Chat Participants', async () => {
    const pkgRaw = await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf-8');
    const pkg = JSON.parse(pkgRaw) as {
      activationEvents?: string[];
      contributes?: {
        chatParticipants?: unknown;
        commands?: Array<{ command: string }>;
        languageModelTools?: Array<{ name: string; toolReferenceName?: string }>;
      };
    };

    assert.equal(pkg.contributes?.chatParticipants, undefined);
    assert.ok(pkg.contributes?.languageModelTools?.some((t) => t.name === 'sdd-agent-harness_runPipeline'));
    assert.ok(pkg.contributes?.commands?.some((c) => c.command === 'sdd-agent-harness.runPipeline'));
    assert.ok(!pkg.activationEvents?.some((e) => e.startsWith('onChatParticipant:')));

    const agentMd = await fs.readFile(path.join(process.cwd(), '.github', 'agents', 'sdd.agent.md'), 'utf-8');
    assert.match(agentMd, /sddPipeline/);
  });
});

describe('token-saving scoped file tools', () => {
  it('supports edit_project_file with uniqueness check, replaceAll, and access control', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-edit-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      const filePath = path.join(tmpDir, 'src', 'app.ts');
      await fs.writeFile(filePath, 'export const a = 1;\nexport const b = 1;\n', 'utf-8');

      const tools = createScopedTools(tmpDir, ['src/app.ts']);
      const editTool = tools.find((t) => t.name === 'edit_project_file')!;

      await assert.rejects(
        () => editTool.execute({ filePath: 'src/other.ts', target: 'a', replacement: 'z' }),
        /ACCESS DENIED/
      );

      await assert.rejects(
        () => editTool.execute({ filePath: 'src/app.ts', target: 'missing', replacement: 'z' }),
        /not found/
      );

      await assert.rejects(
        () => editTool.execute({ filePath: 'src/app.ts', target: '= 1', replacement: '= 2' }),
        /matched 2 times/
      );

      const single = await editTool.execute({
        filePath: 'src/app.ts',
        target: 'export const a = 1;',
        replacement: 'export const a = 10;',
      });
      assert.deepEqual(single, { status: 'edited', filePath: 'src/app.ts', replacements: 1 });

      const all = await editTool.execute({
        filePath: 'src/app.ts',
        target: 'export const',
        replacement: 'export const /*ok*/',
        replaceAll: true,
      });
      assert.deepEqual(all, { status: 'edited', filePath: 'src/app.ts', replacements: 2 });

      const updated = await fs.readFile(filePath, 'utf-8');
      assert.match(updated, /export const \/\*ok\*\/ a = 10;/);
      assert.match(updated, /export const \/\*ok\*\/ b = 1;/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports search_project_files while skipping ignored directories', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-search-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'src', 'svc.ts'), 'line1\nexport function myToken() {}\n', 'utf-8');
      await fs.writeFile(path.join(tmpDir, 'dist', 'svc.js'), 'function myToken() {}\n', 'utf-8');

      const tools = createScopedTools(tmpDir, []);
      const searchTool = tools.find((t) => t.name === 'search_project_files')!;

      const plain = (await searchTool.execute({ query: 'myToken' })) as SearchMatch[];
      assert.equal(plain.length, 1);
      assert.equal(plain[0].filePath, 'src/svc.ts');
      assert.equal(plain[0].lineNumber, 2);

      const regex = (await searchTool.execute({ query: 'function\\s+my\\w+', isRegex: true })) as SearchMatch[];
      assert.equal(regex.length, 1);
      assert.equal(regex[0].filePath, 'src/svc.ts');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports line ranges and maxReadChars truncation in read_project_file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-read-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      const lines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}: ${'x'.repeat(20)}`);
      await fs.writeFile(path.join(tmpDir, 'src', 'big.ts'), lines.join('\n'), 'utf-8');

      const tools = createScopedTools(tmpDir, [], '.agent/skills', { maxReadChars: 60, maxListFiles: 2 });
      const readTool = tools.find((t) => t.name === 'read_project_file')!;

      const slice = (await readTool.execute({ filePath: 'src/big.ts', startLine: 2, endLine: 3 })) as string;
      assert.equal(slice, `${lines[1]}\n${lines[2]}`);

      const truncated = (await readTool.execute({ filePath: 'src/big.ts' })) as string;
      assert.match(truncated, /truncated at 60 chars/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('test failure parsing and smart error routing', () => {
  it('extracts workspace-relative paths from test stack traces', () => {
    const tmpRoot = path.resolve(os.tmpdir(), 'sdd-stack-root');
    const output = [
      'AssertionError: expected 1 to equal 2',
      `    at TestContext.<anonymous> (${path.join(tmpRoot, 'tests', 'math.test.ts')}:12:5)`,
      '    at async Test.run (node:internal/test_runner/test:100:1)',
      `    at file:///${path.join(tmpRoot, 'src', 'math.ts').replace(/\\/g, '/')}:4:3`,
    ].join('\n');

    const failures = parseTestFailurePaths(output, tmpRoot);
    assert.equal(failures.length, 2);
    assert.equal(failures[0].filePath, 'tests/math.test.ts');
    assert.equal(failures[0].lineNumber, 12);
    assert.equal(failures[1].filePath, 'src/math.ts');
  });

  it('supports includeDependents=false and fallbackTestPackages=true', () => {
    const packages: WorkPackage[] = [
      {
        id: 'wp-core',
        specialty: 'core',
        title: 'Core implementation',
        instructions: 'Implement core module.',
        allowedFiles: ['src/core.ts'],
        dependsOn: [],
      },
      {
        id: 'wp-tests',
        specialty: 'tests',
        title: 'Core unit tests',
        instructions: 'Add unit tests.',
        allowedFiles: ['tests/core.test.ts'],
        dependsOn: ['wp-core'],
      },
    ];

    const onlyBroken = routeCompilerErrorsToPackages(
      packages,
      [{ filePath: 'src/core.ts', lineNumber: 5, problem: 'TS2322: bad type', source: 'tsc' }],
      { includeDependents: false }
    );
    assert.deepEqual(onlyBroken.packagesToRerun.map((p) => p.id), ['wp-core']);

    const fallback = routeCompilerErrorsToPackages(
      packages,
      [{ problem: 'Test command exited with 1', source: 'test' }],
      { includeDependents: false, fallbackTestPackages: true }
    );
    assert.deepEqual(fallback.packagesToRerun.map((p) => p.id), ['wp-tests']);
    assert.equal(fallback.unownedFailures.length, 0);
  });
});

describe('swarmScheduler repair continuity and cancellation', () => {
  it('avoids deadlock on repair subsets using initialCompletedSummaries and truncates summaries', async () => {
    const capturedMessages: string[] = [];
    const adapter: IdeHostAdapter = {
      workspaceRoot: process.cwd(),
      streamText: () => {},
      reportProgress: () => {},
      requestApproval: async () => true,
      generateCompletion: async (messages) => {
        capturedMessages.push(messages.map((m) => m.content).join('\n'));
        return 'A'.repeat(500);
      },
    };

    const telemetry = new PipelineTelemetry();
    const initial = new Map<string, string>([['wp-core', 'Upstream core done']]);
    const repairPkg: WorkPackage = {
      id: 'wp-tests',
      specialty: 'tests',
      title: 'Fix tests package',
      instructions: 'Update assertions.',
      allowedFiles: ['tests/harness.test.ts'],
      dependsOn: ['wp-core'],
    };

    const summaries = await runDependencyAwareSwarm(
      [repairPkg],
      'Spec summary',
      'Developer role',
      adapter,
      {
        maxConcurrency: 2,
        developerPolicy: PRESETS['typescript-node'].rolePolicies.developer,
        skillsDir: '.agent/skills',
        initialCompletedSummaries: initial,
        developerSkillContext: 'SHARED_SKILL_BLOCK',
        limits: {
          maxToolIterations: 5,
          maxReadChars: 4000,
          maxListFiles: 50,
          maxSummaryChars: 200,
        },
        telemetry,
        phaseLabel: 'Repair#1',
      }
    );

    assert.equal(capturedMessages.length, 1);
    assert.match(capturedMessages[0], /SHARED_SKILL_BLOCK/);
    assert.match(capturedMessages[0], /Upstream core done/);
    assert.ok((summaries.get('wp-tests') ?? '').length <= 230);
    assert.equal(telemetry.getMetrics()[0].phase, 'Repair#1:wp-tests');
  });

  it('aborts promptly when adapter.isCancelled returns true', async () => {
    const adapter: IdeHostAdapter = {
      workspaceRoot: process.cwd(),
      isCancelled: () => true,
      streamText: () => {},
      reportProgress: () => {},
      requestApproval: async () => true,
      generateCompletion: async () => 'should not run',
    };

    await assert.rejects(
      () =>
        runDependencyAwareSwarm(
          [
            {
              id: 'wp-only',
              specialty: 'core',
              title: 'Single package task',
              instructions: 'Do work.',
              allowedFiles: ['src/only.ts'],
              dependsOn: [],
            },
          ],
          'Spec',
          'Role',
          adapter,
          {
            maxConcurrency: 1,
            developerPolicy: PRESETS['typescript-node'].rolePolicies.developer,
            skillsDir: '.agent/skills',
          }
        ),
      PipelineAbortedError
    );
  });
});

describe('PipelineTelemetry and limits config', () => {
  it('merges partial limits overrides in loadSddConfig', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-limits-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'sdd.config.json'),
        JSON.stringify({ limits: { maxToolIterations: 8, maxTotalEstimatedTokens: 5000 } }),
        'utf-8'
      );
      const cfg = await loadSddConfig(tmpDir);
      assert.equal(cfg.limits.maxToolIterations, 8);
      assert.equal(cfg.limits.maxTotalEstimatedTokens, 5000);
      assert.equal(cfg.limits.maxReadChars, 24_000);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('records metrics, enforces token budget, and formats markdown summary', () => {
    const telemetry = new PipelineTelemetry();
    telemetry.record({
      phase: 'Architect#1',
      tier: 'reasoning',
      inputTokens: 400,
      outputTokens: 150,
      toolCalls: 2,
      durationMs: 1200,
      estimated: true,
    });
    assert.equal(telemetry.totalTokens(), 550);
    assert.doesNotThrow(() => telemetry.assertWithinBudget(1000));
    assert.throws(() => telemetry.assertWithinBudget(500), /Token budget exceeded/);

    const md = telemetry.formatSummaryMarkdown();
    assert.match(md, /Pipeline Telemetry/);
    assert.match(md, /Architect#1/);
    assert.match(md, /~400/);
  });
});

describe('Harness Best Practices (tier routing, retries, cancellation)', () => {
  it('resolveEffectiveTier routes cheap models for low complexity and escalates on high or retry', () => {
    assert.equal(resolveEffectiveTier('architect'), 'reasoning');
    assert.equal(resolveEffectiveTier('developer', { complexity: 'low' }), 'fast');
    assert.equal(resolveEffectiveTier('developer', { complexity: 'medium' }), 'standard');
    assert.equal(resolveEffectiveTier('developer', { complexity: 'high' }), 'reasoning');
    assert.equal(resolveEffectiveTier('developer', { complexity: 'low', hasRetryFeedback: true }), 'standard');
    assert.equal(resolveEffectiveTier('developer', { complexity: 'medium', attempt: 2 }), 'reasoning');
    assert.equal(resolveEffectiveTier('reviewer', { complexity: 'low' }), 'standard');
    assert.equal(resolveEffectiveTier('reviewer', { complexity: 'medium' }), 'standard');
    assert.equal(resolveEffectiveTier('reviewer', { complexity: 'high' }), 'reasoning');
    assert.equal(resolveEffectiveTier('architect', undefined, 'standard'), 'standard');
    assert.equal(resolveEffectiveTier('reviewer', { complexity: 'high' }, 'standard'), 'standard');
    assert.equal(resolveEffectiveTier('developer', { complexity: 'medium' }, 'fast'), 'fast');
    assert.equal(resolveEffectiveTier('developer', { complexity: 'medium', attempt: 2 }, 'fast'), 'standard');
  });

  it('assertNotAborted throws PipelineAbortedError when AbortSignal is aborted', () => {
    const ac = new AbortController();
    const adapter = {
      workspaceRoot: process.cwd(),
      signal: ac.signal,
      streamText: () => {},
      reportProgress: () => {},
      requestApproval: async () => true,
      generateCompletion: async () => '',
    };
    assertNotAborted(adapter);
    ac.abort();
    assert.throws(() => assertNotAborted(adapter), PipelineAbortedError);
  });
});

describe('Round 2 improvements (batch edit, balanced JSON, generic gate parser, retry, checkpoint, E2E)', () => {
  it('supports atomic batch edits in edit_project_file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-batch-edit-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      const targetFile = path.join(tmpDir, 'src', 'multi.ts');
      const initial = 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n';
      await fs.writeFile(targetFile, initial, 'utf-8');

      const tools = createScopedTools(tmpDir, ['src/multi.ts']);
      const editTool = tools.find((t) => t.name === 'edit_project_file')!;

      // Failing second edit must not partially mutate the file.
      await assert.rejects(
        () =>
          editTool.execute({
            filePath: 'src/multi.ts',
            edits: [
              { target: 'export const a = 1;', replacement: 'export const a = 100;' },
              { target: 'nonexistent', replacement: 'boom' },
            ],
          }),
        /edit 2\/2/
      );
      assert.equal(await fs.readFile(targetFile, 'utf-8'), initial);

      const res = await editTool.execute({
        filePath: 'src/multi.ts',
        edits: [
          { target: 'export const a = 1;', replacement: 'export const a = 10;' },
          { target: 'export const c = 3;', replacement: 'export const c = 30;' },
        ],
      });
      assert.deepEqual(res, { status: 'edited', filePath: 'src/multi.ts', replacements: 2 });

      const updated = await fs.readFile(targetFile, 'utf-8');
      assert.equal(updated, 'export const a = 10;\nexport const b = 2;\nexport const c = 30;\n');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts valid JSON object even when surrounded by prose containing braces', () => {
    const raw = 'Note: use {foo} placeholder before output.\n{"architectureSummary":"ok","packages":[]}\nDone {bye}.';
    const extracted = extractJsonString(raw);
    assert.deepEqual(JSON.parse(extracted), { architectureSummary: 'ok', packages: [] });
  });

  it('parseFilePathsFromOutput handles Python tracebacks, Go, and TS paths', () => {
    const tmpRoot = path.resolve(os.tmpdir(), 'sdd-generic-root');
    const output = [
      '  File "app/main.py", line 42, in handle_request',
      'pkg/server.go:18:9: undefined: foo',
      `    at fn (${path.join(tmpRoot, 'src', 'index.ts')}:7:3)`,
    ].join('\n');

    const parsed = parseFilePathsFromOutput(output, tmpRoot, 'command');
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].filePath, 'app/main.py');
    assert.equal(parsed[0].lineNumber, 42);
    assert.equal(parsed[1].filePath, 'pkg/server.go');
    assert.equal(parsed[1].lineNumber, 18);
    assert.equal(parsed[2].filePath, 'src/index.ts');
    assert.equal(parsed[2].lineNumber, 7);
  });

  it('retries transient 429 errors with backoff and never retries PipelineAbortedError', async () => {
    let calls = 0;
    const adapter: IdeHostAdapter = {
      workspaceRoot: process.cwd(),
      streamText: () => {},
      reportProgress: () => {},
      requestApproval: async () => true,
      generateCompletion: async () => {
        calls++;
        if (calls < 2) throw new Error('HTTP 429 Too Many Requests');
        return 'ok';
      },
    };

    assert.equal(isTransientApiError(new Error('HTTP 429 Too Many Requests')), true);
    assert.equal(isTransientApiError(new PipelineAbortedError()), false);

    const out = await invokeAdapterCompletion(adapter, 'Test', [], [], 'fast', {
      maxTransientRetries: 2,
      retryBaseDelayMs: 1,
    });
    assert.equal(out, 'ok');
    assert.equal(calls, 2);

    let abortCalls = 0;
    const abortAdapter: IdeHostAdapter = {
      ...adapter,
      generateCompletion: async () => {
        abortCalls++;
        throw new PipelineAbortedError();
      },
    };
    await assert.rejects(
      () =>
        invokeAdapterCompletion(abortAdapter, 'Abort', [], [], 'fast', {
          maxTransientRetries: 3,
          retryBaseDelayMs: 1,
        }),
      PipelineAbortedError
    );
    assert.equal(abortCalls, 1);
  });

  it('saves, loads, and clears pipeline checkpoints', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-checkpoint-'));
    try {
      assert.equal(await loadCheckpoint(tmpDir), null);
      await saveCheckpoint(tmpDir, {
        prompt: 'build feature',
        plan: { architectureSummary: 'summary', packages: [] },
        completedSummaries: { 'wp-core': 'done' },
      });
      const loaded = await loadCheckpoint(tmpDir);
      assert.ok(loaded);
      assert.equal(loaded.prompt, 'build feature');
      assert.equal(loaded.completedSummaries['wp-core'], 'done');
      await clearCheckpoint(tmpDir);
      assert.equal(await loadCheckpoint(tmpDir), null);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs full SDD pipeline E2E: syntax retry, revise gate, approve, swarm, command-gate repair, review, and telemetry', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-e2e-'));
    try {
      await fs.mkdir(path.join(tmpDir, '.agent', 'roles'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, '.agent', 'roles', 'architect.md'), 'Architect role', 'utf-8');
      await fs.writeFile(path.join(tmpDir, '.agent', 'roles', 'developer.md'), 'Developer role', 'utf-8');
      await fs.writeFile(path.join(tmpDir, '.agent', 'roles', 'reviewer.md'), 'Reviewer role', 'utf-8');
      await fs.writeFile(path.join(tmpDir, 'src', 'existing.ts'), 'export const ok = true;\n', 'utf-8');

      // Command gate fails on first run referencing src/math.ts, succeeds after repair edit.
      const checkScript = path.join(tmpDir, 'check.cjs');
      await fs.writeFile(
        checkScript,
        `const fs = require('node:fs');
const content = fs.readFileSync('src/math.ts', 'utf8');
if (!content.includes('return a + b;')) {
  console.error('Assertion failed at src/math.ts:1:1');
  process.exit(1);
}
`,
        'utf-8'
      );

      await fs.writeFile(
        path.join(tmpDir, 'sdd.config.json'),
        JSON.stringify({
          preset: 'custom',
          projectName: 'e2e-demo',
          allowedPathPrefixes: ['src/'],
          specialties: ['core'],
          maxJsonAttempts: 3,
          maxRepairAttempts: 3,
          verificationGate: {
            type: 'command',
            command: process.execPath,
            args: ['check.cjs'],
            timeoutMs: 10_000,
          },
        }),
        'utf-8'
      );

      const streamed: string[] = [];
      const tiersSeen: string[] = [];
      let archCalls = 0;
      let gateDecisions = 0;
      let devCalls = 0;
      let reviewerSawSpec = false;

      const planJson = JSON.stringify({
        architectureSummary: 'Simple math helper',
        complexity: 'low',
        packages: [
          {
            id: 'wp-math',
            specialty: 'core',
            title: 'Implement add helper',
            instructions: 'Create src/math.ts exporting add(a, b).',
            allowedFiles: ['src/math.ts'],
            dependsOn: [],
          },
        ],
      });

      const adapter: IdeHostAdapter = {
        workspaceRoot: tmpDir,
        streamText: (md) => streamed.push(md),
        reportProgress: () => {},
        requestApproval: async () => true,
        requestReviewGate: async () => {
          gateDecisions++;
          if (gateDecisions === 1) {
            return { action: 'revise', feedback: 'Keep it minimal.' };
          }
          return { action: 'approve' };
        },
        generateCompletion: async (messages, tools, tier) => {
          tiersSeen.push(tier);
          const sys = messages.find((m) => m.role === 'system')?.content ?? '';
          const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');

          if (sys.includes('Architect role')) {
            archCalls++;
            if (archCalls === 1) {
              assert.match(user, /src\/existing\.ts/);
              return '{invalid json';
            }
            return planJson;
          }

          if (sys.includes('Developer role')) {
            devCalls++;
            if (devCalls === 1) {
              const writeTool = tools.find((t) => t.name === 'write_project_file')!;
              await writeTool.execute({
                filePath: 'src/math.ts',
                content: 'export function add(a: number, b: number) { return a - b; }\n',
              });
              return 'Created src/math.ts with add(a, b).';
            }
            const editTool = tools.find((t) => t.name === 'edit_project_file')!;
            await editTool.execute({
              filePath: 'src/math.ts',
              target: 'return a - b;',
              replacement: 'return a + b;',
            });
            return 'Fixed add(a, b) in src/math.ts.';
          }

          if (sys.includes('Reviewer role')) {
            reviewerSawSpec = user.includes('Create add helper') && user.includes('return a + b;');
            return 'LGTM — code matches spec.';
          }

          return '';
        },
      };

      await runFullSDDPipeline('Create add helper', adapter);

      assert.equal(archCalls, 3); // syntax error -> fast retry -> revise after feedback
      assert.equal(tiersSeen[1], 'fast'); // JSON syntax retry routed to fast tier
      assert.equal(gateDecisions, 2);
      assert.equal(devCalls, 2); // initial write + command-gate repair
      assert.equal(reviewerSawSpec, true);

      const finalOutput = streamed.join('');
      assert.match(finalOutput, /Command Gate.*passed!/);
      assert.match(finalOutput, /LGTM/);
      assert.match(finalOutput, /Pipeline Telemetry/);
      assert.equal(await loadCheckpoint(tmpDir), null);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Token & reliability improvements', () => {
  it('supports ignoreCase and safe regex errors in search_project_files, and reports total lines on read truncation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-tools-opt-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'src', 'sample.ts'),
        'export const AlphaToken = 1;\n' + 'const line = 2;\n'.repeat(120),
        'utf-8'
      );

      const tools = createScopedTools(tmpDir, ['src/sample.ts'], '.agent/skills', {
        maxReadChars: 120,
      });
      const searchTool = tools.find((t) => t.name === 'search_project_files')!;
      const readTool = tools.find((t) => t.name === 'read_project_file')!;

      const ciMatches = (await searchTool.execute({
        query: 'alphatoken',
        ignoreCase: true,
      })) as Array<{ filePath: string; lineNumber: number }>;
      assert.equal(ciMatches.length, 1);
      assert.equal(ciMatches[0].filePath, 'src/sample.ts');

      await assert.rejects(
        () => searchTool.execute({ query: '[unclosed', isRegex: true }),
        /Invalid regex/
      );

      const truncated = (await readTool.execute({ filePath: 'src/sample.ts' })) as string;
      assert.match(truncated, /file has 122 lines/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('invokes onPackageComplete after each finished WorkPackage in swarmScheduler', async () => {
    const completed: string[] = [];
    const adapter = {
      workspaceRoot: process.cwd(),
      streamText: () => {},
      reportProgress: () => {},
      requestApproval: async () => true,
      generateCompletion: async () => 'done',
    };

    await runDependencyAwareSwarm(
      [
        {
          id: 'wp-1',
          specialty: 'core',
          title: 'First package',
          instructions: 'Implement first package',
          allowedFiles: ['src/a.ts'],
          dependsOn: [],
        },
        {
          id: 'wp-2',
          specialty: 'tests',
          title: 'Second package',
          instructions: 'Implement second package',
          allowedFiles: ['tests/a.test.ts'],
          dependsOn: ['wp-1'],
        },
      ],
      'Summary',
      'Developer role',
      adapter,
      {
        maxConcurrency: 2,
        developerPolicy: PRESETS['typescript-node'].rolePolicies.developer,
        skillsDir: '.agent/skills',
        onPackageComplete: (id) => {
          completed.push(id);
        },
      }
    );

    assert.deepEqual(completed, ['wp-1', 'wp-2']);
  });
});
