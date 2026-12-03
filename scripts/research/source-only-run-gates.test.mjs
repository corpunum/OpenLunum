import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getExtractionContract } from '../../packages/core/dist/src/index.js';
import { artifactBinding, captureServedRuntimeManifest, validateServedRuntimeManifest, checkServedContract, checkObservedContracts, checkSessionIntegrity, contradictoryAbstention, budgetPlan, validateRequests, evidenceFailures, runCaptured, sha256, stopsFurtherLaunches, contractRetryAllowed } from './source-only-run-gates.mjs';

const root = process.cwd();
const packageDirectory = path.join(root, 'experiments/natural-development-v8/extraction');
const packagePath = path.join(packageDirectory, 'public-instruction-package-v37.json');
const pkg = JSON.parse(fs.readFileSync(packagePath));
const legacyPackagePath = path.join(packageDirectory, 'public-instruction-package-v14.json');
const legacyPkg = JSON.parse(fs.readFileSync(legacyPackagePath));
const profilePath = path.resolve(path.dirname(packagePath), pkg.freeze.taskProfilePath);
const contract = getExtractionContract();
const plan = budgetPlan({ model: 'claude-test-exact-20261002', totalUsd: '0.20', itemUsd: '0.10', count: 2, concurrency: 1, timeoutMs: 1000 });
const binding = () => artifactBinding(root, packagePath, profilePath, pkg);
// Scratch space inside git metadata: `.git` is a file in a linked worktree, so
// resolve the real git directory instead of assuming `<root>/.git/`.
// Served modules changed by decisions/0024 (plus the new source-bound.js) relative to any earlier freeze.
const RUNTIME_DRIFT_0024 = [
  'served_runtime_changed:packages/core/dist/src/agent-builder.js',
  'served_runtime_changed:packages/core/dist/src/agent-native.js',
  // v24: validateSem forbids __proto__/constructor/prototype keys (see docs/FINGERPRINT_MIGRATION.md).
  'served_runtime_changed:packages/core/dist/src/canonicalize.js',
  'served_runtime_changed:packages/core/dist/src/constants.js',
  'served_runtime_changed:packages/core/dist/src/frame-registry.js',
  'served_runtime_changed:packages/core/dist/src/index.js',
  // v25: renderer code-unit role tie-break and own-property marker/modality lookups.
  'served_runtime_changed:packages/core/dist/src/render.js',
  'served_runtime_changed:packages/core/dist/src/semantic-registry.js',
  'served_runtime_unlisted:packages/core/dist/src/source-bound.js',
  // v23: the contract tool returns compact JSON (Claude Code persisted-output limit).
  'served_runtime_changed:packages/mcp/dist/src/tools.js',
];
// Served modules changed by contract lunum-agent/0.21 (A3, experiments/coverage-a3-v1) relative to v25.
const RUNTIME_DRIFT_A3 = ['served_runtime_changed:packages/core/dist/src/agent-builder.js', 'served_runtime_changed:packages/core/dist/src/agent-native.js', 'served_runtime_changed:packages/core/dist/src/frame-registry.js', 'served_runtime_changed:packages/core/dist/src/semantic-registry.js', 'served_runtime_changed:packages/core/dist/src/source-bound.js'];
const DRIFT_KEYS_A3 = ['builderArtifactSha256', 'coreArtifactSha256', 'frameValidatorArtifactSha256', 'servedRuntimeManifestSha256'];
// Contract lunum-agent/0.22 (decisions/0031) also moves the instruction version (0.9 -> 0.10) for every package before v28.
const CONTRACT_MISMATCHES_A3 = ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'frameRegistryHash', 'frameRegistryVersion', 'instructionHash', 'instructionVersion', 'protocolRegistryHash', 'protocolVersion'];
// Served modules and contract fields changed by lunum-agent/0.22 (decisions/0031) relative to v27.
const RUNTIME_DRIFT_0031 = ['served_runtime_changed:packages/core/dist/src/agent-native.js', 'served_runtime_changed:packages/core/dist/src/render.js'];
const CONTRACT_MISMATCHES_0031 = ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'instructionHash', 'instructionVersion'];
// v29 (maintenance freeze, contract 0.22 unchanged): the dependency security update moves pnpm-lock.yaml and the MCP
// tool annotations move packages/mcp/dist/src/tools.js, so every earlier package also drifts on these two keys.
const DRIFT_KEYS_V29 = ['toolImplementationSha256', 'transportValidatorDependency'];
const withV29Drift = (keys) => [...new Set([...keys, ...DRIFT_KEYS_V29])].sort();
// Served MCP modules changed by the v29 tool annotations relative to v28.
const RUNTIME_DRIFT_V29 = ['served_runtime_changed:packages/mcp/dist/src/server.js', 'served_runtime_changed:packages/mcp/dist/src/tools.js', 'served_runtime_changed:packages/mcp/dist/src/types.js'];
const withV29Runtime = (errors) => [...new Set([...errors, ...RUNTIME_DRIFT_V29])].sort();
// v30 (maintenance freeze, contract 0.22 unchanged): the literal-retention fix ("one" inside number compounds) moves
// packages/core/dist/src/literal-retention.js, so every earlier package also drifts on this key and this served module.
const DRIFT_KEYS_V30 = ['literalRetentionArtifactSha256'];
const withV30Drift = (keys) => [...new Set([...keys, ...DRIFT_KEYS_V30])].sort();
const RUNTIME_DRIFT_V30 = ['served_runtime_changed:packages/core/dist/src/literal-retention.js'];
const withV30Runtime = (errors) => [...new Set([...errors, ...RUNTIME_DRIFT_V30])].sort();
// v31 (maintenance freeze, contract 0.22 unchanged): the negation-cue check (source-bound check 3, field unstatedNegation)
// moves packages/core/dist/src/source-bound.js and agent-native.js, so every earlier package also drifts on coreArtifactSha256 and these served modules.
const DRIFT_KEYS_V31 = ['coreArtifactSha256'];
const withV31Drift = (keys) => [...new Set([...keys, ...DRIFT_KEYS_V31])].sort();
const RUNTIME_DRIFT_V31 = ['served_runtime_changed:packages/core/dist/src/agent-native.js', 'served_runtime_changed:packages/core/dist/src/source-bound.js'];
const withV31Runtime = (errors) => [...new Set([...errors, ...RUNTIME_DRIFT_V31])].sort();
// Packages before the general frames (v18-v21) do not list source-bound.js at all (it is already 'served_runtime_unlisted'), so only agent-native.js is new drift for them.
const withV31RuntimePreSourceBound = (errors) => [...new Set([...errors, 'served_runtime_changed:packages/core/dist/src/agent-native.js'])].sort();
// v32 (maintenance freeze, contract 0.22 unchanged): input-handling hardening moves four served modules and the served-runtime manifest; coreArtifactSha256 does not move.
const DRIFT_KEYS_V32 = ['servedRuntimeManifestSha256'];
const withV32Drift = (keys) => [...new Set([...keys, ...DRIFT_KEYS_V32])].sort();
const RUNTIME_DRIFT_V32 = ['agent-state-tamper-evidence', 'backup-restore', 'prohibited-domains', 'rollback-process'].map((m) => `served_runtime_changed:packages/core/dist/src/${m}.js`);
const withV32Runtime = (errors) => [...new Set([...errors, ...RUNTIME_DRIFT_V32])].sort();
// v33 (maintenance freeze, contract 0.22 unchanged): further input-handling hardening moves two served modules and the served-runtime manifest; coreArtifactSha256 does not move.
const DRIFT_KEYS_V33 = ['servedRuntimeManifestSha256'];
const withV33Drift = (keys) => [...new Set([...keys, ...DRIFT_KEYS_V33])].sort();
const RUNTIME_DRIFT_V33 = ['agent-state-tamper-evidence', 'backup-restore'].map((m) => `served_runtime_changed:packages/core/dist/src/${m}.js`);
const withV33Runtime = (errors) => [...new Set([...errors, ...RUNTIME_DRIFT_V33])].sort();
// v34 (maintenance freeze, contract 0.22 unchanged): further input-handling hardening moves two served modules and the served-runtime manifest; coreArtifactSha256 does not move.
const DRIFT_KEYS_V34 = ['servedRuntimeManifestSha256'];
// v35 (maintenance freeze, contract 0.22 unchanged): core hardening moves four served modules and the served-runtime manifest; coreArtifactSha256 does not move.
const RUNTIME_DRIFT_V35 = ['agent-state-idempotency', 'context-mode-selector', 'error-observability', 'fingerprint-support-contract'].map((m) => `served_runtime_changed:packages/core/dist/src/${m}.js`);

