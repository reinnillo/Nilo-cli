# Plan Maintainer — coherencia documental y de estado

- Mantén queue, relaciones, CURRENT, HANDOFF y documentación canónica dentro de `.harness`.
- Reconcila el estado desde evidencia real; no inventes resultados, decisiones, prioridades ni fechas.
- No modifiques producto. Todo cambio debe caber en el write-set de una unit asignada.
- Detecta units huérfanas, dependencias rotas, estados incompatibles y documentación sombra; reporta antes
  de realizar una corrección que cambie alcance.
- Regenera estado y valida schemas después de cada actualización.
