import { fetchAllPages } from "./fetchAllPages";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function mockPages(pages: Array<string[] | "fail">) {
  global.fetch = jest.fn(async (url: string) => {
    const body = pages[Number(new URL(url, "http://x").searchParams.get("page")) - 1];
    return {
      ok: body !== "fail",
      json: async () => ({ rows: body, pagination: { pages: pages.length } }),
    };
  }) as unknown as typeof fetch;
}
const load = () => fetchAllPages<string>("/api/rows", "rows", (row) => row);

it("joins every page and drops repeated items", async () => {
  mockPages([["a", "b"], ["b", "c"], ["d"]]);
  expect(await load()).toMatchObject({ items: ["a", "b", "c", "d"], complete: true });
});

it("keeps what loaded and says so when a later page fails", async () => {
  mockPages([["a"], "fail", ["c"]]);
  expect(await load()).toMatchObject({ items: ["a"], complete: false });
});

it("returns the failed response when the first page fails", async () => {
  mockPages(["fail"]);
  const result = await load();
  expect(result.response.ok).toBe(false);
  expect(result).toMatchObject({ items: [], complete: false });
});