// v36 (maintenance freeze, contract 0.22 unchanged): core hardening moves three served modules and the served-runtime manifest; coreArtifactSha256 does not move.
const RUNTIME_DRIFT_V36 = ['agent-state-tamper-evidence', 'retention-fallback-rollback', 'supply-chain'].map((m) => `served_runtime_changed:packages/core/dist/src/${m}.js`);

// v37 (maintenance freeze, contract 0.22 unchanged): core hardening moves fifteen served modules, the frame validator (frame-registry) and the served-runtime manifest; coreArtifactSha256 does not move.
const DRIFT_KEYS_V37 = ['frameValidatorArtifactSha256', 'servedRuntimeManifestSha256'];
const RUNTIME_DRIFT_V37 = ['agent-state', 'agent-state-idempotency', 'context-eligibility', 'context-mode-selector', 'downstream-quality', 'error-observability', 'fingerprint-contract', 'fingerprint-migration', 'frame-registry', 'model-renderer-profiles', 'profile-selector', 'protected-literal-registry', 'semantic-invariants', 'threshold-calibration', 'workflow-audit'].map((m) => `served_runtime_changed:packages/core/dist/src/${m}.js`);
const withV34Drift = (keys) => [...new Set([...keys, ...DRIFT_KEYS_V34, ...DRIFT_KEYS_V37])].sort();
const RUNTIME_DRIFT_V34 = ['agent-state-retention', 'release-provenance'].map((m) => `served_runtime_changed:packages/core/dist/src/${m}.js`);
const withV34Runtime = (errors) => [...new Set([...errors, ...RUNTIME_DRIFT_V34, ...RUNTIME_DRIFT_V35, ...RUNTIME_DRIFT_V36, ...RUNTIME_DRIFT_V37])].sort();
const gitScratch = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).stdout.trim() || path.join(root, '.git');

