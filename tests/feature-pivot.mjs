import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const query = (projection, steps = '') => `
  data ctx = context! {now:Context::Now};
  data span = time_window(ctx.now,TimeZone("UTC"),{unit:TimeUnit::Hour,count:24,mode:WindowMode::Complete});
  data trend = query! {
    from(ic::NETWORK_DEVICE_KPI as k)
    |> filter(in_range(k.ts,span))
    |> filter(is_some(k.cpu_usage))
    |> group_by({bucket:time_bucket(k.ts,BucketUnit::Hour), key:k.res_id})
    |> project({${projection}})
    ${steps}
    |> pivot({index:$.hour,columns:$.device,values:$.cpu,max_columns:3,
              rank_columns:[desc(window_measure($.cpu)),asc($.device)]})
    |> fit_to_view()
  };
  answer tree! {Answer [LineChart(data=trend)]};`;
const direct = 'hour:$.bucket,device:$.key,cpu:avg(k.cpu_usage)';
const renamed = query('t:$.bucket,id:$.key,v:avg(k.cpu_usage)', `
  |> project({reading:$.v,series:$.id,stamp:$.t})
  |> project({hour:$.stamp,device:$.series,cpu:$.reading})
  |> order_by(asc($.hour),asc($.device))`);

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      const result = await resolve(host.program, {}, {model:host.executor,context:{epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'},contextContractId:artifact.contextContractId});
      return result.answer;
    } finally { await host.close(); }
  }
  try {
    const baseline = await run(query(direct));
    assert.ok(baseline.length > 0);
    assert.equal(await run(renamed),baseline);
    assert.throws(() => compiler.compile(query(direct,'|> order_by(asc($.hour)) |> top(4)')),
      /window ranking requires the original observations/);
    assert.throws(() => compiler.compile(query('hour:$.bucket,device:$.key,cpu:$.bucket')),
      /window ranking requires a replayable aggregate value/);
    console.log(dialect, 'pivot replay and alias propagation passed');
  } finally { await compiler.close(); }
}

