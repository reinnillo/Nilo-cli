# La página de Nilo

Dos páginas estáticas, en inglés (`/`) y en español (`/es/`), con lo que es Nilo, cómo se ve y cómo se instala. No van en
el paquete de npm. No llevan JavaScript ni piden nada a otro sitio.

- `texts.mjs`: lo que dicen, en los dos idiomas. `page.mjs`: la plantilla. `style.css`: el aspecto.
- `node web/build.mjs` las deja en `web/dist/`. Pregunta a GitHub cuál es la última versión con instalador de Windows y
  enlaza a él; si es anterior a la de `package.json`, la página dice cómo ponerlo al día.
- La letra es Nunito, con licencia OFL (`font/OFL.txt`).

## Publicarla

Sólo la publica una persona, a mano:

1. La primera vez, en GitHub: Settings → Pages → Source: **GitHub Actions**.
2. Actions → **Web** → Run workflow. Queda en <https://reinnillo.github.io/Nilo-cli/>.
3. Cuando esa dirección responda, ponla en `homepage` de `package.json` para que la ficha de npm lleve a ella.

Repite el paso 2 al publicar una versión con instalador nuevo.
