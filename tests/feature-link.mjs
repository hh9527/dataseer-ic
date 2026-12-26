import assert from 'node:assert/strict';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database] = process.argv.slice(2);
const answer = 'answer tree! {Answer [UseValue(ref=n)]};';
const direct = `data n=query! {
  from(ic::NETWORK_DEVICE as d) |> filter(d.name != "" && d.name != "excluded") |> count()
}; ${answer}`;
const composed = (key, first, second) => `
  data a=""; data b="excluded";
  data base=query! {from(ic::NETWORK_DEVICE as d) |> filter(d.name != ${first}) |> project({id:d.id})};
  data peer=query! {from(ic::NETWORK_DEVICE as d) |> filter(d.name != ${second}) |> project({${key}:d.id})};
  data rows=query! {from(base as left_rows) |> filter(exists($.id,peer.${key})) |> project({renamed:$.id})};
  data n=query! {from(rows as input_rows) |> count()}; ${answer}`;
for (const dialect of ['Sqlite','Uql']) {
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  async function run(source) {
    const artifact = compiler.compile(source);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,source);
    try {
      return (await resolve(host.program, {}, {model:host.executor,contextContractId:artifact.contextContractId})).answer;
    } finally { await host.close(); }
  }
  try {
    const ranked = `data best=query! {from(ic::NETWORK_DEVICE as d) |> project({id:d.id,name:d.name})
      |> order_by(asc($.name)) |> top(1,asc($.id)) |> into_opt()};
      answer tree! {Answer [if let Some(r) = best [if best.has_boundary_tie [p ["tie"]] else []] else []]};`;
    compiler.compile(ranked);
    assert.throws(() => compiler.compile(ranked.replace('best.has_boundary_tie','r.has_boundary_tie')), /解包后的行/);
    assert.throws(() => compiler.compile(ranked.replace('|> into_opt()}','} |> into_opt()')), /右花括号/);
    const address = predicate => `data n=query! {from(ic::NETWORK_DEVICE as d)
      |> filter(${predicate}) |> count()}; ${answer}`;
    const exact = address('d.ip_address_ipv4 == ic::Ipv4("10.136.252.182")');
    assert.equal(await run(exact),await run(address('in_subnet(d.ip_address_ipv4,"10.136.252.182/32")')));
    assert.throws(() => compiler.compile(exact.replace('10.136','256.136')),/IPv4/);
    assert.throws(() => compiler.compile(exact.replace('ip_address_ipv4','ip_address')),/String|Ipv4/);
    const expected = await run(direct);
    for (const args of [['id','a','b'],['total_count','""','b'],['fetched_count','a','"excluded"'],['has_boundary_tie','""','"excluded"']]) {
      const source = composed(...args);
      assert.equal(await run(source), expected, args.join(' '));
      assert.equal(await run(source.replace('base as left_rows','base').replace('rows as input_rows','rows')), expected);
    }
    const links = `data links=query! {from(ic::PHYSICAL_LINK as l)
      |> connect(deny_none(l->endpoint_sites) as s)
      |> project({link:l.id,site:s.id})};`;
    const grouped = `${links} data groups=query! {from(links)
      |> project({k:$.link,target:$.site}) |> group_by({site:$.target})
      |> project({site:$.site,n:count_distinct($.k)})
      |> order_by(desc($.n),asc($.site)) |> top(5)}; answer tree! {Answer [Table(data=groups)]};`;
    const directLinks = grouped.replace('}; data groups=query! {from(links)', '').replace('data links=', 'data groups=');
    assert.equal(await run(grouped), await run(directLinks));
    assert.throws(() => compiler.compile(grouped.replace('count_distinct($.k)','count()')), /multi-path|多路径/);
    assert.throws(() => compiler.compile(`${links} data n=query! {from(links) |> count()}; ${answer}`), /multi-path|多路径/);
    console.log(dialect, 'independent input plans and parameter slots passed');
  } finally { await compiler.close(); }
}
