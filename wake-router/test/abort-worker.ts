import worker from '../src/index';
export { WakeRouterHub } from '../src/index';

export default {
  async fetch(...[request, env, ctx]: Parameters<typeof worker.fetch>): Promise<Response> {
    if (!new URL(request.url).searchParams.has('inject-abort')) return worker.fetch(request, env, ctx);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150);
    try {
      return await worker.fetch(new Request(request, { signal: controller.signal }), env, ctx);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return new Response(null, { status: 499 });
    } finally {
      clearTimeout(timer);
    }
  }
};
