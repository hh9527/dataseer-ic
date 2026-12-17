import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const model = process.argv[2];
assert.ok(model, 'Usage: node tests/relational-laws.mjs MODEL_WASM');
const directory = mkdtempSync(join(tmpdir(), 'relational-laws-'));
const database = join(directory, 'fixture.sqlite');
const samples = `let k=from(ic::NetworkInterfaceKpi::SOURCE);
    let samples=k |> project({id:k.interface_kpi_res_id, t:k.interface_kpi_ts_raw,
        rx:k.if_hc_in_octets_speed});`;
const ranked = (count) => `${samples}
    let ranked=samples |> top_per({id:samples.id}, desc(samples.t), ${count});`;
const byId = (count, value, extra = '') => `${ranked(count)}
    let g=ranked |> group_by({id:ranked.id});
    let rows=g |> project({id:g.id, ${extra} value:${value}, n:count()});
    rows |> order_by(asc(rows.id)) |> top(5)`;
const fallback = 'ranked.rx |> unwrap_or(ic::ReportedOctetsRate(0.0))';
const byKind = (sources, regroup) => `let union=from_union!(ic::DeviceMemorySample,[${sources}]);
    let samples=union |> project({id:union.device_id, kind:union.resource_kind, t:union.ts});
    ${regroup ? `let initial=samples |> group_by({id:samples.id, kind:samples.kind, t:samples.t});
    let input=initial |> project({id:initial.id, kind:initial.kind, t:initial.t});` : 'let input=samples;'}
    let grouped=input |> group_by({id:input.id});
    let rows=grouped |> project({id:grouped.id, kind:input.kind, n:count()});
    rows |> order_by(asc(rows.id)) |> top(5)`;

