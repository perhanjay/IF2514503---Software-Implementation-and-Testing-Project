const fs = require('node:fs');
const {createRequire} = require('node:module');
const path = require('node:path');
const pluginRoot = '/tmp/polaris-ua.RP9xj6vJ';
const pluginRequire = createRequire(path.join(pluginRoot,'package.json'));
const ts = pluginRequire('typescript');
const transpile = name => ts.transpileModule(
  fs.readFileSync(path.join(pluginRoot,'packages/dashboard/src/utils',name+'.ts'),'utf8'),
  {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}
).outputText;
const louvainModule = {exports:{}};
new Function('require','module','exports',transpile('louvain'))(pluginRequire,louvainModule,louvainModule.exports);
const containerModule = {exports:{}};
new Function('require','module','exports',transpile('containers'))(
  name=>name==='./louvain'?louvainModule.exports:pluginRequire(name),containerModule,containerModule.exports
);
const {deriveContainers}=containerModule.exports;
const layers=JSON.parse(fs.readFileSync('.ua/intermediate/layers.json','utf8'));
const graph=JSON.parse(fs.readFileSync('.ua/intermediate/assembled-graph.json','utf8'));
const visibleNodes=layers.map(layer=>{
  const active=new Set(layer.nodeIds);
  const nodes=graph.nodes.filter(node=>active.has(node.id)&&node.type==='file');
  const ids=new Set(nodes.map(n=>n.id));
  const edges=graph.edges.filter(edge=>ids.has(edge.source)&&ids.has(edge.target));
  return [layer.id,{nodes,edges}];
});
const lookup=new Map(visibleNodes);
const readLabels=process.argv.includes('--verify')?JSON.parse(fs.readFileSync('.ua/intermediate/container-labels.json','utf8')):[];
const generated=layers.map(({id:layerId})=>{
  const basis=lookup.get(layerId);
  return {layerId,containers:deriveContainers(basis.nodes,basis.edges,readLabels.find(item=>item.layerId===layerId)?.labels??[],"Kelompok",basis).containers};
});
fs.writeFileSync('.ua/tmp/ua-container-basis.json',JSON.stringify(generated,null,2)+'\n');
const fileNames=Object.fromEntries(graph.nodes.map(node=>[node.id,node.name]));
for(const row of generated){
 console.log(row.layerId);
 for(const c of row.containers) console.log(' ',c.id,c.name,c.nodeIds.length,c.nodeIds.map(id=>fileNames[id]).slice(0,9).join(', '));
}
