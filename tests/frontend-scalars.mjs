import assert from 'node:assert/strict';
import {queryParameters} from '../vendors/dari/packages/dari-core/src/index.ts';
export async function testScalars(compiler){
 const answer='answer tree! {Answer []};';
 const cases=[
  ['TB(1) > MB(500000)',true],['MB(1000000) == TB(1)',true],
  ['GiB(1).convert!(Bytes)',1073741824],['convert!(MegabytesPerSecond(1),MegabitsPerSecond)',8],
  ['Ratio(0.8) == Percent(80)',true],['Percent(98) > Ratio(0.95)',true],
  ['ratio(GB(1),MB(500))',2],['contains("Abc","B")',true],
  ['is_empty(rolling_range(instant_from_epoch_millis(500),milliseconds(0)))',true],
  ['contains(rolling_range(instant_from_epoch_millis(500),seconds(1)),instant_from_epoch_millis(0))',true],
  ['do {let local=MB(1000) == GB(1); local && contains("abc","B")}',true],
  ['time_bucket(instant_from_epoch_millis(3601000),BucketUnit::Hour)',3600000],
  ['time_bucket(instant_from_epoch_millis(3601000),BucketUnit::Hour,TimeZone("UTC"))',3600000],
 ];
 const source='# 中文 🧭\n'+cases.map(([expr],i)=>`data v${i}=${expr};`).join('\n')+
  'data record={v:GiB(1).convert!(Bytes)}; data rows=table([{v:MB(1000)==GB(1)}]);'+answer;
 const p=compiler.checkProgram(source);
 const evaluate=queryParameters(p,{},{});
 for(const [i,[expr,wanted]] of cases.entries()){
  const [value]=await evaluate([{k:'ref',path:['v'+i]}]);
  assert.equal(value,wanted,expr);
 }
 const [record,rows]=await evaluate([{k:'ref',path:['record']},{k:'ref',path:['rows']}]);
 assert.equal(record.v,1073741824);
 assert.equal(rows[0].v,true);
 for(const expr of ['Percent(80)==MB(80)','GB(1).convert!(Percent)','MB(500)+GB(1)']){
  assert.throws(()=>compiler.checkProgram(`data bad=${expr};${answer}`),/incompatible|unit|business type|arithmetic/);
 }
}
