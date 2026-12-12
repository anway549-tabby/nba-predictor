/**
 * ESPN Public API Client
 *
 * Uses ESPN's free public API - no authentication required
 * This is the same data that appears in Google search results for NBA games
 *
 * Endpoints:
 * - Scoreboard: https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard
 * - Team schedule: https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/{teamId}/schedule
 * - Game summary: https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event={gameId}
 */

import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';

const ESPN_BASE_URL = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

// ESPN's edge (Akamai) started returning 403 to this app's requests on
// 2026-12-03 while the same URLs stayed 200 from a residential IP, which
// stalled every daily refresh for ten days. A bare User-Agent on a datacenter
// egress IP is the fingerprint it rejects, so send the full header set a real
// browser XHR sends. ESPN_PROXY_URL is the escape hatch if the IP itself is
// the problem: point it at an egress ESPN does not block and nothing else
// needs to change.
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.espn.com/',
  Origin: 'https://www.espn.com',
  'Cache-Control': 'no-cache'
};

// Requests that ESPN rejects or drops are retried with backoff rather than
// failing the refresh outright — a single 403 used to cost a whole day of data.
const MAX_ATTEMPTS = 4;
const RETRY_STATUS = [403, 408, 429, 500, 502, 503, 504];

function buildClient(baseURL: string): AxiosInstance {
  const proxyUrl = process.env.ESPN_PROXY_URL;

  return axios.create({
    baseURL,
    timeout: 20000,
    headers: BROWSER_HEADERS,
    // A proxy is only used when explicitly configured.
    ...(proxyUrl ? { proxy: parseProxy(proxyUrl) } : {})
  });
}

function parseProxy(proxyUrl: string): AxiosRequestConfig['proxy'] {
  const url = new URL(proxyUrl);
  return {
    protocol: url.protocol.replace(':', ''),
    host: url.hostname,
    port: parseInt(url.port || (url.protocol === 'https:' ? '443' : '80')),
    ...(url.username
      ? { auth: { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) } }
      : {})
  };
}

const espnClient = buildClient(ESPN_BASE_URL);

/**
 * GET an ESPN path, retrying the statuses ESPN uses to shed traffic.
 * Throws the last error once every attempt has been used.
 */
