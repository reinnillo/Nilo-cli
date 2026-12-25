import { LINKS, TEXTS } from "./texts.mjs";

/** Dónde se publica (GitHub Pages). Sólo la usa lo que otras páginas leen de ésta: la imagen al compartirla y su idioma hermano. */
export const ADDRESS = "https://reinnillo.github.io/Nilo-cli/";

const esc = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const list = (items, build) => items.map(build).join("\n");

/** La descarga más reciente que trae instalador de Windows, o null. Ningún enlace ni versión se escribe a mano: envejecería. */
export function installerOf(releases) {
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    const file = release.assets.find((asset) => /-windows-x64\.exe$/.test(asset.name));
    if (file) return { version: release.tag_name.replace(/^nilo@/, ""), url: file.browser_download_url, size: Math.round(file.size / 1e6) };
  }
  return null;
}

function windows(text, { installer, version }) {
  if (!installer) return `<p>${esc(text.none)}</p><pre>npx nilo-cli</pre>`;
  return `<ol>${list(text.steps, (step) => `<li>${esc(step)}</li>`)}</ol>
      <p class="get"><a class="button" href="${esc(installer.url)}">${esc(text.button)}</a> <span>${esc(text.size(installer.version, installer.size))}</span></p>
      <p>${esc(text.warning)}</p>
      ${installer.version === version ? "" : `<p>${esc(text.old(installer.version, version))}</p><pre>nilo update --apply</pre>`}`;
}

/** Una página entera en un idioma. Sin JavaScript y sin pedir nada a otro sitio: lo impide su propia política. */
export function pageOf(lang, release) {
  const text = TEXTS[lang];
  const root = "../".repeat(text.path.split("/").length - 1);
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'">
<title>${esc(text.title)}</title>
<meta name="description" content="${esc(text.description)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(text.title)}">
<meta property="og:description" content="${esc(text.description)}">
<meta property="og:image" content="${ADDRESS}img/card.png">
<link rel="canonical" href="${ADDRESS}${text.path}">
${list(Object.entries(TEXTS), ([name, { path }]) => `<link rel="alternate" hreflang="${name}" href="${ADDRESS}${path}">`)}
<link rel="icon" href="${root}img/icon.png">
<link rel="preload" href="${root}font/nunito.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${root}style.css">
</head>
<body>
<header class="hero">
  <nav class="in">
    <b>Nilo</b>
    <a href="#see">${esc(text.nav.see)}</a>
    <a href="#install">${esc(text.nav.install)}</a>
    <a href="#know">${esc(text.nav.know)}</a>
    <a class="language" href="${text.other.href}" lang="${text.other.lang}" hreflang="${text.other.lang}">${esc(text.other.label)}</a>
  </nav>
  <div class="in first">
    <div>
      <h1>${esc(text.hero.title)}</h1>
      <p>${esc(text.hero.text)}</p>
      <p><a class="button" href="#install">${esc(text.hero.button)}</a></p>
      <p class="note">${esc(text.hero.note)}</p>
    </div>
    <img src="${root}img/nilo.webp" width="760" height="722" alt="${esc(text.hero.image)}">
  </div>
  <svg class="hills" viewBox="0 0 1600 420" preserveAspectRatio="none" aria-hidden="true">
    <path class="far" d="M0 300C260 120 480 210 760 250S1240 60 1600 40V420H0Z"/>
    <path class="mid" d="M0 330C240 250 520 330 820 340S1320 170 1600 170V420H0Z"/>
    <path class="near" d="M0 400C320 330 640 420 960 390S1400 330 1600 350V420H0Z"/>
  </svg>
</header>
<main>
<section class="see" id="see"><div class="in">
  <h2>${esc(text.see.title)}</h2>
  <p class="lead">${esc(text.see.text)}</p>
  ${list(text.see.steps, (step) => `<article>
    <div><h3>${esc(step.title)}</h3><p>${esc(step.text)}</p></div>
    <img src="${root}img/${lang}-${step.image}.webp" width="1376" height="944" loading="lazy" alt="${esc(step.alt)}">
  </article>`)}
</div></section>
<section class="more"><div class="in">
  <h2>${esc(text.more.title)}</h2>
  <div class="four">${list(text.more.items, (item) => `<div><h3>${esc(item.title)}</h3><p>${esc(item.text)}</p></div>`)}</div>
</div></section>
<section class="install" id="install"><div class="in">
  <h2>${esc(text.install.title)}</h2>
  <div class="two">
    <div><h3>${esc(text.install.windows.title)}</h3>
      ${windows(text.install.windows, release)}
    </div>
    <div><h3>${esc(text.install.terminal.title)}</h3>
      <ol>${list(text.install.terminal.steps, (step) => `<li>${esc(step)}</li>`)}</ol>
      <pre>npx nilo-cli</pre>
      <p>${esc(text.install.terminal.after)}</p>
      <p>${esc(text.install.terminal.also)}</p>
    </div>
  </div>
</div></section>
<section class="know" id="know"><div class="in">
  <h2>${esc(text.know.title)}</h2>
  <dl>${list(text.know.items, (item) => `<div><dt>${esc(item.title)}</dt><dd>${esc(item.text)}</dd></div>`)}</dl>
</div></section>
</main>
<footer><nav class="in">
  <a href="${text.guide}">${esc(text.footer.guide)}</a>
  <a href="${LINKS.code}">${esc(text.footer.code)}</a>
  <a href="${LINKS.problems}">${esc(text.footer.problems)}</a>
  <a href="${LINKS.releases}">${esc(text.footer.releases)}</a>
</nav></footer>
</body>
</html>
`;
}
