import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const devices = `data ids=query! {
  from(ic::STORAGE_DEVICE as r) |> filter(is_some(r.capacity)) |> project({id:r.id})
};`;
const average = (steps, value, prefix = devices) => `${prefix}
  data result=query! {
    from(ic::STORAGE_DEVICE as d) ${steps}
    |> group_by({}) |> project({v:${value}}) |> into_one()
  }; answer tree! {Answer [UseValue(ref=result.v)]};`;
const samples = `data ids=query! {
    from(ic::NETWORK_DEVICE_KPI as r) |> project({id:r.res_id}) |> distinct()
  };
  data result=query! {
    from(ic::NETWORK_DEVICE_KPI as k) |> filter(exists(ids))
    |> group_by({device:k,hour:time_bucket(k.ts,BucketUnit::Hour)})
    |> project({id:k.res_id,hour:$.hour,v:avg(convert!(k.cpu_usage,Ratio))})
    |> order_by(asc($.id)) |> top(5)
  }; answer tree! {Answer [Table(data=result)]};`;

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      const result = await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId});
      return result.answer;
    } finally { await host.close(); }
  }
  try {
    const baseline = await run(average('|> filter(is_some(d.capacity))','convert!(avg(d.capacity),TB)',''));
    assert.match(baseline,/TB/);
    const projected = '|> project({id:d.id,computed_0:d.capacity})';
    const member = 'exists($.id,ids.id)';
    for (const [steps, column] of [
      ['|> filter(exists(ids))','d.capacity'],
      ['|> filter(exists(ids) || is_some(d.capacity))','d.capacity'],
      [`${projected} |> filter(${member} && ${member})`,'$.computed_0'],
      [`|> filter(exists(ids)) ${projected}`,'$.computed_0'],
    ]) {
      assert.equal(await run(average(steps,`avg(convert!(${column},TB))`)),baseline,steps);
    }
    compiler.compile(samples);
    assert.throws(() => compiler.compile(samples.replace('v:avg(', 'v:sum(')), /sum requires Sum/);
    assert.throws(() => compiler.compile(samples.replace('v:avg(', 'bad:k.cpu_usage,v:avg(')),
      /does not determine|grouped|group|分组/i);
    assert.throws(() => compiler.compile(average('|> filter(exists(ids))','avg(convert!(d.capacity,TB))',
      devices.replace('id:r.id','label:r.name'))), /identity|身份/i);
    console.log(dialect, 'relation feature composition passed');
  } finally { await compiler.close(); }
}
