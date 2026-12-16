const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();
const intermediate = path.join(root, '.ua/intermediate');

const read = (name) => JSON.parse(fs.readFileSync(path.join(intermediate, name), 'utf8'));
const write = (name, value) => fs.writeFileSync(path.join(intermediate, name), JSON.stringify(value, null, 2) + '\n');
const scan = read('scan-result.json');
const raw = read('assembled-graph.json');
const layersData = read('layers.json');
const labels = read('container-labels.json');
const labelsByLayer = new Map((labels.layers ?? labels).map(entry => [entry.layerId, entry.labels]));
const nodes = new Set(raw.nodes.map(n => n.id));

const layers = (layersData.layers ?? layersData).map(layer => {
  const ids = layer.nodeIds ?? layer.nodes;
  const nodeIds = ids.map(n => typeof n === 'string' ? n : n.id)
    .map(id => nodes.has(id) ? id : 'file:' + id).filter(id => nodes.has(id));
  const refs = new Set(nodeIds);
  const matchingLabels = (labelsByLayer.get(layer.id) ?? [])
    .map(label => ({...label, nodeIds: label.nodeIds.filter(id => refs.has(id))}))
    .filter(label => label.name.trim().length && label.nodeIds.length > 1);
  return {
    id: layer.id,
    name: layer.name,
    description: layer.description,
    nodeIds,
    ...(matchingLabels.length ? {containerLabels: matchingLabels} : {})
  };
});
const gitCommitHash = process.argv[2];
if (!/^[0-9a-f]{40,64}$/.test(gitCommitHash)) throw new Error('ID commit tidak valid');
const analyzedAt = new Date().toISOString();
const graph = {
  version: '1.0.0',
  kind: 'codebase',
  project: {
    name: scan.name,
    description: scan.description,
    languages: scan.languages,
    frameworks: scan.frameworks,
    analyzedAt,
    gitCommitHash
  },
  nodes: raw.nodes,
  edges: raw.edges,
  layers,
  tour: read('tour.normalized.json')
};
write('graph.ready.json', graph);
write('fingerprint-input.json', {projectRoot: root, filePaths: scan.files.map(f => f.path), gitCommitHash});
