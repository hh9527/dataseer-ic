import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {resolve} from '../vendors/dari/packages/dari-core/src/runtime.ts';

const [model, database] = process.argv.slice(2);
assert.ok(model && database,'Usage: node tests/exam-199-sqlite.mjs MODEL_WASM DB_SQLITE');
const anchor = JSON.parse(readFileSync(database+'.json','utf8')).anchor_utc;
const now = Date.parse(anchor);
assert.ok(Number.isFinite(now));
const db = new DatabaseSync(database,{readOnly:true});
const integration = await createIntegration({model,database});
function verify(question, body, sql, params = []) {
    const source = `data ctx=context! {now:Context::Now};
        data rows=query_remote! {${body}};
        answer tree! {Answer [Table(data=rows)]};`;
    const p = check(source,integration.checker,integration.options);
    const rows = resolve(p,{}, {
        model:integration.executor,contextContractId:integration.options.contextContractId,
        context:{now:anchor,epochMillis:now,timeZone:'Asia/Shanghai'}
    }).values.rows;
    const expected = db.prepare(sql).all(...params).map(r=>({...r}));
    assert.ok(expected.length>0,question+' needs a populated fixture and window');
    assert.deepEqual(rows,expected,question);
    console.log(question, rows.length);
    return rows;
}
const devices = 'let d=from_union!(ic::DeviceBase,ic::DeviceBase::MANAGED);';
const inventory = (ponFilter) => `
    SELECT id,tenantId,projectId,unifiedStatus FROM EntNetworkElementView UNION ALL
    SELECT id,tenantId,projectId,unifiedStatus FROM PhysicalServerView UNION ALL
    SELECT id,tenantId,projectId,unifiedStatus FROM HuaweiStorageDevice UNION ALL
    SELECT id,tenantId,projectId,unifiedStatus FROM FCSwitchDevice UNION ALL
    SELECT id,tenantId,projectId,unifiedStatus FROM EntPonElement
        ${ponFilter} UNION ALL
    SELECT id,tenantId,projectId,unifiedStatus FROM EntCollaborationElement`;
