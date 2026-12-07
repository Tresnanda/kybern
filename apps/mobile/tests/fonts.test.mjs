// Android draws Inter in place of SF Pro. Each weight is its own family, picked
// in one place (`src/ui/fontFamily.ts`); every Text and TextInput goes through
// `src/ui/Text.tsx`, so none falls back to Roboto.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ANDROID_FAMILIES,
  interFamily,
  interTracking,
  weightOf,
} from "../src/ui/fontFamily.ts";

const root = new URL("..", import.meta.url).pathname;

test("each weight maps to its own Inter family", () => {
  assert.equal(interFamily(undefined, 17), "Inter_400Regular");
  assert.equal(interFamily("400", 17), "Inter_400Regular");
  assert.equal(interFamily("normal", 15), "Inter_400Regular");
  assert.equal(interFamily("500", 15), "Inter_500Medium");
  assert.equal(interFamily("600", 20), "Inter_600SemiBold");
  assert.equal(interFamily("bold", 17), "Inter_700Bold");
  assert.equal(interFamily(800, 17), "Inter_700Bold", "heavier weights clamp to the boldest face that ships");
});

test("light never reaches small text", () => {
  assert.equal(interFamily("300", 13), "Inter_400Regular");
  assert.equal(interFamily("200", 17), "Inter_400Regular");
});

test("large sizes take the display cut", () => {
  assert.equal(interFamily("400", 40), "InterDisplay-Light", "light display text");
  assert.equal(interFamily("300", 40), "InterDisplay-Light");
  assert.equal(interFamily("500", 28), "InterDisplay-Medium", "the 28 pt title");
  assert.equal(interFamily("600", 34), "InterDisplay-SemiBold", "the bento numerals");
  assert.equal(interFamily("700", 34), "InterDisplay-Bold", "the bold large title");
  assert.equal(interFamily("bold", 28), "InterDisplay-Bold", "the bold page title");
  assert.equal(interFamily("700", 20), "Inter_700Bold", "below 28 pt the text cut");
  assert.equal(interFamily("400", 27), "Inter_400Regular");
});

test("every family the mapping returns is one the app loads", () => {
  const loader = readFileSync(join(root, "src/ui/fonts.tsx"), "utf8");
  for (const family of ANDROID_FAMILIES) assert.match(loader, new RegExp(`"?${family}"?:`), `fonts.tsx loads ${family}`);
  for (const w of [100, 300, 400, 500, 600, 700, 900])
    for (const size of [11, 13, 15, 17, 20, 28, 40])
      assert.ok(ANDROID_FAMILIES.includes(interFamily(w, size)), `${w} at ${size}`);
});

test("weights normalise", () => {
  assert.equal(weightOf(undefined), 400);
  assert.equal(weightOf("bold"), 700);
  assert.equal(weightOf("550"), 600);
  assert.equal(weightOf(300), 300);
});

test("tracking is 0 on body and tightens on headings", () => {
  for (const size of [11, 13, 15, 17, 19]) assert.equal(interTracking(size), 0);
  assert.equal(interTracking(20), -0.33);
  assert.equal(interTracking(28), -0.59);
  assert.equal(interTracking(40), -0.89);
  // Within the -0.01…-0.025 em band from 24 pt up.
  for (const size of [24, 28, 34, 40, 56]) {
    const em = interTracking(size) / size;
    assert.ok(em <= -0.01 && em >= -0.025, `${size}: ${em}`);
  }
});

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

test("no screen imports Text or TextInput from react-native directly", () => {
  const offenders = [];
  for (const file of [...sources(join(root, "app")), ...sources(join(root, "src"))]) {
    if (file.endsWith("src/ui/Text.tsx")) continue;
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"react-native"/g)) {
      const names = match[1].split(",").map((n) => n.trim());
      if (names.some((n) => n === "Text" || n === "TextInput" || /^(Text|TextInput) as /.test(n)))
        offenders.push(file.slice(root.length));
    }
  }
  assert.deepEqual(offenders, [], "import Text/TextInput from src/ui/Text instead");
});
