//! Replies as text for people where nothing can run a Kybern UI block (the store's previews and search snippets, a
//! hand-off note, the CLI): each top-level ```ui fence becomes the words written in it. No block code runs: headings,
//! labels, literal text and literal options are kept, scripts and computed expressions are left out, and a block with
//! no words of its own reads "Interactive reply". Clients that run the block have the full text (`uiPlainText`).
//! What a provider receives as history never goes through here.

use std::borrow::Cow;

use serde_json::Value;

/// The reader's answer to a Kybern UI block: a mention whose name is the label they saw.
pub const REPLY_MENTION_PREFIX: &str = "kybern://reply/";

/// A block without readable words.
pub const UI_BLOCK_FALLBACK: &str = "Interactive reply";

const MAX_LINES: usize = 60;
const MAX_CHARS: usize = 4000;

/// `markdown` with each ```ui fence as readable text. Text without one is returned as it is.
pub fn readable_reply(markdown: &str) -> Cow<'_, str> {
    if !markdown.contains("```ui") && !markdown.contains("~~~ui") {
        return Cow::Borrowed(markdown);
    }
    let mut stream = ReplyStream::default();
    let mut out = stream.push(markdown);
    out.push_str(&stream.finish());
    Cow::Owned(out)
}

/// `readable_reply` for a reply that streams: text passes through as it comes, a ui fence is held until it closes.
#[derive(Default)]
pub struct ReplyStream {
    line: String,
    /// Bytes of `line` already passed on.
    shown: usize,
    fence: Option<Fence>,
}

struct Fence {
    mark: u8,
    width: usize,
    /// The body of a ui fence; `None` for any other language, which passes through.
    ui: Option<String>,
}

impl ReplyStream {
    pub fn push(&mut self, delta: &str) -> String {
        let mut out = String::new();
        for piece in delta.split_inclusive('\n') {
            self.line.push_str(piece);
            if self.line.ends_with('\n') {
                self.end_line(&mut out);
            } else if !self.in_ui() && !may_open_fence(&self.line) {
                out.push_str(&self.line[self.shown..]);
                self.shown = self.line.len();
            }
        }
        out
    }

    /// The message ended (or something else is about to be printed): what is still held.
    pub fn finish(&mut self) -> String {
        let mut out = String::new();
        if !self.line.is_empty() {
            self.end_line(&mut out);
        }
        if let Some(Fence { ui: Some(body), .. }) = self.fence.take() {
            out.push_str(&ui_block_text(&body));
        }
        out
    }

    fn in_ui(&self) -> bool {
        self.fence.as_ref().is_some_and(|fence| fence.ui.is_some())
    }

    fn end_line(&mut self, out: &mut String) {
        let line = std::mem::take(&mut self.line);
        let shown = std::mem::take(&mut self.shown);
        let marker = fence_marker(&line);
        match &mut self.fence {
            Some(fence) => {
                let closes = marker.is_some_and(|(mark, width, info)| mark == fence.mark && width >= fence.width && info.is_empty());
                match &mut fence.ui {
                    Some(body) if closes => {
                        out.push_str(&ui_block_text(body));
                        if line.ends_with('\n') {
                            out.push('\n');
                        }
                    }
                    Some(body) => body.push_str(&line),
                    None => out.push_str(&line[shown..]),
                }
                if closes {
                    self.fence = None;
                }
            }
            None => {
                let mut ui = false;
                if let Some((mark, width, info)) = marker
                    && !(mark == b'`' && info.contains('`'))
                {
                    ui = info.split_whitespace().next() == Some("ui");
                    self.fence = Some(Fence { mark, width, ui: ui.then(String::new) });
                }
                if !ui {
                    out.push_str(&line[shown..]);
                }
            }
        }
    }
}

/// A code fence line: its character, length and info string.
pub(crate) fn fence_marker(line: &str) -> Option<(u8, usize, &str)> {
    let rest = line.trim_start_matches(' ');
    let mark = *rest.as_bytes().first()?;
    if line.len() - rest.len() > 3 || !matches!(mark, b'`' | b'~') {
        return None;
    }
    let width = rest.bytes().take_while(|&byte| byte == mark).count();
    (width >= 3).then(|| (mark, width, rest[width..].trim()))
}

/// Whether an unfinished line can still turn out to be a fence.
fn may_open_fence(line: &str) -> bool {
    let rest = line.trim_start_matches(' ');
    if line.len() - rest.len() > 3 {
        return false;
    }
    match rest.as_bytes().first() {
        None => true,
        Some(&mark @ (b'`' | b'~')) => {
            let width = rest.bytes().take_while(|&byte| byte == mark).count();
            width >= 3 || width == rest.len()
        }
        Some(_) => false,
    }
}

