import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const model = process.argv[2];
const domains = [
  ['NETWORK_DEVICE','EntNetworkElementView','classification','LSW','NetworkSwitch','HUAWEI'],
  ['SERVER_DEVICE','PhysicalServerView','classification','ne.category.server','ServerGeneral','华为'],
  ['STORAGE_DEVICE','HuaweiStorageDevice','subClassName','FCSwitchDevice','StorageFcSwitch','2011'],
  ['PON_DEVICE','EntPonElement','classification','ne.category.olt','PonOlt','Huawei Technologies Co., Ltd.'],
];
const vendors = [
  ['alias', 'Huawei'], ['missing', null, null], ['empty','Unknown',''],
  ['unlisted','Other','fixture-new-vendor'], ['distinct','DongguanHuawei','DGHW'],
];
function seed(database) {
  const db = new DatabaseSync(database);
  try {
    for (const [domain,table,column,rawClass,,alias] of domains) {
      db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY, name TEXT, manufacturer TEXT, ${column} TEXT)`);
      const insert = db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?)`);
      for (const [name,,raw = alias] of vendors) insert.run(`${domain}-${name}`,name,raw,rawClass);
      // LSW is a switch only in the network domain, even with the same column name.
      if (domain === 'SERVER_DEVICE') insert.run('foreign','foreign','Huawei','LSW');
      if (domain === 'NETWORK_DEVICE') insert.run('null-ref','null-ref',null,rawClass);
    }
  } finally { db.close(); }
}
function scan(inputs) {
  return `from_union!(ic::AbstractDevice, [${inputs.map(([domain]) => `ic::${domain}`).join(', ')}] as d)`;
}
const expected = domains.flatMap(([domain,,,,kind]) => vendors.map(([name,tag]) => ({
  id:`${domain}-${name}`, name, maker:tag === null ? null : {tag}, kind:{tag:kind},
})));
expected.push({id:'foreign',name:'foreign',maker:{tag:'Huawei'},kind:null});
expected.push({id:'null-ref',name:'null-ref',maker:null,kind:{tag:'NetworkSwitch'}});
const project = '|> project({name:d.name, maker:d.manufacturer})';
const details = '|> project({id:d.device_id, name:d.name, maker:d.manufacturer, kind:d.resource_class})';
const pairs = rows => rows.map(({name,maker}) => ({name,maker}));
const sorted = rows => [...rows].sort((a,b) => (a.id ?? a.name).localeCompare(b.id ?? b.name));

// Only the model argument is needed. Never open the deployment database.
const dir = mkdtempSync(join(tmpdir(),'normalization-'));
const database = join(dir,'fixture.sqlite');
try {
  seed(database);
  for (const dialect of ['Sqlite','Uql']) {
    const compiler = await createIntegration({model,dialect,checkOnly:true});
    async function run(steps,inputs = domains,prefix = '') {
      const text = `${prefix} data result = query! { ${scan(inputs)} ${steps}
        |> order_by(asc($.name)) |> top(100) }; answer tree! { Answer [Table(data=result)] };`;
      const artifact = compiler.compile(text);
      const host = createExecution({model,database,dialect,
        uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,text);
      try {
        const result = await resolve(host.program,{}, {model:host.executor,contextContractId:artifact.contextContractId});
        return result.values.result;
      } finally { await host.close(); }
    }
    try {
      for (const inputs of [domains,[...domains].reverse()]) {
        assert.deepEqual(sorted(await run(details,inputs)),sorted(expected),`${dialect} branch mappings ${inputs[0][0]} first`);
      }
      // Removing identity leaves four identical copies of each shared pair.
      assert.deepEqual(sorted(await run(project)),sorted(pairs(expected)),`${dialect} bag`);
      for (const [predicate,keep] of [
        ['d.manufacturer == ic::Manufacturer::Huawei', row => row.maker?.tag === 'Huawei'],
        ['d.manufacturer == ic::Manufacturer::Other', row => row.maker?.tag === 'Other'],
        ['is_none(d.manufacturer)', row => row.maker === null],
        ['is_some(d.manufacturer)', row => row.maker !== null],
      ]) {
        const wanted = sorted(pairs(expected.filter(keep)));
        const early = `|> filter(${predicate}) ${project}`;
        const late = `${project} |> filter(${predicate.replace('d.manufacturer','$.maker')})`;
        for (const steps of [early,late]) {
          assert.deepEqual(sorted(await run(steps)),wanted,`${dialect} ${steps}`);
        }
      }
      // D3-001/006. A canonical reference matches all four spellings. NULL never matches NULL.
      for (const [name,match] of [['foreign','alias'],['null-ref',null]]) {
        const ref = `data ref = query! { ${scan(domains)} |> filter(d.name == "${name}")
          |> project({id:d.device_id, value:d.manufacturer}) };`;
        const steps = `|> filter(exists(d.manufacturer, ref.value))
          |> filter(!exists(d.device_id, ref.id)) ${project}`;
        assert.deepEqual(await run(steps,domains,ref),pairs(expected.filter(row => row.name === match)),
          `${dialect} reference ${name}`);
      }
    } finally { await compiler.close(); }
  }
} finally { rmSync(dir,{recursive:true,force:true}); }
console.log('Sqlite and Uql normalization passed');
