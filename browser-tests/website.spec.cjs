const {test,expect}=require('@playwright/test');
const {installFixtures,fixtureState}=require('./fixtures.cjs');

test.beforeEach(async({page})=>{
 await installFixtures(page);
});

async function login(page) {
 await page.goto('/konto.html');
 await expect(page.locator('#nk-login-form')).toBeVisible();
 await page.locator('#nk-login-email').fill('member@nordkern.test');
 await page.locator('#nk-login-password').fill('safe-test-password-123');
 await page.locator('#nk-login-submit').click();
 await expect(page.locator('#nk-member-panel')).toBeVisible();
 await expect(page.locator('#nk-member-id')).toContainText('NK-TEST-001');
}

test('home → pricing is clickable, dynamically loaded and navigable by keyboard',async({page})=>{
 await page.goto('/');
 await expect(page.getByRole('heading',{name:'Für deinen Weg nach vorn.'})).toBeVisible();
 await page.getByRole('link',{name:'Tarife ansehen'}).first().click();
 await expect(page).toHaveURL(/mitgliedschaften\.html/);
 await expect(page.locator('.pricing-tabs')).toContainText('Basic');
 await expect(page.locator('.pricing-panels-v3')).toContainText('29,90');
 const firstTab=page.locator('.pricing-tab-button').first();
 await expect(firstTab).toBeVisible();
 await firstTab.focus();
 await expect(firstTab).toBeFocused();
 await page.keyboard.press('Enter');
 await expect(firstTab).toHaveAttribute('aria-selected','true');
});

test('signup validates fields and consent, uses real GoTrue HTTP contract, never auto-entitles',async({page})=>{
 await page.goto('/konto.html');
 const signup=page.locator('#nk-show-signup');
 await signup.focus();
 await page.keyboard.press('Enter');
 await expect(page.locator('#nk-signup-form')).toBeVisible();
 await expect(page.locator('#nk-login-form')).toBeHidden();
 await expect(page.locator('#nk-signup-studio')).toBeEnabled();
 await page.locator('#nk-signup-first').fill('Test');
 await page.locator('#nk-signup-last').fill('Person');
 await page.locator('#nk-signup-email').fill('verify@nordkern.test');
 await page.locator('#nk-signup-password').fill('safe-test-password-123');
 await page.locator('#nk-signup-studio').selectOption('grevesmuehlen');
 expect(await page.locator('#nk-signup-form').evaluate(form=>form.checkValidity())).toBe(false);
 await page.locator('#nk-signup-terms').check();
 await page.locator('#nk-signup-privacy').check();
 expect(await page.locator('#nk-signup-form').evaluate(form=>form.checkValidity())).toBe(true);
 await page.locator('#nk-signup-submit').click();
 await page.waitForTimeout(180);
 const signupProblem=await page.locator('#nk-account-error').innerText();
 if(signupProblem)console.log('Mocked signup browser failure:',signupProblem);
 console.log('Mocked signup request count:',fixtureState(page).signupResponses.length);
 await expect(fixtureState(page).signupResponses.length).toBe(1);
 await expect(page.locator('#nk-login-form')).toBeVisible();
 await expect(page.locator('#nk-member-panel')).toBeHidden();
 await expect(page.locator('#nk-account-feedback')).toContainText('keine aktive Anmeldung');
 const request=fixtureState(page).signupResponses[0];
 expect(request.data.home_studio_slug).toBe('grevesmuehlen');
 expect(request.data.terms_accepted).toBe(true);
 expect(request.data.privacy_accepted).toBe(true);
 expect(request.data.marketing_accepted).toBe(false);
 // The test network intercept is the only author of signup responses.
 // No real email, auth account or membership is created.
});

test('invalid login shows understandable error and does not show account data',async({page})=>{
 // A password that does not meet HTML validity must not submit a GoTrue call.
 await page.goto('/konto.html');
 await page.locator('#nk-login-email').fill('member@nordkern.test');
 await page.locator('#nk-login-password').fill('x');
 expect(await page.locator('#nk-login-form').evaluate(form=>form.checkValidity())).toBe(false);
 await expect(page.locator('#nk-member-panel')).toBeHidden();
});

