import { resolveProject } from "#core/paths";
import { hostCli } from "#agents/host-cli";
import { openRelay, readChain, sessionService } from "#agents/relay-state";
import { openWakes, readWakes, wakeAuthority } from "#agents/wake-state";
import { discoverKnowledge } from "#knowledge/knowledge";
import { listEcosystemServices } from "#knowledge/ecosystem";
import { readArea } from "#work/request-store";

/**
 * Las sesiones que Nilo abrió (N4, 12.2.0): `nilo agents:sessions`.
 *
 * En la lista de sesiones en segundo plano del proveedor sólo se ven un nombre
 * y un id corto. Esto responde quién es cada una: el servicio y la ruta donde
 * trabaja, su papel (`peticiones`, la que Nilo despertó para el buzón; `relevo`,
 * la que siguió el trabajo al límite de contexto), las peticiones que atiende,
 * si sigue viva y cómo retomarla. En un ecosistema, las de todos sus servicios.
 *
 * Es de sólo lectura: no cierra en la cadena las que ya no viven, eso lo hacen
 * el relevo y el despertar al decidir. Sin `--all`, sólo las que nadie cerró.
 */

/** Los servicios a mirar: los del ecosistema, o el propio proyecto. */
async function servicesOf(root) {
  const discovery = await discoverKnowledge(root);
  if (discovery.config.mode !== "ecosystem") return [{ id: await sessionService(root), path: root }];
  return (await listEcosystemServices(discovery)).services.filter((service) => service.id);
}

/** Las peticiones que atiende una sesión despertada: la suya y las que absorbió. */
async function servedRequests(service, entry) {
  const absorbed = (await readArea(service.path, "inbox"))
    .filter((request) => request.wake?.status === "ABSORBED" && request.wake.short_id === entry.short_id).map((request) => request.id);
  return [...new Set([entry.request, ...absorbed].filter(Boolean))];
}

export async function listSessions({ project = ".", all = false, deps = {} } = {}) {
  const root = await resolveProject(project);
  const services = await servicesOf(root);
  const authority = await wakeAuthority(root);
  const wakes = authority ? await readWakes(authority) : [];
  const open = openWakes(wakes);
  const found = [];
  for (const service of services) {
    const chain = await readChain(service.path);
    const relays = all ? chain.filter((entry) => entry.event === "relay") : [openRelay(chain)].filter(Boolean);
    for (const entry of relays) found.push({ service, entry, role: "relevo", requests: [] });
    const woken = all ? wakes.filter((entry) => entry.event === "wake" && entry.service === service.id) : [open.get(service.id)].filter(Boolean);
    for (const entry of woken) found.push({ service, entry, role: "peticiones", requests: await servedRequests(service, entry) });
  }
  // Una consulta por proveedor para saber cuáles siguen vivas.
  const probes = new Map();
  const sessions = [];
  for (const { service, entry, role, requests } of found) {
    const name = entry.host ?? "claude";
    const host = hostCli(name, deps);
    if (!probes.has(name)) probes.set(name, await host.probe(root));
    const { known, alive, session } = probes.get(name)(entry);
    sessions.push({ service: service.id, path: service.path, role, name: entry.name ?? null, short_id: entry.short_id, host: name,
      since: entry.at ?? null, alive: known ? alive : null, status: session?.status ?? null, state: session?.state ?? null,
      ...(role === "relevo" ? { n: entry.n ?? null } : { requests }), attach: host.resumeHint(entry) });
  }
  sessions.sort((left, right) => String(right.since).localeCompare(String(left.since)));
  return { scope: authority ? "ecosystem" : "project", services: services.map((service) => service.id), sessions };
}
