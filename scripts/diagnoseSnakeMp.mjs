/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pixel Afterglow — Two-Player Playwright Multiplayer Snake Responsiveness Diagnostic
 *
 * Uses the already-installed `playwright-core` + local Chrome/Edge (zero extra installs)
 * to launch two independent browser contexts (Host + Joined Player) with isolated
 * IndexedDB/Auth sessions, drive the real UI, and capture timestamped WebSocket/Firestore/rAF
 * telemetry without modifying any game code.
 *
 * Usage:
 *   node scripts/diagnoseSnakeMp.mjs [targetUrl] [--headed]
 *
 * Examples:
 *   node scripts/diagnoseSnakeMp.mjs http://localhost:3000
 *   node scripts/diagnoseSnakeMp.mjs https://pixel-afterglow.vercel.app --headed
 */

import { chromium } from 'playwright-core';

const TARGET_URL = process.argv.find((a) => a.startsWith('http')) ?? 'http://localhost:3000';
const HEADED = process.argv.includes('--headed');

function stats(values) {
  if (!values.length) return { count: 0, min: null, median: null, p95: null, max: null, mean: null, jitterStdDev: null };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / sorted.length;
  const variance = sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / sorted.length;
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
  return {
    count: sorted.length,
    min: Math.round(sorted[0] * 10) / 10,
    median: Math.round(pct(0.5) * 10) / 10,
    p95: Math.round(pct(0.95) * 10) / 10,
    max: Math.round(sorted[sorted.length - 1] * 10) / 10,
    mean: Math.round(mean * 10) / 10,
    jitterStdDev: Math.round(Math.sqrt(variance) * 10) / 10,
  };
}

function tryParseRtdbFrames(rawPayload) {
  const frames = [];
  if (typeof rawPayload !== 'string' || !rawPayload.trim().startsWith('{')) return frames;
  try {
    const parsed = JSON.parse(rawPayload);
    if (parsed && parsed.t === 'd' && parsed.d) {
      frames.push(parsed.d);
    }
  } catch {
    // Firebase RTDB may split very large frames or send numeric frame counts; ignore non-JSON chunks
  }
  return frames;
}

