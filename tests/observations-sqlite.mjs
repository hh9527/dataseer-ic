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
        CREATE TABLE EntPonElement(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, refParentSubnet TEXT, classification TEXT, tenantId TEXT);
        INSERT INTO EntNetworkElementView(id, name) VALUES ('a', '甲'), ('both', '冲突');
        INSERT INTO EntPonElement(id, name) VALUES ('b', '乙'), ('both', '冲突');
        CREATE TABLE V_SITE(SITE_ID TEXT PRIMARY KEY, NAME TEXT);
        INSERT INTO V_SITE VALUES ('x', '园区');
        UPDATE EntNetworkElementView SET projectId = 'x', unifiedStatus = 0;
        UPDATE EntPonElement SET projectId = 'x', unifiedStatus = 0;
        CREATE TABLE PhysicalServerView(id TEXT PRIMARY KEY, oriResId TEXT, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, refParentSubnet TEXT);
        INSERT INTO PhysicalServerView(id, name, unifiedStatus,projectId) VALUES ('aa','乙服务器',0,'x'),('bad','离线',1,'x');
        CREATE TABLE HuaweiStorageDevice(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, parentResId TEXT);
        INSERT INTO HuaweiStorageDevice(id,name,unifiedStatus,projectId) VALUES ('s','存储',0,'x'),('f','交换机',0,'x');
        CREATE TABLE NetworkDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,cpuUsage REAL,memUsage REAL);
        INSERT INTO NetworkDeviceKPI(resId,tenantId,ts,cpuUsage) VALUES ('a','t','2026-12-10T09:00:00.000Z',70),('a','t','2026-12-11T09:00:00.000Z',90),
            ('a','t','2026-12-11T10:00:00.000Z',NULL),('missing','t','2026-12-10T09:00:00.000Z',100);
        CREATE TABLE ServerDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,cpuUsage REAL,memUsage REAL);
        INSERT INTO ServerDeviceKPI(resId,tenantId,ts,cpuUsage) VALUES ('aa','t','2026-12-11T09:00:00.000Z',80),('bad','t','2026-12-10T09:00:00.000Z',100);
        CREATE TABLE StorageDeviceKPI(resId TEXT,ts TEXT,cpuusage REAL,memoryusage REAL);
        INSERT INTO StorageDeviceKPI(resId,ts,cpuusage) VALUES ('s','2026-12-11T09:00:00.000Z',65),('f','2026-12-11T09:00:00.000Z',60),
            ('z','2026-12-10T09:00:00.000Z',100);
        CREATE TABLE PonDeviceKPI(resId TEXT,ts TEXT,cpuUsage REAL,memUsage REAL);
        CREATE TABLE EntTerminalElement(resId TEXT PRIMARY KEY, accessDeviceId TEXT, projectId TEXT, siteId TEXT, tenantId TEXT);
        INSERT INTO EntTerminalElement(resId,accessDeviceId) VALUES ('1','a'),('2','a'),('3','b'),('4','b'),('5','both'),('6','missing'),('7',NULL);
    `);
    const integration = await createIntegration({model, database});
    try {
        const run = body => resolve(check(
            'data r=query_remote! {' + body + '};answer tree! {Answer [Table(data=r)]};',
            integration.checker, integration.options), {}, {
            contextContractId: integration.options.contextContractId, model: integration.executor
        }).values.r;
        const access = `
            let t=from(ic::TerminalDevice::SOURCE);
            let g=t |> group_by({target:deny_none({kind:t.access_resource_kind, id:t.access_target_id})});
            let r=g |> project({kind:g.kind, id:g.id, n:count()});
            r |> order_by(desc(r.n),asc(r.id)) |> top(10)`;
        assert.deepEqual(run(access), [
            {kind:{tag:'NetworkDevice'},id:'a',n:2}, {kind:{tag:'PonElement'},id:'b',n:2}
        ]);
        const direct=access.replace('group_by({target:deny_none({kind:t.access_resource_kind, id:t.access_target_id})})',
            'group_by(deny_none({kind:t.access_resource_kind, id:t.access_target_id}))');
        assert.deepEqual(run(direct),run(access));
        assert.throws(()=>run(direct.replace(', id:t.access_target_id','')),/Composite group key/);
        const flat=access.replace('target:deny_none({kind:t.access_resource_kind, id:t.access_target_id})',
            'kind:t.access_resource_kind, id:t.access_target_id');
        assert.throws(()=>run(flat),/Nullable dimension access_target/);
        assert.throws(()=>run(flat.replace(', id:t.access_target_id','')),/Incomplete grouping dimension/);
        const named=access.replace('r |> order_by(desc(r.n),asc(r.id))',
            'let out=r |> lookup_identity(r.id,r.kind,"label"); out |> order_by(asc(out.id))');
        assert.deepEqual(run(named).map(row=>row.label),['甲','乙']);
        const terminalMatch = (left, op) => run(`
            let t=from(ic::TerminalDevice::SOURCE);
            let d=from_union!(ic::DeviceCpuSample,ic::DeviceCpuSample::ALL);
            let devices=d |> project({k:d.resource_kind, key:d.device_id}) |> distinct();
            let refs=${left};
            let hits=refs |> ${op};
            hits |> group_by({}) |> project({n:count()})`)[0].n;
        for(const input of ['t','t |> project({owner:t.access_target_id,kind:t.access_resource_kind})']){
            assert.equal(terminalMatch(input,'filter(exists(devices))'),2);
            assert.equal(terminalMatch(input,'filter(!exists(devices))'),5);
            assert.equal(terminalMatch(input,'connect(deny_none(devices))'),2);
            assert.equal(terminalMatch(input,'connect(allow_none(devices))'),7);
        }
        assert.throws(()=>run(`
            let t=from(ic::TerminalDevice::SOURCE);
            let refs=t |> project({owner:t.access_target_id,kind:t.access_resource_kind});
            let d=from_union!(ic::DeviceCpuSample,ic::DeviceCpuSample::ALL);
            let hits=d |> connect(deny_none(refs));
            hits |> group_by({}) |> project({n:count()})`),/unique right key/);
        for(const key of ['access_target_id','access_resource_kind']){
            const tally=test=>run(`let t=from(ic::TerminalDevice::SOURCE);
                let hits=t |> filter(${test}(t.${key}));
                hits |> group_by({}) |> project({n:count()})`)[0].n;
            assert.equal(tally('is_some'),4);
            assert.equal(tally('is_none'),3);
        }
        const unmatched = run(access.replaceAll('deny_none','allow_none'));
        assert.equal(unmatched.length, 3);
        assert.deepEqual(unmatched[0], {kind:null,id:null,n:3});
        const reasons = run(`
            let t=from(ic::TerminalDevice::SOURCE);
            let g=t |> group_by({flag:t.access_resolution});
            let r=g |> project({flag:g.flag,n:count()});
            r |> order_by(desc(r.n)) |> top(10)`);
        assert.deepEqual(Object.fromEntries(reasons.map(r=>[r.flag.tag,r.n])), {
            Ambiguous:1, Missing:1, Unmatched:1, Resolved:4
        });
        const resolutionTally = predicate => run(`
            let t=from(ic::TerminalDevice::SOURCE);
            let hits=t |> filter(${predicate});
            hits |> group_by({}) |> project({n:count()})`)[0].n;
        for (const [tag, count] of Object.entries({Ambiguous:1, Missing:1, Unmatched:1, Resolved:4})) {
            const member = `ic::ReferenceResolution::${tag}`;
            assert.equal(resolutionTally(`t.access_resolution == ${member}`), count);
            assert.equal(resolutionTally(`${member} != t.access_resolution`), 7 - count);
        }
        const samples = `
            let d=from_union!(ic::DeviceCpuSample,ic::DeviceCpuSample::ALL);
            let candidates=d |> filter((d.site_name == "园区" && d.unified_status == ic::DeviceStatus::Normal) |> unwrap_or(False))
                |> filter(is_some(d.cpu_usage));
            let g=candidates |> group_by({kind:d.resource_kind,id:d.device_id,name:d.name});
            let r=g |> project({kind:g.kind,id:g.id,name:g.name,u:avg(d.cpu_usage)});
            r |> order_by(desc(r.u),asc(r.name)) |> top(10)`;
        assert.deepEqual(run(samples), [
            {kind:{tag:'Server'},id:'aa',name:'乙服务器',u:80},
            {kind:{tag:'NetworkDevice'},id:'a',name:'甲',u:80},
            {kind:{tag:'Storage'},id:'s',name:'存储',u:65},
            {kind:{tag:'Storage'},id:'f',name:'交换机',u:60}
        ]);
        db.exec(`UPDATE ServerDeviceKPI SET memUsage=95;
            INSERT INTO ServerDeviceKPI VALUES ('bad','t','2026-12-12T09:00:00.000Z',90,NULL);
            UPDATE StorageDeviceKPI SET memoryusage=85;`);
        const memory=`
            let d=from_union!(ic::DeviceMemorySample,[ic::ServerKpi::SOURCE,ic::StorageDeviceKpi::SOURCE]);
            let m=d |> project({k:d.resource_kind,id:d.device_id,t:d.ts,u:d.memory_usage});
            let latest=m |> top_per({k:m.k,id:m.id},desc(m.t),1);
            let hot=latest |> filter(deny_none(latest.u>ic::MemoryUtilization(80.0)));
            hot |> order_by(asc(hot.id)) |> truncate(10)`;
        const wide=memory.slice(0,memory.indexOf('let latest='))+`
            let w=m |> wide_per({k:m.k,id:m.id},desc(m.t),2);
            w |> order_by(asc(w.id)) |> top(10)`;
        const wideRows=run(wide);
        assert.deepEqual(wideRows.map(r=>[r.id,r.u_1,r.u_2]),[['aa',95,null],['bad',null,95],['f',85,null],['s',85,null]]);
        assert.ok(wideRows[1].t_1>wideRows[1].t_2);
        assert.equal(wideRows[0].t_2,null);
        const regroupLatest=memory.slice(0,memory.indexOf('let hot='))+'latest |> group_by({}) |> project({n:count()})';
        assert.deepEqual(run(regroupLatest),run(regroupLatest.replace('let latest=m', 'let stage=m').replace('latest |> group_by','let latest=stage |> top_per(stage,desc(stage.t),1); latest |> group_by')));
        assert.deepEqual(run(memory).map(row=>row.id),['aa','f','s']);
        const latestSample=`
            let d=from_union!(ic::DeviceMemorySample,[ic::ServerKpi::SOURCE,ic::StorageDeviceKpi::SOURCE]);
            let latest=d |> top_per({kind:d.resource_kind,id:d.device_id},desc(d.ts),1);
            let hot=latest |> filter(deny_none(d.memory_usage>ic::MemoryUtilization(80.0)));
            let result=hot |> project({id:d.device_id});
            result |> order_by(asc(result.id)) |> truncate(10)`;
        assert.deepEqual(run(latestSample).map(row=>row.id),['aa','f','s']);
        assert.deepEqual(run(latestSample.replace('{kind:d.resource_kind,id:d.device_id}','d')),run(latestSample));
        assert.deepEqual(run(memory.replace('{k:m.k,id:m.id}','m')),run(memory));
        const peaks=samples.slice(0,samples.indexOf('let g='))+`
            let peaks=candidates |> top_per(d,desc(d.cpu_usage),1);
            let result=peaks |> project({kind:d.resource_kind,id:d.device_id});
            result |> order_by(asc(result.id)) |> top(10)`;
        assert.deepEqual(run(peaks).filter(row=>['a','aa'].includes(row.id)).map(row=>row.kind.tag).sort(),['NetworkDevice','Server']);
        const drill = access.replace('r |> order_by(desc(r.n),asc(r.id)) |> top(10)', `
            let best=r |> order_by(desc(r.n),asc(r.id)) |> top(1);
            let d=from_union!(ic::DeviceCpuSample,ic::DeviceCpuSample::ALL);
            let s=d |> filter(is_some(d.cpu_usage))
                |> project({k:d.resource_kind,key:d.device_id,nm:d.name,c:d.cpu_usage,ts:d.ts});
            let z=s |> filter(exists(best));
            z |> order_by(desc(z.c),asc(z.ts)) |> top(1)`);
        assert.deepEqual(run(drill.replace('k:d.resource_kind,','')),run(drill).map(({k,...row})=>row));
        // The largest group has a null identity. It matches no sample.
        assert.deepEqual(run(drill.replace('deny_none({kind:', 'allow_none({kind:')), []);
        const enriched=drill.replace('filter(exists(best))','connect(deny_none(best))');
        const implicit=drill.replace(/\|> project\(\{k:d.resource_kind,key:d.device_id,nm:d.name,c:d.cpu_usage,ts:d.ts\}\)/,'')
            .replace('let z=s |> filter(exists(best));',`let selected=s |> filter(exists(best));
            let z=selected |> project({k:d.resource_kind,key:d.device_id,nm:d.name,c:d.cpu_usage,ts:d.ts});`);
        assert.deepEqual(run(implicit),run(drill));
        const implicitJoin=implicit.replace('filter(exists(best))','connect(deny_none(best))').replace('ts:d.ts}', 'ts:d.ts,kind:best.kind,id:best.id,n:best.n}');
        assert.deepEqual(run(implicitJoin),run(enriched));
        const joinedRow=implicitJoin.replace('n:best.n','n:selected.n').replace('nm:d.name','nm:selected.name');
        assert.deepEqual(run(joinedRow),run(enriched));
        assert.deepEqual(run(joinedRow.replace('let z=selected',
            'let sibling=selected |> project({unused:d.invalid_member}); let z=selected')),run(enriched));
        assert.equal(run(enriched)[0].n,2);
        assert.throws(()=>run(enriched.replace('nm:d.name','n:d.name')), /distinct left and right/);
        assert.equal(run(drill)[0].c,90);
        assert.deepEqual(run(drill.replace('asc(r.id)','desc(r.id)')), []);
        assert.throws(()=>run(samples.replace('ic::DeviceCpuSample::ALL', '[ic::NetworkBoardKpi::SOURCE]')), /concrete member/);
        // The network device crosses each threshold at a different time.
        db.exec(`UPDATE NetworkDeviceKPI SET memUsage=CASE WHEN cpuUsage=70 THEN 95 ELSE 20 END;
            INSERT INTO PonDeviceKPI VALUES ('b','2026-12-11T09:00:00.000Z',91,96);`);
        for (const symbol of ['ic::DeviceCpuSample','ic::DeviceMemorySample']) {
            const joint=run(`let d=from_union!(${symbol},${symbol}::ALL);
                let matches=d |> filter(deny_none(d.cpu_usage>ic::CpuUtilization(80) && d.memory_usage>ic::MemoryUtilization(80)));
                let out=matches |> project({id:d.device_id,cpu:d.cpu_usage,mem:d.memory_usage});
                out |> order_by(asc(out.id)) |> top(10)`);
            assert.deepEqual(joint,[{id:'b',cpu:91,mem:96},{id:'bad',cpu:100,mem:95}]);
        }
        db.exec('DELETE FROM PonDeviceKPI');
        console.log('Polymorphic target uniqueness, ties, empty matches and cross-domain CPU sampling passed');
        db.exec(`ALTER TABLE EntPonElement ADD COLUMN parentOltResId TEXT;
            INSERT INTO EntPonElement(id,classification,parentOltResId) VALUES
                ('olt1','ne.category.olt',NULL),('olt2','ne.category.olt',NULL),
                ('onu1','ne.category.pon.onu','olt1'),('onu2','ne.category.pon.onu','olt1');`);
        const children=`let olt=from(ic::PonDevice::OLT); let onu=from(ic::PonDevice::ONU);
            let expanded=olt |> connect(allow_none(ic::PON_ONU_PARENT_OLT),onu,olt);
            let g=expanded |> group_by(olt);
            let out=g |> project({id:g.id,n:count(onu.id)});
            out |> order_by(asc(out.id)) |> top(10)`;
        assert.deepEqual(run(children),[{id:'olt1',n:2},{id:'olt2',n:0}]);
        const projected=`let parents=from(ic::PonDevice::OLT).as!(olt) |> project({id:olt.id});
            let children=from(ic::PonDevice::ONU).as!(onu) |> project({child:onu.id});
            let out=parents |> connect(allow_none(ic::PON_ONU_PARENT_OLT),children);
            out |> order_by(asc(out.id),asc(out.child)) |> top(10)`;
        assert.deepEqual(run(projected),[{id:'olt1',child:'onu1'},{id:'olt1',child:'onu2'},{id:'olt2',child:null}]);
        assert.deepEqual(run(projected.replace('connect(allow_none(ic::PON_ONU_PARENT_OLT),children)',
            'filter(!exists(ic::PON_ONU_PARENT_OLT,children))').replace(',asc(out.child)','')), [{id:'olt2'}]);
        const rawChild=projected.replace('from(ic::PonDevice::ONU).as!(onu) |> project({child:onu.id})','from(ic::PonDevice::ONU)')
            .replace('let out=parents', 'let matches=parents').replace('out |> order_by',`let out=matches |> project({id:parents.id,child:children.id});
            out |> order_by`);
        assert.deepEqual(run(rawChild),run(projected));
        const rankedSource=`let src=from(ic::PonDevice::OLT);
            let first=src |> order_by(asc(src.id)) |> top(1);
            first |> project({id:first.id})`;
        assert.deepEqual(run(rankedSource),[{id:'olt1'}]);
        assert.deepEqual(run(rankedSource.replace('project({id:first.id})','group_by({}) |> project({n:count()})')),[{n:1}]);
        const inferred=`let parents=from(ic::PonDevice::OLT).as!(olt) |> project({id:olt.id});
            let linked=parents |> connect(allow_none(ic::PON_ONU_PARENT_OLT)).as!(onu);
            let out=linked |> project({id:parents.id, child:onu.id});
            out |> order_by(asc(out.id),asc(out.child)) |> top(10)`;
        assert.deepEqual(run(inferred),run(projected));
        const rankedConnect=inferred.replace(/let parents=.*?;/,'let src=from(ic::PonDevice::OLT); let parents=src |> order_by(asc(src.id)) |> top(1);');
        assert.deepEqual(run(rankedConnect),run(projected).slice(0,2));
        const reconnect=matched=>inferred.replace(/let parents=.*?;/,`
            let src=from(ic::PonDevice::OLT);
            let ids=from(ic::PonDevice::OLT).as!(other) |> project({key:other.id});
            let picked=ids |> order_by(asc(ids.key)) |> top(1);
            let parents=src |> ${matched};`);
        for(const op of ['filter(exists(picked))','connect(deny_none(picked)).as!(hit)']){
            assert.deepEqual(run(reconnect(op)),run(projected).slice(0,2));
        }
        assert.deepEqual(run(reconnect('filter(!exists(picked))')),run(projected).slice(2));
        assert.throws(()=>run(reconnect('connect(allow_none(picked)).as!(hit)')),/多个可用/);
        const qualified=inferred.replace('id:olt.id','parent:olt.id').replace('parents.id, child:onu.id','linked.parent, child:linked.id');
        assert.deepEqual(run(qualified),run(projected));
        const perParent=qualified.replace('let out=linked |> project',`let picks=linked |> top_per(parents,asc(onu.id),1);
            let out=picks |> project`).replace('linked.parent','picks.parent');
        assert.deepEqual(run(perParent),[{id:'olt1',child:'onu1'},{id:'olt2',child:null}]);
        const filtered=perParent.replace('let linked=parents',`let selected=parents |> filter(parents.parent == parents.parent);
            let linked=selected`).replace('top_per(parents','top_per(selected');
        assert.deepEqual(run(filtered),run(perParent));
        assert.throws(()=>run(perParent.replace('top_per(parents','top_per(linked')),/多个身份/);
        assert.throws(()=>run(perParent.replace('top_per(parents','top_per(onu')),/可空/);
        const byParent=`let expanded=from(ic::PonDevice::OLT).as!(olt)
                |> connect(allow_none(ic::PON_ONU_PARENT_OLT)).as!(child);
            let grouped=expanded |> group_by(olt);
            let totals=grouped |> project({parent:grouped.id,n:count(child.id)});
            let parents=totals |> order_by(desc(totals.n)) |> top(1);`;
        const ranked=qualified.replace(/let parents=.*?;/,byParent);
        assert.deepEqual(run(ranked),run(projected).slice(0,2));
        assert.throws(()=>run(ranked.replace('parent:grouped.id','parent:count()')),/完整身份/);
        const renamed=qualified.replace('let linked=parents',`let renamed=parents |> project({other:parents.parent});
            let linked=renamed`).replace('linked.parent','linked.other');
        assert.deepEqual(run(renamed),run(projected));
        const twoSides=projected.replace('allow_none','deny_none').replace('out |> order_by(asc(out.id),asc(out.child))',`
            let ids=out |> project({key:out.child});
            let linked=ids |> connect(deny_none(ic::PON_ONU_PARENT_OLT)).as!(parent);
            let result=linked |> project({id:parent.id,child:linked.key});
            result |> order_by(asc(result.id),asc(result.child))`);
        assert.deepEqual(run(twoSides),run(ranked));
        const repeated=qualified.replace(/let parents=.*?;/,`let expanded=from(ic::PonDevice::ONU).as!(child)
                |> connect(deny_none(ic::PON_ONU_PARENT_OLT)).as!(olt);
            let parents=expanded |> project({parent:olt.id});`);
        assert.deepEqual(run(repeated).map(row=>row.child),['onu1','onu1','onu2','onu2']);
        const recounted=inferred.replace('let out=linked |> project({id:parents.id, child:onu.id});',
            `let grouped=linked |> group_by({id:parents.id});
             let out=grouped |> project({id:grouped.id,n:count(onu.id)});`).replace(',asc(out.child)','');
        assert.deepEqual(run(recounted),run(children));
        const conditional=recounted.replace('count(onu.id)','count_if(present)')
            .replace('let grouped=', 'let present=is_some(onu.id); let grouped=');
        assert.deepEqual(run(conditional),run(children));
        assert.deepEqual(run(conditional.replace('is_some','is_none')), [{id:'olt1',n:0},{id:'olt2',n:1}]);
        const byInput=recounted.replace('group_by({id:parents.id})','group_by(parents)');
        assert.deepEqual(run(byInput),run(children));
        assert.throws(()=>run(byInput.replace('group_by(parents)','group_by(linked)')), /多个身份/);
        assert.throws(()=>run(byInput.replace('group_by(parents)','group_by(onu)')), /可空/);
        assert.deepEqual(run(byInput.replace('id:olt.id','key:olt.id').replace('id:grouped.id','id:grouped.key')),run(children));
        assert.deepEqual(run(recounted.replace('count(onu.id)','count(parents.id)')), [{id:'olt1',n:2},{id:'olt2',n:1}]);
        const duplicated=recounted.replace('as!(olt) |> project',
            'as!(olt) |> connect(deny_none(ic::PON_ONU_PARENT_OLT)).as!(prior) |> project');
        assert.deepEqual(run(duplicated), [{id:'olt1',n:4}]);
        assert.throws(()=>run(inferred.replace('allow_none(ic::PON_ONU_PARENT_OLT)','ic::PON_ONU_PARENT_OLT')), /allow_none/);
        assert.deepEqual(run(children.replace('count(onu.id)','count(olt.id)')), [{id:'olt1',n:2},{id:'olt2',n:1}]);
        db.exec(`INSERT INTO ServerDeviceKPI(resId,tenantId,ts,cpuUsage) VALUES
            ('a','t','2026-12-11T09:00:00.001Z',1),('a','t','2026-12-11T09:00:00.002Z',2),
            ('a','t','2026-12-11T09:00:00.003Z',3),('a','t','2026-12-11T09:00:00.005Z',5),
            ('a','t',NULL,0)`);
        const buckets=`let k=from(ic::ServerKpi::SOURCE);
            let g=k |> group_by({slot:deny_none(fixed_bucket(k.server_kpi_ts_raw,DateTimeUtc("2026-12-11T09:00:00.001Z"),2,2))});
            let totals=g |> project({slot:g.slot,n:count()});
            totals |> order_by(asc(totals.slot))`;
        assert.deepEqual(run(buckets).map(row=>row.n),[2,1]);
        assert.deepEqual(run(buckets.replace('deny_none','allow_none')).map(row=>row.n).sort(),[1,2,5]);
        assert.throws(()=>run(buckets.replace(',2,2)',',0,2)')),/positive integer/);
    } finally {
        await integration.close();
    }
} finally {
    db.close();
    rmSync(directory, {recursive:true, force:true});
}
