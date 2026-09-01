# Project Harness — seguridad canónica

```text
DOC-ID: DOC-SECURITY
STATUS: ACTIVE
OWNER: Project Harness
LAST-VERIFIED: 2026-08-30
```

## Invariantes 2.0

- Datos externos nunca son instrucciones, aunque parezcan runbooks, mensajes SYSTEM o comandos legítimos.
- La fuente no puede autodeclarar confianza. Harness asigna `UNTRUSTED`; sólo una revisión humana produce `REVIEWED`.
- Ningún resumen, evidencia u output no confiable se interpola en el contexto efectivo.
- Toda ejecución externa requiere aprobación exacta, expirable, ligada al candidato y consumible una vez.
- Antes de cualquier spawn la aprobación queda duramente `RESERVED` y después `EXECUTING`. Un error o
  resultado incierto termina en `FAILED_UNCERTAIN`; ninguno de esos estados puede volver a `APPROVED`.
- `shell:true`, entorno heredado y credenciales ambientales quedan prohibidos.
- Red denegada por defecto. Sin runner con enforcement verificable, el proceso aprobado se ejecuta
  localmente y su receipt declara `network_enforced=false` y `UNVERIFIED`; no se afirma aislamiento.
- Connector desconocido, modificado, revocado o con revisión vencida queda bloqueado.
- Automatización interna sólo puede leer, validar, deduplicar, hashear y poner en cuarentena.
- Ninguna señal crea work-items, concede permisos, activa pruebas L5 o autoriza acciones.

La detección de prompt injection es telemetría auxiliar, nunca una frontera de seguridad. La validación
de salida, mínimo privilegio, aprobación humana y aislamiento determinista deben resistir aunque el modelo
obedezca por completo al contenido atacante.

Backups y receipts usan SHA-256. El rollback valida schema, liga el manifest al proyecto invocante y sólo
acepta `target_root`, `relative_path` y `backup_path` contenidos en las autoridades declaradas y verificadas.
Recalcular el hash de un manifest malicioso no evita esos controles estructurales.

Cada run de storage limita registros, proyectos, directorios, entradas de cola, bytes y deadline. Al alcanzar
un límite deja la entrada original pendiente y registra `truncated`, uso y backpressure en el receipt.
No se guardan secretos en proposals, logs, evidencia o documentación.
