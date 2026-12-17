"""Create an engine episode and follow it until done (or timeout), measuring
caption and translation latency.

Usage: python3 engine_watch.py <youtube:VIDEO|podcast:AUDIO_URL[|FEED|TRANSCRIPT]> [timeout_s] [--playhead t] [--base URL]
"""
import json
import os
import sys
import time
import urllib.request

BASE = os.environ.get("ENGINE_BASE", "https://daily-listening-engine.if5v.workers.dev")
ADMIN = os.environ.get("ENGINE_ADMIN_TOKEN", "")
UA = {"User-Agent": "Mozilla/5.0 bench", "Content-Type": "application/json", "X-DTL-Device": "bench-device-0001"}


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
        return {"error": f"http_{e.code}", "body": e.read()[:300].decode("utf-8", "replace")}


def main():
    spec = sys.argv[1]
    limit = float(sys.argv[2]) if len(sys.argv) > 2 and not sys.argv[2].startswith("--") else 900
    playhead = float(sys.argv[sys.argv.index("--playhead") + 1]) if "--playhead" in sys.argv else None
    kind, value = spec.split(":", 1)
    if kind == "youtube":
        body = {"kind": "youtube", "videoId": value}
    else:
        parts = value.split("|")
        body = {"kind": "podcast", "audioUrl": parts[0]}
        if len(parts) > 1 and parts[1]:
            body["feedUrl"] = parts[1]
        if len(parts) > 2 and parts[2]:
            body["transcriptUrl"] = parts[2]
    t0 = time.time()
    state = call("POST", "/v1/episodes", body)
    if "error" in state:
        print(json.dumps(state))
        return
    eid = state["episodeId"]
    marks = {"create_ms": round((time.time() - t0) * 1000)}
    seq, rev, translated = 0, None, {}
    cues = {}
    last_print = 0
    if playhead is not None:
        st = call("POST", f"/v1/episodes/{eid}/playhead", {"t": playhead, "since": 0})
    while time.time() - t0 < limit:
        st = call("GET", f"/v1/episodes/{eid}/state?since={seq}" + (f"&rev={rev}" if rev else ""))
        if "error" in st:
            print("state error", st)
            time.sleep(2)
            continue
        if st.get("cues") is not None:
            cues = {c["id"]: c for c in st["cues"]}
        if st.get("cueDelta"):
            for c in st["cueDelta"]["added"]:
                cues[c["id"]] = c
            for i in st["cueDelta"]["removed"]:
                cues.pop(i, None)
        rev = st.get("revision") or rev
        for t in st.get("translations", []):
            translated[t["id"]] = t["zh"]
        seq = st.get("seq", seq)
        p = st["progress"]
        now = time.time() - t0
        if cues and "captions_s" not in marks:
            marks["captions_s"] = round(now, 2)
        if translated and "first_zh_s" not in marks:
            marks["first_zh_s"] = round(now, 2)
        if now - last_print > 10:
            last_print = now
            print(f"  t={now:6.1f}s captions={p['captions']}({p.get('captionDetail')}) cues={st['cueCount']} "
                  f"zh={p['translated']}/{p['total']} {p['translation']} cov={(st.get('coverage') or {}).get('ratio')}", flush=True)
        if p["translation"] == "complete" or p["captions"] in ("no_captions", "unavailable", "failed") and not st["cueCount"]:
            marks["done_s"] = round(now, 2)
            break
        time.sleep(1.5 if p["translated"] < 20 else 4)
    debug = call("GET", f"/v1/admin/episodes/{eid}/debug", admin=True)
    ids_in_rev = set(cues)
    summary = {
        "episodeId": eid, **marks, "status": st["progress"], "source": st.get("source"),
        "durationSec": st.get("durationSec"), "coverage": (st.get("coverage") or {}).get("ratio"),
        "missing": (st.get("coverage") or {}).get("missing"),
        "cues": len(cues), "translated_in_rev": sum(1 for k in translated if k in ids_in_rev),
        "costs": debug.get("costs"), "metrics": debug.get("metrics"),
        "jobs": [(j["id"], j["status"], j.get("error")) for j in debug.get("jobs", [])],
        "repairs": debug.get("repairs"), "fails": debug.get("fails"),
    }
    print(json.dumps(summary, ensure_ascii=False))
    out = os.environ.get("ENGINE_OUT")
    if out:
        json.dump({"summary": summary, "cues": list(cues.values()), "zh": translated}, open(out, "w"), ensure_ascii=False)


if __name__ == "__main__":
    main()