async function espnGet(path: string, config?: AxiosRequestConfig): Promise<any> {
  let lastError: any;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await espnClient.get(path, config);
    } catch (error: any) {
      lastError = error;
      const status = error?.response?.status;
      const retryable = status === undefined || RETRY_STATUS.includes(status);

      if (!retryable || attempt === MAX_ATTEMPTS) break;

      // 1s, 2s, 4s — enough to ride out a short-lived edge block.
      const delayMs = 1000 * Math.pow(2, attempt - 1);
      console.warn(`  ⚠️  ESPN ${path} failed (${status ?? error.code}); retry ${attempt}/${MAX_ATTEMPTS - 1} in ${delayMs}ms`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

/**
 * Report what ESPN returns to this host, per candidate endpoint.
 *
 * Exists because a 403 here is invisible from any other machine: the same
 * URLs answer 200 from a laptop. Read it from /api/admin/espn-probe to see
 * which host the deployed egress can actually reach.
 */
export async function probeESPNHosts(date: string): Promise<any[]> {
  const dateCompact = date.replace(/-/g, '');

  const candidates = [
    { name: 'site.api (scoreboard)', url: `${ESPN_BASE_URL}/scoreboard?dates=${dateCompact}` },
    { name: 'core.api (events)', url: `https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/events?dates=${dateCompact}` },
    { name: 'cdn (core schedule)', url: `https://cdn.espn.com/core/nba/schedule?xhr=1&date=${dateCompact}` }
  ];

  const results = [];

  for (const candidate of candidates) {
    for (const headerMode of ['browser', 'bare'] as const) {
      const started = Date.now();
      try {
        const response = await axios.get(candidate.url, {
          timeout: 15000,
          headers: headerMode === 'browser' ? BROWSER_HEADERS : { 'User-Agent': 'Mozilla/5.0' },
          validateStatus: () => true
        });

        results.push({
          endpoint: candidate.name,
          headers: headerMode,
          status: response.status,
          eventCount: response.data?.events?.length ?? response.data?.count ?? null,
          ms: Date.now() - started
        });
      } catch (error: any) {
        results.push({
          endpoint: candidate.name,
          headers: headerMode,
          status: error?.response?.status ?? null,
          error: error?.code ?? (error as Error).message,
          ms: Date.now() - started
        });
      }
    }
  }

  return results;
}

/**
 * ESPN Game interface
 */
export interface ESPNGame {
  id: string;
  date: string;
  name: string; // "Team A at Team B"
  shortName: string; // "TEAM1 @ TEAM2"
  // 1 = preseason, 2 = regular-season, 3 = post-season. Optional: a payload
  // without it leaves seasonType null, which is treated as not predictable.
  season?: {
    year: number;
    type: number;
    slug: string;
  };
  status: {
    type: {
      name: string; // "STATUS_SCHEDULED" | "STATUS_IN_PROGRESS" | "STATUS_FINAL"
      completed: boolean;
    };
  };
  competitions: Array<{
    id: string;
    date: string;
    competitors: Array<{
      id: string;
      team: {
        id: string;
        abbreviation: string;
        displayName: string;
      };
      homeAway: 'home' | 'away';
      score: string;
      winner?: boolean;
    }>;
  }>;
}

/**
 * ESPN Player Stats interface
 */
export interface ESPNPlayerStats {
  athlete: {
    id: string;
    displayName: string;
    shortName: string;
  };
  team: {
    id: string;
    abbreviation: string;
  };
  stats: string[]; // ["MIN", "FG", "3PT", "FT", "OREB", "DREB", "REB", "AST", "STL", "BLK", "TO", "PF", "PTS"]
}

/**
 * Parsed player stats
 */
export interface ParsedPlayerStats {
  playerId: string;
  playerName: string;
  teamId: string;
  teamAbbr: string;
  gameId: string;
  minutes: number;
  points: number;
  rebounds: number;
  assists: number;
}

/**
 * Fetch scoreboard for a specific date
 * @param date - Date in YYYY-MM-DD format (defaults to today)
 * @returns Array of games
 */
export async function fetchESPNScoreboard(date?: string): Promise<ESPNGame[]> {
  try {
    const params: any = {};
    if (date) {
      // Convert YYYY-MM-DD to YYYYMMDD
      params.dates = date.replace(/-/g, '');
    }

    console.log(`📅 Fetching ESPN scoreboard${date ? ` for ${date}` : ''}...`);

    const response = await espnGet('/scoreboard', { params });
    const games = response.data?.events || [];

    console.log(`✓ Found ${games.length} games from ESPN`);
    return games;

  } catch (error) {
    console.error(`✗ Error fetching ESPN scoreboard:`, error);
    throw error;
  }
}

/**
 * Fetch detailed game summary with player stats
 * @param gameId - ESPN game ID
 * @returns Game summary with box score
 */
export async function fetchESPNGameSummary(gameId: string): Promise<any> {
  try {
    console.log(`  📊 Fetching game summary for ${gameId}...`);

    const response = await espnGet('/summary', {
      params: { event: gameId }
    });

    return response.data;

  } catch (error) {
    console.error(`  ✗ Error fetching game summary for ${gameId}:`, error);
    throw error;
  }
}

/**
 * Parse player stats from ESPN box score
 * @param boxscore - ESPN boxscore data
 * @param gameId - Game ID
 * @returns Array of parsed player stats
 */
export function parseESPNPlayerStats(boxscore: any, gameId: string): ParsedPlayerStats[] {
  const playerStats: ParsedPlayerStats[] = [];

  try {
    // ESPN structure: boxscore.players = [{team, statistics}]
    const players = boxscore?.players || [];

    for (const teamData of players) {
      const teamId = teamData.team?.id;
      const teamAbbr = teamData.team?.abbreviation;

      if (!teamId || !teamAbbr) continue;

      // Get statistics (contains names array and athletes array)
      const statistics = teamData.statistics || [];

      for (const stat of statistics) {
        const names = stat.names || []; // ["MIN", "PTS", "FG", "3PT", "FT", "REB", "AST", ...]
        const athletes = stat.athletes || [];

        // Find indices for stats we need
        const minIdx = names.indexOf('MIN');
        const ptsIdx = names.indexOf('PTS');
        const rebIdx = names.indexOf('REB');
        const astIdx = names.indexOf('AST');

        if (minIdx === -1 || ptsIdx === -1 || rebIdx === -1 || astIdx === -1) {
          console.warn('  ⚠️  Could not find required stat indices');
          continue;
        }

        for (const athleteData of athletes) {
          const athlete = athleteData.athlete;
          const stats = athleteData.stats || [];

          if (!athlete || stats.length === 0) continue;

          const minutes = parseMinutes(stats[minIdx] || '0');
          const points = parseInt(stats[ptsIdx]) || 0;
          const rebounds = parseInt(stats[rebIdx]) || 0;
          const assists = parseInt(stats[astIdx]) || 0;

          playerStats.push({
            playerId: athlete.id,
            playerName: athlete.displayName,
            teamId: teamId,
            teamAbbr: teamAbbr,
            gameId: gameId,
            minutes,
            points,
            rebounds,
            assists
          });
        }
      }
    }

    console.log(`  ✓ Parsed ${playerStats.length} player stats`);
    return playerStats;

  } catch (error) {
    console.error('  ✗ Error parsing player stats:', error);
    return [];
  }
}

/**
 * Parse minutes from ESPN format
 * ESPN uses format like "35" or "35:20"
 */
function parseMinutes(minStr: string): number {
  if (!minStr || minStr === '-' || minStr === 'DNP') return 0;

  if (minStr.includes(':')) {
    const parts = minStr.split(':');
    return parseInt(parts[0]) || 0;
  }

  return parseInt(minStr) || 0;
}

/**
 * Convert ESPN game to our format
 */
export function convertESPNGame(espnGame: ESPNGame): {
  gameId: string;
  gameDate: string;
  gameTime: string;
  status: string;
  seasonType: number | null;
  seasonSlug: string | null;
  homeTeam: { id: string; abbreviation: string; name: string; score?: number };
  awayTeam: { id: string; abbreviation: string; name: string; score?: number };
} {
  const competition = espnGame.competitions[0];
  const homeTeam = competition.competitors.find(c => c.homeAway === 'home')!;
  const awayTeam = competition.competitors.find(c => c.homeAway === 'away')!;

  let status = 'scheduled';
  if (espnGame.status.type.name === 'STATUS_FINAL') {
    status = 'final';
  } else if (espnGame.status.type.name === 'STATUS_IN_PROGRESS') {
    status = 'live';
  }

  return {
    gameId: espnGame.id,
    gameDate: espnGame.date.split('T')[0],
    gameTime: espnGame.date,
    status,
    seasonType: espnGame.season?.type ?? null,
    seasonSlug: espnGame.season?.slug ?? null,
    homeTeam: {
      id: homeTeam.team.id,
      abbreviation: homeTeam.team.abbreviation,
      name: homeTeam.team.displayName,
      score: parseInt(homeTeam.score) || undefined
    },
    awayTeam: {
      id: awayTeam.team.id,
      abbreviation: awayTeam.team.abbreviation,
      name: awayTeam.team.displayName,
      score: parseInt(awayTeam.score) || undefined
    }
  };
}

/**
 * Get completed games for a specific date
 */
export async function fetchCompletedGames(date: string): Promise<any[]> {
  const allGames = await fetchESPNScoreboard(date);
  const completedGames = allGames.filter(g => g.status.type.completed);

  console.log(`✓ Found ${completedGames.length} completed games on ${date}`);
  return completedGames.map(g => convertESPNGame(g));
}

/**
 * Get today's date in YYYY-MM-DD format
 */
export function getTodayEST(): string {
  // ESPN uses Eastern Time (EST/EDT)
  const now = new Date();
  const estOffset = -5 * 60 * 60 * 1000; // EST is UTC-5
  const estTime = new Date(now.getTime() + estOffset);
  return estTime.toISOString().split('T')[0];
}

/**
 * Get yesterday's date in YYYY-MM-DD format
 */
export function getYesterdayEST(): string {
  const now = new Date();
  const estOffset = -5 * 60 * 60 * 1000;
  const estTime = new Date(now.getTime() + estOffset);
  estTime.setDate(estTime.getDate() - 1);
  return estTime.toISOString().split('T')[0];
}
