// R025 → D1-038
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r025-sqlite.mjs MODEL_WASM DB_SQLITE');
const integration = await createIntegration({model, database:path});
try {
    const source = `
data devices = query_remote! {
    let device = from_union!(ic::AbstractDevice, ic::AbstractDevice::ALL);
    let site = from(ic::Site::SOURCE);
    let tenant = from(ic::Tenant::SOURCE);
    let rows = device |> filter((device.sn == "1111111111112") |> unwrap_or(False))
        |> connect(allow_none(ic::DEVICE_BELONGS_TO_SITE), device, site)
        |> connect(allow_none(ic::DEVICE_BELONGS_TO_TENANT), device, tenant)
        |> project({name:device.name, ip:device.ip, kind:device.resource_kind, classification:device.resource_class, site:site.site_name, tenant:tenant.tenant_name});
    rows |> order_by(asc(rows.name), asc(rows.ip)) |> truncate(110)
};
data collaboration = query_remote! {
    let device = from_union!(ic::AbstractDevice, [ic::CollaborationDevice::SOURCE]);
    let site = from(ic::Site::SOURCE);
    let tenant = from(ic::Tenant::SOURCE);
    let rows = device
        |> connect(allow_none(ic::DEVICE_BELONGS_TO_SITE), device, site)
        |> connect(allow_none(ic::DEVICE_BELONGS_TO_TENANT), device, tenant)
        |> project({name:device.name, site:site.site_name, tenant:tenant.tenant_name});
    rows |> order_by(asc(rows.name), asc(rows.tenant)) |> top(5)
};
answer tree! { Answer [Table(data=devices), Table(data=collaboration)] };
`;
    const program = check(source, integration.checker, {...integration.options});
    const result = resolve(program, {}, {
        contextContractId:integration.options.contextContractId,
        model:integration.executor
    });
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const expected = reference.prepare(`
            SELECT d.name, d.ipAddress AS ip, d.classification, COALESCE(p.NAME, s.NAME) AS site, t.TENANT_NAME AS tenant
            FROM EntNetworkElementView d
            LEFT JOIN V_SITE p ON p.SITE_ID = d.projectId
            LEFT JOIN V_SITE s ON s.SITE_ID = d.refParentSubnet
            LEFT JOIN V_TENANT t ON t.REL_TENANT_ID = d.tenantId
            WHERE d.sn = '1111111111112'
            ORDER BY d.name, ip LIMIT 110
        `).all().map(row => {
            assert.equal(row.classification, 'ne.category.switch');
            return {...row, kind:{tag:'NetworkDevice'}, classification:{tag:'NetworkSwitch'}};
        });
        assert.ok(expected.length > 0, 'Fixture must exercise a matching serial number');
        assert.deepEqual(result.values.devices, expected);
        const collaboration = reference.prepare(`
            SELECT d.name, NULL AS site, t.TENANT_NAME AS tenant
            FROM EntCollaborationElement d LEFT JOIN V_TENANT t ON t.REL_TENANT_ID = d.tenantId
            ORDER BY d.name, t.TENANT_NAME LIMIT 5
        `).all().map(row => ({...row}));
        assert.ok(collaboration.length > 0);
        assert.deepEqual(result.values.collaboration, collaboration);
    } finally {
        reference.close();
    }
} finally {
    await integration.close();
}
