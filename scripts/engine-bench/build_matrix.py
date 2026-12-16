"""Build the 30+ episode real test matrix (engine API create bodies)."""
import hashlib
import json

feeds = {}
for name, url in [("pc20", "https://feeds.podcastindex.org/pc20.xml"), ("podnews", "https://podnews.net/rss"),
                  ("daily", "https://feeds.simplecast.com/54nAGcIl"), ("freak", "https://feeds.simplecast.com/Y8lFbOT4"),
                  ("hidden", "https://feeds.npr.org/510308/podcast.xml")]:
    feeds[name] = (url, json.load(open("feed_" + hashlib.md5((url + "\n").encode()).hexdigest()[:6] + ".json")))


def pod(feed, index, category, note=""):
    url, data = feeds[feed]
    ep = data["episodes"][index]
    body = {"kind": "podcast", "audioUrl": ep["audioUrl"], "feedUrl": url, "title": ep["title"], "durationSec": ep["duration"]}
    if ep.get("transcriptUrl"):
        body["transcriptUrl"] = ep["transcriptUrl"]
    return {"category": category, "label": f"{data['show']['title']} · {ep['title'][:40]}", "duration": ep["duration"], "body": body, "note": note}


def yt(video, category, label, duration, note=""):
    return {"category": category, "label": label, "duration": duration, "body": {"kind": "youtube", "videoId": video}, "note": note}


matrix = [
    # Lex Fridman (manual captions, very long)
    yt("XyXBwO5jYpw", "Lex Fridman", "Lex #499 Gary Gallagher", 13578),
    yt("pv1TUJSEM2k", "Lex Fridman", "Lex #498 Roman Empire", 13907),
    yt("NYFGCESmikA", "Lex Fridman", "Lex #501 DHH", 18951),
    yt("_bBRVNkAfkQ", "Lex Fridman", "Lex #487 Ancient Civilizations", 7513),
    # other long interviews / podcasts (YouTube auto captions)
    yt("FKK-gwyFvz8", "长访谈 / 自动字幕", "Huberman · Daniel Lieberman", 8831),
    yt("9G2MRFs4vac", "长访谈 / 自动字幕", "Huberman · Healthy Gamer", 11324),
    yt("Gk2ArbsrZwE", "长访谈 / 自动字幕", "Huberman · Arthur Brooks", 10199),
    yt("12IVOM1pccw", "长访谈 / 自动字幕", "DOAC · Jeremiah Johnston", 8219),
    yt("H09zz0PMOIQ", "长访谈 / 自动字幕", "DOAC · Michael Cembalest", 7098),
    yt("MGxcosNuC8k", "长访谈 / 自动字幕", "DOAC · Andrew Huberman", 8208),
    # manual English captions (short)
    yt("PY9DcIMGxMs", "人工字幕", "TED · Johann Hari addiction", 883),
    yt("-moW9jvvMr4", "人工字幕", "TED · Judson Brewer habit", 565),
    yt("_5siHrpPnmw", "人工字幕", "BBC 6 Minute English · apples", 383),
    yt("YAsDeXcYyTg", "人工字幕", "BBC 6 Minute English · speaking", 408),
    yt("tkkFeFcmTjU", "人工字幕", "Short film with silent gap", 240),
    # auto-only short
    yt("pLPyP91KfCE", "仅自动字幕", "Shorts · pronunciation", 61),
    # official / RSS transcripts
    pod("podnews", 1, "官方 / RSS 文稿", "VTT"),
    pod("podnews", 2, "官方 / RSS 文稿", "VTT"),
    pod("pc20", 0, "官方 / RSS 文稿", "SRT"),
    pod("pc20", 1, "官方 / RSS 文稿", "SRT"),
    pod("pc20", 2, "官方 / RSS 文稿", "SRT"),
    # no captions, publicly distributed audio -> gap-only ASR
    pod("daily", 0, "无字幕 / ASR", "MP3 via 6 redirects"),
    pod("freak", 0, "无字幕 / ASR"),
    pod("hidden", 1, "无字幕 / ASR"),
    # abnormal
    yt("aaaaaaaaaaa", "异常", "Invalid / unavailable video", 0, "expect unavailable"),
    yt("Dy3VtjcHdCs", "异常", "No captions (10.5 h gameplay)", 37748, "expect no_captions"),
    yt("u-aWZCBPEFo", "异常", "Chinese video without captions", 362, "expect no_captions"),
    yt("C5dOIYD7TeU", "异常", "Music only ([Music] cues)", 3880, "expect complete, near-zero speech"),
    # already processed today: re-import must be instant and free
    yt("69lmLakvDdE", "重复导入", "Lex #506 (already processed)", 13202, "expect cached"),
    yt("2hJkprFnzhY", "重复导入", "Lex #504 (already processed)", 10429, "expect cached"),
    yt("RcGyVTAoXEU", "重复导入", "TED stress (already processed)", 869, "expect cached"),
]
json.dump(matrix, open("matrix.json", "w"), ensure_ascii=False, indent=1)
print(len(matrix), "episodes;", sum(1 for m in matrix if m["duration"] > 7200), "> 120 min;", sum(1 for m in matrix if m["duration"] > 10800), "> 180 min")
