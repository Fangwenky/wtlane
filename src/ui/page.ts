function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;");
}

const CONTROL_TOWER_CSS =
  `:root{--b:#FAFAFA;--c:#FFF;--l:#E4E4E7;--i:#18181B;--m:#71717A;--s:#F4F4F5;--a:#F97316;--g:#10B981;--w:#F59E0B;--r:#EF4444;` +
  `--gb:rgba(16,185,129,.12);--wb:rgba(245,158,11,.14);--rb:rgba(239,68,68,.12);--ab:rgba(249,115,22,.12);--sh:0 1px 2px rgba(24,24,27,.04);--ov:rgba(9,9,11,.42);color-scheme:light}` +
  `@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--b:#09090B;--c:#18181B;--l:#27272A;--i:#F4F4F5;--m:#A1A1AA;--s:#27272A;--sh:0 1px 2px rgba(0,0,0,.35);--ov:rgba(0,0,0,.64);color-scheme:dark}}` +
  `:root[data-theme="dark"]{--b:#09090B;--c:#18181B;--l:#27272A;--i:#F4F4F5;--m:#A1A1AA;--s:#27272A;--sh:0 1px 2px rgba(0,0,0,.35);--ov:rgba(0,0,0,.64);color-scheme:dark}` +
  `*{box-sizing:border-box}[hidden]{display:none!important}html,body{margin:0;background:var(--b);color:var(--i);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}` +
  `button,select,input{font:inherit;color:inherit}.m{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums}` +
  `.ell{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mut{color:var(--m)}` +
  `.sh,.kpi,.rg,.card,.blk,.emp,.cl,.drw,.mdl,.db,.box,.tr{display:flex;flex-direction:column}` +
  `.sel,.btn,.cb,.p,.pc,.rc,.sc{display:inline-flex;align-items:center}` +
  `.kpi,.card,.pnl,.emp,.sel,.btn,.p,.pc,.rc,.cx,.box,.toast{border:1px solid var(--l)}` +
  `.kpi,.card,.pnl,.emp{background:var(--c);border-radius:10px;box-shadow:var(--sh)}` +
  `.row,.ch,.ks,.lsub{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.row{gap:8px}` +
  `.top,.shd,.rh,.ct,.cf,.dh,.btp{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}` +
  `.top{position:sticky;top:0;z-index:20;background:var(--c);border-bottom:1px solid var(--l);padding:12px 24px}` +
  `.logo{display:block;flex:none;color:var(--i)}.wm{font-size:17px;font-weight:700;letter-spacing:-.025em}` +
  `.dot{width:8px;height:8px;border-radius:50%;flex:none}.dg{background:var(--g);box-shadow:0 0 0 3px var(--gb)}.dw{background:var(--w);box-shadow:0 0 0 3px var(--wb)}.di{background:var(--m);opacity:.45}` +
  `.pls{animation:pls 2s infinite}@keyframes pls{0%,100%{opacity:1}50%{opacity:.45}}` +
  `.sel,.btn{height:32px;padding:0 11px;border-radius:7px;background:var(--c);font-size:12.5px;font-weight:500;cursor:pointer;gap:6px;transition:.15s}` +
  `.sel{max-width:210px;padding-right:22px}.btn:hover:not(:disabled),.sel:hover{border-color:var(--m);background:var(--s)}.btn:disabled{opacity:.48;cursor:not-allowed}` +
  `.ba{background:var(--a);border-color:var(--a);color:#FFF}.ba:hover:not(:disabled){background:#EA580C;border-color:#EA580C}` +
  `.bd{background:var(--r);border-color:var(--r);color:#FFF}.bd:hover:not(:disabled){background:#DC2626;border-color:#DC2626}` +
  `.bs{height:28px;padding:0 10px;font-size:12px}.cb{min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--r);color:#FFF;font-size:11px;font-weight:600;justify-content:center}` +
  `.sh{max-width:1320px;margin:0 auto;padding:24px;gap:26px}.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}.kpi{padding:16px 18px;gap:6px}` +
  `.up{font-size:11px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--m)}.kv{font-size:24px;font-weight:700;letter-spacing:-.03em;line-height:1.15}` +
  `.ks,.rp{font-size:12px;color:var(--m)}.rp{word-break:break-all}.shd{margin-bottom:12px}.st{font-size:15px;font-weight:650;margin:0}.ss{font-size:12.5px;color:var(--m)}` +
  `.rg{gap:12px;margin-bottom:24px}.rg:last-child{margin-bottom:0}.rh{padding-bottom:8px;border-bottom:1px solid var(--l)}.rn{font-size:15px;font-weight:700}` +
  `.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(350px,1fr));gap:16px}.card{padding:16px 18px;gap:12px}.ct{align-items:flex-start}` +
  `.slug{font-size:15.5px;font-weight:700;letter-spacing:-.02em;word-break:break-word}.lsub{font-size:11.5px;color:var(--m);margin-top:3px}` +
  `.p{gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--b);color:var(--m);white-space:nowrap}` +
  `.pg{color:var(--g);background:var(--gb);border-color:rgba(16,185,129,.28)}.pw{color:var(--w);background:var(--wb);border-color:rgba(245,158,11,.3)}` +
  `.pr{color:var(--r);background:var(--rb);border-color:rgba(239,68,68,.28)}.pa{color:var(--a);background:var(--ab);border-color:rgba(249,115,22,.3)}` +
  `.sse{padding:5px 10px;font-size:12px;color:var(--i)}.blk{gap:6px}.pc,.rc{gap:6px;padding:4px 8px;border-radius:6px;background:var(--b);font-size:12px}` +
  `.rc{color:var(--i);text-decoration:none;max-width:100%;transition:.15s}.rc:hover{border-color:var(--a);color:var(--a)}` +
  `.sc{padding:3px 8px;border-radius:6px;background:var(--s);font-size:11.5px;max-width:100%}.cf{margin-top:auto;padding-top:10px;border-top:1px solid var(--l)}` +
  `.pnl{overflow:hidden}.tw{overflow-x:auto}.tbl{width:100%;border-collapse:collapse;font-size:12.5px}` +
  `.tbl th{text-align:left;padding:10px 14px;border-bottom:1px solid var(--l);background:var(--b);white-space:nowrap}` +
  `.tbl td{padding:8px 14px;border-bottom:1px solid var(--l);white-space:nowrap}.tbl tr:last-child td{border-bottom:none}.tp{max-width:360px}.tn{text-align:right}` +
  `.s2{color:var(--g);font-weight:600}.s3{color:var(--m);font-weight:600}.s4{color:var(--w);font-weight:600}.s5{color:var(--r);font-weight:600}` +
  `.emp{padding:36px 24px;text-align:center;align-items:center;gap:12px}.et{font-size:17px;font-weight:700;margin:0}.ed{font-size:13.5px;color:var(--m);max-width:460px;margin:0}` +
  `.cl{gap:8px;width:100%;max-width:460px;text-align:left}.cx{background:var(--b);border-radius:8px;padding:10px 14px;font-size:12.5px;overflow-x:auto;white-space:nowrap}` +
  `.nt{padding:18px 20px;font-size:13px;color:var(--m);line-height:1.55}` +
  `.bk{position:fixed;inset:0;z-index:40;background:var(--ov);display:flex;align-items:center;justify-content:center;padding:16px}.dww{justify-content:flex-end;padding:0}` +
  `.drw,.mdl{background:var(--c);border:1px solid var(--l)}.drw{width:min(520px,100vw);height:100vh;border-width:0 0 0 1px;box-shadow:-8px 0 24px rgba(0,0,0,.16)}` +
  `.mdl{width:min(480px,100%);max-height:86vh;border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.22)}.dh{padding:15px 18px;border-bottom:1px solid var(--l)}.dt{font-size:15.5px;font-weight:700;margin:0}` +
  `.db{padding:16px 18px;overflow-y:auto;gap:12px;flex:1}.df{padding:13px 18px;border-top:1px solid var(--l);display:flex;justify-content:flex-end;gap:8px}` +
  `.box{border-radius:8px;padding:10px 12px;background:var(--b);gap:5px}.hint{font-size:12px;color:var(--m);padding:6px 8px;border-radius:6px;background:var(--s);word-break:break-word}` +
  `.chk{flex-direction:row;align-items:center;gap:8px;font-size:13px;cursor:pointer}.tr{position:fixed;right:20px;bottom:20px;z-index:60;gap:8px;max-width:360px}` +
  `.toast{background:var(--c);border-left:3px solid var(--a);border-radius:8px;padding:10px 14px;font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.18)}.tok{border-left-color:var(--g)}.ter{border-left-color:var(--r)}` +
  `@media(max-width:960px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:600px){.top{padding:10px 14px}.sh{padding:14px;gap:18px}.kpis,.grid{grid-template-columns:1fr}}`;

