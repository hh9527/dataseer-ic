import assert from 'node:assert/strict';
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
