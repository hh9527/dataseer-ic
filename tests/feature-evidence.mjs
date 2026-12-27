import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {check as checkSource,resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {openModel} from '../vendors/dari/tests/legacy-model.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';

const [model, database] = process.argv.slice(2);
const query = (steps) => `data rows=query! {
  from(ic::CURRENT_ALARM as a) |> ${steps}
  |> include_empty() |> order_by(asc($.severity))
}; answer tree! {Answer [Table(data=rows)]};`;
const group = 'group_by({level:deny_none(a.severity)})';
const project = (key, count = 'count()') => `project({severity:${key},n:${count}})`;
for (const dialect of ['Sqlite', 'Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  const run = steps => execute(query(steps));
  async function execute(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      return (await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId})).answer;
    } finally { await host.close(); }
  }
  try {
    const expected = await run(`${group} |> ${project('$.level')}`);
    const repeated = 'group_by({level:deny_none(a.severity),duplicate:deny_none(a.severity)})';
    const split = 'group_by({level:deny_none(a.severity),status:a.cleared})';
    assert.throws(() => compiler.compile(query(`${split} |> ${project('$.level')}`)), /include_empty/);
    assert.equal(await run(`${group} |> ${project('a.severity')}`), expected);
    assert.equal(await run(`${group} |> project({k:$.level,total:count()})
      |> order_by(desc($.total)) |> project({severity:$.k,n:$.total})`), expected);
    for (const value of ['max(a.occur_utc)', 'count() + 1']) {
      assert.throws(() => compiler.compile(query(`${group} |> ${project('$.level',value)}`)), /include_empty/);
    }
    for (const count of ['count_if(a.cleared == ic::AlarmCleared::Uncleared)', 'count_distinct(a.severity)']) {
      const direct = await run(`${group} |> ${project('$.level',count)}`);
      assert.equal(await run(`${group} |> project({k:$.level,total:${count}})
        |> project({severity:$.k,n:$.total})`), direct);
    }
    for (const key of ['$.level','$.duplicate']) {
      assert.equal(await run(`${repeated} |> ${project(key)}`), expected);
    }
    const navigation = steps => `data devices=query! {
      from_union!(ic::AbstractDevice,[ic::NETWORK_DEVICE,ic::SERVER_DEVICE] as d)
      |> ${steps}
    }; data n=query! {from(ic::CURRENT_ALARM as a)
      |> connect(deny_none(a->main_device),devices as dev)
      |> project({n:a.alarm_sequence_number,device:dev.label}) |> count()
    }; answer tree! {Answer [UseValue(ref=n)]};`;
    const direct = 'project({label:d.name})';
    const splitTarget = 'project({navigation_anchor_0:d.name}) |> project({label:$.navigation_anchor_0})';
    const all = await execute(navigation(direct));
    const none = await execute(navigation(`filter(d.name == "__missing_target__") |> ${direct}`));
    assert.notEqual(all, none, 'the fixture must contain linked alarms');
    // Lookup preserves the left grain and contributes a nullable label. Its
    // scope has its own step IDs and must not shadow a private anchor slot.
    const lookupKeys = 'project({key:d.device_id,tag:d.resource_domain})';
    const enrich = 'lookup_identity($.key,$.tag,"label")';
    const labels = `${lookupKeys} |> ${enrich}`;
    if (dialect === 'Sqlite') {
      const bridge = await openModel(model,dialect);
      const db = new DatabaseSync(':memory:');
      try {
        const source = navigation(labels)
          .replace('device:dev.label}) |> count()', 'key:dev.key,device:dev.label}) |> order_by(asc($.n)) |> top(5)')
          .replace('UseValue(ref=n)','Table(data=n)');
        const {sql,bindings} = bridge.bind(checkSource(source,bridge.model).bindings.get('n').modelPlan,[]);
        db.exec(`CREATE TABLE T_CURRENT_ALARM(CSN INTEGER,MEDN TEXT);
          CREATE TABLE EntNetworkElementView(id TEXT,name TEXT);
          CREATE TABLE PhysicalServerView(id TEXT,name TEXT);
          CREATE TABLE HuaweiStorageDevice(id TEXT,name TEXT);
          CREATE TABLE EntPonElement(id TEXT,name TEXT,classification TEXT);
          CREATE TABLE EntCollaborationElement(id TEXT,name TEXT,sn TEXT);
          INSERT INTO EntNetworkElementView VALUES ('n1','router'),('n2','switch');
          INSERT INTO T_CURRENT_ALARM VALUES (1,'n1'),(2,'n2'),(3,'n1');
          CREATE TABLE lookup_snapshot AS SELECT * FROM EntNetworkElementView WHERE id='n2';`);
        const rows = text => db.prepare(text).all(...bindings).map(r=>[r.n,r.key,r.device]);
        assert.deepEqual(rows(sql),[[1,'n1','router'],[2,'n2','switch'],[3,'n1','router']]);
        // Only the lookup reader sees the incomplete snapshot. Both alarms
        // referencing n1 must still match their own original anchor exactly once.
        const reader = 'FROM EntNetworkElementView AS target';
        assert.equal(sql.split(reader).length,2);
        assert.deepEqual(rows(sql.replace(reader,'FROM lookup_snapshot AS target')),
          [[1,'n1',null],[2,'n2','switch'],[3,'n1',null]]);
      } finally { db.close(); await bridge.close(); }
    }
    assert.equal(await execute(navigation(labels)),all);
    assert.equal(await execute(navigation(`${labels} |> project({label:$.label})`)),all);
    assert.equal(await execute(navigation(`${labels} |> filter($.label == "__missing_target__")`)),none);
    const collision = `${lookupKeys} |> lookup_identity($.key,$.tag,"navigation_anchor_0")
      |> project({label:$.navigation_anchor_0})`;
    assert.equal(await execute(navigation(collision)),all);
    const truncate = 'order_by(asc($.key)) |> top(1)';
    for (const steps of [`${lookupKeys} |> ${truncate} |> ${enrich}`,`${labels} |> ${truncate}`]) {
      assert.throws(()=>compiler.compile(navigation(steps)),/navigation.*take/);
    }
    assert.throws(()=>compiler.compile(navigation(labels.replace('$.key,$.tag','$.tag,$.key'))),/identity lookup|resolved identity/);
    const withSite = 'connect(allow_none(d->site) as s) |> project({key:d.device_id,label:d.name,site:s.id})';
    assert.equal(await execute(navigation(withSite)),all);
    const withSiteOnly = await execute(navigation(`${withSite} |> filter(is_some($.site))`));
    assert.notEqual(withSiteOnly,none);
    assert.throws(()=>compiler.compile(navigation(withSite.replace('allow_none','deny_none'))),/navigation.*connect/);
    assert.throws(()=>compiler.compile(navigation('connect(allow_none(d->main_alarms) as b) |> project({label:d.name})')),
      /navigation.*connect/);
    const ambiguous = navigation(direct).replace('from(ic::CURRENT_ALARM as a)',
      `from(ic::CURRENT_ALARM as a) |> connect(deny_none(a->main_device) as d)
      |> connect(deny_none(d->main_alarms) as b)`);
    assert.throws(()=>compiler.compile(ambiguous),/one published relation at the proven target grain/);
    assert.equal(await execute(navigation(withSite.replace('as s)','as anchor)').replace('s.id','anchor.id'))),all);
    assert.equal(await execute(navigation(splitTarget)), all);
    assert.equal(await execute(navigation(`${splitTarget} |> order_by(asc($.label))`)), all);
    const optional = steps => navigation(steps).replace('deny_none(a->main_device)', 'allow_none(a->main_device)');
    assert.equal(await execute(optional(`${splitTarget} |> filter($.label == "__missing_target__")`)),
      await execute(optional(`filter(d.name == "__missing_target__") |> ${direct}`)));
    assert.equal(await execute(navigation(`${splitTarget} |> filter($.label == "__missing_target__")`)), none);
    assert.equal(await execute(navigation(`project({raw:d.name}) |> filter($.raw == "__missing_target__")
      |> project({label:$.raw})`)), none);
    const keyed = 'project({key:d.device_id,label:d.name})';
    assert.equal(await execute(navigation(`${keyed} |> distinct() |> project({label:$.label})`)),all);
    assert.throws(() => compiler.compile(navigation(`${keyed} |> distinct()
      |> project({label:$.label}) |> distinct()`)),/navigation.*distinct/);
    const empty = `${keyed} |> filter($.key == ic::DeviceById("__missing_target__")) |> order_by(asc($.key))`;
    assert.equal(await execute(navigation(`${empty} |> top(1)`)),none);
    assert.throws(() => compiler.compile(navigation(`${empty} |> nth(2)`)),/navigation.*nth/);
    assert.throws(() => compiler.compile(navigation(`${direct} |> distinct()`)), /navigation.*distinct/);
    assert.throws(() => compiler.compile(navigation(`${direct} |> order_by(asc($.label)) |> top(1)`)),
      /navigation.*take/);
    assert.throws(() => compiler.compile(navigation(`${direct} |> project({label:$.navigation_anchor_0})`)),
      /navigation requires visible|unknown projected column|投影结果中没有该列/);
    const back = (policy,predicate='') => `data n=query! {
      from(ic::NETWORK_DEVICE as d) |> connect(${policy}(d->site) as s)
      |> project({id:s.id}) ${predicate}
      |> connect(deny_none($->network_devices) as p) |> project({v:p.id}) |> count()
    }; answer tree! {Answer [UseValue(ref=n)]};`;
    assert.equal(await execute(back('allow_none','|> filter(is_some($.id))')),await execute(back('deny_none')));
    for (const guard of ['', '|> filter(is_some($.id) || is_none($.id))']) {
      assert.throws(() => compiler.compile(back('allow_none',guard)),/端点身份键 id 可空/);
    }
    const trend = (steps='') => `data n=query! {from(ic::NETWORK_DEVICE_KPI as k)
      |> filter(is_some(k.cpu_usage)) |> group_by({stamp:k.ts,dev:k.res_id})
      |> project({stamp:$.stamp,device:$.dev,metric:latest(k.cpu_usage)}) ${steps}
      |> pivot({index:$.stamp,columns:$.device,values:$.metric,max_columns:3,
          rank_columns:[desc(window_measure($.metric)),asc($.device)]}) |> fit_to_view()
    };answer tree! {Answer [LineChart(data=n)]};`;
    const native = await execute(trend());
    assert.equal(await execute(trend(`|> project({x:$.stamp,y:$.device,z:$.metric})
      |> project({stamp:$.x,device:$.y,metric:$.z})`)),native);
    assert.throws(() => compiler.compile(trend('|> order_by(asc($.stamp)) |> top(1)')),/original observations/);
    console.log(dialect, 'navigation evidence passed');
    console.log(dialect, 'group evidence passed');
  } finally { await compiler.close(); }
}

