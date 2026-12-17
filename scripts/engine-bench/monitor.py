"""Watch account-wide Free-plan usage while the matrix runs; pull the brake before the account is blocked.

The brake redeploys the engine with AI_DAILY_TOKEN_BUDGET=1, which pauses every episode's
translation within about a minute (results so far are kept). Usage: python3 monitor.py <minutes>
"""
import json
import os
import subprocess
import sys
import time
import urllib.request

ACCOUNT = os.environ["CLOUDFLARE_ACCOUNT_ID"]
TOKEN = os.environ["CLOUDFLARE_API_TOKEN"]
LIMITS = {"rowsWritten": 70_000, "rowsRead": 3_500_000, "requests": 70_000, "gbs": 10_000}


def usage():
    day = time.strftime("%Y-%m-%d", time.gmtime())
    query = ("query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){"
             "durableObjectsPeriodicGroups(limit:20,filter:{date:$d}){sum{rowsRead rowsWritten activeTime}}"
             "durableObjectsInvocationsAdaptiveGroups(limit:50,filter:{date:$d}){sum{requests}}}}}")
    body = json.dumps({"query": query, "variables": {"a": ACCOUNT, "d": day}}).encode()
    req = urllib.request.Request("https://api.cloudflare.com/client/v4/graphql", data=body, method="POST",
                                 headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        a = json.loads(r.read())["data"]["viewer"]["accounts"][0]
    groups = a["durableObjectsPeriodicGroups"]
    return {
        "rowsWritten": sum(g["sum"]["rowsWritten"] for g in groups),
        "rowsRead": sum(g["sum"]["rowsRead"] for g in groups),
        "gbs": round(sum(g["sum"]["activeTime"] for g in groups) / 1e6 * 0.125),
        "requests": sum(g["sum"]["requests"] for g in a["durableObjectsInvocationsAdaptiveGroups"]),
    }


def brake():
    cmd = ["npx", "wrangler", "deploy", "-c", "engine/wrangler.jsonc", "--var", "AI_DAILY_TOKEN_BUDGET:1"]
    out = subprocess.run(cmd, cwd="/projects/sandbox/daily-listening/app", capture_output=True, text=True, timeout=300)
    print("BRAKE deployed", out.returncode, out.stdout[-300:], flush=True)


def main():
    end = time.time() + float(sys.argv[1]) * 60
    while time.time() < end:
        try:
            u = usage()
            over = [k for k, v in LIMITS.items() if u[k] >= v]
            print(time.strftime("%H:%M:%S", time.gmtime()), u, "OVER " + ",".join(over) if over else "", flush=True)
            if over:
                brake()
                return
        except Exception as e:  # noqa: BLE001
            print("usage check failed", type(e).__name__, e, flush=True)
        time.sleep(180)


if __name__ == "__main__":
    main()
