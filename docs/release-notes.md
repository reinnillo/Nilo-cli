# Notas de release

## 1.8.6

Codex trabaja con Nilo casi como Claude: pide permiso en vez de rendirse, reparte trabajo sin pasos de más y te avisa si va sin protección.

**Si usas Codex**

- **Nilo te avisa si Codex trabaja sin sus protecciones.** Se lo pregunta al propio Codex al instalar, al actualizar y en `nilo doctor`.
  Una conversación que va sin ellas lo dice una vez, con lo que tienes que hacer.
- **Codex usa Nilo y git aunque trabaje encerrado en la carpeta del proyecto,** que es su modo normal. Si el encierro frena un commit, el
  agente recibe cómo pedirte permiso, y con tu sí se hace.
- **Lo que no tiene vuelta atrás te lo pregunta Codex en su ventana,** con la orden entera a la vista, y tu sí vale una vez. Si tu Codex
  está en el modo que nunca pregunta, o trabajas desde el chat, el permiso se sigue pidiendo aparte.
- **Codex reparte trabajo sin declarar antes que puede,** y Nilo reconoce a cada agente que abre: le deja escribir en su parte, sabe
  cuándo terminó y anota lo que gastó.
- **Cada orden de Codex espera menos a Nilo.** En el equipo donde se midió, con Windows, Nilo añadía 2,3 segundos por orden y ahora 1,3.

**En Claude y en Codex**

- **Tras resumir una conversación larga, el agente sigue donde estaba.** Codex recibe el paso que toca al abrir y tras resumir, como
  Claude. Y a Claude se le pide que el resumen guarde lo que decidiste y lo que ya se probó sin éxito.
- **Al abrir una sesión llega el estado bueno a la primera.** Antes podía llegar uno equivocado y, con tu mensaje, el correcto.

**Al actualizar**

- **Aprueba otra vez los hooks de Nilo en Codex,** una vez en cada proyecto: abre Codex en una terminal en su carpeta y escribe `/hooks`.
  Hasta entonces Codex trabaja sin las protecciones nuevas, y Nilo te lo dice.
- **Empieza una conversación nueva de Codex.** Las que ya estaban abiertas no conocen las reglas nuevas.
- Nilo añade un fichero a tu proyecto, `.codex/rules/nilo.rules`, que git ignora. `nilo agents:integration --remove --apply` lo quita.

**In English:** Codex now works with Nilo almost the way Claude does. Nilo warns you when Codex runs without its protections; Codex can use
Nilo and git while confined to the project folder, and asks you when the sandbox stops a commit; a command there is no going back from
is asked in Codex's own window, in full, and your yes counts once. Codex hands out work without declaring first that it can, and Nilo
recognizes each agent it opens. After a long conversation is summarized, both Claude and Codex carry on where they were. Each Codex
command waits less for Nilo. After updating, approve Nilo's hooks in Codex again, once per project, with `/hooks`, and start a new
conversation.

Límites: se ha recorrido con el Codex 0.180.0 de verdad en Windows y en Linux, y con el Claude Code de verdad en Windows, pero contra
un modelo falso y sin cuentas: no se ha hecho un trabajo real con ellos, y en macOS no se ha probado. Preguntar en la ventana de Codex pide
la versión 0.159.0 o posterior; con una anterior todo sigue como en 1.8.5. Las reglas evitan un descuido, no a quien quiera saltárselas
con un programa que haga lo mismo.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.8.5

Tus claves no salen de su sitio, aprobar trabajo desde el chat funciona aunque tu proyecto tenga certificados, y ningún cierre se pierde.

**Tus claves**

- **Una clave privada no se copia dentro de Nilo.** En un proyecto sin git, Nilo guardaba los `.key` y los `.pem` como si fueran
  código; con git, también podían quedar en lo que se guarda de una entrega reprobada. Ya no.
- **Un certificado público no es una clave.** Si el nombre no basta, Nilo mira dentro: el certificado se ve y se guarda, y la clave
  privada sigue tapada. Por eso aprobar trabajo desde el chat deja de fallar por un certificado.
- **Una clave que imprime una orden queda tapada en los registros de Nilo.** Vale para tus pruebas, para lo que dicen los agentes que
  trabajan aparte y para la salida de una publicación. Quien corrió la orden la sigue viendo entera.

**Que el trabajo no se quede a medias**

- **Si un agente acaba justo cuando Nilo está ocupado, su cierre queda apuntado** y se termina en cuanto se puede. Antes se perdía, y
  la tarea seguía tomada sin que nadie la llevara.
- **Nilo reconoce sus propios ficheros en cualquier idioma.** Ya no dice que están mal porque los escribió en español y ahora lo miras
  en inglés, y actualizar no los reescribe por eso. Lo que alguien cambió a mano se sigue viendo.
- **En el chat, lo que sólo se arregla fuera de él te lo dice a ti,** en vez de mandar al agente una orden que allí falla.

**Al actualizar**

- **Se borran las copias de claves que versiones anteriores dejaron en `.Nilo/`,** y se tapan las que hubiera en sus registros. Tus
  ficheros no se tocan.
- **Si compartiste la carpeta de un proyecto que tenía claves dentro, cámbialas:** Nilo limpia lo suyo, no las copias que ya salieron.

**In English:** private keys are no longer copied inside Nilo, and a public certificate is no longer mistaken for one, so approving work
from the chat stops failing because of it. A key printed by a command is masked in Nilo's records. When an agent finishes while Nilo is
busy, its closing is written down and completed later instead of being lost. Nilo recognizes its own files in any language, and in the
chat, what can only be fixed outside is told to you, not to the agent. Updating deletes the copies of keys that earlier versions left in
`.Nilo/` and masks those in its records; if you shared a project folder that held keys, change them.

Límites: se ha probado con las pruebas automáticas en Windows y, buena parte de lo nuevo, también en Linux, sin un trabajo real con
cuentas de Claude o Codex; en macOS no se ha probado. Nilo tapa las claves que sabe reconocer, no cualquier texto secreto. El registro
que un servicio publicado sigue escribiendo mientras funciona es suyo, y ahí Nilo no tapa nada. En el Linux donde se probó, el permiso
para subir cambios con `git push` desde el chat sigue sin salir, como en las versiones anteriores.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.8.4

Los agentes dejan de esperar, de arrancar en vano y de quedarse a medias, y el trabajo se juzga con pruebas que corrieron de verdad.

**Que los agentes no se queden parados**

- **Nilo contesta igual de rápido aunque el proyecto lleve meses.** Ya no relee las revisiones que terminaron cada vez que un
  agente pregunta qué toca.
- **No se lanza un agente en una tarea que no va a poder empezar.** Nilo lo comprueba antes y dice qué falta. Y si se corta la
  orden que abre un intento nuevo, la tarea ya no se queda sin ninguno.
- **En Claude Code, una sesión nueva reparte trabajo a la primera,** sin declarar antes que puede abrir otros agentes. En Codex se
  sigue declarando.
- **Un agente puede ver si pasará los tipos y el estilo antes de entregar,** con `nilo code:run:try --checks`. Corre sólo lo que tu
  proyecto ya tiene apuntado y no necesita ningún permiso nuevo.
- **En el chat, los agentes de Claude que trabajan en su propio proceso pueden probar lo que hacen,** dentro del mismo encierro.
- **Una tarea que anulaste y deshiciste se puede retirar,** y deja libres sus ficheros. Si queda algo sin deshacer, Nilo lo nombra.
- **Apuntar cuánto tarda algo nunca para el trabajo.**

**Juzgar bien el trabajo**

- **Una tarea no se aprueba si sus pruebas no llegaron a correr.** Si fallan sólo porque hay ficheros tuyos sin guardar, ni se
  aprueba ni se culpa a la tarea: Nilo te dice cuáles faltan.
- **En lo delicado, las pruebas corren antes y el auditor ve el resultado.** Si fallan por culpa de la tarea, vuelve a quien la hizo
  sin gastar un auditor.
- **Lo que encontró el auditor llega aunque la tarea toque demasiados ficheros,** y las capturas que deja la propia prueba ya no
  cuentan para ese límite.
- **Una reorganización se compara con el proyecto entero como era,** no con una mezcla de ficheros viejos y nuevos.

**Al actualizar**

- **Una tarea puede quedar esperando a que guardes algo.** Antes se aprobaba o se rechazaba sin decirlo; ahora Nilo nombra los
  ficheros y da la orden para guardarlos.
- **Encargar una tarea que nadie podría empezar se rechaza en el momento,** con lo que toca hacer.

**In English:** agents no longer wait, start in vain or get stuck halfway. Nilo answers as fast in a project with months of history,
does not launch an agent on a task it could not start, and in Claude Code a new session delegates right away. An agent can check the
project's types and style before delivering (`nilo code:run:try --checks`), and a cancelled task whose changes were undone can be
removed. A task is no longer approved when its tests never ran: Nilo names the unsaved files that are missing. For high-risk work the
tests run before the auditor is called, who sees the result.

Límites: se ha probado con las pruebas automáticas en Windows y, buena parte de lo nuevo, también en Linux, sin un trabajo real con
cuentas de Claude o Codex; en macOS no se ha probado. En el Linux donde se probó, el permiso para subir cambios con `git push` desde
el chat no llegó a salir; con la 1.8.3 pasa lo mismo. Cuánto tiempo y consumo ahorra se medirá con el uso.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.8.3

Cada agente sabe para qué trabaja, decide cómo hacerlo y respeta las normas de cada app y de cada marca.

- **Cada agente sabe para qué es su tarea.** Su encargo trae el motivo, con tus palabras. También lo ven quien la revisa y quien
  la depura.
- **El encargo dice qué lograr, y el agente decide cómo.** Las indicaciones de cómo hacerlo quedan para lo que el código no
  enseña, con su motivo.
- **Cada app y cada marca puede tener sus normas:** cómo es, cómo debe verse y qué hay que cuidar. Dices en qué carpetas valen
  (`nilo memory:add --applies-to CARPETA`) y llegan enteras a quien escribe, revisa o depura ahí: primero la de la app y después
  la de la marca. Si no caben todas, las demás se nombran para que el agente las lea. Una norma común a todas las apps llega
  también a las nuevas, desde su primer fichero.
- **Nilo te ofrece prepararlas.** Si una app tiene pantallas por hacer y no tiene normas, te lo propone una sola vez, sin parar el
  trabajo. Busca lo que ya tienes escrito; también le vale un documento, un enlace o unas frases tuyas. No se inventa nada.
- **Una norma vieja se nota.** Nilo avisa si cambió el documento del que salió o si su carpeta ya no tiene ficheros.

**Al actualizar**

- **Tus notas se leen igual que antes.** Si ya tenías escritas las normas de una app, pídele a tu agente que diga en qué carpetas
  valen: hasta entonces llegan como hasta ahora.
- **Una preferencia que sólo vale en unas carpetas** deja de cargarse en todas las sesiones y llega cuando se trabaja en ellas.

**In English:** every agent now knows what its task is for, and the assignment says what to achieve while the agent decides how.
Each app or brand can have its own norms (`nilo memory:add --applies-to FOLDER`): they arrive whole to whoever writes, reviews or
debugs there, and Nilo tells you when one gets old. If an app has screens to build and no norms, Nilo offers once to prepare
them. Your existing notes read as before.

Límites: se ha probado con las pruebas automáticas en Windows, sin un trabajo real con cuentas de Claude o Codex; en Linux y en
macOS no se ha probado lo nuevo de esta versión. Cuánto mejora lo que entregan los agentes se medirá con el uso.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.8.2

Tu proyecto tiene una sola memoria, que llega entera y viaja con él, y los agentes entregan sin quedarse atascados.

**La memoria**

- **Claude y Nilo usan la misma.** Lo que Claude había guardado por su cuenta se copia a ella, y sus originales se quedan donde
  estaban. Sólo te pregunta por lo que se contradice, y `nilo memory:import:restore` lo deshace.
- **Lo que toda sesión debe recordar llega entero,** aunque el proyecto acumule cientos de notas.
- **Se guarda como un manual con páginas,** y al agente le llega la que su tarea necesita cuando va a usar una orden o un
  fichero de ese tema.
- **Aprende de lo que los agentes tuvieron que buscar.** Prueba cada mejora antes de adoptarla. `nilo memory:learn` te la
  enseña y `nilo memory:learn:off` lo apaga.
- **Si mueves el proyecto de carpeta o de equipo,** Nilo lo nota, rehace sus conexiones y conserva la memoria.

**Las entregas**

- **Un agente puede entregar desde que toma su tarea,** y la conserva si hace una pausa.
- **Varios agentes prueban y entregan a la vez,** sin esperarse.
- **Nada se aprueba sin prueba,** tampoco en un repositorio creado a mitad de una tarea.
- **Una prueba inestable vuelve a su agente** para que la arregle, sin gastarle un intento, como mucho dos veces.
- **Lo que un agente cambió de más** entra en su entrega si lo declara, o se rechaza y le dice por qué.
- **La salida de una prueba que falla se lee entera,** con las claves tapadas.
- **Un encargo olvidado ya no cuenta como un agente trabajando,** así que no impide actualizar el proyecto.

**Al actualizar**

- **Los `.env.example` se guardan como los demás ficheros,** así que los que ya tenías pueden salir como cambios por guardar.
  Si uno lleva una clave de verdad, no se guarda y Nilo avisa.
- **Codex te pedirá aprobar un hook nuevo** en `/hooks`.
- **Si tu proyecto no usa git en su carpeta principal,** actualizar ya no deja la primera entrega sin poder revisarse. Si te pasó
  antes con el error `SCM-REVISION-CONTENT-MISSING` sobre `AGENTS.md`, `nilo upgrade --apply` lo repara.
- **Las notas que ya tenías se leen igual.** Prepararlas para el manual gasta tu cuenta una vez, y sólo ocurre si lo pides con
  `nilo memory:cards:write`.

**In English:** Claude and Nilo now share one project memory. What every session must remember arrives in full, agents get the
page their task needs, and the memory moves with the project. Agents can deliver as soon as they take a task, keep it through
a pause and test in parallel; nothing is approved without a test, and an unstable test goes back to its agent. After updating,
existing `.env.example` files may show up as changes to save, and Codex will ask you to approve a new hook in `/hooks`.

## 1.8.1

Lo que Nilo guardó en un idioma se lee en cualquiera, una pregunta ya no deja a medias un trabajo cerrado, y tus terminales
entran de verdad con la cuenta que eliges.

- **Si tras pasar a 1.8.0 tus tareas dejaron de abrirse** con el error `EXECUTION-PROFILE-STALE`, vuelven a leerse solas al
  actualizar. No hay que tocar ningún fichero. Y si alguna vez una tarea no cuadra, el error dice cuál es.
- **Lo que ya contestaste a una sugerencia se reconoce** aunque cambies de idioma.
- **Una pregunta sólo entra en un trabajo en curso.** Hecha en uno ya cerrado, lo reabría a medias, y desde ahí no se podía
  cerrar, revisar ni actualizar nada. Si te pasó, `nilo upgrade` lo repara y te dice qué preguntas pasan al historial.
- **Al elegir una cuenta, Nilo comprueba que una terminal nueva entra con ella.** Si no, te pide permiso y la deja lista:
  añade una línea al final de su perfil. Sirve en bash, zsh, Windows PowerShell y PowerShell 7. `nilo account:use --off` la quita y
  deja tu perfil como estaba. `nilo doctor` lo vuelve a comprobar.

**In English:** work saved in one language can be read in any other, a question no longer leaves closed work half open (and
`nilo upgrade` repairs it if it already happened), and when you choose an account Nilo checks that a new terminal really
signs in with it and, with your permission, gets it ready.

Límites: que una terminal nueva entra con la cuenta se ha probado en Windows y en Linux con cuentas simuladas; en macOS no se
ha probado en un equipo real. Con el acceso de un año, en esas terminales no funcionan Remote Control ni los conectores de
claude.ai.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.8.0

Nilo habla inglés y español, trabaja contigo desde el celular casi como si estuvieras delante, y no da por terminada una
entrega sin haber probado lo que se publicó.

**En tu idioma**

- **La terminal, la página, el chat y el instalador** salen en inglés o en español, según tu equipo. `nilo language` lo
  cambia. Si ya usabas Nilo, sigue en español.
- **Los agentes reciben sus instrucciones en inglés** y te contestan a ti en tu idioma.

**Desde el celular**

- **Te lo ofrece al instalar y al actualizar,** y conectas Telegram apuntando la cámara a un código QR. También desde la
  página, sin terminal.
- **Publicas y creas repositorios desde el chat,** y le das permiso para ejecutar en tu equipo la orden que antes te mandaba
  copiar. Ves siempre la orden entera antes de decir que sí, y vale una sola vez.
- **Sigues en la terminal lo que empezaste en el celular,** con `nilo chat:open`, y al revés, con `/seguir`.
- **Lo que escribes mientras Claude trabaja** le llega en cuanto acaba el paso que está dando.
- **En Windows, si tienes WSL preparado, también cambia código.** Antes sólo consultaba.
- **Una página de chat tuya,** sin otra app, si ya tienes un acceso seguro a tu equipo. Y WhatsApp, en pruebas, con una cuenta
  de empresa de Meta.
- **No ve tus claves:** los `.env` están tapados salvo que lo permitas con `nilo chat:project --secrets`.
- **Funciona también con miles de conversaciones de Claude guardadas.** Antes sólo podía leer.

**La página**

- **Contestas con un clic** lo que Nilo te pregunta, pausas trabajo, cambias de cuenta y ajustas Nilo. Sólo obedece al
  navegador que tú autorizas con `nilo view:allow`.
- **«Ahora» dice por qué espera cada cosa** y si te toca a ti. `nilo diagnose` cuenta en qué se fue el tiempo de una tarea.
- **Abre en proyectos grandes y se deja ver por SSH.** Ya no lleva las escenas en 3D, y Nilo ocupa 24 MB menos.

**Lo que se entrega funciona**

- **Después de publicar, Nilo prueba tu sistema real** como lo usaría una persona, con una cuenta de prueba tuya que nadie ve,
  y limpia lo que creó. Una entrega que se publica no se cierra sin esa prueba, salvo que tú lo digas.
- **Lo que dos tareas se pasan entre sí** se escribe una vez, las dos trabajan contra ello y una prueba junta los dos lados.
- **Si tu proyecto va en un contenedor,** Nilo comprueba que lo entregado arranca. En Linux, cada proyecto puede tener su
  propio Docker.
- **Te sugiere lo que tu proyecto va a necesitar** y quizá no sabes pedir, como copias de seguridad.
- **Guarda tu proyecto entero,** con sus datos y cifrado, para llevarlo a otro servidor, y lo ensaya antes.

**Más seguro**

- **Lo que no tiene vuelta atrás espera tu permiso:** publicar un paquete, cambiar una base de datos real, borrar fuera del
  proyecto. Un agente tampoco puede quitarse sus propias protecciones.
- **Sin ti delante, lo delicado sólo lo aprueba un auditor aparte,** y el parte te dice qué se aprobó.

**Menos esperas y menos restos**

- **Nilo hace primero lo que le pides,** y tu sesión sólo sigue con el trabajo que ya llevaba.
- **Cierra lo que dejó abierto:** pruebas, servicios y agentes que perdieron a quien los lanzó. No empieza otra tarea pesada si
  al equipo no le queda memoria.
- **`nilo runtime:clean`** enseña cuánto disco ocupa lo que Nilo guarda y borra lo que ya no sirve.
- **Un trabajo aprobado ya no retrocede** porque otra tarea guardó antes el mismo archivo, y guardar en Windows no falla porque
  otro programa tenga el fichero ocupado un instante.
- **Al abrir una sesión, Nilo te dice si hay una versión nueva** y cómo ponerla.

**In English:** Nilo now speaks English. Beyond that, it connects to your phone with a QR code, publishes and picks up terminal
work from the chat, lets you answer its questions from the local page, tests what you published as a person would use it,
and asks you before anything that cannot be undone.

Lo que cambia en tu forma de trabajar: un proyecto recién creado necesita su primer commit antes de empezar; si publicas con
`nilo deploy`, cerrar una entrega pide la prueba de lo publicado; y desde el chat, los `.env` están tapados hasta que lo
permitas. `nilo upgrade` se lo explica a tus agentes.

Límites: lo que ya estaba guardado conserva el idioma en que se escribió. WhatsApp está en pruebas y no se ha usado con una
cuenta real. En macOS no se ha probado en un equipo real.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.7.5

Habla con Nilo desde el celular, por Telegram o por tu Nextcloud, y deja que te escriba él cuando te necesita.

**Desde el celular**

- **Escríbele y se pone a trabajar.** Claude o Codex abre tu proyecto con tu cuenta, ves lo que hace mientras avanza y puedes
  seguir la misma conversación después. `/parar` lo detiene, `/nueva` empieza otra, `/cuenta` cambia de cuenta y `/estado`
  dice cómo va todo sin gastar cupo. También entiende imágenes.
- **Por Telegram,** con un bot tuyo, y cada conversación en su tema.
- **Por tu Nextcloud,** en Talk: Nilo entra como un usuario más, sin pedirte su contraseña, y lo que hablas se queda en tu
  servidor.
- **Se conecta paso a paso** con `nilo chat:connect`, y sólo obedece a la cuenta que emparejas con un código de un solo uso.
  Eliges qué proyectos se alcanzan con `nilo chat:project --allow`. `nilo chat:disconnect` lo corta en el acto.
- **No abre ningún puerto** y vuelve solo tras reiniciar el equipo o actualizar. `nilo chat:status` dice si escucha y, si
  no, lo repone.

**Lo que puede hacer desde ahí**

- **En Linux trabaja encerrado en la carpeta del proyecto.** No ve tus otras carpetas ni tus claves, y antes de que algo
  salga a GitHub te enseña la orden exacta y espera tu «sí».
- **En Windows y Mac, por ahora, consulta:** mira el proyecto y te contesta, pero no cambia código. Lo dice la primera vez.

**Nilo te escribe primero**

- **Una pregunta que espera tu decisión** llega con sus opciones y la contestas ahí mismo. Vale la primera respuesta, la des
  en la terminal o en el chat, y el trabajo sigue por donde pueda.
- **Lo que termina mientras no estás** y las cuentas que se quedan sin cupo o pierden la sesión. De lo que pasa contigo en la
  terminal no avisa.
- `nilo chat:notify` elige qué te cuenta. Con `--brief`, el aviso no enseña el contenido en la pantalla bloqueada.

**In English:** talk to Nilo from your phone, over Telegram or your own Nextcloud. Your Claude or Codex account does the work on
your machine, locked inside the project folder on Linux and read-only on Windows and macOS for now, and Nilo writes to you when
a question needs your decision or work finishes while you are away.

Límites: los mensajes de Telegram pasan por sus servidores y no van cifrados de extremo a extremo. Las notas de voz y los
vídeos no se leen. En macOS no se ha probado en un equipo real.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.7.4

Nilo te ayuda a conectar todas tus cuentas, reparte el trabajo entre ellas y deja de tropezar cuando hay varios agentes.

**Tus cuentas**

- **Nilo te guía para conectarlas por un año.** Si tienes una cuenta de Claude iniciada y otra sin iniciar, `nilo
  account:connect` te lleva paso a paso, desde la terminal, para iniciar la otra y para dar ese mismo año a la que ya
  tienes. También te lo pregunta al instalar y al actualizar, y puedes dejarlo para dentro de una semana, de un mes o para
  nunca.
- **Reparte los agentes por ti.** Con `nilo account:share trabajo personal`, o `--all` para todas, cada agente va a la cuenta
  con más cupo libre. Una tarea sigue en su cuenta mientras puede, y lo que tú fijaste no se mueve. Se apaga con `--off`.
- **Sabe cuánto cupo lleva cada cuenta de Claude,** también si trabajas en VS Code. Lo pregunta a la propia cuenta, sin gastar.
  Si una no contesta, dice por qué.
- **Ves con qué cuenta trabaja cada agente** en `nilo top` y en la vista. Si no se sabe, lo dice.
- **Comprueba al momento la cuenta que eliges** para un agente. Si no existe o no puede trabajar, lo sabes antes de la primera
  tarea, con la forma de arreglarlo.
- **Te avisa si tienes cuentas sin usar,** una vez, y si le dices que no, no insiste.

**Varios agentes a la vez**

- **Un agente ya no se va sin entregar lo que hizo.** Si dejó su respuesta escrita y no la registró, Nilo le para una vez y
  le da la orden exacta. En otra cuenta, reanuda su sesión con el mismo aviso. Antes se mandaba repetir el trabajo.
- **Los agentes pueden escribir su respuesta donde Nilo les dice.** La protección de Nilo les negaba esa misma ruta y tenían
  que buscarse otra.
- **Dos procesos nunca entran a la vez donde sólo cabe uno.** Pasaba cuando quien ocupaba el turno se cortaba a medias.
- **El trabajo que ya estaba en la carpeta** al empezar una tarea se distingue del de la tarea: el agente lo ve en su encargo
  y el veredicto dice qué quedó fuera.
- **En Windows, un agente que cortas queda como interrumpido,** no como fallido.

**Avisos que sobraban**

- `nilo validate` ya no se queja de tener varias tareas en marcha ni de un proyecto recién creado.
- Un archivo que Nilo retiró deja de salir como perdido, y si falta uno de verdad te dice cómo recuperarlo.
- El registro de errores ya no se llena con agentes de Claude Code que no son de Nilo.
- En una terminal estrecha, las tablas no cortan el nombre que tienes que copiar.

**In English:** a guided way to connect your Claude accounts for a year, agents spread across your accounts by free quota,
live quota per account, and agents that no longer stop with their work written but not delivered.

Lo que no está comprobado con el servicio real: el reparto entre dos cuentas distintas y el cupo de una cuenta conectada por
un año se han probado con cuentas simuladas.

Actualiza con `nilo update`, que pone al día tus proyectos. Esta versión no trae instalador nuevo: si empiezas de cero en
Windows sin terminal, usa el de 1.3.0 y después `nilo update --apply`.

## 1.7.3

Nilo trabaja con todas tus cuentas, aprovecha mejor tu cupo y se usa a gusto desde la terminal.

**Tus cuentas y tu cupo**

- **Conecta cada cuenta una vez y cambia de una a otra con una orden.** `nilo account:connect NOMBRE` te guía,
  `nilo account:use NOMBRE` cambia sin volver a iniciar sesión y `nilo account:list` dice cuál es la principal, quién la
  usa y cuándo caduca. Nilo nunca enseña ni anota un token, y no toca el perfil de tu terminal: te da la línea.
- **Reparte agentes entre tus cuentas,** del mismo proveedor o de otro: `nilo profile:set --role developer --executor
  claude:trabajo`. Si no eliges nada, todo sigue como antes. Al agotarse una, Nilo espera; pasar a otra cuenta tuya de
  Claude es opcional, avisa y se activa aparte, y con Codex no se hace.
- **Sabe cuándo vuelve tu cupo,** también si es otro día, y se lo apunta a la cuenta que de verdad se agotó. Si tu sesión se
  corta por el límite, te dice hasta cuándo y qué cuentas te quedan.
- **Sigue solo cuando vuelve.** Con `nilo resume:on`, una conversación cortada por el cupo continúa donde estaba a la hora
  en que vuelve. Se activa por proyecto y se apaga con `nilo resume:off`.
- **La vista separa lo que gasta cada cuenta** y enseña cuánto llevas del límite de 5 horas y del semanal.

**Modelos**

- **Perfiles tuyos.** `nilo profile:create --name NOMBRE` parte de uno, lo cambias y lo usas en todos tus proyectos. Puede
  variar con lo delicada que sea la tarea; `adaptativo` llega ya hecho así.
- **Qué modelo te rinde más.** `nilo profile:advice` compara, con los datos de tu proyecto, lo que costó cada tarea hasta
  terminarla, y propone el cambio. Con pocos casos lo dice y no propone. `nilo profile:set --save-at 80` usa modelos más
  ligeros en lo sencillo cuando queda poco cupo; viene apagado y nunca toca lo de riesgo alto.

**En la terminal**

- **Te contesta con texto claro,** no con JSON. Los agentes y tus scripts reciben lo mismo que antes, y `--json` lo da entero.
- **`nilo top` te enseña el proyecto en vivo,** también por SSH: quién trabaja, tus cupos, lo siguiente y las preguntas que te
  esperan, que contestas ahí. `nilo` a solas da un resumen.
- **La ayuda cabe en una pantalla.** `nilo help ORDEN` explica una, `nilo help --all` lo da todo, y un error al teclear sugiere
  la orden buena. `nilo --help` da ahora la corta: si un script tuyo leía la larga, cámbialo por `nilo help --all`.
- **El tabulador completa** órdenes, opciones y tus nombres en bash, zsh, fish y PowerShell: `nilo completion` te dice cómo.
- **Instalar y actualizar, de una vez.** `npx nilo-cli` o `nilo setup` te guían paso a paso, y dejarlo antes de confirmar no
  escribe nada. En tu terminal, `nilo update` instala la versión, pone al día tus proyectos y los comprueba.
- **La versión y la ayuda responden al momento,** y las demás órdenes arrancan antes.

**In English:** several accounts per provider, usage limits per account, resuming when your quota returns, your own model
profiles, and a terminal interface: `nilo top`, short help, Tab completion and guided setup and update.

Lo que no está comprobado con el servicio real: dos cuentas distintas trabajando a la vez y la vuelta automática tras un
corte verdadero se han probado con cuentas y límites simulados.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. Desde esta versión, la próxima vez bastará
con `nilo update`. Esta versión no trae instalador nuevo: si empiezas de cero en Windows sin terminal, usa el de 1.3.0 y
después `nilo update --apply`.

## 1.7.2

Nilo se presenta también a quien no habla español. El programa no cambia: es la misma 1.7.1 con otra portada.

- **La página de npm está en inglés,** con su portada, y la versión en español queda enlazada arriba. Avisa de que los
  mensajes de Nilo siguen en español.
- **Se encuentra buscando por lo que hace:** el paquete lleva descripción en inglés, palabras clave y enlaces al código y
  a dónde avisar de un fallo.
- **El repositorio tiene portada y licencia** en su raíz.
- La portada en español ya no dice que un auditor revisa todas las entregas: desde 1.7.0 revisa las de riesgo alto, y
  las demás se cierran con sus comprobaciones de aceptación.

**In English:** Nilo's npm page and repository now have an English introduction. The program itself still speaks Spanish.

Si vienes de 1.7.1 no hay prisa por actualizar. Si lo haces, ejecuta `nilo upgrade --apply` en cada proyecto. Esta
versión no trae instalador nuevo: si empiezas de cero en Windows, usa el de 1.3.0 y después `nilo update --apply`.

## 1.7.1

Nilo encaja con el límite que Codex pone al cierre de una sesión, y un bloqueo abandonado ya no para el trabajo.

- **Codex abre sin el aviso de `SessionEnd`.** Codex deja 3 segundos a los hooks de cierre y Nilo instalaba 15, así que
  avisaba en cada arranque de que lo recortaba. Ahora Nilo conoce el máximo de cada evento y no lo pasa. Los demás plazos
  y los de Claude Code no cambian.
- **El cierre termina dentro de esos 3 segundos.** Soltar la sesión espera como mucho medio segundo si otro proceso tiene
  ocupado el registro. Antes esperaba 5, y Codex lo cortaba sin que quedara constancia. Si no lo consigue, lo anota en
  `.Nilo/runtime/hooks/errors.log` y la sesión se libera sola al caducar, a los 30 minutos como mucho.
- **Un bloqueo abandonado caduca siempre.** Si un proceso moría justo al crear un bloqueo, los comandos que lo
  necesitaban fallaban con `LOCK-BUSY` hasta que alguien lo borraba a mano. Ahora caduca a los 30 segundos, como
  cualquier otro, también si lo dejó una versión anterior.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI: corrige `.codex/hooks.json` sin tocar tus
hooks. Codex identifica el hook por el plazo ya recortado, así que no debería pedirte que lo apruebes de nuevo. Esta
versión no trae instalador nuevo: si empiezas de cero en Windows, usa el de 1.3.0 y después `nilo update --apply`.

## 1.7.0

Nilo deja de esperar: cada entrega avanza en cuanto está lista, lanzar un trabajo es una sola orden y un cambio pequeño
ya no paga el plan entero.

- **Cada entrega se juzga al llegar.** Lo que termina un developer se comprueba, se commitea y se cierra en ese momento,
  aunque el resto de su bloque siga trabajando. Una entrega que usa lo de otra espera a que ésa se cierre. Con la última
  corre la comprobación conjunta del bloque: la aceptación de todas y las validaciones del proyecto.
- **El auditor sólo mira lo de riesgo alto.** Una unit de riesgo alto ya no arrastra al auditor a las demás de su bloque.
- **Nilo lanza al auditor.** En cuanto llega una entrega de riesgo alto arranca su auditor como proceso de su CLI, sin
  esperar a la sesión principal, con los topes, la pausa y el presupuesto de siempre. Si no puede, `next` lo propone
  y dice por qué. El auditor arranca también con la sesión ocupada o cerrada, y consume de la cuenta de esa CLI.
- **Lanzar una unit es una orden.** `nilo delegation:add` abre su ciclo de código. En Claude Code el arranque del agente
  se anota solo, y el veredicto, el diagnóstico o el fin del ciclo cierran su delegación. En Codex,
  `nilo delegation:started` sigue haciendo falta.
- **Un pedido pequeño es una orden.** `nilo work:quick --goal TEXTO --file FICHERO --test COMANDO` crea la unit de un
  cambio de hasta 3 ficheros sin riesgo alto y devuelve la llamada que la lanza, con el mismo juicio que cualquier otra.
  Lo que no es pequeño se rechaza con el motivo y se planifica como siempre.
- **`next` ofrece lo que puede ir a la vez.** Cuando la initiative de la sesión no tiene nada más que lanzar,
  `parallel` trae las units listas de las otras que puede trabajar y que no comparten ficheros ni aceptación con lo que
  está en marcha. Los topes no cambian.

Cambian contratos que un proyecto puede notar: `nilo code:block:accept` y `nilo code:block:audit` juzgan las entregas
listas y no el bloque entero, así que un bloque puede tener units cerradas y abiertas a la vez; en
`nilo code:block:show`, `closer` está en cada unit, `run` pasa a `runs` y `judgeable` dice qué se puede juzgar ya; y
`launch.units` ya no trae `prepare`. Ningún comando se quita: `code:run:start`, `delegation:started` y
`delegation:complete` siguen valiendo a mano.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. Esta versión no trae instalador nuevo: si
empiezas de cero en Windows, usa el de 1.3.0 y después `nilo update --apply`.

## 1.6.1

Nilo juzga un bloque en cuanto está listo, usa siempre los modelos vigentes y aprende de los fallos que se repiten.

- **Un bloque sin riesgo alto se juzga solo.** Al llegar su última entrega, Nilo lanza la aceptación sin esperar a que
  la sesión principal la pida: ese paso no usa ningún modelo. En un proyecto real, esperarlo costó más horas que el
  trabajo de los developers. `code:run:develop` devuelve en `block_run` el run que lanzó o por qué no;
  `nilo code:block:accept` sigue para lanzarlo a mano. Un bloque con riesgo alto espera a su auditor, como antes.
- **Los modelos se ponen al día sin publicar Nilo.** Los perfiles nombran una gama y Nilo usa el modelo vigente de esa
  gama: en Codex, el que dice el catálogo de su propia CLI. Un modelo que fijaste a mano se respeta.
- **Nilo avisa de los cambios de modelos.** Si uno se retira, desaparece del catálogo o estrena un nombre que Nilo no
  conoce, lo dicen `next`, `nilo profile:show` y `nilo roles:doctor`, y
  `nilo profile:set --provider P --family GAMA --model MODELO` elige el sustituto (`--clear` lo quita).
- **Cada entrega reprobada dice qué falló.** Prueba, tipos, lint, compilación, criterio del auditor, alcance o commit,
  entre otras causas; `nilo metrics` las cuenta por versión en `failures_by_cause`.
- **Un fallo que se repite se convierte en una comprobación.** Nilo guarda 90 días lo que reprobó, en el proyecto y sin
  ficheros de credenciales. Cuando cinco units reprueban por defectos que sólo vio un auditor, `next` pide mirarlos
  juntos con `nilo failures:list`. `nilo failures:check` registra una comprobación sólo si demuestra que falla sobre lo
  que reprobó y pasa sobre lo que se aprobó, en al menos dos units; `nilo failures:dismiss` descarta el resto.
- **Arreglo:** tomar el relevo de la sesión automática (`nilo autonomy:takeover`) la detiene siempre; a veces la orden se
  perdía y seguía trabajando a la vez que tú.
- **Arreglo:** `nilo upgrade` perdía dos ajustes del proyecto (la memoria de los encargos y la auditoría del plan) y
  `nilo validate` los rechazaba. Ahora los dos los conservan.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. Ningún comando se quita ni cambia de
nombre.

## 1.6.0

`next` responde a tiempo en proyectos grandes y cada agente recibe sólo lo que su tarea necesita: los mensajes
dejan de repetir el estado de otras initiatives, los encargos dejan de copiar la memoria entera y los subagentes y
runs de Codex arrancan sin la conversación ni las funciones que no usan.

- **Un run de rol terminado ya no queda «pendiente de leer».** Su resultado llega por su delegación: `next` deja de
  pedir que leas su informe y el archivado lo da por asentado, también los runs de rol que ya estaban así.
- **`next` no recorre el árbol en cada mensaje.** Los cambios sin dueño se miden al terminar el turno y `next` enseña
  la última medida con su hora; `nilo next --detail unowned` mide en el momento.
- **`next` no repite el cálculo si nada cambió.** Guarda su decisión con lo que leyó y el vencimiento más próximo del
  reloj; mientras nada cambie responde la misma con `reused` y la sesión medida de nuevo. En un proyecto grande, el
  segundo `next` tarda una fracción del primero.
- **Cada mensaje lleva sólo lo que toca tu trabajo.** Entre turnos el hook manda lo que cambió de tu unit, tu
  initiative o tu frente, lo que no es de ninguna y lo que espera al propietario; lo de otras initiatives sigue en
  `nilo next`. Un turno sin cambios tuyos no lleva nada.
- **La memoria llega por lo que la tarea toca.** El encargo de cada rol lleva por defecto las entradas que citan lo
  que va a escribir y el recuerdo de su objetivo, y nombra lo demás para pedirlo con `nilo memory:show`; la sesión
  abre con el núcleo y sólo el nombre de las demás entradas. `nilo profile:set --launch-memory full` vuelve a la
  vista entera en cada encargo. `ROLES.md` dice cuál usa el proyecto.
- **Los subagentes de Codex nacen limpios.** La llamada que los lanza lleva `fork_turns: "none"`: arrancan con su
  encargo, sin copiar la conversación de la sesión principal.
- **Tú decides quién ejecuta cada rol.** `nilo profile:set --role ROL --executor principal|other|claude|codex`
  manda cada rol a la sesión principal, a la otra CLI o a Codex o Claude: por ejemplo, el auditor a Codex o el developer
  a la sesión principal. Sin ajuste, el reparto de siempre (developer y explorer a la otra CLI). `nilo profile:show` y
  `ROLES.md` dicen quién ejecuta cada rol y si es tu ajuste o el valor por defecto.
- **Máxima calidad con el modelo nuevo de OpenAI.** El perfil `maxima-calidad` pide en Codex `gpt-6.3-astra`, el
  modelo de frontera que OpenAI sacó el 11 de diciembre; `equilibrado` y `economico` ya usaban el vigente de su gama.