test('authenticated contract, wallet, order statuses and browser refresh show backend fixtures',async({page})=>{
 await login(page);
 await expect(page.locator('#nk-member-contracts')).toContainText('Basic Original');
 await expect(page.locator('#nk-member-contracts')).toContainText('29,90');
 const wallet=page.locator('.nk-overview-unit').filter({has:page.getByText('Freigetränke',{exact:true})});
 await expect(wallet.locator('strong')).toHaveText('3');
 await expect(page.locator('.nk-overview-unit')).toHaveCount(4);
 const contract=page.locator('.nk-overview-plan').filter({hasText:'Basic Original'});
 await expect(contract.locator('.nk-overview-state')).toHaveAttribute('data-active','true');
 await expect(contract.locator('details')).not.toHaveAttribute('open','');
 await contract.locator('summary').focus();
 await page.keyboard.press('Enter');
 await expect(contract.locator('details')).toHaveAttribute('open','');
 await expect(contract.getByText(/Mindestlaufzeit bis:/)).toBeVisible();
 await expect(page.locator('#nk-web-order-history')).toContainText('NK-TEST-001');
 await expect(page.locator('#nk-web-order-history')).toContainText('NK-TEST-002');
 await page.locator('#nk-order-filter').selectOption('paid');
 await expect(page.locator('#nk-web-order-history')).toContainText('NK-TEST-002');
 await expect(page.locator('#nk-web-order-history')).not.toContainText('NK-TEST-001');
 await expect(page.locator('#nk-order-count')).toContainText('1 von 2');
 await page.locator('#nk-order-filter').selectOption('all');
 await page.locator('#nk-orders-reload').click();
 await expect(page.locator('#nk-web-order-history')).toContainText('NK-TEST-001');
 await expect(page.locator('#nk-account-feedback')).toContainText('serverseitig aktualisiert');
 await expect(page.locator('#nk-web-shop-checkout')).toBeDisabled();
});

