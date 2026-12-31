import {testDisplay} from '../vendors/dari/tests/frontend-display.mjs';
import {SourceOffsets} from '../vendors/lab-ontology/query/src/source.ts';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { TeloraWasmGc } from '../vendors/dari/packages/dari-model/src/telora-wasm-gc.mjs';

const compiler = await createIntegration({model:process.argv[2],dialect:'Sqlite',checkOnly:true});
const check = compiler.checkProgram;
const render = source => resolve(check(source),{}, {interactiveAnswer:true,model:compiler.executor,contextContractId:compiler.options.contextContractId,
  context:{epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'}});
try {
const runtime = new TeloraWasmGc(readFileSync(process.argv[2]),
  readFileSync('vendors/dari/packages/dari-model/dist/telora-host.wasm'));
function request(method, input) {
  const reply = runtime.request('ontology/model', {method, input});
  assert.ok(!reply.error, JSON.stringify(reply.diagnostics));
  return reply.ok;
}
const contract = request('contract', {});
assert.ok(contract.contract_id);
function parse(source) {
  const result = request('dari.parse', source);
  assert.equal(result.contract_id, contract.contract_id);
  assert.equal(result.text, source);
  return result;
}
const sample = parse('// 中文 🧭\r\ndata x = 1; // 尾注\r\n/* 块注释\r\n   /* 嵌套 */ 多行 */ /**/ /***/ /* a*b/c */\r\ndata label = "// /* */ #";\ndata q = 6.0 / 2.0;\nanswer tree! { Answer [p ["中文"]] }; // EOF');
assert.deepEqual(sample.errors, []);
const slice = (result, [start, end]) => Buffer.from(result.text).subarray(start, end).toString();
assert.equal(slice(sample, sample.declarations[0]), 'data x = 1;');
const broken = parse('// 中文 🧭\ndata x = ;\ndata y = 2;');
assert.equal(broken.errors.length, 1);
const error = broken.errors[0];
assert.equal(error.start_byte, Buffer.byteLength('// 中文 🧭\ndata x = '));
assert.equal(slice(broken, [error.start_byte, error.end_byte]), ';');
assert.equal(slice(broken, broken.declarations[1]), 'data y = 2;');
for (const source of ['data x = (1;', 'data x = "unclosed;', 'answer tree! { Answer [', '# legacy comment\ndata x = 1;', 'data x = 1; /* unterminated', 'data x = 1; /* outer /* inner */']) {
  assert.ok(parse(source).errors.length, source);
}
for (const source of [
  'data x = rows[0].name;',
  'data x = ifs[0]; answer tree! { Answer [if x [p ["yes"]] else []] };',
  'type Row = Schema({key: Int}); data row: Row = {key: 1};',
  'data x = do { let a = 1; a + 2 * 3 };',
]) assert.deepEqual(parse(source).errors, [], source);
function bind(source) {
  const result = parse(source);
  assert.deepEqual(result.errors, [], source);
  return result.bindings;
}
const [x, y, rows, answer] = bind(`
  data x = 1;
  data y = do { let x = x; x };
  data rows = query! { from(ic::T as t) |> filter(t.id == x) };
  answer tree! { Answer [if let Some(v) = y [p [UseValue(ref = v)]] else [p [UseValue(ref = v)]]] };
`);
assert.deepEqual(y.references.map(r => r.target), [x.symbol.at, y.locals[0].at]);
assert.deepEqual(rows.references.map(r => [r.name, r.query, r.external_candidate]), [['t', true, null], ['x', true, x.symbol.at]]);
assert.deepEqual(rows.problems, []);
assert.deepEqual(answer.references.map(r => r.target), [y.symbol.at, answer.locals[0].at, null]);
assert.deepEqual(answer.problems.map(p => p.code), ['unknown-binding']);
const bad = bind('data a = b; data b = 1; data b = 2; data c = do { let i = 1; let i = 2; i }; data d = a;');
assert.deepEqual(bad.flatMap(d => d.problems.map(p => p.code)),
  ['unknown-binding', 'duplicate-declaration', 'duplicate-local']);
assert.equal(bad[4].references[0].target, bad[0].symbol.at);
const [alias, input, obj] = bind('type Params = Schema({x: Int}); data request: Params = input(); data obj = {request};');
assert.deepEqual(alias.problems, []);
assert.equal(input.references[0].target, alias.symbol.at);
assert.equal(obj.references[0].target, input.symbol.at);
const collision = bind('data t = 1; data q = query! { from(ic::T as t) |> project({id: t.id}) };');
assert.equal(collision[1].references[0].target, null);
assert.equal(collision[1].references[0].external_candidate, collision[0].symbol.at);
const shorthand = bind('data a = 1; data o = {"a"};');
assert.equal(shorthand[1].references[0].target, shorthand[0].symbol.at);
// A tree conditional splices children. Compare against the existing checker
// until the component contracts themselves have moved into Telora.
for (const fragment of ['[]', 'p ["one"]', 'h1 ["a"], p ["b"]', '[p ["a"], [], [p ["b"]]]', 'if True [p ["a"]] else []']) {
  const result = parse(`data fragment = tree! { ${fragment} };`);
  assert.deepEqual(result.errors, [], fragment);
  assert.equal(result.inferences[0].logical, 'TreeNodes', fragment);
}
const branch = body => `answer tree! { Answer [${body}] };`;
for (const body of [
  'if True [h1 ["title"], p ["body"]] else []',
  'if False [p ["body"]] else [if True ["text"] else []]',
  'if let Some(n) = 1 / 2 [UseValue(ref = n)] else [p ["none"]]',
]) {
  const source = branch(body);
  assert.deepEqual(bind(source).flatMap(d => d.problems), []);
  const guards = parse(source).inferences[0].guards;
  assert.ok(guards.length && guards.every(g => g.resolved && !g.errors.length));
  check(source);
}
for (const body of [
  'if True { 1 } else { 2 }', 'if True []', 'if let Other(n) = 1 / 2 [] else []',
]) assert.ok(parse(branch(body)).errors.length, body);
for (const body of [
  'if 1 [] else []', 'if (1 / 2) > 0 [] else []', 'if let Some(n) = 1 [] else []',
  'if True [] else [UseValue(ref = missing)]',
]) {
  const parsed = parse(branch(body));
  assert.ok(parsed.inferences[0].guards.some(g => g.errors.length) || parsed.bindings[0].problems.length, body);
  assert.throws(() => check(branch(body)), undefined, body);
}
for (const test of ['True', 'False']) {
  const source = branch(`p ["before"], if ${test} [h1 ["title"], p ["body"]] else [], p ["after"]`);
  const rendered = (await render(source)).answer;
  assert.match(rendered, /before[\s\S]*after/);
  if (test === 'True') assert.match(rendered, /before[\s\S]*title[\s\S]*body[\s\S]*after/);
  else assert.doesNotMatch(rendered, /title|body/);
}
const nested = parse(branch('if let Some(n) = 1 / 2 [if n > 0 [] else []] else [if 1 [] else []]'));
assert.deepEqual(nested.inferences[0].guards.map(g => [g.resolved, g.errors.length]), [[true, 0], [true, 0], [false, 1]]);
const absentValues = parse(`
  data picked: Option(ic::NetworkDeviceById) = None;
  data checkId = picked == ic::NetworkDeviceById("dev");
  data row: Option(Schema({name: Option(String)})) = None;
  data name = map_opt(row, $.name);
  data invalid: Int = None;
  type Percent = struct(String);
  type NetworkDeviceById = struct(String);
  type NestedType = struct(Option(Int));
`).inferences;
assert.deepEqual(absentValues.slice(0,4).map(d=>[d.logical,d.nullable]),
  [['NetworkDeviceById',true],['Bool',true],['Schema',true],['String',true]]);
assert.deepEqual(absentValues.slice(4).map(d=>d.errors.length), [1,1,1,1]);
const nominal = parse(`
  type DeviceKey = struct(String);
  type KeyAlias = DeviceKey;
  type OtherKey = struct(String);
  data id: DeviceKey = KeyAlias("dev");
  data same = id == DeviceKey("dev");
  data foreign: OtherKey = id;
  data wrong = DeviceKey(42);
  data modelKey: ic::NetworkDeviceById = ic::NetworkDeviceById("dev");
  data domain: ic::ResourceDomain = ic::ResourceDomain::Server;
  data wrongEnum = ic::ResourceDomain::NotPublished;
  data forged = ic::ResourceDomain("Server");
  data wrongId = ic::NetworkDeviceById(1);
`).inferences;
assert.deepEqual(nominal.flatMap((x,i)=>x.errors.length ? [i] : []),[5,6,9,10,11],JSON.stringify(nominal.map(x=>[x.name,x.logical,x.errors])));
assert.deepEqual([3,4,7].map(i=>nominal[i].logical),['DeviceKey','Bool','NetworkDeviceById']);
assert.ok(nominal[8].logical);
const typedInputs = parse(`
  type Key = Schema({id: Int});
  type Params = Key & Schema({rate: Option(Percent)});
  data params: Params = input();
  data rate = round(params.rate);
  data key: Key = {id: params.id};
  type Nested = Schema({key: Key});
  data nested: Nested = input();
  data nestedId = nested.key.id;
  data wrong: String = params.id;
  data missing = input();
  data bad: Int = input();
  type Conflict = Key & Schema({id: String});
  type InvalidNestedTable = Table(Nested);
  type Invalid = Table(Int);
  data wrongRow: Key = {id: True};
  data wrongCall: Params = input(1);
`).inferences;
assert.deepEqual(typedInputs.slice(0,8).flatMap(x=>x.errors), []);
assert.deepEqual(typedInputs.slice(3,5).map(x=>[x.logical,x.nullable]), [['Percent',true],['Schema',false]]);
assert.deepEqual(typedInputs.slice(6,8).map(x=>[x.logical,x.nullable]), [['Schema',false],['Int',false]]);
assert.deepEqual(typedInputs.slice(8).map(x=>x.errors.length), Array(8).fill(1));
assert.match(typedInputs.find(x=>x.name==='InvalidNestedTable').errors[0],/Table/);
const records = parse(`
  data n = 1;
  data row = { n, rate: ratio(n, 2), score: Percent(10) };
  data copy = row;
  data adjusted = copy.n + 1;
  data rate = round(copy.rate);
  data score = round(row.score);
  data absent = copy.missing;
  data duplicate = {n, n: 2};
`).inferences;
assert.deepEqual(records.slice(1,6).map(x=>[x.logical,x.nullable]),
  [['Schema',false],['Schema',false],['Int',false],['Ratio',true],['Percent',false]]);
assert.match(records[6].errors[0], /unknown record field/);
assert.match(records[7].errors[0], /duplicate record field/);
const rounded = parse(`
  data p = round(Percent(20), 1);
  data r = round(ratio(1, 2));
  data n = round(3);
  data invalid = round(True);
  data precision = round(Percent(1), 16);
`).inferences;
assert.deepEqual(rounded.slice(0,3).map(x=>[x.logical,x.nullable]), [['Percent',false],['Ratio',true],['Float',false]], JSON.stringify(rounded));
assert.match(rounded[3].errors[0], /numeric/);
assert.match(rounded[4].errors[0], /precision/);
const inferred = parse(`
  data x = 1;
  data y = x + 2.0;
  data z = ratio(x,2);
  data w = z |> unwrap_or(Ratio(0.0));
  data b = True && 1;
  data p = Percent(20);
  data q = p * p;
  data k = do { let a = 2; a * 3 };
  data a = 3 / 4;
  data overflow = 1.0 % 2;
  data mismatch = x == "1";
  data dep = q + 1;
  data opt = (1 / 2) > 0;
  data valid = is_some(opt);
  data invalid = x |> unwrap_or(0);
`).inferences;
assert.deepEqual(inferred.map(x => [x.logical, x.nullable]), [
  ['Int', false], ['Float', false], ['Ratio', true], ['Ratio', false],
  [null, null], ['Percent', false], [null, null], ['Int', false], ['Float', true],
  [null, null], [null, null], [null, null], ['Bool', true], ['Bool', false], [null, null],
]);
assert.deepEqual(inferred.flatMap((x, i) => x.errors.length ? [i] : []), [4, 6, 9, 10, 14]);
assert.match(inferred[6].errors[0], /dimensions/);
const files = globSync('exam/questions/D[1-6]/D?-???.md').sort();
assert.ok(files.length);
const failures = [];

for (const file of files) {
  const src = readFileSync(file.replace(/\.md$/, '.dari'), 'utf8');
  const result = parse(src);
  assert.deepEqual(result.inferences.flatMap(d => [...d.errors, ...d.guards.flatMap(g => g.errors)]), [], file);
  assert.deepEqual(result.bindings.flatMap(d => d.problems), [], file);
  assert.equal(result.bindings.length,result.declarations.length,file);
  for (const [i,{symbol}] of result.bindings.entries()) {
    const [start,end] = result.declarations[i];
    assert.ok(symbol.at >= start && symbol.at < end,file);
  }
  if (result.errors.length) failures.push([file, result.errors.slice(0, 2)]);
}
console.log(`${files.length - failures.length}/${files.length} reference answers parsed`);
assert.deepEqual(failures.slice(0, 5), []);
assert.equal(request('contract', {}).contract_id, contract.contract_id);

// This service has no database, renderer or message transport. A proof
// describes parameters and statements without acquiring any runtime data.
for (const dialect of ['Sqlite','Uql']) {
  const inputProgram = request('dari.queries', {dialect,source:`
    type Params = Schema({prefix: String});
    data params: Params = input();
    data devices = query! { from(ic::NETWORK_DEVICE as d)
      |> filter(starts_with(d.name, params.prefix))
      |> project({id:d.id}) |> order_by(asc($.id)) |> top(1) };
  `});
  assert.ok(inputProgram.batch?.accepted,JSON.stringify(inputProgram.batch?.queries[0].diagnostics));
  assert.deepEqual(inputProgram.batch.queries[0].result.parameters,[{field:null,logical:'String',name:'params.prefix'}]);
  const eq = id => `k.res_id == ic::NetworkDeviceById("${id}")`;
  const ne = eq('a').replace('==', '!=');
  for (const [predicate, expected] of [
    [ne, null], [`!(${eq('a')})`, null], [`!(${ne})`, 1],
    [`${eq('a')} || ${eq('b')}`, 2], [`${eq('a')} || ${ne}`, null],
    [`(${eq('a')} || ${eq('b')}) && ${ne}`, 2],
  ]) {
    const source = `data series = query! {
      from(ic::NETWORK_DEVICE_KPI as k) |> filter(${predicate})
      |> group_by({ts:k.ts, dev:k.res_id})
      |> project({ts:$.ts, dev:$.dev, cpu:avg(k.cpu_usage)})
      |> pivot({index:$.ts, columns:$.dev, values:$.cpu, max_columns:2}) |> fit_to_view()
    };`;
    const {batch} = request('dari.queries', {source, dialect});
    assert.ok(batch?.accepted, JSON.stringify(batch?.queries[0].diagnostics));
    assert.equal(batch.queries[0].result.evidence.pivot_column_bound, expected, `${dialect} ${predicate}`);
  }
  const host = await createIntegration({model:process.argv[2],dialect,checkOnly:true});
  const rejected = [];
  for (const file of files) {
    const source = readFileSync(file.replace(/\.md$/, '.dari'), 'utf8');
    const {batch, diagnostics, parsed, issues, artifact} = request('dari.queries', {source, dialect});
    assert.deepEqual(issues, [], file);
    assert.deepEqual(parsed.inferences.flatMap(d => [...d.errors,...d.components.flatMap(c => c.errors),...d.guards.filter(g => !g.resolved)]), [], file);
    if (!batch?.accepted) {
      const issues = [...diagnostics, ...(batch?.queries ?? []).flatMap(q => q.diagnostics)];
      rejected.push([file, issues.map(d => d.message).slice(0,2)]);
      continue;
    }
    const names = new Set(batch.queries.map(q=>q.name));
    assert.deepEqual(batch.queries.map(q=>q.name),parsed.bindings.map(b=>b.symbol.name).filter(n=>names.has(n)),file);
    // A relation used only as another query's input is lowered inline. Every
    // independently consumed declaration must have an inferred type.
    const inline = batch.queries.filter(q => !q.result).map(q => q.name);
    assert.deepEqual(parsed.inferences.filter(d => !d.logical).map(d => d.name), inline, file);
    const before = host.bridge.stats.requests;
    const compiled = host.compile(source);
    assert.equal(host.bridge.stats.requests-before,1,file);
    assert.equal(compiled.format,'dari-js',file);
    assert.equal(compiled.executable,artifact.executable,file);
    const proofs = new Map([...batch.queries,...batch.variants].map(q=>[q.name,q.result]));
    const plans = Object.fromEntries(Object.entries(artifact.manifest.plans).map(([id,ref])=>{
      const {plan,parameters,constants,dependencies} = proofs.get(ref.batch);
      return [id,{plan,parameters,constants,dependencies}];
    }));
    assert.deepEqual(compiled.manifest,{...artifact.manifest,plans},file);
    for (const q of batch.queries) if (q.result) {
      assert.ok(q.result.plan.sql, file);
      assert.deepEqual(q.result.evidence.columns, q.result.plan.columns, file);
    }
  }
  await host.close();
  console.log(`${dialect} ${files.length - rejected.length}/${files.length} query programs proved`);
  assert.deepEqual(rejected.slice(0, 10), []);
}
const prove = source => request('dari.queries', {source,dialect:'Sqlite'});
testDisplay(prove);
const sequenceSource = `
  data rate = 1 / 2;
  answer tree! { Answer [if let Some(p) = rate [[p ["值"], []], UseValue(ref = p)] else []] };
`;
const sequenceProgram = prove(sequenceSource);
assert.deepEqual(sequenceProgram.issues,[]);
const completeProgram = request('dari.compile',{source:sequenceSource,dialect:'Sqlite'});
assert.deepEqual(Object.keys(completeProgram).sort(),['artifact','batch','issues','parsed']);
assert.deepEqual(Object.keys(completeProgram.parsed).sort(),['contract_id','inferences']);
assert.ok(Object.hasOwn(sequenceProgram,'hints'));
assert.equal(sequenceProgram.parsed.text,sequenceSource);
assert.equal(sequenceProgram.parsed.bindings.length,2);
assert.equal(sequenceProgram.parsed.declarations.length,2);
for (const analysis of [sequenceProgram,completeProgram]) {
  assert.ok(!Object.hasOwn(analysis,'operations'));
  assert.ok(Array.isArray(analysis.artifact.manifest.type_names));
}
assert.deepEqual(completeProgram.artifact,sequenceProgram.artifact);
const nodes = sequenceProgram.artifact.manifest.nodes;
const branchNode = Object.values(nodes).find(n=>n.kind==='match');
assert.ok(nodes[branchNode.input].depends.includes('rate') || branchNode.input==='rate');
assert.ok(nodes[branchNode.some.root].reads.includes('local.'+branchNode.some.bind));
assert.deepEqual(nodes[branchNode.none.root].reads,[]);
assert.match((await render(sequenceSource)).answerHtml,/值[\s\S]*(?:50%|0\.5)/);
for (const src of ['data x = ;','data x = missing;',branch('Invalid []')]) {
  assert.equal(prove(src).artifact,null,src);
}
const diagnosticSource = `// 🧭 中文\r\n
data root = round(True);
data dependent = root + 1;
data downstream = dependent + 1;
data unknown = not_a_function(1);
answer tree! { Answer [UseValue(ref = downstream), if 1 [] else [Unknown []]] };`;
const badProgram = prove(diagnosticSource);
assert.equal(badProgram.artifact,null);
const located = badProgram.issues;
assert.deepEqual(located.map(i => [i.code,Buffer.from(diagnosticSource).subarray(i.start_byte,i.end_byte).toString()]), [
  ['declaration-type','round(True)'], ['unresolved-type','not_a_function(1)'], ['condition-type','1'], ['component-type','Unknown'],
]);
const partlyBound = branch('if missing [UseValue(ref = absent)] else [Grid(cols = 0) [], if 1 [] else []]');
const partialIssues = prove(partlyBound).issues;
assert.deepEqual(partialIssues.map(i=>[i.code,Buffer.from(partlyBound).subarray(i.start_byte,i.end_byte).toString()]),[
  ['unknown-binding','missing'],['unknown-binding','absent'],['condition-type','1'],['component-type','0'],
]);
const attributes = branch('p ["设备🧭"], if False [Grid(cols = 9, extra = True) []] else [p(id = "a", id = "b") []]');
const invalidAttrs = prove(attributes);
assert.equal(invalidAttrs.artifact,null);
assert.deepEqual(invalidAttrs.issues.map(i=>[i.code,Buffer.from(attributes).subarray(i.start_byte,i.end_byte).toString()]),[
  ['component-type','9'],['component-type','extra'],['component-type','id'],
]);
assert.equal(invalidAttrs.issues[2].start_byte,Buffer.from(attributes).lastIndexOf('id ='));
const valueAttributes = `data x = 42; ${branch('UseValue(precision = 13, ref = x, format = True)')}`;
const optionErrors = prove(valueAttributes).issues;
assert.deepEqual(optionErrors.map(i=>Buffer.from(valueAttributes).subarray(i.start_byte,i.end_byte).toString()),['13','True']);
const positions = new SourceOffsets(diagnosticSource);
for (const issue of located) {
  const {start,end} = positions.toChars({start:issue.start_byte,end:issue.end_byte});
  assert.equal(diagnosticSource.slice(start,end), Buffer.from(diagnosticSource).subarray(issue.start_byte,issue.end_byte).toString());
}
assert.equal(prove('data x = ;').issues[0].code,'syntax');
assert.equal(prove('data x = missing;').issues[0].code,'unknown-binding');
assert.match(prove('data x = do { let ignored = missing_call(1); 42 };').issues[0].message,/local binding ignored/);
assert.deepEqual(prove('data rows = table([{k:1}]); data empty = is_empty(rows);').issues,[]);
const top = 'from(ic::NETWORK_DEVICE as d) |> project({id:d.id}) |> order_by(asc($.id)) |> top(1)';
const rowsSource = `data rows = query! { ${top} };`;
for (const conversion of ['rows |> into_opt()', 'into_opt(rows)']) {
  const {batch} = prove(`${rowsSource} data single = ${conversion};`);
  assert.equal(batch.variants[0].result.evidence.result_kind,'into_opt');
}
const byDevice = limit => `data rows = query! {
  from(ic::NETWORK_DEVICE as d) |> project({device:d.id}) |> order_by(asc($.device)) |> top(${limit})
};`;
const multiple = prove(byDevice(2));
assert.deepEqual(multiple.batch.queries[0].result.evidence.key_columns,['device']);
const renamed = prove(`${byDevice(1)} data single = into_opt(rows);`);
assert.deepEqual(renamed.issues,[]);
for (const {result} of [...renamed.batch.queries,...renamed.batch.variants]) {
  assert.deepEqual(Object.keys(result).sort(),['constants','dependencies','evidence','intent','parameters','plan','references','warnings']);
  const {evidence} = result;
  assert.deepEqual(evidence.ordering,[{key:'device',direction:'asc'}]);
  assert.deepEqual(evidence.key_columns,[]); // At most one row makes the empty tuple a key.
  assert.equal(evidence.max_rows,1);
  assert.equal(evidence.result_evidence[0].name,'device');
  assert.equal(evidence.result_evidence[0].member.member,'id');
  assert.equal(evidence.result_evidence[0].entity.primary,true);
  for (const [key,value] of Object.entries(evidence)) assert.deepEqual(result.plan[key],value,key);
}
for (const [op,limit,code] of [['into_one',1,'exact-row-bound'],['into_opt',2,'optional-row-bound']]) {
  const source = `data label = "设备"; data rows = query! { ${top.replace('top(1)',`top(${limit})`)} |> ${op}() };`;
  const {issues} = prove(source);
  assert.deepEqual(issues.map(i=>i.code),[code]);
  const [issue] = issues;
  assert.equal(Buffer.from(source).subarray(issue.start_byte,issue.end_byte).toString(),`${op}()`);
}
const multipath = prove(`data rows = query! {
  from(ic::PHYSICAL_LINK as l) |> connect(allow_none(l->endpoint_sites) as s)
  |> project({link_id:l.id,site_id:s.id}) |> order_by(asc($.link_id)) |> top(5)
};`);
assert.deepEqual(multipath.issues.map(i=>i.code),['multipath-connect-usage']);
assert.match(multipath.issues[0].suggestion,/filter\(exists/);
const unordered = prove('data rows = query! { from(ic::NETWORK_DEVICE as d) |> project({id:d.id}) |> fit_to_view() };');
assert.deepEqual(unordered.issues.map(i=>i.code),['viewport-ordering']);
assert.match(unordered.issues[0].suggestion,/order_by/);
const unbounded = prove('data rows = query! { from(ic::NETWORK_DEVICE as d) |> project({id:d.id}) };');
assert.deepEqual(unbounded.issues.map(i=>i.code),['remote-row-bound']);
assert.match(unbounded.issues[0].suggestion,/fit_to_view/);
assert.doesNotMatch(unbounded.issues[0].suggestion,/top_per/);
const unboundedConsumer=prove(`data source=query! {from(ic::NETWORK_DEVICE as d) |> project({id:d.id})};
 data rows=query! {source |> project({id:$.id})};`);
assert.deepEqual(unboundedConsumer.issues.map(i=>[i.asset,i.code]),[['rows','remote-row-bound']]);
assert.ok(unbounded.issues[0].suggestion.includes(String(unbounded.issues[0].params.max_rows)));
const invalid = prove(`data rows = query! { ${top} |> into_one() };`).batch;
assert.equal(invalid.accepted,false);
assert.equal(prove(`data rows = query! { ${top} |> into_one() };`).issues[0].code,'exact-row-bound');
assert.equal(invalid.queries[0].result,null);
assert.match(JSON.stringify(invalid.queries[0].diagnostics),/exact-row-bound/);
assert.equal(prove('data x = ;').batch,null);
assert.equal(prove('data x = missing;').batch,null);
const independent=prove(`data bad = missing; data dependent = bad + 1;
 data another = round(True); answer tree! {Answer [UseValue(ref=dependent)]};`);
assert.equal(independent.artifact,null);
assert.deepEqual(independent.issues.map(i=>[i.asset,i.code]),[['bad','unknown-binding'],['another','declaration-type']]);
const references=prove(`data bad = missing;
 data dependent = query! {from(ic::NETWORK_DEVICE as d) |> filter(d.name == bad) |> project({id:d.id})};
 data second = query! {from(ic::NETWORK_DEVICE as d) |> filter(d.name == bad.name) |> project({id:d.id})};
 data shadow = query! {from(ic::NETWORK_DEVICE as bad) |> project({name:bad.wrong})};
 data other = query! {from(ic::NETWORK_DEVICE as d) |> filter(d.name == typo) |> project({id:d.id})};`);
assert.deepEqual(references.issues.map(i=>[i.asset,i.code]),[
 ['bad','unknown-binding'],['shadow','unknown-model-member'],['other','unknown-external']]);
assert.equal(references.artifact,null);
const recovered=prove('data ok=42; data x = ; data other = round(True);');
assert.equal(recovered.artifact,null);
assert.deepEqual(recovered.issues.map(i=>i.code),['syntax','declaration-type']);
assert.equal(recovered.parsed.inferences.find(d=>d.name==='ok').logical,'Int');
const optional = `data row = query! {
  from(ic::ALL_DEVICES as d) |> project({name:d.name, maker:d.manufacturer})
  |> order_by(asc($.name)) |> top(1) |> into_opt()
};`;
const inferredRows = prove(`${optional}
  data alias = row;
  data missing = alias.maker;
  data maker = map_opt(alias, $.maker);
  answer tree! { Answer [if let Some(r) = alias [
    if is_some(r.maker) [] else [], if r.maker == "A" [] else []
  ] else []] };
`).parsed.inferences;
assert.equal(inferredRows[0].shape.source, 'row');
assert.equal(inferredRows[1].nullable, true);
assert.match(inferredRows[2].errors[0], /optional row/);
assert.equal(inferredRows[3].nullable, true);
assert.deepEqual(inferredRows[4].guards.map(g => [g.resolved,g.errors.length]), [[true,0],[true,0],[false,1]]);
const treeErrors = source => prove(source).parsed.inferences.flatMap(d => [
  ...d.errors, ...d.components.flatMap(c => c.errors), ...d.guards.flatMap(g => g.errors),
]);
for (const [source,pattern] of [
  ['answer tree! { p ["x"] };', /one Answer root/],
  ['answer tree! { Answer [], Answer [] };', /one Answer root/],
  ['report doc = tree! { Answer [] };', /one Report root/],
  [branch('if True [] else [Answer []]'), /unique root/],
  [branch('if False [Unknown []] else []'), /Unknown component/],
  [branch('Grid(cols = 5) []'), /Grid cols/],
  [branch('Kpi []'), /Missing attribute label/],
  [branch('Kpi(label = "x", label = "y") []'), /Duplicate attribute/],
  [branch('br ["x"]'), /cannot have children/],
  [branch('UseValue(ref = 1 + 2)'), /direct scalar/],
  [`${rowsSource} ${branch('UseValue(ref = rows)')}`, /scalar reference/],
  [`${rowsSource} ${branch('UseReport(ref = rows)')}`, /report declaration/],
  [`${rowsSource.replace('top(1)','top(101)')} ${branch('Table(data = rows)')}`, /presentation-bound/],
  [`${optional} ${branch('Table(data = row)')}`, /Table or Viewport/],
  ['data bad = table([{a:1},{a:"x"}]);', /inconsistent type/],
]) assert.match(treeErrors(source).join('\n'),pattern,source);
const annotated = prove(`
  type Row = Schema({n: Float, label: Option(String)});
  data empty: Table(Row) = table([]);
  data row = {label:"ok", n:1};
  data one: Table(Row) = table([row]);
  data invalid: Table(Row) = table([{n:1, label:False}]);
`).parsed.inferences;
assert.deepEqual(annotated.slice(0,4).flatMap(d=>d.errors),[]);
assert.equal(annotated[1].shape.bounds.max_rows,0);
assert.equal(annotated[3].shape.bounds.min_rows,1);
assert.deepEqual(annotated[3].shape.columns.map(c=>[c.name,c.scalar.logical,c.scalar.nullable]),[['n','Float',false],['label','String',true]]);
assert.match(annotated[4].errors[0],/inconsistent type/);
const local = prove(`data rows = table([{a:1},{a:2}]); ${branch('Table(data = rows)')}`).parsed.inferences;
assert.equal(local[0].shape.bounds.max_rows,2);
assert.equal(local[1].components[1].inputs[0].source,'rows');
for (const [spec,pattern] of [
  ['{columns: [$.absent]}', /unknown display column/],
  ['{columns: ["absent"]}', /unknown display column/],
  ['{labels: {missing:"label"}}', /unknown display column/],
  ['{value_labels: {id: $.id.lookup!(names, ["missing"])}}', /unknown display column/],
  ['{value_labels: {id: $.id.lookup!(names, ["id"])}}', /String columns/],
  ['{value_labels: {id: $.label.lookup!(names)}}', /lookup field/],
  ['{value_labels: {id: $.id.lookup!([{value:True,label:"one"}])}}', /key type/],
  ['{value_labels: {id: $.id.lookup!([{value:1,label:5}])}}', /String/],
  ['{value_labels: {id: $.id.lookup!([{value:1,label:"ok"},{value:1,label:"other"}])}}', /duplicate lookup/],
]) {
  const source = `data names = table([{id:1,label:"a"}]); ${branch(`Table(data = names, spec = ${spec})`)}`;
  assert.match(treeErrors(source).join('\n'),pattern,spec);
}
} finally { await compiler.close(); }
