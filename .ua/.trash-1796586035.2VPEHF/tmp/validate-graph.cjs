const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

async function main() {
  const graph = read(process.argv[2]);
  const scan = read('.ua/intermediate/scan-result.json');
  const lessons = read(process.argv[3]);
  const { KnowledgeGraphSchema } = await import('/tmp/polaris-ua.RP9xj6vJ/packages/core/dist/schema.js');
  const shape = KnowledgeGraphSchema.safeParse(graph);
  const errors = shape.success ? [] : shape.error.issues.map(i => i.path.join('.') + ' ' + i.message);
  const check = (test, message) => { if (!test) errors.push(message); };
  const fileTypes = new Set(['file', 'document', 'config', 'service', 'pipeline', 'table', 'schema', 'resource', 'endpoint']);
  const indexedFiles = new Set(scan.files.map(f => f.path));
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const fileNodes = graph.nodes.filter(n => fileTypes.has(n.type));
  const primary = new Map(fileNodes.filter(n => n.id === n.type + ':' + n.filePath).map(n => [n.filePath, n]));
  const edgeKey = e => [e.source, e.target, e.type].join('\0');
  const edgeIds = new Set(graph.edges.map(edgeKey));
  const lineCounts = new Map();
  const checkLines = (lines, file, label) => {
    if (!lineCounts.has(file)) lineCounts.set(file, fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length);
    const count = lineCounts.get(file);
    check(lines.length === 2 && lines.every(Number.isInteger) && lines[0] >= 1 && lines[0] <= lines[1] && lines[1] <= count,
      'Rentang di luar berkas: ' + label + ' ' + lines.join('-') + ' > ' + count);
  };

  check(nodes.size === graph.nodes.length, 'ID simpul ganda');
  check(edgeIds.size === graph.edges.length, 'Hubungan ganda');
  for (const n of graph.nodes) {
    check(indexedFiles.has(n.filePath), 'Berkas simpul di luar inventaris: ' + n.id);
    check(n.id && n.name?.trim() && n.summary?.trim() && n.tags?.length, 'Metadata simpul kosong: ' + n.id);
    if (n.lineRange) checkLines(n.lineRange, n.filePath, n.id);
  }
  for (const f of indexedFiles) check(primary.has(f), 'Berkas tanpa simpul utama: ' + f);
  const links = new Set();
  for (const e of graph.edges) {
    check(nodes.has(e.source) && nodes.has(e.target), 'Hubungan dengan simpul hilang: ' + edgeKey(e));
    links.add(e.source);
    links.add(e.target);
  }
  for (const [source, destinations] of Object.entries(scan.importMap)) {
    for (const target of destinations) {
      check(primary.has(source) && primary.has(target) && edgeIds.has(edgeKey({
        source: primary.get(source).id, target: primary.get(target).id, type: 'imports'
      })), 'Impor belum dipetakan: ' + source + ' → ' + target);
    }
  }

  const layerAssignments = new Map();
  const layerNames = new Set();
  for (const layer of graph.layers) {
    check(!layerNames.has(layer.id) && layer.nodeIds.length, 'Lapisan kosong atau ganda: ' + layer.id);
    layerNames.add(layer.id);
    for (const id of layer.nodeIds) {
      check(nodes.has(id) && !layerAssignments.has(id), 'Simpul lapisan tidak valid: ' + id);
      layerAssignments.set(id, layer.id);
    }
    for (const label of layer.containerLabels ?? []) {
      check(label.nodeIds.length > 1 && label.nodeIds.every(id => layerAssignments.get(id) === layer.id),
        'Kelompok di luar lapisan: ' + label.name);
    }
  }
  for (const n of fileNodes) check(layerAssignments.has(n.id), 'Simpul berkas di luar lapisan: ' + n.id);

  const tourFiles = new Map();
  graph.tour.forEach((step, i) => {
    check(step.order === i + 1 && step.nodeIds.length > 0, 'Urutan atau isi tur tidak valid: ' + step.title);
    for (const id of step.nodeIds) {
      check(nodes.has(id), 'Simpul tur hilang: ' + id);
      if (nodes.has(id) && !tourFiles.has(nodes.get(id).filePath)) tourFiles.set(nodes.get(id).filePath, step.order);
    }
  });
  for (const [file, lesson] of Object.entries(lessons.files)) {
    check(primary.has(file) && lesson.overview.trim() && lesson.sections.length <= 10, 'Pelajaran tidak valid: ' + file);
    let previousEnd = 0;
    for (const section of lesson.sections) {
      checkLines(section.lineRange, file, file + ' / ' + section.title);
      check(section.lineRange[0] > previousEnd && section.title.trim() && section.explanation.trim(),
        'Bagian pelajaran tumpang tindih atau kosong: ' + file + ' / ' + section.title);
      previousEnd = section.lineRange[1];
      if (section.tourOrder !== undefined) check(section.tourOrder === tourFiles.get(file), 'Rujukan tur tidak tepat: ' + file);
    }
  }
  for (const file of indexedFiles) check(Object.hasOwn(lessons.files, file), 'Pelajaran berkas hilang: ' + file);
  for (const file of tourFiles.keys()) check(lessons.files[file]?.sections.length >= 2, 'Pelajaran rinci tur belum ada: ' + file);

  const countBy = (values, key) => {
    const counts = {};
    for (const entry of values) counts[entry[key]] = (counts[entry[key]] ?? 0) + 1;
    return counts;
  };
  const stats = {
    files: indexedFiles.size, categories: countBy(scan.files, 'fileCategory'),
    nodes: nodes.size, nodeTypes: countBy(graph.nodes, 'type'),
    edges: edgeIds.size, edgeTypes: countBy(graph.edges, 'type'),
    layers: graph.layers.map(l => l.name), tour: graph.tour.map(t => t.title),
    detailedLessons: tourFiles.size, overviewLessons: indexedFiles.size - tourFiles.size
  };
  const warnings = graph.nodes.filter(n => !links.has(n.id)).map(n => 'Simpul tanpa hubungan: ' + n.id);
  const report = {issues: errors, warnings, stats};
  save('.ua/intermediate/review.json', report);
  console.log(JSON.stringify(report, null, 2));
  assert.equal(errors.length, 0, 'Ada masalah validasi graf');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
