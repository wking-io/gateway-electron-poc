# Gateway Electron POC

A small Electron app that signs in with Cloudflare Access and chats with Claude through an AI gateway that sits behind Cloudflare Access.

## Run

```sh
npm install && npm start
```

You need `cloudflared` on your `PATH` and two addresses:

- `GATEWAY_AUTH_ORIGIN`: the Cloudflare Access application you sign in to.
- `GATEWAY_INFERENCE_ORIGIN`: the gateway that serves `/anthropic/v1/...`.

```sh
GATEWAY_AUTH_ORIGIN=https://login.example.com GATEWAY_INFERENCE_ORIGIN=https://gateway.example.com npm start
```

Or point `GATEWAY_CONFIG` at a JSON file shaped like `{ "profiles": [{ "id": "...", "authOrigin": "...", "inferenceOrigin": "..." }] }`. The app uses the first profile, or the one named by `GATEWAY_PROFILE`. Keep that file out of the repo.

Dev aid: `POC_SCREENSHOT=/tmp/shot.png npm start` saves a window screenshot after each finished reply.

## How it works

- `src/main.ts` (main process) does everything sensitive. **Sign in** runs `cloudflared access login -app=<authOrigin>` with no shell, a 5-minute timeout and a 64 KB output cap. It reads `exp` from the JWT, treats the token as expired 5 minutes early, and stores it encrypted with `safeStorage` in the userData folder.
- The main process calls `{inferenceOrigin}/anthropic/v1/models` and `/anthropic/v1/messages` (`stream: true`). It sends `Authorization: Bearer`, `cf-access-token` and `X-Requested-With: xmlhttprequest`, with no `x-api-key`. It parses the SSE stream and forwards text deltas to the window over IPC.
- `src/preload.ts` exposes a narrow `window.gateway` API through `contextBridge`. The token never reaches the renderer.
- `renderer/` is plain HTML and JS with a strict CSP (`default-src 'none'`, `connect-src 'none'`). The window uses `contextIsolation`, `sandbox` and no `nodeIntegration`.
- A 401 or 403, or an expired token, clears the token and shows "Sign in again". Other failures show "Couldn't reach the gateway (HTTP n)". The app never opens the browser in the middle of a request.

## What a real app still needs

- **Native login.** Replace `cloudflared` with an `ASWebAuthenticationSession`-style flow, so users don't need a CLI installed.
- **Discovery and allowlists.** Find routes and the allowed models from the gateway's own config instead of hard-coding them. This POC lists whatever `/anthropic/v1/models` returns.
- **Other providers.** OpenAI Responses (`/openai`), Workers AI, and so on. This POC only does Anthropic Messages.
- **Packaging.** Code signing, notarization, auto-update. None are here.
- **Access policy.** The Cloudflare Access policy on the gateway decides who can sign in. Shipping the app doesn't change that; anyone outside the policy can't use it.
- Smaller things: cancelling a reply from the UI (`chat:stop` exists but has no button), Markdown rendering, conversation storage, and model-list pagination.
