import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const [model] = process.argv.slice(2);
// Exercise the protocol directly so a surface rewrite cannot erase the
// boundary between a pending pivot and the viewport consuming it.
async function checkResultShapes(dialect) {
  const {bridge,request}=await openModelSession(model,dialect);
  const prove=intent=>request('ontology/model',{method:'transform',input:{intent,dialect,max_rows:bridge.contract.default_max_rows}});
  const step=(kind,body={},id=kind)=>({kind,body,id});
  const append=(input,...steps)=>({...input,steps:[...input.steps,...steps]});
  const derived=(input,...steps)=>({source:{kind:'regroup',inputs:[input]},steps});
  const project=fields=>step('project',{kind:'record',
    fields:Object.entries(fields).map(([name,value])=>({name,value}))},'binding');
  const member=member=>({kind:'member',node:'k',member});
  const source={kind:'scan',root:'k',nodes:[{id:'k',dataset:'ic::NETWORK_DEVICE_KPI'}]};
  const scan={source,steps:[project({stamp:member('ts'),device:member('res_id'),
    metric:{kind:'call',name:'latest',args:[member('cpu_usage')]}})]};
  const pivot=step('pivot',{index:'stamp',columns:'device',values:'metric',max_rows:10,max_columns:12});
  const matrix=append(scan,pivot);
  const view=step('viewport');
  const business=step('viewport',{columns:'WindowMeasureDescKeyAsc'});
  const total=derived({source,steps:[project({device:member('res_id')})]},
    step('group_by',{kind:'record',fields:[]}),project({n:{kind:'call',name:'count',args:[]}}));
  const conversions=['into_one','into_opt','into_scalar'].map(kind=>step(kind));
  try {
    const asc=name=>({direction:'Asc',value:{kind:'output',name}});
    const devices={source:{kind:'scan',root:'k',nodes:[{id:'k',dataset:'ic::NETWORK_DEVICE'}]},
      steps:[project({device:member('id'),label:member('name')})]};
    // The wire still composes bags. Entity identity alone cannot prove row uniqueness.
    const wireUnion=inputs=>prove({source:{kind:'union_all',inputs},steps:[
      step('order_by',{terms:[asc('device')]}),step('take',{count:10}),
    ]});
    const single=wireUnion([devices]);
    const repeated=wireUnion([devices,devices]);
    assert.deepEqual(single.key_columns,['device']);
    assert.equal(repeated.key_columns,null);
    assert.deepEqual(repeated.result_evidence[0].entity,single.result_evidence[0].entity);
    const sorted=append(devices,step('order_by',{terms:[asc('label')]}));
    const probe=step('take',{count:1,check_tie:true,tie_break:[asc('device')]});
    for (const ranked of [append(sorted,probe),derived(sorted,probe)]) {
      const table=prove(ranked);
      const optional=prove(append(ranked,step('into_opt')));
      assert.equal(optional.result_kind,'into_opt');
      assert.deepEqual(optional.boundary_tie.keys,['label']);
      assert.deepEqual(optional.boundary_tie,table.boundary_tie);
      assert.equal(optional.sql,table.sql);
      assert.deepEqual(optional.receipt.consumedStepIds,[...table.receipt.consumedStepIds,'into_opt']);
      assert.notEqual(optional.receipt.inputDigest,table.receipt.inputDigest);
    }
    assert.equal(prove(append(total,step('into_opt'))).boundary_tie,undefined);
    const packed=prove(matrix);
    assert.equal(packed.pivot_packed,true);
    assert.equal(packed.container,'table');
    for (const viewport of [view,business]) {
      const direct=prove(append(matrix,viewport));
      const split=prove(derived(matrix,viewport));
      assert.equal(split.container,'viewport');
      assert.equal(split.pivot_packed,true);
      assert.deepEqual(split.receipt.consumedStepIds,['viewport']);
      for (const key of ['columns','pivot','viewport','result_evidence','max_rows','pivot_index_bound','pivot_column_bound']) {
        assert.deepEqual(split[key],direct[key],`${dialect} projected viewport ${key}`);
      }
      if (viewport===business) {
        assert.equal(split.viewport.business_pivot.max_columns,12);
        assert.equal(split.pivot.max_columns,10);
        // A single union_all input decodes to Derived. Only the final
        // viewport needs a display budget, even across this boundary.
        const {max_rows, ...unbounded} = pivot.body;
        const input = append(scan,step('pivot',unbounded));
        const single = prove({source:{kind:'union_all',inputs:[input]},steps:[viewport]});
        assert.deepEqual(single.viewport,prove(append(input,viewport)).viewport);
        assert.equal(single.container,'viewport');
      }
    }
    for (const wrap of [append,derived]) {
      assert.equal(prove(wrap(total,view)).container,'viewport');
      for (const conversion of conversions) {
        const scalar=prove(wrap(total,conversion));
        assert.equal(scalar.result_kind,conversion.kind);
        assert.equal(scalar.receipt.consumedStepIds.at(-1),conversion.id);
        assert.throws(()=>prove(wrap(matrix,conversion)),/pivot is terminal/);
        const closed=append(total,conversion);
        for (const next of [view,step('distinct'),step('into_opt',{},'again')]) {
          assert.throws(()=>prove(wrap(closed,next)),/outermost/);
        }
      }
      for (const closed of [append(total,view),append(matrix,business)]) {
        for (const next of [step('viewport',{},'again'),step('distinct'),...conversions]) {
          assert.throws(()=>prove(wrap(closed,next)),/fit_to_view\(\) is terminal|requires a table input/);
        }
      }
      assert.throws(()=>prove(wrap(matrix,step('distinct'))),/pivot is terminal/);
      assert.throws(()=>prove(wrap(matrix,{...pivot,id:'again'})),/pivot is terminal/);
    }
    for (const closed of [matrix,append(matrix,business),append(total,view),append(total,conversions[0])]) {
      assert.throws(()=>prove({source:{kind:'union_all',inputs:[closed,closed]},steps:[]}),
        /requires a table input|outermost/);
    }
  } finally { await bridge.close(); }
}
const lookup = ({predicate='', narrow='', aliases='tag:$.kind,key:$.id', prefix='',
  domain='a.main_resource_domain', id='a.main_device_id', flat=false}={}) => `
  data result=query! {
    from(ic::CURRENT_ALARM as a) ${prefix}
    |> project({domain:${domain},dev:${id}})
    |> group_by(${flat ? '{kind:allow_none($.domain),id:allow_none($.dev)}'
      : '{device:allow_none({kind:$.domain,id:$.dev})}'})
    |> project({kind:$.kind,id:$.id,n:count()})
    |> project({${aliases},total:$.n})
    ${predicate ? `|> filter(${predicate})` : ''}
    ${narrow ? `|> project({key:${narrow==='key'?'deny_none($.key)':'$.key'},tag:${narrow==='tag'?'deny_none($.tag)':'$.tag'},total:$.total})` : ''}
    |> order_by(desc($.total)) |> top(10)
    |> lookup_identity($.key,$.tag,"label")
  }; answer tree! {Answer [Table(data=result)]};`;

