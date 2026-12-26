import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const query = (projection, steps = '') => `
  data ctx = context! {now:Context::Now};
  data span = time_window(ctx.now,TimeZone("UTC"),{unit:TimeUnit::Hour,count:24,mode:WindowMode::Complete});
  data trend = query! {
    from(ic::NETWORK_DEVICE_KPI as k)
    |> filter(in_range(k.ts,span))
    |> filter(is_some(k.cpu_usage))
    |> group_by({bucket:time_bucket(k.ts,BucketUnit::Hour), key:k.res_id})
    |> project({${projection}})
    ${steps}
    |> pivot({index:$.hour,columns:$.device,values:$.cpu,max_columns:3,
              rank_columns:[desc(window_measure($.cpu)),asc($.device)]})
    |> fit_to_view()
  };
  answer tree! {Answer [LineChart(data=trend)]};`;
const direct = 'hour:$.bucket,device:$.key,cpu:avg(k.cpu_usage)';
const renamed = query('t:$.bucket,id:$.key,v:avg(k.cpu_usage)', `
  |> project({reading:$.v,series:$.id,stamp:$.t})
  |> project({hour:$.stamp,device:$.series,cpu:$.reading})
  |> order_by(asc($.hour),asc($.device))`);

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      const result = await resolve(host.program, {}, {model:host.executor,context:{epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'},contextContractId:artifact.contextContractId});
      return result.answer;
    } finally { await host.close(); }
  }
  try {
    const baseline = await run(query(direct));
    assert.ok(baseline.length > 0);
    assert.equal(await run(renamed),baseline);
    assert.throws(() => compiler.compile(query(direct,'|> order_by(asc($.hour)) |> top(4)')),
      /window ranking requires the original observations/);
    assert.throws(() => compiler.compile(query('hour:$.bucket,device:$.key,cpu:$.bucket')),
      /window ranking requires a replayable aggregate value/);
    console.log(dialect, 'pivot replay and alias propagation passed');
  } finally { await compiler.close(); }
}
