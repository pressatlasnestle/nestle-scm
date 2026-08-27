import {
  applyArticleFilters,
  type ArticleFilterScope,
} from "../../src/lib/articles/filter";

type Call = {
  method: string;
  column: string;
  operator?: string;
  value: unknown;
};

class Recorder {
  calls: Call[] = [];

  eq(column: string, value: string | boolean) {
    this.calls.push({ method: "eq", column, value });
    return this;
  }

  not(column: string, operator: string, value: string | null) {
    this.calls.push({ method: "not", column, operator, value });
    return this;
  }

  ilike(column: string, value: string) {
    this.calls.push({ method: "ilike", column, value });
    return this;
  }

  gte(column: string, value: string) {
    this.calls.push({ method: "gte", column, value });
    return this;
  }

  lte(column: string, value: string) {
    this.calls.push({ method: "lte", column, value });
    return this;
  }
}

function run(name: string, scope: ArticleFilterScope, expected: Call[]) {
  const recorder = applyArticleFilters(new Recorder(), scope);
  const actual = JSON.stringify(recorder.calls);
  const wanted = JSON.stringify(expected);
  if (actual !== wanted) {
    console.error(`FAIL  ${name}\n  wanted ${wanted}\n  actual ${actual}`);
    process.exitCode = 1;
    return;
  }
  console.log(`PASS  ${name}`);
}

run(
  "all-time default applies no filters",
  {
    q: "",
    channel: "all",
    neg: false,
    sflag: false,
    status: "all",
    period: "all",
    from: null,
    to: null,
  },
  []
);

run(
  "bulk scope exactly mirrors every active Article panel filter",
  {
    q: "Red Sea",
    channel: "media_rss",
    neg: true,
    sflag: true,
    status: "active",
    period: "custom",
    from: "2026-08-01",
    to: "2026-08-27",
  },
  [
    { method: "eq", column: "status", value: "active" },
    { method: "eq", column: "source_channel", value: "media_rss" },
    {
      method: "not",
      column: "matched_negative_keywords",
      operator: "is",
      value: null,
    },
    { method: "eq", column: "ai_sorting_flagged", value: true },
    { method: "ilike", column: "headline", value: "%Red Sea%" },
    {
      method: "not",
      column: "published_at",
      operator: "is",
      value: null,
    },
    { method: "gte", column: "published_at", value: "2026-08-01" },
    { method: "lte", column: "published_at", value: "2026-08-27" },
  ]
);

if (process.exitCode) process.exit(process.exitCode);
