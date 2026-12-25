/**
 * Lo que el núcleo no deja abrir dentro del encierro (CH6, 1.8.0): un canal entre una
 * máquina virtual y el equipo que la lleva (`AF_VSOCK`). No pasa por la red ni por
 * ninguna carpeta, así que tapar carpetas no lo cierra, y en WSL Windows sirve por ahí
 * el disco `C:` entero a quien se conecte.
 *
 * Es un filtro seccomp, que bubblewrap pone antes de arrancar al agente y nadie quita
 * después. `io_uring` también se niega: abre conexiones sin pasar por el filtro.
 */
const VSOCK = 40;
const NOT_SUPPORTED = 0x00050000 | 97;
const NO_CALL = 0x00050000 | 38;
const ALLOW = 0x7fff0000;
const IO_URING_SETUP = 425;
/** Los números de cada sistema: el de sus programas y el de los de 32 bits que también corre. `calls`, llamadas que no dejan ver qué abren. */
const SYSTEMS = Object.freeze({
  x64: [{ id: 0xc000003e, socket: 41, calls: [IO_URING_SETUP], limit: 0x40000000 }, { id: 0x40000003, socket: 359, calls: [IO_URING_SETUP, 102] }],
  arm64: [{ id: 0xc00000b7, socket: 198, calls: [IO_URING_SETUP] }, { id: 0x40000028, socket: 281, calls: [IO_URING_SETUP] }],
});

/** El programa del filtro, como lo lee el núcleo; `null` en un procesador que no se conoce. */
export function wallFilter(arch = process.arch) {
  if (!SYSTEMS[arch]) return null;
  const steps = [];
  const labels = new Map();
  const load = (offset) => steps.push({ code: 0x20, value: offset });
  const jump = (value, label, code = 0x15) => steps.push({ code, value, label });
  const done = (value) => steps.push({ code: 0x06, value });
  const mark = (label) => labels.set(label, steps.length);
  load(4);
  SYSTEMS[arch].forEach(({ id }, index) => jump(id, `system-${index}`));
  done(NO_CALL);
  SYSTEMS[arch].forEach(({ socket, calls, limit }, index) => {
    mark(`system-${index}`);
    load(0);
    if (limit) jump(limit, "no-call", 0x35);
    for (const call of calls) jump(call, "no-call");
    jump(socket, "family");
    done(ALLOW);
  });
  mark("family");
  load(16);
  jump(VSOCK, "not-supported");
  done(ALLOW);
  mark("not-supported");
  done(NOT_SUPPORTED);
  mark("no-call");
  done(NO_CALL);
  const program = Buffer.alloc(steps.length * 8);
  steps.forEach(({ code, value, label }, index) => {
    program.writeUInt16LE(code, index * 8);
    program.writeUInt8(label ? labels.get(label) - index - 1 : 0, index * 8 + 2);
    program.writeUInt32LE(value >>> 0, index * 8 + 4);
  });
  return program;
}