// Deliberately tie all three series. Lexical order would choose Cdp, while
// the model declares Lldp first. The same axis also controls page boundaries.
for (const dialect of ['Sqlite','Uql']) {
  const {bridge,request} = await openModelSession(model,dialect);
  const db = new DatabaseSync(':memory:');
  const step = (kind,body) => ({id:kind,kind,body});
  const record = fields => ({kind:'record',fields:Object.entries(fields).map(([name,value])=>({name,value}))});
  const member = member => ({kind:'member',node:'k',member});
  const output = name => ({kind:'output',name});
  const scan = {source:{kind:'scan',root:'k',nodes:[{id:'k',dataset:'ic::PHYSICAL_LINK'}]},steps:[
    step('filter',{kind:'call',name:'is_some',args:[member('created_from')]}),
    step('project',record({origin:member('created_from'),label:member('name')}))]};
  function plan(rank_columns,viewport,flip=false) {
    const axes = {t:output(flip?'origin':'label'),k:output(flip?'label':'origin')};
    const excluded = {kind:'parameter',index:0,input_type:'String',nullable:false,logical:'String'};
    const steps = [step('filter',{kind:'binary',op:'!=',left:output('label'),right:excluded}),
      step('group_by',record(axes)),
      step('project',record({t:output('t'),k:output('k'),v:{kind:'call',name:'count',args:[]}})),
      step('pivot',{index:'t',columns:'k',values:'v',max_rows:10,max_columns:rank_columns?1:3,rank_columns})];
    if (viewport) steps.push(step('viewport',{}));
    return request('ontology/model',{method:'transform',input:{dialect,max_rows:bridge.contract.default_max_rows,
      intent:{source:{kind:'regroup',inputs:[scan]},steps}}});
  }
  function execute(p,overview=false,offset=0) {
    const fragments = overview?p.overview_prefix:p.prefix;
    const sql = fragments.map(f=>f.sql).join('')+(overview?p.overview_sql:p.sql);
    if (dialect === 'Uql') {
      assert.doesNotMatch(sql,/ORDER BY\s+(?:[^,()]+,\s*)*\(*\s*CASE\b/i);
      assert.match(sql,/CASE `(?:k|t)` .*? END\) AS __(?:key|index)_order/i);
      assert.match(sql,/DENSE_RANK\(\) OVER \(ORDER BY __key_order\)/i);
    }
    const args = fragments.flatMap(f=>f.bindings??[]);
    const page = overview ? {__dari_overview_offset:0,__dari_overview_window:0,__dari_overview_buckets:1} :
      p.viewport ? {__dari_viewport_limit:2,__dari_viewport_offset:offset} : {};
    assert.match(sql,/:__dari_0\b/);
    page.__dari_0 = 'excluded';
    const stmt = db.prepare(sql);
    const rows = dialect === 'Uql' ? stmt.all(page,...args) :
      stmt.all({...page,...Object.fromEntries(args.map((v,i)=>['?'+(i+1),v]))});
    for (const row of rows) assert.ok(!Object.keys(row).some(k=>k.startsWith('__')));
    return rows;
  }
  try {
    db.exec('CREATE TABLE EnterprisePhysicalLink(linkType INTEGER,name TEXT)');
    const insert = db.prepare('INSERT INTO EnterprisePhysicalLink VALUES (?,?)');
    for (const code of [4,2,1]) for (const label of ['a','a','b']) insert.run(code,label);
    for (let i=0;i<5;i++) insert.run(4,'excluded');
    const order = ['Lldp','Sbs','Cdp'];
    for (const mode of [undefined,'SumDescKeyAsc','FirstLastDeclineDescKeyAsc','WindowMeasureDescKeyAsc']) {
      const plain = plan(mode,false), page = plan(mode,true);
      assert.deepEqual(plain.prefix,page.prefix);
      if (dialect === 'Uql') {
        const ctes = plain.prefix.map(f=>f.sql).join('');
        if (mode === 'SumDescKeyAsc') {
          assert.match(ctes,/CASE WHEN __key_sum IS NULL THEN 1 ELSE 0 END AS __missing/);
          assert.match(ctes,/ORDER BY __missing ASC, __key_sum DESC, __key_order ASC/);
        } else if (mode === 'FirstLastDeclineDescKeyAsc') {
          assert.match(ctes,/CASE WHEN pivot_value IS NULL THEN 1 ELSE 0 END AS __missing/);
          for (const direction of ['ASC','DESC']) {
            assert.ok(ctes.includes(`ORDER BY __missing ASC, __index_order ${direction}`));
          }
          assert.match(ctes,/ORDER BY __decline DESC, __key_order ASC/);
        } else if (mode === 'WindowMeasureDescKeyAsc') {
          assert.equal(ctes.match(/__pivot_rank_src AS \(/g)?.length,1);
          assert.match(ctes,/SELECT DISTINCT `k` AS pivot_key FROM __pivot_rank_src/);
        }
      }
      const keys = mode ? order.slice(0,1) : order;
      for (const p of [plain,page]) {
        const rows = execute(p);
        assert.deepEqual(rows.map(r=>r.pivot_index),['a','b']);
        for (const [i,row] of rows.entries()) {
          const cells = dialect === 'Uql' ? keys.map((_,j)=>[row[`k${j}`],row[`v${j}`]]) : JSON.parse(row.cells);
          assert.deepEqual(cells,keys.map(k=>[k,2-i]));
          if (mode && p.viewport) assert.equal(row.candidate_count,3);
        }
      }
      const buckets = execute(page,true);
      assert.deepEqual(dialect === 'Uql' ? keys.map((_,i)=>[buckets[0][`k${i}`],buckets[0][`avg${i}`]]) :
        buckets.map(r=>[r.pivot_key,r.avg_v]),keys.map(k=>[k,1.5]));
    }
    const flipped = plan(undefined,true,true);
    assert.deepEqual(execute(plan(undefined,false,true)).map(r=>r.pivot_index),order);
    assert.deepEqual(execute(flipped,false,1).map(r=>r.pivot_index),order.slice(1));
    const [bucket] = execute(flipped,true);
    assert.deepEqual([bucket.first_index,bucket.last_index],['Lldp','Cdp']);
    console.log(dialect,'pivot business order, ties, pages and overview passed');
  } finally { db.close(); await bridge.close(); }
}
