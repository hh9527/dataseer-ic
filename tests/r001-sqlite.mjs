import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';
import {sqlite} from '../vendors/dari/packages/dari/src/adapters/sqlite.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r001-sqlite.mjs MODEL_WASM DB_SQLITE');
const integration = await createIntegration({model, database:path});
const db = new DatabaseSync(':memory:');
try {
    const source = `
data total = query_remote! {
    let site = from(ic::SITE);
    let disk = from(ic::SERVER_DISK);
    let server = from(ic::SERVER_DEVICE);
    let matching = server
        |> exists(ic::SERVER_LOCATED_AT_SITE, server, site, (site.site_name == "江州总部") |> unwrap_or(False))
        |> exists(ic::SERVER_DEVICE_HAS_SERVER_DISK, server, disk,
            ((disk.capacity >= ic::DiskCapacity(0)) && (disk.capacity < ic::DiskCapacity(1000000))) |> unwrap_or(False));
    let ips = matching |> project({ip:deny_none(server.ip_address)});
    ips |> group_by({}) |> project({n:count()}) |> into_opt()
};
data matched = map_opt(total, $.n) |> unwrap_or(0);
data doubled = matched * 2;
data all_small = query_remote! {
    let site = from(ic::SITE);
    let disk = from(ic::SERVER_DISK);
    let server = from(ic::SERVER_DEVICE);
    let matching = server
        |> exists(ic::SERVER_LOCATED_AT_SITE, server, site, (site.site_name == "江州总部") |> unwrap_or(False))
        |> exists(ic::SERVER_DEVICE_HAS_SERVER_DISK, server, disk, (disk.capacity >= ic::DiskCapacity(0)) |> unwrap_or(False))
        |> not_exists(ic::SERVER_DEVICE_HAS_SERVER_DISK, server, disk, (disk.capacity >= ic::DiskCapacity(1000000)) |> unwrap_or(False));
    let ips = matching |> project({ip:deny_none(server.ip_address)});
    ips |> group_by({}) |> project({n:count()}) |> into_opt()
};
data all_small_count = map_opt(all_small, $.n) |> unwrap_or(0);
answer tree! { Answer [if doubled > 0 && all_small_count >= 0 [p [Lit(value="R001")]] else [p [Lit(value="empty")]]] };
`;
    const program = check(source, integration.checker, {...integration.options, enableLocalQuery:false});
    const result = resolve(program, sqlite(db), {}, {
        contextContractId:integration.options.contextContractId,
        model:integration.executor
    });
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const siteServers = `
            SELECT count(*) AS n FROM PhysicalServerView s
            WHERE s.ipAddress IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM V_SITE site WHERE site.NAME = '江州总部'
                  AND site.SITE_ID IN (s.refParentSubnet, s.projectId)
              )
        `;
        const {n} = reference.prepare(`
            ${siteServers}
              AND EXISTS (
                SELECT 1 FROM PhysicalServerDisk disk WHERE disk.parentResId = s.oriResId
                  AND disk.capacity >= 0 AND disk.capacity < 1000000
              )
        `).get();
        assert.ok(n > 0, 'Fixture must exercise a non-empty scalar result');
        assert.equal(result.values.matched, n);
        assert.equal(result.values.doubled, n * 2);
        const {n:allSmall} = reference.prepare(`
            ${siteServers}
              AND EXISTS (
                SELECT 1 FROM PhysicalServerDisk disk WHERE disk.parentResId = s.oriResId
                  AND disk.capacity >= 0
              )
              AND NOT EXISTS (
                SELECT 1 FROM PhysicalServerDisk disk WHERE disk.parentResId = s.oriResId
                  AND disk.capacity >= 1000000
              )
        `).get();
        assert.equal(result.values.all_small_count, allSmall);
    } finally {
        reference.close();
    }
} finally {
    db.close();
    await integration.close();
}
