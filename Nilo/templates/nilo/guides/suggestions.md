# Guía: sugerir lo que el proyecto va a necesitar

Quien no conoce una pieza no la pide. Nilo se la sugiere al propietario cuando el proyecto la va a necesitar: una a la
vez, una sola vez, y nunca con alguien trabajando o con otra decisión esperándole. `nilo suggest:list` dice cuáles
convienen aquí, por qué, y qué contestó.

## Qué hacer con `suggestion` en `next`

1. **Por preguntar.** Si el propietario ya te la pidió, no se la preguntes: planifícala y anótalo con
   `nilo suggest:apply --id PIEZA --initiative ID`. Si no, corre `nilo suggest:propose`: la pregunta entra en el lote del
   Human-Gate, con la recomendada primero y «Seguir como hoy» siempre.
2. **Aceptada.** No se ha instalado nada. Planifica una initiative con lo que dice abajo y anota cuál es. Lo que cueste
   dinero, una cuenta o una dependencia nueva se le pregunta antes, con alternativas (guía `human-gate`).
3. **Contestada con sus palabras** (`said`). Haz lo que dijo y anótalo: `--initiative ID`, `--already` si ya la tiene, o
   `--decline` si dijo que no.

«Ya lo tengo» y «Seguir como hoy» no piden nada más, y no se repiten. Si cambia de idea, `nilo suggest:propose --id PIEZA`
la pregunta otra vez. Una sesión desatendida no pregunta ni contesta.

## De dónde sale

Nilo lee sin modelo lo que hay en el proyecto: dependencias de base de datos, un compose, un alojamiento, cómo se
despliega. Lo que aún no existe lo declaras tú al abrir la initiative, con `signals` (guía `initiatives`). No declares una
señal para provocar una sugerencia: si crees que algo hace falta y no está en la lista, díselo.

## Copias de seguridad (`copias`)

- Qué se copia (la base y los ficheros que suben los usuarios), cada cuánto y cuánto se guarda: que él diga cuánto
  trabajo puede permitirse perder.
- La copia sale del equipo donde están los datos. Una en el mismo disco no sirve cuando falla el disco.
- La unit no está hecha hasta **recuperar** una copia en otro sitio y comprobar los datos. Su comando de aceptación es ése.
- Una copia que falla avisa. Las claves de acceso no van en el repositorio.
- Si la base es de un proveedor, mira primero qué copias hace ya su plan, y no montes otras encima sin decírselo.

## Un Docker sólo para este proyecto (`docker`)

Aquí no hay nada que planificar: corre `nilo docker:on` y dile lo que gasta (guía `docker`). Con él puesto, la sugerencia
queda resuelta sola. Si falta Docker en el equipo, la orden dice cómo instalarlo, y eso lo hace el propietario.

## Un entorno de pruebas aparte (`pruebas`)

- Los mismos pasos que publican, con otro destino: `nilo deploy:config` publica en producción; el de pruebas sale antes.
- Sus propios datos y sus propias claves. Datos inventados: los de verdad de sus usuarios no se copian ahí.
- Lo que manda correos, cobra o avisa a alguien va apagado o en modo de prueba en ese sitio.
- Que se note que es el de pruebas, y que no lo encuentre un buscador.
