const SRC = 'https://b.eliitoze.in';
const HEAD = `<script>try{delete window.PushManager}catch(e){}
addEventListener('beforeinstallprompt',e=>{e.preventDefault();window.__frBIP=e;dispatchEvent(new Event('frbip'));});</script>`;
const UI = `<style>
.sidebar,.topbar,#sidebar,.mobile-bottom-nav,#mobileBottomNav,.fab{display:none!important}
.main,.content{margin:0!important;padding-bottom:0!important}
#page-daily input{min-width:0}#page-daily #frFrom,#page-daily #frTo,#page-daily #frFrom~*{width:calc(50vw - 34px)!important;max-width:240px}
#page-daily{padding:0 8px calc(76px + env(safe-area-inset-bottom))!important;max-width:560px;margin:auto}
#page-daily>.fr-off{display:none!important}
#page-daily>.fr-top{position:sticky;top:0;z-index:20;background:var(--bg,#0a0a0f);padding:8px 0;margin:0!important}
#page-daily .card{padding:12px!important;margin-bottom:8px!important}
#page-daily input,#page-daily select{font-size:16px!important;min-height:44px;max-width:100%}
#page-daily button{min-height:40px}
#page-daily .tbl-wrap{overflow:auto;max-height:55vh}
#frTabs{position:fixed;left:0;right:0;bottom:0;z-index:100;display:none;grid-template-columns:repeat(5,1fr);background:var(--s2,#16161f);border-top:1px solid var(--border,#333);padding-bottom:env(safe-area-inset-bottom)}
#frTabs button{background:none;border:0;color:var(--muted,#999);font:600 12px system-ui;padding:14px 0}
#frTabs button.on{color:#fbbf24;box-shadow:inset 0 3px #fbbf24}
</style><nav id="frTabs"></nav><script>
(()=>{
const T=[['day','Balance'],['sale','Sales'],['spend','Spend'],['full','Report'],['month','Month']];
const bar=document.getElementById('frTabs'), page=document.getElementById('page-daily');
let cur='day';
const has=(el,s)=>el.matches(s)||el.querySelector(s);
function tabOf(el){
  if(has(el,'#drBranch1Id')) return 'none';
  if(has(el,'#drDate')) return 'top';
  if(has(el,'#frBody')) return 'full';
  if(has(el,'#drMonthSel')) return 'month';
  if(has(el,'#drExpCash')) return 'spend';
  if(has(el,'#drB1Total')||has(el,'#drBillSumBody')) return 'sale';
  return 'day';
}
function show(id){
  cur=id;
  [...page.children].forEach(el=>{const t=tabOf(el); el.classList.toggle('fr-top',t==='top'); el.classList.toggle('fr-off',t!=='top'&&t!==id);});
  [...bar.children].forEach(b=>b.classList.toggle('on',b.dataset.t===id));
  const d=page.querySelector('#frBody')?.closest('details');
  if(id==='full'&&d) d.open=true;
  scrollTo(0,0);
}
T.forEach(([id,label])=>{const b=document.createElement('button');b.textContent=label;b.dataset.t=id;b.onclick=()=>show(id);bar.appendChild(b);});
show(cur);
setInterval(()=>{
  const app=document.getElementById('mainApp'), on=page.classList.contains('active');
  const pin=document.getElementById('pinModal')?.classList.contains('open');
  const inApp=app&&app.style.display!=='none'&&getComputedStyle(app).display!=='none';
  bar.style.display=inApp&&on?'grid':'none';
  if(inApp&&!on&&!pin&&typeof askPIN==='function') askPIN('daily');
},700);
})();
</script>`;
const MANIFEST = JSON.stringify({id:'/',name:'fr',short_name:'fr',start_url:'/',scope:'/',display:'standalone',background_color:'#0a0a0f',theme_color:'#0a0a0f',
  icons:[{src:'/icon-192.png',sizes:'192x192',type:'image/png'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any'},
    {src:'/icon-512-maskable.png',sizes:'512x512',type:'image/png',purpose:'maskable'}]});

function frClient(){
  const cache=window.__frInv||(window.__frInv={}); let busy=false;
  const oFind=window.findInvAny;
  window.findInvAny=id=>cache[id]||oFind(id);

  function mk(tag,cls,text){ const e=document.createElement(tag); if(cls) e.className=cls; if(text) e.textContent=text; return e; }
  function confirmBox(inv,hide){
    return new Promise(res=>{
      const bg=mk('div','fr-cbg'), box=mk('div','fr-cbox');
      const act=hide?'Exclude':'Remove Exclude';
      const no=mk('button','','Cancel'), yes=mk('button',hide?'fr-x':'fr-r',act);
      const row=mk('div','fr-crow'); row.append(no,yes);
      box.append(mk('b','',act+'?'), mk('p','','Serial '+billSerialPlain(inv)+' (Print '+billPrintPlain(inv)+') · '+(inv.customer_name||'')+' · ₹'+Math.round(parseFloat(inv.total||0))),
        mk('p','',hide?'આ bill Daily Register અને reports માંથી બાદ થશે. Bill delete નહીં થાય.':'આ bill પાછું Daily Register અને reports માં ગણાશે.'), row);
      bg.append(box); document.body.append(bg);
      no.onclick=()=>{ bg.remove(); res(false); };
      yes.onclick=()=>{ bg.remove(); res(true); };
    });
  }
  async function run(id,hide){
    if(busy) return;
    if(!ownerOk()){ askPIN((hide?'hide:':'incl:')+id); return; }
    busy=true;
    const modal=document.getElementById('billDetailModal');
    const reopen=modal.style.display==='flex' && window._currentDetailInv && window._currentDetailInv.id===id;
    try{
      await api('invoices/'+id+'/hide','POST',{hide},{'X-Owner-Token':S.ownerTok});
      const inv=findInvAny(id); if(inv) inv.exclude_from_register=hide;
      if(hide){
        S.invoices=S.invoices.filter(x=>x.id!==id);
        if(S.reportInvoices) S.reportInvoices=S.reportInvoices.filter(x=>x.id!==id);
        saveOffline();
      }
      await refreshDashInvoices().catch(()=>{});
      await loadDailyRegister();
      await drFullReport();
      if(document.getElementById('drBillSumBody').childElementCount) drBillSumLoad();
      if(reopen) openBillDetail(id);
    }catch(e){ alert('ન થયું: '+e.message); }
    finally{ busy=false; }
  }
  async function start(id){
    const inv=findInvAny(id); if(!inv) return;
    const hide=!inv.exclude_from_register;
    if(await confirmBox(inv,hide)) run(id,hide);
  }
  // PIN pachhi main app aa be function bolave chhe (confirm pehla thai gayu hoy chhe)
  window.toggleExcludeRegister=id=>run(id,true);
  window.drIncludeBill=id=>run(id,false);

  function controls(id,ex){
    const d=mk('div','fr-act');
    if(ex) d.append(mk('span','fr-lbl','Excluded'));
    const b=mk('button',ex?'fr-r':'fr-x',ex?'Remove Exclude':'Exclude');
    b.type='button';
    b.onclick=e=>{ e.stopPropagation(); start(id); };
    d.append(b); return d;
  }
  const body=document.getElementById('frBody');
  function decorate(){
    body.querySelectorAll('tr[data-fr-id]:not([data-fr-done])').forEach(tr=>{
      tr.dataset.frDone='1';
      const id=Number(tr.dataset.frId), td=tr.cells[0];
      td.querySelectorAll('button').forEach(b=>b.remove());
      td.append(controls(id,tr.dataset.frEx==='1'));
      tr.style.cursor='pointer';
      tr.onclick=()=>openBillDetail(id);
    });
  }
  new MutationObserver(decorate).observe(body,{childList:true,subtree:true});

  const oOpen=window.openBillDetail;
  window.openBillDetail=function(id){
    oOpen(id);
    const inv=findInvAny(id); if(!inv) return;
    document.getElementById('billDetailEditBtn').style.display='none';
    document.getElementById('billDetailBody').prepend(controls(id,!!inv.exclude_from_register));
  };

  const ib=mk('button','','⬇ Install app'); ib.id='frInstall'; ib.type='button'; document.body.append(ib);
  const standalone=()=>matchMedia('(display-mode: standalone)').matches;
  const flag=v=>{ try{ if(v===undefined) return localStorage.getItem('fr_installed'); v?localStorage.setItem('fr_installed','1'):localStorage.removeItem('fr_installed'); }catch(e){} };
  const sync=()=>{ if(window.__frBIP) flag(false); ib.style.display=(standalone()||flag())?'none':'block'; };
  addEventListener('frbip',sync);
  addEventListener('appinstalled',()=>{ window.__frBIP=null; flag(true); ib.style.display='none'; });
  function help(){
    const bg=mk('div','fr-cbg'), box=mk('div','fr-cbox'), ok=mk('button','','OK');
    const row=mk('div','fr-crow'); row.append(ok);
    box.append(mk('b','','Install app'),
      mk('p','','1. આ link Chrome માં ખોલો (WhatsApp ની અંદરના browser માં નહીં).'),
      mk('p','','2. ઉપર જમણે ⋮ દબાવો.'),
      mk('p','','3. "Add to Home screen" અથવા "Install app" પસંદ કરો, પછી Install.'),
      mk('p','','પહેલેથી install હોય તો ફોનના app list માં "fr" શોધો.'), row);
    bg.append(box); document.body.append(bg); ok.onclick=()=>bg.remove();
  }
  ib.onclick=async()=>{ const p=window.__frBIP; if(!p){ help(); return; } window.__frBIP=null; p.prompt(); await p.userChoice; };
  sync();
}
function frSW(){
  const C='fr-v1';
  self.addEventListener('install',()=>self.skipWaiting());
  self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith('fr-')&&x!==C).map(x=>caches.delete(x))))));
  self.addEventListener('fetch',e=>{
    const req=e.request, url=new URL(req.url);
    // API calls (bija origin) ane POST: SW adtu nathi, hammesha network
    if(req.method!=='GET'||url.origin!==self.location.origin) return;
    const page=url.pathname==='/'||url.pathname==='/index.html';
    const key=page?'/':url.pathname;
    e.respondWith(fetch(req.url,{cache:'no-store'}).then(res=>{
      if(res.ok){ const copy=res.clone(); e.waitUntil(caches.open(C).then(c=>c.put(key,copy))); }
      return res;
    }).catch(()=>caches.match(key).then(r=>r||Response.error())));
  });
}
const CSS2 = `<style>
.fr-act{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:5px}
.fr-act button,.fr-crow button{border-radius:8px;border:1px solid var(--border,#444);background:none;color:var(--text,#eee);font-weight:700;font-size:12px;padding:6px 10px;cursor:pointer}
button.fr-x{color:#f87171!important;border-color:rgba(248,113,113,.4)!important}
button.fr-r{color:#34d399!important;border-color:rgba(52,211,153,.4)!important}
.fr-lbl{font-size:11px;font-weight:700;color:#f87171;background:rgba(239,68,68,.15);padding:3px 8px;border-radius:6px}
.fr-cbg{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.65);display:flex;align-items:center;justify-content:center;padding:20px}
.fr-cbox{background:var(--s1,#111118);color:var(--text,#eee);border:1px solid var(--border,#333);border-radius:14px;padding:18px;max-width:340px;width:100%}
.fr-cbox p{font-size:13px;margin:8px 0}
.fr-crow{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
#frInstall{display:none;position:fixed;right:12px;bottom:calc(70px + env(safe-area-inset-bottom));z-index:99999;background:#fbbf24;color:#000;border:0;border-radius:24px;padding:12px 18px;font-weight:700;font-size:14px}
</style>
`;
// Full Report ni row par bill id mukva mate
const ROW_A = '<tr style="${ex?', ROW_B = '<tr data-fr-id="${inv.id}" data-fr-ex="${ex?1:0}" style="${ex?';
// Full Report na bill object (excluded sahit) client ne aapva mate
const INV_A = 'rows.push({inv, k, bn,', INV_B = '(window.__frInv||(window.__frInv={}))[inv.id]=inv; rows.push({inv, k, bn,';
const file = (body,type) => new Response(body,{headers:{'Content-Type':type,'Cache-Control':'no-cache'}});
export default { async fetch(req){
  const p = new URL(req.url).pathname;
  if(p==='/manifest.json') return file(MANIFEST,'application/manifest+json');
  if(p==='/service-worker.js'||p==='/sw.js') return file('('+frSW.toString()+')();','text/javascript');
  if(p==='/'||p==='/index.html'){
    const r = await fetch(SRC+'/index.html',{cf:{cacheTtl:60}});
    if(!r.ok) return new Response('Main app load na thayu, fari try karo',{status:502});
    let h = await r.text();
    h = h.replace(ROW_A,()=>ROW_B).replace(INV_A,()=>INV_B).replace('<head>',()=>'<head>'+HEAD).replace('<title>','<title>fr · ');
    const i = h.lastIndexOf('</body>');
    return file(h.slice(0,i)+UI+CSS2+'<script>('+frClient.toString()+')();</script>'+h.slice(i),'text/html; charset=utf-8');
  }
  if(p==='/icon-512.png') return fetch(SRC+'/icon-512-maskable.png');   // repo ma icon-512.png nathi
  if(/^\/[\w-]+\.(png|ico)$/.test(p)) return fetch(SRC+p);
  return new Response('Not found',{status:404});
}};
