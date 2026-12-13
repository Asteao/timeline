#!/usr/bin/env python3
"""Validate timeline JSON files against data-structure.md v0.2 (schema 1).
Usage: validate_timelines.py <dir-or-file> [...]
Exit 1 if any error. Unknown fields are warnings (spec: readers ignore them,
but a typo like category_id silently drops data, so flag them)."""
import json, re, sys
from pathlib import Path
from datetime import datetime

PRECISIONS = {"second","minute","hour","day","month","year","decade","century","millennium"}
TIMELINE_FIELDS = {"schema_version","id","title","description","categories","events"}
EVENT_FIELDS = {"id","title","start","end","description","category","tags","style","detail_timeline_id","sources","extensions"}
TP_FIELDS = {"at","precision","circa"}
AT_RE = re.compile(r"^-?\d{4,6}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$")

def parse_at(at):
    s = at.replace("Z","+00:00")
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None

def check_tp(tp, where, errs, warns):
    if not isinstance(tp, dict):
        errs.append(f"{where}: TimePoint is not an object"); return None
    for k in tp:
        if k not in TP_FIELDS: warns.append(f"{where}: unknown TimePoint field '{k}'")
    at, prec = tp.get("at"), tp.get("precision")
    if not isinstance(at, str) or not AT_RE.match(at):
        errs.append(f"{where}: invalid 'at' {at!r}"); return None
    if prec not in PRECISIONS:
        errs.append(f"{where}: invalid precision {prec!r}")
    if "circa" in tp and not isinstance(tp["circa"], bool):
        errs.append(f"{where}: circa is not a boolean")
    dt = parse_at(at)
    if dt is None and not at.startswith("-"):
        errs.append(f"{where}: 'at' does not parse: {at}")
    # normalisation: at must be start of its precision unit
    if dt:
        if prec in ("year","decade","century","millennium") and (dt.month,dt.day)!=(1,1):
            errs.append(f"{where}: {prec}-precision 'at' not normalised to Jan 1: {at}")
        if prec=="month" and dt.day!=1:
            errs.append(f"{where}: month-precision 'at' not normalised to the 1st: {at}")
        if prec in ("day","month","year","decade","century","millennium") and (dt.hour,dt.minute,dt.second)!=(0,0,0):
            errs.append(f"{where}: {prec}-precision 'at' carries a time: {at}")
    return dt

def validate(path):
    errs, warns = [], []
    try:
        d = json.loads(Path(path).read_text())
    except Exception as e:
        return [f"{path}: unreadable JSON ({e})"], [], 0
    name = Path(path).name
    for k in d:
        if k not in TIMELINE_FIELDS: warns.append(f"{name}: unknown timeline field '{k}'")
    if d.get("schema_version") != 1: errs.append(f"{name}: schema_version != 1")
    for f in ("id","title"):
        if not isinstance(d.get(f), str) or not d[f]: errs.append(f"{name}: missing {f}")
    cats = {}
    for c in d.get("categories", []):
        if not isinstance(c, dict) or "id" not in c or "label" not in c:
            errs.append(f"{name}: category without id/label: {c!r}")
        elif c["id"] in cats: errs.append(f"{name}: duplicate category id '{c['id']}'")
        else: cats[c["id"]] = c
    events = d.get("events")
    if not isinstance(events, list):
        errs.append(f"{name}: events is not an array"); return errs, warns, 0
    seen = set()
    for ev in events:
        eid = ev.get("id","<no id>") if isinstance(ev, dict) else "<not an object>"
        where = f"{name}:{eid}"
        if not isinstance(ev, dict):
            errs.append(f"{where}: event is not an object"); continue
        for k in ev:
            if k not in EVENT_FIELDS: warns.append(f"{where}: unknown event field '{k}' (typo? readers ignore it)")
        if eid in seen: errs.append(f"{where}: duplicate event id")
        seen.add(eid)
        if not isinstance(ev.get("title"), str) or not ev["title"]: errs.append(f"{where}: missing title")
        start = check_tp(ev.get("start"), where+" start", errs, warns) if "start" in ev else None
        if "start" not in ev: errs.append(f"{where}: missing start")
        if ev.get("end") is not None:
            end = check_tp(ev["end"], where+" end", errs, warns)
            if start and end and end.replace(tzinfo=None) < start.replace(tzinfo=None):
                errs.append(f"{where}: end before start")
        cat = ev.get("category")
        if cat is not None and cat not in cats:
            errs.append(f"{where}: category '{cat}' not declared in categories")
        if "tags" in ev and not (isinstance(ev["tags"], list) and all(isinstance(t,str) for t in ev["tags"])):
            errs.append(f"{where}: tags is not a string array")
        style = ev.get("style")
        if style is not None:
            if not isinstance(style, dict): errs.append(f"{where}: style is not an object")
            else:
                for k in style:
                    if k != "color": warns.append(f"{where}: unknown style key '{k}'")
                if "color" in style and not re.match(r"^#[0-9A-Fa-f]{6}$", str(style["color"])):
                    warns.append(f"{where}: style.color not #RRGGBB: {style['color']!r}")
        for s in ev.get("sources", []):
            if not isinstance(s, dict) or not s.get("label"):
                errs.append(f"{where}: source without label: {s!r}")
            elif "url" in s and not re.match(r"^https?://", str(s["url"])):
                warns.append(f"{where}: source url not http(s): {s['url']!r}")
    return errs, warns, len(events)

def main(argv):
    strict = "--strict" in argv
    argv = [a for a in argv if a != "--strict"]
    files = []
    for a in argv:
        p = Path(a)
        files += sorted(p.glob("*.json")) if p.is_dir() else [p]
    total_events, all_errs, all_warns = 0, [], []
    for f in files:
        e, w, n = validate(f)
        all_errs += e; all_warns += w; total_events += n
    for w in all_warns: print("WARN ", w)
    for e in all_errs: print("ERROR", e)
    print(f"{len(files)} files, {total_events} events, {len(all_errs)} errors, {len(all_warns)} warnings")
    return 1 if all_errs or (strict and all_warns) else 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:] or ["timelines"]))
