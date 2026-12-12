import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const model = process.argv[2];
assert.ok(model, 'Usage: node tests/typed-expression-sqlite.mjs MODEL_WASM');
const directory = mkdtempSync(join(tmpdir(), 'typed-expr-'));
const database = join(directory, 'fixture.sqlite');
try {
    const db = new DatabaseSync(database);
    db.exec(`
        CREATE TABLE SYS_StorageDisk(id TEXT, diskId TEXT, unifiedHealthStatus TEXT, vendor TEXT, tenantId TEXT, name TEXT, description TEXT, virtualDisk TEXT, parentResId TEXT, devRole TEXT, bomId TEXT, barCode TEXT, role TEXT, totalCapacity TEXT, remainLife TEXT, wearRate TEXT, speed TEXT, sn TEXT, firmware TEXT, slotNumber TEXT, projectId TEXT, logicalType TEXT, diskType TEXT);
        INSERT INTO SYS_StorageDisk(id,totalCapacity) VALUES ('a','00042'),('b','-1'),('c','9223372036854775808'),
            ('d','123' || char(0) || 'bad'),('e','１２'),('f',NULL),('g','0'),('h','45MB');
        CREATE TABLE V_SITE(CREATE_TIME INTEGER);
        INSERT INTO V_SITE VALUES (900),(1200),(NULL);
        CREATE TABLE EntPonElement(id TEXT, name TEXT, classification TEXT, ipAddress TEXT, manufactureDate TEXT, alias TEXT, projectId TEXT, unifiedStatus INTEGER, manufacturer TEXT, parentOltResId TEXT, tenantId TEXT, productName TEXT, refParentSubnet TEXT);
        INSERT INTO EntPonElement(id,name,classification,ipAddress,manufactureDate) VALUES
            ('a','A','ne.category.olt','10.0.0.1','2025-03-01'),
            ('b','B','ne.category.pon.onu',NULL,NULL),
            ('c','C',NULL,'192.0.2.1','2024-09-01');
        CREATE TABLE PonDeviceKPI(resId TEXT, parentId TEXT, ts TEXT, nePingRespTime REAL, neContrlableRate REAL, cpuUsage REAL, memUsage REAL);
        INSERT INTO PonDeviceKPI(resId,parentId,ts) VALUES
            ('a','a','2026-01-01T01:00:00.000Z'),
            ('c','c','2026-01-02T01:00:00.000Z');
    `);
    db.close();
    const {checker, executor, options, close} = await createIntegration({model, database});
    try {
        const run = body => {
            const source = 'data r=query_remote! {\n' + body + '\n};answer tree! {Answer [Table(data=r)]};';
            const checked = check(source, checker, options);
            return resolve(checked, {}, {contextContractId: options.contextContractId, model: executor}).values.r;
        };
        const subnet = `let o=from(ic::PON_DEVICE);
let k=from(ic::PON_DEVICE_KPI);
k |> exists(ic::PON_DEVICE_HAS_KPI, o, k, in_subnet(o.ip_address, "10.0.0.0/8") |> unwrap_or(False))
|> group_by({}) |> project({n:count()})`;
        assert.throws(() => run(subnet), /L4:53: in_subnet requires an IPv4 dimension.*ip_address \(String\).*ip_address_ipv4\s+表达式：o.ip_address/);
        assert.throws(() => run(subnet.replace('o.ip_address', 'o.pon_name')),
            /L4:53: in_subnet requires an IPv4 dimension.*pon_name \(String\)\s+表达式：o.pon_name/);
        assert.deepEqual(run(subnet.replace('o.ip_address', 'o.ip_address_ipv4')), [{n:1}]);
        const disks = 'let d=from(ic::STORAGE_DISK);';
        const capacity = disks + 'let rows=d |> project({id:d.storage_disk_id, capacity:d.total_capacity_mb}); rows |> order_by(asc(rows.id)) |> top(8)';
        assert.deepEqual(run(capacity).map(row => row.capacity), [42,null,null,null,null,null,0,null]);
        assert.deepEqual(run(disks + 'd |> filter((d.total_capacity_mb > ic::DiskCapacity(10)) |> unwrap_or(False)) |> group_by({}) |> project({n:count()})'), [{n:1}]);
        const extrema = (dataset, member) => run(`let k=from(ic::${dataset});
            k |> group_by({}) |> project({lo:min(k.${member}),hi:max(k.${member})})`);
        assert.deepEqual(extrema('PON_DEVICE_KPI','ts'), [{lo:'2026-01-01T01:00:00.000Z',hi:'2026-01-02T01:00:00.000Z'}]);
        assert.deepEqual(extrema('PON_DEVICE','manufacture_date'), [{lo:'2024-09-01',hi:'2025-03-01'}]);
        assert.deepEqual(extrema('SITE','create_time'), [{lo:900,hi:1200}]);
        assert.throws(() => extrema('SITE','site_id'), /min requires Min/);

        const from = 'let d=from(ic::PON_DEVICE);';
        const partition = `let a=from(ic::PON_DEVICE);
let b=from(ic::PON_DEVICE);
let details=a |> project({device:a.pon_id});
let ranked0=b |> group_by(b) |> project({ranked_device:b.pon_id,n:count()});
let ranked=ranked0 |> order_by(asc(ranked0.ranked_device)) |> top(5);
let joined=details |> left_join(ranked,details.device == ranked.ranked_device);
let matched=joined |> filter(is_some(joined.ranked_device));
matched |> truncate_per({device:matched.device},asc(matched.device),4)
  |> order_by(asc(matched.device)) |> top(20)`;
        const unfiltered = partition.replace('joined |> filter(is_some(joined.ranked_device))','joined');
        for (const query of [partition,unfiltered.replace('left_join','semi_join')]) {
            assert.equal(run(query).length, 3);
            assert.throws(() => run(query.replace('top(20)','top(19)')), /truncate_per requires a final limit.*20/);
        }
        for (const query of [unfiltered, unfiltered.replace('left_join','anti_join'),
            partition.replace('is_some(joined.ranked_device)','is_some(joined.ranked_device) || is_none(joined.ranked_device)')]) {
            assert.throws(() => run(query), /truncate_per requires a proven partition count bound/);
        }
        const leaf = `let d=from(ic::PON_DEVICE);
let rows=d |> project({id:d.pon_id,kind:d.pon_class});
rows |> truncate_per({kind:rows.kind},asc(rows.id),1)
 |> order_by(asc(rows.id)) |> top(4)`;
        assert.equal(run(leaf).length, 3);
        assert.throws(() => run(leaf.replace('top(4)','top(3)')), /truncate_per requires a final limit.*4/);
        assert.throws(() => run(leaf.replace('kind:rows.kind','id:rows.id')), /partition count bound/);
        const conditional = 'case_when(is_some(d.ip_address),d.ip_address,d.pon_name)';
        const select = expr => run(from+`let x=d |> project({v:${expr}}); x |> order_by(asc(x.v)) |> top(5)`);
        assert.deepEqual(select(conditional), [{v:'10.0.0.1'},{v:'192.0.2.1'},{v:'B'}]);
        assert.throws(() => select(conditional.replace('d.pon_name','1')), /case_when branches/);
        const grouped = from+`
            let p=d |> project({type:d.pon_class});
            let g=p |> group_by({cat:allow_none(case_when((p.type == ic::PonClass::Olt) |> unwrap_or(False),ic::PonClass::Onu,p.type))});
            let x=g |> project({c:g.cat,n:count()});
            x |> order_by(desc(x.n))`;
        assert.deepEqual(run(grouped), [{c:{tag:'Onu'},n:2},{c:null,n:1}]);
        assert.deepEqual(run(grouped.replace('allow_none','deny_none')), [{c:{tag:'Onu'},n:2}]);
        assert.throws(() => run(grouped.replace(' |> unwrap_or(False)','')), /case_when condition requires a nonnullable Bool/);
        assert.throws(() => run(grouped.replace('d |> project','d |> filter(is_some(d.pon_class)) |> project')
            .replace(' |> unwrap_or(False)','')), /case_when condition requires a nonnullable Bool/);
        assert.deepEqual(run(from+'d |> group_by({}) |> project({label:case_when(count() > 0, "yes", "no")})'), [{label:'yes'}]);
    } finally { await close(); }
} finally { rmSync(directory, {recursive:true,force:true}); }
console.log('Typed scalar expressions, explicit null policies, time extrema and nested source spans passed');
