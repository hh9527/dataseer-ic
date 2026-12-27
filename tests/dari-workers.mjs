import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';

const [model,database]=process.argv.slice(2).map(path=>resolve(path));
const plugin=process.argv[4]?resolve(process.argv[4]):new URL('../vendors/dari/dist/dsh-plugin-dari/lib/index.mjs',import.meta.url);
// Check the published bundle as well as the behavior of its worker entry points.
const bundle=readFileSync(plugin,'utf8');
for(const retired of ['startProofs','replayModel','compileQueryAst','createQuerySession','Missing model resolution','Invalid query export path']){
  assert.ok(!bundle.includes(retired),`Legacy compiler bundled in DSH: ${retired}`);
}
const compiler=new Worker(plugin,{workerData:{dariModelWorker:true,model,dialect:'Sqlite'}});
const executor=new Worker(plugin,{workerData:{dariExecutionWorker:true,dialect:'Sqlite'}});
async function request(worker,request){
  const reply=once(worker,'message',{signal:AbortSignal.timeout(65000)});
  worker.postMessage({request});
  const [{result,error}]=await reply;
  if(error)throw Error(error);
  return result;
}
const context={epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'};
try {
  await assert.rejects(request(compiler,{method:'prepare',source:'answer tree! { Nope [] };'}),/Unknown component/);
  const source=readFileSync('exam/questions/D1/D1-004.dari','utf8');
  const artifact=await request(compiler,{method:'prepare',source,context});
  assert.equal(artifact.format,'dari-js');
  assert.ok(artifact.manifest.nodes.answer && artifact.executable.length);
  for(const key of ['host','model','resolutions','context','executor'])assert.ok(!(key in artifact),key);
  await compiler.terminate();
  const run={method:'resolve',model,database,source,artifact,context,contextContractId:'dari-context/v2',interactiveAnswer:true};
  for(const patch of [{sourceDigest:'other'},{dialect:'Uql'},{hostContractId:'other'},{modelContractId:'other'},{modelImplementationId:'other'},{contextContractId:'other'}]){
    await assert.rejects(request(executor,{...run,artifact:{...artifact,...patch}}),/execution contracts|integrity mismatch/);
  }
  const result=await request(executor,run);
  assert.ok(result.answerHtml.length);
  const widget=result.answerWidgets.find(w=>w.interactive==='viewport');
  assert.ok(widget);
  const viewport={method:'viewport',deliveryId:result.deliveryId,instanceId:widget.instanceId,revision:1,offset:0,windowSize:5};
  const page=await request(executor,viewport);
  assert.equal(page.widgetId,widget.widgetId);
  assert.ok(page.fetched<=5);
  await assert.rejects(request(executor,viewport),/Stale viewport revision/);
  await request(executor,{method:'release',deliveryId:result.deliveryId});
  await assert.rejects(request(executor,{...viewport,revision:2}),/Delivery expired/);
  console.log('Worker artifact loaded after compiler shutdown. Answer, viewport and contract checks passed.');
} finally {
  await Promise.all([compiler.terminate(),executor.terminate()]);
}