/// The words written in a block's source, one part per line, or [`UI_BLOCK_FALLBACK`].
pub fn ui_block_text(source: &str) -> String {
    let mut text = BlockText::default();
    text.read(source);
    text.flush();
    if text.lines.is_empty() { UI_BLOCK_FALLBACK.to_owned() } else { text.lines.join("\n") }
}

#[derive(Default)]
struct BlockText {
    lines: Vec<String>,
    line: String,
    chars: usize,
    /// The elements around this point whose content is not printed: a `Button` (a control's name says nothing where it
    /// cannot be pressed) and a `QrCode` (what it encodes may be a sign-in secret).
    muted: Vec<String>,
}

impl BlockText {
    fn full(&self) -> bool {
        self.lines.len() >= MAX_LINES || self.chars >= MAX_CHARS
    }

    fn flush(&mut self) {
        let line = std::mem::take(&mut self.line).split_whitespace().collect::<Vec<_>>().join(" ");
        if !line.chars().any(char::is_alphanumeric) || self.full() {
            return;
        }
        let line: String = line.chars().take(MAX_CHARS - self.chars).collect();
        self.chars += line.chars().count();
        self.lines.push(line);
    }

    fn part(&mut self, text: &str) {
        self.flush();
        self.line.push_str(text);
        self.flush();
    }

    fn read(&mut self, source: &str) {
        let mut at = 0;
        while at < source.len() && !self.full() {
            let rest = &source[at..];
            if rest == "<" {
                // Cut before the tag's name.
                return;
            } else if rest.starts_with("<script") {
                let Some(end) = rest.find("</script>") else { return };
                at += end + "</script>".len();
            } else if rest.starts_with("</") {
                let Some(end) = rest.find('>') else { return };
                self.close(rest[2..end].trim());
                at += end + 1;
            } else if rest.starts_with("<>") {
                at += 2;
            } else if rest.starts_with('<') && rest[1..].starts_with(|c: char| c.is_ascii_alphabetic()) {
                let Some(tag) = Tag::read(rest) else { return };
                at += tag.len;
                self.open(&tag);
            } else if rest.starts_with('{') {
                let Some(end) = expression_end(rest) else { return };
                if self.muted.is_empty() {
                    match literal(&rest[1..end]) {
                        Some(value) => self.line.push_str(&words(&value)),
                        // A computed value inside a sentence.
                        None if !rest[1..end].trim_start().starts_with("/*") && !self.line.trim().is_empty() => self.line.push('…'),
                        None => {}
                    }
                }
                at += end + 1;
            } else {
                let end = rest.char_indices().skip(1).find(|(_, c)| matches!(c, '<' | '{')).map_or(rest.len(), |(end, _)| end);
                if self.muted.is_empty() {
                    self.line.push_str(&decode_entities(&rest[..end]));
                }
                at += end;
            }
        }
    }

    fn open(&mut self, tag: &Tag) {
        let name = catalog_name(tag.name);
        if self.muted.is_empty() && name == "QrCode" {
            self.part(&tag.first(&["label", "caption", "title"]).unwrap_or_default());
        }
        if matches!(name, "Button" | "QrCode") {
            if !tag.closed {
                self.muted.push(tag.name.to_owned());
            }
            return;
        }
        if !self.muted.is_empty() {
            return;
        }
        if !inline(tag.name) {
            self.flush();
        }
        let label = tag.text("label").or_else(|| tag.text("title")).or_else(|| tag.text("summary"));
        match name {
            "Cell" => {
                if !self.line.trim().is_empty() {
                    self.line.push_str(" | ");
                }
            }
            "Stat" => match (label, tag.text("value")) {
                (Some(label), Some(value)) => self.part(&format!("{label}: {value}")),
                (label, value) => self.part(&label.or(value).unwrap_or_default()),
            },
            "Image" => self.part(&picture_name(|key| tag.attr(key))),
            "Gallery" => {
                for list in PICTURE_LISTS {
                    let Some(Value::Array(pictures)) = tag.attr(list) else { continue };
                    for picture in pictures {
                        let name = picture.as_str().map_or_else(|| picture_name(|key| picture.get(key)), str::to_owned);
                        self.part(&name);
                    }
                }
            }
            "File" => self.part(&tag.text("path").unwrap_or_default()),
            "Diff" => self.part(&tag.text("path").map(|path| format!("Changes in {path}")).unwrap_or_default()),
            "Commit" => self.part(&tag.text("sha").map(|sha| format!("Commit {sha}")).unwrap_or_default()),
            "Pr" => self.part(&tag.text("number").map(|number| format!("Pull request #{number}")).unwrap_or_default()),
            "Icon" | "Spacer" | "Divider" => {}
            _ => {
                if let Some(label) = label {
                    self.part(&label);
                }
                if let Some(Value::Array(rows)) = tag.attr("rows") {
                    self.table(tag.attr("columns"), rows);
                }
                if let Some(Value::Array(options)) = tag.attr("options") {
                    for option in options {
                        let name = option.get("label").or_else(|| option.get("value")).unwrap_or(option);
                        self.part(&format!("- {}", words(name)));
                    }
                }
            }
        }
    }

