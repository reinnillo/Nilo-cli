# Guía: llevar un proyecto a otro equipo

`nilo project:pack` guarda en una carpeta, cifrado, todo lo que el proyecto necesita para funcionar en otro sitio: sus
programas, sus ficheros, sus datos y sus claves. No lo da por bueno sin instalarlo antes en un Docker vacío.

## Guardarlo

1. El proyecto tiene que estar en marcha en ese equipo, levantado con `docker compose`.
2. `nilo project:pack`. Lee los datos y las claves, así que desde una sesión pide antes el permiso del propietario: enséñale
   qué va a leer. No se puede desde el chat ni en una sesión desatendida.
3. Mira `status`:
   - `PASS`: se instaló en un Docker vacío y sin internet, cada fichero y las filas de cada tabla coinciden, y arrancó.
   - `REFUSED`: hay algo que no sabe copiar. `refused` lo nombra con lo que hay que hacer. No se guardó nada.
   - `FAIL`: el ensayo falló; `rehearsal.why` dice dónde. Con `data`, los datos están bien y lo que falla es arrancar: puede
     ser por la falta de internet del ensayo. No digas que sirve sin explicárselo.
4. Dile al propietario dónde quedó (`package`), dónde está la clave (`key`), que guarde las dos por separado, y lee con él
   `stays`: lo que no viaja. No abras ni enseñes la clave.

## Lo que entiende

PostgreSQL, que se copia en marcha, y ficheros. Otra base (MySQL, Redis, MongoDB, SQLite…) sólo parada: `refused` da la
orden para pararla, y pararla la decide el propietario. Lo que esté fuera de la carpeta del proyecto se mete dentro o se deja
atrás a sabiendas con `--leave`.

## Cambiar de equipo de verdad

1. Ensáyalo un día antes con el proyecto en marcha.
2. El día del cambio, para lo que recibe a los usuarios (la base sigue encendida) y repite `nilo project:pack`: lo que entre
   después de `taken_at` no va.
3. Copia la carpeta al otro equipo y, allí, `sh instalar.sh`. Pide la clave. Sólo necesita Docker con compose, ni Nilo ni
   internet, y vuelve a comprobar cada dato. No toca nada que ya exista.
4. Cuando funcione, apunta el dominio. El equipo viejo se apaga después, no antes.

`nilo project:rehearse --package CARPETA` repite el ensayo de un paquete. Hace falta sitio para unas tres copias del proyecto.
