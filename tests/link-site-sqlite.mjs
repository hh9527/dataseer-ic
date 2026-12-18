import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

import {routePoints} from '../vendors/dari/packages/dari-model/src/point-navigation.ts';
import {readPoints} from '../vendors/dari/packages/dari-model/src/point-knowledge.ts';
import {renderInfo} from '../vendors/dari/packages/dari-model/src/info-receipt.ts';

const [model] = process.argv.slice(2);
assert.ok(model, 'Usage: node tests/link-site-sqlite.mjs MODEL_WASM');
const directory = mkdtempSync(join(tmpdir(), 'link-site-'));
const path = join(directory, 'fixture.sqlite');
const db = new DatabaseSync(path);
try {
    db.exec(`
        CREATE TABLE V_SITE(SITE_ID TEXT PRIMARY KEY, NAME TEXT);
        INSERT INTO V_SITE VALUES ('a','同名'),('b','同名'),('c','其他');
        CREATE TABLE EntNetworkElementView(id TEXT, projectId TEXT, refParentSubnet TEXT);
        INSERT INTO EntNetworkElementView VALUES ('n1','a',NULL),('n2','a',NULL);
        CREATE TABLE PhysicalServerView(id TEXT, projectId TEXT, refParentSubnet TEXT);
        INSERT INTO PhysicalServerView VALUES ('sv',NULL,'b');
        CREATE TABLE EntPonElement(id TEXT, projectId TEXT, refParentSubnet TEXT);
        INSERT INTO EntPonElement VALUES ('pon','a',NULL);
        CREATE TABLE HuaweiStorageDevice(id TEXT, projectId TEXT, parentResId TEXT, deviceType TEXT);
        INSERT INTO HuaweiStorageDevice VALUES ('disk',NULL,'c',NULL),('fc','c',NULL,'fcswitch');
        ALTER TABLE EntPonElement ADD COLUMN classification TEXT;
        UPDATE EntPonElement SET classification='ne.category.olt';
        INSERT INTO EntPonElement(id,classification) VALUES ('onu','ne.category.pon.onu'),('spl','ne.category.pon.spl');
        CREATE TABLE EntCollaborationElement(id TEXT);
        INSERT INTO EntCollaborationElement VALUES ('other');
        CREATE TABLE EnterprisePhysicalLink(id TEXT PRIMARY KEY, name TEXT, aNeResId TEXT, zNeResId TEXT, linkStatus INTEGER);
        INSERT INTO EnterprisePhysicalLink VALUES
          ('same','shared','n1','n2',2),
          ('cross','shared','n1','sv',4),
          ('pon','shared','pon','n2',3),
          ('fc','shared','fc','disk',2),
          ('one','shared','missing','sv',2),
          ('none','shared',NULL,'missing',2),
          ('healthy','shared','fc','n1',0),
          ('unknown','shared','fc','sv',1),
          ('null','shared','n2','pon',NULL);
    `);
    for(const table of ['EntNetworkElementView','PhysicalServerView','HuaweiStorageDevice','EntPonElement']){
        db.exec(`ALTER TABLE ${table} ADD COLUMN tenantId TEXT DEFAULT 'alarm-tenant';
            ALTER TABLE ${table} ADD COLUMN sn TEXT;`);
    }
    db.exec(`UPDATE PhysicalServerView SET sn='fallback';
        CREATE TABLE T_CURRENT_ALARM(CSN INTEGER,MEDN TEXT,TENANTID TEXT,MECATEGORY TEXT);
        INSERT INTO T_CURRENT_ALARM VALUES(1,'n1','alarm-tenant','NetworkElement'),(2,'fallback','alarm-tenant','PhysicalServer'),
        (3,'fc','alarm-tenant','FCSwitchDevice'),(4,'disk','alarm-tenant','HuaweiStorageDevice'),(5,'pon','alarm-tenant','EntPonElement'),
        (6,'n1','other','NetworkElement');`);
    const integration = await createIntegration({ model, database: path });
    try {
        const source = `data rows=query_remote! {
            let l=from(ic::PhysicalLink::SOURCE);
            let s=from(ic::Site::SOURCE);
            let j=l
                |> filter(deny_none(l.physical_link_status in [ic::PhysicalLinkStatus::Fault,ic::PhysicalLinkStatus::Offline]))
                |> connect(deny_none(ic::PHYSICAL_LINK_ENDPOINT_SITE),l,s);
            let g=j |> group_by(s);
            let out=g |> project({id:s.site_id,name:s.site_name,n:count_distinct(l.physical_link_id)});
            out |> order_by(asc(out.id)) |> top(100)
        };answer tree! {Answer [Table(data=rows)]};`;
        const compile = text => check(text, integration.checker, integration.options);
        const run = text => resolve(compile(text),{}, {
            model:integration.executor, contextContractId:integration.options.contextContractId
        }).values.rows;
        const alarmSites=source.replace('PHYSICAL_LINK_ENDPOINT_SITE','ALARM_MAIN_DEVICE_SITE')
            .replace('PhysicalLink::SOURCE','CurrentAlarm::SOURCE').replace('physical_link_id','alarm_csn')
            .replace(/.*filter\(deny_none.*\n/,'');
        assert.deepEqual(run(alarmSites).map(r=>[r.id,r.n]),[['a',2],['b',1],['c',2]]);

        assert.deepEqual(run(source), [
            {id:'a',name:'同名',n:3}, {id:'b',name:'同名',n:2}, {id:'c',name:'其他',n:1}
        ]);
        const direct=source.replace('let s=', 'let d=from(ic::NetworkDevice::SOURCE); let s=')
            .replace('connect(deny_none(ic::PHYSICAL_LINK_ENDPOINT_SITE),l,s)',
                'connect(deny_none(ic::PHYSICAL_LINK_ATTACHED_DEVICE),l,d) |> connect(deny_none(ic::NETWORK_DEVICE_LOCATED_AT_SITE),d,s)');
        assert.deepEqual(run(direct), [{id:'a',name:'同名',n:3}]);
        for(const query of [direct,source]){
            // All links share one label, including links with different identities.
            const labels=run(query.replace('count_distinct(l.physical_link_id)','count_distinct(l.physical_link_name)'));
            assert.deepEqual(labels.map(row=>row.n),query===direct?[1]:[1,1,1]);
            const rows=run(query.replace('count_distinct(l.physical_link_id)','count()'));
            assert.deepEqual(rows.map(row=>row.n),query===direct?[4]:[5,2,2]);
            const mixed=run(query.replace('n:count_distinct(l.physical_link_id)','n:count_distinct(l.physical_link_id),m:count()'));
            assert.deepEqual(mixed.map(row=>row.m),rows.map(row=>row.n));
        }
        // Alignment reads the published device attributes. Complete only the
        // isolated fixture tables using the versioned physical column names.
        const contract=JSON.parse(readFileSync(new URL('../vendors/lab-ontology/icloud_model/data/generation-contract.json',import.meta.url)));
        for(const {table,fields} of contract.model.datasets){
            const names=new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(c=>c.name));
            if(!names.size)continue;
            for(const {column} of fields)if(column&&!names.has(column)){
                db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" TEXT`);
                names.add(column);
            }
        }
        const alarmCount = (body, deviceKeys='kind:d.resource_kind, key:d.device_id') => run(`
          data rows=query_remote! {
            let a=from(ic::CurrentAlarm::SOURCE);
            let d=from_union!(ic::AbstractDevice,[ic::NetworkDevice::SOURCE,ic::ServerDevice::SOURCE]);
            let devices=d |> project({${deviceKeys}});
            ${body}
            matched |> group_by({}) |> project({n:count()})
          };answer tree! {Answer [Table(data=rows)]};`)[0].n;
        // Device ID, serial fallback and an identical ID in the wrong tenant.
        const matchDevices='let matched=a |> filter(exists(devices));';
        assert.equal(alarmCount(matchDevices),2);
        assert.equal(alarmCount(`
            let joined=d |> connect(allow_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(event);
            let grouped=joined |> group_by(d);
            let matched=grouped |> project({id:grouped.device_id,n:count_distinct(event.alarm_csn)});
        `),3);
        assert.equal(alarmCount(matchDevices.replace('exists(', '!exists(')),4);
        assert.equal(alarmCount(matchDevices,'key:d.device_id'),2);
        for(const op of ['filter(exists(devices))','connect(deny_none(devices))']){
            assert.equal(alarmCount(`let matched=a |> ${op};`),2);
            assert.equal(alarmCount(`let g=a |> group_by({owner:deny_none(a.main_device_id)});
                let refs=g |> project({id:g.owner,n:count()});
                let matched=refs |> ${op};`, 'key:d.device_id'),2);
            assert.equal(alarmCount(`let refs=a |> project({tag:a.reported_resource_kind, owner:deny_none(a.main_device_id)});
                let matched=refs |> ${op};`),2);
            assert.equal(alarmCount(`let g=a |> group_by(deny_none({tag:a.reported_resource_kind,owner:a.main_device_id}));
                let refs=g |> project({k:g.tag,id:g.owner,n:count()});
                let matched=refs |> ${op};`),2);
        }
        assert.equal(alarmCount('let matched=a |> connect(allow_none(devices));'),6);
        assert.equal(alarmCount('let matched=a |> filter(exists(ic::DEVICE_HAS_MAIN_ALARM,d,a,d.resource_kind != ic::ResourceKind::Storage));'),2);
        db.exec(`INSERT INTO T_CURRENT_ALARM(CSN,MEDN,TENANTID,MECATEGORY) VALUES
            (7,'n1','alarm-tenant','system'),(8,'n1','alarm-tenant','SystemService')`);
        assert.deepEqual(run(`data rows=query_remote! {
            let a=from(ic::CurrentAlarm::SOURCE);
            let systems=a |> filter(deny_none(a.reported_resource_kind == ic::ResourceKind::System));
            let g=systems |> group_by({kind:deny_none(a.reported_resource_kind)});
            g |> project({kind:g.kind,n:count(),matched:count(a.main_device_id)})
        };answer tree! {Answer [Table(data=rows)]};`),[{kind:{tag:'System'},n:2,matched:0}]);
        db.exec('DELETE FROM T_CURRENT_ALARM WHERE CSN IN (7,8)');
        const atSite=`let site=from(ic::Site::SOURCE);
            let matched=a |> filter(exists(ic::DEVICE_HAS_MAIN_ALARM,d,a,
                exists(ic::DEVICE_BELONGS_TO_SITE,d,site,deny_none(site.site_name=="同名"))));`;
        assert.equal(alarmCount(atSite),2);
        assert.equal(alarmCount(atSite.replace('同名','其他')),0);
        // Two events point to one device. Reordering and internal projections
        // must preserve both occurrences and exclude the other tenant's event.
        db.exec(`INSERT INTO T_CURRENT_ALARM(CSN,MEDN,TENANTID,MECATEGORY)
            VALUES(7,'n1','alarm-tenant','NetworkElement')`);
        const perDevice = `data rows=query_remote! {
            let d=from_union!(ic::AbstractDevice,ic::AbstractDevice::ALL);
            let joined=d |> connect(allow_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(event);
            let g=joined |> group_by(d);
            let out=g |> project({id:g.device_id,n:count(event.alarm_csn)});
            out |> order_by(asc(out.id)) |> top(50)
        };answer tree! {Answer [Table(data=rows)]};`;
        const totals = run(perDevice);
        assert.equal(totals.find(row=>row.id==='n1').n,2);
        assert.equal(totals.find(row=>row.id==='n2').n,0);
        const byKind=run(perDevice.replace('group_by(d)','group_by(d.resource_kind)')
            .replace('id:g.device_id','id:g.resource_kind'));
        assert.equal(byKind.reduce((sum,row)=>sum+row.n,0),totals.reduce((sum,row)=>sum+row.n,0));
        const allRows=run(perDevice.replace('count(event.alarm_csn)','count()'));
        assert.equal(allRows.find(row=>row.id==='n1').n,2);
        assert.equal(allRows.find(row=>row.id==='n2').n,1);
        const reversed = perDevice.replace(/let d=from_union!.*\n.*as!\(event\);/,
            `let a=from(ic::CurrentAlarm::SOURCE);
            let joined=a |> connect(deny_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(d);`)
            .replace('count(event.alarm_csn)','count()');
        assert.deepEqual(run(reversed),totals.filter(row=>row.n>0));
        const events = (body, key='a.alarm_csn') => run(`
          data rows=query_remote! {
            let a=from(ic::CurrentAlarm::SOURCE);
            let d=from_union!(ic::AbstractDevice,[ic::NetworkDevice::SOURCE,ic::ServerDevice::SOURCE]);
            ${body}
            let rows=matched |> project({csn:${key}});
            rows |> order_by(asc(rows.csn)) |> top(20)
          };answer tree! {Answer [Table(data=rows)]};`).map(row=>row.csn);
        for(const stage of ['', ' |> order_by(asc(a.alarm_csn)) |> top(10)', ' |> top_per(a,asc(a.alarm_csn),1)']){
            const input=`let x=a${stage};`;
            for(const op of ['filter(exists(d))','connect(deny_none(d))','filter(exists(ic::DEVICE_HAS_MAIN_ALARM,d))']){
                assert.deepEqual(events(`${input} let matched=x |> ${op};`),[1,2,7]);
            }
            const joined=`let j=a |> connect(deny_none(ic::ALARM_MAIN_NETWORK_DEVICE)).as!(b);
                let x=j${stage}; let alarms=from(ic::CurrentAlarm::SOURCE); let network=from(ic::NetworkDevice::SOURCE);`;
            for(const target of ['alarms','d','network']){
                assert.deepEqual(events(`${joined} let matched=x |> filter(exists(${target}));`),[1,7]);
            }
            const reverse=`${input} let matched=x |> connect(deny_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(device);`;
            assert.deepEqual(events(reverse),[1,2,3,4,5,7]);
        }
        // Event 6 has no matching tenant. Joining first would pull event 7
        // into the first six matches, changing the selected population.
        const firstSix='let x=a |> order_by(asc(a.alarm_csn)) |> top(6);';
        assert.deepEqual(events(`${firstSix} let matched=x |> connect(deny_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(device);`),[1,2,3,4,5]);
        assert.deepEqual(events(`${firstSix} let matched=x |> connect(allow_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(device);`),[1,2,3,4,5,6]);
        assert.deepEqual(events(`${firstSix} let matched=x |> filter(!exists(ic::DEVICE_HAS_MAIN_ALARM,d));`),[3,4,5,6]);
        for(const devices of ['d','d |> order_by(asc(d.device_id)) |> top(10)',
            'd |> project({id:d.device_id,kind:d.resource_kind})']){
            assert.deepEqual(events(`let x=${devices};
                let matched=x |> connect(deny_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(event);`,'event.alarm_csn'),[1,2,7]);
        }
        db.exec('DELETE FROM T_CURRENT_ALARM WHERE CSN=7');
        db.exec(`INSERT INTO EnterprisePhysicalLink(id,name,aNeResId,zNeResId,linkStatus) VALUES
            ('olt-onu','pon','pon','onu',2),('non-device','other','spl','other',2),
            ('loop','loop','n1','n1',2),('missing-status','none','unknown',NULL,NULL);
            INSERT INTO EntNetworkElementView(id) VALUES ('unknown');`);
        // A and Z may satisfy separate conditions. Both must hold for the same device.
        db.exec(`CREATE TABLE V_TENANT(REL_TENANT_ID TEXT, TENANT_NAME TEXT);
          INSERT INTO V_TENANT VALUES ('t','target');
          UPDATE EntNetworkElementView SET tenantId='t' WHERE id='n1';
          UPDATE EntNetworkElementView SET neOsVersion='V' WHERE id='n2';`);
        const nested=`data rows=query_remote! {
          let l=from(ic::PhysicalLink::SOURCE); let d=from(ic::NetworkDevice::SOURCE); let t=from(ic::Tenant::SOURCE);
          let hits=l |> filter(exists(ic::PHYSICAL_LINK_ATTACHED_DEVICE,l,d,
            deny_none(d.ne_os_version=="V") && exists(ic::NETWORK_DEVICE_BELONGS_TO_TENANT,d,t,deny_none(t.tenant_name=="target"))));
          let g=hits |> group_by({}); g |> project({n:count()})
        };answer tree! {Answer [Table(data=rows,spec={columns:[$.n]})]};`;
        assert.deepEqual(run(nested),[{n:0}]);
        db.exec("UPDATE EntNetworkElementView SET tenantId='t' WHERE id='n2'");
        assert.deepEqual(run(nested),[{n:3}]);
        const byIdentity=`data rows=query_remote! {let d=from(ic::NetworkDevice::SOURCE); let g=d |> group_by({owner:d}); let r=g |> project({id:g.owner,n:count()}); r |> order_by(asc(r.id)) |> top(10)};answer tree! {Answer [Table(data=rows)]};`;
        assert.deepEqual(run(byIdentity),run(byIdentity.replace("id:g.owner","id:g.owner.id")));
        const graph={datasets:{physical_link:{},current_alarm:{}},relations:{},types:{},tools:{},items:[],
            abstractDatasetUnions:integration.checker.abstractDatasetUnions};
        const alarmRoute=routePoints(graph,{from:'datasets/current_alarm',to:'ic::AbstractDevice::ALL'}).paths[0];
        assert.deepEqual(alarmRoute.edges.map(edge=>edge.relation),['ic::DEVICE_HAS_MAIN_ALARM']);
        for(const id of ['datasets/current_alarm','ic::AbstractDevice::ALL','ic::DEVICE_HAS_MAIN_ALARM']){
            assert.match(renderInfo({}, {data:readPoints(graph,{ids:[id]})})[0].text,/ic::DEVICE_HAS_MAIN_ALARM/);
        }
        const route=routePoints(graph,{from:'datasets/physical_link',to:'ic::AbstractDevice::ALL'}).paths[0];
        assert.equal(route.edges.length,1);
        assert.equal(route.edges[0].relation,'ic::DEVICE_ATTACHED_LINK');
        assert.deepEqual(route.edges[0].cardinality,{from:'Many0',to:'Many0'});
        const devices='ic::AbstractDevice::ALL';
        const sameType=routePoints(graph,{from:devices,to:devices});
        assert.ok(sameType.paths.some(path=>path.nodes[1]==='datasets/physical_link' &&
            path.edges.length===2 && path.edges.every(edge=>edge.relation==='ic::DEVICE_ATTACHED_LINK')));
        const info=renderInfo({}, {data:readPoints(graph,{ids:['ic::DEVICE_ATTACHED_LINK']})})[0].text;
        assert.match(info,/两端设备/);
        assert.match(info,/connect\(deny_none\(ic::DEVICE_ATTACHED_LINK\)/);
        const endpoints=`data rows=query_remote! {
            let d=from_union!(ic::AbstractDevice,ic::AbstractDevice::ALL);
            let l=from(ic::PhysicalLink::SOURCE);
            let n=from(ic::NetworkDevice::SOURCE);
            let hits=d |> filter(exists(ic::DEVICE_ATTACHED_LINK,d,l,
                exists(ic::PHYSICAL_LINK_ATTACHED_DEVICE,l,n,deny_none(n.ne_os_version=="V"))));
            let rows=hits |> project({id:d.device_id});
            rows |> order_by(asc(rows.id)) |> top(100)
        };answer tree! {Answer [Table(data=rows)]};`;
        assert.deepEqual(run(endpoints).map(row=>row.id),['n1','n2','pon']);
        const expanded=endpoints.replace(/let hits=[^;]+;/,
            'let hits=l |> connect(deny_none(ic::DEVICE_ATTACHED_LINK),d,l);');
        const groupedLinks=expanded.replace('hits |> project({id:d.device_id})',
            'hits |> group_by(d) |> project({id:d.device_id,n:count_distinct(l.physical_link_id)})');
        assert.equal(run(groupedLinks).find(row=>row.id==='n1').n,4);
        const inferred=groupedLinks.replace(/let d=from_union![^;]+;/,'')
            .replace('ic::DEVICE_ATTACHED_LINK),d,l)','ic::DEVICE_ATTACHED_LINK)).as!(d)');
        assert.deepEqual(run(inferred),run(groupedLinks));
        const chain=inferred.replace(/let l=from[^;]+;\s*let n=from[^;]+;\s*let hits=l/,
            `let hits=from(ic::NetworkDevice::SOURCE).as!(local)
                |> filter(deny_none(local.ne_os_version=="V"))
                |> connect(deny_none(ic::DEVICE_ATTACHED_LINK)).as!(l)`);
        assert.deepEqual(run(chain).map(row=>row.id),['n1','n2','pon']);
        const across=`data rows=query_remote! {
            let src=from_union!(ic::AbstractDevice,ic::AbstractDevice::ALL);
            let local=src |> filter(src.resource_kind==ic::ResourceKind::NetworkDevice);
            let links=local |> connect(deny_none(ic::DEVICE_ATTACHED_LINK)).as!(link);
            let peers=links |> connect(deny_none(ic::DEVICE_ATTACHED_LINK)).as!(peer);
            let others=peers |> filter(src.resource_kind!=peer.resource_kind || src.device_id!=peer.device_id);
            let grouped=others |> group_by(peer);
            let result=grouped |> project({id:grouped.device_id});
            result |> order_by(asc(result.id)) |> top(100)
        };answer tree! {Answer [Table(data=rows)]};`;
        assert.deepEqual(run(across).map(row=>row.id),['fc','n1','n2','pon','sv']);
        const peerRows=run(across.replace('id:grouped.device_id','id:grouped.device_id,n:count()'));
        db.exec("UPDATE EntNetworkElementView SET name='local' WHERE id='n1'");
        const byName=across.replace('src.resource_kind==ic::ResourceKind::NetworkDevice',
            'contains(src.name,"loc")');
        assert.deepEqual(run(byName).map(row=>row.id),['fc','n2','sv']);
        const details=across.replace('let grouped=others |> group_by(peer);',
            `let pairs=others |> project({id:peer.device_id,kind:peer.resource_kind,link_id:link.physical_link_id});
             let grouped=pairs |> group_by({device_id:pairs.id,kind:pairs.kind});`)
            .replace('id:grouped.device_id','id:grouped.device_id,kind:grouped.kind,n:count_distinct(pairs.link_id)')
            .replace('asc(result.id)','asc(result.kind),asc(result.id)');
        assert.deepEqual(peerRows,run(details.replace('count_distinct(pairs.link_id)','count()')).map(({id,n})=>({id,n})).sort((a,b)=>a.id.localeCompare(b.id)));
        const endpointCounts=run(details);
        assert.deepEqual(endpointCounts.map(row=>row.id).sort(),run(across).map(row=>row.id));
        assert.ok(endpointCounts.every(row=>row.n>0));
        assert.deepEqual(run(across.replace('grouped.device_id','grouped.peer.device_id')),run(across));
        assert.throws(()=>compile(across.replace('grouped.device_id','grouped.src.device_id')),/grouped identity/);
        const siteFilter=`data rows=query_remote! {
            let d=from(ic::NetworkDevice::SOURCE);
            let s=from(ic::Site::SOURCE);
            let matched=d |> filter(exists(ic::DEVICE_BELONGS_TO_SITE,d,s,deny_none(s.site_name=="同名")));
            let linked=matched |> connect(deny_none(ic::DEVICE_BELONGS_TO_SITE),d,s);
            let result=linked |> project({id:s.site_id});
            result |> order_by(asc(result.id)) |> top(100)
        };answer tree! {Answer [Table(data=rows)]};`;
        assert.deepEqual(run(siteFilter),[{id:'a'},{id:'a'}]);
        const projectedSite=`data rows=query_remote! {
            let devices=from(ic::NetworkDevice::SOURCE).as!(d) |> project({id:d.id});
            let sites=from(ic::Site::SOURCE).as!(s) |> filter(deny_none(s.site_name=="同名")) |> project({sid:s.site_id});
            let result=devices |> filter(exists(ic::NETWORK_DEVICE_LOCATED_AT_SITE,sites));
            result |> order_by(asc(result.id)) |> top(100)
        };answer tree! {Answer [Table(data=rows)]};`;
        assert.deepEqual(run(projectedSite),run(siteFilter.replace('id:s.site_id','id:d.id')));
        const inferredSite=projectedSite.replace(/let sites=[^;]+;\s*let result=[^;]+;/,
            `let linked=devices |> connect(deny_none(ic::DEVICE_BELONGS_TO_SITE)).as!(site);
             let result=linked |> filter(deny_none(site.site_name=="同名")) |> project({id:devices.id});`);
        assert.deepEqual(run(inferredSite),run(projectedSite));
        assert.throws(()=>compile(projectedSite.replace('NETWORK_DEVICE_LOCATED_AT_SITE','PON_ONU_PARENT_OLT')),/端点/);
        assert.deepEqual(run(groupedLinks.replace('count_distinct(l.physical_link_id)','count()')),run(groupedLinks));
        const ids=run(expanded).map(row=>row.id);
        assert.equal(ids.filter(id=>id==='n1').length,4);
        assert.equal(ids.filter(id=>id==='pon').length,3);
        assert.ok(!ids.includes('other'));
        assert.equal(ids.filter(id=>id==='spl').length,1);
        const managed=expanded.replace('AbstractDevice::ALL','AbstractDevice::MANAGED');
        assert.deepEqual(run(managed).map(row=>row.id),ids.filter(id=>id!=='spl'));
        assert.deepEqual(run(expanded.replace('ic::AbstractDevice::ALL','[ic::PonDevice::OLT,ic::PonDevice::ONU]')).map(row=>row.id),
            ids.filter(id=>id==='pon'||id==='onu'));
        const classes=expanded.replace('ic::AbstractDevice::ALL','[ic::PonDevice::SOURCE]').replace('id:d.device_id','id:d.device_id,kind:d.resource_class');
        assert.deepEqual(Object.fromEntries(run(classes).map(row=>[row.id,row.kind.tag])),{pon:'PonOlt',onu:'PonOnu',spl:'PonSplitter'});
        assert.throws(()=>compile(expanded.replace('deny_none','allow_none')), /requires deny_none/);
        const branches=`data rows=query_remote! {
            let l=from(ic::PhysicalLink::SOURCE);
            let a=l |> connect(deny_none(ic::PHYSICAL_LINK_ATTACHED_DEVICE)).as!(network);
            let b=l |> connect(deny_none(ic::PHYSICAL_LINK_ATTACHED_SERVER)).as!(server);
            let devices=union_all!(ic::AbstractDevice,[a,b]);
            let rows=devices |> project({id:devices.device_id});
            rows |> order_by(asc(rows.id)) |> top(100)
        };answer tree! {Answer [Table(data=rows)]};`;
        assert.deepEqual(run(branches).map(row=>row.id),ids.filter(id=>['n1','n2','unknown','sv'].includes(id)));
        const unique=branches.replace('let rows=devices |> project({id:devices.device_id});',
            'let groups=devices |> group_by({id:devices.device_id}); let rows=groups |> project({id:groups.id});');
        assert.deepEqual(run(unique).map(row=>row.id),['n1','n2','sv','unknown']);
        const frequencies=run(unique.replace('id:groups.id','id:groups.id,n:count()'));
        const branchRows=run(branches);
        for(const {id,n} of frequencies) assert.equal(n,branchRows.filter(row=>row.id===id).length);
        assert.throws(()=>compile(branches.replace('[a,b]','[l,b]')),error=>
            /ic::PhysicalLink::SOURCE cannot align/.test(error.message)&&!error.message.includes('cast_as'));
        const match='exists(ic::DEVICE_ATTACHED_LINK,d,l,deny_none(l.physical_link_status == ic::PhysicalLinkStatus::Fault))';
        const count=(step,root='d')=>run(`data rows=query_remote! {
            let d=from_union!(ic::AbstractDevice,ic::AbstractDevice::MANAGED);
            let l=from(ic::PhysicalLink::SOURCE);
            let selected=${root} |> ${step};
            let g=selected |> group_by({});
            g |> project({n:count()})
        };answer tree! {Answer [Table(data=rows)]};`)[0].n;
        // Both ends, a self-loop, repeated hits, both PON subsets and an absent member.
        assert.throws(()=>count(match),/filter\(exists/);
        assert.throws(()=>count("not_"+match),/filter\(!exists/);
        assert.throws(()=>count("filter(not_"+match+")"),/!exists/);
        // No association is false, even when the peer predicate would allow a null value.
        assert.equal(count('filter(d.resource_kind == ic::ResourceKind::Collaboration || '+match+')'),8);
        assert.equal(count('filter(!('+match+'))'),2);
        assert.equal(count('filter(deny_none(d.resource_kind == ic::ResourceKind::Collaboration || d.ip == "x" || '+match+'))'),8);
        assert.equal(count('filter(deny_none(d.ip == "missing" || '+match+'))'),7);
        assert.equal(count('filter(allow_none(d.ip == "missing" || '+match+'))'),9);
        assert.throws(()=>count('filter(d.ip == "missing" || '+match+')'),/Option\(Bool\)/);
        assert.equal(count('filter(d.name == "unmatched" || ('+match+' && !'+match+'))'),0);

        assert.equal(count('filter('+match+')'),7);
        assert.equal(count('filter('+match.replace('deny_none','allow_none')+')'),8);
        assert.equal(count('filter(!'+match+')'),2);
        const offline=match.replace('Fault','Offline');
        assert.equal(count('filter('+match+' && '+offline+')'),2);
        assert.equal(count('filter('+match+' || '+offline+')'),7);
        assert.equal(count('filter('+match+' || !'+match+')'),9);
        assert.equal(count('filter(exists(ic::DEVICE_ATTACHED_LINK,d,l,d.resource_kind == ic::ResourceKind::Server))','l'),3);
        db.exec(`UPDATE PhysicalServerView SET oriResId='origin';
            CREATE TABLE EnterpriseSlot(id TEXT PRIMARY KEY, refParentNE TEXT, functionType TEXT, name TEXT, unifiedHealthStatus INTEGER);
            INSERT INTO EnterpriseSlot VALUES ('fan','n1','FAN','同名',9),('power','n1','PWR','模块',1),('board','n1','OTHER','板卡',1);
            CREATE TABLE PhysicalServerFan(id TEXT PRIMARY KEY,parentResId TEXT);
            CREATE TABLE PhysicalServerPSU(id TEXT PRIMARY KEY,parentResId TEXT);
            CREATE TABLE SYS_Fan(id TEXT PRIMARY KEY,parentResId TEXT);
            CREATE TABLE SYS_PowerSupply(id TEXT PRIMARY KEY,parentResId TEXT);
            INSERT INTO PhysicalServerFan VALUES ('a','origin'),('b','origin'),('wrong','sv');
            INSERT INTO PhysicalServerPSU VALUES ('a','origin'),('b','origin'),('c','origin');
            INSERT INTO SYS_Fan VALUES ('a','disk'),('orphan',NULL);`);
        db.exec(`ALTER TABLE PhysicalServerFan ADD COLUMN name TEXT DEFAULT '同名';
            ALTER TABLE PhysicalServerFan ADD COLUMN unifiedHealthStatus INTEGER DEFAULT 5;
            ALTER TABLE SYS_Fan ADD COLUMN name TEXT DEFAULT '同名';
            ALTER TABLE SYS_Fan ADD COLUMN unifiedHealthStatus INTEGER;
            UPDATE SYS_Fan SET unifiedHealthStatus = 0 WHERE id='orphan';`);
        const fanRows=`data rows=query_remote! {
            let f=from_union!(ic::Fan,ic::Fan::ALL);
            let r=f |> project({fan:f.component_name,host:f.name,health:f.unified_health_status});
            r |> order_by(asc(r.fan)) |> truncate(100)
        };answer tree! {Answer [Table(data=rows)]};`;
        const fans=run(fanRows);
        assert.equal(fans.length,6);
        assert.ok(fans.every(row=>row.fan==='同名'));
        assert.deepEqual(fans.map(row=>row.health?.tag??'missing').sort(),['Inconsistent','Major','Major','Major','Unknown','missing']);
        assert.equal(run(fanRows.replace('let r=f |> project','let r=f |> filter(deny_none(f.site_name=="同名")) |> project')).length,3);
        const traitInfo=renderInfo({}, {data:readPoints(graph,{ids:['ic::WithFan','ic::WithPower']})})
            .map(item=>item.text).join('\n');
        assert.match(traitInfo,/count\(d.fans\)/);
        assert.match(traitInfo,/count\(d.power_supplies\)/);
        const constraints='ic::AbstractDevice + ic::WithFan + ic::WithPower';
        const components=source=>`data rows=query_remote! {
            ${source}
            let o=d |> project({id:d.device_id,fans:count(d.fans),psu:count(d.power_supplies)});
            o |> order_by(asc(o.id)) |> top(10)
        };answer tree! {Answer [Table(data=rows)]};`;
        const directComponents=components(`let d=from_union!(${constraints},[ic::ServerDevice::SOURCE,ic::StorageDevice::SOURCE]);`);
        const combined=components(`let a=from(ic::ServerDevice::SOURCE);let b=from(ic::StorageDevice::SOURCE);
            let d=union_all!(${constraints},[a,b]);`);
        for(const query of [directComponents,combined]){
            assert.deepEqual(run(query),[{id:'disk',fans:1,psu:0},{id:'fc',fans:0,psu:0},{id:'sv',fans:2,psu:3}]);
            const fanOnly=query.replace(' + ic::WithPower','').replace(',psu:count(d.power_supplies)','');
            assert.deepEqual(run(fanOnly),[{id:'disk',fans:1},{id:'fc',fans:0},{id:'sv',fans:2}]);
            assert.throws(()=>compile(query.replace(' + ic::WithPower','')),/power_supplies.*ic::WithPower/);
            assert.throws(()=>compile(query.replace('ic::WithPower','ic::WithFan')),/Duplicate union constraint/);
        }
        const optional=constraints.replaceAll('+ ic::','+ ?ic::');
        for(const query of [directComponents,combined]){
            const mixed=query.replace(constraints,optional).replace('ic::ServerDevice::SOURCE','ic::NetworkDevice::SOURCE');
            assert.deepEqual(run(mixed),[
                {id:'disk',fans:1,psu:0},{id:'fc',fans:0,psu:0}, {id:'n1',fans:1,psu:1},
                {id:'n2',fans:0,psu:0}, {id:'unknown',fans:0,psu:0}
            ]);
            assert.throws(()=>compile(mixed.replace('?ic::WithPower','?ic::WithTypo')),/未发布能力 ic::WithTypo/);
            const rows=compile(query.replace('ic::WithPower','?ic::WithPower')).bindings.get('rows');
            assert.equal(rows.type.inner.fields.psu.kind,'option');
            assert.equal(rows.type.inner.fields.fans.name,'Int');
        }
        for(const query of [directComponents,combined]){
            const subset=query.replace('ic::StorageDevice::SOURCE','ic::StorageDevice::FC_SWITCH');
            assert.deepEqual(run(subset),[{id:'fc',fans:0,psu:0},{id:'sv',fans:2,psu:3}]);
        }
        const partial=directComponents.replace('ic::StorageDevice::SOURCE','ic::CollaborationDevice::SOURCE');
        assert.deepEqual(run(partial),[{id:'sv',fans:2,psu:3}]);
        assert.throws(()=>compile(partial.replace('ic::ServerDevice::SOURCE','ic::PonDevice::SOURCE')),/候选列表.*ic::WithFan.*ic::WithPower/);
        const strict=combined.replace('ic::StorageDevice::SOURCE','ic::CollaborationDevice::SOURCE');
        assert.throws(()=>compile(strict),/ic::CollaborationDevice::SOURCE.*ic::WithFan.*ic::WithPower/);
        assert.throws(()=>compile(strict.replace('ic::WithPower','?ic::WithPower')),/ic::CollaborationDevice::SOURCE.*ic::WithFan/);
        const symbols=new Map(Object.values(integration.checker.datasets).map(d=>[d.id,d.symbol]));
        for(const scope of ['ALL','MANAGED']){
            const query=directComponents.replace('[ic::ServerDevice::SOURCE,ic::StorageDevice::SOURCE]','ic::AbstractDevice::'+scope);
            const scopeName='ic::AbstractDevice::'+scope;
            const members=graph.abstractDatasetUnions.get(scopeName).datasets.map(id=>symbols.get(id));
            const expanded=query.replace(scopeName,'['+members.join(',')+']');
            for(const target of [constraints,optional,constraints.replace('ic::WithPower','?ic::WithPower')]){
                assert.deepEqual(run(expanded.replace(constraints,target)),run(query.replace(constraints,target)));
            }
            assert.deepEqual(run(query),run(directComponents.replace('[ic::ServerDevice::SOURCE,','[ic::NetworkDevice::SOURCE,ic::ServerDevice::SOURCE,')));
            const all=run(query.replace(constraints,optional));
            assert.equal(all.length,scope==='ALL'?10:9);
            assert.deepEqual(all.filter(row=>row.psu!==null),run(query));
            assert.ok(all.every(row=>row.psu!==null||row.fans===null));
        }
    } finally {
        await integration.close();
    }
} finally {
    db.close();
    rmSync(directory,{recursive:true,force:true});
}
console.log('Link-site joined row counts and distinct source identities passed');
