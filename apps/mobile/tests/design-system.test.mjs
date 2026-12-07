import assert from "node:assert/strict";
import test from "node:test";
import { menuAt, menuSections } from "../src/ui/menuModel.ts";
import { count, plural } from "../src/state/format.ts";

const noop = () => {};

test("a trailing destructive run becomes its own section", () => {
  const sections = menuSections([
    { title: "Pin", onPress: noop },
    { title: "Share…", onPress: noop },
    { title: "Delete", destructive: true, onPress: noop },
  ]);
  assert.deepEqual(sections.map((s) => s.map((i) => i.title)), [["Pin", "Share…"], ["Delete"]]);
});

test("a menu of only destructive items stays one section", () => {
  const sections = menuSections([{ title: "Delete forever", destructive: true }]);
  assert.deepEqual(sections.map((s) => s.length), [1]);
});

test("inline groups are sections and submenus stay nested", () => {
  const items = [
    { title: "Mark done" },
    { title: "Status", children: [{ title: "To do", checked: true }, { title: "Done" }] },
    { title: "Move", inline: true, children: [{ title: "Inbox" }, { title: "Later" }] },
    { title: "Delete task", destructive: true },
  ];
  assert.deepEqual(menuSections(items).map((s) => s.map((i) => i.title)), [
    ["Mark done", "Status"],
    ["Inbox", "Later"],
    ["Delete task"],
  ]);
  assert.deepEqual(menuAt(items, ["Status"]).map((i) => i.title), ["To do", "Done"]);
  assert.equal(menuAt(items, ["Missing"]), null);
});

test("plurals are chosen whole", () => {
  assert.equal(count(1, "helper"), "1 helper");
  assert.equal(count(3, "helper"), "3 helpers");
  assert.equal(count(0, "agent"), "0 agents");
  assert.equal(count(1, "process", "processes"), "1 process");
  assert.equal(plural(2, { one: "{n} needs you", other: "{n} need you" }), "2 need you");
  assert.equal(plural(1, { one: "{n} needs you", other: "{n} need you" }), "1 needs you");
  assert.equal(count(1200, "file"), "1,200 files");
});

import { childStatus, runtimeStatus, taskStatus } from "../src/state/status.ts";

test("one status vocabulary across runtime tasks, children and tasks", () => {
  assert.deepEqual(runtimeStatus("running"), { phase: "working", word: "Running", tone: "accent", active: true });
  assert.equal(runtimeStatus("completed").word, "Finished");
  assert.equal(runtimeStatus("interrupted").phase, "stopped");
  assert.equal(childStatus({ status: "idle", delegation: { status: "cancelled" } }).word, "Canceled");
  assert.equal(childStatus({ status: "awaiting-approval" }).phase, "waiting");
  assert.equal(taskStatus("needs_review").tone, "warning");
  assert.equal(taskStatus("done").active, false);
});

import { glassNeedsEdge, glassTokens, resolveGlassMode } from "../src/ui/glass/mode.ts";

test("glass falls back by platform and accessibility setting", () => {
  const ios = { platform: "ios", liquidAvailable: true, reduceTransparency: false, increaseContrast: false };
  assert.equal(resolveGlassMode(ios), "liquid");
  assert.equal(resolveGlassMode({ ...ios, liquidAvailable: false }), "blur");
  // Reduce Transparency and Increase Contrast always get a solid surface with an edge.
  assert.equal(resolveGlassMode({ ...ios, reduceTransparency: true }), "solid");
  assert.equal(resolveGlassMode({ ...ios, increaseContrast: true }), "solid");
  assert.equal(glassNeedsEdge({ ...ios, increaseContrast: true }), true);
  assert.equal(glassNeedsEdge(ios), false);
  // Android never draws real-time blur: an opaque surface with a soft shadow.
  const android = { ...ios, platform: "android" };
  assert.equal(resolveGlassMode(android), "solid");
  assert.equal(glassNeedsEdge(android), false);
});

