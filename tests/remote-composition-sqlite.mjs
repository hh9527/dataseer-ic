import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import { infoContracts } from '../vendors/dari/packages/dari-model/src/dari-info-contract.ts';
import { renderInfo } from '../vendors/dari/packages/dari-model/src/info-receipt.ts';

const [model] = process.argv.slice(2);
assert.ok(model, 'Usage: node tests/remote-composition-sqlite.mjs MODEL_WASM');
const directory = mkdtempSync(join(tmpdir(), 'remote-composition-'));
const path = join(directory, 'fixture.sqlite');
const db = new DatabaseSync(path);
try {
    db.exec(`
        CREATE TABLE V_TENANT(REL_TENANT_ID TEXT, TENANT_NAME TEXT);
        INSERT INTO V_TENANT VALUES ('tenant','甲'), ('empty','乙'), ('other','丙');
        CREATE TABLE EntNetworkElementView(id TEXT, sn TEXT, name TEXT, tenantId TEXT, classification TEXT, ipAddress TEXT, mac TEXT, unifiedStatus INTEGER, productName TEXT, manufacturer TEXT, model TEXT);
        INSERT INTO EntNetworkElementView(id,sn,name,tenantId,classification) VALUES
          ('sw-a', 'sn-a', '同名交换机', 'tenant', 'LSW'),
          ('sw-b', 'sn-b', '同名交换机', 'tenant', 'LSW');
        CREATE TABLE T_CURRENT_ALARM(SEVERITY INTEGER, CSN INTEGER, MEDN TEXT, MECATEGORY TEXT, TENANTID TEXT, CLEARED INTEGER);
        INSERT INTO T_CURRENT_ALARM(CSN,MEDN,MECATEGORY,TENANTID,CLEARED) VALUES
          (1, 'sw-a', 'NetworkElement', 'tenant', 0),
          (2, 'sn-a', 'NetworkElement', 'tenant', 0),
          (3, 'sw-b', 'NetworkElement', 'tenant', 1),
          (4, 'server-1', 'PhysicalServer', 'tenant', 0),
          (5, 'missing', 'PhysicalServer', 'tenant', 0);
        CREATE TABLE PhysicalServerView(id TEXT, oriResId TEXT, name TEXT, tenantId TEXT, sn TEXT, ipAddress TEXT, mac TEXT, unifiedStatus INTEGER, productName TEXT, manufacturer TEXT, model TEXT, classification TEXT);
        CREATE TABLE ServerDeviceKPI(resId TEXT, tenantId TEXT, ts TEXT, memUsage REAL);
        CREATE TABLE PhysicalServerFan(id TEXT, parentResId TEXT, name TEXT);
        WITH RECURSIVE devices(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM devices WHERE n < 502)
        INSERT INTO PhysicalServerView(id,oriResId,name,tenantId,sn) SELECT 'server-'||n, 'raw-'||n, 'server-'||n, 'tenant', NULL FROM devices;
        INSERT INTO ServerDeviceKPI SELECT id, tenantId, '2026-12-11T00:00:00.000Z', 99
            FROM PhysicalServerView WHERE id != 'server-501';
        INSERT INTO ServerDeviceKPI VALUES
          ('server-501', 'tenant', '2026-12-11T00:00:00.000Z', 81),
          ('server-502', 'tenant', '2026-12-11T01:00:00.000Z', NULL);
        INSERT INTO PhysicalServerFan VALUES ('fan-valid', 'raw-501', '入选风扇'), ('fan-null', 'raw-502', '缺值风扇');
    `);
    const integration = await createIntegration({ model, database: path });
    try {
        const switches = `
data switches = query_remote! {
    let alarms = from(ic::CurrentAlarm::SOURCE).as!(alarm) |> connect(deny_none(ic::ALARM_MAIN_NETWORK_DEVICE)).as!(device);
    let active = alarms |> filter((alarm.alarm_cleared == ic::AlarmCleared::Uncleared) |> unwrap_or(False));
    let grouped = active |> group_by({identity:device.id});
    let counts = grouped |> project({count_id:grouped.identity, alarm_count:count()});
    let d = from(ic::NetworkDevice::SOURCE);
    let devices = d |> project({device_id:d.id, device_name:d.device_name});
    let joined = devices |> connect(allow_none(counts));
    let rows = joined |> project({id:joined.device_id, name:joined.device_name, n:joined.alarm_count |> unwrap_or(0)});
    rows |> order_by(asc(rows.id)) |> top(110)
};`;
        const fans = `
data fans = query_remote! {
    let samples = from(ic::ServerKpi::SOURCE).as!(k) |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(server);
    let readings = samples |> project({reading_id:server.id, ts:k.server_kpi_ts_raw, mem:k.server_memory_sample});
    let latest = readings |> top_per({device:readings.reading_id}, desc(readings.ts), 1);
    let hot = latest |> filter((latest.mem > ic::MemoryUtilization(80.0)) |> unwrap_or(False));
    let fans = from(ic::ServerFan::SOURCE).as!(fan) |> connect(deny_none(ic::FAN_PARENT_SERVER)).as!(owner);
    let listings = fans |> project({owner_id:owner.id, fan_name:fan.server_fan_name});
    let selected = listings |> filter(exists(hot));
    selected |> order_by(asc(selected.fan_name)) |> top(110)
};`;
        const alarmNames = `
data alarm_names = query_remote! {
    let a = from(ic::CurrentAlarm::SOURCE);
    let sw = from(ic::NetworkDevice::SOURCE);
    let sv = from(ic::ServerDevice::SOURCE);
    let linked = a
        |> connect(allow_none(ic::ALARM_MAIN_NETWORK_DEVICE), a, sw)
        |> connect(allow_none(ic::ALARM_MAIN_SERVER_DEVICE), a, sv);
    let rows = linked |> project({
        csn:a.alarm_csn,
        name:sw.device_name |> or(sv.name),
        label:sw.device_name |> or(sv.name) |> unwrap_or("未登记")
    });
    rows |> order_by(asc(rows.csn)) |> truncate(5)
};`;
        const options = { ...integration.options };
        const run = (body, figure = 'Table(data=r)', params = '') => resolve(check(
            params + 'data r=query_remote! {' + body + '};answer tree! {Answer [' + figure + ']};',
            integration.checker, options), {}, {contextContractId: options.contextContractId, model: integration.executor});
        const completion=`let a=from(ic::CurrentAlarm::SOURCE);
            let grouped=a |> group_by({level:deny_none(a.alarm_severity)});
            let totals=grouped |> project({level:grouped.level,n:count()}) |> include_empty();
            totals |> order_by(asc(totals.level))`;
        assert.deepEqual(run(completion).values.r.map(row=>row.n),[0,0,0,0]);
        const retained=run(completion.replace('deny_none','allow_none')).values.r;
        assert.deepEqual(retained.map(row=>row.n).sort(),[0,0,0,0,5]);
        const filteredUnion=`let net=from(ic::NetworkDevice::SOURCE).as!(n) |> filter(n.device_name == "同名交换机");
            let servers=from(ic::ServerDevice::SOURCE).as!(s) |> filter(s.name == "server-2");
            let devices=union_all!(ic::AbstractDevice,[net,servers]);
            let joined=devices |> connect(deny_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(a);
            let events=joined |> project({id:a.alarm_csn});
            events |> order_by(asc(events.id)) |> truncate(10)`;
        assert.deepEqual(run(filteredUnion).values.r.map(row=>row.id),[1,2,3]);
        const population=`let d=from_union!(ic::AbstractDevice,[ic::NetworkDevice::SOURCE,ic::ServerDevice::SOURCE]);
            let selected=d |> filter(deny_none(d.resource_class == ic::ResourceClass::NetworkSwitch));
            let facts=selected |> connect(deny_none(ic::DEVICE_HAS_MAIN_ALARM)).as!(a);
            facts |> group_by({}) |> project({n:count()})`;
        assert.deepEqual(run(population).values.r,[{n:3}]);
        assert.deepEqual(run(population.replace('selected |> connect','d |> connect')).values.r,[{n:4}]);
        const preferred=`let a=from(ic::CurrentAlarm::SOURCE); let d=from(ic::NetworkDevice::SOURCE);
            let matches=a |> filter(exists(ic::ALARM_MAIN_NETWORK_DEVICE,a,d,d.id == ic::NetworkDeviceById("sw-a")));
            matches |> group_by({}) |> project({n:count()})`;
        assert.deepEqual(run(preferred).values.r,[{n:2}]);
        assert.deepEqual(run(preferred.replace('exists(', '!exists(')).values.r,[{n:3}]);
        db.exec("UPDATE EntNetworkElementView SET sn='sw-b' WHERE id='sw-a'");
        assert.deepEqual(run(preferred).values.r,[{n:1}]);
        db.exec("UPDATE EntNetworkElementView SET sn='sn-a' WHERE id='sw-a'");
        const devices = 'let d=from_union!(ic::AbstractDevice,[ic::NetworkDevice::SOURCE,ic::ServerDevice::SOURCE]);';
        const filtered = devices + 'd |> filter(d.resource_kind != excluded) |> group_by({}) |> project({n:count()})';
        for (const variant of ['Server','NetworkDevice']) {
            const value = 'ic::ResourceKind::' + variant;
            const actual = run(filtered, undefined, 'data excluded=' + value + ';').values.r;
            assert.deepEqual(actual,run(filtered.replace('excluded',value)).values.r);
            assert.deepEqual(Object.keys(actual[0]),['n']);
        }
        assert.throws(()=>run(filtered, undefined, 'data excluded="Server";'), /matching business types.*ic::ResourceKind.*String/);
        const selectedReadings = `
            let a=from(ic::ServerKpi::SOURCE).as!(k) |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(server);
            let rows=a |> project({id:server.id,ts:k.server_kpi_ts_raw});
            let b=from(ic::ServerKpi::SOURCE).as!(k2) |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(peer);
            let g=b |> group_by(peer);
            let counts=g |> project({key:peer.id,n:count()});
            let best=counts |> order_by(desc(counts.n),asc(counts.key)) |> top(1);
            let sel=rows |> filter(exists(best));`;
        const trend=selectedReadings+`
            let buckets=sel |> group_by({time:sel.ts,device:sel.id});
            let points=buckets |> project({time:buckets.time,device:buckets.device,n:count()});
            points |> pivot({index:$.time,columns:$.device,values:$.n,max_rows:4,max_columns:2})`;
        assert.deepEqual(run(trend).values.r.map(r=>[r.device,r.n]),[['server-502',1],['server-502',1]]);
        assert.throws(()=>run(trend.replace('filter(exists(', 'filter(!exists(')), /Pivot columns exceed max_columns/);
        assert.throws(()=>run(trend.replace('top(1)','top(3)')), /Pivot columns exceed max_columns/);
        const total=selectedReadings+'sel |> group_by({}) |> project({n:count()})';
        assert.deepEqual(run(total).values.r,[{n:2}]);
        assert.deepEqual(run(total.replace('filter(exists(', 'filter(!exists(')).values.r,[{n:501}]);
        const duplicates=total.replace('counts |> order_by(desc(counts.n),asc(counts.key)) |> top(1)',
            'b |> project({key:peer.id})').replace(/let g=b[^;]+;\s*let counts=g[^;]+;/,'');
        assert.deepEqual(run(duplicates).values.r,[{n:503}]);
        assert.deepEqual(run(duplicates.replace('filter(exists(', 'filter(!exists(')).values.r,[{n:0}]);
        const tenants = devices + 'let t=from(ic::Tenant::SOURCE);';
        const fd=`
            let d=from(ic::NetworkDevice::SOURCE);
            let t=from(ic::Tenant::SOURCE);
            let j=d |> connect(allow_none(ic::NETWORK_DEVICE_BELONGS_TO_TENANT),d,t);
            let g=j |> group_by(d);
            let x=g |> project({id:d.id,status:d.unified_status,tenant:t.tenant_name,n:count()});
            x |> order_by(asc(x.id)) |> top(10)`;
        assert.deepEqual(run(fd).values.r.map(r=>[r.tenant,r.n]),[['甲',1],['甲',1]]);
        assert.throws(()=>run(fd.replace('group_by(d)','group_by(allow_none(t))')));
        const ordinal='let t=from(ic::Tenant::SOURCE); let all=t |> project({id:t.tenant_id}); all |> order_by(asc(all.id)) |> nth(2)';
        assert.deepEqual(run(ordinal).values.r,[{id:'other'}]);
        assert.deepEqual(run(ordinal.replace('nth(2)','nth(4)')).values.r,[]);
        const picked=ordinal+' |> into_opt()';
        const display='if let Some(row)=r [UseValue(ref=row.id)] else ["empty"]';
        assert.match(run(picked,display).answer,/other/);
        assert.match(run(picked.replace('nth(2)','nth(4)'),display).answer,/empty/);
        assert.throws(()=>run(ordinal.replace('nth(2)','nth(0)')),/positive integer/);
        assert.throws(()=>run(ordinal.replace('order_by(asc(all.id)) |> ','')),/order_by/);
        const byTenant = tenants + `
            let j=d |> connect(deny_none(ic::DEVICE_BELONGS_TO_TENANT),d,t);
            let g=j |> group_by({id:t.tenant_id});
            let c=g |> project({id:g.id,n:count()});
            let a=from(ic::Tenant::SOURCE);
            let allrows=a |> project({tid:a.tenant_id});
            let z=allrows |> connect(allow_none(c));
            let o=z |> project({tenant:z.tid,n:(z.n |> unwrap_or(0)) * 2 - (z.n |> unwrap_or(0))});
            o |> order_by(asc(o.tenant)) |> top(10)`;
        assert.deepEqual(run(byTenant).values.r.map(row => row.n), [0,0,504]);
        assert.deepEqual(run(byTenant.replace('top(10)','nth(2)')).values.r,[{tenant:'other',n:0}]);
        const nullableMetrics=byTenant.replace('(z.n |> unwrap_or(0)) * 2 - (z.n |> unwrap_or(0))',
            'ratio(z.n,z.n),growth:growth_rate(z.n,z.n),delta:difference(z.n,z.n)');
        assert.deepEqual(run(nullableMetrics).values.r.map(({n,growth,delta})=>[n,growth,delta]),
            [[null,null,null],[null,null,null],[1,0,0]]);
        const denominator='data totals=query_remote! {let t=from(ic::Tenant::SOURCE);t |> group_by({}) |> project({n:count()}) |> into_opt()};data total=map_opt(totals,$.n);';
        const shares=run(`let t=from(ic::Tenant::SOURCE);let g=t |> group_by({key:t.tenant_id});
            let p=g |> project({key:g.key,share:ratio(count(),total)});
            p |> filter(deny_none(p.share > Ratio(0.25))) |> order_by(desc(p.share)) |> top(3)`,undefined,denominator);
        assert.equal(shares.values.r.length,3);
        assert.match(shares.answer,/33.33%/);
        const byIdentity = byTenant.replace('group_by({id:t.tenant_id})','group_by(t)')
            .replace('id:g.id','id:t.tenant_id');
        assert.deepEqual(run(byIdentity).values.r,run(byTenant).values.r);
        const double = tenants.replace(devices,'let d=from(ic::NetworkDevice::SOURCE);') + `
            let j=d |> connect(deny_none(ic::NETWORK_DEVICE_BELONGS_TO_TENANT),d,t);
            let g=j |> group_by({owner:t,device:d});
            let o=g |> project({id:g.device.id,tenant:g.owner.tenant_name,n:count()});
            o |> order_by(asc(o.id)) |> top(10)`;
        assert.deepEqual(run(double).values.r.map(row=>[row.id,row.tenant,row.n]),[['sw-a','甲',1],['sw-b','甲',1]]);
        const withName = byIdentity.replace('group_by(t)','group_by({owner:t})')
            .replace('id:t.tenant_id','id:g.owner.tenant_id,label:g.owner.tenant_name');
        assert.deepEqual(run(withName).values.r,run(byTenant).values.r);
        const mixed = withName.replace('{owner:t}', '{owner:t,kind:d.resource_kind}')
            .replace('label:g.owner.tenant_name','label:g.owner.tenant_name,kind:g.kind');
        assert.throws(()=>run(mixed),/proven unique right key/);
        const byKind = mixed.slice(0,mixed.indexOf('let a=from'))+'c |> order_by(desc(c.n)) |> top(10)';
        assert.deepEqual(run(byKind).values.r.map(r=>[r.id,r.kind.tag,r.n]),
            [['tenant','Server',502],['tenant','NetworkDevice',2]]);
        assert.throws(()=>run(byKind.replace('g.owner.tenant_name','g.owner.not_a_member')),/Unknown model member/);
        assert.throws(() => run(byTenant.replace('(z.n |> unwrap_or(0))','z.n')), /nonnullable operands/);
        assert.throws(() => run(byTenant.replace('* 2','+ z.tid')), /same business type/);
        const matching = tenants + `
            let a=t |> filter(exists(ic::DEVICE_BELONGS_TO_TENANT,d,t,d.resource_kind == ic::ResourceKind::Server));
            let o=a |> project({id:t.tenant_id});
            o |> order_by(asc(o.id)) |> top(10)`;
        assert.deepEqual(run(matching).values.r.map(row => row.id), ['tenant']);
        const singleHit = matching.replace('d.resource_kind == ic::ResourceKind::Server','d.name == "同名交换机"');
        assert.deepEqual(run(singleHit).values.r.map(row => row.id), ['tenant']);
        assert.deepEqual(run(singleHit.replace('exists(', '!exists(')).values.r.map(row => row.id), ['empty','other']);
        assert.deepEqual(run(matching.replace('exists(', '!exists(')).values.r.map(row => row.id), ['empty','other']);
        const classes = devices + `
            let g=d |> group_by({kind:d.resource_kind});
            let o=g |> project({kind:g.kind,n:count()});
            o |> order_by(desc(o.n))`;
        assert.match(run(classes).answer,/网络设备/);
        assert.match(run(classes,'PieChart(data=r,spec={x:$.kind,value:$.n})').dataDocument,/服务器/);
        for (const symbol of ['ic::ResourceKind','ic::ResourceClass']) {
            const type = integration.checker.types[symbol];
            const contracts = infoContracts(integration.checker, [
                {id:symbol,kind:'Symbol',symbol}, {id:type.name,kind:'Type',type:type.name}
            ]);
            const contract = contracts[symbol].typeContract;
            assert.deepEqual(contract,contracts[type.name]);
            const info = renderInfo({}, {data:{items:[{id:symbol,kind:'Type',facts:{},dari:contract}]}})[0].text;
            for (const variant of type.codec.variants) {
                const label = type.codec.variantLabels[variant];
                assert.ok(label && info.includes(variant+', # '+label),symbol+'::'+variant);
            }
        }
        const program = check(switches + fans + alarmNames +
            'answer tree! { Answer [Table(data=switches), Table(data=fans), Table(data=alarm_names)] };',
            integration.checker, options);
        const result = resolve(program, {}, {
            contextContractId: options.contextContractId, model: integration.executor
        });
        assert.deepEqual(result.values.switches.map(row => [row.id, row.name, row.n]),
            [['sw-a', '同名交换机', 2], ['sw-b', '同名交换机', 0]]);
        assert.deepEqual(result.values.fans.map(row => row.fan_name), ['入选风扇']);
        assert.deepEqual(result.values.alarm_names.map(row => [row.name, row.label]), [
            ['同名交换机', '同名交换机'],
            ['同名交换机', '同名交换机'],
            ['同名交换机', '同名交换机'],
            ['server-1', 'server-1'],
            [null, '未登记'],
        ]);
        assert.equal(program.bindings.get('alarm_names').result.element.fields.name.kind, 'option');
        assert.equal(program.bindings.get('alarm_names').result.element.fields.label.kind, 'scalar');
        const unbounded = `
data rows = query_remote! {
    let k = from(ic::ServerKpi::SOURCE).as!(sample) |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(device);
    let readings = k |> project({id:device.id, ts:sample.server_kpi_ts_raw});
    readings |> top_per({device:readings.id}, desc(readings.ts), 1)
};
answer tree! { Answer [] };`;
        assert.throws(() => check(unbounded, integration.checker, options), /proven result bound/);
        db.exec(`UPDATE V_TENANT SET TENANT_NAME='甲' WHERE REL_TENANT_ID='other';
                 UPDATE EntNetworkElementView SET tenantId='other' WHERE id='sw-a'`);
        const names = tenants + `
            let j=d |> connect(deny_none(ic::DEVICE_BELONGS_TO_TENANT),d,t);
            let g=j |> group_by(t);
            let o=g |> project({name:t.tenant_name});
            o |> order_by(asc(o.name)) |> top(10)`;
        assert.deepEqual(run(names).values.r.map(row => row.name),['甲','甲']);
        assert.deepEqual(run(byIdentity).values.r.map(row => row.n),[0,1,503]);
        db.exec("UPDATE V_TENANT SET TENANT_NAME=NULL WHERE REL_TENANT_ID='other'");
        const filterRows = predicate => run(`
            let t=from(ic::Tenant::SOURCE);
            let f=t |> filter(${predicate});
            let o=f |> project({name:t.tenant_name});
            o |> order_by(asc(o.name)) |> top(10)`).values.r;
        const unknown = 't.tenant_name == "甲"';
        // Both serials are present (Option(String)); both product names are NULL.
        const matched = predicate => run(`
            let a=from(ic::NetworkDevice::SOURCE);
            let f=a |> filter(${predicate});
            let o=f |> project({sn:a.sn});
            o |> order_by(asc(o.sn)) |> top(10)`).values.r.map(r=>r.sn);
        for (const [op, right, expected] of [
            ['||','True',true], ['||','a.sn == "sn-a"',true],
            ['&&','True',null], ['&&','a.sn == "sn-a"',null],
            ['&&','False',false], ['&&','a.sn == "sn-b"',false],
            ['||','False',null], ['||','a.sn == "sn-b"',null],
        ]) {
            const expr = `a.product_name == "A" ${op} ${right}`;
            assert.equal(matched('deny_none('+expr+')').includes('sn-a'),expected===true,expr);
            assert.equal(matched('allow_none('+expr+')').includes('sn-a'),expected!==false,expr);
        }
        assert.throws(() => filterRows(unknown),/Option\(Bool\)/);
        assert.deepEqual(filterRows('deny_none('+unknown+')'),filterRows('('+unknown+') |> unwrap_or(False)'));
        assert.deepEqual(filterRows('allow_none('+unknown+')'),filterRows('('+unknown+') |> unwrap_or(True)'));
        const distribution = (key, output) => tenants + `
            let j=d |> connect(deny_none(ic::DEVICE_BELONGS_TO_TENANT),d,t);
            let g=j |> group_by({name:${key}});
            let o=g |> project({name:${output},n:count()});
            o |> order_by(desc(o.n)) |> top(10)`;
        const kept = distribution('allow_none(t.tenant_name)','g.name');
        const excluded = distribution('deny_none(t.tenant_name)','g.name');
        const projected = distribution('t.tenant_name','deny_none(g.name)');
        const direct = tenants + `
            let j=d |> connect(deny_none(ic::DEVICE_BELONGS_TO_TENANT),d,t);
            let o=j |> project({name:deny_none(t.tenant_name)});
            o |> order_by(asc(o.name)) |> truncate(10)`;
        assert.match(run(direct).answer,/共 503 条，展示 10 条/);
        db.exec("UPDATE EntNetworkElementView SET tenantId=NULL WHERE id='sw-a'");
        const optional = byKind.replace('deny_none(ic::','allow_none(ic::');
        assert.throws(()=>run(optional),/Optional identity requires/);
        const keep = optional.replace('owner:t','owner:allow_none(t)');
        const onlyMatched = optional.replace('owner:t','owner:deny_none(t)');
        assert.deepEqual(run(keep).values.r.filter(r=>r.id===null).map(r=>r.n),[1]);
        assert.equal(run(onlyMatched).values.r.reduce((n,row)=>n+row.n,0),503);
        db.exec("UPDATE EntNetworkElementView SET tenantId='other' WHERE id='sw-a'");
        assert.deepEqual(run(kept).values.r.map(row=>row.n),[503,1]);
        for(const body of [excluded,projected]){
            assert.deepEqual(run(body).values.r.map(row=>row.n),[503]);
            const plan=check('data r=query_remote! {'+body+'};answer tree! {Answer [Table(data=r)]};',integration.checker,options);
            assert.equal(plan.bindings.get('r').result.element.fields.name.kind,'scalar');
        }
        console.log('Remote projection, zero fill, partition ranking, and final row bounds passed');
    } finally {
        await integration.close();
    }
} finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
}
