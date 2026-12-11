import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const [model] = process.argv.slice(2);
assert.ok(model, 'Usage: node tests/remote-composition-sqlite.mjs MODEL_WASM');
const directory = mkdtempSync(join(tmpdir(), 'remote-composition-'));
const path = join(directory, 'fixture.sqlite');
const db = new DatabaseSync(path);
try {
    db.exec(`
        CREATE TABLE EntNetworkElementView(id TEXT, sn TEXT, name TEXT, tenantId TEXT, classification TEXT);
        INSERT INTO EntNetworkElementView VALUES
          ('sw-a', 'sn-a', '同名交换机', 'tenant', 'LSW'),
          ('sw-b', 'sn-b', '同名交换机', 'tenant', 'LSW');
        CREATE TABLE T_CURRENT_ALARM(CSN INTEGER, MEDN TEXT, MECATEGORY TEXT, TENANTID TEXT, CLEARED INTEGER);
        INSERT INTO T_CURRENT_ALARM VALUES
          (1, 'sw-a', 'NetworkElement', 'tenant', 0),
          (2, 'sn-a', 'NetworkElement', 'tenant', 0),
          (3, 'sw-b', 'NetworkElement', 'tenant', 1),
          (4, 'server-1', 'PhysicalServer', 'tenant', 0),
          (5, 'missing', 'PhysicalServer', 'tenant', 0);
        CREATE TABLE PhysicalServerView(id TEXT, oriResId TEXT, name TEXT, tenantId TEXT, sn TEXT);
        CREATE TABLE ServerDeviceKPI(resId TEXT, tenantId TEXT, ts TEXT, memUsage REAL);
        CREATE TABLE PhysicalServerFan(id TEXT, parentResId TEXT, name TEXT);
        WITH RECURSIVE devices(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM devices WHERE n < 502)
        INSERT INTO PhysicalServerView SELECT 'server-'||n, 'raw-'||n, 'server-'||n, 'tenant', NULL FROM devices;
        INSERT INTO ServerDeviceKPI SELECT id, tenantId, '2026-12-11T00:00:00.000Z', 99
            FROM PhysicalServerView WHERE id != 'server-501';
        INSERT INTO ServerDeviceKPI VALUES
          ('server-501', 'tenant', '2026-12-11T00:00:00.000Z', 81),
          ('server-502', 'tenant', '2026-12-11T01:00:00.000Z', NULL);
        INSERT INTO PhysicalServerFan VALUES ('fan-valid', 'raw-501', '入选风扇'), ('fan-null', 'raw-502', '缺值风扇');
    `);
    const integration = await createIntegration({ model, database: path });
    try {
        const switches = `
data switches = query_remote! {
    let alarms = from(ic::CURRENT_ALARM).as!(alarm) |> connect(deny_none(ic::ALARM_MAIN_NETWORK_DEVICE)).as!(device);
    let active = alarms |> filter((alarm.alarm_cleared == ic::AlarmCleared::Uncleared) |> unwrap_or(False));
    let grouped = active |> group_by({identity:device.device_id});
    let counts = grouped |> project({count_id:grouped.identity, alarm_count:count()});
    let d = from(ic::NETWORK_DEVICE);
    let devices = d |> project({device_id:d.device_id, device_name:d.device_name});
    let joined = devices |> left_join(counts, devices.device_id == counts.count_id);
    let rows = joined |> project({id:joined.device_id, name:joined.device_name, n:joined.alarm_count |> unwrap_or(0)});
    rows |> order_by(asc(rows.id)) |> top(110)
};`;
        const fans = `
data fans = query_remote! {
    let samples = from(ic::SERVER_KPI).as!(k) |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(server);
    let readings = samples |> project({reading_id:server.id, ts:k.server_kpi_ts_raw, mem:k.server_memory_sample});
    let latest = readings |> top_per({device:readings.reading_id}, desc(readings.ts), 1);
    let hot = latest |> filter((latest.mem > ic::MemoryUtilization(80.0)) |> unwrap_or(False));
    let fans = from(ic::SERVER_FAN).as!(fan) |> connect(deny_none(ic::FAN_PARENT_SERVER)).as!(owner);
    let listings = fans |> project({owner_id:owner.id, fan_name:fan.server_fan_name});
    let selected = listings |> semi_join(hot, listings.owner_id == hot.reading_id);
    selected |> order_by(asc(selected.fan_name)) |> top(110)
};`;
        const alarmNames = `
data alarm_names = query_remote! {
    let a = from(ic::CURRENT_ALARM);
    let sw = from(ic::NETWORK_DEVICE);
    let sv = from(ic::SERVER_DEVICE);
    let linked = a
        |> connect(allow_none(ic::ALARM_MAIN_NETWORK_DEVICE), a, sw)
        |> connect(allow_none(ic::ALARM_MAIN_SERVER_DEVICE), a, sv);
    let rows = linked |> project({
        csn:a.alarm_csn,
        name:sw.device_name |> or(sv.name),
        label:sw.device_name |> or(sv.name) |> unwrap_or("未登记")
    });
    rows |> order_by(asc(rows.csn)) |> truncate(5)
};`;
        const options = { ...integration.options };
        const program = check(switches + fans + alarmNames +
            'answer tree! { Answer [Table(data=switches), Table(data=fans), Table(data=alarm_names)] };',
            integration.checker, options);
        const result = resolve(program, {}, {
            contextContractId: options.contextContractId, model: integration.executor
        });
        assert.deepEqual(result.values.switches.map(row => [row.id, row.name, row.n]),
            [['sw-a', '同名交换机', 2], ['sw-b', '同名交换机', 0]]);
        assert.deepEqual(result.values.fans.map(row => row.fan_name), ['入选风扇']);
        assert.deepEqual(result.values.alarm_names.map(row => [row.name, row.label]), [
            ['同名交换机', '同名交换机'],
            ['同名交换机', '同名交换机'],
            ['同名交换机', '同名交换机'],
            ['server-1', 'server-1'],
            [null, '未登记'],
        ]);
        assert.equal(program.bindings.get('alarm_names').result.element.fields.name.kind, 'option');
        assert.equal(program.bindings.get('alarm_names').result.element.fields.label.kind, 'scalar');
        const unbounded = `
data rows = query_remote! {
    let k = from(ic::SERVER_KPI).as!(sample) |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(device);
    let readings = k |> project({id:device.id, ts:sample.server_kpi_ts_raw});
    readings |> top_per({device:readings.id}, desc(readings.ts), 1)
};
answer tree! { Answer [] };`;
        assert.throws(() => check(unbounded, integration.checker, options), /proven result bound/);
        console.log('Remote projection, zero fill, partition ranking, and final row bounds passed');
    } finally {
        await integration.close();
    }
} finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
}
