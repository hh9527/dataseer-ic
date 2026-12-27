import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const model = process.argv[2];
const context = {epochMillis:Date.parse('2026-12-25T02:38:00Z'), timeZone:'Asia/Shanghai'};
const at = minutes => new Date(context.epochMillis + (minutes - 1440) * 60000).toISOString();

// D4-023. Z wins by sample mean (75 > 60), B by mean of bucket means (60 > 50).
// B also wins if replay includes the sample just outside the fixed grid.
function seed(database) {
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TABLE NetworkDeviceInterfaceKPI(ts TEXT, resId TEXT, ifHCOutOctetsSpeed REAL, ifHCInOctetsSpeed REAL,
        tenantId TEXT NOT NULL DEFAULT 'tenant');
      CREATE TABLE EnterpriseNetworkLTP(id TEXT, refParentNE TEXT, bandwidth REAL);
      CREATE TABLE EntNetworkElementView(id TEXT, name TEXT, projectId TEXT, refParentSubnet TEXT);
      CREATE TABLE V_SITE(SITE_ID TEXT, NAME TEXT);
      INSERT INTO V_SITE VALUES ('s','江州总部'), ('n',NULL), ('x','north');
      INSERT INTO EnterpriseNetworkLTP VALUES ('p1','1',100), ('p2','2',200);
      INSERT INTO EntNetworkElementView VALUES ('1','Z','s',NULL), ('2','B','s',NULL);`);
    const insert = db.prepare(`INSERT INTO NetworkDeviceInterfaceKPI
      (ts,resId,ifHCOutOctetsSpeed,ifHCInOctetsSpeed) VALUES (?,?,?,?)`);
    for (const [minute, port, rate] of [[0,1,0],[60,1,90],[61,1,100],[62,1,110],
      [1,2,60],[61,2,60],[62,2,null],[1380,2,1000],[1440,2,1000]]) {
      insert.run(at(minute), `p${port}`, rate, minute === 0 || minute === 1380 ? null : 10);
    }
  } finally { db.close(); }
}

const scan = `from(ic::NETWORK_INTERFACE_KPI as k)
  |> filter(in_range(k.ts, window))
  |> connect(deny_none(k->port) as p)
  |> connect(deny_none(p->device) as d)
  |> connect(deny_none(d->site) as st)
  |> filter(st.site_name == "江州总部")
  |> filter(is_some(k.outbound_byte_rate))`;
const fixed = 'fixed_bucket(k.ts, window.start, hours(1), 23)';
const required = `deny_none(${fixed})`;
const present = 'is_some($.bucket)';
const narrow = `|> filter(${present})`;
const rename = '|> project({stamp:$.bucket, series:$.device, reading:$.rate})';
const restore = '|> project({bucket:$.stamp, device:$.series, rate:$.reading})';
function query({bucket=required, bindings='', before='', after='', split=false, loseKey=false}={}) {
  const grouped = `${scan} ${before}
    |> group_by({${loseKey ? 'id:d.id,' : ''} device:${before ? '$.name' : 'd.name'}, bucket:${bucket}})
    |> project({device:$.device, bucket:$.bucket, rate:avg(${before ? '$.sample' : 'k.outbound_byte_rate'})})`;
  return `data ctx=context! {now:Context::Now};
    data window=rolling_range(ctx.now,hours(24));
    ${bindings}
    ${split ? `data means=query! {${grouped} ${rename}};` : ''}
    data trend=query! {
      ${split ? 'from(means as m) |> project({device:m.series,bucket:m.stamp,rate:m.reading})' : grouped}
      ${after}
      |> pivot({index:$.bucket, columns:$.device, values:$.rate, max_columns:1,
                rank_columns:[desc(window_measure($.rate)),asc($.device)]})
      |> fit_to_view()
    }; answer tree! {Answer [LineChart(data=trend)]};`;
}

async function execute(compiler, database, dialect, source, table=false) {
  const artifact = compiler.compile(source);
  const host = createExecution({model,database,dialect,
    uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
  const outputs = [];
  const executor = {...host.executor, async execute(...args) {
    const result = await host.executor.execute(...args);
    if (table || result.pivot) outputs.push(table ? result.rows : result.pivot);
    return result;
  }};
  try {
    await resolve(host.program, {}, {model:executor,context,contextContractId:artifact.contextContractId});
    assert.equal(outputs.length, 1);
    if (table === 'rows') return outputs[0];
    if (table) return outputs[0].map(row => [new Date(row.stamp).toISOString(),row.rate]);
    return outputs[0].map(({index,cells}) => ({index:new Date(index).toISOString(),cells}));
  } finally { await host.close(); }
}

async function checkScalarComposition(compiler,database,dialect) {
  const program = (steps,bindings='') => `data ctx=context! {now:Context::Now};
    data window=rolling_range(ctx.now,hours(24)); ${bindings}
    data rows=query! {${steps}}; answer tree! {Answer [Table(data=rows)]};`;
  const run = (steps,bindings) => execute(compiler,database,dialect,program(steps,bindings),'rows');
  const ids = async predicate => (await run(`from(ic::SITE as s)
    |> filter(${predicate}) |> project({id:s.id}) |> order_by(asc($.id)) |> top(5)`,
    'data fallback="north"; data needle="nor";')).map(row => row.id);
  assert.deepEqual(await ids('contains(s.site_name |> unwrap_or(fallback),needle)'),['n','x']);
  assert.deepEqual(await ids('!contains(s.site_name |> unwrap_or("north"),"nor")'),['s']);
  assert.deepEqual(await ids('!contains(s.site_name,"nor")'),['s']);
  assert.deepEqual(await ids('contains(s.site_name |> unwrap_or(""),"")'),['n','s','x']);
  const source = 'from(ic::NETWORK_INTERFACE_KPI as k)';
  const finish = '|> order_by(asc($.stamp),asc($.rate)) |> top(20)';
  const rate = 'k.outbound_byte_rate';
  const base = `|> project({stamp:k.ts,rate:${rate}})`;
  const direct = await run(`${source} |> filter(in_range(k.ts,window)) ${base} ${finish}`);
  assert.equal(direct.length,8);
  assert.deepEqual(await run(`${source} ${base}
    |> project({stamp:case_when(is_some($.rate),$.stamp,$.stamp),rate:$.rate})
    |> filter(in_range($.stamp,span)) ${finish}`,'data span=window;'),direct);
  assert.deepEqual(await run(`${source}
    |> filter(in_range(fixed_bucket(k.ts,window.start,hours(1),24),window))
    ${base} ${finish}`),direct);
  assert.deepEqual(await run(`${source}
    |> filter(in_range(${fixed},window)) ${base} ${finish}`),direct.slice(0,-1));
  const converted = value => `convert!(${value},BitsPerSecond)`;
  const requiredRows = await run(`${source}
    |> project({stamp:k.ts,rate:deny_none(${converted(rate)})}) ${finish}`);
  assert.equal(requiredRows.length,8);
  assert.deepEqual(await run(`${source}
    |> project({stamp:k.ts,rate:${converted(`deny_none(${rate})`)}}) ${finish}`),requiredRows);
  const doubled = await run(`${source}
    |> project({stamp:k.ts,rate:deny_none(${rate}) + deny_none(${rate})}) ${finish}`);
  assert.deepEqual(doubled,await run(`${source}
    |> project({stamp:k.ts,x:deny_none(${rate})})
    |> project({stamp:$.stamp,rate:$.x + $.x}) ${finish}`));
  assert.equal(doubled.length,8);
  // Inbound is absent at minutes 0 and 1380. Only port 2 lacks outbound at 62.
  const pair = expression => run(`${source} |> project({stamp:k.ts,rate:${expression}}) ${finish}`);
  const inbound = 'k.inbound_byte_rate';
  const both = await pair(`deny_none(${inbound}) + deny_none(${rate})`);
  assert.deepEqual(both.map(row => [new Date(row.stamp).toISOString(),row.rate]),
    [[1,70],[60,100],[61,70],[61,110],[62,120],[1440,1010]].map(([m,v]) => [at(m),v]));
  assert.deepEqual(both,await run(`${source}
    |> project({stamp:k.ts,x:deny_none(${inbound}),y:deny_none(${rate})})
    |> project({stamp:$.stamp,rate:$.x + $.y}) ${finish}`));
  for (const [expression,missing] of [
    [`deny_none(${inbound}) + ${rate}`,[62]],
    [`${inbound} + deny_none(${rate})`,[0,1380]],
  ]) {
    const rows = await pair(expression);
    assert.deepEqual(rows.filter(r => r.rate != null),both);
    assert.deepEqual(rows.filter(r => r.rate == null).map(r => new Date(r.stamp).toISOString()),missing.map(at));
  }
  assert.throws(() => compiler.compile(program(`${source}
    |> project({stamp:k.ts,rate:case_when(is_some(${rate}),deny_none(${rate}),${rate})}) ${finish}`)),
    /conditional|分步投影/);
  const compare = predicate => run(`${source} ${base} |> filter(${predicate}) ${finish}`);
  const above = await compare('deny_none($.rate > avg($.rate))');
  assert.equal(above.length,2);
  assert.deepEqual(await compare('avg($.rate) < $.rate |> unwrap_or(False)'),above);
  assert.equal((await compare('allow_none(avg($.rate) < $.rate)')).length,3);
  assert.deepEqual(await run(`${source} ${base}
    |> filter((avg($.rate) < $.rate) |> unwrap_or(keep)) ${finish}`,'data keep=False;'),above);
  assert.throws(() => compiler.compile(program(`${source}
    |> project({stamp:k.ts,rate:convert!(deny_none(${rate}),Percent)}) ${finish}`)),/convert|unit|量纲/);
  assert.throws(() => compiler.compile(program(`${source} ${base}
    |> filter(in_range($.rate,window)) ${finish}`)),/Instant|unit|metric|comparison/);
}

async function checkMixedObservations(compiler,database,dialect) {
  // The port contributes once per complete sample group, but repeats in
  // the port-wide group. A valid clock on k cannot discharge p's obligation.
  const source = (keys,measure) => `data rows=query! {
    from(ic::NETWORK_INTERFACE_KPI as k) |> connect(deny_none(k->port) as p)
    |> group_by({port:k.res_id${keys}})
    |> project({port:$.port,reading:latest(k.outbound_byte_rate),capacity:${measure}(p.bandwidth)})
    |> order_by(asc($.port),asc($.reading)) |> top(20)
  }; answer tree! {Answer [Table(data=rows)]};`;
  const run = (keys,measure) => execute(compiler,database,dialect,source(keys,measure),'rows');
  const full = ',stamp:k.ts,tenant:k.tenant_id';
  const all = await run(full,'avg');
  assert.deepEqual(all.map(r=>r.capacity),[100,100,100,100,200,200,200,200,200]);
  assert.deepEqual(all,await run(full,'max'));
  assert.deepEqual((await run('','max')).map(r=>[r.port,r.reading,r.capacity]),
    [['p1',110,100],['p2',1000,200]]);
  for (const keys of ['',',stamp:k.ts']) {
    assert.throws(()=>compiler.compile(source(keys,'avg')),error=>
      error.diagnostics[0].code === 'aggregate-input-grain');
  }
}

async function checkRankComposition(compiler,database,dialect) {
  const source = 'from(ic::NETWORK_INTERFACE_KPI as k)';
  const program = (steps,bindings='') => `${bindings}
    data rows=query! {${source} ${steps}}; answer tree! {Answer [Table(data=rows)]};`;
  const run = (steps,bindings) => execute(compiler,database,dialect,program(steps,bindings),'rows');
  const rate = 'k.outbound_byte_rate';
  const bits = x => `convert!(${x},BitsPerSecond)`;
  const finish = '|> order_by(asc($.stamp),asc($.rate)) |> top(20)';
  const exportRows = `|> project({port:k.res_id,stamp:k.ts,rate:${rate}})`;
  const latest = '|> top_per({port:k.res_id},desc(k.ts),1)';
  const staged = `${exportRows} |> top_per({port:$.port},desc($.stamp),1)`;
  const rows = await run(`${latest} |> project({stamp:k.ts,rate:${bits(`deny_none(${rate})`)}}) ${finish}`);
  assert.deepEqual(rows,await run(`${staged}
    |> project({stamp:$.stamp,rate:${bits('deny_none($.rate)')}}) ${finish}`));
  assert.deepEqual(rows.map(r=>r.rate),[880,8000]);
  // The missing outbound sample is third for p2. Removing it before the
  // selection would incorrectly pull the fourth sample into the result.
  const three = latest.replace(',1)',',3)');
  const kept = await run(`${three} |> project({stamp:k.ts,rate:deny_none(${rate})}) ${finish}`);
  assert.deepEqual(kept,await run(`${staged.replace(',1)',',3)')}
    |> project({stamp:$.stamp,rate:deny_none($.rate)}) ${finish}`));
  assert.deepEqual(kept.map(r=>r.rate),[90,100,110,1000,1000]);

  const sort = `|> top_per({port:k.res_id},desc(${bits(rate)}),1,asc(k.ts))`;
  const winners = await run(`${sort} |> project({stamp:k.ts,rate:${rate}}) ${finish}`);
  assert.deepEqual(winners,await run(`|> project({port:k.res_id,stamp:k.ts,rate:${rate},score:${bits(rate)}})
    |> top_per({port:$.port},desc($.score),1,asc($.stamp)) |> project({stamp:$.stamp,rate:$.rate}) ${finish}`));
  assert.deepEqual(winners.map(r=>new Date(r.stamp).toISOString()),[at(62),at(1380)]);
  const derived = await run(`${exportRows}
    |> top_per({port:$.port},desc(${bits('$.rate')}),1,asc($.stamp)) ${finish}`);
  assert.deepEqual(derived,await run(`${exportRows}
    |> top_per({port:$.port},desc($.rate),1,asc($.stamp)) ${finish}`));
  const clock = 'data ctx=context! {now:Context::Now}; data window=rolling_range(ctx.now,hours(24));';
  const key = 'fixed_bucket(k.ts,window.start,hours(1),24)';
  const buckets = await run(`|> top_per({port:k.res_id,hour:${key}},desc(k.ts),1)
    |> project({stamp:k.ts,rate:${rate}}) ${finish}`,clock);
  assert.deepEqual(buckets,await run(`|> project({port:k.res_id,hour:${key},stamp:k.ts,rate:${rate}})
    |> top_per({port:$.port,hour:$.hour},desc($.stamp),1)
    |> project({stamp:$.stamp,rate:$.rate}) ${finish}`,clock));
  assert.deepEqual(buckets.map(r=>new Date(r.stamp).toISOString()),[0,1,62,62,1380,1440].map(at));
  const grouped = '|> project({port:$.port,n:count()}) |> order_by(asc($.port)) |> top(10)';
  const groups = await run(`${latest} |> group_by({port:k.res_id}) ${grouped}`);
  assert.deepEqual(groups,await run(`${staged} |> group_by({port:$.port}) ${grouped}`));
  assert.deepEqual(groups.map(r=>[r.port,r.n]),[['p1',1],['p2',1]]);
  const totals = await run(`${three} |> group_by({port:k.res_id})
    |> project({port:$.port,n:sum(${rate})}) |> order_by(asc($.port)) |> top(10)`);
  assert.deepEqual(totals,await run(`${staged.replace(',1)',',3)')} |> group_by({port:$.port})
    |> project({port:$.port,n:sum($.rate)}) |> order_by(asc($.port)) |> top(10)`));
  assert.deepEqual(totals.map(r=>r.n),[300,2000]);
  const peer = `data devices=query! {${source} |> project({id:k.res_id,stamp:k.ts})
    |> order_by(asc($.stamp)) |> top(1)};`;
  const matched = await run(`${latest} |> filter(exists(k.res_id,devices.id))
    |> group_by({port:k.res_id}) ${grouped}`,peer);
  assert.deepEqual(matched,groups.slice(0,1));
  assert.throws(()=>compiler.compile(`data rows=query! {from(ic::NETWORK_DEVICE as d)
    |> top_per({key:d.name},asc(d.id),1) |> connect(allow_none(d->slots) as s)
    |> group_by(s) |> project({n:count()}) |> order_by(asc($.n)) |> top(5)
    }; answer tree! {Answer [Table(data=rows)]};`),/身份分组键.*可空|Optional identity/);
  for (const [steps,reason] of [
    [sort.replace('BitsPerSecond','Percent')+exportRows+finish,/convert|unit|量纲/],
    [sort.replace(bits(rate),`avg(${rate})`)+exportRows+finish,/ranking column|排名/],
    [`${latest} |> project({stamp:k.ts,rate:case_when(is_some(${rate}),deny_none(${rate}),${rate})}) ${finish}`,/conditional|分步投影/],
    [`${latest} |> group_by({}) ${grouped}`,/port|column/],
  ]) assert.throws(()=>compiler.compile(program(steps)),reason);
}

const keepAxes = 'device:$.device,bucket:$.bucket,rate:$.rate';
const flag = expression => `|> project({${keepAxes},ok:${expression}})`;
const byFlag = expression => `${flag(expression)} |> filter($.ok) |> project({${keepAxes}})`;
const onlyBRows = [0,60].map(minute=>({index:at(minute),cells:[['B',60]]}));
const firstHour = 'fixed_bucket($.bucket,window.start,hours(1),1)';
const guardTime = term => `${flag(`deny_none(${term})`)} |> project({${keepAxes}})`;
const positives = {
  timeGuard:{after:guardTime(firstHour),expected:onlyBRows.slice(0,1)},
  nestedTimeGuard:{after:`${flag(`time_bucket(deny_none(${firstHour}),BucketUnit::Hour)`)}
    |> project({${keepAxes}})`,expected:onlyBRows.slice(0,1)},
  timePredicate:{after:`|> filter(is_some(${firstHour}))`,expected:onlyBRows.slice(0,1)},
  timePredicateProjected:{after:`|> filter(is_some(${firstHour})) |> project({${keepAxes}})`,expected:onlyBRows.slice(0,1)},
  timeFlag:{after:byFlag(`is_some(${firstHour})`),expected:onlyBRows.slice(0,1)},
  direct:{},
  fullWindow:{bucket:required.replace(', 23)',', 24)')},
  origin:{bindings:'data origin=window.start;',bucket:required.replace('window.start','origin')},
  width:{bindings:'data width=hours(1);',bucket:required.replace('hours(1)','width')},
  renamed:{after:`${rename} ${restore}`},
  renamedRequired:{bucket:fixed,after:`|> project({stamp:deny_none($.bucket),series:$.device,reading:$.rate}) ${restore}`},
  ordered:{after:'|> order_by(asc($.bucket),asc($.device))'},
  orderedRenamed:{after:`${rename} |> order_by(desc($.reading),asc($.stamp),asc($.series)) ${restore}`},
  notNone:{bucket:fixed,after:'|> filter(!is_none($.bucket))'},
  split:{split:true},
  filtered:{bucket:fixed,after:narrow},
  asserted:{bucket:fixed,after:'|> project({device:$.device,bucket:deny_none($.bucket),rate:$.rate})'},
  redundant:{bucket:fixed,after:`${narrow} |> project({device:$.device,bucket:deny_none($.bucket),rate:$.rate})`},
  onlyB:{bucket:fixed,after:`|> filter($.device == "B" && ${present})`},
  directFlag:{after:'|> filter($.device == "B")',expected:onlyBRows},
  derivedFlag:{after:byFlag('$.device == "B"'),expected:onlyBRows},
  splitFlag:{split:true,after:byFlag('$.device == "B"'),expected:onlyBRows},
  nestedFlag:{after:`${flag('$.device == "Z"')}
    |> project({${keepAxes},skip:$.ok})
    |> project({${keepAxes},ok:!$.skip && $.device != "X"})
    |> filter($.ok) |> project({${keepAxes}})`,expected:onlyBRows},
  nullableFlag:{bucket:fixed,after:`${flag('$.device == "B"')}
    |> filter($.ok && ${present}) |> project({${keepAxes}})`,expected:onlyBRows},
  combinedFlag:{bucket:fixed,after:byFlag(`$.device == "B" && ${present}`),expected:onlyBRows},
  renamedPresence:{bucket:fixed,after:`${flag(present)}
    |> project({stamp:$.bucket,series:$.device,reading:$.rate,valid:$.ok})
    |> filter($.valid) ${restore}`},
  projectedRequired:{bucket:'$.bucket',
    before:`|> project({name:d.name,bucket:${required},sample:k.outbound_byte_rate})`},
  conjunction:{bucket:fixed,after:`|> filter($.device != "X" && ${present})`},
  disjunction:{bucket:fixed,after:`|> filter((${present} && $.device == "Z") || ($.device == "B" && ${present}))`},
  splitFiltered:{bucket:fixed,split:true,after:narrow},
};
for (const alias of [false,true]) {
  const scalar = alias ? fixed.replace('window.start','origin') : fixed;
  positives[alias ? 'projectAlias' : 'project'] = {
    bindings:alias ? 'data origin=window.start;' : '',bucket:'$.bucket',
    before:`|> project({name:d.name,bucket:${scalar},sample:k.outbound_byte_rate}) ${narrow}`};
}
// Apply the fallback before grouping. Mapping to the start merges two samples
// into one coordinate. A post-group replacement cannot establish uniqueness.
for (const [label,expr,points] of [
  ['Now','ctx.now',[[0,60],[60,60],[1440,1000]]],
  ['Start','window.start',[[0,530],[60,60]]],
]) {
  for (const alias of [false,true]) {
    const fallback = alias ? 'fallback_time' : expr;
    const bindings = alias ? `data fallback_time=${expr};` : '';
    const expected = points.map(([minute,value]) => ({index:at(minute),cells:[['B',value]]}));
    const suffix = label + (alias ? 'Alias' : '');
    // Preserve both B rows when an already grouped null key maps to the first bucket.
    positives[`fallbackAfterGroup${suffix}`] = {
      table:`data ctx=context! {now:Context::Now};
        data window=rolling_range(ctx.now,hours(24)); ${bindings}
        data rows=query! {${scan}
          |> filter(d.name == "B")
          |> group_by({bucket:${fixed}})
          |> project({bucket:$.bucket,rate:avg(k.outbound_byte_rate)})
          |> project({stamp:$.bucket |> unwrap_or(${fallback}),rate:$.rate})
          |> order_by(asc($.stamp),asc($.rate)) |> top(4)
        }; answer tree! {Answer [Table(data=rows)]};`,
      expected:label === 'Now' ? [[at(0),60],[at(60),60],[at(1440),1000]]
        : [[at(0),60],[at(0),1000],[at(60),60]],
    };
    positives[`fallbackGroup${suffix}`] = {bindings,expected,bucket:`${fixed} |> unwrap_or(${fallback})`};
    positives[`fallbackProject${suffix}`] = {bindings,expected,bucket:'$.bucket',before:`
      |> project({name:d.name,stamp:${fixed},sample:k.outbound_byte_rate})
      |> project({name:$.name,bucket:$.stamp |> unwrap_or(${fallback}),sample:$.sample})`};
  }
}
// The first UTC hour starts before the rolling window. Only the second
// group survives. The fixed grid still starts at the rolling window origin.
for (const [name,zone] of [['utc',''],['zoned',',TimeZone("UTC")']]) {
  const term = firstHour.replace('$.bucket',`time_bucket($.bucket,BucketUnit::Hour${zone})`);
  positives[`${name}Guard`] = {after:guardTime(term),expected:[{index:at(60),cells:[['Z',100]]}]};
}
const population = /window ranking requires the original observation/;
const nullable = /pivot requires nonnullable axes/;
function missingGroupKey(error) {
  const issue = error.diagnostics[0];
  assert.equal(issue.code,'pivot-coordinate-uniqueness');
  assert.match(issue.message,/axes must determine the complete projected group key/);
  assert.doesNotMatch(issue.message,/Key: unknown/);
  assert.match(issue.reason,/分组列为 id。/);
  assert.match(issue.suggestion,/重新聚合/);
  return true;
}
const negatives = {
  requiredWindow:[{after:`${flag('deny_none(avg($.rate,$.device))')} |> project({${keepAxes}})`},population],
  timeAfterLoss:[{after:`${byFlag('$.rate > $.rate')} ${guardTime(firstHour)}`},population],
  timeAfterWindow:[{after:`${flag('$.rate > avg($.rate,$.device)')} |> filter(deny_none($.ok))
    |> project({${keepAxes}}) ${guardTime(firstHour)}`},population],
  nullable:[{bucket:fixed},nullable],
  notSome:[{bucket:fixed,after:'|> filter(!is_some($.bucket))'},nullable],
  unsafeOr:[{bucket:fixed,after:`|> filter(${present} || $.device == "B")`},nullable],
  unsafeFlag:[{bucket:fixed,after:byFlag(`${present} || $.device == "B"`)},nullable],
  unrelatedFlag:[{bucket:fixed,after:byFlag('$.device == "B"')},nullable],
  lostKey:[{loseKey:true},missingGroupKey],
  lostKeyRenamed:[{loseKey:true,split:true},missingGroupKey],
  truncated:[{after:'|> order_by(asc($.bucket),asc($.device)) |> top(1)'},population],
  renamedTruncation:[{after:`|> order_by(asc($.bucket),asc($.device)) |> top(1) ${rename} ${restore}`},population],
  measureFilter:[{after:'|> filter($.rate > $.rate)'},population],
  measureFlag:[{after:byFlag('$.rate > $.rate')},population],
  mixedFlag:[{after:byFlag('$.device == "B" || $.rate > $.rate')},population],
  relativeFlag:[{after:`${flag('$.rate > avg($.rate,$.device)')} |> filter(deny_none($.ok))
    |> project({${keepAxes}})`},population],
  hiddenDimension:[{loseKey:true,after:byFlag('$.device == "B"')},missingGroupKey],
  replacedFlag:[{after:`${flag('$.device == "B"')} ${byFlag('$.rate > $.rate')}`},population],
  noRecovery:[{after:`${byFlag('$.rate > $.rate')} ${rename} |> distinct() ${restore}
    ${byFlag('$.device == "B"')}`},population],
  noRecoveryAfterTake:[{after:`|> order_by(asc($.bucket),asc($.device)) |> top(1)
    ${byFlag('$.device == "B"')}`},population],
};
const dir = mkdtempSync(join(tmpdir(),'dari-composition-'));
const database = join(dir,'fixture.sqlite');
const failures = [];
try {
  seed(database);
  for (const dialect of ['Sqlite','Uql']) {
    const compiler = await createIntegration({model,dialect,checkOnly:true});
    try {
      assert.throws(()=>compiler.compile(`data result=query! {
        from(ic::NETWORK_DEVICE_KPI as k)
        |> project({stamp:k.ts,device:k.res_id,metric:k.cpu_usage})
        |> pivot({index:$.stamp,columns:$.device,values:$.metric,max_columns:3})
        |> fit_to_view()
      }; answer tree! {Answer []};`),error=>{
        const issue=error.diagnostics[0];
        assert.equal(issue.code,'pivot-coordinate-uniqueness');
        assert.doesNotMatch(issue.message,/Key: unknown/);
        assert.match(issue.reason,/唯一性证明/);
        assert.doesNotMatch(issue.reason,/分组列为|唯一键中/);
        assert.match(issue.suggestion,/重新聚合/);
        return true;
      });
      try { await checkScalarComposition(compiler,database,dialect); }
      catch (error) { failures.push(`${dialect} scalar composition ${error.stack}`); }
      try { await checkMixedObservations(compiler,database,dialect); }
      catch (error) { failures.push(`${dialect} mixed observations ${error.stack}`); }
      try { await checkRankComposition(compiler,database,dialect); }
      catch (error) { failures.push(`${dialect} rank composition ${error.stack}`); }
      for (const [name,options] of Object.entries(positives)) {
        try {
          const actual = await execute(compiler,database,dialect,options.table ?? query(options),Boolean(options.table));
          const expected = name === 'fullWindow' || name === 'onlyB'
            ? [{index:at(0),cells:[['B',60]]},{index:at(60),cells:[['B',60]]}]
            : [{index:at(0),cells:[['Z',0]]},{index:at(60),cells:[['Z',100]]}];
          if (name === 'fullWindow') expected.push({index:at(1380),cells:[['B',1000]]});
          assert.deepEqual(actual,options.expected ?? expected);
        } catch (error) { failures.push(`${dialect} ${name} ${error.message}`); }
      }
      for (const [name,[options,reason]] of Object.entries(negatives)) {
        try { assert.throws(() => compiler.compile(query(options)),reason); }
        catch (error) { failures.push(`${dialect} ${name} ${error.message}`); }
      }
    } finally { await compiler.close(); }
  }
} finally { rmSync(dir,{recursive:true,force:true}); }
if (failures.length) throw new Error(failures.join('\n'));
console.log('Sqlite and Uql composition passed');
