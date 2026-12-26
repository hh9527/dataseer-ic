import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const query = (steps) => `data rows=query! {
  from(ic::CURRENT_ALARM as a) |> ${steps}
  |> include_empty() |> order_by(asc($.severity))
}; answer tree! {Answer [Table(data=rows)]};`;
const group = 'group_by({level:deny_none(a.severity)})';
const project = (key, count = 'count()') => `project({severity:${key},n:${count}})`;
for (const dialect of ['Sqlite', 'Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(steps) {
    const source = query(steps);
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      return (await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId})).answer;
    } finally { await host.close(); }
  }
  try {
    const expected = await run(`${group} |> ${project('$.level')}`);
    const repeated = 'group_by({level:deny_none(a.severity),duplicate:deny_none(a.severity)})';
    const split = 'group_by({level:deny_none(a.severity),status:a.cleared})';
    assert.throws(() => compiler.compile(query(`${split} |> ${project('$.level')}`)), /include_empty/);
    assert.equal(await run(`${group} |> ${project('a.severity')}`), expected);
    assert.equal(await run(`${group} |> project({k:$.level,total:count()})
      |> order_by(desc($.total)) |> project({severity:$.k,n:$.total})`), expected);
    for (const value of ['max(a.occur_utc)', 'count() + 1']) {
      assert.throws(() => compiler.compile(query(`${group} |> ${project('$.level',value)}`)), /include_empty/);
    }
    for (const count of ['count_if(a.cleared == ic::AlarmCleared::Uncleared)', 'count_distinct(a.severity)']) {
      const direct = await run(`${group} |> ${project('$.level',count)}`);
      assert.equal(await run(`${group} |> project({k:$.level,total:${count}})
        |> project({severity:$.k,n:$.total})`), direct);
    }
    for (const key of ['$.level','$.duplicate']) {
      assert.equal(await run(`${repeated} |> ${project(key)}`), expected);
    }
    console.log(dialect, 'group evidence passed');
  } finally { await compiler.close(); }
}
