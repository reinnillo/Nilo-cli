import { createServer } from "node:http";
import { buildConsumerStatus } from "./consumer-status.mjs";

// Numeric loopback literals avoid delegating the network boundary to name resolution.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const PUBLIC_ERRORS = new Set(["HARNESS_NOT_INSTALLED", "STATUS_SOURCE_INVALID", "STATUS_SOURCE_INCONSISTENT"]);

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

function html(response) {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(dashboardHtml());
}

function script(response) {
  response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
  response.end(dashboardClientScript());
}

function publicError(error) {
  return PUBLIC_ERRORS.has(error?.code) ? error.code : "STATUS_SOURCE_INVALID";
}

/**
 * Starts a read-only dashboard bound only to loopback. The browser client has
 * one data source: GET /api/v1/status, whose successful payload is exactly the
 * public consumer-status projection.
 */
export async function startDashboard({ project = ".", host = "127.0.0.1", port = 0 } = {}) {
  if (!LOOPBACK_HOSTS.has(host)) throw new Error("DASHBOARD_LOOPBACK_REQUIRED");
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET", "cache-control": "no-store" });
      response.end();
      return;
    }
    if (url.pathname === "/") return html(response);
    if (url.pathname === "/dashboard.js") return script(response);
    if (url.pathname !== "/api/v1/status") {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end();
      return;
    }
    try { json(response, 200, await buildConsumerStatus(project)); }
    catch (error) { json(response, 422, { error: { code: publicError(error) } }); }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  return { server, url: `http://${host === "::1" ? "[::1]" : host}:${address.port}/`, close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

export function dashboardHtml() {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Harness local</title><style>
body{font:16px system-ui,sans-serif;max-width:1100px;margin:auto;padding:1rem;color:#18212f;background:#fff}button,input{font:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible{outline:3px solid #075985;outline-offset:2px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem}.card,.unit,details{border:1px solid #718096;border-radius:.4rem;padding:.8rem;margin:.6rem 0}.status{font-weight:700}.blocked{border-left:5px solid #9a3412}.done{border-left:5px solid #166534}.muted{color:#475569}.error{border:2px solid #991b1b;padding:1rem}.progress{height:1rem;background:#e2e8f0}.progress>span{display:block;height:100%;background:#166534}.unit button{background:none;border:0;text-align:left;padding:0}.deps li{margin:.4rem 0}@media(max-width:650px){.grid{grid-template-columns:1fr}}</style></head><body><main><h1>Harness local</h1><p id="announcement" aria-live="polite">Cargando estado local</p><div id="app" aria-busy="true"><p>Cargando estado local</p></div></main><script type="module" src="/dashboard.js"></script></body></html>`;
}

export function dashboardClientScript() {
  return `const app=document.querySelector('#app'),announce=document.querySelector('#announcement');let state=null,filter='',focusedError=null;let expanded=new Map();
const esc=v=>String(v).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;'}[c]));
const label=s=>s.replaceAll('_',' ');const localTime=iso=>new Date(iso).toLocaleString();
function help(){return '<details><summary>Ver comandos de Harness</summary><p>Las operaciones se realizan en la terminal con el CLI y sus gates. Esta vista no ejecuta acciones ni modifica trabajo.</p></details>'}
function empty(){return '<section class="card"><h2>Aún no hay units que mostrar</h2><p>El Harness está listo, pero todavía no hay trabajo registrado.</p>'+help()+'</section>'}
function error(code){const data=code==='HARNESS_NOT_INSTALLED'?['Harness no está instalado en este proyecto','Instálalo desde la terminal y vuelve a intentar.']:code==='STATUS_SOURCE_INVALID'||code==='STATUS_SOURCE_INCONSISTENT'?['No se puede mostrar un estado confiable','Ejecuta el diagnóstico en la terminal y vuelve a intentar.']:code==='INCOMPATIBLE'?['Esta versión del dashboard no entiende el estado recibido','Actualiza Harness desde el flujo de instalación.']:['No se pudo conectar al dashboard local','Vuelve a la terminal y confirma que el dashboard esté disponible.'];return '<section class="error" tabindex="-1" role="alert"><h2>'+data[0]+'</h2><p>'+data[1]+'</p><button id="retry">Reintentar</button></section>'}
function selected(unit){return !filter||unit.id.toLowerCase().includes(filter.toLowerCase())}
function toggleId(kind,id){return kind+'-'+id.replace(/[^a-zA-Z0-9_-]/g,'-')}
function treeButton(id,key,labelText,isOpen){return '<button class="tree-toggle" data-target="'+esc(id)+'" data-key="'+esc(key)+'" aria-controls="'+esc(id)+'" aria-expanded="'+isOpen+'">'+labelText+'</button>'}
function units(phase){const visible=phase.units.filter(selected);if(!visible.length)return '';return '<div role="region">'+visible.map(u=>'<article class="unit '+(u.status==='BLOCKED'?'blocked':u.status==='DONE'?'done':'')+'"><button class="unit-detail" data-id="'+esc(u.id)+'"><strong>'+esc(u.id)+'</strong> <span class="status">'+esc(label(u.status))+'</span></button><p>Depende de: '+(u.depends_on.length?u.depends_on.map(esc).join(', '):'ninguna')+'</p></article>').join('')+'</div>'}
function phaseTree(data,initiative,phase){const phaseKey='phase:'+initiative.id+':'+phase.id,region=toggleId('phase',initiative.id+'-'+phase.id),hasCurrent=phase.units.some(u=>u.id===data.current.work_item_id),open=expanded.has(phaseKey)?expanded.get(phaseKey):hasCurrent,content=units(phase);if(!content)return '';return '<section class="phase">'+treeButton(region,phaseKey,'<strong>'+esc(phase.id)+'</strong> — '+esc(label(phase.status)),open)+'<div id="'+esc(region)+'" class="tree-region" role="region" aria-label="'+esc(initiative.id+' '+phase.id)+'"'+(open?'':' hidden')+'>'+content+'</div></section>'}
function initiatives(data){return data.initiatives.map(i=>{const children=i.phases.map(p=>phaseTree(data,i,p)).join('');if(!children)return '';const key='initiative:'+i.id,region=toggleId('initiative',i.id),hasCurrent=i.phases.some(p=>p.units.some(u=>u.id===data.current.work_item_id)),open=expanded.has(key)?expanded.get(key):hasCurrent;return '<section class="initiative">'+treeButton(region,key,'<strong>'+esc(i.id)+'</strong> <span class="status">'+esc(label(i.status))+'</span>',open)+'<div id="'+esc(region)+'" class="tree-region" role="region" aria-label="'+esc(i.id)+'"'+(open?'':' hidden')+'>'+children+'</div></section>'}).join('')||'<p class="muted">No hay coincidencias.</p>'}
function render(data){const s=data.summary;if(data.schema_version!=='1.0.0')return fail('INCOMPATIBLE');focusedError=null;const percentage=s.completion.denominator?Math.round(100*s.completion.numerator/s.completion.denominator):null;app.setAttribute('aria-busy','false');app.innerHTML='<section class="card"><p><strong>'+esc(data.project.name)+'</strong> · '+esc(data.project.adoption_mode)+'</p><p><time datetime="'+esc(data.generated_at)+'" title="'+esc(data.generated_at)+'">Actualizado: '+esc(localTime(data.generated_at))+'</time></p><button id="refresh">Actualizar estado</button></section>'+(s.units_total===0&&data.current.status==='IDLE'?empty():'<section class="grid"><div class="card"><strong>'+s.units_done+' / '+s.units_total+'</strong><br>units completadas</div><div class="card"><strong>'+s.units_remaining+'</strong><br>units restantes</div><div class="card"><strong>'+s.blocked_units+'</strong><br>units bloqueadas</div></section>'+(percentage===null?'':'<div class="progress" role="progressbar" aria-label="Progreso de units" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+percentage+'"><span style="width:'+percentage+'%"></span></div>')+'<section class="card"><h2>Trabajo actual</h2><p>'+ (data.current.status==='IDLE'?'No hay trabajo activo':esc(data.current.work_item_id)+' — '+esc(label(data.current.status)))+'</p></section><label>Filtrar por id <input id="filter" value="'+esc(filter)+'"></label>'+initiatives(data)+'<section><h2>Dependencias</h2><ul class="deps">'+data.dependencies.map(d=>'<li data-dep="'+esc(d.from)+' '+esc(d.to)+'">'+esc(d.from)+' espera '+esc(d.to)+'</li>').join('')+'</ul></section>'+help());announce.textContent='Estado local actualizado';bind(data)}
function detail(data,id){const u=data.initiatives.flatMap(i=>i.phases).flatMap(p=>p.units).find(v=>v.id===id);if(!u)return;app.innerHTML='<button id="back">Volver a la lista</button><section class="card"><h2>'+esc(u.id)+'</h2><p class="status">'+esc(label(u.status))+'</p><p>Depende de: '+(u.depends_on.length?u.depends_on.map(esc).join(', '):'ninguna')+'</p></section>';document.querySelector('#back').focus();document.querySelector('#back').onclick=()=>render(data)}
function bind(data){document.querySelector('#refresh')?.addEventListener('click',load);document.querySelector('#filter')?.addEventListener('input',e=>{filter=e.target.value;render(data);document.querySelector('#filter').focus()});document.querySelectorAll('.unit-detail').forEach(b=>b.onclick=()=>detail(data,b.dataset.id));document.querySelectorAll('.tree-toggle').forEach(button=>{const activate=()=>{const region=document.querySelector('#'+button.dataset.target);const open=button.getAttribute('aria-expanded')!=='true';button.setAttribute('aria-expanded',String(open));region.hidden=!open;expanded.set(button.dataset.key,open)};button.addEventListener('click',activate);button.addEventListener('keydown',event=>{if(event.key==='Escape'){const region=document.querySelector('#'+button.dataset.target);button.setAttribute('aria-expanded','false');region.hidden=true;expanded.set(button.dataset.key,false);button.focus();event.preventDefault()}else if(event.key==='Enter'||event.key===' '){activate();event.preventDefault()}})});const term=filter.toLowerCase();if(term)document.querySelectorAll('[data-dep]').forEach(item=>{if(item.dataset.dep.toLowerCase().includes(term))item.style.background='#fef3c7'})}
function fail(code){state=null;app.setAttribute('aria-busy','false');const shouldFocus=focusedError!==code;focusedError=code;app.innerHTML=error(code);announce.textContent='No se pudo cargar el estado local';const node=app.querySelector('[role=alert]');if(shouldFocus)node.focus();document.querySelector('#retry').onclick=load}
async function load(){app.setAttribute('aria-busy','true');announce.textContent='Cargando estado local';try{const r=await fetch('/api/v1/status',{cache:'no-store'});const body=await r.json();if(!r.ok)return fail(body?.error?.code);state=body;render(body)}catch{fail('CONNECTION')}}load();`;
}
