#!/usr/bin/env node
/**
 * Generates Oxbow's clean vector master (app/assets/icon.svg) from Golden Ratio
 * parameters and exports all platform icons (.icns, .ico, PNGs, app-icon.png,
 * and docs/images/icon.png).
 *
 * Usage:
 *   node scripts/build-icons.mjs            # Regenerate app/assets/icon.svg from CONFIG and export all icons
 *   node scripts/build-icons.mjs --from-svg # Export all icons from an edited app/assets/icon.svg
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MASTER_SVG = join(ROOT, 'app/assets/icon.svg');
const PHI = (1 + Math.sqrt(5)) / 2;

export const CONFIG = {
  // Canvas & macOS squircle
  CANVAS: 1024,
  CENTER: 512,
  SQUIRCLE_SIZE: 824,
  SQUIRCLE_EXPONENT: 4.92,

  // Golden Ratio mark proportions (W = H_MARK / phi^3, W_MARK = H_MARK * phi)
  H_MARK: 448,
  CX_SHIFT: 4,
  R_END: 5.5,
  RING_BASE_RATIO: 94 / 444,
  FILLET_BASE_RATIO: 22 / 444,
  V_NOTCH_BASE_RATIO: 6 / 444,
  OVERLAP_TIP_RATIO: 74 / 444,
  OVERLAP_TUCK_RATIO: 34 / 444,
  OVERLAP_HANDLE_1_X_RATIO: 46 / 444,
  OVERLAP_HANDLE_1_Y_RATIO: 7 / 444,
  OVERLAP_HANDLE_2_RATIO: 48 / 444,

  // Pure Flat Vector (iOS 27) palette — Midnight Navy squircle
  COLORS: {
    plateTop: '#1D2845',
    plateBottom: '#0D1326',
    plateRim: '#32436B',
    plateRimWidth: 1.6,
    forkTop: '#FF9E22',
    forkBottom: '#F25C1F',
    loopStart: '#2EB4FF',
    loopEnd: '#0F6FF0',
    overlapSeam: '#083B8A',
    overlapSeamWidth: 2.2,
    overlapSeamOpacity: 0.22,
  },

  // Light-mode UI icon variant (used by Welcome & About windows in light theme)
  LIGHT_PLATE: {
    top: '#FFFFFF',
    bottom: '#F2F4F8',
    rim: '#D4DCE6',
  },

  // Native Windows plateless mark target width (~96.1% canvas width, 20 px side margin)
  WINDOWS_MARK_WIDTH: 984,

  // Platform scales relative to the 824x824 squircle
  SCALES: {
    macos: 1,
    docsFullBleed: 1024 / 824, // Edge-to-edge 256x256 docs/images/icon.png
  },
};

const fmt = (n) => n.toFixed(3);
const pt = ([x, y]) => `${fmt(x)},${fmt(y)}`;

/**
 * Fit a symmetric 2-cubic-Bezier quadrant to |x|^n + |y|^n = 1 and emit an
 * 8-curve closed SVG path centered at (cx, cy) with side length `size`.
 */
