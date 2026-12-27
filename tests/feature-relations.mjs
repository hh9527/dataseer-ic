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
    const count = (prefix, steps) => `${prefix} data n=query! {${steps} |> count()};
      answer tree! {Answer [UseValue(ref=n)]};`;
    const storage = 'from(ic::STORAGE_DEVICE as d)';
    const converted = `data p=query! {from(ic::STORAGE_DEVICE as r) |> project({v:convert!(r.capacity,TB)})};`;
    const byValue = await run(count(converted,`${storage} |> project({v:convert!(d.capacity,TB)}) |> filter(exists($.v,p.v))`));
    assert.equal(await run(count(converted,`${storage} |> filter(exists(convert!(d.capacity,TB),p.v))`)),byValue);
    assert.equal(await run(count(converted,`${storage} |> project({raw:d.capacity}) |> filter(exists(convert!($.raw,TB),p.v))`)),byValue);
    const peer = `data p=query! {from(ic::NETWORK_DEVICE as r) |> project({id:r.id,label:r.name})};`;
    const joined = `from(ic::NETWORK_DEVICE as d) |> project({key:d.id}) |> connect(allow_none(p) as r)`;
    const direct = await run(count(peer,`${joined} |> filter(is_some(r.label)) |> project({key:$.key})`));
    assert.equal(await run(count(peer,`${joined} |> project({key:$.key,label:r.label}) |> filter(is_some($.label))`)),direct);
    const nav = 'from(ic::NETWORK_DEVICE as d) |> project({key:d.id}) |> connect(allow_none($->site) as s)';
    assert.equal(await run(count('',`${nav} |> filter(is_some(s.site_name)) |> project({key:$.key})`)),
      await run(count('',`${nav} |> project({key:$.key,label:s.site_name}) |> filter(is_some($.label))`)));
    const stamp = `data ctx=context! {now:Context::Now}; data span=rolling_range(ctx.now,days(2));`;
    const clock = 'from(ic::NETWORK_DEVICE_KPI as k)';
    const renamed = `${clock} |> project({t:k.ts}) |> project({clock:$.t})`;
    for (const q of [`${clock} |> filter(in_range(k.ts,span))`,`${renamed} |> filter(in_range($.clock,span))`]) {
      compiler.compile(count(stamp,q));
    }
    assert.throws(() => compiler.compile(count(stamp,`${renamed.replace('k.ts','k.cpu_usage')} |> filter(in_range($.clock,span))`)),/Instant/);
    const scan = 'from(ic::NETWORK_DEVICE as d)';
    const hit = 'exists(d.id,p.id)';
    const and = `${scan} |> filter(${hit} && d.name == "Core-SW-01")`;
    assert.equal(await run(count(peer,`${and} |> project({id:d.id})`)),
      await run(count(peer,`${scan} |> project({matched:case_when(${hit},d.name == "Core-SW-01",False)}) |> filter($.matched)`)));
    assert.throws(() => compiler.compile(samples.replace('v:avg(', 'v:sum(')), /sum requires Sum/);
    assert.throws(() => compiler.compile(samples.replace('v:avg(', 'bad:k.cpu_usage,v:avg(')),
      /does not determine|grouped|group|分组/i);
    assert.throws(() => compiler.compile(average('|> filter(exists(ids))','avg(convert!(d.capacity,TB))',
      devices.replace('id:r.id','label:r.name'))), /identity|身份/i);
    console.log(dialect, 'relation feature composition passed');
  } finally { await compiler.close(); }
}
