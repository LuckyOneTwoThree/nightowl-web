import assert from 'node:assert/strict';
import {
  DIARY_MAX_ENTRIES,
  DIARY_NOTE_MAX_LEN,
  buildSeasonReport,
  normalizeDiary,
  removeDiaryEntry,
  upsertDiaryEntry
} from '../src/core/diary.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
}

const sampleFixtures = [
  { id: 'f1', h: 'ARS', a: 'MCI', t: '2026-11-15T04:00', st: 'done', sc: [3, 2] }, // 5 goals, S4, ARS win
  { id: 'f2', h: 'CHE', a: 'ARS', t: '2026-11-18T03:30', st: 'done', sc: [0, 0] }, // 0-0 dull draw, S3, ARS draw
  { id: 'f3', h: 'LIV', a: 'ARS', t: '2026-11-22T01:00', st: 'done', sc: [2, 0] }, // S2, normal 2-0, unrevealed replay
  { id: 'f4', h: 'MUN', a: 'TOT', t: '2026-11-24T20:00', st: 'done', sc: [2, 2] }  // S0 prime
];

check('upsertDiaryEntry enforces 60 char note cap and removeDiaryEntry removes item', () => {
  const longNote = 'a'.repeat(95);
  let diary = upsertDiaryEntry(null, { matchId: 'f1', mode: 'live', stamp: 'epic', note: longNote }, 1000);
  assert.equal(diary.entries.f1.note.length, DIARY_NOTE_MAX_LEN);
  diary = upsertDiaryEntry(diary, { matchId: 'f2', mode: 'second_half', stamp: 'sleepy', note: '沉闷' }, 2000);
  assert.equal(Object.keys(diary.entries).length, 2);
  diary = removeDiaryEntry(diary, 'f2', 2500);
  assert.equal(Object.keys(diary.entries).length, 1);
  assert.equal(diary.entries.f2, undefined);
  assert.equal(diary.deleted.f2, 2500);
  diary = upsertDiaryEntry(diary, { matchId: 'f2', mode: 'replay', stamp: 'epic' }, 3000);
  assert.equal(diary.entries.f2.stamp, 'epic');
  assert.equal(diary.deleted, undefined);
});

check('normalizeDiary trims entries above 500 keeping newest updatedAt', () => {
  const entries = {};
  for (let i = 0; i < 520; i += 1) {
    entries[`m-${i}`] = {
      matchId: `m-${i}`,
      mode: 'live',
      stamp: 'epic',
      note: '',
      recordedAt: i,
      updatedAt: i
    };
  }
  const normalized = normalizeDiary({ version: 1, entries });
  assert.equal(Object.keys(normalized.entries).length, DIARY_MAX_ENTRIES);
  assert.equal(normalized.entries['m-0'], undefined);
  assert.ok(normalized.entries['m-519']);
});

