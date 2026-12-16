import collections
import json
from pathlib import Path
import re

scratch = Path(".ua/tmp")
intermediate = Path(".ua/intermediate")


def read(path):
    return json.loads(path.read_text())


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def file_type(file):
    path = file["path"]
    category = file["fileCategory"]
    if path.startswith(("docs/", "openspec/", "anti-slop/")) and (
        file["language"] in {"puml", "dot", "mmd"} or path.endswith("coverage.info")
        or "/frontend-coverage-html/" in path
    ):
        return "document"
    if category == "infra":
        return "pipeline" if path.startswith(".github/workflows/") else "service"
    if category == "data":
        return {"sql": "table", "prisma": "schema", "csv": "document"}.get(file["language"], "config")
    return {"docs": "document", "config": "config"}.get(category, "file")


def is_test(path):
    return bool(re.search(r"(^|/)tests/|\.(test|spec)\.", path))


def keywords(path, kind):
    category = {
        "class": "kelas", "function": "fungsi", "endpoint": "rute-api",
        "service": "infrastruktur", "document": "dokumentasi", "pipeline": "integrasi-berkelanjutan",
        "config": "konfigurasi", "table": "basis-data", "schema": "skema"
    }.get(kind, "kode")
    scope = next((tag for prefix, tag in (
        ("frontend/", "antarmuka"), ("backend/", "api"), ("worker/", "pemrosesan-audio"),
        ("docs/verification/", "verifikasi"), ("docs/diagrams/", "diagram"),
        ("openspec/", "spesifikasi"), ("sample-stems/", "audio-contoh"),
        ("design/", "desain"), ("docs/", "panduan")
    ) if path.startswith(prefix)), "proyek")
    names = [scope, category]
    if is_test(path):
        names.append("pengujian")
    for prefix, tag in (("/auth", "akun"), ("/dsp/", "dsp"), ("/workbench", "alat-audio"),
                        ("/billing", "pembayaran"), ("/prisma/", "postgresql"), ("/storage", "penyimpanan")):
        if prefix in path.lower():
            names.append(tag)
    return list(dict.fromkeys(names))


def fallback(file):
    path = file["path"]
    name = Path(path).stem
    if path.endswith(".gitkeep"):
        return "Menjaga agar direktori ini tercatat di Git meski belum berisi berkas lain."
    if path.startswith("sample-stems/"):
        source = re.sub(r"^\d+_", "", name).replace("_", " ")
        return f"Trek WAV contoh {source} untuk mencoba unggah sesi dan diagnosis audio."
    if path.startswith("worker/tests/"):
        topic = name.removeprefix("test_").removesuffix("_whitebox")
        topics = {
            "audio_exporter": "konversi format dan pembuatan pratinjau", "health_score": "skor dan rekomendasi kesehatan sesi",
            "huggingface_client": "persiapan sinyal dan penggunaan model Hugging Face", "instrument_classifier": "keputusan klasifikasi instrumen",
            "mel_spectrogram": "ekstraksi representasi mel", "pairing_detector": "usulan pasangan rekaman",
            "phase_analyzer": "korelasi fase, stereo semu, dan pembatalan mono", "repair_engine": "aksi perbaikan audio",
            "signal_metrics": "true peak, clipping, DC offset, dan sub-rumble", "silence_trimmer": "deteksi serta pemotongan bagian bersuara",
            "stem_separator": "pemisahan stem dan kemajuan pemrosesan"
        }
        return f"Menguji {topics.get(topic, topic.replace('_', ' '))} pada worker Python."
    if path.endswith((".svg", ".png", ".ico")):
        return f"Aset grafis {name} untuk antarmuka Polaris Audio."
    noun = {"docs": "dokumentasi", "config": "konfigurasi", "infra": "infrastruktur", "data": "data proyek",
            "script": "skrip", "markup": "tampilan"}.get(file["fileCategory"], "kode")
    return f"Berkas {noun} «{Path(path).name}» di {Path(path).parent.as_posix()}."


