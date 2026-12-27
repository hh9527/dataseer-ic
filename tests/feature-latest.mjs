import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const scan = 'from(ic::NETWORK_DEVICE_KPI as k)';
const aliases = `|> project({device:k.res_id,reading:k.cpu_usage,mem:k.memory_usage})
  |> project({key:$.device,x:$.reading,y:$.mem})`;
const query = (before, key, cpu, mem) => `data result=query! {
  ${scan} ${before} |> group_by({device:${key}})
  |> project({id:$.device,cpu:latest(${cpu}),mem:latest(${mem}),mean:avg(${cpu})})
  |> order_by(asc($.id)) |> top(5)
}; answer tree! {Answer [Table(data=result)]};`;
const direct = (where) => query(where,'k.res_id','k.cpu_usage','k.memory_usage');
const projected = (where,after='') => query(`${where} ${aliases} ${after}`,'$.key','$.x','$.y');

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      const result = await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId});
      return result.answer;
    } finally { await host.close(); }
  }
  try {
    await observationCases(compiler,dialect);
    for (const where of ['', '|> filter(is_some(k.cpu_usage))']) {
      assert.equal(await run(projected(where)), await run(direct(where)));
    }
    const mixed = projected('').replace('x:$.reading','extra:convert!($.reading,Ratio),x:$.reading');
    assert.equal(await run(mixed),await run(direct('')));
    assert.equal(await run(projected('').replace('reading:k.cpu_usage',
      'extra:convert!(k.cpu_usage,Ratio),reading:k.cpu_usage')),await run(direct('')));
    assert.throws(() => compiler.compile(mixed.replace('convert!($.reading,Ratio)','convert!($.device,Ratio)')),
      /convert|quantity|单位|换算|量纲/);
    assert.equal(await run(mixed.replace('|> group_by','|> filter(is_some($.extra)) |> group_by')),
      await run(projected('', '|> filter(is_some(convert!($.x,Ratio)))')));
    for (const [column,expr] of [['x:$.reading','$.reading'],['reading:k.cpu_usage','k.cpu_usage']]) {
      const required = projected('').replace(column,`${column.split(':')[0]}:deny_none(${expr})`);
      assert.equal(await run(required),await run(direct('|> filter(is_some(k.cpu_usage))')));
    }
    const grouped = `data result=query! {from(ic::PON_PORT_KPI as k)
      |> connect(deny_none(k->olt) as d) |> group_by(k)
      |> project({owner:d.name,port:k.port_name,n:count(),v:latest(k.transmit_optical_power)})
      |> order_by(asc($.owner),asc($.port)) |> top(5)
    }; answer tree! {Answer [Table(data=result)]};`;
    assert.equal(await run(grouped),await run(grouped.replace('group_by(k)','group_by({port:k,owner:d})')));
    assert.throws(() => compiler.compile(grouped.replace('port:k.port_name','port:k.ts')),/分组键无法唯一确定/);
    const global = before => `data result=query! {${scan} ${before}
      |> group_by({}) |> project({cpu:latest(${before ? '$.x' : 'k.cpu_usage'})}) |> into_one()
    }; answer tree! {Answer [UseValue(ref=result.cpu)]};`;
    assert.equal(await run(global(aliases)), await run(global('')));
    assert.equal(await run(projected('', '|> filter(is_some($.x))')),
      await run(direct('|> filter(is_some(k.cpu_usage))')));
    // Extraction and renaming preserve the selected sample population.
    const split = before => `data observations=query! {${scan} ${aliases} ${before}};\n` +
      query('', '$.key', '$.x', '$.y').replace(scan, 'from(observations)');
    const rename = '|> project({key:$.key,x:$.x,y:$.y})';
    const restrict = '|> filter(is_some($.x) && is_some($.y))';
    const expected = await run(direct('|> filter(is_some(k.cpu_usage) && is_some(k.memory_usage))'));
    assert.equal(await run(split(`${restrict} ${rename}`)), expected);
    assert.equal(await run(projected('', `${rename} ${restrict}`)), expected);
    const empty = await run(split('|> filter(is_none($.x) && is_some($.x))'));
    assert.equal(empty, await run(direct('|> filter(is_none(k.cpu_usage) && is_some(k.cpu_usage))')));
    assert.notEqual(empty, await run(direct('')), 'replay restored discarded observations');
    const relative = '|> filter(deny_none($.x > avg($.x,$.key)))';
    const computed = `|> project({key:$.key,x:$.x,y:$.y,r:convert!($.x,Ratio)})
      |> filter(is_some($.r))`;
    const follow = `${rename} |> filter(is_some($.y))`;
    for (const build of [steps=>projected('',steps),split]) {
      assert.equal(await run(build(`${computed} ${follow}`)),expected);
      assert.equal(await run(build(`|> filter(is_some(convert!($.x,Ratio))) ${follow}`)),expected);
      // Later scalar operators cannot restore a population-dependent selection.
      assert.throws(() => compiler.compile(build(`${relative} ${follow}`)), /ordered observation|原始观测/);
    }
    assert.throws(() => compiler.compile(projected('', '|> distinct()')), /ordered observation|原始观测/);
    assert.throws(() => compiler.compile(projected('').replace('latest($.x)', 'latest($.key)')),
      /model observation|采样顺序/);
    const scaled = projected('').replace('x:$.reading','x:convert!($.reading,Ratio)');
    assert.equal(await run(scaled),await run(projected('').replaceAll('($.x)','(convert!($.x,Ratio))')));
    assert.throws(()=>compiler.compile(scaled.replace('avg($.x)','sum($.x)')),/Sum|求和/);
    console.log(dialect, 'latest observation projection passed');
  } finally { await compiler.close(); }
}

