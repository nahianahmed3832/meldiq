import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deliver} from './worker.mjs';
const env={MEDIA_EDGE_SECRET:'test',S3_ORIGIN:'https://private.example',S3_PREFIX:'orbit/'};
const req=(path,options)=>new Request('https://media.meldiq.app'+path,options);
const path='/attachments/a?ticket=grant';
const location=env.S3_ORIGIN+'/orbit/attachments/a?X-Amz-Signature=test';
test('private ranges stream and edge credentials never reach storage',async()=>{
  const calls=[];
  const response=await deliver(req(path,{headers:{Range:'bytes=0-2',Cookie:'private'}}),env,async(url,options)=>{
    calls.push(url);
    assert.equal(options.cache,'no-store');
    if(calls.length===1) return new Response(null,{status:302,headers:{location}});
    assert.equal(options.headers.get('range'),'bytes=0-2');
    assert.equal(options.headers.get('cookie'),null);
    assert.equal(options.headers.get('x-meldiq-edge-key'),null);
    return new Response('abc',{status:206,headers:{'content-range':'bytes 0-2/9','content-type':'video/mp4'}});
  });
  assert.equal(response.status,206);assert.equal(await response.text(),'abc');assert.equal(response.headers.get('cache-control'),'private, no-store');
});
test('malformed paths and missing tickets never contact an origin',async()=>{
  for (const url of ['/attachments/a','/attachments/a/b?ticket=ok','/attachments/%2F?ticket=ok']){
    assert.equal((await deliver(req(url),env,()=>assert.fail())).status,404);
  }
});
test('revocation and substituted origins fail closed',async()=>{
  for (const [upstream,expected] of [[new Response(null,{status:404}),404],[new Response(null,{status:302,headers:{location:'https://other.example'}}),502]]){
    assert.equal((await deliver(req(path),env,async()=>upstream)).status,expected);
  }
});
test('HEAD is signed as HEAD and returns no body',async()=>{
  const r=await deliver(req(path,{method:'HEAD'}),env,async(url,options)=>{
    if(url===location){assert.equal(options.method,'HEAD');return new Response(null,{headers:{'content-length':'100'}});}
    assert.equal(options.headers['x-meldiq-media-method'],'HEAD');
    return new Response(null,{status:302,headers:{location}});
  });
  assert.equal(r.headers.get('content-length'),'100');assert.equal(await r.text(),'');
});
test('CloudFront preserves the entire signed path/query and range without caching',async()=>{
  const signed=env.S3_ORIGIN+'/orbit/attachments/a?X-Amz-Signature=abc&X-Amz-Credential=a%2Fb&X-Amz-Expires=60';
  let count=0;
  const r=await deliver(req(path,{headers:{Range:'bytes=0-2'}}),{...env,MEDIA_CDN_ORIGIN:'https://d2ktfll6t86wcm.cloudfront.net'},async(url,o)=>{
    if(++count===1)return new Response(null,{status:302,headers:{location:signed}});
    assert.equal(url,signed.replace(env.S3_ORIGIN,'https://d2ktfll6t86wcm.cloudfront.net'));
    assert.equal(o.headers.get('range'),'bytes=0-2');assert.equal(o.cache,'no-store');assert.equal(o.redirect,'manual');
    assert.equal(o.headers.get('authorization'),null);assert.equal(o.headers.get('x-meldiq-edge-key'),null);
    return new Response('abc',{status:206});
  });
  assert.equal(r.status,206);assert.equal(r.headers.get('cache-control'),'private, no-store');assert.equal(await r.text(),'abc');
});
test('CDN reads still require current API authorization on every request',async()=>{
  let calls=0;
  const r=await deliver(req(path),{...env,MEDIA_CDN_ORIGIN:'https://d2ktfll6t86wcm.cloudfront.net'},async()=>{calls++;return new Response(null,{status:404});});
  assert.equal(r.status,404);assert.equal(calls,1);
});
test('invalid CDN configuration cannot receive a private signed URL',async()=>{
  for(const origin of ['http://d2ktfll6t86wcm.cloudfront.net','https://other.example','https://user@d2ktfll6t86wcm.cloudfront.net','https://d2ktfll6t86wcm.cloudfront.net/path','https://d2ktfll6t86wcm.cloudfront.net?x=1','https://d2ktfll6t86wcm.cloudfront.net:8443']){
    let calls=0;
    const r=await deliver(req(path),{...env,MEDIA_CDN_ORIGIN:origin},async()=>{assert.equal(++calls,1);return new Response(null,{status:302,headers:{location}});});
    assert.equal(r.status,502);assert.equal(calls,1);
  }
});
test('CDN does not bypass the original signed S3 bucket and object check',async()=>{
  for(const signed of ['https://other.example/orbit/attachments/a?X-Amz-Signature=x',env.S3_ORIGIN+'/orbit/attachments/b?X-Amz-Signature=x']){
    let calls=0;const r=await deliver(req(path),{...env,MEDIA_CDN_ORIGIN:'https://d2ktfll6t86wcm.cloudfront.net'},async()=>{assert.equal(++calls,1);return new Response(null,{status:302,headers:{location:signed}});});assert.equal(r.status,502);
  }
});
test('expired or tampered S3 signatures fail closed through CDN',async()=>{
  let calls=0;const r=await deliver(req(path),{...env,MEDIA_CDN_ORIGIN:'https://d2ktfll6t86wcm.cloudfront.net'},async()=>++calls===1?new Response(null,{status:302,headers:{location}}):new Response('AccessDenied',{status:403}));
  assert.equal(r.status,502);assert.equal(await r.text(),'');
});
test('CDN HEAD keeps the authorized HTTP method',async()=>{
  let calls=0;const r=await deliver(req(path,{method:'HEAD'}),{...env,MEDIA_CDN_ORIGIN:'https://d2ktfll6t86wcm.cloudfront.net'},async(url,o)=>{
    if(++calls===1){assert.equal(o.headers['x-meldiq-media-method'],'HEAD');return new Response(null,{status:302,headers:{location}});}
    assert.equal(o.method,'HEAD');return new Response(null,{headers:{'content-length':'100'}});
  });assert.equal(r.status,200);assert.equal(r.headers.get('content-length'),'100');assert.equal(await r.text(),'');
});
test('production health fixture exercises CloudFront with a short-lived signed read',async()=>{
  const {readFixture,FIXTURE}=await import('./fixture.mjs');
  await readFixture({...env,PROBE_KEY_ID:'test-key',PROBE_KEY_SECRET:'test-secret',MEDIA_CDN_ORIGIN:'https://d2ktfll6t86wcm.cloudfront.net'},async(request,options)=>{
    const u=new URL(request.url);assert.equal(u.hostname,'d2ktfll6t86wcm.cloudfront.net');assert.equal(u.pathname,'/orbit/__status-monitoring/frankfurt-origin-v1.txt');assert.equal(u.searchParams.get('X-Amz-Expires'),'60');assert.ok(u.searchParams.has('X-Amz-Signature'));assert.equal(request.headers.get('authorization'),null);assert.equal(options.cache,'no-store');
    return new Response(FIXTURE,{status:206,headers:{'content-range':`bytes 0-${FIXTURE.length-1}/${FIXTURE.length}`}});
  });
});
