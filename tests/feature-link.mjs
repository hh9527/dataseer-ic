import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const answer = 'answer tree! {Answer [UseValue(ref=n)]};';
const direct = `data n=query! {
  from(ic::NETWORK_DEVICE as d) |> filter(d.name != "" && d.name != "excluded") |> count()
}; ${answer}`;
const composed = (key, first, second) => `
  data a=""; data b="excluded";
  data base=query! {from(ic::NETWORK_DEVICE as d) |> filter(d.name != ${first}) |> project({id:d.id})};
  data peer=query! {from(ic::NETWORK_DEVICE as d) |> filter(d.name != ${second}) |> project({${key}:d.id})};
  data rows=query! {from(base as left_rows) |> filter(exists($.id,peer.${key})) |> project({renamed:$.id})};
  data n=query! {from(rows as input_rows) |> count()}; ${answer}`;
for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(source, path=database) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database:path,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(path) : undefined},artifact,source);
    try {
      return (await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId})).answer;
    } finally { await host.close(); }
  }
  try {
    const connectedGroup = (key, value='u.util', before='') => `
      data peer=query! {from(ic::NETWORK_INTERFACE_KPI as k)
        |> connect(deny_none(k->port) as p) |> group_by(p)
        |> project({id:p.id,util:avg(k.inbound_bandwidth_utilization)})};
      data rows=query! {from(ic::NETWORK_PORT as p)
        |> connect(deny_none(p->device) as d) |> project({device:d.id,port:p.id})
        |> connect(deny_none(peer) as u) ${before}
        |> group_by({${key}:$.device}) |> project({id:$.${key},util:avg(${value})})
        |> order_by(asc($.id)) |> top(5)};
      answer tree! {Answer [Table(data=rows)]};`;
    const dir102 = mkdtempSync(join(tmpdir(),'connected-group-'));
    try {
      const path = join(dir102,'ports.sqlite');
      const db = new DatabaseSync(path);
      try {
        db.exec(`CREATE TABLE EntNetworkElementView(id TEXT);
          CREATE TABLE EnterpriseNetworkLTP(id TEXT,refParentNE TEXT);
          CREATE TABLE NetworkDeviceInterfaceKPI(resId TEXT,tenantId TEXT,ts TEXT,ifInBandRate REAL);
          INSERT INTO EntNetworkElementView VALUES ('deviceA'),('deviceB');
          INSERT INTO EnterpriseNetworkLTP VALUES ('p1','deviceA'),('p2','deviceA'),('p3','deviceB');
          INSERT INTO NetworkDeviceInterfaceKPI VALUES ('p1','t','2026-01-01',10),
            ('p2','t','2026-01-01',30),('p3','t','2026-01-01',60);`);
      } finally { db.close(); }
      const expected = await run(connectedGroup('device'),path);
      assert.match(expected,/deviceA \| 20%/);
      assert.match(expected,/deviceB \| 60%/);
      for (const key of ['id','util','port']) {
        assert.equal(await run(connectedGroup(key),path),expected,key);
      }
      const rename = '|> project({device:$.device,derived:u.util})';
      assert.equal(await run(connectedGroup('id','$.derived',rename),path),expected);
      const dropped = connectedGroup('id','$.id').replace('project({device:d.id,port:p.id})',
        'project({id:p.id,device:d.id}) |> project({device:$.device,port:$.id})');
      for (const [source,code,reason] of [
        [dropped,'connect-column-scope','左侧没有投影列 id'],
        [connectedGroup('device','u.missing'),'connect-column-scope','u 没有投影列 missing'],
        [connectedGroup('id','u.device'),'connect-column-scope','u 没有投影列 device'],
        [connectedGroup('id','$.id'),'connect-column-scope','左侧没有投影列 id'],
        [connectedGroup('util','$.util'),'connect-column-scope','左侧没有投影列 util'],
        [connectedGroup('id','other.util'),'connect-alias-scope','没有别名 other'],
        [connectedGroup('id','u.util',rename),'unknown-binding','名称未绑定'],
      ]) {
        assert.throws(() => compiler.compile(source), e =>
          e.diagnostics?.some(d => d.code === code && d.reason?.includes(reason)));
      }
    } finally { rmSync(dir102,{recursive:true,force:true}); }
    const ranked = `data best=query! {from(ic::NETWORK_DEVICE as d) |> project({id:d.id,name:d.name})
      |> order_by(asc($.name)) |> top(1,asc($.id)) |> into_opt()};
      answer tree! {Answer [if let Some(r) = best [if best.has_boundary_tie [p ["tie"]] else []] else []]};`;
    compiler.compile(ranked);
    assert.throws(() => compiler.compile(ranked.replace('best.has_boundary_tie','r.has_boundary_tie')), /解包后的行/);
    assert.throws(() => compiler.compile(ranked.replace('|> into_opt()}','} |> into_opt()')), /右花括号/);
    const address = predicate => `data n=query! {from(ic::NETWORK_DEVICE as d)
      |> filter(${predicate}) |> count()}; ${answer}`;
    const exact = address('d.ip_address_ipv4 == ic::Ipv4("10.136.252.182")');
    assert.equal(await run(exact),await run(address('in_subnet(d.ip_address_ipv4,"10.136.252.182/32")')));
    assert.throws(() => compiler.compile(exact.replace('10.136','256.136')),/IPv4/);
    assert.throws(() => compiler.compile(exact.replace('ip_address_ipv4','ip_address')),/String|Ipv4/);
    const expected = await run(direct);
    for (const args of [['id','a','b'],['total_count','""','b'],['fetched_count','a','"excluded"'],['has_boundary_tie','""','"excluded"']]) {
      const source = composed(...args);
      assert.equal(await run(source), expected, args.join(' '));
      assert.equal(await run(source.replace('base as left_rows','base').replace('rows as input_rows','rows')), expected);
    }
    const projectedDevices = steps => `data n=query! {from(ic::NETWORK_DEVICE as d)
      |> project({key:d.id}) |> ${steps} |> count()}; ${answer}`;
    const siteHit = 'exists($->site)';
    const withSite = await run(address('exists(d->site)'));
    const withoutSite = await run(address('!exists(d->site)'));
    assert.equal(await run(projectedDevices(`filter(!(!${siteHit}))`)),withSite);
    assert.equal(await run(projectedDevices(`filter(!${siteHit} || !${siteHit})`)),withoutSite);
    assert.equal(await run(projectedDevices(`project({hit:${siteHit}}) |> filter($.hit)`)),withSite);
    const allSites = 'data sites=query! {from(ic::SITE as p) |> project({key:p.id})};';
    const inSites = 'exists(s.id,sites.key)';
    const atSite = condition => `exists($->site as s,${condition})`;
    assert.equal(await run(allSites + projectedDevices(`filter(!${atSite(inSites)})`)),withoutSite);
    assert.equal(await run(allSites + projectedDevices(`filter(${atSite(`!${inSites}`)})`)),
      await run(address('d.id != d.id')));
    assert.equal(await run(allSites + projectedDevices(`filter(${atSite(`${inSites} || ${inSites}`)})`)),withSite);
    const byCapacity = (test, steps) => `data capacities=query! {from(ic::STORAGE_DEVICE as r)
      |> project({v:r.capacity})};
      data n=query! {from(ic::STORAGE_DEVICE as d) |> project({v:d.capacity})
      |> ${steps.replaceAll('TEST',test)} |> count()}; ${answer}`;
    const capacityHit = 'exists($.v,capacities.v)';
    const absent = await run(`data n=query! {from(ic::STORAGE_DEVICE as d)
      |> filter(is_none(d.capacity)) |> count()}; ${answer}`);
    for (const steps of ['filter(!TEST)', 'filter(!(TEST || TEST))', 'project({hit:TEST}) |> filter(!$.hit)']) {
      assert.equal(await run(byCapacity(capacityHit,steps)),absent,steps);
    }
    const devices = 'data devices=query! {from_union!(ic::AbstractDevice + ic::IsManaged, ic::ALL_DEVICES as d) |> project({id:d.device_id})};';
    const memory = steps => `${devices} data rows=query! {from(ic::DEVICE_MEMORY_SAMPLES as s)
      |> top_per({device:s.device_id},desc(s.ts),1) |> ${steps}
      |> order_by(asc($.id)) |> top(5)}; answer tree! {Answer [Table(data=rows)]};`;
    const values = 'project({id:s.device_id,usage:s.memory_usage})';
    for (const sign of ['', '!']) {
      const selected = memory(`filter(s.memory_usage > Percent(80)) |> filter(${sign}exists(s.device_id,devices.id)) |> ${values}`);
      const exported = memory(`${values} |> filter($.usage > Percent(80)) |> filter(${sign}exists($.id,devices.id))`);
      assert.equal(await run(selected),await run(exported));
    }
    const hit = 'filter(exists(s.device_id,devices.id))';
    const afterRank = memory(`${hit} |> ${values}`);
    const beforeRank = afterRank.replace(`|> ${hit}`,'').replace('|> top_per',`|> ${hit} |> top_per`);
    assert.equal(await run(beforeRank),await run(afterRank));
    assert.throws(() => compiler.compile(afterRank.replace('top_per','truncate_per')), /truncate_per counts/);
    const rankedCount = `${devices} data n=query! {from(ic::DEVICE_MEMORY_SAMPLES as s)
      |> top_per({device:s.device_id},desc(s.ts),1) |> ${hit} |> count()}; ${answer}`;
    assert.equal(await run(rankedCount),await run(rankedCount.replace(hit,`${values} |> filter(exists($.id,devices.id))`)));
    const clockMatch = beforeRank.replace(devices,'data clocks=query! {from(ic::DEVICE_MEMORY_SAMPLES as r) |> filter(r.memory_usage > Percent(80)) |> project({clock:r.ts})};')
      .replace(hit,'filter(exists(s.ts,clocks.clock))');
    const explicitClock = clockMatch.replace('filter(exists(s.ts,clocks.clock))',
      'project({clock:s.ts,id:s.device_id,usage:s.memory_usage}) |> filter(exists($.clock,clocks.clock))')
      .replace('device:s.device_id','device:$.id').replace('desc(s.ts)','desc($.clock)').replace(values,'project({id:$.id,usage:$.usage})');
    assert.equal(await run(clockMatch),await run(explicitClock));
    // Both predicates are required. Only the device predicate is constant
    // when the next partition drops the clock component.
    const clockHit = 'filter(exists(s.ts,clocks.clock))';
    const deviceRank = 'top_per({device:s.device_id},desc(s.ts),1)';
    const sampleRank = 'top_per({device:s.device_id,clock:s.ts},desc(s.ts),1)';
    const twoKeys = `${devices} ${clockMatch.replace(clockHit,`${hit} |> ${clockHit}`)}`;
    const twoStages = twoKeys.replace(deviceRank,`${sampleRank} |> ${deviceRank}`);
    const between = twoKeys.replace(hit,`${sampleRank} |> ${hit}`);
    const expectedKeys = await run(twoKeys);
    assert.equal(await run(twoStages),expectedKeys);
    assert.equal(await run(between),expectedKeys);
    const groupedHits = `${devices} data n=query! {from(ic::DEVICE_MEMORY_SAMPLES as s) |> ${hit}
      |> group_by({device:s.device_id}) |> count()}; ${answer}`;
    assert.equal(await run(groupedHits),await run(groupedHits.replace('|> count()',
      '|> project({device:$.device,n:count()}) |> count()')));
    const pair = 'pair(from(ic::NETWORK_DEVICE_KPI as b))';
    const filter = 'filter(is_some(a.cpu_usage))';
    const paired = `data rows=query! {from(ic::NETWORK_DEVICE_KPI as a)
      |> ${pair} |> ${filter}
      |> group_by({before:a,after:b})
      |> project({before:avg(a.cpu_usage),after:avg(b.cpu_usage)})
      |> order_by(desc($.before),asc($.after)) |> top(1)
    }; answer tree! {Answer [Table(data=rows)]};`;
    const baseline = await run(paired);
    const prefiltered = paired.replace(`${pair} |> ${filter}`,`${filter} |> ${pair}`);
    assert.equal(await run(prefiltered),baseline);
    const projectedPair = `data left_rows=query! {from(ic::NETWORK_DEVICE_KPI as a) |> ${filter}
      |> project({key:a.res_id,tenant:a.tenant_id,clock:a.ts,load:a.cpu_usage})};
      ${paired.replace('from(ic::NETWORK_DEVICE_KPI as a)','from(left_rows as a)').replace(`|> ${filter}`,'').replace('avg(a.cpu_usage)','avg(a.load)')}`;
    assert.equal(await run(projectedPair),baseline);
    assert.throws(() => compiler.compile(projectedPair.replace('key:a.res_id,','')), /original grain/);
    assert.throws(() => compiler.compile(projectedPair.replace('avg(a.load)','avg(a.cpu_usage)')), /visible member/);
    const afterProjection = projectedPair.replace(` |> ${filter}`, '').replace('load:a.cpu_usage})',
      'load:a.cpu_usage}) |> filter(is_some($.load))');
    assert.equal(await run(afterProjection),baseline);
    const twice = afterProjection.replace('filter(is_some($.load))',
      'project({device:$.key,scope:$.tenant,ts:$.clock,value:$.load}) |> filter(is_some($.value))').replace('avg(a.load)','avg(a.value)');
    assert.equal(await run(twice),baseline);
    for (const part of ['device:$.key,','scope:$.tenant,','ts:$.clock,']) {
      assert.throws(() => compiler.compile(twice.replace(part,'')), /original grain/);
    }
    const keyedPair = twice.replace('filter(is_some($.value))','distinct() |> filter(is_some($.value))');
    const observations = `data rows=query! {from(ic::NETWORK_DEVICE_KPI as a)
      |> project({key:a.res_id,tenant:a.tenant_id,clock:a.ts,load:a.cpu_usage})
      |> distinct() |> group_by({id:$.key}) |> project({id:$.id,reading:latest($.load)})
      |> order_by(asc($.id)) |> top(5)}; answer tree! {Answer [Table(data=rows)]};`;
    for (const part of ['device:$.key,','scope:$.tenant,','ts:$.clock,']) {
      assert.throws(() => compiler.compile(keyedPair.replace(part,'')), /original grain/);
    }
    for (const part of ['tenant:a.tenant_id,','clock:a.ts,']) {
      assert.throws(() => compiler.compile(observations.replace(part,'')), /ordered observation|原始观测/);
    }
    const selected = 'distinct() |> order_by(asc($.ts)) |> top(1) |> distinct()';
    assert.throws(() => compiler.compile(keyedPair.replace('distinct()',selected)), /original grain/);
    assert.throws(() => compiler.compile(observations.replace('distinct()',selected.replace('$.ts','$.clock'))), /ordered observation|原始观测/);
    const fanout = 'connect(allow_none(a->device) as d) |> connect(allow_none(d->slots) as slots)';
    const expandRows = source => source.replace('project({key:a.res_id',`${fanout} |> project({key:a.res_id`);
    assert.throws(() => compiler.compile(expandRows(keyedPair)), /original grain/);
    assert.throws(() => compiler.compile(expandRows(observations)), /ordered observation|原始观测/);
    const dir = mkdtempSync(join(tmpdir(),'link-evidence-'));
    try {
      const path = join(dir,'sample.sqlite');
      const db = new DatabaseSync(path);
      try {
        db.exec(`CREATE TABLE NetworkDeviceKPI(resId TEXT,tenantId INTEGER,ts TEXT,cpuUsage REAL);
          INSERT INTO NetworkDeviceKPI VALUES ('a',1,'2026-01-01T00:00:00Z',90),
          ('a',1,'2026-01-02T00:00:00Z',NULL),('b',1,'2026-01-01T00:00:00Z',NULL);`);
      } finally { db.close(); }
      const sample = source => run(source,path);
      const samplePair = source => sample(source.replace('top(1)','top(5)'));
      const reference = await samplePair(paired);
      assert.notEqual(await samplePair(paired.replace(`|> ${filter}`,'')),reference);
      assert.equal(await samplePair(keyedPair),reference);
      assert.equal(await sample(observations),await sample(observations.replace('distinct() |> ','')));
      // The converted alias has no direct member origin. Its null guard can
      // replay against the sample expression even when pair cannot replay it.
      const withRatio = source => source.replace('load:a.cpu_usage})',
        'load:a.cpu_usage,ratio:convert!(a.cpu_usage,Ratio)})');
      const restrictedRows = await sample(observations.replace('distinct()', 'filter(is_some($.load))'));
      assert.notEqual(restrictedRows,await sample(observations));
      for (const guard of ['filter(is_some($.ratio))',
        'project({key:$.key,tenant:$.tenant,clock:$.clock,load:$.load,guard:deny_none($.ratio)})']) {
        const limited = withRatio(observations).replace('distinct()',`${guard} |> distinct()`);
        assert.equal(await sample(limited.replace('distinct() |> ','')),restrictedRows);
        const nonReplayable = withRatio(afterProjection).replace('filter(is_some($.load))',guard);
        assert.throws(() => compiler.compile(nonReplayable), /original grain/);
        assert.equal(await sample(limited),restrictedRows);
        const lostClock = limited.replace('distinct()',
          'project({key:$.key,tenant:$.tenant,load:$.load}) |> distinct()');
        assert.throws(() => compiler.compile(lostClock), /ordered observation|原始观测/);
        assert.throws(() => compiler.compile(limited.replace('distinct()',selected.replace('$.ts','$.clock'))),
          /ordered observation|原始观测/);
        assert.throws(() => compiler.compile(expandRows(limited)), /ordered observation|原始观测/);
      }
      const relative = x => `filter(deny_none(${x} > avg(${x})))`;
      const beforeProjection = (source,step) => source.replace('project({key:a.res_id',`${step} |> project({key:a.res_id`);
      for (const source of [beforeProjection(observations,relative('a.cpu_usage')),
        observations.replace('distinct()',`${relative('$.load')} |> distinct()`)]) {
        for (const variant of [source,source.replace('distinct() |> ','')]) {
          assert.throws(() => compiler.compile(variant), /latest requires an ordered observation/);
        }
      }
      assert.throws(() => compiler.compile(observations.replace(/project\(\{key:a.res_id[^\n]+\n.*?group_by/,
        `${relative('a.cpu_usage')} |> group_by`).replace('id:$.key','id:a.res_id').replace('latest($.load)','latest(a.cpu_usage)')),
        /latest requires an ordered observation/);
      assert.throws(() => compiler.compile(keyedPair.replace('distinct()',`${relative('$.value')} |> distinct()`)),/original grain/);
      const origin = 'data origin=Instant("2026-01-01T00:00:00Z"); ';
      const firstHour = t => `fixed_bucket(${t},origin,hours(1),1)`;
      const inHour = t => `filter(is_some(${firstHour(t)}))`;
      const inFirst = await sample(origin + observations.replace('distinct()', 'filter($.clock == origin) |> distinct()'));
      assert.notEqual(inFirst,await sample(observations));
      for (const source of [beforeProjection(observations,inHour('a.ts')),
        observations.replace('distinct()',`${inHour('$.clock')} |> distinct()`),
        observations.replace('load:a.cpu_usage})',`load:a.cpu_usage,bucket:${firstHour('a.ts')}}) |> filter(is_some($.bucket))`)]) {
        assert.equal(await sample(origin + source),inFirst,source);
      }
      const guarded = expr => afterProjection.replace('filter(is_some($.load))',
        `project({key:$.key,tenant:$.tenant,clock:$.clock,load:$.load,ratio:${expr}})`);
      for (const variant of [guarded('deny_none(convert!($.load,Ratio))'),guarded('convert!(deny_none($.load),Ratio)'),
        afterProjection.replace('is_some($.load)','is_some(convert!($.load,Ratio))')]) {
        assert.equal(await samplePair(variant),reference,variant);
      }
      // Only the earlier row of a matches. The two right witnesses must not
      // duplicate it. Once the clock leaves the partition, moving loses it.
      const keyed = (expr,ops) => `data cutoff=Instant("2026-01-01T12:00:00Z");
        data chosen=query! {from(ic::NETWORK_DEVICE_KPI as r) |> filter(r.res_id == ic::NetworkDeviceById("a"))
          |> project({flag:case_when(r.res_id == ic::NetworkDeviceById("a"),1,0)})};
        data n=query! {from(ic::NETWORK_DEVICE_KPI as s)
          |> ${ops.replace('HIT',`filter(exists(${expr},chosen.flag))`)} |> count()}; ${answer}`;
      const perSample = 'top_per({id:s.res_id,clock:s.ts},desc(s.ts),1)';
      const perDevice = 'top_per({id:s.res_id},desc(s.ts),1)';
      const term = 'case_when(s.res_id == ic::NetworkDeviceById("a") && s.ts < cutoff,1,0)';
      const moved = compiler.compile(keyed(term,`HIT |> ${perSample}`)).bindings.get('n').modelPlan.checked;
      assert.ok(moved.prefix.some(part => /CASE WHEN[\s\S]*ROW_NUMBER\(/i.test(part.sql)),
        'a partition containing every operand permits delayed expression evaluation');
      for (const ops of ['HIT',`HIT |> ${perSample} |> ${perDevice}`,`${perSample} |> HIT |> ${perDevice}`,
        `HIT |> ${perDevice}`,'HIT |> group_by({id:s.res_id})']) {
        assert.equal(await sample(keyed(term,ops)),'*1*',ops);
      }
      assert.equal(await sample(keyed(term,`${perDevice} |> HIT`)),'*0*');
      assert.equal(await sample(keyed(term,'HIT').replace('filter(exists','filter(!exists')),'*2*');
      const staged = `project({id:s.res_id,clock:s.ts}) |> HIT |> top_per({id:$.id,clock:$.clock},desc($.clock),1)
        |> top_per({id:$.id},desc($.clock),1)`;
      assert.equal(await sample(keyed(term.replace('s.res_id','$.id').replace('s.ts','$.clock'),staged)),'*1*');
    } finally { rmSync(dir,{recursive:true,force:true}); }
    const namedPair = `data right_rows=query! {from(ic::NETWORK_DEVICE_KPI as r)
      |> project({key:r.res_id,tenant:r.tenant_id,clock:r.ts,load:r.cpu_usage})
      |> filter(is_some($.load))}; ${twice.replace(pair,'pair(from(right_rows as b))').replace('avg(b.cpu_usage)','avg(b.load)')}`;
    const distinctRight = namedPair.replace('filter(is_some($.load))','filter(is_some($.load)) |> distinct()');
    assert.equal(await run(distinctRight),await run(namedPair));
    assert.throws(() => compiler.compile(distinctRight.replace('clock:r.ts,','')), /original grain/);
    const both = paired.replace(`|> ${filter}`,`|> ${filter} |> filter(is_some(b.cpu_usage))`);
    assert.equal(await run(namedPair),await run(both));
    assert.equal(await run(afterProjection.replace(pair,'pair(from(left_rows as b))').replace('avg(b.cpu_usage)','avg(b.load)')),await run(both));
    assert.throws(() => compiler.compile(namedPair.replace('clock:r.ts,','')), /original grain/);
    assert.throws(() => compiler.compile(namedPair.replace('avg(b.load)','avg(b.cpu_usage)')), /visible member/);
    assert.throws(() => compiler.compile(namedPair.replace('right_rows as b','right_rows as a')), /duplicate alias/i);
    const restricted = namedPair.replace('is_some($.load)','$.load < Percent(70)')
      .replace('is_some($.value)','$.value > Percent(20)');
    const directRestrictions = both.replace('is_some(a.cpu_usage)','a.cpu_usage > Percent(20)')
      .replace('is_some(b.cpu_usage)','b.cpu_usage < Percent(70)');
    assert.equal(await run(restricted),await run(directRestrictions));
    const renamed = prefiltered.replace('before:a,after:b','second:b,first:a')
      .replace('avg(a.cpu_usage)','avg($.first.cpu_usage)').replace('avg(b.cpu_usage)','avg($.second.cpu_usage)');
    assert.equal(await run(renamed),baseline);
    assert.throws(() => compiler.compile(paired.replace('after:b','after:a')), /unique declared node|each pair population/);
    assert.throws(() => compiler.compile(paired.replace('after:b','after:b.res_id')), /population identity/);
    assert.throws(() => compiler.compile(paired.replace('avg(b.cpu_usage)','avg(a.cpu_usage)')), /each pair population/);
    assert.throws(() => compiler.compile(paired.replace(filter,'filter(a.res_id == b.res_id)')), /cross pair populations|不同总体/);
    assert.throws(() => compiler.compile(paired.replace(pair,`project({x:a.cpu_usage}) |> ${pair}`)), /original grain/);
    assert.throws(() => compiler.compile(paired.replace(pair,`${pair} |> pair(from(ic::NETWORK_DEVICE_KPI as c))`)), /original grain/);
    assert.throws(() => compiler.compile(paired.replace('as b)', 'as a)')), /duplicate alias/i);
    const device = 'connect(allow_none(a->device) as d)';
    // Two visible identities in one population still cannot supply both sides.
    const connected = paired.replace(pair,`${device} |> ${pair}`);
    assert.throws(() => compiler.compile(connected.replace('after:b','after:d')), /unique declared node/);
    const expand = `${device} |> connect(allow_none(d->slots) as slots)`;
    for (const pipeline of [`${expand} |> ${pair}`, `${pair} |> ${expand}`]) {
      assert.throws(() => compiler.compile(paired.replace(pair,pipeline)), /original grain/);
    }
    const pending = 'group_by({before:a,after:b})';
    assert.throws(() => compiler.compile(paired.replace(pending,`${pending} |> ${filter}`)), /projection after group_by/);
    const unfinished = `data open_groups=query! {from(ic::NETWORK_DEVICE as d) |> group_by(d)};
      data n=query! {from(open_groups) |> count()}; ${answer}`;
    assert.throws(() => compiler.compile(unfinished), /\[open_groups\].*projection after group_by/);
    const missingField = unfinished.replace('from(open_groups)', 'from(open_groups) |> filter($.missing == 1)');
    assert.throws(() => compiler.compile(missingField), /\[open_groups\].*projection after group_by/);
    const regrouped = paired.replace('|> order_by', `|> group_by({value:$.before})
      |> project({before:$.value,after:max($.after)}) |> order_by`);
    compiler.compile(regrouped);
    const links = `data links=query! {from(ic::PHYSICAL_LINK as l)
      |> connect(deny_none(l->endpoint_sites) as s)
      |> project({link:l.id,site:s.id})};`;
    const grouped = `${links} data groups=query! {from(links)
      |> project({k:$.link,target:$.site}) |> group_by({site:$.target})
      |> project({site:$.site,n:count_distinct($.k)})
      |> order_by(desc($.n),asc($.site)) |> top(5)}; answer tree! {Answer [Table(data=groups)]};`;
    const directLinks = grouped.replace('}; data groups=query! {from(links)', '').replace('data links=', 'data groups=');
    assert.equal(await run(grouped), await run(directLinks));
    assert.throws(() => compiler.compile(grouped.replace('count_distinct($.k)','count()')), /multi-path|多路径/);
    assert.throws(() => compiler.compile(`${links} data n=query! {from(links) |> count()}; ${answer}`), /multi-path|多路径/);
    console.log(dialect, 'independent input plans and parameter slots passed');
  } finally { await compiler.close(); }
}
