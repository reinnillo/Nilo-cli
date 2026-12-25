# Actualización de Nilo

Esta guía es para quien instala y actualiza `nilo-cli`. Desde 1.0.22 Nilo se publica en npm: se instala desde el
registro, `nilo update` lo actualiza y `next` avisa cuando hay una versión nueva. Antes se entregaba como tarball
privado; ese canal ya no se usa.

## Instalación inicial

Usa un prefijo que controles tú; no hace falta elevar privilegios ni instalar desde el árbol fuente.

```powershell
$prefix = "$env:USERPROFILE\.local"
npm install -g nilo-cli --prefix $prefix
& "$prefix\nilo.cmd" --version
```

En sistemas donde npm crea enlaces POSIX, el último comando es `$prefix/bin/nilo --version`. Sin `--prefix`, npm
usa su prefijo global. npm comprueba la integridad del paquete contra el registro al instalarlo.

`npm install` termina aquí: no hay asistente ni `setup`. Para montar Nilo en un proyecto, usa primero el preview y
luego la aplicación explícita, sin descartar cambios locales. `init` dice lo que falta del entorno y cómo tenerlo:

```powershell
& "$prefix\nilo.cmd" init --project C:\ruta\del\proyecto --name Ejemplo --dry-run
& "$prefix\nilo.cmd" init --project C:\ruta\del\proyecto --name Ejemplo
& "$prefix\nilo.cmd" validate --project C:\ruta\del\proyecto --scope integrity
git -C C:\ruta\del\proyecto diff --check
```

Para cambiar un `.Nilo/` ya montado, usa `upgrade`; no esperes que `init` haga esa migración.

## Actualizar

Al abrir una sesión de Claude o de Codex, Nilo consulta el registro como mucho cada 6 horas, sin hacerte esperar. Si hay
una versión nueva, o si tu proyecto se quedó en una anterior a la de tu programa, la sesión te lo dice al abrirse, con la
orden que la pone y el recordatorio de cerrarla y volver a abrirla. En tu terminal,
`nilo update` lo hace todo seguido, preguntando antes de cada cosa: instala la versión nueva, pone al día con ella los
proyectos de la máquina, con copia de seguridad, y los comprueba. Con `--yes` no pregunta. Un proyecto con agentes
trabajando o en una versión posterior se salta, y si uno falla los demás siguen y el resumen lo dice.

Para un programa o un agente no hay preguntas, y cada paso va por separado:

```powershell
nilo update --check    # dice la versión instalada y la del registro
nilo update --apply    # instala la nueva en el mismo prefijo que este CLI
```

`update --apply` comprueba el `--version` nuevo, enseña las notas desde tu versión y dice qué proyectos necesitan
`upgrade`: el actual y los del hub. Así, sin una persona delante y sin `--yes`, nunca corre `upgrade` por su cuenta. Sin red, o si npm falla, lo dice y no
cambia nada de Nilo. Una sesión desatendida no instala: instalar es del propietario. Si usas `npx`, no hay nada
que instalar: `npx nilo-cli@latest` ya trae la última.

La actualización del CLI y la del estado `.Nilo/` son operaciones distintas. Para un proyecto ya montado, primero
inspecciona el preview y sólo después autoriza la migración:

```powershell
nilo upgrade --project C:\ruta\del\proyecto
nilo upgrade --project C:\ruta\del\proyecto --apply
nilo validate --project C:\ruta\del\proyecto --scope integrity
```

`upgrade --apply` crea y verifica un backup. Si la migración no resulta aceptable, usa únicamente la ruta que el
preview y el recibo identifican:

```powershell
nilo upgrade:rollback --project C:\ruta\del\proyecto --backup RUTA_ABSOLUTA --apply
```

Cada actualización deja su copia en `.Nilo/runtime/upgrades/`. `nilo runtime:clean` enseña lo que ocupan y con `--apply`
conserva sólo la última; desde entonces, cada actualización quita las anteriores a la suya.

No borres `.Nilo/`, no ejecutes una restauración genérica de Git y no sustituyas un backup por otro proyecto: esas
acciones destruyen la relación verificable entre proyecto, plan y recibo.

## Pasar de un tarball privado a npm

Quien tiene una versión instalada desde un tarball (22.x o anterior) la reemplaza una vez a mano, en el mismo
prefijo:

```powershell
npm install -g nilo-cli --prefix $prefix
& "$prefix\nilo.cmd" --version
nilo upgrade --project C:\ruta\del\proyecto
nilo upgrade --project C:\ruta\del\proyecto --apply
```

Desde ahí, `nilo update` se encarga. 1.0.22 va después de 22.8.0: la numeración empezó una línea nueva, y el
manifest de cada proyecto guarda su línea para que `upgrade` sepa el orden. Si cambias de prefijo, los hooks del
proyecto siguen citando el CLI viejo: `next` lo dice con `AGENT-INTEGRATION-STALE`, y `upgrade --apply` reescribe
la integración. Un CLI 22.x que no se actualizó rechaza un proyecto ya subido a 1.0.22 con `UPGRADE-FROM-TOO-OLD`;
no lo corrompe. Actualiza ese CLI.

Un proyecto anterior a 11.0.0 sube primero con el tarball 12.x que te dio quien te entregó Nilo: npm no lo tiene.
Si te llega un tarball para instalar sin red, comprueba su SHA-256 antes de que `npm` toque el prefijo:

```powershell
Get-FileHash -Algorithm SHA256 'C:\ruta\recibida\nilo-cli-X.Y.Z.tgz'
npm install -g 'C:\ruta\recibida\nilo-cli-X.Y.Z.tgz' --prefix $prefix
```

## Incidentes

Detén el avance y repórtalo con `nilo harness:feedback` si ves una integridad que npm rechaza, un binario con una
versión inesperada, un fallo de `validate --scope integrity` después de migrar o un desajuste de versiones entre el
launcher y `.Nilo`. El informe se guarda en tu máquina y se lo envías a quien te entregó Nilo. No adjuntes tokens,
archivos `.env` ni credenciales.
