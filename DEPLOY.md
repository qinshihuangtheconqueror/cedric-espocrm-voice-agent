# Putting the demo online (the brief says: "when we open your demo")

Reviewers open a **URL**, so the agent must be reachable from the internet while they review (possibly days). The app is one Node process that serves the UI, the WebSocket and the browser automation; each session launches a Chromium context (~350–450 MB RAM). Plan for **≥ 2 GB RAM** and 1 vCPU for `MAX_CONCURRENT_SESSIONS=2`.

## Option A — quick public link from your own machine (5 minutes, free)

Fine for a short review window; the demo is only up while your PC is on and awake.

```bash
pnpm run build && pnpm start                      # http://localhost:3100
cloudflared tunnel --url http://localhost:3100    # prints https://<random>.trycloudflare.com
```

Use `ngrok http 3100` if you prefer ngrok. Same-host origins are accepted by the WebSocket origin check automatically, so nothing else to configure. Test the printed link from your phone (mobile data) before sending it.

## Option B — always-on host with the Dockerfile (recommended for a real submission)

Any container host with ≥ 2 GB RAM works (Fly.io, Render, Railway, a small VPS).

```bash
docker build -t cedric-agent .
docker run -d --restart unless-stopped -p 3100:3100 --shm-size=1g \
  -e GEMINI_API_KEY=... -e MAX_CONCURRENT_SESSIONS=2 cedric-agent
```

- Put it behind HTTPS (browsers only allow the microphone on `https://` or `localhost`). Hosts above terminate TLS for you; WebSockets must be enabled (they are by default).
- Set `WS_ALLOWED_ORIGINS=https://your-domain` only if the proxy rewrites the `Host` header.
- Health check: `GET /health`. Latency summary: `GET /api/metrics`.
- Fly.io example: `fly launch --no-deploy`, set `internal_port = 3100`, VM `shared-cpu-2x` / 2048 MB, `fly secrets set GEMINI_API_KEY=...`, `fly deploy`.

## Option C — Cloudflare Containers (what the submitted demo uses)

Runs the same Docker image on Cloudflare (Workers Paid plan): a Worker forwards HTTP and the WebSocket to one Durable Object that owns the container.

```bash
cd cloudflare
npx wrangler deploy                                   # builds ../Dockerfile and uploads it
echo -n "$GEMINI_API_KEY" | npx wrangler secret put GEMINI_API_KEY
```

- Instance: 1 vCPU / 3 GB / 8 GB disk, internet enabled, `MAX_CONCURRENT_SESSIONS=2`; the container sleeps 10 minutes after the last WebSocket closes.
- **Gemini rejects some regions** ("User location is not supported"; Live then falls back to turn-based). The object is pinned with `locationHint: 'enam'` under a fresh name; verify with the `mode.changed` event after deploy.
- The Worker strips `Host`, so it passes its own public origin as `WS_ALLOWED_ORIGINS` to the container.
- A cold start (first visit after idle) takes ~20–40 s; open the link once before sending it.

## Before you send the link

1. Open it in a fresh browser profile on a different device; click **Start Live Demo**, allow the microphone, say *"Show me how to create a contact."*
2. Run the three things the brief says they will try: guide me through it · give it the details and open the saved record · interrupt it before Save.
3. Make sure the Gemini key has quota (`pnpm run probe:live`) — a 429 during review is the most likely failure.
4. Mention in the submission that headphones give the best hands-free experience, and that the text box works too.
5. Never commit `.env`; give the host the key as a secret.

The Docker image has been built and run locally (health, UI, worklets and a real browser session checked) and is the image the Cloudflare deployment runs.
