import type { BookFiles } from "@batvision/core/epub";
import type { FileForm } from "./messages";

/** What a picture needs its type for: the others are told by their first bytes. */
const TYPES: Record<string, string> = { svg: "image/svg+xml", css: "text/css" };

/**
 * The files of a book kept on this device (D132), as the app hands them over: the page has
 * no access to files or to the network. Pictures and fonts become `blob:` addresses, kept
 * for as long as the chapter on screen needs them.
 */
export function filesFromApp(ask: (path: string, as: FileForm) => void) {
  const waiting = new Map<string, ((data: string | null) => void)[]>();
  const addresses = new Map<string, Promise<string | null>>();

  const get = (path: string, as: FileForm) =>
    new Promise<string | null>((resolve) => {
      const key = `${as} ${path}`;
      const others = waiting.get(key);
      if (others) return others.push(resolve);
      waiting.set(key, [resolve]);
      ask(path, as);
    });

  async function make(path: string): Promise<string | null> {
    const data = await get(path, "base64");
    if (data === null) return null;
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const type = TYPES[path.split(".").at(-1)?.toLowerCase() ?? ""] ?? "";
    return URL.createObjectURL(new Blob([bytes], { type }));
  }

  return {
    text: (path: string) => get(path, "text"),
    /** What the app sends back. */
    answer({ path, as, data }: { path: string; as: FileForm; data: string | null }) {
      const key = `${as} ${path}`;
      const found = waiting.get(key) ?? [];
      waiting.delete(key);
      for (const resolve of found) resolve(data);
    },
    /** The files of one chapter; `keep` once it's on screen lets go of the others'. */
    chapter(): BookFiles & { keep: () => void } {
      const used = new Set<string>();
      return {
        text: (path) => get(path, "text"),
        address(path) {
          used.add(path);
          let found = addresses.get(path);
          if (!found) {
            found = make(path);
            addresses.set(path, found);
          }
          return found;
        },
        keep() {
          for (const [path, address] of addresses) {
            if (used.has(path)) continue;
            addresses.delete(path);
            void address.then((url) => url && URL.revokeObjectURL(url));
          }
        },
      };
    },
  };
}
