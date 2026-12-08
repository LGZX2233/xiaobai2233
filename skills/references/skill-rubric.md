# Skill 四维评估参考（摘自 skill-growth）

分维度只评价特定方法版本在当次任务中的表现，绝不评价用户。
取值 `0` / `1` / `2` / `null`（缺依据或无同条件对照时保持 `null`，不取平均或总分）：

- **correctness（正确性）**：0=实质错误或违背约束；1=结果可用但需有据局部纠正；2=符合要求且无需实质纠正。
- **applicability（适用性）**：0=前提不成立或选错方法；1=条件有歧义；2=明确覆盖。
- **reuse_benefit（复用收益）**：0=无预期收益或增加负担；1=有局部收益；2=有同条件对照证据减少重复或错误。
- **maintainability（可维护与可读性）**：0=过重或难以继续维护；1=有可识别维护成本；2=精简易读。

完整规范与边界见：https://github.com/LGZX2233/xiaobai2233/blob/main/project-package/docs/architecture/skill-growth.md
