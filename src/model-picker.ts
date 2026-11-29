/**
 * Model picker for the settings card.
 *
 * A free-text "one id per line" box is a bad fit for this relay: the catalog
 * rotates with upstream capacity, and a hand-typed list silently goes stale
 * (a month-old entry keeps offering a model the relay retired). WorkBuddy's
 * card solves the same problem with a checkbox per model, so this follows it:
 *
 *   [刷新]  -> reads the relay's live catalog (Host side: it needs the `pi (...)`
 *              User-Agent the browser cannot send)
 *   [x] model  -> toggles that id in `customModels`
 *
 * `customModels` stays the single durable value (a plain `string[]` in the
 * settings section), so there is no second source of truth: the checkboxes are
 * just a different editor for that one array.
 *
 * Models the relay advertises but the user has hidden are still listed — greyed
 * with an unchecked box — because "available upstream" and "offered in DSH" are
 * two different questions.
 *
 * @module dsh-agentrouter-connect/model-picker
 */

import type { AgentRouterModelInfo } from './catalog.ts';

/** One row in the picker. */
export interface ModelRowView {
  id: string;
  name: string;
  checked: boolean;
  /** Advertised by the relay but not in the user's selection. */
  available: boolean;
  contextWindow?: number;
  maxTokens?: number;
  protocols?: readonly string[];
  /** Set when the id is not in the seed/catalog tables and had to be inferred. */
  inferred?: boolean;
}

/**
 * Merge three sources into the rows the picker renders.
 *
 * Precedence for *what is selected* is the user's `customModels`; precedence for
 * *what is advertised* is the relay catalog; the seed table supplies capacity
 * metadata for ids that the catalog happens to omit.
 * @param selected - the current `customModels` value.
 * @param advertised - ids the relay reported (live or cached).
 * @param catalog - the resolved model table (seed + inference).
 * @returns rows in announcement order: selected first, then the rest.
 */
export function buildModelRows(
  selected: readonly string[],
  advertised: readonly string[],
  catalog: readonly AgentRouterModelInfo[],
): ModelRowView[] {
  const selectedSet = new Set(selected.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const meta = new Map(catalog.map((m) => [m.id.toLowerCase(), m]));
  const rows: ModelRowView[] = [];
  const seen = new Set<string>();

  const push = (rawId: string, available: boolean) => {
    const id = rawId.trim();
    if (!id) return;
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const info = meta.get(key);
    rows.push({
      id,
      name: info?.name ?? id,
      checked: selectedSet.has(key),
      available,
      ...(info ? { contextWindow: info.contextWindow, maxTokens: info.maxTokens } : {}),
      ...(info?.protocols ? { protocols: info.protocols } : {}),
      ...(info ? {} : { inferred: true }),
    });
  };

  // 1. Everything the relay advertises.
  for (const id of advertised) push(id, true);
  // 2. Anything the user selected that the relay did not advertise: keep it
  //    visible and checked, so a temporarily-missing model is never silently
  //    dropped from the user's selection.
  for (const id of selected) push(id, false);

  return rows;
}

/**
 * Apply one checkbox toggle to a selection list.
 * @param selected - current selection.
 * @param id - the model id toggled.
 * @param checked - the box's new state.
 * @returns the next selection, preserving the existing order and appending new ids.
 */
export function toggleModel(selected: readonly string[], id: string, checked: boolean): string[] {
  const key = id.trim().toLowerCase();
  const existing = selected.filter((s) => s.trim().toLowerCase() !== key);
  return checked ? [...existing, id.trim()] : existing;
}
