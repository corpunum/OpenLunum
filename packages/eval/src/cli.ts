#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { findWorkspaceRoot, readJson, sha256File, validateProfile, writeJson } from './io.js';
import { OpenAICompatibleModel } from './model.js';
import { runExperiment } from './runner.js';
import { runSmoke } from './smoke.js';
import { runParseExperimentCli } from './parse-experiment.js';
import { runRetentionCli } from './retention-cli.js';
import { runFalsePositiveReviewCliEntrypoint } from './false-positive-review-cli.js';
import { createCusum } from './drift-changepoint.js';
import { verifyPreferenceOptimization, type PreferenceInput } from './unummind-curriculum-dpo.js';
import { auditJudgeArena, type ArenaJudgment } from './judge-debias-arena.js';
import type { ExperimentManifest, ExperimentTask, ModelProfile, WorkArea } from './types.js';

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function createExperiment(): Promise<void> {
  const id = flag('id');
  const area = flag('area') as WorkArea | undefined;
  const task = flag('task') as ExperimentTask | undefined;
  if (!id || !area || !task) throw new Error('create requires --id, --area, and --task');
  const root = await findWorkspaceRoot();
  const directory = path.join(root, 'experiments', id);
  await mkdir(directory, { recursive: true });
  const datasetPath = 'datasets/dev/multilingual-core-v1.jsonl';
  let baselineCommit = 'UNCOMMITTED';
  try { baselineCommit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* non-git export */ }
  const manifest: ExperimentManifest = {
    schema: 'openlunum-experiment/0.1', id, area, task,
    hypothesis: 'Replace with one falsifiable hypothesis.', baselineCommit,
    dataset: { path: datasetPath, sha256: await sha256File(path.join(root, datasetPath)) },
    modelProfile: 'profiles/models/local-openai-compatible.example.json',
    limits: { maxItems: 16, maxAttemptsPerItem: 1, maxModelCalls: 16 },
    gates: { minimumFeatureRecall: 0.95, minimumExactRate: 0.75, requireProtectedLiteralCoverage: true },
    outputDirectory: `reports/experiments/${id}`
  };
  await writeJson(path.join(directory, 'experiment.json'), manifest);
  await writeFile(path.join(directory, 'CLAIM.md'), `# Claim\n\n- Worker: REPLACE\n- Area: ${area}\n- Branch: agent/REPLACE/${area}/${id}\n- Started: ${new Date().toISOString().slice(0, 10)}\n`, 'utf8');
  await writeFile(path.join(directory, 'notes.md'), '# Notes\n\n', 'utf8');
  console.log(path.relative(root, directory));
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === 'smoke') { console.log(JSON.stringify(await runSmoke(), null, 2)); return; }
  if (command === 'status') {
    const root = await findWorkspaceRoot();
    const git = (...args: string[]): string => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return 'unknown'; } };
    const dirty = git('status', '--porcelain');
    console.log([
      'OpenLunum status',
      `- branch: ${git('rev-parse', '--abbrev-ref', 'HEAD')} @ ${git('rev-parse', '--short', 'HEAD')}`,
      `- working tree: ${dirty === '' ? 'clean' : dirty === 'unknown' ? 'unknown' : 'dirty'}`,
      `- history: ${git('rev-parse', '--is-shallow-repository') === 'false' ? 'full' : 'shallow (pnpm test fetches full history)'}`,
      '- workflow: trunk-based on main; run `pnpm verify` before every push (docs/REPOSITORY_OPERATING_MODEL.md)',
      '- current work: STATUS.md "Next" and open GitHub issues',
    ].join('\n'));
    return;
  }
  if (command === 'doctor') {
    const profilePath = flag('profile');
    if (!profilePath) throw new Error('doctor requires --profile <path>');
    const profile = await readJson<ModelProfile>(profilePath); validateProfile(profile);
    console.log(JSON.stringify(await new OpenAICompatibleModel(profile).doctor(), null, 2)); return;
  }
  if (command === 'create') { await createExperiment(); return; }
  if (command === 'run') {
    const manifest = flag('manifest') ?? process.argv[3];
    if (!manifest) throw new Error('run requires --manifest <path> or a positional manifest path');
    const root = await findWorkspaceRoot();
    const resolved = path.isAbsolute(manifest) ? manifest : path.join(root, manifest);
    const resumeDirectory = flag('resume');
    console.log(await runExperiment(resolved, resumeDirectory ? { resumeDirectory } : {})); return;
  }
  if (command === 'report') {
    const arenaPath = flag('arena');
    const scoresPath = flag('scores');
    if (!arenaPath && !scoresPath) {
      throw new Error('Reports are generated automatically by experiment:run; pass --arena <json> for judge-debias audit and/or --scores <json> for CUSUM drift report');
    }
    const output: Record<string, unknown> = {};
    if (arenaPath) {
      const judgments = await readJson<ArenaJudgment[]>(arenaPath);
      output.judgeArena = auditJudgeArena(judgments);
    }
    if (scoresPath) {
      const series = await readJson<{ mu0: number; sigma?: number; values: number[] }>(scoresPath);
      const sigma = series.sigma && series.sigma > 0 ? series.sigma : 0.05;
      const cusum = createCusum({ model: 'gaussian', mu0: series.mu0, k: 0.5 * sigma, threshold: 4 * sigma });
      const steps = series.values.map((v) => cusum(v));
      output.drift = {
        total: steps.length,
        alarms: steps.filter((s) => s.alarm).length,
        latest: steps.at(-1) ?? null,
      };
    }
    console.log(JSON.stringify(output, null, 2));
    return;
  }
  if (command === 'unummind-dpo') {
    const inputPath = flag('input') ?? process.argv[3];
    if (!inputPath) throw new Error('unummind-dpo requires --input <json>');
    const input = await readJson<PreferenceInput>(inputPath);
    const minRewardAccuracy = Number(flag('min-accuracy') ?? '0.7');
    const maxKl = Number(flag('max-kl') ?? '0.25');
    const maxDisplacement = Number(flag('max-displacement') ?? '0.5');
    const report = verifyPreferenceOptimization(input, { minRewardAccuracy, maxKl, maxDisplacement });
    console.log(JSON.stringify(report, null, 2));
    if (!report.pass) process.exitCode = 1;
    return;
  }
  if (command === 'parse-experiment') { await runParseExperimentCli(); return; }
  if (command === 'retention') {
    const manifest = flag('manifest') ?? process.argv[3];
    if (!manifest) throw new Error('retention requires --manifest <path> or a positional manifest path');
    const profile = flag('profile');
    const mockFixture = flag('mock-fixture');
    if (profile && mockFixture) {
      throw new Error('retention accepts either --profile <file> or test-only --mock-fixture <file>, not both');
    }
    const outputRoot = flag('output-root');
    const root = await findWorkspaceRoot();
    const resolvedManifest = path.isAbsolute(manifest) ? manifest : path.join(root, manifest);
    const options: NonNullable<Parameters<typeof runRetentionCli>[1]> = { root };
    if (profile) options.modelProfilePath = profile;
    if (mockFixture) options.mockFixturePath = mockFixture;
    if (outputRoot) options.outputRoot = outputRoot;
    const result = await runRetentionCli(resolvedManifest, options);
    console.log(JSON.stringify({ outputDirectory: result.outputDirectory, summary: result.summary }, null, 2));
    return;
  }
  if (command === 'false-positive-review') {
    const root = await findWorkspaceRoot();
    const { outputDirectory, summary } = await runFalsePositiveReviewCliEntrypoint(process.argv.slice(3), root);
    console.log(JSON.stringify({ outputDirectory, summary }, null, 2));
    return;
  }
  throw new Error('Commands: smoke | status | doctor --profile <file> | create --id <id> --area <area> --task <task> | run --manifest <file> | report [--arena <json>] [--scores <json>] | unummind-dpo --input <json> | parse-experiment <manifest> | retention --manifest <file> --profile <file> [--output-root <dir>] [--mock-fixture <file>] | false-positive-review --manifest <file> --profile <file> [--output-root <dir>] [--mock-fixture <file>]');
}

main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
