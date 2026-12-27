# Nilo

[English](https://github.com/reinnillo/Nilo-cli/blob/main/README.md) · **Español**

![Nilo: tus agentes, trabajando en equipo. Un ajolote rosado con pañuelo morado.](https://unpkg.com/nilo-cli@latest/assets/nilo-portada.png)

### Tus agentes de IA, trabajando como un equipo. Tú dices qué quieres; Nilo lo organiza, lo comprueba y te enseña cómo va.

Nilo se instala una vez en tu equipo y trabaja en tus proyectos con **Claude Code** o **Codex**. Convierte tus peticiones en trabajo
ordenado, reparte cada parte al agente que toca, revisa lo que entregan y lo recuerda todo. Tú sigues el avance en
una página, sin perseguir conversaciones ni archivos.

## Empieza en tres pasos

**En Windows, sin terminal:**

1. Descarga el instalador `nilo-X.Y.Z-windows-x64.exe` de las [versiones en GitHub](https://github.com/reinnillo/Nilo-cli/releases)
   (el último está en la 1.3.0; después, `nilo update --apply` trae la versión al día).
2. Ábrelo: comprueba lo que falta, te deja elegir la carpeta y te enseña qué va a cambiar antes de tocar nada.
3. Abre la app de Claude, entra en **Code**, elige esa carpeta y pide lo que quieras.

**Con npm, en Windows, macOS o Linux:**

```sh
cd mi-proyecto
npx nilo-cli
```

Mira qué tienes, te enseña lo que va a hacer y, cuando dices que sí, lo instala, conecta tus cuentas si tienes varias, te
ofrece hablarle desde el celular y te da la línea para empezar. El programa queda una vez en tu equipo; en cada proyecto
sólo guarda una carpeta, `.Nilo`. Para otro proyecto, abre su carpeta y ejecuta `nilo setup`; para un script, `npm install -g nilo-cli` y
`nilo init`, que no pregunta nada (`--dry-run` enseña qué cambiaría).

Nilo te habla en el idioma de tu equipo, en inglés o en español; `nilo language es` o `nilo language en` lo cambia.

Después abre Claude Code o Codex en la carpeta y habla con él. En Codex, aprueba los hooks de Nilo en `/hooks`.

## Háblale como a tu equipo

| Le dices | Nilo |
|---|---|
| «Explora el proyecto y dime qué mejorarías» | Lo recorre, reúne pruebas y te presenta los hallazgos para que decidas. |
| «Añade la exportación de facturas a Excel» | Lo parte en tareas, las reparte entre agentes, y ejecuta sus pruebas de aceptación antes de darlo por hecho. Lo de riesgo alto pasa además por un auditor. |
| «Anota esto para después» | Lo guarda como nota, con su número y su app, y te lo recuerda cuando vuelva a importar. |
| «Esto es urgente, va primero» | Pausa lo que estaba en curso en un paso y lo retoma después donde quedó. |
| «Solo quiero preguntarte por qué falla esto» | Investiga sin cambiar código ni empujarte otro trabajo. |

## Por qué Nilo

- **Ves todo en un sitio.** `nilo view` abre una página local con el avance, los agentes, lo que espera tu decisión
  y el consumo de cada proveedor.
- **No se olvida de nada.** La memoria del proyecto crece sin tope y se busca al instante; cada mensaje llega con lo
  que Nilo sabe de él. Lo que dejas para después queda en notas que vuelven solas cuando importan.
- **Trabajo comprobado.** Las entregas de código pasan sus comprobaciones de aceptación antes de cerrarse, y las de riesgo
  alto las revisa además un agente auditor que no escribió el código.
- **Tú mandas.** Los pedidos grandes se agrupan en frentes con su avance («Ventas 5/9»): los pausas y los retomas
  cuando quieras. Cada sesión dice si viene a trabajar o a consultar.
- **Sigue sin ti.** Eliges qué trabajos y en qué orden; Nilo los avanza aunque no estés delante y te deja un informe
  y las preguntas pendientes.
- **Un Docker para cada proyecto.** En Linux, `nilo docker:on` le da uno propio: el agente construye y prueba sin poder
  tocar los contenedores de los demás.
- **Llévatelo cuando quieras.** `nilo project:pack` guarda tu proyecto en marcha, cifrado y con sus datos, y comprueba que se
  instala en un Docker vacío. El otro equipo no necesita Nilo.
- **Varias máquinas, un proyecto.** Un hub Git privado comparte el trabajo entre instalaciones.

## Mira el trabajo

```sh
nilo view
```

![Vista local de Nilo con el observatorio de consumo](https://unpkg.com/nilo-cli@latest/docs/img/nilo-view.png)

Ahí mismo contestas con un clic lo que Nilo te pregunta, pausas trabajo, cambias de cuenta o lo dejas trabajando sin ti. La página sólo obedece al navegador que tú autorizas:
`nilo view:allow` te da en la terminal un código de un solo uso y lo escribes en la página. Para cerrarla,
`nilo view --stop`.

Si vives en la terminal, `nilo top` te lo enseña en vivo ahí mismo, también por SSH: quién trabaja y cuánto lleva, cuánto
has gastado del límite de cada cuenta y las preguntas que te esperan, que puedes contestar sin salir. `nilo` a solas da un
resumen del proyecto, y `nilo help`, las órdenes que vas a usar; `nilo help ORDEN` explica una.

Para completar con el tabulador las órdenes, sus opciones y los nombres de tus cuentas, perfiles e initiatives,
`nilo completion` te dice la línea que hay que poner una vez en el perfil de bash, zsh, fish o PowerShell.

## Háblale desde el celular

`nilo chat:connect` te guía para conectar Telegram, con un bot tuyo, o tu Nextcloud, donde Nilo entra en Talk como un
usuario más. También sin terminal: la página que abre `nilo view` te guía desde «Ajustes». Después, en la carpeta de cada proyecto que quieras alcanzar desde ahí, `nilo chat:project --allow`, o
`nilo chat:project --allow --all` para elegir entre todos los del equipo. Cada
conversación va en su propio tema, ves lo que hace el agente mientras trabaja, y puedes pararlo, cambiar de cuenta o
preguntar cómo va todo.

Nilo también te escribe primero: cuando una pregunta espera tu decisión, y la contestas ahí mismo; cuando termina un
trabajo sin ti delante; y cuando una cuenta se queda sin cupo o pierde la sesión. `nilo chat:notify` elige cuáles.

- Todo ocurre en tu equipo, con tu cuenta de Claude o Codex. Nilo no abre puertos hacia fuera, y sólo escucha mientras haya un canal
  conectado. Con Telegram los mensajes pasan por sus servidores; con Nextcloud se quedan en el tuyo.
- Si ya tienes una entrada segura a ese equipo (un túnel con su propio acceso, o una red privada), `nilo chat:connect webchat`
  te da una página de chat propia, sin otra app.
- Nilo sólo obedece a la cuenta que emparejas con un código de un solo uso.
- En Linux el agente trabaja encerrado en la carpeta del proyecto, y te enseña la orden exacta antes de que algo salga a
  GitHub. En Windows hace lo mismo si tienes WSL con Claude Code o Codex dentro; sin él, y en macOS, puede mirar y
  contestar, pero no cambiar código.
- `nilo chat:status` dice si está escuchando; `nilo chat:disconnect` lo corta en el acto.

## Ya usas Nilo

En tu terminal, `nilo update` lo hace todo de una vez: instala la versión nueva, pone al día tus proyectos con copia de
seguridad y los comprueba, preguntando antes de cada cosa (`--yes` se salta las preguntas). Un proyecto con agentes
trabajando se deja para después. Para un solo proyecto está `nilo upgrade --apply`; `init` no sustituye esa migración. Más detalle en la
[guía de instalación y actualización](https://unpkg.com/nilo-cli@latest/docs/private-organization-updates.md).

## Si tienes más de una cuenta

`nilo account:connect` te guía, desde la terminal, para conectar tu otra cuenta con un inicio de sesión que dura un año, y
para dar ese mismo año a la que ya tienes iniciada. Nilo también te lo pregunta al instalar y al actualizar, y puedes
dejarlo para dentro de una semana o de un mes. Cada cuenta se conecta una sola vez, con el nombre que quieras. Después, `nilo account:use trabajo` cambia de una a otra sin volver a
iniciar sesión. Con tu permiso, también deja lista tu terminal, abre una nueva para comprobar que entra de verdad con esa
cuenta y te avisa si no lo consigue; `nilo account:use --off` lo deshace. Además, `nilo account:list` dice cuál es la principal, qué proyectos la usan y cuándo caduca. Nilo nunca
enseña tus credenciales.

Nilo puede repartir los agentes entre tus cuentas: con `nilo account:share trabajo personal`, o `--all` para todas, cada
uno va a la que tiene más cupo libre en ese momento. `nilo top` enseña qué cuenta usa cada agente, y `--off` lo apaga.

Si prefieres decidirlo tú, `nilo profile:set --role developer --executor claude:trabajo,codex` dice quién escribe el
código, por orden de preferencia. Si la elegida se agota, Nilo la espera, salvo que digas otra cosa con `--on-exhausted`.

Con una sola cuenta, `nilo resume:on` hace que Nilo espere a que vuelva tu cupo y continúe solo esa misma conversación,
sin publicar ni borrar nada. `nilo resume:off` lo apaga.

`nilo profile:set --profile adaptativo` usa modelos ligeros en las tareas sencillas y los mejores en las delicadas. También
puedes crear tu propio perfil, con el modelo, el esfuerzo y la cuenta de cada agente, y usarlo en todos tus proyectos:
`nilo profile:create --name mio --from economico`.

`nilo profile:advice` compara lo que cada modelo ha costado de verdad en tu proyecto, con lo que hubo que repetir, y
propone el cambio que más ahorra. `nilo profile:set --save-at 80` usa modelos más ligeros en las tareas sencillas cuando ya
has gastado el 80 % de tu cupo.

## Lo que necesitas

- **Node.js 20.19.0 o posterior** y npm (el instalador de Windows te guía para conseguirlo).
- Una CLI de agente compatible (Claude Code o Codex) y su cuenta.
- Git y GitHub CLI, según el proyecto: `nilo setup` y `nilo init` te dicen qué falta.

## Bueno saberlo

- El instalador de Windows **no está firmado**: si Windows avisa de que protegió tu equipo, pulsa «Más información» y
  «Ejecutar de todas formas». Cada versión publica junto al instalador su huella SHA-256. macOS y Linux se instalan con npm.
- La autonomía y los permisos dependen de tu configuración y del proveedor. En Codex, la protección con hooks requiere
  confiar en el proyecto y aprobarlos; Claude y Codex no dan las mismas señales de seguimiento. `nilo agents:doctor`
  enseña lo que tu integración puede hacer.
- **A quien mantiene Nilo no le llega nada** de ti ni de tus proyectos. El día que se pueda ayudar a mejorarlo enviándole
  qué errores da, Nilo te lo preguntará antes: `nilo improve` enseña el envío exacto.
- Las pruebas y las auditorías ayudan a detectar problemas, pero no garantizan que el resultado esté libre de errores.

## Componentes y comprobaciones

La vista usa **GSAP**, declarada como dependencia npm. Su versión, su licencia y sus huellas están en
los [avisos de terceros](https://unpkg.com/nilo-cli@latest/assets/view/vendor/LICENSES.md) y el manifiesto de esa
carpeta. `npm run verify:package` comprueba que los archivos incluidos coinciden con sus huellas; no es una auditoría
de seguridad completa.

## Documentación

- [Arquitectura y límites](https://unpkg.com/nilo-cli@latest/docs/product-architecture.md)
- [Integración y delegación de agentes](https://unpkg.com/nilo-cli@latest/docs/agent-delegation.md)
- [Mover un proyecto con su Nilo](https://unpkg.com/nilo-cli@latest/docs/mover-el-proyecto.md)
- [Notas de versiones](https://unpkg.com/nilo-cli@latest/docs/release-notes.md)
- [Referencia histórica del README](https://unpkg.com/nilo-cli@latest/docs/referencia-historica.md)

El código propio de Nilo se distribuye bajo la licencia MIT. Los componentes de terceros tienen licencias separadas:
consulta [LICENSE](https://unpkg.com/nilo-cli@latest/LICENSE) y los
[avisos de terceros](https://unpkg.com/nilo-cli@latest/assets/view/vendor/LICENSES.md).