def complexity(lines):
    return "simple" if lines < 50 else "moderate" if lines <= 200 else "complex"


weight = {
    "contains": 1.0, "inherits": .9, "implements": .9, "calls": .8, "exports": .8,
    "defines_schema": .8, "imports": .7, "deploys": .7, "migrates": .7, "serves": .7,
    "depends_on": .6, "configures": .6, "triggers": .6, "validates": .6,
    "reads_from": .7, "writes_to": .7, "transforms": .7, "middleware": .65,
}


def edge(source, target, kind, description=None):
    result = {"source": source, "target": target, "type": kind, "direction": "forward", "weight": weight.get(kind, .5)}
    if description:
        result["description"] = description
    return result


def node(path, kind, name, summary, lines, source_range=None, suffix=None):
    result = {"id": f"{kind}:{path}" + (f":{suffix}" if suffix else ""),
              "type": kind, "name": name, "filePath": path, "summary": summary,
              "tags": keywords(path, kind), "complexity": complexity(lines)}
    if source_range:
        result["lineRange"] = source_range
    return result


def method_locations(raw, item):
    lines = raw.splitlines()
    found = {}
    for name in item["methods"]:
        pattern = re.compile(r"^(\s*)(?:(?:static|async|get|set|def)\s+)*" + re.escape(name) + r"\s*\(")
        for offset in range(item["startLine"], item["endLine"] - 1):
            match = pattern.match(lines[offset])
            if match:
                indent = len(match[1])
                end = offset
                for closing in range(offset + 1, item["endLine"] - 1):
                    candidate = lines[closing]
                    if len(candidate) - len(candidate.lstrip()) <= indent and candidate.strip():
                        end = closing if candidate.lstrip().startswith("}") else closing - 1
                        break
                if end == offset:
                    end = min(offset + 1, item["endLine"] - 1)
                found[name] = (offset + 1, end + 1)
                break
    return found


