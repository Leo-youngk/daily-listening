"""Real Apify actor comparison harness (cost-capped).

Each run is started with maxTotalChargeUsd, polled until terminal, then the full
dataset is read with pagination. Output rows are normalized into cues and scored
independently of the actor's own SUCCEEDED status.

Usage:
  python3 apify_bench.py <label> <actor> <cap_usd> <videoId,videoId,...> [--out file]
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request

TOKEN = os.environ["APIFY_API_TOKEN"]
API = "https://api.apify.com/v2"


def call(method: str, path: str, body=None, query=None, timeout=60):
    q = dict(query or {})
    url = f"{API}{path}" + ("?" + urllib.parse.urlencode(q) if q else "")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else None, dict(resp.headers)


def actor_input(actor: str, ids: list[str]) -> dict:
    urls = [f"https://www.youtube.com/watch?v={v}" for v in ids]
    if actor.startswith("zinin"):
        return {"videos": urls, "language": "en", "anyLanguageFallback": False, "includeSegments": True}
    if actor.startswith("steady-scrape"):
        return {"videos": urls, "language": "en", "includeSegments": True}
    if actor.startswith("apizy"):
        return {"videoUrls": urls, "includeTimestamps": True}
    if actor.startswith("baezautomations"):
        return {"videoUrls": urls, "preferredLanguage": "en", "includeTimestamps": True, "maxVideos": len(urls)}
    if actor.startswith("codespace"):
        return {"urls": urls, "languages": ["en"], "anyLanguageFallback": False, "captionType": "any",
                "includeTimestamps": True, "aiFallback": False, "includeFailedVideos": True,
                "maxVideos": len(urls), "maxConcurrency": 10}
    raise SystemExit(f"unknown actor {actor}")


def video_id_of(item: dict) -> str | None:
    for key in ("videoId", "video_id", "id"):
        v = item.get(key)
        if isinstance(v, str) and len(v) == 11:
            return v
    for key in ("url", "videoUrl", "inputUrl", "input", "video_url", "link"):
        v = item.get(key)
        if isinstance(v, str) and "v=" in v:
            return v.split("v=")[1][:11]
        if isinstance(v, str) and "youtu.be/" in v:
            return v.split("youtu.be/")[1][:11]
    return None


def segments_of(item: dict) -> list:
    for key in ("segments", "transcript", "captions", "data", "items", "timestamps"):
        v = item.get(key)
        if isinstance(v, list) and v and isinstance(v[0], dict):
            return v
    return []


def to_seconds(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        try:
            return float(v)
        except ValueError:
            parts = v.replace(",", ".").split(":")
            try:
                total = 0.0
                for p in parts:
                    total = total * 60 + float(p)
                return total
            except ValueError:
                return None
    return None


def cues_of(item: dict) -> list[tuple[float, float, str]]:
    out = []
    for seg in segments_of(item):
        text = seg.get("text") or seg.get("snippet") or seg.get("content") or ""
        start = None
        for k in ("start", "startSec", "start_seconds", "offset", "startMs", "tStartMs", "startTime"):
            if k in seg:
                start = to_seconds(seg[k])
                if k.endswith("Ms") and start is not None:
                    start /= 1000
                break
        dur = None
        for k in ("duration", "dur", "durationSec", "durationMs", "dDurationMs"):
            if k in seg:
                dur = to_seconds(seg[k])
                if k.endswith("Ms") and dur is not None:
                    dur /= 1000
                break
        end = None
        for k in ("end", "endSec", "endTime", "endMs"):
            if k in seg:
                end = to_seconds(seg[k])
                if k.endswith("Ms") and end is not None:
                    end /= 1000
                break
        if start is None:
            continue
        if end is None:
            end = start + (dur if dur is not None else 2.0)
        out.append((start, end, str(text)))
    return out


def summarize(cues, duration):
    if not cues:
        return {"cues": 0}
    cues = sorted(cues)
    gaps = []
    prev_end = 0.0
    for s, e, _ in cues:
        if s - prev_end > 30:
            gaps.append([round(prev_end), round(s)])
        prev_end = max(prev_end, e)
    tail = (duration or 0) - prev_end
    words = sum(len(t.split()) for _, _, t in cues)
    return {
        "cues": len(cues), "first": round(cues[0][0], 2), "lastEnd": round(prev_end, 2),
        "tailGapSec": round(tail, 1) if duration else None, "gaps>30s": gaps[:12], "words": words,
        "wpm": round(words / max(1, prev_end - cues[0][0]) * 60, 1),
    }


def main():
    label, actor, cap, ids = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4].split(",")
    out = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else f"apify_{label}.json"
    durations = {}
    if os.path.exists("durations.json"):
        durations = json.load(open("durations.json"))
    t0 = time.time()
    run, _ = call("POST", f"/acts/{actor}/runs", actor_input(actor, ids), {"maxTotalChargeUsd": cap, "timeout": 900})
    run = run["data"]
    run_id, ds = run["id"], run["defaultDatasetId"]
    print(f"[{label}] run {run_id} dataset {ds}", flush=True)
    while True:
        info, _ = call("GET", f"/actor-runs/{run_id}", query={"waitForFinish": 60}, timeout=90)
        info = info["data"]
        if info["status"] not in ("READY", "RUNNING"):
            break
    wall = time.time() - t0
    items = []
    offset = 0
    while True:
        page, headers = call("GET", f"/datasets/{ds}/items", query={"offset": offset, "limit": 50, "clean": 1}, timeout=120)
        items.extend(page)
        total = int(headers.get("X-Apify-Pagination-Total") or headers.get("x-apify-pagination-total") or 0)
        offset += len(page)
        if not page or offset >= total:
            break
    per_video = {}
    for item in items:
        vid = video_id_of(item)
        cues = cues_of(item)
        summary = summarize(cues, durations.get(vid))
        meta = {k: item.get(k) for k in ("status", "error", "language", "languageCode", "isGenerated", "isAutoGenerated",
                                          "captionType", "kind", "trackKind", "duration", "lengthSeconds", "title", "reason",
                                          "transcriptSource", "source", "message") if k in item}
        per_video.setdefault(vid or "?", []).append({**summary, **meta, "keys": sorted(item.keys())[:30]})
    result = {
        "label": label, "actor": actor, "runId": run_id, "datasetId": ds, "status": info["status"],
        "wallSec": round(wall, 1),
        "runSec": info.get("stats", {}).get("runTimeSecs"),
        "startedAt": info.get("startedAt"), "finishedAt": info.get("finishedAt"),
        "usageTotalUsd": info.get("usageTotalUsd"),
        "chargedEventCounts": info.get("chargedEventCounts"),
        "pricingModel": (info.get("pricingInfo") or {}).get("pricingModel"),
        "computeUnits": info.get("stats", {}).get("computeUnits"),
        "videos": per_video, "itemCount": len(items),
    }
    json.dump(result, open(out, "w"), ensure_ascii=False, indent=1)
    json.dump(items, open(out.replace(".json", ".items.json"), "w"), ensure_ascii=False)
    print(json.dumps({k: v for k, v in result.items() if k != "videos"}, ensure_ascii=False), flush=True)
    for vid, rows in per_video.items():
        for r in rows:
            print(" ", vid, json.dumps({k: v for k, v in r.items() if k != "keys"}, ensure_ascii=False)[:600], flush=True)


if __name__ == "__main__":
    main()
