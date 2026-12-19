import PAGE from './page.html';
import SWJS from './sw.txt';

const enc = new TextEncoder();
const SESSION_MS = 2 * 60 * 60 * 1000;
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function b64u(bytes){ let s=''; for(const b of bytes) s+=String.fromCharCode(b); return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
function unb64u(str){ str=String(str).replace(/-/g,'+').replace(/_/g,'/'); while(str.length%4) str+='='; const bin=atob(str); const o=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) o[i]=bin.charCodeAt(i); return o; }
function cat(){ let n=0; for(const a of arguments) n+=a.length; const o=new Uint8Array(n); let k=0; for(const a of arguments){ o.set(a,k); k+=a.length; } return o; }
async function sha256(bytes){ return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); }
async function hkey(secret){ return crypto.subtle.importKey('raw', enc.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign','verify']); }
async function signTok(payload, secret){ const body=b64u(enc.encode(JSON.stringify(payload))); const key=await hkey(secret); const sig=new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body))); return body+'.'+b64u(sig); }
async function readTok(tok, secret){
  try{
    const parts=String(tok||'').split('.'); if(parts.length!==2||!parts[0]||!parts[1]) return null;
    const key=await hkey(secret);
    const ok=await crypto.subtle.verify('HMAC', key, unb64u(parts[1]), enc.encode(parts[0]));
    if(!ok) return null;
    const p=JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
    if(!p.exp||Date.now()>p.exp) return null;
    return p;
  }catch(e){ return null; }
}

function secH(extra){
  const h={'X-Robots-Tag':'noindex, nofollow','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Cache-Control':'no-store'};
  return Object.assign(h, extra||{});
}
function jres(obj, status){ return new Response(JSON.stringify(obj), {status: status||200, headers: secH({'Content-Type':'application/json'})}); }

async function rpc(env, fn, args){
  const r=await fetch(env.SUPA_URL+'/rest/v1/rpc/'+fn, {method:'POST', headers:{'Content-Type':'application/json','apikey':env.SUPA_ANON,'Authorization':'Bearer '+env.SUPA_ANON}, body: JSON.stringify(args)});
  const t=await r.text();
  if(!r.ok) throw new Error('DB '+r.status+' '+t.slice(0,160));
  return t ? JSON.parse(t) : null;
}

async function authed(request, env){
  const h=request.headers.get('Authorization')||'';
  const p=await readTok(h.replace(/^Bearer\s+/i,''), env.SESSION_SECRET);
  return !!(p && p.typ==='s');
}

