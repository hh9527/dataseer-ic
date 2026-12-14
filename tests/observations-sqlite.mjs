import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const [model] = process.argv.slice(2);
assert.ok(model, 'Usage: node tests/observations-sqlite.mjs MODEL_WASM');
const directory = mkdtempSync(join(tmpdir(), 'observations-'));
const database = join(directory, 'fixture.sqlite');
const db = new DatabaseSync(database);
try {
    db.exec(`
        CREATE TABLE EntNetworkElementView(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, refParentSubnet TEXT);
        CREATE TABLE EntPonElement(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, refParentSubnet TEXT, classification TEXT);
        INSERT INTO EntNetworkElementView(id, name) VALUES ('a', '甲'), ('both', '冲突');
        INSERT INTO EntPonElement(id, name) VALUES ('b', '乙'), ('both', '冲突');
        CREATE TABLE V_SITE(SITE_ID TEXT PRIMARY KEY, NAME TEXT);
        INSERT INTO V_SITE VALUES ('x', '园区');
        UPDATE EntNetworkElementView SET projectId = 'x', unifiedStatus = 0;
        UPDATE EntPonElement SET projectId = 'x', unifiedStatus = 0;
        CREATE TABLE PhysicalServerView(id TEXT PRIMARY KEY, oriResId TEXT, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, refParentSubnet TEXT);
        INSERT INTO PhysicalServerView(id, name, unifiedStatus,projectId) VALUES ('a','同键服务器',0,'x'),('bad','离线',1,'x');
        CREATE TABLE HuaweiStorageDevice(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, parentResId TEXT);
        CREATE TABLE FCSwitchDevice(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, parentResId TEXT);
        INSERT INTO HuaweiStorageDevice(id,name,unifiedStatus,projectId) VALUES ('z','冲突存储',0,'x'),('s','存储',0,'x');
        INSERT INTO FCSwitchDevice(id,name,unifiedStatus,projectId) VALUES ('z','冲突 FC',0,'x'),('f','交换机',0,'x');
        CREATE TABLE NetworkDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,cpuUsage REAL);
        INSERT INTO NetworkDeviceKPI VALUES ('a','t','2026-12-10T09:00:00.000Z',70),('a','t','2026-12-11T09:00:00.000Z',90),
            ('a','t','2026-12-11T10:00:00.000Z',NULL),('missing','t','2026-12-10T09:00:00.000Z',100);
        CREATE TABLE ServerDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,cpuUsage REAL);
        INSERT INTO ServerDeviceKPI VALUES ('a','t','2026-12-11T09:00:00.000Z',80),('bad','t','2026-12-10T09:00:00.000Z',100);
        CREATE TABLE StorageDeviceKPI(resId TEXT,ts TEXT,cpuusage REAL);
        INSERT INTO StorageDeviceKPI VALUES ('s','2026-12-11T09:00:00.000Z',65),('f','2026-12-11T09:00:00.000Z',60),
            ('z','2026-12-10T09:00:00.000Z',100);
        CREATE TABLE PonDeviceKPI(resId TEXT,ts TEXT,cpuUsage REAL);
        CREATE TABLE EntTerminalElement(resId TEXT PRIMARY KEY, accessDeviceId TEXT);
        INSERT INTO EntTerminalElement VALUES ('1','a'),('2','a'),('3','b'),('4','b'),('5','both'),('6','missing'),('7',NULL);
    `);
    const integration = await createIntegration({model, database});
    try {
        const run = body => resolve(check(
            'data r=query_remote! {' + body + '};answer tree! {Answer [Table(data=r)]};',
            integration.checker, integration.options), {}, {
            contextContractId: integration.options.contextContractId, model: integration.executor
        }).values.r;
        const access = `
            let t=from(ic::TERMINAL_DEVICE);
            let g=t |> group_by({target:deny_none({kind:t.access_resource_kind, id:t.access_target_id})});
            let r=g |> project({kind:g.kind, id:g.id, n:count()});
            r |> order_by(desc(r.n),asc(r.id)) |> top(10)`;
        assert.deepEqual(run(access), [
            {kind:{tag:'NetworkDevice'},id:'a',n:2}, {kind:{tag:'PonElement'},id:'b',n:2}
        ]);
        const flat=access.replace('target:deny_none({kind:t.access_resource_kind, id:t.access_target_id})',
            'kind:t.access_resource_kind, id:t.access_target_id');
        assert.throws(()=>run(flat),/Nullable dimension access_target/);
        assert.throws(()=>run(flat.replace(', id:t.access_target_id','')),/Incomplete grouping dimension/);
        const named=access.replace('r |> order_by(desc(r.n),asc(r.id))',
            'let out=r |> lookup_identity(r.id,r.kind,"label"); out |> order_by(asc(out.id))');
        assert.deepEqual(run(named).map(row=>row.label),['甲','乙']);
        for(const key of ['access_target_id','access_resource_kind']){
            const tally=test=>run(`let t=from(ic::TERMINAL_DEVICE);
                let hits=t |> filter(${test}(t.${key}));
                hits |> group_by({}) |> project({n:count()})`)[0].n;
            assert.equal(tally('is_some'),4);
            assert.equal(tally('is_none'),3);
        }
        const unmatched = run(access.replaceAll('deny_none','allow_none'));
        assert.equal(unmatched.length, 3);
        assert.deepEqual(unmatched[0], {kind:null,id:null,n:3});
        const reasons = run(`
            let t=from(ic::TERMINAL_DEVICE);
            let g=t |> group_by({flag:t.access_resolution});
            let r=g |> project({flag:g.flag,n:count()});
            r |> order_by(desc(r.n)) |> top(10)`);
        assert.deepEqual(Object.fromEntries(reasons.map(r=>[r.flag.tag,r.n])), {
            Ambiguous:1, Missing:1, Unmatched:1, Resolved:4
        });
        const samples = `
            let d=from_union!(ic::DeviceCpuSample,ic::DeviceCpuSample::ALL);
            let candidates=d |> filter((d.site_name == "园区" && d.unified_status == ic::DeviceStatus::Normal) |> unwrap_or(False))
                |> filter(is_some(d.cpu_usage));
            let g=candidates |> group_by({kind:d.resource_kind,id:d.device_id,name:d.name});
            let r=g |> project({kind:g.kind,id:g.id,name:g.name,u:avg(d.cpu_usage)});
            r |> order_by(desc(r.u),asc(r.name)) |> top(10)`;
        assert.deepEqual(run(samples), [
            {kind:{tag:'Server'},id:'a',name:'同键服务器',u:80},
            {kind:{tag:'NetworkDevice'},id:'a',name:'甲',u:80},
            {kind:{tag:'Storage'},id:'s',name:'存储',u:65},
            {kind:{tag:'FcSwitch'},id:'f',name:'交换机',u:60}
        ]);
        db.exec(`ALTER TABLE ServerDeviceKPI ADD COLUMN memUsage REAL;
            UPDATE ServerDeviceKPI SET memUsage=95;
            INSERT INTO ServerDeviceKPI VALUES ('bad','t','2026-12-12T09:00:00.000Z',90,NULL);
            ALTER TABLE StorageDeviceKPI ADD COLUMN memoryusage REAL;
            UPDATE StorageDeviceKPI SET memoryusage=85;`);
        const memory=`
            let d=from_union!(ic::DeviceMemorySample,[ic::SERVER_KPI,ic::STORAGE_DEVICE_KPI]);
            let m=d |> project({k:d.resource_kind,id:d.device_id,t:d.ts,u:d.memory_usage});
            let latest=m |> top_per({k:m.k,id:m.id},desc(m.t),1);
            let hot=latest |> filter(deny_none(latest.u>ic::MemoryUtilization(80.0)));
            hot |> order_by(asc(hot.id)) |> truncate(10)`;
        assert.deepEqual(run(memory).map(row=>row.id),['a','f','s']);
        const latestSample=`
            let d=from_union!(ic::DeviceMemorySample,[ic::SERVER_KPI,ic::STORAGE_DEVICE_KPI]);
            let latest=d |> top_per({kind:d.resource_kind,id:d.device_id},desc(d.ts),1);
            let hot=latest |> filter(deny_none(d.memory_usage>ic::MemoryUtilization(80.0)));
            let result=hot |> project({id:d.device_id});
            result |> order_by(asc(result.id)) |> truncate(10)`;
        assert.deepEqual(run(latestSample).map(row=>row.id),['a','f','s']);
        const drill = access.replace('r |> order_by(desc(r.n),asc(r.id)) |> top(10)', `
            let best=r |> order_by(desc(r.n),asc(r.id)) |> top(1);
            let d=from_union!(ic::DeviceCpuSample,ic::DeviceCpuSample::ALL);
            let s=d |> filter(is_some(d.cpu_usage))
                |> project({k:d.resource_kind,key:d.device_id,nm:d.name,c:d.cpu_usage,ts:d.ts});
            let z=s |> semi_join(best,s.key==best.id && s.k==best.kind);
            z |> order_by(desc(z.c),asc(z.ts)) |> top(1)`);
        assert.equal(run(drill)[0].c,90);
        assert.deepEqual(run(drill.replace('asc(r.id)','desc(r.id)')), []);
        assert.throws(()=>run(samples.replace('ic::DeviceCpuSample::ALL', '[ic::NETWORK_BOARD_KPI]')), /concrete member/);
        console.log('Polymorphic target uniqueness, ties, empty matches and cross-domain CPU sampling passed');
        db.exec(`ALTER TABLE EntPonElement ADD COLUMN parentOltResId TEXT;
            INSERT INTO EntPonElement(id,classification,parentOltResId) VALUES
                ('olt1','ne.category.olt',NULL),('olt2','ne.category.olt',NULL),
                ('onu1','ne.category.pon.onu','olt1'),('onu2','ne.category.pon.onu','olt1');`);
        const children=`let olt=from(ic::PON_OLT); let onu=from(ic::PON_ONU);
            let expanded=olt |> connect(allow_none(ic::PON_ONU_PARENT_OLT),onu,olt);
            let g=expanded |> group_by(olt);
            let out=g |> project({id:g.id,n:count(onu.id)});
            out |> order_by(asc(out.id)) |> top(10)`;
        assert.deepEqual(run(children),[{id:'olt1',n:2},{id:'olt2',n:0}]);
        assert.throws(()=>run(children.replace('count(onu.id)','count(olt.id)')),/展开|multiplying/);
    } finally {
        await integration.close();
    }
} finally {
    db.close();
    rmSync(directory, {recursive:true, force:true});
}
