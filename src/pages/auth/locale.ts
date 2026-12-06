import type { APIRoute } from "astro";
import { isLocale } from "../../lib/i18n";
import { setPreferredLocale } from "../../lib/locale-cookie";

export const prerender = false;

export const POST: APIRoute = async ({ request, cookies, url }) => {
  const headers = { "cache-control": "private, no-store" };
  if (request.headers.get("origin") !== url.origin) return new Response(null, { status: 403, headers });
  const locale = url.searchParams.get("locale");
  if (!isLocale(locale)) return new Response(null, { status: 400, headers });
  setPreferredLocale(cookies, locale);
  return new Response(null, { status: 204, headers });
};
