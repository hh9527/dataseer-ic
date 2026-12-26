import assert from 'node:assert/strict';
import {globSync,readFileSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
const [model,mode]=process.argv.slice(2);
if(!mode){
  for(const api of ['compile','compileFrontend']){
    const run=spawnSync(process.execPath,[...process.execArgv,process.argv[1],model,api],{stdio:'inherit'});
    if(run.status!==0)throw run.error??Error(`${api} failed (${run.status})`);
  }
}else{
  assert.ok(['compile','compileFrontend'].includes(mode));
  const files=globSync('exam/questions/D[1-6]/D?-???.md').sort();
  const sources=files.map(f=>readFileSync(f.replace(/\.md$/,'.dari'),'utf8'));
  assert.equal(sources.length,237);
  const rss=()=>Math.round(process.memoryUsage.rss()/1048576);
  const initial=rss(),start=performance.now();
  const host=await createIntegration({model,dialect:'Sqlite',checkOnly:true});
  try{
    const ready=performance.now(),readyRssMiB=rss();
    host[mode](sources[0]);
    const first=performance.now(),firstRssMiB=rss();
    const requests=host.bridge.stats.requests;
    const timings=sources.map(source=>{
      const before=performance.now();
      const artifact=host[mode](source);
      const ms=performance.now()-before;
      assert.ok(artifact.bindings.get(artifact.answer));
      return ms;
    }).sort((a,b)=>a-b);
    const calls=host.bridge.stats.requests-requests;
    if(mode==='compileFrontend')assert.equal(calls,sources.length);
    console.log(JSON.stringify({mode,modelBytes:statSync(model).size,initMs:ready-start,firstMs:first-ready,
      warmPrograms:timings.length,requests:calls,totalMs:timings.reduce((a,b)=>a+b),medianMs:timings[118],p95Ms:timings[225],
      initialRssMiB:initial,readyRssMiB,firstRssMiB,finalRssMiB:rss(),peakRssMiB:Math.round(process.resourceUsage().maxRSS/1024)}));
  }finally{await host.close()}
}
