import assert from 'node:assert/strict';
import {installWebHydration} from '../vendors/dari/packages/dari-model/src/web-hydration.ts';

// 仅替代附件存储与网络。路径、鉴权要求和资源处理器均来自真实插件注册。
export function presentationRoute(secretKey,attachmentRef,html){
  let route;
  const {attachmentId:id,name,bytes}=attachmentRef;
  const ctx={
    effect(){},
    webServer:{registerUpgrade(){return ()=>{};},register(r){if(r.path==='/api/dari/presentation')route=r;}},
    attachments:{async *readFileStream(ref){assert.deepEqual(ref,attachmentRef);yield Buffer.from(html);}},
  };
  const handle=installWebHydration({ctx,secretKey});
  assert.equal(route.auth,'required');
  return async(url,options)=>{
    try{
      const request=new Request(new URL(url,'https://fixture.invalid'),options);
      const target=new URL(request.url);
      assert.equal(request.method,'GET');
      assert.equal(target.origin,'https://fixture.invalid');
      assert.equal(target.pathname,route.path);
      assert.equal(target.searchParams.size,5);
      for(const [k,v] of Object.entries({id,name,bytes}))assert.equal(target.searchParams.get(k),String(v));
      return await route.resource(request);
    }finally{handle.dispose();}
  };
}
