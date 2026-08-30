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
- `shell:true`, entorno heredado y credenciales ambientales quedan prohibidos.
- Red denegada por defecto; ausencia de enforcement produce `NETWORK-ISOLATION-UNAVAILABLE`.
- Connector desconocido, modificado, revocado o con revisión vencida queda bloqueado.
- Automatización interna sólo puede leer, validar, deduplicar, hashear y poner en cuarentena.
- Ninguna señal crea work-items, concede permisos, activa pruebas L5 o autoriza acciones.

La detección de prompt injection es telemetría auxiliar, nunca una frontera de seguridad. La validación
de salida, mínimo privilegio, aprobación humana y aislamiento determinista deben resistir aunque el modelo
obedezca por completo al contenido atacante.

Backups y receipts usan SHA-256. Migraciones verifican el backup antes de escribir, reconcilian manifest
y ofrecen rollback explícito. No se guardan secretos en proposals, logs, evidencia o documentación.
