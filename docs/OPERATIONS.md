# Operación

Antes de montar en producción, crear backup o snapshot del repositorio, confirmar árbol Git y ejecutar
`init --dry-run`. El primer montaje queda en `observe`: la deuda previa no bloquea cambios nuevos.

Después del apply, ejecutar `doctor` y `validate`, revisar el diff y crear un commit independiente de
instalación. No activar work-items hasta que los comandos allowlisted de calidad sean reales.

`project-harness validate` informa salud global. Un FAIL no amplía ni bloquea una unit candidata por sí
solo. Clasifique el hallazgo: `DIRECT-CANDIDATE` si rompe el diff o aceptación; `RELATED-FOLLOW-UP` si
otra unit debe resolverlo; `UNRELATED-EVIDENCE` si es realmente ajeno. Sólo el seguimiento relacionado
crea deuda y exige una unit destino existente con enlace bidireccional.

Para recuperar un proceso interrumpido, ejecutar `claims`, revisar `runtime/recovery`, regenerar
`CURRENT`/`HANDOFF` con `generate` y volver a validar. Nunca borrar manualmente un lock vivo.

Rollback: ejecutar primero `uninstall` sin `--apply`, revisar preservados y sólo entonces aplicar. Los
archivos modificados, receipts y runtime se conservan.
