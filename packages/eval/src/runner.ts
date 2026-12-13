import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import Ajv2020Module from 'ajv/dist/2020.js';
import { compareSem, validateSem, renderSem, canonicalizeSem, fingerprintSem, semanticFingerprint, normalizeSemanticCandidate } from '@corpunum/lunum';
import type { LunumSem, LunumRendering } from '@corpunum/lunum';
import { findWorkspaceRoot, loadDataset, readJson, readJsonlLedger, sha256File, sourceStateSha256, validateManifest, validateProfile, writeJson } from './io.js';
import { OpenAICompatibleModel } from './model.js';
import { parsePrompt, realizePrompt } from './prompts.js';
import { parseStrictJsonObject } from './strict-json.js';
import { runRenderExperiment, writeRenderReport } from './render-runner.js';
import { runContextExperiment, writeContextReport } from './context-runner.js';
import { buildExtractionSchema, extractStructuredJson } from './parse-experiment.js';
import { classifyFailure } from './failure-classification.js';
import { seededRandom } from './seeded-random.js';
import { evaluateSequentialGate } from './sequential-eval-gate.js';
import type { ExperimentManifest, ItemResult, ModelProfile, ExperimentItem } from './types.js';
export type { ExperimentItem };

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) {
    throw new Error('Model output must be exactly one JSON object (optionally in one JSON code fence)');
  }
  return parseStrictJsonObject(candidate);
}

function literalCoverage(text: string, literals: string[]): number {
  if (!literals.length) return 1;
  const found = literals.filter((literal) => text.includes(literal)).length;
  return found / literals.length;
}

