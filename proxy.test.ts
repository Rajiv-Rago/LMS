import { NextRequest } from "next/server";
import { proxy } from "./proxy";

let mockAuthSession: unknown = null;

jest.mock("./auth", () => ({
  auth: jest.fn((handler) => (request: NextRequest) => {
    Object.defineProperty(request, "auth", {
      configurable: true,
      value: mockAuthSession,
    });
    return handler(request);
  }),
}));

function buildRequest(path: string, cookie?: string): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    headers: cookie ? { cookie } : undefined,
  });
}

describe("proxy auth redirects", () => {
  beforeEach(() => {
    mockAuthSession = null;
  });

  it("redirects protected pages to login with callbackUrl when no auth cookie exists", () => {
    const response = proxy(buildRequest("/dashboard"));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/login?callbackUrl=%2Fdashboard"
    );
  });

  it("allows protected pages when an Auth.js session exists", () => {
    mockAuthSession = { user: { id: "user-id" } };

    const response = proxy(
      buildRequest("/dashboard", "authjs.session-token=encrypted-token")
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("redirects protected pages when only a stale Auth.js cookie exists", () => {
    const response = proxy(
      buildRequest("/dashboard", "authjs.session-token=stale-token")
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/login?callbackUrl=%2Fdashboard"
    );
  });

  it.each([
    "/courses/507f1f77bcf86cd799439011",
    "/courses/507f1f77bcf86cd799439011/opengraph-image",
    "/courses/507f1f77bcf86cd799439011/opengraph-image-10l7fm?abc123",
  ])("opens the course preview %s without a session", (path) => {
    const response = proxy(buildRequest(path));

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it.each([
    "/courses",
    "/courses/new",
    "/courses/new/ai",
    "/courses/not-an-id",
    "/courses/507f1f77bcf86cd799439011/overview",
    "/courses/507f1f77bcf86cd799439011/assignments",
    "/courses/507f1f77bcf86cd799439011/assignments/507f1f77bcf86cd799439012",
    "/courses/507f1f77bcf86cd799439011/modules/507f1f77bcf86cd799439012",
    "/courses/507f1f77bcf86cd799439011/grades",
    "/courses/507f1f77bcf86cd799439011/ai/tutor",
    "/courses/507f1f77bcf86cd7994390111",
    "/courses/507f1f77bcf86cd799439011/opengraph-image/extra",
    "/courses/new/opengraph-image",
  ])("still redirects %s to login", (path) => {
    const response = proxy(buildRequest(path));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `http://localhost:3000/login?callbackUrl=${encodeURIComponent(path)}`
    );
  });

  it("protects settings pages", () => {
    const response = proxy(buildRequest("/settings"));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/login?callbackUrl=%2Fsettings"
    );
  });
});
