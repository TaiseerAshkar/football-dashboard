"use client";

import { useEffect, useRef, useState } from "react";
import { newsImpact, type TeamAbsences } from "@/lib/teamNews";
import { checkSavedParlays, loadCreditBalance, loadExtraOdds } from "@/app/parlay/actions";
import { explain, type TeamForm } from "@/lib/explain";
import {
  loadSaved,
  newId,
  signature,
  storeSaved,
  type LegResult,
  type SavedParlay,
  type SavedStatus,
} from "@/lib/saved";
import type { ExtraMarket, ExtraRequest, Leg, LegKind } from "@/lib/odds";
import { shareParlay, type SharedParlay } from "@/lib/share";

type Built = {
  picks: Leg[];
  odds: number;
  chance: number;
  avgLeg: number;
  close: boolean;
  name: string;
  blurb: string;
  tried: string[]; // bets already offered for a swap, so Swap never repeats itself
};

// 1,234.50 style, so big payouts stay readable and compact
const fmt2 = (n: number) => n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const TARGETS = [2, 3, 5, 10, 20, 50, 100, 150, 300];
const MAX_GAMES = 30;
// Extra prices cost 1 credit per match, so only the most promising matches get them.
const CAP_PER_MARKET = 15;

// Same list as in lib/odds.ts (that file is server-only, so it is repeated here).
const PLAYER_SPORTS = [
  "soccer_epl",
  "soccer_spain_la_liga",
  "soccer_germany_bundesliga",
  "soccer_italy_serie_a",
  "soccer_france_ligue_one",
];

const KIND_MARKET: Partial<Record<LegKind, ExtraMarket>> = {
  dc: "double_chance",
  btts: "btts",
  lines: "alternate_totals",
  player: "player",
};

const TYPES: { kind: LegKind; label: string; hint: string; credits?: boolean }[] = [
  { kind: "result", label: "Match result", hint: "Win or draw" },
  { kind: "goals", label: "Over/under goals", hint: "Main line, usually 2.5" },
  { kind: "dc", label: "Double chance", hint: "Team or draw", credits: true },
  { kind: "btts", label: "Both teams to score", hint: "Yes or no", credits: true },
  { kind: "lines", label: "More goal lines", hint: "Over 1.5, 3.5 and more", credits: true },
  { kind: "player", label: "Player to score", hint: "US bookmaker prices, 5 leagues only", credits: true },
];

// Kick-off in the viewer's own time zone (this only renders after a click, so
// there is no server/browser mismatch).
const formatKickoff = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

// yyyy-mm-dd in the viewer's local time zone, for the date inputs.
const localDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);


const shuffle = <T,>(xs: T[]) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

// Random search: pick n different matches, then repeatedly swap legs to lower the
// score (which always includes landing on the target odds). Keeps the best of
// many tries. Legs cheaper than `minOdds` are ignored, so a strategy can refuse
// to pad the parlay with near-certain 1.02 legs.
function search(
  legs: Leg[],
  n: number,
  lo: number, // ln of the lowest acceptable total odds
  hi: number, // ln of the highest acceptable total odds
  minOdds: number,
  pinned: Set<string>, // matches that must be in the parlay
  score: (sel: Leg[]) => number,
): Leg[] | null {
  let pool = legs.filter((l) => l.odds >= minOdds || pinned.has(l.matchId));
  if (new Set(pool.map((l) => l.matchId)).size < n) pool = legs; // too few matches: relax the minimum
  const matchIds = [...new Set(pool.map((l) => l.matchId))];
  if (matchIds.length < n) return null;

  const mid = (lo + hi) / 2; // aim for the middle of the range
  const g = mid / n; // ideal log-odds per leg
  const byMatch = new Map<string, Leg[]>();
  for (const p of pool) byMatch.set(p.matchId, [...(byMatch.get(p.matchId) ?? []), p]);

  let best: Leg[] | null = null;
  let bestScore = Infinity;
  for (let attempt = 0; attempt < 200; attempt++) {
    const pins = matchIds.filter((id) => pinned.has(id));
    const ids = [...pins, ...shuffle(matchIds.filter((id) => !pinned.has(id))).slice(0, n - pins.length)];
    let sel = ids.map((id) => {
      const options = byMatch.get(id)!;
      const want = g + (Math.random() - 0.5) * 0.3;
      return options.reduce((a, b) =>
        Math.abs(Math.log(a.odds) - want) <= Math.abs(Math.log(b.odds) - want) ? a : b,
      );
    });
    for (let pass = 0; pass < 40; pass++) {
      const i = Math.floor(Math.random() * n);
      const used = new Set(sel.filter((_, k) => k !== i).map((p) => p.matchId));
      // a pinned match stays; only its bet can change
      const candidates = pinned.has(sel[i].matchId)
        ? pool.filter((p) => p.matchId === sel[i].matchId)
        : pool.filter((p) => !used.has(p.matchId));
      const trial = sel.map((p, k) =>
        k === i ? candidates[Math.floor(Math.random() * candidates.length)] : p,
      );
      // also try the single best fix for this slot
      const others = sel.reduce((s, p, k) => (k === i ? s : s + Math.log(p.odds)), 0);
      const need = mid - others;
      const fix = candidates.reduce((a, b) =>
        Math.abs(Math.log(a.odds) - need) <= Math.abs(Math.log(b.odds) - need) ? a : b,
      );
      const fixed = sel.map((p, k) => (k === i ? fix : p));
      for (const option of [fixed, trial]) {
        if (score(option) < score(sel)) sel = option;
      }
    }
    const s = score(sel);
    if (s < bestScore) {
      bestScore = s;
      best = sel;
    }
  }
  return best;
}

const logSum = (sel: Leg[]) => sel.reduce((s, p) => s + Math.log(p.odds), 0);
const riskOf = (sel: Leg[]) => sel.reduce((s, p) => s - Math.log(p.prob), 0); // lower = safer

// Works out the totals for a chosen set of legs.
function finish(picks: Leg[], name: string, blurb: string, low: number, high: number, tried: string[] = []): Built {
  const sorted = [...picks].sort((a, b) => a.date.localeCompare(b.date));
  const odds = sorted.reduce((s, p) => s * p.odds, 1);
  const chance = sorted.reduce((s, p) => s * p.prob, 1);
  const avgLeg = sorted.reduce((s, p) => s + p.prob, 0) / sorted.length;
  const tolerance = low === high ? 0.15 : 0.03; // a fixed number is allowed more slack than a range
  const t = Math.log(odds);
  return {
    picks: sorted,
    odds,
    chance,
    avgLeg,
    close: t >= Math.log(low) - tolerance && t <= Math.log(high) + tolerance,
    name,
    blurb,
    tried,
  };
}

