//! Reads inside book files: the pages of a CBZ, the documents and contents of an EPUB
//! (D130). Both are zip archives, read entry by entry and never unpacked to disk.
//! Everything here blocks: call it off the async runtime.

use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{BufReader, Read},
    path::Path,
    sync::LazyLock,
};

use anyhow::{Context, bail, ensure};
use percent_encoding::percent_decode_str;
use regex::Regex;
use roxmltree::{Document, Node, ParsingOptions};
use serde::Serialize;
use utoipa::ToSchema;
use zip::{CompressionMethod, ZipArchive};

use super::book_names::{BookFormat, natural_cmp};

/// To raise when `analyze` learns to read more: the next scan reads every book again.
pub const ANALYSIS_VERSION: i64 = 1;

/// The biggest entry read (unpacked): a page is a few MB, a zip bomb is not.
const MAX_ENTRY: u64 = 128 * 1024 * 1024;

type Archive = ZipArchive<BufReader<File>>;

/// What is read from a book once, and kept in the database.
#[derive(Debug, Default)]
pub struct BookFacts {
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub number: Option<f64>,
    pub author: Option<String>,
    pub summary: Option<String>,
    pub language: Option<String>,
    pub year: Option<i64>,
    pub right_to_left: bool,
    pub section_count: usize,
    /// `[[width, height], …]` for a CBZ, `[size, …]` for an EPUB.
    pub sections_json: String,
}

/// An entry of an EPUB's table of contents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct TocEntry {
    pub title: String,
    /// The document it points to, among the book's.
    pub section: usize,
    /// The element in that document, if any.
    pub fragment: Option<String>,
    /// 0 for a part or chapter, 1 for what's inside, and so on.
    pub depth: usize,
}

/// What a reader needs to open an EPUB.
#[derive(Debug)]
pub struct Outline {
    /// Documents in reading order, as paths in the archive.
    pub sections: Vec<String>,
    pub toc: Vec<TocEntry>,
}

fn open(path: &Path) -> anyhow::Result<Archive> {
    let file = File::open(path).context("opening the book")?;
    ZipArchive::new(BufReader::new(file)).context("not a valid zip archive")
}

/// The name of an entry; `None` for one that can't be read as text.
fn name_at(archive: &Archive, index: usize) -> Option<String> {
    Some(archive.name_for_index(index)?.ok()?.into_owned())
}

/// Reads an entry whole, up to `limit` bytes (what comes after is left out).
fn read_start(archive: &mut Archive, index: usize, limit: u64) -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    archive
        .by_index(index)?
        .take(limit)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn read(archive: &mut Archive, index: usize) -> anyhow::Result<Vec<u8>> {
    let bytes = read_start(archive, index, MAX_ENTRY + 1)?;
    ensure!(bytes.len() as u64 <= MAX_ENTRY, "an entry is too big");
    Ok(bytes)
}

fn read_text(archive: &mut Archive, name: &str) -> anyhow::Result<Option<String>> {
    let Some(index) = archive.index_for_name(name) else {
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&read(archive, index)?).into_owned();
    // The one HTML entity books use in XML files, where it isn't defined.
    Ok(Some(
        text.trim_start_matches('\u{feff}')
            .replace("&nbsp;", "&#160;"),
    ))
}

fn parse_xml(text: &str) -> anyhow::Result<Document<'_>> {
    // NCX files start with a DOCTYPE. External entities are never loaded.
    let options = ParsingOptions {
        allow_dtd: true,
        ..ParsingOptions::default()
    };
    Ok(Document::parse_with_options(text, options)?)
}

/// The first element with this name, whatever its namespace, with some text in it.
fn text_of(root: Node, name: &str) -> Option<String> {
    root.descendants()
        .filter(|n| n.tag_name().name() == name)
        .find_map(|n| non_empty(&flat_text(n)))
}

