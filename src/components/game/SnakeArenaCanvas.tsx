/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef } from 'react';
import {
  MP_SNAKE_TICK_MS,
  type MultiplayerSnakeArenaState,
} from '../../backend/snakeRealtimeEngine';
import { interpolateGridCoord } from '../../logic/snakeMultiplayerSync';
import type { SnakeDirection } from '../../logic/snake';

export interface SnakeArenaCanvasProps {
  arena: MultiplayerSnakeArenaState;
  tickDurationMs?: number;
  /** Unacknowledged local directional input for immediate head-rotation visual feedback. */
  localPendingDirection?: { uid: string; direction: SnakeDirection } | null;
}

/**
 * High-DPI 60 FPS `requestAnimationFrame` Canvas Renderer for Multiplayer Snake.
 *
 * Performance architecture:
 * - Decouples visual rendering (~60 FPS) from simulation ticks (135ms) and network updates.
 * - Eliminates per-tick reconciliation of 676 React DOM nodes.
 * - Smoothly interpolates snake head & body segments between consecutive snapshots
 *   using shortest-modular-distance wraparound and adaptive snapshot timing, without
 *   backward sliding or unnecessary interpolation resets.
 */
export const SnakeArenaCanvas: React.FC<SnakeArenaCanvasProps> = ({
  arena,
  tickDurationMs = MP_SNAKE_TICK_MS,
  localPendingDirection = null,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pendingDirRef = useRef<{ uid: string; direction: SnakeDirection } | null>(
    localPendingDirection
  );
  pendingDirRef.current = localPendingDirection;

  const transitionRef = useRef<{
    prev: MultiplayerSnakeArenaState;
    target: MultiplayerSnakeArenaState;
    startedAtMs: number;
    durationMs: number;
  }>({
    prev: arena,
    target: arena,
    startedAtMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
    durationMs: tickDurationMs,
  });

  // Update interpolation targets without restarting the rAF loop or resetting on duplicate ticks
  useEffect(() => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const current = transitionRef.current;
    const isSameSession = current.target.sessionId === arena.sessionId;

    if (!isSameSession) {
      transitionRef.current = {
        prev: arena,
        target: arena,
        startedAtMs: now,
        durationMs: tickDurationMs,
      };
      return;
    }

    // Ignore duplicate or older ticks to avoid unnecessary interpolation resets or backward sliding
    if (arena.tick < current.target.tick) {
      return;
    }
    if (arena.tick === current.target.tick && arena.status === current.target.status) {
      return;
    }

    const tickDelta = Math.max(1, arena.tick - current.target.tick);
    const observedDt = now - current.startedAtMs;
    const expectedDt = tickDelta * tickDurationMs;
    // Blend observed snapshot cadence with tick delta so delayed packets glide smoothly
    const adaptiveDuration =
      observedDt >= tickDurationMs * 0.5 && observedDt <= 500
        ? Math.max(tickDurationMs, Math.min(450, Math.round(observedDt * 0.65 + expectedDt * 0.35)))
        : Math.max(tickDurationMs, Math.min(450, expectedDt));

    transitionRef.current = {
      prev: current.target,
      target: arena,
      startedAtMs: now,
      durationMs: adaptiveDuration,
    };
  }, [arena, tickDurationMs]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      // jsdom test environment without canvas implementation
      return;
    }
    if (!ctx) return;

    let rafId = 0;

    const drawSnakeHead = (
      c: CanvasRenderingContext2D,
      cx: number,
      cy: number,
      cell: number,
      color: string,
      dir: SnakeDirection,
      showTongue: boolean
    ) => {
      const r = cell * 0.48;
      c.save();
      c.translate(cx, cy);
      const angle =
        dir === 'right' ? 0 : dir === 'down' ? Math.PI / 2 : dir === 'left' ? Math.PI : -Math.PI / 2;
      c.rotate(angle);

      // Flickering tongue
      if (showTongue) {
        c.fillStyle = '#FF776E';
        c.fillRect(r * 0.85, -cell * 0.06, cell * 0.24, cell * 0.12);
      }

      // Rounded neon head
      c.fillStyle = color;
      c.shadowColor = color;
      c.shadowBlur = 6;
      c.beginPath();
      c.roundRect(-r, -r, r * 2, r * 2, r * 0.45);
      c.fill();
      c.shadowBlur = 0;

      // Pixel eyes
      const eyeOffsetX = r * 0.28;
      const eyeOffsetY = r * 0.42;
      const eyeR = Math.max(1.4, cell * 0.12);
      c.fillStyle = '#FFF0D7';
      c.beginPath();
      c.arc(eyeOffsetX, -eyeOffsetY, eyeR, 0, Math.PI * 2);
      c.arc(eyeOffsetX, eyeOffsetY, eyeR, 0, Math.PI * 2);
      c.fill();

      c.fillStyle = '#171329';
      c.beginPath();
      c.arc(eyeOffsetX + eyeR * 0.35, -eyeOffsetY, eyeR * 0.55, 0, Math.PI * 2);
      c.arc(eyeOffsetX + eyeR * 0.35, eyeOffsetY, eyeR * 0.55, 0, Math.PI * 2);
      c.fill();
      c.restore();
    };

    const renderFrame = (nowMs: number) => {
      const rect = canvas.getBoundingClientRect();
      const cssSize = Math.max(200, Math.floor(rect.width || 500));
      const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
      const targetPixelSize = Math.floor(cssSize * dpr);

      if (canvas.width !== targetPixelSize || canvas.height !== targetPixelSize) {
        canvas.width = targetPixelSize;
        canvas.height = targetPixelSize;
      }

      const { prev, target, startedAtMs, durationMs } = transitionRef.current;
      const gridSize = target.gridSize || 26;
      const alpha =
        target.status === 'in_progress'
          ? Math.max(0, Math.min(1, (nowMs - startedAtMs) / Math.max(50, durationMs)))
          : 1;

      const size = canvas.width;
      const cell = size / gridSize;

      // 1. Arena background & subtle pixel grid
      ctx.fillStyle = '#120E24';
      ctx.fillRect(0, 0, size, size);

      ctx.fillStyle = '#1A1533';
      const pad = Math.max(0.5, dpr * 0.5);
      for (let gx = 0; gx < gridSize; gx++) {
        for (let gy = 0; gy < gridSize; gy++) {
          ctx.fillRect(gx * cell + pad, gy * cell + pad, cell - pad * 2, cell - pad * 2);
        }
      }

      // 2. Obstacles
      for (const obs of target.obstacles) {
        const ox = obs.x * cell + pad;
        const oy = obs.y * cell + pad;
        const oSize = cell - pad * 2;
        ctx.fillStyle = '#6B5B95';
        ctx.fillRect(ox, oy, oSize, oSize);
        ctx.strokeStyle = 'rgba(255, 198, 109, 0.55)';
        ctx.lineWidth = Math.max(1, dpr * 0.75);
        ctx.strokeRect(ox + 0.5, oy + 0.5, oSize - 1, oSize - 1);
      }

      // 3. Pulsing pixel apples
      const pulse = 1 + Math.sin(nowMs / 180) * 0.06;
      for (const apple of target.apples) {
        const cx = (apple.x + 0.5) * cell;
        const cy = (apple.y + 0.5) * cell;
        const ar = cell * 0.34 * pulse;
        ctx.fillStyle = '#FF5C5C';
        ctx.shadowColor = 'rgba(255, 119, 110, 0.55)';
        ctx.shadowBlur = 5;
        ctx.beginPath();
        ctx.arc(cx, cy + cell * 0.04, ar, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;

        // Apple leaf + shine
        ctx.fillStyle = '#43C96A';
        ctx.fillRect(cx - cell * 0.05, cy - ar - cell * 0.08, cell * 0.16, cell * 0.12);
        ctx.fillStyle = '#FFF0D7';
        ctx.fillRect(cx - ar * 0.45, cy - ar * 0.35, cell * 0.1, cell * 0.1);
      }

      // 4. Interpolated snakes
      target.playerOrder.forEach((pUid, playerIndex) => {
        const nextSnake = target.snakes[pUid];
        if (!nextSnake || !nextSnake.alive || nextSnake.segments.length === 0) return;
        const prevSnake = prev.snakes[pUid];

        // Draw body segments from tail to neck
        for (let i = nextSnake.segments.length - 1; i >= 1; i--) {
          const nextSeg = nextSnake.segments[i];
          const prevSeg = prevSnake?.segments[Math.min(i, (prevSnake.segments.length || 1) - 1)] ?? nextSeg;
          const ix = interpolateGridCoord(prevSeg.x, nextSeg.x, alpha, gridSize);
          const iy = interpolateGridCoord(prevSeg.y, nextSeg.y, alpha, gridSize);

          const isTail = i === nextSnake.segments.length - 1;
          const radius = cell * (isTail ? 0.3 : 0.4);
          ctx.fillStyle = nextSnake.color;
          ctx.globalAlpha = isTail ? 0.78 : 0.92;
          ctx.beginPath();
          ctx.roundRect(
            (ix + 0.5) * cell - radius,
            (iy + 0.5) * cell - radius,
            radius * 2,
            radius * 2,
            radius * 0.45
          );
          ctx.fill();
        }
        ctx.globalAlpha = 1;

        // Draw interpolated head
        const nextHead = nextSnake.segments[0];
        const prevHead = prevSnake?.segments[0] ?? nextHead;
        const hx = interpolateGridCoord(prevHead.x, nextHead.x, alpha, gridSize);
        const hy = interpolateGridCoord(prevHead.y, nextHead.y, alpha, gridSize);
        const showTongue =
          target.status === 'in_progress' &&
          target.tick > 0 &&
          (target.tick + playerIndex * 3) % 10 === 0;

        const pendingDir = pendingDirRef.current;
        const headDirection =
          pendingDir && pendingDir.uid === pUid ? pendingDir.direction : nextSnake.direction;

        drawSnakeHead(
          ctx,
          (hx + 0.5) * cell,
          (hy + 0.5) * cell,
          cell,
          nextSnake.color,
          headDirection,
          showTongue
        );
      });

      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);
    return () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [tickDurationMs]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="snake-mp-canvas"
      aria-label="Multiplayer Snake Arena"
      className="w-full h-full block rounded-xl"
    />
  );
};