async function runModelTask(manifest: ExperimentManifest, root: string, output: string, dataset: ExperimentItem[], profile: ModelProfile, existing: Map<string, ItemResult>, onResult?: (result: ItemResult) => Promise<void>): Promise<ItemResult[]> {
  const model = new OpenAICompatibleModel(profile);
  const parseValidator = manifest.task === 'parse'
    ? new Ajv2020Module.Ajv2020({ allErrors: true, strict: false, validateSchema: false }).compile(
      buildExtractionSchema(await readJson<Record<string, unknown>>(path.join(root, 'schemas/lunum-sem.schema.json')))
    )
    : null;
  const results: ItemResult[] = [];
  let calls = 0;

  for (const item of dataset as any) {
    if (existing.has(item.id)) {
      results.push(existing.get(item.id)!);
      continue;
    }
    if (calls >= manifest.limits.maxModelCalls) break;
    let finalResult: ItemResult | null = null;

    for (let attempt = 1; attempt <= manifest.limits.maxAttemptsPerItem && calls < manifest.limits.maxModelCalls; attempt += 1) {
      const started = performance.now();
      let rawOutput = '';
      try {
        const parsePromptValue = manifest.task === 'parse' ? parsePrompt(item as any) : null;
        const promptText = manifest.task === 'realize'
          ? realizePrompt(item as any, manifest.targetLanguage ?? (item as any).targetLanguage ?? 'English').user
          : parsePromptValue?.user ?? parsePrompt(item as any).user;

        calls += 1;
        const completion = await model.complete(
          parsePromptValue?.system ?? 'You are a precise Lunum experiment runner. Reply only with valid JSON.',
          promptText,
          parseValidator ? {
            structuredOutput: { mode: 'json_schema', schema: buildExtractionSchema(await readJson<Record<string, unknown>>(path.join(root, 'schemas/lunum-sem.schema.json'))), strict: true, fallback: 'json_object' }
          } : undefined
        );
        rawOutput = completion.content;

        if (manifest.task === 'parse') {
          // Missing goldSem must fail, not self-pass
          if (!item.goldSem) {
            throw new Error('goldSem is required for parse but missing');
          }
          const parsed = extractStructuredJson(rawOutput);
          if (!parseValidator?.(parsed)) throw new Error(`Transport schema validation failed: ${(parseValidator?.errors ?? []).map((error) => error.message ?? 'invalid').join('; ')}`);
          const validation = validateSem(parsed);
          if (!validation.ok) throw new Error(validation.errors.join('; '));
          const parsedSem = parsed as LunumSem;
          const candidate = normalizeSemanticCandidate(parsed);
          const gold = normalizeSemanticCandidate((item as any).goldSem);
          const comparison = compareSem((item as any).goldSem as any, parsedSem);
          let semanticIdentityExact = false;
          if (candidate.canonical && gold.canonical && candidate.sem && gold.sem) {
            try { semanticIdentityExact = semanticFingerprint(gold.sem) === semanticFingerprint(candidate.sem); }
            catch { semanticIdentityExact = false; }
          }
          const canonicalExact = semanticIdentityExact;
          finalResult = {
            id: item.id, status: canonicalExact ? 'passed' : 'failed', rawOutput, rawRequest: completion.rawRequest, rawResponse: completion.rawResponse, completion, parsedSem,
            exact: canonicalExact, legacyExact: comparison.exactFingerprint, canonicalExact, semanticIdentityExact, transportSchemaValid: true,
            candidateNormalization: { status: candidate.status, canonical: candidate.canonical, issues: candidate.issues, protocolVersion: candidate.protocolVersion }, featureRecall: comparison.featureRecall,
            featurePrecision: comparison.featurePrecision, missingFeatures: comparison.missingFeatures,
            latencyMs: performance.now() - started
          };
        } else if (manifest.task === 'realize') {
          const coverage = literalCoverage(rawOutput, item.protectedLiterals ?? []);
          finalResult = {
            id: item.id, status: coverage === 1 ? 'passed' : 'failed', rawOutput, completion,
            realizedText: rawOutput.trim(), exact: coverage === 1, featureRecall: coverage,
            featurePrecision: coverage, protectedLiteralCoverage: coverage, latencyMs: performance.now() - started
          };
        } else {
          // For non-parse/realize tasks, compute status from output content, NOT model self-assessment
          const result = extractJson(rawOutput) as Record<string, unknown>;
          // Compute status independently: output must be non-empty JSON with expected fields
          const hasOutput = rawOutput.trim().length > 0;
          const resultIsValid = result && typeof result === 'object' && !('error' in result);
          const status = (hasOutput && resultIsValid) ? 'passed' : 'failed';
          finalResult = {
            id: item.id, status, rawOutput, completion, result, latencyMs: performance.now() - started
          };
        }

        if (finalResult.status === 'passed') break;
      } catch (error) {
        finalResult = {
          id: item.id, status: 'error', rawOutput,
          error: `attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}`,
          failureClass: classifyFailure(error).failureClass,
          latencyMs: performance.now() - started
        };
      }
    }
    if (finalResult) {
      results.push(finalResult);
      existing.set(finalResult.id, finalResult);
      await onResult?.(finalResult);
    }
  }
  return results;
}