const subjects = inventory("WHERE classification IN ('ne.category.pon.onu','ne.category.olt')");
try {
    console.log('Anchor',anchor);
    const tenantCounts = `
        let t=from(ic::Tenant::SOURCE);
        let j=d |> connect(deny_none(ic::DEVICE_BELONGS_TO_TENANT),d,t);
        let g=j |> group_by(t);
        let counts=g |> project({tid:t.tenant_id,n:count()});
        let a=from(ic::Tenant::SOURCE);
        let allrows=a |> project({id:a.tenant_id,name:a.tenant_name});
        let joined=allrows |> connect(allow_none(counts));
        let o=joined |> project({id:joined.id,name:joined.name,n:joined.n |> unwrap_or(0)});
        o |> order_by(asc(o.id)) |> top(110)`;
    const tenantSql = sources => `
        WITH d AS (${sources})
        SELECT t.REL_TENANT_ID AS id,t.TENANT_NAME AS name,count(d.id) AS n
        FROM V_TENANT t LEFT JOIN d ON d.tenantId=t.REL_TENANT_ID GROUP BY t.REL_TENANT_ID ORDER BY 1`;
    const tenants = verify('D5-021', 'let d=from_union!(ic::DeviceBase,ic::DeviceBase::ALL);'+tenantCounts,
        tenantSql(inventory('')));
    verify('managed devices by tenant',devices+tenantCounts,tenantSql(subjects));
    assert.ok(tenants.some(t=>t.n===0),'D5-021 requires an empty tenant');
    verify('D2-019', devices+`
        let t=from(ic::Tenant::SOURCE);
        let alarm=d |> filter(deny_none(d.unified_status == ic::DeviceStatus::Alarm));
        let j=alarm |> connect(deny_none(ic::DEVICE_BELONGS_TO_TENANT),d,t);
        let g=j |> group_by(t);
        let o=g |> project({id:t.tenant_id,name:t.tenant_name});
        o |> order_by(asc(o.id)) |> top(110)`, `
        WITH d AS (${subjects})
        SELECT t.REL_TENANT_ID AS id,t.TENANT_NAME AS name FROM V_TENANT t
        WHERE EXISTS(SELECT 1 FROM d WHERE d.tenantId=t.REL_TENANT_ID AND d.unifiedStatus=2) ORDER BY 1`);
    const ranked = devices+`
        let s=from(ic::Site::SOURCE);
        let f=d |> filter(deny_none(d.unified_status == ic::DeviceStatus::Offline));
        let j=f |> connect(deny_none(ic::DEVICE_BELONGS_TO_SITE),d,s);
        let g=j |> group_by(s);
        let o=g |> project({id:s.site_id,name:s.site_name,n:count()});
        o |> order_by(desc(o.n),asc(o.id))`;
    const sites = `WITH d AS (${subjects})
        SELECT s.SITE_ID AS id,s.NAME AS name,count(*) AS n FROM V_SITE s JOIN d ON d.projectId=s.SITE_ID
        WHERE d.unifiedStatus IN (1,3) GROUP BY s.SITE_ID ORDER BY n DESC,id`;
    verify('D2-022',ranked+' |> top(5)',sites+' LIMIT 5');
    verify('D3-014',ranked+' |> nth(2)',sites+' LIMIT 1 OFFSET 1');
    verify('D5-032',`
        let l=from(ic::PhysicalLink::SOURCE);
        let s=from(ic::Site::SOURCE);
        let j=l |> filter(deny_none(l.physical_link_status in [ic::PhysicalLinkStatus::Fault,ic::PhysicalLinkStatus::Offline]))
            |> connect(deny_none(ic::PHYSICAL_LINK_ENDPOINT_SITE),l,s);
        let g=j |> group_by(s);
        let o=g |> project({id:s.site_id,name:s.site_name,n:count_distinct(l.physical_link_id)});
        o |> order_by(asc(o.id)) |> top(110)`,`
        WITH d AS (
            SELECT id,projectId FROM EntNetworkElementView UNION ALL SELECT id,projectId FROM PhysicalServerView UNION ALL
            SELECT id,projectId FROM EntPonElement UNION ALL SELECT id,projectId FROM HuaweiStorageDevice UNION ALL
            SELECT id,projectId FROM FCSwitchDevice
        ) SELECT s.SITE_ID AS id,s.NAME AS name,count(DISTINCT l.id) AS n FROM EnterprisePhysicalLink l
        JOIN d ON d.id IN (l.aNeResId,l.zNeResId) JOIN V_SITE s ON s.SITE_ID=d.projectId
        WHERE l.linkStatus IN (2,3,4) GROUP BY s.SITE_ID ORDER BY 1`);
    verify('D2-006',`
        let s=from(ic::ServerDevice::SOURCE);
        let t=from(ic::Site::SOURCE);
        let a=from(ic::CurrentAlarm::SOURCE);
        let j=a |> filter(deny_none(a.alarm_severity == ic::AlarmSeverity::Major &&
            a.alarm_occur_utc_raw >= ctx.now - 604800000 && a.alarm_occur_utc_raw < ctx.now))
            |> connect(deny_none(ic::ALARM_MAIN_SERVER_DEVICE),a,s)
            |> filter(exists(ic::SERVER_LOCATED_AT_SITE,s,t,(t.site_name == "江州总部") |> unwrap_or(False)));
        let g=j |> group_by(s);
        let o=g |> project({id:s.id,name:s.name,first:min(a.alarm_occur_utc_raw),last:max(a.alarm_occur_utc_raw)});
        o |> order_by(asc(o.id)) |> top(110)`,`
        SELECT d.id,d.name,min(a.OCCURUTC) AS first,max(a.OCCURUTC) AS last FROM PhysicalServerView d
        JOIN T_CURRENT_ALARM a ON a.MECATEGORY='PhysicalServer' AND a.TENANTID=d.tenantId
            AND (a.MEDN=d.id OR (a.MEDN=d.sn AND NOT EXISTS (
                SELECT 1 FROM PhysicalServerView p WHERE p.id=a.MEDN AND p.tenantId=a.TENANTID)))
        WHERE EXISTS (SELECT 1 FROM V_SITE t WHERE t.NAME='江州总部' AND t.SITE_ID IN (d.projectId,d.refParentSubnet))
          AND a.SEVERITY=2 AND a.OCCURUTC>=? AND a.OCCURUTC<?
        GROUP BY d.id
        ORDER BY d.id`,[now-604800000,now]);
    verify('D3-007',`
        let k=from(ic::NetworkDeviceKpi::SOURCE);
        let d=from(ic::NetworkDevice::SOURCE);
        let rows=k |> filter(k.device_kpi_ts_raw >= to_datetime_utc(ctx.now-604800000) && k.device_kpi_ts_raw < to_datetime_utc(ctx.now))
            |> connect(allow_none(ic::NETWORK_DEVICE_KPI_BELONGS_TO_NETWORK_DEVICE),k,d);
        let g=rows |> group_by(k);
        let dev=g |> project({id:g.device_kpi_res_id,name:d.device_name,cpu:avg(g.device_cpu_sample)});
        dev |> filter(deny_none(dev.cpu > avg(dev.cpu)))
            |> order_by(desc(dev.cpu),asc(dev.id)) |> truncate(100)
            |> project({label:dev.name,value:dev.cpu})`,`
        WITH means AS (SELECT resId,avg(cpuUsage) cpu FROM NetworkDeviceKPI
            WHERE ts>=? AND ts<? GROUP BY resId)
        SELECT d.name label,m.cpu value FROM means m LEFT JOIN EntNetworkElementView d ON d.id=m.resId
        WHERE m.cpu>(SELECT avg(cpu) FROM means) ORDER BY m.cpu DESC,m.resId LIMIT 100`,
        [new Date(now-604800000).toISOString(),anchor]);
    verify('D1-024',`
        let k=from(ic::NetworkDeviceKpi::SOURCE);
        let d=from(ic::NetworkDevice::SOURCE);
        let j=k |> connect(deny_none(ic::NETWORK_DEVICE_KPI_BELONGS_TO_NETWORK_DEVICE),k,d)
            |> filter(k.device_kpi_ts_raw >= to_datetime_utc(ctx.now-86400000) && k.device_kpi_ts_raw < to_datetime_utc(ctx.now))
            |> filter(is_some(k.device_cpu_sample));
        let g=j |> group_by(d);
        let counts=g |> project({id:d.id,n:count_if(((k.device_cpu_sample > ic::CpuUtilization(98.0)) |> unwrap_or(False)))});
        let selected=counts |> filter(counts.n > 5);
        let points=j |> project({id:d.id,ts:k.device_kpi_ts_raw,cpu:k.device_cpu_sample});
        let kept=points |> filter(exists(selected));
        kept |> order_by(asc(kept.id),asc(kept.ts)) |> truncate(110)`,`
        WITH pts AS (SELECT d.id AS id,k.ts,k.cpuUsage AS cpu FROM NetworkDeviceKPI k
            JOIN EntNetworkElementView d ON d.id=k.resId WHERE k.ts>=? AND k.ts<? AND k.cpuUsage IS NOT NULL)
        SELECT * FROM pts WHERE id IN (SELECT id FROM pts WHERE cpu>98 GROUP BY id HAVING count(*)>5)
        ORDER BY id,ts LIMIT 110`,[new Date(now-86400000).toISOString(),anchor]);
} finally {
    db.close();
    await integration.close();
}
