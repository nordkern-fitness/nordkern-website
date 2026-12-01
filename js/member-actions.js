/* Account-bound pass activation. Mutations are never repeated after an ambiguous response. */
(function(root){
 'use strict';
 const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 const time=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(v)&&Number.isFinite(Date.parse(v));
 function windowOf(rows){
  if(!Array.isArray(rows)||rows.length!==1||!rows[0]||typeof rows[0]!=='object')return null;
  const {starts_at,expires_at}=rows[0];
  return time(starts_at)&&time(expires_at)&&Date.parse(expires_at)>Date.parse(starts_at)?{starts_at,expires_at}:null;
 }
 function eligible(pass,user){return !!pass&&UUID.test(user)&&pass.user_id===user&&UUID.test(pass.id)&&pass.status==='pending_activation'&&pass.starts_at===null&&pass.expires_at===null;}
 async function activate(pass,user,write,reload,assertCurrent){
  if(!eligible(pass,user))throw Error('Pass nicht zur Aktivierung verfügbar.');
  assertCurrent();let receipt=null;
  try{receipt=windowOf(await write(pass.id));}catch{/* Read-back, not a second write. */}
  assertCurrent();const snapshot=await reload();assertCurrent();
  if(!snapshot||snapshot.userId!==user||!Array.isArray(snapshot.passes))throw Error('Mitgliedskonto nicht bestätigt.');
  const matches=snapshot.passes.filter(p=>p.id===pass.id&&p.user_id===user);
  const current=matches.length===1?matches[0]:null;
  const window=current&&current.status==='active'?windowOf([current]):null;
  return !!window&&(!receipt||(Date.parse(window.starts_at)===Date.parse(receipt.starts_at)&&Date.parse(window.expires_at)===Date.parse(receipt.expires_at)));
 }
 const api=Object.freeze({eligible,activate,windowOf});
 if(typeof module==='object'&&module.exports)module.exports=api;else root.NordkernMemberActions=api;
})(typeof window==='object'?window:globalThis);