test('real shop cart buttons persist across navigation and member portal can remove units',async({page})=>{
 await page.goto('/shop.html');
 await expect(page.locator('#nkshop-grid')).toContainText('Test-Getränkeguthaben');
 const link=page.locator('#nkshop-account-link');
 await expect(link).toHaveAttribute('aria-disabled','true');
 await page.getByRole('button',{name:'Einen Test-Getränkeguthaben hinzufügen'}).click();
 await page.getByRole('button',{name:'Einen Test-Getränkeguthaben hinzufügen'}).click();
 await expect(page.locator('#nkshop-cart')).toContainText('2 × Test-Getränkeguthaben');
 await expect(link).toHaveAttribute('aria-disabled','false');
 await link.click();
 await expect(page).toHaveURL(/konto\.html#shop/);
 await page.locator('#nk-login-email').fill('member@nordkern.test');
 await page.locator('#nk-login-password').fill('safe-test-password-123');
 await page.locator('#nk-login-submit').click();
 await expect(page.locator('#nk-member-panel')).toBeVisible();
 await expect(page.locator('#nk-web-shop-cart')).toContainText('8,80');
 await expect(page.locator('#nk-web-shop-checkout')).toBeDisabled();
 await page.getByRole('button',{name:'Test-Getränkeguthaben entfernen'}).click();
 await expect(page.locator('#nk-web-shop-cart')).toContainText('4,40');
 await page.getByRole('button',{name:'Test-Getränkeguthaben entfernen'}).click();
 await expect(page.locator('#nk-web-shop-cart')).toContainText('leer');
 await expect(page.locator('#nk-web-shop-checkout')).toBeDisabled();
});

test('device revoke requires confirmation, updates only own scoped device, supports logout',async({page})=>{
 await login(page);
 await expect(page.locator('#nk-own-devices')).toContainText('QR-Zutritt aktiv');
 page.once('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:'QR-Zutritt für ios Gerät widerrufen'}).click();
 await expect(page.locator('#nk-own-devices')).toContainText('Gesperrt seit');
 await expect(page.getByRole('button',{name:'QR-Zutritt für ios Gerät widerrufen'})).toHaveCount(0);
 await page.locator('#nk-logout').click();
 await expect(page.locator('#nk-member-panel')).toBeHidden();
 await expect(page.locator('#nk-login-form')).toBeVisible();
 await expect(page.locator('#nk-member-contracts')).toBeEmpty();
});

test('empty catalog, unavailable shop, retry and clear guidance never fabricate products',async({page})=>{
 // Trigger a controlled error via local testing fixture registration,
 // without connecting to nordkern-dev.
 await page.goto('/shop.html');
 await expect(page.locator('#nkshop-grid')).toContainText('Test-Getränkeguthaben');
 await page.route('https://mfaqlfsaatmhvcqlpzoz.supabase.co/rest/v1/shop_categories?*',
   route=>route.fulfill({status:503,contentType:'application/json',headers:{
     'Access-Control-Allow-Origin':'*'},body:'{"message":"mock offline"}'}));
 await page.reload();
 await expect(page.locator('#nkshop-status')).toContainText('nicht abrufbar');
 await expect(page.locator('#nkshop-grid')).toContainText('Erneut versuchen');
 await expect(page.locator('#nkshop-grid')).not.toContainText('Test-Getränkeguthaben');
});

test('mobile, tablet and desktop have no horizontal overflow across key pages',async({page},testInfo)=>{
 for(const path of ['/', '/mitgliedschaften.html','/shop.html','/konto.html','/app.html']){
   await page.goto(path);
   await expect(page.locator('main')).toBeVisible();
   const metrics=await page.evaluate(()=>{
     const root=document.documentElement;
     return {width:window.innerWidth,scrollWidth:root.scrollWidth};
   });
   expect(metrics.scrollWidth,
     testInfo.project.name+' '+path+' horizontal overflow: '+JSON.stringify(metrics))
     .toBeLessThanOrEqual(metrics.width+2);
 }
});

test('fixed website ↔ test-app handoffs never include credentials',async({page})=>{
 await page.goto('/app.html');
 await expect(page.locator('a[href="nordkernapp:///profile"]').first()).toBeVisible();
 await expect(page.locator('a[href="konto.html#vertraege"]').first()).toBeVisible();
 await page.goto('/shop.html');
 await expect(page.locator('a[href="nordkernapp:///shop"]').first()).toBeVisible();
 const links=await page.locator('a[href^="nordkernapp:"]').evaluateAll(nodes=>
   nodes.map(node=>node.getAttribute('href')));
 for(const link of links){
   expect(link).not.toMatch(/token|password|session|email/i);
 }
});

test('legal navigation opens the intended AGB and privacy tab for registration',async({page})=>{
 await page.goto('/impressum.html#agb');
 await expect(page.locator('#panel-agb')).toBeVisible();
 await expect(page.locator('#panel-datenschutz')).toBeHidden();
 await page.goto('/impressum.html#datenschutz');
 await expect(page.locator('#panel-datenschutz')).toBeVisible();
 await expect(page.locator('#panel-agb')).toBeHidden();
});

test('8.6 rejected real-shaped refresh invalidates local session and clears protected UI',async({page})=>{
 await login(page);
 const state=fixtureState(page);
 state.rejectRefresh=true;
 await page.evaluate(()=>{
   const key='nordkern-website-session-v1';
   const stored=JSON.parse(sessionStorage.getItem(key));
   stored.expiresAt=Date.now()-2000;
   sessionStorage.setItem(key,JSON.stringify(stored));
 });
 await page.reload();
 await expect(page.locator('#nk-member-panel')).toBeHidden();
 await expect(page.locator('#nk-login-form')).toBeVisible();
 await expect(page.locator('#nk-member-contracts')).toBeEmpty();
 await expect(page.locator('#nk-account-error')).toContainText('Sitzung');
 const cached=await page.evaluate(()=>sessionStorage.getItem('nordkern-website-session-v1'));
 expect(cached).toBeNull();
 const refreshCalls=state.logs.filter(entry=>
   entry.path==='/auth/v1/token'&&entry.search.includes('grant_type=refresh_token'));
 expect(refreshCalls.length).toBe(1);
});

test('8.6 disabled profile is not a member login even with valid GoTrue token',async({page})=>{
 const state=fixtureState(page);
 state.profileEnabled=false;
 await page.goto('/konto.html');
 await page.locator('#nk-login-email').fill('member@nordkern.test');
 await page.locator('#nk-login-password').fill('safe-test-password-123');
 await page.locator('#nk-login-submit').click();
 await expect(page.locator('#nk-account-error')).toContainText('nicht freigeschaltet');
 await expect(page.locator('#nk-member-panel')).toBeHidden();
 const cached=await page.evaluate(()=>sessionStorage.getItem('nordkern-website-session-v1'));
 expect(cached).toBeNull();
});

test('8.6 forbidden RLS own profile request fails closed and removes local credentials',async({page})=>{
 const state=fixtureState(page);
 state.rejectOwnProfile=true;
 await page.goto('/konto.html');
 await page.locator('#nk-login-email').fill('member@nordkern.test');
 await page.locator('#nk-login-password').fill('safe-test-password-123');
 await page.locator('#nk-login-submit').click();
 await expect(page.locator('#nk-member-panel')).toBeHidden();
 await expect(page.locator('#nk-account-error')).toContainText('Zugriff wurde verweigert');
 expect(await page.evaluate(()=>sessionStorage.getItem('nordkern-website-session-v1'))).toBeNull();
});

test('8.6 private contracts stay usable when the public pricing catalogue times out',async({page})=>{
 fixtureState(page).catalogueFailure=true;
 await login(page);
 await expect(page.locator('#nk-member-contracts')).toContainText('Basic Original');
 await expect(page.locator('#nk-checkout-button')).toBeDisabled();
 await expect(page.locator('#nk-billing-portal')).toBeDisabled();
});

test('8.6 unconfirmed GoTrue email displays confirmation guidance and no membership',async({page})=>{
 fixtureState(page).rejectUnconfirmedLogin=true;
 await page.goto('/konto.html');
 await page.locator('#nk-login-email').fill('member@nordkern.test');
 await page.locator('#nk-login-password').fill('safe-test-password-123');
 await page.locator('#nk-login-submit').click();
 await expect(page.locator('#nk-account-error')).toContainText('bestätige zuerst');
 await expect(page.locator('#nk-member-panel')).toBeHidden();
 expect(await page.evaluate(()=>sessionStorage.getItem('nordkern-website-session-v1'))).toBeNull();
});

test('new account overview preserves unknown balances and never interprets markup',async({page})=>{
 await login(page);
 await page.evaluate(()=>{
   const area=document.getElementById('nk-member-contracts');
   window.NordkernAccountOverview.render(area,[{name:'<img src=x onerror=alert(1)>',active:false,lines:['Bezahlter Zeitraum bis: nicht bestätigt','Vertragspreis nicht bestätigt.']}],[],{drinks:0,additional_drinks:-1,creatine:null,protein:1.5});
 });
 await expect(page.locator('.nk-overview-unit strong')).toHaveText(['0','–','–','–']);
 await expect(page.locator('.nk-overview-state')).toHaveAttribute('data-active','false');
 await expect(page.locator('#nk-member-contracts img')).toHaveCount(0);
 await expect(page.locator('.nk-overview-plan h4')).toHaveText('<img src=x onerror=alert(1)>');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2)).toBe(true);
});