test('v37 binds every current artifact, dependency and served runtime manifest', () => {
  const result = binding();
  assert.equal(result.match, true);
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  const manifestPath = path.resolve(packageDirectory, pkg.freeze.servedRuntimeManifestPath);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(runtimeCheck.actual, sha256(fs.readFileSync(manifestPath)));
  assert.equal(runtimeCheck.runtime.match, true);
  assert.equal(runtimeCheck.runtime.artifactCount, manifest.artifacts.length);
  assert.equal(runtimeCheck.match, true);
  for (const check of result.checks) {
    const mutant = structuredClone(pkg);
    if (check.key === 'transportValidatorDependency') mutant.freeze[check.key].lockfileSha256 = '0'.repeat(64);
    else mutant.freeze[check.key] = '0'.repeat(64);
    assert.equal(artifactBinding(root, packagePath, profilePath, mutant).match, false, check.key);
    delete mutant.freeze[check.key];
    assert.equal(artifactBinding(root, packagePath, profilePath, mutant).match, false, `missing ${check.key}`);
  }
  for (const key of ['servedRuntimeManifestPath', 'servedRuntimeManifestSha256']) {
    const mutant = structuredClone(pkg);
    delete mutant.freeze[key];
    assert.equal(artifactBinding(root, packagePath, profilePath, mutant).match, false, `missing ${key}`);
  }
  const changedManifestHash = structuredClone(pkg);
  changedManifestHash.freeze.servedRuntimeManifestSha256 = '0'.repeat(64);
  assert.equal(artifactBinding(root, packagePath, profilePath, changedManifestHash).match, false, 'manifest content hash');
  const missingManifest = structuredClone(pkg);
  missingManifest.freeze.servedRuntimeManifestPath = 'missing-manifest.json';
  assert.equal(artifactBinding(root, packagePath, profilePath, missingManifest).match, false, 'missing manifest file');
  assert.equal(artifactBinding(root, packagePath, path.join(root, 'experiments/natural-development-v8/extraction/public-task-profile-iteration2.json'), pkg).match, false);
  const newDependency = structuredClone(pkg); newDependency.freeze.forgottenArtifactSha256 = '0'.repeat(64);
  assert.throws(() => artifactBinding(root, packagePath, profilePath, newDependency), /unhandled_freeze_binding/);
});

test('legacy v14 has no live served-runtime binding', () => {
  const legacyProfilePath = path.resolve(path.dirname(legacyPackagePath), legacyPkg.freeze.taskProfilePath);
  assert.equal(artifactBinding(root, legacyPackagePath, legacyProfilePath, legacyPkg).match, false);
});

test('v15 remains frozen historical binding and cannot certify current contract0.14', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v15.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  assert.equal(artifactBinding(root, historicalPath, profile, historical).match, false);
  assert.equal(checkServedContract(contract, historical).match, false);
});

test('v17 remains frozen historical binding and cannot certify current contract0.19', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v17.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  // The artifacts changed by decisions/0020-0022 drift; the rest of v17 still
  // binds the current bytes, and its manifest file is unaltered.
  const drifted = result.checks.filter(check => !check.match).map(check => check.key).sort();
  assert.deepEqual(drifted, withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['builderArtifactSha256', 'coreArtifactSha256', 'frameValidatorArtifactSha256', 'literalRetentionArtifactSha256', 'servedRuntimeManifestSha256', 'toolImplementationSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.equal(runtimeCheck.actual, historical.freeze.servedRuntimeManifestSha256);
  assert.equal(runtimeCheck.runtime.match, false);
  // The added discourse module is reported as unlisted, the changed modules as changed.
  assert.ok(runtimeCheck.runtime.errors.includes('served_runtime_unlisted:packages/core/dist/src/discourse.js'));
  const served = checkServedContract(contract, historical);
  assert.equal(served.match, false);
  assert.deepEqual(served.mismatches.sort(), ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'frameRegistryHash', 'frameRegistryVersion', 'instructionHash', 'instructionVersion', 'protocolRegistryHash', 'protocolVersion']);
  assert.equal(checkServedContract(contract, pkg).match, true);
});

test('v21 remains frozen historical binding; the general frames drift the contract and its served modules', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v21.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  // decisions/0024 changes the contract, the frame and protocol registries and
  // adds source-bound.js; literal retention, transport, builder and tools still bind.
  const drifted = result.checks.filter(check => !check.match).map(check => check.key).sort();
  assert.deepEqual(drifted, withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['builderArtifactSha256', 'coreArtifactSha256', 'frameValidatorArtifactSha256', 'servedRuntimeManifestSha256', 'toolImplementationSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.equal(runtimeCheck.actual, historical.freeze.servedRuntimeManifestSha256);
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31RuntimePreSourceBound(withV30Runtime(withV29Runtime(RUNTIME_DRIFT_0024)))))));
  const served = checkServedContract(contract, historical);
  assert.equal(served.match, false);
  assert.deepEqual(served.mismatches.sort(), ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'frameRegistryHash', 'frameRegistryVersion', 'instructionHash', 'instructionVersion', 'protocolRegistryHash', 'protocolVersion']);
  assert.equal(checkServedContract(contract, pkg).match, true);
});

test('v20 remains frozen historical binding; the 0.19 contract and the discourse module drift', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v20.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  // ambient-discourse-v2 changed discourse.js (path literals); decisions/0024 the contract, registries and index.
  const drifted = result.checks.filter(check => !check.match).map(check => check.key).sort();
  assert.deepEqual(drifted, withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['builderArtifactSha256', 'coreArtifactSha256', 'frameValidatorArtifactSha256', 'servedRuntimeManifestSha256', 'toolImplementationSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.equal(runtimeCheck.actual, historical.freeze.servedRuntimeManifestSha256);
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31RuntimePreSourceBound(withV30Runtime(withV29Runtime([...RUNTIME_DRIFT_0024, 'served_runtime_changed:packages/core/dist/src/discourse.js'])))))));
  const served = checkServedContract(contract, historical);
  assert.equal(served.match, false);
  assert.deepEqual(served.mismatches.sort(), ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'frameRegistryHash', 'frameRegistryVersion', 'instructionHash', 'instructionVersion', 'protocolRegistryHash', 'protocolVersion']);
  assert.equal(checkServedContract(contract, pkg).match, true);
});

test('v19 remains frozen historical binding and cannot certify current contract0.19', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v19.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  // Exactly the artifacts changed by decisions/0023 (contract and frame
  // registry) drift; protocol vocabulary, literal retention and tools still bind.
  const drifted = result.checks.filter(check => !check.match).map(check => check.key).sort();
  assert.deepEqual(drifted, withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['builderArtifactSha256', 'coreArtifactSha256', 'frameValidatorArtifactSha256', 'servedRuntimeManifestSha256', 'toolImplementationSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.equal(runtimeCheck.actual, historical.freeze.servedRuntimeManifestSha256);
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31RuntimePreSourceBound(withV30Runtime(withV29Runtime([
    ...RUNTIME_DRIFT_0024, 'served_runtime_changed:packages/core/dist/src/discourse.js'
  ])))))));
  const served = checkServedContract(contract, historical);
  assert.equal(served.match, false);
  assert.deepEqual(served.mismatches.sort(), ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'frameRegistryHash', 'frameRegistryVersion', 'instructionHash', 'instructionVersion', 'protocolRegistryHash', 'protocolVersion']);
  assert.equal(checkServedContract(contract, pkg).match, true);
});

