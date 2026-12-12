/**
 * Admin Routes
 * Internal administrative endpoints
 */

import { Router, Request, Response } from 'express';
import { readFileSync } from 'fs';
import { join } from 'path';
import pool from '../config/database';
import { generatePredictionsForMatch, MatchNotPredictableError } from '../services/prediction/predictionService';
import { runMigrations } from '../db/migrations';
import { syncRosters } from '../services/ingestion/syncRosters';
import { backfillSeasonType } from '../services/ingestion/backfillSeasonType';
import { probeESPNHosts } from '../services/ingestion/espnApiClient';
import { PREDICTABLE_SEASON_TYPES } from '../types';

const router = Router();

/**
 * POST /api/admin/migrate
 * Run database migration (creates all tables)
 */
router.post('/migrate', async (req: Request, res: Response) => {
  try {
    console.log('🔄 Starting database migration...');

    // schema.sql creates the base tables, but `tsc` does not copy .sql files
    // into dist/, so on a deployed build the file is simply absent. That is
    // not fatal: the tables already exist in any deployed environment, and
    // the additive migrations below are what actually need to run.
    let schemaApplied = false;
    let schemaNote = '';

    try {
      const schemaPath = join(__dirname, '../db/schema.sql');
      const schema = readFileSync(schemaPath, 'utf-8');
      await pool.query(schema);
      schemaApplied = true;
    } catch (error) {
      schemaNote = `schema.sql not applied (${(error as Error).message})`;
      console.warn(`  ${schemaNote}`);
    }

    // Always run the inline additive migrations — these carry the column
    // changes and must land whether or not schema.sql was readable.
    const migrations = await runMigrations(pool);

    // Verify tables
    const result = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    const tables = result.rows.map(row => row.table_name);

    if (migrations.failed.length > 0) {
      console.error('❌ Some migrations failed');
      return res.status(500).json({
        success: false,
        error: 'Some migrations failed',
        schemaApplied,
        schemaNote,
        migrations,
        tables
      });
    }

    console.log('✅ Migration completed successfully!');

    res.json({
      success: true,
      message: 'Database migration completed successfully',
      schemaApplied,
      schemaNote,
      migrationsApplied: migrations.applied,
      tables
    });

  } catch (error) {
    console.error('❌ Migration failed:', error);
    res.status(500).json({
      success: false,
      error: 'Migration failed',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/generate-predictions
 * Generate predictions for all scheduled matches within 36 hours
 */
router.post('/generate-predictions', async (req: Request, res: Response) => {
  try {
    console.log('🔮 Generating predictions for scheduled matches...');

    const now = new Date();
    const threshold = new Date(now.getTime() + 36 * 60 * 60 * 1000);

    // Get all scheduled matches within 36 hours
    const matchesResult = await pool.query(`
      SELECT m.id, m.game_time,
             ht.abbreviation as home,
             at.abbreviation as away
      FROM matches m
      JOIN teams ht ON m.home_team_id = ht.id
      JOIN teams at ON m.away_team_id = at.id
      WHERE m.status = 'scheduled'
        AND m.game_time <= $1
        AND m.game_time > $2
        AND m.season_type = ANY($3::int[])
      ORDER BY m.game_time
    `, [threshold, now, PREDICTABLE_SEASON_TYPES]);

    console.log(`Found ${matchesResult.rows.length} scheduled matches`);

    const results = [];
    let successCount = 0;
    let errorCount = 0;

    for (const match of matchesResult.rows) {
      try {
        const predictions = await generatePredictionsForMatch(match.id);
        results.push({
          matchId: match.id,
          match: `${match.away} @ ${match.home}`,
          predictionsGenerated: predictions.length
        });
        successCount++;
      } catch (error) {
        if (error instanceof MatchNotPredictableError) {
          // Out of scope, not a failure.
          results.push({
            matchId: match.id,
            match: `${match.away} @ ${match.home}`,
            skipped: 'not a regular season or playoff game'
          });
          continue;
        }
        results.push({
          matchId: match.id,
          match: `${match.away} @ ${match.home}`,
          error: (error as Error).message
        });
        errorCount++;
      }
    }

    console.log(`✅ Prediction generation completed!`);
    console.log(`   Success: ${successCount}, Errors: ${errorCount}`);

    res.json({
      success: true,
      message: 'Prediction generation completed',
      matchesProcessed: matchesResult.rows.length,
      successCount,
      errorCount,
      results
    });

  } catch (error) {
    console.error('❌ Prediction generation failed:', error);
    res.status(500).json({
      success: false,
      error: 'Prediction generation failed',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/refresh-times
 * Refresh game times from ESPN for all scheduled matches
 */
router.post('/refresh-times', async (req: Request, res: Response) => {
  try {
    console.log('🔄 Refreshing schedule times from ESPN...');

    // Dynamic import
    const { fetchESPNScoreboard, convertESPNGame } = require('../services/ingestion/espnApiClient');

    // Get all scheduled matches
    const scheduled = await pool.query(`
      SELECT id, nba_game_id, game_date, game_time
      FROM matches
      WHERE status = 'scheduled'
      ORDER BY game_date
    `);

    console.log(`Found ${scheduled.rows.length} scheduled matches`);

    // Group by date
    const dateMap = new Map<string, any[]>();
    for (const match of scheduled.rows) {
      const date = match.game_date.toISOString().split('T')[0];
      if (!dateMap.has(date)) {
        dateMap.set(date, []);
      }
      dateMap.get(date)!.push(match);
    }

    let updated = 0;
    let unchanged = 0;
    const updates = [];

    // Process each date
    for (const [date, matches] of dateMap.entries()) {
      try {
        const espnGames = await fetchESPNScoreboard(date);

        for (const match of matches) {
          const espnGame = espnGames.find((g: any) => g.id === match.nba_game_id);

          if (espnGame) {
            const converted = convertESPNGame(espnGame);
            const oldTime = new Date(match.game_time);
            const newTime = new Date(converted.gameTime);

            if (oldTime.getTime() !== newTime.getTime()) {
              await pool.query(
                'UPDATE matches SET game_time = $1, game_date = $2 WHERE id = $3',
                [newTime, new Date(converted.gameDate), match.id]
              );

              updates.push({
                matchId: match.id,
                oldTime: oldTime.toISOString(),
                newTime: newTime.toISOString()
              });

              updated++;
            } else {
              unchanged++;
            }
          }
        }

        await new Promise(r => setTimeout(r, 300));
      } catch (error) {
        console.error(`Error processing date ${date}:`, error);
      }
    }

    console.log(`✅ Refresh complete: ${updated} updated, ${unchanged} unchanged`);

    res.json({
      success: true,
      message: 'Schedule times refreshed from ESPN',
      updated,
      unchanged,
      total: scheduled.rows.length,
      updates: updates.slice(0, 10) // Show first 10 updates
    });

  } catch (error) {
    console.error('❌ Refresh failed:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to refresh times',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/fix-times
 * Fix incorrect times by subtracting 5.5 hours from all scheduled matches
 */
router.post('/fix-times', async (req: Request, res: Response) => {
  try {
    console.log('🔧 Fixing incorrect schedule times...');

    // Get all scheduled matches with incorrect times
    const result = await pool.query(`
      UPDATE matches
      SET game_time = game_time - INTERVAL '5.5 hours',
          game_date = (game_time - INTERVAL '5.5 hours')::date
      WHERE status = 'scheduled'
      RETURNING id, nba_game_id, game_time
    `);

    console.log(`✅ Fixed ${result.rows.length} matches`);

    res.json({
      success: true,
      message: `Fixed ${result.rows.length} scheduled match times`,
      updated: result.rows.length,
      sample: result.rows.slice(0, 5).map(r => ({
        id: r.id,
        gameId: r.nba_game_id,
        newTime: r.game_time
      }))
    });

  } catch (error) {
    console.error('❌ Fix failed:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fix times',
      message: (error as Error).message
    });
  }
});

/**
 * GET /api/admin/debug-match/:matchId
 * Debug why predictions aren't generating for a match
 */
router.get('/debug-match/:matchId', async (req: Request, res: Response) => {
  try {
    const matchId = parseInt(req.params.matchId);

    // Get match info
    const match = await pool.query(`
      SELECT m.id, m.home_team_id, m.away_team_id,
             ht.name as home_name, ht.abbreviation as home,
             at.name as away_name, at.abbreviation as away
      FROM matches m
      JOIN teams ht ON m.home_team_id = ht.id
      JOIN teams at ON m.away_team_id = at.id
      WHERE m.id = $1
    `, [matchId]);

    if (match.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Match not found' });
    }

    const m = match.rows[0];

    // Check players for both teams
    const homePlayers = await pool.query(
      'SELECT COUNT(*) as count FROM players WHERE current_team_id = $1',
      [m.home_team_id]
    );

    const awayPlayers = await pool.query(
      'SELECT COUNT(*) as count FROM players WHERE current_team_id = $1',
      [m.away_team_id]
    );

    // Check eligible players (15+ games)
    const eligible = await pool.query(`
      SELECT p.id, p.first_name || ' ' || p.last_name as name,
             t.abbreviation, COUNT(pgs.id) as games
      FROM players p
      JOIN teams t ON p.current_team_id = t.id
      LEFT JOIN player_game_stats pgs ON p.id = pgs.player_id
      WHERE t.id IN ($1, $2)
      GROUP BY p.id, p.first_name, p.last_name, t.abbreviation
      HAVING COUNT(pgs.id) >= 15
      ORDER BY games DESC
      LIMIT 10
    `, [m.home_team_id, m.away_team_id]);

    res.json({
      success: true,
      match: {
        id: m.id,
        matchup: `${m.away} @ ${m.home}`,
        homeTeam: { id: m.home_team_id, name: m.home_name, abbreviation: m.home },
        awayTeam: { id: m.away_team_id, name: m.away_name, abbreviation: m.away }
      },
      playerCounts: {
        home: parseInt(homePlayers.rows[0].count),
        away: parseInt(awayPlayers.rows[0].count),
        eligibleTotal: eligible.rows.length
      },
      sampleEligiblePlayers: eligible.rows
    });

  } catch (error) {
    console.error('Debug failed:', error);
    res.status(500).json({
      success: false,
      error: 'Debug failed',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/purge-allstar-data
 * Delete All-Star / exhibition game data from player_game_stats and matches tables.
 */
router.post('/purge-allstar-data', async (req: Request, res: Response) => {
  try {
    const NBA_ABBRS = [
      'ATL','BOS','BKN','CHA','CHI','CLE','DAL','DEN','DET','GS',
      'HOU','IND','LAC','LAL','MEM','MIA','MIL','MIN','NO','NY',
      'OKC','ORL','PHI','PHX','POR','SA','SAC','TOR','UTAH','WSH'
    ];
    const placeholders = NBA_ABBRS.map((_,i) => `$${i+1}`).join(',');

    // Find non-NBA teams
    const nonNBATeams = await pool.query(
      `SELECT id, abbreviation, name FROM teams WHERE abbreviation NOT IN (${placeholders})`,
      NBA_ABBRS
    );
    console.log(`Found ${nonNBATeams.rows.length} non-NBA team(s):`, nonNBATeams.rows.map((t: any) => t.abbreviation));

    if (nonNBATeams.rows.length === 0) {
      return res.json({ success: true, message: 'No non-NBA teams found — nothing to purge' });
    }

    const nonNBATeamIds = nonNBATeams.rows.map((t: any) => t.id);

    // Delete player_game_stats for those teams
    const statsDeleted = await pool.query(
      `DELETE FROM player_game_stats WHERE team_id = ANY($1) OR opponent_team_id = ANY($1)`,
      [nonNBATeamIds]
    );

    // Delete predictions tied to those matches
    const nonNBAMatches = await pool.query(
      `SELECT id FROM matches WHERE home_team_id = ANY($1) OR away_team_id = ANY($1)`,
      [nonNBATeamIds]
    );
    const matchIds = nonNBAMatches.rows.map((m: any) => m.id);

    let predictionsDeletedCount = 0;
    if (matchIds.length > 0) {
      const r = await pool.query(
        `DELETE FROM predictions WHERE match_id = ANY($1)`,
        [matchIds]
      );
      predictionsDeletedCount = r.rowCount ?? 0;
    }

    // Delete those matches
    const matchesDeleted = await pool.query(
      `DELETE FROM matches WHERE home_team_id = ANY($1) OR away_team_id = ANY($1)`,
      [nonNBATeamIds]
    );

    // Delete the non-NBA teams themselves
    await pool.query(`DELETE FROM teams WHERE id = ANY($1)`, [nonNBATeamIds]);

    res.json({
      success: true,
      nonNBATeams: nonNBATeams.rows.map((t: any) => t.abbreviation),
      statsDeleted: statsDeleted.rowCount ?? 0,
      matchesDeleted: matchesDeleted.rowCount ?? 0,
      predictionsDeleted: predictionsDeletedCount
    });
  } catch (error) {
    console.error('Error purging All-Star data:', error);
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

/**
 * GET /api/admin/player-lookup?name=Anthony Edwards
 * Look up a player's data and game count
 */
router.get('/player-lookup', async (req: Request, res: Response) => {
  try {
    const name = req.query.name as string;
    if (!name) {
      return res.status(400).json({ success: false, error: 'name query param required' });
    }

    const players = await pool.query(`
      SELECT p.id, p.first_name, p.last_name,
             t.abbreviation as team, t.name as team_name,
             COUNT(pgs.id) as game_count
      FROM players p
      LEFT JOIN teams t ON p.current_team_id = t.id
      LEFT JOIN player_game_stats pgs ON p.id = pgs.player_id
      WHERE LOWER(p.first_name || ' ' || p.last_name) LIKE LOWER($1)
      GROUP BY p.id, p.first_name, p.last_name, t.abbreviation, t.name
      ORDER BY game_count DESC
    `, [`%${name}%`]);

    // For each found player get all games used in predictions (team's last 15)
    const results = await Promise.all(players.rows.map(async (p: any) => {
      // Get the team's last 15 completed NBA games
      const NBA_ABBRS = ['ATL','BOS','BKN','CHA','CHI','CLE','DAL','DEN','DET','GS',
        'HOU','IND','LAC','LAL','MEM','MIA','MIL','MIN','NO','NY',
        'OKC','ORL','PHI','PHX','POR','SA','SAC','TOR','UTAH','WSH'];

      const teamGames = await pool.query(`
        SELECT m.id as match_id, m.game_date,
               CASE WHEN m.home_team_id = p.current_team_id THEN at.abbreviation ELSE ht.abbreviation END as opponent
        FROM players p
        JOIN matches m ON (m.home_team_id = p.current_team_id OR m.away_team_id = p.current_team_id)
        JOIN teams ht ON m.home_team_id = ht.id
        JOIN teams at ON m.away_team_id = at.id
        WHERE p.id = $1 AND m.status = 'final'
          AND ht.abbreviation = ANY($2) AND at.abbreviation = ANY($2)
        ORDER BY m.game_date DESC
        LIMIT 15
      `, [p.id, NBA_ABBRS]);

      const predictionGames = await Promise.all(teamGames.rows.map(async (tg: any) => {
        const stat = await pool.query(`
          SELECT pgs.minutes_played, pgs.points, pgs.rebounds, pgs.assists
          FROM player_game_stats pgs
          WHERE pgs.player_id = $1 AND pgs.match_id = $2
        `, [p.id, tg.match_id]);
        if (stat.rows.length > 0) {
          const s = stat.rows[0];
          return { date: tg.game_date, opponent: tg.opponent, minutes: s.minutes_played, points: s.points, rebounds: s.rebounds, assists: s.assists, source: 'real' };
        }
        return { date: tg.game_date, opponent: tg.opponent, minutes: 0, points: 0, rebounds: 0, assists: 0, source: 'placeholder' };
      }));

      return { ...p, predictionGames };
    }));

    res.json({ success: true, count: results.length, data: results });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

/**
 * POST /api/admin/regenerate-predictions
 * Delete and regenerate predictions for all upcoming matches (status = scheduled).
 */
router.post('/regenerate-predictions', async (req: Request, res: Response) => {
  try {
    // Every scheduled match, with its season type so non-predictable ones can
    // have stale predictions cleared without new ones being generated.
    const upcomingMatches = await pool.query(`
      SELECT m.id, m.game_date, m.season_type, ht.abbreviation as home, at.abbreviation as away
      FROM matches m
      JOIN teams ht ON m.home_team_id = ht.id
      JOIN teams at ON m.away_team_id = at.id
      WHERE m.status = 'scheduled'
      ORDER BY m.game_date ASC
    `);

    console.log(`🔄 Regenerating predictions for ${upcomingMatches.rows.length} matches...`);

    const results = [];
    let skipped = 0;

    for (const match of upcomingMatches.rows) {
      // Clear existing predictions for this match. For a preseason match this
      // is the whole job — nothing is generated to replace them.
      await pool.query('DELETE FROM predictions WHERE match_id = $1', [match.id]);

      if (!PREDICTABLE_SEASON_TYPES.includes(match.season_type)) {
        skipped++;
        console.log(`  ⏭️  ${match.away} @ ${match.home}: not regular season/playoffs - cleared only`);
        continue;
      }

      try {
        const predictions = await generatePredictionsForMatch(match.id);
        results.push({ matchId: match.id, matchup: `${match.away} @ ${match.home}`, predictions: predictions.length });
        console.log(`  ✅ ${match.away} @ ${match.home}: ${predictions.length} predictions`);
      } catch (error) {
        if (error instanceof MatchNotPredictableError) {
          skipped++;
          console.log(`  ⏭️  ${match.away} @ ${match.home}: ${error.message}`);
          continue;
        }
        throw error;
      }
    }

    res.json({
      success: true,
      matchesProcessed: results.length,
      matchesSkipped: skipped,
      results
    });
  } catch (error) {
    console.error('Error regenerating predictions:', error);
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

/**
 * POST /api/admin/run-daily-refresh
 * Manually trigger the daily refresh job
 */
router.post('/run-daily-refresh', async (req: Request, res: Response) => {
  try {
    console.log('🔄 Manually triggering daily refresh...');

    // Dynamic import to avoid loading at startup
    const { runDailyRefreshESPN } = require('../services/ingestion/dailyRefreshESPN');

    // Run in background but don't wait for completion
    runDailyRefreshESPN()
      .then(() => {
        console.log('✅ Daily refresh completed successfully');
      })
      .catch((error: Error) => {
        console.error('❌ Daily refresh failed:', error);
      });

    // Return immediately
    res.json({
      success: true,
      message: 'Daily refresh job started in background. Check logs for progress.'
    });

  } catch (error) {
    console.error('❌ Failed to start refresh:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to start daily refresh',
      message: (error as Error).message
    });
  }
});

/**
 * GET /api/admin/db-stats
 * Get current database statistics
 */
router.get('/db-stats', async (req: Request, res: Response) => {
  try {
    // Get total counts
    const matchCount = await pool.query('SELECT COUNT(*) as count FROM matches');
    const statsCount = await pool.query('SELECT COUNT(*) as count FROM player_game_stats');
    const playerCount = await pool.query('SELECT COUNT(*) as count FROM players');

    // Get players with 15+ games
    const eligibleCount = await pool.query(`
      SELECT COUNT(DISTINCT p.id) as count
      FROM players p
      JOIN player_game_stats pgs ON p.id = pgs.player_id
      GROUP BY p.id
      HAVING COUNT(pgs.id) >= 15
    `);

    // Get team distribution
    const teamStats = await pool.query(`
      SELECT t.abbreviation, t.name,
             COUNT(DISTINCT p.id) as players,
             COUNT(DISTINCT pgs.id) as total_stats,
             COUNT(DISTINCT CASE WHEN pgs_count.games >= 15 THEN p.id END) as eligible_players
      FROM teams t
      LEFT JOIN players p ON p.current_team_id = t.id
      LEFT JOIN player_game_stats pgs ON p.id = pgs.player_id
      LEFT JOIN (
        SELECT player_id, COUNT(*) as games
        FROM player_game_stats
        GROUP BY player_id
      ) pgs_count ON p.id = pgs_count.player_id
      GROUP BY t.id, t.abbreviation, t.name
      ORDER BY eligible_players DESC, total_stats DESC
      LIMIT 30
    `);

    // Get recent matches
    const recentMatches = await pool.query(`
      SELECT m.id, m.nba_game_id, m.game_date, m.status,
             ht.abbreviation as home, at.abbreviation as away,
             COUNT(pgs.id) as stats_count
      FROM matches m
      JOIN teams ht ON m.home_team_id = ht.id
      JOIN teams at ON m.away_team_id = at.id
      LEFT JOIN player_game_stats pgs ON m.id = pgs.match_id
      WHERE m.status = 'completed'
      GROUP BY m.id, m.nba_game_id, m.game_date, m.status, ht.abbreviation, at.abbreviation
      ORDER BY m.game_date DESC
      LIMIT 10
    `);

    res.json({
      success: true,
      totals: {
        matches: parseInt(matchCount.rows[0].count),
        playerStats: parseInt(statsCount.rows[0].count),
        players: parseInt(playerCount.rows[0].count),
        eligiblePlayers: eligibleCount.rows.length
      },
      teamDistribution: teamStats.rows,
      recentMatches: recentMatches.rows
    });

  } catch (error) {
    console.error('Error fetching database stats:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch database stats',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/run-backfill
 * Manually trigger the backfill job to load historical data
 */
router.post('/run-backfill', async (req: Request, res: Response) => {
  try {
    console.log('🔄 Manually triggering backfill...');

    // Get parameters from request body (optional)
    const targetGames = req.body?.targetGames || 500;
    const maxDaysBack = req.body?.maxDaysBack || 120;

    // Dynamic import to avoid loading at startup
    const { backfillESPN } = require('../services/ingestion/backfillESPN');

    // Run in background but don't wait for completion
    backfillESPN(targetGames, maxDaysBack)
      .then((result: any) => {
        console.log('✅ Backfill completed successfully:', result);
      })
      .catch((error: Error) => {
        console.error('❌ Backfill failed:', error);
      });

    // Return immediately
    res.json({
      success: true,
      message: `Backfill job started in background. Target: ${targetGames} games over ${maxDaysBack} days. This will take ~90 minutes. Check logs for progress.`,
      parameters: {
        targetGames,
        maxDaysBack
      }
    });

  } catch (error) {
    console.error('❌ Failed to start backfill:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to start backfill',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/fix-allstar-corruption
 * Fix players whose current_team_id was corrupted by All-Star game data.
 * Reassigns them to the team they played for in their most recent regular-season game.
 */
router.post('/fix-allstar-corruption', async (req: Request, res: Response) => {
  try {
    const NBA_ABBRS = [
      'ATL','BOS','BKN','CHA','CHI','CLE','DAL','DEN','DET','GS',
      'HOU','IND','LAC','LAL','MEM','MIA','MIL','MIN','NO','NY',
      'OKC','ORL','PHI','PHX','POR','SA','SAC','TOR','UTAH','WSH'
    ];

    // Find players whose current team is NOT one of the 30 NBA teams
    const corrupted = await pool.query(`
      SELECT p.id, p.first_name || ' ' || p.last_name as name, t.abbreviation as bad_team
      FROM players p
      JOIN teams t ON p.current_team_id = t.id
      WHERE t.abbreviation NOT IN (${NBA_ABBRS.map((_,i) => `$${i+1}`).join(',')})
    `, NBA_ABBRS);

    console.log(`Found ${corrupted.rows.length} corrupted player(s)`);
    const fixed = [];
    const failed = [];

    for (const player of corrupted.rows) {
      // Find their most recent stat against a real NBA team to determine real team
      const lastGame = await pool.query(`
        SELECT t.id as team_id, t.abbreviation
        FROM player_game_stats pgs
        JOIN teams t ON pgs.team_id = t.id
        WHERE pgs.player_id = $1
          AND t.abbreviation IN (${NBA_ABBRS.map((_,i) => `$${i+2}`).join(',')})
        ORDER BY pgs.game_date DESC
        LIMIT 1
      `, [player.id, ...NBA_ABBRS]);

      if (lastGame.rows.length > 0) {
        await pool.query(
          'UPDATE players SET current_team_id = $1 WHERE id = $2',
          [lastGame.rows[0].team_id, player.id]
        );
        fixed.push({ name: player.name, from: player.bad_team, to: lastGame.rows[0].abbreviation });
        console.log(`  ✅ ${player.name}: ${player.bad_team} → ${lastGame.rows[0].abbreviation}`);
      } else {
        failed.push({ name: player.name, team: player.bad_team });
        console.log(`  ⚠️  ${player.name}: no regular-season games found`);
      }
    }

    res.json({
      success: true,
      corruptedFound: corrupted.rows.length,
      fixed: fixed.length,
      failed: failed.length,
      details: { fixed, failed }
    });
  } catch (error) {
    console.error('Error fixing All-Star corruption:', error);
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

/**
 * POST /api/admin/cleanup-old-schedule
 * Remove today's scheduled matches (per PRD, only tomorrow+ should be shown)
 */
router.post('/cleanup-old-schedule', async (req: Request, res: Response) => {
  try {
    // Get today's date in IST
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);
    const todayIST = istNow.toISOString().split('T')[0];

    console.log(`🧹 Cleaning up scheduled matches for today (${todayIST}) and earlier...`);

    // Delete scheduled matches for today and past dates
    const result = await pool.query(`
      DELETE FROM matches
      WHERE status = 'scheduled'
        AND DATE(game_time AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') <= $1
      RETURNING id, nba_game_id, game_time
    `, [todayIST]);

    console.log(`✅ Removed ${result.rows.length} old scheduled matches`);

    res.json({
      success: true,
      message: `Removed ${result.rows.length} scheduled matches for today (${todayIST}) and earlier`,
      removed: result.rows.length,
      sample: result.rows.slice(0, 5)
    });

  } catch (error) {
    console.error('Error cleaning up schedule:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to cleanup schedule',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/sync-rosters
 * Rebuild players.current_team_id from ESPN's 30 current rosters.
 *
 * Players on a current roster are upserted onto that team; players on no
 * current roster have their team cleared, which removes them from match
 * rosters without touching their historical stats. Safe to re-run.
 */
router.post('/sync-rosters', async (req: Request, res: Response) => {
  try {
    const result = await syncRosters();

    res.json({
      success: true,
      message:
        `Synced ${result.teamsProcessed} rosters: ${result.teamChanged} players reassigned, ` +
        `${result.playersCreated} created, ${result.playersCleared} cleared (no longer on a roster)`,
      ...result
    });
  } catch (error) {
    console.error('Error syncing rosters:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to sync rosters',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/backfill-season-type
 * Populate matches.season_type / season_slug from ESPN for existing rows.
 *
 * One-shot repair for matches created before the column existed. Until it
 * runs, every match has season_type NULL and is therefore not predictable.
 */
router.post('/backfill-season-type', async (req: Request, res: Response) => {
  try {
    const result = await backfillSeasonType();

    res.json({
      success: true,
      message: `Backfilled ${result.matchesUpdated}/${result.matchesTotal} matches`,
      ...result
    });
  } catch (error) {
    console.error('Error backfilling season type:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to backfill season type',
      message: (error as Error).message
    });
  }
});

/**
 * POST /api/admin/purge-unpredictable-predictions
 * Delete predictions attached to any match that is not regular season or
 * playoffs (preseason, or an unconfirmed NULL season type).
 *
 * Predictions are derived data and are regenerated by the daily refresh, so
 * deleting them loses nothing. Run after backfill-season-type.
 */
router.post('/purge-unpredictable-predictions', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `DELETE FROM predictions
       WHERE match_id IN (
         SELECT id FROM matches
         WHERE season_type IS NULL OR NOT (season_type = ANY($1::int[]))
       )
       RETURNING match_id`,
      [PREDICTABLE_SEASON_TYPES]
    );

    const affectedMatches = new Set(result.rows.map(r => r.match_id));

    console.log(`Purged ${result.rowCount} predictions across ${affectedMatches.size} matches`);

    res.json({
      success: true,
      message:
        `Deleted ${result.rowCount} prediction(s) across ${affectedMatches.size} ` +
        `non-regular-season match(es)`,
      predictionsDeleted: result.rowCount,
      matchesAffected: affectedMatches.size
    });
  } catch (error) {
    console.error('Error purging predictions:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to purge predictions',
      message: (error as Error).message
    });
  }
});

/**
 * GET /api/admin/season-type-audit
 * Distribution of season_type across matches, plus how many predictions hang
 * off each bucket. Use it to confirm the backfill and purge both landed.
 */
router.get('/season-type-audit', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(`
      SELECT
        m.season_type,
        m.season_slug,
        COUNT(DISTINCT m.id) as matches,
        COUNT(p.id) as predictions
      FROM matches m
      LEFT JOIN predictions p ON p.match_id = m.id
      GROUP BY m.season_type, m.season_slug
      ORDER BY m.season_type NULLS FIRST
    `);

    res.json({
      success: true,
      predictableSeasonTypes: PREDICTABLE_SEASON_TYPES,
      buckets: result.rows.map(r => ({
        seasonType: r.season_type,
        seasonSlug: r.season_slug,
        matches: parseInt(r.matches, 10),
        predictions: parseInt(r.predictions, 10),
        predictable: PREDICTABLE_SEASON_TYPES.includes(r.season_type)
      }))
    });
  } catch (error) {
    console.error('Error auditing season types:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to audit season types',
      message: (error as Error).message
    });
  }
});

/**
 * GET /api/admin/refresh-diagnostics
 * Read-only. Answers "did the refresh run, when, and what did it do" —
 * the refresh log, when predictions were actually written, and any past
 * match still not marked final (a game whose box score was never ingested).
 */
router.get('/refresh-diagnostics', async (req: Request, res: Response) => {
  try {
    const log = await pool.query(`
      SELECT refresh_date, refresh_timestamp, status,
             games_fetched, stats_fetched, error_message
      FROM data_refresh_log
      ORDER BY refresh_timestamp DESC
      LIMIT 12
    `);

    // When predictions were written, bucketed by the match date they cover.
    // A gap here shows a slate that no run ever predicted.
    const predictionWrites = await pool.query(`
      SELECT
        DATE(m.game_time AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') as match_date_ist,
        COUNT(DISTINCT m.id) as matches,
        COUNT(p.id) as predictions,
        MIN(p.prediction_date) as first_written,
        MAX(p.prediction_date) as last_written
      FROM matches m
      LEFT JOIN predictions p ON p.match_id = m.id
      WHERE m.game_time > NOW() - INTERVAL '6 days'
        AND m.season_type = ANY($1::int[])
      GROUP BY 1
      ORDER BY 1
    `, [PREDICTABLE_SEASON_TYPES]);

    // Past games never finalised: their box score was never ingested, so
    // those player stats are missing from every last-15 window.
    const stuck = await pool.query(`
      SELECT m.id, m.game_time, m.status,
             ht.abbreviation as home, at.abbreviation as away,
             (SELECT COUNT(*) FROM player_game_stats s WHERE s.match_id = m.id) as stat_rows
      FROM matches m
      JOIN teams ht ON m.home_team_id = ht.id
      JOIN teams at ON m.away_team_id = at.id
      WHERE m.game_time < NOW()
        AND m.status <> 'final'
        AND m.season_type = ANY($1::int[])
      ORDER BY m.game_time DESC
      LIMIT 40
    `, [PREDICTABLE_SEASON_TYPES]);

    res.json({
      success: true,
      nowUtc: new Date().toISOString(),
      cron: '30 6 * * * UTC (12:00 noon IST)',
      refreshLog: log.rows,
      predictionWritesByMatchDate: predictionWrites.rows,
      pastGamesNotFinal: {
        count: stuck.rows.length,
        note: 'game_time in the past but status <> final — box score never ingested',
        rows: stuck.rows
      }
    });
  } catch (error) {
    console.error('Error reading refresh diagnostics:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to read refresh diagnostics',
      message: (error as Error).message
    });
  }
});

/**
 * GET /api/admin/espn-probe?date=YYYY-MM-DD
 * Report what ESPN returns to THIS host, per endpoint and header set.
 *
 * Read-only. Exists because an ESPN 403 is invisible from anywhere else —
 * the same URLs answer 200 from a laptop, so the refresh log's "403" cannot
 * be reproduced or ruled out locally. Run this to see whether the deployed
 * egress is blocked, and if so whether another ESPN host still answers.
 */
router.get('/espn-probe', async (req: Request, res: Response) => {
  try {
    const date = (req.query.date as string) || new Date().toISOString().split('T')[0];
    const results = await probeESPNHosts(date);

    res.json({
      success: true,
      date,
      proxyConfigured: Boolean(process.env.ESPN_PROXY_URL),
      results
    });
  } catch (error) {
    console.error('Error probing ESPN:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to probe ESPN',
      message: (error as Error).message
    });
  }
});

export default router;
