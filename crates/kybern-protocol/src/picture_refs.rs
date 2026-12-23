//! The pictures a reply shows, as it names them: Markdown images outside code, and in ```ui blocks every quoted string
//! that ends like a picture's file name. No block code runs here, so a path a block computes is not found. Web
//! addresses and other schemes are left out: what is returned can name a file on the thread's machine.

use crate::ui_text::fence_marker;

/// What a picture's file name ends in, as clients recognise it.
const EXTENSIONS: [&str; 6] = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif"];
/// A quoted path longer than this is no path.
const MAX_REFERENCE_CHARS: usize = 4096;

/// Whether [`shown_pictures`] could find anything, cheaply: most replies show none.
pub fn may_show_pictures(markdown: &str) -> bool {
    markdown.contains("![") || markdown.contains("```ui") || markdown.contains("~~~ui")
}

/// Whether a reference ends like a picture's file name.
pub fn names_a_picture(reference: &str) -> bool {
    let bytes = reference.as_bytes();
    EXTENSIONS.iter().any(|end| bytes.len() > end.len() && bytes[bytes.len() - end.len()..].eq_ignore_ascii_case(end.as_bytes()))
}

/// The local pictures `markdown` names, in order and each once, at most `limit`.
pub fn shown_pictures(markdown: &str, limit: usize) -> Vec<String> {
    let mut found = Found { references: Vec::new(), limit };
    // The open fence: its character, its length and whether it is a ui block.
    let mut fence: Option<(u8, usize, bool)> = None;
    for line in markdown.lines() {
        if found.full() {
            break;
        }
        let marker = fence_marker(line);
        match fence {
            Some((mark, width, ui)) => {
                if marker.is_some_and(|(m, w, info)| m == mark && w >= width && info.is_empty()) {
                    fence = None;
                } else if ui {
                    found.quoted(line);
                }
            }
            None => match marker {
                Some((mark, width, info)) if !(mark == b'`' && info.contains('`')) => {
                    fence = Some((mark, width, info.split_whitespace().next() == Some("ui")));
                }
                _ => found.images(line),
            },
        }
    }
    found.references
}

struct Found {
    references: Vec<String>,
    limit: usize,
}

impl Found {
    fn full(&self) -> bool {
        self.references.len() >= self.limit
    }

    fn add(&mut self, reference: &str) {
        let reference = reference.trim();
        if !self.full() && is_local(reference) && !self.references.iter().any(|known| known == reference) {
            self.references.push(reference.to_owned());
        }
    }

    /// `![alt](destination "title")`; a destination may hold spaces and parentheses, or stand in `<…>`.
    fn images(&mut self, line: &str) {
        let mut rest = line;
        while let Some(start) = rest.find("![") {
            rest = &rest[start + 2..];
            let Some(end) = rest.find(']') else { return };
            let Some(target) = rest[end + 1..].strip_prefix('(') else { continue };
            rest = target;
            let target = target.trim_start();
            if let Some(target) = target.strip_prefix('<') {
                if let Some(end) = target.find('>') {
                    self.add(&target[..end]);
                }
            } else if let Some(end) = closing_parenthesis(target) {
                self.add(without_title(&target[..end]));
            }
        }
    }

    /// Every quoted string in a line of block code that ends like a picture.
    fn quoted(&mut self, line: &str) {
        for (at, quote) in line.char_indices().filter(|(_, c)| matches!(c, '"' | '\'' | '`')) {
            let before = &line[..at];
            if !names_a_picture(before) {
                continue;
            }
            let Some((start, _)) = before.char_indices().rev().take(MAX_REFERENCE_CHARS).find(|(_, c)| *c == quote) else { continue };
            let text = &before[start + 1..];
            if !names_a_picture(text) || (quote == '`' && text.contains("${")) {
                continue;
            }
            self.add(text);
            // As code reads it (`"C:\\shots\\a.png"`), and as markup does (`src="a&amp;b.png"`).
            if text.contains('\\') {
                self.add(&unescaped(text));
            }
            if text.contains('&') {
                self.add(&crate::ui_text::decode_entities(text));
            }
        }
    }
}

/// Where the `)` is that closes a destination: parentheses inside it come in pairs.
fn closing_parenthesis(text: &str) -> Option<usize> {
    let mut depth = 0usize;
    for (at, c) in text.char_indices() {
        match c {
            '(' => depth += 1,
            ')' if depth == 0 => return Some(at),
            ')' => depth -= 1,
            _ => {}
        }
    }
    None
}

/// A destination without the `"title"` after it.
fn without_title(destination: &str) -> &str {
    let text = destination.trim_end();
    for quote in ['"', '\''] {
        if let Some(inner) = text.strip_suffix(quote)
            && let Some(start) = inner.find(quote)
            && inner[..start].ends_with(char::is_whitespace)
        {
            return &inner[..start];
        }
    }
    text
}

fn unescaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text.chars();
    while let Some(c) = rest.next() {
        out.extend(if c == '\\' { rest.next() } else { Some(c) });
    }
    out
}

/// A path or a `file://` address; no other scheme, and no address of another host. One letter before a colon is a
/// Windows drive.
fn is_local(reference: &str) -> bool {
    if reference.is_empty() || reference.starts_with("//") {
        return false;
    }
    match reference.split_once(':') {
        Some((scheme, _)) if scheme.len() > 1 && is_scheme(scheme) => {
            scheme.eq_ignore_ascii_case("file") && reference[scheme.len()..].starts_with("://")
        }
        _ => true,
    }
}

fn is_scheme(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_alphabetic()) && text.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_images_are_found_as_they_are_written() {
        let reply = "Look:\n\n![One](shots/a.png)\n![Two](<path with spaces/b (1).png>) and ![](/abs/Booking form (2).jpg \"Title\")\n\
                     ![Home](~/c.webp) ![Url](file:///tmp/d%20e.gif) ![Drive](C:\\shots\\f.png)\n![Again](shots/a.png)\n\
                     ![Web](https://example.com/x.png) ![Data](data:image/png;base64,AAAA) ![Host](//host/share/x.png)\n\
                     ```md\n![Quoted](in-code.png)\n```\n[A link](link.png) ![Open](never";
        assert_eq!(
            shown_pictures(reply, 100),
            [
                "shots/a.png",
                "path with spaces/b (1).png",
                "/abs/Booking form (2).jpg",
                "~/c.webp",
                "file:///tmp/d%20e.gif",
                "C:\\shots\\f.png"
            ]
        );
        assert_eq!(shown_pictures(reply, 2).len(), 2);
        assert!(may_show_pictures(reply) && !may_show_pictures("Just `words` and [a link](a.png)."));
    }

    #[test]
    fn a_ui_block_gives_its_quoted_picture_paths_and_nothing_it_computes() {
        let reply = "~~~ui\n<script>\n  const shots = [{ src: 'a.png', caption: \"Don't\" }, { src: `b/${n}.png` }, `c.JPEG`]\n\
                     const dir = \"D:\\\\shots\\\\d.png\", kind = \".png\"\n</script>\n\
                     <Image src=\"e &amp; f.avif\" alt=\"not.a.picture\" /><Image src=\"https://example.com/g.png\" />\n~~~\n\
                     ````md\n```ui\n<Image src=\"quoted.png\" />\n```\n````\n```ui\n<Image src=\"cut-off.webp\"";
        assert_eq!(
            shown_pictures(reply, 100),
            ["a.png", "c.JPEG", "D:\\\\shots\\\\d.png", "D:\\shots\\d.png", "e &amp; f.avif", "e & f.avif", "cut-off.webp"]
        );
    }
}
