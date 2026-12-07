import { contextBridge, ipcRenderer } from 'electron';
import { createNativeAIBridge, installNativeAIBridge } from './api.ts';

const bridge = createNativeAIBridge({
  invoke: (channel, value) => ipcRenderer.invoke(channel, value),
  on: (channel, listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
    ipcRenderer.on(channel, wrapped);
    return () => { ipcRenderer.removeListener(channel, wrapped); };
  },
});
installNativeAIBridge(contextBridge, bridge);
