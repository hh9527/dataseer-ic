import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
export async function testScalars(compiler){
 const answer='answer tree! {Answer []};';
 const cases=[
  ['in_subnet("192.0.2.12","192.0.2.0/24")',true],
  ['not_in_subnet("192.0.2.12","198.51.100.0/24")',true],
  ['not_in_subnet("invalid","192.0.2.0/24")',null],
  ['TB(1) > MB(500000)',true],['MB(1000000) == TB(1)',true],
  ['GiB(1).convert!(Bytes)',1073741824],['convert!(MegabytesPerSecond(1),MegabitsPerSecond)',8],
  ['Ratio(0.8) == Percent(80)',true],['Percent(98) > Ratio(0.95)',true],
  ['ratio(GB(1),MB(500))',2],['contains("Abc","B")',true],
  ['date_of(instant_from_epoch_millis(0),TimeZone("UTC"))','1970-01-01'],
  ['calendar_floor(LocalDate("2026-12-26"),CalendarUnit::Month)','2026-12-01'],
  ['shift_date(LocalDate("2024-02-28"),CalendarUnit::Day,1)','2024-02-29'],
  ['in_range(LocalDate("2026-12-31"),calendar_period(LocalDate("2026-12-26"),CalendarUnit::Month))',true],
  ['overlaps(date_range(LocalDate("2026-01-01"),LocalDate("2026-02-01")),calendar_period(LocalDate("2026-02-01"),CalendarUnit::Month))',false],
  ['is_empty(rolling_range(instant_from_epoch_millis(500),milliseconds(0)))',true],
  ['contains(rolling_range(instant_from_epoch_millis(500),seconds(1)),instant_from_epoch_millis(0))',true],
  ['do {let local=MB(1000) == GB(1); local && contains("abc","B")}',true],
  ['time_bucket(instant_from_epoch_millis(3601000),BucketUnit::Hour)',3600000],
  ['time_bucket(instant_from_epoch_millis(3601000),BucketUnit::Hour,TimeZone("UTC"))',3600000],
 ];
 const source='// 中文 🧭\n'+cases.map(([expr],i)=>`data v${i}=${expr};`).join('\n')+
  'data record={v:GiB(1).convert!(Bytes)}; data rows=table([{v:MB(1000)==GB(1)}]); data noRows=is_empty(rows);'+
  `answer tree! {Answer [${cases.map((_,i)=>`UseValue(ref=v${i})`).join(',')},UseValue(ref=record.v),UseValue(ref=noRows)]};`;
 const p=compiler.checkProgram(source);
 const {values}=await resolve(p,{}, {model:compiler.executor,contextContractId:p.contextContractId,
  context:{epochMillis:Date.parse('2026-12-25T08:00:00Z'),timeZone:'Asia/Shanghai'}});
 for(const [i,[expr,wanted]] of cases.entries())assert.equal(values['v'+i],wanted,expr);
 const {record,rows,noRows}=values;
 assert.equal(noRows,false);
 assert.equal(record.v,1073741824);
 assert.equal(rows[0].v,true);
 for(const expr of [
  'in_subnet(42,"192.0.2.0/24")',
  'in_subnet("192.0.2.5")',
  'date_of(LocalDate("2026-12-26"),TimeZone("UTC"))',
  'contains(calendar_period(LocalDate("2026-12-26"),CalendarUnit::Day),instant_from_epoch_millis(0))',
  'in_range(instant_from_epoch_millis(0),calendar_period(LocalDate("2026-12-26"),CalendarUnit::Day))',
 ])assert.throws(()=>compiler.checkProgram(`data bad=${expr};${answer}`),/requires/);
 assert.throws(()=>compiler.checkProgram(`data bad=in_subnet("192.0.2.1","192.0.2.7/24");${answer}`),/host bits/);
 for(const expr of ['Percent(80)==MB(80)','GB(1).convert!(Percent)','MB(500)+GB(1)']){
  assert.throws(()=>compiler.checkProgram(`data bad=${expr};${answer}`),/incompatible|unit|business type|arithmetic/);
 }
}
