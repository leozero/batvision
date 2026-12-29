//! What a book's path says: its format, title and volume number, and which books go
//! together (D130). Pure functions, as `naming` for videos.

use std::{
    cmp::Ordering,
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};

use regex::Regex;

use super::naming::is_hidden;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BookFormat {
    Cbz,
    Epub,
}

impl BookFormat {
    pub fn of(path: &Path) -> Option<Self> {
        let extension = path.extension()?.to_str()?.to_ascii_lowercase();
        match extension.as_str() {
            "cbz" => Some(Self::Cbz),
            "epub" => Some(Self::Epub),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cbz => "cbz",
            Self::Epub => "epub",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DetectedBook {
    /// Relative to the library folder.
    pub file: PathBuf,
    pub format: BookFormat,
    pub title: String,
    pub number: Option<f64>,
}

/// Books that go together: those of one folder, when it holds several.
#[derive(Debug, Clone, PartialEq)]
pub struct DetectedGroup {
    /// The folder (relative to the library) and its title; `None` for books on their own.
    pub series: Option<(PathBuf, String)>,
    pub books: Vec<DetectedBook>,
}

/// Whether a file under a books library should be ignored (hidden, not a book).
pub fn should_ignore(relative: &Path) -> bool {
    BookFormat::of(relative).is_none()
        || relative
            .components()
            .any(|c| matches!(c, Component::Normal(part) if is_hidden(&part.to_string_lossy())))
}

/// `(Miura)`, `[Digital-1920]`, `{edition}`: credits and release details, never the title.
static BRACKETS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\([^()]*\)|\[[^\[\]]*\]|\{[^{}]*\}").unwrap());

/// `T28`, `Tome #083`, `Vol. 3`, `v03`.
static VOLUME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[^\p{L}\p{N}])(?:tome|volume|vol|livre|book|t|v)[\s.\-]*#?\s*(\d{1,4}(?:[.,]\d{1,2})?)\b")
        .unwrap()
});

/// `Chapitre 12`, `Ch. 10.5`, `Issue 4`, `#7`, `n°2`.
static CHAPTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[^\p{L}\p{N}])(?:(?:chapitre|chapter|chap|ch|issue|c)[\s.\-]*#?|#|n°)\s*(\d{1,4}(?:[.,]\d{1,2})?)\b")
        .unwrap()
});

/// A number on its own: `Naruto 05`.
static BARE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|\s)(\d{1,4}(?:[.,]\d{1,2})?)(?:\s|$)").unwrap());

/// The name with separators as spaces and without what's in brackets.
fn clean(raw: &str) -> String {
    let mut text = raw.replace('_', " ");
    // Nested brackets take a pass each.
    loop {
        let next = BRACKETS.replace_all(&text, " ").into_owned();
        if next == text {
            break;
        }
        text = next;
    }
    if !text.trim().contains(' ') {
        // "Berserk.T28.FR": dots stand for spaces, but the one of "10.5" doesn't.
        let chars: Vec<char> = text.chars().collect();
        let digit = |i: Option<usize>| {
            i.and_then(|i| chars.get(i))
                .is_some_and(char::is_ascii_digit)
        };
        text = (0..chars.len())
            .map(|i| match chars[i] {
                '.' if !(digit(i.checked_sub(1)) && digit(Some(i + 1))) => ' ',
                c => c,
            })
            .collect();
    }
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    trim(&text).to_owned()
}

fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || "-–_.,#:+".contains(c))
}

fn number(text: &str) -> Option<f64> {
    text.replace(',', ".").parse().ok()
}

/// A folder's name as a title: `Berserk (01-41+) (Miura) (2004)` is `Berserk`.
pub fn folder_title(raw: &str) -> String {
    let title = clean(raw);
    if title.is_empty() {
        raw.trim().to_owned()
    } else {
        title
    }
}