/// All the text under a node, on one line.
fn flat_text(node: Node) -> String {
    let text: String = node
        .descendants()
        .filter(|n| n.is_text())
        .filter_map(|n| n.text())
        .collect();
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn non_empty(text: &str) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// A summary as plain text: ebooks put HTML in theirs.
fn plain_summary(text: &str) -> Option<String> {
    static TAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^<>]*>").unwrap());
    let text = TAGS
        .replace_all(text, " ")
        .replace("&nbsp;", " ")
        .replace("&#160;", " ")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    non_empty(&text.chars().take(4000).collect::<String>())
}

fn year_in(text: &str) -> Option<i64> {
    let year = text.trim().get(..4)?.parse().ok()?;
    (1000..=2999).contains(&year).then_some(year)
}

/// The type an entry is served with. Scripts have none: a book's never run.
pub fn content_type(name: &str) -> &'static str {
    let extension = name.rsplit_once('.').map_or("", |(_, e)| e);
    match extension.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "css" => "text/css; charset=utf-8",
        "xhtml" | "html" | "htm" => "application/xhtml+xml",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// `path` is where the file is; `relative` what the library calls it.
pub fn analyze(path: &Path, relative: &str, format: BookFormat) -> anyhow::Result<BookFacts> {
    let mut archive = open(path)?;
    match format {
        BookFormat::Cbz => analyze_comic(&mut archive, relative),
        BookFormat::Epub => analyze_epub(&mut archive),
    }
}

// ---- CBZ ----------------------------------------------------------------------------

/// Indexes of the images, in reading order.
fn comic_pages(archive: &Archive) -> Vec<usize> {
    let mut pages: Vec<(usize, String)> = (0..archive.len())
        .filter_map(|i| Some((i, name_at(archive, i)?)))
        .filter(|(_, name)| {
            let image = matches!(
                content_type(name),
                "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "image/avif"
            );
            // macOS leaves "__MACOSX/._page.jpg" next to each page.
            let hidden = name
                .split('/')
                .any(|part| part.starts_with('.') || part == "__MACOSX");
            image && !hidden
        })
        .collect();
    pages.sort_by(|(_, a), (_, b)| natural_cmp(a, b));
    pages.into_iter().map(|(i, _)| i).collect()
}

fn analyze_comic(archive: &mut Archive, relative: &str) -> anyhow::Result<BookFacts> {
    let pages = comic_pages(archive);
    ensure!(!pages.is_empty(), "no image in this archive");
    let mut sizes = Vec::with_capacity(pages.len());
    for &page in &pages {
        // The dimensions are in the first bytes, unless a big color profile comes first.
        let start = read_start(archive, page, 64 * 1024)?;
        let size = match imagesize::blob_size(&start) {
            Ok(size) => Some(size),
            Err(_) => imagesize::blob_size(&read(archive, page)?).ok(),
        };
        // An image that can't be measured is taken for an ordinary page.
        sizes.push(size.map_or([2, 3], |s| [s.width, s.height]));
    }
    let mut facts = BookFacts {
        section_count: pages.len(),
        sections_json: serde_json::to_string(&sizes)?,
        right_to_left: relative.to_lowercase().contains("manga"),
        ..BookFacts::default()
    };
    let info = (0..archive.len()).find_map(|i| {
        let name = name_at(archive, i)?;
        let file = name.rsplit('/').next()?;
        file.eq_ignore_ascii_case("ComicInfo.xml").then_some(name)
    });
    if let Some(name) = info
        && let Some(text) = read_text(archive, &name)?
        // A damaged description doesn't make the comic unreadable.
        && let Ok(doc) = parse_xml(&text)
    {
        let root = doc.root();
        facts.subtitle = text_of(root, "Title");
        facts.number = text_of(root, "Number").and_then(|n| n.replace(',', ".").parse().ok());
        facts.author = text_of(root, "Writer");
        facts.summary = text_of(root, "Summary").and_then(|s| plain_summary(&s));
        facts.language = text_of(root, "LanguageISO");
        facts.year = text_of(root, "Year").and_then(|y| year_in(&y));
        match text_of(root, "Manga").as_deref() {
            Some("YesAndRightToLeft" | "Yes") => facts.right_to_left = true,
            Some("No") => facts.right_to_left = false,
            _ => {}
        }
    }
    Ok(facts)
}

