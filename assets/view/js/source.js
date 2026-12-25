// De dónde salen los datos (I1, 18.1.0): la API de `nilo view`, o lo incrustado en la copia de `--export`.

class NotIncluded extends Error {}

async function getJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  const body = await response.json();
  if (!response.ok) throw new Error(body?.error?.message ?? body?.error?.code ?? `HTTP ${response.status}`);
  return body;
}

function createSource() {
  const embedded = document.getElementById("nilo-data");
  if (embedded) {
    const data = JSON.parse(embedded.textContent);
    return {
      live: false,
      exportedAt: data.exported_at,
      view: async () => data.view,
      activity: async () => data.activity,
      files: async () => data.files,
      file: async (path) => {
        if (data.contents[path]) return data.contents[path];
        throw new NotIncluded(t("Este fichero no va en la copia: es grande o el total ya llegaba al límite. Ábrelo con nilo view."));
      },
      events: () => null,
      // La copia lleva el consumo agregado del modelo, sin el detalle: filtrar necesita nilo view.
      usage: null,
      time: null,
      // Y las notas recientes del modelo: buscar y leer una entera necesitan nilo view.
      notes: null,
    };
  }
  return {
    live: true,
    view: () => getJson("/api/view"),
    activity: () => getJson("/api/activity?limit=500"),
    files: () => getJson("/api/files"),
    file: (path) => getJson(`/api/file?path=${encodeURIComponent(path)}`),
    events: () => new EventSource("/api/events"),
    usage: (query) => getJson(`/api/usage${query ? `?${query}` : ""}`),
    time: (unit) => getJson(`/api/time?unit=${encodeURIComponent(unit)}`),
    notes: {
      search: (query) => getJson(`/api/notes/search?q=${encodeURIComponent(query)}`),
      show: (id) => getJson(`/api/notes/show?id=${encodeURIComponent(id)}`),
    },
  };
}
