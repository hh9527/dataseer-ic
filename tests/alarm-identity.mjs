import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { openModel } from '../vendors/dari/packages/dari-model/src/telora-model.ts';

const [artifact] = process.argv.slice(2);
assert.ok(artifact, 'Usage: node tests/alarm-identity.mjs MODEL_WASM');

const switches = `
    let d=from_union!(ic::AbstractDevice,[ic::NetworkDevice::SOURCE]);
    let switches=d |> filter(deny_none(d.resource_class == ic::ResourceClass::NetworkSwitch));`;
const alarms = `
    let a=from(ic::CurrentAlarm::SOURCE);
    let active=a |> filter(deny_none(a.alarm_cleared == ic::AlarmCleared::Uncleared));`;
const zeroFilled = [
    {id:'core', n:1}, {id:'east', n:2}, {id:'spare', n:0}, {id:'west', n:0}
];
const neighbors = `
    let d=from_union!(ic::AbstractDevice,ic::AbstractDevice::ALL);
    let core=d |> filter(d.name == "Core-SW-01");
    let links=core |> connect(deny_none(ic::DEVICE_ATTACHED_LINK)).as!(link);
    let endpoints=links |> connect(deny_none(ic::DEVICE_ATTACHED_LINK)).as!(peer);
    let others=endpoints |> filter(peer.device_id != d.device_id)
        |> filter(deny_none(peer.resource_class == ic::ResourceClass::NetworkSwitch));`;
const neighborAlarms = policy => neighbors + `
    let joined=others |> connect(${policy}(ic::DEVICE_HAS_MAIN_ALARM)).as!(a);
    let grouped=joined |> group_by(peer);
    let out=grouped |> project({name:peer.name,n:count_distinct(a.alarm_csn)});
    out |> order_by(asc(out.name)) |> top(10)`;
