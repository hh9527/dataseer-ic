import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from '../vendors/dari/packages/dari-core/src/index.ts';
import {createIntegration, createExecution} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import {openUqlReferenceExecutor} from '../vendors/dari/tests/uql-reference-executor.ts';
import {createBinder,openModelSession} from '../vendors/dari/packages/dari-model/src/telora-model.ts';
import {openSqlite} from '../vendors/dari/packages/dari-model/src/sqlite-executor.ts';

const [model, database] = process.argv.slice(2);
const abstractEndpoint = readFileSync(new URL('./dari-cases/D4-001/ok-union-abstract-endpoint.dari',import.meta.url),'utf8');
const source = (branch, steps) => `data result=query! {
  union_all!(ic::AbstractDevice,[${branch},from(ic::SERVER_DEVICE)] as d)
  |> ${steps}
}; answer tree! {Answer [UseValue(ref=result)]};`;
const network = 'from(ic::NETWORK_DEVICE as n)';
const ranked = `${network} |> top_per(n,asc(n.id),1)`;
const peer = 'from(ic::NETWORK_SLOT as s) |> top_per({slot:s.id},asc(s.id),1) |> connect(deny_none(s->device) as n)';
const early = 'filter(d.name != "") |> project({v:case_when($.name == "X",1,0),id:d.device_id}) |> count_distinct($.id)';
const staged = 'project({label:d.name,id:d.device_id}) |> filter($.label != "") |> project({v:case_when($.label == "X",1,0),id:$.id}) |> count_distinct($.id)';
const alarms = steps => `data result=query! {
  from(ic::CURRENT_ALARM as a)
  |> connect(deny_none(a->main_device) as d)
  |> ${steps}
}; answer tree! {Answer [UseValue(ref=result)]};`;
for (const dialect of ['Sqlite','Uql']) {
  // Exercise the wire boundary independently of the surface planner.
  const {bridge,request} = await openModelSession(model,dialect);
  const transform = intent => request('ontology/model',{method:'transform',
    input:{intent,dialect,max_rows:bridge.contract.default_max_rows}});
  try {
    const output = name => ({kind:'output',name});
    const project = (name,value) => ({kind:'project',body:{kind:'record',fields:[{name,value}]}});
    const cast = (member,after='x',side) => transform({
      source:{kind:'scan',nodes:[{id:'n',dataset:'ic::NETWORK_DEVICE'}],root:'n'},
      steps:[
        project('old',{kind:'member',node:'n',member}),
        {kind:'project',body:{kind:'record',fields:[
          {name:'key',value:output('old')},...(side ? [{name:'side',value:side}] : []),
        ]}},
        {kind:'cast_as',body:{target:'ic::AbstractDevice'}},
        project('x',output('device_id')),
        project('out',output(after)),
        {kind:'count_distinct',body:{column:'out'}},
      ].map((s,i)=>({...s,id:`s${i}`})),
    });
    const id = {kind:'member',node:'n',member:'id'};
    assert.throws(()=>transform({
      source:{kind:'scan',nodes:[{id:'n',dataset:'ic::NETWORK_DEVICE'}],root:'n'},
      steps:[
        {id:'restrict',kind:'filter',body:{kind:'binary',op:'!=',left:id,right:id}},
        {id:'cast',kind:'cast_as',body:{target:'ic::AbstractDevice',lookup:true}},
        {...project('key',output('device_id')),id:'export'},
      ],
    }),/total coverage by an unrestricted direct cast/);
    assert.equal(cast('id').columns[0].name,'count');
    const equalSelf = name => ({kind:'binary',op:'==',left:output(name),right:output(name)});
    assert.equal(cast('id','x',equalSelf('old')).columns[0].name,'count');
    assert.throws(()=>cast('id','x',equalSelf('missing')),/unknown column/);
    assert.throws(()=>cast('name','x',equalSelf('old')),/complete projected endpoint identity/);
    assert.throws(()=>cast('name'),/complete projected endpoint identity/);
    assert.throws(()=>cast('id','device_id'),/projected expression references an unknown column/);
    const member = (node,member) => ({kind:'member',node,member});
    const record = fields => ({kind:'project',body:{kind:'record',fields:Object.entries(fields).map(([name,value])=>({name,value}))}});
    const connect = (from,to,relation,required=true) => ({kind:'connect',body:{from,to,
      relation:`ic::relations::${relation}`,...(required ? {required} : {allow_missing:true})}});
    const check = (nodes,steps) => transform({
      source:{kind:'scan',root:nodes[0].id,nodes},steps:steps.map((s,i)=>({...s,id:`s${i}`})),
    });
    const lookup = ({required=true,key='id',both=false,explicit=false,computed=true,parent=false}={}) => {
      const nodes = [{id:'n',dataset:parent?'ic::NETWORK_DEVICE':'ic::NETWORK_SLOT'},{id:'p',dataset:'ic::NETWORK_DEVICE'}];
      const edge = parent ? connect('n','p','NETWORK_DEVICE_BELONGS_TO_PARENT_DEVICE',required)
        : connect('p','n','NETWORK_DEVICE_HAS_NETWORK_SLOT',required);
      return check(nodes,[edge,
        record({k:member('p',key),...(both?{self:member('n','id')}:{})}),
        record({renamed:output('k'),...(computed?{side:equalSelf('k')}:{}),...(both?{self:output('self')}:{})}),
        {kind:'cast_as',body:{target:'ic::AbstractDevice',...(explicit?{node:'p'}:{})}},
        project('x',output('device_id')),{kind:'group_by',body:record({}).body},
        project('count',{kind:'call',name:'count',args:[]}),{kind:'into_scalar',body:{}},
      ]);
    };
    const navigate = ({required=true,key='device_id',forward=true,refine=false}={}) => check([
      {id:'a',dataset:'ic::CURRENT_ALARM'},{id:'d',dataset:'ic::ALL_DEVICES',union:{id:'ic::ALL_DEVICES'}},
      {id:'s',dataset:'ic::SITE'},
    ],[
      connect('d','a','DEVICE_HAS_MAIN_ALARM',required),
      ...(refine?[{kind:'filter',body:{kind:'call',name:'is_some',args:[member('d','device_id')]}}]:[]),
      ...(forward?[project('dev',member('d',key)),project('x',output('dev'))]:[]),
      connect('d','s','DEVICE_BELONGS_TO_SITE'),
      ...(!forward?[project('x',member('d',key))]:[]),{kind:'count_distinct',body:{column:'x'}},
    ]);
    assert.throws(()=>lookup({required:false}),/requires a matched endpoint/);
    assert.throws(()=>lookup({key:'name'}),/complete projected endpoint identity/);
    assert.throws(()=>lookup({parent:true,both:true}),/ambiguous union endpoint identity/);
    assert.throws(()=>lookup({parent:true,both:true,required:false,explicit:true}),/requires a matched endpoint/);
    assert.throws(()=>navigate({required:false}),/requires a matched endpoint/);
    assert.throws(()=>navigate({key:'name'}),/complete projected endpoint identity/);
    const reader = dialect === 'Uql' ? openUqlReferenceExecutor(database) : openSqlite(database);
    const bind = createBinder(dialect);
    const count = async plan => Number((await reader.read(bind({checked:plan,constants:new Map(),parameterTypes:new Map()},[]))).rows[0].count);
    try {
      const slots = await count(lookup({computed:false}));
      assert.ok(slots > 0);
      assert.equal(await count(lookup()),slots);
      assert.equal(await count(lookup({parent:true,both:true,explicit:true})),await count(lookup({parent:true,computed:false})));
      const sites = await count(navigate({forward:false}));
      assert.ok(sites > 0);
      assert.equal(await count(navigate()),sites);
      assert.equal(await count(navigate({required:false,refine:true})),sites);
    } finally { await reader.close(); }
  } finally { await bridge.close(); }
  const compiler = await createIntegration({model,dialect,checkOnly:true});
  const run = (branch, steps) => execute(source(branch,steps));
  async function execute(text,values=false) {
    const artifact = compiler.compile(text);
    const host = createExecution({model,database,dialect,
      uql:dialect === 'Uql' ? openUqlReferenceExecutor(database) : undefined},artifact,text);
    try {
      const result = await resolve(host.program,{}, {model:host.executor,contextContractId:artifact.contextContractId});
      return values ? result.values.result : result.answer;
    } finally { await host.close(); }
  }
  try {
    for (const branch of [network, ranked, peer]) {
      assert.equal(await run(branch,early),await run(branch,staged));
    }
    const filtered = `${network} |> filter(n.name != "")`;
    const forwarded = `${filtered} |> project({key:n.id}) |> project({alias:$.key})`;
    const expected = await run(filtered,early);
    assert.equal(await run(forwarded,early),expected);
    const external = `data selected=query! {${forwarded}};`;
    for (const branch of ['selected','from(selected as s) |> project({next:s.alias})']) {
      assert.equal(await execute(external + source(branch,early)),expected);
    }
    assert.throws(() => compiler.compile(source(`${network} |> project({id:n.name})`,early)),/complete identity/);
    const maybePeer = 'from(ic::NETWORK_SLOT as s) |> connect(allow_none(s->device) as n) |> project({key:n.id})';
    assert.throws(() => compiler.compile(source(maybePeer,early)),/matched endpoint/);
    const slots = 'from(ic::NETWORK_SLOT as s) |> connect(allow_none(s->device) as n)';
    const inner = slots.replace('allow_none','deny_none');
    const totalRows = 'project({id:d.device_id}) |> count()';
    const uniqueRows = 'project({id:d.device_id}) |> count_distinct($.id)';
    const keys = input => compiler.checkSummary(`data result=query! {
      ${input} |> project({id:d.device_id}) |> order_by(asc($.id)) |> top(10)
    }; answer tree! {Answer []};`).declarations.get('result').keyColumns;
    const allDevices = 'from_union!(ic::AbstractDevice,ic::ALL_DEVICES as d)';
    const twice = `union_all!(ic::AbstractDevice,[${network},${network}] as d)`;
    assert.deepEqual(keys(allDevices),['id']);
    assert.equal(keys(twice),undefined);
    const bag = await run(inner,totalRows);
    const unique = await run(inner,uniqueRows);
    assert.notEqual(bag,unique,`${dialect} fixture must contain repeated device keys`);
    const computed = `${slots} |> project({key:n.id,side:case_when(s.id == s.id,1,0)})`;
    for (const branch of [
      `${inner} |> project({key:n.id})`,
      `${slots} |> filter(is_some(n.id))`,
      `${slots} |> filter(is_some(n.id)) |> project({key:n.id})`,
      `${maybePeer} |> filter(is_some($.key)) |> project({renamed:$.key})`,
      `${computed} |> filter(!is_none($.key)) |> project({renamed:$.key})`,
    ]) {
      assert.equal(await run(branch,totalRows),bag,`${dialect} ${branch}`);
      assert.equal(await run(branch,uniqueRows),unique,`${dialect} ${branch}`);
    }
    assert.throws(()=>compiler.compile(source(`${computed} |> filter(is_some($.key) || $.side == 1)`,totalRows)),/matched endpoint/);
    assert.throws(()=>compiler.compile(source(`${computed} |> filter(is_some($.key)) |> project({id:$.side})`,totalRows)),/complete identity/);
    const parents = `${network} |> connect(deny_none(n->parent_device) as p)`;
    assert.throws(()=>compiler.compile(source(parents,totalRows)),/ambiguous union endpoint identity/);
    const both = `${parents} |> project({a:n.id,b:p.id})`;
    assert.throws(()=>compiler.compile(source(both,totalRows)),/ambiguous union endpoint identity/);
    for (const key of ['a','b']) {
      assert.equal(await run(`${both} |> project({id:$.${key}})`,totalRows),await run(`${parents} |> project({id:${key === 'a' ? 'n' : 'p'}.id})`,totalRows));
    }
    // The semi-join preserves private identities, not just the membership key.
    const ports = 'data ports=query! {from(ic::NETWORK_PORT) |> project({dev:$.parent_device_id})};';
    const matched = branch => `${branch} |> filter(exists(n.id,ports.dev))`;
    const memberCount = branch => execute(ports + source(branch,totalRows));
    const devices = suffix => execute(ports + source(matched(inner) + suffix,
      'filter(d.resource_domain == ic::ResourceDomain::NetworkDevice) |> project({id:d.device_id}) |> order_by(asc($.id)) |> top(100)')
      .replace('UseValue(ref=result)','Table(data=result)'),true);
    const repeated = await devices('');
    const explicitKeys = await devices(' |> project({k:n.id}) |> distinct()');
    assert.ok(explicitKeys.length > 0 && repeated.length > explicitKeys.length && repeated.length < 100,
      'expected repeated device keys without clipping');
    assert.ok(repeated.every(row => row.id != null));
    assert.deepEqual(await devices(' |> distinct()'),explicitKeys);
    assert.deepEqual(await devices(' |> project({k:n.id,slot:s.id}) |> distinct()'),repeated);
    for (const branch of [network,inner]) {
      const explicit = `${matched(branch)} |> project({renamed:n.id})`;
      assert.equal(await memberCount(matched(branch)),await memberCount(explicit));
    }
    assert.equal(await memberCount(`${matched(network)} |> distinct()`),
      await memberCount(`${matched(network)} |> project({id:n.id}) |> distinct()`));
    assert.throws(()=>compiler.compile(ports + source(`${matched(network)} |> project({id:n.name})`,totalRows)),/complete identity/);
    assert.throws(()=>compiler.compile(ports + source(matched(parents),totalRows)),/ambiguous union endpoint identity/);
    const site = 'connect(deny_none(d->site) as s) |> project({id:s.id}) |> count()';
    const presentDevice = (test,tail) => alarms(`filter(${test}) |> ${tail}`).replace('deny_none(a->','allow_none(a->');
    const siteRows = await execute(alarms(site));
    assert.notEqual(siteRows,'*0*');
    assert.equal(await execute(presentDevice('is_some(d.device_id)',site)),siteRows);
    assert.equal(await execute(presentDevice('is_some(d.name)',site)),siteRows);
    assert.equal(await execute(presentDevice('is_some(d.device_id) || !is_none(d.device_id)',site)),siteRows);
    assert.throws(()=>compiler.compile(presentDevice('is_some(d.no_field)',site)),/Attribute no_field has no mapping/);
    for (const between of [
      'connect(allow_none(a->referenced_site) as t)',
      'connect(allow_none(d->site) as t)',
      'filter(exists(a->referenced_site))',
    ]) {
      const required = alarms(`${between} |> ${site}`);
      const optional = alarms(`${between} |> filter(is_some(d.device_id)) |> ${site}`).replace('deny_none(a->','allow_none(a->');
      assert.equal(await execute(optional),await execute(required));
    }
    const dualOptional = alarms(`connect(allow_none(a->main_device) as e)
      |> filter(is_some(e.device_id)) |> filter(is_some(d.device_id)) |> ${site}`).replace('deny_none(a->','allow_none(a->');
    assert.equal(await execute(dualOptional),await execute(alarms(`connect(deny_none(a->main_device) as e) |> ${site}`)));
    const reverse = 'filter(exists(d->main_alarms)) |> project({id:d.device_id}) |> count()';
    assert.equal(await execute(presentDevice('!is_none(d.device_id)',reverse)),await execute(alarms(reverse)));
    assert.throws(()=>compiler.compile(presentDevice('is_some(d.device_id) || a.alarm_name != "X"',site)),
      /optional join requires an independent source relation/);
    // Both arms have exclusive matches. Check the disjoint bag decomposition
    // of OR, including negation and two independently numbered witnesses.
    const bridged = conditions => alarms(`connect(deny_none(a->main_device) as e)
      |> ${conditions.map(test => `filter(${test})`).join(' |> ')} |> project({x:d.device_id,y:e.device_id}) |> count()`);
    const rows = async (...conditions) => Number((await execute(bridged(conditions))).replaceAll('*',''));
    const witness = 'exists(d->main_alarms,2)';
    const networkEnd = 'e.resource_domain == ic::ResourceDomain::NetworkDevice';
    const bothMatch = await rows(`${witness} && ${networkEnd}`);
    assert.equal(bothMatch,await rows(witness,networkEnd));
    const first = await rows(witness);
    const secondOnly = await rows(`!${witness} && ${networkEnd}`);
    assert.ok(first > bothMatch && secondOnly > 0);
    assert.equal(await rows(`${witness} || ${networkEnd}`),first + secondOnly);
    assert.equal(await rows(`${networkEnd} || ${witness}`),first + secondOnly);
    assert.equal(await rows(`!(${witness} || ${networkEnd})`),await rows(`!${witness}`,`!(${networkEnd})`));
    assert.equal(await rows(`${witness} || exists(e->main_alarms,3)`),first);
    assert.equal(await rows(`${witness} || !exists(e->main_alarms,3)`),await rows('exists(d->main_alarms)'));
    const via = (edge,test) => alarms(`connect(deny_none(a->main_device) as e) |> connect(deny_none(${edge}) as t)
      |> filter(${test}) |> project({x:d.device_id,y:e.device_id}) |> count()`);
    const atSite = async test => Number((await execute(via('d->site',test))).replaceAll('*',''));
    const children = 'exists(t->child_sites)';
    const withChildren = await atSite(children);
    const others = await atSite(`!${children} && ${networkEnd}`);
    assert.ok(withChildren > 0 && others > 0);
    assert.equal(await atSite(`${children} || ${networkEnd}`),withChildren + others);
    assert.throws(()=>compiler.compile(via('d->main_alarms',`exists(t->referenced_site) || ${networkEnd}`)),
      /cross-branch witness requires its anchor identity/);
    const fanExists = `data rows=query! {
      from_union!(ic::AbstractDevice + ic::IsManaged + ic::WithFan, ic::ALL_DEVICES as d)
      |> project({key:d.device_id}) |> filter(exists($->fans))
      |> project({dev:$.key}) |> order_by(asc($.dev)) |> top(5)
    }; answer tree! {Answer [Table(data=rows)]};`;
    compiler.compile(fanExists);
    const fanRows = fanExists.replace('order_by(asc($.dev)) |> top(5)','count()').replace('Table(data=rows)','UseValue(ref=rows)');
    assert.equal(await execute(fanRows.replace('key:d.device_id','key:d.device_id,side:case_when(d.name == "X",1,0)')),
      await execute(fanRows));
    assert.throws(() => compiler.compile(fanExists.replace(' + ic::WithFan','')),/requires ic::WithFan/);
    // A rank wraps the union before the name is used. It must preserve the
    // row contract without borrowing fields from the eventual projection.
    const rankById = 'top_per({key:$.device_id},asc($.device_id),1)';
    const late = `${rankById} |> filter(d.name != "") |> project({label:d.name}) |> count_distinct($.label)`;
    const explicit = `project({device_id:d.device_id,name:d.name}) |> ${rankById}
      |> filter($.name != "") |> project({label:$.name}) |> count_distinct($.label)`;
    assert.equal(await run(network,late),await run(network,explicit));
    const missing = /unknown projected column|投影结果中没有该列/;
    for (const prefix of ['',`${rankById} |> `]) {
      assert.throws(() => compiler.compile(source(network,`${prefix}project({label:d.no_such_field}) |> count()`)),missing);
    }
    // Projection closes the original namespace even when a new label happens
    // to use the name of another public field.
    assert.equal(await run(network,'project({name:d.device_id}) |> count_distinct($.name)'),
      await run(network,'count_distinct(d.device_id)'));
    assert.throws(() => compiler.compile(source(network,'project({name:d.name}) |> count_distinct(d.device_id)')),
      /unknown alias|expired alias|名称未绑定|投影后只能/);
    const manufacturer = 'project({maker:d.manufacturer}) |> count()';
    compiler.compile(source(network,manufacturer));
    // Manufacturer is an extra alignment attribute, absent on collaboration.
    // Implementations outside the requested set cannot supply it.
    const collab = 'from(ic::COLLABORATION_DEVICE)';
    for (const branches of [collab,`${collab},${network}`,`${network},${collab}`]) {
      assert.throws(() => compiler.compile(source(branches,manufacturer).replace(',from(ic::SERVER_DEVICE)','')),missing);
    }
    const grouped = (prefix,key,policy='deny_none') => `data result=query! {
      from(ic::CURRENT_ALARM as a) ${prefix}
      |> group_by({device:${policy}({${key}})})
      |> project({kind:$.kind,id:$.id,n:count()}) |> count()
    }; answer tree! {Answer [UseValue(ref=result)]};`;
    const directKey = 'kind:a.main_resource_domain,id:a.main_device_id';
    const renamedKeys = '|> project({domain:a.main_resource_domain,dev:a.main_device_id})';
    for (const policy of ['allow_none','deny_none']) {
      const direct = await execute(grouped('',directKey,policy));
      assert.equal(await execute(grouped(renamedKeys,'id:$.dev,kind:$.domain',policy)),direct);
      assert.equal(await execute(grouped(`${renamedKeys} |> project({x:$.dev,y:$.domain})`,'kind:$.y,id:$.x',policy)),direct);
    }
    const invalid = /composite dimension/;
    // A singleton names a scalar. Only the two-member record can claim
    // CURRENT_ALARM.main_device (main_resource_domain, main_device_id).
    const singleton = grouped(renamedKeys,'id:$.dev');
    const scalar = singleton.replace('kind:$.kind,','');
    assert.equal(await execute(scalar),await execute(scalar.replace(
      'device:deny_none({id:$.dev})','id:deny_none($.dev)')));
    assert.throws(()=>compiler.compile(singleton),error=>{
      const issue = error.diagnostics[0];
      assert.equal(issue.code,'unknown-projected-column');
      assert.equal(issue.expression,'$.kind');
      return true;
    });
    for (const key of ['kind:$.dev,id:$.dev','kind:$.domain,id:$.domain']) {
      assert.throws(() => compiler.compile(grouped(renamedKeys,key)),/expected a published composite dimension/);
    }
    const twoAlarms = '|> connect(deny_none(a->main_device) as d) |> connect(deny_none(d->main_alarms) as b)';
    for (const owner of ['a','b']) {
      compiler.compile(grouped(`${twoAlarms}
        |> project({x:${owner}.main_resource_domain,y:${owner}.main_device_id})
        |> project({dev:$.y,domain:$.x})`, 'kind:$.domain,id:$.dev'));
    }
    // Both plans bind a local node_0 called a. The join key does not
    // authorize constructing a dimension out of two different occurrences.
    const scoped = domain => `data left=query! {from(ic::CURRENT_ALARM as a)
        |> project({id:a.alarm_sequence_number,l:a.main_resource_domain})};
      data right=query! {from(ic::CURRENT_ALARM as a)
        |> project({id:a.alarm_sequence_number,z:a.main_resource_domain,v:a.main_device_id})};
      data result=query! {from(left) |> connect(deny_none(right) as r)
        |> project({x:${domain},y:r.v}) |> project({dev:$.y,domain:$.x})
        |> group_by({device:deny_none({kind:$.domain,id:$.dev})})
        |> project({kind:$.kind,id:$.id,n:count()}) |> count()
      }; answer tree! {Answer [UseValue(ref=result)]};`;
    compiler.compile(scoped('r.z'));
    assert.throws(() => compiler.compile(scoped('$.l')), /composite dimension from one source/);
    assert.throws(() => compiler.compile(grouped(twoAlarms,'kind:a.main_resource_domain,id:b.main_device_id')),invalid);
    assert.throws(() => compiler.compile(grouped(`${twoAlarms} |> project({x:a.main_resource_domain,y:b.main_device_id})`,
      'kind:$.x,id:$.y')),invalid);
    assert.equal(await run(network,'count()'),await run(network,'project({id:$.device_id}) |> count()'));
    assert.equal(await run(network,'project({v:case_when($.name == "X",1,0)}) |> count_distinct($.v)'),
      await run(network,'project({n:d.name}) |> project({v:case_when($.n == "X",1,0)}) |> count_distinct($.v)'));
    assert.throws(() => compiler.compile(source(peer.replace('deny_none','allow_none'),early)), /Union alignment requires a matched endpoint/);
    assert.throws(() => compiler.compile(source(network,'project({label:d.name}) |> count_distinct($.name)')), /unknown projected column|投影结果中没有该列/);
    const device = 'd.resource_domain == ic::ResourceDomain::NetworkDevice';
    const alarm = 'a.alarm_name != ""';
    const total = 'project({alarm:a.alarm_name}) |> count()';
    const split = await execute(alarms(`filter(${device}) |> filter(${alarm}) |> ${total}`));
    for (const op of ['&&','||']) {
      const joined = await execute(alarms(`filter(${device} ${op} ${alarm}) |> ${total}`));
      const renamed = await execute(alarms(`project({domain:d.resource_domain,label:a.alarm_name})
        |> filter($.domain == ic::ResourceDomain::NetworkDevice ${op} $.label != "") |> count()`));
      assert.equal(joined,renamed,`${dialect} correlated ${op}`);
      if (op === '&&') assert.equal(joined,split,`${dialect} split conjunction`);
    }
    const complete = 'project({severity:$.severity,n:count()}) |> include_empty() |> count()';
    assert.equal(await execute(alarms(`group_by(deny_none(a.severity)) |> ${complete}`)),
      await execute(alarms(`project({level:deny_none(a.severity)}) |> group_by({severity:$.level}) |> ${complete}`)));
    assert.throws(() => compiler.compile(alarms('project({alarm:a.alarm_name}) |> include_empty() |> count()')),
      /include_empty requires a grouped enum/);
    assert.throws(() => compiler.compile(alarms(`filter(${device}) |> project({alarm:a.alarm_name})
      |> filter($.domain == ic::ResourceDomain::NetworkDevice) |> count()`)), /unknown projected column|投影结果中没有该列/);
    // Collaboration has an explicitly absent links mapping. An inner expansion
    // removes those rows, while a left expansion keeps exactly one per input.
    const collaboration = steps => `data result=query! {
      from(ic::ALL_DEVICES as d)
      |> filter(d.resource_domain == ic::ResourceDomain::Collaboration)
      ${steps} |> project({id:d.device_id}) |> count()
    }; answer tree! {Answer [UseValue(ref=result)]};`;
    const all = await execute(collaboration(''));
    const none = await execute(collaboration(`|> filter(${device})`));
    assert.equal(none,'*0*',`${dialect} contradictory domain filters`);
    assert.equal(await execute(collaboration('|> connect(deny_none(d->links) as l)')),none);
    assert.equal(await execute(collaboration('|> connect(allow_none(d->links) as l)')),all);
    assert.equal(await execute(collaboration(`|> filter(!(${device}))`)),all);
    // Compare branch specialization with a filter over already aligned rows.
    // The latter sees the published enum values, including unmapped NULLs.
    const classes = (predicate, staged) => `data result=query! {
      from_union!(ic::AbstractDevice + ic::IsManaged, ic::ALL_DEVICES as d)
      ${staged ? '|> project({cls:d.resource_class,domain:d.resource_domain})' : ''}
      |> filter(${staged ? predicate.replaceAll('d.resource_class','$.cls').replaceAll('d.resource_domain','$.domain') : predicate})
      ${staged ? '' : '|> project({cls:d.resource_class,domain:d.resource_domain})'}
      |> count()
    }; answer tree! {Answer [UseValue(ref=result)]};`;
    const switches = ['NetworkSwitch','StorageEthernetSwitch','StorageFcSwitch']
      .map(key => `d.resource_class == ic::ResourceClass::${key}`).join(' || ');
    const other = 'd.resource_domain == ic::ResourceDomain::Collaboration';
    for (const predicate of [switches, `(${switches}) || ${other}`, `(${switches}) && ${other}`,
      `!(${switches})`, `(${switches}) || is_none(d.resource_class)`]) {
      const count = await execute(classes(predicate,false));
      assert.equal(count,await execute(classes(predicate,true)),`${dialect} ${predicate}`);
      if (predicate.includes('&&')) assert.equal(count,none);
    }
    compiler.compile(abstractEndpoint);
    // Keep the execution fixture independent of the rolling window in D4-001.
    const alarmDevices = (relation,key) => `from(ic::CURRENT_ALARM as a)
      |> connect(deny_none(a->${relation}) as d)
      |> project({seq:a.alarm_sequence_number,dev:d.${key}})`;
    const main = alarmDevices('main_device','device_id');
    const related = alarmDevices('related_network_devices','id');
    const aligned = `union_all!(ic::AbstractDevice,[${main},${related}] as d)`;
    const size = input => `data result=query! {${input} |> count()}; answer tree! {Answer [UseValue(ref=result)]};`;
    assert.throws(()=>compiler.compile(size(aligned.replace('deny_none','allow_none'))),/matched endpoint/);
    assert.throws(()=>compiler.compile(size(aligned.replace('dev:d.device_id','dev:d.name'))),/complete identity/);
    const leftCount = await execute(size(main),true);
    const rightCount = await execute(size(related),true);
    assert.ok(leftCount > 0 && rightCount > 0);
    assert.equal(await execute(size(aligned),true),leftCount + rightCount);
    const frequencies = (input,key='$.dev') => execute(`data result=query! {
      ${input} |> group_by({dev:${key}}) |> project({dev:$.dev,n:count()})
      |> order_by(desc($.n),asc($.dev)) |> top(100)
    }; answer tree! {Answer [Table(data=result)]};`,true);
    // Only compare keys seen on all three pages. Missing keys may be clipped.
    const left = await frequencies(main);
    const right = await frequencies(related);
    const union = await frequencies(aligned,'d.device_id');
    let shared = 0;
    for (const {dev,n} of union) {
      const a = left.find(row=>row.dev === dev);
      const b = right.find(row=>row.dev === dev);
      if (!a || !b) continue;
      assert.equal(n,a.n + b.n,`${dialect} ${dev}`);
      if (a.n > 1 && b.n > 1) shared++;
    }
    assert.ok(shared > 0,'expected repeated devices shared by both alarm branches');

    // Compare scoped filters with independent scans of the affected members.
    const countRows = input => execute(size(input),true);
    const onNetwork = predicate => ` |> filter_in!(ic::NETWORK_DEVICE as n, ${predicate})`;
    const named = allDevices + onNetwork('n.name != ""');
    const networkCount = await countRows(network);
    const deviceCount = await countRows(allDevices);
    const outside = deviceCount - networkCount;
    assert.ok(networkCount > 0 && outside > 0);
    assert.equal(await countRows(named),outside + await countRows(`${network} |> filter(n.name != "")`));
    const roots = onNetwork('is_none(n.parent_device_id)');
    const products = onNetwork('n.product_name != ""');
    const rootCount = await countRows(`${network} |> filter(is_none(n.parent_device_id))`);
    const selected = await countRows(`${network} |> filter(is_none(n.parent_device_id) && n.product_name != "")`);
    assert.ok(selected > 0 && selected < rootCount && rootCount < networkCount);
    const missingProducts = await countRows(`${network} |> filter(is_none(n.product_name))`);
    assert.ok(missingProducts > 0);
    assert.equal(await countRows(allDevices + onNetwork('is_none(n.product_name)')),outside + missingProducts);
    assert.equal(await countRows(allDevices + roots),outside + rootCount);
    const narrowed = allDevices + roots + products;
    assert.equal(await countRows(narrowed),outside + selected);
    assert.equal(await countRows(`${narrowed} |> filter(${device})`),selected);
    const serverCount = await countRows('from(ic::SERVER_DEVICE)');
    assert.ok(serverCount > 0 && serverCount < outside);
    const noServers = ' |> filter_in!(ic::SERVER_DEVICE as n, n.name != n.name)';
    assert.equal(await countRows(narrowed + noServers),outside - serverCount + selected);
    assert.deepEqual(keys(narrowed),['id']);
    // Moving a member filter ahead of selection can change the selected rows.
    for (const selection of [
      'top(1)',
      'project({id:d.device_id}) |> order_by(asc($.id)) |> nth(1)',
      'filter(d.device_id == max(d.device_id))',
    ]) {
      assert.throws(() => compiler.compile(size(`${allDevices} |> ${selection}${roots}`)),
        /filter_in! requires a bound union source/, `${dialect}: filter_in! after ${selection}`);
    }
    // An aligned bag exposes the common row, not private member fields.
    assert.equal(await countRows(twice),2 * networkCount);
    assert.throws(()=>compiler.compile(size(twice + roots)),/filter_in! requires a bound union source/);

    const withFan = 'from_union!(ic::AbstractDevice + ic::WithFan,ic::ALL_DEVICES as d)';
    const fanDomainCount = await countRows(withFan);
    const havingFans = await countRows(`${withFan} |> filter(exists(d->fans))`);
    assert.ok(havingFans > 0 && havingFans < fanDomainCount && fanDomainCount < deviceCount);
    const onFan = predicate => ` |> filter_in!(ic::WithFan as f, ${predicate})`;
    const fans = onFan('exists(f->fans)');
    assert.equal(await countRows(allDevices + fans),deviceCount - fanDomainCount + havingFans);
    const noFans = onFan('!exists(f->fans)');
    for (const filters of [fans + noFans,noFans + fans]) {
      assert.equal(await countRows(allDevices + filters),deviceCount - fanDomainCount);
    }
    // Reuse the alias with different thresholds so a shared witness slot is observable.
    const multipleFans = await countRows(`${withFan} |> filter(exists(d->fans,2))`);
    assert.ok(multipleFans > 0 && multipleFans < havingFans);
    assert.equal(await countRows(allDevices + fans + onFan('!exists(f->fans,2)')),
      deviceCount - fanDomainCount + havingFans - multipleFans);
    const nonServerFans = await countRows(`${withFan} |> filter(exists(d->fans))
      |> filter(d.resource_domain != ic::ResourceDomain::Server)`);
    assert.ok(nonServerFans > 0 && nonServerFans < havingFans);
    for (const filters of [fans + noServers,noServers + fans]) {
      assert.equal(await countRows(allDevices + filters),deviceCount - fanDomainCount + nonServerFans);
    }
    assert.throws(()=>compiler.compile(size(`${named} |> filter(n.name != "")`)),/unknown alias n/);
    assert.throws(()=>compiler.compile(size(`${allDevices} |> filter_in!(ic::SITE as s, s.name != "")`)),
      /filter_in! requires a selected union member or trait/);
    console.log(dialect, 'aligned union feature composition passed');
  } finally { await compiler.close(); }
}
