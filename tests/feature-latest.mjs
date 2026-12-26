import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const scan = 'from(ic::NETWORK_DEVICE_KPI as k)';
const aliases = `|> project({device:k.res_id,reading:k.cpu_usage,mem:k.memory_usage})
  |> project({key:$.device,x:$.reading,y:$.mem})`;
const query = (before, key, cpu, mem) => `data result=query! {
  ${scan} ${before} |> group_by({device:${key}})
  |> project({id:$.device,cpu:latest(${cpu}),mem:latest(${mem}),mean:avg(${cpu})})
  |> order_by(asc($.id)) |> top(5)
}; answer tree! {Answer [Table(data=result)]};`;
const direct = (where) => query(where,'k.res_id','k.cpu_usage','k.memory_usage');
const projected = (where,after='') => query(`${where} ${aliases} ${after}`,'$.key','$.x','$.y');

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
    for (const where of ['', '|> filter(is_some(k.cpu_usage))']) {
      assert.equal(await run(projected(where)), await run(direct(where)));
    }
    const mixed = projected('').replace('x:$.reading','extra:convert!($.reading,Ratio),x:$.reading');
    assert.equal(await run(mixed),await run(direct('')));
    assert.equal(await run(projected('').replace('reading:k.cpu_usage',
      'extra:convert!(k.cpu_usage,Ratio),reading:k.cpu_usage')),await run(direct('')));
    assert.throws(() => compiler.compile(mixed.replace('convert!($.reading,Ratio)','convert!($.device,Ratio)')),
      /convert|quantity|单位|换算|量纲/);
    assert.throws(() => compiler.compile(mixed.replace('|> group_by','|> filter(is_some($.extra)) |> group_by')),
      /ordered observation|原始观测/);
    for (const [column,expr] of [['x:$.reading','$.reading'],['reading:k.cpu_usage','k.cpu_usage']]) {
      const required = projected('').replace(column,`${column.split(':')[0]}:deny_none(${expr})`);
      assert.equal(await run(required),await run(direct('|> filter(is_some(k.cpu_usage))')));
    }
    const grouped = `data result=query! {from(ic::PON_PORT_KPI as k)
      |> connect(deny_none(k->olt) as d) |> group_by(k)
      |> project({owner:d.name,port:k.port_name,n:count(),v:latest(k.transmit_optical_power)})
      |> order_by(asc($.owner),asc($.port)) |> top(5)
    }; answer tree! {Answer [Table(data=result)]};`;
    assert.equal(await run(grouped),await run(grouped.replace('group_by(k)','group_by({port:k,owner:d})')));
    assert.throws(() => compiler.compile(grouped.replace('port:k.port_name','port:k.ts')),/分组键无法唯一确定/);
    const global = before => `data result=query! {${scan} ${before}
      |> group_by({}) |> project({cpu:latest(${before ? '$.x' : 'k.cpu_usage'})}) |> into_one()
    }; answer tree! {Answer [UseValue(ref=result.cpu)]};`;
    assert.equal(await run(global(aliases)), await run(global('')));
    assert.equal(await run(projected('', '|> filter(is_some($.x))')),
      await run(direct('|> filter(is_some(k.cpu_usage))')));
    assert.throws(() => compiler.compile(projected('', '|> distinct()')), /ordered observation|原始观测/);
    assert.throws(() => compiler.compile(projected('').replace('latest($.x)', 'latest($.key)')),
      /model observation|采样顺序/);
    assert.throws(() => compiler.compile(projected('').replace('x:$.reading','x:convert!($.reading,Ratio)')),
      /ordered observation|原始观测/);
    console.log(dialect, 'latest observation projection passed');
  } finally { await compiler.close(); }
}