async function checkNullableLookup(dialect) {
  const compiler=await createIntegration({model,dialect,checkOnly:true});
  try {
    const plan=options => compiler.prepare(compiler.previewProgram(lookup(options)).queries.find(q=>q.id==='result').plan,[]);
    const all=plan({});
    for (const [tested,narrow] of [['tag','key'],['key','tag']]) {
      const predicate=`is_some($.${tested})`;
      const restriction=new RegExp(`["\`]${narrow}["\`] IS NOT NULL`,'i');
      // Both normalized components have the same NULL mask. Independent
      // scalar keys may be partially missing and still need a restriction.
      assert.match(plan({narrow}).sql,restriction);
      assert.doesNotMatch(plan({predicate,narrow}).sql,restriction);
      assert.match(plan({predicate,narrow,flat:true}).sql,restriction);
      assert.match(plan({predicate:`is_none($.${tested})`,narrow}).sql,restriction);
      assert.match(plan({predicate:`is_some($.${tested}) || is_none($.${tested})`,narrow}).sql,restriction);
    }
    assert.throws(()=>plan({aliases:'tag:$.id,key:$.id'}),/discriminator/);
    assert.throws(()=>plan({aliases:'tag:$.id,key:$.kind'}),/published resolved identity/);
    const prefix='|> connect(deny_none(a->main_device) as d) |> connect(deny_none(d->main_alarms) as b)';
    assert.throws(()=>plan({prefix,id:'b.main_device_id'}),/composite dimension from one source/);
    // Even two individually valid keys cannot exchange discriminators.
    const lookupPair=tag=>compiler.compile(`data result=query! {
      from(ic::CURRENT_ALARM as a) ${prefix}
      |> group_by({first:allow_none({kind:a.main_resource_domain,id:a.main_device_id}),
                   second:allow_none({other:b.main_resource_domain,ref:b.main_device_id})})
      |> project({tag:$.${tag},key:$.id,n:count()})
      |> filter(is_some($.key)) |> order_by(desc($.n)) |> top(5)
      |> lookup_identity($.key,$.tag,"label")
    }; answer tree! {Answer []};`);
    lookupPair('kind');
    assert.throws(()=>lookupPair('other'),/discriminator/);
    if (dialect==='Sqlite') {
      const db=new DatabaseSync(':memory:');
      try {
        db.exec(`CREATE TABLE T_CURRENT_ALARM(MEDN TEXT);
          CREATE TABLE EntNetworkElementView(id TEXT,name TEXT);
          CREATE TABLE PhysicalServerView(id TEXT,name TEXT);
          CREATE TABLE HuaweiStorageDevice(id TEXT,name TEXT);
          CREATE TABLE EntPonElement(id TEXT,name TEXT,classification TEXT);
          CREATE TABLE EntCollaborationElement(id TEXT,name TEXT,sn TEXT);
          INSERT INTO EntNetworkElementView VALUES ('n1','router');
          INSERT INTO T_CURRENT_ALARM VALUES ('n1'),('unknown'),(NULL);`);
        const rows=({sql,bindings})=>db.prepare(sql).all(...bindings).map(r=>[r.tag,r.key,r.total,r.label]);
        const found=['NetworkDevice','n1',1,'router'];
        assert.deepEqual(rows(all),[[null,null,2,null],found]);
        // Inject a missing discriminator at the source binding. The raw ID
        // still exists, but it cannot identify a target or form its own group.
        const partial=({sql,bindings})=>rows({sql,bindings:bindings.map(v=>v==='NetworkDevice'?null:v)});
        assert.deepEqual(partial(plan({flat:true})),[[null,null,2,null],[null,'n1',1,null]]);
        assert.deepEqual(partial(all),[[null,null,3,null]]);
        for (const name of ['key','tag']) {
          assert.deepEqual(rows(plan({predicate:`is_some($.${name})`})),[found]);
          assert.deepEqual(partial(plan({predicate:`is_some($.${name})`})),[]);
          assert.deepEqual(rows(plan({predicate:`is_none($.${name})`})),[[null,null,2,null]]);
        }
      } finally { db.close(); }
    }
  } finally { await compiler.close(); }
}
// The peer's name is required on matched rows only. Grouping and renaming
// must preserve both alternatives until the filter excludes unmatched rows.
const outerPivot = (predicate, axis = '$.label') => `
  data peer=query! {
    from(ic::NETWORK_DEVICE as r) |> project({id:r.id,label:r.name})
  };
  data result=query! {
    from(ic::NETWORK_DEVICE as d) |> project({key:d.id})
    |> connect(allow_none(peer) as r)
    |> project({key:$.key,label:r.label})
    |> group_by({device:$.key,series:$.label})
    |> project({device:$.device,label:$.series,n:count()})
    ${predicate ? `|> filter(${predicate})` : ''}
    |> project({device:$.device,series:${axis},n:$.n})
    |> pivot({index:$.device,columns:$.series,values:$.n,max_columns:3,
              rank_columns:[desc(sum($.n)),asc($.series)]})
    |> fit_to_view()
  }; answer tree! {Answer []};`;