// Three genuinely different ideas for the same games and total odds.
// `centre` (ln of a single wanted total, like x3) pulls every option toward that number
// instead of leaving it anywhere in the band, so results land above and below it alike.
function build(legs: Leg[], n: number, low: number, high: number, pinned: Set<string>, centre?: number): Built[] | string {
  const matchCount = new Set(legs.map((l) => l.matchId)).size;
  if (matchCount < n) {
    return `Only ${matchCount} ${matchCount === 1 ? "match" : "matches"} with the chosen bet types in that date range. Choose fewer games, more bet types, or widen the dates.`;
  }
  const lo = Math.log(low);
  const hi = Math.log(high);
  const g = (lo + hi) / 2 / n;
  // zero anywhere inside the wanted range, growing the further outside it is
  const delta = (sel: Leg[]) => {
    const t = logSum(sel);
    if (centre !== undefined) return Math.abs(t - centre) * 15;
    return (t < lo ? lo - t : t > hi ? t - hi : 0) * 15;
  };
  const spread = (sel: Leg[]) => sel.reduce((s, p) => s + Math.abs(Math.log(p.odds) - g), 0);
  const keys = (sel: Leg[]) => sel.map((p) => `${p.matchId}:${p.pick}`);

  const plans: {
    name: string;
    blurb: string;
    minOdds: number;
    score: (sel: Leg[], taken: Set<string>, takenMatches: Set<string>) => number;
  }[] = [
    {
      name: "Safest",
      blurb: "Highest chance that every leg hits, with no throwaway 1.0x legs.",
      minOdds: 1.12,
      score: (sel) => delta(sel) + riskOf(sel),
    },
    {
      name: "Balanced",
      blurb: "Every leg at a similar price, no padding.",
      minOdds: 1.12,
      score: (sel, taken) =>
        delta(sel) + spread(sel) * 1.2 + riskOf(sel) * 0.3 + keys(sel).filter((k) => taken.has(k)).length * 0.4,
    },
    {
      name: "Varied",
      blurb: "Mixes different bet types, on different matches.",
      minOdds: 1.1,
      score: (sel, taken, takenMatches) =>
        delta(sel) +
        riskOf(sel) * 0.5 +
        (n - new Set(sel.map((p) => p.kind)).size) * 0.4 +
        sel.filter((p) => takenMatches.has(p.matchId)).length * 0.35 +
        keys(sel).filter((k) => taken.has(k)).length * 0.4,
    },
  ];

  const out: Built[] = [];
  const taken = new Set<string>();
  const takenMatches = new Set<string>();
  for (const plan of plans) {
    const sel = search(legs, n, lo, hi, plan.minOdds, pinned, (s) => plan.score(s, taken, takenMatches));
    if (!sel) continue;
    keys(sel).forEach((k) => taken.add(k));
    sel.forEach((p) => takenMatches.add(p.matchId));
    out.push(finish(sel, plan.name, plan.blurb, low, high));
  }
  return out.length ? out : "Could not build options from these matches.";
}

// "Auto" number of games: the pool it gets is already limited to strong, in-form
// picks. It tries every size from 1 up to AUTO_MAX games with all three plans, keeps
// the results that really reach the wanted odds, and returns the three most likely
// to hit (different pick sets only).
const AUTO_MAX = 8;
function buildAuto(legs: Leg[], low: number, high: number, pinned: Set<string>, centre?: number): Built[] | string {
  const matchCount = new Set(legs.map((l) => l.matchId)).size;
  const found: Built[] = [];
  for (let n = Math.max(1, pinned.size); n <= Math.min(AUTO_MAX, matchCount); n++) {
    const out = build(legs, n, low, high, pinned, centre);
    if (typeof out === "string") continue;
    for (const b of out) if (b.close) found.push(b);
  }
  if (found.length === 0) {
    return "These strong, in-form picks can't reach those odds. Widen the dates, add bet types, or lower the odds.";
  }
  found.sort((a, b) => b.chance - a.chance);
  const seen = new Set<string>();
  const top: Built[] = [];
  for (const b of found) {
    const key = b.picks.map((p) => `${p.matchId}:${p.pick}`).sort().join("#");
    if (seen.has(key)) continue;
    seen.add(key);
    top.push(b);
    if (top.length === 3) break;
  }
  return top.map((b, i) => ({
    ...b,
    name: i === 0 ? `Safest · ${b.picks.length} games` : `${b.name} · ${b.picks.length} games`,
    blurb:
      i === 0
        ? "Strong favourites in good form, as many games as the odds need, with the best chance of every leg hitting."
        : b.blurb,
  }));
}

const MONTHLY_CREDITS = 500; // the free plan

// How many Odds API credits are left this month, as a bar. The extra bet types
// spend them (1 per match per bet type); match result and goals are free.
function CreditMeter({ remaining }: { remaining: number }) {
  const share = Math.max(0, Math.min(1, remaining / MONTHLY_CREDITS));
  const tone = remaining <= 0 ? "bad" : remaining <= 50 ? "amber-500" : "good";
  const bar = { bad: "bg-bad", "amber-500": "bg-amber-500", good: "bg-good" }[tone];
  return (
    <div className="mb-5 rounded-xl bg-surface-2 p-3.5 ring-1 ring-line sm:p-4">
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Odds credits left this month</p>
          <p className="mt-0.5 text-2xl font-bold tabular-nums leading-none sm:text-3xl">
            {remaining}
            <span className="ml-1 text-sm font-medium text-muted">/ {MONTHLY_CREDITS}</span>
          </p>
        </div>
        <p className="max-w-[11rem] text-right text-[11px] leading-snug text-muted sm:max-w-xs sm:text-xs">
          {remaining <= 0
            ? "None left: only the free bet types work until the monthly reset."
            : "Match result and goals are free. Other bet types cost 1 credit per match."}
        </p>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-background ring-1 ring-line" role="progressbar" aria-valuenow={remaining} aria-valuemin={0} aria-valuemax={MONTHLY_CREDITS} aria-label="Odds credits left">
        <div className={`h-full rounded-full ${bar} transition-[width]`} style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  );
}

// Native date inputs show the browser's locale (10/19 on US settings), so the
// visible text is drawn here as day/month/year and the real input sits invisibly on top.
function DateField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [y, m, d] = value.split("-");
  return (
    <span className={`${field} relative flex items-center`}>
      {value ? `${d}/${m}/${y}` : "dd/mm/yyyy"}
      <input
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onClick={(e) => {
          try {
            e.currentTarget.showPicker();
          } catch {}
        }}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
      />
    </span>
  );
}

const field =
  "h-11 w-full rounded-xl border border-line bg-surface px-3 text-sm outline-none transition-colors focus:border-accent";

const SWAP_ICON = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M16 3l4 4-4 4" />
    <path d="M20 7H8" />
    <path d="M8 21l-4-4 4-4" />
    <path d="M4 17h12" />
  </svg>
);

const SHOW_PLAYERS = 4;

// Legs from the other options that could replace leg `i` of this one: never a match
// this option already has in another leg, and never the same bet again.
function borrowable(built: Built, i: number, others: { built: Built; index: number }[]) {
  const used = new Set(built.picks.filter((_, k) => k !== i).map((p) => p.matchId));
  const key = (l: Leg) => `${l.matchId}|${l.pick}`;
  const seen = new Set([key(built.picks[i])]);
  const out: { leg: Leg; from: number }[] = [];
  for (const o of others) {
    for (const l of o.built.picks) {
      if (used.has(l.matchId) || seen.has(key(l))) continue;
      seen.add(key(l));
      out.push({ leg: l, from: o.index });
    }
  }
  return out;
}

