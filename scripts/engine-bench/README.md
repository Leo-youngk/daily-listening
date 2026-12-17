# 引擎基准测试与真实节目测试脚本

这些脚本用来复现 `docs/engine/` 里的数据。它们都调用真实服务，会产生少量费用：Apify 按结果计费，百灵按 token 计费。

所有密钥都从环境变量读取，不写在文件里：

| 环境变量 | 用途 |
|---|---|
| `APIFY_API_TOKEN` | Apify |
| `LING_API_KEY` | 只有直接调用百灵的脚本需要 |
| `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` | Workers AI 与用量查询 |
| `ENGINE_ADMIN_TOKEN` | 引擎的 `/v1/admin/*` |
| `APIFY_WEBHOOK_SECRET` | 只有 `fault_tests.py` 的 Webhook 测试需要 |

| 脚本 | 用途 |
|---|---|
| `baseline_import.py` | 旧版 `/api/youtube/import` 基线（耗时、句数、覆盖、来源） |
| `apify_bench.py` | Actor 对比：带 `maxTotalChargeUsd` 上限启动，分页读取 Dataset，独立校验字幕覆盖 |
| `ling_bench.py` | 经线上 Pages 接口测百灵的并发和批次大小（带 2 次/秒的启动节流） |
| `wai_bench.py` | Workers AI 备用模型的可用性、延迟和编号保真 |
| `segment_check.ts` | 用引擎的分句器跑真实字幕，统计句长、标点结尾率和词数保留 |
| `quality_bench.mts` | 用引擎的提示词、解析器和校验规则做翻译质量抽样（305 行，6 类内容） |
| `engine_watch.py` | 创建单个节目并跟踪它的字幕和翻译时间线 |
| `build_matrix.py`、`run_matrix.py`、`matrix.json` | 31 个真实节目同时导入的测试矩阵。进度写入 `<结果>.state.json`，可以用 `--resume` 接着观察同一批节目 |
| `matrix_report.py` | 把矩阵结果整理成测试报告里的表格和汇总 |
| `fault_tests.py` | 故障注入：伪造/重复 Webhook、Run ID 丢失、DO 崩溃、通道丢失、模型 503、字幕修订、预算耗尽、删除后重新导入 |
| `usage.sh` | 查询账户当天的 DO（行读写、请求数、时长）、D1 和 Workers 用量（Free 计划额度是全账户共享的） |
| `gate_requests.sh` | 最近 N 分钟各 DO 命名空间的请求数，用来确认 Gate 没有被轮询 |

运行方式：

```bash
python3 run_matrix.py matrix.json results.json 28            # 观察 28 分钟
python3 run_matrix.py matrix.json results.json 28 --resume   # 接着观察
python3 matrix_report.py results.json
tsx quality_bench.mts 1800 8 quality.json
```

大规模测试前先跑 `usage.sh`：账户里其他应用也在用同一份 DO 额度。
