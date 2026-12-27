import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {fetchWasmGcKnowledge} from '../vendors/dari/packages/dari-model/src/telora-model.ts';
import {buildRetrievalIndex, renderWholeVocabulary} from '../vendors/dari/packages/dari-model/src/retrieval.ts';
import {discoverConcepts, renderConcepts} from '../vendors/dari/packages/dari-model/src/concept-knowledge.ts';
import {readPoints} from '../vendors/dari/packages/dari-model/src/point-knowledge.ts';
import {infoContracts} from '../vendors/dari/packages/dari-model/src/dari-info-contract.ts';
import {renderInfo} from '../vendors/dari/packages/dari-model/src/info-receipt.ts';
import {routesByDatasetSymbol} from '../vendors/dari/packages/dari-model/src/dataset-routes.ts';

const model = process.argv[2];
assert.ok(model, 'Pass the IC model path');
const payload = await fetchWasmGcKnowledge(model);
const {contractModel} = payload;
const index = await buildRetrievalIndex({
  publishedKnowledge: payload.knowledge, contractModel,
  abstractDatasetUnions: payload.abstract_dataset_unions,
  polymorphicReferences: payload.polymorphic_references,
  virtualSubDatasets: payload.virtual_subdatasets,
  relationPaths: payload.relation_paths,
}, model, () => {});
const graph = index.knowledge;

// Check the vocabulary supplied to the assistant, independently of its choice of terms.
const words = new Set(renderWholeVocabulary(index).split('\n').filter(s => s.startsWith('- ')).map(s => s.slice(2)));
function discover(query) {
  return discoverConcepts(graph, {queries: [query]}).queries[0];
}
function members(hit) {
  return hit.results.flatMap(r => r.entries.map(e => e.id));
}
function card(entity, symbol, ...phrases) {
  const member = symbol.split('_');
  for (const word of [entity, ...member]) assert.ok(words.has(word), `vocab missing ${word}`);
  const hit = discover({entity, member});
  const id = members(hit).find(key => key.endsWith('/' + symbol));
  assert.ok(id, `${entity} / ${member} did not discover ${symbol}`);
  const data = readPoints(graph, {ids: [id]});
  const [item] = data.items;
  const contracts = infoContracts(contractModel, [item]);
  item.dari = contracts[id];
  assert.equal(item.dari.dataset, `ic::${entity}`);
  assert.equal(item.dari.symbol, symbol);
  const qualified = `${item.dari.rowType}::${symbol}`;
  for (const phrase of phrases) {
    const query = discover({entity: phrase});
    assert.ok(members(query).includes(id), `${phrase} did not discover ${id}`);
    const receipt = renderConcepts({}, {data: {queries: [query]}, contracts});
    assert.ok(receipt.some(block => block.text.includes(qualified)), `${phrase} missing ${qualified}`);
  }
  const point = {id: qualified, kind: 'Symbol', symbol: qualified};
  assert.equal(infoContracts(contractModel, [point])[qualified]?.knowledgeId, id, qualified);
  const text = renderInfo({ids: [qualified]}, {data}).map(block => block.text).join('\n');
  return {...item.dari, text};
}
function explains(field, ...terms) {
  for (const term of terms) assert.ok(field.text.includes(term), `${field.symbol} info missing ${term}\n${field.text}`);
}

const category = card('CURRENT_ALARM', 'original_resource_category', '网元大类');
const type = card('CURRENT_ALARM', 'original_resource_type', '网元二级分类');
const domain = card('CURRENT_ALARM', 'reported_resource_domain', '告警登记资源域');
assert.equal(category.type, 'Option(String)');
assert.equal(type.type, 'Option(String)');
assert.equal(domain.type, 'Option(ic::ResourceDomain)');
explains(category, 'MECATEGORY', '原文', 'SystemService', 'system', 'reported_resource_domain', 'original_resource_type');
explains(type, '二级分类', 'METYPE', '原文', 'original_resource_category');
// The normalized dimension must explain its mapping even when requested alone.
explains(domain, '归一', 'original_resource_category');
explains(domain, 'SystemService', 'system', 'HuaweiStorageDevice', 'FCSwitchDevice');