    /// A `Table` given as literal `rows` (lists, or objects read in `columns`' order).
    fn table(&mut self, columns: Option<&Value>, rows: &[Value]) {
        let columns: &[Value] = columns.and_then(Value::as_array).map_or(&[], Vec::as_slice);
        let name = |column: &Value, field: &str| words(column.get(field).or_else(|| column.get("key")).unwrap_or(column));
        let join = |cells: Vec<String>| cells.join(" | ");
        self.part(&join(columns.iter().map(|column| name(column, "label")).collect()));
        for row in rows {
            let line = match row {
                Value::Array(cells) => join(cells.iter().map(words).collect()),
                Value::Object(cells) if columns.is_empty() => join(cells.values().map(words).collect()),
                Value::Object(cells) => {
                    join(columns.iter().map(|column| cells.get(&name(column, "key")).map(words).unwrap_or_default()).collect())
                }
                other => words(other),
            };
            self.part(&line);
        }
    }

    fn close(&mut self, name: &str) {
        if self.muted.last().is_some_and(|open| open == name) {
            self.muted.pop();
        } else if self.muted.is_empty() && !inline(name) {
            self.flush();
        }
    }
}

/// The catalog's name for the other names agents write pictures and codes under (`RENAMED` in the client's
/// `ui/realmParts.ts`).
fn catalog_name(name: &str) -> &str {
    match name {
        "Img" | "img" | "Picture" | "Photo" | "Screenshot" => "Image",
        "Images" | "Pictures" | "Screenshots" | "ImageGallery" | "Compare" | "BeforeAfter" | "ImageCompare" => "Gallery",
        "QRCode" | "QR" | "Qr" => "QrCode",
        name => name,
    }
}

/// The attributes a `Gallery` takes its pictures in, besides its children (`LISTS` in `ui/realmParts.ts`).
const PICTURE_LISTS: [&str; 6] = ["images", "pictures", "items", "screenshots", "photos", "shots"];

/// What to call a picture where only words can stand for it, in the client's order (`ui/text.ts`).
fn picture_name<'a>(attr: impl Fn(&str) -> Option<&'a Value>) -> String {
    let text = |key: &&str| attr(key).map(words).filter(|text| !text.trim().is_empty());
    ["caption", "title", "label", "alt"]
        .iter()
        .find_map(text)
        .or_else(|| text(&"src").filter(|src| !src.starts_with("data:")))
        .unwrap_or_default()
}

/// Elements that stay on their line.
fn inline(name: &str) -> bool {
    matches!(name, "" | "Badge" | "Kbd" | "Icon" | "Button" | "Cell")
}

fn words(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => String::new(),
    }
}

struct Tag<'a> {
    name: &'a str,
    attrs: Vec<(&'a str, Value)>,
    closed: bool,
    len: usize,
}