- **Los runs de Codex del developer y el explorer arrancan más ligeros.** Apagan al lanzarse los plugins y sus
  skills, las apps, el navegador, el uso del ordenador y las imágenes, que esos roles no usan.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. Cambia un valor por defecto: sin
`agent_runtime.launch_memory` declarado, los encargos llevan la memoria compacta en vez de la vista entera
(`nilo profile:set --launch-memory full` la recupera), y el ajuste por rol admite `executor`. Ningún comando se
quita.

## 1.5.0

El automático ya no agota la cuenta: lanza pocas units a la vez, respeta un presupuesto por ventana y te enseña antes
qué va a lanzar. El plan se revisa al registrarlo y, si es grande o de riesgo alto, lo audita un auditor antes de
empezar. Un fallo que ya estaba antes del cambio no cuenta contra la unit, las reservas duran lo que dura quien
trabaja, y `next` es pequeño, rápido y sólo manda lo que cambió.

- **Pocas units a la vez.** `agent_runtime.limits.<proveedor>.subagents` (4) cuenta todos los subagentes vivos, no
  sólo los caros, y `limits.unattended_batch` (2) limita lo que una sesión desatendida lanza de una vez; el resto
  espera con `capacity`.
- **Presupuesto por ventana.** `agent_runtime.budget.<proveedor>` declara cuántos tokens puede gastar el automático
  en una ventana (`window_hours`, 5) y a qué porcentaje deja de lanzar (`stop_at_pct`, 70). El despertar se salta con
  `budget` y dice cuánto se gastó y cuándo vuelve a abrir; `nilo report` enseña el gasto por ventana. Sin
  presupuesto, nada cambia.
- **Antes de encender, qué va a lanzar.** `nilo autonomy:on` enseña el primer lote con su rol, modelo y esfuerzo, y
  lo que gasta de media una unit terminada de ese rol en el proyecto. `--dry-run` lo enseña sin encender nada.
- **Una pregunta no frena a las demás.** Con varias initiatives, el automático elige la primera que tiene algo que
  hacer; si todas esperan por ti, el despertar lo dice con `owner-waiting`, sus initiatives y sus preguntas.
- **El plan se revisa al registrarlo.** `work:add` y `work:update` cruzan cada unit de código con el resto de su
  initiative: `acceptance-broad`, `acceptance-collision`, `acceptance-template` y `missing-dependency`. En riesgo
  `high` o mayor rechazan hasta corregirlo o justificarlo en el `execution_profile` (`acceptance_isolated`,
  `independent_of`); `nilo plan:lint [--initiative ID]` enseña la revisión entera. Dos units juzgadas por la misma
  prueba no se lanzan a la vez: la segunda espera con `acceptance-overlap`.
- **Un auditor revisa el plan.** Una initiative con alguna unit abierta de riesgo `high`, `critical` o `l5`, o con
  más de 8 units abiertas (`agent_runtime.plan_audit.min_units`), no lanza nada hasta que un auditor delegado con
  `delegation:add --plan INITIATIVE --role auditor` deja PASS con `nilo plan:audit`. `next` pide la auditoría, la
  espera y, tras un FAIL, te devuelve sus hallazgos para corregir el plan. Una unit nueva de riesgo alto la invalida.
- **Fallos que ya estaban.** Si la aceptación falla, Nilo la repite y la corre sobre la base en el árbol aislado:
  `CAUSADO` reprueba como antes; `PREEXISTENTE` abre un seguimiento sin gastar ronda; `INESTABLE` deja el bloque
  bloqueado para estabilizarlo.
- **Reservas que duran lo que quien trabaja.** Un claim no vence mientras su subagente, su run de rol o su run de
  bloque sigan vivos, y al terminar cualquiera de ellos se suelta lo que dejó, también lo vencido. La delegación queda
  parada, no cerrada, para poder retomarla.
- **`next` pequeño y por cambios.** La salida compacta lista lo de la initiative activa y cuenta el resto en
  `elsewhere`; `nilo next --detail SECCION` da la lista entera. En cada turno el hook sólo manda las secciones que
  cambiaron y nombra las iguales y las quitadas. En proyectos grandes responde a tiempo: los runs se indexan una vez
  por decisión.
- **Sesiones acotadas.** `nilo session:purpose work --session-id ID --initiatives A,B` limita la sesión a esas
  initiatives; `next`, el fin de turno y la statusline no salen de ellas, sin pausarlas para nadie más.
- **Encargos con la memoria justa.** `delegation:add --compact-memory`, o `profile:set --launch-memory compact`
  para todo el proyecto, entrega sólo la memoria que toca la tarea y nombra lo que deja fuera.
- **Roles por unit.** Una unit de código declara `visual: true` o `false`: sin nada visual puede ir al developer
  aunque escriba en las rutas de interfaz, y las señales visuales (estilos, componentes, imágenes, textos,
  `config.ui.visual_signals`) lo rechazan con `UI-VISUAL-MISMATCH`. Sin el campo, la reserva por rutas sigue igual.
- **Capturas para el auditor.** Una unit `visual: true` de riesgo alto declara en `acceptance.visual_evidence` dónde
  deja su herramienta de pruebas las capturas, la consola y las peticiones fallidas; Nilo las guarda por ejecución, la
  aceptación falla sin ellas y el auditor las recibe en su brief.
- **Los modelos que ves son los que se usan.** La tabla de modelos de `ROLES.md` sale del perfil efectivo del
  proyecto, y `next` y `roles:doctor` avisan (`model_warnings`) si un agente corrió con otra familia de modelo.
- **Sondas en vivo para el explorador.** `nilo explore:probe` admite `http` (campos de una respuesta, sólo los
  declarados en `exploration.http_fields`), `pm2env` (qué variables de un proceso están puestas, sin su valor),
  `db-read --query NOMBRE` (consultas de sólo lectura que declaras y autorizas por huella) y `browser --url URL`
  (captura, consola, peticiones fallidas y accesibilidad con la herramienta de navegador de tu proyecto, en los
  dominios que declares). El explorador y el hack saben dónde acaba cada uno.
- **El aviso de secreto del hub** dice qué regla saltó y en qué ruta, sin enseñar el valor.
- **La medida de la mejora.** `nilo metrics:flow [--since ISO] [--until ISO] [--initiative ID]` da tokens por unit
  terminada y por subagente, units por despertar y despertares sin cupo, el porcentaje de fallos previos, las units
  registradas con señales del plan y si se corrigieron, turnos del orquestador por unit terminada, bytes y segundos
  de `next` por turno, claims vencidos y delegaciones paradas sin entregar. Lo que no se registró dice «sin medir».

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. Cambia el flujo: una initiative grande
o de riesgo alto espera la auditoría de su plan antes de lanzar, y una unit de riesgo alto que cruza mal con su plan
no se registra sin corregirlo o justificarlo. Ningún comando existente se quita.
## 1.4.1

Antes de construir, el orquestador te enseña las partes de un pedido y su orden con criterios fijos, y puede partir
una initiative que ya empezó. La vista enseña esas partes con tus decisiones y su arquitectura, la arquitectura se
avisa mientras decides, y llegan los arreglos del informe del proyecto de tarjetas.

- **Partes antes del árbol.** La guía `initiatives` separa una parte si se publica sola, se prueba sola, depende de
  un servicio externo o de otra aprobación, o usa otros datos o permisos (basta uno), y el orquestador te enseña la
  lista con su orden antes de escribir el árbol.
- **Partir una initiative que ya empezó.** `nilo work:split --initiative ID --units U-000,U-001 --title TEXTO
  --initiative-purpose TEXTO --initiative-release TEXTO` pasa lo que aún no empezó a una initiative nueva, en su
  fase y su bloque equivalentes; lo cerrado o en curso se queda. Cada unit nueva dice de dónde viene (`moved_from`) y
  la original queda retirada con un enlace a ella (`removal.moved_to`). Se niega sin escribir nada si algo está
  empezado o vivo, o si deja una dependencia esperando entre las dos.
- **Ampliar un bloque.** `nilo work:block:scope --block INITIATIVE/B-000 --add RUTA --reason TEXTO` amplía las
  carpetas que cubre un bloque en vez de abrir otro, con constancia en el árbol (`scope_changes`). No se amplía con su
  auditoría en curso, con units cerradas ni sobre la reserva viva de otra unit. `WORK-TREE-SCOPE` lo ofrece.
- **Arquitectura mientras decides.** Con la pregunta de arquitectura pendiente, un archivo nuevo que no cae donde lo
  pondría la opción propuesta da `ARCHITECTURE-PLACEMENT-ADVISORY` en `work:add`, `work:update` y el veredicto del
  bloque: avisa, no reprueba. Cuando la eliges, pasa a exigirse como antes.
- **La propuesta ve lo planificado.** Lo que escriben las units abiertas cuenta como las carpetas que una app va a
  tener, así que una app aún sin código también recibe recomendación; lo planificado fuera de toda app se nombra
  aparte. Si respondes la pregunta con texto propio, `next` vuelve a pedirla en vez de darla por hecha.
- **La vista de trabajo, por partes.** `nilo view` enseña las partes en el orden en que se entregan, con su estado,
  las decisiones que respondiste y, por app, su arquitectura y la última comprobación del bloque. La exportación
  oculta los secretos.
- **El rol manda sobre el encargo.** El objetivo de una delegación dice qué lograr; si choca con el prompt del rol,
  el agente sigue su rol y lo avisa en su entrega.
- **Las entregas tienen un sitio fijo.** La respuesta del developer, el diagnóstico del debugger y los checks del
  auditor van en `.Nilo/runtime/`, con la ruta escrita en el comando que dan `next` y el encargo, fuera del diff.
- **Arreglos.** Una validación con ejecutable de ruta relativa se busca desde su carpeta, no desde donde arrancó
  `nilo`. `external:status` informa de un run de rol sin fallar. Cuando no se puede reclamar una unit, la negativa
  dice en qué paso está su ciclo de código y quién tiene que actuar.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. No cambia ningún comando existente.

## 1.4.0

La memoria ya no tiene tope y se busca. Lo que dejas para después se guarda como notas, que vuelven solas cuando
importan. Los pedidos grandes forman frentes que se pausan y se retoman, y cada sesión dice a qué viene: trabajo o
consulta.

- **Memoria sin tope.** `memory:add`, `memory:sync` y la exploración ya no rechazan por tamaño
  (`MEMORY-INDEX-FULL` desaparece). Cada sesión recibe el núcleo (tus preferencias y lo que fijes con
  `memory:add --core`) y un mapa de temas por app; lo demás se busca con `nilo memory:search "consulta"
  [--topic TEMA]` y se lee con `nilo memory:show`. `MEMORY.md` pasa a ser ese núcleo y el mapa, no la lista entera.
- **Los agentes guardan memoria sólo por comando.** El gate les deniega escribir en `.Nilo/memory/` con Edit o Write
  y les da `nilo memory:add` y `nilo memory:remove`, que comprueban secretos y repetidos; `memory:add` avisa de las
  entradas parecidas (`similar`) para actualizar en vez de duplicar. Tú puedes seguir editando a mano.
- **Recuerdo en el momento justo.** Cada mensaje tuyo y cada encargo a un agente llegan con lo poco que la memoria y
  las notas saben de ellos, sin que nadie tenga que acordarse de buscar.
- **Notas.** Lo que queda para después (una idea, una mejora, un error que no es prioridad, lo investigado) se guarda
  con `nilo note:add`, no como memoria ni como documento: cada nota tiene número, tema y estado, se busca con
  `note:search`, se lista con `note:list`, se lee con `note:show` y se cierra con su prueba o su motivo
  (`note:close`, `note:reopen`). Viven en `.Nilo/notes/`, versionadas, y sólo las cambia la CLI.
- **Las notas se enlazan con el trabajo.** Una unit declara las notas que resuelve (`notes`): pasan a «en trabajo» y
  se cierran cuando la unit termina. Al planificar y al cerrar un bloque, Nilo enseña las relacionadas. Si cambian
  los ficheros que cita una nota, queda por comprobar y, sin otro trabajo, `next` propone `nilo note:review`.
- **Nada se pierde «para luego».** Un error que un agente encuentra fuera de su tarea se guarda como nota (o se
  añade a una parecida), y a un hallazgo de la inspección puedes responder `nilo inspect:decide --finding H-NNN
  --later`, que lo deja en una nota.
- **De la memoria y los documentos a las notas.** Tras actualizar, Nilo propone una sola vez revisar la memoria y
  `.Nilo/docs/`: el agente pasa a nota lo que era un pendiente con `nilo note:import --memory NOMBRE | --doc RUTA`,
  sin perder nada (`note:import:restore` lo devuelve) y `note:import:list` te dice qué pasó y cuánto bajó la memoria.
- **Las notas en `nilo view`.** Una sección con las abiertas por tema, las cerradas recientes, un buscador y la nota
  entera.
- **Frentes.** Las initiatives que nacen de un mismo pedido forman un frente con su avance («Real Estate 5/9»). Una
  initiative nueva lo declara al crearse (`placement.stream` en `work:add --from` y en `work:plan:write`; sin él, el
  comando lo pide). `nilo stream:list` los enseña y `nilo stream:assign` agrupa las que ya tienes cuando lo confirmas.
- **Pausar y retomar un frente.** `nilo stream:pause --stream ID [--reason TEXTO]` lo saca de `next` para todas las
  sesiones, de la autonomía y de `wake`, sin tocar sus units; `nilo stream:resume --stream ID` lo devuelve donde
  quedó. `--all --except ID` pausa todos los demás en un paso cuando algo urgente pasa delante.
- **Cada sesión dice a qué viene.** Una sesión nueva recibe un resumen y no trabajo hasta que dices a qué viene:
  `nilo session:purpose work --session-id ID [--stream FRENTE]` para trabajar la cola (con `--stream`, sólo ese
  frente) o `consult` para preguntar o investigar. Una consulta no recibe trabajo, no reclama units ni cambia código,
  y termina en nada, en una nota o en un frente nuevo que guarda lo investigado como su origen. Las sesiones
  desatendidas siguen siendo de trabajo.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. Después del upgrade, al abrir una
sesión dile a qué viene (el orchestrator lo pregunta): hasta entonces no recibe trabajo. Una initiative nueva tiene que
declarar su frente, y un agente que escribía en `.Nilo/memory/` con Edit o Write debe usar `nilo memory:add`.

## 1.3.0

Nilo se instala sin terminal en Windows con un instalador gráfico. La autonomía trabaja una lista de initiatives que
autorizas, a tu lado y sin horario. Aceptar y auditar un bloque ya no se pierde si el comando tarda.

- **Instalador gráfico para Windows.** Un instalador descargable desde las versiones de GitHub comprueba los
  requisitos, guía la obtención de Node.js, instala Nilo tras confirmarlo y prepara la carpeta que eliges enseñando
  antes lo que va a cambiar. Por defecto te lleva a la app de Claude, sin terminal: en su sección «Code» eliges la
  carpeta y pegas la primera petición, y Nilo actúa allí como en la terminal. Si prefieres la terminal, instala el CLI
  de Claude Code o de Codex y lo abre en la carpeta con la primera exploración ya enviada.
  Verificado en Windows x64. **No está firmado**: Windows puede avisar con SmartScreen («Más información» →
  «Ejecutar de todas formas»). Linux y macOS no tienen instalador en esta versión; siguen con npm.
- **Autonomía por initiatives.** `nilo autonomy:on --initiatives ID[,ID...]` autoriza una lista ordenada; la
  autonomía la trabaja en ese orden y se apaga sola al terminarla. El horario se retira: `--daily`, `--zone` y las
  fechas responden con `AUTONOMY-SCHEDULE-RETIRED`. `autonomy:setup` también recibe la lista.
- **Tu chat no detiene la autonomía.** Cada initiative la trabaja una sola sesión a la vez: la tuya y la
  desatendida se reparten la lista, y `next` te dice cuál lleva la otra (`held_elsewhere`). Para tomar lo que hace la
  sesión automática: `nilo autonomy:takeover --session-id ID`, que la detiene, suelta su trabajo y te pasa sus
  initiatives con el paso donde quedó.
- **La inspección es un vigilante aparte.** Con `nilo autonomy:inspect:on`, una vez al día revisa el proyecto sin
  escribir código ni crear trabajo, y te deja un resumen (`.Nilo/exploration/INSPECCION.md`). Tú decides cada
  hallazgo: `nilo inspect:decide --finding H-NNN --authorize|--decline`. Corre aunque la autonomía de initiatives
  esté apagada.
- **Cupo agotado.** Una sesión desatendida que se queda sin cupo devuelve su trabajo (claims y delegaciones) para
  que la siguiente lo retome, y la cuenta espera a la hora real de reinicio, también cuando el proveedor la da como
  hora de reloj con zona.
- **Bloques que no se pierden.** `nilo code:block:accept` y `nilo code:block:audit` comprueban al momento lo que
  los impide y corren desacoplados: devuelven un `run_id` y siguen aunque el host corte el comando o termine el
  turno. El veredicto se lee con `nilo code:block:status --run RUN [--wait]` (o con `--wait` en el propio comando).
  Mientras corre, el bloque es del run; si su supervisor muere, se lee `INTERRUPTED` y el bloque queda libre.
- **Validaciones de lo que el bloque toca.** Cerrar un bloque corre sólo las validaciones cuyo `scope` contiene lo
  que cambió o depende de ello por el grafo del espacio de trabajo; las de raíz corren siempre. Lo omitido queda en
  el registro del bloque con su motivo. El check de arquitectura elige sus apps con la misma regla.
- **Menos trabajo repetido de los agentes.** La aceptación que el developer corre con `nilo code:run:try` entra en
  su entrega como prueba verificada por Nilo si no cambia nada después. `nilo code:block:checks --block REF --out
  PATH` le da al auditor la lista exacta de checks del bloque para rellenar.
- **Subagentes de Codex.** El claim que toma un subagente nativo de Codex se liga a su identidad, y ya puede
  escribir en su propia reserva.
- **Windows sin Git.** Sin Git Bash, Claude Code ejecuta los hooks y los comandos con PowerShell, y los hooks de Nilo
  no llegaban a correr. Ahora Claude Code los lanza sin pasar por ninguna shell, y las protecciones, los permisos y
  las reglas de denegación cubren también su herramienta `PowerShell`. `nilo upgrade --apply` reescribe los hooks de
  un proyecto existente.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. En Codex, aprueba de nuevo los hooks
cuando el anfitrión lo pida: hay uno nuevo. Quien automatizaba `code:block:accept` o `code:block:audit` leyendo su
veredicto en la salida debe usar `--wait` o `code:block:status`.

## 1.2.0

Nilo revisa la memoria del proyecto periódicamente y puede consolidar entradas equivalentes conservando sus originales para recuperarlos.

- **Revisión acotada.** Detecta candidatos y comprueba fuentes sin desplazar trabajo activo. Un agente contrasta cada pareja; las contradicciones, dudas y fuentes que no pueden verificarse quedan sin fusionar. La revisión también se puede iniciar con `nilo memory:review`.
- **Recuperación.** Las fusiones conservan originales fuera del índice y comprueban cambios concurrentes. `nilo memory:review:restore --id ID` restaura una revisión cuando no hay cambios posteriores; `nilo memory:recover` recupera una operación interrumpida.
- **Informe.** `nilo memory:review:history` y `nilo memory:review:show --id ID` muestran revisiones, dudas, fusiones y medidas. El tiempo y el tamaño del índice se miden; los tokens y el coste se declaran desconocidos cuando no hay datos atribuibles.
- **Dónde guardar conocimiento.** La guía `nilo guide knowledge-placement` distingue código y pruebas, documentación, memoria y comentarios próximos al código, respetando la documentación existente del proyecto.

La revisión automática depende de una sesión de Nilo o de la autonomía instalada. Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI.

## 1.1.0

La memoria del proyecto llega al inicio de las sesiones y al lanzamiento de los roles de Claude y Codex, incluidas las entradas generales sin rutas asociadas. Los briefs dejan de repetir el índice.

- **Memoria completa.** Si el índice falta, está desactualizado o supera su presupuesto, Nilo detiene su entrega en vez de usar una copia incompleta. `nilo memory:sync` lo reconstruye cuando las entradas caben en el límite.
- **Reanudación.** Nilo conserva huellas por sesión y prepara sólo los cambios desde la última entrega. Tras limpiar o compactar el contexto vuelve a preparar el índice; el contenido que retiene el anfitrión no es observable. `nilo memory:reset-context --session-id ID` permite recuperar una huella dañada y hace que el índice se envíe de nuevo.
- **Diagnóstico honesto.** `nilo doctor` distingue el contexto preparado y los despachos registrados de la recepción real, que el anfitrión no siempre permite comprobar. En Codex, la aprobación registrada no demuestra por sí sola que el hook se ejecute.
- **Protección de roles.** Una revocación confirmada de los hooks impide delegar a Codex; si una aprobación previa ya no puede comprobarse, Nilo continúa y advierte. La guarda de Git también reconoce los subagentes nativos de Claude identificados por su sesión.
- **Integración.** La actualización recupera la configuración de memoria automática de Claude que pertenecía al propietario y deja de configurar una segunda carga del índice de Nilo. La comprobación de hooks usa el ejecutable Node con que se instalaron, aunque se consulte desde otro.

Ejecuta `nilo upgrade --apply` en cada proyecto después de actualizar el CLI. Revisa `nilo doctor` y aprueba los hooks de Codex cuando el anfitrión lo solicite.

## 1.0.28

La página de npm presenta a Nilo con el ajolote elegido, una portada nueva y un recorrido más claro desde la instalación hasta la vista local.

- **Licencia.** El código propio de Nilo se distribuye bajo MIT; los componentes de terceros conservan sus términos, identificados en el paquete.
- **Dependencias visibles.** GSAP y Three.js pasan a ser dependencias npm fijadas, en lugar de copias dentro del paquete. La vista las usa desde la instalación y sigue verificando sus huellas; la exportación continúa funcionando sin cargar bibliotecas externas.
- **Información para decidir.** El README explica requisitos, instalación, funcionamiento, límites y componentes de terceros. Las notas y la referencia histórica conservan los detalles anteriores.
- **Interrupción verificable.** El supervisor comprueba si el sistema terminó el proceso antes de registrar `INTERRUPTED`; si falla, conserva el error y mantiene la vigilancia hasta su final real.
- **Pruebas en Windows.** La prueba de vista espera su cierre ordenado antes de eliminar el proyecto temporal, de modo que no interrumpe operaciones de Git en curso.

No hace falta migrar el estado de los proyectos. Actualiza el CLI con `nilo update --apply` o con npm.

## 1.0.27

Nilo registra las etapas de tiempo desde el módulo que observa cada frontera: preparación y despacho de una
delegación, claims, estados del ciclo de código, comandos, preguntas pendientes del Human-Gate, intentos de
admisión, pausas del proveedor y exploración hasta su clasificación.

- Cada etapa conserva sus extremos, fuente, unit y delegación cuando se conocen. Los datos ausentes y los
  intervalos cuyo final precede al inicio quedan con duración desconocida; medirlos no bloquea el trabajo.
- Los transcripts de Claude y Codex emparejan herramientas por su identificador, incluso en paralelo. Sus cursores
  evitan registrar de nuevo lo ya leído y conservan las llamadas abiertas entre paradas. El intervalo `model`
  incluye la latencia del proveedor: no es una medida de inferencia pura.
- Los runs externos conservan el total como `provider+tool`, sin repartirlo entre modelo y herramientas. Los
  latidos y los finales distinguen lo vivo, lo terminado y los cortes detectados por falta de latido.
- El registro nuevo es `.Nilo/runtime/metrics/stages.jsonl`. Una revisión sustituye a la anterior por su identidad,
  y los registros de flujo anteriores sin instrumentación no se reconstruyen. Los intervalos pueden solaparse;
  no deben sumarse como si fueran tramos consecutivos. Esta versión incorpora el registro, sin un comando nuevo.

## 1.0.26

La guía de arquitectura explica el catálogo de Nilo y la herramienta que exige cada alternativa sin remitir a una
carpeta de investigación del entorno de desarrollo, que no se distribuye con el paquete. La referencia interna
del código queda actualizada a la ubicación vigente de esa investigación.

## 1.0.25

`nilo next` deja de pagar la historia de tu proyecto. Un proyecto con meses de trabajo acumulaba miles de
delegaciones cerradas, cientos de sesiones y runs terminados, y cada decisión los leía todos para quedarse con lo
vivo; el hook de abrir sesión llegaba a pasar de sus 10 s y la sesión empezaba sin estado.

- **Una decisión lee lo vivo.** Las delegaciones cerradas, los runs externos terminados y entregados de lo que ya
  no está vivo y las sesiones desatendidas terminadas y nombradas quedan marcadas al archivar, y `next` no las
  abre. La sesión que pregunta se lee por su id, no entre todas. Nada se mueve ni se borra: `delegation:list`, la
  vista y las métricas siguen dándolo todo.
- **El diario del trabajo se comprueba donde importa.** `next` comprueba lo vivo; lo archivado lo siguen guardando
  la puerta de escritura y la validación completa del plan. Una initiative viva borrada a mano sigue saliendo como
  cambio fuera de los comandos.
- **Al abrir sesión, nada compite con `next`.** El hook comprueba si toca buscar una versión nueva antes de lanzar
  nada; si ya se buscó hoy, no arranca un segundo Nilo.
- **Tu proyecto se pone al día solo.** El primer cierre de una unit, o `nilo upgrade`, marca la historia que ya
  tenías. Con 1.000 registros terminados por almacén, `next` pasa de 8,2 s a 1,4 s y hace las mismas lecturas de
  fichero que sin historia.
- **El presupuesto se mide también por la historia.** Una prueba exige que las lecturas de `next` no crezcan con lo
  terminado, y otra, que el hook de abrir sesión entregue el estado de un proyecto con historia en menos de la
  mitad de su presupuesto de reloj.

## 1.0.24

`nilo next` vuelve a caber en su presupuesto en proyectos grandes: con muchos repos anidados, con muchas units en
curso y con las dos cosas a la vez. Las rutas con tildes o comillas llegan enteras.

- **Muchos repos anidados ya no agotan el hook.** Con una raíz sin git y 20 repos dentro, `next` tardaba unos 10 s:
  cada repo recorría el árbol entero y lanzaba cuatro procesos de git, uno detrás de otro. Ahora el árbol se recorre
  una vez por decisión, cada repo cuesta un solo `git status`, y los repos se leen a la vez, sin pasar del número de
  procesadores de la máquina. Ese proyecto baja de 8,6 s a 1,5 s.
- **Muchas units, menos lecturas.** Con 200 units en curso, una decisión leía varias veces el árbol, el documento y
  el run de cada unit: más de 9.000 operaciones de fichero. Ahora cada uno se lee una vez por decisión, y `next`
  baja de 7 s a 3,5 s.
- **Los hooks de cada mensaje y de cada fin de turno esperan menos.** Al medir el progreso, el hook Stop pedía la
  cabeza de cada repo con un proceso por repo, en serie. Ahora la saca del mismo `git status` que ya leyó la
  decisión: con 200 units y 50 repos, Stop baja de 8,4 s a 4,4 s.
- **Rutas enteras.** Un fichero como `src/a/canción.js` salía en `next` como `"src/a/canci\303\263n.js"` y ninguna
  reserva lo cubría. Toda lista de rutas que Nilo lee de git llega ahora tal cual, con tildes, eñes, espacios,
  comillas o renombrados: en lo sin dueño, en la medida de una entrega, al congelar y en la exploración.
- **El presupuesto se mide por cada eje que cuesta.** La prueba del presupuesto mide `next` y el hook Stop con 200
  units, con 50 repos anidados y con los dos juntos, y exige la mitad del presupuesto, para dejar margen a una
  máquina cargada.

## 1.0.23

Lo que tu proyecto ya dejó escrito sobre su arquitectura cuenta: cuando Nilo te propone una, cuando la adopta y
cuando vigila que se cumpla.

- **Lo que ya declaraste es evidencia.** Al detectar la arquitectura de cada app, `nilo architecture:propose` lee
  también tus documentos, de la app y de la raíz: `ARCHITECTURE.md`, `docs/architecture*`, los ADRs y las secciones
  de estructura del README y de `CONTRIBUTING.md`. Lee además las configuraciones que ya hacen cumplir fronteras:
  Steiger, dependency-cruiser, ESLint con reglas de fronteras, Nx y Turborepo. Cada cosa lleva su `ruta:línea`.
- **Lo documentado va primero.** Si un documento nombra una arquitectura del catálogo, es la primera opción de la
  pregunta, y la opción dice qué documento la describe y en qué línea. Si describe una organización propia, va primero
  «Fijar la actual». Sin nada declarado, la pregunta es la de siempre.
- **La adopción usa la comprobación que ya tienes.** Si la app ya tiene la configuración de la herramienta, o una
  que ya comprueba fronteras y sirve para cualquier arquitectura, el contrato la usa: con tu script si ya la corre, y
  con tu registro de lo existente si lo tiene. La unit de adopción la extiende en su sitio en vez de instalar otra al
  lado, y esa configuración queda protegida. El esquema del contrato admite `check.config`, y `nilo upgrade` lo
  instala.
- **La documentación que contradice el contrato se avisa, no se reescribe.** Con un contrato vigente, `nilo inspect`
  compara tus documentos con él. Si uno nombra otra arquitectura, o describe un sitio para el código que el contrato
  no tiene, abre un hallazgo de documentación que engaña con las dos evidencias. Es de riesgo alto: te pide
  autorización antes de que una unit corrija el documento. Nilo nunca lo edita por su cuenta, y el hallazgo se
  resuelve solo cuando el documento vuelve a cuadrar.

## 1.0.22

Nilo se instala y se actualiza desde npm, y la numeración empieza una línea nueva en la que el número que más avanza
es el último. 1.0.22 va después de 22.8.0.

- **Instalar desde npm.** `npm install -g nilo-cli`. Cada release publica en el registro el mismo tarball que se
  verifica, y se comprueba que el registro sirve los mismos bytes. La licencia sigue siendo `UNLICENSED`: el código
  es visible, pero no concede derechos.
- **`nilo update`.** Dice si hay una versión nueva, y `nilo update --apply` la instala en el mismo prefijo que el CLI.
  Después comprueba el `--version` nuevo, enseña estas notas y dice qué proyectos necesitan `nilo upgrade` (el
  actual y los del hub), con su preview; nunca corre `upgrade` por su cuenta. Desde npx dice `npx nilo-cli@latest`.
  Una sesión desatendida no instala. Sin red, o si npm falla, lo dice y no cambia nada.
- **`next` avisa de las versiones nuevas.** Al abrir sesión, el hook lanza separado `nilo update --check --save`,
  que consulta el registro como mucho una vez al día y sólo en una instalación global. `next` lee lo guardado, sin
  salir a la red, y avisa a la sesión del propietario con `update_available`; a un subagente o a una sesión
  desatendida, no.
- **El feedback se guarda en tu máquina.** El canal remoto está cerrado. `nilo harness:feedback` compone el mismo
  informe (secretos y datos del perfil redactados, versiones, cabecera de contenido no confiable) y lo guarda en
  `NILO_HOME/feedback/`, fuera del proyecto: envía ese archivo a quien te entregó Nilo. `harness:feedback:list`
  enseña los guardados; `:show` y `:comment` dicen que el canal está cerrado. Ya no se lanza `gh` para feedback, y
  la guarda que redirigía los issues a mano contra el tracker sale con él.
- **La numeración nueva.** El último número sube en cada release. El del medio sube cuando cambia un contrato
  público de forma que se nota (un comando quitado o renombrado, una migración incompatible, un flujo distinto). El
  primero sube sólo por decisión del propietario. El manifest de cada proyecto guarda la línea de su versión
  (`product.release_line`) y Nilo ordena por ella, nunca por el número solo: un proyecto en 22.x cuenta como
  anterior y `upgrade` lo sube. Los tags de release son `nilo@X.Y.Z`; los `vX.Y.Z` de antes se quedan como están.
- **Pasar de un tarball a npm.** Quien tiene 22.x instalado desde un tarball instala una vez a mano en el mismo
  prefijo, `npm install -g nilo-cli --prefix PREFIJO`, y sube cada proyecto con `nilo upgrade --apply`. Desde ahí se
  encarga `nilo update`. Si cambias de prefijo, `next` avisa con `AGENT-INTEGRATION-STALE` y `upgrade --apply`
  reescribe la integración. Un CLI 22.x que no se actualizó rechaza un proyecto ya subido a 1.0.22 con
  `UPGRADE-FROM-TOO-OLD`, sin tocarlo: actualiza ese CLI. Un proyecto anterior a 11.0.0 sube primero con el tarball
  12.x que te dio quien te entregó Nilo, porque npm no lo tiene.

## 22.8.0

El código del flujo respeta la arquitectura que elige el propietario y se reorganiza en vez de acumularse, y Codex
trabaja la unit con las mismas garantías que un subagente.

- **La arquitectura que eliges, absoluta.** Cada app (cada directorio con su manifiesto) y el ecosistema pueden tener
  un contrato en `.Nilo/architecture/` que sólo escribe tu respuesta. La exploración detecta cómo está organizada cada
  app y `nilo architecture:propose` te la pregunta con alternativas reales, la recomendada primero y «Fijar la actual»
  siempre. `nilo architecture:apply` deja el contrato y, si la arquitectura tiene herramienta, su unit de adopción
  (una reorganización que instala la comprobación y registra lo existente como deuda que sólo encoge). Desde ahí,
  `work:add` y `work:update` rechazan un archivo nuevo fuera de su lugar (`WORK-ARCHITECTURE-PLACEMENT`) o sobre lo que
  protege (`WORK-ARCHITECTURE-PROTECTED`), la aceptación de cada bloque corre el `check` de la app y una violación nueva
  reprueba sea cual sea el riesgo (`ARCHITECTURE-CHECK-FAILED`), y el gate de escritura deniega lo protegido.
  Cambiarlo es otra respuesta tuya (`architecture:propose --change`), que abre una initiative de migración aparte.
  `nilo architecture:show` dice qué tiene cada app. Guía `architecture`.
- **Reorganizar, no acumular.** La talla de una unit cuenta lo que pesa lo que toca: `max_files_changed` cuenta los
  archivos existentes que cambia, los nuevos de su reserva van aparte (`files_created`) y hacer crecer un archivo
  grande es la señal `heavy-file`; la entrega lleva `weight` por archivo. `nilo inspect` abre, sin modelo, los archivos
  que acumulan como hallazgo de estructura, y una unit `change` sobre uno de ellos depende antes de su reorganización
  o lleva `structure_decision` con el motivo (`WORK-HOTSPOT-UNADDRESSED`). `code_unit.intent: "refactor"` es una
  reorganización: su aceptación pasa en la base y en el candidato (`REFACTOR-BASE-RED`). `nilo structure:check` es un
  límite de tamaño con trinquete (`quality.structure`), que la pregunta «Tamaño» registra como validación `lint`.
- **Codex ejecuta developer y explorer.** Nilo observa, sin escribirla, si confiaste el proyecto en Codex y aprobaste
  sus hooks en `/hooks` (`external:list`, `nilo doctor` en `codex-hooks`); sin eso, el rol va al subagente con el
  remedio. La protección del run de un rol es una sola política para todos los proveedores: en Codex, el gate de
  escritura y la guarda de Git van en su `PreToolUse` (`apply_patch` y `Bash`; en un run de rol, `git add`, `commit` y
  `push` se deniegan), y agente, claim y delegación salen del entorno del run. Contrastado con `codex exec` 0.159.0.
- **Tu aislamiento.** El run del rol corre en la raíz con el aislamiento que configuraste en tu CLI, y su límite son los
  hooks de Nilo: puede correr la suite y levantar un servidor local. `external.confinement: "restricted"` vuelve al
  sandbox de la CLI con la red local. La delegación y `doctor` (`role-run-confinement`) dicen cuál tiene.
- **Una unit de código no va a `out/`.** `external:run --write --id` de una unit de código se niega
  (`EXTERNAL-RUN-NOT-FOR-CODE`) y lleva a `delegation:add`; el insumo de una capacidad (una imagen) sigue por su run.
- **Correcciones.** Un run de rol cuenta una sola vez en la admisión, también en el instante entre escribirse su run y
  confirmarse su delegación. `init` y `upgrade` instalan los schemas de una sola lista: un proyecto actualizado recibe
  el del contrato de arquitectura (y `current.schema.json`, que `upgrade` no reponía).
- **Al actualizar.** `upgrade --apply` instala el `PreToolUse` de protección en `.codex/hooks.json`; Codex te pedirá
  aprobarlo en `/hooks`. Sin contrato, cada app trabaja como hasta ahora y `next` propone la pregunta de arquitectura.

## 22.7.0

La autonomía se propone y se instala sola, con un horario diario en la zona del propietario, que sólo mira el estado y
la apaga. Esta release publica también 22.4.1 y 22.5.0, que no se publicaron por separado.

- **Horario diario en tu zona.** `nilo autonomy:on --daily 01:00 09:00 --zone America/Panama`: trabaja cada día en esas
  horas de tu zona, aunque la máquina viva en UTC; uno que cruza la medianoche es del día en que empieza y los
  cambios de hora se respetan. La forma de una sola vez sigue, ahora también con `--zone`. `off` suspende el horario
  hasta que lo reactives. `autonomy-window.json` pasa a 2.0.0 (`kind: daily|once`, `zone`); el de antes se lee como una
  sola vez. `machine.json` guarda tu zona (`owner_zone`) y `status` da las horas en tu zona y en la de la máquina.
- **`nilo autonomy:setup`.** Todo lo de la máquina en un paso: el tipo detectado (o el que digas), la cuenta de la
  sesión (`:default`, comprobada antes de instalar nada), el registro, el timer con su prueba y el horario. Si la cuenta
  no tiene CLI o sesión, o la prueba del timer falla, se detiene. Se niega en una sesión desatendida.
- **Nilo la propone.** `next` trae `autonomy_offer` una vez a la sesión del propietario en una máquina sin autonomía y
  con trabajo pendiente; la sesión la pregunta y, con tu respuesta, corre `setup` o `nilo autonomy:offer
  --decline|--later` (un no no se repite; «más tarde», a los 7 días). Leer `next` no la consume.
- La guía `autonomy`, el README y las instrucciones del orchestrator lo cuentan desde lo que vive el propietario.

## 22.5.0

Perfiles de modelos, roles en la otra CLI, resultados por perfil y una sola admisión.

- **Perfiles de modelos.** Una tabla `perfil × proveedor × rol` con tres perfiles: `economico`, `equilibrado` y
  `maxima-calidad`. El proyecto elige `agent_runtime.profile` y puede ajustar un rol (`agent_runtime.roles.<rol>`), que
  gana al perfil y sobrevive a un cambio de perfil. `nilo profile:show` da la matriz efectiva y de dónde sale cada
  valor; `nilo profile:set` la cambia, valida y regenera los perfiles nativos y la sesión. El auditor va en esfuerzo
  medium en los tres. `upgrade` deja los proyectos en `equilibrado`, que es la matriz de antes con el auditor en
  medium; en Codex, el perfil es el modelo de toda la sesión (`gpt-6.2-sol` high en `equilibrado`). Los runs que lanza
  Nilo (la sesión desatendida y los roles en la otra CLI) corren con el modelo y el esfuerzo del perfil por argumentos
  contrastados; en la sesión interactiva de Codex Nilo lo recomienda y dice el que observó si difiere.
