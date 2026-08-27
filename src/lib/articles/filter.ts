import { applyRange, resolvePeriod, type PeriodKey } from "./period";

/**
 * The filters that define the Article panel's result set. Pagination and sort
 * order are deliberately absent: selecting "all filtered" means the same rows
 * regardless of which page or ordering the analyst is currently viewing.
 */
export type ArticleFilterScope = {
  q: string;
  channel: string;
  neg: boolean;
  sflag: boolean;
  status: string;
  period: PeriodKey;
  from: string | null;
  to: string | null;
};

type Filterable<T> = {
  eq: (column: string, value: string | boolean) => T;
  not: (column: string, operator: string, value: string | null) => T;
  ilike: (column: string, pattern: string) => T;
  gte: (column: string, value: string) => T;
  lte: (column: string, value: string) => T;
};

/**
 * Applies the Article panel filters to any compatible Supabase query builder.
 * Both the visible-page query and the bulk mutation use this function, so a
 * bulk action cannot silently operate on a different set than the UI shows.
 */
export function applyArticleFilters<T extends Filterable<T>>(
  query: T,
  scope: ArticleFilterScope
): T {
  let filtered = query;

  if (scope.status !== "all") filtered = filtered.eq("status", scope.status);
  if (scope.channel !== "all") {
    filtered = filtered.eq("source_channel", scope.channel);
  }
  if (scope.neg) {
    filtered = filtered.not("matched_negative_keywords", "is", null);
  }
  if (scope.sflag) filtered = filtered.eq("ai_sorting_flagged", true);
  if (scope.q) filtered = filtered.ilike("headline", `%${scope.q}%`);

  const range = resolvePeriod(scope.period, {
    from: scope.from,
    to: scope.to,
  });
  return applyRange(filtered, range);
}