impl<'a> Tag<'a> {
    /// The opening tag `source` starts with, or `None` when it does not end.
    fn read(source: &'a str) -> Option<Self> {
        let word =
            |from: usize| source[from..].find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.' | '-' | ':'))).map(|end| from + end);
        let mut at = word(1)?;
        let mut tag = Tag { name: &source[1..at], attrs: Vec::new(), closed: false, len: 0 };
        loop {
            at += source[at..].find(|c: char| !c.is_whitespace())?;
            let rest = &source[at..];
            if rest.starts_with('>') || rest.starts_with("/>") {
                tag.closed = rest.starts_with('/');
                tag.len = at + if tag.closed { 2 } else { 1 };
                return Some(tag);
            }
            if rest.starts_with('{') {
                at += expression_end(rest)? + 1;
                continue;
            }
            let end = word(at)?;
            if end == at {
                at += rest.chars().next()?.len_utf8();
                continue;
            }
            let name = &source[at..end];
            at = end + source[end..].find(|c: char| !c.is_whitespace())?;
            if !source[at..].starts_with('=') {
                continue;
            }
            at += 1;
            at += source[at..].find(|c: char| !c.is_whitespace())?;
            let rest = &source[at..];
            let quote = rest.chars().next()?;
            if matches!(quote, '"' | '\'') {
                let end = rest[1..].find(quote)? + 1;
                tag.attrs.push((name, Value::String(decode_entities(&rest[1..end]))));
                at += end + 1;
            } else if quote == '{' {
                let end = expression_end(rest)?;
                if let Some(value) = literal(&rest[1..end]) {
                    tag.attrs.push((name, value));
                }
                at += end + 1;
            }
        }
    }

    fn attr(&self, name: &str) -> Option<&Value> {
        self.attrs.iter().find(|(key, _)| *key == name).map(|(_, value)| value)
    }

    fn text(&self, name: &str) -> Option<String> {
        self.attr(name).map(words).filter(|text| !text.trim().is_empty())
    }

    fn first(&self, names: &[&str]) -> Option<String> {
        names.iter().find_map(|name| self.text(name))
    }
}

/// The index of the `}` closing the `{` that `source` starts with: strings, templates and comments never close it.
fn expression_end(source: &str) -> Option<usize> {
    let bytes = source.as_bytes();
    let (mut at, mut depth) = (0, 0usize);
    while at < bytes.len() {
        match bytes[at] {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(at);
                }
            }
            b'/' if bytes.get(at + 1) == Some(&b'*') => at += source[at..].find("*/")? + 1,
            b'/' if bytes.get(at + 1) == Some(&b'/') => at += source[at..].find('\n')?,
            // An apostrophe inside a word ("don't", in markup inside the expression) opens no string.
            quote @ (b'"' | b'\'' | b'`') if at == 0 || !bytes[at - 1].is_ascii_alphanumeric() => {
                at += 1;
                while at < bytes.len() && bytes[at] != quote {
                    at += if bytes[at] == b'\\' { 2 } else { 1 };
                }
            }
            _ => {}
        }
        at += 1;
    }
    None
}

/// A literal expression's value: strings, numbers, and arrays and objects of them as JavaScript writes them (bare keys,
/// any quotes, trailing commas). Anything that has to run is `None`.
fn literal(code: &str) -> Option<Value> {
    let code = code.trim();
    let mut json = String::with_capacity(code.len());
    let mut rest = code.chars().peekable();
    while let Some(c) = rest.next() {
        match c {
            '"' | '\'' | '`' => {
                let mut text = String::new();
                loop {
                    match rest.next()? {
                        end if end == c => break,
                        '\\' => match rest.next()? {
                            'n' => text.push('\n'),
                            't' => text.push('\t'),
                            other => text.push(other),
                        },
                        '$' if c == '`' && rest.peek() == Some(&'{') => return None,
                        other => text.push(other),
                    }
                }
                json.push_str(&Value::String(text).to_string());
            }
            c if c.is_ascii_alphabetic() || matches!(c, '_' | '$') => {
                let mut word = String::from(c);
                while let Some(next) = rest.next_if(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$')) {
                    word.push(next);
                }
                while rest.next_if(|c| c.is_whitespace()).is_some() {}
                match rest.peek() {
                    Some(':') => json.push_str(&Value::String(word).to_string()),
                    _ if matches!(word.as_str(), "true" | "false" | "null") => json.push_str(&word),
                    _ => return None,
                }
            }
            c if c.is_ascii_digit() || c == '-' => {
                json.push(c);
                while let Some(next) = rest.next_if(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E')) {
                    json.push(next);
                }
            }
            ',' => {
                while rest.next_if(|c| c.is_whitespace()).is_some() {}
                if !matches!(rest.peek(), Some(']' | '}')) {
                    json.push(',');
                }
            }
            '[' | ']' | '{' | '}' | ':' => json.push(c),
            c if c.is_whitespace() => {}
            _ => return None,
        }
    }
    serde_json::from_str(&json).ok()
}

pub(crate) fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;

    const BLOCK: &str = r#"<script>
  const runs = [{ day: "Dec 2", min: 31.4 }]
