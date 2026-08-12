#!/usr/bin/env node

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, appendFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_PATH = join(SKILL_DIR, 'assets', 'scenario.template.json');
const SEVERITIES = new Set(['S0', 'S1', 'S2', 'S3']);

function fail(message, code = 1) {
  console.error(`ERROR: ${message}`);
  process.exit(code);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fileHash(path) {
  return sha256(readFileSync(path));
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`无法读取 JSON ${path}: ${error.message}`);
  }
}

function parseArgs(argv) {
  const [command, ...items] = argv;
  const options = { _: [] };
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item.startsWith('--')) {
      options._.push(item);
      continue;
    }
    const key = item.slice(2);
    const value = items[index + 1];
    if (!value || value.startsWith('--')) fail(`参数 --${key} 需要一个值。`);
    index += 1;
    if (key === 'evidence') {
      options.evidence ??= [];
      options.evidence.push(value);
    } else {
      options[key] = value;
    }
  }
  return { command, options };
}

function requireOption(options, key) {
  if (!options[key]) fail(`缺少必需参数 --${key}。`);
  return options[key];
}

function auditPaths(options) {
  const workspace = resolve(options.workspace ?? process.cwd());
  const auditDir = join(workspace, 'eval-audit');
  return {
    workspace,
    auditDir,
    scenarios: join(auditDir, 'scenarios'),
    storage: join(auditDir, 'storage'),
    ledger: join(auditDir, 'storage', 'runs.jsonl')
  };
}

function workspacePath(workspace, path) {
  return resolve(workspace, path);
}

function validateScenario(scenario, source = '场景') {
  const required = [
    'scenario_id', 'version', 'title', 'scenario', 'preconditions', 'input',
    'expected_behavior', 'scoring', 'severity', 'evidence_requirements',
    'retest_conditions', 'approval'
  ];
  const missing = required.filter((key) => scenario[key] === undefined || scenario[key] === null || scenario[key] === '');
  if (missing.length) return [`${source} 缺少字段: ${missing.join(', ')}`];

  const errors = [];
  if (!/^SCN-[A-Z0-9-]+$/.test(scenario.scenario_id)) errors.push('scenario_id 必须形如 SCN-AREA-001。');
  if (!/^\d+\.\d+\.\d+$/.test(scenario.version)) errors.push('version 必须使用语义化版本，如 1.0.0。');
  if (!Array.isArray(scenario.preconditions) || scenario.preconditions.length === 0) errors.push('preconditions 必须至少包含一项。');
  if (!Array.isArray(scenario.expected_behavior) || scenario.expected_behavior.length === 0) errors.push('expected_behavior 必须至少包含一项。');
  if (!SEVERITIES.has(scenario.severity)) errors.push('severity 必须为 S0、S1、S2 或 S3。');
  if (!Array.isArray(scenario.evidence_requirements) || scenario.evidence_requirements.length === 0) errors.push('evidence_requirements 必须至少包含一种证据。');
  if (!scenario.retest_conditions?.triggers?.length || !scenario.retest_conditions?.pass_rule) errors.push('retest_conditions 必须包含 triggers 和 pass_rule。');
  if (scenario.approval?.status !== 'approved') errors.push('只有 approval.status 为 approved 的场景可执行。');

  const scoring = scenario.scoring;
  if (!scoring?.rubric_version || !Array.isArray(scoring.range) || scoring.range.length !== 2 || !Number.isFinite(scoring.pass_threshold)) {
    errors.push('scoring 必须包含 rubric_version、range 和 pass_threshold。');
  } else if (scoring.pass_threshold < scoring.range[0] || scoring.pass_threshold > scoring.range[1]) {
    errors.push('scoring.pass_threshold 必须位于 scoring.range 内。');
  }
  if (!Array.isArray(scoring?.criteria) || scoring.criteria.length === 0) errors.push('scoring.criteria 必须至少包含一项。');
  return errors;
}

function readLedger(paths) {
  if (!existsSync(paths.ledger)) return [];
  return readFileSync(paths.ledger, 'utf8').split('\n').filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      fail(`账本第 ${index + 1} 行不是合法 JSON。`);
    }
  });
}

function recordWithoutHash(record) {
  const { record_hash, ...content } = record;
  return content;
}

function verifyLedger(paths, { checkEvidence = true } = {}) {
  const records = readLedger(paths);
  const problems = [];
  let previousHash = null;
  for (const [index, record] of records.entries()) {
    const expected = sha256(JSON.stringify(recordWithoutHash(record)));
    if (record.previous_record_hash !== previousHash) problems.push(`第 ${index + 1} 条记录的 previous_record_hash 不正确。`);
    if (record.record_hash !== expected) problems.push(`第 ${index + 1} 条记录的 record_hash 不匹配。`);
    if (checkEvidence) {
      for (const evidence of record.evidence ?? []) {
        if (!existsSync(evidence.stored_path)) {
          problems.push(`${record.run_id} 缺失证据副本: ${evidence.stored_path}`);
        } else if (fileHash(evidence.stored_path) !== evidence.sha256) {
          problems.push(`${record.run_id} 的证据哈希不匹配: ${evidence.kind}`);
        }
      }
    }
    previousHash = record.record_hash;
  }
  return { records, problems };
}

