const { contextBridge, ipcRenderer } = require("electron");
const invoke = (name, ...args) => ipcRenderer.invoke(name, ...args);
contextBridge.exposeInMainWorld("nilo", Object.freeze({
  texts: () => invoke("texts"),
  requirements: () => invoke("requirements"),
  installCli: () => invoke("install-cli"),
  installAgent: (provider) => invoke("install-agent", provider),
  source: (name) => invoke("source", name),
  chooseProject: () => invoke("select-project"),
  preview: (scm) => invoke("preview", scm),
  cancelPlan: () => invoke("cancel-plan"),
  confirm: () => invoke("confirm"),
  cancelCurrent: () => invoke("cancel-current"),
  copyRequest: () => invoke("copy-request"),
  copyText: (text) => invoke("copy-text", text),
  launchAgent: (provider) => invoke("launch-agent", provider),
  connectAccount: (provider, name) => invoke("connect-account", provider, name),
  openApp: (provider) => invoke("open-app", provider),
  openView: () => invoke("open-view"),
  improve: (answer) => invoke("improve", answer),
  finish: () => invoke("finish"),
}));