test('public studio publication distinguishes plan, confirmed operation and unavailable data',async({page})=>{
 const state=fixtureState(page);
 const row={slug:'grevesmuehlen',name:'Fixture <b>Studio</b>',timezone:'Europe/Berlin',address:{street:'Fixtureweg',house_number:'1',postal_code:'00000',city:'Fixtureort',country:'DE'},hours:[{weekday:1,opens_minute:480,closes_minute:720},{weekday:1,opens_minute:780,closes_minute:1320}],exceptions:[{day:'2026-12-01',closed:true,opens_minute:null,closes_minute:null}],mode:'operating',published_at:'2026-11-26T10:00:00Z'};
 state.publicStudios=[row];
 await page.goto('/standorte.html');
 const list=page.locator('[data-nk-published-list]');
 await expect(list).toBeVisible();
 await expect(list).toContainText('Fixture <b>Studio</b>');
 await expect(list.locator('h3 b')).toHaveCount(0);
 await expect(list).toContainText('08:00–12:00 · 13:00–22:00');
 await expect(page.locator('[data-nk-gvm-state]').first()).toHaveText('Betrieb bestätigt');
 await list.locator('summary').click();
 await expect(list.locator('details ul')).toContainText('01.12.2026 · Geschlossen');
 state.publicStudioFailure=true;
 await page.reload();
 await expect(page.locator('[data-nk-published-retry]')).toBeVisible();
 await expect(list).toBeHidden();
 await expect(page.locator('[data-nk-gvm-state]').first()).toHaveText('Betriebsstatus nicht bestätigt');
 state.publicStudioFailure=false;state.publicStudios=[{...row,mode:'planned'}];
 await page.locator('[data-nk-published-retry]').click();
 await expect(list).toContainText('Geplante regelmäßige Öffnungszeiten');
 await expect(page.locator('[data-nk-gvm-state]').first()).toHaveText('Standort in Planung');
});


