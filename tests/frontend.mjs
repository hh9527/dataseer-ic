import { parse as legacyParse } from '../vendors/dari/packages/dari-core/src/syntax.ts';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { TeloraWasmGc } from '../vendors/dari/packages/dari-model/src/telora-wasm-gc.mjs';

const runtime = new TeloraWasmGc(readFileSync(process.argv[2]),
  readFileSync('vendors/dari/packages/dari-model/src/telora-host.wasm'));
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
const sample = parse('# 中文 🧭\r\ndata x = 1;\nanswer tree! { Answer [p ["中文"]] };\n');
assert.deepEqual(sample.errors, []);
const slice = (result, [start, end]) => Buffer.from(result.text).subarray(start, end).toString();
assert.equal(slice(sample, sample.declarations[0]), 'data x = 1;');
const broken = parse('# 中文 🧭\ndata x = ;\ndata y = 2;');
assert.equal(broken.errors.length, 1);
const error = broken.errors[0];
assert.equal(error.start_byte, Buffer.byteLength('# 中文 🧭\ndata x = '));
assert.equal(slice(broken, [error.start_byte, error.end_byte]), ';');
assert.equal(slice(broken, broken.declarations[1]), 'data y = 2;');
for (const source of ['data x = (1;', 'data x = "unclosed;', 'answer tree! { Answer [']) {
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
const files = globSync('exam/questions/D[1-6]/D?-???.md').sort();
assert.ok(files.length);
const failures = [];

for (const file of files) {
  const src = readFileSync(file.replace(/\.md$/, '.dari'), 'utf8');
  const result = parse(src);
  assert.deepEqual(result.bindings.flatMap(d => d.problems), [], file);
  assert.deepEqual(result.bindings.map(d => d.symbol.name), legacyParse(src).map(d => d.name), file);
  if (result.errors.length) failures.push([file, result.errors.slice(0, 2)]);
}
console.log(`${files.length - failures.length}/${files.length} reference answers parsed`);
assert.deepEqual(failures.slice(0, 5), []);
assert.equal(request('contract', {}).contract_id, contract.contract_id);
