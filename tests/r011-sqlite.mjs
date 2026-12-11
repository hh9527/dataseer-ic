import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';
import {sqlite} from '../vendors/dari/packages/dari/src/adapters/sqlite.ts';
const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r011-sqlite.mjs MODEL_WASM DB_SQLITE');
const anchor = JSON.parse(readFileSync(path+'.json','utf8')).anchor_utc;
const x = await createIntegration({model,database:path});
const db = new DatabaseSync(':memory:');
try {
    const source = `
data ctx = context! { now: Context::Now };
data cutoff = to_datetime_utc(ctx.now);
data rows = query_remote! {
    let k = from(ic::SERVER_KPI);
    let s = from(ic::SERVER_DEVICE);
    let linked = k |> filter(k.server_kpi_ts_raw < cutoff)
        |> connect(deny_none(ic::SERVER_KPI_OF_SERVER), k, s);
    let raw = linked |> project({id:s.id, name:s.name, ts:k.server_kpi_ts_raw, power:k.system_power});
    let latest = raw |> top_per({server:raw.id}, desc(raw.ts), 1);
    let matching = latest |> filter((latest.power > ic::Watts(760.0)) |> unwrap_or(False));
    matching |> order_by(desc(matching.power), asc(matching.id)) |> truncate(110)
};
data distribution = query_remote! {
    let k = from(ic::SERVER_KPI);
    let s = from(ic::SERVER_DEVICE);
    let linked = k |> filter(k.server_kpi_ts_raw < cutoff)
        |> filter((k.system_power > ic::Watts(760.0)) |> unwrap_or(False))
        |> connect(deny_none(ic::SERVER_KPI_OF_SERVER), k, s);
    let ids = linked |> project({id:s.id, ts:k.server_kpi_ts_raw}) |> distinct();
    let servers = ids |> group_by({id:ids.id});
    let counts = servers |> project({id:servers.id, n:count()});
    let buckets = counts |> group_by({n:counts.n});
    let histogram = buckets |> project({n:buckets.n, servers:count()});
    histogram |> order_by(asc(histogram.n)) |> top(110)
};
answer tree! { Answer [Table(data=rows), Table(data=distribution)] };
`;
    const program = check(source,x.checker,{...x.options,enableLocalQuery:false});
    const r = resolve(program,sqlite(db),{},{
        context:{now:anchor,epochMillis:Date.parse(anchor)},
        contextContractId:x.options.contextContractId,model:x.executor
    });
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const expected = reference.prepare(`
            WITH ranked AS (
                SELECT d.id, d.name, k.ts, k.systemPower AS power,
                       row_number() OVER (PARTITION BY d.id ORDER BY k.ts DESC) AS rank
                FROM ServerDeviceKPI k
                JOIN PhysicalServerView d ON k.resId = d.id
                WHERE k.ts < ?
            )
            SELECT id, name, ts, power FROM ranked WHERE rank = 1 AND power > 760
            ORDER BY power DESC, id ASC LIMIT 110
        `).all(anchor);
        const normalize = row => ({...row, ts:Date.parse(row.ts)});
        assert.deepEqual(r.values.rows.map(normalize), expected.map(normalize));
        const distribution = reference.prepare(`
            WITH observations AS (
                SELECT DISTINCT d.id, k.ts
                FROM ServerDeviceKPI k
                JOIN PhysicalServerView d ON k.resId = d.id
                WHERE k.ts < ? AND k.systemPower > 760
            ), per_server AS (
                SELECT id, count(*) AS n FROM observations GROUP BY id
            )
            SELECT n, count(*) AS servers FROM per_server GROUP BY n ORDER BY n LIMIT 110
        `).all(anchor).map(row => ({...row}));
        assert.ok(distribution.length > 0);
        assert.deepEqual(r.values.distribution, distribution);
        console.log(JSON.stringify({rows:expected.length}));
    } finally {
        reference.close();
    }
} finally {
    db.close();
    await x.close();
}
