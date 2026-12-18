import { describe, expect, it, vi } from "vitest";
import { createSession, SESSION_COOKIE, setSession, unsealSession } from "../src/lib/session";
import { onRequest } from "../src/middleware";
import { GET as callback } from "../src/pages/auth/github/callback";
import {
  GET as start,
  OAUTH_RETURN_COOKIE,
  OAUTH_STATE_COOKIE,
} from "../src/pages/auth/github/start";
import { POST as logout } from "../src/pages/auth/logout";
import { POST as changeLocale } from "../src/pages/auth/locale";
import { LOCALE_COOKIE } from "../src/lib/locale-cookie";
import { MemoryCookies, routeContext } from "./helpers";

const ENV: PortalEnv = {
  GITHUB_OAUTH_CLIENT_ID: "client-id",
  GITHUB_OAUTH_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "session-secret-with-at-least-thirty-two-bytes-123456",
};

describe("OAuth routes", () => {
  it("starts with a fresh state cookie and a direct GitHub redirect", async () => {
    const cookies = new MemoryCookies();
    const response = await start(
      routeContext(
        "https://developer.soyaos.ai/auth/github/start?returnTo=%2Fapi-keys",
        cookies,
        ENV,
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(location.searchParams.get("state")).toBe(cookies.values.get(OAUTH_STATE_COOKIE));
    expect(cookies.values.get(OAUTH_RETURN_COOKIE)).toBe("/api-keys");
    expect(cookies.writes.get(OAUTH_STATE_COOKIE)?.options).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    });
  });

  it("fails closed when OAuth credentials are absent", async () => {
    const response = await start(
      routeContext("https://developer.soyaos.ai/auth/github/start", new MemoryCookies(), {}),
    );
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("GITHUB_OAUTH");
  });

  it("rejects state mismatch before contacting GitHub and clears one-shot cookies", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const cookies = new MemoryCookies({
      [OAUTH_STATE_COOKIE]: "expected-state",
      [OAUTH_RETURN_COOKIE]: "/api-keys",
    });
    const response = await callback(
      routeContext(
        "https://developer.soyaos.ai/auth/github/callback?code=sensitive-code&state=wrong-state",
        cookies,
        ENV,
      ),
    );
    expect(response.status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    expect(cookies.deletions).toEqual(new Set([OAUTH_STATE_COOKIE, OAUTH_RETURN_COOKIE]));
    expect(cookies.deletionOptions.get(OAUTH_STATE_COOKIE)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
    });
    expect(cookies.deletionOptions.get(OAUTH_RETURN_COOKIE)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
    });
    expect(await response.text()).not.toContain("sensitive-code");
  });

  it("rejects replay after consuming the state cookie", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const cookies = new MemoryCookies({
      [OAUTH_STATE_COOKIE]: "one-shot-state",
      [OAUTH_RETURN_COOKIE]: "/api-keys",
    });
    const first = await callback(
      routeContext(
        "https://developer.soyaos.ai/auth/github/callback?code=code&state=wrong",
        cookies,
        ENV,
      ),
    );
    const replay = await callback(
      routeContext(
        "https://developer.soyaos.ai/auth/github/callback?code=code&state=one-shot-state",
        cookies,
        ENV,
      ),
    );
    expect(first.status).toBe(400);
    expect(replay.status).toBe(400);
  });

  it("exchanges the code, discards the access token, and issues an encrypted session", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: "github-access-token" }))
      .mockResolvedValueOnce(
        Response.json({
          id: 12345,
          login: "octocat",
          name: "The Octocat",
          avatar_url: "https://avatars.githubusercontent.com/u/12345",
        }),
      );
    vi.stubGlobal("fetch", fetcher);
    const cookies = new MemoryCookies({
      [OAUTH_STATE_COOKIE]: "matching-state",
      [OAUTH_RETURN_COOKIE]: "/api-keys",
    });
    const response = await callback(
      routeContext(
        "https://developer.soyaos.ai/auth/github/callback?code=temporary-code&state=matching-state",
        cookies,
        ENV,
      ),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/api-keys");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const sealed = cookies.values.get(SESSION_COOKIE) ?? "";
    expect(sealed).not.toContain("github-access-token");
    expect(sealed).not.toContain("octocat");
    await expect(unsealSession(sealed, ENV.SESSION_SECRET ?? "")).resolves.toMatchObject({
      githubId: 12345,
      login: "octocat",
    });
  });

  it("does not expose provider error details", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          error: "bad_verification_code",
          error_description: "sensitive-provider-detail",
        }),
      ),
    );
    const cookies = new MemoryCookies({ [OAUTH_STATE_COOKIE]: "matching-state" });
    const response = await callback(
      routeContext(
        "https://developer.soyaos.ai/auth/github/callback?code=sensitive-code&state=matching-state",
        cookies,
        ENV,
      ),
    );
    const body = await response.text();
    expect(response.status).toBe(502);
    expect(body).not.toContain("sensitive-provider-detail");
    expect(body).not.toContain("sensitive-code");
  });

  it("clears the session only through the POST logout route", async () => {
    const cookies = new MemoryCookies({ [SESSION_COOKIE]: "sealed-value" });
    const response = await logout(
      routeContext("https://developer.soyaos.ai/auth/logout?locale=en", cookies, ENV),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login");
    expect(cookies.values.get(LOCALE_COOKIE)).toBe("en");
    expect(cookies.deletions.has(SESSION_COOKIE)).toBe(true);
    expect(cookies.deletionOptions.get(SESSION_COOKIE)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
    });
  });
});

