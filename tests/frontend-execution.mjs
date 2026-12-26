import {testScalars} from './frontend-scalars.mjs';
import {testEditor} from './frontend-editor.mjs';
import {createServiceHandler} from '../vendors/dari/packages/dari/src/service.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve,resolveWidgetViewport} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration,createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
const [model,database]=process.argv.slice(2);
const compiler=await createIntegration({model,checkOnly:true,dialect:'Sqlite'});
const programs=[];
function compile(source){
 const before=compiler.bridge.stats.requests;
 const artifact=structuredClone(compiler.compile(source));
 assert.equal(compiler.bridge.stats.requests-before,1);
 programs.push({source,artifact});
}
try {
 // A compile must not consult any of the previous model proof entry points.
 for(const name of ['compileProgram','resolveNavigation','unionFields'])compiler.checker[name]=()=>{throw Error('legacy '+name)};
 testEditor(compiler);
 await testScalars(compiler);
 const handle=createServiceHandler(compiler);
 const initial=compiler.bridge.stats.requests;
 await assert.rejects(handle({method:'check',source:'data n=1;'}),/One answer/);
 assert.equal(compiler.bridge.stats.requests,initial+1);
 const request={method:'check',source:readFileSync('exam/questions/D1/D1-004.dari','utf8')};
 const result=await handle(request);
 assert.ok(result.types.some(t=>t.name==='answer'));
 assert.deepEqual(await handle(request),result);
 assert.equal(compiler.bridge.stats.requests,initial+2);
 assert.throws(()=>compile('data x = round(True); answer tree! { Answer [] };'),/numeric/);
 assert.throws(()=>compile('answer tree! { Answer [Unknown []] };'),/Unknown component/);
 compile(`type Params = Schema({prefix:String}); data params:Params = input();
  data rows = query! { from(ic::NETWORK_DEVICE as d) |> filter(starts_with(d.name, params.prefix))
   |> project({name:d.name}) |> order_by(asc($.name)) |> top(1) |> into_opt() };
  data result = map_opt(rows,$.name) |> unwrap_or("empty");
  answer tree! { Answer [UseValue(ref=result)] };`);
 compile(`data ctx = context! { now: Context::Now };
  data day = rolling_range(ctx.now, days(1));
  data fragment = tree! { [] };
  data seq = tree! { [p ["one"], [], p ["two"]] };
  answer tree! {Answer [if contains(day,ctx.now - hours(1)) [p ["inside"]] else []] };`);
 compile(`data share=ratio(GB(1),MB(2000));
  answer tree! {Answer [if let Some(fraction)=share [
    if contains(rolling_range(instant_from_epoch_millis(500),seconds(1)),instant_from_epoch_millis(0)) [
      UseValue(ref=fraction)
    ] else []
  ] else []]};`);
 compile(readFileSync('exam/questions/D1/D1-004.dari','utf8'));
} finally {await compiler.close()}
const context={epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'};
for (const [i,{source,artifact}] of programs.entries()) {
 const host=createExecution({model,database,dialect:'Sqlite'},artifact,source);
 try {
  const options={model:host.executor,contextContractId:artifact.contextContractId,context,interactiveAnswer:true};
  const answer=await resolve(host.program,i===0?{params:{prefix:'__no_matching_device__'}}:{},options);
  if(i<3)assert.match(answer.answerHtml,[/empty/,/inside/,/50(?:\.0+)?%/][i]);
  else {
   const widget=answer.answerWidgets.find(w=>w.interactive==='viewport');
   assert.ok(widget);
   const page=await resolveWidgetViewport(host.program,{},{...options,widgetId:widget.widgetId,offset:0,windowSize:5});
   assert.ok(page.fetched<=5);
  }
 } finally {await host.close()}
}
console.log('Telora-only programs executed after compiler shutdown, including input, optional rows, calendar and viewport.');
