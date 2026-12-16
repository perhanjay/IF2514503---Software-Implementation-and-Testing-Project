const fs = require('node:fs');
const path = require('node:path');
const [graphPath, outputPath, layersPath] = process.argv.slice(2);
const {nodes, edges} = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
const layersData = fs.existsSync(layersPath) ? JSON.parse(fs.readFileSync(layersPath, 'utf8')) : [];
const layerList = (layersData.layers ?? layersData).map(({id, name, description}) => ({id, name, description}));
const indexed = new Map(nodes.map(node => [node.id, node]));
const outgoing = new Map(nodes.map(({id}) => [id, new Set()]));
const incoming = new Map(nodes.map(({id}) => [id, new Set()]));
const dependencies = new Map(nodes.map(({id}) => [id, new Set()]));
for (const {source, target, type, direction} of edges) {
  if (!outgoing.has(source) || !incoming.has(target)) continue;
  outgoing.get(source).add(target);
  incoming.get(target).add(source);
  if (['imports', 'calls'].includes(type) && (direction ?? 'forward') === 'forward') dependencies.get(source).add(target);
}
function ranking(adjacency, key) {
  return nodes.map(({id,name}) => ({id,name,[key]:adjacency.get(id).size})).sort((a,b) => b[key]-a[key] || a.id.localeCompare(b.id));
}
const fanIn = ranking(incoming, 'fanIn');
const fanOut = ranking(outgoing, 'fanOut');
const highFanOut = new Set(fanOut.slice(0, Math.ceil(nodes.length/10)).map(({id}) => id));
const lowFanInThreshold = fanIn[Math.floor(nodes.length*0.75)]?.fanIn ?? 0;
const entryNames = /^(index\.(ts|js|php)|main\.(ts|js|go|py|rs|cpp|c)|app\.(ts|js|py)|server\.(ts|js)|mod\.rs|manage\.py|wsgi\.py|asgi\.py|run\.py|__main__\.py|Application\.java|Main\.java|Program\.cs|config\.ru|App\.swift|Application\.kt)$/;
const candidates = nodes.filter(({type, filePath}) => filePath && ['file','document'].includes(type)).flatMap(({id,type,name,filePath,summary}) => {
  const segments = filePath.split('/');
  if (type === 'document') {
    const score = filePath === 'README.md' ? 5 : segments.length === 1 && filePath.endsWith('.md') ? 2 : 0;
    return score ? [{id,name,summary,score}] : [];
  }
  const entry = entryNames.test(path.posix.basename(filePath));
  const shallow = segments.length <= 2;
  const high = highFanOut.has(id);
  const low = incoming.get(id).size <= lowFanInThreshold;
  const score = (entry ? 3 : 0) + Number(shallow) + Number(high) + Number(low);
  return [{id,name,summary,score}];
}).sort((a,b) => b.score-a.score || Number(b.id === 'document:README.md')-Number(a.id === 'document:README.md') || outgoing.get(b.id).size-outgoing.get(a.id).size || a.id.localeCompare(b.id));
const startNode = candidates.find(({id}) => indexed.get(id).type === 'file')?.id;
const order = startNode ? [startNode] : [];
const depthMap = startNode ? {[startNode]: 0} : {};
const byDepth = {};
for (let index = 0; index < order.length; index++) {
  const source = order[index];
  const depth = depthMap[source];
  (byDepth[depth] ??= []).push(source);
  for (const target of dependencies.get(source)) {
    if (Object.hasOwn(depthMap, target)) continue;
    depthMap[target] = depth+1;
    order.push(target);
  }
}
const groups = {documentation:['document'], infrastructure:['service','pipeline','resource'], data:['table','schema','endpoint'], config:['config']};
const nonCodeFiles = Object.fromEntries(Object.entries(groups).map(([group, types]) => [group, nodes.filter(({type}) => types.includes(type)).map(({id,name,type,summary}) => ({id,name,type,summary}))]));
const clusters = [];
const clusterKeys = new Set();
for (const [source, targets] of dependencies) {
  for (const target of targets) {
    if (source >= target || !dependencies.get(target).has(source)) continue;
    const members = [source,target];
    const potentials = [...new Set([...outgoing.get(source), ...outgoing.get(target), ...incoming.get(source), ...incoming.get(target)])].sort();
    for (const candidate of potentials) {
      if (members.length >= 5) break;
      const connections = members.filter(member => outgoing.get(candidate).has(member) || incoming.get(candidate).has(member));
      if (!members.includes(candidate) && connections.length >= 2) members.push(candidate);
    }
    const key = members.sort().join('\0');
    if (clusterKeys.has(key)) continue;
    clusterKeys.add(key);
    const edgeCount = members.reduce((sum,member) => sum+members.filter(targetId=>outgoing.get(member).has(targetId)).length,0);
    clusters.push({nodes:members,edgeCount});
  }
}
clusters.sort((a,b) => b.edgeCount-a.edgeCount);
const nodeSummaryIndex = Object.fromEntries(nodes.map(({id,name,type,summary}) => [id,{name,type,summary}]));
const stats = {scriptCompleted:true, entryPointCandidates:candidates.slice(0,5), fanInRanking:fanIn.slice(0,20), fanOutRanking:fanOut.slice(0,20), bfsTraversal:{startNode,order,depthMap,byDepth}, nonCodeFiles, clusters:clusters.slice(0,10), layers:{count:layerList.length,list:layerList}, nodeSummaryIndex, totalNodes:nodes.length, totalEdges:edges.length};
fs.writeFileSync(outputPath, JSON.stringify(stats,null,2)+'\n');
