// R019 → D1-035
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r019-sqlite.mjs MODEL_WASM DB_SQLITE');
const integration = await createIntegration({model, database:path});
try {
    const source = `
data network = query_remote! {
    let nsite = from(ic::Site::SOURCE);
    let network = from(ic::NetworkDevice::SOURCE);
    let slot = from(ic::NetworkSlot::SOURCE);
    let seen = slot
        |> filter((slot.function_type == ic::NetworkSlotFunctionType::Fan) |> unwrap_or(False))
        |> connect(deny_none(ic::NETWORK_DEVICE_HAS_NETWORK_SLOT), network, slot)
        |> filter(exists(ic::NETWORK_DEVICE_LOCATED_AT_SITE, network, nsite, (nsite.site_name == "江州总部") |> unwrap_or(False)))
        |> project({id:slot.slot_id, name:slot.slot_name, status:slot.unified_health_status});
    seen |> order_by(asc(seen.id)) |> truncate(110)
};
data server = query_remote! {
    let psite = from(ic::Site::SOURCE);
    let server = from(ic::ServerDevice::SOURCE);
    let sfan = from(ic::ServerFan::SOURCE);
    let seen = sfan
        |> connect(deny_none(ic::FAN_PARENT_SERVER), sfan, server)
        |> filter(exists(ic::SERVER_LOCATED_AT_SITE, server, psite, (psite.site_name == "江州总部") |> unwrap_or(False)))
        |> project({id:sfan.server_fan_id, name:sfan.server_fan_name, status:sfan.unified_health_status});
    seen |> order_by(asc(seen.id)) |> truncate(110)
};
data storage = query_remote! {
    let ssite = from(ic::Site::SOURCE);
    let storage = from(ic::StorageDevice::SOURCE);
    let tfan = from(ic::StorageFan::SOURCE);
    let seen = tfan
        |> connect(deny_none(ic::STORAGE_DEVICE_HAS_STORAGE_FAN), storage, tfan)
        |> filter(exists(ic::STORAGE_DEVICE_SITE, storage, ssite, (ssite.site_name == "江州总部") |> unwrap_or(False)))
        |> project({id:tfan.id, name:tfan.name, status:tfan.unified_health_status});
    seen |> order_by(asc(seen.id)) |> truncate(110)
};
answer tree! { Answer [Table(data=network), Table(data=server), Table(data=storage)] };
`;
    const program = check(source, integration.checker, {...integration.options});
    const result = resolve(program, {}, {
        contextContractId:integration.options.contextContractId,
        model:integration.executor
    });
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const common = ['Unknown','Normal','Fault','Warning'];
        const fan = [...common,'Average','Serious','Critical','Wrong','Offline'];
        const slot = [...common,'Minor','Major','Critical','Error','Offline','Inconsistent','NoInput','Absent'];
        const paths = [
            ['network','EnterpriseSlot','EntNetworkElementView','d.id=f.refParentNE','d.refParentSubnet',slot],
            ['server','PhysicalServerFan','PhysicalServerView','d.oriResId=f.parentResId','d.refParentSubnet',fan],
            ['storage','SYS_Fan','HuaweiStorageDevice','d.id=f.parentResId','d.parentResId',fan]
        ];
        for (const [domain,parts,hosts,key,site,statuses] of paths) {
            const expected = reference.prepare(`
                SELECT f.id, f.name, f.unifiedHealthStatus AS status
                FROM ${parts} f JOIN ${hosts} d ON ${key}
                WHERE ${domain === 'network' ? "f.functionType = 'FAN' AND" : ''}
                    EXISTS (SELECT 1 FROM V_SITE s WHERE s.NAME='江州总部' AND s.SITE_ID IN (${site},d.projectId))
                ORDER BY f.id LIMIT 110
            `).all().map(row => ({...row, status:row.status === null ? null : {tag:statuses[row.status]}}));
            assert.ok(expected.length > 0, `Fixture must exercise ${domain} fans`);
            assert.deepEqual(result.values[domain], expected);
            console.log(domain, expected.length);
        }
    } finally {
        reference.close();
    }
} finally {
    await integration.close();
}
