# Recorrido de releases privados

Este documento es para quien mantiene la distribución de `nilo-cli`. No define proveedor de paquetes ni automatiza publicación: esa decisión permanece en la organización y requiere aprobación del responsable del release.

## Preflight obligatorio

Antes de crear un tag, comprueba que la cuenta que publicará puede leer y
escribir en el remoto y administrar releases:

```text
gh auth status
git ls-remote --exit-code origin refs/heads/main
```

Si cualquiera falla, detén el cierre antes de crear o anunciar la release.
Reautenticar, arreglar permisos o esperar un cambio de acceso no convierte una
release local en una entrega disponible para consumidores.

## Preparar el artefacto

Desde la raíz del paquete, con el árbol de trabajo revisado:

```text
npm test
npm run verify:package
npm run pack:artifact
```

El último comando deja el tarball en `../artifacts/`. Calcula su SHA-256 y entrega nombre, versión y checksum juntos. El artefacto es la unidad distribuible; una copia del repositorio o una etiqueta no la reemplazan.

Antes de autorizar la entrega, comprueba que el paquete no contiene pruebas, metadatos de remotos, credenciales ni rutas hacia el producto productor. `verify:package` bloquea esos casos conocidos, pero no certifica el canal con el que luego se comparte el archivo.

## Publicar sin dejar una release incompleta

Una etiqueta, notas publicadas o una release sin activo no son una entrega. Crea
la release como borrador, adjunta el tarball y verifica la descarga remota antes
de hacerla visible:

```text
gh release create vX.Y.Z --draft --title "Nilo X.Y.Z" --notes-file <notas>
gh release download vX.Y.Z --pattern nilo-cli-X.Y.Z.tgz --dir <directorio-temporal>
```

Adjunta el tarball al borrador antes de ejecutar la descarga. Compara el
SHA-256 del archivo descargado con el que calculaste al construir el artefacto.
Sólo si coinciden publica el borrador como latest. Conserva como evidencia el
nombre de release, el hash local, el hash descargado y la URL del activo. Si
falla la carga, descarga o comparación, no anuncies la versión ni la marques
como cerrada: deja el borrador para corregirlo o elimínalo de forma explícita.

## Acceso de sólo lectura

Si el canal privado necesita autenticación para descargar el tarball o leer sus metadatos, crea una credencial con alcance limitado al repositorio, registro o almacén de releases; permiso de lectura de artefactos y metadatos, sin escritura, administración o borrado; vencimiento corto, propietario identificable y revocación documentada.

La credencial no se pone en `package.json`, `.npmrc` distribuido, argumentos de línea de comandos, capturas de terminal ni archivos del proyecto consumidor. Inyéctala sólo desde el almacén de secretos de la organización para la descarga autorizada. La descarga termina antes de verificar el checksum; instalar no debe requerir conservar el token.

## Actualizar consumidores

Comparte con cada consumidor el artefacto y el checksum, y remítelo a [Actualización privada de Nilo](private-organization-updates.md). No pidas que se edite el paquete instalado ni que se conecte el consumidor al repositorio productor.

Si hay un problema, el consumidor lo reporta con `nilo harness:feedback`, que abre el issue en el tracker de Nilo en un solo paso y no guarda nada en el proyecto; el origen debe ser un remoto GitHub sin credenciales y GitHub CLI debe estar autenticado. Sigue el [triage de feedback](feedback-triage.md).

## Evidencia de release

Conserva, según la política de la organización, el recibo de aprobación, nombre y SHA-256 del tarball, versión, fecha, canal de entrega y resultado de verificaciones. No conviertas esa evidencia en una lista de secretos ni en un mecanismo para controlar instalaciones de consumidores.
