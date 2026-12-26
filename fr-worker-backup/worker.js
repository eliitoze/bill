const SRC = 'https://b.eliitoze.in';
const HEAD = `<script>try{delete window.PushManager}catch(e){}</script>`;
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
  icons:[{src:'/icon-192.png',sizes:'192x192',type:'image/png'},{src:'/icon-512.png',sizes:'512x512',type:'image/png'}]});
const file = (body,type) => new Response(body,{headers:{'Content-Type':type,'Cache-Control':'no-cache'}});
export default { async fetch(req){
  const p = new URL(req.url).pathname;
  if(p==='/manifest.json') return file(MANIFEST,'application/manifest+json');
  if(p==='/service-worker.js'||p==='/sw.js') return file("self.addEventListener('fetch',()=>{});",'text/javascript');
  if(p==='/'||p==='/index.html'){
    const r = await fetch(SRC+'/index.html',{cf:{cacheTtl:60}});
    if(!r.ok) return new Response('Main app load na thayu, fari try karo',{status:502});
    let h = await r.text();
    h = h.replace('<head>',()=>'<head>'+HEAD).replace('<title>','<title>fr · ');
    const i = h.lastIndexOf('</body>');
    return file(h.slice(0,i)+UI+h.slice(i),'text/html; charset=utf-8');
  }
  if(/^\/[\w-]+\.(png|ico)$/.test(p)) return fetch(SRC+p);
  return new Response('Not found',{status:404});
}};
