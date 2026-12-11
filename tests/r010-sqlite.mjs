import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';
import {sqlite} from '../vendors/dari/packages/dari/src/adapters/sqlite.ts';
const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r010-sqlite.mjs MODEL_WASM DB_SQLITE');
const anchor = JSON.parse(readFileSync(path+'.json','utf8')).anchor_utc;
const x = await createIntegration({model,database:path});
const db = new DatabaseSync(':memory:');
try {
    const source = `
data ctx = context! { now: Context::Now, tz: Context::ClientTz };
data alarm_windows = time_windows({epoch_millis:ctx.now,time_zone:ctx.tz}, {unit:TimeUnit::Day,count:7,mode:WindowMode::Current});
data rate_windows = time_windows({epoch_millis:ctx.now,time_zone:ctx.tz}, {unit:TimeUnit::Day,count:3,mode:WindowMode::Current});
data alarm_start = alarm_windows[0].start.epoch_millis;
data rate_start = rate_windows[0].start.date_time_utc;
data rate_end = to_datetime_utc(ctx.now);

data series = query_remote! {
    let alarms = from(ic::CURRENT_ALARM);
    let candidate = from(ic::PON_OLT);
    let eligible = candidate |> exists(ic::ALARM_MAIN_PON_DEVICE, alarms, candidate,
        ((alarms.alarm_severity == ic::AlarmSeverity::Critical) |> unwrap_or(False)) &&
        ((alarms.metype == ic::AlarmResourceType::Olt) |> unwrap_or(False)) &&
        alarms.alarm_occur_utc_raw >= alarm_start && alarms.alarm_occur_utc_raw < ctx.now,
        2
    );
    let qualified = eligible |> project({olt:candidate.pon_id});

    let samples = from(ic::PON_DEVICE_KPI);
    let olt = from(ic::PON_OLT);
    let observed = samples
        |> filter(samples.ts >= rate_start && samples.ts < rate_end)
        |> connect(deny_none(ic::PON_DEVICE_HAS_KPI), olt, samples);
    let observations = observed |> project({
        olt:olt.pon_id,
        day:calendar_bucket(samples.ts, CalendarUnit::Day, ctx.tz),
        rate:samples.ne_unreachable_rate
    });
    let selected = observations |> semi_join(qualified, observations.olt == qualified.olt);
    let by_day = selected |> group_by({olt:selected.olt, day:selected.day});
    let daily = by_day |> project({olt:by_day.olt, day:by_day.day, rate:avg(selected.rate)});
    daily |> order_by(asc(daily.olt),asc(daily.day)) |> truncate(110)
};
answer tree! { Answer [Table(data=series)] };
`;
    const program = check(source,x.checker,{...x.options,enableLocalQuery:false});
    const r = resolve(program,sqlite(db),{},{
        context:{now:anchor,epochMillis:Date.parse(anchor),timeZone:'Asia/Shanghai'},
        contextContractId:x.options.contextContractId,model:x.executor
    });
    const cutoff = Date.parse(anchor);
    const midnight = Math.floor((cutoff + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000;
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const expected = reference.prepare(`
            WITH eligible AS (
                SELECT d.id
                FROM EntPonElement d
                JOIN T_CURRENT_ALARM a ON a.MEDN = d.id AND a.TENANTID = d.tenantId
                WHERE d.classification = 'ne.category.olt' AND a.MECATEGORY = 'EntPonElement'
                  AND a.METYPE = 'ne.category.olt' AND a.SEVERITY = 1
                  AND a.OCCURUTC >= ? AND a.OCCURUTC < ?
                GROUP BY d.id HAVING COUNT(*) > 1
            )
            SELECT e.id AS olt,
                   strftime('%Y-%m-%dT%H:%M:%SZ', k.ts, '+8 hours', 'start of day', '-8 hours') AS day,
                   avg(k.neContrlableRate) AS rate
            FROM eligible e JOIN PonDeviceKPI k ON k.resId = e.id
            WHERE k.ts >= ? AND k.ts < ?
            GROUP BY e.id, day ORDER BY e.id, day LIMIT 110
        `).all(midnight - 6 * 86400000, cutoff, new Date(midnight - 2 * 86400000).toISOString(), anchor);
        const actual = r.values.series;
        assert.ok(expected.length > 0);
        assert.equal(actual.length, expected.length);
        for (const [i, row] of expected.entries()) {
            assert.equal(actual[i].olt, row.olt);
            assert.equal(Date.parse(actual[i].day), Date.parse(row.day));
            if (row.rate === null) assert.equal(actual[i].rate, null);
            else assert.ok(Math.abs(actual[i].rate - row.rate) < 1e-9);
        }
        console.log(JSON.stringify({anchor,zone:'Asia/Shanghai',olts:new Set(expected.map(r=>r.olt)).size,rows:expected.length}));
    } finally {
        reference.close();
    }
} finally {
    db.close();
    await x.close();
}
