// 输入由 test-frontend-sql 生成。用实际签发和解码接口核对双端全部首屏。
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {globSync,readFileSync} from 'node:fs';
import {basename,join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {buildDeliverableHtml,parseDeliverableHtml} from '../vendors/dari/packages/dari-model/src/delivery-html.ts';
import {presentationRoute} from './presentation-route.mjs';
import {delivery,decodePresentation} from '../vendors/dari/packages/dsh/dsh-plugin-dari-client/src/presentation.ts';
import {checkPresentation} from './presentation.mjs';

const [dir,bundle]=process.argv.slice(2);
const files=globSync('exam/questions/D[1-6]/D?-???.dari').sort();
assert.equal(files.length,237);
const secretKey=randomBytes(32);
const digest=s=>createHash('sha256').update(s).digest('hex');
// 执行客户端构建产物和组件函数，模拟 React 首次取值，不计网络、DOM、布局或图表绘制。
let plugin,view,states,index,effects,request;
const React={
  useState(v){
    const i=index++;
    if(!(i in states))states[i]=typeof v==='function'?v():v;
    return [states[i],value=>{states[i]=value;}];
  },
  useRef:current=>({current}),useEffect(fn){effects.push(fn);},
  createElement:(type,props,...children)=>typeof type==='function'?type({...props,children}):{type,props,children},
};
const win={AbortController,fetch:(...args)=>request(...args),location:new URL('https://fixture.invalid/chat'),navigator:{userAgent:'node-test'},URL,Intl,
  __ModuleLoader__:{load({factory}){plugin=factory(name=>name==='react'?React:{MarkdownText:'markdown'});}}};
runInNewContext(readFileSync(bundle,'utf8'),{...win,window:win,self:win,globalThis:win});
plugin.apply({uiConversation:{events:{register(){}}},slots:{inject(_,f){f();},register(_,v){view=v;}}});

function publish(result,id){
  const tree=structuredClone(result.answerTree);
  let html=result.html,depth=0,nodes=0;
  function visit(node,level){
    nodes++;depth=Math.max(depth,level);
    if(typeof node==='string')return;
    const report=node.kind==='UseReport';
    if(report || node.kind==='Image' || (node.kind==='Widget' && node.props?.src)){
      const attr=report?'href':'src',name=node.props[attr];
      assert.match(name,report?/^[^/]+\.html$/:/^[^/]+\.svg$/);
      const url=report?'/api/dari/report?'+new URLSearchParams({id,name,bytes:'1'}):
        '/api/file?'+new URLSearchParams({path:`/attachments/${id}/${name}`});
      node.props[attr]=url;
      html=html.replaceAll(`${attr}="${name}"`,`${attr}="${url.replaceAll('&','&amp;')}"`);
    }
    node.children?.forEach(child=>visit(child,level+1));
  }
  tree.forEach(n=>visit(n,1));
  const widgets=result.widgets.map(w=>w.interactive==='viewport'?{...w,revision:0,
    instanceId:digest(JSON.stringify([id,w.viewId,w.instanceKey??null]))}:w);
  let tableCells=0,chartCells=0;
  for(const w of widgets){
    if(w.tablePayload)for(const row of w.tablePayload.rows)tableCells+=row.length;
    else for(const row of w.chartPayload.dataRows)chartCells+=row.length;
  }
  return {tree,widgets,html,depth,nodes,tableCells,chartCells,cells:tableCells+chartCells};
}

async function firstScreen(signed,decoded){
  const {deliveryId,sessionId,tree}=decoded;
  const attachmentRef={attachmentId:digest(signed),name:deliveryId+'-answer.html',bytes:Buffer.byteLength(signed)};
  const source={format:'html',presentationVersion:2,deliveryId,sessionId,attachmentRef,href:'file:///attachments/'+attachmentRef.name};
  let get;
  let count=0,reply;
  request=async(url,options)=>{
    count++;
    assert.equal(options.credentials,'same-origin');
    const response=await get(url,options);
    reply=await response.clone().json();
    return response;
  };
  function render(data){
    index=0;effects=[];
    return view({node:{data}}).children.at(-1).children.at(-1);
  }
  states=[];
  // 即使内联内容是完整的签名包，也不能用它挂载组件。
  assert.notEqual(render({source:{...source,href:undefined},text:signed}).props.className,'dari-html-answer');
  async function load(data){
    states=[];count=0;reply=undefined;
    get=presentationRoute(secretKey,attachmentRef,signed);
    assert.equal(render(data).props.className,'dari-table-notice');
    const cleanup=effects.map(fn=>fn());
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(count,1);
    return ()=>cleanup.forEach(dispose=>dispose?.());
  }
  // 会话不匹配导致验签端拒绝时，不得回退到内联的完整交付。
  const denied={source:{...source,sessionId:'wrong'},text:signed};
  const close=await load(denied);
  assert.ok(reply?.error);
  assert.equal(render(denied).props['data-error'],'true');
  close();
  const data={source,text:signed};
  const cleanup=await load(data);
  assert.deepEqual(reply,{version:2,deliveryId,sessionId,tree,widgets:[...decoded.widgets.values()]});
  assert.deepEqual(decodePresentation(reply,source),decoded);
  const start=performance.now();
  const body=render(data);
  const ms=performance.now()-start;
  cleanup();
  assert.equal(body.props.className,'dari-html-answer');
  assert.equal(body.children.length,tree.length);
  return ms;
}
const maxima={},times=[],failures=[];
for(const file of files){
  const id=basename(file,'.dari');
  const snapshot=JSON.parse(readFileSync(join(dir,id+'.json'),'utf8'));
  const sourceDigest=digest(readFileSync(file));
  for(const dialect of ['sqlite','uql']){
    const deliveryId=`${id}-${dialect}`,sessionId='reference';
    try{
      const {tree,widgets,html,...metrics}=publish(snapshot[dialect],deliveryId);
      const context={...snapshot.context,now:new Date(snapshot.context.epochMillis).toISOString()};
      const signed=buildDeliverableHtml({answerHtml:html,tree,widgets,secretKey,sourceDigest,deliveryId,sessionId,
        workspaceRoot:process.cwd(),context,clientTimeZoneStatus:'available',contextContractId:'dari-context/v2'});
      const {manifest,source}=parseDeliverableHtml(signed,secretKey);
      assert.equal(source,undefined);
      assert.equal(manifest.version,2);
      assert.equal(manifest.sourceHash,sourceDigest);
      const decoded=delivery(signed);
      assert.equal(decoded.deliveryId,deliveryId);
      assert.equal(decoded.sessionId,sessionId);
      assert.deepEqual(decoded.tree,tree);
      assert.deepEqual([...decoded.widgets.values()],widgets);
      checkPresentation(decoded.tree,widgets,true);
      const ms=await firstScreen(signed,decoded);
      times.push(ms);
      for(const [key,n] of Object.entries({...metrics,bytes:Buffer.byteLength(signed),ms})){
        if(!maxima[key]||maxima[key].value<n)maxima[key]={value:n,deliveryId};
      }
    }catch(e){failures.push([deliveryId,e.message.slice(0,160)]);}
  }
}
times.sort((a,b)=>a-b);
console.log({passed:times.length,failed:failures.length,maxima,medianMs:times[Math.floor(times.length/2)],p95Ms:times[Math.ceil(times.length*.95)-1]});
assert.deepEqual(failures.slice(0,10),[]);
