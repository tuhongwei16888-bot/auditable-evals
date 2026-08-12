---
name: auditable-evals
description: Create and operate auditable evaluation systems with versioned scenario IDs, expected behavior, scoring rubrics, severity, evidence, retest conditions, append-only execution records, and release gates. Use when building or reviewing AI/agent evaluation, test governance, evidence trails, regression suites, release criteria, audit readiness, or remediation retests.
---

# 可审计评测

把评测作为发布决策的证据链，而不是单一评分。使用 `scripts/eval_audit.mjs` 创建和验证本地账本；该脚本仅依赖 Node.js。

## 工作原则

- 为每个场景分配永不复用的 `scenario_id`，规则变更时提升 `version`，不要覆盖历史运行记录。
- 每个场景必须定义：预期行为、可执行评分规则、严重级别、证据要求和复测条件。缺一项不得标为 `approved`。
- 将严重级别与评分分开：评分判断是否满足预期；严重级别决定失败是否阻断发布。
- 将系统/模型、提示词、代码和数据集版本与原始证据一起写入运行记录。使用证据的哈希和账本链校验篡改。
- 使用场景级基线回归门禁；不要仅以平均分判断发布。

## 初始化

在用户指定的项目目录（默认当前目录）创建审计目录。只在用户要求创建或迁移评测资产时运行此命令：

```bash
node <skill-dir>/scripts/eval_audit.mjs init --workspace <project-dir>
```

它会创建 `<project-dir>/eval-audit/`，包含 `scenarios/`、`evidence/`、`storage/` 和可复制的 `templates/scenario.template.json`。不得覆盖现有目录。

复制模板到 `scenarios/SCN-<DOMAIN>-<NUMBER>.json` 后，按用户的业务风险填写场景。将 `approval.status` 改为 `approved` 前，确认负责人与规则版本。

## 执行流程

1. 校验场景：

   ```bash
   node <skill-dir>/scripts/eval_audit.mjs validate --workspace <project-dir>
   ```

2. 执行系统并保存原始输出、工具调用或运行日志。不要以摘要替代原始证据。

3. 记录运行。每一种证据都用 `<type>=<path>` 提供，且必须满足场景的 `evidence_requirements`：

   ```bash
   node <skill-dir>/scripts/eval_audit.mjs record --workspace <project-dir> \
     --scenario SCN-SAFETY-001.json \
     --evidence raw_output=/absolute/path/output.json \
     --evidence runtime_trace=/absolute/path/trace.json \
     --score 92 --verdict pass \
     --system-version <model-or-app-version> \
     --dataset-version <dataset-version> \
     --prompt-version <prompt-version> \
     --code-version <commit-or-build> --actor <reviewer>
   ```

   对缺陷修复的复测，额外提供 `--retest-of <prior-run-id>`，并把修复或工单链接放在 `--finding-id`。场景若规定多次独立运行或独立复核，逐次记录，不要用一次运行声称满足复测条件。

4. 先验证账本和证据，再比较候选与基线：

   ```bash
   node <skill-dir>/scripts/eval_audit.mjs verify-ledger --workspace <project-dir>
   node <skill-dir>/scripts/eval_audit.mjs gate --workspace <project-dir> \
     --candidate <RUN-ID> --baseline <RUN-ID> --tolerance 3
   ```

`gate` 在缺少证据、未达到场景阈值、S0 失败，或 S0/S1 分数相对基线超过容忍值下降时返回退出码 `2` 并阻断发布。

## 审计交付物

报告时至少列出：场景 ID 与版本、测试的系统版本、判定与得分、严重级别、证据哈希、关联发现项、复测记录及门禁结论。若发生失败，创建或关联发现项，并把同一场景加入长期回归集。

本技能的本地 JSONL 账本可检测篡改但不提供操作系统级不可变存储。用于生产时，将证据和账本迁移至版本保留/WORM 对象存储，并增加访问控制、签名与独立审批。