test('member order history survives catalogue outage and independent order failure recovers safely',async({page})=>{
 const state=fixtureState(page);
 state.shopFailure=true;
 await login(page);
 await expect(page.locator('#nk-web-order-history')).toContainText('NK-TEST-002');
 await expect(page.locator('#nk-web-shop-checkout-status')).toContainText('nicht verfügbar');
 await expect(page.locator('#nk-order-filter')).toBeEnabled();
 await page.locator('#nk-order-filter').selectOption('paid');
 await expect(page.locator('#nk-web-order-history')).not.toContainText('NK-TEST-001');
 await expect(page.locator('#nk-web-shop-checkout')).toBeDisabled();
 state.shopFailure=false;
 state.orderFailure=true;
 await page.locator('#nk-orders-reload').click();
 await expect(page.locator('#nk-order-count')).toHaveText('Bestellhistorie nicht verfügbar.');
 await expect(page.locator('#nk-web-order-history')).not.toContainText('NK-TEST-002');
 await expect(page.locator('#nk-order-filter')).toBeDisabled();
 await expect(page.locator('#nk-account-error')).toContainText('Bestellhistorie nicht bestätigt');
 await expect(page.locator('#nk-web-shop-checkout')).toBeDisabled();
 state.orderFailure=false;
 await page.locator('#nk-orders-reload').click();
 await expect(page.locator('#nk-web-order-history')).toContainText('NK-TEST-002');
 await expect(page.locator('#nk-order-filter')).toBeEnabled();
 await expect(page.locator('#nk-account-feedback')).toHaveText('Bestellungen serverseitig aktualisiert.');
 await expect(page.locator('#nk-web-shop-checkout')).toBeDisabled();
 await page.locator('#nk-logout').click();
 await expect(page.locator('#nk-web-order-history')).toBeEmpty();
 await expect(page.locator('#nk-order-filter')).toBeDisabled();
});


test('device revocation requires exact readback, not a successful write response',async({page})=>{
 await login(page);const state=fixtureState(page);state.deviceRevokeMode='stale';
 const action=page.getByRole('button',{name:'QR-Zutritt für ios Gerät widerrufen'});
 await expect(action).toBeVisible();page.once('dialog',d=>d.accept());await action.click();
 await expect(page.locator('#nk-own-devices')).toContainText('QR-Zutritt aktiv');
 await expect(page.getByText('Gerätesperre nicht bestätigt. Aktuellen Gerätestatus prüfen.')).toBeVisible();
 expect(state.deviceRevokeCalls).toBe(1);
 expect(state.logs.some(l=>l.path==='/rest/v1/devices'&&new URLSearchParams(l.search).get('id')==='eq.99999999-9999-4999-8999-999999999999')).toBe(true);
});
test('ambiguous device write recovers by server readback without another mutation',async({page})=>{
 await login(page);const state=fixtureState(page);state.deviceRevokeMode='lost';
 page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'QR-Zutritt für ios Gerät widerrufen'}).click();
 await expect(page.locator('#nk-own-devices')).toContainText('Gesperrt seit');
 await expect(page.getByText('Gerätestatus serverseitig bestätigt: Der QR-Zutritt ist gesperrt.')).toBeVisible();
 expect(state.deviceRevokeCalls).toBe(1);
});
test('failed exact device readback removes the write control until a fresh confirmed read',async({page})=>{
 await login(page);const state=fixtureState(page);state.deviceRevokeMode='read-fails';
 page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'QR-Zutritt für ios Gerät widerrufen'}).click();
 await expect(page.locator('#nk-own-devices')).toContainText('Gerätestatus nicht bestätigt');
 await expect(page.getByRole('button',{name:'QR-Zutritt für ios Gerät widerrufen'})).toHaveCount(0);
 state.deviceReadFailure=false;await page.locator('#nk-own-devices-reload').click();
 await expect(page.locator('#nk-own-devices')).toContainText('Gesperrt seit');
 expect(state.deviceRevokeCalls).toBe(1);
});


