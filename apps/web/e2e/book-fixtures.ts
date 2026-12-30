import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";

/** A zip file with its entries as they are (no compression). */
function zip(entries: [string, Buffer | string][]): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content);
    const path = Buffer.from(name);
    // What both headers share, from the version needed to the extra field's length.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2); // UTF-8 names
    common.writeUInt16LE(0x21, 8); // 1980-01-01
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    files.push(Buffer.from("PK\x03\x04"), common, path, data);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(offset, 10);
    directory.push(Buffer.from("PK\x01\x02\x14\x00"), common, place, path);
    offset += 30 + path.length + data.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}

/** A plain picture, in the color given. */
const picture = (color: string, size = "600x900") =>
  execFileSync("ffmpeg", [
    ...["-loglevel", "error", "-f", "lavfi", "-i", `color=${color}:size=${size}`],
    ...["-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"],
  ]);

const chapter = (title: string, body: string) =>
  `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="fr"><head><title/>
<link rel="stylesheet" type="text/css" href="../style.css"/>
<script>parent.document.title = "piraté"; document.title = "piraté";</script></head>
<body><h1>${title}</h1>${body}</body></html>`;

const paragraphs = (count: number) =>
  Array.from(
    { length: count },
    (_, i) =>
      `<p>Paragraphe ${i + 1}. La nuit tombait sur la ville et les lampes s'allumaient une à une le long des quais, pendant que les derniers passants pressaient le pas sous la pluie fine de novembre.</p>`,
  ).join("");

/** A manga in two volumes and a novel (D130). */
export function writeBooks(folder: string) {
  const write = (path: string, data: Buffer) => {
    const file = join(folder, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  const page = picture("navy");
  // A cover, two pages, a double page, two pages.
  write(
    "Mangas/Akira/Akira T01.cbz",
    zip([
      ["01.png", picture("maroon")],
      ["02.png", page],
      ["03.png", page],
      ["04.png", picture("teal", "1200x900")],
      ["05.png", page],
      ["06.png", page],
    ]),
  );
  write("Mangas/Akira/Akira T02.cbz", zip([["01.png", picture("olive")]]));
  write(
    "Jules Verne/Le Phare/Le Phare.epub",
    zip([
      ["mimetype", "application/epub+zip"],
      [
        "META-INF/container.xml",
        `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
      ],
      [
        "OEBPS/book.opf",
        `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Le Phare</dc:title><dc:creator>Jules Verne</dc:creator><dc:language>fr</dc:language></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/><item id="css" href="style.css" media-type="text/css"/><item id="a" href="text/one.xhtml" media-type="application/xhtml+xml"/><item id="b" href="text/two.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      ],
      [
        "OEBPS/nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="text/one.xhtml">Le départ</a></li><li><a href="text/two.xhtml">Le retour</a></li></ol></nav></body></html>`,
      ],
      ["OEBPS/style.css", "h1 { letter-spacing: 7px; }"],
      ["OEBPS/cover.png", picture("darkgreen")],
      [
        "OEBPS/text/one.xhtml",
        chapter(
          "Le départ",
          `<p><a href="two.xhtml#note">Voir la note</a></p><p><img src="../cover.png" alt="Le phare"/></p>${paragraphs(40)}`,
        ),
      ],
      [
        "OEBPS/text/two.xhtml",
        chapter("Le retour", `${paragraphs(40)}<p id="note">La note.</p>${paragraphs(80)}`),
      ],
    ]),
  );
}