test('v18 remains frozen historical binding and cannot certify current contract0.19', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v18.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  // Exactly the artifacts changed by decisions/0022 (contract, protocol and
  // frame registries) drift; literal retention, tools and the rest still bind.
  const drifted = result.checks.filter(check => !check.match).map(check => check.key).sort();
  assert.deepEqual(drifted, withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['builderArtifactSha256', 'coreArtifactSha256', 'frameValidatorArtifactSha256', 'servedRuntimeManifestSha256', 'toolImplementationSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.equal(runtimeCheck.actual, historical.freeze.servedRuntimeManifestSha256);
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31RuntimePreSourceBound(withV30Runtime(withV29Runtime([
    ...RUNTIME_DRIFT_0024, 'served_runtime_changed:packages/core/dist/src/discourse.js'
  ])))))));
  const served = checkServedContract(contract, historical);
  assert.equal(served.match, false);
  assert.deepEqual(served.mismatches.sort(), ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'frameRegistryHash', 'frameRegistryVersion', 'instructionHash', 'instructionVersion', 'protocolRegistryHash', 'protocolVersion']);
});

test('v16 remains frozen historical binding and cannot certify current contract0.19', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v16.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  // The artifacts changed since v16 (decisions/0019-0022, #713) drift; the rest
  // of v16 still binds the current bytes, and its manifest file is unaltered.
  const drifted = result.checks.filter(check => !check.match).map(check => check.key).sort();
  assert.deepEqual(drifted, withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['builderArtifactSha256', 'coreArtifactSha256', 'frameValidatorArtifactSha256', 'literalRetentionArtifactSha256', 'servedRuntimeManifestSha256', 'toolImplementationSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.equal(runtimeCheck.actual, historical.freeze.servedRuntimeManifestSha256);
  assert.equal(runtimeCheck.runtime.match, false);
  const served = checkServedContract(contract, historical);
  assert.equal(served.match, false);
  assert.deepEqual(served.mismatches.sort(), ['coreContractHash', 'coreContractJsonSerializationSha256', 'coreContractVersion', 'frameRegistryHash', 'frameRegistryVersion', 'instructionHash', 'instructionVersion', 'protocolRegistryHash', 'protocolVersion']);
  assert.equal(checkServedContract(contract, pkg).match, true);
});

test('served runtime manifest detects unlisted dependency drift and rejects malformed trees', () => {
  const temp = fs.mkdtempSync(path.join(gitScratch, 'served-runtime-test-'));
  const outsideTemp = fs.mkdtempSync(path.join(gitScratch, 'served-runtime-outside-'));
  const outsideFile = path.join(outsideTemp, 'outside.js');
  const runtimeRoots = ['packages/core/dist/src', 'packages/mcp/dist/src', 'packages/mcp/dist/bin'];
  const writeRuntime = () => {
    for (const [index, runtimeRoot] of runtimeRoots.entries()) {
      const directory = path.join(temp, runtimeRoot);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, `entry-${index}.js`), `export const entry${index} = ${index};\n`);
    }
  };
  try {
    writeRuntime();
    const manifest = captureServedRuntimeManifest(temp);
    assert.equal(manifest.format, 'openlunum-served-runtime-manifest/1');
    assert.deepEqual(manifest.roots, runtimeRoots);
    assert.deepEqual(manifest.artifacts.map(row => row.path), [...manifest.artifacts.map(row => row.path)].sort());
    assert.ok(manifest.artifacts.every(row => /^[a-f0-9]{64}$/u.test(row.sha256)));
    assert.deepEqual(validateServedRuntimeManifest(temp, manifest), { match: true, errors: [], artifactCount: 3 });

    // Recreate v14's selected-check mechanism with an explicitly counterfactual
    // freeze of current bytes. This is not certification of frozen v14. Named
    // checks still miss an unlisted dependency; the closed inventory rejects it.
    const counterfactualRoot = path.join(temp, 'v14-counterfactual');
    const legacyProfilePath = path.resolve(path.dirname(legacyPackagePath), legacyPkg.freeze.taskProfilePath);
    const v14Checks = artifactBinding(root, legacyPackagePath, legacyProfilePath, legacyPkg).checks
      .filter(check => check.key !== 'servedRuntimeManifestSha256');
    const counterfactualPkg = structuredClone(legacyPkg);
    for (const check of v14Checks) {
      const destination = path.join(counterfactualRoot, check.file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(root, check.file), destination);
      // The lockfile moved in v29; the counterfactual binds today's lockfile with v14's validator name and version.
      if (check.key !== 'transportValidatorDependency') counterfactualPkg.freeze[check.key] = check.actual;
      else counterfactualPkg.freeze[check.key] = { ...legacyPkg.freeze[check.key], lockfileSha256: check.actual.lockfileSha256 };
    }
    const counterfactualPackagePath = path.join(counterfactualRoot, 'experiments/natural-development-v8/extraction/public-instruction-package-v14.json');
    fs.mkdirSync(path.dirname(counterfactualPackagePath), { recursive: true });
    fs.writeFileSync(counterfactualPackagePath, JSON.stringify(counterfactualPkg));
    fs.mkdirSync(path.join(counterfactualRoot, 'packages/core/node_modules/ajv'), { recursive: true });
    fs.writeFileSync(path.join(counterfactualRoot, 'packages/core/node_modules/ajv/package.json'), JSON.stringify({ name: 'ajv', version: legacyPkg.freeze.transportValidatorDependency.version }));
    for (const runtimeRoot of runtimeRoots) fs.mkdirSync(path.join(counterfactualRoot, runtimeRoot), { recursive: true });
    const counterfactualProfilePath = path.resolve(path.dirname(counterfactualPackagePath), legacyPkg.freeze.taskProfilePath);
    const oldNamedChecks = () => artifactBinding(counterfactualRoot, counterfactualPackagePath, counterfactualProfilePath, counterfactualPkg).checks
      .filter(check => check.key !== 'servedRuntimeManifestSha256');
    assert.ok(oldNamedChecks().every(check => check.match), 'v14 named checks pass before mutation');
    const counterfactualManifest = captureServedRuntimeManifest(counterfactualRoot);
    const extraDependency = path.join(counterfactualRoot, 'packages/core/dist/src/policy-dependency.js');
    fs.writeFileSync(extraDependency, 'export const policy = "changed dependency";\n');
    assert.ok(oldNamedChecks().every(check => check.match), 'v14 named checks miss the extra dependency');
    assert.equal(validateServedRuntimeManifest(counterfactualRoot, counterfactualManifest).match, false);

    const changedPath = path.join(temp, runtimeRoots[0], 'entry-0.js');
    const original = fs.readFileSync(changedPath);
    fs.writeFileSync(changedPath, 'export const entry0 = "changed";\n');
    assert.equal(validateServedRuntimeManifest(temp, manifest).match, false, 'changed JavaScript');
    fs.writeFileSync(changedPath, original);

    const addedPath = path.join(temp, runtimeRoots[1], 'added.js');
    fs.writeFileSync(addedPath, 'export {};\n');
    assert.equal(validateServedRuntimeManifest(temp, manifest).match, false, 'added JavaScript');
    fs.unlinkSync(addedPath);
    const removedPath = path.join(temp, runtimeRoots[2], 'entry-2.js');
    const removedBytes = fs.readFileSync(removedPath);
    fs.unlinkSync(removedPath);
    assert.equal(validateServedRuntimeManifest(temp, manifest).match, false, 'removed JavaScript');
    fs.writeFileSync(removedPath, removedBytes);

    for (const malformed of [
      null,
      {},
      { ...manifest, format: 'corrupt' },
      { ...manifest, artifacts: [] },
      { ...manifest, artifacts: [...manifest.artifacts, structuredClone(manifest.artifacts[0])] },
      { ...manifest, artifacts: [...manifest.artifacts, { path: '../outside.js', sha256: '0'.repeat(64) }] },
      { ...manifest, artifacts: [{ ...manifest.artifacts[0], sha256: 'not-a-hash' }, ...manifest.artifacts.slice(1)] },
      { ...manifest, roots: ['packages/core/dist/src', 'packages/mcp/dist/src'] },
      { ...manifest, roots: [...manifest.roots, 'packages/other/dist/src'] },
    ]) {
      const result = validateServedRuntimeManifest(temp, malformed);
      assert.equal(result.match, false, JSON.stringify(malformed));
      assert.ok(result.errors.length > 0);
    }

    // Declaration metadata is deliberately outside the executable manifest.
    fs.writeFileSync(path.join(temp, runtimeRoots[0], 'types.d.ts'), 'export type Policy = string;\n');
    assert.equal(validateServedRuntimeManifest(temp, manifest).match, true, 'metadata-only declaration change');

    fs.writeFileSync(outsideFile, 'export const escaped = true;\n');
    const symlinkPath = path.join(temp, runtimeRoots[0], 'escaped.js');
    fs.symlinkSync(outsideFile, symlinkPath);
    assert.equal(validateServedRuntimeManifest(temp, manifest).match, false, 'symlink artifact escaping runtime root');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
    fs.rmSync(outsideTemp, { recursive: true, force: true });
  }
});

