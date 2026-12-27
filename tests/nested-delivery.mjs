import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseDeliverableHtml,loadOrCreateDeliveryKey} from '../vendors/dari/packages/dari-model/src/delivery-html.ts';
import {createViewportHandler} from '../vendors/dari/packages/dari-model/src/web-hydration.ts';
import {validatePayload} from '../vendors/dari/packages/dari-core/src/presentation-contract.ts';
import {presentationRoute} from './presentation-route.mjs';
import {delivery} from '../vendors/dari/packages/dsh/dsh-plugin-dari-client/src/presentation.ts';
import {checkPresentation,checkTable} from './presentation.mjs';

export const nestedSource=readFileSync(new URL('./dari-cases/presentation/ok-nested-delivery.dari',import.meta.url),'utf8');

export function nestedWidgets(tree,widgets,published=false){
  checkPresentation(tree,widgets,true);
  assert.equal(widgets.length,4);
  const [section,second,last]=tree;
  assert.equal(tree.length,3);
  assert.equal(section.kind,'section');
  assert.deepEqual(section.props,{id:'summary',class:'card',lang:'zh',title:'概览'});
  const [heading,div,kpi,paragraph]=section.children;
  assert.deepEqual(section.children.map(n=>n.kind),['h1','div','Kpi','p']);
  assert.deepEqual(heading.children,['嵌套交付']);
  assert.equal(div.children.length,1);
  const [grid]=div.children;
  assert.equal(grid.kind,'Grid');
  assert.equal(grid.props.cols,2);
  assert.deepEqual(grid.children.map(n=>[n.kind,n.props.title]),[['Note','左栏'],['Note','右栏']]);
  const [left,right]=grid.children;
  assert.deepEqual(left.children.map(n=>n.kind),['p','Widget','p']);
  assert.deepEqual([left.children[0].children,left.children[2].children],[['分支之前'],['分支之后']]);
  assert.deepEqual(right.children.map(n=>n.kind),['Widget']);
  assert.ok(!JSON.stringify(tree).includes('未命中分支'));
  const byId=new Map(widgets.map(w=>[w.widgetId,w]));
  const [first,chart,other,bounded]=[left.children[1],right.children[0],second,last].map(node=>byId.get(node.widgetId));
  assert.deepEqual([first,chart,other,bounded].map(w=>[w.binding,w.component,w.interactive]),[
    ['devices','table','viewport'],['bars','chart','bounded'],['devices','table','viewport'],['bars','table','bounded'],
  ]);
  assert.deepEqual(kpi.props,{label:'设备数',note:'台'});
  assert.deepEqual(kpi.children,[{kind:'UseValue',props:{ref:'devices.total_count',text:String(first.total)}}]);
  assert.equal(paragraph.children[0],'详见');
  const link=paragraph.children[1];
  assert.equal(link.kind,'UseReport');
  assert.equal(link.props.text,'明细报告');
  assert.ok(!('children' in link));
  assert.match(link.props.href,published?/^\/api\/dari\/report\?/:/^detail\.html$/);
  assert.match(right.children[0].props.src,published?/^\/api\/file\?/:/^chart_1\.svg$/);
  assert.deepEqual(first.tablePayload.columns.map(c=>c.label),['设备名 ↑','编号']);
  assert.deepEqual(other.tablePayload.columns.map(c=>c.label),['编号','设备名 ↑']);
  assert.ok(first.fetched>=6);
  assert.deepEqual(first.tablePayload.rows,other.tablePayload.rows.map(([id,name])=>[name,id]));
  assert.deepEqual(bounded.tablePayload.rows,[['甲','7'],['乙','12']]);
  assert.equal(bounded.tablePayload.columns[1].align,'right');
  return [first,other];
}

export async function checkSubmittedDelivery({messageSource,files,sourceHash}){
  const {attachmentRef}=messageSource;
  const html=files.get(attachmentRef.name);
  const key=loadOrCreateDeliveryKey();
  const {manifest,source}=parseDeliverableHtml(html,key);
  assert.equal(source,undefined);
  assert.equal(manifest.version,2);
  assert.equal(manifest.sourceHash,sourceHash);
  const {deliveryId,sessionId,tree,widgets}=manifest;
  const [first,other]=nestedWidgets(tree,widgets,true);
  assert.deepEqual([messageSource.presentationVersion,messageSource.deliveryId,messageSource.sessionId],[2,deliveryId,sessionId]);
  function initial(raw,patch={}){
    const {attachmentId:id,name,bytes}=attachmentRef;
    const params=new URLSearchParams({id,name,bytes,deliveryId,sessionId,...patch});
    return presentationRoute(key,attachmentRef,raw)('/api/dari/presentation?'+params);
  }
  assert.deepEqual(await (await initial(html)).json(),{version:2,deliveryId,sessionId,tree,widgets});
  for(const patch of [{deliveryId:'other'},{sessionId:'other'}])assert.equal((await initial(html,patch)).status,403);
  const client=delivery(html);
  assert.deepEqual(client.tree,tree);
  assert.deepEqual([...client.widgets.values()],widgets);
  // 只改签名清单的字段，保留静态正文，以免错误命中正文中的同名文本。
  const marker=html.indexOf('data-dari-delivery');
  assert.ok(marker>0);
  for(const text of ['嵌套交付',first.caption,first.instanceId,JSON.stringify(['甲','7']),'/api/file?']){
    const altered=html.slice(0,marker)+html.slice(marker).replace(text,t=>t.replace(/[a-zA-Z0-9一-龥]/,c=>c==='甲'?'丙':c.charCodeAt(0)>127?'甲':c==='x'?'y':'x'));
    assert.notEqual(altered,html);
    assert.equal(Buffer.byteLength(altered),attachmentRef.bytes);
    assert.equal((await initial(altered)).status,403);
    assert.throws(()=>parseDeliverableHtml(altered,key),/signature verification failed/);
  }
  const handler=createViewportHandler({secretKey:key,attachments:()=>({
    async *readFileStream(ref){yield Buffer.from(files.get(ref.name));},
  })});
  let seq=0;
  async function update(widget,offset,patch={}){
    const req={type:'viewport.update',reqId:++seq,deliveryId,sessionId,attachmentRef,
      instanceId:widget.instanceId,revision:1,offset,windowSize:3,...patch};
    let response;
    await handler.onMessage(JSON.stringify(req),{closed:false,sendJson:r=>{response=r;}});
    assert.equal(response.reqId,req.reqId);
    return response;
  }
  try{
    for(const patch of [{sessionId:'other'},{deliveryId:'other'},{instanceId:'unknown'},{widgetId:first.widgetId}]){
      assert.equal((await update(first,0,patch)).type,'viewport.error');
    }
    for(const [widget,offset] of [[first,3],[other,0]]){
      const page=await update(widget,offset);
      assert.equal(page.type,'viewport.result',page.error);
      assert.deepEqual([page.deliveryId,page.instanceId,page.widgetId,page.revision,page.offset,page.windowSize,page.total],
        [deliveryId,widget.instanceId,widget.widgetId,1,offset,3,widget.total]);
      validatePayload(page,widget);
      checkTable(page.tablePayload,3);
      assert.deepEqual(page.tablePayload,{columns:widget.tablePayload.columns,rows:widget.tablePayload.rows.slice(offset,offset+3)});
      for(const field of ['tableHtml','tree','answerTree','widgets','sql','executable'])assert.ok(!(field in page));
      assert.match((await update(widget,offset)).error,/Stale viewport revision/);
    }
    assert.equal(files.get(attachmentRef.name),html);
  }finally{handler.dispose();}
}