function buildSquirclePath(cx, cy, size, n) {
  const half = size / 2;
  const m = 2 ** (-1 / n);

  const cubic = (p0, p1, p2, p3, t) => {
    const u = 1 - t;
    return [
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ];
  };

  const maxRadialErrorPx = (a, b) => {
    const p0 = [1, 0];
    const p1 = [1, a];
    const p2 = [m + b, m - b];
    const p3 = [m, m];
    let worst = 0;
    for (let i = 1; i < 40; i++) {
      const [x, y] = cubic(p0, p1, p2, p3, i / 40);
      const r = (Math.abs(x) ** n + Math.abs(y) ** n) ** (1 / n);
      const err = Math.abs(r - 1) * half;
      if (err > worst) worst = err;
    }
    return worst;
  };

  let bestA = 0.5;
  let bestB = 0.15;
  let bestErr = Infinity;
  for (let a = 0.3; a <= 0.8; a += 0.02) {
    for (let b = 0.05; b <= 0.35; b += 0.02) {
      const err = maxRadialErrorPx(a, b);
      if (err < bestErr) {
        bestErr = err;
        bestA = a;
        bestB = b;
      }
    }
  }
  for (const step of [0.005, 0.001, 0.0002]) {
    const aMin = bestA - 4 * step;
    const aMax = bestA + 4 * step;
    const bMin = bestB - 4 * step;
    const bMax = bestB + 4 * step;
    for (let a = aMin; a <= aMax + 1e-9; a += step) {
      for (let b = bMin; b <= bMax + 1e-9; b += step) {
        const err = maxRadialErrorPx(a, b);
        if (err < bestErr) {
          bestErr = err;
          bestA = a;
          bestB = b;
        }
      }
    }
  }
  if (bestErr > 0.5) {
    throw new Error(`Squircle Bezier fit exceeded 0.5 px (${bestErr.toFixed(3)} px)`);
  }

  // Build 8 symmetric cubic segments starting at (cx + half, cy) clockwise in SVG y-down
  const q1 = [
    [[1, 0], [1, bestA], [m + bestB, m - bestB], [m, m]],
    [[m, m], [m - bestB, m + bestB], [bestA, 1], [0, 1]],
  ];
  const signs = [
    [1, 1],
    [-1, 1],
    [-1, -1],
    [1, -1],
  ];
  const mapPt = ([ux, uy], sx, sy) => [cx + half * sx * ux, cy + half * sy * uy];

  const commands = [`M ${pt(mapPt([1, 0], 1, 1))}`];
  for (const [sx, sy] of signs) {
    const flip = sx * sy < 0;
    const segs = flip
      ? [
          [q1[1][3], q1[1][2], q1[1][1], q1[1][0]],
          [q1[0][3], q1[0][2], q1[0][1], q1[0][0]],
        ]
      : q1;
    for (const [, c1, c2, end] of segs) {
      commands.push(`C ${pt(mapPt(c1, sx, sy))} ${pt(mapPt(c2, sx, sy))} ${pt(mapPt(end, sx, sy))}`);
    }
  }
  commands.push('Z');
  return commands.join(' ');
}

function filletCorner(pPrev, v, pNext, r) {
  const v1x = pPrev[0] - v[0];
  const v1y = pPrev[1] - v[1];
  const v2x = pNext[0] - v[0];
  const v2y = pNext[1] - v[1];
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  const u1 = [v1x / l1, v1y / l1];
  const u2 = [v2x / l2, v2y / l2];
  const dot = Math.max(-1, Math.min(1, u1[0] * u2[0] + u1[1] * u2[1]));
  const theta = Math.acos(dot);
  const d = r / Math.tan(theta / 2);
  const t1 = [v[0] + d * u1[0], v[1] + d * u1[1]];
  const t2 = [v[0] + d * u2[0], v[1] + d * u2[1]];
  const cross = -u1[0] * u2[1] - -u1[1] * u2[0];
  return [t1, t2, cross > 0 ? 1 : 0];
}

