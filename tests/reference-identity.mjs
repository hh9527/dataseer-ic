import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const model = process.argv[2];
assert.ok(model, 'Usage: node tests/reference-identity.mjs MODEL_WASM');
const directory = mkdtempSync(join(tmpdir(), 'reference-identity-'));
const database = join(directory, 'fixture.sqlite');
const tally = 'hits |> group_by({}) |> project({n:count()})';
const portSources = `let k = from(ic::NetworkInterfaceKpi::SOURCE);
    let p = from(ic::NetworkPort::SOURCE);`;
const traffic = `let k = from(ic::NetworkInterfaceKpi::SOURCE);
    let rates = k |> project({port:k.interface_kpi_res_id, ts:k.interface_kpi_ts_raw,
        rx:k.if_hc_in_octets_speed, tx:k.if_hc_out_octets_speed});
    let latest = rates |> top_per(rates, desc(rates.ts), 1);
    let valid = latest |> project({rx:deny_none(latest.rx), tx:deny_none(latest.tx)});
    let totals = valid |> project({rate:valid.rx + valid.tx});
    totals |> group_by({}) |> project({total:sum(totals.rate)})`;
const joinedTraffic = `let p = from(ic::NetworkPort::SOURCE);
    let joined = p |> connect(deny_none(ic::INTERFACE_KPI_OF_PORT)).as!(k);
    let samples = joined |> project({port:k.interface_kpi_res_id, ts:k.interface_kpi_ts_raw,
        rx:k.if_hc_in_octets_speed, tx:k.if_hc_out_octets_speed});
    let latest = samples |> top_per({key:samples.port},desc(samples.ts),1);
    let rates = latest |> project({rate:(latest.rx |> unwrap_or(ic::ReportedOctetsRate(0.0)))
        + (latest.tx |> unwrap_or(ic::ReportedOctetsRate(0.0)))});
    let renamed = rates |> project({traffic:rates.rate});
    renamed |> group_by({}) |> project({total:sum(renamed.traffic), n:count()})`;
const sortedGroups = `let k = from(ic::NetworkInterfaceKpi::SOURCE);
    let grouped = k |> group_by({port:k.interface_kpi_res_id});
    let rates = grouped |> project({port:grouped.port, peak:max(k.if_hc_in_octets_speed)});
    let sorted = rates |> order_by(desc(rates.peak),asc(rates.port));
    sorted |> project({id:sorted.port, rate:sorted.peak}) |> top(2)`;
const regroupPort = `${portSources}
    let joined = k |> connect(deny_none(ic::INTERFACE_KPI_OF_PORT), k, p);
    let g = joined |> group_by({port:p, sample:k.interface_kpi_ts_raw});
    let rates = g |> project({id:g.port, label:g.port.port_name, ts:g.sample, peak:max(k.if_hc_in_octets_speed)});
    let by_port = rates |> group_by({key:rates.id});
    let rows = by_port |> project({id:by_port.key, label:rates.label, peak:max(rates.peak)});
    rows |> order_by(desc(rows.peak)) |> top(2)`;
const direct = `${portSources}
    let hits = k |> connect(deny_none(p));
    ${tally}`;
const renamed = `${portSources}
    let readings = k |> project({sample_port:k.interface_kpi_res_id});
    let inventory = p |> project({inventory_port:p.port_id});
    let hits = readings |> connect(deny_none(inventory));
    ${tally}`;
const rankedPorts = `${portSources}
    let window = k |> filter(k.interface_kpi_ts_raw >= DateTimeUtc("2026-12-16T06:30:00.000Z") &&
        k.interface_kpi_ts_raw < DateTimeUtc("2026-12-16T14:30:00.000Z"));
    let grouped = window |> group_by({port:k.interface_kpi_res_id});
    let means = grouped |> project({key:grouped.port, rate:avg(k.if_hc_in_octets_speed)});
    let leaders = means |> order_by(desc(means.rate), asc(means.key)) |> top(2);
    let inventory = p |> project({inventory_id:p.port_id, label:p.port_name});
    let hits = leaders |> connect(deny_none(inventory));
    let rows = hits |> project({id:leaders.key, label:inventory.label, rate:leaders.rate});
    rows |> order_by(desc(rows.rate), asc(rows.id)) |> top(2)`;