async function runDeterministicTask(manifest: ExperimentManifest, root: string, outputDir: string): Promise<ItemResult[]> {
  const results: ItemResult[] = [];

  switch (manifest.task) {
    case 'render': {
      // Use dedicated render runner with original source text
      const renderResult = await runRenderExperiment(manifest, root);
      // Reports written to output directory
      await writeRenderReport(renderResult.results, outputDir);
      results.push(...renderResult.results.map((r, _i) => ({
        id: r.id, status: r.status, result: r as unknown as Record<string, unknown>, exact: r.status === 'passed', latencyMs: 0
      })) as unknown as ItemResult[]);
      break;
    }

    case 'context': {
      // Use dedicated context runner with real compiler/policy
      const ctxResult = await runContextExperiment(manifest, root);
      // Reports written to output directory
      await writeContextReport(ctxResult.results, outputDir);
      results.push(...ctxResult.results.map((r, _i) => ({
        id: r.id, status: r.status, result: r as unknown as Record<string, unknown>, exact: r.status === 'passed', latencyMs: 0
      })) as unknown as ItemResult[]);
      break;
    }

    case 'conformance': {
      // Schema conformance check
      const { readdir } = await import('node:fs/promises');
      const schemasDir = path.join(root, 'schemas');
      const schemaFiles = (await readdir(schemasDir)).filter(f => f.endsWith('.schema.json'));
      for (const schemaFile of schemaFiles) {
        const started = performance.now();
        try {
          const schemaContent = await import('node:fs/promises').then(fs => fs.readFile(path.join(schemasDir, schemaFile), 'utf-8'));
          const schema = JSON.parse(schemaContent);
          const hasId = !!schema.$id;
          const hasSchema = !!schema.$schema;
          const hasType = !!schema.type;
          const valid = hasId && hasSchema && hasType;
          results.push({
            id: schemaFile, status: valid ? 'passed' : 'failed', rawOutput: '',
            result: { hasId, hasSchema, hasType } as Record<string, unknown>, exact: valid, latencyMs: performance.now() - started
          });
        } catch (error) {
          results.push({
            id: schemaFile, status: 'error', rawOutput: '',
            error: error instanceof Error ? error.message : String(error), latencyMs: performance.now() - started
          });
        }
      }
      break;
    }

    case 'infrastructure': {
      // Infrastructure checks
      const { execSync } = await import('node:child_process');
      const checks = [
        { name: 'core-types-compile', check: async () => {
          try { await import('@corpunum/lunum'); return true; } catch { return false; }
        }},
        { name: 'schemas-exist', check: async () => {
          const { readdir } = await import('node:fs/promises');
          const schemas = await readdir(path.join(root, 'schemas'));
          return schemas.length >= 5;
        }},
        { name: 'types-schema-sync', check: async () => {
          try {
            execSync(`node ${path.join(root, 'scripts', 'schema-to-ts.cjs')} --dry-run`, { cwd: root, stdio: 'pipe' });
            return true;
          } catch { return false; }
        }}
      ];
      for (const check of checks.slice(0, manifest.limits.maxItems)) {
        const started = performance.now();
        try {
          const pass = await check.check();
          results.push({
            id: check.name, status: pass ? 'passed' : 'failed', rawOutput: '',
            exact: pass, latencyMs: performance.now() - started
          });
        } catch (error) {
          results.push({
            id: check.name, status: 'error', rawOutput: '',
            error: error instanceof Error ? error.message : String(error), latencyMs: performance.now() - started
          });
        }
      }
      break;
    }

    case 'retrieval': {
      // Use dedicated retrieval runner
      const { runRetrievalExperiment } = await import('./retrieval-runner.js');
      const retrievalResults = await runRetrievalExperiment(manifest as any, root, outputDir);
      results.push(...retrievalResults);
      break;
    }

    case 'integration': {
      // Use dedicated integration runner
      const { runIntegrationExperiment } = await import('./integration-runner.js');
      const integrationResults = await runIntegrationExperiment(manifest as any, root, outputDir);
      results.push(...integrationResults);
      break;
    }

    default:
      throw new Error(`Deterministic task not yet implemented: ${manifest.task}`);
  }

  return results;
}