// One bet in an option: the match first (league, kick-off, both teams), then the
// pick and its price, then why, including who is missing for either side.
function LegRow({
  p,
  i,
  formIndex,
  news,
  onSwap,
  borrow,
  onBorrow,
}: {
  p: Leg;
  i: number;
  formIndex: TeamForm[];
  news: TeamAbsences[];
  onSwap: () => void;
  borrow: { leg: Leg; from: number }[]; // legs from the other options that can take this slot
  onBorrow: (leg: Leg) => void;
}) {
  const ex = explain(p, formIndex);
  const tn = newsImpact(p, news);
  const warn = ex.supports === false || tn.risky;
  return (
    <li className="rounded-xl border border-line bg-background/50 p-3 sm:p-3.5">
      <div className="flex items-center justify-between gap-3 text-[11px] text-muted">
        <span className="flex min-w-0 items-center gap-2">
          <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-accent text-[10px] font-bold text-white">
            {i + 1}
          </span>
          <span className="truncate font-semibold uppercase tracking-wide">{p.league}</span>
        </span>
        <span className="shrink-0 tabular-nums">{formatKickoff(p.date)}</span>
      </div>

      <p className="mt-2 text-[15px] font-semibold leading-snug">
        {p.home}
        <span className="mx-1.5 text-xs font-medium text-muted">vs</span>
        {p.away}
      </p>

      <div className="mt-2.5 flex items-center justify-between gap-3 rounded-lg bg-surface-2 px-3 py-2.5">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted">Pick</p>
          <p className="font-semibold leading-snug text-accent">
            {p.pick}
            {p.note && <span className="ml-1.5 text-xs font-normal text-warn">{p.note}</span>}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-lg font-bold leading-none tabular-nums">{p.odds.toFixed(2)}</p>
          <p className="mt-1 text-[11px] tabular-nums text-muted">
            {(p.prob * 100).toFixed(0)}% · {p.source}
          </p>
        </div>
      </div>

      <div className="mt-2.5 space-y-2.5 text-xs leading-relaxed">
        <p>
          <span className={`mr-1 font-semibold ${warn ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}>
            {warn ? "Heads up:" : "Why:"}
          </span>
          <span className="text-muted">{ex.text}</span>
        </p>
        {tn.teams.length > 0 && (
          <div>
            <p className={`mb-1.5 font-semibold ${tn.risky ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}>
              Team news
            </p>
            <div className="space-y-1.5">
              {tn.teams.map((t) => (
                <div key={t.name} className="flex flex-wrap items-center gap-1">
                  <span className="mr-1 font-medium">{t.name}</span>
                  {t.players.slice(0, SHOW_PLAYERS).map((pl) => (
                    <span
                      key={pl.name}
                      title={`${pl.reason}${pl.doubtful ? " (doubtful)" : ""}`}
                      className={`rounded-md px-1.5 py-0.5 text-[11px] ${
                        pl.key
                          ? "bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300"
                          : "bg-surface-2 text-muted"
                      }`}
                    >
                      {pl.name}
                      {pl.key && pl.detail ? ` · ${pl.detail}` : ""}
                      {pl.doubtful ? " · doubtful" : ""}
                    </span>
                  ))}
                  {t.players.length > SHOW_PLAYERS && (
                    <span className="text-[11px] text-muted">+{t.players.length - SHOW_PLAYERS} more</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
        {borrow.length > 0 && (
          <select
            value=""
            onChange={(e) => {
              const pick = borrow[Number(e.target.value)];
              if (pick) onBorrow(pick.leg);
            }}
            aria-label={`Replace ${p.pick} with a leg from another option`}
            className="h-8 max-w-full rounded-lg border border-line bg-surface px-2 text-xs font-semibold text-muted transition hover:border-accent hover:text-accent sm:h-7"
          >
            <option value="">Take from another option…</option>
            {[...new Set(borrow.map((b) => b.from))].map((from) => (
              <optgroup key={from} label={`Option ${from + 1}`}>
                {borrow.map((b, k) =>
                  b.from === from ? (
                    <option key={k} value={k}>
                      {b.leg.pick} · {b.leg.home} v {b.leg.away} · {b.leg.odds.toFixed(2)}
                    </option>
                  ) : null,
                )}
              </optgroup>
            ))}
          </select>
        )}
        <button
          type="button"
          onClick={onSwap}
          aria-label={`Swap ${p.pick}`}
          title="Replace this leg with another bet that keeps your total odds"
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs font-semibold text-muted transition hover:border-accent hover:bg-accent-soft hover:text-accent active:scale-95 sm:h-7"
        >
          {SWAP_ICON}
          Swap
        </button>
      </div>
    </li>
  );
}

function OptionCard({
  built,
  index,
  targetLabel,
  formIndex,
  news,
  saved,
  onSave,
  builtAt,
  onSwap,
  others,
  onBorrow,
  open,
  onToggle,
}: {
  built: Built;
  index: number;
  targetLabel: string;
  formIndex: TeamForm[];
  news: TeamAbsences[];
  saved: boolean;
  onSave: (stake?: number) => void;
  builtAt: string;
  onSwap: (legIndex: number) => void;
  others: { built: Built; index: number }[];
  onBorrow: (legIndex: number, leg: Leg) => void;
  open: boolean;
  onToggle: () => void;
}) {
  // each option has its own stake, empty until the user types one
  const [stakeText, setStakeText] = useState("");
  const stake = Number(stakeText) > 0 ? Number(stakeText) : 0;
  const avgLeg = (built.avgLeg * 100).toFixed(0);
  const legs = `${built.picks.length} ${built.picks.length === 1 ? "leg" : "legs"}`;

  return (
    <article
      className="fade-up flex flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-card"
      style={{ animationDelay: `${index * 90}ms` }}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={`${open ? "Hide" : "Show"} option ${index + 1}`}
        className="flex w-full items-center justify-between gap-3 border-b border-line bg-surface-2/50 px-4 py-3 text-left"
      >
        <span>
          <span className="block text-sm font-bold tracking-tight">Option {index + 1}</span>
          <span className="block text-xs text-muted">
            {legs} · {avgLeg}% avg leg
          </span>
        </span>
        <span className="flex items-center gap-3">
          {!open && <span className="text-lg font-bold tabular-nums">x{built.odds.toFixed(2)}</span>}
          <span className="grid h-7 w-7 place-items-center rounded-lg border border-line bg-surface text-muted">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`transition-transform ${open ? "rotate-180" : ""}`}
              aria-hidden
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </span>
        </span>
      </button>

      {open && (
        <div className="flex flex-col p-4">
          <div className="flex items-end justify-between gap-3">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">Total odds</p>
              <p
                className={`text-gradient font-extrabold leading-none tracking-tight tabular-nums ${built.odds >= 100 ? "text-4xl" : "text-5xl"}`}
              >
                x{built.odds.toFixed(2)}
              </p>
            </div>
            <p className="text-right text-xs text-muted">
              <b className="tabular-nums text-foreground">{avgLeg}%</b> avg leg
            </p>
          </div>
          {!built.close && <p className="mt-2 text-xs text-muted">Outside your target of {targetLabel}.</p>}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
            <label className="flex items-center gap-2 text-xs font-medium text-muted">
              Stake
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="1"
                value={stakeText}
                onChange={(e) => setStakeText(e.target.value)}
                placeholder="Optional"
                aria-label={`Stake for option ${index + 1}`}
                className="h-9 w-24 rounded-lg border border-line bg-surface px-2.5 text-sm font-semibold text-foreground outline-none transition-colors focus:border-accent"
              />
            </label>
            {stake > 0 ? (
              <p className="text-right text-xs text-muted">
                Returns <b className="text-base tabular-nums text-foreground">{fmt2(stake * built.odds)}</b>
                <span className="ml-2 font-semibold tabular-nums text-good">+{fmt2(stake * built.odds - stake)}</span>
              </p>
            ) : (
              <p className="text-xs text-muted">Enter an amount to see the payout</p>
            )}
          </div>

          <ol className="mt-4 space-y-2.5 text-sm">
            {built.picks.map((p, i) => (
              <LegRow
                key={`${p.matchId}-${p.pick}`}
                p={p}
                i={i}
                formIndex={formIndex}
                news={news}
                onSwap={() => onSwap(i)}
                borrow={borrowable(built, i, others)}
                onBorrow={(leg) => onBorrow(i, leg)}
              />
            ))}
          </ol>

          <div className="mt-4 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onSave(stake > 0 ? stake : undefined)}
              disabled={saved}
              className={`h-10 rounded-xl border text-sm font-semibold transition ${
                saved ? "border-accent bg-accent-soft text-accent" : "border-line bg-surface hover:border-accent hover:text-accent"
              }`}
            >
              {saved ? "✓ Saved" : "Save"}
            </button>
            <ShareButton
              parlay={toShared(`Option ${index + 1}`, built.odds, built.chance, built.picks, builtAt)}
              className="h-10 rounded-xl bg-accent text-sm font-semibold text-white transition hover:opacity-90"
            />
          </div>
        </div>
      )}
    </article>
  );
}

const toShared = (
  plan: string,
  odds: number,
  chance: number,
  picks: SharedParlay["picks"],
  builtAt: string,
): SharedParlay => ({
  plan,
  odds,
  chance,
  builtAt,
  picks: picks.map((p) => ({
    pick: p.pick,
    match: p.match,
    league: p.league,
    date: p.date,
    odds: p.odds,
    prob: p.prob,
    source: p.source,
  })),
});

// Makes a link containing this exact bet: copies it on a computer, opens the share sheet on a phone.
function ShareButton({ parlay, className }: { parlay: SharedParlay; className: string }) {
  const [state, setState] = useState<"idle" | "copied" | "shared">("idle");
  async function click() {
    const result = await shareParlay(parlay);
    if (result === "failed") return;
    setState(result);
    setTimeout(() => setState("idle"), 2500);
  }
  return (
    <button type="button" onClick={click} className={className}>
      {state === "copied" ? "✓ Link copied" : state === "shared" ? "✓ Shared" : "Share link"}
    </button>
  );
}

const STATUS_LABEL: Record<SavedStatus, string> = { pending: "Pending", won: "Won", lost: "Lost" };
const STATUS_STYLE: Record<SavedStatus, string> = {
  pending: "border-accent bg-accent-soft text-accent",
  won: "border-good bg-good/15 text-good",
  lost: "border-bad bg-bad/15 text-bad",
};

const LEG_MARK: Record<LegResult, { icon: string; style: string; tip: string }> = {
  won: { icon: "✓", style: "text-good", tip: "Won" },
  lost: { icon: "✗", style: "text-bad", tip: "Lost" },
  pending: { icon: "…", style: "text-muted", tip: "Not played yet" },
  unknown: { icon: "?", style: "text-warn", tip: "Can't be checked automatically, mark it yourself" },
};

const money = (n: number) => `${n < 0 ? "−" : "+"}${fmt2(Math.abs(n))}`;

function SavedList({
  list,
  checking,
  onCheck,
  onStatus,
  onRemove,
}: {
  list: SavedParlay[];
  checking: boolean;
  onCheck: () => void;
  onStatus: (id: string, status: SavedStatus) => void;
  onRemove: (id: string) => void;
}) {
  if (list.length === 0) return null;
  const won = list.filter((p) => p.status === "won").length;
  const lost = list.filter((p) => p.status === "lost").length;
  const pending = list.length - won - lost;

  // profit across finished parlays that had a stake
  let net = 0;
  let hasNet = false;
  for (const p of list) {
    if (!p.stake || p.stake <= 0) continue;
    if (p.status === "won") {
      net += p.stake * (p.odds - 1);
      hasNet = true;
    } else if (p.status === "lost") {
      net -= p.stake;
      hasNet = true;
    }
  }

  // bet numbers: 1 is the oldest save, whatever order the cards are shown in
  const numbers = new Map(
    [...list].sort((a, b) => +new Date(a.savedAt) - +new Date(b.savedAt)).map((p, i) => [p.id, i + 1] as const),
  );

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Saved parlays</h2>
          <p className="text-sm text-muted">
            <b className="text-good">{won} won</b> · <b className="text-bad">{lost} lost</b> · {pending} pending
            {hasNet && (
              <>
                {" "}
                · net <b className={net >= 0 ? "text-good" : "text-bad"}>{money(net)}</b>
              </>
            )}
            . Saved in this browser only.
          </p>
        </div>
        <button
          type="button"
          onClick={onCheck}
          disabled={checking}
          className="h-9 rounded-xl border border-line bg-surface px-3 text-sm font-semibold transition hover:border-accent hover:text-accent disabled:opacity-60"
        >
          {checking ? "Checking..." : "Check results"}
        </button>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-3">
        {list.map((p) => {
          const res = p.results;
          const legWon = res?.filter((r) => r === "won").length ?? 0;
          const legLost = res?.filter((r) => r === "lost").length ?? 0;
          const legUnknown = res?.filter((r) => r === "unknown").length ?? 0;
          return (
            <article key={p.id} className="rounded-2xl border border-line bg-surface p-4 shadow-card">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold">
                    <span className="mr-1.5 rounded-md bg-accent-soft px-1.5 py-0.5 text-xs font-bold text-accent">#{numbers.get(p.id)}</span>
                    x{p.odds.toFixed(2)} · {p.picks.length} {p.picks.length === 1 ? "leg" : "legs"}
                  </p>
                  <p className="text-xs text-muted">
                    saved{" "}
                    {new Date(p.savedAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <ShareButton
                    parlay={toShared(p.plan, p.odds, p.chance, p.picks, p.savedAt)}
                    className="rounded-lg px-2 py-1 text-xs font-semibold text-accent transition-colors hover:bg-surface-2"
                  />
                  <button
                    type="button"
                    onClick={() => onRemove(p.id)}
                    aria-label="Delete saved parlay"
                    title="Delete"
                    className="rounded-lg px-2 py-1 text-muted transition-colors hover:bg-surface-2 hover:text-bad"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {p.stake ? (
                <p className="mt-2 text-sm">
                  Stake <b>{p.stake}</b> → returns <b>{fmt2(p.stake * p.odds)}</b>
                  {p.status === "won" && (
                    <b className="ml-2 text-good">{money(p.stake * (p.odds - 1))}</b>
                  )}
                  {p.status === "lost" && <b className="ml-2 text-bad">{money(-p.stake)}</b>}
                </p>
              ) : null}

              {res && (
                <p className="mt-2 text-xs text-muted">
                  <b className="text-good">{legWon}</b> of {p.picks.length} legs won
                  {legLost > 0 && (
                    <>
                      {" "}
                      · <b className="text-bad">{legLost} lost</b>
                    </>
                  )}
                  {legUnknown > 0 && <> · {legUnknown} to mark yourself</>}
                </p>
              )}

              <div className="mt-3 flex gap-1.5" role="group" aria-label="Result">
                {(Object.keys(STATUS_LABEL) as SavedStatus[]).map((st) => (
                  <button
                    key={st}
                    type="button"
                    aria-pressed={p.status === st}
                    onClick={() => onStatus(p.id, st)}
                    className={`flex-1 rounded-lg border px-2 py-1.5 text-xs font-semibold transition-colors ${
                      p.status === st ? STATUS_STYLE[st] : "border-line text-muted hover:text-foreground"
                    }`}
                  >
                    {STATUS_LABEL[st]}
                  </button>
                ))}
              </div>

              <details className="mt-3 text-sm">
                <summary className="cursor-pointer text-xs font-medium text-accent">Show legs</summary>
                <ol className="mt-2 divide-y divide-line">
                  {p.picks.map((leg, i) => {
                    const mark = res?.[i] ? LEG_MARK[res[i]] : null;
                    return (
                      <li key={i} className="flex items-start justify-between gap-3 py-2">
                        <div className="flex min-w-0 gap-2">
                          {mark && (
                            <span title={mark.tip} className={`mt-0.5 w-4 shrink-0 text-center font-bold ${mark.style}`}>
                              {mark.icon}
                            </span>
                          )}
                          <div className="min-w-0">
                            <p className="font-medium leading-snug">{leg.pick}</p>
                            <p className="text-xs leading-snug text-muted">
                              {leg.match} · {leg.league} · {formatKickoff(leg.date)}
                            </p>
                          </div>
                        </div>
                        <b className="shrink-0 tabular-nums">{leg.odds.toFixed(2)}</b>
                      </li>
                    );
                  })}
                </ol>
              </details>
            </article>
          );
        })}
      </div>
    </section>
  );
}

const chip =
  "rounded-full border border-line bg-surface px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground";
const chipOn = "rounded-full border border-accent bg-accent-soft px-3 py-1.5 text-xs font-semibold text-accent transition-colors";

export function ParlayBuilder({
  legs,
  formIndex,
  news,
  meta,
}: {
  legs: Leg[];
  formIndex: TeamForm[];
  news: TeamAbsences[];
  meta: { remaining: number | null; updated: string | null; fetchedAt: string | null };
}) {
  const [countPreset, setCountPreset] = useState("auto");
  const [customGames, setCustomGames] = useState("");
  const [preset, setPreset] = useState("5");
  const [custom, setCustom] = useState("");
  const [rangeLow, setRangeLow] = useState("4");
  const [rangeHigh, setRangeHigh] = useState("6");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [types, setTypes] = useState<Record<LegKind, boolean>>({
    result: true,
    goals: true,
    dc: false,
    btts: false,
    lines: false,
    player: false,
  });
  const [extraLegs, setExtraLegs] = useState<Leg[]>([]);
  const [fetched, setFetched] = useState<Set<string>>(new Set());
  const [remaining, setRemaining] = useState<number | null>(meta.remaining);
  const [confirm, setConfirm] = useState<ExtraRequest[] | null>(null);
  const [confirmNote, setConfirmNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [results, setResults] = useState<Built[] | string | null>(null);
  const [saved, setSaved] = useState<SavedParlay[]>([]);
  const [leagues, setLeagues] = useState<string[]>([]); // empty = every league
  const [pinned, setPinned] = useState<string[]>([]);
  const [query, setQuery] = useState<{ pool: Leg[]; low: number; high: number; pinned: string[]; centre?: number } | null>(null);
  const [checking, setChecking] = useState(false);
  const [open, setOpen] = useState<boolean[]>([true, true, true]);
  const [buildNo, setBuildNo] = useState(0); // new cards (and empty stakes) for each build
  const checkedOnce = useRef(false);

  // Default range: today to a week from now (set after load so the server and
  // browser, which can be in different time zones, never disagree).
  // the balance that came with the page is as old as the saved prices, so ask for the live one
  useEffect(() => {
    loadCreditBalance()
      .then((n) => n !== null && setRemaining(n))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const today = new Date();
    setFrom(localDate(today));
    setTo(localDate(addDays(today, 6)));
    setSaved(loadSaved()); // saved parlays live in this browser only
  }, []);

  // Looks up the finished results for saved parlays that are still pending and
  // marks each leg (and the parlay) won or lost. Manual choices are never overridden.
  async function checkSaved(list: SavedParlay[]) {
    const todo = list.filter((p) => p.status === "pending");
    if (todo.length === 0) return;
    setChecking(true);
    try {
      const res = await checkSavedParlays(
        todo.map((p) => ({
          id: p.id,
          picks: p.picks.map((x) => ({ pick: x.pick, match: x.match, league: x.league, date: x.date })),
        })),
      );
      updateSaved((prev) =>
        prev.map((p) => {
          const r = res.find((x) => x.id === p.id);
          if (!r || p.status !== "pending") return p;
          const status: SavedStatus = r.legs.includes("lost") ? "lost" : r.legs.every((l) => l === "won") ? "won" : "pending";
          return { ...p, results: r.legs, checkedAt: new Date().toISOString(), status };
        }),
      );
    } catch {
      // the check is a convenience; failing quietly leaves everything as it was
    }
    setChecking(false);
  }

  // check once automatically when the saved list first loads
  useEffect(() => {
    if (!checkedOnce.current && saved.length > 0) {
      checkedOnce.current = true;
      void checkSaved(saved);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);

  // Always works from the latest list, so quick successive clicks never lose a save.
  function updateSaved(change: (prev: SavedParlay[]) => SavedParlay[]) {
    setSaved((prev) => {
      const next = change(prev);
      storeSaved(next);
      return next;
    });
  }

  function saveBuilt(b: Built, stake?: number) {
    const sig = signature(b.picks);
    updateSaved((prev) => {
      if (prev.some((p) => signature(p.picks) === sig)) return prev;
      return [
      {
        id: newId(),
        savedAt: new Date().toISOString(),
        plan: b.name,
        odds: b.odds,
        chance: b.chance,
        status: "pending",
        stake,
        picks: b.picks.map((p) => ({
          pick: p.pick,
          match: p.match,
          league: p.league,
          date: p.date,
          odds: p.odds,
          prob: p.prob,
          source: p.source,
        })),
      },
      ...prev,
      ];
    });
  }

  const autoCount = countPreset === "auto";
  const count = autoCount ? 0 : countPreset === "custom" ? Number(customGames) : Number(countPreset);
  const isRange = preset === "range";
  const low = isRange ? Number(rangeLow) : preset === "custom" ? Number(custom) : Number(preset);
  const high = isRange ? Number(rangeHigh) : low;
  const targetLabel = isRange ? `x${rangeLow} to x${rangeHigh}` : `x${low}`;

  function setRange(days: number) {
    const today = new Date();
    setFrom(localDate(today));
    setTo(localDate(addDays(today, days)));
  }

  function toggle(kind: LegKind) {
    setTypes((t) => ({ ...t, [kind]: !t[kind] }));
    setConfirm(null);
  }

  const inRange = () => {
    const start = new Date(`${from}T00:00:00`).getTime();
    const end = new Date(`${to}T23:59:59.999`).getTime();
    const now = Date.now();
    const only = new Set(leagues);
    return (l: Leg) => {
      const t = new Date(l.date).getTime();
      return t > now && t >= start && t <= end && (only.size === 0 || only.has(l.league));
    };
  };

  function buildNow(extra: Leg[]) {
    // a single target like x3 is a target, not an exact number: anything within 5%
    // either way counts (x2.85 to x3.15), and options are pulled toward the target
    const lowOdds = isRange ? low : low / 1.05;
    const highOdds = isRange ? high : high * 1.05;
    const centre = isRange ? undefined : Math.log(low);
    const ok = inRange();
    const seen = new Set<string>();
    const pool: Leg[] = [];
    for (const l of [...legs, ...extra]) {
      const key = `${l.matchId}|${l.pick}`;
      if (!types[l.kind] || !ok(l) || seen.has(key)) continue;
      seen.add(key);
      pool.push(l);
    }
    if (pool.length === 0) {
      setQuery(null);
      return setResults("No matches with those bet types in that date range.");
    }
    // Only bets that recent form backs up (a bet with no form data, like the leagues
    // without a results source, doesn't count), and that team news doesn't undercut (a key
    // player or four-plus players missing), are used. A pinned game keeps all its bets.
    // On Auto only strong favourites are used too: at least 60% likely and no longer
    // than 2.2 odds. If that leaves too few matches, fall back and say so.
    const pinnedSet = new Set(pinned);
    const distinct = (list: Leg[]) => new Set(list.map((l) => l.matchId)).size;
    let usable = pool.filter(
      (l) => pinnedSet.has(l.matchId) || (explain(l, formIndex).supports === true && !newsImpact(l, news).risky),
    );
    if (autoCount) {
      // strong favourites only; if there are too few, likely picks (50%+), and if even
      // those are too few, say so rather than padding the slip with long shots
      const strong = (minProb: number) =>
        usable.filter((l) => pinnedSet.has(l.matchId) || (l.prob >= minProb && l.odds <= 2.2));
      const pickable = distinct(strong(0.6)) >= 2 ? strong(0.6) : strong(0.5);
      if (distinct(pickable) < 2) {
        setQuery(null);
        return setResults(
          "Not enough strong, in-form picks in these dates. Widen the dates, add bet types or choose more leagues.",
        );
      }
      usable = pickable;
    }
    if (distinct(usable) < (autoCount ? 2 : count)) {
      usable = pool;
      setNotice("Not enough picks that recent form and team news back up in this range, so some picks here go against them.");
    }
    const inPool = new Set(usable.map((l) => l.matchId));
    const pins = pinned.filter((id) => inPool.has(id));
    if (pins.length < pinned.length) {
      setNotice("A game you pinned was left out: it has no bets for the chosen bet types, or it is outside the dates.");
    }
    if (!autoCount && pins.length > count) {
      setQuery(null);
      return setResults(`You pinned ${pins.length} games but chose ${count} games. Choose more games or remove a pin.`);
    }
    const out = autoCount ? buildAuto(usable, lowOdds, highOdds, new Set(pins), centre) : build(usable, count, lowOdds, highOdds, new Set(pins), centre);
    setResults(out);
    if (typeof out !== "string") {
      setOpen(out.map(() => true)); // a fresh build starts with every option open
      setBuildNo((n) => n + 1);
    }
    setQuery(typeof out === "string" ? null : { pool: usable, low: lowOdds, high: highOdds, pinned: pins, centre });
  }

  // Replaces one leg with the next-best bet that keeps the total odds in range.
  // Puts a leg from another option into this slot. Everything is already loaded, so
  // it costs no credits; the totals are worked out again from the new set of legs.
  function borrowLeg(optionIndex: number, legIndex: number, leg: Leg) {
    if (!query || !Array.isArray(results)) return;
    setNotice(null);
    setResults(
      results.map((r, k) => {
        if (k !== optionIndex) return r;
        const picks = r.picks.map((p, j) => (j === legIndex ? leg : p));
        return finish(picks, r.name, r.blurb, query.low, query.high, [...r.tried, `${leg.matchId}|${leg.pick}`]);
      }),
    );
  }

  function swapLeg(optionIndex: number, legIndex: number) {
    if (!query || !Array.isArray(results)) return;
    const b = results[optionIndex];
    const cur = b.picks[legIndex];
    const others = b.picks.filter((_, k) => k !== legIndex);
    const used = new Set(others.map((p) => p.matchId));
    const key = (l: Leg) => `${l.matchId}|${l.pick}`;
    const tried = new Set([...b.tried, key(cur)]);
    const isPinned = query.pinned.includes(cur.matchId);

    const candidates = query.pool.filter((p) => {
      if (tried.has(key(p))) return false;
      return isPinned ? p.matchId === cur.matchId : !used.has(p.matchId);
    });
    if (candidates.length === 0) {
      setNotice("There is no other bet that fits that slot.");
      return;
    }
    const lo = Math.log(query.low);
    const hi = Math.log(query.high);
    const base = others.reduce((s, p) => s + Math.log(p.odds), 0);
    const cost = (c: Leg) => {
      const t = base + Math.log(c.odds);
      const outside = query.centre !== undefined ? Math.abs(t - query.centre) : t < lo ? lo - t : t > hi ? t - hi : 0;
      return outside * 15 - Math.log(c.prob) + (c.odds < 1.1 ? 1 : 0) + Math.random() * 0.02;
    };
    const next = candidates.reduce((x, y) => (cost(x) <= cost(y) ? x : y));
    // never accept a swap that pushes the total odds away from the target
    const total = base + Math.log(next.odds);
    const slack = query.low === query.high ? 0.15 : 0.03;
    if (total < lo - slack || total > hi + slack) {
      setNotice("No other bet for that slot keeps your total odds on target. Try swapping a different leg.");
      return;
    }
    setNotice(null);
    setResults(
      results.map((r, k) =>
        k === optionIndex ? finish([...others, next], r.name, r.blurb, query.low, query.high, [...tried, key(next)]) : r,
      ),
    );
  }

  function run() {
    setNotice(null);
    setConfirm(null);
    if (!autoCount && (!Number.isInteger(count) || count < 1 || count > MAX_GAMES)) {
      return setResults(`Enter a number of games from 1 to ${MAX_GAMES}.`);
    }
    if (!(low > 1) || !(high >= low)) {
      return setResults(
        isRange
          ? "Enter a range like 4 to 6, with the second number at least as big as the first."
          : "Enter target odds above 1.",
      );
    }
    if (!from || !to || from > to) return setResults("Choose a start date that is on or before the end date.");
    if (!Object.values(types).some(Boolean)) return setResults("Choose at least one bet type.");

    // Which extra odds are still missing? To save credits, only the most promising
    // matches get them: for double chance and players the ones with the strongest
    // favourite, for goals-based bets the ones where the over/under is most one-sided.
    const ok = inRange();
    const info = new Map<string, { sport: string; fav: number; skew: number }>();
    for (const l of legs) {
      if (!ok(l)) continue;
      const e = info.get(l.matchId) ?? { sport: l.sport, fav: 0, skew: 0 };
      if (l.kind === "result" && l.pick.endsWith("to win")) e.fav = Math.max(e.fav, l.prob);
      if (l.kind === "goals" && l.pick.startsWith("Over ") && Math.abs(Number(l.pick.split(" ")[1]) - 2.5) < 0.01) {
        e.skew = Math.abs(l.prob - 0.5);
      }
      info.set(l.matchId, e);
    }
    const markets = (Object.keys(KIND_MARKET) as LegKind[]).filter((k) => types[k]).map((k) => KIND_MARKET[k]!);
    const pairs: ExtraRequest[] = [];
    let trimmed = false;
    for (const market of markets) {
      const byFavourite = market === "double_chance" || market === "player";
      const ranked = [...info.entries()]
        .filter(([, e]) => market !== "player" || PLAYER_SPORTS.includes(e.sport))
        .sort((x, y) => (byFavourite ? y[1].fav - x[1].fav : y[1].skew - x[1].skew));
      if (ranked.length > CAP_PER_MARKET) trimmed = true;
      for (const [id, e] of ranked.slice(0, CAP_PER_MARKET)) {
        if (!fetched.has(`${id}:${market}`)) pairs.push({ id, sport: e.sport, market });
      }
    }
    setConfirmNote(
      trimmed ? `${info.size} matches are in range, so I'll fetch extra prices for the ${CAP_PER_MARKET} most promising per bet type to save credits.` : null,
    );

    if (pairs.length === 0) return buildNow(extraLegs);
    if (pairs.length > 60) {
      return setResults(
        `Those extra bet types would need ${pairs.length} credits for this date range (the limit is 60 at a time). Narrow the dates or choose fewer extra bet types.`,
      );
    }
    setConfirm(pairs);
  }

  async function confirmFetch() {
    if (!confirm) return;
    setLoading(true);
    try {
      const res = await loadExtraOdds(confirm);
      if (res.remaining !== null && res.remaining !== undefined) setRemaining(res.remaining);
      if ("blocked" in res && res.blocked) {
        setResults(res.blocked);
      } else {
        const merged = [...extraLegs, ...res.legs];
        setExtraLegs(merged);
        setFetched((prev) => new Set([...prev, ...res.done.map((d) => `${d.id}:${d.market}`)]));
        if (res.done.length < confirm.length) {
          setNotice(
            `Fetched ${res.done.length} of ${confirm.length} extra prices. Some were unavailable or held back to protect your monthly credits.`,
          );
        }
        buildNow(merged);
      }
    } catch {
      setResults("Could not load the extra odds. Try again in a moment.");
    }
    setConfirm(null);
    setLoading(false);
  }

  // distinct matches inside the chosen dates, for the "pin a game" list
  const rangeMatches = (() => {
    if (!from || !to || from > to) return [] as Leg[];
    const ok = inRange();
    const byMatch = new Map<string, Leg>();
    for (const l of legs) if (ok(l) && !byMatch.has(l.matchId)) byMatch.set(l.matchId, l);
    return [...byMatch.values()].sort((a, b) => a.date.localeCompare(b.date));
  })();

  // competitions that have odds, in the usual order
  const leagueNames = [...new Set(legs.map((l) => l.league))];

  const built = results && typeof results !== "string" ? results : null;
  const confirmMatches = confirm ? new Set(confirm.map((c) => c.id)).size : 0;

  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-line bg-surface p-4 shadow-card sm:p-5">
        {remaining !== null && <CreditMeter remaining={remaining} />}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block text-sm font-medium">
            <span className="mb-1.5 block text-muted">Number of games</span>
            <select value={countPreset} onChange={(e) => setCountPreset(e.target.value)} className={field}>
              <option value="auto">Auto (best for my odds)</option>
              {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? "game" : "games"}
                </option>
              ))}
              <option value="custom">Custom...</option>
            </select>
          </label>
          <label className="block text-sm font-medium">
            <span className="mb-1.5 block text-muted">Desired total odds</span>
            <select value={preset} onChange={(e) => setPreset(e.target.value)} className={field}>
              {TARGETS.map((t) => (
                <option key={t} value={t}>
                  x{t}
                </option>
              ))}
              <option value="custom">Custom...</option>
              <option value="range">Range...</option>
            </select>
          </label>
          <label className="block text-sm font-medium">
            <span className="mb-1.5 block text-muted">From date</span>
            <DateField value={from} onChange={setFrom} />
          </label>
          <label className="block text-sm font-medium">
            <span className="mb-1.5 block text-muted">To date</span>
            <DateField value={to} onChange={setTo} />
          </label>
        </div>

        {autoCount && (
          <p className="mt-2 text-xs text-muted">
            Auto uses only strong favourites that recent form backs up, and adds as many games as your odds need.
          </p>
        )}

        {countPreset === "custom" && (
          <label className="mt-4 block max-w-[12rem] text-sm font-medium">
            <span className="mb-1.5 block text-muted">Custom number of games</span>
            <input
              type="number"
              inputMode="numeric"
              min="1"
              max={MAX_GAMES}
              step="1"
              value={customGames}
              onChange={(e) => setCustomGames(e.target.value)}
              placeholder={`1 to ${MAX_GAMES}`}
              className={field}
            />
          </label>
        )}

        {isRange && (
          <div className="mt-4 flex max-w-sm items-end gap-3">
            <label className="block flex-1 text-sm font-medium">
              <span className="mb-1.5 block text-muted">Odds from</span>
              <input
                type="number"
                inputMode="decimal"
                min="1.1"
                step="0.1"
                value={rangeLow}
                onChange={(e) => setRangeLow(e.target.value)}
                placeholder="e.g. 4"
                className={field}
              />
            </label>
            <span className="pb-3 text-muted">to</span>
            <label className="block flex-1 text-sm font-medium">
              <span className="mb-1.5 block text-muted">Odds up to</span>
              <input
                type="number"
                inputMode="decimal"
                min="1.1"
                step="0.1"
                value={rangeHigh}
                onChange={(e) => setRangeHigh(e.target.value)}
                placeholder="e.g. 6"
                className={field}
              />
            </label>
          </div>
        )}

        {preset === "custom" && (
          <label className="mt-4 block max-w-[12rem] text-sm font-medium">
            <span className="mb-1.5 block text-muted">Custom odds</span>
            <input
              type="number"
              inputMode="decimal"
              min="1.1"
              step="0.1"
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              placeholder="e.g. 7.5"
              className={field}
            />
          </label>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted">Quick dates:</span>
          <button type="button" onClick={() => setRange(0)} className={chip}>
            Today
          </button>
          <button type="button" onClick={() => setRange(1)} className={chip}>
            Today + tomorrow
          </button>
          <button type="button" onClick={() => setRange(2)} className={chip}>
            Next 3 days
          </button>
          <button type="button" onClick={() => setRange(6)} className={chip}>
            Next 7 days
          </button>
        </div>

        <div className="mt-5">
          <p className="mb-2 text-sm font-medium text-muted">
            Leagues <span className="font-normal">(optional)</span>
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={leagues.length === 0}
              onClick={() => setLeagues([])}
              className={leagues.length === 0 ? chipOn : chip}
            >
              All leagues
            </button>
            {leagueNames.map((name) => {
              const on = leagues.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    setLeagues((prev) => (on ? prev.filter((x) => x !== name) : [...prev, name]));
                    setConfirm(null);
                  }}
                  className={on ? chipOn : chip}
                >
                  {on && "✓ "}
                  {name}
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-xs text-muted">Choose one or more to build only from those competitions.</p>
        </div>

        <div className="mt-5">
          <p className="mb-2 text-sm font-medium text-muted">
            Games to include <span className="font-normal">(optional)</span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {pinned.map((id) => {
              const l = legs.find((x) => x.matchId === id);
              return (
                <span
                  key={id}
                  className="inline-flex items-center gap-1.5 rounded-full border border-accent bg-accent-soft px-3 py-1.5 text-xs font-medium text-accent"
                >
                  {l?.match ?? "Game"}
                  <button
                    type="button"
                    aria-label="Remove this game"
                    onClick={() => setPinned((prev) => prev.filter((x) => x !== id))}
                  >
                    ✕
                  </button>
                </span>
              );
            })}
            <select
              value=""
              onChange={(e) => e.target.value && setPinned((prev) => [...prev, e.target.value])}
              aria-label="Pin a game"
              className="h-9 max-w-full rounded-xl border border-line bg-surface px-2 text-xs"
            >
              <option value="">+ Pin a game...</option>
              {rangeMatches
                .filter((m) => !pinned.includes(m.matchId))
                .map((m) => (
                  <option key={m.matchId} value={m.matchId}>
                    {m.match} · {m.league} ·{" "}
                    {new Date(m.date).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}
                  </option>
                ))}
            </select>
          </div>
          <p className="mt-1.5 text-xs text-muted">Pinned games appear in every option. The bet on them can still change.</p>
        </div>

        <fieldset className="mt-5">
          <legend className="mb-2 text-sm font-medium text-muted">Bet types to use</legend>
          <div className="flex flex-wrap gap-2">
            {TYPES.map((t) => {
              const on = types[t.kind];
              return (
                <button
                  key={t.kind}
                  type="button"
                  aria-pressed={on}
                  title={t.hint}
                  onClick={() => toggle(t.kind)}
                  className={`rounded-full border px-3.5 py-2 text-sm font-medium transition-colors ${
                    on
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-line bg-surface text-muted hover:text-foreground"
                  }`}
                >
                  {on && "✓ "}
                  {t.label}
                  {t.credits && <span className="ml-1.5 text-[10px] font-normal opacity-70">uses credits</span>}
                </button>
              );
            })}
            <span
              title="The odds provider has no corner prices for these leagues"
              className="cursor-not-allowed rounded-full border border-dashed border-line px-3.5 py-2 text-sm text-muted opacity-60"
            >
              Corners · not available
            </span>
          </div>
          <p className="mt-2 text-xs text-muted">
            Match result and goals are free. The others fetch extra prices, 1 credit per match per bet type, and ask
            you first. They&apos;re saved for a day.
          </p>
        </fieldset>

        <button
          type="button"
          onClick={run}
          disabled={loading}
          className="mt-5 h-11 w-full rounded-xl bg-accent px-6 text-sm font-semibold text-white transition active:scale-[.98] hover:opacity-90 disabled:opacity-60 sm:w-auto"
        >
          {loading ? "Fetching odds..." : built ? "Rebuild options" : "Build 3 options"}
        </button>
      </section>

      {confirm && (
        <div className="rounded-2xl border border-warn/40 bg-warn/10 p-4 text-sm">
          <p>
            Getting these extra prices for <b>{confirmMatches}</b> {confirmMatches === 1 ? "match" : "matches"} will
            use up to <b>{confirm.length}</b> of your monthly odds credits
            {remaining !== null && (
              <>
                {" "}
                (you have <b>{remaining}</b>, leaving about <b>{Math.max(0, remaining - confirm.length)}</b>)
              </>
            )}
            . They&apos;re saved for a day, so building again with the same matches is free.
          </p>
          {confirmNote && <p className="mt-2 text-muted">{confirmNote}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={confirmFetch}
              disabled={loading}
              className="rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
            >
              Use {confirm.length} credits and build
            </button>
            <button
              type="button"
              onClick={() => setConfirm(null)}
              className="rounded-xl border border-line bg-surface px-4 py-2 text-sm font-medium"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {notice && <p className="rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-sm">{notice}</p>}

      {typeof results === "string" && (
        <p className="rounded-xl border border-bad/30 bg-bad/10 px-4 py-3 text-sm text-bad">{results}</p>
      )}

      {built && (
        <div className="space-y-3">
          {built.length > 1 && (
            <div className="flex justify-end lg:hidden">
              <button
                type="button"
                onClick={() => setOpen((prev) => prev.map(() => !prev.every(Boolean)))}
                className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-semibold text-muted transition-colors hover:border-accent hover:text-accent"
              >
                {open.slice(0, built.length).every(Boolean) ? "Collapse all" : "Expand all"}
              </button>
            </div>
          )}
          <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:grid-cols-3">
            {built.map((b, i) => (
              <OptionCard
                key={`${buildNo}-${i}`}
                built={b}
                index={i}
                targetLabel={targetLabel}
                formIndex={formIndex}
                news={news}
                saved={saved.some((p) => signature(p.picks) === signature(b.picks))}
                onSave={(stake) => saveBuilt(b, stake)}
                builtAt={meta.fetchedAt ?? new Date().toISOString()}
                onSwap={(legIndex) => swapLeg(i, legIndex)}
                others={built.flatMap((o, k) => (k === i ? [] : [{ built: o, index: k }]))}
                onBorrow={(legIndex, leg) => borrowLeg(i, legIndex, leg)}
                open={open[i] ?? true}
                onToggle={() => setOpen((prev) => prev.map((v, k) => (k === i ? !v : v)))}
              />
            ))}
          </div>
          {built.length < 3 && (
            <p className="text-sm text-muted">
              Only {built.length} {built.length === 1 ? "combination fits" : "combinations fit"} these settings.
              Widen the dates, add bet types or choose fewer games for more options.
            </p>
          )}
        </div>
      )}

      <SavedList
        list={saved}
        checking={checking}
        onCheck={() => checkSaved(saved)}
        onStatus={(id, status) => updateSaved((prev) => prev.map((p) => (p.id === id ? { ...p, status } : p)))}
        onRemove={(id) => updateSaved((prev) => prev.filter((p) => p.id !== id))}
      />

      <p className="rounded-xl bg-surface-2 p-4 text-xs leading-relaxed text-muted">
        Odds are real bookmaker prices (mostly Betsson, whose prices track Stake&apos;s closely) from The Odds API.
        Stake itself isn&apos;t available, so always check the final price on Stake before betting. Player-to-score
        prices come from US bookmakers only and are rough. The options can share games. Odds refresh about once a
        day, so lines may have moved. &quot;All hit&quot; is the market&apos;s implied chance with the bookmaker&apos;s margin
        removed, and parlays still lose money over time because the margin multiplies across legs. Times are shown
        in your own time zone. For information only, not betting advice.
        {meta.updated && ` Odds fetched ${meta.updated}.`}
        {remaining !== null && ` Odds API credits left this month: ${remaining}.`}
      </p>
    </div>
  );
}