function computeGeometry(cfg = CONFIG) {
  const Y0 = cfg.CENTER;
  const s = cfg.H_MARK / 444;
  const R_out = cfg.H_MARK / 2;
  const W = cfg.H_MARK / PHI ** 3;
  const hw = W / 2;
  const R_in = R_out - W;
  const R_mid = (R_out + R_in) / 2;

  const Ring_R_out = cfg.H_MARK * cfg.RING_BASE_RATIO;
  const Ring_R_in = Ring_R_out / PHI ** 2;
  const D_y = R_out - Ring_R_out;
  const gap = Ring_R_in / PHI;
  const r_fillet = cfg.H_MARK * cfg.FILLET_BASE_RATIO;

  const W_mark = PHI * cfg.H_MARK;
  const rectCx = cfg.CENTER + cfg.CX_SHIFT;
  const x_min = rectCx - W_mark / 2;
  const x_max = rectCx + W_mark / 2;
  const y_min = Y0 - R_out;
  const y_max = Y0 + R_out;

  const Cx = x_min + R_out;
  const Ring_cx = x_max - Ring_R_out;
  const Ring_cy_top = Y0 - D_y;
  const Ring_cy_bot = Y0 + D_y;

  const dX = Ring_cx - Cx;
  let lo = 0.01;
  let hi = Math.PI / 2 - 0.01;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    if (dX * Math.sin(mid) - D_y * Math.cos(mid) - R_mid < 0) lo = mid;
    else hi = mid;
  }
  const alpha = 0.5 * (lo + hi);
  const sin_a = Math.sin(alpha);
  const cos_a = Math.cos(alpha);
  const tan_a = Math.tan(alpha);

  return {
    scale: s,
    Y0,
    W,
    hw,
    Cx,
    R_mid,
    R_out,
    R_in,
    X_cross: Cx + R_mid / sin_a,
    D_y,
    Ring_cx,
    Ring_cy_top,
    Ring_cy_bot,
    Ring_R_out,
    Ring_R_in,
    gap,
    r_fillet,
    r_v: cfg.H_MARK * cfg.V_NOTCH_BASE_RATIO,
    r_end: cfg.R_END,
    alpha,
    alpha_deg: (alpha * 180) / Math.PI,
    sin_a,
    cos_a,
    tan_a,
    s_cross: R_mid / tan_a,
    H_mark: cfg.H_MARK,
    W_mark,
    x_min,
    x_max,
    y_min,
    y_max,
  };
}