const rows = (steps) => `data rows=query! {
  from(ic::CURRENT_ALARM as a)
  |> group_by({level:deny_none(a.severity)})
  |> project({severity:$.level,n:count()})
  |> ${steps}
}; answer tree! {Answer []};`;
const pivot = (steps) => `
  data ctx = context! {now:Context::Now};
  data span = time_window(ctx.now,TimeZone("UTC"),{unit:TimeUnit::Hour,count:24,mode:WindowMode::Complete});
  data trend = query! {
    from(ic::NETWORK_DEVICE_KPI as k)
    |> filter(in_range(k.ts,span)) |> filter(is_some(k.cpu_usage))
    |> group_by({bucket:time_bucket(k.ts,BucketUnit::Hour),key:k.res_id})
    |> project({hour:$.bucket,device:$.key,cpu:avg(k.cpu_usage)})
    |> ${steps}
    |> pivot({index:$.hour,columns:$.device,values:$.cpu,max_columns:3,
              rank_columns:[desc(window_measure($.cpu)),asc($.device)]})
    |> fit_to_view()
  }; answer tree! {Answer [LineChart(data=trend)]};`;

for (const dialect of ['Sqlite','Uql']) {
  await checkResultShapes(dialect);
  await checkNullableLookup(dialect);
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  try {
    const present = 'is_some($.label)';
    for (const predicate of ['', 'is_none($.label)', `${present} || is_none($.label)`]) {
      assert.throws(() => compiler.compile(outerPivot(predicate)), /nonnullable axes.*series/);
    }
    for (const predicate of [present, '!is_none($.label)', `${present} || !is_none($.label)`,
      `${present} && !is_none($.label)`, '!(is_none($.label) || is_none($.label))']) {
      compiler.compile(outerPivot(predicate));
    }
    compiler.compile(outerPivot(present, 'deny_none($.label)'));
    compiler.compile(outerPivot(present, '$.label |> unwrap_or("missing")'));
    assert.throws(() => compiler.compile(`data x=query! {
      from(ic::NETWORK_DEVICE as d) |> project({device:deny_none(d.id)})
    }; answer tree! {Answer []};`), /deny_none requires Option/);
    const byId = (predicate, terminal) => `data x=query! {
      from(ic::NETWORK_DEVICE as d) |> filter(${predicate})
      |> project({device:d.id}) |> ${terminal}()
    }; answer tree! {Answer []};`;
    compiler.compile(byId('d.id == ic::NetworkDeviceById("x")','into_opt'));
    assert.throws(() => compiler.compile(byId('d.id == ic::NetworkDeviceById("x")','into_one')), /0\.\.=1|至多一行/);
    assert.throws(() => compiler.compile(byId('d.id == ic::NetworkDeviceById("x") || d.id == ic::NetworkDeviceById("y")','into_opt')), /optional-row-bound|至多返回一行/);
    const devices = steps => `data devices=query! {
      from_union!(ic::AbstractDevice,[ic::NETWORK_DEVICE,ic::SERVER_DEVICE] as d)
      |> project({x:1,key:d.resource_domain}) |> ${steps}
    };`;
    const navigate = (steps, split, after='project({x:t.x})') => `${devices(steps)}
    ${split ? `data target=query! {from(devices as t) |> ${after}};` : ''}
    data n=query! {from(ic::CURRENT_ALARM as a)
      |> connect(deny_none(a->main_device),${split ? 'target' : 'devices'} as dev)
      |> project({x:dev.x}) |> count()
    }; answer tree! {Answer [UseValue(ref=n)]};`;
    for (const split of [false,true]) {
      compiler.compile(navigate('filter($.x > 0)',split));
      for (const predicate of ['deny_none($.x > avg($.x))',
        '($.x > avg($.x,$.key)) |> unwrap_or(False)']) {
        assert.throws(() => compiler.compile(navigate(`filter(${predicate})`,split)), /navigation.*filter/);
      }
    }
    const mean = 'project({x:$.x,m:avg($.x,$.key)})';
    const flag = 'project({x:$.x,ok:$.x > avg($.x,$.key)})';
    const compare = 'filter(deny_none($.x > $.limit)) |> project({x:$.x})';
    const standalone = steps => `${devices(`${steps} |> order_by(asc($.x)) |> top(5)`)} answer tree! {Answer []};`;
    for (const steps of [
      `${flag} |> filter(deny_none($.ok)) |> project({x:$.x})`,
      `${mean} |> project({x:$.x,limit:$.m}) |> ${compare}`,
      `${mean} |> project({x:$.x,ok:is_some($.m)}) |> filter($.ok) |> project({x:$.x})`
    ]) {
      compiler.compile(standalone(steps));
      assert.throws(() => compiler.compile(navigate(steps,false)), /navigation.*filter/);
    }
    assert.throws(() => compiler.compile(navigate(mean,true,`project({x:t.x,limit:t.m}) |> ${compare}`)),
      /navigation.*filter/);
    assert.throws(() => compiler.compile(navigate(flag,true,
      'project({x:t.x,test:t.ok}) |> filter(deny_none($.test)) |> project({x:$.x})')), /navigation.*filter/);
    const directMean = 'project({x:avg($.x,$.key)})';
    compiler.compile(standalone(directMean));
    for (const split of [false,true]) {
      assert.throws(() => compiler.compile(navigate(directMean,split)), /navigation.*population-dependent/);
    }
    assert.throws(() => compiler.compile(navigate(`${mean} |> project({x:$.x,g:deny_none($.m)})
      |> project({x:$.x})`,false)), /navigation.*project/);
    // Forgetting an unused value is safe. A new binding can reuse its name.
    compiler.compile(navigate(mean,true));
    compiler.compile(navigate(`${mean} |> filter($.x > 0) |> project({m:$.x})
      |> filter($.m > 0) |> project({x:$.m})`,false));
    // An ordinary keyed join consumes the materialized relation without
    // replaying its window under a navigation anchor.
    compiler.compile(`data samples=query! {
      from(ic::NETWORK_DEVICE_KPI as k) |> project({x:k.cpu_usage,key:k.res_id})
      |> project({key:$.key,x:$.x,m:avg($.x,$.key)}) |> filter(deny_none($.x > $.m))
    }; data n=query! {from(ic::NETWORK_DEVICE as d)
      |> connect(deny_none(d->kpis),samples as s) |> project({x:s.m}) |> count()
    }; answer tree! {Answer [UseValue(ref=n)]};`);
    compiler.compile(pivot('distinct()'));
    const pending = pivot('distinct()');
    const splitView = pending.replace('|> fit_to_view()', '}; data chart=query! {from(trend) |> fit_to_view()')
      .replace('LineChart(data=trend)', 'LineChart(data=chart)');
    compiler.compile(splitView);
    assert.throws(() => compiler.compile(splitView.replace('fit_to_view()', 'distinct()')), /pivot is terminal/);
    for (const step of ['project({hour:$.hour,device:$.device,cpu:$.cpu})',
      'order_by(asc($.hour))','filter(is_some($.cpu))','distinct()']) {
      assert.throws(() => compiler.compile(pending.replace('fit_to_view()',`${step} |> fit_to_view()`)),
        /pivot is terminal/);
    }
    // An exact suffix cannot make an aggregate-output restriction replayable.
    const suffix = 'project({hour:$.hour,device:$.device,cpu:$.cpu}) |> distinct()';
    assert.throws(() => compiler.compile(pivot(`filter(is_some($.cpu)) |> ${suffix}`)),
      /window ranking requires the original observations/);
    assert.throws(() => compiler.compile(pivot(`filter(deny_none($.cpu > avg($.cpu))) |> ${suffix}`)),
      /window ranking requires the original observations/);
    assert.throws(() => compiler.compile(pivot('distinct() |> order_by(asc($.hour)) |> top(1)')),
      /window ranking requires the original observations/);
    const order = 'order_by(asc($.severity))';
    // A predicate on the count cannot replay against individual alarms.
    // The grouped enum and count evidence still permits domain completion.
    compiler.compile(rows('filter($.n > 0) |> project({level:$.severity,total:$.n}) |> include_empty()'));
    const selected = 'filter(deny_none($.n > avg($.n)))';
    compiler.compile(rows(`${selected} |> ${order}`));
    assert.throws(() => compiler.compile(rows(`${selected} |> include_empty()`)), /include_empty/);
    const completeAfter = predicate => rows(`project({severity:$.severity,n:$.n,m:avg($.n,$.severity)})
      |> filter(${predicate}) |> project({n:$.n,severity:$.severity}) |> include_empty()`);
    compiler.compile(completeAfter('$.n > 0'));
    assert.throws(() => compiler.compile(completeAfter('deny_none($.n > $.m)')), /include_empty/);
    compiler.compile(rows(`${order} |> top(100) |> include_empty()`));
    assert.throws(() => compiler.compile(rows(`${order} |> top(1) |> include_empty()`)), /include_empty/);
    const second = `include_empty() |> distinct() |> ${order} |> nth(2)`;
    compiler.compile(rows(`${second} |> into_one()`));
    const perKey = 'top_per({s:$.severity},desc($.n),1)';
    compiler.compile(rows(`${perKey} |> include_empty()`));
    compiler.compile(rows(`include_empty() |> ${perKey} |> ${order} |> nth(2) |> into_one()`));
    const optional = `distinct() |> ${order} |> nth(2)`;
    compiler.compile(rows(`${optional} |> into_opt()`));
    assert.throws(() => compiler.compile(rows(`${optional} |> into_one()`)), /0\.\.=1|至多一行/);
    console.log(dialect, 'population and cardinality proofs passed');
  } finally { await compiler.close(); }
}
