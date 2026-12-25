import { cancelled, confirm } from "#core/dialog";
import { nobodyToAsk, readOffers, writeOffers } from "#autonomy/offers";
import { CHANNELS } from "#chat/channels";
import { connectChannel } from "#chat/connect";
import { listConnections } from "#chat/connection";
import { chatLimit } from "#chat/wall";
import { locale, t } from "#core/texts";

const NAMES = new Intl.ListFormat(locale(), { type: "disjunction" });

/**
 * Al instalar y al actualizar, si quiere hablarle a Nilo desde el celular (CI1, 1.8.0).
 * Una vez por equipo: con un canal conectado o un «no» suyo, no se pregunta. Dejarlo a
 * medias no es un «no». Lo de antes ya está hecho: aquí nada lo deshace. Devuelve el
 * canal que conectó, o null.
 */
export async function offerChat({ ui, project = ".", env = process.env, now = new Date(), platform = process.platform, connect = connectChannel }) {
  try {
    if (nobodyToAsk(env) || (await listConnections(env)).length || (await readOffers(env)).chat?.answer === "declined") return null;
    const limit = chatLimit(platform);
    ui.say([{ title: t("Desde tu celular") }, t`Puedes hablarle a Nilo por ${NAMES.format(CHANNELS.filter((channel) => !channel.needs).map((channel) => channel.name))}: le preguntas cómo va, contestas sus dudas y te avisa cuando termina.`,
      ...(limit ? [{ status: "info", text: t`Por ahora, ${limit}.` }] : [])]);
    if (await confirm(ui, t("¿Lo conectamos ahora? Son unos minutos. Si dices que no, no te lo vuelvo a preguntar en este equipo"), false)) {
      const { channel, name } = await connect({ ui, project, env });
      ui.say([{ status: "ok", text: t`${name} está conectado: ya puedes escribirle a Nilo` }]);
      return channel;
    }
    await writeOffers(env, { chat: { answer: "declined", at: now.toISOString() } });
    ui.say([{ text: t("Cuando quieras hacerlo: nilo chat:connect"), color: "dim" }]);
  } catch (error) {
    ui.say([cancelled(error) ? { text: t("Lo dejamos aquí. Para seguir otro día: nilo chat:connect"), color: "dim" } : { status: "warn", text: t`${error.message}. Para intentarlo otra vez: nilo chat:connect` }]);
  }
  return null;
}