/* ---------- PNG icon (indexed, generated on the fly) ---------- */
const CRCT=(function(){ const t=new Uint32Array(256); for(let n=0;n<256;n++){ let c=n; for(let k=0;k<8;k++) c=(c&1)?(0xEDB88320^(c>>>1)):(c>>>1); t[n]=c>>>0; } return t; })();
function crc32(b){ let c=0xFFFFFFFF; for(let i=0;i<b.length;i++) c=CRCT[(c^b[i])&255]^(c>>>8); return (c^0xFFFFFFFF)>>>0; }
function pchunk(type, data){ const t=enc.encode(type); const out=new Uint8Array(12+data.length); const dv=new DataView(out.buffer); dv.setUint32(0,data.length); out.set(t,4); out.set(data,8); dv.setUint32(8+data.length, crc32(cat(t,data))); return out; }
const PALETTE=[[21,17,14],[243,217,139],[216,169,58],[168,116,28],[255,242,194]];
const GEM=[
  [1,[[0.38,0.26],[0.62,0.26],[0.74,0.40],[0.26,0.40]]],
  [4,[[0.40,0.26],[0.50,0.26],[0.44,0.40],[0.36,0.40]]],
  [2,[[0.26,0.40],[0.50,0.40],[0.50,0.76]]],
  [3,[[0.50,0.40],[0.74,0.40],[0.50,0.76]]]
];
const PNGC={};
async function makePng(size){
  if(PNGC[size]) return PNGC[size];
  const W=size, H=size, stride=W+1;
  const raw=new Uint8Array(stride*H);
  for(const g of GEM){
    const idx=g[0]; const pts=g[1].map(function(q){ return [q[0]*W, q[1]*H]; });
    let y0=Infinity, y1=-Infinity; pts.forEach(function(q){ if(q[1]<y0) y0=q[1]; if(q[1]>y1) y1=q[1]; });
    for(let y=Math.max(0,Math.floor(y0)); y<Math.min(H,Math.ceil(y1)); y++){
      const yc=y+0.5; const xs=[];
      for(let i=0;i<pts.length;i++){
        const a=pts[i], b=pts[(i+1)%pts.length];
        if((a[1]<=yc && b[1]>yc) || (b[1]<=yc && a[1]>yc)) xs.push(a[0]+(yc-a[1])*(b[0]-a[0])/(b[1]-a[1]));
      }
      if(xs.length>=2){
        const xa=Math.max(0, Math.round(Math.min.apply(null,xs))), xb=Math.min(W, Math.round(Math.max.apply(null,xs)));
        if(xb>xa) raw.fill(idx, y*stride+1+xa, y*stride+1+xb);
      }
    }
  }
  const cs=new CompressionStream('deflate'); const w=cs.writable.getWriter(); w.write(raw); w.close();
  const z=new Uint8Array(await new Response(cs.readable).arrayBuffer());
  const ihdr=new Uint8Array(13); const dv=new DataView(ihdr.buffer); dv.setUint32(0,W); dv.setUint32(4,H); ihdr[8]=8; ihdr[9]=3; ihdr[10]=0; ihdr[11]=0; ihdr[12]=0;
  const plte=new Uint8Array(PALETTE.length*3); PALETTE.forEach(function(c,i){ plte[i*3]=c[0]; plte[i*3+1]=c[1]; plte[i*3+2]=c[2]; });
  const sig=new Uint8Array([137,80,78,71,13,10,26,10]);
  const png=cat(sig, pchunk('IHDR',ihdr), pchunk('PLTE',plte), pchunk('IDAT',z), pchunk('IEND',new Uint8Array(0)));
  PNGC[size]=png; return png;
}

/* ---------- WebAuthn helpers ---------- */
function derToRaw(der){
  let i=0;
  if(der[i++]!==0x30) throw new Error('bad sig');
  const l=der[i++]; if(l&0x80) i+=(l&0x7f);
  if(der[i++]!==0x02) throw new Error('bad sig');
  const rl=der[i++]; const r=der.slice(i,i+rl); i+=rl;
  if(der[i++]!==0x02) throw new Error('bad sig');
  const sl=der[i++]; const s=der.slice(i,i+sl);
  const fix=function(x){ while(x.length>32 && x[0]===0) x=x.slice(1); if(x.length>32) throw new Error('bad sig'); const o=new Uint8Array(32); o.set(x,32-x.length); return o; };
  return cat(fix(r), fix(s));
}
function checkClient(clientB64, type, ch, url){
  const cdBytes=unb64u(String(clientB64||''));
  const cd=JSON.parse(new TextDecoder().decode(cdBytes));
  if(cd.type!==type) throw new Error('wrong type');
  if(cd.challenge!==ch) throw new Error('challenge mismatch');
  if(cd.origin!=='https://'+url.host) throw new Error('origin not allowed');
  return cdBytes;
}
async function checkAuth(authData, rpId){
  if(authData.length<37) throw new Error('bad authdata');
  const exp=await sha256(enc.encode(rpId));
  for(let i=0;i<32;i++) if(authData[i]!==exp[i]) throw new Error('rpId mismatch');
  const flags=authData[32];
  if(!(flags&0x01)) throw new Error('user not present');
  if(!(flags&0x04)) throw new Error('verification missing');
  const counter=((authData[33]<<24)|(authData[34]<<16)|(authData[35]<<8)|authData[36])>>>0;
  return {flags:flags, counter:counter};
}
async function newChallenge(env, typ){
  const ch=b64u(crypto.getRandomValues(new Uint8Array(32)));
  const token=await signTok({typ:typ, ch:ch, exp:Date.now()+300000}, env.SESSION_SECRET);
  return {ch:ch, token:token};
}

