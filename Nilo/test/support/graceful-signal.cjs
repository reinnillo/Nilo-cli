// Windows no entrega SIGTERM a un hijo de Node: lo termina de inmediato.
// Este adaptador de prueba activa el mismo manejador de cierre que la señal.
process.once("message", (message) => {
  if (message !== "shutdown") throw new Error("Unexpected test message");
  process.emit("SIGTERM");
  process.disconnect();
});