const terminalWinner = `let t = from(ic::TerminalDevice::SOURCE);
    let grouped = t |> group_by({id:deny_none(t.access_target_id)});
    let counts = grouped |> project({device:grouped.id, n:count()});
    counts |> order_by(desc(counts.n), asc(counts.device)) |> top(1)`;
const networkSamples = `let k = from(ic::NetworkDeviceKpi::SOURCE);`;
const rankedCpu = `${networkSamples}
    let samples = k |> filter(k.device_kpi_res_id == selected);
    let rows = samples |> project({cpu:k.device_cpu_sample, time:k.device_kpi_ts_raw});
    rows |> order_by(desc(rows.cpu), asc(rows.time)) |> top(1)`;
const scalarInput = `data winner = query_remote! { ${terminalWinner} |> into_opt() };
    data selected = map_opt(winner,$.device) |> unwrap_or(ic::DeviceById("missing"));`;
const terminalMatch = `${networkSamples}
    let t = from(ic::TerminalDevice::SOURCE);
    let hits = t |> filter(exists(k));
    ${tally}`;
const portWindow = ['2026-12-16T06:30:00.000Z', '2026-12-16T14:30:00.000Z'];
const programSource = (body, prefix = '') => `${prefix}
    data rows = query_remote! { ${body} };
    answer tree! { Answer [Table(data=rows)] };`;

