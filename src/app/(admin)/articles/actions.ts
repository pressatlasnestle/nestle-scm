"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getSessionContext } from "@/lib/auth";
import { toActionError, type ActionResult } from "@/lib/actions/result";
import { codeArticles } from "@/lib/analysis/coding";
import {
  activeSelectionScope,
  applyArticleFilterScope,
  type ActiveArticleSelectionScope,
} from "@/lib/articles/filter-scope";
import {
  countCodingCandidates,
  loadCodingCandidates,
  MAX_CODING_BATCH,
  type CodingScope,
} from "@/lib/analysis/coding-batch";

const PATH = "/articles";
const SELECT_IDS_PAGE_SIZE = 1000;
// UUID filters are encoded into the PostgREST request URL. Batching keeps a
// genuine cross-page selection below common proxy URL limits.
const STATUS_CHANGE_BATCH_SIZE = 100;

type StatusChange = "excluded" | "deleted";
const AUDIT_ACTION: Record<StatusChange, string> = {
  excluded: "article.exclude",
  deleted: "article.delete",
};

async function changeStatus(
  ids: string[],
  status: StatusChange
): Promise<ActionResult & { count?: number }> {
  const ctx = await getSessionContext();
  // Independent authorization check. RLS also enforces can_curate() on the
  // update, but gate here too so read users get a clean error and no audit row.
  if (!ctx.canCurate) {
    return { ok: false, error: "You don't have permission to do that." };
  }
  if (ids.length === 0) return { ok: false, error: "Nothing selected." };

  const supabase = await createClient();
  const uniqueIds = [...new Set(ids)];
  const changed: { id: string; headline: string }[] = [];
  const changedAt = new Date().toISOString();

  // Soft status change — never a row delete. dedup_key must survive as a
  // tombstone so the ingestion pipeline never re-captures the story.
  for (let offset = 0; offset < uniqueIds.length; offset += STATUS_CHANGE_BATCH_SIZE) {
    const batch = uniqueIds.slice(offset, offset + STATUS_CHANGE_BATCH_SIZE);
    const { data, error } = await supabase
      .from("articles")
      .update({
        status,
        status_changed_by: ctx.userId,
        status_changed_at: changedAt,
      })
      .in("id", batch)
      .select("id, headline");

    if (error) {
      if (changed.length > 0) revalidatePath(PATH);
      return {
        ok: false,
        count: changed.length,
        error:
          changed.length > 0
            ? `${toActionError(error)} ${changed.length} article(s) changed before the operation stopped.`
            : toActionError(error),
      };
    }
    changed.push(...(data ?? []));
  }

  if (changed.length > 0) {
    // One audit row PER article, even for a bulk action — accountability stays
    // per-article.
    const rows = changed.map((a) => ({
      actor_id: ctx.userId,
      action: AUDIT_ACTION[status],
      target_type: "article",
      target_id: a.id,
      metadata: { headline: a.headline, status },
    }));
    await supabase.from("audit_log").insert(rows);
  }

  revalidatePath(PATH);
  return { ok: true, count: changed.length };
}

export async function excludeArticle(id: string): Promise<ActionResult> {
  return changeStatus([id], "excluded");
}

export async function deleteArticle(id: string): Promise<ActionResult> {
  return changeStatus([id], "deleted");
}

export async function bulkExcludeArticles(
  ids: string[]
): Promise<ActionResult & { count?: number }> {
  return changeStatus(ids, "excluded");
}

/**
 * Returns every active article ID in the panel's current filtered view.
 *
 * The table itself is intentionally paginated, so the client cannot derive
 * this set from rendered rows. The same filter builder powers the page query
 * and this action; the only extra rule here is that cross-page selection is
 * always active-only, regardless of client input.
 */
export async function selectAllActiveArticleIds(
  scope: ActiveArticleSelectionScope
): Promise<
  | { ok: true; ids: string[] }
  | { ok: false; error: string }
> {
  const ctx = await getSessionContext();
  if (!ctx.canCurate) {
    return { ok: false, error: "You don't have permission to do that." };
  }

  try {
    const supabase = await createClient();
    const ids: string[] = [];
    const activeScope = activeSelectionScope(scope);

    for (let offset = 0; ; offset += SELECT_IDS_PAGE_SIZE) {
      const { data, error } = await applyArticleFilterScope(
        supabase.from("articles").select("id"),
        activeScope
      )
        .order("id", { ascending: true })
        .range(offset, offset + SELECT_IDS_PAGE_SIZE - 1);

      if (error) return { ok: false, error: toActionError(error) };
      const page = data ?? [];
      ids.push(...page.map((article) => article.id));
      if (page.length < SELECT_IDS_PAGE_SIZE) break;
    }

    return { ok: true, ids };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not select the articles.",
    };
  }
}

// ---------------------------------------------------------------------------
// Stage 2 — AI coding
// ---------------------------------------------------------------------------

/**
 * How many articles an AI Analysis run would code under the current filters.
 * Called when the confirm modal opens, so the number quoted to the analyst is
 * produced by the same selection the run will use — not an estimate.
 */
export async function countArticlesToCode(
  scope: CodingScope
): Promise<
  | {
      ok: true;
      count: number;
      skippedFlagged: number;
      awaitingSorting: number;
      cap: number;
    }
  | { ok: false; error: string }
> {
  const ctx = await getSessionContext();
  if (!ctx.canCurate) {
    return { ok: false, error: "You don't have permission to do that." };
  }

  try {
    // The caller's own client: counting is a read, and it should be subject to
    // the same RLS the panel is. Only the run itself needs service role.
    const supabase = await createClient();
    const counts = await countCodingCandidates(supabase, scope);
    return {
      ok: true,
      count: counts.codable,
      skippedFlagged: counts.skippedFlagged,
      awaitingSorting: counts.awaitingSorting,
      cap: MAX_CODING_BATCH,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not count articles.",
    };
  }
}

export type CodingRunResult = ActionResult & {
  processed?: number;
  failed?: number;
  remaining?: number;
};

/**
 * Runs Stage 2 coding over the currently filtered, still-active, not-yet-coded
 * set. Curate or admin only.
 *
 * Uses the service-role client because get_integration_secret() — the Vault
 * decrypt for the Gemini key — is granted to service_role alone. The
 * authorisation check above is therefore the real gate and runs BEFORE the
 * admin client is constructed, exactly as the ingestion route does it.
 */
export async function runAiCoding(scope: CodingScope): Promise<CodingRunResult> {
  const ctx = await getSessionContext();
  if (!ctx.canCurate) {
    return { ok: false, error: "You don't have permission to do that." };
  }

  try {
    const admin = createAdminClient();
    const { rows, total } = await loadCodingCandidates(admin, scope);

    if (rows.length === 0) {
      return { ok: false, error: "Nothing to code in this view." };
    }

    const summary = await codeArticles(admin, rows);

    // One audit row per run, not per article: coding is an annotation, not a
    // status change, and a row per article would swamp the log for no
    // accountability gain — unlike exclusion, which is per-article by design.
    await admin.from("audit_log").insert({
      actor_id: ctx.userId,
      action: "article.ai_coding",
      target_type: "articles",
      target_id: null,
      metadata: {
        scope,
        candidates: total,
        processed: summary.processed,
        failed: summary.failed,
        by_tier: summary.byTier,
      },
    });

    revalidatePath(PATH);

    return {
      ok: true,
      processed: summary.processed,
      failed: summary.failed,
      // Candidates beyond the cap, plus anything that errored — both are still
      // pending and both are picked up by running again.
      remaining: Math.max(0, total - summary.processed),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "AI coding failed.",
    };
  }
}
