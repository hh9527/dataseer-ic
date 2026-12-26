import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {integrateModel, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const query = (steps, ref = 'result') => `data result=query! {
  from(ic::STORAGE_DEVICE as s) |> ${steps}
}; answer tree! {Answer [UseValue(ref=${ref})]};`;

for (const dialect of ['Sqlite', 'Uql']) {
  const {bridge, request} = await openModelSession(model, dialect);
  const compiler = integrateModel({model, dialect, checkOnly:true}, {dialect}, bridge);
  async function run(steps, ref) {
    const source = query(steps, ref);
    const artifact = compiler.compile(source);
    const host = createExecution({model, database, dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined}, artifact, source);
    try {
      return (await resolve(host.program, {}, {model:host.executor, contextContractId:artifact.contextContractId})).answer;
    } finally { await host.close(); }
  }
  try {
    const expected = await run('project({c:convert!(s.capacity,TB)}) |> count_distinct($.c)');
    assert.equal(await run('count_distinct(convert!(s.capacity,TB))'), expected);
    assert.equal(await run('project({c:s.capacity}) |> count_distinct(convert!($.c,TB))'), expected);
    assert.equal(await run('group_by(s) |> count()'),await run('count_distinct(s.id)'));
    assert.equal(await run('group_by({size:s.capacity}) |> count()'),
      await run('group_by({size:s.capacity}) |> project({n:count()}) |> count()'));
    const limited = 'project({id:s.id}) |> order_by(asc($.id)) |> top(1)';
    assert.equal(await run(`${limited} |> count_distinct($.id)`), await run(`${limited} |> count()`));
    assert.throws(() => compiler.compile(query(`${limited} |> into_one()`, 'result.id')), /0\.\.=1|至多一行/);
    const grouped = 'group_by({}) |> project({n:count()}) |> project({total:$.n})';
    assert.equal(await run(`${grouped} |> into_one()`, 'result.total'), await run('count()'));
    for (const steps of [limited, grouped]) {
      compiler.compile(query(`${steps} |> into_opt()`).replace('UseValue(ref=result)', ''));
    }

    // Both final projections have the same name, storage, nullability and row bound.
    // Only the alias retains the aggregate's origin.
    const project = (name, value) => ({id:`select_${name}`, kind:'project', body:{kind:'record', fields:[{name,value}]}});
    const regroup = (input, ...steps) => ({source:{kind:'regroup',inputs:[input]},steps});
    const scan = {source:{kind:'scan',root:'s',nodes:[{id:'s',dataset:'ic::STORAGE_DEVICE'}]},
      steps:[project('id',{kind:'member',node:'s',member:'id'})]};
    const counts = regroup(scan, {id:'group',kind:'group_by',body:{kind:'record',fields:[]}},
      project('n',{kind:'call',name:'count',args:[]}));
    const n = {kind:'output',name:'n'};
    const transform = (value, kind) => request('ontology/model', {method:'transform', input:{dialect, max_rows:bridge.contract.default_max_rows,
      intent:regroup(counts, project('count',value), {id:'result',kind,body:{}})}});
    assert.equal(transform(n,'into_scalar').result_kind,'into_scalar');
    const changed = {kind:'binary',op:'+',left:n,right:n};
    assert.equal(transform(changed,'into_one').result_kind,'into_one');
    assert.throws(() => transform(changed,'into_scalar'), /exact count column/);
    console.log(dialect, 'count and result features passed');
  } finally { await compiler.close(); }
}
