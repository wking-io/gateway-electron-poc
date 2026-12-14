import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

// The only surface the renderer sees. No token ever crosses this bridge.
contextBridge.exposeInMainWorld("gateway", {
	authStatus: () => ipcRenderer.invoke("auth:status"),
	signIn: () => ipcRenderer.invoke("auth:signIn"),
	signOut: () => ipcRenderer.invoke("auth:signOut"),
	listModels: () => ipcRenderer.invoke("models:list"),
	sendChat: (model: string, messages: Array<{ role: string; content: string }>) => ipcRenderer.invoke("chat:send", model, messages),
	stopChat: () => ipcRenderer.invoke("chat:stop"),
	onDelta: (cb: (text: string) => void) => {
		const listener = (_e: IpcRendererEvent, text: string) => cb(text);
		ipcRenderer.on("chat:delta", listener);
		return () => ipcRenderer.removeListener("chat:delta", listener);
	},
});
