import {testQuantityComposition} from './quantity-composition.mjs';
import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration,createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';
const [model,database]=process.argv.slice(2);
const refs=`data ref=query! {from(ic::NETWORK_DEVICE as r) |> filter(r.name == "Core-SW-01")
 |> project({manufacturer:r.manufacturer,name:r.name,id:r.id})};`;
const a='exists(d.name,ref.name)',b='exists(d.id,ref.id)';
const scan=`from(ic::NETWORK_DEVICE as d) |> filter(exists(d.manufacturer,ref.manufacturer))`;
const count=expr=>`${refs} data hits=query! {${expr}}; data n=query! {hits |> count()}; answer tree! {Answer [UseValue(ref=n)]};`;
const project=` |> project({label:d.name})`;
const plan=`${scan} |> filter(!(${a} && ${b}))`;
const variants=[plan+project,`${scan} |> filter(!${a} || !${b})`+project,
 `${scan} |> project({matched:${a} && ${b}}) |> filter(!$.matched)`,
 `${scan} |> project({name:d.name,id:d.id}) |> filter(!(exists($.name,ref.name) && exists($.id,ref.id)))`,
 `${plan} |> group_by({key:d.id}) |> project({id:$.key,n:count()})`];
for(const dialect of ['Sqlite','Uql']){
 const compiler=await createIntegration({model,dialect,checkOnly:true});
 try {
  async function run(source){
   const artifact=compiler.compile(source);
   const host=createExecution({model,database,dialect,uql:dialect==='Uql'?openUqlReferenceExecutor(database):undefined},artifact,source);
   try {
    const result=await resolve(host.program,{},{model:host.executor,contextContractId:artifact.contextContractId});
    return result.answer;
   } finally {await host.close()}
  }
  await testQuantityComposition(compiler, run);
  const other = 'ic::Manufacturer::Other';
  const unknown = 'ic::Manufacturer::Unknown';
  const manufacturer = 'd.manufacturer';
  const filter = predicate => `filter(deny_none(${predicate}))`;
  for (const predicate of [
    filter(`${manufacturer} != ${other} && ${manufacturer} != ${unknown}`),
    filter(`!(${manufacturer} == ${other} || ${manufacturer} == ${unknown})`),
    `${filter(`${manufacturer} != ${other}`)} |> ${filter(`${manufacturer} != ${unknown}`)}`,
  ]) {
    const source = `data page=query! {
      from_union!(ic::AbstractDevice + ic::IsManaged, ic::ALL_DEVICES as d)
      |> ${predicate} |> project({name:d.name}) |> order_by(asc($.name)) |> top(100)
    }; answer tree! {Answer [Table(data=page)]};`;
    assert.equal(compiler.checkSummary(source).declarations.get('page').maxRows, 100, predicate);
  }
  const expected=await run(count(`${scan} |> filter(!${a})`+project));
  for(const v of variants)assert.equal(await run(count(v)),expected,v);
  const peer = `${scan} |> filter(${a} || ${b}) |> project({matched:case_when(${a},True,False)}) |> filter($.matched)`;
  assert.equal(await run(count(peer)), await run(count(`${scan} |> filter(${a})${project}`)));
  const all=await run(count(`from(ic::NETWORK_DEVICE as d)${project}`).replace(refs,''));
  const both=`from(ic::NETWORK_DEVICE as d) |> filter(${b} || !${b})`;
  assert.equal(await run(count(both+project)),all);
  assert.equal(await run(count(both+project).replace('r.name == "Core-SW-01"','r.name == "_missing_"')),all);
  const duplicate=count(`${scan} |> filter(${a} || !${a})${project}`).replace(' |> filter(r.name == "Core-SW-01")','');
  assert.equal(await run(duplicate),await run(duplicate.replace(` |> filter(${a} || !${a})`,'')));
  const disks = `data ref=query! {from(ic::DISKS as r) |> filter(r.component_name == "D3-参照盘-01")
    |> project({domain:r.resource_domain,id:r.component_id,capacity:r.capacity,host:r.device_id,label:r.component_name})};`;
  const same=`from(ic::DISKS as d) |> filter(exists(d.capacity,ref.capacity))`;
  const fields=` |> project({domain:d.resource_domain,id:d.component_id,label:d.component_name})`;
  const diskCount=expr=>run(count(same+expr).replace(refs,disks));
  const excluded=await diskCount(` |> filter(!exists(ref))${fields}`);
  assert.equal(excluded,await diskCount(`${fields} |> filter(!exists(ref))`));
  const asNumber=value=>Number(value.replaceAll('*',''));
  assert.equal(asNumber(excluded)+1,asNumber(await diskCount(fields)));
  assert.equal(excluded,await diskCount(` |> filter(!(exists(d.component_name,ref.label) && exists(d.device_id,ref.host)))${fields}`));
  console.log(dialect,'network',expected,'disks',excluded);
 } finally {await compiler.close()}
}
