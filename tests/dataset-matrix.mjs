import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const [model, pattern = ''] = process.argv.slice(2);
const selected = new RegExp(pattern);
const directory = mkdtempSync(join(tmpdir(), 'dataset-matrix-'));
const database = join(directory, 'fixture.sqlite');
const db = new DatabaseSync(database);
const cases = new Set();
const errors = new Map();
let executed = 0;
let rejected = 0;
const A = 'Server1', B = 'Server2', C = 'Storage1a';
const entities = [A,B,C];
const readings = [A,A,B,C,C];
const devices = 'from_union!(ic::AbstractDevice,[ic::ServerDevice::SOURCE,ic::StorageDevice::SOURCE])';
const samples = 'from_union!(ic::DeviceMemorySample,[ic::ServerKpi::SOURCE,ic::StorageDeviceKpi::SOURCE])';
const fans = 'from_union!(ic::Fan,[ic::ServerFan::SOURCE,ic::StorageFan::SOURCE])';
const latest = `${samples} |> top_per({kind:d.resource_kind,id:d.device_id},desc(d.ts),1)`;
const threshold = 'deny_none(d.memory_usage>Percent(80.0))';
const hot = `${latest} |> filter(${threshold})`;
const keys = 'kind:d.resource_kind,id:d.device_id';
const componentKeys = 'kind:d.resource_kind,id:deny_none(d.device_id)';
const unique = values => [...new Set(values)];
const key = row => row.kind.tag + row.id;
function fixture() {
    db.exec(`
        CREATE TABLE PhysicalServerView(id TEXT PRIMARY KEY, oriResId TEXT, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, refParentSubnet TEXT);
        INSERT INTO PhysicalServerView VALUES ('1','s1','X',NULL,0,NULL,NULL),('2','s2','X',NULL,0,NULL,NULL);
        CREATE TABLE HuaweiStorageDevice(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, parentResId TEXT);
        INSERT INTO HuaweiStorageDevice VALUES ('1a','Y',NULL,0,NULL,NULL);
        CREATE TABLE FCSwitchDevice(id TEXT PRIMARY KEY, name TEXT, ipAddress TEXT, unifiedStatus INTEGER, projectId TEXT, parentResId TEXT);
        CREATE TABLE V_SITE(SITE_ID TEXT PRIMARY KEY, NAME TEXT);
        CREATE TABLE EntNetworkElementView(id TEXT PRIMARY KEY,sn TEXT,name TEXT,tenantId TEXT,projectId TEXT);
        INSERT INTO EntNetworkElementView VALUES ('n1','sn1','N','t','p'),('n2','sn2','N','t','p');
        INSERT INTO V_SITE VALUES ('p','Site');
        CREATE TABLE EnterprisePhysicalLink(id TEXT PRIMARY KEY,name TEXT,aNeResId TEXT,zNeResId TEXT,linkStatus INTEGER);
        INSERT INTO EnterprisePhysicalLink VALUES ('a','same','n1','n2',2),('b','same','n2','n1',2);
        CREATE TABLE T_CURRENT_ALARM(CSN INTEGER,MEDN TEXT,MECATEGORY TEXT,TENANTID TEXT,CLEARED INTEGER);
        INSERT INTO T_CURRENT_ALARM VALUES (1,'n1','NetworkElement','t',0),(2,'sn1','NetworkElement','t',0),(3,'n2','NetworkElement','t',0);
        CREATE TABLE NetworkDeviceKPI(resId TEXT);
        CREATE TABLE PonDeviceKPI(resId TEXT,ts TEXT,cpuUsage REAL,memUsage REAL);
        CREATE TABLE EntPonElement(id TEXT PRIMARY KEY,classification TEXT,name TEXT);
        INSERT INTO EntPonElement VALUES ('1','ne.category.olt','X'),('2','ne.category.pon.onu','Y');
        CREATE TABLE ServerDeviceKPI(resId TEXT,tenantId TEXT,ts TEXT,memUsage REAL);
        INSERT INTO ServerDeviceKPI VALUES ('1','t','2026-01-01T00:00:00.000Z',90),('1','t','2026-01-02T00:00:00.000Z',NULL),('2','t','2026-01-03T00:00:00.000Z',81);
        CREATE TABLE StorageDeviceKPI(resId TEXT,ts TEXT,memoryusage REAL);
        INSERT INTO StorageDeviceKPI VALUES ('1a','2026-01-04T00:00:00.000Z',70),('1a','2026-01-05T00:00:00.000Z',85);
        CREATE TABLE PhysicalServerFan(id TEXT PRIMARY KEY,parentResId TEXT,name TEXT,unifiedHealthStatus INTEGER);
        INSERT INTO PhysicalServerFan VALUES ('1','s1','c1',0),('2','s1','c2',0);
        CREATE TABLE SYS_Fan(id TEXT PRIMARY KEY,parentResId TEXT,name TEXT,unifiedHealthStatus INTEGER);
        INSERT INTO SYS_Fan VALUES ('3','1a','c3',0),('4',NULL,'c4',0);
    `);
    const contract = JSON.parse(readFileSync(new URL('../vendors/lab-ontology/model_ic/data/generation-contract.json',import.meta.url)));
    for (const {table,fields} of contract.model.datasets) {
        const names = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(c=>c.name.toLowerCase()));
        if (!names.size) continue;
        for (const {column} of fields) {
            if (!column || names.has(column.toLowerCase())) continue;
            db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" TEXT`);
            names.add(column.toLowerCase());
        }
    }
}

function verifyCoverage() {
    for (let row=1;row<=15;row++) {
        for (const operation of ['P','G','M','X','R','J','U','B']) {
            const id=`I${String(row).padStart(2,'0')}-${operation}`;
            assert(cases.has(id), `Missing ${id}`);
            assert(cases.has(id+'-remote'), `Missing ${id}-remote`);
        }
    }
    for (let left=1;left<=8;left++) {
        for (let right=1;right<=8;right++) {
            for (const operation of ['exists','anti','deny_none','allow_none']) {
                const id=`J-${left}-${right}-${operation}`;
                for (const suffix of ['', '-renamed', '-remote', '-renamed-remote']) {
                    assert(cases.has(id+suffix), `Missing ${id+suffix}`);
                }
            }
        }
    }
    for (let group=1;group<=37;group++) {
        const prefix=`C${String(group).padStart(2,'0')}-`;
        assert([...cases].some(id=>id.startsWith(prefix)), `Missing ${prefix}`);
    }
}

