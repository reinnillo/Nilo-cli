# Seguridad

- Todas las rutas aportadas se normalizan y deben permanecer bajo la raíz real del proyecto.
- El montaje sólo crea archivos ausentes; una carrera deja un ganador mediante `COPYFILE_EXCL`.
- Claims exigen rol, owner, TTL y ownership exacto para heartbeat/release/resultado.
- Los write-sets activos no pueden solaparse.
- Quality no ejecuta comandos: selecciona únicamente comandos allowlisted en configuración.
- Audit exige que auditor y ejecutor sean identidades distintas y liga hashes de toda evidencia.
- Sólo un finding `DIRECT-CANDIDATE` puede justificar FAIL; la salud global no altera el veredicto local.
- `RELATED-FOLLOW-UP` exige evidencia, causalidad, rutas, unit destino y relación bidireccional.
- `UNRELATED-EVIDENCE` no genera deuda abierta.
- Close vuelve a comprobar candidato, estado, work-item, claim y audit mediante CAS.
- Runtime está ignorado por Git; receipts de cierre son evidencia publicada y no se eliminan.

No guardar secretos en work-items, documentación, evidencia o receipts. El harness no despliega, hace
push, migra datos ni obtiene credenciales por sí mismo.
