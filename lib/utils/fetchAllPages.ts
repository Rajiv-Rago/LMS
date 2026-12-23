export interface AllPages<T> {
  /** The first response, for its status. */
  response: Response;
  /** Body of the first page, or null if it failed. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  first: any;
  items: T[];
  /** False when a later page failed, so `items` is only part of the list. */
  complete: boolean;
}

/**
 * Loads every page of a paginated list route. `key` names the array in the
 * response, and `idOf` drops items repeated because the list changed meanwhile.
 */
export async function fetchAllPages<T>(
  url: string,
  key: string,
  idOf: (item: T) => string
): Promise<AllPages<T>> {
  const load = (page: number) => fetch(`${url}?limit=100&page=${page}`);

  const response = await load(1);
  if (!response.ok) return { response, first: null, items: [], complete: false };

  const first = await response.json();
  const items = new Map<string, T>();
  const add = (list: T[] = []) => list.forEach((item) => items.set(idOf(item), item));
  add(first[key]);

  let complete = true;
  try {
    for (let page = 2; page <= (first.pagination?.pages ?? 1); page++) {
      const next = await load(page);
      if (!next.ok) throw new Error(`Page ${page} failed`);
      add((await next.json())[key]);
    }
  } catch {
    complete = false;
  }

  return { response, first, items: [...items.values()], complete };
}