const system = card('SERVER_KPI', 'system_power', '设备功率', '整机功率');
const average = card('SERVER_KPI', 'average_power', '平均功率');
const peak = card('SERVER_KPI', 'peak_power', '峰值功率');
const rated = card('SERVER_POWER_SUPPLY', 'rated_power', '额定功率', '电源模块额定功率');
for (const power of [system, average, peak, rated]) assert.equal(power.type, 'Option(Watts)');
explains(system, '整机', '采样');
const example = system.text.replace(/\s+/g, '');
assert.ok(example.includes('rolling_range(ctx.now,hours(24))'), 'Missing rolling range example');
assert.ok(example.includes('filter(in_range(k.ts,window))'), 'Missing sample time filter');
assert.ok(example.includes('group_by({device:k.res_id})'), 'Missing device grouping');
assert.ok(example.includes('avg(k.system_power)'), 'Missing sampled power mean');
explains(average, '上报', '平均功率', 'avg(k.average_power)', 'avg(k.system_power)');
assert.match(average.text, /(?<!\()\bk\.average_power\b/);
assert.match(average.text, /不同|另一种|不等价/);
explains(peak, '上报', '峰值功率', 'k.peak_power', 'max(k.system_power)');
for (const field of [average, peak]) assert.match(field.text, /周期未|未(?:明确|说明|给出).*周期/);
explains(rated, '电源模块', '规格', '整机', 'system_power');

assert.ok(words.has('SERVER_DEVICE'));
const servers = discover({entity: '服务器'}).datasets;
const server = discover({entity: 'SERVER_DEVICE'}).datasets.find(id => servers.includes(id));
assert.ok(server, '服务器 did not discover SERVER_DEVICE');
const [target] = readPoints(graph, {ids: [server]}).items;
const to = infoContracts(contractModel, [target])[server].dataset;
assert.equal(to, 'ic::SERVER_DEVICE');
for (const [from, role] of [[category.dataset, 'main_server_device'], [system.dataset, 'device'], [rated.dataset, 'device']]) {
  const {data} = await routesByDatasetSymbol(graph, {from, to}, async points => infoContracts(contractModel, points), contractModel);
  assert.ok(data.paths.some(p => p.edges.length === 1 && p.edges[0].fromNavRole === role && p.edges[0].to === server),
    `Missing ${from}->${role} to ${to}`);
}
console.log('Chinese discovery and vocabulary, seven public member cards and three server routes passed');

// Follow the published short names through discovery to the individual scope cards.
for (const term of ['ALL_DEVICES', 'WithFan', '全量设备']) {
  if (term !== '全量设备') assert.ok(words.has(term), `vocab missing ${term}`);
  const hit = discover({entity: term});
  const receipt = renderConcepts({}, {data: {queries: [hit]}, contracts: {}}).map(b => b.text).join('\n');
  assert.doesNotMatch(receipt, /union_all!|\+\s*\?[A-Za-z_]/, term);
  explains({symbol: term, text: receipt}, 'ic::ALL_DEVICES', 'ic::WithFan', 'ops::filter_in!');
}
await import('../vendors/dari/packages/dsh/dsh-plugin-dari/scripts/markdown-loader.mjs');
const {guidedTools} = await import('../vendors/dari/packages/dsh/dsh-plugin-dari/src/guided-tools.ts');
const infoTool = guidedTools([], {
  ensureWorkspace: () => ({settings:{domain:'ic'}}), ensureIndex: async () => index,
}, new Map()).find(t => t.name === 'dari_kg_info');
const selectedByTrait = new Map();
for (const symbol of ['ic::ALL_DEVICES', 'ic::WithFan', 'ic::AbstractDevice::fans', 'ic::IsManaged']) {
  const {data} = await infoTool.execute({ids:[symbol]}, {});
  const [item] = data.items;
  if (item.kind === 'UnionSet') {
    for (const trait of item.facts.traits) selectedByTrait.set(trait.symbol, trait.datasetSymbols);
  }
  const text = renderInfo({ids: [symbol]}, {data}).map(b => b.text).join('\n');
  explains({symbol, text}, 'from_union!', 'filter_in!', '域内', '域外保留', '局部别名', '叠加');
  assert.doesNotMatch(text, /union_all!|\+\s*\?[A-Za-z_]/, symbol);
  if (symbol === 'ic::IsManaged') {
    explains({symbol, text}, 'ic::PON_OLT', 'ic::PON_ONU');
    assert.deepEqual(new Set(item.facts.datasetSymbols), new Set(selectedByTrait.get(symbol)));
  } else if (item.kind === 'UnionTrait') explains({symbol, text}, 'filter_in!(ic::WithFan as', '+ ic::WithFan', 'count(d.fans)');
  else {
    explains({symbol, text}, 'ic::NETWORK_DEVICE', 'from_union!(ic::AbstractDevice, ic::ALL_DEVICES as d)');
    const managed = text.split('\n').find(line => line.startsWith('`+ ic::IsManaged`'));
    assert.match(managed, /`ic::PON_OLT`/);
    assert.match(managed, /`ic::PON_ONU`/);
    assert.doesNotMatch(managed, /datasets\/|`ic::PON_DEVICE`/);
    assert.ok(item.facts.datasetSymbols.includes('ic::PON_DEVICE'));
    assert.ok(!item.facts.datasetSymbols.includes('ic::PON_OLT'));
  }
}
console.log('UnionSet and Trait discovery and scoped filter guidance passed');

// Compile the published example itself so field, role and syntax drift fail here.
const guide = readFileSync(new URL('../vendors/dari/docs/INTEGRATION.md', import.meta.url), 'utf8');
const scoped = [...guide.matchAll(/```dari\n([\s\S]*?)```/g)].map(m => m[1]).find(s => s.includes('filter_in!'));
assert.ok(scoped, 'Missing scoped union example');
for (const term of ['ic::NETWORK_DEVICE as n', 'n.name', 'ic::WithFan as f', 'exists(f->fans)']) {
  assert.ok(scoped.includes(term), `Union example missing ${term}`);
}
for (const dialect of ['Sqlite', 'Uql']) {
  const compiler = await createIntegration({model, dialect, checkOnly: true});
  try {
    compiler.compile(scoped);
    for (const trait of ['ic::IsManaged', 'ic::WithFan']) {
      const plan = scope => compiler.compile(`data matches = query! {
        from_union!(ic::AbstractDevice + ${trait}, ${scope} as d) |> count()
      }; answer tree! { Answer [UseValue(ref=matches)] };`).manifest.plans.matches.plan;
      const named = plan('ic::ALL_DEVICES');
      const explicit = plan(`[${selectedByTrait.get(trait).join(', ')}]`);
      for (const key of ['prefix', 'sql', 'bindings']) assert.deepEqual(explicit[key], named[key], `${dialect} ${trait} ${key}`);
      if (trait === 'ic::IsManaged') assert.throws(() => plan('[ic::PON_DEVICE]'), /No member|没有成员/);
    }
    compiler.compile(`data matches = query! {
      from_union!(ic::AbstractDevice + ic::WithFan, ic::ALL_DEVICES as d)
      |> project({n: count(d.fans)}) |> count()
    };
    answer tree! { Answer [UseValue(ref=matches)] };`);
  } finally { await compiler.close(); }
  console.log(dialect, 'documented scoped union example passed');
}

// D4-001. Read a dataset card in isolation, without fetching the field or relation first.
{
  const receipt = data => renderInfo({}, {data}).map(block => block.text).join('\n');
  function datasetCard(symbol) {
    const dataset = Object.values(contractModel.datasets).find(d => d.symbol === symbol);
    assert.ok(dataset, symbol);
    const data = readPoints(graph, {ids: ['datasets/' + dataset.id]});
    const [item] = data.items;
    item.dari = infoContracts(contractModel, [item])[item.id];
    return receipt(data);
  }
  const alarm = datasetCard('ic::CURRENT_ALARM');
  const dimensions = alarm.split('### 分组维度')[1].split('### ')[0];
  assert.match(dimensions, /`time_dimension occurred_at`.*告警发生时间/);
  assert.doesNotMatch(alarm, /\boccur_utc\b/);
  assert.match(dimensions, /`dimension cleared`.*`Option\(ic::AlarmCleared\)`.*Cleared\(已清除\).*Uncleared\(未清除\)/);
  assert.match(dimensions, /`dimension acknowledged`.*Option\(ic::CurrentAlarmAcknowledged\).*Unconfirmed\(未确认\)/);
  assert.match(dimensions, /`dimension original_resource_category \(dim: reported_resource_domain\)`.*`Option\(String\)`/);
  assert.match(dimensions, /`dimension event_type`.*ic::CurrentAlarmEventType.*\d+ 个取值.*info/);
  const attributes = alarm.split('#### attributes')[1];
  assert.match(attributes, /`cleared: Option\(ic::AlarmCleared\)`/);
  assert.match(attributes, /`main_resource_domain: Option\(ic::ResourceDomain\)`/);
  assert.match(attributes, /`reported_resource_domain: Option\(ic::ResourceDomain\)`/);
  for (const text of ['Uncleared(未清除)', 'NetworkDevice(网络设备)', '`node->main_device_sites`',
    'ic::relations::ALARM_MAIN_DEVICE_SITE', 'ic::relations::DEVICE_HAS_MAIN_ALARM']) {
    assert.equal(alarm.split(text).length - 1, 1, text);
  }
  assert.match(alarm, /`node->main_device` → `ic::ALL_DEVICES`.*反向.*零或一行.*不扩行.*协作设备按序列号/);
  assert.match(alarm, /`node->main_device_sites` → `ic::SITE`.*每个匹配展开一行/);
  assert.match(alarm, /filter\(exists.*不展开.*count\(\).*结果行/);
  const network = datasetCard('ic::NETWORK_DEVICE');
  assert.match(network, /`node->parent_device`.*正向.*零或一行/);
  assert.match(network, /`node->child_devices`.*反向.*零个或多个.*每个匹配展开一行/);

  const union = readPoints(graph, {ids: ['ic::ALL_DEVICES']});
  const relation = union.items[0].facts.relations.find(r => r.fromRole === 'main_alarms');
  assert.ok(relation);
  assert.match(receipt(union), /`d->main_alarms`.*零个或多个.*每个匹配展开一行/);
  const edge = readPoints(graph, {ids: [relation.symbol]});
  assert.match(receipt(edge), /`connect\(deny_none\(peer->main_device\) as d\)`.*零或一行.*不扩行/);
  // A reverse bound cannot determine the forward one. A symbol is not a navigation role.
  const missing = structuredClone(edge);
  const partial = missing.items[0].facts.relations[0];
  delete partial.cardinality.to;
  delete partial.toRole;
  assert.doesNotMatch(receipt(missing), /peer->|每个匹配展开一行|不扩行/);
  delete partial.fromRole;
  assert.doesNotMatch(receipt(missing), /d->|connect\(/);
  console.log('Dataset enum, navigation direction and match grain passed');
}