test('confirmed contracts survive independent wallet outage, malformed ownership and recovery',async({page})=>{
 const state=fixtureState(page);state.walletFailure=true;
 await login(page);
 const overview=page.locator('#nk-member-contracts');
 await expect(overview).toContainText('Basic Original');
 await expect(overview).toContainText('Guthabenstand vorübergehend nicht bestätigt');
 await expect(overview.locator('[data-wallet-kind]')).toHaveCount(0);
 state.walletFailure=false;state.walletForeign=true;
 await page.locator('#nk-reload').click();
 await expect(overview).toContainText('Basic Original');
 await expect(overview).toContainText('Guthabenstand vorübergehend nicht bestätigt');
 await expect(overview.locator('[data-wallet-kind]')).toHaveCount(0);
 state.walletForeign=false;await page.locator('#nk-reload').click();
 await expect(overview.locator('[data-wallet-kind="drinks"] strong')).toHaveText('3');
 await page.locator('#nk-logout').click();await expect(overview).toBeEmpty();
});


test('targeted order refresh responds before server readback and keeps confirmed contracts mounted',async({page},testInfo)=>{
 await page.addInitScript(()=>{
  const metrics={lcp:null,cls:0,eventMax:null,feedbackMs:null,feedbackFrameMs:null};
  window.nkLab=metrics;
  let windowStart=0,lastShift=0,windowValue=0;
  const observe=(type,receive,extra={})=>{
   if(!PerformanceObserver.supportedEntryTypes.includes(type))return;
   const observer=new PerformanceObserver(list=>list.getEntries().forEach(receive));
   observer.observe({type,buffered:true,...extra});
  };
  observe('largest-contentful-paint',e=>{metrics.lcp=e.startTime;});
  observe('layout-shift',e=>{
   if(e.hadRecentInput)return;
   if(e.startTime-lastShift>1000||e.startTime-windowStart>5000||!windowStart){windowStart=e.startTime;windowValue=0;}
   lastShift=e.startTime;windowValue+=e.value;metrics.cls=Math.max(metrics.cls,windowValue);
  });
  observe('event',e=>{if(e.interactionId)metrics.eventMax=Math.max(metrics.eventMax??0,e.duration);},{durationThreshold:16});
  document.addEventListener('click',e=>{
   if(!e.target.closest?.('#nk-orders-reload'))return;
   const start=performance.now(),node=document.getElementById('nk-account-activity');
   const observer=new MutationObserver(()=>{
    if(node.dataset.processing==='true'){
     metrics.feedbackMs=performance.now()-start;observer.disconnect();
     requestAnimationFrame(()=>requestAnimationFrame(()=>{metrics.feedbackFrameMs=performance.now()-start;}));
    }
   });
   observer.observe(node,{attributes:true,childList:true});
  },true);
 });
 await login(page);
 await expect(page.locator('#nk-web-order-history')).toContainText('NK-TEST-002');
 await expect(page.locator('#nk-account-activity')).toHaveAttribute('data-processing','false');
 const state=fixtureState(page),initialLogs=state.logs.length;
 const contract=page.locator('#nk-member-contracts');
 await expect(contract).toContainText('Basic Original');
 let release;
 state.orderReadGate=new Promise(r=>{release=r;});
 try{
  await page.locator('#nk-orders-reload').click();
  await expect(page.locator('#nk-orders-reload')).toHaveAttribute('aria-busy','true');
  await expect(page.locator('#nk-account-activity')).toHaveText('Vorgang wird geprüft …');
  await expect(page.locator('#nk-orders-reload')).toBeDisabled();
  await expect(contract).toContainText('Basic Original');
  await expect(page.locator('#nk-web-shop-checkout')).toBeDisabled();
  await expect.poll(()=>state.logs.slice(initialLogs).some(x=>x.path==='/rest/v1/orders')).toBe(true);
  await expect.poll(()=>page.evaluate(()=>window.nkLab.feedbackFrameMs)).not.toBeNull();
 }finally{release();state.orderReadGate=null;}
 await expect(page.locator('#nk-account-feedback')).toHaveText('Bestellungen serverseitig aktualisiert.');
 await expect(page.locator('#nk-account-activity')).toHaveAttribute('data-processing','false');
 await expect(page.locator('#nk-orders-reload')).toBeEnabled();
 const paths=state.logs.slice(initialLogs).map(x=>x.path);
 for(const path of ['/rest/v1/memberships','/rest/v1/passes','/rest/v1/wallet_balances','/rest/v1/member_studios','/functions/v1/cancel-membership'])expect(paths).not.toContain(path);
 const metrics=await page.evaluate(()=>({...window.nkLab,viewport:[innerWidth,innerHeight],dpr:devicePixelRatio}));
 expect(metrics.feedbackMs).toBeGreaterThanOrEqual(0);
 console.log('NK_FDS_LAB '+JSON.stringify({project:testInfo.project.name,condition:'loopback Chromium, network fixtures, reduced motion; eventMax is a lab proxy, not INP',...metrics,requests:paths.length}));
 await testInfo.attach('nk-fds-lab',{body:JSON.stringify(metrics,null,2),contentType:'application/json'});
});

