"""Baseline: measure the currently deployed /api/youtube/import on real videos.

Usage: python3 baseline_import.py <out.json> <videoId> [<videoId> ...]
Records latency, cue count, caption source, coverage and partial flags.
"""
import json
import sys
import time
import urllib.request

BASE = "https://daily-listening-e7k.pages.dev"


def fetch(video_id: str, repair: bool = False) -> dict:
    url = f"{BASE}/api/youtube/import?url=https://www.youtube.com/watch?v={video_id}" + ("&repair=1" if repair else "")
    started = time.time()
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) bench"})
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            body = json.loads(resp.read())
            status = resp.status
            cache = resp.headers.get("cf-cache-status")
    except urllib.error.HTTPError as err:
        body = {"error": err.read().decode()[:200]}
        status = err.code
        cache = None
    except Exception as err:  # noqa: BLE001
        body = {"error": str(err)}
        status = 0
        cache = None
    elapsed = time.time() - started
    sentences = body.get("sentences") or []
    cov = body.get("captionCoverage") or {}
    return {
        "videoId": video_id,
        "repair": repair,
        "status": status,
        "ms": round(elapsed * 1000),
        "cache": cache,
        "duration": body.get("duration"),
        "cues": len(sentences),
        "firstStart": sentences[0]["start"] if sentences else None,
        "lastEnd": sentences[-1]["end"] if sentences else None,
        "source": body.get("captionSource"),
        "partial": bool(body.get("transcriptPartial")),
        "issue": body.get("captionIssue"),
        "coverageState": cov.get("state"),
        "contiguousEndSec": cov.get("contiguousEndSec"),
        "error": body.get("error"),
    }


def main() -> None:
    out = sys.argv[1]
    ids = sys.argv[2:]
    rows = []
    for vid in ids:
        row = fetch(vid)
        print(json.dumps(row, ensure_ascii=False), flush=True)
        rows.append(row)
        if row["partial"] or not row["cues"]:
            repaired = fetch(vid, repair=True)
            print(json.dumps(repaired, ensure_ascii=False), flush=True)
            rows.append(repaired)
    with open(out, "w") as fh:
        json.dump(rows, fh, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
