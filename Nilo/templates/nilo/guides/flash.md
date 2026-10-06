# Guía: modo flash

Una urgencia del propietario (un desarrollo, una corrección o un parche de última hora) que no puede esperar al
flujo normal. Primero producción, después la garantía, que no se salta. `next` conduce el flash antes que
cualquier otra unit.

1. Ábrelo con la petición tal como la dio el propietario: `nilo flash:start --request TEXT`. Su petición autoriza
   desplegar sin commit ni push; no vuelvas a preguntarle.
2. Investiga lo justo (o delégalo al planner) y deja la indicación para el developer:
   `nilo flash:brief --id FLASH-NNN --agent-id ID --instruction TEXT --path PATH --test COMMAND --deploy COMMAND`.
   Las rutas acotan lo que puede tocar; la prueba es específica del cambio; el despliegue es el del proyecto
   (`DEPLOYMENT.md`).
3. Delega al developer con un subagente. Codea sólo en esas rutas y entrega con
   `nilo flash:deliver --id FLASH-NNN --agent-id ID --summary TEXT`: la prueba corre y, en rojo, sigue codeando.
4. Despliega tú: `nilo flash:deploy --id FLASH-NNN --agent-id ID --apply`. No commitees ni pushees.
5. Delega al planner la verificación: `nilo flash:verify --id FLASH-NNN --agent-id ID --verdict OK|ISSUES --notes TEXT`.
   Con OK pasa al auditor; con ISSUES vuelve al developer (paso 3) y, tras redesplegar, otra vez al planner.
6. Delega al auditor, un agente que no codeó el flash:
   `nilo flash:audit --id FLASH-NNN --agent-id ID --verdict PASS|FAIL --notes TEXT`. Con FAIL vuelve al developer
   (paso 3) y, tras redesplegar, otra vez al auditor.
7. Con el PASS: `nilo flash:commit --id FLASH-NNN --agent-id ID --apply`. Commitea sólo lo probado y desplegado,
   pushea y cierra el flash.

El flash no abre units ni toca el plan. Todo queda en su registro y en `.Nilo/work/flash/FLASH-NNN.md`: la
verificación, la auditoría y el documento para retomar el cambio con el flujo normal.
