# Guía: hablar con Nilo desde el celular

El propietario le escribe a Nilo desde un chat y un agente (Claude o Codex) trabaja en su proyecto, con su cuenta. Nilo es
un programa por equipo: un solo chat vale para todos los proyectos de ese equipo.
Todo ocurre en su equipo: Nilo sale a buscar los mensajes y no abre ningún puerto hacia fuera.

## Ponerlo en marcha

1. `nilo chat:connect`, en una terminal, enseña los canales que hay y guía paso a paso; `nilo setup` y `nilo update` lo
   ofrecen también, una vez por equipo. Termina con un código de un solo uso, que caduca en 10 minutos: quien lo manda
   por ese canal es el propietario, y nadie más. Si el canal da un enlace, la terminal lo enseña también como código QR,
   para abrirlo con la cámara del celular. Lo mismo se hace sin terminal en «Ajustes» de `nilo view`, con el navegador que
   él autorizó; ahí también se desconecta.
2. `nilo chat:project --allow`, en la carpeta de cada proyecto que quiera alcanzar desde el chat. Ninguno lo está hasta
   que él lo abre; `nilo chat:project --deny` lo cierra. `nilo chat:project --allow --all` enseña los de ese equipo, deja
   quitar los que no quiera y abre los demás de una vez; los que se instalen después no se abren solos.
3. `nilo chat:status` dice si Nilo escucha, desde cuándo, cuándo contestó cada canal y qué hacer si no.

Un agente no puede conectar, desconectar ni abrir proyectos: es del propietario.

## Qué se puede hacer desde el chat

| Orden | Qué hace |
|---|---|
| (un mensaje) | El agente trabaja en ello. Si ya está con algo, Claude lo lee al acabar el paso que está dando; Codex, al terminar. |
| `/nueva`, `/nueva PROYECTO` | Empieza otra conversación. |
| `/proyecto` | Cambia de proyecto. |
| `/cuenta` | Cambia la cuenta. Si no puede seguir la conversación, abre otra. |
| `/seguir` | Enseña las últimas sesiones de la terminal, con lo último que dijo cada una, y sigue aquí la que elija. Si su terminal puede seguir abierta, ofrece una copia (en Claude). Aquí sólo alcanza su proyecto. |
| `/terminal` | Cómo seguir esta conversación en el equipo: `nilo chat:open`, en una terminal, enseña las del proyecto y abre la que elija, con su cuenta y todo lo hablado. Mientras esté abierta ahí, el chat espera. Sus permisos son los de una sesión nueva, no los del chat. |
| `/parar` | Detiene lo que hace. Lo que escribió mientras tanto se guarda y se lee con su mensaje siguiente. |
| `/estado` | Quién trabaja, qué espera al propietario y qué sigue. No gasta cupo. |

- En Linux el agente trabaja encerrado en la carpeta del proyecto, y `git push`, `git fetch`, `git pull` y `gh` le
  enseñan al propietario la orden exacta y esperan su «sí». Donde el encierro no arranca, sólo consulta y lo dice.
- Con su propio Docker (`nilo docker:on`, guía `docker`), el agente construye y prueba en él sin pedir permiso.
- Lo que necesita el resto del equipo (reiniciar un servicio, el Docker de todos) se pide con `ejecutar 'ORDEN'`: el propietario lee
  la orden y los ficheros del proyecto que nombra y, si la permite, Nilo la ejecuta en su equipo con todos sus permisos
  y enseña el resultado a los dos. Si un fichero cambia después, no corre. Lo que esos ficheros llamen a su vez no se
  enseña. De la salida se tapan las claves de los `.env` del proyecto; una de otro sitio podría verse. Sin `sudo`.
- Un proyecto que aún no está en GitHub se crea desde el chat: el agente lo pide con `gh repo create`, y el permiso enseña
  la cuenta, el nombre y si es privado, que es lo que será si no se dice. Subirlo se permite aparte.
- `nilo deploy` publica desde el chat lo aprobado: el propietario ve qué versión sale, qué cambió desde la última y las
  órdenes que la publican, y con su «sí» sale justo esa, desde una copia. Lo que no esté guardado en git no sale. Una
  publicación empezada no se corta. Ver `nilo guide deploy`.
- Lo que lee es lo que se ejecuta, palabra por palabra. Una orden que no se le puede enseñar entera (con algo que parece
  una clave, caracteres que no se ven o un hueco muy largo) se rechaza sin preguntarle, con lo que hay que cambiar.
