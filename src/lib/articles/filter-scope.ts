import {
  applyRange,
  resolvePeriod,
  type PeriodKey,
} from "@/lib/articles/period";

export type ArticleStatusFilter = "active" | "excluded" | "deleted" | "all";
export type ArticleChannelFilter =
  | "all"
  | "media_rss"
  | "google_alerts"
  | "google_news_seed"
  | "newsapi_ai"
  | "newsdata";

/** Filters that determine membership in the Articles panel, minus pagination. */
export type ArticleFilterScope = {
  q: string;
  channel: ArticleChannelFilter;
  neg: boolean;
  sflag: boolean;
  status: ArticleStatusFilter;
  period: PeriodKey;
  from: string | null;
  to: string | null;
};

/** Select-all always targets active rows, even if a caller tampers with input. */
export type ActiveArticleSelectionScope = Omit<ArticleFilterScope, "status">;

type Filterable<T> = {
  eq: (column: string, value: string | boolean) => T;
  not: (column: string, operator: string, value: null) => T;
  ilike: (column: string, value: string) => T;
  gte: (column: string, value: string) => T;
  lte: (column: string, value: string) => T;
};

/**
 * Applies the Articles panel's membership filters in one place.
 *
 * The page query and cross-page selection action share this function so
 * "Select all" cannot silently target a different set from the rows/count the
 * analyst is looking at.
 */
export function applyArticleFilterScope<T extends Filterable<T>>(
  query: T,
  scope: ArticleFilterScope
): T {
  let next = query;
  if (scope.status !== "all") next = next.eq("status", scope.status);
  if (scope.channel !== "all") next = next.eq("source_channel", scope.channel);
  if (scope.neg) next = next.not("matched_negative_keywords", "is", null);
  if (scope.sflag) next = next.eq("ai_sorting_flagged", true);
  if (scope.q) next = next.ilike("headline", `%${scope.q}%`);

  const range = resolvePeriod(scope.period, {
    from: scope.from,
    to: scope.to,
  });
  return applyRange(next, range);
}

export function activeSelectionScope(
  scope: ActiveArticleSelectionScope
): ArticleFilterScope {
  return { ...scope, status: "active" };
}
