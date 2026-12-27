import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {checkPresentation,checkTable} from './presentation.mjs';
import {nestedSource,nestedWidgets,checkSubmittedDelivery} from './nested-delivery.mjs';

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
const digest=text=>createHash('sha256').update(text).digest('hex');
try {
  await assert.rejects(request(compiler,{method:'prepare',source:'answer tree! { Nope [] };'}),/Unknown component/);
  const source=readFileSync('exam/questions/D1/D1-004.dari','utf8');
  const artifact=await request(compiler,{method:'prepare',source,context});
  const sourceDigest=digest(source);
  assert.equal(artifact.sourceDigest,sourceDigest);
  assert.equal(artifact.format,'dari-js');
  assert.ok(artifact.manifest.nodes.answer && artifact.executable.length);
  for(const key of ['source','host','model','resolutions','context','executor'])assert.ok(!(key in artifact),key);
  const debug='report rep=tree! { Report(title="摘要") ["正文"] }; answer tree! { Answer [UseReport(ref=rep)] };';
  const report=await request(compiler,{method:'prepare',source:debug});
  const nested=await request(compiler,{method:'prepare',source:nestedSource,context});
  await compiler.terminate();
  const run={method:'resolve',model,database,sourceDigest,artifact,context,contextContractId:'dari-context/v2',interactiveAnswer:true};
  await assert.rejects(request(executor,{...run,sourceDigest:digest(source+'\n')}),/source digest mismatch/);
  await assert.rejects(request(executor,{...run,artifact:report}),/source digest mismatch/);
  await assert.rejects(request(executor,{...run,source:source+'\n'}),/does not match source/);
  await assert.rejects(request(executor,{...run,source:null}),/Invalid debug source/);
  await assert.rejects(request(executor,{...run,contextContractId:'wrong'}),/Context contract changed/);
  await assert.rejects(request(executor,{...run,artifact:undefined,source}),/Missing compiled program/);
  await assert.rejects(request(executor,{...run,sourceDigest:undefined,artifact:{...artifact,sourceDigest:digest(debug)}}),/integrity mismatch/);
  for(const patch of [{sourceDigest:'other'},{dialect:'Uql'},{hostContractId:'other'},{modelContractId:'other'},{modelImplementationId:'other'},{contextContractId:'other'}]){
    await assert.rejects(request(executor,{...run,sourceDigest:undefined,artifact:{...artifact,...patch}}),/execution contracts|integrity mismatch/);
  }
  for(const debugFields of [{sourceDigest:undefined},{source:debug}]){
    const result=await request(executor,{...run,artifact:report,sourceDigest:digest(debug),...debugFields});
    const html=result.artifacts['rep.html'];
    assert.equal(html.includes('report rep='),'source' in debugFields);
    assert.ok(html.includes(digest(debug)));
  }
  const result=await request(executor,run);
  assert.ok(result.answerHtml.length);
  checkPresentation(result.answerTree,result.answerWidgets,true);
  const widget=result.answerWidgets.find(w=>w.interactive==='viewport');
  assert.ok(widget);
  const viewport={method:'viewport',deliveryId:result.deliveryId,instanceId:widget.instanceId,revision:1,offset:0,windowSize:5};
  const page=await request(executor,viewport);
  assert.equal(page.widgetId,widget.widgetId);
  assert.ok(page.fetched<=5);
  assert.ok(!('tableHtml' in page));
  checkTable(page.tablePayload,page.fetched);
  await assert.rejects(request(executor,viewport),/Stale viewport revision/);
  await request(executor,{method:'release',deliveryId:result.deliveryId});
  await assert.rejects(request(executor,{...viewport,revision:2}),/Delivery expired/);
  const active=await request(executor,{...run,artifact:nested,sourceDigest:digest(nestedSource)});
  nestedWidgets(active.answerTree,active.answerWidgets);
  await request(executor,{method:'release',deliveryId:active.deliveryId});
  console.log('Source-free execution after compiler shutdown. Digest, debug source, answer, viewport and contract checks passed.');
} finally {
  await Promise.all([compiler.terminate(),executor.terminate()]);
}

// Exercise the actual submit boundary with a valid artifact for a different draft.
const {apply}=await import(plugin);
const dir=mkdtempSync(resolve(tmpdir(),'dari-submit-'));
const home=process.env.DSH_HOME;
const original=Worker.prototype.postMessage;
const disposers=[],runs=[],files=new Map();
let submit,swap=true;
try {
  process.env.DSH_HOME=dir;
  const source='report rep=tree! { Report(title="摘要") ["正文"] }; answer tree! { Answer [UseReport(ref=rep)] };';
  writeFileSync(resolve(dir,'dari.json'),JSON.stringify({domain:'ic',model,dataFile:database}));
  writeFileSync(resolve(dir,'draft.dari'),source);
  const attachments={
    async saveFile({name,data}){files.set(name,data.toString());return {attachmentId:name,name,bytes:data.length};},
    fileHostPath:({name})=>resolve(dir,name),
  };
  apply({
    effect(fn){const dispose=fn();if(typeof dispose==='function')disposers.push(dispose);},
    on(){return ()=>{};},get:key=>key==='attachments'?attachments:undefined,
    tools:{register(tool){if(tool.name==='dari_submit')submit=tool;}},
  },{dari:{dialect:'Sqlite'}});
  Worker.prototype.postMessage=function(message,...args){
    const req=message?.request;
    if(req?.method==='prepare'&&swap)message={...message,request:{...req,source:req.source+'\n'}};
    if(req?.method==='resolve')runs.push(req);
    return original.call(this,message,...args);
  };
  const messages=[];
  const execute=()=>submit.execute({src_path:'draft.dari'},{agent:{session:{id:'submit',header:{cwd:dir}},inject(m){messages.push(m);}}});
  await assert.rejects(execute(),/source digest mismatch/);
  assert.equal(runs.length,0);
  swap=false;
  await execute();
  assert.equal(runs.length,1);
  assert.ok(!('source' in runs[0]));
  assert.equal(runs[0].sourceDigest,digest(source));
  const html=files.get([...files.keys()].find(name=>name.endsWith('-answer.html')));
  assert.ok(html.includes(digest(source))&&!html.includes('data-dari-source'));
  console.log('dari_submit rejected a swapped artifact before execution and delivered without source.');
  writeFileSync(resolve(dir,'draft.dari'),nestedSource);
  await execute();
  assert.equal(messages.length,2);
  await checkSubmittedDelivery({messageSource:messages[1].source,files,sourceHash:digest(nestedSource)});
  console.log('Nested v2 delivery, signed payload, independent pages and revisions passed.');
} finally {
  Worker.prototype.postMessage=original;
  for(const dispose of disposers.reverse())await dispose();
  if(home===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=home;
  rmSync(dir,{recursive:true,force:true});
}
