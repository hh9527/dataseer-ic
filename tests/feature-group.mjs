import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const query = (value, before = '', intermediate = '') => `
  data result=query! {
    from(ic::STORAGE_DEVICE as s) ${before} |> group_by({}) ${intermediate}
    |> project({v:${value}}) |> into_one()
  }; answer tree! {Answer [UseValue(ref=result.v)]};`;

for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      const result = await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId});
      return result.answer;
    } finally { await host.close(); }
  }
  try {
    const sample = (predicate, explicit) => `
      data selected=query! {from(ic::NETWORK_DEVICE as d) |> project({id:d.id})};
      data rows=query! {
        from(ic::NETWORK_INTERFACE_KPI as k)
        |> connect(deny_none(k->port) as p) |> connect(deny_none(p->device) as d)
        |> filter(${predicate}(d.id,selected.id))
        |> group_by(${explicit ? '{resource:k,device:d.id}' : 'k'})
        |> project({match_key:k.res_id,${explicit ? 'device:d.id,' : ''} rate:latest(k.inbound_byte_rate)})
      };
      data n=query! {from(rows) |> count()}; answer tree! {Answer [UseValue(ref=n)]};`;
    for (const predicate of ['exists','!exists']) {
      assert.equal(await run(sample(predicate,false)),await run(sample(predicate,true)));
    }
    assert.throws(() => compiler.compile(sample('exists',false).replace('group_by(k)','group_by({})')
      .replace('match_key:k.res_id,','')), /分组键|group|grain/);
    assert.throws(() => compiler.compile(query('sum(s.capacity)').replace('|> group_by({})','')), /group_by\(\{\}\)/);
    const ranked = (first, second = 'top_per', tail = 'filter(d.name == "A")') => `data rows=query! {
      from(ic::NETWORK_DEVICE as d) |> ${first}({key:d.name},asc(d.id),1)
      |> ${second}({key:d.name},asc(d.id),1) |> ${tail}
      |> project({id:d.id}) |> order_by(asc($.id)) |> top(5)
    }; answer tree! {Answer [Table(data=rows)]};`;
    compiler.compile(ranked('top_per'));
    assert.throws(() => compiler.compile(ranked('truncate_per')), /filter may change truncate_per counts/);
    for (const [first,second] of [['truncate_per','top_per'],['top_per','truncate_per']]) {
      const source = ranked(first,second,'connect(d->parent_device as parent)');
      assert.throws(() => compiler.compile(source),/connect may change truncate_per counts/);
    }
    const staged = query('case_when($.n > 0, $.n, 0)', '', '|> project({n:count()})');
    const baseline = await run(staged);
    assert.equal(await run(query('case_when(count() > 0, count(), 0)')), baseline);
    assert.equal(await run(query('case_when(!(count() > 0), 0, count())',
      '|> project({id:s.id})')), baseline);
    const converted = 'convert!(s.capacity, TB)';
    assert.equal(await run(query(`count_distinct(${converted})`)),
      await run(query('count_distinct($.c)', `|> project({c:${converted}})`)));
    assert.throws(() => compiler.compile(query('case_when(count(), count(), 0)')), /Bool/);
    assert.throws(() => compiler.compile(query('case_when(count() > 0, count(), "bad")')),
      /case_when branches|business type/);
    assert.throws(() => compiler.compile(query('case_when(is_some(s.capacity), count(), 0)')),
      /does not determine|grouped|group|分组/i);
    console.log(dialect, 'group feature composition passed');
  } finally { await compiler.close(); }
}