/// Page `n` of a CBZ (from 0): its content type and bytes.
pub fn comic_page(path: &Path, n: usize) -> anyhow::Result<Option<(&'static str, Vec<u8>)>> {
    let mut archive = open(path)?;
    let Some(&index) = comic_pages(&archive).get(n) else {
        return Ok(None);
    };
    let kind = content_type(&name_at(&archive, index).unwrap_or_default());
    Ok(Some((kind, read(&mut archive, index)?)))
}

// ---- Offline ------------------------------------------------------------------------

/// Where a file is in the archive: enough for a phone to take it out of its copy without
/// knowing zip archives (D132).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct PackedFile {
    /// Its path in the archive.
    pub path: String,
    /// The name to give it on disk: a number and an extension, never the archive's own.
    pub name: String,
    /// Its first byte in the archive.
    pub start: u64,
    /// The bytes it takes there.
    pub packed: u64,
    pub size: u64,
    /// Compressed with "deflate"; stored as it is otherwise.
    pub deflated: bool,
}

/// The pages of a CBZ in reading order, or everything in an EPUB.
pub fn packed_files(path: &Path, format: BookFormat) -> anyhow::Result<Vec<PackedFile>> {
    let mut archive = open(path)?;
    let indexes = match format {
        BookFormat::Cbz => comic_pages(&archive),
        BookFormat::Epub => (0..archive.len()).collect(),
    };
    let mut files = Vec::with_capacity(indexes.len());
    for index in indexes {
        let Some(path) = name_at(&archive, index) else {
            continue;
        };
        let entry = archive.by_index_raw(index)?;
        // A video in an ebook, say: the reader shows none.
        let too_big = entry.size().max(entry.compressed_size()) > MAX_ENTRY;
        if format == BookFormat::Epub && (entry.is_dir() || too_big) {
            continue;
        }
        ensure!(!too_big, "a page is too big");
        let deflated = match entry.compression() {
            CompressionMethod::Stored => false,
            CompressionMethod::Deflated => true,
            other => bail!("compressed with {other}, which phones don't read"),
        };
        let extension: String = path
            .rsplit_once('.')
            .map(|(_, e)| e.to_ascii_lowercase())
            .filter(|e| (1..=5).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric()))
            .map(|e| format!(".{e}"))
            .unwrap_or_default();
        files.push(PackedFile {
            name: format!("{}{extension}", files.len()),
            start: entry.data_start().context("no data")?,
            packed: entry.compressed_size(),
            size: entry.size(),
            deflated,
            path,
        });
    }
    Ok(files)
}

// ---- EPUB ---------------------------------------------------------------------------

struct Item {
    id: String,
    /// Path in the archive.
    path: String,
    media_type: String,
    properties: String,
}

/// The package file: what the book is made of.
struct Package {
    text: String,
    items: Vec<Item>,
    /// Ids of the documents, in reading order.
    spine: Vec<String>,
    /// Id of the EPUB 2 table of contents.
    ncx: Option<String>,
}

/// The path in the archive of a link found in `from`, and its fragment.
fn resolve(from: &str, href: &str) -> (String, Option<String>) {
    let (href, fragment) = match href.split_once('#') {
        Some((href, fragment)) => (href, non_empty(&decode(fragment))),
        None => (href, None),
    };
    if href.is_empty() {
        return (from.to_owned(), fragment);
    }
    let href = decode(href);
    let mut parts: Vec<&str> = match from.rsplit_once('/') {
        Some((folder, _)) if !href.starts_with('/') => folder.split('/').collect(),
        _ => Vec::new(),
    };
    for part in href.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    (parts.join("/"), fragment)
}