function attachTelemetry(page, role) {
  const log = {
    role,
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    firestoreRequests: [],
    wsUrls: [],
    wsErrors: [],
    rtdbInputsSent: [],
    rtdbInputsRecv: [],
    rtdbStatesSent: [],
    rtdbStatesRecv: [],
    rtdbMetaSent: [],
    rtdbRawErrorFrames: [],
  };

  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') {
      log.consoleErrors.push({ t: Date.now(), text: text.slice(0, 300) });
    } else if (msg.type() === 'warning' && /firebase|rtdb|firestore|permission|snake/i.test(text)) {
      log.consoleWarnings.push({ t: Date.now(), text: text.slice(0, 300) });
    }
  });

  page.on('pageerror', (err) => {
    log.pageErrors.push({ t: Date.now(), message: err.message });
  });

  page.on('requestfailed', (req) => {
    log.failedRequests.push({
      t: Date.now(),
      url: req.url().split('?')[0],
      failure: req.failure()?.errorText ?? 'unknown',
    });
  });

  page.on('response', (res) => {
    const url = res.url();
    if (url.includes('firestore.googleapis.com')) {
      log.firestoreRequests.push({
        t: Date.now(),
        status: res.status(),
        kind: url.includes('Write') ? 'write' : url.includes('Listen') ? 'listen' : 'other',
      });
    }
  });

  page.on('websocket', (ws) => {
    const wsUrl = ws.url().split('?')[0];
    log.wsUrls.push({ t: Date.now(), url: wsUrl });

    const handleFrame = (dir, payload) => {
      const now = Date.now();
      const parsedList = tryParseRtdbFrames(payload);
      for (const msg of parsedList) {
        const b = msg.b;
        if (!b || typeof b !== 'object') continue;
        // RTDB server response status check (e.g. permission_denied)
        if (typeof b.s === 'string' && b.s !== 'ok') {
          log.rtdbRawErrorFrames.push({ t: now, dir, status: b.s, data: b.d });
          continue;
        }
        const p = typeof b.p === 'string' ? b.p : '';
        const d = b.d;
        if (p.includes('/inputs')) {
          // Could be single input `snakeSessions/CODE/inputs/UID` or full map `snakeSessions/CODE/inputs`
          if (d && typeof d === 'object' && typeof d.seq === 'number' && typeof d.direction === 'string') {
            const entry = {
              t: now,
              path: p,
              uid: d.uid,
              seq: d.seq,
              direction: d.direction,
              sessionId: d.sessionId,
              clientUpdatedAt: d.updatedAt,
            };
            if (dir === 'sent') log.rtdbInputsSent.push(entry);
            else log.rtdbInputsRecv.push(entry);
          } else if (d && typeof d === 'object') {
            for (const val of Object.values(d)) {
              if (val && typeof val === 'object' && typeof val.seq === 'number') {
                const entry = {
                  t: now,
                  path: p,
                  uid: val.uid,
                  seq: val.seq,
                  direction: val.direction,
                  sessionId: val.sessionId,
                  clientUpdatedAt: val.updatedAt,
                };
                if (dir === 'sent') log.rtdbInputsSent.push(entry);
                else log.rtdbInputsRecv.push(entry);
              }
            }
          }
        } else if (p.endsWith('/state') && d && typeof d === 'object' && typeof d.tick === 'number') {
          const snakesSummary = {};
          if (d.snakes && typeof d.snakes === 'object') {
            for (const [uid, s] of Object.entries(d.snakes)) {
              if (s && typeof s === 'object') {
                snakesSummary[uid] = {
                  username: s.username,
                  direction: s.direction,
                  queuedDirection: s.queuedDirection,
                  head: Array.isArray(s.segments) ? s.segments[0] : null,
                  alive: s.alive,
                  score: s.score,
                };
              }
            }
          }
          const entry = {
            t: now,
            tick: d.tick,
            status: d.status,
            sessionId: d.sessionId,
            updatedAt: d.updatedAt,
            snakes: snakesSummary,
          };
          if (dir === 'sent') log.rtdbStatesSent.push(entry);
          else log.rtdbStatesRecv.push(entry);
        } else if (p.endsWith('/meta') && d && typeof d === 'object') {
          log.rtdbMetaSent.push({
            t: now,
            dir,
            status: d.status,
            sessionId: d.sessionId,
            roundNumber: d.roundNumber,
            participantCount: d.participants ? Object.keys(d.participants).length : 0,
          });
        }
      }
    };

    ws.on('framesent', (f) => handleFrame('sent', f.payload));
    ws.on('framereceived', (f) => handleFrame('recv', f.payload));
    ws.on('socketerror', (err) => log.wsErrors.push({ t: Date.now(), err }));
  });

  return log;
}

async function injectClientProbes(context) {
  await context.addInitScript(() => {
    const diag = {
      rafTimestamps: [],
      keydowns: [],
    };
    window.__snakeDiag = diag;

    window.addEventListener(
      'keydown',
      (e) => {
        if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd'].includes(e.key)) {
          diag.keydowns.push({ key: e.key, t: Date.now(), perfNow: performance.now() });
        }
      },
      { capture: true }
    );

    const recordRaf = (ts) => {
      if (diag.rafTimestamps.length < 1200) {
        diag.rafTimestamps.push(ts);
      }
      requestAnimationFrame(recordRaf);
    };
    requestAnimationFrame(recordRaf);
  });
}

async function openSnakeMultiplayer(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  // Click the Snake cartridge button on the homepage
  const snakeCard = page
    .locator('div')
    .filter({ has: page.getByRole('heading', { name: /^Snake$/i }) })
    .filter({ hasText: /Solo & 2–10P Online/i })
    .last();
  await snakeCard.getByRole('button').first().click({ timeout: 20000 });
  await page.getByTestId('snake-mode-multiplayer-btn').click({ timeout: 15000 });
  await page.getByTestId('multiplayer-lobby-entry').waitFor({ state: 'visible', timeout: 15000 });
}

async function launchBrowser() {
  for (const channel of ['chrome', 'msedge']) {
    try {
      const browser = await chromium.launch({ channel, headless: !HEADED });
      return { browser, channel };
    } catch {
      // Try next system browser channel
    }
  }
  const browser = await chromium.launch({ headless: !HEADED });
  return { browser, channel: 'bundled-chromium' };
}

