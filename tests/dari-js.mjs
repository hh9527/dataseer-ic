import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration,createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openSqlite} from '../vendors/dari/packages/dari-model/src/sqlite-executor.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model,database] = process.argv.slice(2);
const context = {epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'};
const sample = {v:'2026-12-25T05:06:07.000Z',cpu:42};
const fixture = name => readFileSync(new URL(`./dari-cases/D1-025/${name}.dari`,import.meta.url),'utf8');
const unused = fixture('bug-optional-time-row');
const active = fixture('ok-consumed-time-row');
const nullable = fixture('ok-nullable-time-row');

async function check(dialect) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  const programs = new Map();
  try {
    // All declarations must be checked before pruning unreachable demands.
    assert.throws(()=>compiler.compile(unused.replace('top(1)','top(2)')),/cardinality|at most one/);
    for (const source of [unused,active,nullable]) {
      const artifact = structuredClone(compiler.compile(source));
      assert.equal(artifact.format,'dari-js');
      assert.equal(artifact.manifest.dialect,dialect);
      assert.equal(artifact.manifest.root,'answer');
      assert.ok(artifact.manifest.nodes.answer);
      assert.ok(artifact.executable.trim().length > 0);
      const plans = Object.keys(artifact.manifest.plans).length;
      assert.equal(plans,source === unused ? 0 : 1);
      assert.ok([...artifact.bindings.values()].every(binding=>!Object.hasOwn(binding,'ast')));
      programs.set(source,artifact);
      console.log(dialect,source.split('\n')[0],{jsBytes:Buffer.byteLength(artifact.executable),plans});
    }
  } finally { await compiler.close(); }

  const reader = dialect === 'Sqlite' ? openSqlite(database) : openUqlReferenceExecutor(database);
  async function run(source,{show=true,rows,expected=1,reject}={}) {
    let statements = 0;
    const driver = {async read(page,total) {
      statements += total ? 2 : 1;
      return rows === undefined ? reader.read(page,total) : {rows:[]};
    },async close(){}};
    const artifact = programs.get(source);
    const host = createExecution({model,dialect,[dialect.toLowerCase()]:driver},artifact,source);
    try {
      const {execution} = host.program;
      const invoked = new Set();
      const program = {...host.program,execution:{...execution,invoke(id,ix) {
        invoked.add(id);
        return execution.invoke(id,ix);
      }}};
      const executor = {...host.executor,async execute(...args) {
        const page = await host.executor.execute(...args);
        // Inject after any boundary-tie probe has been consumed by the driver.
        return rows === undefined ? page : {...page,rows:structuredClone(rows)};
      }};
      const input = source === active ? {params:{show}} : {};
      const render = () => resolve(program,input,{model:executor,context,contextContractId:artifact.contextContractId});
      const result = reject ? await assert.rejects(render,reject) : await render();
      assert.equal(statements,expected,`${dialect} SQL count`);
      if (!reject) {
        assert.ok(invoked.has('answer'),'render must invoke the generated answer function');
        return result.answer;
      }
    } finally { await host.close(); }
  }
  try {
    assert.equal(await run(unused,{expected:0}),'');
    assert.match(await run(active,{show:false,expected:0}),/已隐藏/);
    assert.match(await run(active),/有采样[\s\S]*\d\d:\d\d:\d\d/);
    assert.match(await run(active,{rows:[]}),/无采样[\s\S]*无时间/);
    assert.match(await run(active,{rows:[sample]}),/有采样[\s\S]*42(?:\.0+)?%[\s\S]*05:06:07/);
    const outer = await run(active,{rows:[{...sample,cpu:null}]});
    assert.match(outer,/有采样[\s\S]*CPU 为空/);
    assert.equal(outer.match(/05:06:07/g)?.length,2,'inner None must read the outer row');
    assert.match(await run(nullable,{rows:[]}),/无记录[\s\S]*无时间/);
    assert.match(await run(nullable,{rows:[{v:null}]}),/有记录[\s\S]*无时间/);
    assert.match(await run(nullable,{rows:[{v:Date.parse(sample.v)}]}),/有记录[\s\S]*05:06:07/);
    await run(nullable,{rows:[{}],reject:/Schema does not match|missing column/i});
    await run(active,{rows:[sample,sample],reject:/row bound|optional row contract/});
    assert.match(await run(active,{show:false,expected:0}),/已隐藏/);
  } finally { await reader.close(); }
  console.log(dialect,'Dari JS P1 passed');
}
const failures = [];
for (const dialect of ['Sqlite','Uql']) {
  try { await check(dialect); }
  catch (error) { failures.push(new Error(dialect,{cause:error})); }
}
if (failures.length) throw new AggregateError(failures,'Dari JS P1 failed');