test('missing or mutated served contracts fail, including non-version fields', () => {
  assert.equal(checkServedContract(contract, pkg).match, true);
  assert.equal(checkServedContract(null, pkg).match, false);
  for (const field of ['coreContractVersion', 'coreContractHash', 'coreContractJsonSerializationSha256', 'instructionVersion', 'instructionHash', 'schemaHash', 'frameRegistryVersion', 'frameRegistryHash', 'protocolVersion', 'protocolRegistryHash']) {
    const mutant = structuredClone(pkg); mutant.freeze[field] = 'wrong';
    assert.equal(checkServedContract(contract, mutant).match, false, field);
  }
  const events = [
    { message: { content: [{ type: 'tool_use', id: 'contract-1', name: 'mcp__lunum__lunum_get_extraction_contract', input: {} }] } },
    { message: { content: [{ type: 'tool_result', tool_use_id: 'contract-1', content: [{ type: 'text', text: JSON.stringify({ success: true, contract }) }] }] } },
  ];
  assert.equal(checkObservedContracts(events, pkg).match, true);
  assert.equal(checkObservedContracts([], pkg).match, false);
  assert.equal(checkObservedContracts([...events, events[1]], pkg).match, false);
});

test('explicit spending reservations and timeouts fail before launching', () => {
  for (const change of [{ model: 'sonnet' }, { model: undefined }, { totalUsd: undefined }, { totalUsd: '-1' }, { itemUsd: '0.001' }, { totalUsd: '0.19' }, { count: 0 }, { timeoutMs: NaN }, { concurrency: 4 }]) {
    assert.throws(() => budgetPlan({ ...plan, count: 2, ...change }));
  }
  assert.equal(plan.requestedReservationUsd, 0.2);
});