test("glass tokens differ per appearance", () => {
  assert.notEqual(glassTokens(true).well, glassTokens(false).well);
  assert.match(glassTokens(false).shadow, /^0 \d+px \d+px #[0-9A-F]{8}$/);
});

import { readdirSync, readFileSync, statSync } from "node:fs";
import { GLASS_ENTER_FROM, GLASS_HIDDEN } from "../src/ui/glass/mode.ts";

test("glass entrances start where Liquid Glass still draws", () => {
  assert.ok(GLASS_ENTER_FROM.opacity >= 0.4);
  assert.ok(GLASS_ENTER_FROM.scale >= 0.9 && GLASS_ENTER_FROM.scale < 1);
});

test("a hidden menu trigger stays above the alpha UIKit treats as gone", () => {
  assert.ok(GLASS_HIDDEN.opacity > 0.01 && GLASS_HIDDEN.opacity < 0.1);
});

test("no glass surface fades in from transparent", () => {
  const root = new URL("../", import.meta.url);
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(new URL(dir, root))) {
      const path = `${dir}/${name}`;
      if (statSync(new URL(path, root)).isDirectory()) walk(path);
      else if (path.endsWith(".tsx")) files.push(path);
    }
  };
  walk("src");
  walk("app");
  const offenders = [];
  for (const path of files) {
    const lines = readFileSync(new URL(path, root), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/(entering|exiting)=\{[^}]*Fade(In|Out)/.test(line)) return;
      if (lines.slice(i, i + 16).some((next) => /<Glass(Surface|Pill|CircleButton|ButtonGroup)\b/.test(next)))
        offenders.push(`${path}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, [], "use glassEntering/glassExiting from src/ui/glass around glass surfaces");
});

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("a gauge track on glass holds 3:1 and stays apart from the ink arc", () => {
  // Typical glass behind the composer: a dark card on #181818, a light one on white.
  for (const [dark, glassFill, ink] of [
    [true, "#2A2A2A", "#FFFFFF"],
    [false, "#FFFFFF", "#1A1C1F"],
  ]) {
    const track = glassTokens(dark).track;
    assert.ok(contrast(track, glassFill) >= 3, `${track} on ${glassFill}`);
    assert.ok(contrast(track, ink) >= 3, `${track} against ${ink}`);
  }
});

import { join } from "node:path";
import { scale as typeScale } from "../src/ui/typeScale.ts";

test("weight carries the type hierarchy", () => {
  const w = (role) => Number(typeScale[role].fontWeight);
  // Titles and section headers are bold; the greeting is the large title.
  assert.equal(w("largeTitle"), 700);
  assert.equal(w("title"), 700);
  assert.equal(w("sectionHeader"), 700);
  // A section header outranks the rows it heads: heavier than a row title at the same size.
  assert.ok(typeScale.sectionHeader.fontSize >= typeScale.rowTitle.fontSize);
  assert.ok(w("sectionHeader") > w("rowTitle"));
  assert.ok(typeScale.sectionHeader.fontSize >= 15 && typeScale.sectionHeader.fontSize <= 17);
  // Sizes descend from the large title, and every display size tracks tighter than the one below it.
  assert.ok(typeScale.largeTitle.fontSize > typeScale.title.fontSize && typeScale.title.fontSize > typeScale.headline.fontSize);
  assert.ok(typeScale.largeTitle.letterSpacing < typeScale.title.letterSpacing);
  assert.ok(typeScale.title.letterSpacing < typeScale.headline.letterSpacing && typeScale.headline.letterSpacing < 0);
  // Nothing under 18 pt is lighter than regular; counts keep one digit width.
  for (const [role, style] of Object.entries(typeScale))
    if (style.fontSize < 18) assert.ok(Number(style.fontWeight) >= 400, role);
  assert.deepEqual([...typeScale.count.fontVariant], ["tabular-nums"]);
});

test("every item menu goes through the one presenter", () => {
  // Only ActionMenu's presenter and the composer's attachment/send menus (not item menus) render MorphingMenu.
  const allowed = new Set(["src/ui/ActionMenu.tsx", "src/features/Composer.tsx", "src/components/liquid/MorphingMenu.tsx"]);
  const root = new URL("..", import.meta.url).pathname;
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(root, dir))) {
      const rel = join(dir, name);
      if (statSync(join(root, rel)).isDirectory()) walk(rel);
      else if (rel.endsWith(".tsx")) files.push(rel);
    }
  };
  walk("app");
  walk("src");
  const direct = files.filter((f) => !allowed.has(f) && /<MorphingMenu\b/.test(readFileSync(join(root, f), "utf8")));
  assert.deepEqual(direct, []);
  // No call site picks its own width or closing motion.
  for (const f of files.filter((f) => f !== "src/features/Composer.tsx"))
    assert.doesNotMatch(readFileSync(join(root, f), "utf8"), /closingMotion=|preferredWidth=/, f);
});
