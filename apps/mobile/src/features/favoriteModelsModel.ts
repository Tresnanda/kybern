// Starred models, kept on this phone (favoriteModels.ts stores them). Pure, so the
// keying and the stored form are tested without a device (tests/favorite-models.test.mjs).
//
// A favourite is one model of one agent account: `<agent kind>:<account>:<model id>`,
// the account `default` when it is the agent's own login. The model id may hold
// colons itself (Cursor selectors), so only the first two separate fields.
import { toggleFavoriteModel, isFavoriteModel, favoriteMatches, type FavoriteModel } from "../../../../packages/kybern-client/src/models.ts";
import type { ProviderModel } from "../../../../packages/kybern-client/src/types.ts";

export type Favorite = { kind: string; instance: string; id: string };

export function favoriteKey(kind: string, instance: string | null | undefined, id: string): string {
  return `${kind}:${instance || "default"}:${id}`;
}

export function parseFavoriteKey(key: string): Favorite | null {
  const first = key.indexOf(":");
  const second = first < 0 ? -1 : key.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1 || second === key.length - 1) return null;
  return { kind: key.slice(0, first), instance: key.slice(first + 1, second), id: key.slice(second + 1) };
}

/** The stored form: keys in the order they were starred. */
export function serializeFavorites(favorites: readonly Favorite[]): string {
  return JSON.stringify({ version: 1, favorites: favorites.map((f) => favoriteKey(f.kind, f.instance, f.id)) });
}

/** Reads the stored form; anything unreadable is dropped, duplicates keep their first place. */
export function parseFavorites(text: string | null | undefined): Favorite[] {
  if (!text) return [];
  try {
    const value = JSON.parse(text) as { favorites?: unknown };
    if (!Array.isArray(value?.favorites)) return [];
    const seen = new Set<string>();
    const out: Favorite[] = [];
    for (const key of value.favorites) {
      if (typeof key !== "string" || seen.has(key)) continue;
      const parsed = parseFavoriteKey(key);
      if (!parsed) continue;
      seen.add(key);
      out.push(parsed);
    }
    return out;
  } catch {
    return [];
  }
}

const toShared = (f: Favorite): FavoriteModel => ({ kind: f.kind, id: f.id, ...(f.instance === "default" ? {} : { instance: f.instance }) });
const fromShared = (f: FavoriteModel): Favorite => ({ kind: f.kind, id: f.id, instance: f.instance ?? "default" });

type ModelKey = Pick<ProviderModel, "id" | "resolved_id" | "variants">;

/** Whether this row of this agent account is starred (a variant id starred earlier counts). */
export function isStarred(favorites: readonly Favorite[], kind: string, instance: string, model: ModelKey): boolean {
  return isFavoriteModel(favorites.map(toShared), kind, model, instance || "default");
}

/** Stars or unstars a row; new stars go last. */
export function toggleStar(favorites: readonly Favorite[], kind: string, instance: string, model: ModelKey): Favorite[] {
  return toggleFavoriteModel(favorites.map(toShared), kind, model, instance || "default").map(fromShared);
}

/** The catalog row a favourite names, when the agent still offers it. */
export function favoriteModel<T extends ModelKey>(favorite: Favorite, catalog: readonly T[]): T | undefined {
  return catalog.find((model) => favoriteMatches(favorite, model));
}
