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
  `--b:light-dark(#FAFAFA,#09090B);--sf:light-dark(#fff,#111113);--sf2:light-dark(#fff,#18181B);` +
  `--hv:light-dark(#F4F4F5,#1C1C1F);--l:light-dark(#E4E4E7,#232326);--l2:light-dark(#D4D4D8,#34343A);` +
  `--t:light-dark(#18181B,#EDEDEF);--t2:light-dark(#52525B,#A1A1AA);--t3:light-dark(#71717A,#8B8B94);` +
  `--at:light-dark(#C2410C,#FB923C);--gb:#10B98120;--et:light-dark(#B91C1C,#F87171);` +
  `--eg:#EF444418;--bd:1px solid var(--l)}` +
  `:root[data-theme="light"]{color-scheme:light}:root[data-theme="dark"]{color-scheme:dark}` +
  `*{box-sizing:border-box}[hidden]{display:none!important}html,body{margin:0;background:var(--b);color:var(--t);font:13px/1.5 var(--fs)}` +
  `button,select,input{font:inherit;color:inherit}a{color:inherit}:focus-visible{outline:2px solid #F9731673;outline-offset:2px;border-radius:6px}` +
  `.fc,.sh,.kp,.cd,.epx,.dr,.md,.lw,.mb,.bx,.tr,.pop{display:flex;flex-direction:column}.fr,.ks,.bk,.mh,.mf,.tbs{display:flex}.fr,.ks,.bk{align-items:center}` +
  `.fb{display:flex;align-items:center;justify-content:space-between}.fi,.bt,.pl,.pc,.tb,.jp{display:inline-flex;align-items:center}` +
  `.bd,.pn,.cd,.bt,.sl,.pl,.pop{border:var(--bd)}.hd,.rh,.tl th,.tl td,.dh,.br{border-bottom:var(--bd)}.cf,.df,.mf,.li+.li,.inc+.inc{border-top:var(--bd)}` +
  `.pn,.cd,.ts,.pop,.spot{border-radius:10px}.bx,.l2,.n2,.mic{border-radius:8px}.pl,.jp{border-radius:999px}` +
  `.pn,.cd,.bt,.sl,.spot{background:var(--sf)}.s2,.pop{background:var(--sf2);box-shadow:0 16px 36px -8px #0004}.sk,.pc,.rd{background:var(--hv)}` +
  `.m,.kv,.pc,.pr,.rt a,.st2,.tb,.lg,.li,.tl td,.cb,.vit,.ft b{font-family:ui-monospace,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums}` +
  `.m,.pc,.pr,.rt a,.st2,.tb,.lg,.li,.tl,.ks,.em,.br,.jp,.ft{font-size:12px}.bt,.sl,.n2,.ck,.ts,.mi{font-size:12.5px}.xs,.vit{font-size:11.5px}` +
  `.w6,.st,.kv,.cb,.b{font-weight:600}.t2,.g,.pl,.st2,.ck,.nt{color:var(--t2)}` +
  `.t3,.cp,.ks,.sb,.em,.tl th,.tb,.df,.dm,.tm,.rd,.epx,.mr,.cy,.vit,.ft{color:var(--t3)}` +
  `.er,.ne,.p3{color:var(--et)}.ok,.fz,.p4{color:light-dark(#047857,#34D399)!important}.wn,.p2,.br,.cb{color:light-dark(#B45309,#FBBF24)}` +
  `.bt,.pl,.pc,.tl,.tb{white-space:nowrap}.bt,.sl,.tb,.jp,.ck,.tl tbody tr,.mr,.cy,.mi{cursor:pointer}` +
  `.f10,.fr,.fb,.kp,.el,.sb,.cd,.ch,.kvg>*,.lw{min-width:0}.el,.sb{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
  `.epx,.lg,.lw,.mb,.f10{flex:1}.cp,.tl th{font-size:10.5px;font-weight:500;letter-spacing:.06em;text-transform:uppercase}` +
  `.dt{width:7px;height:7px;border-radius:50%;flex:none;display:inline-block}` +
  `.d0{background:#10B981;outline:3px solid var(--gb)}.d1{background:#F59E0B;outline:3px solid #F59E0B1a}.d2{background:#EF4444;outline:3px solid var(--eg)}` +
  `.d3{background:#A1A1AA;opacity:.55}.d4{border:1.5px solid #A1A1AA}.d5{border:1.5px dashed var(--t3)}` +
  `.ps{animation:pl 2.4s infinite}@keyframes pl{50%{opacity:.4}}@media(prefers-reduced-motion:reduce){*{animation:none!important}}` +
  `.g6,.bt,.pc,.ks,.jp,.cs,.vit{gap:6px}.g8,.mf,.tr,.pr{gap:8px}.g10,.hd,.li,.n2,.ts{gap:10px}.g12,.gr,.mb,.mh{gap:12px}` +
  `.bt,.sl{height:30px;border-radius:7px}.bt{padding:0 10px;font-weight:500;text-decoration:none}.sl{max-width:210px;padding:0 8px}` +
  `.bt:hover,.cy:hover,.tl tbody tr:hover,.ln:hover,.tg[aria-pressed="true"],.sr:hover,.mi:hover{background:var(--hv)}` +
  `.bt:hover,.cd:hover{border-color:var(--l2)}.bt:disabled{opacity:.48;pointer-events:none}` +
  `.ib,.mic,.epx,.bk{justify-content:center}.ib{width:30px;padding:0;color:var(--t2);font-size:14px}` +
  `.g,.mr,.cy,.tb,.p1,.p2,.p3,.p4,.mi{border:0;background:none}.g,.sc,.jp{height:28px}.g{padding:0 8px}.sc{padding:0 9px}` +
  `.g:hover,.g[aria-expanded="true"],.cy:hover,.tb:hover,.tb[aria-selected="true"],.tg[aria-pressed="true"],.mr:hover{color:var(--t)}` +
  `.g[aria-expanded="true"]{background:var(--hv)}.gd:hover{background:var(--eg);color:var(--et)}` +
  `.pi{background:var(--t);border-color:var(--t);color:var(--b)}.dg{background:#DC2626;border-color:#DC2626;color:#fff}` +
  `.cb{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#F59E0B1a;font-size:11px;line-height:18px;text-align:center}` +
  `.pl{gap:5px;height:20px;padding:0 7px;font-size:11px;font-weight:500}` +
  `.p1{background:#F9731620;color:var(--at)}.p2,.br,.nw{background:#F59E0B1a}.p3,.ne,.ln.e{background:var(--eg)}.p4{background:var(--gb)}` +
  `.hd{position:sticky;top:0;z-index:30;height:56px;padding:0 24px;background:var(--b)}` +
  `.sh{max-width:1280px;margin:0 auto;padding:20px 24px 48px;gap:24px}.ks4,.gr,.kvg,.pr,.li,.ln.hts,.inc,.sr{display:grid}` +
  `.spot{position:sticky;top:64px;z-index:20;border:1px solid #EF444452;box-shadow:inset 3px 0 0 #EF4444;overflow:hidden}` +
  `.inc{grid-template-columns:10px auto auto minmax(0,1fr) auto auto;align-items:center;gap:10px;padding:8px 10px 8px 14px}` +
  `.ks4{grid-template-columns:repeat(4,1fr)}.kp{padding:14px 18px;gap:4px}.kp+.kp{border-left:var(--bd)}.kv{font-size:22px;line-height:1.2}` +
  `.sd,.rh{margin-bottom:12px}.st{font-size:14px;margin:0}.rg{margin-bottom:24px}.rh{padding-bottom:8px}` +
  `.gr{grid-template-columns:repeat(auto-fill,minmax(360px,1fr))}.cd.cu{box-shadow:inset 2px 0 0 #F97316}.cd.fls{box-shadow:0 0 0 2px #EF444452}` +
  `.ch{padding:14px 16px 10px}.ma,.vit{margin-left:auto;flex:none}.vit{white-space:nowrap;display:inline-flex;align-items:center}.sb{margin-top:3px;padding-left:15px}` +
  `.kvg{grid-template-columns:48px 1fr;gap:9px 12px;padding:4px 16px 14px;align-items:start}.kvg>.cp,.st2,.em{line-height:22px}` +
  `.cs{display:flex;flex-wrap:wrap}.pc,.pr,.rt,.cy{height:22px}.pc{padding:0 7px;border-radius:6px}.pc.ex{background:none;border:1px dashed var(--l2);color:var(--t2)}` +
  `.pr{grid-template-columns:10px 1fr auto auto;align-items:center}.mr{padding:0;text-align:left;height:20px}` +
  `.rt{gap:4px}.rt a{text-decoration:none}.rt a:hover{color:var(--at);text-decoration:underline}` +
  `.cy{padding:0 5px;border-radius:5px;opacity:0}.rt:hover .cy,.cy:focus-visible,.cy.ok{opacity:1}` +
  `.st2{word-break:break-word}.cf{margin-top:auto;gap:10px;padding:8px 10px}.cf .fr{gap:2px}` +
  `.tw{overflow-x:auto}.tl{width:100%;border-collapse:collapse}.tl th{text-align:left;padding:9px 14px}.tl td{padding:0 14px;height:34px}.tl tr:last-child td{border-bottom:0}` +
  `.tn{text-align:right}.tp{max-width:360px}.r5{box-shadow:inset 2px 0 0 #EF4444}` +
  `.ft{display:flex;justify-content:center;flex-wrap:wrap;gap:10px}.ft b{color:var(--t2)}` +
  `.pop{position:fixed;z-index:45}.spp{width:336px}.spl{max-height:230px;overflow:auto;padding:4px}` +
  `.sr{grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:6px;padding:7px 10px;border-radius:7px}` +
  `.srs{opacity:0;height:26px;font-size:12px}.sr:hover .srs,.sr .srs:focus-visible{opacity:1}` +
  `.mn2{width:220px;padding:4px}.mi{display:flex;align-items:center;width:100%;height:30px;padding:0 9px;border-radius:6px;color:var(--t);text-align:left}` +
  `.epx{padding:24px 20px;text-align:center;align-items:center;gap:8px}.epx b{color:var(--t)}.epx code{padding:6px 10px;border-radius:6px}` +
  `.nt{padding:16px 20px}.bk{position:fixed;inset:0;z-index:50;background:#0006;padding:16px}` +
  `.bk.dw{justify-content:flex-end;padding:0}.dr{width:min(680px,100vw);height:100vh;border-left:var(--bd)}.md{width:min(480px,100%);max-height:86vh;border-radius:12px;overflow:hidden}` +
  `.dh{padding:14px 16px 0}.dho{padding-bottom:14px}.dr2{margin-top:10px;align-items:flex-end}.dr2>.fr{flex-shrink:0}.tbs{gap:2px;overflow-x:auto;min-width:0;flex:1}` +
  `.tb{height:34px;padding:0 10px;gap:7px;flex:none}.tb[aria-selected="true"]{box-shadow:inset 0 -2px 0 #F97316}.br,.df{padding:8px 16px}.br .bt{height:24px}` +
  `.lw{position:relative;min-height:0;background:var(--b)}.lg{overflow:auto;padding:10px 0 40px;line-height:1.7;tab-size:4}` +
  `.ln{padding:0 16px 0 14px;border-left:2px solid #0000;white-space:pre-wrap;word-break:break-word;min-height:1.7em}.ln.hts{grid-template-columns:62px 1fr}` +
  `.tm{user-select:none}.ln.e{border-left-color:#EF4444}.rd{padding:0 4px;border-radius:3px;outline:var(--bd)}.it{font-style:italic}.ul{text-decoration:underline}` +
  `.f0{color:light-dark(#27272A,#8B8B94)}.f1{color:light-dark(#B91C1C,#F87171)}.f2{color:light-dark(#15803D,#4ADE80)}.f3{color:light-dark(#A16207,#FACC15)}` +
  `.f4{color:light-dark(#1D4ED8,#60A5FA)}.f5{color:light-dark(#A21CAF,#E879F9)}.f6{color:light-dark(#0E7490,#22D3EE)}.f7{color:light-dark(#52525B,#D4D4D8)}` +
  `.jp{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);padding:0 12px;border:1px solid var(--l2);color:var(--t)}` +
  `.mb{overflow:auto;padding:14px 18px}.bx,.n2{padding:10px 12px}.bx{background:var(--b);gap:5px}.mh{padding:16px 18px 0;align-items:flex-start}.mic{width:30px;height:30px;flex:none}` +
  `.mf{padding:12px 18px;justify-content:flex-end;background:var(--b)}.l2{overflow:hidden}.li{grid-template-columns:10px 1fr auto;align-items:center;padding:8px 12px}` +
  `.nw{border:1px solid #F59E0B55}.ne{border:1px solid #EF4444}.ck{gap:9px}.ck input{accent-color:#F97316;margin:0}` +
  `.tr{position:fixed;right:20px;bottom:20px;z-index:60;max-width:380px}.ts{padding:10px 14px}` +
  `@media(max-width:960px){.ks4{grid-template-columns:repeat(2,1fr)}.kp:nth-child(3){border-left:0}.kp:nth-child(n+3){border-top:var(--bd)}.inc{grid-template-columns:10px auto minmax(0,1fr) auto}.hd2{display:none}}` +
  `@media(max-width:640px){.hd,.sh{padding:14px}.gr{grid-template-columns:1fr}.hs{display:none}}`;

const CONTROL_TOWER_FAVICON =
  "data:image/svg+xml,%3Csvg%20xmlns='http%3A%2F%2Fwww.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%20fill='none'%3E%3Crect%20width='32'%20height='32'%20rx='7'%20fill='%2318181B'/%3E%3Cpath%20d='M4%2016h24M6%2022h4q1.5%200%202.5-1.5l7-9q1-1.5%202.5-1.5h4'%20stroke='%23F4F4F5'%20stroke-width='2.2'%20stroke-linecap='round'/%3E%3Ccircle%20cx='6'%20cy='22'%20r='2.6'%20fill='%23F97316'/%3E%3Ccircle%20cx='26'%20cy='10'%20r='2.6'%20fill='%23F97316'/%3E%3C/svg%3E";

const CONTROL_TOWER_SCRIPT =
  `(()=>{"use strict";` +
  `const D=document,R=D.documentElement,W=window,Z=null,CSRF=D.querySelector('meta[name="wtlane-csrf"]')?.getAttribute("content")||"";` +
  `if(CSRF)R.dataset.wtlaneCsrfReady="1";` +
  `const BO=[1e3,2e3,4e3,8e3,15e3],ML=1e3,GB=1073741824,MB=1048576,enc=encodeURIComponent,ar=v=>Array.isArray(v)?v:[],isS=v=>typeof v=="string",` +
  `IV="interactive",EX="wtlane run pnpm dev",RD="[REDACTED]",K=" · ",TK="wtlane-theme",EK="wtlane-editor",DK="dark",LT="light",` +
  `IC=D.querySelector('link[rel="icon"]'),FAV=(IC?.getAttribute("href")||"").slice(0,-10),` +
  `ES=typeof EventSource=="function"?EventSource:0,raf=W.requestAnimationFrame||(f=>setTimeout(f,16)),caf=W.cancelAnimationFrame||clearTimeout,` +
  `RO=/\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)/g,RDX=/\\x1b[P^_][^\\x1b]*\\x1b\\\\/g,RS=/\\x1b\\[([0-9;]*)m/g,RC=/\\x1b\\[[0-?]*[ -\\/]*[@-~]/g,` +
  `S={sn:Z,rp:"",rq:[],at:0,es:Z,tm:0,ex:new Set(),ls:Z,ac:Z,mg:0,dm:new Map(),spx:0,ed:"Cursor",pf:Z,pb:Z,L:{ln:Z,pid:"",ps:[],es:Z,tm:0,at:0,fl:1,ms:0,bf:[],q:[],rid:0,al:0}},` +
  `$=i=>D.getElementById(i),N=n=>isS(n)?$(n):n,ev=(n,e,f)=>n.addEventListener(e,f),on=(i,f,e="click")=>ev($(i),e,f),sa=(n,k,v)=>n.setAttribute(k,v),tn=s=>D.createTextNode(s),` +
  `rc=(n,...a)=>N(n).replaceChildren(...a.filter(Boolean)),tx=(n,v)=>(N(n).textContent=v),hd=(i,v)=>($(i).hidden=!!v),pl=(n,w)=>n+" "+w+(n==1?"":"s"),jn=(a,s=K)=>a.flatMap((x,i)=>i?[tn(s),x]:[x]),bo=x=>BO[Math.min(x.at++,4)],jp=e=>{try{return JSON.parse(e.data);}catch{}},` +
  `el=(t,c,x,a)=>{const n=D.createElement(t);if(c)n.className=c;if(Array.isArray(x))for(const v of x)(v||v===0)&&n.appendChild(isS(v)||typeof v=="number"?tn(""+v):v);else if(x!=Z)n.textContent=""+x;if(a)for(const k in a)k.includes("-")?sa(n,k,a[k]):n[k]=a[k];return n;},` +
  `sp=(c,x,a)=>el("span",c,x,a),dv=(c,x,a)=>el("div",c,x,a),dt=c=>sp("dt "+c),t3=x=>sp("t3",x),cp=x=>sp("cp",x),P=(c,x)=>sp("pl"+(c?" "+c:""),x),nt=x=>dv("nt",x),fg=x=>dv("fc g6",x),l2=x=>dv("l2 bd",x),lp=l=>l.processes||[],` +
  `bt=(x,c,f,a)=>{const b=el("button",c,x,a);b.type="button";f&&ev(b,"click",e=>f(b,e));return b;},gh=(x,f,c,a)=>bt(x,"bt g"+(c?" "+c:""),f,a),` +
  `ou=r=>{try{const u=new URL(r);return u.protocol=="http:"||u.protocol=="https:"?u:0;}catch{return 0;}},` +
  `eu=(p,e)=>{if(!isS(p)||!p.startsWith("/")||/[\\x00-\\x1f\\x7f]/.test(p))return"";const g=p.split("/");return g.some(s=>s=="..")?"":(e=="VS Code"?"vscode":"cursor")+"://file"+g.map(enc).join("/");},` +
  `fm=b=>b>0?b>=GB?(b/GB).toFixed(1)+" GB":Math.max(1,Math.round(b/MB))+" MB":"—",` +
  `fa=s=>s>=0?s<60?s+"s":s<3600?(s/60|0)+"m":s<86400?(s/3600|0)+"h":(s/86400|0)+"d":"",` +
  `ft=i=>{const d=new Date(i);return isNaN(d)?"--:--:--":d.toTimeString().slice(0,8);},` +
  `ag=i=>{const t=Date.parse(i);if(!isFinite(t))return"";const s=Math.max(0,(Date.now()-t)/1e3|0);return s<5?"now":fa(s)+" ago";},` +
  `to=(m,k)=>{const t=dv("ts fr bd s2",[dt(k=="er"?"d2":k=="wn"?"d1":"d0"),sp(0,m)]);$("tr").appendChild(t);setTimeout(()=>t.remove(),4e3);},er=(p,e)=>to(p+": "+e.message,"er"),` +
  `fl=(b,x)=>{if(b._f)return;const o=[...b.childNodes],c=b.className;b.className=c+" ok";b.textContent=x;b._f=setTimeout(()=>{rc(b,...o);b.className=c;b._f=0;},1500);},` +
  `gs=k=>{try{return localStorage.getItem(k);}catch{return Z;}},sT=t=>{t==DK||t==LT?sa(R,"data-theme",t):R.removeAttribute("data-theme");},` +
  `sFv=n=>{if(IC&&FAV)IC.href=FAV+(n>0?"%3Ccircle%20cx='25'%20cy='7'%20r='6'%20fill='%23EF4444'/%3E":"")+"%3C/svg%3E";D.title=n>0?"● "+pl(n,"error")+K+"wtlane":"wtlane Control Tower";},` +
  `ss=ok=>{$("sd").className="dt "+(ok?"d0 ps":"d1");tx("sl",ok?"Live":"Reconnecting");},` +
  `stS=s=>{let t=(""+(s||"")).replace(RO,"").replace(RDX,"").replace(RC,m=>m.endsWith("m")?m:"").replace(/\\r+$/,"");return t.slice(t.lastIndexOf("\\r")+1).replace(/[\\x00-\\x08\\x0b-\\x1a\\x1c-\\x1f\\x7f]/g,"");},` +
  `pS=(p,t,c)=>{if(t)t.split(RD).forEach((v,i)=>{i&&p.appendChild(sp("rd",RD));v&&p.appendChild(c?sp(c,v):tn(v));});};` +
  `function renderAnsiLine(raw,o){const cl=stS(raw),ht=!!o?.ts,rw=dv("ln"+(ht?" hts":"")+(o?.stream=="stderr"?" e":"")),tg=ht?sp():rw;if(ht)rw.append(sp("tm",ft(o.ts)),tg);let ix=0,f=0,fg="",m;const gc=()=>((f&1?"b ":"")+(f&2?"dm ":"")+(f&4?"it ":"")+(f&8?"ul ":"")+fg).trim();RS.lastIndex=0;while((m=RS.exec(cl))){if(m.index>ix)pS(tg,cl.slice(ix,m.index),gc());const cs=(m[1]||"0").split(";").map(x=>+x);for(let i=0;i<cs.length;i++){const c=cs[i];if(!c||c!=c){f=0;fg="";}else c>29&&c<38?fg="f"+(c-30):c>90&&c<98?fg="f"+(c-90):c==90?fg="dm":c==39?fg="":c<5?f|=1<<c-1:c==22?f&=~3:c==23?f&=~4:c==24?f&=~8:(c==38||c==48)&&(i+=cs[i+1]==5?2:cs[i+1]==2?4:1);}ix=RS.lastIndex;}if(ix<cl.length)pS(tg,cl.slice(ix),gc());if(!tg.childNodes.length)tg.textContent=" ";return rw;}` +
  `W.__wtlaneRenderAnsiLine=renderAnsiLine;` +
  `const api=async(p,b,m)=>{const mt=m||(b!==undefined?"POST":"GET"),r=await fetch(p,mt=="GET"?{method:"GET",headers:{Accept:"application/json"}}:{method:mt,headers:{"Content-Type":"application/json","X-Wtlane-Token":CSRF},body:JSON.stringify(b||{})}),d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.message||"HTTP "+r.status);return d;},` +
  `la=(l,p,b,m)=>api("/api/lanes/"+enc(l.workspace_id)+p,b,m),mln=(r,l)=>r.workspace_id?r.workspace_id==l.workspace_id:r.slug==l.slug,` +
  `rp=()=>S.rp?ar(S.sn?.repos).filter(r=>r.repo_common_dir==S.rp):ar(S.sn?.repos),` +
  `sq=()=>{if(!S.rp)return S.rq;const id=new Set(),sl=new Set();rp().forEach(r=>r.lanes.forEach(l=>{id.add(l.workspace_id);sl.add(l.slug);}));return S.rq.filter(x=>x.workspace_id?id.has(x.workspace_id):sl.has(x.slug));},` +
  `e5=l=>S.rq.filter(r=>+r.status>=500&&mln(r,l)),` +
  `sf=()=>{const s=$("rf"),all=ar(S.sn?.repos);if(S.rp&&!all.some(r=>r.repo_common_dir==S.rp))S.rp="";rc(s,el("option",0,"All repositories",{value:""}),...all.map(r=>el("option",0,r.repo_name+" ("+r.lanes.length+")",{value:r.repo_common_dir})));s.value=S.rp;},` +
  `cP=()=>{const p=$("pop");p.hidden=true;S.pb&&sa(S.pb,"aria-expanded","false");S.pf=S.pb=Z;},` +
  `pP=b=>{const p=$("pop"),r=b?.getBoundingClientRect?.();if(!r)return;p.style.left=Math.max(8,Math.min(r.right-320,(W.innerWidth||1280)-340))+"px";p.style.top=(r.bottom+240>(W.innerHeight||800)?Math.max(8,r.top-220):r.bottom+6)+"px";},` +
  `oP=(b,k,id,r2,fn)=>{if(S.pf==k+id)return cP();cP();S.pf=k+id;S.pb=b;sa(b,"aria-expanded","true");const p=$("pop");sa(p,"role",r2);p.className="pop "+(k=="s"?"spp":"mn2");rc(p,...fn());p.hidden=false;pP(b);},` +
  `gi=l=>{const re=ar(l.recent_errors),q=e5(l),f=re[0],h=f?.http||q[0];if(!(re.length||q.length))return Z;if(h&&(!f||f.http)){const n=Math.max(1,q.length);return{l,bd:h.status+(n>1?" ×"+n:""),hd:(h.method||"GET")+" "+(h.pathname||"/"),dt:f?.stack_excerpt?.[0]||"HTTP "+h.status,ts:f?.ts||h.ts,fp:h.status+"|"+h.pathname+"|"+n};}const c=f.kind=="process_crash";return{l,bd:c?"crashed":"error",hd:(f.process?.command_display||"proc")+(c?" crashed":""),dt:f.stack_excerpt?.[0]||f.kind,ts:f.ts,fp:f.kind+"|"+(f.process?.proc_id||"")+"|"+f.ts};},` +
  `rSp=()=>{const old=$("spot"),ls=[];for(const r of rp())for(const l of r.lanes){const ic=gi(l);if(ic&&S.dm.get(l.workspace_id)!=ic.fp)ls.push(ic);}ls.sort((a,b)=>(""+(b.ts||"")).localeCompare(""+(a.ts||"")));sFv(ls.length);if(!ls.length)return old?.remove();const rows=(S.spx?ls:ls.slice(0,3)).map((ic,i)=>dv("inc",[dt("d2"+(i?"":" ps")),gh(ic.l.slug,()=>{D.querySelector?.('.cd[data-lane="'+ic.l.workspace_id+'"]')?.scrollIntoView?.({block:"center"});},"w6"),P("p3 m",ic.bd),sp("el m t2 hd2",[el("b",0,ic.hd),K+ic.dt]),sp("m xs t3 hd2",ag(ic.ts)),dv("fr g6",[bt("Copy Error Pack","bt pi",b=>cpP(ic.l,b)),gh("View Logs",b=>oL(ic.l,b)),gh("×",()=>{S.dm.set(ic.l.workspace_id,ic.fp);rSp();},"ib",{"aria-label":"Dismiss"})])]));if(!S.spx&&ls.length>3)rows.push(gh("+"+(ls.length-3)+" more",()=>{S.spx=1;rSp();}));const box=el("section","spot",rows,{id:"spot",role:"alert"});old?.remove?.();$("app").prepend(box);},` +
  `cpP=async(l,b)=>{try{await ct((await la(l,"/error-pack")).markdown||"");fl(b,"Copied for Agent ✓");}catch(e){er("Copy failed",e);}},` +
  `rk=()=>{const sn=S.sn;if(!sn)return;const px=sn.proxy||{},bk=px.backend||"off";let a=0,st=0,o=0,pr=0,cr=0,ex=0,pt=0,rq=0,id4=0,tm=0,mm=0,ml="";for(const r of rp())for(const l of r.lanes){l.status=="active"?a++:l.status=="stopped"?st++:o++;if(l.idle_seconds>=172800&&l.status=="active")id4++;const lm=+l.rss_bytes||0;tm+=lm;if(lm>mm){mm=lm;ml=l.slug;}for(const p of lp(l))if(p.alive)pr++;if(ar(l.recent_errors).some(e=>e.kind=="process_crash"))cr++;for(const p of l.ports||[])if(p.listening){pt++;p.unmanaged&&ex++;}rq+=+l.requests_60s||0;}const ao=+(sn.summary?.orphaned_lanes??o),tr=S.rp?rq:+(sn.summary?.total_requests_60s||rq);tx("pxi",bk=="off"?"proxy off":bk+(px.port?":"+px.port:""));tx("ka",a+st+o);tx("kas",[a+" running",id4>0&&id4+" idle > 48h",st>0&&st+" stopped",o>0&&o+" orphaned"].filter(Boolean).join(K)||"0 running");tx("kp",pr);const ps2=[cr>0&&sp("er",cr+" crashed"),ex>0&&tn(pl(ex,"ext port"))].filter(Boolean);ps2.length>0?rc("kps",...jn(ps2)):tx("kps",pl(pt,"port"));tx("km",fm(tm));mm>0?rc("kms",tn("max "),sp(mm>=2*GB?"m wn":"m",ml+" "+fm(mm))):tx("kms","No RSS");tx("kr",px.telemetry_available?tr:"—");const n5=sq().filter(r=>+r.status>=500).length;!px.telemetry_available?tx("krs","Unavailable"):n5>0?rc("krs",sp("er",n5+" × 5xx")):tx("krs","no errors");hd("gcb",ao<=0);ao>0&&tx("gcb",ao);const u=sn.stats||{},gb=(+u.guard_blocks_30d||0)+(+u.fuse_blocks_30d||0),or2=+u.orphans_reclaimed_30d||0,br=+u.bytes_reclaimed_30d||0,fp=[gb>0&&"Blocked "+pl(gb,"primary-DB write"),or2>0&&"reclaimed "+pl(or2,"orphan")+(br>0?K+fm(br):"")].filter(Boolean);tx("ft",fp.join(K));hd("ft",!fp.length);},` +
  `ST={active:["d0"],stopped:["d1","p2","Stopped"],orphaned:["d2","p3","Orphaned"]},` +
  `ml=(dc,lf,rt)=>dv("li",[dt(dc),lf,sp("t3 xs",rt||"")]),mkP=(p,iv)=>({id:p.procId,al:!!p.alive,cd:p.commandDisplay,iv}),` +
  `mp=(p,st)=>{const ii=p.mode==IV,nm=p.commandDisplay||p.procId.slice(0,8),up=p.startedAt?fa(Math.max(0,(Date.now()-Date.parse(p.startedAt))/1e3|0)):"";return st?ml(ii?"d4":"d0",sp("el"+(ii?" t2":""),nm+(ii?K+IV:"")),"pid "+p.pid+(up?K+up:"")):dv("pr",[dt(ii?"d4":"d0"),ii?sp("el t2",[nm+" ",t3("· "+IV)]):sp("el",nm),sp("t3 xs","pid "+p.pid),sp("t3 xs",up)]);},` +
  `dbS=l=>ar(l.states).filter(s=>s.driver=="sqlite"||s.driver=="postgres"),` +
  `oSn=(l,b)=>oP(b,"s",l.workspace_id,"dialog",()=>{const sn=ar(l.snapshots),lst=dv("spl"),items=sn.length>0?sn.map(s=>{const row=dv("sr",[dv(0,[dv("m el",s.name),dv("fr g6 xs t3",[P(s.kind=="manual"?"":"p2",s.kind=="manual"?"MANUAL":"AUTO"),ag(s.created_at),K+fm(s.size_bytes)])]),gh("Restore",()=>{if(row.nextSibling?.classList?.contains("ne"))return;$("pop").querySelectorAll?.(".ne").forEach(n=>n.remove());const ok=bt("Restore","bt dg",()=>rM(ok,"Restoring…","Restore",async()=>{await la(l,"/snapshots/"+enc(s.id)+"/restore",{});cP();to("Restored "+s.name,"ok");})),cf2=dv("fc g8 n2 ne",[dv(0,'Restore "'+s.name+'"? Snapshot saved first.'),dv("fr g6",[bt("Cancel","bt",()=>cf2.remove()),ok])]);row.after(cf2);},"srs"),gh("×",async()=>{try{l.snapshots=ar((await la(l,"/snapshots/"+enc(s.id),{},"DELETE")).snapshots);cP();rl();to("Deleted "+s.name,"ok");}catch(e){er("Delete failed",e);}},"ib srs",{"aria-label":"Delete"})]);return row;}):[dv("epx",[el("b",0,"No snapshots"),sp("xs","Auto before migrate.")])];if(sn.some(s=>s.pg_over_500mb_skip))items.unshift(dv("n2 nw xs","Auto-snapshot skipped (>500 MB)."));rc(lst,...items);return[dv("ch fb",[dv("f10",[dv("w6","Snapshots"),dv("m xs t3 el",dbS(l).map(s=>s.summary).join(K)||"DB")]),bt("Save now","bt pi",b=>rM(b,"Saving…","Save now",async()=>{const r=await la(l,"/snapshots",{force:true});l.snapshots=ar(r.snapshots);cP();to("Saved "+l.slug,"ok");}))]),lst,dv("cf fb xs t3",["Auto before migrate · keeps 3",bt("Reset to fresh…","mr xs",()=>{cP();oR(l,b);})])];}),` +
  `oMr=(l,b)=>oP(b,"m",l.workspace_id,"menu",()=>{const oth=S.ed=="Cursor"?"VS Code":"Cursor",it=(t,fn)=>bt(t,"mi",()=>{cP();fn();},{role:"menuitem"}),wp=l.editor_targets?.worktree_path||"",xs=[];if(wp)xs.push(it("↗ Open in "+oth,()=>{S.ed=oth;try{localStorage.setItem(EK,oth);}catch{}rl();const u=eu(wp,oth);if(u)W.location.href=u;}));xs.push(it(">_ Copy cd path",()=>ct("cd "+JSON.stringify(l.worktree_path)).then(()=>to("Copied","ok"),cf)),it("⧉ Copy Env",()=>ce(l,b)));if(!l.is_primary&&ar(l.states).length>0&&!dbS(l).length)xs.push(it("⛁ Reset DB…",()=>oR(l,b)));xs.push(it("∿ Doctor",()=>oDc(l,b)));return xs;}),` +
  `mc=l=>{const al=lp(l).filter(p=>p.alive),re=ar(l.recent_errors),hasE=re.length>0||e5(l).length>0,cr=re.some(e=>e.kind=="process_crash"),sd=hasE?["d2",cr?"p3":"",cr?"Crashed":""]:ST[l.status]||["d2"],mem=+l.rss_bytes||0,is=l.idle_seconds,ac=l.requests_60s>0?sp(0,l.requests_60s+" req/60s"):cr?sp("er","exited "+ag(re[0]?.ts)):is!=Z&&is<600?sp(0,"active"):is!=Z?sp(is>=172800?"wn":0,"idle "+fa(is)):sp(0,"idle"),vt=al.filter(p=>p.rss_bytes>0).map(p=>(p.commandDisplay||p.procId.slice(0,8))+" "+fm(p.rss_bytes)).join(K),hb=[dt(sd[0]),el("h3","st el",l.slug),l.is_current&&P("p1","Current"),l.is_primary&&P(0,"Primary"),l.pr&&P(0,"PR #"+l.pr.number),sd[1]&&P(sd[1],sd[2]),sp("vit",[sp(mem>=2*GB?"wn":0,fm(mem)),"·",ac],vt?{title:vt}:Z)],sb=jn(["slot "+l.slot,l.branch,l.primary_fuse_protected&&sp("fz","✓ DB fuse"),l.config_source!="repo"&&l.config_source,l.artifact_storage=="state-dir"&&"zero-pollution"].filter(Boolean)),kv=[cp("Procs")];if(al.length>0){const ex=S.ex.has(l.workspace_id),pn=(ex?al:al.slice(0,2)).map(p=>mp(p,0));if(al.length>2)pn.push(bt(ex?"Less":"+"+(al.length-2)+" more","mr xs",()=>{ex?S.ex.delete(l.workspace_id):S.ex.add(l.workspace_id);rl();}));kv.push(dv("fc",pn));}else kv.push(dv("em","No managed processes"));const pt=ar(l.ports),rt=ar(l.routes),ss=ar(l.states);kv.push(cp("Ports"),pt.length>0?dv("cs",pt.map(p=>{const k=(p.service||"")+":"+p.port;return p.listening?p.unmanaged?sp("pc ex",[dt("d5"),k,el("b",0,"EXT")]):sp("pc",[dt("d0"),k,p.latency_ms!=Z&&sp("t3 xs",p.latency_ms+"ms")]):sp("pc t3",[dt("d3"),k,"idle"]);})):dv("em","No ports"));if(rt.length>0)kv.push(cp("Routes"),dv("fc",rt.map(r=>{const u=ou(r.url);return u?dv("rt fr",[el("a","el",u.host+(u.pathname!="/"?u.pathname:"")+" ↗",{href:r.url,target:"_blank",rel:"noopener noreferrer"}),bt("⧉","cy fi",b=>ct(r.url).then(()=>fl(b,"✓"),cf),{"aria-label":"Copy URL"})]):dv("rt fr",[sp("m el",r.hostname)]);})));if(ss.length>0){const sn=jn(ss.map(s=>s.summary||s.driver+K+s.name));sn.push(l.is_primary?t3(" (primary)"):l.status=="stopped"&&t3(" (kept)"));kv.push(cp("State"),dv("st2",sn));}const eh=eu(l.editor_targets?.worktree_path||"",S.ed),eb=eh?el("a","bt g","↗ "+S.ed,{href:eh}):gh("Copy path",b=>ct(l.worktree_path).then(()=>fl(b,"Copied ✓"),cf)),sc=ar(l.snapshots).length,sb2=!l.is_primary&&dbS(l).length>0?gh(sc>0?["Snap",sp("m xs t3",""+sc)]:"Snap",b=>oSn(l,b),0,{"aria-haspopup":"dialog","aria-expanded":"false"}):Z;return el("article","cd"+(l.is_current?" cu":""),[dv("ch",[dv("fr g8",hb),dv("sb xs m",sb)]),dv("kvg",kv),dv("cf fb",[dv("fr",[bt([al.some(p=>p.mode!=IV)&&dt("d0 ps"),"Logs"],"bt sc",b=>oL(l,b)),eb]),dv("fr",[sb2,gh("Stop",b=>oS(l,b),"gd",{title:"Stop Lane"}),gh("⋯",b=>oMr(l,b),"ib",{"aria-label":"More","aria-haspopup":"menu","aria-expanded":"false"})])])],{"data-lane":l.workspace_id});},` +
  `rl=()=>{const ls=rp();if(!ls.length)return rc("lr",dv("pn epx",[el("h2","st","No Worktree Lanes Active"),dv("fc g8",[el("code","bd sk m","wtlane go feat-demo"),el("code","bd sk m",EX)])]));rc("lr",...ls.map(g=>dv("rg",[dv("rh fb",[dv("fr g10",[sp("w6",g.repo_name),sp("m t3 el",g.repo_root)]),t3(pl(g.lanes.length,"lane"))]),dv("gr",g.lanes.map(mc))])));},` +
  `rt=()=>{if(!S.sn?.proxy?.telemetry_available){tx("tc","Unavailable");return rc("tb",nt("Telemetry unavailable."));}` +
  `const rs=sq();tx("tc",rs.length+" recent");if(!rs.length)return rc("tb",nt("No proxied requests yet."));` +
  `const tb=el("tbody",0,rs.slice(0,50).map(r=>{const st=+r.status||0,tr=el("tr",st>=500?"r5":0,[["t3",ft(r.ts)],["t3",r.protocol=="ws"?"WS":r.method||"GET"],[0,r.slug||"?"],["tp el",r.pathname||"/"],[st>=500?"er w6":st>=400?"wn":st>=300?"t3":"ok",st],["tn",(+r.duration_ms||0)+"ms"]].map(([c,x])=>el("td",c,x)));ev(tr,"click",()=>{const ln=(S.sn?.lanes||[]).find(x=>mln(r,x));ln&&oL(ln,tr);});return tr;}));rc("tb",dv("tw",[el("table","tl",[el("thead",0,[el("tr",0,"Time,Method,Lane,Path,Status,Duration".split(",").map(h=>el("th",h=="Duration"?"tn":0,h)))]),tb])]));},` +
  `ra=()=>{sf();rSp();rk();rl();rt();},as=s=>{S.sn=s;S.rq=ar(s.recent_requests).slice(0,200);ra();},` +
  `at=d=>{if(!Array.isArray(d?.records))return;const sn=new Set();S.rq=[...d.records,...S.rq].filter(r=>{const k=r.ts+r.slug+r.pathname+r.status;return!sn.has(k)&&sn.add(k);}).slice(0,200);if(S.sn&&d.counts_60s){const p=d.counts_60s.per_lane_counts_60s||{};(S.sn.summary||={}).total_requests_60s=+d.counts_60s.total_requests_60s||0;if(S.sn.proxy)S.sn.proxy.telemetry_available=true;ar(S.sn.repos).forEach(g=>ar(g.lanes).forEach(l=>{l.requests_60s=+(p[l.workspace_id]??p[l.slug]??0)||0;}));rSp();rk();rl();}rt();},` +
  `ref=async n=>{const b=$("b-rf");b.disabled=true;try{as(await api("/api/snapshot"));n&&to("Refreshed","ok");}catch(e){er("Refresh failed",e);}finally{b.disabled=false;}},` +
  `cs=()=>{clearTimeout(S.tm);S.tm=0;S.es?.close();S.es=Z;if(!ES)return ss(0);const es=new ES("/api/events"),ok=()=>{S.at=0;ss(1);};S.es=es;ev(es,"open",ok);ev(es,"snapshot",e=>{ok();const d=jp(e);d&&as(d);});ev(es,"telemetry",e=>{ok();const d=jp(e);d&&at(d);});ev(es,"error",()=>{ss(0);if(S.es==es){es.close();S.es=Z;if(!S.tm)S.tm=setTimeout(()=>{S.tm=0;cs();},bo(S));}});},` +
  `ct=s=>navigator.clipboard?.writeText?navigator.clipboard.writeText(s):Promise.reject(new Error("No clipboard")),cf=()=>to("Copy failed","er"),` +
  `ce=async(l,b)=>{try{const r=await la(l,"/env-snippet");if(!r.snippet)return to("No ports","wn");await ct(r.snippet);to("Copied non-secret env","ok");b&&!b.classList?.contains("ib")&&fl(b,"Copied ✓");}catch(e){er("Copy failed",e);}},` +
  `xl=()=>{const L=S.L;clearTimeout(L.tm);L.tm=0;L.es?.close();L.es=Z;if(L.rid){caf(L.rid);L.rid=0;}L.q=[];},` +
  `hi=()=>{S.mg++;cP();xl();hd("drw",1);hd("mb",1);S.L.ln=S.ac=Z;try{S.ls?.focus?.();}catch{}S.ls=Z;},` +
  `sL=(c,x)=>rc("ls",dt(c),sp(0,x)),` +
  `sF=v=>{const L=S.L;L.fl=v;sa($("bf"),"aria-pressed",""+v);if(v){L.ms=0;hd("jp",1);$("lv").scrollTop=$("lv").scrollHeight;}L.es&&L.al&&sL(v?"d0 ps":"d3",v?"Live":"Paused");},` +
  `sE=(c,ti,ds,cd)=>{hd("lv",1);hd("jp",1);rc("le",c&&dt(c),el("b",0,ti),sp(0,ds),cd&&el("code","bd sk m",cd));hd("le",0);},` +
  `fL=()=>{const L=S.L;L.rid=0;if(!L.q.length)return;const b2=L.q.splice(0),lv=$("lv"),fr=D.createDocumentFragment();b2.forEach(it=>{fr.appendChild(renderAnsiLine(it.line,it));L.bf.push(stS(it.line));});if(L.bf.length>ML)L.bf.splice(0,L.bf.length-ML);hd("le",1);hd("lv",0);lv.appendChild(fr);while(lv.childNodes.length>ML)lv.firstChild.remove();if(L.fl)lv.scrollTop=lv.scrollHeight;else{L.ms+=b2.length;tx("jp","↓ "+pl(L.ms,"new line"));hd("jp",0);}},` +
  `rT=()=>{const L=S.L;rc("lt",...L.ps.map(p=>bt([dt(p.iv?"d4":p.al?"d0":"d3"),p.cd||p.id.slice(0,8)],"tb",()=>{p.id!=L.pid&&L.ln&&cL(L.ln,p.id,0);},{role:"tab","aria-selected":""+(p.id==L.pid)})));},` +
  `cL=(l,pid,kp)=>{xl();const L=S.L;L.pid=pid;L.fl=1;L.ms=0;sa($("bf"),"aria-pressed","true");hd("jp",1);hd("rc",1);if(!kp){L.bf=[];rc("lv");sE("d1 ps","Connecting…","");}sL("d1 ps","Connecting");const ip=lp(l).find(p=>p.procId==pid&&p.mode==IV);if(ip){L.al=!!ip.alive;rT();sL("d4","Interactive");return sE("d4","Interactive — no logs","");}if(!ES)return sE("d3","Unavailable","");const es=new ES("/api/lanes/"+enc(l.workspace_id)+"/logs/stream?tail=200"+(pid?"&proc="+enc(pid):""));L.es=es;ev(es,"meta",e=>{if(L.es!=es)return;const m=jp(e);if(!m)return;L.at=0;hd("rc",1);if(kp){L.bf=[];rc("lv");}const ps=ar(m.procs).map(p=>mkP(p,0));lp(l).forEach(p=>{if(p.mode==IV&&!ps.some(x=>x.id==p.procId))ps.push(mkP(p,1));});L.ps=ps;L.pid=m.proc_id||ps[0]?.id||"";L.al=!!m.alive;rT();if(!m.proc_id)return ps[0]?.iv?cL(l,ps[0].id,0):(sL("d3","Idle"),sE(0,"No logs","",EX));sL(!L.al?"d4":L.fl?"d0 ps":"d3",!L.al?"Exited":L.fl?"Live":"Paused");if(!L.bf.length)sE(0,"No output","");});ev(es,"log",e=>{if(L.es!=es)return;const d=jp(e);if(isS(d?.line)){L.q.push({line:d.line,stream:d.stream||"",ts:d.ts||""});if(!L.rid)L.rid=raf(fL);}});ev(es,"error",()=>{if(L.es!=es)return;es.close();L.es=Z;const d=bo(L);sL("d1","Reconnecting");tx("rm","Retry "+(d/1e3)+"s");hd("rc",0);L.tm=setTimeout(()=>{L.tm=0;L.ln==l&&cL(l,L.pid,1);},d);});},` +
  `oD=(k,t,lg,src)=>{hi();S.ls=src||Z;tx("dk",k);tx("dt",t);$("dh").className=lg?"dh":"dh dho";hd("d2",!lg);hd("lw",!lg);hd("df",!lg);hd("db",lg);if(!lg){rc("ls");hd("rc",1);}hd("drw",0);$("dx").focus?.();},` +
  `oL=(l,src)=>{oD("Logs",l.slug,1,src);const L=S.L;L.ln=l;L.at=0;L.ps=lp(l).map(p=>mkP(p,p.mode==IV));hd("bep",!gi(l));rT();cL(l,!L.ps.some(p=>!p.iv)&&L.ps[0]?.iv?L.ps[0].id:"",0);},` +
  `SC={error:"p3",warn:"p2"},` +
  `oDc=async(l,src)=>{oD("Doctor",l.slug,0,src);const g=S.mg;rc("db",nt("Running…"));try{const r=await la(l,"/doctor",{}),sm=r.summary||{},gr={};if(S.mg!=g)return;(r.checks||[]).forEach(c=>{(gr[c.category||"general"]||=[]).push(c);});rc("db",dv("fr g6",[P("p4 m",(sm.pass||0)+" pass"),P("p2 m",(sm.warn||0)+" warn"),P("p3 m",(sm.error||0)+" error")]),...Object.entries(gr).map(([k,is])=>fg([cp(k),...is.map(i=>{const sv=(i.severity||"pass").toLowerCase();return dv("bx bd",[dv("fb g8",[sp("m",i.id),P(SC[sv]||"p4",sv.toUpperCase())]),dv(0,i.message||""),i.fix_hint&&dv("sk m t2","Fix: "+i.fix_hint)]);})])));}catch(e){S.mg==g&&rc("db",nt("Doctor failed: "+e.message));}},` +
  `oM=(src,ti,sb,bd,okT,fn,o={})=>{hi();S.ls=src||Z;S.ac=fn||Z;const m=$("md"),ok=$("mo");sa(m,"role",o.al?"alertdialog":"dialog");$("mi").className="mic fi "+(o.icC||"p3");tx("mi",o.ic||"■");tx("mt",ti);tx("ms",sb||"");rc("my",...bd);tx(ok,okT);ok.className="bt "+(o.okC||"dg");ok.disabled=!!o.okD;ok.hidden=!!o.okH;hd("mb",0);$("mc").focus?.();},` +
  `rM=async(b,busy,lb,fn,inM)=>{b.disabled=true;tx(b,busy);$("re")?.remove();try{await fn();await ref(0);}catch(e){b.disabled=false;tx(b,lb);if(inM)$("my").prepend(dv("n2 fr ne",e.message,{id:"re"}));else to(e.message,"er");}},` +
  `oS=(l,src)=>{const ps=lp(l).filter(p=>p.alive),ex=(l.ports||[]).filter(p=>p.listening&&p.unmanaged),ck=el("input",0,Z,{type:"checkbox",id:"sk"}),bd=[fg([dv("fb g8",[cp(ps.length>0?"Stop "+ps.length:"No processes"),sp("m t3",["SIGTERM ▸ 5s ▸ ",sp("er","SIGKILL")])]),l2(ps.length>0?ps.map(p=>mp(p,1)):[ml("d3",t3("Ports released."))])]),ex.length>0&&dv("n2 fr nw",["!",sp(0,[el("b","m",ex.map(p=>":"+p.port).join(", "))," external"])]),el("label","ck fr",[ck,"Keep state ",sp("m t3","--keep-state")])];oM(src,"Stop "+l.slug+"?",l.worktree_path,bd,"Stop Lane",b=>rM(b,"Stopping…","Stop Lane",async()=>{await la(l,"/down",{keep_state:!!ck.checked});hi();to("Stopped "+l.slug,"ok");}));},` +
  `oR=(l,src)=>{if(l.is_primary)return to("Primary-DB Fuse","wn");const sr=(l.states||[]).map(s=>ml("d2",sp("el",s.summary||s.name),s.driver)),bd=[fg([cp("Reset"),l2(sr.length>0?sr:[ml("d2",t3("Isolated state"))])]),dv("n2 fr bd sk t2",[sp("ok","✓"),"Primary-DB Fuse active. Snapshot saved first."])];oM(src,"Reset "+l.slug+"?","Snapshot saved first.",bd,"Reset Database",b=>rM(b,"Resetting…","Reset Database",async()=>{await la(l,"/reset",{});hi();to("Reset "+l.slug,"ok");},1),{al:1,ic:"⛁"});},` +
  `oG=async src=>{oM(src,"GC Cleanup","Reclaim orphans.",[nt("Scanning…")],"Reclaim Orphans",0,{ic:"↻",icC:"p2",okC:"pi",okH:1,okD:1});const g=S.mg;try{const r=await api("/api/gc/preview");if(S.mg!=g)return;const or=ar(r.orphans);if(!or.length)return rc("my",nt("No orphans."));rc("my",cp(pl(or.length,"orphan")),l2(or.map(o=>ml("d1",sp("el",o.slug+K+o.worktree_path),"slot "+o.slot))));const ok=$("mo");ok.hidden=false;ok.disabled=false;S.ac=b=>rM(b,"Reclaiming…","Reclaim Orphans",async()=>{const g2=await api("/api/gc",{});hi();to("GC reclaimed "+pl(+g2.cleaned_count||0,"orphan"),"ok");});}catch(e){S.mg==g&&rc("my",nt("GC failed: "+e.message));}};` +
  `on("b-th",()=>{const c=gs(TK),n=c==DK?LT:c==LT?Z:DK;sT(n);try{n?localStorage.setItem(TK,n):localStorage.removeItem(TK);}catch{}});` +
  `on("b-rf",()=>ref(1));on("b-gc",e=>oG(e.currentTarget));on("rf",e=>{S.rp=e.target.value||"";ra();},"change");` +
  `on("bep",e=>S.L.ln&&cpP(S.L.ln,e.currentTarget));on("bf",()=>sF(!S.L.fl));on("jp",()=>sF(1));` +
  `on("bc",e=>{const b=e.currentTarget;ct(S.L.bf.join("\\n")).then(()=>fl(b,"Copied ✓"),cf);});` +
  `on("bl",()=>{S.L.bf=[];S.L.ms=0;hd("jp",1);rc("lv");sE(0,"Cleared","");});on("br",()=>{S.L.ln&&cL(S.L.ln,S.L.pid,1);});` +
  `on("lv",()=>{const lv=$("lv"),ds=lv.scrollHeight-lv.scrollTop-lv.clientHeight;if(S.L.fl&&ds>24)sF(0);else if(!S.L.fl&&ds<=8)sF(1);},"scroll");` +
  `on("mo",e=>S.ac?.(e.currentTarget));["dx","mx","mc"].forEach(i=>on(i,hi));["drw","mb"].forEach(i=>on(i,e=>{e.target==$(i)&&hi();}));` +
  `ev(D,"click",e=>{const p=$("pop");if(!p.hidden&&!p.contains?.(e.target)&&e.target!=S.pb&&!S.pb?.contains?.(e.target))cP();});` +
  `ev(D,"keydown",e=>{if(e.key=="Escape"){const p=$("pop");p.hidden?hi():cP();}});` +
  `const se=gs(EK);if(se=="VS Code"||se=="Cursor")S.ed=se;sT(gs(TK));ref(0);cs();})();`;

/**
 * Renders the self-contained, zero-dependency Swiss Minimalist wtlane v0.5.0 War Room
 * Control Tower single-page web application with per-request CSP nonce and embedded CSRF meta tag.
 */
export function renderControlTowerPage(csrfToken: string, nonce: string): string {
  const safeCsrf = escapeHtmlAttr(csrfToken);
  const safeNonce = escapeHtmlAttr(nonce);

  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="wtlane-csrf" content="${safeCsrf}"><title>wtlane Control Tower</title>` +
    `<link rel="icon" type="image/svg+xml" href="${CONTROL_TOWER_FAVICON}"><style>${CONTROL_TOWER_CSS}</style></head><body>` +
    `<header class="hd fb"><div class="fr g8">` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 84" width="27" height="18" fill="none" aria-label="wtlane">` +
    `<line x1="17" y1="42" x2="111" y2="42" stroke="currentColor" stroke-width="7" stroke-linecap="round"/>` +
    `<path d="M21.5 66H38.5Q46 66 50.5 60L77.5 24Q82 18 89.5 18H106.5" stroke="currentColor" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="21.5" cy="66" r="8" fill="#F97316"/><circle cx="106.5" cy="18" r="8" fill="#F97316"/></svg>` +
    `<span class="w6">wtlane</span><span class="t3">/</span><span class="t2">Control Tower</span></div>` +
    `<div class="fr g6"><span id="lvs" class="fi g6 m t2" role="status"><span id="sd" class="dt d1"></span><span id="sl">Reconnecting</span><span id="pxi" class="t3 xs"></span></span>` +
    `<select id="rf" class="sl hs" aria-label="Repository"><option value="">All repositories</option></select>` +
    `<button id="b-gc" class="bt" type="button">GC Cleanup<span id="gcb" class="cb m" hidden>0</span></button>` +
    `<button id="b-rf" class="bt ib" type="button" aria-label="Refresh">↻</button>` +
    `<button id="b-th" class="bt ib" type="button" aria-label="Theme">◐</button></div></header>` +
    `<main id="app" class="sh" data-wtlane-control-tower="ready">` +
    `<section class="pn ks4" aria-label="Summary">` +
    `<div class="kp"><span class="cp">Lanes</span><span id="ka" class="kv el">0</span><span id="kas" class="ks el"></span></div>` +
    `<div class="kp"><span class="cp">Processes</span><span id="kp" class="kv el">0</span><span id="kps" class="ks el"></span></div>` +
    `<div class="kp"><span class="cp">Memory</span><span id="km" class="kv el">—</span><span id="kms" class="ks el"></span></div>` +
    `<div class="kp"><span class="cp">Requests · 60s</span><span id="kr" class="kv el">0</span><span id="krs" class="ks el"></span></div>` +
    `</section><section><div class="sd fb"><h2 class="st">Lanes</h2></div><div id="lr"></div></section>` +
    `<section><div class="sd fb"><h2 class="st">Live Traffic</h2><span id="tc" class="m t3">0 recent</span></div><div id="tb" class="pn"></div></section>` +
    `<footer id="ft" class="ft" hidden></footer>` +
    `</main>` +
    `<div id="pop" class="pop" hidden role="dialog"></div>` +
    `<div id="drw" class="bk dw" hidden><aside class="dr s2" role="dialog" aria-modal="true" aria-labelledby="dt">` +
    `<div id="dh" class="dh"><div class="fr g10"><span id="dk" class="cp">Logs</span><h3 id="dt" class="st el"></h3><span id="ls" class="fi g6 xs t2 ma"></span>` +
    `<button id="dx" class="bt g ib" type="button" aria-label="Close">×</button></div>` +
    `<div id="d2" class="dr2 fb g8"><div id="lt" class="tbs" role="tablist"></div><div class="fr g6">` +
    `<button id="bep" class="bt g" type="button" hidden>Copy Error Pack</button>` +
    `<button id="bf" class="bt g tg" type="button" aria-pressed="true">⤓ Follow</button>` +
    `<button id="bc" class="bt g" type="button">⧉ Copy</button>` +
    `<button id="bl" class="bt g" type="button">Clear</button></div></div></div>` +
    `<div id="rc" class="br fr g8" hidden><span class="dt d1"></span><span id="rm"></span><button id="br" class="bt ma" type="button">Retry</button></div>` +
    `<div id="lw" class="lw"><div id="lv" class="lg" role="log" aria-label="Logs"></div><div id="le" class="epx" hidden></div><button id="jp" class="jp s2" type="button" hidden></button></div>` +
    `<div id="df" class="df fb xs"><span class="el">Redacted · 200 lines · <span class="m">wtlane logs -f</span></span></div>` +
    `<div id="db" class="mb" hidden></div></aside></div>` +
    `<div id="mb" class="bk" hidden><div id="md" class="md bd s2" role="dialog" aria-modal="true" aria-labelledby="mt">` +
    `<div class="mh"><div id="mi" class="mic fi p3">■</div><div class="f10"><h3 id="mt" class="st"></h3><div id="ms" class="m t3 el"></div></div>` +
    `<button id="mx" class="bt g ib" type="button" aria-label="Close">×</button></div>` +
    `<div id="my" class="mb"></div>` +
    `<div class="mf"><button id="mc" class="bt" type="button">Cancel</button><button id="mo" class="bt dg" type="button"></button></div></div></div>` +
    `<div id="tr" class="tr" aria-live="polite"></div>` +
    `<script nonce="${safeNonce}">${CONTROL_TOWER_SCRIPT}</script></body></html>\n`
  );
}
