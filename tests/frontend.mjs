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
const files = globSync('exam/questions/D[1-6]/D?-???.md').sort();
assert.ok(files.length);
const failures = [];
for (const file of files) {
  const src = readFileSync(file.replace(/\.md$/, '.dari'), 'utf8');
  const result = parse(src);
  if (result.errors.length) failures.push([file, result.errors.slice(0, 2)]);
}
console.log(`${files.length - failures.length}/${files.length} reference answers parsed`);
assert.deepEqual(failures.slice(0, 5), []);
assert.equal(request('contract', {}).contract_id, contract.contract_id);