const cases = [{
    name: 'D5-016 按主设备身份聚合后补零',
    body: switches + alarms + `
        let grouped=active |> group_by({id:deny_none(a.main_device_id)});
        let counts=grouped |> project({alarm_owner:grouped.id, alarm_count:count()});
        let devices=switches |> project({id:d.device_id});
        let joined=devices |> connect(allow_none(counts));
        let result=joined |> project({id:joined.id, n:joined.alarm_count |> unwrap_or(0)});
        result |> order_by(asc(result.id)) |> top(10)`,
    expected: zeroFilled,
    sql: [/LEFT JOIN/i, /COUNT\(/i, /CLEARED/i]
}, {
    name: 'D5-016 先左连未清除告警再计数',
    body: alarms + `
        let d=from(ic::NetworkDevice::SOURCE);
        let switches=d |> filter(deny_none(d.device_class == ic::DeviceClass::Lsw));
        let joined=switches |> connect(allow_none(ic::DEVICE_HAS_MAIN_ALARM),active);
        let grouped=joined |> group_by({id:d.id});
        let result=grouped |> project({id:grouped.id, n:count(active.alarm_csn)});
        result |> order_by(asc(result.id)) |> top(10)`,
    expected: zeroFilled,
    sql: [/LEFT JOIN/i, /COUNT\(/i, /CLEARED/i]
}, {
    name: 'D5-044 统计双向物理链路上的交换机邻居告警',
    body: neighbors + `
        let grouped=others |> group_by(peer);
        let neighbors=grouped |> project({id:grouped.device_id});
        let a=from(ic::CurrentAlarm::SOURCE);
        let matches=a |> filter(exists(neighbors));
        matches |> group_by({}) |> project({n:count()})`,
    expected: [{n:3}],
    sql: [/aNeResId/i, /zNeResId/i, /COUNT\(/i]
}, {
    name: '桥接后左连保留无告警邻居，重复链路按事件去重',
    body: neighborAlarms('allow_none'),
    expected: [{name:'East',n:2},{name:'Spare',n:0},{name:'West',n:1}],
    sql: [/LEFT JOIN/i,/COUNT\(DISTINCT/i]
}, {
    name: '桥接后内连保留有告警邻居',
    body: neighborAlarms('deny_none'),
    expected: [{name:'East',n:2},{name:'West',n:1}],
    sql: [/COUNT\(DISTINCT/i]
}, {
    name: '桥接后通过存在性筛选有告警的邻居',
    body: neighbors + `
        let a=from(ic::CurrentAlarm::SOURCE);
        let hits=others |> filter(exists(ic::DEVICE_HAS_MAIN_ALARM,peer,a,True));
        let grouped=hits |> group_by(peer);
        let out=grouped |> project({name:peer.name});
        out |> order_by(asc(out.name)) |> top(10)`,
    expected: [{name:'East'},{name:'West'}],
    sql: [/T_CURRENT_ALARM/i]
}, {
    name: '排名后按解析身份补名并保留排序',
    body: alarms + `
        let grouped=active |> group_by({owner:deny_none({kind:a.reported_resource_kind,id:a.main_device_id})});
        let counts=grouped |> project({kind:grouped.owner.kind,id:grouped.owner.id,n:count()});
        let ranked=counts |> order_by(desc(counts.n),asc(counts.id)) |> top(2);
        ranked |> lookup_identity(ranked.id,ranked.kind,"label")`,
    expected: ['East','Core-SW-01'],
    sql: [/LEFT JOIN\s+\([\s\S]*UNION ALL[\s\S]*ORDER BY[\s\S]*DESC[\s\S]*ASC/i],
    values: rows => rows.map(row => row.label)
}];

const db = new DatabaseSync(':memory:');
try {
    db.exec(`
        CREATE TABLE EntNetworkElementView(id TEXT PRIMARY KEY, sn TEXT, name TEXT, tenantId TEXT, classification TEXT, ipAddress TEXT, mac TEXT, productName TEXT, manufacturer TEXT, unifiedStatus INTEGER, projectId TEXT, refParentSubnet TEXT, refParentNE TEXT);
        INSERT INTO EntNetworkElementView(id,sn,name,tenantId,classification) VALUES
            ('core','core-sn','Core-SW-01','t','LSW'),
            ('east','east-sn','East','t','ne.category.switch'),
            ('west','west-sn','West','t','LSW'),
            ('spare','spare-sn','Spare','t','LSW'),
            ('router','router-sn','Router','t','ne.category.router');
        CREATE TABLE PhysicalServerView(id TEXT PRIMARY KEY, name TEXT, sn TEXT, tenantId TEXT, classification TEXT, ipAddress TEXT, mac TEXT, productName TEXT, manufacturer TEXT, unifiedStatus INTEGER);
        CREATE TABLE HuaweiStorageDevice(id TEXT PRIMARY KEY, name TEXT, sn TEXT, tenantId TEXT, subClassName TEXT, deviceType TEXT, ipAddress TEXT, mac TEXT, productModel TEXT, manufacturer TEXT, unifiedStatus INTEGER);
        CREATE TABLE EntPonElement(id TEXT PRIMARY KEY, name TEXT, sn TEXT, tenantId TEXT, classification TEXT, ipAddress TEXT, mac TEXT, productName TEXT, manufacturer TEXT, unifiedStatus INTEGER);
        CREATE TABLE EntCollaborationElement(id TEXT PRIMARY KEY, name TEXT, sn TEXT, tenantId TEXT, classification TEXT, ipAddress TEXT, mac TEXT, productName TEXT, manufacturer TEXT, unifiedStatus INTEGER);
        CREATE TABLE T_CURRENT_ALARM(CSN INTEGER PRIMARY KEY, MEDN TEXT, MECATEGORY TEXT, TENANTID TEXT, CLEARED INTEGER, STREXT13 TEXT, STREXT8 TEXT);
        INSERT INTO T_CURRENT_ALARM(CSN,MEDN,MECATEGORY,TENANTID,CLEARED) VALUES
            (1,'east','NetworkElement','t',0), (2,'east-sn','NetworkElement','t',0),
            (3,'west','NetworkElement','t',1), (4,'core','NetworkElement','t',0),
            (5,'router','NetworkElement','t',0), (6,'east','NetworkElement','other',0),
            (7,'missing','NetworkElement','t',0), (8,'east','system','t',0);
        CREATE TABLE EnterprisePhysicalLink(id TEXT PRIMARY KEY, aNeResId TEXT, zNeResId TEXT, linkStatus INTEGER);
        INSERT INTO EnterprisePhysicalLink VALUES
            ('east-forward','core','east',0), ('east-parallel','core','east',2),
            ('west-reverse','west','core',3), ('non-switch','core','router',0),
            ('zero','core','spare',0);
    `);
    for (const dialect of ['Sqlite', 'Uql']) {
        const bridge = await openModel(artifact, dialect);
        try {
            const checkedQuery = body => check(
                `data rows=query_remote! {${body}};answer tree! {Answer [Table(data=rows)]};`, bridge.model
            );
            const allDevices = cases[1].body
                .replace('let d=from(ic::NetworkDevice::SOURCE);', 'let d=from_union!(ic::AbstractDevice,ic::AbstractDevice::ALL);')
                .replace('d.device_class == ic::DeviceClass::Lsw', 'd.resource_class == ic::ResourceClass::NetworkSwitch')
                .replace('id:d.id', 'id:d.device_id');
            const allCases = [
                ...cases, {...cases[1], name:'D5-016 抽象全集左连', body:allDevices},
                ...[cases[1].body, allDevices].map(body => ({
                    name: '按未清除告警存在性筛选交换机',
                    body: body.slice(0, body.indexOf('let joined=')) + `
                        let matched=switches |> filter(exists(ic::DEVICE_HAS_MAIN_ALARM,active));
                        matched |> group_by({}) |> project({n:count()})`,
                    expected: [{n:2}],
                    sql: [/CLEARED/i, /COUNT\(/i]
                }))
            ];
            for (const {name, body, expected, sql:patterns, values = rows => rows} of allCases) {
                const checked = checkedQuery(body);
                let executed = false;
                const model = {
                    contractId: bridge.model.contractId,
                    implementationId: bridge.model.implementationId,
                    execute(plan, parameters) {
                        executed = true;
                        const query = bridge.bind(plan, parameters);
                        for (const pattern of patterns) assert.match(query.sql, pattern, `${name} (${dialect})`);
                        const rows = dialect === 'Sqlite' ? db.prepare(query.sql).all(...query.bindings) : [];
                        return {...query, rows};
                    }
                };
                const result = resolve(checked, {}, {model});
                assert.ok(executed, `${name} (${dialect})`);
                if (dialect === 'Sqlite') assert.deepEqual(values(result.values.rows), expected, name);
            }
        } finally {
            await bridge.close();
        }
    }
} finally {
    db.close();
}
