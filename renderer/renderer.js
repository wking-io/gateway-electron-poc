// @ts-check
/** @type {any} */
const api = /** @type {any} */ (window).gateway;
const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));

const els = {
	status: $("auth-status"), signIn: $("sign-in"), signOut: $("sign-out"),
	model: $("model"), error: $("error"), log: $("log"),
	form: $("chat"), prompt: $("prompt"), send: $("send"),
};

/** @type {{role: "user" | "assistant", content: string}[]} */
const history = [];
let streaming = false;

function showError(/** @type {string | null} */ text) {
	els.error.hidden = !text;
	els.error.textContent = text ?? "";
}

function handleFailure(/** @type {{error: string, needsSignIn: boolean}} */ r) {
	showError(r.error);
	if (r.needsSignIn) renderAuth({ signedIn: false, expiresAt: null });
}

function renderAuth(/** @type {{signedIn: boolean, expiresAt: number | null}} */ s) {
	els.signIn.hidden = s.signedIn;
	els.signOut.hidden = !s.signedIn;
	els.status.textContent = s.signedIn
		? `Signed in${s.expiresAt ? ` · until ${new Date(s.expiresAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : ""}`
		: "Signed out";
	els.signIn.textContent = "Sign in";
	if (!s.signedIn) {
		els.model.disabled = true;
		els.model.replaceChildren(new Option("Sign in to load models"));
	}
	updateComposer();
}

function updateComposer() {
	const ready = !els.model.disabled && !streaming;
	els.prompt.disabled = !ready;
	els.send.disabled = !ready;
}

async function loadModels() {
	els.model.replaceChildren(new Option("Loading…"));
	const r = await api.listModels();
	if (!r.ok) return handleFailure(r);
	/** @type {{id: string, name: string}[]} */
	const models = r.value;
	els.model.replaceChildren(...models.map((m) => new Option(`${m.name} (${m.id})`, m.id)));
	const preferred = models.find((m) => m.id.includes("haiku")) ?? models[0];
	if (preferred) els.model.value = preferred.id;
	els.model.disabled = models.length === 0;
	updateComposer();
}

function addMessage(/** @type {string} */ role, /** @type {string} */ text) {
	const div = document.createElement("div");
	div.className = `msg ${role}`;
	div.textContent = text;
	els.log.append(div);
	els.log.scrollTop = els.log.scrollHeight;
	return div;
}

els.signIn.addEventListener("click", async () => {
	showError(null);
	els.signIn.disabled = true;
	els.signIn.textContent = "Finish sign-in in your browser…";
	const r = await api.signIn();
	els.signIn.disabled = false;
	if (!r.ok) { els.signIn.textContent = "Sign in"; return showError(r.error); }
	renderAuth(r.value);
	await loadModels();
});

els.signOut.addEventListener("click", async () => renderAuth(await api.signOut()));

els.form.addEventListener("submit", async (/** @type {Event} */ e) => {
	e.preventDefault();
	const text = els.prompt.value.trim();
	if (!text || streaming) return;
	showError(null);
	els.prompt.value = "";
	history.push({ role: "user", content: text });
	addMessage("user", text);
	const bubble = addMessage("assistant", "");
	let reply = "";
	const off = api.onDelta((/** @type {string} */ delta) => {
		reply += delta;
		bubble.textContent = reply;
		els.log.scrollTop = els.log.scrollHeight;
	});
	streaming = true;
	updateComposer();
	const r = await api.sendChat(els.model.value, history);
	off();
	streaming = false;
	if (r.ok && reply) history.push({ role: "assistant", content: reply });
	else {
		history.pop();
		if (!reply) bubble.remove();
		if (!r.ok) handleFailure(r);
	}
	updateComposer();
});

els.prompt.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
	if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); els.form.requestSubmit(); }
});

(async () => {
	const s = await api.authStatus();
	renderAuth(s);
	if (s.signedIn) await loadModels();
})();
