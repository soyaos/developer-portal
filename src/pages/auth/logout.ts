import type { APIRoute } from "astro";
import { clearSession } from "../../lib/session";
import { isLocale } from "../../lib/i18n";
import { getPreferredLocale, setPreferredLocale } from "../../lib/locale-cookie";

export const prerender = false;

export const POST: APIRoute = async ({ cookies, url }) => {
  clearSession(cookies);
  const requestedLocale = url.searchParams.get("locale");
  if (!getPreferredLocale(cookies) && isLocale(requestedLocale)) setPreferredLocale(cookies, requestedLocale);
  return new Response(null, {
    status: 303,
    headers: {
      "cache-control": "private, no-store",
      location: "/login",
    },
  });
};