function buildOrangeForkPath(g) {
  const { hw, Ring_R_out: r_out, Ring_R_in: r_in, r_fillet: rf, alpha_deg, sin_a, cos_a, tan_a } = g;

  const armPts = (ringC, axisDeg) => {
    const th = (axisDeg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const nx = -uy;
    const ny = ux;
    const dPerp = hw + rf;
    const hyp = r_out + rf;
    const dAlong = Math.sqrt(hyp * hyp - dPerp * dPerp);
    const fcL = [ringC[0] - dAlong * ux + dPerp * nx, ringC[1] - dAlong * uy + dPerp * ny];
    const fcR = [ringC[0] - dAlong * ux - dPerp * nx, ringC[1] - dAlong * uy - dPerp * ny];
    const onRing = (fc) => {
      const vx = fc[0] - ringC[0];
      const vy = fc[1] - ringC[1];
      const L = Math.hypot(vx, vy);
      return [ringC[0] + (r_out * vx) / L, ringC[1] + (r_out * vy) / L];
    };
    return {
      u: [ux, uy],
      fcL,
      fcR,
      tStemL: [ringC[0] - dAlong * ux + hw * nx, ringC[1] - dAlong * uy + hw * ny],
      tStemR: [ringC[0] - dAlong * ux - hw * nx, ringC[1] - dAlong * uy - hw * ny],
      tRingL: onRing(fcL),
      tRingR: onRing(fcR),
    };
  };

  const top = armPts([g.Ring_cx, g.Ring_cy_top], -alpha_deg);
  const bot = armPts([g.Ring_cx, g.Ring_cy_bot], +alpha_deg);

  const vTop = [g.X_cross, g.Y0 - hw / cos_a];
  const vBot = [g.X_cross, g.Y0 + hw / cos_a];
  const vRight = [g.X_cross + hw / sin_a, g.Y0];
  const vLeft = [g.X_cross - hw / sin_a, g.Y0];

  const sw = (c, p1, p2) => {
    const v1 = [p1[0] - c[0], p1[1] - c[1]];
    const v2 = [p2[0] - c[0], p2[1] - c[1]];
    return v1[0] * v2[1] - v1[1] * v2[0] > 0 ? 1 : 0;
  };

  const dV = g.r_v / tan_a;
  const vrTop = [vRight[0] + dV * top.u[0], vRight[1] + dV * top.u[1]];
  const vrBot = [vRight[0] + dV * bot.u[0], vRight[1] + dV * bot.u[1]];

  const outer = [
    `M ${pt(vLeft)}`,
    `L ${pt(vTop)}`,
    `L ${pt(top.tStemR)}`,
    `A ${fmt(rf)},${fmt(rf)} 0 0,${sw(top.fcR, top.tStemR, top.tRingR)} ${pt(top.tRingR)}`,
    `A ${fmt(r_out)},${fmt(r_out)} 0 1,1 ${pt(top.tRingL)}`,
    `A ${fmt(rf)},${fmt(rf)} 0 0,${sw(top.fcL, top.tRingL, top.tStemL)} ${pt(top.tStemL)}`,
    `L ${pt(vrTop)}`,
    `A ${fmt(g.r_v)},${fmt(g.r_v)} 0 0,0 ${pt(vrBot)}`,
    `L ${pt(bot.tStemR)}`,
    `A ${fmt(rf)},${fmt(rf)} 0 0,${sw(bot.fcR, bot.tStemR, bot.tRingR)} ${pt(bot.tRingR)}`,
    `A ${fmt(r_out)},${fmt(r_out)} 0 1,1 ${pt(bot.tRingL)}`,
    `A ${fmt(rf)},${fmt(rf)} 0 0,${sw(bot.fcL, bot.tRingL, bot.tStemL)} ${pt(bot.tStemL)}`,
    `L ${pt(vBot)}`,
    `L ${pt(vLeft)} Z`,
  ].join(' ');

  const holeCCW = (cx, cy, r) =>
    `M ${fmt(cx + r)},${fmt(cy)} A ${fmt(r)},${fmt(r)} 0 1,0 ${fmt(cx - r)},${fmt(cy)} A ${fmt(r)},${fmt(r)} 0 1,0 ${fmt(cx + r)},${fmt(cy)} Z`;

  return `${outer} ${holeCCW(g.Ring_cx, g.Ring_cy_top, r_in)} ${holeCCW(g.Ring_cx, g.Ring_cy_bot, r_in)}`;
}

function buildBlueLoopPath(g, cfg = CONFIG) {
  const { Cx, Y0, R_out, R_in, X_cross, hw, gap, cos_a, sin_a, s_cross, scale: s } = g;
  const onCircle = (r, deg) => {
    const a = (deg * Math.PI) / 180;
    return [Cx + r * Math.cos(a), Y0 + r * Math.sin(a)];
  };

  const degBot = 90 - g.alpha_deg;
  const degTop = g.alpha_deg - 90;

  const uRet = [cos_a, -sin_a];
  const pBotArcOut = onCircle(R_out, degBot);
  const pBotArcIn = onCircle(R_in, degBot);

  const uOv = [cos_a, sin_a];
  const nOv = [-sin_a, cos_a];
  const pTopArcOut = onCircle(R_out, degTop);
  const pTopArcIn = onCircle(R_in, degTop);

  const pGapRef = [X_cross + (hw + gap) * nOv[0], Y0 + (hw + gap) * nOv[1]];
  const denom = uRet[0] * nOv[0] + uRet[1] * nOv[1];
  const intersectGap = (p0) => {
    const dx = p0[0] - pGapRef[0];
    const dy = p0[1] - pGapRef[1];
    const t = -(dx * nOv[0] + dy * nOv[1]) / denom;
    return [p0[0] + t * uRet[0], p0[1] + t * uRet[1]];
  };

  const pRetEndOut = intersectGap(pBotArcOut);
  const pRetEndIn = intersectGap(pBotArcIn);

  const sTip = s_cross + cfg.H_MARK * cfg.OVERLAP_TIP_RATIO;
  const pOvTip = [X_cross + (sTip - s_cross) * uOv[0] - hw * nOv[0], Y0 + (sTip - s_cross) * uOv[1] - hw * nOv[1]];
  const sTuckStart = s_cross - cfg.H_MARK * cfg.OVERLAP_TUCK_RATIO;
  const pOvTuckStart = [pTopArcIn[0] + sTuckStart * uOv[0], pTopArcIn[1] + sTuckStart * uOv[1]];
  const h1x = cfg.H_MARK * cfg.OVERLAP_HANDLE_1_X_RATIO;
  const h1y = cfg.H_MARK * cfg.OVERLAP_HANDLE_1_Y_RATIO;
  const h2 = cfg.H_MARK * cfg.OVERLAP_HANDLE_2_RATIO;
  const c1Tuck = [pOvTip[0] - h1x * uOv[0] + h1y * nOv[0], pOvTip[1] - h1x * uOv[1] + h1y * nOv[1]];
  const c2Tuck = [pOvTuckStart[0] + h2 * uOv[0], pOvTuckStart[1] + h2 * uOv[1]];

  const [inT1, inT2, inSw] = filletCorner(pBotArcIn, pRetEndIn, pRetEndOut, g.r_end);
  const [outT1, outT2, outSw] = filletCorner(pRetEndIn, pRetEndOut, pBotArcOut, g.r_end);

  const d = [
    `M ${pt(outT2)}`,
    `L ${pt(pBotArcOut)}`,
    `A ${fmt(R_out)},${fmt(R_out)} 0 1,1 ${pt(pTopArcOut)}`,
    `L ${pt(pOvTip)}`,
    `C ${pt(c1Tuck)} ${pt(c2Tuck)} ${pt(pOvTuckStart)}`,
    `L ${pt(pTopArcIn)}`,
    `A ${fmt(R_in)},${fmt(R_in)} 0 1,0 ${pt(pBotArcIn)}`,
    `L ${pt(inT1)}`,
    `A ${fmt(g.r_end)},${fmt(g.r_end)} 0 0,${inSw} ${pt(inT2)}`,
    `L ${pt(outT1)}`,
    `A ${fmt(g.r_end)},${fmt(g.r_end)} 0 0,${outSw} ${pt(outT2)} Z`,
  ].join(' ');

  return { d, pOvTip, s };
}

function buildMasterSvg(cfg = CONFIG) {
  const g = computeGeometry(cfg);
  const squircleD = buildSquirclePath(cfg.CENTER, cfg.CENTER, cfg.SQUIRCLE_SIZE, cfg.SQUIRCLE_EXPONENT);
  const forkD = buildOrangeForkPath(g);
  const loop = buildBlueLoopPath(g, cfg);
  const c = cfg.COLORS;

  return `<!--
  Oxbow App Icon: Vector Master (Pure Flat Vector / Golden Ratio 1:phi)
  Edit layers directly or tweak CONFIG in scripts/build-icons.mjs, then run:
    node scripts/build-icons.mjs  (regenerates icon.svg and exports all icons; pass from-svg flag with double-dash to keep manual SVG edits)
-->
<svg xmlns="http://www.w3.org/2000/svg" width="${cfg.CANVAS}" height="${cfg.CANVAS}" viewBox="0 0 ${cfg.CANVAS} ${cfg.CANVAS}">
  <defs>
    <path id="squircle" d="${squircleD}"/>
    <path id="fork" d="${forkD}" fill-rule="evenodd"/>
    <path id="loop" d="${loop.d}"/>
    <clipPath id="fork-clip">
      <use href="#fork" clip-rule="evenodd"/>
    </clipPath>
    <linearGradient id="plate-bg" x1="${cfg.CENTER}" y1="100" x2="${cfg.CENTER}" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${c.plateTop}"/>
      <stop offset="100%" stop-color="${c.plateBottom}"/>
    </linearGradient>
    <linearGradient id="fork-grad" x1="${g.X_cross.toFixed(1)}" y1="${g.y_min.toFixed(1)}" x2="${g.x_max.toFixed(1)}" y2="${g.y_max.toFixed(1)}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${c.forkTop}"/>
      <stop offset="100%" stop-color="${c.forkBottom}"/>
    </linearGradient>
    <linearGradient id="loop-grad" x1="${(g.Cx - g.R_out).toFixed(1)}" y1="${g.y_min.toFixed(1)}" x2="${loop.pOvTip[0].toFixed(1)}" y2="${g.y_max.toFixed(1)}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${c.loopStart}"/>
      <stop offset="100%" stop-color="${c.loopEnd}"/>
    </linearGradient>
  </defs>
  <g id="icon-root">
    <g id="plate">
      <use href="#squircle" fill="url(#plate-bg)"/>
      <use id="plate-rim" href="#squircle" fill="none" stroke="${c.plateRim}" stroke-width="${c.plateRimWidth}"/>
    </g>
    <g id="mark">
      <use href="#fork" fill="url(#fork-grad)"/>
      <use id="overlap-seam" href="#loop" fill="none" stroke="${c.overlapSeam}" stroke-width="${c.overlapSeamWidth}" stroke-opacity="${c.overlapSeamOpacity}" clip-path="url(#fork-clip)"/>
      <use href="#loop" fill="url(#loop-grad)"/>
    </g>
  </g>
</svg>
`;
}

function wrapMasterSvg(
  masterContent,
  scale,
  { hideRim = false, hidePlate = false, centerX = CONFIG.CENTER, centerY = CONFIG.CENTER } = {},
) {
  const openTag = masterContent.match(/<svg[^>]*>/);
  const closeIdx = masterContent.lastIndexOf('</svg>');
  if (!openTag || closeIdx === -1) {
    throw new Error('Could not parse <svg> root in app/assets/icon.svg');
  }
  const inner = masterContent.slice(openTag.index + openTag[0].length, closeIdx);
  const rules = [];
  if (hidePlate) rules.push('#plate { display: none; }');
  if (hideRim) rules.push('#plate-rim { display: none; }');
  const style = rules.length ? `\n  <style>${rules.join(' ')}</style>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CONFIG.CANVAS}" height="${CONFIG.CANVAS}" viewBox="0 0 ${CONFIG.CANVAS} ${CONFIG.CANVAS}">${style}
  <g transform="translate(${CONFIG.CENTER},${CONFIG.CENTER}) scale(${scale.toFixed(8)}) translate(${(-centerX).toFixed(3)},${(-centerY).toFixed(3)})">
${inner}
  </g>
</svg>
`;
}

function hasCommand(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_SIPS = hasCommand('sips');

function renderPng(svgPath, outPng, size, tmpDir) {
  if (!HAS_SIPS) {
    execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size), svgPath, '-o', outPng]);
    return;
  }
  const tmp2x = join(tmpDir, `tmp_${size}_${Math.random().toString(36).slice(2)}.png`);
  execFileSync('rsvg-convert', ['-w', String(size * 2), '-h', String(size * 2), svgPath, '-o', tmp2x]);
  execFileSync('sips', ['-z', String(size), String(size), tmp2x, '--out', outPng], { stdio: 'ignore' });
  rmSync(tmp2x, { force: true });
}

