// Sending never makes the transcript jump up and come back (round 15). A small model of the
// thread's list: a scroll view that clamps its offset, a new row placed at the list's estimate
// until it is measured, and a keyboard that closes over several frames while the viewport grows.
import assert from "node:assert/strict";
import test from "node:test";
import { jumpsToNewRows, listFollows, sendHoldDone, startSendHold, stepSendHold } from "../src/state/sendFollow.ts";

const KEY = "outgoing-1";
const SCROLL_FRAMES = 8;
const KEYBOARD_FRAMES = 10;

/**
 * Plays one send and returns the screen position of the message that was last before it, per
 * frame (smaller is higher on screen), and whether the new row ended fully in view.
 * `policy: "old"` is the previous behaviour: an instant scroll to the end as soon as the row is
 * added, and the list's maintain-at-end on every size and layout change.
 */
function playSend({ policy, estimate, actual, keyboard, scrolledUp = 0 }) {
  const viewportOpen = 700;
  let viewport = viewportOpen - keyboard;
  const before = 3000; // content above the new row; the old last message ends here
  let content = before;
  const maxOffset = () => Math.max(0, content - viewport);
  let offset = maxOffset() - scrolledUp;
  const clamp = () => (offset = Math.min(Math.max(0, offset), maxOffset()));
  const toEnd = () => (offset = maxOffset());
  const frames = [];
  const frame = () => frames.push(before - offset);
  const following = scrolledUp === 0;
  let hold = startSendHold(1, KEY, keyboard > 0);
  const holding = () => policy === "new" && hold !== null;
  const follows = () => (policy === "old" ? following : listFollows(following, holding()));
  const animateToEnd = () => {
    const from = offset;
    for (let i = 1; i <= SCROLL_FRAMES; i++) {
      offset = from + ((maxOffset() - from) * i) / SCROLL_FRAMES;
      frame();
    }
  };
  const release = () => {
    if (hold && sendHoldDone(hold)) {
      hold = null;
      animateToEnd();
    }
  };
  frame();
  // The row joins the list at the estimate.
  content = before + estimate;
  if (policy === "old" && following) toEnd();
  clamp();
  frame();
  // The list measures it.
  content = before + actual;
  clamp();
  if (follows()) toEnd();
  if (hold) hold = stepSendHold(hold, { type: "sized", key: KEY });
  frame();
  release();
  // The keyboard closes: the viewport grows frame by frame.
  if (keyboard > 0) {
    for (let i = 1; i <= KEYBOARD_FRAMES; i++) {
      viewport = viewportOpen - keyboard + (keyboard * i) / KEYBOARD_FRAMES;
      clamp();
      if (follows()) toEnd();
      frame();
    }
    if (hold) hold = stepSendHold(hold, { type: "keyboard-hidden" });
    release();
  }
  return { frames, rowInView: Math.abs(offset - maxOffset()) < 0.5 };
}

/** The content moved up on some frame and down on a later one: the jump the owner saw. */
function upThenDown(frames) {
  let movedUp = false;
  for (let i = 1; i < frames.length; i++) {
    const delta = frames[i] - frames[i - 1];
    if (delta < -0.5) movedUp = true;
    if (delta > 0.5 && movedUp) return true;
  }
  return false;
}
const largestStep = (frames) => Math.max(0, ...frames.slice(1).map((y, i) => Math.abs(y - frames[i])));

const cases = [
  { name: "keyboard up, estimate taller than the bubble", estimate: 260, actual: 86, keyboard: 300 },
  { name: "keyboard down, estimate taller than the bubble", estimate: 260, actual: 86, keyboard: 0 },
  { name: "keyboard up, a long message taller than the estimate", estimate: 170, actual: 420, keyboard: 300 },
  { name: "keyboard down, a long message", estimate: 170, actual: 420, keyboard: 0 },
];

test("the old follow scrolled to the estimated end and came back: the harness sees the jump", () => {
  const old = playSend({ policy: "old", estimate: 260, actual: 86, keyboard: 300 });
  assert.equal(upThenDown(old.frames), true);
  assert.ok(largestStep(old.frames) >= 260);
});

