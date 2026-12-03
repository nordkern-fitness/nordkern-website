/* Exact descending keyset for original billing evidence; no inferred cash totals. */
(function(root){
 'use strict';
 const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 function time(value){
  if(typeof value!=='string')return null;
  const m=/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(value);
  if(!m)return null;
  const local=m[1]+'T'+m[2],zone=m[4]==='Z'?'Z':m[4].length===3?m[4]+':00':m[4].length===5?m[4].slice(0,3)+':'+m[4].slice(3):m[4];
  const ms=Date.parse(local+zone),utc=Date.parse(local+'Z');
  if(!Number.isFinite(ms)||!Number.isFinite(utc)||new Date(utc).toISOString().slice(0,19)!==local)return null;
  const key=ms*1000+Number((m[3]??'').padEnd(6,'0'));
  return Number.isSafeInteger(key)?key:null;
 }
 function parsePage(rows,userId,cursor,validate,known=new Set()){
  const fail=()=>{throw Error('Rechnungsdaten nicht vollständig bestätigt.');};
  if(typeof userId!=='string'||!UUID.test(userId)||!Array.isArray(rows)||rows.length>31||typeof validate!=='function')return fail();
  let previous=null;
  if(cursor){const t=time(cursor.issued_at);if(t===null||typeof cursor.id!=='string'||!UUID.test(cursor.id))return fail();previous={t,id:cursor.id.toLowerCase()};}
  const seen=new Set();
  for(const row of rows){
   if(!validate(row,userId)||typeof row.id!=='string'||!UUID.test(row.id)||row.user_id!==userId)return fail();
   const id=row.id.toLowerCase(),t=time(row.issued_at);
   if(t===null||seen.has(id)||known.has(id)||previous&&(t>previous.t||t===previous.t&&id>=previous.id))return fail();
   previous={t,id};seen.add(id);
  }
  const entries=rows.slice(0,30),last=entries.at(-1);
  return {entries,next:rows.length>30&&last?{issued_at:last.issued_at,id:last.id}:null};
 }
 const api=Object.freeze({parsePage});
 if(typeof module==='object'&&module.exports)module.exports=api;else root.NordkernBillingPage=api;
})(typeof window==='object'?window:globalThis);
