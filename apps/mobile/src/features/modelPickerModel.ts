// What the shared model picker (ModelPicker.tsx) and the effort control show,
// kept pure so the rules are tested without a device (tests/model-picker.test.mjs).
import { findModel, modelChoices, type ModelChoice } from "../../../../packages/kybern-client/src/models.ts";
import type { ProviderModel } from "../../../../packages/kybern-client/src/types.ts";

/** "high" → "High", "xhigh" → "Extra high": one effort as a short segment label. */
export function effortLabel(effort: string): string {
  if (!effort) return "Default";
  const special: Record<string, string> = { xhigh: "Extra high", "x-high": "Extra high", max: "Max" };
  return special[effort.toLowerCase()] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * The effort control's segments: "Default" (the agent decides) and then each
 * supported effort once, in the agent's own order. Empty when there is nothing to
 * choose, so the control is left out.
 */
export function effortOptions(efforts: readonly (string | null | undefined)[] | null | undefined) {
  const seen = new Set<string>();
  const values = (efforts ?? []).filter((effort): effort is string => {
    if (!effort || seen.has(effort)) return false;
    seen.add(effort);
    return true;
  });
  if (!values.length) return [];
  return [{ value: "", label: "Default" }, ...values.map((value) => ({ value, label: effortLabel(value) }))];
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