fn decode(text: &str) -> String {
    percent_decode_str(text).decode_utf8_lossy().into_owned()
}

fn package(archive: &mut Archive) -> anyhow::Result<Package> {
    let container =
        read_text(archive, "META-INF/container.xml")?.context("no META-INF/container.xml")?;
    let opf = parse_xml(&container)?
        .descendants()
        .find_map(|n| n.attribute("full-path").map(str::to_owned))
        .context("container.xml names no package")?;
    let text = read_text(archive, &opf)?.context("the package file is missing")?;
    let doc = parse_xml(&text).context("reading the package file")?;
    let named = |name: &'static str| {
        doc.descendants()
            .filter(move |n| n.tag_name().name() == name)
    };
    let items = named("item")
        .filter_map(|n| {
            Some(Item {
                id: n.attribute("id")?.to_owned(),
                path: resolve(&opf, n.attribute("href")?).0,
                media_type: n.attribute("media-type").unwrap_or_default().to_owned(),
                properties: n.attribute("properties").unwrap_or_default().to_owned(),
            })
        })
        .collect();
    let spine = named("itemref")
        .filter_map(|n| n.attribute("idref").map(str::to_owned))
        .collect();
    let ncx = named("spine")
        .find_map(|n| n.attribute("toc"))
        .map(str::to_owned);
    drop(doc);
    Ok(Package {
        text,
        items,
        spine,
        ncx,
    })
}

impl Package {
    fn item(&self, id: &str) -> Option<&Item> {
        self.items.iter().find(|i| i.id == id)
    }

    /// The documents to read, in order, that are in the archive.
    fn sections(&self, archive: &Archive) -> Vec<String> {
        self.spine
            .iter()
            .filter_map(|id| self.item(id))
            .filter(|item| {
                item.media_type.contains("html")
                    || content_type(&item.path) == "application/xhtml+xml"
            })
            .filter(|item| archive.index_for_name(&item.path).is_some())
            .map(|item| item.path.clone())
            .collect()
    }
}

fn analyze_epub(archive: &mut Archive) -> anyhow::Result<BookFacts> {
    let package = package(archive)?;
    let sections = package.sections(archive);
    ensure!(!sections.is_empty(), "no readable document in this book");
    if is_protected(archive, &sections)? {
        bail!("protected by DRM");
    }
    let mut sizes = Vec::with_capacity(sections.len());
    for name in &sections {
        let index = archive.index_for_name(name).context("missing document")?;
        // At least 1: an empty document still counts as a step.
        sizes.push(archive.by_index(index)?.size().max(1));
    }
    let doc = parse_xml(&package.text)?;
    let metadata = doc
        .descendants()
        .find(|n| n.tag_name().name() == "metadata")
        .context("no metadata")?;
    let authors: Vec<String> = metadata
        .descendants()
        .filter(|n| n.tag_name().name() == "creator")
        .filter_map(|n| non_empty(&flat_text(n)))
        .collect();
    // Calibre's, else EPUB 3's own.
    let number = metadata
        .descendants()
        .find(|n| n.attribute("name") == Some("calibre:series_index"))
        .and_then(|n| n.attribute("content").map(str::to_owned))
        .or_else(|| {
            metadata
                .descendants()
                .find(|n| n.attribute("property") == Some("group-position"))
                .map(flat_text)
        })
        .and_then(|n| n.trim().parse().ok());
    Ok(BookFacts {
        title: text_of(metadata, "title"),
        subtitle: None,
        number,
        author: non_empty(&authors.join(", ")),
        summary: text_of(metadata, "description").and_then(|s| plain_summary(&s)),
        language: text_of(metadata, "language"),
        year: text_of(metadata, "date").and_then(|d| year_in(&d)),
        right_to_left: doc
            .descendants()
            .any(|n| n.attribute("page-progression-direction") == Some("rtl")),
        section_count: sections.len(),
        sections_json: serde_json::to_string(&sizes)?,
    })
}