</script>
<Stack gap="sm">
  <Heading level={2}>Pick a validator</Heading>
  <Stat label="Best" value={"28.9 min"} />
  <Stat label="Now" value={`${run.min} min`} />
  <Text>You save {saved} a year &amp; don't lose types.</Text>
  {runs.map(r => <Text>Don't show {r.day}</Text>)}
  <Table><Row><Cell>zod</Cell><Cell>13.2 kB</Cell></Row></Table>
  <Choice label="Which one?" options={['zod', { label: "valibot", value: 2 },]} />
  <Table columns={["Library", { key: "size", label: "Size" }]} rows={[{ Library: "zod", size: 13.2 }]} />
  <Select options={names.map(n => n)} />
  <Button onClick={() => kybern.reply("x")}>Send it</Button>
</Stack>"#;
    const TEXT: &str = "Pick a validator\nBest: 28.9 min\nNow\nYou save … a year & don't lose types.\nzod | 13.2 kB\nWhich one?\n- zod\n- valibot\nLibrary | Size\nzod | 13.2";

    #[test]
    fn a_block_reads_as_the_words_written_in_it() {
        assert_eq!(ui_block_text(BLOCK), TEXT);
        assert_eq!(ui_block_text("<Chart kind=\"line\" data={runs} />"), UI_BLOCK_FALLBACK);
        assert_eq!(ui_block_text("<script>const a = 1"), UI_BLOCK_FALLBACK);
        // Cut anywhere (a preview reads the first few thousand characters), it never panics or shows code.
        for end in (0..BLOCK.len()).filter(|&end| BLOCK.is_char_boundary(end)) {
            let text = ui_block_text(&BLOCK[..end]);
            assert!(!text.contains("const") && !text.contains('{') && !text.contains('<'), "{end}: {text}");
        }
    }

    #[test]
    fn pictures_read_as_their_captions_one_a_line() {
        let block = r#"<Image src="a.png" alt="A window" caption="After" label="New" />
<Image src="b.png" alt="Only alt" /><Image src="c.png" />
<Gallery compare>
  <Image src="d.png" caption="Plain rows" /><Image src="e.png" label="Before" alt="Rows" />
</Gallery>
<Gallery images={[{ src: "f.png", caption: "Dark mode" }, "g.png"]} />"#;
        assert_eq!(ui_block_text(block), "After\nOnly alt\nc.png\nPlain rows\nBefore\nDark mode\ng.png");
    }

    #[test]
    fn a_qr_code_never_prints_what_it_encodes() {
        for name in ["QrCode", "QRCode", "QR"] {
            let block = format!(
                r#"<Text>Scan it</Text><{name} label="Sign in on your phone" value="secret-a" /><{name} value={{"secret-b"}} data="secret-c" />
<{name} label="Again">secret-d{{"secret-e"}}<Stat label="secret-f" value="secret-g" /><Button>x</Button></Text>secret-h</{name}><Text>Done</Text>"#
            );
            assert_eq!(ui_block_text(&block), "Scan it\nSign in on your phone\nAgain\nDone", "{name}");
            // A preview cuts a reply anywhere.
            for end in (0..block.len()).filter(|&end| block.is_char_boundary(end)) {
                assert!(!ui_block_text(&block[..end]).contains("secret"), "{end}");
            }
        }
        assert_eq!(ui_block_text(r#"<QrCode value="secret" />"#), UI_BLOCK_FALLBACK);
    }

    #[test]
    fn only_top_level_ui_fences_are_replaced_whole_or_streamed() {
        let reply = format!("Two options.\n\n```ui\n{BLOCK}\n```\n\nIn code: `x`\n\n````md\n```ui\n<Text>quoted</Text>\n```\n````\nDone");
        let expected = format!("Two options.\n\n{TEXT}\n\nIn code: `x`\n\n````md\n```ui\n<Text>quoted</Text>\n```\n````\nDone");
        assert_eq!(readable_reply(&reply), expected);
        let mut stream = ReplyStream::default();
        let mut out: String = reply.chars().map(|c| stream.push(&c.to_string())).collect();
        out.push_str(&stream.finish());
        assert_eq!(out, expected);
        assert!(matches!(readable_reply("No block, `ui` only."), Cow::Borrowed(_)));
    }

    #[test]
    fn streamed_prose_is_not_held_back() {
        let mut stream = ReplyStream::default();
        assert_eq!(stream.push("Hello `co"), "Hello `co");
        assert_eq!(stream.push("de`\n``"), "de`\n");
        assert_eq!(stream.push("`ui\n<Text>Hi</Te"), "");
        assert_eq!(stream.push("xt>\n```\nBye"), "Hi\nBye");
    }
}