function writeIcns(pngBySize, outPath) {
  const specs = [
    ['ic07', 128],
    ['ic08', 256],
    ['ic09', 512],
    ['ic10', 1024],
    ['ic11', 32],
    ['ic12', 64],
    ['ic13', 256],
    ['ic14', 512],
  ];
  const chunks = specs.map(([tag, sz]) => ({ tag, payload: readFileSync(pngBySize[sz]) }));

  const tocLen = 8 + 8 * chunks.length;
  const toc = Buffer.alloc(tocLen);
  toc.write('TOC ', 0, 4, 'ascii');
  toc.writeUInt32BE(tocLen, 4);
  chunks.forEach(({ tag, payload }, idx) => {
    const off = 8 + idx * 8;
    toc.write(tag, off, 4, 'ascii');
    toc.writeUInt32BE(8 + payload.length, off + 4);
  });

  const chunkBuffers = chunks.map(({ tag, payload }) => {
    const hdr = Buffer.alloc(8);
    hdr.write(tag, 0, 4, 'ascii');
    hdr.writeUInt32BE(8 + payload.length, 4);
    return Buffer.concat([hdr, payload]);
  });

  const body = Buffer.concat([toc, ...chunkBuffers]);
  const rootHdr = Buffer.alloc(8);
  rootHdr.write('icns', 0, 4, 'ascii');
  rootHdr.writeUInt32BE(8 + body.length, 4);
  writeFileSync(outPath, Buffer.concat([rootHdr, body]));
}

