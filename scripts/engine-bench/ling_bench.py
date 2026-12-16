"""Concurrency / batch-size benchmark for the Ling provider through the deployed
Pages endpoint (/api/ai/translate-podcast, SSE). Pages holds LING_API_KEY, so the
key is never needed locally. Requests use cacheable=false so edge cache hits do
not inflate the numbers.

Usage: python3 ling_bench.py <model> <chars_per_batch> <concurrency> <requests> <corpus.json> [--out f] [--offset n]
"""
import json
import sys
import threading
import time
import urllib.request

BASE = "https://daily-listening-e7k.pages.dev"
MINUTE_BUDGET = 54  # endpoint allows 60 requests / minute / IP
_slot_lock = threading.Lock()
_slot = {"minute": 0, "count": 0}
_start_lock = threading.Lock()
_last_start = [0.0]
START_INTERVAL = 0.0  # seconds between request starts (0 = burst)


def pace():
    if START_INTERVAL:
        with _start_lock:
            wait = _last_start[0] + START_INTERVAL - time.time()
            if wait > 0:
                time.sleep(wait)
            _last_start[0] = time.time()
    while True:
        with _slot_lock:
            minute = int(time.time() // 60)
            if _slot["minute"] != minute:
                _slot["minute"], _slot["count"] = minute, 0
            if _slot["count"] < MINUTE_BUDGET:
                _slot["count"] += 1
                return
        time.sleep(0.5)


def batches(sentences, chars, count, offset):
    out, cur, size = [], [], 0
    for s in sentences[offset:]:
        if cur and size + len(s["en"]) > chars:
            out.append(cur)
            cur, size = [], 0
            if len(out) >= count:
                break
        cur.append(s)
        size += len(s["en"])
    if cur and len(out) < count:
        out.append(cur)
    return out


def run_one(model, title, batch, before, after, t0):
    pace()
    body = json.dumps({
        "title": title, "stream": True, "cacheable": False, "includeKeywords": False,
        "sentences": [{"i": s["i"], "start": s["start"], "end": s["end"], "en": s["en"]} for s in batch],
        "contextBefore": [{"i": s["i"], "en": s["en"]} for s in before],
        "contextAfter": [{"i": s["i"], "en": s["en"]} for s in after],
    }).encode()
    headers = {"Content-Type": "application/json", "Accept": "text/event-stream", "User-Agent": "Mozilla/5.0 bench"}
    if model != "legacy":
        headers["X-DTL-AI-Profile"] = f"ling:{model}"
    req = urllib.request.Request(f"{BASE}/api/ai/translate-podcast", data=body, headers=headers, method="POST")
    started = time.time()
    rec = {"t": round(started - t0, 2), "n": len(batch), "chars": sum(len(s["en"]) for s in batch),
           "ttfs": None, "total": None, "ok": 0, "error": None, "missing": None, "status": None}
    zh = {}
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            rec["status"] = resp.status
            event = None
            for raw in resp:
                line = raw.decode("utf-8", "replace").rstrip("\n")
                if line.startswith("event:"):
                    event = line[6:].strip()
                elif line.startswith("data:"):
                    data = json.loads(line[5:])
                    if event == "sentence":
                        if rec["ttfs"] is None:
                            rec["ttfs"] = round(time.time() - started, 2)
                        rec["ok"] += 1
                        zh[data["i"]] = data["zh"]
                    elif event == "error":
                        rec["error"] = data.get("code")
                    elif event == "done":
                        rec["missing"] = len(data.get("missingIds") or [])
    except urllib.error.HTTPError as err:
        rec["status"] = err.code
        rec["error"] = f"http_{err.code}"
    except Exception as err:  # noqa: BLE001
        rec["error"] = type(err).__name__
    rec["total"] = round(time.time() - started, 2)
    return rec, zh


def main():
    model, chars, conc, nreq, corpus = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
    out = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else None
    offset = int(sys.argv[sys.argv.index("--offset") + 1]) if "--offset" in sys.argv else 0
    global START_INTERVAL
    if "--rps" in sys.argv:
        START_INTERVAL = 1 / float(sys.argv[sys.argv.index("--rps") + 1])
    data = {"title": "", "sentences": []}
    for path in corpus.split(","):
        part = json.load(open(path))
        base = len(data["sentences"])
        data["title"] = data["title"] or part["title"]
        data["sentences"].extend({**s, "i": base + k} for k, s in enumerate(part["sentences"]))
    sentences = data["sentences"]
    work = batches(sentences, chars, nreq, offset)
    index = {s["i"]: k for k, s in enumerate(sentences)}
    results, translations = [], {}
    lock = threading.Lock()
    t0 = time.time()
    queue = list(work)

    def lane():
        while True:
            with lock:
                if not queue:
                    return
                batch = queue.pop(0)
            k0, k1 = index[batch[0]["i"]], index[batch[-1]["i"]]
            rec, zh = run_one(model, data["title"], batch, sentences[max(0, k0 - 2):k0], sentences[k1 + 1:k1 + 3], t0)
            with lock:
                results.append(rec)
                translations.update(zh)

    threads = [threading.Thread(target=lane) for _ in range(conc)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    wall = time.time() - t0
    ok = sum(r["ok"] for r in results)
    chars_ok = sum(r["chars"] for r in results if r["ok"] == r["n"])
    ttfs = sorted(r["ttfs"] for r in results if r["ttfs"] is not None)
    totals = sorted(r["total"] for r in results if r["ok"])
    pct = lambda arr, p: arr[min(len(arr) - 1, int(len(arr) * p))] if arr else None  # noqa: E731
    summary = {
        "model": model, "chars": chars, "conc": conc, "requests": len(results), "wall": round(wall, 1),
        "sentences": sum(r["n"] for r in results), "translated": ok,
        "errors": {e: sum(1 for r in results if r["error"] == e) for e in {r["error"] for r in results if r["error"]}},
        "ttfs_p50": pct(ttfs, 0.5), "ttfs_p95": pct(ttfs, 0.95), "req_p50": pct(totals, 0.5), "req_p95": pct(totals, 0.95),
        "sent_per_s": round(ok / wall, 2), "chars_per_s": round(sum(r["chars"] for r in results) * (ok / max(1, sum(r["n"] for r in results))) / wall, 1),
        "complete_batch_chars_per_s": round(chars_ok / wall, 1),
    }
    print(json.dumps(summary, ensure_ascii=False), flush=True)
    if out:
        json.dump({"summary": summary, "requests": results,
                   "translations": {str(k): v for k, v in translations.items()}}, open(out, "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
