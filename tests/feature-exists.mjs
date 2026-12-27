import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from '../vendors/dari/packages/dari-core/src/index.ts';
import { createIntegration, createExecution } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import { openUqlReferenceExecutor } from '../vendors/dari/tests/uql-reference-executor.ts';
import { TeloraWasmGc } from '../vendors/dari/packages/dari-model/src/telora-wasm-gc.mjs';

const runtime = new TeloraWasmGc(readFileSync(process.argv[2]),
  readFileSync('vendors/dari/packages/dari-model/src/telora-host.wasm'));
const peer = 'data pool=query! {from(ic::NETWORK_DEVICE as r) |> project({key:r.id})};';
const projected = '|> project({key:x.id,label:x.name,flag:starts_with(x.name,"A")})';
const query = (predicate, before = '', prefix = '') => `# 设备 🧭\r\n${prefix}
  data hit=query! {from(ic::NETWORK_DEVICE as x) ${before}
    |> filter(${predicate}) |> count()};
  answer tree! {Answer [UseValue(ref=hit)]};`;

for (const dialect of ['Sqlite', 'Uql']) {
  function prove(source) {
    const response = runtime.request('ontology/model', {method:'dari.queries', input:{source,dialect}});
    assert.ok(response.ok, JSON.stringify(response.diagnostics));
    return response.ok;
  }
  function reject(source, code, fragment, suggestion) {
    const {issues,operations} = prove(source);
    assert.equal(operations, null, source);
    assert.deepEqual(issues.map(i => [i.asset,i.code]), [['hit',code]], JSON.stringify(issues));
    const [issue] = issues;
    assert.equal(Buffer.from(source).subarray(issue.start_byte,issue.end_byte).toString(), fragment);
    assert.match(issue.suggestion, suggestion);
    return issue;
  }
  for (const predicate of ['starts_with($,"A")','exists(x.name,starts_with($,"A"))']) {
    reject(query(predicate), 'bare-current-value', '$', /\$\..*filter\(/);
  }
  for (const [predicate, before] of [
    ['exists(x.name,starts_with(x.name,"A"))',''],
    ['exists(x.name,case_when(is_some(x.name),True,False))',''],
    ['exists($.label,$.flag)',projected],
    ['exists($.label,$.key)',projected],
  ]) {
    const issue = reject(query(predicate,before),'exists-predicate-not-supported',predicate,/filter\(/);
    assert.doesNotMatch(issue.reason,/布尔|Bool/);
  }
  for (const [predicate, code, before] of [
    ['exists(pool,x.id,pool.key)','exists-arity',''],
    ['exists(pool,pool.key == x.id)','exists-endpoints',''],
    ['exists(pool as other,other.key == x.id)','exists-endpoints',''],
    ['exists(pool as other,other.key == $.key)','exists-endpoints',projected],
    ['exists(pool as other,pool.key)','exists-endpoints',''],
  ]) {
    reject(query(predicate,before,peer),code,predicate,/exists\([^,]+, pool\.key\).*node->role/);
  }
  const joined = '|> connect(allow_none(x->site) as s)';
  const select = (before, value, prefix) => query('True',before,prefix)
    .replace('filter(True)',`project({id:${value}})`);
  for (const [before, column] of [['','x.id'],['','$.id'],[projected,'$.key']]) {
    const reversed = `exists(pool.key,${column})`;
    const issue = reject(query(`!${reversed}`,before,peer),'exists-argument-order',reversed,/exists\(/);
    assert.ok(issue.suggestion.includes(`exists(${column}, pool.key)`));
    reject(query(`exists(${column},poll.key)`,before),'unknown-external-relation','poll.key',/第二个参数.*投影/);
  }
  const scalar = reject(select('|> filter(exists(x.id,pool.key))','pool.key',peer),
    'cross-query-scalar-unsupported','pool.key',/exists\(当前列, pool.key\).*project.*共同身份.*connect.*别名/);
  assert.match(scalar.reason,/exists.*不会绑定右侧列/);
  const ambiguous = reject(select(joined,'$.id'),'projected-row-not-bound','$.id',/别名.*project/);
  assert.match(ambiguous.reason,/x、s/);
  reject(query('exists(x.id,x.missing)'),'unknown-model-member','x.missing',/成员/);
  reject(query('exists(pool.key,$.missing)',projected,peer),'unknown-projected-column','$.missing',/可用列/);
  reject(query('exists($.key,x.id)',projected),'relation-scope','x.id',/project/);
  for (const predicate of ['exists(pool.missing,x.id)','exists(x.id,pool.missing)']) {
    reject(query(predicate,'',peer),'unknown-external-column','pool.missing',/已投影.*key/);
  }
  reject(query('exists(pool.key,x.missing)','',peer),'unknown-model-member','x.missing',/成员/);
  reject(query('exists(pool.key,x.id)',projected,peer),'relation-scope','x.id',/project/);
  reject(query('exists(pool.key,old.id)','|> filter(exists(x->site as old,True))',peer),
    'exists-peer-scope','old.id',/connect/);
  const multiple = peer.replace('key:r.id','label:r.name,key:r.id');
  const readRight = reject(select('|> filter(exists(x.id,pool.key))','pool.label',multiple),
    'cross-query-scalar-unsupported','pool.label',/参照结果的匹配键列.*project.*共同身份.*connect.*别名/);
  assert.doesNotMatch(readRight.suggestion,/pool\.|identity/);
  const unprojected = peer.replace(' |> project({key:r.id})','');
  const noKey = reject(select('','pool.key',unprojected),
    'cross-query-scalar-unsupported','pool.key',/参照结果的匹配键列/);
  assert.doesNotMatch(noKey.suggestion,/pool\.|identity/);
  reject(query('exists(pool.key,x.id)','',multiple),'exists-argument-order','exists(pool.key,x.id)',/exists\(x.id, pool.key\)/);
  const sameName = query('exists($.key,pool.key)','',peer).replace('ic::NETWORK_DEVICE as x','pool as pool');
  reject(sameName,'exists-predicate-not-supported','exists($.key,pool.key)',/filter/);
  reject(sameName.replace('$.key,pool.key','pool.key,$.key'),
    'exists-predicate-not-supported','exists(pool.key,$.key)',/filter/);
  reject(query('exists()'),'exists-arity','exists()',/exists\(/);
  const legacy = 'exists(ic::relations::PORT_BELONGS_TO_NETWORK_DEVICE,x,p,True)';
  reject(query(legacy),'removed-relation-exists',legacy,/node->role/);
  for (const source of [
    query('starts_with(x.name,"A")'), query('$.flag',projected),
    query('exists(x.id,pool.key)','',peer), query('!exists($.key,pool.key)',projected,peer),
    select(joined,'x.id'), select(`${joined} |> project({id:x.id})`,'$.id'),
    query('exists($.id,pool.key)','',peer), query('exists(x->site as pool,pool.id == pool.id)','|> filter(exists(x.id,pool.key))',peer),
    query('exists(pool)','',peer), query('exists($->site)'),
    query('exists(x->kpis,2)'), query('exists(x->kpis as k,is_some(k.cpu_usage),2)'),
    query('exists(x->site as s,exists(s->network_devices as d,d.name == "A"))'),
  ]) {
    const {issues,operations} = prove(source);
    assert.ok(operations, `${source}\n${JSON.stringify(issues)}`);
  }
  console.log(dialect,'exists diagnostics and legal forms passed');
}

// A missing physical column makes an accidental read observable even when
// the SQL optimizer could otherwise discard an unused SELECT expression.
const model = process.argv[2];
const dir = mkdtempSync(join(tmpdir(),'membership-'));
const database = join(dir,'rows.sqlite');
const scan = 'from_union!(ic::AbstractDevice, [ic::NETWORK_DEVICE,ic::SERVER_DEVICE] as d)';
try {
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TABLE EntNetworkElementView(id TEXT PRIMARY KEY,name TEXT);
      CREATE TABLE PhysicalServerView(id TEXT PRIMARY KEY,name TEXT);
      INSERT INTO EntNetworkElementView VALUES ('a','skip'),('b','keep');
      INSERT INTO PhysicalServerView VALUES ('c','keep'),('d','last');`);
  } finally { db.close(); }
  for (const dialect of ['Sqlite','Uql']) {
    const compiler = await createIntegration({model,dialect,checkOnly:true});
    try {
      for (const [right,key,matched] of [
        ['filter(d.name == "keep") |> project({key:d.device_id,unused:d.manufacturer})','device_id',['b','c']],
        ['project({key:d.device_id,label:d.name}) |> filter($.label == "keep")','device_id',['b','c']],
        ['project({key:d.device_id}) |> order_by(desc($.key)) |> top(1)','device_id',['d']],
        ['group_by({label:d.name}) |> project({key:$.label,n:count()}) |> filter($.n > 1)','name',['b','c']],
      ]) {
        for (const anti of [false,true]) {
          const text = `data pool=query! {${scan} |> ${right}};
            data rows=query! {${scan} |> filter(${anti?'!':''}exists(d.${key},pool.key))
              |> project({id:d.device_id}) |> order_by(asc($.id)) |> top(10)};
            answer tree! {Answer [Table(data=rows)]};`;
          const artifact = compiler.compile(text);
          const host = createExecution({model,database,dialect,
            uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,text);
          try {
            const result = await resolve(host.program,{}, {model:host.executor,contextContractId:artifact.contextContractId});
            const expected = ['a','b','c','d'].filter(id => matched.includes(id) !== anti);
            assert.deepEqual(result.values.rows.map(row => row.id),expected,`${dialect} ${text}`);
          } finally { await host.close(); }
        }
      }
      console.log(dialect,'membership projection and right-side row restrictions passed');
    } finally { await compiler.close(); }
  }
} finally { rmSync(dir,{recursive:true,force:true}); }
