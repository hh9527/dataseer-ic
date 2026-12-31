import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TeloraWasmGc } from '../vendors/dari/packages/dari-model/src/telora-wasm-gc.mjs';

const runtime = new TeloraWasmGc(readFileSync(process.argv[2]),
  readFileSync('vendors/dari/packages/dari-model/dist/telora-host.wasm'));
for (const dialect of ['Sqlite', 'Uql']) {
  function inspect(left, right, before = '', op = '==') {
    const source = `// 告警类型 🧭\r\ndata hit=query! {from(ic::CURRENT_ALARM as a) ${before}
      |> filter(${left} ${op} ${right}) |> count()};
      answer tree! {Answer [UseValue(ref=hit)]};`;
    const response = runtime.request('ontology/model', {method:'dari.queries', input:{source,dialect}});
    assert.ok(response.ok, JSON.stringify(response.diagnostics));
    const errors = response.ok.issues.filter(i => i.severity === 'Error');
    return {source,errors};
  }
  function reject(...args) {
    const {source,errors} = inspect(...args);
    assert.deepEqual(errors.map(i => [i.asset,i.code]), [['hit','unknown-type']], JSON.stringify(errors));
    const [issue] = errors;
    assert.equal(Buffer.from(source).subarray(issue.start_byte,issue.end_byte).toString(), args[1]);
    assert.equal(issue.message, `unknown type ${args[1].split('::').slice(0,2).join('::')}`);
    return issue.suggestion;
  }
  const wrong = 'ic::CurrentAlarmCleared::Uncleared';
  const correct = 'ic::AlarmCleared::Uncleared';
  assert.ok(reject('a.cleared',wrong).includes(correct));
  assert.deepEqual(inspect('a.cleared',correct).errors, []);
  const projected = '|> project({flag:a.cleared})';
  assert.ok(reject('$.flag',wrong,projected,'!=').includes(correct));
  assert.deepEqual(inspect('$.flag',correct,projected,'!=').errors, []);
  assert.match(reject('a.severity','ic::NoSuchEnum::Critical'), /ic::AlarmSeverity::Critical/);
  const other = reject('a.severity',wrong);
  assert.match(other,/ic::AlarmSeverity/);
  assert.doesNotMatch(other,/Uncleared|AlarmCleared/);
  assert.doesNotMatch(reject('a.alarm_name',wrong),/ic::/);
  assert.doesNotMatch(reject('is_some(a.cleared)',wrong),/ic::/);
  console.log(dialect,'unknown type hints passed');
}
