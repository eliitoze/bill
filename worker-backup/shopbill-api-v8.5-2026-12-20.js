/**
 * ShopBill Pro - Cloudflare Worker v8.5 (numbering + owner unlock) (sales returns route + live invoice sync via Durable Object)
 * Changes from v6.2:
 *   1. NEW: /daily route - Daily Register (GET, POST, PATCH)
 *   2. NEW: /daily/expenses route - Expense entries (GET, POST, DELETE)
 *   3. invoices PATCH - exclude_from_register field support
 */

async function supa(env, table, method='GET', query='', body=null) {
  const url = `${env.SUPA_URL}/rest/v1/${table}${query?'?'+query:''}`;
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'apikey': env.SUPA_KEY,
      'Authorization': `Bearer ${env.SUPA_KEY}`,
      'Prefer': 'return=representation',
      ...(env.DB_GUARD ? {'x-sb-worker': env.DB_GUARD} : {})
    }
  };
  if(body) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if(!res.ok){ const t=await res.text(); throw new Error('DB: '+res.status+' '+t.slice(0,200)); }
  const txt = await res.text();
  return txt ? JSON.parse(txt) : [];
}

function b64url(s){ return btoa(s).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_'); }
function b64urlDec(s){ s=s.replace(/-/g,'+').replace(/_/g,'/'); while(s.length%4)s+='='; return atob(s); }

async function signJWT(payload, secret){
  const h=b64url(JSON.stringify({alg:'HS256',typ:'JWT'}));
  const b=b64url(JSON.stringify(payload));
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const sig=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(`${h}.${b}`));
  return `${h}.${b}.${b64url(String.fromCharCode(...new Uint8Array(sig)))}`;
}

async function verifyJWT(token, secret){
  try{
    const [h,b,s]=token.split('.');
    if(!h||!b||!s) return null;
    const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
    const pad=s.replace(/-/g,'+').replace(/_/g,'/')+'=='.slice(0,(4-s.length%4)%4);
    const ok=await crypto.subtle.verify('HMAC',key,Uint8Array.from(atob(pad),c=>c.charCodeAt(0)),new TextEncoder().encode(`${h}.${b}`));
    if(!ok) return null;
    const p=JSON.parse(b64urlDec(b));
    if(p.exp&&Date.now()>p.exp) return null;
    return p;
  } catch{ return null; }
}

async function hashPassword(pass){
  const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(pass+'shopbill_salt_v2'));
  return Array.from(new Uint8Array(buf)).map(b=>b.toString(16).padStart(2,'0')).join('');
}

function bytesToB64url(bytes){
  let bin=''; for(const b of bytes) bin+=String.fromCharCode(b);
  return btoa(bin).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function b64urlToBytes(str){
  str = str.replace(/-/g,'+').replace(/_/g,'/');
  while(str.length%4) str+='=';
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i);
  return out;
}
async function hmacSha256(keyBytes, dataBytes){
  const key = await crypto.subtle.importKey('raw', keyBytes, {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, dataBytes);
  return new Uint8Array(sig);
}
function concatBytes(...arrs){
  const len = arrs.reduce((n,a)=>n+a.length,0);
  const out = new Uint8Array(len);
  let off=0; for(const a of arrs){ out.set(a,off); off+=a.length; }
  return out;
}

async function buildVapidHeader(env, endpointUrl){
  const audience = new URL(endpointUrl).origin;
  const pub = b64urlToBytes(env.VAPID_PUBLIC_KEY);
  const x = pub.slice(1,33), y = pub.slice(33,65);
  const jwk = {
    kty:'EC', crv:'P-256', ext:true,
    x:bytesToB64url(x), y:bytesToB64url(y), d:env.VAPID_PRIVATE_KEY
  };
  const privKey = await crypto.subtle.importKey('jwk', jwk, {name:'ECDSA',namedCurve:'P-256'}, false, ['sign']);
  const header = bytesToB64url(new TextEncoder().encode(JSON.stringify({typ:'JWT',alg:'ES256'})));
  const payload = bytesToB64url(new TextEncoder().encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now()/1000) + 12*3600,
    sub: env.VAPID_SUBJECT || 'mailto:admin@eliitoze.in'
  })));
  const signInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'}, privKey, new TextEncoder().encode(signInput));
  const jwt = `${signInput}.${bytesToB64url(new Uint8Array(sig))}`;
  return `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`;
}