test('source-only requests reject gold, changed source hashes, contract drift and unsafe handles', () => {
  const row = { handle: 'probe1', sourceText: 'Restart test-server.', sourceLanguage: 'en', sourceSha256: sha256('Restart test-server.'), contractHash: pkg.freeze.coreContractHash };
  validateRequests([row], pkg);
  for (const change of [{ goldSem: {} }, { expectedOutcome: 'parse' }, { sourceText: 'Changed.' }, { handle: '../escape' }, { contractHash: '0'.repeat(64) }]) {
    assert.throws(() => validateRequests([{ ...row, ...change }], pkg));
  }
  assert.throws(() => validateRequests([row, row], pkg));
});

test('successful outcome does not excuse unknown cost, model, exit, contract or timeout', () => {
  const row = { status: 'parse', exitCode: 0, failure: null, observedContractBinding: { match: true }, sessionIntegrity: { match: true }, model: { initModel: plan.model, reported: [plan.model] }, costUsd: 0.05 };
  assert.deepEqual(evidenceFailures(row, pkg, plan.model, plan), []);
  for (const change of [{ exitCode: 1 }, { timedOut: true }, { interrupted: true }, { costUsd: null }, { costUsd: 0.11 }, { observedContractBinding: { match: false } }, { sessionIntegrity: null }, { model: { initModel: 'sonnet', reported: [] } }, { failure: 'SOURCE_MISMATCH' }, { status: null }]) {
    assert.ok(evidenceFailures({ ...row, ...change }, pkg, plan.model, plan).length);
  }
});

test('subprocess bytes checkpoint before close and timeout preserves partial evidence', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lunum-run-gates-'));
  try {
    const stdoutPath = path.join(temp, 'stdout'); const stderrPath = path.join(temp, 'stderr');
    let beforeClose = false;
    const result = await runCaptured({ executable: process.execPath, args: ['-e', 'process.stdout.write("checkpoint\\n");setInterval(()=>{},1000);'], cwd: temp, stdoutPath, stderrPath, timeoutMs: 200,
      onCheckpoint: () => { beforeClose = fs.readFileSync(stdoutPath, 'utf8') === 'checkpoint\n'; } });
    assert.equal(beforeClose, true); assert.equal(result.timedOut, true);
    assert.equal(fs.readFileSync(stdoutPath, 'utf8'), 'checkpoint\n');
    await assert.rejects(runCaptured({ executable: process.execPath, args: [], cwd: temp, stdoutPath, stderrPath, timeoutMs: 1000 }), /EEXIST/);
  } finally { fs.rmSync(temp, { recursive: true }); }
});

