# Actualización privada de Nilo

Esta guía sirve para organizaciones que reciben `nilo-cli` como artefacto privado. Nilo no descubre, descarga ni publica releases: el equipo operador entrega el archivo `nilo-cli-X.Y.Z.tgz` y su SHA-256 por un canal aprobado.

## Antes de instalar

1. Guarda el tarball y el checksum fuera del repositorio del proyecto.
2. Verifica nombre, versión y checksum contra el canal de la organización. Un enlace reenviado no es evidencia suficiente.
3. Comprueba la integridad local antes de que `npm` toque el prefijo de instalación.

En PowerShell:

```powershell
$artifact = 'C:\ruta\recibida\nilo-cli-X.Y.Z.tgz'
Get-FileHash -Algorithm SHA256 $artifact
```

El valor debe coincidir exactamente con el checksum entregado. Si no coincide, detén la instalación y conserva el archivo sólo como evidencia para el equipo que distribuye releases.

## Instalación inicial

Usa un prefijo controlado por la persona u organización; no hace falta elevar privilegios ni instalar desde el árbol fuente.

```powershell
$prefix = "$env:USERPROFILE\.local"
npm install -g 'C:\ruta\recibida\nilo-cli-X.Y.Z.tgz' --prefix $prefix
& "$prefix\nilo.cmd" --version
```

En sistemas donde npm crea enlaces POSIX, el último comando normalmente es `$prefix/bin/nilo --version`. El resultado debe ser la versión del artefacto verificado, no la que alguien esperaba recibir.

`npm install` termina aquí: no muestra un asistente de Nilo. Si necesitas guía
paso a paso para preparar el entorno después de instalar el CLI, ejecuta:

```powershell
& "$prefix\nilo.cmd" setup --project C:\ruta\del\proyecto
```

El comando pregunta alcance, muestra cada acción y permite `aplicar`, `saltar`
o `salir`. Para montar Nilo en un proyecto no hay wizard: usa primero el preview
y luego la aplicación explícita, sin descartar cambios locales:

```powershell
& "$prefix\nilo.cmd" init --project C:\ruta\del\proyecto --name Ejemplo --dry-run
& "$prefix\nilo.cmd" init --project C:\ruta\del\proyecto --name Ejemplo
& "$prefix\nilo.cmd" validate --project C:\ruta\del\proyecto --scope integrity
git -C C:\ruta\del\proyecto diff --check
```

Para cambiar un `.Nilo/` ya montado, usa `upgrade`; no esperes que `init` haga
esa migración.

## Reemplazo por una versión posterior

No edites la instalación anterior para “actualizarla”. Verifica primero el nuevo tarball y conserva una copia identificable del anterior hasta completar la comprobación. Luego instala el nuevo artefacto en el mismo prefijo y valida la versión:

```powershell
npm install -g 'C:\ruta\recibida\nilo-cli-X.Y.Z.tgz' --prefix $prefix
& "$prefix\nilo.cmd" --version
```

La actualización del launcher y la actualización del estado `.Nilo/` son operaciones distintas. Para un proyecto ya montado, primero inspecciona el preview y sólo después autoriza la migración:

```powershell
& "$prefix\nilo.cmd" upgrade --project C:\ruta\del\proyecto
& "$prefix\nilo.cmd" upgrade --project C:\ruta\del\proyecto --apply
& "$prefix\nilo.cmd" validate --project C:\ruta\del\proyecto --scope integrity
```

`upgrade --apply` crea y verifica un backup. Si la migración no resulta aceptable, usa únicamente la ruta que el preview y el recibo identifican:

```powershell
& "$prefix\nilo.cmd" upgrade:rollback --project C:\ruta\del\proyecto --backup RUTA_ABSOLUTA --apply
```

No borres `.Nilo/`, no ejecutes una restauración genérica de Git y no sustituyas un backup por otro proyecto: esas acciones destruyen la relación verificable entre proyecto, plan y recibo.

## Incidentes de distribución

Detén el avance y registra el hecho ante checksum distinto, binario con versión inesperada, fallo de `validate --scope integrity` después de migrar, o desajuste de versiones entre launcher y `.Nilo`. Conserva nombre del artefacto, SHA-256 calculado, ambas versiones y salida redactada. No adjuntes tokens, archivos `.env` ni credenciales.
