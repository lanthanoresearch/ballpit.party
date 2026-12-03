// Run: node tests/portal-colours.js   (starts its own test server with serve.sh)
// v232: portals in your colours: first pair your main colour, second pair your second colour (both ends alike); the server keeps the colour; others see it
const { chromium } = require('playwright'); const { execSync } = require('child_process'); const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 3111, SH = __dirname + '/shots'; require('fs').mkdirSync(SH, { recursive: true }); const start = () => execSync('bash ' + __dirname + '/serve.sh', { env: { ...process.env, EXTRA: 'TEST_HOOKS=1', KEEP: '', LOSE: '' }, stdio: 'ignore' }); let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
(async () => {
  start(); await sleep(1000);
  const b = await chromium.launch(); const errs = [];
  const c = await b.newContext({ viewport: { width: 1100, height: 760 } });
  await c.addInitScript(() => { if (sessionStorage.getItem('i')) return; sessionStorage.setItem('i', 1); localStorage.setItem('ballrun4', JSON.stringify({ intro: false, botAsk: false, mp: true, name: 'Col', musicOn: false, ntAsked: true, color: '#e0402a', color2: '#29c46a' })); localStorage.setItem('ballrun4_age18', '1'); });
  const A = await c.newPage(); A.on('pageerror', e => errs.push(e.message)); await A.goto('http://localhost:' + PORT + '/?test=1'); await sleep(1800); await A.evaluate(() => document.getElementById('homePlay').click()); await sleep(5000);
  await A.evaluate(() => { window.__d.wallet.c = 900000; window.__d.wallet.g = 9000; });
  const step = async (k) => { for (let i = 0; i < 60; i++) { const r = await A.evaluate(() => window.__d.bld.ok()); if (r && r.ok) return true; if (i && i % 15 === 0) { await A.evaluate(() => { const S = window.__d.S; S.b.x += 700; S.b.vx = 0; S.b.vy = 0; }); await sleep(900); continue; } const kk = i % 15 < 9 ? k : (k === 'ArrowRight' ? 'ArrowLeft' : 'ArrowRight'); await A.keyboard.down(kk); await sleep(200); await A.keyboard.up(kk); await sleep(250); } return false; };   // (that way first, then the other way; still no room (the hourly map can be crowded here): a little further along the map and again)
  const pair = async () => { await A.evaluate(() => window.__d.bld.buy('portal')); await sleep(400); await step('ArrowRight'); await A.evaluate(() => window.__d.bld.fin()); await sleep(400); await A.keyboard.down('ArrowRight'); await sleep(900); await A.keyboard.up('ArrowRight'); await step('ArrowRight'); await A.evaluate(() => window.__d.bld.fin()); await sleep(700);
    await A.keyboard.down('ArrowRight'); await sleep(700); await A.keyboard.up('ArrowRight'); };
  await pair(); console.log('  after 1:', JSON.stringify(await A.evaluate(() => [window.__d.bld.ok(), window.__d.meB().x, window.__d.wallet.c]))); await A.evaluate(() => { const S = window.__d.S; S.b.x -= 1200; }); await sleep(800); for (let i = 0; i < 40 && await A.evaluate(() => !!window.__d.meB().dead); i++) await sleep(250); await sleep(600); await pair();   // (somewhere on the hourly map that spot is lava: wait until back at the start; the search finds room from there) console.log('  after 2:', JSON.stringify(await A.evaluate(() => [window.__d.bld.ok(), window.__d.placing(), window.__d.meB().x])));
  const got = await A.evaluate(() => window.__d.S.world.portals.filter(p => !p.gone && p.rgb >= 0).map(p => ['#' + p.rgb.toString(16).padStart(6, '0'), p.c]));
  console.log('  pairs here:', JSON.stringify(got));
  ok(got.length === 2, 'two pairs built');
  ok(got[0] && got[0][0] === '#e0402a', 'the first pair is your main colour');
  ok(got[1] && got[1][0] === '#29c46a', 'the second pair is your second colour');
  // somebody else joining sees the same colours (the server kept them)
  const c2 = await b.newContext({ viewport: { width: 1100, height: 760 } }); await c2.addInitScript(() => { if (sessionStorage.getItem('i')) return; sessionStorage.setItem('i', 1); localStorage.setItem('ballrun4', JSON.stringify({ intro: false, botAsk: false, mp: true, name: 'Oth', musicOn: false, ntAsked: true, color: '#3344ff', color2: '#ffff00' })); localStorage.setItem('ballrun4_age18', '1'); });
  const B = await c2.newPage(); B.on('pageerror', e => errs.push('B: ' + e.message)); await B.goto('http://localhost:' + PORT + '/?test=1'); await sleep(1800); await B.evaluate(() => document.getElementById('homePlay').click()); await sleep(5000);
  const seen = await B.evaluate(() => window.__d.S.world.portals.filter(p => !p.gone && p.rgb >= 0).map(p => '#' + p.rgb.toString(16).padStart(6, '0')));
  ok(JSON.stringify(seen.slice().sort()) === JSON.stringify(got.map(q => q[0]).sort()), 'somebody else sees them in the same colours (' + JSON.stringify(seen) + ')');
  await A.screenshot({ path: SH + '/portals_colours.png' });
  ok(!errs.length, 'no page errors ' + JSON.stringify(errs.slice(0, 2)));
  console.log(fails ? fails + ' FAILED' : 'ALL OK'); await b.close(); execSync(`fuser -k ${PORT}/tcp 2>/dev/null || true`); process.exit(0);
})();
