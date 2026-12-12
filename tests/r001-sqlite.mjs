// R001 → D2-014
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';

const [model, path] = process.argv.slice(2);
assert.ok(model && path, 'Usage: node tests/r001-sqlite.mjs MODEL_WASM DB_SQLITE');
const integration = await createIntegration({model, database:path});
try {
    const source = `
data devices = query_remote! {
    let server = from(ic::SERVER_DEVICE);
    let storage = from(ic::STORAGE_DEVICE);
    let sd = from(ic::SERVER_DISK);
    let hd = from(ic::STORAGE_DISK);
    let sa = from(ic::SITE);
    let sb = from(ic::SITE);
    let servers = server |> filter(is_some(server.ip_address))
        |> exists(ic::SERVER_LOCATED_AT_SITE, server, sa, (sa.site_name == "江州总部") |> unwrap_or(False))
        |> exists(ic::SERVER_DEVICE_HAS_SERVER_DISK, server, sd, (sd.capacity < ic::DiskCapacity(1000000)) |> unwrap_or(False));
    let arrays = storage |> filter(is_some(storage.ip_address))
        |> exists(ic::STORAGE_DEVICE_SITE, storage, sb, (sb.site_name == "江州总部") |> unwrap_or(False))
        |> exists(ic::STORAGE_DEVICE_HAS_STORAGE_DISK, storage, hd, (hd.total_capacity_mb < ic::DiskCapacity(1000000)) |> unwrap_or(False));
    let all = union_all!(ic::DeviceBase, [servers,arrays]);
    let list = all |> project({id:all.device_id, ip:all.ip});
    list |> order_by(asc(list.id)) |> truncate(110)
};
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
answer tree! { Answer [Table(data=devices), if doubled > 0 && all_small_count >= 0 [p [Lit(value="R001")]] else [p [Lit(value="empty")]]] };
`;
    const program = check(source, integration.checker, {...integration.options});
    const result = resolve(program, {}, {
        contextContractId:integration.options.contextContractId,
        model:integration.executor
    });
    const reference = new DatabaseSync(path, {readOnly:true});
    try {
        const expected = reference.prepare(`
            WITH hq AS (SELECT SITE_ID FROM V_SITE WHERE NAME='江州总部')
            SELECT d.id,d.ipAddress AS ip FROM PhysicalServerView d
            WHERE d.ipAddress IS NOT NULL AND EXISTS (SELECT 1 FROM hq WHERE SITE_ID IN (d.refParentSubnet,d.projectId))
              AND EXISTS (SELECT 1 FROM PhysicalServerDisk x WHERE x.parentResId=d.oriResId AND x.capacity < 1000000)
            UNION ALL
            SELECT d.id,d.ipAddress AS ip FROM HuaweiStorageDevice d
            WHERE d.ipAddress IS NOT NULL AND EXISTS (SELECT 1 FROM hq WHERE SITE_ID IN (d.parentResId,d.projectId))
              AND EXISTS (SELECT 1 FROM SYS_StorageDisk x WHERE x.parentResId=d.id
                AND trim(x.totalCapacity) <> '' AND trim(x.totalCapacity) NOT GLOB '*[^0-9]*'
                AND CAST(x.totalCapacity AS INTEGER) < 1000000)
            ORDER BY id LIMIT 110
        `).all().map(row => ({...row}));
        assert.deepEqual(result.values.devices, expected);
        console.log('devices',expected.length);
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
    await integration.close();
}
