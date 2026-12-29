import worker from '../src/index';
import { signRequest } from '@lionrockjs/worker-cms-plugin';
export * from '../src/index';

// These fixtures supply the host key locally. Never send it to the Worker.
const replay = {
  idFromName: (name: string) => name,
  get: () => ({ fetch: async () => new Response(null, { status: 201 }) }),
};
export default {
  ...worker,
  async fetch(request: Request, env: object, ...rest: unknown[]) {
    const key = request.headers.get('x-plugin-secret');
    const signed = key ? await signRequest(request.clone(), key, 'host-to-plugin') : request;
    return Reflect.apply(worker.fetch, worker, [signed, { CMS_REPLAY: replay, ...env }, ...rest]);
  },
} as typeof worker;