- **La otra CLI ejecuta developer y explorer.** Con dos CLIs verificadas, esos roles los ejecuta la que no es la
  principal, sin preguntar: un run de rol que trabaja la unit como un subagente (claim, reserva, gate, auditoría), con
  su consumo una vez y reanudable si se corta. Hoy lo puede hacer Claude con Codex de principal; Codex no ejecuta roles
  hasta contrastar su protección (`codex exec` 0.159.0 no corre los hooks de un proyecto sin confianza). Si la otra CLI
  no puede (pausa, sesión caída, desinstalada), el rol va al subagente con el motivo y la siguiente vuelve a ella.
- **Sin permiso por initiative.** La decisión permanente del propietario cubre el uso de otro proveedor en cualquier
  initiative: Nilo ya no añade esa pregunta al Human-Gate. Un «no» que ya diste en una initiative se respeta en ella;
  correr sin aislamiento sigue siendo por initiative.
- **Resultados por perfil y ejecutor.** Cada medición del registro de consumo lleva el perfil, el esfuerzo y el
  ejecutor de su delegación o su sesión (las anteriores quedan `sin-perfil`). `nilo metrics` y el Observatorio dan
  medidas por unit y comparan perfiles y ejecutores con su muestra y su periodo; el Observatorio gana los filtros de
  perfil y ejecutor.
- **Una sola admisión.** Cuenta los subagentes pesados por proveedor, los runs externos (de rol y de capacidad), las
  pausas y los procesos de la máquina, bajo el candado. `agent_runtime.limits` sustituye a `max_parallel_opus`, que
  `upgrade` lleva a `limits.claude.heavy`. Un modelo sin clase cuenta como pesado.
- La guía de delegación, las guías `delegation-launch` y `external-agents`, el README y UPGRADES lo cuentan.

## 22.4.1

Arreglos de raíz antes de los perfiles de modelos: lo que Nilo escribió se reconoce por su registro, el lanzamiento
aplica lo que registra, una sola admisión atómica al tope de subagentes pesados, leer el estado no lo cambia y una
sola definición de las métricas. Sin comandos ni claves de configuración nuevas.

- **La configuración que escribe Nilo se reconoce por su registro.** `integration.json` guarda el valor que Nilo
  escribió en cada clave de `.claude/settings.local.json` (`model`, `effortLevel`, `autoMemoryDirectory`, el `env`) y
  de `.codex/config.toml`. Una clave es de Nilo si su valor es el registrado; si no, es del propietario: se guarda y
  `--remove` la devuelve. Hasta 22.4.0 se decidía por igualdad con lo que Nilo escribiría hoy: tras un cambio de la
  matriz o al mover el proyecto, un valor de Nilo pasaba por del propietario y `--remove` lo «reponía». Una clave
  propia de Codex, que antes se perdía al quitar la integración, ahora vuelve. El primer `upgrade` siembra el registro
  una vez con la regla anterior.
- **El lanzamiento aplica lo que registra la delegación.** Se contrasta con el `nilo-<rol>.md` instalado: sobre un
  perfil generado, `launch` pasa `model` y `effort` cuando difieren de su frontmatter (la UI/UX de riesgo `low` corría
  Sonnet con el esfuerzo `high`; ahora corre Sonnet `medium`). Un perfil del propietario manda: la delegación registra
  su modelo y su esfuerzo y `roles:doctor` informa la divergencia (`owner_profiles`). La delegación gana
  `model_source`, `effort_source` y `effort_applied`; el argumento `effort` de la herramienta Agent se contrastó con
  Claude Code 2.1.330.
- **Una sola admisión al tope de subagentes pesados.** Las delegaciones preparadas y no vencidas cuentan, y
  `delegation:add` decide dentro del candado: dos sesiones a la vez ya no pasan del tope. `next` y el lote usan la
  misma decisión con el modelo que correría de verdad. Qué modelo es pesado es una clase declarada de cada modelo.
  Una prueba que preparaba muchas delegaciones Opus sin confirmarlas puede encontrar ahora el tope lleno: confirma o
  cierra las preparadas.
- **Leer `next` no cambia nada.** La vista, `wake`, el relevo y `nilo report` sólo leen la decisión; persistir el
  corte de un run sin latido, registrar la decisión de seguir sin un insumo y marcar los avisos «mientras no estabas»
  y de runs terminados lo hace `nilo next` (el del hook de contexto) después de entregarlos. Un aviso ya no se lo
  queda la vista ni un fin de turno. Los pasos que delegan llevan su intención estructurada (`delegation`).
- **`nilo metrics` y el Observatorio dan la misma cifra.** Un solo lector de resultados: la primera auditoría sale del
  registro de bloque, no de la historia del auditor por unit, así que `first_pass_acceptance_rate` puede cambiar
  (`nilo metrics` gana `first_pass` con su recuento). Lo no medido es `null`: `per_work_item.duration_ms` es la suma
  de lo medido y `cycles` las rondas del run de código; antes daban 0 sin datos. En la matriz rol × modelo, las rondas
  y la primera auditoría van a las celdas de developer y UI/UX; la del auditor lleva las auditorías que hizo.
- La guía de delegación, la arquitectura y la guía `view` lo cuentan.

### Autonomía en un servidor Linux (#101)

La autonomía de 21.6.0 no llegaba a trabajar en un servidor Linux con systemd: cada sesión desatendida moría a los
pocos segundos con SIGTERM, y el timer no encontraba la CLI de la cuenta sin escribir el PATH a mano.

- **Lo desacoplado vive en su propia unidad.** systemd mata el cgroup entero de `nilo-wake.service` al terminar
  `wake`, y con él al supervisor y a su `claude -p`. Con gestor de usuario de systemd, el supervisor de la sesión
  desatendida y el de cada run externo arrancan en una unidad transitoria propia (`nilo-unattended-<id>`,
  `nilo-external-<run>`, con `systemd-run --user`), que no depende de `nilo-wake` ni de una sesión SSH. Sin gestor de
  usuario, en Windows y en macOS sigue el desacople de proceso. Si `systemd-run` falla, la sesión queda FAILED con su
  motivo. El registro guarda la unidad (`runner.unit`) y `autonomy:status` la nombra.
- **El timer lleva su entorno y corre sin sesión.** La unidad de systemd y el agente de launchd llevan el `PATH` de
  quien instala (sólo el PATH: nunca otras variables); reinstalar lo actualiza. En Linux, `install` lee el linger y lo
  activa; si el sistema no le deja, falla con `AUTONOMY-LINGER` y `sudo loginctl enable-linger <usuario>` en vez de
  instalar un timer que no correría. Ya no hace falta escribir el PATH en `autonomy.env` ni el `loginctl` a mano.
- **La instalación se prueba por el propio timer.** `install` arranca la unidad hermana del timer (`nilo wake
  --probe`: mismo entorno, mismo ejecutable), que resuelve la CLI de cada cuenta registrada y `nilo` y desacopla un
  hijo que debe latir después de que `wake` terminó. El resultado queda en el registro de la máquina (`probe`); si
  falla, `install` responde `probe-failed` con cada comprobación y su motivo. `autonomy:status` y `nilo doctor` lo
  muestran y `nilo doctor --probe` lo repite.
- **La sesión que termina suelta el mando.** Las hooks de Claude y Codex ganan SessionEnd: quien tiene el lease lo
  suelta al cerrar, y `wake` ya no espera hasta 30 minutos. `upgrade` (o `nilo agents:integration --apply`) reescribe
  las hooks.
- **`wake:runs` y `autonomy:status` dicen lo que pasó.** Un despertar sin lanzamientos ya no dice `no-work`: su motivo
  sale de sus proyectos (`reasons`; uno solo se nombra, varios se cuentan). La sesión lanzada lleva su final, leído
  de su registro en el proyecto (`session_ended: INTERRUPTED (SIGTERM), a los 9 s`), también cuando su supervisor
  murió por una señal. `autonomy:status` da por proyecto la última sesión desatendida con su final y su duración.
- La guía `autonomy` y la arquitectura lo cuentan.

## 22.4.0

Profundidad 3D en `nilo view` con Three.js: la constelación del trabajo, el río del flujo, las órbitas de los agentes
y el ciclo de código, cargados sólo donde se usan y siempre con su equivalente 2D. Esta release publica también lo de
22.2.0 (el Observatorio) y 22.3.0 (la vista que se mueve), que no se publicaron por separado.

- **Un escenario 3D.** Un solo módulo crea el renderizador WebGL: cámara orbital que encuadra lo que hay, bucle,
  pausa con la pestaña oculta, selección con puntero y teclado, recuperación del contexto gráfico (si no vuelve, la
  vista pasa a 2D y lo dice) y liberación de todo al salir de la sección. Las escenas son módulos ES que la página
  pide con `import()` la primera vez que hace falta; el CSP no cambia.
- **Constelación del trabajo** (Trabajo): initiatives, fases, bloques y units como grafo 3D; cada unit brilla con el
  tono de su estado, como en 2D, y las dependencias que hacen esperar a otra initiative van discontinuas y en otro
  color. Elegir una unit, con el puntero o con el teclado, abre su detalle.
- **El río** (Trabajo): las fases de cada initiative como tramos; las units avanzan por el de su fase según su
  estado, lo bloqueado se queda quieto y el punto activo del flujo se ilumina y se mueve con el siguiente aviso en
  vivo.
- **Órbitas de agentes** (Agentes): un núcleo por proveedor del catálogo y otro para la sesión; los subagentes y runs
  vivos orbitan a la velocidad de su consumo medido y lo caído (un subagente sin transcript, un run cortado sin leer,
  un proveedor en pausa) se apaga. El modelo de la vista lleva el catálogo (`agents.providers`).
- **Ciclo de código** (detalle de una unit): la máquina de estados de los code-runs en 3D con un pulso que recorre
  las transiciones guardadas del run, ronda por ronda. El modelo lleva esas transiciones (`code_run.transitions`).
- **2D siempre a mano.** Cada escena enlaza su equivalente 2D en la misma vista, y el botón 3D/2D junto al título se
  recuerda; en 2D no se descarga Three. Sin WebGL, con «reducir movimiento» (elegir 3D a mano deja un cuadro
  estático) o en la copia de `--export`, la vista va en 2D y dice por qué. La rueda sólo acerca con la escena
  enfocada, para no secuestrar el scroll de la página.
- **Presupuesto de rendimiento.** Densidad de píxeles como mucho 2 y 60 cuadros por segundo con bajada a 30, bajando
  antes la densidad que los cuadros; las units van en una malla instanciada por forma, comprobado con 500 units.
- **Three.js 0.187.0 dentro del paquete.** Esa versión no publica ficheros minificados, así que `three.core.js` y
  `three.module.js` viajan tal cual en `assets/view/vendor/` con su licencia MIT en `LICENSES.md`. El manifiesto
  gana `license_header`, el texto que cada cabecera de licencia conserva y que `verify:package` comprueba. Three pesa
  2 133 699 bytes sin comprimir y unos 420 KB en el tarball, que pasa de 922 278 bytes (22.1.0) a 1 645 754 bytes con
  todo lo de 22.2.0 a 22.4.0.
- La guía `view`, el README (con una captura de la constelación) y la arquitectura lo cuentan.

## 22.3.0

La vista se mueve: `nilo view` anima sólo lo que cambió, respeta «reducir movimiento», gana una paleta de comandos
y una máquina del tiempo, y las librerías de navegador de terceros viajan verificadas dentro del paquete.

