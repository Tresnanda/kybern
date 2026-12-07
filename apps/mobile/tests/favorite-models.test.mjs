import assert from "node:assert/strict";
import test from "node:test";
import {
  favoriteKey,
  isStarred,
  parseFavoriteKey,
  parseFavorites,
  serializeFavorites,
  toggleStar,
} from "../src/features/favoriteModelsModel.ts";

test("a favourite is keyed by agent, account and model; model ids may hold colons", () => {
  assert.equal(favoriteKey("codex", "work", "gpt-6.2-sol"), "codex:work:gpt-6.2-sol");
  assert.equal(favoriteKey("claude", "", "opus"), "claude:default:opus", "no account is the agent's own login");
  assert.deepEqual(parseFavoriteKey("cursor:default:gpt-5[reasoning=high]:fast"), {
    kind: "cursor",
    instance: "default",
    id: "gpt-5[reasoning=high]:fast",
  });
  assert.equal(parseFavoriteKey("codex:work:"), null);
  assert.equal(parseFavoriteKey("codex"), null);
});

test("stars survive a round trip through storage in the order they were starred", () => {
  let favorites = [];
  favorites = toggleStar(favorites, "codex", "default", { id: "gpt-6.1-sol" });
  favorites = toggleStar(favorites, "claude", "work", { id: "opus" });
  favorites = toggleStar(favorites, "claude", "default", { id: "opus" });
  assert.equal(isStarred(favorites, "claude", "work", { id: "opus" }), true);
  assert.equal(isStarred(favorites, "claude", "home", { id: "opus" }), false, "another account is its own favourite");

  const restored = parseFavorites(serializeFavorites(favorites));
  assert.deepEqual(restored, favorites);
  assert.deepEqual(
    restored.map((f) => favoriteKey(f.kind, f.instance, f.id)),
    ["codex:default:gpt-6.1-sol", "claude:work:opus", "claude:default:opus"],
  );

  const unstarred = toggleStar(restored, "claude", "work", { id: "opus" });
  assert.equal(isStarred(unstarred, "claude", "work", { id: "opus" }), false);
  assert.equal(unstarred.length, 2);
});

test("unreadable storage reads as no favourites", () => {
  assert.deepEqual(parseFavorites(""), []);
  assert.deepEqual(parseFavorites("{not json"), []);
  assert.deepEqual(parseFavorites(JSON.stringify({ favorites: ["codex:default:a", "codex:default:a", 3, "bad"] })), [
    { kind: "codex", instance: "default", id: "a" },
  ]);
});
