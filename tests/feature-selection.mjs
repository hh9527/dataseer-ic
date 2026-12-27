import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';

const [model] = process.argv.slice(2);
const step = (kind, body) => ({id:kind, kind, body});
const column = (name, node, member) => ({name, value:{kind:'member', node, member}});
const project = (...fields) => step('project', {kind:'record', fields});
const asc = name => ({direction:'Asc', value:{kind:'output', name}});
const order = name => step('order_by', {terms:[asc(name)]});
const take = options => step('take', {count:3, ...options});
const device = {id:'d', dataset:'ic::NETWORK_DEVICE'};
const port = {id:'p', dataset:'ic::NETWORK_PORT'};
const base = {source:{kind:'scan', root:'d', nodes:[device]},
  steps:[project(column('key','d','id'), column('label','d','name'))]};
const append = (plan, ...steps) => ({...plan, steps:[...plan.steps, ...steps]});
const derived = (input, ...steps) => ({source:{kind:'regroup', inputs:[input]}, steps});

async function execute(compiler, dialect, database, source) {
  const artifact = compiler.compile(source);
  const host = createExecution({model,database,dialect,
    uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
  const outputs = [];
  const executor = {...host.executor, async execute(...args) {
    const result = await host.executor.execute(...args);
    outputs.push(result.rows);
    return result;
  }};
  try {
    await resolve(host.program, {}, {model:executor,contextContractId:artifact.contextContractId});
    assert.equal(outputs.length,1);
    return outputs[0];
  } finally { await host.close(); }
}

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  try {
    const rows = steps => `data rows=query! {from(ic::NETWORK_DEVICE as d) ${steps}};
      answer tree! {Answer [Table(data=rows)]};`;
    const wide = '|> wide_per({device:d.name},asc(d.id),2)';
    const slots = '|> project({name:$.name,first:$.id_1,second:$.id_2}) |> order_by(asc($.name)) |> top(5)';
    compiler.compile(rows('|> wide_per(d,asc(d.name),2) |> project({id:$.id,second:$.name_2}) |> order_by(asc($.id)) |> top(5)'));
    assert.throws(() => compiler.compile(rows(`${wide} ${slots.replace('$.id_2','$.id')}`)),
      /unknown projected column|投影结果中没有该列/);
    assert.throws(() => compiler.compile(rows(`${wide.replace('asc(d.id)','asc(d.name)')} |> count()`)),
      /wide_per requires/);
    assert.throws(() => compiler.compile(rows(`${wide.replace(',2)',',500)')} |> count()`)), /wide_per requires/);
    const bounded = '|> project({id:d.id,name:d.name}) |> order_by(asc($.id)) |> top(3)';
    const countedRows = `${bounded} |> truncate_per({device:$.id},asc($.id),1)`;
    const keep = '|> project({id:$.id,partition_total_count:$.partition_total_count,partition_fetched_count:$.partition_fetched_count})';
    const end = '|> order_by(asc($.id)) |> top(3)';
    const scanCounts = '|> filter(d.name == "one") |> truncate_per({device:d.name},asc(d.id),1)';
    const dir = mkdtempSync(join(tmpdir(),'rank-selection-'));
    try {
      const database = join(dir,'rank.sqlite');
      const db = new DatabaseSync(database);
      try {
        db.exec(`CREATE TABLE EntNetworkElementView(id TEXT, name TEXT);
          INSERT INTO EntNetworkElementView VALUES ('c','one'),('x','two'),('a','one'),('b','one')`);
      } finally { db.close(); }
      for (const input of [wide,`|> project({name:d.name,id:d.id}) ${wide.replaceAll('d.','$.')}`]) {
        const packed = await execute(compiler,dialect,database,rows(`${input} ${slots}`));
        assert.deepEqual(packed.map(r => [r.name,r.first,r.second]),[['one','a','b'],['two','x',null]]);
      }
      const counts = await execute(compiler,dialect,database,rows(`${scanCounts} ${keep.replace('id:$.id','id:d.id')} ${end}`));
      assert.deepEqual(counts.map(r => [r.id,r.partition_total_count,r.partition_fetched_count]),[['a',3,1]]);
      const cover = '|> order_by(asc($.id)) |> top(4)';
      const first = `from(ic::NETWORK_DEVICE as d) ${bounded.replace('top(3)','top(4)')}
        |> truncate_per({device:$.name},asc($.id),2) ${keep.replace('id:$.id','id:$.id,name:$.name')}`;
      const split = (inner,outer) => `data selected=query! {${inner}};
        data rows=query! {from(selected) ${outer}};
        answer tree! {Answer [Table(data=rows)]};`;
      const readCounts = async source => (await execute(compiler,dialect,database,source))
        .map(r => [r.id,r.partition_total_count,r.partition_fetched_count]);
      const closed = `${first} ${cover}`;
      assert.deepEqual(await readCounts(split(closed,`${keep} ${end}`)),[['a',3,2],['b',3,2],['x',1,1]]);
      assert.deepEqual(await readCounts(split(closed,'|> order_by(asc($.id)) |> top(1)')),[['a',3,2]]);
      // An outer predicate sees the inner counts, not counts over its own survivors.
      assert.deepEqual(await readCounts(split(closed,`|> filter($.name == "one") ${end}`)),[['a',3,2],['b',3,2]]);
      assert.throws(() => compiler.compile(split(`${closed} |> filter($.name == "one")`,cover)),/truncate_per counts/);
      const again = `|> project({id:$.id}) |> truncate_per({device:$.id},asc($.id),1) ${keep}`;
      assert.deepEqual(await readCounts(split(closed,`${again} ${cover}`)),[['a',1,1],['b',1,1],['x',1,1]]);
      assert.throws(() => compiler.compile(split(first,cover)),/truncate_per requires a final order_by/);
      assert.throws(() => compiler.compile(split(`${first} ${end}`,cover)),/final limit/);
      assert.throws(() => compiler.compile(split(closed,again)),/truncate_per requires a final order_by/);
      assert.throws(() => compiler.compile(split(closed,`${again} ${end.replace('top(3)','top(1)')}`)),/final limit/);
    } finally { rmSync(dir,{recursive:true,force:true}); }
    compiler.compile(rows(`${countedRows} ${keep} |> distinct() |> top_per({device:$.id},asc($.id),1) ${end}`));
    for (const [tail,reason] of [
      [keep,/truncate_per requires a final/],
      [`${keep} ${end.replace('top(3)','top(1)')}`,/final limit/],
      [`|> project({id:$.id}) ${end}`,/preserve both/],
      [`${keep.replace('$.partition_total_count','$.partition_fetched_count')} ${end}`,/preserve both/],
      [`${keep} |> filter(is_some($.id)) ${end}`,/truncate_per counts/],
      [`|> wide_per({device:$.id},asc($.name),1) ${end}`,/truncate_per counts/],
    ]) assert.throws(() => compiler.compile(rows(`${countedRows} ${tail}`)),reason);
    const rankedScan = (operators, tail) => `data rows=query! {
      from(ic::NETWORK_DEVICE as d)
      ${operators.map(op => `|> ${op}({key:d.name},asc(d.id),1)`).join('\n')}
      |> ${tail} |> project({id:d.id}) |> order_by(asc($.id)) |> top(5)
    }; answer tree! {Answer [Table(data=rows)]};`;
    const ranks = ['top_per','top_per','top_per'];
    compiler.compile(rankedScan(ranks,'filter(d.name == "A")'));
    for (const index of [0,1,2]) {
      const counted = ranks.map((op,i) => i === index ? 'truncate_per' : op);
      for (const [tail,reason] of [
        ['filter(d.name == "A")', /filter may change truncate_per counts/],
        ['connect(d->parent_device as parent)', /connect may change truncate_per counts/],
      ]) assert.throws(() => compiler.compile(rankedScan(counted,tail)),reason);
    }
    // The second partition reads the peer and orders by a root column.
    // Neither the intervening filter nor the final projection owns those exports.
    compiler.compile(`data rows=query! {
      from(ic::NETWORK_SLOT as s)
      |> top_per({slot:s.id},asc(s.id),1)
      |> connect(deny_none(s->device) as d)
      |> filter(d.name != "")
      |> top_per({device:d.id},asc(s.id),1)
      |> project({slot:s.id,device:d.id,label:d.name})
      |> order_by(asc($.slot)) |> top(5)
    }; answer tree! {Answer [Table(data=rows)]};`);
  } finally { await compiler.close(); }
  const {bridge, request} = await openModelSession(model, dialect);
  const check = intent => request('ontology/model', {method:'transform',
    input:{intent, dialect, max_rows:bridge.contract.default_max_rows}});
  try {
    const input = step('rank_input',{projection:base.steps[0].body});
    const pack = step('wide_per',{keys:['label'],terms:[{direction:'Asc',column:'key'}],count:2});
    const directRank = (...steps) => ({source:base.source,steps:[input,...steps]});
    const page = [order('label'),take()];
    const packed = check(directRank(pack,...page));
    const call = (name,...args) => ({kind:'call',name,args});
    const peerName = column('label','d','name').value;
    const computed = call('case_when',call('is_some',peerName),peerName,peerName);
    const calculatedInput = step('rank_input',{projection:project(column('key','d','id'),
      {name:'label',value:call('case_when',{kind:'binary',op:'==',left:peerName,right:peerName},peerName,peerName)}).body});
    assert.deepEqual(check({source:base.source,steps:[calculatedInput,pack,...page]}).columns.map(c => c.name),
      packed.columns.map(c => c.name));
    const countedPeer = value => ({source:{kind:'scan',root:'p',nodes:[port,device]},steps:[
      step('rank_input',{projection:project(column('port','p','id')).body}),
      order('port'),take(),
      step('top_per',{keys:['port'],terms:[{direction:'Asc',column:'port'}],count:1,count_rows:true}),
      step('connect',{from:'p',to:'d',relation:'ic::relations::PORT_BELONGS_TO_NETWORK_DEVICE',allow_missing:true}),
      project({name:'label',value}),
      {...order('port'),id:'final_order'},{...take(),id:'final_take'}]});
    const peerRows = check(countedPeer(computed));
    assert.deepEqual(peerRows.columns.map(c => c.name),['port','label','partition_total_count','partition_fetched_count']);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE EnterpriseNetworkLTP(id TEXT,refParentNE TEXT);
        CREATE TABLE EntNetworkElementView(id TEXT,name TEXT);
        INSERT INTO EnterpriseNetworkLTP VALUES ('1','a'),('2','missing'),('3','a');
        INSERT INTO EntNetworkElementView VALUES ('a','alpha')`);
      const run = plan => db.prepare(plan.prefix.map(f => f.sql).join('')+plan.sql).all()
        .map(r => [r.port,r.label,r.partition_total_count,r.partition_fetched_count]);
      assert.deepEqual(run(peerRows),run(check(countedPeer(peerName))));
      assert.deepEqual(run(check(countedPeer(call('is_some',peerName)))),[['1',1,1,1],['2',0,1,1],['3',1,1,1]]);
    } finally { db.close(); }
    assert.throws(() => check(countedPeer(call('is_some',column('port','p','id').value))),/another endpoint/);
    assert.throws(() => check(countedPeer(call('deny_none',peerName))),/total row-local/);
    assert.throws(() => check(countedPeer(call('count',peerName))),/total row-local/);
    assert.throws(() => check(countedPeer({kind:'output',name:'port'})),/cannot read projected outputs/);
    assert.deepEqual(packed.columns.map(c => c.name),['label','key_1','key_2']);
    assert.equal(packed.columns[2].nullable,true);
    // A named projection may intervene between scan exports and the consumer.
    const forwarded = project(...['key','label'].map(name => ({name,value:{kind:'output',name}})));
    assert.deepEqual(check(directRank(forwarded,pack,...page)).columns,packed.columns);
    assert.deepEqual(check(derived(base,pack,...page)).columns,packed.columns);
    const implicit = {...input,body:{...input.body,node:'d'}};
    const byIdentity = {...pack,body:{keys:[],terms:[{direction:'Asc',column:'label'}],count:2}};
    const renamedKey = project({name:'device',value:{kind:'output',name:'key'}},
      {name:'label',value:{kind:'output',name:'label'}});
    assert.deepEqual(check(append({source:base.source,steps:[implicit,renamedKey,byIdentity]},
      order('device'),take())).columns.map(c => c.name),['device','label_1','label_2']);
    assert.throws(() => check(append({source:base.source,steps:[implicit,
      project({name:'label',value:{kind:'output',name:'label'}}),byIdentity]},...page)),/lost identity/);
    assert.throws(() => check(directRank({...input,id:'duplicate'})),/duplicate rank_input/);
    assert.throws(() => check(directRank(forwarded)),/missing partition ranking/);
    assert.throws(() => check(directRank({...pack,body:{...pack.body,count_rows:true}},...page)),
      /wide_per requires/);
    assert.throws(() => check(directRank({...pack,body:{...pack.body,keys:['label','label']}},...page)),
      /wide_per requires/);
    for (const end of [take(), take({check_tie:true}), take({tie_break:[asc('key')]}),
      step('nth',{count:2}), step('viewport',{})]) {
      const suffix = [order('label'), end];
      const direct = check(append(base, ...suffix));
      const split = check(derived(append(base, suffix[0]), end));
      for (const k of ['columns','result_evidence','key_columns','max_rows','min_rows','container','boundary_tie']) {
        assert.deepEqual(direct[k], split[k], `${dialect} ${end.kind} ${k}`);
      }
      if (end.kind === 'nth') assert.equal(direct.max_rows, 1);
      if (end.kind === 'viewport') assert.equal(direct.container, 'viewport');
      if (end.body.check_tie) assert.deepEqual(direct.boundary_tie.keys, ['label']);
    }
    const member = name => ({direction:'Asc', value:{kind:'member',node:'d',member:name}});
    const byMember = check(append(base, step('order_by',{terms:[member('name')]}),
      take({check_tie:true, tie_break:[member('id')]})));
    assert.deepEqual(byMember.boundary_tie.keys, ['label']);
    const renamed = derived(base, project({name:'title',value:{kind:'output',name:'label'}}));
    const renamedOrder = step('order_by',{terms:[member('name')]});
    assert.deepEqual(check(append(renamed, renamedOrder, take({check_tie:true}))).boundary_tie.keys, ['title']);
    assert.throws(() => check(append(base, order('key'), take({tie_break:[member('missing')]}))), /projected output/);
    assert.throws(() => check(append(base, order('key'))), /remote-row-bound|remote query requires/);
    assert.throws(() => check(append(base, take())), /requires order_by/);
    assert.throws(() => check(append(base, order('missing'), take())), /projected output/);
    assert.throws(() => check(append(base, order('key'), step('nth',{count:0}))), /positive position/);

    // The device may occur repeatedly in a port join. Selection is legal,
    // but the device alone does not establish uniqueness, even after renaming.
    const joined = {source:{kind:'scan', root:'d', nodes:[device,port]}, steps:[
      step('connect',{from:'p', to:'d', relation:'ic::relations::PORT_BELONGS_TO_NETWORK_DEVICE', required:true}),
      project(column('key','d','id'), column('port','p','id'))]};
    const rename = project({name:'alias', value:{kind:'output', name:'key'}});
    for (const [input, key] of [[joined,'key'], [derived(joined),'key'], [derived(joined,rename),'alias']]) {
      const sorted = append(input, order(key));
      const page = check(append(sorted, take({check_tie:true})));
      assert.equal(page.max_rows, 3);
      assert.deepEqual(page.boundary_tie.keys, [key]);
      assert.notDeepEqual(page.key_columns, [key]);
      assert.throws(() => check(append(input, take())), /requires order_by/);
      assert.throws(() => check(append(sorted, take(), step('into_opt',{}))), /optional-row-bound|into_opt requires|至多返回一行/);
    }
    const ranked = check(append(joined, order('key'), take({check_tie:true,tie_break:[asc('port')]})));
    assert.deepEqual(ranked.boundary_tie.keys, ['key']);
    console.log(dialect, 'scan selection evidence passed');
  } finally { await bridge.close(); }
}
