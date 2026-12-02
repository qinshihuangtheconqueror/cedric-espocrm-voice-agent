import { DurableObject } from 'cloudflare:workers';

type Env = {
  AGENT: DurableObjectNamespace<AgentContainer>;
  GEMINI_API_KEY: string;
};

const PORT = 3100;
// An open WebSocket keeps the object active; this only frees the container after everyone left.
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

export class AgentContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container!;
    if (container.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const publicUrl = new URL(request.url);
    this.starting ??= this.startAndWait(publicUrl.origin).finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');
    // Returning the port's response untouched preserves the WebSocket upgrade.
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  private async startAndWait(publicOrigin: string): Promise<void> {
    const container = this.ctx.container!;
    const image = container.images.base;
    // A deploy does not restart a running container: replace one that still runs an older image.
    // (inspect() reports an empty image while a container is starting.)
    const info = container.running ? await container.inspect() : null;
    if (info && info.image !== '' && info.image !== image) await container.destroy();
    if (!container.running) {
      container.start({
        image,
        // Chromium needs headroom: ~450 MB per session x MAX_CONCURRENT_SESSIONS plus Node.
        instance: { vcpu: 1, memoryMib: 3072, diskMb: 8000 },
        enableInternet: true, // EspoCRM demo + Gemini
        env: {
          GEMINI_API_KEY: this.env.GEMINI_API_KEY,
          MAX_CONCURRENT_SESSIONS: '2',
          // The Worker strips Host, so the server's same-host origin check cannot match.
          WS_ALLOWED_ORIGINS: publicOrigin,
        },
      });
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const port = container.getTcpPort(PORT);
    let lastError: unknown;
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        const res = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
        await res.body?.cancel();
        if (!res.ok) throw new Error(`health ${res.status}`);
        return;
      } catch (err) {
        lastError = err;
        await scheduler.wait(200);
      }
    }
    throw new Error('Container did not become ready', { cause: lastError });
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    // Gemini rejects some regions ("User location is not supported"), so pin the object (and its
    // container) to eastern North America; a fresh name because an object's location is fixed.
    return env.AGENT.getByName('demo-us', { locationHint: 'enam' }).fetch(request);
  },
};
