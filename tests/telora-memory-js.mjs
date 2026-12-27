import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createTeloraNodeCompiler} from '../vendors/telora/crates/telora-host-wasm/js/telora-node.mjs';

const hostWasm = readFileSync('vendors/telora/target/wasm32-unknown-unknown/wasm-release/telora_host.wasm');
const compiler = createTeloraNodeCompiler({hostWasm});
const scale = (name, factor) => ({
  name, is_pub: true, ty: {Fn: [['Int'], 'Int']},
  body: {Lambda: [['x'], {Binary: ['*', {Var: 'x'}, {LitInt: factor}]}]},
});
const request = {
  root_module: 'pricing', format: 'iife', provenance: true,
  meta_module: {defs: [scale('double', 2), scale('triple', 3)]},
  exports: ['double', 'triple'],
};
const result = compiler.compileMetaModuleToJs(request);
assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
assert.match(result.js, /^\(function createModule/);
const loaded = compiler.instantiateJs(result.js);
for (const [name, input, expected] of [['double', 21, 42], ['triple', 4, 12], ['double', -2, -4]]) {
  const call = loaded.call(name, input);
  assert.equal(call.ok, true, call.error);
  assert.equal(call.value, expected);
}
assert.equal(loaded.call('missing').ok, false);
console.log(`In-memory MetaModule JS passed (${hostWasm.length} host bytes, ${Buffer.byteLength(result.js)} JS bytes)`);
