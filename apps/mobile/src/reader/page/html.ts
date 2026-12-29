import { READER_HASH, READER_SCRIPT } from "./page.generated";

/**
 * The WebView's page. Its policy lets one script run, this app's, and loads only what the
 * server gives, or nothing at all for a book kept on this device (`null`), whose files the
 * app hands over (D132): a book can't call elsewhere.
 */
export function readerHtml(server: string | null): string {
  const from = server ?? "blob:";
  const policy = [
    "default-src 'none'",
    `script-src '${READER_HASH}'`,
    `style-src 'unsafe-inline'${server ? ` ${server}` : ""}`,
    `img-src ${from} data:`,
    `font-src ${from} data:`,
    `media-src ${from}`,
    `connect-src ${server ?? "'none'"}`,
    "form-action 'none'",
  ].join("; ");
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
</head><body><script>${READER_SCRIPT}</script></body></html>`;
}
