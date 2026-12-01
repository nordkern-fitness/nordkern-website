/* No cancellation against an older endpoint that ignores the selected contract. */
(function(root){
 'use strict';
 const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 const protocol='nk-contract-id-v1';
 const timestamp=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(v)?Date.parse(v):NaN;
 const available=v=>!!v&&v.protocol===protocol&&v.testMode===true;
 function eligible(rows,user,now=Date.now()){
  if(!UUID.test(user)||!Array.isArray(rows)||rows.some(r=>!r||r.user_id!==user))return null;
  const active=rows.filter(r=>r.status==='active');
  if(active.length!==1)return null;
  const m=active[0];return UUID.test(m.id)&&m.cancellation_effective_at===null&&timestamp(m.minimum_term_ends_at)>now?m:null;
 }
 async function cancel(m,user,request,reload,assertCurrent,now=Date.now()){
  if(!eligible([m],user,now))throw Error('Vertrag nicht zur Testkündigung verfügbar.');
  assertCurrent();const cap=await request('GET');assertCurrent();
  if(!available(cap))throw Error('Vertragsbezogene Testkündigung nicht freigeschaltet.');
  const expected=Math.ceil(timestamp(m.minimum_term_ends_at)/1000)*1000;
  let providerConfirmed=false;
  try{const value=await request('POST',{membership_id:m.id,expected_minimum_term_ends_at:m.minimum_term_ends_at});providerConfirmed=value?.membershipId===m.id&&value.state==='provider_confirmed'&&timestamp(value.effectiveAt)===expected;}catch{/* No second write. */}
  assertCurrent();const snapshot=await reload();assertCurrent();
  if(snapshot?.userId!==user||!Array.isArray(snapshot.memberships)||snapshot.memberships.some(r=>r.user_id!==user))throw Error('Mitgliedskonto nicht bestätigt.');
  const matches=snapshot.memberships.filter(r=>r.id===m.id);
  return {confirmed:matches.length===1&&timestamp(matches[0].cancellation_effective_at)===expected,providerConfirmed,effectiveAt:new Date(expected).toISOString()};
 }
 const api=Object.freeze({available,eligible,cancel});
 if(typeof module==='object'&&module.exports)module.exports=api;else root.NordkernCancellation=api;
})(typeof window==='object'?window:globalThis);