/// Title and volume number of a file name (without its extension). Only comics are
/// numbered by a bare number: `1984.epub` is a title.
pub fn parse_book_name(stem: &str, format: BookFormat) -> (String, Option<f64>) {
    let text = clean(stem);
    if text.is_empty() {
        return (stem.trim().to_owned(), None);
    }
    let marked = VOLUME
        .captures(&text)
        .or_else(|| CHAPTER.captures(&text))
        .map(|c| (c.get(0).unwrap().start(), number(&c[1])));
    let found = marked.or_else(|| {
        if format != BookFormat::Cbz {
            return None;
        }
        // The last one that isn't a year: "Spider-Man 2099 003".
        let mut last = None;
        let mut from = 0;
        while let Some(c) = BARE.captures_at(&text, from) {
            let digits = c.get(1).unwrap();
            // The space after may be the one before the next number.
            from = digits.end();
            let year = digits.as_str().len() == 4
                && (digits.as_str().starts_with("19") || digits.as_str().starts_with("20"));
            if !year {
                last = Some((digits.start(), number(digits.as_str())));
            }
        }
        last
    });
    match found {
        Some((start, number)) => {
            let title = trim(&text[..start]);
            let title = if title.is_empty() { &text } else { title };
            (title.to_owned(), number)
        }
        None => (text, None),
    }
}

/// Groups the files of a library: the books of a folder that holds several are a series.
/// A book alone in its folder (Calibre's `Author/Title/Title.epub`) or at the library's
/// root is on its own.
pub fn detect_books(files: impl IntoIterator<Item = PathBuf>) -> Vec<DetectedGroup> {
    let mut folders: BTreeMap<PathBuf, Vec<DetectedBook>> = BTreeMap::new();
    for file in files {
        let Some(format) = BookFormat::of(&file) else {
            continue;
        };
        let stem = file.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let (title, number) = parse_book_name(stem, format);
        let folder = file.parent().map(Path::to_path_buf).unwrap_or_default();
        folders.entry(folder).or_default().push(DetectedBook {
            file,
            format,
            title,
            number,
        });
    }
    folders
        .into_iter()
        .map(|(folder, mut books)| {
            books.sort_by(|a, b| natural_cmp(&a.file.to_string_lossy(), &b.file.to_string_lossy()));
            let series = (books.len() > 1)
                .then(|| {
                    folder
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(folder_title)
                })
                .flatten()
                .map(|title| (folder, title));
            DetectedGroup { series, books }
        })
        .collect()
}