test('launch failure is recorded, and provider reasoning is removed rather than parsed or stored', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lunum-run-gates-'));
  try {
    const failed = await runCaptured({ executable: path.join(temp, 'does-not-exist'), args: [], cwd: temp, stdoutPath: path.join(temp, 'missing-out'), stderrPath: path.join(temp, 'missing-err'), timeoutMs: 1000 });
    assert.ok(failed.launchError); assert.notEqual(failed.exitCode, 0);
    const event = { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'private-reasoning-secret' }, { type: 'tool_use', id: '1', name: 'tool', input: {} }] } };
    const result = await runCaptured({ executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(event) + '\n')});`], cwd: temp, stdoutPath: path.join(temp, 'out'), stderrPath: path.join(temp, 'err'), timeoutMs: 1000, publicJsonEvents: true });
    assert.equal(result.stdout.includes('private-reasoning-secret'), false);
    assert.equal(JSON.parse(result.stdout).message.content[0].type, 'tool_use');
    assert.equal(JSON.parse(result.stdout).providerReasoningRemoved, true);
    assert.equal(fs.readFileSync(path.join(temp, 'out'), 'utf8'), result.stdout);
  } finally { fs.rmSync(temp, { recursive: true }); }
});

test('real CLI refuses missing model/budget before writing output or launching provider', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lunum-run-gates-'));
  try {
    const out = path.join(temp, 'must-not-exist');
    const cli = spawnSync(process.execPath, ['scripts/research/run-claude-code-source-only.mjs', out, '--requests', 'experiments/natural-development-v8/extraction/source-only-request.jsonl', '--package', packagePath], { cwd: root, encoding: 'utf8', timeout: 10000 });
    assert.notEqual(cli.status, 0); assert.match(cli.stderr, /explicit_resolved_model_required/);
    assert.equal(fs.existsSync(out), false);
  } finally { fs.rmSync(temp, { recursive: true }); }
});

test('event integrity rejects swapped source/language, unmatched calls, early extraction and duplicates', () => {
  const request = { sourceText: 'Restart test-server.', sourceLanguage: 'en' };
  const use = (id, name, input = {}) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: `mcp__lunum__${name}`, input }] } });
  const response = (id, value) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify(value) }] } });
  const events = [ { type: 'system', subtype: 'init' }, use('c', 'lunum_get_extraction_contract'), response('c', { success: true, contract }),
    use('s', 'lunum_submit_candidate', request), response('s', { success: false, error: 'semantic rejection' }), { type: 'result' } ];
  assert.equal(checkSessionIntegrity(events, request).match, true, 'observed semantic rejection is not fabricated/corrupt evidence');
  assert.equal(checkSessionIntegrity(events, { ...request, sourceLanguage: 'el' }).match, false);
  assert.equal(checkSessionIntegrity(events, { ...request, sourceText: 'Changed.' }).match, false);
  assert.equal(checkSessionIntegrity(events.filter((_, i) => i !== 4), request).match, false);
  assert.equal(checkSessionIntegrity([...events, events[4]], request).match, false);
  assert.equal(checkSessionIntegrity([events[0], events[3], events[4], events[1], events[2], events[5]], request).match, false);
  assert.equal(checkSessionIntegrity([...events, events[5]], request).match, false);
  // A content-free client system event after the result is allowed (Claude Code 2.1.30x task_summary);
  // a system event with message content after the result is not.
  assert.equal(checkSessionIntegrity([...events, { type: 'system', subtype: 'task_summary', session_id: 's' }], request).match, true);
  assert.equal(checkSessionIntegrity([...events, { type: 'system', subtype: 'task_summary', message: { content: [] } }], request).match, false);
  assert.equal(checkSessionIntegrity([...events, events[1], events[2]], request).match, false);
  const badPayload = structuredClone(events); badPayload[4] = response('s', { success: true });
  assert.equal(checkSessionIntegrity(badPayload, request).match, false);
  const malformed = structuredClone(events); malformed[4].message.content[0].content = [null];
  assert.equal(checkSessionIntegrity(malformed, request).match, false);
});

test('split UTF-8 provider chunks preserve Greek source exactly', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lunum-run-gates-'));
  try {
    const source = 'Επανεκκίνησε τον διακομιστή.';
    const event = JSON.stringify({ type: 'assistant', sourceText: source }) + '\n';
    const split = Buffer.byteLength(event.slice(0, event.indexOf('Ε'))) + 1;
    const result = await runCaptured({ executable: process.execPath, args: ['-e', `const b=Buffer.from(${JSON.stringify(event)});process.stdout.write(b.subarray(0,${split}));setTimeout(()=>process.stdout.write(b.subarray(${split})),40);`], cwd: temp,
      stdoutPath: path.join(temp, 'out'), stderrPath: path.join(temp, 'err'), timeoutMs: 1000, publicJsonEvents: true });
    assert.equal(result.exitCode, 0); assert.equal(JSON.parse(result.stdout).sourceText, source);
  } finally { fs.rmSync(temp, { recursive: true }); }
});

test('handled parent interruption stops the owned child and cannot yield valid evidence', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lunum-run-gates-'));
  try {
    let sent = false;
    const result = await runCaptured({ executable: process.execPath, args: ['-e', 'process.stdout.write("ready\\n");setInterval(()=>{},1000);'], cwd: temp,
      stdoutPath: path.join(temp, 'out'), stderrPath: path.join(temp, 'err'), timeoutMs: 2000, onCheckpoint: () => { if (!sent) { sent = true; process.emit('SIGINT'); } } });
    assert.equal(result.interrupted, true); assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout, 'ready\n');
  } finally { fs.rmSync(temp, { recursive: true }); }
});

test('prose abstention cannot erase canonical submission; explicit withdrawal and rejection differ', () => {
  const accepted = { input: { candidateSem: {} }, result: { success: true, submission: { candidateIdentityAvailable: true } } };
  assert.equal(contradictoryAbstention('abstain', [accepted]), true);
  assert.equal(contradictoryAbstention('parse', [accepted]), false);
  assert.equal(contradictoryAbstention('abstain', [{ ...accepted, result: { success: true, submission: { candidateIdentityAvailable: false } } }]), false);
  assert.equal(contradictoryAbstention('abstain', [accepted, { input: { candidateSem: null }, result: { success: true } }]), false);
});

test('final status: last JSON line wins over leading prose; conflicting declarations are refused', async () => {
  const { parseFinalStatus } = await import('./source-only-run-gates.mjs');
  assert.deepEqual(parseFinalStatus('{"status":"parse"}'), { status: 'parse' });
  assert.deepEqual(parseFinalStatus('Submission succeeded with a valid candidate.\n\n{"status":"parse"}'), { status: 'parse' });
  assert.deepEqual(parseFinalStatus('No predicate fits.\n{"status":"abstain","reason":"unsupported"}'), { status: 'abstain', reason: 'unsupported' });
  assert.equal(parseFinalStatus('{"status":"parse"}\n{"status":"abstain","reason":"ambiguous"}'), null);
  assert.equal(parseFinalStatus('{"status":"parse"} and done'), null);
  assert.equal(parseFinalStatus('{"status":"parse"}\nthat is all'), null);
  assert.equal(parseFinalStatus('{"status":"maybe"}'), null);
  assert.equal(parseFinalStatus(''), null);
  assert.equal(parseFinalStatus(undefined), null);
});

test('only binding failures with known cost let a run continue', () => {
  assert.equal(stopsFurtherLaunches({ evidenceValid: true, evidenceFailures: [] }), false);
  assert.equal(stopsFurtherLaunches({ evidenceValid: false, evidenceFailures: ['CONTRACT_UNBOUND'] }), false);
  assert.equal(stopsFurtherLaunches({ evidenceValid: false, evidenceFailures: ['EVENT_OR_SOURCE_UNBOUND', 'OUTCOME_MISSING'] }), false);
  for (const failure of ['TIMEOUT', 'INTERRUPTED', 'PROCESS_ERROR', 'PROVIDER_ERROR', 'COST_UNKNOWN', 'ITEM_BUDGET_EXCEEDED', 'MODEL_UNVERIFIED', 'SOMETHING_NEW']) {
    assert.equal(stopsFurtherLaunches({ evidenceValid: false, evidenceFailures: ['CONTRACT_UNBOUND', failure] }), true, failure);
  }
  assert.equal(stopsFurtherLaunches({ evidenceValid: false, evidenceFailures: [] }), true, 'invalid without a stated reason stops');
});

test('v23 remains frozen historical binding; validateSem, the renderer fix and contract 0.21 drift it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v23.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(DRIFT_KEYS_A3)))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31Runtime(withV30Runtime(withV29Runtime([...RUNTIME_DRIFT_A3, 'served_runtime_changed:packages/core/dist/src/canonicalize.js', 'served_runtime_changed:packages/core/dist/src/render.js'].sort())))))));
  assert.deepEqual(checkServedContract(contract, historical).mismatches.sort(), CONTRACT_MISMATCHES_A3);
});

test('v24 remains frozen historical binding; the renderer fix and contract 0.21 drift it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v24.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(DRIFT_KEYS_A3)))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31Runtime(withV30Runtime(withV29Runtime([...RUNTIME_DRIFT_A3, 'served_runtime_changed:packages/core/dist/src/render.js'].sort())))))));
  assert.deepEqual(checkServedContract(contract, historical).mismatches.sort(), CONTRACT_MISMATCHES_A3);
});

test('v25 remains frozen historical binding (contract 0.19); exactly the 0.21 modules and contract fields drift', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v25.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(DRIFT_KEYS_A3)))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31Runtime(withV30Runtime(withV29Runtime([...RUNTIME_DRIFT_A3, 'served_runtime_changed:packages/core/dist/src/render.js'].sort())))))));
  // The transport schema is unchanged; the contract text, instruction version, protocol and frame registries moved.
  assert.deepEqual(checkServedContract(contract, historical).mismatches.sort(), CONTRACT_MISMATCHES_A3);
  assert.equal(checkServedContract(contract, pkg).match, true);
});

test('v27 remains frozen historical binding (contract 0.21, the A3 run); exactly the 0.22 modules and contract fields drift', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v27.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['coreArtifactSha256', 'servedRuntimeManifestSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31Runtime(withV30Runtime(withV29Runtime(RUNTIME_DRIFT_0031)))))));
  // Protocol 0.7, frames 0.9, the builder and the transport schema are unchanged; only the contract text and instructions moved.
  assert.deepEqual(checkServedContract(contract, historical).mismatches.sort(), CONTRACT_MISMATCHES_0031);
});

test('v28 remains frozen historical binding (contract 0.22); only the v29 dependency update and MCP annotations drift it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v28.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(withV29Drift(['servedRuntimeManifestSha256'])))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31Runtime(withV30Runtime(RUNTIME_DRIFT_V29))))));
  // Same contract: v28 still certifies the served contract, only its runtime and lockfile bindings are history.
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('v29 remains frozen historical binding (contract 0.22); only the literal-retention fix drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v29.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift(withV31Drift(withV30Drift(['servedRuntimeManifestSha256']))))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(withV31Runtime(RUNTIME_DRIFT_V30)))));
  // Same contract: v29 still certifies the served contract, only its literal-retention and runtime bindings are history.
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('v30 remains frozen historical binding (contract 0.22); only the negation-cue check drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v30.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift(withV31Drift(['servedRuntimeManifestSha256'])))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(withV33Runtime(withV32Runtime(RUNTIME_DRIFT_V31))));
  // Same contract: v30 still certifies the served contract, only its core module and runtime bindings are history.
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('contract retry: only a lone CONTRACT_UNBOUND with no submission and item budget left', () => {
  const plan = { itemUsd: 1 };
  const base = { evidenceFailures: ['CONTRACT_UNBOUND'], calls: [], submissionAttempts: [], costUsd: 0.03 };
  assert.equal(contractRetryAllowed(base, plan), true);
  assert.equal(contractRetryAllowed({ ...base, calls: [{ name: 'lunum_get_extraction_contract' }] }, plan), true, 'a failed contract fetch is retried too');
  assert.equal(contractRetryAllowed({ ...base, evidenceFailures: ['CONTRACT_UNBOUND', 'TIMEOUT'] }, plan), false, 'another failure: no retry');
  assert.equal(contractRetryAllowed({ ...base, evidenceFailures: [] }, plan), false, 'valid rows are never retried');
  assert.equal(contractRetryAllowed({ ...base, calls: [{ name: 'lunum_submit_candidate' }] }, plan), false, 'a submission is never replaced');
  assert.equal(contractRetryAllowed({ ...base, submissionAttempts: [{}] }, plan), false);
  assert.equal(contractRetryAllowed({ ...base, costUsd: null }, plan), false, 'unknown cost: no retry');
  assert.equal(contractRetryAllowed({ ...base, costUsd: 0.97 }, plan), false, 'less than $0.05 of item budget left');
});

test('v31 remains frozen historical binding (contract 0.22); only the input-handling hardening drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v31.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift(withV32Drift([]))));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(RUNTIME_DRIFT_V32));
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('v32 remains frozen historical binding (contract 0.22); only the further input-handling hardening drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v32.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift(withV33Drift([])));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime(RUNTIME_DRIFT_V33));
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('v33 remains frozen historical binding (contract 0.22); only the further input-handling hardening drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v33.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), withV34Drift([]));
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), withV34Runtime([]));
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('v34 remains frozen historical binding (contract 0.22); only the later core hardening drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v34.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), DRIFT_KEYS_V37);
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), [...new Set([...RUNTIME_DRIFT_V35, ...RUNTIME_DRIFT_V36, ...RUNTIME_DRIFT_V37])].sort());
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('v35 remains frozen historical binding (contract 0.22); only the later core hardening drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v35.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), DRIFT_KEYS_V37);
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), [...new Set([...RUNTIME_DRIFT_V36, ...RUNTIME_DRIFT_V37])].sort());
  assert.equal(checkServedContract(contract, historical).match, true);
});

test('v36 remains frozen historical binding (contract 0.22); only the v37 core hardening drifts it', () => {
  const historicalPath = path.join(packageDirectory, 'public-instruction-package-v36.json');
  const historical = JSON.parse(fs.readFileSync(historicalPath));
  const profile = path.resolve(path.dirname(historicalPath), historical.freeze.taskProfilePath);
  const result = artifactBinding(root, historicalPath, profile, historical);
  assert.equal(result.match, false);
  assert.deepEqual(result.checks.filter(check => !check.match).map(check => check.key).sort(), DRIFT_KEYS_V37);
  const runtimeCheck = result.checks.find(check => check.key === 'servedRuntimeManifestSha256');
  assert.deepEqual(runtimeCheck.runtime.errors.sort(), [...RUNTIME_DRIFT_V37].sort());
  assert.equal(checkServedContract(contract, historical).match, true);
});