async function encryptPushPayload(payloadObj, p256dhB64, authB64){
  const uaPublic = b64urlToBytes(p256dhB64);
  const uaAuth   = b64urlToBytes(authB64);
  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const asKeyPair = await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'}, true, ['deriveBits']);
  const asPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  const uaPublicKey = await crypto.subtle.importKey('raw', uaPublic, {name:'ECDH',namedCurve:'P-256'}, false, []);
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH', public: uaPublicKey}, asKeyPair.privateKey, 256));
  const prkKey = await hmacSha256(uaAuth, sharedSecret);
  const keyInfo = concatBytes(new TextEncoder().encode('WebPush: info\0'), uaPublic, asPublicRaw);
  const ikm = (await hmacSha256(prkKey, concatBytes(keyInfo, new Uint8Array([1])))).slice(0,32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cekInfo   = new TextEncoder().encode('Content-Encoding: aes128gcm\0');
  const nonceInfo = new TextEncoder().encode('Content-Encoding: nonce\0');
  const cek   = (await hmacSha256(prk, concatBytes(cekInfo, new Uint8Array([1])))).slice(0,16);
  const nonce = (await hmacSha256(prk, concatBytes(nonceInfo, new Uint8Array([1])))).slice(0,12);
  const paddedPlaintext = concatBytes(plaintext, new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey('raw', cek, {name:'AES-GCM'}, false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM', iv: nonce, tagLength:128}, aesKey, paddedPlaintext));
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  const header = concatBytes(salt, recordSize, new Uint8Array([asPublicRaw.length]), asPublicRaw);
  return concatBytes(header, ciphertext);
}

async function sendWebPush(env, subscription, payloadObj){
  const body = await encryptPushPayload(payloadObj, subscription.p256dh, subscription.auth);
  const authHeader = await buildVapidHeader(env, subscription.endpoint);
  const res = await fetch(subscription.endpoint, {
    method:'POST',
    headers:{
      'Content-Type':'application/octet-stream',
      'Content-Encoding':'aes128gcm',
      'TTL':'86400',
      'Urgency':'high',
      'Authorization': authHeader
    },
    body
  });
  return res;
}

async function notifyNewBill(env, invoiceBody, invoiceRow){
  try{
    if(!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;
    const subs = await supa(env, 'push_subscriptions', 'GET', 'select=*').catch(()=>[]);
    if(!subs.length) return;
    const custName = invoiceBody.customer_name || 'Walk-in';
    const amt = parseFloat(invoiceBody.total||0).toFixed(0);
    // Notification kholtaj e bill ni digital copy khule -
    // etle public bill link mokliye chhiye, khali '/' nahi.
    const tok = invoiceRow.public_token || invoiceBody.public_token || '';
    const billUrl = tok ? ('https://bill.eliitoze.in/#' + tok) : '/';
    const payload = {
      title: ' New Bill #' + (invoiceRow.bill_number||''),
      body: custName + ' - Rs.' + amt,
      url: billUrl
    };
    await Promise.all(subs.map(async s=>{
      try{
        const res = await sendWebPush(env, s, payload);
        if(res.status===404 || res.status===410){
          await supa(env,'push_subscriptions','DELETE',`id=eq.${s.id}`).catch(()=>{});
        }
      }catch(e){ console.error('[push] failed for', s.id, e.message); }
    }));
  }catch(e){ console.error('[push] notifyNewBill error:', e.message); }
}

// ---- v8 helpers: password hashing (legacy SHA-256 + PBKDF2) ----
async function pbkdf2Derive(pass, salt, iters){
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2', hash:'SHA-256', salt, iterations: iters}, key, 256));
}
async function pbkdf2Hash(pass){
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2Derive(pass, salt, 100000);
  return 'pbkdf2$100000$' + bytesToB64url(salt) + '$' + bytesToB64url(bits);
}
function safeEq(a, b){
  a = String(a); b = String(b);
  if(a.length !== b.length) return false;
  let r = 0; for(let i=0;i<a.length;i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function verifyPw(pass, stored, legacyHash, legacyOldHash){
  stored = String(stored||'');
  if(stored.startsWith('pbkdf2$')){
    const p = stored.split('$');
    if(p.length !== 4) return false;
    const iters = Math.min(parseInt(p[1])||100000, 100000);
    const bits = await pbkdf2Derive(pass, b64urlToBytes(p[2]), iters);
    return safeEq(bytesToB64url(bits), p[3]);
  }
  return safeEq(stored, legacyHash) || safeEq(stored, legacyOldHash);
}
async function makeHash(env, pass){
  return env.PBKDF2_UPGRADE === '1' ? await pbkdf2Hash(pass) : await hashPassword(pass);
}

// ---- v8: daily backup to Workers KV (gzip JSON, 35 day expiry) ----
const BACKUP_TABLES = [
  ['invoices','id'], ['products','id'], ['customers','id'], ['settings','id'],
  ['daily_register','date'], ['daily_expenses','id'], ['branches','id'],
  ['app_users','id'], ['push_subscriptions','id']
];
async function gzipStr(str){
  const cs = new CompressionStream('gzip');
  const w = cs.writable.getWriter();
  w.write(new TextEncoder().encode(str)); w.close();
  return await new Response(cs.readable).arrayBuffer();
}
async function runBackup(env){
  if(!env.BACKUP_KV) throw new Error('BACKUP_KV binding missing');
  const day = new Date().toISOString().slice(0,10);
  const manifest = { date: day, started: new Date().toISOString(), tables: {} };
  for(const [table, orderCol] of BACKUP_TABLES){
    try{
      let all = [], off = 0;
      for(;;){
        const rows = await supa(env, table, 'GET', 'select=*&order='+orderCol+'&limit=1000&offset='+off);
        all = all.concat(rows);
        if(rows.length < 1000) break;
        off += 1000;
        if(off > 200000) break;
      }
      const gz = await gzipStr(JSON.stringify(all));
      await env.BACKUP_KV.put('bk/'+day+'/'+table+'.json.gz', gz, { expirationTtl: 35*86400 });
      manifest.tables[table] = { rows: all.length, bytes: gz.byteLength };
    }catch(e){
      manifest.tables[table] = { error: String(e.message).slice(0,200) };
    }
  }
  manifest.finished = new Date().toISOString();
  manifest.ok = Object.values(manifest.tables).every(t => !t.error);
  const mj = JSON.stringify(manifest);
  await env.BACKUP_KV.put('bk/'+day+'/_manifest', mj, { expirationTtl: 35*86400 });
  await env.BACKUP_KV.put('bk/latest', mj, { expirationTtl: 35*86400 });
  return manifest;
}

// ---- v8.3: live invoice sync (Durable Object WebSocket hub) ----
function liveNotify(env, ctx, branch){
  try{
    if(!env.LIVE_HUB) return;
    const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName('hub'));
    const p = stub.fetch('https://hub/broadcast', {method:'POST', body: JSON.stringify({branch: branch==null ? null : String(branch), kind:'invoice'})}).catch(()=>{});
    if(ctx && ctx.waitUntil) ctx.waitUntil(p);
  }catch(e){}
}

// ---- PASSKEY_V9: WebAuthn passkey helpers (fingerprint / face login) ----
function pkRpId(env){ return env.PASSKEY_RP_ID || 'eliitoze.github.io'; }
function pkSecret(env){ return String(env.JWT_SECRET||'') + ':passkey-challenge'; }
function pkOriginOk(origin, rpId){
  try{ const u = new URL(origin); return u.protocol==='https:' && (u.hostname===rpId || u.hostname.endsWith('.'+rpId)); }catch(e){ return false; }
}
async function sha256Bytes(bytes){ return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); }
async function pkChallenge(env, purpose, uid){
  const ch = bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));
  const token = await signJWT({typ:purpose, ch, uid: uid==null?null:uid, exp: Date.now()+5*60000}, pkSecret(env));
  return {ch, token};
}
function pkDerToRaw(der){
  let i = 0;
  if(der[i++] !== 0x30) throw new Error('bad signature');
  const l = der[i++]; if(l & 0x80) i += (l & 0x7f);
  if(der[i++] !== 0x02) throw new Error('bad signature');
  const rl = der[i++]; const r = der.slice(i, i+rl); i += rl;
  if(der[i++] !== 0x02) throw new Error('bad signature');
  const sl = der[i++]; const s = der.slice(i, i+sl);
  const fix = (x)=>{ while(x.length>32 && x[0]===0) x = x.slice(1); if(x.length>32) throw new Error('bad signature'); const o = new Uint8Array(32); o.set(x, 32-x.length); return o; };
  return concatBytes(fix(r), fix(s));
}
async function pkCheckClientData(env, clientDataB64, expectedType, expectedChallenge){
  const cdBytes = b64urlToBytes(String(clientDataB64||''));
  const cd = JSON.parse(new TextDecoder().decode(cdBytes));
  if(cd.type !== expectedType) throw new Error('Passkey: wrong type');
  if(cd.challenge !== expectedChallenge) throw new Error('Passkey: challenge mismatch');
  if(!pkOriginOk(cd.origin, pkRpId(env))) throw new Error('Passkey: origin not allowed');
  return cdBytes;
}
async function pkCheckAuthData(env, authData){
  if(authData.length < 37) throw new Error('Passkey: bad authenticatorData');
  const expected = await sha256Bytes(new TextEncoder().encode(pkRpId(env)));
  for(let i=0;i<32;i++) if(authData[i] !== expected[i]) throw new Error('Passkey: rpId mismatch');
  const flags = authData[32];
  if(!(flags & 0x01)) throw new Error('Passkey: user not present');
  if(!(flags & 0x04)) throw new Error('Passkey: biometric/PIN verification missing');
  const counter = ((authData[33]<<24)|(authData[34]<<16)|(authData[35]<<8)|authData[36])>>>0;
  return {flags, counter};
}

function cors(o){
  return {
    'Access-Control-Allow-Origin':o||'*',
    'Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers':'Content-Type,Authorization,X-Owner-Token',
    'Access-Control-Max-Age':'86400'
  };
}
function json(data,status=200,origin='*'){
  return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json',...cors(origin)}});
}
function err(msg,status=400,origin='*'){ return json({error:msg},status,origin); }

async function authUser(request,env){
  try{
    const h=(request.headers.get('Authorization')||'').replace('Bearer ','').trim();
    if(!h) return null;
    if(!env.JWT_SECRET) return null; return await verifyJWT(h,env.JWT_SECRET);
  } catch{ return null; }
}

// ===== OWNER (PIN) UNLOCK — hidden bills / Full Report / Customers reveal =====
function ownerSecret(env){ return String(env.JWT_SECRET||'') + ':owner-unlock'; }
async function ownerOk(request, env, user){
  try{
    const t=(request.headers.get('X-Owner-Token')||'').trim();
    if(!t || !env.JWT_SECRET || !user) return false;
    const p=await verifyJWT(t, ownerSecret(env));
    return !!(p && p.typ==='owner' && String(p.uid)===String(user.id));
  } catch{ return false; }
}
const NUM_COLS=['print_no','serial_no','hidden_no','legacy_code','bill_code'];
function stripExcl(qs){
  // client na 'exclude_from_register' filter kadhi nakho — Worker pote j lagavse
  return String(qs||'').split('&').filter(p=>{
    if(!p) return false;
    let k=p.split('=')[0];
    try{ k=decodeURIComponent(k); }catch(e){}
    return !/^exclude_from_register$/i.test(k.trim());
  }).join('&');
}

export default {
  async fetch(request, env, ctx){
    const origin=env.ALLOWED_ORIGIN||'*';
    const url=new URL(request.url);
    const method=request.method;
    const path=url.pathname;
    const seg=path.split('/').filter(Boolean);

    if(method==='OPTIONS') return new Response(null,{status:204,headers:cors(origin)});

    // -- HEALTH --
    if(path==='/health'){
      try{
        await supa(env,'settings','GET','limit=1');
        return json({status:'ok',db:'connected'},200,origin);
      } catch(e){ return json({status:'error',db:e.message},500,origin); }
    }

    // -- PUBLIC: GET /bill/:token --
    if(seg[0]==='bill'&&seg[1]&&method==='GET'){
      try{
        const token=seg[1];
        const rows=await supa(env,'invoices','GET',
          `public_token=eq.${encodeURIComponent(token)}&select=*`);
        if(!rows.length) return err('Bill not found',404,origin);
        const inv=rows[0];
        const branchId=inv.branch_id||1;
        const [branchSettings, globalSettings] = await Promise.all([
          supa(env,'settings','GET',`branch_id=eq.${branchId}`).catch(()=>[]),
          supa(env,'settings','GET','branch_id=is.null').catch(()=>[])
        ]);
        const sMap={};
        globalSettings.forEach(s=>{ sMap[s.key]=s.value; });
        branchSettings.forEach(s=>{ sMap[s.key]=s.value; });
        if(!sMap.terms){
          const allSettings=await supa(env,'settings','GET','order=id').catch(()=>[]);
          allSettings.forEach(s=>{ if(!sMap[s.key]) sMap[s.key]=s.value; });
        }
        if(inv.customer_id){
          const custs=await supa(env,'customers','GET',
            `id=eq.${inv.customer_id}&select=phone`).catch(()=>[]);
          if(custs[0]) inv.customer_phone=custs[0].phone||'';
        }
        delete inv.hidden_no; delete inv.serial_no; delete inv.exclude_from_register;
        return json({invoice:inv, settings:sMap},200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }

    // -- PUBLIC: GET /branches --
    if(path==='/branches'&&method==='GET'){
      try{
        const rows=await supa(env,'branches','GET','order=sort_order,id');
        return json(rows,200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }

    // -- PUBLIC: GET /push/vapid-public-key --
    if(path==='/push/vapid-public-key'&&method==='GET'){
      if(!env.VAPID_PUBLIC_KEY) return err('VAPID not configured',500,origin);
      return json({key: env.VAPID_PUBLIC_KEY},200,origin);
    }

    // -- LOGIN --
    if(path==='/login'&&method==='POST'){
      try{
        const {username,password}=await request.json();
        if(!username||!password) return err('Username ane password nakho',400,origin);
        const hash=await hashPassword(password);
        const oldBuf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(password+'shopbill_salt'));
        const oldHash=Array.from(new Uint8Array(oldBuf)).map(b=>b.toString(16).padStart(2,'0')).join('');
        const rows=await supa(env,'app_users','GET',`username=eq.${encodeURIComponent(username)}&select=id,username,role,approved,password_hash`);
        if(!rows.length) return err('Username ya password wrong chhe',401,origin);
        const u=rows[0];
        if(!u.approved) return err('Account approved nathi',403,origin);
        if(!(await verifyPw(password,u.password_hash,hash,oldHash))) return err('Username ya password wrong chhe',401,origin);
        if(env.PBKDF2_UPGRADE==='1' && !String(u.password_hash).startsWith('pbkdf2$')){
          try{ await supa(env,'app_users','PATCH','id=eq.'+u.id,{password_hash: await pbkdf2Hash(password)}); }catch(e){ console.error('[login] rehash failed', e.message); }
        }
        const token=await signJWT({id:u.id,username:u.username,role:u.role,exp:Date.now()+7*86400000},env.JWT_SECRET);
        return json({token,username:u.username,role:u.role},200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }

    // -- PASSKEY (public): fingerprint/face login --
    if(path==='/passkey/login-options'&&method==='POST'){
      try{
        const c = await pkChallenge(env, 'pk-login', null);
        return json({challengeToken:c.token, options:{challenge:c.ch, rpId:pkRpId(env), timeout:60000, userVerification:'required', allowCredentials:[]}},200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }
    if(path==='/passkey/login-verify'&&method==='POST'){
      try{
        const b = await request.json();
        const tok = await verifyJWT(b.challengeToken||'', pkSecret(env));
        if(!tok || tok.typ!=='pk-login') return err('Passkey challenge expired - fari try karo',400,origin);
        const rows = await supa(env,'user_passkeys','GET','credential_id=eq.'+encodeURIComponent(String(b.id||''))+'&select=*');
        if(!rows.length) return err('Aa device ni passkey registered nathi',401,origin);
        const pk = rows[0];
        const cdBytes = await pkCheckClientData(env, b.clientDataJSON, 'webauthn.get', tok.ch);
        const authData = b64urlToBytes(String(b.authenticatorData||''));
        const ad = await pkCheckAuthData(env, authData);
        const key = await crypto.subtle.importKey('spki', b64urlToBytes(pk.public_key), {name:'ECDSA',namedCurve:'P-256'}, false, ['verify']);
        const signed = concatBytes(authData, await sha256Bytes(cdBytes));
        const ok = await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, key, pkDerToRaw(b64urlToBytes(String(b.signature||''))), signed);
        if(!ok) return err('Passkey verify fail thayu',401,origin);
        const oldCnt = Number(pk.sign_count||0);
        if((ad.counter>0 || oldCnt>0) && ad.counter <= oldCnt) return err('Passkey counter invalid',401,origin);
        const urows = await supa(env,'app_users','GET','id=eq.'+pk.user_id+'&select=id,username,role,approved');
        if(!urows.length || !urows[0].approved) return err('Account approved nathi',403,origin);
        const u = urows[0];
        await supa(env,'user_passkeys','PATCH','id=eq.'+pk.id,{sign_count:ad.counter,last_used_at:new Date().toISOString()}).catch(()=>{});
        const token = await signJWT({id:u.id,username:u.username,role:u.role,exp:Date.now()+7*86400000},env.JWT_SECRET);
        return json({token,username:u.username,role:u.role},200,origin);
      } catch(e){ return err(e.message,401,origin); }
    }

    // -- LIVE (WebSocket) : JWT Sec-WebSocket-Protocol header ma aave chhe (URL ma nahi) --
    if(path==='/live' && (request.headers.get('Upgrade')||'').toLowerCase()==='websocket'){
      const protos=(request.headers.get('Sec-WebSocket-Protocol')||'').split(',').map(s=>s.trim());
      const tok=protos.find(p=>p && p!=='bearer')||'';
      const lu = (tok && env.JWT_SECRET) ? await verifyJWT(tok, env.JWT_SECRET) : null;
      if(!lu) return new Response('Unauthorized',{status:401});
      if(!env.LIVE_HUB) return new Response('Live not configured',{status:501});
      const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName('hub'));
      const b = url.searchParams.get('b') || '1';
      return stub.fetch(new Request('https://hub/ws?b='+encodeURIComponent(b), request));
    }

    // -- AUTH CHECK --
    const user=await authUser(request,env);
    if(!user) return err('Unauthorized - please login',401,origin);

    // -- OWNER UNLOCK: PIN Worker ma verify (PIN client ne kyarey jato nathi) --
    if(path==='/owner/unlock'&&method==='POST'){
      try{
        const b=await request.json().catch(()=>({}));
        const pin=String(b.pin||'');
        const lk='pinfail/'+String(user.id||user.username||'u');
        let fails=0;
        if(env.BACKUP_KV){ fails=parseInt(await env.BACKUP_KV.get(lk)||'0')||0; }
        if(fails>=5) return json({ok:false,locked:true},200,origin);
        const rows=await supa(env,'settings','GET','key=eq.profit_pin&select=value');
        const pins=rows.map(r=>String(r.value||'').trim()).filter(Boolean);
        if(!pins.length) pins.push('0208');
        const good=/^\d{4,8}$/.test(pin) && pins.includes(pin);
        if(!good){
          if(env.BACKUP_KV) await env.BACKUP_KV.put(lk,String(fails+1),{expirationTtl:900});
          return json({ok:false},200,origin);
        }
        if(env.BACKUP_KV && fails) await env.BACKUP_KV.delete(lk);
        const ttl=60*60;
        const token=await signJWT({typ:'owner',uid:user.id,exp:Date.now()+ttl*1000},ownerSecret(env));
        return json({ok:true,token,ttl},200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }

    // -- BACKUP (master only) --
    if(path==='/backup/status'&&method==='GET'){
      if(user.role!=='master') return err('Permission nathi',403,origin);
      try{ const l = env.BACKUP_KV ? await env.BACKUP_KV.get('bk/latest') : null; return json(l?JSON.parse(l):{none:true},200,origin); }
      catch(e){ return err(e.message,500,origin); }
    }
    if(path==='/backup/run'&&method==='POST'){
      if(user.role!=='master') return err('Permission nathi',403,origin);
      try{ return json(await runBackup(env),200,origin); }
      catch(e){ return err(e.message,500,origin); }
    }

    // -- PUSH SUBSCRIBE / UNSUBSCRIBE --
    if(path==='/push/subscribe'&&method==='POST'){
      try{
        const b=await request.json();
        if(!b.endpoint||!b.keys?.p256dh||!b.keys?.auth) return err('Invalid subscription',400,origin);
        const existing=await supa(env,'push_subscriptions','GET',
          `endpoint=eq.${encodeURIComponent(b.endpoint)}`).catch(()=>[]);
        if(existing.length){
          await supa(env,'push_subscriptions','PATCH',
            `endpoint=eq.${encodeURIComponent(b.endpoint)}`,
            {p256dh:b.keys.p256dh, auth:b.keys.auth, username:user.username, branch_id:b.branch_id||null});
        } else {
          await supa(env,'push_subscriptions','POST','',
            {endpoint:b.endpoint, p256dh:b.keys.p256dh, auth:b.keys.auth,
             username:user.username, branch_id:b.branch_id||null});
        }
        return json({ok:true},200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }
    if(path==='/push/unsubscribe'&&method==='POST'){
      try{
        const b=await request.json();
        if(b.endpoint) await supa(env,'push_subscriptions','DELETE',`endpoint=eq.${encodeURIComponent(b.endpoint)}`).catch(()=>{});
        return json({ok:true},200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }

    // -- RPC passthrough (atomic stock / customer-total helpers) --
    // Sirf aa whitelist ni functions j call thai shake - biji koi DB function nahi.
    if(seg[0]==='rpc' && seg[1] && method==='POST'){
      const ALLOWED_RPC = [
        'increment_stock',
        'decrement_stock',
        'increment_customer_purchase',
        'decrement_customer_purchase'
      ];
      if(!ALLOWED_RPC.includes(seg[1])) return err('RPC not allowed',403,origin);
      try{
        const b = await request.json();
        const out = await supa(env,'rpc/'+seg[1],'POST','',b);
        return json(out,200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }

    // -- BRANCHES --
    if(seg[0]==='branches'){
      const id=seg[1];
      if(method==='GET'&&!id){
        try{
          const rows=await supa(env,'branches','GET','order=sort_order,id');
          return json(rows,200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='POST'){
        try{
          const b=await request.json();
          const rows=await supa(env,'branches','POST','',{name:b.name});
          return json(rows,201,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if((method==='PATCH'||method==='PUT')&&id){
        try{
          const b=await request.json();
          await supa(env,'branches','PATCH',`id=eq.${id}`,{name:b.name});
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='DELETE'&&id){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          await supa(env,'branches','DELETE',`id=eq.${id}`);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- SETTINGS --
    if(seg[0]==='settings'){
      if(method==='GET'){
        try{
          const qs=url.search.slice(1)||'order=id';
          const rows=await supa(env,'settings','GET',qs);
          return json({settings:rows.filter(r=>!(r&&r.key==='profit_pin'))},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='POST'){
        try{
          const body=await request.json();
          const _pinW=(Array.isArray(body)?body:(body.settings||[])).some(s=>s&&s.key==='profit_pin');
          if(_pinW && !(await ownerOk(request,env,user))) return err('Owner PIN jaruri chhe',403,origin);
          if(Array.isArray(body)){
            const bid=parseInt(url.searchParams.get('branch_id')||'1');
            for(const s of body){
              const existing=await supa(env,'settings','GET',
                `key=eq.${encodeURIComponent(s.key)}&branch_id=eq.${bid}`);
              if(existing.length){
                await supa(env,'settings','PATCH',
                  `key=eq.${encodeURIComponent(s.key)}&branch_id=eq.${bid}`,
                  {value:String(s.value),updated_at:new Date().toISOString()});
              } else {
                await supa(env,'settings','POST','',
                  {key:s.key,value:String(s.value),branch_id:bid,
                   updated_at:new Date().toISOString()});
              }
            }
            return json({ok:true},200,origin);
          }
          const settings=body.settings||[];
          const branchId=body.branch_id||1;
          for(const s of settings){
            const existing=await supa(env,'settings','GET',
              `key=eq.${encodeURIComponent(s.key)}&branch_id=eq.${branchId}`);
            if(existing.length){
              await supa(env,'settings','PATCH',
                `key=eq.${encodeURIComponent(s.key)}&branch_id=eq.${branchId}`,
                {value:String(s.value),updated_at:new Date().toISOString()});
            } else {
              await supa(env,'settings','POST','',
                {key:s.key,value:String(s.value),branch_id:branchId,
                 updated_at:new Date().toISOString()});
            }
          }
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if((method==='PATCH'||method==='PUT')&&seg[1]){
        try{
          const b=await request.json();
          const key=seg[1];
          if(key==='profit_pin' && !(await ownerOk(request,env,user))) return err('Owner PIN jaruri chhe',403,origin);
          const bid=url.searchParams.get('branch_id')||'1';
          const existing=await supa(env,'settings','GET',
            `key=eq.${encodeURIComponent(key)}&branch_id=eq.${bid}`);
          if(existing.length){
            await supa(env,'settings','PATCH',
              `key=eq.${encodeURIComponent(key)}&branch_id=eq.${bid}`,
              {value:String(b.value),updated_at:new Date().toISOString()});
          } else {
            await supa(env,'settings','POST','',
              {key,value:String(b.value),branch_id:parseInt(bid),
               updated_at:new Date().toISOString()});
          }
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- PRODUCTS --
    if(seg[0]==='products'){
      const id=seg[1];
      if(method==='GET'&&!id){
        try{
          const qs=url.search.slice(1)||'order=name';
          const rows=await supa(env,'products','GET',qs);
          return json({products:rows,total:rows.length},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='POST'){
        try{
          const b=await request.json();
          const rows=await supa(env,'products','POST','',b);
          return json(rows,201,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if((method==='PATCH'||method==='PUT')&&id){
        try{
          const b=await request.json();
          await supa(env,'products','PATCH',`id=eq.${id}`,b);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='DELETE'&&id){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          await supa(env,'products','DELETE',`id=eq.${id}`);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- CUSTOMERS --
    if(seg[0]==='customers'){
      const id=seg[1];
      if(method==='GET'&&!id){
        try{
          const rows=await supa(env,'customers','GET','order=name');
          return json({customers:rows,total:rows.length},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='POST'){
        try{
          const b=await request.json();
          const rows=await supa(env,'customers','POST','',b);
          return json(rows,201,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if((method==='PATCH'||method==='PUT')&&id){
        try{
          const b=await request.json();
          await supa(env,'customers','PATCH',`id=eq.${id}`,b);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='DELETE'&&id){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          await supa(env,'customers','DELETE',`id=eq.${id}`);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- INVOICES --
    if(seg[0]==='invoices'){
      const id=seg[1];
      if(id && !/^\d+$/.test(id)) return err('Bad id',400,origin);
      const isOwner = await ownerOk(request,env,user);

      // POST /invoices/:id/hide  {hide:true|false}  -> fakt owner (PIN token). Numbering DB function sambhale chhe.
      if(id && seg[2]==='hide' && method==='POST'){
        if(!isOwner) return err('Owner PIN jaruri chhe',403,origin);
        try{
          const hb=await request.json().catch(()=>({}));
          const fn=(hb && hb.hide===false)?'unhide_invoice':'hide_invoice';
          await supa(env,'rpc/'+fn,'POST','',{p_id:parseInt(id)});
          liveNotify(env, ctx, null);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }

      if(method==='GET'&&!id){
        try{
          let qs=url.search.slice(1)||'order=created_at.desc&limit=200';
          // Hidden (exclude) bills: owner token vagar Worker ma j filter — frontend par bharoso nahi
          if(!isOwner){ const q0=stripExcl(qs); qs=(q0?q0+'&':'')+'exclude_from_register=not.is.true'; }
          const rows=await supa(env,'invoices','GET',qs);
          return json({invoices:rows},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='POST'){
        try{
          const b=await request.json();
          const bid=b.branch_id||1;
          // Hide tag: bill number ma 'NS' (North Star) / 'E' (Eliitoze) — fakt server j hidden banave
          const hideTag=String(b.hide_tag||'').trim().toUpperCase();
          delete b.hide_tag;
          NUM_COLS.forEach(k=>{ delete b[k]; });
          const hiddenBill=(parseInt(bid)===4&&hideTag==='NS')||(parseInt(bid)===1&&hideTag==='E');
          b.exclude_from_register=hiddenBill;
          // Atomic counter increment (DB-locked) - race-condition proof, unlike old read-then-write pattern.
          const rpcCnt = await supa(env,'rpc/increment_bill_counter','POST','',
            {p_branch_id:bid, p_requested:b.bill_number||null});
          const billNum = Array.isArray(rpcCnt) ? rpcCnt[0] : rpcCnt;
          b.bill_number = billNum;
          const saved=await supa(env,'invoices','POST','',b);
          for(const item of (b.items||[])){
            if(item.pid){
              // Atomic stock decrement (DB-locked) - replaces old GET-then-PATCH race.
              await supa(env,'rpc/decrement_stock','POST','',
                {p_product_id:item.pid, p_qty:(parseInt(item.qty)||1)}).catch(()=>{});
            }
          }
          if(b.customer_id && !hiddenBill){
            // Atomic total_purchase increment (DB-locked). Hidden bill customer total ma ganay nahi.
            await supa(env,'rpc/increment_customer_purchase','POST','',
              {p_customer_id:b.customer_id, p_amount:parseFloat(b.total||0)}).catch(()=>{});
          }
          const savedRow = Array.isArray(saved)?saved[0]:saved;
          if(!hiddenBill){
            if(ctx?.waitUntil) ctx.waitUntil(notifyNewBill(env, b, savedRow||{bill_number:billNum}));
            else notifyNewBill(env, b, savedRow||{bill_number:billNum}).catch(()=>{});
            liveNotify(env, ctx, bid);
          }
          return json(Array.isArray(saved)?saved:[saved],201,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if((method==='PATCH'||method==='PUT')&&id){
        try{
          const b=await request.json();
          NUM_COLS.forEach(k=>{ delete b[k]; });
          delete b.hide_tag; delete b.exclude_from_register;   // hide/unhide fakt /invoices/:id/hide thi
          if(b.bill_number!==undefined && b.bill_number!==null) b.print_no=b.bill_number;  // print_no = customer ne aapelo number
          if(!isOwner){
            const cur=await supa(env,'invoices','GET',`id=eq.${id}&select=exclude_from_register`);
            if(cur[0]&&cur[0].exclude_from_register) return err('Bill not found',404,origin);
          }
          await supa(env,'invoices','PATCH',`id=eq.${id}`,b);
          liveNotify(env, ctx, null);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='DELETE'&&id){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          if(!isOwner){
            const cur=await supa(env,'invoices','GET',`id=eq.${id}&select=exclude_from_register`);
            if(cur[0]&&cur[0].exclude_from_register) return err('Bill not found',404,origin);
          }
          await supa(env,'invoices','DELETE',`id=eq.${id}`);
          liveNotify(env, ctx, null);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- SALES RETURNS (v8.4) --
    // GET    /sales_returns?...   -> array (Supabase query pass-through)
    // POST   /sales_returns       -> save return + stock wapas vadharo + customer total ghatado
    // DELETE /sales_returns/:id   -> (master) return rad: stock/customer total pachha ulta
    if(seg[0]==='sales_returns'){
      const id=seg[1];
      if(method==='GET'&&!id){
        try{
          const qs=url.search.slice(1)||'order=id.desc&limit=2000';
          const rows=await supa(env,'sales_returns','GET',qs);
          return json(rows,200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='POST'&&!id){
        try{
          const b=await request.json();
          const items=Array.isArray(b.items)?b.items:[];
          if(!items.length) return err('Items required',400,origin);
          const row={
            branch_id: b.branch_id||1,
            customer_id: b.customer_id||null,
            customer_name: b.customer_name||'Walk-in',
            customer_phone: b.customer_phone||null,
            payment_mode: b.payment_mode||'cash',
            items,
            subtotal: parseFloat(b.subtotal||0),
            discount: parseFloat(b.discount||0),
            discount_pct: parseFloat(b.discount_pct||0),
            total: parseFloat(b.total||0),
            profit: parseFloat(b.profit||0),
            note: b.note||null,
            return_date: b.return_date||null,
            return_date_parsed: b.return_date_parsed||null,
            return_time: b.return_time||null
          };
          const saved=await supa(env,'sales_returns','POST','',row);
          for(const item of items){
            if(item.pid){
              await supa(env,'rpc/increment_stock','POST','',
                {p_product_id:item.pid, p_qty:(parseInt(item.qty)||1)}).catch(()=>{});
            }
          }
          if(row.customer_id){
            await supa(env,'rpc/decrement_customer_purchase','POST','',
              {p_customer_id:row.customer_id, p_amount:row.total}).catch(()=>{});
          }
          liveNotify(env, ctx, row.branch_id);
          return json(Array.isArray(saved)?saved:[saved],201,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='DELETE'&&id){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          const rows=await supa(env,'sales_returns','GET',`id=eq.${encodeURIComponent(id)}`);
          if(!rows.length) return err('Return not found',404,origin);
          const r=rows[0];
          const items=Array.isArray(r.items)?r.items:[];
          for(const item of items){
            if(item.pid){
              await supa(env,'rpc/decrement_stock','POST','',
                {p_product_id:item.pid, p_qty:(parseInt(item.qty)||1)}).catch(()=>{});
            }
          }
          if(r.customer_id){
            await supa(env,'rpc/increment_customer_purchase','POST','',
              {p_customer_id:r.customer_id, p_amount:parseFloat(r.total||0)}).catch(()=>{});
          }
          await supa(env,'sales_returns','DELETE',`id=eq.${encodeURIComponent(id)}`);
          liveNotify(env, ctx, r.branch_id);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // ==========================================================
    // -- DAILY REGISTER --
    // GET  /daily?date=YYYY-MM-DD       - e date no record
    // POST /daily                        - navo record create / upsert
    // PATCH /daily/:date                 - update
    // GET  /daily/expenses?date=YYYY-MM-DD - e date na expenses
    // POST /daily/expenses               - expense add
    // DELETE /daily/expenses/:id         - expense delete
    // ==========================================================
    if(seg[0]==='daily'){

      // -- EXPENSES sub-route --
      if(seg[1]==='expenses'){
        const expId = seg[2];

        if(method==='GET'){
          try{
            const date    = url.searchParams.get('date');
            const dateGte = url.searchParams.get('date_gte');
            const dateLte = url.searchParams.get('date_lte');
            if(dateGte && dateLte){
              const rows = await supa(env,'daily_expenses','GET',
                `date=gte.${dateGte}&date=lte.${dateLte}&order=date.asc,created_at.asc`);
              return json(rows,200,origin);
            }
            const qs = date
              ? `date=eq.${date}&order=created_at.asc`
              : 'order=date.desc,created_at.asc&limit=100';
            const rows = await supa(env,'daily_expenses','GET',qs);
            return json(rows,200,origin);
          } catch(e){ return err(e.message,500,origin); }
        }

        if(method==='POST'){
          try{
            const b = await request.json();
            if(!b.date) return err('date required',400,origin);
            const rows = await supa(env,'daily_expenses','POST','',{
              date: b.date,
              expense_cash:  parseFloat(b.expense_cash||0),
              expense_bank:  parseFloat(b.expense_bank||0),
              note: b.note||'',
              type: b.type==='stock' ? 'stock' : 'expense'
            });
            return json(rows,201,origin);
          } catch(e){ return err(e.message,500,origin); }
        }

        if(method==='DELETE'&&expId){
          try{
            await supa(env,'daily_expenses','DELETE',`id=eq.${expId}`);
            return json({ok:true},200,origin);
          } catch(e){ return err(e.message,500,origin); }
        }

        return err('Route not found',404,origin);
      }

      // -- DAILY REGISTER main --
      const dateParam = seg[1]; // PATCH /daily/2026-07-16

      if(method==='GET'){
        try{
          const date    = url.searchParams.get('date');
          const dateGte = url.searchParams.get('date_gte');
          const dateLte = url.searchParams.get('date_lte');
          if(dateGte && dateLte){
            // Range fetch for monthly summary
            const rows = await supa(env,'daily_register','GET',
              `date=gte.${dateGte}&date=lte.${dateLte}&order=date.asc`);
            return json(rows,200,origin);
          }
          if(!date) return err('date required',400,origin);
          const rows = await supa(env,'daily_register','GET',`date=eq.${date}`);
          return json(rows[0]||null,200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }

      if(method==='POST'){
        try{
          const b = await request.json();
          if(!b.date) return err('date required',400,origin);
          // Upsert - already exists to update, nahi to create
          const existing = await supa(env,'daily_register','GET',`date=eq.${b.date}`).catch(()=>[]);
          const data = {
            date:      b.date,
            op_cash:   parseFloat(b.op_cash||0),
            op_bank:   parseFloat(b.op_bank||0),
            bank_sale_main:    parseFloat(b.bank_sale_main||0),
            bank_sale_branch2: parseFloat(b.bank_sale_branch2||0),
            correct_profit_b1: (b.correct_profit_b1==null||b.correct_profit_b1==='') ? null : parseFloat(b.correct_profit_b1),
            correct_profit_b2: (b.correct_profit_b2==null||b.correct_profit_b2==='') ? null : parseFloat(b.correct_profit_b2),
          };
          if(existing.length){
            await supa(env,'daily_register','PATCH',`date=eq.${b.date}`,data);
            return json({ok:true},200,origin);
          } else {
            const rows = await supa(env,'daily_register','POST','',data);
            return json(rows,201,origin);
          }
        } catch(e){ return err(e.message,500,origin); }
      }

      if((method==='PATCH'||method==='PUT')&&dateParam){
        try{
          const b = await request.json();
          const data = {};
          if(b.op_cash   !== undefined) data.op_cash   = parseFloat(b.op_cash);
          if(b.op_bank   !== undefined) data.op_bank   = parseFloat(b.op_bank);
          if(b.bank_sale_main    !== undefined) data.bank_sale_main    = parseFloat(b.bank_sale_main);
          if(b.bank_sale_branch2 !== undefined) data.bank_sale_branch2 = parseFloat(b.bank_sale_branch2);
          await supa(env,'daily_register','PATCH',`date=eq.${dateParam}`,data);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- APP USERS --
    if(seg[0]==='app_users'){
      const id=seg[1];
      if(method==='GET'){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          const rows=await supa(env,'app_users','GET',
            'select=id,username,role,approved,created_at&order=created_at');
          return json(rows,200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='POST'){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          const b=await request.json();
          if(!b.username) return err('username required',400,origin);
          const dup=await supa(env,'app_users','GET','username=eq.'+encodeURIComponent(b.username)+'&select=id');
          if(dup.length) return err('Username already exists',409,origin);
          if(!b.password && !b.password_hash) return err('password required',400,origin);
          const ph=b.password ? await makeHash(env,b.password) : b.password_hash;
          await supa(env,'app_users','POST','',
            {username:b.username,password_hash:ph,role:b.role||'staff',approved:b.approved===true});
          return json({ok:true},201,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='PATCH'&&id){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          const b=await request.json();
          const upd={};
          if(b.approved!==undefined) upd.approved=(b.approved===true);
          if(b.role!==undefined) upd.role=(b.role==='master'||b.role==='manager')?b.role:'staff';
          if(b.password) upd.password_hash=await makeHash(env,b.password); else if(b.password_hash) upd.password_hash=b.password_hash;
          if(!Object.keys(upd).length) return err('Nothing to update',400,origin);
          await supa(env,'app_users','PATCH','id=eq.'+id,upd);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(method==='DELETE'&&id){
        if(user.role!=='master') return err('Permission nathi',403,origin);
        try{
          await supa(env,'app_users','DELETE',`id=eq.${id}`);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- PASSKEY (logged-in user): register / list / delete --
    if(seg[0]==='passkey'){
      if(path==='/passkey/register-options'&&method==='POST'){
        try{
          const rows = await supa(env,'user_passkeys','GET','user_id=eq.'+user.id+'&select=credential_id');
          if(rows.length>=5) return err('Max 5 passkey allowed',400,origin);
          const c = await pkChallenge(env,'pk-reg',user.id);
          return json({challengeToken:c.token, options:{
            challenge:c.ch,
            rp:{name:'ShopBill Pro', id:pkRpId(env)},
            user:{id:bytesToB64url(new TextEncoder().encode('u'+user.id)), name:user.username, displayName:user.username},
            pubKeyCredParams:[{type:'public-key',alg:-7}],
            authenticatorSelection:{authenticatorAttachment:'platform', residentKey:'required', requireResidentKey:true, userVerification:'required'},
            excludeCredentials: rows.map(r=>({type:'public-key', id:r.credential_id})),
            timeout:60000, attestation:'none'
          }},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(path==='/passkey/register-verify'&&method==='POST'){
        try{
          const b = await request.json();
          const tok = await verifyJWT(b.challengeToken||'', pkSecret(env));
          if(!tok || tok.typ!=='pk-reg' || String(tok.uid)!==String(user.id)) return err('Passkey challenge expired - fari try karo',400,origin);
          await pkCheckClientData(env, b.clientDataJSON, 'webauthn.create', tok.ch);
          const authData = b64urlToBytes(String(b.authenticatorData||''));
          const ad = await pkCheckAuthData(env, authData);
          if(!(ad.flags & 0x40)) return err('Passkey: credential data missing',400,origin);
          const idLen = (authData[53]<<8)|authData[54];
          const credId = bytesToB64url(authData.slice(55,55+idLen));
          if(credId !== b.id) return err('Passkey id mismatch',400,origin);
          if(Number(b.publicKeyAlgorithm)!==-7) return err('Only ES256 passkey supported',400,origin);
          await crypto.subtle.importKey('spki', b64urlToBytes(String(b.publicKey||'')), {name:'ECDSA',namedCurve:'P-256'}, false, ['verify']);
          await supa(env,'user_passkeys','POST','',{user_id:user.id, credential_id:credId, public_key:b.publicKey, device_name:String(b.deviceName||'').slice(0,60)||null, sign_count:ad.counter});
          return json({ok:true},201,origin);
        } catch(e){ return err(e.message,400,origin); }
      }
      if(path==='/passkey/list'&&method==='GET'){
        try{
          const rows = await supa(env,'user_passkeys','GET','user_id=eq.'+user.id+'&select=id,device_name,created_at,last_used_at&order=created_at');
          return json(rows,200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
      if(seg[1] && /^\d+$/.test(seg[1]) && method==='DELETE'){
        try{
          await supa(env,'user_passkeys','DELETE','user_id=eq.'+user.id+'&id=eq.'+seg[1]);
          return json({ok:true},200,origin);
        } catch(e){ return err(e.message,500,origin); }
      }
    }

    // -- CHANGE PASSWORD --
    if(path==='/change-password'&&method==='POST'){
      try{
        const {current_password,new_password}=await request.json();
        const rows=await supa(env,'app_users','GET',`id=eq.${user.id}&select=password_hash`);
        if(!rows.length) return err('User not found',404,origin);
        if(!current_password||!new_password||String(new_password).length<4) return err('Password min 4 characters joiye',400,origin);
        const curHash=await hashPassword(current_password);
        const curOld=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(current_password+'shopbill_salt')))).map(x=>x.toString(16).padStart(2,'0')).join('');
        if(!(await verifyPw(current_password,rows[0].password_hash,curHash,curOld))) return err('Current password wrong chhe',400,origin);
        const newHash=await makeHash(env,new_password);
        await supa(env,'app_users','PATCH',`id=eq.${user.id}`,{password_hash:newHash});
        return json({ok:true},200,origin);
      } catch(e){ return err(e.message,500,origin); }
    }

    return err('Route not found: '+path,404,origin);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await supa(env, 'settings', 'GET', 'limit=1');
        console.log('[cron] Supabase keep-alive ping OK -', new Date().toISOString());
      } catch (e) {
        console.error('[cron] Supabase keep-alive ping FAILED -', e.message);
      }
      try {
        const m = await runBackup(env);
        console.log('[cron] backup done ok=' + m.ok, JSON.stringify(m.tables));
      } catch (e) {
        console.error('[cron] backup FAILED -', e.message);
      }
    })());
  }
};

// ---- v8.3: Durable Object — WebSocket hub (hibernation API). Data nathi mokalto, fakt "change thayu" no sanket ----
export class LiveHub {
  constructor(state, env){
    this.state = state;
    try{ this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping','pong')); }catch(e){}
  }
  async fetch(request){
    const url = new URL(request.url);
    if(url.pathname === '/ws'){
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      this.state.acceptWebSocket(server, [url.searchParams.get('b') || '1']);
      return new Response(null, {status:101, webSocket: client, headers: {'Sec-WebSocket-Protocol':'bearer'}});
    }
    if(url.pathname === '/broadcast' && request.method === 'POST'){
      let b = {}; try{ b = await request.json(); }catch(e){}
      const msg = JSON.stringify({t:'change', kind:b.kind||'invoice', b:b.branch||null});
      const targets = b.branch ? this.state.getWebSockets(String(b.branch)) : this.state.getWebSockets();
      for(const ws of targets){ try{ ws.send(msg); }catch(e){} }
      return new Response('ok');
    }
    return new Response('not found', {status:404});
  }
  webSocketMessage(ws, message){}
  webSocketClose(ws, code, reason, wasClean){ try{ ws.close(code); }catch(e){} }
  webSocketError(ws, error){ try{ ws.close(1011); }catch(e){} }
}
