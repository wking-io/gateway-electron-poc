import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

// ---------- Config ----------
// Origins come from the environment or a local config file at runtime; never hard-code or log them.
interface GatewayConfig { authOrigin: string; inferenceOrigin: string }

function loadConfig(): GatewayConfig {
	const envAuth = process.env.GATEWAY_AUTH_ORIGIN;
	const envInference = process.env.GATEWAY_INFERENCE_ORIGIN;
	if (envAuth && envInference) return { authOrigin: envAuth, inferenceOrigin: envInference };
	const file = process.env.GATEWAY_CONFIG;
	if (!file) throw new Error("Set GATEWAY_AUTH_ORIGIN and GATEWAY_INFERENCE_ORIGIN, or GATEWAY_CONFIG");
	const parsed = JSON.parse(readFileSync(file, "utf8")) as { profiles?: Array<Partial<GatewayConfig> & { id?: string }> };
	const wanted = process.env.GATEWAY_PROFILE;
	const profile = parsed.profiles?.find((p) => !wanted || p.id === wanted);
	if (!profile?.authOrigin || !profile.inferenceOrigin) throw new Error("No gateway profile with authOrigin and inferenceOrigin");
	return { authOrigin: envAuth ?? profile.authOrigin, inferenceOrigin: envInference ?? profile.inferenceOrigin };
}

// ---------- Token (main process only) ----------
interface Token { value: string; expiresAt: number | undefined }
const SAFETY_MARGIN_MS = 5 * 60_000;
let token: Token | undefined;
const tokenFile = () => join(app.getPath("userData"), "access-token.bin");

function parseToken(raw: string): Token | undefined {
	const value = raw.trim();
	if (!/^[\x21-\x7e]+$/.test(value)) return undefined;
	let expiresAt: number | undefined;
	try {
		const payload = JSON.parse(Buffer.from(value.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
		if (typeof payload.exp === "number") expiresAt = payload.exp * 1000 - SAFETY_MARGIN_MS;
	} catch { /* opaque token: no known expiry */ }
	return { value, expiresAt };
}

const isValid = (t: Token | undefined): t is Token => !!t && (t.expiresAt === undefined || t.expiresAt > Date.now());

function saveToken(t: Token) {
	if (!safeStorage.isEncryptionAvailable()) return; // keep in memory only
	writeFileSync(tokenFile(), safeStorage.encryptString(t.value), { mode: 0o600 });
}

function loadStoredToken() {
	try {
		const t = parseToken(safeStorage.decryptString(readFileSync(tokenFile())));
		if (isValid(t)) token = t;
	} catch { /* none stored or unreadable */ }
}

function clearToken() {
	token = undefined;
	rmSync(tokenFile(), { force: true });
}

function authStatus() {
	return isValid(token) ? { signedIn: true, expiresAt: token.expiresAt ?? null } : { signedIn: false, expiresAt: null };
}

function cloudflaredLogin(authOrigin: string): Promise<Token> {
	return new Promise((resolve, reject) => {
		const child = spawn("cloudflared", ["access", "login", `-app=${authOrigin}`], { shell: false, stdio: ["ignore", "pipe", "ignore"] });
		const chunks: Buffer[] = [];
		let size = 0;
		let failure: string | undefined;
		const stop = (why: string) => { failure ??= why; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 1000).unref(); };
		const timer = setTimeout(() => stop("Sign-in timed out after 5 minutes"), 5 * 60_000);
		child.stdout.on("data", (c: Buffer) => {
			size += c.length;
			if (size > 64 * 1024) stop("cloudflared printed too much output");
			else chunks.push(c);
		});
		child.once("error", () => { clearTimeout(timer); reject(new Error("Couldn't run cloudflared. Is it installed?")); });
		child.once("close", (code) => {
			clearTimeout(timer);
			if (failure) return reject(new Error(failure));
			if (code !== 0) return reject(new Error(`cloudflared exited with code ${code}`));
			const t = parseToken(Buffer.concat(chunks).toString("utf8"));
			if (!isValid(t)) return reject(new Error("cloudflared didn't return a usable token"));
			resolve(t);
		});
	});
}

// ---------- Gateway HTTP ----------
class GatewayError extends Error {
	constructor(readonly kind: "auth" | "http" | "network", readonly status?: number) {
		super(kind === "auth" ? "Sign in again" : `Couldn't reach the gateway${status ? ` (HTTP ${status})` : ""}`);
	}
}

function authHeaders(): Record<string, string> {
	if (!isValid(token)) throw new GatewayError("auth");
	const v = token.value;
	return { Authorization: `Bearer ${v}`, "cf-access-token": v, "X-Requested-With": "xmlhttprequest", "anthropic-version": "2023-06-01" };
}

async function gatewayFetch(path: string, init: RequestInit = {}): Promise<Response> {
	const headers = { ...authHeaders(), ...(init.headers as Record<string, string> | undefined) };
	let res: Response;
	try {
		res = await fetch(`${config.inferenceOrigin}${path}`, { ...init, headers, redirect: "error" });
	} catch (e) {
		if ((e as Error).name === "AbortError") throw e;
		throw new GatewayError("network");
	}
	if (res.status === 401 || res.status === 403) { await res.body?.cancel(); throw new GatewayError("auth", res.status); }
	if (!res.ok) { await res.body?.cancel(); throw new GatewayError("http", res.status); }
	return res;
}

async function listModels(): Promise<Array<{ id: string; name: string }>> {
	const res = await gatewayFetch("/anthropic/v1/models?limit=1000", { signal: AbortSignal.timeout(15_000) });
	const body = (await res.json()) as { data?: Array<{ id: string; display_name?: string }> };
	return (body.data ?? []).map((m) => ({ id: m.id, name: m.display_name ?? m.id }));
}

type ChatMessage = { role: "user" | "assistant"; content: string };
let activeChat: AbortController | undefined;

async function streamChat(win: BrowserWindow, model: string, messages: ChatMessage[]) {
	activeChat?.abort();
	const controller = (activeChat = new AbortController());
	const res = await gatewayFetch("/anthropic/v1/messages", {
		method: "POST",
		signal: controller.signal,
		headers: { "content-type": "application/json", accept: "text/event-stream" },
		body: JSON.stringify({ model, max_tokens: 1024, stream: true, messages }),
	});
	if (!res.body) throw new GatewayError("network");
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
		buffer += decoder.decode(chunk, { stream: true });
		// SSE events end with a blank line; each has `event:` and `data:` lines.
		let sep: number;
		while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
			const raw = buffer.slice(0, sep);
			buffer = buffer.slice(sep).replace(/^\r?\n\r?\n/, "");
			const data = raw.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
			if (!data) continue;
			let event: { type?: string; delta?: { type?: string; text?: string }; error?: { message?: string } };
			try { event = JSON.parse(data); } catch { continue; }
			if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
				win.webContents.send("chat:delta", event.delta.text);
			} else if (event.type === "error") {
				throw new Error(event.error?.message ?? "The gateway sent an error");
			}
		}
	}
}