def file_children(file, extract, path, parent):
    output = []
    links = []
    raw = None

    def add(kind, label, summary, start, end, *, owner=None, key=None, exported=False):
        start = max(1, start)
        end = max(start, end)
        identifier = key or (f"{owner['name']}.{label}" if owner else label)
        current = node(path, kind, label, summary, end - start + 1, [start, end], identifier)
        output.append(current)
        links.append(edge(parent, current["id"], "contains"))
        if owner:
            links.append(edge(owner["id"], current["id"], "contains"))
        if exported:
            links.append(edge(parent, current["id"], "exports"))
        return current

    def source():
        nonlocal raw
        if raw is None:
            raw = Path(path).read_text(errors="replace")
        return raw

    exports = {value["name"] for value in extract.get("exports", [])}
    functions = {}
    methods = collections.defaultdict(list)
    if not path.startswith("docs/"):
        for cls in extract.get("classes", []):
            name, start, end = cls["name"], cls["startLine"], cls["endLine"]
            if len(cls["methods"]) < 2 and end - start + 1 < 20 and name not in exports:
                continue
            cls_node = add("class", name, symbol_notes.get(f"{path}:{name}", f"Mengelompokkan logika {name} dan metode terkait."), start, end, exported=name in exports)
            if file["language"] not in {"javascript", "typescript", "python"}:
                continue
            for method, (begin, finish) in method_locations(source(), cls).items():
                summary = symbol_notes.get(f"{path}:{name}.{method}") or symbol_notes.get(f"{path}:{method}")
                if finish - begin + 1 < 10 and not summary and method.startswith("_"):
                    continue
                if finish - begin + 1 < 10 and not summary and name not in exports:
                    continue
                method_node = add("function", method, summary or f"Menjalankan operasi {method} pada {name}.", begin, finish, owner=cls_node)
                methods[method].append(method_node)
        for fn in extract.get("functions", []):
            name, start, end = fn["name"], fn["startLine"], fn["endLine"]
            if any(x["lineRange"][0] == start for x in methods.get(name, [])):
                continue
            if end - start + 1 < 10 and name not in exports:
                continue
            lead = "Menguji skenario" if is_test(path) and name.startswith("test") else "Menjalankan logika"
            functions[name] = add("function", name, symbol_notes.get(f"{path}:{name}", f"{lead} {name} di {Path(path).name}."), start, end, exported=name in exports)

    for call in extract.get("callGraph", []):
        name = call["callee"]
        caller_name = call["caller"]
        source_node = functions.get(caller_name)
        if source_node is None:
            source_node = next((x for x in methods.get(caller_name, []) if x["lineRange"][0] <= call["lineNumber"] <= x["lineRange"][1]), None)
        if source_node is None:
            continue
        target = functions.get(name)
        if target is None and name.startswith("this."):
            target = next((x for x in methods.get(name[5:], []) if x["id"].rsplit(".", 1)[0] == source_node["id"].rsplit(".", 1)[0]), None)
        if target is not None and source_node["id"] != target["id"]:
            links.append(edge(source_node["id"], target["id"], "calls"))

    for definition in extract.get("definitions", []):
        if definition.get("kind") != "table":
            continue
        name = definition["name"]
        add("table", name, f"Definisi tabel PostgreSQL {name} dalam migrasi ini.", definition["startLine"], definition["endLine"])
    for definition in extract.get("services", []):
        name = definition["name"]
        add("service", name, f"Tahap build {name} yang memakai image {definition['image']}.", definition["startLine"], min(definition["endLine"], len(source().splitlines())))

    if path == "docker-compose.yml":
        lines = source().splitlines()
        entries = [(i + 1, m[1]) for i, line in enumerate(lines) if (m := re.fullmatch(r"  ([\w-]+):", line))]
        under_services = False
        services = []
        for i, line in enumerate(lines, 1):
            if not line.startswith((" ", "#")) and line.strip():
                under_services = line.strip() == "services:"
            if under_services:
                services.extend((pos, name) for pos, name in entries if pos == i)
        purpose = {"postgres": "Menyimpan akun, data sesi, diagnosis, dan transaksi secara persisten.",
                   "redis": "Menyimpan status tugas dan data operasional berumur pendek.",
                   "minio": "Menyimpan artefak audio pada layanan berantarmuka S3.",
                   "backend": "Menjalankan API Express dan menyediakan lingkungan worker Python.",
                   "frontend": "Menjalankan antarmuka web Polaris Audio."}
        for start, name in services:
            stop = next((i for i, line in enumerate(lines[start:], start + 1) if line.strip() and re.match(r"^\S|^  \S", line)), len(lines) + 1)
            add("service", name, purpose.get(name, f"Menjalankan layanan {name} dalam lingkungan lokal."), start, stop - 1)

    if path.endswith(".prisma"):
        for model in re.finditer(r"^model (\w+)\s*\{[\s\S]*?^\}", source(), re.MULTILINE):
            name = model[1]
            add("table", name, symbol_notes.get(f"{path}:{name}", f"Model Prisma {name} memetakan data aplikasi ke PostgreSQL."),
                source().count("\n", 0, model.start()) + 1, source().count("\n", 0, model.end()) + 1)

    if path in route_prefix:
        pattern = re.compile(r"^router\.(get|post|put|patch|delete)\(\s*['\"]([^'\"]+)['\"]([^;]*)", re.M)
        for match in pattern.finditer(source()):
            verb = match[1].upper()
            label = f"{verb} {route_prefix[path]}{match[2].rstrip('/')}"
            handlers = re.findall(r"(\w+Controller)\.(\w+)", match[3])
            summary = f"Melayani permintaan {label}."
            if handlers:
                summary = f"Meneruskan permintaan {verb} ke penangan {handlers[-1][1]}."
            start = source().count("\n", 0, match.start()) + 1
            stop = source().count("\n", 0, match.end()) + 1
            endpoint = add("endpoint", label, summary, start, stop)
            if handlers:
                handler_path = controller_paths.get(handlers[-1][0].lower())
                if handler_path:
                    links.append(edge(endpoint["id"], ids[handler_path], "routes"))

    return output, links


