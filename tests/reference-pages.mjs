// 对照同源、同库、同一时间的两份 test-frontend-sql 全卷输出。
// 一次 executor 调用对应一页及紧邻的可选计数。无法配对的变化必须人工核对。
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';

const [before,after]=process.argv.slice(2);
const files=dir=>readdirSync(dir).filter(f=>/^D[1-6]-\d{3}\.json$/.test(f)).sort();
const ids=files(before);
assert.equal(ids.length,237);
assert.deepEqual(ids,files(after));
function groups({queries,results},label){
  let i=0;
  const pairs=results.map(result=>{
    const page=queries[i++];
    assert.ok(page && !page.total,label);
    const count=queries[i]?.total ? queries[i++] : undefined;
    return {page,count,result};
  });
  assert.equal(i,queries.length,label);
  return pairs;
}
// 仅普通分页可共享。比较完整模板、列、业务参数、偏移、计数请求和结果，
// 只允许末尾的 limit 变化。相同起点的短页必须逐行等于长页前缀。
const limit=g=>g.page.bindings.at(-2);
function sameRange(a,b){
  if(!a.count || !equal(a.count,b.count))return false;
  for(const g of [a,b]){
    const {total,rows,...extra}=g.result;
    if(Object.keys(extra).length || !Number.isSafeInteger(total) || total<0 ||
       !Number.isSafeInteger(limit(g)) || limit(g)<1 || g.page.bindings.at(-1)!==0 ||
       rows.length!==Math.min(total,limit(g)))return false;
  }
  const bindings=a.page.bindings.with(-2,limit(b));
  if(!equal({...a.page,bindings},b.page) || a.result.total!==b.result.total)return false;
  const n=Math.min(a.result.rows.length,b.result.rows.length);
  return equal(a.result.rows.slice(0,n),b.result.rows.slice(0,n));
}
// 末页不能仅凭前缀相同判等。旧请求恰好取完全部剩余行，新窗口更大，
// 两页均到达 total，且从同一偏移开始，每行、每列和计数结果均相同。
function sameTail(old,page){
  return limit(old)===old.result.total && limit(page)>limit(old) &&
    sameRange(old,page) && equal(old.result,page.result);
}
for(const dialect of ['sqlite','uql']){
  let oldCount=0,newCount=0,shared=0,widened=0,reduced=0,tails=0;
  for(const file of ids){
    const label=`${dialect} ${file}`;
    const [old,now]=[before,after].map(dir=>JSON.parse(readFileSync(join(dir,file),'utf8')));
    assert.deepEqual(old.context,now.context,label);
    const a=old[dialect],b=now[dialect];
    for(const k of ['html','text','document','warnings']){
      assert.ok(Object.hasOwn(a,k) && equal(a[k],b[k]),`${label} ${k}`);
    }
    assert.ok(!a.error && !b.error,label);
    oldCount+=a.queries.length;
    newCount+=b.queries.length;
    if(equal(a,b))continue;
    const pending=groups(a,label),current=groups(b,label),added=[];
    // 一对一抵销，保留重复度。只允许整个请求组调序，组内行序不变。
    for(const group of current){
      const index=pending.findIndex(x=>equal(x,group));
      if(index<0)added.push(group);
      else pending.splice(index,1);
    }
    let saved=0;
    for(const group of added){
      const index=pending.findIndex(x=>limit(x)===20 && sameRange(x,group));
      assert.ok(index>=0 && group.result.total>20,`${label} 新增或变更请求`);
      pending.splice(index,1);
      const tail=pending.findIndex(x=>sameTail(x,group));
      if(tail>=0){
        pending.splice(tail,1);
        tails++;
        saved++;
        console.log(label,'复用末页',group.page.bindings.slice(-2),group.result.total);
      }else{
        assert.ok(current.some(other=>other!==group && sameTail(other,group)),`${label} 无等价末页`);
        widened++;
        console.warn(label,'预取扩大，重复读取实际页',group.page.bindings.slice(-2),group.result.rows.length);
      }
    }
    for(const group of pending){
      assert.ok(limit(group)===20 && current.some(x=>limit(x)<20 && sameRange(group,x)),`${label} 丢失请求`);
      saved++;
    }
    if(saved)reduced++;
    shared+=saved;
    assert.equal(a.queries.length-b.queries.length,2*saved,label);
    console.log(label,a.queries.length,'->',b.queries.length,'共享页',saved);
  }
  console.log(dialect,{questions:ids.length,oldCount,newCount,reduced,shared,tails,widened});
}
