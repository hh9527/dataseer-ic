import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from '../vendors/dari/packages/dari-core/src/compiler.ts';
import { resolve } from '../vendors/dari/packages/dari-core/src/runtime.ts';
import { createIntegration } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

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
        CREATE TABLE FCSwitchDevice(id TEXT, projectId TEXT, parentResId TEXT);
        INSERT INTO FCSwitchDevice VALUES ('fc','c',NULL);
        CREATE TABLE HuaweiStorageDevice(id TEXT, projectId TEXT, parentResId TEXT);
        INSERT INTO HuaweiStorageDevice VALUES ('disk',NULL,'c');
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
    const integration = await createIntegration({ model, database: path });
    try {
        const source = `data rows=query_remote! {
            let l=from(ic::PHYSICAL_LINK);
            let s=from(ic::SITE);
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
        assert.deepEqual(run(source), [
            {id:'a',name:'同名',n:3}, {id:'b',name:'同名',n:2}, {id:'c',name:'其他',n:1}
        ]);
        const direct=source.replace('let s=', 'let d=from(ic::NETWORK_DEVICE); let s=')
            .replace('connect(deny_none(ic::PHYSICAL_LINK_ENDPOINT_SITE),l,s)',
                'connect(deny_none(ic::PHYSICAL_LINK_ATTACHED_DEVICE),l,d) |> connect(deny_none(ic::NETWORK_DEVICE_LOCATED_AT_SITE),d,s)');
        assert.deepEqual(run(direct), [{id:'a',name:'同名',n:3}]);
        for(const query of [direct,source]){
            for(const unsafe of ['count()','count_distinct(l.physical_link_name)','count_distinct(l.physical_link_id),m:count()']){
                assert.throws(()=>compile(query.replace('count_distinct(l.physical_link_id)',unsafe)), /展开|multiply|multiplying/);
            }
        }
    } finally {
        await integration.close();
    }
} finally {
    db.close();
    rmSync(directory,{recursive:true,force:true});
}
console.log('Link-site grouped distinct source identities and fan-out guards passed');
