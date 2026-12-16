"""Run the real-episode matrix concurrently against the deployed engine.

All episodes are created at (almost) the same time, so this also exercises the
global provider gate and fairness across episodes. Records per episode:
caption latency, first Chinese line, completion time, source, coverage,
retries, peak concurrency, costs.
Usage: python3 run_matrix.py matrix.json results.json [timeout_min] [--only i,j]
"""
import concurrent.futures as cf
import json
import os
import sys
import threading
import time
import urllib.request

BASE = os.environ.get("ENGINE_BASE", "https://daily-listening-engine.if5v.workers.dev")
ADMIN = os.environ["ENGINE_ADMIN_TOKEN"]
UA = {"User-Agent": "Mozilla/5.0 matrix", "Content-Type": "application/json", "X-DTL-Device": "matrix-device-0001"}
lock = threading.Lock()


def call(method, path, body=None, admin=False, timeout=60):
    headers = dict(UA)
    if admin:
        headers["Authorization"] = f"Bearer {ADMIN}"
    req = urllib.request.Request(BASE + path, method=method, headers=headers,
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"error": f"http_{e.code}", "body": e.read()[:200].decode("utf-8", "replace")}
    except Exception as e:  # noqa: BLE001
        return {"error": type(e).__name__}


def final(p, cue_count):
    if p["captions"] in ("no_captions", "failed") or (p["captions"] == "unavailable" and not cue_count):
        return True
    return p["translation"] == "complete"


def follow(entry, t_start, deadline):
    t0 = time.time()
    state = call("POST", "/v1/episodes", entry["body"])
    rec = {"label": entry["label"], "category": entry["category"], "durationMedia": entry["duration"], "note": entry.get("note", ""),
           "create_ms": round((time.time() - t0) * 1000), "startOffset": round(t0 - t_start, 1)}
    if "error" in state:
        rec["error"] = state
        return rec
    eid = state["episodeId"]
    rec["episodeId"] = eid
    seq, rev, cues, got = 0, None, 0, set()
    while time.time() < deadline:
        st = call("GET", f"/v1/episodes/{eid}/state?since={seq}" + (f"&rev={rev}" if rev else ""))
        if "error" in st:
            time.sleep(5)
            continue
        if st.get("cues") is not None:
            cues = len(st["cues"])
        elif st.get("cueDelta"):
            cues = st["cueCount"]
        rev = st.get("revision") or rev
        seq = st.get("seq", seq)
        for t in st.get("translations", []):
            got.add(t["id"])
        now = time.time() - t0
        p = st["progress"]
        if st["cueCount"] and "captions_s" not in rec:
            rec["captions_s"] = round(now, 1)
        if got and "first_zh_s" not in rec:
            rec["first_zh_s"] = round(now, 1)
        if final(p, st["cueCount"]):
            rec["done_s"] = round(now, 1)
            break
        time.sleep(2 if now < 60 else 8)
    st = call("GET", f"/v1/episodes/{eid}/state?since=0")
    dbg = call("GET", f"/v1/admin/episodes/{eid}/debug", admin=True)
    p = st.get("progress", {})
    cov = st.get("coverage") or {}
    m = dbg.get("metrics") or {}
    costs = dbg.get("costs") or {}
    rec.update({
        "captions": p.get("captions"), "captionDetail": p.get("captionDetail"), "translation": p.get("translation"),
        "translated": p.get("translated"), "total": p.get("total"), "coverage": cov.get("ratio"), "missing": cov.get("missing"),
        "source": st.get("source"), "native": m.get("nativeOutcome"), "nativeMs": m.get("nativeMs"),
        "peakInflight": m.get("peakInflight"), "batches": m.get("batches"), "rateLimited": m.get("err_rate_limit", 0),
        "errors": {k: v for k, v in m.items() if k.startswith("err_")},
        "apifyUsd": round(costs.get("apifyUsd", 0), 5), "aiUsd": round(costs.get("aiUsd", 0), 5),
        "tokensIn": int(costs.get("ling:in", 0) + costs.get("workers-ai:in", 0)),
        "tokensOut": int(costs.get("ling:out", 0) + costs.get("workers-ai:out", 0)),
        "requests": int(costs.get("ling:requests", 0) + costs.get("workers-ai:requests", 0)),
        "fallbackRequests": int(costs.get("workers-ai:requests", 0)), "asrSec": round(costs.get("asrSec", 0), 1),
        "jobs": [(j["id"], j["status"], j.get("error")) for j in dbg.get("jobs", [])],
        "fails": dbg.get("fails"), "repairs": dbg.get("repairs"),
    })
    with lock:
        print(json.dumps({k: rec.get(k) for k in ["label", "captions", "translation", "translated", "total", "captions_s", "first_zh_s", "done_s", "source"]}, ensure_ascii=False), flush=True)
    return rec


def main():
    matrix = json.load(open(sys.argv[1]))
    out = sys.argv[2]
    timeout_min = float(sys.argv[3]) if len(sys.argv) > 3 and not sys.argv[3].startswith("--") else 60
    if "--only" in sys.argv:
        keep = {int(x) for x in sys.argv[sys.argv.index("--only") + 1].split(",")}
        matrix = [m for k, m in enumerate(matrix) if k in keep]
    t_start = time.time()
    deadline = t_start + timeout_min * 60
    with cf.ThreadPoolExecutor(max_workers=len(matrix)) as pool:
        futures = []
        for k, entry in enumerate(matrix):
            futures.append(pool.submit(follow, entry, t_start, deadline))
            time.sleep(0.4)
        results = [f.result() for f in futures]
    json.dump({"startedAt": t_start, "wallMin": round((time.time() - t_start) / 60, 1), "results": results},
              open(out, "w"), ensure_ascii=False, indent=1)
    print("wall minutes", round((time.time() - t_start) / 60, 1))


if __name__ == "__main__":
    main()