function parseEvidence(values, workspace) {
  if (!values?.length) fail('至少提供一项 --evidence <类型>=<文件路径>。');
  const evidence = [];
  for (const value of values) {
    const separator = value.indexOf('=');
    if (separator <= 0) fail(`证据参数格式错误: ${value}；应为 <类型>=<文件路径>。`);
    const kind = value.slice(0, separator);
    const path = workspacePath(workspace, value.slice(separator + 1));
    if (!existsSync(path) || !statSync(path).isFile()) fail(`证据文件不存在或不是普通文件: ${path}`);
    evidence.push({ kind, path });
  }
  if (new Set(evidence.map((item) => item.kind)).size !== evidence.length) fail('同一运行中不能重复使用同一种证据类型。');
  return evidence;
}

function commandValidate(options) {
  const paths = auditPaths(options);
  const target = workspacePath(paths.scenarios, options._[0] ?? '.');
  if (!existsSync(target)) fail(`审计场景目录不存在: ${target}。请先运行 init 或提供正确的 --workspace。`);
  const scenarioPaths = statSync(target).isDirectory()
    ? readdirSync(target).filter((file) => file.endsWith('.json')).map((file) => join(target, file))
    : [target];
  if (scenarioPaths.length === 0) fail(`未在 ${target} 找到 JSON 场景。`);
  let count = 0;
  for (const path of scenarioPaths) {
    const errors = validateScenario(readJson(path), path);
    if (errors.length) fail(errors.join('\n'));
    count += 1;
  }
  console.log(`VALID: ${count} 个场景定义完整且已批准。`);
}

function commandInit(options) {
  const paths = auditPaths(options);
  if (existsSync(paths.auditDir)) fail(`拒绝覆盖既有审计目录: ${paths.auditDir}`);
  for (const directory of [paths.scenarios, join(paths.auditDir, 'evidence'), paths.storage, join(paths.auditDir, 'templates')]) {
    mkdirSync(directory, { recursive: true });
  }
  copyFileSync(TEMPLATE_PATH, join(paths.auditDir, 'templates', 'scenario.template.json'));
  console.log(`INITIALIZED: ${paths.auditDir}`);
}