async function main() {
  console.log(`\n[Snake MP Diagnostic] Target: ${TARGET_URL} (headed=${HEADED})`);
  const { browser, channel } = await launchBrowser();
  console.log(`[Snake MP Diagnostic] Launched browser channel: ${channel}`);

  const hostContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const guestContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await injectClientProbes(hostContext);
  await injectClientProbes(guestContext);

  const hostPage = await hostContext.newPage();
  const guestPage = await guestContext.newPage();
  const hostLog = attachTelemetry(hostPage, 'host');
  const guestLog = attachTelemetry(guestPage, 'guest');

  try {
    // 1. Open Multiplayer Snake lobby on both contexts
    await Promise.all([
      openSnakeMultiplayer(hostPage, TARGET_URL),
      openSnakeMultiplayer(guestPage, TARGET_URL),
    ]);

    // 2. Host creates room
    await hostPage.getByTestId('input-nickname').fill('DiagHost');
    await hostPage.getByTestId('submit-create-room').click();
    await hostPage.getByTestId('waiting-room-code').waitFor({ state: 'visible', timeout: 20000 });
    const roomCode = (await hostPage.getByTestId('waiting-room-code').textContent())?.trim() ?? '';
    console.log(`[Snake MP Diagnostic] Host created room: ${roomCode}`);

    // 3. Guest joins room
    await guestPage.getByTestId('tab-join-room').click();
    await guestPage.getByTestId('input-nickname').fill('DiagGuest');
    await guestPage.getByTestId('input-room-code').fill(roomCode);
    await guestPage.getByTestId('submit-join-room').click();
    await guestPage.getByTestId('multiplayer-waiting-room').waitFor({ state: 'visible', timeout: 20000 });
    console.log('[Snake MP Diagnostic] Guest joined waiting room.');

    // 4. Host starts match
    const startBtn = hostPage.getByTestId('host-start-game-btn');
    await startBtn.waitFor({ state: 'visible', timeout: 15000 });
    await hostPage.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="host-start-game-btn"]');
        return el && !el.hasAttribute('disabled');
      },
      { timeout: 15000 }
    );
    await startBtn.click();

    await Promise.all([
      hostPage.getByTestId('snake-multiplayer-active').waitFor({ state: 'visible', timeout: 20000 }),
      guestPage.getByTestId('snake-multiplayer-active').waitFor({ state: 'visible', timeout: 20000 }),
    ]);

    const hostBadge = (await hostPage.getByTestId('snake-sync-transport-badge').textContent().catch(() => 'N/A'))?.trim();
    const guestBadge = (await guestPage.getByTestId('snake-sync-transport-badge').textContent().catch(() => 'N/A'))?.trim();
    console.log(`[Snake MP Diagnostic] Transport badges -> Host: "${hostBadge}" | Guest: "${guestBadge}"`);

    // Allow initial ticks to settle
    await hostPage.waitForTimeout(500);

    // 5. Phase 3A: Basic spaced directional inputs on Guest (starts at (21,21) heading 'left')
    const guestBasicPresses = [];
    const basicSequence = ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft'];
    for (const key of basicSequence) {
      const tPress = Date.now();
      await guestPage.keyboard.press(key);
      guestBasicPresses.push({ key, tPress });
      await guestPage.waitForTimeout(550);
    }

    // 6. Phase 3B: Rapid 2-key corner sequences on Guest (50ms & 70ms apart, within 135ms tick)
    const guestRapidSequences = [];
    const rapidPairs = [
      { first: 'ArrowUp', second: 'ArrowRight', gapMs: 50 },
      { first: 'ArrowDown', second: 'ArrowLeft', gapMs: 70 },
    ];
    for (const pair of rapidPairs) {
      const tFirst = Date.now();
      await guestPage.keyboard.press(pair.first);
      await guestPage.waitForTimeout(pair.gapMs);
      const tSecond = Date.now();
      await guestPage.keyboard.press(pair.second);
      guestRapidSequences.push({ ...pair, tFirst, tSecond });
      await guestPage.waitForTimeout(600);
    }

    // 7. Phase 3C: Sustained movement window (2.0s)
    await hostPage.waitForTimeout(2000);

    // 8. Phase 3D: Equivalent Host directional inputs (starts at (4,4) heading 'right')
    const hostBasicPresses = [];
    for (const key of ['ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowRight']) {
      const tPress = Date.now();
      await hostPage.keyboard.press(key);
      hostBasicPresses.push({ key, tPress });
      await hostPage.waitForTimeout(500);
    }

    // Collect client rAF + keydown probes
    const hostProbe = await hostPage.evaluate(() => window.__snakeDiag);
    const guestProbe = await guestPage.evaluate(() => window.__snakeDiag);

    // Compute rAF FPS
    const computeFps = (ts) => {
      if (!ts || ts.length < 10) return { fps: null, frameGaps: stats([]) };
      const gaps = [];
      for (let i = 1; i < ts.length; i++) {
        gaps.push(ts[i] - ts[i - 1]);
      }
      const meanGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      return {
        fps: Math.round((1000 / meanGap) * 10) / 10,
        frameGaps: stats(gaps),
      };
    };

    // Identify guest UID from RTDB inputs or state
    const guestUid =
      guestLog.rtdbInputsSent[0]?.uid ??
      Object.entries(hostLog.rtdbStatesSent[0]?.snakes ?? {}).find(([, s]) => s.username === 'DiagGuest')?.[0] ??
      null;
    const hostUid =
      Object.entries(hostLog.rtdbStatesSent[0]?.snakes ?? {}).find(([, s]) => s.username === 'DiagHost')?.[0] ??
      null;

    // Correlate Guest basic presses across 4 stages
    const keyToDir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
    const guestInputTraces = guestBasicPresses.map((press) => {
      const targetDir = keyToDir[press.key];
      const sent = guestLog.rtdbInputsSent.find(
        (i) => i.direction === targetDir && i.t >= press.tPress - 10 && i.t <= press.tPress + 400
      );
      const hostRecv = sent
        ? hostLog.rtdbInputsRecv.find((i) => i.seq === sent.seq && i.uid === sent.uid)
        : null;
      const hostApplied = sent
        ? hostLog.rtdbStatesSent.find(
            (s) => s.t >= press.tPress && guestUid && s.snakes[guestUid]?.direction === targetDir
          )
        : null;
      const guestRecv = hostApplied
        ? guestLog.rtdbStatesRecv.find((s) => s.tick === hostApplied.tick && s.sessionId === hostApplied.sessionId)
        : null;
      return {
        key: press.key,
        dir: targetDir,
        seq: sent?.seq ?? null,
        keyToWsSendMs: sent ? sent.t - press.tPress : null,
        wsSendToHostRecvMs: sent && hostRecv ? hostRecv.t - sent.t : null,
        hostRecvToStatePubMs: hostRecv && hostApplied ? hostApplied.t - hostRecv.t : null,
        statePubToGuestRecvMs: hostApplied && guestRecv ? guestRecv.t - hostApplied.t : null,
        totalKeyToGuestStateMs: guestRecv ? guestRecv.t - press.tPress : null,
      };
    });

    // Correlate Host basic presses
    const hostInputTraces = hostBasicPresses.map((press) => {
      const targetDir = keyToDir[press.key];
      const hostApplied = hostLog.rtdbStatesSent.find(
        (s) => s.t >= press.tPress && hostUid && s.snakes[hostUid]?.direction === targetDir
      );
      return {
        key: press.key,
        dir: targetDir,
        keyToHostStatePubMs: hostApplied ? hostApplied.t - press.tPress : null,
      };
    });

    // Analyze rapid 2-key sequences on Guest
    const rapidResults = guestRapidSequences.map((pair) => {
      const d1 = keyToDir[pair.first];
      const d2 = keyToDir[pair.second];
      const sent1 = guestLog.rtdbInputsSent.find((i) => i.direction === d1 && i.t >= pair.tFirst - 10 && i.t <= pair.tFirst + 300);
      const sent2 = guestLog.rtdbInputsSent.find((i) => i.direction === d2 && i.t >= pair.tSecond - 10 && i.t <= pair.tSecond + 300);
      const recv1 = sent1 ? hostLog.rtdbInputsRecv.find((i) => i.seq === sent1.seq) : null;
      const recv2 = sent2 ? hostLog.rtdbInputsRecv.find((i) => i.seq === sent2.seq) : null;
      const applied1 = hostLog.rtdbStatesSent.find(
        (s) => s.t >= pair.tFirst && s.t <= pair.tFirst + 600 && guestUid && s.snakes[guestUid]?.direction === d1
      );
      const applied2 = hostLog.rtdbStatesSent.find(
        (s) => s.t >= pair.tSecond && s.t <= pair.tSecond + 600 && guestUid && s.snakes[guestUid]?.direction === d2
      );
      return {
        pair: `${pair.first} -> (${pair.gapMs}ms) -> ${pair.second}`,
        sent1Seq: sent1?.seq ?? null,
        sent2Seq: sent2?.seq ?? null,
        hostRecv1: Boolean(recv1),
        hostRecv2: Boolean(recv2),
        hostApplied1Tick: applied1?.tick ?? null,
        hostApplied2Tick: applied2?.tick ?? null,
        droppedFirstTurn: Boolean(sent1) && !applied1,
        droppedSecondTurn: Boolean(sent2) && !applied2,
      };
    });

    // Analyze state publish & receive intervals
    const hostStateGaps = [];
    for (let i = 1; i < hostLog.rtdbStatesSent.length; i++) {
      hostStateGaps.push(hostLog.rtdbStatesSent[i].t - hostLog.rtdbStatesSent[i - 1].t);
    }
    const guestStateGaps = [];
    const guestSkippedTicks = [];
    for (let i = 1; i < guestLog.rtdbStatesRecv.length; i++) {
      guestStateGaps.push(guestLog.rtdbStatesRecv[i].t - guestLog.rtdbStatesRecv[i - 1].t);
      const tickDelta = guestLog.rtdbStatesRecv[i].tick - guestLog.rtdbStatesRecv[i - 1].tick;
      if (tickDelta > 1) {
        guestSkippedTicks.push({ fromTick: guestLog.rtdbStatesRecv[i - 1].tick, toTick: guestLog.rtdbStatesRecv[i].tick });
      }
    }

    const report = {
      targetUrl: TARGET_URL,
      browserChannel: channel,
      roomCode,
      transport: { hostBadge, guestBadge },
      wsUrls: {
        host: hostLog.wsUrls.map((w) => w.url),
        guest: guestLog.wsUrls.map((w) => w.url),
      },
      rtdbErrors: {
        host: hostLog.rtdbRawErrorFrames,
        guest: guestLog.rtdbRawErrorFrames,
      },
      consoleErrors: {
        host: hostLog.consoleErrors,
        guest: guestLog.consoleErrors,
      },
      failedRequests: {
        host: hostLog.failedRequests,
        guest: guestLog.failedRequests,
      },
      firestoreCounts: {
        host: hostLog.firestoreRequests.length,
        guest: guestLog.firestoreRequests.length,
      },
      renderingFps: {
        host: computeFps(hostProbe?.rafTimestamps),
        guest: computeFps(guestProbe?.rafTimestamps),
      },
      statePublishIntervalsMs: stats(hostStateGaps),
      guestStateArrivalIntervalsMs: stats(guestStateGaps),
      guestDelayedArrivalsOver200ms: guestStateGaps.filter((g) => g > 200).length,
      guestDelayedArrivalsOver270ms: guestStateGaps.filter((g) => g > 270).length,
      guestSkippedTicksCount: guestSkippedTicks.length,
      guestBasicInputTraces: guestInputTraces,
      hostBasicInputTraces: hostInputTraces,
      guestRapidTurnResults: rapidResults,
      totals: {
        hostStatesSent: hostLog.rtdbStatesSent.length,
        guestStatesRecv: guestLog.rtdbStatesRecv.length,
        guestInputsSent: guestLog.rtdbInputsSent.length,
        hostInputsRecv: hostLog.rtdbInputsRecv.length,
      },
    };

    console.log('\n=== DIAGNOSTIC REPORT JSON ===');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await hostContext.close().catch(() => {});
    await guestContext.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[Snake MP Diagnostic] Fatal error:', err);
  process.exitCode = 1;
});
