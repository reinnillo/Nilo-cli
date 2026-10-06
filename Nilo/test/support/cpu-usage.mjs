/**
 * Precarga (`node --import`) que informa al salir el tiempo de CPU del proceso,
 * usuario más sistema, por stderr: `NILO_CPU_MS=<ms>`. Lo usa la prueba del
 * presupuesto de `next` para medir el trabajo de `next` y no el reloj de pared,
 * que dentro de `npm run check` incluye la CPU de los demás ficheros de prueba.
 */
process.on("exit", () => {
  const { user, system } = process.cpuUsage();
  process.stderr.write(`NILO_CPU_MS=${Math.round((user + system) / 1000)}\n`);
});
