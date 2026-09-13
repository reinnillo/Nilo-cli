# Project Harness 2.10.3

Project Harness gobierna proyectos `standalone` y `ecosystem` sin depender de
un proveedor de modelos. La verdad operativa y documental reside en `.harness`;
los adaptadores de distribución se derivan de ella.

## Frontera de distribución

El producto viaja en una sola dirección: productor → consumidor. El artefacto
instalable sirve para operar el proyecto consumidor; no transporta identidad del
productor, credenciales, remotos preconfigurados, automatizaciones de desarrollo
ni una ruta incorporada para alterar el origen del producto.

Una persona puede modificar archivos de su propia copia local. Ese hecho del
sistema de archivos no equivale a una capacidad para modificar el producto
original. La actualización también es unidireccional: el consumidor instala un
artefacto posterior que recibe del productor.

## Instalación del artefacto recibido

```text
npm install -g /ruta/al/portable-project-harness-X.Y.Z.tgz --prefix ~/.local
~/.local/bin/project-harness --version
```

Verifica el checksum entregado con el artefacto antes de instalarlo. La
instalación no requiere configurar una cuenta externa del producto.

## Capacidades actuales

- Units con objetivo, write-set, aceptación, claims, historial y auditoría independiente.
- Quality Plans que atan las validaciones y la evidencia al candidato exacto.
- `validate --scope integrity` para la integridad atribuible al candidato; `--scope global-health` informa salud global.
- Ejecución con comando, entorno y aprobación exactos; sin runner verificable el recibo queda `UNVERIFIED`.
- `code:*` valida una unit de código y persiste el recorrido developer → auditor → debugger.
- Storage de señales no confiables, conocimiento PROJECT/ECOSYSTEM aprobado y conectores inventariados.

Consulta [RELEASES.md](RELEASES.md) para el contrato de distribución y la
verificación del artefacto.