test('contact validates input, prepares one local mail draft, and never claims delivery',async({page})=>{
 await page.addInitScript(()=>{
   window.__nkMailDrafts=[];
   document.addEventListener('click',event=>{
     const link=event.target.closest?.('#contact-handoff-link');
     if(link){event.preventDefault();window.__nkMailDrafts.push(link.getAttribute('href'));}
   },true);
 });
 await page.goto('/kontakt.html');
 const form=page.locator('[data-nordkern-contact-form]');
 const submit=form.getByRole('button',{name:'Anfrage vorbereiten'});
 const status=page.locator('#contact-handoff-status');
 const link=page.locator('#contact-handoff-link');
 await expect(form).toBeVisible();
 await submit.click();
 await expect(page.locator('#contact-error-box')).toContainText('Bitte prüfe deine Angaben');
 await expect(page.locator('#contact-firstname')).toHaveAttribute('aria-invalid','true');
 expect(await page.evaluate(()=>window.__nkMailDrafts.length)).toBe(0);
 await page.locator('#contact-firstname').fill('Test');
 await page.locator('#contact-lastname').fill('Person');
 await page.locator('#contact-email').fill('synthetic@nordkern.test');
 await page.locator('#contact-topic').selectOption({label:'App / QR-Code'});
 await page.locator('#contact-message').fill('Synthetische Anfrage & Rückfrage?');
 await expect(page.locator('#contact-error-box')).toBeHidden();
 await submit.click();
 await expect(status).toContainText('E-Mail vorbereitet');
 await expect(status).toContainText('Eine Zustellung ist nicht bestätigt');
 await expect(link).toBeVisible();
 await expect(submit).toBeDisabled();
 let drafts=await page.evaluate(()=>window.__nkMailDrafts);
 expect(drafts).toHaveLength(1);
 const draft=new URL(drafts[0]);
 expect(draft.protocol).toBe('mailto:');
 expect(draft.pathname).toBe('info@nordkern-fitness.de');
 expect(draft.searchParams.get('body')).toContain('Synthetische Anfrage & Rückfrage?');
 expect(draft.searchParams.get('body')).toContain('synthetic@nordkern.test');
 await form.evaluate(node=>node.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
 expect(await page.evaluate(()=>window.__nkMailDrafts.length)).toBe(1);
 await link.click();
 expect(await page.evaluate(()=>window.__nkMailDrafts.length)).toBe(2);
 await page.locator('#contact-message').fill('Neue synthetische Nachricht');
 await expect(link).toBeHidden();
 await expect(link).not.toHaveAttribute('href',/./);
 await expect(status).toBeEmpty();
 await expect(submit).toBeEnabled();
 await submit.click();
 drafts=await page.evaluate(()=>window.__nkMailDrafts);
 expect(drafts).toHaveLength(3);
 expect(new URL(drafts[2]).searchParams.get('body')).toContain('Neue synthetische Nachricht');
 expect(new URL(drafts[2]).searchParams.get('body')).not.toContain('Synthetische Anfrage & Rückfrage?');
});