async function apiPost(request, env, url){
  let b={}; try{ b=await request.json(); }catch(e){}
  const p=url.pathname;

  if(p==='/api/login'){
    const pin=String(b.pin||'');
    if(!/^\d{4,8}$/.test(pin)) return jres({ok:false, err:'pin'}, 400);
    const r=await rpc(env, 'report_login', {p_key:env.REPORT_KEY, p_pin:pin});
    if(r && r.ok){
      const token=await signTok({typ:'s', exp:Date.now()+SESSION_MS}, env.SESSION_SECRET);
      return jres({ok:true, token:token, ttl:SESSION_MS});
    }
    return jres({ok:false, locked:(r&&r.locked)||0, left:(r&&r.left)||0, err:(r&&r.err)||'wrong'}, (r&&r.locked)?429:401);
  }

  if(p==='/api/pk/login-options'){
    const c=await newChallenge(env,'pl');
    return jres({challengeToken:c.token, options:{challenge:c.ch, rpId:url.hostname}});
  }

  if(p==='/api/pk/login-verify'){
    try{
      const tok=await readTok(b.challengeToken, env.SESSION_SECRET);
      if(!tok || tok.typ!=='pl') return jres({ok:false, err:'challenge expired'}, 400);
      if(await env.STORE.get('used:'+tok.ch)) return jres({ok:false, err:'replay'}, 400);
      await env.STORE.put('used:'+tok.ch, '1', {expirationTtl:600});
      const id=String(b.id||'');
      const rec=await env.STORE.get('pk:'+id, 'json');
      if(!rec) return jres({ok:false, err:'unknown key'}, 401);
      const cdBytes=checkClient(b.clientDataJSON, 'webauthn.get', tok.ch, url);
      const authData=unb64u(String(b.authenticatorData||''));
      const ad=await checkAuth(authData, url.hostname);
      const key=await crypto.subtle.importKey('spki', unb64u(rec.pub), {name:'ECDSA',namedCurve:'P-256'}, false, ['verify']);
      const signed=cat(authData, await sha256(cdBytes));
      const ok=await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, key, derToRaw(unb64u(String(b.signature||''))), signed);
      if(!ok) return jres({ok:false, err:'verify failed'}, 401);
      const old=Number(rec.cnt||0);
      if((ad.counter>0 || old>0) && ad.counter<=old) return jres({ok:false, err:'counter'}, 401);
      rec.cnt=ad.counter; rec.last=Date.now();
      await env.STORE.put('pk:'+id, JSON.stringify(rec));
      const token=await signTok({typ:'s', exp:Date.now()+SESSION_MS}, env.SESSION_SECRET);
      return jres({ok:true, token:token, ttl:SESSION_MS});
    }catch(e){ return jres({ok:false, err:String(e.message||e).slice(0,80)}, 401); }
  }

  if(p==='/api/pk/register-options'){
    if(!(await authed(request, env))) return jres({error:'unauthorized'}, 401);
    const l=await env.STORE.list({prefix:'pk:'});
    if(l.keys.length>=5) return jres({err:'max 5 devices'}, 400);
    const c=await newChallenge(env,'pr');
    return jres({challengeToken:c.token, options:{
      challenge:c.ch,
      rp:{name:'Eliitoze Report', id:url.hostname},
      user:{id:b64u(enc.encode('report-owner')), name:'owner', displayName:'Eliitoze Report'},
      pubKeyCredParams:[{type:'public-key', alg:-7}],
      authenticatorSelection:{authenticatorAttachment:'platform', residentKey:'required', requireResidentKey:true, userVerification:'required'},
      excludeCredentials:l.keys.map(function(k){ return {type:'public-key', id:k.name.slice(3)}; })
    }});
  }

  if(p==='/api/pk/register-verify'){
    if(!(await authed(request, env))) return jres({error:'unauthorized'}, 401);
    try{
      const tok=await readTok(b.challengeToken, env.SESSION_SECRET);
      if(!tok || tok.typ!=='pr') return jres({ok:false, err:'challenge expired'}, 400);
      checkClient(b.clientDataJSON, 'webauthn.create', tok.ch, url);
      const authData=unb64u(String(b.authenticatorData||''));
      const ad=await checkAuth(authData, url.hostname);
      if(!(ad.flags&0x40)) return jres({ok:false, err:'no credential data'}, 400);
      const idLen=(authData[53]<<8)|authData[54];
      const credId=b64u(authData.slice(55,55+idLen));
      if(credId!==b.id) return jres({ok:false, err:'id mismatch'}, 400);
      if(Number(b.publicKeyAlgorithm)!==-7) return jres({ok:false, err:'ES256 only'}, 400);
      await crypto.subtle.importKey('spki', unb64u(String(b.publicKey||'')), {name:'ECDSA',namedCurve:'P-256'}, false, ['verify']);
      await env.STORE.put('pk:'+credId, JSON.stringify({pub:String(b.publicKey), cnt:ad.counter, name:String(b.deviceName||'').slice(0,60), at:Date.now()}));
      return jres({ok:true}, 201);
    }catch(e){ return jres({ok:false, err:String(e.message||e).slice(0,80)}, 400); }
  }

  return jres({error:'not found'}, 404);
}