const CONTROL_TOWER_SCRIPT = `(()=>{"use strict";
const D=document.documentElement,cm=document.querySelector('meta[name="wtlane-csrf"]'),CSRF=cm?cm.getAttribute("content")||"":"";
if(CSRF)D.dataset.wtlaneCsrfReady="1";
const BO=[1e3,2e3,4e3,8e3,15e3],S={snap:null,repo:"",reqs:[],att:0,es:null,tm:null,stop:null};
const $=i=>document.getElementById(i),on=(i,e,f)=>$(i).addEventListener(e,f),el=(t,c,x,k)=>{const n=document.createElement(t);if(c)n.className=c;if(x!=null)n.textContent=String(x);if(k)n.append(...k);return n;};
const btn=(x,c,f)=>{const b=el("button",c,x);b.type="button";b.addEventListener("click",f);return b;};
const safeUrl=r=>{if(typeof r!=="string"||!r)return false;try{const u=new URL(r);return u.protocol==="http:"||u.protocol==="https:";}catch{return false;}};
const fmtUp=ms=>{if(typeof ms!=="number"||!Number.isFinite(ms)||ms<0)return"Idle";const s=ms/1e3|0,d=s/86400|0,h=(s%86400)/3600|0,m=(s%3600)/60|0,c=s%60;return d?d+"d "+h+"h":h?h+"h "+m+"m":m?m+"m "+c+"s":c+"s";};
const fmtTm=i=>{try{const d=new Date(i);return Number.isNaN(d.getTime())?"--:--:--":d.toTimeString().slice(0,8);}catch{return"--:--:--";}};
const toast=(m,k)=>{const t=el("div","toast"+(k==="ok"?" tok":k==="err"?" ter":""),m);$("tr").appendChild(t);setTimeout(()=>t.remove(),4500);};
const mq=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)"),sysTh=()=>mq&&mq.matches?"dark":"light",getSv=()=>{try{return localStorage.getItem("wtlane-theme");}catch{return null;}};
const setTh=t=>{const v=t==="dark"||t==="light",r=v?t:sysTh();v?D.setAttribute("data-theme",t):D.removeAttribute("data-theme");$("b-th").textContent=r==="dark"?"Light":"Dark";};
const setSse=ok=>{$("s-dot").className="dot "+(ok?"dg pls":"dw");$("s-lbl").textContent=ok?"Live":"Reconnecting";};
async function api(m,p,b){const o={method:m,headers:m==="POST"?{"Content-Type":"application/json","X-Wtlane-Token":CSRF}:{Accept:"application/json"}};if(m==="POST")o.body=JSON.stringify(b||{});const r=await fetch(p,o),d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.message||"HTTP "+r.status);return d;}
const repos=()=>!S.snap||!Array.isArray(S.snap.repos)?[]:S.repo?S.snap.repos.filter(r=>r.repo_common_dir===S.repo):S.snap.repos;
function syncFilter(){const sel=$("rf"),all=S.snap&&Array.isArray(S.snap.repos)?S.snap.repos:[];if(S.repo&&!all.some(r=>r.repo_common_dir===S.repo))S.repo="";const o0=el("option","","All Repositories");o0.value="";sel.replaceChildren(o0,...all.map(r=>{const o=el("option","",r.repo_name+" ("+r.lanes.length+")");o.value=r.repo_common_dir;return o;}));sel.value=S.repo;}
function renderKpis(){const snap=S.snap;if(!snap)return;const lanes=repos().flatMap(r=>r.lanes);let a=0,st=0,o=0,pt=0,rq=0;for(const l of lanes){l.status==="active"?a++:l.status==="stopped"?st++:o++;for(const p of l.ports||[])if(p.listening)pt++;rq+=Number(l.requests_60s||0);}const allO=snap.summary?Number(snap.summary.orphaned_lanes||0):o,totR=S.repo?rq:Number((snap.summary&&snap.summary.total_requests_60s)||rq),px=snap.proxy||{};$("k-a").textContent=String(a);$("k-as").textContent=st+" stopped · "+o+" orphaned";$("k-p").textContent=String(pt);$("k-ps").textContent=lanes.length+" lane"+(lanes.length===1?"":"s")+" probed";$("k-x").textContent=px.backend==="off"?"off":(px.backend||"unknown")+(px.port?" :"+px.port:"");$("k-xs").replaceChildren(el("span","dot "+(px.running?"dg":"di")),el("span","",px.running?"Up "+fmtUp(px.uptime_ms):"Not running"));$("k-r").textContent=px.telemetry_available?String(totR):"—";$("k-rs").textContent=px.telemetry_available?"Rolling 60s window":"Unavailable ("+(px.backend||"off")+")";const gb=$("gcb");gb.hidden=allO<=0;if(allO>0)gb.textContent=String(allO);}
function buildCard(l){const sub=[el("span","","slot "+l.slot)];if(l.branch)sub.push(el("span","","· "+l.branch));if(l.is_current)sub.push(el("span","p pa","Current"));if(l.is_primary)sub.push(el("span","p","Primary"));const kids=[el("div","ct",null,[el("div","",null,[el("div","slug",l.slug),el("div","lsub m",null,sub)]),el("span",l.status==="active"?"p pg":l.status==="stopped"?"p pw":"p pr",String(l.status||"unknown").toUpperCase())])];const tags=[];if(l.config_source)tags.push(el("span","p",l.config_source));if(l.artifact_storage==="state-dir")tags.push(el("span","p pa","Zero-Pollution"));if(l.primary_fuse_protected)tags.push(el("span","p pg","Primary-DB Fuse"));if(tags.length)kids.push(el("div","row",null,tags));const pc=l.ports&&l.ports.length?l.ports.map(p=>el("span","pc m",null,[el("span","dot "+(p.listening?"dg":"di")),el("span","",p.service+":"+p.port),el("span","mut",p.listening&&p.latency_ms!=null?p.latency_ms+"ms":"idle")])):[el("span","ss","No ports allocated")];kids.push(el("div","blk",null,[el("div","up","Ports"),el("div","ch",null,pc)]));if(l.routes&&l.routes.length)kids.push(el("div","blk",null,[el("div","up","Routes"),el("div","ch",null,l.routes.map(r=>{if(safeUrl(r.url)){const u=new URL(r.url),lb=u.host+(u.pathname&&u.pathname!=="/"?u.pathname:"");const a=el("a","rc m ell",lb+" ↗");a.href=r.url;a.target="_blank";a.rel="noopener noreferrer";a.title=r.url;return a;}return el("span","rc m ell",r.hostname+(r.path&&r.path!=="/"?r.path:""));}))]));if(l.states&&l.states.length)kids.push(el("div","blk",null,[el("div","up","Isolated State"),el("div","ch",null,l.states.map(s=>{const t=el("span","sc m ell",s.summary||s.driver+":"+s.name);t.title=s.summary||s.name;return t;}))]));kids.push(el("div","cf",null,[el("span","ss m",(l.requests_60s||0)+" req / 60s"),el("div","row",null,[btn("Doctor","btn bs",()=>void openDoc(l)),btn("Stop Lane","btn bs",()=>openStop(l))])]));return el("article","card",null,kids);}
function renderLanes(){const root=$("lr"),list=repos();if(!list.length){root.replaceChildren(el("div","emp",null,[el("h2","et","No Worktree Lanes Active"),el("p","ed","Create an isolated worktree lane or run a dev server via wtlane to inspect live ports, routes, and traffic."),el("div","cl",null,[el("div","cx m","wtlane wt add ../feat-demo -b feat-demo"),el("div","cx m","wtlane exec -- pnpm dev")])]));return;}root.replaceChildren(...list.map(g=>el("div","rg",null,[el("div","rh",null,[el("div","row",null,[el("span","rn",g.repo_name),el("span","rp m",g.repo_root)]),el("span","p m",g.lanes.length+(g.lanes.length===1?" lane":" lanes"))]),el("div","grid",null,g.lanes.map(buildCard))])));}
function renderTraffic(){const body=$("tb"),cnt=$("tc"),snap=S.snap;if(!(snap&&snap.proxy&&snap.proxy.telemetry_available)){cnt.textContent="Unavailable";body.replaceChildren(el("div","nt",'Live proxy telemetry is unavailable while backend is "'+((snap&&snap.proxy&&snap.proxy.backend)||"off")+'". Switch to built-in proxy mode to inspect sanitized HTTP/WS traffic.'));return;}const ids=new Set(),slugs=new Set();if(S.repo)for(const r of repos())for(const l of r.lanes){ids.add(l.workspace_id);slugs.add(l.slug);}const rows=S.repo?S.reqs.filter(x=>x.workspace_id?ids.has(x.workspace_id):slugs.has(x.slug)):S.reqs;cnt.textContent=rows.length+" recent";if(!rows.length){body.replaceChildren(el("div","nt","No proxied requests yet. Send traffic to any *.localhost lane route to watch live activity."));return;}const th=el("thead",null,null,[el("tr",null,null,["Time","Method","Lane","Path","Status","Duration"].map(h=>el("th","up"+(h==="Duration"?" tn":""),h)))]);const tb=el("tbody",null,null,rows.slice(0,50).map(r=>{const pt=el("td","m tp ell",r.pathname||"/");pt.title=r.pathname||"/";const st=Number(r.status||0);return el("tr",null,null,[el("td","m",fmtTm(r.ts)),el("td",null,null,[el("span","p m"+(r.protocol==="ws"?" pa":""),r.protocol==="ws"?"WS":r.method||"GET")]),el("td","m",r.slug||"unknown"),pt,el("td","m "+(st>=500?"s5":st>=400?"s4":st>=300?"s3":"s2"),String(st)),el("td","m tn",Number(r.duration_ms||0)+"ms")]);}));body.replaceChildren(el("div","tw",null,[el("table","tbl",null,[th,tb])]));}
const renderAll=()=>{syncFilter();renderKpis();renderLanes();renderTraffic();},applySnap=s=>{S.snap=s;S.reqs=Array.isArray(s.recent_requests)?s.recent_requests.slice(0,200):[];renderAll();};
function applyTel(d){if(!d||!Array.isArray(d.records))return;const seen=new Set(),out=[];for(const r of[...d.records,...S.reqs]){const k=[r.ts,r.workspace_id,r.slug,r.method,r.pathname,r.status,r.duration_ms].join("|");if(!seen.has(k)){seen.add(k);out.push(r);}}out.sort((a,b)=>String(b.ts||"").localeCompare(String(a.ts||"")));S.reqs=out.slice(0,200);if(S.snap&&d.counts_60s){const pl=d.counts_60s.per_lane_counts_60s||{};S.snap.summary=Object.assign({},S.snap.summary,{total_requests_60s:Number(d.counts_60s.total_requests_60s||0)});if(S.snap.proxy)S.snap.proxy=Object.assign({},S.snap.proxy,{telemetry_available:true});for(const g of S.snap.repos||[])for(const l of g.lanes||[])l.requests_60s=Number((Object.hasOwn(pl,l.workspace_id)?pl[l.workspace_id]:Object.hasOwn(pl,l.slug)?pl[l.slug]:0)||0);renderKpis();renderLanes();}renderTraffic();}
async function refresh(n){const b=$("b-rf");b.disabled=true;try{applySnap(await api("GET","/api/snapshot"));if(n)toast("Snapshot refreshed","ok");}catch(e){toast("Refresh failed: "+e.message,"err");}finally{b.disabled=false;}}
function sched(){if(S.tm)return;const d=BO[Math.min(S.att++,BO.length-1)];S.tm=setTimeout(()=>{S.tm=null;connectSse();},d);}
function connectSse(){if(S.tm){clearTimeout(S.tm);S.tm=null;}if(S.es){S.es.close();S.es=null;}if(typeof EventSource==="undefined"){setSse(false);return;}const es=new EventSource("/api/events"),ok=()=>{S.att=0;setSse(true);};S.es=es;es.addEventListener("open",ok);es.addEventListener("snapshot",ev=>{ok();try{applySnap(JSON.parse(ev.data));}catch{}});es.addEventListener("telemetry",ev=>{ok();try{applyTel(JSON.parse(ev.data));}catch{}});es.addEventListener("error",()=>{setSse(false);if(S.es===es){es.close();S.es=null;sched();}});}
const hide=()=>{["drw","stp","gcm"].forEach(i=>$(i).hidden=true);S.stop=null;};
async function openDoc(l){$("drw-t").textContent="Doctor · "+l.slug;const b=$("doc-b");b.replaceChildren(el("div","nt","Running read-only diagnostics…"));$("drw").hidden=false;try{const r=await api("POST","/api/lanes/"+encodeURIComponent(l.workspace_id)+"/doctor",{}),sum=r.summary||{};const meta=[el("span","p pg m",(sum.pass||0)+" pass"),el("span","p pw m",(sum.warn||0)+" warn"),el("span","p pr m",(sum.error||0)+" error")];if(r.config_source)meta.push(el("span","p",r.config_source));if(r.cached)meta.push(el("span","p","Cached"));const grp=new Map();for(const c of r.checks||[]){const k=c.category||"general";if(!grp.has(k))grp.set(k,[]);grp.get(k).push(c);}b.replaceChildren(el("div","row",null,meta),...Array.from(grp.entries()).map(([cat,items])=>el("div","blk",null,[el("div","up",cat),...items.map(i=>{const sv=String(i.severity||"pass").toLowerCase(),cs=[el("div","btp",null,[el("span","m",i.id||"check"),el("span",sv==="error"?"p pr":sv==="warn"?"p pw":"p pg",sv.toUpperCase())]),el("div","",i.message||"")];if(i.fix_hint)cs.push(el("div","hint m","Fix: "+i.fix_hint));return el("div","box",null,cs);})])));}catch(e){b.replaceChildren(el("div","nt","Doctor failed: "+e.message));}}
function openStop(l){S.stop=l;$("stp-d").textContent='Stop lane "'+l.slug+'" ('+l.worktree_path+")? Ports and routes will be released.";$("stp-k").checked=false;$("b-st-ok").disabled=false;$("stp").hidden=false;}
async function confirmStop(){const l=S.stop;if(!l)return;const b=$("b-st-ok");b.disabled=true;try{const r=await api("POST","/api/lanes/"+encodeURIComponent(l.workspace_id)+"/down",{keep_state:Boolean($("stp-k").checked)});hide();toast('Lane "'+l.slug+'" '+(r.keep_state?"stopped (state kept)":"torn down"),"ok");await refresh(false);}catch(e){b.disabled=false;toast("Stop failed: "+e.message,"err");}}
async function openGc(){const b=$("gc-b"),c=$("b-gc-ok");c.hidden=true;c.disabled=true;b.replaceChildren(el("div","nt","Scanning repositories for orphaned lanes…"));$("gcm").hidden=false;try{const r=await api("GET","/api/gc/preview"),or=Array.isArray(r.orphans)?r.orphans:[];if(!or.length){b.replaceChildren(el("div","nt","Registry is clean. No orphaned worktrees, databases, or routes found."));return;}b.replaceChildren(el("div","ss","Found "+or.length+" orphaned lane"+(or.length===1?"":"s")+":"),...or.map(o=>{const cs=[el("div","btp",null,[el("span","slug",o.slug),el("span","p pr m","slot "+o.slot)]),el("div","rp m",o.worktree_path)];if(o.reason)cs.push(el("div","ss",o.reason));const tg=[...(o.states||[]).map(s=>s.summary||s.name),...(o.routes||[]).map(rt=>"route:"+rt)];if(tg.length)cs.push(el("div","ss m",tg.join(" · ")));return el("div","box",null,cs);}));c.hidden=false;c.disabled=false;}catch(e){b.replaceChildren(el("div","nt","GC preview failed: "+e.message));}}
async function confirmGc(){const b=$("b-gc-ok");b.disabled=true;try{const r=await api("POST","/api/gc",{}),cl=Number(r.cleaned_count||0),fl=Array.isArray(r.failures)?r.failures.length:0;hide();toast("GC reclaimed "+cl+" orphan"+(cl===1?"":"s")+(fl?" ("+fl+" failed)":""),fl?"err":"ok");await refresh(false);}catch(e){b.disabled=false;toast("GC failed: "+e.message,"err");}}
on("b-th","click",()=>{const n=(D.getAttribute("data-theme")||sysTh())==="dark"?"light":"dark";setTh(n);try{localStorage.setItem("wtlane-theme",n);}catch{}});
on("b-rf","click",()=>void refresh(true));on("b-gc","click",()=>void openGc());on("rf","change",e=>{S.repo=e.target.value||"";renderAll();});
on("b-st-ok","click",()=>void confirmStop());on("b-gc-ok","click",()=>void confirmGc());
["b-dc","b-sc","b-sx","b-gc-c","b-gc-x"].forEach(i=>on(i,"click",hide));["drw","stp","gcm"].forEach(i=>on(i,"click",e=>{if(e.target===$(i))hide();}));
document.addEventListener("keydown",e=>{if(e.key==="Escape")hide();});
setTh(getSv());if(mq&&mq.addEventListener)mq.addEventListener("change",()=>{const c=getSv();if(c!=="dark"&&c!=="light")setTh(null);});
void refresh(false);connectSse();
})();`;