check('buildSeasonReport respects spoilerFree + revealedIds isolation', () => {
  let diary = null;
  diary = upsertDiaryEntry(diary, { matchId: 'f1', mode: 'second_half', stamp: 'epic', note: '补时刺激' }, 1000);
  diary = upsertDiaryEntry(diary, { matchId: 'f2', mode: 'replay', stamp: 'sleepy' }, 2000);
  diary = upsertDiaryEntry(diary, { matchId: 'f3', mode: 'replay', stamp: 'disaster' }, 3000);
  diary = upsertDiaryEntry(diary, { matchId: 'f4', mode: 'live', stamp: 'epic' }, 4000);

  // spoilerFree=true, only f1 revealed -> f2, f3 & f4(live) MUST be masked from outcome stats
  const maskedReport = buildSeasonReport(
    diary,
    sampleFixtures,
    { spoilerFree: true, followedTeams: ['ARS'] },
    ['f1']
  );
  assert.equal(maskedReport.safeSummary.totalWatched, 4);
  assert.equal(maskedReport.safeSummary.lateNightCount, 2); // f1(S4) + f2(S3)
  assert.equal(maskedReport.outcomeSummary.maskedBySpoilerCount, 3);
  assert.equal(maskedReport.outcomeSummary.inspectedCount, 1); // only f1(revealed)
  assert.equal(maskedReport.outcomeSummary.dullDrawCount, 0); // f2 masked!

  const arsMasked = maskedReport.teamRecords.find(r => r.teamId === 'ARS');
  assert.equal(arsMasked.watched, 3); // attended f1,f2,f3 without leaking results
  assert.equal(arsMasked.decided, 1); // only f1 counted in W/D/L
  assert.equal(arsMasked.w, 1);

  // Reveal f1-f3 -> f4(live) still masked; f1(3-2) is the only worthIt
  const fullReport = buildSeasonReport(
    diary,
    sampleFixtures,
    { spoilerFree: true, followedTeams: ['ARS'] },
    ['f1', 'f2', 'f3']
  );
  assert.equal(fullReport.outcomeSummary.maskedBySpoilerCount, 1);
  assert.equal(fullReport.outcomeSummary.inspectedCount, 3);
  assert.equal(fullReport.outcomeSummary.worthItCount, 1); // f1(3-2); f4(2-2) masked
  assert.equal(fullReport.outcomeSummary.dullDrawCount, 1); // f2(0-0)
  const arsFull = fullReport.teamRecords.find(r => r.teamId === 'ARS');
  assert.equal(arsFull.w, 1);
  assert.equal(arsFull.d, 1);
  assert.equal(arsFull.l, 1);
  assert.equal(arsFull.winRate, 33);
});

check('buildSeasonReport hides stamp distribution and recent entries for unrevealed matches', () => {
  let diary = null;
  diary = upsertDiaryEntry(diary, { matchId: 'f1', mode: 'second_half', stamp: 'epic' }, 1000);
  diary = upsertDiaryEntry(diary, { matchId: 'f2', mode: 'replay', stamp: 'sleepy' }, 2000);
  diary = upsertDiaryEntry(diary, { matchId: 'f3', mode: 'replay', stamp: 'disaster' }, 3000);

  const masked = buildSeasonReport(diary, sampleFixtures, { spoilerFree: true }, ['f1']);
  assert.deepEqual(masked.safeSummary.byStamp, { epic: 1, heartbreak: 0, sleepy: 0, disaster: 0 });
  assert.deepEqual(masked.recentEntries.map(e => e.matchId), ['f1']);

  const full = buildSeasonReport(diary, sampleFixtures, { spoilerFree: true }, ['f1', 'f2', 'f3']);
  assert.equal(full.safeSummary.byStamp.sleepy, 1);
  assert.equal(full.safeSummary.byStamp.disaster, 1);
  assert.equal(full.recentEntries.length, 3);

  const off = buildSeasonReport(diary, sampleFixtures, { spoilerFree: false }, []);
  assert.equal(off.safeSummary.byStamp.sleepy, 1);
  assert.equal(off.recentEntries.length, 3);
});

check('buildSeasonReport counts worthIt only for totalGoals >= 3 and masks live mode until revealed', () => {
  const fixtures = [
    { id: 'g1', h: 'ARS', a: 'MCI', t: '2026-11-15T04:00', st: 'done', sc: '1-1' },
    { id: 'g2', h: 'ARS', a: 'CHE', t: '2026-11-16T04:00', st: 'done', sc: '2-2' },
    { id: 'g3', h: 'ARS', a: 'LIV', t: '2026-11-17T04:00', st: 'done', sc: '3-2' },
    { id: 'g4', h: 'ARS', a: 'TOT', t: '2026-11-18T04:00', st: 'done', sc: '0-0' }
  ];
  let diary = null;
  for (const id of ['g1', 'g2', 'g3', 'g4']) {
    diary = upsertDiaryEntry(diary, { matchId: id, mode: 'live', stamp: 'epic' }, 1000);
  }
  const masked = buildSeasonReport(diary, fixtures, { spoilerFree: true, followedTeams: ['ARS'] }, []);
  assert.equal(masked.outcomeSummary.inspectedCount, 0);
  assert.equal(masked.outcomeSummary.maskedBySpoilerCount, 4);

  const full = buildSeasonReport(
    diary,
    fixtures,
    { spoilerFree: true, followedTeams: ['ARS'] },
    ['g1', 'g2', 'g3', 'g4']
  );
  assert.equal(full.outcomeSummary.inspectedCount, 4);
  assert.equal(full.outcomeSummary.worthItCount, 2); // 2-2 (4 goals) + 3-2 (5 goals); 1-1 is not worthIt
  assert.equal(full.outcomeSummary.dullDrawCount, 1); // 0-0
});

