# Guía: dónde guardar el conocimiento

- **Local (por defecto, PROJECT):** sólo tiene sentido en este proyecto: su arquitectura, sus contratos, sus
  decisiones de dominio. En la duda, local: promover después es barato.
- **Global (`--global`, ECOSYSTEM):** sirve a más de un proyecto: procedimientos de deploy, convenciones
  transversales, autoridades y permisos del ecosistema.
- Un dato tipado y reutilizable (`deploy.registry=ghcr.io`) no es un documento: va con
  `nilo knowledge:fact:publish`, que arrastra `supersedes` y deja STALE lo que dependía del valor viejo.
- Se envía con `nilo knowledge:share --file PATH --title TEXT [--global]`. Propone, no publica: lo aprueba
  el architect con `nilo knowledge:approve` tras revisarlo. Quien lo propuso nunca lo aprueba.
- Material externo o sin verificar entra con `nilo knowledge:import` como `REFERENCE`/`UNTRUSTED`, jamás
  como autoridad. Hallazgos, logs e investigaciones van a `.Nilo/storage` y son evidencia no confiable.
- No crees memorias privadas ni documentación paralela fuera de `.Nilo`.
