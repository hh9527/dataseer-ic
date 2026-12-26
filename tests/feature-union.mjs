import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const source = (branch, steps) => `data result=query! {
  union_all!(ic::AbstractDevice,[${branch},from(ic::SERVER_DEVICE)] as d)
  |> ${steps}
}; answer tree! {Answer [UseValue(ref=result)]};`;
const network = 'from(ic::NETWORK_DEVICE as n)';
const ranked = `${network} |> top_per(n,asc(n.id),1)`;
const peer = 'from(ic::NETWORK_SLOT as s) |> top_per({slot:s.id},asc(s.id),1) |> connect(deny_none(s->device) as n)';
const early = 'filter(d.name != "") |> project({v:case_when($.name == "X",1,0),id:d.device_id}) |> count_distinct($.id)';
const staged = 'project({label:d.name,id:d.device_id}) |> filter($.label != "") |> project({v:case_when($.label == "X",1,0),id:$.id}) |> count_distinct($.id)';
for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(branch, steps) {
    const text = source(branch,steps);
    const artifact = compiler.compile(text);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,text);
    try {
      return (await resolve(host.program,{}, {model:host.executor,contextContractId:artifact.contextContractId})).answer;
    } finally { await host.close(); }
  }
  try {
    for (const branch of [network, ranked, peer]) {
      assert.equal(await run(branch,early),await run(branch,staged));
    }
    assert.equal(await run(network,'count()'),await run(network,'project({id:$.device_id}) |> count()'));
    assert.equal(await run(network,'project({v:case_when($.name == "X",1,0)}) |> count_distinct($.v)'),
      await run(network,'project({n:d.name}) |> project({v:case_when($.n == "X",1,0)}) |> count_distinct($.v)'));
    assert.throws(() => compiler.compile(source(peer.replace('deny_none','allow_none'),early)), /Union alignment requires a matched endpoint/);
    assert.throws(() => compiler.compile(source(network,'project({label:d.name}) |> count_distinct($.name)')), /unknown projected column|投影结果中没有该列/);
    console.log(dialect, 'aligned union feature composition passed');
  } finally { await compiler.close(); }
}