async function apiReport(request, env, url){
  if(!(await authed(request, env))) return jres({error:'unauthorized'}, 401);
  const f=url.searchParams.get('from')||'', t=url.searchParams.get('to')||'';
  const re=/^\d{4}-\d{2}-\d{2}$/;
  if(!re.test(f) || !re.test(t)) return jres({error:'bad date'}, 400);
  const d=await rpc(env, 'report_data', {p_key:env.REPORT_KEY, p_from:f, p_to:t});
  return jres(d, 200);
}

export default {
  async fetch(request, env){
    const url=new URL(request.url);
    const p=url.pathname, m=request.method;
    try{
      if(m==='GET'){
        if(p==='/' || p==='/index.html') return new Response(PAGE, {headers:secH({'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':CSP})});
        if(p==='/sw.js') return new Response(SWJS, {headers:secH({'Content-Type':'application/javascript; charset=utf-8','Service-Worker-Allowed':'/'})});
        if(p==='/manifest.webmanifest'){
          const man={name:'Eliitoze Report', short_name:'Report', start_url:'/', scope:'/', display:'standalone', orientation:'portrait', background_color:'#15110e', theme_color:'#15110e', lang:'gu',
            icons:[
              {src:'/icon-192.png', sizes:'192x192', type:'image/png', purpose:'any'},
              {src:'/icon-192.png', sizes:'192x192', type:'image/png', purpose:'maskable'},
              {src:'/icon-512.png', sizes:'512x512', type:'image/png', purpose:'any'},
              {src:'/icon-512.png', sizes:'512x512', type:'image/png', purpose:'maskable'}
            ]};
          return new Response(JSON.stringify(man), {headers:secH({'Content-Type':'application/manifest+json','Cache-Control':'public, max-age=3600'})});
        }
        if(p==='/icon-192.png' || p==='/icon-512.png'){
          const png=await makePng(p==='/icon-192.png' ? 192 : 512);
          return new Response(png, {headers:secH({'Content-Type':'image/png','Cache-Control':'public, max-age=31536000, immutable'})});
        }
        if(p==='/api/report') return await apiReport(request, env, url);
      }
      if(m==='POST' && p.indexOf('/api/')===0) return await apiPost(request, env, url);
      return jres({error:'not found'}, 404);
    }catch(e){
      return jres({error:'server', msg:String(e.message||e).slice(0,160)}, 500);
    }
  }
};