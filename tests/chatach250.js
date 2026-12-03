// v250: chat-achievements.js with three lists (publicChat, privateChat, anyChat): each counts only where it says; the list reaches players at once when
// the file changes, and shows in Settings, Achievements under "Said in chat", each marked with where it counts. The file as shipped is valid and empty.
// Run: node tests/chatach250.js   (it starts its own test server with serve.sh)
const { chromium } = require('playwright'); const WebSocket = require('ws'); const { execSync } = require('child_process'); const fs = require('fs'), path = require('path'); const sleep = ms => new Promise(r => setTimeout(r, ms));
const RUN = path.join(process.env.TMPDIR || '/tmp', 'ballpit-test'), SP = path.join(__dirname, 'shots');
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
(async () => {
  { const L = require('../chat-achievements.js'); ok(L && Array.isArray(L.publicChat) && Array.isArray(L.privateChat) && Array.isArray(L.anyChat) && !L.publicChat.length && !L.privateChat.length && !L.anyChat.length, 'the file as shipped: three empty lists, and it loads'); }
  execSync('bash ' + __dirname + '/serve.sh', { stdio: 'ignore' }); await sleep(700);
  const b = await chromium.launch(); const errs = [];
  const c = await b.newContext({ viewport: { width: 1100, height: 760 } }); await c.addInitScript(() => { if (sessionStorage.getItem('i')) return; sessionStorage.setItem('i', 1); localStorage.setItem('ballrun4', JSON.stringify({ intro: false, ntAsked: true, botAsk: false, mp: true, name: 'Ann', musicOn: false, wnSeen: 999, family: false })); localStorage.setItem('ballrun4_age18', '1'); });
  const A = await c.newPage(); A.on('pageerror', e => errs.push(e.message)); await A.goto('http://localhost:3111/?test=1'); await sleep(2300);
  await A.evaluate(() => document.getElementById('homePlay').click()); await sleep(2600);
  const V = f => A.evaluate(f => new Function('d', 'return (' + f + ')')(window.__d.v248), f);
  fs.writeFileSync(path.join(RUN, 'chat-achievements.js'), `module.exports = {
  publicChat: [ { name: 'Town Crier', about: 'Shouted it in the square', phrases: ['hear ye'] } ],
  privateChat: [ { name: 'Whisperer', phrases: ['psst'], match: 'whole' } ],
  anyChat: [ { name: 'Greeter', about: 'Said hi anywhere', phrases: 'hello there' } ]
};\n`);
  let got = false; for (let i = 0; i < 24 && !got; i++) { await sleep(1000); got = (await V('d.achInfo("c:Greeter") && d.achInfo("c:Greeter").about')) === 'Said hi anywhere'; }
  ok(got, 'the file changed: the new list reaches a player who is already on, without reconnecting');
  ok((await V('[d.achInfo("c:Town Crier").wh, d.achInfo("c:Whisperer").wh, d.achInfo("c:Greeter").wh].join()')) === 'pub,priv,any', 'each marked with where it counts');
  const say = s => A.evaluate(s => window.__d.ws().send(JSON.stringify({ t: 'text', s })), s);
  // (v254: a chat achievement needs somebody there to see it: Bob, a bare connection, sits in the public world)
  const B = await new Promise(res => { const w = new WebSocket('ws://localhost:3111'); const q = { w, msgs: [] }; w.on('message', (d, bin) => { if (!bin) try { q.msgs.push(JSON.parse(d)); } catch (e) {} });
    w.on('open', () => w.send(JSON.stringify({ t: 'hello', name: 'Bob', dev: 'devBOBQQQQQQQQQQQQQQach2', color: '#33aaff', b: '_t' }))); setTimeout(() => res(q), 1000); });
  const bGot = id => B.msgs.some(m => m.t === 'achgot' && (m.ids || []).includes(id));
  await say('hear ye hear ye'); await say('psst'); await say('well hello there'); await sleep(1200);
  ok(!!(await V('d.ach().got["c:Town Crier"]')) && !(await V('d.ach().got["c:Whisperer"]')) && !!(await V('d.ach().got["c:Greeter"]')), 'public chat: the public and the any-chat ones count, the private one does not');
  // (v254) Ann mutes the whole chat: her device tells the server, so Bob's message, seen by nobody, does not count; unmuted, it does
  await A.evaluate(() => document.getElementById('chatMute').click()); await sleep(2600);
  B.w.send(JSON.stringify({ t: 'text', s: 'hear ye' })); await sleep(900); ok(!bGot('c:Town Crier'), 'v254: the only other player muted the chat on her device: it does not count');
  await A.evaluate(() => document.getElementById('chatMute').click()); await sleep(2600);
  B.w.send(JSON.stringify({ t: 'text', s: 'hear ye' })); await sleep(900); ok(bGot('c:Town Crier'), 'v254: she unmuted it: it counts');
  B.w.close();
  await A.evaluate(() => window.__d.v248.goHome()); await sleep(800); await A.evaluate(() => { window.__d.v248.settings().mp = false; }); await A.evaluate(() => document.getElementById('homePlay').click()); await sleep(2500);
  await A.evaluate(() => window.__d.startHosting()); await sleep(4000);
  await say('psst'); await sleep(1200); ok(!(await V('d.ach().got["c:Whisperer"]')), 'v254: alone in your own private game, nobody sees it: it does not count (a private one counting: tests/chatseen254.js)');
  await A.evaluate(() => window.__d.v248.goHome()); await sleep(800);
  await A.evaluate(() => document.getElementById('homeSet').click()); await sleep(400); await A.evaluate(() => document.querySelector('#tabs [data-tab="ach"]').click()); await sleep(600);
  const pane = await A.evaluate(() => ({ sec: !!document.querySelector('#achPaneList .achsec'), tags: [...document.querySelectorAll('#achPaneList .achwh')].map(e => e.textContent), rows: document.querySelectorAll('#achPaneList .achrow').length, tab: !!document.querySelector('#tabs [data-tab="ach"]') }));
  ok(pane.tab && pane.rows > 80, 'Settings has an Achievements tab with every achievement (' + pane.rows + ')');
  ok(!pane.sec && ['Public chat', 'Private chat', 'Any chat'].every(t => pane.tags.includes(t)), 'v251: the chat ones mixed in with the rest (no section of their own), marked Public chat, Private chat, Any chat');
  await A.evaluate(() => { const s = [...document.querySelectorAll('#settings *')].find(x => x.scrollHeight > x.clientHeight + 20 && getComputedStyle(x).overflowY !== 'visible'); if (s) s.scrollTop = 99999; }); await sleep(200);
  await A.screenshot({ path: SP + '/ach-tab.png' });
  console.log(errs.length ? 'page errors: ' + errs.slice(0, 5).join(' | ') : 'no page errors');
  console.log(fails ? fails + ' FAILED' : 'ALL OK');
  await b.close(); execSync('pkill -f "node server[.]js" || true');
})();
