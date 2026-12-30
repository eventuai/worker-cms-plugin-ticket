// Links, pointers and request bodies may name a page by id or by uuid.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signPayload } from '../src/crypto';
import worker from './signed-worker';
import { cmsDouble, FORMS, page, uuidOf } from './cms-double';

const KEY = 'shared';
const VIEWS = { fetch: async (input: RequestInfo | URL) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  return readFile(fileURLToPath(new URL(`../views${pathname}`, import.meta.url).href), 'utf8').then((body) => new Response(body), () => new Response('', { status: 404 }));
} } as unknown as Fetcher;
const env = { SERVICE_TOKEN_ORDERS: 'o'.repeat(43), SERVICE_TOKEN_STRIPE: 's'.repeat(43), VIEWS, CMS_URL: 'https://cms.test', PLUGIN_SECRET: KEY, PUBLIC_BASE_URL: 'https://rsvp.test', STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'whsec' };
const plugin = worker as { fetch(request: Request, env: unknown): Promise<Response> };
const call = (path: string, init?: RequestInit) => plugin.fetch(new Request(`https://ticket.test${path}`, init), env);
const admin = (path: string, form?: Record<string, string>) => call(`/__plugin/admin/tickets/${path}`, {
  method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined, headers: { 'x-plugin-secret': KEY },
});
const data = async (path: string) => (await (await admin(`${path}?json=1`)).json() as { data: any }).data;

/** Two events; the first has a list, a guest, a ticket type and a paid order. */
function setup(ref: (id: number) => string) {
  const pointers = { event: ref(7), mail_list: ref(12), guest: ref(34), ticket_type: ref(41) };
  return cmsDouble([
    page(7, 'event'), page(8, 'event'),
    page(12, 'mail_list', { _pointers: { event: ref(7) } }), page(13, 'mail_list', { _pointers: { event: ref(8) } }),
    page(34, 'guest', { email: 'ada@example.com', _pointers: { mail_list: ref(12) } }),
    page(36, 'guest', { _pointers: { mail_list: ref(13) } }),
    page(41, 'ticket_type', { active: 'true', price: '1000', currency: 'hkd', sold: '1', _pointers: { event: ref(7) } }),
    page(42, 'ticket_type', { active: 'true', price: '1000', currency: 'hkd', _pointers: { event: ref(8) } }),
    page(51, 'ticket_order', { order_code: 'TPAID', status: 'paid', payment_method: 'offline', quantity: '1', total_amount: '1000', currency: 'hkd', _pointers: pointers }),
    page(52, 'ticket_order', { order_code: 'TWAIT', status: 'pending', payment_method: 'stripe', stripe_session_id: 'cs_1', quantity: '1', total_amount: '1000', currency: 'hkd', _pointers: pointers }),
  ], (url) => url.host === 'cms.test' ? undefined : new Response('', { status: 500 }));
}
const sign = (...refs: string[]) => signPayload(KEY, `tkt:${refs.join(':')}`);
const order = (body: Record<string, unknown>) => call('/api/orders', { method: 'POST', body: JSON.stringify({ quantity: 1, payment_method: 'offline', ...body }) });
afterEach(() => vi.unstubAllGlobals());

function expectJobRequests(token: string, publicOrder: boolean) {
  let writes = 0;
  for (const [input, init] of vi.mocked(fetch).mock.calls) {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const page = url.origin === 'https://cms.test' && url.pathname.startsWith('/__cms/pages');
    const write = page && init?.method !== 'GET';
    if (write) writes++;
    expect(headers.get('x-cms-service-token'), url.pathname).toBe(page && (write || !publicOrder) ? token : null);
    expect(headers.has('x-acting-user-token')).toBe(false);
  }
  expect(writes).toBeGreaterThan(0);
}