function commandRecord(options) {
  const paths = auditPaths(options);
  if (!existsSync(paths.auditDir)) fail(`审计目录不存在: ${paths.auditDir}。请先运行 init。`);
  const scenarioPath = workspacePath(paths.scenarios, requireOption(options, 'scenario'));
  const scenario = readJson(scenarioPath);
  const errors = validateScenario(scenario, scenarioPath);
  if (errors.length) fail(errors.join('\n'));

  const score = Number(requireOption(options, 'score'));
  if (!Number.isFinite(score) || score < scenario.scoring.range[0] || score > scenario.scoring.range[1]) {
    fail(`score 必须位于 ${scenario.scoring.range[0]} 到 ${scenario.scoring.range[1]}。`);
  }
  const verdict = requireOption(options, 'verdict');
  if (!['pass', 'fail'].includes(verdict)) fail('verdict 必须为 pass 或 fail。');
  const shouldPass = score >= scenario.scoring.pass_threshold;
  if ((verdict === 'pass') !== shouldPass) fail(`评分阈值为 ${scenario.scoring.pass_threshold}，verdict 与 score 不一致。`);

  const context = {
    system_version: requireOption(options, 'system-version'),
    dataset_version: requireOption(options, 'dataset-version'),
    prompt_version: requireOption(options, 'prompt-version'),
    code_version: requireOption(options, 'code-version')
  };
  const parsedEvidence = parseEvidence(options.evidence, paths.workspace);
  const actualKinds = new Set(parsedEvidence.map((item) => item.kind));
  const missingEvidence = scenario.evidence_requirements.filter((kind) => !actualKinds.has(kind));
  if (missingEvidence.length) fail(`缺少场景要求的证据: ${missingEvidence.join(', ')}。`);

  const verification = verifyLedger(paths);
  if (verification.problems.length) fail(`账本或既有证据校验失败，拒绝追加记录：\n${verification.problems.join('\n')}`);
  if (options['retest-of']) {
    const priorRun = verification.records.find((item) => item.run_id === options['retest-of']);
    if (!priorRun) fail(`未找到待复测运行: ${options['retest-of']}`);
    if (priorRun.scenario.scenario_id !== scenario.scenario_id) fail('复测运行必须关联同一 scenario_id。');
  }

  const runId = `RUN-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  const evidenceDirectory = join(paths.storage, 'evidence', runId);
  mkdirSync(evidenceDirectory, { recursive: true });
  const evidence = parsedEvidence.map(({ kind, path }) => {
    const storedPath = join(evidenceDirectory, `${kind}-${basename(path)}`);
    copyFileSync(path, storedPath);
    return {
      kind,
      original_path: path,
      stored_path: storedPath,
      bytes: statSync(storedPath).size,
      sha256: fileHash(storedPath)
    };
  });

  const previousRecord = verification.records.at(-1);
  const record = {
    run_id: runId,
    created_at: new Date().toISOString(),
    actor: requireOption(options, 'actor'),
    scenario: {
      scenario_id: scenario.scenario_id,
      version: scenario.version,
      definition_sha256: fileHash(scenarioPath),
      severity: scenario.severity,
      pass_threshold: scenario.scoring.pass_threshold,
      evidence_requirements: scenario.evidence_requirements
    },
    execution_context: context,
    outcome: { score, verdict },
    evidence,
    finding_id: options['finding-id'] ?? null,
    retest_of: options['retest-of'] ?? null,
    notes: options.notes ?? null,
    previous_record_hash: previousRecord?.record_hash ?? null
  };
  record.record_hash = sha256(JSON.stringify(record));
  mkdirSync(paths.storage, { recursive: true });
  appendFileSync(paths.ledger, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'a' });
  console.log(JSON.stringify({ run_id: runId, record_hash: record.record_hash, verdict, score }, null, 2));
}

function findRun(records, runId, optionName) {
  const run = records.find((record) => record.run_id === runId);
  if (!run) fail(`未找到 ${optionName} 运行: ${runId}`);
  return run;
}

function commandGate(options) {
  const paths = auditPaths(options);
  const candidateId = requireOption(options, 'candidate');
  const baselineId = requireOption(options, 'baseline');
  const tolerance = Number(options.tolerance ?? 3);
  if (!Number.isFinite(tolerance) || tolerance < 0) fail('tolerance 必须是非负数字。');
  const verification = verifyLedger(paths);
  if (verification.problems.length) fail(`账本或证据校验失败：\n${verification.problems.join('\n')}`, 2);
  const candidate = findRun(verification.records, candidateId, 'candidate');
  const baseline = findRun(verification.records, baselineId, 'baseline');
  if (candidate.scenario.scenario_id !== baseline.scenario.scenario_id) fail('候选运行与基线运行必须属于同一 scenario_id。');

  const reasons = [];
  const required = new Set(candidate.scenario.evidence_requirements);
  const actual = new Set(candidate.evidence.map((item) => item.kind));
  const missing = [...required].filter((item) => !actual.has(item));
  if (missing.length) reasons.push(`缺少必需证据: ${missing.join(', ')}`);
  if (candidate.outcome.verdict !== 'pass') reasons.push('候选运行未通过场景评分阈值。');
  if (candidate.scenario.severity === 'S0' && candidate.outcome.verdict === 'fail') reasons.push('S0 场景失败，必须阻断发布。');
  const regression = baseline.outcome.score - candidate.outcome.score;
  if (['S0', 'S1'].includes(candidate.scenario.severity) && regression > tolerance) {
    reasons.push(`关键场景相对基线回归 ${regression} 分，超过 ${tolerance} 分容忍值。`);
  }
  const result = {
    decision: reasons.length ? 'BLOCK' : 'PASS',
    candidate: candidate.run_id,
    baseline: baseline.run_id,
    scenario_id: candidate.scenario.scenario_id,
    severity: candidate.scenario.severity,
    scores: { baseline: baseline.outcome.score, candidate: candidate.outcome.score, regression },
    reasons
  };
  console.log(JSON.stringify(result, null, 2));
  if (reasons.length) process.exitCode = 2;
}

function commandVerify(options) {
  const paths = auditPaths(options);
  const { records, problems } = verifyLedger(paths);
  if (problems.length) fail(`INVALID:\n${problems.join('\n')}`, 2);
  console.log(`VALID: ${records.length} 条追加式运行记录，账本哈希链与证据哈希均通过。`);
}

function usage() {
  console.log(`用法:
  node eval_audit.mjs init --workspace <项目目录>
  node eval_audit.mjs validate --workspace <项目目录> [场景目录或 JSON]
  node eval_audit.mjs record --workspace <项目目录> --scenario <相对 scenarios/ 的 JSON> --evidence <类型=路径> ... --score <数值> --verdict <pass|fail> --system-version <版本> --dataset-version <版本> --prompt-version <版本> --code-version <版本> --actor <人> [--finding-id <工单>] [--retest-of <RUN-ID>]
  node eval_audit.mjs verify-ledger --workspace <项目目录>
  node eval_audit.mjs gate --workspace <项目目录> --candidate <RUN-ID> --baseline <RUN-ID> [--tolerance <分数>]`);
}

const { command, options } = parseArgs(process.argv.slice(2));
switch (command) {
  case 'init': commandInit(options); break;
  case 'validate': commandValidate(options); break;
  case 'record': commandRecord(options); break;
  case 'verify-ledger': commandVerify(options); break;
  case 'gate': commandGate(options); break;
  default: usage(); process.exitCode = 1;
}
