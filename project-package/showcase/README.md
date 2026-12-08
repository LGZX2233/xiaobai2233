# xiaobai v0.52.0 Showcase

本地静态只读产品展示页（由 `case-data.js` 与 `assets/captures/*.webp` 驱动），用于离线浏览两层账本、24 模块依赖拓扑、审批失效流与双环反馈机制。

## 本地预览

在仓库根目录运行：

```bash
python -B -m http.server 43187 --bind 127.0.0.1
```

然后打开 <http://127.0.0.1:43187/project-package/showcase/>。

- 返回总览：[README.md](../../README.md)
- 实操复现：[repro_core_loop.py](../../examples/repro_core_loop.py)
