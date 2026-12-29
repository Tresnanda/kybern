//! A small terminal screen, so what a CLI shows can be read as text.
//!
//! Claude Code redraws only the cells that changed and moves the cursor over the rest: words are placed with column
//! moves instead of spaces, and a letter the previous frame already had there is not sent again. Removing the escape
//! sequences therefore gives wrong text (a token with letters missing, say). This keeps the cells instead. It knows
//! the sequences such an interface uses; colours and modes are skipped.

/// Rows kept; the oldest scroll away.
const MAX_ROWS: usize = 400;

#[derive(Default)]
pub struct Screen {
    rows: Vec<Vec<char>>,
    row: usize,
    col: usize,
    saved: (usize, usize),
    width: usize,
    /// Bytes of a UTF-8 character or an escape sequence that has not fully arrived.
    pending: Vec<u8>,
    links: Vec<String>,
}

impl Screen {
    pub fn new(width: usize) -> Self {
        Self { rows: vec![Vec::new()], width: width.max(1), ..Default::default() }
    }

    /// The rows as text, without trailing blanks.
    pub fn lines(&self) -> Vec<String> {
        self.rows.iter().map(|row| row.iter().collect::<String>().trim_end().to_string()).collect()
    }

    /// The targets of the hyperlinks shown so far (OSC 8), oldest first. A target is whole even when its text wraps.
    pub fn links(&self) -> &[String] {
        &self.links
    }

    pub fn push(&mut self, bytes: &[u8]) {
        let mut data = std::mem::take(&mut self.pending);
        data.extend_from_slice(bytes);
        let mut at = 0;
        while at < data.len() {
            match self.step(&data[at..]) {
                Some(used) => at += used,
                None => {
                    // Not whole yet. Something that never ends is dropped rather than collected.
                    if data.len() - at <= 16 * 1024 {
                        self.pending = data[at..].to_vec();
                    }
                    return;
                }
            }
        }
    }

    /// Take one character or sequence from `data`; `None` when it isn't complete.
    fn step(&mut self, data: &[u8]) -> Option<usize> {
        match data[0] {
            0x1b => self.escape(data),
            b'\r' => {
                self.col = 0;
                Some(1)
            }
            b'\n' | 0x0b | 0x0c => {
                self.line_feed();
                Some(1)
            }
            0x08 => {
                self.col = self.col.saturating_sub(1);
                Some(1)
            }
            b'\t' => {
                self.col = ((self.col / 8 + 1) * 8).min(self.width - 1);
                Some(1)
            }
            byte if byte < 0x20 || byte == 0x7f => Some(1),
            byte if byte < 0x80 => {
                self.put(byte as char);
                Some(1)
            }
            byte => {
                let len = match byte {
                    0xc0..=0xdf => 2,
                    0xe0..=0xef => 3,
                    0xf0..=0xf7 => 4,
                    _ => return Some(1),
                };
                let bytes = data.get(..len)?;
                match std::str::from_utf8(bytes) {
                    Ok(text) => {
                        text.chars().for_each(|c| self.put(c));
                        Some(len)
                    }
                    Err(_) => Some(1),
                }
            }
        }
    }

    fn escape(&mut self, data: &[u8]) -> Option<usize> {
        match *data.get(1)? {
            b'[' => {
                let end = 2 + data[2..].iter().position(|byte| (0x40..=0x7e).contains(byte))?;
                self.control(&data[2..end], data[end]);
                Some(end + 1)
            }
            // A string sequence, ended by BEL or ESC \.
            kind @ (b']' | b'P' | b'_' | b'^') => {
                let body = &data[2..];
                let end = body.iter().position(|byte| *byte == 0x07 || *byte == 0x1b)?;
                let used = if body[end] == 0x07 {
                    end + 1
                } else {
                    // ESC here ends it, whether or not the backslash follows.
                    if *body.get(end + 1)? == b'\\' { end + 2 } else { end }
                };
                if kind == b']' {
                    self.operating_system(&body[..end]);
                }
                Some(2 + used)
            }
            // Character sets take one more byte.
            b'(' | b')' | b'*' | b'+' | b'#' | b'%' => {
                data.get(2)?;
                Some(3)
            }
            b'7' => {
                self.saved = (self.row, self.col);
                Some(2)
            }
            b'8' => {
                self.move_to(self.saved.0, self.saved.1);
                Some(2)
            }
            b'M' => {
                self.row = self.row.saturating_sub(1);
                Some(2)
            }
            _ => Some(2),
        }
    }

    fn operating_system(&mut self, body: &[u8]) {
        let Some(link) = std::str::from_utf8(body).ok().and_then(|body| body.strip_prefix("8;")) else { return };
        if let Some((_, target)) = link.split_once(';')
            && !target.is_empty()
            && self.links.last().is_none_or(|last| last != target)
        {
            self.links.push(target.to_string());
        }
    }

