import {readFileSync} from 'node:fs';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model,database] = process.argv.slice(2);
const context = {epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'};
const failures = [];
for (const files of [['ok-time-rows.dari','ok-optional-cpu-row.dari'],['bug-optional-time-row.dari']]) {
  for (const dialect of ['Sqlite','Uql']) {
    const compiler = await createIntegration({model,dialect,checkOnly:true});
    try {
      for (const file of files) {
        const source = readFileSync(new URL(`./dari-cases/D1-025/${file}`,import.meta.url),'utf8');
        try {
          const artifact = compiler.compile(source);
          const host = createExecution({model,database,dialect,
            uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
          try {
            await resolve(host.program,{}, {model:host.executor,context,contextContractId:artifact.contextContractId});
          } finally { await host.close(); }
          console.log(dialect,file,'通过');
        } catch (error) {
          failures.push(new Error(`${dialect} ${file}`,{cause:error}));
        }
      }
    } finally { await compiler.close(); }
  }
}
if (failures.length) throw new AggregateError(failures,`${failures.length} 项可选行回归失败`);
