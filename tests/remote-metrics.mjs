import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {check} from '../vendors/dari/packages/dari-core/src/index.ts';
import {openModel} from '../vendors/dari/packages/dari-model/src/telora-model.ts';

const db = new DatabaseSync(':memory:');
const fixture=`CREATE TABLE EntNetworkElementView(id TEXT, manufacturer TEXT);
INSERT INTO EntNetworkElementView VALUES ('1','a'),('2','a'),('3',''),('4',NULL);
CREATE TABLE HuaweiStorageDevice AS SELECT *, 'fcswitch' AS deviceType FROM EntNetworkElementView;
CREATE TABLE FCSwitchDevice (id TEXT, wwn TEXT, portNum INTEGER, virtualFabricId TEXT, domainId TEXT, fabricWwn TEXT);
INSERT INTO FCSwitchDevice (id,wwn) VALUES ('1','wwn1');
CREATE TABLE EntTerminalElement AS SELECT id AS resId,manufacturer AS vendor FROM EntNetworkElementView;
CREATE TABLE EntPonElement AS SELECT *, 'ne.category.olt' AS classification FROM EntNetworkElementView
 UNION ALL SELECT 'onu-'||id, manufacturer,'ne.category.pon.onu' FROM EntNetworkElementView;`;
db.exec(fixture);
const pg=process.env.PGLITE_MODULE ? new (await import(process.env.PGLITE_MODULE)).PGlite() : null;
if(pg)await pg.exec(fixture.split('CREATE TABLE EntTerminalElement')[0].replace(/\b(?:EntNetworkElementView|HuaweiStorageDevice|FCSwitchDevice|deviceType|portNum|virtualFabricId|domainId|fabricWwn)\b/g,'"$&"'));