- **Librerías de terceros verificadas.** GSAP 3.15.1 con Flip y ScrollTrigger viaja en `assets/view/vendor/` con un
  manifiesto de versión, licencia y sha256 y su aviso de licencias (`LICENSES.md`: la licencia estándar sin cargo de
  GSAP, https://gsap.com/standard-license). `nilo view` las sirve desde su propio origen con el CSP intacto,
  `--export` las incrusta, y `verify:package` falla si un fichero no casa con su sha256, pierde su cabecera de
  licencia, no está declarado o no va en el tarball. Pesan 143 636 bytes sin comprimir.
- **Repintado por sección.** La página ya no reemplaza la vista entera en cada cambio: compara cada sección por su
  clave y su huella y sólo reemplaza la que cambió, así que la búsqueda, el foco y el scroll se conservan solos.
- **Una capa de movimiento.** Todas las animaciones pasan por una sola capa con duraciones y curvas en los tokens.
  Con «reducir movimiento» no se anima nada y con la pestaña oculta se pausa.
- **Transiciones y destello.** El indicador de la pestaña viaja al cambiar de sección y el contenido entra
  escalonado; en vivo destella sólo lo que llegó a una sección que cambió.
- **Microanimaciones.** Los contadores suben desde su valor anterior, las barras llegan con inercia, un chip rebota
  al cambiar de estado y las barras de las delegaciones abiertas crecen en tiempo real.
- **Actividad y Human-Gate.** La actividad entra escalonada y aparece al hacer scroll; una pregunta pendiente late
  hasta que se responde y para con el siguiente aviso en vivo.
- **Profundidad.** Las tarjetas se inclinan con el cursor (sólo con ratón o lápiz) y sus capas se mueven con
  paralaje; el vidrio, el grano y el brillo son tokens, comprobados con contraste AA en claro y oscuro. Para
  cumplirlo, la cabecera es algo más opaca y el texto secundario del tema claro algo más oscuro.
- **Paleta de comandos.** Ctrl+K (⌘K) salta a una sección, unit, delegación, run o fichero; se usa entera con
  teclado y lector de pantalla.
- **Efectos en la actividad.** Cada evento lleva `effect` (`{ref, field, from, to}`): lo que cambió, puesto por el
  registro dueño (code-run, delegación, registro de bloque, Human-Gate, diario del almacén, exploración) y no
  deducido de su frase. El modelo de la vista lleva también las preguntas ya respondidas (`gate.answered`).
- **Máquina del tiempo.** Un deslizador sobre la actividad pinta las units, las delegaciones y las preguntas como
  estaban en cualquier instante, y la vista dice que muestra el pasado.
- La guía `view`, el README y la arquitectura lo cuentan.

## 22.2.0

El Observatorio: `nilo view` muestra cuánto consume cada agente y cada modelo de todos los proveedores, por rol y
en el tiempo, cómo terminó cada ejecución, y lleva de cada cifra a su fuente. Además, la vista se lanza con un
comando que devuelve la terminal, y cada aviso en vivo dice exactamente qué cambió.

- **`nilo view` lanza y `--stop` cierra.** `nilo view` deja la vista sirviendo en su propio proceso, abre el
  navegador y termina con la URL; si ya hay una abierta, la reutiliza. `nilo view --stop` la cierra y quita su
  registro. `--foreground` la sirve en la terminal hasta Ctrl+C, como antes.
- **Avisos en vivo precisos.** Cada aviso trae su número de orden, el contenido de lo que cambió tal como lo calculó
  el servidor y la lista de cambios de estado: qué unit, bloque, fase, run de código (y su ronda), delegación, run
  externo, pregunta del Human-Gate, subagente o despliegue pasó de qué estado a cuál. La página los aplica en orden
  sin volver a pedir el modelo, así que una respuesta lenta ya no deja en pantalla un estado viejo, y una banda
  muestra los últimos cambios con enlace a su sitio.
- **El Observatorio.** Una vista nueva con tokens medidos y sin medir (aparte, nunca como cero), caché aprovechada,
  coste sólo si el proveedor lo informa, tokens por proveedor en el tiempo (por hora o por día), por modelo, duración
  y turnos, cómo terminaron las ejecuciones y las pausas activas de cada cuenta. Cada gráfica lleva leyenda y su
  tabla equivalente, en claro y en oscuro.
- **Rol × modelo.** Un mapa de calor con rondas por run, auditorías pasadas a la primera y tokens por unit terminada,
  cruzando el registro de consumo con los code-runs y los registros de bloque. Cada celda dice cuántas ejecuciones la
  sostienen, y una sin datos se ve vacía, no en cero.
- **Filtros y detalle.** Rango, proveedor, modelo, rol e initiative van en el enlace. Una barra o una celda filtra
  sus ejecuciones, y cada una lleva a su delegación, su run y la línea del registro que guarda su medición.
  `/api/usage` (sólo GET) da ese detalle con el mismo lector que la sección `usage` del modelo.
- **Una sola cifra.** «Consumo por rol» de la vista Agentes lee la misma sección que el Observatorio, con todos los
  proveedores; `agents.metrics` sale del modelo de la vista.
- La guía `view`, el README, la ayuda de la CLI y la arquitectura lo cuentan.

## 22.1.0

Un solo registro de consumo para todos los proveedores. Hasta ahora sólo se medían los subagentes de Claude: la
sesión principal sólo la veía la statusline, y el uso que traía la salida de un run externo se descartaba. Desde
esta versión cada ejecución deja su uso en `.Nilo/runtime/metrics/usage.jsonl`, medido y nunca estimado.

- **Un dueño.** `#runtime/usage-ledger` es el único módulo que abre el registro. Cada línea lleva fuente
  (`subagent`, `session`, `external-run`), proveedor, modelo, cuenta, rol, delegación, initiative, unit, run, sesión,
  tokens, coste, duración, turnos y final. De cada ejecución gana su última medición, así que un subagente reanudado,
  un run cerrado dos veces o una sesión medida tras cada turno cuentan una vez.
- **Tokens neutrales.** `input` (sin caché), `output`, `cache_read`, `cache_write` y `reasoning` (un desglose de
  `output`, no suma aparte), con un adaptador por formato. La entrada en caché de Codex ya no se cuenta dos veces.
- **Subagentes de Claude.** El hook SubagentStop escribe en el registro; `metrics:subagents`, `nilo metrics` y la
  statusline leen de él, y `subagents.jsonl` deja de escribirse.
- **Sesión principal.** Un handler nuevo en el hook `Stop` (`metrics:session:hook`) la mide al terminar cada turno:
  en Claude, con el mismo sumador del transcript que la statusline; en Codex, con el último `token_count` del
  transcript que su hook nombra (contrastado en Codex 0.159.0). No mide en el proceso de un agente externo.
- **Runs externos y sesiones desatendidas.** Al cerrarse dejan su uso, sacado de su salida estructurada: el JSON de
  `claude -p` (por modelo, con el coste que informa) y los eventos de `codex exec --json`. Gemini no tiene formato
  contrastado: sus runs quedan sin medir, con su motivo.
- **Sin estimar ni poner precios.** Lo que el proveedor no informa queda `unmeasured` con el motivo, y el coste sólo
  es el que da el proveedor.
- **Migración.** `upgrade --apply` instala los hooks nuevos y pasa al registro cada línea de `subagents.jsonl`, sin
  perder ni duplicar ninguna; un segundo `upgrade` no cambia nada.
- La arquitectura, la guía `view`, la ayuda de la CLI y la matriz de compatibilidad por host lo cuentan.

## 22.0.0

Un solo Nilo en muchas máquinas. Cada máquina (servidor o PC) tiene su Nilo, su cuenta de IA y sus proyectos, y
todas comparten un hub: un repo Git privado que hace de memoria común. Ningún Nilo trabaja sobre otra máquina por
ssh: lo que cruza máquinas es una initiative compartida que cada una hace con su propia cuenta. Es un major porque
retira `explore:probe --host`.

- **Identidad.** La máquina (`NILO_HOME/identity.json`) y cada proyecto (`.Nilo/identity.json`) reciben un id estable
  que no depende de la ruta.
- **El hub.** `nilo hub:init --remote URL` lo crea en un repo vacío y `nilo hub:join --remote URL` une cada máquina,
  con su propia clave de despliegue; `nilo hub:sync` baja y sube. Cada ruta tiene un solo escritor (`nodes/<máquina>`,
  `projects/<proyecto>` de su casa, el encargo del coordinador y cada parte), así el rebase es limpio, y lo que se
  escribe fuera de las rutas propias o con forma de secreto se rechaza antes de commitear (`HUB-PATH-FOREIGN`,
  `HUB-SENSITIVE`, `HUB-SYNC-REFUSED`). Un push que no avanza rápido se resuelve con el mismo fetch y rebase.
- **Fichas sin modelo.** Cada máquina publica la suya (qué es, sus proyectos, sus cuentas por nombre, su último
  despertar a la hora, su inventario local, sus preguntas del Human-Gate y su parte) y la de cada proyecto del que
  es casa (propósito, stack, contratos que expone, initiatives con prioridad, hallazgos abiertos graves), en cada
  `hub:sync` y en cada `wake` con la autonomía activa.
- **Contexto.** SessionStart inyecta un índice compacto del hub dentro de un presupuesto fijo y nombra lo que no cupo;
  `nilo hub:show` trae una ficha o un contrato enteros. `nilo hub:report` junta las preguntas y el parte de todas las
  máquinas desde cualquiera.
- **Contratos entre proyectos.** `nilo hub:contract:publish --id ID --from FILE` los publica quien expone, con la
  revisión de su código y su huella; `nilo hub:contract:read --project-id ID --id ID [--pin]` los lee y ancla quien
  consume. Uno alterado no valida; uno anclado que cambió no se pisa.
- **Initiatives compartidas.** `nilo initiative:share` deja en el hub el encargo de una parte (objetivo y contrato
  esperado). El `wake` de esa máquina lo toma del buzón, crea la initiative local ligada y la trabaja con su cuenta;
  `nilo hub:part:deliver` marca la entrega con la huella del contrato. En el coordinador, una unit con `depends_on`
  `part:<compartida>/<proyecto>` sólo queda lista con la parte entregada, y `next` dice en qué está la otra
  (`shared_parts`: trabajando, en pausa hasta X, esperando al propietario o sin despertar), según lo que publicó.
- **Una sola vía.** `nilo explore:probe --host` se retiró (`PROBE-HOST-RETIRED`, que nombra la vía nueva); las
  sesiones, atendidas y desatendidas, llevan reglas de denegación de `ssh`, `scp` y `rsync`.
- **Migración.** `upgrade --apply` da al proyecto su identidad, registra la máquina, lista las sondas tomadas por ssh y
  los hallazgos que las citan (se conservan; `explore:verify` ya no las repite) y propone `nilo hub:join`.
- Guía `hub`; UPGRADES explica cómo pasar de `--host` a un Nilo por máquina.

## 21.7.0

Sin initiatives que trabajar, Nilo inspecciona el proyecto una vez al día, si el propietario lo enciende para ese
proyecto. Primero con lo que el proyecto responde gratis, después con exploradores sólo sobre lo que cambió, y lo
encontrado pasa a trabajo o a pregunta.

- **Activable por proyecto.** `nilo autonomy:inspect:on|off [--project PATH]` guarda el interruptor en el registro de
  la máquina (`NILO_HOME`), que el agente no escribe. Apagado por defecto y al instalar; reinstalar lo conserva;
  activar la autonomía no lo enciende. Se niega en una sesión desatendida. `autonomy:status` y el parte dicen en qué
  proyectos está encendido, la última inspección y la próxima, o que espera a un periodo activo.
- **Capa sin modelo.** `nilo inspect` corre las validaciones que el proyecto declara y, de cada ecosistema detectado
  (npm, Go, Cargo, Python), la compilación, las pruebas y la auditoría de dependencias que no declare, cada una con
  su límite de tiempo; el detector de material sensible sobre lo versionado; y otra vez las sondas http de la
  exploración contra esta máquina. Cada fallo es un hallazgo con huella: repetido se actualiza, arreglado se
  resuelve, descartado por el propietario no vuelve si no cambia.
- **Capa con modelo.** `nilo inspect:explore --session-id ID` abre `inspeccion-proyecto` con los exploradores que pide
  el alcance, cuyo brief sólo lleva lo commiteado desde la línea base (el HEAD de la última pasada terminada) y lo que
  marcó `nilo inspect`. Sin cambios y con la primera capa limpia, no se lanza.
- **Del hallazgo al trabajo.** `nilo inspect:triage --session-id ID`: riesgo bajo es una unit de la initiative
  `mantenimiento`, trabajada en `nilo/auto/mantenimiento`; riesgo alto, una autorización del Human-Gate del proyecto
  que no retiene nada; lo crítico abre además un issue. Concedida, se vuelve trabajo; negada, el hallazgo se descarta.
- **`wake` la programa.** Sin trabajo de initiatives, con la inspección encendida, el periodo activo y vencida (24
  horas desde la última, mirado sólo dentro del periodo: tras un apagado o un periodo cerrado, una sola), abre la
  sesión de inspección; si no, el motivo es `inspect-off` o `inspect-not-due`. Su supervisor la termina si el
  propietario apaga la inspección.
- **Corrección.** El adaptador del orchestrator ya no repite lo que dicen la prompt de la sesión desatendida y `next`
  (21.6.0 lo había pasado de su techo de contexto).
- Guías `autonomy` (la inspección diaria) y `explore` (la línea base).

## 21.6.0

Nilo despierta solo, y sólo en el periodo que el propietario activa. Hasta ahora sólo trabajaba cuando alguien
abría una sesión; ahora un timer del sistema corre `nilo wake`, que decide sin gastar tokens si hay trabajo y abre
una sesión desatendida del orchestrator con la cuenta de esa máquina.

- **La máquina y su timer.** `nilo autonomy:install --type server|pc --account PROVEEDOR:CUENTA [--token-created
  FECHA]` registra el proyecto en `NILO_HOME/machine.json` con su cuenta, por nombre y sin tokens (el de cada cuenta
  va en `NILO_HOME/accounts/PROVEEDOR@CUENTA.env`), y escribe el timer: systemd con `Persistent=true` en Linux, el
  Programador de tareas en Windows, launchd en macOS. `autonomy:uninstall` y `autonomy:status`.
  `NILO_WAKE_DISABLED=1` es el apagado de administrador.
- **Un periodo con final.** Instalar no activa nada: `nilo autonomy:on AAAA-MM-DD HH:MM AAAA-MM-DD HH:MM` activa la
  autonomía por un único periodo, en hora local con su zona, y `nilo autonomy:off` la apaga en el acto y termina la
  sesión en curso.
- **`nilo wake`.** Sin modelo y con candado de máquina: apagado, periodo, en una PC inactividad y corriente, y por
  proyecto el lease de mando, la presencia del propietario, la pausa de la cuenta y `next`. Cada despertar queda
  registrado con su motivo (`nilo wake:runs`).
- **La sesión desatendida.** `claude -p` o `codex exec` con la cuenta del proyecto, supervisada como un run de
  21.5.0, con tope de tiempo que no pasa del final del periodo; termina cuando `next` no tiene nada ejecutable, al
  cerrarse el periodo o cuando el propietario escribe (él gana el lease).
- **Prioridad.** `nilo initiative:priority --initiative ID --priority N|none` la fija el propietario; `next` trabaja
  las initiatives en ese orden y `wake` elige entre proyectos con la misma regla, una sesión a la vez por cuenta.
- **Cupo.** La pausa de un proveedor pasa a ser de una cuenta (`upgrade` mueve el estado a la cuenta `default`); una
  sesión desatendida agotada o sin sesión pausa su cuenta y nadie la relanza. `doctor` y el parte avisan 30 días
  antes de que caduque el token de una cuenta. Claude Code no expone el uso del plan, así que no hay umbral de uso.
- **Límites.** Lo desatendido trabaja en `nilo/auto/<initiative>`; `nilo deploy` y el push se niegan mientras haya una
  sesión desatendida viva, y la sesión se lanza con reglas de denegación para push, servicios y migraciones.
- **Avisos.** `nilo report` incluye el periodo, los despertares y lo que hizo cada sesión; `next` lo nombra una vez al
  propietario. Lo urgente (build roto, cuenta sin sesión, todo esperando al Human-Gate) abre un issue en el repo, uno
  por incidente y como mucho uno al día.
- Guía nueva: `autonomy`.

## 21.5.0

Un run de otro proveedor ya no depende de quien lo lanzó (#99).

- **Desacoplado.** `external:run` valida en primer plano y deja un supervisor propio que late, corre la CLI y
  cierra el run; sigue aunque se cierre la herramienta que lo lanzó, y su final queda en su registro. Por omisión
  espera ese final leyendo el registro; con `--background` devuelve el `run_id` al instante.
- **Consulta por run.** `nilo external:status [--run ID | --id UNIT | --initiative ID] [--wait]` da estado, latido,
  tiempo corrido, límite, lo producido y el informe, sin mirar la tabla de procesos.
- **`next` lee los runs del registro.** `in_flight` los lista aunque la unit no declare `needs_external`; una unit
  con un run vivo espera, y un run terminado sin entregar propone leer su informe antes de delegar su rol.
- **El final llega a la sesión.** El contexto de SessionStart y UserPromptSubmit nombra una vez cada run terminado
  que aún no se entregó, y `nilo view` muestra los runs junto a los subagentes.
- Una escritura atómica ya no falla en Windows porque otro proceso esté leyendo el fichero.
- `upgrade --apply` instala el prompt del orchestrator y la guía `external-agents` nuevos.

## 21.4.0

Cuando el aislamiento de otro proveedor no arranca, Nilo dice por qué y propone primero el arreglo seguro de la
máquina, no trabajar sin él (#98).

**Por qué no arranca, con hechos de la máquina.** Hasta ahora Nilo veía que el sandbox de Codex no arrancaba, pero
no por qué: la única salida que llegaba al propietario era trabajar sin aislamiento, la menos segura. El catálogo
declara ahora qué usa el sandbox por debajo en cada plataforma (en Linux, bubblewrap). Nilo saca la causa de los
ajustes de la máquina, de la ruta real de bubblewrap y de una prueba directa de bubblewrap, nunca del texto del
error. Hay tres resultados posibles:

- `apparmor-userns-restricted`: Ubuntu 23.10 en adelante, sin perfil para bubblewrap.
- `userns-disabled`: los espacios de usuario están cerrados para todos los programas.
- `null`: Nilo no conoce la causa, y entonces no inventa ningún arreglo.

**El arreglo, preparado y sin ejecutar.** Con causa conocida, `external:list` trae el arreglo en
`confinement_check.remedy`. En Ubuntu es un perfil de AppArmor sólo para bubblewrap, el mismo patrón que Ubuntu usa
para VS Code o Chrome. Nilo lo deja escrito en `.Nilo/runtime/external/host/apparmor-bwrap` con los pasos para
validarlo, instalarlo y cargarlo, cómo deshacerlo y el riesgo de cada salida. Nilo no ejecuta `sudo` ni instala
nada. Si ya hay un `/etc/apparmor.d/bwrap`, propone revisarlo en vez de sobrescribirlo.

**La vía segura va primero.** El rechazo `EXTERNAL-CONFINEMENT-UNAVAILABLE` da la causa, los pasos y los riesgos.
Cuando hay arreglo, la pregunta del Human-Gate lo recomienda en palabras corrientes y dice que no autorizar es
esperar a ese arreglo. Denegar sólo vale mientras el aislamiento no arranca, y ahora `external:run` y `next` lo
dicen. Cuando quien administra la máquina aplica el arreglo, `nilo external:list` lo vuelve a observar y Codex corre
aislado sin preguntas nuevas.

Para actualizar: `nilo upgrade --project RUTA --apply` instala las guías `external-agents` y `human-gate` nuevas.
No cambia ningún schema.

## 21.3.0

Cuándo usar otro proveedor lo dice la unit, no la memoria del orchestrator. Y si ese proveedor se corta a medio
trabajo, Nilo lo sabe, lo registra y sigue por la vía que corresponde.

**La unit declara lo que necesita.** Hasta ahora usar la CLI de otro proveedor dependía sólo del criterio del
orchestrator: ningún dato decía qué necesitaba una tarea ni quién podía hacerlo. Cada proveedor declara ahora sus
capacidades (`image-generation`, `long-context`, `long-reasoning`, `code-review`), y una unit puede declarar
`needs_external { capability, required, purpose }` al planificarla. Si el proveedor de la sesión la tiene, la hacen
sus subagentes. Si no, `work:add` elige el primer proveedor instalado que la tiene y deja su permiso en el
Human-Gate, en el mismo lote que el resto y sin retener units.

**`next` propone el run.** Antes de delegar el rol de esa unit, el paso es `nilo external:run --id UNIT --provider
P`: el run queda ligado a la unit, su tarea por defecto es el `purpose` y el acceso, el de la capacidad. Mientras el
permiso espera, sólo esa unit espera. Con el run hecho, `next` delega el rol con lo producido y el brief lo trae.

**Un run dice por qué terminó.** Codex corre con `--json` y Claude con `--output-format json` y una sesión que fija
Nilo, contrastados en este host. El final sale de esa salida estructurada: `EXHAUSTED` (cupo agotado, con la hora a
la que vuelve si el proveedor la da), `AUTH` (la sesión en la máquina no está iniciada o caducó), `UNAVAILABLE`,
`TIMED_OUT`, `INTERRUPTED` o `FAILED`. Un mensaje que no se reconoce es `FAILED`, nunca un agotado inventado. Lo
que dejó un run que no terminó bien sale `partial`.

**El run sobrevive a quien lo lanzó.** Antes, si el proceso de Nilo moría a mitad (el límite de tiempo de la
herramienta, la sesión cerrada, un reinicio), el run quedaba `RUNNING` para siempre. Ahora late mientras corre. Si
quien lo lanzó recibe una señal, mata antes la CLI y registra `INTERRUPTED`; si muere sin poder hacerlo, el primer
lector (`next`, `external:list`, `external:run`) lo marca e informa la CLI huérfana sin matar ningún pid.

**Un proveedor agotado queda en pausa.** Tras un `EXHAUSTED`, nadie vuelve a lanzarlo hasta que vuelva su cupo (o
durante `external.pause_minutes`, 60 por defecto); tras un `AUTH`, hasta que el propietario inicie su sesión
(`codex login`, `claude auth login`), que Nilo comprueba solo. `external:run` lo rechaza con
`EXTERNAL-PROVIDER-PAUSED` y `next` lo dice en palabras corrientes.

**`next` sabe qué hacer con un corte.** Con la sesión del proveedor guardada, `external:run --resume RUN` la
continúa en el mismo `out/`. Si ese proveedor no puede, se propone otro con la misma capacidad. Si nadie puede y la
unit lo necesita, sólo ella espera, con la hora de vuelta; si no lo necesita, sigue sin el insumo y Nilo deja la
decisión en la unit para la auditoría. `external.max_attempts` (3) limita los intentos por unit: nunca un bucle.

**Correr sin aislamiento, sólo si el propietario lo autoriza (#97).** En un servidor donde el sandbox de Codex no
arranca, `external:run` no lo lanzaba y no había otra vía. Ahora Nilo pregunta al propietario, junto con el permiso
de usar Codex, si autoriza en esa initiative que trabaje sin aislamiento, diciendo el riesgo y que la otra salida es
arreglar la máquina. Concedido, el run lo declara (`confinement: "none"`); denegado, Codex no se usa en esa
initiative. Nunca se deduce de la configuración del usuario.

**Al actualizar.** Ejecuta `nilo upgrade --apply`: lleva cada unit al schema 1.6.0 (sólo cambia la versión) e
instala el prompt del orchestrator y las guías `external-agents`, `planning` y `human-gate`. Hasta entonces, leer
una unit falla con `WORK-ITEM-SCHEMA-OUTDATED`. La sección `external` de `.Nilo/config.json` es opcional: sin
ella valen 60 minutos de pausa y 3 intentos.

## 21.2.1

Lo que reportó un proyecto real (#96, #97 y una initiative parada en Codex), arreglado en el módulo dueño de cada
decisión.

**Un repo sin commits no tiene nada que montar (#96).** Si un repo git anidado está iniciado y no tiene ningún
commit (por ejemplo, una carpeta de datos), aceptar o auditar un bloque fallaba con `BLOCK-TREE-UNAVAILABLE … fatal:
invalid reference: HEAD`, aunque el bloque no tocara ese repo. La regla «un repo sin historia no tiene revisión» ya
la usaba el candidato. Ahora la comparte el montaje del árbol, que deja la carpeta de ese repo vacía y monta el
resto. Un proyecto git sin repositorio sigue fallando con `SCM-REPOSITORY-MISSING`.

**El aislamiento de Codex se comprueba (#97).** `external:list` decía `confinement: enforced` sin comprobarlo. En un
servidor donde el sandbox de Codex (bubblewrap) no arranca, el run salía `COMPLETED` sin haber podido leer ni
escribir nada. Ahora Nilo ejecuta `codex sandbox -- node --version` al detectar la CLI. Si sale con error,
`confinement` es `unavailable`, con la salida, y `external:run` no lanza el run
(`EXTERNAL-CONFINEMENT-UNAVAILABLE`) ni pide permiso al propietario. Arreglar el sandbox es de quien administra la
máquina.

**El estado dice lo que Nilo comprobó (#97).** Un run `--write` que termina sin dejar nada en `out/` sale `EMPTY`,
no `COMPLETED`, con `why` y el final de stderr, y el comando sale con 1. Todo resultado lleva `review`: `COMPLETED`
dice que la CLI terminó, no que la tarea saliera, y `last_message` es su informe, que hay que leer siempre.

**Interfaz asignable al agente UI/UX.** `work:update` rechazaba cambiar `assigned_role` en una unit de código con
una regla anterior a que `ui-ux` fuera un rol de código. Así, una unit de developer que escribía `.jsx` y `.css`
quedaba parada: el developer no la implementaba porque su prompt decía que la interfaz es del UI/UX, y el UI/UX no
podía reclamarla. Ahora `work:update` admite los mismos roles que `work:add`. El developer implementa la unit que
se le asigna, y si es interfaz que nadie asignó al UI/UX, la escala para que la reasignen. La guía de planificación
dice que esas units van a `ui-ux` al crearlas y que hay que declarar `ui.paths`.

**Al actualizar.** `upgrade --apply` reescribe el prompt del developer y las guías `planning` y `external-agents`.
Una unit parada como la del reporte se desbloquea desde la sesión del orchestrator con `nilo work:update --id UNIT
--from FICHERO --reason TEXTO`, con `{"assigned_role": "ui-ux"}` en el fichero. Si el developer tiene el claim, que
lo suelte antes.

## 21.2.0

Agentes de otro proveedor: el orchestrator encarga una tarea concreta a la CLI de Claude, Codex o Gemini instalada en
la máquina, con el permiso del propietario pedido una vez por initiative.

**Encargar a otro proveedor.** Un subagente es siempre del proveedor de la sesión. Ahora, si en la máquina está la
CLI de otro, el orchestrator puede encargarle una tarea en la que es mejor, como imágenes y trabajo visual a Codex.
`nilo external:list` observa cuáles hay instaladas y su versión, en qué es buena cada una y si ya hay permiso en la
initiative. `nilo external:run --session-id ID --initiative ID --provider P --task-file FICHERO [--write]` la lanza
sin interacción: sólo desde la sesión del orchestrator, sólo otro proveedor (el suyo se delega con `delegation:add`)
y sólo en la initiative de la sesión. La tarea va por stdin y en la línea de comandos sólo van argumentos fijos.
Sin `--write` sólo lee; con `--write` trabaja en el `out/` de su run. Codex lo confina con su sandbox; en Claude y
Gemini va instruido y el run lo dice. Devuelve su último mensaje y lo que produjo, y `.Nilo/runtime/external/<run>/`
guarda el registro, la salida y el estado (`COMPLETED`, `FAILED`, `TIMED_OUT`). Llevar lo producido al proyecto es
trabajo de una unit.

**El permiso es de la initiative.** Usar otro proveedor gasta la cuenta del propietario en él. La primera vez en una
initiative, Nilo añade la pregunta a su Human-Gate y el run falla con `EXTERNAL-CONSENT-PENDING` hasta que se
responda. La pregunta no retiene ninguna unit: una pregunta del Human-Gate puede ahora no retener units (`retains:
false`). «No autorizar» vale para toda la initiative; otra initiative lo vuelve a pedir, y el gate del proyecto no
vale. Una CLI que no está instalada no se pregunta.

**El proceso externo no orquesta.** Arranca en el proyecto y cargaría el adaptador y los hooks del orchestrator.
Lleva `NILO_EXTERNAL_RUN` en su entorno: los hooks de sesión, contexto, autonomía y métricas de subagentes no actúan
en él, y los de protección (write gate, git guard, claim, credenciales) sí. El adaptador le dice que siga sólo su
instrucción.

**Evidencia.** En Windows, un run real de Codex CLI 0.159.0 desde una sesión Claude y otro de Claude Code 2.1.319
desde una sesión Codex pidieron el permiso, leyeron el proyecto y no abrieron ninguna sesión de orchestrator. Gemini
no estaba instalado: su invocación sigue sin contrastar.

**Al actualizar.** `upgrade --apply` instala la guía `external-agents` y reescribe el adaptador y los hooks
generados. Hasta entonces `doctor` y `next` señalan la deriva de los hooks; en Codex hay que volver a aprobarlos en
`/hooks`.

## 21.1.0

Los issues abiertos (#90, #93, #95), arreglados en el módulo dueño de cada decisión y no en el caso reportado.

**Reservas dentro del bloque (#90).** Una unit de código construye sobre la entrega de su hermana también en su
reserva. La regla «dos units de código del mismo bloque» vive en un solo predicado (`blockSiblings`) que leen la
dependencia y la reserva. La reserva sin titular de una unit entregada ya no retiene a otra unit de código de su
bloque, y `claim`, el lote de lanzamiento y `next` dicen lo mismo. Hasta ahora, una hermana que dependía de la otra y
escribía el mismo fichero quedaba en bloqueo mutuo: la reserva esperaba el cierre, y el cierre esperaba la entrega.
Lo mismo pasaba con la culpable que vuelve tras un FAIL. Con titular, o desde otro bloque, la reserva sigue
reteniendo.

**Instantáneas sin git (#93).** Lo que una instantánea guarda se lee con el límite de repos de ahora. Una carpeta
que pasó a ser repo después de la base ya no es de la raíz al montar, comparar ni heredar al congelar, y el bloque
que sólo toca otro repo se audita. Antes fallaba siempre con `SCM-REVISION-CONTENT-MISSING`. Los ficheros de
credenciales (`.env*` y claves privadas) son entorno, como lo que git ignora: no se miden, congelarlos se rechaza con
`SCM-PATH-EXCLUDED`, el árbol del bloque los copia y `upgrade` borra de `.Nilo/scm/objects` las copias que sólo
guardaban credenciales, sin pasarlas por el backup. `scm:commit` dice qué commit hizo cada repo y `scm:status`
agrupa lo sin congelar por repo.

**Lo que la CLI escribe en `.Nilo` (#95).** Una sola tabla de propiedad (`HARNESS_AREAS`) dice quién escribe cada
área. Un agente redacta los borradores de los comandos (`.Nilo/runtime/planning/`), la evidencia, los hallazgos de
la exploración, la memoria y `docs`. Lo demás lo deniega el gate de escritura con el comando que lo cambia, y lo no
declarado también. El almacén de instantáneas lleva su diario y se verifica antes de congelar, montar o medir un
candidato. Una instantánea se comprueba contra su id y un objeto contra su nombre: lo cambiado por fuera, también
por Bash, es `SCM-STORE-OUT-OF-BAND`. `doctor` y `next` comparan los hooks instalados con los que genera Nilo
(`AGENT-HOOKS-DRIFT`) y `agents:hooks:sync --apply` los repone. Eso detecta el atajo. No resiste a quien falsifica
a propósito con el mismo usuario del sistema: la barrera dura es del host.

**Al actualizar.** `upgrade --apply` siembra el diario de `.Nilo/scm` en un proyecto sin git. Hasta entonces,
congelar, montar y medir responden `SCM-STORE-OUT-OF-BAND` con ese remedio. Un agente que escribía con Edit en
`.Nilo/runtime`, `.Nilo/config.json` o `.Nilo/hooks` recibe ahora el comando que lo cambia. El alcance de cada rol
en su prompt sólo nombra áreas que redacta un agente.

## 21.0.0

Integración verificable de Nilo con Codex. Nilo deja de suponer que basta nombrar el proveedor para saber qué
puede hacer el host. Con Codex distingue lo verificado en un host real de lo simulado y lo pendiente. Es una
versión major: cambian el contrato de sesión y el de delegación.

**Descubrimiento y sesión.** `AGENTS.md` lleva un bloque gestionado con el hash registrado en el manifiesto. `init`
y `upgrade` conservan las instrucciones ajenas fuera del bloque y rechazan un bloque alterado o sin procedencia en
vez de sobrescribirlo. `doctor` distingue un adaptador ausente, desviado o instalado, sin afirmar que el host lo
cargó, y avisa de un `AGENTS.override.md` que puede desplazarlo. Los hooks de Codex usan en Windows
`commandWindows` con el operador `&` de PowerShell, y en POSIX literales seguros. En Windows el comando genérico
fallaba y no abría la sesión. Codex pide aprobar otra vez los hooks cambiados en `/hooks`. `next` ya no toma la
sesión más reciente como si fuera la actual.

**Delegación.** Toda sesión empieza con la capacidad de delegar desconocida. El orchestrator la declara con su
evidencia (`nilo session:capability`): es un reporte suyo, no una detección del host. Sin esa declaración,
`delegation:add` responde `DELEGATION-BLOCKED`. Cuando delega, devuelve una delegación `PREPARED` con la llamada
completa de su superficie: `Agent` con el tipo nativo en Claude Code, o `collaboration.spawn_agent` con `task_name`
y `message` en Codex, que hereda el modelo. La delegación pasa a `DISPATCHED` cuando `delegation:started` registra
el id que devolvió el host. Antes, Codex recibía `spawn_agent` sólo con modelo y esfuerzo.

**Identidad y ciclo de vida.** Cada sesión se identifica con un hash de su `session_id`, la misma clave para
registro de subagentes, contexto, consumo, autonomía y caché del hook. Dos ids distintos ya no comparten
agentes. Reanudar, limpiar o compactar conserva el registro de subagentes vivos. Un registro ilegible falla sin
sobrescribirse. `upgrade` migra los registros que prueban su sesión y deja intactos, y señalados, los que no.

**Permisos del host.** Ningún hook de Nilo concede permisos. El write gate sólo deniega: lo que no deniega lo
decide el host, incluidas las negativas de auto mode, y la extensión de una reserva llega al agente como contexto.
El hook de credenciales devuelve el comando completado sin autorizarlo y no inserta valores que no sean palabras
seguras de shell.

**Garantías por proveedor.** `agents:doctor` declara por proveedor qué garantías tienen hook, cuáles no existen y
qué eventos del host Nilo no usa, contrastados con Codex CLI 0.159.0. En Codex hay apertura de sesión y
autonomía; no hay reanclaje por turno o compactación, registro de subagentes, claim ligado, credenciales, write
gate ni identidad Git. Una prueba ejecuta cada hook de Codex por el shell real de la plataforma y valida su salida
contra lo que Codex acepta. Si el ejecutor falla antes del comando, el adaptador lo trata como incidente del
entorno: diagnóstico de sólo lectura y, sin lectura, el límite y la evidencia mínima.

**Documentación.** La guía de delegación explica la capacidad, el protocolo, Codex y la migración. Su matriz de
compatibilidad por host sale del mismo modelo que `agents:doctor`, y una prueba impide que se desvíe. La carga real
de `UserPromptSubmit` y `Stop`, los subagentes de Codex, la app de escritorio, macOS y Linux siguen pendientes de
verificación en un host real.

## 20.2.0

El perfil privado `.Nilo/OWNER.md` guarda la identidad del propietario del proyecto: nombre, correo, teléfono,
organización, rol, ubicación, zona horaria y redes. Sus datos prevalecen sobre los del perfil de usuario. Antes
de escribir datos personales, Nilo comprueba que Git ignore el archivo y no lo rastree, también cuando el proyecto
usa instantáneas; los perfiles confirmados de la versión anterior siguen válidos.

`owner:set --scope project --from FILE --apply` valida y aplica un objeto JSON completo, sin escribir nada ante
errores o deriva. Sin `--apply` muestra una vista previa. `owner:show` agrupa identidad, contacto y redes; `init`
crea los campos vacíos y `upgrade` conserva el perfil confirmado.

El contexto de agentes recibe sólo nombre y alias válidos, y `nilo view` muestra el perfil localmente. El
orchestrator pregunta una sola vez si el perfil está vacío y registra la decisión de omitirlo. `harness:feedback`
rechaza adjuntar el perfil y oculta sus valores conocidos en informes, capturas y comentarios; si no puede leer el
perfil, no publica el informe.

## 20.1.0

Lo que una sesión real pagó de más (#92). Un informe de costo de 9 units, 16
subagentes y $54,95 encontró entre un 15 y un 18 % de gasto evitable y una
métrica que inflaba los totales. Cada punto se arregla donde vive su causa.

**Un subagente cuenta una vez.** `subagents.jsonl` guarda una línea por
parada y cada parada trae el transcript acumulado: un debugger con 22 paradas se
sumaba 22 veces. `metrics:subagents` y la statusline lo leen por `agent_id`,
con su última parada y `stops`, y la línea de un subagente de bloque lleva su
bloque y sus units.

**Las rutas con la semántica del glob.** Contención, cruce y anulación entre
patrones salen de un solo módulo, segmento a segmento: un patrón cabe en sí
mismo y `src/x/*/y.css` sólo reserva lo que nombra, no `src/x` entero.
`work:add` y `work:update` devuelven `scope_notes` con lo que cada `forbidden`
recorta de un `write`, y rechazan el que lo anula entero.

**La entrega contra su línea base.** `code:run:start` guarda el hash de lo que la
reserva tiene sin trackear (`untracked_base`): lo que sigue igual no cuenta en la
entrega, lo editado o borrado sí. Lo heredan el run siguiente y la medida del
auditor.

**Ampliar el alcance no cierra el run.** Un `work:update` que sólo amplía el
alcance del `code_unit` (más `write_paths` o `read_paths`, menos
`forbidden_paths`, `max_files_changed` mayor) enmienda el run en su sitio con
su ronda y su presupuesto; si la última entrega se reprobó por el alcance y con
el nuevo cabe, vuelve a `AUDITING` (`contract-widen`) y el bloque la juzga otra
vez. Cualquier otro cambio de contrato sigue cerrando el run.

**Entrada.** Los ficheros de entrada de la CLI son absolutos o relativos al
directorio actual, confinados a la instalación. Una unit sin `risk` toma el
mínimo que exige su alcance; uno declarado por debajo se rechaza con ese mínimo
y su motivo, y el de `test_command` con shell dice la forma válida. El hook de
SessionStart deja `NILO_SESSION_ID` en el entorno y un comando de planificación
sin `--session-id` la nombra; la autoridad sigue en el flag, porque ese entorno
llega también a los subagentes.

**El bloque, en su propio árbol.** La aceptación de cada unit y la suite del
proyecto corren en un árbol aparte: HEAD, lo que la reserva de cada unit del
bloque tiene distinto y el entorno instalado enlazado. Lo que otras units vivas
llevan a medias ya no reprueba el bloque. Si no se puede montar, para con
`BLOCK-TREE-UNAVAILABLE`.

**Una falla previa se cita.** Un diagnóstico `preexisting` vale para el proyecto
mientras su seguimiento siga abierto: otro bloque que falla en las mismas
validaciones lo cita (`code:block:diagnose --cite BLOQUE --session-id ID`) con
las dos salidas delante, sin lanzar otro debugger ni abrir otro seguimiento.

**Agentes.** UI/UX con riesgo `low` se lanza en Sonnet 5.5 medium (decisión del
propietario); con riesgo `medium` o más sigue en Opus high. Como mucho
`agent_runtime.max_parallel_opus` (4) subagentes Opus viven a la vez:
`delegation:add` rechaza otro (`DELEGATION-OPUS-CAP`) y `next` no lo propone.
Cada brief y el lanzamiento de un rol sin brief llevan las reglas de ejecución:
comandos largos en primer plano con su timeout y sólo se detienen los procesos
propios.

## 20.0.0

Menos agentes y el modelo justo. Medido en un proyecto real, el planner era el
35 % de todo el consumo y el auditor el 23 %: cada subagente arranca sin la
conversación y vuelve a leer el código, así que el coste crece con cada
lanzamiento, y la matriz de 14.0.0 pagaba todos en Opus alto o máximo. Es una
major: se retira un rol, cambian el autor de varios comandos y quién cierra un
bloque.

**Planifica la sesión principal.** El planner se retira. La sesión del
orchestrator, la que abre el hook de SessionStart, es la única autoridad de
planificación: escribe cualquier unit y cualquier árbol (`work:add`,
`work:update`, `work:remove`, `work:plan:write`), las preguntas del Human-Gate
(`human-gate:add`) y las decisiones (`decision:record --id UNIT --session-id ID
--decision TEXT`) de una escalación, un run sin arreglo, una unit bloqueada, un
seguimiento de auditoría, un árbol por reestructurar o una unit que escribe fuera.
`next` le da esos pasos a ella y, al planificar, trae la guía nueva
`nilo guide planning` con lo que sabía el prompt del planner. Desaparece el límite
de 15.0.0 de una unit suelta en su bloque. Las credenciales del planner en un
comando de planificación se rechazan (`PLANNING-AUTHORITY-PLANNER-RETIRED`), y
`claim:planning` y `--planning-context` responden con su sustituto. El
orchestrator pasa a ser asignable: trabaja en su sesión las units de
planificación, exploración y entrega, sin delegarlas.

**El auditor, sólo con riesgo alto.** Un bloque sin units de riesgo `high`,
`critical` o `l5` lo cierra su aceptación: `nilo code:block:accept --block REF`
con la sesión corre la aceptación de cada unit y las validaciones del proyecto
por el mismo camino que `code:block:audit`, juzga cada check con la salida real
del comando y, con todas en PASS, commitea, cierra y despliega igual; un FAIL
devuelve sólo la culpable a su developer. Con una unit de riesgo alto el bloque
lo sigue juzgando un auditor, y `code:block:accept` responde
`BLOCK-NEEDS-AUDITOR`. La regla es una sola y la leen `next`, el claim del
bloque, el historial y los roles requeridos: una unit de código ya no exige
auditor por ser de código.

**Exploración en tres.** El rol nuevo `explorer`, de sólo lectura y en Sonnet,
explora un grupo de dimensiones: infraestructura (topología, despliegue y
operación), datos y seguridad, y código (arquitectura, pruebas, metodología,
prácticas e interfaz). `nilo explore` abre tres units en vez de diez, y cada
dimensión la cubre un solo explorador. Clasificar y aplicar la limpieza
(`explore:classify`, `explore:apply`) son de la sesión, con `--session-id`.

**Un modelo por rol.** El modelo es del rol y la unit no lo cambia: developer y
explorer en Sonnet 5.5 medium; orchestrator, auditor, debugger y UI/UX en
Opus 5.5 high; hack en Opus 5.5 max. Se retiran la bajada por tarea básica y el
piso del auditor: el perfil nativo fija modelo y esfuerzo, y `delegation:add` ya
no los pasa al lanzar en Claude Code. La ruta `execution`/`control` sigue
diciendo cuánto control pide la unit.

**Migración.** `upgrade` lleva al orchestrator las units del planner y al explorer
las de una fase de exploración, quita el prompt y el perfil nativo del planner,
archiva en `.Nilo/runtime/legacy-20/` sus claims y sus delegaciones vivas, que ya
nadie puede cerrar, y reescribe los perfiles nativos con la matriz nueva. Lo que
el planner tenía a medias lo retoma la sesión con `next`. El rollback del
`upgrade` lo devuelve como estaba.

## 19.0.0

Una initiative, un propósito que se publica solo (#91). La initiative es lo que el
propietario ve llegar a producción, y era el único nivel del árbol que no
declaraba nada: una sola podía mezclar una columna de datos, un cálculo, una
pantalla y un correo, y nada se publicaba hasta que todo estaba listo. Es una
major: una initiative nueva exige dos declaraciones más, y `depends_on` rechaza
lo que hasta ahora aceptaba.

**La initiative declara qué resuelve y qué publica.** Una nueva declara `purpose`,
el único problema o mejora que resuelve, y `release`, qué ve el propietario en
producción cuando termina, sin las demás: `--initiative-purpose` y
`--initiative-release` en `work:add`, o `initiative_purpose` e
`initiative_release` en `--from`. El árbol las exige como las declaraciones de
fase y bloque, así que `work:add` y `work:plan:write` rechazan una initiative sin
ellas. Una que ya existe no se redeclara al colgarle una unit. La initiative de
exploración declara las suyas.

**Una initiative no espera a otra.** Una unit ya no depende de una unit sin
terminar de otra initiative: `work:add` y `work:update` (`depends_on` y
`placement`, en las dos direcciones) lo rechazan con
`WORK-DEPENDENCY-CROSS-INITIATIVE` y su remedio: van en la misma initiative, o la
que aprovecha a la otra funciona sin ella (degradación elegante). Depender de una
unit ya `DONE` se admite: esa parte ya está publicada.

**A la vista.** `work:review` y `work:definition-report` traen qué resuelve y qué
publica cada initiative, cuáles no lo declaran y las dependencias que hacen
esperar a una por otra. En `nilo view`, cada initiative lleva su propósito y su
publicación en la cabecera, y esas dependencias salen discontinuas en el grafo.

**Instrucciones.** El planner y el orchestrator abren initiatives con las dos
declaraciones, y la guía nueva `nilo guide initiatives` dice cómo partir una
investigación en initiatives. Cada mejora aprobada por una exploración abre la
suya.

**Migración.** `upgrade` marca `restructure_required` las initiatives vivas sin
`purpose` o `release`, con la marca que ya existía: sus units se siguen
trabajando, y planificar más en ellas pide reescribir el árbol con
`work:plan:write`. Las dependencias entre initiatives que ya había no se rompen:
`validate` las avisa. El rollback del `upgrade` devuelve los árboles como
estaban.

## 18.1.0

Nilo a la vista: `nilo view` abre en el navegador una página local y en vivo con
qué hace Nilo, en qué punto del flujo está, qué pasó y qué espera del propietario,
sin leer ficheros. Es una minor: no cambia ningún comando ni ningún formato que ya
existiera; `next` gana un campo opcional, `view`.

**Seis secciones.** «Ahora» dice en una tarjeta quién trabaja en qué, el siguiente
paso en palabras llanas con su comando, el avance, las señales de bloqueos,
preguntas y despliegue, y el flujo de seis fases con la actual marcada. «Trabajo»
es el árbol initiative → fase → bloque → unit con barras de avance, el grafo de
dependencias y el detalle de cada unit con su ciclo de código dibujado. «Agentes»
pone cada delegación como una barra en el carril de su rol, con los subagentes
vivos y el consumo por rol. «Actividad» es la línea de tiempo agrupada por
momento, con filtros y lo nuevo desde la última visita resaltado. «Decisiones»
trae las preguntas del Human-Gate con el comando que responde cada opción, los
hallazgos de la exploración en una matriz de categoría por gravedad y la memoria
en tarjetas. «Ficheros» muestra lo que Nilo escribe: el Markdown renderizado y el
JSON como árbol plegable, y es adonde lleva cada «ver la fuente».

**En vivo, sin perder el sitio.** La página se actualiza sola con cada cambio de
`.Nilo/` y sólo avisa de las secciones que cambiaron. Lo que llega no mueve lo que
estabas leyendo: la búsqueda, el foco y la fila a la vista se conservan.

**Un modelo, de los mismos lectores.** El `dashboard` que se retiró en 13.0.0
releía el estado por su cuenta y divergía de los comandos. La vista no abre un
fichero de estado: cada dato sale del lector que usa el comando que lo muestra, y
`nilo view --json` imprime ese modelo, con las mismas cifras que `next`,
`work:list`, `delegation:list` y `human-gate:list`. No escribe nada.

**Sólo lectura y sólo local.** Escucha en loopback, sólo sirve lecturas y no lista
ficheros sensibles; lo que lee pasa por la redacción de secretos. Cada acción se
muestra como su comando, con botón de copiar. Sin dependencias: el frontend es CSS
y JS sin compilación, y el Markdown se renderiza con un subconjunto propio.

**Para compartir.** `nilo view --export FILE` deja un solo HTML con el estado de
ese momento que se abre sin servidor.

**El flujo la ofrece.** `next` trae `view.url` si hay una vista abierta de ese
proyecto, el adaptador pide ofrecerla una vez por sesión y la guía es
`nilo guide view`. Un segundo `nilo view` reutiliza la que hay. El registro de la
vista guarda la raíz que sirve: uno que viajó con una copia del proyecto ya no
cuenta como abierto en la copia.

**Arreglos de paso.** Archivar una unit o un árbol es un solo momento en la
actividad, y los eventos del mismo instante salen en el orden en que pasaron.
Responder al Human-Gate desde la línea de comandos tiene una sola forma escrita,
la que dan `work:remove` y la vista, con la etiqueta entre comillas cuando hace
falta.

## 18.0.1

La auditoría de bloque ya no aborta ante un directorio que Nilo no puede leer
(#89). Es un patch: no cambia ningún comando ni ningún formato.

**Lo que no se puede leer no se mide.** En una instalación real hay datos de
otros servicios que no son del usuario que corre Nilo: el volumen de un Postgres
en Docker, los adjuntos que sube una aplicación. `code:block:audit` recorría el
proyecto buscando sus `package.json` y, en el primero de esos directorios,
devolvía `INFRASTRUCTURE` con `EACCES: permission denied, scandir …`. El
veredicto no se registraba. Un proyecto sin git (`scm.provider: none`) caía igual
al medir su árbol.

La causa era que tres módulos recorrían el contenido del proyecto, cada uno con
su propia lista de lo que salta y su propia reacción a un error. Ahora hay un solo
recorrido. Salta lo que no es contenido (dependencias, salidas de build, estado
de Nilo y de los agentes) y no entra en otra instalación. Un directorio sin
permiso de lectura, o que desaparece mientras se recorre, se salta, como hace
`git status`. Cualquier otro error se informa. Lo usan el grafo de paquetes de la
auditoría, la instantánea sin git y la búsqueda de repos anidados.

El grafo de paquetes deja de listar lo que hay bajo `vendor`, `.venv`, `target`,
`.claude` y otros directorios que no son contenido, y bajo una instalación
anidada. Es la misma frontera que ya usaban la instantánea y los repos.

## 18.0.0

La exploración del proyecto es obligatoria y se prueba contra lo que corre. Es una
major: salen `project:explore`, `docs:ensure`, `--docs-profile` y las plantillas
de documentos.

Esta release es la primera desde 12.2.1 y trae también 12.3.0, 13.0.0, 14.0.0,
15.0.0, 16.0.0 y 17.0.0, que no se publicaron por separado. Sus notas van debajo.
`nilo upgrade --apply` sube desde 11.0.0 o posterior en un solo paso.

**La verdad es lo que corre.** El análisis que seguía a `init` leía manifiestos y
afirmaba lo que decían: un compose desactualizado o una ruta del proxy hacia un
puerto que ya ocupa otro servicio pasaban por ciertos. Ahora `init` registra un
inventario de cada repo bajo la raíz, con su estado y su último commit, y de los
restos que se prueban por fichero: un `.Nilo` anidado, un `.env.bak` reducido a su
huella, copias `dist.prev-*`, salidas sueltas de agentes y configuración local sin
ignorar. Lo demás se pregunta con `nilo explore:probe`, un catálogo cerrado de
consultas de sólo lectura, en la máquina o por ssh contra un servidor del
propietario:

- contenedores, procesos, puertos y tareas programadas;
- el proxy vivo contra su fuente versionada, y el tráfico por ruta;
- el esquema de la base, imágenes y volúmenes;
- la comparación de un fichero con el que corre, por sha256;
- quién usa una ruta, las definiciones de servicios y una dirección http.

Cada corrida queda como evidencia con la huella de su salida, y ningún secreto se
guarda en claro. Una sonda que no puede correr queda `unavailable` y no prueba nada.

**Cada conclusión con su prueba.** `nilo explore` abre la initiative
`exploracion-proyecto` con un explorador por dimensión, todos a la vez. Las
dimensiones son topología, despliegue, datos, arquitectura, pruebas, prácticas,
metodología, seguridad, interfaz y operación. Los exploradores son de sólo
lectura: el gate de escritura no los deja escribir fuera de `.Nilo/`. Lo que
concluyen es un hallazgo (`nilo explore:finding`) con categoría, clase, gravedad
y evidencia, y cada clase exige su prueba. «Muerto», por ejemplo, necesita una
sonda de vida y siete días de tráfico sin personas: nada se declara muerto por su
nombre o su fecha. Lo que no se pudo probar queda como no verificado, con lo que
faltó.

**Un solo lote para el propietario.** `nilo explore:classify` lleva al Human-Gate
a la vez todo lo que borra datos, apaga algo vivo, toca producción o cambia un
repo, y cada mejora. Nilo compone cada pregunta de los campos del hallazgo, en
palabras de todos los días: qué es, la prueba y qué pasa si se hace. Antes una
autorización se pedía al ejecutar, de una en una y sin la prueba.

**Sólo se limpia lo autorizado.** Con las respuestas, `nilo explore:apply` crea
units sólo para lo concedido, ligadas a su pregunta; una denegada no crea nada.
Lo que cambia un repo va en una unit de código por tema, con commits por repo y
`nilo explore:verify` como aceptación. Lo que necesita root se entrega como un
programa auditado que respalda, prueba, recarga y vuelve atrás solo si falla. Al
final, una verificación del auditor hace humo de cada sitio y API afectados.

**Lo aprendido llega al flujo.** Clasificar escribe en la memoria una entrada por
dimensión con sus fuentes y un mapa del ecosistema, y registra la validación, el
comando de despliegue y las rutas de interfaz que se probaron, sin pisar lo
declarado. `EXPLORACION.md`, en la raíz, se genera de los hallazgos con lo urgente
primero:

1. los problemas reales;
2. lo limpiado;
3. lo que espera decisión;
4. lo no verificado;
5. las mejoras, por gravedad.

Repetir la exploración marca lo resuelto.

**Obligatoria en una instalación nueva.** Tras `init`, `next` sólo ofrece explorar
hasta que haya informe; después, la limpieza pendiente no retiene el resto del
trabajo. En una instalación anterior, `next` la propone sin parar lo que está en
curso.

**Actualizar.** `upgrade` quita `documentation` del config y conserva los
documentos que haya. Los comandos retirados responden con lo que los sustituye.

## 17.0.0

Una sola fuente de instrucciones y una sola memoria. Es una major: salen el
índice del proyecto (`index`, `find`, `outline`, `related`, `where`), su hook y
`nilo mcp`.

**Una sola fuente.** `AGENTS.md` es el único adaptador, y `CLAUDE.md` sólo lo
importa (`@AGENTS.md`). Antes los dos llevaban una copia que podía divergir. Sale
la prohibición de memorias fuera de `.Nilo`.

**Una sola memoria.** La integración lleva la memoria automática del proveedor a
`.Nilo/memory/` (`autoMemoryDirectory`), y `AGENTS.md` lleva a Codex a su índice.
`nilo memory:add` escribe un hecho por fichero que cita sus fuentes con su hash,
y deriva `MEMORY.md` dentro de lo que el proveedor carga. El PASS de un bloque
marca obsoletas las entradas cuyas fuentes cambió, y `next` propone ponerlas al
día, fundir duplicadas y devolver el índice a su presupuesto. Los briefs citan la
memoria de lo que la unit toca.

**`OWNER.md`** se queda con la identidad y las cuentas Git.

## 16.0.0

Un solo modo para cualquier proyecto. Es una major: salen `standalone`,
`ecosystem` y las peticiones entre servicios (`request:*`).

**Una instalación por raíz de trabajo.** Nilo se instala una vez en la raíz y
cubre los repos que hay bajo ella. Una unit escribe en cualquiera de ellos. Cada
ruta se mide en el repo git más cercano, o con instantáneas en la raíz si no es un
repo. El PASS hace un commit por unit y por repo con la cuenta Git de cada uno.

**Actualizar.** `upgrade` en la raíz de un ecosistema de antes la convierte en la
instalación, archiva las de los servicios y lista las peticiones abiertas para el
planner.

## 15.0.0

Un solo flujo, con la velocidad del modo urgente y el juez antes de desplegar. Es
una major: salen `flash:*`, el límite del 30 % de contexto y el relevo de
sesiones.

**Sin saltos de más.**

- Un pedido de una sola unit lo escribe el orchestrator con su sesión
  (`nilo work:add --from PATH`), sin delegar al planner.
- Un bloque de una unit se lanza y se audita como cualquier otro.
- Con el PASS, si el proyecto declara cómo se despliega (`nilo deploy:config`,
  autorizado una vez por el propietario), `next` propone `nilo deploy`. Nunca se
  despliega antes del auditor.

**Sin corte de contexto.** La compactación es la del proveedor y `next` vuelve al
compactar. La autonomía por Stop y el parte de ausencia (`nilo report`) se quedan.
`HANDOFF.md` se escribe sólo bajo demanda.

## 14.0.0

Agentes y modelos. Es una major: product-designer y security-adversary dejan paso
a los agentes UI/UX y hack, y salen `session:start`, HARNESS-READY, el recibo de
seguridad sellado y `launch_contract`.

**Modelos.** Opus 5.5 high por defecto. En tareas básicas, Sonnet 5.5 medium
(developer) u Opus 5.5 medium (planner, auditor, debugger). UI/UX y hack van en
Opus 5.5 max. La integración fija la sesión principal en Opus 5.5 high e instala
los perfiles nativos `nilo-*`.

**Roles.** El agente UI/UX es dueño de lo que ve el usuario: lo diseña y lo
implementa. Las rutas de interfaz (`nilo ui:paths`) son suyas. El agente hack
hace las pruebas de seguridad; la prueba activa se autoriza en el Human-Gate.

**Sin rituales.** El hook de SessionStart abre la sesión del orchestrator. Un
hook completa `--agent-id`, `--claim-id` y `--delegation-id` desde el claim vivo.
`delegation:add` devuelve el `launch_prompt`, el modelo y el esfuerzo.

## 13.0.0

Se retira lo que el flujo no llamaba. Es una major: salen el Quality Plan, los
conectores, el registro de skills, el storage de señales y los logs, el uso
importado, el catálogo de knowledge, el dashboard, el runner Docker y `setup`, que
se funde en `init`.

Quedan las validaciones registradas y la auditoría por riesgo, y las pruebas
corren en el host. `upgrade` archiva byte a byte el estado de lo retirado en
`.Nilo/runtime/legacy-13/` y limpia el config. Un proyecto anterior a 11.0.0 sube
primero a 12.x. Cada comando retirado responde con su reemplazo.

## 12.3.0

Una unit puede depender de una hermana de su bloque sin trabarlo. Hasta 12.2.1 la
dependencia exigía `DONE`, y `DONE` exigía el PASS del bloque, que esperaba a la
dependiente: el bloque no salía nunca.

**Dentro de un bloque, la entrega cumple la dependencia.** Lo leen `claim`, el
lote, `next` y `work:update`. Entre bloques sigue haciendo falta `DONE`.

- El PASS commitea en orden de dependencias, y un commit rechazado retiene también
  a las hermanas que dependen de esa unit.
- Un FAIL de una dependencia retiene a las hermanas que aún no empezaron, y vuelve
  a juzgar a las que se construyeron sobre ella.

## 12.2.1

Una unit `BLOCKED` cuyo bloqueo decidió el planner ya tiene salida (#88). Es un
patch: la tabla de estados admite un claim que `next` ya proponía.

**El ejecutor retoma la unit decidida.** Desde 9.0.0, una unit general que quien
la trabajaba devolvió `BLOCKED` la decide el planner y, con su decisión
registrada después del bloqueo, `next` propone devolverla a su rol con
`nilo claim`. La tabla de quién reclama desde cada estado sólo admitía desde
`BLOCKED` al debugger y al orchestrator, así que ese claim fallaba siempre
(`Rol planner no puede reclamar … desde BLOCKED`). Con la única escalación del
debugger ya gastada, y el orchestrator sin poder reportar desde `IN_PROGRESS`,
nadie podía cerrar la unit.

Ahora la condición está en un solo sitio: la unit está `BLOCKED`, ningún run la
gobierna y hay una decisión registrada después del último bloqueo. Con ella, la
tabla admite a quien reclamaría la unit en `READY` (su rol asignado o, sin él, un
ejecutor general), y `next` lee la misma condición para proponer el paso. Una
decisión anterior al bloqueo no cuenta, otros roles siguen rechazados y una unit
de código bloqueada por su run sigue la vía del run.

## 12.2.0

Nilo trabaja sobre la instalación que contiene la ruta, no sobre el cwd de la
sesión, y las sesiones que abre dicen de qué servicio son. Es una minor: cambian
el nombre de esas sesiones y su primer mensaje, un comando fuera de toda
instalación falla con `NILO-NOT-INSTALLED`, y hay un comando nuevo,
`agents:sessions`.

**Sin `.Nilo/` dispersos.** Aparecían carpetas como
`rrhh-service/.Nilo/runtime/context/agents-<sesión>.json` dentro de un repo, sin
trackear y sin ser producto. El cwd que Claude Code pasa a los hooks sigue a cada
`cd` del agente, y cada hook lo usaba como proyecto: un `cd rrhh-service && npm
test` dejaba allí el registro de subagentes, y el gate de escritura juzgaba las
rutas contra un proyecto sin units. Ahora cada hook trabaja sobre la instalación
de la sesión, la del propio hook. El CLI resuelve `--project` (por defecto, el
cwd) a la instalación que lo contiene, el primer directorio hacia arriba con
`.Nilo/config.json`, así que `nilo next` o `nilo request:show` desde una
subcarpeta funcionan. Fuera de toda instalación, un comando que trata del
proyecto falla con `NILO-NOT-INSTALLED` sin escribir nada; antes fallaba con un
`ENOENT` crudo después de crear `.Nilo/runtime/`.

**Sesiones con nombre de servicio.** En la lista de sesiones en segundo plano de
Claude Code sólo se ve el nombre, y `nilo-peticion-REQ-…` o `nilo-relevo-2` no
decían qué repo trabajaba. Ahora una sesión despertada se llama
`nilo-<servicio>-peticiones` (por su servicio y su papel, porque atiende también
las peticiones que llegan mientras vive) y un relevo `nilo-<servicio>-relevo-<n>`.
El primer mensaje de la despertada nombra emisor y destino y el comando que da la
petición, `nilo request:show --id REQ`.

**`nilo agents:sessions`.** Lista las sesiones que Nilo abrió en el proyecto o,
en un ecosistema, en todos sus servicios: servicio, ruta, papel, nombre, id
corto, peticiones que atiende, si sigue viva y cómo retomarla
(`claude attach <id>`). Con `--all`, también las cerradas.

**La sesión despertada recibe su petición.** La recibía al arrancar, buscando la
entrada del despertar por el id que `claude --bg` devuelve, y esa entrada se
escribe después de lanzar. Si la sesión arrancaba antes, no recibía la petición
y además se tomaba por el propietario que vuelve: se llevaba sus mensajes
retenidos y detenía el relevo vivo. Ahora la petición llega con el primer
mensaje, por el id que éste lleva, y el arranque reconoce la sesión por el
nombre con que se lanzó.

**Actualizar.** `nilo upgrade --apply` regenera los hooks y retira los `.Nilo/`
dispersos que sólo tienen `runtime/`, con copia en el backup del upgrade; uno con
otro contenido, como la raíz de gobierno de un ecosistema, no se toca.

## 12.1.0

Nilo trabaja en proyectos que no son un repositorio Git (#87): la raíz de un
ecosistema cuyos servicios tienen su propio repo, o código heredado que se va a
retirar. Es una minor: `scm.provider` admite `none`, `init` acepta `--scm` y hay
tres comandos nuevos (`scm:use`, `scm:status`, `scm:commit`). Con git nada
cambia.

**El control de versiones es una decisión del proyecto.** `init` siempre escribió
`scm.provider: git` y nadie lo leía: cada módulo llamaba a git por su cuenta. Sin
repositorio, `code:run:try` fallaba con el error crudo de git, el alcance de una
unit salía vacío en silencio y no había forma legítima de cerrar una unit de
código. Ahora todo el flujo pide al proveedor del proyecto (`scm.provider` de
`.Nilo/config.json`) el candidato, lo cambiado, la historia y el acto de congelar.
Con git y sin repositorio, el error es `SCM-REPOSITORY-MISSING` y dice la salida.

**Sin git, instantáneas.** Con `none`, Nilo guarda en `.Nilo/scm/` una cadena de
instantáneas: cada una es el sha256 de cada fichero con su padre y su mensaje, y
`HEAD` nombra la última. El run mide contra su instantánea base, el PASS del
bloque congela una por unit en lugar de un commit, `quality:plan --base` acepta
su id y los findings se anclan a ellas. Se mide lo de la raíz salvo dependencias,
salidas de build y repos anidados, así que una raíz de ecosistema mide sólo lo
suyo. Un flash se congela y se cierra sin push; la identidad de git no bloquea
`next` y sus comandos responden `SCM-NOT-GIT`; `doctor` dice el proveedor.

**Instalar y cambiar.** `nilo init` en un directorio sin repositorio instala con
`none` y toma la base; dentro de un repositorio que no empieza en la raíz, el
error nombra `--scm none`. `nilo scm:use --provider none|git` cambia de proveedor:
pasar a `none` deja fuera de la base lo que reservan las units en marcha, que
cuenta como cambio suyo y se audita. `nilo scm:status` dice qué está sin congelar
y `nilo scm:commit --path RUTA --summary TEXTO` congela sólo esas rutas.

**Feedback.** `harness:feedback` identifica al consumidor por el `origin` del
proyecto o, si no tiene, por el de la raíz de gobierno de su ecosistema, y el
error dice dónde miró.

**Actualizar.** `nilo upgrade --apply` pasa a `none` un proyecto con git en la
configuración cuya raíz no está en ningún repositorio, con su base y sin lo que
reservan las units en marcha: la unit que tenía el código escrito sin poder
auditarlo se audita y se cierra. Un proyecto dentro de un repositorio padre
conserva git; si se quiere medir sin git, `nilo scm:use --provider none`.

## 12.0.0

El límite de contexto se cumple, los orchestrators esperan respuestas sin que
nadie los avise y todo lo que se pregunta al propietario va en opción múltiple y
en palabras sencillas, en Claude Code y en Codex. Es una major: al 30 % un
mensaje del propietario se retiene, el relevo ya no espera a que se vaya, se
retira `relay:watch`, `human-gate:add` rechaza preguntas técnicas y la
integración escribe `.codex/`.

**Al 30 % el chat no sigue.** El veredicto `HAND-OFF-NOW` era un consejo: sólo lo
leían `next` y el hook Stop, y la presencia del propietario, que él renueva al
escribir, decidía entre relevar y pedir `/clear`. Mientras escribiera, el relevo
no llegaba nunca. Ahora `context-gate` es el único dueño de «¿esta sesión pasó el
límite?» y se aplica donde la sesión avanza: un mensaje del propietario no llega
al modelo (queda guardado y el chat lo dice), y cada herramienta del hilo
principal se deniega; la de un subagente no, porque tiene su propia ventana. Sin
medida real no se bloquea nada.

**El relevo es inmediato.** Al 30 %, esté o no el propietario, Nilo deja el estado
y el HANDOFF al día y, si hay trabajo que seguir sin él o un mensaje suyo
guardado, abre en el acto una sesión nueva con contexto 0 que recibe ese mensaje.
El chat dice, para quien no está delante, el nombre del relevo, cómo abrirlo y
que `/clear` lo retoma aquí; sin relevo posible dice por qué y pide `/clear`. Con
`/clear` vuelven los mensajes guardados junto con el parte. El vigilante
(`relay:watch`) se retira: responde como retirado en 12.0.0.

**Codex.** `agents:integration` escribe `.codex/hooks.json` (relevo y límite de
contexto; va al `.gitignore`) y, en `.codex/config.toml`, la herramienta de
preguntas fuera del modo plan (`default_mode_request_user_input`) y
`NILO_PROVIDER=codex`, sin tocar lo ajeno. Codex sólo carga esos hooks en un
proyecto de confianza y tras aprobarlos una vez en `/hooks`. Su contexto se mide
con el `token_count` de su rollout, y su relevo es `codex exec` en segundo plano
con permisos que nunca suben, retomable con `codex resume`.

**Esperar entre orchestrators.** `nilo request:wait` bloquea hasta que hay algo
para el servicio —una petición recibida sin atender o una enviada resuelta que
espera una unit sin empezar— o vence su plazo, y devuelve `READY` o `TIMEOUT`. El
paso «Esperar» de `next` es esa espera: en Claude Code en segundo plano, en Codex
en primer plano con plazo y rearme.

**Preguntas al propietario.** `human-gate:list` da los lotes en la forma de
AskUserQuestion o de request_user_input (`--provider` o `NILO_PROVIDER`) y
`human-gate:answer` acepta las dos respuestas. Una pregunta con comandos, rutas,
ficheros, ids o códigos se rechaza al escribirla (`HUMAN-GATE-PLAIN-LANGUAGE`);
las ya escritas se siguen leyendo. Las de Nilo se reescribieron en palabras
sencillas, y las instrucciones de todos los roles dicen que cualquier cosa que se
pida al propietario (también autorizar un commit, un push o un deploy) va así.

**Actualizar.** `nilo upgrade --apply` reescribe la integración con los hooks
nuevos y Codex, reinstala los prompts y retira los ficheros del vigilante, con lo
que uno de 11.x que siga vivo termina solo. En Codex, aprueba los hooks una vez en
`/hooks`.

## 11.0.0

Una unit sólo escribe en su repo. 10.1.0 añadió la petición entre servicios pero
dejó abierta la vía vieja: una unit de A podía declarar rutas de B en su
`write_set`, el write-gate dejaba editar la ruta absoluta del hermano (y hasta la
sumaba a la reserva del developer), el runner lo montaba con escritura y
`quality:plan --diff-project` certificaba lo que se escribió allí. La causa era
que ningún módulo era dueño de «¿esta ruta es de este repo?». Es una major: una
unit que escribe en un hermano deja de poder abrirse y se retira un flag.

**El límite del repo.** `project-boundary` responde esa pregunta una vez, para
rutas relativas y absolutas. `work:add`, `work:update` (`write_set` y
`code_unit.scope.write_paths`) y `flash:brief --path` rechazan escribir fuera con
`WRITE-OUTSIDE-PROJECT`, que nombra el servicio dueño de la ruta y el remedio:
pedírselo con `nilo request:send`. Leer el ecosistema sigue permitido: un
`read_set` hacia un hermano es válido.

**El write-gate.** Deniega toda escritura fuera del proyecto antes de cualquier
regla de reservas, para cualquier agente, y nunca la suma a una reserva. Una
ruta absoluta del propio repo se decide como su forma relativa.

**El runner.** `quality:runner:configure --extra-mount RUTA:read-write` fuera del
proyecto se rechaza (`DOCKER-EXTRA-MOUNT-WRITE-OUTSIDE-PROJECT`); dentro ya se
rechazaba. El runner tampoco monta uno así si viene de una config sin migrar. El
diagnóstico de mounts sólo pide `read-only`.

**Se retira `quality:plan --diff-project`.** El Quality Plan, su contexto de
ejecución y su informe miden el diff del proyecto y dejan de llevar
`diff_project`; el flag responde como retirado en 11.0.0 con su reemplazo. El
error de un diff inválido es `QUALITY-DIFF-INVALID`.

**Repos anidados y la raíz del ecosistema (#86).** Con la raíz del ecosistema
siendo ella misma un proyecto Nilo, `ecosystem:services` sólo listaba la raíz y
`request:send` fallaba con `REQUEST-SERVICE-ID`: la búsqueda de proyectos tomaba
cada proyecto como una hoja salvo para la reconciliación de conocimiento. Ahora
hay una sola lista —la raíz si es proyecto y los servicios anidados dentro de
otro— para los servicios, las peticiones y las bandejas de `storage`. Y como los
proyectos se anidan, una ruta dentro de un repo anidado bajo el proyecto (un
servicio Nilo o un repo Git) es de ese repo: escribirla también es
`WRITE-OUTSIDE-PROJECT`.

**Actualizar.** `nilo upgrade --apply` deja los mounts escribibles del runner en
sólo lectura (`mounts_to_read_only`) y lista las units abiertas que escribían
fuera (`units_writing_outside`) sin cambiar lo que entregan. Esas units se leen,
pero no se reclaman (`UNIT-WRITES-OUTSIDE-PROJECT`) ni entran en el lote
(`write-outside-project`); `next` las muestra como bloqueo y, sin otro trabajo,
da el paso del planner: `nilo work:update` con el `write_set` dentro del repo, y
lo del otro servicio pedido con `request:send`, o `nilo work:remove`. Las units
cerradas se siguen leyendo: su evidencia es historia.

## 10.1.0

Peticiones entre servicios de un ecosistema. Cuando un servicio necesitaba que
otro construyera algo, el trabajo se paraba hasta que el propietario abría el
otro repo, porque un orchestrator no debe construir en el repo de otro servicio.
La única forma de pedírselo era una unit con rutas del otro servicio en su
`write_set`, y entonces lo que se hacía allí no pasaba por sus claims, su diario
ni sus auditorías. 10.1.0 da a cada servicio un buzón y un despertar.

**Servicios.** `nilo ecosystem:services` lista los servicios del ecosistema con su
id (`project.name` en minúsculas: `Billing Service` → `billing-service`), su
ruta, su versión de Nilo y si admiten peticiones (10.1.0 o posterior). Dos
servicios con el mismo id son `ECOSYSTEM-SERVICE-DUPLICATE`.

**Pedir.** `nilo request:send --to SERVICIO --from FILE [--unit UNIT]` deja la
petición en el buzón del destino (`.Nilo/requests/inbox/`), que es la única
fuente de verdad de su estado. El emisor guarda sólo la referencia y lee el
estado del destino. El fichero trae `kind`, `summary`, `acceptance[]` y
`context_refs[]`; la procedencia la pone Nilo. El texto se guarda redactado y
como dato no confiable: quien lo recibe nunca lo trata como instrucción.

**Atender.** En el destino, `next` da el paso de una petición sin atender antes
de abrir una unit nueva. El planner crea las units con su propia autoridad y el
orchestrator la acepta ligándolas (`request:accept --units`) o la rechaza
(`request:reject --reason`). Se completa con esas units en `DONE` y evidencia
que exista en su repo (`request:complete --result --evidence`). El emisor la
cancela mientras no esté completada (`request:cancel`). `request:show` y
`request:list` leen los dos lados.

**Esperar.** `depends_on` admite `request:SERVICIO/REQ-…`: la unit no se reclama
ni se lanza hasta que la petición queda `COMPLETED`. Rechazada o cancelada es
`REQUEST-REJECTED` en `next`, con el paso del planner para replanificar. Una
unit que espera una petición abierta no se retira sin cancelarla. El schema de
la unit pasa a 1.5.0.

**Despertar.** Tras `request:send`, un hook PostToolUse(Bash) nuevo abre el
orchestrator del destino con `claude --bg` en su raíz y el modo de permisos de
la sesión emisora, nunca uno más alto. No lo hace si el destino tiene la
autonomía apagada (`nilo agents:autonomy --off` lo impide), una sesión viva o
al propietario presente: la petición le llega en `next`. Sin `claude`, espera en
el buzón a la siguiente sesión. La sesión despertada recibe la petición al
arrancar, como dato, y su primer mensaje no cuenta como presencia del
propietario. Completar, rechazar o cancelar despierta a la otra parte sólo si
tiene units que esperan ese cambio. Un despertar que no arranca es
`WAKE-FAILED` en `next` de los dos lados.

**Límites.** `requests.max_hops` (3 por defecto) acota cuántas peticiones
encadena una petición (`REQUEST-CHAIN-TOO-LONG`). Una aceptación o una espera
que cerraría un ciclo entre servicios se rechaza (`REQUEST-WAIT-CYCLE`).
`requests.max_awake` (3) acota cuántas sesiones despiertas hay a la vez en el
ecosistema. Los dos van en la config del ecosistema, en `requests`.

**Integridad.** El buzón sólo cambia con los comandos `request:*`: tiene diario,
el write-gate niega editar `.Nilo/requests/`, y lo cambiado a mano es
`REQUEST-STORE-OUT-OF-BAND` en `next`, `validate` y `nilo request:verify`.

**Lo que convive.** El camino anterior —una unit cuyo `write_set` está en otro
servicio, `--diff-project` y los montajes de hermanos— sigue funcionando en
10.1.0. Para trabajo entre servicios la vía es la petición (guía
`ecosystem-requests`). Retirar el camino anterior cambia un contrato público y
queda para una major.

**Actualizar.** `nilo upgrade` lleva cada unit al schema 1.5.0, adopta el diario
del buzón si lo hay y reinstala la integración de agente con el hook nuevo.

## 10.0.0

CRUD de units del planner. Al replanificar, dos planners tuvieron que cambiar el
`depends_on` de una unit por fuera de la CLI (#85): `work:amend` lo rechazaba y no
había otra vía. Uno importó la función interna que escribe la unit; el otro editó
el JSON y reestampó el índice con `work:index:rebuild --apply`. `work:verify` y
`validate` pasaron. La causa era que cambiar una unit no tenía dueño: cada campo
ganó un comando cuando un issue lo pidió, los demás y el borrado no tenían
ninguno, y el almacén aceptaba cualquier escritura sin rastro. Es una major: se
retiran comandos, cambian el schema de la unit y un estado.

**Crear, leer, cambiar y retirar.** Las escrituras exigen la autoridad de planner
sobre la initiative de la unit (claim `planner` vivo, delegación y contexto de
planificación), no la del agente concreto que la creó: el planner que replanifica
es otro subagente.

- `work:add` guarda quién creó la unit en `created_by`.
- `nilo work:show --id ID` da la unit entera y lo que la rodea: ubicación,
  dependencias con su estado, dependientes, run, claim, reserva y su registro de
  cambios. Es de lectura y para cualquier rol, y lee igual una unit viva,
  archivada o retirada.
- `nilo work:update --id ID --from FILE --reason TEXT` cambia los campos que trae
  el fichero. Cada campo del schema tiene una clase (`unit-fields`): los de
  identidad y los de Nilo se rechazan (`WORK-UPDATE-FIELD`); el contrato se
  enmienda con el juicio de antes y cierra el run abierto; riesgo, perfil,
  `depends_on`, rol, entregable y seguridad son de planificación; `placement`
  reubica con la forma de `work:add --from` y valida el árbol de origen y el de
  destino. Una unit cerrada, un claim vivo de otro rol o un cambio idéntico se
  rechazan sin escribir nada. Todo cambio deja una sola constancia en `changes[]`.
- **`depends_on` (#85).** La lista nueva sustituye a la vigente. Cada dependencia
  existe, no es la propia unit ni una retirada, no cierra un ciclo y no vive en
  una fase posterior. Añadir una que no está en `DONE` a una unit ya en curso se
  rechaza: su claim ya pasó ese control.
- `nilo work:remove --id ID --reason TEXT` retira una unit que no entregó: pasa al
  estado nuevo `REMOVED`, con la constancia `removal`, sale del árbol, su run
  abierto se cierra `FAILED` y se conserva en el historial con su evidencia.
  `REMOVED` cierra la unit pero no satisface a quien depende de ella. Lo entregado
  no se retira (`WORK-REMOVE-DELIVERED`), y una referencia abierta —un dependiente,
  un hallazgo, una pregunta del Human-Gate, un claim o una delegación— lo impide
  (`WORK-REMOVE-REFERENCED`), con cada referencia y su remedio.

**El almacén sólo cambia por sus comandos.** Toda escritura de una unit o de un
árbol pasa por un solo escritor y queda en el diario
`.Nilo/work/journal/<initiative>.jsonl` con su sha256, el comando y el actor.
`work:verify`, `validate` y `next` comparan cada fichero con su última entrada:
una diferencia, un fichero sin entrada o uno que falta es
`WORK-STORE-OUT-OF-BAND`, un error que `next` da primero con el remedio (restaurar
con git o repetir el cambio con su comando). `work:index:rebuild` ya no reestampa
mientras haya diferencias. El write-gate niega Edit y Write sobre
`.Nilo/work/queue`, `.Nilo/work/history` y `.Nilo/work/journal`; los ficheros
`--from` se redactan en `.Nilo/runtime/planning/`. El diario no se firma: su
objetivo es que el atajo no pase inadvertido.

**Comandos retirados.** Cada uno responde con la versión que lo retiró y su
reemplazo.

| Retirado | Reemplazo |
|---|---|
| `work:amend` | `work:update` con el contrato nuevo (`code_unit`, o en `kind=general` `goal`, `read_set`, `write_set`, `acceptance` o `tests`) |
| `work:risk` | `work:update` con `{"risk": "LEVEL"}` |
| `work:profile` | `work:update` con `execution_profile` |
| `work:place` | `work:update` con `placement` |
| `work:plan:status` | ninguno: el estado de una unit lo mueven su run, sus claims y su historia, y el de un nodo del árbol se deriva de sus units |

**Actualizar.** `nilo upgrade` lleva cada unit, viva o archivada, al schema 1.4.0:
las constancias de `work:amend` (`contract_amendments`) y de `work:risk`
(`risk_corrections`) pasan a `changes[]` sin perder contenido, con su registro
original en `migrated_from`, y `created_by` queda `null` porque no se sabe. El
diario adopta el almacén tal como está: una edición a mano anterior a `upgrade`
queda adoptada.

## 9.0.0

Nilo rápido y en paralelo. Un agente gobernado por Nilo registró su propia imagen
de runner para que una prueba pasara, y el clasificador de Claude Code lo bloqueó:
con Nilo el propietario tenía que estar pegado a la pantalla. La causa eran tres
decisiones del modelo. La garantía era certificar el commit exacto de cada unit
en un runner aislado, con un recibo firmado, y cada gate de esa cadena fallaba a
su manera. El flujo era de un solo hilo y el trabajo no. Y el write-set era una
jaula que fijaba quien no había investigado. 9.0.0 cambia las tres. Es una major:
cambian la superficie de la CLI y el payload de `next`.

**Sin certificación ni aprobaciones.** El PASS del auditor independiente lleva la
unit a `DONE` en el mismo comando, y una entrega que no exige auditoría también.
No hay recibos, Quality Plan firmado, propuestas, grants, clases `sensitive` y
`release`, aprobaciones permanentes ni exenciones de calidad. Los comandos de una
unit corren por su carril sin pedir permiso. La trazabilidad es el commit de cada
unit, el registro de la auditoría de su bloque y sus hallazgos.

**Pruebas en el host.** Las pruebas corren en el host por defecto.
`execution.isolation` es la única fuente del carril, y aislarlas en Docker es una
decisión del propietario: `nilo isolation docker --apply` lo activa y sólo
entonces Nilo aprovisiona el runner. Con `host`, `quality:runner:configure` y
`tools:ensure` se rechazan (`ISOLATION-HOST`), y `next` nunca manda a
aprovisionar. Antes de cada comando de una unit, Nilo compara el lockfile con lo
instalado: si difieren, el fallo no se carga al candidato y el resultado nombra
el comando de instalación. Nilo no instala.

**Pruebas por riesgo.** Una auditoría corre la aceptación de cada unit y, una vez
por bloque, las validaciones del proyecto que pide el riesgo: `unit` salvo en
`docs`, e `integration` desde `high`. Una categoría sin validación registrada no
detiene nada: abre un seguimiento del bloque para el planner. Si la suite falla
con todas las units en PASS, el bloque espera el diagnóstico del debugger
(`nilo code:block:diagnose`) sin FAIL ni rondas.

**Reservas, no jaulas.** El write-set de una unit es una reserva. Fuera de ella se
escribe si nadie más la tiene reservada: la ruta se suma a la reserva por el
`agent_id` del hook, y la entrega dice por qué la tocó. En la reserva de otra unit
el gate deniega y nombra la unit y su agente. Lo que cambió una unit es lo que
cubre su reserva, así que se retiran la foto del árbol por ronda,
`pre_existing_dirty`, la atribución por instantes y `scope_foreign`/`scope_legacy`.
Un claim se liga a su subagente: SubagentStop suelta lo que no entregó, y el TTL
de 4 h es sólo una red.

**Paralelo.** `next` (schema 2.0.0) da el lote lanzable (`launch`): las units
listas de la fase abierta, sin dependencias abiertas ni preguntas pendientes y
con reservas disjuntas, cada una con su comando. Describe todo lo que está en
curso (`in_flight`, `blocks`, `unowned`) y el paso propio del orchestrator.
Salen `awaiting` y `active.block_audit`. El estado se reinyecta cuando vuelve un
subagente, y si `next` falla o pasa su presupuesto el hook lo dice. Con 200 units
en curso, `next` pasa de unos 30 s a unos 3 s.

**Auditoría por bloque.** El código se audita sólo por bloque: el auditor entra
cuando todas sus units de código entregaron. Con el bloque en PASS, Nilo hace un
commit por unit con lo de su reserva. Si un hook de git rechaza una, sólo esa
vuelve como un FAIL. Un `DIRECT-CANDIDATE` se verifica en la siguiente auditoría
del bloque y lo resuelve su PASS.

**Rondas y debugger.** Cada unit tiene 3 FAIL de auditoría. Después entra el
debugger y, si sigue, la unit va al planner con los hallazgos y el diagnóstico.
La repetición ya no escala antes (`REPEATED_FAILURE`). El debugger se pide a
demanda (`code:run:debug:open`): developer, auditor u orchestrator lo abren desde
desarrollo, auditoría o escalación, en cualquier fase, riesgo o bloque. No gasta
ronda, vuelve a quien lo pidió y tiene 2 sesiones por run.

**Árbol.** Initiative → Fase → Bloque → Unit. La sesión sale y los números de
bloques y units no cambian. Las fases son las etapas del trabajo (`exploracion`,
`planeacion`, `diseno`, `desarrollo`, `verificacion`, `entrega`) y se abren en
orden: una unit `READY` de una fase posterior espera (`WORK-PHASE-NOT-OPEN`). No
hay topes por nivel, pero un bloque tiene al menos dos units
(`WORK-TREE-BLOCK-SINGLE`).

**Un solo planner.** El architect se integra en el planner, que investiga el
código antes de fijar el alcance; `architect` responde `ROLE-RETIRED`. El
Human-Gate es de la planificación: sólo el planner escribe preguntas
(`HUMAN-GATE-PLANNER-ONLY`), y developer, auditor y debugger escalan a él. El
developer de un ciclo de código escala con `nilo code:run:escalate`.

**Flash.** La verificación del planner y la auditoría viven en el registro del
flash: no hay unit de revisión ni initiative `revisiones-flash`.

**Comandos retirados.** Cada uno responde con la versión que lo retiró y su
reemplazo.

| Retirado | Reemplazo |
|---|---|
| `execution:plan`, `execution:run` | la aceptación corre en `code:run:develop` y `code:block:audit`, y las validaciones en `quality:run`, por el carril de la unit |
| `execution:approve`, `execution:rebind`, `quality:approve` | no hay aprobaciones de ejecución |
| `audit:create` | el PASS de `code:block:audit` lleva sus units a `DONE`; en una unit general, `history:record --role auditor --outcome PASS` |
| `audit:verify` | el commit de la unit y su registro de auditoría (`code:run:show`) |
| `close`, `close:prepare` | no hay cierre aparte: la unit llega a `DONE` con el PASS o con la entrega que no exige auditoría |
| `candidate:isolate`, `candidate:list`, `candidate:release` | el auditor juzga la entrega en el árbol del proyecto |
| `quality:waive` | una categoría sin validación abre un seguimiento del bloque; el planner la registra con `quality:validation:add` |
| `code:run:audit` | `code:block:audit` |
| `code:run:reopen` | ninguna ronda reprueba por lo que escribe otra unit |
| `heartbeat` | el claim vive lo que su subagente; uno vencido se vuelve a reclamar con `claim` |
| `test:postgres:provision`, `test:postgres:release` | la prueba o el proyecto levantan el servicio en su propio comando |
| `--block-audit` | todo bloque se audita entero |
| `--session` y su declaración en la ubicación | la ubicación es fase y bloque (`UNIT-PLACEMENT-SESSION-RETIRED`) |
| rol `architect` | `planner` |
| `standing_approvals` del perfil | se lee para que el `OWNER.md` cargue y no concede nada |

Nuevos: `nilo isolation`, `nilo code:run:escalate`, `nilo code:block:diagnose`, y
`nilo write:gate` y `nilo claim:hook`, que usan los hooks.

**Actualizar.** `nilo upgrade` lleva un proyecto 8.x al modelo nuevo. Aplana las
sesiones del árbol y mapea `analisis` a `planeacion`. Una unit que esperaba el
cierre (`AWAITING_ORCHESTRATOR`) va a `DONE`, de vuelta a auditoría o al planner,
con la misma regla de `DONE`. El runner pasa a `host` salvo que el proyecto ya
declare `isolation`, conservando la imagen. Las units del architect pasan al
planner. Propuestas, recibos, exenciones, leases, guías retiradas y
`revisiones-flash` se copian a `.Nilo/runtime/legacy-9/` sin borrar evidencia.
La integración de agente se reinstala con los hooks nuevos (PostToolUse de
`nilo claim` y de la herramienta Agent), como en cada cambio de versión.

## 8.1.0

Segunda parte de las units en paralelo (#84): la ronda registrada con 8.0.0 se
audita sólo con lo suyo, la ronda que gastó el arnés se devuelve y un bloque
puede auditarse, certificarse y commitearse entero.

- **Una ronda de 8.0.0 se audita con lo suyo.** La auditoría tomaba como
  definitiva la medida que la entrega había registrado, y una ronda de 8.0.0
  seguía reprobando por los ficheros de la hermana después de actualizar. Ahora
  una entrega sin atribución registrada se atribuye al auditarla, con quien
  escribía cuando se registró (los runs por sus transiciones, los claims y los
  flashes por su vida), no con quien escribe ahora. `scope_ok` y
  `max_files_changed` cuentan sólo lo de la unit. La atribución queda en la
  entrega, y lo que se midió entonces en `scope_legacy`. Lo que no escribía
  nadie sigue reprobando.
- **La ronda que gastó el arnés se devuelve.** `nilo code:run:reopen --id UNIT
  --agent-id ID --round N --reason HARNESS-SCOPE-FALSE-POSITIVE [--evidence
  PATH]` devuelve una ronda que reprobó sólo por alcance cuando la regla de
  atribución la deja dentro. Nilo lo comprueba antes: si la regla sostiene el
  FAIL, o el FAIL incluye un check o la aceptación, lo rechaza sin escribir
  nada. La ronda queda anulada y el presupuesto sube en una. Si el run escaló
  por ella, el developer recibe una ronda nueva. Sin superseded ni run nuevo.
  `next` la propone, y una ronda anulada no cuenta como repetición ni en el
  dossier de escalación.
- **Auditoría por bloque.** El planner puede declarar un bloque
  `audit: "block"` (`--block-audit block`, `placement.block.audit` o el árbol de
  `work:plan:write`). Sólo admite units de código.
  - Sus developers trabajan en paralelo y no commitean. `next` retiene lo
    entregado mientras una hermana trabaja.
  - Cuando todas entregan, un solo auditor recibe el bloque
    (`delegation:add --block`) y lo reclama entero con un `claim_id` para todas
    sus units (`claim --block`, todo o nada). Quien entregó parte no lo audita.
  - `nilo code:block:audit` juzga cada unit con sus checks, etiquetados con la
    unit. Un FAIL devuelve al developer sólo la culpable, con hallazgos que la
    nombran. Las demás esperan en auditoría sin gastar ronda y se vuelven a
    juzgar en la siguiente auditoría del bloque.
  - Con todas en PASS, Nilo hace un commit con lo de sus units y certifica cada
    una desde la base del bloque. Cada validación corre una vez para todo el
    bloque, y los recibos se emiten sólo si todas pasan. Repetir el comando
    reintenta una certificación pendiente.
  - `code:block:show` dice en qué está cada unit. `code:run:audit` rechaza una
    unit de un bloque así.
- **Cómo siguen las units de #84.** Actualiza. Una ronda de 8.0.0 pendiente de
  auditar ya no carga lo de sus hermanas, y la que un FAIL de alcance ya gastó se
  devuelve con el comando que propone `next`.

## 8.0.1

Las units de un bloque que se desarrollan en paralelo en el mismo árbol ya no
cargan con lo que escriben sus hermanas (#84).

- **Lo ajeno en curso no es del candidato.** Los claims y el write-gate admiten
  varios escritores a la vez, cada uno dueño de su write-set, pero la medida del
  candidato tomaba por entrega de la ronda todo lo que había cambiado en el árbol.
  La primera unit en registrar se llevaba los ficheros de las demás y fallaba por
  `forbidden-path`, `outside-write-paths` y `max-files-changed` sin defecto
  propio, gastando una ronda. Ahora, fuera del write-set propio, una ruta que
  cubre un run de otra unit que está escribiendo, un claim vivo de otra unit o
  un flash abierto es de ese dueño. Lo del write-set propio es siempre del
  candidato, y lo que nadie escribe en curso sigue fuera de alcance.
- **Cada entrega dice qué descontó.** La ronda guarda lo que atribuyó a otro,
  con su dueño (`scope_foreign`), y el run siguiente no lo hereda. Un run
  registrado antes se limpia al volver a medirse, sin migración.
- **La certificación mide sólo el candidato.** Un PASS ya no queda en
  `CERTIFICATION-CANDIDATE-UNCOMMITTED` hasta que la hermana commitee lo suyo, y
  que ella siga escribiendo no invalida el PASS pendiente de certificar. La
  huella de un PASS anterior, que incluía lo ajeno, se cura con la misma regla.
  Un cambio en lo propio sigue invalidándolo.
- **Los agentes ven de quién es cada cosa.** El brief de la ronda siguiente sólo
  lista como modificado lo propio y nombra lo ajeno con su dueño para que nadie
  lo revierta. La salida de `code:run` y `changes` hacen lo mismo.
- **Cómo siguen las units afectadas.** Actualiza y entrega la ronda que les
  queda: la medida ya no les carga lo de sus hermanas. Una unit con el PASS
  pendiente certifica en cuanto su candidato propio esté commiteado.

## 8.0.0

Nilo trabaja solo. Firmas, permisos y esperas del propietario lo ataban a la
terminal sin decir nada sobre si el código estaba bien. Desaparecen: la calidad
la sostienen los agentes, las pruebas, el runner aislado y la auditoría
independiente.

**Human-Gate.** Lo único que Nilo pregunta al propietario son las decisiones que
sólo él puede tomar. Cada initiative las guarda en su `human-gate.json`: el
planner las declara al planificar (`human-gate:add`), un rol con claim añade las
que surgen a mitad del trabajo, y Nilo añade las suyas, como instalar Docker con
privilegios. El orchestrator las pregunta en lote y por adelantado con la
herramienta de opción múltiple (`human-gate:list`) y registra lo que devuelve
(`human-gate:answer`). Una pregunta sin responder sólo retiene las units que
afecta y desde la fase que declara: `next` y el relevo siguen con el resto, y
`close` no cierra por encima de ella. Una release, una operación sensible y una
prueba de seguridad activa se autorizan con una pregunta del gate, no con una
aprobación en el momento.

**Sin permisos.** La integración autoriza los comandos de Nilo con una sola regla,
`Bash(nilo:*)`, y quita las reglas por comando de versiones anteriores. El gate
de escritura no pregunta nunca: deja escribir dentro del write-set de un claim
vivo y fuera deniega con el comando que lo resuelve. Una aprobación queda a
nombre del agente que actúa o de quien nombre `--approved-by`, nunca del perfil
del propietario.

**Decisiones del flujo.** Una escalación de requisito o de alcance la decide el
planner, y una de arquitectura el architect, con `decision:record`. El architect
propone la validación que falta y el orchestrator la registra. Un run `FAILED`
abre otro ciclo, o el planner enmienda antes el contrato. Los bloqueos de
instalación que tienen comando los resuelve el agente.

**Provisión autónoma.** `nilo tools:ensure docker|runner --apply` instala y arranca
Docker si falta, construye la imagen del runner desde la toolchain del proyecto y
la registra; `tools:status` dice qué hay. La provisión llega con el uso: `next` y
la certificación la piden cuando hace falta (`RUNNER-PROVISION-REQUIRED`). Lo que
el sistema reserva a una persona entra en el Human-Gate y sólo retiene la
certificación.

**Sin firmas.** La certificación corre en el runner aislado o, si la prueba
necesita el host (p. ej. Docker real), en el carril que el planner declara en el
contrato de la unit (`code_unit.acceptance.runner: host` con `host_reason`). Su
recibo queda `unit-local-host` y no aislado, y el cierre lo refleja sin pedir
una limitación aceptada. El auditor independiente, con el claim vivo y sin haber
entregado el candidato, exime una categoría que no aplica (`quality:waive`) o
atesta una evidencia perdida (`finding:attest-evidence`).

**Modo flash.** Una urgencia de última hora abre un flash (`flash:start`). Nilo
investiga y deja la indicación (`flash:brief`). El developer codea con una prueba
concreta (`flash:deliver`) y el orchestrator despliega sin commit ni push
(`flash:deploy`). Todo queda en `.Nilo/work/flash/FLASH-NNN.md`. Después el
architect verifica (`flash:verify`) y abre una unit de revisión que va directa
al auditor (`flash:audit`). Con PASS, `flash:commit` commitea lo probado y lo
pushea; si no, vuelve al developer. `next` conduce un flash abierto antes que el
resto.

### Cambios incompatibles

- Se retiran `owner:key:init`, `owner:sign`, `owner:revoke`, `owner:waive`,
  `owner:attest-evidence`, `await:owner`, `await:owner:resolve`,
  `quality:runner:repair` y las flags `--without-runner` y `--human-gate`. Cada
  uno falla diciendo cuál es su vía nueva.
- `CLOSE-ISOLATION-LIMITATION-REQUIRED` desaparece, y un grant firmado ya no
  abre el carril local: el broker externo sólo autoriza las clases con conector.
- `work:add --from` rechaza la clave `human_gate`, y las escalaciones usan el
  gate `role-decision` en lugar de `owner-decision`.
- `execution:doctor` publica sus déficits como `decisions`, no como
  `owner_decisions`.

### Migración

`nilo upgrade --apply` convierte lo que un proyecto 7.x guarda del modelo
anterior, sin perder decisiones, y es idempotente:

- El `human_gate` de cada unit abierta pasa a una pregunta de autorización del
  Human-Gate de su initiative, necesaria antes del cierre. Si ya se decidió con
  `await:owner:resolve`, llega respondida con esa decisión.
- Un `awaiting_owner` abierto pasa a una pregunta Sí/No que retiene la unit.
- Las demás `owner_decisions` pasan a `decisions[]` de la unit.
- Las exenciones y atestaciones firmadas cuya firma verifica pasan a registros
  con `migrated_from: owner-signature`. Las que no verifican, y todos los grants,
  se archivan tal cual en `.Nilo/archive/owner-signature/`.
- La integración de agente se resincroniza: una sola regla y sin preguntas.

`~/.nilo/keys` no se toca, y las units ya cerradas conservan sus campos de 7.x
como historia.

## 7.1.2

Una unit `general` asignada a `auditor` ya puede registrar `COMPLETED` desde
`IN_PROGRESS` y volver al orquestador (#82). La autorización sigue limitada al
auditor asignado y a su claim activo; no abre el estado a cualquier auditor.

Un `code-run` aprobado sin rutas entregadas ya puede generar y ejecutar su
Quality Plan cuando su PASS pendiente acredita el mismo candidato vacío (#83).
El plan mantiene las validaciones que impone el riesgo y la aceptación. Un rango
Git vacío sin ese run, PASS, identidad y huella intacta continúa fallando con
`QUALITY-NO-DIFF`.

## 7.1.1

La resolución de findings `DIRECT-CANDIDATE` continúa dentro de una certificación
pendiente tras el PASS del auditor (#81). El auditor que dio ese PASS puede
resolverlos con su claim, evidencia nueva y un retest PASS del candidato corregido,
sin abrir otra ronda ni repetir una Quality Run todavía válida.

`nilo next` guía los prerrequisitos según lo que ya existe: plan, ejecución,
resolución y recibo. El PASS por sí solo no resuelve los findings; si el contenido
auditado cambia, la certificación del PASS deja de valer.

## 7.1.0

Menos pruebas repetidas y menos rondas perdidas: la suite del proyecto corre una
vez por bloque y no una vez por unit, y el runner ve las dependencias externas
como las ve el host. La sesión, `next`, el gate de escritura y la autoridad del
planner siguen la initiative que se trabaja (#75–#80).

- **La regresión corre una vez por bloque.** Hasta ahora, al certificar cada unit
  de código, después de su aceptación corría la suite `unit` entera del
  proyecto, cambiara lo que cambiara. Ahora la exige la certificación de una unit
  cuando ninguna otra unit de su bloque sigue en desarrollo. Mientras otra lo
  está, el plan la difiere (`deferred_categories`, `covered_by: acceptance`) y la
  unit certifica con su aceptación. La última en llegar a auditoría la corre
  sobre un HEAD con el trabajo de todas. Si dos llegan a la vez, la corren las
  dos: puede repetirse, nunca saltarse. Si la suite sale en rojo, el motivo nombra
  el bloque y las units que cubre. Una unit sola en su bloque, fuera de todo árbol
  o que no es de código se certifica como antes.
- **El planner dimensiona las pruebas por lo que cambia (#75).** `test_command`
  prueba sólo lo que la unit cambia. `work:add` y `work:review` avisan, sin
  bloquear, cuando una unit de código sólo escribe pruebas y ninguna otra unit
  abierta de su initiative escribe lo que prueban. `work:review` lo vuelve a mirar
  con el plan completo.
- **Un hermano se monta en su ruta del host (#76).** `--extra-mount ../repo` ya no
  va a `/external/N`: el contenedor lo ve en la misma ruta que el host (en
  Windows, `/c/...`). Un symlink de `node_modules` creado por `file:/ruta`, o una
  config con la ruta absoluta, resuelven como fuera. `configure` rechaza un
  destino que el contenedor ya usa (`DOCKER-EXTRA-MOUNT-DESTINATION-RESERVED`).
  **Ruptura:** una config que nombrara `/external/0` a mano deja de valer.
- **Una dependencia enlazada que el runner no ve es infraestructura (#76, #77).**
  Nilo lee los enlaces de `node_modules` que Node recorre desde la superficie de
  la unit. Un enlace absoluto fuera del proyecto y sin mount es
  `EXTERNAL-MOUNT-REQUIRED`, con su `--extra-mount`. Uno relativo que sale del
  proyecto es `EXTERNAL-LINK-RELATIVE`, porque ningún mount lo resuelve. Una
  auditoría que falla así queda BLOCKED como `INFRASTRUCTURE` y no gasta ronda.
  `execution:doctor` y `quality:doctor` lo dicen antes de auditar.
- **Una repetición se mide por el síntoma (#77).** Cuando el auditor aprueba sus
  checks y la aceptación sale en rojo, el fallo que escribe el arnés lleva en
  `observed` el exit code y la cola de la salida. Antes llevaba sólo el exit code,
  así que dos causas distintas del mismo comando contaban como `REPEATED_FAILURE`.
- **`code:run:try` (#78).** El developer corre la aceptación por el mismo carril
  que la auditoría, con su claim y en su ronda. Obtiene el exit code, la salida y
  los diagnósticos del runner, sin registrar ronda ni certificar nada. Un verde en
  el host (Node 22) ya no llega a auditar como rojo en el runner (Node 20). El
  brief del developer se lo pide antes de entregar.
- **La sesión trabaja una initiative (#79).** `session:start` guarda la
  initiative de su unit o de su `--planning-context`, y `delegation:add` delega
  cualquier unit de ella. Si la unit es de otra, falla con
  `DELEGATION-OUTSIDE-SESSION` y el comando para abrir la sesión que toca.
  `next` toma como foco la initiative de la última sesión del orchestrator: ya no
  ofrece una unit de backlog de otra initiative mientras tenga trabajo en la suya.
  `active.focus` dice de dónde sale el foco y si la unit cae fuera.
- **El gate de escritura mira todos los claims vivos (#80).** Autoriza lo que
  cubre el write-set de cualquier unit reclamada, no sólo el de la que eligió
  `next`. Si la ruta es de una unit delegada que nadie reclamó, responde `deny` con
  el `nilo claim` exacto para el subagente, en vez de preguntar al propietario en
  cada edición.
- **El claim de planificación es el cerrojo de su initiative.** `work:add`,
  `work:place`, `work:amend`, `work:risk`, `work:profile` y `work:plan:write` sólo
  escriben la initiative que cubren el claim y la delegación del planner. Antes, un
  planner con el claim de una initiative podía escribir otra declarando otro
  `--planning-context`, y en `work:add` y `work:plan:write` el contexto no se
  comprobaba. La initiative de una unit sale de su ubicación, y en los comandos de
  una unit `--planning-context` es opcional. **Ruptura:** un planner que crea un
  follow-up en otra initiative necesita el claim de esa initiative.

## 7.0.0

El plan de trabajo tiene un estándar que el código hace cumplir. Los nombres son
de Nilo, cada fase admite un solo tipo de trabajo y el árbol tiene tope. La
statusline dice quién trabaja, dónde y cuánto consume. Es una major: cambian
los flags de `work:add` y `work:plan:write`, el formato de las referencias, los
schemas del árbol y el orden en que `next` elige.

- **Sólo la initiative lleva nombre.** Una initiative nueva se nombra con un
  slug que dice qué es (`creacion-componente-btnSubmint`), único entre activas y
  archivadas sin distinguir mayúsculas. Nilo numera lo demás por initiative
  desde `000`, secuencial en toda la initiative y sin reutilizar un número:
  `P-000/S-001/B-009/U-000`. La referencia de una unit nueva es
  `<initiative>/U-000`, y es la que reciben `claim`, `code:run:*`, `close` y el
  resto. `work:add` ya no acepta `--id`; `work:add` y `work:plan:write` rechazan
  un número que Nilo no asignó. Desaparecen los ids de relleno, el árbol de
  arranque y la rama de recuperación: una unit fuera de todo árbol bloquea
  `work:reconcile` con el comando que la ubica.
- **Cada fase admite un solo tipo de trabajo.** `analisis`, `diseno`,
  `desarrollo`, `verificacion` y `entrega`, cada una con los roles, el `kind` y
  el `deliverable` que admite. Sólo `desarrollo` admite `kind: "code"`, así que
  una fase de diseño no puede tener edición de código. Una unit que su fase no
  admite falla con `PHASE-KIND-MISMATCH`, que nombra la fase donde cabe o cómo
  abrirla. Una unit general declara un rol que su fase admita, y `work:add` exige
  `kind` también fuera del CLI.
- **Cada nivel declara lo suyo y tiene tope.** Una fase nueva declara su tipo, lo
  que produce y cuándo termina (`--phase-kind`, `--phase-deliverable`,
  `--phase-exit-criteria`). Una sesión declara su objetivo (`--session-goal`) y
  un bloque las rutas que cubre (`--block-scope`, repetible); toda unit del
  bloque escribe dentro. En `--from` son campos del nodo nuevo. Topes: 4 units
  por bloque, 3 bloques por sesión, 4 sesiones por fase. Un árbol de 1·1·1·1 es
  válido.
- **Un solo validador del árbol.** `work:add`, `work:place`, `work:amend` (al
  cambiar rol, `kind`, `deliverable` o `write_set`), `work:plan:write`,
  `work:reconcile` y toda lectura del plan usan el mismo validador. Devuelve
  todos los incumplimientos a la vez, así que el mismo árbol da la misma lista en
  todos, y nada se escribe si no cumple.
- **`next` trabaja en orden del árbol.** Primero la initiative por su id y,
  dentro, fase, sesión, bloque y unit por su número. Antes elegía por id de unit.
  `next.active` lleva además la posición (`placement`), el tamaño de la
  initiative (`initiative_size`) y con quién está (`actor_role`).
- **Statusline de dos líneas.** La primera dice quién tiene el trabajo (los
  subagentes vivos, agrupados, o el rol de `next`), la initiative y la ruta de la
  unit. La segunda, la barra de contexto (llena en el umbral del relevo), los
  tokens consumidos por la sesión y sus subagentes, la caché, los límites de 5 h
  y 7 d y el estado del relevo. Lo que no llega se omite. Respeta `NO_COLOR` y
  `COLUMNS`, y se repinta cada 5 s para seguir a los subagentes en background.
  Un hook nuevo en `SubagentStart` mantiene el registro de subagentes vivos.

### Migración

`nilo upgrade --apply` lleva los árboles de 6.x al estándar, con backup y
rollback como siempre:

- **Renumera** fases, sesiones y bloques de cada initiative, activa y archivada,
  en orden del árbol y desde `000`, y numera sus nodos de unit (`U-###`). La tabla
  vieja → nueva va en `tree_renumbering`, en el plan y en el resultado.
- **Conserva** el id de cada unit (`work_item_id`) y de cada initiative. Están en
  grants firmados, waivers, findings y recibos encadenados, y el upgrade no
  reescribe ninguna evidencia: todo sigue verificando.
- **Marca** para reestructurar cada árbol cuyas fases no tienen tipo, porque el
  tipo no se puede adivinar: esas fases quedan `kind: null` y el árbol lleva
  `restructure_required`.

Con un árbol marcado, sus units se siguen trabajando, pero no admite units
nuevas ni reubicaciones. `next` lo lista en `restructure` con lo que le falta,
y el planner lo reescribe entero con `work:plan:write`, con cada fase tipada y
sin la marca. Una unit legada sin `kind` o sin rol no cabe en ninguna fase
tipada: termínala en el árbol legado o abre el trabajo nuevo en otra initiative.
Al terminar, el archivo la saca del árbol activo.

Los agentes con prompts viejos reciben el rechazo con la forma exacta del
comando nuevo.

## 6.0.2

Un `.Nilo` que no está en la raíz de su repositorio Git ya no mide el candidato
contra el repositorio entero. Ahora falla cerrado y dice cómo salir (#74).

- **El síntoma.** Un proyecto en `finance/`, dentro de un repositorio con un
  Harness antiguo en su raíz, fallaba cada ronda de `code:run` por alcance. Había
  más de cien rutas `.harness/**` «fuera de write_paths» aunque la unit cambiaba
  un solo fichero. La unit agotaba sus rondas y quedaba bloqueada sin relación con
  su candidato.
- **La causa.** Nilo mide candidato, alcance y evidencia con las rutas que
  devuelve git. `git status` y `git diff` son relativas a la raíz del repositorio
  y listan el repositorio entero. `init` ya exigía que el proyecto fuera esa raíz;
  el resto de comandos no lo comprobaba. Desde un subdirectorio, los cambios del
  repositorio padre contaban como del candidato, e incluso el fichero de la unit
  salía fuera de alcance con el prefijo del subdirectorio.
- **Ahora.** Toda operación git de Nilo comprueba antes que el proyecto es la
  raíz de su repositorio. Si no lo es, falla con `NILO_REPOSITORY_ROOT_REQUIRED`,
  que nombra la raíz real. Los comandos sin git (`validate`,
  `harness:feedback`) siguen funcionando, y un worktree vinculado también.
- **Qué hacer si te pasa.** Hay dos salidas. Instala Nilo en la raíz del
  repositorio: un monorepo se gobierna con una sola instalación, con cada unit
  acotada a su paquete e imágenes por ámbito con
  `quality:runner:configure --path`. O convierte el subdirectorio en su propio
  repositorio (`git init`).
- **El índice responde siempre en el mismo orden.** `related` y los briefs
  listaban importadores, pruebas y documentos en el orden en que el índice cargó
  cada fichero, que cambia con cada edición. Ahora salen en orden de ruta.

## 6.0.1

Una escritura gobernada de un fichero gestionado ya no deja `validate` avisando
`managed modified` para siempre. El aviso vuelve a significar lo que debe: que
alguien editó a mano un fichero de Nilo (#73).

- **Toda escritura gobernada reestampa su huella.** El manifest fija el sha256 de
  cada fichero gestionado, y sólo algunos comandos lo actualizaban después de
  escribir. `work:reconcile --apply`, el archivado del trabajo `DONE`,
  `quality:runner:configure --apply`, `skills:approve`, `connectors:register`,
  `approve` y `revoke`, `knowledge:fact:publish`, `knowledge:approve`,
  `knowledge:import` y el storage (config e índice) no lo hacían. Ahora todos
  escriben por la misma vía, que reestampa el fichero si es gestionado. Un
  catálogo de ámbito `ECOSYSTEM` se reestampa en el manifest de la autoridad, que
  es su dueño. Una edición a mano sigue saliendo como deriva.
- **`init` y `upgrade` gestionan lo mismo.** Un proyecto recién instalado fijaba
  el hash de `.Nilo/work/index.json`, una vista que se regenera del árbol, y
  avisaba deriva desde su primera unit. `upgrade` ya lo soltaba. `init` tampoco
  registraba `AGENTS.md` ni `CLAUDE.md`, que `upgrade` sí gestionaba. Ahora los
  dos usan las mismas reglas.
- **`agents:sync` deja de tocar el manifest por su cuenta.** Reestampa el adapter
  por la vía común. Ya no registra otros destinos dentro del proyecto ni sube
  la versión del manifest: eso sólo lo hace `upgrade`.
- **Cómo limpiar un aviso que ya tienes.** Un hash viejo no se arregla solo.
  `nilo upgrade --apply` suelta `index.json` del manifest. Para `work-plan.json`,
  `nilo work:reconcile --apply` lo regenera desde el árbol y lo reestampa aunque
  no haya nada que recuperar. Para otro fichero gestionado, repite con esta
  versión el comando que lo escribió. Si el aviso sigue, el fichero se editó a
  mano: revísalo.

## 6.0.0

Nilo mide el contexto real de la sesión, sigue trabajando sin el propietario y
se releva solo al 30 % de la ventana, con la integración de agente activa por
defecto y un MCP más rápido y con más herramientas. Es major: `init` y
`upgrade` pasan a escribir en `.claude/` y la sesión continúa sola.

- **Contexto real, no estimado.** El hook estimaba bytes del transcript / 4
  sobre 200k fijos: el doble de lo real y sin ventanas de 1M (una sesión a medias
  marcaba 128 %). La statusline de Nilo guarda por sesión la ventana y el uso que
  le da Claude Code; `next` mide con eso o, si falta, con el `usage` del último
  turno del transcript, y sin datos dice «sin medir». El veredicto `session`
  declara la fuente (`source`) y la ventana (`window`); `estimated_pct` pasa a
  `used_pct`.
- **Relevo al 20 % y al 30 %.** Prepara al 20 % y releva al 30 % de la ventana
  real. Sin el propietario, la sesión abre una nueva en segundo plano
  (`claude --bg`, mismo modo de permisos) con contexto 0 y el estado de Nilo
  cargado; la relevada, si era un relevo no adoptado, se detiene. Con el
  propietario presente (escribió hace menos de 10 minutos), le pide `/clear`; si
  se va sin hacerlo, un vigilante releva al vencer la presencia. Nunca hay dos
  relevos vivos, y un relevo que no se pudo lanzar sale en `next`
  (`SESSION-RELAY-FAILED`).
- **La sesión sigue sin el propietario.** Al terminar un turno con un paso que no
  es suyo, el hook Stop la hace seguir con ese paso mientras el trabajo avance;
  para con una decisión suya, con trabajo en segundo plano o tras dos turnos sin
  progreso. `nilo agents:autonomy --off` lo desactiva; `--presence-minutes`
  ajusta la presencia.
- **La vuelta del propietario.** `nilo relay:report` resume relevos, units,
  commits, decisiones abiertas y paso actual desde su último mensaje. Un `/clear`
  en su chat detiene el relevo vivo y le trae el parte; escribir en la sesión del
  relevo (`claude attach`) la adopta. `nilo relay:status` y `nilo relay:stop`
  gobiernan la cadena.
- **Integración por defecto, en la configuración local.** Hooks, statusline,
  permisos del flujo, env y el servidor MCP pre-aprobado van a
  `.claude/settings.local.json` (añadido al `.gitignore`); de
  `.claude/settings.json` salen las entradas de Nilo y se conserva lo ajeno. Una
  statusline previa se guarda y `nilo agents:integration --remove` la restaura.
  `init` la instala, `upgrade --apply` la activa y `next` publica
  `AGENT-INTEGRATION-STALE` si falta o es de otra versión. `agents:hooks:sync`
  queda como alias; `--mcp` desaparece.
- **MCP más rápido y compacto.** El índice vive en memoria del servidor y cada
  consulta sólo mira lo modificado y lo no rastreado. Las respuestas son texto
  compacto (`ruta:línea  fragmento`) con el resultado entero en
  `structuredContent`, `outputSchema` y `readOnlyHint`. Herramientas nuevas:
  `symbol`, `read`, `changes`, `write_check` y `context`.
- **Métricas de subagentes.** El hook SubagentStop deja en
  `.Nilo/runtime/metrics/subagents.jsonl` tipo, rol y unit, duración, turnos,
  herramientas, tokens y contexto pico de cada subagente; `nilo
  metrics:subagents` los resume. No limita nada.
- **Cómo actualizar.** En cada proyecto, `nilo upgrade --apply` activa la
  integración. Requiere Claude Code con `claude --bg` y la carpeta de confianza
  para relevar; sin ellos, la sesión no se releva y `next` lo dice.

## 5.23.0

Un `human_gate` ya se puede cumplir: con la decisión registrada del
propietario, ligada a ese gate. Antes, una unit con el gate declarado no tenía
ruta a `DONE` aunque el propietario ya hubiera confirmado (#72).

- **El gate declarado no es el gate pendiente.** `human_gate` lo declara el
  planner: «esta unit necesita una decisión humana antes de cerrar». Nada
  registraba que esa decisión se tomó, así que `close:prepare` rechazaba para
  siempre. La única salida era borrar el gate con `work:amend`, que rechaza una
  unit ya certificada. Ahora `nilo await:owner` sin `--question` plantea el gate
  pendiente, y la decisión que registra `nilo await:owner:resolve` queda ligada a
  él y lo cumple. El gate no se borra: su registro prueba que la unit lo tuvo.
- **Sólo lo cumple la decisión que lo responde.** Una decisión sobre otra
  pregunta no cuenta, tampoco la de un texto del gate que el planner cambió
  después. `await:owner` sin `--question` y sin gate pendiente sigue exigiendo la
  pregunta, y una segunda `await:owner:resolve` sigue fallando.
- **Todo lee el mismo gate pendiente.** `close:prepare` rechaza con
  `CLOSE-HUMAN-GATE-PENDING` y cita el paso siguiente. `next` propone plantear el
  gate y registrar la decisión en vez de un `close:prepare` que iba a fallar.
  `current.json` y el handoff muestran el gate pendiente, y la renovación del
  claim del orchestrator deja de contar un gate ya decidido.
- **Cómo sale una unit atascada.** Una decisión tomada antes de esta versión no
  está ligada al gate. Con el claim del orchestrator: `nilo await:owner --id UNIT
  --claim-id UUID --owner OWNER` y `nilo await:owner:resolve ... --decision TEXT`
  con la confirmación que el propietario ya dio.

## 5.22.1

Lo que otra unit entregó en la misma rama ya no cuenta para el alcance de la
unit, ni en su ronda ni en lo que un run nuevo hereda de uno archivado (#71).

- **Una rama compartida no mezcla candidatos.** Una ronda sin `--base` mide lo
  commiteado desde que se abrió. Si una unit hermana commiteaba o mergeaba en
  esa ventana, sus rutas entraban como entrega de esta unit, y el run siguiente
  las heredaba junto con la base del archivado. Una entrega con un rango
  `--base/--head` limpio fallaba entonces por `forbidden-path` y
  `max-files-changed`. Ahora no cuenta una ruta cuyo contenido es exactamente el
  que otra unit registró como entregado dentro de su write-set. Un run heredado
  con esas rutas se limpia al volver a medirse, sin migración.
- **Sólo cuenta lo que otra unit registró.** Si la unit cambia después una ruta
  que entregó otra, cuenta. Un commit ajeno que ninguna unit de este proyecto
  registró también cuenta, porque no hay evidencia de que sea ajeno. La base
  heredada no cambia: medir desde ella es lo que permite devolver una ruta a su
  base sin que cuente (#65).
- **Cómo sale una unit atascada.** Hay que volver a entregar. Un fallo de alcance
  con presupuesto vuelve al developer, cuya ronda siguiente se mide con la regla
  nueva. Si ya escaló, la vuelta del debugger con `--outcome AUDITING` también se
  vuelve a medir.

## 5.22.0

Una decisión que cambia lo que una unit entrega ya llega a su contrato. El
planner enmienda el contrato de una unit existente con `work:amend`, y `next`
lleva la decisión hasta un ciclo nuevo en vez de repetir el paso genérico del
bloqueo (#70).

- **`work:amend`.** El contrato de una unit (`code_unit`, o aceptación, tests y
  sets en una `kind=general`) sólo se fijaba en `work:add`. Sacar una salida del
  alcance, elegir la lectura de un requisito o ampliar el write-set no tenía
  dónde aplicarse: el run seguía auditando el contrato con que se abrió, el
  debugger no podía cambiarlo y la unit acababa `FAILED` y `BLOCKED`.
  `nilo work:amend --id ID --from FILE --reason TEXT` lo sustituye con la
  autoridad de planner de `work:add` y lo valida igual. `FILE` trae, en código,
  `{"code_unit": ...}`, y el alcance, la aceptación y los tests se derivan de él.
  `contract_amendments` conserva el contrato anterior, qué cambió, quién, por qué
  y el run afectado. Si el run está abierto, se cierra `FAILED` con el evento
  `contract-amend`, y `code:run:start` abre el ciclo con el contrato enmendado,
  heredando la base. Se rechaza, sin escribir nada, en una unit ya certificada o
  cerrada, con un claim vivo de developer, auditor o debugger, o con el mismo
  contrato.
- **`next` lleva la decisión hasta el contrato.** Tras una escalación de alcance
  (`scope-decision`) o de requisito (`planner-or-owner-decision`) con la decisión
  registrada, o con una limitación que el propietario aceptó durante el run, el
  paso es `work:amend`, con los prerrequisitos del planner. La vía del debugger
  queda nombrada por si la decisión mantiene el contrato. Un run `FAILED` ya no
  cae en «Resolver el bloqueo»: el paso es `code:run:start`, y antes
  `work:amend` si su decisión cambia el contrato. Un conflicto de arquitectura
  sigue por el debugger.
- **La limitación aceptada no cierra la unit.** `finding:accept-limitation` no
  cambia: registra que el propietario acepta un defecto del candidato, y `close`
  lo admite. Lo que la unit debe entregar lo dice su contrato. Un
  `DIRECT-CANDIDATE` no se enlaza a otra unit. El trabajo diferido es un
  `RELATED-FOLLOW-UP` con `--target-id`.
- **Cómo sale una unit atascada.** El orchestrator delega al planner, el planner
  enmienda con `work:amend` y `code:run:start` abre el ciclo nuevo. Un finding
  ya aceptado sigue sin bloquear `close`.

## 5.21.1

Un veredicto registrado por fuera del run abierto de una unit ya no la deja en
una fase que el run deshace después (#68, #69). Una sesión ligada a una unit
puede delegar planificación (#67).

- **Con el run abierto, el resultado de un rol va por el run.** Mientras el run
  de código de una unit no ha terminado, su fase la decide el run, y cada
  `claim` la reconcilia con él. `audit:create` desde `AWAITING_AUDIT` y
  `history:record` registraban el resultado y movían la unit sin mover el run.
  Un PASS por la certificación separada con el run en `AUDITING` dejaba la unit
  en `AWAITING_ORCHESTRATOR`, y el claim siguiente la devolvía a
  `AWAITING_AUDIT`. Su recibo quedaba antes del PASS que el run registraba
  después, y `close` no lo aceptaba. `release` no era la causa. Ahora los dos
  comandos se niegan sin escribir nada, con `RUN-OWNS-UNIT-TRANSITION`, y nombran
  el comando que registra ese resultado: `code:run:audit`, `code:run:develop` o
  `code:run:debug`. La certificación separada sigue siendo la salida después del
  PASS de `code:run:audit`, cuando su certificación queda `PENDING`.
- **Una sesión con unit delega al planner.** `session:start` liga la sesión a la
  unit cuando sólo hay una abierta, y desde entonces toda delegación
  `--planning-context` fallaba con «Delegación fuera de la unit de sesión». El
  planner no podía crear la unit destino de un `RELATED-FOLLOW-UP`. La unit de
  sesión sigue acotando qué unit se delega, pero ya no la planificación, y `next`
  propone esa sesión en vez de pedir otra.
- **Cómo salen las units atascadas.** Una unit en `AWAITING_ORCHESTRATOR` con el
  run en `AUDITING` vuelve a `AWAITING_AUDIT` al reclamarla. El auditor la
  reclama y da el veredicto con `code:run:audit`, que firma el recibo.

## 5.21.0

Revertir lo que una unit tocó fuera de su alcance ya no cuenta como violación
de alcance, y un run nuevo retoma el candidato que el anterior no certificó
(#65). El propietario puede atestar la evidencia de un finding que se perdió
antes de 5.20.1 (#66).

- **El alcance se aplica al candidato, no a la ronda.** El write-set dice qué
  puede cambiar la unit, y la verificación miraba sólo el diff de la última
  ronda. Con la ronda anterior ya commiteada, devolver a su base un fichero
  fuera del write-set, que es lo que pide el propio FAIL de alcance, salía como
  violación. Al revés, dejarlo como estaba pasaba, y el Quality Plan certificaba
  ese cambio. Ahora cuenta toda ruta que la unit entregó y ya no está como en la
  base del candidato. El FAIL dice cómo volver a ella
  (`git checkout BASE -- RUTA`). El límite de ficheros también es del candidato
  entero. Lo sucio ajeno al abrir el run y lo que mergean otras units siguen sin
  contar.
- **Un run nuevo sobre otro sin certificar hereda su base.** `code:run:start`
  tomaba como base el HEAD actual, que ya contenía el candidato fallido. Así su
  trabajo quedaba sin certificar, y revertir algo a la base original de la unit
  parecía un cambio. Ahora, si el run anterior no tiene recibo PASS y su base
  sigue en la historia, el run nuevo guarda esa base y lo que se entregó
  (`inherited`). El alcance y el plan del auditor se miden desde ahí. Si hay
  varios runs seguidos sin certificar, también archivados o abiertos con una
  versión anterior, se toma la base del primero. Un run anterior certificado no
  se hereda.
- **`nilo owner:attest-evidence --id UNIT --finding-id F --reason TEXT`.** Lo
  fijado antes de 5.20.1 no tiene copia, y si su contenido se reescribió, el
  finding bloqueaba su unit para siempre. El comando calcula qué evidencia del
  finding ya no se puede recuperar (la del finding, la de su aceptación, la de su
  resolución y el plan y el run del retest). Después pide la passphrase del
  propietario y firma esa lista, ligada al finding. La verificación la da como un
  aviso con la firma, nunca como verificada. Una copia alterada no se atesta, y
  `owner:revoke` retira la atestación. En Claude Code:
  `! nilo owner:attest-evidence …`.
- **Cómo salen las units atascadas.** En #65, el run abierto se midió con la
  regla anterior y su revert sigue contando. Cuando termine (el debugger lo
  cierra con `FAILED`), `code:run:start` hereda la base original de la unit y
  una entrega sin cambios pasa el alcance. En #66, se ejecuta
  `! nilo owner:attest-evidence` para cada finding y después `audit:create`.

## 5.20.2

Una entrega que el developer commitea antes de registrarla ya no sale vacía, y
el auditor puede certificarla (#64).

- **La ronda se mide desde el HEAD con que se abrió.** El prompt del developer
  le pide commitear antes de entregar. Pero `code:run:develop` sin `--base` sólo
  miraba lo que seguía sin commitear, así que la ronda quedaba registrada sin
  rutas y la verificación de alcance pasaba sin medir nada. Ahora cada ronda
  guarda el HEAD con que se abre y cuenta lo commiteado desde ahí más lo que
  siga sin commitear. Una ruta fuera del write-set commiteada antes de entregar
  ya no pasa. Si no se commiteó nada, el diff es el mismo que antes.
- **El plan del candidato parte de ese mismo punto.** La base del plan era el
  HEAD en el momento de la entrega, que ya era el commit del developer, y
  `owner:sign` y la certificación de `code:run:audit` fallaban con «No hay diff
  entre … y HEAD». Ahora la base es el HEAD con que se abrió la primera ronda.
  Una unit atascada así por 5.20.1 se certifica con `nilo next`, sin pasar
  `--base` a mano.
- **Lo que no cambia:** las rondas ya registradas vacías no se vuelven a
  verificar contra el write-set; sólo su certificación mide el candidato real.

## 5.20.1

Una unit de descubrimiento L5 ya no queda atascada esperando una auditoría que
nadie puede hacer (#62). La evidencia que fija un finding sigue valiendo aunque
Nilo reescriba el fichero en su ruta (#63).

- **Sin candidato no se espera auditoría.** Cuando el security-adversary
  terminaba una unit L5 en fase `discovery`, la unit pasaba a `AWAITING_AUDIT`.
  Pero el descubrimiento trabaja sin `write_set` y nunca entrega nada que
  certificar, así que `claim --role auditor` fallaba con
  `CERTIFICATION-NO-CANDIDATE` y ningún comando la sacaba de ahí. Ahora sólo
  lleva a auditoría un rol que entrega el candidato (developer,
  product-designer). El security-adversary devuelve la unit al orchestrator,
  que la cierra sin recibo, como ya permitía `close`.
- **Las units que ya estaban atascadas salen con `next`.** Una unit en
  `AWAITING_AUDIT` sin candidato pasa a `AWAITING_ORCHESTRATOR` al reclamarla, y
  `next` manda el claim del orchestrator. Con candidato, nada cambia.
- **Un finding prueba lo que fijó, no lo que haya ahora en esa ruta.** El finding
  guardaba la ruta y el hash de su evidencia, pero no su contenido. La evidencia
  de `quality:run` se nombra por lo que se ejecutó, no por lo que salió, y otra
  corrida la reescribe en la misma ruta; `quality:plan` regenera el plan de la
  unit. El finding pasaba a parecer manipulado y `audit:create` rechazaba un
  candidato en verde. Ahora `finding:add`, `finding:resolve` y
  `finding:accept-limitation` guardan también una copia del contenido en
  `.Nilo/runtime/finding-evidence/`. La verificación lo recupera del objeto de
  git, de su ruta o de esa copia. Si la ruta cambió y la copia está intacta, sale
  un aviso; si la copia se alteró, es un error.
- **Lo fijado antes de 5.20.1 no tiene copia.** Si su contenido ya se
  sobrescribió, no se puede recuperar, y el error lo dice. Volver a fijar la
  evidencia de esos findings con la firma del propietario queda para otra
  versión.

## 5.20.0

El subagente delegado reclama él mismo su unit. `session:start` avisa cuando el
proveedor no tiene perfil (#61).

- **El `launch_prompt` trae el claim del subagente.** El developer y el auditor
  delegados empezaban a trabajar sin claim, y `code:run:develop` fallaba por
  falta de `--claim-id`. Ahora el `launch_prompt` de una delegación de unit abre
  con el claim exacto (`nilo claim --id UNIT --owner AGENT --role ROL`, con
  `--security-authorization PATH` en una unit L5 activa) y con la identidad con
  la que registra (`--agent-id`, `--delegation-id` y el `claim_id` que devuelve
  el claim).
- **`next` ya no manda al orchestrator reclamar por otro rol.** Hasta ahora
  convivían dos modelos que chocaban: `next` pedía al orchestrator el claim del
  developer o del auditor, y la guía de certificación pedía al propio auditor
  que reclamara. El `claim_id` es la credencial de quien trabaja, y un segundo
  claim del mismo rol se rechaza. Ahora, si no hay delegación, `next` manda
  `delegation:add` del rol. Si la hay, nombra al subagente (`actor`) y el claim
  de su `launch_prompt`, y si el subagente no está en marcha se relanza con ese
  mismo `launch_prompt`. El orchestrator sólo reclama como orchestrator.
- **`code:run:develop` exige que el claim sea de quien entrega**, como ya lo
  exigían `recover`, `audit` y `debug`. Si el orchestrator reclamó con su propio
  id como developer, la ronda se rechaza con `CODE-RUN-ACTOR-CLAIM-MISMATCH`.
  Hay que soltar ese claim y que el subagente reclame con su agent_id.
- **`--provider` nombra la familia, no la superficie.** `claude` vale en Claude
  Code, la app de escritorio o el IDE; `codex`, en cualquier superficie de
  Codex. Un id sin perfil, como `claude-code`, se sigue aceptando para runtimes
  genéricos. Ahora `session:start` lo declara en `blockers` con
  `PROVIDER-WITHOUT-PROFILE`: la sesión queda sin subagentes y los roles sin
  modelo. `DELEGATION-BLOCKED` ofrece reabrir con `--provider claude|codex`. La
  plantilla del adaptador, la ayuda y la documentación nombran los ids.

## 5.19.1

El PASS de una unit L5 `mitigation-retest` ya se puede certificar antes o después
del retest de seguridad. Antes, la unit quedaba en `NO-PATH-TO-DONE` (#60).

- **La firma del auditor sobrevive al retest.** En estas units, el PASS de
  `code:run:audit` lleva a `AWAITING_SECURITY_RETEST`, no al orquestador. La
  certificación que se intenta en el mismo comando fallaba con
  `EXECUTION-CLAIM-ROLE-INVALID`. Cuando el security-adversary registraba el
  retest, nadie podía firmar ya el audit receipt que `close` exige. Ahora la
  ventana de firma vale en los dos estados a los que lleva un PASS. Sólo se
  cierra con una entrega o un veredicto posterior, un recibo emitido o un
  candidato que cambió. El retest no cierra la ventana: el security-adversary
  prueba sin `write_set`.
- **Una unit atascada así sale con `next`.** El auditor que dio el PASS reclama
  con el mismo agent_id, certifica (`quality:plan`, `quality:run`,
  `audit:create`) y el orchestrator cierra con ese recibo. Con el claim del
  auditor todavía vivo en `AWAITING_SECURITY_RETEST`, `next` manda firmar antes
  del retest.
- **Reclamar el retest ya no cambia el estado de la unit.** Antes, el claim del
  security-adversary la pasaba a `IN_PROGRESS`. Con el run ya cerrado, cualquier
  otro intento de claim, aunque se rechazara, la llevaba a
  `AWAITING_ORCHESTRATOR` sin retest, y `next` mandaba `code:run:start`, que
  archiva el run aprobado. Ahora la unit sigue en `AWAITING_SECURITY_RETEST`
  mientras el claim del retest está vivo.

## 5.19.0

El propietario puede eximir con su firma cualquier categoría que exige el Quality
Plan, también si tiene una validación que no puede pasar en el entorno del
candidato (#59).

- **Una validación que el entorno no deja pasar ya no bloquea la unit sin
  salida.** Hasta ahora, `owner:waive` sólo eximía categorías sin validación
  declarada (`WAIVER-CATEGORY-NOT-MISSING`). Pasaba, por ejemplo, con una prueba
  `a11y` que necesita Docker anidado sin red o una `integration` sobre un Postgres
  compartido y contaminado. Para esas categorías sólo había dos salidas: arreglar
  el entorno o quitar la validación de `config.json` para todas las units.
  Ahora `owner:waive` admite toda categoría que el plan exige, falte o no, y la
  firma nombra las validaciones que deja de exigir. Si la categoría no la exige
  el plan, el error es `WAIVER-CATEGORY-NOT-REQUIRED`.
- **`quality:plan` deja de exigir las validaciones de una categoría eximida.**
  Pasan a `recommended` con `trigger: "owner-waiver"` y salen de `commands` y de
  `must_execute`. Si otra validación requerida depende de ellas, siguen corriendo.
  `waived_categories[]` las lista en `validations`. La categoría sigue en
  `required_categories`, y un plan sin ninguna validación requerida sigue sin
  estar READY. La excepción vale sólo para ese candidato, vence y se revoca con
  `owner:revoke`, como en 5.17.0.
- **`audit:create --verdict PASS` sobre una Quality Run fallida explica qué
  falló.** Antes decía sólo `PASS requiere Quality Run auditor exitoso`. Ahora
  nombra cada validación que no pasó (id, categoría, estado y exit) y las
  salidas: `FAIL` con un finding `DIRECT-CANDIDATE`, arreglar el entorno y
  repetir, `BLOCKED`, o `! nilo owner:waive` seguido del `quality:plan` del
  candidato.
- **Un finding aceptado sigue sin eximir.** `finding:accept-limitation` no pide
  la presencia del propietario. Una limitación aceptada no relaja el PASS ni el
  plan.

## 5.18.0

Revisión de causa raíz de los issues cerrados #24–#58. Cinco preguntas del
dominio se respondían en varios módulos, cada uno con su fuente y su regla, y
cada issue corregía uno de ellos mientras el siguiente fallaba en otro. Cada
pregunta tiene ahora un módulo dueño y una prueba que recorre toda la familia
de casos: la sección «Invariantes con un solo dueño» de
`docs/product-architecture.md` los nombra. Al escribir esas pruebas aparecieron
casos que seguían fallando:

- **Un autor del candidato podía reclamarlo como auditor.** `claim --role
  auditor` miraba sólo el último developer del historial, y en el carril
  INFRASTRUCTURE admitía a cualquier auditor. Así, el developer de la ronda 1
  podía auditar la ronda 2, y el developer o el debugger podían auditar su propia
  recuperación. `audit:create` los rechazaba después, y si ese autor había dado
  el PASS, nadie podía firmar el recibo que exige `close`. `claim`, la ventana de
  `audit:create` y su mensaje consultan ahora la misma regla: nadie que haya
  entregado parte del candidato lo certifica (#35, #36, #40, #43).
- **El Quality Plan medía sólo la última ronda (#56).** `owner:sign` tomaba la
  base de la última ronda del developer, y la certificación de `code:run:audit`,
  la de la entrega que juzgó el PASS. Con la ronda anterior ya commiteada, una
  ronda sin cambios no tenía diff y la firma quedaba en `PLAN-FAILED`; #56 sólo
  se había cubierto cuando el plan ya estaba persistido. Una ronda con cambios se
  planificaba y certificaba sola. Ahora el plan mide el candidato entero, desde
  el HEAD sobre el que se entregó la primera ronda del run. Un recibo anterior,
  con el plan de la última ronda, sigue verificando y `quality:plan` no lo
  reescribe (#55).
- **La copia efímera seguía sin poder borrarse con imágenes alpine (#53).** El
  contenedor de reclamo hacía `chmod -R a+rwX` sobre la raíz de la copia, que
  pertenece al usuario del host. `chmod` de busybox abandona el recorrido al
  fallar en ella, así que lo creado por el contenedor quedaba en el host. Ahora
  abre sólo los hijos, sin seguir enlaces.
- **`execution:plan --network-allowlist` se rechazaba (#32).** La ayuda y el
  README lo documentan, y el parser sólo aceptaba `--network-allow`. Ahora acepta
  los dos. La causa era que los contratos de uso leían sólo la primera línea de
  cada comando; la sintaxis sigue en las líneas de continuación. Por la misma
  razón, `--apply` de `execution:approve` y `--skill-decision`/`--skill-reason`
  de `delegation:add` no contaban como obligatorios. `next` emitía para el hueco
  de calidad (#39) un `delegation:add` sin `--skill-decision`, que fallaba al
  ejecutarlo; ya lo lleva.

Cambios de contrato:

- **Cada validación del Quality Plan dice dónde corre.** `quality:plan` escribe
  `resolved_cwd` en cada validación, y `service_resolved_cwd` si arranca un
  servicio. `quality:approve` ejecuta ahí, tras comprobar que existe y no sale
  del proyecto. La regla es la de 5.17.1 y da el mismo cwd y el mismo hash de
  operación para cada forma de comando. Un plan anterior se aprueba con esa
  regla. Un `cwd` declarado que no existe se rechaza al construir el plan
  (`QUALITY-VALIDATION-CWD-INVALID`), no al aprobar.
- **La ayuda documenta los flags que el parser ya aceptaba**:
  - `--human-gate` en `work:add`;
  - `--reason`, `--evidence`, `--tokens` y `--cost` en `history:record`;
  - `--observed-at` en `storage:submit`;
  - `--env-allow` en `execution:plan`;
  - `--supports-subagents` en `session:start`.

  El perfil de ejecución de `work:add` va entre corchetes: sólo lo exige
  `kind=code`.
- **`checkCliCommand` valida contra toda la sintaxis de cada comando.** Un
  comando sin un flag obligatorio de una línea de continuación ya no pasa.

Pruebas nuevas: `certification-matrix`, `candidate-plan-matrix`,
`validation-cwd`, `cli-surface` y `docker-integration`. La última usa Docker
real con un `runner.user` no-root y se salta con el motivo cuando no hay Docker.
Durante el desarrollo corrió en verde en Windows con Docker Desktop y en un
host Linux dentro de un contenedor, donde además falló al quitar cada arreglo
de #47, #48 y #53. En el `npm run check` de la release se saltó porque no había
Docker. Sólo en Linux discriminan los permisos: Docker Desktop presenta los
binds como 0777.

## 5.17.1

Una validación que ya nombra su scope corre desde la raíz, y `owner:sign` no
mide commits ajenos al candidato. Viene de la issue #58 y de un comentario
posterior al cierre de #56.

- **El cwd no duplica la ruta del scope (#58).** Una validación con scope
  `apps/x` y comando `npm --prefix apps/x test` o `node apps/x/e2e/run.mjs`
  corría desde `apps/x`, así que la ruta se resolvía dos veces
  (`apps/x/apps/x`) y todas fallaban con `ENOENT` en milisegundos, en local y en
  Docker. Ahora los flags de directorio del script runner (`--prefix`, `-C`,
  `--dir`, `--cwd`) cuentan como los de workspace, y un comando cuyos
  argumentos nombran el scope corre desde la raíz. Un `cwd` declarado sigue
  mandando, y los comandos que no nombran el scope no cambian. Cambia el hash de
  esas validaciones, que antes no podían pasar.
- **Commits de otra unit encima del candidato (#56).** Si una unit hermana
  mergeaba después del candidato, `owner:sign` reconstruía el Quality Plan desde
  la base del run hasta HEAD, y el diff eran los ficheros de la hermana. Ahora,
  si todo lo commiteado desde el `head` del plan persistido cae fuera del
  `write_set`, la firma devuelve `quality_plan_status: CANDIDATE-NOT-HEAD` con
  `candidate_head`, no toca el plan y la `note` da los pasos: aislar el
  candidato con `candidate:isolate --head SHA --apply`, generar allí el plan con
  su base y firmar con `--project` sobre esa ruta. Nilo no firma un plan cuyo
  `head` no es el árbol en disco: `quality:run` y la auditoría ejecutan sobre
  ese árbol.

## 5.17.0

Una categoría obligatoria del Quality Plan sólo se exime con la firma del
propietario. Viene de la issue #57. El plan exigía `integration` a una unit de
riesgo derivado `high` cuyo módulo no hace llamadas de red. El agente aceptó
un finding con `finding:accept-limitation --approved-by orchestrator`, y el
plan siguió en `CONFIGURATION_REQUIRED`. No había ninguna vía para decir que la
categoría no aplicaba, y la que se intentó no puede serlo:
`finding:accept-limitation` acepta cualquier aprobador y no pide presencia
humana, así que un agente se eximiría de sus propias pruebas.

- **`nilo owner:waive --id UNIT --category CAT --reason TEXT`.** Pide la
  passphrase del propietario por terminal, después de decir qué exime, y firma
  una excepción ligada a la unit, la categoría y el candidato exacto del Quality
  Plan persistido. El plan tiene que estar en `CONFIGURATION_REQUIRED` y
  faltarle esa categoría. Vence en 7 días por defecto (`--expires-in`, 30 como
  máximo) y se revoca con `owner:revoke --grant-id`. No es un permiso de
  ejecución: vive en `.Nilo/runtime/quality/waivers/`, fuera de los grants. En
  Claude Code: `! nilo owner:waive …`.
- **`quality:plan` la aplica y la declara.** Una categoría con una excepción
  válida deja de estar en `missing_required_categories`, sigue en
  `required_categories` y aparece en `waived_categories` con su id, firmante,
  motivo y vencimiento. Una ronda posterior no la hereda. Las categorías
  eximidas no sustituyen a una validación: el plan necesita al menos una
  requerida que ejecutar. Sin excepciones, el plan no cambia.
- **La remediación ofrece la vía.** Cada categoría que falta trae `waive_with`.
  Una excepción firmada que no se aplicó (otro candidato, vencida o revocada)
  aparece como `waiver_rejected`, con su motivo. El error
  `QUALITY-CONFIGURATION-REQUIRED` lo imprime y aclara que
  `finding:accept-limitation` no exime categorías.

## 5.16.2

`owner:sign` cubre el Quality Plan del candidato aunque la ronda no cambiara
archivos, y dice por qué cuando no puede. Viene de la issue #56. El candidato ya
estaba commiteado al abrir el run, y el developer entregó una ronda de sólo
confirmación. El run registró HEAD como base, `owner:sign` reconstruyó el plan
sin diff, el error se perdió y la firma cubrió sólo la aceptación. Después
`quality:run` falló con `GRANT-OPERATION-MISMATCH`, y volver a firmar daba lo
mismo.

- **La firma usa el plan que se va a ejecutar.** Si el Quality Plan persistido
  está READY y mide el candidato actual, `owner:sign` firma sus validaciones en
  lugar de reconstruirlo. Tras una ronda sin cambios basta con generar el plan
  con la base real (`nilo quality:plan --id UNIT --base SHA`) y firmar. Nilo no
  deduce esa base desde el commit padre: el candidato puede abarcar varios
  commits y el padre puede traer cambios ajenos.
- **La salida dice la causa.** Si la firma no cubre las validaciones,
  `quality_plan_status` dice por qué: `CANDIDATE-UNCOMMITTED`, `BASE-UNKNOWN`,
  `PLAN-FAILED` (con `quality_plan_error`) o el estado del plan. La `note` da el
  remedio de esa causa en lugar de pedir siempre commitear el candidato.
  `UNAVAILABLE` ya no aparece.

## 5.16.1

Un plan de calidad ya certificado no se reescribe, y un recibo roto por el plan
se vuelve a firmar. Viene de la issue #55. `code:run:audit` certificó un PASS
con el runner aislado, y el recibo fijó el sha256 del Quality Plan. Después, el
orchestrator volvió a correr `quality:plan` sobre el mismo candidato y
sobrescribió el fichero con otro contenido. `close:prepare` y `audit:verify`
rechazaron el recibo (`quality plan ausente o modificado`), y ningún comando
permitía emitir otro.

- **`quality:plan` respeta el plan fijado.** Si un recibo PASS fija el plan
  actual y el candidato es el mismo, con la misma base devuelve ese plan sin
  tocarlo y lo indica con `pinned_by`. Con otra base rechaza con
  `QUALITY-PLAN-PINNED` y nombra el recibo y el `close:prepare`. Si el candidato
  cambió, el recibo ya no vale y el plan se escribe como antes. El plan no se
  vuelve reproducible: el presupuesto y la evidencia reutilizable reflejan el
  estado al planificar, y el recibo certifica ese estado.
- **Un recibo con el plan cambiado se vuelve a firmar.** Un recibo cuyo plan
  ya no tiene el sha256 fijado no cuenta como emitido. La ventana de
  certificación vuelve a abrirse con sus mismas condiciones: sólo para el
  auditor que dio el PASS, sólo con PASS y sólo si el candidato no cambió. Ese
  auditor reclama, corre `quality:plan`, `quality:run` y `audit:create` con un
  `run-id` nuevo, y la unit cierra con el recibo nuevo.
- **`close:prepare` nombra la salida.** Si un recibo no verifica,
  `close:prepare` añade el paso que publica `nilo next`. `audit:verify` dice qué
  plan cambió.

## 5.16.0

Un proyecto con units en dos lenguajes corre cada una en la imagen de su ámbito.
Viene de la issue #54. El runner Docker tenía una sola imagen por proyecto. En
un monorepo con `rrhh-web` (Node) y `rrhh-service` (Python), la imagen era
`node:20-slim`. Las units Python salían con `exit 127, exec: python3: executable
file not found`, y la única salida era firmar cada una sin runner.

- **Una imagen por directorio.** `nilo quality:runner:configure --image
  python:3.12-slim --path rrhh-service --apply` la fija por digest, como la del
  proyecto, y la guarda en `execution.runners.docker.scoped_images`. La imagen
  del proyecto no cambia. Hace falta haberla registrado antes.
- **Cada unit elige por su `write_set`.** Si todas sus rutas caen bajo un
  ámbito, corre en la imagen de ese ámbito (con ámbitos anidados, gana el más
  largo). Si no, corre en la del proyecto. La invocación, la verificación local
  de la imagen, el reclamo de la copia efímera y el recibo usan esa imagen. El
  recibo añade `image_scope`. Usuario, límites, mounts y scratch son los mismos
  para todas.
- **La recuperación nombra el ámbito.** Si falta la imagen de un ámbito,
  `DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` lo dice y propone
  `quality:runner:repair --path RUTA --apply`, que la descarga sin tocar la
  configuración.
- **`configure` pregunta a la imagen correcta.** El aviso de executables
  ausentes comprueba cada unit contra la imagen que va a usar, y nombra esa
  imagen.
- **El diagnóstico no pisa la imagen del proyecto.** Los comandos que propone
  para una unit con imagen de ámbito llevan su `--path`. Sin `--path`,
  registrar un scratch habría reemplazado la imagen del proyecto. Ante un
  intérprete ausente, si el `write_set` de la unit está en un solo directorio,
  el diagnóstico ofrece darle a ese directorio su propia imagen.

Sin `scoped_images`, todo funciona como antes.

## 5.15.2

La copia efímera se borra aunque el contenedor haya escrito como otro uid.
Viene de la issue #53. Con `--extra-mount RUTA:ephemeral` y el runner como
`65534:65534`, `vite build` creaba `dist/assets/` dentro de la copia con ese uid
y modo 755. Al terminar, el host (el propietario, no root) no podía borrarlo:
`EACCES: permission denied, unlink`. La limpieza lanzaba ese error en lugar del
resultado, y `code:run:audit` abortaba sin registrar la ronda, en cada intento.

- **El contenedor devuelve los permisos.** Si el host no puede borrar la copia
  (`EACCES`/`EPERM`), Nilo lanza un contenedor con la misma imagen y el mismo
  `runner.user`, sin red, `--read-only`, sin capabilities y con
  `no-new-privileges`. Sólo monta la copia y le aplica `chmod -R a+rwX`; después
  el host la borra. El proyecto no se monta.
- **La ronda no se pierde por la limpieza.** Si la copia sigue sin poder
  borrarse (una imagen sin `sh`, Docker caído), el resultado del contenedor se
  conserva y `enforcement.ephemeral_cleanup` dice `LEFT_BEHIND`, la ruta, el
  error y los comandos que la quitan. La copia está fuera del proyecto, bajo un
  directorio temporal 0700. Si la ejecución falló, se ve su error, no el de la
  limpieza.

No hace falta limpiar a mano entre intentos ni cambiar `runner.user`.

## 5.15.1

Un cierre sin audit receipt nombra por qué falta y el paso que lo consigue.
Viene de la issue #52. `code:run:audit` dio PASS a una unit de código, pero la
certificación automática no emitió el recibo y quedó `PENDING`. Cuando el
orchestrator reclamó la unit, `close:prepare` sólo decía
`Riesgo low requiere audit receipt PASS`. `audit:create` sólo decía
`no espera auditoria`. La unit parecía no tener ruta a DONE, pero sí la tenía:
el recibo lo firma el auditor que dio el PASS, con su claim.

- **`close:prepare` dice qué hacer.** Sin el recibo exigido, rechaza con
  `CLOSE-AUDIT-RECEIPT-REQUIRED` (clase gate) y cita el mismo paso que publica
  `nilo next`, con el claim id real. Con el claim del orchestrator vivo, el paso
  es soltarlo y que el auditor del PASS vuelva a reclamar como auditor. Si el
  recibo ya existe, el paso es repetir con `--audit-receipt PATH`. Con
  `--json-errors`, `fix` trae el primer comando.
- **Se ve por qué quedó `PENDING`.** El paso de soltar el claim o de volver a
  reclamar incluye ahora el motivo que `code:run:audit` guardó al intentar
  certificar (por ejemplo, `CERTIFICATION-CANDIDATE-UNCOMMITTED`), también en
  `nilo next`.
- **`audit:create` dice por qué la ventana está cerrada.** El mensaje conserva
  `no espera auditoria` y añade el motivo: la firma es de otro auditor, falta un
  claim vivo de auditor, el recibo ya existe o el candidato cambió. También
  añade el paso siguiente.
- **Guía de cierre.** `closing` manda seguir el paso de
  `CLOSE-AUDIT-RECEIPT-REQUIRED` y aclara que el orchestrator no firma el recibo.

No cambia ninguna regla: el recibo sigue siendo obligatorio y sólo lo firma el
auditor que dio el PASS.

## 5.15.0

La imagen pineada que desaparece del host se recupera con un comando del
propietario. Viene de la issue #51: una limpieza de Docker del host
(`docker image prune`) borró la imagen del runner, fijada por digest. Desde
entonces `code:run:audit` y `quality:run` fallaban con
`DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` a secas. La única salida visible era que
el propietario firmara cada unit sin runner.

- **`nilo quality:runner:repair [--apply]`.** Vuelve a descargar la misma
  referencia `REPO@sha256:DIGEST` que el runner ya tiene registrada. El digest
  identifica el manifest, así que lo descargado es exactamente lo registrado.
  No escribe la configuración ni cambia la imagen. Si la imagen ya está en el
  host, lo dice y no descarga. Sin `--apply` muestra el `docker pull` exacto.
  Es un gate del propietario porque sale a la red: se aprueba una vez por
  descarga, no por unit. El `docker pull` recibe las variables del cliente
  Docker (`HOME`, `DOCKER_CONFIG`, `DOCKER_HOST`…), así que un registro privado
  usa las credenciales del propietario. El contenedor de la auditoría no recibe
  nada nuevo.
- **Un image id de build local no se descarga.** Una referencia `sha256:…` sin
  repo sólo existe en la máquina que la construyó. `repair` la rechaza con
  `DOCKER-IMAGE-NOT-PULLABLE` y explica que se reconstruye y se registra con
  `quality:runner:configure`.
- **El error nombra la imagen y la salida.**
  `DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` conserva el código como prefijo.
  Ahora dice qué imagen falta, que no es un fallo del candidato y cómo se
  recupera: `repair` con un digest de repo, reconstruir y registrar con un image
  id local. Con `--json-errors`, `fix` trae `nilo quality:runner:repair --apply`.
- **Guía y documentos.** La guía `no-isolation` le dice al orchestrator que
  pida `repair` al propietario y repita el comando, en vez de convertirlo en
  una firma sin runner por unit. El README y la arquitectura lo documentan.

Nilo no descarga la imagen solo al auditar: salir a la red sigue siendo una
decisión del propietario.

## 5.14.5

La sesión principal es el orchestrator de principio a fin: delega sin pedir
permiso e informa lo justo. Viene de un uso real en Claude Code. Ante "trabaja
en la unit pendiente", la sesión se paró con `DELEGATION-BLOCKED` porque
`session:start` había registrado `supports_subagents: false`. Después pidió
permiso al propietario para usar `Agent`, en un bloque largo con jerga de Nilo.

- **La sesión principal es el orchestrator, y un subagente lo sabe.**
  `CLAUDE.md`/`AGENTS.md` y el adaptador global decían "Empiezas como
  orchestrator". Eso se podía leer como una fase o como "lanza un agente
  orchestrator". Además, Claude Code y Codex cargan ese archivo también en
  los subagentes, así que un developer delegado leía "no implementes
  producto". Ahora el adaptador dice "Eres el `orchestrator` de esta sesión,
  de principio a fin" y abre con una línea: si la instrucción empieza con
  `Eres el <rol> de la unit`, quien la recibe ignora el archivo. `upgrade` la
  lleva a los proyectos ya montados.
- **`launch_prompt`.** `delegation:add` devuelve la instrucción exacta del
  subagente. Empieza con esa misma marca y nombra `.Nilo/prompts/<rol>.md`, el
  `brief_command` y el objetivo. `nilo brief` añade `role_prompt`. La salida
  compacta conserva `launch_prompt` y deja de repetir `brief_command`, `model`
  y `thinking`, que ya van en él y en `launch_contract`.
- **`supports_subagents` se deriva del proveedor.** `claude` y `codex` tienen
  lanzador y declaran subagentes por defecto. `--without-subagents` lo niega
  cuando el runtime no expone `Agent`/`spawn_agent`. `generic` sigue
  necesitando `--supports-subagents`. Pasar los dos flags a la vez se rechaza.
  Las sesiones ya escritas conservan su valor.
- **`DELEGATION-BLOCKED` trae la salida.** Si el proveedor tiene lanzador, el
  error explica cómo reabrir la sesión, trae el `session:start` exacto en
  `fix` y dice que no es una decisión del propietario. Su código estable es
  `DELEGATION-BLOCKED`.
- **Delegar no se consulta.** El prompt del orchestrator dice que delegar es su
  trabajo y que nunca pide permiso para hacerlo. Al propietario le informa en
  pocas líneas qué unit, a quién delegó y el resultado o el bloqueo real, sin
  comandos, códigos ni mecánica de Nilo. La sección de decisiones del
  adaptador, que repetía el protocolo que ya lleva cada prompt de rol, queda
  en una frase.

## 5.14.4

Resuelve #50: un `test_command` que necesita Docker real (por ejemplo, un e2e
que lanza `docker compose`) no tenía una salida clara del runner aislado.

- **Un subproceso que el runner no trae ya no cuenta como fallo del candidato
  (#50).** Un test que lanzaba `docker` dentro del runner moría con
  `spawn docker ENOENT`. No había diagnóstico, así que el fallo gastaba las
  rondas y se escalaba al debugger. Ahora `spawn <exe> ENOENT` de un
  executable del sistema produce `RUNNER-SUBPROCESS-MISSING` y bloquea como
  `INFRASTRUCTURE`. Si es un runtime de contenedores (`docker`,
  `docker-compose`, `podman`, `nerdctl`), la recomendación es firmar la
  ejecución fuera del runner. Para cualquier otro executable, es registrar
  una imagen que lo incluya. Un script del candidato que no existe sigue
  siendo un fallo del candidato.
- **La vía para una sola unit tiene nombre.** El runner aislado no da acceso a
  ningún daemon de contenedores, y montar su socket daría control del host a
  todas las auditorías del proyecto. Para certificar sólo ese candidato, el
  propietario firma `! nilo owner:sign --id UNIT --without-runner`. La firma
  queda ligada al candidato y al claim vivo, caduca, y la ejecución queda
  `UNVERIFIED`. `code:run:audit` la usa sin flags adicionales.
- `execution:approve --execution-class sensitive` sin conector ahora explica
  que `operational` y `sensitive` son para operaciones sobre un conector
  declarado, y nombra la vía local.
- `owner:sign` sin `--without-runner` en un proyecto con Docker habilitado
  añade `runner_note`: el runner aislado sigue mandando y esa firma no se usa
  mientras conceda el carril aislado.

## 5.14.3

Resuelve #49, un seguimiento de #47 y #48.

- **Un `EACCES` en el runner aislado ya no se cuenta como fallo del candidato
  (#49).** El diagnóstico del runner sólo reconocía `EROFS`. Si una
  herramienta moría con `EACCES` porque el `runner.user` no-root no podía
  escribir (por ejemplo, Vitest al guardar su caché en
  `node_modules/.vite/vitest` después de pasar todos los tests), no había
  diagnóstico: la auditoría se clasificaba `LOCAL_IMPLEMENTATION` y el
  candidato perdía una ronda. Ahora ese error produce
  `RUNNER-PERMISSION-DENIED` y bloquea como `INFRASTRUCTURE`, igual que
  `RUNNER-READ-ONLY-PATH`. Las rutas relativas se resuelven contra el cwd del
  contenedor, y si la ruta ya está en un scratch o en una copia efímera
  montados, el remedio ya no propone declararlos otra vez.
- El tmpfs de `node_modules/.vite` que pedía #49 ya se publicó en 5.14.2:
  `mode=1777` se aplica a todas las cachés automáticas. Quien use 5.14.1 debe
  actualizar.

## 5.14.2

Resuelve #48, un seguimiento de #45 y #47.

- **Las cachés automáticas son escribibles por el usuario del runner (#48).**
  El tmpfs que Nilo monta en `node_modules/.vite-temp`, `.vite`, `.vitest`,
  `.cache` y en cada ruta de `--scratch` no llevaba modo. Si el directorio ya
  existía en el host, Docker le daba su modo (`0755`, dueño root dentro del
  contenedor) y el contenedor, que corre como `runner.user` (65534 por
  defecto), fallaba con `EACCES`, así que Vite no podía empaquetar su config.
  Ahora esos tmpfs se montan con `mode=1777`, como `/tmp`. No hace falta
  declarar `--extra-mount RUTA:ephemeral` ni cambiar `runner.user`.

## 5.14.1

Resuelve #46 y #47, dos seguimientos de 5.14.0.

- **El cierre ve el candidato del code-run (#46).** `close:prepare` decidía si
  la unit era auditable mirando sólo el historial. Si ese historial había
  perdido el evento `developer` (#43), eximía la unit y descartaba en silencio
  el `--audit-receipt` PASS que `audit:create` ya sabía emitir desde el
  code-run. Ahora `audit:create`, el cierre, `next`, `work:list` y el feedback
  comparten un único lector: hay candidato si hay un evento de rol candidato en
  el historial o una entrega en el code-run. Además, un `--audit-receipt`
  pasado explícitamente se verifica y se adjunta siempre; si es inválido, el
  cierre falla con el motivo.
- **La copia efímera es escribible por el usuario del runner (#47).**
  `--extra-mount RUTA:ephemeral` copiaba conservando el dueño y el modo del
  host, y el contenedor, que corre como `runner.user` (65534 por defecto), no
  podía escribir: Vite fallaba con `EACCES`. Tras copiar, Nilo da `a+rwX` a la
  copia sin seguir enlaces simbólicos. La copia sigue bajo un `mkdtemp` con
  modo `0700` y se borra al terminar. No hace falta cambiar `runner.user`.

## 5.14.0

El runner Docker ya puede certificar proyectos reales. Resuelve los issues #42,
#43, #44 y #45.

- **El executable declarado es el entrypoint.** Antes iba tras la imagen y su
  `ENTRYPOINT` lo reinterpretaba: `node:*` convertía `bun run test` en
  `node bun run test` (#44). Ahora Docker ejecuta lo que declara la unit o
  responde `executable file not found`. El recibo lo dice con
  `entrypoint_overridden`. Las imágenes que preparaban el entorno en su
  entrypoint ya no lo ejecutan.
- **Cachés escribibles sin abrir el host.** Cada `node_modules` de la raíz, del
  `cwd` y del `--prefix` recibe un tmpfs vacío y descartable en `.vite-temp`,
  `.vite`, `.vitest` y `.cache`. `quality:runner:configure --scratch RUTA` añade
  otros. El punto de montaje sólo se crea en el host si Git lo ignora.
- **Copias efímeras.** `--extra-mount RUTA:ephemeral` (o `.:ephemeral`) copia
  ese directorio del candidato fuera del proyecto, sin `node_modules`, `.git`
  ni `.Nilo`, que se montan del original en sólo lectura. La copia se monta
  read-write y se borra al terminar, también si la ejecución falla. Es el caso
  de Vite 4, que escribe junto a su config (#42).
- **Mounts internos en su ruta.** Un `extra_mounts` dentro del proyecto
  aterriza en `/workspace/<ruta>` y ya no en `/external/N`. Uno read-write
  dentro del proyecto se rechaza con
  `DOCKER-EXTRA-MOUNT-INSIDE-WORKSPACE-WRITABLE`: abriría el candidato del host.
  `workspace_read_only: false` no se ofrece por la misma razón (#45).
  `configure` ahora suma los mounts y los scratch a los ya configurados, en vez
  de reemplazarlos.
- **Capacidades de la invocación real.** Se calculan sobre todos los mounts,
  no sólo el primero. El recibo informa `workspace_read_only`, `scratch_paths`
  y `ephemeral_paths` reales. Si el candidato cambia en el host durante la
  ejecución, falla cerrado con `DOCKER-RUN-MUTATED-CANDIDATE`.
- **Infraestructura sin gastar rondas.** Un exit 127 con
  `executable file not found` o un `EROFS` literal bloquean como
  INFRASTRUCTURE sin consumir ronda ni escalar al debugger. La escalación y
  `next` dan el comando exacto de `quality:runner:configure`.
  `quality:runner:configure` también pregunta a la imagen, aislada, si trae los
  executables de las units activas, y avisa con sus IDs.
- **Firma fuera del runner.** `owner:sign --without-runner` firma que un
  candidato corra fuera del runner aunque Docker esté habilitado. Antes la
  firma era inalcanzable en ese caso (#42). El campo va dentro de la firma y no
  aplica a otro candidato.
- **Evento del developer en la transacción del run.** `code:run:develop` lo
  escribe ahí y con el mismo claim que verificó la ronda. Un claim tomado de
  nuevo por otro owner dejaba el run en AUDITING sin ese evento, y
  `audit:create` no podía certificar (#43). `audit:create` toma ahora la
  ejecución candidata del code-run, que recupera las units ya afectadas.

El feedback va sólo por issue. `harness:feedback` redacta el informe y abre el
issue en el tracker de Nilo en un solo paso. No guarda nada en el proyecto; si
`gh` falla, no queda nada a medias. `harness:feedback:publish` desaparece, y
`upgrade` lista los borradores antiguos y sólo los retira con `--apply`. Lo que
sigue a un informe se comenta en su issue, en ambos sentidos, con
`harness:feedback:comment`, `harness:feedback:show` (respuestas del mantenedor,
marcadas como no confiables) y `harness:feedback:list`. El hook de Claude
redirige a esos comandos cualquier issue o comentario abierto a mano con `gh`
contra el tracker. El redactor compartido reconoce ahora tokens sueltos con
formato conocido (GitHub, AWS, Slack y claves `sk-`).

Se verificó con Docker real (29.8, `node:22-alpine`, Windows). Una escritura en
`node_modules/.vite-temp` fallaba y ahora pasa, y la escritura junto a la
config de un paquete pasa con `:ephemeral`, con el host intacto y sin copias
residuales. Un `bun` ausente sale con exit 127 y se diagnostica. En Docker
Desktop, un `mkdir` sobre el bind de sólo lectura da `ENOENT` en vez de
`EROFS`, así que ese síntoma sólo se clasifica como infraestructura en Linux,
donde se reportó.

## 5.13.0

Cada agente recibe sólo lo que necesita, en el momento en que lo necesita. El
hook de contexto ya no reinyecta el estado en cada turno: guarda por sesión una
huella del `next` compacto y, si no cambió, inyecta una línea; al abrir sesión,
tras `/clear` y antes de compactar lo entrega completo, y ante cualquier fallo
de su caché también. `next --compact` (o `NILO_AGENT=1`, que ahora exportan los
hooks) es JSON de una línea sin ruta absoluta ni textos fijos, y los comandos
del ciclo devuelven en ese modo sólo identificadores, rutas y resultado, con
`ref` al documento completo: `delegation:add` baja más de un 60% y
`code:run:show` más de un 70%, y una prueba recorre el ciclo entero hasta DONE
usando sólo la salida compacta. Sin la variable, la salida no cambia; `--full`
la restaura.

El adaptador `CLAUDE.md`/`AGENTS.md` pasa de 8,1 KB a 1,6 KB, y los prompts de
orchestrator y auditor quedan en su núcleo (3,0 y 1,2 KB). El procedimiento de
cada momento del ciclo vive en guías bajo `.Nilo/guides` —certificación, relevo
del claim, cierre, depuración, lanzamiento de subagentes, feedback del arnés,
dónde guardar el conocimiento, falta de aislamiento, espera del propietario y
hueco de calidad—: `next` nombra la que el paso necesita y `nilo guide TEMA` la
imprime. Adaptador más prompt, el orchestrator arranca con 6,1 KB en vez de
21,4 KB. `roles:doctor` exige las guías y `upgrade` las instala, junto con el
adaptador y los prompts nuevos, con su preview. `nilo brief --role ROL --id UNIT`
da a developer, auditor, debugger, planner y architect lo que necesitan de la
unit, acotado por presupuesto, sin contenido de ficheros ni rutas fuera de su
alcance; `code:run:brief` sigue como alias del de developer y `delegation:add`
devuelve `brief_command`. Una tabla única de presupuestos, verificada por
prueba, fija el techo de cada pieza.

`nilo index` construye un índice derivado del proyecto en `.Nilo/runtime/index`:
definiciones con su rango, imports resueltos a rutas del repo, encabezados,
scripts y el mapa prueba↔fuente para JS/TS, Python, Go, Rust, Java, C#, PHP,
Ruby y Markdown, sin dependencias ni ejecutar nada, excluyendo `.Nilo`, lo
ignorado, binarios y sensibles, y sin guardar contenido. `nilo find`, `outline`,
`related` y `where` responden `ruta:línea` con la edad del índice, y toda
consulta refresca antes lo que cambió. Con índice, la lectura priorizada del
developer pone primero lo que rodea a lo que escribe (fijada al abrir la ronda)
y `code:unit:validate` avisa de rutas inexistentes, radio de impacto y
aceptaciones que no ejecutan las pruebas relacionadas. `agents:hooks:sync`
añade un hook que refresca el fichero editado y autoriza las consultas, que son
de sólo lectura. `nilo mcp` sirve por stdio esas lecturas como herramientas MCP
tipadas, sin mutaciones, y `agents:hooks:sync --mcp` lo registra en `.mcp.json`.

Rendimiento medido en la máquina de desarrollo (Windows, 10.000 ficheros
commiteados): construcción del índice 1,8 s (objetivo 15 s), refresco tras
editar un fichero 118 ms (objetivo 300 ms), comprobación sin cambios 102 ms y
`find` con refresco incluido 112 ms (objetivo 150 ms). El índice es JSONL con
una cabecera aparte: sólo se reescribe cuando algo cambia, y con git un fichero
limpio cuyo blob coincide no necesita ni un `stat`.

## 5.12.0

El propietario tiene ahora un perfil en dos niveles: `~/.nilo/OWNER.md` (o
`NILO_HOME`) con su identidad, cuentas Git, clave pública de firma y valores por
defecto, y `.Nilo/OWNER.md`, que se commitea con su alias, la cuenta del repo y
las aprobaciones permanentes, sin correos ni claves. Sólo `owner:set` lo
escribe y queda fuera del auto-allow de los hooks; el write-gate de Claude
deniega editarlo, y Nilo registra el hash de cada frontmatter: una edición a mano
lo deja en `OWNER-PROFILE-DRIFT` y sin efecto hasta reconfirmarlo. Con perfil,
`--approved-by` (y `--corrected-by` de `work:risk`) se puede omitir y la
aprobación registra su origen. Las aprobaciones permanentes son reglas cerradas
que `execution:plan` evalúa por código: nunca cubren `sensitive`, `release`,
red `unrestricted` ni riesgo `critical`/`l5`, y una operación con lease de
PostgreSQL aprobada se ejecuta aislada en el runner Docker. Esto corrige además
la vía aprobada con lease, que fallaba contra su propio hash.

Con un runner aislado, `code:run:audit` ejecuta la aceptación por el carril
`unit-policy`, sin proposal ni aprobación, y un PASS certifica en el mismo
comando: arma el Quality Plan, lo ejecuta reutilizando la aceptación cuando una
validación requerida es la misma ejecución, firma el audit receipt y suelta el
claim del auditor. Lo que exige al propietario queda como certificación
`PENDING` con su motivo, y los comandos separados siguen valiendo. Sin Docker,
`owner:key:init` crea una clave ed25519 cifrada con passphrase y
`owner:sign` firma el carril local de un candidato; ambos piden la passphrase
por terminal, nunca por argumento ni stdin. Lo que corre con esa firma queda
`network_enforced: false` y `UNVERIFIED`, el recibo y el cierre lo dicen, y una
unit `high`, `critical` o `l5` sólo cierra si el propietario aceptó antes esa
limitación. `next` ya no pide aprobaciones que no concederían la ejecución.
Un PASS del auditor por `history:record` sobre una unit que exige recibo se
rechaza sin escribir.

Cada repo se ata a su cuenta de GitHub por el perfil (reglas por remoto, ruta o
defecto, y `git_account` en el proyecto): `git:identity:show` dice cuál y por
qué, y `git:identity:apply` fija autor, firma y un helper de credencial local
que entrega el token de esa cuenta, sin `gh auth switch` ni `--global`.
`git:hooks:install`, un hook de Claude, `next` y `session:start` avisan antes
de un commit, un push o un `gh` con la cuenta equivocada, `git:identity:check`
corrige los commits sin publicar sin tocar los publicados y
`harness:feedback:publish` usa el token de la cuenta del repo. Las pruebas lo
verifican con un `gh` simulado y dos cuentas; la verificación con dos cuentas
reales de GitHub queda pendiente en la máquina del propietario, porque aquí
`gh` sólo tiene una sesión.

`work:add --from FILE` lee la unit de un JSON, deriva del `code_unit` el alcance,
la aceptación, los tests y el rol, y devuelve todos los errores juntos;
`--dry-run` no escribe. Con `--json-errors` o `NILO_JSON_ERRORS=1` los errores
salen como JSON con código, faltantes y corrección, y el código de salida es por
clase: 2 uso, 3 gate, 4 conflicto de claim, 5 infraestructura y 1 el resto.

## 5.11.1

Si el claim del auditor que dio el PASS vence antes de certificar, ese mismo
auditor puede volver a reclamar la unit y firmar el audit receipt (#40). Otro
auditor no hereda esa firma. Tampoco se puede volver a firmar cuando ya hay
recibo o cuando el candidato cambió desde el PASS, que ahora deja su huella de
contenido. Un run que el debugger cerró con `COMPLETED` fuera del carril
`INFRASTRUCTURE` antes de 5.11.0 se reabre hacia depuración con
`code:run:reopen` y el claim del orquestador (#41). El comando conserva rondas y
diagnóstico, y rechaza sin escribir cualquier otro run. Una prueba recorre ahora
cada combinación de estado del run, clase, claim y recibo siguiendo sólo a
`next`, hasta `DONE` o una decisión del propietario. Si ninguna regla de `next`
reconoce un estado, publica `NO-PATH-TO-DONE` con el comando `harness:feedback`
ya relleno. `next` entrega en un proyecto vacío la secuencia completa hasta la
primera unit y escribe los valores que ya conoce: claim, owner, sesión y
delegación. Además, cada comando que emite se comprueba contra la CLI.
`code:run:develop` suelta el claim del developer al registrar la ronda, y un
`release` repetido sale en verde. Los errores de validación dicen el mínimo o el
formato esperado. Una unit `kind=code` sin `--assigned-role` queda asignada a
developer.

## 5.11.0

Una auditoría reprobada cuya superficie declarada no está montada en el runner
se clasifica ahora `BLOCKED/INFRASTRUCTURE`, con los déficits de mount como
evidencia. Antes, el ENOENT de un fichero de un repositorio hermano pasaba por
fallo local y después por `REPEATED_FAILURE`. El debugger ya no puede cerrar
con `COMPLETED` un run que no esté en el carril `INFRASTRUCTURE`, porque la unit
quedaría sin audit receipt posible; `AUDITING` reabre la auditoría, y `next`
pide configurar primero el mount que falta. Un Quality Plan
`CONFIGURATION_REQUIRED` nombra ahora quién resuelve el hueco: el architect
propone la validación, el propietario la decide con `await:owner` y sólo
entonces se registra. `next` conduce esa secuencia desde el plan del head
vigente. Nilo sigue sin inventar, registrar ni ejecutar el comando de prueba.

## 5.10.1

Los contratos externos ahora se anclan a los blobs del commit observado y
registran el SHA-256 de cada ruta. También requieren vencimiento: una evidencia
caducada o una revisión inexistente bloquea la planificación antes de escribir
la unit.

## 5.10.0

Las units de integración pueden enlazar evidencia inmutable de contratos de
servicios externos. La evidencia fija fuente, revisión declarada, rutas leídas,
operación, respuesta, identidad, autorización y límite de red; una referencia
de servicio o aspecto ajeno se rechaza antes de planificar. Esto no garantiza
que un proveedor no cambie después de la observación.

## 5.9.5

La recuperación `INFRASTRUCTURE → debugger → COMPLETED` ahora permite que un
auditor reclame la unit mediante el comando normal de claims. La excepción se
limita a ese terminal persistido; otros estados `AWAITING_ORCHESTRATOR` siguen
reservados al orquestador.

## 5.9.4

`audit:create` reconoce la recuperación terminal de infraestructura sólo cuando
el `code-run` persistido prueba `INFRASTRUCTURE → debugger → COMPLETED`. Aun en
esa ruta exige un claim vigente de auditor y una Quality Run V2 independiente,
PASS, ligada al mismo plan y candidato. El recibo conserva esa procedencia y la
vuelve a comprobar al verificarse; un `COMPLETED` de debugger por otra causa no
abre certificación.

## 5.9.3

Los `extra_mounts` del runner Docker conservan la raíz del proyecto que posee
`config.json` cuando `quality:run` ejecuta un candidato aislado. El workspace,
el directorio de trabajo y el proceso siguen siendo el worktree candidato; sólo
las rutas relativas de mounts externos se resuelven desde gobierno.

## 5.9.2

`quality:run` ya separa la raíz de gobierno de la raíz que aporta el diff.
Los claims, grants, conectores y controles de release se validan en el proyecto
que contiene `.Nilo`; el runner conserva el repositorio hermano como su raíz de
ejecución. Así, una aprobación de calidad multi-repo no falla buscando la unit
en el repositorio del diff.

## 5.9.1

Se corrige el parser de CLI: `quality:plan --diff-project RUTA` ahora llega al
planificador de calidad. 5.9.0 ya contenía el motor de diff multi-repo, pero
rechazaba el flag público como argumento desconocido.

## 5.9.0

`quality:plan --diff-project RUTA` permite certificar una unit cuyo cambio vive
en un repositorio hermano. La ruta debe ser un repositorio Git existente: Nilo
la registra junto con el repo de gobierno, calcula allí el diff y ejecuta allí
las validaciones. Aprobación, corrida y recibo conservan y vuelven a verificar
esa misma identidad, sin inferir repositorios desde el `write_set` ni mezclar
diffs.

## 5.8.0

`nilo harness:feedback:publish` permite enviar un borrador local al tracker fijo
del producto tras verificar el remoto GitHub del consumidor y la autenticación
de GitHub CLI. El informe conserva la clasificación de contenido no confiable,
redacta secretos y persiste un recibo local para evitar duplicados.

La creación del issue ya no depende de que exista el label opcional
`nilo-feedback`: se crea primero el issue y se intenta etiquetar después sin
convertir en fallo una publicación lograda. Si GitHub rechaza la creación, el
mensaje conserva una causa saneada y acotada.

## 5.7.0

El runner Docker admite repositorios hermanos sólo cuando se declaran como
`extra_mounts` relativos, canónicos y de mínimo privilegio; los doctores detectan
antes de ejecutar el mount ausente o el modo de acceso insuficiente.

Una aprobación de ejecución puede reatarse al claim vigente equivalente mediante
`execution:rebind`, con confirmación del mismo humano que aprobó. La transición
conserva los bindings, candidato y operación, no extiende vencimientos y falla
cerrado ante cualquier cambio de identidad, rol o contenido autorizado.

## 5.6.3

El broker PostgreSQL ahora monta un `PGDATA` temporal escribible aun con rootfs
de sólo lectura, espera `pg_isready` antes de emitir el lease y limpia
contenedor y red si el arranque falla. La aceptación se ejecutó con Docker real.

## 5.6.2

Nilo incorpora un broker propio para PostgreSQL efímero de integración. El host
crea una red Docker interna y un lease temporal ligado a la unit, claim y owner;
el runner de calidad no recibe el socket Docker ni red general y sólo alcanza el
alias privado `postgres:5432`. Las credenciales se cargan del lease al ejecutar,
no se guardan en la propuesta de ejecución. También se añade
`code:run:recover` para reasignar de forma auditable una ronda de developer cuyo
claim fue liberado, y `next` evita seleccionar units dependientes de una unit
bloqueada.

## 5.6.1

Una unit activa puede depender de una unit histórica sólo cuando el JSON de
historial es legible, declara el mismo ID y tiene estado `DONE`. Esa dependencia
ya no falla falsamente como huérfana al ejecutar `upgrade`, reconciliación o
verificación del índice. Las units archivadas siguen fuera de `queue/` e
`index.units`; sólo validan la arista. Un archivo histórico roto, contradictorio
o no terminal sigue rechazándose como dependencia huérfana.

## 5.6.0

El árbol activo ahora se reconcilia contra disco de forma verificable. `work:reconcile`
previsualiza reparaciones y sólo con `--apply` crea la jerarquía `RECOVERY-*` para
units recuperables; JSON roto, IDs duplicados o identidades contradictorias quedan
intactos con diagnóstico. `work:verify` exige igualdad exacta entre `queue/`,
`work-plan.json`, los árboles de iniciativa y el índice con hashes de los bytes.

Una unit que llega a `DONE` se archiva automáticamente en `.Nilo/work/history/`,
regenera las vistas y elimina la iniciativa activa sólo cuando no quedan units. Los
eventos pasan a `.Nilo/work/history/events/` con lectura retrocompatible durante la
migración. `validate` distingue una reparación pendiente de corrupción bloqueante;
los comandos de recuperación explícita requieren `--apply`.

## 5.5.3

El recorrido de releases privados exige comprobar autenticación y acceso remoto
antes de crear tag o release. La publicación se crea como borrador y sólo se
marca visible después de subir el tarball, descargarlo desde GitHub y comparar
su SHA-256 con el archivo construido localmente.

## 5.5.2

El developer de Codex ya no solicita esfuerzo `max` al pasar de Luna a Terra.
Las units rutinarias siguen usando Luna/`medium`; las rutas `control` y las
categorías explícitas siguen usando Terra, también con `medium`. Ningún otro
rol cambia de modelo o esfuerzo.

## 5.5.1

Un E2E aislado de 5.5.0 con la CLI real y Docker mostro que casi ninguna unit
llegaba a la ruta `execution`: una unit corriente que escribe `src/suma.mjs` y
`test/suma.test.mjs` salia `control` por `multi-module`, porque `src` y `test`
contaban como dos modulos. El limite de modulos mide el acoplamiento entre partes
del producto, no que el cambio traiga su prueba.

- Las rutas de prueba (un segmento `test`, `tests` o `__tests__`, o un fichero
  `*.test.*` / `*.spec.*`) ya no cuentan como modulo del perfil de ejecucion y
  se listan en `scope.test_modules`. Una unit solo de pruebas cuenta su modulo, y
  dos modulos de producto, con o sin prueba, siguen siendo `control`. Ninguna
  otra senal cambia: la prueba sigue contando para `max_files_changed`.
- El perfil lleva `schema_version` y sube a `1.1.0`. Los perfiles `1.0.0` que dejo
  5.5.0 se siguen leyendo con la regla original y conservan su ruta: no dan
  `EXECUTION-PROFILE-STALE` ni se migran en silencio. Una unit con perfil `1.0.0`
  sigue en `control` hasta que un planner la vuelva a declarar con
  `nilo work:profile`, que escribe `1.1.0`.

Los tests de 5.5.0 no lo vieron porque su fixture solo escribia en `src/`; los
nuevos cubren producto con prueba, dos modulos, solo pruebas y la lectura de
perfiles `1.0.0` ya persistidos.

## 5.5.0

Nilo elegia el tier de quien trabaja una unit de codigo por rol, riesgo y
entregable, y trataba igual cualquier FAIL de auditoria: una prueba fallida por
un tipo mal declarado, una aceptacion ambigua y un conflicto de arquitectura
gastaban la misma ronda del developer. Esta version hace explicito el
enrutamiento y la recuperacion, y deja escrito por que se decidio cada cosa.

Enrutamiento:

- Toda unit `kind=code` nace con un `execution_profile`. El arnes deriva del
  `code_unit` los archivos, los modulos, el comando y la ruta; el planner declara
  solo lo semantico (`--deterministic`, `--ambiguity`,
  `--architecture-dependency` y `--profile-justification`). La ruta es
  `execution` unicamente para codigo acotado (hasta 3 archivos, un modulo),
  con aceptacion por comando, ambiguedad baja y sin dependencia de
  arquitectura; cualquier otra senal, o su ausencia, la lleva a `control` y
  queda nombrada. Un perfil editado a mano no se lee.
- `delegation:add` usa esa ruta para el tier y la devuelve, con sus senales y su
  origen, en `launch_contract.routing`. Al delegar a un planner entrega
  `planning_projection`: el arbol, las units y las dependencias de su
  initiative como proyeccion de solo lectura. `next --write-path` pregunta antes
  de permitir editar `index.json` y `snapshot.json`, que son vistas derivadas.
- Las units de codigo anteriores no tienen perfil: se enrutan a control hasta
  que un planner lo declare con el nuevo `work:profile`. No se migran en silencio.

Recuperacion:

- Cada auditoria FAIL o BLOCKED guarda `audit.classification`: una de siete
  clases (`INFRASTRUCTURE`, `LOCAL_IMPLEMENTATION`, `CROSS_MODULE_REGRESSION`,
  `SPEC_MISMATCH`, `AMBIGUOUS_REQUIREMENT`, `ARCHITECTURAL_CONFLICT`,
  `REPEATED_FAILURE`) con su origen y las referencias a la evidencia. El arnes
  deriva la infraestructura, el fallo local y la repeticion; el auditor solo
  declara las clases semanticas con `failure_class`. Una clase reservada al
  arnes, una clase sobre un check aprobado o dos clases distintas se rechazan
  antes de ejecutar la suite, y una clase nunca cambia el resultado.
- La clase decide la transicion. El fallo local y la desviacion dentro del
  write-set reintentan mientras haya presupuesto; la infraestructura bloquea y
  anuncia configuracion; un requisito ambiguo, un conflicto de arquitectura o una
  regresion fuera del alcance escalan aunque quede presupuesto y sin consumir
  ronda; el fallo repetido abre debugger. Una escalacion que exige decision
  rechaza `code:run:debug:open` con `CODE-RUN-DECISION-REQUIRED` hasta que exista
  una decision posterior (`await:owner`), y `next` anticipa cada paso con actor,
  claim y comando. Tras una vuelta del debugger no se reabren rondas del
  developer.

Observabilidad y contexto de los agentes:

- `code:run:show` incluye `routing_trace` y `nilo metrics` incluye `routing`:
  distribucion `execution`/`control`, fallos por clase, reintentos exitosos,
  escalaciones y bloqueos de infraestructura, por release. La salida es local y
  no lleva stdout, stderr, diffs, prompts, rutas de archivos ni texto libre de
  agentes. `next` lleva la ruta y la clase del ultimo fallo.
- El prompt del planner pasa a ser un contrato operativo con fuentes de verdad,
  insumos de inspeccion y criterios mecanicos de unit pequena y block coherente;
  la historia de las migraciones vive ahora en `docs/agent-delegation.md`.
- `code:run:brief` sigue un orden fijo, falla cerrado si la unit no permite
  armarlo sin adivinar y prioriza las referencias del contrato al acotar la
  lectura. Su salida requerida incluia solo tres de los cuatro campos que
  `code:run:develop` exige: faltaba `direct_tests`, asi que un developer que
  cumplia el brief era rechazado.

Compatibilidad: los documentos de run 1.1.0 y las units sin perfil se siguen
leyendo; las metricas existentes no cambian. Los runs nuevos registran
`nilo_version`. Las units `kind=code` nuevas ya no se crean sin la declaracion
semantica del perfil.

Fuera de esta version: el runner falso de los tests no prueba aislamiento real,
asi que el E2E con Docker queda pendiente de una maquina que lo tenga. El
historial de la unit deduplica el segundo FAIL de una misma ronda; la evidencia
completa vive en el documento del run.

## 5.4.3

Un recorrido completo orchestrator, developer, auditor y `DONE` con la CLI real
llego al final, pero con tramos que solo funcionan sabiendo que hacer. Esta
version arregla los que eran un fallo y avisa de los que eran silencio.

Fallos:

- El auditor podia dar el PASS del run y, a la vez, quedarse sin ruta al
  certificado que `close` exige: la unit pasaba a `AWAITING_ORCHESTRATOR` y
  `audit:create` y `quality:run` solo se abrian en `AWAITING_AUDIT`. Ahora el
  auditor que dio ese PASS puede certificar mientras conserve su claim; solo el,
  solo PASS, y soltar el claim cierra la ventana.
- `next` y `quality:doctor` no avisaban del bloqueo de aislamiento en una unit
  `kind=code` de riesgo bajo o medio; el `EXTERNAL-AUTHORITY-REQUIRED` llegaba
  despues del trabajo. Ahora cuenta como certificable toda unit `kind=code`,
  igual que en `close`.
- `validate` fallaba con `claim-work-item: null` mientras habia un claim de
  planificacion abierto.
- `close --apply` deja completadas las delegaciones de la unit, que quedaban
  `DISPATCHED` para siempre. Las del planner las completa el orquestador.
- `required_roles` de una unit `kind=code` deriva el auditor, como el cierre.

Menos silencio:

- `next` dice de quien es el claim en cada paso: manda soltar el del rol
  anterior antes de reclamar, aclara que `execution:plan` lleva el claim del
  auditor y lista `quality:plan`, `quality:approve` y `quality:run` antes de
  `audit:create`. Tambien avisa cuando el claim del auditor vence antes que la
  aprobacion de ejecucion que lleva atada.
- El conflicto de claims incluye el comando de `release`, sin revelar el
  `claim_id` del titular.
- `quality:plan` nombra las rutas sin commitear cuando esa es la causa de "No hay
  diff", y el prompt del developer pide el commit antes de entregar.
- El prompt del auditor da el orden completo hasta el certificado.
- La ayuda de `work:add` dice que la ubicacion es obligatoria y el formato de
  sus IDs.

Fuera de esta version, por ser decisiones de diseno: que `code:run:audit` genere
el certificado por si mismo, y alargar o renovar solo el claim del auditor.

## 5.4.2

La arquitectura describia el ciclo, los claims y la ejecucion, pero no la pieza
de la que depende que un agente sepa donde esta: `next` aparecia solo de pasada
y los hooks del proveedor no aparecian en absoluto. Es justo el subsistema que
produce el sintoma que el propietario nota -un flujo que se anuncia autonomo y
pide permiso en cada paso-, asi que no estaba documentado donde se va a buscar.

Una seccion nueva declara las tres cosas distintas que hace
`agents:hooks:sync`: reinyectar el estado al abrir sesion, en cada turno y antes
de compactar; consultar el write-set en el momento del edit, preguntando y sin
denegar nunca; y autorizar por adelantado los comandos del ciclo, dejando fuera
a proposito los que conceden autoridad.

Sin cambios de comportamiento.

## 5.4.1

Documentacion, que en este producto es ejecutable: los prompts de rol se
instalan en el proyecto y un agente los sigue. El contrato del debugger decia
que entra "despues de tres FAIL de auditoria" y que recibe "los tres reportes",
cuando el presupuesto son dos rondas y lo declara el run. Eso no es una nota
desactualizada: es una instruccion equivocada a quien la va a obedecer.

- `debugger`: el presupuesto lo declara el run, la unit llega a BLOCKED para que
  el la reclame, su vuelta no consume presupuesto, y lo que ya estaba sin
  commitear cuando se abrio la tarea no es suyo.
- `developer`: la forma real de la entrega incluye `direct_tests`, y el arnes no
  los ejecuta. Declarar un verde que no se vio contamina la evidencia de todos
  los que vienen despues.
- `planner`: declara `deliverable`, `kind=code` no admite `deliverable=report` y
  `code:unit:validate` avisa del criterio que la unit se prohibe cumplir.
- `orchestrator` e `INSTRUCTIONS.md`: la ventana de ejecucion antes de auditar, la
  espera declarada con `await:owner`, los permisos que escribe `agents:hooks:sync`
  y el carril local sin aislamiento, que existe con grant firmado y no "no
  existe".
- `docs/product-architecture.md` y `docs/agent-delegation.md`: el run como unica
  autoridad sobre el estado de la unit, la atribucion por ronda, la evidencia
  exigida en los dos sentidos, la regla del FAIL con deuda encauzada, el tier
  efectivo por lo que entrega la unit y la vinculacion acotada a su superficie.

Sin cambios de comportamiento: 5.4.1 es 5.4.0 contandose bien.

## 5.4.0

Tres huecos que 5.3.0 dejo abiertos y que se ven juntos en cuanto una unit se
para a esperarte: el criterio que reprueba por deuda ajena, el claim que vence
mientras decides y la ventana de ejecucion que caduca sin avisar.

### La regla del FAIL, donde se gastan las rondas

`audit:create` ya rechazaba un veredicto FAIL sin un finding DIRECT-CANDIDATE
abierto sobre el candidato: un fallo que nadie ha declarado como defecto del
candidato no es un defecto del candidato. La regla vivia solo en el carril de
gobierno, asi que en el ciclo -que es donde se consume el presupuesto de
rondas- un FAIL se sostenia con cinco campos de texto, y reprobar por deuda que
ya tenia unit responsable salia gratis y acercaba la escalacion sin que nadie
pudiera arreglarlo desde esa unit.

- `code:run:audit` aplica ahora la misma regla, y solo cuando el FAIL convive
  con deuda encauzada: un FAIL rutinario de la primera ronda no tiene que
  arrastrar un finding formal que luego habria que resolver con retest antes de
  cerrar.
- El rechazo no escribe nada: la ronda sigue viva y el presupuesto intacto.
  Se registra el finding y se repite la auditoria.

### Decir que la espera es tuya

El TTL de un claim mide cuanto lleva alguien trabajando sin dar senales, y por
eso vence: un claim que no caduca nunca es uno que nadie puede recuperar. Pero
un auditor callado porque espera tu decision y uno callado porque se colgo se
veian exactamente igual desde fuera, y no habia forma de decirlo a mitad de
vuelo. `human_gate` no servia: lo declara el planner al definir la unit y es
campo de planificacion, que quien esta preguntando no tiene.

- `await:owner --id ID --claim-id UUID --owner OWNER --question TEXT` declara la
  espera. Solo puede hacerlo quien tiene el claim vivo: congelar el reloj de un
  trabajo ajeno seria una forma barata de bloquearlo.
- Mientras siga abierta, `next --renew-claim` mantiene vivo el claim de
  cualquier rol -5.3.0 solo cubria al orquestador-, el paso siguiente es esperar
  con la pregunta delante en vez de volver a plantearla, y `close` se niega a
  cerrar por encima de ella.
- `await:owner:resolve` registra la decision junto a su pregunta y reanuda el
  trabajo. Queda en la unit: es la prueba de por que el trabajo siguio por donde
  siguio, y ese motivo suele sobrevivir a la unit.

### Ver venir la ventana de ejecucion

`code:run:audit` ejecuta la aceptacion por el gate, asi que sin aprobacion viva
no hay veredicto posible. Se descubria al chocar, con una ronda ya gastada en la
ida y vuelta.

- `next` incluye la ventana de ejecucion de la unit -proposal y approval, con
  sus segundos restantes-. Sin ninguna viva, el paso siguiente es planificarla y
  aprobarla, con el comando que la unit declara y un `--expires-in` que da
  margen a una respuesta humana.
- Con la ventana viva, el paso de auditar lleva ya las dos rutas exactas que
  `code:run:audit` exige.
- Lo que no cambia: una aprobacion no se renueva sola. Una aprobacion que se
  extiende deja de ser una aprobacion; lo que se puede hacer es verla venir.

### Cambios de comportamiento

- Con deuda `RELATED-FOLLOW-UP` registrada, `code:run:audit` rechaza un
  veredicto FAIL que no tenga un `DIRECT-CANDIDATE` abierto sobre el candidato
  (`CODE-AUDIT-FAIL-REQUIRES-DIRECT-CANDIDATE`).
- `close:prepare` rechaza una unit con una pregunta abierta
  (`CLOSE-OWNER-DECISION-PENDING`).
- El work-item admite `awaiting_owner` y `owner_decisions`; las units anteriores
  no los traen y siguen siendo validas.

## 5.3.0

Siete defectos de la misma familia que el runner de Docker y la escalación al
debugger: el arnés daba por supuesto algo que podia medir, y lo daba por
supuesto en contra del trabajo.

### Lo que la unit hizo deja de confundirse con lo que habia en el arbol

Una ronda sin rango de commits medía el arbol de trabajo entero contra el
write-set de la unit. Cualquier fichero ajeno que ya estuviera sin commitear
-una nota del propietario, la salida de otra herramienta, trabajo en paralelo-
se le imputaba a la unit, y el auditor ni siquiera llegaba a ejecutar la suite:
reprobaba por alcance y consumia la ronda. Dos rondas y el run escalaba; el
debugger chocaba con la misma regla, asi que la unica salida era autorizar
escribir un fichero que la unit nunca quiso tocar.

- `code:run:start` guarda una foto del arbol sucio -ruta y hash- y la renueva al
  abrir cada ronda y al abrir la depuracion. El diff descuenta lo que ya estaba
  ahi y sigue igual, y lo declara en `pre_existing_dirty`. No es un permiso: si
  la ronda vuelve a tocar ese fichero, el hash cambia y cuenta entero.
- `close` bloquea solo lo sucio dentro del write-set -sin eso el recibo
  apuntaria a un candidato que no existe en ningun commit- y lo de fuera queda
  como advertencia en el recibo.
- La vinculacion del candidato firmaba un unico hash del repositorio entero, de
  modo que un fichero ajeno invalidaba una aprobacion que nunca dijo cubrirlo y
  el rechazo solo podia decir "el working tree cambio". Ahora se firma ruta a
  ruta, acotada a la superficie que la unit declara, y el rechazo nombra lo que
  se movio. El commit y el arbol siguen vinculados enteros. `quality:run` tenia
  el mismo defecto y peor efecto: un log escrito por otra herramienta mientras
  corria la suite tumbaba el `ok` del informe entero.

### Un PASS tiene que sostenerse

El arnes exigia cinco campos sustantivos para reprobar un criterio y ninguno
para aprobarlo. Pedir rigor solo al FAIL es por donde entra un "PASS" con cifras
que nadie midio.

- Un check en PASS exige ahora `observed` y `evidence`.
- Los `direct_tests` de la entrega los escribe el implementador y el arnes no los
  ejecuta. Se guardan etiquetados como lo que son (`source: declared-by-developer`,
  `verified_by_harness: false`) en vez de con la forma de un resultado de prueba.
- Cuando el implementador declara el mismo comando que la unit acepta -el unico
  que el arnes si ejecuta, porque lo declara la unit y esta aprobado- la
  auditoria lo contrasta y deja la contradiccion en `contradicted_declarations`.

Limite declarado: ejecutar el resto de `direct_tests` exigiria correr comandos
elegidos por el agente en el momento de entregar, sin aprobacion del
propietario. Eso es justo lo que `execution.mode: approval-required` prohibe, y
no se ha hecho. Lo que el arnes no ejecuto, lo dice.

### Cada estado tiene quien lo continue

El defecto del debugger de 5.2.0 paso la suite entera. Una prueba recorre ahora
los estados de work-item y los del ciclo de codigo y exige, para cada uno, al
menos un rol admitido. Se comprueba por la API publica: la tabla de permisos no
es lo que se rompe, lo que se rompe es su combinacion con el estado que otro
modulo escribe.

### El modelo se elige por lo que la unit entrega

El tier de razonamiento se declaraba solo por rol, asi que developer resolvia
siempre en el tier de ejecucion. Para codigo mecanico es lo correcto; para una
unit cuya entrega es juicio escrito la dificultad no es de complejidad sino de
honestidad -separar lo ejecutado de lo leido- y ahi elige mal.

- La unit declara `deliverable: code|report`. Un informe, o un riesgo
  high/critical/l5, sube el tier de ejecucion a control.
- El override de rutina de Codex no aplica a una unit que subio de tier.
- `kind=code` con `deliverable=report` se rechaza al crear la unit: una unit de
  codigo se certifica ejecutando su `acceptance.test_command`, y un informe no se
  certifica ejecutando nada.

### Lo demas

- `code:unit:validate` avisa del criterio o la invariante que nombra una ruta
  fuera del write-set o dentro de `forbidden_paths`. Es advertencia, no error, y
  un texto que nombra la ruta para decir que no se toca no genera aviso.
- Un `RELATED-FOLLOW-UP` con unit destino nunca reprobo una ronda por si mismo:
  `auditRound` no lee findings. Lo que ocurria es que el auditor reprobaba el
  criterio por esa deuda. La auditoria registra ahora `registered_follow_ups`
  junto al veredicto y el contrato del auditor lo dice explicitamente.
- `next --renew-claim` renueva el claim del orquestador mientras la unit espera
  una decision del propietario: esa espera no es del agente y vencia el TTL,
  invalidando propuestas de cierre ya preparadas. Lo pide el hook de contexto en
  cada turno del propietario, nunca el arnes por su cuenta.

### Cambios de comportamiento

- Un check en PASS sin `observed` y `evidence` se rechaza con
  `CODE-AUDIT-REPORT-VAGUE`.
- Las aprobaciones de ejecucion emitidas antes de esta version usan el formato de
  vinculacion anterior y no validan contra el nuevo: vuelve a planificar y
  aprobar. Caducan en 24 horas como mucho.
- `close` ya no rechaza por ficheros sucios fuera del write-set de la unit.

## 5.2.0

Dos defectos del mismo tipo que el runner de Docker de 5.1.1: un hecho con dos
fuentes de verdad, y un flujo que se declara autonomo sin declararlo donde se
decide.

### El ciclo escalado se paraba sin rol que lo continuara

Agotar el presupuesto de rondas dejaba el run en `ESCALATED` con la unit en
`READY`. El debugger solo reclama desde `BLOCKED`, asi que nadie podia continuar
el ciclo sin editar el estado a mano.

- Quien movia la unit no era el run sino `history`, con una regla propia
  (`cycles >= 2`) que duplicaba el presupuesto de rondas. Con `--max-rounds 1`
  escalaba sin llegar a dos ciclos; con el presupuesto por defecto, el segundo
  FAIL reusaba el `run_id` del primero, se detectaba como duplicado y no
  actualizaba ni el contador ni el estado. La escalacion nunca llegaba a la unit.
- `unitStatusForRunState` es ahora la unica traduccion entre el estado del run y
  el de la unit, y se aplica despues de cada ronda de developer, auditor y
  debugger, y al abrir la depuracion. El run es quien conoce su presupuesto.
- `claim` reconcilia con esa misma tabla antes de decidir, de modo que una unit
  ya parada por una version anterior se desbloquea al reclamarla, sin tocar el
  estado a mano.
- La unit cerrada y la que espera retest de seguridad no las gobierna el run: un
  PASS de una unit l5 sigue yendo a `AWAITING_SECURITY_RETEST`.
- `next` deja de mandar a `code:run:debug:open` a quien todavia no tiene el claim
  de debugger: primero nombra el claim que ese paso exige.

### El flujo pedia autorizacion en cada paso

El ciclo de una unit son decenas de comandos `nilo` encadenados, y el proveedor
preguntaba por cada uno porque nada declaraba cuales son del flujo. No era el
planner definiendo mal las units ni el orquestador delegando mal: era el arnes,
que instalaba sus hooks y no sus permisos.

- `agents:hooks:sync --apply` escribe ahora tambien `permissions.allow` con los
  comandos del ciclo: estado, claims, delegacion, `code:run:*`, quality, findings
  y cierre. Ninguno concede autoridad: cada uno vuelve a comprobar claim,
  delegacion, alcance y aislamiento, y falla cerrado si algo falta.
- Los comandos que si conceden autoridad —aislamiento y red, prueba activa L5,
  capacidades, conocimiento publicado, aceptar una limitacion, corregir riesgo,
  instalacion y migracion— quedan fuera a proposito y siguen preguntando uno a
  uno. La lista se declara entera y una prueba la contrasta con la CLI: un
  comando nuevo sin clasificar rompe la suite.
- Las reglas del propietario se conservan y el sync no se duplica al repetirse.
- El prompt del orchestrator declara la misma frontera: el ciclo hasta `DONE` es
  suyo, y la pregunta se reserva para la decision que de verdad es del
  propietario.

El gate de escritura no cambia: sigue preguntando, nunca denegando, cuando una
edicion cae fuera del write_set de la unit reclamada.

## 5.1.1

Un proyecto con Docker habilitado y fijado moria igual en `code:run:audit` con
`EXTERNAL-AUTHORITY-REQUIRED`, y con un mensaje que afirmaba que no habia runner
configurado mientras si lo habia, verificado y habilitado. Simplemente nunca se
le consultaba.

- `runAcceptanceCommand` llamaba a `runExecutionProposal` sin runner, asi que
  `authorizeOperation` no veia ninguno y caia al carril de autoridad externa, que
  la CLI no sabe satisfacer. `quality:run` si lo resolvia con
  `configuredQualityRunner`; la auditoria no. `execution:run` tenia el mismo
  agujero por la misma razon.
- El runner se resuelve ahora dentro de `runExecutionProposal`, de modo que
  ningun llamante puede olvidarlo. Un `runner` explicito sigue mandando, `null`
  incluido, asi que el carril sin aislamiento sigue alcanzable.
- El gate no se puentea. Sin runner habilitado el rechazo es identico, y el
  runner sigue verificando su imagen y releyendo sus capacidades en cada
  operacion, fallando cerrado con `DOCKER-RUNNER-CAPABILITY-REGRESSION`.
- `CODE-AUDIT-EXECUTION-APPROVAL-REQUIRED` mandaba a por un grant firmado que la
  CLI no sabe emitir, sin nombrar la unica via que un proyecto puede recorrer
  entero. Ahora deletrea plan, aprobacion y runner.

Todas las pruebas de auditoria existentes inyectan `runCommand`, que se salta el
camino de proposal y approval entero: por eso el defecto sobrevivio. La
regresion recorre el camino real, y dos pruebas mas fijan el exito
(`unit-local-isolated`, `--network none`, sin grant) y la precedencia de un
runner explicito.

## 5.1.0

Una unit de riesgo alto con el codigo ya escrito y las pruebas pasando no podia
certificarse: `code:run:audit` moria con `EXTERNAL-AUTHORITY-REQUIRED` y no
existia salida soportada. El gate sigue cerrado —la CLI en proceso no es una
frontera de confianza adversarial— pero deja de mentir sobre el, avisa antes de
trabajar en vez de al certificar, y configurar el aislamiento deja de exigir
pasos que nadie podia adivinar.

### Cambios de comportamiento

Dos comandos que antes tenian exito ahora fallan. En ambos casos ese exito
producia algo inservible y el fallo real aparecia mas tarde, con el trabajo ya
hecho.

- `quality:runner:configure` consulta a Docker antes de escribir. Una imagen que
  no esta en la maquina se rechaza con `DOCKER-IMAGE-NOT-FOUND` y no deja
  configuracion; sin Docker, `DOCKER-RUNNER-UNAVAILABLE`. Antes registraba
  cualquier referencia y el primer chequeo real ocurria al auditar.
- `execution:approve` rechaza con `EXECUTION-APPROVAL-WINDOW-TOO-SHORT` una
  approval que naceria con menos de 30 segundos de vida. La approval hereda el
  `expires_at` de su proposal, asi que una aprobada con retraso por una persona
  nacia inutilizable y fallaba despues, al ejecutar.

### El aislamiento deja de prometer lo que no concede

- `execution:doctor` anunciaba un carril local degradado que se ejecuta igual y
  declara `network_enforced=false`. `authorizeOperation` nunca lo concede sin un
  grant firmado, y la CLI no expone forma de suministrarlo. El diagnostico ahora
  dice que sin runner verificable no hay veredicto, y devuelve
  `isolation_verified`. `INSTRUCTIONS.md` repetia la misma promesa.
- `EXTERNAL-AUTHORITY-REQUIRED` nombra la causa y las dos vias soportadas, y
  cuando hay runner, la capacidad exacta que no acredita.
- `quality:doctor` solo miraba las validaciones V2, asi que una unit lo pasaba y
  moria despues en otro gate. Ahora levanta `EXECUTION-ISOLATION-REQUIRED` antes
  del trabajo y devuelve `isolation_verified`.

### Configurar el runner

- `quality:runner:configure --image` acepta etiqueta, digest o image id de una
  imagen ya presente en la maquina, y fija Nilo la referencia inmutable: repo
  digest si existe, image id para un build local. El invariante se conserva
  porque quien escribe la referencia es Nilo, nunca el usuario. Nadie calcula un
  sha256 a mano.
- Verifica las tres capacidades de aislamiento antes de escribir y reporta
  `portable: false` cuando fija un image id, que solo existe en esa maquina.

### El agente deja de depender de lo que recuerda

- `nilo next` responde que toca ahora: unit activa, claim, bloqueos y el comando
  exacto siguiente, calculado del estado persistido y listo para ejecutar. El
  preflight obligaba a inferir ese paso de la documentacion, y esa inferencia es
  lo primero que se pierde cuando la sesion crece o se compacta. Una prueba fija
  el tamano del payload por debajo de 4KB: se reinyecta en cada turno.
- `nilo agents:hooks:sync` instala hooks de Claude que reinyectan ese estado al
  abrir sesion —lo que incluye despues de un `/clear`—, en cada turno y antes de
  compactar, con precedencia explicita sobre lo que el agente crea recordar. Es
  opt-in como los perfiles de subagente: init y upgrade nunca lo crean, conserva
  los hooks del propietario y es idempotente.
- Un hook `PreToolUse` consulta el write_set en el momento del edit, no despues.
  Pregunta, nunca deniega: ampliar el alcance de una unit es decision del
  propietario, no efecto secundario de una edicion. `.Nilo/` y `.claude/` quedan
  fuera del gate.
- `nilo next --write-path RUTA` expone ese veredicto para cualquier consumidor.

### Presupuesto de contexto

Una sesion compactada pierde precision justo cuando el trabajo ya es largo. El
hook estima el uso desde el transcript —declarado como estimacion— y `next`
devuelve `CONTINUE`, `PREPARE-HANDOFF` al 30% y `HAND-OFF-NOW` al 50%. El
preflight deja de ejecutar nueve diagnosticos y seis documentos en cada turno:
pasan a apertura, cierre y bloqueo.

### Mensajes y ayuda

- `safeRelativePath` decia "debe permanecer dentro del proyecto" para una ruta
  absoluta que si estaba dentro del proyecto. La regla es que sea relativa.
- `execution:plan` documenta `--claim-id`, `--owner` y `--expires-in`, que
  exigia o aceptaba sin anunciarlos.

## 5.0.0

**Cambio incompatible.** `work:add` rechaza una unit sin ubicacion semantica y
no crea nada. 4.2.0 la admitia omitida durante una ventana de migracion y
anuncio que la siguiente major la rechazaria; esta es. No hay alias, flag de
bypass ni modo permisivo.

- Toda unit nace en una posicion del arbol: `--initiative --phase --phase-title
  --session --session-title --block --block-title` son obligatorios y van
  juntos. Los nodos que falten se crean con su titulo; los que existan se
  reutilizan por id. Una ubicacion parcial falla con
  `UNIT-PLACEMENT-INCOMPLETE` antes de tocar disco.
- `UNASSIGNED` deja de ser un destino de creacion. Sigue existiendo como
  lectura para las units nacidas antes de esta version.
- El rechazo lleva la forma exacta del comando que lo resuelve: una regla
  absoluta que no dice como cumplirse es una pared.
- `work:add` verifica la ubicacion releyendo el arbol ya escrito en vez de
  confiar en lo que se pidio, y falla con `UNIT-PLACEMENT-FAILED` si la unit no
  quedo donde dice.
- El prompt del planner declara que omitir la ubicacion no es una opcion. El
  prompt es advisory; lo vinculante es el CLI.

### Migracion desde 4.x

Las units creadas antes de 5.0.0 siguen sin ubicar y `close` las bloquea con
`CLOSE-UNIT-PLACEMENT-REQUIRED`. La ruta es:

1. `nilo work:placement` lista lo que falta y por que.
2. `nilo work:place --id UNIT --initiative ID --phase ID --phase-title TEXT
   --session ID --session-title TEXT --block ID --block-title TEXT --apply`
   reubica cada una, moviendo el fichero si cambia de initiative.
3. `nilo work:review` expone el contador `unplaced` para seguir el avance.

## 4.2.0

- El planner declara la ubicacion semantica al crear la unit. `work:add` acepta
  `--initiative --phase --phase-title --session --session-title --block
  --block-title`; los nodos que falten se crean con su titulo y los que existan
  se reutilizan por id. El modelo Initiative -> Phase -> Session -> Block ->
  Unit existia en el schema desde 2.2.0 pero nada obligaba a poblarlo: sin
  `--initiative` la unit caia en `UNASSIGNED` sin arbol, y con `--initiative`
  se fabricaba un arbol de relleno -"Planificacion inicial" / "Trabajo inicial"
  / "Units sin clasificar"- donde se apilaba todo. El modelo estaba presente y
  semanticamente vacio.
- Omitir la ubicacion se admite todavia con advertencia `UNIT-PLACEMENT-REQUIRED`
  en la salida de `work:add` y en el advisory de `work:review`. La siguiente
  major lo rechaza. **`close` ya lo bloquea**: una unit que nunca se ubico en
  una fase, sesion y bloque reales no puede llegar a DONE.
- `work:place --id UNIT --initiative ID --phase ... --apply` reubica lo que ya
  existe, incluso cambiando de initiative: mueve el fichero y lo retira del
  arbol anterior. `work:placement` lista lo que sigue sin ubicar.
- Los ids de relleno (`<INITIATIVE>-PHASE`, `-SESSION`, `-BLOCK`) quedan
  reservados: son la marca de "nadie eligio esto" y declararlos a mano la
  volveria ambigua. Una ubicacion parcial falla con
  `UNIT-PLACEMENT-INCOMPLETE` antes de tocar disco, y una ubicacion que el
  arbol rechaza ya no deja la unit persistida sin nodo que la contenga.
- El prompt del planner describe el modelo, la forma exacta de `work:add` y las
  reglas que no puede saltarse. El prompt es advisory; lo vinculante es el CLI.
- `work:review` reporta la ubicacion en `placement`, `placement_warning` y el
  contador `unplaced`, pero **no** la mezcla con `advisory`: ese contador mide la
  definicion de la unit y sigue significando lo mismo que antes.

### Impacto de migracion

Este corte es real para cualquier proyecto en vuelo. Toda unit creada antes de
4.2.0 esta sin ubicar, asi que `close` la rechaza con
`CLOSE-UNIT-PLACEMENT-REQUIRED` hasta que pase por `work:place`. Empieza por
`nilo work:placement` para ver el alcance. En el propio repositorio de Nilo el
gate bloqueo seis tests a la primera; no es un aviso teorico.

## 4.1.13

- Un Quality Plan `CONFIGURATION_REQUIRED` explica que le falta. El bloque
  `remediation` viaja dentro del cuerpo firmado y, por cada categoria
  obligatoria sin validacion declarada, nombra la regla que la exige, las
  superficies y los ficheros del diff que la disparan, y el comando
  `quality:validation:add` con el que se declara. `quality:approve` y
  `quality:run` ya no lanzan un codigo seco: el error lleva ese mismo detalle.
  Nilo sigue sin inventar comandos de prueba; el hueco del comando es explicito.
- Cuando el riesgo declarado y el derivado divergen, la remediacion ofrece la
  correccion por `work:risk` como alternativa legitima y aclara que el derivado
  sale del diff y no se baja a mano.
- `pathRisk` vuelve a clasificar `.Nilo/` como `critical`. El patron se compara
  contra una ruta ya minusculizada y llevaba `\.Nilo` con la `N` mayuscula del
  nombre real del directorio, asi que no casaba nunca: un cambio en el propio
  gobierno caia al `medium` generico y relajaba en silencio sus gates. Adopta
  ademas los dos recortes que `scopeRisk` ya documentaba —`.Nilo/docs/**` es
  documentacion y `.Nilo/work/**` es estado de plan—, de modo que el definidor
  de units y el Quality Plan dejan de contradecirse sobre las mismas rutas.

## 4.1.12

- `candidate:isolate` permite auditar un candidato que ya no es HEAD sin mover
  el HEAD ni la rama del repositorio. Crea un árbol de trabajo desacoplado
  (`git worktree add --detach`) sobre el commit candidato y enlaza su `.Nilo`
  al del repositorio principal, de modo que el producto queda en el commit
  auditado y el estado de gobierno —claims, history, findings, planes,
  evidencia y recibos— sigue siendo el vigente y único. Todo el carril
  (`quality:plan`, `quality:approve`, `quality:run`, `audit:create`, `close`)
  corre ahí con `--project` sin excepción ni flag de bypass: dentro de ese
  árbol el candidato *es* HEAD.
- `candidate:list` enumera los aislamientos vivos y `candidate:release` los
  destruye. La liberación desenlaza `.Nilo` antes de borrar el árbol: un
  borrado recursivo a través de la junction se habría llevado el estado de
  gobierno real del repositorio.
- `QUALITY-HEAD-MISMATCH` y `AUDIT-PLAN-RUN-CANDIDATE-MISMATCH` nombran el
  commit del plan, el del árbol actual y el comando exacto de aislamiento. Antes
  eran códigos secos cuya única salida aparente era un `checkout` o un `rebase`
  sobre el repositorio de trabajo del owner.

## 4.1.11

- `delegation:add` diferencia un esfuerzo que el launcher puede aplicar de
  una preferencia. En Claude Agent genérico, `thinking_policy` es `advisory`:
  la ausencia de un parámetro de thinking ya no autoriza un bloqueo artificial.
  Los perfiles nativos de Claude y `spawn_agent` de Codex conservan
  `thinking_policy: required` y verifican el perfil completo.

## 4.1.10

- `work:add --initiative` valida IDs, registra una iniciativa bootstrap en el
  manifiesto y no deja carpetas fantasma. `validate` y `work:review` detectan
  las iniciativas no registradas que existían antes del arreglo.
- El help de `work:add` separa `--accept` y `--test` de los flags L5
  `--safe-test` y `--rollback`; `work:plan:write` explica que recibe el
  manifiesto completo inline y materializa el formato 3.0.0.
- `claims` expone `release_id`; `release` y `heartbeat` aceptan el
  `planning_context` de un claim de planificación, sin depender de su nombre
  interno de archivo.

## 4.1.9

- Una `kind: code` que entregue mediante `history:record` entra en
  `AWAITING_AUDIT` aunque su riesgo sea `low` o `medium`. Así conserva la vía
  legal para producir el audit receipt PASS que el cierre exige.
- El drift de evidencia de un `RELATED-FOLLOW-UP` pasa a warning sólo si su
  relación bidireccional sigue íntegra y la unit destino está `DONE`. Los
  findings directos, la evidencia de resolución y una relación rota continúan
  bloqueando.

## 4.1.8

- `quality:run` selecciona automáticamente el runner Docker cuando el owner ya
  lo habilitó en el proyecto con una imagen fijada por digest. Ya no depende de
  que cada agente recuerde `--execution-runner docker`; sin esa configuración,
  Nilo mantiene el bloqueo de ejecución local no aislada y exige autoridad
  externa firmada.
- El owner puede habilitar ese perfil con `quality:runner:configure --apply`.
  El comando rechaza tags flotantes y fuerza las garantías de aislamiento; no
  descarga imágenes y una imagen ausente sigue fallando cerrada.

## 4.1.7

- `code:run:debug` ahora verifica un claim `debugger`, igual que la autoridad
  que `claim` permite adquirir desde una unit `BLOCKED`. Antes, exigía por
  error un claim del rol asignado —normalmente `developer`— y hacía imposible
  continuar una escalación legítima sin intentar manipular el runtime.

## 4.1.6

- `release` valida una unit antes de revocar su claim. Un error de formato o
  resolución ya no mueve el archivo a recovery ni deja al solicitante sin
  autoridad mientras la CLI informa un fallo. Los claims de planificación se
  liberan como contextos de planificación, sin intentar tratarlos como units.

## 4.1.5

- El ciclo `code:run` sincroniza el estado de la unit al pasar de developer a
  auditor y al recibir un veredicto de auditoría. Así el claim independiente
  del auditor no queda bloqueado por un work item que aún parece pertenecer a
  developer.
- Al reclamar como auditor, Nilo recupera de forma acotada un run legado que
  esté realmente en `AUDITING` pero conserve la unit en `READY` o
  `IN_PROGRESS`. Sólo acepta evidencia del run y exige que el auditor sea
  independiente; no convierte `required_roles` en una autorización general.
- `quality:doctor` ahora muestra una decisión concreta cuando una unit de
  riesgo alto, crítico o L5 necesita Quality Plan V2. Nilo no inventa comandos
  de prueba ni permite cerrar esa certificación sin validaciones reales.

## 4.1.4

- Los prompts de todos los roles ahora traducen gates y bloqueos en decisiones
  breves para el propietario: decisión concreta, impacto, recomendación,
  opciones y consecuencia de no decidir. No exponen jerga interna como
  sustituto de la decisión.
- `roles:doctor` detecta prompts instalados que omiten este protocolo. La guía
  operativa documenta sus límites y cuándo el agente debe actuar sin preguntar.

## 4.1.3

- Las delegaciones ahora entregan un contrato de lanzamiento que impide heredar
  silenciosamente el modelo del orchestrator. Para Claude, un perfil nativo
  puede fijar automáticamente el modelo y esfuerzo por rol.
- `nilo agents:profiles:sync` genera los perfiles Claude únicamente cuando se
  invoca de forma explícita. `init`, `upgrade` y las sesiones no crean ni
  restauran `.claude`; si un perfil existente difiere, la sincronización falla
  en vez de sobrescribirlo.
- Codex conserva el contrato explícito de `model` y `reasoning_effort` al
  lanzar subagentes; no se genera una carpeta de configuración de Codex.

## 4.1.2

- Crear units, corregir su riesgo y escribir la jerarquía de trabajo ahora exige
  una delegación activa de `planner`, un claim vigente y un contexto de
  planificación coincidente. Las operaciones sin esa autoridad fallan cerradas.

## 4.1.1

- Se retira el catálogo opcional `/.Nilo/upgrades`: `status` y `work:list` ya
  no lo leen ni muestran upgrades derivados de sus documentos.

## 4.1.0

- Las code units sólo corren desde contratos persistidos; sus entradas CLI no
  contaminan el diff candidato y la auditoría queda ligada al candidato exacto.
- El carril local no aislado exige un grant externo firmado y declara cuando la
  integridad de red no puede verificarse.
- La distribución privada incluye guías de instalación, actualización,
  recuperación, triage de feedback y arquitectura del producto.
- Antes de empaquetar un release, Nilo ahora exige notas actualizadas para toda
  modificación distribuible desde el tag semver anterior.

## 4.0.0

- Distribución privada documentada: instalación desde un tarball verificado,
  actualización separada del estado `.Nilo/` y recuperación con backup.
- Se documentan el recorrido de releases privados, el token de sólo lectura, el
  triage local de feedback y la arquitectura actual del producto.

## Regla para cada release futuro

Toda modificación distribuible debe añadir o actualizar una sección con la
versión exacta de `package.json`. Describe el cambio visible, sus límites y
cualquier paso de instalación, migración, seguridad o recuperación que cambie.
No copies el diff: explica el efecto para quien instala u opera Nilo.

`npm run verify:release-docs` compara el árbol que se va a publicar con el tag
de release anterior. Si detecta código, plantillas, assets, skills, binario o
metadatos de paquete modificados y esta nota no fue actualizada con la versión
actual, falla cerrado. `prepublishOnly` ejecuta esa verificación antes de crear
el tarball.
