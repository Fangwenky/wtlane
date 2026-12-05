function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;");
}

const CONTROL_TOWER_CSS =
  `:root{color-scheme:light dark;--fs:system-ui,-apple-system,sans-serif;` +
  `--b:light-dark(#FAFAFA,#09090B);--l:light-dark(#E4E4E7,#232326);--l2:light-dark(#D4D4D8,#34343A);` +
  `--t:light-dark(#18181B,#EDEDEF);--t2:light-dark(#52525B,#A1A1AA);--t3:light-dark(#71717A,#8B8B94);` +
  `--at:light-dark(#C2410C,#FB923C);--gb:light-dark(#10B9811a,#10B98124);--et:light-dark(#B91C1C,#F87171);--eg:light-dark(#EF444412,#EF44441a);` +
  `--h1:0 1px 2px light-dark(#18181B0a,#0000),inset 0 1px 0 light-dark(#fff0,#ffffff08)}` +
  `:root[data-theme="light"]{color-scheme:light}:root[data-theme="dark"]{color-scheme:dark}` +
  `*{box-sizing:border-box}[hidden]{display:none!important}html,body{margin:0;background:var(--b);color:var(--t);font:13px/1.5 var(--fs);-webkit-font-smoothing:antialiased}` +
  `button,select,input{font:inherit;color:inherit}:focus-visible{outline:2px solid #F9731673;outline-offset:2px;border-radius:6px}` +
  `.fc,.sh,.kp,.cd,.ep,.dr,.md,.lw,.mb,.bx,.tr{display:flex;flex-direction:column}.fr,.ks,.bk,.mh,.mf,.tbs{display:flex}.fr,.ks,.bk{align-items:center}` +
  `.fb{display:flex;align-items:center;justify-content:space-between}.fi,.bt,.pl,.pc,.tb,.jp{display:inline-flex;align-items:center}` +
  `.bd,.pn,.cd,.bt,.sl,.pl{border:1px solid var(--l)}.hd,.rh,.tl th,.tl td,.dh,.br{border-bottom:1px solid var(--l)}.cf,.df,.mf,.li+.li{border-top:1px solid var(--l)}` +
  `.pn,.cd,.ts{border-radius:10px}.bx,.l2,.n2,.mi{border-radius:8px}.pl,.jp{border-radius:999px}` +
  `.pn,.cd,.bt,.sl{background:light-dark(#fff,#111113)}.pn,.cd{box-shadow:var(--h1)}.s2{background:light-dark(#fff,#18181B);box-shadow:0 24px 48px -12px light-dark(#18181B38,#000b),0 0 0 1px light-dark(#18181B0a,#ffffff0a)}.sk,.pc,.rd{background:light-dark(#F4F4F5,#0C0C0E)}` +
  `.m,.kv,.pc,.pr,.rt a,.st2,.tb,.lg,.li,.tl td,.cb{font-family:ui-monospace,"JetBrains Mono",Menlo,Consolas,monospace;font-variant-numeric:tabular-nums}` +
  `.m,.pc,.pr,.rt a,.st2,.tb,.lg,.li,.tl,.ks,.em,.br,.jp{font-size:12px}.bt,.sl,.n2,.ck,.ts{font-size:12.5px}.xs{font-size:11.5px}` +
  `.w6,.wm,.st,.sg,.kv,.cb,.b{font-weight:600}.t2,.g,.pl,.st2,.ck,.nt{color:var(--t2)}` +
  `.t3,.cp,.ks,.sb,.rt a span,.em,.tl th,.tb,.df,.dm,.tm,.rd,.ep,.mr,.cy{color:var(--t3)}` +
  `.er,.ne,.p3{color:var(--et)}.ok,.fz,.p4{color:light-dark(#047857,#34D399)}.wn,.p2,.br,.cb{color:light-dark(#B45309,#FBBF24)}` +
  `.bt,.pl,.pc,.tl,.tb,.sb{white-space:nowrap}.bt,.sl,.tb,.jp,.ck,.tl tbody tr,.mr,.cy{cursor:pointer}` +
  `.f10,.fr,.fb,.kp,.el,.kvg>*,.tbs,.lw{min-width:0}.el{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
  `.ep,.lg,.lw,.mb,.f10{flex:1}.cp,.tl th{font-size:10.5px;font-weight:500;letter-spacing:.06em;text-transform:uppercase}` +
  `.dt{width:7px;height:7px;border-radius:50%;flex:none;display:inline-block}` +
  `.d0{background:#10B981;outline:3px solid var(--gb)}.d1{background:#F59E0B;outline:3px solid #F59E0B1a}.d2{background:#EF4444;outline:3px solid var(--eg)}` +
  `.d3{background:#A1A1AA;opacity:.55}.d4{border:1.5px solid #A1A1AA}.d5{border:1.5px dashed var(--t3)}` +
  `.ps{animation:pl 2.4s infinite}@keyframes pl{50%{opacity:.4}}@keyframes fd{from{opacity:0}}` +
  `@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}` +
  `.g6,.bt,.pc,.ks,.jp,.cs{gap:6px}.g8,.mf,.tr,.pr{gap:8px}.g10,.hd,.li,.n2,.ts{gap:10px}.g12,.gr,.mb,.mh{gap:12px}` +
  `.bt,.sl{height:30px;border-radius:7px}.bt{padding:0 10px;font-weight:500}.sl{max-width:210px;padding:0 8px}` +
  `.bt:hover,.cy:hover,.tl tbody tr:hover,.ln:hover,.tg[aria-pressed="true"]{background:light-dark(#F4F4F5,#1C1C1F)}` +
  `.bt:hover,.cd:hover{border-color:var(--l2)}.bt:disabled{opacity:.48;pointer-events:none}` +
  `.ib,.ev,.mi,.ep,.bk{justify-content:center}.ib{width:30px;padding:0;color:var(--t2);font-size:14px}` +
  `.g,.mr,.cy,.tb,.p1,.p2,.p3,.p4{border:0}.g,.mr,.cy,.tb{background:none}.g,.sc,.jp{height:28px}.g{padding:0 8px}.sc{padding:0 9px}` +
  `.g:hover,.cy:hover,.tb:hover,.tb[aria-selected="true"],.tg[aria-pressed="true"],.mr:hover{color:var(--t)}` +
  `.gd:hover,.gd:focus-visible{background:var(--eg);color:var(--et)}` +
  `.bt[aria-disabled="true"]{opacity:.4;cursor:not-allowed}.bt[aria-disabled="true"]:hover{background:none;color:var(--t2)}` +
  `.pi{background:var(--t);border-color:var(--t);color:var(--b)}.pi:hover{background:var(--t);opacity:.88}` +
  `.dg{background:#DC2626;border-color:#DC2626;color:#fff}.dg:hover{background:#B91C1C;border-color:#B91C1C}` +
  `.cb{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#F59E0B1a;font-size:11px;line-height:18px;text-align:center}` +
  `.pl{gap:5px;height:20px;padding:0 7px;font-size:11px;font-weight:500}` +
  `.p1{background:light-dark(#F973161a,#F9731624);color:var(--at)}.p2,.br,.nw{background:#F59E0B1a}.p3,.ne,.ln.e{background:var(--eg)}.p4{background:var(--gb)}` +
  `.hd{position:sticky;top:0;z-index:20;height:56px;padding:0 24px;background:color-mix(in srgb,var(--b) 82%,#0000);backdrop-filter:blur(10px)}` +
  `.lo{display:block;flex:none;color:var(--t)}.wm{font-size:15px}.vr{width:1px;height:18px;background:var(--l);margin:0 4px}` +
  `.sh{max-width:1280px;margin:0 auto;padding:24px;gap:28px}.ks4,.gr,.kvg,.pr,.li,.ln.hts{display:grid}` +
  `.ks4{grid-template-columns:repeat(4,1fr)}.kp{padding:14px 18px;gap:4px}.kp+.kp{border-left:1px solid var(--l)}` +
  `.kv{font-size:22px;line-height:1.2}.kv small{font-size:14px;font-weight:500;color:var(--t3);margin-left:2px}` +
  `.sd,.rh{margin-bottom:12px}.st,.sg{font-size:14px;margin:0}.rg{margin-bottom:24px}.rg:last-child{margin-bottom:0}.rh{padding-bottom:8px}` +
  `.gr{grid-template-columns:repeat(auto-fill,minmax(360px,1fr))}.cd.cu{box-shadow:inset 2px 0 0 #F97316,var(--h1)}` +
  `.ch{padding:14px 16px 10px}.ma{margin-left:auto;flex:none}.sb{margin-top:3px;padding-left:15px;overflow:hidden}` +
  `.kvg{grid-template-columns:48px 1fr;gap:9px 12px;padding:4px 16px 14px;align-items:start}.kvg>.cp,.st2,.em{line-height:22px}` +
  `.cs{display:flex;flex-wrap:wrap}.pc,.pr,.rt,.cy{height:22px}.pc{padding:0 7px;border-radius:6px;border:1px solid #0000}` +
  `.pc.ex{background:none;border:1px dashed var(--l2);color:var(--t2);cursor:help}.pc.ex b{font:600 9.5px var(--fs);color:var(--t3)}` +
  `.pr{grid-template-columns:10px 1fr auto auto;align-items:center}.mr{padding:0;text-align:left;height:20px}` +
  `.rt{gap:4px}.rt a{color:var(--t);text-decoration:none}.rt a:hover{color:var(--at);text-decoration:underline}` +
  `.cy{padding:0 5px;border-radius:5px;opacity:0}.rt:hover .cy,.cy:focus-visible,.cy.ok{opacity:1}` +
  `.st2{word-break:break-word}.cf{margin-top:auto;gap:4px;padding:8px 10px;flex-wrap:wrap}.cf .fr{gap:2px}.ev{min-width:78px}` +
  `.tw{overflow-x:auto}.tl{width:100%;border-collapse:collapse}.tl th{text-align:left;padding:9px 14px}.tl td{padding:0 14px;height:34px}.tl tr:last-child td{border-bottom:0}` +
  `.tn{text-align:right!important}.tp{max-width:360px}.r5{box-shadow:inset 2px 0 0 #EF4444}` +
  `.ep{padding:28px 24px;text-align:center;align-items:center;gap:10px}.ep b{color:var(--t)}.ep code{padding:6px 10px;border-radius:6px;color:var(--t2)}` +
  `.nt{padding:16px 20px}.bk{position:fixed;inset:0;z-index:40;background:light-dark(#09090B47,#0009);padding:16px;animation:fd .16s}` +
  `.bk.dw{justify-content:flex-end;padding:0}.dr{width:min(680px,100vw);height:100vh;border-left:1px solid var(--l)}.md{width:min(480px,100%);max-height:86vh;border-radius:12px;overflow:hidden}` +
  `.dh{padding:14px 16px 0}.dho{padding-bottom:14px}.d2{margin-top:10px;align-items:flex-end}.tbs{gap:2px;overflow-x:auto}` +
  `.tb{height:34px;padding:0 10px;gap:7px}.tb[aria-selected="true"]{box-shadow:inset 0 -2px 0 #F97316}.br,.df{padding:8px 16px}.br .bt{height:24px}` +
  `.lw{position:relative;min-height:0;background:light-dark(#FAFAFA,#0C0C0E)}.lg{overflow:auto;padding:10px 0 40px;line-height:1.7;color:light-dark(#27272A,#D4D4D8);font-variant-ligatures:none;tab-size:4}` +
  `.ln{padding:0 16px 0 14px;border-left:2px solid #0000;white-space:pre-wrap;word-break:break-word;min-height:1.7em}.ln.hts{grid-template-columns:62px 1fr}` +
  `.tm{user-select:none}.ln.e{border-left-color:#EF4444}.rd{padding:0 4px;border-radius:3px;outline:1px solid var(--l)}.it{font-style:italic}.ul{text-decoration:underline}` +
  `.f0{color:light-dark(#27272A,#8B8B94)}.f1{color:light-dark(#B91C1C,#F87171)}.f2{color:light-dark(#15803D,#4ADE80)}.f3{color:light-dark(#A16207,#FACC15)}` +
  `.f4{color:light-dark(#1D4ED8,#60A5FA)}.f5{color:light-dark(#A21CAF,#E879F9)}.f6{color:light-dark(#0E7490,#22D3EE)}.f7{color:light-dark(#52525B,#D4D4D8)}` +
  `.jp{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);padding:0 12px;border:1px solid var(--l2);color:var(--t)}` +
  `.mb{overflow:auto;padding:14px 18px}.bx,.n2{padding:10px 12px}.bx{background:var(--b);gap:5px}` +
  `.mh{padding:16px 18px 0;align-items:flex-start}.mi{width:30px;height:30px;flex:none}` +
  `.mf{padding:12px 18px;justify-content:flex-end;background:var(--b)}.l2{overflow:hidden}` +
  `.li{grid-template-columns:10px 1fr auto;align-items:center;padding:8px 12px}.n2{line-height:1.5;align-items:flex-start}` +
  `.nw{border:1px solid light-dark(#F59E0B59,#F59E0B4d)}.ne{border:1px solid #EF4444}.ck{gap:9px}.ck input{accent-color:#F97316;width:14px;height:14px;margin:0}` +
  `.tr{position:fixed;right:20px;bottom:20px;z-index:60;max-width:380px}.ts{align-items:flex-start;padding:10px 14px;animation:fd .16s}.ts .dt{margin-top:6px}` +
  `@media(max-width:960px){.ks4{grid-template-columns:repeat(2,1fr)}.kp:nth-child(3){border-left:0}.kp:nth-child(n+3){border-top:1px solid var(--l)}}` +
  `@media(max-width:640px){.hd{padding:0 14px}.sh{padding:14px}.gr{grid-template-columns:1fr}.lv span:last-child,.hs{display:none}}`;

const CONTROL_TOWER_SCRIPT =
  `(()=>{"use strict";` +
  `const D=document,R=D.documentElement,CSRF=D.querySelector('meta[name="wtlane-csrf"]')?.getAttribute("content")||"";` +
  `if(CSRF)R.dataset.wtlaneCsrfReady="1";` +
  `const BO=[1e3,2e3,4e3,8e3,15e3],ML=1e3,enc=encodeURIComponent,ar=v=>Array.isArray(v)?v:[],isS=v=>typeof v=="string",has=Object.hasOwn,` +
  `IV="interactive",EX="wtlane exec -- pnpm dev",RD="[REDACTED]",PM="Reset DB is disabled on the primary lane (Primary-DB Fuse)",TK="wtlane-theme",DK="dark",LT="light",K=" · ",` +
  `ES=typeof EventSource=="function"?EventSource:0,` +
  `RO=/\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)/g,RDX=/\\x1b[P^_][^\\x1b]*\\x1b\\\\/g,RS=/\\x1b\\[([0-9;]*)m/g,RC=/\\x1b\\[[0-?]*[ -\\/]*[@-~]/g,` +
  `raf=typeof requestAnimationFrame=="function"?requestAnimationFrame:f=>setTimeout(f,16),caf=typeof cancelAnimationFrame=="function"?cancelAnimationFrame:clearTimeout,` +
  `S={sn:null,rp:"",rq:[],at:0,es:null,tm:0,ex:new Set(),ls:null,ac:null,L:{ln:null,pid:"",ps:[],es:null,tm:0,at:0,fl:1,ms:0,bf:[],q:[],rid:0,al:0}},` +
  `$=i=>D.getElementById(i),N=n=>isS(n)?$(n):n,ev=(n,e,f)=>n.addEventListener(e,f),on=(i,f,e="click")=>ev($(i),e,f),sa=(n,k,v)=>n.setAttribute(k,v),tn=s=>D.createTextNode(s),` +
  `rc=(n,...a)=>N(n).replaceChildren(...a.filter(Boolean)),tx=(n,v)=>(N(n).textContent=v),hd=(i,v)=>($(i).hidden=!!v),pl=(n,w,s)=>n+" "+w+(n==1?"":s||"s"),bo=x=>BO[Math.min(x.at++,4)],jp=e=>{try{return JSON.parse(e.data);}catch{}},` +
  `el=(t,c,x,a)=>{const n=D.createElement(t);if(c)n.className=c;if(Array.isArray(x))for(const v of x)(v||v===0)&&n.appendChild(isS(v)||typeof v=="number"?tn(""+v):v);else if(x!=null)n.textContent=""+x;if(a)for(const k in a)k.includes("-")?sa(n,k,a[k]):n[k]=a[k];return n;},` +
  `sp=(c,x,a)=>el("span",c,x,a),dv=(c,x,a)=>el("div",c,x,a),dt=c=>sp("dt "+c),t3=x=>sp("t3",x),cp=x=>sp("cp",x),P=(c,x)=>sp("pl"+(c?" "+c:""),x),nt=x=>dv("nt",x),` +
  `bt=(x,c,f,a)=>{const b=el("button",c,x,a);b.type="button";f&&ev(b,"click",e=>f(b,e));return b;},gh=(x,f,c,a)=>bt(x,"bt g"+(c?" "+c:""),f,a),` +
  `ou=r=>{try{const u=new URL(r);return u.protocol=="http:"||u.protocol=="https:"?u:0;}catch{return 0;}},np=p=>p&&p!="/"?p:"",` +
  `fu=ms=>{if(typeof ms!="number"||!Number.isFinite(ms)||ms<0)return"Idle";const s=ms/1e3|0,d=s/86400|0,h=(s%86400)/3600|0,m=(s%3600)/60|0;return d?d+"d "+h+"h":h?h+"h "+m+"m":m?m+"m":(s%60)+"s";},` +
  `ft=i=>{const d=new Date(i);return Number.isNaN(d.getTime())?"--:--:--":d.toTimeString().slice(0,8);},` +
  `to=(m,k)=>{const t=dv("ts fr bd s2",[dt(k=="er"?"d2":k=="wn"?"d1":"d0"),sp(0,m)]);$("tr").appendChild(t);setTimeout(()=>t.remove(),4200);},` +
  `fl=(b,x)=>{if(b._f)return;const o=[...b.childNodes],c=b.className;b.className=c+" ok";b.textContent=x;b._f=setTimeout(()=>{rc(b,...o);b.className=c;b._f=0;},1600);},` +
  `mq=window.matchMedia?.("(prefers-color-scheme: dark)"),sy=()=>mq?.matches?DK:LT,gs=()=>{try{return localStorage.getItem(TK);}catch{return null;}},` +
  `sT=t=>{const v=t==DK||t==LT;v?sa(R,"data-theme",t):R.removeAttribute("data-theme");const l="Theme: "+(v?(t==DK?"Dark":"Light"):"System"),b=$("b-th");b.title=l;sa(b,"aria-label",l);},` +
  `ss=ok=>{$("sd").className="dt "+(ok?"d0 ps":"d1");tx("sl",ok?"Live":"Reconnecting");},` +
  `stS=s=>{let t=(""+(s||"")).replace(RO,"").replace(RDX,"").replace(RC,m=>m.endsWith("m")?m:"").replace(/\\r+$/,"");const cr=t.lastIndexOf("\\r");if(cr!=-1)t=t.slice(cr+1);return t.replace(/[\\x00-\\x08\\x0b-\\x1a\\x1c-\\x1f\\x7f]/g,"");},` +
  `pS=(p,t,c)=>{if(!t)return;t.split(RD).forEach((v,i)=>{i&&p.appendChild(sp("rd",RD));v&&p.appendChild(c?sp(c,v):tn(v));});};` +
  `function renderAnsiLine(raw,o){const cl=stS(raw),ht=!!o?.ts,rw=dv("ln"+(ht?" hts":"")+(o?.stream=="stderr"?" e":"")),tg=ht?sp():rw;if(ht)rw.append(sp("tm",ft(o.ts)),tg);let ix=0,bo=0,dm=0,it=0,ul=0,fg="",m;const gc=()=>((bo?"b ":"")+(dm?"dm ":"")+(it?"it ":"")+(ul?"ul ":"")+fg).trim();RS.lastIndex=0;while((m=RS.exec(cl))){if(m.index>ix)pS(tg,cl.slice(ix,m.index),gc());const cs=(m[1]||"0").split(";").map(x=>+x);for(let i=0;i<cs.length;i++){const c=cs[i];if(!c||c!=c){bo=dm=it=ul=0;fg="";}else c>29&&c<38?fg="f"+(c-30):c>90&&c<98?fg="f"+(c-90):c==90?fg="dm":c==39?fg="":c==1?bo=1:c==2?dm=1:c==3?it=1:c==4?ul=1:c==22?bo=dm=0:c==23?it=0:c==24?ul=0:(c==38||c==48)&&(i+=cs[i+1]==5?2:cs[i+1]==2?4:1);}ix=RS.lastIndex;}if(ix<cl.length)pS(tg,cl.slice(ix),gc());if(!tg.childNodes.length)tg.textContent=" ";return rw;}` +
  `window.__wtlaneRenderAnsiLine=renderAnsiLine;` +
  `const api=async(p,b)=>{const o=b!==undefined?{method:"POST",headers:{"Content-Type":"application/json","X-Wtlane-Token":CSRF},body:JSON.stringify(b)}:{method:"GET",headers:{Accept:"application/json"}};const r=await fetch(p,o),d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.message||"HTTP "+r.status);return d;},` +
  `la=(l,p,b)=>api("/api/lanes/"+enc(l.workspace_id)+p,b),` +
  `rp=()=>S.rp?ar(S.sn?.repos).filter(r=>r.repo_common_dir==S.rp):ar(S.sn?.repos),` +
  `sq=()=>{if(!S.rp)return S.rq;const id=new Set(),sl=new Set();rp().forEach(r=>r.lanes.forEach(l=>{id.add(l.workspace_id);sl.add(l.slug);}));return S.rq.filter(x=>x.workspace_id?id.has(x.workspace_id):sl.has(x.slug));},` +
  `sf=()=>{const s=$("rf"),all=ar(S.sn?.repos);if(S.rp&&!all.some(r=>r.repo_common_dir==S.rp))S.rp="";rc(s,el("option",0,"All repositories",{value:""}),...all.map(r=>el("option",0,r.repo_name+" ("+r.lanes.length+")",{value:r.repo_common_dir})));s.value=S.rp;},` +
  `rk=()=>{const sn=S.sn;if(!sn)return;const px=sn.proxy||{},bk=px.backend||"off";let a=0,st=0,o=0,pr=0,iv=0,ex=0,pt=0,rq=0;for(const r of rp())for(const l of r.lanes){l.status=="active"?a++:l.status=="stopped"?st++:o++;for(const p of l.processes||[])if(p.alive){pr++;if(p.mode==IV)iv++;}for(const p of l.ports||[])if(p.listening){pt++;if(p.unmanaged)ex++;}rq+=+l.requests_60s||0;}const aO=+(sn.summary?.orphaned_lanes??o),tR=S.rp?rq:+(sn.summary?.total_requests_60s||rq),ps=[iv&&iv+" "+IV,ex&&pl(ex,"external port")].filter(Boolean);tx("ka",a);tx("kas",st+" stopped"+K+o+" orphaned");tx("kp",pr);tx("kps",ps.length?ps.join(K):pl(pt,"listening port"));bk=="off"||!px.port?tx("kx",bk):rc("kx",tn(bk),el("small",0,":"+px.port));rc("kxs",dt(px.running?"d0":"d3"),sp(0,px.running?"Up "+fu(px.uptime_ms):"Not running"));tx("kr",px.telemetry_available?tR:"—");const er=sq().filter(r=>+r.status>=500).length;!px.telemetry_available?tx("krs","Unavailable ("+bk+")"):er?rc("krs",sp("er",pl(er,"error")),tn(K+"rolling window")):tx("krs","Rolling 60s window");hd("gcb",aO<=0);if(aO>0)tx("gcb",aO);},` +
  `ST={active:["d0"],stopped:["d1","p2","Stopped"],orphaned:["d2","p3","Orphaned"]},` +
  `ml=(dc,lf,rt)=>dv("li",[dt(dc),lf,sp("t3 xs",rt||"")]),` +
  `mkP=(p,iv)=>({id:p.procId,al:!!p.alive,cd:p.commandDisplay,iv}),` +
  `mp=(p,st)=>{const ii=p.mode==IV,nm=p.commandDisplay||p.procId.slice(0,8),up=p.startedAt?fu(Date.now()-Date.parse(p.startedAt)):"";return st?ml(ii?"d4":"d0",sp("el"+(ii?" t2":""),nm+(ii?K+IV:"")),"pid "+p.pid+(up?K+up:"")):dv("pr",[dt(ii?"d4":"d0"),ii?sp("el t2",[nm+" ",t3("· "+IV+", no logs")]):sp("el",nm),sp("t3 xs","pid "+p.pid),sp("t3 xs",up)],{title:ii?"Interactive (no log capture)":nm+" (pgid "+p.pgid+")"});},` +
  `mc=l=>{const{workspace_id:id,slug:sl,status:st,ports:pt=[],routes:rt=[],states:ss=[],processes:pr=[],is_primary:pm,is_current:cu}=l,al=pr.filter(p=>p.alive),rq=l.requests_60s||0,e5=S.rq.filter(r=>+r.status>=500&&(r.workspace_id?r.workspace_id==id:r.slug==sl)).length,sd=ST[st]||["d2"],hb=[dt(sd[0]),el("h3","sg el",sl),cu&&P("p1","Current"),pm&&P(0,"Primary"),sd[1]&&P(sd[1],sd[2]),sp("m t3 ma",e5?[sp("er",e5+"×5xx"),K+rq+" req/60s"]:rq+" req/60s")],sb=[sp(0,"slot "+l.slot)],ad=(x,c)=>x&&sb.push(sp(0,"·"),sp(c,x));ad(l.branch);ad(l.primary_fuse_protected&&"✓ DB fuse","fz");ad(l.config_source=="repo"?"repo config":l.config_source);ad(l.artifact_storage=="state-dir"&&"zero-pollution");const kv=[cp("Procs")];if(al.length){const ex=S.ex.has(id),pn=(ex?al:al.slice(0,2)).map(p=>mp(p,0));if(al.length>2)pn.push(bt(ex?"Show less":"+"+(al.length-2)+" more","mr xs",()=>{ex?S.ex.delete(id):S.ex.add(id);rl();}));kv.push(dv("fc",pn));}else kv.push(dv("em","No managed processes",{title:EX}));kv.push(cp("Ports"),pt.length?dv("cs",pt.map(p=>{const k=(p.service||"")+":"+p.port;return p.listening?p.unmanaged?sp("pc ex",[dt("d5"),k,el("b",0,"EXT")],{title:"External (unmanaged) — won't be stopped"}):sp("pc",[dt("d0"),k,p.latency_ms!=null&&sp("t3 xs",p.latency_ms+"ms")]):sp("pc t3",[dt("d3"),k,sp(0,"idle")]);})):dv("em","No ports allocated"));if(rt.length)kv.push(cp("Routes"),dv("fc",rt.map(r=>{const u=ou(r.url);if(!u)return dv("rt fr",[sp("m el",r.hostname+np(r.path))]);const a=el("a","el",[u.hostname,u.port&&sp(0,":"+u.port),np(u.pathname)+" ↗"],{href:r.url,target:"_blank",rel:"noopener noreferrer",title:r.url});return dv("rt fr",[a,bt("⧉","cy fi",b=>ct(r.url).then(()=>fl(b,"✓"),cf),{title:"Copy URL","aria-label":"Copy URL"})]);})));if(ss.length){const sn=[];ss.forEach((s,i)=>{i&&sn.push(t3(K));sn.push(s.summary||s.driver+K+s.name);});sn.push(pm?t3(" (primary)"):st=="stopped"&&t3(" (kept)"));kv.push(cp("State"),dv("st2",sn));}return el("article","cd"+(cu?" cu":""),[dv("ch",[dv("fr g8",hb),dv("sb fr g6 xs m",sb)]),dv("kvg",kv),dv("cf fb",[dv("fr",[bt([al.some(p=>p.mode!=IV)&&dt("d0 ps"),"Logs"],"bt sc",b=>oL(l,b)),gh("Copy Env",b=>ce(l,b),"ev",{title:"Copy non-secret ports & routes"}),gh("Doctor",b=>oDc(l,b))]),dv("fr",[ss.length&&(pm?gh("Reset DB",()=>to(PM,"wn"),0,{"aria-disabled":"true",title:PM}):gh("Reset DB",b=>oR(l,b),"gd")),gh("Stop Lane",b=>oS(l,b),"gd")])])]);},` +
  `rl=()=>{const ls=rp();if(!ls.length)return rc("lr",dv("pn ep",[el("h2","wm st","No Worktree Lanes Active"),el("p","t2","Create a worktree lane or run a server via wtlane."),dv("fc g8",[el("code","bd sk m","wtlane wt add ../feat-demo -b feat-demo"),el("code","bd sk m",EX)])]));rc("lr",...ls.map(g=>dv("rg",[dv("rh fb",[dv("fr g10",[sp("w6",g.repo_name),sp("m t3 el",g.repo_root)]),t3(pl(g.lanes.length,"lane"))]),dv("gr",g.lanes.map(mc))])));},` +
  `rt=()=>{const sn=S.sn;if(!sn?.proxy?.telemetry_available){tx("tc","Unavailable");return rc("tb",nt('Proxy telemetry unavailable ("'+(sn?.proxy?.backend||"off")+'").'));}const rs=sq();tx("tc",rs.length+" recent");if(!rs.length)return rc("tb",nt("No proxied requests yet."));const tb=el("tbody",rs.slice(0,50).map(r=>{const st=+r.status||0,tr=el("tr",st>=500?"r5":0,[["t3",ft(r.ts)],["t3",r.protocol=="ws"?"WS":r.method||"GET"],[0,r.slug||"unknown"],["tp el",r.pathname||"/",{title:r.pathname||"/"}],[st>=500?"er w6":st>=400?"wn":st>=300?"t3":"ok",st],["tn",(+r.duration_ms||0)+"ms"]].map(([c,x,a])=>el("td",c,x,a)),{title:"Open logs"});ev(tr,"click",()=>{const ln=(S.sn?.lanes||[]).find(x=>(r.workspace_id&&x.workspace_id==r.workspace_id)||x.slug==r.slug);ln&&oL(ln,tr);});return tr;}));rc("tb",dv("tw",[el("table","tl",[el("thead",[el("tr","Time,Method,Lane,Path,Status,Duration".split(",").map(h=>el("th",h=="Duration"?"tn":0,h)))]),tb])]));},` +
  `ra=()=>{sf();rk();rl();rt();},as=s=>{S.sn=s;S.rq=ar(s.recent_requests).slice(0,200);ra();},` +
  `at=d=>{if(!Array.isArray(d?.records))return;const sn=new Set();S.rq=[...d.records,...S.rq].filter(r=>{const k=[r.ts,r.workspace_id,r.slug,r.method,r.pathname,r.status,r.duration_ms].join("|");return!sn.has(k)&&sn.add(k);}).sort((a,b)=>(""+(b.ts||"")).localeCompare(""+(a.ts||""))).slice(0,200);if(S.sn&&d.counts_60s){const p=d.counts_60s.per_lane_counts_60s||{};S.sn.summary={...S.sn.summary,total_requests_60s:+d.counts_60s.total_requests_60s||0};if(S.sn.proxy)S.sn.proxy={...S.sn.proxy,telemetry_available:true};(S.sn.repos||[]).forEach(g=>(g.lanes||[]).forEach(l=>{l.requests_60s=+(has(p,l.workspace_id)?p[l.workspace_id]:has(p,l.slug)?p[l.slug]:0)||0;}));rk();rl();}rt();},` +
  `ref=async n=>{const b=$("b-rf");b.disabled=true;try{as(await api("/api/snapshot"));n&&to("Snapshot refreshed","ok");}catch(e){to("Refresh failed: "+e.message,"er");}finally{b.disabled=false;}},` +
  `cs=()=>{clearTimeout(S.tm);S.tm=0;S.es?.close();S.es=null;if(!ES)return ss(0);const es=new ES("/api/events"),ok=()=>{S.at=0;ss(1);};S.es=es;ev(es,"open",ok);ev(es,"snapshot",e=>{ok();const d=jp(e);d&&as(d);});ev(es,"telemetry",e=>{ok();const d=jp(e);d&&at(d);});ev(es,"error",()=>{ss(0);if(S.es==es){es.close();S.es=null;if(!S.tm)S.tm=setTimeout(()=>{S.tm=0;cs();},bo(S));}});},` +
  `ct=s=>navigator.clipboard?.writeText?navigator.clipboard.writeText(s):Promise.reject(new Error("Clipboard unavailable")),cf=()=>to("Copy failed","er"),` +
  `ce=async(l,b)=>{try{const r=await la(l,"/env-snippet");if(!r.snippet)return to("No routes or ports for "+l.slug,"wn");await ct(r.snippet);fl(b,"Copied ✓");}catch(e){to("Copy failed: "+e.message,"er");}},` +
  `xl=()=>{const L=S.L;clearTimeout(L.tm);L.tm=0;L.es?.close();L.es=null;if(L.rid){caf(L.rid);L.rid=0;}L.q=[];},` +
  `hi=()=>{xl();hd("drw",1);hd("mb",1);S.L.ln=null;S.ac=null;try{S.ls?.focus?.();}catch{}S.ls=null;},` +
  `sL=(c,x)=>rc("ls",dt(c),sp(0,x)),` +
  `sF=v=>{const L=S.L;L.fl=v;sa($("bf"),"aria-pressed",""+v);if(v){L.ms=0;hd("jp",1);$("lv").scrollTop=$("lv").scrollHeight;L.es&&L.al&&sL("d0 ps","Live");}else L.es&&L.al&&sL("d3","Paused");},` +
  `sE=(c,ti,ds,cd)=>{hd("lv",1);hd("jp",1);rc("le",c&&dt(c),el("b",0,ti),sp(0,ds),cd&&el("code","bd sk m",cd));hd("le",0);},` +
  `fL=()=>{const L=S.L;L.rid=0;if(!L.q.length)return;const b2=L.q.splice(0),lv=$("lv"),fr=D.createDocumentFragment();b2.forEach(it=>{fr.appendChild(renderAnsiLine(it.line,it));L.bf.push(stS(it.line));});if(L.bf.length>ML)L.bf.splice(0,L.bf.length-ML);hd("le",1);hd("lv",0);lv.appendChild(fr);while(lv.childNodes.length>ML)lv.firstChild.remove();if(L.fl)lv.scrollTop=lv.scrollHeight;else{L.ms+=b2.length;tx("jp","↓ "+pl(L.ms,"new line"));hd("jp",0);}},` +
  `rT=()=>{const L=S.L;rc("lt",...L.ps.map(p=>bt([dt(p.iv?"d4":p.al?"d0":"d3"),p.cd||p.id.slice(0,8)],"tb",()=>{p.id!=L.pid&&L.ln&&cL(L.ln,p.id,0);},{role:"tab","aria-selected":""+(p.id==L.pid)})));},` +
  `cL=(l,pid,kp)=>{xl();const L=S.L;L.pid=pid;L.fl=1;L.ms=0;sa($("bf"),"aria-pressed","true");hd("jp",1);hd("rc",1);if(!kp){L.bf=[];rc("lv");sE("d1 ps","Connecting to log stream…","Loading last 200 redacted lines");}sL("d1 ps","Connecting");const ip=(l.processes||[]).find(p=>p.procId==pid&&p.mode==IV);if(ip){L.al=!!ip.alive;rT();sL("d4","Interactive");return sE("d4","Interactive process — no log capture","Started with --interactive; output stays in its terminal.");}if(!ES){sL("d3","Unavailable");return sE("d3","EventSource unavailable","Streams unavailable.");}const es=new ES("/api/lanes/"+enc(l.workspace_id)+"/logs/stream?tail=200"+(pid?"&proc="+enc(pid):""));L.es=es;ev(es,"meta",e=>{if(L.es!=es)return;const m=jp(e);if(!m)return;L.at=0;hd("rc",1);if(kp){L.bf=[];rc("lv");}const ps=ar(m.procs).map(p=>mkP(p,0));(l.processes||[]).forEach(p=>{if(p.mode==IV&&!ps.some(x=>x.id==p.procId))ps.push(mkP(p,1));});L.ps=ps;L.pid=m.proc_id||ps[0]?.id||"";L.al=!!m.alive;rT();if(!m.proc_id){if(ps[0]?.iv)return cL(l,ps[0].id,0);sL("d3","Idle");return sE(0,"No managed logs yet","Run a process via wtlane to stream logs.",EX);}sL(!L.al?"d4":L.fl?"d0 ps":"d3",!L.al?"Exited":L.fl?"Live":"Paused");if(!L.bf.length)sE(0,"No output yet","New lines stream here live.");});ev(es,"log",e=>{if(L.es!=es)return;const d=jp(e);if(isS(d?.line)){L.q.push({line:d.line,stream:d.stream||"",ts:d.ts||""});if(!L.rid)L.rid=raf(fL);}});ev(es,"error",()=>{if(L.es!=es)return;es.close();L.es=null;const d=bo(L);sL("d1","Reconnecting");tx("rm","Stream disconnected"+K+"retrying in "+(d/1e3)+"s");hd("rc",0);L.tm=setTimeout(()=>{L.tm=0;L.ln==l&&cL(l,L.pid,1);},d);});},` +
  `oD=(k,t,lg,src)=>{hi();S.ls=src||null;tx("dk",k);tx("dt",t);$("dh").className=lg?"dh":"dh dho";hd("d2",!lg);hd("lw",!lg);hd("df",!lg);hd("db",lg);if(!lg){rc("ls");hd("rc",1);}hd("drw",0);$("dx").focus?.();},` +
  `oL=(l,src)=>{oD("Logs",l.slug,1,src);const L=S.L;L.ln=l;L.at=0;L.ps=(l.processes||[]).map(p=>mkP(p,p.mode==IV));rT();cL(l,!L.ps.some(p=>!p.iv)&&L.ps[0]?.iv?L.ps[0].id:"",0);},` +
  `SC={error:"p3",warn:"p2"},` +
  `oDc=async(l,src)=>{oD("Doctor",l.slug,0,src);rc("db",nt("Running diagnostics…"));try{const r=await la(l,"/doctor",{}),sm=r.summary||{},gr=new Map();(r.checks||[]).forEach(c=>{const k=c.category||"general";gr.set(k,[...(gr.get(k)||[]),c]);});rc("db",dv("fr g6",[P("p4 m",(sm.pass||0)+" pass"),P("p2 m",(sm.warn||0)+" warn"),P("p3 m",(sm.error||0)+" error"),r.config_source&&P(0,r.config_source),r.cached&&P(0,"Cached")]),...[...gr].map(([ct,is])=>dv("fc g6",[cp(ct),...is.map(i=>{const sv=(""+(i.severity||"pass")).toLowerCase();return dv("bx bd",[dv("fb g8",[sp("m",i.id||"check"),P(SC[sv]||"p4",sv.toUpperCase())]),dv(0,i.message||""),i.fix_hint&&dv("sk m t2","Fix: "+i.fix_hint)]);})])));}catch(e){rc("db",nt("Doctor failed: "+e.message));}},` +
  `oM=(src,ti,sb,bd,okT,fn,o={})=>{hi();S.ls=src||null;S.ac=fn||null;const m=$("md"),ic=$("mi"),ok=$("mo");sa(m,"role",o.al?"alertdialog":"dialog");o.al?sa(m,"aria-describedby","ms"):m.removeAttribute("aria-describedby");ic.className="mi fi "+(o.icC||"p3");tx(ic,o.ic||"■");tx("mt",ti);tx("ms",sb||"");$("ms").className=o.sbC||"m t3 el";rc("my",...bd);tx(ok,okT);ok.className="bt "+(o.okC||"dg");ok.disabled=!!o.okD;ok.hidden=!!o.okH;hd("mb",0);$("mc").focus?.();},` +
  `rM=async(b,busy,lb,fn,inM)=>{b.disabled=true;tx(b,busy);$("re")?.remove();try{await fn();await ref(0);}catch(e){b.disabled=false;tx(b,lb);if(inM)$("my").prepend(dv("n2 fr ne",e.message,{id:"re"}));else to(e.message,"er");}},` +
  `oS=(l,src)=>{const ps=(l.processes||[]).filter(p=>p.alive),ex=(l.ports||[]).filter(p=>p.listening&&p.unmanaged),ck=el("input",0,0,{type:"checkbox",id:"sk"}),bd=[dv("fc g6",[dv("fb g8",[cp(ps.length?"Will stop gracefully"+K+ps.length:"No managed processes"),sp("m t3",["SIGTERM ▸ 5s ▸ ",sp("er","SIGKILL")])]),dv("l2 bd",ps.length?ps.map(p=>mp(p,1)):[ml("d3",t3("Ports and routes will be released."))])]),ex.length&&dv("n2 fr nw",[sp(0,"!"),sp(0,[el("b","m",ex.map(p=>":"+p.port).join(", "))," is external (not started by wtlane) and ",el("b",0,"won’t be stopped"),"."])]),el("label","ck fr",[ck,"Keep isolated state ",sp("m t3","--keep-state")])];oM(src,"Stop "+l.slug+"?",l.worktree_path,bd,"Stop Lane",b=>rM(b,ps.length?"Stopping "+pl(ps.length,"process","es")+"…":"Stopping…","Stop Lane",async()=>{const r=await la(l,"/down",{keep_state:!!ck.checked});hi();const s2=ar(r.stopped_procs),cn=k=>s2.filter(p=>p.status==k).length,gr=cn("stopped"),kl=cn("killed"),sk=cn("skipped_stale_pid");to("Stopped "+l.slug+(gr||kl?K+(gr+kl)+" exited"+(kl?" ("+kl+" force-killed)":" gracefully"):r.keep_state?K+"state kept":K+"ports released")+(sk?K+sk+" stale cleaned":""),kl?"wn":"ok");}));},` +
  `oR=(l,src)=>{if(l.is_primary)return to(PM,"wn");const sr=(l.states||[]).map(s=>ml("d2",sp("el",s.summary||s.driver+K+s.name),s.driver)),bd=[dv("fc g6",[cp("Drop & recreate"),dv("l2 bd",sr.length?sr:[ml("d2",t3("Isolated state resources"))])]),dv("n2 fr bd sk t2",[sp("ok","✓"),sp(0,"Primary database is never touched — guarded by Primary-DB Fuse.")])];oM(src,"Reset database for "+l.slug+"?","All data in this lane’s isolated state will be permanently erased.",bd,"Reset Database",b=>rM(b,"Resetting…","Reset Database",async()=>{const t0=Date.now();await la(l,"/reset",{});hi();to("Reset "+l.slug+" in "+((Date.now()-t0)/1e3).toFixed(1)+"s","ok");},1),{al:1,ic:"⛁",sbC:"t3"});},` +
  `oG=async src=>{oM(src,"GC Cleanup","Reclaim orphaned worktrees, databases, and routes.",[nt("Scanning…")],"Reclaim Orphans",0,{ic:"↻",icC:"p2",sbC:"t3",okC:"pi",okH:1,okD:1});try{const r=await api("/api/gc/preview"),or=ar(r.orphans);if(!or.length)return rc("my",nt("Registry is clean. No orphans found."));rc("my",cp("Found "+pl(or.length,"orphaned lane")),dv("l2 bd",or.map(o=>ml("d1",sp("el",o.slug+K+o.worktree_path),"slot "+o.slot))));const ok=$("mo");ok.hidden=false;ok.disabled=false;S.ac=b=>rM(b,"Reclaiming…","Reclaim Orphans",async()=>{const g=await api("/api/gc",{}),cl=+g.cleaned_count||0,f=ar(g.failures).length;hi();to("GC reclaimed "+pl(cl,"orphan")+(f?" ("+f+" failed)":""),f?"er":"ok");});}catch(e){rc("my",nt("GC preview failed: "+e.message));}};` +
  `on("b-th",()=>{const c=gs(),s0=sy(),op=s0==DK?LT:DK,n=c===null?op:c==op?s0:null;sT(n);try{n?localStorage.setItem(TK,n):localStorage.removeItem(TK);}catch{}});` +
  `on("b-rf",()=>ref(1));on("b-gc",e=>oG(e.currentTarget));on("rf",e=>{S.rp=e.target.value||"";ra();},"change");` +
  `on("bf",()=>sF(!S.L.fl));on("jp",()=>sF(1));` +
  `on("bc",e=>{const b=e.currentTarget;ct(S.L.bf.join("\\n")).then(()=>fl(b,"Copied ✓"),cf);});` +
  `on("bl",()=>{S.L.bf=[];S.L.ms=0;hd("jp",1);rc("lv");sE(0,"Log view cleared","Log file on disk is untouched.");});` +
  `on("br",()=>{S.L.ln&&cL(S.L.ln,S.L.pid,1);});` +
  `on("lv",()=>{const lv=$("lv"),ds=lv.scrollHeight-lv.scrollTop-lv.clientHeight;if(S.L.fl&&ds>24)sF(0);else if(!S.L.fl&&ds<=8)sF(1);},"scroll");` +
  `on("mo",e=>S.ac?.(e.currentTarget));` +
  `["dx","mx","mc"].forEach(i=>on(i,hi));["drw","mb"].forEach(i=>on(i,e=>{e.target==$(i)&&hi();}));` +
  `ev(D,"keydown",e=>{e.key=="Escape"&&hi();});` +
  `sT(gs());mq?.addEventListener?.("change",()=>{const c=gs();if(c!=DK&&c!=LT)sT(null);});` +
  `ref(0);cs();})();`;

const CONTROL_TOWER_FAVICON =
  "data:image/svg+xml,%3Csvg%20xmlns='http%3A%2F%2Fwww.w3.org%2F2000/svg'%20viewBox='0%200%2032%2032'%20fill='none'%3E%3Crect%20width='32'%20height='32'%20rx='7'%20fill='%2318181B'/%3E%3Cpath%20d='M4%2016h24M6%2022h4q1.5%200%202.5-1.5l7-9q1-1.5%202.5-1.5h4'%20stroke='%23F4F4F5'%20stroke-width='2.2'%20stroke-linecap='round'/%3E%3Ccircle%20cx='6'%20cy='22'%20r='2.6'%20fill='%23F97316'/%3E%3Ccircle%20cx='26'%20cy='10'%20r='2.6'%20fill='%23F97316'/%3E%3C/svg%3E";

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
    `<header class="hd fb"><div class="fr g8">` +
    `<svg class="lo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 84" width="27" height="18" fill="none" role="img" aria-label="wtlane logo">` +
    `<line x1="17" y1="42" x2="111" y2="42" stroke="currentColor" stroke-width="7" stroke-linecap="round"/>` +
    `<path d="M21.5 66H38.5Q46 66 50.5 60L77.5 24Q82 18 89.5 18H106.5" stroke="currentColor" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="21.5" cy="66" r="8" fill="#F97316"/><circle cx="106.5" cy="18" r="8" fill="#F97316"/></svg>` +
    `<span class="wm">wtlane</span><span class="t3">/</span><span class="t2">Control Tower</span></div>` +
    `<div class="fr g6"><span class="lv fi g6 m t2" role="status"><span id="sd" class="dt d1"></span><span id="sl">Reconnecting</span></span>` +
    `<select id="rf" class="sl hs" aria-label="Filter repository"><option value="">All repositories</option></select>` +
    `<button id="b-gc" class="bt" type="button">GC Cleanup<span id="gcb" class="cb m" hidden>0</span></button>` +
    `<span class="vr hs"></span>` +
    `<button id="b-rf" class="bt ib" type="button" title="Refresh" aria-label="Refresh">↻</button>` +
    `<button id="b-th" class="bt ib" type="button" title="Toggle theme" aria-label="Toggle theme">◐</button></div></header>` +
    `<main id="app" class="sh" data-wtlane-control-tower="ready">` +
    `<section class="pn ks4" aria-label="Summary">` +
    `<div class="kp"><span class="cp">Active Lanes</span><span id="ka" class="kv el">0</span><span id="kas" class="ks el"></span></div>` +
    `<div class="kp"><span class="cp">Managed Processes</span><span id="kp" class="kv el">0</span><span id="kps" class="ks el"></span></div>` +
    `<div class="kp"><span class="cp">Proxy</span><span id="kx" class="kv el">—</span><span id="kxs" class="ks el"></span></div>` +
    `<div class="kp"><span class="cp">Requests · 60s</span><span id="kr" class="kv el">0</span><span id="krs" class="ks el"></span></div>` +
    `</section><section><div class="sd fb"><h2 class="st">Worktree Lanes</h2><span class="t3">Grouped by repository</span></div><div id="lr"></div></section>` +
    `<section><div class="sd fb"><h2 class="st">Live Traffic</h2><span id="tc" class="m t3">0 recent</span></div><div id="tb" class="pn"></div></section>` +
    `</main>` +
    `<div id="drw" class="bk dw" hidden><aside class="dr s2" role="dialog" aria-modal="true" aria-labelledby="dt">` +
    `<div id="dh" class="dh"><div class="fr g10"><span id="dk" class="cp">Logs</span><h3 id="dt" class="st el"></h3><span id="ls" class="fi g6 xs t2 ma"></span>` +
    `<button id="dx" class="bt g ib" type="button" title="Close (Esc)" aria-label="Close">×</button></div>` +
    `<div id="d2" class="d2 fb g8"><div id="lt" class="tbs" role="tablist"></div><div class="fr g6">` +
    `<button id="bf" class="bt g tg" type="button" aria-pressed="true">⤓ Follow</button>` +
    `<button id="bc" class="bt g" type="button">⧉ Copy</button>` +
    `<button id="bl" class="bt g" type="button" title="Clear view (file untouched)">Clear</button></div></div></div>` +
    `<div id="rc" class="br fr g8" hidden><span class="dt d1"></span><span id="rm"></span><button id="br" class="bt ma" type="button">Retry now</button></div>` +
    `<div id="lw" class="lw"><div id="lv" class="lg" role="log" aria-label="Logs"></div><div id="le" class="ep" hidden></div><button id="jp" class="jp s2" type="button" hidden></button></div>` +
    `<div id="df" class="df fb xs"><span class="el">Secrets redacted · last 200 lines · <span class="m">wtlane logs -f</span></span></div>` +
    `<div id="db" class="mb" hidden></div></aside></div>` +
    `<div id="mb" class="bk" hidden><div id="md" class="md bd s2" role="dialog" aria-modal="true" aria-labelledby="mt">` +
    `<div class="mh"><div id="mi" class="mi fi p3">■</div><div class="f10"><h3 id="mt" class="wm st"></h3><div id="ms" class="m t3 el"></div></div>` +
    `<button id="mx" class="bt g ib" type="button" title="Close (Esc)" aria-label="Close">×</button></div>` +
    `<div id="my" class="mb"></div>` +
    `<div class="mf"><button id="mc" class="bt" type="button">Cancel</button><button id="mo" class="bt dg" type="button"></button></div></div></div>` +
    `<div id="tr" class="tr" aria-live="polite"></div>` +
    `<script nonce="${safeNonce}">${CONTROL_TOWER_SCRIPT}</script></body></html>\n`
  );
}