// Compare actual model rows, including ties, nulls and sample multiplicity.
// The same clock shares a deterministic tenant tie-break across measures.
async function observationCases(compiler,dialect) {
  const root = mkdtempSync(join(tmpdir(),'dari-observations-'));
  const fixture = join(root,'samples.sqlite');
  async function rows(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database:fixture,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(fixture) : undefined},artifact,source);
    const pages = [];
    const executor = {...host.executor,async execute(...args) {
      const result = await host.executor.execute(...args);
      if (result.pivot) pages.push(result.pivot.map(({index,cells})=>({index:new Date(index).toISOString(),cells})));
      else if (result.rows.length) pages.push(result.rows.map(row=>({...row})));
      return result;
    }};
    try {
      await resolve(host.program,{}, {model:executor,contextContractId:artifact.contextContractId});
      assert.equal(pages.length,1);
      return pages[0];
    } finally { await host.close(); }
  }
  try {
    const db = new DatabaseSync(fixture);
    try {
      db.exec(`CREATE TABLE NetworkDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,cpuUsage REAL,memUsage REAL,
        deviceName TEXT NOT NULL DEFAULT 'test',parentId TEXT NOT NULL DEFAULT 'p',projectId TEXT NOT NULL DEFAULT 's');
        INSERT INTO NetworkDeviceKPI(resId,tenantId,ts,cpuUsage,memUsage) VALUES
          ('a','2','2026-01-02T00:00:00.000Z',50,NULL),('a','1','2026-01-02T00:00:00.000Z',NULL,20),
          ('a','1','2026-01-01T00:00:00.000Z',10,90),('b','1','2026-01-02T00:00:00.000Z',30,60),
          ('b','1','2026-01-01T00:00:00.000Z',80,10);`);
      db.exec(`CREATE TABLE EntNetworkElementView(id TEXT);
        CREATE TABLE EnterpriseNetworkLTP(id TEXT,refParentNE TEXT);
        CREATE TABLE NetworkDeviceInterfaceKPI(resId TEXT,tenantId TEXT,ts TEXT,ifHCInOctetsSpeed REAL);
        INSERT INTO EntNetworkElementView VALUES ('a'),('b');
        INSERT INTO EnterpriseNetworkLTP VALUES ('p1','a'),('p2','b'),('p3','b');
        INSERT INTO NetworkDeviceInterfaceKPI VALUES
          ('p1','1','2026-01-01T00:00:00.000Z',5),('p1','1','2026-01-02T00:00:00.000Z',10),
          ('p2','1','2026-01-03T00:00:00.000Z',20),('p2','2','2026-01-03T00:00:00.000Z',30),
          ('p3','1','2026-01-03T00:00:00.000Z',40)`);
    } finally { db.close(); }
    // The selected device is older than the global winner. Delaying the
    // match until after selection cannot produce the expected rate or count.
    const selectedDevice = 'd.id == ic::NetworkDeviceById("a")';
    const rates = (predicate,selection=selectedDevice) => `
      ${predicate.includes('exists') ? `data selected=query! {from(ic::NETWORK_DEVICE as d)
        |> filter(${selection}) |> project({id:d.id})};` : ''}
      data result=query! {from(ic::NETWORK_INTERFACE_KPI as k)
        |> connect(deny_none(k->port) as p) |> connect(deny_none(p->device) as d)
        ${predicate ? `|> filter(${predicate})` : ''} |> group_by({})
        |> project({rate:latest(k.inbound_byte_rate),n:count()}) |> into_one()
      }; answer tree! {Answer [UseValue(ref=result.rate)]};`;
    assert.deepEqual(await rows(rates('')),[{rate:20,n:5}]);
    for (const [op,explicit,rate,n] of [['exists',selectedDevice,10,2],['!exists','d.id == ic::NetworkDeviceById("b")',20,3]]) {
      const match = rates(`${op}(d.id,selected.id)`);
      const observed = await rows(match);
      assert.deepEqual(observed,[{rate,n}]);
      assert.deepEqual(observed,await rows(rates(explicit)));
      assert.throws(()=>compiler.compile(match.replace('rate:latest','resource:k.res_id,rate:latest')),/分组键|group|grain/);
    }
    assert.deepEqual(await rows(rates('exists(d.id,selected.id)','d.id == ic::NetworkDeviceById("missing")')),[{rate:null,n:0}]);
    const expected = [{id:'a',cpu:null,mem:20,mean:30},{id:'b',cpu:30,mem:60,mean:55}];
    const order = '|> order_by(desc($.x),asc($.key))';
    for (const source of [direct(''),projected('',order),projected('',`${order} |> project({key:$.key,x:$.x,y:$.y})`)]) {
      assert.deepEqual(await rows(source),expected);
    }
    const nested = projected('').replace('cpu:latest($.x),mem:latest($.y),mean:avg($.x)',
      'n:count(),present:is_some(latest($.x)),mem:latest($.y),mean:avg($.x)');
    const split = projected('').replace('cpu:latest($.x)', 'n:count(),raw:latest($.x)').replace('|> order_by',
      '|> project({id:$.id,n:$.n,present:is_some($.raw),mem:$.mem,mean:$.mean}) |> order_by');
    const observed = [{id:'a',n:3,present:0,mem:20,mean:30},{id:'b',n:2,present:1,mem:60,mean:55}];
    for (const source of [nested,split]) assert.deepEqual(await rows(source),observed);
    // No top-level latest and no exported group key. Hiding the key cannot
    // collapse the two device groups or expose an internal column.
    const hidden = projected('').replace('id:$.device,cpu:latest($.x),mem:latest($.y),mean:avg($.x)',
      'sample_key:count(),present:is_some(latest($.x))').replace('asc($.id)','asc($.sample_key)');
    assert.deepEqual(await rows(hidden),[{sample_key:2,present:1},{sample_key:3,present:0}]);
    const ratio = '|> project({key:$.key,x:$.x,y:$.y,r:convert!($.x,Ratio)})';
    const renamedRatio = `${ratio} |> project({key:$.key,x:$.x,y:$.y,s:$.r})`;
    const selected = [{id:'a',cpu:50,mem:null,mean:30},expected[1]];
    for (const steps of ['|> filter(is_some(convert!($.x,Ratio)))',`${ratio} |> filter(is_some($.r))`,
      `${renamedRatio} |> filter(is_some($.s))`,`${ratio} |> project({key:$.key,x:$.x,y:$.y,g:deny_none($.r)})`,
      '|> project({key:$.key,x:$.x,y:$.y,g:deny_none(convert!($.x,Ratio))})']) {
      assert.deepEqual(await rows(projected('',steps)),selected);
    }
    const compare = expr => `|> filter(deny_none(${expr} > convert!($.y,Ratio)))`;
    for (const steps of [compare('convert!($.x,Ratio)'),`${renamedRatio} ${compare('$.s')}`]) {
      assert.deepEqual(await rows(projected('',steps)),[{id:'b',cpu:80,mem:10,mean:80}]);
    }
    // Compare the ordinary grouping to the same grouping with an ordered
    // reduction. A ratio of means would give b = 55/35 instead of 4.25.
    const together = (key,operand,extra='') => `data result=query! {${scan}
      |> project({d:k.res_id,x:k.cpu_usage,y:k.memory_usage,t:k.ts${extra}})
      |> group_by({device:${key}}) |> project({id:$.device,mean:avg(${operand}),v:latest($.y)})
      |> order_by(asc($.id)) |> top(10)}; answer tree! {Answer [Table(data=result)]};`;
    const scale = ',r:convert!(k.cpu_usage,Ratio)';
    const fold = ',r:ratio(k.cpu_usage,k.memory_usage)';
    for (const [key,operand,column] of [['$.d','convert!($.x,Ratio)',scale],['$.d','ratio($.x,$.y)',fold],
      ['convert!($.x,Ratio)','$.y',scale],['$.x','$.y',',r:k.cpu_usage'],
      ['time_bucket($.t,BucketUnit::Hour)','$.y',',r:time_bucket(k.ts,BucketUnit::Hour)']]) {
      const inline = together(key,operand);
      const alias = key === '$.d' ? together(key,'$.r',column) : together('$.r',operand,column);
      const actual = await rows(inline);
      assert.deepEqual(actual,await rows(alias));
      assert.deepEqual(actual,await rows(alias.replace('data result=query!', 'data src=query!')
        .replace('|> group_by','}; data result=query! {from(src) |> group_by')));
      assert.deepEqual(actual.map(({id,mean})=>({id,mean})),await rows(inline.replace(',v:latest($.y)','')));
      if (operand === 'ratio($.x,$.y)') assert.deepEqual(actual,[{id:'a',mean:10/90,v:20},{id:'b',mean:4.25,v:60}]);
    }
    for (const clock of ['k.ts','$.t']) {
      const bucket = `time_bucket(${clock},BucketUnit::Hour)`;
      const hourly = together(bucket,'$.y').replace('device:', 'hour:').replace('$.device','$.hour');
      const input = clock === 'k.ts' ? hourly.replace(/\|> project\(\{d:k.res_id[^\n]+/,'').replaceAll('$.y','k.memory_usage') : hourly;
      for (const source of [input,input.replace(/,v:latest\([^)]+\)/,'')]) {
        const expectedHours = await rows(source);
        assert.equal(expectedHours.length,2);
        assert.deepEqual(await rows(source.replace('$.hour',bucket)),expectedHours);
      }
    }
    assert.throws(()=>compiler.compile(together('$.d','$.r',fold).replace('latest($.y)','latest($.r)')),/model observation|采样顺序/);
    assert.throws(()=>compiler.compile(together('$.d','difference($.x,$.y)')),/different metrics/);
    const converted = projected('').replace('cpu:latest($.x)','cpu:convert!(latest($.x),Ratio)');
    const after = projected('').replace('|> order_by',
      '|> project({id:$.id,cpu:convert!($.cpu,Ratio),mem:$.mem,mean:$.mean}) |> order_by');
    assert.deepEqual(await rows(converted),await rows(after));
    const before = projected('').replace('latest($.x)','latest(convert!($.x,Ratio))');
    const computedAlias = projected('').replace('x:$.reading','x:$.reading,ratio:convert!($.reading,Ratio)')
      .replace('latest($.x)','latest($.ratio)');
    const extracted = computedAlias.replace('data result=query!', 'data source=query!')
      .replace('|> group_by','}; data result=query! {from(source) |> group_by');
    const firstProjection = computedAlias.replace('reading:k.cpu_usage','reading:k.cpu_usage,r:convert!(k.cpu_usage,Ratio)')
      .replace('ratio:convert!($.reading,Ratio)','ratio:$.r');
    for (const source of [before,computedAlias,extracted,firstProjection,
      direct('').replace('latest(k.cpu_usage)','latest(convert!(k.cpu_usage,Ratio))')]) {
      assert.deepEqual(await rows(source),await rows(after));
    }
    for (const operand of ['$.x + $.y','is_some($.x)']) {
      assert.throws(()=>compiler.compile(projected('').replace('latest($.x)',`latest(${operand})`)), /ordered observation|原始观测/);
    }
    const required = projected('').replace('x:$.reading','x:$.reading,guard:deny_none($.mem)');
    assert.deepEqual(await rows(required),await rows(direct('|> filter(is_some(k.memory_usage))')));
    const guarded = projected('').replace('x:$.reading','x:$.reading,guard:convert!(deny_none($.mem),Ratio)');
    assert.deepEqual(await rows(guarded),await rows(required));
    const one = 'k.res_id == ic::NetworkDeviceById("a")';
    const two = `${one} || k.res_id == ic::NetworkDeviceById("b")`;
    const bounded = (condition,after) => `data result=query! {${scan} |> filter(${condition})
      |> group_by({device:k.res_id}) |> project({id:$.device,cpu:latest(k.cpu_usage)})
      ${after}}; answer tree! {Answer []};`;
    for (const rename of ['', '|> project({device:$.id,r:$.cpu})']) {
      compiler.compile(bounded(one,`${rename} |> into_opt()`));
      assert.throws(()=>compiler.compile(bounded(two,`${rename} |> into_opt()`)),/optional-row-bound|至多返回一行/);
      assert.throws(()=>compiler.compile(bounded(one,`${rename} |> into_one()`)),/0\.\.=1|至多一行/);
    }
    assert.equal(compiler.checkSummary(bounded(two,'|> order_by(asc($.id)) |> top(5)')).declarations.get('result').maxRows,2);
    const pivot = after => `data trend=query! {${scan} |> filter(${two})
      |> group_by({stamp:k.ts,device:k.res_id})
      |> project({t:$.stamp,d:$.device,v:latest(k.cpu_usage)})
      ${after}
      |> pivot({index:$.t,columns:$.d,values:$.v,max_columns:1,
         rank_columns:[desc(window_measure($.v)),asc($.d)]})
      |> fit_to_view()
    }; answer tree! {Answer [LineChart(data=trend)]};`;
    const renamed = `|> project({stamp:$.t,series:$.d,reading:$.v})
      |> project({t:$.stamp,d:$.series,v:$.reading})`;
    for (const after of ['',renamed]) {
      assert.deepEqual(await rows(pivot(after)),[
        {index:'2026-01-01T00:00:00.000Z',cells:[['b',80]]},
        {index:'2026-01-02T00:00:00.000Z',cells:[['b',30]]},
      ]);
    }
    // The unfiltered winner is b. Replaying the original unfiltered scan would lose a.
    for (const suffix of ['',renamed,'|> filter($.d == ic::NetworkDeviceById("b"))']) {
      const explicit = pivot(suffix);
      const redundant = explicit.replace('group_by({stamp:', 'group_by({subject:k,stamp:');
      assert.deepEqual(await rows(redundant),await rows(explicit));
    }
    const rankAlias = renamed.replaceAll('reading','__latest_row');
    assert.deepEqual(await rows(pivot(rankAlias)),await rows(pivot('')));
    const memory = after => pivot(after).replace('latest(k.cpu_usage)','latest(k.memory_usage)');
    const onlyA = [{index:'2026-01-01T00:00:00.000Z',cells:[['a',90]]},
      {index:'2026-01-02T00:00:00.000Z',cells:[['a',20]]}];
    assert.deepEqual(await rows(memory('')),[
      {index:'2026-01-01T00:00:00.000Z',cells:[['b',10]]},
      {index:'2026-01-02T00:00:00.000Z',cells:[['b',60]]},
    ]);
    assert.deepEqual(await rows(memory('').replace(two,one)),onlyA);
    for (const after of ['|> filter($.d == ic::NetworkDeviceById("a"))',
      renamed.replace('\n', '\n      |> filter($.series == ic::NetworkDeviceById("a"))\n')]) {
      assert.deepEqual(await rows(memory(after)), onlyA);
    }
    for (const restriction of ['|> filter(is_some($.v))',
      '|> filter($.d == ic::NetworkDeviceById("a") && is_some($.v))',
      '|> filter(is_some($.v)) |> filter($.d == ic::NetworkDeviceById("a"))',
      '|> order_by(asc($.t),asc($.d)) |> top(1)']) {
      assert.throws(()=>compiler.compile(pivot(`${restriction} ${renamed}`)),/window ranking requires the original observation/);
    }
    assert.throws(()=>compiler.compile(hidden.replace('latest($.x)','latest($.key)')),/model observation|采样顺序/);
    assert.throws(()=>compiler.compile(hidden.replace('|> group_by',`${order} |> top(2) |> group_by`)),/ordered observation|原始观测/);
    assert.throws(()=>compiler.compile(hidden.replace('|> group_by({device:$.key})','').replace('sample_key:count()','sample_key:$.key')),/latest requires group_by/);
  } finally { rmSync(root,{recursive:true,force:true}); }
}

