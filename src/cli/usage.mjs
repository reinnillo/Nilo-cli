import { t } from "#core/texts";
import { VERSION } from "#core/version";

/**
 * La ayuda de la CLI y lo que se lee de ella (TR1, 1.7.3). Es la fuente de qué
 * comandos hay y qué flags lleva cada uno: quien sólo necesita saber eso (la
 * versión, la ayuda, comprobar un comando) no carga ningún módulo de trabajo.
 */
export const help = `Nilo ${VERSION}

Uso:
  nilo help [COMANDO|GRUPO] [--all]
    La ayuda corta, la de un comando (tambien nilo COMANDO --help) o la de un grupo; --all, este texto.
  nilo setup [--project PATH]
    Prepara un proyecto para trabajar con Nilo, paso a paso delante de su propietario: mira que falta, enseña lo que va a hacer, lo hace tras un si
    (la orden nilo si se abrio con npx, un agente si no hay ninguno y Nilo en la carpeta), lo comprueba, conecta otras
    cuentas y dice como empezar. Dejarlo antes del si no escribe nada. npx nilo-cli lleva aqui en una carpeta sin preparar. El programa se instala una vez por equipo.
  nilo init [--project PATH] [--name NAME] [--scm git|none] [--dry-run]
    Sin --scm, git si la raiz es la de un repositorio y none (instantaneas de Nilo en .Nilo/scm/) si no hay
    ninguno; dentro de un repositorio que no empieza en la raiz, se instala en su raiz o se pide --scm none.
    Al terminar dice lo que falta del entorno (Node 20, git, GitHub CLI), para que lo usa Nilo y como tenerlo;
    no instala herramientas. Explorar el proyecto es opcional: Nilo lo propone al terminar el primer trabajo (nilo explore).
  nilo mount [mismas opciones que init]
    Es init con otro nombre.
  nilo scm:use --provider git|none [--project PATH]
    Cambia el control de versiones del proyecto. none toma la instantanea base de lo que hay, salvo lo que
    reservan las units en marcha, que cuenta como cambio suyo; git exige que la raiz sea la de un repositorio.
  nilo scm:status [--project PATH]
    El control de versiones, su cabeza (commit o instantanea) y lo que esta sin congelar fuera de .Nilo;
    con repos anidados, agrupado por el repo que contiene cada ruta y su proveedor (repositories). Sin git,
    withheld nombra los ejemplos de configuracion que no se guardan porque llevan dentro lo que parece una clave.
  nilo scm:commit --path PATH [--path PATH] --summary TEXT [--project PATH]
    Congela esas rutas tal como estan, y solo ellas, cada una en el repo que la contiene: un commit por repo
    git y una instantanea en la raiz sin git. Con repos anidados, commits dice que commit hizo cada repo. Sin git,
    un fichero de credenciales (.env*, claves privadas; no .env.example) es entorno y no se congela (SCM-PATH-EXCLUDED), y HEAD
    y las instantaneas llevan su diario: lo cambiado fuera de la CLI se rechaza con SCM-STORE-OUT-OF-BAND.
  nilo doctor [--project PATH] [--probe]
    Con --probe repite la prueba de instalacion de la autonomia a traves del timer y la guarda.
  nilo validate [--project PATH] [--scope global-health|integrity]
    Comprueba que la configuracion, el estado y los contratos del proyecto son validos; falla (exit 1) si algo no lo es.
  nilo agents:integration [--project PATH] [--apply] [--remove]
    Integracion de agente con Claude Code, activa por defecto (init la instala y upgrade la activa): hooks que
    reinyectan el estado de next al abrir sesion (incluido tras /clear), en cada turno y antes de compactar; un
    gate que consulta el write_set al editar (deniega fuera con el comando que lo resuelve y deja al host decidir
    lo demas; nunca pregunta ni autoaprueba); la autonomia de la sesion (sigue sin el propietario mientras el trabajo avance); el indice
    comun de .Nilo/memory al iniciar agentes; la statusline que mide el contexto real; los comandos de
    Nilo autorizados con una regla por shell, Bash(nilo:*) y PowerShell(nilo *); y el env de los agentes. Todo va a
    .claude/settings.local.json, que lleva rutas de esta maquina y no se comparte; de .claude/settings.json se
    quitan las entradas de Nilo y se conserva lo ajeno, y de .mcp.json el servidor nilo de versiones viejas. Una
    statusline previa se guarda y --remove la restaura; la ruta de memoria que escribio Nilo se retira al actualizar.
    Para Codex escribe .codex/hooks.json (autonomia y apertura de sesion; va al .gitignore) y, en
    .codex/config.toml, [features] default_mode_request_user_input = true y [shell_environment_policy.set]
    NILO_PROVIDER = "codex", sin tocar lo ajeno. Codex los carga en un proyecto de confianza y tras aprobarlos
    en /hooks (otra vez si cambian). .codex/rules/nilo.rules (tambien en el .gitignore) deja correr las ordenes de
    Nilo fuera del encierro de Codex, como en Claude Code. En Codex el PreToolUse protege escritura y Git; la identidad y credenciales
    de un run de rol salen de su entorno. El estado llega al abrir, tras compactar y, si cambio, en cada mensaje.
    Nilo reconoce a los agentes que Codex abre por su cuenta.
  nilo agents:hooks:sync [--project PATH] [--apply]
    Alias de agents:integration.
  nilo report [--project PATH]
    Parte de ausencia: units que cambiaron, commits, preguntas del Human-Gate sin responder y paso actual desde la
    ultima vez que el propietario escribio. Sale del estado de Nilo y de git, no de la conversacion. Incluye la
    autonomia: la lista autorizada, los despertares de nilo wake, lo que hizo cada sesion desatendida, lo de riesgo
    alto que se aprobo y quien lo juzgo (risky_approved), y los tokens de cuenta a punto de caducar.
  nilo agents:autonomy [--project PATH] [--on|--off] [--presence-minutes N]
    Activa o desactiva el trabajo autonomo del proyecto y fija cuantos minutos sin mensajes del propietario
    cuentan como ausencia (10 por defecto). Sin flags, muestra la configuracion.
  nilo autonomy:hook [--project PATH]
    Uso interno del hook de autonomia (Claude Code y Codex): lee la entrada del hook por stdin y escribe su respuesta.
    En UserPromptSubmit registra la presencia del propietario y anade lo que la memoria sabe de su mensaje; en Stop
    hace seguir a la sesion con el paso de next.
  nilo autonomy:setup --initiatives ID[,ID...] [--type server|pc] [--account PROVEEDOR:CUENTA] [--project PATH]
    Todo lo de la maquina en un paso, para la sesion cuando el propietario dice que si: el tipo (el dado o el detectado),
    la cuenta (la dada o la de la CLI de la sesion, :default), comprobada antes de instalar; el registro y el timer
    con su PATH, su linger y su prueba (si falla, se detiene), y la lista autorizada. Se niega en una sesion desatendida.
  nilo autonomy:offer --decline|--later [--project PATH]
    La respuesta del propietario a la propuesta de autonomia de next (autonomy_offer): --decline no la vuelve a
    proponer en el proyecto; --later la propone de nuevo a los 7 dias. La corre la sesion, no el propietario.
  nilo autonomy:install --type server|pc --account PROVEEDOR:CUENTA [--token-created FECHA] [--project PATH]
    Registra el proyecto en esta maquina (NILO_HOME/machine.json) con la cuenta de IA con que trabaja (claude:cuenta-a,
    codex:default; sin tokens: el de cada cuenta lo pone el propietario en NILO_HOME/accounts/PROVEEDOR@CUENTA.env) y
    escribe el timer del sistema que corre nilo wake: systemd con Persistent=true en Linux, el Programador de tareas en
    Windows, launchd en macOS. Reinstalar no duplica. Instalar no activa la autonomia. NILO_WAKE_DISABLED=1 en el entorno
    o en NILO_HOME/autonomy.env la apaga por encima de todo. --token-created AAAA-MM-DD registra cuando generaste el
    token de la cuenta (claude setup-token dura un ano): doctor y el parte avisan desde 30 dias antes. No hay umbral de
    uso del plan: Claude Code no lo expone a un proceso; la autonomia puede consumir el cupo disponible.
  nilo account:connect [NOMBRE] [--provider claude|codex] [--folder] [--token-created FECHA]
    Sin nombre, te guia: que cuentas hay, conectar otra y dar un ano de acceso a la que ya tienes iniciada.
    Con nombre, conecta una cuenta tuya con ese nombre corto, una sola vez. En Claude abre su inicio de sesion que dura un ano y un
    fichero para que pegues el token: Nilo comprueba que funciona, anota cuando caduca y no lo ensena. Repetirlo lo
    renueva, y el anterior solo se sustituye si el nuevo funciona. --folder (en Codex, siempre) le da su propia carpeta
    e inicio de sesion. --token-created AAAA-MM-DD solo anota la fecha de un token que ya esta guardado. Lo hace el
    propietario en su terminal.
  nilo account:offer --later DIAS | --decline
    La respuesta a lo que Nilo propone sobre tus cuentas al instalar, al actualizar o al abrir una sesion (conectar otra
    o repartir los agentes entre las que tienes): que vuelva a preguntar dentro de esos dias, o que no pregunte mas.
    nilo account:connect y nilo account:share sirven siempre.
  nilo account:use NOMBRE [--provider claude|codex] [--project PATH] [--terminals] [--dry-run] | --off
    Cambia la cuenta principal y los proyectos que usaban la anterior, sin volver a iniciar sesion; con --project, solo
    ese. Vale un nombre corto si no es ambiguo. Abre una terminal nueva para ver si entra con ella; si no, te pregunta y
    pone una linea al final de su perfil (sin secretos). --terminals lo hace sin preguntar. Lo que ya esta abierto
    termina con su cuenta. --off quita esa linea y no cambia de cuenta. Tus perfiles solo los cambias tu, no un agente.
  nilo account:list
    Tus cuentas en esta maquina: cual es la principal, que proyectos la usan, cual usa esta terminal, cuando caduca y
    cuanto cupo lleva gastado. A las de Claude se lo pregunta, sin gastar, si su lectura tiene mas de diez minutos.
  nilo account:share [NOMBRE...] [--all] [--off] [--project PATH]
    Entre que cuentas reparte Nilo los agentes: las que nombres, o todas con --all. Cada agente va a la que tiene mas
    margen: lo que le queda de cupo, lo que falta para que se renueve y los agentes que ya tiene. Una unit sigue en su
    cuenta mientras pueda. Vale en todos tus proyectos de esta maquina. Lo que fijaste con profile:set --executor manda:
    dice que agentes son y la orden para soltarlos. --off deja todo como antes; sin nada, dice como esta.
  nilo account:remove NOMBRE [--provider claude|codex] [--dry-run]
    Olvida una cuenta que nadie usa. Su carpeta, si la tiene, no se borra.
  nilo autonomy:uninstall [--project PATH]
    Quita el proyecto del registro; sin proyectos, quita tambien el timer y el registro.
  nilo autonomy:inspect:on [--project PATH]
    Enciende la inspeccion diaria del proyecto registrado (apagada por defecto y al instalar; reinstalar conserva lo
    elegido). Es un vigilante aparte: corre una vez al dia aunque la autonomia de initiatives este apagada, sin
    escribir codigo ni commitear (sus permisos se lo niegan) y sin crear trabajo: deja el resumen para que el
    propietario decida (inspect:decide). Activar la autonomia no la enciende. Un proyecto sin registrar es un error.
    Se niega en una sesion desatendida.
  nilo autonomy:inspect:off [--project PATH]
    Apaga la inspeccion diaria del proyecto: wake no la lanza y la sesion de inspeccion en curso termina en el
    siguiente latido de su supervisor. Los hallazgos y la initiative de mantenimiento ya creados se quedan. Se niega
    en una sesion desatendida.
  nilo autonomy:on --initiatives ID[,ID...] [--dry-run] [--project PATH]
    Autoriza las initiatives indicadas, en ese orden, para la sesion desatendida: trabaja la primera con algo ejecutable
    y pasa a la siguiente solo mientras una espera al propietario. Al terminar la lista se apaga sola; sin final de
    hora, puede gastar el cupo disponible (el tope por sesion, la pausa por cupo y autonomy:off la frenan). Rechaza
    --daily, --zone y las fechas (AUTONOMY-SCHEDULE-RETIRED). Se niega en una sesion desatendida. La respuesta trae
    preview: las units del primer lote (con el tope de lo desatendido), su rol, modelo y esfuerzo, y los tokens medios
    por unit terminada de ese rol (o sin datos); con --dry-run da solo eso, sin encender nada.
  nilo autonomy:takeover --session-id ID [--project PATH]
    El relevo: sigues tu con lo que hacia la sesion desatendida. Su supervisor la termina en el siguiente latido, lo que
    dejo a medias (claims de sus subagentes, delegaciones abiertas) se suelta para que tu sesion lo retome, sus
    initiatives pasan a tu sesion y la respuesta trae el paso de next donde quedo. Tu chat abierto no la detiene: solo
    esto o autonomy:off. Se niega en una sesion desatendida y sin una desatendida viva.
  nilo autonomy:off [--project PATH]
    Apaga la autonomia del proyecto; la sesion en curso termina en el siguiente latido. Solo lo hace el propietario.
  nilo resume:on [--project PATH]
    Al agotarse el cupo de una conversacion tuya que trabaja una initiative, Nilo espera a la hora en que vuelve y
    sigue esa misma conversacion, solo con esa initiative, en su rama y sin publicar, desplegar ni borrar nada. Si
    vuelves antes no hace nada, y sobrevive a un reinicio. Apagado por defecto. Se niega en una sesion desatendida.
  nilo resume:off [--project PATH]
    Lo apaga, anula lo que estuviera esperando y detiene lo que se hubiera reanudado. Las citas y su hora se ven en
    autonomy:status. Se niega en una sesion desatendida.
  nilo resume:run
    Uso interno: lo corre el temporizador del sistema a la hora en que vuelve el cupo.
  nilo initiative:priority --initiative ID --priority N|none [--project PATH]
    La prioridad de una initiative, la fija el propietario: del 1 (lo primero) al 9, o none para quitarla. Una
    initiative sin prioridad va detras de las que la tienen; a igual prioridad, por id. next trabaja en ese orden y
    wake elige entre proyectos con la misma regla. Reescribir el arbol no la cambia, y se niega en una sesion
    desatendida: si el orchestrator cree que debe cambiar, lo pregunta en el Human-Gate.
  nilo stream:list [--project PATH]
    Los frentes (las initiatives que nacieron de un mismo pedido), cada uno con sus initiatives y las units cerradas
    sobre el total. Una initiative anterior sin frente es un frente de una hasta que se agrupe.
  nilo stream:assign --stream ID [--title TEXT] --initiatives A,B [--project PATH]
    Agrupa initiatives existentes en un frente, nuevo (con --title) o existente. Se aplica cuando el propietario
    confirma la agrupacion.
  nilo stream:pause --stream ID[,ID...] | --all [--except ID] [--reason TEXT] [--session-id ID] [--project PATH]
    Pausa frentes, del propietario y en una sesion atendida: salen de next para todas las sesiones, de CURRENT.json,
    de la autonomia y de wake, sin tocar sus units; lo reclamado termina su paso. next, report, stream:list y la vista
    los ensenan en pausa con su avance, desde cuando y por que. --all pausa todos los activos salvo --except, cuando
    algo urgente pasa delante; cada uno se retoma con stream:resume.
  nilo stream:resume --stream ID [--project PATH]
    Retoma un frente en pausa: vuelve a next con sus units como quedaron.
  nilo wake
    El tick que corre el timer del sistema, sin modelo: con la autonomia activa, sin el
    apagado de administrador, en una PC inactiva y enchufada, y por proyecto sin el propietario presente, con la
    cuenta sin pausa y con trabajo ejecutable en next, abre una sesion desatendida (claude -p o codex exec con la
    cuenta del proyecto) supervisada como un run, con el tope de tiempo de la maquina. Sin trabajo
    de initiatives, con la inspeccion del proyecto encendida (autonomy:inspect:on) y vencida (una vez al dia; tras un
    apagado, una sola), abre la sesion de inspeccion, que su supervisor termina si se apaga la
    inspeccion; si no, el motivo es inspect-off o inspect-not-due, u owner-waiting si lo ejecutable espera respuestas
    del propietario (con sus initiatives y preguntas), o budget si el automatico llego al corte de agent_runtime.budget
    (no lanza nada hasta que lo gastado sale de la ventana). Deja un registro de cada despertar en NILO_HOME/wake.
  nilo wake --probe
    La prueba de instalacion: la corre la unidad hermana del timer, con su entorno. No decide ni lanza trabajo:
    resuelve la CLI de cada cuenta registrada y nilo, y desacopla un hijo que late tras terminar wake.
    autonomy:install la arranca y guarda su resultado.
  nilo wake:probe-beat --wake-pid PID --after-ms MS
    Uso interno: el hijo de la prueba de instalacion. Espera a que termine wake, deja pasar MS y escribe su latido.
  nilo chat:connect [CANAL]
    Habla con Nilo desde tu celular: conecta un canal en tu terminal, paso a paso. Sin CANAL ensena los que hay.
  nilo chat:disconnect [CANAL]
    Corta un canal: Nilo deja de leerlo en el acto y anula su acceso. Tus conversaciones siguen en este equipo.
  nilo chat:open [ID] [--project PATH]
    Sigue en tu terminal una conversacion que empezaste en el celular, con su cuenta y todo lo hablado. Sin ID ensena las del proyecto y eliges. Mientras la tengas abierta, el chat espera.
  nilo chat:project [--allow|--deny] [--secrets|--no-secrets] [--show RUTA] [--hide RUTA] [--project PATH]
    Abre este proyecto al chat (--allow) o lo cierra (--deny); ninguno se alcanza hasta que lo abres. Desde el chat el agente ve su proyecto y nada mas. --show le ensena otra carpeta de solo lectura (un gestor de paquetes en tu carpeta personal); --hide la quita.
    Los ficheros con claves del proyecto (.env, *.key...) estan tapados para el; --secrets los deja leer a sus programas, si por ejemplo las pruebas no arrancan sin ellos, y --no-secrets los vuelve a tapar.
  nilo chat:project --allow --all [--yes]
    Abre al chat todos tus proyectos de este equipo de una vez: los ensena, quitas los que no quieras y abre los demas. Sin una terminal solo dice cuales abriria, salvo con --yes. Los que instales despues no se abren solos.
  nilo chat:notify [--only questions,endings,accounts|--all|--off] [--brief|--full]
    Que te escribe Nilo sin que preguntes: las preguntas que esperan tu decision, lo que termina mientras no estas y las cuentas sin cupo o sin sesion. Por defecto, todo. --brief no ensena la pregunta en el aviso, solo que hay una.
  nilo chat:status
    Si Nilo escucha tus chats, desde cuando, cuando contesto cada canal y que hacer si no. Si nadie escucha, lo vuelve a poner.
  nilo chat:listen
    Uso interno: el proceso que escucha los canales conectados. Lo arranca cada minuto el temporizador nilo-chat-listen y, si ya hay uno, sale.
  nilo chat:turn --conversation ID
    Uso interno: el proceso de un turno de chat. Abre la CLI de la conversacion en su proyecto y guarda lo que cuenta.
  nilo unattended:supervise --run SESION [--project PATH]
    Uso interno: el supervisor desacoplado de una sesion desatendida (late, la termina si se apaga la autonomia o
    entra el propietario y deja su final).
  nilo wake:runs [--since FECHA] [--project PATH]
    Los despertares de nilo wake, del mas reciente al mas antiguo (los 20 ultimos sin --since): su resultado
    (skipped, launched o failed), el motivo de cada proyecto y la sesion desatendida que lanzo.
  nilo autonomy:status
    La maquina: su tipo, cada proyecto con su cuenta, su lista autorizada y su inspeccion, el timer y el apagado
    de administrador.
  nilo hub:init --remote URL [--project PATH]
    Crea el hub en un repo Git privado vacio y une esta maquina: el clon vive en NILO_HOME/hub y la configuracion en
    NILO_HOME/hub.json. El hub es la memoria comun de las maquinas del propietario: cada una escribe solo sus rutas
    (nodes/MAQUINA, projects/PROYECTO de los que es casa, el encargo de sus initiatives compartidas y sus partes) y
    nada con forma de secreto. Con --project, publica tambien ese proyecto. Un remoto con historia ya es un hub:
    hub:join. Se niega en una sesion desatendida.
  nilo hub:join --remote URL [--project PATH]
    Clona el hub y une esta maquina con su ficha; cada maquina usa su propia clave de despliegue, revocable sola. Un
    remoto vacio todavia no es un hub: hub:init. Se niega en una sesion desatendida.
  nilo hub:sync [--project PATH]
    Baja lo de las demas maquinas y sube lo propio: commitea solo sus rutas, rebasa sobre el remoto y, si otra maquina
    subio entre medias, vuelve a bajar y rebasar. Un cambio fuera de sus rutas o con material sensible se rechaza
    antes de commitear (HUB-SYNC-REFUSED). Con --project, anade ese proyecto a los que publica esta maquina.
  nilo initiative:share --initiative ID --part PROYECTO --objective TEXT --session-id ID [--contract ID] [--project PATH]
    Comparte una initiative local con un proyecto de otra maquina del hub: deja en el hub el encargo de su parte
    (initiatives/PROYECTO.INITIATIVE/request/PARTE.json), con el objetivo y el contrato que se espera que publique.
    Esta maquina no entra en la otra ni planifica por ella: la otra lo toma en su wake y lo trabaja con su propia
    cuenta. Repetirlo igual no cambia nada; con otro objetivo o contrato es un encargo nuevo (otra revision), que es
    como se corrige un contrato que no sirve. Devuelve la dependencia part:COMPARTIDA/PARTE que una unit de la
    initiative pone en su depends_on para esperar la entrega.
  nilo hub:part:deliver --share ID --session-id ID [--contract ID] [--project PATH]
    La parte marca su entrega, con la sesion de su orchestrator: si el encargo esperaba un contrato, tiene que estar
    publicado por este proyecto en el hub (hub:contract:publish) y se entrega con su huella. Publica el estado de la
    parte; en la maquina del coordinador, las units que la esperaban (depends_on part:COMPARTIDA/PARTE) quedan listas.
    Mientras no entrega, cada sincronizacion publica en que esta: trabajando, en pausa hasta X o esperando al
    propietario, y next del coordinador lo dice.
  nilo hub:report
    El parte de todas las maquinas, desde cualquiera: baja lo ultimo del hub (sin red, lo ultimo que bajo, y lo dice)
    y junta lo que cada una publico en su ficha: las preguntas del Human-Gate que esperan al propietario en sus
    proyectos, con en que maquina se responden, y su parte (autonomia, despertares y sesiones desatendidas).
  nilo hub:show [--machine ID] [--project-id ID] [--contract PROYECTO/ID]
    El detalle del hub, de lo ultimo que bajo esta maquina: la ficha entera de una maquina o de un proyecto, o un
    contrato; sin flags, el indice entero (una linea por maquina, proyecto y contrato). Al abrir sesion, SessionStart
    inyecta ese indice dentro de un presupuesto fijo y nombra lo que no cupo («N mas: nilo hub:show»).
  nilo hub:contract:publish --id ID --from FILE [--project PATH]
    El proyecto que expone publica en el hub el contrato de lo que ofrece a otros proyectos (FILE: un objeto JSON
    con lo que el consumidor necesita: operacion, peticion y respuesta, identidad, autorizacion, red), con la
    revision de su codigo y la huella de su contenido. Republicar lo mismo no cambia nada; otra revision lo
    reemplaza y quien lo anclo lo ve como cambio. Nada con forma de secreto (HUB-SENSITIVE).
  nilo hub:contract:read --project-id ID --id ID [--pin] [--project PATH]
    Lee del hub el contrato de otro proyecto (antes baja lo ultimo; sin red, lo ultimo que bajo) y comprueba su
    huella: uno alterado no valida (HUB-CONTRACT-TAMPERED). --pin lo ancla en .Nilo/knowledge/hub-contracts; uno
    ya anclado con otra huella no se pisa (HUB-CONTRACT-PINNED): el cambio se revisa antes.
  nilo owner:show [--project PATH]
    Perfil efectivo del propietario: usuario (~/.nilo/OWNER.md, o NILO_HOME) fusionado con el del
    proyecto (.Nilo/OWNER.md), su estado (absent|empty|confirmed|drift), identidad, contacto y redes.
  nilo owner:set --scope user|project [--field CLAVE --value VALOR | --from FILE] [--apply] [--project PATH]
    Unica via de escritura del perfil: conserva la prosa y registra el hash del frontmatter. VALOR se
    lee como JSON si lo es (null borra el campo); CLAVE admite puntos (accounts.trabajo). --from lee un
    objeto JSON de la instalacion y valida todos los cambios juntos. Sin --apply muestra una vista previa.
    Sin --field ni --from reconfirma el contenido actual tras revisar una edicion que causo deriva.
    El perfil del proyecto es privado: Git debe ignorarlo y no rastrearlo si contiene datos personales.
    El perfil no aporta identidad a quien aprueba: sin --approved-by, la decision
    queda a nombre del agente del claim o de --agent-id (approver.source: flag|agent).
  nilo git:identity:show [--repository PATH] [--project PATH]
    Con varios repos bajo la instalacion, uno por repo (--repository, una ruta dentro de uno, lo acota).
    Que cuenta de GitHub es duena de este repo y por que (git_account del proyecto, o la primera regla del
    perfil de usuario por remoto, ruta o defecto), la configuracion efectiva con su ambito y si gh tiene
    sesion para ese login. Nunca imprime tokens.
  nilo git:identity:apply [--repository PATH] [--project PATH] [--apply]
    Fija en .git/config del repo (git config --local, nunca --global) el autor, la firma si el perfil la
    pide y la credencial de su cuenta: con https, un helper local que reinicia la lista y entrega el token
    que gh tiene para ese login; con ssh, core.sshCommand con su clave e IdentitiesOnly. Sin --apply, preview.
    Nunca ejecuta gh auth switch. Si gh no tiene sesion para ese login, dice que ejecutar (! gh auth login).
  nilo git:credential --login LOGIN --action get|store|erase
    Helper de credencial que instala git:identity:apply; lo invoca Git, no el agente.
  nilo git:hooks:install [--project PATH] [--apply]
    Opt-in: instala pre-commit y pre-push donde Git los busca (core.hooksPath si existe, como husky) y
    encadena el hook que ya hubiera, sin sustituirlo. Bloquean un commit o un push cuyo autor, committer o
    credencial no es la cuenta del repo, con el comando que lo arregla. Sin perfil no bloquean nada.
  nilo git:identity:check [--repository PATH] [--project PATH] [--apply]
    Lista los commits sin publicar (@{upstream}..HEAD o, sin upstream, los que ningun remoto alcanza) cuyo
    autor o committer no es la cuenta del repo, y propone corregirlos con un rebase que los reescribe con esa
    identidad. Solo lo aplica con --apply y el arbol limpio. Los ya publicados se informan y no se tocan.
  nilo git:identity:guard --hook pre-commit|pre-push|claude [--command TEXT] [--agent-id ID --session-id ID] [--repository PATH] [--project PATH]
    La comprobacion que ejecutan esos hooks y el de Claude; no la invoca el agente.
  nilo next [--project PATH] [--session-id ID] [--transcript PATH] [--context-tokens N --context-limit N] [--write-path PATH [--agent-id ID]] [--compact] [--full] [--detail SECCION]
    Responde "que toca ahora": unit activa, claim, bloqueos y el comando exacto
    siguiente, calculado del estado persistido. Es la fuente de verdad del agente
    y reemplaza inferir el paso desde la documentacion. Una unit retenida por una
    pregunta del Human-Gate no se elige mientras haya otro trabajo.
    --session-id identifica esta conversacion: sin el, next no atribuye una sesion historica ni su autoridad.
    --write-path anade el veredicto del gate de escritura para esa ruta (allow|deny), sin registrar nada; sin --agent-id, el del orchestrator.
    --compact (o NILO_AGENT=1) da el estado en JSON de una linea, sin ruta absoluta
    ni textos fijos (precedencia y politica de sesion). --full devuelve el payload completo.
    En la compacta, lo de otras initiatives (bloqueos, units en curso, bloques, dependencias) va contado en
    elsewhere; --detail blockers|in_flight|blocks|external_needs|blocked_dependencies da esa seccion entera.
  nilo memory:add --name SLUG --description TEXT --body TEXT [--type user|feedback|project|reference] [--path PATH]
    [--topic TEMA] [--core] [--applies-to RUTA] [--card TEXTO] [--signal TROZO] [--class rule|procedure|decision|fact|status] [--work ID] [--project PATH]
    Escribe o reescribe una entrada de la memoria del proyecto (.Nilo/memory/SLUG.md) y rehace MEMORY.md, la vista
    que Nilo entrega al iniciar agentes. Cada --path (repetible) es una fuente que el hecho cita: se guarda con su
    sha256, y reescribir la entrada lo renueva. Rechaza secretos y una descripcion que ya tiene otra entrada
    (MEMORY-DUPLICATE), y devuelve en similar las tres mas parecidas: si una dice lo mismo, actualiza esa con su
    nombre y borra la nueva. Un parecido no prueba equivalencia. La memoria no tiene tope: la vista lleva el nucleo (lo fijado con --core, las preferencias
    --type feedback y lo del propietario --type user) y el mapa de temas; lo demas se busca con memory:search.
    Cada entrada tiene un tema: --topic, o el repo bajo la raiz que contiene sus fuentes (varios: ecosistema;
    sin fuentes: general). Claude tambien puede guardar una nota con sus herramientas en esa carpeta: Nilo la comprueba igual.
    --card es su ficha (hasta 350 caracteres): que hacer, sus excepciones y antes de que hay que abrir la nota; se entrega
    cuando otro modelo la compara con la nota. --signal (hasta 4) es un trozo de la orden o la ruta que la llama; --class,
    como se usa, y --work, la unit o el bloque cuyo estado cuenta: al cerrarse, la nota sale del manual.
    --applies-to (repetible) es una carpeta, un fichero o un patron que la entrada rige, como la norma de una app o de una
    marca: llega entera a quien escribe ahi, lo audita o lo depura. Reescribirla sin el la deja igual; none lo quita.
  nilo memory:list [--project PATH]
    Cada entrada con su tipo, sus fuentes y si esta obsoleta o sus fuentes cambiaron; las descripciones repetidas
    son candidatas, no prueba de equivalencia; tambien muestra cuanto
    ocupa la vista que se entrega y que deja fuera. El PASS de un bloque marca obsoletas las entradas que
    citan lo que commitea si su contenido cambio, y next propone ponerlas al dia. Da tambien cuantas hay de cada tema.
  nilo memory:search "CONSULTA" [--topic TEMA] [--type user|feedback|project|reference] [--max N] [--project PATH]
    Busca en la memoria por nombre, descripcion, tema, rutas citadas y cuerpo, sin mayusculas ni acentos: cada
    resultado con su linea del indice, su tema y si esta obsoleta, y cuantas coinciden de cada tema (--max, 10).
  nilo memory:show NOMBRE... [--project PATH]
    Cada entrada entera, leida de su fichero, con su tema y sus fuentes.
  nilo memory:page PAGINA [--project PATH]
    Una pagina del manual: las notas de un tema, cada una con su ficha. Una nota sin ficha comprobada sale con su titulo.
  nilo memory:cards [--project PATH]
    Como esta el manual: cuantas notas tienen ficha comprobada, sus paginas, cuales no caben enteras y las pasadas hechas.
  nilo memory:cards:write [--max N] [--retry] [--project PATH]
    Escribe con un modelo las fichas que faltan y las compara con otro; solo guarda las que da por buenas, y no cambia lo
    que dice ninguna nota. Gasta tu cuenta. Si se corta, repetirla sigue donde iba; --retry vuelve a probar las rechazadas.
  nilo memory:cards:undo --id ID [--project PATH]
    Deja las notas como estaban antes de una pasada, salvo las que cambiaron despues.
  nilo memory:learn [--project PATH]
    Si la memoria acierta: cuantas notas abrieron los agentes este mes y el anterior, cuantas ya tenian delante, y que
    cambio Nilo para acertar mas.
  nilo memory:learn:run [--scheduled] [--project PATH]
    Busca ahora una mejora. Nilo lo hace solo al abrir una sesion, si hubo fallos nuevos y como mucho cada 12 horas. Cambia
    solo como llega una nota (otra senal, otra pagina o que su pagina vaya siempre), nunca lo que dice, y solo si acierta mas
    en las sesiones guardadas sin perder ninguna. No gasta tu cuenta. --scheduled la hace solo si toca.
  nilo memory:learn:undo --id ID [--project PATH]
    Deshace una mejora: las notas vuelven a como estaban, y no se vuelve a proponer.
  nilo memory:learn:on [--project PATH]
    Enciende la mejora de la memoria en este equipo; viene encendida.
  nilo memory:learn:off [--project PATH]
    La apaga. Lo que ya aprendio se queda.
  nilo memory:sync [--project PATH]
    Rehace el catalogo, el indice de busqueda y MEMORY.md desde las entradas sin cambiar sus contenidos.
  nilo memory:import [--project PATH]
    Trae a la memoria las notas que Claude guardo de este proyecto en su propia carpeta. Pasa las que no estan, dice
    cuales ya estaban y cuales llevan un secreto (sin ensenarlo), y da en to_judge las que se parecen a otra. Los
    originales no se tocan, y una nota ya tratada no vuelve.
  nilo memory:import:finish --response PATH [--project PATH]
    Aplica el juicio JSON del agente sobre las que se parecen: add, same, merge, discard o contradiction. Una
    contradiccion la decide el propietario: su respuesta va en owner_answer. Lo que falte sigue pendiente.
  nilo memory:import:list [--project PATH]
    Los traslados, con que fue de cada nota.
  nilo memory:import:restore --id ID [--project PATH]
    Deja la memoria como estaba antes de un traslado, si lo que trajo no cambio desde entonces.
  nilo memory:recover [--project PATH]
    Recupera una transaccion interrumpida sin sobrescribir cambios ajenos.
  nilo memory:review [--project PATH]
    Prepara o muestra la revision pendiente de memorias y sus fuentes. Compara cada entrada con sus vecinas mas
    parecidas de toda la memoria: primero las cambiadas y las de fuentes cambiadas, luego las demas por turno, y
    coverage.round dice cuanto lleva la vuelta y cuantas pasadas faltan. Un par ya juzgado no vuelve mientras
    ninguna de las dos ni sus fuentes cambien. Sin candidatos, termina sin llamar a un agente.
  nilo memory:review:check [--project PATH]
    Comprueba un lote acotado de fuentes como maximo una vez por hora, sin llamar a un agente.
  nilo memory:review:finish --response PATH [--project PATH]
    Aplica el juicio JSON del agente para cada par, conserva originales y deja dudas y contradicciones sin fusionar.
  nilo memory:review:restore --id ID [--project PATH]
    Restaura los originales de una revision si sus memorias fusionadas no cambiaron desde entonces.
  nilo note:add --title TEXTO --body TEXTO [--kind idea|mejora|error] [--topic TEMA] [--path PATH] [--origin TEXTO]
    [--project PATH]
    Guarda lo que queda para despues (una idea, una mejora o un error que no es prioridad, con lo investigado) como
    una nota en .Nilo/notes/N-NNN-titulo.md, abierta, con su numero y su tema; no es memoria ni un documento. Cada
    --path (repetible) es una fuente que cita, con su sha256. Rechaza secretos. Devuelve en similar las notas
    abiertas mas parecidas: si una trata lo mismo, amplia esa.
  nilo note:add --to N-NNN --body TEXTO [--path PATH] [--origin TEXTO] [--project PATH]
    Anade una observacion con su fecha a una nota que ya existe, en vez de abrir otra.
  nilo note:search "CONSULTA" [--topic TEMA] [--kind idea|mejora|error] [--status abierta|cerrada|todas] [--max N]
    [--project PATH]
    Busca notas por numero, titulo, tema, rutas citadas y cuerpo, sin mayusculas ni acentos; por defecto las abiertas.
  nilo note:list [--topic TEMA] [--status abierta|cerrada|todas] [--project PATH]
    Las notas por tema, con cuantas hay abiertas y cerradas de cada uno, y los numeros repetidos.
  nilo note:show N-NNN... [--project PATH]
    Cada nota entera, con su estado, su cierre y sus fuentes.
  nilo note:close N-NNN --resolved --evidence TEXTO [--path PATH] [--by TEXTO] [--project PATH]
    Cierra una nota como resuelta, con lo que la resolvio y como se comprueba (y las rutas que lo respaldan).
  nilo note:close N-NNN --discarded --reason TEXTO [--by TEXTO] [--project PATH]
    Cierra una nota como descartada, con el motivo.
  nilo note:close N-NNN --duplicate-of N-NNN [--by TEXTO] [--project PATH]
    Cierra una nota como duplicada de otra, que recibe su contenido como observacion.
  nilo note:reopen N-NNN [--by TEXTO] [--project PATH]
    Reabre una nota cerrada; el cierre queda como observacion.
  nilo note:import --memory NOMBRE | --doc RUTA [--title T] [--kind idea|mejora|error] [--project PATH]
    Pasa a una nota (contenido, fuentes y fecha) una entrada de memoria o un documento .md de .Nilo/docs/ que guarda
    algo para mas adelante, y retira el original en la misma operacion, archivado. Lo vigente no se pasa.
  nilo note:import:restore --id import-ID [--project PATH]
    Devuelve el original de un traslado a su sitio, sin sustituir lo que lo ocupe, y descarta su nota.
  nilo note:import:list [--project PATH]
    Los traslados hechos y los restaurados, y el indice de la memoria antes de la revision y ahora.
  nilo note:review [--max N] [--project PATH]
    Pasa por las fuentes de las notas abiertas desde donde quedo la anterior y da hasta 10 notas por comprobar (citan
    un fichero que cambio) con sus fuentes de ahora. Cierra las resueltas con su prueba; a las demas, note:add --to
    con lo comprobado, que renueva sus fuentes y les quita la marca.
  nilo memory:review:cancel --id ID [--project PATH]
    Cancela un juicio pendiente que ya no corresponde a los originales y permite preparar otro.
  nilo memory:review:history [--project PATH]
    Lista las ultimas 100 revisiones y sus identificadores.
  nilo memory:review:show --id ID [--project PATH]
    Muestra el informe de una revision, sus dudas, fusiones y medidas.
  nilo memory:reset-context --session-id ID [--project PATH]
    Descarta la huella de memoria de una sesion; la siguiente reanudacion recibe la vista de apertura otra vez.
  nilo memory:remove --name SLUG [--project PATH]
    Borra una entrada (la que se fundio en otra) y su linea de MEMORY.md.
  nilo explore --session-id ID [--project PATH]
    Abre la exploracion del proyecto con la sesion del orchestrator: la initiative exploracion-proyecto con una unit
    del explorer por grupo de dimensiones (infraestructura: topologia, despliegue y operacion; datos y seguridad;
    codigo: arquitectura, pruebas, metodologia, practicas e interfaz) en un mismo bloque, para lanzarlas en paralelo,
    cada una con las categorias de deteccion de sus dimensiones, sus sondas y la regla de solo lectura (el gate de
    escritura no las deja escribir fuera de .Nilo/), y la unit de planeacion que clasifica la sesion. La corrida queda en .Nilo/exploration/runs.json. Metodo: nilo guide explore.
  nilo explore:offer --decline|--later [--project PATH]
    La respuesta del propietario a la propuesta de explorar que trae next (exploration_offer): --decline no la vuelve
    a proponer; --later la recuerda solo antes de un plan grande. La corre la sesion. Si la quiere ahora: nilo explore.
  nilo explore:classify --session-id ID [--project PATH]
    La sesion del orchestrator lleva al Human-Gate, en un solo lote, cada hallazgo de la
    corrida que muta (una autorizacion) y cada mejora (una decision). Nilo compone cada pregunta de los campos del
    hallazgo, en palabras de todos los dias: que es, la prueba y que pasa si se hace. Las preguntas retienen la unit
    de clasificacion hasta que el propietario responda; el resto del flujo sigue.
  nilo explore:apply --session-id ID [--project PATH]
    Con el lote respondido, la limpieza autorizada entra al plan de exploracion-proyecto: una unit de codigo por tema
    (proxy, programas, definiciones, documentacion, publicado, datos, seguridad, restos) con las rutas de sus
    hallazgos, cuya aceptacion es explore:verify, y una unit de entrega por hallazgo que toca produccion, datos o algo
    vivo, que entrega su programa y su diff. Cada unit nace ligada a su autorizacion; una denegada no crea nada.
  nilo explore:verify --finding H-NNN [--project PATH]
    La aceptacion de una unit de limpieza (--finding repetible): la autorizacion sigue concedida y el efecto se ve.
    Lo publicado sin registrar sigue igual a lo que corre; lo demas cambio o ya no existe. Sale con 1 si no.
  nilo explore:report [--project PATH]
    Genera EXPLORACION.md en la raiz desde los hallazgos y las respuestas del propietario: los problemas reales, lo
    limpiado, lo que espera decision, lo no verificado con lo que falto y las mejoras por gravedad; repetida la
    exploracion, que se resolvio frente a la anterior. No se edita a mano: classify y apply lo regeneran, y next
    propone regenerarlo cuando el registro cambia.
  nilo inspect [--project PATH]
    La capa sin modelo de la inspeccion: corre las validaciones que el proyecto declara y, de cada ecosistema
    detectado, la compilacion, las pruebas y la auditoria de dependencias que no declare (cada orden con su limite de
    tiempo), el detector de material sensible sobre lo versionado y, otra vez, las sondas http que la exploracion ya
    registro contra esta maquina. Cada fallo es un hallazgo con huella en .Nilo/exploration/findings: repetido no se
    duplica, arreglado se resuelve, y uno que el propietario descarto no se reabre si no cambia. No gasta tokens. En
    una sesion desatendida se niega con la inspeccion del proyecto apagada (autonomy:inspect:on).
  nilo inspect:explore --session-id ID [--project PATH]
    La capa con modelo de la inspeccion, con la sesion del orchestrator: abre la initiative inspeccion-proyecto con
    un explorer por grupo que pida el alcance (codigo si algo cambio; el grupo de cada dimension que marco la capa
    sin modelo), cuyo brief lleva solo lo que cambio desde la linea base (el HEAD de la ultima pasada terminada) y lo
    que marco nilo inspect, y la unit que cierra la pasada con su resumen (inspect:triage). Sin cambios y con la capa sin
    modelo limpia no lanza nada; la primera vez, sin nada marcado, solo fija la linea base. Se niega con la
    exploracion o otra inspeccion en el plan, y en una sesion desatendida con la inspeccion del proyecto apagada.
  nilo inspect:triage --session-id ID [--project PATH]
    Cierra la pasada de la inspeccion sin decidir nada, con la sesion del orchestrator: cada hallazgo abierto queda
    pendiente del propietario, el resumen se reescribe en .Nilo/exploration/INSPECCION.md (por gravedad: que, prueba,
    impacto y propuesta) y la pasada con modelo en curso se cierra (su linea base avanza). Ningun hallazgo se vuelve
    trabajo aqui. Lo critico abre ademas un issue (wake). El hook del mensaje del propietario le plantea los
    pendientes una vez por conversacion y por cambio, y next los trae en inspection_pending.
  nilo inspect:decide --finding H-NNN --authorize|--decline|--later [--initiative ID] --session-id ID [--project PATH]
    La decision del propietario sobre un hallazgo que la espera, aplicada por la sesion del orchestrator: autorizado,
    se vuelve una unit del orchestrator que diagnostica y planifica su arreglo en la initiative que el elija
    (mantenimiento si no dice otra; un archivo que acumula, la reorganizacion); descartado, no vuelve mientras su
    detalle no cambie; --later lo deja en una nota (nueva, o la abierta que ya habla de lo mismo) y sale de la
    pregunta con la misma regla. Es la unica via de un hallazgo al trabajo. Se niega en una sesion desatendida.
  nilo explore:probe [--project PATH]
    El catalogo de sondas de la exploracion: cada tipo, que responde, sus parametros y en que plataforma corre.
  nilo explore:probe --type TYPE [--param NOMBRE=VALOR] [--query NOMBRE] [--url URL] [--project PATH]
    Corre la consulta fija de solo lectura del tipo (repos, containers, processes, ports, schedules, proxy, traffic,
    schema, storage, compare, usage, definitions, http, pm2env, db-read, browser) en esta maquina y la registra en .Nilo/exploration/probes/ con
    su id, hora, codigo de salida y el sha256 de su salida. Guarda un resumen y un extracto redactados: ningun secreto
    en claro. Sin Docker, sin permisos o sin logs queda unavailable con su motivo, y no prueba nada. --param
    (repetible) da cada parametro del catalogo. --host ya no existe (PROBE-HOST-RETIRED): Nilo no trabaja
    sobre otra maquina por ssh; esa maquina se inspecciona con el Nilo instalado en ella y lo publica en el hub.
    http admite --param fields=RUTA,RUTA sólo en exploration.http_fields por URL exacta. pm2env requiere
    --param process=NOMBRE_O_ID: presencia de variables y booleanos sólo de exploration.flags; sin cuerpo ni entorno.
    db-read --query NOMBRE ejecuta sólo exploration.queries.NOMBRE.command, autorizado por huella en el gate del
    proyecto; cambiar el comando pierde el permiso. Guarda salida redactada y huellas, nunca credenciales.
    browser --url URL exige exploration.browser.domains y el permiso por huella de exploration.browser.command.
    El comando recibe NILO_PROBE_URL y NILO_PROBE_OUT; entrega screenshot.png, console.json, failed-requests.json
    y accessibility.json. Guarda captura local, JSON redactados y huellas; si falta un fichero queda unavailable.
  nilo explore:finding --from FILE [--id H-NNN] [--agent-id ID] [--project PATH]
    Registra un hallazgo de la exploracion (o, con --id, reescribe uno que aun no esta en el Human-Gate). FILE trae
    dimension, category, class, severity, subject, title, proof, consequence, impact, action, mutates, effect,
    deletes, paths, smoke (lo que la verificacion prueba despues), missing, discovered y evidence ([{"probe": ID} o
    {"source": "ruta:linea"}]). Cada clase exige su prueba (FINDING-EVIDENCE-MISSING): publicado-sin-registrar
    una sonda compare con huellas iguales,
    trabajo-ajeno con huellas distintas, muerto una sonda de vida y una de trafico de 7 dias o mas sin personas,
    duplicado la vida y el trafico de cada instancia, caida-o-exposicion la ruta del proxy y su puerto,
    falsa-alarma la sonda que lo desmiente; una sonda unavailable no prueba nada. Lo que no se pudo probar va como
    no-verificado con missing. Lo que esta en la maquina y el proyecto no usa lleva belongs_to: equipo y relation (que se
    miro para saberlo), sin severity ni mutates: sale aparte en el informe. title, proof y consequence los lee el propietario: sin terminos tecnicos.
  nilo explore:finding --id H-NNN (--request SLUG|--rollback TEXT) [--project PATH]
    Anota la initiative que llevo al flujo una mejora aprobada, o la vuelta atras que dejo su limpieza.
  nilo explore:findings [--project PATH]
    Los hallazgos registrados, por numero.
  nilo view [--port N] [--no-open] [--foreground] [--project PATH]
    Abre en el navegador una pagina local con lo que hace Nilo, en que punto del flujo esta y que espera del
    propietario. La deja sirviendo en su propio proceso y devuelve la terminal con la URL; si ya hay una abierta,
    abre esa. Solo escucha en 127.0.0.1. --foreground la sirve en esta terminal hasta Ctrl+C.
  nilo view:allow [--project PATH]
    Da un codigo de un solo uso que caduca en 10 minutos: escribelo en la pagina de este proyecto y ese navegador podra contestar por ti. Solo sale en una terminal contigo delante.
  nilo view:browsers [--project PATH]
    Los navegadores que autorizaste para la pagina de este proyecto y cuando se usaron.
  nilo view:revoke [ID] [--project PATH]
    Deja de autorizar un navegador o, sin ID, todos los de este proyecto.
  nilo view --stop [--project PATH]
    Cierra la vista abierta del proyecto.
  nilo view --json [--project PATH]
    El estado del proyecto para su propietario en un solo modelo: que hace Nilo ahora, el flujo, el arbol con su avance,
    agentes, auditorias, Human-Gate, exploracion, despliegue y memoria. No escribe nada.
  nilo view --export FILE [--project PATH]
    La vista en un solo HTML que se abre sin servidor, con el estado de ahora dentro, para compartirla sin el repo.
  nilo top [--project PATH]
    El proyecto en vivo dentro de la terminal: las preguntas que te esperan, que se contestan ahi mismo, que agentes
    trabajan y cuanto llevan, lo gastado de cada cuenta y lo siguiente. Se sale con q. Solo para una persona delante
    de su terminal; nilo, sin nada mas, da el resumen en unas lineas.
  nilo status [--project PATH]
    La version instalada, si el proyecto es valido, sus units y sus claims. Lo que toca hacer lo dice nilo next.
  nilo context [--project PATH]
    El handoff del estado actual (unit, Human-Gate, objetivo, alcance, aceptacion y pruebas), calculado al pedirlo.
  nilo generate [--handoff] [--project PATH]
    Deja CURRENT.json al dia; con --handoff escribe ademas .Nilo/HANDOFF.md, que ya no se escribe en cada comando.
  nilo deploy:config [--command TEXT] [--verify TEXT] [--rollback TEXT] [--path FILE ...] [--project PATH]
    Como se despliega el proyecto tras el PASS de un bloque (config.deploy.command). Sin --command, el comando, su
    autorizacion y lo pendiente; con el, lo fija y pregunta su autorizacion una vez en el gate del proyecto
    (human-gate:list --initiative @proyecto). Un comando nuevo vuelve a pedirla. --verify: sale con 0 cuando lo publicado
    responde; --rollback: vuelve a lo anterior si no; --path: lo que git no guarda y hace falta al publicar desde el
    chat, que sale de una copia. Un valor vacio quita el suyo.
  nilo persona:config [--label TEXT] [--scope TEXT] [--command TEXT] [--project PATH]
    La cuenta de prueba con la que Nilo entra en el sistema real: como se llama (--label), para que sirve (--scope) y la
    orden que escribe su sesion (--command), con la cuenta dentro. Pregunta el permiso al propietario una vez en el gate
    del proyecto; cambiar algo vuelve a pedirlo. Sin opciones, la que hay.
  nilo persona:check [--project PATH]
    Saca una sesion de esa cuenta, dice si funciono y la borra. Nunca la ensena.
  nilo verify:config [--command TEXT] [--url URL] [--cleanup TEXT] [--project PATH]
    La prueba del proyecto que recorre el sistema publicado como un usuario, y en que direccion. Recibe NILO_LIVE_URL,
    NILO_LIVE_EVIDENCE (carpeta para sus capturas) y NILO_PERSONA_SESSION (fichero con la sesion de la cuenta de prueba);
    sale con 0 si todo funciona. Pregunta el permiso una vez en el gate del proyecto; cambiar algo vuelve a pedirlo.
    --cleanup: la orden que quita lo que la prueba creo, que recibe en NILO_LIVE_CREATED; un valor vacio la quita.
  nilo verify:live [--project PATH]
    Corre esa prueba una vez contra lo publicado (next lo propone tras cada despliegue) y guarda resultado, salida y
    capturas en el registro de los bloques publicados, sin la sesion. status FAIL sale con 1 y no se repite solo.
    Despues limpia, tambien si fallo; left dice lo que no se pudo quitar.
  nilo verify:clean [--project PATH]
    Repite la limpieza de lo que quedo en el sistema real.
  nilo verify:skip --id ID [--project PATH]
    En un proyecto que publica, una entrega no llega a DONE sin verify:live en PASS tras la ultima publicacion
    (DONE-LIVE-VERIFICATION-MISSING). Esto pregunta al propietario si se cierra sin probarlo; su si queda en el historial.
  nilo deploy [--project PATH]
    Despliega lo aprobado y commiteado que espera (next lo propone tras el PASS), una vez y desde la raiz. Sin la
    autorizacion del propietario no ejecuta nada (HUMAN-GATE-AUTHORIZATION-PENDING, DEPLOY-DENIED). El resultado y su
    salida van al registro de cada bloque; un fallo (status FAILED, exit 1) deja lo pendiente como estaba. Desde el chat
    se le ensena al propietario que commit sale, y publica ese con su «si».
  nilo project:pack [--name NAME] [--out DIR] [--leave PATH ...] [--project PATH]
    Guarda en una carpeta, cifrado, todo lo que el proyecto necesita para funcionar en otro equipo: programas, ficheros,
    datos y claves. Sirve para un compose en marcha con PostgreSQL y ficheros; lo que no entiende lo nombra y no guarda
    nada (REFUSED). Antes de darlo por bueno lo instala en un Docker vacio y sin internet y compara cada fichero y las
    filas de cada tabla. stays dice lo que no viaja. La clave queda en un fichero aparte (key) y no se ensena. No para
    nada: lo que entre despues de taken_at no va. --leave: deja atras un sitio de fuera del proyecto. Lee datos y claves,
    y desde una sesion pide antes el permiso del propietario.
  nilo project:rehearse --package DIR [--key FILE]
    Repite ese ensayo con un paquete ya hecho, en este equipo o en otro. El otro equipo, para instalarlo de verdad, solo
    necesita Docker: sh instalar.sh, dentro del paquete.
  nilo docker:on [--memory MB] [--cpus N] [--project PATH]
    Le da al proyecto su propio Docker, aparte del de este equipo (solo en Linux): el agente construye y prueba en el sin
    ver ni tocar los contenedores de los demas. Solo ve la carpeta del proyecto, con las claves tapadas. Se apaga tras 30
    minutos sin contenedores y se enciende al usarlo. Tope: un cuarto de la memoria (2048 MB como mucho) y la mitad de los
    procesadores, si no dices otro. use trae las lineas para tu terminal; el chat, las pruebas de Nilo y las sesiones nuevas
    de Claude ya lo usan. Lo que publica nilo deploy sigue yendo al Docker del equipo.
  nilo docker:status [--project PATH]
    Si el proyecto tiene su Docker, lo que gasta, que hay dentro y en que direccion se ve lo que abre. No lo enciende.
  nilo docker:off [--yes] [--project PATH]
    Lo quita con todo lo que guarda. Si hay algo dentro, primero dice que se pierde; con --yes lo borra.
  nilo ui:paths [--path PATTERN ...] [--project PATH]
    Rutas de interfaz (config.ui.paths): sin --path las lee; con --path las fija. Se reservan al UI/UX salvo una
    unit developer visual:false sin señales visuales (config.ui.visual_signals amplía las predeterminadas).
  nilo work:add --from FILE --session-id ID [--dry-run] [--project PATH]
    Crea una unit desde un JSON: goal, kind, risk, deliverable, depends_on, security, placement {initiative, phase,
    block} y, con kind=code, visual, code_unit sin id (objeto o ruta) y execution_profile. Cada nivel de placement es
    el número de un nodo existente ("P-000") o uno nuevo con sus campos: fase {title, kind, deliverable,
    exit_criteria}, bloque {title, scope: [rutas]}. Nilo numera los nodos y la unit, y los devuelve (ref, path).
    FILE cae dentro de la instalación. Devuelve todos los errores juntos (WORK-ADD-INVALID), cada uno con su campo y
    un ejemplo; --dry-run valida sin escribir. Qué va en cada campo y cómo partir el trabajo: nilo guide planning.
  nilo work:add --goal TEXT --kind general|code --session-id ID --initiative SLUG [--stream ID --stream-title TEXT]
    [--initiative-purpose TEXT --initiative-release TEXT] [--initiative-signals SIGNALS]
    [--phase P-000|--phase-title TEXT --phase-kind KIND --phase-deliverable TEXT --phase-exit-criteria TEXT]
    [--block B-000|--block-title TEXT --block-scope PATH...] [--risk LEVEL] [--read PATH] [--write PATH]
    La misma unit con flags. La ubicación es obligatoria (UNIT-PLACEMENT-REQUIRED): la initiative y, por nivel, un
    nodo existente o uno nuevo. No hay --id: la referencia la asigna Nilo.
    [--code-unit PATH] [--assigned-role ROLE] [--depends-on ID] [--deliverable code|report]
    [--accept TEXT] [--test COMMAND]
      Con --kind code el rol es developer aunque se omita; una general declara el suyo.
    [--deterministic true|false --ambiguity low|medium|high --architecture-dependency true|false]
    [--profile-justification TEXT] [--acceptance-isolated TEXT] [--independent-of ID=TEXT]
      El perfil de ejecución, obligatorio con --kind code.
    [--security-mode passive|active] [--security-phase discovery|mitigation-retest]
    [--surface NAME] [--rollback TEXT] [--safe-test COMMAND]
  nilo work:quick --session-id ID --goal TEXT --file FILE [--file FILE...] --test COMMAND [--accept TEXT...] [--read PATH...]
    [--risk low|medium] [--role developer|ui-ux] [--stream ID] [--model ID] [--dry-run] [--project PATH]
    El pedido pequeño, en una orden: crea la unit de código con su initiative, su bloque y su contrato derivados de lo que
    dices, la delega y devuelve la llamada que la lanza (delegation.launch). La entrega se juzga con --test al llegar, como
    cualquier otra. Se niega sin escribir nada (QUICK-NOT-SMALL) con más de 3 ficheros o un patrón, con riesgo alto o si
    toca lo que protege la arquitectura: eso se planifica con work:add. Si ahora no se puede lanzar, la unit queda
    registrada y not_launched dice por qué.
  nilo work:list [--project PATH]
    Las units vivas, con su estado, su riesgo y su ubicacion.
  nilo work:show --id ID [--project PATH]
    Una unit entera, viva o archivada, sin escribir nada: contrato, created_by y constancias, ubicación,
    dependencias con su estado, dependientes, run, claim y reserva vivos.
    Lista las units que todavia no viven en una fase y un bloque reales.
  nilo work:review [--project PATH]
    Revisa como estan definidas las units que ya existen, sin tocarlas.
  nilo work:definition-report [--project PATH]
    Las units abiertas que no llegan a lo que hoy exige work:add. No cambia nada.
  nilo work:update --id ID --from FILE --reason TEXT --session-id ID [--project PATH]
    Cambia una unit abierta con la sesion del orchestrator. FILE trae sólo los campos que cambian, con la
    forma de work:add --from: goal; en kind=code, code_unit (objeto o ruta; alcance, aceptación y tests se derivan de él),
    visual y execution_profile {deterministic, ambiguity, architecture_dependency, justification, y opcionales acceptance_isolated e
    independent_of, que justifican la revisión del plan}; en kind=general, read_set,
    write_set, acceptance, tests y assigned_role; risk (bajarlo exige que el alcance lo sostenga), deliverable, security,
    depends_on (la lista completa: cada dependencia nueva existe, no cierra un ciclo, no vive en una fase posterior y no
    retiene una unit en curso), structure_decision (por qué no se reorganiza ahora el archivo que acumula; null la quita)
    y placement {initiative, phase, block} (por nivel, un nodo existente o uno nuevo con lo que
    declara; se validan el árbol de destino y el de origen, y la unit conserva su número).
    Identidad (id, kind, created_*) y lo que escribe Nilo (status, relations, decisions, changes) se rechazan con
    WORK-UPDATE-FIELD. Cada cambio deja una entrada en changes[]: campos, valores anteriores, razón, agente y run. Si
    cambia el contrato con el run abierto, lo cierra FAILED (contract-amend): audita el contrato anterior. Al volver a delegarla se abre el nuevo.
    Si sólo amplía el alcance del code_unit (más write_paths o read_paths, menos forbidden_paths, max_files_changed
    mayor), el run sigue con su ronda (contract-widen) y la entrega reprobada por el alcance vuelve a juzgarse.
  nilo work:block:scope --block INITIATIVE/B-000 --add PATH [--add PATH...] --reason TEXT --session-id ID [--project PATH]
    Amplía las rutas que cubre un bloque, en vez de abrir otro y mover la unit (WORK-TREE-SCOPE). Pasa por el
    validador del árbol y deja constancia en el bloque (scope_changes). Se niega con su auditoría en curso
    (BLOCK-SCOPE-AUDITING), con units cerradas (BLOCK-SCOPE-CLOSED) o si lo añadido pisa la reserva viva de una unit
    de otro bloque (BLOCK-SCOPE-RESERVED).
  nilo work:interface --initiative ID --from FILE --session-id ID [--reason TEXT] [--project PATH]
  nilo work:interface --initiative ID --remove ID --session-id ID [--reason TEXT] [--project PATH]
    Escribe una sola vez lo que dos units se pasan, y sus briefs lo llevan. FILE: {id, provides (la unit que la ofrece),
    consumes [las que la usan], request [campos], response [campos]}; cada campo, {name, type, required, description}, y
    description dice quién lo calcula. check (opcional) es el comando de la prueba que junta el código real de los dos
    lados: con él, quien la usa espera a quien la ofrece, la auditoría lo corre en cuanto están los dos y, al cerrarse,
    queda como validación contrato del proyecto (sólo la retira quality:validation:remove). Primero las units y después la interfaz. Con el mismo id la cambia, y entonces
    --reason es obligatorio: lo que un lado haya entregado contra los campos de antes vuelve a desarrollo. Con un lado
    cerrado no cambia (INTERFACE-SIDE-CLOSED): una unit nueva toma ese lado.
  nilo work:split --initiative ID --units U-000,U-001 --title TEXT --initiative-purpose TEXT --initiative-release TEXT --session-id ID [--reason TEXT] [--project PATH]
    Parte una initiative que ya tiene trabajo hecho: las units nombradas, sin empezar (READY o BLOCKED), pasan a una
    initiative nueva (su id sale del título) con su contenido, su fase y su bloque equivalentes y moved_from; las
    originales quedan REMOVED con removal.moved_to. Lo cerrado se queda donde está. Se niega, sin escribir nada, con una
    unit empezada, con run abierto o con algo vivo que la sostenga (WORK-SPLIT-REFUSED), y si deja una dependencia
    esperando entre las dos initiatives (WORK-DEPENDENCY-CROSS-INITIATIVE).
  nilo work:remove --id ID --reason TEXT --session-id ID [--project PATH]
    Retira una unit sin trabajo entregado (READY, BLOCKED o IN_PROGRESS) con la sesion del orchestrator.
    Queda REMOVED con su constancia (removal: razón, agente, estado, run), sale del árbol (un bloque vacío desaparece) y se
    conserva en .Nilo/work/history con su run, hallazgos e historia; su número no se reutiliza. Un run abierto se cierra
    FAILED (unit-remove) y la reserva se suelta; las rutas de la reserva con cambios sin commitear se listan y no se
    revierten. Una unit entregada no se retira (WORK-REMOVE-DELIVERED), salvo que su entrega se deshiciera y el proyecto
    esté como antes de ella; el rechazo nombra lo que queda. Tampoco una que algo
    sostiene: unit abierta que depende de ella, hallazgo o seguimiento abierto que la nombra, pregunta pendiente del
    Human-Gate que la nombra en affects (o sobre toda la initiative, si es su última unit), claim vivo o delegación
    PREPARED o DISPATCHED. WORK-REMOVE-REFERENCED lista cada una con su remedio; nada se quita en cascada.
  nilo work:plan [--project PATH]
    El arbol de initiatives, fases, bloques y units, en un solo documento.
  nilo work:plan:write --plan FILE --session-id ID [--project PATH]
    FILE es un manifiesto work-plan de schema 2.0.0 completo, con initiatives[] y el árbol inline; Nilo escribe initiative.json y deja work-plan.json de schema 3.0.0 con IDs.
    plan_lint trae la revisión del plan de las initiatives escritas, como nilo plan:lint.
  nilo plan:audit --initiative ID --agent-id ID --delegation-id UUID --verdict PASS|FAIL [--finding TEXTO]... [--project PATH]
    El veredicto del auditor del plan (AU1): lo deja el auditor delegado con delegation:add --plan ID --role auditor, y
    cierra su delegación. Una initiative con alguna unit de riesgo high, critical o l5, o con más de
    agent_runtime.plan_audit.min_units units abiertas (8), no lanza las que no empezaron hasta un PASS; un FAIL lleva un
    --finding por hallazgo y next pide al orchestrator corregir el plan y otra auditoría. Una unit de riesgo alto que no
    estaba en lo auditado deja el PASS sin valor.
  nilo plan:lint [--initiative ID] [--project PATH]
    La revisión del plan, sin escribir: por unit de código abierta, acceptance-broad (su aceptación corre desde la
    raíz sin nombrar el paquete de su write-set), acceptance-collision (otra unit no ordenada se juzga con el mismo
    comando), acceptance-template (el mismo comando en más de 3 units) y missing-dependency (lee lo que otra escribe
    sin depender de ella). En riesgo high, critical o l5, broad, collision y missing-dependency bloquean work:add y
    work:update (PLAN-LINT-<SEÑAL>) hasta corregirlas o justificarlas; en low y medium avisan. El lote no lanza a la
    vez dos units con el mismo comando de aceptación: la segunda espera acceptance-overlap.
  nilo work:reconcile [--project PATH] [--apply]
    Diagnostica cola, manifiesto, árboles e índice. Sin --apply no escribe;
    con --apply sólo repara jerarquía recuperable y vuelve a intentar archivo.
  nilo work:verify [--project PATH]
    Verifica igualdad exacta de la representación persistida, y que cada unit y cada árbol sean lo que escribió
    su último comando según el diario (.Nilo/work/journal); lo cambiado por fuera es WORK-STORE-OUT-OF-BAND.
  nilo work:archive --apply [--project PATH]
    Saca de la cola lo que ya esta en DONE y lo guarda en el archivo, que work:show y work:search siguen leyendo.
  nilo work:index:rebuild [--project PATH]
    No regenera el índice mientras el almacén tenga algo cambiado por fuera de sus comandos (WORK-STORE-OUT-OF-BAND).
    Nilo hace la sincronización de plan, propagación, archivo y regeneración de vistas automáticamente al terminar una unit; estos comandos sólo diagnostican o recuperan excepciones.
  nilo work:search --query TEXT [--project PATH]
    Busca units por su texto, vivas y archivadas.
  nilo claim --id ID --owner OWNER --role ROLE [--ttl SECONDS]
    Reserva una unit para quien la va a trabajar, con el rol que le toca.
  nilo claim --block INITIATIVE/B-000 --owner OWNER --role auditor [--ttl SECONDS]
    Toma lo que el auditor puede juzgar ya del bloque (lo entregado de riesgo alto): un claim con el mismo claim_id en
    cada unit, o ninguno (BLOCK-CLAIM-REFUSED nombra la unit y el motivo). Quien entregó parte de una no la toma.
  nilo release --id ID --claim-id UUID --owner OWNER
  nilo release --block INITIATIVE/B-000 --claim-id UUID --owner OWNER
    Suelta lo que se reservo con claim: una unit o todas las de un bloque.
  nilo claims [--project PATH]
    Quien tiene reservada cada unit, y hasta cuando. No suelta nada: una reserva vencida sale con expired, y la sueltan
    claim y next, que dicen cual (released_claims, expired_claims).
  nilo human-gate:add --initiative ID --from FILE --session-id ID [--project PATH]
    Añade preguntas al Human-Gate de la initiative: lo unico que Nilo pregunta al propietario, en lote y
    por adelantado, con la herramienta de opcion multiple. FILE es {"questions":[...]} con, por pregunta,
    header (<=12), question (termina en ?), options [{label, description}] (2-4), recommended,
    multi_select, kind decision|authorization, affects [UNIT] (vacio = toda la initiative) y
    needed_before work|close. Solo la sesion del orchestrator las escribe; quien trabaja una unit escala
    (HUMAN-GATE-SESSION-ONLY nombra su via). Una pregunta pendiente solo retiene
    lo que afecta: el resto del flujo sigue.
  nilo human-gate:list [--initiative ID] [--provider claude|codex] [--project PATH]
    Las preguntas pendientes del Human-Gate, por initiative, en lotes con la forma exacta de la herramienta de
    opcion multiple del proveedor: AskUserQuestion (Claude Code, hasta 4) o request_user_input (Codex, hasta 3,
    con id e isOther), y el comando que registra la respuesta. La recomendada va primera, marcada
    (Recomendada). Sin --provider, el de NILO_PROVIDER, que fija la integracion; sin el, Claude Code.
  nilo human-gate:answer --initiative ID (--answers FILE | --question Q-NNN (--choice LABEL[,LABEL] | --other TEXT) [--note TEXT]) [--project PATH]
    Registra lo que respondio el propietario. FILE es el objeto answers que devuelve la herramienta (clave =
    pregunta en AskUserQuestion, id en request_user_input), o {"answers": {...}, "annotations": {...}}; una
    pregunta que no esta pendiente invalida el fichero entero. Una respuesta que no es una opcion se guarda
    como texto propio.
  nilo decision:record --id ID --session-id ID --decision TEXT [--project PATH]
    La sesion del orchestrator registra su decision sobre una escalacion (requisito ambiguo, alcance o
    conflicto de arquitectura), un run sin arreglo o una unit BLOCKED. Con ella, code:run:debug:open admite la
    escalacion; en las de contrato, la aplica antes con work:update. Sobre un run FAILED, la que mantiene el
    contrato reabre el ciclo (code:run:start). No se le pregunta al propietario.
  nilo history:record --id ID --role ROLE --outcome OUTCOME --agent-id ID [--run-id ID]
    [--reason TEXT] [--evidence TEXT] [--tokens N] [--cost N]
    Un PASS del auditor sobre una unit kind=code se rechaza sin escribir con
    HISTORY-AUDITOR-PASS-REQUIRES-CODE-RUN: lo da code:block:audit, que ejecuta su aceptacion. Una entrega que
    no exige auditoria, o el PASS del auditor, lleva la unit a DONE.
    Con el run de código de la unit abierto, un resultado que el run contradice se rechaza sin escribir
    con RUN-OWNS-UNIT-TRANSITION: va por code:run:develop, code:block:audit o code:run:debug.
  nilo history --id ID [--project PATH]
    La historia de una unit: que rol hizo que, cuando y con que evidencia.
  nilo quality:validation:list [--project PATH]
    Las validaciones que registro el proyecto (pruebas, lint, build), con su categoria y su alcance.
  nilo quality:validation:add --id ID --category CATEGORY --scope SCOPE --command COMMAND --apply
    La auditoria corre una vez por bloque las validaciones de las categorias que pide el riesgo de sus units
    (unit desde low, integration desde high).
  nilo quality:validation:remove --id ID --apply
    Quita una validacion del proyecto.
  nilo quality:container --file FILE [--context DIR] [--port N] [--env-file FILE] [--build-only] [--id ID] [--apply] [--project PATH]
    Construye el contenedor (un Dockerfile, o un compose entero) solo con lo que git guardaria y espera a que arranque:
    que su comprobacion de salud pase, que conteste en --port, o que siga en marcha. Despues lo quita; no toca lo que ya
    corre. --env-file: las variables que necesita, de un fichero que git guarda (.env.example). --build-only: solo que se
    construye. Con --apply, si pasa, queda como validacion y corre al cerrar cada bloque que toque el contenedor; con
    --id y sin --file repite la registrada. Sin Docker queda como no comprobado y no reprueba.
  nilo failures:list [--all] [--project PATH]
    Los defectos que reprobaron una unit y solo vio un auditor, sin revisar (--all: tambien los revisados).
  nilo failures:check --failures F-…:UNIT,F-…:UNIT --id ID --category CATEGORY --scope SCOPE --command COMMAND
    [--files PATH,PATH] --session-id SESSION
    Prueba la comprobacion contra lo que reprobo (tiene que fallar) y contra lo que se aprobo (tiene que pasar) en
    al menos dos units, y solo entonces la registra; corre en todo bloque que toque su scope.
  nilo failures:dismiss --failures F-…:UNIT,… --reason TEXT --session-id SESSION
    Da por revisados los que no comparten nada que un comando pueda comprobar.
  nilo quality:doctor [--project PATH]
    Las validaciones registradas, y las units que se auditarian sin ninguna de su categoria.
  nilo structure:check [--base REF] [--project PATH]
    Limite de tamano con trinquete, sin modelo: falla (exit 1) si un archivo por encima de quality.structure.max_file_lines
    (400 por defecto) crecio respecto a --base (HEAD por defecto) o nace por encima. Con adoption.enforce_existing_debt
    true, tambien por los que ya estaban por encima. Excluye lo ignorado, los bloqueos de dependencias y
    quality.structure.exclude. Va como validacion lint del proyecto (la propone architecture:propose) y corre sin
    instalacion en el arbol del bloque.
  nilo architecture:show [--app DIR] [--project PATH]
    La arquitectura que eligio el propietario: de cada app (su directorio, la de un manifiesto) y del ecosistema, y
    que apps no tienen contrato. Con --app, el contrato entero de esa app y sus versiones anteriores.
  nilo architecture:propose --session-id ID [--app DIR] [--project PATH]
    Detecta sin modelo como esta organizada hoy cada app sin contrato (por tipo, por funcionalidad, capas, ninguna; las
    carpetas que mezclan de todo y lo que cruza de una funcionalidad o de una app a otra, con ruta:linea) y escribe en
    el Human-Gate del proyecto su pregunta, con la recomendada primero y «Fijar la actual» siempre, y la del
    ecosistema si tiene varias apps. Cada alternativa dice que cambia, la herramienta que la exigira y que queda
    registrado. No retiene nada: sin contrato la app trabaja como hoy. next la propone (architecture_question).
  nilo architecture:propose --change --app DIR --session-id ID [--project PATH]
    La pregunta de cambiar la arquitectura que ya eligio el propietario para una app: alternativas del catalogo y
    «Mantener la elegida». Elegir otra abre con architecture:apply una initiative de migracion propia, el contrato
    anterior queda en su historial y lo nuevo sigue el contrato nuevo desde ya. Nada mas lo cambia: ni
    decision:record, ni work:update, ni una sesion desatendida.
  nilo architecture:apply --session-id ID [--project PATH]
    La sesion convierte en contrato (.Nilo/architecture/) cada respuesta del propietario a una pregunta de
    arquitectura del Human-Gate. Sin respuesta, o en una sesion desatendida, se niega (ARCHITECTURE-OWNER-REQUIRED):
    ningun agente escribe el contrato, y el gate de escritura deniega .Nilo/architecture/.
  nilo suggest:list [--project PATH]
    Lo que un proyecto asi suele necesitar (copias de seguridad, un entorno de pruebas): si conviene aqui, por que se
    sabe (el fichero que lo muestra, o la initiative que lo declaro en signals) y que dijo el propietario.
  nilo suggest:propose --session-id ID [--id PIEZA] [--project PATH]
    Escribe en el Human-Gate la pregunta de la siguiente pieza que conviene, una a la vez y una sola vez, con «Seguir
    como hoy» siempre. Con --id, la de esa pieza aunque ya la contestara. No retiene nada. next la propone (suggestion).
  nilo suggest:apply --session-id ID --id PIEZA --initiative ID|--already|--decline [--project PATH]
    Lo que se hizo con ella: que initiative la construye (tambien si la pidio desde el principio, y asi no se sugiere),
    que el proyecto ya la tiene, o que con sus palabras dijo que no. Aceptarla no instala nada: hay que planificarla.
  nilo tool:gate --host claude|codex [--project PATH]
    Uso interno del PreToolUse de Codex (y de cualquier host): lee la entrada de la herramienta por stdin y decide con una
    sola politica, la de todos los proveedores: las rutas que escribe (Edit, Write, apply_patch) por el gate de reservas
    y el shell por la guarda de Git (identidad y, en el run de un rol, Git que muta). Responde en la forma del host. En
    Codex, ademas, completa las credenciales de una orden de Nilo y cambia una delicada por la que se la pregunta al
    propietario (delicate:run).
  nilo delicate:run ID 'ORDEN'
    Uso interno: la orden delicada que Codex pregunta en su ventana. La escribe el hook, nunca a mano; corre la original
    una sola vez, y el texto entre comillas es solo para leerla.
  nilo credentials:hook [--project PATH]
    Uso interno del hook PreToolUse de Bash: completa --agent-id, --claim-id y --delegation-id de un comando de
    Nilo desde el claim vivo del agent_id que llama (y el --session-id de los comandos que firma la sesión
    principal). Sólo flags ausentes con valores que son palabras seguras de shell, nunca un comando que no es de
    Nilo; no autoriza: la decisión de permisos sigue siendo del host.
  nilo session:hook [--host claude|codex] [--project PATH]
    Uso interno del hook de SessionStart: abre la sesión del orchestrator con el session_id de la entrada
    (idempotente al reanudar, tras /clear o al compactar) y le dice su --session-id.
  nilo session:purpose work|consult --session-id ID [--stream FRENTE | --initiatives A,B] [--project PATH]
    A qué viene una sesión atendida: work trabaja la cola (con --stream, solo ese frente, y toma sus initiatives
    libres; con --initiatives, solo esas, sin pausar nada para las demás sesiones: next, el Stop y la statusline no
    salen de ellas, y sin ninguna viva la sesión no tiene trabajo autorizado); consult no recibe trabajo, no toma frentes ni reclama units y solo escribe lo que redacta un agente en
    .Nilo/. Una sesion nueva empieza sin proposito y recibe un resumen; las desatendidas son de trabajo.
  nilo session:capability --session-id ID --state reported_available|unavailable [--runtime collaboration|claude-code] [--evidence TEXT] [--project PATH]
    Registra lo que el llamador comprobó sobre la herramienta y las instrucciones vigentes; no es una detección automática del host.
  nilo session:list [--project PATH]
    Las sesiones de agente que se han abierto en el proyecto.
  nilo delegation:add --session-id ID (--id WORK|--block INITIATIVE/B-000|--plan INITIATIVE) --role ROLE --agent-id ID --objective TEXT [--mode background|sequential]
    [--model ID] [--compact-memory]
    Por defecto el launch_prompt lleva sólo las líneas de la memoria que citan su write-set y lo que la memoria sabe
    del encargo, y nombra lo omitido (memory_delivery.omitted), que el rol lee con memory:show. Con
    profile:set --launch-memory full, la vista entera; --compact-memory la deja compacta aunque el perfil diga full.
    Una unit de código delegada a su rol sin ciclo abierto lo abre aquí (code_run): no hace falta code:run:start.
    Exige capacidad declarada para una superficie admitida. Devuelve PREPARED y la llamada completa: no afirma que
    el host ya creó el agente. En Claude Code su arranque se anota solo al lanzarlo; en otro host, o si no consta,
    registra su id con delegation:started. En colaboración Codex se hereda el modelo y --model no aplica. En Claude --model debe coincidir con el perfil. launch_prompt nombra su prompt y brief.
    El perfil sale del perfil del proyecto, el rol y el riesgo mas alto de lo delegado. developer y explorer van a la
    otra CLI si puede ejecutarlos (executor). Con agent_runtime.limits.<proveedor>.subagents (4) subagentes vivos de
    cualquier modelo se rechaza otro (DELEGATION-CAPACITY), y con .heavy (4) pesados vivos, otro pesado (DELEGATION-OPUS-CAP);
    un run de rol pasa por external_runs (2), su pausa y la maquina (DELEGATION-ADMISSION). Desatendido, el lote de next
    no pasa de agent_runtime.limits.unattended_batch (2) units.
  nilo delegation:complete --delegation-id ID --outcome COMPLETED|BLOCKED|FAILED [--evidence TEXT]
    A mano, para una preparación que no se lanzó o un encargo que se abandona. Lo demás se cierra solo: la delegación
    de una unit al llegar a DONE o al terminar su ciclo sin arreglo, la del auditor con su veredicto y la del debugger
    con su diagnóstico.
  nilo delegation:started --delegation-id ID --session-id ID --runtime-agent-id ID [--project PATH]
    Registra el identificador comunicado por el llamador tras recibir la respuesta del host. En Claude Code lo hace el
    hook de Agent (delegation:hook); con el agente anterior ya parado, registra el que lo releva.
  nilo delegation:hook [--project PATH]
    Uso interno del hook PostToolUse de Agent: confirma el arranque de la delegacion cuyo delegation_id lleva el prompt.
  nilo delegation:list [--project PATH]
    Las delegaciones: que rol, sobre que unit y en que estado.
  nilo external:list [--session-id ID] [--initiative ID] [--project PATH]
    Los agentes de otro proveedor (Claude, Codex, Gemini) por su CLI en esta máquina: si están instalados y su
    versión (se observa, no se supone), sus capacidades, el límite de cada acceso y su pausa (cupo agotado o sesión
    cerrada; una sesión que el propietario ya inició levanta la pausa). Con la sesión, cuál es su propio proveedor;
    con la initiative, si el propietario dio permiso para usar cada uno en ella. Marca INTERRUPTED los runs que
    perdieron a quien los lanzó.
  nilo external:run --session-id ID (--initiative ID|--id UNIT) --provider claude|codex|gemini (--task TEXT|--task-file FILE) [--write] [--timeout-min N] [--background] [--project PATH]
  nilo external:run --session-id ID --resume RUN [--task TEXT|--task-file FILE] [--timeout-min N] [--background] [--project PATH]
    La sesión del orchestrator encarga una tarea concreta a la CLI de otro proveedor (el suyo se delega con
    delegation:add). Exige el permiso del propietario para ese proveedor en esa initiative: la primera vez Nilo
    añade la pregunta al Human-Gate (no retiene units) y falla con EXTERNAL-CONSENT-PENDING hasta que se responda;
    otra initiative lo vuelve a pedir. La tarea va por stdin; sin --write sólo lee, con --write trabaja en el out/
    de su run (.Nilo/runtime/external/RUN). Devuelve su último mensaje y lo producido: llevarlo al proyecto es
    trabajo de una unit. --timeout-min (30 por defecto, hasta 240) lo detiene; sale 1 si no terminó bien.
    --id liga el run a la unit: la initiative sale de ella y, si declara needs_external, la tarea por defecto es su
    purpose y el acceso el de su capacidad. El estado dice por qué terminó: COMPLETED, EMPTY, EXHAUSTED, AUTH,
    UNAVAILABLE, TIMED_OUT, INTERRUPTED o FAILED; un proveedor agotado o sin sesión queda en pausa
    (EXTERNAL-PROVIDER-PAUSED). --resume RUN continúa la sesión del proveedor de un run cortado en el mismo out/.
    Si el sandbox del proveedor no arranca, sólo corre sin él con la autorización del propietario en la initiative.
    El run corre con su propio supervisor, desacoplado de quien lo lanza: si este proceso muere, el run sigue y su
    final queda en el registro. Sin --background espera ese final y devuelve el informe; con --background devuelve
    el run_id al instante y su status_command. No compruebes un run por la tabla de procesos: lee su registro.
  nilo external:status [--run RUN|--id UNIT|--initiative ID] [--wait] [--project PATH]
    En qué está un run externo, leído de su registro: estado, latido, tiempo corrido, límite y lo producido. Con
    --run, el informe de un run terminado (que así queda entregado); con --id o --initiative, el resumen de sus
    runs. --wait espera a un estado final sin ser el run. Un run inexistente da EXTERNAL-RUN-UNKNOWN.
  nilo external:supervise --run RUN [--project PATH]
    Interno: el supervisor que external:run arranca para cada run. Late, corre la CLI con su límite y cierra el run.
  nilo agents:doctor [--project PATH]
    Sesiones y delegaciones persistidas y, por proveedor, qué garantías tienen hook, cuáles no existen y qué
    eventos del host no usa Nilo (contrastados con la versión que nombra). Un hook instalado no prueba que el host
    lo ejecute.
  nilo roles:list [--project PATH]
    El catalogo de roles, con lo que puede y no puede hacer cada uno.
  nilo roles:doctor [--project PATH]
    Catalogo, prompts, guias y la matriz efectiva del perfil del proyecto por rol y proveedor.
    model_warnings avisa si un subagente corrio con otro modelo que el esperado; next tambien lo muestra.
    model_notices avisa si un modelo del perfil se retira o su gama ya no existe, con el comando que lo arregla.
  nilo profile:show [--project PATH]
    El perfil de modelos del proyecto (equilibrado si no eligio) y, por proveedor y rol, el modelo y el esfuerzo
    efectivos y de donde sale cada valor: el perfil o un ajuste del propietario. by_risk dice que cambia segun el
    riesgo de la tarea, y own_profiles, tus perfiles. En Codex la gama se resuelve con el catálogo de su CLI (resolved_from);
    model_notices avisa si se retira, falta o cambió de nombre, y new_families, si hay una nueva. Los subagentes
    de Codex heredan el modelo de la sesion.
  nilo profile:advice [--project PATH]
    Que modelo te rinde mas en este proyecto, segun lo ya medido: compara tareas terminadas del mismo rol, riesgo y
    proveedor por lo que gastaron hasta terminar, con sus vueltas, y propone el cambio con su comando. No cambia nada,
    y con pocas tareas lo dice.
  nilo profile:create --name NOMBRE [--from PERFIL] [--local] [--project PATH]
    Un perfil tuyo que parte de otro (equilibrado si no dices cual) y guarda solo lo que cambies. Sirve en todos tus
    proyectos de esta maquina o, con --local, solo en este y para quien lo clone. Se usa con profile:set --profile NOMBRE.
  nilo profile:delete --name NOMBRE [--project PATH]
    Borra un perfil tuyo. Si este proyecto lo usa, elige antes otro.
  nilo profile:set [--profile economico|equilibrado|maxima-calidad|adaptativo|NOMBRE] [--name NOMBRE] [--role ROL [--risk low|medium|high] [--model M] [--effort E] [--executor principal|other|claude|codex|PROVEEDOR:CUENTA|LISTA] [--clear]] [--provider claude|codex --family GAMA [--model M] [--clear]] [--on-exhausted wait|other-provider|any-account [--provider claude|codex]] [--save-at PORCENTAJE|off] [--launch-memory full|compact] [--project PATH]
    Cambia el perfil o el ajuste de un rol (que gana al perfil y sobrevive a un cambio de perfil; --clear lo quita).
    adaptativo usa economico en las tareas de riesgo bajo, equilibrado en las de medio y maxima-calidad en las de alto.
    --risk hace que el ajuste valga solo para las tareas de ese riesgo (low incluye docs; high, critical y l5), y --name lo
    guarda en un perfil tuyo en vez de en el proyecto.
    --executor dice quién ejecuta el rol: principal (el subagente de la sesión), other (la CLI que no es la principal)
    o un proveedor (su subagente si es el de la sesión; si no, un run de rol en esa CLI). Sin él: other para developer
    y explorer, principal para el resto. Si ese ejecutor no puede correr, el rol va al subagente con el motivo.
    --family asigna una gama de modelos a otra o a un modelo concreto (--model) si el proveedor le cambió el nombre, o declara una
    nueva; --clear la devuelve a la suya. Un modelo es una gama (opus, sol) o, en Codex, uno concreto (gpt-6.2-sol).
    --executor acepta también una cuenta (claude:trabajo) y una lista por orden de preferencia separada por comas (claude:trabajo,codex,principal): se usa la primera que pueda.
    --on-exhausted wait|other-provider|any-account dice qué hacer al agotarse la cuenta elegida, con --provider en uno solo: esperar a que vuelva (por defecto), seguir con otro proveedor o, sólo en Claude, con otra cuenta tuya.
    --save-at 80 baja un nivel las tareas de riesgo bajo y medio cuando la cuenta pasa del 80 % de su cupo, y vuelve al
    recuperarse; las de riesgo alto y lo que fijaste por rol no bajan. Apagado por defecto (off lo apaga).
    --launch-memory fija la memoria del encargo de cada rol: compact (por defecto; ver delegation:add) o full (la vista entera).
    Valida contra los modelos y esfuerzos que admite cada proveedor antes de escribir.
    Regenera .Nilo/ROLES.md con el perfil, los ajustes y las bajadas por riesgo, igual que init y upgrade.
  nilo update [--check] [--save] [--apply] [--yes] [--project PATH]
    En la terminal de una persona lo hace todo seguido: instala la version nueva, pone al dia los proyectos de la maquina
    con ella y los comprueba, preguntando antes de cada cosa; con --yes, sin preguntar (tambien fuera de una terminal). Un
    proyecto con agentes trabajando o con una version posterior se salta, y el fallo de uno no detiene a los demas.
    Para un programa o un agente, y sin --yes:
    Consulta en npm la última versión de nilo-cli (--check, lo que hace sin flags) y, con --apply, la instala en el
    mismo prefijo que este CLI y dice qué proyectos necesitan nilo upgrade (el actual y los del hub). No corre upgrade.
    Desde npx dice npx nilo-cli@latest; en una sesión desatendida --apply se niega: instalar es del propietario.
    --save (lo lanza el hook al abrir sesión) guarda la consulta en NILO_HOME/update.json, como mucho cada 6 horas.
    Si hay una versión nueva, la sesión se lo dice al propietario al abrirse, y next lo repite en update_available.
  nilo upgrade [--project PATH] [--apply]
    Lleva .Nilo a la version instalada de Nilo. Sin --apply enseña que cambiaria; con el, guarda antes una copia.
  nilo upgrade:verify --backup ABSOLUTE
    Comprueba que la copia que dejo un upgrade esta entera.
  nilo upgrade:rollback --backup ABSOLUTE [--apply]
    Vuelve al estado de esa copia. Sin --apply enseña que cambiaria.
  nilo language [es|en]
    En que idioma te habla Nilo en este equipo: español o ingles. Sin nada, el que usa y de donde sale; con uno, lo
    cambia. Sin elegirlo es el del sistema, y un equipo que ya usaba Nilo antes de 1.8.0 sigue en español. A los agentes
    se les habla siempre igual. NILO_LANG lo cambia para una sola orden.
  nilo improve [--yes|--decline|--later] [--send]
    Ayudar a mejorar Nilo, si tu quieres: enseña el envio exacto (que errores da, en que version y sistema; nunca un
    mensaje, una ruta ni nada de tu proyecto) y el ultimo que salio. --yes lo acepta, y solo puede el propietario;
    --decline lo apaga y borra lo pendiente; --later lo deja para otro dia. Sin un si no sale nada. Hoy no hay quien lo
    reciba: Nilo ni cuenta, ni pregunta, ni envia. --send lo lanza Nilo al abrir sesion, como mucho una vez al dia.
  nilo harness:feedback --title TEXT --detail TEXT [--kind bug|regression|proposal|question]
    [--command TEXT] [--output-file PATH] [--unit ID] [--project PATH]
    Compone el informe (secretos redactados, versiones del launcher y del .Nilo, cabecera de contenido no confiable)
    y lo guarda en NILO_HOME/feedback/, fuera del proyecto. El canal remoto está cerrado: envía ese archivo a quien
    te entregó Nilo. No lanza gh ni nada que salga de la máquina.
  nilo harness:feedback:list [--project PATH]
    Los informes guardados en esta máquina. Míralos antes de reportar otro.
  nilo harness:feedback:show --issue N [--project PATH]
    Ya no hay tracker: dice que el canal esta cerrado; los informes de esta maquina los da harness:feedback:list.
  nilo harness:feedback:comment --issue N --body TEXT [--output-file PATH] [--project PATH]
    Ya no hay tracker: dicen que el canal está cerrado y que lo nuevo va en otro informe con nilo harness:feedback.
  nilo processes:list
    Lo que dejaron en marcha en este equipo las sesiones y los agentes: de quien es, lo que ocupa, los puertos que
    escucha y, si Nilo no lo cierra solo, por que y con que orden se cierra. Solo Linux deja saber de que sesion es un proceso.
    En agents, los agentes de Claude y de Codex abiertos, los lanzara Nilo o no: memoria, desde cuando, carpeta y quien los lleva.
  nilo processes:clean [--pid PID,PID] [--session-id SESSION] [--apply]
    Cierra las pruebas, compilaciones y navegadores sin ventana que dejo una sesion ya terminada, y sus contenedores con
    la etiqueta nilo.test. Tambien los agentes que lanzo Nilo y perdieron a quien los llevaba. Sin --apply solo dice cuales. Lo que escucha un puerto o no se reconoce y un agente que Nilo no lanzo
    se cierran con --pid, cuando el propietario lo diga; nunca se toca un contenedor sin etiqueta ni se borra un volumen.
  nilo runtime:clean [--delete NAME,NAME] [--apply] [--project PATH]
    Cuanto ocupa cada cosa que Nilo guarda en .Nilo/runtime/ y que sobra: copias de actualizaciones viejas y lo de trabajos
    cerrados hace mas de 90 dias. Sin --apply no cambia nada. Lo que puede ser la unica copia solo se borra nombrandolo con --delete.
    Tras la primera vez con --apply, Nilo repite solo la limpieza de lo vencido al cerrar trabajo.
  nilo filesystem:doctor [--project PATH]
    Prueba en el disco del proyecto lo que Nilo necesita para no corromper su estado (renombrar de una vez, bloqueos), y avisa si esta en una carpeta sincronizada.
  nilo metrics [--id ID] [--project PATH]
    Duracion, rondas, auditorias y consumo de las units, y la comparacion por perfil y por ejecutor. Con --id, una.
  nilo diagnose [--id UNIT] [--initiative ID] [--since ISO] [--until ISO] [--project PATH]
    En que se fue el tiempo de una unit, de una initiative o de un periodo: modelo, herramientas, pruebas, esperas y pausas,
    con que parte del reloj explican, los huecos que nadie midio y las etapas fallidas. Lo solapado se une, no se suma. Como leerlo: nilo guide timing.
  nilo metrics:flow [--since ISO] [--until ISO] [--initiative ID] [--project PATH]
    Si el trabajo de agentes mejoró, para comparar antes y después: tokens por unit terminada y por subagente, units
    por despertar y despertares EXHAUSTED, % de fallos de aceptación PREEXISTENTE, units registradas con
    acceptance-broad o acceptance-collision y si se corrigieron, turnos del orchestrator por unit terminada, bytes y
    segundos de next por turno, claims vencidos y delegaciones paradas sin entregar. Cada medida dice su fuente; sin
    datos dice «sin medir», nunca cero.
  nilo metrics:subagents [--since ISO] [--role ROLE] [--project PATH]
    Resumen de las metricas de cada subagente (duracion, turnos, herramientas, tokens y contexto pico) por rol de
    Nilo y por tipo, desde el registro de consumo (.Nilo/runtime/metrics/usage.jsonl). Las registra el hook SubagentStop; no limitan nada.
    Un subagente cuenta una vez aunque se detenga y se reanude: gana su ultima parada (stops dice cuantas).
    reads: que ficheros lee cada rol, lo que vuelve a leer y lo que ya habia leido otro agente de su unit o su sesion.
  nilo write:gate --path PATH [--stdin] [--agent-id ID] [--session-id ID] [--project PATH]
    Uso interno del hook PreToolUse de escritura: el veredicto sobre la ruta para el agente del hook. Quien trabaja una
    unit escribe en su reserva y, fuera de toda reserva viva, la extiende; la reserva de otra unit se deniega con su dueno.
    --stdin: la entrada de la herramienta, con la que se comprueba una nota que va a la memoria del proyecto.
  nilo memory:hook [--project PATH]
    Uso interno del hook PostToolUse de Edit y Write: la nota que Claude acaba de guardar en la memoria del proyecto queda
    con su formato, buscable y en el indice.
  nilo claim:hook [--project PATH]
    Uso interno del hook PostToolUse de Bash: liga a su agent_id el claim que un subagente acaba de tomar con nilo claim.
  nilo metrics:subagent:hook [--host claude|codex] [--project PATH]
    Uso interno de los hooks SubagentStart, SubagentStop y SessionStart: lee su entrada por stdin, mantiene el
    registro de subagentes vivos de la sesion y, al terminar uno, registra sus metricas y suelta los claims ligados a el.
  nilo metrics:session:hook --host claude|codex [--project PATH]
    Uso interno del hook Stop: al terminar cada turno deja en el registro de consumo lo que lleva gastado la sesion
    principal, sacado de lo que entrega su anfitrion. Sin un formato contrastado queda sin medir, con su motivo.
  nilo session:failure:hook --host claude [--project PATH]
    Uso interno del hook StopFailure: si el turno termino porque la cuenta agoto su cupo, lo anota en ella con la hora a
    la que vuelve. Un error pasajero no pausa nada; sin la cuenta de la sesion (su marca), solo queda el aviso.
  nilo finding:add --id ID --finding-id ID --classification CLASS --summary TEXT [--causality TEXT] [--path PATH] [--evidence PATH] [--target-id ID]
    Un RELATED-FOLLOW-UP sin --target-id abre un seguimiento del bloque de la unit: next lo da a la sesion, que crea
    la unit que lo asume y lo enlaza con finding:add --finding-id FU-... --target-id UNIT.
  nilo finding:list --id ID [--project PATH]
    Los hallazgos de una unit, con su clasificacion y su estado.
  nilo finding:verify --id ID [--project PATH]
    Comprueba que la evidencia de los hallazgos sigue siendo la que se registro; falla (exit 1) si no.
  nilo finding:resolve --id ID --finding-id ID --claim-id UUID --owner OWNER --evidence PATH [--head SHA]
    El auditor independiente de una unit que juzga sola (general) da por corregido un DIRECT-CANDIDATE con evidencia
    nueva sobre un candidato nuevo. Una unit de código lo verifica en code:block:audit con un check {"unit",
    "finding", "status", "observed", "evidence"} (FINDING-RESOLVE-BY-BLOCK-AUDIT).
    Lo usa un auditor independiente con su claim vivo de la unit: retest auditor PASS del candidato corregido
    y evidencia nueva. Mientras un DIRECT-CANDIDATE siga abierto, la auditoría no da PASS y la unit no llega a DONE.
  nilo finding:accept-limitation --id ID --finding-id ID [--approved-by OWNER] --reason TEXT --evidence PATH --apply
    Registra que el propietario acepta un hallazgo como limitacion conocida. El hallazgo no se cierra ni se borra.
  nilo code:unit:validate --unit PATH [--project PATH]
    Valida el fichero de una unit de codigo, con los contratos externos que nombra, sin registrarla.
  nilo external:contract:record --contract PATH [--project PATH]
    Guarda lo observado de un servicio externo (rutas y huellas) para que una unit de codigo lo cite.
  nilo external:contract:show --id ID [--project PATH]
    Un contrato externo guardado.
  nilo code:run:start --id WORK-ITEM-ID [--max-rounds N] [--project PATH]
    N son los FAIL de auditoria que admite el developer (1 a 3, por defecto 3). Agotados, entra el debugger;
    si tampoco lo resuelve, el run termina FAILED y lo decide la sesion con los hallazgos y el diagnostico.
  nilo code:run:show --id ID [--project PATH]
    El ciclo de codigo de una unit: sus rondas, quien las hizo y como acabaron.
  nilo guide [TEMA] [--project PATH]
    Imprime el procedimiento de un momento del ciclo (.Nilo/guides/TEMA.md, o la del paquete si falta).
    next lo nombra en guide cuando el estado lo pide. Sin TEMA, lista las guias.
  nilo code:run:brief --id ID [--budget BYTES] [--project PATH]
    Alias de brief --role developer.
  nilo brief --role developer|ui-ux|auditor|debugger --id ID [--budget BYTES] [--project PATH]
    Lo que ese rol necesita ahora de la unit, acotado a BYTES: developer, el prompt de la ronda y los esquemas
    de simbolos de lo que lee; auditor, el candidato, los checks, la aceptacion, las pruebas relacionadas y los
    direct_tests (los declarados, no verificados; el de code:run:try sobre la misma entrega, verificado); debugger, rondas fallidas, clase, hipotesis y rangos de linea; ui-ux, lo
    mismo que el developer. Declara lo omitido y como pedirlo. Solo rutas, simbolos y rangos
    dentro de read/write de la unit; nunca contenido de ficheros. Usa el indice si ya existe (nilo index).
  nilo code:run:try --id ID --agent-id ID --claim-id ID --delegation-id ID [--checks] [--project PATH]
    Corre acceptance.test_command por el carril de la unit (el host), con el claim del developer y en su ronda
    abierta: exit code, cola de la salida, dónde leerla entera si falla (output_file) y deriva de dependencias. No registra la ronda: deja la ejecución en ella,
    y si code:run:develop entrega sin cambios desde entonces, entra como direct_test verificado por Nilo.
    --checks corre además las validaciones registradas (quality:validation:list) que aplican a lo que cambió la unit: las del juicio
    y las de tipos y estilo (con judged: false si el juicio no las corre).
  nilo code:run:develop --id ID --agent-id ID --claim-id ID --delegation-id ID [--model ID] --response PATH
    Entrega la ronda del developer. PATH es su respuesta en JSON: que cambio, la evidencia de cada comprobacion y sus riesgos.
  nilo code:run:recover --id ID --agent-id ID --claim-id ID --delegation-id ID --reason TEXT
    Ata la ronda DEVELOPING abierta al claim y la delegación vivos de un developer sustituto.
  nilo code:run:escalate --id ID --agent-id ID --claim-id ID --delegation-id ID --reason TEXT [--project PATH]
    El developer escala lo que no puede decidir (requisito ambiguo, alcance, algo del propietario): el run
    termina FAILED con el motivo, se suelta su claim y la sesion del orchestrator decide con motivo
    (decision:record o work:update) o lo pregunta reteniendo solo esta unit. No gasta ronda.
  nilo code:run:debug:open --id ID [--claim-id UUID] [--reason TEXT] [--project PATH]
    El debugger a demanda: lo piden developer, auditor u orchestrator sobre una unit en desarrollo, esperando
    auditoria o escalada, sin gastar ronda. Quien tiene el claim pasa su --claim-id y se suelta al abrir (el
    del bloque entero si es del auditor); fuera de una escalacion, --reason dice por que. La unit queda
    BLOCKED para que el debugger la reclame. Con 2 sesiones gastadas en el run, no abre otra: el run termina
    FAILED y lo decide la sesion.
  nilo code:run:debug --id ID --agent-id ID --claim-id ID --delegation-id ID [--model ID] --diagnosis PATH --outcome DEVELOPING|AUDITING|FAILED [--scope-authorization PATH]
    El debugger no cierra el run y vuelve a quien lo pidio: al developer en su misma ronda (DEVELOPING, si se
    abrio en desarrollo) o a quien juzga el bloque (AUDITING); lo que no tiene arreglo, FAILED, lo decide la sesion. Suelta su claim.
  nilo code:run:log --id ID [--project PATH]
    El registro, paso a paso, del ciclo de codigo de una unit.
  nilo code:block:checks --block INITIATIVE/B-000 [--claim-id ID] [--out PATH] [--project PATH]
    La plantilla de --check-results del bloque: cada check de cada unit que juzga el auditor, escrito como la
    auditoría lo exige, y cada DIRECT-CANDIDATE abierto que verificar; status y evidencia van vacíos para
    rellenar. --out la escribe en PATH (dentro del proyecto) como la lista que lee code:block:audit.
  nilo code:block:status --run RUN [--wait] [--project PATH]
    El estado del run de una aceptación o auditoría de bloque (RUNNING, COMPLETED con su verdict y result,
    FAILED con su error, INTERRUPTED si su supervisor dejó de latir: su claim se suelta). --wait espera a que
    termine, hasta 9 minutos; si sigue, se vuelve a pedir.
  nilo code:block:supervise --run RUN [--project PATH]
    Uso interno: el supervisor desacoplado de un run de bloque.
  nilo code:block:show --block INITIATIVE/B-000 [--project PATH]
    En qué está cada unit de código sin cerrar del bloque (awaiting, working), las que ya se cerraron (judged), las
    entregas que se pueden juzgar ya y quién las juzga (judgeable: acceptance, auditor), lo que espera cada una
    (waits_for), los runs que juzgan ahora (runs) y si toca juzgar (ready: audit) o diagnosticar la suite que falló
    (ready: debug, con suite_failures y, en cada uno, dónde leer su salida entera: output_file).
  nilo code:block:accept --block INITIATIVE/B-000 --session-id ID [--wait] [--project PATH]
    Corre desacoplado (desde 1.3.0): comprueba al momento lo que puede impedirlo, devuelve un run_id y sigue
    aunque el host corte el comando o termine el turno; el veredicto se lee con code:block:status. Con una
    aceptación viva del mismo bloque devuelve ese run (reused); al cerrarse, lanza lo que llegó mientras tanto. --wait espera el veredicto, hasta 9 minutos.
    Lo lanza solo cada entrega (block_run en code:run:develop); este comando es para cuando no arrancó o hay que
    repetirlo.
    La sesión del orchestrator cierra las entregas que no son de riesgo alto (high, critical, l5) y a las que no les
    falta nada, sin esperar a sus hermanas, por el mismo camino que code:block:audit: cada check lo juzga la
    ejecución real de acceptance.test_command, sin auditor. Un FAIL devuelve la unit a su developer con la salida;
    la que pasa se commitea y se cierra. Con la última del bloque corre la comprobación conjunta: la aceptación de
    las ya cerradas y las validaciones del proyecto; con ella en PASS, Nilo despliega. Si lo único entregado es de
    riesgo alto: BLOCK-NEEDS-AUDITOR.
    Una aceptación roja se repite una vez en el candidato y se compara con la base en el árbol aislado:
    CAUSADO reprueba; PREEXISTENTE abre seguimiento sin gastar ronda si nada más falla; INESTABLE deja el
    bloque BLOCKED para estabilizar la prueba o su entorno, con las tres ejecuciones como evidencia.
  nilo code:block:audit --block INITIATIVE/B-000 --agent-id ID --claim-id ID --delegation-id ID [--model ID] [--check-results PATH] [--wait]
    Corre desacoplado como code:block:accept: devuelve un run_id y el claim del bloque es del run hasta que se
    cierra (SubagentStop no lo suelta mientras late). El veredicto se lee con code:block:status.
    El auditor (claim --block y delegation:add --block) juzga las entregas de riesgo alto que tomó, sin esperar a sus
    hermanas; una que depende de otra se juzga con ella o cuando se cierra. --check-results es una lista
    de checks, cada uno con la unit que juzga ({"unit", "check", "status", ...}). Un DIRECT-CANDIDATE abierto de
    una unit se verifica con un check {"unit", "finding", "status", "observed", "evidence"}: sin él, o con FAIL, la
    unit reprueba; con su PASS queda resuelto sobre su commit. Cada unit se juzga con su
    write-set, sus checks y su aceptación, que corre por su carril: el host. Un FAIL
    devuelve al developer sólo la unit culpable; las que dependen de ella esperan en AUDITING sin gastar ronda, y
    las demás se prueban sin ella y se cierran. Nilo hace un commit por unit que pasa con lo
    de su reserva y su objetivo, y la unit queda en DONE. Si un hook de git rechaza el commit de una unit, esa
    vuelve a su developer como un FAIL con la salida del hook y las demás se cierran; sin identidad de git no se
    registra nada (BLOCK-COMMIT-FAILED) y se repite. Con la última entrega corren una vez la aceptación de las ya cerradas y las
    validaciones del proyecto que pide el riesgo (unit; integration desde high). Si fallan, nada se escribe en las units: el bloque queda BLOCKED hasta el diagnostico.
    Una categoria sin validacion registrada no detiene nada: abre un seguimiento del bloque para la sesion.
  nilo code:block:diagnose --block INITIATIVE/B-000 --agent-id ID --claim-id ID --delegation-id ID [--model ID] --diagnosis PATH --culprit UNIT|preexisting
    El debugger de un bloque BLOCKED por la suite (claim --block y delegation:add --block con rol debugger)
    registra su diagnostico (cause, minimal_reproduction, proposed_change) y el culpable: una unit del bloque o
    preexisting si la suite ya fallaba sin el. La siguiente auditoria del bloque lo aplica: el FAIL va al
    culpable; con preexisting, el fallo pasa a seguimiento y el bloque puede pasar.
  nilo code:block:diagnose --block INITIATIVE/B-000 --cite INITIATIVE/B-000 --session-id ID
    La sesion cita el diagnostico preexisting de otro bloque cuyo seguimiento sigue abierto y cubre cada
    validacion que fallo: no lanza otro debugger ni abre otro seguimiento. next lo propone con las dos salidas.
  nilo completion [bash|zsh|fish|powershell]
    El tabulador completa los comandos de Nilo, sus opciones y los nombres de tus cuentas, perfiles, initiatives y guias.
    Imprime el guion de ese interprete, que pregunta a la propia nilo; sin el, la linea que hay que poner una vez en el
    perfil de cada terminal. Nilo no toca tu perfil.
  nilo uninstall --project PATH [--apply]
    Quita los ficheros que genero Nilo y conserva los que cambiaste. Sin --apply enseña que haria.

Salida para agentes:
  En una terminal, cada comando contesta un resumen para leer, con color y el paso siguiente; NO_COLOR quita el color.
  Con --json, o si la salida va a una tuberia, a un fichero o a un agente, contesta el JSON completo.
  Con --compact o NILO_AGENT=1 (lo fijan los hooks de agents:hooks:sync) la salida JSON va en una linea.
  delegation:add, claim y code:run:*
  devuelven solo identificadores, rutas y resultado, mas ref: la ruta del documento completo.
  delegation:add trae launch: herramienta y argumentos para la superficie declarada. --full devuelve la salida completa.

Errores:
  En texto, ERROR: ... en stderr. Con --json-errors o NILO_JSON_ERRORS=1, una linea JSON en stderr:
  {"error":{"code":"...","message":"...","missing":["--flag"],"fix":null|"nilo ..."}}.
  Codigo de salida por clase, en los dos modos: 2 uso o argumentos, 3 gate o autorizacion,
  4 conflicto de claim, 5 infraestructura, 1 el resto.

Reglas de instalacion:
  - crea solamente archivos faltantes;
  - nunca sobrescribe documentacion o configuracion existente;
  - Git no es obligatorio para bootstrap;
  - el modo inicial es observe, sin gates sobre deuda preexistente.
`;