/// Whether the text itself is encrypted. Fonts alone often are, in books without DRM.
fn is_protected(archive: &mut Archive, sections: &[String]) -> anyhow::Result<bool> {
    let Some(text) = read_text(archive, "META-INF/encryption.xml")? else {
        return Ok(false);
    };
    let Ok(doc) = parse_xml(&text) else {
        return Ok(false);
    };
    let encrypted: HashSet<String> = doc
        .descendants()
        .filter(|n| n.tag_name().name() == "CipherReference")
        .filter_map(|n| n.attribute("URI").map(decode))
        .collect();
    Ok(sections.iter().any(|s| encrypted.contains(s)))
}

pub fn epub_outline(path: &Path) -> anyhow::Result<Outline> {
    let mut archive = open(path)?;
    let package = package(&mut archive)?;
    let sections = package.sections(&archive);
    let positions: HashMap<&str, usize> = sections
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), i))
        .collect();
    // EPUB 3's navigation document, else EPUB 2's NCX. Without either, or damaged, the
    // book reads all the same.
    let nav = package
        .items
        .iter()
        .find(|i| i.properties.split_whitespace().any(|p| p == "nav"));
    let mut toc = Vec::new();
    if let Some(nav) = nav
        && let Some(text) = read_text(&mut archive, &nav.path)?
        && let Ok(doc) = parse_xml(&text)
    {
        let list = doc
            .descendants()
            .filter(|n| n.tag_name().name() == "nav")
            .find(|n| {
                n.attributes()
                    .any(|a| a.name() == "type" && a.value() == "toc")
            })
            .or_else(|| doc.descendants().find(|n| n.tag_name().name() == "nav"));
        if let Some(list) = list {
            nav_entries(list, &nav.path, 0, &positions, &mut toc);
        }
    }
    if toc.is_empty() {
        let ncx = package
            .ncx
            .as_deref()
            .and_then(|id| package.item(id))
            .or_else(|| {
                package
                    .items
                    .iter()
                    .find(|i| i.media_type == "application/x-dtbncx+xml")
            });
        if let Some(ncx) = ncx
            && let Some(text) = read_text(&mut archive, &ncx.path)?
            && let Ok(doc) = parse_xml(&text)
            && let Some(map) = doc.descendants().find(|n| n.tag_name().name() == "navMap")
        {
            ncx_entries(map, &ncx.path, 0, &positions, &mut toc);
        }
    }
    Ok(Outline { sections, toc })
}

fn entry(
    title: String,
    href: &str,
    from: &str,
    depth: usize,
    positions: &HashMap<&str, usize>,
) -> Option<TocEntry> {
    let (path, fragment) = resolve(from, href);
    Some(TocEntry {
        title: non_empty(&title)?,
        section: *positions.get(path.as_str())?,
        fragment,
        depth,
    })
}

/// Deeper than any table of contents: nesting is the file's, so it's bounded.
const MAX_DEPTH: usize = 8;

/// `<li><a href>Title</a><ol>…</ol></li>`
fn nav_entries(
    node: Node,
    from: &str,
    depth: usize,
    positions: &HashMap<&str, usize>,
    out: &mut Vec<TocEntry>,
) {
    if depth > MAX_DEPTH {
        return;
    }
    let lists = node.children().filter(|n| n.tag_name().name() == "ol");
    for li in lists
        .flat_map(|ol| ol.children())
        .filter(|n| n.tag_name().name() == "li")
    {
        if let Some(a) = li.children().find(|n| n.tag_name().name() == "a")
            && let Some(href) = a.attribute("href")
        {
            out.extend(entry(flat_text(a), href, from, depth, positions));
        }
        nav_entries(li, from, depth + 1, positions, out);
    }
}