/// Orders names the way people number them: `page2` before `page10`, whatever the case.
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    fn next(chars: &mut std::iter::Peekable<std::str::Chars>) -> Option<(bool, String)> {
        let digits = chars.peek()?.is_ascii_digit();
        let mut run = String::new();
        while let Some(c) = chars.next_if(|c| c.is_ascii_digit() == digits) {
            run.extend(c.to_lowercase());
        }
        Some((digits, run))
    }
    let (mut left, mut right) = (a.chars().peekable(), b.chars().peekable());
    loop {
        let order = match (next(&mut left), next(&mut right)) {
            (None, None) => return a.cmp(b),
            (None, _) => Ordering::Less,
            (_, None) => Ordering::Greater,
            (Some((true, x)), Some((true, y))) => {
                // Compared as text once the zeros are gone: no number is too long.
                let (x, y) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
                x.len().cmp(&y.len()).then_with(|| x.cmp(y))
            }
            (Some((_, x)), Some((_, y))) => x.cmp(&y),
        };
        if order != Ordering::Equal {
            return order;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cbz(stem: &str) -> (String, Option<f64>) {
        parse_book_name(stem, BookFormat::Cbz)
    }

    #[test]
    fn volumes_from_real_release_names() {
        assert_eq!(
            cbz("Berserk T28 (Miura) (2008) [Digital-1920] [Manga FR] (PRiNTER-PapriKa+)"),
            ("Berserk".into(), Some(28.0))
        );
        let (_, number) = cbz("Compressed_One_Piece_Team_Chromatique_Tome_#083_Ultimate_Edition");
        assert_eq!(number, Some(83.0));
        assert_eq!(cbz("Naruto v03 c012"), ("Naruto".into(), Some(3.0)));
        assert_eq!(cbz("Blacksad.T02.FR"), ("Blacksad".into(), Some(2.0)));
        assert_eq!(
            cbz("One Punch Man Vol. 7"),
            ("One Punch Man".into(), Some(7.0))
        );
        assert_eq!(cbz("Saga #12"), ("Saga".into(), Some(12.0)));
        assert_eq!(
            cbz("Vinland Saga Ch.10.5"),
            ("Vinland Saga".into(), Some(10.5))
        );
    }

    #[test]
    fn bare_numbers_only_count_for_comics() {
        assert_eq!(cbz("Naruto 05"), ("Naruto".into(), Some(5.0)));
        assert_eq!(
            cbz("Spider-Man 2099 003"),
            ("Spider-Man 2099".into(), Some(3.0))
        );
        assert_eq!(cbz("Akira 1988"), ("Akira 1988".into(), None));
        assert_eq!(cbz("012"), ("012".into(), Some(12.0)));
        let epub = |stem| parse_book_name(stem, BookFormat::Epub);
        assert_eq!(epub("1984"), ("1984".into(), None));
        assert_eq!(epub("Fondation - Tome 2"), ("Fondation".into(), Some(2.0)));
    }

    #[test]
    fn words_ending_in_a_marker_are_not_volumes() {
        assert_eq!(cbz("Planet 9"), ("Planet".into(), Some(9.0)));
        assert_eq!(
            parse_book_name("Fahrenheit 451", BookFormat::Epub),
            ("Fahrenheit 451".into(), None)
        );
    }

    #[test]
    fn folder_titles_lose_their_credits() {
        let berserk = "Berserk (01-41+) (Miura) (2004) [Digital-1920] (PRiNTER-PapriKa+)";
        assert_eq!(folder_title(berserk), "Berserk");
        assert_eq!(folder_title("One Piece (Oda)"), "One Piece");
        assert_eq!(folder_title("(Oda)"), "(Oda)", "never empty");
    }

    #[test]
    fn a_folder_with_several_books_is_a_series() {
        let groups = detect_books(
            [
                "One Piece (Oda)/One Piece T10.cbz",
                "One Piece (Oda)/One Piece T2.cbz",
                "Frank Herbert/Dune (12)/Dune - Frank Herbert.epub",
                "Akira.cbz",
                "Watchmen.cbz",
                "notes.txt",
            ]
            .map(PathBuf::from),
        );
        let series: Vec<_> = groups.iter().filter(|g| g.series.is_some()).collect();
        assert_eq!(series.len(), 1);
        assert_eq!(series[0].series.as_ref().unwrap().1, "One Piece");
        let numbers: Vec<_> = series[0].books.iter().map(|b| b.number).collect();
        assert_eq!(numbers, [Some(2.0), Some(10.0)]);
        let alone: usize = groups
            .iter()
            .filter(|g| g.series.is_none())
            .map(|g| g.books.len())
            .sum();
        assert_eq!(alone, 3);
    }

    #[test]
    fn hidden_files_and_other_formats_are_ignored() {
        assert!(!should_ignore(Path::new("A/b.CBZ")));
        assert!(!should_ignore(Path::new("b.epub")));
        assert!(should_ignore(Path::new("A/._b.cbz")));
        assert!(should_ignore(Path::new("@eaDir/b.cbz")));
        assert!(should_ignore(Path::new("A/b.cbr")));
    }

    #[test]
    fn natural_order() {
        let mut names = ["p10.jpg", "P2.jpg", "p1.jpg", "p002.jpg", "p1-2.jpg"];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(
            names,
            ["p1-2.jpg", "p1.jpg", "P2.jpg", "p002.jpg", "p10.jpg"]
        );
    }
}