/**
 * La ayuda en trozos, cada uno con su traducción: cada comando es uno, con su línea de uso, que en otro idioma sólo cambia
 * los nombres de lo que se rellena (EN1, 1.8.0). Quien lee las opciones de un comando usa siempre `help`.
 */
export const helpBlocks = () => help.split(/(\n\n|\n(?= {2}nilo [a-z]))/);
export const helpText = () => helpBlocks().map((block) => (/[a-z]/i.test(block) && !block.startsWith("Nilo ") ? t(block) : block)).join("");

// Lo que puede aparecer en una línea de sintaxis: un flag, un marcador
// (`PATH`, `CONTADOR=N`, `a|b`, `postgres:5432`) o el valor de un flag.
const SYNTAX_TOKENS = [/^--[a-z0-9-]+$/, /^[A-Z0-9_:=.,/|<>-]+$/, /^[a-z0-9._-]+(\|[a-z0-9._-]+)+$/, /^[a-z0-9]+:[0-9]+$/];

/**
 * ¿Continúa esta línea la sintaxis del comando de arriba? Sólo si empieza por un
 * flag y cada palabra es un flag, un marcador o el valor del flag que la precede (`P-000|--phase-title TEXT` son dos);
 * una frase que empieza por un flag (`--model debe coincidir...`) es prosa.
 */
