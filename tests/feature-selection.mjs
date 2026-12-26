import assert from 'node:assert/strict';
import {openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';

const [model] = process.argv.slice(2);
const step = (kind, body) => ({id:kind, kind, body});
const column = (name, node, member) => ({name, value:{kind:'member', node, member}});
const project = (...fields) => step('project', {kind:'record', fields});
const asc = name => ({direction:'Asc', value:{kind:'output', name}});
const order = name => step('order_by', {terms:[asc(name)]});
const take = options => step('take', {count:3, ...options});
const device = {id:'d', dataset:'ic::NETWORK_DEVICE'};
const port = {id:'p', dataset:'ic::NETWORK_PORT'};
const base = {source:{kind:'scan', root:'d', nodes:[device]},
  steps:[project(column('key','d','id'), column('label','d','name'))]};
const append = (plan, ...steps) => ({...plan, steps:[...plan.steps, ...steps]});
const derived = (input, ...steps) => ({source:{kind:'regroup', inputs:[input]}, steps});

for (const dialect of ['Sqlite','Uql']) {
  const {bridge, request} = await openModelSession(model, dialect);
  const check = intent => request('ontology/model', {method:'transform',
    input:{intent, dialect, max_rows:bridge.contract.default_max_rows}});
  try {
    for (const end of [take(), take({check_tie:true}), take({tie_break:[asc('key')]}),
      step('nth',{count:2}), step('viewport',{})]) {
      const suffix = [order('label'), end];
      const direct = check(append(base, ...suffix));
      const split = check(derived(append(base, suffix[0]), end));
      for (const k of ['columns','result_evidence','key_columns','max_rows','min_rows','container','boundary_tie']) {
        assert.deepEqual(direct[k], split[k], `${dialect} ${end.kind} ${k}`);
      }
      if (end.kind === 'nth') assert.equal(direct.max_rows, 1);
      if (end.kind === 'viewport') assert.equal(direct.container, 'viewport');
      if (end.body.check_tie) assert.deepEqual(direct.boundary_tie.keys, ['label']);
    }
    const member = name => ({direction:'Asc', value:{kind:'member',node:'d',member:name}});
    const byMember = check(append(base, step('order_by',{terms:[member('name')]}),
      take({check_tie:true, tie_break:[member('id')]})));
    assert.deepEqual(byMember.boundary_tie.keys, ['label']);
    const renamed = derived(base, project({name:'title',value:{kind:'output',name:'label'}}));
    const renamedOrder = step('order_by',{terms:[member('name')]});
    assert.deepEqual(check(append(renamed, renamedOrder, take({check_tie:true}))).boundary_tie.keys, ['title']);
    assert.throws(() => check(append(base, order('key'), take({tie_break:[member('missing')]}))), /projected output/);
    assert.throws(() => check(append(base, order('key'))), /remote-row-bound|remote query requires/);
    assert.throws(() => check(append(base, take())), /requires order_by/);
    assert.throws(() => check(append(base, order('missing'), take())), /projected output/);
    assert.throws(() => check(append(base, order('key'), step('nth',{count:0}))), /positive position/);

    // The device may occur repeatedly in a port join. Selection is legal,
    // but the device alone does not establish uniqueness, even after renaming.
    const joined = {source:{kind:'scan', root:'d', nodes:[device,port]}, steps:[
      step('connect',{from:'p', to:'d', relation:'ic::relations::PORT_BELONGS_TO_NETWORK_DEVICE', required:true}),
      project(column('key','d','id'), column('port','p','id'))]};
    const rename = project({name:'alias', value:{kind:'output', name:'key'}});
    for (const [input, key] of [[joined,'key'], [derived(joined),'key'], [derived(joined,rename),'alias']]) {
      const sorted = append(input, order(key));
      const page = check(append(sorted, take({check_tie:true})));
      assert.equal(page.max_rows, 3);
      assert.deepEqual(page.boundary_tie.keys, [key]);
      assert.notDeepEqual(page.key_columns, [key]);
      assert.throws(() => check(append(input, take())), /requires order_by/);
      assert.throws(() => check(append(sorted, take(), step('into_opt',{}))), /optional-row-bound|into_opt requires|至多返回一行/);
    }
    const ranked = check(append(joined, order('key'), take({check_tie:true,tie_break:[asc('port')]})));
    assert.deepEqual(ranked.boundary_tie.keys, ['key']);
    console.log(dialect, 'scan selection evidence passed');
  } finally { await bridge.close(); }
}
