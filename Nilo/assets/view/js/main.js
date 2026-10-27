// Arranque mínimo hasta la interfaz (I1, 18.1.0): el nombre del proyecto y el siguiente paso.
const app = document.getElementById("app");
fetch("/api/view").then((response) => response.json()).then((view) => {
  app.removeAttribute("aria-busy");
  app.textContent = `${view.project.name}: ${view.now.next?.do ?? ""}`;
});
