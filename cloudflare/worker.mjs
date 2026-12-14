import { DurableObject } from 'cloudflare:workers';

const port = 3000;

export class EduControlContainer extends DurableObject {
  starting;

  async fetch(request) {
    const container = this.ctx.container;
    try {
      this.starting ??= this.waitForServer(container).finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    } catch {
      console.error('EduControl no pudo iniciar el contenedor.');
      return new Response('EduControl no está disponible temporalmente.', { status: 503 });
    }

    const url = new URL(request.url);
    const protocol = url.protocol.slice(0, -1);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');
    forwarded.headers.set('x-forwarded-proto', protocol);
    return container.getTcpPort(port).fetch(forwarded);
  }

  async waitForServer(container) {
    if (!container.running) {
      const { DATABASE_URL, SESSION_SECRET, SUPABASE_SSL_CA } = this.env;
      if (!DATABASE_URL || !SESSION_SECRET || !SUPABASE_SSL_CA) {
        throw new Error('Faltan secretos de EduControl.');
      }
      container.start({
        image: container.images.base,
        instance: 'lite',
        enableInternet: true,
        env: { DATABASE_URL, SESSION_SECRET, SUPABASE_SSL_CA }
      });
      this.ctx.waitUntil(container.monitor().catch(() => {
        console.error('El proceso de EduControl terminó con error.');
      }));
    }

    await container.setInactivityTimeout(10 * 60 * 1000);
    const target = container.getTcpPort(port);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const response = await target.fetch('http://container/healthz', {
          signal: AbortSignal.timeout(1000)
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // The Node server can still be connecting to PostgreSQL.
      }
      await scheduler.wait(300);
    }
    throw new Error('El servidor Node no respondió a tiempo.');
  }
}

export default {
  fetch(request, env) {
    return env.EDUCONTROL.getByName('educontrol').fetch(request);
  }
};
