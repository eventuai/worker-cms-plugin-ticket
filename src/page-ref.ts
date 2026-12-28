// ============================================================
// Pages by id or by uuid.
//
// The CMS knows a page by `id` inside its database and by `uuid` outside it.
// Links, pointers and stored fields may hold either one. This plugin works
// with ids, so it looks a uuid up first and compares pages after that. A value
// with only digits is always an id.
//
// The check-in, event-action, Eventbrite, events and ticket plugins each keep
// a copy of this file.
// ============================================================

import { CmsApiError, CmsClient, pointer, type CmsPage, type CmsPageInput } from '@lionrockjs/worker-cms-plugin';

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

export class PageRefClient extends CmsClient {
  /** Ids of the pages read so far, by uuid. */
  private readonly idByUuid = new Map<string, number>();

  // The installed SDK types these for ids only; the CMS accepts both.
  override async get(ref: number | string, opts?: { includeLiveStatus?: boolean }): Promise<CmsPage> {
    const page = await super.get(ref as number, opts);
    this.idByUuid.set(page.uuid, page.id);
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
    const known = this.idByUuid.get(ref);
    if (known) return known;
    try {
      return (await this.get(ref)).id;
    } catch (error) {
      // An older CMS answers 400, because it does not know uuids here.
      if (error instanceof CmsApiError && (error.status === 404 || error.status === 400)) return null;
      throw error;
    }
  }

  /** Whether a page's pointer names the page with this id. */
  async pointsTo(page: Pick<CmsPage, 'lect'>, key: string, id: number): Promise<boolean> {
    return (await this.idOf(pointer(page.lect, key))) === id;
  }
}