try {
    const db = new DatabaseSync(database);
    try {
        db.exec(`
            CREATE TABLE EnterpriseNetworkLTP(id TEXT PRIMARY KEY, name TEXT, projectId TEXT, refParentNE TEXT, tenantId TEXT);
            INSERT INTO EnterpriseNetworkLTP(id,name) VALUES ('port-a','A'),('port-b','B');
            CREATE TABLE NetworkDeviceInterfaceKPI(resId TEXT, tenantId TEXT, ts TEXT, ifHCInOctetsSpeed REAL, ifHCOutOctetsSpeed REAL DEFAULT 5, projectId TEXT, parentId TEXT);
            INSERT INTO NetworkDeviceInterfaceKPI(resId,tenantId,ts,ifHCInOctetsSpeed) VALUES
                ('port-a','t','2026-12-16T06:30:00.000Z',20),
                ('port-a','t','2026-12-16T07:30:00.000Z',40),
                ('port-b','t','2026-12-16T06:30:00.000Z',50),
                ('port-b','t','2026-12-16T14:30:00.000Z',900),
                ('orphan','t','2026-12-16T06:30:00.000Z',10);
            CREATE TABLE EntNetworkElementView(id TEXT PRIMARY KEY, name TEXT, projectId TEXT, refParentSubnet TEXT, tenantId TEXT);
            INSERT INTO EntNetworkElementView(id,name) VALUES ('net-a','主设备'),('net-b','次设备'),('both','冲突');
            CREATE TABLE EntPonElement(id TEXT PRIMARY KEY, name TEXT, projectId TEXT, refParentSubnet TEXT, tenantId TEXT);
            INSERT INTO EntPonElement(id,name) VALUES ('both','冲突');
            CREATE TABLE EntTerminalElement(resId TEXT PRIMARY KEY, accessDeviceId TEXT, projectId TEXT, tenantId TEXT, siteId TEXT);
            INSERT INTO EntTerminalElement(resId,accessDeviceId) VALUES ('1','net-a'),('2','net-a'),('3','net-b'),
                ('4','both'),('5','both'),('6','both'),('7',NULL);
            CREATE TABLE NetworkDeviceKPI(resId TEXT, tenantId TEXT, ts TEXT, cpuUsage REAL, projectId TEXT);
            INSERT INTO NetworkDeviceKPI(resId,tenantId,ts,cpuUsage) VALUES
                ('net-a','t','2026-12-16T07:30:00.000Z',10),
                ('net-a','t','2026-12-16T09:30:00.000Z',90),
                ('net-b','t','2026-12-16T08:30:00.000Z',95),
                ('both','t','2026-12-16T08:30:00.000Z',100);
        `);
    } finally {
        db.close();
    }
    const sqlite = await createIntegration({model, database});
    try {
        const run = (body, prefix) => resolve(check(programSource(body, prefix), sqlite.checker, sqlite.options), {}, {
            contextContractId: sqlite.options.contextContractId, model: sqlite.executor
        }).values.rows;
        assert.deepEqual(run(direct), [{n:4}]);
        assert.deepEqual(run(joinedTraffic), [{total:950,n:2}]);
        assert.deepEqual(run(traffic), [{total:965}]);
        assert.deepEqual(run(sortedGroups), [{id:'port-b',rate:900},{id:'port-a',rate:40}]);
        assert.deepEqual(run(regroupPort), [{id:'port-b',label:'B',peak:900},{id:'port-a',label:'A',peak:40}]);
        assert.throws(() => run(regroupPort.replace('label:rates.label','label:rates.peak')), /declared group key/);
        assert.deepEqual(run(renamed), [{n:4}]);
        assert.deepEqual(run(rankedPorts), [
            {id:'port-b',label:'B',rate:50}, {id:'port-a',label:'A',rate:30}
        ]);
        assert.throws(() => run(direct.replace('k |> connect(deny_none(p))', 'p |> connect(deny_none(k))')), /unique right key/);
        assert.deepEqual(run(direct.replace('k |> connect(deny_none(p))', 'p |> filter(exists(k))')), [{n:2}]);
        assert.throws(() => run(`let l = from(ic::PhysicalLink::SOURCE);
            let p = from(ic::NetworkPort::SOURCE);
            let endpoints = l |> project({a:l.a_port_dn,z:l.z_port_dn});
            let hits = endpoints |> filter(exists(p));
            ${tally}`), /多个可对齐的身份|ambiguous/i);
        assert.deepEqual(run(terminalWinner), [{device:'net-a',n:2}]);
        assert.deepEqual(run(rankedCpu, scalarInput), [{cpu:90,time:'2026-12-16T09:30:00.000Z'}]);
        assert.deepEqual(run(terminalMatch), [{n:3}]);
    } finally {
        await sqlite.close();
    }

    const uql = await createIntegration({model, dialect:'Uql', checkOnly:true});
    try {
        const prepare = (body, prefix, parameters = []) => {
            let plan;
            check(programSource(body, prefix), {...uql.checker, check_type(intent, input) {
                const result = uql.checker.check_type(intent, input);
                plan = result.plan;
                return result;
            }}, uql.options);
            return uql.prepare(plan, parameters);
        };
        assert.match(prepare(direct).sql, /NetworkDeviceInterfaceKPI[\s\S]*EnterpriseNetworkLTP/i);
        assert.match(prepare(joinedTraffic, '', [0,0]).sql, /SUM\(/i);
        assert.match(prepare(traffic).sql, /SUM\(/i);
        assert.match(prepare(regroupPort).sql, /GROUP BY[\s\S]*GROUP BY[^)]*label/i);
        assert.match(prepare(sortedGroups).sql, /ORDER BY[^)]*rate[^)]*DESC[^)]*id[^)]*ASC[^)]*LIMIT 2/i);
        assert.match(prepare(renamed).sql, /sample_port[\s\S]*inventory_port/);
        assert.match(prepare(rankedPorts, '', portWindow).sql, /AVG\([\s\S]*ORDER BY[\s\S]*LIMIT 2/i);
        const cpu = prepare(rankedCpu, scalarInput, ['net-a']);
        assert.match(cpu.sql, /NetworkDeviceKPI[\s\S]*ORDER BY[\s\S]*LIMIT 1/i);
        assert.deepEqual(cpu.bindings, ['net-a']);
        assert.match(prepare(terminalMatch).sql, /EntTerminalElement[\s\S]*NetworkDeviceKPI[\s\S]*(?:EXISTS| IN \()/i);
    } finally {
        await uql.close();
    }
} finally {
    rmSync(directory, {recursive:true, force:true});
}
