# Recorrido de releases

Este documento es para quien publica `nilo-cli`. Desde 1.0.22 el canal es npm público: cada release publica en el
registro el mismo tarball que construye y verifica, y quien usa Nilo lo instala y lo actualiza desde ahí
(`npm i -g nilo-cli`, `nilo update`). El tarball es la unidad distribuible; una copia del repositorio o una etiqueta
no la reemplazan.

## Preflight obligatorio

Antes de crear un tag, comprueba que la cuenta que publicará puede escribir en el remoto y publicar en npm:

```text
gh auth status
git ls-remote --exit-code origin refs/heads/main
npm whoami
```

Si cualquiera falla, detén el cierre antes de crear o anunciar la release. Publicar en npm exige la cuenta del
propietario con 2FA: el código OTP lo da él en el momento, y no hay forma de publicar a medias sin él.

## Preparar el artefacto

Desde la raíz del paquete, con el árbol de trabajo revisado y en el commit del tag:

```text
npm run check
npm run verify:package
npm run pack:artifact
```

El último comando deja `../artifacts/nilo-cli-X.Y.Z.tgz`. Calcula su SHA-256 y entrega nombre, versión y checksum
juntos. Comprueba que su `package.json` y su `src/core/version.mjs` dicen `X.Y.Z` y que no contiene pruebas,
metadatos de remotos, credenciales ni rutas hacia el producto productor. `verify:package` bloquea esos casos
conocidos y cualquier referencia al canal privado de descarga, que ya nadie puede usar.

## Publicar en npm el mismo tarball

Publica el archivo verificado, no el árbol de trabajo:

```text
npm publish ../artifacts/nilo-cli-X.Y.Z.tgz
```

`package.json` declara `publishConfig.access: public`. El código propio de Nilo se distribuye bajo MIT; `LICENSE` señala que los componentes de terceros conservan sus propias licencias. El campo de npm remite a ese archivo.

Después comprueba que el registro sirve los mismos bytes y que se instalan:

```text
npm view nilo-cli@X.Y.Z dist.integrity
node -e "const {createHash}=require('node:crypto');console.log('sha512-'+createHash('sha512').update(require('node:fs').readFileSync(process.argv[1])).digest('base64'))" ../artifacts/nilo-cli-X.Y.Z.tgz
npm install -g nilo-cli@X.Y.Z --prefix <directorio-temporal>
```

Las dos integridades tienen que ser iguales, y el `nilo --version` del prefijo temporal tiene que dar `X.Y.Z`.
Conserva como evidencia la versión, el SHA-256 local, la integridad del registro y el resultado de la instalación.
Si falla la publicación, la integridad o la instalación, no anuncies la versión ni la marques como cerrada.

Una versión publicada en npm no se reescribe: si salió mal, se arregla con la siguiente. `npm unpublish` sólo es
para un paquete roto en sus primeras horas, y deja ese número inutilizable para siempre.

## Credenciales

La credencial de npm no se pone en `package.json`, en un `.npmrc` distribuido, en argumentos de línea de comandos,
en capturas de terminal ni en archivos de un proyecto. Quien instala no necesita ninguna: el paquete es público.

## Actualizar consumidores

Nadie tiene que recibir un archivo: `next` avisa a la sesión del propietario cuando el registro tiene una versión
nueva, y `nilo update --apply` la instala en el mismo prefijo. Remite a [Actualización de Nilo](private-organization-updates.md)
para la instalación inicial y para subir cada proyecto con `upgrade`. No pidas que se edite el paquete instalado.

Si hay un problema, el consumidor lo reporta con `nilo harness:feedback`. Sigue el [triage de feedback](feedback-triage.md).

## Evidencia de release

Conserva el nombre y SHA-256 del tarball, la versión, la fecha, la integridad del registro y el resultado de las
verificaciones. No conviertas esa evidencia en una lista de secretos.