check('buildSeasonReport maps deterministic persona titles', () => {
  let diary = null;
  diary = upsertDiaryEntry(diary, { matchId: 'f1', mode: 'second_half', stamp: 'epic' }, 1);
  diary = upsertDiaryEntry(diary, { matchId: 'f2', mode: 'second_half', stamp: 'epic' }, 2);
  diary = upsertDiaryEntry(diary, { matchId: 'f3', mode: 'live', stamp: 'epic' }, 3);
  const report = buildSeasonReport(diary, sampleFixtures, { spoilerFree: false }, []);
  assert.equal(report.persona.code, 'SECOND_HALF_ACTUARY');
});

check('buildSeasonReport parses string scores from real fixtures snapshot and clamps future timestamps', () => {
  const stringScoreFixtures = sampleFixtures.map(m => ({
    ...m,
    sc: `${m.sc[0]}-${m.sc[1]}`
  }));
  const now = 1_795_000_000_000;
  let diary = null;
  diary = upsertDiaryEntry(diary, { matchId: 'f1', mode: 'live', stamp: 'epic' }, now - 1000);
  diary = upsertDiaryEntry(diary, { matchId: 'f2', mode: 'live', stamp: 'sleepy' }, now - 900);
  diary = upsertDiaryEntry(diary, { matchId: 'f3', mode: 'replay', stamp: 'disaster' }, now - 800);
  diary = upsertDiaryEntry(diary, { matchId: 'f4', mode: 'live', stamp: 'epic' }, now - 700);
  const report = buildSeasonReport(
    diary,
    stringScoreFixtures,
    { spoilerFree: true, followedTeams: ['ARS'] },
    ['f3']
  );
  assert.equal(report.outcomeSummary.inspectedCount, 1); // only f3 revealed
  assert.equal(report.outcomeSummary.worthItCount, 0); // f3 is 2-0
  assert.equal(report.outcomeSummary.dullDrawCount, 0);
  const ars = report.teamRecords.find(r => r.teamId === 'ARS');
  assert.equal(ars.w, 0);
  assert.equal(ars.d, 0);
  assert.equal(ars.l, 1);
  assert.equal(ars.winRate, 0);

  const clamped = normalizeDiary(
    {
      version: 1,
      entries: {
        f1: { matchId: 'f1', mode: 'live', stamp: 'epic', recordedAt: now + 1e12, updatedAt: now + 1e12 }
      },
      deleted: { f2: now + 1e12 }
    },
    now
  );
  assert.ok(clamped.entries.f1.updatedAt <= now + 5 * 60 * 1000);
  assert.ok(clamped.deleted.f2 <= now + 5 * 60 * 1000);
});

check('buildSeasonReport treats ft as finished', () => {
  const fixtures = [
    { id: 'ft1', h: 'ARS', a: 'MCI', t: '2026-11-15T04:00', st: 'ft', sc: '3-2' }
  ];
  let diary = upsertDiaryEntry(null, { matchId: 'ft1', mode: 'replay', stamp: 'epic' }, 1000);
  const report = buildSeasonReport(diary, fixtures, { spoilerFree: false, followedTeams: ['ARS'] }, []);
  assert.equal(report.outcomeSummary.inspectedCount, 1);
  assert.equal(report.outcomeSummary.worthItCount, 1);
  const ars = report.teamRecords.find(r => r.teamId === 'ARS');
  assert.equal(ars.w, 1);
});

console.log(`[test:diary] ${passed} passed`);