    fn control(&mut self, params: &[u8], action: u8) {
        // `?25h`, `>0q` and the like are modes and questions, not drawing.
        if params.first().is_some_and(|byte| matches!(byte, b'?' | b'>' | b'<' | b'=')) {
            return;
        }
        let params = std::str::from_utf8(params).unwrap_or_default();
        let mut numbers = params.split(';').map(|part| part.parse::<usize>().ok());
        let first = numbers.next().flatten();
        let second = numbers.next().flatten();
        let count = first.unwrap_or(1).clamp(1, 10_000);
        match action {
            b'A' => self.row = self.row.saturating_sub(count),
            b'B' | b'e' => self.move_to(self.row + count, self.col),
            b'C' | b'a' => self.col = (self.col + count).min(self.width - 1),
            b'D' => self.col = self.col.saturating_sub(count),
            b'E' => self.move_to(self.row + count, 0),
            b'F' => self.move_to(self.row.saturating_sub(count), 0),
            b'G' | b'`' => self.col = (count - 1).min(self.width - 1),
            b'd' => self.move_to(count - 1, self.col),
            b'H' | b'f' => self.move_to(count - 1, second.unwrap_or(1).max(1) - 1),
            b'J' => match first.unwrap_or(0) {
                0 => {
                    self.erase_line(0);
                    self.rows.truncate(self.row + 1);
                }
                1 => {
                    self.rows[..self.row].iter_mut().for_each(Vec::clear);
                    self.erase_line(1);
                }
                _ => self.rows.iter_mut().for_each(Vec::clear),
            },
            b'K' => self.erase_line(first.unwrap_or(0)),
            b'X' => {
                let (col, end) = (self.col, self.col + count);
                self.rows[self.row].iter_mut().enumerate().filter(|(at, _)| (col..end).contains(at)).for_each(|(_, cell)| *cell = ' ');
            }
            b'P' => {
                let (col, row) = (self.col, &mut self.rows[self.row]);
                if col < row.len() {
                    row.drain(col..(col + count).min(row.len()));
                }
            }
            _ => {}
        }
    }

    fn erase_line(&mut self, mode: usize) {
        let (col, row) = (self.col, &mut self.rows[self.row]);
        match mode {
            0 => row.truncate(col),
            1 => row.iter_mut().take(col + 1).for_each(|cell| *cell = ' '),
            _ => row.clear(),
        }
    }

    fn move_to(&mut self, row: usize, col: usize) {
        self.row = row.min(MAX_ROWS - 1);
        self.col = col.min(self.width - 1);
        while self.rows.len() <= self.row {
            self.rows.push(Vec::new());
        }
    }

    fn line_feed(&mut self) {
        if self.row + 1 >= MAX_ROWS {
            self.rows.remove(0);
            self.rows.push(Vec::new());
            self.row = self.rows.len() - 1;
        } else {
            self.move_to(self.row + 1, self.col);
        }
    }

    fn put(&mut self, c: char) {
        if self.col >= self.width {
            self.col = 0;
            self.line_feed();
        }
        let col = self.col;
        let row = &mut self.rows[self.row];
        while row.len() <= col {
            row.push(' ');
        }
        row[col] = c;
        self.col += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_placed_by_column_and_cells_left_from_the_last_frame_read_as_shown() {
        let mut screen = Screen::new(80);
        screen.push(b"\x1b[2GOpening\x1b[10Gsign\x1b[15Gin\r\n");
        // Only the changed cells are drawn again: `sign` stays from the frame before.
        screen.push(b"\x1b[1A\x1b[2GWaiting\x1b[15Gup\x1b[K\r\n\x1b[1mPaste\x1b[22m\x1b[7Gcode");
        assert_eq!(screen.lines(), [" Waiting sign up", "Paste code"]);
    }

    #[test]
    fn sequences_and_characters_split_across_reads_are_whole() {
        let bytes = "\x1b]8;id=1;https://claude.ai/a?b\x07te\u{2026}xt\x1b]8;;\x07\x1b[2Kok".as_bytes();
        for cut in 0..bytes.len() {
            let mut screen = Screen::new(80);
            screen.push(&bytes[..cut]);
            screen.push(&bytes[cut..]);
            assert_eq!(screen.links(), ["https://claude.ai/a?b"], "cut at {cut}");
            assert_eq!(screen.lines(), ["     ok"], "cut at {cut}");
        }
    }

    #[test]
    fn nonsense_never_panics() {
        let mut screen = Screen::new(10);
        screen.push(b"\x1b[999999999999A\x1b[0;0H\x1b[9999B\x1b[J\x1b[1J\x1b[5P\x1b[3X\xff\xc3\x28\x1b[");
        screen.push(&[b'\n'; 1000]);
        screen.push(b"x");
        assert!(screen.lines().len() <= MAX_ROWS);
    }
}
