from datetime import datetime, timezone
import json
from pathlib import Path

intermediate = Path(".ua/intermediate")
graph = json.loads((intermediate / "assembled-graph.json").read_text())
tour = json.loads((intermediate / "tour.normalized.json").read_text())
paths = {n["filePath"]: n for n in graph["nodes"] if n["id"] == f"{n['type']}:{n['filePath']}"}
by_id = {n["id"]: n for n in graph["nodes"]}
anchors = {}
for step in sorted(tour, key=lambda s: s["order"]):
    for node_id in step["nodeIds"]:
        anchors.setdefault(by_id[node_id]["filePath"], step["order"])

staged = {}
inputs = sorted(intermediate.glob("code-lessons.detailed.*.json"))
if (intermediate / "code-lessons.json").is_file():
    inputs.append(intermediate / "code-lessons.json")
for source in inputs:
    payload = json.loads(source.read_text())
    for path, lesson in payload.get("files", payload).items():
        if path not in paths:
            continue
        if path in staged:
            print(f"Ringkasan pelajaran ganda untuk {path}: ambil versi pertama")
            continue
        accepted = []
        for section in lesson["sections"][:10]:
            lines = section.get("lineRange")
            if not (isinstance(lines, list) and len(lines) == 2 and all(type(n) is int for n in lines) and 1 <= lines[0] <= lines[1]):
                print(f"Bagian dengan rentang tidak valid dilewati: {path}")
                continue
            if section.get("tourOrder") not in {t["order"] for t in tour}:
                section.pop("tourOrder", None)
            accepted.append(section)
        staged[path] = {"overview": lesson.get("overview") or paths[path]["summary"], "sections": accepted}

for path, node in paths.items():
    if path in anchors and not staged.get(path, {}).get("sections"):
        raise ValueError(f"Pelajaran rinci belum ada: {path}")
    staged.setdefault(path, {"overview": node["summary"], "sections": []})

output = {"version": 1, "generatedAt": datetime.now(timezone.utc).isoformat(), "files": dict(sorted(staged.items()))}
(intermediate / "code-lessons.normalized.json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
print(f"Pelajaran rinci: {len(anchors)}, ringkasan: {len(staged) - len(anchors)}")
