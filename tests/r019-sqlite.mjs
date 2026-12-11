import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';
import {sqlite} from '../vendors/dari/packages/dari/src/adapters/sqlite.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r019-sqlite.mjs MODEL_WASM DB_SQLITE');
const integration = await createIntegration({model, database:path});
const db = new DatabaseSync(':memory:');
try {
    const source = `
data total = query_remote! {
    let nsite = from(ic::SITE);
    let network = from(ic::NETWORK_DEVICE);
    let slot = from(ic::NETWORK_SLOT);
    let network_fans = slot
        |> filter((slot.function_type == ic::NetworkSlotFunctionType::Fan) |> unwrap_or(False))
        |> connect(deny_none(ic::NETWORK_DEVICE_HAS_NETWORK_SLOT), network, slot)
        |> exists(ic::NETWORK_DEVICE_LOCATED_AT_SITE, network, nsite, (nsite.site_name == "江州总部") |> unwrap_or(False))
        |> project({name:slot.slot_name});
    let psite = from(ic::SITE);
    let server = from(ic::SERVER_DEVICE);
    let sfan = from(ic::SERVER_FAN);
    let server_fans = sfan
        |> connect(deny_none(ic::FAN_PARENT_SERVER), sfan, server)
        |> exists(ic::SERVER_LOCATED_AT_SITE, server, psite, (psite.site_name == "江州总部") |> unwrap_or(False))
        |> project({name:sfan.server_fan_name});
    let ssite = from(ic::SITE);
    let storage = from(ic::STORAGE_DEVICE);
    let tfan = from(ic::STORAGE_FAN);
    let storage_fans = tfan
        |> connect(deny_none(ic::STORAGE_DEVICE_HAS_STORAGE_FAN), storage, tfan)
        |> exists(ic::STORAGE_DEVICE_SITE, storage, ssite, (ssite.site_name == "江州总部") |> unwrap_or(False))
        |> project({name:tfan.name});
    let fans = network_fans |> union_all(server_fans) |> union_all(storage_fans);
    fans |> group_by({}) |> project({n:count()}) |> into_opt()
};
data matched = map_opt(total, $.n) |> unwrap_or(0);
answer tree! { Answer [if matched > 0 [p [Lit(value="R019")]] else [p [Lit(value="empty")]]] };
`;
    const program = check(source, integration.checker, {...integration.options, enableLocalQuery:false});
    const result = resolve(program, sqlite(db), {}, {
        contextContractId:integration.options.contextContractId,
        model:integration.executor
    });
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const {n} = reference.prepare(`
            WITH headquarters AS (SELECT SITE_ID FROM V_SITE WHERE NAME = '江州总部')
            SELECT (
                SELECT count(*) FROM EnterpriseSlot f
                JOIN EntNetworkElementView d ON d.id = f.refParentNE
                WHERE f.functionType = 'FAN' AND EXISTS (
                    SELECT 1 FROM headquarters h WHERE h.SITE_ID IN (d.refParentSubnet, d.projectId)
                )
            ) + (
                SELECT count(*) FROM PhysicalServerFan f
                JOIN PhysicalServerView d ON d.oriResId = f.parentResId
                WHERE EXISTS (
                    SELECT 1 FROM headquarters h WHERE h.SITE_ID IN (d.refParentSubnet, d.projectId)
                )
            ) + (
                SELECT count(*) FROM SYS_Fan f
                JOIN HuaweiStorageDevice d ON d.id = f.parentResId
                WHERE EXISTS (
                    SELECT 1 FROM headquarters h WHERE h.SITE_ID IN (d.parentResId, d.projectId)
                )
            ) AS n
        `).get();
        assert.ok(n > 0, 'Fixture must exercise a non-empty scalar result');
        assert.equal(result.values.matched, n);
    } finally {
        reference.close();
    }
} finally {
    db.close();
    await integration.close();
}
