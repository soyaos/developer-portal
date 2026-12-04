import type { MiddlewareHandler } from "astro";
import { sanitizeReturnTo } from "./lib/github-oauth";
import {
  DEFAULT_LOCALE,
  isLocale,
  localizePath,
  negotiateLocale,
  stripLocale,
  UNSUPPORTED_LOCALE_SEGMENTS,
} from "./lib/i18n";
import { runtimeEnv } from "./lib/runtime-env";
import { clearSession, getSession } from "./lib/session";

const PROTECTED_PATHS = new Set([
  "/api-keys",
  "/playground",
  "/usage",
  "/webhook-debugger",
  "/studio",
]);

const USER_PAGE_PATHS = new Set([
  "/",
  "/docs",
  "/login",
  "/terms",
  "/privacy",
  ...PROTECTED_PATHS,
]);

const DISCOVERY_PATHS = new Set(["/robots.txt", "/sitemap.xml", "/llms.txt"]);
const STATIC_PATH = /^\/(?:_astro\/|favicon\.|logo\.)/;
const PORTAL_HTML_HOSTS = new Set([
  "developer.soyaos.ai",
  "developer-staging.soyaos.ai",
  "cloud.soyaos.ai",
]);

function notFound(): Response {
  return new Response("Not found.", {
    status: 404,
    headers: { "cache-control": "public, max-age=60" },
  });
}

function redirect(location: string, status = 302): Response {
  return new Response(null, {
    status,
    headers: {
      "cache-control": "public, max-age=300",
      location,
    },
  });
}

function withQuery(pathname: string, url: URL): string {
  return `${pathname}${url.search}`;
}

function slashlessHtmlPath(hostname: string, pathname: string): string | null {
  if (pathname === "/" || !pathname.endsWith("/")) return null;
  const candidate = pathname.slice(0, -1);

  if (hostname === "status.soyaos.ai") {
    return isLocale(candidate.slice(1)) ? candidate : null;
  }
  if (!PORTAL_HTML_HOSTS.has(hostname)) return null;

  const firstSegment = candidate.split("/")[1] ?? "";
  if (!isLocale(firstSegment)) return null;
  const pagePath = stripLocale(candidate, firstSegment) || "/";
  return USER_PAGE_PATHS.has(pagePath) ? candidate : null;
}

export const onRequest: MiddlewareHandler = async (context, next) => {
  const hostname = context.url.hostname.toLowerCase();
  const rawPathname = context.url.pathname.replace(/\/$/, "") || "/";
  const stagingHost = hostname === "developer-staging.soyaos.ai" || hostname === "api-staging.soyaos.ai";
  const withHostPolicy = (response: Response): Response => {
    if (
      stagingHost ||
      (hostname === "api.soyaos.ai" && !DISCOVERY_PATHS.has(rawPathname)) ||
      rawPathname.startsWith("/auth/") ||
      rawPathname.startsWith("/moon/") ||
      rawPathname.startsWith("/control/") ||
      rawPathname.startsWith("/v1/")
    ) {
      response.headers.set("x-robots-tag", "noindex, nofollow");
    }
    return response;
  };
  context.locals.locale = DEFAULT_LOCALE;
  context.locals.publicPath = context.url.pathname;

  const canonicalHtmlPath = slashlessHtmlPath(hostname, context.url.pathname);
  if (canonicalHtmlPath) {
    const location = hostname === "cloud.soyaos.ai"
      ? `https://developer.soyaos.ai${canonicalHtmlPath}${context.url.search}`
      : withQuery(canonicalHtmlPath, context.url);
    return withHostPolicy(redirect(location, 308));
  }

  if (hostname === "cloud.soyaos.ai") {
    return redirect(`https://developer.soyaos.ai${context.url.pathname}${context.url.search}`);
  }

  if (hostname === "status.soyaos.ai") {
    if (DISCOVERY_PATHS.has(rawPathname)) return withHostPolicy(await next());
    if (rawPathname === "/") {
      return redirect(`/${negotiateLocale(context.request.headers.get("accept-language"))}`);
    }
    const segment = rawPathname.slice(1);
    if (!isLocale(segment)) return notFound();
    context.locals.locale = segment;
    return withHostPolicy(await next("/status"));
  }

  const bypassLocale =
    rawPathname.startsWith("/moon/") ||
    hostname === "api.soyaos.ai" ||
    rawPathname.startsWith("/auth/") ||
    rawPathname.startsWith("/control/") ||
    rawPathname.startsWith("/v1/") ||
    DISCOVERY_PATHS.has(rawPathname) ||
    STATIC_PATH.test(rawPathname);

  let pathname = rawPathname;
  let rewriteTarget: string | undefined;
  const markdownMatch = rawPathname.match(
    /^\/(zh|zh-hant|en)(?:\/(docs|terms|privacy))?\.md$/,
  );

  if (markdownMatch && isLocale(markdownMatch[1])) {
    context.locals.locale = markdownMatch[1];
  } else if (!bypassLocale) {
    const firstSegment = rawPathname.split("/")[1] ?? "";
    if (UNSUPPORTED_LOCALE_SEGMENTS.has(firstSegment.toLowerCase())) return withHostPolicy(notFound());

    if (isLocale(firstSegment)) {
      context.locals.locale = firstSegment;
      pathname = stripLocale(rawPathname, firstSegment).replace(/\/$/, "") || "/";
      if (!USER_PAGE_PATHS.has(pathname)) return withHostPolicy(notFound());
      rewriteTarget = withQuery(pathname, context.url);
    } else if (USER_PAGE_PATHS.has(rawPathname)) {
      const locale = negotiateLocale(context.request.headers.get("accept-language"));
      return withHostPolicy(redirect(withQuery(localizePath(locale, rawPathname), context.url)));
    }
  }

  const secret = runtimeEnv().SESSION_SECRET?.trim() ?? "";
  const session = secret ? await getSession(context.cookies, secret) : null;
  context.locals.user = session;

  if (context.cookies.has("__Host-soyaos_session") && !session) {
    clearSession(context.cookies);
  }

  if (pathname.startsWith("/control/v1") && !session) {
    return withHostPolicy(Response.json(
      { error: { code: "unauthorized", message: "Authentication required." } },
      { status: 401, headers: { "cache-control": "no-store" } },
    ));
  }

  if (pathname === "/login" && session) {
    const fallback = `/${context.locals.locale}`;
    const returnTo = sanitizeReturnTo(context.url.searchParams.get("returnTo"), fallback);
    return withHostPolicy(new Response(null, {
      status: 303,
      headers: {
        "cache-control": "private, no-store",
        location: returnTo === localizePath(context.locals.locale, "/login") ? fallback : returnTo,
        vary: "Cookie",
      },
    }));
  }

  if (PROTECTED_PATHS.has(pathname) && !session) {
    const returnTo = withQuery(localizePath(context.locals.locale, pathname), context.url);
    const login = localizePath(context.locals.locale, "/login");
    return withHostPolicy(new Response(null, {
      status: 303,
      headers: {
        "cache-control": "no-store",
        location: `${login}?returnTo=${encodeURIComponent(returnTo)}`,
      },
    }));
  }

  const response = await next(rewriteTarget);
  response.headers.set("content-language", context.locals.locale);
  if (session) {
    response.headers.set("cache-control", "private, no-store");
    response.headers.append("vary", "Cookie");
  }
  return withHostPolicy(response);
};
