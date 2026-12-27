import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';
import {integrateModel, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const query = (value, before = '', intermediate = '') => `
  data result=query! {
    from(ic::STORAGE_DEVICE as s) ${before} |> group_by({}) ${intermediate}
    |> project({v:${value}}) |> into_one()
  }; answer tree! {Answer [UseValue(ref=result.v)]};`;

for (const dialect of ['Sqlite','Uql']) {
  const {bridge, request} = await openModelSession(model, dialect);
  const compiler = integrateModel({model,dialect,checkOnly:true}, {dialect}, bridge);
  async function run(source, db = database) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database:db,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(db) : undefined},artifact,source);
    try {
      const result = await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId});
      return result.answer;
    } finally { await host.close(); }
  }
  try {
    const fixtureSource = id => readFileSync(new URL(`./dari-cases/${id}.dari`, import.meta.url), 'utf8');
    function issueAt(source, asset, code, expression) {
      const {issues} = bridge.frontend(source, true);
      assert.equal(issues.length, 1, JSON.stringify(issues));
      const [issue] = issues;
      assert.equal(issue.asset, asset);
      assert.equal(issue.code, code);
      assert.equal(Buffer.from(source).subarray(issue.start_byte, issue.end_byte).toString(), expression);
      return issue;
    }
    const ports = fixtureSource('094/error-both-members-two-consumers');
    const nav = issueAt(ports, 'per_port', 'group-key-navigation', '$.port.device.name');
    assert.match(nav.suggestion, /connect.*p->device/);
    compiler.compile(ports.replace('device:$.port.device.name,', ''));
    compiler.compile(ports.replace('|> group_by', '|> connect(deny_none(p->device) as peer) |> group_by')
      .replaceAll('$.port.device.name', 'peer.name'));
    const renamed = ports.replace('{port:p}', '{endpoint:p}').replaceAll('$.port.', '$.endpoint.');
    issueAt(renamed, 'per_port', 'group-key-navigation', '$.endpoint.device.name');
    issueAt(fixtureSource('095/error-legacy-latest'), 'stats', 'unknown-model-member', 'k.cpu_usage_latest');
    for (const [id, outer, inner] of [['avg','avg','avg'], ['latest','max','latest']]) {
      const source = fixtureSource(`095/error-nested-${id}`);
      const operand = `${inner}(k.cpu_usage)`;
      const expression = `${outer}(${operand})`;
      const nested = issueAt(source, 'stats', 'measure-double-aggregate', expression);
      assert.match(nested.suggestion, /project.*group_by/);
      compiler.compile(source.replace(expression, operand));
      compiler.compile(`data stats=query! {from(ic::NETWORK_DEVICE_KPI as k)
        |> connect(deny_none(k->device) as d) |> group_by(d) |> project({id:d.id,v:${operand}})};
        data summary=query! {from(stats) |> group_by({}) |> project({v:${outer}($.v)}) |> into_one()};
        answer tree! {Answer [UseValue(ref=summary.v)]};`);
    }
    for (const expression of ['max(case_when(count() > 0, 1, 0))','sum(avg(s.capacity) + s.capacity)']) {
      issueAt(query(expression), 'result', 'measure-double-aggregate', expression);
    }
    const projected = '|> project({x:s.capacity})';
    for (const expression of ['avg(avg($.x))', 'max(convert!(avg($.x), TB))', 'sum($.x + avg($.x))']) {
      issueAt(query(expression, projected), 'result', 'measure-double-aggregate', expression);
    }
    compiler.compile(query('max(convert!($.x, TB))', projected));
    compiler.compile(query('max($.m)', projected, '|> project({m:avg($.x)}) |> group_by({})'));
    const clock = 'data ctx=context! {now:Context::Now}; data window=rolling_range(ctx.now,hours(24));';
    for (const expression of [
      'count_distinct(fixed_bucket(max(k.ts),window.start,hours(1),24))',
      'count_distinct(time_bucket(max(k.ts),BucketUnit::Hour))',
      'count_if(in_range(max(k.ts),window))',
      'count_if(deny_none(avg(k.cpu_usage) > k.cpu_usage))',
    ]) {
      const source = `${clock} data result=query! {from(ic::NETWORK_DEVICE_KPI as k)
        |> group_by({}) |> project({v:${expression}}) |> into_one()};
        answer tree! {Answer [UseValue(ref=result.v)]};`;
      issueAt(source, 'result', 'measure-double-aggregate', expression);
    }
    const product = fixtureSource('303/error-percent-times-count');
    const refined = fixtureSource('303/error-refined-product');
    for (const [source, expression] of [
      [product, 'k.online_rate * k.online_rate_effective_count'],
      [refined, '$.samples * $.rate'],
      [refined.replace('  |> filter(is_some($.rate)) |> filter(is_some($.samples))', ''), '$.samples * $.rate'],
      [product.replace('|> project', '|> filter(is_some(k.online_rate)) |> filter(is_some(k.online_rate_effective_count)) |> project'),
        'k.online_rate * k.online_rate_effective_count'],
    ]) {
      const issue = issueAt(source, 'rows', 'arithmetic-dimension-mismatch', expression);
      assert.match(issue.reason, /量纲/);
      assert.match(issue.suggestion, /等权.*avg.*分子.*分母.*ratio/);
    }
    for (const [expression, code] of [['$.rate + $.rate','arithmetic-capability'],
      ['$.samples + 1','arithmetic-unit-mismatch'], ['$.samples + $.rate','arithmetic-metric-mismatch']]) {
      issueAt(refined.replace('$.samples * $.rate', expression), 'rows', code, expression);
    }
    const countScale = issueAt(refined.replace('$.samples * $.rate', '$.samples * 2'),
      'rows', 'arithmetic-capability', '$.samples * 2');
    assert.doesNotMatch(countScale.suggestion, /avg/);
    const aggregate = 'avg(k.online_rate * k.online_rate_effective_count)';
    issueAt(product.replace('|> project({weighted:k.online_rate * k.online_rate_effective_count})',
      `|> group_by({}) |> project({weighted:${aggregate}})`), 'rows', 'arithmetic-dimension-mismatch', aggregate);
    // Disjoint NULL masks distinguish a restriction on x from a restriction
    // on the whole sum. The row (10,NULL) must remain in the selected rows.
    const dir = mkdtempSync(join(tmpdir(), 'projection-guards-'));
    try {
      const db = join(dir, 'guards.sqlite');
      const fixture = new DatabaseSync(db);
      try {
        fixture.exec(`CREATE TABLE HuaweiStorageDevice(totalStoragePoolCapacity REAL, unUsedCapacity REAL);
          INSERT INTO HuaweiStorageDevice VALUES (10,NULL),(NULL,9),(30,5),(90,5),(NULL,NULL);
          CREATE TABLE DeviceOnlineKPI(onlineRate REAL,onlineRateEffcnt INTEGER);
          INSERT INTO DeviceOnlineKPI VALUES (80,3),(90,NULL),(NULL,5);
          CREATE TABLE NetworkDeviceKPI(resId TEXT,ts TEXT,cpuUsage REAL);
          INSERT INTO NetworkDeviceKPI VALUES ('a','2026-01-01T00:00:00Z',90),('b','2026-01-01T00:00:00Z',10)`);
      } finally { fixture.close(); }
      const nullable = fixtureSource('303/ok-nullable-add');
      const refinedAdd = fixtureSource('303/ok-refined-add');
      assert.equal(await run(nullable,db),'*1*');
      assert.equal(await run(refinedAdd,db),'*0*');
      assert.equal(await run(refinedAdd.replace('is_none($.total)','is_some($.total)'),db),'*2*');
      assert.equal(await run(refinedAdd.replace('|> filter(is_some($.samples))',''),db),'*1*');
      assert.equal(await run(nullable.replace('|> project', '|> filter(is_some(k.online_rate_effective_count)) |> project'),db),'*0*');
      const rows = steps => `data result=query! {from(ic::STORAGE_DEVICE as s)
        |> project({x:s.capacity,y:s.free_space}) ${steps} |> count()
      }; answer tree! {Answer [UseValue(ref=result)]};`;
      const evaluate = steps => run(rows(steps),db);
      const inline = '|> project({z:deny_none($.x) + $.y})';
      const split = '|> project({x:deny_none($.x),y:$.y}) |> project({z:$.x + $.y})';
      const presentX = await evaluate('|> filter(is_some($.x))');
      assert.equal(presentX,'*3*');
      assert.equal(await evaluate(inline),presentX);
      assert.equal(await evaluate('|> project({a:deny_none($.x),b:deny_none($.x) + $.y})'),presentX);
      assert.equal(await evaluate(`${inline} |> filter(is_none($.z))`),'*1*');
      assert.equal(await evaluate(split),presentX);
      assert.equal(await evaluate(`${inline} |> filter(is_none($.z))`),await evaluate(`${split} |> filter(is_none($.z))`));
      const both = await evaluate('|> filter(is_some($.x) && is_some($.y))');
      assert.equal(both,'*2*');
      assert.equal(await evaluate('|> project({z:deny_none($.x) + deny_none($.y)})'),both);
      assert.equal(await evaluate('|> project({z:deny_none($.x + $.y)})'),both);
      assert.equal(await evaluate('|> project({z:deny_none(convert!($.x,TB)) + convert!($.y,TB)})'),presentX);
      assert.throws(() => compiler.compile(rows('|> project({z:case_when(is_some($.y),deny_none($.x),$.y)})')),
        /conditional|分步投影/);
      assert.throws(() => compiler.compile(rows('|> project({a:deny_none($.x) + $.y,m:avg($.x,$.y)})')),
        /population|分步投影/);
      const relative = await evaluate('|> filter(deny_none($.x > avg($.x)))');
      assert.equal(await evaluate('|> filter(deny_none(avg($.x) < $.x))'),relative);
      assert.equal(await evaluate('|> filter(deny_none(avg($.x) < $.x) && is_some($.y))'),relative);
      assert.equal(await evaluate('|> filter(deny_none($.x > avg($.x)) && deny_none($.x == max($.x)))'),relative);
      // The matching population contains only 90. Computing the threshold
      // before the semi-join would compare it to 50 and return one row.
      const ranked = (predicate,project=false) => `data chosen=query! {from(ic::NETWORK_DEVICE_KPI as r)
        |> filter(r.res_id == ic::NetworkDeviceById("a")) |> project({key:r.res_id})};
        data n=query! {from(ic::NETWORK_DEVICE_KPI as a) |> top_per({id:a.res_id},desc(a.ts),1)
          ${project ? '|> project({id:a.res_id,x:a.cpu_usage})' : ''}
          |> filter(exists(${project ? '$.id' : 'a.res_id'},chosen.key))
          |> filter(${predicate.replaceAll('X',project ? '$.x' : 'a.cpu_usage')}) |> count()};
        answer tree! {Answer [UseValue(ref=n)]};`;
      for (const [condition,expected] of [['deny_none(X > avg(X))','*0*'],
        ['deny_none(avg(X) < X) && is_some(X)','*0*'],['is_some(X)','*1*']]) {
        assert.equal(await run(ranked(condition),db),expected,condition);
        assert.equal(await run(ranked(condition,true),db),expected,condition);
      }
      const window = 'avg($.x,$.y)';
      assert.equal(await evaluate(`|> project({v:convert!(${window},TB)}) |> filter(is_some($.v))`),
        await evaluate(`|> project({m:${window}}) |> project({v:convert!($.m,TB)}) |> filter(is_some($.v))`));
    } finally { rmSync(dir,{recursive:true,force:true}); }
    // Exercise the protocol directly so surface validation cannot mask a lost group.
    const record = (id, kind, fields) => ({id, kind, body:{kind:'record', fields}});
    const project = (name, value) => record(`select_${name}`, 'project', [{name, value}]);
    const output = name => ({kind:'output', name});
    const scan = {source:{kind:'scan', root:'s', nodes:[{id:'s', dataset:'ic::STORAGE_DEVICE'}]},
      steps:[record('scan', 'project', ['id','capacity'].map(name => ({name,value:{kind:'member',node:'s',member:name}})))]};
    const transform = (...steps) => request('ontology/model', {method:'transform', input:{
      dialect, max_rows:bridge.contract.default_max_rows, intent:{source:{kind:'regroup', inputs:[scan]}, steps}
    }});
    const group = record('group', 'group_by', []);
    const count = {kind:'call', name:'count', args:[]};
    const n = project('n', count);
    const total = project('total', output('n'));
    const one = {id:'one', kind:'into_one', body:{}};
    assert.equal(transform(group, n, total, one).result_kind, 'into_one');
    assert.equal(transform(group, n, {...group, id:'again'}, project('second', count), one).result_kind, 'into_one');
    assert.throws(() => transform(group), /unconsumed group_by/);
    assert.throws(() => transform(group, {...group, id:'again'}, n), /operator requires rows/);
    assert.throws(() => transform(group, {id:'distinct', kind:'distinct', body:{}}, n), /operator requires rows/);
    assert.throws(() => transform(group, n, project('second', count), one), /aggregate|group|projected|聚合/i);
    const key = {name:'k', value:output('id')};
    assert.throws(() => transform(record('keys', 'group_by', [key, key]), n), /duplicate group key/);
    assert.throws(() => transform(record('bad', 'group_by', [{name:'k', value:output('missing')}])),
      /unknown.*column|未知列/i);
    const order = id => ({id, kind:'order_by', body:{terms:[{direction:'Asc',value:output('id')}]}});
    const take = (id, count) => ({id, kind:'take', body:{count}});
    const partition = (id, keys, count, count_rows) => ({id,kind:'top_per',body:{keys,count,count_rows,
      terms:[{direction:'Asc',column:'id'}]}});
    const counted = limit => [order('initial'), take('bound',limit), partition('counts',['id'],1,true)];
    const finish = [order('final'), take('all',3)];
    const names = ['id','partition_total_count','partition_fetched_count'];
    const retained = names.map(name => ({name,value:output(name)}));
    const preserve = record('keep','project',retained);
    const distinct = {id:'unique',kind:'distinct',body:{}};
    const complete = partition('complete',['id'],1,false);
    assert.equal(transform(...counted(3), preserve, distinct, complete, ...finish).max_rows, 3);
    assert.throws(() => transform(...counted(3), complete), /truncate_per requires a final/);
    // A second top provably covers all three input rows, but it precedes
    // the counted partition and cannot close that partition's display.
    const bounded = [order('boundOrder'),take('boundRows',3),...counted(3)];
    assert.throws(() => transform(...bounded, preserve), /truncate_per requires a final/);
    assert.equal(transform(...bounded, preserve, ...finish).max_rows,3);
    assert.throws(() => transform(...counted(3), record('drop','project',retained.slice(0,2)), ...finish),
      /must preserve both/);
    const swapped = [retained[0], ...names.slice(1).map((name,i) => ({name,value:output(names[2-i])}))];
    assert.throws(() => transform(...counted(3), record('swap','project',swapped), ...finish), /must preserve both/);
    assert.throws(() => transform(...counted(3), record('lose_key','project',retained.slice(1)), distinct),
      /truncate_per counts describe/);
    const guard = {name:'c',value:{kind:'call',name:'deny_none',args:[output('capacity')]}};
    assert.throws(() => transform(...counted(3), record('guard','project',[...retained,guard]), ...finish),
      /truncate_per counts describe/);
    assert.throws(() => transform(...counted(3), partition('partial',['capacity'],1,false), ...finish),
      /truncate_per counts describe/);
    assert.throws(() => transform(...counted(3), order('last'), take('short',1)), /final limit/);
    assert.throws(() => transform(...counted(1), order('last'), {id:'skip',kind:'nth',body:{count:2}}),
      /truncate_per counts describe/);
    const filter = {id:'after_limit',kind:'filter',body:{kind:'call',name:'is_some',args:[output('capacity')]}};
    assert.equal(transform({...filter,id:'known'}, ...counted(3),
      record('narrow','project',[...retained,guard]), ...finish).max_rows, 3);
    assert.throws(() => transform(...counted(3), ...finish, filter), /truncate_per counts describe/);
    assert.equal(transform(...counted(3), ...finish, preserve).max_rows, 3);
    const sample = (predicate, explicit) => `
      data selected=query! {from(ic::NETWORK_DEVICE as d) |> project({id:d.id})};
      data rows=query! {
        from(ic::NETWORK_INTERFACE_KPI as k)
        |> connect(deny_none(k->port) as p) |> connect(deny_none(p->device) as d)
        |> filter(${predicate}(d.id,selected.id))
        |> group_by(${explicit ? '{resource:k,device:d.id}' : 'k'})
        |> project({match_key:k.res_id,${explicit ? 'device:d.id,' : ''} rate:latest(k.inbound_byte_rate)})
      };
      data n=query! {from(rows) |> count()}; answer tree! {Answer [UseValue(ref=n)]};`;
    for (const predicate of ['exists','!exists']) {
      assert.equal(await run(sample(predicate,false)),await run(sample(predicate,true)));
    }
    // Pending matches run on the input rows. feature-latest verifies the
    // winning sample, multiplicity and empty input against an explicit filter.
    for (const predicate of ['exists','!exists']) {
      const global = sample(predicate,false).replace('group_by(k)','group_by({})');
      const scalar = global.replace('match_key:k.res_id,','');
      const all = scalar.slice(scalar.indexOf('data rows=')).replace(`|> filter(${predicate}(d.id,selected.id))`,'');
      assert.equal(await run(scalar),await run(all));
      for (const key of ['k.res_id','d.id']) {
        assert.throws(()=>compiler.compile(global.replace('match_key:k.res_id',`match_key:${key}`)),/分组键|group|grain/);
      }
    }
    assert.throws(() => compiler.compile(query('sum(s.capacity)').replace('|> group_by({})','')), /group_by\(\{\}\)/);
    const ranked = (first, second = 'top_per', tail = 'filter(d.name == "A")') => `data rows=query! {
      from(ic::NETWORK_DEVICE as d) |> ${first}({key:d.name},asc(d.id),1)
      |> ${second}({key:d.name},asc(d.id),1) |> ${tail}
      |> project({id:d.id}) |> order_by(asc($.id)) |> top(5)
    }; answer tree! {Answer [Table(data=rows)]};`;
    compiler.compile(ranked('top_per'));
    assert.throws(() => compiler.compile(ranked('truncate_per')), /filter may change truncate_per counts/);
    for (const [first,second] of [['truncate_per','top_per'],['top_per','truncate_per']]) {
      const source = ranked(first,second,'connect(d->parent_device as parent)');
      assert.throws(() => compiler.compile(source),/connect may change truncate_per counts/);
    }
    const staged = query('case_when($.n > 0, $.n, 0)', '', '|> project({n:count()})');
    const baseline = await run(staged);
    assert.equal(await run(query('case_when(count() > 0, count(), 0)')), baseline);
    assert.equal(await run(query('case_when(!(count() > 0), 0, count())',
      '|> project({id:s.id})')), baseline);
    const converted = 'convert!(s.capacity, TB)';
    assert.equal(await run(query(`count_distinct(${converted})`)),
      await run(query('count_distinct($.c)', `|> project({c:${converted}})`)));
    assert.throws(() => compiler.compile(query('case_when(count(), count(), 0)')), /Bool/);
    assert.throws(() => compiler.compile(query('case_when(count() > 0, count(), "bad")')),
      /case_when branches|business type/);
    assert.throws(() => compiler.compile(query('case_when(is_some(s.capacity), count(), 0)')),
      /does not determine|grouped|group|分组/i);
    console.log(dialect, 'group feature composition passed');
  } finally { await compiler.close(); }
}
