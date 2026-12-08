# `dsh-kernel-frontend` (DSH Host Adapter)

`dsh-kernel-frontend`（版本 `0.52.0`）是构建在独立 `project-kernel` 之上的 DeepSeek Harness (DSH) 可选宿主适配层。

- 如需作为独立 DSH 插件安装，请使用自动打包的轻量分发仓：<https://github.com/LGZX2233/dsh-xiaobai-ledger>（[dsh.so 详情页](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/)）。
- 返回公开主仓首页：[README.md](../../../README.md) · [接入指南](../../../docs/integration.md)

## 主要入口

- [`native-tools.mjs`](native-tools.mjs)：向绑定项目会话注册工具面与子代理守卫。
- [`workbench/`](workbench/) 与共享前端 [`hannes-workbench`](../hannes-workbench/README.md)：提供项目总览、模块依赖图、版本红绿对照、审批与技能库工作台。
- [`index.mjs`](index.mjs) + [`frontend_helper.py`](frontend_helper.py)：独立 Cordis `approve` / `verify` 桥。
- [`project_registration.py`](project_registration.py) + [`install-dsh-plugin.ps1`](install-dsh-plugin.ps1)：项目目录登记与本机安装脚本。
