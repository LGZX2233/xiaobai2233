---
name: kernel-grow-skills
description: 根据实际使用、实质失败或明确反馈修订可复用的方法。单次任务事实归所属执行记录。
metadata:
  skill-version: "1.6.0"
---

# 修订可复用的方法

1. **判断是否值得复用。** 从项目技能登记或所属技能目录开始。重复工作、实质失败或明确反馈能说明具体使用情境时，记录读者、前提、排除条件、反例及失效条件。
2. **观察一次具体使用。** 固定请求、技能 ID、版本、来源及使用条件。在原任务记录里写下观察、其他可能原因和证据局限。变化较小的重复观察可合并。需要评价时分别记录四项：`correctness`（正确性）、`applicability`（适用性）、`reuse_benefit`（复用收益）和 `maintainability`（可维护性）。每项取 0、1、2 或 `null`，并给出依据。缺证据取 `null`。评价只针对这一次使用，不给用户打分，也不汇总成总分。
3. **区分原因。** 发现实质失败或纠正时，先保存事实再推进依赖步骤。在实际失败环节对照预期与结果，分别检查方法、调用方式、工具或提供方、环境。保留原证据与效果状态。外部写入结果为 `unknown` 时按原回执对账。原因未定时，写明哪项检查可区分它们。
4. **复核版本。** 单项为 0、出现实质反例、缺少要求或超过 `review_after` 时进入 `review_required`。重复出现 1 分时核查共同原因。各分值全为 `null` 也可复核。遇到危险指引先暂停。未解决的正确性失败继续有效。改正文前以 Git 历史和 SHA-256 `body_digest` 保存旧版；仅自动化 `Workflow.adopt` 恢复流程可暂存 `versions/` 副本。新版以 `supersedes` 关联前版，更新方法与评估两个登记表，初始为 `trial / not_validated`，重新累计 SDP-1 证据。使用登记状态 `candidate`、`trial`、`active`、`review_required`、`suspended`、`retired`。
5. **处理证据退场。** 标记过期待核的投影及其 `since`、`owner` 和原因。旧版退休、暂停、基线过期或证据撤回时，用 `read-decision` 重新核对相关决定。晋升须经限定范围的复核。技能评价只说明方法观察，执行授权、交付审批和训练奖励各由对应流程负责。外部写入、发布及重要删除遵守本轮已有授权和验证限制。

[评估登记](../assessments/registry.json) · [正式复核模板](../assessments/assessment-template.md) · [版本与证据规则](../../../../project-package/docs/architecture/skill-growth.md#版本归档与旧证据退场规则)
