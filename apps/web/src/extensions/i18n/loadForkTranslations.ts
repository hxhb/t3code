import { loadOptionalChunk } from "../../lib/chunkReloadGuard";

/** The Hub extension's own catalog: English is the source text, so only `zh` loads a chunk. */
export async function loadForkTranslations(
  locale: string,
): Promise<Record<string, unknown> | null> {
  if (locale !== "zh") return null;
  const module: { default: Record<string, unknown> } = await loadOptionalChunk(
    () => import("./zh.json"),
  );
  return module.default;
}