- Los ficheros con claves del proyecto (`.env`, `*.key`…) están tapados para el agente y para lo que ejecuta en el
  encierro; las plantillas (`.env.example`) no. Si unas pruebas no arrancan sin ellos, el propietario lo permite, en la
  carpeta de ese proyecto, con `nilo chat:project --secrets`. No se tapa una clave guardada en git, con otro nombre o en
  su historial. Donde no hay encierro, sólo queda la regla de no leerlos.
- Un permiso se contesta con su botón o, si el canal no tiene, con el número que lleva (`sí 12`). Contestar a uno
  viejo nunca permite otro nuevo.
- Lo que escribió hace más de una hora con el equipo apagado no se ejecuta sin preguntarle.
- **En Windows** el agente trabaja dentro de WSL, con ese mismo encierro. Hace falta WSL 2 y, dentro de la distribución
  predeterminada, `git`, Node.js 20.19, `bubblewrap` y la CLI (`claude` o `codex`) con su sesión iniciada: la de Windows no
  sirve ahí, aunque las cuentas conectadas a Nilo sí. Lo que falte lo dice al escribirle. Una conversación que empezó
  consultando sigue así: con `/nueva` empieza dentro. Las órdenes de `ejecutar`, `gh` y `nilo deploy` corren también en WSL,
  y lo ya instalado en el proyecto (`node_modules`) puede ser de Windows y no servir ahí.
- **En Mac** sólo consulta: ese encierro no se ha podido probar.
- Un mensaje reenviado es texto de otra persona: el agente lo recibe marcado como información, no como orden.

## Cuando Nilo escribe primero

- **Una pregunta del Human-Gate** llega con sus opciones, la recomendada y lo que retiene. Se contesta con su botón o su
  número; `otra 11: …` manda una respuesta propia. Vale la primera respuesta, la dé en la terminal o en el chat.
- Al contestarla sigue la conversación que la abrió o, si no fue una de ese chat, la lista desatendida del proyecto. Si
  no sigue nadie, Nilo lo dice.
- **Lo que termina:** una sesión desatendida, la sesión de la terminal que él dejó trabajando y los agentes cuyo trabajo
  nadie recogió. **Las cuentas** que se quedan sin cupo o pierden la sesión.
- No avisa de lo que pasa con él en la terminal: haber escrito ahí hace menos de `presence_minutes` (10 por defecto,
  `nilo agents:autonomy`) es estar.
- `nilo chat:notify --only questions` elige (`questions`, `endings`, `accounts`; `--all`, `--off`). Con `--brief` el
  aviso no enseña el contenido, por si alguien ve la pantalla bloqueada: dice que hay una pregunta y él la abre.

## Telegram

- Se conecta con un bot nuevo, creado en @BotFather. Cada equipo necesita el suyo: Telegram entrega cada mensaje a un
  solo programa. Si el bot ya avisa a otro, Nilo lo rechaza sin tocarlo.
- Cada conversación va en su tema del chat; un mensaje fuera de un tema abre uno nuevo. Nilo activa los temas del bot al
  conectarlo; si no puede, hay una conversación activa y `/nueva`.
- Los mensajes pasan por los servidores de Telegram, sin cifrado de extremo a extremo. Con el equipo apagado, Telegram
  los guarda 24 horas.
- Imágenes de hasta 20 MB. Las notas de voz y los vídeos no se leen.

## Nextcloud

- Nilo entra en Talk como un usuario más, creado para él: con el del propietario no habría quién le escribiera. Nunca pide
  su contraseña; Nextcloud crea una sólo para Nilo, y `nilo chat:disconnect` la anula. Sólo con `https` y un certificado válido.
- Se le escribe en la conversación directa con ese usuario. Cada conversación va en su hilo; con un Talk anterior a los
  hilos hay una activa y `/nueva`.
- Talk no tiene botones: un permiso se contesta reaccionando a su mensaje con 👍 o 👎, o escribiendo `sí 12` o `no 12`.
- Mientras escucha, ocupa un proceso del servidor: en un Nextcloud muy pequeño se puede notar.
- Talk no dice si un mensaje es reenviado: el agente lo recibe como escrito por el propietario.
- Imágenes de hasta 20 MB. Las notas de voz y otros archivos no se leen.

## Página propia (`webchat`)

- Una página de chat que sirve Nilo y se abre en el navegador del celular: no depende de otra app. Es sólo para quien ya sabe
  poner una entrada segura a su equipo; si no la tiene, Telegram o Nextcloud. No se ofrece al instalar.
- Nilo escucha en `http://127.0.0.1:4790`, o el puerto libre siguiente, que dice al conectar; desde fuera no se llega. El
  propietario pone delante algo que compruebe quién entra (un túnel de Cloudflare con Access, Tailscale) y da su
  dirección `https`. Nunca le propongas abrir ese puerto a internet.
