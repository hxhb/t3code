import { initializeGT } from "gt-react";

import { loadForkTranslations } from "../extensions/i18n/loadForkTranslations";
import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk. A fork locale adds its own entries.
async function loadTranslations(locale: string): Promise<unknown> {
  const fork = await loadForkTranslations(locale);
  if (locale === DEFAULT_LOCALE) return fork ?? {};
  const module: { default: unknown } = await loadOptionalChunk(
    () => import(`./translations/${locale}.json`),
  );
  return fork === null
    ? module.default
    : { ...fork, ...(module.default as Record<string, unknown>) };
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
