import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as geometry from "../src/components/liquid/sendGeometry.ts";
import * as sendTransition from "../src/state/sendTransition.ts";

// Execute the actual Flight component with controllable UI/RN schedulers.
// Native measurement is the input; RN completion deliberately stays queued.
const source = readFileSync(
  new URL("../src/components/liquid/SendTransition.tsx", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(`${source}\nexport { Flight };`, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
}).outputText;

function mountFlight(flightProps = {}) {
  const effects = [];
  const styles = [];
  const queued = [];
  let frame;
  let target = { pageX: 240, pageY: 300 };
  let completions = 0;
  const shared = (initial) => {
    let value = initial;
    return {
      get: () => value,
      set: (next) => {
        value = next;
      },
    };
  };
  const modules = {
    react: {
      createContext: () => ({}),
      useEffect: (effect) => effects.push(effect),
    },
    "react/jsx-runtime": { jsx: () => null, jsxs: () => null },
    "react-native": {
      Keyboard: { dismiss() {} },
      StyleSheet: { absoluteFill: {} },
    },
    "react-native-keyboard-controller": {
      useReanimatedKeyboardAnimation: () => ({ height: shared(0) }),
    },
    "react-native-reanimated": {
      __esModule: true,
      default: { View: "View" },
      useSharedValue: shared,
      useDerivedValue: (get) => ({ get }),
      useAnimatedStyle: (get) => {
        styles.push(get);
        return {};
      },
      useFrameCallback: (callback) => {
        frame = callback;
      },
      measure: () => target,
      withTiming: (value, _config, done) => {
        done?.(true);
        return value;
      },
      Easing: { bezier: () => null },
    },
    "react-native-worklets": {
      scheduleOnRN: (fn, ...args) => queued.push(() => fn(...args)),
    },
    "../../features/MessagePart": {},
    "../../state/sendTransition": sendTransition,
    "../../ui/theme": { useTheme: () => ({ colors: { raised: "#eee" } }) },
    "./sendGeometry": geometry,
  };
  const exports = {};
  runInNewContext(compiled, {
    exports,
    require: (id) => {
      assert.ok(id in modules, `Unexpected dependency: ${id}`);
      return modules[id];
    },
  });
  exports.Flight({
    flight: {
      id: 1,
      keyboardAtSend: -300,
      dismissKeyboard: true,
      message: { parts: [] },
      sources: {},
      destination: {
        bubble: { x: 240, y: 300, width: 100, height: 50 },
        bubbleRef: {},
        parts: {},
      },
      ...flightProps,
    },
    origin: { x: 0, y: 0 },
    finish: () => {
      completions++;
    },
  });
  effects.forEach((effect) => effect());
  return {
    frame: (dt = 16) => frame({ timeSincePreviousFrame: dt }),
    move: (x, y) => {
      target = { pageX: x, pageY: y };
    },
    offset: () => styles[0]().transform.map((entry) => Object.values(entry)[0]),
    flush: () => {
      queued.splice(0).forEach((fn) => fn());
    },
    get queued() {
      return queued.length;
    },
    get completions() {
      return completions;
    },
  };
}

test("landing keeps tracking late keyboard/list movement until React removes the overlay", () => {
  const flight = mountFlight();
  flight.frame();
  flight.frame();
  assert.equal(flight.queued, 1);
  assert.equal(flight.completions, 0); // RN thread is busy: overlay is still visible.
  // Steady motion (the keyboard closing, an animated scroll) is followed exactly.
  for (const y of [306, 312, 318]) {
    flight.move(240, y);
    flight.frame();
    assert.ok(
      Math.abs(flight.offset()[1] - (y - 300)) < 1e-6,
      "visible overlay must not freeze before the real bubble replaces it",
    );
  }
  flight.move(244, 324);
  flight.frame();
  assert.equal(flight.offset()[0], 4);
  assert.ok(Math.abs(flight.offset()[1] - 24) < 1e-6);
  assert.equal(
    flight.queued,
    1,
    "tracking must not enqueue duplicate completion callbacks",
  );
  flight.flush();
  assert.equal(flight.completions, 1);
});

test("destination offsets are correct before the completion handoff", () => {
  const flight = mountFlight();
  flight.move(247, 312);
  flight.frame();
  assert.equal(flight.offset()[0], 7);
  assert.equal(flight.offset()[1], 12);
  assert.equal(flight.queued, 0);
});

test("a landing spot that steps (a row inserted above it) is glided onto, never jumped to", () => {
  const flight = mountFlight();
  flight.frame();
  // The settings row lands above the bubble: the bubble's row moves 36 pt in one frame.
  flight.move(240, 336);
  flight.frame();
  const shown = [flight.offset()[1]];
  for (let i = 0; i < 40; i++) {
    flight.frame();
    shown.push(flight.offset()[1]);
  }
  assert.ok(shown[0] < 3, `no visible step on the frame the row moved (${shown[0]})`);
  for (let i = 1; i < shown.length; i++) {
    assert.ok(shown[i] >= shown[i - 1] - 1e-9, "one direction, no bounce back");
    assert.ok(shown[i] - shown[i - 1] < 12, "no frame jumps");
    assert.ok(shown[i] <= 36 + 1e-9, "never overshoots the row");
  }
  assert.ok(Math.abs(shown.at(-1) - 36) < 0.5, "ends exactly on the row");
});

test("the overlay is never removed while it is still gliding onto a moved row", () => {
  const flight = mountFlight();
  flight.frame();
  flight.move(240, 400);
  flight.frame();
  flight.frame();
  flight.frame();
  assert.equal(flight.queued, 0, "hand over only once the overlay sits on the real bubble");
  for (let i = 0; i < 60; i++) flight.frame();
  assert.equal(flight.queued, 1);
  assert.ok(Math.abs(flight.offset()[1] - 100) < 0.5);
});

test("a send from Home stays in the air until the thread's own bubble has taken over and its list shows", () => {
  const onHome = mountFlight({ handOff: true, arrived: false, destination: { bubble: { x: 240, y: 300, width: 100, height: 50 }, bubbleRef: {}, parts: {}, provisional: true } });
  for (let i = 0; i < 10; i++) onHome.frame();
  assert.equal(onHome.queued, 0, "landing on Home's stand-in does not end the flight");
  const listHidden = mountFlight({ handOff: true, arrived: false });
  for (let i = 0; i < 10; i++) listHidden.frame();
  assert.equal(listHidden.queued, 0, "the thread's list is still hidden: keep the overlay");
  const shown = mountFlight({ handOff: true, arrived: true });
  shown.frame();
  shown.frame();
  assert.equal(shown.queued, 1);
});