// ---------- IPC ----------
type Result<T> = { ok: true; value: T } | { ok: false; error: string; needsSignIn: boolean };
async function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
	try { return { ok: true, value: await fn() }; }
	catch (e) {
		const needsSignIn = e instanceof GatewayError && e.kind === "auth";
		if (needsSignIn) clearToken();
		return { ok: false, error: e instanceof Error ? e.message : "Unknown error", needsSignIn };
	}
}

let config: GatewayConfig;

function createWindow() {
	const win = new BrowserWindow({
		width: 760,
		height: 640,
		title: "Gateway POC",
		webPreferences: { preload: join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
	});
	win.loadFile(join(__dirname, "../renderer/index.html"));
	return win;
}

app.whenReady().then(() => {
	config = loadConfig();
	loadStoredToken();

	ipcMain.handle("auth:status", () => authStatus());
	ipcMain.handle("auth:signIn", () => wrap(async () => {
		const t = await cloudflaredLogin(config.authOrigin);
		token = t;
		saveToken(t);
		return authStatus();
	}));
	ipcMain.handle("auth:signOut", () => { clearToken(); return authStatus(); });
	ipcMain.handle("models:list", () => wrap(listModels));
	ipcMain.handle("chat:send", (event, model: unknown, messages: unknown) => wrap(async () => {
		if (typeof model !== "string" || !Array.isArray(messages)) throw new Error("Bad request");
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) throw new Error("No window");
		await streamChat(win, model, messages as ChatMessage[]);
		// Dev aid: POC_SCREENSHOT=/path.png saves the window after each finished reply.
		if (process.env.POC_SCREENSHOT) {
			const path = process.env.POC_SCREENSHOT;
			setTimeout(async () => writeFileSync(path, (await win.webContents.capturePage()).toPNG()), 300);
		}
	}));
	ipcMain.handle("chat:stop", () => { activeChat?.abort(); });

	createWindow();
});

app.on("window-all-closed", () => app.quit());
