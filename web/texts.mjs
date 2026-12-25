/** Lo que dice la página, en cada idioma. Un texto nuevo va en los dos: la prueba compara sus claves. */
const REPOSITORY = "https://github.com/reinnillo/Nilo-cli";
const GUIDE = `${REPOSITORY}/blob/main`;

export const LINKS = Object.freeze({ code: REPOSITORY, problems: `${REPOSITORY}/issues`, releases: `${REPOSITORY}/releases` });

export const TEXTS = Object.freeze({
  en: {
    path: "", guide: `${GUIDE}/README.md`, other: { label: "Español", lang: "es", href: "es/" },
    title: "Nilo: your AI coding agents, working as a team",
    description: "Say what you want. Nilo splits it into tasks, hands them to Claude Code or Codex, checks what comes back and shows you how it's going. Free and open source.",
    nav: { see: "How it looks", install: "Install", know: "Good to know" },
    hero: { title: "Your AI agents, working as a team", text: "You say what you want. Nilo splits it into tasks, hands them to Claude Code or Codex, checks what comes back and shows you how it's going.",
      button: "Install Nilo", note: "Free and open source. Works with the Claude or Codex account you already have.", image: "Nilo, a pink axolotl with a purple scarf" },
    see: { title: "One request, from start to finish", text: "A flower shop asks for online bookings. This is what its owner sees. The shop is made up; the screens are real.",
      steps: [
        { image: "work", title: "Nilo turns it into a plan", text: "“I want customers to book online” becomes four tasks in two groups. Two agents work at the same time without stepping on each other.",
          alt: "Nilo's Work page: the booking page split into four tasks, one being checked and two in progress" },
        { image: "question", title: "It only asks what's yours to decide", text: "How late can a customer cancel? That one is for the owner. Nilo asks in plain words, with options and a recommendation, and the work that depends on it waits for the answer.",
          alt: "Nilo's Now page: a question is waiting for an answer, with a button to answer it" },
        { image: "done", title: "It's done when its checks pass", text: "Every delivery goes through its own checks before it counts. High-risk work is also reviewed by an agent that didn't write it.",
          alt: "Nilo's Now page: all planned work is done, four of four tasks" },
      ] },
    more: { title: "And when you're not at the computer", items: [
      { title: "It keeps going", text: "Choose which work can go on without you. When you come back there's a report and the questions it left for you." },
      { title: "You can write to it from your phone", text: "By Telegram, Nextcloud or its own page. It tells you when a question needs you." },
      { title: "It doesn't forget", text: "What the project has learned stays in the project, so you don't have to explain it again in every chat." },
      { title: "It can wait for your limit to come back", text: "If your Claude or Codex plan runs out for a while, Nilo can wait and pick up where it left off." },
    ] },
    install: { title: "Install Nilo", windows: { title: "Windows", steps: ["Download the installer and open it.", "Choose your project's folder. It shows you what it will change before touching anything.", "Open the Claude app, go to Code, choose that folder and ask for what you want."],
        button: "Download for Windows", size: (version, size) => `Version ${version}, ${size} MB`,
        warning: "Windows may say it protected your computer, because the installer isn't signed yet. Choose “More info”, then “Run anyway”.",
        old: (from, to) => `The installer brings version ${from} and the latest is ${to}. To bring it up to date, open a terminal when it finishes and run:`, none: "Open a terminal in your project's folder and run:" },
      terminal: { title: "macOS and Linux", also: "Also on Windows, if you prefer the terminal.", steps: ["Open a terminal in your project's folder.", "Run this. It shows you what it will do and asks before doing it."], after: "Then open Claude Code or Codex in that folder and ask for what you want." } },
    know: { title: "Good to know", items: [
      { title: "What you need", text: "A Claude Code or Codex account, and Node.js 20.19 or later. The Windows installer helps you get what's missing." },
      { title: "What it costs", text: "Nilo is free, under the MIT license. The agents use your own Claude or Codex plan." },
      { title: "Where your project lives", text: "On your computer. Whoever maintains Nilo receives nothing from you or your projects." },
      { title: "What it doesn't promise", text: "Checks and reviews catch many problems, not all of them. Look at the result before you publish it." },
    ] },
    footer: { guide: "Guide", code: "Code", problems: "Report a problem", releases: "All versions" },
  },
  es: {
    path: "es/", guide: `${GUIDE}/README.es.md`, other: { label: "English", lang: "en", href: "../" },
    title: "Nilo: tus agentes de IA, trabajando en equipo",
    description: "Di qué quieres. Nilo lo parte en tareas, las reparte a Claude Code o Codex, comprueba lo que entregan y te enseña cómo va. Gratis y de código abierto.",
    nav: { see: "Cómo se ve", install: "Instalar", know: "Bueno saberlo" },
    hero: { title: "Tus agentes de IA, trabajando en equipo", text: "Tú dices qué quieres. Nilo lo parte en tareas, las reparte a Claude Code o Codex, comprueba lo que entregan y te enseña cómo va.",
      button: "Instalar Nilo", note: "Gratis y de código abierto. Funciona con la cuenta de Claude o de Codex que ya tienes.", image: "Nilo, un ajolote rosado con pañuelo morado" },
    see: { title: "Una petición, de principio a fin", text: "Una floristería pide reservas en línea. Esto es lo que ve su dueña. La tienda es inventada; las pantallas son reales.",
      steps: [
        { image: "work", title: "Nilo lo convierte en un plan", text: "«Quiero que mis clientes reserven en línea» pasa a ser cuatro tareas en dos grupos. Dos agentes trabajan a la vez sin pisarse.",
          alt: "La página Trabajo de Nilo: la página de reservas en cuatro tareas, una en revisión y dos en curso" },
        { image: "question", title: "Sólo te pregunta lo que te toca decidir", text: "¿Hasta cuándo se puede cancelar? Eso lo decide la dueña. Nilo se lo pregunta con palabras sencillas, opciones y una recomendación, y lo que depende de la respuesta la espera.",
          alt: "La página Ahora de Nilo: una pregunta espera respuesta, con un botón para contestarla" },
        { image: "done", title: "Está hecho cuando pasa sus comprobaciones", text: "Cada entrega pasa las suyas antes de contar como hecha. Lo de riesgo alto lo revisa además un agente que no lo escribió.",
          alt: "La página Ahora de Nilo: todo lo planificado está hecho, cuatro tareas de cuatro" },
      ] },
    more: { title: "Y cuando no estás delante", items: [
      { title: "Sigue trabajando", text: "Eliges qué trabajos pueden seguir sin ti. Al volver tienes un informe y las preguntas que te dejó." },
      { title: "Le escribes desde el celular", text: "Por Telegram, por Nextcloud o en su propia página. Te avisa cuando una pregunta te necesita." },
      { title: "No se olvida", text: "Lo que el proyecto ha aprendido se queda en el proyecto, y no tienes que explicarlo otra vez en cada conversación." },
      { title: "Puede esperar a que vuelva tu cupo", text: "Si tu plan de Claude o de Codex se agota un rato, Nilo puede esperar y seguir donde lo dejó." },
    ] },
    install: { title: "Instala Nilo", windows: { title: "Windows", steps: ["Descarga el instalador y ábrelo.", "Elige la carpeta de tu proyecto. Te enseña qué va a cambiar antes de tocar nada.", "Abre la app de Claude, entra en Code, elige esa carpeta y pide lo que quieras."],
        button: "Descargar para Windows", size: (version, size) => `Versión ${version}, ${size} MB`,
        warning: "Windows puede avisar de que protegió tu equipo, porque el instalador aún no está firmado. Elige «Más información» y «Ejecutar de todas formas».",
        old: (from, to) => `El instalador trae la versión ${from} y la última es la ${to}. Para ponerla al día, abre una terminal cuando termine y ejecuta:`, none: "Abre una terminal en la carpeta de tu proyecto y ejecuta:" },
      terminal: { title: "macOS y Linux", also: "También en Windows, si prefieres la terminal.", steps: ["Abre una terminal en la carpeta de tu proyecto.", "Ejecuta esto. Te enseña lo que va a hacer y pregunta antes."], after: "Después abre Claude Code o Codex en esa carpeta y pide lo que quieras." } },
    know: { title: "Bueno saberlo", items: [
      { title: "Qué necesitas", text: "Una cuenta de Claude Code o de Codex, y Node.js 20.19 o posterior. El instalador de Windows te ayuda a conseguir lo que falte." },
      { title: "Cuánto cuesta", text: "Nilo es gratis, con licencia MIT. Los agentes gastan de tu propio plan de Claude o de Codex." },
      { title: "Dónde vive tu proyecto", text: "En tu equipo. A quien mantiene Nilo no le llega nada de ti ni de tus proyectos." },
      { title: "Lo que no promete", text: "Las comprobaciones y las revisiones encuentran muchos fallos, no todos. Mira el resultado antes de publicarlo." },
    ] },
    footer: { guide: "Guía", code: "Código", problems: "Avisar de un problema", releases: "Todas las versiones" },
  },
});
