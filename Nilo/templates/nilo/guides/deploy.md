# Guía: desplegar lo aprobado

El despliegue va detrás del juez: sólo sale lo que ya está commiteado y pasó la comprobación conjunta de su bloque. No hay
modo urgente que despliegue antes; la velocidad sale de no tener saltos de más, no de saltarse al auditor.

- El proyecto declara cómo se despliega: `nilo deploy:config --command TEXT`. Sin comando, el PASS sólo
  commitea y no hay nada que desplegar.
- El propietario lo autoriza una vez, en el gate del proyecto (`nilo human-gate:list --initiative @proyecto`),
  en el mismo lote que el resto del Human-Gate. Un comando nuevo vuelve a pedirla; un «No autorizar» deja los
  PASS sin despliegue pendiente.
- Con el PASS de la última entrega, Nilo deja el bloque pendiente de desplegar y `next` te da `nilo deploy`: lo ejecutas tú, una vez
  para todo lo pendiente, desde la raíz del proyecto. El resultado, con la salida, queda en el registro de cada
  bloque (`nilo code:block:show --block REF`).
- Si falla, no se cierra nada: lo pendiente sigue pendiente y `next` lo muestra como `DEPLOY-FAILED` con la
  salida. Corrige la causa (una unit si es del código, la configuración si es del entorno) y vuelve a desplegar.
