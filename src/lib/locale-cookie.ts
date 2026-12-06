import type { AstroCookies } from "astro";
import { isLocale, type Locale } from "./i18n";

export const LOCALE_COOKIE = "__Host-soyaos_locale";

export function getPreferredLocale(cookies: AstroCookies): Locale | undefined {
  const value = cookies.get(LOCALE_COOKIE)?.value;
  return isLocale(value) ? value : undefined;
}

export function setPreferredLocale(cookies: AstroCookies, locale: Locale) {
  cookies.set(LOCALE_COOKIE, locale, {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 365 * 24 * 60 * 60,
  });
}
