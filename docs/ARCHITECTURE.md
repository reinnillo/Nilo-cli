# Arquitectura

El core recibe una raíz de proyecto y sólo opera bajo ella. `install` resuelve el layout y genera un
manifest; `work-items` conserva intención versionada; `claims` e `history` usan estado efímero bajo
`.harness/runtime`; `quality`, `audit` y `close` ligan la entrega al candidato Git exacto.

`quality` limita el plan al diff candidato y criterios de aceptación directos. `validate` es una sonda de
salud global con `candidate_effect: none`; no participa en el gate local. `findings` separa hallazgos
directos, seguimientos relacionados y evidencia ajena. Los seguimientos relacionados enlazan dos
work-items en ambos sentidos y el cierre vuelve a verificar destino, evidencia y hashes.

La CLI es un adapter. En local, Docker o VPS se ejecuta el mismo proceso Node contra un filesystem
montado. Un agente como Renn no obtiene permisos por prompt: debe invocar la CLI con un rol permitido,
claim vigente y evidencia verificable.

La coordinación usa locks de directorio atómicos y archivos JSON escritos mediante temporary + rename.
No pretende coordinar filesystems sin semántica atómica; esos entornos requieren un adapter distinto.
