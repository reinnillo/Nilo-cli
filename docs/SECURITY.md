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
- `security-adversary` es L5, read-only por defecto y no obtiene autoridad sólo por su clasificación.
- Una prueba activa exige autorización vigente del propietario con objetivo, entorno, targets y rollback.
- El rol no inicia ataques contra producción, terceros, DNS, pagos, secretos, datos reales o infraestructura
  externa, ni implementa fixes, commits o cambios de producto.
- Sus superficies incluyen auth/sesión, autorización, tenants/IDOR, APIs/webhooks, secretos/configuración,
  dependencias/Cloudflare y riesgos de IA: prompt injection, datos no confiables, exfiltración por
  herramientas y permisos excesivos.
- Developer corrige, auditor certifica y el adversario sólo repite la misma prueba segura para confirmar.
- Close vuelve a comprobar candidato, estado, work-item, claim y audit mediante CAS.
- Runtime está ignorado por Git; receipts de cierre son evidencia publicada y no se eliminan.
- La única memoria persistente autorizada es el registro del Harness; `.claude/memory` y equivalentes de
  proveedor están prohibidos y `knowledge:doctor` puede tratarlos como error cuando se declaran como fuente.
- Una importación verifica SHA-256 entre origen y copia. `memory:purge` requiere `--apply`, un manifest
  coincidente, una ruta específica no amplia y una segunda verificación completa antes de eliminar.
- El conocimiento propuesto permanece fuera de catálogos activos hasta `knowledge:approve --apply`.
- El survey no indexa `.env`, claves, credenciales, secretos, volúmenes ni artefactos de build, y nunca
  activa automáticamente una fuente descubierta.
- Un contrato normativo nuevo requiere metadata `HARNESS-CONTRACT`; un contrato local debe heredar
  `ECOSYSTEM` y no puede contradecir claims globales.
- Los documentos sombra y adapters anidados se reportan como conflicto de autoridad antes de usar el
  contexto para decisiones transversales.

No guardar secretos en work-items, documentación, evidencia o receipts. El harness no despliega, hace
push, migra datos ni obtiene credenciales por sí mismo.