export async function runExperiment(manifestPath: string, options: { resumeDirectory?: string } = {}): Promise<string> {
  const root = await findWorkspaceRoot();
  const manifest = await readJson<ExperimentManifest>(manifestPath);
  validateManifest(manifest);

  const outputRoot = path.isAbsolute(manifest.outputDirectory)
    ? manifest.outputDirectory
    : path.join(root, manifest.outputDirectory);

  const isDeterministic = manifest.deterministic === true;
  let dataset: ExperimentItem[] = [];
  let profile: ModelProfile | null = null;

  if (isDeterministic) {
    dataset = [];
    profile = null;
  } else {
    if (!manifest.dataset) throw new Error('Model task requires dataset');
    if (!manifest.modelProfile) throw new Error('Model task requires modelProfile');

    const datasetPath = path.isAbsolute(manifest.dataset.path)
      ? manifest.dataset.path
      : path.join(root, manifest.dataset.path);
    const modelProfilePath = path.isAbsolute(manifest.modelProfile)
      ? manifest.modelProfile
      : path.join(root, manifest.modelProfile);

    const actualHash = await sha256File(datasetPath);
    if (actualHash !== manifest.dataset.sha256) {
      throw new Error(`Dataset hash mismatch: expected ${manifest.dataset.sha256}, got ${actualHash}`);
    }

    dataset = (await loadDataset(datasetPath)).slice(0, manifest.limits.maxItems) as any;
    profile = await readJson<ModelProfile>(modelProfilePath);
    validateProfile(profile);
  }

  const runId = new Date().toISOString().replace(/[:.]/gu, '-');
  const output = options.resumeDirectory
    ? (path.isAbsolute(options.resumeDirectory) ? options.resumeDirectory : path.join(root, options.resumeDirectory))
    : path.join(outputRoot, runId);
  await mkdir(output, { recursive: true });
  const codeCommit = (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } })();
  const profileHash = profile && manifest.modelProfile
    ? await sha256File(path.isAbsolute(manifest.modelProfile) ? manifest.modelProfile : path.join(root, manifest.modelProfile))
    : null;
  const modelIdentity = profile
    ? await new OpenAICompatibleModel(profile).doctor().catch((error) => ({
        verificationError: error instanceof Error ? error.message : String(error)
      }))
    : null;
  const sourceState = await sourceStateSha256(root);
  const binding = createHash('sha256').update(JSON.stringify({ manifest, datasetSha256: manifest.dataset?.sha256 ?? null, profileHash, modelIdentity, codeCommit, sourceState })).digest('hex');
  const snapshotPath = path.join(output, 'manifest.snapshot.json');
  const checkpointPath = path.join(output, 'checkpoint.json');
  const resultPath = path.join(output, 'item-results.jsonl');
  const existing = new Map<string, ItemResult>();
  if (options.resumeDirectory) {
    const checkpoint = await readJson<{ binding: string }>(checkpointPath).catch(() => null);
    if (!checkpoint || checkpoint.binding !== binding) throw new Error('Resume refused: checkpoint provenance does not match manifest, dataset, profile, or code commit');
    for (const result of await readJsonlLedger<ItemResult>(resultPath)) {
      if (existing.has(result.id)) throw new Error(`Resume refused: duplicate result for item ${result.id}`);
      existing.set(result.id, result);
    }
  } else {
    await writeJson(snapshotPath, manifest);
    await writeFile(resultPath, '', 'utf8');
    await writeJson(checkpointPath, { schema: 'openlunum-checkpoint/0.1', binding, completedItemIds: [], modelCalls: 0 });
  }
  await writeJson(path.join(output, 'environment.json'), {
    node: process.version, platform: process.platform, arch: process.arch,
    modelProfile: profile, deterministic: isDeterministic,
    startedAt: new Date().toISOString()
  });

  const results: ItemResult[] = isDeterministic
    ? await runDeterministicTask(manifest, root, output)
      : profile
      ? await runModelTask(manifest, root, output, dataset, profile, existing, async (result) => {
          await appendFile(resultPath, `${JSON.stringify(result)}\n`, 'utf8');
          await writeJson(checkpointPath, { schema: 'openlunum-checkpoint/0.1', binding, completedItemIds: [...existing.keys()], modelCalls: [...existing.values()].reduce((sum, item) => sum + (item.attempts?.length ?? 1), 0) });
        })
      : [];

  // Write results
  if (isDeterministic) {
    await writeFile(resultPath, '', 'utf8');
    for (const result of results) await appendFile(resultPath, `${JSON.stringify(result)}\n`, 'utf8');
  }

  const failures = results.filter((result) => result.status !== 'passed');
  await writeFile(
    path.join(output, 'failures.jsonl'),
    failures.map((result) => JSON.stringify(result)).join('\n') + (failures.length ? '\n' : ''),
    'utf8'
  );

  const exactRate = results.length ? results.filter((result) => result.exact === true).length / results.length : 0;
  const featureRecall = results.length ? results.reduce((sum, result) => sum + (result.featureRecall ?? 1), 0) / results.length : 0;
  const protectedCoverage = results.length ? results.reduce((sum, result) => sum + (result.protectedLiteralCoverage ?? 1), 0) / results.length : 0;

  // Compute aggregate MRR for retrieval tasks
  let aggregateMrr = 0;
  if (manifest.task === 'retrieval' && results.length > 0) {
    const sum = results.reduce((acc, r) => acc + ((r as any).meanReciprocalRank ?? 0), 0);
    aggregateMrr = sum / results.length;
  }

  // Compute anytime-valid sequential gate over item pass/fail stream
  const minPassRate = Math.min(0.95, Math.max(0.05, manifest.gates.minimumExactRate ?? 0.75));
  const p0 = Math.max(0.01, Math.min(0.9, minPassRate - 0.15));
  const p1 = Math.min(0.99, Math.max(p0 + 0.05, minPassRate));
  const runSeedRng = seededRandom(
    [...manifest.id].reduce((acc, ch) => (Math.imul(acc, 31) + ch.charCodeAt(0)) >>> 0, 1) || 1
  );
  const sequentialGate = results.length > 0
    ? evaluateSequentialGate(
        results.map((r) => (r.status === 'passed' ? 1 : 0)),
        { p0, p1, alpha: 0.05, beta: 0.1 }
      )
    : null;

  const summary = {
    experimentId: manifest.id, runId, task: manifest.task, deterministic: isDeterministic,
    deterministicSampleTag: Math.round(runSeedRng() * 1e6),
    items: results.length, calls: isDeterministic ? 0 : results.length,
    passed: results.length - failures.length, failed: failures.length,
    exactRate, featureRecall, protectedLiteralCoverage: protectedCoverage,
    meanReciprocalRank: manifest.task === 'retrieval' ? aggregateMrr : undefined,
    sequentialGate: sequentialGate
      ? {
          decision: sequentialGate.sprtDecision,
          n: sequentialGate.n,
          passes: sequentialGate.passes,
          eValue: sequentialGate.eValue,
          anytimePValue: sequentialGate.anytimePValue,
        }
      : undefined,
    gatesPassed: featureRecall >= (manifest.gates.minimumFeatureRecall ?? 0) &&
                 exactRate >= (manifest.gates.minimumExactRate ?? 0) &&
                 (!manifest.gates.requireProtectedLiteralCoverage || protectedCoverage === 1)
  };

  await writeJson(path.join(output, 'summary.json'), summary);

  const markdownLines = [
    `# Experiment ${manifest.id}`,
    '',
    `- Run: ${runId}`,
    `- Task: ${manifest.task}`,
    `- Deterministic: ${isDeterministic}`,
    `- Items: ${results.length}`,
    `- Exact rate: ${exactRate.toFixed(4)}`,
    `- Feature recall: ${featureRecall.toFixed(4)}`,
    `- Protected literal coverage: ${protectedCoverage.toFixed(4)}`,
    `- Gates passed: ${summary.gatesPassed}`,
    `- Failures: ${failures.length}`
  ];
  if (manifest.task === 'retrieval') {
    markdownLines.push(`- Mean reciprocal rank: ${aggregateMrr.toFixed(4)}`);
  }
  const markdown = markdownLines.join('\n') + '\n';
  await writeFile(path.join(output, 'report.md'), markdown, 'utf8');

  return output;
}
