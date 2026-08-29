# Upgrade 1.6.0 — conocimiento operativo de ecosistema

## Problema

El modo `ecosystem` heredaba correctamente los catálogos, pero el contexto compilado incluía únicamente
fuentes `ACTIVE`. Las fuentes históricas y el código real aparecían como un índice pasivo; por ello un
agente podía conocer que existía `auth-service` sin recuperar el procedimiento concreto para crear y
asignar un permiso. Además, documentos homónimos fuera de `.harness` podían actuar como una segunda verdad.

## Contrato nuevo

- La primera inicialización `ecosystem` ejecuta un survey read-only de toda la raíz.
- El survey clasifica rutas por arquitectura, identidad/permisos, APIs, datos, infraestructura,
  notificaciones, seguridad y pruebas.
- No copia contenidos, no activa conocimiento y excluye secretos, cuarentenas, `.env`, claves, volúmenes,
  builds, dependencias y directorios privados de proveedores (`.claude`, `.codex`, `.agents`).
- `context:build` usa la unit activa para recuperar automáticamente referencias seguras y rutas de
  evidencia relevantes. Prioriza guías cuyo nombre/ruta coincide con el dominio de la tarea y degrada
  material histórico `legacy`, evitando que un documento grande gane sólo por repetir palabras comunes.
- En modo `ecosystem`, una unit puede declarar `read_set` y `write_set` relativos hacia proyectos hermanos
  (por ejemplo `../auth-service/...`), pero el Harness rechaza cualquier ruta que salga de la raíz del
  ecosistema. En `standalone`, el límite sigue siendo la raíz del único proyecto.
- Los contratos globales tienen precedencia; los locales declaran `inherits: ["ECOSYSTEM"]` y sólo
  extienden la autoridad global.
- Los contratos normativos nuevos requieren metadata `HARNESS-CONTRACT`; claims contradictorios se
  rechazan antes de publicar.
- `knowledge:reconcile` audita todos los proyectos instalados y `knowledge:doctor` falla ante documentos
  de autoridad fuera de `.harness`.
- Las instalaciones nuevas escriben documentación únicamente en `.harness/docs`.

## Compatibilidad y migración

Los contratos antiguos sin metadata siguen siendo legibles y producen advertencias hasta normalizarse.
Los documentos sombra no se eliminan automáticamente: deben importarse con hash, reconciliarse y moverse
o retirarse de forma explícita. El survey puede repetirse después de cambios estructurales.

## Verificación

```bash
npm test
npm run check
git diff --check
```

La regresión cubre survey seguro, ranking contextual de permisos, alcance transversal acotado al ecosistema,
detección de documentos sombra, reconciliación de ecosistema y rechazo de claims locales contradictorios.
