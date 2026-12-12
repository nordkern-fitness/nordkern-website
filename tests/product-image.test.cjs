const {test}=require('node:test');
const assert=require('node:assert/strict');
const {keyFor,endpoint,createImage}=require('../js/product-image.js');
const id='11111111-1111-4111-8111-111111111111',asset='22222222-2222-4222-8222-222222222222',base='https://fixture.supabase.co',key=id+'/'+asset+'.png';
const product={id,image_key:key};
test('current managed key maps to product endpoint, not storage path',()=>{assert.equal(keyFor(key,id),true);assert.equal(endpoint(base,product),base+'/functions/v1/product-image?product='+id);});
test('foreign key, path traversal, arbitrary image URLs and missing image rejected',()=>{for(const image_key of [null,undefined,asset+'/'+asset+'.png',id+'/../x.png','https://evil.invalid/x.png',id+'/'+asset+'.svg',key+'?token=x'])assert.equal(endpoint(base,{id,image_key}),null);});
test('untrusted config cannot send a browser request',()=>{for(const origin of ['http://fixture.supabase.co','https://fixture.supabase.co.evil.invalid','https://user@fixture.supabase.co','https://fixture.supabase.co/','https://fixture.supabase.co:444'])assert.equal(endpoint(origin,product),null);});
test('decorative image has reserved dimensions and lazy loading, failure hides it',()=>{const events={};const img={addEventListener:(name,fn)=>{events[name]=fn;}};assert.equal(createImage({createElement:tag=>{assert.equal(tag,'img');return img;}},base,product),img);assert.equal(img.alt,'');assert.equal(img.loading,'lazy');assert.equal(img.referrerPolicy,'no-referrer');assert.equal(img.width,480);events.error();assert.equal(img.hidden,true);});
test('invalid product never creates an image element',()=>{assert.equal(createImage({createElement:()=>assert.fail()},base,{id,image_key:null}),null);});

test('only the existing verified loopback catalogue configuration enables local image E2E',()=>{
 const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
 const catalogue=fs.readFileSync(path.join(__dirname,'../js/catalog.js'),'utf8');
 const images=fs.readFileSync(path.join(__dirname,'../js/product-image.js'),'utf8');
 const local='http://127.0.0.1:54321',fixture={url:local,publishableKey:'eyJ'+'A'.repeat(70)+'.synthetic'};
 for(const [origin,config,allowed] of [['http://127.0.0.1:8765',fixture,true],['https://nordkern-fitness.de',fixture,false],['http://127.0.0.1:8766',fixture,false],['http://127.0.0.1:8765',{...fixture,publishableKey:'sb_secret_invalid'},false]]){
  const window={location:{origin},NordkernIsolatedE2EConfig:config},context={window,document:{},URL,AbortController,setTimeout,clearTimeout};
  vm.runInNewContext(catalogue,context);vm.runInNewContext(images,context);
  assert.equal(window.NordkernProductImage.endpoint(local,product),allowed?local+'/functions/v1/product-image?product='+id:null);
  assert.equal(window.NordkernProductImage.endpoint('http://127.0.0.1:54322',product),null);
 }
});
