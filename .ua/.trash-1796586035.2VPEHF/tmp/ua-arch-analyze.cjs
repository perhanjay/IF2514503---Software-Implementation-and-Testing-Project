const fs = require('node:fs');
const [inputPath, outputPath] = process.argv.slice(2);
const { fileNodes, allEdges, importEdges } = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
const names = Object.fromEntries(Object.entries({
  api: ['routes', 'api', 'controllers', 'endpoints', 'handlers'],
  service: ['services', 'core', 'lib', 'domain', 'composables', 'stores'],
  data: ['models', 'db', 'data', 'persistence', 'repository', 'entities', 'prisma', 'migrations'],
  ui: ['components', 'views', 'pages', 'ui', 'frontend'],
  middleware: ['middleware', 'middlewares', 'plugins', 'interceptors', 'guards'],
  utility: ['utils', 'helpers', 'common', 'shared', 'tools', 'scripts'],
  config: ['config', 'settings'],
  test: ['test', 'tests', 'spec', 'specs', 'verification'],
  types: ['types', 'interfaces', 'schemas', 'contracts'],
  assets: ['assets', 'static', 'public'],
  documentation: ['docs', 'documentation', 'wiki', 'openspec'],
  infrastructure: ['deploy', 'deployment', 'infra', 'infrastructure', 'docker'],
  ci: ['.github', '.gitlab', '.circleci']
}).flatMap(([name, paths]) => paths.map(path => [path, name])));

const lookup = Object.fromEntries(fileNodes.map(node => [node.id, node]));
const splitPaths = fileNodes.map(node => node.filePath.split('/'));
const sharedPrefix = [];
while (splitPaths.every(parts => parts.length > sharedPrefix.length + 1 && parts[sharedPrefix.length] === splitPaths[0][sharedPrefix.length])) {
  sharedPrefix.push(splitPaths[0][sharedPrefix.length]);
}
const groupOf = id => {
  const parts = lookup[id].filePath.split('/').slice(sharedPrefix.length);
  return parts.length === 1 ? '(root)' : parts[0];
};
const group = key => Object.groupBy(fileNodes, key);
const directoryGroups = group(node => groupOf(node.id));
const nodeTypeGroups = group(node => node.type);
const directoryPrefixes = Object.fromEntries(Object.keys(directoryGroups).map(key => [key, {
  stablePattern: names[key] ?? null,
  patterns: Object.fromEntries(Object.entries(Object.groupBy(directoryGroups[key], node => node.filePath.split('/').at(1) ?? '(root)')).map(([part, files]) => [part, files.length]))
}]));

const fileFanIn = {};
const fileFanOut = {};
const importPairs = new Map();
const categoryPairs = new Map();
const groupRelations = new Map();
const density = Object.fromEntries(Object.keys(directoryGroups).map(key => [key, {internalEdges: 0, totalEdges: 0}]));
const cross = (counter, key) => counter.set(key, (counter.get(key) ?? 0) + 1);
for (const {source, target, type} of importEdges) {
  const from = groupOf(source), to = groupOf(target);
  fileFanOut[source] = (fileFanOut[source] ?? 0) + 1;
  fileFanIn[target] = (fileFanIn[target] ?? 0) + 1;
  density[from].totalEdges += 1;
  if (from === to) density[from].internalEdges += 1;
  else {
    density[to].totalEdges += 1;
    cross(importPairs, JSON.stringify([from, to]));
  }
}
for (const {source, target, type} of allEdges) {
  const from = groupOf(source), to = groupOf(target);
  cross(categoryPairs, JSON.stringify([lookup[source].type, lookup[target].type, type]));
  if (from !== to) cross(groupRelations, JSON.stringify([from,to,type]));
}
const row = (entries, keys) => [...entries].map(([packed, count]) => ({
  ...Object.fromEntries(JSON.parse(packed).map((value, index) => [keys[index], value])),
  count
})).sort((a,b) => b.count-a.count);
const importRows = row(importPairs, ['from','to']);
const coveredGroups = new Set();
for (const {source, target, type} of allEdges) {
  if (type === 'documents') coveredGroups.add(groupOf(target));
}
for (const node of fileNodes) {
  if (/(^|\/)readme\.md$/i.test(node.filePath)) coveredGroups.add(groupOf(node.id));
}
const uniquePaths = [...new Set(fileNodes.map(node => node.filePath))];
const groupsToIdArrays = groups => Object.fromEntries(Object.entries(groups).map(([key, nodes]) => [key, nodes.map(node => node.id)]));
const payload = {
  scriptCompleted: true,
  directoryGroups: groupsToIdArrays(directoryGroups),
  nodeTypeGroups: groupsToIdArrays(nodeTypeGroups),
  directoryPrefixes,
  crossCategoryEdges: row(categoryPairs, ['fromType','toType','edgeType']),
  crossGroupEdges: row(groupRelations,['from','to','edgeType']),
  interGroupImports: importRows,
  intraGroupDensity: Object.fromEntries(Object.entries(density).map(([key, value]) => [key, {
    ...value, density: value.totalEdges ? value.internalEdges/value.totalEdges : 0,
  }])),
  deploymentTopology: {
    hasDockerfile: uniquePaths.some(path => /(^|\/)Dockerfile/.test(path)),
    hasCompose: uniquePaths.some(path => /(^|\/)(docker-)?compose.*\.ya?ml$/.test(path)),
    hasK8s: uniquePaths.some(path => /(^|\/)(?:k8s|kubernetes)\//.test(path)),
    hasTerraform: uniquePaths.some(path => /\.tf$/.test(path)),
    hasCI: uniquePaths.some(path => /^\.github\/workflows\//.test(path)),
    infraFiles: uniquePaths.filter(path=>/Dockerfile|compose.*\.ya?ml|^\.github\/workflows|nginx\.conf|deploy/.test(path)),
  },
  dataPipeline: {
    schemaFiles: uniquePaths.filter(path => /\.(prisma|graphql|proto)$/.test(path)),
    migrationFiles: uniquePaths.filter(path => /(?:^|\/)migrations\//.test(path)),
    dataModelFiles: uniquePaths.filter(path=>/(?:^|\/)(models?|data|database)\//.test(path)),
    apiHandlerFiles: uniquePaths.filter(path=>/^backend\/src\/(?:routes|controllers)\//.test(path)),
  },
  docCoverage: {
    groupsWithDocs: coveredGroups.size,
    totalGroups: Object.keys(directoryGroups).length,
    coverageRatio: coveredGroups.size / Object.keys(directoryGroups).length,
    undocumentedGroups: Object.keys(directoryGroups).filter(group => !coveredGroups.has(group)),
  },
  dependencyDirection: importRows.filter(({from, to, count})=>count>(importPairs.get(JSON.stringify([to,from]))??0)).map(({from,to,count})=>({dependent:from,dependsOn:to,count})),
  fileStats: {
    totalFileNodes: fileNodes.length,
    filesPerGroup: Object.fromEntries(Object.entries(directoryGroups).map(([key,nodes])=>[key,nodes.length])),
    nodeTypeCounts: Object.fromEntries(Object.entries(nodeTypeGroups).map(([key,nodes])=>[key,nodes.length])),
  },
  fileFanIn, fileFanOut
};
fs.writeFileSync(outputPath, JSON.stringify(payload,null,2)+'\n');
