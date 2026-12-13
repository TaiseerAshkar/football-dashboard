import type { Leg } from "@/lib/odds";
import { bestMatch } from "@/lib/teamNames";

// Who is missing a match (injured, suspended or doubtful), per team and fixture.
// Built on the server (lib/injuries.ts) and used in the browser by the builder.
export type TeamAbsences = {
  team: string;
  date: string; // kick-off
  players: { name: string; reason: string; doubtful: boolean; key: boolean; detail?: string }[];
};

const WINDOW_MS = 36 * 60 * 60 * 1000; // the two data sources can differ by a few hours

function find(list: TeamAbsences[], team: string, date: string) {
  const when = new Date(date).getTime();
  const near = list
    .filter((t) => Math.abs(new Date(t.date).getTime() - when) <= WINDOW_MS)
    .map((t) => ({ ...t, names: [t.team] }));
  return bestMatch(near, team);
}

const out = (t: TeamAbsences) => t.players.filter((p) => !p.doubtful);
const keyOut = (t?: TeamAbsences) => (t ? out(t).filter((p) => p.key) : []);

// "Saka (hamstring), Odegaard doubtful", key players first, at most three names
function describe(name: string, t: TeamAbsences) {
  const sorted = [...t.players].sort((a, b) => Number(b.key) - Number(a.key) || Number(a.doubtful) - Number(b.doubtful));
  const names = sorted
    .slice(0, 3)
    .map((p) => `${p.name}${p.key && p.detail ? ` (${p.detail})` : ""}${p.doubtful ? " doubtful" : ""}`);
  const more = t.players.length - names.length;
  return `${name} missing ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// Does team news make this bet riskier? A team backed to win (or not lose) that is
// without a key player or four-plus players is a risk; so is "over" or "both teams
// to score" when either side is without a key scorer.
export function newsImpact(
  leg: Leg,
  list: TeamAbsences[],
): { risky: boolean; note: string | null; teams: { name: string; players: TeamAbsences["players"] }[] } {
  const none = { risky: false, note: null, teams: [] };
  if (leg.kind === "player" || list.length === 0) return none;
  const h = find(list, leg.home, leg.date);
  const a = find(list, leg.away, leg.date);
  if (!h && !a) return none;
  // key players first, then confirmed absences before doubts
  const order = (t: TeamAbsences) =>
    [...t.players].sort((x, y) => Number(y.key) - Number(x.key) || Number(x.doubtful) - Number(y.doubtful));
  const teams = [
    ...(h ? [{ name: leg.home, players: order(h) }] : []),
    ...(a ? [{ name: leg.away, players: order(a) }] : []),
  ];

  const pick = leg.pick;
  const backsHome = pick === `${leg.home} to win` || pick === `${leg.home} or draw`;
  const backsAway = pick === `${leg.away} to win` || pick === `${leg.away} or draw`;
  const goalsUp = /^Over /.test(pick) || pick === "Both teams to score";

  let risky = false;
  if (backsHome || backsAway) {
    const side = backsHome ? h : a;
    risky = !!side && (keyOut(side).length > 0 || out(side).length >= 4);
  } else if (goalsUp) {
    risky = keyOut(h).length > 0 || keyOut(a).length > 0;
  }

  const parts = [h && describe(leg.home, h), a && describe(leg.away, a)].filter(Boolean);
  return { risky, note: parts.length ? `Team news: ${parts.join("; ")}.` : null, teams };
}
