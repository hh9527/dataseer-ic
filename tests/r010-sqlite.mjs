// R010 → D4-032
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';
const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r010-sqlite.mjs MODEL_WASM DB_SQLITE');
const anchor = JSON.parse(readFileSync(path+'.json','utf8')).anchor_utc;
const x = await createIntegration({model,database:path});
try {
    const source = `
data ctx = context! { now: Context::Now, tz: Context::ClientTz };
data rate_start = to_datetime_utc(ctx.now - 259200000);
data rate_end = to_datetime_utc(ctx.now);

data series = query_remote! {
    let alarms = from(ic::CURRENT_ALARM);
    let candidate = from(ic::PON_OLT);
    let eligible = candidate |> filter(exists(ic::ALARM_MAIN_PON_DEVICE, alarms, candidate,
        ((alarms.alarm_severity == ic::AlarmSeverity::Critical) |> unwrap_or(False)) &&
        ((alarms.alarm_cleared == ic::AlarmCleared::Uncleared) |> unwrap_or(False)),
        2
    ));
    let qualified = eligible |> project({olt:candidate.pon_id});

    let samples = from(ic::PON_DEVICE_KPI);
    let olt = from(ic::PON_OLT);
    let observed = samples
        |> filter(samples.ts >= rate_start && samples.ts < rate_end)
        |> connect(deny_none(ic::PON_DEVICE_HAS_KPI), olt, samples);
    let observations = observed |> project({
        olt:olt.pon_id,
        ts:samples.ts,
        rate:samples.ne_unreachable_rate
    });
    let selected = observations |> semi_join(qualified, observations.olt == qualified.olt);
    selected |> order_by(asc(selected.olt),asc(selected.ts)) |> truncate(110)
};
answer tree! { Answer [Table(data=series)] };
`;
    const program = check(source,x.checker,{...x.options});
    const r = resolve(program,{},{
        context:{now:anchor,epochMillis:Date.parse(anchor),timeZone:'Asia/Shanghai'},
        contextContractId:x.options.contextContractId,model:x.executor
    });
    const cutoff = Date.parse(anchor);
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const expected = reference.prepare(`
            WITH eligible AS (
                SELECT d.id
                FROM EntPonElement d
                JOIN T_CURRENT_ALARM a ON a.MEDN = d.id AND a.TENANTID = d.tenantId
                WHERE d.classification = 'ne.category.olt' AND a.MECATEGORY = 'EntPonElement'
                  AND a.CLEARED = 0 AND a.SEVERITY = 1
                GROUP BY d.id HAVING COUNT(*) > 1
            )
            SELECT e.id AS olt, k.ts, k.neContrlableRate AS rate
            FROM eligible e JOIN PonDeviceKPI k ON k.resId = e.id
            WHERE k.ts >= ? AND k.ts < ?
            ORDER BY e.id, k.ts LIMIT 110
        `).all(new Date(cutoff - 72 * 3600000).toISOString(), anchor);
        const actual = r.values.series;
        assert.ok(expected.length > 0);
        assert.equal(actual.length, expected.length);
        for (const [i, row] of expected.entries()) {
            assert.equal(actual[i].olt, row.olt);
            assert.equal(Date.parse(actual[i].ts), Date.parse(row.ts));
            if (row.rate === null) assert.equal(actual[i].rate, null);
            else assert.ok(Math.abs(actual[i].rate - row.rate) < 1e-9);
        }
        console.log(JSON.stringify({anchor,zone:'Asia/Shanghai',olts:new Set(expected.map(r=>r.olt)).size,rows:expected.length}));
    } finally {
        reference.close();
    }
} finally {
    await x.close();
}
