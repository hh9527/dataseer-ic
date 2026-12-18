import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {check, show} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const [model] = process.argv.slice(2);
assert.ok(model, 'Pass the model WASM path');
const directory = mkdtempSync(join(tmpdir(), 'quantity-conversion-'));
const database = join(directory, 'fixture.sqlite');
const scan = 'let p = from(ic::StoragePort::SOURCE);';
const answer = 'answer tree! { Answer [Table(data=result)] };';
const query = body => `data result = query_remote! { ${body} }; ${answer}`;
const direct = query(`${scan}
    let rows = p |> filter(deny_none(p.speed.convert!(ic::BitsPerSecond) != p.bandwidth))
        |> project({id:p.id, name:p.name});
    rows |> order_by(asc(rows.id)) |> top(10)`);
const raw = `data raw = query_remote! { ${scan}
    p |> project({id:p.id, name:p.name, speed:p.speed, bandwidth:p.bandwidth}) };`;
const converted = `${raw}
    data converted = query_remote! {
        raw |> project({id:raw.id, label:raw.name, bandwidth:raw.bandwidth,
            speed_bps:convert!(raw.speed, ic::BitsPerSecond)})
    };`;
const projected = `${converted} ${query(`
    let rows = converted |> filter(deny_none(converted.speed_bps != converted.bandwidth))
        |> project({id:converted.id, name:converted.label});
    rows |> order_by(asc(rows.id)) |> top(10)`)}`;
const grouped = `${converted} ${query(`
    let g = converted |> group_by({speed:deny_none(converted.speed_bps)});
    let rows = g |> project({speed:g.speed, n:count()});
    rows |> order_by(asc(rows.speed)) |> top(10)`)}`;

try {
    const db = new DatabaseSync(database);
    db.exec(`CREATE TABLE SYS_StoragePort(id TEXT PRIMARY KEY, name TEXT, speed INTEGER, bandwidth REAL);
        INSERT INTO SYS_StoragePort VALUES
            ('a','matching',10000,10000000000), ('b','mismatch',10000,8000000000),
            ('c','same raw value',25,25), ('d','missing speed',NULL,10000000000),
            ('e','missing bandwidth',10000,NULL);`);
    db.close();
    for (const dialect of ['Sqlite', 'Uql']) {
        const integration = await createIntegration({model, database, dialect, checkOnly:dialect === 'Uql'});
        try {
            const compile = source => check(source, integration.checker, integration.options);
            const run = program => resolve(program, {}, {
                contextContractId:integration.options.contextContractId, model:integration.executor,
            }).values;
            for (const source of [direct, projected]) {
                const checked = compile(source);
                const result = checked.bindings.get('result');
                assert.equal(result.result.maxRows, 10);
                assert.ok(result.result.keyColumns.includes('id'));
                const {sql} = integration.prepare(result.modelPlan, []);
                assert.match(sql, /\b1000000\b/);
                if (dialect === 'Sqlite') assert.deepEqual(run(checked).result, [
                    {id:'b', name:'mismatch'}, {id:'c', name:'same raw value'},
                ]);
                if (checked.bindings.has('converted')) {
                    const conversion = checked.bindings.get('converted');
                    assert.match(show(conversion.type.inner.fields.speed_bps), /^Option\(ic::BitsPerSecond\)$/);
                    assert.ok(!conversion.result.keyColumns.includes('speed_bps'));
                }
            }
            if (dialect === 'Sqlite') {
                const scalar = compile(`data result = convert!(ic::IntegerMegabitsPerSecond(25), ic::BitsPerSecond);
                    answer tree! { Answer [UseValue(ref=result)] };`);
                assert.equal(run(scalar).result, 25000000);
            }
            const keepMissing = compile(direct.replace('deny_none(', 'allow_none('));
            if (dialect === 'Sqlite') assert.deepEqual(run(keepMissing).result.map(row => row.id), ['b','c','d','e']);
            const aggregate = compile(query(`${scan} let g = p |> group_by({});
                g |> project({speed:min(p.speed).convert!(ic::BitsPerSecond)})`));
            assert.equal(aggregate.bindings.get('result').result.maxRows, 1);
            if (dialect === 'Sqlite') assert.deepEqual(run(aggregate).result, [{speed:25000000}]);
            const groups = compile(grouped);
            const groupedResult = groups.bindings.get('result');
            assert.match(integration.prepare(groupedResult.modelPlan, []).sql, /GROUP BY/);
            assert.match(show(groupedResult.type.inner.fields.speed), /^ic::BitsPerSecond$/);
            if (dialect === 'Sqlite') assert.deepEqual(run(groups).result, [
                {speed:25000000, n:1}, {speed:10000000000, n:3},
            ]);
            assert.throws(() => compile(direct.replace('ic::BitsPerSecond','ic::Megabytes')), /convert!/);
            assert.throws(() => compile(direct.replace('ic::BitsPerSecond','ic::MegabitsPerSecond')), /convert!/);
            assert.throws(() => compile(direct.replace('p.speed.convert!(ic::BitsPerSecond)','p.speed')), /same business type|Cannot compare/);
            assert.throws(() => compile(direct.replace('deny_none(p.speed.convert!(ic::BitsPerSecond) != p.bandwidth)','p.speed.convert!(ic::BitsPerSecond) != p.bandwidth')), /Option\(Bool\)|可空/);
        } finally {
            await integration.close();
        }
    }
} finally {
    rmSync(directory, {recursive:true, force:true});
}