function decodePngRgba(pngBuf) {
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!pngBuf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  let pos = 8;
  while (pos < pngBuf.length) {
    const len = pngBuf.readUInt32BE(pos);
    const type = pngBuf.toString('ascii', pos + 4, pos + 8);
    const chunk = pngBuf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;

    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk.readUInt8(8);
      colorType = chunk.readUInt8(9);
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8 || colorType !== 6) {
    throw new Error(`Expected 8-bit RGBA PNG, got bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  const rgba = Buffer.alloc(height * stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const outRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i];
      const a = i >= bpp ? rgba[outRow + i - bpp] : 0;
      const b = y > 0 ? rgba[prevRow + i] : 0;
      const c = y > 0 && i >= bpp ? rgba[prevRow + i - bpp] : 0;
      let val;
      if (filter === 0) val = x;
      else if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter: ${filter}`);
      rgba[outRow + i] = val;
    }
  }

  return { width, height, rgba };
}

function encodeIcoDib(pngBuf) {
  const { width: w, height: h, rgba } = decodePngRgba(pngBuf);
  const andStride = Math.ceil(w / 32) * 4;
  const xorSize = w * h * 4;
  const andSize = andStride * h;
  const dib = Buffer.alloc(40 + xorSize + andSize);

  // BITMAPINFOHEADER (height = 2 * h for XOR + AND masks in ICO format)
  dib.writeUInt32LE(40, 0);
  dib.writeInt32LE(w, 4);
  dib.writeInt32LE(h * 2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  dib.writeUInt32LE(0, 16); // BI_RGB
  dib.writeUInt32LE(xorSize + andSize, 20);

  const andBase = 40 + xorSize;
  for (let y = 0; y < h; y++) {
    const dstRow = h - 1 - y;
    const srcRowOff = y * w * 4;
    const xorRowOff = 40 + dstRow * w * 4;
    const andRowOff = andBase + dstRow * andStride;

    for (let x = 0; x < w; x++) {
      const s = srcRowOff + x * 4;
      const d = xorRowOff + x * 4;
      const alpha = rgba[s + 3];
      dib[d] = rgba[s + 2];     // B
      dib[d + 1] = rgba[s + 1]; // G
      dib[d + 2] = rgba[s];     // R
      dib[d + 3] = alpha;       // A
      if (alpha === 0) {
        dib[andRowOff + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return dib;
}

function writeIco(pngFrames, outPath) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngFrames.length, 4);

  let offset = 6 + 16 * pngFrames.length;
  const dir = Buffer.alloc(16 * pngFrames.length);
  const payloads = [];

  pngFrames.forEach(({ size, path }, i) => {
    const pngData = readFileSync(path);
    // Uncompressed 32-bit BMP/DIB for <= 48 px improves Win32/NSIS compatibility; PNG for >= 64 px
    const payload = size <= 48 ? encodeIcoDib(pngData) : pngData;
    const dim = size >= 256 ? 0 : size;
    const off = i * 16;
    dir.writeUInt8(dim, off);
    dir.writeUInt8(dim, off + 1);
    dir.writeUInt8(0, off + 2);
    dir.writeUInt8(0, off + 3);
    dir.writeUInt16LE(1, off + 4);
    dir.writeUInt16LE(32, off + 6);
    dir.writeUInt32LE(payload.length, off + 8);
    dir.writeUInt32LE(offset, off + 12);
    offset += payload.length;
    payloads.push(payload);
  });

  writeFileSync(outPath, Buffer.concat([header, dir, ...payloads]));
}

function recolorPlateSvg(masterContent, { top, bottom, rim }) {
  const gradRe = /<linearGradient\b[^>]*\bid="plate-bg"[^>]*>[\s\S]*?<\/linearGradient>/;
  const gradMatch = masterContent.match(gradRe);
  if (!gradMatch) {
    throw new Error('Could not find <linearGradient id="plate-bg"> in app/assets/icon.svg');
  }
  let stopCount = 0;
  const recoloredGrad = gradMatch[0].replace(/stop-color="[^"]*"/g, () => {
    stopCount += 1;
    if (stopCount === 1) return `stop-color="${top}"`;
    if (stopCount === 2) return `stop-color="${bottom}"`;
    throw new Error('Expected exactly 2 <stop> colors in #plate-bg');
  });
  if (stopCount !== 2) {
    throw new Error(`Expected 2 <stop> colors in #plate-bg, found ${stopCount}`);
  }

  let out = masterContent.replace(gradRe, recoloredGrad);
  const rimRe = /<use\b[^>]*\bid="plate-rim"[^>]*\/?>/;
  const rimMatch = out.match(rimRe);
  if (!rimMatch || !/stroke="[^"]*"/.test(rimMatch[0])) {
    throw new Error('Could not find stroke="..." on <use id="plate-rim"> in app/assets/icon.svg');
  }
  out = out.replace(rimRe, rimMatch[0].replace(/stroke="[^"]*"/, `stroke="${rim}"`));
  return out;
}

function exportAllIcons({ fromSvg = false } = {}) {
  if (!hasCommand('rsvg-convert')) {
    throw new Error('rsvg-convert is required (macOS: brew install librsvg)');
  }

  let masterContent;
  if (fromSvg) {
    masterContent = readFileSync(MASTER_SVG, 'utf8');
  } else {
    masterContent = buildMasterSvg(CONFIG);
    writeFileSync(MASTER_SVG, masterContent);
  }

  const workDir = mkdtempSync(join(tmpdir(), 'oxbow-icons-'));
  try {
    const winSvg = join(workDir, 'windows.svg');
    const docsSvg = join(workDir, 'docs.svg');
    const winScale = CONFIG.WINDOWS_MARK_WIDTH / (PHI * CONFIG.H_MARK);
    writeFileSync(
      winSvg,
      wrapMasterSvg(masterContent, winScale, {
        hidePlate: true,
        centerX: CONFIG.CENTER + CONFIG.CX_SHIFT,
        centerY: CONFIG.CENTER,
      }),
    );
    writeFileSync(docsSvg, wrapMasterSvg(masterContent, CONFIG.SCALES.docsFullBleed, { hideRim: true }));

    // 1. Standard macOS / Tauri / UI PNGs
    const macSizes = [16, 32, 64, 128, 256, 512, 1024];
    const macBySize = {};
    for (const sz of macSizes) {
      const p = join(workDir, `mac_${sz}.png`);
      renderPng(MASTER_SVG, p, sz, workDir);
      macBySize[sz] = p;
    }

    writeIcns(macBySize, join(ROOT, 'app/src-tauri/icons/icon.icns'));
    copyFileSync(macBySize[512], join(ROOT, 'app/src-tauri/icons/icon.png'));
    copyFileSync(macBySize[256], join(ROOT, 'app/src-tauri/icons/128x128@2x.png'));
    copyFileSync(macBySize[256], join(ROOT, 'app/public/app-icon.png'));
    copyFileSync(macBySize[128], join(ROOT, 'app/src-tauri/icons/128x128.png'));
    copyFileSync(macBySize[64], join(ROOT, 'app/src-tauri/icons/64x64.png'));
    copyFileSync(macBySize[32], join(ROOT, 'app/src-tauri/icons/32x32.png'));

    // Light-mode UI icon variant for Welcome & About windows
    const lightSvg = join(workDir, 'light-ui.svg');
    writeFileSync(lightSvg, recolorPlateSvg(masterContent, CONFIG.LIGHT_PLATE));
    renderPng(lightSvg, join(ROOT, 'app/public/app-icon-light.png'), 256, workDir);

    // 2. Native plateless Windows icon.ico (multi-DPI sizes)
    const winFrames = [16, 20, 24, 32, 40, 48, 64, 128, 256].map((size) => {
      const path = join(workDir, `win_${size}.png`);
      renderPng(winSvg, path, size, workDir);
      return { size, path };
    });
    writeIco(winFrames, join(ROOT, 'app/src-tauri/icons/icon.ico'));

    // 3. Full-bleed docs/images/icon.png
    renderPng(docsSvg, join(ROOT, 'docs/images/icon.png'), 256, workDir);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const fromSvg = process.argv.includes('--from-svg');
  exportAllIcons({ fromSvg });
  console.log(fromSvg ? 'Exported all icons from app/assets/icon.svg' : 'Generated app/assets/icon.svg and exported all icons');
}