describe("auth middleware", () => {
  it("redirects locale-less pages with the specified Accept-Language fallbacks", async () => {
    const traditional = (await onRequest(
      routeContext("https://developer.soyaos.ai/docs", new MemoryCookies(), ENV),
      async () => new Response("must not run"),
    )) as Response;
    expect(traditional.status).toBe(302);
    expect(traditional.headers.get("location")).toBe("https://soyaos.ai/zh/docs");

    const context = routeContext(
      "https://developer.soyaos.ai/docs?from=test",
      new MemoryCookies(),
      ENV,
    ) as unknown as { request: Request };
    context.request = new Request("https://developer.soyaos.ai/docs?from=test", {
      headers: { "accept-language": "zh-TW,zh;q=0.8" },
    });
    const response = (await onRequest(context as never, async () => new Response("must not run"))) as Response;
    expect(response.headers.get("location")).toBe("https://soyaos.ai/zh-hant/docs?from=test");
  });

  it("redirects the Cloud alias to the canonical Portal without reading a session", async () => {
    const next = vi.fn(async () => new Response("must not run"));
    const response = (await onRequest(
      routeContext("https://cloud.soyaos.ai/legacy/path", new MemoryCookies(), {}),
      next,
    )) as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://developer.soyaos.ai/legacy/path");
    expect(next).not.toHaveBeenCalled();
  });

  it("permanently removes trailing slashes only from known HTML pages", async () => {
    const next = vi.fn(async () => new Response("must not run"));
    const portal = (await onRequest(
      routeContext("https://developer.soyaos.ai/en/docs/?from=legacy", new MemoryCookies(), ENV),
      next,
    )) as Response;
    expect(portal.status).toBe(308);
    expect(portal.headers.get("location")).toBe("https://soyaos.ai/en/docs?from=legacy");

    const status = (await onRequest(
      routeContext("https://status.soyaos.ai/zh-hant/", new MemoryCookies(), ENV),
      next,
    )) as Response;
    expect(status.status).toBe(308);
    expect(status.headers.get("location")).toBe("/zh-hant");

    const cloud = (await onRequest(
      routeContext("https://cloud.soyaos.ai/en/docs/", new MemoryCookies(), ENV),
      next,
    )) as Response;
    expect(cloud.status).toBe(308);
    expect(cloud.headers.get("location")).toBe("https://soyaos.ai/en/docs");

    const api = vi.fn(async () => new Response("api route"));
    const apiResponse = (await onRequest(
      routeContext("https://api.soyaos.ai/v1/models/", new MemoryCookies(), ENV),
      api,
    )) as Response;
    expect(apiResponse.status).toBe(200);
    expect(api).toHaveBeenCalledOnce();
  });

  it("negotiates the status root and serves only localized status pages", async () => {
    const next = vi.fn(async (rewrite?: string | URL | Request) => {
      expect(rewrite).toBe("/status");
      return new Response("status content");
    });
    const response = (await onRequest(
      routeContext("https://status.soyaos.ai/zh", new MemoryCookies(), {}),
      next,
    )) as Response;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("status content");

    const root = (await onRequest(
      routeContext("https://status.soyaos.ai/", new MemoryCookies(), {}),
      async () => new Response("must not run"),
    )) as Response;
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/zh");

    const hidden = (await onRequest(
      routeContext("https://status.soyaos.ai/login", new MemoryCookies(), {}),
      async () => new Response("must not run"),
    )) as Response;
    expect(hidden.status).toBe(404);
  });

  it("migrates a localized protected URL while preserving query parameters", async () => {
    const cookies = new MemoryCookies();
    const response = (await onRequest(
      routeContext("https://developer.soyaos.ai/en/api-keys/?tab=active", cookies, ENV),
      async () => new Response("protected content"),
    )) as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/api-keys?tab=active");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(cookies.values.get(LOCALE_COOKIE)).toBe("en");
    const later = await onRequest(
      routeContext("https://developer.soyaos.ai/zh/studio", cookies, ENV),
      async () => new Response("studio"),
    ) as Response;
    expect(later.headers.get("location")).toBe("/studio");
    expect(cookies.values.get(LOCALE_COOKIE)).toBe("en");
  });

  it("redirects anonymous dashboard requests to a private login page", async () => {
    const cookies = new MemoryCookies();
    const dashboard = await onRequest(
      routeContext("https://developer.soyaos.ai/dashboard", cookies, ENV),
      async () => new Response("dashboard"),
    ) as Response;
    expect(dashboard.status).toBe(303);
    expect(dashboard.headers.get("location")).toBe("/login?returnTo=%2Fdashboard");
    const login = await onRequest(
      routeContext("https://developer.soyaos.ai/login?returnTo=%2Fdashboard", cookies, ENV),
      async () => new Response("login"),
    ) as Response;
    expect(login.status).toBe(200);
    for (const response of [dashboard, login]) {
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
    }
  });

  it("protects the live Playground behind GitHub sign-in", async () => {
    const response = (await onRequest(
      routeContext("https://developer.soyaos.ai/playground?example=1", new MemoryCookies(), ENV),
      async () => new Response("playground"),
    )) as Response;
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/login?returnTo=%2Fplayground%3Fexample%3D1",
    );
  });

  it("requires sign-in before rendering the account profile", async () => {
    const render = vi.fn(async () => new Response("profile"));
    const response = await onRequest(
      routeContext("https://developer.soyaos.ai/profile", new MemoryCookies(), ENV),
      render,
    ) as Response;
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login?returnTo=%2Fprofile");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(render).not.toHaveBeenCalled();
  });

  it("never treats an allowed crawler identity as authentication", async () => {
    const context = routeContext(
      "https://developer.soyaos.ai/api-keys",
      new MemoryCookies(),
      ENV,
    ) as unknown as { request: Request };
    context.request = new Request("https://developer.soyaos.ai/api-keys", {
      headers: { "user-agent": "GPTBot/1.0" },
    });
    const response = (await onRequest(
      context as never,
      async () => new Response("protected content"),
    )) as Response;
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/login?returnTo=%2Fapi-keys",
    );
  });

  it("marks every staging response as noindex and nofollow", async () => {
    const redirectResponse = (await onRequest(
      routeContext("https://developer-staging.soyaos.ai/docs", new MemoryCookies(), ENV),
      async () => new Response("must not run"),
    )) as Response;
    expect(redirectResponse.status).toBe(302);
    expect(redirectResponse.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const discoveryResponse = (await onRequest(
      routeContext("https://api-staging.soyaos.ai/robots.txt", new MemoryCookies(), ENV),
      async () => new Response("User-agent: *\nDisallow: /\n"),
    )) as Response;
    expect(discoveryResponse.status).toBe(200);
    expect(discoveryResponse.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("allows public pages without a session", async () => {
    const response = (await onRequest(
      routeContext("https://developer.soyaos.ai/en/terms", new MemoryCookies(), ENV),
      async () => new Response("public content"),
    )) as Response;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("public content");
  });

  it("passes approved Markdown alternates without locale rewrites", async () => {
    const context = routeContext(
      "https://developer.soyaos.ai/zh-hant/privacy.md",
      new MemoryCookies(),
      ENV,
    );
    const next = vi.fn(async () => new Response("markdown content"));
    const response = (await onRequest(context, next)) as Response;
    expect(response.status).toBe(200);
    expect(next).toHaveBeenCalledWith(undefined);
    expect(response.headers.get("content-language")).toBe("zh-hant");
  });

  it("returns 404 for unsupported legacy locale segments", async () => {
    const next = vi.fn(async () => new Response("must not run"));
    const response = (await onRequest(
      routeContext("https://developer.soyaos.ai/zh-CN/docs", new MemoryCookies(), ENV),
      next,
    )) as Response;
    expect(response.status).toBe(404);
    expect(next).not.toHaveBeenCalled();
  });

  it("returns JSON 401 for anonymous control-plane requests", async () => {
    const response = (await onRequest(
      routeContext(
        "https://developer.soyaos.ai/control/v1/api-keys",
        new MemoryCookies(),
        ENV,
      ),
      async () => new Response("must not run"),
    )) as Response;
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: { code: "unauthorized", message: "Authentication required." },
    });
  });

  it("allows a valid session and prevents shared caching", async () => {
    const cookies = new MemoryCookies();
    await setSession(
      cookies.asAstroCookies(),
      createSession({ id: 12345, login: "octocat", name: null, avatarUrl: null }),
      ENV.SESSION_SECRET ?? "",
    );
    const context = routeContext("https://developer.soyaos.ai/api-keys", cookies, ENV);
    const response = (await onRequest(
      context,
      async () => new Response("protected content", { headers: { vary: "Accept-Encoding" } }),
    )) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toContain("Accept-Encoding");
    expect(response.headers.get("vary")).toContain("Cookie");
    expect((context as { locals: { user: { login: string } | null } }).locals.user?.login).toBe(
      "octocat",
    );
  });

  it("redirects an authenticated user away from the login page", async () => {
    const cookies = new MemoryCookies();
    await setSession(
      cookies.asAstroCookies(),
      createSession({ id: 12345, login: "octocat", name: null, avatarUrl: null }),
      ENV.SESSION_SECRET ?? "",
    );
    const response = (await onRequest(
      routeContext(
        "https://developer.soyaos.ai/login?returnTo=%2Fen%2Fapi-keys%3Ftab%3Dactive",
        cookies,
        ENV,
      ),
      async () => new Response("sign-in page"),
    )) as Response;
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/api-keys?tab=active");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
  });
});