/// `<navPoint><navLabel><text>Title</text></navLabel><content src/>…</navPoint>`
fn ncx_entries(
    node: Node,
    from: &str,
    depth: usize,
    positions: &HashMap<&str, usize>,
    out: &mut Vec<TocEntry>,
) {
    if depth > MAX_DEPTH {
        return;
    }
    for point in node
        .children()
        .filter(|n| n.tag_name().name() == "navPoint")
    {
        let child = |name| point.children().find(|n| n.tag_name().name() == name);
        if let (Some(label), Some(content)) = (child("navLabel"), child("content"))
            && let Some(src) = content.attribute("src")
        {
            out.extend(entry(flat_text(label), src, from, depth, positions));
        }
        ncx_entries(point, from, depth + 1, positions, out);
    }
}

/// A file of an EPUB (document, image, style, font), by its path in the archive.
pub fn epub_file(path: &Path, name: &str) -> anyhow::Result<Option<Vec<u8>>> {
    let mut archive = open(path)?;
    match archive.index_for_name(name) {
        Some(index) => Ok(Some(read(&mut archive, index)?)),
        None => Ok(None),
    }
}

/// The cover, as stored: the first page of a CBZ, the image an EPUB declares.
pub fn cover(path: &Path, format: BookFormat) -> anyhow::Result<Option<Vec<u8>>> {
    if format == BookFormat::Cbz {
        return Ok(comic_page(path, 0)?.map(|(_, bytes)| bytes));
    }
    let mut archive = open(path)?;
    let package = package(&mut archive)?;
    let declared = parse_xml(&package.text)?
        .descendants()
        .find(|n| n.tag_name().name() == "meta" && n.attribute("name") == Some("cover"))
        .and_then(|n| n.attribute("content").map(str::to_owned));
    let images = || {
        package
            .items
            .iter()
            .filter(|i| i.media_type.starts_with("image/") && !i.media_type.contains("svg"))
    };
    let item = images()
        .find(|i| i.properties.split_whitespace().any(|p| p == "cover-image"))
        // Some books give the file's name instead of its id.
        .or_else(|| {
            let declared = declared.as_deref()?;
            images().find(|i| i.id == declared || i.path.ends_with(declared))
        })
        .or_else(|| {
            images().find(|i| {
                i.id.to_lowercase().contains("cover") || i.path.to_lowercase().contains("cover")
            })
        });
    match item.and_then(|i| archive.index_for_name(&i.path)) {
        Some(index) => Ok(Some(read(&mut archive, index)?)),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_resolve_inside_the_archive() {
        let resolved = |from, href| {
            let (path, fragment) = resolve(from, href);
            (path, fragment.unwrap_or_default())
        };
        let pair = |a: &str, b: &str| (a.to_owned(), b.to_owned());
        assert_eq!(
            resolved("OEBPS/nav.xhtml", "text/ch1.xhtml#s2"),
            pair("OEBPS/text/ch1.xhtml", "s2")
        );
        assert_eq!(
            resolved("OEBPS/toc/nav.xhtml", "../ch%201.xhtml"),
            pair("OEBPS/ch 1.xhtml", "")
        );
        assert_eq!(resolved("nav.xhtml", "#top"), pair("nav.xhtml", "top"));
        assert_eq!(
            resolved("a.opf", "../../../etc/passwd"),
            pair("etc/passwd", "")
        );
    }

    #[test]
    fn summaries_lose_their_markup() {
        assert_eq!(
            plain_summary("<p>Un  <b>désert</b>&nbsp;&amp; du sable</p>").as_deref(),
            Some("Un désert & du sable")
        );
        assert_eq!(plain_summary("<p> </p>"), None);
    }

    #[test]
    fn scripts_are_never_served_as_such() {
        assert_eq!(content_type("OEBPS/app.js"), "application/octet-stream");
        assert_eq!(content_type("page.JPG"), "image/jpeg");
    }
}
