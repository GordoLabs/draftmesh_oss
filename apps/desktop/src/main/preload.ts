import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DeployerApi } from "../shared/contract";
import { CALL_NAMES, CHANGED, REMOVED, channelOf } from "./ipc";

const listen = <T>(channel: string, listener: (value: T) => void): (() => void) => {
  const handler = (_event: IpcRendererEvent, value: T): void => listener(value);
  ipcRenderer.on(channel, handler);
  return () => void ipcRenderer.removeListener(channel, handler);
};

const calls = Object.fromEntries(CALL_NAMES.map((name) => [name, (...args: unknown[]) => ipcRenderer.invoke(channelOf(name), ...args)]));
const api = {
  ...calls,
  onChange: (listener) => listen(CHANGED, listener),
  onRemoved: (listener) => listen(REMOVED, listener),
} as DeployerApi;

contextBridge.exposeInMainWorld("deployer", api);
