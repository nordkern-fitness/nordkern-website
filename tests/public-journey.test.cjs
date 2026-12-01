const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const root=path.join(__dirname,'..'),read=name=>fs.readFileSync(path.join(root,name),'utf8');
test('real public journey sections link only to existing pages and section IDs',()=>{
 for(const page of ['mitgliedschaften.html','standorte.html','app.html','shop.html']){
  const html=read(page),match=html.match(/<section class="nk-journey" aria-labelledby="([^"]+)">([\s\S]*?)<\/section>/);
  assert.ok(match,page);assert.ok(match[2].includes('id="'+match[1]+'"'));
  const links=[...match[2].matchAll(/href="([^"]+)"/g)].map(m=>m[1]);assert.equal(links.length,3);
  for(const link of links){const [file,fragment]=link.split('#');const target=file?read(file):html;if(fragment)assert.ok(target.includes('id="'+fragment+'"'),link);}
 }
});
test('public app explains explicit activation, no fixed holiday duration or first-entry autoactivation',()=>{const html=read('app.html');assert.match(html,/vor dem ersten Zutritt ausdrücklich aktivieren/);assert.doesNotMatch(html,/beim ersten Zutritt aktivieren|Eine Woche Training ohne Vertrag/);assert.match(html,/noch in Entwicklung/);});
test('shared next-step layout supports keyboard focus, small screens and reduced motion',()=>{const css=read('css/nordkern-brand.css');for(const selector of ['.nk-journey-link:focus-visible','@media(max-width:760px)','@media(prefers-reduced-motion:reduce)'])assert.ok(css.includes(selector));});
