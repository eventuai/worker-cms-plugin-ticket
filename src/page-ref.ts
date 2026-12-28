// ============================================================
// Pages by id or by uuid.
//
// The CMS knows a page by `id` inside its database and by `uuid` outside it.
// Links, pointers and stored fields may hold either one. This plugin works
// with ids, so it looks a uuid up first and compares pages after that. A value
// with only digits is always an id. What it writes holds uuids, on a CMS that
// supports them.
//
// The check-in, event-action, Eventbrite, events and ticket plugins each keep
// a copy of this file.
// ============================================================

import { CmsApiError, CmsClient, pointer, type CmsClientOptions, type CmsPage, type CmsPageInput } from '@lionrockjs/worker-cms-plugin';

type Named = Pick<CmsPage, 'id' | 'uuid'>;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** Whether a stored value names this page. */
export function refersTo(value: unknown, page: Named): boolean {
  const ref = String(value ?? '').trim();
  return ref !== '' && (ref === String(page.id) || ref === page.uuid);
}

/** These pages under both of their names, to find the one a stored value names. */
export function byRef<T extends Named>(pages: T[]): Map<string, T> {
  return new Map(pages.flatMap((page): Array<[string, T]> => [[String(page.id), page], [page.uuid, page]]));
}

/** What to write to name this page. `uuids` tells whether its CMS supports them. */
export function nameOf(page: Named, uuids: boolean): string {
  return uuids && isUuid(page.uuid) ? page.uuid : String(page.id);
}

/** Which CMSs support uuids, by URL. One Worker can serve several, and a CMS can be upgraded. */
const support = new Map<string, { uuids: boolean; until: number }>();
const SUPPORT_TTL_MS = 5 * 60 * 1000;

export class PageRefClient extends CmsClient {
  /** The pages read so far, by id and by uuid. */
  private readonly known = new Map<string, Named>();
  private readonly url: string;
  private asked?: Promise<boolean>;

  constructor(options: CmsClientOptions) {
    super(options);
    this.url = String(options.cmsUrl);
  }

  /** Whether the CMS supports uuids, so that this plugin may write them. */
  takesUuids(): Promise<boolean> {
    return this.asked ??= this.askUuids();
  }

  private async askUuids(): Promise<boolean> {
    const saved = support.get(this.url);
    if (saved && saved.until > Date.now()) return saved.uuids;
    let uuids = false;
    try {
      const { modules } = await this.request<{ modules?: string[] }>('GET', '/protocol');
      uuids = modules?.includes('uuids') ?? false;
    } catch (error) {
      // A CMS from before this route. Any other error stops the write.
      if (!(error instanceof CmsApiError && error.status === 404)) throw error;
    }
    support.set(this.url, { uuids, until: Date.now() + SUPPORT_TTL_MS });
    return uuids;
  }

  // The installed SDK types these for ids only; the CMS accepts both.
  override async get(ref: number | string, opts?: { includeLiveStatus?: boolean }): Promise<CmsPage> {
    const page = await super.get(ref as number, opts);
    this.known.set(String(page.id), page).set(page.uuid, page);
    return page;
  }

  override update(ref: number | string, input: CmsPageInput): Promise<CmsPage> {
    return super.update(ref as number, input);
  }

  override remove(ref: number | string): Promise<void> {
    return super.remove(ref as number);
  }

  /** The id of the page this value names. Null when it names no page. Only a uuid is looked up. */
  async idOf(value: unknown): Promise<number | null> {
    const ref = typeof value === 'string' ? value.trim() : value;
    if (!isUuid(ref)) {
      const id = Number(ref);
      return Number.isInteger(id) && id > 0 ? id : null;
    }
    const known = this.known.get(ref);
    if (known) return known.id;
    try {
      return (await this.get(ref)).id;
    } catch (error) {
      // An older CMS answers 400, because it does not know uuids here.
      if (error instanceof CmsApiError && (error.status === 404 || error.status === 400)) return null;
      throw error;
    }
  }

  /**
   * What to write to name a page: its uuid, or its id on a CMS without uuids. A value
   * that names no page here stays as it is. Only an id is looked up.
   */
  async refOf(value: number | string): Promise<string> {
    const ref = String(value).trim();
    if (!/^[1-9]\d*$/.test(ref) || !(await this.takesUuids())) return ref;
    try {
      return nameOf(this.known.get(ref) ?? await this.get(ref), true);
    } catch (error) {
      if (error instanceof CmsApiError && error.status === 404) return ref;
      throw error;
    }
  }

  /** Whether a page's pointer names the page with this id. */
  async pointsTo(page: Pick<CmsPage, 'lect'>, key: string, id: number): Promise<boolean> {
    return (await this.idOf(pointer(page.lect, key))) === id;
  }
}