for (const c of cases)
  test(`sending never jumps up and back, and lands on the new bubble: ${c.name}`, () => {
    const sent = playSend({ policy: "new", ...c });
    assert.equal(upThenDown(sent.frames), false, `frames: ${sent.frames.join(", ")}`);
    assert.equal(sent.rowInView, true);
    // Every move is a frame of a glide (the keyboard's or one animated scroll), never a teleport.
    assert.ok(largestStep(sent.frames) <= Math.max(c.keyboard / KEYBOARD_FRAMES, c.actual / SCROLL_FRAMES) + 0.5);
  });

test("a reader who had scrolled up is taken to their message by one smooth scroll", () => {
  for (const keyboard of [0, 300]) {
    const sent = playSend({ policy: "new", estimate: 260, actual: 86, keyboard, scrolledUp: 2400 });
    assert.equal(sent.rowInView, true);
    assert.equal(upThenDown(sent.frames), false);
    const moves = sent.frames.slice(1).map((y, i) => y - sent.frames[i]).filter((d) => Math.abs(d) > 0.5);
    assert.ok(moves.length >= SCROLL_FRAMES - 1 && moves.every((d) => d < 0), "one scroll, one direction");
  }
});

test("the hold waits for its own row and for the keyboard, and stops the list following meanwhile", () => {
  let hold = startSendHold(3, "outgoing-3", true);
  assert.equal(listFollows(true, true), false);
  assert.equal(listFollows(true, false), true);
  assert.equal(listFollows(false, false), false);
  hold = stepSendHold(hold, { type: "sized", key: "turn-9:user:abc" });
  assert.equal(hold.sized, false);
  hold = stepSendHold(hold, { type: "sized", key: "outgoing-3" });
  assert.equal(sendHoldDone(hold), false);
  hold = stepSendHold(hold, { type: "keyboard-hidden" });
  assert.equal(sendHoldDone(hold), true);
  assert.equal(sendHoldDone(stepSendHold(startSendHold(4, "outgoing-4", false), { type: "sized", key: "outgoing-4" })), true);
});

// After the send lands, the agent's first rows arrive unmeasured. A model of a following reader's
// list at the end: rows enter at LegendList's estimate and measure a frame later.
function replyArrives({ instantJump }) {
  const viewport = 700;
  const ESTIMATE = 170;
  const rows = [3000];
  const content = () => rows.reduce((a, b) => a + b, 0);
  let offset = content() - viewport;
  const top = [];
  const frame = () => top.push(3000 - offset); // where the sent bubble's bottom edge sits on screen
  frame();
  // Two short rows arrive ("Working…", a one-line reply): 44 and 35 pt for real.
  rows.push(ESTIMATE, ESTIMATE);
  // The old effect: an instant scroll to the end of the estimate.
  if (instantJump) offset = content() - viewport;
  frame();
  // Measured. The list keeps a following reader at the end with the real sizes.
  rows.splice(1, 2, 44, 35);
  offset = content() - viewport;
  frame();
  return top;
}

test("after a send lands, Android leaves following the reply to the list: no jump to an estimated end", () => {
  assert.equal(jumpsToNewRows("android"), false);
  assert.equal(jumpsToNewRows("ios"), true, "iOS keeps re-pinning: a folded turn can strand its native anchor");
  const old = replyArrives({ instantJump: true });
  const moves = old.slice(1).map((y, i) => y - old[i]);
  assert.ok(moves[0] < -200 && moves[1] > 200, `the old instant jump sent the thread far up and back (${moves})`);
  const now = replyArrives({ instantJump: false });
  const settle = now.slice(1).map((y, i) => y - now[i]).filter((move) => move !== 0);
  assert.deepEqual(settle, [-79], "one move, by the reply's real height");
});

test("the Working slot joins with the send and stays: a turn starting or ending never changes the list's height", async () => {
  const { keepsWorkingSlot } = await import("../src/state/sendFollow.ts");
  // An idle thread just opened has no slot.
  assert.equal(keepsWorkingSlot(false, { running: false, sending: false }), false);
  // The render that adds the outgoing bubble already holds it, before the thread turns running.
  assert.equal(keepsWorkingSlot(false, { running: false, sending: true }), true);
  // A thread opened mid-turn has it from the start.
  assert.equal(keepsWorkingSlot(false, { running: true, sending: false }), true);
  // The turn ends and the reply takes over: the slot stays (the indicator only fades), so nothing shrinks under it.
  let kept = false;
  for (const now of [{ running: false, sending: true }, { running: true, sending: false }, { running: false, sending: false }])
    kept = keepsWorkingSlot(kept, now);
  assert.equal(kept, true);
});
