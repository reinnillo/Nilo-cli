# Nilo 1.3.0

![Nilo: tus agentes, trabajando en equipo. Un ajolote rosado con pañuelo morado.](https://unpkg.com/nilo-cli@latest/assets/nilo-portada.png)

**Organiza el trabajo de agentes de IA en tus proyectos y sigue su avance desde una vista local.**

Nilo ayuda a planificar tareas, coordinar agentes y comprobar sus entregas. Puedes trabajar con Claude Code o Codex y consultar qué está pasando sin perseguir conversaciones y archivos.

## Instala Nilo

### Instalador gráfico

En Windows, descarga el instalador de las [versiones en GitHub](https://github.com/reinnillo/Nilo-cli/releases)
(`nilo-X.Y.Z-windows-x64.exe`). El nombre indica el sistema y la arquitectura; revisa las notas y la huella SHA-256
de la versión para saber cómo se ha verificado. El instalador no está firmado: Windows puede avisar de que protegió
tu equipo; pulsa «Más información» y «Ejecutar de todas formas». Para macOS y Linux, instala desde npm. El instalador te guía para comprobar las
herramientas, elegir una carpeta y revisar los cambios antes de preparar el proyecto. Por defecto te lleva a la app de
Claude: en su sección «Code» eliges la carpeta y pegas la primera petición, sin terminal. Si prefieres la terminal,
elige Claude Code o Codex y el instalador lo abre con la petición enviada. La cuenta del agente y sus aprobaciones se
gestionan con su proveedor.

### Desde npm

Necesitas **Node.js 20.19.0 o posterior** y npm. Para trabajar con agentes necesitas además una CLI compatible y su cuenta. Git y GitHub CLI se usan según el proyecto; `nilo init` te indica qué falta.

```sh
npm install -g nilo-cli
nilo --version
```

## Empieza en tu proyecto

Primero revisa los cambios que propone la instalación; luego monta Nilo en la raíz que quieras gestionar:

```sh
nilo init --project /ruta/a/tu-proyecto --name MiProyecto --dry-run
nilo init --project /ruta/a/tu-proyecto --name MiProyecto
nilo validate --project /ruta/a/tu-proyecto --scope integrity
```

`init` prepara archivos y configuración del proyecto; no instala las herramientas que falten. Abre Claude Code o Codex en el proyecto para continuar con la exploración y planificación. En Codex, los hooks de Nilo necesitan tu aprobación en `/hooks`.

Para actualizar un proyecto que ya tiene Nilo, usa `nilo upgrade`: `init` no sustituye esa migración. Para actualizar el CLI, consulta `nilo update` y usa `nilo update --apply` cuando decidas instalarla. [Guía de instalación y actualización](https://unpkg.com/nilo-cli@latest/docs/private-organization-updates.md).

## Mira el trabajo

```sh
nilo view
```

Abre una página local para consultar el avance, los agentes, las preguntas pendientes y el consumo comunicado por los proveedores. Para cerrarla, usa `nilo view --stop`.

![Vista local de Nilo con el observatorio de consumo](https://unpkg.com/nilo-cli@latest/docs/img/nilo-view.png)

## Qué puede hacer

- **Coordinar trabajo:** organiza tareas y delegaciones, y ejecuta comprobaciones de aceptación sobre las entregas.
- **Trabajar sin que estés delante:** eliges las initiatives y su orden; Nilo conserva un informe de lo ocurrido y las preguntas pendientes.
- **Explorar el proyecto:** reúne evidencia y presenta hallazgos antes de proponer cambios.
- **Recordar y anotar:** la memoria del proyecto crece sin tope y cada mensaje llega con lo que sabe de él; lo que queda para después se guarda como nota (`nilo note:add`), con su número, su app y su estado, y se encuentra con `nilo note:search`; las abiertas que tienen que ver llegan solas con cada mensaje, y las que un cambio pudo resolver se revisan con `nilo note:review`.
- **Conectar máquinas:** un hub Git privado permite compartir información y coordinar trabajo entre instalaciones.

La autonomía y los permisos dependen de tu configuración y del proveedor. En Codex, la protección mediante hooks requiere confiar en el proyecto y aprobarlos; Claude y Codex no ofrecen las mismas señales de seguimiento. Las pruebas y revisiones ayudan a detectar problemas, pero no garantizan que el resultado esté libre de errores. `nilo agents:doctor` muestra las capacidades de la integración instalada.

## Componentes y comprobaciones

Nilo declara **GSAP** y **Three.js** como dependencias npm para la vista. Sus versiones, licencias y huellas están en los [avisos de terceros](https://unpkg.com/nilo-cli@latest/assets/view/vendor/LICENSES.md) y el manifiesto de esa carpeta. `npm run verify:package` comprueba que esos archivos incluidos coincidan con sus huellas; eso no equivale a una auditoría de seguridad completa. Los análisis de dependencias de npm cubren lo declarado y no sustituyen una auditoría de seguridad completa.

## Documentación

- [Arquitectura y límites](https://unpkg.com/nilo-cli@latest/docs/product-architecture.md)
- [Integración y delegación de agentes](https://unpkg.com/nilo-cli@latest/docs/agent-delegation.md)
- [Notas de versiones](https://unpkg.com/nilo-cli@latest/docs/release-notes.md)
- [Referencia histórica del README](https://unpkg.com/nilo-cli@latest/docs/referencia-historica.md)

El código propio de Nilo se distribuye bajo la licencia MIT. Los componentes de terceros tienen licencias separadas: consulta [LICENSE](https://unpkg.com/nilo-cli@latest/LICENSE) y los [avisos de terceros](https://unpkg.com/nilo-cli@latest/assets/view/vendor/LICENSES.md).
