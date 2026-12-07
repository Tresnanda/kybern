import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { CHOSEN_EXIT_MS, menuChoice } from "../src/ui/menuModel.ts";

// Run the real menu with independent animation, React, and native dismissal
// queues. Finishing the animation must not launch a picker from the old modal.
const source = readFileSync(
  process.env.KYBERN_MENU_TEST_SOURCE ??
    new URL("../src/components/liquid/MorphingMenu.tsx", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
}).outputText;

function mountMenu(platform, reduced, closingMotion, exit) {
  const slots = [], effects = [], animations = [], rn = [], frames = [];
  let cursor = 0, open = true, launches = 0;
  const slot = (create) => {
    const index = cursor++;
    return slots[index] ??= create();
  };
  const same = (a, b) => a?.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const callback = (fn, deps) => {
    const state = slot(() => ({}));
    if (!same(state.deps, deps)) Object.assign(state, { value: fn, deps });
    return state.value;
  };
  const jsx = (type, props) => ({ type, props });
  const shared = (initial) => slot(() => ({
    value: initial,
    get() { return this.value; },
    set(value) { this.value = value; },
  }));
  const timings = [];
  const animate = (value, options, done) => {
    timings.push(options);
    if (done) animations.push(done);
    return value;
  };
  const modules = {
    react: {
      useState: (initial) => {
        const state = slot(() => ({ value: initial }));
        return [state.value, (value) => { state.value = value; }];
      },
      useRef: (current) => slot(() => ({ current })),
      useCallback: callback,
      useEffect: (effect, deps) => {
        const state = slot(() => ({}));
        if (!same(state.deps, deps)) { state.deps = deps; effects.push(effect); }
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": {
      Platform: { OS: platform }, Modal: "Modal", View: "View",
      ScrollView: "ScrollView", Pressable: "Pressable",
      StyleSheet: { absoluteFill: {} },
      useWindowDimensions: () => ({ width: 834, height: 1194 }),
    },
    "react-native-reanimated": {
      __esModule: true, default: { View: "AnimatedView" },
      useSharedValue: shared, useDerivedValue: (get) => ({ get }),
      useAnimatedStyle: () => ({}), useFrameCallback() {},
      useReducedMotion: () => reduced,
      withTiming: animate, withSpring: animate, withSequence: (...steps) => steps[steps.length - 1],
      Easing: { bezier: () => null, bezierFn: () => (t) => t, linear: (t) => t }, ReduceMotion: { System: "system", Never: "never" },
    },
    "react-native-worklets": { scheduleOnRN: (fn) => rn.push(fn) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 24, bottom: 20 }) },
    "@react-native-masked-view/masked-view": { default: "MaskedView" },
    "../../ui/glass/GlassSurface": { GlassFill: "GlassFill" },
    "../../ui/glass/EdgeScroll": { EdgeScroll: "EdgeScroll" },
    "../../ui/glass/useGlass": { useGlass: () => ({ mode: platform === "ios" ? "blur" : "solid" }) },
    "../../ui/primitives": { Icon: "Icon" },
    "../../ui/measure": { useOverlayOffset: () => 0 },
    "../../ui/menuModel": { CHOSEN_EXIT_MS },
    "../../ui/theme": { useTheme: () => ({ colors: {}, dark: true }) },
    "./motion": {
      MENU_MASS: { stiffness: 1, damping: 1 }, MENU_SIZE: { stiffness: 1, damping: 1 },
      MENU_CORNER_MS: 330, MENU_DROPLET_MS: 120, MENU_LEAD: 2.4, DURATION: { scrim: 140 },
    },
  };
  const exports = {};
  runInNewContext(compiled, { exports, requestAnimationFrame: (fn) => frames.push(fn), require: (id) => {
    assert.ok(id in modules, `Unexpected dependency: ${id}`);
    return modules[id];
  } });
  const onClosed = () => { launches++; };
  const render = () => {
    cursor = 0;
    const tree = exports.MorphingMenu({
      origin: { x: 24, y: 900, width: 44, height: 44 },
      open, onClose() {}, onClosed, closingMotion, exit, children: "Files",
    });
    effects.splice(0).forEach((fn) => fn());
    return tree;
  };
  const find = (node, type) => {
    if (!node || typeof node !== "object") return;
    if (node.type === type) return node;
    return [node.props?.children].flat().map((child) => find(child, type)).find(Boolean);
  };
  let modal = render();
  modal.props.onShow();
  // The menu scrolls in the kit's EdgeScroll, which forwards the content size.
  find(modal, "EdgeScroll").props.onContentSizeChange(224, 260);
  render();
  animations.splice(0).forEach((done) => done(true));
  rn.splice(0).forEach((fn) => fn());
  return {
    close() { timings.length = 0; open = false; render(); },
    get closing() { return { timings: [...timings], pending: animations.length }; },
    finishAnimation() {
      animations.splice(0).forEach((done) => done(true));
      rn.splice(0).forEach((fn) => fn());
      // The menu unmounts a couple of frames after its return, once the page has repainted.
      while (frames.length) frames.splice(0).forEach((fn) => fn());
      modal = render();
    },
    get modal() { return modal; },
    get launches() { return launches; },
  };
}

for (const reduced of [false, true]) {
  for (const motion of ["attachment", "spring"]) {
    test(`iOS ${motion} menu waits for native dismissal (reduced motion: ${reduced})`, () => {
      const menu = mountMenu("ios", reduced, motion);
      menu.close();
      assert.equal(menu.launches, 0);
      menu.finishAnimation();
      assert.equal(menu.launches, 0, "picker must wait until UIKit removes the menu");
      assert.equal(menu.modal.props.visible, false);
      menu.modal.props.onDismiss();
      assert.equal(menu.launches, 1);
      menu.modal.props.onDismiss();
      assert.equal(menu.launches, 1, "a queued action must only run once");
    });
  }
  test(`Android closes after the animation without an iOS event (reduced motion: ${reduced})`, () => {
    const menu = mountMenu("android", reduced, "attachment");
    menu.close();
    assert.equal(menu.launches, 0);
    menu.finishAnimation();
    assert.equal(menu.launches, 1);
  });
}

test("choosing an item closes the menu without holding up the page it opens", () => {
  // Android runs the action at once and fades; iOS morphs back and runs it once UIKit has dismissed the menu.
  assert.deepEqual(menuChoice("android"), { run: "now", exit: "fade" });
  assert.deepEqual(menuChoice("ios"), { run: "after-close", exit: "morph" });
  for (const reduced of [false, true]) {
    const menu = mountMenu("android", reduced, "spring", "fade");
    menu.close();
    const { timings, pending } = menu.closing;
    // Only the fade and the dim run: no morph back into the trigger, and nothing longer than the fade.
    assert.equal(pending, 1, "one animation ends the close");
    for (const timing of timings) assert.ok(timing.duration <= CHOSEN_EXIT_MS, `a ${timing.duration} ms step`);
    assert.ok(CHOSEN_EXIT_MS <= 120);
    menu.finishAnimation();
    assert.equal(menu.launches, 1);
  }
  // A plain dismiss still morphs back.
  const dismissed = mountMenu("android", false, "spring");
  dismissed.close();
  assert.ok(dismissed.closing.timings.some((timing) => timing.duration === undefined), "the springs of the morph");
});
