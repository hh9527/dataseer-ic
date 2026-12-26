import assert from 'node:assert/strict';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const [model] = process.argv.slice(2);
const rows = (steps) => `data rows=query! {
  from(ic::CURRENT_ALARM as a)
  |> group_by({level:deny_none(a.severity)})
  |> project({severity:$.level,n:count()})
  |> ${steps}
}; answer tree! {Answer []};`;
const pivot = (steps) => `
  data ctx = context! {now:Context::Now};
  data span = time_window(ctx.now,TimeZone("UTC"),{unit:TimeUnit::Hour,count:24,mode:WindowMode::Complete});
  data trend = query! {
    from(ic::NETWORK_DEVICE_KPI as k)
    |> filter(in_range(k.ts,span)) |> filter(is_some(k.cpu_usage))
    |> group_by({bucket:time_bucket(k.ts,BucketUnit::Hour),key:k.res_id})
    |> project({hour:$.bucket,device:$.key,cpu:avg(k.cpu_usage)})
    |> ${steps}
    |> pivot({index:$.hour,columns:$.device,values:$.cpu,max_columns:3,
              rank_columns:[desc(window_measure($.cpu)),asc($.device)]})
    |> fit_to_view()
  }; answer tree! {Answer [LineChart(data=trend)]};`;

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  try {
    const byId = (predicate, terminal) => `data x=query! {
      from(ic::NETWORK_DEVICE as d) |> filter(${predicate})
      |> project({device:d.id}) |> ${terminal}()
    }; answer tree! {Answer []};`;
    compiler.compile(byId('d.id == ic::NetworkDeviceById("x")','into_opt'));
    assert.throws(() => compiler.compile(byId('d.id == ic::NetworkDeviceById("x")','into_one')), /0\.\.=1|至多一行/);
    assert.throws(() => compiler.compile(byId('d.id == ic::NetworkDeviceById("x") || d.id == ic::NetworkDeviceById("y")','into_opt')), /optional-row-bound|至多返回一行/);
    compiler.compile(pivot('distinct()'));
    assert.throws(() => compiler.compile(pivot('distinct() |> order_by(asc($.hour)) |> top(1)')),
      /window ranking requires the original observations/);
    const order = 'order_by(asc($.severity))';
    compiler.compile(rows(`${order} |> top(100) |> include_empty()`));
    assert.throws(() => compiler.compile(rows(`${order} |> top(1) |> include_empty()`)), /include_empty/);
    const second = `include_empty() |> distinct() |> ${order} |> nth(2)`;
    compiler.compile(rows(`${second} |> into_one()`));
    const perKey = 'top_per({s:$.severity},desc($.n),1)';
    compiler.compile(rows(`${perKey} |> include_empty()`));
    compiler.compile(rows(`include_empty() |> ${perKey} |> ${order} |> nth(2) |> into_one()`));
    const optional = `distinct() |> ${order} |> nth(2)`;
    compiler.compile(rows(`${optional} |> into_opt()`));
    assert.throws(() => compiler.compile(rows(`${optional} |> into_one()`)), /0\.\.=1|至多一行/);
    console.log(dialect, 'population and cardinality proofs passed');
  } finally { await compiler.close(); }
}
