/* Nordkern Fitness – existing-member portal, always backed by Supabase Auth and RLS.
   Public publishable key only; all privileged actions remain server-side. */
(() => {
  'use strict';
  const configuration = window.NordkernCatalog?.publicConfig;
  const KEY = 'nordkern-website-session-v1';
  const TEST_ONLY = true; // This branch is development-only; server independently requires sk_test_.
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let session = null;
  let activeUser = null;
  let studioChoice = null;
  let studios = [];
  let catalogue = [];
  let busy = false;
  let pendingCheckout = null;
  let pendingShopCheckout = null;
  let webCheckoutEnabled = false;
  let shopCheckoutReady = false;
  let shopCart = [];
  let orderSnapshot = null;
  let signupStudios = [];
  let pendingRefresh = null;
  let deviceReadGeneration = 0;
  const uncertainDevices = new Set();
  const sessionScope = createSessionScope();

  function createSessionScope() {
    let generation = 0;
    const isCurrent = expected => expected === generation;
    return Object.freeze({
      capture: () => generation,
      advance: () => { generation += 1; return generation; },
      isCurrent,
      assertCurrent(expected) {
        if (!isCurrent(expected)) throw new Error('Die Sitzung wurde während der Anfrage geändert.');
      }
    });
  }

  function validSession(value) {
    return !!value && typeof value === 'object' &&
      typeof value.accessToken === 'string' && value.accessToken.length > 10 &&
      typeof value.refreshToken === 'string' && value.refreshToken.length > 10 &&
      Number.isFinite(value.expiresAt) && value.expiresAt > 0 &&
      typeof value.userId === 'string' && UUID.test(value.userId);
  }
  function safeCheckoutUrl(value) {
    if (typeof value !== 'string' || value.length > 4096) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'checkout.stripe.com' &&
        !url.username && !url.password;
    } catch { return false; }
  }
  function safeBillingPortalUrl(value) {
    if (typeof value !== 'string' || value.length > 4096) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'billing.stripe.com' &&
        !url.username && !url.password && !url.hash;
    } catch { return false; }
  }
  /** A purchased membership retains its original price and features snapshot.
   * Never display current catalogue prices as an existing member's contract. */
  function contractStatusLabel(m, now) {
    const details = [
      paidMembership(m,now) ? 'Bezahlte Mitgliedschaft' : 'Nicht als bezahlt freigegeben',
      'Status: ' + String(m?.status ?? 'unbekannt'),
      'Bezahlt bis: ' + date(m?.current_period_end)
    ];
    const name = m?.pricing_snapshot?.plan_name;
    if (typeof name === 'string' && name.trim().length > 0 && name.length <= 160) {
      details.push('Tarif: ' + name.trim());
    }
    const amount = m?.contract_price_cents;
    if (Number.isSafeInteger(amount) && amount > 0 && m?.currency === 'eur') {
      const formatted = new Intl.NumberFormat('de-DE',{style:'currency',currency:'EUR'})
        .format(amount/100);
      details.push('Vertragspreis: ' + formatted +
        (m?.pricing_snapshot?.billing_interval === 'month' ? ' monatlich' : ''));
    }
    const minimumEnd = m?.minimum_term_ends_at;
    if (typeof minimumEnd === 'string' && Number.isFinite(Date.parse(minimumEnd))) {
      details.push('Mindestlaufzeit bis: ' + date(minimumEnd));
    }
    const cancellation = m?.cancellation_effective_at;
    if (typeof cancellation === 'string' && Number.isFinite(Date.parse(cancellation))) {
      details.push('Kündigung vorgemerkt zum: ' + date(cancellation));
    }
    return details.join(' · ');
  }
  function paidMembership(m, now) {
    const end = Date.parse(m?.current_period_end ?? '');
    const start = Date.parse(m?.starts_at ?? '');
    const cancel = m?.cancellation_effective_at ? Date.parse(m.cancellation_effective_at) : Infinity;
    return m?.status === 'active' && Number.isFinite(end) && Number.isFinite(start) &&
      start <= now && end > now && cancel > now;
  }
  function base() {
    const supportedByCatalogue =
      window.NordkernCatalog?.isSupportedConfig?.(configuration) === true;
    const standardHosted = configuration &&
      /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(configuration.url) &&
      typeof configuration.publishableKey === 'string' &&
      configuration.publishableKey.startsWith('sb_publishable_');
    if (!supportedByCatalogue && !standardHosted) {
      throw new Error('Nordkern ist nicht korrekt konfiguriert.');
    }
    return configuration;
  }
  function byId(id) { return document.getElementById(id); }
  function feedback(message, error = false) {
    const node = byId(error ? 'nk-account-error' : 'nk-account-feedback');
    const other = byId(error ? 'nk-account-feedback' : 'nk-account-error');
    if (other) { other.textContent = ''; other.hidden = true; }
    if (node) { node.textContent = message; node.hidden = !message; }
  }
  function store() {
    try {
      if (session) sessionStorage.setItem(KEY, JSON.stringify(session));
      else sessionStorage.removeItem(KEY);
    } catch { /* Store in memory when sessionStorage is disabled. */ }
  }
  function checkoutErrorMessage(code) {
    const messages = {
      checkout_in_progress: 'Eine Buchung läuft bereits. Verwende den ursprünglichen Checkout und starte keine weitere Zahlung.',
      checkout_payment_review_required: 'Eine Zahlung wird geprüft. Bitte starte keine weitere Zahlung und kontaktiere Nordkern.',
      checkout_expired_retry: 'Die unbezahlte Buchung ist abgelaufen. Du kannst jetzt einen neuen Checkout starten.',
      checkout_state_conflict: 'Der Buchungsstatus hat sich geändert. Aktualisiere deine Vertragsdaten, bevor du erneut buchst.',
      checkout_reservation_pending: 'Der Zahlungsstatus ist noch nicht bestätigt. Bitte starte keine weitere Zahlung.',
      active_membership_exists: 'Für dein Konto besteht bereits ein laufender oder vorgemerkter Vertrag.',
    };
    return typeof code==='string' && Object.hasOwn(messages,code) ? messages[code] : null;
  }
  async function request(path, { method = 'GET', body, token, headers = {}, scope = sessionScope.capture() } = {}) {
    const { url, publishableKey } = base();
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Ungültiger Dienstpfad.');
    const ctl = new AbortController();
    const timer = window.setTimeout(() => ctl.abort(), 15000);
    try {
      const response = await fetch(url + path, {
        method, signal: ctl.signal, cache: 'no-store',
        headers: {
          apikey: publishableKey, 'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      if (!response.ok) {
        if (response.status === 400 && path.startsWith('/auth/v1/token?grant_type=password')) {
          const errorBody = await response.clone().json().catch(() => null);
          if (errorBody?.error_code === 'email_not_confirmed' ||
              errorBody?.code === 'email_not_confirmed') {
            throw new Error('Bitte bestätige zuerst deine E-Mail-Adresse. Über „Erneut anfordern“ kannst du eine neue Nachricht anfordern.');
          }
          throw new Error('Anmeldung nicht bestätigt. Bitte E-Mail-Adresse und Passwort prüfen.');
        }
        if (response.status === 429) throw new Error('Zu viele Versuche. Bitte warte, bevor du es erneut probierst.');
        if (response.status === 401 || response.status === 403) {
          if (token && sessionScope.isCurrent(scope) && session?.accessToken === token) invalidateSession();
          throw new Error('Deine Sitzung ist nicht mehr gültig oder der Zugriff wurde verweigert. Bitte erneut anmelden.');
        }
        if (response.status === 400) throw new Error('Der Anmeldedienst hat die Anfrage abgelehnt. Bitte die Angaben prüfen.');
        if (path === '/functions/v1/create-offer-checkout' && [409,503].includes(response.status)) {
          const errorBody = await response.json().catch(() => null);
          const message = checkoutErrorMessage(errorBody?.error);
          if (message) throw new Error(message);
        }
        if (response.status === 409) throw new Error('Studio- oder Vertragsänderung ist momentan gesperrt.');
        if (response.status === 503) throw new Error('Nordkern-Dienst derzeit nicht verfügbar. Vorgang nicht bestätigt.');
        throw new Error('Nordkern-Dienst momentan nicht erreichbar (' + response.status + ').');
      }
      return response.status === 204 ? null : await response.json();
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('Zeitüberschreitung. Vorgang nicht bestätigt.');
      if (error instanceof TypeError) throw new Error('Verbindungsfehler. Vorgang nicht bestätigt.');
      throw error;
    } finally { window.clearTimeout(timer); }
  }
  function acceptAuthResponse(result, previousUserId = null) {
    const next = {
      accessToken: result?.access_token,
      refreshToken: result?.refresh_token,
      expiresAt: Date.now() + Number(result?.expires_in ?? 0) * 1000,
      userId: result?.user?.id,
    };
    if (!validSession(next) || (previousUserId && next.userId !== previousUserId)) {
      throw new Error('Die Antwort des Anmeldedienstes ist unvollständig.');
    }
    if (!previousUserId) { sessionScope.advance(); pendingRefresh = null; }
    session = next;
    store();
  }
  function invalidateSession() {
    sessionScope.advance();
    deviceReadGeneration++;
    uncertainDevices.clear();
    pendingRefresh = null;
    if (session) {
      try { window.NordkernShopCart?.writeCart([]); } catch { /* storage unavailable */ }
    }
    shopCart = [];
    session = null;
    activeUser = null;
    studioChoice = null;
    studios = [];
    catalogue = [];
    orderSnapshot = null;
    if (byId('nk-order-filter')) byId('nk-order-filter').disabled = true;
    shopCheckoutReady = false;
    webCheckoutEnabled = false;
    pendingCheckout = null;
    pendingShopCheckout = null;
    store();
    for (const id of ['nk-member-contracts','nk-pass-actions','nk-cancellation-actions','nk-billing-records','nk-web-order-history','nk-web-shop-cart',
      'nk-order-count','nk-member-id','nk-member-name','nk-own-devices',
      'nk-studio-status','nk-studio-select','nk-offer-select']) {
      const node = byId(id);
      if (node) node.replaceChildren();
    }
    for (const id of ['nk-checkout-button','nk-billing-portal','nk-web-shop-checkout',
      'nk-studio-save']) {
      const button = byId(id);
      if (button) button.disabled = true;
    }
    if (byId('nk-member-panel')) showAccount(false);
  }
  async function refreshSession() {
    if (!validSession(session)) throw new Error('Bitte erneut anmelden.');
    if (session.expiresAt > Date.now() + 45000) return session.accessToken;
    if (!pendingRefresh) {
      const expected = session;
      const scope = sessionScope.capture();
      const inFlight = (async () => {
        const result = await request('/auth/v1/token?grant_type=refresh_token', {
          method: 'POST', body: { refresh_token: expected.refreshToken }, scope
        });
        sessionScope.assertCurrent(scope);
        if (session !== expected) throw new Error('Sitzung wurde zwischenzeitlich geändert.');
        acceptAuthResponse(result, expected.userId);
        return session.accessToken;
      })();
      pendingRefresh = inFlight.finally(() => {
        if (pendingRefresh === waiting) pendingRefresh = null;
      });
      const waiting = pendingRefresh;
    }
    return pendingRefresh;
  }
  async function token(scope = sessionScope.capture()) {
    sessionScope.assertCurrent(scope);
    const expected = session;
    try {
      const credential = await refreshSession();
      sessionScope.assertCurrent(scope);
      return credential;
    } catch (error) {
      if (sessionScope.isCurrent(scope) && session === expected) invalidateSession();
      throw error;
    }
  }
  async function authorized(path, options = {}, scope = sessionScope.capture()) {
    const credential = await token(scope);
    sessionScope.assertCurrent(scope);
    const result = await request(path, { ...options, token: credential, scope });
    sessionScope.assertCurrent(scope);
    return result;
  }
  function list(node, rows) {
    node.replaceChildren();
    const ul = document.createElement('ul');
    ul.className = 'nk-account-list';
    if (!rows.length) rows = ['Noch keine Einträge vorhanden.'];
    for (const item of rows) {
      const li = document.createElement('li');
      li.textContent = String(item);
      ul.appendChild(li);
    }
    node.appendChild(ul);
  }
  function date(value) {
    const ts = Date.parse(value ?? '');
    return Number.isFinite(ts) ? new Date(ts).toLocaleDateString('de-DE') : 'nicht bestätigt';
  }
  function renderOptions(select, options, selectedValue) {
    select.replaceChildren();
    for (const row of options) {
      const option = document.createElement('option');
      option.value = row.id;
      option.textContent = row.name;
      option.selected = row.id === selectedValue;
      select.appendChild(option);
    }
  }
  function showAccount(visible) {
    byId('nk-member-panel').hidden = !visible;
    byId('nk-login-panel').hidden = visible;
  }
  function detailsForContract(m, now) {
    const snapshot = m?.pricing_snapshot;
    const safeName = typeof snapshot?.plan_name === 'string' &&
      snapshot.plan_name.trim().length > 0 && snapshot.plan_name.length <= 160
      ? snapshot.plan_name.trim() : 'Mitgliedschaft';
    const active = paidMembership(m, now);
    const lines = [
      'Status: ' + String(m?.status ?? 'unbekannt'),
      'Vertragsbeginn: ' + date(m?.starts_at),
      'Bezahlter Zeitraum bis: ' + date(m?.current_period_end),
    ];
    if (Number.isSafeInteger(m?.contract_price_cents) &&
        m.contract_price_cents >= 0 && m?.currency === 'eur') {
      lines.push('Bestätigter Vertragspreis: ' +
        euro(m.contract_price_cents) +
        (snapshot?.billing_interval === 'month' ? ' monatlich' : ''));
    } else lines.push('Vertragspreis nicht bestätigt.');
    if (m?.minimum_term_ends_at) {
      lines.push('Mindestlaufzeit bis: ' + date(m.minimum_term_ends_at));
    }
    if (m?.cancellation_effective_at) {
      lines.push('Kündigung vorgemerkt zum: ' + date(m.cancellation_effective_at));
    }
    const included=snapshot?.monthly_credits;
    if(included&&typeof included==='object'&&!Array.isArray(included)){
      for(const [key,label] of Object.entries({drinks:'Freigetränke',creatine:'Kreatin',protein:'Protein'})){
        const value=included[key];
        if(Number.isSafeInteger(value)&&value>=0)lines.push('Vertragliches Monatskontingent '+label+': '+value);
      }
    }
    return { name:safeName, active, lines };
  }
  function renderContractOverview(memberships, passes, wallet, now, walletUnavailable=false) {
    const area = byId('nk-member-contracts');
    if (window.NordkernAccountOverview?.render) {
      window.NordkernAccountOverview.render(area, memberships.map(m=>detailsForContract(m,now)),
        passes.map(pass=>({
          title:typeof pass?.title==='string'&&pass.title.length<=180?pass.title:'Pass',
          lines:['Status: '+String(pass?.status??'unbekannt'),'Gültig ab: '+date(pass?.starts_at),'Gültig bis: '+date(pass?.expires_at)]
        })),wallet,walletUnavailable);
      return;
    }
    area.replaceChildren();
    if (!memberships.length && !passes.length) {
      area.appendChild(element('p','Noch keine bestätigten Verträge oder Pässe vorhanden.'));
    }
    for (const membership of memberships) {
      const info = detailsForContract(membership, now);
      const card = element('section');
      card.className = 'nk-account-contract';
      card.appendChild(element('h3',info.name));
      const badge = element('span',info.active ? 'Bezahlter Zutrittszeitraum' : 'Kein bestätigter aktiver Zutrittszeitraum');
      badge.className = 'nk-account-status';
      badge.dataset.active = String(info.active);
      card.appendChild(badge);
      for (const line of info.lines) card.appendChild(element('p',line));
      area.appendChild(card);
    }
    for (const pass of passes) {
      const card = element('section');
      card.className = 'nk-account-contract';
      const title = typeof pass?.title === 'string' && pass.title.length <= 180
        ? pass.title : 'Pass';
      card.appendChild(element('h3',title));
      card.appendChild(element('p','Status: '+String(pass?.status ?? 'unbekannt')));
      card.appendChild(element('p','Gültig ab: '+date(pass?.starts_at)));
      card.appendChild(element('p','Gültig bis: '+date(pass?.expires_at)));
      area.appendChild(card);
    }
    const walletCard = element('section');
    walletCard.className = 'nk-account-contract';
    walletCard.appendChild(element('h3','Dein Guthaben'));
    const entries = [['drinks','Freigetränke'],['additional_drinks','Zusätzliche Getränke'],
      ['creatine','Kreatin'],['protein','Protein']];
    if (!wallet) {
      walletCard.appendChild(element('p',walletUnavailable?'Guthabenstand vorübergehend nicht bestätigt. Bitte Daten aktualisieren.':'Für dieses Konto ist kein Guthabenstand bestätigt.'));
    } else {
      for (const [key,name] of entries) {
        const value = wallet[key];
        walletCard.appendChild(element('p',name+': '+
          (Number.isSafeInteger(value)&&value>=0 ? String(value) : 'nicht bestätigt')));
      }
    }
    area.appendChild(walletCard);
  }
  const walletKinds = Object.freeze({drinks:'Freigetränke',additional_drinks:'Zusätzliche Getränke',creatine:'Kreatin',protein:'Protein'});
  const ledgerTimestamp = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
  function validLedgerTimestamp(v) {
    return typeof v==='string' && ledgerTimestamp.test(v) && Number.isFinite(Date.parse(v));
  }
  function validLedgerEntry(row,userId) {
    return row && typeof row==='object' && !Array.isArray(row) &&
      typeof row.id==='string' && UUID.test(row.id) && row.user_id===userId &&
      typeof row.kind==='string' && Object.prototype.hasOwnProperty.call(walletKinds,row.kind) &&
      Number.isSafeInteger(row.amount) && row.amount!==0 &&
      typeof row.reason==='string' && row.reason.length<=1000 && validLedgerTimestamp(row.created_at);
  }
  function walletLedgerPath(userId,cursor=null) {
    if (!UUID.test(userId) || (cursor && (!UUID.test(cursor.id) || !validLedgerTimestamp(cursor.created_at))))
      throw new Error('Ungültiger Buchungsverlauf.');
    const path='/rest/v1/wallet_ledger?select=id,user_id,kind,amount,reason,created_at&user_id=eq.'+
      userId+'&order=created_at.desc,id.desc&limit=31';
    return cursor?path+'&or='+encodeURIComponent('(created_at.lt.'+cursor.created_at+
      ',and(created_at.eq.'+cursor.created_at+',id.lt.'+cursor.id+'))'):path;
  }
  function walletLedgerPage(rows,userId,cursor=null) {
    if(!Array.isArray(rows)||rows.length>31||!rows.every(row=>validLedgerEntry(row,userId))||
      new Set(rows.map(row=>row.id)).size!==rows.length||(cursor&&rows.some(row=>row.id===cursor.id)))
      throw new Error('Guthabenbuchungen konnten nicht sicher bestätigt werden.');
    const entries=rows.slice(0,30),last=entries.at(-1);
    return {entries,next:rows.length>30&&last?{id:last.id,created_at:last.created_at}:null};
  }
  function mountWalletLedger(userId,scope) {
    const area=byId('nk-member-contracts');
    const card=element('section');card.className='nk-account-contract';
    card.appendChild(element('h3','Guthabenverlauf'));
    card.appendChild(element('p','Bestätigte Buchungen in Einheiten, keine Geldbeträge.'));
    const rows=element('div'),status=element('p','Buchungen werden geladen …');
    status.setAttribute('role','status');
    const more=element('button','Weitere Buchungen laden');more.type='button';
    more.className='nk-account-subtle';more.hidden=true;
    const refresh=element('button','Buchungen aktualisieren');refresh.type='button';
    refresh.className='nk-account-subtle';
    card.appendChild(rows);card.appendChild(status);card.appendChild(more);card.appendChild(refresh);
    area.appendChild(card);
    let cursor=null,pending=false;const known=new Set();
    const current=()=>sessionScope.isCurrent(scope)&&session?.userId===userId&&activeUser===userId&&card.isConnected;
    const load=async(reset)=>{
      if(pending||!current()||(!reset&&!cursor))return;
      pending=true;more.disabled=true;refresh.disabled=true;
      if(reset){cursor=null;known.clear();rows.replaceChildren();}
      status.textContent='Buchungen werden geladen …';
      try{
        const data=await authorized(walletLedgerPath(userId,cursor),{},scope);
        if(!current())return;
        const page=walletLedgerPage(data,userId,cursor);
        for(const row of page.entries){
          if(known.has(row.id))continue;
          known.add(row.id);
          const line=element('p');
          line.appendChild(element('strong',(row.amount>0?'+':'')+row.amount+' · '+walletKinds[row.kind]));
          line.appendChild(element('span',' · '+(row.reason||'Buchung')+' · '+
            new Date(row.created_at).toLocaleString('de-DE')));
          rows.appendChild(line);
        }
        cursor=page.next;more.hidden=!cursor;
        status.textContent=known.size?known.size+' Buchungen geladen.':'Noch keine bestätigten Buchungen.';
      }catch{
        if(!current())return;
        status.textContent='Guthabenverlauf derzeit nicht verfügbar. Bitte erneut versuchen.';
        more.hidden=!cursor;
      }finally{
        pending=false;
        if(current()){more.disabled=false;refresh.disabled=false;}
      }
    };
    more.addEventListener('click',()=>{void load(false);});
    refresh.addEventListener('click',()=>{void load(true);});
    void load(true);
  }
  function billingRecord(row,userId) {
    const money=v=>Number.isSafeInteger(v)&&v>=0&&v<=2147483647;
    if(!row||typeof row!=='object'||!UUID.test(row.id)||row.user_id!==userId||row.currency!=='eur'||
       !validLedgerTimestamp(row.issued_at)||!validLedgerTimestamp(row.observed_at)||
       typeof row.document_available!=='boolean')return false;
    const links=[row.membership_id,row.order_id,row.pass_id];
    if(!links.every(x=>x===null||(typeof x==='string'&&UUID.test(x)))||links.filter(x=>x!==null).length!==1||
       ![row.total_cents,row.provider_paid_cents,row.remaining_cents,row.pre_credit_cents,row.post_credit_cents].every(money)||
       !(row.received_cents===null||money(row.received_cents))||!(row.refunded_cents===null||money(row.refunded_cents)))return false;
    if(row.refunded_cents!==null&&(row.received_cents===null||row.refunded_cents>row.received_cents))return false;
    if(row.number!==null&&(typeof row.number!=='string'||!row.number.length||row.number.length>180))return false;
    if(row.source_kind==='invoice')return row.parent_id===null&&typeof row.number==='string'&&['open','paid','void','uncollectible'].includes(row.provider_status);
    if(row.source_kind==='credit_note')return typeof row.parent_id==='string'&&UUID.test(row.parent_id)&&typeof row.number==='string'&&['issued','void'].includes(row.provider_status)&&row.received_cents===null&&row.provider_paid_cents===0;
    return row.source_kind==='receipt'&&row.parent_id===null&&row.membership_id===null&&row.provider_status==='succeeded'&&money(row.received_cents)&&row.received_cents>0&&row.received_cents===row.total_cents;
  }
  function safeBillingDocument(value) {
    if(typeof value!=='string'||value.length>2048||/[\s<>]/.test(value))return false;
    try{
      const u=new URL(value);
      return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&['pay.stripe.com','invoice.stripe.com'].includes(u.hostname)&&
        ['/invoice/','/i/','/receipts/','/credit_notes/'].some(prefix=>u.pathname.startsWith(prefix));
    }catch{return false;}
  }
  function billingLabel(row){
    if(row.source_kind==='credit_note')return row.provider_status==='void'?'Storniert':'Ausgestellt';
    if(row.provider_status==='void')return 'Storniert';
    if(row.provider_status==='uncollectible')return 'Uneinbringlich';
    if(row.received_cents!==null&&row.refunded_cents!==null&&row.refunded_cents>0)return row.refunded_cents===row.received_cents?'Vollständig erstattet':'Teilweise erstattet';
    if(row.provider_status==='open')return 'Offen';
    return row.received_cents===null?'Bei Stripe als bezahlt erfasst; Geldfluss nicht bestätigt':'Zahlung bestätigt';
  }
  function mountBillingRecords(userId,scope){
    const area=byId('nk-billing-records'),card=element('section');
    if(!area)return;
    area.replaceChildren();
    card.className='nk-billing-ledger';
    card.setAttribute('aria-label','Rechnungs- und Zahlungsbelege');
    card.appendChild(element('p','Originalbelege aus Stripe, Testumgebung. Zahlungsbelege sind keine Rechnungen.'));
    const rows=element('div'),status=element('p','Rechnungsquelle wird geprüft …');
    rows.className='nk-billing-grid';status.className='nk-account-hint';
    status.setAttribute('role','status');
    const more=element('button','Weitere Belege laden'),refresh=element('button','Rechnungen aktualisieren');
    more.type=refresh.type='button';more.className=refresh.className='nk-account-subtle';more.hidden=true;
    const controls=element('div');controls.className='nk-billing-controls';controls.appendChild(refresh);controls.appendChild(more);
    card.appendChild(status);card.appendChild(rows);card.appendChild(controls);area.appendChild(card);
    let cursor=null,pending=false;const known=new Set();
    const current=()=>sessionScope.isCurrent(scope)&&session?.userId===userId&&activeUser===userId&&card.isConnected;
    const openDoc=async(row,button)=>{
      if(!current())return;
      button.disabled=true;
      try{
        const url=await authorized('/rest/v1/rpc/get_billing_document',{method:'POST',body:{p_record_id:row.id}},scope);
        if(!current())return;
        if(!safeBillingDocument(url))throw Error('document_unavailable');
        // Same-tab navigation avoids blocked asynchronous popups and opener access.
        window.location.assign(url);
      }catch{if(current())status.textContent='Originaldokument derzeit nicht sicher verfügbar.';}
      finally{if(current())button.disabled=false;}
    };
    const load=async(reset)=>{
      if(pending||!current()||(!reset&&!cursor))return;
      pending=true;refresh.disabled=more.disabled=true;
      if(reset){cursor=null;known.clear();rows.replaceChildren();}
      status.textContent='Belege werden geladen …';
      try{
        const page=await authorized('/rest/v1/rpc/list_billing_records',{method:'POST',
          body:{p_user_id:userId,p_before:cursor?.issued_at??null,p_before_id:cursor?.id??null}},scope);
        if(!current())return;
        const {entries,next}=window.NordkernBillingPage.parsePage(page,userId,cursor,billingRecord,known);
        for(const row of entries){
          known.add(row.id.toLowerCase());
          const entry=element('article');entry.className='nk-billing-record';
          const title=element('h3',(row.source_kind==='invoice'?'Rechnung':row.source_kind==='credit_note'?'Rechnungskorrektur':'Zahlungsbeleg')+(row.number?' '+row.number:''));
          const state=element('p',billingLabel(row));state.className='nk-billing-state';
          const total=element('p',euro(row.total_cents));total.className='nk-billing-total';
          entry.appendChild(title);entry.appendChild(state);entry.appendChild(total);entry.appendChild(element('p',date(row.issued_at)+' · '+(row.source_kind==='credit_note'?'Korrekturbetrag':'Belegbetrag')));
          if(row.source_kind!=='credit_note'){
            entry.appendChild(element('p','Bestätigter Geldfluss: '+(row.received_cents===null?'nicht bestätigt':euro(row.received_cents))));
            entry.appendChild(element('p','Bestätigte Erstattung: '+(row.refunded_cents===null?'nicht bestätigt':euro(row.refunded_cents))));
            if(row.source_kind==='invoice'){
              entry.appendChild(element('p','Offener Betrag laut Stripe: '+euro(row.remaining_cents)));
              entry.appendChild(element('p','Korrekturen vor / nach Zahlung: '+euro(row.pre_credit_cents)+' / '+euro(row.post_credit_cents)));
            }
          }
          entry.appendChild(element('p',(row.membership_id?'Mitgliedschaft':row.order_id?'Bestellung':'Pass')+' · Stand '+new Date(row.observed_at).toLocaleString('de-DE')));
          if(row.document_available){
            const button=element('button','Originaldokument bei Stripe öffnen');button.type='button';button.className='nk-account-subtle';
            button.addEventListener('click',()=>{void openDoc(row,button);});entry.appendChild(button);
          }else entry.appendChild(element('p','Kein Originaldokument verfügbar.'));
          rows.appendChild(entry);
        }
        cursor=next;
        more.hidden=!cursor;status.textContent=known.size?known.size+' Belege geladen. '+(cursor?'Weitere Belege verfügbar.':'Ende der erfassten Liste. Ältere Stripe-Belege können noch fehlen.'):'Keine erfassten Belege. Ältere Stripe-Belege können noch fehlen.';
      }catch{
        if(!current())return;
        cursor=null;known.clear();rows.replaceChildren();more.hidden=true;
        status.textContent='Rechnungsquelle derzeit nicht verfügbar. Bitte erneut versuchen.';
      }finally{pending=false;if(current())refresh.disabled=more.disabled=false;}
    };
    more.addEventListener('click',()=>{void load(false);});refresh.addEventListener('click',()=>{void load(true);});
    void load(true);
  }
  function orderStatusName(status) {
    return {
      pending_payment:'Zahlung ausstehend',paid:'Bezahlt',
      partially_refunded:'Teilweise erstattet · Prüfung offen',
      refunded:'Erstattet',failed:'Zahlung fehlgeschlagen',cancelled:'Abgebrochen'
    }[status] || 'Nicht bestätigt';
  }
  function renderOrders() {
    const node = byId('nk-web-order-history');
    const filter = byId('nk-order-filter').value;
    const summary = byId('nk-order-count');
    node.replaceChildren();
    if (!orderSnapshot) {
      summary.textContent = 'Bestellungen konnten nicht sicher geladen werden.';
      node.appendChild(element('p','Keine verifizierte Bestellhistorie verfügbar.'));
      return;
    }
    const {orders,items} = orderSnapshot;
    const shown = filter === 'all' ? orders : orders.filter(order=>order.status===filter);
    summary.textContent = shown.length+' von '+orders.length+
      ' zuletzt geladenen Bestellungen angezeigt (max. 30).';
    if (!shown.length) {
      node.appendChild(element('p',orders.length
        ? 'Für diesen Status wurden keine Bestellungen gefunden.' :
          'Du hast noch keine Bestellungen.'));
      return;
    }
    for (const order of shown) {
      const card = element('section');
      card.className = 'nk-account-order';
      const label = typeof order.public_number === 'string' &&
        order.public_number.length <= 100 ? order.public_number : 'Bestellung';
      card.appendChild(element('strong',label+' · '+orderStatusName(order.status)+
        ' · '+euro(order.total_cents)));
      card.appendChild(element('p','Bestellt am '+date(order.created_at)));
      if (order.paid_at) card.appendChild(element('p','Zahlung bestätigt am '+date(order.paid_at)));
      if (Number.isSafeInteger(order.refunded_cents)&&order.refunded_cents>0) {
        card.appendChild(element('p','Als erstattet erfasst: '+euro(order.refunded_cents)));
      }
      for (const item of items.filter(entry=>entry.order_id===order.id)) {
        card.appendChild(element('p',item.quantity+' × '+item.title+
          ' · '+euro(item.quantity*item.unit_price_cents)));
      }
      node.appendChild(card);
    }
  }
  function renderPortalCart(products, canCheckout) {
    const scope = sessionScope.capture();
    const cartApi = window.NordkernShopCart;
    const display = byId('nk-web-shop-cart');
    const status = byId('nk-web-shop-checkout-status');
    const original = cartApi.readCart();
    const eligible = cartApi.publishedCart(original,products);
    if (eligible.length !== original.length) {
      // The server catalogue changed; stale selections must not reach checkout.
      cartApi.writeCart(eligible);
    }
    shopCart = eligible;
    display.replaceChildren();
    let total=0;
    for (const line of eligible) {
      const product = products.find(item=>item.id===line.product_id);
      if (!product) continue;
      const row = element('div');
      row.className = 'nk-account-cart-line';
      const description = element('p',product.title+' · '+euro(product.price_cents*line.quantity));
      const controls = element('div');
      controls.className = 'nk-account-cart-actions';
      const quantity = element('span',line.quantity);
      const change = (delta) => {
        if (!sessionScope.isCurrent(scope)) return;
        try {
          cartApi.writeCart(cartApi.updateCart(cartApi.readCart(),product.id,delta));
          pendingShopCheckout=null;
          renderPortalCart(products,canCheckout);
        } catch {
          status.textContent = 'Warenkorb konnte nicht gespeichert werden. Bitte prüfe die Browserfreigaben.';
        }
      };
      const minus = element('button','−');
      minus.type = 'button'; minus.disabled = false;
      minus.className = 'nk-account-subtle';
      minus.setAttribute('aria-label',product.title+' entfernen');
      minus.addEventListener('click',()=>change(-1));
      const plus = element('button','+');
      plus.type = 'button';
      plus.disabled = line.quantity>=10 ||
        eligible.reduce((sum,item)=>sum+item.quantity,0)>=20;
      plus.className = 'nk-account-subtle';
      plus.setAttribute('aria-label',product.title+' hinzufügen');
      plus.addEventListener('click',()=>change(1));
      controls.appendChild(minus);
      controls.appendChild(quantity);
      controls.appendChild(plus);
      row.appendChild(description);
      row.appendChild(controls);
      display.appendChild(row);
      total+=product.price_cents*line.quantity;
    }
    if (!eligible.length) display.appendChild(element('p','Dein digitaler Testwarenkorb ist leer.'));
    else display.appendChild(element('strong','Warenkorbvorschau: '+euro(total)+
      '. Der verbindliche Preis wird beim serverseitigen Checkout überprüft.'));
    shopCheckoutReady = canCheckout && eligible.length>0 && cartApi.validCart(eligible);
    byId('nk-web-shop-checkout').disabled = !shopCheckoutReady;
    status.textContent = eligible.length!==original.length
      ? 'Nicht mehr veröffentlichte Artikel wurden aus dem Warenkorb entfernt. Bitte prüfe die Auswahl.'
      : shopCheckoutReady
        ? 'Testcheckout kann angefragt werden. Der Server prüft jede Position und Berechtigung erneut.'
        : 'Checkout noch nicht freigeschaltet oder Warenkorb leer. Es wird keine Zahlung ausgelöst.';
  }
  function memberSectionFromHash(value) {
    return ['#vertraege','#rechnungen','#shop','#bestellungen','#geraete','#konto-sicherheit']
      .includes(value) ? value.slice(1) : null;
  }
  function focusRequestedMemberSection() {
    const target = memberSectionFromHash(window.location?.hash);
    if (target) {
      const section = byId(target);
      if (section?.scrollIntoView) section.scrollIntoView({behavior:'auto',block:'start'});
    }
  }

  function mountPassActions(passes,user,scope){
    const area=byId('nk-pass-actions'),api=window.NordkernMemberActions;
    if(!area)return;
    area.replaceChildren();
    if(!api){area.appendChild(element('p','Passaktivierung derzeit nicht verfügbar.'));return;}
    const pending=passes.filter(p=>api.eligible(p,user));
    if(!pending.length)return;
    const card=element('section');card.className='nk-pass-actions-card';
    card.appendChild(element('h3','Deine Pässe aktivieren.'));
    card.appendChild(element('p','Aktiviere einen bereitstehenden Pass erst, wenn du seinen Gültigkeitszeitraum beginnen möchtest. Zutritt wird separat geprüft.'));
    const current=()=>{sessionScope.assertCurrent(scope);if(!session||session.userId!==user||activeUser!==user)throw Error('Sitzung geändert.');};
    const choose=pass=>{
      if(busy||!card.isConnected)return;
      try{current();}catch{return;}
      card.replaceChildren(element('h3',pass.title+' jetzt aktivieren?'),element('p','Die Aktivierung startet die Gültigkeit. Sie kann hier nicht rückgängig gemacht werden.'));
      const confirm=element('button','Aktivierung bestätigen'),back=element('button','Abbrechen');
      confirm.type=back.type='button';back.className='nk-account-subtle';
      confirm.addEventListener('click',()=>{if(!card.isConnected||busy)return;void run(async()=>{
        current();
        try{
          const confirmed=await api.activate(pass,user,id=>authorized('/rest/v1/rpc/activate_own_pass',{method:'POST',body:{p_pass_id:id}},scope),loadAccount,current);
          if(!confirmed){const fresh=byId('nk-pass-actions');fresh?.replaceChildren(element('p','Aktivierung nicht eindeutig bestätigt. Bitte erst Daten aktualisieren.'));feedback('Passstatus nicht eindeutig bestätigt.',true);return;}
          feedback('Passaktivierung im Mitgliedskonto bestätigt. Guthaben und Gültigkeit wurden neu geladen.');
        }catch(error){
          if(sessionScope.isCurrent(scope)){byId('nk-pass-actions')?.replaceChildren(element('p','Passstatus nicht bestätigt. Bitte Daten aktualisieren.'));throw error;}
        }
      });});
      back.addEventListener('click',()=>{if(!busy&&card.isConnected)mountPassActions(passes,user,scope);});
      const actions=element('div');actions.className='nk-account-actions';actions.append(confirm,back);card.appendChild(actions);confirm.focus?.();
    };
    for(const pass of pending){const button=element('button',pass.title+' aktivieren');button.type='button';button.className='nk-account-subtle';button.addEventListener('click',()=>choose(pass));card.appendChild(button);}
    area.appendChild(card);
  }
  function mountCancellation(memberships,user,scope,capability){
    const area=byId('nk-cancellation-actions'),api=window.NordkernCancellation;
    if(!area)return;area.replaceChildren();
    if(!memberships.some(m=>m.status==='active'&&!m.cancellation_effective_at))return;
    const card=element('section');card.className='nk-pass-actions-card';
    card.appendChild(element('h3','Testvertrag beenden.'));
    const target=api?.eligible(memberships,user);
    if(!target||!api?.available(capability)||!TEST_ONLY){card.appendChild(element('p','Eine vertragsbezogene Testkündigung ist für diesen Vertragsstand noch nicht freigegeben. Keine automatische Vertragsänderung.'));area.appendChild(card);return;}
    card.appendChild(element('p',detailsForContract(target,Date.now()).name+' · Mindestlaufzeit bis '+date(target.minimum_term_ends_at)));
    const choose=element('button','Diesen Testvertrag kündigen');choose.type='button';choose.className='nk-account-subtle';
    const current=()=>{sessionScope.assertCurrent(scope);if(!session||session.userId!==user||activeUser!==user)throw Error('Sitzung geändert.');};
    choose.addEventListener('click',()=>{
      if(busy||!card.isConnected)return;
      try{current();}catch{return;}
      card.replaceChildren(element('h3','Testkündigung bestätigen?'),element('p',detailsForContract(target,Date.now()).name+' · Vorgesehenes Ende '+date(target.minimum_term_ends_at)+'. Nur dieser Vertrag wird angefragt. Ein bestätigter Provider-Termin ist noch kein bestätigter Kontostatus.'));
      const confirm=element('button','Testkündigung bestätigen'),back=element('button','Abbrechen');confirm.type=back.type='button';back.className='nk-account-subtle';
      confirm.addEventListener('click',()=>{if(!card.isConnected||busy)return;void run(async()=>{
        current();
        try{
          const result=await api.cancel(target,user,(method,body)=>authorized('/functions/v1/cancel-membership',{method,...(body?{body}:{})},scope),loadAccount,current);
          if(result.confirmed){feedback('Testkündigung im Mitgliedskonto bestätigt zum '+date(result.effectiveAt)+'.');return;}
          const message=result.providerConfirmed?'Stripe hat die Testkündigung vorgemerkt. Kontostatus noch nicht abgeglichen. Bitte aktualisieren.':'Testkündigung nicht bestätigt. Bitte erst Vertragsstatus aktualisieren.';
          byId('nk-cancellation-actions')?.replaceChildren(element('p',message));feedback(message,true);
        }catch(error){if(sessionScope.isCurrent(scope)){byId('nk-cancellation-actions')?.replaceChildren(element('p','Vertragsstatus nicht bestätigt. Bitte Daten aktualisieren.'));throw error;}}
      });});
      back.addEventListener('click',()=>{if(!busy&&card.isConnected)mountCancellation(memberships,user,scope,capability);});
      const actions=element('div');actions.className='nk-account-actions';actions.append(confirm,back);card.appendChild(actions);confirm.focus?.();
    });
    card.appendChild(choose);area.appendChild(card);
  }
  async function loadAccount() {
    const scope = sessionScope.capture();
    // Never leave old order/payment data visible while revalidating the account.
    resetShopAccount();
    const overview=byId('nk-member-contracts');
    if(overview)overview.textContent='Vertrags- und Guthabendaten werden geprüft.';
    deviceReadGeneration++;
    if(byId('nk-own-devices'))byId('nk-own-devices').textContent='Geräteberechtigungen werden geprüft.';
    byId('nk-pass-actions')?.replaceChildren();
    byId('nk-cancellation-actions')?.replaceChildren();
    const identity = await authorized('/auth/v1/user', {}, scope);
    sessionScope.assertCurrent(scope);
    if (!session || !UUID.test(identity?.id) || identity.id !== session.userId) {
      invalidateSession();
      throw new Error('Identität konnte nicht sicher bestätigt werden. Bitte erneut anmelden.');
    }
    activeUser = identity.id;
    const user = identity.id;
    const records=window.NordkernAccountRecords;
    if(!records) throw new Error('Mitgliedsdaten-Modul nicht verfügbar. Bitte aktualisieren.');
    const scopedRead=path=>authorized(path,{},scope);
    const [profiles, selections, memberships, passes, wallets, studioList, offers, checkoutCapabilities, cancellationCapability] = await Promise.all([
      authorized('/rest/v1/profiles?select=id,member_id,first_name,last_name,account_enabled&id=eq.' + user + '&limit=1'),
      scopedRead('/rest/v1/member_studios?select=user_id,studio_id,change_allowed_at&user_id=eq.' + user + '&limit=2'),
      records.loadOwnedRecords(scopedRead,'memberships',user),
      records.loadOwnedRecords(scopedRead,'passes',user),
      scopedRead('/rest/v1/wallet_balances?select=user_id,drinks,additional_drinks,creatine,protein&user_id=eq.' + user + '&limit=2')
        .then(value=>({available:true,value}),()=>({available:false,value:null})),
      authorized('/rest/v1/studios?select=id,name,slug,active&active=eq.true&order=name.asc&limit=50'),
      window.NordkernCatalog?.loadCatalogue?.().catch(() => []) ?? Promise.resolve([]),
      authorized('/functions/v1/create-offer-checkout')
        .catch(() => ({webCheckoutEnabled:false})),
      authorized('/functions/v1/cancel-membership',{},scope).catch(()=>null)
    ]);
    sessionScope.assertCurrent(scope);
    if (!session || session.userId !== user || activeUser !== user) {
      throw new Error('Die Sitzung wurde während der Anfrage geändert.');
    }
    if (!Array.isArray(profiles) || profiles.length !== 1 ||
        profiles[0].id !== user || profiles[0].account_enabled !== true) {
      invalidateSession();
      throw new Error('Dieses Mitgliedskonto ist nicht freigeschaltet oder nicht mehr zugänglich. Bitte den Support kontaktieren.');
    }
    // Independent wallet transport failure must not hide freshly confirmed
    // contracts. Malformed or foreign data is never displayed or retained.
    const {selection}=records.validateAccountRecords(user,selections,[]);
    let wallet=null,walletUnavailable=!wallets.available;
    if(wallets.available){
      try{wallet=records.validateAccountRecords(user,[],wallets.value).wallet;}
      catch{walletUnavailable=true;}
    }
    if (!Array.isArray(studioList) || studioList.length > 50 ||
        !Array.isArray(offers)) {
      throw new Error('Mitgliedsdaten konnten nicht zuverlässig geladen werden.');
    }
    studios = studioList.filter(row => UUID.test(row?.id) && row.active === true &&
      typeof row.name === 'string' && /^[a-z0-9-]+$/.test(row.slug));
    studioChoice = selection;
    catalogue = offers.filter(row => row && ['membership','pass'].includes(row.kind) &&
      row.item && /^[a-z0-9-]{1,60}$/.test(row.item.slug));
    const person = profiles[0];
    byId('nk-member-name').textContent =
      [person.first_name,person.last_name].filter(v => typeof v === 'string' && v.trim()).join(' ') || 'Dein Nordkern-Konto';
    byId('nk-member-id').textContent = 'Mitgliedsnummer: ' + (person.member_id ?? 'nicht verfügbar');
    const selected = studios.find(studio => studio.id === studioChoice?.studio_id);
    byId('nk-studio-status').textContent = selected
      ? selected.name + ' · aktuell ausgewählt' : 'Noch kein aktives Studio ausgewählt.';
    renderOptions(byId('nk-studio-select'), studios, studioChoice?.studio_id);
    const locked = studioChoice && Date.parse(studioChoice.change_allowed_at) > Date.now();
    byId('nk-studio-select').disabled = !!locked;
    byId('nk-studio-save').disabled = !!locked || studios.length === 0;
    if (locked) byId('nk-studio-status').textContent +=
      ' · Nächster Wechsel frühestens ' + date(studioChoice.change_allowed_at);
    renderContractOverview(memberships,passes,wallet,Date.now(),walletUnavailable);
    mountPassActions(passes,user,scope);
    mountCancellation(memberships,user,scope,cancellationCapability);
    mountWalletLedger(user,scope);
    mountBillingRecords(user,scope);
    renderOptions(byId('nk-offer-select'), catalogue.map((row, index) => ({
      id:String(index),name:String(row.item.name ?? row.item.title) + ' · ' +
        new Intl.NumberFormat('de-DE',{style:'currency',currency:'EUR'}).format(
          (row.item.checkout_price_cents ?? row.item.price_cents) / 100)
    })), '');
    const checkoutAvailable = TEST_ONLY && checkoutCapabilities?.testMode === true &&
      checkoutCapabilities?.webCheckoutEnabled === true;
    webCheckoutEnabled = checkoutAvailable;
    byId('nk-checkout-button').disabled = !checkoutAvailable ||
      catalogue.length === 0 || !studioChoice;
    byId('nk-billing-portal').disabled = !checkoutAvailable;
    const availability = byId('nk-checkout-availability');
    if (availability) availability.textContent = checkoutAvailable
      ? 'Stripe-Testbuchungen sind serverseitig freigeschaltet. Es werden keine Live-Zahlungen durchgeführt.'
      : 'Testbuchungen sind noch nicht freigeschaltet. Du kannst Tarife und Kontostand trotzdem ansehen.';
    showAccount(true);
    void loadOwnDevices(user,scope).catch(error=>{
      if(sessionScope.isCurrent(scope) && session?.userId===user && activeUser===user){
        byId('nk-own-devices').textContent=error instanceof Error
          ? error.message : 'Geräteliste konnte nicht geprüft werden.';
      }
    });
    await loadShopAccount(checkoutAvailable,user,scope);
    sessionScope.assertCurrent(scope);
    const returnStatus = new URLSearchParams(window.location.search).get('status');
    if (returnStatus === 'success') {
      feedback('Zurück vom Stripe-Testcheckout. Eine Weiterleitung ist kein Zahlungsnachweis. Nutze „Daten aktualisieren“, bis die Zahlung serverseitig bestätigt ist.');
    } else if (returnStatus === 'cancelled') {
      feedback('Stripe-Testcheckout verlassen. Bitte prüfe den serverseitigen Bestell- und Vertragsstatus.');
    }
    focusRequestedMemberSection();
    return {userId:user,passes,memberships};
  }

  const euro = value => new Intl.NumberFormat('de-DE',{
    style:'currency',currency:'EUR'
  }).format(value/100);
  const element = (tag, textValue) => {
    const node = document.createElement(tag);
    if (textValue !== undefined) node.textContent = String(textValue);
    return node;
  };
  function validateOwnedDevices(devices,userId,limit=20){
    if(!Array.isArray(devices)||devices.length>limit||devices.some(item=>
       !UUID.test(item?.id)||item.user_id!==userId||
       !['ios','android'].includes(item.platform)||
       typeof item.last_seen_at!=='string'||
       !Number.isFinite(Date.parse(item.last_seen_at))||
       (item.revoked_at!==null && (typeof item.revoked_at!=='string'||
         !Number.isFinite(Date.parse(item.revoked_at))))||
       (item.trusted_at!==null && (typeof item.trusted_at!=='string'||
         !Number.isFinite(Date.parse(item.trusted_at)))))||
       new Set(devices.map(item=>item.id)).size!==devices.length)
      throw new Error('Geräteliste wurde nicht sicher bestätigt.');
    return devices;
  }
  async function loadOwnDevices(userId,scope=sessionScope.capture(),verifyId=null){
    sessionScope.assertCurrent(scope);
    if(!session || session.userId!==userId || activeUser!==userId || !UUID.test(userId) ||
       (verifyId!==null&&!UUID.test(verifyId)))
      throw new Error('Bitte erneut anmelden, um Geräte zu verwalten.');
    const generation=++deviceReadGeneration;
    const current=()=>sessionScope.isCurrent(scope)&&session?.userId===userId&&activeUser===userId&&generation===deviceReadGeneration;
    const area=byId('nk-own-devices');
    area.textContent='Geräteberechtigungen werden vom Server geprüft.';
    // A write is never confirmed by the paginated overview alone. Read the
    // exact owned target, including previously unclear writes, before enabling
    // another action. Never claim success from an RPC boolean or absent row.
    const fields='/rest/v1/devices?select=id,user_id,platform,last_seen_at,trusted_at,revoked_at&user_id=eq.'+
      userId;
    let verified=null;
    try{
      const checks=new Set(uncertainDevices);
      if(verifyId!==null)checks.add(verifyId);
      for(const id of checks){
        const exact=validateOwnedDevices(await authorized(fields+'&id=eq.'+id+'&limit=2',{},scope),userId,2);
        if(!current())return null;
        if(exact.length!==1||exact[0].id!==id)
          throw new Error('Gerätestatus nicht eindeutig bestätigt. Bitte erneut aktualisieren.');
        uncertainDevices.delete(id);
        if(id===verifyId)verified=exact[0];
      }
      const devices=validateOwnedDevices(await authorized(fields+'&order=created_at.desc&limit=20',{},scope),userId);
      if(!current())return null;
      if(verified){
        const listed=devices.find(d=>d.id===verified.id);
        if(listed&&listed.revoked_at!==verified.revoked_at)
          throw new Error('Widersprüchliche Gerätedaten. Bitte erneut aktualisieren.');
      }
      area.replaceChildren();
      if(!devices.length){
        area.appendChild(element('p','Noch keine registrierten Geräte vorhanden.'));
        return verified;
      }
      for(const device of devices){
        const row=element('div');
        row.className='nk-own-device-row';
        const label=element('p',(device.platform==='ios'?'iPhone / iOS':'Android')+
          ' · Zuletzt verbunden: '+date(device.last_seen_at)+
          (device.revoked_at?' · Gesperrt seit '+date(device.revoked_at):
            device.trusted_at?' · QR-Zutritt aktiv':' · Noch nicht bestätigt'));
        row.appendChild(label);
        if(device.revoked_at===null){
          const button=element('button','Diesen QR-Geräteschlüssel sperren');
          button.type='button';button.className='nk-account-subtle';
          button.setAttribute('aria-label','QR-Zutritt für '+device.platform+' Gerät widerrufen');
          button.addEventListener('click',()=>{void run(async()=>{
            if(!current())throw new Error('Gerätestand wurde geändert. Bitte aktualisieren.');
            if(!window.confirm('QR-Zutritt für dieses Gerät sofort sperren? Eine erneute Registrierung ist danach erforderlich.'))return;
            uncertainDevices.add(device.id);
            area.textContent='Gerätesperre wird geprüft. Bitte nicht erneut auslösen.';
            let result;
            try{
              result=await authorized('/rest/v1/rpc/revoke_own_device',{
                method:'POST',body:{p_device_id:device.id}
              },scope);
            }catch{
              // The write may have succeeded before the transport failed.
              // Always reconcile by exact readback; never resend it blindly.
            }
            sessionScope.assertCurrent(scope);
            const confirmed=await loadOwnDevices(userId,scope,device.id);
            sessionScope.assertCurrent(scope);
            if(!confirmed?.revoked_at){
              feedback('Gerätesperre nicht bestätigt. Aktuellen Gerätestatus prüfen.',true);
              return;
            }
            feedback(result===true?'QR-Zutritt dieses Geräts wurde serverseitig gesperrt.':
              'Gerätestatus serverseitig bestätigt: Der QR-Zutritt ist gesperrt.');
          });});
          row.appendChild(button);
        }
        area.appendChild(row);
      }
      return verified;
    }catch(error){
      if(current()){
        if(verifyId!==null)uncertainDevices.add(verifyId);
        area.textContent='Gerätestatus nicht bestätigt. Bitte Geräte aktualisieren, bevor du erneut handelst.';
      }
      throw error;
    }
  }
  async function loadOrderHistory(read,userId,assertCurrent=()=>{}) {
    if(!UUID.test(userId))throw new Error('Ungültiges Mitgliedskonto.');
    const orders=await read('/rest/v1/orders?select=id,user_id,public_number,status,currency,subtotal_cents,total_cents,created_at,paid_at,refunded_cents&user_id=eq.'+
      userId+'&order=created_at.desc,id.desc&limit=30');
    assertCurrent();
    if(!Array.isArray(orders)||orders.length>30||orders.some(order=>
      !UUID.test(order?.id)||order.user_id!==userId||order.currency!=='eur'||
      !Number.isSafeInteger(order.total_cents)||order.total_cents<0||
      !Number.isSafeInteger(order.subtotal_cents)||order.subtotal_cents<0||order.subtotal_cents>order.total_cents||
      !Number.isSafeInteger(order.refunded_cents)||order.refunded_cents<0||order.refunded_cents>order.total_cents||
      typeof order.public_number!=='string'||order.public_number.length>100||
      typeof order.created_at!=='string'||!Number.isFinite(Date.parse(order.created_at))||
      (order.paid_at!==null&&(typeof order.paid_at!=='string'||!Number.isFinite(Date.parse(order.paid_at))))||
      !['pending_payment','paid','partially_refunded','failed','cancelled','refunded'].includes(order.status))||
      new Set(orders.map(order=>order.id)).size!==orders.length)
      throw new Error('Bestellhistorie konnte nicht sicher überprüft werden.');
    const items=[];
    for(let offset=0;offset<orders.length;offset+=10){
      const batch=orders.slice(offset,offset+10),ids=new Set(batch.map(order=>order.id));
      const lines=await read('/rest/v1/order_items?select=id,order_id,title,quantity,unit_price_cents&order_id=in.('+
        Array.from(ids).join(',')+')&order=id.asc&limit=81');
      assertCurrent();
      if(!Array.isArray(lines)||lines.length>batch.length*8||lines.some(item=>
        !UUID.test(item?.id)||!ids.has(item.order_id)||typeof item.title!=='string'||item.title.length>=500||
        !Number.isSafeInteger(item.quantity)||item.quantity<1||item.quantity>99||
        !Number.isSafeInteger(item.unit_price_cents)||item.unit_price_cents<0)||
        new Set(lines.map(item=>item.id)).size!==lines.length)
        throw new Error('Bestellpositionen konnten nicht sicher überprüft werden.');
      for(const order of batch){
        const own=lines.filter(item=>item.order_id===order.id);
        const subtotal=own.reduce((sum,item)=>sum+item.quantity*item.unit_price_cents,0);
        if(!own.length||own.length>8||!Number.isSafeInteger(subtotal)||subtotal!==order.subtotal_cents)
          throw new Error('Bestellpositionen sind unvollständig oder widersprüchlich.');
      }
      items.push(...lines);
    }
    if(new Set(items.map(item=>item.id)).size!==items.length)
      throw new Error('Bestellpositionen konnten nicht sicher überprüft werden.');
    return {orders,items};
  }
  function resetShopAccount() {
    shopCheckoutReady=false;
    shopCart=[];
    orderSnapshot=null;
    byId('nk-web-shop-checkout').disabled=true;
    byId('nk-order-filter').disabled=true;
    byId('nk-web-shop-cart').replaceChildren();
    byId('nk-web-shop-checkout-status').textContent='Shop noch nicht bestätigt.';
    byId('nk-order-count').textContent='Bestellhistorie noch nicht bestätigt.';
    byId('nk-web-order-history').replaceChildren();
  }
  async function loadShopAccount(canCheckout,userId,scope=sessionScope.capture()) {
    sessionScope.assertCurrent(scope);
    const current=()=>sessionScope.isCurrent(scope)&&session?.userId===userId&&activeUser===userId;
    if(!current())return;
    const display=byId('nk-web-shop-cart');
    const status=byId('nk-web-shop-checkout-status');
    const history=byId('nk-web-order-history');
    const summary=byId('nk-order-count');
    const filter=byId('nk-order-filter');
    resetShopAccount();
    history.textContent='Bestellhistorie wird aktualisiert.';
    summary.textContent='Bestellungen werden geprüft.';
    status.textContent='Veröffentlichtes Shopsortiment wird geprüft.';
    // Read the two independent resources concurrently. Historical purchases
    // must remain accessible when the public catalogue is unavailable.
    const historyTask=(async()=>{
      try{
        const confirmed=await loadOrderHistory(path=>authorized(path,{},scope),userId,()=>sessionScope.assertCurrent(scope));
        if(!current())return false;
        orderSnapshot=confirmed;
        filter.disabled=false;
        renderOrders();
        return true;
      }catch{
        if(current()){
          orderSnapshot=null;
          filter.disabled=true;
          summary.textContent='Bestellhistorie nicht verfügbar.';
          history.textContent='Bestellungen konnten nicht sicher bestätigt werden. Bitte erneut aktualisieren.';
        }
        return false;
      }
    })();
    const catalogueTask=(async()=>{
      try{
        if(!window.NordkernShop||!window.NordkernShopCart)throw Error('Warenkorb-Dienst fehlt.');
        return await window.NordkernShop.loadCatalogue();
      }catch{return null;}
    })();
    const [historyConfirmed,confirmedCatalogue,checkoutConfirmed]=await Promise.all([historyTask,catalogueTask,Promise.resolve(canCheckout)]);
    if(!current())return;
    try{
      if(!confirmedCatalogue)throw Error('Shop-Katalog nicht bestätigt.');
      // Preserve the previous conservative checkout gate. A valid catalogue
      // alone is insufficient if the order read failed.
      renderPortalCart(confirmedCatalogue.products,checkoutConfirmed===true&&historyConfirmed);
      if(!historyConfirmed)status.textContent='Shop-Auswahl geladen. Testkasse gesperrt, bis deine Bestellhistorie bestätigt ist.';
    }catch{
      if(!current())return;
      shopCheckoutReady=false;
      shopCart=[];
      display.replaceChildren();
      byId('nk-web-shop-checkout').disabled=true;
      status.textContent='Shop und Testkasse derzeit nicht verfügbar. Deine gespeicherte Auswahl bleibt bis zur Katalogprüfung erhalten.';
    }
  }
  async function startShopTestCheckout() {
    await run(async()=>{
      if(!shopCheckoutReady||!webCheckoutEnabled||!session||!activeUser||
        !window.NordkernShopCart?.validCart(shopCart)||!shopCart.length)
        throw new Error('Shop-Testcheckout ist derzeit nicht verfügbar.');
      if(!window.crypto?.randomUUID)
        throw new Error('Sicherer Browser für Testcheckout erforderlich.');
      const signature=activeUser+':'+JSON.stringify(shopCart);
      if(pendingShopCheckout?.signature!==signature){
        pendingShopCheckout={signature,key:'nk-web-shop-'+window.crypto.randomUUID()};
      }
      const result=await authorized('/functions/v1/create-shop-checkout',{
        method:'POST',headers:{'idempotency-key':pendingShopCheckout.key},
        body:{items:shopCart,returnSurface:'web'}
      });
      if(!safeCheckoutUrl(result?.checkoutUrl)||!UUID.test(result?.orderId)||
        result.status!=='pending_payment')
        throw new Error('Bestellung oder Stripe-Testcheckout nicht bestätigt.');
      window.location.assign(result.checkoutUrl);
    });
  }
  async function changeOwnPassword(event) {
    event.preventDefault();
    await run(async()=>{
      if(!session)throw new Error('Bitte erneut anmelden.');
      const form=event.currentTarget;
      const oldPassword=String(form.elements.oldPassword.value??'');
      const newPassword=String(form.elements.newPassword.value??'');
      const confirm=String(form.elements.newPasswordRepeat.value??'');
      if(!oldPassword||newPassword.length<12||newPassword.length>256||
        oldPassword===newPassword||newPassword!==confirm)
        throw new Error('Neues Passwort ungültig oder Bestätigung stimmt nicht überein.');
      await authorized('/auth/v1/user',{method:'PUT',
        body:{current_password:oldPassword,password:newPassword}});
      form.reset();
      feedback('Der Anmeldedienst hat das neue Passwort bestätigt.');
    });
  }

  async function run(fn, actionButton=null) {
    if (busy) return;
    busy = true;
    const buttons = new Map([...document.querySelectorAll('#nk-account-shell button, .nk-account-panel button')].map(button=>[button,button.disabled]));
    const activity=byId('nk-account-activity');
    if(activity){activity.textContent='Vorgang wird geprüft …';activity.dataset.processing='true';}
    if(actionButton)actionButton.setAttribute('aria-busy','true');
    buttons.forEach((wasDisabled,button) => { button.disabled = true; });
    feedback('');
    try { await fn(); }
    catch (error) {
      if (!session) showAccount(false);
      feedback(error instanceof Error ? error.message : 'Vorgang konnte nicht bestätigt werden.',true);
    }
    finally { busy = false;
      if(activity){activity.textContent='';activity.dataset.processing='false';}
      if(actionButton)actionButton.removeAttribute('aria-busy');
      buttons.forEach((wasDisabled,button) => {
      if (button.id === 'nk-signup-submit' ||
          button.id === 'nk-studio-save' || button.id === 'nk-checkout-button' ||
          button.id === 'nk-web-shop-checkout' || button.id === 'nk-billing-portal') return;
      if(!wasDisabled&&button.isConnected!==false)button.disabled = false;
    }); }
  }
  const SIGNUP_STUDIO_SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
  function validateSignupInput(value) {
    const email = String(value?.email ?? '').trim();
    const firstName = String(value?.firstName ?? '').trim();
    const lastName = String(value?.lastName ?? '').trim();
    const homeStudioSlug = String(value?.homeStudioSlug ?? '').trim();
    const password = String(value?.password ?? '');
    if (email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new Error('Bitte eine gültige E-Mail-Adresse eingeben.');
    if (password.length<12 || password.length>256)
      throw new Error('Bitte ein Passwort mit 12 bis 256 Zeichen verwenden.');
    if (!firstName || !lastName || firstName.length>100 || lastName.length>100)
      throw new Error('Vor- und Nachname sind erforderlich (je höchstens 100 Zeichen).');
    if (!SIGNUP_STUDIO_SLUG.test(homeStudioSlug) ||
        !signupStudios.some(studio=>studio.slug===homeStudioSlug))
      throw new Error('Bitte ein gültiges Startstudio auswählen.');
    if (value.acceptedTerms!==true || value.acceptedPrivacy!==true)
      throw new Error('Bitte AGB-Entwurf und Datenschutzinformationen bestätigen.');
    return {email,password,firstName,lastName,homeStudioSlug};
  }
  function showSignupPanel(open) {
    byId('nk-login-form').hidden=open;
    byId('nk-reset-form').hidden=open;
    byId('nk-confirmation-form').hidden=open;
    byId('nk-signup-form').hidden=!open;
    byId('nk-show-signup').hidden=open;
    byId('nk-show-signup').setAttribute('aria-expanded',String(open));
    feedback('');
    if (open) byId('nk-signup-first').focus();
    else byId('nk-login-email').focus();
  }
  async function loadSignupStudios() {
    const select = byId('nk-signup-studio');
    const status = byId('nk-signup-studio-status');
    const submit = byId('nk-signup-submit');
    submit.disabled=true;
    select.disabled=true;
    status.textContent='Verfügbare Startstudios werden geladen …';
    try {
      const data=await request(
        '/rest/v1/studios?select=id,name,slug,active&active=eq.true&order=name.asc&limit=50');
      if (!Array.isArray(data) || data.length>50 ||
        data.some(row=>!UUID.test(row?.id) || typeof row.name!=='string' ||
          row.name.length<1 || row.name.length>160 ||
          !SIGNUP_STUDIO_SLUG.test(row.slug) || row.active!==true)) {
        throw new Error('Studioauswahl ist unvollständig.');
      }
      signupStudios=data;
      select.replaceChildren();
      const placeholder=document.createElement('option');
      placeholder.value='';placeholder.textContent='Bitte Startstudio auswählen';
      select.appendChild(placeholder);
      for(const row of signupStudios){
        const option=document.createElement('option');
        option.value=row.slug;option.textContent=row.name;select.appendChild(option);
      }
      select.disabled=signupStudios.length===0;
      submit.disabled=signupStudios.length===0;
      status.textContent=signupStudios.length
        ? 'Die Studioauswahl stammt aus dem freigegebenen Standortkatalog.'
        : 'Derzeit ist kein registrierbares Startstudio verfügbar.';
    } catch {
      signupStudios=[];
      select.replaceChildren();
      status.textContent='Studioauswahl derzeit nicht erreichbar. Bitte erneut versuchen.';
    }
  }
  async function signup(event) {
    event.preventDefault();
    await run(async()=>{
      const scope=sessionScope.capture();
      const form=event.currentTarget;
      const fields=form.elements;
      const confirmed=validateSignupInput({
        email:fields.email.value,password:fields.password.value,
        firstName:fields.firstName.value,lastName:fields.lastName.value,
        homeStudioSlug:fields.homeStudioSlug.value,
        acceptedTerms:fields.acceptedTerms.checked,
        acceptedPrivacy:fields.acceptedPrivacy.checked,
      });
      const result=await request('/auth/v1/signup',{
        method:'POST',body:{
          email:confirmed.email,password:confirmed.password,
          data:{
            first_name:confirmed.firstName,last_name:confirmed.lastName,
            home_studio_slug:confirmed.homeStudioSlug,
            terms_accepted:true,privacy_accepted:true,marketing_accepted:false,
          },
        },
      });
      sessionScope.assertCurrent(scope);
      // Email confirmation may be required: no access token means no login.
      form.elements.password.value='';
      if (result?.access_token && result?.refresh_token && result?.user) {
        acceptAuthResponse(result);
        await loadAccount();
        feedback('Konto registriert und serverseitig angemeldet. Mitgliedschaften sind weiterhin unbezahlt.');
      } else if (UUID.test(result?.id) || UUID.test(result?.user?.id)) {
        // Direct GoTrue /signup returns a top-level user object when email
        // confirmation is enabled. Wrapped user payloads are also tolerated.
        showSignupPanel(false);
        byId('nk-login-email').value=confirmed.email;
        feedback('Registrierungsanfrage angenommen. Bitte bestätige deine E-Mail, falls eine Nachricht eintrifft. Es besteht noch keine aktive Anmeldung.');
      } else {
        throw new Error('Der Anmeldedienst hat die Registrierung nicht bestätigt.');
      }
    });
  }

  async function login(event) {
    event.preventDefault();
    await run(async () => {
      const scope=sessionScope.capture();
      const form = event.currentTarget;
      const email = String(form.elements.email.value ?? '').trim();
      const password = String(form.elements.password.value ?? '');
      if (!email || password.length < 8) throw new Error('Bitte E-Mail und Passwort eingeben.');
      const result = await request('/auth/v1/token?grant_type=password', {
        method:'POST', body:{ email, password }
      });
      sessionScope.assertCurrent(scope);
      acceptAuthResponse(result);
      form.elements.password.value = '';
      await loadAccount();
      feedback('Mitgliedskonto serverseitig geladen.');
    });
  }
  async function reset(event) {
    event.preventDefault();
    await run(async () => {
      const email = String(event.currentTarget.elements.email.value ?? '').trim();
      if (!email || email.length > 254) throw new Error('E-Mail-Adresse ungültig.');
      await request('/auth/v1/recover', {method:'POST',body:{email}});
      feedback('Wenn das Konto existiert und der Mailversand eingerichtet ist, erhältst du eine E-Mail.');
    });
  }
  async function resendSignupConfirmation(event) {
    event.preventDefault();
    await run(async () => {
      const email = String(event.currentTarget.elements.email.value ?? '').trim();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('Bitte eine gültige E-Mail-Adresse eingeben.');
      }
      await request('/auth/v1/resend',{method:'POST',body:{type:'signup',email}});
      feedback('Wenn eine Bestätigung aussteht und die E-Mail-Zustellung eingerichtet ist, erhältst du eine weitere Nachricht.');
    });
  }
  async function saveStudio() {
    await run(async () => {
      if (!activeUser || !session) throw new Error('Bitte erneut anmelden.');
      const chosenId = byId('nk-studio-select').value;
      const row = studios.find(studio => studio.id === chosenId);
      if (!row) throw new Error('Bitte gültigen Standort auswählen.');
      const result = await authorized('/rest/v1/rpc/change_own_studio', {
        method:'POST', body:{p_studio_slug:row.slug}
      });
      if (!Array.isArray(result) || result.length !== 1 || result[0].studio_slug !== row.slug) {
        throw new Error('Die Studioänderung wurde nicht bestätigt.');
      }
      await loadAccount();
      feedback('Studioänderung serverseitig bestätigt.');
    });
  }
  async function openTestBillingPortal() {
    await run(async () => {
      if (!TEST_ONLY || !webCheckoutEnabled || !session || !activeUser) {
        throw new Error('Stripe-Testabrechnung ist derzeit nicht freigeschaltet.');
      }
      const result = await authorized('/functions/v1/create-test-billing-portal', {
        method:'POST', body:{returnSurface:'web'}
      });
      if (result?.testMode !== true || !safeBillingPortalUrl(result?.url)) {
        throw new Error('Sicherer Stripe-Testportal-Link wurde nicht bestätigt.');
      }
      window.location.assign(result.url);
    });
  }
  async function startTestCheckout() {
    await run(async () => {
      if (!TEST_ONLY || !session || !studioChoice || !webCheckoutEnabled)
        throw new Error('Testbuchung nicht verfügbar.');
      const row = catalogue[Number(byId('nk-offer-select').value)];
      if (!row) throw new Error('Bitte einen Tarif oder Pass auswählen.');
      if (!window.crypto?.randomUUID) throw new Error('Sicherer Browser für Testcheckout erforderlich.');
      const selectionKey = activeUser + ':' + row.kind + ':' + row.item.slug;
      // Reuse the same request key after a network timeout instead of creating
      // a second Stripe Checkout Session for the same attempted purchase.
      if (pendingCheckout?.selection !== selectionKey) {
        pendingCheckout = {selection: selectionKey, key: 'nk-web-' + window.crypto.randomUUID()};
      }
      const idempotencyKey = pendingCheckout.key;
      const result = await authorized('/functions/v1/create-offer-checkout', {
        method:'POST', headers:{'idempotency-key':idempotencyKey},
        body:{offerId:row.item.slug,offerType:row.kind,returnSurface:'web'}
      });
      if (!safeCheckoutUrl(result?.checkoutUrl)) {
        throw new Error('Die Stripe-Testseite wurde nicht bestätigt.');
      }
      window.location.assign(result.checkoutUrl);
    });
  }
  async function logout() {
    const old = session;
    invalidateSession();
    const scope=sessionScope.capture();
    feedback('Lokal abgemeldet.');
    if (old?.accessToken) {
      try { await request('/auth/v1/logout',{method:'POST',token:old.accessToken}); }
      catch { if(sessionScope.isCurrent(scope))feedback('Lokal abgemeldet. Die serverseitige Sitzung konnte nicht widerrufen werden.',true); }
    }
  }
  async function mount() {
    if (!byId('nk-login-panel')) return;
    byId('nk-login-form').addEventListener('submit',event=>{void login(event);});
    byId('nk-signup-form').addEventListener('submit',event=>{void signup(event);});
    byId('nk-show-signup').addEventListener('click',()=>{
      showSignupPanel(true);
      void loadSignupStudios();
    });
    byId('nk-show-login').addEventListener('click',()=>showSignupPanel(false));
    byId('nk-signup-studio-retry').addEventListener('click',()=>{void loadSignupStudios();});
    byId('nk-reset-form').addEventListener('submit',event=>{void reset(event);});
    byId('nk-confirmation-form').addEventListener('submit',event=>{void resendSignupConfirmation(event);});
    byId('nk-studio-save').addEventListener('click',()=>{void saveStudio();});
    byId('nk-checkout-button').addEventListener('click',()=>{void startTestCheckout();});
    byId('nk-billing-portal').addEventListener('click',()=>{void openTestBillingPortal();});
    byId('nk-web-shop-checkout').addEventListener('click',()=>{void startShopTestCheckout();});
    byId('nk-orders-reload').addEventListener('click',()=>{
      void run(async()=>{
        const scope=sessionScope.capture(),user=activeUser;
        if(!user||session?.userId!==user||!UUID.test(user))throw Error('Bitte erneut anmelden.');
        resetShopAccount();
        byId('nk-web-order-history').textContent='Bestellhistorie wird aktualisiert.';
        // Reconfirm identity and enabled account, but do not discard or refetch
        // unrelated contracts, wallet, billing, studio or device sections.
        const [identity,profiles]=await Promise.all([
          authorized('/auth/v1/user',{},scope),
          authorized('/rest/v1/profiles?select=id,account_enabled&id=eq.'+user+'&limit=1',{},scope)
        ]);
        sessionScope.assertCurrent(scope);
        if(session?.userId!==user||activeUser!==user||identity?.id!==user||
           !Array.isArray(profiles)||profiles.length!==1||profiles[0].id!==user||profiles[0].account_enabled!==true){
          invalidateSession();throw Error('Dieses Mitgliedskonto ist nicht mehr zugänglich. Bitte erneut anmelden.');
        }
        // Never enable test checkout from a stale or newly discovered
        // capability alone. The catalogue/history still read independently.
        const gate=webCheckoutEnabled?authorized('/functions/v1/create-offer-checkout',{},scope)
          .then(value=>TEST_ONLY&&value?.testMode===true&&value?.webCheckoutEnabled===true,()=>false):Promise.resolve(false);
        await loadShopAccount(gate,user,scope);
        sessionScope.assertCurrent(scope);
        if(orderSnapshot)feedback('Bestellungen serverseitig aktualisiert.');
        else feedback('Bestellhistorie nicht bestätigt. Bitte erneut versuchen.',true);
      },byId('nk-orders-reload'));
    });
    byId('nk-order-filter').addEventListener('change',renderOrders);
    byId('nk-own-devices-reload').addEventListener('click',()=>{
      void run(async()=>{
        if(!session||!activeUser)throw new Error('Bitte anmelden.');
        await loadOwnDevices(activeUser);
      });
    });
    byId('nk-password-change-form').addEventListener('submit',event=>{void changeOwnPassword(event);});
    byId('nk-logout').addEventListener('click',()=>{void logout();});
    byId('nk-reload').addEventListener('click',()=>{
      void run(async()=>{await loadAccount();feedback('Konto- und Vertragsdaten serverseitig aktualisiert.');},byId('nk-reload'));
    });
    byId('nk-checkout-button').disabled=true;
    byId('nk-billing-portal').disabled=true;
    byId('nk-web-shop-checkout').disabled=true;
    byId('nk-signup-submit').disabled=true;
    try {
      const cached = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
      if (validSession(cached)) session = cached;
    } catch { /* No persisted login. */ }
    const checkoutStatus = new URLSearchParams(window.location.search).get('status');
    if (checkoutStatus === 'success' || checkoutStatus === 'cancelled') {
      pendingCheckout = null;
      pendingShopCheckout = null;
    }
    if (session) {
      await run(loadAccount);
    } else showAccount(false);
  }
  window.NordkernAccount = {validSession,safeCheckoutUrl,safeBillingPortalUrl,
    paidMembership,contractStatusLabel,detailsForContract,orderStatusName,
    memberSectionFromHash,validateSignupInput,createSessionScope,validLedgerEntry,walletLedgerPath,walletLedgerPage,billingRecord,safeBillingDocument,billingLabel,loadOrderHistory,checkoutErrorMessage,mount};
  document.addEventListener('DOMContentLoaded',()=>{void mount();});
})();