// Exercise native graph binding directly. Surface grouping normally lowers
// avg to the projected path and elides the explicit allow_none encoding.
for (const dialect of ['Sqlite','Uql']) {
  const {bridge,request} = await openModelSession(model,dialect);
  const check = intent => request('ontology/model',{method:'transform',
    input:{intent,dialect,max_rows:bridge.contract.default_max_rows}});
  const step = (kind,body,id=kind) => ({id,kind,body});
  const member = member => ({kind:'member',node:'k',member});
  const call = (name,...args) => ({kind:'call',name,args});
  const output = name => ({kind:'output',name});
  const project = (fields,id) => step('project',{kind:'record',
    fields:Object.entries(fields).map(([name,value])=>({name,value}))},id);
  const pivot = step('pivot',{index:'t',columns:'d',values:'v',max_rows:10,max_columns:1,
    rank_columns:'WindowMeasureDescKeyAsc'});
  const nodes = ['NETWORK_DEVICE_KPI','NETWORK_DEVICE','NETWORK_SLOT'].map((dataset,i)=>
    ({id:'kds'[i],dataset:`ic::${dataset}`}));
  const joins = ['NETWORK_DEVICE_KPI_BELONGS_TO_NETWORK_DEVICE','NETWORK_DEVICE_HAS_NETWORK_SLOT']
    .map((r,i)=>step('connect',{from:'kd'[i],to:'ds'[i],relation:`ic::relations::${r}`,required:true},`join${i}`));
  const base = (n,...steps) => ({source:{kind:'regroup',inputs:[{
    source:{kind:'scan',root:'k',nodes:nodes.slice(0,n+1)},steps:[...joins.slice(0,n),
      project({t:member('ts'),d:member('res_id'),v:call('avg',member('memory_usage'))})]
  }]},steps:[...steps,pivot]});
  const predicate = {kind:'binary',op:'==',left:output('d'),right:{kind:'parameter',index:0,
    input_type:'String',nullable:true,logical:'NetworkDeviceById'}};
  const sql = plan => (plan.prefix??[]).map(fragment=>fragment.sql).join('')+plan.sql;
  try {
    // Equal clocks require both resource and tenant to break ties, even
    // when the group has no keys and the observation slots were renamed.
    const source = {kind:'scan',root:'k',nodes:[{id:'k',dataset:'ic::NETWORK_INTERFACE_KPI'}]};
    const input = {source,steps:[project({v:member('inbound_byte_rate'),id:member('res_id'),
      t:member('ts'),tenant:member('tenant_id')})]};
    const globalRates = [
      {source,steps:[project({rate:call('latest',member('inbound_byte_rate'))})]},
      {source:{kind:'regroup',inputs:[input]},steps:[step('group_by',{kind:'record',fields:[]}),
        project({rate:call('latest',output('v'))})]}
    ].map(intent=>sql(check(intent)));
    for (const query of globalRates) {
      assert.match(query,/ROW_NUMBER\(\) OVER \(ORDER BY [^,]+ DESC NULLS LAST, [^,]+ ASC NULLS FIRST, [^,]+ ASC NULLS FIRST\)/i);
    }
    if (dialect === 'Sqlite') {
      const db = new DatabaseSync(':memory:');
      try {
        db.exec(`CREATE TABLE NetworkDeviceInterfaceKPI(resId TEXT,tenantId TEXT,ts TEXT,ifHCInOctetsSpeed REAL);
          INSERT INTO NetworkDeviceInterfaceKPI VALUES ('b','1','2026-01-02',80),('a','2','2026-01-02',40),
            ('a','1','2026-01-02',10),('a','1','2026-01-01',90)`);
        for (const query of globalRates) assert.deepEqual(db.prepare(query).all().map(row=>row.rate),[10]);
      } finally { db.close(); }
    }
    // The protocol may already contain the preferred rank name and its
    // first fallback. The grouped plan and the replay must share a fresh slot.
    const occupied = (value,tenant,device) => {
      const plan = base(0);
      plan.source.inputs[0].steps = [project({[value]:member('memory_usage'),
        [tenant]:member('tenant_id'),[device]:member('res_id'),stamp:member('ts')})];
      plan.steps.unshift({...project({t:output('stamp'),d:output(device)},'keys'),kind:'group_by'},
        project({v:call('latest',output(value)),d:output('d'),a:call('avg',output(value)),t:output('t')},'aggregate'),
        project({t:output('t'),d:output('d'),v:output('v')},'trim'));
      return plan;
    };
    const cases = [['reading','tenant','device'],['__latest_row','__latest_row_','__latest_row__'],
      ['__LATEST_ROW','__LaTeSt_RoW_','__LATEST_row__']];
    const plans = cases.map(names=>{
      const plan = occupied(...names);
      const ranked = sql(check(plan));
      const grouped = sql(check({...plan,steps:[...plan.steps.slice(0,2),
        step('order_by',{terms:['d','t'].map(name=>({direction:'Asc',value:output(name)}))}),step('take',{count:10})]}));
      if (names[0] !== 'reading') {
        assert.equal(ranked.match(/AS ["`]__latest_row___["`]/gi)?.length,2);
        assert.equal(ranked.match(/["`]__latest_row___["`] = 1/g)?.length,2);
      }
      return {ranked,grouped};
    });
    if (dialect === 'Sqlite') {
      const db = new DatabaseSync(':memory:');
      try {
        db.exec(`CREATE TABLE NetworkDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,memUsage REAL);
          INSERT INTO NetworkDeviceKPI VALUES ('a','1','2026-01-01',100),('a','1','2026-01-02',10),
            ('b','1','2026-01-01',30),('b','1','2026-01-02',40),('b','2','2026-01-02',60)`);
        for (const {ranked,grouped} of plans) {
          assert.deepEqual(db.prepare(grouped).all().map(r=>[r.d,r.v,r.a]),
            [['a',100,100],['a',10,10],['b',30,30],['b',40,50]]);
          assert.deepEqual(db.prepare(ranked).all().flatMap(row=>JSON.parse(row.cells)),[['b',30],['b',40]]);
        }
      } finally {db.close();}
    }
    const joined = sql(check(base(1)));
    assert.equal(joined.match(/avg\(/gi)?.length,2);
    assert.match(joined,/JOIN.*EntNetworkElementView/i);
    assert.throws(()=>check(base(2)),/measure source may be multiplied/);
    // The public series determines the hidden subject, including the peer
    // reached over a functional edge. A display label does not identify it.
    const grouped = (count,identities,key,reduction) => {
      const plan = base(count);
      const scan = plan.source.inputs[0];
      scan.steps = [...joins.slice(0,count),...identities.map(node=>
        step('group_by_identity',{node},`identity_${node}`)),
        project({t:member('ts'),d:member(key),v:call(reduction,member('memory_usage'))})];
      return plan;
    };
    for (const id of ['group:0','field:k:0','output:d','group_0','field_k_0','output_d']) {
      const plan = base(0);
      const scan = plan.source.inputs[0];
      scan.source = {kind:'scan',root:id,nodes:[{...nodes[0],id}]};
      for (const {value} of scan.steps[0].body.fields) (value.args?.[0] ?? value).node = id;
      if (id.includes(':')) assert.throws(()=>check(plan),/query node aliases must be unique identifiers/);
      else assert.deepEqual(check(plan).columns,check(base(0)).columns);
    }
    // Interleave measures and dimensions. Each alias must survive independently
    // whether the hidden identity shares a grouping slot or adds one.
    const repeated = (count,identities,key,axis,value) => {
      const plan = grouped(count,identities,key,'latest');
      const scan = plan.source.inputs[0];
      scan.steps.pop();
      scan.steps.push(project({a:call('avg',member('memory_usage')),d:member(key),
        v:call('latest',member('memory_usage')),t:member('ts'),dup:member(key),
        copy:call('avg',member('memory_usage'))}));
      plan.steps.unshift(project({t:output('t'),d:output(axis),v:output(value)},'trim'));
      return plan;
    };
    assert.throws(()=>check(repeated(0,['k'],'device_name','dup','v')),/complete projected group key/);
    for (const reduction of ['latest','avg']) {
      for (const [count,identities] of [[0,['k']],[1,['d']],[1,['k','d']]]) {
        const explicit = check(grouped(count,[],'res_id',reduction));
        const redundant = check(grouped(count,identities,'res_id',reduction));
        assert.deepEqual(redundant.columns,explicit.columns);
        assert.deepEqual(redundant.pivot,explicit.pivot);
        const replay = plan => plan.prefix.slice(plan.prefix.findIndex(x=>x.sql.includes('__dari_observations_0 AS')));
        assert.ok(replay(explicit).length > 1);
        assert.deepEqual(replay(redundant),replay(explicit));
        const variants = ['d','dup'].flatMap(axis=>(reduction === 'latest' ? ['v'] : ['a','copy']).map(value=>
          check(repeated(count,identities,'res_id',axis,value))));
        for (const variant of variants) {
          assert.deepEqual(variant.pivot,explicit.pivot);
          const ranking = replay(variant).map(fragment=>fragment.sql).join('');
          assert.match(ranking,reduction === 'avg' ? /AVG\(/i : /__latest_row/);
          assert.doesNotMatch(ranking,reduction === 'avg' ? /__latest_row/ : /AVG\(/i);
        }
        if (dialect === 'Sqlite') {
          const db = new DatabaseSync(':memory:');
          try {
            db.exec(`CREATE TABLE EntNetworkElementView(id TEXT);
              INSERT INTO EntNetworkElementView VALUES ('a'),('b');
              CREATE TABLE NetworkDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,memUsage REAL);
              INSERT INTO NetworkDeviceKPI VALUES ('a','1','2026-01-01',100),('a','1','2026-01-02',10),
                ('b','1','2026-01-01',30),('b','1','2026-01-02',40)`);
            const cells = plan => db.prepare(sql(plan)).all().flatMap(row=>JSON.parse(row.cells));
            assert.deepEqual(cells(redundant),cells(explicit));
            for (const variant of variants) assert.deepEqual(cells(variant),cells(explicit));
            assert.deepEqual(cells(redundant),reduction === 'avg' ? [['a',100],['a',10]] : [['b',30],['b',40]]);
          } finally {db.close();}
        }
      }
      assert.throws(()=>check(grouped(0,['k'],'device_name',reduction)),/complete projected group key/);
    }
    const keep = sql(check(base(0,step('filter',call('allow_none',predicate)))));
    const fallback = sql(check(base(0,step('filter',call('unwrap_or',predicate,{kind:'bool_const',value:true})))));
    assert.equal(keep,fallback);
    const copy = {t:output('t'),d:output('d'),v:output('v')};
    const guard = value => sql(check(base(0,project({...copy,ok:value},'guard'),project(copy,'drop'))));
    const present = guard(call('deny_none',predicate));
    const nested = guard({kind:'unary',op:'!',value:call('deny_none',predicate)});
    for (const query of [keep,present,nested]) {
      assert.match(query,/WHERE [^;]*k_res_id[^;]*:__dari_0/i);
      if (dialect === 'Sqlite') {
        const db = new DatabaseSync(':memory:');
        try {
          db.exec(`CREATE TABLE NetworkDeviceKPI(resId TEXT,ts TEXT,memUsage REAL);
            INSERT INTO NetworkDeviceKPI VALUES ('a','2026-01-01',10),('b','2026-01-01',80)`);
          const rows = value => db.prepare(query).all({__dari_0:value}).flatMap(r=>JSON.parse(r.cells??'[]'));
          assert.deepEqual(rows(null),query === keep ? [['b',80]] : []);
          assert.deepEqual(rows('a'),query === keep ? [['a',10]] : [['b',80]]);
        } finally {db.close();}
      }
    }
    console.log(dialect,'native contribution and null-policy replay passed');
  } finally {await bridge.close();}
}
