// v249: What's new (by itself once after an update, never on a first visit, "Don't show again", always in Settings, More), the main menu's Achievements
// button, the code forevacheats, and the waving finish flag (screenshots).
// Run: node tests/wn249.js   (it starts its own test server with serve.sh)
const { chromium } = require('playwright'); const { execSync } = require('child_process'); const path = require('path'), fs = require('fs');
const sleep = ms => new Promise(r => setTimeout(r, ms)); const SP = path.join(__dirname, 'shots'); fs.mkdirSync(SP, { recursive: true });
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
(async () => {
  execSync('bash ' + __dirname + '/serve.sh', { stdio: 'ignore' }); await sleep(600);
  const b = await chromium.launch(); const errs = [];
  const page = async (st, age, q, vp) => { const c = await b.newContext({ viewport: vp || { width: 1000, height: 700 } });
    await c.addInitScript(([st, age]) => { if (sessionStorage.getItem('i')) return; sessionStorage.setItem('i', 1); localStorage.setItem('ballrun4', JSON.stringify(Object.assign({ intro: false, ntAsked: true, botAsk: false, mp: true, name: 'Wen', musicOn: false }, st))); if (age) localStorage.setItem('ballrun4_age18', age); }, [st, age]);
    const p = await c.newPage(); p.on('pageerror', e => errs.push(e.message)); await p.goto('http://localhost:3111/?test=1&wn=1' + (q || '')); await sleep(3000); return p; };
  const up = (p, id) => p.evaluate(id => !document.getElementById(id).classList.contains('hide'), id);
  console.log("-- What's new");
  const N = await page({}, null, '&age=1'); ok(await up(N, 'ageGate'), 'a first visit: the age question'); await N.click('#agYes'); await sleep(2500);
  ok(!(await up(N, 'wnModal')), "and no What's new: they do not know the game yet");
  const O = await page({ wnSeen: 248 }, '1'); ok(await up(O, 'wnModal'), "a player updating from 248: What's new shows by itself on the main menu");
  const r = await O.evaluate(() => ({ n: document.querySelectorAll('#wnList .wnv').length, nw: [...document.querySelectorAll('#wnList .wnv.new .wnver')].map(e => e.textContent), never: !document.getElementById('wnNever').classList.contains('hide'), last: document.querySelector('#wnList .wnv:last-child .wnver').textContent }));
  ok(r.n > 25 && r.last === 'The beginning', 'every update back to the beginning (' + r.n + ')'); ok(r.nw.join() === 'Version 254,Version 253,Version 252,Version 251,Version 250,Version 249', 'what is new since 248 marked New: 250 and 249 (250)'); ok(r.never, "with Don't show again");
  await O.screenshot({ path: SP + '/wn-wide.png' });
  await O.click('#wnNever'); await sleep(300); ok(!(await up(O, 'wnModal')) && await O.evaluate(() => window.__d.v248.settings().wnShow === false), "Don't show again: closed, and the switch is off");
  await O.evaluate(() => { const s = window.__d.v248.settings(); s.wnSeen = 247; localStorage.setItem('ballrun4', JSON.stringify(s)); }); await O.reload(); await sleep(3000);
  ok(!(await up(O, 'wnModal')), 'a later update: it stays away');
  await O.evaluate(() => { document.getElementById('homeSet').click(); }); await sleep(400); await O.evaluate(() => document.querySelector('#tabs [data-tab="more"]').click()); await sleep(300);
  ok(await O.evaluate(() => !document.getElementById('setWn').checked), 'Settings, More: the switch shows it is off');
  await O.click('#btnWn'); await sleep(300); ok(await up(O, 'wnModal') && await O.evaluate(() => document.getElementById('wnNever').classList.contains('hide')), "What's new from Settings, More (no Don't show again there)");
  await O.click('#wnOk'); await sleep(200); await O.evaluate(() => document.getElementById('btnCloseSet').click()); await sleep(300);
  const T = await page({ wnSeen: 247 }, '1', '', { width: 390, height: 780 }); ok(await up(T, 'wnModal'), 'updated from 247: it shows');
  ok((await T.evaluate(() => [...document.querySelectorAll('#wnList .wnv.new .wnver')].map(e => e.textContent))).join() === 'Version 254,Version 253,Version 252,Version 251,Version 250,Version 249,Version 248', 'with 253 to 248 marked New'); await T.screenshot({ path: SP + '/wn-phone.png' });
  await T.click('#wnOk'); await sleep(200); await T.reload(); await sleep(3000); ok(!(await up(T, 'wnModal')), 'once only');
  console.log('-- v250: dev and cheat lines only for devs');
  const pl = await O.evaluate(() => { document.getElementById('btnWn').click(); return [...document.querySelectorAll('#wnList li')].map(l => l.textContent); });
  ok(pl.length > 40 && !pl.some(t => /cheat|dev tools|devgames|forevacheats|infinitycoins/i.test(t)), 'a player sees nothing about dev tools or cheats (' + pl.length + ' lines)');
  await O.evaluate(() => document.getElementById('wnOk').click());
  const D = await page({ wnSeen: 250 }, '1'); await D.evaluate(() => document.getElementById('homePlay').click()); await sleep(2500);
  await D.evaluate(() => { const c = document.getElementById('coinpill'); c.click(); c.click(); }); await sleep(300); await D.fill('#cdIn', 'test-admin-213'); await D.evaluate(() => document.getElementById('cdOk').click()); await sleep(1500);   // (the test server's key: an owner)
  const dl = await D.evaluate(() => { document.getElementById('btnWn').click(); return [...document.querySelectorAll('#wnList li.wndev')].map(l => l.textContent); });
  ok(dl.some(t => /forevacheats/.test(t)) && dl.some(t => /Dev tools/.test(t)) && dl.some(t => /only to owners/.test(t)), 'a dev sees them, tagged Dev (' + dl.length + ')');
  const U = await page({ wnSeen: 249 }, '1'); ok((await up(U, 'wnModal')) && (await U.evaluate(() => window.__d.v248.settings().wnSeen)) === 254, 'a player updating from 249: there is news for them too (Give coins)');
  console.log('-- the main menu');
  ok(await T.evaluate(() => !document.getElementById('homeHelp') && /Achievements/.test(document.getElementById('homeAch').textContent)), 'the main menu has Achievements where How to play was');
  await T.click('#homeAch'); await sleep(300); ok(await up(T, 'achModal'), 'and it opens them'); await T.evaluate(() => document.getElementById('achX').click());
  await T.screenshot({ path: SP + '/home-ach.png' });
  ok(await T.evaluate(() => !!document.getElementById('btnWelcome')), 'How to play is still in Settings, More');
  console.log('-- forevacheats');
  const code = async (p, v) => { await p.evaluate(() => { const c = document.getElementById('coinpill'); c.click(); c.click(); }); await sleep(300); await p.fill('#cdIn', v); await p.evaluate(() => document.getElementById('cdOk').click()); await sleep(400); };
  const play = async p => { if (await p.evaluate(() => document.body.classList.contains('home'))) { await p.evaluate(() => document.getElementById('homePlay').click()); await sleep(2500); } };
  const wal = p => p.evaluate(() => window.__d.wallet.c);
  await play(O); await code(O, 'infinitycoins'); await code(O, 'forevacheats'); await O.evaluate(() => window.__d.v248.goHome()); await sleep(800); await play(O); await O.evaluate(() => window.__d.v248.resetCheats());
  ok((await wal(O)) >= 1e9, 'forevacheats: still unlimited after leaving and a new round');
  await code(O, 'cheatsgone'); ok((await wal(O)) < 1e9 && !(await O.evaluate(() => localStorage.getItem('ballrun4_chfv'))), 'cheatsgone: off, forevacheats too');
  await O.evaluate(() => { const S = window.__d.S; S.b.x = S.map.flag[0] * 40 + 60; S.b.y = S.map.flag[1] * 40 - 20; }); await sleep(600); await O.screenshot({ path: SP + '/flag.png' });
  console.log(errs.length ? 'page errors: ' + errs.slice(0, 5).join(' | ') : 'no page errors');
  console.log(fails ? fails + ' FAILED' : 'ALL OK');
  await b.close(); execSync('pkill -f "node server[.]js" || true');
})();
