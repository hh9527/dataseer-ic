import assert from 'node:assert/strict';
import {globSync,readFileSync,statSync} from 'node:fs';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
const [model,mode='compile']=process.argv.slice(2);
assert.equal(mode,'compile');
let executableBytes=0,plans=0;
const files=globSync('exam/questions/D[1-6]/D?-???.md').sort();
const sources=files.map(f=>readFileSync(f.replace(/\.md$/,'.dari'),'utf8'));
assert.equal(sources.length,237);
const rss=()=>Math.round(process.memoryUsage.rss()/1048576);
const initial=rss(),start=performance.now();
const host=await createIntegration({model,dialect:'Sqlite',checkOnly:true});
try{
  const compile=source=>host.compile(source);
  const ready=performance.now(),readyRssMiB=rss();
  compile(sources[0]);
  const first=performance.now(),firstRssMiB=rss();
  const requests=host.bridge.stats.requests;
  const timings=sources.map(source=>{
    const before=performance.now();
    const artifact=compile(source);
    const ms=performance.now()-before;
    assert.equal(artifact.format,'dari-js');
    assert.ok(artifact.manifest.nodes[artifact.manifest.root]);
    executableBytes+=Buffer.byteLength(artifact.executable);
    plans+=Object.keys(artifact.manifest.plans).length;
    return ms;
  }).sort((a,b)=>a-b);
  const calls=host.bridge.stats.requests-requests;
  assert.equal(calls,sources.length);
  console.log(JSON.stringify({mode,executableBytes,plans,modelBytes:statSync(model).size,initMs:ready-start,firstMs:first-ready,
    warmPrograms:timings.length,requests:calls,totalMs:timings.reduce((a,b)=>a+b),medianMs:timings[118],p95Ms:timings[225],
    initialRssMiB:initial,readyRssMiB,firstRssMiB,finalRssMiB:rss(),peakRssMiB:Math.round(process.resourceUsage().maxRSS/1024)}));
}finally{await host.close()}
