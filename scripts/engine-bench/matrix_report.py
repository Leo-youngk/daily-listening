"""Turn run_matrix.py output into the markdown tables used in docs/engine/test-report.md.

Usage: python3 matrix_report.py matrix_results.json [more_results.json ...]
Several result files (for example two halves of the matrix) are merged in order.
"""
import json
import statistics
import sys


def pct(values, q):
    values = sorted(v for v in values if v is not None)
    if not values:
        return None
    k = max(0, min(len(values) - 1, round(q * (len(values) - 1))))
    return values[k]


def fmt(v, unit="s"):
    if v is None:
        return "—"
    if unit == "s":
        return f"{v:.1f} s" if v < 120 else f"{v / 60:.1f} min"
    return str(v)


def main():
    results, walls = [], []
    for path in sys.argv[1:]:
        data = json.load(open(path))
        results.extend(data["results"])
        walls.append(data.get("wallMin"))
    print(f"Episodes: {len(results)}; wall minutes per run: {walls}\n")
    print("| # | 类别 | 节目 | 时长 | 字幕状态 | 来源 | 英文出现 | 首条中文 | 全部完成 | 译文 | 覆盖率 | 峰值在途 | 429 | 备用模型请求 | AI 费用 |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for k, r in enumerate(results):
        media = r.get("durationMedia") or 0
        translated = f"{r.get('translated')}/{r.get('total')}" if r.get("total") else "—"
        status = r.get("captions") or r.get("error", {}).get("error", "error")
        if r.get("captionDetail"):
            status += f" ({r['captionDetail']})"
        coverage = "—" if r.get("coverage") is None else f"{r['coverage']:.3f}"
        print(f"| {k} | {r['category']} | {r['label']} | {round(media / 60)} min | {status} | {r.get('source') or '—'} | "
              f"{fmt(r.get('captions_s'))} | {fmt(r.get('first_zh_s'))} | {fmt(r.get('done_s'))} | {translated} | "
              f"{coverage} | {r.get('peakInflight') or '—'} | "
              f"{r.get('rateLimited') or 0} | {r.get('fallbackRequests') or 0} | ${r.get('aiUsd') or 0:.4f} |")

    fresh = [r for r in results if r["category"] != "重复导入"]
    with_captions = [r for r in fresh if r.get("total")]
    print("\nAggregates (fresh imports only, excluding re-imports):")
    for key, name in (("captions_s", "英文出现"), ("first_zh_s", "首条中文"), ("done_s", "全部完成")):
        vals = [r.get(key) for r in with_captions]
        print(f"- {name}: P50 {fmt(pct(vals, 0.5))}, P95 {fmt(pct(vals, 0.95))}, max {fmt(pct(vals, 1.0))} (n={sum(v is not None for v in vals)})")
    done = [r for r in with_captions if r.get("translation") == "complete"]
    print(f"- 翻译完成: {len(done)}/{len(with_captions)} 个有字幕的节目")
    lines = sum(r.get("total") or 0 for r in with_captions)
    translated = sum(r.get("translated") or 0 for r in with_captions)
    print(f"- 句子: {translated}/{lines} 已翻译")
    print(f"- AI 费用合计: ${sum(r.get('aiUsd') or 0 for r in results):.4f}; tokens in {sum(r.get('tokensIn') or 0 for r in results)}, "
          f"out {sum(r.get('tokensOut') or 0 for r in results)}; 请求 {sum(r.get('requests') or 0 for r in results)}, "
          f"其中备用模型 {sum(r.get('fallbackRequests') or 0 for r in results)}")
    print(f"- 429 合计: {sum(r.get('rateLimited') or 0 for r in results)}; ASR 秒数合计: {sum(r.get('asrSec') or 0 for r in results):.0f}")
    by_source = {}
    for r in fresh:
        by_source.setdefault(r.get("source") or r.get("captions") or "none", []).append(r["label"])
    print("- 来源分布: " + "; ".join(f"{k} {len(v)}" for k, v in sorted(by_source.items())))
    long = [r for r in with_captions if (r.get("durationMedia") or 0) >= 7200]
    if long:
        rates = []
        for r in long:
            if r.get("done_s"):
                rates.append((r.get("durationMedia") or 0) / r["done_s"])
        if rates:
            print(f"- 长节目（≥120 分钟，{len(long)} 个）: 处理速度 = 节目时长 / 完成时间，中位数 {statistics.median(rates):.0f}×")


if __name__ == "__main__":
    main()
