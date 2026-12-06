// Owner rule (2026-12): no sparkle, star or "magic wand" glyphs anywhere in the
// app. Every icon names what it stands for (skills are a book, pinned models a pin).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = new URL("..", import.meta.url).pathname;
const BANNED_SYMBOLS = /["'](sparkle[a-z.]*|sparkles[a-z.]*|star|star\.[a-z.]+|wand\.and\.[a-z.]+|[a-z.]*\.sparkles?)["']/;
const BANNED_GLYPHS = /\b(Sparkle\w*Icon|Sparkles\w*Icon|Star\w*Icon|AiMagic\w*Icon|MagicWand\w*Icon|AiMagicIcon)\b/;

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

test("the icon map has no sparkle, star or magic glyph", () => {
  const icons = readFileSync(join(root, "src/ui/icons.ts"), "utf8");
  assert.doesNotMatch(icons, BANNED_GLYPHS);
  const keys = [...icons.matchAll(/^\s+"?([a-z0-9.]+)"?: \w+Icon,$/gm)].map((m) => m[1]);
  assert.ok(keys.length > 50, "the icon map was read");
  for (const key of keys) assert.doesNotMatch(`"${key}"`, BANNED_SYMBOLS, `icons.ts maps a banned symbol: ${key}`);
});

test("no screen or component names a banned icon", () => {
  const offenders = [];
  for (const file of [...sources(join(root, "app")), ...sources(join(root, "src"))]) {
    const text = readFileSync(file, "utf8");
    text.split("\n").forEach((line, i) => {
      if (BANNED_SYMBOLS.test(line) || BANNED_GLYPHS.test(line)) offenders.push(`${file.slice(root.length)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});
