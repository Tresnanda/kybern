// Starred models on this phone: one small JSON file in the app's documents, the
// same kind of storage as the list preferences (state/prefs.ts). Per device, not
// per computer, so a favourite follows the reader across machines. Losing the file
// is harmless: nothing is starred. The rules live in favoriteModelsModel.ts.
import { useSyncExternalStore } from "react";
import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { parseFavorites, serializeFavorites, toggleStar, type Favorite } from "./favoriteModelsModel";
import type { ProviderModel } from "../state/protocol";

const file = () => new File(Paths.document, "kybern-favorite-models.json");

let favorites: readonly Favorite[] | null = null;
const listeners = new Set<() => void>();

function read(): readonly Favorite[] {
  if (favorites) return favorites;
  if (Platform.OS === "web") return (favorites = []);
  try {
    const f = file();
    favorites = f.exists ? parseFavorites(f.textSync()) : [];
  } catch {
    favorites = [];
  }
  return favorites;
}

function write(next: readonly Favorite[]) {
  favorites = next;
  listeners.forEach((fn) => fn());
  if (Platform.OS === "web") return;
  try {
    const f = file();
    if (!f.exists) f.create();
    f.writeSync(serializeFavorites(next));
  } catch {
    // A convenience: the next star tries again.
  }
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function useFavoriteModels(): readonly Favorite[] {
  return useSyncExternalStore(subscribe, read, read);
}

export function toggleFavoriteModel(kind: string, instance: string, model: Pick<ProviderModel, "id" | "resolved_id" | "variants">) {
  write(toggleStar(read(), kind, instance, model));
}