// Exercise the protocol directly so surface lowering cannot hide a scan/derived split.
for (const dialect of ['Sqlite','Uql']) {
  const {bridge,request} = await openModelSession(model,dialect);
  const check = intent => request('ontology/model',{method:'transform',
    input:{intent,dialect,max_rows:bridge.contract.default_max_rows}});
  const step = (kind,body) => ({id:kind,kind,body});
  const member = member => ({kind:'member',node:'k',member});
  const project = fields => step('project',{kind:'record',
    fields:Object.entries(fields).map(([name,value]) => ({name,value}))});
  const base = value => ({source:{kind:'scan',root:'k',nodes:[{id:'k',dataset:'ic::NETWORK_DEVICE_KPI'}]},
    steps:[project({stamp:member('ts'),device:member('res_id'),metric:value})]});
  const latest = {kind:'call',name:'latest',args:[member('cpu_usage')]};
  const derived = (input,...steps) => ({source:{kind:'regroup',inputs:[input]},steps});
  const append = (plan,...steps) => ({...plan,steps:[...plan.steps,...steps]});
  const output = name => ({kind:'output',name});
  const rename = project({t:output('stamp'),d:output('device'),v:output('metric')});
  const pivot = (rank_columns,renamed=false) => step('pivot',{
    index:renamed?'t':'stamp',columns:renamed?'d':'device',values:renamed?'v':'metric',
    max_rows:10,max_columns:3,rank_columns});
  try {
    for (const rank of [undefined,'FirstLastDeclineDescKeyAsc','WindowMeasureDescKeyAsc']) {
      const scan = base(latest);
      const direct = check(append(scan,pivot(rank)));
      const split = check(derived(scan,pivot(rank)));
      for (const result of [direct,split]) {
        assert.equal(Object.hasOwn(result,'pivot_rank'),false);
        assert.equal(result.pivot_packed,true);
      }
      for (const key of ['columns','key_columns','result_evidence','pivot','max_rows','bindings','prefix','sql']) {
        assert.deepEqual(direct[key],split[key],`${dialect} ${rank} ${key}`);
      }
      const renamed = check(derived(derived(scan,rename),pivot(rank,true)));
      assert.equal(renamed.pivot.values,'v');
    }
    for (const wrap of [append,derived]) {
      assert.throws(() => check(wrap(base(member('cpu_usage')),pivot())),/complete projected group key/);
      assert.throws(() => check(wrap(base(latest),pivot('SumDescKeyAsc'))),/additive numeric|pivot-rank-sum/);
    }
    const viewport = columns => step('viewport',columns ? {columns} : {});
    const online = base({kind:'call',name:'max',args:[member('online_rate_effective_count')]});
    online.source.nodes[0].dataset = 'ic::NETWORK_ONLINE_KPI';
    const ordered = step('order_by',{terms:[{direction:'Asc',value:output('stamp')}]});
    const mixed = structuredClone(online);
    mixed.steps[0].body.fields.push({name:'samples',value:{kind:'call',name:'count',args:[]}});
    for (const wrap of [append,derived]) {
      // MAX preserves the measure's restrictions even with Int storage.
      for (const layout of [ordered,pivot()]) {
        const limited = check(wrap(online,layout,viewport()));
        assert.equal(limited.viewport.has_overview,false);
        assert.equal(limited.overview_sql,undefined);
        assert.equal(limited.overview_numeric_cols,undefined);
        const cpu = check(wrap(base(latest),layout,viewport()));
        assert.equal(cpu.viewport.has_overview,true);
        assert.deepEqual(cpu.overview_numeric_cols,['metric']);
        assert.deepEqual(cpu.overview_axis_cols,['stamp']);
        assert.match(cpu.overview_sql,/AVG\(/);
      }
      const partial = check(wrap(mixed,ordered,viewport()));
      assert.deepEqual(partial.overview_numeric_cols,['samples']);
      assert.deepEqual(partial.overview_axis_cols,['stamp']);
      assert.match(partial.overview_sql,/avg__samples/);
      assert.doesNotMatch(partial.overview_sql,/avg__metric/);
    }
    const links = (field='created_from') => ({source:{kind:'scan',root:'k',nodes:[{id:'k',dataset:'ic::PHYSICAL_LINK'}]},
      steps:[step('filter',{kind:'call',name:'is_some',args:[member(field)]}),
        project({origin:member(field),label:member('name')})]});
    const grouped = (input,flip) => {
      const axes = {stamp:output(flip?'label':'origin'),device:output(flip?'origin':'label')};
      return derived(input,step('group_by',project(axes).body),
        project({stamp:output('stamp'),device:output('device'),metric:{kind:'call',name:'count',args:[]}}));
    };
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE EnterprisePhysicalLink(linkType INTEGER,name TEXT)');
      const insert = db.prepare('INSERT INTO EnterprisePhysicalLink VALUES (?,?)');
      for (const [code,n] of [[4,1],[2,2],[1,3]]) {
        for (const name of ['a','b']) for (let i=0;i<n;i++) insert.run(code,name);
      }
      function rows(plan,overview=false,offset=0) {
        const fragments = overview ? plan.overview_prefix : plan.prefix;
        const sql = fragments.map(f=>f.sql).join('') + (overview ? plan.overview_sql : plan.sql);
        const args = fragments.flatMap(f=>f.bindings ?? []);
        const page = overview ? {__dari_overview_offset:0,__dari_overview_window:0,__dari_overview_buckets:1} :
          plan.viewport ? {__dari_viewport_limit:2,__dari_viewport_offset:offset} : {};
        const stmt = db.prepare(sql);
        if (dialect === 'Uql') return stmt.all(page,...args);
        return stmt.all({...page,...Object.fromEntries(args.map((v,i)=>['?'+(i+1),v]))});
      }
      const data = grouped(links(),false);
      const ordinary = check(append(data,ordered,viewport()));
      assert.deepEqual(ordinary.overview_numeric_cols,['metric']);
      assert.equal(rows(ordinary,true)[0].avg__metric,2);
      const page = check(append(data,pivot(),viewport()));
      assert.deepEqual(rows(page,false,1).map(r=>r.pivot_index),['Sbs','Cdp']);
      const bucket = rows(page,true)[0];
      assert.deepEqual([bucket.first_index,bucket.last_index],['Lldp','Cdp']);
      assert.equal(dialect === 'Uql' ? bucket.avg0 : bucket.avg_v,2);
      const order = ['Lldp','Sbs','Cdp'];
      const keys = row => dialect === 'Uql' ? [row.k0,row.k1,row.k2].filter(Boolean) :
        JSON.parse(row.cells).map(([key])=>key);
      const decline = pivot('FirstLastDeclineDescKeyAsc');
      decline.body.max_columns = 1;
      for (const suffix of [[],[viewport()]]) {
        const result = rows(check(append(data,decline,...suffix)));
        assert.deepEqual(result.map(r=>r.pivot_index),order.slice(0,result.length));
        assert.deepEqual(keys(result[0]),['a']);
      }
      const flipped = grouped(links(),true);
      for (const reverse of [false,true]) {
        const unordered = grouped(links('direction'),reverse);
        for (const wrap of [append,derived]) {
          assert.throws(()=>check(wrap(unordered,pivot())),e=>e.diagnostics?.[0]?.code === "business-ordering");
        }
      }
      const visible = check(append(flipped,pivot(),viewport()));
      const series = rows(visible,true);
      assert.deepEqual(dialect === 'Uql' ? keys(series[0]) : series.map(r=>r.pivot_key),order);
      // Equal sums and equal declines. Business order selects Lldp before Cdp.
      db.exec('DELETE FROM EnterprisePhysicalLink');
      for (const code of [4,2,1]) for (const label of ['a','a','b']) insert.run(code,label);
      for (const suffix of [[],[viewport()]]) {
        assert.deepEqual(keys(rows(check(append(flipped,pivot(),...suffix)))[0]),order);
        for (const mode of ['SumDescKeyAsc','FirstLastDeclineDescKeyAsc','WindowMeasureDescKeyAsc']) {
          const ranked = pivot(mode);
          ranked.body.max_columns = 1;
          assert.deepEqual(keys(rows(check(append(flipped,ranked,...suffix)))[0]),['Lldp']);
        }
      }
      const business = pivot();
      business.body.max_columns = 15;
      const chart = check(append(flipped,business,viewport('SumDescKeyAsc')));
      assert.equal(chart.viewport.business_pivot.max_columns,15);
      assert.equal(chart.pivot.max_columns,10);
      assert.deepEqual(keys(rows(chart)[0]),order);
      business.body.max_columns = bridge.contract.default_max_rows+1;
      assert.throws(()=>check(append(flipped,business,viewport('SumDescKeyAsc'))),/column limit|max_columns/);
    } finally { db.close(); }
    // A nullable anti-join can use NOT IN only after *both* sides prove presence.
    if (dialect === 'Sqlite') {
      const capacity = {source:{kind:'scan',root:'k',nodes:[{id:'k',dataset:'ic::STORAGE_DEVICE'}]},
        steps:[project({v:member('capacity')})]};
      const present = derived(capacity,step('filter',{kind:'call',name:'is_some',args:[output('v')]}));
      for (const [left,right,operator] of [[present,present,/NOT IN/],
        [capacity,present,/NOT EXISTS/],[present,capacity,/NOT EXISTS/]]) {
        const plan = check({source:{kind:'identity_join',inputs:[left,right]},steps:[
          step('identity_join',{mode:'anti_join',keys:[{left:'v',right:'v'}]}),
          step('order_by',{terms:[{direction:'Asc',value:output('v')}]}),step('take',{count:3})]});
        assert.match(JSON.stringify([plan.prefix,plan.sql]),operator);
        assert.equal(plan.columns[0].nullable,true);
      }
    }
    console.log(dialect,'scan and derived pivot evidence passed');
  } finally { await bridge.close(); }
}
