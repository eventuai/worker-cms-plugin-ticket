// A stand-in CMS that knows its pages by id and by uuid, as the real one does:
// in paths, in `ids`, and in pointer filters whichever form the page stores.
import { vi } from 'vitest';

export interface TestPage {
  id: number; uuid: string; page_type: string; name: string; slug: string; weight: number;
  start: null; end: null; timezone: null; page_id: number | null;
  created_at: string; updated_at: string; lect: Record<string, any>;
}
export interface Write { method: string; path: string; body: any }

export const uuidOf = (id: number): string => `0190f3a2-7c1e-7b3a-9c4d-${String(id).padStart(12, '0')}`;

export function page(id: number, page_type: string, lect: Record<string, unknown> = {}, page_id: number | null = null): TestPage {
  return {
    id, uuid: uuidOf(id), page_type, name: `${page_type} ${id}`, slug: `${page_type}-${id}`, weight: 0, start: null, end: null,
    timezone: null, page_id, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', lect,
  };
}

/** How links and stored values name pages: all by id, all by uuid, or some of each. */
export const FORMS: Array<[string, (id: number) => string]> = [
  ['ids', String],
  ['uuids', uuidOf],
  ['a mix, odd pages by uuid', (id) => id % 2 ? uuidOf(id) : String(id)],
  ['a mix, even pages by uuid', (id) => id % 2 ? String(id) : uuidOf(id)],
];

export function cmsDouble(pages: TestPage[], extra?: (url: URL, init: RequestInit) => Response | undefined) {
  const writes: Write[] = [];
  const reads: string[] = [];
  let nextId = 9000;
  const find = (ref: string | null) => pages.find((candidate) => String(candidate.id) === ref || candidate.uuid === ref);
  const forms = (ref: string): string[] => { const found = find(ref); return found ? [String(found.id), found.uuid] : [ref]; };
  const create = (body: any) => {
    const made = { ...page(nextId++, body.page_type, body.lect, body.page_id ?? null), ...(body.name ? { name: body.name } : {}) };
    pages.push(made);
    return made;
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const own = extra?.(url, init);
    if (own) return own;
    if (url.pathname === '/__cms/protocol') return Response.json({ version: 1, modules: null, security: { version: 1, capabilities: ['scoped-service-identity'] } });
    const path = url.pathname.replace('/__cms', '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (method === 'GET') reads.push(path + url.search);
    else writes.push({ method, path, body });
    const params = url.searchParams;
    if (path === '/pages/publish') return Response.json({ published: body.ids, errors: [] });
    if (path === '/pages/batch' && method === 'POST') return Response.json({ created: body.pages.map(create), errors: [], count: body.pages.length });
    if (path === '/pages/delete-batch' && method === 'POST') {
      for (const id of body.ids) pages.splice(pages.indexOf(find(String(id))!), 1);
      return Response.json({ errors: [], count: body.ids.length });
    }
    if (path === '/pages/batch') {
      return Response.json({ errors: [], updated: body.pages.map((input: any) => {
        const found = find(String(input.id))!;
        found.lect = { ...found.lect, ...input.lect };
        return found;
      }) });
    }
    if (path === '/pages' && method === 'POST') return Response.json({ page: create(body) });
    if (path === '/pages') {
      const pointers = params.get('pointer_values')?.split(',') ?? (params.has('pointer_value') ? [params.get('pointer_value')!] : null);
      const wanted = pointers?.flatMap(forms);
      const ids = params.get('ids')?.split(',').flatMap(forms);
      const found = pages.filter((candidate) => candidate.page_type === params.get('page_type')
        && (!params.has('page_id') || String(candidate.page_id) === params.get('page_id'))
        && (!ids || ids.includes(String(candidate.id)))
        && (!wanted || wanted.includes(String(candidate.lect._pointers?.[params.get('pointer_key')!] ?? ''))));
      const offset = Number(params.get('offset') ?? 0);
      return Response.json({ pages: found.slice(offset, offset + Number(params.get('limit') ?? 500)), total: found.length });
    }
    const found = find(path.split('/')[2] ?? '');
    if (!found) return Response.json({ error: 'not_found' }, { status: 404 });
    if (method === 'DELETE') pages.splice(pages.indexOf(found), 1);
    if (body) {
      const { lect, ...rest } = body;
      Object.assign(found, rest);
      found.lect = { ...found.lect, ...lect };
    }
    return Response.json({ page: found });
  }));
  return { writes, reads, find: (id: number) => find(String(id)) };
}
