import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model, 'Pass the model WASM path');
const directory = path ? undefined : mkdtempSync(join(tmpdir(), 'lookup-identity-'));
const database = path ?? join(directory, 'fixture.sqlite');
let integration;
const order = 'order_by(desc(r.alarms), asc(r.id))';
const population = `
    let a = from(ic::CurrentAlarm::SOURCE);
    let grouped = a |> group_by({dev:deny_none({kind:a.reported_resource_kind, id:a.main_device_id})});
    let r = grouped |> project({kind:grouped.kind, id:grouped.id, alarms:count()});
`;
function run(last, count=false) {
    const source = `data rows = query_remote! { ${population} ${last} };
${count?"data total=rows.total_count;":""} answer tree! { Answer [${count?"UseValue(ref=total),":""}Table(data=rows)] };`;
    const program = check(source, integration.checker, {...integration.options});
    return resolve(program, {}, {
        contextContractId:integration.options.contextContractId,
        model:integration.executor
    }).values[count?"total":"rows"];
}
try {
    if (directory) {
        const db = new DatabaseSync(database);
        try {
            for (const table of ['EntNetworkElementView', 'PhysicalServerView', 'HuaweiStorageDevice',
                'EntPonElement', 'EntCollaborationElement']) {
                db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY, sn TEXT, name TEXT, tenantId TEXT, deviceType TEXT)`);
            }
            db.exec(`
                INSERT INTO EntNetworkElementView VALUES ('n1','s1','Network 1','t',NULL),('n2','s2','Network 2','t',NULL);
                INSERT INTO PhysicalServerView VALUES ('sv','s3','Server','t',NULL);
                INSERT INTO HuaweiStorageDevice VALUES ('disk',NULL,'Disk','t',NULL),('fc',NULL,'Switch','t','fcswitch');
                INSERT INTO EntPonElement VALUES ('pon',NULL,NULL,'t',NULL);
                CREATE TABLE T_CURRENT_ALARM(CSN INTEGER PRIMARY KEY, MEDN TEXT, TENANTID TEXT, MECATEGORY TEXT);
                INSERT INTO T_CURRENT_ALARM VALUES
                    (1,'n1','t','NetworkElement'),(2,'s1','t','NetworkElement'),(3,'n2','t','NetworkElement'),
                    (4,'sv','t','PhysicalServer'),(5,'disk','t','HuaweiStorageDevice'),
                    (6,'fc','t','FCSwitchDevice'),(7,'pon','t','EntPonElement'),(8,'n1','t','system');
            `);
        } finally {
            db.close();
        }
    }
    integration = await createIntegration({model, database});
    const byDimension = key => run(`let source=from(ic::CurrentAlarm::SOURCE);
        let grouped_rows=source |> group_by({item:deny_none(source.${key})});
        let counts=grouped_rows |> project({item:grouped_rows.item,n:count()});
        counts |> order_by(desc(counts.n)) |> top(10)`);
    assert.ok(byDimension('reported_resource_kind').length > 0);
    assert.ok(byDimension('main_device_id').length > 0);
    const tally = condition => run(`let source=from(ic::CurrentAlarm::SOURCE); let filtered=source |> filter(${condition}); let all=filtered |> group_by({}); all |> project({n:count()})`)[0].n;
    assert.equal(tally("is_some(source.main_device_id)") + tally("is_none(source.main_device_id)"), run("let source=from(ic::CurrentAlarm::SOURCE); let all=source |> group_by({}); all |> project({n:count()})")[0].n);
    const rankedLookup = `
        let limited = r |> ${order} |> top(5);
        let named = limited |> lookup_identity(limited.id, limited.kind, "device_name");
    `;
    const named = run(rankedLookup + 'named');
    assert.equal(named.length, 5);
    const page=rankedLookup.replace('top(5)','truncate(5)')+'named';
    assert.deepEqual(run(page),named);
    const total=run('r |> '+order+' |> truncate(5)',true);
    assert.ok(total>5);
    assert.equal(run(page,true),total);
    assert.ok(named.some(row => row.device_name != null));
    if (directory) {
        assert.equal(named.find(row => row.id === 'pon')?.device_name, null);
        assert.equal(named.find(row => row.id === 'fc')?.device_name, 'Switch');
    }
    const globalRanking = run(`
        let devices = a |> group_by({device:deny_none(a.main_device_id)});
        let counts = devices |> project({id:devices.device, alarms:count()});
        counts |> order_by(desc(counts.alarms), asc(counts.id)) |> top(5)
    `);
    assert.deepEqual(named.map(({id, alarms}) => ({id, alarms})), globalRanking);
    const renamed = run(`
        let projected = r |> project({domain:r.kind, identity:r.id, label:r.alarms});
        let named = projected |> lookup_identity(projected.identity, projected.domain, "device_name");
        named |> order_by(desc(named.label), asc(named.identity)) |> top(5)
    `);
    assert.deepEqual(renamed, named.map(({kind, id, alarms, device_name}) =>
        ({domain:kind, identity:id, label:alarms, device_name})));
    const filtered = run(rankedLookup + `named |> filter(is_some(named.device_name)) |>
        order_by(desc(named.alarms), asc(named.id)) |> top(2)`);
    assert.deepEqual(filtered, named.filter(row => row.device_name != null).slice(0, 2));
    const lookupThenLimit = run(`
        let named = r |> lookup_identity(r.id, r.kind, "device_name");
        named |> order_by(desc(named.alarms), asc(named.id)) |> top(5)
    `);
    assert.deepEqual(lookupThenLimit, named);
    const regrouped = run(`
        let next = r |> group_by({kind:r.kind, id:r.id});
        let ranked = next |> project({kind:next.kind, id:next.id, alarms:sum(r.alarms)});
        let named = ranked |> lookup_identity(ranked.id, ranked.kind, "device_name");
        named |> order_by(desc(named.alarms), asc(named.id)) |> top(5)
    `);
    assert.deepEqual(regrouped, named);
} finally {
    await integration?.close();
    if (directory) rmSync(directory, {recursive:true, force:true});
}
