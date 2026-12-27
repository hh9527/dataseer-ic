import assert from 'node:assert/strict';

export async function testQuantityComposition(compiler, run) {
  const query = (steps, value, dataset = 'STORAGE_DEVICE') => `
    data result = query! {
      from(ic::${dataset} as s) ${steps}
      |> group_by({}) |> project({v: ${value}}) |> into_one()
    };
    answer tree! {Answer [UseValue(ref=result.v)]};`;
  const sorted = await run(`data page=query! {
    from(ic::STORAGE_DEVICE as s) |> filter(is_some(s.capacity))
    |> project({cap:convert!(s.capacity, TB)}) |> order_by(desc($.cap)) |> top(5)
  }; answer tree! {Answer [Table(data=page)]};`);
  assert.match(sorted, /TB/);
  // A window and a relative filter must accept the same measure whether
  // conversion happens inside the operand or in the upstream projection.
  const compare = (inline, window) => {
    const source = inline ? 's.capacity' : 'convert!(s.capacity, TB)';
    const value = inline ? 'convert!($.v, TB)' : '$.v';
    const mean = `avg(${value}, $.kind)`;
    const steps = window
      ? `project({id:$.id,mean:${mean}}) |> order_by(asc($.id)) |> top(5)`
      : `filter(deny_none(${value} > ${mean})) |> count()`;
    return `data rows=query! {
      from(ic::STORAGE_DEVICE as s) |> filter(is_some(s.capacity))
      |> project({id:s.id,kind:s.device_type,v:${source}}) |> ${steps}
    }; answer tree! {Answer [${window ? 'Table(data=rows)' : 'UseValue(ref=rows)'}]};`;
  };
  for (const window of [false, true]) {
    const actual = await run(compare(true, window));
    assert.equal(actual, await run(compare(false, window)));
    if (window) assert.match(actual, /TB/);
  }
  const direct = await run(query('', 'convert!(avg(s.capacity), TB)'));
  assert.match(direct, /TB/);
  for (const [steps, value] of [
    ['', 'avg(convert!(s.capacity, TB))'],
    ['|> project({cap:s.capacity})', 'avg(convert!($.cap, TB))'],
    ['|> project({cap:s.capacity.convert!(TB)})', 'avg($.cap)'],
    ['|> project({cap:convert!(s.capacity, TB)}) |> filter(is_some($.cap))', 'avg($.cap)'],
  ]) {
    assert.equal(await run(query(steps, value)), direct, `${steps} ${value}`);
  }
  for (const [steps, value] of [
    ['', 'sum(convert!(s.cpu_usage, Ratio))'],
    ['|> project({rate:convert!(s.cpu_usage, Ratio)})', 'sum($.rate)'],
    ['|> project({rate:s.cpu_usage})', 'sum(convert!($.rate, Ratio))'],
  ]) {
    assert.throws(() => compiler.compile(query(steps, value, 'NETWORK_DEVICE_KPI')), /sum requires Sum/);
  }
  assert.throws(() => compiler.compile(query('', 'avg(convert!(s.capacity, Watts))')), /cannot convert|incompatible/);
}