for (const dialect of ['Uql','Postgres','Sqlite']) {
    const bridge=await openModel(process.argv[2],dialect);
    const run=async(body,params=[])=>{
        let plan;
        check('data base=2;data previous=3;data rows=query_remote! {'+body+'};answer tree! {Answer [Table(data=rows)]};',
            {...bridge.model,check_type(intent,input){
                const result=bridge.model.check_type(intent,input);
                plan=result.plan;
                return result;
            }});
        const {sql,bindings}=bridge.bind(plan,params);
        if(dialect==='Uql' && params.length){
            assert.deepEqual(bindings,[params[0],params[1],params[1],params[1]]);
            assert.match(sql,/ AS DOUBLE\)/);
        }
        if(dialect==='Postgres'){
            if(pg)return (await pg.query(sql,bindings)).rows;
            return db.prepare(sql).all(Object.fromEntries(bindings.map((v,i)=>['$'+(i+1),v]))).map(row=>({...row}));
        }
        return db.prepare(sql).all(...bindings).map(row=>({...row}));
    };
    try {
        const fc=`let f=from(ic::StorageDevice::FC_SWITCH);
            let p=f |> project({id:f.id,wwn:f.wwn});p |> order_by(asc(p.id)) |> top(1)`;
        assert.deepEqual(await run(fc),[{id:'1',wwn:'wwn1'}]);
        const source='let d=from(ic::NetworkDevice::SOURCE);';
        const group='let g=d |> group_by({});';
        const metrics=source+group+'g |> project({r:ratio(count(d.manufacturer),count()),delta:difference(count(),count(d.manufacturer)),growth:growth_rate(count(),count(d.manufacturer))})';
        assert.deepEqual(await run(metrics),[{r:0.75,delta:1,growth:1/3}]);
        const counts=source+group+'let c=g |> project({n:count(),m:count(d.manufacturer)});';
        assert.deepEqual(await run(counts+'let p=c |> project({r:ratio(c.m,c.n)});p |> order_by(desc(p.r)) |> top(1)'),[{r:0.75}]);
        const param=counts+'let p=c |> project({r:ratio(c.n,base),g:growth_rate(c.n,previous)});p |> order_by(desc(p.r)) |> top(1)';
        assert.deepEqual(await run(param,[2,3]),[{r:2,g:1/3}]);
        assert.deepEqual(await run(param,[0,-1]),[{r:null,g:null}]);
        assert.deepEqual(await run(param,[-2,0]),[{r:-2,g:null}]);
        await assert.rejects(run(source+'let p=d |> project({r:ratio(d.manufacturer,d.manufacturer)});p |> order_by(desc(p.r)) |> top(1)'),/does not support ratio/);
        const temp='let k=from(ic::PonOnuKpi::SOURCE);let p=k |> project({r:ratio(k.onu_hw_optics_temperature,k.onu_hw_optics_temperature)});p |> order_by(desc(p.r)) |> top(1)';
        await assert.rejects(run(temp),/does not support ratio/);
        const filtered=source+group+'g |> project({r:ratio(count_if(is_some(d.manufacturer)),count())})';
        assert.deepEqual(await run(filtered),[{r:0.75}]);
        if(dialect==='Sqlite'){
            for(const dataset of ['NetworkDevice::SOURCE','StorageDevice::FC_SWITCH','TerminalDevice::SOURCE','PonDevice::SOURCE','PonDevice::OLT','PonDevice::ONU']){
                const key=dataset==='TerminalDevice::SOURCE'?'vendor':'manufacturer';
                const factor=dataset==='PonDevice::SOURCE'?2:1;
                const rows=await run(`let d=from(ic::${dataset}); let g=d |> group_by({m:allow_none(d.${key})});
                    let p=g |> project({m:g.m,n:count()});p |> order_by(asc(p.m)) |> top(4)`);
                assert.deepEqual(rows,[{m:null,n:factor},{m:'',n:factor},{m:'a',n:2*factor}]);
            }
        }
        if(dialect==='Sqlite'){
            db.exec('DROP TABLE FCSwitchDevice');
            db.exec('SAVEPOINT alarm_cases');
            db.exec('CREATE TABLE T_CURRENT_ALARM(CSN INTEGER, MEDN TEXT, TENANTID TEXT, MECATEGORY TEXT)');
            const targets=[
                ['NetworkDevice::SOURCE','NETWORK_DEVICE','EntNetworkElementView','NetworkElement',true],
                ['ServerDevice::SOURCE','SERVER_DEVICE','PhysicalServerView','PhysicalServer',true],
                ['StorageDevice::SOURCE','STORAGE_DEVICE','HuaweiStorageDevice','HuaweiStorageDevice',true],
                ['PonDevice::SOURCE','PON_DEVICE','EntPonElement','EntPonElement',false],
                ['StorageDevice::FC_SWITCH','STORAGE_DEVICE','HuaweiStorageDevice','FCSwitchDevice',false],
                ['CollaborationDevice::SOURCE','COLLABORATION_DEVICE','EntCollaborationElement','CollaborationElement',false]
            ];
            for(const [dataset,relation,table,category,prefer] of targets){
                db.exec(`DROP TABLE IF EXISTS ${table};
                    CREATE TABLE ${table}(id TEXT,sn TEXT,tenantId TEXT);
                    INSERT INTO ${table} VALUES ('a','serial','t'),('b','a','t'),('c','dup','t'),('d','dup','t'),('a','serial','other');
                    ALTER TABLE ${table} ADD COLUMN deviceType TEXT DEFAULT 'fcswitch';
                    DELETE FROM T_CURRENT_ALARM;
                    INSERT INTO T_CURRENT_ALARM VALUES (1,'a','t','${category}'),(2,'serial','t','${category}'),
                        (3,'dup','t','${category}'),(4,'a','other-tenant','${category}'),(5,'a','t','unknown');`);
                const joined=`let a=from(ic::CurrentAlarm::SOURCE); let d=from(ic::${dataset});
                    let hits=a |> connect(deny_none(ic::ALARM_MAIN_${relation}),a,d);`;
                const hits=run(joined+`let g=hits |> group_by({id:d.id});let p=g |> project({id:g.id,n:count()});
                    p |> order_by(asc(p.id)) |> top(10)`);
                if(dataset==='CollaborationDevice::SOURCE') {
                    // One serial can match several devices, once per device group.
                    assert.deepEqual(await hits,['a','b','c','d'].map(id=>({id,n:1})));
                    assert.deepEqual(await run(joined+`let g=hits |> group_by({});
                        g |> project({n:count()}) |> top(1)`),[{n:4}]);
                    continue;
                }
                const rows=await hits;
                assert.deepEqual(rows,[{id:'a',n:prefer?2:1}],dataset);
            }
            db.exec("ROLLBACK TO alarm_cases; RELEASE alarm_cases");
        }
    } finally {bridge.close();}
}
await pg?.close();
db.close();
console.log("Remote metrics and manufacturer groups passed");
