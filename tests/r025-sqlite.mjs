import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';
import {sqlite} from '../vendors/dari/packages/dari/src/adapters/sqlite.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r025-sqlite.mjs MODEL_WASM DB_SQLITE');
const integration = await createIntegration({model, database:path});
const db = new DatabaseSync(':memory:');
try {
    const source = `
data devices = query_remote! {
    let network = from(ic::NETWORK_DEVICE);
    let matches = network |> filter((network.sn == "1111111111112") |> unwrap_or(False));
    let rows = matches |> project({name:network.device_name, ip:network.device_ip_address, classification:network.device_class_raw});
    rows |> order_by(asc(rows.name), asc(rows.ip)) |> truncate(110)
};
answer tree! { Answer [Table(data=devices)] };
`;
    const program = check(source, integration.checker, {...integration.options, enableLocalQuery:false});
    const result = resolve(program, sqlite(db), {}, {
        contextContractId:integration.options.contextContractId,
        model:integration.executor
    });
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const expected = reference.prepare(`
            SELECT name, ipAddress AS ip, classification
            FROM EntNetworkElementView WHERE sn = '1111111111112'
            ORDER BY name, ip LIMIT 110
        `).all().map(row => ({...row}));
        assert.ok(expected.length > 0, 'Fixture must exercise a matching serial number');
        assert.deepEqual(result.values.devices, expected);
    } finally {
        reference.close();
    }
} finally {
    db.close();
    await integration.close();
}