function usageContinuation(line) {
  if (!/^ {4}[[(]?--/.test(line)) return false;
  const tokens = line.trim().replace(/[[\]()]|\|(?=--)/g, " ").split(/\s+/).filter(Boolean);
  return tokens.every((token, index) => SYNTAX_TOKENS.some((pattern) => pattern.test(token))
    || (/^[a-z0-9-]+$/.test(token) && /^--/.test(tokens[index - 1] ?? "")));
}

/**
 * Cada línea de uso de la ayuda con su continuación: la sintaxis de un comando
 * sigue en las líneas indentadas que sólo traen flags. Antes se leía sólo la
 * primera línea, y un flag documentado en la segunda no contaba ni como
 * obligatorio ni como conocido (5.18.0, L1).
 */
/** Los flags que documenta el uso de un comando: los únicos que el hook de credenciales completa. */
export function acceptedFlags(name) {
  return [...new Set(usageEntries().filter((entry) => entry.name === name).flatMap(({ syntax }) => [...syntax.matchAll(/--[a-z0-9-]+/g)].map((match) => match[0])))];
}

export function usageEntries() {
  const entries = [];
  let current = null;
  for (const line of help.split("\n")) {
    if (/^ {2}nilo [a-z]/.test(line)) {
      const [, name, rest = ""] = /^ {2}nilo (\S+)(.*)$/.exec(line);
      current = { name, syntax: rest };
      entries.push(current);
    } else if (current && usageContinuation(line)) current.syntax += ` ${line.trim()}`;
    else if (!/^ {4}/.test(line)) current = null;
  }
  return entries;
}

/**
 * Contrato de cada comando, leído de su uso en la ayuda: lo que va entre
 * corchetes es opcional, `(--a X|--b Y)` exige uno de los dos y el resto de
 * flags es obligatorio. La ayuda es la fuente, así que un comando que `next`
 * sugiera y la ayuda no documente también falla.
 */
export function usageContracts() {
  const contracts = new Map();
  for (const { name, syntax: rest } of usageEntries()) {
    let required = rest;
    while (/\[[^[\]]*\]/.test(required)) required = required.replace(/\[[^[\]]*\]/g, " ");
    const oneOf = [...required.matchAll(/\(([^()]*)\)/g)].map((match) => [...match[1].matchAll(/--([a-z0-9-]+)/g)].map((flag) => flag[1]));
    required = required.replace(/\([^()]*\)/g, " ");
    const contract = { required: [...required.matchAll(/--([a-z0-9-]+)/g)].map((flag) => flag[1]), oneOf };
    // Un comando puede tener varias formas (work:add con flags o con --from):
    // cada línea de uso es una alternativa y basta con cumplir una.
    contracts.set(name, [...(contracts.get(name) ?? []), contract]);
  }
  return contracts;
}

/** Lo que le falta al comando para cumplir la forma más cercana de su línea de uso. */
export function contractGaps(contracts, present) {
  return contracts.map((contract) => [
    ...contract.required.filter((flag) => !present.has(flag)).map((flag) => `--${flag}`),
    ...contract.oneOf.filter((group) => !group.some((flag) => present.has(flag))).map((group) => group.map((flag) => `--${flag}`).join("|")),
  ]).sort((left, right) => left.length - right.length)[0] ?? [];
}
