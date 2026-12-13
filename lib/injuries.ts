import { unstable_cache } from "next/cache";
import { getScorers } from "@/lib/football";
import { LEAGUES } from "@/lib/leagues";
import { tokens } from "@/lib/teamNames";
import type { TeamAbsences } from "@/lib/teamNews";

// Team news (injuries and suspensions) from API-Football. Its free plan only serves
// the current season through the by-date call, which returns every injury for one
// day's matches in all leagues. Each day is cached for 6 hours, so the builder costs
// at most 7 calls per 6 hours out of the 100 a day the plan allows.

// API-Football league ids of the competitions the builder covers
const LEAGUE_IDS = new Set([39, 140, 135, 78, 61, 88, 94, 2, 3, 144, 307]);
const DAYS = 7;

type Raw = {
  player: { name: string; type: string; reason: string };
  team: { name: string };
  fixture: { date: string };
  league: { id: number };
};

async function fetchDay(day: string): Promise<Raw[]> {
  const key = process.env.API_FOOTBALL_KEY;
  if (!key) return [];
  const run = unstable_cache(
    async () => {
      const res = await fetch(`https://v3.football.api-sports.io/injuries?date=${day}`, {
        headers: { "x-apisports-key": key },
      });
      const body = await res.json();
      const failed = !res.ok || (body.errors && Object.keys(body.errors).length > 0);
      if (failed) throw new Error("team news unavailable"); // never cache a failure
      return (body.response as Raw[]).filter((r) => LEAGUE_IDS.has(r.league.id));
    },
    ["api-football-injuries", day],
    { revalidate: 6 * 60 * 60 },
  );
  try {
    return await run();
  } catch {
    return [];
  }
}

// "S. Adekugbe" and "Samuel Adekugbe" are the same player: same surname, and the
// first names agree (or one of them is only an initial).
function samePlayer(a: string, b: string) {
  const x = tokens(a.replace(/\./g, " "));
  const y = tokens(b.replace(/\./g, " "));
  if (!x.length || !y.length || x[x.length - 1] !== y[y.length - 1]) return false;
  if (x.length === 1 || y.length === 1) return true;
  return x[0][0] === y[0][0];
}

// Every team with players out in the next week, the key ones (a top-3 scorer or
// creator at their club, from this season's scorer lists) marked.
export async function getTeamNews(now: number): Promise<TeamAbsences[]> {
  const days = Array.from({ length: DAYS }, (_, i) => new Date(now + i * 86400000).toISOString().slice(0, 10));
  const [raws, scorerLists] = await Promise.all([
    Promise.all(days.map(fetchDay)),
    Promise.all(LEAGUES.map((l) => getScorers(l.code))),
  ]);

  // the three biggest contributors per club
  const byTeam = new Map<string, { name: string; goals: number; assists: number }[]>();
  for (const r of scorerLists) {
    if (!r.ok) continue;
    for (const s of r.data) byTeam.set(s.teamName, [...(byTeam.get(s.teamName) ?? []), s]);
  }
  const stars: { team: string; name: string; goals: number; assists: number }[] = [];
  for (const [team, list] of byTeam) {
    list
      .filter((s) => s.goals + s.assists >= 4)
      .sort((a, b) => b.goals + b.assists - (a.goals + a.assists))
      .slice(0, 3)
      .forEach((s) => stars.push({ team, ...s }));
  }
  const teamWords = (t: string) => new Set(tokens(t));
  const sameTeam = (a: string, b: string) => {
    const wa = teamWords(a);
    return tokens(b).some((w) => wa.has(w));
  };

  const out = new Map<string, TeamAbsences>();
  for (const r of raws.flat()) {
    const id = `${r.team.name}|${r.fixture.date}`;
    const entry = out.get(id) ?? { team: r.team.name, date: r.fixture.date, players: [] };
    if (entry.players.some((p) => p.name === r.player.name)) continue;
    const star = stars.find((s) => sameTeam(s.team, r.team.name) && samePlayer(s.name, r.player.name));
    entry.players.push({
      name: r.player.name,
      reason: r.player.reason,
      doubtful: r.player.type !== "Missing Fixture",
      key: !!star,
      detail: star ? `${star.goals} goals, ${star.assists} assists` : undefined,
    });
    out.set(id, entry);
  }
  return [...out.values()];
}
