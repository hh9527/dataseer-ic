import assert from 'node:assert/strict';
import test from 'node:test';
import { audit, measure } from './uql-length.mjs';

const check = (...queries) => audit(['D1-001'], () => ({ uql: { queries } }), queries.length);

test('按 Unicode 码点计数，64000 字符允许，64001 字符拒绝', () => {
  for (const n of [63999, 64000, 64001]) {
    const sql = '中'.repeat(n - 1) + '🌍';
    assert.deepEqual(measure(sql, []), { template: n, inline: n });
    assert.equal(check({ sql, bindings: [] }).failures.length, Number(n > 64000));
  }
});

test('模板合格但模拟内联越界，定位计数语句且不打印绑定值', () => {
  const sql = 'x'.repeat(63994) + '?';
  const { failures } = check({ sql, bindings: ['abcd'] }, { sql, bindings: ['abcde'], total: true });
  assert.deepEqual(failures, ['D1-001 #2 计数 绑定 1 模板 63995 模拟内联 64001 超出 1 字符']);
});

test('跳过引号、双写及反斜线转义和注释，绑定只展开一次', () => {
  const prefix = "'a''?' \"b\"\"?\" `c``?` 'd\\'?' \"e\\\"?\" `f\\`?` -- ?\r\n/* ? */ ";
  const sql = prefix + '?,?,?,?,?,? -- ?';
  const rendered = prefix + "'a''?\\\\',NULL,FALSE,TRUE,-2,1.5 -- ?";
  assert.deepEqual(measure(sql, ["a'?\\", null, false, true, -2, 1.5]),
    { template: sql.length, inline: rendered.length });
});

test('拒绝不完整快照、未闭合文本及无法核对的绑定', () => {
  assert.throws(() => audit([], () => {}, 0));
  assert.throws(() => audit(['A'], () => ({ uql: { queries: [] } }), 1));
  assert.throws(() => audit(['A'], () => ({ uql: { queries: [], error: 'failed' } }), 0));
  for (const sql of ["'abc", '/*?', '?']) assert.throws(() => measure(sql, []));
  assert.throws(() => measure("'?'", [1]));
  for (const value of [{}, Infinity]) assert.throws(() => measure('?', [value]));
});