describe("Portal language preferences", () => {
  it("uses the saved preference on sign-in and keeps public locales in the URL", async () => {
    const cookies = new MemoryCookies();
    function context(path: string, origin = "https://developer.soyaos.ai") {
      const url = new URL(path, "https://developer.soyaos.ai");
      return {
        ...(routeContext(url.href, cookies, ENV) as object),
        url,
        request: new Request(url, path.startsWith("/auth/")
          ? { method: "POST", headers: { origin } }
          : { headers: { "Accept-Language": "en-US" } }),
      } as never;
    }
    expect((await changeLocale(context("/auth/locale?locale=zh-hant", "https://other.example"))).status).toBe(403);
    expect((await changeLocale(context("/auth/locale?locale=es"))).status).toBe(400);
    const render = async () => new Response("page");
    const first = await onRequest(context("/login"), render) as Response;
    expect(first.headers.get("content-language")).toBe("en");
    expect((await changeLocale(context("/auth/locale?locale=zh-hant"))).status).toBe(204);
    expect(cookies.writes.get(LOCALE_COOKIE)?.options).toMatchObject({path: "/", secure: true, httpOnly: true, sameSite: "lax"});
    const localized = await onRequest(context("/login"), render) as Response;
    expect(localized.headers.get("content-language")).toBe("zh-hant");
    expect(localized.headers.get("cache-control")).toBe("private, no-store");
    expect(localized.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await onRequest(context("/en/terms"), render) as Response).headers.get("content-language")).toBe("en");
  });
});
