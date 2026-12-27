import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration,createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model,database] = process.argv.slice(2);
const alarms = 'from(ic::CURRENT_ALARM as a)';
const active = `${alarms} |> filter(a.cleared == ic::AlarmCleared::Uncleared)`;
const declare = input => `data active=query! {${input}};`;
const consumer = (input,steps,table=false) => `data result=query! {${input} |> ${steps}};
  answer tree! {Answer [${table ? 'Table(data=result)' : 'UseValue(ref=result)'}]};`;
const rebound = 'from(active as b)';
const critical = 'filter(b.severity == ic::AlarmSeverity::Critical)';
const join = 'connect(deny_none(b->main_device) as d)';
const optional = 'connect(allow_none(b->main_device) as d)';
const parameters = 'type Params=Schema({prefix:String,excluded:String}); data params:Params=input();';

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(text,inputs={}) {
    const artifact = compiler.compile(text);
    assert.ok(!Object.hasOwn(artifact.manifest.plans,'active'),'intermediate must not be materialized');
    const host = createExecution({model,database,dialect,
      uql:dialect==='Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,text);
    try {
      const result = await resolve(host.program,inputs,{model:host.executor,contextContractId:artifact.contextContractId});
      return result.values;
    } finally { await host.close(); }
  }
  async function compare(steps,{input=active,table=false,bare=false,params}={}) {
    const prefix = params ? parameters : '';
    const inputs = params ? {params} : {};
    const inline = prefix + consumer(input,steps.replaceAll('b.','a.').replaceAll('b->','a->'),table);
    const named = prefix + declare(input) + consumer(bare ? 'active' : rebound,steps,table);
    const expected = (await run(inline,inputs)).result;
    const actual = (await run(named,inputs)).result;
    assert.deepEqual(actual,expected,`${dialect} ${named}`);
    return actual;
  }
  try {
    const total = await compare('count()',{bare:true});
    const high = await compare(`${critical} |> count()`);
    assert.ok(high>0 && high<total);
    assert.equal(await compare('filter($.severity == ic::AlarmSeverity::Critical) |> count()',{bare:true}),high);
    const groups = await compare(`group_by({level:allow_none(b.severity)})
      |> project({level:$.level,n:count()}) |> order_by(asc($.level)) |> top(10)`,{table:true});
    assert.equal(groups.reduce((n,row)=>n+row.n,0),total);
    assert.equal(groups.find(row=>row.level?.tag==='Critical').n,high);
    // A preceding key cannot shadow an input read in the next key. Inside
    // count_distinct, alarm_name also denotes the row, not the severity key.
    const shadow = row => `group_by({alarm_name:allow_none(${row}.severity)})
      |> project({names:count_distinct(${row}.alarm_name),level:$.alarm_name,n:count()})
      |> order_by(asc($.level)) |> top(10)`;
    const shadowed = await compare(shadow('b'),{table:true});
    assert.deepEqual((await run(declare(active)+consumer('active',shadow('$'),true))).result,shadowed);
    assert.deepEqual(shadowed.map(({level,n})=>({level,n})),groups);
    assert.ok(shadowed.some(row=>row.names>1));
    const keys = row => `group_by({severity:${row}.cleared,level:allow_none(${row}.severity)})
      |> project({status:$.severity,level:$.level,n:count()}) |> order_by(asc($.level)) |> top(10)`;
    const keyed = await compare(keys('b'),{table:true});
    assert.deepEqual((await run(declare(active)+consumer('active',keys('$'),true))).result,keyed);
    assert.deepEqual(keyed.map(({level,n})=>({level,n})),groups);
    assert.ok(keyed.every(row=>row.status.tag==='Uncleared'));
    const rows = await compare(`project({id:b.alarm_sequence_number,name:b.alarm_name,time:b.occurred_at})
      |> order_by(asc($.id)) |> top(5)`,{table:true});
    assert.equal(rows.length,5);
    const joined = await compare(`${join} |> count()`);
    const devices = await compare(`${join} |> count_distinct(d.device_id)`);
    assert.ok(devices>0 && devices<joined && joined<=total);
    // Multiple endpoints still define one bag. Counting it needs no receiver.
    const linked = `${active} |> connect(deny_none(a->main_device) as d)`;
    assert.equal(await compare('count()',{input:linked,bare:true}),joined);
    const missing = await compare(`${optional} |> filter(is_none(d.device_id)) |> count()`,{input:alarms});
    assert.ok(missing>0);
    assert.equal(await compare(`${optional} |> count()`,{input:alarms}),
      missing + await compare(`${join} |> count()`,{input:alarms}));
    const empty = `${active} |> filter(a.cleared != ic::AlarmCleared::Uncleared)`;
    assert.equal(await compare('count()',{input:empty,bare:true}),0);
    assert.deepEqual(await compare('project({id:b.alarm_sequence_number}) |> order_by(asc($.id)) |> top(5)',
      {input:empty,table:true}),[]);
    const fanFilter = 'filter(exists(b->fans)) |> count()';
    const fanDevices = 'from_union!(ic::AbstractDevice + ic::WithFan,ic::ALL_DEVICES as a)';
    assert.ok(await compare(fanFilter,{input:fanDevices})>0);

    // Both parameter slots must survive import. Use real names, so swapping
    // the producer and consumer bindings changes the selected population.
    const name = rows[0].name;
    const countNames = (prefix,excluded) => compare('filter(b.alarm_name != params.excluded) |> count()',{
      input:`${active} |> filter(starts_with(a.alarm_name,params.prefix))`,params:{prefix,excluded}});
    assert.ok(await countNames(name,'')>0);
    assert.equal(await countNames('__no_alarm__',name),0);
    assert.ok(await countNames('',name)<total);

    // Independent consumers must not mutate the shared restriction or scope.
    const shared = named => `${named ? declare(active) : ''}
      data n=query! {${named ? 'active' : active} |> count()};
      data severe=query! {${named ? rebound : active} |> ${named ? critical : critical.replace('b.','a.')} |> count()};
      data others=query! {${named ? 'from(active as c)' : active} |> filter(${named ? 'c' : 'a'}.severity != ic::AlarmSeverity::Critical) |> count()};
      answer tree! {Answer [UseValue(ref=n),UseValue(ref=severe),UseValue(ref=others)]};`;
    for (const named of [false,true]) {
      const {n,severe,others} = await run(shared(named));
      assert.deepEqual([n,severe,others],[total,high,total-high]);
    }

    const reject = (text,reason) => assert.throws(()=>compiler.compile(text),reason,`${dialect} ${text}`);
    reject(declare(active)+consumer(rebound,'filter(a.alarm_name != "") |> count()'),/unknown alias a|expired alias a/);
    reject(declare(active)+consumer('active','filter(a.alarm_name != "") |> count()'),/unknown alias a|expired alias a/);
    reject(declare(fanDevices.replace(' + ic::WithFan',''))+consumer(rebound,fanFilter),/requires ic::WithFan/);
    reject(declare(active)+'answer tree! {Answer [Table(data=active)]};',/expected a projection/);
    const ambiguous = e => e.diagnostics?.[0]?.code==='projected-row-not-bound'
      && e.diagnostics[0].message==='Ambiguous relation endpoint';
    reject(declare(linked)+consumer(rebound,'count()'),ambiguous);
    reject(declare(linked)+consumer('active','project({id:$.device_id}) |> count()'),ambiguous);
    console.log(dialect,'unprojected intermediate query composition passed');
  } finally { await compiler.close(); }
}
