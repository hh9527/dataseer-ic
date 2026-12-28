import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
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
    await checkRelationInstances(dialect,compiler,run);
    console.log(dialect,'intermediate query composition and relation instances passed');
  } finally { await compiler.close(); }
}

// RFC 0015: the two models declare their parent edges in opposite directions.
// Select actual siblings plus a child whose real parent is outside the selection.
async function checkRelationInstances(dialect,compiler,run) {
  const db = new DatabaseSync(database,{readOnly:true});
  try {
    for (const [dataset,type,table,id,parent,up,down] of [
      ['SITE','SiteById','V_SITE','SITE_ID','REF_PARENT_SUBNET','parent_site','child_sites'],
      ['PON_DEVICE','PonElementById','EntPonElement','id','parentOltResId','parent_pon_device','child_pon_devices'],
    ]) {
      const edges = db.prepare(`SELECT c.${id} child,p.${id} parent FROM ${table} c
        JOIN ${table} p ON c.${parent}=p.${id}
        WHERE NOT EXISTS (SELECT 1 FROM ${table} g WHERE g.${id}=p.${parent})
        ORDER BY parent,child`).all();
      const families = Map.groupBy(edges,row=>row.parent);
      const siblings = [...families.values()].find(group=>group.length>=2);
      assert.ok(siblings,`${dataset} needs siblings`);
      const root = siblings[0].parent;
      const orphan = edges.find(row=>row.parent!==root);
      assert.ok(orphan,`${dataset} needs another parent`);
      const ids = [root,siblings[0].child,siblings[1].child,orphan.child];
      const sql = query => db.prepare(`WITH selected AS (
        SELECT ${id} k,${parent} fk FROM ${table} WHERE ${id} IN (?,?,?,?)
      ) ${query}`).all(...ids).map(row=>({...row}));
      const inputs = {params:{root}};
      const param = `type Params=Schema({root:ic::${type}}); data params:Params=input();`;
      const literals = ids.slice(1).map(key=>`s.id == ic::${type}(${JSON.stringify(key)})`);
      const scan = `from(ic::${dataset} as s) |> filter(s.id == params.root || ${literals.join(' || ')})`;
      const rows = 'from(active as c)';
      const query = (plan,steps,table=false,split=false) => param + declare(plan)
        + (split ? `data peer=query! {${plan}};` : '') + consumer(rows,steps,table);
      const connect = (role,policy='deny_none',from='c',alias='p',target='active') =>
        `connect(${policy}(${from}->${role}),${target} as ${alias})`;
      const inner = sql('SELECT c.k x,p.k y FROM selected c JOIN selected p ON c.fk=p.k ORDER BY x,y');
      const outer = sql('SELECT c.k x,p.k y FROM selected c LEFT JOIN selected p ON c.fk=p.k ORDER BY x,y');
      const children = sql('SELECT c.k x,p.k y FROM selected c JOIN selected p ON p.fk=c.k ORDER BY x,y');
      assert.equal(inner.length,2);
      assert.equal(outer.length,ids.length);
      assert.ok(outer.some(row=>row.x===orphan.child && row.y===null));
      assert.equal(children.length,2);
      assert.equal(children[0].x,children[1].x);
      for (const projected of [false,true]) {
        const plan = projected ? `${scan} |> project({key:s.id})` : scan;
        const key = projected ? 'key' : 'id';
        const label = `${dialect} ${dataset} ${key}`;
        async function compareRows(steps,expected,split=false) {
          const text = query(plan,`${steps} |> order_by(asc($.x),asc($.y)) |> top(20)`,true,split);
          const {result} = await run(text,inputs);
          assert.deepEqual(result,expected,`${label} ${steps}`);
        }
        for (const [role,policy,expected] of [[up,'deny_none',inner],[up,'allow_none',outer],[down,'deny_none',children]]) {
          const project = `project({x:c.${key},y:p.${key}})`;
          for (const split of [true,false]) {
            const edge = connect(role,policy,'c','p',split?'peer':'active');
            await compareRows(`${edge} |> ${project}`,expected,split);
          }
          const count = await run(query(plan,`${connect(role,policy)} |> count()`),inputs);
          assert.equal(count.result,expected.length,`${label} ${role} ${policy}`);
        }
        const semi = `filter(exists(c->${down},active))`;
        assert.equal((await run(query(plan,`${semi} |> count()`),inputs)).result,
          sql('SELECT c.k FROM selected c WHERE EXISTS (SELECT 1 FROM selected p WHERE p.fk=c.k)').length);
        // Traversing back down includes both the original child and its sibling.
        const pair = `project({x:c.${key},y:q.${key}})`;
        const siblingPairs = sql(`SELECT c.k x,q.k y FROM selected c JOIN selected p ON c.fk=p.k
          JOIN selected q ON q.fk=p.k ORDER BY x,y`);
        assert.equal(siblingPairs.length,4);
        const descend = connect(down,'deny_none','p','q');
        await compareRows(`${connect(up)} |> ${descend} |> ${pair}`,siblingPairs);
        await compareRows(`${connect(up,'allow_none')} |> filter(is_some(p.${key})) |> ${descend} |> ${pair}`,siblingPairs);
        await compareRows(`${connect(up)} |> ${connect(up,'deny_none','c','q')} |> ${pair}`,inner);
      }
      const reject = (plan,steps,code) => assert.throws(()=>compiler.compile(query(plan,steps)),
        e=>e.diagnostics?.[0]?.code===code,`${dialect} ${dataset} ${steps}`);
      reject(`${scan} |> project({key:s.alias})`,`${connect(up)} |> count()`,'relation-endpoint-mismatch');
      reject(scan,`${connect(dataset==='SITE'?'parent_pon_device':'parent_site')} |> count()`,'unknown-nav-role');
      reject(scan,`${connect(up,'deny_none','c','c')} |> count()`,'model-capability');
      reject(scan,`filter(exists(c->${up},active)) |> project({v:p.id}) |> count()`,'unknown-binding');
      reject(scan,`${connect(down)} |> group_by({k:c.id}) |> project({k:$.k,v:p.id}) |> count()`,'model-grouping');
      // An explicitly matched parent does not prove a separately joined child exists.
      reject(scan,`${connect(up,'allow_none')} |> filter(is_some(p.id))
        |> ${connect(down,'allow_none','c','z')} |> ${connect(up,'deny_none','z','q')} |> count()`,
        'relation-endpoint-nullable-key');
      reject(scan,`${connect(up)} |> project({child:c.id,parent:p.id})
        |> ${connect(down,'deny_none','$','q')} |> count()`,'relation-endpoint-mismatch');
    }
  } finally { db.close(); }
}
