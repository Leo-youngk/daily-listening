"""Build a pinned, general English–Chinese dictionary for imported content.

ECDICT by skywind3000, MIT licensed. Generated static shards are deployment
artifacts. The existing corpus dictionary remains the first, smaller lookup.
"""
import collections
import csv
import json
import re
import time
import urllib.request
from pathlib import Path

from build_dict import INFLECTION_ONLY, norm, parse_exchange, parse_translation

ROOT = Path(__file__).resolve().parents[1]
REVISION = "39cfb9672c0906b63569e0453c2e6abfb9ab182a"
VERSION = "ecdict-" + REVISION[:7]
BASE = f"https://raw.githubusercontent.com/skywind3000/ECDICT/{REVISION}/"
VENDOR = ROOT / "scripts" / ".vendor" / REVISION
OUT = ROOT / "public" / "lexicon" / VERSION


def fetch_source(name):
    target = VENDOR / name
    if target.is_file() and target.stat().st_size:
        return target
    VENDOR.mkdir(parents=True, exist_ok=True)
    for attempt in range(3):
        try:
            print(f"Downloading pinned ECDICT {name}", flush=True)
            with urllib.request.urlopen(BASE + name, timeout=60) as response:
                temporary = target.with_suffix(target.suffix + ".tmp")
                with temporary.open("wb") as output:
                    while chunk := response.read(1024 * 1024):
                        output.write(chunk)
                temporary.replace(target)
            return target
        except (OSError, TimeoutError):
            if attempt == 2:
                raise
            time.sleep(attempt + 1)


def shard_key(term):
    return re.sub("[^a-z]", "", term.lower())[:3].ljust(3, "_")


def main():
    index_path = OUT / "index.json"
    if index_path.exists() and (OUT / "LICENSE.txt").exists():
        index = json.loads(index_path.read_text(encoding="utf-8"))
        if (index.get("revision") == REVISION and index.get("entries", 0) >= 100_000
                and all((OUT / f"{key}.json").exists() for key in index.get("shards", {}))):
            print(f"General dictionary ready: {index['entries']:,} entries", flush=True)
            return
    source = fetch_source("ecdict.csv")
    license_file = fetch_source("LICENSE")
    entries = {}
    forms = {}
    csv.field_size_limit(10_000_000)
    with source.open(encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            term = norm(row["word"] or "")
            if not re.fullmatch("[a-z][a-z' -]{0,79}", term):
                continue
            senses = parse_translation(row.get("translation") or "")
            if not senses:
                continue
            lemma, variants = parse_exchange(row.get("exchange") or "")
            entry = {"lemma": lemma or term, "senses": senses}
            if phonetic := (row.get("phonetic") or "").strip():
                entry["ph"] = phonetic
            entries[term] = entry
            for variant in variants:
                forms.setdefault(variant, term)

    # Resolve inflection-only records and generated forms without another request.
    for term, entry in entries.items():
        base = entries.get(entry["lemma"])
        if base and all(INFLECTION_ONLY.search(sense["zh"]) for sense in entry["senses"]):
            entry["senses"] = base["senses"]
        if term != entry["lemma"]:
            entry["note"] = f"原形 {entry['lemma']}"
    for variant, lemma in forms.items():
        if variant not in entries and lemma in entries and re.fullmatch("[a-z][a-z' -]{0,79}", variant):
            entries[variant] = {**entries[lemma], "lemma": lemma, "note": f"原形 {lemma}"}

    if len(entries) < 100_000:
        raise ValueError("ECDICT is incomplete")
    shards = collections.defaultdict(dict)
    for term, entry in entries.items():
        shards[shard_key(term)][term] = entry
    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.json"):
        old.unlink()
    for name, shard in sorted(shards.items()):
        payload = json.dumps({"v": VERSION, "entries": shard}, ensure_ascii=False, separators=(",", ":"))
        if len(payload.encode()) >= 25 * 1024 * 1024:
            raise ValueError("Dictionary shard exceeds the static asset size limit")
        (OUT / f"{name}.json").write_text(payload, encoding="utf-8")
    (OUT / "index.json").write_text(json.dumps({
        "v": VERSION,
        "source": "ECDICT https://github.com/skywind3000/ECDICT (MIT)",
        "revision": REVISION,
        "entries": len(entries),
        "shards": {name: len(shard) for name, shard in sorted(shards.items())},
    }, ensure_ascii=False), encoding="utf-8")
    (OUT / "LICENSE.txt").write_text(license_file.read_text(encoding="utf-8"), encoding="utf-8")
    if len(list((ROOT / "public").rglob("*"))) >= 19_000:
        raise ValueError("Too many static assets")
    print(f"General dictionary built: {len(entries):,} entries in {len(shards):,} shards", flush=True)


if __name__ == "__main__":
    main()
