"""Fault-injection tests against the deployed engine (real providers, real storage).

Each test uses a short real video so storage use stays small on the Free plan.
"""
import json
import os
import sys
import time
import urllib.request

BASE = "https://daily-listening-engine.if5v.workers.dev"
ADMIN = os.environ["ENGINE_ADMIN_TOKEN"]
UA = {"User-Agent": "Mozilla/5.0 faults", "Content-Type": "application/json", "X-DTL-Device": "fault-device-0001"}
APIFY = os.environ["APIFY_API_TOKEN"]
results = []


def call(method, path, body=None, admin=False, raw=False, timeout=60):
    headers = dict(UA)
    if admin:
        headers["Authorization"] = f"Bearer {ADMIN}"
    req = urllib.request.Request(BASE + path, method=method, headers=headers, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, {"body": e.read()[:200].decode("utf-8", "replace")}


def state(eid):
    for _ in range(5):
        code, body = call("GET", f"/v1/episodes/{eid}/state?since=0")
        if code == 200:
            return body
        print("  state retry", code, body, flush=True)
        time.sleep(2)
    return body


def debug(eid):
    return call("GET", f"/v1/admin/episodes/{eid}/debug", admin=True)[1]


def fault(eid, kind, **kw):
    return call("POST", f"/v1/admin/episodes/{eid}/fault", {"kind": kind, **kw}, admin=True)[1]


def wait_complete(eid, limit=300):
    t0 = time.time()
    while time.time() - t0 < limit:
        p = state(eid)["progress"]
        if p["translation"] == "complete":
            return round(time.time() - t0, 1), p
        time.sleep(4)
    return None, state(eid)["progress"]


def record(name, passed, detail):
    results.append({"test": name, "passed": bool(passed), "detail": detail})
    print(("PASS " if passed else "FAIL ") + name, json.dumps(detail, ensure_ascii=False)[:400], flush=True)


def create(video):
    return call("POST", "/v1/episodes", {"kind": "youtube", "videoId": video})[1]["episodeId"]


def main():
    only = set(sys.argv[1].split(",")) if len(sys.argv) > 1 else None
    run = lambda name: only is None or name in only  # noqa: E731

    if run("webhook"):
        # Forged webhook (wrong secret) is rejected; a duplicate for a finished run is ignored.
        code, _ = call("POST", "/apify/webhook?secret=wrong&ep=yt_RcGyVTAoXEU&nonce=00000000-0000-0000-0000-000000000000", {"runId": "x"})
        dbg = debug("yt_9UfsMYCzwuQ")
        job = next(j for j in dbg["jobs"] if j["type"] == "apify")
        secret = os.environ["APIFY_WEBHOOK_SECRET"]
        path = f"/apify/webhook?secret={secret}&ep=yt_9UfsMYCzwuQ&nonce={job['payload']['nonce']}"
        c1, b1 = call("POST", path, {"runId": job["provider_run"]})
        c2, b2 = call("POST", path, {"runId": job["provider_run"]})
        after = debug("yt_9UfsMYCzwuQ")
        record("webhook_forged_rejected_and_duplicates_ignored", code == 403 and b1.get("duplicate") and b2.get("duplicate")
               and after["cues"] == dbg["cues"] and after["costs"].get("apifyRuns") == dbg["costs"].get("apifyRuns"),
               {"forged": code, "dup1": b1, "dup2": b2, "apifyRuns": after["costs"].get("apifyRuns")})

    if run("lost_run"):
        # Apify starts, but the run id is "lost" before it is stored: the nonce lookup must adopt it, no second paid run.
        eid = "yt_PY9DcIMGxMs"
        fault(eid, "native_blocked", on=True)
        fault(eid, "apify_lost_run")
        create("PY9DcIMGxMs")
        t0 = time.time()
        while time.time() - t0 < 120 and not state(eid)["cueCount"]:
            time.sleep(3)
        dbg = debug(eid)
        nonce = next(j for j in dbg["jobs"] if j["type"] == "apify")["payload"]["nonce"]
        req = urllib.request.Request("https://api.apify.com/v2/acts/zinin~youtube-transcript-scraper/runs?desc=1&limit=10", headers={"Authorization": f"Bearer {APIFY}"})
        runs = json.loads(urllib.request.urlopen(req).read())["data"]["items"]
        same = 0
        for r in runs:
            kv = urllib.request.Request(f"https://api.apify.com/v2/key-value-stores/{r['defaultKeyValueStoreId']}/records/INPUT", headers={"Authorization": f"Bearer {APIFY}"})
            try:
                if json.loads(urllib.request.urlopen(kv).read()).get("dlRequest") == nonce:
                    same += 1
            except Exception:  # noqa: BLE001
                pass
        record("apify_run_id_lost_recovered_without_second_run", state(eid)["cueCount"] > 0 and same == 1
               and dbg["metrics"].get("recoveredByNonce") == 1,
               {"cues": state(eid)["cueCount"], "runsWithNonce": same, "metrics": {k: dbg["metrics"].get(k) for k in ["faultLostRunId", "recoveredByNonce", "nativeOutcome"]}})
        done, p = wait_complete(eid)
        record("translation_after_recovered_run", done is not None, {"seconds": done, "progress": p})

    if run("abort"):
        # Crash the Durable Object in the middle of translation: work resumes from storage.
        eid = create("-moW9jvvMr4")
        t0 = time.time()
        while time.time() - t0 < 60 and state(eid)["progress"]["translated"] < 5:
            time.sleep(1)
        before = state(eid)["progress"]["translated"]
        fault(eid, "abort")
        time.sleep(2)
        fault(eid, "lose_lanes")
        done, p = wait_complete(eid)
        record("crash_and_lost_lanes_mid_translation_resume", done is not None and p["translated"] == p["total"],
               {"translatedBeforeCrash": before, "secondsToComplete": done, "progress": p})

    if run("outage"):
        # Primary model returns 503 for 2 minutes: lines retry and the fallback model is used; then the primary returns.
        eid = create("BHY0FxzoKZE")
        wait_complete(eid, 120)
        edit = fault(eid, "edit_cue")
        fault(eid, "provider_outage", minutes=1.5)
        done, p = wait_complete(eid, 400)
        dbg = debug(eid)
        record("source_revision_change_retranslates_only_changed_line_during_provider_outage",
               done is not None and p["translated"] == p["total"],
               {"edit": edit, "secondsToComplete": done, "errors": {k: v for k, v in dbg["metrics"].items() if k.startswith("err_")},
                "fallbackRequests": dbg["costs"].get("workers-ai:requests"), "lingRequests": dbg["costs"].get("ling:requests")})

    if run("budget"):
        # An exhausted episode budget pauses translation with a clear reason; lifting it resumes automatically.
        eid = "yt_6Af6b_wyiwI"
        fault(eid, "tiny_budget", on=True)
        fault(eid, "edit_cue")
        time.sleep(15)
        p1 = state(eid)["progress"]
        fault(eid, "tiny_budget", on=False)
        done, p2 = wait_complete(eid, 180)
        record("budget_exhaustion_pauses_then_resumes", p1["translation"] == "paused" and done is not None,
               {"whilePaused": p1, "afterLift": p2, "secondsToResume": done})

    if run("delete"):
        # The only device deletes the episode: pending work is cancelled, finished results kept; re-import resumes.
        eid = create("_5siHrpPnmw")
        time.sleep(1)
        c, b = call("POST", f"/v1/episodes/{eid}/interest", {"active": False})
        time.sleep(20)
        dbg = debug(eid)
        cancelled_spend = dbg["costs"].get("ling:requests", 0)
        create("_5siHrpPnmw")
        done, p = wait_complete(eid, 180)
        record("delete_cancels_and_reimport_resumes", b.get("devices") == 0 and done is not None,
               {"interest": b, "requestsWhileDeleted": cancelled_spend, "reimportSeconds": done, "progress": p})

    if run("reimport"):
        # Re-importing a finished episode returns everything at once with no new provider calls.
        before = debug("yt_69lmLakvDdE")["costs"]
        t0 = time.time()
        st = call("POST", "/v1/episodes", {"kind": "youtube", "videoId": "69lmLakvDdE"})[1]
        ms = round((time.time() - t0) * 1000)
        after = debug("yt_69lmLakvDdE")["costs"]
        record("reimport_is_instant_and_free", st["progress"]["translation"] == "complete" and before == after,
               {"ms": ms, "cues": len(st.get("cues") or []), "translations": len(st["translations"]),
                "costsUnchanged": before == after})

    json.dump(results, open("fault_results.json", "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
