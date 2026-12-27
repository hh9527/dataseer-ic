import {testScalars} from './frontend-scalars.mjs';
import {testEditor} from './frontend-editor.mjs';
import {createServiceHandler} from '../vendors/dari/packages/dari/src/service.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve,resolveWidgetViewport} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration,createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
const [model,database]=process.argv.slice(2);
const compiler=await createIntegration({model,checkOnly:true,dialect:'Sqlite'});
await assert.rejects(createIntegration({proofs:{},checkOnly:true}),/requires model/);
await assert.rejects(createServiceHandler({})({method:'check',source:'answer tree! {Answer []};'}),/requires a Dari program compiler/);
const programs=[];
function compile(source,expected){
 const before=compiler.bridge.stats.requests;
 const artifact=structuredClone(compiler.compile(source));
 assert.equal(compiler.bridge.stats.requests-before,1);
 programs.push({source,artifact,expected});
}
try {
 // A compile must not consult any of the previous model proof entry points.
 for(const name of ['compileProgram','resolveNavigation','unionFields'])assert.equal(compiler.checker[name],undefined,name);
 for(const name of ['proofs','startProofs','resetProofs','compileQueryAst','checkWire'])assert.equal(compiler.bridge[name],undefined,name);
 testEditor(compiler);
 const view = `query! {from(ic::NETWORK_DEVICE as d) |> project({id:d.id,name:d.name,ip:d.ip_address})
   |> order_by(asc($.id)) |> fit_to_view()}`;
 const selfLabels=`data rows=${view}; data labels=rows;
  answer tree! {Answer [Table(data=rows,spec={columns:[$.id,$.ip],value_labels:{id:$.id.lookup!(labels,["name","ip"])}})]};`;
 compile(selfLabels);
 assert.throws(()=>compiler.compile(selfLabels.replace('labels=rows',`labels=${view}`)),/presentation-bound/);

 compile(`data labels=[{value:"A",label:"设备甲"},{value:"B",label:"设备乙"}];
  data names=labels; data found="A".lookup!(names) |> unwrap_or("其他");
  data rows=table([{id:"B"}]);
  answer tree! {Answer [UseValue(ref=found),Table(data=rows,spec={value_labels:{id:$.id.lookup!(labels)}})]};`,/设备甲[\s\S]*设备乙/);
 compile(`data found=lookup!(False,[{value:True,label:7}]) |> unwrap_or(42);
  answer tree! {Answer [UseValue(ref=found)]};`,/42/);
 for(const [expr,reason] of [
  ['lookup!(1,[{value:True,label:"a"}])',/key type/],
  ['lookup!(1,[{value:1,label:1},{value:2,label:"b"}])',/same type/],
  ['lookup!(0,[{value:0,label:"a"},{value:-0,label:"b"}])',/duplicate lookup key/],
  ['lookup!(1,[{value:1+0,label:"b"}])',/static scalar/],
 ])assert.throws(()=>compiler.compile(`data v=${expr}; answer tree! {Answer []};`),reason);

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
 const table=`type Params = Schema({prefix:String}); data params:Params = input();
  data rows = query! { from(ic::NETWORK_DEVICE as d) |> filter(starts_with(d.name, params.prefix))
   |> project({name:d.name}) |> order_by(asc($.name)) |> top(1)`;
 const project=(tail,projection)=>`${table}${tail} };
  data result = ${projection} |> unwrap_or("empty");
  answer tree! { Answer [UseValue(ref=result)] };`;
 compile(project(' |> into_opt()', 'map_opt(rows,$.name)'), /empty/);
 for(const projection of ['map_opt(rows |> into_opt(),$.name)','rows |> into_opt() |> map_opt($.name)','map_opt(into_opt(rows),$.name)']) {
  compile(project('',projection), /empty/);
 }
 assert.throws(()=>compile(project('','map_opt(rows,$.name)')),/optional row/);
 assert.throws(()=>compile(project('','rows |> into_opt() |> map_opt($.missing)')),/unknown result column/);
 assert.throws(()=>compile(project('','map_opt(rows |> into_opt(),$.name)').replace('top(1)','top(2)')),/cardinality|at most one/);
 const local=(rows,expr)=>`type Row=Schema({name:String});
  data rows:Table(Row)=table([${rows}]); data alias=rows;
  ${expr} answer tree! {Answer [UseValue(ref=result)]};`;
 const optional='data result=alias |> into_opt() |> map_opt($.name) |> unwrap_or("absent");';
 const exact='data one=alias |> into_one(); data result=one.name;';
 compile(local('',optional),/absent/);
 compile(local('{name:"local"}',optional),/local/);
 compile(local('{name:"single"}',exact),/single/);
 assert.throws(()=>compile(local('',exact)),/exactly one/);
 assert.throws(()=>compile(local('{name:"a"},{name:"b"}',optional)),/at most one/);
 compile(`data ctx = context! { now: Context::Now };
  data day = rolling_range(ctx.now, days(1));
  data fragment = tree! { [] };
  data seq = tree! { [p ["one"], [], p ["two"]] };
  answer tree! {Answer [if contains(day,ctx.now - hours(1)) [p ["inside"]] else []] };`,/inside/);
 compile(`data stamp=instant_from_epoch_millis(0); data tz=TimeZone("UTC");
  data fmt={time_zone:tz,date_style:DateStyle::Time}; data alias=fmt;
  data maybe=1/2;
  answer tree! {Answer [if let Some(tz)=maybe [UseValue(ref=stamp,format=alias)] else []]};`,/00:00:00/);
 compile(`data share=ratio(GB(1),MB(2000));
  answer tree! {Answer [if let Some(fraction)=share [
    if contains(rolling_range(instant_from_epoch_millis(500),seconds(1)),instant_from_epoch_millis(0)) [
      UseValue(ref=fraction)
    ] else []
  ] else []]};`,/50(?:\.0+)?%/);
 compile(readFileSync('exam/questions/D1/D1-004.dari','utf8'));
} finally {await compiler.close()}
const context={epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'};
let firstMatch;
for (const {source,artifact,expected} of programs) {
 const host=createExecution({model,database,dialect:'Sqlite'},artifact,source);
 try {
  const options={model:host.executor,contextContractId:artifact.contextContractId,context,interactiveAnswer:true};
  const input=source.includes('data params:Params');
  const answer=await resolve(host.program,input?{params:{prefix:'__no_matching_device__'}}:{},options);
  if(input){
   const match=await resolve(host.program,{params:{prefix:''}},options);
   assert.doesNotMatch(match.answerHtml,/empty/);
   firstMatch??=match.answerHtml;
   assert.equal(match.answerHtml,firstMatch);
  }
  if(expected)assert.match(answer.answerHtml,expected);
  else {
   const widget=answer.answerWidgets.find(w=>w.interactive==='viewport');
   assert.ok(widget);
   const page=await resolveWidgetViewport(host.program,{},{...options,widgetId:widget.widgetId,offset:0,windowSize:5});
   assert.ok(page.fetched<=5);
  }
 } finally {await host.close()}
}
console.log('Telora-only programs executed after compiler shutdown, including input, optional rows, calendar and viewport.');
