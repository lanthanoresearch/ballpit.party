// v254: a chat achievement counts only when somebody else is there to see the message: another player in that world (or the friend it went to, who is on)
// with chat on, the chat not muted, and the one who said it not muted or blocked. Alone, or with only players who would not see it: it does not count.
// Run: node tests/chatseen254.js   (it starts its own test server with serve.sh)
const { execSync } = require('child_process'); const WebSocket = require('ws'); const fs = require('fs'), path = require('path'); const sleep = ms => new Promise(r => setTimeout(r, ms));
const RUN = path.join(process.env.TMPDIR || '/tmp', 'ballpit-test');
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
function raw(name, o = {}) { return new Promise(res => { const w = new WebSocket('ws://localhost:3111'); const q = { w, msgs: [] }; q.send = x => w.send(JSON.stringify(x));
  w.on('message', (d, bin) => { if (!bin) try { q.msgs.push(JSON.parse(d)); } catch (e) {} });
  w.on('open', () => q.send(Object.assign({ t: 'hello', name, dev: 'dev' + name.toUpperCase().padEnd(17, 'Q') + 'seen', color: '#33aaff', b: '_t' }, o)));
  setTimeout(() => res(q), 1000); }); }
const got = (q, id) => q.msgs.some(m => m.t === 'achgot' && (m.ids || []).includes(id));
(async () => {
  execSync('bash ' + __dirname + '/serve.sh', { stdio: 'ignore' }); await sleep(700);
  const A = await raw('Ann');
  fs.writeFileSync(path.join(RUN, 'chat-achievements.js'), `module.exports = {
  publicChat: [ { name: 'One', phrases: 'alpha' }, { name: 'Two', phrases: 'bravo' } ],
  privateChat: [ { name: 'Three', phrases: 'charlie' }, { name: 'Four', phrases: 'delta' } ],
  anyChat: []
};\n`);
  let ready = false; for (let i = 0; i < 25 && !ready; i++) { await sleep(1000); ready = A.msgs.some(m => (m.t === 'achc' || m.t === 'achall') && (m.chat || []).some(c => c[0] === 'c:One')); }
  ok(ready, '(the test list reached the server)');
  const say = (q, s) => q.send({ t: 'text', s });
  // public world
  say(A, 'alpha'); await sleep(700); ok(!got(A, 'c:One'), 'alone in the public world: it does not count');
  const B = await raw('Bob', { cm: 1 });
  say(A, 'alpha'); await sleep(700); ok(!got(A, 'c:One'), 'the only other player has the whole chat muted: it does not count');
  A.send({ t: 'find', q: 'Bob' }); B.send({ t: 'find', q: 'Ann' }); await sleep(800);
  const fA = (A.msgs.filter(m => m.t === 'found').pop() || {}).list || [], fB = (B.msgs.filter(m => m.t === 'found').pop() || {}).list || [];
  const bPub = (fA.find(x => x.name === 'Bob') || {}).pub, aPub = (fB.find(x => x.name === 'Ann') || {}).pub;   // (a search never finds yourself) ok(!!aPub && !!bPub, '(found both)');
  B.send({ t: 'chatmode', off: 0, cm: 0, mu: [aPub] }); await sleep(300);
  say(A, 'alpha'); await sleep(700); ok(!got(A, 'c:One'), 'the only other player muted Ann: it does not count');
  B.send({ t: 'chatmode', off: 1, cm: 0, mu: [] }); await sleep(300);
  say(A, 'alpha'); await sleep(700); ok(!got(A, 'c:One'), 'the only other player has chat turned off: it does not count');
  B.send({ t: 'chatmode', off: 0, cm: 0, mu: [] }); await sleep(300);
  say(A, 'alpha'); await sleep(700); ok(got(A, 'c:One'), 'somebody there who sees it: it counts');
  B.send({ t: 'chatmode', off: 0, cm: 1 }); await sleep(300);   // (an older device that leaves mu out keeps what it said before)
  say(B, 'bravo'); await sleep(700); ok(got(B, 'c:Two'), 'a player who muted the chat can still earn one when somebody sees theirs');
  // a message to a friend (Ann says Bob is her friend: claims)
  A.w.close(); await sleep(400); const A2 = await raw('Ann', { claims: [bPub] }); await sleep(300);
  B.send({ t: 'chatmode', off: 0, cm: 0, mu: [aPub] }); await sleep(300);
  A2.send({ t: 'dm', to: bPub, s: 'charlie', id: 'abcdef01' }); await sleep(800);
  ok(A2.msgs.some(m => m.t === 'dmok') && !got(A2, 'c:Three'), 'to a friend who muted her: sent, but it does not count');
  B.send({ t: 'chatmode', off: 0, cm: 1, mu: [] }); await sleep(300);
  A2.send({ t: 'dm', to: bPub, s: 'charlie', id: 'abcdef02' }); await sleep(800);
  ok(got(A2, 'c:Three'), 'to a friend who is on and sees it: it counts (muting the world chat does not hide friend messages)');
  B.w.close(); await sleep(600);
  A2.send({ t: 'dm', to: bPub, s: 'delta', id: 'abcdef03' }); await sleep(800);
  ok(A2.msgs.some(m => m.t === 'dmok' && m.q) && !got(A2, 'c:Four'), 'to a friend who is not on: kept for them, but it does not count');
  const log = fs.readFileSync(path.join(RUN, 'server.log'), 'utf8'); ok(!/Error|TypeError/.test(log), 'no errors in the server log');
  console.log(fails ? fails + ' FAILED' : 'ALL OK');
  A2.w.close(); execSync('pkill -f "node server[.]js" || true'); process.exit(0);
})();
