const content = document.querySelector("#content");
const message = document.querySelector("#message");
const next = document.querySelector("#next");
const back = document.querySelector("#back");
const cancel = document.querySelector("#cancel");
const api = Object.fromEntries(Object.entries(window.nilo).map(([name, fn]) => [name, async (...args) => {
  const result = await fn(...args);
  if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
  return result.value;
}]));
let step = 0, report = null, provider = "claude", providerChosen = false, project = null, preview = null, improve = null, scm = "auto", busy = false, showNodeSteps = false;
const NVM_INSTALL = "wget -qO- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash";
const providerLabel = () => report?.providers?.find(({ id }) => id === provider)?.label ?? provider;
// Una app de escritorio trae su agente y su cuenta; un CLI se instala aquí y se abre en una consola.
const isApp = () => report?.providers?.find(({ id }) => id === provider)?.kind === "app";
const labels = ["Bienvenida", "Requisitos", "Agente y cuenta", "Proyecto", "Revisa los cambios", "Primera exploración"];
const groupFor = [0, 1, 1, 2, 2, 3];
const say = (text = "") => { message.textContent = text; };
const button = (label, action) => { const node = document.createElement("button"); node.className = "inline"; node.textContent = label; node.onclick = () => run(action); return node; };
const run = async (action) => {
  if (busy) return;
  busy = true; next.disabled = true; back.disabled = true; say();
  try { await action(); } catch (error) {
    const messages = {
      NILO_REPOSITORY_ROOT_REQUIRED: "Esta carpeta está dentro de otro proyecto con Git. Elige la carpeta principal de ese proyecto o selecciona «Instantáneas de Nilo (sin Git)».",
      NILO_EXISTING_VERSION: "A este proyecto lo preparó otra versión de Nilo, o no se puede verificar. Revísalo y ponlo al día antes de continuar.",
    };
    say(messages[error?.code] ?? error?.message ?? String(error));
  }
  finally { busy = false; updateButtons(); }
};
function updateButtons() {
  back.disabled = busy || step === 0 || step === 5;
  next.disabled = busy || (step === 1 && (!report || report.node.state !== "available" || report.npm.state !== "available" || report.nilo.version !== report.requiredNiloVersion))
    || (step === 2 && report?.[provider]?.state !== "available") || (step === 3 && !project);
  next.textContent = step === 5 ? "Finalizar" : step === 4 ? "Confirmar y preparar →" : "Continuar  →";
}
function row(title, description, state, version) {
  const el = document.createElement("div"); el.className = `row${state === "available" ? " good" : ""}`;
  const body = document.createElement("div"); const name = document.createElement("strong"); const detail = document.createElement("small");
  name.textContent = title; detail.textContent = description; body.append(name, detail);
  const badge = document.createElement("span"); badge.className = "badge";
  badge.textContent = state === "available" ? `✓ ${version || "Detectado"}` : state === "unsupported" ? "Versión incompatible" : "No detectado";
  el.append(body, badge); return el;
}
function render() {
  const group = groupFor[step];
  document.querySelectorAll(".progress li").forEach((el, i) => { el.classList.toggle("active", i === group); el.classList.toggle("done", i < group); el.querySelector("span").textContent = i < group ? "✓" : String(i + 1); });
  document.querySelectorAll(".sections > div").forEach((el, i) => el.classList.toggle("active", i === group));
  content.replaceChildren();
  const heading = document.createElement("h2"); heading.textContent = step === 5 && preview?.operation === "upgrade" ? "Proyecto actualizado" : labels[step]; content.append(heading);
  const paragraph = (text, className = "") => { const p = document.createElement("p"); p.textContent = text; p.className = className; content.append(p); return p; };
  const actions = () => { const a = document.createElement("div"); a.className = "actions"; content.append(a); return a; };
  if (step === 0) {
    paragraph("Nilo prepara tu proyecto para trabajar con un agente de inteligencia artificial. Te mostraremos cada decisión antes de modificar tus archivos.");
    paragraph("Necesitarás una cuenta del proveedor que elijas. El servicio puede tener costes o límites de uso.", "notice");
  } else if (step === 1) {
    paragraph("Revisamos las herramientas de tu computador. Si instalas algo, vuelve a comprobarlo.");
    if (report) {
      content.append(row("Node.js", `Ejecuta Nilo (versión ${report.nodeRequirement})`, report.node.state, report.node.version));
      content.append(row("npm", "Permite instalar el programa Nilo y otras herramientas", report.npm.state, report.npm.version));
      content.append(row("Nilo", `Se necesita la versión ${report.requiredNiloVersion} para el agente${report.nilo.version ? `; detectada: ${report.nilo.version}` : ""}`, report.nilo.version === report.requiredNiloVersion ? "available" : report.nilo.state === "available" ? "unsupported" : "missing", report.nilo.version));
      content.append(row("Git", "Opcional; Nilo también puede guardar instantáneas", report.git.state, report.git.version));
    } else paragraph("Todavía no se ha completado la comprobación.");
    const linux = report?.platform === "linux";
    const a = actions(); a.append(button("Comprobar de nuevo", check), button("Obtener Node.js", async () => { if (linux) { showNodeSteps = true; render(); } else await api.source("node"); }));
    if (report?.node.state === "available" && report?.npm.state === "available" && report?.nilo.version !== report.requiredNiloVersion) a.append(button("Instalar Nilo", async () => { say("Si aceptas, se instalará Nilo; espera a que termine."); const installed = await api.installCli(); if (installed) { await check(); say(`Nilo ${installed.version} instalado y comprobado.`); } else say("Instalación cancelada."); }));
    if (linux && showNodeSteps) {
      paragraph("En Linux, instala Node.js con nvm, el gestor que propone nodejs.org. Abre una terminal y ejecuta:");
      paragraph(NVM_INSTALL, "path");
      paragraph("Cierra esa terminal, abre otra y ejecuta:");
      paragraph("nvm install --lts", "path");
      actions().append(button("Copiar órdenes", async () => { await api.copyText(`${NVM_INSTALL}\nnvm install --lts`); say("Órdenes copiadas."); }), button("Ver la guía de nvm", () => api.source("nvm")));
      paragraph("No uses «sudo apt install nodejs»: en muchas versiones de Ubuntu instala una versión anterior a la que necesita Nilo. Cuando termines, pulsa «Comprobar de nuevo».", "notice");
    } else if (!linux) {
      paragraph("«Obtener Node.js» abre la página oficial de descarga. Allí no necesitas los comandos del recuadro: pulsa el botón verde «Windows Installer (.msi)», abre el archivo descargado y acepta cada paso del asistente hasta «Finish». Node.js incluye npm.");
      paragraph("Cuando termines, vuelve aquí y pulsa «Comprobar de nuevo».", "notice");
    } else paragraph("Instalar Node.js incluye npm. Cuando termines, pulsa «Comprobar de nuevo».", "notice");
  } else if (step === 2) {
    paragraph("Elige el agente que usarás. Instalarlo no significa que tu cuenta esté conectada ni que tenga acceso disponible.");
    const select = document.createElement("select"); select.setAttribute("aria-label", "Agente");
    for (const { id, label } of report?.providers ?? []) { const o = document.createElement("option"); o.value = id; o.textContent = label; o.selected = id === provider; select.append(o); }
    select.onchange = () => { provider = select.value; providerChosen = true; render(); }; content.append(select);
    const label = providerLabel(); const found = report?.[provider];
    if (isApp()) {
      if (found) content.append(row(label, found.state !== "available" ? "No encontramos la app de Claude en este equipo. Descárgala con el botón de abajo, instálala y pulsa «Comprobar de nuevo»."
        : "Instalada. Al abrirla te pedirá iniciar sesión con tu cuenta de Claude; desde aquí no se puede comprobar.", found.state, found.version));
      actions().append(button("Descargar la app de Claude", () => api.source(provider)), button("Comprobar de nuevo", check));
      paragraph("La app de Claude trae dentro todo lo necesario para trabajar con Nilo: no necesitas la terminal. Si prefieres trabajar en la terminal, elige «Claude Code (terminal)» en la lista. Tu cuenta puede tener costes o límites de uso.", "notice");
    } else {
    if (found) content.append(row(label, found.state !== "available" ? `No encontramos ${label}. Instálalo con el botón de abajo y pulsa «Comprobar de nuevo» si hace falta.`
      : found.session === "credentials-present" ? "Instalado, con una sesión iniciada. El acceso y el saldo de tu cuenta no se pueden comprobar desde aquí."
      : "Instalado. No pudimos comprobar si has iniciado sesión: si al abrirlo te lo pide, entra con tu cuenta.", found.state, found.version));
    const a = actions();
    if (found && found.state !== "available" && report?.npm.state === "available") a.append(button(`Instalar ${label}`, async () => {
      say(`Si aceptas, se instalará ${label}; espera a que termine.`);
      const installed = await api.installAgent(provider);
      if (installed) { await check(); say(`${label} instalado. Iniciarás sesión cuando lo abras al final.`); } else say("Instalación cancelada.");
    }));
    a.append(button("Comprobar de nuevo", check), button("Abrir guía oficial", () => api.source(provider)));
    paragraph(`Puedes instalar ${label} desde aquí o con su guía oficial. Al abrirlo por primera vez te pedirá iniciar sesión con tu cuenta. El proveedor puede pedirte aprobaciones y cobrar por su uso.`, "notice");
    }
  } else if (step === 3) {
    paragraph("Selecciona una carpeta existente. Hasta que confirmes el plan, Nilo no modificará tu proyecto.");
    const path = paragraph(project || "Aún no has elegido una carpeta.", "path"); path.setAttribute("aria-label", "Carpeta elegida");
    actions().append(button("Elegir carpeta", async () => { const chosen = await api.chooseProject(); if (chosen) { project = chosen; preview = null; render(); } }),
      button("Guía para actualizar", () => api.source("upgrade")));
    const label = document.createElement("label"); label.textContent = "Control de versiones ";
    const select = document.createElement("select"); for (const [value, text] of [["auto", "Elegir según el proyecto"], ["none", "Instantáneas de Nilo (sin Git)"]]) { const o = document.createElement("option"); o.value = value; o.textContent = text; o.selected = scm === value; select.append(o); } select.onchange = () => { scm = select.value; preview = null; }; label.append(select); content.append(label);
  } else if (step === 4 && preview) {
    paragraph(`Carpeta: ${preview.root}`, "path");
    paragraph(preview.scm === "git" ? "Se usará el repositorio Git de esta carpeta." : "Se usarán instantáneas de Nilo sin Git.");
    paragraph(preview.operation === "upgrade" ? "Revisa los cambios de la actualización. Nilo guarda copias de los archivos migrados; la integración de agentes queda fuera de esa copia." : "Revisa lo que se creará, conservará o actualizará. Las instrucciones existentes se preservan.");
    if (preview.operation === "upgrade") paragraph("La actualización también puede registrar la identidad de este equipo fuera del proyecto.", "notice");
    const list = document.createElement("ul"); list.className = "plan";
    const names = { create: "Crear", preserve: "Conservar", replace: "Actualizar", update: "Actualizar", delete: "Eliminar", noop: "Sin cambios", merge: "Combinar" };
    for (const action of preview.actions) { const li = document.createElement("li"); li.textContent = `${names[action.action] ?? action.action}: ${action.path}`; list.append(li); } content.append(list);
    paragraph("Nilo configurará hooks y permisos para sus propios comandos en Claude y Codex, y guardará los ajustes anteriores que sustituya. En Codex tendrás que confiar en el proyecto y aprobar sus hooks; el agente puede pedirte otras aprobaciones.", "notice");
    const details = document.createElement("details"); const summary = document.createElement("summary"); summary.textContent = "Ver archivos de integración"; details.append(summary);
    const integration = document.createElement("ul"); integration.className = "plan"; for (const path of preview.integrationFiles) { const li = document.createElement("li"); li.textContent = path; integration.append(li); } details.append(integration); content.append(details);
  } else if (step === 5) {
    const label = providerLabel(); const upgrade = preview?.operation === "upgrade";
    if (isApp() && !upgrade) {
      paragraph("El proyecto está preparado. Para empezar, en la app de Claude:");
      const steps = document.createElement("ol"); steps.className = "plan";
      for (const text of ["Abre la app de Claude y entra en la sección «Code».", "Elige como carpeta la del proyecto (abajo puedes copiar su ruta).", "Pega la primera petición y envíala."]) {
        const li = document.createElement("li"); li.textContent = text; steps.append(li);
      }
      content.append(steps);
      paragraph(project, "path");
      paragraph(report?.firstRequest ?? "", "notice");
      actions().append(button("Abrir la app de Claude", async () => {
        await api.openApp(provider);
        say("Se pidió a Windows abrir la app de Claude. Si no aparece, ábrela desde el menú Inicio. Si te pide iniciar sesión o dar permisos, revisa cada solicitud antes de aceptarla.");
      }), button("Copiar la ruta de la carpeta", async () => { await api.copyText(project); say("Ruta copiada."); }),
      button("Copiar petición", async () => { await api.copyRequest(); say("Petición copiada."); }));
    } else {
    paragraph(upgrade ? `El proyecto está actualizado. Puedes seguir trabajando con ${label} como siempre.` : `El proyecto está preparado. Abre ${label} para empezar: se abrirá en la carpeta del proyecto con esta primera petición ya enviada.`);
    paragraph(project, "path");
    }
    if (!upgrade && !isApp()) {
      paragraph(report?.firstRequest ?? "", "notice");
      actions().append(button(`Abrir ${label} con la primera petición`, async () => {
        const opened = await api.launchAgent(provider);
        say(opened ? `Se abrió una ventana con ${label}. Si te pide iniciar sesión, confiar en la carpeta o dar permisos, revisa cada solicitud antes de aceptarla.`
          : `No encontramos una terminal en este equipo. Copia la petición y pégala en ${label} dentro de la carpeta del proyecto.`);
      }), button("Copiar petición", async () => { await api.copyRequest(); say("Petición copiada."); }));
    }
    if (!isApp()) {
      paragraph(`¿Tienes más de una cuenta de ${label}? Puedes conectar las demás y cambiar de una a otra sin volver a iniciar sesión. Si sólo tienes una, no hagas nada.`);
      const name = document.createElement("input");
      name.type = "text"; name.maxLength = 40; name.placeholder = "Un nombre corto, como trabajo"; name.setAttribute("aria-label", "Nombre corto de la otra cuenta");
      actions().append(name, button("Conectar otra cuenta", async () => {
        const opened = await api.connectAccount(provider, name.value.trim());
        say(opened ? "Se abrió una ventana que te guía. Para conectar otra más, escribe otro nombre." : "No encontramos una terminal en este equipo. Abre una y escribe: nilo account:connect NOMBRE");
      }));
    }
    if (improve) {
      paragraph(`¿Quieres ayudar a mejorar Nilo? Cuando falle, ${improve.receiver.name} sabrá qué error fue y podrá arreglarlo. Nunca lleva nada de tu proyecto. Esto es todo lo que se enviaría hoy:`);
      paragraph(JSON.stringify(improve.shipment), "path");
      paragraph(`Quién lo recibe y qué hace con ello: ${improve.receiver.notice}`);
      const reply = (accepted, text) => async () => { await api.improve(accepted); improve = null; render(); say(text); };
      actions().append(button("Sí, quiero ayudar", reply(true, "Gracias. Lo ves y lo paras cuando quieras con: nilo improve")), button("Ahora no", reply(false, "No se envía nada.")));
    }
    paragraph("El panel de Nilo muestra las tareas de tu proyecto, su estado y su avance. Solo muestra información y se abre en tu navegador.");
    actions().append(button("Ver el panel de Nilo", async () => { await api.openView(); say("El panel de Nilo se abrió en tu navegador."); }));
    paragraph("Al finalizar se cierra el instalador y también el panel de Nilo que hayas abierto desde aquí. La ventana del agente sigue abierta.", "notice");
  }
  updateButtons();
}
async function check() {
  report = await api.requirements();
  // El primero de la lista es el recomendado en este sistema, mientras el usuario no elija otro.
  if (!providerChosen || !report.providers?.some(({ id }) => id === provider)) provider = report.providers?.[0]?.id ?? provider;
  render();
}
next.onclick = () => run(async () => {
  if (step === 5) { await api.finish(); return; }
  if (step === 0) { step = 1; render(); await check(); return; }
  if (step === 3) { say("Revisando el proyecto y preparando el plan…"); preview = await api.preview(scm); step = 4; render(); say(); return; }
  if (step === 4) {
    cancel.hidden = false;
    try { say("Aplicando los cambios…"); await api.confirm(); say(); }
    catch (error) {
      preview = null; step = 3; render();
      throw new Error(`${error?.message ?? String(error)}. La preparación pudo dejar cambios parciales. Revisa el proyecto y vuelve a revisar el plan.`);
    } finally { cancel.hidden = true; }
    // Que no se pueda preguntar no impide terminar: ya está instalado.
    improve = await api.improve().catch(() => null);
    step = 5; render(); return;
  }
  step++; render();
});
back.onclick = () => run(async () => { if (step === 4) { await api.cancelPlan(); preview = null; } step--; render(); });
cancel.onclick = async () => {
  cancel.disabled = true;
  try { await api.cancelCurrent(); } catch (error) { say(error?.message ?? String(error)); }
  finally { cancel.disabled = false; }
};
render();
