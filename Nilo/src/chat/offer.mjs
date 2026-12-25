import { cancelled, confirm } from "#core/dialog";
import { nobodyToAsk, readOffers, writeOffers } from "#autonomy/offers";
import { CHANNELS } from "#chat/channels";
import { connectChannel } from "#chat/connect";
import { listConnections } from "#chat/connection";
import { platformLimit } from "#chat/wall";

const NAMES = new Intl.ListFormat("es", { type: "disjunction" });

/**
 * Al instalar y al actualizar, si quiere hablarle a Nilo desde el celular (CI1, 1.8.0).
 * Una vez por equipo: con un canal conectado o un «no» suyo, no se pregunta. Dejarlo a
 * medias no es un «no». Lo de antes ya está hecho: aquí nada lo deshace. Devuelve el
 * canal que conectó, o null.
 */
export async function offerChat({ ui, project = ".", env = process.env, now = new Date(), platform = process.platform, connect = connectChannel }) {
  try {
    if (nobodyToAsk(env) || (await listConnections(env)).length || (await readOffers(env)).chat?.answer === "declined") return null;
    const limit = platformLimit(platform);
    ui.say([{ title: "Desde tu celular" }, `Puedes hablarle a Nilo por ${NAMES.format(CHANNELS.filter((channel) => !channel.needs).map((channel) => channel.name))}: le preguntas cómo va, contestas sus dudas y te avisa cuando termina.`,
      ...(limit ? [{ status: "info", text: `Por ahora, ${limit}.` }] : [])]);
    if (await confirm(ui, "¿Lo conectamos ahora? Son unos minutos. Si dices que no, no te lo vuelvo a preguntar en este equipo", false)) {
      const { channel, name } = await connect({ ui, project, env });
      ui.say([{ status: "ok", text: `${name} está conectado: ya puedes escribirle a Nilo` }]);
      return channel;
    }
    await writeOffers(env, { chat: { answer: "declined", at: now.toISOString() } });
    ui.say([{ text: "Cuando quieras hacerlo: nilo chat:connect", color: "dim" }]);
  } catch (error) {
    ui.say([cancelled(error) ? { text: "Lo dejamos aquí. Para seguir otro día: nilo chat:connect", color: "dim" } : { status: "warn", text: `${error.message}. Para intentarlo otra vez: nilo chat:connect` }]);
  }
  return null;
}