try {
    const db = new DatabaseSync(database);
    try {
        db.exec(`
            CREATE TABLE EnterpriseNetworkLTP(id TEXT PRIMARY KEY, name TEXT, projectId TEXT,
                refParentNE TEXT, tenantId TEXT);
            INSERT INTO EnterpriseNetworkLTP(id, name) VALUES ('a','A'),('b','B');
            CREATE TABLE ServerDeviceKPI(resId TEXT, tenantId TEXT, ts TEXT, memUsage REAL);
            INSERT INTO ServerDeviceKPI VALUES
                ('a','tenant','2026-12-16T06:30:00.000Z',20),
                ('a','tenant','2026-12-16T07:30:00.000Z',40),
                ('b','tenant','2026-12-16T07:30:00.000Z',60);
            CREATE TABLE NetworkDeviceInterfaceKPI(resId TEXT, tenantId TEXT, ts TEXT,
                ifHCInOctetsSpeed REAL, projectId TEXT, parentId TEXT);
            INSERT INTO NetworkDeviceInterfaceKPI(resId,tenantId,ts,ifHCInOctetsSpeed) VALUES
                ('a','tenant','2026-12-16T06:30:00.000Z',20),
                ('a','tenant','2026-12-16T07:30:00.000Z',40),
                ('b','tenant','2026-12-16T07:30:00.000Z',NULL);
        `);
    } finally {
        db.close();
    }
    const integration = await createIntegration({model, database});
    try {
        const prepare = (body) => check(`data rows=query_remote! { ${body} };
            answer tree! { Answer [Table(data=rows)] };`, integration.checker, integration.options);
        const run = (body) => resolve(prepare(body), {}, {
            contextContractId: integration.options.contextContractId, model: integration.executor
        }).values.rows;
        const groupError = /declared group key or a dependent column/;
        // Factoring a row expression into lexical bindings preserves its
        // scope and meaning, including an independent existential witness.
        const ports = `let p=from(ic::NetworkPort::SOURCE);
            let k=from(ic::NetworkInterfaceKpi::SOURCE);`;
        const predicate = 'exists(ic::INTERFACE_KPI_OF_PORT,k,p,is_some(k.if_hc_in_octets_speed))';
        const inline = `${ports}
            let g=p |> filter(${predicate}) |> group_by({key:p.port_id});
            let rows=g |> project({id:g.key,n:count()});
            rows |> order_by(asc(rows.id)) |> top(5)`;
        const factored = `${ports}
            let present=is_some(k.if_hc_in_octets_speed);
            let matches=exists(ic::INTERFACE_KPI_OF_PORT,k,p,present);
            let key=p.port_id;
            let g=p |> filter(matches) |> group_by({key:key});
            let result=g.key;
            let size=count();
            let rows=g |> project({id:result,n:size});
            let order=asc(rows.id);
            rows |> order_by(order) |> top(5)`;
        assert.deepEqual(run(inline), [{id:'a',n:1}]);
        assert.deepEqual(run(factored),run(inline));
        // A witness may itself be a semi-join. The two samples of a
        // must count twice, even though their endpoint pair is identical.
        const nested = (condition, source='k |> filter(is_some(k.if_hc_in_octets_speed))') => `${ports}
            let outer=from(ic::NetworkInterfaceKpi::SOURCE);
            let selected=${source};
            let matched=outer |> filter(exists(ic::INTERFACE_KPI_OF_PORT,outer,p,${condition}));
            let g=matched |> group_by({});
            g |> project({n:count()})`;
        const witness = 'exists(ic::INTERFACE_KPI_OF_PORT,selected,p,True,2)';
        assert.deepEqual(run(nested(witness)), [{n:2}]);
        assert.deepEqual(run(nested(`!${witness}`)), [{n:1}]);
        assert.deepEqual(run(nested(witness.replace(',2)',',3)'))), [{n:0}]);
        assert.deepEqual(run(nested(witness.replace(',2)',')'))), [{n:2}]);
        assert.deepEqual(run(nested(`${witness} || !${witness}`)), [{n:3}]);
        const other = 'exists(ic::INTERFACE_KPI_OF_PORT,k,p,!is_some(k.if_hc_in_octets_speed))';
        for (const mixed of [`${witness} || ${other}`, `${other} || ${witness}`]) {
            assert.deepEqual(run(nested(mixed)), [{n:3}]);
        }
        assert.deepEqual(run(nested(witness,'k |> order_by(asc(k.interface_kpi_ts_raw)) |> top(1)')), [{n:0}]);
        for (const [value, expected] of [
            ['ranked.rx', [40, null]],
            [fallback, [40, 0]],
            ['ranked.rx + ranked.rx', [80, null]]
        ]) {
            for (const extra of ['', 'raw:ranked.rx,']) {
                const rows = run(byId(1, value, extra));
                assert.deepEqual(rows.map(({id, value, n}) => [id, value, n]), [
                    ['a', expected[0], 1], ['b', expected[1], 1]
                ], value);
                assert.throws(() => prepare(byId(2, value, extra)), groupError, value);
            }
        }
        const renamed = `${ranked(1)}
            let projected=ranked |> project({key:ranked.id, rate:${fallback}});
            let renamed=projected |> project({id:projected.key, v:projected.rate});
            let grouped=renamed |> group_by({key:renamed.id});
            let rows=grouped |> project({id:grouped.key, value:renamed.v + renamed.v, n:count()});
            rows |> order_by(asc(rows.id)) |> top(5)`;
        assert.deepEqual(run(renamed), [{id:'a', value:80, n:1}, {id:'b', value:0, n:1}]);
        assert.throws(() => prepare(renamed.replace('desc(samples.t), 1', 'desc(samples.t), 2')), groupError);
        const single = 'ic::ServerKpi::SOURCE';
        const multiple = `${single},ic::StorageDeviceKpi::SOURCE`;
        for (const regroup of [false, true]) {
            assert.doesNotThrow(() => prepare(byKind(single, regroup)));
            assert.doesNotThrow(() => prepare(byKind(multiple, regroup)));
            const byTime = byKind(multiple, regroup)
                .replace('group_by({id:input.id})', 'group_by({id:input.t})');
            assert.throws(() => prepare(byTime), groupError);
        }
        const mixed = `${samples}
            let g=samples |> group_by({id:samples.id});
            let rows=g |> project({id:g.id, n:count()+count(samples.rx),
                peak:max(samples.rx)+min(samples.rx)});
            rows |> order_by(asc(rows.id)) |> top(5)`;
        assert.deepEqual(run(mixed), [{id:'a', n:4, peak:60}, {id:'b', n:1, peak:null}]);
        assert.throws(() => prepare(mixed.replace('max(samples.rx)+min(samples.rx)',
            'max(samples.rx)+samples.rx')), groupError);
        const pivot = `let ports=from(ic::NetworkPort::SOURCE);
            let points=ports |> project({id:ports.port_id, row:1, n:2});
            let renamed=points |> project({device:points.id, t:points.row, value:points.n});
            renamed |> pivot({index:$.t, columns:$.device, values:$.value, max_rows:5, max_columns:5})`;
        assert.deepEqual(run(pivot).map(({t, device, value}) => [t, device, value]).sort(), [
            [1, 'a', 2], [1, 'b', 2]
        ]);
        assert.throws(() => prepare(pivot.replace('id:ports.port_id', 'id:"collapsed"')), /pivot.*(unique|key|grain)/i);
        const populations = `let a=from(ic::ServerKpi::SOURCE);
            let b=from(ic::ServerKpi::SOURCE);
            let grouped=a |> pair(b) |> group_by({before:a, after:b});
            let paired=grouped |> project({before:avg(a.server_memory_sample), after:avg(b.server_memory_sample)});`;
        assert.deepEqual(run(populations + `paired |> filter(deny_none(paired.before > ic::MemoryUtilization(20.0)))
            |> group_by({}) |> project({n:count(), mean:avg(paired.after)})`), [{n:2, mean:45}]);
        assert.throws(() => prepare(populations + 'paired'), /proven result bound/);
    } finally {
        await integration.close();
    }
} finally {
    rmSync(directory, {recursive:true, force:true});
}
