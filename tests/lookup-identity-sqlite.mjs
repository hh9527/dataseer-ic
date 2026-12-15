import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Pass model WASM and SQLite database paths');
const integration = await createIntegration({model, database:path});
const db = new DatabaseSync(':memory:');
const order = 'order_by(desc(r.alarms), asc(r.id))';
const population = `
    let a = from(ic::CurrentAlarm::SOURCE);
    let grouped = a |> group_by({dev:deny_none({kind:a.resource_kind, id:a.main_device_id})});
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
    const byDimension = key => run(`let source=from(ic::CurrentAlarm::SOURCE);
        let grouped_rows=source |> group_by({item:deny_none(source.${key})});
        let counts=grouped_rows |> project({item:grouped_rows.item,n:count()});
        counts |> order_by(desc(counts.n)) |> top(10)`);
    assert.ok(byDimension('resource_kind').length > 0);
    assert.throws(() => byDimension('main_device_id'), /Incomplete grouping dimension/);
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
    db.close();
    await integration.close();
}