function suite(integration) {
    function test(id, body, expected, answer='Table(data=r)', prelude='') {
        if (!selected.test(id)) return;
        assert(!cases.has(id), id);
        cases.add(id);
        const source = `${prelude}data r=query_remote! {${body}};answer tree! {Answer [${answer}]};`;
        let phase = 'check';
        try {
            const program = check(source, integration.checker, integration.options);
            phase = 'execute';
            if (expected instanceof RegExp) assert.fail('unexpected acceptance');
            const result = resolve(program, {}, {contextContractId:integration.options.contextContractId,model:integration.executor});
            phase = 'values';
            expected(result.values.r,result,program);
            executed++;
        } catch (error) {
            const rejection = phase==='execute' ? expected.runtime : phase==='check' ? expected : undefined;
            if (rejection instanceof RegExp && rejection.test(error.message)) {
                if (id.startsWith('C30-')) {
                    assert.doesNotMatch(error.message,/cast_as/);
                    const positions = [...error.message.matchAll(/- L(\d+):(\d+)/g)].map(match=>match[0]);
                    assert.equal(new Set(positions).size,2,`${id} must report both source locations`);
                }
                rejected++;
                return;
            }
            const message = phase+' '+error.message.replace(/L\d+:\d+/g,'').slice(0,260);
            if (!errors.has(message)) errors.set(message, []);
            errors.get(message).push(id);
            if (pattern) console.error(id, source, error.message.slice(0,700));
        }
    }
    // Normalize left and right names independently. Keep a value other than
    // the matching keys so an incorrect join cannot pass by counting rows.
    const shapes = [
        [devices,entities,'d.name'],
        [`${devices} |> filter(d.resource_kind==ic::ResourceKind::Server)`,[A,B],'d.name'],
        [samples,readings,'d.ts'],
        [latest,entities,'d.ts'],
        [hot,[B,C],'d.ts'],
        [fans,[A,A,C],'d.component_name'],
        [`${samples} |> filter(d.device_id==ic::DeviceById("1") || d.device_id==ic::DeviceById("1a"))`,[A,A,C],'d.ts'],
        [fans,[A,A,C,null],'d.component_name']
    ];
    const payloads = [['X','X','Y'],['X','X'],[1,2,3,4,5],[2,3,5],[3,5],['c1','c2','c3'],[1,2,2],['c1','c2','c3','c4']];
    function side(index, name, rename) {
        const [input,,value] = shapes[index];
        const [root,...tail] = input.split(' |> ');
        const part = name+'src';
        const output = rename ? name+'base' : name;
        let source = `let d=${root}; let ${part}=d ${tail.map(step=>'|> '+step).join(' ')};`;
        if (index===6) {
            source += `let g=${part} |> group_by({${keys},day:case_when((d.memory_usage>Percent(85.0)) |> unwrap_or(False),1,2)});`;
        }
        const projection = index===6 ? 'kind:g.kind,id:g.id,'+name+'v:g.day' : `${index===5?componentKeys:keys},${name}v:${value}`;
        source += `let ${output}=${index===6?'g':part} |> project({${projection}});`;
        if (rename) source += `let ${name}=${output} |> project({${name}k:${output}.kind,${name}i:${output}.id,${name}v:${output}.${name}v});`;
        return source.replace(/\bd\b/g,name+'node').replace(/\bg\b/g,name+'group');
    }
    const normalize = value => typeof value==='string' && value.startsWith('2026-') ? Number(value.slice(8,10)) : value;
    const sorted = rows => rows.map(row=>JSON.stringify(row)).sort();
    for (const rename of [false,true]) {
        for (const [i,[,left]] of shapes.entries()) {
            for (const [j,[,right]] of shapes.entries()) {
                const leftPlan = side(i,'l',rename);
                const rightPlan = side(j,'rgt',rename);
                const prelude = `data l=query_remote! {${leftPlan}l};data rgt=query_remote! {${rightPlan}rgt};`;
                for (const op of ['exists','anti','deny_none','allow_none']) {
                    const id = `J-${i+1}-${j+1}-${op}`+(rename?'-renamed':'');
                    const taking = op.endsWith('_none');
                    const pipeline = taking ? `connect(${op}(rgt))` : `filter(${op==='anti'?'!':''}exists(rgt))`;
                    const columns = rename?'kind:l.lk,id:l.li':'kind:l.kind,id:l.id';
                    const body = `let m=l |> ${pipeline}; let z=m |> project({${columns},lv:l.lv${taking?',rv:rgt.rgtv':''}}); z |> order_by(asc(z.id)) |> top(100)`;
                    const wanted = left.flatMap((item,n)=>{
                        const peer = item===null ? -1 : right.indexOf(item);
                        if (op!=='allow_none' && (peer<0)!==(op==='anti')) return [];
                        return [[item,payloads[i][n],taking ? payloads[j][peer]??null : null]];
                    });
                    const ambiguous = taking && unique(right).length!==right.length;
                    const verify = ambiguous ? /unique right key/ : rows=>assert.deepEqual(
                        sorted(rows.map(r=>[r.id===null?null:key(r),normalize(r.lv),normalize(r.rv??null)])),sorted(wanted));
                    test(id,leftPlan+rightPlan+body,verify);
                    test(id+'-remote',body,verify,undefined,prelude);
                }
            }
        }
    }
    const sameKeys = expected => rows => assert.deepEqual(rows.map(key).sort(), [...expected].sort());
    const ordered = ' |> order_by(asc(z.id)) |> top(100)';
    const grouped = `let s=${samples}; let g=s |> group_by({kind:s.resource_kind,id:s.device_id}); let x=g |> project({kind:g.kind,id:g.id,n:count()});`;
    const projectSamples = `let s=${samples}; let x=s |> project({kind:s.resource_kind,id:s.device_id,t:s.ts});`;
    const raw = input => {
        const [root,...steps]=input.split(' |> ');
        return `let d=${root}; let x=d ${steps.map(step=>'|> '+step).join(' ')};`;
    };
    const owned = `let f=${fans}; let x=f |> project({kind:f.resource_kind,id:deny_none(f.device_id),component:f.component_name});`;
    const normalizedKeys = 'kind:x.kind,id:x.id';
    const sourceKeys = 'kind:x.resource_kind,id:x.device_id';
    const groupedEvents = side(6,'x',false);
    const expanded = `let d=${devices}; let f=${fans}; let rows=f |> project({kind:f.resource_kind,id:deny_none(f.device_id),component:f.component_name});
        let joined=rows |> connect(deny_none(d));let x=joined |> project({kind:rows.kind,id:rows.id,component:rows.component});`;
    const inputs = [
        [raw(devices), entities, sourceKeys, 'name'],
        [raw(shapes[1][0]), [A,B], sourceKeys, 'name'],
        [raw(samples), readings, sourceKeys, 'ts'],
        [projectSamples, readings, normalizedKeys, 't'],
        [projectSamples.replace('kind:s.resource_kind,',''), readings, 'id:x.id', 't'],
        [raw('from_union!(ic::DeviceMemorySample,ic::DeviceMemorySample::ALL)'), readings, sourceKeys, 'ts'],
        [raw(latest), entities, sourceKeys, 'ts'],
        [raw(latest.replace('desc(d.ts),1','desc(d.ts),2')), readings, sourceKeys, 'ts'],
        [raw(hot), [B,C], sourceKeys, 'ts'],
        [grouped, entities, normalizedKeys, 'n'],
        [groupedEvents, [A,A,C], normalizedKeys, 'xv'],
        [owned, [A,A,C], normalizedKeys, 'component'],
        [expanded, [A,A,C], normalizedKeys, 'component'],
        [projectSamples.replace('let x=', 'let p=')+'let x=p |> order_by(desc(p.t)) |> top(1);', [C], normalizedKeys, 't'],
        [`let s=${samples}; let x=s |> project({kind:s.resource_kind,id:s.device_id}) |> distinct();`,entities,normalizedKeys,'id']
    ];
    const entitySide = `let e=${devices}; let base=e |> project({kind:e.resource_kind,id:e.device_id,label:e.name});`;
    const missing = /完整身份|identity|身份键/;
    const emptyDisplay = 'if let Some(row)=r [UseValue(ref=row.id)] else ["empty"]';
    for (const [index,[source,values,fields,term]] of inputs.entries()) {
        const tag = `I${String(index+1).padStart(2,'0')}-`;
        const idOnly = index===4;
        const identity = row => idOnly ? entities.find(value=>value.endsWith(row.id)) : key(row);
        const verifyIds = expected => rows => assert.deepEqual(rows.map(identity).sort(), [...expected].sort());
        const project = `let z=x |> project({${fields}});`;
        const distinctKeys = unique(values);
        function consume(operation,body,verify,answer) {
            test(tag+operation,source+body,verify,answer);
            test(tag+operation+'-remote',body,verify,answer,`data x=query_remote! {${source}x};`);
        }
        consume('P',project+'z'+ordered, verifyIds(values));
        const keysByGroup = idOnly ? 'id:g.id' : fields===sourceKeys ? 'kind:g.resource_kind,id:g.device_id' : 'kind:g.kind,id:g.id';
        const groups = `let groups=x |> group_by(x);let z=groups |> project({${keysByGroup.replaceAll('g.','groups.')},n:count()});z${ordered}`;
        consume('G',groups,rows=>assert.deepEqual(sorted(rows.map(row=>[identity(row),row.n])),sorted(distinctKeys.map(k=>[k,values.filter(v=>k===v).length]))));
        const select = `let z=m |> project({kind:base.kind,id:base.id}); z${ordered}`;
        consume('M',entitySide+'let m=base |> connect(deny_none(x));'+select,
            values.length===distinctKeys.length?sameKeys(values):/unique right key/);
        consume('X',entitySide+'let m=base |> filter(exists(x));'+select,sameKeys(distinctKeys));
        const rank=`let picks=x |> top_per(x,desc(x.${term}),1); let z=picks |> project({${fields.replaceAll('x.','picks.')}}); z${ordered}`;
        consume('R',rank,verifyIds(distinctKeys));
        if(index<2) {
            const children=owned.replace('let x=', 'let parts=');
            consume('J',children+`let m=parts |> connect(deny_none(x)); let z=m |> project({kind:parts.kind,id:parts.id});z${ordered}`,sameKeys(index===0?[A,A,C]:[A,A]));
        } else {
            consume('J',entitySide+`let m=x |> connect(deny_none(base));let z=m |> project({${fields},host:base.label});z${ordered}`,rows=>{
                verifyIds(values)(rows);
                for(const row of rows) assert.equal(row.host,identity(row)===C?'Y':'X');
            });
        }
        consume('B',project+'z |> into_opt()',index===13 ? row=>assert.equal(key(row.value),C) : /one row|single row|at most one|上界|至多一行|0\.\.1/,emptyDisplay);
    }

    function unionQuery(target,branches,projection='kind:u.resource_kind,id:u.device_id') {
        return `${branches} let u=union_all!(ic::${target},[a,b]);let z=u |> project({${projection}});z${ordered}`;
    }
    function unionCase(tag,target,branches,verify) {
        test(tag,unionQuery(target,branches),verify);
        const selection=`data a=query_remote! {${branches}a};data b=query_remote! {${branches}b};`;
        test(tag+'-remote',unionQuery(target,''),verify,undefined,selection);
    }
    const entityBranches = 'let a=from(ic::ServerDevice::SOURCE);let b=from(ic::StorageDevice::SOURCE);';
    unionCase('I01-U','AbstractDevice',entityBranches,sameKeys(entities));
    unionCase('I02-U','AbstractDevice','let a=from(ic::PonDevice::OLT);let b=from(ic::PonDevice::ONU);',sameKeys(['PonElement1','PonElement2']));
    unionCase('I03-U','DeviceMemorySample','let a=from(ic::ServerKpi::SOURCE);let b=from(ic::StorageDeviceKpi::SOURCE);',sameKeys(readings));
    for(const i of [4,5,10,11,12,15]) {
        const target = i===12?'Fan':'DeviceMemorySample';
        const other = i===12?'ServerFan::SOURCE':'ServerKpi::SOURCE';
        unionCase(`I${String(i).padStart(2,'0')}-U`,target,inputs[i-1][0]+`let a=x;let b=from(ic::${other});`,/union_all! requires a remote Dataset branch/);
    }
    const split = `let a=x |> filter(x.resource_kind==ic::ResourceKind::Server);let b=x |> filter(x.resource_kind==ic::ResourceKind::Storage);`;
    for(const i of [6,7,8,9,14]) {
        const source=i===14?`let d=${samples};let x=d |> order_by(desc(d.ts)) |> top(1);`:inputs[i-1][0];
        unionCase(`I${String(i).padStart(2,'0')}-U`,'DeviceMemorySample',source+split,sameKeys(inputs[i-1][1]));
    }
    const expandedBranches = `let sv=from(ic::ServerDevice::SOURCE);let a=sv |> connect(deny_none(ic::FAN_PARENT_SERVER)).as!(sf);
        let st=from(ic::StorageDevice::SOURCE);let b=st |> connect(deny_none(ic::STORAGE_DEVICE_HAS_STORAGE_FAN)).as!(tf);`;
    unionCase('I13-U','Fan',expandedBranches,sameKeys([A,A,C]));

    const equals = expected => actual=>assert.deepEqual(actual,expected);
    const hotFans = `${raw(hot)}let f=${fans};let matched=f |> connect(deny_none(x));
        let z=matched |> project({id:f.component_name,usage:x.memory_usage});z${ordered}`;
    const withAlias=hotFans.replace('connect(deny_none(x))','connect(deny_none(x)).as!(h)').replace('usage:x.memory_usage','usage:h.memory_usage');
    test('C04-alias',withAlias,equals([{id:'c3',usage:85}]));
    const narrowed = hotFans.split('let z=')[0]+'let g=matched |> group_by({kind:f.resource_kind,id:f.device_id});let z=g |> project({id:g.id,n:count()});z'+ordered;
    test('C04-narrowed',narrowed,equals([{id:'1a',n:1}]));
    test('C04-owner', hotFans, equals([{id:'c3',usage:85}]));
    test('C04-left', hotFans.replace('deny_none(x)','allow_none(x)'),equals([
        {id:'c1',usage:null},{id:'c2',usage:null},{id:'c3',usage:85},{id:'c4',usage:null}
    ]));
    test('C04-owner-as-row',hotFans.replace('f |> connect(deny_none(x))','x |> connect(deny_none(f))'),/可空|unique right key/);
    test('C04-membership',hotFans.replace('connect(deny_none(x))','filter(exists(x))').replace(',usage:x.memory_usage',''),equals([{id:'c3'}]));
    // Moving a subexpression across a query boundary must commute with all consumers.
    const population = `data selected=query_remote! {${raw(hot)}x |> project({${sourceKeys},usage:x.memory_usage})};`;
    const fanSource = `let d=${fans};`;
    const finish = `let z=m |> project({id:d.component_name});z${ordered}`;
    const onlyMatch = equals([{id:'c3'}]);
    for (const [name,op,want] of [
        ['exists','filter(exists(selected))',onlyMatch],
        ['overlap','filter(exists(selected) || exists(selected))',onlyMatch],
        ['negated','filter(!exists(selected) && !exists(selected))',equals([{id:'c1'},{id:'c2'},{id:'c4'}])],
        ['anti','filter(!exists(selected))',equals([{id:'c1'},{id:'c2'},{id:'c4'}])],
        ['inner','connect(deny_none(selected))',onlyMatch],
        ['left','connect(allow_none(selected))',equals(['c1','c2','c3','c4'].map(id=>({id})))],
        ['both','filter(exists(selected)) |> connect(deny_none(selected)).as!(sel)',onlyMatch]
    ]) {
        test('C33-'+name,fanSource+`let m=d |> ${op};`+finish,want,undefined,population);
        test('C33-alias-'+name,fanSource+`let a=selected;let m=d |> ${op.replaceAll('selected','a')};`+finish,want,undefined,population);
    }
    test('C33-chain','middle |> group_by({}) |> project({n:count()})',equals([{n:2}]),undefined,
        population+'data middle=query_remote! {selected |> filter(deny_none(selected.usage > Percent(0.0)))};');
    test('C33-materialized','selected |> group_by({}) |> project({n:count()})',/proven result bound/,'Table(data=selected),Table(data=r)',population);
    const bounded=population.replace('})};','}) |> order_by(asc(x.device_id)) |> top(1)};');
    test('C33-shared','selected |> group_by({}) |> project({n:count()})',(rows,result)=>{
        assert.equal(result.values.selected.length,1);
        assert.deepEqual(rows,[{n:1}]);
    },'Table(data=selected),Table(data=r)',bounded);
    test('C33-diamond','a |> filter(exists(b)) |> group_by({}) |> project({n:count()})',equals([{n:2}]),undefined,
        population+'data a=query_remote! {selected};data b=query_remote! {selected};');
    test('C33-reuse',fanSource+'let m=d |> filter(exists(selected)) |> connect(deny_none(selected)).as!(s);'+
        `let z=m |> project({id:d.component_name,value:s.usage});z${ordered}`,equals([{id:'c3',value:85}]),undefined,population);
    test('C33-global','selected |> group_by({}) |> project({n:count()})',/Duplicate declaration/,undefined,
        'data selected=1;'+bounded);
    test('C33-shadow',`let selected=${devices};selected |> group_by({}) |> project({n:count()})`,/proven result bound/,undefined,population);
    const owners=raw(samples)+`let g=x |> group_by(x);let z=g |> project({kind:g.resource_kind,id:g.device_id,title:g.name,n:count()});z${ordered}`;
    test('subject-attributes',owners,rows=>{
        sameKeys(entities)(rows);
        for(const row of rows) {
            assert.equal(row.title,key(row)===C?'Y':'X');
            assert.equal(row.n,readings.filter(id=>id===key(row)).length);
        }
    });
    test('subject-aggregate',owners.replace('title:g.name','peak:max(g.memory_usage)'),rows=>{
        sameKeys(entities)(rows);
        const expected=new Map([[A,90],[B,81],[C,85]]);
        for(const row of rows)assert.equal(row.peak,expected.get(key(row)));
    });
    for(const member of ['ts','cpu_usage','memory_usage'])
        test('subject-reject-'+member,owners.replace('title:g.name','title:g.'+member),/does not determine/);
    const observed = `${raw(samples)}let projected=x |> project({${sourceKeys},t:x.ts,v:x.memory_usage});`;
    for(const [stage,source,column] of [['model',raw(samples),'x.resource_kind'],['projected',observed,'projected.kind']]) {
        const [input,name]=column.split('.');
        test('single-group-'+stage,source+`let g=${input} |> group_by(${column});let z=g |> project({id:g.${name},n:count()});z${ordered}`,
            rows=>assert.deepEqual(rows.map(row=>row.n).sort(),[2,3]));
    }
    test('C33-mixed',observed+`let z=projected |> filter(exists(projected) || projected.id==ic::DeviceById("1"));z${ordered}`,
        rows=>{sameKeys(readings)(rows);assert.deepEqual(Object.keys(rows[0]).sort(),['id','kind','t','v']);});
    const present='(projected.v>Percent(80.0))';
    const tally = ' |> group_by({}) |> project({n:count()})';
    const count = n=>equals([{n}]);
    for(const [policy,n] of [['deny_none',3],['allow_none',4]]) {
        test('C10-count-'+policy,observed+`projected |> group_by({}) |> project({n:count_if(${policy}(${present}))})`,count(n));
    }
    const dayGroups=bucket=>observed+`let g=projected |> group_by({day:${bucket}});let z=g |> project({id:g.day,n:count()});z${ordered}`;
    test('calendar-utc',dayGroups('utc_bucket(projected.t,CalendarUnit::Day)'),
        rows=>assert.deepEqual(rows.map(r=>r.id),[1,2,3,4,5].map(day=>`2026-01-0${day}T00:00:00.000Z`)));
    test('calendar-zoned',dayGroups('calendar_bucket(projected.t,CalendarUnit::Day,zone)'),
        rows=>assert.equal(rows[0].id,'2025-12-31T16:00:00.000Z'),undefined,'data zone=TimeZone("Asia/Shanghai");');
    test('calendar-type',dayGroups('utc_bucket(projected.id,CalendarUnit::Day)'),/DateTimeUtc/);
    test('C10-boolean',observed+`projected |> filter(is_some(projected.v)) |> filter(${present})${tally}`,(rows,_result,program)=>{
        assert.deepEqual(rows,[{n:3}]);
        assert.deepEqual(program.warnings,[]);
    });
    test('C10-boolean-negated-warning',observed+`projected |> filter(projected.v != Percent(80.0))${tally}`,(rows,_result,program)=>{
        assert.deepEqual(rows,[{n:4}]);
        assert.equal(program.warnings.length,1);
        assert.equal(program.warnings[0].code,'nullable-negation-predicate');
    });
    for(const [policy,n] of [['deny_none',4],['allow_none',5]]) {
        test('C10-boolean-negated-'+policy,observed+`projected |> filter(${policy}(projected.v != Percent(80.0)))${tally}`,(rows,_result,program)=>{
            assert.deepEqual(rows,[{n}]);
            assert.deepEqual(program.warnings,[]);
        });
    }
    test('C10-fallback-then-and',observed+`projected |> filter(${present} |> unwrap_or(False) && True)${tally}`,count(3));
    test('C10-narrow',observed+`let ok=projected |> project({v:deny_none(projected.v)});ok |> filter(ok.v>Percent(80.0))${tally}`,count(3));
    for(const [operator,constant,noneFalse,noneTrue] of [['||','True',5,5],['||','False',3,4],['&&','True',3,4],['&&','False',0,0]]) {
        for(const reverse of [false,true]) {
            const predicate=(reverse?[constant,present]:[present,constant]).join(' '+operator+' ');
            for(const [policy,n] of [['deny_none',noneFalse],['allow_none',noneTrue]]) {
                test(`C11-${operator}-${constant}-${reverse}-${policy}`,observed+`projected |> filter(${policy}(${predicate}))${tally}`,count(n));
            }
        }
    }
    // Selection by a scalar aggregate preserves the input grain, including ties.
    const counts = observed + `let g=projected |> group_by({kind:projected.kind,id:projected.id});
        let totals=g |> project({kind:g.kind,id:g.id,n:count()});`;
    for (const [op, comparison, global, partitioned] of [
        ['max','==',[A,C],[A,C]], ['min','==',[B],[B,C]],
        ['avg','>=',[A,C],[A,C]], ['sum','==',[],[C]]
    ]) {
        for (const [scope, arg, expected] of [['global','',global],['partition',',totals.kind',partitioned]]) {
            const body = counts + `let z=totals |> filter(totals.n ${comparison} ${op}(totals.n${arg}));z${ordered}`;
            test(`C34-${op}-${scope}`,body,rows=>assert.deepEqual(rows.map(key).sort(),expected));
        }
    }
    test('C34-mismatch',counts+`let z=totals |> filter(totals.id == max(totals.n));z${ordered}`,/business type/);
    // The grain of a device determines its label and the unique site it references.
    const bySite = `let d=from(ic::NetworkDevice::SOURCE);
        let x=d |> connect(deny_none(ic::NETWORK_DEVICE_LOCATED_AT_SITE)).as!(site);
        let g=x |> group_by({id:d.id,label:d.device_name,site:site.site_id,display:site.site_name});
        let pts=g |> project({id:g.id,site:g.site,n:count()});
        pts |> pivot({index:$.site,columns:$.id,values:$.n,max_rows:5,max_columns:5})`;
    test('C35-dependent',bySite,rows=>assert.deepEqual(rows.map(r=>r.id).sort(),['n1','n2']));
    test('C35-ordered',bySite.replace('pts |> pivot','pts |> order_by(desc(pts.n)) |> pivot'),
        rows=>assert.deepEqual(rows.map(r=>r.id).sort(),['n1','n2']));
    test('C35-non-key',bySite.replace('id:g.id','id:g.label'),/pivot/);
    const hiddenSite=bySite.replace('site:g.site','site:g.label');
    test('C35-transitive',hiddenSite,rows=>assert.deepEqual(rows.map(r=>r.id).sort(),['n1','n2']));
    const noDevice = bySite.replace('id:g.id','id:g.label');
    test('C35-many',noDevice.replace('let d=from(ic::NetworkDevice::SOURCE);','let site=from(ic::Site::SOURCE);')
        .replace('x=d |>','x=site |>').replace('as!(site)','as!(d)').replace('n:count()','n:count_distinct(d.id)'),/pivot/);
    test('C35-missing-component',counts.replace('id:projected.id','id:projected.id,t:projected.t')+
        `totals |> pivot({index:$.kind,columns:$.id,values:$.n,max_rows:5,max_columns:5})`,/pivot/);
    const daily=`let g=projected |> group_by({kind:projected.kind,id:projected.id});let a=g |> project({v:avg(projected.v)});`;
    test('C13-weighted',observed+'projected |> group_by({}) |> project({v:avg(projected.v)})',equals([{v:81.5}]));
    test('C13-equal',observed+daily+'a |> group_by({}) |> project({v:avg(a.v)})',rows=>assert(Math.abs(rows[0].v-248.5/3)<1e-8));
    const empty=observed+'let none=projected |> filter(deny_none(projected.v>Percent(99.0)));';
    test('C13-empty-global',empty+'none'+tally,count(0));
    test('C13-empty-key',empty+'let g=none |> group_by({id:none.id});let z=g |> project({id:g.id,n:count()});z'+ordered,equals([]));
    const ages = rows=>rows.map(r=>normalize(r.t)).sort();
    const timestamps='let z=x |> project({id:x.device_id,t:x.ts});z'+ordered;
    test('C15-latest',raw(hot)+timestamps,rows=>assert.deepEqual(ages(rows),[3,5]));
    test('C15-first-filter',raw(latest.replace(' |> top_per',` |> filter(${threshold}) |> top_per`))+timestamps,rows=>assert.deepEqual(ages(rows),[1,3,5]));
    test('C16-twice',raw(latest+' |> top_per(d,desc(d.ts),1)')+timestamps,rows=>assert.deepEqual(ages(rows),[2,3,5]));
    const servers='let sv=from(ic::ServerDevice::SOURCE);';
    const children=' |> connect(deny_none(ic::FAN_PARENT_SERVER)).as!(fan);';
    const showFans='let z=rows |> project({id:fan.server_fan_name});z'+ordered;
    test('C17-limit-first',servers+'let first=sv |> order_by(asc(sv.id)) |> top(1);let rows=first'+children+showFans,equals([{id:'c1'},{id:'c2'}]));
    test('C17-expand-first',servers+'let rows=sv'+children+showFans.replace('top(100)','top(1)'),equals([{id:'c1'}]));
    const selectedChildren = `let sk=from(ic::ServerKpi::SOURCE);
        let servers=sk |> connect(deny_none(ic::SERVER_KPI_OF_SERVER)).as!(sv);
        let s=servers |> top_per(sv,desc(sk.server_kpi_ts_raw),1) |> filter(deny_none(sk.server_memory_sample>Percent(80.0)));
        let a=s |> connect(deny_none(ic::FAN_PARENT_SERVER)).as!(sf);
        let tk=from(ic::StorageDeviceKpi::SOURCE);
        let stores=tk |> connect(deny_none(ic::STORAGE_DEVICE_HAS_KPI)).as!(st);
        let t=stores |> top_per(st,desc(tk.ts),1) |> filter(deny_none(tk.memory_usage>Percent(80.0)));
        let b=t |> connect(deny_none(ic::STORAGE_DEVICE_HAS_STORAGE_FAN)).as!(tf);`;
    const rankedChildren=unionQuery('Fan',selectedChildren,'id:u.component_name');
    test('C18-align-endpoint',rankedChildren,equals([{id:'c3'}]));
    test('C18-align-duplicates',rankedChildren.replaceAll('),1) |> filter','),2) |> filter'),equals([{id:'c1'},{id:'c2'},{id:'c3'}]));

    const identityUnion=entityBranches+`let sw=union_all!(ic::AbstractDevice,[a,b]);let g=sw |> group_by(sw);
        let z=g |> project({kind:g.resource_kind,id:g.device_id,title:g.name,n:count()});z${ordered}`;
    test('union-identity-members',identityUnion,rows=>{
        sameKeys(entities)(rows);
        for(const row of rows)assert.equal(row.title,key(row)===C?'Y':'X');
    });
    const duplicate = unionQuery('AbstractDevice',entityBranches).replace('[a,b]','[a,a]');
    test('C19-reverse',unionQuery('AbstractDevice',entityBranches).replace('[a,b]','[b,a]'),sameKeys(entities));
    test('C19-overlap',duplicate,sameKeys([A,A,B,B]));
    const duplicateMatch = duplicate.split(';z |>')[0]+`;${entitySide}let m=base |> connect(deny_none(z));m${tally}`;
    test('C19-nonunique',duplicateMatch,/unique right key/);
    test('C19-recovered',duplicateMatch.replace('let m=base','let gg=z |> group_by(z);let reduced=gg |> project({kind:gg.kind,id:gg.id,n:count()});let m=base').replace('deny_none(z)','deny_none(reduced)'),count(2));
    const selectPage = observed+'projected |> order_by(asc(projected.t)) |> truncate(2)';
    test('C23-page',selectPage,rows=>assert.deepEqual(ages(rows),[1,2]));
    test('C23-postfilter',` ${observed}let page=projected |> order_by(asc(projected.t)) |> truncate(2);page |> filter(page.id==ic::DeviceById("1"))`,/changing the selected rows|截取/);
    const nth = observed+'projected |> order_by(asc(projected.t)) |> nth(2) |> into_opt()';
    test('C24-nth',nth,row=>assert.equal(normalize(row.value.t),2),emptyDisplay);
    test('C24-empty',nth.replace('nth(2)','nth(6)'),equals({tag:'None'}),emptyDisplay);
    test('C24-terminal',`let opt=${nth.slice(observed.length)};opt |> filter(opt.id==ic::DeviceById("1"))`.replace('let opt=',observed+'let opt='),/into_opt must end|into_opt.*末/);
    const lookup = entitySide+'let z=base |> lookup_identity(base.id,base.kind,"title");z'+ordered;
    test('C25-name',lookup,rows=>assert.deepEqual(rows.map(r=>r.title).sort(),['X','X','Y']));
    const labels = `data labels=query_remote! {${entitySide}base |> lookup_identity(base.id,base.kind,"title")};`;
    const titles = rows=>assert.deepEqual(rows.map(r=>r.title).sort(),['X','X','Y']);
    test('C36-distinct',lookup.replace('base |> lookup_identity','base |> distinct() |> lookup_identity'),titles);
    test('C36-distinct-non-key',observed+`let unique=projected |> distinct();
        let z=unique |> lookup_identity(unique.id,unique.kind,"title");z${ordered}`,rows=>{
            sameKeys(readings)(rows);
            for(const row of rows) assert.equal(row.title,key(row)===C?'Y':'X');
        });
    test('C36-mismatched-domain',observed+`let z=projected |> lookup_identity(projected.id,projected.t,"title");z${ordered}`,/identity|domain|key/);
    test('C25-project',`let z=labels |> project({id:labels.id,title:labels.title});z${ordered}`,titles,undefined,labels);
    test('C25-link',`${raw(latest)}let m=x |> connect(deny_none(labels));
        let z=m |> project({id:x.device_id,title:labels.title});z${ordered}`,titles,undefined,labels);
    test('C25-missing',lookup.replace('kind:e.resource_kind,',''),/kind/);
    const pair=`let a=from(ic::ServerKpi::SOURCE);let b=from(ic::ServerKpi::SOURCE);
        let both=a |> pair(b) |> filter(deny_none(a.server_memory_sample>Percent(80.0))) |> group_by({before:a,after:b});
        let z=both |> project({before:avg(a.server_memory_sample),after:avg(b.server_memory_sample)});
        z |> order_by(desc(difference(z.after,z.before))) |> top(10)`;
    test('C26-populations',pair,rows=>assert.deepEqual(sorted(rows),sorted([{before:90,after:90},{before:81,after:81}])));
    test('C26-alias',pair.replace('pair(b)','pair(a)'),/independent/);
    for(const [stage,src] of [['model',raw(samples)],['rank',raw(latest)],['union',raw(hot)]]) {
        test('C29-'+stage,src+'x |> filter(deny_none(x.memory_usage>Watts(80.0)))'+tally,/Percent|Watts|Cannot compare|business type/);
    }
    test('C30-projection',servers+'sv |> project({one:sv.bad_one,two:sv.bad_two})',/bad_one[\s\S]*bad_two/);
    test('C30-branches',unionQuery('AbstractDevice','let a=from(ic::ServerKpi::SOURCE);let b=from(ic::StorageDeviceKpi::SOURCE);'),/ServerKpi::SOURCE[\s\S]*StorageDeviceKpi::SOURCE/);
    test('C31-visibility',projectSamples+'x |> project({gone:s.memory_usage})',/not an input|离开|投影/);
    test('C31-alias',`let rows=${samples}.as!(q);let z=rows |> project({kind:q.resource_kind,id:q.device_id});z${ordered}`,sameKeys(readings));
    for(const n of [110,111,500,501]) {
        const result = n<=500 ? sameKeys(readings) : /500/;
        test('C32-'+n,projectSamples+`x |> order_by(asc(x.t)) |> top(${n})`,result,'Table(data=r)');
    }

    const subset='let e=from(ic::PonDevice::SOURCE);let child=from(ic::PonDevice::OLT);let hits=e |> filter(exists(child));let z=hits |> project({id:e.id});z'+ordered;
    test('C01-subset',subset,equals([{id:'1'}]));
    test('C01-other',subset.replace('ic::PonDevice::OLT','ic::ServerDevice::SOURCE'),missing);
    const doubled=entitySide+`let d2=${devices};let right=d2 |> project({rk:d2.resource_kind,ri:d2.device_id});
        let both=base |> connect(deny_none(right));`;
    const probe=`let g=mixed |> group_by(mixed);let z=g |> project({id:g.id,n:count()});z${ordered}`;
    test('C02-mixed',doubled+'let mixed=both |> project({kind:base.kind,id:right.ri});'+probe,rows=>assert.equal(rows.length,3));
    test('C02-lost',entitySide+'let mixed=base |> project({kind:base.kind,id:base.label});'+probe,missing);
    test('C03-ambiguous',doubled+'let mixed=both;'+probe,/多个身份/);
    test('C03-explicit',doubled+'let mixed=both |> project({kind:base.kind,id:base.id});'+probe,rows=>assert.equal(rows.length,3));
    test('C03-both',doubled+'let mixed=both;'+probe.replace('group_by(mixed)','group_by({kind:mixed.kind,id:mixed.id})'),rows=>assert.equal(rows.length,3));
    const countParts = servers+`let f=from(ic::ServerFan::SOURCE);let j=sv |> connect(allow_none(ic::FAN_PARENT_SERVER),f,sv);
        let grouped=j |> group_by(sv);let z=grouped |> project({id:sv.id,n:count(f.server_fan_id)});z${ordered}`;
    test('C05-empty',countParts,equals([{id:'1',n:2},{id:'2',n:0}]));
    test('C05-matched',countParts.replace('allow_none','deny_none'),equals([{id:'1',n:2}]));
    const existsParts='exists(ic::FAN_PARENT_SERVER,f,sv,is_some(f.unified_health_status))';
    const partTally=predicate=>servers+`let f=from(ic::ServerFan::SOURCE);sv |> filter(${predicate})${tally}`;
    test('C06-duplicates',partTally(existsParts),count(1));
    test('C06-two',partTally(existsParts.slice(0,-1)+',2)'),count(1));
    test('C06-three',partTally(existsParts.slice(0,-1)+',3)'),count(0));
    test('C07-or',partTally(`${existsParts} || sv.name=="X"`),count(2));
    test('C07-negative',partTally('!'+existsParts),count(1));
    test('C12-two-level',groupedEvents+'let group2=x |> group_by(x);let z=group2 |> project({kind:group2.kind,id:group2.id,n:count()});z'+ordered,
        rows=>assert.deepEqual(rows.map(r=>r.n).sort(),[1,2]));
    const dependencies = `let e=${devices};let g=e |> group_by(e);let z=g |> project({id:e.device_id,title:e.name,n:count()});z${ordered}`;
    test('C14-dependent',dependencies,rows=>assert.deepEqual(rows.map(r=>r.title).sort(),['X','X','Y']));
    test('C14-undetermined',dependencies.replace('group_by(e)','group_by({k:e.resource_kind})'),/group|分组/);
    const traits=`let d=from_union!(ic::AbstractDevice + ?ic::WithFan,[ic::ServerDevice::SOURCE,ic::PonDevice::SOURCE]);let z=d |> project({id:d.device_id,n:count(d.fans)});z${ordered}`;
    test('C20-optional',traits,rows=>assert.deepEqual(rows.map(r=>r.n).sort(),[0,2,null,null]));
    test('C20-required',traits.replace('?ic::','ic::'),rows=>assert.deepEqual(rows.map(r=>r.n).sort(),[0,2]));
    test('C21-unpublished',unionQuery('Fan',entityBranches),/cannot align/);
    test('C21-fabricated',unionQuery('AbstractDevice','let s=from(ic::ServerDevice::SOURCE);let a=s |> project({device_id:s.id,name:s.name});let b=from(ic::StorageDevice::SOURCE);'),/source identity grain/);
    const limitPer=observed+entitySide+`let best=base |> order_by(asc(base.id),asc(base.label)) |> top(2);
        let selected=projected |> filter(exists(best));selected |> truncate_per({k:selected.kind,id:selected.id},desc(selected.t),2) |> order_by(asc(selected.t)) |> top(4)`;
    test('C22-bounded',limitPer,rows=>assert.deepEqual(ages(rows),[1,2,4,5]));
    test('C22-negative',limitPer.replace('exists(best)','!exists(best)'),/partition count bound/);
    const fixedKind='base.kind==ic::ResourceKind::Server';
    const fixedId='base.id==ic::DeviceById("1")';
    for(const [name,filters] of Object.entries({
        idOnly:`filter(${fixedId})`,
        fixed:`filter(${fixedKind} && ${fixedId})`,
        split:`filter(${fixedId}) |> filter(${fixedKind})`,
        negated:'filter(!(base.kind!=ic::ResourceKind::Server || base.id!=ic::DeviceById("1")))',
    })) {
        const subset=entitySide+`let picked=base |> ${filters};`;
        test(`C22-${name}`,subset+'picked |> into_opt()',row=>assert.equal(key(row.value),A),emptyDisplay);
        test(`C22-${name}-group`,subset+`let g=picked |> group_by({kind:picked.kind,id:picked.id});
            g |> project({id:g.id,n:count()}) |> into_opt()`,row=>assert.equal(row.value.n,1),emptyDisplay);
    }
    const overlapping=`let a=from(ic::ServerDevice::SOURCE);let b=from(ic::ServerDevice::SOURCE);
        let u=union_all!(ic::AbstractDevice,[a,b]);let base=u |> project({id:u.device_id,kind:u.resource_kind});
        let single=base |> filter(${fixedId} && ${fixedKind});`;
    test('C22-overlap',overlapping+'single |> into_opt()',/proven result bound|至多一行/,emptyDisplay);
    test('C22-overlap-count',overlapping+'single'+tally,count(2));
    test('C22-overlap-distinct',overlapping+'single |> distinct() |> into_opt()',row=>assert.equal(key(row.value),A),emptyDisplay);
    for(const [name,condition] of Object.entries({

        either:`${fixedKind} || ${fixedId}`,
        several:`${fixedKind} && (${fixedId} || base.id==ic::DeviceById("2"))`,
    })) {
        test(`C22-${name}`,entitySide+`base |> filter(${condition}) |> into_opt()`,/proven result bound|至多一行/,emptyDisplay);
    }
    const ranked=observed+entitySide+'let best=base |> order_by(asc(base.id),asc(base.label)) |> top(2);';
    const joined=ranked+'let j=projected |> connect(allow_none(best));';
    const active=joined+`let mapped=j |> project({kind:projected.kind,id:projected.id,t:projected.t,w:best.label});
        let picked=mapped |> filter(deny_none(mapped.w=="X" || mapped.w=="Y"));`;
    const partitionRows=`selected |> truncate_per({k:selected.kind,id:selected.id},desc(selected.t),2)
        |> order_by(asc(selected.t)) |> top(4)`;
    const verifyPartition=rows=>assert.deepEqual(ages(rows),[1,2,4,5]);
    test('C22-witness',active+'let selected=picked;'+partitionRows,verifyPartition);
    test('C22-witness-hidden',joined+`let selected=j |> project({kind:projected.kind,id:projected.id,t:projected.t});`
        +partitionRows,/partition count bound/);
    test('C22-witness-optional',active.replace('deny_none','allow_none')+'let selected=picked;'+partitionRows,/partition count bound/);
    const regroup=`let g=picked |> group_by({k:picked.kind,i:picked.id,time:picked.t});
        let selected=g |> project({kind:g.k,id:g.i,t:g.time});`;
    test('C22-regroup-left',active+regroup+partitionRows,verifyPartition);
    test('C22-regroup-semi',ranked+'let picked=projected |> filter(exists(best));'+regroup+partitionRows,verifyPartition);
    const partition=observed+'projected |> truncate_per({kind:projected.kind},desc(projected.t),1) |> order_by(asc(projected.t)) |> top(10)';
    test('C23-counts',partition,rows=>assert.deepEqual(rows.map(r=>[r.partition_total_count,r.partition_fetched_count]),[[3,1],[2,1]]));
    const pivot=observed+`let g=projected |> group_by({t:projected.t,k:projected.kind});let points=g |> project({t:g.t,k:g.k,n:count()});
        points |> pivot({index:$.t,columns:$.k,values:$.n,max_rows:5,max_columns:2})`;
    test('C27-cells',pivot,rows=>assert.equal(rows.length,5));
    test('C27-ordered',pivot.replace('points |> pivot','points |> order_by(asc(points.t)) |> pivot'),rows=>assert.equal(rows.length,5));
    test('C27-limited',pivot.replace('points |> pivot','points |> order_by(asc(points.t)) |> top(2) |> pivot'),/pivot cannot follow/);
    test('C27-budget',pivot.replace('max_columns:2','max_columns:1'),{runtime:/max_columns/});
    test('C27-row-budget',pivot.replace('max_rows:5','max_rows:4'),{runtime:/max_rows/});
    test('C27-terminal',pivot+' |> distinct()',/pivot is terminal/);
    const bucket = time=>`let k=from(ic::ServerKpi::SOURCE);let g=k |> group_by({day:${time}});let z=g |> project({id:g.day,n:count()});z${ordered}`;
    const origin='data start=EpochMillis(1767225600000);';
    const fixed='fixed_bucket(k.server_kpi_ts_raw,start,86400000,3)';
    const source='let k=from(ic::ServerKpi::SOURCE);';
    const slotCounts=' |> project({id:g.slot,n:count()})';
    const threeDays=rows=>assert.deepEqual(rows.map(r=>normalize(r.id)).sort(),[1,2,3]);
    test('C28-fixed-direct',source+`let g=k |> group_by({slot:deny_none(${fixed})});g${slotCounts}`,threeDays,undefined,origin);
    test('C28-fixed-rename',source+`let p=k |> project({t:${fixed}});let q=p |> project({at:p.t});
        let g=q |> group_by({slot:deny_none(q.at)});g${slotCounts}`,threeDays,undefined,origin);
    test('C28-mixed',source+`let p=k |> project({at:k.server_kpi_ts_raw});
        let z=p |> filter(p.at>=start) |> project({id:p.at-start});z${ordered}`,
        rows=>assert.equal(new Set(rows.map(r=>Math.floor(r.id/86400000))).size,3),undefined,origin);
    test('C28-hour',bucket('time_bucket(k.server_kpi_ts_raw,BucketUnit::Hour)'),threeDays);
    const localPart=unit=>`time_bucket(k.server_kpi_ts_raw,BucketUnit::${unit},TimeZone("America/New_York"))`;
    const cycle=unit=>source+`let g=k |> group_by({slot:${localPart(unit)}});g${slotCounts}`;
    for(const [unit,expected] of [['HourOfDay',[19]],['DayOfWeek',[3,4,5]],['MonthOfYear',[1,12]]]){
        test('C28-'+unit,cycle(unit),rows=>assert.deepEqual(rows.map(r=>r.id).sort((a,b)=>a-b),expected));
    }
    test('C28-cross-day',source+`let p=k |> project({h:${localPart('HourOfDay')},d:${localPart('DayOfWeek')}});
        let g=p |> group_by({hour:p.h,day:p.d});g |> project({h:g.hour,d:g.day,n:count()})`,
        rows=>assert.deepEqual(rows.map(r=>[r.d,r.h]).sort(),[[3,19],[4,19],[5,19]]));
    test('C28-utc',bucket('utc_bucket(k.server_kpi_ts_raw,CalendarUnit::Day)'),rows=>assert.deepEqual(rows.map(r=>normalize(r.id)),[1,2,3]));
    test('C28-zone',bucket('calendar_bucket(k.server_kpi_ts_raw,CalendarUnit::Day,TimeZone("America/New_York"))'),rows=>assert.deepEqual(rows.map(r=>String(r.id).slice(0,10)),['2025-12-31','2026-01-01','2026-01-02']));

    // Direct model nodes and a real Subset exercise the same consumers
    // independently of the normalized cross-domain keys above.
    for(const type of ['PonDevice::SOURCE','PonDevice::OLT','PonDevice::ONU']) {
        const ids = type==='PonDevice::SOURCE'?['1','2']:type==='PonDevice::OLT'?['1']:['2'];
        const root = `let source=from(ic::${type});`;
        const expected=equals(ids.map(id=>({id})));
        const rows = 'let z=source |> project({id:source.id});z';
        const prefix='V-'+type+'-';
        test(prefix+'P',root+rows+ordered,expected);
        test(prefix+'G',root+'let g=source |> group_by(source);let z=g |> project({id:source.id,n:count()});z'+ordered,equals(ids.map(id=>({id,n:1}))));
        test(prefix+'R',root+'let ranked=source |> top_per(source,asc(source.id),1);let z=ranked |> project({id:source.id});z'+ordered,expected);
        test(prefix+'B',root+rows+' |> into_opt()',/at most one|上界|至多一行|0\.\.1/,emptyDisplay);
        for(const [tag,step] of [['X','filter(exists(source))'],['M','connect(deny_none(source))'],['J','connect(allow_none(source))']]) {
            const base='let all=from(ic::PonDevice::SOURCE);';
            test(prefix+tag,root+base+`let filtered=all |> ${step};let z=filtered |> project({id:all.id});z${ordered}`,tag==='J'?equals([{id:'1'},{id:'2'}]):expected);
        }
    }
    const alarms='let a=from(ic::CurrentAlarm::SOURCE);let d=from(ic::NetworkDevice::SOURCE);';
    const priority=alarms+'a |> filter(exists(ic::ALARM_MAIN_NETWORK_DEVICE,a,d,d.id==ic::NetworkDeviceById("n1")))'+tally;
    test('C08-priority',priority,count(2));
    db.exec("UPDATE EntNetworkElementView SET sn='n2' WHERE id='n1'");
    test('C08-collision',priority,count(1));
    db.exec("UPDATE EntNetworkElementView SET sn='sn1' WHERE id='n1'");
    const bridge=`let l=from(ic::PhysicalLink::SOURCE);let s=from(ic::Site::SOURCE);
        let j=l |> connect(deny_none(ic::PHYSICAL_LINK_ENDPOINT_SITE),l,s);
        let g=j |> group_by(s);let z=g |> project({id:s.site_id,n:count_distinct(l.physical_link_id)});z${ordered}`;
    test('C09-distinct',bridge,equals([{id:'p',n:2}]));
    test('C09-joined-rows',bridge.replace('count_distinct(l.physical_link_id)','count()'),equals([{id:'p',n:4}]));
    test('C37-distinct-label',bridge.replace('l.physical_link_id','l.physical_link_name'),equals([{id:'p',n:1}]));
    const repeatedDevices = `let d=from(ic::NetworkDevice::SOURCE);
        let x=d |> connect(deny_none(ic::NETWORK_DEVICE_LOCATED_AT_SITE)).as!(site);
        let y=x |> connect(deny_none(ic::NETWORK_DEVICE_LOCATED_AT_SITE)).as!(peer);
        let g=y |> group_by({id:site.site_id});let z=g |> project({id:g.id,n:count_distinct(d.id)});z${ordered}`;
    test('C37-duplicates',repeatedDevices,equals([{id:'p',n:2}]));
    test('C37-duplicate-count',repeatedDevices.replace('count_distinct(d.id)','count(d.id)'),equals([{id:'p',n:4}]));
    const partitioned = raw(samples)+'let winners=x |> top_per({id:x.device_id},desc(x.ts),1);let z=winners |> project({id:winners.device_id,t:winners.ts});z'+ordered;
    test('C18-cross-domain',partitioned,rows=>assert.deepEqual(ages(rows),[2,3,5]));
    test('C18-domain-key',partitioned.replace('{id:x.device_id}','{k:x.resource_kind,id:x.device_id}'),rows=>assert.deepEqual(ages(rows),[2,3,5]));
    test('C18-optional',rankedChildren.replace('deny_none(ic::FAN_PARENT_SERVER)','allow_none(ic::FAN_PARENT_SERVER)'),/matched endpoint|absent/);
    const tied = observed+'let winners=projected |> top_per({v:projected.kind},asc(projected.id),desc(projected.t),1);let z=winners |> project({id:winners.id,t:winners.t});z'+ordered;
    test('C15-tie',tied,rows=>assert.deepEqual(ages(rows),[2,5]));
    test('C15-tie-reverse',tied.replace('desc(projected.t)','asc(projected.t)'),rows=>assert.deepEqual(ages(rows),[1,4]));
    // One subject has both periods, one has an all-null second period, one lacks it.
    // Duplicate the same measured value within one period under a different timestamp.
    const paired=pair.replace('a.server_memory_sample>Percent(80.0)',
        'a.server_memory_sample<Percent(80.0)').replace(' |> group_by({before:',
        ' |> filter(deny_none(b.server_memory_sample>Percent(80.0))) |> group_by({before:');
    db.exec(`INSERT INTO ServerDeviceKPI(resId,tenantId,ts,memUsage) VALUES
        ('2','t','2025-12-31T00:00:00.000Z',66),('3','t','2025-12-31T00:00:00.000Z',42),
        ('4','t','2025-12-31T00:00:00.000Z',46),('4','t','2026-01-02T00:00:00.000Z',NULL)`);
    test('C26-aligned',paired,equals([{before:66,after:81}]));
    db.exec("INSERT INTO ServerDeviceKPI(resId,tenantId,ts,memUsage) VALUES ('2','t','2025-12-31T01:00:00.000Z',66)");
    test('C26-duplicate',paired,equals([{before:66,after:81}]));
    db.exec("DELETE FROM ServerDeviceKPI WHERE ts LIKE '2025-%' OR resId='4'");
    test('C23-fetched',selectPage,(rows,result)=>assert.match(result.answer,/5\D+2/),'p [UseValue(ref=r.total_count)," of ",UseValue(ref=r.fetched_count)]');
    // Exact 1..=1 and terminal scalar count / count_distinct probes.
    test('C37-scalar-count','from(ic::NetworkDevice::SOURCE) |> count()',val=>assert.equal(val,2),'p [UseValue(ref=r)]');
    test('C37-scalar-count-col','from(ic::NetworkDevice::SOURCE) |> count($.id)',val=>assert.equal(val,2),'p [UseValue(ref=r)]');
    test('C37-scalar-count-distinct','from(ic::NetworkDevice::SOURCE) |> count_distinct($.id)',val=>assert.equal(val,2),'p [UseValue(ref=r)]');
    test('C37-into-one','let d=from(ic::NetworkDevice::SOURCE); d |> group_by({}) |> project({total:count(), empty:count_if($.id==ic::DeviceById("missing"))}) |> into_one()',val=>assert.deepEqual(val,{total:2,empty:0}),'p [UseValue(ref=r.total)]');
    test('C37-into-one-reject-top1','let d=from(ic::NetworkDevice::SOURCE); d |> project({id:$.id}) |> order_by(asc($.id)) |> top(1) |> into_one()',/into_one requires a proven exact bound 1\.\.=1/,'p [UseValue(ref=r.id)]');
    test('C37-into-one-reject-having','let d=from(ic::NetworkDevice::SOURCE); d |> group_by({}) |> project({n:count()}) |> filter($.n > 0) |> into_one()',/into_one requires a proven exact bound 1\.\.=1/,'p [UseValue(ref=r.n)]');
    // Short-form relation exists probes.
    test('C06-short-exists','from(ic::ServerDevice::SOURCE) |> filter(exists(ic::FAN_PARENT_SERVER)) |> project({id:$.id}) |> order_by(asc($.id)) |> top(10)',equals([{id:'1'}]));
    test('C06-short-anti','from(ic::ServerDevice::SOURCE) |> filter(!exists(ic::FAN_PARENT_SERVER)) |> project({id:$.id}) |> order_by(asc($.id)) |> top(10)',equals([{id:'2'}]));
    test('C06-short-min2','from(ic::ServerDevice::SOURCE) |> filter(exists(ic::FAN_PARENT_SERVER, is_some($.unified_health_status), 2)) |> project({id:$.id}) |> order_by(asc($.id)) |> top(10)',equals([{id:'1'}]));
    test('C06-short-min3','from(ic::ServerDevice::SOURCE) |> filter(exists(ic::FAN_PARENT_SERVER, is_some($.unified_health_status), 3)) |> count()',val=>assert.equal(val,0),'p [UseValue(ref=r)]');
    test('C06-short-nested','from(ic::Site::SOURCE) |> filter(exists(ic::NETWORK_DEVICE_LOCATED_AT_SITE, $.sn == "sn1" && exists(ic::ALARM_MAIN_NETWORK_DEVICE))) |> project({id:$.site_id}) |> order_by(asc($.id)) |> top(10)',equals([{id:'p'}]));
    test('C06-short-projected','from(ic::NetworkDevice::SOURCE) |> project({id:$.id}) |> filter(exists(ic::NETWORK_DEVICE_LOCATED_AT_SITE, $.site_name == "Site")) |> order_by(asc($.id)) |> top(10)',equals([{id:'n1'},{id:'n2'}]));
    test('C06-short-self-reject','from(ic::Site::SOURCE) |> filter(exists(ic::SITE_BELONGS_TO_PARENT_SITE)) |> count()',/Self Relation requires exists/,'p [UseValue(ref=r)]');

}

try {
    fixture();
    const integration = await createIntegration({model,database});
    try { suite(integration); } finally { await integration.close(); }
    assert(cases.size>0);
    if (!pattern) verifyCoverage();
    console.log(`${cases.size} probes, ${executed} results verified, ${rejected} expected rejections, ${cases.size-executed-rejected} failures`);
    for (const [error,ids] of errors) console.error(ids.length,ids.slice(0,4).join(', '),error);
    if (errors.size) process.exitCode=1;
} finally {
    db.close();
    rmSync(directory,{recursive:true,force:true});
}