data = read(intermediate / "batches.json")
batches = data["batches"]
inventory = {file["path"]: file for batch in batches for file in batch["files"]}
ids = {path: f"{file_type(file)}:{path}" for path, file in inventory.items()}
controller_paths = {Path(path).stem.lower(): path for path in inventory if path.startswith("backend/src/controllers/")}
route_prefix = {f"backend/src/routes/{name}Routes.js": f"/api/v1/{base}" for name, base in
                (("auth", "auth"), ("wallet", "wallet"), ("payment", "payments"), ("session", "sessions"),
                 ("adminUser", "admin/users"), ("adminTransaction", "admin/transactions"), ("workbench", "workbench"))}

notes = [read(scratch / "root-notes.json")]
notes += [read(path) for path in sorted(scratch.glob("polaris-*-notes.json"))]
summaries = {key: value for note in notes for key, value in note.get("summaries", {}).items()}
symbol_notes = {key: value for note in notes for key, value in note.get("symbols", {}).items()}
annotation_edges = collections.defaultdict(list)
vue_imports = {path: targets for note in notes for path, targets in note.get("vueImports", {}).items()}
for note in notes:
    for item in note.get("edges", []):
        if isinstance(item, list):
            s, t, kind, *comment = item
            desc = comment[0] if comment else None
        else:
            s, t, kind, desc = item["source"], item["target"], item["type"], item.get("description")
        if s in ids and t in ids and s != t:
            if kind == "depends_on" and t in vue_imports.get(s, []):
                kind = "imports"
            annotation_edges[s].append(edge(ids[s], ids[t], kind, desc))
        else:
            print(f"Catatan hubungan dilewati: {s} -> {t}")

vue = collections.defaultdict(list)
for result in read(scratch / "vue-extract.json")["results"]:
    path = re.sub(r"(\.setup)?\.(js|ts)$", "", result["path"])
    vue[path].append(result)

for batch in batches:
    i = batch["batchIndex"]
    x = read(scratch / f"ua-file-extract-results-{i}.json")
    if x["filesUnreadable"]:
        raise RuntimeError(x["filesUnreadable"])
    extracts = {x["path"]: x for x in x["results"]}
    batch_nodes, batch_edges = [], []
    for file in batch["files"]:
        path = file["path"]
        title = Path(path).name
        x = extracts.get(path, {})
        batch_nodes.append(node(path, file_type(file), title, summaries.get(path) or fallback(file), x.get("nonEmptyLines", file["sizeLines"])))
        for imported in batch["batchImportData"].get(path, []):
            if imported in ids:
                batch_edges.append(edge(ids[path], ids[imported], "imports"))
                if is_test(path) and '/tests/helpers/' not in path and not is_test(imported):
                    batch_edges.append(edge(ids[imported], ids[path], "tested_by"))
        for imported in vue_imports.get(path, []):
            if imported in ids:
                batch_edges.append(edge(ids[path], ids[imported], "imports"))
        batch_edges.extend(annotation_edges[path])
        for extract in vue[path] or [x]:
            extra_nodes, extra_edges = file_children(file, extract, path, ids[path])
            batch_nodes.extend(extra_nodes)
            batch_edges.extend(extra_edges)
    batch_nodes = list({n["id"]: n for n in batch_nodes}.values())
    batch_edges = list({(e["source"], e["target"], e["type"]): e for e in batch_edges}.values())
    write(intermediate / f"batch-{i}.json", {"nodes": batch_nodes, "edges": batch_edges})

print(f"{len(batches)} kelompok dibangun; {len(summaries)} ringkasan berkas dan {len(symbol_notes)} ringkasan simbol khusus.")
