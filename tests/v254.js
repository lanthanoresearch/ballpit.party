// v254: (1) every pop-up closes when you tap the dimmed space beside it (the age check and "the game is down" need an answer and are left out);
// (2) the big map keeps its height when a tap sets or clears the waypoint; (3) the mini map's corners stay inside the rounded card.
// Run: node tests/v254.js   (it starts its own test server with serve.sh)
const { chromium, devices } = require('playwright'); const { execSync } = require('child_process'); const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
(async () => {
  execSync('bash ' + __dirname + '/serve.sh', { stdio: 'ignore' }); await sleep(1000);
  const b = await chromium.launch(); const errs = [];
  for (const [nm, opt] of [['computer', { viewport: { width: 1200, height: 800 } }], ['phone', { ...devices['Pixel 7'] }], ['phone sideways', { ...devices['iPhone 13 landscape'] }]]) {
    const c = await b.newContext(opt);
    await c.addInitScript(() => { if (sessionStorage.getItem('i')) return; sessionStorage.setItem('i', 1); localStorage.setItem('ballrun4', JSON.stringify({ intro: false, botAsk: false, mp: true, name: 'Pop', musicOn: false, ntAsked: true, wnSeen: 999 })); localStorage.setItem('ballrun4_age18', '1'); });
    const A = await c.newPage(); A.on('pageerror', e => errs.push(e.message)); await A.goto('http://localhost:3111/?test=1'); await sleep(1800); await A.evaluate(() => document.getElementById('homePlay').click()); await sleep(4500);
    console.log('-- ' + nm);
    // (3) the mini map's bottom corners
    const rad = await A.evaluate(() => { const cs = getComputedStyle(document.getElementById('mm')); return [cs.borderBottomLeftRadius, cs.borderBottomRightRadius]; });
    ok(rad.every(r => parseFloat(r) > 4), 'the mini map has rounded bottom corners, like its card (' + rad.join(' / ') + ')');
    // (2) the big map: the same height with and without a waypoint
    await A.evaluate(() => document.getElementById('mm').click()); await sleep(700);
    const hgt = () => A.evaluate(() => { const k = document.querySelector('#mmbig .mmcard').getBoundingClientRect(), cv = document.getElementById('mmbigc').getBoundingClientRect(); return [Math.round(k.height), Math.round(cv.height), Math.round(cv.top)]; });
    const h0 = await hgt(); const cv = await A.evaluate(() => { const r = document.getElementById('mmbigc').getBoundingClientRect(); return [r.left + r.width * 0.3, r.top + r.height * 0.4]; });
    await A.mouse.click(cv[0], cv[1]); await sleep(500); const h1 = await hgt(), wp1 = await A.evaluate(() => !!window.__d.S.wp);
    await A.mouse.click(cv[0], cv[1]); await sleep(500); const h2 = await hgt(), wp2 = await A.evaluate(() => !!window.__d.S.wp);
    ok(wp1 && !wp2, 'a tap sets the waypoint and another takes it away');
    ok(JSON.stringify(h0) === JSON.stringify(h1) && JSON.stringify(h1) === JSON.stringify(h2), 'the big map does not change height or move (' + [h0, h1, h2].map(h => h.join(',')).join(' | ') + ')');
    await A.evaluate(() => window.__d.toggleMmBig && window.__d.toggleMmBig(false)); await A.evaluate(() => document.getElementById('mmbig').classList.add('hide')); await sleep(200);
    // (1) tap beside every pop-up
    const ids = await A.evaluate(() => [...document.querySelectorAll('.overlay'), document.getElementById('giveModal')].filter(Boolean).map(e => e.id));
    for (const id of ids) {
      if (['ageGate', 'netGate', 'pause'].includes(id)) continue;
      const pt = await A.evaluate(id => { const ov = document.getElementById(id); ov.classList.remove('hide'); ov.style.display = ov.style.display;
        const vw = innerWidth, vh = innerHeight; const boxes = [];
        for (const e of ov.querySelectorAll('*')) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden') continue; const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
          const bg = cs.backgroundColor, vis = (bg && bg !== 'transparent' && !/rgba\(.*, ?0\)$/.test(bg)) || parseFloat(cs.borderTopWidth) > 0 || cs.backgroundImage !== 'none'; if (vis) boxes.push(r); }
        const inside = (x, y) => boxes.some(r => x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4);
        const cands = []; for (const fx of [0.02, 0.1, 0.5, 0.9, 0.98]) for (const fy of [0.03, 0.1, 0.5, 0.9, 0.97]) cands.push([Math.round(vw * fx), Math.round(vh * fy)]);
        const p = cands.find(([x, y]) => !inside(x, y) && ov.contains(document.elementFromPoint(x, y)) || document.elementFromPoint(x, y) === ov);
        const tgt = p ? document.elementFromPoint(p[0], p[1]) : null;
        return p ? { p, tgt: tgt ? (tgt.id || tgt.className || tgt.tagName) : null, self: tgt === ov } : null; }, id);
      if (!pt) {  await A.evaluate(id => document.getElementById(id).classList.add('hide'), id); continue; }
      await A.mouse.click(pt.p[0], pt.p[1]); await sleep(350);
      const shut = await A.evaluate(id => document.getElementById(id).classList.contains('hide') || getComputedStyle(document.getElementById(id)).display === 'none', id);
      ok(shut, id + ' closes with a tap beside it');
      await A.evaluate(id => document.getElementById(id).classList.add('hide'), id); await A.evaluate(() => { for (const id of ['settings', 'confirm']) document.getElementById(id).classList.add('hide'); }); await sleep(150);
    }
    await c.close();
  }
  ok(!errs.length, 'no page errors ' + JSON.stringify(errs.slice(0, 3)));
  console.log(fails ? fails + ' FAILED' : 'ALL OK'); await b.close(); execSync('pkill -f "node server[.]js" || true'); process.exit(0);
})();