- Aun así, cada navegador se autoriza con el código de la terminal y se recuerda 180 días. Volver a escribir
  `nilo chat:connect webchat` autoriza otro o quita uno; «Salir de este navegador», en la página, quita el suyo.
- Cada conversación va en la suya, con botones, imágenes de hasta 10 MB y el avance en vivo. Los avisos sólo se ven con la
  página abierta. Lo hablado se queda en ese equipo, y `nilo chat:disconnect webchat` lo borra de ahí.

## WhatsApp, en pruebas

- No sale en ninguna lista: se conecta con `nilo chat:connect whatsapp`. Sólo se ha probado con un servidor falso, hecho con la
  documentación de Meta; falta el recorrido con un número de verdad. No lo ofrezcas: si lo pide, dile esto antes.
- Pide una cuenta de empresa de Meta, un número sólo para Nilo y una dirección `https` del propietario que llegue a
  `http://127.0.0.1:4791/whatsapp`, porque Meta avisa en vez de esperar a que le pregunten. Nilo sólo atiende los avisos que
  firma el secreto de su aplicación.
- Meta deja escribir durante 24 horas desde el último mensaje del propietario; después lo pendiente espera a que hable, y
  `nilo chat:status` lo dice. No hay hilos: una conversación activa y `/nueva`. Imágenes de hasta 5 MB.
- Las condiciones de Meta limitan los asistentes de IA de uso general, y decide Meta: puede cortarlo.

## Si pierde el celular

`nilo chat:disconnect`, en el equipo: Nilo deja de obedecer a ese chat en el acto, aunque no haya red, y anula su
acceso si el canal lo permite (la clave de un bot de Telegram se anula en @BotFather, con `/revoke`). Después, cerrar la sesión del celular desde los ajustes de la aplicación de chat.

## Añadir un canal

Un canal es un fichero, `src/chat/channel-NOMBRE.mjs`, y su línea en `CHANNELS` (`src/chat/channels.mjs`, que explica
cada campo). No se toca nada más: conectar, la ayuda, el tabulador, el estado y la prueba de contrato salen de lo que
declara. Quién manda, las órdenes, los permisos, partir mensajes, reintentar y quitar secretos ya están hechos.

```js
export const ejemplo = Object.freeze({
  id: "ejemplo",
  name: "Ejemplo",
  intro: ["Crea una clave en los ajustes de Ejemplo."],
  fields: [{ key: "token", label: "Clave", secret: true, problem: (value) => (/^\w{20,}$/.test(value) ? null : "le falta un trozo") }],
  capabilities: { inbound: "poll", threads: false, buttons: 0, edit: false, reactions: false, images: false, max_text: 4000, every_ms: 1000, window_hours: null },
  check: async ({ data }) => ({ identity: (await call(data, "yo")).name }),
  receive: async ({ data, cursor, signal }) => {
    const { messages, last } = await call(data, "mensajes", { after: cursor, wait: 25 }, signal);
    return { cursor: last, events: messages.map((message) => ({ key: message.id, at: message.date, chat: message.room, direct: message.members === 2,
      sender: { id: message.from.id, name: message.from.name }, text: message.text, foreign: Boolean(message.forwarded) })) };
  },
  send: async ({ data, to, text }) => ({ id: (await call(data, "enviar", { room: to.chat, text })).id }),
  revoke: async ({ data }) => { await call(data, "anular"); },
});
```

- `receive` espera a que haya algo y respeta `signal`. El cursor se guarda después de atender lo recibido.
- El id de `sender` es el que el servidor da a esa cuenta, nunca su nombre. `direct` es falso si alguien más lee ahí.
- Un error lleva `retryAfterMs` si el servidor pide esperar, `permanent` si repetirlo no sirve y `gone` si el hilo ya
  no existe. Nunca lleva la clave ni la dirección, si la clave va en ella.
- Lo que el canal no sabe hacer no se imita: se declara `false` y la capa común lo suple.
- Un canal al que llegan peticiones, en vez de preguntar, declara `inbound: "push"` y, en lugar de `receive`, `door`: qué hacer
  con cada una de las que llegan a `127.0.0.1:data.port`. Comprueba de quién es y llama a `arrive(eventos)`; si falla, no
  la da por recibida. La dirección de fuera la pone el propietario, y `needs` lo dice antes de conectar.
- La prueba es una línea más en `test/chat-channels.test.mjs`, con un servidor falso que imita su API.