const CONTROL_TOWER_FAVICON =
  "data:image/svg+xml,%3Csvg%20xmlns='http%3A%2F%2Fwww.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%20fill='none'%3E%3Crect%20width='32'%20height='32'%20rx='7'%20fill='%2318181B'/%3E%3Cpath%20d='M4%2016h24M6%2022h4q1.5%200%202.5-1.5l7-9q1-1.5%202.5-1.5h4'%20stroke='%23F4F4F5'%20stroke-width='2.2'%20stroke-linecap='round'/%3E%3Ccircle%20cx='6'%20cy='22'%20r='2.6'%20fill='%23F97316'/%3E%3Ccircle%20cx='26'%20cy='10'%20r='2.6'%20fill='%23F97316'/%3E%3C/svg%3E";

/**
 * Renders the self-contained, zero-dependency Swiss Minimalist wtlane Control Tower
 * single-page web application with per-request CSP nonce and embedded CSRF meta tag.
 */
export function renderControlTowerPage(csrfToken: string, nonce: string): string {
  const safeCsrf = escapeHtmlAttr(csrfToken);
  const safeNonce = escapeHtmlAttr(nonce);

  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="wtlane-csrf" content="${safeCsrf}"><title>wtlane Control Tower</title>` +
    `<link rel="icon" type="image/svg+xml" href="${CONTROL_TOWER_FAVICON}"><style>${CONTROL_TOWER_CSS}</style></head><body>` +
    `<header class="top"><div class="row">` +
    `<svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 84" width="32" height="21" fill="none" role="img" aria-label="wtlane logo">` +
    `<line x1="17" y1="42" x2="111" y2="42" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>` +
    `<path d="M 21.5 66 H 38.5 Q 46 66 50.5 60 L 77.5 24 Q 82 18 89.5 18 H 106.5" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="21.5" cy="66" r="7.5" fill="#F97316"/><circle cx="106.5" cy="18" r="7.5" fill="#F97316"/></svg>` +
    `<span class="wm">wtlane</span><span class="p up">Control Tower</span></div>` +
    `<div class="row"><span class="p sse" role="status"><span id="s-dot" class="dot dw"></span><span id="s-lbl">Reconnecting</span></span>` +
    `<select id="rf" class="sel" aria-label="Filter by repository"><option value="">All Repositories</option></select>` +
    `<button id="b-gc" class="btn" type="button">GC Cleanup<span id="gcb" class="cb m" hidden>0</span></button>` +
    `<button id="b-rf" class="btn" type="button">Refresh</button>` +
    `<button id="b-th" class="btn" type="button" aria-label="Toggle theme">Dark</button></div></header>` +
    `<main id="app" class="sh" data-wtlane-control-tower="ready">` +
    `<section class="kpis" aria-label="Telemetry summary">` +
    `<div class="kpi"><span class="up">Active Lanes</span><span id="k-a" class="kv m ell">0</span><span id="k-as" class="ks ell">0 stopped · 0 orphaned</span></div>` +
    `<div class="kpi"><span class="up">Listening Ports</span><span id="k-p" class="kv m ell">0</span><span id="k-ps" class="ks ell">Live TCP probes</span></div>` +
    `<div class="kpi"><span class="up">Proxy Backend &amp; Uptime</span><span id="k-x" class="kv m ell">—</span><span id="k-xs" class="ks ell">Checking…</span></div>` +
    `<div class="kpi"><span class="up">Requests (60s)</span><span id="k-r" class="kv m ell">0</span><span id="k-rs" class="ks ell">Rolling 60s window</span></div>` +
    `</section><section aria-label="Worktree lanes"><div class="shd"><h2 class="st">Worktree Lanes</h2><span class="ss">Grouped by repository</span></div><div id="lr"></div></section>` +
    `<section aria-label="Live traffic stream"><div class="shd"><h2 class="st">Live Traffic Stream</h2><span id="tc" class="p m">0 recent</span></div><div id="tb" class="pnl"></div></section>` +
    `</main>` +
    `<div id="drw" class="bk dww" hidden><aside class="drw" role="dialog" aria-modal="true" aria-labelledby="drw-t">` +
    `<div class="dh"><h3 id="drw-t" class="dt">Lane Doctor</h3><button id="b-dc" class="btn bs" type="button" aria-label="Close">Close</button></div>` +
    `<div id="doc-b" class="db"></div></aside></div>` +
    `<div id="stp" class="bk" hidden><div class="mdl" role="dialog" aria-modal="true" aria-labelledby="stp-t">` +
    `<div class="dh"><h3 id="stp-t" class="dt">Stop Lane</h3><button id="b-sx" class="btn bs" type="button" aria-label="Close">Close</button></div>` +
    `<div class="db"><div id="stp-d"></div><label class="box chk"><input id="stp-k" type="checkbox"><span>Keep isolated state (<span class="m">--keep-state</span>)</span></label></div>` +
    `<div class="df"><button id="b-sc" class="btn" type="button">Cancel</button><button id="b-st-ok" class="btn bd" type="button">Stop Lane</button></div></div></div>` +
    `<div id="gcm" class="bk" hidden><div class="mdl" role="dialog" aria-modal="true" aria-labelledby="gcm-t">` +
    `<div class="dh"><h3 id="gcm-t" class="dt">GC Cleanup</h3><button id="b-gc-x" class="btn bs" type="button" aria-label="Close">Close</button></div>` +
    `<div id="gc-b" class="db"></div>` +
    `<div class="df"><button id="b-gc-c" class="btn" type="button">Cancel</button><button id="b-gc-ok" class="btn ba" type="button" hidden>Reclaim Orphans</button></div></div></div>` +
    `<div id="tr" class="tr" aria-live="polite"></div>` +
    `<script nonce="${safeNonce}">${CONTROL_TOWER_SCRIPT}</script></body></html>\n`
  );
}
