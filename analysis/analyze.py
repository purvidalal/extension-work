"""
AI Co-Writing Extension analysis: compare how participants in each AI-assistance condition
use suggestions, and how AI-assisted text differs from what people write themselves.

Usage
-----
  # 1) From CSVs exported in Supabase (Table Editor -> participants / events -> Export -> CSV)
  python analyze.py --participants participants.csv --events events.csv

  # 2) Straight from Supabase, using the SECRET key (never put this key in the extension)
  export SUPABASE_URL=https://YOUR-PROJECT.supabase.co
  export SUPABASE_SERVICE_KEY=...        # Project Settings -> API -> service_role / secret key
  python analyze.py --supabase

  # 3) Synthetic data, to see what the output looks like before you have real data
  python analyze.py --demo

Add --exclude-test to drop participants enrolled through the researcher test tools.
Outputs a printed report plus results/summary_by_condition.csv and results/acceptance_by_condition.png.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats

RNG = np.random.default_rng(42)
OUT = Path(__file__).resolve().parent / "results"
COND_ORDER = ["autocomplete", "perspective"]
COLORS = {"autocomplete": "#257de0", "perspective": "#f47230"}  # categorical slots 1 and 2


# ----------------------------------------------------------------------------- loading
def load_csv(participants_path: str, events_path: str):
    return pd.read_csv(participants_path), pd.read_csv(events_path)


def _supabase_get(table: str) -> pd.DataFrame:
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_KEY")
    if not url or not key:
        sys.exit("Set SUPABASE_URL and SUPABASE_SERVICE_KEY first (see the docstring at the top).")
    headers = {"apikey": key}
    if not key.startswith("sb_"):
        headers["Authorization"] = f"Bearer {key}"
    rows, page = [], 1000
    while True:  # PostgREST returns at most ~1000 rows per request, so page through
        req = urllib.request.Request(
            f"{url}/rest/v1/{table}?select=*&order=created_at.asc&limit={page}&offset={len(rows)}",
            headers=headers,
        )
        with urllib.request.urlopen(req) as resp:
            batch = json.load(resp)
        rows.extend(batch)
        if len(batch) < page:
            return pd.DataFrame(rows)


def load_supabase():
    return _supabase_get("participants"), _supabase_get("events")


WORDS = ("the policy people actually think about this point because data shows most of us "
         "would agree that cost matters more than speed but honestly it depends on where you live "
         "and how much time you have so maybe a better question is what we want long term").split()


def _sentence(n):
    return " ".join(RNG.choice(WORDS, size=n))


def make_demo_data(n_participants: int = 200):
    """Synthetic data with a built-in difference between arms. NOT real results."""
    parts, events = [], []
    for _ in range(n_participants):
        pid = str(RNG.integers(1e15))
        cond = RNG.choice(COND_ORDER)
        parts.append({"participant_id": pid, "condition": cond, "is_test": False})
        p_accept = RNG.beta(3.2, 6.8) if cond == "autocomplete" else RNG.beta(2.0, 8.0)
        p_keep = 0.7 if cond == "autocomplete" else 0.5
        for _s in range(RNG.poisson(4) + 1):
            sid = str(RNG.integers(1e15))
            draft = _sentence(RNG.integers(8, 30))
            final_parts = [draft]
            for _k in range(RNG.poisson(2)):
                gid = str(RNG.integers(1e15))
                sugg = _sentence(RNG.integers(6, 14) if cond == "autocomplete" else RNG.integers(12, 25))
                base = dict(participant_id=pid, condition=cond, session_id=sid, suggestion_id=gid)
                events.append({**base, "event_type": "suggestion_shown", "draft_text": " ".join(final_parts),
                               "suggestion_text": sugg, "latency_ms": int(RNG.normal(900, 250))})
                u = RNG.random()
                if u < p_accept:
                    events.append({**base, "event_type": "suggestion_accepted"})
                    if RNG.random() < p_keep:
                        final_parts.append(sugg)
                        events.append({**base, "event_type": "suggestion_kept", "edit_similarity": 1.0})
                    else:
                        keep = RNG.uniform(0.2, 0.9)
                        w = sugg.split()
                        final_parts.append(" ".join(w[: max(1, int(len(w) * keep))]))
                        events.append({**base, "event_type": "suggestion_edited", "edit_similarity": round(keep, 3)})
                elif u < p_accept + 0.3:
                    events.append({**base, "event_type": "suggestion_dismissed"})
                else:
                    events.append({**base, "event_type": "suggestion_ignored"})
                final_parts.append(_sentence(RNG.integers(3, 12)))
            events.append(dict(participant_id=pid, condition=cond, session_id=sid,
                               event_type="draft_ended", final_text=" ".join(final_parts)))
    return pd.DataFrame(parts), pd.DataFrame(events)


# ----------------------------------------------------------------------------- shaping
def build_suggestions(events: pd.DataFrame) -> pd.DataFrame:
    """One row per suggestion shown, with what the writer did with it."""
    shown = events[events.event_type == "suggestion_shown"][
        ["suggestion_id", "participant_id", "condition", "session_id", "draft_text", "suggestion_text", "latency_ms"]
    ].drop_duplicates("suggestion_id")

    resolution = (
        events[events.event_type.isin(["suggestion_accepted", "suggestion_dismissed", "suggestion_ignored"])]
        .drop_duplicates("suggestion_id")  # first resolution wins
        .set_index("suggestion_id")["event_type"].str.replace("suggestion_", "", regex=False)
    )
    after = (
        events[events.event_type.isin(["suggestion_kept", "suggestion_edited"])]
        .drop_duplicates("suggestion_id").set_index("suggestion_id")
    )
    s = shown.set_index("suggestion_id")
    s["outcome"] = resolution.reindex(s.index).fillna("ignored")  # never resolved = left on screen
    s["after_accept"] = after["event_type"].str.replace("suggestion_", "", regex=False).reindex(s.index)
    s["edit_similarity"] = pd.to_numeric(after["edit_similarity"], errors="coerce").reindex(s.index)
    s["accepted"] = (s.outcome == "accepted").astype(int)
    return s.reset_index()


def bootstrap_mean_ci(x, n=5000, alpha=0.05):
    x = np.asarray(x, dtype=float)
    if len(x) < 2:
        return (np.nan, np.nan)
    means = RNG.choice(x, size=(n, len(x)), replace=True).mean(axis=1)
    return tuple(np.quantile(means, [alpha / 2, 1 - alpha / 2]))


def fmt_p(p: float) -> str:
    return "p < 0.0001" if p < 1e-4 else f"p = {p:.4f}"


def words(text) -> list[str]:
    return re.findall(r"[\w']+", str(text).lower()) if isinstance(text, str) else []


def ngrams(texts, n=2) -> list[tuple]:
    return [tuple(w[i:i + n]) for t in texts for w in [words(t)] for i in range(len(w) - n + 1)]


def distinct_n(grams: list[tuple], k: int) -> float:
    """Share of unique n-grams in a random sample of k n-grams: a simple wording-diversity proxy.
    Corpora are subsampled to the same k because the raw ratio falls as a corpus grows."""
    if k < 1 or len(grams) < k:
        return np.nan
    idx = RNG.choice(len(grams), size=k, replace=False)
    return len({grams[i] for i in idx}) / k


# ----------------------------------------------------------------------------- analysis
def analyze(participants: pd.DataFrame, events: pd.DataFrame, exclude_test: bool, demo: bool):
    OUT.mkdir(exist_ok=True)
    banner = "SYNTHETIC DEMO DATA: these numbers are made up to show the pipeline." if demo else ""
    if banner:
        print("=" * len(banner), banner, "=" * len(banner), sep="\n")

    if "is_test" in participants and exclude_test:
        test_ids = set(participants.loc[participants.is_test.astype(str).str.lower() == "true", "participant_id"])
        events = events[~events.participant_id.isin(test_ids)]
        print(f"Excluded {len(test_ids)} test participant(s).")

    events = events[events.event_type != "setup_test"]
    sug = build_suggestions(events)
    if sug.empty:
        sys.exit("No suggestions have been shown yet, so there is nothing to compare.")

    # Participant-level acceptance: the unit of randomization is the participant, so
    # comparisons are made on participant averages rather than pooling suggestions
    # (pooling would treat a heavy user's 200 suggestions as 200 independent people).
    per_p = (sug.groupby(["participant_id", "condition"])
             .agg(n_shown=("accepted", "size"), accept_rate=("accepted", "mean")).reset_index())

    rows = []
    for cond in COND_ORDER:
        s, p = sug[sug.condition == cond], per_p[per_p.condition == cond]
        if s.empty:
            continue
        acc = s[s.outcome == "accepted"]
        lo, hi = bootstrap_mean_ci(p.accept_rate)
        rows.append({
            "condition": cond,
            "participants": len(p),
            "suggestions_shown": len(s),
            "accepted_pct_pooled": 100 * s.accepted.mean(),
            "dismissed_pct": 100 * (s.outcome == "dismissed").mean(),
            "ignored_pct": 100 * (s.outcome == "ignored").mean(),
            "mean_participant_accept_rate": p.accept_rate.mean(),
            "ci95_low": lo,
            "ci95_high": hi,
            "kept_verbatim_pct_of_accepted": 100 * (acc.after_accept == "kept").mean() if len(acc) else np.nan,
            "mean_words_retained_when_edited": acc.loc[acc.after_accept == "edited", "edit_similarity"].mean(),
            "median_latency_ms": pd.to_numeric(s.latency_ms, errors="coerce").median(),
        })
    summary = pd.DataFrame(rows)
    summary.to_csv(OUT / "summary_by_condition.csv", index=False)

    pd.set_option("display.width", 140, "display.max_columns", 20, "display.float_format", "{:.3f}".format)
    print("\n1. How suggestions were used, by condition\n")
    print(summary.set_index("condition").T.to_string())

    # ---- treatment comparison
    print("\n2. Does acceptance differ between conditions?\n")
    a = per_p.loc[per_p.condition == COND_ORDER[0], "accept_rate"].to_numpy()
    b = per_p.loc[per_p.condition == COND_ORDER[1], "accept_rate"].to_numpy()
    if min(len(a), len(b)) < 2:
        print("   Need at least 2 participants with suggestions in each condition to test a difference.\n"
              "   (Tip: use 'Researcher tools -> Re-enroll' in the extension settings to pilot both arms.)")
    else:
        diff = a.mean() - b.mean()
        boot = (RNG.choice(a, (5000, len(a))).mean(1) - RNG.choice(b, (5000, len(b))).mean(1))
        t = stats.ttest_ind(a, b, equal_var=False)
        u = stats.mannwhitneyu(a, b)
        print(f"   Difference in mean participant acceptance ({COND_ORDER[0]} - {COND_ORDER[1]}): "
              f"{diff:+.3f}  (95% bootstrap CI {np.quantile(boot, .025):+.3f} to {np.quantile(boot, .975):+.3f})")
        print(f"   Welch t-test: t = {t.statistic:.2f}, {fmt_p(t.pvalue)}   |   Mann-Whitney U: {fmt_p(u.pvalue)}")
        if min(len(a), len(b)) < 20:
            print("   Caution: fewer than 20 participants in an arm; treat this as a pipeline check, not a finding.")

    # ---- text: AI-assisted vs human-written
    print("\n3. Text: AI suggestions vs what people wrote themselves\n")
    drafts = events[events.event_type == "draft_ended"][["session_id", "condition", "final_text"]].dropna()
    sug["sugg_words"] = sug.suggestion_text.map(lambda t: len(words(t)))
    sug["ai_words_in_final"] = np.where(
        sug.outcome == "accepted", sug.sugg_words * sug.edit_similarity.fillna(1.0), 0.0)
    ai_by_session = sug.groupby("session_id").ai_words_in_final.sum()
    drafts["final_words"] = drafts.final_text.map(lambda t: len(words(t)))
    drafts["ai_share"] = (ai_by_session.reindex(drafts.session_id).fillna(0).to_numpy()
                          / drafts.final_words.replace(0, np.nan)).clip(upper=1)

    corpora = {(c, kind): ngrams(sug.loc[sug.condition == c, col].dropna())
               for c in COND_ORDER for kind, col in (("human", "draft_text"), ("ai", "suggestion_text"))}
    k = min((len(g) for g in corpora.values() if g), default=0)
    text_rows = []
    for cond in COND_ORDER:
        s, d = sug[sug.condition == cond], drafts[drafts.condition == cond]
        if s.empty:
            continue
        text_rows.append({
            "condition": cond,
            "drafts": len(d),
            "mean_final_words": d.final_words.mean(),
            "mean_ai_share_of_final_text": d.ai_share.mean(),
            "human_draft_distinct2": distinct_n(corpora[(cond, "human")], k),
            "ai_suggestion_distinct2": distinct_n(corpora[(cond, "ai")], k),
        })
    print(pd.DataFrame(text_rows).set_index("condition").T.to_string())
    print(f"\n   distinct-2 = unique word pairs / word pairs, on equal samples of {k} pairs (higher = more varied wording).")
    print("   Next step for the real study: sentence embeddings to compare idea diversity, plus a\n"
          "   classifier for comment quality (substance, civility) as outcomes.")

    plot(summary, per_p, demo)
    print(f"\nSaved {OUT / 'summary_by_condition.csv'} and {OUT / 'acceptance_by_condition.png'}")


# ----------------------------------------------------------------------------- figure
def plot(summary: pd.DataFrame, per_p: pd.DataFrame, demo: bool):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig, ax = plt.subplots(figsize=(6.4, 4.2), dpi=200)
    x = np.arange(len(summary))
    means = summary.mean_participant_accept_rate.to_numpy()
    lo = means - summary.ci95_low.to_numpy()
    hi = summary.ci95_high.to_numpy() - means
    ax.bar(x, means, width=0.5, color=[COLORS[c] for c in summary.condition], zorder=2)
    ax.errorbar(x, means, yerr=[np.nan_to_num(lo), np.nan_to_num(hi)], fmt="none",
                ecolor="#333333", elinewidth=1.2, capsize=5, zorder=3)
    for xi, (m, n) in enumerate(zip(means, summary.participants)):
        ax.annotate(f"{m:.0%}", (xi, m), xytext=(14, 4), textcoords="offset points",
                    fontsize=10, color="#222222", fontweight="bold")
        ax.annotate(f"n = {n} participants", (xi, 0), xytext=(0, -30), textcoords="offset points",
                    ha="center", fontsize=8.5, color="#666666")

    ax.set_xticks(x, [c.capitalize() for c in summary.condition], fontsize=10.5)
    ax.yaxis.set_major_formatter(matplotlib.ticker.PercentFormatter(1.0, decimals=0))
    ax.set_ylim(0, max(0.05, np.nanmax(summary.ci95_high.fillna(means.max()))) * 1.25)
    ax.set_ylabel("Suggestions accepted (participant mean)", fontsize=9.5, color="#444444")
    title = "Acceptance of AI suggestions by condition"
    ax.set_title(title + ("\nSYNTHETIC DEMO DATA" if demo else ""), fontsize=12, loc="left",
                 color="#c0392b" if demo else "#111111")
    ax.grid(axis="y", color="#e6e6e6", linewidth=0.8, zorder=0)
    for side in ("top", "right", "left"):
        ax.spines[side].set_visible(False)
    ax.spines["bottom"].set_color("#bbbbbb")
    ax.tick_params(axis="y", length=0, labelcolor="#666666")
    fig.text(0.01, 0.01, "Bars: mean of per-participant acceptance rates. Whiskers: 95% bootstrap CI over participants.",
             fontsize=7.5, color="#777777")
    fig.tight_layout(rect=(0, 0.04, 1, 1))
    fig.savefig(OUT / "acceptance_by_condition.png")
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--demo", action="store_true", help="run on synthetic data")
    src.add_argument("--supabase", action="store_true", help="fetch from Supabase with the service key")
    src.add_argument("--events", help="events CSV exported from Supabase")
    ap.add_argument("--participants", help="participants CSV exported from Supabase (with --events)")
    ap.add_argument("--exclude-test", action="store_true", help="drop researcher test participants")
    args = ap.parse_args()

    if args.demo:
        participants, events = make_demo_data()
    elif args.supabase:
        participants, events = load_supabase()
    else:
        if not args.participants:
            ap.error("--events needs --participants too")
        participants, events = load_csv(args.participants, args.events)

    analyze(participants, events, args.exclude_test, args.demo)


if __name__ == "__main__":
    main()
