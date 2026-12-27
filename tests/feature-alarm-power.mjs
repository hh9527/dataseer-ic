import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const model = process.argv[2];
const context = {epochMillis:Date.parse('2026-12-25T12:00:00Z'),timeZone:'UTC'};

function seed(database) {
  const db = new DatabaseSync(database);
  try {
    // METYPE deliberately points at the wrong alarm for a SystemService search.
    db.exec(`CREATE TABLE T_CURRENT_ALARM(CSN INTEGER PRIMARY KEY, ALARMNAME TEXT,
        MECATEGORY TEXT, METYPE TEXT, CLEARED INTEGER);
      INSERT INTO T_CURRENT_ALARM VALUES
        (1,'service','SystemService','process',0),
        (2,'system','system','SystemService',0),
        (3,'cleared','SystemService','process',1),
        (4,'array','HuaweiStorageDevice','array',0),
        (5,'switch','FCSwitchDevice','switch',0),
        (6,'missing',NULL,'SystemService',0),
        (7,'unknown','fixture-category',NULL,0);
      CREATE TABLE ServerDeviceKPI(resId TEXT, tenantId TEXT, ts TEXT,
        systemPower REAL, averagePower REAL, peakPower REAL, PRIMARY KEY(resId,tenantId,ts));
      INSERT INTO ServerDeviceKPI VALUES
        ('a','t','2026-12-25T01:00:00.000Z',10,100,200),
        ('a','t','2026-12-25T02:00:00.000Z',20,80,200),
        ('b','t','2026-12-25T01:00:00.000Z',30,10,200),
        ('b','t','2026-12-25T02:00:00.000Z',50,20,200),
        ('b','t','2026-12-25T03:00:00.000Z',NULL,30,200),
        ('a','t','2026-12-24T11:59:59.000Z',900,900,900);`);
  } finally { db.close(); }
}

async function power(run) {
  const clock = 'data ctx = context! {now:Context::Now}; data window = rolling_range(ctx.now,hours(24));';
  const samples = 'from(ic::SERVER_KPI as k) |> filter(in_range(k.ts,window))';
  const means = await run(`${samples}
    |> group_by({device:k.res_id})
    |> project({device:$.device, sampled:avg(k.system_power), reported:avg(k.average_power)})
    |> order_by(desc($.sampled))`,clock);
  assert.deepEqual(means,[{device:'b',sampled:40,reported:20},{device:'a',sampled:15,reported:90}]);
  const above = await run(`${samples}
    |> filter(k.system_power > Watts(20))
    |> group_by({device:k.res_id}) |> project({device:$.device, n:count()})
    |> order_by(asc($.device))`,clock);
  assert.deepEqual(above,[{device:'b',n:2}]);
}

async function alarms(run) {
  const scan = state => `from(ic::CURRENT_ALARM as a) |> filter(a.cleared == ic::AlarmCleared::${state})`;
  const list = (condition,state = 'Uncleared') => run(`${scan(state)} |> filter(${condition})
    |> project({name:a.alarm_name, category:a.original_resource_category,
        type:a.original_resource_type, domain:a.reported_resource_domain})
    |> order_by(asc($.name))`);
  const service = {name:'service',category:'SystemService',type:'process',domain:{tag:'System'}};
  const exact = 'a.original_resource_category == "SystemService"';
  assert.deepEqual(await list(exact),[service]);
  assert.deepEqual(await list(exact,'Cleared'),[{...service,name:'cleared'}]);
  assert.deepEqual(await list('a.reported_resource_domain == ic::ResourceDomain::System'),[
    service,{name:'system',category:'system',type:'SystemService',domain:{tag:'System'}},
  ]);
  assert.deepEqual(await list('is_none(a.original_resource_category)'),[
    {name:'missing',category:null,type:'SystemService',domain:null},
  ]);
  assert.deepEqual(await list('a.reported_resource_domain == ic::ResourceDomain::Unknown'),[
    {name:'unknown',category:'fixture-category',type:null,domain:{tag:'Unknown'}},
  ]);
  const groups = field => run(`${scan('Uncleared')} |> filter(a.reported_resource_domain == ic::ResourceDomain::Storage)
    |> group_by({key:a.${field}}) |> project({key:$.key, n:count()}) |> order_by(asc($.key))`);
  assert.deepEqual(await groups('original_resource_category'),[
    {key:'FCSwitchDevice',n:1},{key:'HuaweiStorageDevice',n:1},
  ]);
  assert.deepEqual(await groups('reported_resource_domain'),[{key:{tag:'Storage'},n:2}]);
}

const dir = mkdtempSync(join(tmpdir(),'alarm-power-'));
const database = join(dir,'fixture.sqlite');
try {
  seed(database);
  for (const dialect of ['Sqlite','Uql']) {
    const compiler = await createIntegration({model,dialect,checkOnly:true});
    async function run(query,prefix = '') {
      const text = `${prefix} data result = query! { ${query} |> top(100) };
        answer tree! { Answer [Table(data=result)] };`;
      const artifact = compiler.compile(text);
      const host = createExecution({model,database,dialect,
        uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,text);
      try {
        const result = await resolve(host.program,{}, {model:host.executor,context,contextContractId:artifact.contextContractId});
        return result.values.result;
      } finally { await host.close(); }
    }
    try {
      await power(run);
      await alarms(run);
    } finally { await compiler.close(); }
  }
} finally { rmSync(dir,{recursive:true,force:true}); }
console.log('Sqlite and Uql alarm and power passed');