describe.each(FORMS)('pages named by %s', (_name, ref) => {
  it('opens a purchase link', async () => {
    setup(ref);
    const link = async (...refs: string[]) => call(`/api/checkout/${refs.join('/')}/${await sign(...refs)}`);
    const response = await link(ref(7), ref(12), ref(34));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ event: { id: 7 }, guest: { id: 34 }, types: [{ id: 41 }] });
    expect((await link(ref(7), ref(12), ref(36))).status).toBe(404); // a guest of another list
    expect((await link(ref(8), ref(12), ref(34))).status).toBe(404); // a list of another event
  });

  it('places an order, whose pointers are ids on a CMS without uuids', async () => {
    const cms = setup(ref);
    const body = { event_id: ref(7), list_id: ref(12), guest_id: ref(34), sig: await sign(ref(7), ref(12), ref(34)) };
    const response = await order({ ...body, ticket_type_id: ref(41) });
    expect(response.status).toBe(200);
    expect(cms.writes[0].body.lect._pointers).toEqual({ event: '7', mail_list: '12', guest: '34', ticket_type: '41' });
    expect(cms.find(41)!.lect.sold).toBe('2');
    expectJobRequests(env.SERVICE_TOKEN_ORDERS, true);
    expect((await order({ ...body, ticket_type_id: ref(42) })).status).toBe(404); // another event's ticket
  });

  it('completes an order after payment', async () => {
    const cms = setup(ref);
    const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', client_reference_id: ref(52) } } });
    const time = Math.floor(Date.now() / 1000);
    const signature = `t=${time},v1=${await signPayload('whsec', `${time}.${body}`)}`;
    expect((await call('/webhook/stripe', { method: 'POST', body, headers: { 'stripe-signature': signature } })).status).toBe(200);
    expect(cms.find(52)!.lect.status).toBe('paid');
    expectJobRequests(env.SERVICE_TOKEN_STRIPE, false);
    expect(cms.find(34)!.lect).toMatchObject({ qrcode: 'TWAIT', status: 'confirmed' });
  });

  it('shows and refunds an order', async () => {
    const cms = setup(ref);
    expect((await data(ref(7))).types).toHaveLength(1);
    expect((await data(`${ref(7)}/orders`)).orders).toHaveLength(2);
    expect(await data(`${ref(7)}/orders/${ref(51)}`)).toMatchObject({ typeName: 'ticket_type 41', guestName: 'guest 34' });
    expect((await admin(`${ref(8)}/orders/${ref(51)}`)).status).toBe(404);
    expect((await admin(`${ref(8)}/types/${ref(41)}`)).status).toBe(404);
    expect((await admin(`${ref(7)}/types/${ref(41)}`)).status).toBe(200);
    await admin(`${ref(7)}/orders/${ref(51)}/refund`, {});
    expect(cms.find(51)!.lect.status).toBe('refunded');
    expect(cms.find(41)!.lect.sold).toBe('0');
    const status = await call(`/api/orders/TPAID/${await signPayload(KEY, 'tko:TPAID')}`);
    expect(await status.json()).toMatchObject({ event: { id: 7, name: 'event 7' } });
  });

  it('writes purchase links with ids', async () => {
    const cms = setup(ref);
    await admin(`${ref(7)}/links`, { list_id: ref(12) });
    expect(cms.find(34)!.lect.ticket_url).toContain('/ticket/buy/7/12/34/');
  });
});

it('checks the signature over the names in the link, not over the pages', async () => {
  const cms = setup(String);
  const sig = await sign('7', '12', '34');
  expect((await call(`/api/checkout/${uuidOf(7)}/${uuidOf(12)}/${uuidOf(34)}/${sig}`)).status).toBe(404);
  expect(cms.reads).toEqual([]); // refused before any page is read
});

it('answers not found for an event that does not exist', async () => {
  setup(String);
  expect((await admin(uuidOf(99))).status).toBe(404);
});

describe('on a CMS with uuids', () => {
  const to = { ...env, CMS_URL: 'https://uuids.test' };
  const post = (path: string, form: Record<string, string>) => plugin.fetch(new Request(`https://ticket.test/__plugin/admin/tickets/${path}`, {
    method: 'POST', body: new URLSearchParams(form), headers: { 'x-plugin-secret': KEY },
  }), to);
  const withUuids = () => cmsDouble([
    page(7, 'event'), page(12, 'mail_list', { _pointers: { event: '7' } }), page(34, 'guest', { email: 'ada@example.com', _pointers: { mail_list: '12' } }),
    page(41, 'ticket_type', { active: 'true', price: '1000', currency: 'hkd', _pointers: { event: '7' } }),
  ], (url) => url.pathname.endsWith('/protocol') ? Response.json({ version: 1, modules: ['pages', 'uuids'], security: { version: 1, capabilities: ['scoped-service-identity'] } }) : undefined);

  it('places an order that names its pages by uuid', async () => {
    const cms = withUuids();
    const body = { event_id: '7', list_id: '12', guest_id: '34', sig: await sign('7', '12', '34'), ticket_type_id: 41, quantity: 1, payment_method: 'offline' };
    expect((await plugin.fetch(new Request('https://ticket.test/api/orders', { method: 'POST', body: JSON.stringify(body) }), to)).status).toBe(200);
    expect(cms.writes[0].body.lect._pointers).toEqual({ event: uuidOf(7), mail_list: uuidOf(12), guest: uuidOf(34), ticket_type: uuidOf(41) });
  });

  it('gives guests purchase links with uuids, that open', async () => {
    const cms = withUuids();
    await post('7/links', { list_id: '12' });
    const refs = [7, 12, 34].map(uuidOf);
    expect(cms.find(34)!.lect.ticket_url.split('?')[0]).toBe(`https://rsvp.test/ticket/buy/${refs.join('/')}/${await sign(...refs)}`);
    const opened = await plugin.fetch(new Request(`https://ticket.test/api/checkout/${refs.join('/')}/${await sign(...refs)}`), to);
    expect(opened.status).toBe(200);
  });

  it('adds ticket types and settings to the event', async () => {
    const cms = withUuids();
    await post('7/types/new', { name: 'VIP', price: '10', currency: 'hkd' });
    await post('7/settings', { offline_enabled: 'on' });
    expect(cms.writes.map(({ body }) => [body.page_type, body.lect._pointers])).toEqual([['ticket_type', { event: uuidOf(7) }], ['ticket_settings', { event: uuidOf(7) }]]);
  });
});
