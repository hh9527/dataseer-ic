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
        CREATE TABLE NetworkDeviceKPI(resId TEXT, deviceName TEXT, ts TEXT, cpuUsage REAL);
        INSERT INTO NetworkDeviceKPI VALUES ('a','old','1',10),('a','new','2',90),
            ('b','B','1',80),('c','C','1',20),('d','D','1',NULL);
        CREATE TABLE EntNetworkElementView(id TEXT,name TEXT);
        INSERT INTO EntNetworkElementView VALUES ('a','current'),('c','C'),('d','D');
        CREATE TABLE ServerDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,memUsage REAL);
        INSERT INTO ServerDeviceKPI VALUES ('a','t','1',81),('a','t','2',85),('b','t','1',99),
            ('b','t','2',NULL),('c','t','1',80),('d','t','1',90);
        CREATE TABLE PhysicalServerView(id TEXT,name TEXT,oriResId TEXT);
        INSERT INTO PhysicalServerView VALUES ('a','A','oa'),('b','B','ob'),('c','C','oc'),('d','D','od');
        CREATE TABLE PhysicalServerFan(id TEXT,parentResId TEXT,name TEXT,unifiedHealthStatus INTEGER);
        INSERT INTO PhysicalServerFan VALUES ('1','oa','F1',1),('2','oa','F2',1),('3','ob','F3',1),('4','oc','F4',1);
        CREATE TABLE T_CURRENT_ALARM(CSN INTEGER, OCCURUTC INTEGER, CLEARUTC INTEGER, LATESTOCCURUTC INTEGER);
        INSERT INTO T_CURRENT_ALARM VALUES (1,0,NULL,0),(2,86400000,86400000,NULL),(3,86400001,86400001,86400001);
        CREATE TABLE V_SITE(CREATE_TIME INTEGER,SITE_ID TEXT,REF_PARENT_SUBNET TEXT,NAME TEXT,TENANT_ID TEXT);
        INSERT INTO V_SITE VALUES (900,'a',NULL,'parent','t'),(1200,'b','a','child','t'),(NULL,'c','a',NULL,'t');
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
        const run = (body, answer = 'Table(data=r)') => {
            const source = 'data r=query_remote! {\n' + body + '\n};answer tree! {Answer [' + answer + ']};';
            const checked = check(source, checker, options);
            return resolve(checked, {}, {contextContractId: options.contextContractId, model: executor}).values.r;
        };
        assert.equal(checker.datasets['ic::PonDeviceKpi::SOURCE'].members.ne_unreachable_rate.observation,true);
        const sites = `let a=from(ic::Site::SOURCE); let b=from(ic::Site::SOURCE);`;
        assert.deepEqual(run('let a=from(ic::Site::SOURCE); a |> count_distinct(a.parent_site_id)', 'p [UseValue(ref=r)]'),1);
        const parent = `let links=a |> connect(deny_none(ic::SITE_BELONGS_TO_PARENT_SITE),a,b);`;
        assert.deepEqual(run(sites+parent+`
            let g=links |> group_by({id:a.site_id});
            let rows=g |> project({id:g.id,child:a.site_name,parent:b.site_name});
            rows |> order_by(asc(rows.id)) |> top(10)`),[
            {id:'b',child:'child',parent:'parent'}, {id:'c',child:null,parent:'parent'}
        ]);
        const matches = sites+`
            let refs=b |> project({key:b.parent_site_id});
            let rows=a |> filter(exists(a.site_id,refs.key)) |> project({name:a.site_name});
            rows |> order_by(asc(rows.name)) |> top(10)`;
        assert.deepEqual(run(matches),[{name:'parent'}]);
        assert.throws(()=>run(matches.replace('a.site_id','a.site_name')),/业务类型或编码/);
        const fallback = sites+`
            let rows=a |> filter(((a.site_name=="parent") |> or(a.parent_site_id==a.parent_site_id)) |> unwrap_or(False))
                |> project({id:a.site_id});
            rows |> order_by(asc(rows.id)) |> top(10)`;
        assert.deepEqual(run(fallback),[{id:'a'},{id:'c'}]);
        const expanded = `let d=from(ic::ServerDevice::SOURCE);
            let f=from(ic::ServerFan::SOURCE);
            let rows=d |> connect(allow_none(ic::FAN_PARENT_SERVER),f,d)
                |> project({id:d.id,fan:f.server_fan_name});
            rows |> order_by(asc(rows.id),asc(rows.fan)) |> top(10)`;
        assert.deepEqual(run(expanded).map(row=>row.fan),['F1','F2','F3','F4',null]);
        assert.equal(run(expanded.replace('allow_none','deny_none')).length,4);
        assert.throws(()=>run(expanded.replace('allow_none(ic::FAN_PARENT_SERVER)','ic::FAN_PARENT_SERVER')),/choose allow_none/);
        const selected = `let d=from(ic::ServerDevice::SOURCE);
            let f=from(ic::ServerFan::SOURCE);
            let details=d |> connect(deny_none(ic::FAN_PARENT_SERVER),f,d)
                |> project({id:d.id,fan:f.server_fan_name});
            let p=from(ic::ServerDevice::SOURCE);
            let names=p |> project({owner:p.id,label:p.name});
            let picked=names |> order_by(desc(names.label)) |> top(2);
            let keys=picked |> project({key:picked.owner});
            let hits=details |> filter(exists(keys));
            hits |> order_by(asc(hits.fan)) |> top(10)`;
        assert.deepEqual(run(selected),[{id:'c',fan:'F4'}]);
        const alarms = `let a=from(ic::CurrentAlarm::SOURCE);`;
        assert.deepEqual(run(alarms+`
            let g=a |> filter(a.alarm_occur_utc_raw < DateTimeUtc("1970-01-02T00:00:00Z")) |> group_by({});
            g |> project({n:count()})`),[{n:1}]);
        const hourly = alarms+`
            let g=a |> group_by({h:time_bucket(a.alarm_occur_utc_raw,BucketUnit::HourOfDay)});
            g |> project({h:g.h,previous:count_if(a.alarm_occur_utc_raw<EpochMillis(86400000)),
                current:count_if(a.alarm_occur_utc_raw>=EpochMillis(86400000))})`;
        assert.deepEqual(run(hourly),[{h:0,previous:1,current:2}]);
        const periods = alarms+`
            let p=a |> project({hour:time_bucket(a.clear_utc,BucketUnit::HourOfDay),
                day:time_bucket(a.clear_utc,BucketUnit::DayOfWeek)});
            let q=p |> project({h:p.hour,d:p.day});
            let g=q |> group_by({h:allow_none(q.h),d:allow_none(q.d)});
            g |> project({h:g.h,d:g.d,n:count()})`;
        const verifyPeriods = (body, bound, rows) => {
            const program = check(`data r=query_remote! {${body}};answer tree! {Answer [Table(data=r)]};`, checker, options);
            assert.equal(program.bindings.get('r').result.maxRows, bound);
            assert.equal(run(body).length, rows);
        };
        verifyPeriods(periods,169,2);
        verifyPeriods(periods.replace('allow_none(q.h)','deny_none(q.h)'),168,1);
        verifyPeriods(periods.replace('a.clear_utc','a.latest_occur_utc'),200,3);
        verifyPeriods(alarms+`
            let g=a |> group_by({h:allow_none(time_bucket(a.clear_utc,BucketUnit::HourOfDay)),
                d:allow_none(time_bucket(a.clear_utc,BucketUnit::DayOfWeek))});
            g |> project({h:g.h,d:g.d,n:count()})`,169,2);
        const inner = `
            let kpi=from(ic::ServerKpi::SOURCE).as!(k);
            let samples=kpi |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(s)
                |> project({peer:s.id,ts:k.server_kpi_ts_raw,mem:k.server_memory_sample});
            let latest=samples |> top_per({device:samples.peer},desc(samples.ts),1);
            let hits=latest |> filter(deny_none(latest.mem > ic::MemoryUtilization(80.0)));
            let f=from(ic::ServerFan::SOURCE);
            let details=f |> connect(deny_none(ic::FAN_PARENT_SERVER)).as!(d)
                |> project({device:d.id,dev_name:d.name,fan_name:f.server_fan_name});
            let matches=details |> connect(deny_none(hits));
            let out=matches |> project({dev_name:matches.dev_name,fan_name:matches.fan_name,mem:matches.mem});
            out |> order_by(asc(out.fan_name)) |> truncate(100)`;
        const fans = `let kpi=from(ic::ServerKpi::SOURCE).as!(k);
            let srv=kpi |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(d);
            let latest=srv |> top_per({device:d.id},desc(k.server_kpi_ts_raw),1);
            let hit=latest |> filter(deny_none(k.server_memory_sample > ic::MemoryUtilization(80.0)));
            let fans=hit |> connect(deny_none(ic::FAN_PARENT_SERVER)).as!(fan);
            let rows=fans |> project({dev_name:d.name,fan_name:fan.server_fan_name,mem:k.server_memory_sample});
            rows |> order_by(asc(rows.dev_name),asc(rows.fan_name)) |> truncate(100)`;
        const hot = ['F1','F2'].map(fan_name=>({dev_name:'A',fan_name,mem:85}));
        assert.deepEqual(run(fans),hot);
        const latestCount=fans.slice(0,fans.indexOf('let fans='))+'hit |> group_by({}) |> project({n:count()})';
        assert.deepEqual(run(latestCount),[{n:2}]);
        assert.deepEqual(run(latestCount.replace('hit |> group_by','hit |> project({id:d.id}) |> group_by')),[{n:2}]);
        assert.deepEqual(run(inner),hot);
        assert.equal(run(inner.replace('connect(deny_none(hits))','connect(allow_none(hits))')).length,4);
        assert.throws(()=>run(inner.replace('connect(deny_none(hits))','connect(deny_none(samples))')), /connect requires a proven unique/);
        assert.throws(()=>run(inner.replace('device:d.id','device:d.id,peer:d.id')), /多个可对齐的身份/);
        check(`data ctx=context! {now:Context::Now};
            data rows=query_remote! {let k=from(ic::ServerKpi::SOURCE);
            let g=k |> filter(k.server_kpi_ts_raw < ctx.now) |> group_by({});
            g |> project({n:count()})}; answer tree! {Answer [Table(data=rows)]};`,checker,options);
        assert.deepEqual(run(fans.replace('deny_none(ic::FAN','allow_none(ic::FAN')),
            [...hot,{dev_name:'D',fan_name:null,mem:90}]);
        assert.deepEqual(run(fans.replace('srv |> top_per','srv |> filter(is_some(k.server_memory_sample)) |> top_per')),
            [...hot,{dev_name:'B',fan_name:'F3',mem:99}]);
        assert.throws(()=>run(fans.replace('ic::MemoryUtilization(80.0)','80.0')), /ic::MemoryUtilization .*and Float/);
        assert.throws(()=>run(fans.replace('ic::MemoryUtilization','MemoryUtilization')), /ic::MemoryUtilization/);
        assert.deepEqual(run(`let f=from(ic::ServerFan::SOURCE);
            let t=f |> truncate_per({s:f.unified_health_status},asc(f.server_fan_name),1);
            let p=t |> project({name:f.server_fan_name});
            p |> order_by(asc(p.name)) |> top(20)`),
            [{name:'F1',partition_total_count:4,partition_fetched_count:1}]);
        assert.throws(()=>check('data x=a |> connect(allow_none(b));',checker,options), /same query_remote! block/);
        const devices = `
            let k=from(ic::NetworkDeviceKpi::SOURCE);
            let d=from(ic::NetworkDevice::SOURCE);
            let rows=k |> connect(allow_none(ic::NETWORK_DEVICE_KPI_BELONGS_TO_NETWORK_DEVICE),k,d);
            let g=rows |> group_by(k);
            let dev=g |> project({id:g.device_kpi_res_id,name:d.device_name,cpu:avg(g.device_cpu_sample)});
        `;
        const rank = ' |> order_by(desc(dev.cpu),asc(dev.id))';
        const ranked = devices+'dev'+rank+' |> top(2) |> project({label:dev.name,value:dev.cpu})';
        const expected = [{label:null,value:80},{label:'current',value:50}];
        assert.deepEqual(run(ranked), expected);
        assert.deepEqual(run(ranked.replace('label:dev.name','label:$.name')),expected);
        assert.throws(()=>run(ranked.replace('group_by(k)','group_by({device:k.device_kpi_res_id})').replace('id:g.device_kpi_res_id','id:g.missing').replace('name:d.device_name,','').replace('avg(g.', 'avg(k.')), /Unknown grouped column missing.*Group aliases.*device.*唯一确定/);
        assert.deepEqual(run(ranked.replace('avg(g.', 'avg(k.')), expected);
        assert.deepEqual(run(ranked.replaceAll('g.device','g.k.device')),expected);
        assert.deepEqual(run(ranked.replace('group_by(k)','group_by({owner:k})').replaceAll('g.device','g.owner.device')), expected);
        assert.deepEqual(run(devices+'let all=dev |> group_by({});all |> project({n:count(),v:avg(dev.cpu)})'), [{n:4,v:50}]);
        const above = devices+'dev |> filter(deny_none(dev.cpu > avg(dev.cpu)))'+rank+' |> top(4)';
        assert.deepEqual(run(above).map(row=>row.id), ['b']);
        assert.deepEqual(run(above.replace('deny_none','allow_none')).map(row=>row.id), ['b','d']);
        const page = check('data r=query_remote! {'+ranked.replace('top(2)','truncate(2)')+
            '};answer tree! {Answer [Table(data=r)]};', checker, options);
        const result = resolve(page, {}, {contextContractId:options.contextContractId,model:executor});
        assert.deepEqual(result.values.r,expected);
        assert.match(JSON.stringify(result.answer), /共 4 条，展示 2 条/);
        assert.throws(()=>run(ranked.replace('d.device_name','g.device_name')), /does not determine device_name/);
        assert.deepEqual(run(ranked.replace('label:dev.name','label:is_some(dev.name)')), [{label:false,value:80},{label:true,value:50}]);
        assert.throws(()=>run(ranked.replace('value:dev.cpu','value:count()')), /group_by|aggregate/);
        assert.throws(()=>run(ranked.replace('value:dev.cpu','value:dev.missing')), /unknown column/);
        const leaders = devices+'let leaders=dev'+rank+' |> top(2);';
        assert.deepEqual(run(leaders+'leaders |> filter(is_some(leaders.name))').map(row=>row.name),['current']);
        assert.deepEqual(run(leaders+'leaders |> group_by({}) |> project({n:count(),v:avg(leaders.cpu)})'),[{n:2,v:65}]);
        assert.deepEqual(run(leaders+'leaders |> order_by(asc(leaders.cpu)) |> top(1)').map(row=>row.cpu),[50]);
        assert.deepEqual(run(leaders.replace('top(2)','nth(2)')+'leaders |> filter(is_some(leaders.name))').map(row=>row.cpu),[50]);
        const reordered = devices+`let sorted=dev${rank};
            let renamed=sorted |> project({name:sorted.name,rank:sorted.cpu,tie:sorted.id});
            let result=renamed |> project({value:renamed.rank,id:renamed.tie,label:renamed.name});
            result`;
        assert.deepEqual(run(reordered+' |> top(2)').map(row=>row.value),[80,50]);
        assert.deepEqual(run(reordered+' |> nth(2)').map(row=>row.value),[50]);
        assert.throws(()=>run(reordered.replace(',id:renamed.tie','')+' |> top(2)'), /row selection requires order_by/);
        assert.deepEqual(run(leaders+'let renamed=leaders |> project({label:leaders.name}); renamed |> filter(is_some(renamed.label))'),[{label:'current'}]);
        assert.throws(()=>run(ranked.replace('group_by(k)','group_by({owner:k})').replace('id:g.', 'id:g.owner.')), /unambiguous source/);
        const subnet = `let o=from(ic::PonDevice::SOURCE);
let k=from(ic::PonDeviceKpi::SOURCE);
k |> filter(exists(ic::PON_DEVICE_HAS_KPI, o, k, in_subnet(o.ip_address, "10.0.0.0/8") |> unwrap_or(False)))
|> group_by({}) |> project({n:count()})`;
        assert.throws(() => run(subnet), /L4:60: in_subnet requires an IPv4 dimension.*ip_address \(String\).*ip_address_ipv4\s+表达式：o.ip_address/);
        assert.throws(() => run(subnet.replace('o.ip_address', 'o.pon_name')),
            /L4:60: in_subnet requires an IPv4 dimension.*pon_name \(String\)\s+表达式：o.pon_name/);
        assert.deepEqual(run(subnet.replace('o.ip_address', 'o.ip_address_ipv4')), [{n:1}]);
        const disks = 'let d=from(ic::StorageDisk::SOURCE);';
        const capacity = disks + 'let rows=d |> project({id:d.storage_disk_id, capacity:d.total_capacity_mb}); rows |> order_by(asc(rows.id)) |> top(8)';
        assert.deepEqual(run(capacity).map(row => row.capacity), [42,null,null,null,null,null,0,null]);
        assert.deepEqual(run(disks + 'd |> filter((d.total_capacity_mb > ic::DiskCapacity(10)) |> unwrap_or(False)) |> group_by({}) |> project({n:count()})'), [{n:1}]);
        const extrema = (dataset, member) => run(`let k=from(ic::${dataset});
            k |> group_by({}) |> project({lo:min(k.${member}),hi:max(k.${member})})`);
        assert.deepEqual(extrema('PonDeviceKpi::SOURCE','ts'), [{lo:'2026-01-01T01:00:00.000Z',hi:'2026-01-02T01:00:00.000Z'}]);
        assert.deepEqual(extrema('PonDevice::SOURCE','manufacture_date'), [{lo:'2024-09-01',hi:'2025-03-01'}]);
        assert.deepEqual(extrema('Site::SOURCE','create_time'), [{lo:900,hi:1200}]);
        assert.throws(() => extrema('Site::SOURCE','site_id'), /min requires Min/);

        const from = 'let d=from(ic::PonDevice::SOURCE);';
        const partition = `let a=from(ic::PonDevice::SOURCE);
let b=from(ic::PonDevice::SOURCE);
let details=a |> project({device:a.id});
let ranked0=b |> group_by(b) |> project({ranked_device:b.id,n:count()});
let ranked=ranked0 |> order_by(asc(ranked0.ranked_device)) |> top(5);
let joined=details |> connect(allow_none(ranked));
let matched=joined |> filter(is_some(joined.ranked_device));
matched |> truncate_per({device:matched.device},asc(matched.device),4)
  |> order_by(asc(matched.device)) |> top(20)`;
        const unfiltered = partition.replace('joined |> filter(is_some(joined.ranked_device))','joined');
        for (const query of [partition,unfiltered.replace('connect(allow_none(ranked))','filter(exists(ranked))'),unfiltered.replace('connect(allow_none(ranked))','connect(deny_none(ranked))')]) {
            assert.equal(run(query).length, 3);
            // The matched key is unique on both sides, so five devices yield at most five rows.
            assert.equal(run(query.replace('top(20)','top(5)')).length, 3);
            assert.throws(() => run(query.replace('top(20)','top(4)')), /truncate_per requires a final limit.*5\)/);
        }
        for (const query of [unfiltered, unfiltered.replace('connect(allow_none(ranked))','filter(!exists(ranked))'),
            partition.replace('is_some(joined.ranked_device)','is_some(joined.ranked_device) || is_none(joined.ranked_device)')]) {
            assert.throws(() => run(query), /truncate_per requires a proven partition count bound/);
        }
        const leaf = `let d=from(ic::PonDevice::SOURCE);
let rows=d |> project({id:d.id,kind:d.pon_class});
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
