// v223, in the shared world for real (server + two browsers): the tall gate with a red button, a fast roll through a plate gate, the super ground spring,
// both ends of a portal counting as built things, and coins staying taken (for the other player, after a reload, after the server restarts). Screenshots in tests/shots/.
// Run: node tests/gates.js   (it starts and restarts its own test server with serve.sh)
const { chromium } = require('playwright'); const { execSync } = require('child_process'); const http = require('http'); const fs = require('fs'); const sleep = ms => new Promise(r => setTimeout(r, ms));
const SH = __dirname + '/shots'; const start = keep => execSync('bash ' + __dirname + '/serve.sh', { env: { ...process.env, EXTRA: 'TEST_HOOKS=1', KEEP: keep ? '1' : '', LOSE: '' }, stdio: 'ignore' });
const get = u => new Promise((res, rej) => http.get('http://localhost:3111' + u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
const TS = 40, R = 14;
(async () => {
  fs.mkdirSync(SH, { recursive: true });
  start(false); await sleep(1000);
  const b = await chromium.launch(); const errs = [];
  const mkp = async (name) => { const c = await b.newContext({ viewport: { width: 1100, height: 700 } });
    await c.addInitScript(n => { if (sessionStorage.getItem('i')) return; sessionStorage.setItem('i', 1); localStorage.setItem('ballrun4', JSON.stringify({ intro: false, ntAsked: true, botAsk: false, mp: true, name: n, musicOn: false, low: false })); localStorage.setItem('ballrun4_age18', '1'); localStorage.setItem('ballrun4_wallet', JSON.stringify({ c: 900000, g: 90000 })); localStorage.setItem('ballrun4_nocap', '1'); }, name);
    const p = await c.newPage(); p.on('pageerror', e => errs.push(name + ': ' + e.message)); p.on('dialog', d => d.dismiss().catch(() => {})); await p.goto('http://localhost:3111/?test=1'); await p.waitForTimeout(1800); return p; };
  const A = await mkp('Ann'), B = await mkp('Bob');
  const play = async p => { await p.click('#homePlay'); await sleep(3500); };
  await play(A); await play(B);
  const spot = await A.evaluate(() => { const S = window.__d.S, w = S.world, W = w.W;
    for (let ty = 30; ty < w.H - 10; ty++) for (let tx = 10; tx < w.W - 90; tx++) { let ok = true;
      for (let k = -4; k <= 76 && ok; k++) { if (w.grid[(ty + 1) * W + tx + k] !== 1) ok = false; for (let r = -12; r <= 0 && ok; r++) if (w.grid[(ty + r) * W + tx + k] !== 0) ok = false; }
      if (ok && !w.dyn.some(o => Math.abs(o.x - (tx + 36) * 40) < 1900 && Math.abs(o.y - ty * 40) < 700) && !window.__d.P.zoneP(w, (tx + 36) * 40, ty * 40, 1900)) return { tx, ty }; } return null; });
  ok(!!spot, 'found a long open flat place ' + JSON.stringify(spot)); if (!spot) { await b.close(); return; }
  const G = (spot.ty + 1) * TS, X = spot.tx * TS, GR = spot.ty + 1;
  const goTo = (p, x, face) => p.evaluate(([x, y, f]) => { const S = window.__d.S; S.b.x = x; S.b.y = y; S.b.vx = S.b.vy = 0; if (f) { S.b.hdir = f; S.b.pdir = f; } }, [x, G - R, face || 0]);
  const sw = async () => (await get('/__t/sw')).find(r => !r.priv);
  const wal = p => p.evaluate(() => window.__d.wallet.c);
  const build = async (p, id, steps) => {   // steps: [[x, face], ...] one per stage; returns whether each stage could be placed
    await p.evaluate(id => window.__d.tBuy(id), id); await sleep(400); const out = [];
    for (const [x, f] of steps) { await goTo(p, x, f); await p.evaluate(f => { const g = window.__d.placing(); if (g) g.side = f; }, f); await sleep(450);
      const st = await p.evaluate(() => { const g = window.__d.placing(); return g ? { ok: g.ok, why: g.bwhy || (g.pb ? 'in the way' : g.pc ? 'built here' : g.sb ? 'start' : '') } : null; }); out.push(st);
      if (!st || !st.ok) { await p.evaluate(() => window.__d.cancelPlacing(true)); break; }
      await p.evaluate(() => window.__d.finishPlacing()); await sleep(500); }
    await sleep(900); return out;
  };

  /* ---------- 1. the tall gate with a red button ---------- */
  console.log('-- button gate');
  const w0 = await wal(A);
  let st = await build(A, 'gateB', [[X + 10.5 * TS, 1], [X + 8.5 * TS, -1]]);
  ok(st.length === 2 && st.every(s => s && s.ok), 'built a button gate: the gate, then its button ' + JSON.stringify(st));
  const gA = await A.evaluate(() => { const w = window.__d.S.world, d = w.doors[w.doors.length - 1], q = w.btns[w.btns.length - 1]; return { d: [d.uid >>> 0, d.x, d.y, d.h, d.open ? 1 : 0], q: [q.x, q.y] }; });
  ok(gA.d[3] === 7, 'it is a tall gate (7 tiles): ' + JSON.stringify(gA));
  ok(w0 - (await wal(A)) === 200, 'it cost 200 coins');
  let S0 = await sw(); const sd = S0.doors.find(d => d[0] === gA.d[0]), sb = S0.btns.find(q => q[0] === gA.q[0] && q[1] === gA.q[1]);
  ok(!!sd && sd[3] === 7 && !sd[4] && !!sb && !sb[2], 'the server has the same gate (shut) and its red button (up) ' + JSON.stringify([sd, sb]));
  const gB = await B.evaluate(([u, bx, by]) => { const w = window.__d.S.world, d = w.doors.find(e => (e.uid >>> 0) === u), q = w.btns.find(e => e.x === bx && e.y === by); return { d: d ? [d.x, d.y, d.h, d.open ? 1 : 0] : null, q: !!q }; }, [gA.d[0], gA.q[0], gA.q[1]]);
  ok(gB.d && gB.d[2] === 7 && !gB.d[3] && gB.q, 'Bob sees the same gate, shut, and its button ' + JSON.stringify(gB));
  // Ann rolls onto the button
  await A.evaluate(([x, y]) => { const S = window.__d.S; S.b.x = x; S.b.y = y; S.b.vx = S.b.vy = 0; }, [(gA.q[0] + 0.5) * TS, gA.q[1] * TS - R]); await sleep(1200);
  S0 = await sw(); const sd1 = S0.doors.find(d => d[0] === gA.d[0]), sb1 = S0.btns.find(q => q[0] === gA.q[0] && q[1] === gA.q[1]);
  const opA = await A.evaluate(u => window.__d.S.world.doors.find(e => (e.uid >>> 0) === u).open, gA.d[0]), opB = await B.evaluate(u => window.__d.S.world.doors.find(e => (e.uid >>> 0) === u).open, gA.d[0]);
  ok(sd1 && sd1[4] && sb1 && sb1[2] && sb1[3] > 55, 'pressing the button opens the gate on the server, for a minute ' + JSON.stringify([sd1, sb1]));
  ok(opA && opB, 'open on both screens (Ann ' + opA + ', Bob ' + opB + ')');
  await goTo(A, X + 4 * TS, 1); await sleep(3500);
  S0 = await sw(); const sd2 = S0.doors.find(d => d[0] === gA.d[0]), sb2 = S0.btns.find(q => q[0] === gA.q[0] && q[1] === gA.q[1]);
  ok(sd2 && sd2[4] && sb2[3] > 50 && sb2[3] < 58, 'still open after Ann rolled away, counting down ' + JSON.stringify(sb2));
  await goTo(A, (gA.d[1] - 4) * TS, 1); await sleep(700); await A.screenshot({ path: SH + '/button_gate.png' });
  // delete it: gone everywhere, and the coins come back
  const n1 = await A.evaluate(() => (window.__d.S.own || {}).gateB | 0); await A.evaluate(u => window.__d.delThing(['g', u]), gA.d[0]); await sleep(1800);
  S0 = await sw(); const sd3 = S0.doors.find(d => d[0] === gA.d[0]);
  const gB2 = await B.evaluate(u => { const d = window.__d.S.world.doors.find(e => (e.uid >>> 0) === u); return d ? !!d.gone : 'none'; }, gA.d[0]);
  ok((!sd3 || sd3[5]) && gB2 !== false, 'deleted: gone on the server and on Bob\'s screen ' + JSON.stringify([sd3, gB2]));
  const n2 = await A.evaluate(() => (window.__d.S.own || {}).gateB | 0); ok(n1 - n2 === 1, 'deleting it gives Ann that button gate back to build again (' + n1 + ' -> ' + n2 + ')');

  /* ---------- 2. a fast roll through a plate gate ---------- */
  console.log('-- fast roll through a plate gate');
  st = await build(A, 'gate', [[X + 26.5 * TS, 1], [X + 23.5 * TS, -1]]);
  ok(st.length === 2 && st.every(s => s && s.ok), 'built a plate gate ' + JSON.stringify(st));
  const pg = await A.evaluate(() => { const w = window.__d.S.world, d = w.doors[w.doors.length - 1], q = w.plates[w.plates.length - 1]; return { d: [d.uid >>> 0, d.x, d.y, d.h], q: [q.x, q.y, q.w] }; });
  console.log('  gate at column ' + (pg.d[1] - spot.tx) + ', plate at ' + (pg.q[0] - spot.tx) + ' (tiles from the left of the flat)');
  for (const run of [1, 2, 3]) {
    await goTo(A, pg.q[0] * TS - 200, 1); await sleep(2600);   // (the gate is shut again)
    const poll = []; let polling = true; (async () => { while (polling) { const s = await sw(); const d = s.doors.find(e => e[0] === pg.d[0]); poll.push([Date.now(), d ? d[4] : -1]); await sleep(30); } })();
    const rec = await A.evaluate(async ([u, gx, sp]) => { const S = window.__d.S, w = S.world, d = w.doors.find(e => (e.uid >>> 0) === u), out = [];
      return await new Promise(res => { const t0 = performance.now(); const f = () => { if (S.b.x < gx * 40 + 300) S.b.vx = Math.max(S.b.vx, sp); out.push([Date.now(), Math.round(S.b.x), d.open ? 1 : 0, Math.round((d.a || 0) * 100) / 100, Math.round(S.b.y)]); if (performance.now() - t0 < 2600) requestAnimationFrame(f); else res(out); }; requestAnimationFrame(f); }); }, [pg.d[0], pg.d[1], [520, 700, 900][run - 1]]);
    polling = false; await sleep(100);
    const gxm = (pg.d[1] + 0.5) * TS, ci = rec.findIndex(r => r[1] >= gxm), passed = ci >= 0;
    const at = passed ? rec[ci] : null, srvOpenNear = passed && poll.some(q => q[1] === 1 && q[0] > at[0] - 400 && q[0] < at[0] + 150);
    const shutLocalAtCross = passed && !at[2];
    console.log('  run ' + run + ' at ' + [520, 700, 900][run - 1] + ' px/s: ' + (passed ? 'went through; at the gate: open here ' + at[2] + ', bars up ' + at[3] + ', server open around then ' + srvOpenNear : 'stopped at x ' + rec[rec.length - 1][1]));
    ok(passed && !shutLocalAtCross && at[3] >= 0.5 && srvOpenNear, 'run ' + run + ': rolled over the plate and through the gate while it was open on this screen (bars up), and on the server');
    await sleep(2200); const s2 = await sw(); const d2 = s2.doors.find(e => e[0] === pg.d[0]);
    const lA = await A.evaluate(u => window.__d.S.world.doors.find(e => (e.uid >>> 0) === u).open, pg.d[0]), lB = await B.evaluate(u => window.__d.S.world.doors.find(e => (e.uid >>> 0) === u).open, pg.d[0]);
    ok(d2 && !d2[4] && !lA && !lB, 'run ' + run + ': it shuts again behind you, the same on the server and both screens');
  }
  // a closed gate stops you, however fast (nobody on the plate)
  await goTo(A, (pg.d[1] + 8) * TS, -1); await sleep(800);
  const stop = await A.evaluate(async ([u, gx]) => { const S = window.__d.S; return await new Promise(res => { const t0 = performance.now(); let minX = 1e9; const f = () => { if (S.b.x > gx * 40 - 100) S.b.vx = Math.min(S.b.vx, -900); minX = Math.min(minX, S.b.x); if (performance.now() - t0 < 1500) requestAnimationFrame(f); else res(Math.round(minX)); }; requestAnimationFrame(f); }); }, [pg.d[0], pg.d[1]]);
  ok(stop > (pg.d[1] + 1) * TS, 'rolling into the shut gate from the other side at 900 px/s: stopped by it (got to x ' + stop + ', the gate ends at ' + (pg.d[1] + 1) * TS + ')');

  /* ---------- 3. the super ground spring ---------- */
  console.log('-- super ground spring');
  const w2 = await wal(A);
  st = await build(A, 'bncS', [[X + 34.5 * TS, 1]]);
  ok(st.length === 1 && st[0] && st[0].ok, 'built a super ground spring ' + JSON.stringify(st));
  ok(w2 - (await wal(A)) === 200, 'it cost 200 coins');
  const sp = await A.evaluate(([gr, x0, x1]) => { const w = window.__d.S.world; for (const i of w.sspr) { const tx = i % w.W, ty = Math.floor(i / w.W); if (ty === gr && tx >= x0 && tx <= x1 && w.grid[i] === 6) return { i, tx, ty }; } return null; }, [GR, spot.tx + 30, spot.tx + 40]);
  ok(!!sp, 'it is set in the ground here ' + JSON.stringify(sp));
  S0 = await sw(); ok(sp && S0.sspr.includes(sp.i), 'the server has it as a super one');
  const spB = sp && await B.evaluate(i => { const w = window.__d.S.world; return w.grid[i] === 6 && w.sspr.has(i); }, sp.i);
  ok(spB, 'Bob has it as a super one too');
  st = await build(A, 'bnc', [[X + 38.5 * TS, 1]]);
  const np = await A.evaluate(([gr, x0]) => { const w = window.__d.S.world; for (let tx = x0; tx < x0 + 6; tx++) { const i = gr * w.W + tx; if (w.grid[i] === 6 && !w.sspr.has(i)) return { i, tx }; } return null; }, [GR, spot.tx + 38]);
  const bounce = async tx => { await A.evaluate(([x, y]) => { const S = window.__d.S; S.b.x = x; S.b.y = y; S.b.vx = 0; S.b.vy = 0; }, [(tx + 0.5) * TS, G - 120]);
    return await A.evaluate(async () => { const S = window.__d.S; return await new Promise(res => { const t0 = performance.now(); let minY = 1e9; const f = () => { S.b.vx = 0; minY = Math.min(minY, S.b.y); if (performance.now() - t0 < 2800) requestAnimationFrame(f); else res(minY); }; requestAnimationFrame(f); }); }); };
  if (sp && np) {
    const hs = (G - R - await bounce(sp.tx)) / TS, hn = (G - R - await bounce(np.tx)) / TS;
    console.log('  super ground spring threw Ann ' + hs.toFixed(1) + ' tiles up, the ordinary one ' + hn.toFixed(1));
    // the hourly public map can have a ceiling lower than 24 tiles over this spot: then the super one only has to reach it
    const room = await A.evaluate(([tx, gr]) => { const w = window.__d.S.world; let r = 1; while (gr - r > 0 && w.grid[(gr - r) * w.W + tx] === 0) r++; return r - 1; }, [sp.tx, GR]);
    const top = room < 25 ? room - 2 - 2 * R / TS : 21;
    ok(hs > top && hs < 27 && hn < 13, 'the super one throws you as high as the super spring (about 24 tiles' + (room < 25 ? ', or up to the ceiling ' + room + ' tiles up here' : '') + '), the ordinary one about 8');
  }
  await goTo(A, X + 31 * TS, 1); await sleep(800); await A.screenshot({ path: SH + '/ground_springs.png' });

  /* ---------- 4. both ends of a portal are built things ---------- */
  console.log('-- portals');
  st = await build(A, 'portal', [[X + 44.5 * TS, 1], [X + 52.5 * TS, 1]]);
  ok(st.length === 2 && st.every(s => s && s.ok), 'built a pair of portals ' + JSON.stringify(st));
  const pr = await A.evaluate(() => { const w = window.__d.S.world, p = w.portals[w.portals.length - 1]; return { a: [p.a.x, p.a.y], b: [p.b.x, p.b.y] }; });
  console.log('  ends at ' + JSON.stringify(pr));
  for (const [nm, end] of [['yellow', pr.a], ['blue', pr.b]]) {
    for (const id of ['box0', 'ball1', 'dirt', 'bnc', 'pad', 'see']) {
      await A.evaluate(id => window.__d.tBuy(id), id); await sleep(300); let blocked = null;
      let seenOn = 0, bad = null, seen = [];
      for (let dx = -4.5; dx <= 0.01; dx += 0.25) { await goTo(A, end[0] + dx * TS, 1); await A.evaluate(() => { const g = window.__d.placing(); if (g) { g.side = 1; g.dx = undefined; } }); await sleep(260);
        const g = await A.evaluate(() => { const g = window.__d.placing(); if (!g) return null; const x = g.it.kind !== undefined ? g.tx : g.it.misc === 'see' ? (g.mtx + 1) * 40 : (g.mtx + (g.it.misc === 'pad' ? 1 : 0.5)) * 40; return { ok: g.ok, pc: !!g.pc, x: Math.round(x), hw: g.it.misc === 'see' ? (g.it.big ? 200 : 120) : g.it.misc === 'pad' ? 40 : 20 }; });
        if (!g) continue; seen.push([Math.round(dx * 4) / 4, g.x - end[0], g.ok ? 1 : 0]);
        if (Math.abs(g.x - end[0]) < g.hw + 10) { seenOn++; if (g.ok) bad = g; } }
      blocked = bad ? null : seenOn ? { over: seenOn } : seen.filter(q => q[0] >= -2.25 && q[0] <= -0.75).every(q => !q[2]) ? { beside: 'never shown over it, and not allowed right beside it' } : 'never over it';
      if (!blocked || blocked === 'never over it') console.log('    probes [dx, ghost - end, ok]: ' + JSON.stringify(seen));
      await A.evaluate(() => window.__d.cancelPlacing(true)); await sleep(200);
      ok(!!blocked && blocked !== 'never over it', nm + ' end: ' + id + ' cannot be put on it ' + JSON.stringify(blocked));
    }
  }
  // Bob's own portal: Ann may not set her base where only its second end is inside her circle
  await goTo(B, X + 58.5 * TS, 1); await sleep(1500);
  st = await build(B, 'portal', [[X + 58.5 * TS, 1], [X + 74.5 * TS, 1]]);
  ok(st.length === 2 && st.every(s => s && s.ok), 'Bob built a pair of portals, far apart ' + JSON.stringify(st));
  const pb = await B.evaluate(() => { const w = window.__d.S.world, p = w.portals[w.portals.length - 1]; return { a: [p.a.x, p.a.y], b: [p.b.x, p.b.y] }; });
  await sleep(1200);
  await goTo(A, pb.b[0] - 3 * TS, 1); await sleep(600);
  await A.evaluate(() => window.__d.tBuy('base')); await sleep(600);
  const bs = await A.evaluate(() => { const g = window.__d.placing(); return g ? { ok: g.ok, why: g.bwhy } : null; });
  await A.evaluate(() => window.__d.cancelPlacing(true));
  ok(bs && !bs.ok && /portal/i.test(bs.why || ''), 'Ann\'s base over only the second end of Bob\'s portals: not allowed ' + JSON.stringify(bs));
  await goTo(A, pr.b[0] - 3 * TS, 1); await sleep(600);
  await A.evaluate(() => window.__d.tBuy('base')); await sleep(600);
  const bs2 = await A.evaluate(() => { const g = window.__d.placing(); return g ? { ok: g.ok, why: g.bwhy } : null; });
  await A.evaluate(() => window.__d.cancelPlacing(true));
  ok(bs2 && bs2.ok, 'over her own portal\'s second end it is fine ' + JSON.stringify(bs2));

  /* ---------- 5. coins and diamonds stay taken ---------- */
  console.log('-- coins');
  const coin = await A.evaluate(() => { const S = window.__d.S, cs = S.map.coins, b = S.b; let best = -1, bd = 1e9; for (let i = 0; i < cs.length; i++) { const c = cs[i]; if (window.__d.pk.pkGone('c' + i)) continue; const dd = Math.abs(c[0] - b.x) + Math.abs(c[1] - b.y); if (dd < bd) { bd = dd; best = i; } } return best >= 0 ? { i: best, x: cs[best][0], y: cs[best][1], k: cs[best][2] } : null; });
  ok(!!coin, 'found a coin ' + JSON.stringify(coin));
  const c0 = await wal(A);
  await A.evaluate(([x, y]) => { const S = window.__d.S; S.b.x = x; S.b.y = y; S.b.vx = S.b.vy = 0; }, [coin.x, coin.y]); await sleep(1200);
  const got = (await wal(A)) - c0;
  ok(got > 0, 'Ann took it (+' + got + ')');
  S0 = await sw(); ok(S0.tk.includes('c' + coin.i), 'the server has it as taken');
  ok(await B.evaluate(k => window.__d.pk.pkGone(k), 'c' + coin.i), 'it is gone for Bob too');
  await A.reload(); await sleep(2000); await play(A); await sleep(1500);
  ok(await A.evaluate(k => window.__d.pk.pkGone(k), 'c' + coin.i), 'Ann left and came straight back: still gone for her');
  const c1 = await wal(A); await A.evaluate(([x, y]) => { const S = window.__d.S; S.b.x = x; S.b.y = y; S.b.vx = S.b.vy = 0; }, [coin.x, coin.y]); await sleep(1200);
  ok((await wal(A)) === c1, 'and cannot be taken again');
  execSync('pkill -INT -f "node server[.]js" || true'); await sleep(1500); start(true); await sleep(9000);
  S0 = await sw(); ok(S0 && S0.tk.includes('c' + coin.i), 'the server restarted (as on every update): it still has it as taken');
  ok(await A.evaluate(k => window.__d.pk.pkGone(k), 'c' + coin.i) && await B.evaluate(k => window.__d.pk.pkGone(k), 'c' + coin.i), 'still gone for both after the restart');

  console.log(errs.length ? 'page errors: ' + errs.slice(0, 5).join(' | ') : 'no page errors');
  console.log(fails ? fails + ' FAILED' : 'ALL OK');
  await b.close(); execSync('pkill -f "node server[.]js" || true');
})();
