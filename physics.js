/* Shared ball physics (browser + Node, so maps can be bot-tested). */
(function (root) {
  'use strict';
  const TS = 40, R = 14;
  const CHUTE_T = 0.9, CHUTE_FALL = 475, CHUTE_BRAKE = 2600;   /* (v274) a parachute: it opens once you have been falling for most of a second (long before a fall can kill), and holds the fall to half of what falling tops out at; it is used up when you touch down */
  const JET_V = 340, JET_A = 2600;   /* (v278: a jetpack climbs at 340 px a second, and gets there fast) */
  const GRAV = 1900, JUMP = 900, MAXV = 270, MAXFALL = 950, BOUNCE = 1080, BOUNCE_HELD = 1300, FALL_WARN = 1.6, FALL_DIE = 2.8;   // jump is ~210px high (about 5 tiles)
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const approach = (a, t, d) => (a < t ? Math.min(a + d, t) : Math.max(a - d, t));

  function hash32(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }   // (a stable name for a thing, the same on every device and on the server)
  function makeWorld(map) {
    const W = map.W, H = map.H, grid = new Uint8Array(W * H);
    for (const r of map.rects) {
      for (let yy = r[1]; yy < r[1] + r[3]; yy++) {
        if (yy < 0 || yy >= H) continue;
        for (let xx = r[0]; xx < r[0] + r[2]; xx++) if (xx >= 0 && xx < W) grid[yy * W + xx] = r[4];
      }
    }
    const w = { W, H, grid, map, dyn: [], dynBy: new Map(), follow: false, doors: [], plates: [], btns: [], see: [], pads: [], portals: [], ropes: [], elv: [], ev: [], focus: null, sspr: new Set() };   // (sspr: which ground-spring tiles are super ones)
    const G = map.gadgets || {};
    (G.doors || []).forEach((d, i) => { const o = { id: i, uid: hash32('d' + i), x: d[0], y: d[1], w: d[2], h: d[3], open: false, latched: false }; w.doors.push(o); setDoorTiles(w, o, false); });
    (G.plates || []).forEach(p => w.plates.push({ x: p[0], y: p[1], w: p[2], to: p[3], on: false }));
    (G.btns || []).forEach(p => w.btns.push({ x: p[0], y: p[1], to: p[2], on: false }));
    (G.see || []).forEach(p => w.see.push({ cx: p[0] * TS, cy: p[1] * TS, hl: p[2] * TS, tilt: p[3], ang: p[3], av: 0, tq: 0, uid: hash32('s' + Math.round(p[0] * TS) + ',' + Math.round(p[1] * TS)) }));
    const nb = noBuild(map);
    /* (v277) nothing of the map's own is in a no-build zone (round the start, round the finish flag): players cannot build there, so the map does not either.
       zin: does this box (px) reach into one of the circles? Things there are left out (as the ones right at the start always were), a ground spring there is
       plain ground, and natural rope bridges and elevators that would reach in are not made (natRopes, natElv: the others stay exactly the ones they were) */
    const zin = (x0, y0, x1, y1) => { for (const z of nb) { const dx = Math.max(x0 - z.cx, 0, z.cx - x1), dy = Math.max(y0 - z.cy, 0, z.cy - y1); if (dx * dx + dy * dy < z.r * z.r) return true; } return false; };
    w._zin = zin;
    for (const z of nb) { const x0 = Math.max(0, Math.floor((z.cx - z.r) / TS)), x1 = Math.min(W - 1, Math.ceil((z.cx + z.r) / TS)), y0 = Math.max(0, Math.floor((z.cy - z.r) / TS)), y1 = Math.min(H - 1, Math.ceil((z.cy + z.r) / TS));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (grid[y * W + x] === 6 && zin(x * TS, y * TS, (x + 1) * TS, (y + 1) * TS)) grid[y * W + x] = 1; }
    const box = p => { const q = propDims(p[0]), h = q.half, x = (p[1] + 0.5) * TS, y = p[2] * TS - h - 0.5; return [x - h, y - h, x + h, y + h]; };
    const PB = (map.props || []).map(box), cut = PB.map(b => zin(b[0], b[1], b[2], b[3]) || nb.some(z => b[2] > z.tx0 * TS && b[0] < (z.tx1 + 1) * TS && b[3] > z.ty0 * TS && b[1] < (z.ty1 + 1) * TS));
    for (let more = true; more;) { more = false; for (let i = 0; i < PB.length; i++) if (!cut[i]) for (let j = 0; j < PB.length; j++) if (cut[j] && PB[i][2] > PB[j][0] + 2 && PB[i][0] < PB[j][2] - 2 && Math.abs(PB[i][3] - PB[j][1]) < 6) { cut[i] = more = true; break; } }   // (nothing of the map's own starts in the start zone or by the finish flag, nor anything stacked on such a thing)
    (map.props || []).forEach((p, i) => { if (cut[i]) return; const d = addProp(w, p[0], (p[1] + 0.5) * TS, p[2] * TS - propDims(p[0]).half - 0.5); d.nap = true; d.m0 = true; });   /* (the map's own things start out at rest: each one checks it is held up once somebody comes near) */   // pushable yellow things; each player has their own copy (never shared)
    natRopes(w, map); natElv(w, map);
    if (Array.isArray(map.elvs)) for (const q of map.elvs) { const e = ['elv', q[0], q[1], q[2]]; try { if (elvOk(w, e) && !elvInZone(w, q[0], q[1], q[2])) addElv(w, e).nat = true; } catch (x) {} }
    delete w._zin;   /* (v264: a world's shafts between its rows, each with an elevator where one can go) */
    w.games = [];   // (v238: the mini games come in once the world knows what was built: see setGames)
    for (const L of [w.see, w.pads, w.portals, w.ropes || [], w.elv || [], w.doors, w.btns, w.plates]) for (const q of L) q.mm = 1;   // (the map's own: never anybody's)
    return w;
  }

  function setDoorTiles(w, d, open) {   // the top row (the beam) is always solid, so a crate or ball can stand on a gate whether it is open or shut
    d.open = open;
    for (let yy = d.y; yy < d.y + d.h; yy++) for (let xx = d.x; xx < d.x + d.w; xx++) if (xx >= 0 && xx < w.W && yy >= 0 && yy < w.H) w.grid[yy * w.W + xx] = open && yy > d.y ? 0 : 9;
  }
  const killYAt = (w, x) => { const f = w.map.floorY; return f ? f[clamp(Math.floor(x / TS), 0, w.W - 1)] * TS : w.map.killY; };

  const OOB = 100, POFF = (OOB + 2) * TS;   // (POFF: positions sent between devices are shifted by this much, so the open air left of and above the map still fits in them)   // room to explore around the map: 100 blocks of open air on each side and above it, before the walls and the ceiling
  function tile(w, tx, ty) {
    if (tx < -OOB || tx >= w.W + OOB || ty < -OOB) return 1;   // the world is a closed box, a good way out past the map: solid walls far out on both sides and a solid ceiling far above (the bottom is open, and the lava there goes on forever)
    if (tx < 0 || tx >= w.W || ty < 0 || ty >= w.H) return 0;
    return w.grid[ty * w.W + tx];
  }

  function gSpring(b, w, tx, ty) {   // standing on a ground spring: it throws you straight up (a super one as high as the super spring)
    b.bnc = true; if (w.sspr && w.sspr.size && w.sspr.has(ty * w.W + tx)) { b.bncV = SUPER_BOUNCE; b.bnx = 0; b.bny = -1; }
  }
  function setPad(w, tx, r, n, sup) {   // ground springs set into the ground (n tiles wide): the same on every device and on the server
    for (let k = 0; k < (n || 2); k++) { const i = r * w.W + tx + k; if (tx + k >= 0 && tx + k < w.W && r >= 0 && r < w.H && (w.grid[i] === 1 || w.grid[i] === 3)) { w.grid[i] = 6; if (!w.sspr) w.sspr = new Set(); if (sup) w.sspr.add(i); else w.sspr.delete(i); } }
  }
  function newBody(x, y) {
    return { x, y, vx: 0, vy: 0, hold: 0, hdir: 0, bcharge: 0, jm: 0, jmt: 0, noJm: true, boost: false, bdir: 0, btime: 0, bReq: false, bAuto: false, fall: 0, rot: 0, ground: false, flat: false, gType: 0, coyote: 0, jbuf: 0, water: false, swimCool: 0, holdLeft: 0, bnc: false, bncV: 0, bnx: 0, bny: -1, kicked: null, chute: false, chuteOpen: false };
  }

  // Circle vs. square tiles. Because the ball is round, standing on an edge with your
  // centre past it pushes you off along a diagonal, so you roll/slide off the corner.
  function collide(b, w) {
    b.ground = false; b.flat = false; b.gType = 0;
    let lava = false;
    const tx0 = Math.floor((b.x - R) / TS), tx1 = Math.floor((b.x + R) / TS);
    const ty0 = Math.floor((b.y - R) / TS), ty1 = Math.floor((b.y + R) / TS);
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const t = tile(w, tx, ty);
        if (!t || t === 5 || (t === 9 && (b.ghost || b.gatePass > 0))) continue;
        const left = tx * TS, top = ty * TS;
        const cx = clamp(b.x, left, left + TS), cy = clamp(b.y, top, top + TS);
        const dx = b.x - cx, dy = b.y - cy, d2 = dx * dx + dy * dy;
        if (t === 2) { if (d2 < (R - 3) * (R - 3)) lava = true; continue; }
        if (d2 >= R * R) continue;
        if (dx !== 0 && dy !== 0) {   // the ball is only touching this tile's corner: if a neighbour tile hides that corner, it is an inner seam (a ghost bump), so ignore it
          const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
          if (isSol(tile(w, tx + sx, ty)) || isSol(tile(w, tx, ty + sy))) continue;
        }
        if (d2 === 0) {   // the centre is right inside this tile (something pushed it in): out through the nearest open face (the top, unless another is clearly nearer), so nothing ever goes through a platform from below
          let fx = 0, fy = -1, fd = (b.y - top) * 0.5; const up = !isSol(tile(w, tx, ty - 1));
          if (!up) fd = 1e9;
          if (!isSol(tile(w, tx, ty + 1)) && top + TS - b.y < fd) { fx = 0; fy = 1; fd = top + TS - b.y; }
          if (!isSol(tile(w, tx - 1, ty)) && b.x - left < fd) { fx = -1; fy = 0; fd = b.x - left; }
          if (!isSol(tile(w, tx + 1, ty)) && left + TS - b.x < fd) { fx = 1; fy = 0; fd = left + TS - b.x; }
          if (fy < 0) { b.y = top - R; if (b.vy > 0) b.vy = 0; b.ground = true; b.flat = true; b.gType = t; if (t === 6) gSpring(b, w, tx, ty); continue; }   // (buried with no open face at all: up on top, as always, and out at the surface)
          b.x = fx ? (fx > 0 ? left + TS + R : left - R) : b.x; b.y = fy > 0 ? top + TS + R : b.y;
          const vn = b.vx * fx + b.vy * fy; if (vn < 0) { b.vx -= vn * fx; b.vy -= vn * fy; }
          continue;
        }
        const d = Math.sqrt(d2), nx = dx / d, ny = dy / d, pen = R - d;
        b.x += nx * pen; b.y += ny * pen;
        const vn = b.vx * nx + b.vy * ny;
        if (vn < 0) { b.vx -= vn * nx; b.vy -= vn * ny; }
        if (ny < -0.5) {
          b.ground = true; if (t === 6) gSpring(b, w, tx, ty);
          if (dx === 0) { b.flat = true; b.gType = t; }       // centre is over the tile: real footing
          else if (!b.flat) b.gType = t;                      // only touching its corner: no grip
        }
      }
    }
    return lava;
  }


  /* ---------- pushable objects (yellow crates and balls) ---------- */
  /* ---------- pushable things: kinds 0 small crate, 1 big crate, 2 / 3 / 4 / 7 balls, 5 spring, 6 super spring, (v278) 8 tiny crate (bought in the shop) ---------- */
  function propDims(kind) {
    const hw = kind === 0 || kind === 5 || kind === 6 ? 18 : kind === 1 ? 36 : kind === 8 ? 9 : 0, r = kind === 2 ? 16 : kind === 3 ? 34 : kind === 4 ? 14 : kind === 7 ? 9 : 0;
    return { hw, r, half: r || hw };
  }
  function addProp(w, kind, x, y) {   // x, y: the centre
    const q = propDims(kind), hw = q.hw, r = q.r;
    const d = { k: r ? 'o' : 'b', x, y, hw, hh: hw, r, vx: 0, vy: 0, rot: 0, av: 0, gr: false, touch: false, burn: 0, st: 0,
      m: r ? (r * r) / 256 : (4 * hw * hw) / 1296, kind,
      // (everything the physics keeps on a thing is there from the start, so every crate and ball has the same make-up and the sums over hundreds of them stay fast. Keep it under 128 names in all: at 128 the engine stores them a slower way and a big pile takes four times as long)
      im: 0, ii: 0, nap: false, sleep: false, skip: false, sq: 0, _i: 0, _dyn: false, _far: false, farT: 0, _spr: 0, _im: 0, _ii: 0, _bx: 0, _by: 0, _bw: 0, _pl: false, _x0: 0, _y0: 0, onp: false, _ice: false, _pad: null, _N: 0, _F: 0, dm: 0, pcd: 0, pdir: 0,
      _uf: null, _isl: 0, _wR: 0, _wOk: false, _wP: null, _wN: null, _wT: 0, _sh: null, _shT: 0, _hT: 0, _onP: false, _pri: 0, coast: false, _tx: 0, _ty: 0, _tT: 0, sqb: 0, _tip: 0, mineT: 0, keep: 0, hold: 0,
      uid: undefined, hx: undefined, hy: undefined, ver: undefined, rest: undefined, errT: undefined, brec: undefined, bought: undefined, svx: undefined, svy: undefined, sav: undefined, lav: undefined, owned: undefined, lx: undefined, ly: undefined, lr: undefined, lb: undefined, bl: undefined, bfx: undefined, bx: undefined, by: undefined, ownT: undefined, ownBad: undefined, ownTouch: undefined, ownLeft: undefined, ownBy: undefined, ownAt: undefined, ownLong: undefined, oh: undefined, lvx: undefined, lvy: undefined, lst: undefined, lostAt: undefined, lostSent: undefined, wasMine: undefined, sv: undefined, srvU: undefined, soft: undefined, px: undefined, py: undefined, pr: undefined, handAt: undefined, gone: undefined, m0: undefined, local: undefined, _pv: undefined, dver: undefined, seen: undefined, _sc: 0, _tpx: undefined, _svp: undefined, hb: undefined, pred: 0, predT: 0, predA: 0, touchT: 0, predS: 0, _ppN: 0, ph: undefined, pcx: 0, pcy: 0, _lsv: undefined };   // (and what the server and the players' devices keep on it, left empty until used)
    { const I = r ? 0.5 * d.m * r * r : d.m * (hw * hw + hw * hw) / 3; d.im = 1 / d.m; d.ii = 1 / I; }
    d.hx = d.x; d.hy = d.y; d.uid = hash32('p' + kind + ',' + Math.round(x) + ',' + Math.round(y)); if (w.dynBy) { while (w.dynBy.has(d.uid)) d.uid = (d.uid + 1) >>> 0; w.dynBy.set(d.uid, d); }
    w.dyn.push(d); return d;
  }
  function spotFree(w, x, y, hw, hh) {   // room for a thing this size: no walls, doors or lava
    const tx0 = Math.floor((x - hw) / TS), tx1 = Math.floor((x + hw - 0.01) / TS), ty0 = Math.floor((y - hh) / TS), ty1 = Math.floor((y + hh - 0.01) / TS);
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) { const t = tile(w, tx, ty); if (isSol(t) || t === 2) return false; }
    return true;
  }
  const isSol = t => t === 1 || t === 3 || t === 4 || t === 6 || t === 9;
  function boxHits(w, x, y, hw, hh) {
    const tx0 = Math.floor((x - hw) / TS), tx1 = Math.floor((x + hw - 0.01) / TS), ty0 = Math.floor((y - hh) / TS), ty1 = Math.floor((y + hh - 0.01) / TS);
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) if (isSol(tile(w, tx, ty))) return true;
    return false;
  }
  /* ---------- seesaws (teeter-totters): a tilting plank that you and the round toys can ride ---------- */
  const SEE_MAX = 0.36, SEE_TH = 6;
  const PLANK_M = 3;   // a teeter-totter's plank is a real lever on its pivot: it weighs as much as three small crates, and only what pushes on it turns it
  const plankI = s => s.ii || (s.ii = 1 / (PLANK_M * (2 * s.hl) * (2 * s.hl) / 12));
  function seeHit(s, o, r, m) {   // a round thing o (your ball) against the plank: it stands on it, and its weight and knocks turn it
    if (s.gone) return false;
    const c = Math.cos(s.ang), sn = Math.sin(s.ang);
    const rx = o.x - s.cx, ry = o.y - s.cy, u = clamp(rx * c + ry * sn, -s.hl, s.hl);
    const qx = s.cx + u * c, qy = s.cy + u * sn, dx = o.x - qx, dy = o.y - qy, d2 = dx * dx + dy * dy;
    const below = rx * sn - ry * c < 0, mm = r + SEE_TH + (o.kin ? (o.ground && !below ? 20 : 4) : 0);   // (a player's point on the server, standing on the plank on their own screen, still weighs on it while the plank moves away under it)
    if (d2 >= mm * mm) return false;
    s.idle = 0;   // (v244: something is touching it)
    let nx, ny;   // (which side of the plank it is on: the plank is solid from both sides)
    if (d2 < 0.0001) { nx = below ? -sn : sn; ny = below ? c : -c; } else { const d = Math.sqrt(d2); nx = dx / d; ny = dy / d; }
    const pen = mm - Math.sqrt(d2); if (!o.kin) { o.x += nx * pen; o.y += ny * pen; }
    const px = qx - s.cx, py = qy - s.cy, svx = -s.av * py, svy = s.av * px;   // the plank's own movement at that spot
    const vn = (o.vx - svx) * nx + (o.vy - svy) * ny, rn = px * ny - py * nx, ii = s.kin ? 0 : plankI(s);
    let j = 0;
    const g1 = GRAV * (o.dt || 1 / 60);   // (what one step of falling adds)
    if (!below && ny < -0.35 && vn > -3 * g1) { if (vn < 0 && !o.kin) { o.vx -= vn * nx; o.vy -= vn * ny; } j = m * g1; }   // standing on it: you stay on it, and your whole weight presses on it
    else if (vn < 0) { j = -vn / (1 / m + ii * rn * rn); if (!o.kin) { o.vx += j * nx / m; o.vy += j * ny / m; } }   // landing on it or knocking it: you and the plank share the knock
    if (!o.ghost && !o.noTq && j > 0 && ii) s.av -= ii * rn * j;
    return !below && ny < -0.35;
  }
  const FB = 1400, PB = 256;   // (stretches of the map, for colBuckets: at least as wide as the furthest anything looks)
  function colBuckets(pts, wd) {   // each point listed under its own stretch of the map and the ones either side, so a thing only has to look under its own
    const m = new Map(); for (const q of pts) { const c = Math.floor(q.x / wd); for (let k = c - 1; k <= c + 1; k++) { let a = m.get(k); if (!a) m.set(k, a = []); a.push(q); } } return m;
  }
  function nearF(f, x, y, rx, ry) {   // is this spot near the point of interest (or any of them: the server watches everybody in a world)?
    if (!f) return true;
    if (Array.isArray(f)) { for (let i = 0; i < f.length; i++) if (Math.abs(x - f[i].x) <= rx && Math.abs(y - f[i].y) <= ry) return true; return false; }
    return Math.abs(x - f.x) <= rx && Math.abs(y - f.y) <= ry;
  }
  function distF(f, d) { if (!Array.isArray(f)) return Math.abs(d.x - f.x) + Math.abs(d.y - f.y); let m = 1e9; for (let i = 0; i < f.length; i++) m = Math.min(m, Math.abs(d.x - f[i].x) + Math.abs(d.y - f[i].y)); return m; }
  function stepSee(w, dt) {   // each plank turns on its pivot as it was pushed (only crates, balls and players touch it: it goes straight through the ground)
    w.seeOwned = false; w._sbStep = (w._sbStep | 0) + 1;   /* (v311: a new step: the things have moved, so seeBlock's columns are made again when first needed) */
    for (let i = 0; i < w.see.length; i++) {
      const s = w.see[i]; if (s.gone) continue;
      if (w.follow && s.sa === undefined) { s.kin = true; s.mineT = 0; s.av = 0; continue; }   // (in the shared world, until the server has said how a plank lies, it stays still: it is never guessed at)
      if (w.follow && s.sa !== undefined && s.other) s.mineT = 0;   // (another player's device is working this plank out: it is simply shown the way the server has it)
      if (w.follow && s.sa !== undefined && s.owned) { s.kin = false; if (s.mineT > 0) s.mineT -= dt; w.seeOwned = true; }   // (this device has the plank: it turns here with everything on it, exactly as a plank of its own does, and the server follows)
      else if (w.follow && s.sa !== undefined) {   // in the shared world the server has the plank: it follows the server's (while you are on it, it also reacts to you at once)
        s.kin = !(s.mineT > 0);
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now(), age = s.st ? Math.min(0.25, Math.max(0, (now - s.st) / 1000)) : 0.05, ta = clamp(s.sa + (s.sav || 0) * age, -SEE_MAX, SEE_MAX);   // (carried on exactly the way the crates and balls are, so what rests on it moves with it)
        const a0 = s.ang;
        if (s.mineT > 0) { s.mineT -= dt; s.ang += s.av * dt; s.ang += (ta - s.ang) * Math.min(1, 6 * dt); }
        else { s.ang += (ta - s.ang) * Math.min(1, 26 * dt); s.av = (s.ang - a0) / dt; }
        seeLimit(s); if (Math.abs(s.ang - a0) > 1e-6) seeBlock(w, s, a0);   // (here the crates and balls are where the server has them: the plank stops on them, it never swings into one)
      } else if (s.ownT > 0) { s.ownT -= dt; s.kin = true; }   // (on the server: a player's device is turning this plank and says how; here it moves the way they say)
      else s.kin = false;   // (a plank of its own turns after the pushing is worked out, together with everything on it: see turnSee)
      if (s.kin || s.mineT > 0) seeLimit(s);
      if (Math.abs(s.av) > 0.1) s.moving = 0.5; else if (s.moving > 0) s.moving -= dt;   // (while it moves, what rests on it is kept awake. v257: really moving, about 6 degrees a second: a plank under a pile that only quivers a hair used to keep the whole pile awake for ever, and the pile kept it quivering)
    }
  }
  function plankGap(s, d, ang, sd) {   // how far a plank at this angle is from a crate or ball (below 0: they overlap); sd: the side of the plank it is on
    const c = Math.cos(ang), sn = Math.sin(ang);
    const seg = (vx, vy, r) => { const a = (vx - s.cx) * c + (vy - s.cy) * sn, u = clamp(a, -s.hl, s.hl), dx = vx - s.cx - u * c, dy = vy - s.cy - u * sn, dd = Math.sqrt(dx * dx + dy * dy); return r === 0 && Math.abs(a) < s.hl && (dx * sn - dy * c) * sd < 0 ? -dd - SEE_TH : dd - r - SEE_TH; };
    if (isBall(d)) return seg(d.x, d.y, d.r);
    const sh = shapeOf(d); let g = 1e9;
    for (const [lx, ly] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) g = Math.min(g, seg(sh.x + sh.c * lx * sh.hw - sh.s * ly * sh.hh, sh.y + sh.s * lx * sh.hw + sh.c * ly * sh.hh, 0));
    for (let k = -1; k <= 1; k += 2) { const h = circBox(sh, s.cx + k * s.hl * c, s.cy + k * s.hl * sn, SEE_TH + 60); if (h) g = Math.min(g, h[2] + 60); }
    return g;
  }
  function restsOn(w, d) {   // (is anything holding this up: the ground, a plank, a rope bridge or another thing under it)
    const sh = d.r ? null : shapeOf(d), ex = d.r || sh.ex, ey = d.r || sh.ey;
    if (boxHits(w, d.x, d.y + 3, ex - 1, ey)) return true;
    for (let i = 0; i < w.see.length; i++) { const s = w.see[i]; if (Math.abs(s.cx - d.x) < s.hl + ex + 10 && Math.abs(s.cy - d.y) < s.hl + ey + 30) return true; }
    if (w.ropes) for (const r of w.ropes) if (!r.gone && d.x > r.ax - ex && d.x < r.bx + ex) { const q = ropeAt(r, d.x); if (Math.abs(d.y + ey - q.y) < 12) return true; }
    if (elvHolds(w, d, ex, ey)) return true;   // (v255)
    for (let i = 0; i < w.dyn.length; i++) { const o = w.dyn[i]; if (o === d || o.burn > 0 || Math.abs(o.x - d.x) > 80 || o.y <= d.y || o.y - d.y > 80) continue; const e = o.r || Math.max(o.hw, o.hh) * 1.42; if (Math.abs(o.x - d.x) < e + ex && o.y - e < d.y + ey + 4) return true; }
    return false;
  }
  function ballOff(w, b, d, hx, hy) {   // your ball is put back outside something the server holds where it is (instead of that thing being pushed into you)
    let h; if (d.k === 'b') { h = circBox(shapeOf(d), b.x, b.y, R); if (!h) return false; } else { const dx = b.x - d.x, dy = b.y - d.y, d2 = dx * dx + dy * dy, rr = R + d.r; if (d2 >= rr * rr) return false; const dd = Math.sqrt(d2) || 0.001; h = [0, 0, dd - rr, d2 ? dx / dd : 0, d2 ? dy / dd : -1]; }
    const pen = -h[2]; if (pen <= 0.3) return false; const nx = h[3], ny = h[4];
    /* (v272) hx, hy: where your ball was from the thing a moment ago, before the server's word moved the thing. Held back so far that its middle is past your ball's, the nearest
       way out is its far side: you and the thing you were pushing swapped sides. You go back out the side you were on instead */
    if (hx !== undefined && (hx || hy) && nx * hx + ny * hy < 0) { const hl = Math.hypot(hx, hy), ux = hx / hl, uy = hy / hl; let k = 0, hit = true;
      while (hit && k < 96) { k += 2; const qx = b.x + ux * k, qy = b.y + uy * k; hit = d.k === 'b' ? !!circBox(shapeOf(d), qx, qy, R) : Math.hypot(qx - d.x, qy - d.y) < R + d.r; }
      if (!hit && !boxHits(w, b.x + ux * k, b.y + uy * k, R - 3, R - 3)) { b.x += ux * k; b.y += uy * k; const v = b.vx * ux + b.vy * uy; if (v < 0) { b.vx -= v * ux; b.vy -= v * uy; } return true; } }
    /* (v280) on the ground beside something round you are put back along the ground, level, until the two just touch. The straight way out of a ball bigger than
       yours points down into the ground (and out of a smaller one, up): you stayed half inside it, it was then pushed out of you up that same slope, and a ball
       held back by the server rolled up over you, or was pressed under you. And you keep the thing's own pace instead of stopping dead */
    const dvx = d.vx || 0, dvy = d.vy || 0;
    if (d.k !== 'b' && b.ground && Math.abs(nx) > 0.5) { const dy = b.y - d.y, rr = R + d.r, sx = nx < 0 ? -1 : 1, qx = d.x + sx * (Math.sqrt(Math.max(0, rr * rr - dy * dy)) + 0.01);
      if (Math.abs(qx - b.x) < 90 && !boxHits(w, qx, b.y, R - 3, R - 3)) { b.x = qx; if ((b.vx - dvx) * sx < 0) b.vx = dvx; return true; } }
    if (!boxHits(w, b.x + nx * pen, b.y + ny * pen, R - 3, R - 3)) { b.x += nx * pen; b.y += ny * pen; }
    const vn = (b.vx - dvx) * nx + (b.vy - dvy) * ny; if (vn < 0) { b.vx -= vn * nx; b.vy -= vn * ny; } return true;   /* (v280: against how the thing itself is moving: pushed along at its pace, you are not stopped) */
  }
  function outOfBall(w, b, skip) {   // shown the server's picture: nothing is ever drawn inside your own ball (the server keeps everything out of it too, only a moment later on a slow connection)
    const L = w.cand || w.dyn;
    for (let i = 0; i < L.length; i++) {
      const d = L[i]; if (d.burn > 0 || Math.abs(d.x - b.x) > 70 || Math.abs(d.y - b.y) > 70 || (skip && skip(d))) continue;
      let h; if (d.k === 'b') { h = circBox(shapeOf(d), b.x, b.y, R); if (!h) continue; } else { const dx = b.x - d.x, dy = b.y - d.y, d2 = dx * dx + dy * dy, rr = R + d.r; if (d2 >= rr * rr) continue; const dd = Math.sqrt(d2) || 0.001; h = [0, 0, dd - rr, d2 ? dx / dd : 0, d2 ? dy / dd : -1]; }
      const pen = -h[2] - 0.5; if (pen <= 0) continue;
      const nx = h[3], ny = h[4], qx = d.x - nx * pen, qy = d.y - ny * pen, ex = d.r || shapeOf(d).ex, ey = d.r || shapeOf(d).ey;
      if (!boxHits(w, qx, qy, ex - 2, ey - 2)) { d.x = qx; d.y = qy; }
    }
  }
  const SO_COL = 300, soMap = new Map(), soIdx = [];
  function seeOut(w, skip) {   // shown the server's picture: a crate or ball drawn a few pixels into a plank (the two are carried on a little differently between updates) is drawn resting on it
    if (!w.see.length) return;
    soMap.clear(); for (let j = 0; j < w.dyn.length; j++) { const k = Math.floor(w.dyn[j].x / SO_COL); let a = soMap.get(k); if (!a) soMap.set(k, a = []); a.push(j); }   // (things by column: each plank only looks at what is near it, in the same order as before)
    for (let i = 0; i < w.see.length; i++) {
      const s = w.see[i]; if (s.gone) continue;
      const c = Math.cos(s.ang), sn = Math.sin(s.ang);
      const k0 = Math.floor((s.cx - s.hl - 90) / SO_COL), k1 = Math.floor((s.cx + s.hl + 90) / SO_COL); soIdx.length = 0;
      for (let k = k0; k <= k1; k++) { const a = soMap.get(k); if (a) for (let q = 0; q < a.length; q++) soIdx.push(a[q]); }
      if (!soIdx.length) continue; if (k1 > k0) soIdx.sort((x, y) => x - y);
      for (let jj = 0; jj < soIdx.length; jj++) {
        const j = soIdx[jj], d = w.dyn[j]; if (d.burn > 0 || Math.abs(d.x - s.cx) > s.hl + 60 || Math.abs(d.y - s.cy) > s.hl + 60 || (skip && skip(d))) continue;
        const rx = d.x - s.cx, ry = d.y - s.cy; if (Math.abs(rx * c + ry * sn) > s.hl) continue;
        const sd = rx * sn - ry * c >= 0 ? 1 : -1, g = plankGap(s, d, s.ang, sd);
        if (g < 0 && g > -16) { d.x += sn * sd * -g; d.y -= c * sd * -g; }
      }
    }
  }
  const SB_COL = 300, sbMap = new Map(), sbIdx = []; let sbW = null, sbStep = -1;   /* (v311: the things by column, made once a step, so each plank looks only at what is near it, in the same order as before. A world twice as wide has twice the planks and twice the things: every plank looking at every thing took a good part of a phone's time) */
  function sbIndex(w) { sbMap.clear(); for (let j = 0; j < w.dyn.length; j++) { const k = Math.floor(w.dyn[j].x / SB_COL); let a = sbMap.get(k); if (!a) sbMap.set(k, a = []); a.push(j); } sbW = w; sbStep = w._sbStep; }
  function seeBlock(w, s, a0) {   // a plank that is turned without the solver (it follows the server, or you just landed on it) stops where it meets a crate or ball
    const reach = s.hl + 80;
    if (sbW !== w || sbStep !== w._sbStep) sbIndex(w);
    sbIdx.length = 0; for (let k = Math.floor((s.cx - reach) / SB_COL) - 1, k1 = Math.floor((s.cx + reach) / SB_COL) + 1; k <= k1; k++) { const a = sbMap.get(k); if (a) for (let q = 0; q < a.length; q++) sbIdx.push(a[q]); }
    sbIdx.sort((x, y) => x - y);
    for (let ii = 0; ii < sbIdx.length; ii++) { const i = sbIdx[ii];
      const d = w.dyn[i]; if (d.gone || d.burn > 0 || Math.abs(d.x - s.cx) > reach || Math.abs(d.y - s.cy) > reach) continue;
      const sd = (d.x - s.cx) * Math.sin(a0) - (d.y - s.cy) * Math.cos(a0) < 0 ? -1 : 1;
      const g0 = plankGap(s, d, a0, sd), g1 = plankGap(s, d, s.ang, sd), lim = Math.min(g0, -0.5);
      if (g1 >= lim || g1 >= g0) continue;   // (not touching, or it is moving away)
      let lo = a0, hi = s.ang;
      for (let k = 0; k < 10; k++) { const m = (lo + hi) / 2; if (plankGap(s, d, m, sd) >= lim) lo = m; else hi = m; }
      if ((s.ang - a0) * s.av > 0) s.av = 0;
      s.ang = lo;
    }
  }
  function claimPlanks(w, d) {
    const e = d.r || Math.max(d.hw, d.hh) * 1.42;
    for (let i = 0; i < w.see.length; i++) { const s = w.see[i]; if (s.gone || s.other || s.sa === undefined) continue; const rx = d.x - s.cx, ry = d.y - s.cy, c = Math.cos(s.ang), sn = Math.sin(s.ang), al = rx * c + ry * sn, h = rx * sn - ry * c; if (Math.abs(al) < s.hl + e + 6 && Math.abs(h) < e + SEE_TH + 24) s.mineT = Math.max(s.mineT || 0, 0.3); }
  }
  function onOwnedPlank(w, d) {
    const e = d.r || Math.max(d.hw, d.hh) * 1.42;
    for (let i = 0; i < w.see.length; i++) { const s = w.see[i]; if (!s.owned || s.gone) continue; const rx = d.x - s.cx, ry = d.y - s.cy, c = Math.cos(s.ang), sn = Math.sin(s.ang), al = rx * c + ry * sn, h = rx * sn - ry * c; if (Math.abs(al) < s.hl + e + 10 && Math.abs(h) < e + SEE_TH + 40) return true; }
    return false;
  }
  function plankCross(w, x0, y0, x1, y1, e) {   // would moving a thing from (x0,y0) to (x1,y1) take it through a plank, from one side to the other?
    for (let i = 0; i < w.see.length; i++) { const s = w.see[i]; if (s.gone) continue; const c = Math.cos(s.ang), sn = Math.sin(s.ang);
      const a0 = (x0 - s.cx) * c + (y0 - s.cy) * sn, a1 = (x1 - s.cx) * c + (y1 - s.cy) * sn, h0 = (x0 - s.cx) * sn - (y0 - s.cy) * c, h1 = (x1 - s.cx) * sn - (y1 - s.cy) * c;
      if (Math.abs(a0) > s.hl + e || Math.abs(a1) > s.hl + e) continue;
      if (Math.sign(h0) !== Math.sign(h1) && Math.abs(h0) > 2 && Math.abs((a0 + a1) / 2) < s.hl - 4) return true; }
    return false;
  }
  const SEE_BAL = 7;   // (how firmly an empty plank comes back to level)
  function seeLimit(s) { if (s.ang > SEE_MAX) { s.ang = SEE_MAX; if (s.av > 0) s.av = 0; } if (s.ang < -SEE_MAX) { s.ang = -SEE_MAX; if (s.av < 0) s.av = 0; } }
  /* (v304) the things near a plank: looked up in the whole list at most every 8 steps (and whenever something new is added), with 260 px to spare, more than
     anything moves in 8 steps. A plank swinging back to level asks seeTouch every step, and it used to go over every thing in the world each time: in a world
     of 3,600 things one swinging plank near a player cost the server about a tenth of a processor */
  /* One list of every thing by its column of the map (512 px wide), made again at most every 8 steps and shared by every plank: when a new world opens, all of
     its planks swing level at once, and each of them going over the whole world every step was millions of looks a second for several seconds */
  const SEE_IDX = new WeakMap(), SEE_COL = 512, SEE_OUT = [];
  function seeTouchNear(w, s, reach) {   /* (not seeNear: that name is taken, the teeter-totters near a point; a second function of the same name silently replaces the first) */
    const t = w.tick | 0, n = w.dyn.length; let I = SEE_IDX.get(w);
    if (!I || I.n !== n || t < I.t || t - I.t >= 8) {
      if (!I) SEE_IDX.set(w, I = { t: 0, n: 0, cols: new Map(), used: [] });
      for (const a of I.used) a.length = 0; I.used.length = 0; if (I.cols.size > 4096) I.cols.clear();   // (columns left empty by things flung far off the map: start afresh now and then)
      const L = w.dyn; for (let i = 0; i < L.length; i++) { const d = L[i], c = Math.floor(d.x / SEE_COL); let a = I.cols.get(c); if (!a) I.cols.set(c, a = []); if (!a.length) I.used.push(a); a.push(d); }
      I.t = t; I.n = n;
    }
    const m = reach + 260, out = SEE_OUT; out.length = 0;
    for (let c = Math.floor((s.cx - m) / SEE_COL); c <= Math.floor((s.cx + m) / SEE_COL); c++) { const a = I.cols.get(c); if (a) for (let j = 0; j < a.length; j++) { const d = a[j]; if (Math.abs(d.x - s.cx) <= m && Math.abs(d.y - s.cy) <= m) out.push(d); } }
    return out;
  }
  function seeTouch(w, s) {   /* (v274) is a crate, ball or spring right at this plank, on top of it or under it (awake or at rest)? */
    const reach = s.hl + 80, L = seeTouchNear(w, s, reach), sa = Math.sin(s.ang), ca = Math.cos(s.ang);
    for (let i = 0; i < L.length; i++) { const d = L[i]; if (Math.abs(d.x - s.cx) > reach || Math.abs(d.y - s.cy) > reach || d.gone || d.burn > 0) continue;
      const sd = (d.x - s.cx) * sa - (d.y - s.cy) * ca < 0 ? -1 : 1; if (plankGap(s, d, s.ang, sd) < 3) return true; }
    return false;
  }
  function turnSee(w, dt) {   // each plank turns as it was pushed this step (after the crates and balls on it were worked out, so it never swings into them)
    for (let i = 0; i < w.see.length; i++) { const s = w.see[i]; if (s.gone || s.kin || (w.follow && !s.owned)) continue;
      s.idle = (s.idle || 0) + dt;
      /* (v244) nothing on it: it slowly swings back to level, like a balanced plank. (v274) That is only the plank finding its balance, never a push: with anything at it (resting on it, or in the way under the side coming down)
         it stays as it is. It used to swing level right through a big ball at rest under one side, and screens then drew that ball pressed into the ground */
      if (s.idle > 0.35 && Math.abs(s.ang) > 0.002) { if (seeTouch(w, s)) { s.idle = 0; if (s.ret) { s.av = 0; s.ret = false; } } else { s.av += -s.ang * SEE_BAL * dt; s.av *= Math.max(0, 1 - 2.2 * dt); s.ret = true; } } else s.ret = false;
      s.av *= Math.max(0, 1 - 0.6 * dt); s.ang += s.av * dt; seeLimit(s); }
  }
  function seeBody(b, w, wt) {   // the player (or a round toy) against every nearby plank
    let on = false;
    for (let i = 0; i < w.see.length; i++) {
      const s = w.see[i]; if (Math.abs(s.cx - b.x) > s.hl + 40 || Math.abs(s.cy - b.y) > s.hl + 60) continue;
      b.noTq = !!b.bot && s.ownT > 0;   // (a bot does not tip a plank a player's device is turning right now)
      if (seeHit(s, b, b.r || R, wt / 60)) {
        on = true; b.onSee = s; if (w.follow && !w.srvOnly && b.r === undefined && !b.ghost && !b.remote) s.mineT = 0.6;
        const sl = Math.sin(s.ang);
        if (b.r === undefined) b.flat = Math.abs(sl) <= 0.06;   // on a tilted plank you slide; on a level one you grip
        if (b.r === undefined) { b.ground = true; b.gType = 1; }
      }
    }
    return on;
  }
  function seeGuard(w, o, half) {   // whatever was on top of a plank can never end up underneath it: if it did get through (a fast fall, a plank swinging up into it), put it back on top
    for (let i = 0; i < w.see.length; i++) {
      const s = w.see[i], rx = o.x - s.cx, ry = o.y - s.cy;
      if (Math.abs(rx) > s.hl + 80 || Math.abs(ry) > s.hl + 120) { if (o.sg === i) o.sg = -1; continue; }
      const c = Math.cos(s.ang), sn = Math.sin(s.ang), along = rx * c + ry * sn, nrm = rx * sn - ry * c;
      const pa = o.sgA; o.sgA = along;
      if (Math.abs(along) > s.hl + 4) { if (o.sg === i) o.sg = -1; continue; }
      if (nrm >= 0) { o.sg = i; continue; }
      if (o.sg === i && (pa === undefined || Math.abs(pa) > s.hl - 6 || Math.abs(along) > s.hl - 6)) { o.sg = -1; continue; }   // (it went round the end of the plank, not through it: it really is underneath now)
      if (o.sg === i && nrm > -(half + SEE_TH + 50)) {
        const need = half + SEE_TH - nrm; o.x += sn * need; o.y -= c * need;
        const vn = o.vx * sn - o.vy * c; if (vn < 0) { o.vx -= vn * sn; o.vy += vn * c; }
      }
    }
  }
  /* ---------- buttons, pressure plates and doors ---------- */
  const BTN_T = 60;   // seconds a red button keeps its gates open
  // a built gate is [column, top row, height, trigger column, trigger row]. Its height with 100 added means its trigger is a red button (one tile) instead of a floor plate (two tiles)
  const gateH = q => (q[2] | 0) % 100, gateBtn = q => (q[2] | 0) >= 100, gateOkH = h => (h >= 2 && h <= 8) || (h >= 102 && h <= 108);
  const gateRec = q => q.length >= 7 && gateBtn(q) ? q.slice(0, 7) : q.slice(0, 5);   /* (v266: a gate record: 5 numbers, or 7 for a gate with two buttons) */
  function addBuiltGate(w, q) {   // a built gate (shut) and its trigger, the same on the server and every device
    const id = w.doors.length, d = { id, uid: hash32('g' + q.slice(0, 5).join(',')), x: q[0], y: q[1], w: 1, h: gateH(q), open: false, latched: false };
    w.doors.push(d); setDoorTiles(w, d, false);
    const t = gateBtn(q) ? { x: q[3], y: q[4], to: [id], on: false } : { x: q[3], y: q[4], w: 2, to: [id], on: false };
    (gateBtn(q) ? w.btns : w.plates).push(t);
    if (gateBtn(q) && q.length >= 7 && Number.isFinite(q[5]) && Number.isFinite(q[6])) w.btns.push({ x: q[5], y: q[6], to: [id], on: false });   /* (v266: a two-button gate: a second button, either opens it) */
    return { d, t };
  }
  function doorBlocked(w, d, bs) {
    const x0 = d.x * TS, x1 = (d.x + d.w) * TS, y0 = (d.y + 1) * TS, y1 = (d.y + d.h) * TS;   // (the beam above is always solid, so only the gap below it can be blocked)
    const L = bs ? (Array.isArray(bs) ? bs : [bs]) : [];
    for (let k = 0; k < L.length; k++) { const b = L[k]; if (b && b.x + R > x0 && b.x - R < x1 && b.y + R > y0 && b.y - R < y1) return true; }
    for (let i = 0; i < w.dyn.length; i++) { const o = w.dyn[i]; if (o.burn > 0) continue; const e = o.r || o.hw; if (o.x + e > x0 && o.x - e < x1 && o.y + e > y0 && o.y - e < y1) return true; }
    return false;
  }
  function doorShut(w, d, bs) {   // a gate always shuts when it should: whatever is under it (a crate, a ball, a player) is pushed out to the nearer open side first, so nothing can ever hold one open
    const x0 = d.x * TS, x1 = (d.x + d.w) * TS, y0 = (d.y + 1) * TS, y1 = (d.y + d.h) * TS, cx = (x0 + x1) / 2;
    const sideOk = (sx, y) => { const tx = Math.floor(sx / TS), ty = Math.floor(y / TS); return !BSOLID(tile(w, tx, ty)); };
    let seed = 1; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const out = (o, e, heavy) => { seed = (hash32('g' + (d.uid || d.id || 0) + ':' + (o.uid !== undefined ? o.uid : 'p')) >>> 0) || 1;   // (the same 'random' on every device: it comes from the gate and the thing itself, never from a clock, so the server and your screen throw it the same way)
      let dir = o.x < cx ? -1 : 1; if (rnd() < 0.18 && o.uid !== undefined) dir = -dir; if (!sideOk(dir < 0 ? x0 - e - 2 : x1 + e + 2, o.y)) dir = -dir;   // (now and then a crate or ball goes out the other side: a slam is not tidy. A player always goes out on the side they are on, never through it)
      o.x = dir < 0 ? x0 - e - 1 : x1 + e + 1; const k = heavy ? 0.55 : 1;
      o.vx = dir * (140 + rnd() * 230) * k; o.vy = Math.min(o.vy || 0, 0) - (90 + rnd() * 260) * k; if (o.av !== undefined) o.av = (rnd() - 0.5) * 14 * k; };
    const L = bs ? (Array.isArray(bs) ? bs : [bs]) : [];
    for (let k = 0; k < L.length; k++) { const b = L[k]; if (b && !b.ghost && b.x + R > x0 && b.x - R < x1 && b.y + R > y0 && b.y - R < y1) out(b, R, true); }
    for (let i = 0; i < w.dyn.length; i++) { const o = w.dyn[i]; if (o.burn > 0) continue; const e = o.r || Math.max(o.hw, o.hh || o.hw);
      if (o.x + e > x0 && o.x - e < x1 && o.y + e > y0 && o.y - e < y1) { out(o, e, (o.m || 1) > 2); o.nap = false; o.st = 0; o.sleep = false; } }
    if (w.ev) w.ev.push({ k: 'slam', x: cx, y: y1 });
    setDoorTiles(w, d, false);
  }
  // bs: a player body, or a list of them (the server passes everybody in the world). In follow mode (a device that is shown the server's world) a gate may only be opened here at once;
  // shutting it is up to the server. dt (optional): with w.closeDelay, a gate waits that long after the last thing left its trigger before it shuts.
  let colSrc = null, colLen = -1, colMap = null, colStep = -1;
  function nearCol(L, mx) {   // only what is within a few columns of a plate is looked at (the same things as before, found without going through everything)
    if (L !== colSrc || L.length !== colLen || colStep !== dynTick) { colSrc = L; colLen = L.length; colStep = dynTick; colMap = new Map(); for (const o of L) { const k = Math.floor(o.x / 300); let a = colMap.get(k); if (!a) colMap.set(k, a = []); a.push(o); } }
    const k = Math.floor(mx / 300), out = []; for (let c = k - 2; c <= k + 2; c++) { const a = colMap.get(c); if (a) for (const o of a) out.push(o); } return out;
  }
  function btnPop(w, q, list) {   // a red button springs back up under whatever was left on it: a crate or two (or a big one) go flying a little; a heavy pile only lifts, settles, and presses it again
    let wt = 0; for (const o of list) wt += (o.m || 1) >= 3 ? 1.5 : (o.m || 1) > 1.2 ? 1.2 : 1;
    let seed = (hash32('b' + q.x + ',' + q.y + ':' + (w.tick | 0)) >>> 0) || 1; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const light = wt <= 3.01, f = light ? 1 / Math.sqrt(Math.max(1, wt)) : 0.35;
    for (const o of list) { o.vy = -(light ? 260 + rnd() * 200 : 110 + rnd() * 40) * f; o.vx = (o.vx || 0) + (rnd() - 0.5) * (light ? 220 : 40) * f; if (o.av !== undefined && o.ii) o.av = (rnd() - 0.5) * 10 * f; o.nap = false; o.st = 0; o.sleep = false; }
    w.ev.push({ k: 'pop', x: (q.x + 0.5) * TS, y: q.y * TS, n: list.length });
  }
  function noneNear(w, cx, cy, r) {   // on the server: nothing it is looking at can be anywhere near here (it only looks at things within 420 of a player), so there is nothing to search for
    const f = w.cand && w.focus; if (!f || !Array.isArray(f)) return false;
    for (let i = 0; i < f.length; i++) if (Math.abs(f[i].x - cx) < r && Math.abs(f[i].y - cy) < r) return false;
    return true;
  }
  const swept = (b, x0, x1, fy) => b.sx !== undefined && Math.abs(b.sx - b.x) < 400 && Math.min(b.sx, b.x) < x1 && Math.max(b.sx, b.x) > x0 && b.y + R >= fy - 8 && b.y + R <= fy + 6 && b.sy + R >= fy - 8 && b.sy + R <= fy + 6;   // (sx, sy: where a player was when the switches were last looked at. Rolling fast along the ground right over a plate or a button between two looks still presses it)
  function stepSwitches(w, bs, dt) {
    const L = bs ? (Array.isArray(bs) ? bs : [bs]) : [];
    for (let i = 0; i < w.doors.length; i++) w.doors[i].latched = false;
    for (let i = 0; i < w.btns.length; i++) {   // a red button holds its gates open for BTN_T seconds after it was last stood on, then pops back up
      const q = w.btns[i], x0 = q.x * TS - R, x1 = (q.x + 1) * TS + R, fy = q.y * TS; let hit = false;
      for (let k = 0; k < L.length && !hit; k++) { const b = L[k]; if (b && !b.ghost && (b.x > x0 && b.x < x1 && b.y + R >= fy - 8 && b.y + R <= fy + 6 || swept(b, x0, x1, fy))) hit = true; }
      let on = null;   // (what rests on it: crates, balls and springs press it too, once it is up again)
      const looked = !w.follow && !noneNear(w, (x0 + x1) / 2, fy, 700);
      if (looked) { const DL0 = w.cand || w.dyn, DL = DL0.length > 48 ? nearCol(DL0, (x0 + x1) / 2) : DL0;
        for (let j = 0; j < DL.length; j++) { const o = DL[j]; if (o.burn > 0 || Math.abs(o.x - (x0 + x1) / 2) > 200) continue; const bot = o.y + (o.r || o.hh); if (o.x > x0 + R - 4 && o.x < x1 - R + 4 && bot >= fy - 10 && bot <= fy + 6) (on || (on = [])).push(o); } }
      if (q._was && !q.on && !(q.cool > 0)) q.cool = 1.5;   // (it has just popped back up: it cannot be pressed again for a moment)
      if (q.on) {   // pressed: it counts all the way down, whoever stands on it. Nobody can keep winding it up
        q.left = (q.left === undefined ? BTN_T : q.left) - (dt || 0);
        if (looked) q.held = !!on;   /* (v290: something rests on it, as far as anybody has looked) */
        if (q.left <= 0) { q.left = 0; if (!w.follow) { if (on || hit || (q.held && !looked)) /* (v306: a player sitting on it keeps it down too, like a crate) */ { q.left = BTN_T; q.pT = Date.now(); q.rf = ((q.rf || 0) + 1) % 1000; }   /* (v290: a crate, ball or spring left on it keeps it down: its minute starts again. It used to pop up and throw the thing off) */ else { q.on = false; q.cool = 1.5; w.ev.push({ k: 'btnup', x: (q.x + 0.5) * TS, y: fy }); } } }   // (in the shared world the server says when it is up again)
      } else if (q.cool > 0) q.cool -= (dt || 0);
      else if (hit || on) { q.on = true; q.t = 1; q.pT = Date.now(); q.left = BTN_T; q.rf = ((q.rf || 0) + 1) % 1000; w.ev.push({ k: 'btn', x: (q.x + 0.5) * TS, y: fy }); }
      q._was = q.on;
      if (q.on) for (const di of q.to) if (w.doors[di]) w.doors[di].latched = true;
    }
    const want = w.doors.map(d => d.latched);
    for (let i = 0; i < w.plates.length; i++) {
      const q = w.plates[i], x0 = q.x * TS, x1 = (q.x + q.w) * TS, fy = q.y * TS; let on = !!(w.follow && q.srvOn), dynOn = false;
      for (let k = 0; k < L.length && !on; k++) { const b = L[k]; if (b && !b.ghost && b.ground && (b.x > x0 && b.x < x1 && b.y + R >= fy - 8 && b.y + R <= fy + 6 || swept(b, x0, x1, fy))) on = true; }
      const DL0 = w.follow || noneNear(w, (x0 + x1) / 2, fy, 800) ? NONE : w.cand || w.dyn, DL = DL0.length > 48 ? nearCol(DL0, (x0 + x1) / 2) : DL0;   // (on the server: only the things near a player. In the shared world the crates on it are the server's to judge: here only your own ball is looked at, so a crate seen a little differently never makes it flicker)
      for (let j = 0; j < DL.length && !on; j++) {
        const o = DL[j]; if (o.burn > 0 || Math.abs(o.x - (x0 + x1) / 2) > 300) continue;
        const bot = o.y + (o.r || o.hh), m = q.on ? 4 : 0;   // (a little more room to stay pressed than to get pressed: something resting right at the edge never flickers it)
        if (o.x > x0 - m && o.x < x1 + m && bot >= fy - 8 - m && bot <= fy + 6 + m) { on = true; dynOn = true; }
      }
      if (w.cand && w.focus && !w.follow) {   // (the server only looks at the things near a player: a plate nobody is near keeps what was last seen resting on it, so the gate stays open when everybody walks away from the crates holding it down)
        let seen = false; const cx = (x0 + x1) / 2; for (let k = 0; k < w.focus.length && !seen; k++) if (Math.abs(w.focus[k].x - cx) < 360 && Math.abs(w.focus[k].y - fy) < 360) seen = true;
        if (seen) q.dynOn = dynOn; else if (q.dynOn) on = true;
      }
      if (on !== q.on) { q.on = on; w.ev.push({ k: 'plate', on, x: (q.x + q.w / 2) * TS, y: fy }); }
      if (on) for (const di of q.to) want[di] = true;
    }
    for (let i = 0; i < w.doors.length; i++) {
      const d = w.doors[i];
      if (want[i]) d.offT = 0; else d.offT = (d.offT || 0) + (dt || 0);
      if (want[i] && !d.open && !(w.follow && d.noPred > Date.now())) { setDoorTiles(w, d, true); d.predT = Date.now(); w.ev.push({ k: 'door', open: true, x: (d.x + d.w / 2) * TS, y: (d.y + d.h / 2) * TS, h: d.h }); }
      else if (!want[i] && d.open && !w.follow && !(w.closeDelay && d.offT < w.closeDelay)) { doorShut(w, d, L); w.ev.push({ k: 'door', open: false, x: (d.x + d.w / 2) * TS, y: (d.y + d.h / 2) * TS, h: d.h }); }
    }
  }


  /* ---------- crates, balls and springs: real rigid-body physics ----------
     Every crate is a box that can lie at any angle and every ball rolls. Contacts push with impulses and grip with friction
     (so what sits on a crate rides along with it unless it is yanked out from under), weight adds up through a pile, and
     nothing is ever turned to face a particular way: a crate rests on whatever face, edge or slope it comes to rest on. */
  const PLAYER_WT = 240;   // (on a teeter-totter you weigh as much as four small crates)
  const SPEC = 24, BSPEC = 1.5; let SPECX = BSPEC;   // (how far ahead a plank looks for what it is about to hit)
  const SLOP = 0.6, BAUM = 0.3, VEL_IT = 10, POS_IT = 4, PM = 4, PM_PUSH = 4, F_PUSH = 9000;   // PM: how heavy your ball is when it pushes things (a crate weighs 1, a big crate 4)
  const LIN_SLEEP = 8, ANG_SLEEP = 0.1, SLEEP_T = 0.5, MAXSPD = 1400, MAXAV = 28;
  const PILE_N = 24, PILE_T0 = 1.6, PILE_T1 = 0.9, PILE_PEN = 6, PILEC = new Map(), NEARM = new Set();   /* (v269: see the end of stepDyn: pieces of a big pile go to rest one by one) */
  const CALM_T = 3;   // (v257: a pile reopened after a restart, or a jumbled one, could keep one piece forever just over the line for still (a corner nudge, a ball creeping a hair), and the whole pile stayed awake with it: on the server, tens of things worked out every moment for nothing. Nearly still (under twice the line) for 3 seconds counts as still)
  const SK_PX = 1, SK_NX = 2, SK_PY = 4, SK_NY = 8;   // tile faces that are hidden by a neighbouring solid tile (never pushed out through those)
  function shapeOf(d) { const c = Math.cos(d.rot || 0), s = Math.sin(d.rot || 0); return { x: d.x, y: d.y, hw: d.hw, hh: d.hh, c, s, ex: Math.abs(c) * d.hw + Math.abs(s) * d.hh, ey: Math.abs(s) * d.hw + Math.abs(c) * d.hh }; }
  function clipSeg(vIn, nx, ny, off, ce) {
    const out = [], a = vIn[0], b = vIn[1];
    const d0 = nx * a[0] + ny * a[1] - off, d1 = nx * b[0] + ny * b[1] - off;
    if (d0 <= 0) out.push(a);
    if (d1 <= 0) out.push(b);
    if (d0 * d1 < 0) {
      const t = d0 / (d0 - d1); let fp;
      if (d0 > 0) { fp = a[2].slice(); fp[0] = ce; fp[2] = 0; } else { fp = b[2].slice(); fp[1] = ce; fp[3] = 0; }
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), fp]);
    }
    return out;
  }
  function incEdge(B, nx, ny) {   // the edge of box B that faces most against the normal
    const lx = -(B.c * nx + B.s * ny), ly = -(-B.s * nx + B.c * ny), hx = B.hw, hy = B.hh;
    let v;
    if (Math.abs(lx) > Math.abs(ly)) v = lx >= 0 ? [[hx, -hy, [0, 0, 3, 4]], [hx, hy, [0, 0, 4, 1]]] : [[-hx, hy, [0, 0, 1, 2]], [-hx, -hy, [0, 0, 2, 3]]];
    else v = ly >= 0 ? [[hx, hy, [0, 0, 4, 1]], [-hx, hy, [0, 0, 1, 2]]] : [[-hx, -hy, [0, 0, 2, 3]], [hx, -hy, [0, 0, 3, 4]]];
    for (const q of v) { const x = q[0], y = q[1]; q[0] = B.x + B.c * x - B.s * y; q[1] = B.y + B.s * x + B.c * y; }
    return v;
  }
  // box A against box B (both {x,y,hw,hh,c,s}); contacts go into out as [x, y, separation, nx, ny, feature], the normal pointing from A to B
  function obbHit(A, B, skip, out) {
    const dpx = B.x - A.x, dpy = B.y - A.y;
    const dAx = A.c * dpx + A.s * dpy, dAy = -A.s * dpx + A.c * dpy, dBx = B.c * dpx + B.s * dpy, dBy = -B.s * dpx + B.c * dpy;
    const c11 = A.c * B.c + A.s * B.s, c21 = -A.s * B.c + A.c * B.s, c12 = -A.c * B.s + A.s * B.c, c22 = A.s * B.s + A.c * B.c;
    const a11 = Math.abs(c11), a12 = Math.abs(c12), a21 = Math.abs(c21), a22 = Math.abs(c22);
    const fAx = Math.abs(dAx) - A.hw - (a11 * B.hw + a12 * B.hh), fAy = Math.abs(dAy) - A.hh - (a21 * B.hw + a22 * B.hh);
    if (fAx > 0 || fAy > 0) return;
    const fBx = Math.abs(dBx) - (a11 * A.hw + a21 * A.hh) - B.hw, fBy = Math.abs(dBy) - (a12 * A.hw + a22 * A.hh) - B.hh;
    if (fBx > 0 || fBy > 0) return;
    const hid = (nx, ny) => skip && (((skip & SK_PX) && nx > 0.71) || ((skip & SK_NX) && nx < -0.71) || ((skip & SK_PY) && ny > 0.71) || ((skip & SK_NY) && ny < -0.71));
    let axis = -1, sep = -1e9, nx = 0, ny = 0;
    const tryAx = (ax, f, x, y, h) => { if (hid(x, y)) return; if (axis < 0 || f > 0.95 * sep + 0.01 * h) { axis = ax; sep = f; nx = x; ny = y; } };
    tryAx(0, fAx, dAx > 0 ? A.c : -A.c, dAx > 0 ? A.s : -A.s, A.hw);
    tryAx(1, fAy, dAy > 0 ? -A.s : A.s, dAy > 0 ? A.c : -A.c, A.hh);
    tryAx(2, fBx, dBx > 0 ? B.c : -B.c, dBx > 0 ? B.s : -B.s, B.hw);
    tryAx(3, fBy, dBy > 0 ? -B.s : B.s, dBy > 0 ? B.c : -B.c, B.hh);
    if (axis < 0) return;
    let fnx, fny, front, snx, sny, negS, posS, negE, posE, inc;
    if (axis === 0) { fnx = nx; fny = ny; front = A.x * fnx + A.y * fny + A.hw; snx = -A.s; sny = A.c; const sd = A.x * snx + A.y * sny; negS = -sd + A.hh; posS = sd + A.hh; negE = 3; posE = 1; inc = incEdge(B, fnx, fny); }
    else if (axis === 1) { fnx = nx; fny = ny; front = A.x * fnx + A.y * fny + A.hh; snx = A.c; sny = A.s; const sd = A.x * snx + A.y * sny; negS = -sd + A.hw; posS = sd + A.hw; negE = 2; posE = 4; inc = incEdge(B, fnx, fny); }
    else if (axis === 2) { fnx = -nx; fny = -ny; front = B.x * fnx + B.y * fny + B.hw; snx = -B.s; sny = B.c; const sd = B.x * snx + B.y * sny; negS = -sd + B.hh; posS = sd + B.hh; negE = 3; posE = 1; inc = incEdge(A, fnx, fny); }
    else { fnx = -nx; fny = -ny; front = B.x * fnx + B.y * fny + B.hh; snx = B.c; sny = B.s; const sd = B.x * snx + B.y * sny; negS = -sd + B.hw; posS = sd + B.hw; negE = 2; posE = 4; inc = incEdge(A, fnx, fny); }
    let cp = clipSeg(inc, -snx, -sny, negS, negE); if (cp.length < 2) return;
    cp = clipSeg(cp, snx, sny, posS, posE); if (cp.length < 2) return;
    for (let i = 0; i < 2; i++) {
      const v = cp[i], s2 = fnx * v[0] + fny * v[1] - front;
      if (s2 > 0) continue;
      let fp = v[2]; if (axis >= 2) fp = [fp[2], fp[3], fp[0], fp[1]];
      out.push([v[0] - s2 * fnx, v[1] - s2 * fny, s2, nx, ny, fp[0] | (fp[1] << 3) | (fp[2] << 6) | (fp[3] << 9)]);
    }
  }
  function circBox(B, cx, cy, r) {   // a circle against a box: [x, y, separation, nx, ny] with the normal from the box to the circle, or null
    const rx = cx - B.x, ry = cy - B.y, lx = B.c * rx + B.s * ry, ly = -B.s * rx + B.c * ry;
    const qx = clamp(lx, -B.hw, B.hw), qy = clamp(ly, -B.hh, B.hh);
    let nlx, nly, sep, px, py;
    if (qx !== lx || qy !== ly) {
      const dx = lx - qx, dy = ly - qy, d2 = dx * dx + dy * dy; if (d2 >= r * r) return null;
      const d = Math.sqrt(d2); nlx = dx / d; nly = dy / d; sep = d - r; px = qx; py = qy;
    } else {   // the centre is inside: out through the nearest face
      const ox = B.hw - Math.abs(lx), oy = B.hh - Math.abs(ly);
      if (ox < oy) { nlx = lx < 0 ? -1 : 1; nly = 0; sep = -ox - r; px = nlx * B.hw; py = ly; }
      else { nlx = 0; nly = ly < 0 ? -1 : 1; sep = -oy - r; px = lx; py = nly * B.hh; }
    }
    return [B.x + B.c * px - B.s * py, B.y + B.s * px + B.c * py, sep, B.c * nlx - B.s * nly, B.s * nlx + B.c * nly];
  }
  function circTile(w, tx, ty, cx, cy, r) {   // a circle against one solid tile; inner seams between two tiles are never touched
    const left = tx * TS, top = ty * TS, qx = clamp(cx, left, left + TS), qy = clamp(cy, top, top + TS), dx = cx - qx, dy = cy - qy, d2 = dx * dx + dy * dy;
    if (d2 >= r * r) return null;
    if (d2 > 0) {
      if (dx !== 0 && dy !== 0) { const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1; if (isSol(tile(w, tx + sx, ty)) || isSol(tile(w, tx, ty + sy))) return null; }
      else if (dx === 0 && isSol(tile(w, tx, ty + (dy > 0 ? 1 : -1)))) return null;
      else if (dy === 0 && isSol(tile(w, tx + (dx > 0 ? 1 : -1), ty))) return null;
      const d = Math.sqrt(d2); return [qx, qy, d - r, dx / d, dy / d];
    }
    let best = null;   // the centre is inside the tile: out through the nearest open face
    const faces = [[0, -1, cy - top, cx, top, tile(w, tx, ty - 1)], [0, 1, top + TS - cy, cx, top + TS, tile(w, tx, ty + 1)], [-1, 0, cx - left, left, cy, tile(w, tx - 1, ty)], [1, 0, left + TS - cx, left + TS, cy, tile(w, tx + 1, ty)]];
    for (const f of faces) if (!isSol(f[5]) && (!best || f[2] < best[2])) best = f;
    if (!best) return null;
    return [best[3], best[4], -best[2] - r, best[0], best[1]];
  }
  const CT = []; let nCT = 0, wTick = 0;
  function addC(a, b, h, key) {
    let c = CT[nCT]; if (!c) c = CT[nCT] = {};
    nCT++;
    c.a = a; c.b = b; c.px = h[0]; c.py = h[1]; c.sep = h[2]; c.nx = h[3]; c.ny = h[4]; c.key = key;
    c.kvx = 0; c.kvy = 0; c.pl = null; c.rp = null; c.ep = null; c.pp = false; c.u = 0; c.mu = 0.5; c.mk = 0; c.e = 0; c.eT = 1e9; c.eCap = 1e9; c.eMin = 0; c.Pn = 0; c.Pt = 0; c.Pb = 0;
    return c;
  }
  const isBall = d => d.k === 'o';
  function matPair(c, a, b) {   // what two touching things are like together
    const ba = isBall(a), bb = isBall(b);
    if (ba || bb) { c.mu = (a.kind === 4 || b.kind === 4) ? 0.12 : 0.35; c.e = 0.15; c.eT = 160; if (a.sb >= 0 || b.sb >= 0) { c.e = 0.55; c.eT = 70; } }   // (the soccer ball bounces off things well)
    else c.mu = 0.6;
  }
  function matTile(c, d, t) {
    const ice = t === 3;
    if (isBall(d)) { c.mu = ice ? 0.02 : 0.7; c.e = 0.3; c.eT = 250; if (d.sb >= 0) { c.mu = ice ? 0.02 : 0.45; c.e = 0.72; c.eT = 60; } }   // (v238: the soccer ball is a bouncy one)   // (springs only throw players: a crate or ball just sits on one like on the ground)
    else { c.mu = ice ? 0.015 : Math.abs(c.nx) > 0.7 ? 0.8 : 0.55; c.mk = ice ? 0.015 : 0.25; { const h = Math.PI / 2, q = (((d.rot || 0) % h) + h) % h; if (Math.min(q, h - q) > 0.35) c.mk = 0; }   /* (only a crate sliding flat on a face glides; one standing on an edge or corner keeps its grip, so it stays leaning) */ if (t === 6) { c.e = d.hw > 20 ? 0.5 : 0.68; c.eT = 130; c.eCap = BOUNCE * 0.85; c.eMin = 160; } }
  }
  function tileContacts(w, d, sh) {
    const ex = d.r || sh.ex, ey = d.r || sh.ey;
    const tx0 = Math.floor((d.x - ex - 1) / TS), tx1 = Math.floor((d.x + ex + 1) / TS), ty0 = Math.floor((d.y - ey - 1) / TS), ty1 = Math.floor((d.y + ey + 1) / TS);
    let lava = false;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const t = tile(w, tx, ty);
      if (t === 2) { if (isBall(d)) { const h = circTile(w, tx, ty, d.x, d.y, d.r - 3); if (h && h[2] < 0) lava = true; } else if (d.x > tx * TS - 2 && d.x < tx * TS + TS + 2 && d.y + ey - 5 > ty * TS && d.y < ty * TS + TS) lava = true; continue; }
      if (!isSol(t)) continue;
      const key = 35184372088832 + (ty * 8192 + tx) * 4096;   // (each touch has a number of its own: what it is against, and which corner or edge. v312: 8192 a row, as a world is up to about 5,500 blocks wide; at most about 6e10 over 2^45, clear of the pairs' numbers below it)
      if (isBall(d)) { const h = circTile(w, tx, ty, d.x, d.y, d.r); if (h) matTile(addC(null, d, h, key), d, t); continue; }
      const skip = (isSol(tile(w, tx + 1, ty)) ? SK_PX : 0) | (isSol(tile(w, tx - 1, ty)) ? SK_NX : 0) | (isSol(tile(w, tx, ty + 1)) ? SK_PY : 0) | (isSol(tile(w, tx, ty - 1)) ? SK_NY : 0);
      const out = []; obbHit({ x: (tx + 0.5) * TS, y: (ty + 0.5) * TS, hw: TS / 2, hh: TS / 2, c: 1, s: 0 }, sh, skip, out);
      for (const h of out) matTile(addC(null, d, h, key + h[5]), d, t);
    }
    return lava;
  }
  function pairContacts(a, b, sa, sb, dynB, w) {   // a is always moved by these contacts; b only if dynB (otherwise it is held where it is)
    const A = dynB ? a : b, B = dynB ? b : a, SA = dynB ? sa : sb, SB = dynB ? sb : sa;   // (a thing that is held still is always the first of the two)
    if (isBall(A) && isBall(B)) {   // (two balls: the commonest by far, worked out without making anything new)
      const dx = B.x - A.x, dy = B.y - A.y, d2 = dx * dx + dy * dy, rr = A.r + B.r, rs = rr + SPECX; if (d2 >= rs * rs) return 0;   // (balls are looked at a hair before they touch, so a pile of them rests still instead of trembling between touching and not)
      const d = Math.sqrt(d2) || 0.001, nx = d2 ? dx / d : 0, ny = d2 ? dy / d : -1; const h = PCO; h[0] = A.x + nx * A.r; h[1] = A.y + ny * A.r; h[2] = d - rr; h[3] = nx; h[4] = ny; h[5] = 0;
      const c = addC(dynB ? A : null, B, h, (A.uid >>> 0) * 4096); matPair(c, A, B); if (!dynB) { const rx = h[0] - A.x, ry = h[1] - A.y; c.kvx = (A.vx || 0) - (A.av || 0) * ry; c.kvy = (A.vy || 0) + (A.av || 0) * rx; }
      return 1;
    }
    const out = [];
    if (!isBall(A) && !isBall(B)) obbHit(SA, SB, 0, out); else if (isBall(B)) { const h = circBox(SA, B.x, B.y, B.r + SPECX); if (h) out.push([h[0], h[1], h[2] + SPECX, h[3], h[4], 0]); }
    else { const h = circBox(SB, A.x, A.y, A.r + SPECX); if (h) { const sp = h[2] + SPECX; out.push([h[0] + h[3] * sp, h[1] + h[4] * sp, sp, -h[3], -h[4], 0]); } }
    for (const h of out) { const c = addC(dynB ? A : null, B, h, (A.uid >>> 0) * 4096 + h[5]); matPair(c, A, B); if (!dynB) { const rx = h[0] - A.x, ry = h[1] - A.y; c.kvx = (A.vx || 0) - (A.av || 0) * ry; c.kvy = (A.vy || 0) + (A.av || 0) * rx; } }
    return out.length;
  }
  const SEE_B = 400, seeNearL = [];
  function seeNear(w, x, rad) {   // the teeter-totters whose middle is within rad (plus the longest plank) of x, in the order of the list: a few instead of all of them
    let ix = w._seeIx;
    if (!ix || ix.n !== w.see.length) { ix = w._seeIx = { n: w.see.length, m: new Map(), hl: 0 }; for (let i = 0; i < w.see.length; i++) { const s = w.see[i]; if (s.cx < -1e5) continue; ix.hl = Math.max(ix.hl, s.hl); const k = Math.floor(s.cx / SEE_B); let a = ix.m.get(k); if (!a) ix.m.set(k, a = []); a.push(i); } }
    seeNearL.length = 0; const R0 = rad + ix.hl, k0 = Math.floor((x - R0) / SEE_B), k1 = Math.floor((x + R0) / SEE_B);
    for (let k = k0; k <= k1; k++) { const a = ix.m.get(k); if (a) for (let j = 0; j < a.length; j++) seeNearL.push(a[j]); }
    if (k1 > k0 && seeNearL.length > 1) seeNearL.sort((a, b) => a - b);
    return seeNearL;
  }
  function plankContacts(w, d, sh) {
    let n = 0; const near = seeNear(w, d.x, (d.r || Math.max(sh.ex, sh.ey)) + 14);
    for (let ni = 0; ni < near.length; ni++) {
      const i = near[ni], s = w.see[i], ext = d.r || Math.max(sh.ex, sh.ey);
      if (Math.abs(s.cx - d.x) > s.hl + ext + 14 || Math.abs(s.cy - d.y) > s.hl + ext + 14) continue;
      const c = Math.cos(s.ang), sn = Math.sin(s.ang), ux = sn, uy = -c;
      const pa = s._px || (s._px = { x: 0, y: 0, vx: 0, vy: 0, av: 0, _im: 0, _ii: 0, _bx: 0, _by: 0, _bw: 0, uid: s.uid });
      if (pa.t !== dynTick) { pa.t = dynTick; pa.x = s.cx; pa.y = s.cy; pa.av = s.av; pa._ii = s.kin || (Math.abs(s.ang) >= SEE_MAX - 1e-6 && !s.leave) ? 0 : plankI(s); pa._bx = pa._by = pa._bw = 0; pa.s = s; plankUsed.push(pa); }   // (the plank takes part in the pushing like any other thing, turning on its pivot)
      const add = (h, key, u) => { const q = addC(pa, d, h, key); q.pl = s; q.u = clamp(u, -s.hl, s.hl); q.mu = 0.7; n++; };
      const vs = isBall(d) ? [[d.x, d.y, d.r]] : [[sh.x + sh.c * sh.hw - sh.s * sh.hh, sh.y + sh.s * sh.hw + sh.c * sh.hh, 0], [sh.x - sh.c * sh.hw - sh.s * sh.hh, sh.y - sh.s * sh.hw + sh.c * sh.hh, 0], [sh.x + sh.c * sh.hw + sh.s * sh.hh, sh.y + sh.s * sh.hw - sh.c * sh.hh, 0], [sh.x - sh.c * sh.hw + sh.s * sh.hh, sh.y - sh.s * sh.hw - sh.c * sh.hh, 0]];
      const sd = (d.x - s.cx) * ux + (d.y - s.cy) * uy < 0 ? -1 : 1, sux = ux * sd, suy = uy * sd;   // (the side it is on: the plank is solid from above and from below)
      for (let k = 0; k < vs.length; k++) {
        const vx = vs[k][0], vy = vs[k][1], r = vs[k][2], u = clamp((vx - s.cx) * c + (vy - s.cy) * sn, -s.hl, s.hl), qx = s.cx + u * c, qy = s.cy + u * sn;
        const dx = vx - qx, dy = vy - qy, dd = Math.sqrt(dx * dx + dy * dy), m = r + SEE_TH;
        if (r === 0 && dx * sux + dy * suy < 0 && Math.abs((vx - s.cx) * c + (vy - s.cy) * sn) < s.hl) { add([vx, vy, -(dd + m), sux, suy], 70368744177664 + i * 64 + 32 + k, u); continue; }   // (a corner that has got through to the far side: the crate and the plank are pushed apart, back to the side it is mostly on, so nothing ever stays stuck in it)
        if (dd >= m + SPEC) continue;   // (looked at a little before it touches, so a plank swinging fast can never pass through what is under or on it)
        const nx = dd > 0.0001 ? dx / dd : sux, ny = dd > 0.0001 ? dy / dd : suy;
        if (nx * sux + ny * suy < 0.3) continue;
        add([qx + nx * SEE_TH, qy + ny * SEE_TH, dd - m, nx, ny], 70368744177664 + i * 64 + k, u);
      }
      if (!isBall(d)) for (let k = 0; k < 2; k++) {   // the plank's ends poking into the side or bottom of a crate
        const e = k ? 1 : -1, qx = s.cx + e * s.hl * c, qy = s.cy + e * s.hl * sn, h = circBox(sh, qx, qy, SEE_TH + SPEC);
        if (!h || -h[4] * suy - h[3] * sux < 0.3) continue;
        add([h[0] + h[3] * h[2], h[1] + h[4] * h[2], h[2] + SPEC, -h[3], -h[4]], 70368744177664 + i * 64 + 48 + k, e * s.hl);
      }
    }
    return n;
  }
  let plankUsed = [];
  const plankMoving = (w, d) => w.see.some(s => s.moving > 0 && Math.abs(s.cx - d.x) < s.hl + 60 && Math.abs(s.cy - d.y) < s.hl + 60);
  function velAt(o, rx, ry) { return [o.vx - o.av * ry, o.vy + o.av * rx]; }
  function solveContacts(dt) {
    const inv = 1 / dt;
    for (let k = 0; k < nCT; k++) { const b = CT[k].b; if (b._wR !== wTick) { b._wR = wTick; b._wOk = b._wT === wTick - 1 || (b._spr > 1 && b._wT === wTick - b._spr); const t = b._wP; b._wP = b._wN || []; b._wN = t || []; b._wN.length = 0; } }   // (v229: or at its last turn, for something taking turns on a busy server, so a pile taking turns still comes to rest)   (how hard each touch pressed last moment, kept on the thing itself, so the next moment starts from there)
    for (let k = 0; k < nCT; k++) {
      const c = CT[k], a = c.a, b = c.b, ima = a ? a._im : 0, iia = a ? a._ii : 0, imb = b._im, iib = b._ii;
      c.rax = a ? c.px - a.x : 0; c.ray = a ? c.py - a.y : 0; c.rbx = c.px - b.x; c.rby = c.py - b.y;
      const rnA = c.rax * c.ny - c.ray * c.nx, rnB = c.rbx * c.ny - c.rby * c.nx, tx = c.ny, ty = -c.nx, rtA = c.rax * ty - c.ray * tx, rtB = c.rbx * ty - c.rby * tx;
      const kn = ima + imb + iia * rnA * rnA + iib * rnB * rnB, kt = ima + imb + iia * rtA * rtA + iib * rtB * rtB;
      c.mn = kn > 0 ? 1 / kn : 0; c.mt = kt > 0 ? 1 / kt : 0;
      c.bias = BAUM * inv * Math.max(0, -c.sep - SLOP); if (c.pp && c.bias > 300) c.bias = 300; if (c.pp && c.b._ppN > 1) c.bias = 0;   // (caught between two players: neither shoves it through the other)   // (something found inside a player is eased out of them, never flung away: on a slow connection the server can find a player overlapping things they have not really reached)
      const vAx = a ? a.vx - a.av * c.ray : c.kvx, vAy = a ? a.vy + a.av * c.rax : c.kvy, vBx = b.vx - b.av * c.rby, vBy = b.vy + b.av * c.rbx, vn = (vBx - vAx) * c.nx + (vBy - vAy) * c.ny;
      let pr = -1; if (b._wOk) { const wp = b._wP; for (let q = 0; q < wp.length; q += 3) if (wp[q] === c.key) { pr = q; break; } }
      if (c.mk) { const vt0 = (vBx - vAx) * tx + (vBy - vAy) * ty; if (Math.abs(vt0) > 40) c.mu = c.mk; }   // (something already sliding slides on more easily than it takes to get it going: a resting crate grips, a pushed one glides)
      c.vb = 0; if (c.sep > 0) c.vb = -c.sep * inv;   // (not touching yet: it may close the gap this step, but no further)
      else if (c.e > 0 && pr < 0 && vn < -c.eT) { c.vb = Math.min(c.eCap, -c.e * vn); if (c.vb < c.eMin) c.vb = 0; }   // (a bounce is only for a fresh knock, never for things already pressed together)
      if (pr >= 0) { c.Pn = b._wP[pr + 1]; c.Pt = b._wP[pr + 2]; impulse(c, c.Pn * c.nx + c.Pt * tx, c.Pn * c.ny + c.Pt * ty); }
    }
    for (let it = 0; it < VEL_IT; it++) for (let k = 0; k < nCT; k++) {
      const c = CT[k], a = c.a, b = c.b, nx = c.nx, ny = c.ny, tx = ny, ty = -nx;
      let ax = a ? a.vx - a.av * c.ray : c.kvx, ay = a ? a.vy + a.av * c.rax : c.kvy, bx = b.vx - b.av * c.rby, by = b.vy + b.av * c.rbx;
      let dP = c.mn * (-((bx - ax) * nx + (by - ay) * ny) + c.vb); const P0 = c.Pn; c.Pn = P0 + dP > 0 ? P0 + dP : 0; dP = c.Pn - P0;
      if (dP) {
        const Px = dP * nx, Py = dP * ny;
        if (a) { a.vx -= Px * a._im; a.vy -= Py * a._im; a.av -= a._ii * (c.rax * Py - c.ray * Px); ax = a.vx - a.av * c.ray; ay = a.vy + a.av * c.rax; }
        b.vx += Px * b._im; b.vy += Py * b._im; b.av += b._ii * (c.rbx * Py - c.rby * Px); bx = b.vx - b.av * c.rby; by = b.vy + b.av * c.rbx;
      }
      const mx = c.mu * c.Pn; let dT = -c.mt * ((bx - ax) * tx + (by - ay) * ty); const T0 = c.Pt, T1 = T0 + dT; c.Pt = T1 > mx ? mx : T1 < -mx ? -mx : T1; dT = c.Pt - T0;
      if (dT) {
        const Px = dT * tx, Py = dT * ty;
        if (a) { a.vx -= Px * a._im; a.vy -= Py * a._im; a.av -= a._ii * (c.rax * Py - c.ray * Px); }
        b.vx += Px * b._im; b.vy += Py * b._im; b.av += b._ii * (c.rbx * Py - c.rby * Px);
      }
    }
    for (let it = 0; it < POS_IT; it++) for (let k = 0; k < nCT; k++) {   // pushing out of overlaps is done apart from the real speeds, so it never adds bounce or jitter
      const c = CT[k]; if (!(c.bias > 0)) continue;
      const a = c.a, b = c.b;
      const vn = (b._bx - b._bw * c.rby - (a ? a._bx - a._bw * c.ray : 0)) * c.nx + (b._by + b._bw * c.rbx - (a ? a._by + a._bw * c.rax : 0)) * c.ny;
      let dP = c.mn * (-vn + c.bias); const P0 = c.Pb; c.Pb = Math.max(P0 + dP, 0); dP = c.Pb - P0;
      if (!dP) continue;
      const Px = dP * c.nx, Py = dP * c.ny;
      if (a) { a._bx -= Px * a._im; a._by -= Py * a._im; a._bw -= a._ii * (c.rax * Py - c.ray * Px); }
      b._bx += Px * b._im; b._by += Py * b._im; b._bw += b._ii * (c.rbx * Py - c.rby * Px);
    }
    for (let k = 0; k < nCT; k++) { const c = CT[k]; if (c.Pn || c.Pt) { const b = c.b; b._wN.push(c.key, c.Pn, c.Pt); b._wT = wTick; } }
  }
  function impulse(c, Px, Py) {
    const a = c.a, b = c.b;
    if (a) { a.vx -= Px * a._im; a.vy -= Py * a._im; a.av -= a._ii * (c.rax * Py - c.ray * Px); }
    b.vx += Px * b._im; b.vy += Py * b._im; b.av += b._ii * (c.rbx * Py - c.rby * Px);
  }
  /* ---------- rope bridges: tied to the edges of two pieces of dirt, sagging, swinging and giving under whatever is on them ---------- */
  const ROPE_K = 2200, ROPE_C = 10, ROPE_LOAD = 900, ROPE_SEG = 20;
  function ropeQ(q) { let a = q[1], ra = q[2], b = q[3], rb = q[4]; if (a > b) { const t = a; a = b; b = t; const u = ra; ra = rb; rb = u; } return [a, ra, b, rb]; }
  function addRope(w, q) {   // ['rope', column, row, column, row]: the two pieces of dirt it is tied to (their top edges, facing each other)
    const [a, ra, b, rb] = ropeQ(q), ax = (a + 1) * TS, ay = ra * TS, bx = b * TS, by = rb * TS, L = bx - ax; if (L < TS) return null;
    const n = Math.max(2, Math.round(L / ROPE_SEG));
    const r = { ax, ay, bx, by, L, n, sag: Math.min(TS * 0.9, L * 0.05), o: new Float64Array(n + 1), v: new Float64Array(n + 1), ld: new Float64Array(n + 1), lf: new Float64Array(n + 1), uid: hash32('r' + a + ',' + ra + ',' + b + ',' + rb), q: [a, ra, b, rb], gone: false, moving: 0 };
    (w.ropes = w.ropes || []).push(r); return r;
  }
  function ropeRest(r, u) { return r.ay + (r.by - r.ay) * u + r.sag * 4 * u * (1 - u); }   // where it hangs with nothing on it
  function ropeAt(r, x) {   // the walking surface at x: its height, slope, and how fast it is moving there
    const u = clamp((x - r.ax) / r.L, 0, 1), f = u * r.n, i = Math.min(r.n - 1, Math.floor(f)), t = f - i;
    const y0 = ropeRest(r, i / r.n) + r.o[i], y1 = ropeRest(r, (i + 1) / r.n) + r.o[i + 1];
    return { y: y0 + (y1 - y0) * t, s: (y1 - y0) / (r.L / r.n), vy: r.v[i] + (r.v[i + 1] - r.v[i]) * t, i, t };
  }
  function ropeLoad(r, x, wt) { const u = clamp((x - r.ax) / r.L, 0, 1), f = u * r.n, i = Math.min(r.n - 1, Math.floor(f)), t = f - i; r.ld[i] += wt * (1 - t); r.ld[i + 1] += wt * t; }
  function stepRopes(w, dt) {
    if (!w.ropes || !w.ropes.length) return;
    const srv = w.cand && Array.isArray(w.focus) ? w.focus : null;
    for (const r of w.ropes) {
      if (r.gone) continue;
      if (srv) { let near = false; for (let i = 0; i < srv.length && !near; i++) { const q = srv[i]; if (q.x > r.ax - 1600 && q.x < r.bx + 1600 && Math.abs(q.y - r.ay) < 1600) near = true; } if (!near) continue; }   // (on the server: a bridge nobody is anywhere near waits, just as the crates far from everybody do. It catches up long before anyone reaches it)
      if (!r._nb || wTick - r._nbT > 20 || r._nbN !== w.dyn.length) { r._nbT = wTick; r._nbN = w.dyn.length; r._nb = w.dyn.filter(d => d.x > r.ax - 400 && d.x < r.bx + 400 && Math.abs(d.y - (r.ay + r.by) / 2) < Math.abs(r.by - r.ay) / 2 + r.sag + 600); }   /* (v265: only what is near this bridge, looked up a few times a second: it used to look at every thing in the world for every bridge, every moment) */
      for (const d of r._nb) {   // whatever rests on it weighs on it (worked out the same way everywhere, from where things are)
        if (d.burn > 0 || d.gone || d._dyn || d.x < r.ax - 40 || d.x > r.bx + 40) continue;   // (what is moving presses on it through its contacts, see below; what is at rest by where it lies)
        const e = d.r || Math.max(d.hw, d.hh), bot = d.y + (d.r || shapeOf(d).ey), s = ropeAt(r, d.x);
        if (d.x > r.ax && d.x < r.bx && bot > s.y - 6 && bot < s.y + 14 && d.y < s.y && d.vy > -150) ropeLoad(r, d.x, d.m || 1);
      }
      for (let i = 0; i <= r.n; i++) r.lf[i] += (r.ld[i] - r.lf[i]) * Math.min(1, dt * 12);   // (the weight on it, smoothed over a few steps: it settles under what rests on it instead of trembling)
      let mv = 0; const h = dt / 2;
      for (let k = 0; k < 2; k++) for (let i = 1; i < r.n; i++) {
        const acc = ROPE_K * (r.o[i - 1] + r.o[i + 1] - 2 * r.o[i]) + r.lf[i] * ROPE_LOAD - ROPE_C * r.v[i];
        r.v[i] = clamp(r.v[i] + acc * h, -400, 400); r.o[i] = clamp(r.o[i] + r.v[i] * h, -30, 90); mv = Math.max(mv, Math.abs(r.v[i]));
      }
      if (mv < 12) for (let i = 1; i < r.n; i++) r.v[i] *= mv < 4 ? 0.5 : 0.85;   // (small swaying dies away soon, so a bridge with things on it comes to rest)
      r.ld.fill(0); r.moving = mv > 10 ? 0.5 : Math.max(0, r.moving - dt);
    }
  }
  function ropeBody(b, w, wt) {   // the player (or a player's point on the server) on a rope bridge: you stand on it from above, and pass up through it from below
    if (!w.ropes || !w.ropes.length) return false;
    let on = false;
    for (const r of w.ropes) {
      if (r.gone || b.x < r.ax - 2 || b.x > r.bx + 2) continue;
      const s = ropeAt(r, b.x), foot = b.y + R, py = b._ropeY === undefined ? b.y : b._ropeY;
      { const head = b.y - R, ph = py - R, und = s.y + 8;   // (v255: its underside is solid too: jumping up into it you bump your head, and the bridge ripples)
        if (b.y > s.y + 8 && ph >= und - 3 && head < und && b.x > r.ax + 4 && b.x < r.bx - 4) { if (!b.kin) { b.y = und + R; const kick = Math.min(0, b.vy - s.vy); if (kick < 0) { const i = Math.max(1, Math.min(r.n - 1, Math.round((b.x - r.ax) / r.L * r.n))); r.v[i] += kick * 0.35; if (i > 1) r.v[i - 1] += kick * 0.15; if (i < r.n - 1) r.v[i + 1] += kick * 0.15; } if (b.vy < s.vy) b.vy = Math.max(0, s.vy); } continue; } }
      if (foot < s.y - 2 || foot > s.y + 26 || py + R > s.y + 12 || b.vy < s.vy - 60) continue;   // (above it, or coming down through it this moment)
      if (!b.kin) { b.y = s.y - R; if (b.vy > s.vy) b.vy = s.vy; b.ground = true; b.gType = 1; b.flat = Math.abs(s.s) < 0.12; if (!b.flat) b.vx += s.s * 380 * (b.dt || 1 / 60); }
      ropeLoad(r, b.x, wt); on = true;
    }
    b._ropeY = b.y;
    return on;
  }
  function ropeContacts(w, d, sh) {   // a crate or ball on a rope bridge: it rests on it and rides it as it swings (only from above)
    let n = 0;
    for (const r of w.ropes) {
      if (r.gone) continue;
      const e = d.r || sh.ex; if (d.x + e < r.ax || d.x - e > r.bx) continue;
      const sc = ropeAt(r, d.x); if (d.y > sc.y) continue;   // (its middle is under it: it is not on it)
      const pts = d.r ? [[d.x, d.y + d.r]] : [[sh.x - sh.c * sh.hw + sh.s * sh.hh, sh.y - sh.s * sh.hw - sh.c * sh.hh], [sh.x + sh.c * sh.hw + sh.s * sh.hh, sh.y + sh.s * sh.hw - sh.c * sh.hh], [sh.x + sh.c * sh.hw - sh.s * sh.hh, sh.y + sh.s * sh.hw + sh.c * sh.hh], [sh.x - sh.c * sh.hw - sh.s * sh.hh, sh.y - sh.s * sh.hw + sh.c * sh.hh]];
      for (let k = 0; k < pts.length; k++) {
        const px = pts[k][0], py = pts[k][1]; if (px < r.ax || px > r.bx) continue;
        const s = ropeAt(r, px), L = Math.sqrt(1 + s.s * s.s), nx = s.s / L, ny = -1 / L, sep = (s.y - py) / L;
        if (sep > SPEC || sep < -30) continue;
        const c = addC(null, d, [px, py, sep, nx, ny], 105553116266496 + ((r.uid >>> 0) % 1000000) * 1024 + k); c.mu = 0.75; c.kvy = clamp(s.vy, -120, 120); c.rp = r; n++;   // (it rides the rope as it swings, but is never flung off it)
      }
    }
    return n;
  }
  // a few rope bridges that are simply part of the map: over real gaps between two ledges at the same height, spread out, never across a place the marked routes climb or drop through. Worked out from the map itself, so the server and every player get the very same ones
  function natRopes(w, map) {
    const W = w.W, H = w.H, G = w.grid, T = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 1 : G[y * W + x]), cand = [];
    const nodes = []; for (const c of (map.chains || [])) for (const e of c) nodes.push(e);
    const sx = map.start ? map.start[0] / TS : -99, sy = map.start ? map.start[1] / TS : -99;
    for (let y = 6; y < H - 8; y++) for (let x = 2; x < W - 22; x++) {
      if (G[y * W + x] !== 1 || G[y * W + x + 1] !== 0 || G[(y - 1) * W + x] !== 0) continue;
      let k = 1; while (k <= 17 && T(x + k, y) === 0) k++;
      if (k < 7 || k > 17 || T(x + k, y) !== 1 || T(x + k, y - 1) !== 0) continue;   // (a gap of 6 to 16 blocks, dirt on both sides)
      let deep = true; for (let c = x + 2; c < x + k - 1 && deep; c++) for (let r = 1; r <= 4; r++) if (T(c, y + r) !== 0) { deep = false; break; }   // (a real drop under it, not a step down)
      if (!deep || !ropeOk(w, ['rope', x, y, x + k, y])) continue;
      if (Math.abs(x - sx) < 14 && Math.abs(y - sy) < 8) continue;
      let clash = false; for (let i = 0; i < nodes.length && !clash; i++) { const e = nodes[i]; if (e[0] + (e[2] || 1) > x + 1 && e[0] < x + k && e[1] > y - 5 && e[1] < y + 16) clash = true; }
      if (!clash) cand.push([x, y, x + k, hash32('n' + x + ',' + y)]);
      x += k - 1;
    }
    cand.sort((p, q) => p[3] - q[3]);
    const bigR = (map.idx | 0) >= 50, out = [], want = bigR ? Math.max(6, Math.min(map.wide ? 96 : 48, Math.round(W * H / 90000)))   /* (v311: a world twice as wide, twice as many) */ : Math.max(2, Math.min(5, Math.round(W / 400)));   /* (v265: a world has rope bridges all over it; the classic 50 as they were) */
    for (const c of cand) { if (out.length >= want) break; if (out.some(o => Math.abs(o[0] - c[0]) < (bigR ? 50 : 70) && Math.abs(o[1] - c[1]) < 30)) continue; out.push(c); if (w._zin && w._zin((c[0] + 1) * TS, c[1] * TS - TS, c[2] * TS, c[1] * TS + TS)) continue;   /* (v277: not into a no-build zone. It still counts as picked, so every other bridge is the one it always was) */ addRope(w, ['rope', c[0], c[1], c[2], c[1]]).nat = true; }
    w.natRopes = out.length;
  }
  const ROPE_MAX = 40;
  function ropeHeld(w, x, y, to) {   /* (v316) a rope bridge hangs from this tile (the dirt or ice at either of its ends): while the bridge is there, it is not deleted and does not become lava or water. Delete the bridge first. Off (the old way) when the game's owner turned it off: No-build circles, Rope bridges */
    if (to === 1 || to === 3 || !w || !w.ropes || !w.ropes.length || (w.zn && w.zn.rf)) return false;
    for (const r of w.ropes) if (!r.gone && r.q && ((r.q[0] === x && r.q[1] === y) || (r.q[2] === x && r.q[3] === y))) return true;
    return false;
  }
  function thingHeld(w, x, y, to) {   /* (v316) what needs the ground at tile (x, y), so it may not stop being dirt or ice ('' nothing): 'rope' a rope bridge hangs from it, 'see' a teeter-totter's middle stands on it,
       'pad' a floor booster is on it, 'spr' a ground spring is on it, 'elv' an elevator stands on it (the ground under its shaft, the ledge beside its top, the ground beside its foot, under a button).
       Delete the thing first. The dev's No-build circles switch (zn.rf off) is the old way: none of it */
    if (to === 1 || to === 3 || !w || (w.zn && w.zn.rf)) return '';
    if (ropeHeld(w, x, y, to)) return 'rope';
    for (const s of w.see) if (!s.gone && (x === Math.floor((s.cx - 1) / TS) || x === Math.floor(s.cx / TS)) && y * TS >= s.cy - 10 && y * TS <= s.cy + 70) return 'see';
    for (const p of w.pads) if (!p.gone && y === p.y && x >= p.x && x < p.x + (p.w || 2)) return 'pad';
    if (tile(w, x, y - 1) === 6) return 'spr';
    for (const e of w.elv || []) { if (e.gone) continue; const ex = e.q[0], yt = e.q[1], yb = e.q[2];
      if ((y === yb && x >= ex - 1 && x <= ex + ELV_W) || (y === yt && (x === ex - 1 || x === ex + ELV_W))) return 'elv';
      for (const B of e.btns) if (x === B[0] && y === B[1]) return 'elv'; }
    return '';
  }
  function ropeLoose(w) {   /* (v316) the rope bridges that hang from nothing at one end any more (their ground went before v316, or by the old way): with the rule on they go */
    if (!w || !w.ropes || (w.zn && w.zn.rf)) return [];
    const G = v => v === 1 || v === 3;
    return w.ropes.filter(r => !r.gone && r.q && (!G(tile(w, r.q[0], r.q[1])) || !G(tile(w, r.q[2], r.q[3]))));
  }
  function ropeOk(w, q) {   // can a rope bridge go here? both ends on the edge of dirt, at most 20 blocks across and less than 6 up or down, and nothing at all in the way
    if (!Array.isArray(q) || q.length !== 5 || !q.slice(1).every(Number.isFinite)) return false;
    const [a, ra, b, rb] = ropeQ(q), T = (x, y) => tile(w, x, y);
    if (b - a - 1 < 1 || b - a - 1 > ROPE_MAX || Math.abs(rb - ra) >= 6) return false;   /* (v264: ROPE_MAX, 40 blocks across) */
    const G = v => v === 1 || v === 3;   /* (v306: dirt or ice; the map's own rope bridges are only ever put between dirt, so they are as they were) */
    if (!G(T(a, ra)) || T(a, ra - 1) !== 0 || T(a + 1, ra) !== 0 || !G(T(b, rb)) || T(b, rb - 1) !== 0 || T(b - 1, rb) !== 0) return false;
    const r = { ax: (a + 1) * TS, ay: ra * TS, bx: b * TS, by: rb * TS }; r.L = r.bx - r.ax; r.sag = Math.min(TS * 0.9, r.L * 0.05);
    for (let x = r.ax + 4; x <= r.bx - 4; x += 8) {
      const y = ropeRest(r, (x - r.ax) / r.L);
      for (const dy of [-60, -34, -8, 10, 40]) { const t = T(Math.floor(x / TS), Math.floor((y + dy) / TS)); if (t !== 0 && t !== 5) return false; }   // (room above to walk, and below for it to sag and swing)
      for (const s of w.see) if (!s.gone && Math.abs(x - s.cx) < s.hl + 6 && y > s.cy - 80 && y < s.cy + 60) return false;
      for (const o of w.ropes) if (!o.gone && x >= o.ax - 10 && x <= o.bx + 10 && Math.abs(ropeAt(o, x).y - y) < 60) return false;
      for (const p of w.portals) if (!p.gone && [p.a, p.b].some(e => Math.abs(e.x - x) < 40 && Math.abs(e.y - y) < 80)) return false;
      for (const p of w.pads) if (!p.gone && x > p.x * TS - 4 && x < (p.x + p.w) * TS + 4 && Math.abs(p.y * TS - y) < 50) return false;
      for (const e of w.elv || []) if (!e.gone && x > e.x0 - 10 && x < e.x1 + 10 && y > e.top - 3 * TS && y < e.bot + 20) return false;   // (v255: never across an elevator's shaft)
    }
    return true;
  }
  /* ---------- (v255) elevators: a platform in a shaft beside a ledge, with a red button at the top (on the ledge, by the shaft) and one at the bottom (on the
     ground beside the shaft). It rests until somebody presses a button; then it runs for 5 minutes: it waits 5 seconds at each end and rides between them,
     and after the 5 minutes it stops at the next end it comes to. A press while it runs gives it 5 minutes more. Where the platform is comes from the clock
     and its run alone (s0: when the run began, p0: which part of the round it began with, end: when it was to stop, r0: the end it rested at before), so
     every device works out the very same place; the server says when a run starts. The record: ['elv', left column, top row, bottom row], two blocks wide.
     Players ride it from above (and pass up through it from below); crates, balls and springs ride it too, and anything under it as it comes down is pushed
     out of the shaft. ---------- */
  const ELV_W = 2, ELV_V = 160, ELV_A = 120, ELV_WAIT = 3500, ELV_TH = 12, ELV_MIN = 3, ELV_MAX = 150,   /* (v264: up to 150 blocks: deep, but not without end) */ ELV_RUN = 300000;   // (v261: as deep as the map goes, no limit. It speeds up gently (ELV_A px/s each second) to its top speed ELV_V (4 blocks a second) and keeps to it, however tall: a taller one just takes longer)
  const elvGround = t => t === 1 || t === 3;   // (it stands on dirt or ice: never on lava, water, a spring or nothing at all)
  function elvQ(q) { return [Math.round(q[1]), Math.round(q[2]), Math.round(q[3])]; }
  function elvSides(w, x, yt, yb) {   // where its two buttons go: the top one on the ledge right by the shaft, the bottom one on the ground right beside the shaft (the side away from the ledge if it can)
    const T = (a, b) => tile(w, a, b), edgeL = elvGround(T(x - 1, yt)) && T(x - 1, yt - 1) === 0, edgeR = elvGround(T(x + ELV_W, yt)) && T(x + ELV_W, yt - 1) === 0;
    if (!edgeL && !edgeR) return null;
    const tb = edgeL ? [x - 1, yt] : [x + ELV_W, yt], spot = c => elvGround(T(c, yb)) && T(c, yb - 1) === 0 && T(c, yb - 2) === 0;
    const far = edgeL ? x + ELV_W : x - 1, near = edgeL ? x - 1 : x + ELV_W, bb = spot(far) ? [far, yb] : spot(near) ? [near, yb] : null;
    return bb ? { tb, bb } : null;
  }
  function elvArea(e) { return [e.x0, e.top - 2 * TS, e.x1, e.bot]; }   // (the shaft, from 2 blocks above the ledge down to the ground)
  const elvBtnsOf = q => { const out = []; for (let i = 4; i + 1 < q.length && out.length < 2; i += 2) out.push([Math.round(q[i]), Math.round(q[i + 1])]); return out; };   // (a built one's buttons: one or two, where the builder put them)
  function elvBtnOk(w, x, yt, yb, bx, by, more, soft) {   // (v255) can a button of the elevator in columns x, x+1 (top row yt, bottom row yb) go on the ground at bx, by? on dirt or ice, room above, near the shaft, never in it
    const T = (a, b) => tile(w, a, b);
    if (!Number.isFinite(bx) || !Number.isFinite(by) || !elvGround(T(bx, by)) || T(bx, by - 1) !== 0 || T(bx, by - 2) !== 0) return false;
    if (bx >= x - 1 && bx <= x + ELV_W && by > yt && by < yb) return false;   // (not hanging on the side of the shaft)
    if (bx >= x && bx < x + ELV_W) return false;   // (never in the shaft itself)
    if (bx < x - 20 || bx > x + ELV_W + 20 || by < yt - 8 || by > yb + 8) return false;   // (within 20 blocks of it, from a little above the ledge to a little below the ground)
    if (gadgetTile(w, bx, by - 1) || gadgetTile(w, bx, by)) return false;
    for (const o of w.pads) if (!o.gone && o.y === by && bx >= o.x - 1 && bx <= o.x + o.w) return false;
    for (const o of w.see) if (!o.gone && Math.abs(o.cx - (bx + 0.5) * TS) < o.hl + TS && Math.abs(o.cy - by * TS) < 90) return false;
    if (!soft) for (const d of w.dyn) if (!(d.burn > 0) && !d.gone) { const e = d.r || Math.max(d.hw, d.hh || d.hw) * 1.42; if (d.x + e > bx * TS && d.x - e < (bx + 1) * TS && d.y + e > (by - 2) * TS && d.y - e < by * TS) return false; }
    for (const B of more || []) if (Math.abs(B[0] - bx) < 2 && B[1] === by) return false;
    return true;
  }
  function elvOk(w, q, shaftOnly, soft) {   /* (v290) soft: crates, balls and springs do not count. Its shaft was clear when its builder set it down; what was pushed in since rests on its deck and rides it */   // can an elevator go here? (shaftOnly: its shaft alone, while its buttons are still being placed) the shaft clear of everything from 2 blocks above the ledge's top down to solid ground, the right height, beside the edge of a ledge, and its buttons where buttons may go
    if (!Array.isArray(q) || (q.length !== 4 && q.length !== 6 && q.length !== 8) || q[0] !== 'elv' || !q.slice(1).every(Number.isFinite)) return false;
    if (shaftOnly) q = q.slice(0, 4);
    const [x, yt, yb] = elvQ(q), T = (a, b) => tile(w, a, b), h = yb - yt;
    if (x < 2 || x + ELV_W >= w.W - 2 || yt < 3 || yb >= w.H - 1 || h < ELV_MIN || h > ELV_MAX) return false;
    for (let c = x; c < x + ELV_W; c++) { for (let r = yt - 2; r < yb; r++) if (T(c, r) !== 0) return false; if (!elvGround(T(c, yb))) return false; }
    const edgeL = elvGround(T(x - 1, yt)) && T(x - 1, yt - 1) === 0, edgeR = elvGround(T(x + ELV_W, yt)) && T(x + ELV_W, yt - 1) === 0;
    if (!edgeL && !edgeR) return false;   // (its top is level with the top of a ledge right beside it: you roll off it onto the ground)
    const flatOut = c => elvGround(T(c, yb)) && T(c, yb - 1) === 0 && T(c, yb - 2) === 0;   // (v256: and at the bottom, flat ground right beside it on at least one side: you roll straight off it there too, no step up or down)
    if (!flatOut(x - 1) && !flatOut(x + ELV_W)) return false;
    let btns; if (shaftOnly) btns = []; else if (q.length === 4) { const sd = elvSides(w, x, yt, yb); if (!sd) return false; btns = [sd.bb, sd.tb]; } else btns = elvBtnsOf(q);   // (the map's own: one at each end. A built one: where its builder put them)
    for (let i = 0; i < btns.length; i++) if (!elvBtnOk(w, x, yt, yb, btns[i][0], btns[i][1], btns.slice(0, i), soft)) return false;
    const x0 = x * TS, x1 = (x + ELV_W) * TS, y0 = (yt - 2) * TS, y1 = yb * TS, spots = [[x0, y0, x1, y1]].concat(btns.map(B => [B[0] * TS, (B[1] - 2) * TS, (B[0] + 1) * TS, B[1] * TS]));
    const hit = (a0, b0, a1, b1, m) => spots.some(z => a1 > z[0] - m && a0 < z[2] + m && b1 > z[1] - m && b0 < z[3] + m);
    for (const e of w.elv || []) if (!e.gone) { const A = elvArea(e); if (hit(A[0], A[1], A[2], A[3], TS)) return false; for (const B of e.btns) if (hit(B[0] * TS, (B[1] - 2) * TS, (B[0] + 1) * TS, B[1] * TS, 4)) return false; }   // (never in, on or right beside another one or its buttons)
    for (const o of w.ropes || []) if (!o.gone && hit(Math.min(o.ax, o.bx), Math.min(o.ay, o.by) - 60, Math.max(o.ax, o.bx), Math.max(o.ay, o.by) + 90, 4)) return false;
    for (const o of w.see) if (!o.gone && hit(o.cx - o.hl, o.cy - 20, o.cx + o.hl, o.cy + 46, 4)) return false;
    for (const o of w.portals) if (!o.gone) for (const p of [o.a, o.b]) if (hit(p.x - 40, p.y - 80, p.x + 40, p.y, 4)) return false;
    for (const o of w.pads) if (!o.gone && hit(o.x * TS, o.y * TS - 14, (o.x + o.w) * TS, o.y * TS + 4, 2)) return false;
    for (const o of w.doors) if (!o.gone && hit(o.x * TS, o.y * TS, (o.x + o.w) * TS, (o.y + o.h) * TS, 2)) return false;
    for (const o of w.btns.concat(w.plates)) if (!o.gone && hit(o.x * TS, o.y * TS - 24, (o.x + (o.w || 1)) * TS, o.y * TS, 2)) return false;
    for (const o of w.pwrs || []) if (!o.gone && hit(o.x - 20, o.y - 20, o.x + 20, o.y + 20, 2)) return false;
    { const cps = w.map && w.map.checkpoints; if (cps) for (const c of cps) if (c[0] > -1000 && hit(c[0] * TS, (c[1] - 2) * TS, (c[0] + 1) * TS, c[1] * TS, 2)) return false; }
    if (!soft) for (const d of w.dyn) if (!(d.burn > 0) && !d.gone) { const e = d.r || Math.max(d.hw, d.hh || d.hw) * 1.42; if (hit(d.x - e, d.y - e, d.x + e, d.y + e, 2)) return false; }   // (nothing at all where it goes: not even a crate or a ball)
    return true;
  }
  function addElv(w, q) {
    const [x, yt, yb] = elvQ(q); if (!w.elv) w.elv = [];
    let btns = q.length >= 6 ? elvBtnsOf(q) : null; if (!btns || !btns.length) { const sd = elvSides(w, x, yt, yb) || { tb: [x - 1, yt], bb: [x + ELV_W, yb] }; btns = [sd.bb, sd.tb]; }
    const e = { q: [x, yt, yb], x0: x * TS, x1: (x + ELV_W) * TS, top: yt * TS, bot: yb * TS, btns, uid: hash32('e' + x + ',' + yt), gone: false, s0: 0, p0: 0, end: 0, r0: 0, nat: !(q.length >= 6) /* (v292: one of the map's own) */ };
    const d = e.bot - e.top; e.T = Math.round(elvTripT(d)); e.cyc = 2 * e.T + 2 * ELV_WAIT;
    w.elv.push(e); return e;
  }
  const elvBtnEnd = (e, i) => { const B = e.btns[i]; return B && Math.abs(B[1] - e.q[1]) < Math.abs(B[1] - e.q[2]) ? 1 : 0; };   // (a button nearer the top calls it up to the top; one nearer the ground, down to the ground)
  function elvTile(w, x, y) {   // a tile of an elevator's shaft or one of its buttons (or the ground under a button): nothing is built or dug there
    for (const e of w.elv || []) { if (e.gone) continue; if (x >= e.q[0] && x < e.q[0] + ELV_W && y >= e.q[1] - 2 && y < e.q[2]) return true; for (const B of e.btns) if (x === B[0] && (y === B[1] || y === B[1] - 1)) return true; }
    return false;
  }
  function elvBox(w, x, y, hw, hh) {   // (v266) does a box (centre, half sizes in px) reach into an elevator's shaft, from two blocks over its ledge down to the ground? Nothing is placed there (pushed in, it is shoved out or crushed as before)
    for (const e of w.elv || []) { if (e.gone) continue; const x0 = e.q[0] * TS, x1 = (e.q[0] + ELV_W) * TS, y0 = (e.q[1] - 2) * TS, y1 = e.q[2] * TS; if (x + hw > x0 + 1 && x - hw < x1 - 1 && y + hh > y0 + 1 && y - hh < y1 - 1) return true; }
    return false;
  }
  function elvLow(w, e) {   // (should anything ever be in the shaft after all: it only goes down to just above it)
    const now = Date.now(); if (e._lowAt !== undefined && now - e._lowAt < 250 && now >= e._lowAt) return e._low;   // (v261: looked at a few times a second at most: a shaft can be hundreds of blocks deep now)
    let lo = e.bot; out: for (let r = e.q[1]; r < e.q[2]; r++) for (let c = e.q[0]; c < e.q[0] + ELV_W; c++) { const t = tile(w, c, r); if (t !== 0 && t !== 5) { lo = r * TS - ELV_TH; break out; } }
    e._lowAt = now; e._low = lo; return lo;
  }
  const ELVP = { y: 0, vy: 0, st: 0 };
  /* (v257) one press, one trip: a press sends it to the other end, and there it stays until the next press. While it is on its way (or about to leave) a press does nothing,
     so it never turns round half way. Its trip is [s0: the moment it leaves, p0: the end it leaves from (0 the ground, 1 the ledge), end: the moment it gets there, r0: 2].
     A record without r0 = 2 (from before 257, or never pressed) is resting at the bottom. */
  function elvTripT(d) { return 1000 * (d >= ELV_V * ELV_V / ELV_A ? d / ELV_V + ELV_V / ELV_A : 2 * Math.sqrt(Math.max(0, d) / ELV_A)); }   // (v261: how long a trip of d px takes: up to speed, along at it, and slowing to a stop)
  function elvRide(d, T, tt) {   // (v261) how far along a trip of d px lasting T s it is after tt s, and how fast it goes (px/s): it gathers speed, keeps to its top speed, then slows. Never faster than ELV_V
    let A = ELV_A, V, ta; const disc = A * A * T * T - 4 * A * d;
    if (disc >= 0) { V = (A * T - Math.sqrt(disc)) / 2; ta = V / A; } else { ta = T / 2; A = 4 * d / (T * T); V = A * ta; }   // (a trip set by an older server, too short to reach its speed at this pace: it just speeds up and slows down)
    if (tt <= 0) return [0, 0]; if (tt >= T) return [d, 0];
    if (tt < ta) return [A * tt * tt / 2, A * tt];
    if (tt > T - ta) { const r = T - tt; return [d - A * r * r / 2, A * r]; }
    return [A * ta * ta / 2 + V * (tt - ta), V];
  }
  function elvAt(w, e, t) {   // where its top is at the moment t (ms, the server's clock), how fast it moves (px/s) and st: 0 about to leave the bottom, 1 going up, 2 about to leave the top, 3 going down, 4 at rest at the bottom, 5 at rest at the top
    const d = e.bot - e.top; let y, vy = 0, st;
    if (e.r0 !== 2 || !e.s0) { st = 4; y = e.bot; }
    else {
      const up = !(e.p0 & 1), T = Math.max(1, e.end - e.s0);
      if (t < e.s0) { st = up ? 0 : 2; y = up ? e.bot : e.top; }   // (waiting a moment so whoever pressed can get on)
      else if (t >= e.end) { st = up ? 5 : 4; y = up ? e.top : e.bot; }   // (there: it stays)
      else { const rd = elvRide(d, T / 1000, (t - e.s0) / 1000), s = rd[0], v = rd[1];   // (v261: it starts and stops gently, and in between keeps a steady top speed)
        if (up) { y = e.bot - s; vy = -v; st = 1; } else { y = e.top + s; vy = v; st = 3; } }
    }
    const lo = elvLow(w, e); if (lo < e.bot && y > lo) { y = Math.max(e.top - ELV_TH, lo); vy = 0; }
    ELVP.y = y; ELVP.vy = vy; ELVP.st = st; return ELVP;
  }
  function elvPress(w, e, at, t) {   // a button pressed (at: 0 a button down by the ground, 1 one up by the ledge) at the moment t. Returns the new trip, or null when it is already on its way (nothing changes)
    const s = elvAt(w, e, t); if (s.st < 4) return null;
    const from = s.st === 5 ? 1 : 0, wait = at === from ? ELV_WAIT : 0;   // (pressed where it is: it waits a moment for you to get on; pressed at the other end: it comes to you straight away)
    e.s0 = t + wait; e.p0 = from; e.end = e.s0 + e.T; e.r0 = 2;
    return [e.s0, e.p0, e.end, e.r0];
  }
  function elvSet(e, r) { if (!Array.isArray(r) || r.length < 4 || !r.every(Number.isFinite)) return; e.s0 = r[0]; e.p0 = r[1] & 3; e.end = r[2]; e.r0 = r[3] === 2 ? 2 : 0; }
  const elvRun = e => [e.s0, e.p0, e.end, e.r0];
  const elvClock = w => (Number.isFinite(w.clk) ? w.clk : Date.now());
  function elvBtnAt(e, b) {   // which of its buttons a ball is pressing now, if any (rolling over it on the ground)
    for (let k = 0; k < e.btns.length; k++) { const B = e.btns[k], cx = (B[0] + 0.5) * TS, gy = B[1] * TS; if (Math.abs(b.x - cx) < TS * 0.5 + 2 && b.y + R > gy - 10 && b.y + R < gy + 6) return k; }
    return -1;
  }
  function elvBtnHeld(w, e, k) {   /* (v294) is a crate, ball or spring lying still on this button of an elevator? Its middle over the button, its underside on the ground there, hardly moving */
    const B = e.btns[k]; if (!B) return false; const cx = (B[0] + 0.5) * TS, gy = B[1] * TS;
    for (let i = 0; i < w.dyn.length; i++) { const o = w.dyn[i]; if (o.burn > 0 || o.gone || Math.abs(o.x - cx) > TS * 0.5 - 3 || Math.abs(o.y - gy) > 140 || Math.abs(o.vx) + Math.abs(o.vy) > 25) continue; const bot = o.y + (o.r || shapeOf(o).ey); if (bot >= gy - 10 && bot <= gy + 6) return true; }
    return false;
  }
  function elvThings(w, now) {   /* (v290) the elevators a crate, ball or spring resting on one of their buttons sends on their way at this moment: [[uid, s0, p0, end, r0], ...]. Asked a few times a second by the server (alone, by the device).
       Whenever the elevator has come to rest (the end of its trip) it is looked at: something still on a button, and it goes again; nothing, and it stays. Only a thing lying still on the button, seen there twice running before
       its first press, so one rolling by presses nothing. (v292 left the map's own elevators out; v294: every elevator again, and the button is drawn held down, so it is plain to see why one keeps going) */
    const out = []; if (!w.elv || !w.elv.length || !w.dyn.length) return out;
    /* (v304) every resting elevator's buttons in one look over the things (exactly elvBtnHeld's test): it used to be one look over every thing in the world for
       each button, a few times a second; a world with 20 elevators went over all of them 40 times */
    const rest = [], col = new Map(); for (const e of w.elv) { if (e.gone || elvAt(w, e, now).st < 4) continue; rest.push(e); for (let k = 0; k < e.btns.length; k++) { const B = e.btns[k]; if (!B) continue; const c0 = Math.floor(B[0] + 3 / TS), c1 = Math.floor(B[0] + 1 - 3 / TS); for (let c = c0; c <= c1; c++) { let a = col.get(c); if (!a) col.set(c, a = []); a.push([e, k]); } } }   // (only one at rest takes a press)
    if (!rest.length) return out;
    const held = new Map();
    for (let i = 0; i < w.dyn.length; i++) { const o = w.dyn[i]; if (o.burn > 0 || o.gone) continue; const a = col.get(Math.floor(o.x / TS)); if (!a) continue;
      for (const [e, k] of a) { const B = e.btns[k], cx = (B[0] + 0.5) * TS, gy = B[1] * TS; if (Math.abs(o.x - cx) > TS * 0.5 - 3 || Math.abs(o.y - gy) > 140 || Math.abs(o.vx) + Math.abs(o.vy) > 25) continue; const bot = o.y + (o.r || shapeOf(o).ey); if (bot >= gy - 10 && bot <= gy + 6) { let h = held.get(e); if (!h) held.set(e, h = new Set()); h.add(k); } } }
    for (const e of rest) {
      const h = held.get(e); let hk = -1; if (h) for (let k = 0; k < e.btns.length && hk < 0; k++) if (h.has(k)) hk = k;
      if (hk < 0) { e._thN = 0; continue; }
      e._thN = e._thK === hk ? (e._thN | 0) + 1 : 1; e._thK = hk; if (e._thN < 2) continue;
      const r = elvPress(w, e, elvBtnEnd(e, hk), now); if (r) out.push([e.uid, r[0], r[1], r[2], r[3]]);
    }
    return out;
  }
  function elvOpen(w, e, y) {   // which way out of the shaft there is room at this height (-1 left, 1 right, 0 none): for what the platform pushes out as it comes down
    const r = Math.floor((y - 4) / TS), L = tile(w, e.q[0] - 1, r) === 0 && tile(w, e.q[0] - 1, r - 1) === 0, Rt = tile(w, e.q[0] + ELV_W, r) === 0 && tile(w, e.q[0] + ELV_W, r - 1) === 0;
    return L && Rt ? 0.5 : L ? -1 : Rt ? 1 : 0;
  }
  function elvBody(b, w, dt) {   // a player (or a bot) and elevators: the platform is solid. Stood on from above, it carries you up and down; from below you hit its underside.
    // Caught under it as it comes down: barely under its edge, you are pushed out to the side; really under it, against the ground, you are crushed (b._crush)
    if (!w.elv || !w.elv.length) return false;
    const t = elvClock(w); let on = 0;
    for (const e of w.elv) {
      if (e.gone || b.x < e.x0 - R || b.x > e.x1 + R) continue;
      const s = elvAt(w, e, t), y = s.y, vy = s.vy, was = b._elvOn === e.uid, foot = b.y + R, inX = b.x > e.x0 - R * 0.45 && b.x < e.x1 + R * 0.45;
      const rose = was && Number.isFinite(b._elvY) ? Math.max(0, b._elvY + R - y) : 0;   /* (v290) how far the deck has gone up since this ball last stood on it. The deck goes by the clock and the ball by the game's steps: after a frame that took long (the big map opening, a slow phone) the deck was more than a hand's width above your feet, you no longer counted as on it and fell straight through */
      if (inX && foot >= y - (was ? 16 : 3) && foot <= y + ELV_TH * 0.6 + rose && b.y < y + 2 + rose && !(b.vy < vy - 60)) { b.y = y - R; if (b.vy > vy) b.vy = vy; b.ground = true; b.gType = 1; b.flat = true; on = e.uid; break; }   // (on top of it)
      const bot = y + ELV_TH, dx = b.x < e.x0 ? e.x0 - b.x : b.x > e.x1 ? b.x - e.x1 : 0;
      if (b.y <= y + ELV_TH * 0.5 || dx >= R - 1) continue;   // (its middle is above the deck, or it is beside it)
      const reach = Math.sqrt(R * R - dx * dx);   // (how far the ball's top reaches up at the edge of the deck)
      if (b.y - reach >= bot) continue;   // (not touching its underside)
      const gx = Math.floor(b.x / TS), under = SOLIDT(tile(w, gx, Math.floor((bot + 2 * reach + 1) / TS)));   // (would pushing it down put it into the ground?)
      if (vy > 0 && under) {   // squeezed between the platform coming down and the ground
        if (dx > R * 0.35 || b.x < e.x0 + 3 || b.x > e.x1 - 3) { const side = b.x < (e.x0 + e.x1) / 2 ? -1 : 1, nx = side < 0 ? e.x0 - R - 1 : e.x1 + R + 1; if (!SOLIDT(tile(w, Math.floor(nx / TS), Math.floor(b.y / TS)))) { b.x = nx; b.vx = side * Math.max(Math.abs(b.vx), 220); continue; } }   // (barely under its edge: out to the side)
        if (!b.kin) b._crush = true; continue;
      }
      if (!b.kin) { b.y = bot + reach; if (b.vy < Math.max(0, vy)) b.vy = Math.max(0, vy); }   // (its underside: you bump your head on it, and it pushes you down as it comes down)
    }
    b._elvOn = on; b._elvY = b.y; return !!on;
  }
  function elvContacts(w, d, sh) {   // a crate, ball or spring on an elevator: it rests on it and rides it (only from above)
    let n = 0; const t = elvClock(w);
    for (const e of w.elv) {
      if (e.gone) continue; const ex = d.r || sh.ex; if (d.x + ex < e.x0 || d.x - ex > e.x1) continue;
      const s = elvAt(w, e, t); if (d.y > s.y + 2) continue;   // (its middle is under the deck: not on it)
      const pts = d.r ? [[d.x, d.y + d.r]] : [[sh.x - sh.c * sh.hw + sh.s * sh.hh, sh.y - sh.s * sh.hw - sh.c * sh.hh], [sh.x + sh.c * sh.hw + sh.s * sh.hh, sh.y + sh.s * sh.hw - sh.c * sh.hh], [sh.x + sh.c * sh.hw - sh.s * sh.hh, sh.y + sh.s * sh.hw + sh.c * sh.hh], [sh.x - sh.c * sh.hw - sh.s * sh.hh, sh.y - sh.s * sh.hw + sh.c * sh.hh]];
      for (let k = 0; k < pts.length; k++) {
        const px = pts[k][0], py = pts[k][1]; if (px < e.x0 || px > e.x1) continue;
        const sep = s.y - py; if (sep > SPEC || sep < -24) continue;
        const c = addC(null, d, [px, py, sep, 0, -1], 211106232532992 + ((e.uid >>> 0) % 1000000) * 1024 + k); c.mu = 0.8; c.kvy = s.vy; c.ep = e; n++;
      }
    }
    return n;
  }
  function elvShove(w, d, dt) {   // a crate, ball or spring under a platform coming down onto it: pushed out of the shaft to the side if there is a way out; trapped against the ground with none, it is gone (crushed)
    const t = elvClock(w), sh = d.r ? null : shapeOf(d), ey = d.r || sh.ey, ex = d.r || sh.ex;
    for (const e of w.elv) {
      if (e.gone || d.x + ex < e.x0 + 2 || d.x - ex > e.x1 - 2) continue;
      const s = elvAt(w, e, t);
      if (d.y - ey > s.y + ELV_TH + 2 && d.x > e.x0 && d.x < e.x1 && d.gr && d.y > e.top) {   // (v260: lying in the shaft under the deck (it fell off, or was pushed in): it rolls out of the shaft at once, so nothing ever sits under an elevator)
        if (s.st === 5) continue;   /* (v290: only while the elevator is on its way or about to go. With it resting at the top, what you push into the shaft stays: it used to be pushed straight back out, like a wall nobody could see) */
        let o = elvOpen(w, e, d.y + ey); if (o === 0.5) o = d.x < (e.x0 + e.x1) / 2 ? -1 : 1; if (o) { d.vx = o * Math.max(o * d.vx, 170); if (d.r) d.av = d.vx / d.r; d.nap = false; d.st = 0; } continue; }
      if (d.y <= s.y + 2 || d.y - ey > s.y + ELV_TH + 2) continue;
      if (!(s.vy > 0)) { d.vy = Math.max(d.vy, 0); continue; }   // (bumped into its underside: it stops there)
      let o = elvOpen(w, e, d.y + ey); if (o === 0.5) o = d.x < (e.x0 + e.x1) / 2 ? -1 : 1;
      const low = SOLIDT(tile(w, Math.floor(d.x / TS), Math.floor((d.y + ey + 3) / TS))) && d.y - ey < s.y + ELV_TH - 6;   // (down on the ground with the platform already pressing into it)
      if (low && (!o || d.y - ey < s.y + ELV_TH - 28)) { d.y = s.y - ey - 1; d.vy = s.vy; d.vx *= 0.3; if (d.av !== undefined) d.av *= 0.3; d.nap = false; d.st = 0; d.tpT = w.tick || 0; continue; }   /* (v290: no way out, or still under it when it is pressed well into it: it ends up on the deck. It used to be crushed and gone, which one screen showed and another did not) */
      if (o) { d.vx = o * Math.max(Math.abs(d.vx), low ? 560 : 260); d.vy = Math.max(d.vy, s.vy); d.nap = false; d.st = 0; }   // (shot out to the side, harder once it is pressing on it)
    }
  }
  const ELVP_ON = { elv: 1 };   // (stands in for 'on a booster' while a thing rides a moving elevator: it never naps then)
  /* (v255) a crate, ball or spring resting on a ground spring is thrown up too, straight up as a player is: pure physics, nothing added sideways (a crate set
     dead in the middle bounces there for ever, one off to the side tips off). The spring gives the same push however much is on top, so what rests on the
     thing shares it: a stack is only jostled, and one pressed down by more than a few times its own weight does not move at all */
  const SPR_LOAD = 5;
  function objSpring(w, d) {
    const ey = d.r || shapeOf(d).ey, by = d.y + ey, tx = Math.floor(d.x / TS), ty = Math.floor((by + 3) / TS);
    if (tile(w, tx, ty) !== 6 || by < ty * TS - 6 || by > ty * TS + 6) return false;
    const m = d.m || 1; if (d.vy > -150 && (d._N || 0) > m * GRAV * SPR_LOAD) return false;   // (too much on top of it: too heavy to throw) (v272: only asked of something sitting there. One that has just landed is pressing hard for that one moment by its own fall, and is thrown)
    const sup = w.sspr && w.sspr.has(ty * w.W + tx); d.vy = Math.min(d.vy, -(sup ? OBJ_SUPER : OBJ_BOUNCE)); d.nap = false; d.st = 0;
    if (w.ev && w.ev.length < 200) w.ev.push({ k: 'obnc', x: d.x, y: by });
    return true;
  }
  function elvHolds(w, d, ex, ey) {   // (for 'nothing floats': a thing resting on an elevator's deck is held up)
    if (!w.elv || !w.elv.length) return false; const t = elvClock(w);
    for (const e of w.elv) if (!e.gone && d.x > e.x0 - ex && d.x < e.x1 + ex) { const s = elvAt(w, e, t); if (Math.abs(d.y + ey - s.y) < 12) return true; }
    return false;
  }
  function inShaft(w, d) { for (const e of w.elv) if (!e.gone && d.x > e.x0 - 30 && d.x < e.x1 + 30 && d.y > e.top - 240 && d.y < e.bot + 30) return true; return false; }   // (v264: in or right over an elevator's shaft: never left to wait its turn)
  function elvMv(w) {   // (v265) the elevators moving right now, worked out once a moment (asked for every resting thing, it was a good share of the server's time on a big map)
    if (w._emT === wTick && w._emC === w.clk && w._em) return w._em; const t = elvClock(w), L = [];
    for (const e of w.elv) if (!e.gone) { const s = elvAt(w, e, t); if (s.st === 1 || s.st === 3) L.push(e); }
    w._emT = wTick; w._emC = w.clk; return (w._em = L);
  }
  function elvMoving(w, d) {   // (a thing resting on a moving deck, or in a shaft as the deck comes by, never naps)
    if (!w.elv || !w.elv.length) return false; const L = elvMv(w);
    for (const e of L) if (d.x > e.x0 - 40 && d.x < e.x1 + 40 && d.y > e.top - 3 * TS && d.y < e.bot + 10) return true;
    return false;
  }
  function elvCarry(w, x, y, t0, t1) {   // (v260, the server) a player's ball on a moving deck (or on what is stacked on it), as their device said at moment t0: how far the deck has carried it by t1. Their word arrives late, and the deck has moved on meanwhile
    if (!w.elv || !w.elv.length || !(t1 > t0)) return 0;
    for (const e of w.elv) {
      if (e.gone || x < e.x0 || x > e.x1) continue;
      const a = elvAt(w, e, t0), ay = a.y, ast = a.st, b = elvAt(w, e, t1);
      if (b.y !== ay && y + R > ay - 6 * TS && y + R < ay + ELV_TH && (ast <= 3 || b.st <= 3)) return b.y - ay;
    }
    return 0;
  }
  function elvBusy(w, d) {   // (v260) a thing on a deck or in a shaft while that elevator is about to go or on its way: the server alone works it out, no device takes it over. A device's word arrives late, and in the meantime the deck has moved on through it
    if (!w.elv || !w.elv.length) return false; const t = elvClock(w), ex = d.r || Math.max(d.hw, d.hh || d.hw);
    for (const e of w.elv) if (!e.gone && d.x > e.x0 - ex && d.x < e.x1 + ex && d.y > e.top - 8 * TS && d.y < e.bot + 10) { if (elvAt(w, e, t).st <= 3) return true; }
    return false;
  }
  // a few elevators that are simply part of the map (fewer than rope bridges): beside real drops, spread out, never where the marked routes go, never near the start
  function elvInZone(w, x, yt, yb) {   // (v277) would a natural elevator's shaft (two blocks above its ledge down to the ground) or either of its buttons reach into a no-build zone?
    const zin = w._zin; if (!zin) return false; if (zin(x * TS, (yt - 2) * TS, (x + ELV_W) * TS, (yb + 1) * TS)) return true;
    const sd = elvSides(w, x, yt, yb) || { tb: [x - 1, yt], bb: [x + ELV_W, yb] }; for (const b of [sd.tb, sd.bb]) if (zin(b[0] * TS, (b[1] - 1) * TS, (b[0] + 1) * TS, (b[1] + 1) * TS)) return true; return false;
  }
  function natElv(w, map) {
    const W = w.W, H = w.H, T = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 1 : w.grid[y * W + x]), cand = [];
    const nodes = []; for (const c of (map.chains || [])) for (const e of c) nodes.push(e);
    const sx = map.start ? map.start[0] / TS : -99, sy = map.start ? map.start[1] / TS : -99, fl = map.flag, fx = fl ? fl[0] : -99, fy = fl ? fl[1] : -99;   // (the flag is in blocks, the start in pixels)
    for (let y = 8; y < H - 8; y++) for (let x = 3; x < W - 4; x++) {
      if (!elvGround(w.grid[y * W + x]) || T(x, y - 1) !== 0) continue;
      for (const sd of [1, -1]) {
        const c0 = sd > 0 ? x + 1 : x - ELV_W; if (T(c0, y) !== 0 || T(c0 + 1, y) !== 0) continue;
        let r = y; while (r < H && r - y <= 26 && T(c0, r) === 0 && T(c0 + 1, r) === 0) r++;
        if (r - y < 6 || r - y > 24 || !elvGround(T(c0, r)) || !elvGround(T(c0 + 1, r))) continue;   // (a real drop, 6 to 24 blocks, onto solid ground)
        if (Math.abs(c0 - sx) < 16 && Math.abs(y - sy) < 10) continue; if (Math.abs(c0 - fx) < 12 && Math.abs(y - fy) < 10) continue;
        let clash = false; for (let i = 0; i < nodes.length && !clash; i++) { const n = nodes[i]; if (n[0] + (n[2] || 1) > c0 - 1 && n[0] < c0 + ELV_W + 1 && n[1] > y - 4 && n[1] < r + 1) clash = true; }
        if (!clash) cand.push([c0, y, r, hash32('el' + c0 + ',' + y)]);   /* (v263: whether one may really go there (elvOk, slow on a big map) is asked below, only of the few that could be picked: the same ones as before) */
      }
    }
    cand.sort((p, q) => p[3] - q[3]);
    const big = (map.idx | 0) >= 50, out = [], want = big ? Math.max(4, Math.min(map.wide ? 48 : 24, Math.round(W / 250 + H / 200)))   /* (v311: twice as wide, more of them) */ : Math.max(1, Math.min(3, Math.round(W / 600)));   /* (v264: a big seed has more of them, a few up and down the height too; the classic 50 as they were) */
    for (const c of cand) { if (out.length >= want) break; if (out.some(o => Math.abs(o[0] - c[0]) < 90 && (!big || Math.abs(o[1] - c[1]) < 80))) continue; if (!elvOk(w, ['elv', c[0], c[1], c[2]])) continue; out.push(c); if (elvInZone(w, c[0], c[1], c[2])) continue;   /* (v277: its shaft or a button would be in a no-build zone: not made. It still counts as picked, so every other elevator is the one it always was) */ addElv(w, ['elv', c[0], c[1], c[2]]).nat = true; }
  }
  function hasSupport(w, d, H) {   // (a resting thing checks now and then that something is still under it: by the true shapes, with the thing let down a hair. Only what holds it from below counts, or being wedged between two sides at once, never a wall it leans on or a crate beside it, so nothing is ever left floating)
    const G = 2.5, sh = d.r ? null : shapeOf(d), ex = d.r || sh.ex, ey = d.r || sh.ey, dn = sh ? { x: sh.x, y: sh.y + G, hw: sh.hw, hh: sh.hh, c: sh.c, s: sh.s, ex: sh.ex, ey: sh.ey } : null, out = SUPO;
    let wl = 0, wr = 0;
    const holds = (nx, ny) => { if (ny < -0.3) return true; if (ny > 0.3) return false; if (nx > 0.2) wr = 1; else if (nx < -0.2) wl = 1; return !!(wl && wr); };   // (nx, ny: from what it touches, to it)
    const tx0 = Math.floor((d.x - ex - 1) / TS), tx1 = Math.floor((d.x + ex + 1) / TS), ty0 = Math.floor((d.y - ey) / TS), ty1 = Math.floor((d.y + ey + G + 1) / TS);
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      if (!isSol(tile(w, tx, ty))) continue;
      if (!dn) { const h = circTile(w, tx, ty, d.x, d.y + G, d.r); if (h && holds(h[3], h[4])) return true; continue; }
      out.length = 0; obbHit({ x: (tx + 0.5) * TS, y: (ty + 0.5) * TS, hw: TS / 2, hh: TS / 2, c: 1, s: 0 }, dn, 0, out);
      for (let k = 0; k < out.length; k++) if (holds(out[k][3], out[k][4])) return true;
    }
    if (w.ropes) for (const r of w.ropes) if (!r.gone && d.x > r.ax - ex && d.x < r.bx + ex) { const q = ropeAt(r, d.x); if (Math.abs(d.y + ey - q.y) < 10) return true; }
    if (elvHolds(w, d, ex, ey)) return true;   // (v255)
    for (let i = 0; i < w.see.length; i++) { const s = w.see[i]; if (s.gone || Math.abs(s.cx - d.x) > s.hl + ex + 10 || Math.abs(s.cy - d.y) > s.hl + ey + 30) continue;
      const c = Math.cos(s.ang), sn = Math.sin(s.ang), sd = (d.x - s.cx) * sn - (d.y - s.cy) * c >= 0 ? 1 : -1;
      if (-c * sd < -0.3 && plankGap(s, d, s.ang, sd) < G + 1) return true; }   // (on top of the plank, and on it or a hair above it)
    if (w.pb) for (const p of w.pb) {   // (resting on a player)
      if (Math.abs(p.x - d.x) > ex + R + 2 || Math.abs(p.y - d.y) > ey + R + G + 2) continue;
      if (dn) { const h = circBox(dn, p.x, p.y, R); if (h && holds(-h[3], -h[4])) return true; } else { const dx = d.x - p.x, dy = d.y + G - p.y, q = Math.hypot(dx, dy); if (q < d.r + R && q > 0 && holds(dx / q, dy / q)) return true; }
    }
    const near = H(d.x - ex - 4, d.y - ey, d.x + ex + 4, d.y + ey + G + 4);
    for (const o of near) {
      if (o === d || o.burn > 0 || o.gone) continue;
      if (o.r && !dn) { const dx = d.x - o.x, dy = d.y + G - o.y, q = Math.hypot(dx, dy); if (q < d.r + o.r && q > 0 && holds(dx / q, dy / q)) return true; continue; }   // (a ball on a ball)
      if (o.r) { const h = circBox(dn, o.x, o.y, o.r); if (h && holds(-h[3], -h[4])) return true; continue; }   // (a crate on a ball)
      const so = shapeOf(o);
      if (!dn) { const h = circBox(so, d.x, d.y + G, d.r); if (h && holds(h[3], h[4])) return true; continue; }   // (a ball on a crate)
      out.length = 0; obbHit(so, dn, 0, out); for (let k = 0; k < out.length; k++) if (holds(out[k][3], out[k][4])) return true;   // (a crate on a crate)
    }
    return false;
  }
  const SUPO = [];
  function gadgetTile(w, x, y) {   // a tile that holds (or carries) a red button, a floor plate, a checkpoint flag, a gate or a portal: no dirt, rock or digging there, so nothing gets buried or left floating
    for (const q of w.btns) if (!q.gone && x === q.x && (y === q.y || y === q.y - 1)) return true;
    for (const q of w.plates) if (!q.gone && x >= q.x && x < q.x + (q.w || 1) && (y === q.y || y === q.y - 1)) return true;
    for (const d of w.doors) if (!d.gone && x >= d.x && x < d.x + d.w && y >= d.y - 1 && y <= d.y + d.h) return true;
    for (const p of w.portals) if (!p.gone) for (const e of [p.a, p.b]) { const ex = Math.floor(e.x / TS), ey = Math.round(e.y / TS); if (Math.abs(x - ex) <= 1 && (y === ey || y === ey - 1 || y === ey - 2)) return true; }
    const cps = w.map && w.map.checkpoints; if (cps) for (const c of cps) if (Math.abs(c[0] - x) <= 1 && y >= c[1] - 2 && y <= c[1]) return true;
    if (elvTile(w, x, y)) return true;   // (v255: an elevator's shaft and its buttons)
    return false;
  }
  function portalSpotOk(w, tx, gr) {   // a portal stands on two blocks of dirt or ice with clear air above: never on water or lava, another portal, a button, a plate, a gate or a flag
    for (let x = tx; x <= tx + 1; x++) { const t = tile(w, x, gr); if (t !== 1 && t !== 3) return false; if (tile(w, x, gr - 1) !== 0 || tile(w, x, gr - 2) !== 0) return false; if (gadgetTile(w, x, gr - 1)) return false; }
    const cx = (tx + 1) * TS, cy = gr * TS;
    for (const p of w.portals) if (!p.gone) for (const e of [p.a, p.b]) if (Math.abs(e.x - cx) < 3 * TS && Math.abs(e.y - cy) < 3 * TS) return false;
    for (const p of w.pads) if (!p.gone && p.y === gr && Math.abs(p.x - tx) < 2) return false;
    return true;
  }
  function miscClash(w, q) {   // never a teeter-totter on a teeter-totter or over a booster, and never a booster on a booster or under a teeter-totter (the rule every device checks before building; the server checks it too)
    if (!q || (q[0] !== 'see' && q[0] !== 'pad')) return false;
    const cx = (q[1] + 1) * TS, gr = q[2], sy = gr * TS - 46, SL = 6;
    { const hl = q[0] === 'see' ? (q[3] === 1 ? 5 : 3) * TS : TS; for (const e of w.elv || []) { if (e.gone) continue; const A = elvArea(e); if (cx + hl > A[0] - 4 && cx - hl < A[2] + 4 && gr * TS > A[1] && gr * TS - 60 < A[3] + 4) return true; for (const B of e.btns) if (Math.abs((B[0] + 0.5) * TS - cx) < hl + TS * 0.5 && Math.abs(B[1] - gr) <= 1) return true; } }   // (v255: never in an elevator's shaft or on its buttons)
    if (q[0] === 'see') { const half = (q[3] === 1 ? 5 : 3) * TS;
      for (const s of w.see) if (!s.gone && Math.abs(s.cx - cx) < s.hl + half - SL && Math.abs(s.cy - sy) < 90) return true;
      for (const p of w.pads) if (!p.gone && p.y === gr && Math.abs((p.x + 1) * TS - cx) < 2 * TS - SL) return true;
      return false; }
    for (const p of w.pads) if (!p.gone && p.y === gr && Math.abs((p.x + 1) * TS - cx) < 1.9 * TS - SL) return true;
    for (const s of w.see) if (!s.gone && Math.abs(s.cx - cx) < 1.6 * TS - SL && Math.abs(s.cy - sy) < 90) return true;
    return false;
  }
  /* A base: one per player, a no-build circle the size of the one around the start, centred where they stood. ['base', column, row, owner tag].
     It may go anywhere (even in the air) as long as it does not overlap another no-build circle: touching is fine. */
  const BASE_R = 7.5 * TS;
  /* (v288) how big the no-build circles are, in blocks: round the start (7.5), round the finish (9) and a player's base (7.5), and whether a base's owner may build inside it (own 1, the usual)
     or nobody may (own 0). The game's owner sets it for the public game (`zn` in the public rules); a world that has it carries it as `w.zn`, set with znSet. With none (null: all as usual)
     nothing here does anything at all. sm 1: bases are the size of the start's circle */
  function znOf(o) {
    if (!o || typeof o !== 'object') return null;
    const n = (v, lo, hi, df) => { v = +v; return v === v && v !== Infinity && v !== -Infinity ? Math.round(Math.max(lo, Math.min(hi, v)) * 2) / 2 : df; };
    const sm = o.sm ? 1 : 0, s = n(o.s, 3, 40, 7.5), f = n(o.f, 3, 40, 9), b = sm ? Math.min(25, s) : n(o.b, 3, 25, 7.5), own = o.own === undefined || o.own === null || o.own ? 1 : 0, rf = o.rf ? 1 : 0;   /* (v316: rf, the old way: the ground at a rope bridge's ends can go) */
    return s === 7.5 && f === 9 && b === 7.5 && own && !sm && !rf ? null : { s, f, b, own, sm, rf };
  }
  const baseR = w => w && w.zn ? w.zn.b * TS : BASE_R;
  function zmap(w) {   /* (what stands in for a world's map wherever the circles round the start and the finish are asked about: the map itself, or the same with this world's sizes) */
    const zn = w && w.zn; if (!zn) return w.map;
    if (w._zm && w._zmZ === zn && w._zmM === w.map && w._zmS === !!w.znSoft) return w._zm;
    const z = noBuild(w.map).map(q => { const r = (q.k === 's' ? zn.s : zn.f) * TS, o = Object.assign({}, q, { r }); if (w.znSoft) o.rb = Math.min(r, q.r); return o; });
    w._zm = { rects: w.map.rects || [], start: w.map.start, flag: w.map.flag, zones: w.map.zones, _nb: z }; w._zmZ = zn; w._zmM = w.map; w._zmS = !!w.znSoft; return w._zm;
  }
  function znSet(w, zn, soft) {   /* (true when it changed. soft (v289: a private game): the sizes only decide where nothing is built; things lying about burn up only inside the usual sizes, as they always did,
       so a rule the game's owner changes never takes anything out of a player's own map) */
    zn = zn || null; soft = !!(soft && zn); if (!w) return false; if (!!w.znSoft === soft && ((w.zn || null) === zn || JSON.stringify(w.zn || null) === JSON.stringify(zn))) return false;
    w.zn = zn; w.znSoft = soft; const r = baseR(w); for (const b of w.bases || []) b.r = r; w._nbv = (w._nbv | 0) + 1; w._nbA = null; w._zm = null; return true;
  }
  function addPwr(w, q) { if (!w.pwrs) w.pwrs = []; const tx = q[1] | 0, ty = q[2] | 0; if (w.pwrs.some(p => !p.gone && p.tx === tx && p.ty === ty)) return; w.pwrs.push({ tx, ty, t: q[3] === 3 ? 3 /* (v278: a jetpack) */ : q[3] === 2 ? 2 : q[3] ? 1 : 0, x: (tx + 0.5) * TS, y: (ty + 0.5) * TS }); }   // a bought power-up: ['pwr', column, row, 0 sushi / 1 flowers], floating where it was set down
  function addBase(w, q) { if (!w.bases) w.bases = []; const tx = q[1] | 0, ty = q[2] | 0; if (w.bases.some(b => b.tx === tx && b.ty === ty)) return; w.bases.push({ tx, ty, o: q[3] >>> 0, cx: (tx + 0.5) * TS, cy: (ty + 0.5) * TS, r: baseR(w), k: 'b' }); w._nbv = (w._nbv | 0) + 1; }
  function baseOk(w, tx, ty, otag) {   // (the rule every device and the server use)
    const cx = (tx + 0.5) * TS, cy = (ty + 0.5) * TS;
    if ((w.bases || []).some(b => (b.o >>> 0) === (otag >>> 0))) return false;   // (one each: delete yours to put it somewhere else)
    const BR = baseR(w);
    for (const z of noBuild(w)) { const dx = cx - z.cx, dy = cy - z.cy, rr = z.r + BR - 2; if (dx * dx + dy * dy < rr * rr) return false; }
    for (const g of gamesOf(w)) { const nx = Math.max(g.x0 * TS, Math.min(g.x1 * TS, cx)), ny = Math.max(g.y0 * TS, Math.min((g.y1 + 1) * TS, cy)); if ((nx - cx) ** 2 + (ny - cy) ** 2 < BR * BR) return false; }   // (v238: a base never reaches into a mini game)
    return true;
  }
  const FLAG_CX = 76, FLAG_CY = 152;   // (v249: the middle of the finish's checkered flag, from the foot of its pole: as drawFinishFlag draws it)
  function noBuild(o) {   // the places where nothing can be built or left: around where everybody appears, around the finish flag, and every player's base. (o: a world, or just a map)
    if (!o) return [];
    if (!o.rects) { const w = o, base = noBuild(zmap(w)); if (!w.bases || !w.bases.length) return base; if (w._nbK === w._nbv && w._nbA) return w._nbA; w._nbK = w._nbv; w._nbA = base.concat(w.bases.filter(b => !b.gone)); return w._nbA; }
    const map = o;
    if (map._nb) return map._nb;
    const z = [], st = map.start, fl = map.flag;
    if (st) { const sx = Math.floor(st[0] / TS), sy = Math.floor(st[1] / TS); z.push({ tx0: sx - 2, tx1: sx + 2, ty0: sy - 3, ty1: sy + 1, k: 's', cx: (sx + 0.5) * TS, cy: (sy - 0.5) * TS, r: 7.5 * TS }); }
    if (fl) { const px = fl[0] * TS + FLAG_CX, fx = Math.floor(px / TS), fy = Math.round(fl[1]); z.push({ tx0: fx - 2, tx1: fx + 2, ty0: fy - 5, ty1: fy, k: 'f', cx: px, cy: fy * TS - FLAG_CY, r: 9 * TS }); }   // (v249: centred on the checkered flag itself, which is what the eye goes to)
    try { Object.defineProperty(map, '_nb', { value: z, enumerable: false }); } catch (e) {}
    return z;
  }
  // nothing can be built in a wide circle around the start and around the finish (three times as wide as the small square in the middle, where nothing can even be left lying)
  /* (v238) the mini games: no-build areas (rectangles around each arena, the floor too), but nothing ever burns in one */
  const gamesOf = o => (o && !o.rects && o.games) || [];   // (a world's own games. A map on its own has none of these no-build areas: builds that arrive or load are never turned away for them)
  function gameAt(o, px, py, m) { const G = gamesOf(o); m = m || 0; for (let i = 0; i < G.length; i++) { const g = G[i]; if (px >= g.x0 * TS - m && px <= g.x1 * TS + m && py >= g.y0 * TS - m && py <= (g.y1 + 1) * TS + m) return i; } return -1; }   // (v242: the arena itself, walls, roof and floor: you can build right up against it, and on its roof)
  const mgIn0 = (o, x, y) => { const G = gamesOf(o); for (let i = 0; i < G.length; i++) { const g = G[i]; if (x > g.x0 * TS && x < g.x1 * TS && y > g.y0 * TS && y < (g.y1 + 1) * TS) return true; } return false; };   // (v242: no building in an arena or its walls, roof and floor; right up against them, and on the roof, is fine)
  const mgInside = (w, x, y) => { const G = w.games; if (!G) return false; for (let i = 0; i < G.length; i++) { const g = G[i]; if (x > (g.x0 + 1) * TS && x < (g.x1 - 1) * TS && y > (g.y0 + 1) * TS && y < g.y1 * TS) return true; } return false; };   // (inside the walls)
  const inGame = (g, x, y) => x >= g.x0 * TS && x <= g.x1 * TS && y >= g.y0 * TS && y <= g.y1 * TS;   // (a player is in a game: their middle inside its edges)
  const mgR = (g, k) => { let h = (g.seed ^ Math.imul(k, 2654435761)) >>> 0; h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0; h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
  function tgtAt(g, t, t0) {   // where target practice's target is at time t (ms, the server's clock): the same on every device. About once a second it heads somewhere new, its own way.
    // (v246) t0: when the game started. Before that (and at it) the target hangs still in the middle; from then on it moves, starting from there
    t0 = +t0 || 0; const tt = Math.max(0, t - t0), amp = Math.min(1, tt / 700);
    const SEG = 850, s = Math.floor(tt / SEG), f = (tt - s * SEG) / SEG, L = (g.x0 + 2) * TS, Rr = (g.x1 - 2) * TS, r = k => mgR(g, k);
    const xa = s === 0 ? (L + Rr) / 2 : L + (Rr - L) * r(s * 3 - 3), xb = L + (Rr - L) * r(s * 3), sty = r(s * 3 + 1);
    let e = f * f * (3 - 2 * f);   // (smooth)
    if (sty < 0.22) e = Math.min(1, f / 0.22);   // (a sudden dash)
    else if (sty < 0.4) e = f < 0.5 ? 0 : Math.min(1, (f - 0.5) / 0.15);   // (waits, then darts)
    else if (sty < 0.58) e = f + Math.sin(f * Math.PI * 6) * 0.16 * (1 - f);   // (zigzags)
    else if (sty < 0.72) e = f < 0.6 ? -Math.sin(f / 0.6 * Math.PI) * 0.35 : (f - 0.6) / 0.4;   // (a feint the other way first)
    const x = xa + (xb - xa) * e, y = (g.y0 + 1.4) * TS + amp * (Math.sin(tt / 330) * TS * 0.45 + Math.sin(tt / 910) * TS * 0.25);   // (it bobs as well)
    return { x: Math.max(L, Math.min(Rr, x)), y };
  }
  function shieldAt(g, t, t0) {   // a shield that slides back and forth under the target and stops what it is in the way of (v246: still, in the middle, until the game starts)
    const L = (g.x0 + 2.5) * TS, Rr = (g.x1 - 2.5) * TS, m = (L + Rr) / 2, a = (Rr - L) / 2, sp = 0.9 + mgR(g, 7) * 0.6, tt = Math.max(0, t - (+t0 || 0));
    return { x: m + a * Math.sin(tt / 1000 * sp) * (0.75 + 0.25 * Math.sin(tt / 2300 + g.seed * 3)), y: (g.y1 - 4.6) * TS };
  }
  const MG = { SHOT_MS: 500, BUL_V: 640, BUL_R: 5, PJ_V: 400, PJ_R: 7, PJ_CD: 350, TGT_R: 0.5 * TS, SH_W: 3.2 * TS, SH_H: 0.32 * TS, WIN: 3, PAUSE_MS: 30000, GOAL_W: 3, GOAL_H: 2, LIVES: 3, BALL_V: 700,
    BALL_R: 22, BALL_M: 0.6, GEM_WIN: 5, COIN_H: 60, GEM_H: 4, TAG_MS: 15000, TAG_BACK: 1000, TAG_CD: 3000 };
  /* (v238) which mini games a world really has: the map's own, unless something was built or changed inside one (a world saved before there were mini games keeps
     everything it had, and that game is simply not there), and the ones players built (['mg', column, row, kind, builder]: its marker, in the middle just above the floor) */
  const MGK = ['soc', 'sht', 'tgt', 'gem', 'tag'], MGSZ = { soc: [35, 10], sht: [20, 13], tgt: [18, 9], gem: [20, 9], tag: [30, 11] };   // (v241: a bit smaller, so they fit in more places)
  const MGB_H = 3;   // (v243) the billboard on top of every game: 3 blocks tall, sitting on its roof. Only drawn: nobody bumps into it. It needs open air, so a game only goes where it fits
  function mgBoardR(g) { const aw = g.x1 - g.x0, bw = Math.max(5, Math.min(11, aw - 4)), x0 = g.x0 + ((aw - bw) >> 1); return { x0, x1: x0 + bw, y0: g.y0 - MGB_H, y1: g.y0 }; }
  const MG_LOCK = -9;   // (v243) ['mg', -9, -9, layout, 0] among what was built: the map's mini games were changed in this world, so it keeps this layout from now on, whatever the setting says
  const mgLockOf = L => { for (const q of (L && L.misc) || []) if (Array.isArray(q) && q[0] === 'mg' && q[1] === MG_LOCK && q[2] === MG_LOCK) return q[3] | 0; return -1; };
  function mgRect(k, tx, ty) { const z = MGSZ[k]; if (!z) return null; const x0 = tx - (z[0] >> 1), y1 = ty + 2; return { k, x0, x1: x0 + z[0], y0: y1 - z[1], y1, tx, ty, bx: tx }; }
  function recHit(g, kind, q) {   // does this one thing built lie in (or on the floor of) this game's area?
    const X0 = g.x0, X1 = g.x1, Y0 = g.y0, Y1 = g.y1 + 1, box = (a, b, c, d) => a < X1 && c > X0 && b < Y1 && d > Y0;
    if (!Array.isArray(q)) return false;
    if (kind === 'p') { const tx = Math.floor(q[1] / TS), ty = Math.floor(q[2] / TS); return box(tx, ty, tx + 1, ty + 1); }
    if (kind === 'g') { const h = (q[2] | 0) % 100; return box(q[0], q[1], q[0] + 1, q[1] + Math.max(1, h)) || box(q[3], q[4] - 1, q[3] + 2, q[4]) || (q.length >= 7 && box(q[5], q[6] - 1, q[5] + 2, q[6])); }
    if (kind === 'c') return box(q[0], q[1] - 2, q[0] + 1, q[1]);
    if (kind !== 'm') return false;
    const k = q[0], a = q[1] | 0, b = q[2] | 0;
    if (k === 'mg' || k === 'dc') return false;   /* (v305: a decoration is only to look at: it never takes a game away; nobody can put one inside a game either, see dcInGame) */
    if (k === 'base') { const cx = (a + 0.5) * TS, cy = (b + 0.5) * TS, nx = Math.max(g.x0 * TS, Math.min(g.x1 * TS, cx)), ny = Math.max(g.y0 * TS, Math.min((g.y1 + 1) * TS, cy)); return (nx - cx) ** 2 + (ny - cy) ** 2 < BASE_R * BASE_R; }   // (exactly the test a new base gets)
    if (k === 'tl' || k === 'lav' || k === 'pwr') return box(a, b, a + 1, b + 1);
    if (k === 'see') { const hl = q[3] === 1 ? 5 : 3; return box(a + 1 - hl, b - 2, a + 1 + hl, b); }
    if (k === 'pad') return box(a, b - 1, a + 2, b + 1);
    if (k === 'bnc' || k === 'spr' || k === 'sspr') return box(a, b - 1, a + (k === 'bnc' ? 2 : 1), b + 1);
    if (k === 'por') return box(a, b - 2, a + 2, b) || box(q[3], q[4] - 2, q[3] + 2, q[4]);
    if (k === 'rope') { const r = ropeQ(q); return box(r[0], Math.min(r[1], r[3]) - 1, r[2] + 2, Math.max(r[1], r[3]) + 1); }
    if (k === 'elv') return box(a, b - 2, a + ELV_W, (q[3] | 0) + 1);   // (v255: its whole shaft)
    return false;
  }
  function builtIn(g, L) {
    for (const q of L.props || []) if (recHit(g, 'p', q)) return true;
    for (const q of L.gates || []) if (recHit(g, 'g', q)) return true;
    for (const q of L.cps || []) if (recHit(g, 'c', q)) return true;
    for (const q of L.misc || []) if (recHit(g, 'm', q)) return true;
    return false;
  }
  const lockSet = (map, k) => { k = Math.max(0, Math.min(27, k | 0)); const set = map.gsets[k & 3] || [], n = k < 4 ? 99 : (k >> 2) - 1; return n >= set.length ? set : set.filter(g => (g.r === undefined ? set.indexOf(g) : g.r) < n); };   // (v249: a locked world keeps its layout and how many: see BallMaps.gkSplit)
  const mgNear = (a, b) => a.x0 - 2 < b.x1 && a.x1 + 2 > b.x0 && a.y0 - 1 - MGB_H < b.y1 + 1 && a.y1 + 1 > b.y0 - 1 - MGB_H;   // (v243: billboards included)
  function liveGames(map, L) {
    L = L || {}; const out = [], dels = L.dels || [], lk = mgLockOf(L), set = lk >= 0 && map && map.gsets ? lockSet(map, lk) : map && map.games;
    for (const g0 of set || []) {
      const tx = g0.x0 + ((g0.x1 - g0.x0) >> 1), ty = g0.y1 - 2;
      if (dels.some(d => Array.isArray(d) && d[0] === 'mg' && d[1] === tx && d[2] === ty)) continue;   // (deleted)
      const g = Object.assign({}, g0, { tx, ty, bx: tx }); out.push(g);   // (v247: a map's game always stays; whatever was built in it is taken out of it)
    }
    for (const q of L.misc || []) {
      if (!Array.isArray(q) || q[0] !== 'mg' || q[1] === MG_LOCK) continue;
      const g = mgRect(MGK[q[3] | 0], q[1] | 0, q[2] | 0); if (!g) continue;
      g.own = q[4] >>> 0; g.b = 1; g.seed = hash32('mg' + q[1] + ',' + q[2]);
      if (out.some(o => mgNear(o, g))) continue; out.push(g);   // (v247: whatever is in its way is taken out of it, see setGames)
    }
    return out;
  }
  function mgParts(g) {   // the solid parts a game brings (tiles). Every game is boxed in: a roof, and walls with a window up each side (jump in, jump out). Soccer's goals: a thick crossbar, the wall behind; the shoot-out's cover and ledges; platforms in gem dash and bomb tag
    const out = [], aw = g.x1 - g.x0, mid = g.x0 + (aw >> 1), r = k => mgR(g, k + 40), plat = (cx, y, wd) => { for (let x = cx - (wd >> 1); x < cx - (wd >> 1) + wd; x++) out.push([x, y]); }, blk = (x0, y0, wd, ht) => { for (let x = x0; x < x0 + wd; x++) for (let y = y0; y < y0 + ht; y++) out.push([x, y]); };
    const sill = g.k === 'soc' ? 5 : 2;   // (how high the windows start: over the goals on a soccer field)
    for (let x = g.x0; x < g.x1; x++) out.push([x, g.y0]);
    for (const x of [g.x0, g.x1 - 1]) for (let y = g.y0 + 1; y < g.y1; y++) if (y < g.y1 - sill - 3 || y >= g.y1 - sill) out.push([x, y]);
    if (g.k === 'soc') { for (const a of [g.x0 + 1, g.x1 - 3]) for (let x = a; x < a + 2; x++) { out.push([x, g.y1 - 3]); out.push([x, g.y1 - 4]); } }
    else if (g.k === 'sht') {   // (steel cover to hide behind, ledges to climb)
      for (const side of [-1, 1]) { const off = 3 + Math.floor(r(side + 2) * Math.max(1, (aw >> 1) - 9)), ww = r(side + 5) < 0.5 ? 1 : 2, hh = 2 + Math.floor(r(side + 9) * 2), x0 = side < 0 ? mid - off - ww : mid + off;
        blk(x0, g.y1 - hh, ww, hh);
        const lx = side < 0 ? g.x0 + 3 + Math.floor(r(side + 20) * 2) : g.x1 - 6 - Math.floor(r(side + 20) * 2); plat(lx + 1, g.y1 - 5, 3); }
      plat(mid, g.y1 - 4, 3); plat(mid + (r(30) < 0.5 ? -4 : 4), g.y1 - 8, 4);
    } else if (g.k === 'gem') {   // (platforms at two heights, so the coins can be up high too)
      const xs = [0.2, 0.39, 0.61, 0.8]; xs.forEach((f, i) => plat(g.x0 + Math.round(aw * f), g.y1 - (i % 2 ? 6 : 3), 3));
    } else if (g.k === 'tag') {   // (blocks, steps and platforms to run round)
      blk(g.x0 + Math.round(aw * 0.22) - 1, g.y1 - 2, 2, 2); blk(g.x0 + Math.round(aw * 0.78) - 1, g.y1 - 2, 2, 2);
      plat(g.x0 + 4, g.y1 - 5, 3); plat(g.x1 - 5, g.y1 - 5, 3);
      plat(g.x0 + Math.round(aw * 0.36), g.y1 - 6, 3); plat(g.x0 + Math.round(aw * 0.64), g.y1 - 6, 3);
      plat(g.x0 + Math.round(aw * 0.14), g.y1 - 8, 3); plat(g.x0 + Math.round(aw * 0.86), g.y1 - 8, 3); plat(mid, g.y1 - 9, 4);
    }
    const seen = new Set(); return out.filter(([x, y]) => { const k = x * 4096 + y; if (seen.has(k)) return false; seen.add(k); return x >= g.x0 && x < g.x1 && y >= g.y0 && y < g.y1; });
  }
  function mgObjs(g) {   // the things a game brings that move: crates in the shoot-out, big rolling balls in bomb tag ([kind, x, y]: where each one belongs)
    const aw = g.x1 - g.x0, mid = g.x0 + (aw >> 1);
    const solid = new Set(mgParts(g).map(([x, y]) => x * 4096 + y)), clear = (cx, n) => { for (let d = 0; d < 8; d++) for (const s of [1, -1]) { const x = cx + s * d; let ok = x - n >= g.x0 + 1 && x + n < g.x1 - 1; for (let k = -n; k <= n && ok; k++) for (let y = g.y1 - 3; y < g.y1; y++) if (solid.has((x + k) * 4096 + y)) ok = false; if (ok) return x; } return cx; };   // (v242: never inside a wall or a block)
    const H = k => g.y1 * TS - propDims(k).half - 0.5, X = x => (x + 0.5) * TS, stack = (x, n) => { const out = []; for (let q = 0; q < n; q++) out.push([0, X(x), H(0) - q * (propDims(0).half * 2 + 0.5)]); return out; };   // (v244: crates stacked up, and balls to knock about; every game they go back where they started)
    if (g.k === 'sht') { const a = clear(mid - 3, 1), b = clear(mid + 4, 1); return stack(a, 1).concat(stack(b, 1), [stack(a, 2)[1], stack(b, 2)[1]], [[2, X(clear(g.x0 + Math.round(aw * 0.22), 1)), H(2)], [2, X(clear(g.x0 + Math.round(aw * 0.78), 1)), H(2)]]); }
    if (g.k === 'tag') { const c = clear(g.x0 + Math.round(aw * 0.22), 1); return [[3, X(clear(g.x0 + Math.round(aw * 0.1), 1)), H(3)], [3, X(clear(g.x0 + Math.round(aw * 0.9), 1)), H(3)]].concat(stack(c, 2), stack(clear(g.x0 + Math.round(aw * 0.78), 1), 1), [[2, X(clear(g.x0 + Math.round(aw * 0.3), 1)), H(2)]]); }
    return [];
  }
  const mgKey = g => g.k + ',' + g.x0 + ',' + g.y0 + ',' + g.x1 + ',' + g.y1 + ',' + (g.b ? 1 : 0);
  function mgBallOf(w, g) { const hx = (g.bx + 0.5) * TS, hy = g.y1 * TS - propDims(2).half - 0.5; return w.dyn.find(o => o.kind === 2 && !o.gone && o.mgb === mgKey(g) && Math.abs(o.hx - hx) < 2 && Math.abs(o.hy - hy) < 2) || null; }
  function setGames(w, list) {   // the world takes on this list of games: each one's solid parts and moving things come and go with it. Returns the tiles that changed
    const old = w.games || [], ch = [];
    if (old.length === list.length && old.every((g, i) => mgKey(g) === mgKey(list[i]))) return ch;
    const nk = new Set(list.map(mgKey)), ok = new Set(old.map(mgKey));
    const bars = (g, v) => {
      if (v) { g.fill = []; for (let x = g.x0; x < g.x1; x++) { const i = g.y1 * w.W + x; if (g.y1 < w.H && w.grid[i] === 0) { w.grid[i] = 1; g.fill.push(i); ch.push([x, g.y1]); } } }   // (v241: small gaps in its floor, filled in)
      else if (g.fill) for (const i of g.fill) if (w.grid[i] === 1) { w.grid[i] = 0; ch.push([i % w.W, Math.floor(i / w.W)]); }
      const pp = mgParts(g); for (const [x, y] of pp) { if (x < 0 || x >= w.W || y < 0 || y >= w.H) continue; const i = y * w.W + x; if (v ? w.grid[i] === 0 : w.grid[i] === 1) { w.grid[i] = v ? 1 : 0; ch.push([x, y]); } }
      if (v) {   // (v247) nothing of anybody's stays inside a game: dirt, lava, ice, water, doors, plates, buttons, planks, pads, portals, ropes and power-ups in it are taken out (and come back if the game goes)
        const own = new Set(pp.map(([x, y]) => y * w.W + x)); g.clr = [];
        for (let y = g.y0 + 1; y < g.y1; y++) for (let x = g.x0 + 1; x < g.x1 - 1; x++) { if (x < 0 || x >= w.W || y < 0 || y >= w.H) continue; const i = y * w.W + x; if (own.has(i) || w.grid[i] === 0) continue; g.clr.push([i, w.grid[i]]); w.grid[i] = 0; ch.push([x, y]); }
        const A0 = (g.x0 + 1) * TS, A1 = (g.x1 - 1) * TS, B0 = (g.y0 + 1) * TS, B1 = g.y1 * TS, inA = (x, y) => x > A0 && x < A1 && y > B0 && y < B1, k = mgKey(g), hide = o => { if (!o.gone) { o.gone = true; o.mgGone = k; } };
        for (const o of w.doors) if (o.x + o.w > g.x0 + 1 && o.x < g.x1 - 1 && o.y + o.h > g.y0 + 1 && o.y < g.y1) hide(o);
        for (const o of w.plates.concat(w.btns)) if (inA((o.x + 0.5) * TS, (o.y - 0.5) * TS)) hide(o);
        for (const o of w.see) if (inA(o.cx, o.cy)) hide(o);
        for (const o of w.pads) if (inA((o.x + 1) * TS, (o.y - 0.5) * TS)) hide(o);
        for (const o of w.portals) if (inA(o.a.x, o.a.y - 20) || inA(o.b.x, o.b.y - 20)) hide(o);
        for (const o of w.ropes || []) if (inA(o.ax, o.ay) || inA(o.bx, o.by)) hide(o);
        for (const o of w.elv || []) if (o.x1 > A0 && o.x0 < A1 && o.bot > B0 && o.top - 2 * TS < B1) hide(o);   // (v255)
        for (const o of w.pwrs || []) if (inA(o.x, o.y)) hide(o);
      } else {
        if (g.clr) for (const [i, t] of g.clr) if (w.grid[i] === 0) { w.grid[i] = t; ch.push([i % w.W, Math.floor(i / w.W)]); } g.clr = null;
        const k = mgKey(g); for (const L of [w.doors, w.plates, w.btns, w.see, w.pads, w.portals, w.ropes || [], w.elv || [], w.pwrs || []]) for (const o of L) if (o.mgGone === k) { o.gone = false; o.mgGone = undefined; }
      }
      if (!v) wakeAround(w, g.x0 * TS - 8, (g.y0 - 1) * TS, g.x1 * TS + 8, g.y1 * TS + 8); };
    for (const g of old) if (!nk.has(mgKey(g))) {
      bars(g, false); const k = mgKey(g);
      for (const d of w.dyn) if (d.mgo && d.mgo.startsWith(k + '#') && !d.gone) applyDel(w, ['b', d.uid]);   // (its crates and balls go with it)
      if (g.k !== 'soc') continue; const d = mgBallOf(w, g); if (d) { mgBall(d, false); applyDel(w, ['b', d.uid]); }   // (v243: every field's ball comes and goes with it)
    }
    for (const g of list) if (!ok.has(mgKey(g))) {
      bars(g, true); const k = mgKey(g);
      mgObjs(g).forEach((o, n) => { const key = k + '#' + n, was = w.dyn.find(d => d.mgo === key); if (was) { if (was.gone) { was.gone = false; mgHome(w, was); was.nap = true; } return; } const d = addProp(w, o[0], o[1], o[2]); d.mgo = key; d.mgh = [o[1], o[2]]; d.nap = true; });   // (built again in the same place: the same things as before, so their numbers are the same on every device)
      if (g.k === 'soc' && !mgBallOf(w, g)) { const old = w.dyn.find(o => o.mgb === k && o.gone); if (old) { old.gone = false; old.nap = true; } else { const d = addProp(w, 2, (g.bx + 0.5) * TS, g.y1 * TS - propDims(2).half - 0.5); d.mgb = k; d.nap = true; } }
    }
    w.games = list; w.gamesV = (w.gamesV | 0) + 1;
    for (const d of w.dyn) if (d.sb >= 0) { d.sb = -1; mgBall(d, false); }
    list.forEach((g, i) => { if (g.k !== 'soc') return; const d = mgBallOf(w, g); if (d) { const fresh = d.r !== MG.BALL_R; d.sb = i; mgBall(d, true, g); if (fresh) mgHome(w, d); } });
    return ch;
  }
  function mgBall(d, on, g) {   // a soccer ball: bigger and lighter than an ordinary ball, and lively; back to an ordinary ball when its field is not there
    if (on) { if (d.r0 === undefined) { d.r0 = d.r; d.m0m = d.m; } d.r = MG.BALL_R; d.m = MG.BALL_M; d.mgh = [(g.bx + 0.5) * TS, g.y1 * TS - MG.BALL_R - 0.5]; }
    else if (d.r0 !== undefined) { d.r = d.r0; d.m = d.m0m; d.mgh = null; }
    d.im = undefined; d.ii = undefined;
  }
  function mgWhy(w, k, tx, ty, L, cps, all) {   // can a new mini game go here? { why: '' when it can, otherwise why not; bad: the tiles at fault, pts: the things in the way } (all: find every one, for the picture; otherwise stop at the first)
    const g = mgRect(k, tx, ty), res = { why: '', bad: [], pts: [] }, no = (why) => { if (!res.why) res.why = why; return !all; };
    if (!g) { res.why = 'bad'; return res; }
    if (g.x0 < 3 || g.x1 > w.W - 3 || g.y0 < 3 + MGB_H || g.y1 >= w.H - 1) { res.why = 'edge'; return res; }
    { let gaps = 0, run = 0, worst = 0; const gx = [];   // (the floor: dirt or ice, with at most a few small gaps, which the game fills in; never lava or water)
      for (let x = g.x0; x < g.x1; x++) { const t = tile(w, x, g.y1); if (t === 1 || t === 3) { run = 0; continue; } if (t !== 0) { res.bad.push([x, g.y1]); if (no('flat')) return res; continue; } gaps++; run++; worst = Math.max(worst, run); gx.push([x, g.y1]); }
      if (gaps > Math.floor((g.x1 - g.x0) * 0.3) || worst > 4) { for (const q of gx) res.bad.push(q); if (no('flat')) return res; } else res.fill = gx; }
    for (let y = g.y0; y < g.y1; y++) for (let x = g.x0; x < g.x1; x++) if (tile(w, x, y) !== 0) { res.bad.push([x, y]); if (no('room')) return res; }
    { const bb = mgBoardR(g); for (let y = bb.y0; y < bb.y1; y++) for (let x = bb.x0; x < bb.x1; x++) if (tile(w, x, y) !== 0) { res.bad.push([x, y]); if (no('room')) return res; } }   // (v243: and open air for its billboard on top)
    if ((w.games || []).some(o => mgNear(o, g))) { if (no('game')) return res; }
    const A0 = g.x0 * TS, A1 = g.x1 * TS, B0 = g.y0 * TS, B1 = (g.y1 + 1) * TS, inA = (x, y) => x > A0 && x < A1 && y > B0 && y < B1, at = (x, y) => { res.pts.push([x, y]); return no('thing'); };
    for (const z of noBuild(w)) { const nx = Math.max(A0, Math.min(A1, z.cx)), ny = Math.max(B0, Math.min(B1, z.cy)); if ((nx - z.cx) ** 2 + (ny - z.cy) ** 2 < z.r * z.r) { res.pts.push([nx, ny]); if (no('zone')) return res; } }
    for (const o of w.doors) if (!o.gone && o.x + o.w > g.x0 && o.x < g.x1 && o.y + o.h > g.y0 - 2 && o.y < g.y1 + 1 && at((o.x + 0.5) * TS, (o.y + o.h / 2) * TS)) return res;
    for (const o of w.plates.concat(w.btns)) if (!o.gone && inA((o.x + 0.5) * TS, (o.y - 0.5) * TS) && at((o.x + 0.5) * TS, (o.y - 0.5) * TS)) return res;
    for (const o of w.see) if (!o.gone && inA(Math.max(A0 + 1, Math.min(A1 - 1, o.cx)), o.cy) && o.cx + o.hl > A0 && o.cx - o.hl < A1 && at(Math.max(A0 + 1, Math.min(A1 - 1, o.cx)), o.cy)) return res;
    for (const o of w.pads) if (!o.gone && inA((o.x + 1) * TS, (o.y - 0.5) * TS) && at((o.x + 1) * TS, (o.y - 0.5) * TS)) return res;
    for (const o of w.portals) for (const e of [o.a, o.b]) if (!o.gone && inA(e.x, e.y - 20) && at(e.x, e.y - 20)) return res;
    for (const o of w.ropes || []) if (!o.gone && o.bx > A0 && o.ax < A1 && Math.max(o.ay, o.by) > B0 && Math.min(o.ay, o.by) < B1 && at(Math.max(A0, Math.min(A1, (o.ax + o.bx) / 2)), (o.ay + o.by) / 2)) return res;
    for (const o of w.pwrs || []) if (!o.gone && inA(o.x, o.y) && at(o.x, o.y)) return res;
    for (const o of w.elv || []) if (!o.gone && o.x1 > A0 && o.x0 < A1 && o.bot > B0 && o.top - 2 * TS < B1 && at(Math.max(A0 + 1, Math.min(A1 - 1, (o.x0 + o.x1) / 2)), Math.max(B0 + 1, Math.min(B1 - 1, (o.top + o.bot) / 2)))) return res;
    for (const c of (cps || []).concat((w.map && w.map.checkpoints) || [])) if (c && c[0] > -1000 && inA((c[0] + 0.5) * TS, (c[1] - 0.5) * TS) && at((c[0] + 0.5) * TS, (c[1] - 0.5) * TS)) return res;
    if (L && builtIn(g, L) && no('thing')) return res;
    return res;
  }
  const mgFits = (w, k, tx, ty, L, cps) => mgWhy(w, k, tx, ty, L, cps).why;
  function mgNearest(w, k, tx, ty, L, cps) {   // the nearest place it does fit (rows and columns of tiles), or null: for showing the way
    let best = null, bs = 1e9;
    for (let dy = -6; dy <= 6; dy++) for (let dx = -60; dx <= 60; dx++) { const sc = Math.abs(dx) + Math.abs(dy) * 3; if (sc >= bs) continue; if (!mgFits(w, k, tx + dx, ty + dy, L, cps)) { best = [tx + dx, ty + dy]; bs = sc; } }
    return best;
  }
  const recInGames = (w, kind, q) => (w.games || []).some(g => recHit(g, kind, q));   // (anything new built in a game is turned away)
  /* (v238) the mini games' rules: the same on the server and in a game played alone. Nothing here ever moves a player or stops one: it only looks where they are */
  /* (v246) the winner's fountain: from one spot in the middle of the floor, 5 to 15 coins (and now and then a diamond or two) spout up over half a second, a block or two high,
     land, bounce once and then float just above the ground, as many as like in one spot. Every screen plays the same flight from these numbers */
  const MGF_G = 1500, MGF_HOVER = 15;
  function mgFountain(w, s, now) {
    const g = s.g, cx = (g.x0 + g.x1) / 2 * TS, fy = g.y1 * TS, y0 = fy - MGF_HOVER, n = 5 + Math.floor(Math.random() * 11), nd = Math.random() < 0.35 ? (Math.random() < 0.3 ? 2 : 1) : 0, out = [];
    const free = x => { const tx = Math.floor(x / TS); return tx > g.x0 && tx < g.x1 - 1 && tile(w, tx, g.y1 - 1) === 0; };
    for (let q = 0; q < n + nd; q++) {
      const h = TS * (1 + Math.random()), vy = -Math.sqrt(2 * MGF_G * h), t1 = 2 * -vy / MGF_G, t2 = 2 * (-vy * 0.32) / MGF_G, side = Math.random() < 0.5 ? -1 : 1;
      let xf = cx + side * (20 + Math.random() * 5 * TS); xf = Math.max((g.x0 + 1.6) * TS, Math.min((g.x1 - 1.6) * TS, xf));
      for (let k = 0; k < 40 && !free(xf); k++) xf += xf > cx ? -TS / 2 : TS / 2;   // (never inside a block of the game)
      const dl = Math.round(q * 500 / (n + nd)), vx = (xf - cx) / (t1 + 0.6 * t2);
      out.push({ n: ++s.did, v: q >= n ? 'g' : 'c', sx: Math.round(cx), sy: Math.round(y0), vx: Math.round(vx), vy: Math.round(vy), dl, x: Math.round(xf), y: Math.round(y0), land: now + dl + (t1 + t2) * 1000 });
    }
    return out;
  }
  /* (v250) a jackpot bursts into a huge fountain of coins (and its diamonds) for anybody to grab: it starts a little above the chest (never inside
     whoever opened it), sprays up high and all around, and each piece flies until it lands on ground (bouncing off walls), or falls off an edge and
     is gone. Each record: [n, kind 'c'/'g', worth, start x, start y, start vy, rest x, rest y, delay ms, flight ms, lost 0/1] */
  const JF_G = 1500, JF_HOVER = 15;
  /* (v270) what digging uncovers (BallMaps.digLoot: 1 a coin, 2 a five, 3 a diamond): one piece like a jackpot's, hopping up out of the hole and floating there until somebody takes it */
  const digPiece = (n, tx, ty, k) => { const x = (tx + 0.5) * TS, y = (ty + 0.5) * TS + 2; return [n, k === 3 ? 'g' : 'c', k === 2 ? 5 : 1, x, y, -300, x, y, 0, 420, 0]; };
  function jackFountain(w, x, y, c, d, n0, rnd) {
    rnd = rnd || Math.random; c = Math.max(0, c | 0); d = Math.max(0, d | 0);
    const nc = c ? Math.max(1, Math.min(140, Math.round(c / 8))) : 0, nd = Math.min(d, 50), all = nc + nd, out = []; let n = n0 | 0;
    const solid = (px, py) => BSOLID(tile(w, Math.floor(px / TS), Math.floor(py / TS)));
    let sy = y - 2.5 * TS; if (solid(x, sy)) sy = y - TS; if (solid(x, sy)) sy = y;
    for (let q = 0; q < all; q++) {
      const gem = q >= nc, worth = gem ? Math.floor(d / nd) + (q - nc < d % nd ? 1 : 0) : Math.floor(c / nc) + (q < c % nc ? 1 : 0);
      let px = x, py = sy, vx = (rnd() < 0.5 ? -1 : 1) * (150 + rnd() * 470), vy = -(620 + rnd() * 820); const vy0 = vy   /* (always some speed sideways: nothing falls straight back onto whoever opened it) */, dl = Math.round(q * 900 / all);
      let t = 0, lost = 1, rx = px, ry = py; const dt = 1 / 60;
      for (; t < 7; t += dt) {
        let nx = px + vx * dt; if (solid(nx, py)) { vx = -vx * 0.35; nx = px; }
        vy += JF_G * dt; let ny = py + vy * dt;
        if (vy < 0 && solid(nx, ny - 6)) { vy = 0; ny = py; }
        if (tile(w, Math.floor(nx / TS), Math.floor(ny / TS)) === 2) { px = nx; py = ny; t += dt; break; }   // (v261: into lava: it is gone there, never lying in it. Water is fine: it sinks to the bottom)
        if (vy > 0 && solid(nx, ny + 6)) { const ty = Math.floor((ny + 6) / TS); rx = nx; ry = ty * TS - JF_HOVER; lost = 0; t += dt; break; }
        px = nx; py = ny; if (py > killYAt(w, px) + 2 * TS || px < -OOB * TS || px > (w.W + OOB) * TS) { rx = px; ry = py; break; }
      }
      if (lost) { rx = px; ry = py; }   // (gone: off the world, or into lava)
      if (!lost && tile(w, Math.floor(rx / TS), Math.floor(ry / TS)) === 2) lost = 1;   // (v261: landed right at the edge of lava, where it would lie in it: gone too)
      out.push([++n, gem ? 'g' : 'c', worth, Math.round(x), Math.round(sy), Math.round(vy0), Math.round(rx), Math.round(ry), dl, Math.round(t * 1000), lost]);
    }
    return out;
  }
  const mgSig = G => hash32((G || []).map(mgKey).join(';')) >>> 0;   // (v246: which games, in which order: every mini game message carries it, so a screen that has a different list never applies one game's news to another)
  const mgDropRec = o => [o.n, o.v, o.sx, o.sy, o.vx, o.vy, o.dl, o.x, o.y, Math.max(0, Math.round(o.land - Date.now()))];
  function mgSpots(w, g) {   // gem dash: where a coin can appear (open air, with something to stand on a short jump below)
    const out = []; for (let y = g.y0 + 1; y < g.y1; y++) for (let x = g.x0 + 1; x < g.x1 - 1; x++) { if (tile(w, x, y) !== 0) continue; let st = 0; for (let k = 1; k <= 2 && !st; k++) { const t = tile(w, x, y + k); if (t === 1 || t === 3) st = k; } if (st) out.push([(x + 0.5) * TS, (y + 0.5) * TS]); }
    return out;
  }
  function mgNew(w) { return gamesOf(w).map((g, i) => ({ g, i, k: g.k, key: mgKey(g), L: 0, R: 0, lastIn: -1e15, rsAt: 0, sc: new Map(), fire: new Map(), face: new Map(), lj: new Map(), shots: [], pz: 0, wn: '', bid: 0, ws: 0,
    item: null, next: 0, cnt: 0, spots: mgSpots(w, g), drops: [], did: 0, kick: -1, st: 0, cd: 0, bars: new Map(), lives: new Map(), h: -1, hs: 0, nb: null, dirty: false })); }
  function mgHome(w, d) {   // a game's ball or crate back where it belongs, at once (every screen puts it there, never draws it flying back)
    const h = d.mgh; d.x = h ? h[0] : d.hx; d.y = h ? h[1] : d.hy; d.vx = d.vy = 0; d.av = 0; d.rot = 0; d.burn = 0; d.nap = false; d.sleep = false; d.rest = 0; d.st = 0; d.tpT = w.tick || 0; d.px = d.x; d.py = d.y; d.ownT = 0; d.mgHold = Date.now() + 700;
  }
  function mgHide(w, d) { if (d.burn >= 1e9 && d.x < -9e4) return; d.burn = 1e9; d.x = d.y = -99999; d.vx = d.vy = 0; d.av = 0; d.st = 0; d.tpT = w.tick || 0; d.px = d.x; d.py = d.y; d.ownT = 0; d.mgHold = Date.now() + 700; }   // (the soccer ball, put away: between games)
  const mgCap = (caps, tag, now) => { let c = caps.get(tag); if (!c || now - c.t > 3600e3) { c = { t: now, c: 0, g: 0 }; caps.set(tag, c); } return c; };
  function mgState(s) { return { k: 'st', i: s.i, st: s.st, cd: s.cd, h: s.h, hs: s.hs, b: [...s.bars], lv: [...s.lives] }; }
  const MG_NEED = { soc: 1, tgt: 1, gem: 1, sht: 2, tag: 2 };
  function mgStep(M, w, pl, now, out, caps) {   // pl: the players really playing, { id, x, y, vx, land (came down just now), name, tag }. out: what happened, for everybody's screens. caps: what each player has earned lately
    // Every game goes the same way: waiting (for 1 player, or 2 in the shoot-out and bomb tag), a 3 second countdown, the game, a winner shown for 10 seconds (whoever stays or goes), then everything starts over
    const hf = MG.BALL_R;
    for (const s of M) {
      const g = s.g, x0 = g.x0 * TS, x1 = g.x1 * TS, y0 = g.y0 * TS, y1 = g.y1 * TS;
      const ins = []; for (const p of pl) if (inGame(g, p.x, p.y)) ins.push(p);
      if (ins.length) s.lastIn = now;
      const here = new Set(); for (const p of ins) here.add(p.id);
      for (const d of w.dyn) if (d.mgo && d.mgo.startsWith(s.key + '#') && !d.gone && (d.burn > 0 || d.x < x0 || d.x > x1 || d.y < y0 || d.y > y1 + TS)) mgHome(w, d);   // (a crate or ball got out: back where it belongs)
      const ball = s.k === 'soc' ? (s.d && !s.d.gone && s.d.sb === s.i ? s.d : (s.d = w.dyn.find(o => o.sb === s.i && !o.gone))) : null;
      const reset = () => {   // (everything back to the start: no scores, nothing flying, the ball put away)
        s.drops = []; s.kick = -1; for (const d of w.dyn) if (d.mgo && d.mgo.startsWith(s.key + '#') && !d.gone) mgHome(w, d);   // (v244: the crates and balls back where they started, every game)
        s.st = 0; s.cd = 0; s.sc.clear(); s.shots.length = 0; s.item = null; s.next = 0; s.bars.clear(); s.lives.clear(); s.h = -1; s.nb = null; s.L = s.R = 0; s.rsAt = 0; s.fire.clear(); s.lj.clear(); s.dirty = false;
        if (ball) mgHide(w, ball); out.push({ k: 'rs', i: s.i }, mgState(s));
      };
      const win = (id, extra) => { const who = ins.find(p => p.id === id); s.wid = id; s.pz = now + MG.PAUSE_MS; s.shots.length = 0; s.item = null; s.wn = who && who.name || ''; if (ball) mgHide(w, ball); out.push(Object.assign({ k: 'win', i: s.i, id, name: s.wn }, extra || {}));
        s.drops = mgFountain(w, s, now); out.push({ k: 'drop', i: s.i, d: s.drops.map(mgDropRec) }); };   // (v246: a win makes a fountain of coins (and maybe a diamond or two) for anybody to grab)
      if (s.pz) { if (ball) mgHide(w, ball);
        for (let j = s.drops.length - 1; j >= 0; j--) { const o = s.drops[j]; if (now < o.land) continue; const p = pl.find(q => (q.x - o.x) ** 2 + (q.y - o.y) ** 2 < (R + 14) ** 2); if (!p) continue; s.drops.splice(j, 1);   // (only once it has landed)
          let rw = 0; if (caps) { const c = mgCap(caps, p.tag || p.id, now); if (o.v === 'g' ? c.g < MG.GEM_H : c.c < MG.COIN_H) { if (o.v === 'g') c.g++; else c.c++; rw = 1; } } out.push({ k: 'dg', i: s.i, n: o.n, id: p.id, rw, v: o.v, x: o.x, y: o.y }); }   // (anybody: a coin (or a diamond) each, up to so many an hour)
        if (now < s.pz) continue; s.pz = 0; reset(); }   // (the winner's ten seconds: nothing happens, the countdown runs on whoever stays or goes)
      if (s.st === 0) { if (s.dirty) reset(); if (ball) mgHide(w, ball); if (ins.length >= MG_NEED[s.k]) { s.st = 1; s.cd = now + MG.TAG_CD; out.push(mgState(s)); } continue; }
      if (s.st === 1) {
        if (ins.length < MG_NEED[s.k]) { s.st = 0; out.push(mgState(s)); continue; }
        if (now < s.cd) continue;
        if (ball) { const hx = ball.mgh ? ball.mgh[0] : ball.hx, hy = ball.mgh ? ball.mgh[1] : ball.hy; if (ins.some(p => Math.hypot(p.x - hx, p.y - hy) < R + hf + 8)) { s.cd = now + 400; continue; } mgHome(w, ball); }   // (the ball comes back only where nobody is standing)
        s.st = 2; s.dirty = true;
        if (s.k === 'tag') { s.bars = new Map(ins.map(p => [p.id, MG.TAG_MS])); s.h = ins[Math.floor(Math.random() * ins.length)].id; s.hs = now; s.nb = null; }
        if (s.k === 'sht') s.lives = new Map(ins.map(p => [p.id, MG.LIVES]));
        out.push(mgState(s)); continue;
      }
      // playing
      if (!ins.length && now - s.lastIn > 1500) { reset(); continue; }   // (everybody left: it all starts over)
      if (s.k === 'soc') {
        if (!ball) continue;
        for (const p of ins) if ((p.x - ball.x) ** 2 + (p.y - ball.y) ** 2 < (R + MG.BALL_R + 8) ** 2) s.kick = p.id;   // (v244: who touched the ball last: the one who scores the winning goal wears the crown)
        const sp = Math.hypot(ball.vx, ball.vy); if (sp > MG.BALL_V) { ball.vx *= MG.BALL_V / sp; ball.vy *= MG.BALL_V / sp; }   // (never so fast it could slip through a crossbar)
        if (s.rsAt) { if (now >= s.rsAt) { const hx = ball.mgh ? ball.mgh[0] : ball.hx, hy = ball.mgh ? ball.mgh[1] : ball.hy; if (ins.some(p => Math.hypot(p.x - hx, p.y - hy) < R + hf + 8)) s.rsAt = now + 300; else { s.rsAt = 0; mgHome(w, ball); } } continue; }   // (a goal: the ball sits in the net a moment, then goes back to the middle, when nobody is in the way)
        if (ball.burn > 0 || ball.x < x0 || ball.x > x1 || ball.y < y0 || ball.y > y1 || tile(w, Math.floor(ball.x / TS), Math.floor(ball.y / TS)) === 1) { mgHome(w, ball); out.push({ k: 'srs', i: s.i, L: s.L, R: s.R }); continue; }   // (out through a window: back to the middle, the game goes on)
        const inL = ball.x < x0 + MG.GOAL_W * TS - hf * 0.9, inR = ball.x > x1 - MG.GOAL_W * TS + hf * 0.9;   // (all the way into the net)
        if ((inL || inR) && ball.y > y1 - MG.GOAL_H * TS + hf * 0.4) {
          const side = inL ? 1 : 0; if (side) s.R++; else s.L++; s.rsAt = now + 1000;   // (in the left goal: a point for the right side, whose lights are over the right goal)
          if (s.L >= MG.WIN || s.R >= MG.WIN) { s.ws = side; win(ins.some(p => p.id === s.kick) ? s.kick : -1, { k: 'swin', side }); } else out.push({ k: 'goal', i: s.i, side, L: s.L, R: s.R });
        }
        continue;
      }
      if (s.k === 'tag') {   // bomb tag: the one holding the bomb watches their bar run down; touch somebody to hand it over (no handing it straight back); a bar that runs out goes off, and that player is out. Last one left wins
        let ch = false;
        for (const id of [...s.bars.keys()]) if (!here.has(id)) { s.bars.delete(id); ch = true; if (id === s.h) s.h = -1; }   // (leaving: out, for this whole game)
        if (s.h !== -1 && now - s.hs >= s.bars.get(s.h)) { s.bars.delete(s.h); out.push({ k: 'boom', i: s.i, id: s.h }); s.h = -1; ch = true; }
        if (s.bars.size <= 1) { const wid = s.bars.size ? [...s.bars.keys()][0] : null; if (wid !== null && here.has(wid)) win(wid); else reset(); s.h = -1; out.push(mgState(s)); continue; }
        if (s.h === -1) { const a = [...s.bars.keys()]; s.h = a[Math.floor(Math.random() * a.length)]; s.hs = now; s.nb = null; ch = true; }
        else if (now - s.hs > 200) {
          const hp = ins.find(p => p.id === s.h);
          if (hp) for (const p of ins) { if (p.id === s.h || !s.bars.has(p.id) || (s.nb && s.nb.from === p.id && now - s.nb.at < MG.TAG_BACK)) continue;
            if ((p.x - hp.x) ** 2 + (p.y - hp.y) ** 2 < (2 * R + 2) ** 2) { s.bars.set(s.h, s.bars.get(s.h) - (now - s.hs)); out.push({ k: 'pass', i: s.i, from: s.h, to: p.id }); s.nb = { from: s.h, at: now }; s.h = p.id; s.hs = now; ch = true; break; } }   // (really touching)
        }
        if (ch) out.push(mgState(s));
        continue;
      }
      if (s.k === 'sht') {   // the shoot-out: everybody starts with 3 lives; each hit costs one; out of lives, you stop shooting. Leave and you are out. The last one with lives left wins
        let ch = false;
        for (const id of [...s.lives.keys()]) if (!here.has(id) && s.lives.get(id) > 0) { s.lives.set(id, 0); out.push({ k: 'out', i: s.i, id }); ch = true; }
        const alive = [...s.lives].filter(([, n]) => n > 0).map(([id]) => id);
        if (alive.length <= 1) { const wid = alive.length ? alive[0] : s.last; if (wid !== undefined && here.has(wid)) win(wid); else reset(); out.push(mgState(s)); continue; }   // (both out at once: the last shot wins it)
        if (ch) out.push(mgState(s));
        for (const p of ins) {
          if (!(s.lives.get(p.id) > 0)) continue;   // (out, or came in after the start: watching this one)
          if (Math.abs(p.vx) > 20) s.face.set(p.id, p.vx > 0 ? 1 : -1); else if (!s.face.has(p.id)) s.face.set(p.id, p.x < (x0 + x1) / 2 ? 1 : -1);
          let t = s.fire.get(p.id); if (t === undefined) t = now + 250;
          if (now >= t) { const f = s.face.get(p.id), b = { n: ++s.bid, id: p.id, x: p.x + f * (R + 3), y: p.y, vx: f * MG.BUL_V, t: now, lx: p.x }; s.shots.push(b); out.push({ k: 'bul', i: s.i, b: b.n, id: p.id, x: Math.round(b.x), y: Math.round(b.y), vx: b.vx, t: now }); t = Math.max(t + MG.SHOT_MS, now); }
          s.fire.set(p.id, t);
        }
        const objs = w.dyn.filter(d => d.mgo && d.mgo.startsWith(s.key + '#') && !d.gone);
        for (let j = s.shots.length - 1; j >= 0; j--) {
          const b = s.shots[j], x = b.x + b.vx * (now - b.t) / 1000, a = Math.min(b.lx, x), c = Math.max(b.lx, x), rr = R + MG.BUL_R; b.lx = x;
          let hit = null; for (const p of ins) if (p.id !== b.id && s.lives.get(p.id) > 0 && Math.abs(p.y - b.y) < rr && p.x > a - rr && p.x < c + rr) { hit = p; break; }
          if (hit) { s.shots.splice(j, 1); const n = s.lives.get(hit.id) - 1; s.lives.set(hit.id, n); out.push({ k: 'hit', i: s.i, b: b.n, id: b.id, v: hit.id, lv: n }); if (n <= 0) { out.push({ k: 'out', i: s.i, id: hit.id }); s.last = b.id; } continue; }
          if (x < x0 || x > x1 || mgSolidOn(w, b, a, c) || objs.some(d => { const e = d.r || d.hw, f = d.r || d.hh; return Math.abs(d.y - b.y) < f + MG.BUL_R && d.x + e + MG.BUL_R > a && d.x - e - MG.BUL_R < c; })) { s.shots.splice(j, 1); out.push({ k: 'x', i: s.i, b: b.n }); }
        }
        continue;
      }
      // target practice and gem dash: a score for each player inside, lost when they leave
      let gone = false; for (const id of s.sc.keys()) if (!here.has(id)) { s.sc.delete(id); gone = true; }
      for (const id of s.lj.keys()) if (!here.has(id)) s.lj.delete(id);
      if (gone) out.push({ k: 'sc', i: s.i, s: [...s.sc] });
      const score = (b, extra) => {
        if (!here.has(b.id)) { out.push({ k: 'x', i: s.i, b: b.n }); return; } const n = (s.sc.get(b.id) || 0) + 1; s.sc.set(b.id, n); out.push(Object.assign({ i: s.i, b: b.n, id: b.id, n }, extra));
        if (n >= MG.WIN) win(b.id);
      };
      if (s.k === 'tgt') {
        for (const p of ins) {
          if (!p.land || p.y < y1 - 1.6 * TS || now - (s.lj.get(p.id) || -1e15) < MG.PJ_CD) continue;   // (came down on the floor: the block under them fires; then it has to load again)
          s.lj.set(p.id, now); const bx = Math.max(g.x0 + 1, Math.min(g.x1 - 2, Math.floor(p.x / TS))), b = { n: ++s.bid, id: p.id, x: (bx + 0.5) * TS, y: y1 - 4, t: now, ly: y1 - 4 };
          s.shots.push(b); out.push({ k: 'pj', i: s.i, b: b.n, id: p.id, x: b.x, y: b.y, t: now });
        }
        const tg = tgtAt(g, now, s.cd), sh = shieldAt(g, now, s.cd);
        for (let j = s.shots.length - 1; j >= 0; j--) {
          const b = s.shots[j], y = b.y - MG.PJ_V * (now - b.t) / 1000, top = Math.min(b.ly, y), bot = Math.max(b.ly, y); b.ly = y;
          if (Math.abs(b.x - sh.x) < MG.SH_W / 2 + MG.PJ_R && top < sh.y + MG.SH_H / 2 + MG.PJ_R && bot > sh.y - MG.SH_H / 2 - MG.PJ_R) { s.shots.splice(j, 1); out.push({ k: 'x', i: s.i, b: b.n, sh: 1 }); continue; }
          const dx = b.x - tg.x, rr = MG.TGT_R + MG.PJ_R, cy = Math.max(top, Math.min(bot, tg.y));
          if (dx * dx + (cy - tg.y) ** 2 < rr * rr) { s.shots.splice(j, 1); score(b, { k: 'thit' }); if (s.pz) break; continue; }
          if (y < y0 + TS) { s.shots.splice(j, 1); continue; }
          { let hitT = false; for (let yy = bot; yy >= top - 0.1 && !hitT; yy -= 8) { const t = tile(w, Math.floor(b.x / TS), Math.floor(Math.max(top, yy - MG.PJ_R) / TS)); hitT = t === 1 || t === 3; } if (hitT) { s.shots.splice(j, 1); out.push({ k: 'x', i: s.i, b: b.n }); } }   // (v243: into a platform or the roof: gone, never through it)
        }
      } else if (s.k === 'gem') {   // gem dash: one coin at a time somewhere in the arena (every tenth a diamond); whoever touches it first has it, for real
        if (s.item && now - (s.item.t || now) > 7000) { s.item = null; s.next = now; }   // (v246: nobody got it in 7 seconds (out of reach, or behind something): it moves at once, never a long wait)
        if (!s.item) { if (!s.next) s.next = now + 600; if (now >= s.next && s.spots.length) { s.cnt++; const near = s.spots.filter(sp => ins.some(p => Math.abs(p.x - sp[0]) < 16 * TS && Math.abs(p.y - sp[1]) < 6 * TS)), pool = near.length && Math.random() < 0.7 ? near : s.spots;   // (mostly somewhere near a player)
          const sp = pool[Math.floor(Math.random() * pool.length)], rv = Math.random(); s.item = { t: now, x: sp[0], y: sp[1], v: s.cnt % 12 === 0 ? 'g' : rv < 0.62 ? 'c' : rv < 0.74 ? '5' : rv < 0.87 ? 's' : 'f', n: s.cnt }; s.next = 0; out.push({ k: 'gs', i: s.i, x: s.item.x, y: s.item.y, v: s.item.v, n: s.item.n }); } continue; }
        const it = s.item; let got = null; for (const p of ins) if ((p.x - it.x) ** 2 + (p.y - it.y) ** 2 < (R + 15) ** 2) { got = p; break; }
        if (!got) continue;
        s.item = null; s.next = now + 500 + Math.floor(Math.random() * 600);
        const n = (s.sc.get(got.id) || 0) + 1; s.sc.set(got.id, n);
        let rw = 0; if (caps && (it.v === 'c' || it.v === '5' || it.v === 'g')) { const c = mgCap(caps, got.tag || got.id, now); if (it.v === 'g') { if (c.g < MG.GEM_H) { c.g++; rw = 1; } } else { const a = Math.min(it.v === '5' ? 5 : 1, MG.COIN_H - c.c); if (a > 0) { c.c += a; rw = a; } } }   // (rw: how many it really gave: a five-coin is worth 5)   // (it really goes in your wallet, up to so much an hour: a game, not a mine)
        out.push({ k: 'gp', i: s.i, id: got.id, v: it.v, n, rw, x: it.x, y: it.y });
        if (n >= MG.GEM_WIN) win(got.id);
      }
    }
  }
  function mgSolidOn(w, b, a, c) { for (let x = a; x <= c + 0.1; x += 8) { const t = tile(w, Math.floor(Math.min(x, c) / TS), Math.floor(b.y / TS)); if (t === 1 || t === 3) return true; } return false; }   // (a shot along a..c at its height: anything solid in the way?)
  function mgSnap(M, now) { return M.map(s => ({dr: s.pz > now ? s.drops.map(mgDropRec) : [],  wid: s.pz > now ? s.wid : null, st: s.st, cd: s.cd, pz: s.pz > now ? s.pz : 0, wn: s.pz > now ? s.wn : '', ws: s.ws | 0, L: s.L, R: s.R, sc: [...s.sc], h: s.h, hs: s.hs, b: [...s.bars], lv: [...s.lives], item: s.item ? [s.item.x, s.item.y, s.item.v, s.item.n] : null })); }   // (for someone just arriving: the round, lights, scores, lives, the bomb and the coin; never what is flying)
  function zoneC(o, px, py, m, own) { const z = noBuild(o); for (let i = 0; i < z.length; i++) { const q = z[i]; if (own !== undefined && q.k === 'b' && (q.o >>> 0) === (own >>> 0)) continue; const dx = px - q.cx, dy = py - q.cy, rr = (q.rb !== undefined ? q.rb : q.r) + (m || 0);   /* (v289: rb, in a private game: things only ever burn inside the usual size) */ if (dx * dx + dy * dy <= rr * rr) return true; } return false; }   // (the circles only: what burns things)
  function zoneP(o, px, py, m, own) { if (mgIn0(o, px, py)) return true; const z = noBuild(o), mine = own !== undefined && !(o.zn && o.zn.own === 0);   /* (v288: with the rule that nobody builds in a base, its owner's own base counts for them too) */ for (let i = 0; i < z.length; i++) { const q = z[i]; if (mine && q.k === 'b' && (q.o >>> 0) === (own >>> 0)) continue; const dx = px - q.cx, dy = py - q.cy, rr = q.r + (m || 0); if (dx * dx + dy * dy <= rr * rr) return true; } return false; }   // (own: a player's own base does not count for them)
  function burnZone(w, d) {   // does this thing burn up where it is? Always in the circles at the start and the finish; in a player's base, anything that is not theirs (the server decides that in a shared world)
    if (zoneC(zmap(w), d.x, d.y, 0)) return true;
    if (!d.mgo && !(d.sb >= 0) && d.x > -9e4 && mgInside(w, d.x, d.y)) return true;   // (v242: anything that is not a game's own, inside a game's walls, burns up)
    if (w.follow || !w.bases || !w.bases.length) return false;
    for (const b of w.bases) { const dx = d.x - b.cx, dy = d.y - b.cy, br = w.znSoft ? Math.min(b.r, BASE_R) : b.r; if (dx * dx + dy * dy <= br * br && (d.ownTag >>> 0) !== (b.o >>> 0)) return true; }
    return false;
  }
  /* ---------- (v305) decorations ----------
     Trees, bushes, flowers, grass, rocks, fences, mushrooms and lights that anybody puts down, only to look at: nothing touches them or stands on them, and they
     belong to nobody (they are never in the owner book), so anybody can take one away and they never count against anybody's base or limits. A record is
     ['dc', column, row, type]: the row is the block it stands on (a hanging lantern or vines: the open block right under the ground they hang from), so one that stands
     and one that hangs are never on the same block. One to a block. How it looks comes from where it
     stands (game: decoDraw in src/p6.js): under water a tree is kelp, in a desert a cactus, in the snow a pine, and so on. Kept as w.dcs (column,row -> [x, y, type]) */
  const DC = { 1: ['tree', 0], 2: ['tree', 1], 3: ['tree', 2], 4: ['tree', 3], 5: ['bush', 0], 6: ['bush', 1], 7: ['flow', 0], 8: ['grass', 0], 9: ['rock', 0], 10: ['rock', 1], 11: ['fence', 0], 12: ['shroom', 0],
    13: ['log', 0], 14: ['vine', 0], 15: ['sign', 0], 16: ['tree', 4], 20: ['torch', 0], 21: ['fire', 0], 22: ['post', 0], 23: ['lan', 0], 24: ['gmush', 0], 25: ['gcrys', 0],
    30: ['house', 0], 31: ['house', 1], 32: ['house', 2], 33: ['house', 3], 34: ['tent', 0], 35: ['pillar', 0], 36: ['shell', 0] };
  const dcOk = t => Number.isInteger(t) && Object.prototype.hasOwnProperty.call(DC, t), dcHang = t => t === 23 || t === 14, dcFire = t => t === 20 || t === 21, dcBig = t => t >= 30 && t <= 35, DC_MAX = 30000;   /* (hanging: a lantern, vines. A fire never goes under water) */
  /* (v306) how much room each one needs, so none is ever drawn into the ground: [open blocks over its ground (hanging: under it), 1 when it also takes the
     columns either side]. A tree's size is how tall it grows (on land, or as kelp under water); a giant needs at least DC_GIANT_MIN and grows as high as the room goes.
     One too big for a spot is put down as the biggest smaller one of its kind that fits there (dcFit: a tree, a bush, a rock, a house), or not at all */
  const DC_TREE_H = [3, 5, 8, 13, 60], DC_KELP_H = [3, 7, 13, 30, 90], DC_GIANT_MIN = [20, 40], DC_FAM = [[1, 2, 3, 4, 16], [5, 6], [9, 10], [30, 31, 32, 33]];
  function dcNeed(t, wet) {
    const D = DC[t]; if (!D) return [1, 0]; const k = D[0], sz = D[1];
    if (k === 'tree') return [sz === 4 ? DC_GIANT_MIN[wet ? 1 : 0] : (wet ? DC_KELP_H : DC_TREE_H)[sz], 0];
    if (k === 'house') return [[2, 3, 3, 4][sz] || 3, 1];   /* (small, big, two floors, a tower) */
    if (k === 'tent') return [2, 1];
    if (k === 'pillar') return [3, 0];
    if (k === 'sign' || k === 'vine' || k === 'lan' || k === 'post') return [2, 0];   /* (v309: a lamp post as tall as the world's own, two blocks of room) */
    return [1, 0];
  }
  const dcFam = t => DC_FAM.find(a => a.includes(t)) || null;
  const dcSol = v => v === 1 || v === 3 || v === 4, dcOpen = v => v === 0 || v === 5;
  function dcRoomOk(w, tx, ty, t, ground) {   /* its room is open (ground: being put down, so also flat ground under its whole width) */
    if (!DC[t]) return false;
    if (dcHang(t)) { const A = tile(w, tx, ty); return dcOpen(A) && tile(w, tx, ty + 1) === A; }   /* (hanging: this block and the one under it open, both air or both water) */
    const A = tile(w, tx, ty - 1); if (!dcOpen(A) || (dcFire(t) && A !== 0)) return false;
    const [up, side] = dcNeed(t, A === 5), same = dcBig(t) || dcFire(t) || DC[t][0] === 'tree';   /* (a house, a tent, a pillar or a tree: all air or all water; a fire all air) */
    for (let d = 2; d <= up; d++) { const v = tile(w, tx, ty - d); if (same ? v !== A : !dcOpen(v)) return false; }
    if (side) for (const sx of [tx - 1, tx + 1]) { if (ground && !dcSol(tile(w, sx, ty))) return false; for (let d = 1; d <= up; d++) if (tile(w, sx, ty - d) !== A) return false; }
    return true;
  }
  function dcThere(w, tx, ty, t) { return dcHang(t) ? dcSol(tile(w, tx, ty - 1)) && dcOpen(tile(w, tx, ty)) : dcSol(tile(w, tx, ty)) && dcOpen(tile(w, tx, ty - 1)); }   /* (one put down here still has its ground and something open over it, or under it) */
  function dcStand(w, tx, ty, t) {   // can a decoration of this type be put down here? (the same rule on the server and every device)
    if (!dcOk(t) || tx < 3 || tx >= w.W - 3 || ty < 1 || ty >= w.H - 1) return false;
    return (dcHang(t) ? dcSol(tile(w, tx, ty - 1)) : dcSol(tile(w, tx, ty))) && dcRoomOk(w, tx, ty, t, true);
  }
  function dcFit(w, tx, ty, t) {   /* (v306) the type that goes in here for this one: itself, or the biggest smaller one of its kind with room; 0 when none has */
    if (dcStand(w, tx, ty, t)) return t; const f = dcFam(t); if (f) for (let i = f.indexOf(t) - 1; i >= 0; i--) if (dcStand(w, tx, ty, f[i])) return f[i]; return 0;
  }
  function dcInGame(w, tx, ty) { for (const g of gamesOf(w)) if (tx >= g.x0 - 1 && tx <= g.x1 && ty >= g.y0 - 1 && ty <= g.y1 + 2) return true; return false; }
  function addDeco(w, q) { if (!w.dcs) w.dcs = new Map(); const tx = q[1] | 0, ty = q[2] | 0, t = q[3] | 0; if (!dcOk(t)) return false; w.dcs.set(tx + ',' + ty, [tx, ty, t]); w.dcV = (w.dcV | 0) + 1; return true; }
  function delDeco(w, tx, ty) { if (!w.dcs || !w.dcs.delete((tx | 0) + ',' + (ty | 0))) return false; w.dcV = (w.dcV | 0) + 1; return true; }
  /* (v306) a decoration goes only with its ground: when the block it stands on (or hangs from) is no longer ground, it is gone for good, on the server and every
     device alike (the delete tool never picks one). Gives the blocks [column, row] of the ones that went, or null */
  function dcGroundGone(w, tx, r) {
    if (!w.dcs || !w.dcs.size) return null; const v = tile(w, tx, r); if (v === 1 || v === 3 || v === 4) return null; let out = null;
    for (const [x, y, hg] of [[tx, r, false], [tx, r + 1, true]]) { const e = w.dcs.get(x + ',' + y); if (e && !!dcHang(e[2]) === hg) { w.dcs.delete(x + ',' + y); (out || (out = [])).push([x, y]); } }
    if (out) w.dcV = (w.dcV | 0) + 1; return out;
  }
  /* (v305) the record a thing in the world was built from (L: a world's lists of built things), so its builder can be looked up in the owner book; null for
     the map's own things and anything not built. Used when a base goes down: everything in its circle has to be yours */
  function builtRecOf(k, q, L) {
    const misc = L.misc || [], gates = L.gates || [], near = (a, b) => Math.abs(a - b) < 1;
    if (k === 's') return misc.find(r => r[0] === 'see' && near((r[1] + 1) * TS, q.cx) && near(r[2] * TS - 46, q.cy)) || null;
    if (k === 'pad') return misc.find(r => r[0] === 'pad' && r[1] === q.x && r[2] === q.y) || null;
    if (k === 'g') return gates.find(r => r[0] === q.x && r[1] === q.y) || null;
    if (k === 'btn' || k === 'plate') return gates.find(r => (r[3] === q.x && r[4] === q.y) || (r.length >= 7 && r[5] === q.x && r[6] === q.y)) || null;
    if (k === 'e') return q.q ? misc.find(r => r[0] === 'elv' && r[1] === q.q[1] && r[2] === q.q[2] && r[3] === q.q[3]) || null : null;
    if (k === 'spr') return misc.find(r => (r[0] === 'bnc' || r[0] === 'spr' || r[0] === 'sspr') && r[2] === q.y && (r[1] === q.x || (r[0] === 'bnc' && r[1] + 1 === q.x))) || null;
    if (k === 'por') return misc.find(r => r[0] === 'por' && (r[1] + 1) * TS === q.a.x && r[2] * TS === q.a.y && (r[3] + 1) * TS === q.b.x && r[4] * TS === q.b.y) || null;
    if (k === 'r') return misc.find(r => { if (r[0] !== 'rope') return false; const Q = ropeQ(r); return Q.length && near((Q[0] + 1) * TS, q.ax) && near(Q[1] * TS, q.ay); }) || null;
    if (k === 'c') return (L.cps || []).find(c => c[0] === q[0] && c[1] === q[1]) || null;
    if (k === 'pwr') return misc.find(r => r[0] === 'pwr' && r[1] === q.tx && r[2] === q.ty) || null;
    if (k === 'b') return q.brec || null;
    if (k === 'tl') return q;
    return null;
  }
  function baseGround(w, tx, ty) { const t = tile(w, tx, ty + 1), here = tile(w, tx, ty); return (t === 1 || t === 3) && here === 0; }   // (a base stands on dirt or ice, like a flag)
  function baseClear(w, tx, ty, mine, cps, misc) {   // what stands in the circle a base would make that is not yours (it has to be cleared first). mine(kind, thing) says what is yours; misc: the world's built records, for built ground (v305)
    const cx = (tx + 0.5) * TS, cy = (ty + 0.5) * TS, rr = baseR(w), inC = (x, y, e) => { const dx = x - cx, dy = y - cy, r2 = rr + (e || 0); return dx * dx + dy * dy <= r2 * r2; };
    for (const d of w.dyn) if (!(d.burn > 0) && !d.gone && d.x > -9000 && inC(d.x, d.y, d.r || d.hw) && !mine('b', d)) return d.k === 'o' ? 'a ball' : d.kind === 5 || d.kind === 6 ? 'a spring' : 'a crate';
    for (const q of w.see) if (!q.gone && inC(q.cx, q.cy, q.hl) && !mine('s', q)) return 'a teeter-totter';
    for (const q of w.pads) if (!q.gone && inC((q.x + 1) * TS, q.y * TS, TS) && !mine('pad', q)) return 'a floor booster';
    for (const q of w.portals) if (!q.gone && (inC(q.a.x, q.a.y, 20) || inC(q.b.x, q.b.y, 20)) && !mine('por', q)) return 'a portal';
    for (const q of (w.ropes || [])) if (!q.gone && (inC(q.ax, q.ay) || inC(q.bx, q.by) || inC((q.ax + q.bx) / 2, (q.ay + q.by) / 2)) && !mine('r', q)) return 'a rope bridge';
    for (const q of w.doors) if (!q.gone && inC((q.x + q.w / 2) * TS, (q.y + q.h / 2) * TS, q.h * TS / 2) && !mine('g', q)) return 'a gate';
    for (const q of (w.elv || [])) if (!q.gone && (inC((q.x0 + q.x1) / 2, q.top, TS) || inC((q.x0 + q.x1) / 2, q.bot, TS) || inC((q.x0 + q.x1) / 2, (q.top + q.bot) / 2, TS)) && !mine('e', q)) return 'an elevator';
    for (const q of w.btns) if (inC((q.x + 0.5) * TS, q.y * TS) && !mine('btn', q)) return 'a button';
    for (const q of w.plates) if (!q.gone && inC((q.x + q.w / 2) * TS, q.y * TS) && !mine('plate', q)) return 'a trigger plate';
    for (const c of (cps || [])) if (c[0] > -1000 && inC((c[0] + 0.5) * TS, c[1] * TS) && !mine('c', c)) return 'a checkpoint flag';
    { const n = Math.ceil(rr / TS) + 1; for (let y = ty - n; y <= ty + n; y++) for (let x = tx - n; x <= tx + n; x++) if (inC((x + 0.5) * TS, (y + 0.5) * TS) && tile(w, x, y) === 6 && !mine('spr', { x, y })) return 'a ground spring'; }   /* (v305: as far out as the circle really goes: it was 8 blocks whatever its size) */
    for (const q of (w.pwrs || [])) if (!q.gone && inC(q.x, q.y) && !mine('pwr', q)) return 'a power-up';   /* (v305) */
    for (const q of (misc || [])) if (Array.isArray(q) && ((q[0] === 'tl' && [1, 2, 3, 5, 7].includes(q[3])) || q[0] === 'lav') && inC((q[1] + 0.5) * TS, (q[2] + 0.5) * TS) && !mine('tl', q)) return 'ground somebody else built';   /* (v305: built dirt, ice, lava, water or rock; decorations never count: they are nobody's) */
    return null;
  }
  const zoneT = (o, tx, ty) => zoneP(o, (tx + 0.5) * TS, (ty + 0.5) * TS, 0);
  function nearZone(w, x, y) { const z = noBuild(w.map); for (let i = 0; i < z.length; i++) { const q = z[i]; if (x >= (q.tx0 - 14) * TS && x <= (q.tx1 + 15) * TS && y >= (q.ty0 - 10) * TS && y <= (q.ty1 + 10) * TS) return true; } return false; }   // (the map's own toys around the start or the finish belong there: they never burn up in it)
  function inStart(w, x, y) { const z = noBuild(w.map); for (let i = 0; i < z.length; i++) { const q = z[i]; if (x >= q.tx0 * TS && x <= (q.tx1 + 1) * TS && y >= q.ty0 * TS && y <= (q.ty1 + 1) * TS) return true; } return false; }   // (a start or finish zone)
  function zoneSweep(w) {   // nothing at all may stay in a no-build circle, moving or not, wherever it came from (a saved world from before the circles grew, a pile that slid in): it burns up there and then, the same on every device
    const L = w.dyn;
    for (let i = 0; i < L.length; i++) { const d = L[i]; if (d.burn >= 1e9 || d.x < -9000) continue;
      if (burnZone(w, d)) { d.bx = d.x; d.by = d.y; d.bl = 1; d.bfx = 0; d.burn = 1e9; d.x = -99999; d.y = -99999; d.vx = d.vy = 0; d.av = 0; d.st = 0; if (d.ownPub) (w.lost || (w.lost = [])).push(d); } }
  }
  let dynTick = 0, hStamp = 0; const DYN_BUDGET = 600, CELL = 64, TOPUT = [], HB = [], NONE = [], FA = [], BALLSH = { x: 0, y: 0 }, PCO = [];
  function selectFirst(a, k) {   // puts the k things with the lowest _pri first (in any order), without sorting the whole list
    let lo = 0, hi = a.length - 1;
    while (lo < hi) {
      const pv = a[(lo + hi) >> 1]._pri; let i = lo, j = hi;
      while (i <= j) { while (a[i]._pri < pv) i++; while (a[j]._pri > pv) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
      if (k - 1 <= j) hi = j; else if (k - 1 >= i) lo = i; else break;
    }
  }
  function stepDyn(w, dt) {
    dynTick++; wTick = w.tick = (w.tick || 0) + 1;
    stepSee(w, dt); stepRopes(w, dt);
    for (let i = 0; i < w.pads.length; i++) if (w.pads[i].t > 0) w.pads[i].t = Math.max(0, w.pads[i].t - dt);
    const L = w.dyn; if (!L.length) { turnSee(w, dt); return; }
    /* (v267) which things are at rest far from everybody (the same as _dorm, kept in a plain list of bytes by their place in w.dyn, which only ever grows): on the
       seven moments out of eight when such a thing is not looked at, it is not even touched. Thousands of resting things cost a fraction of what they did. */
    let DZ = w._dz; if (!DZ || DZ.length < L.length) { const n = new Uint8Array(L.length + 512); if (DZ) n.set(DZ); DZ = w._dz = n; }
    if (w.tick % 15 === 1) zoneSweep(w);
    const f = w.focus, FR = 1100, fol = w.follow || w.pubWait; let fb = null;
    if (f) {   // a very busy pile near you: only the nearest few dozen things are simulated each moment, so the game stays smooth however much has been built
      const near = [];
      fb = Array.isArray(f) && f.length > 3 ? colBuckets(f, FB) : null;   // (many players: each thing only looks at the players in its own stretch of the map; the answers are exactly the same)
      for (let i = 0; i < L.length; i++) { if (DZ[i] && ((i + wTick) & 7)) continue; const d = L[i]; d.skip = false; d._spr = 0; if (d.burn > 0) continue; if (d._dorm && d.nap && ((i + wTick) & 7)) continue; const n1 = d._n1 = fb ? nearF(fb.get(Math.floor(d.x / FB)) || NONE, d.x, d.y, FR, FR) : nearF(f, d.x, d.y, FR, FR); if (d.nap || !n1) continue; near.push(d); }   // (_n1: worked out once here and used again below, nothing moves in between)
      const BUD = w.dynBudget > 0 ? w.dynBudget : DYN_BUDGET;   // (the server can set a smaller number when it is busy: what is nearest to the players moves first)
      if (near.length > BUD) {   // (more is moving than this moment allows: the nearest and the moving half of what is allowed moves every moment; everything else moves all together, every few moments. On a busy server things far from the players go on falling and settling, only more slowly: nothing is ever left hanging in mid-air, and nothing is squeezed between something that moves and something that waits)
        for (const d of near) { const fd = fb ? fb.get(Math.floor(d.x / FB)) : null, m = fd ? distF(fd, d) : 1e9; d._pri = (m <= FB ? m : distF(f, d)) - (d.gr && Math.abs(d.vx) + Math.abs(d.vy) < 40 ? 0 : 1e6); }
        const A = Math.max(1, BUD >> 1), k = Math.ceil((near.length - A) / Math.max(1, BUD - A)); selectFirst(near, A);
        for (let i = A; i < near.length; i++) { near[i]._spr = k; if (wTick % k !== 0) near[i].skip = true; }   // (_spr: it moves at 1/k of its speed for now; the server tells everyone that speed, so every screen shows it moving smoothly)
      }
    }
    let pbMove = null; if (w.pb) for (const p of w.pb) { if (p._lx === undefined || Math.abs(p.x - p._lx) + Math.abs(p.y - p._ly) > 0.5) { (pbMove || (pbMove = [])).push(p); if (p._lx !== undefined && Math.abs(p.x - p._lx) + Math.abs(p.y - p._ly) > 40) wakeAround(w, p._lx - R - 6, p._ly - R - 6, p._lx + R + 6, p._ly + R + 6); } p._lx = p.x; p._ly = p.y; }   // (a player who jumped somewhere at once, back to the start or through a portal: what rested on them where they were falls)
    const pbB = pbMove && pbMove.length > 3 ? colBuckets(pbMove, PB) : null;
    const act = [], chk = [], movingP = w.see.length ? w.see.filter(s => s.moving > 0 && !s.gone) : NONE, movingR = w.ropes.length ? w.ropes.filter(r => r.moving > 0 && !r.gone) : NONE;   /* (v269: the rope bridges that are swinging, found once a moment: every resting thing used to ask every bridge, every moment) */
    if (!w._grid || w._grid.size > 30000) { w._grid = new Map(); w._gUsed = []; }
    if (!w._gA) { w._gC = Math.ceil(w.W * TS / CELL) + 8; w._gR = Math.ceil(w.H * TS / CELL) + 8; w._gA = new Array(w._gC * w._gR); }   // (the squares over the map itself kept in a plain list, quicker to find than by name; anything off the map uses the named ones)   // (which things are where, in squares of 64px: kept from moment to moment and only emptied, so nothing new has to be made each time)
    TOPUT.length = 0;
    const grid = w._grid, used = w._gUsed, gA = w._gA, gC = w._gC, gR = w._gR; for (let i = 0; i < used.length; i++) used[i].length = 0; used.length = 0;
    const put = d => { const e = d.r || Math.max(d.hw, d.hh) * 1.42; for (let cx = Math.floor((d.x - e) / CELL); cx <= Math.floor((d.x + e) / CELL); cx++) for (let cy = Math.floor((d.y - e) / CELL); cy <= Math.floor((d.y + e) / CELL); cy++) { const ax = cx + 4, ay = cy + 4; let g; if (ax >= 0 && ax < gC && ay >= 0 && ay < gR) { const k = ax * gR + ay; g = gA[k]; if (!g) gA[k] = g = []; } else { const k = ax * 65536 + ay; g = grid.get(k); if (!g) grid.set(k, g = []); } if (!g.length) used.push(g); g.push(d); } };
    const H = (x0, y0, x1, y1) => { const r = HB; r.length = 0; const st = ++hStamp; for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy++) { const ax = cx + 4, ay = cy + 4, g = ax >= 0 && ax < gC && ay >= 0 && ay < gR ? gA[ax * gR + ay] : grid.get(ax * 65536 + ay); if (g) for (let j = 0; j < g.length; j++) { const o = g[j]; if (o._hT !== st) { o._hT = st; r.push(o); } } } return r; };
    let farAwake = false; FA.length = 0; if (f) for (let i = 0; i < L.length; i++) { if (DZ[i]) continue; const d = L[i]; if (!d.nap && !(d.burn > 0) && !d._n1) { farAwake = true; FA.push(d); if (FA.length >= 64) break; } }   // (unless something far away is still moving: then everything is looked at, so it bumps into what is there)
    if (farAwake && w.dynBudget > 0) {   // (v229, the server only: a great many things moving far from every player at once, like a world opening with a whole pile still to settle. They take turns, a share of them each moment and each of them every k-th moment, so they settle a little slower where nobody can see and the server is never swamped. How big the share is follows how busy the server is)
      let nf = 0; for (let i = 0; i < L.length; i++) { const d = L[i]; if (!d.nap && !(d.burn > 0) && !d._n1) nf++; }
      const FAL = Math.max(30, w.dynBudget);   // (a quiet server's budget is 600: up to that many far things move at full speed)
      if (nf > FAL) { const k = Math.min(8, Math.ceil(nf / FAL)); for (let i = 0; i < L.length; i++) { const d = L[i]; if (d.nap || d.burn > 0 || d._n1) continue; d._spr = k; if (wTick % k !== 0) d.skip = true; } }   // (all of them on the same moment: things that touch each other always move together, never one into another that is waiting its turn)
    }
    const elvN = w.elv ? w.elv.length : 0, elvSame = w._dzE === elvN; w._dzE = elvN;
    for (let i = 0; i < L.length; i++) {
      if (DZ[i] && !farAwake && ((i + wTick) & 7)) continue;
      const d = L[i], wasD = DZ[i] === 1 && elvSame; d._i = i; d._dyn = false;
      if (d._dorm && d.nap && !farAwake && ((i + wTick) & 7) && !(d.burn > 0)) continue;   /* (v264: at rest far from every player: looked at every 8th moment only (each on its own one), so a map with thousands of things costs little more than a small one. Anything that wakes it (nap off) is looked at again at once) */
      d._dorm = false; DZ[i] = 0;
      if (d.burn > 0) { if (d.burn < 1e8) { d.burn -= dt; if (d.burn <= 0) { d.x = d.hx; d.y = d.hy; d.vx = d.vy = 0; d.av = 0; d.rot = 0; } } continue; }
      if (d.im === undefined) { const I = d.r ? 0.5 * d.m * d.r * d.r : d.m * (d.hw * d.hw + d.hh * d.hh) / 3; d.im = 1 / d.m; d.ii = 1 / I; if (d.av === undefined) d.av = 0; }
      if (d.sq > 0) d.sq = Math.max(0, d.sq - dt);
      d._far = !!f && !d._n1;
      if (!d._far || !d.nap || farAwake || (fb ? nearF(fb.get(Math.floor(d.x / FB)) || NONE, d.x, d.y, FR + 300, FR + 300) : nearF(f, d.x, d.y, FR + 300, FR + 300))) TOPUT.push(d);   // (what rests far from everybody is not even looked at: nothing near anybody can touch it)
      if (d._far && !d.nap) { d.farT = (d.farT || 0) + dt; if ((d.farT > 30 && (d.gr || d.farT > 90)) || (d.farT > 5 && d.gr && d.vx * d.vx + d.vy * d.vy < 900 && Math.abs(d.av) < 0.6)) { d.nap = true; d.vx = d.vy = 0; d.av = 0; } } else d.farT = 0;   /* (far from everybody, on the ground and all but still for 5 seconds: a big pile nobody is near settles, instead of shuffling for half a minute) */   /* (only something that is on the ground: nothing is ever stopped in mid-air) */   /* (with nobody near, nothing keeps moving for more than 30 seconds: anything still going by then is simply put to rest) */
      if (d._far && d.nap && w.elv && w.elv.length && elvMoving(w, d)) { d.nap = false; d.st = 0; }   /* (v264: far from everybody too: a deck moving under it (a tall elevator's top can be far from whoever pressed it) wakes it, or it hung in the air) */
      if (d._far && d.nap) { d.sleep = true; d._dorm = !!f && (wasD || !(elvN && inShaft(w, d)));   /* (v269: at rest far away it has not moved, so it is still clear of every shaft: not asked again of every elevator, every moment) */ DZ[i] = d._dorm ? 1 : 0; if (FA.length && dynTick % 15 === 0) for (let j = 0; j < FA.length; j++) { const o = FA[j]; if (Math.abs(o.x - d.x) < 260 && Math.abs(o.y - d.y) < 260) { chk.push(d); break; } } continue; }   // far from everybody and at rest: nothing to work out (unless something is still moving right by it, far away too: then it checks now and then that it is still held up, so nothing is left in the air where nobody happens to be)
      if (d.ownT > 0 && w.portals.length && portalAt(w, d.x, d.y + (d.r || shapeOf(d).ey))) d.ownT = 0;
      if (d.ownT > 0 && w.elv && w.elv.length && elvBusy(w, d)) d.ownT = 0;   // (v260: an elevator about to go or on its way: the server takes it back at once. Left to a device, it stayed where that device last said while the deck rose through it, and ended up under the deck)   // (v231: a device moved it onto a portal: the server takes it from here and takes it through)
      if (d.ownT > 0) { d.ownT -= dt; d.sleep = true; continue; }   /* (on the server: a player's device is working this one out and saying where it is) */
      if (d.skip) { d.sleep = true; continue; }   // (far away but still moving: it carries on until it comes to rest, whether anybody is watching or not)
      if (fol && w.seeOwned && !(d.mineT > 0) && !(d.hold > 0) && onOwnedPlank(w, d)) { d.mineT = 0.3; d.nap = false; }   // (what rides on a plank this device is turning is worked out here too, so they move together)
      if (fol && !(d.mineT > 0 || d.keep > 0 || d.coast || d.pred > 0)) { d.sleep = true; continue; }
      if (fol && w.see.length && !d.coast) claimPlanks(w, d);   // (and a plank that something this device is moving is touching is turned here too: the two are worked out together, never one here and one on the server)   /* (in the shared world nothing moves here by itself, not even before the server has said where it is) */   // (in the shared world: only what you are touching is worked out here, at once; everything else is shown where the server has it)
      d.sleep = false;
      if (d.nap && movingP.length && movingP.some(s => { if (Math.abs(s.cx - d.x) > s.hl + 60 || Math.abs(s.cy - d.y) > s.hl + 80) return false; const c = Math.cos(s.ang || 0), sn = Math.sin(s.ang || 0), ex = d.r || Math.max(d.hw, d.hh || d.hw) * 1.42, a = (d.x - s.cx) * c + (d.y - s.cy) * sn, n = -(d.x - s.cx) * sn + (d.y - s.cy) * c; return Math.abs(a) < s.hl + ex + 8 && Math.abs(n) < ex + SEE_TH + 24; })) { d.nap = false; d.st = 0; }   // (a plank that moves wakes what rests on it or against it: v257, only what is right by the plank itself, not everything in a big box around it)
      if (d.nap && movingR.length && movingR.some(r => r.moving > 0 && !r.gone && d.x > r.ax - 40 && d.x < r.bx + 40 && Math.abs(ropeAt(r, d.x).y - d.y) < 90 && Math.abs(ropeAt(r, d.x).vy) > 15)) { d.nap = false; d.st = 0; }   // (and so does a rope bridge that swings)
      if (d.nap && w.elv && w.elv.length && elvMoving(w, d)) { d.nap = false; d.st = 0; }   // (v255: an elevator moving by wakes what is on it or in its shaft)
      if (d.nap && pbMove) { const pm = pbB ? pbB.get(Math.floor(d.x / PB)) || NONE : pbMove, e = (d.r || d.hw * 1.42) + R + 6; if (e > PB) { if (pbMove.some(p => Math.abs(p.x - d.x) < e && Math.abs(p.y - d.y) < e)) { d.nap = false; d.st = 0; } } else if (pm.some(p => Math.abs(p.x - d.x) < e && Math.abs(p.y - d.y) < e)) { d.nap = false; d.st = 0; } }   // (a player moving right by something resting on them or against them wakes it: it falls or rolls the moment they move away)
      if (d.nap) { if (!d._far && dynTick % 15 === 0) chk.push(d); continue; }   // (all together every 15th step, so the squares are filled in once for all of them)
      d._dyn = true; act.push(d);
    }
    if (chk.length || (act.length && TOPUT.length < 64)) for (let i = 0; i < TOPUT.length; i++) put(TOPUT[i]);
    else if (act.length) {   /* (v269) only what is by something that moves goes into the squares (they are looked in by moving things alone, except on the moments when resting things check they are held up: then everything goes in, as before). A few things shifting beside a pile of hundreds at rest used to put the whole pile in, 120 times a second */
      const M = NEARM; M.clear(); for (let i = 0; i < act.length; i++) { const d = act[i], cx = Math.floor(d.x / 160), cy = Math.floor(d.y / 160); for (let ax = cx - 1; ax <= cx + 1; ax++) { M.add(ax * 65536 + cy - 1); M.add(ax * 65536 + cy); M.add(ax * 65536 + cy + 1); } }
      for (let i = 0; i < TOPUT.length; i++) { const d = TOPUT[i]; if (d._dyn || M.has(Math.floor(d.x / 160) * 65536 + Math.floor(d.y / 160))) put(d); } }   // (the squares are only filled in when something is going to look in them: a world where everything rests costs next to nothing)
    TOPUT.length = 0;
    for (const d of chk) if (!hasSupport(w, d, H)) { d.nap = false; d.st = 0; d._dyn = true; act.push(d); }   // (something resting checks now and then that it is still held up)
    w.nAct = act.length;
    if (!act.length) { turnSee(w, dt); return; }
    nCT = 0; plankUsed = [];
    const S = o => { if (o.r) return BALLSH; if (o._shT !== wTick || o._sh === null) { o._sh = shapeOf(o); o._shT = wTick; } return o._sh; };   // (a ball needs no shape worked out: it is just its middle and its size)
    const wake = [], lavaOf = new Set();
    for (const d of act) {   // gravity, then every contact
      d.vy = Math.min(900, d.vy + GRAV * dt);
      d._im = d.im; d._ii = d.ii; d._bx = d._by = d._bw = 0; d._pl = false;
      const sh = S(d);
      if (tileContacts(w, d, sh)) lavaOf.add(d);
      if (w.see.length && plankContacts(w, d, sh)) d._pl = true;
      if (w.ropes.length) ropeContacts(w, d, sh);
      if (w.elv && w.elv.length) elvContacts(w, d, sh);   // (v255)
      const e = d.r || Math.max(sh.ex, sh.ey);
      d._ppN = 0;
      if (w.pb && !d.coast) for (let q = 0; q < w.pb.length; q++) {   // a player's ball is solid to everything: nothing is pushed into it or squeezed into it, however much is piled around (only the player's own moving pushes things, as before)
        const pb = w.pb[q]; if (Math.abs(pb.x - d.x) > e + R + 4 || Math.abs(pb.y - d.y) > e + R + 4) continue;
        if (d._pad === ELVP_ON && pb.y < d.y - e * 0.3) continue;   // (v260: riding a moving elevator, a player on top of it does not hold it down. Where a far-away player is comes late, a little below where they really are on a deck going up: held by that, the deck rose through the stack and left it under the deck)
        const px = pb._px || (pb._px = { k: 'o', r: R, x: 0, y: 0, vx: 0, vy: 0, av: 0, kind: -1, uid: (0xFFFFF000 + q) >>> 0, _im: 0, _ii: 0, _bx: 0, _by: 0, _bw: 0, m: PM });
        px.x = pb.x; px.y = pb.y; const n0 = nCT;
        SPECX = 10; const hit = pairContacts(d, px, sh, px, false, w); SPECX = BSPEC;   // (looked at well before it touches, so even something dropping fast stops on the player instead of sinking in)
        if (hit) { d._ppN++; for (let k = n0; k < nCT; k++) { CT[k].pp = true; CT[k].mu = 0; } }
      }
      for (const o of H(d.x - e - 2, d.y - e - 2, d.x + e + 2, d.y + e + 2)) {
        if (o === d || o.burn > 0) continue;
        if (o._dyn && o._i < d._i) continue;   // (each pair once)
        const oe = o.r || Math.max(o.hw, o.hh) * 1.42; if (Math.abs(o.x - d.x) > e + oe + 2 || Math.abs(o.y - d.y) > e + oe + 2) continue;
        if (o._dyn) { pairContacts(d, o, sh, S(o), true, w); continue; }
        o._im = 0; o._ii = 0;
        const nC0 = nCT;
        if (pairContacts(d, o, sh, S(o), false, w)) {   // touching something that is resting (or, in the shared world, something the server is moving): it wakes up if this is moving
          let moving = Math.abs(d.vx) + Math.abs(d.vy) > 25 || Math.abs(d.av) > 1.5;
          if (!moving && o.nap) for (let k = nC0; k < nCT; k++) if (CT[k].sep < -PILE_PEN) { wake.push(o); break; }   /* (v269: pressed well into something at rest: that wakes too and gives way, so a pile whose pieces rest one by one never ends up with things inside each other) */   // (only something really moving wakes what it touches: a pile that is just settling does not keep waking itself up)
          if (moving && o.nap) wake.push(o);
          if (moving && fol && !w.srvOnly && o.sv !== undefined && !(o.mineT > 0 || o.keep > 0) && !(o.hold > 0)) { o.mineT = 0.45; o.keep = 1.5; }
          else if (moving && fol && w.srvOnly && d.pred > 0 && o.sv !== undefined && !(o.hold > 0)) { o.pred = Math.max(o.pred || 0, 0.5); o.sleep = false; }   // (what you push into something else moves that too, right away on your screen)
        }
      }
    }
    solveContacts(dt);
    for (const pa of plankUsed) { const sp = pa.s; sp._T = 0; if (!sp.kin && pa._ii) sp.av = pa.av; }
    for (let k = 0; k < nCT; k++) { const c = CT[k]; if (c.rp && c.Pn > 0) ropeLoad(c.rp, c.px, Math.min(8, c.Pn / (dt * GRAV))); }   // (what rests on a rope bridge presses on it exactly as hard as the bridge holds it up)
    for (let k = 0; k < nCT; k++) { const c = CT[k]; if (!c.pl) continue; const tx = c.ny, ty = -c.nx, Px = c.Pn * c.nx + c.Pt * tx, Py = c.Pn * c.ny + c.Pt * ty; c.pl._T += -(c.rax * Py - c.ray * Px); }
    for (const pa of plankUsed) { const sp = pa.s; sp.leave = (sp.ang >= SEE_MAX - 1e-6 && sp._T < -1) || (sp.ang <= -SEE_MAX + 1e-6 && sp._T > 1); }   // (a plank resting at one end only lifts off when what is on it now pushes it the other way)
    plankUsed = [];
    for (const d of act) {   // move
      if (Math.abs(d.vx) > MAXSPD) d.vx = Math.sign(d.vx) * MAXSPD; if (Math.abs(d.av) > MAXAV) d.av = Math.sign(d.av) * MAXAV;
      d._x0 = d.x; d._y0 = d.y;
      d.x += (d.vx + d._bx) * dt; d.y += (d.vy + d._by) * dt; d.rot += (d.av + d._bw) * dt;
      d.gr = false; d.touch = false; d._onP = false; d.onp = d._pl; d._ice = false; d._pad = null; d._N = 0; d._F = 0;
    }
    for (let k = 0; k < nCT; k++) {   // what each thing is resting on
      const c = CT[k];
      if (c.sep > 0.5 && !(c.Pn > 0)) continue;   // (a contact that is only being watched for: nothing rests on it yet)
      if (c.rp) c.b._onP = true;   // (on a rope bridge)
      if (c.ep) { c.b._onP = true; const es = elvAt(w, c.ep, elvClock(w)); if (es.st === 1 || es.st === 3) c.b._pad = c.b._pad || ELVP_ON; }   // (v255: on an elevator: never naps while it moves)
      if (c.ny < -0.5) { c.b.gr = true; if (c.Pn > 0) c.b.touch = true; if (!c.a && !c.pl) { const t = tile(w, Math.floor((c.px - c.nx) / TS), Math.floor((c.py - c.ny * 2) / TS)); if (t === 3) c.b._ice = true; } }
      if (c.a && c.ny > 0.5) { c.a.gr = true; c.a.touch = true; }
      if (c.a && Math.abs(c.nx) > 0.5 && c.Pn > 0) { c.a.touch = true; c.b.touch = true; }
      if (c.ny < -0.5 && c.Pn > 0) { c.b._N += -c.ny * c.Pn / dt; c.b._F += c.mu * c.Pn / dt; }   // (how hard it is pressed onto what is under it, and how much that grips)
    }
    if (w.elv && w.elv.length) for (let pass = 0; pass < 4; pass++) { let more = false;   // (v260: a stack on a moving elevator rides as one: what rests on a rider rides too, all the way up the stack)
      for (let k = 0; k < nCT; k++) { const c = CT[k]; if (!c.a || !(c.Pn > 0)) continue;
        if (c.ny < -0.5 && c.a._pad === ELVP_ON && !c.b._pad) { c.b._pad = ELVP_ON; more = true; } else if (c.ny > 0.5 && c.b._pad === ELVP_ON && !c.a._pad) { c.a._pad = ELVP_ON; more = true; } }
      if (!more) break; }
    const LS = LIN_SLEEP * Math.max(1, dt * 120), AS = ANG_SLEEP * Math.max(1, dt * 120);   /* (v269: with bigger steps (a busy server takes 60 a second) what is left over in a resting pile is bigger too, and by the 120-a-second line it never counted as still) */
    for (const d of act) {
      if (isBall(d) && d.gr) {   // a ball on the ground rolls: it turns the way it is going (never spun backwards by whatever it touches), coasts, slows down and comes to rest. On ice it slides
        if (d._ice) d.av *= Math.max(0, 1 - 0.2 * dt);
        else { d.vx *= Math.max(0, 1 - 0.9 * dt); d.vx = approach(d.vx, 0, 55 * dt); d.av = d.vx / d.r; }
      } else if (!d.gr) d.av *= (1 - 0.05 * dt);
      else if (!isBall(d) && d.touch && Math.abs(d.av) < 1.5) {   // a crate or spring never stays balanced on one corner: the slightest lean tips it over, as it would really
        const h = Math.PI / 2, q = (((d.rot || 0) % h) + h) % h - h / 2;
        if (Math.abs(q) < 0.08) { if ((d._tip += dt) < 0.6) d.av += (q >= 0 ? 1 : -1) * 6 * dt; } else d._tip = 0;   // (only for a moment: one really held at that angle, wedged in a gap, stays as it is)
      } else d._tip = 0;
      if (!isBall(d) && d.gr && !d._pl && !d._onP && !d._ice && !d._pad && Math.abs(d.av) < 1.2 && d.vx * d.vx + d.vy * d.vy < 25 * 25) { const k = Math.max(0, 1 - 5 * dt); d.av *= k; d.vx *= k; }   // (a crate rocking a hair on something round settles instead of rocking for ever: only the slowest wobble is calmed, a real slide or fall is not)
      if (w.see.length) seeGuard(w, d, d.r || shapeOf(d).ey);
      if (w.pads.length && d.gr && (d._N || 0) <= (d.m || 1) * GRAV * SPR_LOAD) { const pd = padAt(w, d.x, d.y + (d.r || shapeOf(d).ey)); if (pd) {   // (v255: one pressed down by more than a few times its own weight just sits there)
        d.vx = approach(d.vx, pd.dir * (pd.sup ? PAD_VS : PAD_V) * 0.8, 6000 * dt); pd.t = 0.3; d._pad = pd; } }
      if (d.gr && d.vy > -(OBJ_BOUNCE - 150)) objSpring(w, d);   // (v255: a ground spring throws it up too) (v272: every time it lands, so it bounces evenly, as a player does. It used to be thrown only when all but still: a full throw, a few small hops of its own, a pause, then thrown again)
      if (w.elv && w.elv.length) elvShove(w, d, dt);
      if (d._pad === ELVP_ON && Math.abs(d.vx) < 120) { const k = Math.max(0, 1 - 9 * dt); d.vx *= k; d.av *= k; }   // (v260: riding a moving elevator, a thing stays put on it: the little sideways creep of a stack settling dies away, so nothing slides off the edge. A real knock, faster than that, still sends it off)
      if (w.portals.length) { d.pcd = Math.max(0, (d.pcd || 0) - dt); if (Math.abs(d.vx) > 15) d.pdir = d.vx > 0 ? 1 : -1;
        if (!d.pcd && d.vy > -60 && d.gr) { const ey = d.r || shapeOf(d).ey, pt = portalAt(w, d.x, d.y + ey);
          if (pt && fol) { d.mineT = 0; d.keep = 0; d.pred = 0; d.coast = false; d.pcd = 0.4; }   // (v231: in a shared world only the server takes things through a portal. A device moving one lets go of it at the portal, so the two never take it through each on their own and send it back and forth)
          else if (pt) portalThrow(w, d, pt, ey); } }
      d.dm = Math.abs(d.x - d._x0) + Math.abs(d.y - d._y0);
      const still = d.vx * d.vx + d.vy * d.vy < LS * LS && Math.abs(d.av) < AS && (d._far || ((!d._pl || !plankMoving(w, d)) && !d._pad));
      d.st = still ? (d.st || 0) + dt : 0;
      { const calm = /* (v269: on the ground or not: a piece that hops a hair off what it rests on every half second never counted as calm, and kept its pile awake) */ Math.abs(d.vy) < LS && d.vx * d.vx + d.vy * d.vy < 4 * LS * LS && Math.abs(d.av) < 2 * AS && (d._far || ((!d._pl || !plankMoving(w, d)) && !d._pad)); d.pcx = calm ? (d.pcx || 0) + dt : 0; }   // (v257: how long it has been nearly still: see CALM_T)
      const burn = lavaOf.has(d);
      const crushed = !!(w._elvCr && w._elvCr.size && w._elvCr.has(d)); if (crushed) w._elvCr.delete(d);   // (v255: crushed under an elevator)
      if (crushed || burn || d.y > killYAt(w, d.x) || d.x < -OOB * TS || d.x > (w.W + OOB) * TS || d.y < -OOB * TS || burnZone(w, d)) {   /* (lava, off the map, or into the start zone, where nothing may be left: it burns up for good) */ d.bx = d.x; d.by = d.y; d.bl = crushed || burn || zoneP(w.map, d.x, d.y, 0) ? 1 : 0; d.bfx = 0; d.burn = 1e9; d.x = -99999; d.y = -99999; d.vx = d.vy = 0; d.av = 0; d.st = 0; if (d.ownPub) (w.lost || (w.lost = [])).push(d); }   // lost for good: this map will not give it back
    }
    // a pile goes to sleep together, once every piece of it has been still for a moment
    const root = d => { while (d._uf !== d) { d._uf = d._uf._uf; d = d._uf; } return d; };   // (which pile each thing belongs to: every thing points the way to its pile's first piece)
    for (const d of act) { d._uf = d; d._isl = 1e9; }
    for (let k = 0; k < nCT; k++) { const c = CT[k]; if (c.a && c.a._dyn) { const ra = root(c.a), rb = root(c.b); if (ra !== rb) ra._uf = rb; } }
    for (const d of act) { if (d.burn > 0) continue; const r = root(d), v = (d.pcx || 0) >= CALM_T ? Math.max(d.st || 0, SLEEP_T) : d.st || 0; if (v < r._isl) r._isl = v; }   // (v257: a piece that has only been jiggling a hair for CALM_T counts as still, so one restless piece never keeps a whole pile awake for ever)
    for (const d of act) { if (d.burn > 0) continue; if (root(d)._isl >= SLEEP_T) { d.nap = true; d.vx = d.vy = 0; d.av = 0; } }
    /* (v269) a big pile no longer waits for its last restless piece. With a few dozen things heaped up, or more poured on all the time, some piece was always
       still shifting, so hundreds stayed awake for as long as anybody kept building (and a quarter of a minute after): that is what swamped the server, which
       then had everything take turns and left things hanging in the air. Now, in a pile of PILE_N or more, each piece that is held up and has been all but
       still for a moment goes to rest by itself; whatever lands on it or shoves it wakes it as before, and it still checks that it is held up. */
    if (act.length >= PILE_N) { const cnt = PILEC; cnt.clear(); for (const d of act) { if (d.burn > 0) continue; const r = root(d); cnt.set(r, (cnt.get(r) || 0) + 1); }
      for (const d of act) { if (d.nap || d.burn > 0 || !d.gr || d._pad) continue; const n = cnt.get(root(d)) || 0; if (n >= PILE_N && (d.pcx || 0) >= (n >= 90 ? PILE_T1 : PILE_T0)) { d.nap = true; d.vx = d.vy = 0; d.av = 0; } } cnt.clear(); }
    for (const o of wake) { o.nap = false; o.st = 0; }
    turnSee(w, dt);
  }
  // the player's ball against the crates and balls. b.kin: the ball cannot be moved here (the server only follows where each player says they are)
  function collideDyn(b, w) {
    const L = w.cand || w.dyn, kin = !!b.kin; let sL = 0, sR = 0, sU = 0;   // (held up from the left and from the right at once: sitting in a V)
    for (let i = 0; i < L.length; i++) {
      const d = L[i];
      if (d.burn > 0 || Math.abs(d.x - b.x) > 110 || Math.abs(d.y - b.y) > 110) continue;
      if (b.remote && !(d.mineT > 0 || d.keep > 0)) continue;   // (another player, as this device sees them: they only push what this device is moving for everybody)
      let h;
      if (d.k === 'b') { h = circBox(shapeOf(d), b.x, b.y, R); if (!h) continue; }
      else { const dx = b.x - d.x, dy = b.y - d.y, d2 = dx * dx + dy * dy, rr = R + d.r; if (d2 >= rr * rr) continue; const dd = Math.sqrt(d2) || 0.001; h = [d.x + dx / dd * d.r, d.y + dy / dd * d.r, dd - rr, d2 ? dx / dd : 0, d2 ? dy / dd : -1]; }
      const pen = -h[2], nx = h[3], ny = h[4]; if (pen <= 0) continue;
      if (w.follow && !w.srvOnly && !(d.hold > 0) && !b.remote) { d.mineT = 0.45; d.sleep = false; }
      if (w.follow && w.srvOnly && !(d.hold > 0) && !b.remote && !kin && d.sv !== undefined && (d.pred > 0 || !(d.r && ny < -0.7))) { if (!(d.pred > 0))   /* (a ball you land on top of is not guessed at here: a hair's difference decides which way it rolls, so the server's word is waited for and it never rolls one way and then the other) */ { d.nap = false; d.st = 0; d.predA = 0; } d.pred = 0.7; d.predT = 0.25; d.sleep = false; }   // (what you touch reacts on your screen at once, worked out here by the same physics, while the server, which decides, catches up a moment later)
      if (d.im === undefined) { const I = d.r ? 0.5 * d.m * d.r * d.r : d.m * (d.hw * d.hw + d.hh * d.hh) / 3; d.im = 1 / d.m; d.ii = 1 / I; if (d.av === undefined) d.av = 0; }
      const held = (w.follow && ((w.srvOnly && !(d.pred > 0)) || d.hold > 0)) || (b.own !== undefined && d.ownT > 0) || (b.bot && (d.ownT > 0 || !b.pushing));   // (a bot only moves a crate when it means to, to put it on a plate: otherwise it climbs over things like a careful player, so crates are not shoved about or into lava)   // (in the shared world every crate and ball is the server's: here it is as solid as a wall, and moves the moment the server has moved it, the same for everybody)
      if (held && w.follow && !kin && !b.remote && Math.abs(nx) > 0.5 && nx * (b.inVx || 0) < 0) b.pressing = true;
      else if (!held && d.pred > 0 && w.follow && !kin && !b.remote && Math.abs(nx) > 0.5 && nx * (b.inVx || 0) < 0) b.pushing = true;   // (pushing something your own screen moves: the server is told, so it pushes it just as far)   // (the server's crate and yours disagree: it is a wall until they agree again. On the server: the player's own device is already pushing this one)
      const rx = h[0] - d.x, ry = h[1] - d.y, rn = rx * ny - ry * nx, rt = rx * -nx - ry * ny;
      const vbx = d.vx - (d.av || 0) * ry, vby = d.vy + (d.av || 0) * rx, vx0 = b.vx, vy0 = b.vy;
      const vn = (b.vx - vbx) * nx + (b.vy - vby) * ny;
      let free = !held; const spr = d.k === 'b' && (d.kind === 5 || d.kind === 6), svx = d.vx, svy = d.vy, sav = d.av || 0;   // (a spring's own speed before this touch: if it throws you, its push back is its own, measured)
      if (free && d.nap) { if (vn < -60 || (ny > -0.6 && vn < -12)) { d.nap = false; d.st = 0; } else free = false; }   // (something resting is only woken by a real knock or push, not by you standing on it)
      if (vn < 0) {
        const im = free ? d.im : 0, ii = free ? d.ii : 0, e = d.k === 'o' && vn < -120 ? 0.15 : 0;
        const pm = Math.abs(nx) > 0.5 ? PM_PUSH : PM;   // (you weigh as much as four small crates)
        const K = 1 / pm + im + ii * rn * rn, jf = -(1 + e) * vn / K;
        // rolling into something is a push: it gets going over a moment, together with whatever is riding on it (the more there is, the harder it is to get going). Flying into it is a knock
        const load = Math.max(d.m, (d._N || 0) / GRAV), soft = vn > -330 && b.vx * b.vx + b.vy * b.vy < 330 * 330 && free && !(d.sb >= 0);   // (v240: the soccer ball is never just pushed: every touch knocks it)
        let cap = 1e9;
        if (soft) {
          cap = F_PUSH * (b.dt || 1 / 60);   // (how hard you can push)
          const vlim = MAXV / (1 + 0.08 * (d.m - 1) + 0.2 * Math.max(0, load - d.m)), vb = -(vbx * nx + vby * ny), kb = im + ii * rn * rn;   // (and a heavy load only goes so fast)
          if (Math.abs(nx) > 0.5 && kb > 0) cap = Math.min(cap, Math.max(0, (vlim - vb) / kb));
        } else if (free && ny > -0.5) { const kb = im + ii * rn * rn; if (kb > 0) cap = KNOCK_MAX / kb; }   // (a hard knock from the side or below sends it flying, but only so fast: never off across the whole map. Landing on top of it is not capped: what is under it takes that)
        const j = Math.min(jf, cap);
        if (free) { d.vx -= j * nx * im; d.vy -= j * ny * im; d.av -= j * rn * ii; if (vn < -40 || (Math.abs(nx) > 0.5 && Math.abs(b.vx) > 20)) d.st = 0; }   // (only a real knock or push keeps it from settling: just standing or leaning on a pile lets it come to rest under you)
        if (free && d.sb >= 0 && j > 0) {   // (v240) the soccer ball: a touch lifts it as well as knocking it on; caught between two players at once it squashes and pops up out from between them
          if (ny > -0.6 && vn < -50 && (w.tick || 0) - (d.kk || -99) > 6) { d.kk = w.tick || 0; d.vy = Math.min(d.vy, -(260 + 0.35 * Math.abs(vn))); }
          const tk = w.tick || 0; if (nx < -0.5) d.pL = tk; else if (nx > 0.5) d.pR = tk;
          if (d.pL !== undefined && d.pR !== undefined && Math.abs(d.pL - d.pR) <= 8 && tk - Math.min(d.pL, d.pR) <= 8) { d.vy = -820; d.vx *= 0.15; d.sq = 1; d.pL = d.pR = undefined; }
        }
        b.vx += j * nx / pm; b.vy += j * ny / pm;
        if (free && d.k === 'o' && j > 0) {   // your ball grips a ball it pushes, the way two rolling balls do (so one squeezed between you and another never gets spun backwards into you)
          const tx = ny, ty = -nx, wp = b.vx / R, px = -wp * (-ny * R), py = wp * (-nx * R);   // (your ball rolls: its surface where they touch moves with its spin)
          const vt = ((d.vx - (d.av || 0) * ry) - (b.vx + px)) * tx + ((d.vy + (d.av || 0) * rx) - (b.vy + py)) * ty, rt = rx * ty - ry * tx, kt = im + ii * rt * rt;
          if (kt > 0) { const jt = clamp(-vt / kt, -0.4 * j, 0.4 * j); d.vx += jt * tx * im; d.vy += jt * ty * im; d.av += jt * rt * ii; }
        }
        if (free && d.k === 'o' && d.gr && Math.abs(nx) > 0.5) d.av = d.vx / d.r;   // (a ball you push along the ground rolls the way it is pushed, never skidding on with its old spin)
        if (j < jf) { const vn2 = (b.vx - (d.vx - (d.av || 0) * ry)) * nx + (b.vy - (d.vy + (d.av || 0) * rx)) * ny; if (vn2 < 0) { b.vx -= vn2 * nx; b.vy -= vn2 * ny; } }   // (and you are held back to its pace)
      }
      if (kin) { if (vn < -5 || pen > 6) { const qx = b.x + nx * pen, qy = b.y + ny * pen; if (!boxHits(w, qx, qy, R - 3, R - 3)) { b.x = qx; b.y = qy; } } }   // (the server's idea of where a player is never goes through a crate it moves into: it stays against it, as the player's own ball does. What only rests on or leans against the player leaves it where it is, and it is never pushed into the ground)
      else {
        if (ny > 0.5 && free && !d.nap) {   // the thing is above you: it is lifted off you (so nothing can pin you down); only a ceiling stops you
          const sh = d.r ? null : shapeOf(d), ex = d.r || sh.ex, ey = d.r || sh.ey;
          if (!boxHits(w, d.x - nx * pen, d.y - ny * pen, ex - 2, ey - 2)) { d.x -= nx * pen; d.y -= ny * pen; }
          else if (!boxHits(w, b.x + nx * pen, b.y + ny * pen, R - 3, R - 3)) { b.x += nx * pen; b.y += ny * pen; if (b.vy < 0) b.vy = 0; }
          else {   // (held down by it with the ground right under you: never pushed into the ground, you are squeezed out sideways from under it instead, if there is room)
            const sx = b.x >= d.x ? 1 : -1, mv = Math.min(pen + 1, 6);
            if (!boxHits(w, b.x + sx * mv, b.y, R - 3, R - 3)) b.x += sx * mv; else if (!boxHits(w, b.x - sx * mv, b.y, R - 3, R - 3)) b.x -= sx * mv;
            if (b.vy < 0) b.vy = 0;
          }
        } else if (!boxHits(w, b.x + nx * pen, b.y + ny * pen, R - 3, R - 3)) { b.x += nx * pen; b.y += ny * pen; }
        else {   // pressed against a wall: you are never pushed into it (and so never squeezed out over the top of it). The crate stops against you instead, or you simply stay pressed between them
          const sh = d.r ? null : shapeOf(d), ex = d.r || sh.ex, ey = d.r || sh.ey;
          if (free && !boxHits(w, d.x - nx * pen, d.y - ny * pen, ex - 2, ey - 2)) { d.x -= nx * pen; d.y -= ny * pen; }
          else {   // (it cannot move either: you slide out along the wall instead, up or down or sideways, so you come to rest in the gap between a sloping crate and a wall, never sinking into the crate)
            const ay = Math.abs(ny) > 0.3 ? Math.min(16, pen / Math.abs(ny)) * Math.sign(ny) : 0, axx = Math.abs(nx) > 0.3 ? Math.min(16, pen / Math.abs(nx)) * Math.sign(nx) : 0;
            if (ay && !boxHits(w, b.x, b.y + ay, R - 3, R - 3)) { b.y += ay; if (ay < 0 && b.vy > 0) b.vy = 0; if (ay > 0 && b.vy < 0) b.vy = 0; }
            else if (axx && !boxHits(w, b.x + axx, b.y, R - 3, R - 3)) { b.x += axx; if (b.vx * axx < 0) b.vx = 0; }
          }
          const vd = d.vx * nx + d.vy * ny; if (free && vd > 0) { d.vx -= vd * nx; d.vy -= vd * ny; }
        }
      }   // (on the server a player only overlapping something, without moving into it, never moves it: their device and the server can differ by a pixel or two, and that must not make things creep)
      if (ny < 0.3) { if (nx < -0.1) sL = 1; else if (nx > 0.1) sR = 1; if (ny < -0.3) sU = 1; }
      if (ny < -0.6) {   // standing on it
        b.ground = true; if (ny < -0.92) { b.flat = true; b.gType = 1; }
      }
      if (spr) {   // a spring: touch its top and it throws you out the way its top faces (up, sideways, down or anything between: it tumbles and lands like a crate). A super spring: very far
        const ux = Math.sin(d.rot || 0), uy = -Math.cos(d.rot || 0), nu = nx * ux + ny * uy;
        let sx = 0, sy = 0; if (nu > 0.6) { sx = ux; sy = uy; } else if (nu < -0.6 && uy > 0.75) { sx = -ux; sy = -uy; }   // (its top; or, standing on its head, its bottom: pressed into the ground it squashes and throws you up all the same)
        const vs = vx0 * sx + vy0 * sy;
        if ((sx || sy) && (sy < -0.75 ? vs <= 0 : vs < -25)) { b.bnc = true; b.bnx = sx; b.bny = sy; b.bncV = d.kind === 6 ? SUPER_BOUNCE : 0; d.sq = 0.25; d.sqb = nu < 0 ? 1 : 0;
          if (!kin && !b.remote && b.kicked !== d) {   // and it is pushed back the other way (once per throw): standing up on the ground that goes into the ground, lying on its side it slides off across it
            b.kicked = d; if (!held) { d.vx = svx; d.vy = svy; d.av = sav; springKick(d, sx, sy, h[0], h[1]); }   // (not the whole weight of your ball slamming into it as well: a light spring would fly off across the map)
            if (w.follow) (w.kicks || (w.kicks = [])).push([d.uid >>> 0, Math.round(sx * 1000) / 1000, Math.round(sy * 1000) / 1000, Math.round(h[0] - d.x), Math.round(h[1] - d.y)]);   // (in a shared world the server is told, and does the same)
          }
        }   // (throwing you up, or nearly: land on it or roll onto it, as always. Any other way: only going into it)
      }
      d.touch = true;
    }
    if (sL && sR && sU) { b.ground = true; b.flat = true; b.gType = 1; }   // (resting in a V between two things is as good as level ground: you sit still)
  }

  const SUPER_BOUNCE = 1900, OBJ_BOUNCE = 950, OBJ_SUPER = 1500, BNC_KEEP = 900, SUB_PX = 10, SPR_KICK = 300, SPR_KICK_SUPER = 400, KNOCK_MAX = 700;
  function springKick(d, sx, sy, px, py) {   // a spring that throws something is pushed back the other way, at the point it was touched (hit off centre, it turns a little too). sx, sy: the way it threw
    const c = -(d.vx * sx + d.vy * sy), J = d.m * Math.max(0, (d.kind === 6 ? SPR_KICK_SUPER : SPR_KICK) - c), Px = -sx * J, Py = -sy * J, rx = px - d.x, ry = py - d.y;   // (up to that speed, never more: thrown again and again, it does not keep getting faster)
    d.vx += Px * d.im; d.vy += Py * d.im; d.av += 0.5 * d.ii * (rx * Py - ry * Px); d.nap = false; d.st = 0; d.sleep = false;
  }   // a super spring throws you about 900px up (more than 20 tiles)
  const ACC = 1800;   // about 0.15 s to top speed: crisp, but a very short tap still only moves you a few pixels
  const SJ_MUL = 1.42, JM_FILL = 0.345, JM_DRAIN = 7, JM_GRACE = 0.13, JM_HOLD = 0.2;   // the tall jump is about twice as high (height grows with speed squared). Two quick jumps fill the meter; it waits half a second at full
  const BOOST_T = 1.6, BOOST_V = MAXV * 2;   // seconds of steady rolling to fill the ring, and the boosted top speed (double)
  const ev = { lava: false, jumped: false, landed: false, down: false, bounced: false, splat: false, boosted: false, superJump: false, pad: false, portal: false, wetSave: false, chuteOpen: false, chuteUsed: false };

  /* ---------- floor boosters: a strip set into the ground that throws whatever rolls over it ---------- */
  const PAD_V = MAXV * 2.05, PAD_VS = MAXV * 3.4;   /* (v266: the floor booster a touch slower, just faster than a boost; the super one far faster than anything) */
  function padAt(w, x, bottom) {
    for (let i = 0; i < w.pads.length; i++) { const q = w.pads[i], fy = q.y * TS; if (x > q.x * TS - 4 && x < (q.x + q.w) * TS + 4 && bottom >= fy - 5 && bottom <= fy + 6) return q; }
    return null;
  }
  function addPad(w, q) { const p = { x: q[0], y: q[1], w: 2, dir: q[2] < 0 ? -1 : 1, sup: Math.abs(q[2]) >= 2, t: 0 }; w.pads.push(p); return p; }   /* (v266: a direction of -2 or 2 is a super floor booster) */
  /* ---------- portals: two holes in the ground, joined. Whatever goes into one comes out of the other, thrown to the side it was last heading ---------- */
  function addPortal(w, q) { const cv = Math.max(0, Math.min(1073741823, Math.round(+q[5] || 0))), p = { a: { x: (q[1] + 1) * TS, y: q[2] * TS }, b: { x: (q[3] + 1) * TS, y: q[4] * TS }, c: cv >= 4 ? (cv - 4) % 64 : cv, rgb: cv >= 4 ? Math.floor((cv - 4) / 64) : -1 };   // (v231: 4 and up: its builder's colour, as 4 + which of their pairs it is + 64 x the colour. 0 to 3: an older pair in the fixed colours)   // (c: which colours this pair is: each pair goes only to its own other half)
 w.portals.push(p); return p; }
  function portalThrow(w, d, pt, ey) {   // (v231) out of the other end, on a side where it fits: the way it was going if there is room there, else the other way. No room on either side: it stays on this end. Thrown only as far as there is room, so it does not hit a wall and come straight back in. Through again and again in a short while (something keeps feeding it back), it leaves portals alone for a while
    const hf = d.r || d.hw, hh = d.r || d.hh || d.hw, y = pt.to.y - ey - 2;
    const free = (x0, y0, x1, y1) => { for (let tx = Math.floor(x0 / TS); tx <= Math.floor(x1 / TS); tx++) for (let ty = Math.floor(y0 / TS); ty <= Math.floor(y1 / TS); ty++) if (SOLIDT(tile(w, tx, ty))) return false; return true; };
    const room = sd => { const x = pt.to.x + sd * (26 + hf + 2); if (!free(x - hf, y - hh, x + hf, y + hh - 1)) return -1; let r = 0; for (let k = 1; k <= 6; k++) { const xx = x + sd * k * 20; if (!free(xx - hf, y - hh - 8, xx + hf, y + hh - 4)) break; r = k * 20; } return r; };
    const dir = d.pdir || 1, r1 = room(dir), r2 = room(-dir); let sd = 0, r = 0;
    if (r1 >= 60 || (r1 >= 0 && r1 >= r2)) { sd = dir; r = r1; } else if (r2 >= 0) { sd = -dir; r = r2; }
    if (!sd) { d.pcd = 1; return false; }
    if (w.tick - (d.ptS || -1e9) > 1200) { d.ptS = w.tick; d.ptC = 0; } d.ptC = (d.ptC || 0) + 1;
    d.x = pt.to.x + sd * (26 + hf + 2); d.y = y; d.vx = sd * (r >= 120 ? 260 : 90 + r * 1.2); d.vy = r >= 120 ? -300 : -200; d.av = 0; d.pdir = sd; d.pcd = d.ptC >= 4 ? 8 : 0.8; d.tpT = w.tick; d.nap = false; d.st = 0;
    w.ev.push({ k: 'portal', x: pt.from.x, y: pt.from.y, x2: pt.to.x, y2: pt.to.y }); return true;
  }
  function portalAt(w, x, bottom) {
    for (let i = 0; i < w.portals.length; i++) { const p = w.portals[i];
      if (Math.abs(x - p.a.x) < 26 && bottom >= p.a.y - 6 && bottom <= p.a.y + 12) return { from: p.a, to: p.b };
      if (Math.abs(x - p.b.x) < 26 && bottom >= p.b.y - 6 && bottom <= p.b.y + 12) return { from: p.b, to: p.a }; }
    return null;
  }
  // ax: -1/0/1, jheld: jump button held. Set b.jbuf = 0.12 on a jump press.
  function step(b, w, ax, jheld, dt) {
    b.inVx = ax * (b.boost ? BOOST_V : MAXV); b.pressing = false; b.pushing = false;   // (how fast you are trying to go: when a shared crate holds you back, the server is told this, and pushes it for you)
    ev.lava = false; ev.crush = false; ev.jumped = false; ev.landed = false; ev.down = false; ev.bounced = false; ev.splat = false; ev.boosted = false; ev.superJump = false; ev.pad = false; ev.portal = false; ev.wetSave = false; ev.chuteOpen = false; ev.chuteUsed = false;
    const tx = Math.floor(b.x / TS), ty = Math.floor(b.y / TS);
    const water = tile(w, tx, ty) === 5;
    b.water = water;
    b.swimCool = Math.max(0, b.swimCool - dt);
    b.jbuf = Math.max(0, b.jbuf - dt);
    const wasGround = b.ground, preVy = b.vy;
    if (w.pads.length && b.ground && !water) { const pd = padAt(w, b.x, b.y + R); if (pd) { b.vx = approach(b.vx, pd.dir * (pd.sup ? PAD_VS : PAD_V), 9000 * dt); b.padHit = true; if (pd.t <= 0) { ev.pad = true; w.ev.push({ k: 'pad', x: (pd.x + pd.w / 2) * TS, y: pd.y * TS }); } pd.t = 0.3; } }

    if (water) {
      // swimming: slow, floaty. Hold jump to swim up; at the surface it hops you out.
      b.vx = approach(b.vx, ax * 190, (ax ? 650 : 400) * dt);
      const surface = tile(w, tx, ty - 1) !== 5;
      if (jheld || b.jbuf > 0) {
        if (surface) {
          if (b.swimCool <= 0) { b.vy = -520; b.swimCool = 0.35; b.jbuf = 0; ev.jumped = true; }
          else b.vy = approach(b.vy, -40, 1500 * dt);
        } else b.vy = approach(b.vy, -210, 2600 * dt);
      } else b.vy = approach(b.vy, 140, 1200 * dt);
      b.coyote = 0; b.boost = false; b.hold = 0; b.bcharge = 0; b.bReq = false;
    } else {
      const ice = b.flat && b.gType === 3;
      // Grip only when the ball's centre is over the tile. Ice: slippery, but pushing the
      // other way brakes you fairly quickly.
      // ax may be fractional (a gentle swipe = a slow roll). A short tap builds speed gradually, so it barely moves you.
      const turning = ax !== 0 && b.vx !== 0 && Math.sign(b.vx) !== Math.sign(ax);
      const rate = b.flat ? (ice ? (ax ? 520 : 90) : (ax ? (turning ? 2600 : ACC) : 1500)) : (ax ? 1100 : 140);
      let target = (ax && Math.sign(b.vx) === Math.sign(ax) && Math.abs(b.vx) > MAXV) ? b.vx : ax * MAXV;
      // boost: keep rolling the same way long enough and a ring fills; once it is full you can launch (button, pull, or automatically)
      const dir = ax > 0 ? 1 : ax < 0 ? -1 : 0;
      if (b.ground && dir && dir !== b.hdir) { b.hdir = dir; b.hold = 0; }
      if (!b.boost && b.ground) {   // the ring only fills while you roll along the ground; in the air it just keeps what it has
        if (dir && dir === b.hdir && Math.sign(b.vx) === dir && Math.abs(b.vx) > MAXV * 0.8) b.hold = Math.min(BOOST_T, b.hold + dt);
        else b.hold = Math.max(0, b.hold - dt * 2);
      }
      b.bcharge = b.hold / BOOST_T;
      if (b.pSpeed > 0) {   // sushi: for a minute your boost ring is always full. Boost whenever you like (turning or stopping still ends a boost, as always: just boost again)
        b.pSpeed = Math.max(0, b.pSpeed - dt);
        if (b.pSpeed > 0) { b.hold = BOOST_T; b.bcharge = 1; if (dir) b.hdir = dir; } else { b.hold = 0; b.bcharge = 0; }
      }
      if (!b.boost && b.bcharge >= 1 && dir && dir === b.hdir && (b.bReq || b.bAuto)) { b.boost = true; b.bdir = dir; b.btime = 0; b.hold = 0; b.bcharge = 0; ev.boosted = true; }
      b.bReq = false;
      let brate = rate;
      if (b.boost) {
        b.btime += dt;
        if (!dir || dir !== b.bdir) b.boost = false;
        else { target = dir * BOOST_V; brate = b.flat ? 2400 : 1500; if (b.btime > 0.25 && Math.abs(b.vx) < MAXV + 20) b.boost = false; }
      }
      b.vx = approach(b.vx, target, (b.boost ? brate : rate) * dt);
      b.coyote = b.ground ? 0.1 : Math.max(0, b.coyote - dt);
      // The jump meter: three perfect jumps in a row (full height, each started within a split second of landing) fill it. Jump again straight away while it is full and you get the extra tall jump.
      // Jump while it is full and you get an extra tall jump. Wait too long and it drains away. (Only your own ball has a meter.)
      b.holdLeft = Math.max(0, (b.holdLeft || 0) - dt);
      b.sjReq = Math.max(0, (b.sjReq || 0) - dt);   // (with a separate power-jump button: only a tap on that button, not the normal jump, uses the full meter)
      if (!b.noJm) {
        if (b.ground) {
          b.jmt += dt;
          if (b.jm >= 1) { if (b.jmt > JM_HOLD) b.jm = Math.max(0, b.jm - 3 * dt); }
          else if (b.jmt > JM_GRACE) b.jm = Math.max(0, b.jm - JM_DRAIN * dt);
        } else b.jmt = 0;   // frozen while you are in the air
      }
      if (b.pJump > 0) { b.pJump = Math.max(0, b.pJump - dt); b.jm = 1; b.jmt = 0; if (b.pJump <= 0) b.jm = 0; }   // a flower bouquet: a minute where every jump can be the extra tall one
      /* (v278) a jetpack: for as long as it lasts, holding jump is not a jump: it lifts you, steadily, wherever you are (like swimming up, but in the air). Let go and you fall as usual */
      if (b.pJet > 0) { b.pJet = Math.max(0, b.pJet - dt); b.jetOn = !!jheld && b.pJet > 0; if (b.jetOn) b.jbuf = 0; } else b.jetOn = false;
      const vyJet = b.vy;
      if (b.jbuf > 0 && b.coyote > 0) {
        const sup = (b.pJump > 0 || !b.noJm) && b.jm >= 1 && (!b.sjSep || b.sjReq > 0);
        b.vy = sup ? -JUMP * SJ_MUL : -JUMP; b.coyote = 0; b.jbuf = 0; b.ground = false; ev.jumped = true;   // (a boost carries on through a jump)
        if (sup) { b.holdLeft = 2; b.jm = b.pJump > 0 ? 1 : 0; b.jfill = false; ev.superJump = true; }   // the tall jump always gets its full height
        else if (!b.noJm) { b.jfill = true; b.jm0 = b.jm; b.jy0 = b.y; }   // the meter now fills as the jump climbs
        b.jmt = 0;
      }
      if (b.vy >= 0 || b.ground) b.launched = false;
      const g = GRAV * ((b.vy < 0 && !jheld && !b.launched && !b.ground && !(b.holdLeft > 0)) ? 7 : 1);   // (only in the air: rolling up a slope or a corner also has a tiny upward speed, and must not be slammed down)
         // let go early = tiny hop, hold = full jump
      b.vy = Math.min(MAXFALL + clamp((b.fall - 1.2) * 420, 0, 950), b.vy + g * dt);   // fall for long enough and you keep getting faster
      if (b.jetOn) { b.vy = approach(Math.min(vyJet, 600), -JET_V, JET_A * dt); b.fall = 0; }
      if (b.chute && !b.chuteOpen && !b.ground && b.vy > 300 && b.fall >= CHUTE_T && !(b.pJet > 0)) { b.chuteOpen = true; ev.chuteOpen = true; }   /* (v274; v279: never while you have a jetpack: you fly out of a fall yourself, and the parachute keeps for later) */
      if (b.chuteOpen && b.vy > CHUTE_FALL) b.vy = Math.max(CHUTE_FALL, b.vy - (CHUTE_BRAKE + GRAV) * dt);
    }

    const sub = Math.max(Math.abs(b.vx), Math.abs(b.vy)) * dt, ns = sub > SUB_PX ? Math.min(8, Math.ceil(sub / SUB_PX)) : 1;   // fast: the move is cut into short pieces, each one checked against the ground, so even a super spring or a very long fall never takes you into a block or through a platform
    b.bnc = false; b.bncV = 0; b.bnx = 0; b.bny = -1; b.kicked = null; let lava = false; const dyn = !b.ghost && w.dyn.length > 0;
    b.dt = dt / ns;   // (each piece pushes things for its own share of the moment, so pushing is the same however the move was cut up)
    let gr = false, gfl = false, gty = 0;
    for (let k = 0; k < ns; k++) { b.x += b.vx * dt / ns; b.y += b.vy * dt / ns; if (collide(b, w)) lava = true; if (dyn && k < ns - 1) collideDyn(b, w); if (b.ground) { gr = true; gfl = b.flat; gty = b.gType; } }   // (crates, balls and springs too, along the way: the last piece meets them below, as always)
    if (gr && !b.ground) { b.ground = true; b.flat = gfl; b.gType = gty; }   // (on the ground in any piece of the move is on the ground: rolling fast, the last piece can just skim it without pressing into it)
    if (b.jfill) { if (b.ground) b.jfill = false; else b.jm = Math.max(b.jm, Math.min(1, b.jm0 + JM_FILL * clamp((b.jy0 - b.y - 130) / 70, 0, 1))); }   // only a full-height jump fills the meter (a third of it), and only if you jump again within a split second of landing: three perfect jumps in a row make the tall one   // two full-height jumps fill the whole meter; a small hop fills a little
    b.rot += (b.vx * dt) / R;
    b.onSee = null;
    if (Math.abs(b.vx) > 15) b.pdir = b.vx > 0 ? 1 : -1;
    b.pcd = Math.max(0, (b.pcd || 0) - dt);
    ev.lava = lava;
    if (w.portals.length && !b.ghost && !b.pcd && b.vy > -60) { const pt = portalAt(w, b.x, b.y + R); if (pt) { const dir = b.pdir || 1; b.x = pt.to.x + dir * 36; b.y = pt.to.y - R - 2; b.vx = dir * Math.max(300, Math.abs(b.vx)); b.vy = -340; b.ground = false; b.flat = false; b.pcd = 0.6; b.fall = 0; b.launched = true; ev.portal = true; w.ev.push({ k: 'portal', x: pt.from.x, y: pt.from.y, x2: pt.to.x, y2: pt.to.y }); } }
    if (dyn) collideDyn(b, w);
    if (w.see.length) { seeBody(b, w, PLAYER_WT); if (!b.ghost) seeGuard(w, b, R); }
    if (w.ropes.length && !b.ghost) ropeBody(b, w, PLAYER_WT / 60);
    if (w.elv && w.elv.length && !b.ghost) { b._crush = false; elvBody(b, w, dt); if (b._crush) ev.crush = true; }   // (v255: riding an elevator, or crushed under one)
    const wet = water || tile(w, Math.floor(b.x / TS), Math.floor(b.y / TS)) === 5 || tile(w, Math.floor(b.x / TS), Math.floor((b.y + R * 0.8) / TS)) === 5;   // (checked again after moving: you can land in a shallow pool in the very same step)
    if (b.chuteOpen && (b.ground || wet || b.bnc)) { b.chuteOpen = false; b.chute = false; b.fall = 0; ev.chuteUsed = true; }   /* (v274: down under a parachute, however long the fall: it is used up, and you are fine) */
    else if (b.chuteOpen) b.fall = Math.min(b.fall, CHUTE_T);
    if (b.ground || wet) { if (!wasGround && !wet && !b.bnc && b.fall >= FALL_DIE) ev.splat = true; else if (wet && !wasGround && !b.bnc && b.fall >= FALL_DIE) ev.wetSave = true; b.fall = 0; }   // (v249: wetSave, a fall that would have killed you, caught by water)
    else if (b.vy > 300) b.fall += dt; else if (b.vy < 0) b.fall = 0;
    if (b.bnc && !water) {   // thrown out along the spring's top: that way at full speed, and what you had across it kept (only so much of it)
      const V = b.bncV || (jheld ? BOUNCE_HELD : BOUNCE), ux = b.bnx, uy = b.bny, vu = b.vx * ux + b.vy * uy;
      let tx = b.vx - vu * ux, ty = b.vy - vu * uy; const tl = Math.hypot(tx, ty); if (tl > BNC_KEEP) { tx *= BNC_KEEP / tl; ty *= BNC_KEEP / tl; }
      b.vx = tx + V * ux; b.vy = ty + V * uy; b.bnc = false; b.launched = true; b.ground = false; b.coyote = 0; ev.bounced = true;
    }
    if (!wasGround && b.ground && preVy > 380 && !wet) ev.landed = true;
    if (!wasGround && b.ground && preVy > 120) ev.down = true;   // (v241: came down on something, even from a small hop: for target practice)
    return ev;
  }

  const SOLIDT = t => t === 1 || t === 3 || t === 4 || t === 6 || t === 9;
  function maxPen(w, x, y, rad, list) {   // (for checking) the deepest that any two crates or balls near here are into each other
    const L = (list || w.dyn).filter(d => !(d.burn > 0) && !d.gone && Math.abs(d.x - x) < rad && Math.abs(d.y - y) < rad); let best = [0, 0, 0];
    for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
      const A = L[i], B = L[j], e = (A.r || A.hw * 1.42) + (B.r || B.hw * 1.42); if (Math.abs(A.x - B.x) > e || Math.abs(A.y - B.y) > e) continue;
      const out = [];
      if (!isBall(A) && !isBall(B)) obbHit(shapeOf(A), shapeOf(B), 0, out);
      else if (isBall(A) && isBall(B)) { const dd = Math.hypot(B.x - A.x, B.y - A.y) - A.r - B.r; if (dd < 0) out.push([0, 0, dd]); }
      else { const bx = isBall(A) ? B : A, bl = isBall(A) ? A : B, h = circBox(shapeOf(bx), bl.x, bl.y, bl.r); if (h) out.push(h); }
      for (const h of out) if (-h[2] > best[0]) best = [-h[2], A.uid >>> 0, B.uid >>> 0];
    }
    return best;
  }
  function restAll(w) {   // a world just put back together from memory (the host's device, or the server's own file): what is held up and clear of everything else is at rest from the very start, so nothing has to be worked out all over again. What is not held up falls, and what is inside something else is pushed out, as always
    const BK = 128, bk = new Map(), key = (cx, cy) => cx * 131072 + cy, near = [], ovl = [];
    if (w._dz) w._dz.fill(0); for (const d of w.dyn) d._dorm = false;   /* (v267: everything is looked at afresh) */
    for (const d of w.dyn) { if (d.burn > 0 || d.gone) continue; const k = key(Math.floor(d.x / BK), Math.floor(d.y / BK)); let a = bk.get(k); if (!a) bk.set(k, a = []); a.push(d); }
    const find = (x0, y0, x1, y1, r) => { r.length = 0; for (let cx = Math.floor((x0 - 90) / BK); cx <= Math.floor((x1 + 90) / BK); cx++) for (let cy = Math.floor((y0 - 90) / BK); cy <= Math.floor((y1 + 90) / BK); cy++) { const a = bk.get(key(cx, cy)); if (a) for (const o of a) if (o.x + 90 > x0 && o.x - 90 < x1 && o.y + 90 > y0 && o.y - 90 < y1) r.push(o); } return r; };
    const H = (x0, y0, x1, y1) => find(x0, y0, x1, y1, near), out = [];
    let rest = 0, woke = 0;
    for (const d of w.dyn) {
      if (d.burn > 0 || d.gone) continue;
      if (d.m0 && d.nap && d.x === d.hx && d.y === d.hy) { rest++; continue; }
      if (Math.abs(d.vx || 0) > 15 || Math.abs(d.vy || 0) > 15 || Math.abs(d.av || 0) > 0.3) { d.nap = false; d.st = 0; d.sleep = false; d.farT = 0; woke++; continue; }   // (v234: moving when it was saved: it carries on as it was going, never stopped dead)   // (the map's own toys, still where the map put them, start at rest as they always have)
      let clear = true; const e = d.r || Math.max(d.hw, d.hh || d.hw) * 1.42;
      for (const o of find(d.x - e, d.y - e, d.x + e, d.y + e, ovl)) {   // (inside another one by more than a hair: it has to be pushed out, so it is not at rest)
        if (o === d) continue; const f = e + (o.r || Math.max(o.hw, o.hh || o.hw) * 1.42); if (Math.abs(o.x - d.x) > f || Math.abs(o.y - d.y) > f) continue;
        out.length = 0;
        if (!isBall(d) && !isBall(o)) obbHit(shapeOf(d), shapeOf(o), 0, out);
        else if (isBall(d) && isBall(o)) { const q = Math.hypot(o.x - d.x, o.y - d.y) - d.r - o.r; if (q < 0) out.push([0, 0, q]); }
        else { const bx = isBall(d) ? o : d, bl = isBall(d) ? d : o, h = circBox(shapeOf(bx), bl.x, bl.y, bl.r); if (h) out.push(h); }
        if (out.some(h => -h[2] > 4)) { clear = false; break; }   // (v232: 4 px, not 1.5: a pile at rest presses its pieces a few px into each other under its own weight. Woken for that, a pile balanced on a ledge could topple on opening. Really inside one another is much more than that)
      }
      if (clear && hasSupport(w, d, H)) { d.nap = true; d.vx = d.vy = 0; d.av = 0; d.farT = 0; rest++; }
      else { d.nap = false; d.st = 0; d.sleep = false; d.farT = 0; woke++; }
    }
    return [rest, woke];
  }
  function ballPen(w, x, y, rad) {   /* (v315) how deep the deepest crate, ball or spring goes into a circle of radius rad at (x, y): 0 when it touches nothing. The server asks it of where a player really is (see pushThru in server.js) */
    const L = w.cand || w.dyn; let m = 0;
    for (let i = 0; i < L.length; i++) {
      const d = L[i]; if (d.burn > 0 || d.gone || Math.abs(d.x - x) > 110 || Math.abs(d.y - y) > 110) continue;
      if (d.k === 'b') { const h = circBox(shapeOf(d), x, y, rad); if (h && -h[2] > m) m = -h[2]; } else { const q = rad + d.r - Math.hypot(x - d.x, y - d.y); if (q > m) m = q; }
    }
    return m;
  }
  function bodyOverlaps(w, x0, y0, x1, y1, pad) {   // is any crate or ball on this box?
    for (let i = 0; i < w.dyn.length; i++) { const d = w.dyn[i]; if (d.burn > 0) continue; const e = d.r || d.hw; if (d.x + e > x0 - (pad || 0) && d.x - e < x1 + (pad || 0) && d.y + e > y0 - (pad || 0) && d.y - e < y1 + (pad || 0)) return true; }
    return false;
  }
  /* ---------- removing something for good (the delete tool) ----------
     q: ['b', uid] a crate, ball or spring; ['s', uid] a teeter-totter; ['pad', column, row] a floor booster; ['por', column, row] a pair of portals (by the yellow one);
     ['g', uid] a gate and its trigger. Nothing is taken out of the lists (everything keeps its place, so saves and the server still line up): it is just gone from the world. */
  /* One world, the same on every device. Things with no name of their own (portals, boosters, checkpoint flags) are deleted by where they stand:
     deleting one that somebody built simply takes it off the list of built things (so a new one can go in the same place, and be deleted again);
     only deleting one of the map's own leaves a note, and those notes are applied before anything built is put in. */
  const coordDel = q => q[0] === 'por' || q[0] === 'pad' || q[0] === 'c' || q[0] === 'base' || q[0] === 'pwr' || q[0] === 'mg' || q[0] === 'dc';   /* (v305: a decoration too) */
  function delCancel(L, q) {
    if (q[0] === 'por' || q[0] === 'pad' || q[0] === 'base' || q[0] === 'pwr' || q[0] === 'mg' || q[0] === 'dc') { const a = L.misc || [], i = a.findIndex(m => m[0] === q[0] && m[1] === q[1] && m[2] === q[2]); if (i >= 0) { a.splice(i, 1); return true; } }
    else if (q[0] === 'c') { const a = L.cps || [], i = a.findIndex(c => c[0] === q[1] && c[1] === q[2]); if (i >= 0) { a.splice(i, 1); return true; } }
    return false;
  }
  function addCancel(L, k, x, y) { const d = L.dels; if (!d) return; for (let i = d.length - 1; i >= 0; i--) if (d[i][0] === k && d[i][1] === x && d[i][2] === y) d.splice(i, 1); }   // (something new is built where one was deleted long ago: that old note must never take the new one away)
  function normBuild(L) { const d = L.dels; if (!d) return L; for (let i = d.length - 1; i >= 0; i--) if (Array.isArray(d[i]) && coordDel(d[i]) && delCancel(L, d[i])) d.splice(i, 1); return L; }
  /* Who built what. Every thing built in a world (a crate, a gate, a flag, dirt, a deletion...) belongs to the player who made it, by their own number (never their name).
     The world keeps this as an owner book: for each record, the numbers of whoever built one there (several, when several are on the very same spot). It goes everywhere
     the world goes: the server, saves, guests, shared copies. Limits are counted from it, so leaving, coming back or sharing never gives anybody extra. */
  const BOOK_K = { props: 'p', gates: 'g', misc: 'm', cps: 'c', dels: 'd' };
  function bkey(k, q) { return k + ':' + q.join(','); }
  function bookAdd(book, k, q, tag) { const key = bkey(k, q), a = book[key] || (book[key] = []); a.push(tag >>> 0); return book; }
  function bookDel(book, k, q, tag) { const key = bkey(k, q), a = book[key]; if (!a) return; const i = tag !== undefined && a.indexOf(tag >>> 0) >= 0 ? a.indexOf(tag >>> 0) : 0; a.splice(i, 1); if (!a.length) delete book[key]; }
  function bookReader(book) {   // reads owners off a book in record order: each record of the same kind and place takes the next number
    const used = new Map(), ok = book && typeof book === 'object';
    return (k, q) => { if (!ok) return undefined; const key = bkey(k, q), a = book[key]; if (!Array.isArray(a)) return undefined; const n = used.get(key) | 0; used.set(key, n + 1); const t = a[n]; return Number.isFinite(t) ? t >>> 0 : undefined; };
  }
  function bookClean(book, L) {   // a book from outside: only numbers, only for records the world really has, never more owners than records
    const out = {}, rd = bookReader(book);
    for (const name in BOOK_K) for (const q of (L[name] || [])) { if (!Array.isArray(q)) continue; const t = rd(BOOK_K[name], q); if (t !== undefined) bookAdd(out, BOOK_K[name], q, t); }
    return out;
  }
  function buildHash(L) {   // a fingerprint of everything built and deleted in a world (the order does not matter): two devices with the same number have the same world
    let h = 0; const one = (k, q, n) => { let s = k; for (let i = 0; i < n; i++) s += ',' + (typeof q[i] === 'number' ? Math.round(q[i]) : q[i]); let f = 2166136261; for (let i = 0; i < s.length; i++) { f ^= s.charCodeAt(i); f = Math.imul(f, 16777619); } h = (h + (f >>> 0)) >>> 0; };
    (L.props || []).forEach(q => one('p', q, 3)); (L.gates || []).forEach(q => one('g', q, 5)); (L.misc || []).forEach(q => one('m', q, q[0] === 'por' || q[0] === 'rope' ? 5 : 4)); (L.cps || []).forEach(q => one('c', q, 2)); (L.dels || []).forEach(q => one('d', q, q.length));
    return h;
  }
  function wakeAround(w, x0, y0, x1, y1) {   // something here was taken away (a crate, a plank, a tile of ground): whatever rests on it or against it looks again at once, wherever it is, near anybody or not
    for (let i = 0; i < w.dyn.length; i++) { const o = w.dyn[i]; if (o.burn > 0 || !o.nap) continue; const e = (o.r || Math.max(o.hw, o.hh || o.hw) * 1.42) + 8; if (o.x + e > x0 && o.x - e < x1 && o.y + e > y0 && o.y - e < y1) { o.nap = false; o.st = 0; o.sleep = false; o.farT = 0; } }
  }
  function applyDel(w, q) {
    if (!Array.isArray(q)) return false;
    const k = q[0], u = q[1] >>> 0;
    if (k === 'b') { const d = w.dynBy.get(u); if (!d || d.gone) return false; { const e = (d.r || Math.max(d.hw, d.hh || d.hw) * 1.42) + 4; wakeAround(w, d.x - e, d.y - e, d.x + e, d.y + e); } d.gone = true; d.burn = 1e9; d.bl = 0; d.bx = d.by = -99999; d.x = d.y = -99999; d.vx = d.vy = 0; d.av = 0; d.nap = false; return true; }
    if (k === 's') { const s = w.see.find(e => e.uid === u && !e.gone); if (!s) return false; wakeAround(w, s.cx - s.hl - 20, s.cy - 60, s.cx + s.hl + 20, s.cy + 30); s.gone = true; s.cx = s.cy = -1e6; s.av = 0; s.sav = 0; return true; }
    if (k === 'r') { const r = (w.ropes || []).find(e => e.uid === u && !e.gone); if (!r) return false; wakeAround(w, Math.min(r.ax, r.bx) - 20, Math.min(r.ay, r.by) - 60, Math.max(r.ax, r.bx) + 20, Math.max(r.ay, r.by) + 120); r.gone = true; return true; }
    if (k === 'e') { const e = (w.elv || []).find(o => o.uid === u && !o.gone); if (!e) return false; e.gone = true; return true; }   // (v255: an elevator)
    if (k === 'base') { const b = (w.bases || []).find(e => !e.gone && e.tx === q[1] && e.ty === q[2]); if (!b) return false; w.bases.splice(w.bases.indexOf(b), 1); w._nbv = (w._nbv | 0) + 1; return true; }
    if (k === 'mg') return (w.games || []).some(g => g.tx === q[1] && g.ty === q[2]);   // (a mini game: it goes once the lists are looked at again, see setGames)
    if (k === 'pwr') { const p = (w.pwrs || []).find(e => !e.gone && e.tx === q[1] && e.ty === q[2]); if (!p) return false; p.gone = true; return true; }
    if (k === 'dc') return delDeco(w, q[1], q[2]);   /* (v305: a decoration) */
    if (k === 'pad') { const p = w.pads.find(e => !e.gone && e.x === q[1] && e.y === q[2]); if (!p) return false; p.gone = true; p.x = p.y = -100000; return true; }
    if (k === 'por') { const p = w.portals.find(e => !e.gone && Math.round(e.a.x / TS) - 1 === q[1] && Math.round(e.a.y / TS) === q[2]); if (!p) return false; p.gone = true; p.a.x = p.b.x = -1e7; return true; }
    if (k === 'g') {
      const d = w.doors.find(e => e.uid === u && !e.gone); if (!d) return false;
      for (let yy = d.y; yy < d.y + d.h; yy++) for (let xx = d.x; xx < d.x + d.w; xx++) if (xx >= 0 && xx < w.W && yy >= 0 && yy < w.H && w.grid[yy * w.W + xx] === 9) w.grid[yy * w.W + xx] = 0;
      wakeAround(w, d.x * TS - 4, d.y * TS - 4, (d.x + d.w) * TS + 4, (d.y + d.h) * TS + 4);
      d.gone = true; d.open = true; d.latched = true; d.x = d.y = -100000;
      for (const q2 of w.plates.concat(w.btns)) if (q2.to && q2.to.every(i => !w.doors[i] || w.doors[i].gone)) { q2.gone = true; q2.x = q2.y = -100000; }   // (its trigger goes with it, unless it still works another gate)
      return true;
    }
    return false;
  }
  function liftOut(w, tx, r) {   // ground has just grown on this tile: whatever was sitting in it is lifted out on top (never left buried)
    const x0 = tx * TS, y0 = r * TS, x1 = x0 + TS;
    for (let i = 0; i < w.dyn.length; i++) {
      const d = w.dyn[i]; if (d.burn > 0) continue; const e = d.r || d.hw;
      if (!(d.x + e > x0 && d.x - e < x1 && d.y + e > y0 && d.y - e < y0 + TS)) continue;
      let ny = y0 - e - 0.5, ok = false;
      for (let k = 0; k < 6; k++) { if (!SOLIDT(tile(w, Math.floor((d.x - e + 2) / TS), Math.floor((ny + e - 1) / TS))) && !SOLIDT(tile(w, Math.floor((d.x + e - 2) / TS), Math.floor((ny + e - 1) / TS))) && !SOLIDT(tile(w, Math.floor((d.x - e + 2) / TS), Math.floor((ny - e + 1) / TS))) && !SOLIDT(tile(w, Math.floor((d.x + e - 2) / TS), Math.floor((ny - e + 1) / TS)))) { ok = true; break; } ny -= TS; }
      if (ok) { d.y = ny; d.vy = 0; d.nap = false; d.rest = 0; d.sleep = false; }
    }
  }
  /* ----- bots: one brain everywhere (on your own device when you play offline, on the server in a private world). They run the real route, jump the gaps,
     keep out of lava, and they are solid like anyone: they push crates, tip planks, cross rope bridges, press buttons and stand on plates ----- */
  const BSOLID = t => t === 1 || t === 3 || t === 4 || t === 6;
  const brnd = (a, b) => a + Math.random() * (b - a);
  const botOob = (w, b) => b.x < -OOB * TS || b.x > (w.W + OOB) * TS || b.y < -OOB * TS || b.y > killYAt(w, b.x);
  function botRuns(w, A) {
    const out = []; let s = null;
    for (let x = A[0]; x < A[0] + A[2]; x++) { if (BSOLID(tile(w, x, A[1]))) { if (s === null) s = x; } else if (s !== null) { out.push([s, x - 1]); s = null; } }
    if (s !== null) out.push([s, A[0] + A[2] - 1]);
    if (!out.length) out.push([A[0], A[0] + A[2] - 1]);
    return out;
  }
  const runMid = r => (r[0] + r[1] + 1) / 2 * TS;
  const runPick = (bt, r) => { if (bt.pickI !== bt.i) { bt.pickI = bt.i; bt.pickF = Math.random(); } const wd = r[1] - r[0]; return (r[0] + 0.5 + Math.max(0, wd - 0.4) * (0.2 + 0.6 * bt.pickF) + (wd < 1 ? 0 : 0)) * TS; };   // (somewhere on the platform, not always the middle: no two bots take exactly the same line)
  const inRun = (x, r) => { const t = Math.floor(x / TS); return t >= r[0] && t <= r[1]; };
  function botPlan(bt, w) {   // where to head on the route: the next part of it (or the one before, for a bot going back the way it came)
    const path = w.map.path, dir = bt.dir || 1, A = path[bt.i], B = path[bt.i + dir];
    if (!A) { bt.far = null; bt.bRun = null; bt.tcx = w.map.flag[0] * TS; return; }
    if (!B) { bt.far = null; bt.bRun = botRuns(w, A)[0]; bt.tcx = dir > 0 ? w.map.flag[0] * TS : runMid(bt.bRun); return; }
    const d = Math.sign((B[0] + B[2] / 2) - (A[0] + A[2] / 2)) || 1, ra = botRuns(w, A), rb = botRuns(w, B);
    let water = false; for (let x = A[0]; x < A[0] + A[2]; x++) if (tile(w, x, A[1]) === 5) { water = true; break; }
    bt.far = water ? (d > 0 ? ra[ra.length - 1] : ra[0]) : null;
    bt.bRun = d > 0 ? rb[0] : rb[rb.length - 1];
  }
  /* who a bot is. Racers try to finish (some are great, some miss jumps); explorers roam up, down or sideways; builders put up little towers, stairs and bridges;
     chill ones hang around and talk; wanderers just roll about near where they are. Everybody stops for a bit now and then. */
  const KINDS = [['racer', 0.45], ['explorer', 0.3], ['builder', 0.14], ['chill', 0.11]];   // (v227: no more bots that only roll about the start: everybody goes somewhere)
  function botMake(o) {
    let r = Math.random(), kind = 'racer'; for (const k of KINDS) { if (r < k[1]) { kind = k[0]; break; } r -= k[1]; }
    if (o && o.kind) kind = o.kind;
    const skill = kind === 'racer' ? (Math.random() < 0.35 ? brnd(0.9, 1) : Math.random() < 0.65 ? brnd(0.55, 0.88) : brnd(0.2, 0.55)) : brnd(0.35, 0.9);
    return Object.assign({ type: kind === 'wander' ? 'wander' : 'runner', kind, ex: ['up', 'down', 'side'][Math.floor(Math.random() * 3)], skill, err: (1 - skill) * 0.14, chatty: brnd(0.3, 1.5),
      life: kind === 'wander' ? brnd(600, 1800) : kind === 'racer' ? brnd(1500, 4000) : brnd(1200, 3600), careful: kind === 'racer' && Math.random() < 0.3 + skill * 0.6, pace: Math.random() < 0.4 ? 1 : brnd(0.6, 0.95), mapReader: Math.random() < 0.65, dir: 1, age: 0, i: 0, dead: 0, idle: 0, tcx: 0, tap: false, hold: 0, jumpAt: 0, finished: false, leaveT: 0,
      wT: 0, wax: 0, wHigh: false, lostT: 0, far: null, bRun: null, b: null, gT: 0, airT: 0, airAx: null, danger: false, stT: 0, stX: 0, back: 0, crown: 0, out: [], chatCd: brnd(2, 10), first: true, built: 0, buildT: brnd(6, 18) }, o || {});
  }
  function zoneEdge(w, x) { return x < TS || x > (w.W - 1) * TS; }
  function botSpawn(bt, w) {   // exactly like a player: at the start, or (once) at the last checkpoint flag it touched
    const m = w.map, cps = m.checkpoints, cp = bt.cpArmed >= 0 && cps && cps[bt.cpArmed] && cps[bt.cpArmed][0] > -9999 ? cps[bt.cpArmed] : null;
    if (cp) { let y = cp[1] * TS - R - 1; for (let k = 0; k < 6 && BSOLID(tile(w, cp[0], Math.floor(y / TS))); k++) y -= TS; bt.b = newBody((cp[0] + 0.5) * TS, y); bt.cpUsed = bt.cpArmed; bt.cpArmed = -1; }
    else { const sp = bt.kind !== 'racer' ? botSpot(bt, w) : null; bt.b = sp ? newBody(sp[0], sp[1]) : newBody(m.start[0], m.start[1]); }   // (v228: a bot that explores, builds or hangs about turns up somewhere along the way, as if it had been playing a while, and after a fall carries on near where it was: never the whole crowd at the start)
    bt.b.bot = true; bt.b.noJm = true; bt.anchor = bt.b.x;
    botSync(bt, w);
    if (bt.kind === 'explorer' || bt.kind === 'builder' || bt.kind === 'chill') exGoal(bt, w); else { bt.dir = racerDir(bt, w); botPlan(bt, w); }
    bt.jumpAt = 0; bt.idle = brnd(0.1, 0.8); bt.stT = 0; bt.stX = bt.b.x; bt.back = 0; bt.lostT = 0; bt.goal = null; bt.jplan = null; bt.fun = null;
    { /* nobody sets off the same way: some go at once, some look around first, hop, wiggle, or wander the wrong way for a moment */
      const again = bt.spawns = (bt.spawns || 0) + 1, r = Math.random() / (again > 1 ? 0.45 : 1), sd = Math.random() < 0.5 ? -1 : 1;
      if (r < 0.2) bt.idle = brnd(1, 4.5);
      else if (r < 0.34) bt.fun = { k: 'hop', n: 1 + Math.floor(Math.random() * 3) };
      else if (r < 0.52) bt.fun = { k: 'walk', ax: sd, t: brnd(0.5, 2), n: 0, hop: Math.random() < 0.4 };
      else if (r < 0.62) bt.fun = { k: 'walk', ax: sd, t: brnd(0.4, 1), n: 1 + Math.floor(Math.random() * 2), hop: Math.random() < 0.3 };
      else if (r < 0.7) bt.fun = { k: 'spin', t: brnd(0.7, 1.6) };
      else if (r < 0.8) bt.idle = brnd(0.8, 2.2);
    }
  }
  function finI(w) {   // the part of the route nearest the finish flag
    if (w._finI !== undefined && w._finF === w.map.flag) return w._finI;
    const path = w.map.path, f = w.map.flag; let best = path.length - 1, bd = 1e9;
    for (let j = 0; j < path.length; j++) { const A = path[j], dx = f[0] < A[0] ? A[0] - f[0] : f[0] > A[0] + A[2] ? f[0] - A[0] - A[2] : 0, dd = dx + Math.abs(f[1] - A[1]) * 2; if (dd < bd) { bd = dd; best = j; } }
    w._finI = best; w._finF = w.map.flag; return best;
  }
  function racerDir(bt, w) {   // a racer who knows where the finish is heads for it; one who does not explores along the route until it sees it
    const n = w.map.path.length;
    if (bt.knowsFin) return Math.sign(finI(w) - bt.i) || 1;
    if (bt.i >= n - 1) bt.exDir = -1; else if (bt.i <= 0) bt.exDir = 1;
    return bt.exDir || 1;
  }
  function botSpot(bt, w) {   // a safe place to stand somewhere along the route, away from the start and the finish (near where it last was, after a fall)
    const path = w.map.path, n = path ? path.length : 0; if (n < 12) return null; const lo = Math.max(3, Math.floor(n * 0.08)), fi = finI(w);
    for (let k = 0; k < 10; k++) {
      const j = bt.spawns > 0 && bt.i > lo ? Math.max(lo, Math.min(n - 1, (bt.i | 0) + Math.floor(Math.random() * 17) - 8)) : lo + Math.floor(Math.random() * (n - lo));
      if (Math.abs(j - fi) < Math.max(3, n * 0.05)) continue; const A = path[j]; if (!A) continue;
      const tx = Math.floor(A[0] + Math.random() * Math.max(1, A[2])), ty = A[1];
      if (!BSOLID(tile(w, tx, ty)) || tile(w, tx, ty) === 2 || BSOLID(tile(w, tx, ty - 1)) || BSOLID(tile(w, tx, ty - 2))) continue;   // (solid ground under it, not lava, and room to stand)
      if (w.map.zones && zoneP(w.map, (tx + 0.5) * TS, ty * TS, TS)) continue;
      bt.i = j; return [(tx + 0.5) * TS, ty * TS - R - 1];
    }
    return null;
  }
  function botSync(bt, w) {   // which part of the route the bot is on (after coming back, or after wandering off it)
    const path = w.map.path, b = bt.b, tx = b.x / TS, ty = (b.y + R + 2) / TS; let best = bt.i | 0, bd = 1e9;
    for (let j = 0; j < path.length; j++) { const A = path[j], dx = tx < A[0] ? A[0] - tx : tx > A[0] + A[2] ? tx - A[0] - A[2] : 0, dd = dx + Math.abs(ty - A[1]) * 2; if (dd < bd) { bd = dd; best = j; } }
    bt.i = best; return bd;
  }
  function exGoal(bt, w) {   // an explorer (or a builder looking for a spot, or a chill one looking for somewhere to sit) picks somewhere to go anywhere on the map: up, down or along, away from where the other bots are already headed, and never the start or the finish to hang about in
    const path = w.map.path, n = path.length, here = path[bt.i] || path[0], fi = finI(w), taken = w._botGoals || (w._botGoals = []);
    let best = Math.min(n - 1, bt.i + 8), bs = -1e9;
    for (let k = 0; k < 24; k++) {
      const j = Math.floor(Math.random() * n); if (Math.abs(j - bt.i) < (bt.kind === 'chill' ? 3 : 6)) continue;
      const A = path[j]; let sc = bt.kind === 'builder' ? -Math.abs(j - bt.i) * 0.3 : bt.ex === 'up' ? (here[1] - A[1]) * 0.5 : bt.ex === 'down' ? (A[1] - here[1]) * 0.5 : Math.abs(j - bt.i) * 0.15;
      if (j < Math.max(4, n * 0.08) || Math.abs(j - fi) < Math.max(3, n * 0.05)) sc -= 40;   // (not the start, not the finish)
      for (const g of taken) if (g.w === w && Math.abs(g.j - j) < Math.max(4, n * 0.06)) sc -= 12;   // (somewhere nobody else is going)
      sc += Math.random() * 8; if (sc > bs) { bs = sc; best = j; }
    }
    taken.push({ w, j: best }); if (taken.length > 24) taken.shift();
    bt.goalI = best; bt.dir = Math.sign(best - bt.i) || 1; bt.iT = 0; botPlan(bt, w);
  }
  function botLand(bt, w) {
    const b = bt.b, path = w.map.path, tx = Math.floor(b.x / TS), ty = Math.floor((b.y + R + 2) / TS), back = bt.kind === 'racer' ? 2 : 8;
    for (let j = Math.max(bt.kind === 'racer' ? bt.minI || 0 : 0, bt.i - back); j <= Math.min(path.length - 1, bt.i + 8); j++) {
      const A = path[j];
      if (ty === A[1] && tx >= A[0] && tx < A[0] + A[2]) {
        bt.lostT = 0;
        if (j !== bt.i) { if ((j - bt.i) * (bt.dir || 1) > 0) { bt.stT = 0; bt.iT = 0; bt.dI = 0; } bt.i = j; if (bt.goalI !== undefined && bt.kind !== 'racer') bt.dir = Math.sign(bt.goalI - j) || bt.dir; if (bt.kind === 'racer') { bt.dir = racerDir(bt, w); if (Math.random() < (bt.careful ? 0.3 : 0.12)) bt.idle = brnd(0.4, 1.8); } else if (Math.random() < 0.15) bt.idle = brnd(0.5, 2.5); botPlan(bt, w); }   // (a careful racer stops now and then to look at what comes next)
        return true;
      }
    }
    return false;
  }
  function botSim(bt, w, ax, T, holdFrom, holdTo) {   // a quick pretend-run (it cannot touch anything real)
    const c = Object.assign({}, bt.b, { ghost: true }), sw = Object.assign({}, w, { see: [], ev: [], portals: [], ropes: [], elv: [] }), dt = 1 / 30, n = Math.round(T / dt);
    let h = holdFrom;
    for (let i = 0; i < n; i++) {
      const jh = h < holdTo; h += dt;
      const ev = step(c, sw, ax, jh, dt);
      if (ev.lava || ev.splat || botOob(sw, c)) return { dead: true, t: i * dt, x: c.x, y: c.y };
      if (c.ground && i > 1) return { dead: false, land: true, t: i * dt, x: c.x, y: c.y };
    }
    return { dead: false, land: false, t: T, x: c.x, y: c.y };
  }
  function botAirPick(bt, w, aa) {
    const nxt = w.map.path[bt.i + (bt.dir || 1)] || w.map.path[bt.i], ty = nxt ? nxt[1] * TS - R : bt.b.y, opts = aa === 0 ? [0] : [aa, 0, -aa];
    let best = aa, bs = -1e9;
    for (let k = 0; k < opts.length; k++) {
      const r = botSim(bt, w, opts[k], 1.5, bt.hold, bt.tap ? 0.1 : 0.36);
      const sc = r.dead ? -100000 + r.t * 1000 : (r.land ? 0 : -3000) - Math.abs(r.x - bt.tcx) - 0.4 * Math.abs(r.y - ty) - k * 6;
      if (sc > bs) { bs = sc; best = opts[k]; }
    }
    return best;
  }
  function doorAhead(w, b, d, far) {   // a closed gate between the bot and where it is going: which one
    const tx0 = Math.floor(b.x / TS), r0 = Math.floor((b.y - R + 3) / TS), r1 = Math.floor((b.y + R - 3) / TS), n = Math.min(8, Math.ceil(far / TS) + 1);
    for (let k = 1; k <= n; k++) {
      const tx = tx0 + d * k;
      for (let ty = r0; ty <= r1; ty++) { const t = tile(w, tx, ty); if (t === 9) { for (let i = 0; i < w.doors.length; i++) { const q = w.doors[i]; if (!q.gone && !q.open && tx >= q.x && tx < q.x + q.w && ty >= q.y && ty < q.y + q.h) return i; } } }
      if (BSOLID(tile(w, tx, Math.floor(b.y / TS)))) return -1;
    }
    return -1;
  }
  function reachSim(bt, w, gx, gy, ax0, t0, hold) {   // jump now, roll ax0 for t0 seconds, then steer for the spot: does it land there?
    const c = Object.assign({}, bt.b, { ghost: true, jbuf: 0.12 }), sw = Object.assign({}, w, { see: [], ev: [], portals: [], ropes: [], elv: [] }), dt = 1 / 30;
    for (let i = 0, t = 0; i < 54; i++, t += dt) {
      const dx = gx - c.x, ax = t < t0 ? ax0 : Math.abs(dx) < 0.5 * c.vx * c.vx / 1800 + 4 && Math.sign(c.vx) === Math.sign(dx) ? -Math.sign(c.vx) : Math.sign(dx);
      const ev = step(c, sw, ax, t < hold, dt);
      if (ev.lava || ev.splat || botOob(sw, c)) return false;
      if (c.ground && i > 2) return Math.abs(c.x - gx) < TS * 0.55 && Math.abs(c.y + R - gy) < 10;
    }
    return false;
  }
  function planReach(bt, w, gx, gy, B) {   // a way up onto a spot above (a red button on a ledge): find a jump that gets there, or back off for a run-up
    for (const hold of [0.36, 0.22]) for (const ax0 of [Math.sign(gx - bt.b.x) || 1, 0, -(Math.sign(gx - bt.b.x) || 1)]) for (const t0 of [0, 0.25]) {
      if (B.n <= 0) return null; B.n -= 0.5;
      if (reachSim(bt, w, gx, gy, ax0, t0, hold)) return { ax0, t0, hold, t: 0 };
    }
    return null;
  }
  const dynAhead = (w, b, d) => { for (let i = 0; i < w.dyn.length; i++) { const q = w.dyn[i]; if (q.burn > 0) continue; const e = q.r || q.hw || 20; if (Math.abs(q.y - b.y) < e + R && (q.x - b.x) * d > 0 && Math.abs(q.x - b.x) < e + R + 14) return true; } return false; };
  /* ----- what bots say. Lots of different lines, picked at random and never the same one twice in a row in a world, so it feels like real people ----- */
  /* what bots say: exactly what a player can send, nothing more. 'pN' is a ready-made phrase (Hi!, Thanks, Help!...), 'eN' one of the faces,
     'sA.B' a built message ("Can you open the gate?", "Where is the button?"...). Picked at random, never the same one twice in a row in a world. */
  const L = {
    hi: ['p0', 'p0', 'p0', 'e0', 'p17'], bye: ['p1', 'p1', 'e0'],
    die: ['p19', 'p19', 'e5', 'e2', 'e1', 'e8'], dieLava: ['s4.0', 'p19', 'e5'], dieGap: ['s4.4', 'p19', 'e5'], restart: ['p19', 'p17', 'e2'], retry: ['p17', 'e3', 'p15', 's5.4'],
    stuck: ['s7.2', 'e3', 'p13', 's0.0', 'e4'], gate: ['s0.5', 's0.4', 's7.6', 'p13', 's6.6', 's4.5'], gateOk: ['p16', 'p11', 'p17', 'p15', 's6.5'],
    fin: ['p7', 'e6', 'e0', 'p6', 'e7', 'e1', 'p17'], finOther: ['p18', 'p8', 'p6', 'p7', 'e8'],
    build: ['s10.0', 's9.0', 'e6', 'p7'], explore: ['s10.0', 'p11', 'e8', 'p6'],
    chill: ['e0', 'e1', 'e6', 'p15'], fun: ['e1', 'e0', 'p6', 's10.0'], warn: ['s4.0', 's4.4', 's4.3', 's4.6', 'p14'],
    seeBuild: ['p8', 'p6', 'p7', 'e8', 's3.0'], helpBuild: ['p16', 's9.0', 'e0'],
    ok: ['p15', 'p2'], follow: ['p15', 'p2', 'p17'], wait: ['p15', 'p2'], btn: ['p15', 'p2', 's9.7'], noBtn: ['s7.6', 'p3', 'p5', 'e3'], buildFor: ['p15', 'p2', 's9.0'],
    nope: ['p3', 'p5'], thanks: ['e0', 'e7', 'p15'], gl: ['p9', 'p4'], first: ['p15', 'p17'], go: ['p17', 'p11']
  };
  const msgOf = c => c[0] === 's' ? { k: 'msg', a: +c.slice(1).split('.')[0], b: +c.split('.')[1] } : { k: 'msg', i: (c[0] === 'p' ? 10 : 0) + (+c.slice(1)) };
  const EM = { happy: 0, laugh: 1, angry: 2, q: 3, cry: 5, cool: 6, love: 7, wow: 8, sleepy: 9 };
  function say(bt, st, pool, force) {
    if (!force && ((bt.chatCd > 0) || (st.cd > 0))) return false;
    const list = L[pool]; if (!list) return false;
    let s = list[Math.floor(Math.random() * list.length)];
    for (let k = 0; k < 4 && st.recent.indexOf(s) >= 0; k++) s = list[Math.floor(Math.random() * list.length)];
    st.recent.push(s); if (st.recent.length > 6) st.recent.shift();
    bt.out.push(msgOf(s)); bt.chatCd = brnd(16, 50) / bt.chatty; st.cd = brnd(3.5, 9); return true;
  }
  function emote(bt, st, i, force) { if (!force && bt.chatCd > 0) return; bt.out.push({ k: 'msg', i }); bt.chatCd = brnd(6, 20) / bt.chatty; }
  const pickEm = a => a[Math.floor(Math.random() * a.length)];
  /* ----- building: little things only, a few blocks each, and never more than 30 bot blocks in a world (the oldest go first) ----- */
  const BOT_TILES = 24;
  function tileFree(w, x, y, ctx) {
    if (x < 1 || y < 1 || x >= w.W - 1 || y >= w.H - 1 || tile(w, x, y) !== 0 || gadgetTile(w, x, y)) return false;
    { const G = v => v === 1 || v === 3; if (!(G(tile(w, x, y + 1)) || G(tile(w, x, y - 1)) || G(tile(w, x - 1, y)) || G(tile(w, x + 1, y)))) return false; }   // (the same rule as for a player: dirt only grows out of dirt or ice (v306), side to side)
    if (zoneT(w, x, y)) return false;
    const cx = (x + 0.5) * TS, cy = (y + 0.5) * TS;
    for (const p of ctx.balls) if (Math.abs(p.x - cx) < TS / 2 + R + 3 && Math.abs(p.y - cy) < TS / 2 + R + 3) return false;
    for (let i = 0; i < w.dyn.length; i++) { const d = w.dyn[i]; if (d.burn > 0) continue; const e = d.r || d.hw || 20; if (Math.abs(d.x - cx) < TS / 2 + e + 2 && Math.abs(d.y - cy) < TS / 2 + e + 2) return false; }
    for (const s of w.see) if (Math.abs(s.cx - cx) < s.hl + TS && Math.abs(s.cy - cy) < TS * 1.5) return false;
    return true;
  }
  function buildPlan(bt, w, ctx, kind, sHint) {   // a tower, some stairs or a bridge over a gap, right next to the bot
    const b = bt.b, gy = Math.floor((b.y + R + 2) / TS), bx = Math.floor(b.x / TS), s = sHint || (Math.random() < 0.5 ? -1 : 1), T = [];
    const solid = (x, y) => BSOLID(tile(w, x, y));
    kind = kind || pickEm(['tower', 'tower', 'stairs', 'stairs', 'bridge', 'bridge', 'wall']);
    if (kind === 'bridge') {
      for (const d of [s, -s]) { let c = bx + d * 1, k = 0; while (k < 6 && solid(c, gy)) { c += d; k++; } const g0 = c; let gap = 0; while (gap < 5 && tile(w, c, gy) === 0) { c += d; gap++; } if (gap >= 1 && gap <= 4 && solid(c, gy)) { for (let x = g0; x !== c; x += d) T.push([x, gy]); return { tiles: T, kind, k: 0, t: 0 }; } }
      kind = 'tower';
    }
    if (kind === 'climb') { for (let k = 0; k < 5; k++) { const c = bx + s * (k + 1); if (!solid(c, gy)) break; for (let h = 1; h <= k + 1; h++) if (tile(w, c, gy - h) === 0) T.push([c, gy - h]); } return T.length >= 3 ? { tiles: T, kind, k: 0, t: 0 } : null; }   // (steps up, to get over something high: a closed gate, a wall)
    if (kind === 'stairs') { const c0 = bx + s * 2; for (let k = 0; k < 3; k++) { const c = c0 + s * k; if (!solid(c, gy)) return null; for (let h = 1; h <= k + 1; h++) T.push([c, gy - h]); } }
    else if (kind === 'wall') { const c = bx + s * 3; if (!solid(c, gy) || !solid(c + s, gy)) return null; for (let h = 1; h <= 2; h++) { T.push([c, gy - h]); T.push([c + s, gy - h]); } }
    else { const c = bx + s * 2, hh = 2 + Math.floor(Math.random() * 3); if (!solid(c, gy)) return null; for (let h = 1; h <= hh; h++) T.push([c, gy - h]); }
    for (const q of T) if (tile(w, q[0], q[1]) !== 0) return null;
    return { tiles: T, kind, k: 0, t: 0 };
  }
  function putTile(bt, w, ctx, x, y) {
    const st = ctx.st; if (!tileFree(w, x, y, ctx)) return false;
    if (st.botTiles.length >= BOT_TILES) return false;   // (the bots' blocks for this world are used up: nothing is ever taken away again)
    st.botTiles.push([x, y]); bt.out.push({ k: 'tl', x, y, v: 1 }); bt.built++; return true;
  }
  const NOCTX = { balls: [], players: [], st: { cd: 0, recent: [], botTiles: [] } };
  function doReply(bt, w, ctx, r) {   // the bot answers someone (or helps them), a moment after they asked
    const st = ctx.st;
    switch (r.k) {
      case 'hi': case 'bye': case 'thanks': case 'gl': case 'go': case 'first': case 'nope': case 'noBtn': case 'seeBuild': case 'finOther': say(bt, st, r.k, true); if (r.k === 'hi' && Math.random() < 0.3) emote(bt, st, EM.happy, true); break;
      case 'praise': emote(bt, st, pickEm([EM.happy, EM.love, EM.cool, EM.laugh]), true); break;
      case 'follow': say(bt, st, Math.random() < 0.5 ? 'follow' : 'ok', true); bt.task = { k: 'follow', id: r.id, until: bt.age + brnd(20, 40) }; bt.idle = 0; bt.plan = null; break;
      case 'wait': say(bt, st, 'wait', true); bt.idle = brnd(6, 12); break;
      case 'btn': say(bt, st, 'btn', true); bt.task = { k: 'btn', di: r.di, until: bt.age + 45 }; bt.goal = null; bt.idle = 0; bt.plan = null; break;
      case 'build': say(bt, st, 'buildFor', true); bt.task = { k: 'buildFor', x: r.x, y: r.y, until: bt.age + 40 }; bt.idle = 0; break;
      case 'helpB': if (Math.random() < 0.6) say(bt, st, 'helpBuild', true); bt.task = { k: 'helpB', x: r.x, y: r.y, n: 1 + Math.floor(Math.random() * 2), until: bt.age + 35 }; bt.idle = 0; break;
    }
  }
  function drive(bt, w, dt, B, d, onTarget) {   // rolling and jumping toward bt.tcx, the way a player would
    const b = bt.b; let ax = d, jheld = false;
    if (b.water) jheld = true;
    else if (b.ground) {
      const below = tile(w, Math.floor((b.x + d * (R + 4)) / TS), Math.floor((b.y + R + 6) / TS)), ahead = tile(w, Math.floor((b.x + d * (R + 26)) / TS), Math.floor(b.y / TS));
      bt.airAx = null; bt.gT -= dt;
      if (bt.gT <= 0 && !onTarget && B.n > 0) { B.n--; bt.gT = 0.1; bt.danger = bt.careful || Math.random() < 0.35 + bt.skill * 0.65 ? botSim(bt, w, d, 0.5, 9, 0).dead : false; }   // (would just rolling on end badly? the less skilled do not always look)
      const blockedAhead = !bt.pushing && (bt.stT > 1.2 || (Math.abs(b.vx) < 40 && dynAhead(w, b, d)));
      if (!onTarget && bt.back <= 0 && (below === 0 || below === 2 || below === 5 || ahead === 2 || BSOLID(ahead) || bt.danger || blockedAhead)) {
        if (bt.jumpAt === 0) { bt.jumpAt = bt.age + (Math.random() < bt.err ? brnd(0.06, 0.24) : 0.0001); bt.tap = Math.random() < bt.err * 0.6; }   // (now and then a jump is late, or too short: the less skilled miss some)
        if (bt.age >= bt.jumpAt) { b.jbuf = 0.12; bt.hold = 0; bt.jumpAt = 0; jheld = true; }
      } else bt.jumpAt = 0;
      if (b.flat && b.gType !== 3 && onTarget) ax = 0;
    } else {
      bt.hold += dt; jheld = bt.hold < (bt.tap ? 0.1 : 0.36);
      const dx = bt.tcx - b.x, stop = 0.5 * b.vx * b.vx / 1800 + 6;
      let aa = ax; if (Math.abs(dx) < stop && Math.sign(b.vx) === Math.sign(dx)) aa = -Math.sign(b.vx);
      bt.airT -= dt;
      if (bt.airT <= 0 && B.n > 0 && (bt.careful || Math.random() < 0.25 + bt.skill * 0.8)) { B.n--; bt.airT = 0.1 + Math.random() * 0.06; bt.airAx = botAirPick(bt, w, aa); }
      ax = bt.airAx === null ? aa : bt.airAx;
    }
    return { ax, jheld };
  }
  // one step of one bot. B is the thinking budget shared by all bots this frame (the pretend-runs cost time). ctx: who is around, and the world's chat memory.
  // Returns 'died', 'fin', 'leave' or ''; what it says and builds is left in bt.out for the game to show and apply.
  function botStep(bt, w, dt, B, ctx) {
    ctx = ctx || NOCTX; const st = ctx.st, b = bt.b, m = w.map, path = m.path;
    bt.age += dt; bt.adv = false; if (bt.chatCd > 0) bt.chatCd -= dt;
    if (bt.first) { bt.first = false; if (Math.random() < 0.2) bt.reply = { t: brnd(1, 6), k: 'hi' }; }
    if (bt.reply) { bt.reply.t -= dt; if (bt.reply.t <= 0) { const r = bt.reply; bt.reply = null; doReply(bt, w, ctx, r); } }
    if (bt.dead > 0) { bt.dead -= dt; if (bt.dead <= 0) botSpawn(bt, w); return ''; }
    if (bt.kind === 'racer' && !bt.finished && !bt.task) {   // stuck on one part of the route for ages (or keeps falling there): like a person, it asks around, then gives up racing and roams instead
      bt.iT = (bt.iT || 0) + dt;
      if (bt.iT > 20 && !bt.askedS) { bt.askedS = true; say(bt, st, 'stuck'); }
      if (bt.iT > 28 && bt.climbI !== bt.i && bt.age > (bt.climbAt || 0) && b.ground && b.flat && !bt.plan) { bt.climbI = bt.i; bt.climbAt = bt.age + 60; const pl = buildPlan(bt, w, ctx, 'climb', Math.sign(bt.tcx - b.x) || bt.dir || 1); if (pl) { bt.plan = pl; bt.goal = null; if (Math.random() < 0.5) say(bt, st, 'build'); } }   // (stuck a long time: build some steps to get up and over, like a player with dirt would)
      if (bt.iT > 75 || (bt.dI || 0) >= 5) { bt.kind = 'explorer'; bt.iT = 0; bt.dI = 0; bt.askedS = false; if (Math.random() < 0.4) say(bt, st, 'retry', true); exGoal(bt, w); }
    }
    if (bt.kind === 'racer' && !bt.knowsFin) {   // the finish shows on everyone's map in a private world (ctx.finKnown); otherwise a bot finds it by seeing it
      const f = m.flag; if ((ctx.finKnown && bt.mapReader) || (Math.abs(f[0] * TS - b.x) < 26 * TS && Math.abs(f[1] * TS - b.y) < 14 * TS)) { bt.knowsFin = true; bt.dir = racerDir(bt, w); botPlan(bt, w); }
    }
    if (b.ground && b.flat) { bt.lgX = b.x; bt.lgY = b.y; }
    if ((bt.cpT = (bt.cpT || 0) - dt) <= 0 && w.map.checkpoints) {   // touching a checkpoint flag arms it, the same as for a player
      bt.cpT = 0.2; const cps = w.map.checkpoints;
      for (let i = 0; i < cps.length; i++) { const c = cps[i], dx = (c[0] + 0.5) * TS - b.x, dy = c[1] * TS - b.y; if (dx > 40 || dx < -40 || dy < -2.8 * TS || dy > 0.9 * TS) continue; if (bt.cpArmed !== i && bt.cpUsed !== i) { bt.cpArmed = i; bt.cpUsed = -1; } break; }
    }
    const T = bt.task;
    if (T && (T.until < bt.age || (T.k === 'btn' && (!w.doors[T.di] || w.doors[T.di].gone || w.doors[T.di].open)))) { if (T.k === 'btn' && w.doors[T.di] && w.doors[T.di].open) say(bt, st, 'gateOk', true); bt.task = null; bt.goal = null; botPlan(bt, w); }
    if (!bt.task && bt.age > bt.life - 2.5 && !bt.byeSaid && !bt.finished) { bt.byeSaid = true; if (Math.random() < 0.3) say(bt, st, 'bye', true); }
    if (!bt.task && bt.age > bt.life && !bt.finished) return 'leave';
    let ax = 0, jheld = false;
    const flatG = b.ground && b.flat;
    if (flatG && !bt.task && !bt.plan && bt.idle <= 0 && !bt.fun) {   // now and then: sit for a bit, say something, or do something silly
      const sitP = bt.kind === 'chill' ? 0.07 : bt.kind === 'racer' ? 0.016 : 0.035;
      if (Math.random() < dt * sitP) { bt.idle = brnd(1.2, bt.kind === 'chill' ? 9 : bt.kind === 'racer' ? 4 : 6); }
      else if (Math.random() < dt * 0.004 * (bt.kind === 'racer' ? 0.4 : 1)) { bt.fun = Math.random() < 0.6 ? { k: 'hop', n: 2 + Math.floor(Math.random() * 4) } : { k: 'spin', t: brnd(1.2, 2.4) }; if (Math.random() < 0.3) say(bt, st, 'fun'); }
      else if (Math.random() < dt * (bt.kind === 'racer' ? 0.004 : 0.012)) {   // something of its own: a stroll, a visit to somebody near, or a shove at a crate or ball
        const r = Math.random(), sd = Math.random() < 0.5 ? -1 : 1; let done = false;
        if (r < 0.35) { const ps = ctx.players || []; let best = null, bd = 12 * TS; for (const q of ps) { const dx = Math.abs(q.x - b.x); if (q.id !== bt.id && dx > TS * 2 && dx < bd && Math.abs(q.y - b.y) < TS * 2.5) { bd = dx; best = q; } }
          if (best) { bt.fun = { k: 'visit', id: best.id, t: brnd(2.5, 6), n: 1 + Math.floor(Math.random() * 3) }; done = true; } }
        else if (r < 0.65) { let best = null, bd = 7 * TS; for (let i = 0; i < w.dyn.length; i++) { const d = w.dyn[i]; if (d.burn >= 1e9 || d.gone) continue; const dx = Math.abs(d.x - b.x); if (dx > TS && dx < bd && Math.abs(d.y - b.y) < TS * 1.2) { bd = dx; best = d; } }
          if (best) { bt.fun = { k: 'walk', ax: Math.sign(best.x - b.x) || 1, t: bd / 200 + brnd(0.8, 2.4), n: Math.random() < 0.3 ? 1 : 0, hop: false }; done = true; } }
        if (!done) bt.fun = { k: 'walk', ax: sd, t: brnd(0.5, 1.8), n: Math.floor(Math.random() * 3), hop: Math.random() < 0.35 };
      }
      else if (Math.random() < dt * 0.0025 * bt.chatty) say(bt, st, bt.kind === 'racer' ? (Math.random() < 0.5 ? 'chill' : 'go') : bt.kind === 'builder' ? 'build' : bt.kind === 'explorer' ? 'explore' : 'chill');
    }
    if (bt.finished) { bt.leaveT -= dt; if (bt.leaveT <= 0) return 'leave'; }
    if (bt.idle > 0) bt.idle -= dt;
    else if (bt.fun) {
      const f = bt.fun;
      if (f.k === 'hop') { if (b.ground) { if (f.n-- <= 0) bt.fun = null; else b.jbuf = 0.12; } jheld = Math.random() < 0.5; }
      else if (f.k === 'visit') {   // over to somebody near, a few hops beside them, maybe a wave
        const q = (ctx.players || []).find(o => o.id === f.id); f.t -= dt;
        if (!q || f.t <= 0 || Math.abs(q.y - b.y) > TS * 4) bt.fun = null;
        else if (Math.abs(q.x - b.x) > TS * 1.5) { ax = Math.sign(q.x - b.x); if (b.ground) { const below = tile(w, Math.floor((b.x + ax * (R + 8)) / TS), Math.floor((b.y + R + 6) / TS)); if (below === 0 || below === 2 || below === 5) { ax = 0; bt.fun = null; } } }
        else if (b.ground) { if (!f.said) { f.said = true; if (Math.random() < 0.5) emote(bt, st, pickEm([EM.happy, EM.cool])); else if (Math.random() < 0.5) say(bt, st, 'hi'); } if (f.n-- <= 0) bt.fun = null; else b.jbuf = 0.12; }
      }
      else if (f.k === 'walk') {   // a little stroll (never off an edge, never into lava), maybe there and back
        f.t -= dt; ax = f.ax;
        if (b.ground) { const below = tile(w, Math.floor((b.x + ax * (R + 8)) / TS), Math.floor((b.y + R + 6) / TS)), ahead = tile(w, Math.floor((b.x + ax * (R + 8)) / TS), Math.floor(b.y / TS)); if (below === 0 || below === 2 || below === 5 || BSOLID(ahead) || zoneEdge(w, b.x + ax * TS * 2)) f.ax = ax = -ax; if (f.hop && Math.random() < dt * 1.3) b.jbuf = 0.12; }
        if (f.t <= 0) { if (f.n-- > 0) { f.ax = -f.ax; f.t = brnd(0.4, 1.3); } else bt.fun = null; }
      }
      else { f.t -= dt; ax = Math.sin(bt.age * 9) > 0 ? 1 : -1; if (f.t <= 0) bt.fun = null; }
    } else if (bt.plan) {   // building: one block at a time
      const p = bt.plan; p.t -= dt;
      if (p.t <= 0) {
        p.t = brnd(0.45, 1.1);
        while (p.k < p.tiles.length && !putTile(bt, w, ctx, p.tiles[p.k][0], p.tiles[p.k][1])) p.k++;
        p.k++;
        if (p.k >= p.tiles.length) { bt.plan = null; bt.idle = brnd(1.5, 4); if (Math.random() < 0.5) say(bt, st, 'build'); else if (Math.random() < 0.3) emote(bt, st, pickEm([EM.cool, EM.happy])); if (bt.kind === 'builder') exGoal(bt, w); }
      }
    } else if (bt.type === 'wander') {
      bt.wT -= dt;
      if (bt.wT <= 0) { bt.wT = brnd(0.4, 1.8); const r = Math.random(); bt.wax = r < 0.38 ? -1 : r < 0.76 ? 1 : 0; }
      const sx = bt.anchor, rr = bt.kind === 'chill' ? 220 : 320; if (b.x < sx - rr) bt.wax = 1; else if (b.x > sx + rr) bt.wax = -1;
      ax = bt.wax;
      if (b.ground && ax) { const below = tile(w, Math.floor((b.x + ax * (R + 6)) / TS), Math.floor((b.y + R + 6) / TS)); if (below === 0 || below === 2 || below === 5) bt.wax = ax = -ax; }
      if (b.ground && Math.random() < dt * (bt.kind === 'chill' ? 0.4 : 1.1)) { b.jbuf = 0.12; bt.wHigh = Math.random() < 0.5; }
      jheld = bt.wHigh;
    } else {
      // where to go: helping someone, or the bot's own plan (the route, or somewhere to explore)
      let onT = false;
      if (bt.task && bt.task.k === 'follow') {
        const p = (ctx.players || []).find(q => q.id === bt.task.id);
        if (!p) bt.task = null;
        else { const side = Math.sign(b.x - p.x) || 1; bt.tcx = p.x + side * TS * 1.6; onT = Math.abs(bt.tcx - b.x) < 30 && Math.abs(p.y - b.y) < TS * 2; if (b.ground && p.y < b.y - TS * 2 && Math.abs(p.x - b.x) < TS * 4 && Math.random() < dt * 2) b.jbuf = 0.12; }
      } else if (bt.task && (bt.task.k === 'buildFor' || bt.task.k === 'helpB')) {
        const t = bt.task, gx = (t.x + 0.5) * TS + (t.k === 'helpB' ? (b.x < (t.x + 0.5) * TS ? -1.6 : 1.6) * TS : 0); bt.tcx = gx;
        if (Math.abs(b.x - gx) < TS * 2.5 && b.ground) {
          if (t.k === 'buildFor') { const pl = buildPlan(bt, w, ctx, Math.random() < 0.5 ? 'bridge' : 'stairs'); bt.task = null; if (pl) bt.plan = pl; else say(bt, st, 'nope', true); }
          else { let top = t.y; while (top > 1 && BSOLID(tile(w, t.x, top - 1))) top--; let n = 0; for (let k = 0; k < t.n; k++) if (top - 1 - k > 1 && t.y - (top - 1 - k) < 9 && putTile(bt, w, ctx, t.x, top - 1 - k)) n++; bt.task = null; bt.idle = brnd(1, 3); if (n && Math.random() < 0.4) emote(bt, st, EM.happy); }
        }
      } else {
        if (b.ground && b.flat && !botLand(bt, w)) { bt.lostT += dt; if (bt.lostT > 2) { bt.lostT = 0; const far = botSync(bt, w) > 4; botPlan(bt, w); bt.offT = far ? (bt.offT || 0) + 2 : 0; if (bt.offT > 10) { bt.offT = 0; bt.dead = 0.01; if (Math.random() < 0.4) say(bt, st, 'restart'); return ''; } } }   // (off the route: find it again from where it is; somewhere it cannot get back from, it presses reset like a player would)
        if (b.ground && b.flat && bt.kind === 'racer' && bt.knowsFin && Math.abs(m.flag[0] * TS - b.x) < 12 * TS && Math.abs(m.flag[1] * TS - (b.y + R)) < 2.5 * TS) bt.tcx = (m.flag[0] + 0.5) * TS;   // (the flag is right there)
        else if (b.ground && b.flat) { if (bt.far && !inRun(b.x, bt.far)) bt.tcx = runMid(bt.far); else if (bt.bRun) bt.tcx = path[bt.i + (bt.dir || 1)] ? runPick(bt, bt.bRun) : (bt.dir || 1) > 0 ? m.flag[0] * TS : runMid(bt.bRun); }
        if (bt.kind !== 'racer' && bt.goalI !== undefined) {   // explorers and builders: got there (or gave up)? stop a while, then somewhere else
          bt.iT = (bt.iT || 0) + dt;
          if (Math.abs(bt.i - bt.goalI) <= 1 || bt.iT > 20) { bt.idle = brnd(1.5, 6); if (Math.random() < 0.25) say(bt, st, bt.kind === 'builder' ? 'build' : 'explore'); if (Math.random() < 0.2) bt.ex = ['up', 'down', 'side'][Math.floor(Math.random() * 3)]; exGoal(bt, w); }
        }
        if (bt.kind === 'racer' && bt.fail && bt.fail.n >= 2 && !bt.fail.built && b.ground && b.flat && Math.abs(b.x - bt.fail.x) < 2 * TS && Math.abs(b.y - bt.fail.y) < TS) {   // fell here twice: build a way over (a bridge, or steps up)
          bt.fail.built = true; const pl = buildPlan(bt, w, ctx, 'bridge', bt.dir || 1) || buildPlan(bt, w, ctx, 'stairs', bt.dir || 1); if (pl) { bt.plan = pl; if (Math.random() < 0.4) say(bt, st, 'build'); }
        }
        if (bt.kind === 'builder' && b.ground && b.flat && !bt.goal) {
          bt.buildT -= dt;
          if (bt.buildT <= 0) { bt.buildT = brnd(14, 32); if (bt.built < 16) { const pl = buildPlan(bt, w, ctx); if (pl) { bt.plan = pl; if (Math.random() < 0.3) say(bt, st, 'build'); } } }
        }
      }
      // a closed gate in the way (or the one somebody asked us to open): off to press its red button first. One that needs a crate on a plate, or a button out of reach, it asks about, and slips through after a while
      if (b.gatePass > 0) b.gatePass -= dt;
      if (bt.task && bt.task.k === 'btn' && !bt.goal) { const q = w.btns.find(q => !q.gone && q.to.indexOf(bt.task.di) >= 0); bt.goal = { di: bt.task.di, t: 0, x: q ? (q.x + 0.5) * TS : null, help: 1 }; }
      if (!bt.goal && b.ground && (!bt.task || bt.task.k !== 'follow')) { const dg = Math.sign(bt.tcx - b.x) || 1, di = doorAhead(w, b, dg, Math.abs(bt.tcx - b.x)); if (di >= 0) { const q = w.btns.find(q => !q.gone && q.to.indexOf(di) >= 0); bt.goal = { di, t: 0, x: q ? (q.x + 0.5) * TS : null }; } }
      if (bt.goal) {
        const g = bt.goal, dd = w.doors[g.di]; g.t += dt;
        if (!dd || dd.gone || dd.open) { bt.goal = null; if (g.help) { say(bt, st, 'gateOk', true); bt.task = null; } }
        else if (g.x === null && g.t > 30 && !g.climbed && bt.age > (bt.climbAt || 0) && b.ground && b.flat) { g.climbed = true; bt.climbAt = bt.age + 60; const pl = buildPlan(bt, w, ctx, 'climb', Math.sign((dd.x + 0.5) * TS - b.x) || 1); if (pl) { bt.plan = pl; bt.goal = null; say(bt, st, 'build'); } }   // (nobody came and there is no crate: build steps to get over the gate)
        else if (g.x === null ? g.t > 50 : g.t > 30) { bt.goal = null; if (g.help) { say(bt, st, 'noBtn', true); bt.task = null; } else { bt.idle = brnd(2, 6); if (bt.kind === 'racer' && Math.random() < 0.5) { bt.kind = 'explorer'; exGoal(bt, w); } else { bt.dir = -(bt.dir || 1); bt.back = brnd(1, 2); } } }
        else {
          if (!g.asked && g.t > (g.x === null ? 1 : 3) && !g.help) { g.asked = true; if (Math.random() < 0.5) say(bt, st, 'gate'); else if (Math.random() < 0.3) emote(bt, st, EM.q); }
          bt.pushing = false;
          if (g.x === null) {   // a gate worked by a plate: push a crate onto it, like a player would. With no crate around, stand on the plate so others can get through, and ask for help
            const pl = g.pl || (g.pl = w.plates.find(q => !q.gone && q.to.indexOf(g.di) >= 0));
            if (pl) {
              const pc = (pl.x + pl.w / 2) * TS, py = pl.y * TS;
              let cr = g.cr ? w.dynBy.get(g.cr) : null;
              if (!cr || cr.burn > 0 || cr.gone) { cr = null; let bd = 1e9; for (const d of w.dyn) { if (d.burn > 0 || !d.hw || d.hw > 40) continue; const dd = Math.abs(d.x - pc); if (dd < 22 * TS && Math.abs(d.y + d.hw - py) < 1.5 * TS && dd < bd) { bd = dd; cr = d; } } g.cr = cr ? cr.uid : null; }
              if (cr) {
                const side = Math.sign(cr.x - pc) || 1, behind = cr.x + side * (cr.hw + R + 4);
                if (Math.abs(cr.x - pc) < pl.w * TS / 2 - 6) bt.tcx = b.x;   // (on the plate: the gate opens)
                else if (Math.sign(b.x - cr.x) !== side || Math.abs(b.x - behind) > 40) bt.tcx = behind;
                else { bt.tcx = pc - side * (cr.hw + R); bt.pushing = true; }
              } else { bt.tcx = pc; if (!g.held && Math.abs(b.x - pc) < TS) { g.held = true; say(bt, st, 'go', true); } }
            } else if (b.ground) bt.tcx = b.x;
          }
          if (g.x !== null) {
            const q = w.btns.find(q => !q.gone && q.to.indexOf(g.di) >= 0), gy = q ? q.y * TS : 0;
            bt.tcx = g.x;
            if (q && b.y + R > gy + 12) {   // (it is up on a ledge)
              if (b.ground) {
                g.pt = (g.pt || 0) - dt;
                if (g.pt <= 0) { g.pt = 0.2; const pl = planReach(bt, w, g.x, gy, B); if (pl) { bt.jplan = pl; b.jbuf = 0.12; bt.hold = 0; } else { g.away = g.away || (Math.random() < 0.5 ? -1 : 1); bt.tcx = g.x + g.away * TS * 3; } }
                else if (g.away) bt.tcx = g.x + g.away * TS * 3;
              }
            }
          }
        }
      }
      if (bt.jplan) {   // (in the middle of a planned jump: follow it)
        const pl = bt.jplan; pl.t += dt;
        if (b.ground && pl.t > 0.15) bt.jplan = null;
        else {
          const dx = bt.tcx - b.x, axp = pl.t < pl.t0 ? pl.ax0 : Math.abs(dx) < 0.5 * b.vx * b.vx / 1800 + 4 && Math.sign(b.vx) === Math.sign(dx) ? -Math.sign(b.vx) : Math.sign(dx);
          const ev = step(b, w, axp, pl.t < pl.hold, dt);
          if (ev.lava || ev.splat || ev.crush || botOob(w, b)) { bt.jplan = null; return botDied(bt, w, ctx, ev.lava ? 'lava' : ''); }
          return '';
        }
      }
      // stuck (a crate, a closed gate, a wall it cannot see): first a jump, then a step back and a run at it
      if (Math.abs(b.x - bt.stX) > 40) { bt.stX = b.x; bt.stT = 0; } else bt.stT += dt;
      let d = Math.sign(bt.tcx - b.x) || 1;
      if (bt.back > 0) { bt.back -= dt; d = -d; }
      else if (bt.stT > 4 && bt.stT < 4 + dt * 1.5 && !onT) { bt.back = brnd(0.3, 0.7); if (Math.random() < 0.15) say(bt, st, 'stuck'); }
      if (bt.stT > 14 && bt.kind !== 'racer' && !bt.task) { exGoal(bt, w); bt.stT = 0; }
      onT = onT || (Math.abs(bt.tcx - b.x) < 6 && bt.back <= 0);
      const r = drive(bt, w, dt, B, d, onT); ax = r.ax; jheld = r.jheld;
    }
    b.pushing = !!bt.pushing;
    if (b.ground && ax && bt.pace < 1 && !bt.pushing) ax *= bt.pace;   // (some roll along more slowly than others)
    const ev = step(b, w, ax, jheld, dt);
    if (ev.lava || ev.splat || ev.crush || botOob(w, b)) return botDied(bt, w, ctx, ev.lava ? 'lava' : '');
    const f = m.finish;
    if (!bt.finished && bt.type === 'runner' && b.x > f[0] * TS && b.x < (f[0] + f[2]) * TS && b.y > f[1] * TS - 7 * TS && b.y < f[1] * TS + R) {
      bt.finished = true; bt.leaveT = brnd(90, 300); bt.task = null; bt.kind = Math.random() < 0.7 ? 'explorer' : 'builder'; bt.ex = ['up', 'down', 'side'][Math.floor(Math.random() * 3)]; exGoal(bt, w);   // (done: off to see the rest of the map, never crowding the flag)
      if (Math.random() < 0.65) say(bt, st, 'fin', true); else emote(bt, st, pickEm([EM.cool, EM.happy, EM.love, EM.laugh]), true);
      return 'fin';
    }
    return '';
  }
  function botDied(bt, w, ctx, why) {   // a fall: back at the last good spot, or (some of the less skilled) all the way back at the start
    const st = ctx.st, b = bt.b;
    bt.dead = 0.6; bt.deadX = b.x; bt.deadY = b.y; bt.dI = (bt.dI || 0) + 1;
    if (bt.lgX !== undefined) { if (bt.fail && Math.abs(bt.fail.x - bt.lgX) < 3 * TS && Math.abs(bt.fail.y - bt.lgY) < 2 * TS) bt.fail.n++; else bt.fail = { x: bt.lgX, y: bt.lgY, n: 1 }; } bt.goal = null; bt.jplan = null; bt.fun = null; bt.plan = null;
    if (!(bt.cpArmed >= 0)) { if (Math.random() < 0.4) say(bt, st, 'restart'); }   // (no checkpoint flag: back to the start, like anyone)
    else if (Math.random() < 0.3) say(bt, st, bt.dI >= 2 ? 'retry' : why === 'lava' ? 'dieLava' : 'die');   // ("watch out for lava" only after lava)
    else if (Math.random() < 0.25) emote(bt, st, pickEm([EM.cry, EM.angry, EM.laugh, EM.wow]));
    if (bt.dI >= 2) bt.err = Math.max(0.003, bt.err * 0.7);   // (trying again, a bit more carefully)
    return 'died';
  }
  /* ----- the bots as a crowd: who answers when a player asks for something, who notices a player building, who says gg ----- */
  function doorNear(w, x, y) { let best = -1, bd = 1e9; w.doors.forEach((d, i) => { if (d.gone || d.open) return; const dd = Math.abs((d.x + 0.5) * TS - x) + Math.abs((d.y + d.h / 2) * TS - y); if (dd < 30 * TS && dd < bd && w.btns.some(q => !q.gone && q.to.indexOf(i) >= 0)) { bd = dd; best = i; } }); return best; }
  function botSocial(bots, w, ctx, dt) {   // ctx.asks / ctx.builds / ctx.fins: what happened since last time (the caller clears them)
    const st = ctx.st; if (st.cd > 0) st.cd -= dt;
    const alive = bots.filter(bt => bt.b && !(bt.dead > 0) && !bt.finished);
    const near = (x, y, r) => alive.filter(bt => Math.abs(bt.b.x - x) < r && Math.abs(bt.b.y - y) < r * 0.8).sort(() => Math.random() - 0.5);
    for (const a of ctx.asks || []) {
      const ns = near(a.x, a.y, 1800); if (!ns.length) continue;
      const one = (k, extra, p) => { const bt = ns.find(b => !b.reply && !b.task); if (bt && Math.random() < (p === undefined ? 0.65 : p)) { bt.reply = Object.assign({ t: brnd(0.7, 2.4), k }, extra || {}); return bt; } return null; };
      switch (a.kind) {
        case 'hi': for (const bt of ns.slice(0, 3)) if (!bt.reply && Math.random() < 0.45) bt.reply = { t: brnd(0.6, 3), k: 'hi' }; break;
        case 'wait': for (const bt of ns.slice(0, 2)) if (!bt.reply && Math.random() < 0.55) bt.reply = { t: brnd(0.5, 2), k: 'wait' }; break;
        case 'follow': one('follow', { id: a.id }); break;
        case 'build': { const bt = ns.find(b => b.kind === 'builder' && !b.task && !b.reply) || ns.find(b => !b.task && !b.reply); if (bt && Math.random() < 0.6) bt.reply = { t: brnd(0.8, 2.5), k: 'build', x: Math.floor(a.x / TS), y: Math.floor(a.y / TS) }; break; }
        case 'help': case 'btn': { const di = doorNear(w, a.x, a.y); if (di >= 0) one('btn', { di }); else if (a.kind === 'help') one('follow', { id: a.id }, 0.5); else one('noBtn', null, 0.5); break; }
        case 'bye': case 'go': case 'first': one(a.kind, null, 0.45); break;
        case 'thanks': case 'gl': one(a.kind, null, 0.6); break;
        case 'praise': one('praise', null, 0.45); break;
        case 'nope': one('nope', null, 0.35); break;
      }
    }
    if (ctx.builds && ctx.builds.length) {   // a player building: someone notices, and now and then a bot comes over to add a block
      st.bAcc = (st.bAcc || 0) + ctx.builds.length; st.bLast = ctx.builds[ctx.builds.length - 1];
      if (st.bAcc >= 3) {
        st.bAcc = 0; const q = st.bLast, ns = near((q.x + 0.5) * TS, q.y * TS, 1400);
        if (ns.length) {
          if (!ns[0].reply && Math.random() < 0.55) ns[0].reply = { t: brnd(1, 3), k: 'seeBuild' };
          const hb = ns.find(b => (b.kind === 'builder' || Math.random() < 0.25) && !b.task && !b.reply);
          if (hb && Math.random() < 0.4) hb.reply = { t: brnd(2, 5), k: 'helpB', x: q.x, y: q.y };
        }
      }
    }
    for (const f of ctx.fins || []) { const ns = near(f.x, f.y, 2600), bt = ns.find(b => !b.reply); if (bt && Math.random() < 0.45) bt.reply = { t: brnd(0.8, 2.5), k: 'finOther' }; }
  }
  // what a player's chat message asks for, if anything: ('emo', i) for the emojis and ready-made phrases, ('say', a, b) for the built messages
  function askKind(t, a, b) {
    if (t === 'emo') { if (a < 10) return a === 0 || a === 1 || a === 7 || a === 6 ? 'praise' : null; return ({ 0: 'hi', 1: 'bye', 4: 'thanks', 6: 'praise', 7: 'praise', 8: 'praise', 9: 'gl', 10: 'follow', 11: 'follow', 12: 'wait', 13: 'help', 17: 'go', 18: 'praise' })[a - 10] || null; }
    if (t === 'text') { const x = ' ' + String(a || '').toLowerCase().replace(/[^a-z ]/g, ' ') + ' ', has = (...w) => w.some(v => x.indexOf(' ' + v + ' ') >= 0);   // (anything a player writes: the bots pick up a few plain words)
      if (has('hi', 'hello', 'hey', 'yo', 'sup', 'hiya', 'howdy')) return 'hi'; if (has('bye', 'cya', 'later', 'goodbye')) return 'bye'; if (has('thanks', 'thank', 'ty', 'thx')) return 'thanks';
      if (has('help', 'stuck')) return 'help'; if (has('follow', 'come')) return 'follow'; if (has('wait', 'stop', 'hold')) return 'wait'; if (has('gl', 'luck')) return 'gl'; if (has('gg', 'nice', 'cool', 'wow', 'awesome', 'great')) return 'praise'; if (has('build', 'bridge')) return 'build'; return null; }
    if (t === 'say') { if (a === 0) return ['help', 'wait', 'follow', 'first', 'btn', 'btn', 'nope', 'build', 'build', 'nope', 'nope', 'nope'][b] || null; if (a === 1) return b === 0 ? 'build' : 'nope'; if (a === 8) return 'thanks'; return null; }
    return null;
  }
  const botCtx = () => ({ balls: [], players: [], asks: [], builds: [], fins: [], st: { cd: 0, recent: [], botTiles: [] } });
  const BOT_NAMES = ['Max', 'Luna', 'Kai', 'Zoe', 'Finn', 'Nova', 'Leo', 'Mia', 'Axel', 'Ruby', 'Jax', 'Ivy', 'Otto', 'Eli', 'Sky', 'Dex', 'Remy', 'Tess', 'Bo', 'Nico', 'Pip', 'Gus', 'Vee', 'Cleo', 'Rex', 'Juno', 'Milo', 'Ash', 'Fox', 'Zed'];
  const BOT_ODD = ['xX_', 'n0pe', 'qwerty', 'zzz', 'a', '...', 'lol', 'asdf', 'TEST', 'uwu', '???', 'x_x', 'ok', 'hi', 'P1ayer', 'bob', '.', '_', '~~', 'No1', 'u8', 'dfgh'];
  const BOT_COLORS = ['#ff4d4d', '#ff8a3d', '#ffd23d', '#a3e635', '#34d058', '#2ec4b6', '#38bdf8', '#6c7bff', '#8b5cf6', '#d946ef', '#ff6fb5', '#ffffff', '#bfc5d2', '#7a5c3a'];
  function botName(taken) {
    for (let k = 0; k < 20; k++) { let n; if (Math.random() < 0.3) n = BOT_ODD[Math.floor(Math.random() * BOT_ODD.length)]; else { n = BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)]; if (Math.random() < 0.4) n += Math.floor(Math.random() * 100); } n = n.slice(0, 12); if (!taken || !taken(n)) return n; }
    return 'Bot' + Math.floor(Math.random() * 1000);
  }
  const botLook = () => ({ color: BOT_COLORS[Math.floor(Math.random() * BOT_COLORS.length)], color2: BOT_COLORS[Math.floor(Math.random() * BOT_COLORS.length)], pat: Math.floor(Math.random() * 6) });

  /* ----- personal info in chat: phone numbers, emails, home addresses, links and accounts on other apps are never sent, written with digits or spelled out in
     words. The same check runs on the device (so you know at once) and on the server (which has the last word). Returns why, or '' when it is fine ----- */
  const PII_NUM = { zero: '0', oh: '0', o: '0', one: '1', won: '1', two: '2', three: '3', four: '4', fore: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', niner: '9', ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19', twenty: '20', thirty: '30', forty: '40', fourty: '40', fifty: '50', sixty: '60', seventy: '70', eighty: '80', ninety: '90', hundred: '00', thousand: '000', double: '', triple: '' };
  const PII_SOFT = { oh: 1, o: 1, won: 1, fore: 1, double: 1, triple: 1 };   // (only count as numbers right next to other numbers)
  const PII_GAP = { and: 1, dash: 1, dot: 1, then: 1, space: 1, hyphen: 1, x: 1, ext: 1, area: 1, code: 1, is: 1, its: 1, plus: 1, number: 1, num: 1, no: 1 };
  /* names only the game's own team may look like they have: a player cannot call themselves Admin or Dev (the real team shows a Dev badge instead).
     Each word of the name is checked, so Devon or Modesto are fine, Admin123 and Mod_Sam are not */
  const RESERVED = ['admin', 'admins', 'administrator', 'owner', 'moderator', 'mod', 'mods', 'staff', 'official', 'dev', 'devs', 'developer', 'support', 'system', 'ballpit', 'ballpitparty'];
  /* (v273) what a name may be made of, the same on the server and every device: letters (plain and accented), numbers, a space, _ and -. Nothing else: no signs, no pictures, no look-alike letters from other alphabets (those are turned into the plain ones first, or dropped). At most 12 */
  function nameClean(n) { let s = String(n == null ? '' : n); try { s = s.normalize('NFKC'); } catch (e) {} return s.replace(/[^A-Za-z0-9\u00C0-\u024F _-]/g, '').replace(/[\u00D7\u00F7]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12).trim(); }
  function nameReserved(n) { const w = String(n || '').toLowerCase().split(/[^a-z]+/).filter(Boolean); return w.some(x => RESERVED.indexOf(x) >= 0) || RESERVED.indexOf(w.join('')) >= 0; }
  function piiCheck(raw) {
    let s = String(raw == null ? '' : raw); try { s = s.normalize('NFKC'); } catch (e) {}
    s = s.toLowerCase().replace(/[​-‏⁠﻿]/g, '');
    const flat = s.replace(/[^a-z0-9@]+/g, ' ');
    // emails, links and other apps
    if (/[a-z0-9._%+-]+\s*(@|\(\s*at\s*\)|\[\s*at\s*\]|\{\s*at\s*\})\s*[a-z0-9-]+/.test(s) || /[a-z0-9._%+-]{2,}\s*(@|\bat\b)\s*[a-z0-9-]{2,}\s*(\.|\bdot\b|\(dot\)|\[dot\])\s*[a-z]{2,4}\b/.test(s)) return 'email';
    if (/\b(g ?mail|yahoo|hotmail|outlook|icloud|aol|proton ?mail|ymail|msn|gmx|zoho)\b/.test(flat)) return 'email';
    if (/https?:|www\s*\.|\b[a-z0-9-]{2,}\s*(\.|\bdot\b)\s*(com|net|org|gg|io|me|ly|tv|app|co|us|uk|ca|xyz|info|link|site|online|store)\b/.test(s)) return 'link';
    if (/\b(snap ?chat|snap me|my snap|add me on snap|sc me|insta ?gram|my insta|my ig|ig me|discord|tik ?tok|whats ?app|telegram|kik|facebook|fb me|messenger|wechat|we chat|skype|imessage|facetime|face time|venmo|cash ?app|paypal|onlyfans|reddit me|twitter me|x me at)\b/.test(flat)) return 'app';
    if (/\b(my (phone|cell|mobile|home) ?(number|no|num|#)?|my number|my digits|phone (number|no|num)|cell (number|no)|call me at|text me at|ring me at)\b/.test(flat)) return 'phone';
    // numbers, written with digits or in words: seven or more in a row (with dashes, dots, brackets, spaces or a word or two between) is a phone number
    const tk = flat.split(' ').filter(Boolean), ns = [];
    for (let i = 0; i < tk.length; i++) {
      const t = tk[i]; let d = null;
      if (/^\d+$/.test(t)) d = t;
      else if (/\d/.test(t)) { const u = t.replace(/zero|one|two|three|four|five|six|seven|eight|nine/g, m => PII_NUM[m]).replace(/[^0-9]/g, ''); d = u.length >= 2 ? u : null; }   // (digits hidden among letters, or number words run together with them: 5five5)
      else if (PII_NUM[t] !== undefined) { const nb = q => q >= 0 && q < tk.length && (/\d/.test(tk[q]) || (PII_NUM[tk[q]] !== undefined && !PII_SOFT[tk[q]])); d = PII_SOFT[t] && !(nb(i - 1) || nb(i + 1)) ? null : PII_NUM[t]; if (d !== null && /^(twenty|thirty|forty|fourty|fifty|sixty|seventy|eighty|ninety)$/.test(t) && PII_NUM[tk[i + 1]] && PII_NUM[tk[i + 1]].length === 1) d = d.charAt(0); }
      ns.push(d);
    }
    let run = '', gap = 0, best = '', all = '';
    for (let i = 0; i < ns.length; i++) {
      const d = ns[i];
      if (d !== null) { run += d; all += d; gap = 0; if (run.length > best.length) best = run; continue; }
      if ((PII_GAP[tk[i]] || tk[i].length <= 2) && gap < 2 && run) { gap++; continue; }
      run = ''; gap = 0;
    }
    const round = x => /^\d0+$/.test(x);   // (a big round number of coins is not a phone number)
    if (best.length >= 7 && !round(best)) return 'phone';
    if (all.length >= 10 && !round(all)) return 'phone';
    // home addresses
    const words = ns.map((d, i) => d !== null ? '#' : tk[i]).join(' ');
    if (/# ([a-z]+ ){1,3}(street|st|avenue|ave|av|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|way|place|pl|circle|cir|terrace|ter|parkway|pkwy|highway|hwy|trail|trl|crescent|cres|square|sq|alley|close|loop|pike|route|rte)\b/.test(words)) return 'address';
    if (/\b(my address|home address|i live (at|on)|we live (at|on)|zip ?code|postal ?code|post ?code|p ?o box|apartment #|apt #|suite #|my house is (at|on)|my school is)\b/.test(words)) return 'address';
    return '';
  }
  const PII_WHY = { email: 'an email address', link: 'a link', app: 'an account on another app', phone: 'a phone number', address: 'an address' };
  /* ---------- (v278) the game's rules, which only the holder of the dev tools key sets (the server keeps them and tells every device), and the holidays.
     KINDS_MAX: the highest kind of pushable thing. ITEM_KIND: which shop item makes which kind (so the server can turn away a thing that is switched off).
     DEF_OFF: things that are off until the key holder turns them on. ---------- */
  const KINDS_MAX = 8, ITEM_KIND = { box0: 0, box1: 1, ball1: 2, ball2: 3, ball0: 7, spring0: 5, spring: 6, boxt: 8 }, DEF_OFF = { boxt: 1, gems: 1 };
  const itemOff = (cfg, id) => !!cfg && (!!(cfg.off && cfg.off[id]) || (!!DEF_OFF[id] && !(cfg.on && cfg.on[id])));
  /* (v280) what lies around a map, by the game's rules (cfg.den, cfg.pm, cfg.jk). The same in every game, public or private.
     Coins, diamonds and power-ups each either lie where the map itself put them (the rule is -1, how the game comes) or fill a share of every place one can
     be (0 to 100): a place is open air with ground one, two or three blocks under it (spotFree), anywhere on the map. One place in five is kept for
     power-ups, one in ten for diamonds, the rest for coins (spotClass), so the three never get in each other's way and 100 % of all three fills every
     place. fc, fg, fp: that share. fj: jackpots, a share of the spots a map keeps for them (-1: the map's own number). dc, dg: coins and diamonds in the
     ground, a share of every block of the map's own dirt (-1: the usual odds). w: what a coin is worth; gw: how many diamonds a diamond is; t: seconds a
     power-up lasts; rc, rg, rp, rj: seconds until a coin, a diamond, a power-up, a jackpot is back after it is taken (0: not for the rest of the game).
     The same answer on the server and on every device: it only depends on the block and the rules. */
  const POW_IDS = ['pu0', 'pu1', 'pu2', 'pu3'], NEVER_MS = 3650 * 86400000;
  const DEN_DEF = { v5: 5, fc: 100, f5: 100, fg: 100, fp: 100, fj: 100, dc: 100, dg: 100, w: 1, gw: 1, t: 60, t0: -1, t1: -1, t3: -1, rc: 600, rg: 600, rp: 600, rj: 1800 };   /* (fc, fg, fp, fj, dc, dg: how many coins, diamonds, power-ups and jackpots a map has, and coins and diamonds in its ground, as a share of the usual: 100 is what each map made, 25 a quarter, 400 four times, 0 none. t0, t1, t3: how long sushi, flowers and the jetpack last by themselves; -1: as long as every power-up, t) */
  const DEN_LIM = { v5: [1, 100], fc: [0, 400], f5: [0, 400], fg: [0, 400], fp: [0, 400], fj: [0, 400], dc: [0, 400], dg: [0, 400], w: [1, 100], gw: [1, 20], t: [15, 600], t0: [-1, 600], t1: [-1, 600], t3: [-1, 600], rc: [0, 10800], rg: [0, 10800], rp: [0, 10800], rj: [0, 10800] };
  const denOf = cfg => { const d = (cfg && cfg.den) || {}, r = {}; for (const k in DEN_DEF) { const v = d[k] === null || d[k] === undefined || d[k] === '' ? NaN : +d[k]; r[k] = Number.isFinite(v) ? Math.max(DEN_LIM[k][0], Math.min(DEN_LIM[k][1], Math.round(v))) : DEN_DEF[k]; }
    for (const k of ['rc', 'rg', 'rp', 'rj']) if (r[k] > 0 && r[k] < 10) r[k] = 10; for (const k of ['t0', 't1', 't3']) if (r[k] >= 0 && r[k] < 15) r[k] = 15; return r; };
  const powSecs = (den, ty) => { const v = den ? den['t' + ty] : -1; return v >= 15 ? v : den ? den.t : 60; };   // (how long power-up ty lasts: its own time, or the one for them all)
  const denPlain = d => d.fc <= 100 && d.f5 <= 100 && d.fg <= 100 && d.fp <= 100;   // (nothing lies anywhere but where each map placed it)
  /* (v281) what an achievement the owner makes can count: the name of the count a device keeps, and what it is called in Dev tools. (beat, friends and achN
     are worked out by the device; the rest are its running counts, achS.st) */
  const ACH_DO = [['coins', 'Coins picked up'], ['gems', 'Diamonds picked up'], ['jack', 'Jackpots opened'], ['dug', 'Things dug up out of the ground'], ['dugG', 'Diamonds dug up'], ['dug5', 'Five-coins dug up'],
    ['built', 'Things built'], ['del', 'Things deleted'], ['b_dirt', 'Blocks of dirt built'], ['b_water', 'Blocks of water built'], ['b_lava', 'Blocks of lava built'], ['b_ice', 'Blocks of ice built'], ['mgb', 'Mini games built'],
    ['jump', 'Jumps'], ['sjump', 'Power jumps'], ['bounce', 'Bounces off springs'], ['portal', 'Trips through portals'], ['elvr', 'Elevator rides to the top'], ['dist', 'Blocks rolled'], ['swimd', 'Blocks swum under water'], ['swim', 'Seconds in the water'],
    ['die', 'Deaths'], ['lava', 'Times melted in lava'], ['rst', 'Restarts'], ['beat', 'Maps beaten'], ['worldsN', 'Different worlds played'], ['host', 'Private games started'], ['saves', 'Maps saved'], ['inv', 'Friends invited to a private game'], ['friends', 'Friends'],
    ['dayN', 'Days played in a row'], ['slotN', 'Public maps played in a row'], ['birds', 'Birds sent flying'], ['fishN', 'Fish swum past'], ['flies', 'Butterflies rolled through'], ['ffly', 'Fireflies rolled through'], ['dice', 'Rolls of the dice'], ['bigmap', 'Times the big map was opened'], ['pause', 'Pauses'], ['achN', 'Achievements earned']];
  const dh = (s, i) => (hash32(s + i) % 10000) / 10000;   // (a number from 0 to 1 for a name and a number)
  const ih = (a, b, salt) => { let h = Math.imul(a + 0x9E3779B9 | 0, 0x85EBCA6B) ^ Math.imul(b + salt * 0x632BE5AB | 0, 0xC2B2AE35); h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12; h = Math.imul(h, 0x297A2D39); h ^= h >>> 15; return (h >>> 0) / 4294967296; };   // (a number from 0 to 1 for a block, quick, the same everywhere)
  /* (v280) More than the usual, kept tidy. The map is cut into patches (PW by PH blocks). Coins are added a patch at a time, as a row that follows the ground:
     every block or every other one of the patch (its own choice), one or two blocks up (its own choice). The more is asked for, the more patches have their
     row, and then a second row over the first: longer trails and thicker clumps, never a loose scatter. Patches that hold some of the map's own coins, or lie
     beside one, come first, so what the map made grows before anything turns up in empty country. A diamond or a power-up is one to a patch, at its own
     column: a diamond three blocks up (over the row), a power-up two. Nothing is put on a block where the map already put something, in the ground, in water
     or lava, or more than three blocks over the ground. How many patches are used is worked out for each map so the amounts come out right (spotT): at Twice
     as many again as the map's own, at 4 times three times as many again (diamonds and power-ups count as at least 1 to every 170 and 80 coins).
     What is there at Twice is still there at 4 times. Fewer than the usual: whole patches of the map's own are left out (ownOn, ownPow), so the rows and
     arcs that stay are whole, and the same ones for everybody */
  const PW = 10, PH = 8, DIG_C = 0.085, DIG_G = 0.006, B_LATE = 0.3;
  const patchOf = (tx, ty) => Math.floor(ty / PH) * 4096 + Math.floor(tx / PW);
  function spotUp(grid, W, H, tx, ty) {   // how far over the ground this block of open air is: 1, 2 or 3; 0 when nothing can lie here
    if (tx < 1 || tx >= W - 1 || ty < 1 || ty >= H - 1 || grid[ty * W + tx] !== 0) return 0;
    for (let d = 1; d <= 3; d++) { if (ty + d >= H) return 0; const t = grid[(ty + d) * W + tx]; if (t === 1 || t === 3 || t === 4) return d; if (t !== 0) return 0; } return 0;
  }
  function spotRaw(I, cx, cy, tx, d) {   // what a patch would put at a block d over the ground: 0 nothing, 1 the first row of coins, 2 the second, 3 its diamond, 4 its power-up
    if (d === 2 && tx === cx * PW + Math.floor(ih(cx, cy, 41) * PW)) return 4;
    if (d === 3 && tx === cx * PW + Math.floor(ih(cx, cy, 43) * PW)) return 3;
    const hr = ih(cx, cy, 45) < 0.5 ? 1 : 2; if (ih(cx, cy, 47) < 0.4 && (tx & 1)) return 0; return d === hr ? 1 : d === hr + 1 ? 2 : 0;
  }
  function spotInfo(map, grid, W, H) {   // worked out once a map: where the map's own things are, and how much every patch could hold
    if (map._si && map._siW === W) return map._si; const occ = new Set(), own = new Set(); let coins = 0, gems = 0, fives = 0;
    for (const c of map.coins || []) { const tx = Math.floor(c[0] / TS), ty = Math.floor(c[1] / TS); occ.add(ty * W + tx); own.add(patchOf(tx, ty)); if ((c[2] | 0) === 2) gems++; else { coins++; if ((c[2] | 0) === 1) fives++; } }
    for (const q of map.powers || []) occ.add(Math.floor(q[1] / TS) * W + Math.floor(q[0] / TS));
    const I = { occ, own, coins, gems, fives, pow: (map.powers || []).length, T: {} }, cells = new Map(); let nP = 0, nG = 0;
    for (let tx = 1; tx < W - 1; tx++) { let d = -1; const cx = Math.floor(tx / PW);
      for (let ty = H - 1; ty >= 1; ty--) { const t = grid[ty * W + tx]; if (t === 1 || t === 3 || t === 4) { d = 0; continue; } if (t !== 0) { d = -1; continue; } if (d < 0) continue; d++; if (d > 3 || ty >= H - 1 || occ.has(ty * W + tx)) continue;
        const cy = Math.floor(ty / PH), k = spotRaw(I, cx, cy, tx, d); if (!k) continue; if (k === 4) { nP++; continue; } if (k === 3) { nG++; continue; }
        const id = cy * 4096 + cx; let e = cells.get(id); if (!e) { e = [spotRank(I, cx, cy), 0, 0]; cells.set(id, e); } e[k]++; } }
    const L = [...cells.values()].sort((a, b) => a[0] - b[0]), n = L.length, r = new Float64Array(n), a = new Float64Array(n + 1), b = new Float64Array(n + 1);
    for (let k = 0; k < n; k++) { r[k] = L[k][0]; a[k + 1] = a[k] + L[k][1]; b[k + 1] = b[k] + L[k][2]; }
    I.r = r; I.a = a; I.b = b; I.nP = nP; I.nG = nG;
    try { Object.defineProperty(map, '_si', { value: I, writable: true, enumerable: false, configurable: true }); Object.defineProperty(map, '_siW', { value: W, writable: true, enumerable: false, configurable: true }); } catch (e) {} return I;
  }
  const spotRank = (I, cx, cy) => ih(cx, cy, 49) * (I.own.has(cy * 4096 + cx) ? 0.25 : I.own.has(cy * 4096 + cx - 1) || I.own.has(cy * 4096 + cx + 1) ? 0.5 : 1);   // (when a patch gets its row: the lower, the sooner. By the map's own coins first)
  function spotT(I, den) {   // how far down the list of patches to go for these amounts: [coins, diamonds, power-ups]
    const key = den.fc + '|' + den.fg + '|' + den.fp + '|' + den.f5; let T = I.T[key]; if (T) return T; const r = I.r, n = r.length;
    const upTo = t => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (r[m] < t) lo = m + 1; else hi = m; } return lo; }, cnt = t => I.a[upTo(t)] + I.b[upTo(t * B_LATE)];
    let tc = 0; const want = (den.fc - 100) / 100 * I.coins; if (den.fc > 100 && want > 0) { let lo = 0, hi = 1 / B_LATE; if (cnt(hi) <= want) tc = hi; else { for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (cnt(m) < want) lo = m; else hi = m; } tc = hi; } }
    T = [tc, den.fg > 100 ? Math.min(1, (den.fg - 100) / 100 * Math.max(I.gems, I.coins / 170) / Math.max(1, I.nG)) : 0, den.fp > 100 ? Math.min(1, (den.fp - 100) / 100 * Math.max(I.pow, I.coins / 80) / Math.max(1, I.nP)) : 0,
      den.f5 > 100 ? Math.min(1, (den.f5 - 100) / 100 * Math.max(I.fives, I.coins / 40) / Math.max(1, n)) : 0];   /* (v282: five-coins of their own: one to a patch, at that patch's own column, as many more as asked) */
    const ks = Object.keys(I.T); if (ks.length > 12) delete I.T[ks[0]]; I.T[key] = T; return T;
  }
  const inGames = (games, tx, ty, pad) => { if (games) for (const g of games) if (tx >= g.x0 - pad && tx <= g.x1 + pad && ty >= g.y0 - pad - 4 && ty <= g.y1 + pad) return true; return false; };   // (in or right by a mini game: nothing lies there)
  function spotThere(map, grid, W, H, games, den, tx, ty) {   // what the rules add at a block: 0 nothing, 1 a coin, 2 a five, 3 a diamond, 4 a power-up. The one answer for the server and every device
    if (den.fc <= 100 && den.fg <= 100 && den.fp <= 100 && den.f5 <= 100) return 0; const d = spotUp(grid, W, H, tx, ty); if (!d) return 0;
    const I = spotInfo(map, grid, W, H), cx = Math.floor(tx / PW), cy = Math.floor(ty / PH), k = spotRaw(I, cx, cy, tx, d); if (!k || I.occ.has(ty * W + tx)) return 0; const T = spotT(I, den);
    let out = 0; if (k === 4) out = ih(cx, cy, 51) < T[2] ? 4 : 0; else if (k === 3) out = ih(cx, cy, 53) < T[1] ? 3 : 0; else { const five = tx === cx * PW + Math.floor(ih(cx, cy, 55) * PW);   /* (v282: the five-coins have a rule of their own, f5: in a row of extra coins one in three patches has one at the usual; fewer or more by f5; and past the usual, patches with no row get a five by themselves) */
      if (T[0] > 0 && spotRank(I, cx, cy) < (k === 1 ? T[0] : T[0] * B_LATE)) out = five && ih(cx, cy, 57) < 0.3 * den.f5 / 100 ? 2 : 1; else if (five && k === 1 && T[3] > 0 && ih(cx, cy, 59) < T[3]) out = 2; }
    return out && !inGames(games, tx, ty, 2) ? out : 0;
  }
  const ownOn = (den, kind, x, y) => { const m = kind === 2 ? den.fg : kind === 1 ? den.f5 : den.fc; return m >= 100 || ih(Math.floor(x / TS / PW), Math.floor(y / TS / PH), kind === 2 ? 93 : kind === 1 ? 95 : 91) * 100 < m; };   // (a coin, five or diamond the map itself placed at x, y (kind 0, 1, 2): is it there. A whole patch of them stays or goes)
  const ownPow = (den, x, y) => den.fp >= 100 || ih(Math.floor(x / TS / PW), Math.floor(y / TS / PH), 97) * 100 < den.fp;   // (and one of the map's own power-ups)
  const backMs = (den, cls) => { const s = cls === 'j' ? den.rj : cls === 'p' ? den.rp : cls === 'g' ? den.rg : den.rc; return s > 0 ? s * 1000 : NEVER_MS; };   // (how long until a taken coin 'c', diamond 'g', power-up 'p' or jackpot 'j' is back)
  function digKind(den, base, seed, tx, ty) {   // what digging a block of the map's own dirt gives: 0 nothing, 1 a coin, 2 a five, 3 a diamond. base: what the map says (the usual odds: 6.4 %, 2 %, 0.6 %)
    let k = base; const s = seed & 255;
    if (k === 3) { if (den.dg < 100 && ih(tx, ty, 53 + s) * 100 >= den.dg) k = 0; } else if (k) { if (den.dc < 100 && ih(tx, ty, 71 + s) * 100 >= den.dc) k = 0; }   /* (fewer than usual: some blocks that had something are empty) */
    if (!k) { if (den.dg > 100 && ih(tx, ty, 59 + s) < (den.dg - 100) / 100 * DIG_G) k = 3; else if (den.dc > 100 && ih(tx, ty, 73 + s) < (den.dc - 100) / 100 * DIG_C) k = ih(tx, ty, 83) < 0.24 ? 2 : 1; }   /* (more: empty blocks get some, as many again as usual for every 100 over) */
    return k;
  }
  const jackHow = (den, n, max) => Math.max(0, Math.min(max, den.fj === 100 ? n : Math.round(n * den.fj / 100)));   // (how many jackpots a map shows: n is its own number, max how many places it has for them)
  /* how common each power-up is around a map (cfg.pm: a share of 0 to 10 for each of POW_IDS; 0: never). Left as it comes (POW_MIX), a map's power-ups are
     the sushi and flowers the map made, with a parachute and a jetpack each at one spot in nine */
  const POW_MIX = [4, 4, 1, 1];
  const pmOf = cfg => { const m = (cfg && cfg.pm) || {}; return POW_IDS.map((id, t) => { const v = m[id] === undefined || m[id] === null || m[id] === '' ? NaN : +m[id]; return Number.isFinite(v) ? Math.max(0, Math.min(10, Math.round(v))) : POW_MIX[t]; }); };
  const pmObj = cfg => { const w = pmOf(cfg), o = {}; POW_IDS.forEach((id, t) => { o[id] = w[t]; }); return o; };
  const powKinds = cfg => { const w = pmOf(cfg), out = []; for (let t = 0; t < w.length; t++) if (w[t] > 0) out.push(t); return out; };   // (which power-ups may lie around a map)
  function powPick(cfg, x, y, base) {   // which power-up lies at a spot (0 sushi, 1 flowers, 2 parachute, 3 jetpack), -1: none may
    const h = hash32('pc' + Math.round(x) + ',' + Math.round(y)), w = pmOf(cfg);
    if (w[0] === POW_MIX[0] && w[1] === POW_MIX[1] && w[2] === POW_MIX[2] && w[3] === POW_MIX[3]) { const r = h % 9; return base === 2 || r === 0 ? 2 : r === 4 ? 3 : base ? 1 : 0; }
    const tot = w[0] + w[1] + w[2] + w[3]; if (!tot) return -1; let u = (hash32('pm' + h) % 10000) / 10000 * tot; for (let t = 0; t < 4; t++) { if (u < w[t]) return t; u -= w[t]; } return 3;
  }
  const jkOf = cfg => { const j = (cfg && cfg.jk) || {}, n = (v, hi) => { v = Math.floor(+v); return v >= 0 ? Math.min(hi, v) : 0; }, r = { m: j.m === 1 || j.m === 2 ? j.m : 0, c0: n(j.c0, 1e6), c1: n(j.c1, 1e6), g0: n(j.g0, 1e4), g1: n(j.g1, 1e4) }; if (r.c1 < r.c0) r.c1 = r.c0; if (r.g1 < r.g0) r.g1 = r.g0; return r; };
  function jackWorth(cfg, i, seed, c, d) {   // what a jackpot holds: [coins, diamonds]. m 0: what the map says, 1: all the same, 2: each its own amount between two numbers
    const j = jkOf(cfg); if (!j.m) return [c, d]; if (j.m === 1) return [j.c0, j.g0];
    const k = 'jw' + (seed >>> 0) + ':'; return [Math.round(j.c0 + (j.c1 - j.c0) * dh(k + 'c', i)), Math.round(j.g0 + (j.g1 - j.g0) * dh(k + 'g', i))];
  }
  const kindOff = (cfg, k) => { for (const id in ITEM_KIND) if (ITEM_KIND[id] === k) return itemOff(cfg, id); return false; };
  /* the holidays. Each: its name, when it falls (m/d every year; nth: the n-th weekday wd of month m, n = -1 the last; easter + off days; or a table of
     dates for the years known), and big: 1 for the ones that last a week and give more. What it gives by default: HOL_DEF. */
  const HOL_DEF = { small: { c: 2000, g: 20, len: 1 }, big: { c: 10000, g: 100, len: 7 } };
  /* (v279) every holiday the game knows. def: on as the game comes (the big American ones); every other one is there to be turned on. Christmas is the big
     one: a week of gifts (big) with unlimited money on the day itself (uld). calc: worked out from the moon or another calendar (HM, further down). */
  const HOLS = [
    { id: 'newyear', nm: "New Year's Day", m: 1, d: 1, def: 1 }, { id: 'epiphany', nm: 'Three Kings Day', m: 1, d: 6 }, { id: 'mlk', nm: 'Martin Luther King Jr. Day', nth: [1, 1, 3] }, { id: 'australia', nm: 'Australia Day', m: 1, d: 26 }, { id: 'lunar', nm: 'Lunar New Year', calc: 'lunar' },
    { id: 'groundhog', nm: 'Groundhog Day', m: 2, d: 2 }, { id: 'superbowl', nm: 'Super Bowl Sunday', nth: [2, 0, 2] }, { id: 'valentine', nm: "Valentine's Day", m: 2, d: 14 }, { id: 'presidents', nm: "Presidents' Day", nth: [2, 1, 3] }, { id: 'leap', nm: 'Leap Day', m: 2, d: 29, leap: 1 }, { id: 'mardigras', nm: 'Mardi Gras', easter: -47 }, { id: 'ramadan', nm: 'Ramadan begins', calc: 'ramadan' },
    { id: 'womens', nm: "International Women's Day", m: 3, d: 8 }, { id: 'piday', nm: 'Pi Day', m: 3, d: 14 }, { id: 'stpat', nm: "St. Patrick's Day", m: 3, d: 17 }, { id: 'spring', nm: 'First day of spring', m: 3, d: 20 }, { id: 'nowruz', nm: 'Nowruz', calc: 'nowruz' }, { id: 'purim', nm: 'Purim', calc: 'purim' },
    { id: 'eid', nm: 'Eid al-Fitr', calc: 'eid', tab: { 2026: [3, 20], 2027: [3, 10], 2028: [2, 27], 2029: [2, 15], 2030: [2, 5] } },
    { id: 'aprilfools', nm: "April Fools' Day", m: 4, d: 1 }, { id: 'passover', nm: 'Passover', calc: 'passover' }, { id: 'goodfriday', nm: 'Good Friday', easter: -2 }, { id: 'easter', nm: 'Easter', easter: 0, def: 1 }, { id: 'orthodox', nm: 'Orthodox Easter', calc: 'orthodox' }, { id: 'earth', nm: 'Earth Day', m: 4, d: 22 }, { id: 'arbor', nm: 'Arbor Day', nth: [4, 5, -1] },
    { id: 'mayday', nm: 'May Day', m: 5, d: 1 }, { id: 'starwars', nm: 'Star Wars Day', m: 5, d: 4 }, { id: 'cinco', nm: 'Cinco de Mayo', m: 5, d: 5 }, { id: 'mothers', nm: "Mother's Day", nth: [5, 0, 2] }, { id: 'memorial', nm: 'Memorial Day', nth: [5, 1, -1], def: 1 }, { id: 'eidadha', nm: 'Eid al-Adha', calc: 'eidadha' },
    { id: 'donut', nm: 'Donut Day', nth: [6, 5, 1] }, { id: 'flag', nm: 'Flag Day', m: 6, d: 14 }, { id: 'fathers', nm: "Father's Day", nth: [6, 0, 3] }, { id: 'juneteenth', nm: 'Juneteenth', m: 6, d: 19 }, { id: 'summer', nm: 'First day of summer', m: 6, d: 21 }, { id: 'pride', nm: 'Pride Day', m: 6, d: 28 },
    { id: 'canada', nm: 'Canada Day', m: 7, d: 1 }, { id: 'july4', nm: 'Independence Day', m: 7, d: 4, def: 1 }, { id: 'bastille', nm: 'Bastille Day', m: 7, d: 14 }, { id: 'icecream', nm: 'Ice Cream Day', nth: [7, 0, 3] }, { id: 'friendship', nm: 'Friendship Day', m: 7, d: 30 },
    { id: 'catday', nm: 'Cat Day', m: 8, d: 8 }, { id: 'dogday', nm: 'Dog Day', m: 8, d: 26 },
    { id: 'labor', nm: 'Labor Day', nth: [9, 1, 1], def: 1 }, { id: 'grandparents', nm: 'Grandparents Day', nth: [9, 1, 1], plus: 6 }, { id: 'mexico', nm: 'Mexican Independence Day', m: 9, d: 16 }, { id: 'pirate', nm: 'Talk Like a Pirate Day', m: 9, d: 19 }, { id: 'fall', nm: 'First day of fall', m: 9, d: 22 }, { id: 'rosh', nm: 'Rosh Hashanah', calc: 'rosh' }, { id: 'yomkippur', nm: 'Yom Kippur', calc: 'yomkippur' },
    { id: 'indigenous', nm: "Indigenous Peoples' Day", nth: [10, 1, 2] }, { id: 'thanksca', nm: 'Canadian Thanksgiving', nth: [10, 1, 2] }, { id: 'diwali', nm: 'Diwali', calc: 'diwali' }, { id: 'halloween', nm: 'Halloween', m: 10, d: 31, def: 1 },
    { id: 'dayofdead', nm: 'Day of the Dead', m: 11, d: 2 }, { id: 'bonfire', nm: 'Bonfire Night', m: 11, d: 5 }, { id: 'election', nm: 'Election Day', nth: [11, 1, 1], plus: 1 }, { id: 'veterans', nm: 'Veterans Day', m: 11, d: 11 }, { id: 'thanksgiving', nm: 'Thanksgiving', nth: [11, 4, 4], def: 1 }, { id: 'blackfriday', nm: 'Black Friday', nth: [11, 4, 4], plus: 1 }, { id: 'cybermonday', nm: 'Cyber Monday', nth: [11, 4, 4], plus: 4 },
    { id: 'stnick', nm: 'St. Nicholas Day', m: 12, d: 6 }, { id: 'hanukkah', nm: 'Hanukkah', calc: 'hanukkah' }, { id: 'winter', nm: 'First day of winter', m: 12, d: 21 },
    { id: 'xmaseve', nm: 'Christmas Eve', m: 12, d: 24 }, { id: 'xmas', nm: 'Christmas', m: 12, d: 25, big: 1, def: 1, uld: 1 }, { id: 'boxing', nm: 'Boxing Day', m: 12, d: 26 }, { id: 'kwanzaa', nm: 'Kwanzaa', m: 12, d: 26 }, { id: 'nye', nm: "New Year's Eve", m: 12, d: 31 }
  ];
  const dayNo = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / 864e5);   // (a day as a number, so days can be counted)
  function easterOf(y) { const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1; return dayNo(y, mo, da); }
  /* (v279) holidays that follow the moon are worked out for any year, so nothing ever has to be filled in again: new moons and the sun's place in the sky
     (Meeus, the short forms: good to a few minutes), then each calendar's own rule. Lunar New Year: the Chinese rule, by China's clock (the second new moon
     after the month with the winter solstice in it, the third when a thirteenth month comes right after that one, as in 2033). Diwali: the new moon while
     the sun is in Libra as India counts it; the evening before, when the new moon comes early in the day. Hanukkah: 25 Kislev, by the Hebrew calendar's
     own sums. Eid al-Fitr: the day after the new moon that ends Ramadan, two days after when it comes late in the day at Mecca; it is kept a day apart
     from country to country anyway. Checked against the dates known for 2024 to 2040. Each answer is kept, so it is worked out once. */
  const hmSin = x => Math.sin(x * Math.PI / 180);
  function hmNewMoon(k) {   // the moment of new moon number k (0: 6 January 2000), as a Julian day by the clock
    const T = k / 1236.85, T2 = T * T, T3 = T2 * T, T4 = T3 * T, M = 2.5534 + 29.1053567 * k - 0.0000014 * T2 - 0.00000011 * T3, Mp = 201.5643 + 385.81693528 * k + 0.0107582 * T2 + 0.00001238 * T3 - 0.000000058 * T4,
      F = 160.7108 + 390.67050284 * k - 0.0016118 * T2 - 0.00000227 * T3 + 0.000000011 * T4, Om = 124.7746 - 1.56375588 * k + 0.0020672 * T2 + 0.00000215 * T3, E = 1 - 0.002516 * T - 0.0000074 * T2;
    let jd = 2451550.09766 + 29.530588861 * k + 0.00015437 * T2 - 0.00000015 * T3 + 0.00000000073 * T4;
    jd += -0.4072 * hmSin(Mp) + 0.17241 * E * hmSin(M) + 0.01608 * hmSin(2 * Mp) + 0.01039 * hmSin(2 * F) + 0.00739 * E * hmSin(Mp - M) - 0.00514 * E * hmSin(Mp + M) + 0.00208 * E * E * hmSin(2 * M) - 0.00111 * hmSin(Mp - 2 * F) - 0.00057 * hmSin(Mp + 2 * F)
      + 0.00056 * E * hmSin(2 * Mp + M) - 0.00042 * hmSin(3 * Mp) + 0.00042 * E * hmSin(M + 2 * F) + 0.00038 * E * hmSin(M - 2 * F) - 0.00024 * E * hmSin(2 * Mp - M) - 0.00017 * hmSin(Om) - 0.00007 * hmSin(Mp + 2 * M) + 0.00004 * hmSin(2 * Mp - 2 * F) + 0.00004 * hmSin(3 * M)
      + 0.00003 * hmSin(Mp + M - 2 * F) + 0.00003 * hmSin(2 * Mp + 2 * F) - 0.00003 * hmSin(Mp + M + 2 * F) + 0.00003 * hmSin(Mp - M + 2 * F) - 0.00002 * hmSin(Mp - M - 2 * F) - 0.00002 * hmSin(3 * Mp + M) + 0.00002 * hmSin(4 * Mp);
    const yr = k / 12.3685; return jd - (64 + 0.5 * yr + 0.006 * yr * yr) / 86400;   // (the clock runs a little behind the sky: about a minute now)
  }
  function hmSun(jd) { const T = (jd - 2451545) / 36525, L0 = 280.46646 + 36000.76983 * T + 0.0003032 * T * T, M = 357.52911 + 35999.05029 * T - 0.0001537 * T * T;   // where the sun is, in degrees round the sky
    const C = (1.914602 - 0.004817 * T - 0.000014 * T * T) * hmSin(M) + (0.019993 - 0.000101 * T) * hmSin(2 * M) + 0.000289 * hmSin(3 * M); return (((L0 + C - 0.00569 - 0.00478 * hmSin(125.04 - 1934.136 * T)) % 360) + 360) % 360; }
  function hmSunAt(deg, jd0) { let jd = jd0; for (let i = 0; i < 8; i++) { const d = ((deg - hmSun(jd) + 540) % 360) - 180; jd += d * 365.2422 / 360; } return jd; }   // when the sun gets to a place, near jd0
  const hmJd = (y, m, d) => Date.UTC(y, m - 1, d) / 864e5 + 2440587.5, hmDay = (jd, tz) => Math.floor(jd - 2440587.5 + tz / 24), hmK = jd => Math.round((jd - 2451550.09766) / 29.530588861), hmMoonDay = (k, tz) => hmDay(hmNewMoon(k), tz);
  const hmHebEl = h => { const mo = Math.floor((235 * h - 234) / 19), parts = 12084 + 13753 * mo; let d = mo * 29 + Math.floor(parts / 25920); if ((3 * (d + 1)) % 7 < 3) d++; return d; };
  const hmHebNy = h => { const a = hmHebEl(h - 1), b = hmHebEl(h), c = hmHebEl(h + 1); return b + (c - b === 356 ? 2 : b - a === 382 ? 1 : 0) - 2092590; };   // (1 Tishri as a day number; the last figure sets it to 12 September 2026)
  function hmIslam(y, off, plus) {   // a day of the Islamic year that falls in year y: off = days from 1 Muharram to the 1st of its month, plus = days into the month. A month starts the day after its new moon, two days after when that comes late in the day at Mecca
    const h0 = Math.floor((y - 622) * 33 / 32); for (let H = h0 - 1; H <= h0 + 3; H++) { const tab = 1948439.5 + (H - 1) * 354 + Math.floor((3 + 11 * H) / 30) + off, mec = hmNewMoon(hmK(tab - 1.5)) - 2440587.5 + 3 / 24, day = Math.floor(mec), d = ((mec - day) * 24 < 12 ? day + 1 : day + 2) + plus; if (new Date(d * 864e5).getUTCFullYear() === y) return d; } return null; }
  const HM = {
    lunar: y => { const m11 = yy => { const ws = hmDay(hmSunAt(270, hmJd(yy, 12, 21)), 8); let k = hmK(hmJd(yy, 12, 21)); while (hmMoonDay(k, 8) > ws) k--; while (hmMoonDay(k + 1, 8) <= ws) k++; return k; };
      const a = m11(y - 1), b = m11(y); let add = 2;
      if (b - a === 13) for (let i = 1; i <= 2; i++) { const d0 = hmMoonDay(a + i, 8), d1 = hmMoonDay(a + i + 1, 8); let has = false; for (let t = 0; t < 12 && !has; t++) { const pd = hmDay(hmSunAt(t * 30, hmNewMoon(a + i) + 15), 8); if (pd >= d0 && pd < d1) has = true; } if (!has) { add = 3; break; } }
      return hmMoonDay(a + add, 8); },
    diwali: y => { for (let k = hmK(hmJd(y, 10, 10)); ; k++) { const jd = hmNewMoon(k), s = ((hmSun(jd) - (23.853 + 0.013969 * (y - 2000))) % 360 + 360) % 360; if (s >= 180 && s < 210) { const ist = jd - 2440587.5 + 5.5 / 24, day = Math.floor(ist); return (ist - day) * 24 >= 18.75 ? day : day - 1; } if (jd > hmJd(y, 12, 1)) return null; } },
    eid: y => hmIslam(y, 266, 0),
    hanukkah: y => { const h = y + 3761, rh = hmHebNy(h), len = hmHebNy(h + 1) - rh; return rh + 30 + (len % 10 === 5 ? 30 : 29) + 24; },
    rosh: y => hmHebNy(y + 3761), yomkippur: y => hmHebNy(y + 3761) + 9, passover: y => hmHebNy(y + 3761) - 163, purim: y => hmHebNy(y + 3761) - 193,   // (15 Nisan is always 163 days before the next new year, Purim 30 days before that)
    ramadan: y => hmIslam(y, 236, 0), eidadha: y => hmIslam(y, 325, 9),   // (1 Ramadan; 10 Dhu al-Hijjah)
    orthodox: y => { const a = y % 4, b = y % 7, c = y % 19, d = (19 * c + 15) % 30, e = (2 * a + 4 * b - d + 34) % 7, mo = Math.floor((d + e + 114) / 31), da = ((d + e + 114) % 31) + 1; return dayNo(y, mo, da) + Math.floor(y / 100) - Math.floor(y / 400) - 2; },   // (Easter by the old calendar, moved on to ours)
    nowruz: y => { const t = hmSunAt(0, hmJd(y, 3, 20)) - 2440587.5 + 3.5 / 24, day = Math.floor(t); return (t - day) * 24 < 12 ? day : day + 1; }   // (the spring equinox by Tehran's clock; after midday, the next day)
  };
  const hmMemo = {};
  function holDay(h, y) {   // the day (as dayNo) this holiday falls on in year y (null: it has none that year)
    if (h.leap && !((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0)) return null; if (h.m) return dayNo(y, h.m, h.d); if (h.easter !== undefined) return easterOf(y) + h.easter; if (h.tab && h.tab[y]) { const t = h.tab[y]; return dayNo(y, t[0], t[1]); }
    if (h.calc) { const key = h.calc + y; if (hmMemo[key] === undefined) { let v = null; try { v = HM[h.calc](y); } catch (e) { v = null; } hmMemo[key] = Number.isFinite(v) ? v : null; } return hmMemo[key]; }
    if (h.nth) { const [m, wd, n] = h.nth; let dn; if (n > 0) { const first = dayNo(y, m, 1), w0 = new Date(first * 864e5).getUTCDay(); dn = first + ((wd - w0 + 7) % 7) + 7 * (n - 1); } else { const last = dayNo(y, m + 1, 0), w1 = new Date(last * 864e5).getUTCDay(); dn = last - ((w1 - wd + 7) % 7); } return dn + (h.plus || 0); }
    return null;
  }
  /* what a holiday gives: its own setting, or the usual. (v279) on only if it is one of the big American ones, until turned on. (v280) bf / af: how many days
     before and after its own day it runs (0 to 14; older settings say len, days in all, shared out either side); c, g, ul: the gift or unlimited money on
     those days; dm: what the day itself gives, 'g' its own gift (dc, dg) or 'u' unlimited money (older settings: uld, or ul for the whole time) */
  const holSet = (cfg, h) => { const d = h.big ? HOL_DEF.big : HOL_DEF.small, o = (cfg && cfg.h && cfg.h[h.id]) || {}, n = (v, a) => Math.max(0, Math.min(14, v === undefined ? a : v | 0)), len = Math.max(1, Math.min(29, o.len === undefined ? d.len : o.len | 0)),
    bf = n(o.bf, Math.floor((len - 1) / 2)), af = n(o.af, Math.ceil((len - 1) / 2)), c = o.c === undefined ? d.c : o.c, g = o.g === undefined ? d.g : o.g, ul = o.ul ? 1 : 0, uld = o.uld === undefined ? (h.uld ? 1 : 0) : (o.uld ? 1 : 0), dm = o.dm === 'g' || o.dm === 'u' ? o.dm : '';
    return { on: o.on === undefined ? (h.def ? 1 : 0) : (o.on ? 1 : 0), c, g, ul, uld, len: bf + af + 1, bf, af, dm, dc: o.dc === undefined ? c : o.dc, dg: o.dg === undefined ? g : o.dg, du: dm ? (dm === 'u' ? 1 : 0) : (uld || ul ? 1 : 0), ic: typeof o.ic === 'string' && /^[a-z0-9]{1,16}$/.test(o.ic) ? o.ic : '' }; };   /* (du: unlimited money on the day itself) */
  /* (v280) holidays the owner made: a name and a day of the year, kept with the holiday settings (cfg.my). They work like every other one: on, a gift or unlimited money, how many days */
  const HOL_MY_MAX = 30, MDAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const holMyOf = L => { const r = [], seen = {}; if (Array.isArray(L)) for (const q of L) { if (r.length >= HOL_MY_MAX || !q || typeof q !== 'object') continue; const id = String(q.id || ''), m = Math.floor(+q.m), d = Math.floor(+q.d), nm = String(q.nm || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
      if (!/^my[0-9]{1,4}$/.test(id) || seen[id] || !nm || !(m >= 1 && m <= 12) || !(d >= 1 && d <= MDAYS[m - 1])) continue; seen[id] = 1; r.push({ id, nm, m, d }); } return r; };
  const holAll = cfg => { const my = cfg && Array.isArray(cfg.my) ? cfg.my : []; return my.length ? HOLS.concat(my.map(q => ({ id: q.id, nm: q.nm, m: q.m, d: q.d, def: 1, mine: 1 }))) : HOLS; };   // (every holiday: the game's own and the owner's)
  function holWindow(h, set, y) { const dn = holDay(h, y); if (dn === null) return null; return [dn - set.bf, dn + set.af, dn]; }   // (a week: three days before to three after)
  function holNow(cfg, y, m, d) {   // the holiday event going on that day (cfg: the dev's holiday settings), or null. Two at once: the one whose own day is nearest
    if (!cfg || cfg.on === 0) return null; const today = dayNo(y, m, d); let best = null, bd = 99;
    for (const h of holAll(cfg)) { const set = holSet(cfg, h); if (!set.on) continue; for (const yy of [y - 1, y, y + 1]) { const w = holWindow(h, set, yy); if (!w || today < w[0] || today > w[1]) continue; const dist = Math.abs(today - w[2]); if (dist < bd) { bd = dist; const day = today === w[2]; best = { id: h.id, y: yy, nm: h.nm, c: day && set.dm === 'g' ? set.dc : set.c, g: day && set.dm === 'g' ? set.dg : set.g, ul: (day ? set.du : set.ul) ? 1 : 0, ud: day && set.du && !set.ul ? 1 : 0, to: w[1] - today, ic: set.ic || '' }; } } }
    return best;
  }
  /* (v282) the public game's day, as its owner sets it. m: 'map' (as it always was: morning when a map starts, night as it ends), 'fix' (always the hour h),
     'cyc' (a whole day and night every len minutes, at hour h when the map starts), 'clk' (the real time of day in Central time, in Kansas, on every device).
     dayHour gives the hour of the day (0 to 24) for the last three; hourPhase turns an hour into the sky's own measure (0 the golden morning, 1 deep night) */
  /* (v284) a day's own shape: where in a whole day and night the morning ends and the day ends, as parts of 1 (the rest is the night: dusk, the dark, and first light).
     SPLIT_REAL is a real day's (morning 5:48 to 9, day until 5:36, then evening and night). null: by the clock's own table (hourPhase), which is that same real day.
     splitPhase(f, sp): the sky for a point f (0 to 1) of such a day, which starts with sunrise */
  const SPLIT_REAL = [0.1333, 0.4917];
  const splitOf = v => { if (!Array.isArray(v) || v.length < 2) return null; let a = +v[0], b = +v[1]; if (!Number.isFinite(a) || !Number.isFinite(b)) return null; a = Math.max(0.02, Math.min(0.94, a)); b = Math.max(a + 0.02, Math.min(0.98, b)); return [Math.round(a * 1000) / 1000, Math.round(b * 1000) / 1000]; };
  function splitPhase(f, sp) { f = ((f % 1) + 1) % 1; const a = sp[0], b = sp[1]; if (f < a) return 0.27 * f / a; if (f < b) return 0.27 + 0.59 * (f - a) / (b - a); const g = (f - b) / (1 - b); return g < 0.3 ? 0.86 + 0.14 * g / 0.3 : g < 0.9 ? 1 : 1 - 0.08 * (g - 0.9) / 0.1; }
  /* the sky (0 sunrise, 0.27 the morning over, 0.86 evening begins, 1 night) for a day rule at a moment: with its own shape, each day starts at sunrise with the map; without, by the clock's table from hour h */
  /* (v316) where in the day each map starts (st, the sky's own measure): by default the start of midday, right after the golden morning (DAY_ST). 0: at sunrise, as the game came.
     mapPhase: the day of a map as the game came (morning to night over the map), from st instead of sunrise. splitAt: how far into a day of its own shape the sky is st */
  const DAY_ST = 0.28, DAY_STS = { sunrise: 0, morning: 0.1, midday: DAY_ST, afternoon: 0.62, dusk: 0.84, night: 0.92 };
  const stOf = v => { v = +v; return Number.isFinite(v) && v >= 0 && v <= 1 ? Math.round(v * 1000) / 1000 : DAY_ST; };
  const mapPhase = (st, f) => { st = stOf(st); f = Math.max(0, Math.min(1, +f || 0)); return st + (1 - st) * f; };
  function splitAt(st, sp) { st = stOf(st); const a = sp[0], b = sp[1]; if (st <= 0.27) return a * st / 0.27; if (st <= 0.86) return a + (b - a) * (st - 0.27) / 0.59; return b + (1 - b) * 0.3 * Math.min(1, (st - 0.86) / 0.14); }
  function dayPhaseOf(day, now, start, centralMs, end) { if (day.m === 'cyc' && day.sp) { const f = day.n > 0 && end > start ? (now - start) / (end - start) * day.n : (now - start) / (day.len * 60000); return splitPhase(f + splitAt(day.st, day.sp), day.sp); } return hourPhase(dayHour(day, now, start, centralMs, end)); }
  function dayOf(o, tod) { o = o && typeof o === 'object' ? o : null; if (!o) return tod === 'morning' ? { m: 'fix', h: 7, len: 60, n: 0, sp: null, st: DAY_ST } : tod === 'midday' ? { m: 'fix', h: 13, len: 60, n: 0, sp: null, st: DAY_ST } : tod === 'night' ? { m: 'fix', h: 23, len: 60, n: 0, sp: null, st: DAY_ST } : { m: 'map', h: 12, len: 60, n: 0, sp: null, st: DAY_ST };
    const h = +o.h, len = Math.round(+o.len); return { m: ['fix', 'cyc', 'clk'].indexOf(o.m) >= 0 ? o.m : 'map', h: Number.isFinite(h) ? Math.max(0, Math.min(24, Math.round(h * 4) / 4)) : 12, len: len >= 1 && len <= 1440 ? len : 60, n: Math.floor(+o.n) >= 1 && Math.floor(+o.n) <= 48 ? Math.floor(+o.n) : 0, sp: splitOf(o.sp), st: stOf(o.st) }; }   /* (v316: st, where each map starts: kept by 'map' and by 'cyc' with a shape of its own) */   /* (v283: n: with 'cyc', so many whole days and nights in each map, however long the map is (1: one real day squeezed into it); 0: one every len minutes) */
  function dayHour(day, now, start, centralMs, end) { if (day.m === 'fix') return day.h % 24; if (day.m === 'cyc') { const f = day.n > 0 && end > start ? (now - start) / (end - start) * day.n : (now - start) / (day.len * 60000); return (((day.h + f * 24) % 24) + 24) % 24; } const t = now + centralMs; return ((t % 86400000) + 86400000) % 86400000 / 3600000; }
  const HOUR_PH = [[0, 1], [4.6, 1], [5, 0.97], [5.4, 0.94], [5.8, 0.92], [5.8001, 0], [6.6, 0.06], [7.4, 0.12], [8.2, 0.2], [9, 0.27], [17.6, 0.86], [18.6, 0.9], [19.2, 0.92], [19.8, 0.94], [20.6, 0.97], [21.5, 1], [24, 1]];
  function hourPhase(h) { h = ((h % 24) + 24) % 24; for (let i = 1; i < HOUR_PH.length; i++) if (h <= HOUR_PH[i][0]) { const a = HOUR_PH[i - 1], b = HOUR_PH[i]; return a[1] + (b[1] - a[1]) * ((h - a[0]) / (b[0] - a[0] || 1)); } return 1; }
  /* (v282) how many of each thing one player may build on one map, as the owner sets it: { shop id: number }. Not in the list: as the game came */
  /* (v283) how long a public map lasts, as the owner sets it: 0 the usual (three hours, by the clock), -1 one real day (midnight to midnight, Central time), or so many minutes (5 to 1440) */
  const mapLenOf = v => { v = Math.round(+v); return v === -1 ? -1 : v >= 5 && v <= 1440 ? v : 0; };
  function limOf(o) { const r = {}; let n = 0; if (o && typeof o === 'object' && !Array.isArray(o)) for (const k in o) { if (n >= 150) break; const v = Math.floor(+o[k]); if (!/^[a-z0-9]{1,12}$/i.test(k) || !(v >= 0 && v <= 100000)) continue; r[k] = v; n++; } return r; }
  const icName = v => typeof v === 'string' && /^[a-z0-9]{1,16}$/.test(v) ? v : '';   /* (the name of a picture from the game's own set, for a holiday or an achievement) */
  /* ---------- (v308, v309) monsters: ghosts at night, and sea serpents in big water ----------
     The server runs them for every world somebody plays in (public and private) with this same code (monStep), the device runs it for itself offline,
     and the server sends where each one is (monSnap) ten times a second; a device draws them and dies when one touches it (what you see is what gets you).
     Both come only at night (monNight), and nobody ever sees one come or go: each comes into being where no player can see it (monSeen: past the biggest
     screen there is, VIEW_MAX_W by VIEW_MAX_H round every player), fading in there, and at daybreak goes off out of sight before it fades away.
     (v309) They belong to nobody: how many are out comes from how many players there are (or is a set number, or a random one, as the owner sets it:
     monCfg gm / sm), they come where the players are, and any of them kills anybody.
     A ghost: a small apparition of black smoke with two glowing eyes. Nothing stops it but light (monLitAt): it floats through ground, water, gates, crates
     and everything else (slower inside things, and it would rather not), but never into a lamp's, a torch's, a fire's, a lit house's or a lamp post's light,
     and it never comes near the start's, a finish's or a base's circle. It hunts a player it smells (it need not see them), and it does not want to be seen:
     it warps (fades out, and in again up to 20 blocks away: never nearer anybody than MON_NEAR), round behind you, or in front of you when you run, and when
     you stand in the light it waits just outside it, watching, for a while. Close and in plain sight it rushes you.
     A sea serpent: the same black smoke as a long snake, only in big water (monSea: a few hundred blocks of water or more, never a pool). It cares nothing for
     light, but ground stops it: a wall keeps it out. It swims far faster than anybody swims and lunges often. A swimmer it cannot get to (behind a wall), or
     somebody on the shore, it does not give up on at once: it swims about near them, now and then off out of sight as if gone, and comes back, for as long as
     its patience lasts (sp), then goes. Only one chases any one player at a time: the others keep back, and every so often they take turns (st.chase). */
  const MON_GH = 22, MON_SH = 34, MON_KG = 0, MON_KS = 1, MON_KILL_G = 26, MON_KILL_S = 30;
  const MON_WHEN = { dusk: 0.9, eve: 0.86, deep: 0.97, all: -1 };
  const MON_GV = 150, MON_GSPR = 340, MON_SV = 340, MON_SLUNGE = 900, MON_SDASH = 600;   /* (px a second: a ghost's float and its rush (you roll at 270), a serpent's swim (you swim at 190 to 210), its lunge and its dash) */
  const MON_BFS = 6, MON_SEE_X = 2400 + 120, MON_SEE_Y = 1600 + 120, MON_MAX = 60, MON_KEEP = 2 * TS;   /* (MON_KEEP: how far past the start's, a finish's or a base's circle they keep. v309: two blocks: the circles glow at night like any light, and a ghost waits just outside them as it waits outside a lamp's light) */
  const MON_VIEW_X = 1300, MON_VIEW_Y = 850, MON_NEAR = 6 * TS;   /* (what a player plainly sees round them at the usual zoom; a warp never ends nearer anybody than MON_NEAR) */
  const MON_MODES = { p: 1, n: 1, r: 1 }, ROAM_TO = { r: 1, h: 1, o: 1, a: 1 };
  function monCfg(o) {   // the dev's monster settings, made safe. on, when (wh). Ghosts: how many (gm: p for each player g, n a set number gn, r a random number from g0 to g1 each night), speed % (gs), how far they smell you in blocks (gr), size % (gz), how far a warp goes in blocks (gw, 0: never) and seconds between warps (gwc), light keeps them out (gl), through the ground (gt), how long they wait by the light in seconds (gp). Serpents the same (sm, s, sn, s0, s1, ss, sr, sz), lunge from (sb blocks) and patience (sp seconds)
    o = o && typeof o === 'object' ? o : {}; const n = (v, lo, hi, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; }, md = (v, d) => (typeof v === 'string' && MON_MODES[v] ? v : d), b = (v, d) => (v === undefined || v === null ? d : v ? 1 : 0);
    const c = { on: b(o.on, 1), wh: Object.prototype.hasOwnProperty.call(MON_WHEN, o.wh) ? o.wh : 'dusk',
      gm: md(o.gm, 'p'), g: n(o.g, 0, 8, 3), ga: n(o.ga, 6, 20, 7), gc: n(o.gc, 0, 100, 85), gx: n(o.gx, 1, 3, 2), gn: n(o.gn, 0, 40, 8), g0: n(o.g0, 0, 40, 2), g1: n(o.g1, 0, 40, 10), gs: n(o.gs, 40, 200, 100), gr: n(o.gr, 8, 120, 40), gz: n(o.gz, 50, 150, 100), gw: n(o.gw, 0, 40, 20), gwc: n(o.gwc, 2, 30, 6), gl: b(o.gl, 1), gt: b(o.gt, 1), gp: n(o.gp, 10, 600, 90), gu: n(o.gu, 3, 30, 13), gf: n(o.gf, 0, 100, 50),
      sm: md(o.sm, 'p'), s: n(o.s, 0, 6, 3), sn: n(o.sn, 0, 30, 5), s0: n(o.s0, 0, 30, 1), s1: n(o.s1, 0, 30, 5), ss: n(o.ss, 40, 200, 110), sr: n(o.sr, 8, 120, 55), sz: n(o.sz, 50, 150, 100), sb: n(o.sb, 3, 20, 10), sp: n(o.sp, 10, 600, 90), sx: n(o.sx, 1, 2, 2), sl: b(o.sl, 1), sc: n(o.sc, 0, 100, 85), sf: n(o.sf, 0, 100, 60), sj: n(o.sj, 0, 12, 6), ey: b(o.ey, 1), sk: n(o.sk, 0, 200, 100), ef: n(o.ef, 0, 100, 55), ed: n(o.ed, 0, 100, 70), zs: b(o.zs, 1), cv: n(o.cv, 0, 120, 30),
      rm: b(o.rm, 1), ge: n(o.ge, 0, 400, 100), g2: n(o.g2, 0, 1000, 400), g3: n(o.g3, 0, 1000, 80), g4: n(o.g4, 0, 1000, 5), gh: n(o.gh, 10, 150, 40), gk: n(o.gk, 0, 300, 80), gi: n(o.gi, 0, 100, 50), gv: n(o.gv, 0, 60, 20), gy: n(o.gy, 0, 100, 70), se: n(o.se, 0, 400, 100), s2: n(o.s2, 0, 1000, 350), s3: n(o.s3, 0, 1000, 60), s4: n(o.s4, 0, 1000, 3), sh: n(o.sh, 10, 150, 35), so: n(o.so, 0, 300, 50), si: n(o.si, 0, 100, 50), sv: n(o.sv, 0, 60, 15), sy: b(o.sy, 1), rw: Object.prototype.hasOwnProperty.call(ROAM_TO, o.rw) ? o.rw : 'r' };   /* (v318, the owner: they go about in groups (an area each), and nothing about them is timed. ge and se: how many there are on a map, as a share of the usual (100); g2, g3, g4 and s2, s3, s4: how often a group is two, three or four of them, in tenths of a percent (the rest are one alone); gi and si: how much its area goes along with you while it chases you (0: not at all, 100: as fast as it floats or swims); rw: where they go after they let you go or get you (h back to their own area, o another area near, a anywhere on the map, r any of these). Gone: gd and sd (how many for so many blocks), gq and sq (for how long at most)) */   /* (v317, the owner: roaming (rm, off: the way before). gd ghosts for every 100 by 100 blocks of the map and sd serpents for every 1000 blocks of big water, in tenths; gh and sh how big each one's patch is (blocks from its middle); gk and so how far past its patch it chases you (blocks), gq and sq for how long at most (seconds, 0: as long as you stay that near); gv and sv how fast a patch wanders (blocks a minute, 0: it stays). gy how much ghosts dart and warp about by the light (0: they glide round it, the way before); sy serpents circle the light in the water (0: they keep near, the way before)) */   /* (v309: ga: how far in front of you a ghost warps, in blocks; gc: how often they try to cut you off, %; gx and sx: how many come at you at once; sl: light keeps serpents out too; ey: glowing eyes; sk: how much smoke, %; ef: how often you meet them, 0 rare to 100 common; ed: when you do, 0 measly to 100 an instant kill. By default you meet them fairly often and they are deadly; serpents a little worse: more of them, faster, from further) */
    if (c.g1 < c.g0) c.g1 = c.g0; if (c.s1 < c.s0) c.s1 = c.s0; return c;   /* (v314, the owner: zs: nobody in the start's, a finish's or a base's circle is gone for or waited for (off: they wait outside it as by a light); cv: after one gets you, it and every one after you are gone, and none comes for you for so many seconds (0: they stay)) */   /* (v309, later, the same for both kinds where it fits: gu how near a ghost rushes at you (blocks, at the usual deadliness), gf and sf how often they play at leaving (%), sc how often a serpent cuts off a swimmer (%), sj how near a serpent leaps out of the water at you (blocks, 0: never)) */
  }
  /* (v309) what "when you do" (ed, 0 to 100) does: speed 0.6 to 1.4 of their own; a rush longer and sooner, and at the deadlier half one that only smells you; warps
     sooner; how often they really try to cut you off (gc times 0.2 to 1.4); at the measly end one at a time; a touch reaching 0.8 to 1.3 as far */
  const MD_C = new WeakMap(); const monDeadly = cfg => { if (cfg && typeof cfg === 'object') { const c = MD_C.get(cfg); if (c) return c; const v = monDeadly0(cfg); MD_C.set(cfg, v); return v; } return monDeadly0(cfg); };   /* (worked out once for each settings object) */
  const monDeadly0 = cfg => { const k = (cfg && cfg.ed !== undefined ? cfg.ed : 70) / 100; return { k, sp: 0.6 + 0.8 * k, rush: 0.6 + 1.6 * k, rushCd: 7 - 6 * k, rushAt: 6 + 10 * k, smell: k >= 0.5 ? 3 + 4 * k : 0, warp: 1.8 - 1.4 * k, cut: Math.min(1, (cfg ? cfg.gc : 85) / 100 * (0.2 + 1.2 * k)), fade: 0.9 - 0.6 * k, reach: 0.8 + 0.5 * k, lunge: 3 - 2.5 * k, dash: 7 - 5 * k, lungeAt: 0.7 + 0.6 * k }; };
  const monReach = cfg => monDeadly(cfg).reach;
  const monNight = (cfg, ph) => !!cfg && cfg.on === 1 && (cfg.wh === 'all' || ph >= MON_WHEN[cfg.wh]);   /* (ph: the sky, 0 sunrise to 1 deep night, as dayPhaseOf gives it) */
  const monSeen = (pls, x, y) => { for (let i = 0; i < pls.length; i++) { const p = pls[i]; if (Math.abs(p.x - x) < MON_SEE_X && Math.abs(p.y - y) < MON_SEE_Y) return true; } return false; };   /* (could anybody have it on their screen?) */
  const monInView = (pls, x, y) => { for (let i = 0; i < pls.length; i++) { const p = pls[i]; if (!p.dead && Math.abs(p.x - x) < MON_VIEW_X && Math.abs(p.y - y) < MON_VIEW_Y) return true; } return false; };   /* (in plain view of somebody) */
  /* ---------- (v309) the light that keeps ghosts out ----------
     Exactly the lights a device draws at night (src/p6.js, all from the same rules, so the server and every device agree): the map's own lamps (lampCell:
     lanterns, torches, campfires, glowing mushrooms and crystals, from the map's ground as it was made and its seed), the lamp posts among the plants in the
     green places (meadow, forest, snow, sky, night), lava's glow, the lights players put down (a torch, a campfire, a lamp post, a lantern, a glowing mushroom or
     crystal, a tent, a house), the villages' lit homes and their lamp posts, and both ends of every portal. A ghost keeps out of the inner part of each
     (LIT_K of its radius, where it is plainly lit). Worked out a stretch at a time and kept a few seconds (things are built and dug) */
  const LIT_K = 0.6, LCX = 24, LCY = 16, HCW = 22, HCH = 14, LIT_TTL = 4000;
  let MTH = null;
  function monThemes() { if (MTH && MTH.length) return MTH; try { const M = (root && root.BallMaps) || (typeof require === 'function' ? require('./maps.js') : null); MTH = M && Array.isArray(M.themes) ? M.themes : []; } catch (e) { MTH = []; } return MTH; }
  const hshP = (x, y, s) => { let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(s | 0, 1013904223)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };   /* (the game's hsh) */
  const lhP = (a, b, c) => { let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };   /* (the game's lifeHash) */
  const thMemo = new WeakMap();
  function thGrid(map) {   // which kind of place each block is (the map's own: the game's S.tg)
    let g = thMemo.get(map); if (g) return g; const W = map.W, H = map.H; g = new Uint8Array(W * H);
    for (const r of map.rects) for (let y = r[1]; y < r[1] + r[3]; y++) { if (y < 0 || y >= H) continue; for (let x = r[0]; x < r[0] + r[2]; x++) if (x >= 0 && x < W) g[y * W + x] = r[5]; }
    thMemo.set(map, g); return g;
  }
  function g0Of(w) {   // the map's own ground as it was made (the game keeps it as w.g0 from the start; worked out here otherwise, the same way makeWorld lays it)
    if (w.g0) return w.g0; const map = w.map, W = w.W, H = w.H, g = new Uint8Array(W * H);
    for (const r of map.rects) for (let yy = r[1]; yy < r[1] + r[3]; yy++) { if (yy < 0 || yy >= H) continue; for (let xx = r[0]; xx < r[0] + r[2]; xx++) if (xx >= 0 && xx < W) g[yy * W + xx] = r[4]; }
    for (const d of ((map.gadgets || {}).doors || [])) for (let yy = d[1]; yy < d[1] + d[3]; yy++) for (let xx = d[0]; xx < d[0] + d[2]; xx++) if (xx >= 0 && xx < W && yy >= 0 && yy < H) g[yy * W + xx] = 9;
    const nb = noBuild(map), zin = (x0, y0, x1, y1) => { for (const z of nb) { const dx = Math.max(x0 - z.cx, 0, z.cx - x1), dy = Math.max(y0 - z.cy, 0, z.cy - y1); if (dx * dx + dy * dy < z.r * z.r) return true; } return false; };
    for (const z of nb) { const x0 = Math.max(0, Math.floor((z.cx - z.r) / TS)), x1 = Math.min(W - 1, Math.ceil((z.cx + z.r) / TS)), y0 = Math.max(0, Math.floor((z.cy - z.r) / TS)), y1 = Math.min(H - 1, Math.ceil((z.cy + z.r) / TS));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (g[y * W + x] === 6 && zin(x * TS, y * TS, (x + 1) * TS, (y + 1) * TS)) g[y * W + x] = 1; }
    try { Object.defineProperty(w, 'g0', { value: g, writable: true, configurable: true, enumerable: false }); } catch (e) { w.g0 = g; } return g;
  }
  const caveMemo = new WeakMap();
  function caveThAt(map, tx, ty) {   // the kind of cave the map made here (crystal, mushroom, ice cave, volcano, cave), or null; looked up 10 by 10 blocks at a time
    if (!map || !map.zones) return null; let C = caveMemo.get(map); if (!C) caveMemo.set(map, C = new Map());
    const bx = Math.floor(tx / 10), by = Math.floor(ty / 10), key = bx * 65536 + by; let v = C.get(key);
    if (v === undefined) { v = null; const TH = monThemes(), x = bx * 10 + 5, y = by * 10 + 5, zs = map.zones; for (let i = 0; i < zs.length; i++) { const z = zs[i]; if (x >= z[0] && x < z[2] && y >= z[1] && y < z[3]) { const th = TH[z[4]]; v = th && th.cave ? th.id : null; } } if (C.size > 20000) C.clear(); C.set(key, v); }
    return v;
  }
  function lampPatchP(sd, cx, cy) { const gx = cx / 5, gy = cy / 5, x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0, sm = t => t * t * (3 - 2 * t), v = (x, y) => hshP(x + sd, y - sd, 919);
    const a = v(x0, y0) + (v(x0 + 1, y0) - v(x0, y0)) * sm(fx), c = v(x0, y0 + 1) + (v(x0 + 1, y0 + 1) - v(x0, y0 + 1)) * sm(fx); return a + (c - a) * sm(fy); }
  /* the map's own lamps in a stretch of 24 by 16 blocks (v303: not spread evenly; the start always a lit camp). [kind, tx, ty]: ty is the block a lantern hangs
     from, or the one the others stand on. The game draws exactly these (drawLamps) */
  function lampCell(w, cx, cy) {
    const map = w.map, g = g0Of(w), W = w.W, H = w.H, sd = (map.idx | 0) % 100003, out = [], solid = (x, y) => { if (x < 0 || x >= W || y < 0 || y >= H) return false; const t = g[y * W + x]; return t === 1 || t === 3 || t === 4; }, air = (x, y) => x >= 0 && x < W && y >= 0 && y < H && g[y * W + x] === 0;
    const zc = caveThAt(map, cx * 24 + 12, cy * 16 + 8), pv = lampPatchP(sd, cx, cy), ss = (e0, e1, v) => { const t = Math.max(0, Math.min(1, (v - e0) / (e1 - e0))); return t * t * (3 - 2 * t); }; let dens = zc ? ss(0.38, 0.72, pv) : ss(0.5, 0.82, pv);
    { const st = map.start; if (st && Math.abs(cx * 24 + 12 - st[0] / TS) < 70 && Math.abs(cy * 16 + 8 - st[1] / TS) < 40) dens = Math.max(dens, 0.75); }
    if (dens < 0.04) return out;
    const N = Math.round((zc ? 10 : 8) * dens), MAX = Math.max(1, Math.round((zc ? 4 : 3) * dens));
    for (let k = 0; k < N && out.length < MAX; k++) {
      const tx = cx * 24 + Math.floor(hshP(cx + sd, cy, 811 + k) * 24), ty = cy * 16 + Math.floor(hshP(cx, cy + sd, 829 + k) * 16), r = hshP(cx * 3 + k, cy * 7 + sd, 853);
      if (!air(tx, ty)) continue; const cth = caveThAt(map, tx, ty);
      if (out.some(q => Math.abs(q[1] - tx) < 4)) continue;
      let c = -1; for (let d = 1; d <= (cth ? 7 : 4); d++) if (solid(tx, ty - d)) { c = ty - d; break; }
      if (c >= 0 && (!cth || r < 0.45) && air(tx, c + 1) && air(tx, c + 2) && air(tx, c + 3)) { out.push(['lan', tx, c]); continue; }
      let f = -1; for (let d = 0; d <= 9; d++) if (solid(tx, ty + d)) { f = ty + d; break; }
      if (!(f > 0 && air(tx, f - 1) && air(tx, f - 2) && air(tx, f - 3))) continue;
      if (cth) out.push(r > 0.86 ? ['torch', tx, f] : [cth === 'crystal' || cth === 'icecave' ? (r < 0.75 ? 'crys' : 'mush') : r < 0.8 ? 'mush' : 'crys', tx, f]);
      else { const flat = solid(tx - 1, f) && solid(tx + 1, f) && air(tx - 1, f - 1) && air(tx + 1, f - 1); out.push([flat && r < 0.07 + 0.2 * dens ? 'fire' : 'torch', tx, f]); }
    }
    return out;
  }
  const lampLit = (k, tx, ty) => { const x = (tx + 0.5) * TS; return k === 'lan' ? [x, (ty + 1) * TS + 34, 230] : k === 'mush' ? [x, ty * TS - 10, 125] : k === 'crys' ? [x, ty * TS - 10, 150] : k === 'torch' ? [x, ty * TS - 36, 210] : [x, ty * TS - 14, 280]; };   /* (where each kind's light is, and how far it reaches: as lampArt draws it) */
  let PLAIN = null; const DECO_PLAIN = t => { if (!PLAIN) { const TH = monThemes(); if (!TH.length) return false; PLAIN = new Uint8Array(256); TH.forEach((th, i) => { PLAIN[i] = th && !th.cave && !(th.deco === 'palm' || th.deco === 'cactus' || th.deco === 'dead' || th.deco === 'ember' || th.deco === 'reed' || th.deco === 'column' || th.deco === 'jungle' || th.deco === 'maple') ? 1 : 0; }); } return PLAIN[t] === 1; };   /* (the green places: their plants have lamp posts among them) */
  function mgFloorOf(w) { const M = w._mlf; if (M && M.v === (w.gamesV | 0)) return M.s; const s = new Set(); for (const g of w.games || []) { for (let x = g.x0; x < g.x1; x++) s.add(g.y1 * w.W + x); for (const [x, y] of mgParts(g)) s.add(y * w.W + x); } try { Object.defineProperty(w, '_mlf', { value: { v: w.gamesV | 0, s }, writable: true, configurable: true, enumerable: false }); } catch (e) {} return s; }   /* (nothing grows on a mini game's floor: the game's w.mgFlr) */
  function litCellRaw(w, cx, cy) {   // every light in one stretch of 24 by 16 blocks but the homes': [x, y, radius, ...]
    const out = [], g = w.grid, W = w.W, H = w.H, solid = (x, y) => { const q = g[y * W + x]; return q === 1 || q === 3 || q === 4; };
    for (const q of lampCell(w, cx, cy)) { const k = q[0], tx = q[1], ty = q[2]; if (k === 'mush' || k === 'crys') continue;   /* (v309: light only from lamps and fire: a cave's mushrooms and crystals glow in their own colours, and light nothing) */ if (tx < 0 || tx >= W || ty < 0 || ty >= H) continue; if (k === 'lan' ? !solid(tx, ty) || (ty + 1 < H && solid(tx, ty + 1)) : !solid(tx, ty) || (ty > 0 && solid(tx, ty - 1))) continue; out.push(...lampLit(k, tx, ty)); }
    const tg = thGrid(w.map), mf = w.games && w.games.length ? mgFloorOf(w) : null, x0 = Math.max(0, cx * LCX), x1 = Math.min(W - 1, cx * LCX + LCX - 1), y0 = Math.max(0, cy * LCY), y1 = Math.min(H - 1, cy * LCY + LCY - 1);
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) { const i = ty * W + tx, t = g[i];
      if (t === 1 && (ty > 0 ? g[i - W] : 0) === 0 && !(mf && mf.has(i)) && DECO_PLAIN(tg[i])) { const h = hshP(tx, ty, 31); if (h >= 0.25 && h < 0.275) out.push(tx * TS + 6 + hshP(tx, ty, 32) * 28, ty * TS - 39, 230); }   /* (a lamp post among the plants) */
      else if (t === 2 && !(tx % 3) && !(ty & 1)) out.push(tx * TS + TS / 2, ty * TS + TS / 2, 120); }   /* (lava glows) */
    if (w.dcs && w.dcs.size) for (const e of w.dcs.values()) { const tx = e[0], ty = e[1], t = e[2]; if (tx < x0 || tx > x1 || ty < y0 || ty > y1 || !(t >= 20 && t <= 34)) continue; if (!dcThere(w, tx, ty, t)) continue;
      const x = (tx + 0.5) * TS, y = ty * TS, wet = tile(w, tx, dcHang(t) ? ty : ty - 1) === 5;
      if (t === 20) { if (!wet) out.push(x, y - 36, 210); } else if (t === 21) { if (!wet) out.push(x, y - 14, 280); } else if (t === 22) out.push(x, y - 39, wet ? 161 : 230); else if (t === 23) out.push(x, y + 34, wet ? 161 : 230);   /* (v309: under water a lamp post or a lantern reaches less far: light is rarer there) */
      /* (v309: a glowing mushroom or crystal lights nothing: light only from the circles, lamps and fire) */ else if (t >= 30 && t <= 32) { if (!wet) out.push(x, y - [40, 50, 74][t - 30] / 2, 150); } else if (t === 34) { if (!wet) out.push(x, y - 12, 140); } }   /* (the lights players put down; v306 houses light their doorstep, the tower does not) */
    return out;
  }
  /* the villages' homes (the game's life cells, 22 by 14 blocks: lifeCellRaw and lifeCellMake in src/p6.js, the same rules): [x, ground y, width, height, tower, lamp] */
  const VIL_TH = { meadow: 1, forest: 1, autumn: 1, jungle: 1, swamp: 1, desert: 1, dunes: 1, snow: 1, sky: 1, night: 1 };
  function homesRaw(w, cx, cy) {
    const map = w.map, s = map.idx | 0, x0 = cx * HCW, y0 = cy * HCH, out = []; if (x0 >= w.W || x0 + HCW <= 0 || y0 >= w.H || y0 + HCH <= 0) return out;
    const T = (x, y) => (x < 1 || y < 1 || x >= w.W - 1 || y >= w.H - 1) ? 1 : tile(w, x, y), H = k => lhP(cx * 7919 + s, cy * 104729 + 13, k), mf = w.games && w.games.length ? mgFloorOf(w) : null, sol = t => t === 1 || t === 3 || t === 4;
    const lr = (() => { for (const k of [5, 6]) { const tx = x0 + Math.floor(H(k) * HCW); if (tx < 8 || tx >= w.W - 8) continue;
        for (let ty = Math.max(8, y0); ty < Math.min(w.H - 6, y0 + HCH); ty++) { if (!sol(T(tx, ty)) || T(tx, ty - 1) !== 0) continue; if (mf && mf.has(ty * w.W + tx)) break;
          const flat = xx => sol(T(xx, ty)) && T(xx, ty - 1) === 0 && T(xx, ty - 2) === 0 && T(xx, ty - 3) === 0 && T(xx, ty - 4) === 0 && sol(T(xx, ty + 1)) && sol(T(xx, ty + 2));
          if (!flat(tx)) break; let l = tx, r = tx; while (tx - l < 10 && flat(l - 1)) l--; while (r - tx < 10 && flat(r + 1)) r++; return r - l + 1 >= 9 ? { l, r, ty } : null; } } return null; })();
    if (!lr || !(H(130) < 0.3)) return out;
    const px = (lr.l + lr.r + 1) / 2 * TS, py = lr.ty * TS, tg = thGrid(map), thx = Math.max(0, Math.min(w.W - 1, Math.floor(px / TS))), thy = Math.max(0, Math.min(w.H - 1, Math.floor((py + 4) / TS))), th0 = monThemes()[tg[thy * w.W + thx]], th = th0 ? th0.id : 'meadow', st = map.start, fins = map.fins || [];
    const far = !(st && Math.abs(px - st[0]) < 44 * TS && Math.abs(py - st[1]) < 24 * TS) && !fins.some(f => Math.abs(px - f[0] * TS) < 14 * TS && Math.abs(py - f[1] * TS) < 10 * TS);
    const patch = (() => { const gx = px / TS / 70, gy = py / TS / 70, ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy, sm = t => t * t * (3 - 2 * t), v = (a, b) => lhP(a + s, b, 11), a = v(ix, iy) + (v(ix + 1, iy) - v(ix, iy)) * sm(fx), b = v(ix, iy + 1) + (v(ix + 1, iy + 1) - v(ix, iy + 1)) * sm(fx), n = a + (b - a) * sm(fy); return n < 0.22 ? 0.05 : n < 0.32 ? (n - 0.22) * 9.5 : 1 + (n - 0.5) * 0.6; })();
    if (!(VIL_TH[th] && far && patch > 0.3)) return out;
    const len = lr.r - lr.l + 1; let n = Math.max(1, Math.min(4, Math.floor((len - 1) / 4))), x = lr.l * TS + 30 + H(131) * 30;
    let room = 9; if (len >= 14) for (let xx = lr.l; xx <= lr.r; xx++) { let k = 4; while (k < 9 && T(xx, lr.ty - 1 - k) === 0) k++; room = Math.min(room, k); }
    const city = len >= 16 && room >= 6 && H(132) < 0.045 && th !== 'desert' && th !== 'dunes', town = !city && len >= 13 && H(133) < 0.14;
    if (city) { let cx2 = lr.l * TS + 14; for (let i = 0; i < 12; i++) { const wd = 40 + Math.floor(H(240 + i) * 30), hh = Math.min(room * TS - 16, 96 + Math.floor(H(250 + i) * 230)); if (cx2 + wd > (lr.r + 1) * TS - 8) break; out.push([cx2 + wd / 2, py, wd, hh, 1, 0]); cx2 += wd + 3 + H(290 + i) * 12; } n = 0; }
    if (town) n = Math.max(n, Math.min(6, Math.floor((len - 1) / 3)));
    for (let i = 0; i < n; i++) { const up = town && H(300 + i) < 0.5, wd = 54 + Math.floor(H(140 + i) * 34), hh = (up ? 78 : 40) + Math.floor(H(150 + i) * 26); if (x + wd > (lr.r + 1) * TS - 14) break;
      out.push([x + wd / 2, py, wd, hh, 0, i > 0 && H(220 + i) < 0.5 ? 1 : 0]); x += wd + (town ? 14 : 34) + H(230 + i) * (town ? 26 : 50); }
    return out;
  }
  function litMemo(w) { let M = w._ml; if (!M) { M = { c: new Map(), h: new Map(), hr: new Map(), dv: -1 }; try { Object.defineProperty(w, '_ml', { value: M, writable: true, configurable: true, enumerable: false }); } catch (e) { w._ml = M; } } if (M.dv !== (w.dcV | 0)) { M.dv = w.dcV | 0; M.c.clear(); } if (M.c.size > 4000) M.c.clear(); if (M.h.size > 4000) { M.h.clear(); M.hr.clear(); } return M; }
  function homesCell(w, cx, cy) {   // a life cell's homes, as the game keeps them: one too near a home in a cell next door with a lower number gives way
    const M = litMemo(w), now = Date.now(), raw = (x, y) => { const k = y * 8192 + x; let e = M.hr.get(k); if (!e || now - e.t > LIT_TTL) { e = { t: now - Math.random() * 1500, L: homesRaw(w, x, y) }; M.hr.set(k, e); } return e.L; };
    const me = raw(cx, cy); if (!me.length) return me; const key = cy * 8192 + cx, nb = []; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && (cy + dy) * 8192 + cx + dx < key) nb.push(raw(cx + dx, cy + dy));
    return me.filter(q => !nb.some(L => L.some(e => Math.abs(e[0] - q[0]) < 4 * TS && Math.abs(e[1] - q[1]) < 3 * TS)));
  }
  function homeOk(w, q) { const T = (x, y) => tile(w, Math.floor(x / TS), Math.floor(y / TS)), x = q[0], gy = q[1], hw = q[2] / 2; return T(x, gy + 6) !== 0 && T(x, gy + 6) !== 5 && T(x, gy - 10) === 0 && T(x - hw + 4, gy + 6) !== 0 && T(x + hw - 4, gy + 6) !== 0 && T(x, gy - q[3] - 6) === 0; }   /* (its ground still there, nothing built in it) */
  function litHomes(w, hx, hy) { const M = litMemo(w), k = hy * 8192 + hx, now = Date.now(); let e = M.h.get(k); if (e && now - e.t < LIT_TTL) return e.L; const L = [];
    for (const q of homesCell(w, hx, hy)) { if (q[4] || !homeOk(w, q)) continue; const y = q[1] + 2; L.push(q[0], y - q[3] * 0.5, 150); if (q[5]) L.push(q[0] - q[2] / 2 - 20, y - 50, 220); }
    M.h.set(k, { t: now - Math.random() * 1500, L }); return L; }
  function litCell(w, cx, cy) { const M = litMemo(w), k = cy * 8192 + cx, now = Date.now(); let e = M.c.get(k); if (e && now - e.t < LIT_TTL) return e.L; e = { t: now - Math.random() * 1500, L: litCellRaw(w, cx, cy) }; M.c.set(k, e); return e.L; }   /* (kept a few seconds, not all for the same length, so they are not all worked out again at once) */
  /* is this point in a light? (pad: px more all round). The lights within reach of it, worked out a stretch at a time */
  function monLitDepth(w, x, y) {   // how far inside the plainly lit part of a light it is (px; 0 or less: not lit)
    if (!w || !w.map) return -1e9; let best = -1e9; const chk = L => { for (let i = 0; i < L.length; i += 3) { const r = L[i + 2] * LIT_K, dx = x - L[i], dy = y - L[i + 1]; if (Math.abs(dx) > r || Math.abs(dy) > r) continue; const v = r - Math.sqrt(dx * dx + dy * dy); if (v > best) best = v; } };
    const cx = Math.floor(x / (LCX * TS)), cy = Math.floor(y / (LCY * TS)); for (let a = cx - 1; a <= cx + 1; a++) for (let b = cy - 1; b <= cy + 1; b++) { if (a < 0 || b < 0 || a * LCX >= w.W || b * LCY >= w.H) continue; chk(litCell(w, a, b)); }
    const hx = Math.floor(x / (HCW * TS)), hy = Math.floor(y / (HCH * TS)); for (let a = hx - 1; a <= hx + 1; a++) for (let b = hy - 1; b <= hy + 1; b++) { if (a < 0 || b < 0 || a * HCW >= w.W || b * HCH >= w.H) continue; chk(litHomes(w, a, b)); }
    return best;
  }
  const monLitAt = (w, x, y, pad) => monLitDepth(w, x, y) > -(pad || 0);
  function monLights(w, x0, y0, x1, y1) {   // every light in a box, as [x, y, radius] (for tests, and for drawing where a ghost cannot go)
    const out = [], add = L => { for (let i = 0; i < L.length; i += 3) if (L[i] >= x0 && L[i] <= x1 && L[i + 1] >= y0 && L[i + 1] <= y1) out.push([L[i], L[i + 1], L[i + 2]]); };
    for (let a = Math.floor(x0 / (LCX * TS)) - 1; a <= Math.floor(x1 / (LCX * TS)) + 1; a++) for (let b = Math.floor(y0 / (LCY * TS)) - 1; b <= Math.floor(y1 / (LCY * TS)) + 1; b++) if (a >= 0 && b >= 0 && a * LCX < w.W && b * LCY < w.H) add(litCell(w, a, b));   /* (a stretch next door too: a torch stands up to 9 blocks under its own stretch, and a lamp post's light is over its block) */
    for (let a = Math.floor(x0 / (HCW * TS)) - 1; a <= Math.floor(x1 / (HCW * TS)) + 1; a++) for (let b = Math.floor(y0 / (HCH * TS)) - 1; b <= Math.floor(y1 / (HCH * TS)) + 1; b++) if (a >= 0 && b >= 0 && a * HCW < w.W && b * HCH < w.H) add(litHomes(w, a, b));
    return out;
  }
  /* big water: where serpents may come into being. Worked out once from the map's own ground (so the server and every device agree, whatever has been built
     since): a body of water counts when it is big (MON_BODY blocks, MON_BODY_W wide, MON_BODY_H deep). The places are every third block each way where a
     serpent's 2 by 2 fits, as tile numbers (y * W + x of its top left), kept by squares of 64 blocks (monSeaNear) */
  const MON_BODY = 360, MON_BODY_W = 16, MON_BODY_H = 6;
  const monSeaMemo = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function monSea(map) {
    if (!map || !Array.isArray(map.rects) || !(map.W > 0) || !(map.H > 0)) return new Int32Array(0);
    if (monSeaMemo && monSeaMemo.has(map)) return monSeaMemo.get(map);
    if (map.monSea && map.monSea.length !== undefined) { const a = map.monSea instanceof Int32Array ? map.monSea : Int32Array.from(map.monSea); if (monSeaMemo) { monSeaMemo.set(map, a); try { delete map.monSea; } catch (e) {} } return a; }   /* (worked out already where the map was made, in the background) */
    const W = map.W, H = map.H, g = new Uint8Array(W * H), out = [];
    for (const r of map.rects) { const x0 = Math.max(0, r[0]), x1 = Math.min(W, r[0] + r[2]), y0 = Math.max(0, r[1]), y1 = Math.min(H, r[1] + r[3]); if (x1 > x0) for (let y = y0; y < y1; y++) g.fill(r[4], y * W + x0, y * W + x1); }
    const seen = new Uint8Array(W * H), stk = [];
    for (let i0 = 0; i0 < W * H; i0++) {
      if (g[i0] !== 5 || seen[i0]) continue;
      let n = 0, mnx = W, mxx = 0, mny = H, mxy = 0; const cand = []; seen[i0] = 1; stk.push(i0);
      while (stk.length) {
        const i = stk.pop(), x = i % W, y = (i - x) / W; n++; if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y;
        if (x % 3 === 0 && y % 3 === 0 && x + 1 < W && y + 1 < H && g[i + 1] === 5 && g[i + W] === 5 && g[i + W + 1] === 5) cand.push(i);
        if (x > 0 && g[i - 1] === 5 && !seen[i - 1]) { seen[i - 1] = 1; stk.push(i - 1); }
        if (x + 1 < W && g[i + 1] === 5 && !seen[i + 1]) { seen[i + 1] = 1; stk.push(i + 1); }
        if (y > 0 && g[i - W] === 5 && !seen[i - W]) { seen[i - W] = 1; stk.push(i - W); }
        if (y + 1 < H && g[i + W] === 5 && !seen[i + W]) { seen[i + W] = 1; stk.push(i + W); }
      }
      if (n >= MON_BODY && mxx - mnx + 1 >= MON_BODY_W && mxy - mny + 1 >= MON_BODY_H) for (const i of cand) out.push(i);
    }
    const a = Int32Array.from(out.sort((p, q) => p - q)); if (monSeaMemo) monSeaMemo.set(map, a); return a;
  }
  const monSeaIdx = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function monSeaNear(map, x, y, r) {   // the big-water places within r px of x, y (as [px, py] of a serpent's middle there)
    const a = monSea(map), W = map.W; if (!a.length) return []; let G = monSeaIdx && monSeaIdx.get(map);
    if (!G) { G = new Map(); for (let k = 0; k < a.length; k++) { const i = a[k], tx = i % W, ty = (i - tx) / W, key = Math.floor(tx / 64) * 65536 + Math.floor(ty / 64); let L = G.get(key); if (!L) G.set(key, L = []); L.push(i); } if (monSeaIdx) monSeaIdx.set(map, G); }
    const out = [], b0 = Math.floor((x - r) / TS / 64), b1 = Math.floor((x + r) / TS / 64), c0 = Math.floor((y - r) / TS / 64), c1 = Math.floor((y + r) / TS / 64);
    for (let bx = b0; bx <= b1; bx++) for (let by = c0; by <= c1; by++) { const L = G.get(bx * 65536 + by); if (!L) continue; for (const i of L) { const tx = i % W, ty = (i - tx) / W, px = (tx + 1) * TS, py = (ty + 1) * TS; if (Math.abs(px - x) <= r && Math.abs(py - y) <= r) out.push([px, py]); } }
    return out;
  }
  function monNew() { return { m: [], nid: 1, t: 0, chase: new Map(), spawnAt: [0, 0], night: false, pv: new Map(), nw: new Map(), lw: new Map(), sw: new Map(), rn: null, rnK: '', calm: new Map(), dd: new Map(), dm: [], dmT: 0 }; }   /* (v317: dm, the roaming ones asleep far from everybody) */   /* (lw: how long each player has been waited for by the light; sw: by the water) */
  const monTileOk = (t, wet) => (wet ? t === 5 : t === 0);
  function monSafe(zones, x, y, pad) { for (let i = 0; i < zones.length; i++) { const z = zones[i]; if (z.gone || !(z.r > 0)) continue; const dx = x - z.cx, dy = y - z.cy, r = z.r + pad; if (dx * dx + dy * dy < r * r) return true; } return false; }
  function monZoneIn(zones, x, y) { let d = -1e9; for (let i = 0; i < zones.length; i++) { const z = zones[i]; if (z.gone || !(z.r > 0)) continue; const e = z.r + MON_KEEP - Math.hypot(x - z.cx, y - z.cy); if (e > d) d = e; } return d; }   /* (v309: how far inside the room a ghost keeps round the start, the finishes and the bases it is: over 0 inside) */
  function monDynGrid(w) {   // the crates, balls and springs, by squares of 160 px (made once each step)
    const G = new Map(); for (const d of w.dyn) { if (d.burn > 0) continue; const k = Math.floor(d.x / 160) * 65536 + Math.floor(d.y / 160); let a = G.get(k); if (!a) G.set(k, a = []); a.push(d); } return G;
  }
  function monHit(w, x, y, h, wet, zones, G) {   // would a serpent's body (a box h each way) at x, y be inside anything?
    const tx0 = Math.floor((x - h) / TS), tx1 = Math.floor((x + h - 0.01) / TS), ty0 = Math.floor((y - h) / TS), ty1 = Math.floor((y + h - 0.01) / TS);
    if (tx0 < 0 || ty0 < 0 || tx1 >= w.W || ty1 >= w.H) return true;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) if (!monTileOk(w.grid[ty * w.W + tx], wet)) return true;
    if (zones.length && monSafe(zones, x, y, h + MON_KEEP)) return true;
    if (MON_LL && wet) for (let i = 0; i < MON_LL.length; i++) { const L = MON_LL[i], r = L[2] * LIT_K, dx = x - L[0], dy = y - L[1]; if (dx * dx + dy * dy < r * r) return true; }   /* (v309: a serpent never goes into the light) */
    if (G) { const cx = Math.floor(x / 160), cy = Math.floor(y / 160); for (let a = cx - 1; a <= cx + 1; a++) for (let b = cy - 1; b <= cy + 1; b++) { const L = G.get(a * 65536 + b); if (!L) continue; for (const d of L) { const e = d.r || d.hw || 0; if (Math.abs(d.x - x) < h + e && Math.abs(d.y - y) < h + e) return true; } } }
    return false;
  }
  function monLos(w, x0, y0, x1, y1, wet) {   // nothing in the way of a straight look from one point to another (open air, or water for a serpent)
    const dx = x1 - x0, dy = y1 - y0, n = Math.ceil(Math.hypot(dx, dy) / 16); for (let k = 1; k < n; k++) { const t = tile(w, Math.floor((x0 + dx * k / n) / TS), Math.floor((y0 + dy * k / n) / TS)); if (!monTileOk(t, wet)) return false; } return true;
  }
  const monSees = (w, x0, y0, x1, y1) => { const dx = x1 - x0, dy = y1 - y0, n = Math.ceil(Math.hypot(dx, dy) / 16); for (let k = 1; k < n; k++) { const t = tile(w, Math.floor((x0 + dx * k / n) / TS), Math.floor((y0 + dy * k / n) / TS)); if (t !== 0 && t !== 5) return false; } return true; };   /* (could one see the other: only air and water between) */
  let MB_N = 0, MB_TO = new Uint8Array(0), MB_P = new Int32Array(0), MB_Q = new Int32Array(0), MB_L = new Uint8Array(0);
  let MON_SL = false, MON_LL = null;   /* (v309: light keeps serpents out too (cfg.sl); MON_LL: the lights near the serpent being moved, [x, y, radius], or null) */
  function monPath(w, m, wet, gx, gy, zones, G, h) {   // a way for a serpent's big body to the point gx, gy: a search over cells (each the 2 by 2 blocks the body fits in), in a box round both. ok: it gets there; else the cell nearest it
    const sx = Math.round(m.x / TS) - 1, sy = Math.round(m.y / TS) - 1, tx = Math.round(gx / TS) - 1, ty = Math.round(gy / TS) - 1, M = 14;
    const x0 = Math.max(0, Math.min(sx, tx) - M), x1 = Math.min(w.W - 2, Math.max(sx, tx) + M), y0 = Math.max(0, Math.min(sy, ty) - M), y1 = Math.min(w.H - 2, Math.max(sy, ty) + M);
    const WW = x1 - x0 + 1, HH = y1 - y0 + 1; if (WW <= 0 || HH <= 0 || WW * HH > 60000) return null;
    const W1 = WW + 1, N = W1 * (HH + 1); if (MB_N < N) { MB_N = N; MB_TO = new Uint8Array(N); MB_P = new Int32Array(N); MB_Q = new Int32Array(N); }
    const TO = MB_TO, P = MB_P, Q = MB_Q;
    for (let y = 0; y <= HH; y++) for (let x = 0; x <= WW; x++) { const ax = x0 + x, ay = y0 + y; TO[y * W1 + x] = ax < w.W && ay < w.H && monTileOk(w.grid[ay * w.W + ax], wet) ? 1 : 0; }
    if (G) for (let ba = Math.floor((x0 - 2) * TS / 160); ba <= Math.floor((x1 + 3) * TS / 160); ba++) for (let bb = Math.floor((y0 - 2) * TS / 160); bb <= Math.floor((y1 + 3) * TS / 160); bb++) { const L = G.get(ba * 65536 + bb); if (L) for (const d of L) { const e = d.r || d.hw || 0, a0 = Math.floor((d.x - e) / TS) - x0, a1 = Math.floor((d.x + e - 0.01) / TS) - x0, b0 = Math.floor((d.y - e) / TS) - y0, b1 = Math.floor((d.y + e - 0.01) / TS) - y0; if (a1 < 0 || b1 < 0 || a0 > WW || b0 > HH) continue; for (let b = Math.max(0, b0); b <= Math.min(HH, b1); b++) for (let a = Math.max(0, a0); a <= Math.min(WW, a1); a++) TO[b * W1 + a] = 0; } }
    let LT = null; if (MON_SL && wet) { if (MB_L.length < WW * HH) MB_L = new Uint8Array(WW * HH); LT = MB_L; LT.fill(0, 0, WW * HH);   /* (v309: where the light is, a serpent's way does not go) */
      for (const L of monLights(w, x0 * TS - 200, y0 * TS - 200, (x1 + 2) * TS + 200, (y1 + 2) * TS + 200)) { const r = L[2] * LIT_K, a0 = Math.max(0, Math.floor((L[0] - r) / TS) - 1 - x0), a1 = Math.min(WW - 1, Math.ceil((L[0] + r) / TS) - 1 - x0), b0 = Math.max(0, Math.floor((L[1] - r) / TS) - 1 - y0), b1 = Math.min(HH - 1, Math.ceil((L[1] + r) / TS) - 1 - y0);
        for (let b = b0; b <= b1; b++) for (let a = a0; a <= a1; a++) { const dx = (x0 + a + 1) * TS - L[0], dy = (y0 + b + 1) * TS - L[1]; if (dx * dx + dy * dy < r * r) LT[b * WW + a] = 1; } } }
    const free = (x, y) => { if (x < 0 || y < 0 || x >= WW || y >= HH) return false; const i = y * W1 + x; if (!(TO[i] && TO[i + 1] && TO[i + W1] && TO[i + W1 + 1])) return false; if (LT && LT[y * WW + x]) return false; return !zones.length || !monSafe(zones, (x0 + x + 1) * TS, (y0 + y + 1) * TS, h + MON_KEEP); };
    for (let i = 0; i < WW * HH; i++) P[i] = -1;
    const s0x = Math.max(0, Math.min(WW - 1, sx - x0)), s0y = Math.max(0, Math.min(HH - 1, sy - y0)), si = s0y * WW + s0x, gtx = tx - x0, gty = ty - y0;
    let qh = 0, qt = 0, best = si, bd = Math.abs(s0x - gtx) + Math.abs(s0y - gty), goal = -1; Q[qt++] = si; P[si] = si;
    while (qh < qt) {
      const i = Q[qh++], x = i % WW, y = (i - x) / WW, dd = Math.abs(x - gtx) + Math.abs(y - gty);
      if (dd < bd) { bd = dd; best = i; } if (Math.abs(x - gtx) <= 1 && Math.abs(y - gty) <= 1) { goal = i; break; }
      for (let k = 0; k < 8; k++) {
        const ex = k < 4 ? [1, -1, 0, 0][k] : [1, 1, -1, -1][k - 4], ey = k < 4 ? [0, 0, 1, -1][k] : [1, -1, 1, -1][k - 4], nx = x + ex, ny = y + ey;
        if (nx < 0 || ny < 0 || nx >= WW || ny >= HH) continue; const j = ny * WW + nx; if (P[j] !== -1) continue;
        if (!free(nx, ny) || (ex && ey && (!free(x + ex, y) || !free(x, y + ey)))) continue; P[j] = i; Q[qt++] = j;
      }
    }
    const end = goal >= 0 ? goal : best, path = []; for (let i = end, k = 0; i !== si && k < 4000; i = P[i], k++) { const x = i % WW, y = (i - x) / WW; path.push([(x0 + x + 1) * TS, (y0 + y + 1) * TS]); }
    path.reverse(); const eq = end, ex2 = eq % WW, ey2 = (eq - ex2) / WW; return { path, ok: goal >= 0, end: [(x0 + ex2 + 1) * TS, (y0 + ey2 + 1) * TS] };
  }
  function monMove(w, m, dt, wet, zones, G, h) {   // a serpent moves by its speed, sliding along what it meets (a little up or down, or to the side, to get round a corner); never into anything
    let dx = m.vx * dt, dy = m.vy * dt; const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 8)); dx /= n; dy /= n;
    for (let k = 0; k < n; k++) {
      if (dx) { if (!monHit(w, m.x + dx, m.y, h, wet, zones, G)) m.x += dx; else { let ok = false; for (const s of [3, -3, 6, -6]) if (!monHit(w, m.x + dx, m.y + s, h, wet, zones, G)) { m.y += s; m.x += dx; ok = true; break; } if (!ok) { dx = 0; m.vx = 0; } } }
      if (dy) { if (!monHit(w, m.x, m.y + dy, h, wet, zones, G)) m.y += dy; else { let ok = false; for (const s of [3, -3, 6, -6]) if (!monHit(w, m.x + s, m.y + dy, h, wet, zones, G)) { m.x += s; m.y += dy; ok = true; break; } if (!ok) { dy = 0; m.vy = 0; } } }
    }
  }
  function monSteer(m, tx, ty, sp, dt, acc) {   // turn its speed toward a point, smoothly
    const dx = tx - m.x, dy = ty - m.y, d = Math.hypot(dx, dy) || 1, wx = dx / d * Math.min(sp, d / Math.max(dt, 0.02)), wy = dy / d * Math.min(sp, d / Math.max(dt, 0.02)), a = acc * dt;
    m.vx += Math.max(-a, Math.min(a, wx - m.vx)); m.vy += Math.max(-a, Math.min(a, wy - m.vy));
  }
  function monFollow(w, m, wet, zones, G, h) {   // a serpent's next point along its way: the furthest of the next few it can go to straight
    const p = m.path; if (!p || !p.length) return null; while (p.length > 1 && Math.abs(p[0][0] - m.x) < 6 && Math.abs(p[0][1] - m.y) < 6) p.shift();
    for (let k = Math.min(5, p.length - 1); k > 0; k--) { const q = p[k], dx = q[0] - m.x, dy = q[1] - m.y, n = Math.ceil(Math.hypot(dx, dy) / 12); let ok = true; for (let j = 1; j <= n && ok; j++) if (monHit(w, m.x + dx * j / n, m.y + dy * j / n, h, wet, zones, G)) ok = false; if (ok) { p.splice(0, k); return p[0]; } }
    return p[0];
  }
  function monCellFree(w, cx, cy, wet, zones, G, h) { return !monHit(w, (cx + 1) * TS, (cy + 1) * TS, h, wet, zones, G); }
  /* ---------- (v309) a ghost's way: only light (and the circles round the start, the finishes and the bases) stops it; inside ground, water or anything
     else costs it more (it would rather float through open air), and with "through the ground" off only open air will do. A search over single blocks */
  const GH_SOLIDC = 3, GH_WETC = 1.6;
  function ghostBlocked(w, x, y, zones, cfg, hb) {   // can a ghost's middle be here? (hb: its size, for the ground when it may not go through)
    if (x < TS * 1.5 || y < TS * 1.5 || x > (w.W - 1.5) * TS || y > (w.H - 1.5) * TS) return true;
    if (zones.length && monSafe(zones, x, y, MON_KEEP)) return true;
    if (!cfg.gt) { const tx0 = Math.floor((x - hb) / TS), tx1 = Math.floor((x + hb - 0.01) / TS), ty0 = Math.floor((y - hb) / TS), ty1 = Math.floor((y + hb - 0.01) / TS); for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) if (tile(w, tx, ty) !== 0) return true; }
    return !!cfg.gl && monLitDepth(w, x, y) > 0;
  }
  const GH_BARE = { gt: 1, gl: 0 }, GH_NOGT = { gt: 0, gl: 0 };   /* (ghostBlocked with nothing but the edges of the map, and with the ground too) */
  let GA_N = 0, GA_C = new Uint8Array(0), GA_G = new Float32Array(0), GA_P = new Int32Array(0), GA_S = new Uint8Array(0), GA_H = new Int32Array(0), GA_F = new Float32Array(0);
  function ghostPath(w, m, gx, gy, zones, cfg, maxN) {   // returns { path: [[x, y]...], ok, end } (end: where it stops: the goal, or the reachable block nearest it)
    const sx = Math.floor(m.x / TS), sy = Math.floor(m.y / TS), tx = Math.max(1, Math.min(w.W - 2, Math.floor(gx / TS))), ty = Math.max(1, Math.min(w.H - 2, Math.floor(gy / TS))), Mg = 12;
    const x0 = Math.max(1, Math.min(sx, tx) - Mg), x1 = Math.min(w.W - 2, Math.max(sx, tx) + Mg), y0 = Math.max(1, Math.min(sy, ty) - Mg), y1 = Math.min(w.H - 2, Math.max(sy, ty) + Mg);
    const WW = x1 - x0 + 1, HH = y1 - y0 + 1, N = WW * HH; if (WW <= 0 || HH <= 0 || N > 90000) return null;
    if (GA_N < N) { GA_N = N; GA_C = new Uint8Array(N); GA_G = new Float32Array(N); GA_P = new Int32Array(N); GA_S = new Uint8Array(N); GA_H = new Int32Array(N); GA_F = new Float32Array(N); }
    const C = GA_C, Gc = GA_G, Pp = GA_P, Sx = GA_S, Hp = GA_H, F = GA_F, g = w.grid, W = w.W, hb = MON_GH * (cfg.gz || 100) / 100 * 0.8;
    for (let y = 0; y < HH; y++) for (let x = 0; x < WW; x++) { const t = g[(y0 + y) * W + x0 + x]; C[y * WW + x] = t === 0 ? 1 : !cfg.gt ? 0 : t === 5 ? 2 : 3; Sx[y * WW + x] = 0; }
    if (!cfg.gt) for (let y = 0; y < HH; y++) for (let x = 0; x < WW; x++) { const i = y * WW + x; if (!C[i]) continue; const ax = x0 + x, ay = y0 + y; if (g[ay * W + ax - 1] !== 0 && g[ay * W + ax + 1] !== 0 && hb > TS * 0.5) C[i] = 0; }   /* (a ghost too big for a gap of one block, when it may not go through ground) */
    const bx0 = x0 * TS, by0 = y0 * TS, bx1 = (x1 + 1) * TS, by1 = (y1 + 1) * TS, mark = (cx, cy, r) => { const a0 = Math.max(0, Math.floor((cx - r) / TS) - x0), a1 = Math.min(WW - 1, Math.floor((cx + r) / TS) - x0), b0 = Math.max(0, Math.floor((cy - r) / TS) - y0), b1 = Math.min(HH - 1, Math.floor((cy + r) / TS) - y0);
      for (let b = b0; b <= b1; b++) for (let a = a0; a <= a1; a++) { const px = (x0 + a + 0.5) * TS - cx, py = (y0 + b + 0.5) * TS - cy; if (px * px + py * py < r * r) C[b * WW + a] = 0; } };
    if (cfg.gl) for (const L of monLights(w, bx0 - 200, by0 - 200, bx1 + 200, by1 + 200)) mark(L[0], L[1], L[2] * LIT_K + 4);
    for (const z of zones) if (!z.gone && z.r > 0 && z.cx + z.r + MON_KEEP > bx0 && z.cx - z.r - MON_KEEP < bx1 && z.cy + z.r + MON_KEEP > by0 && z.cy - z.r - MON_KEEP < by1) mark(z.cx, z.cy, z.r + MON_KEEP);
    const si = Math.max(0, Math.min(HH - 1, sy - y0)) * WW + Math.max(0, Math.min(WW - 1, sx - x0)), gtx = tx - x0, gty = ty - y0, hf = i => { const x = i % WW, y = (i - x) / WW, dx = Math.abs(x - gtx), dy = Math.abs(y - gty); return Math.max(dx, dy) + 0.414 * Math.min(dx, dy); };
    let hn = 0; const push = i => { let k = hn++; Hp[k] = i; while (k > 0) { const p = (k - 1) >> 1; if (F[Hp[p]] <= F[Hp[k]]) break; const t = Hp[p]; Hp[p] = Hp[k]; Hp[k] = t; k = p; } }, pop = () => { const top = Hp[0]; Hp[0] = Hp[--hn]; let k = 0; for (;;) { const l = 2 * k + 1, r = l + 1; let s = k; if (l < hn && F[Hp[l]] < F[Hp[s]]) s = l; if (r < hn && F[Hp[r]] < F[Hp[s]]) s = r; if (s === k) break; const t = Hp[s]; Hp[s] = Hp[k]; Hp[k] = t; k = s; } return top; };
    Gc[si] = 0; F[si] = hf(si); Pp[si] = si; Sx[si] = 1; push(si); let best = si, bh = hf(si), goal = -1, n = 0; const cap = maxN || 22000;
    while (hn && n < cap) { const i = pop(); if (Sx[i] === 2) continue; Sx[i] = 2; n++; const h = hf(i); if (h < bh) { bh = h; best = i; } if (h < 1.01) { goal = i; break; }
      const x = i % WW, y = (i - x) / WW;
      for (let k = 0; k < 8; k++) { const ex = k < 4 ? [1, -1, 0, 0][k] : [1, 1, -1, -1][k - 4], ey = k < 4 ? [0, 0, 1, -1][k] : [1, -1, 1, -1][k - 4], nx = x + ex, ny = y + ey; if (nx < 0 || ny < 0 || nx >= WW || ny >= HH) continue;
        const j = ny * WW + nx; if (Sx[j] === 2 || !C[j]) continue; if (ex && ey && (!C[y * WW + nx] || !C[ny * WW + x])) continue;
        const c = (C[j] === 1 ? 1 : C[j] === 2 ? GH_WETC : GH_SOLIDC) * (ex && ey ? 1.414 : 1), ng = Gc[i] + c; if (Sx[j] === 1 && ng >= Gc[j]) continue; Gc[j] = ng; Pp[j] = i; F[j] = ng + hf(j); Sx[j] = 1; push(j); } }
    const end = goal >= 0 ? goal : best, path = []; for (let i = end, k = 0; i !== si && k < 6000; i = Pp[i], k++) { const x = i % WW, y = (i - x) / WW; path.push([(x0 + x + 0.5) * TS, (y0 + y + 0.5) * TS]); }
    path.reverse(); const ex2 = end % WW, ey2 = (end - ex2) / WW; return { path, ok: goal >= 0, end: [(x0 + ex2 + 0.5) * TS, (y0 + ey2 + 0.5) * TS] };
  }
  function ghostFollow(w, m, zones, cfg) {   // the furthest of the next few points along its way that it can float to straight
    const p = m.path; if (!p || !p.length) return null; while (p.length > 1 && Math.abs(p[0][0] - m.x) < 10 && Math.abs(p[0][1] - m.y) < 10) p.shift();
    const hb = MON_GH * cfg.gz / 100 * 0.8;
    for (let k = Math.min(6, p.length - 1); k > 0; k--) { const q = p[k], dx = q[0] - m.x, dy = q[1] - m.y, n = Math.ceil(Math.hypot(dx, dy) / 14); let ok = true; for (let j = 1; j <= n && ok; j++) if (ghostBlocked(w, m.x + dx * j / n, m.y + dy * j / n, zones, cfg, hb)) ok = false; if (ok) { p.splice(0, k); return p[0]; } }
    return p[0];
  }
  function ghostMove(w, m, dt, zones, cfg) {   // it floats by its speed: never into the light (out of it, when the light came to it), never by the circles
    const hb = MON_GH * cfg.gz / 100 * 0.8, t0 = tile(w, Math.floor(m.x / TS), Math.floor(m.y / TS)), slow = t0 === 0 ? 1 : t0 === 5 ? 0.8 : 0.6; m.in = t0 !== 0 && t0 !== 5 ? 1 : 0;
    let dx = m.vx * dt * slow, dy = m.vy * dt * slow; const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 8)); dx /= n; dy /= n;
    const d0 = cfg.gl ? monLitDepth(w, m.x, m.y) : -1, inLit = d0 > 0, z0 = zones.length ? monZoneIn(zones, m.x, m.y) : -1, inZ = z0 > 0;
    const bad = (x, y) => { if (!inLit && !inZ) return ghostBlocked(w, x, y, zones, cfg, hb); if (ghostBlocked(w, x, y, [], GH_BARE, hb) || (!cfg.gt && ghostBlocked(w, x, y, [], GH_NOGT, hb))) return true;
      if (inLit ? monLitDepth(w, x, y) > d0 + 0.01 : cfg.gl && monLitDepth(w, x, y) > 0) return true; return inZ ? monZoneIn(zones, x, y) > z0 + 0.01 : zones.length > 0 && monSafe(zones, x, y, MON_KEEP); };   /* (caught in light, or inside a circle: it may only go out of it) */
    for (let k = 0; k < n; k++) {
      if (!bad(m.x + dx, m.y + dy)) { m.x += dx; m.y += dy; continue; }
      if (dx && !bad(m.x + dx, m.y)) { m.x += dx; m.vy *= 0.5; continue; } if (dy && !bad(m.x, m.y + dy)) { m.y += dy; m.vx *= 0.5; continue; }
      m.vx *= 0.3; m.vy *= 0.3; break;
    }
  }
  function ghostSpot(w, near, pls, zones, cfg, rnd) {   // a place for a new ghost: open air, not lit, out of everybody's sight but not too far from the player it comes near
    for (let k = 0; k < 40; k++) {
      const a = rnd() * Math.PI * 2, x = near.x + Math.cos(a) * (MON_SEE_X + 40 + rnd() * 1200), y = near.y + Math.sin(a) * (MON_SEE_Y + 40 + rnd() * 800), tx = Math.floor(x / TS), ty = Math.floor(y / TS);
      if (tx < 3 || ty < 3 || tx >= w.W - 3 || ty >= w.H - 3) continue; const px = (tx + 0.5) * TS, py = (ty + 0.5) * TS; if (monSeen(pls, px, py) || tile(w, tx, ty) !== 0) continue;
      if (ghostBlocked(w, px, py, zones, cfg, MON_GH)) continue; return [px, py];
    }
    return null;
  }
  function monSeaSpot(w, near, pls, zones, G, rnd) {   // a place for a new serpent: big water, out of everybody's sight, as near the player it comes for as that allows (within about 110 blocks)
    const L = monSeaNear(w.map, near.x, near.y, 4400); if (!L.length) return null;
    for (let k = 0; k < 30; k++) { const q = L[Math.floor(rnd() * L.length)]; if (monSeen(pls, q[0], q[1])) continue; if (monHit(w, q[0], q[1], MON_SH, true, zones, G)) continue; if (MON_SL && monLitDepth(w, q[0], q[1]) > -2 * TS) continue; return q; }
    return null;
  }
  /* where a ghost may warp to: nothing in the way of it being there, nobody nearer than MON_NEAR, not too far from where it is (gw). air: open air only (so it is
     seen: in front of somebody running), hide: where the player it hunts cannot see it (behind ground) */
  function warpOk(w, m, x, y, pls, zones, cfg, o) {
    const tx = Math.floor(x / TS), ty = Math.floor(y / TS); if (tx < 2 || ty < 2 || tx >= w.W - 2 || ty >= w.H - 2) return false;
    if (Math.hypot(x - m.x, y - m.y) > cfg.gw * TS * (o && o.reach || 1.15) + 1) return false;   /* (reach: a ghost cutting off somebody running goes half as far again) */
    for (const p of pls) if (!p.dead && Math.hypot(p.x - x, p.y - y) < MON_NEAR) return false;
    if (o && o.air && tile(w, tx, ty) !== 0) return false;
    if (ghostBlocked(w, x, y, zones, cfg, MON_GH * cfg.gz / 100 * 0.8)) return false;
    if (o && o.hide && o.p && monSees(w, x, y, o.p.x, o.p.y)) return false;
    if (o && o.unseen && monInView(pls, x, y)) return false;
    return true;
  }
  function monCaught(w, st, p, pls, zones, cfg, rnd) {   /* (v314, the owner: after a monster gets you, they do not wait about for you. The one that got you, and every one after you or near: a ghost
       warps far off, out of sight; a serpent (or a ghost with nowhere to warp) goes off, fading as it goes. None comes for you for cv seconds, so you explore a little to meet them again) */
    let got = false; for (const m of st.m) if (!m.out && m.a >= 0.5 && Math.hypot(m.x - p.x, m.y - p.y) < 6 * TS) { got = true; break; }
    if (!got) return;   /* (gone some other way: lava, spikes, a fall) */
    if (!cfg.rm) { st.calm.set(p.id, st.t + cfg.cv); p.calm = true; } st.chase.delete(MON_KG + ':' + p.id); st.chase.delete(MON_KS + ':' + p.id); st.lw.delete(p.id); st.sw.delete(p.id);
    for (const m of st.m) {
      if (m.out) continue; if (!(m.tgt === p.id || (m.want && m.want.id === p.id) || Math.hypot(m.x - p.x, m.y - p.y) < 30 * TS || (m.s === 5 && Math.hypot(m.wx - p.x, m.wy - p.y) < 30 * TS))) continue;   /* (one in the middle of a warp to her goes somewhere else instead) */
      m.tgt = undefined; m.want = null; m.wait = 0; m.pat = 0; m.gb = 0; m.bait = 0; m.spr = 0; m.path = null; m.pg = null; m.no.set(p.id, st.t + cfg.cv);
      if (cfg.rm) { roamLetGo(w, st, m, p, pls, cfg, rnd); continue; }   /* (v318, roaming: nobody is gone and nothing is timed: it lets her go and goes back to its area, or on to another (rw), still out there) */
      if (m.k === MON_KG && cfg.gw > 0) { let q = null; for (let k = 0; k < 40 && !q; k++) { const a = rnd() * Math.PI * 2, D = (45 + rnd() * 40) * TS, x = p.x + Math.cos(a) * D, y = p.y + Math.sin(a) * D * 0.6;
          if (!monSeen(pls, x, y) && !(zones.length && monSafe(zones, x, y, 12 * TS)) && warpOk(w, m, x, y, pls, zones, cfg, { reach: 99, unseen: true })) q = [x, y]; }
        if (q) { warpTo(m, q[0], q[1]); m.wcd = 4; continue; } }
      m.out = true; m.gone = 1;
    }
  }
  /* ---------- (v317, v318) roaming monsters (cfg.rm; off: the way before, where they came to the players) ----------
     The owner (v318): they are out there all over the map in groups, each group going about an area of its own: mostly one alone, often two, now and then
     three, very rarely four, and a group comes at you all together. Come into an area where one can smell you and the group comes for you, its area going
     along with you as far as the owner set (gi, si); get far enough from that (gk or so blocks past it), or far from them, and they let you go. Nothing is
     timed: letting you go, or getting you, they go back to their own area, on to another area near, or off anywhere on the map (rw), a ghost in a warp and a
     serpent through a black hole, and they are still out there: go back and they may be too. Somebody they let go they leave be only until that somebody is
     out of their area (m.no: -1). The areas (st.hz, by id: middle ax, ay, how big ar, which way it wanders ah, kind k) and how many there are come from the
     size of the map (or of its big water) and the owner's scale (ge, se). Far from everybody a group only sleeps (st.dm: { k, hz }), so a map holds many at
     little cost: within ROAM_ON of somebody they wake in their area, out of everybody's sight; past ROAM_OFF from everybody one sleeps again */
  const ROAM_ON = 100 * TS, ROAM_OFF = 125 * TS, ROAM_MAX = 2400, PACK_MAX = 4, SERP_PORT = 1.6;   /* (SERP_PORT: seconds a serpent takes going into a black hole, and coming out of the other) */
  function roamWant(w, k, cfg) {   /* (how many areas on this map: ghosts 0.8 for every 100 by 100 blocks, serpents 1.6 for every 1000 blocks of big water (at least one where there is any), by the owner's scale and how often you meet them (ef)) */
    const ef = cfg.ef / 100, fm = ef <= 0.5 ? 0.25 + 1.5 * ef : 1 + (ef - 0.5) * 1.5;
    if (k === MON_KG) return Math.min(ROAM_MAX, Math.round(0.8 * cfg.ge / 100 * w.W * w.H / 10000 * fm));
    const n = monSea(w.map).length * 9; if (!n || !cfg.se) return 0; return Math.min(ROAM_MAX / 8, Math.max(1, Math.round(1.6 * cfg.se / 100 * n / 1000 * fm)));
  }
  function packSize(k, cfg, rnd) {   /* (how many in a new group: two, three or four as often as the owner set (tenths of a percent), otherwise one) */
    const c = k === MON_KG ? [cfg.g2, cfg.g3, cfg.g4] : [cfg.s2, cfg.s3, cfg.s4], s = c[0] + c[1] + c[2], f = s > 1000 ? 1000 / s : 1, r = rnd() * 1000;
    return r < c[2] * f ? 4 : r < (c[2] + c[1]) * f ? 3 : r < s * f ? 2 : 1;
  }
  function roamSpot(w, k, pls, rnd, cx, cy, r) {   /* (a place for one: anywhere on the map, or within r of cx, cy; where nobody sees it. Ghosts in open air if they can, serpents in big water) */
    if (k === MON_KS) { const L = cx === undefined ? null : monSeaNear(w.map, cx, cy, r), a = L ? null : monSea(w.map), W = w.map.W; if ((L && !L.length) || (a && !a.length)) return null;
      for (let j = 0; j < 8; j++) { let x, y; if (L) { const q = L[Math.floor(rnd() * L.length)]; x = q[0]; y = q[1]; } else { const i = a[Math.floor(rnd() * a.length)], tx = i % W; x = (tx + 1) * TS; y = ((i - tx) / W + 1) * TS; } if (!monSeen(pls, x, y)) return [x, y]; }
      return null; }
    for (let j = 0; j < 10; j++) { const x = cx === undefined ? (4 + rnd() * (w.W - 8)) * TS : cx + (rnd() * 2 - 1) * r, y = cx === undefined ? (4 + rnd() * (w.H - 8)) * TS : cy + (rnd() * 2 - 1) * r * 0.7, tx = Math.floor(x / TS), ty = Math.floor(y / TS);
      if (tx < 3 || ty < 3 || tx >= w.W - 3 || ty >= w.H - 3) continue; if (j < 7 && tile(w, tx, ty) !== 0) continue; if (!monSeen(pls, x, y)) return [x, y]; }
    return null;
  }
  function roamDrift(w, d, cfg, dt, rnd, zones, mv) {   /* (an area wanders the way it heads, turning a little all the time; away from the edges and the circles; a serpent's keeps to its water. mv: the sleeping one in it goes along) */
    const v = (d.k === MON_KG ? cfg.gv : cfg.sv) * TS / 60; if (!(v > 0) || !(dt > 0)) return;
    d.ah += (rnd() - 0.5) * 1.4 * Math.sqrt(Math.min(1, dt)); const nx = d.ax + Math.cos(d.ah) * v * dt, ny = d.ay + Math.sin(d.ah) * v * dt * 0.5, pad = 6 * TS;
    if (nx < pad || nx > w.W * TS - pad || ny < pad || ny > w.H * TS - pad || (zones.length && monSafe(zones, nx, ny, d.ar * 0.5))) { d.ah += Math.PI * (0.6 + rnd() * 0.8); return; }
    if (d.k === MON_KS && tile(w, Math.floor(nx / TS), Math.floor(ny / TS)) !== 5) { d.ah += Math.PI * (0.5 + rnd()); return; }
    if (mv) { d.x += nx - d.ax; d.y += ny - d.ay; } d.ax = nx; d.ay = ny;
  }
  function hzNew(st, k, x, y, cfg, rnd) { if (!st.hz) st.hz = new Map(); st.hid = (st.hid || 0) + 1; const H = { id: st.hid, k, ax: x, ay: y, ar: (k === MON_KG ? cfg.gh : cfg.sh) * TS * (0.75 + rnd() * 0.5), ah: rnd() * Math.PI * 2, pg: null, gT: 0, rs: 0, go: null }; st.hz.set(H.id, H); return H; }   /* (v318: a new area) */
  function roamPop(w, st, pls, zones, cfg, night, rnd, dt) {   /* (how many areas there are and the groups in them, the areas wandering, and waking the groups somebody has come near) */
    if (!st.dm) st.dm = []; if (!st.hz) st.hz = new Map(); st.dmT = (st.dmT || 0) + dt; if (st.dmT < 0.25) return; const T = Math.min(1, st.dmT); st.dmT = 0;
    if (!night || !pls.length) { if (!night) { st.dm.length = 0; st.hz.clear(); } return; }
    const far = (x, y) => { let d = 1e18; for (const p of pls) { const e = Math.max(Math.abs(p.x - x), Math.abs(p.y - y)); if (e < d) d = e; } return d; };
    for (const m of st.m) if (!m.out && (m.hz === undefined || !st.hz.has(m.hz))) { const H = hzNew(st, m.k, m.x, m.y, cfg, rnd); m.hz = H.id; m.ax = H.ax; m.ay = H.ay; m.ar = H.ar; }   /* (one about when roaming was turned on: an area of its own, where it is) */
    for (let i = st.dm.length - 1; i >= 0; i--) if (!st.hz.has(st.dm[i].hz)) st.dm.splice(i, 1);
    const cnt = new Map(), awake = new Set(); for (const m of st.m) if (!m.out && m.hz !== undefined) { cnt.set(m.hz, (cnt.get(m.hz) || 0) + 1); awake.add(m.hz); } for (const d of st.dm) cnt.set(d.hz, (cnt.get(d.hz) || 0) + 1);
    for (const id of [...st.hz.keys()]) if (!cnt.get(id)) st.hz.delete(id);   /* (an area nobody is in any more is gone) */
    for (const k of [MON_KG, MON_KS]) {
      const want = roamWant(w, k, cfg), L = [...st.hz.values()].filter(H => H.k === k); let n = L.length;
      if (n > want) { L.sort((a, b) => (awake.has(a.id) ? 1 : 0) - (awake.has(b.id) ? 1 : 0) || far(b.ax, b.ay) - far(a.ax, a.ay)); for (let i = 0; i < n - want && !awake.has(L[i].id); i++) st.hz.delete(L[i].id);
        for (let i = st.dm.length - 1; i >= 0; i--) if (!st.hz.has(st.dm[i].hz)) st.dm.splice(i, 1); }   /* (too many: the asleep ones go, the furthest first; one somebody is near stays for now (one let go somebody may have made a new one)) */
      else for (let j = 0; n < want && j < 200; j++) { const sp = roamSpot(w, k, pls, rnd); if (!sp) break; const H = hzNew(st, k, sp[0], sp[1], cfg, rnd), c = packSize(k, cfg, rnd); for (let i = 0; i < c; i++) st.dm.push({ k, hz: H.id }); n++; }
    }
    for (const H of st.hz.values()) roamDrift(w, H, cfg, T, rnd, zones, false);
    let woke = 0;
    for (let i = st.dm.length - 1; i >= 0 && woke < 4 && st.m.length < MON_MAX; i--) { const d = st.dm[i], H = st.hz.get(d.hz); if (!H || far(H.ax, H.ay) > ROAM_ON) continue;
      const fit = (x, y) => !monSeen(pls, x, y) && (d.k === MON_KG ? !ghostBlocked(w, x, y, zones, cfg, MON_GH) : !monHit(w, x, y, MON_SH, true, zones, null) && !(MON_SL && monLitDepth(w, x, y) > -2 * TS));
      let sp = null; for (let j = 0; j < 3 && !sp; j++) { const q = roamSpot(w, d.k, pls, rnd, H.ax, H.ay, H.ar * 0.6); if (q && fit(q[0], q[1])) sp = q; }
      for (let j = 0; j < 3 && !sp; j++) { const q = roamSpot(w, d.k, pls, rnd, H.ax, H.ay, H.ar + 60 * TS); if (q && fit(q[0], q[1])) sp = q; }   /* (somebody is in its area already: it wakes nearby where they cannot see it, and comes) */
      if (!sp) continue; st.dm.splice(i, 1); woke++; const m = monAdd(st, d.k, sp[0], sp[1], rnd); m.hz = H.id; m.ax = H.ax; m.ay = H.ay; m.ar = H.ar; m.home = Math.hypot(sp[0] - H.ax, sp[1] - H.ay) > H.ar ? 1 : 0; }   /* (it wakes in its area, fading in out of everybody's sight; or by it, and goes in) */
  }
  /* (v318) one lets somebody go (too far from it, or out of its patience by the light) or has got them: it leaves them be until they are out of its area, and
     goes back to its own area, on to another near, or off anywhere on the map (cfg.rw). The rest of its group letting the same one go go with the first */
  function roamLetGo(w, st, m, p, pls, cfg, rnd) {
    if (p) { m.no.set(p.id, -1); for (const k of [MON_KG, MON_KS]) { const c = st.chase.get(k + ':' + p.id); if (c) c.ids = c.ids.filter(id => id !== m.id); } }
    m.tgt = undefined; m.want = null; m.cx = undefined; m.wait = 0; m.pat = 0; m.gb = 0; m.gbw = 0; m.bait = 0; m.spr = 0; m.path = null; m.pg = null; m.goal = null; m.rin = 0; m.lp = null; m.bg = null; m.rg = null;
    if (!st.hz) st.hz = new Map(); const H0 = st.hz.get(m.hz), pid = p ? p.id : -1; let H = null;
    if (H0 && H0.go && H0.go.p === pid && st.t - H0.go.t < 6) H = st.hz.get(H0.go.to) || null;   /* (the rest of its group go with the first) */
    if (!H) { let c = cfg.rw; if (c === 'r') { const r = rnd(); c = r < 0.4 ? 'h' : r < 0.75 ? 'o' : 'a'; }
      const awayP = (x, y, r) => !p || Math.hypot(p.x - x, p.y - y) > r + 20 * TS;
      if (c === 'o') { const cnt = new Map(); for (const o of st.m) if (!o.out && o.hz !== undefined) cnt.set(o.hz, (cnt.get(o.hz) || 0) + 1); for (const d of st.dm || []) cnt.set(d.hz, (cnt.get(d.hz) || 0) + 1);
        const L = []; for (const q of st.hz.values()) if (q.k === m.k && q !== H0 && (cnt.get(q.id) || 0) < PACK_MAX && awayP(q.ax, q.ay, q.ar)) L.push([Math.hypot(q.ax - m.x, q.ay - m.y), q]);
        L.sort((a, b) => a[0] - b[0]); if (L.length) H = L[Math.floor(rnd() * Math.min(3, L.length))][1]; }   /* (another area near: one of the three nearest with room in it) */
      if (c === 'a' || (c === 'o' && !H)) for (let k = 0; k < 6 && !H; k++) { const s = roamSpot(w, m.k, pls, rnd); if (s && awayP(s[0], s[1], 40 * TS)) H = hzNew(st, m.k, s[0], s[1], cfg, rnd); }   /* (anywhere on the map: an area of its own there) */
      if (!H) H = H0; if (H0 && H) H0.go = { p: pid, to: H.id, t: st.t }; }
    if (H) { m.hz = H.id; m.ax = H.ax; m.ay = H.ay; m.ar = H.ar; } else if (m.ax === undefined) { m.ax = m.x; m.ay = m.y; m.ar = (m.k === MON_KG ? cfg.gh : cfg.sh) * TS; }
    m.home = 1;
  }
  function serpPortal(w, m, pls, rnd) {   /* (v318, the owner) a serpent going far goes through a black hole: its head goes in where it is and its body swims in after it (SERP_PORT
     seconds), and it comes out of another in its area (m.pq), head first. Out of everybody's sight if it can; if not, seen, no matter */
    let q = null; for (let k = 0; k < 4 && !q; k++) q = roamSpot(w, MON_KS, pls, rnd, m.ax, m.ay, m.ar * 0.7); for (let k = 0; k < 4 && !q; k++) q = roamSpot(w, MON_KS, [], rnd, m.ax, m.ay, m.ar * 0.7);
    if (!q) return false; m.s = 10; m.pt = 0; m.pq = q; m.vx = m.vy = 0; m.path = null; m.goal = null; m.spr = 0; m.dash = 0; m.lv = 0; return true;
  }
  function serpRing(w, p, a, zones, G) {   /* (v317) for a serpent: the point at angle a from somebody in the light, in the water just past where the light ends: [x, y, blocks out], or null */
    const ca = Math.cos(a), sa = Math.sin(a); for (let r = 2; r <= 22; r += 0.5) { const x = p.x + ca * r * TS, y = p.y + sa * r * TS; if (tile(w, Math.floor(x / TS), Math.floor(y / TS)) !== 5) continue; if (monLitDepth(w, x, y) > -1.2 * TS) continue; if (monHit(w, x, y, MON_SH, true, zones, G)) continue; return [x, y, r]; }
    return null;
  }
  function monAdd(st, k, x, y, rnd, a) { rnd = rnd || Math.random; const m = { id: st.nid++, k, x, y, vx: 0, vy: 0, a: a || 0, s: 0, path: null, pathT: 0, goal: null, goalT: 0, spr: 0, cd: 0, rest: 0, out: false, outT: 0, stk: 0, lost: 0, no: new Map(), f: rnd() < 0.5 ? -1 : 1, wcd: 2 + rnd() * 3, wx: 0, wy: 0, seenT: 0, wait: 0, pat: 0, bait: 0, baitT: 8 + rnd() * 6, lp: null, bg: null, pg: null, pok: false, pend: null, dash: 0, dcd: 0, in: 0, ang: rnd() * Math.PI * 2, hd: rnd() * Math.PI * 2, orb: rnd() < 0.5 ? -1 : 1, turnT: 0, fk: 0, fT: 0, fa: 0, hn: false, ra: 0, ro: rnd() < 0.5 ? -1 : 1, rr: 0, rrs: 0, rrT: 0, gb: 0, gbT: 8 + rnd() * 10, gbH: 0, lastLit: -99, ltg: -1, rin: 0, lv: 0, lt: 0, lx: 0, ly: 0, sx0: 0, sy0: 0, gT: 0, cutT: 0, cutOn: false }; st.m.push(m); return m; }   /* (a new monster, with everything it keeps) */
  function ghostRing(w, p, a, zones, cfg, hb) {   /* (v309, later) the point at angle a from somebody in the light, a little past where the light (or a circle's glow) ends: [x, y, blocks out], or null */
    const ca = Math.cos(a), sa = Math.sin(a) * 0.85;
    for (let pass = 0; pass < 2; pass++) for (let r = 2; r <= 24; r += 0.5) { const x = p.x + ca * r * TS, y = p.y + sa * r * TS; if (!pass && tile(w, Math.floor(x / TS), Math.floor(y / TS)) !== 0) continue; if (ghostBlocked(w, x, y, zones, cfg, hb)) continue;
      if (cfg.gl && monLitDepth(w, x, y) > -0.6 * TS) continue; if (zones.length && monSafe(zones, x, y, MON_KEEP + 0.5 * TS)) continue; return [x, y, r + 0.3]; }   /* (open air first; inside the ground only when there is none) */
    return null;
  }
  function warpTo(m, x, y) { m.s = 5; m.wx = x; m.wy = y; m.path = null; m.vx = m.vy = 0; m.seenT = 0; }
  /* one step of every monster in a world. pls: the players there ({id, x, y, dead}, playing). night: whether monsters are out (monNight). rnd: a random number
     maker (Math.random). Kills are the devices' own: a monster only ever moves. Returns nothing; st holds it all */
  function monStep(w, st, pls, dt, cfg, night, rnd) {
    rnd = rnd || Math.random; st.t += dt; cfg = cfg || monCfg(null); if (!cfg.on) night = false; MON_SL = !!cfg.sl; MON_LL = null; if (!st.pv) { st.pv = new Map(); st.nw = new Map(); st.spawnAt = [0, 0]; } if (!st.lw) st.lw = new Map(); if (!st.sw) st.sw = new Map(); if (!st.calm) st.calm = new Map(); if (!st.dd) st.dd = new Map();
    const rk = cfg.g0 + ',' + cfg.g1 + ',' + cfg.s0 + ',' + cfg.s1; if ((night && !st.night) || st.rnK !== rk) { st.rnK = rk; st.rn = [cfg.g0 + Math.floor(rnd() * (cfg.g1 - cfg.g0 + 1)), cfg.s0 + Math.floor(rnd() * (cfg.s1 - cfg.s0 + 1))]; }   /* (a new night, or new numbers: a random number of them drawn again) */
    st.night = night; st.bfs = 0; if (!night && !st.m.length) return;   /* (day with none about: nothing to do) */   /* (bfs: ways looked for this step: at most MON_BFS, the rest wait their turn, so a crowd never makes one step slow) */
    let Gc = null; const getG = () => Gc || (Gc = monDynGrid(w));   /* (the moving things only serpents mind: worked out only when one needs it) */
    const zones = noBuild(w), byId = new Map(), pv = st.pv, ef = cfg.ef / 100, dk = cfg.ed / 100;
    for (const p of pls) {
      const ld = cfg.gl || cfg.sl ? monLitDepth(w, p.x, p.y) : -1e9, zn = zones.length > 0 && monSafe(zones, p.x, p.y, MON_KEEP);
      p.wet = tile(w, Math.floor(p.x / TS), Math.floor(p.y / TS)) === 5; p.bw = p.wet && monSeaNear(w.map, p.x, p.y, 3 * TS).length > 0; p.safe = false;   /* (bw: swimming in big water, where the serpents hunt and the ghosts leave you to them) */ p.lit = zn || (!!cfg.gl && ld > 0); p.wlit = zn || (!!cfg.sl && ld > 0); byId.set(p.id, p);
      if (cfg.zs && zn) p.safe = true; p.calm = !cfg.rm && cfg.cv > 0 && (st.calm.get(p.id) || 0) > st.t;   /* (v314: in a circle (zs), or just got (calm): nobody goes for them or waits for them; the monsters go about elsewhere) */   /* (v309: in the light, or in the glow of the start's, a finish's or a base's circle, no ghost comes: they wait outside it, as they wait outside a lamp's light. wlit: the same for serpents) */
      let q = pv.get(p.id); if (q && Math.abs(p.x - q[0]) < 400 && Math.abs(p.y - q[1]) < 400 && dt > 0) { q[2] += ((p.x - q[0]) / dt - q[2]) * 0.5; q[3] += ((p.y - q[1]) / dt - q[3]) * 0.5; q[0] = p.x; q[1] = p.y; } else pv.set(p.id, q = [p.x, p.y, 0, 0]); p.vx = q[2]; p.vy = q[3];
      let nw = st.nw.get(p.id); if (!nw || st.t - nw[0] > 2 || Math.hypot(p.x - nw[1], p.y - nw[2]) > 30 * TS) { nw = [st.t, p.x, p.y, monSeaNear(w.map, p.x, p.y, 4400).length > 0]; st.nw.set(p.id, nw); } p.nw = nw[3];
    }
    for (const id of [...pv.keys()]) if (!byId.has(id)) { pv.delete(id); st.nw.delete(id); }
    for (const p of pls) { const was = st.dd.get(p.id); st.dd.set(p.id, !!p.dead); if (p.dead && was === false && (cfg.rm || cfg.cv > 0)) monCaught(w, st, p, pls, zones, cfg, rnd); }   /* (v314: somebody has just died: if a monster got them, they all go) */
    for (const id of [...st.dd.keys()]) if (!byId.has(id)) st.dd.delete(id); for (const [id, t] of st.calm) if (t <= st.t) st.calm.delete(id);
    /* how many: from the players (each, or near big water for serpents), a set number, or the night's random one. Too many: the ones furthest from anybody go */
    const elig = [pls.filter(p => !p.hidden), pls.filter(p => p.nw)];
    const fm = ef <= 0.5 ? 0.25 + 1.5 * ef : 1 + (ef - 0.5) * 1.5, rm = ef <= 0.5 ? 0.6 + 0.8 * ef : 1 + 0.8 * (ef - 0.5);   /* (how often you meet them: rare, a quarter as many smelling you from 0.6 as far; common, nearly twice as many from 1.4 as far) */
    const nChOf = k => dk < 0.25 ? 1 : cfg.rm ? PACK_MAX : k === MON_KG ? cfg.gx : cfg.sx;   /* (how many go for one player at once: the owner's number (v318, roaming: a whole group, up to four), but one at a time taking turns at the measly end) */
    const want = k => { if (!night) return 0; const E = elig[k], md = k === MON_KG ? cfg.gm : cfg.sm; if (!E.length) return 0; const v = md === 'n' ? (k === MON_KG ? cfg.gn : cfg.sn) : md === 'r' ? (st.rn ? st.rn[k] : 0) : (k === MON_KG ? cfg.g : cfg.s) * E.length; return Math.min(k === MON_KG ? 40 : 30, v > 0 ? Math.max(1, Math.round(v * fm)) : 0); };
    const near = (m) => { let d = 1e18; for (const p of pls) { const e = Math.hypot(p.x - m.x, p.y - m.y); if (e < d) d = e; } return d; };
    if (cfg.rm) roamPop(w, st, pls, zones, cfg, night, rnd, dt); else { if (st.dm && st.dm.length) st.dm.length = 0;
    for (const k of [MON_KG, MON_KS]) {
      const act = st.m.filter(m => m.k === k && !m.out), wn = want(k);
      if (act.length > wn) { act.sort((a, b) => near(b) - near(a)); for (let i = 0; i < act.length - wn; i++) act[i].out = true; }
      else if (act.length < wn && st.m.length < MON_MAX && st.t - st.spawnAt[k] > 0.45 && elig[k].length) {   /* one more, by the player with the fewest of them about, where nobody sees it come */
        st.spawnAt[k] = st.t; let p = null, pn = 1e9; for (const q of elig[k]) { let c = 0; for (const m of act) if (Math.hypot(m.x - q.x, m.y - q.y) < 70 * TS) c++; const v = c + rnd() * 0.5; if (v < pn) { pn = v; p = q; } }
        const sp = p ? (k === MON_KG ? ghostSpot(w, p, pls, zones, cfg, rnd) : monSeaSpot(w, p, pls, zones, getG(), rnd)) : null;
        if (sp) monAdd(st, k, sp[0], sp[1], rnd);
      }
    } }
    /* coming and going: in at night (fading in where nobody sees); at day, or with nobody near, each goes off out of sight first and then fades away. A warp: it fades out, and in again where it went */
    for (const m of st.m) {
      if (m.s === 5 || m.s === 6 || m.s === 10 || m.s === 11) continue;
      if (cfg.rm && m.hz !== undefined && night) { if (!m.out && near(m) > ROAM_OFF) { if (st.dm && st.hz && st.hz.has(m.hz)) st.dm.push({ k: m.k, hz: m.hz }); m.out = true; m.a = 0; continue; } }   /* (v317: far from everybody, a roaming one sleeps again (v318: with its group, in their area)) */
      else if (!night || near(m) > 110 * TS) m.out = true;
      if (m.out) { m.outT += dt; const seen = monSeen(pls, m.x, m.y); m.a = m.gone ? Math.max(0, m.a - dt / 1.2) : !seen || m.outT > 25 ? Math.max(0, m.a - dt / (seen ? 2.5 : 0.6)) : Math.min(1, m.a + dt); }   /* (v314, gone: one that got somebody fades away as it goes, seen or not) */
      else m.a = Math.min(1, m.a + dt / 0.8);
    }
    st.m = st.m.filter(m => !(m.out && m.a <= 0 && m.s !== 5 && m.s !== 6 && m.s !== 10 && m.s !== 11));
    const smul = monDeadly(cfg).sp, gv = MON_GV * cfg.gs / 100 * smul, gspr = MON_GSPR * cfg.gs / 100 * smul, sv = MON_SV * cfg.ss / 100 * smul, sl = MON_SLUNGE * cfg.ss / 100 * smul, sdash = MON_SDASH * cfg.ss / 100 * smul;   /* (deadlier: faster too, 0.6 to 1.4 of their speed) */
    const noAway = (m, pid) => { const p = byId.get(pid); return !p || p.dead || m.ax === undefined || Math.hypot(p.x - m.ax, p.y - m.ay) > m.ar + 6 * TS; };   /* (v318: one let go is left be until out of its area) */
    /* who goes for whom: each one picks a player it can sense (a serpent: one in the water or by it), keeps to the one it has, and only one chases any one
       player at a time; the others keep back (a ghost lurking round them, a serpent close by), and every 12 s or so they take turns */
    for (const m of st.m) {
      if (cfg.rm && m.hz !== undefined && st.hz) { const H = st.hz.get(m.hz); if (H) { m.ax = H.ax; m.ay = H.ay; m.ar = H.ar; } }   /* (v318: where its group's area is now) */
      for (const [pid, t] of m.no) if (t === -1 ? noAway(m, pid) : t < st.t) m.no.delete(pid);
      m.want = null; if (m.a < 0.6 || m.out || m.s === 5 || m.s === 6 || m.s === 10 || m.s === 11) continue; const Rr = (m.k === MON_KG ? cfg.gr : cfg.sr) * TS * rm, ok = p => !p.dead && !p.safe && !p.calm && !m.no.has(p.id) && !(m.k === MON_KG && p.bw);
      const cur = m.tgt !== undefined ? byId.get(m.tgt) : null;
      if (cfg.rm && m.ax !== undefined) {   /* (v317, v318) roaming: somebody in its area that it can smell. It keeps after them, its area going along with them as fast as the owner set (gi, si: m.cx, m.cy), until they are far enough past that (gk, so) or far from it; nothing timed */
        const past = (m.k === MON_KG ? cfg.gk : cfg.so) * TS, fv = (m.k === MON_KG ? cfg.gi * gv : cfg.si * sv) / 100;
        if (cur && ok(cur)) { if (m.cx === undefined) { m.cx = m.ax; m.cy = m.ay; }
          const dx = cur.x - m.cx, dy = cur.y - m.cy, dd = Math.hypot(dx, dy), mv = Math.min(dd, fv * dt); if (dd > 0.01) { m.cx += dx / dd * mv; m.cy += dy / dd * mv; }
          const far = Math.hypot(cur.x - m.cx, cur.y - m.cy) > m.ar + past, lost = Math.hypot(cur.x - m.x, cur.y - m.y) > Math.max(Rr * 3, 45 * TS);
          if (!far && !lost) { m.want = cur; continue; }
          roamLetGo(w, st, m, cur, pls, cfg, rnd); }
        let best = null, bd = 1e18; for (const p of pls) { if (!ok(p)) continue; const d = Math.hypot(p.x - m.x, p.y - m.y); if (d >= Rr || Math.hypot(p.x - m.ax, p.y - m.ay) > m.ar) continue; const c = st.chase.get(m.k + ':' + p.id), taken = c && !c.ids.includes(m.id) && c.ids.length >= nChOf(m.k); const score = d + (taken ? Rr : 0) + (p.lit && m.k === MON_KG ? Rr * 0.5 : 0) + (m.k === MON_KS && (!p.wet || p.wlit) ? Rr * 0.5 : 0); if (score < bd) { bd = score; best = p; } }
        if (best && best.id !== m.tgt) { m.cx = m.ax; m.cy = m.ay; m.home = 0; } m.want = best; m.tgt = best ? best.id : undefined; if (!best) { m.wait = 0; m.pat = 0; m.cx = undefined; } continue;
      }
      if (cur && ok(cur) && Math.hypot(cur.x - m.x, cur.y - m.y) < Rr * (Math.hypot(cur.vx || 0, cur.vy || 0) > 150 ? 2.2 : 1.3)) { m.want = cur; continue; }   /* (somebody running from it is not let go so easily) */
      let best = null, bd = 1e18; for (const p of pls) { if (!ok(p)) continue; const d = Math.hypot(p.x - m.x, p.y - m.y); if (d >= Rr) continue; const c = st.chase.get(m.k + ':' + p.id), taken = c && !c.ids.includes(m.id) && c.ids.length >= nChOf(m.k); const score = d + (taken ? Rr : 0) + (p.lit && m.k === MON_KG ? Rr * 0.5 : 0) + (m.k === MON_KS && (!p.wet || p.wlit) ? Rr * 0.5 : 0); if (score < bd) { bd = score; best = p; } }
      m.want = best; m.tgt = best ? best.id : undefined; if (!best) { m.wait = 0; m.pat = 0; }
    }
    if (cfg.rm) { const call = new Map(); for (const m of st.m) if (m.want && m.hz !== undefined && m.tgt === m.want.id) call.set(m.hz, m.want);   /* (v318: one of a group after somebody: the whole group comes) */
      for (const m of st.m) { if (m.want || m.out || m.a < 0.6 || m.s === 5 || m.s === 6 || m.s === 10 || m.s === 11 || m.hz === undefined) continue; const p = call.get(m.hz); if (!p || p.dead || p.safe || m.no.has(p.id) || (m.k === MON_KG && p.bw) || Math.hypot(p.x - m.x, p.y - m.y) > 80 * TS) continue; m.want = p; m.tgt = p.id; m.cx = m.ax; m.cy = m.ay; m.home = 0; } }
    const wanters = new Map(); for (const m of st.m) if (m.want) { const key = m.k + ':' + m.want.id; let a = wanters.get(key); if (!a) wanters.set(key, a = []); a.push(m); }   /* (a ghost and a serpent may both be after somebody: one of each kind at a time) */
    for (const [key, ms] of wanters) {   /* (v309: the chasers of a player, the first one first: one at a time taking turns every 12 s when they are fairly scary, two or three together when deadlier) */
      const p = ms[0].want, n = nChOf(ms[0].k), dist = (a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y); let c = st.chase.get(key); if (!c) st.chase.set(key, c = { ids: [], t: st.t, p: p.id });
      c.p = p.id; c.ids = c.ids.filter(id => ms.some(q => q.id === id && q.rest <= 0)).slice(0, n);
      if (n === 1 && c.ids.length && st.t - c.t > 12 && ms.length > 1) { const cur = ms.find(q => q.id === c.ids[0]), nx = ms.filter(q => q !== cur && q.rest <= 0).sort(dist)[0]; if (nx) { cur.rest = 4; c.ids = [nx.id]; c.t = st.t; } }
      if (c.ids.length < n) { const fr = ms.filter(q => q.rest <= 0 && !c.ids.includes(q.id)).sort(dist); while (c.ids.length < n && fr.length) { if (!c.ids.length) c.t = st.t; c.ids.push(fr.shift().id); } }
      if (!c.ids.length) st.chase.delete(key);
    }
    for (const key of [...st.chase.keys()]) if (!wanters.has(key)) st.chase.delete(key);
    const chaserOf = new Map(); for (const c of st.chase.values()) c.ids.forEach((id, i) => chaserOf.set(id, { p: c.p, r: i, ids: c.ids }));
    for (const m of st.m) {
      m.rest = Math.max(0, m.rest - dt); m.cd = Math.max(0, m.cd - dt); m.spr = Math.max(0, m.spr - dt); m.wcd = Math.max(0, m.wcd - dt); m.dash = Math.max(0, m.dash - dt); m.dcd = Math.max(0, m.dcd - dt);
      if (m.k === MON_KG) ghostStep(w, st, m, pls, byId, chaserOf, zones, cfg, dt, rnd, gv, gspr);
      else serpStep(w, st, m, pls, byId, chaserOf, zones, getG(), cfg, dt, rnd, sv, sl, sdash);
    }
    MON_LL = null; st.m = st.m.filter(m => !(m.out && m.a <= 0 && m.s !== 5 && m.s !== 6 && m.s !== 10 && m.s !== 11));
  }
  function ghostStep(w, st, m, pls, byId, chaserOf, zones, cfg, dt, rnd, gv, gspr) {
    /* a warp: fading out where it is, frozen; then in, frozen, where it went */
    if (m.s === 5) { m.a = Math.max(0, m.a - dt / 0.35); if (m.a <= 0) { if (!pls.some(p => !p.dead && Math.hypot(p.x - m.wx, p.y - m.wy) < MON_NEAR)) { m.x = m.wx; m.y = m.wy; } m.s = 6; m.wcd = cfg.gwc * (0.7 + rnd() * 0.6) * monDeadly(cfg).warp; } return; }   /* (deadlier: warps again sooner, under half as long between at the deadliest) */   /* (somebody came too near where it was going while it faded: it comes back where it was instead) */
    if (m.s === 6) { m.a = Math.min(1, m.a + dt / monDeadly(cfg).fade); if (m.a >= 1) m.s = 0; return; }
    if (!m.out && m.a < 1) { m.vx = m.vy = 0; return; }   /* (still fading in, out of everybody's sight: it waits there until it is all there) */
    const canWarp = cfg.gw > 0 && m.wcd <= 0 && !m.out, hb = MON_GH * cfg.gz / 100 * 0.8, W = cfg.gw * TS;
    /* the light came to it (somebody lit a lamp by it): it is gone, out of the light, at once */
    const ld = cfg.gl && !m.out ? monLitDepth(w, m.x, m.y) : 0;
    if (ld > 0 && cfg.gw > 0) {
      for (let r = 2; r <= Math.min(cfg.gw, 16); r += 2) for (let k = 0; k < 10; k++) { const a = (k / 10 + rnd() * 0.1) * Math.PI * 2, x = m.x + Math.cos(a) * r * TS, y = m.y + Math.sin(a) * r * TS; if (warpOk(w, m, x, y, pls, zones, cfg)) { warpTo(m, x, y); return; } }
    }
    /* a circle came to it (a base put down by it): it is gone, out of the circle and the room round it, at once (v309) */
    if (!m.out && zones.length && monZoneIn(zones, m.x, m.y) > 0) {
      let z = null, zd = -1e9; for (const q of zones) { if (q.gone || !(q.r > 0)) continue; const e = q.r + MON_KEEP - Math.hypot(m.x - q.cx, m.y - q.cy); if (e > zd) { zd = e; z = q; } }
      const a0 = Math.atan2(m.y - z.cy, m.x - z.cx);
      if (cfg.gw > 0) for (let r = 2; r <= 10; r += 2) for (let k = 0; k < 12; k++) { const a = a0 + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 0.35, D = z.r + MON_KEEP + r * TS, x = z.cx + Math.cos(a) * D, y = z.cy + Math.sin(a) * D; if (warpOk(w, m, x, y, pls, zones, cfg, { reach: 99 })) { warpTo(m, x, y); return; } }
      m.s = 0; m.path = null; m.wait = 0; monSteer(m, m.x + Math.cos(a0) * 4 * TS, m.y + Math.sin(a0) * 4 * TS, gv, dt, 1800); ghostMove(w, m, dt, zones, cfg); return;   /* (no warp: it floats straight out) */
    }
    /* caught in the light with no warp (warps off, or nowhere to go): it floats out by the way the light is weakest */
    if (ld > 0) { let bx = 0, by = 0, bd = 1e9; for (let k = 0; k < 12; k++) { const a = k / 12 * Math.PI * 2, x = m.x + Math.cos(a) * 2 * TS, y = m.y + Math.sin(a) * 2 * TS, d = monLitDepth(w, x, y); if (d < bd) { bd = d; bx = x; by = y; } } m.s = 0; m.path = null; m.wait = 0; monSteer(m, bx, by, gv, dt, 1800); ghostMove(w, m, dt, zones, cfg); return; }
    const wasRing = m.rin; m.rin = 0;   /* (v309, later: was it waiting by the light a moment ago) */
    let tx = null, ty = null, sp = gv * 0.5, acc = 700; const D = monDeadly(cfg), dk = D.k, ga = cfg.ga, ch = chaserOf.get(m.id), tgt = ch ? byId.get(ch.p) : null, role = ch ? ch.r : 0, lead = role > 0 ? st.m.find(o => o.id === ch.ids[0]) : null;
    const pick = (cands, o) => { for (const q of cands) if (warpOk(w, m, q[0], q[1], pls, zones, cfg, o)) return q; return null; };
    const toward = (p, d0, d1, spread, n) => { const out = [], dx = m.x - p.x, dy = m.y - p.y, a0 = Math.atan2(dy, dx); for (let k = 0; k < n; k++) { const a = a0 + (rnd() - 0.5) * spread, d = (d0 + rnd() * (d1 - d0)) * TS; out.push([p.x + Math.cos(a) * d, p.y + Math.sin(a) * d]); } return out; };
    const pathTo = (gx, gy, every) => { m.pathT -= dt; const far = m.goal && Math.hypot(m.goal[0] - gx, m.goal[1] - gy) > 3 * TS; if ((m.pathT <= 0 || !m.path || !m.path.length || far) && st.bfs < MON_BFS) { st.bfs++; m.pathT = every; const r = ghostPath(w, m, gx, gy, zones, cfg); m.path = r ? r.path : null; m.goal = r ? r.end : null; m.pok = r ? r.ok : false; } const q = ghostFollow(w, m, zones, cfg); return q || m.goal; };
    if (m.out) {   /* leaving: away from the nearest player, out of sight */
      m.s = 4; m.path = null; let np = null, nd = 1e18; for (const p of pls) { const d = Math.hypot(p.x - m.x, p.y - m.y); if (d < nd) { nd = d; np = p; } }
      if (np) { tx = m.x + (m.x - np.x) / (nd || 1) * 4 * TS; ty = m.y + (m.y - np.y) / (nd || 1) * 2 * TS; sp = gv; }
    } else if (tgt) {
      const d = Math.hypot(tgt.x - m.x, tgt.y - m.y), sees = d < 16 * TS && monSees(w, m.x, m.y, tgt.x, tgt.y), spd = Math.hypot(tgt.vx, tgt.vy), away = spd > 150 && ((tgt.x - m.x) * tgt.vx + (tgt.y - m.y) * tgt.vy) > 0, still = spd < 70;
      if (m.ltg !== tgt.id) { m.ltg = tgt.id; m.lastLit = -99; } if (tgt.lit) m.lastLit = st.t; const litNow = tgt.lit || st.t - m.lastLit < 0.6;   /* (v309, later: somebody at the very edge of a light is in it for a moment more, so a ghost never goes back and forth between waiting and rushing) */
      if (away && m.wcd > 0) m.wcd = Math.max(0, m.wcd - dt);   /* (running from it: it is ready to warp again twice as soon) */
      if (still && m.wcd > 0) m.wcd = Math.max(0, m.wcd - dt * dk);   /* (v309: standing still is no hiding place either) */
      if (!litNow && canWarp) {
        const ux = tgt.vx / (spd || 1), uy = tgt.vy / (spd || 1);
        /* running from them: the first is suddenly right in front of you, a few blocks on (never on you: MON_NEAR) */
        const tries = () => { if (rnd() < D.cut) return true; m.wcd = 0.8; return false; };   /* (how often they really try to cut you off: the owner's setting, by how deadly they are; a miss waits a moment) */
        if (role === 0 && away && d > Math.max(7, ga) * TS && tries()) { const c = []; for (let k = 0; k < 16; k++) { const f = (ga + rnd() * 2.5) * TS, s2 = (rnd() - 0.5) * 3 * TS; c.push([tgt.x + ux * f - uy * s2, tgt.y + uy * f + ux * s2]); }
          let q = pick(c, { air: true, reach: 2.2 }) || pick(c, { reach: 2.2 }); if (!q && d > W * 0.6) { const L = Math.min(W, d - 8 * TS); if (L > 3 * TS) q = pick([[m.x + (tgt.x - m.x) / d * L, m.y + (tgt.y - m.y) / d * L]]); }
          if (q) { warpTo(m, q[0], q[1]); m.cd = 0; return; } m.wcd = 0.5; }
        /* the second (and third): on your other side from the first (behind you while you run), so there is nowhere to go */
        if (role > 0 && d > 6 * TS && m.wcd <= 0 && tries()) { let ax = away ? -ux : lead ? tgt.x - lead.x : m.x - tgt.x, ay = away ? -uy : lead ? tgt.y - lead.y : m.y - tgt.y; const L = Math.hypot(ax, ay) || 1; ax /= L; ay /= L;
          if (Math.hypot(m.x - (tgt.x + ax * ga * TS), m.y - (tgt.y + ay * ga * TS)) > 5 * TS) { const c = []; for (let k = 0; k < 14; k++) { const a = Math.atan2(ay, ax) + (rnd() - 0.5) * 1.4, f = (ga + rnd() * 3) * TS; c.push([tgt.x + Math.cos(a) * f, tgt.y + Math.sin(a) * f]); } const q = pick(c, { reach: 2.2 }); if (q) { warpTo(m, q[0], q[1]); m.cd = 0; return; } m.wcd = 0.5; } }
        /* standing still: it is suddenly a few blocks off you, where it comes straight at you (out of sight first, unless it is deadlier) */
        if (role === 0 && still && d > (ga + 2) * TS && m.wcd <= 0) { const c = toward(tgt, ga, ga + 2.5, Math.PI * 2, 18); const q = (dk < 0.5 ? pick(c, { hide: true, p: tgt }) : null) || pick(c); if (q) { warpTo(m, q[0], q[1]); m.cd = 0; return; } m.wcd = 0.5; }
      }
      if (litNow) {   /* in the light: it waits just outside it, gliding slowly round it on a ring a little past where the light ends, watching her, never pressing at the light. Now and then one drifts
                          off as if it gave up, hides out of sight, and comes back: she steps out of the light meanwhile, and it is there. Out of patience, they all go (v309, later) */
        m.wait += dt; m.spr = 0; const lw = (st.lw.get(tgt.id) || 0) + (role === 0 ? dt : 0);   /* (their patience: counted once for all of them, by the first) */ st.lw.set(tgt.id, lw);
        m.rin = 1; if (!wasRing) { m.ra = Math.atan2(m.y - tgt.y, m.x - tgt.x); m.rrT = 0; m.rr = m.rrs = Math.max(2, Math.min(16, d / TS)); m.gb = 0; m.gbw = 0; m.gbT = Math.max(m.gbT, 6 + rnd() * 8); m.dg = null; m.dT = 0.3 + rnd() * 0.6; }   /* (just come: the ring from where it is, and a while before it plays at leaving) */
        m.gbT -= dt; if (m.gb === 0 && m.gbT <= 0 && m.wait > 5) { if (rnd() * 100 < cfg.gf) { m.gb = 1; m.gbH = 12; } else m.gbT = 8 + rnd() * 10; }   /* (gf: how often they play at leaving) */
        if (m.gb === 1 && cfg.gy > 0 && cfg.gw > 0 && !m.gbw) {   /* (v317: darting about: it is suddenly gone, warped off where she cannot see it, and back in a while) */
          m.gbw = 1; const q = pick(toward(tgt, 16, 26, Math.PI * 2, 14), { hide: true, p: tgt, reach: 99 }) || pick(toward(tgt, 34, 42, Math.PI * 2, 10), { unseen: true, reach: 99 }); if (q) { m.gb = 2; m.gbH = 3 + rnd() * 6; warpTo(m, q[0], q[1]); return; } }
        if (m.gb === 1) {   /* drifting off, slowly, the way it is from her: as if it has given up */
          m.s = 4; const a = Math.atan2(m.y - tgt.y, m.x - tgt.x); tx = tgt.x + Math.cos(a) * 45 * TS; ty = tgt.y + Math.min(0.2, Math.sin(a)) * 25 * TS; sp = gv * 0.45; acc = 260; m.gbH -= dt;
          if (!monInView(pls, m.x, m.y) || m.gbH <= 0) { m.gb = 2; m.gbH = 6 + rnd() * 9; } }
        else if (m.gb === 2) {   /* hiding out of sight, waiting for her to step out of the light */
          m.s = 3; m.gbH -= dt; if (m.gbH <= 0) { m.gb = 0; m.gbw = 0; m.gbT = 12 + rnd() * 14; m.ra = Math.atan2(m.y - tgt.y, m.x - tgt.x); m.rrT = 0;
            if (canWarp) { const r = ghostRing(w, tgt, m.ra, zones, cfg, hb); if (r) { m.rr = m.rrs = r[2]; warpTo(m, r[0], r[1]); return; } } } }   /* (back: suddenly there again, just outside the light) */
        else if (cfg.gy > 0) {   /* (v317, the owner: they dart about by the light and warp, not just glide round it) from one place just past the light to another, in a dash or a warp, then still a moment, watching her */
          m.s = 7; const gk = cfg.gy / 100; m.dT = (m.dT || 0) - dt; m.dwc = Math.max(0, (m.dwc || 0) - dt);
          if (m.dT <= 0 || !m.dg) { m.dT = (0.45 + rnd() * 1.5) * (1.55 - gk); let a = m.ra + (rnd() < 0.5 ? -1 : 1) * (0.45 + rnd() * (0.6 + 1.6 * gk)), r = null;
            if (a > Math.PI) a -= 2 * Math.PI; else if (a <= -Math.PI) a += 2 * Math.PI;
            for (let k = 0; k < 7 && !r; k++) { const b = k ? -Math.PI / 2 + (rnd() - 0.5) * 2.4 : Math.max(-Math.PI + 0.35, Math.min(-0.35, a)); r = ghostRing(w, tgt, b, zones, cfg, hb); if (r) a = b; }   /* (over her and to her sides, never under her) */
            if (r) { m.ra = a; m.rr = m.rrs = r[2]; m.dg = [r[0], r[1]]; m.dsh = 0;
              if (cfg.gw > 0 && m.dwc <= 0 && rnd() < 0.2 + 0.5 * gk && Math.hypot(r[0] - m.x, r[1] - m.y) > 3 * TS && warpOk(w, m, r[0], r[1], pls, zones, cfg, { reach: 2 })) { m.dwc = 1 + rnd() * 2.5 * (1.3 - gk); warpTo(m, r[0], r[1]); return; }   /* (a warp: gone, and there) */
              m.dsh = 1.4; } }   /* (or a dash, all the way there) */
          if (m.dg) { const dd = Math.hypot(m.dg[0] - m.x, m.dg[1] - m.y); m.dsh = dd < 1.2 * TS ? 0 : Math.max(0, (m.dsh || 0) - dt); tx = m.dg[0]; ty = m.dg[1]; sp = m.dsh > 0 && dd > TS ? gspr * (0.8 + 0.5 * gk) : Math.min(gv * 0.35, dd * 2.5); acc = m.dsh > 0 ? 2600 : 600;
            if (m.dsh <= 0 && cfg.gl && monLitDepth(w, m.dg[0], m.dg[1]) > -0.4 * TS) { m.dg = null; m.dT = 0; } }   /* (the light came nearer: somewhere else) */
        }
        else {   /* round the light */
          m.s = 7; const om = 0.12 + 0.1 * Math.sin(st.t * 0.3 + m.id), lo = -Math.PI + 0.35, hi = -0.35; if (m.ra > Math.PI) m.ra -= 2 * Math.PI; else if (m.ra <= -Math.PI) m.ra += 2 * Math.PI;
          if (m.ra > hi || m.ra < lo) { const up = m.ra > hi && m.ra <= Math.PI / 2; m.ra += (up ? -0.6 : 0.6) * dt; m.ro = up ? -1 : 1; if (m.ra > Math.PI) m.ra -= 2 * Math.PI; }   /* (it keeps to over her and her sides, not the ground under her: under her, it goes round) */
          else { m.ra += m.ro * om * dt; if (m.ra > hi) { m.ra = hi; m.ro = -1; } else if (m.ra < lo) { m.ra = lo; m.ro = 1; } if (rnd() < dt / 9) m.ro = -m.ro; }
          m.rrT -= dt; if (m.rrT <= 0) { m.rrT = 0.3; let r = ghostRing(w, tgt, m.ra, zones, cfg, hb); if (!r) { for (let k = 1; k <= 8 && !r; k++) { const a = m.ra + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 0.4; r = ghostRing(w, tgt, a, zones, cfg, hb); if (r) { m.ra = a; m.ro = -m.ro; } } } m.rr = r ? r[2] : 0; }
          if (m.rr > 0) { m.rrs += (m.rr - m.rrs) * Math.min(1, dt * 1.5); const gx = tgt.x + Math.cos(m.ra) * m.rrs * TS, gy = tgt.y + Math.sin(m.ra) * m.rrs * TS * 0.85, dd = Math.hypot(gx - m.x, gy - m.y);
            let clear = true; if (dd > TS) for (let j = 1; j <= 6 && clear; j++) { const x = m.x + (gx - m.x) * j / 6, y = m.y + (gy - m.y) * j / 6; if (ghostBlocked(w, x, y, zones, cfg, hb)) clear = false; }
            if (clear) { tx = gx; ty = gy; } else { const q = pathTo(gx, gy, 1); if (q) { tx = q[0]; ty = q[1]; } } sp = Math.max(14, Math.min(gv * 0.6, dd * 1.6)); acc = 380; }
          else { const q = pathTo(tgt.x, tgt.y, 1.2); if (q) { tx = q[0]; ty = q[1]; sp = gv * 0.5; acc = 380; } } }
        if (lw > cfg.gp) { for (const o of st.m) if (o.k === MON_KG && (o.tgt === tgt.id || o.want === tgt)) { if (cfg.rm) { roamLetGo(w, st, o, tgt, pls, cfg, rnd); continue; } o.no.set(tgt.id, st.t + 30); o.tgt = undefined; o.wait = 0; o.gb = 0; } st.chase.delete(MON_KG + ':' + tgt.id); st.lw.delete(tgt.id); }   /* (out of patience, all of them: they leave you be for a while) */
      } else {
        m.wait = 0; m.gb = 0; st.lw.delete(tgt.id);
        if (canWarp && d > 22 * TS && !monInView(pls, m.x, m.y)) {   /* far, and nobody sees it: nearer, where they cannot see it */
          const q = pick(toward(tgt, 10, 16, 2.2, 16), { hide: true, p: tgt }) || pick(toward(tgt, 12, 18, 2.2, 10), { unseen: true }); if (q) { warpTo(m, q[0], q[1]); return; } }
        if ((sees || d < D.smell * TS) && m.spr <= 0 && m.cd <= 0 && d < D.rushAt * cfg.gu / 13 * TS) { m.spr = D.rush; m.cd = D.rushCd; }   /* (it rushes at you when it sees you near; deadlier, sooner, longer and when it only smells you) */
        m.s = m.spr > 0 ? 2 : 1; sp = m.spr > 0 ? gspr : gv; acc = m.spr > 0 ? 1800 : 900;
        let gx = tgt.x, gy = tgt.y; if (role > 0 && lead && d > 3 * TS) { const ax = tgt.x - lead.x, ay = tgt.y - lead.y, L = Math.hypot(ax, ay) || 1, f = Math.min(d * 0.6, 5 * TS); gx = tgt.x + ax / L * f; gy = tgt.y + ay / L * f; }   /* (the second comes at you from your other side) */
        if (sees && d < 4 * TS) { tx = tgt.x; ty = tgt.y; } else { const q = pathTo(gx, gy, 0.5); if (q) { tx = q[0]; ty = q[1]; } else if (sees) { tx = tgt.x; ty = tgt.y; } }
      }
    } else if (m.want) {   /* another has this player: it lurks round them, nine to fourteen blocks off, where it is hard to see; seen a while, it is somewhere else */
      const p = m.want, d = Math.hypot(p.x - m.x, p.y - m.y), seen = d < 18 * TS && monSees(w, m.x, m.y, p.x, p.y); m.s = 3; m.wait = 0; m.seenT = seen ? m.seenT + dt : Math.max(0, m.seenT - dt);
      const spd = Math.hypot(p.vx, p.vy), away = spd > 180 && ((p.x - m.x) * p.vx + (p.y - m.y) * p.vy) > 0;
      if (canWarp && !p.lit && away && d > 8 * TS && rnd() < monDeadly(cfg).cut * 0.6) { const vx = p.vx / (spd || 1), vy = p.vy / (spd || 1), c = []; for (let k = 0; k < 10; k++) { const f = (11 + rnd() * 5) * TS, s2 = (rnd() - 0.5) * 8 * TS; c.push([p.x + vx * f - vy * s2, p.y + vy * f + vx * s2]); } const q = pick(c, { air: true, reach: 1.6 }); if (q) { warpTo(m, q[0], q[1]); return; } }   /* (one of them cuts you off) */
      if (canWarp && (m.seenT > 1.5 || d > 26 * TS)) { const q = pick(toward(p, 9, 14, Math.PI * 2, 18), { hide: true, p }) || pick(toward(p, 10, 15, Math.PI * 2, 10)); if (q) { warpTo(m, q[0], q[1]); return; } }
      m.ang += dt * 0.25; const gx = p.x + Math.cos(m.ang) * 11 * TS, gy = p.y + Math.sin(m.ang) * 6 * TS, q = pathTo(gx, gy, 1); if (q) { tx = q[0]; ty = q[1]; sp = d > 16 * TS ? gv : gv * 0.6; }
    } else if (cfg.rm && m.ax !== undefined) {   /* (v317, v318) roaming: about its area with the rest of its group, a stretch at a time, now and then still a while; to its area after letting somebody go, in one warp when it is far */
      m.s = 0; m.wait = 0; const hd = Math.hypot(m.x - m.ax, m.y - m.ay); if (hd < m.ar * 0.8) m.home = 0;
      if (m.home && cfg.gw > 0 && m.wcd <= 0 && hd > m.ar * 0.8 + 6 * TS) { let q = null; for (let k = 0; k < 6 && !q; k++) { const s = roamSpot(w, MON_KG, pls, rnd, m.ax, m.ay, m.ar * 0.6); if (s && warpOk(w, m, s[0], s[1], pls, zones, cfg, { reach: 1e6 })) q = s; }   /* (v318: a warp straight there, however far) */
        if (q) { warpTo(m, q[0], q[1]); m.wcd = 2; return; } m.wcd = 1; }
      const H = st.hz && st.hz.get(m.hz);
      if (H) { if (!H.pg || H.gT <= st.t) { H.gT = st.t + 5 + rnd() * 7; H.rs = rnd() < 0.25 ? st.t + 1.5 + rnd() * 3 : 0; let g = null; for (let k = 0; k < 8 && !g; k++) { const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * H.ar, x = H.ax + Math.cos(a) * r, y = H.ay + Math.sin(a) * r * 0.7; if (!ghostBlocked(w, x, y, zones, cfg, hb) && (k > 4 || tile(w, Math.floor(x / TS), Math.floor(y / TS)) === 0)) g = [x, y]; } H.pg = g || [H.ax, H.ay]; }   /* (v318: the group's way about its area: they go about it together, each a little apart, and now and then all hang there a while) */
        if (m.home || !(H.rs > st.t)) { const o = m.id * 2.399, q = pathTo(H.pg[0] + Math.cos(o) * 2.5 * TS, H.pg[1] + Math.sin(o) * 1.5 * TS, 3); if (q) { tx = q[0]; ty = q[1]; sp = m.home ? gv * 0.8 : gv * (0.32 + 0.2 * Math.sin(st.t * 0.4 + H.id)); acc = 500; } } }
      else { m.goalT -= dt; if (!m.pg || m.goalT <= 0 || Math.hypot(m.pg[0] - m.x, m.pg[1] - m.y) < 1.5 * TS) {
        m.goalT = 4 + rnd() * 7; m.path = null; m.rst = rnd() < 0.25 ? 1.5 + rnd() * 3 : 0;   /* (sometimes it just hangs there a while) */
        let g = null; for (let k = 0; k < 8 && !g; k++) { const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * m.ar, x = m.ax + Math.cos(a) * r, y = m.ay + Math.sin(a) * r * 0.7; if (!ghostBlocked(w, x, y, zones, cfg, hb) && (k > 4 || tile(w, Math.floor(x / TS), Math.floor(y / TS)) === 0)) g = [x, y]; }
        m.pg = g || [m.ax, m.ay]; }
      m.rst = Math.max(0, (m.rst || 0) - dt);
      if (m.rst <= 0) { const q = pathTo(m.pg[0], m.pg[1], 3); if (q) { tx = q[0]; ty = q[1]; sp = m.home ? gv * 0.8 : gv * (0.32 + 0.2 * Math.sin(st.t * 0.4 + m.id)); acc = 500; } } }
    } else {   /* prowling: toward where somebody is, a stretch at a time (warping when far and unseen); with nobody about, a few blocks this way or that */
      m.s = 0; m.wait = 0; let np = null, nd = 1e18; for (const p of pls) { if (p.dead || p.safe || p.calm || m.no.has(p.id)) continue; const d = Math.hypot(p.x - m.x, p.y - m.y); if (d < nd) { nd = d; np = p; } }
      if (!np && (cfg.zs || cfg.cv > 0)) {   /* (v314: nobody to go for (all in a circle, or just got): it wanders off a stretch at a time, away from anybody near, never waiting about) */
        m.goalT -= dt; if (!m.pg || m.goalT <= 0 || Math.hypot(m.pg[0] - m.x, m.pg[1] - m.y) < 2 * TS) { m.goalT = 5 + rnd() * 5; let ax = 0, ay = 0; for (const p of pls) { const d = Math.hypot(p.x - m.x, p.y - m.y); if (d < 30 * TS) { ax += (m.x - p.x) / (d || 1); ay += (m.y - p.y) / (d || 1); } }
          const a = Math.hypot(ax, ay) > 0.01 ? Math.atan2(ay, ax) + (rnd() - 0.5) * 1.2 : rnd() * Math.PI * 2, D = (8 + rnd() * 14) * TS; m.pg = [Math.max(3 * TS, Math.min((w.W - 3) * TS, m.x + Math.cos(a) * D)), Math.max(3 * TS, Math.min((w.H - 3) * TS, m.y + Math.sin(a) * D * 0.5))]; m.path = null; }
        const q = pathTo(m.pg[0], m.pg[1], 3); if (q) { tx = q[0]; ty = q[1]; sp = gv * 0.5; }
      }
      if (np) {
        if (canWarp && nd > 40 * TS && !monInView(pls, m.x, m.y)) { const L = Math.min(W, nd - 30 * TS), c = []; for (let k = 0; k < 10; k++) { const a = Math.atan2(np.y - m.y, np.x - m.x) + (rnd() - 0.5) * 0.9; c.push([m.x + Math.cos(a) * L, m.y + Math.sin(a) * L]); } const q = pick(c, { unseen: true }); if (q) { warpTo(m, q[0], q[1]); return; } }
        m.goalT -= dt; if (!m.goal || m.goalT <= 0 || Math.hypot(m.goal[0] - m.x, m.goal[1] - m.y) < 20) { m.goalT = 3 + rnd() * 3; const k0 = Math.min(1, 30 * TS / (nd || 1)); m.pg = [m.x + (np.x - m.x) * k0 + (rnd() - 0.5) * 16 * TS, m.y + (np.y - m.y) * k0 + (rnd() - 0.5) * 8 * TS]; m.path = null; }
        const q = m.pg ? pathTo(m.pg[0], m.pg[1], 3) : null; if (q) { tx = q[0]; ty = q[1]; sp = nd > cfg.gr * TS ? gv : gv * 0.6; }
      }
    }
    let ax = 0, ay = 0; for (const o of st.m) { if (o === m || o.k !== MON_KG) continue; const dx = m.x - o.x, dy = m.y - o.y, d = Math.hypot(dx, dy); if (d < 5 * TS && d > 0.1) { const f = (1 - d / (5 * TS)) * gv; ax += dx / d * f; ay += dy / d * f; } }   /* (they keep apart) */
    if (tx !== null) monSteer(m, tx + (m.s === 2 ? 0 : ax * 0.4), ty + (m.s === 2 ? 0 : ay * 0.4), sp, dt, acc);
    else monSteer(m, m.x + Math.cos(st.t * 0.45 + m.id) * 1.5 * TS + ax * 0.4, m.y + Math.sin(st.t * 0.6 + m.id * 1.7) * 0.8 * TS + ay * 0.4, gv * 0.18, dt, 200);   /* (v309, later: with nowhere to go it drifts lazily about, never hanging dead still) */
    if ((m.s === 7 || m.s === 3) && tgt) { if (Math.abs(tgt.x - m.x) > 0.5 * TS) m.f = tgt.x < m.x ? -1 : 1; }   /* (waiting by the light, or hiding: it watches her) */
    else if (Math.abs(m.vx) > 35) m.f = m.vx < 0 ? -1 : 1; else if (tgt && Math.abs(tgt.x - m.x) > 0.5 * TS) m.f = tgt.x < m.x ? -1 : 1;   /* (v309, later: it turns round only when it really goes the other way: no flicking from side to side) */
    ghostMove(w, m, dt, zones, cfg);
  }
  /* (v309, later) a serpent swims the way a snake swims: never slowing to a stop, its way weaving from side to side, round and round a point it has got to
     rather than sitting on it. direct: straight at somebody (a lunge, or the last few blocks), no weaving. Without a point, it wanders on the way it heads */
  const SERP_VMIN = 0.32, SERP_G = 1500;   /* (how near somebody out of the water may be for it to leap at them: the owner's sj, blocks from its head) */
  function serpLeap(w, m, dt) {   /* (v309, later) a serpent out of the water after somebody near it: it flies at them and falls back in; landing on the ground, it slithers back to where it came out */
    const free = (x, y) => { const t = tile(w, Math.floor(x / TS), Math.floor(y / TS)); return t === 0 || t === 5; }; m.lt += dt; m.s = 2; m.in = 0;
    if (m.lv === 1) {
      m.vy += SERP_G * dt; const n = Math.max(1, Math.ceil(Math.hypot(m.vx, m.vy) * dt / 8));
      let land = false; for (let k = 0; k < n; k++) { const nx = m.x + m.vx * dt / n, ny = m.y + m.vy * dt / n; if (free(nx, ny)) { m.x = nx; m.y = ny; } else if (free(m.x, ny)) { m.y = ny; m.vx *= -0.3; } else if (free(nx, m.y)) { m.x = nx; if (m.vy > 0) land = true; m.vy = 0; m.vx *= 0.7; } else { if (m.vy > 0) land = true; m.vx = 0; m.vy = 0; break; } }
      if (Math.abs(m.vx) > 25) m.f = m.vx < 0 ? -1 : 1;
      if (tile(w, Math.floor(m.x / TS), Math.floor(m.y / TS)) === 5 && m.lt > 0.2 && m.vy > 0) { m.lv = 0; m.spr = 0; m.path = null; return; }   /* (back in the water: on it swims) */
      m.gT = land ? (m.gT || 0) + dt : 0; if (m.gT > 0.25 || m.lt > 2.2) { m.lv = 2; m.lt = 0; m.gT = 0; m.sx0 = m.x; m.sy0 = m.y; }   /* (come down on the ground, or out too long) */
    } else { const u = Math.min(1, m.lt / 0.7); m.x = m.sx0 + (m.lx - m.sx0) * u; m.y = m.sy0 + (m.ly - m.sy0) * u; m.vx = (m.lx - m.sx0) / 0.7; m.vy = (m.ly - m.sy0) / 0.7; if (u >= 1) { m.lv = 0; m.vx *= 0.3; m.vy *= 0.3; m.path = null; } }
  }
  function serpSwim(m, st, tx, ty, sp, dt, acc, vmin, direct) {
    let ux, uy, d = 1e9;
    if (tx === null) { m.hd += Math.sin(st.t * 0.37 + m.id * 2.1) * 0.9 * dt; ux = Math.cos(m.hd); uy = Math.sin(m.hd) * 0.45; sp = vmin * 1.25; }
    else { const dx = tx - m.x, dy = ty - m.y; d = Math.hypot(dx, dy) || 1; ux = dx / d; uy = dy / d; }
    if (!direct) {
      if (d < 1.4 * TS) { const o = m.orb, px = -uy * o, py = ux * o; ux = px * 0.9 + ux * 0.1; uy = py * 0.9 + uy * 0.1; }   /* (there: round it) */
      const wv = 0.42 * Math.sin(st.t * 1.6 + m.id * 1.3), c = Math.cos(wv), sn = Math.sin(wv), rx = ux * c - uy * sn, ry = ux * sn + uy * c, L = Math.hypot(rx, ry) || 1; ux = rx / L; uy = ry / L;   /* (weaving) */
    }
    if (tx !== null) m.hd = Math.atan2(uy, ux);
    const v = Math.max(sp, vmin), a = acc * dt; m.vx += Math.max(-a, Math.min(a, ux * v - m.vx)); m.vy += Math.max(-a, Math.min(a, uy * v - m.vy));
  }
  function serpStep(w, st, m, pls, byId, chaserOf, zones, G, cfg, dt, rnd, sv, sl, sdash) {
    const h = MON_SH, vmin = sv * SERP_VMIN; m.in = 0;
    if (m.lv) { serpLeap(w, m, dt); return; }   /* (out of the water in a leap) */
    if (tile(w, Math.floor(m.x / TS), Math.floor(m.y / TS)) !== 5) { m.out = true; m.a = 0; return; }   /* (its water filled in or drained by somebody's building: it is gone) */
    const go = () => { const ox = m.x, oy = m.y, vx0 = m.vx, vy0 = m.vy, ex = Math.hypot(m.vx, m.vy) * dt; monMove(w, m, dt, true, zones, G, h); if (Math.abs(m.vx) > 25) m.f = m.vx < 0 ? -1 : 1;
      if (ex > 2 && Math.hypot(m.x - ox, m.y - oy) < ex * 0.3) m.stk += dt; else m.stk = Math.max(0, m.stk - dt * 2);
      if (m.stk > 0.3) { m.stk = 0; m.hd = Math.atan2(-vy0, -vx0) + (rnd() - 0.5) * 1.6; m.orb = -m.orb; m.turnT = 0.7 + rnd() * 0.5; m.path = null; m.pathT = 0; m.goal = null; m.goalT = 0; } };   /* (stuck against something: it turns away and swims on) */
    if (m.s === 10 || m.s === 11) {   /* (v318) through a black hole: in (its head stays in it while its body swims in after it), then out of the other, swimming on */
      m.pt = (m.pt || 0) + dt; if (m.s === 10) { m.vx = m.vy = 0; if (m.pt < SERP_PORT) return; const q = m.pq; m.pq = null; m.pt = 0; if (!q) { m.s = 0; return; }
          let fr = 1e18; for (const p of pls) fr = Math.min(fr, Math.hypot(p.x - q[0], p.y - q[1]));
          if (cfg.rm && fr > ROAM_OFF && st.dm && st.hz && st.hz.has(m.hz)) { st.dm.push({ k: m.k, hz: m.hz }); m.out = true; m.a = 0; m.s = 0; return; }   /* (out where nobody is near: it sleeps there with its group) */
          m.x = q[0]; m.y = q[1]; m.s = 11; m.hd = rnd() * Math.PI * 2; m.home = 0; return; }
      serpSwim(m, st, null, null, vmin, dt, 900, vmin, false); go(); if (m.pt >= SERP_PORT) m.s = 0; return; }
    if (!m.out && m.a < 1) { serpSwim(m, st, null, null, vmin, dt, 600, vmin * 0.6, false); go(); return; }   /* (still coming into being, out of everybody's sight: already swimming, slowly) */
    MON_LL = null; if (MON_SL && monLitDepth(w, m.x, m.y) > 0) {   /* (v309: the light came to it: it swims out of it, the way the light is weakest) */
      let bx = m.x, by = m.y, bd = 1e9; for (let k = 0; k < 12; k++) { const a = k / 12 * Math.PI * 2, x = m.x + Math.cos(a) * 2 * TS, y = m.y + Math.sin(a) * 2 * TS; if (monHit(w, x, y, h, true, [], null)) continue; const d = monLitDepth(w, x, y); if (d < bd) { bd = d; bx = x; by = y; } }
      m.path = null; m.s = 0; monSteer(m, bx, by, sv, dt, 2400); monMove(w, m, dt, true, [], G, h); if (Math.abs(m.vx) > 8) m.f = m.vx < 0 ? -1 : 1; return; }
    if (MON_SL) MON_LL = monLights(w, m.x - 1000, m.y - 760, m.x + 1000, m.y + 760);
    { let zi = null, zd = 1e18; for (const z of zones) { if (z.gone || !(z.r > 0)) continue; const d = Math.hypot(m.x - z.cx, m.y - z.cy); if (d < z.r + h + MON_KEEP && d - z.r < zd) { zd = d - z.r; zi = z; } }
      if (zi) { const d = Math.hypot(m.x - zi.cx, m.y - zi.cy) || 1; m.path = null; monSteer(m, m.x + (m.x - zi.cx) / d * 3 * TS, m.y + (m.y - zi.cy) / d * 3 * TS, sv, dt, 2000); monMove(w, m, dt, true, [], G, h); return; } }   /* (inside where they keep away from (somebody put a base down by it): it goes straight out) */
    m.turnT = Math.max(0, m.turnT - dt);
    let tx = null, ty = null, sp = sv * 0.45, acc = 1400, direct = false; const D = monDeadly(cfg), dk = D.k, sbR = cfg.sb * D.lungeAt * TS, ch = chaserOf.get(m.id), tgt = ch ? byId.get(ch.p) : null;
    const pathTo = (gx, gy, every, tag) => { m.pathT -= dt; if ((m.pathT <= 0 || !m.path || !m.path.length || m.ptag !== tag) && st.bfs < MON_BFS) { st.bfs++; m.pathT = every; m.ptag = tag; const r = monPath(w, m, true, gx, gy, zones, G, h); m.path = r ? r.path : null; m.pok = r ? r.ok : false; m.pend = r ? r.end : null; } return monFollow(w, m, true, zones, G, h); };   /* (tag: what the way is to; a way to somewhere else is looked for again) */
    let hunting = false;
    if (m.out) {
      m.s = 4; m.path = null; let np = null, nd = 1e18; for (const p of pls) { const d = Math.hypot(p.x - m.x, p.y - m.y); if (d < nd) { nd = d; np = p; } }
      if (np) { tx = m.x + (m.x - np.x) / (nd || 1) * 4 * TS; ty = m.y + (m.y - np.y) / (nd || 1) * 2 * TS; sp = sv; }
    } else if (tgt) {
      const d = Math.hypot(tgt.x - m.x, tgt.y - m.y), los = d < 16 * TS && monLos(w, m.x, m.y, tgt.x, tgt.y, true);
      if (cfg.sj > 0 && !tgt.wet && !tgt.wlit && !tgt.dead && m.cd <= 0 && m.a >= 0.9 && d < cfg.sj * TS) {   /* (v309, later: somebody out of the water but near it: it leaps out at them, if nothing but air and water is between) */
        let clear = false, vx = 0, vy = 0; for (const T of [0.35, 0.45, 0.55, 0.7]) { const px = tgt.x + (tgt.vx || 0) * T * 0.6, py = tgt.y + (tgt.vy || 0) * T * 0.3; vx = (px - m.x) / T; vy = (py - m.y) / T - 0.5 * SERP_G * T; clear = true;
          for (let j = 1; j <= 14 && clear; j++) { const u = T * j / 14 * 0.92, x = m.x + vx * u, y = m.y + vy * u + 0.5 * SERP_G * u * u, t = tile(w, Math.floor(x / TS), Math.floor(y / TS)); if (t !== 0 && t !== 5) clear = false; } if (clear) break; }   /* (an arc through the air, as low as gets over what is in the way: nothing but air and water on it) */
        if (clear) { m.vx = vx; m.vy = vy; m.lv = 1; m.lt = 0; m.lx = m.x; m.ly = m.y; m.cd = D.lunge + 1.5; m.s = 2; m.path = null; m.f = vx < 0 ? -1 : 1; return; } }
      m.rchk = (m.rchk || 0) - dt; let q0 = null, reach = false;
      if (m.bait <= 0 && (m.s < 8 || m.rchk <= 0 || m.fk === 1)) { q0 = pathTo(tgt.x, tgt.y, 0.4, 't'); reach = tgt.wet && !tgt.wlit && m.pok && m.ptag === 't'; if (!reach) m.rchk = 1; }   /* (hunting: the way to them all the time; waiting: looked at again every second) */
      if (!tgt.wlit && (reach || (los && d < sbR))) {   /* in the water with it: it hunts. Often it first turns and swims off as if it had lost interest, then comes back at a dash; near, it lunges (never into the light) */
        hunting = true; m.pat = 0; m.bait = 0; st.sw.delete(tgt.id);
        if (!m.hn) { m.hn = true; m.fk = rnd() < cfg.sf / 100 * (1.4 - 0.6 * dk) ? 0 : 2; }   /* (a new hunt: a feint, as often as the owner set (sf), at the deadliest a little less often) */
        if (m.fk === 0 && d > 6 * TS && d < 15 * TS && m.spr <= 0) { m.fk = 1; m.fT = (0.8 + rnd() * 0.7) * (1.3 - 0.5 * dk); m.fa = Math.atan2(m.y - tgt.y, m.x - tgt.x) + (rnd() < 0.5 ? -1 : 1) * (1.2 + rnd() * 0.5); }   /* (it swims on past her, as if it had not seen her) */
        if (m.fk === 1) { m.fT -= dt; if (m.fT <= 0 || d < 3.5 * TS) { m.fk = 2; m.dash = 1.2; m.dcd = D.dash; } }   /* (the feint is over (or she came too near): back at her, at a dash) */
        if (m.fk === 1) { m.s = 9; tx = m.x + Math.cos(m.fa) * 5 * TS; ty = m.y + Math.abs(Math.sin(m.fa)) * 2.5 * TS; sp = sv * 0.85; acc = 1800; }
        else {
          if (m.spr <= 0 && m.cd <= 0 && d < sbR && los) { m.spr = 0.45; m.cd = D.lunge; }
          if (m.spr <= 0 && m.dash <= 0 && m.dcd <= 0 && d > 12 * TS) { m.dash = 1.1; m.dcd = D.dash; }   /* (deadlier: lunges and dashes come round sooner) */
          m.s = m.spr > 0 ? 2 : 1; sp = m.spr > 0 ? sl : m.dash > 0 ? sdash : sv; acc = m.spr > 0 ? 9000 : 2400;
          m.cutT -= dt; if (m.cutT <= 0) { m.cutT = 2; m.cutOn = rnd() < Math.min(1, cfg.sc / 100 * (0.2 + 1.2 * dk)); }   /* (sc: how often it cuts a swimmer off, as ghosts do: by how deadly too) */
          const spd = Math.hypot(tgt.vx || 0, tgt.vy || 0), away = spd > 120 && ((tgt.x - m.x) * tgt.vx + (tgt.y - m.y) * tgt.vy) > 0; let qc = null;
          if (m.cutOn && away && d > 4 * TS && m.spr <= 0) { const L = Math.max(0.3, Math.min(1.6, d / Math.max(1, sp))), lx = tgt.x + tgt.vx * L, ly = tgt.y + tgt.vy * L; if (tile(w, Math.floor(lx / TS), Math.floor(ly / TS)) === 5 && monLos(w, m.x, m.y, lx, ly, true)) qc = [lx, ly]; }   /* (swimming off from it: it heads for where she is going, not where she is) */
          const q = los && d < 3 * TS ? [tgt.x, tgt.y] : qc || q0; if (q) { tx = q[0]; ty = q[1]; } else if (los) { tx = tgt.x; ty = tgt.y; } direct = m.spr > 0 || (los && d < 3 * TS);
        }
      } else {   /* out of its reach (on the shore, or behind a wall): it keeps swimming about as near as it can get, swims off now and then as if gone, and comes back */
        m.s = 8; m.pat += dt; m.baitT -= dt; if (m.pend && m.ptag === 't') m.lp = m.pend; const sw = (st.sw.get(tgt.id) || 0) + (ch && ch.r === 0 ? dt : 0); st.sw.set(tgt.id, sw);   /* (their patience: counted once for all of them, by the first) */
        if (m.bait > 0) { m.bait -= dt; m.s = 9; if (!m.bg) { const a = rnd() * Math.PI * 2; m.bg = [m.x + Math.cos(a) * 16 * TS, m.y + (2 + Math.abs(Math.sin(a)) * 6) * TS]; m.path = null; } const q = pathTo(m.bg[0], m.bg[1], 1.5, 'b'); if (q) { tx = q[0]; ty = q[1]; sp = sv * 0.8; } if (m.bait <= 0) { m.bg = null; m.path = null; } }
        else if (m.baitT <= 0) { if (rnd() * 100 < cfg.sf) m.bait = 3 + rnd() * 3; m.baitT = 10 + rnd() * 8; }
        else if (tgt.wlit && MON_SL && cfg.sy && (m.rg !== null || (m.lrT || 0) <= 0)) {   /* (v317, the owner: they circle the light in the water just past it, watching; now and then one swims off to draw you out (the bait above)) */
          m.lrT = (m.lrT || 0) - dt; if (m.lrT <= 0) { m.lrT = 0.5; const stp = sv * 0.4 * 0.5 / ((m.rg ? m.rg[2] : 10) * TS); let a = m.ang + stp * m.orb, r = serpRing(w, tgt, a, zones, G);   /* (round at an easy swim, whatever the size of the light) */
            if (!r) { m.orb = -m.orb; for (let k = 0; k <= 12 && !r; k++) { a = m.ang + m.orb * (stp + k * 0.35); r = serpRing(w, tgt, a, zones, G); } }   /* (its water ends that way: back round the other way) */
            if (r) m.ang = a; m.rg = r; if (!r) m.lrT = 2; }   /* (no water round the light: as before, a while) */
          if (m.rg) { const q = pathTo(m.rg[0], m.rg[1], 1, 'r'); if (q) { tx = q[0]; ty = q[1]; sp = sv * 0.6; } } }
        else if (m.lp && cfg.sj > 0 && !tgt.wlit && Math.hypot(m.lp[0] - tgt.x, m.lp[1] - tgt.y) < (cfg.sj - 0.5) * TS) { const q = pathTo(m.lp[0], m.lp[1], 0.6, 'l'); if (q) { tx = q[0]; ty = q[1]; sp = sv * 0.9; } }   /* (she is near enough to the water to leap at: it comes as near as it can) */
        else if (m.lp) { const gx = m.lp[0] + Math.sin(st.t * 0.6 * m.orb + m.id) * 6 * TS, gy = m.lp[1] + 2 * TS + Math.cos(st.t * 0.9 + m.id) * TS, q = pathTo(gx, gy, 1, 'l'); if (q) { tx = q[0]; ty = q[1]; sp = sv * 0.55; } }
        if (m.lp && Math.hypot(m.lp[0] - tgt.x, m.lp[1] - tgt.y) > 14 * TS && m.pat > 6 && cfg.rm) { roamLetGo(w, st, m, tgt, pls, cfg, rnd); m.pat = 0; }   /* (v318, roaming: nowhere near them in its water: it lets them go) */
        else if (m.lp && Math.hypot(m.lp[0] - tgt.x, m.lp[1] - tgt.y) > 14 * TS && m.pat > 6) { m.no.set(tgt.id, st.t + 30); m.tgt = undefined; st.chase.delete(MON_KS + ':' + tgt.id); m.pat = 0; }   /* (nowhere near them in its water: not one to wait for) */
        if (sw > cfg.sp) { for (const o of st.m) if (o.k === MON_KS && (o.tgt === tgt.id || o.want === tgt)) { if (cfg.rm) { roamLetGo(w, st, o, tgt, pls, cfg, rnd); continue; } o.no.set(tgt.id, st.t + 60); o.tgt = undefined; o.pat = 0; o.bait = 0; } st.chase.delete(MON_KS + ':' + tgt.id); st.sw.delete(tgt.id); }   /* (their patience ran out: they leave you be for a minute) */
      }
    } else if (m.want) {   /* another has this player: it keeps back, circling eight to thirteen blocks off, below them in its water */
      m.s = 3; const p = m.want, d = Math.hypot(p.x - m.x, p.y - m.y);
      if (d < 8 * TS) { tx = m.x + (m.x - p.x) / (d || 1) * 3 * TS; ty = m.y + (m.y - p.y) / (d || 1) * 3 * TS; sp = sv * 0.6; m.path = null; }
      else { m.ang += dt * 0.3 * m.orb; const gx = p.x + Math.cos(m.ang) * 11 * TS, gy = p.y + (2 + Math.abs(Math.sin(m.ang)) * 4) * TS, q = pathTo(gx, gy, 1.2, 'k'); if (q) { tx = q[0]; ty = q[1]; } sp = sv * 0.5; }
    } else if (cfg.rm && m.ax !== undefined) {   /* (v317, v318) roaming: about its area of water, a stretch at a time; to its area after letting somebody go: swimming, or when it is far (or across land) through a black hole */
      m.s = 0; const hd = Math.hypot(m.x - m.ax, m.y - m.ay); if (hd < m.ar * 0.8) m.home = 0; m.goalT -= dt;
      if (m.home && hd > m.ar + 25 * TS && serpPortal(w, m, pls, rnd)) return;
      if ((!m.goal || m.goalT <= 0 || Math.hypot(m.goal[0] - m.x, m.goal[1] - m.y) < 1.5 * TS) && st.bfs < MON_BFS) { m.goalT = 2.5 + rnd() * 4; m.goal = null; m.path = null;
        if (hd > m.ar) { st.bfs++; const r = monPath(w, m, true, m.ax, m.ay, zones, G, h); if (r && r.ok && r.path.length > 2) { m.path = r.path; m.goal = r.path[r.path.length - 1]; } else if (m.home && serpPortal(w, m, pls, rnd)) return; else if (r && r.path.length > 2) { m.path = r.path; m.goal = r.path[r.path.length - 1]; } }
        for (let k = 0; k < 10 && !m.goal; k++) { const out = hd > m.ar, cx = Math.round((out ? m.ax : m.x) / TS) - 1 + Math.round((rnd() - 0.5) * 16), cy = Math.round((out ? m.ay : m.y) / TS) - 1 + Math.round((rnd() - 0.5) * 10);
          if (k < 7 && Math.hypot((cx + 1) * TS - m.ax, (cy + 1) * TS - m.ay) > m.ar) continue; if (monCellFree(w, cx, cy, true, zones, G, h)) m.goal = [(cx + 1) * TS, (cy + 1) * TS]; } }
      const q = m.path && m.path.length ? monFollow(w, m, true, zones, G, h) : m.goal; if (q) { tx = q[0]; ty = q[1]; sp = m.home ? sv * 0.75 : sv * 0.45; }
    } else {   /* prowling its water: toward where somebody near the water is, a stretch at a time; with nobody, wandering this way or that */
      m.s = 0; let own = null, bd = 1e18; for (const p of pls) { if (p.dead || p.safe || p.calm || m.no.has(p.id) || !p.nw) continue; const d = Math.hypot(p.x - m.x, p.y - m.y); if (d < bd) { bd = d; own = p; } }
      { m.goalT -= dt;
        if ((!m.goal || m.goalT <= 0 || Math.hypot(m.goal[0] - m.x, m.goal[1] - m.y) < 1.5 * TS) && st.bfs < MON_BFS) { m.goalT = 2.5 + rnd() * 3; m.goal = null; m.path = null;
          if (own) { st.bfs++; const dd = bd || 1, k0 = Math.min(1, 40 * TS / dd), gx = m.x + (own.x - m.x) * k0 + (rnd() - 0.5) * 16 * TS, gy = m.y + (own.y - m.y) * k0 + (rnd() - 0.5) * 6 * TS, r = monPath(w, m, true, gx, gy, zones, G, h); if (r && r.path.length > 2) { m.path = r.path; m.goal = r.path[r.path.length - 1]; } }
          for (let k = 0; k < 10 && !m.goal; k++) { const cx = Math.round(m.x / TS) - 1 + Math.round((rnd() - 0.5) * 16), cy = Math.round(m.y / TS) - 1 + Math.round((rnd() - 0.5) * 10); if (monCellFree(w, cx, cy, true, zones, G, h)) m.goal = [(cx + 1) * TS, (cy + 1) * TS]; } }
        const q = m.path && m.path.length ? monFollow(w, m, true, zones, G, h) : m.goal; if (q) { tx = q[0]; ty = q[1]; if (own && bd > cfg.sr * TS) sp = sv; } }
    }
    if (!hunting) { m.hn = false; if (m.fk === 1) m.fk = 0; }
    if (m.turnT > 0 && m.s !== 2) { tx = null; ty = null; }   /* (just turned away from something it ran into: it swims on that way a moment) */
    let ax = 0, ay = 0; for (const o of st.m) { if (o === m || o.k !== MON_KS) continue; const dx = m.x - o.x, dy = m.y - o.y, d = Math.hypot(dx, dy); if (d < 7 * TS && d > 0.1) { const f = (1 - d / (7 * TS)) * sv * 0.4; ax += dx / d * f; ay += dy / d * f; } }   /* (they keep apart) */
    serpSwim(m, st, tx === null ? null : tx + (direct ? 0 : ax * 0.4), ty === null ? null : ty + (direct ? 0 : ay * 0.4), sp, dt, acc, vmin, direct);
    if (tx === null) { m.vx += ax * dt; m.vy += ay * dt; }
    go();
  }
  /* what a player is told: every monster within reach of their screen, as [id, kind (0 ghost, 1 serpent), x, y, state, how solid (0 to 100), facing, inside
     something (1: a ghost inside the ground)]. States: 0 prowling, 1 chasing, 2 a ghost's rush or a serpent's lunge, 3 keeping back (a ghost lurking), 4 leaving,
     5 a ghost warping out, 6 warping in, 7 a ghost waiting by the light, 8 a serpent waiting near somebody it cannot reach, 9 a serpent swimming off as if gone,
     10 a serpent going into a black hole (its head in it, where it is), 11 a serpent coming out of one (v318; an older game draws these two as a serpent like any other) */
  function monSnap(st, x, y, rx, ry) { const out = []; for (const m of st.m) { if (Math.abs(m.x - x) > rx || Math.abs(m.y - y) > ry) continue; out.push([m.id, m.k, Math.round(m.x), Math.round(m.y), m.s, Math.round(m.a * 100), m.f, m.in ? 1 : 0]); } return out; }
  function monGrab(st, id) { const m = st.m.find(q => q.id === id); if (m && m.k === MON_KS) { m.cd = 3; m.spr = 0; m.rest = 3; m.path = null; } }   /* (a serpent got somebody: it rests a moment) */
  const api = { monSafe, monSeen, monCfg, monNight, monSea, monSeaNear, monNew, monStep, monSnap, monGrab, MON_KILL_G, MON_KILL_S, MON_WHEN, MON_GH, MON_SH, MON_KG, MON_KS, MON_SEE_X, MON_SEE_Y, MON_MAX, MON_NEAR, MON_VIEW_X, MON_VIEW_Y, MON_KEEP, monDeadly, monReach, LIT_K, monAdd, monLitAt, monLitDepth, monLights, lampCell, g0Of, homesCell, homesRaw, thGrid, ghostPath, monInView, monSees, DC, dcOk, dcHang, dcFire, dcBig, DC_MAX, dcStand, dcFit, dcFam, dcNeed, dcRoomOk, dcThere, DC_TREE_H, DC_KELP_H, DC_GIANT_MIN, dcInGame, addDeco, delDeco, dcGroundGone, builtRecOf, znOf, znSet, zmap, baseR, _burn: burnZone, dayOf, dayHour, hourPhase, splitOf, splitPhase, dayPhaseOf, SPLIT_REAL, DAY_ST, DAY_STS, stOf, mapPhase, splitAt, limOf, mapLenOf, icName, ACH_DO, POW_IDS, NEVER_MS, DEN_DEF, DEN_LIM, denOf, denPlain, powSecs, holMyOf, holAll, HOL_MY_MAX, spotUp, spotInfo, spotT, spotThere, patchOf, PATCH_W: PW, PATCH_H: PH, DIG_C, DIG_G, inGames, ownOn, ownPow, backMs, digKind, jackHow, POW_MIX, pmOf, pmObj, powKinds, powPick, jkOf, jackWorth, KINDS_MAX, ITEM_KIND, DEF_OFF, itemOff, kindOff, HOLS, HOL_DEF, holDay, holSet, holWindow, holNow, dayNo, CHUTE_T, CHUTE_FALL, nameClean, digPiece, gateRec, elvBox, ROPE_MAX, VERSION: 318, COMPAT: 316 /* (v314) a game and a server with the same COMPAT play together, whatever their versions. Set it to the new version's number when a version changes these rules or the messages between the game and the server, so the older cannot play with the newer: players then wait (the server sends them out, barred 'ver') until both match; owners and devs go in anyway */, elvBusy, elvCarry, ELV_MAX, ELV_V, ELV_A, elvTripT, elvRide, elvOk, addElv, elvAt, elvBody, elvQ, elvLow, elvPress, elvThings, elvBtnHeld, elvSet, elvRun, elvBtnAt, elvTile, elvArea, objSpring, elvSides, elvBtnOk, elvBtnEnd, elvBtnsOf, ELV_W, ELV_TH, ELV_WAIT, ELV_RUN, jackFountain, JF_G, JF_HOVER, mgSig, MGF_G, MGF_HOVER, mgBoardR, MG_NEED, mgLockOf, MG_LOCK, MGB_H, gameAt, inGame, tgtAt, shieldAt, MG, gamesOf, mgNew, mgStep, mgSnap, mgHome, MGK, MGSZ, mgRect, liveGames, setGames, mgFits, mgWhy, mgNearest, mgParts, mgObjs, shieldAt, mgSolidOn, recInGames, mgKey, springKick, setPad, wakeAround, restAll, SUPER_BOUNCE, gateH, gateBtn, gateOkH, addBuiltGate, _sup: (w, d) => hasSupport(w, d, (x0, y0, x1, y1) => w.dyn.filter(o => !(o.burn > 0) && o.x + 80 > x0 && o.x - 80 < x1 && o.y + 80 > y0 && o.y - 80 < y1)), OOB, POFF, BOOK_K, bkey, bookAdd, bookDel, bookReader, bookClean, piiCheck, PII_WHY, nameReserved, addPwr, baseGround, baseClear, burnZone, addBase, baseOk, BASE_R, btnPop, doorShut, miscClash, addCancel, zoneP, zoneT, portalSpotOk, coordDel, delCancel, normBuild, buildHash, gadgetTile, botMake, botSpawn, botStep, botName, botLook, botSocial, askKind, botCtx, BTN_T, outOfBall, ballOff, inSolidAt: (w, x, y, e) => boxHits(w, x, y, e - 1, e - 1), restsOn, maxPen, ballPen, seeOut, addRope, ropeOk, ropeHeld, ropeLoose, thingHeld, ropeAt, ropeBody, ropeQ, nearZone, noBuild, plankCross, applyDel, PLAYER_WT, liftOut, bodyOverlaps, addPortal, padAt, addPad, PAD_V, TS, R, GRAV, propDims, addProp, spotFree, tile, MAXV, BOOST_T, BOOST_V, makeWorld, newBody, step, stepDyn, stepSwitches, setDoorTiles, killYAt, collideDyn, seeBody, hash32, doorBlocked, FALL_WARN, FALL_DIE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BallPhysics = api;
})(typeof window !== 'undefined' ? window : globalThis);
