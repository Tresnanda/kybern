// What the model sheet (ModelSheet.tsx) lists and how it names an effort,
// kept pure so the rules are tested without a device (tests/model-picker.test.mjs).
import { findModel, modelChoices, type ModelChoice } from "../../../../packages/kybern-client/src/models.ts";
import type { ProviderModel } from "../../../../packages/kybern-client/src/types.ts";

/** "high" → "High", "xhigh" → "Extra high": one effort as the sheet's short label. */
export function effortLabel(effort: string): string {
  if (!effort) return "Default";
  const special: Record<string, string> = { xhigh: "Extra high", "x-high": "Extra high", max: "Max" };
  return special[effort.toLowerCase()] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * The picker's rows for a query: the catalog with "Agent default" first (unless
 * the screen offers its own default), a selected model the catalog doesn't list,
 * and an exact ID to use when the query names one. `selectedId` is the row that
 * carries the checkmark: an alias resolves to its catalog row.
 */
export function modelPickerRows(
  catalog: readonly ProviderModel[],
  selected: string | null | undefined,
  query: string,
  { includeDefault = true }: { includeDefault?: boolean } = {},
): { rows: ModelChoice[]; customId: string | null; selectedId: string } {
  const { models, customId } = modelChoices(catalog, selected, query);
  return {
    rows: includeDefault ? models : models.filter((model) => model.id),
    customId,
    selectedId: findModel(catalog, selected)?.id ?? selected ?? "",
  };
}
