import { fuzzyRank } from "./completion";
import type { ModelOption } from "./deps";
import type { SelectRow } from "./select";

/**
 * The rows of `/model` and `/effort` (§5.9.1). Kept out of the controller so
 * they are testable without a terminal, and because the controller is long
 * enough already.
 */

/** Over the `/model` search and the `/effort` list: which key also keeps the pick. */
export const PICKER_KEYS = "Enter saves as default · Ctrl+S this session only";

/** The portable levels, in order. `max` is not one: the SDK's enum stops at `xhigh`. */
export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: string): value is EffortLevel {
  return (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * What `/effort` offers: the levels the catalog lists that can be sent, or all
 * of them when it lists none it knows. The catalog shapes the menu and never
 * refuses a level typed by hand.
 */
export function effortLevels(listed: readonly string[] | undefined): EffortLevel[] {
  const known = EFFORT_LEVELS.filter((level) => listed?.includes(level) === true);
  return known.length === 0 ? [...EFFORT_LEVELS] : known;
}

export function effortRows(
  listed: readonly string[] | undefined,
  current: string | undefined,
  query: string,
): SelectRow<string>[] {
  const rows: SelectRow<string>[] = [
    { value: "default", label: "default", hint: current === undefined ? "in use" : "the profile's, else the provider's" },
    ...effortLevels(listed).map((level) => ({
      value: level,
      label: level,
      ...(level === current ? { hint: "in use" } : {}),
    })),
  ];
  return fuzzyRank(rows, query, (row) => row.value);
}

function tokens(limit: number): string {
  return limit >= 1_000_000
    ? `${String(Number((limit / 1_000_000).toFixed(2)))}M`
    : `${String(Math.round(limit / 1_000))}k`;
}

const dollars = (price: number): string => `$${String(Number(price.toFixed(2)))}`;

function hintFor(option: ModelOption): string {
  if (option.profile === true) return "profile";
  const parts: string[] = [];
  if (option.name !== undefined) parts.push(option.name);
  if (option.contextLimit !== undefined) parts.push(tokens(option.contextLimit));
  if (option.inputPrice !== undefined && option.outputPrice !== undefined) {
    parts.push(`${dollars(option.inputPrice)}/${dollars(option.outputPrice)}`);
  }
  const levels = option.efforts?.filter(isEffortLevel);
  if (levels !== undefined && levels.length > 0) parts.push(levels.join("/"));
  return parts.join(" · ");
}

/**
 * Profiles first — somebody named them on purpose — then the catalog, newest
 * first while nothing is typed. Typed, it is one ranked list: a profile that
 * does not match has no claim to the top.
 */
export function modelRows(options: readonly ModelOption[], query: string): SelectRow<string>[] {
  const ordered =
    query === ""
      ? [
          ...options.filter((option) => option.profile === true),
          ...options
            .filter((option) => option.profile !== true)
            .sort(
              (left, right) =>
                (right.releaseDate ?? "").localeCompare(left.releaseDate ?? "") ||
                left.ref.localeCompare(right.ref),
            ),
        ]
      : fuzzyRank(options, query, (option) => `${option.ref} ${option.name ?? ""}`);

  return ordered.map((option) => ({ value: option.ref, label: option.ref, hint: hintFor(option) }));
}
