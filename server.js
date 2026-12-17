// ballpit.party - multiplayer relay server.   Run with:  npm install && npm start
// Optional environment variables:
//   PORT              port to listen on (hosts like Render/Railway set this for you)
//   MAX_PLAYERS      players in the public world (default: everyone the server can take, so there is just one). Set by hand, a full world opens World 2, 3, ...
//   MAX_TOTAL         players on the whole site at once (default: 40 per processor core, see below). Past that, people wait on the menu for a place
//   MAP_OFFSET_HOURS  shift the 3-hour map schedule (default 0 => switches every 3 hours on UTC multiples of 3,
//                     which is 12, 3, 6, 9 o'clock US Central *Standard* Time; use -1 during daylight time)
//   STATS_FILE        where the all-time record is saved (default ./stats.json)
//   HOME_URL          optional: visitors who arrive on any other address are sent here (e.g. https://ballpit.party)
//   LINKS_FILE        where tracking links are saved (default ./links.json)
//   MAX_PER_IP        max simultaneous connections from one address (default 10)
//   MOVED_TO          this server has moved: every player is sent to this address (e.g. https://play.ballpit.party). Set by itself when a new
//                     server copies everything over (see move-in.js); set it by hand too, so the old server keeps sending people on after a restart
//   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY   keys for phone and desktop notifications. Set both so they never change (otherwise they are made once and
//                     kept in the links file). VAPID_SUBJECT is an optional contact address, e.g. mailto:you@example.com
//   MALLOC_TUNE=0     (v304) start without the memory settings below
/* (v304) memory: making a big map borrows 100 to 170 MB from the system for a moment, and Linux's memory manager (glibc) kept nearly all of it after the map was
   made, so the server sat at 300 to 450 MB doing nothing. With these three settings it hands large pieces back at once (4 maps made: 153 MB instead of 463 MB).
   They only take effect when the program starts, so the server starts itself again in place with them (the same process: the service sees nothing). Node 22.15
   or newer; on an older one it simply runs as before. */
if (require.main === module && process.platform === 'linux' && !process.env.MALLOC_ARENA_MAX && process.env.MALLOC_TUNE !== '0' && typeof process.execve === 'function') {
  try { const a = require('fs').readFileSync('/proc/self/cmdline', 'utf8').split('\0').filter(Boolean);   /* (exactly as it was started, "node server.js": whatever finds the server by its command line still finds it) */
    if (a.length >= 2) process.execve(process.execPath, a, Object.assign({}, process.env, { MALLOC_ARENA_MAX: '2', MALLOC_MMAP_THRESHOLD_: '262144', MALLOC_TRIM_THRESHOLD_: '262144' })); } catch (e) {}
}
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const maps = require('./maps.js');
const P = require('./physics.js');

const PORT = process.env.PORT || 3000;
// what one world can hold of what people build (shared by everyone in it). Each player has their own, lower limits per item; these keep a full world quick.
const TEST_HOOKS = process.env.TEST_HOOKS === '1' && !process.env.MOVED_TO;
const TEST_MON_OFF = process.env.TEST_MON === '0';   /* (v308, tests only: TEST_MON=0 (tests/serve.sh sets it unless a test asks for TEST_MON=1) keeps monsters away, so tests made before them never meet one at night) */
const TEST_LAG = TEST_HOOKS ? Math.max(0, Math.min(1000, +process.env.TEST_LAG || 0)) : 0;   // (tests only: a slow connection from every device to the server)   // (a test server only)
const ROOM_PROPS = 4800, ROOM_GATES = 600, ROOM_MISC = 60000, ROOM_CPS = 150, ROOM_DELS = 80000;   /* (v265: three times what it was. Measured: 4,800 crates, balls and springs on top of a world's own cost about 3% of a core once they are at rest; what is still moving takes turns on a busy server) */   // (deleting is not limited for a player: the world just has to remember what was deleted)
const MAX_PLAYERS_ENV = parseInt(process.env.MAX_PLAYERS, 10) > 1 ? parseInt(process.env.MAX_PLAYERS, 10) : 0;   // (unset: the public world takes everyone the server can, see below)
const SLOT_MS = 3 * 60 * 60 * 1000;                       // a map "session" lasts 3 hours (12, 3, 6, 9 o'clock)
const OFFSET_MS = (parseFloat(process.env.MAP_OFFSET_HOURS) || 0) * 3600 * 1000;
const SEE_X = 2600, SEE_Y = 1800;   // (how far each player hears about every move of every crate and ball: past the edge of the screen zoomed all the way out, so nothing on it ever stops in mid-air waiting for the next full look)
const TICK_MS = 16, SEND_CAP = 48;   /* (v276: 48, was 36) */   // SEND_CAP: crates and balls told to each player per update at most (about 50 KB a second even when hundreds are moving)                                      // up to 60 updates per second (the world steps and is told about every 1/60 s), and only for players who actually sent something new (the client fills in the motion between them)
const RANGE = 3000;                                       // you only receive players within this many pixels of you (more than a screen)
const MAX_PER_IP = parseInt(process.env.MAX_PER_IP, 10) || 10;
const STATS_FILE = process.env.STATS_FILE || path.join(__dirname, 'stats.json');
const PATTERNS = 15;   /* (v273: nine more; the same count as PATTERNS in src/p2.js) */
const EMOJIS = 64;                                       // the built-in chat: 10 emojis and 14 ready-made phrases. Players can only send one of these (by number)
const MAX_LINKS = 1000;                                   // friends one player can have: as many as anyone will ever want (only a safety ceiling)
const LINKS_FILE = process.env.LINKS_FILE || path.join(__dirname, 'links.json');
/* (v255) why connections ended since this start: the server dropped them (quiet: a game that said nothing for 10 s, or 2 min in the background; dead: no answer to the ping; flood) or they closed (by the code the browser gave). Shown in /status, to find what disconnects players */
const DROPS = { quiet: 0, dead: 0, flood: 0, c1000: 0, c1001: 0, c1006: 0, other: 0 }, DROPS0 = Date.now();
const ACH_MAX = 1200, okAch = a => typeof a === 'string' && (/^[A-Za-z0-9_]{2,24}$/.test(a) || /^c:.{1,60}$/.test(a));   // (v249: achievements, see achAdd)

/* ---------- static files (loaded once, kept in memory) ---------- */
const FILES = {};
for (const [url, name, type] of [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/index.html', 'index.html', 'text/html; charset=utf-8'],
  ['/maps.js', 'maps.js', 'application/javascript; charset=utf-8'],
  ['/physics.js', 'physics.js', 'application/javascript; charset=utf-8'],
  ['/icon.svg', 'icon.svg', 'image/svg+xml'],
  ['/icon.png', 'icon.png', 'image/png'],
  ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png'],
  ['/share.png', 'share.png', 'image/png'],
  ['/icon-192.png', 'icon-192.png', 'image/png'],
  ['/icon-512.png', 'icon-512.png', 'image/png'],
  ['/icon-maskable-512.png', 'icon-maskable-512.png', 'image/png'],
  ['/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json'],
  ['/sw.js', 'sw.js', 'application/javascript; charset=utf-8']
]) FILES[url] = { data: fs.readFileSync(path.join(__dirname, name)), type };
// A fingerprint of the game files. The page asks for it on every visit and refreshes itself if it is holding an old copy.
const GAME_V = 319;   // (the version of the game this server runs: the game's version panel shows it)
const BUILD_CHECK = process.env.BUILD_CHECK !== '0';   // (tests that talk to the server directly switch it off)
const BUILD = crypto.createHash('sha1').update(FILES['/index.html'].data).update(FILES['/maps.js'].data).update(FILES['/physics.js'].data).update(FILES['/sw.js'].data).digest('hex').slice(0, 12);
const HOME_URL = (process.env.HOME_URL || '').replace(/\/+$/, '');   // optional: send visitors of any other address here, e.g. https://ballpit.party

/* ---------- all-time record ---------- */
let peak = 0, statsDirty = false, peakDirty = false;
try { peak = Math.max(0, JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')).peak | 0); } catch (e) {}
function savePeak(sync) {
  peakDirty = false;
  const s = JSON.stringify({ peak, usage: typeof usage === 'object' ? usage : undefined, savedAt: new Date().toISOString() });
  try { if (sync) fs.writeFileSync(STATS_FILE, s); else fs.writeFile(STATS_FILE, s, () => {}); } catch (e) {}
}

/* ---------- how the server is doing: its monthly allowance (data sent, hours running), how hard it is working, how late it runs ----------
   Render (2026): the free plan has 750 hours a month, 0.1 of a processor and 512 MB; the $7 plan has half a processor, 512 MB and no hour limit.
   Both include 5 GB of data sent out a month (on a paid plan, more costs about $0.15 a GB). The processor share is read from the system when it can be;
   set CPU_LIMIT (for example 0.5), BANDWIDTH_GB, INSTANCE_HOURS or MEM_MB if it shows the wrong plan. The counts are kept in the stats file and, since a free
   server forgets its files when it restarts, every player's device keeps a copy too and hands it back (the larger count wins). */
const BW_GB = +process.env.BANDWIDTH_GB || 5;
let CPU_KNOWN = true;
function cgroupNum(files) { for (const fp of files) { try { const t = fs.readFileSync(fp, 'utf8').trim(); if (t) return t; } catch (e) {} } return ''; }
const CPU_LIMIT = (() => { if (+process.env.CPU_LIMIT) return +process.env.CPU_LIMIT; const v2 = cgroupNum(['/sys/fs/cgroup/cpu.max']); if (v2) { const [q, pd] = v2.split(/\s+/); if (q !== 'max' && +q > 0 && +pd > 0) return +q / +pd; }
  const q1 = +cgroupNum(['/sys/fs/cgroup/cpu/cpu.cfs_quota_us', '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us']), p1 = +cgroupNum(['/sys/fs/cgroup/cpu/cpu.cfs_period_us', '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us']); if (q1 > 0 && p1 > 0) return q1 / p1;
  CPU_KNOWN = false; return process.env.RENDER ? 0.5 : Math.max(1, require('os').cpus().length); })();
/* How many people can play at once, set for the worst case: everybody in every world has built everything they are allowed to and keeps running through it.
   Measured: one such world of 20 takes about three quarters of a processor core, two take a whole core and still run smoothly, three fall behind.
   So: 40 players for each full core, but never fewer than 30 (v245; on a small plan the server eases off as it fills up), and 20 in any one world. MAX_TOTAL and MAX_PLAYERS set them by hand. */
const CPU_EFF = Math.max(0.05, Math.min(1, CPU_LIMIT));   // (one game server only ever uses one core)
/* v265: fewer players, far more building: 24 per full core (never fewer than 20), so every world can hold three times as much (ROOM_PROPS) and still run smoothly.
   v276: 36 per full core, never fewer than 30. Measured since (tests/cpu263.js, and the real server's own figures): a player far from everybody else costs 2 to 3% of the core, players together far less,
   and past what the processor can do at full quality the server eases off by itself (health, the physics budget). What a small server runs out of first is memory, in private worlds: see privFull */
const MAX_TOTAL = Math.max(2, parseInt(process.env.MAX_TOTAL, 10) || Math.max(30, Math.min(160, Math.round(CPU_EFF * 36))));   // (never fewer than 30: past what the processor can do at full quality, the server eases off step by step, see health)
const MAX_PLAYERS = MAX_PLAYERS_ENV ? Math.min(MAX_PLAYERS_ENV, MAX_TOTAL) : MAX_TOTAL;   // one public world for everybody: it holds everyone the server can take. Past that, people wait on the menu for a place (never a second world)
const propShare = r => Math.floor(ROOM_PROPS / Math.max(20, r.players.size));   /* (v265: 4,800 shared out: 240 each with up to 20 there, 200 with 24) */   // crates, balls and springs every player in a world is always sure of: 80 each with up to 20 there, less when more share the world (it never holds more than 1600)
const PAID = CPU_LIMIT > 0.15, HOURS_LIMIT = +process.env.INSTANCE_HOURS || (PAID ? Infinity : 750);   // (a paid server has no monthly hour limit)
const MEM_LIMIT = (() => { if (+process.env.MEM_MB) return +process.env.MEM_MB * 1048576; const v = +cgroupNum(['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']); if (v > 0 && v < 1e15) return v; return process.env.RENDER ? 512 * 1048576 : require('os').totalmem(); })();
const monthKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 7), dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
let usage = { m: monthKey(), out: 0, in: 0, sec: 0, day: dayKey(), dayOut: 0, pkCpu: 0, pkCpuAt: 0, pkMem: 0, pkPl: 0, pkPlAt: 0, pkRm: 0, pkRmAt: 0, pkMv: 0, pkMvAt: 0, pkTh: 0, pkOut: 0, pkOutAt: 0, pkCtx: null, days: [] };   // (pk: this month's highest processor use, memory, players, worlds in use, things moving and data going out; pkCtx: what was going on at the busiest moment; days: each day's highs)
try { const u = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')).usage; if (u && u.m === usage.m) usage = Object.assign(usage, u); } catch (e) {}
function useRoll() { const m = monthKey(), d = dayKey(); if (usage.m !== m) usage = { m, out: 0, in: 0, sec: 0, day: d, dayOut: 0, pkCpu: 0, pkCpuAt: 0, pkMem: 0, pkPl: 0, pkPlAt: 0, pkRm: 0, pkRmAt: 0, pkMv: 0, pkMvAt: 0, pkTh: 0, pkOut: 0, pkOutAt: 0, pkCtx: null, days: [] }; if (usage.day !== d) { usage.day = d; usage.dayOut = 0; } }
function useOut(n) { usage.out += n; usage.dayOut += n; netNow.out += n; }
function useIn(n) { usage.in += n; netNow.in += n; }
function useMerge(u) {   // a player's device remembers the counts from before the server restarted
  if (!u || u.m !== usage.m || typeof u.out !== 'number') return;
  usage.out = Math.max(usage.out, Math.min(u.out, 1e13)); usage.in = Math.max(usage.in, Math.min(+u.in || 0, 1e13)); usage.sec = Math.max(usage.sec, Math.min(+u.sec || 0, 31 * 86400));
  if (u.day === usage.day) usage.dayOut = Math.max(usage.dayOut, Math.min(+u.dayOut || 0, 1e13));
  if (+u.pkCpu > usage.pkCpu && +u.pkCpu < 5) { usage.pkCpu = +u.pkCpu; usage.pkCpuAt = +u.pkCpuAt || 0; usage.pkCtx = cleanCtx(u.pkCtx); }
  for (const [k, a, mx] of [['pkRm', 'pkRmAt', 1e4], ['pkMv', 'pkMvAt', 1e6], ['pkOut', 'pkOutAt', 1e10], ['pkTh', '', 1e6]]) if (+u[k] > (usage[k] || 0) && +u[k] < mx) { usage[k] = +u[k]; if (a) usage[a] = +u[a] || 0; }
  if (Array.isArray(u.days)) for (const e of u.days.slice(-40)) { const q = cleanDay(e); if (!q) continue; const i = usage.days.findIndex(x => x[0] === q[0]); if (i < 0) usage.days.push(q); else for (let k = 1; k < 5; k++) usage.days[i][k] = Math.max(usage.days[i][k], q[k]); }
  usage.days.sort((a, b) => a[0] < b[0] ? -1 : 1); if (usage.days.length > 31) usage.days.splice(0, usage.days.length - 31); if (+u.pkMem > usage.pkMem && +u.pkMem < 1e12) usage.pkMem = +u.pkMem; if ((u.pkPl | 0) > usage.pkPl && (u.pkPl | 0) < 10000) { usage.pkPl = u.pkPl | 0; usage.pkPlAt = +u.pkPlAt || 0; }
}
function movingMix() {   // (the busiest world at that moment: what kinds of things were moving, and how many near players or far away)
  let best = null; for (const r of rooms.values()) if (r.world && (!best || (r.world.nAct || 0) > (best.world.nAct || 0))) best = r;
  if (!best) return {};
  const k = [0, 0, 0, 0, 0, 0, 0, 0, 0], w = best.world; let near = 0, far = 0;
  for (const d of w.dyn) { if (d.nap || d.gone || d.burn > 0) continue; const i = d.kind | 0; if (i >= 0 && i < 9) k[i]++; if (d._far) far++; else near++; }
  return { mk: k, mn: near, mf: far, mp: best.priv ? 1 : 0, mt: w.dyn.length };
}
const cleanCtx = c => c && typeof c === 'object' ? { pl: Math.max(0, Math.min(1e4, c.pl | 0)), rm: Math.max(0, Math.min(1e4, c.rm | 0)), mv: Math.max(0, Math.min(1e6, c.mv | 0)), th: Math.max(0, Math.min(1e6, c.th | 0)), out: Math.max(0, Math.min(1e10, +c.out || 0)), lv: Math.max(0, Math.min(3, c.lv | 0)), ev: Array.isArray(c.ev) ? c.ev.filter(x => typeof x === 'string' && EV_OK.has(x)).slice(0, 4) : [], ...(Array.isArray(c.mk) && c.mk.length === 8 ? { mk: c.mk.map(x => Math.max(0, Math.min(1e6, x | 0))), mn: Math.max(0, Math.min(1e6, c.mn | 0)), mf: Math.max(0, Math.min(1e6, c.mf | 0)), mp: c.mp ? 1 : 0, mt: Math.max(0, Math.min(1e6, c.mt | 0)) } : {}) } : null;
const cleanDay = e => Array.isArray(e) && /^\d{4}-\d{2}-\d{2}$/.test(e[0]) && e[0].slice(0, 7) === usage.m ? [e[0], Math.max(0, Math.min(5, +e[1] || 0)), Math.max(0, Math.min(1e4, e[2] | 0)), Math.max(0, Math.min(1e6, e[3] | 0)), Math.max(0, Math.min(1e12, +e[4] || 0))] : null;   // [day, highest processor use, most players, most things moving, data sent]
/* What happened that takes the server a lot of work at once (a new map made, the worlds written down, players arriving), so the busiest moment can say why */
const EV_OK = new Set(['a new map was made', 'players arriving', 'the worlds were saved']);   // (the only things it ever says; anything else handed back by a device is dropped)
const busyEv = []; function noteEv(k) { busyEv.push([Date.now(), k]); if (busyEv.length > 60) busyEv.shift(); }
const ctxWin = [];   // (the last 10 seconds: players, worlds in use, things moving, things in the worlds, data out, to go with the 10-second processor figure)
function dayRec() { const d = usage.day; let e = usage.days[usage.days.length - 1]; if (!e || e[0] !== d) { e = [d, 0, 0, 0, 0]; usage.days.push(e); if (usage.days.length > 31) usage.days.shift(); } return e; }
const netNow = { out: 0, in: 0, t: Date.now(), rOut: 0, rIn: 0 };
const health = { tickMs: [], late: [], lastTick: Date.now(), cpu: 0, cpuNow: 0, cpuHist: [], cpuT: process.cpuUsage(), cpuAt: Date.now(), level: 0, levelAt: 0, awake: 0, physMs: 0, physAvg: 0 };
/* (v257) where the time goes, so a busy moment says why. The game runs on one thread (its "loop"): how much of each second it was busy is what decides whether play stays smooth
   (loop), whatever the machine has. The processor figure (cpu) is the whole server process, extra threads (tidying memory) included, against what the server is allowed (CPU_LIMIT).
   Each second: the world updates (tick: physics and sending), messages from players (msg, and which kinds took longest), tidying memory (gc), worlds put together (opens) */
const cost = { tick: 0, phys: 0, msg: 0, gc: 0, opens: 0, kinds: new Map(), relay: 0, open: 0, openT: 0, save: 0, web: 0, inTick: false };   /* (v304: also passing moves on, putting worlds together (and how much of that inside the world updates), saving files and web pages, for the usage book) */
let eluPrev = performance.eventLoopUtilization(); health.loop = 0; health.loopNow = 0; health.loopHist = [];
const CORES = Math.max(1, (() => { try { return require('os').cpus().length; } catch (e) { return 1; } })());
try { new (require('perf_hooks').PerformanceObserver)(l => { for (const e of l.getEntries()) cost.gc += e.duration; }).observe({ entryTypes: ['gc'] }); } catch (e) {}
function msgTimed(fn, ws) { return (raw, bin) => { const t0 = performance.now(); try { return fn(raw, bin); } finally { const ms = performance.now() - t0; cost.msg += ms; let k = 'position'; if (!bin) { const m = /"t":"([a-z0-9]{1,12})"/.exec(String(raw).slice(0, 48)); k = m ? m[1] : '?'; } if (ms > 0.2) cost.kinds.set(k, (cost.kinds.get(k) || 0) + ms); try { ubMsg(ws && ws._p, k, ms); } catch (e) {} } }; }   /* (v304: every message also goes into the usage book, by kind and by who sent it) */
/* How hard it works: measured every second, but judged over the last 10 seconds. A single second can jump high and fall straight back (a new map being made,
   the JavaScript engine tuning itself up, tidying memory), and that is not the server being overloaded.
   Levels: 0 everything at full quality. 1 players hear about the world 20 times a second instead of 30. 2 also 15 a second. 3 also the world worked out in
   steps half as fine. It goes down a level only when it is truly short of processor or falling behind, and back up as soon as there is room again. */
setInterval(() => {
  useRoll(); usage.sec += 1;
  const t = Date.now(), dt = (t - netNow.t) / 1000; netNow.rOut = netNow.out / dt; netNow.rIn = netNow.in / dt; netNow.out = netNow.in = 0; netNow.t = t;
  const c = process.cpuUsage(health.cpuT), w = (t - health.cpuAt) * 1000; health.cpuNow = w > 0 ? (c.user + c.system) / w : 0; health.cpuT = process.cpuUsage(); health.cpuAt = t;
  { const e = performance.eventLoopUtilization(eluPrev); eluPrev = performance.eventLoopUtilization(); health.loopAct = e.active || 0; health.loopNow = Math.max(0, Math.min(1, e.utilization || 0)); health.loopHist.push(health.loopNow); if (health.loopHist.length > 10) health.loopHist.shift(); health.loop = health.loopHist.reduce((a, b) => a + b, 0) / health.loopHist.length; }
  health.cpuHist.push(health.cpuNow); if (health.cpuHist.length > 10) health.cpuHist.shift();
  health.cpu = health.cpuHist.reduce((a, b) => a + b, 0) / health.cpuHist.length;
  health.physAvg += (health.physMs / Math.max(0.2, dt) / 1000 - health.physAvg) * 0.3; health.physMs = 0;
  const lateP = pct(health.late, 0.95), load = health.cpu / CPU_LIMIT, rss = process.memoryUsage().rss;
  { let rm = 0, mv = 0, th = 0; for (const r of rooms.values()) { if (r.players.size) rm++; if (r.world) { mv += r.world.nAct || 0; th += r.world.dyn.length; } }   // (how busy it is right now, every second)
    const ws1 = dt * 1000, kTop = [...cost.kinds].sort((a, b) => b[1] - a[1]).slice(0, 3);
    ctxWin.push({ pl: online, rm, mv, th, out: netNow.rOut, lp: health.loopNow, ct: cost.tick / ws1, cp: cost.phys / ws1, cm: cost.msg / ws1, cg: cost.gc / ws1, op: cost.opens, ck: kTop.map(q => [q[0], q[1] / ws1]) }); if (ctxWin.length > 10) ctxWin.shift();
    try { ubSecond(rm, mv, th); } catch (er) { errLog('usage book', er); }
    cost.tick = cost.phys = cost.msg = cost.gc = 0; cost.opens = 0; cost.kinds.clear(); cost.relay = cost.open = cost.openT = cost.save = cost.web = 0;
    if (rm > (usage.pkRm || 0)) { usage.pkRm = rm; usage.pkRmAt = t; } if (mv > (usage.pkMv || 0)) { usage.pkMv = mv; usage.pkMvAt = t; } if (th > (usage.pkTh || 0)) usage.pkTh = th; if (netNow.rOut > (usage.pkOut || 0) && process.uptime() > 30) { usage.pkOut = Math.round(netNow.rOut); usage.pkOutAt = t; }
    const e = dayRec(); if (online > e[2]) e[2] = online; if (mv > e[3]) e[3] = mv; e[4] = usage.dayOut;
    if (health.cpuHist.length >= 10 && process.uptime() > 30 && load > e[1]) e[1] = +load.toFixed(3); }
  if (health.cpuHist.length >= 10 && load > usage.pkCpu && process.uptime() > 30) {   // (this month's highest, over 10 seconds; not counting the first half minute after a start, which is the engine warming up)
    usage.pkCpu = +load.toFixed(3); usage.pkCpuAt = t;
    const mx = k => ctxWin.reduce((a, c) => Math.max(a, c[k]), 0), evs = [...new Set(busyEv.filter(q => t - q[0] < 12000).map(q => q[1]))];
    const av = k => +(ctxWin.reduce((a, c) => a + (c[k] || 0), 0) / Math.max(1, ctxWin.length)).toFixed(3), kk = new Map(); for (const c of ctxWin) for (const [k, v] of c.ck || []) kk.set(k, (kk.get(k) || 0) + v / ctxWin.length);
    usage.pkCtx = { pl: mx('pl'), rm: mx('rm'), mv: mx('mv'), th: mx('th'), out: Math.round(mx('out')), lv: health.level, ev: evs.slice(0, 4), ...movingMix(),
      lp: av('lp'), ct: av('ct'), cp: av('cp'), cm: av('cm'), cg: av('cg'), op: ctxWin.reduce((a, c) => a + (c.op || 0), 0), ck: [...kk].sort((a, b) => b[1] - a[1]).slice(0, 3).map(q => [q[0], +q[1].toFixed(3)]) };   // (what was going on at that moment, and v257: where the time went)
  }
  if (rss > usage.pkMem) usage.pkMem = rss;
  { const n = health.cpuHist.length, l3 = health.cpuHist.slice(-3).reduce((a, b) => a + b, 0) / Math.min(3, n || 1) / CPU_LIMIT, lt = health.late.slice(-60), lateNow = lt.length ? Math.max(...lt) : 0;
    const r3 = health.cpuHist.slice(-3).reduce((a, b) => a + b, 0) / Math.min(3, n || 1);   // (v228: how busy the one thread that runs the game is, whatever the machine says its limit is: over 80% of one processor and the physics gives way, so play stays smooth)
    const r1 = Math.max(n ? health.cpuHist[n - 1] : 0, health.loopNow || 0);   // (v257: or the game's own thread, if that is busier: it is what decides whether play stays smooth)   // (v229: the last second alone. A world opening with a whole pile to settle swamps the server at once: the physics gives way within a second or two, not only once the three-second average catches up)
    /* (v267: by the game's own thread alone. The whole process's figure also counts the threads that make maps on the side, and a map being made is not the game
       being busy: v266 slowed things down for it, and crates and balls dragged for no reason.) */
    const g1 = health.loopNow || 0, g3 = health.loop3 = ((health.loop3 || 0) * 2 + g1) / 3;
    if (g1 > 0.85) phys.bud = Math.max(BUD_MIN, phys.bud * 0.45);
    else if (g3 > 0.7 || lateNow > 25) phys.bud = Math.max(BUD_MIN, phys.bud * 0.7);
    else if (g3 < 0.55 && lateNow < 8) phys.bud = Math.min(BUD_TOP * Math.max(1, phys.busy), phys.bud * (g3 < 0.4 ? 1.5 : 1.15) + 10); }   // (plenty of room: back up quickly, so a big pile settles at full speed again)
  const down = lateP > 45 || ((health.loopNow || 0) > 0.9 && lateP > 12), up = lateP < 15 && (health.loopNow || 0) < 0.7;   // (v267: fewer updates a second only when the game's own thread is really behind, never because a map is being made on the side)
  if (down && t - health.levelAt > 3000 && health.level < 3) { health.level++; health.levelAt = t; }
  else if (up && t - health.levelAt > 6000 && health.level > 0) { health.level--; health.levelAt = t; }
  SIMDT = health.level >= 3 ? 1 / 60 : 1 / 120;
}, 1000).unref();
const sendEvery = () => health.level >= 2 ? 4 : health.level >= 1 ? 3 : 2;   // (in 60ths of a second: 30, 20 or 15 updates a second)
function pct(a, q) { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(b.length * q))]; }
function statusNow() {
  useRoll();
  const t = Date.now(), d = new Date(t), dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(), dayN = d.getUTCDate() - 1 + (d.getUTCHours() * 3600 + d.getUTCMinutes() * 60) / 86400;
  const bwLimit = BW_GB * 1073741824, daysLeft = Math.max(0.01, dim - dayN), perDay = usage.out / Math.max(0.25, dayN), lasts = perDay > 0 ? (bwLimit - usage.out) / perDay : 999;
  const tickMs = health.tickMs.length ? health.tickMs.reduce((x, y) => x + y, 0) / health.tickMs.length : 0, lateP = pct(health.late, 0.95), load = health.cpu / CPU_LIMIT, rss = process.memoryUsage().rss;
  const bwPct = usage.out / bwLimit, hrsPct = usage.sec / 3600 / HOURS_LIMIT, stale = t - health.lastTick;
  let rating = 'good', why = 'Running smoothly';
  if (lateP > 40 || (CPU_KNOWN && load > 0.9) || rss > MEM_LIMIT * 0.85) { rating = 'bad'; why = load > 0.9 ? 'Working at the edge of what this server is allowed to use' : rss > MEM_LIMIT * 0.85 ? 'Nearly out of memory' : 'Running a little behind'; }
  if (lateP > 100 || (CPU_KNOWN && load > 1.2)) { rating = 'really bad'; why = 'Falling behind: things in the world can look laggy'; }
  if (PAID && bwPct >= 1 && rating === 'good') { rating = 'bad'; why = 'Over the ' + BW_GB + ' GB of data set for this month (BANDWIDTH_GB): check the host\'s dashboard for extra charges'; }
  if (lateP > 300 || (bwPct >= 1 && !PAID) || hrsPct >= 1 || rss > MEM_LIMIT * 0.97) { rating = 'unusable'; why = bwPct >= 1 && !PAID ? 'Out of data for this month: a free server can be stopped when it goes over' : hrsPct >= 1 ? 'Out of server hours for this month' : rss > MEM_LIMIT * 0.97 ? 'Out of memory' : 'Far behind: the game will be very laggy'; }
  if (stale > 2000) { rating = 'frozen'; why = 'The world has not moved for ' + Math.round(stale / 1000) + ' s'; }
  let awake = 0, things = 0; for (const r of rooms.values()) if (r.world) { things += r.world.dyn.length; awake += r.world.nAct || 0; }
  return { v: GAME_V, rating, why, level: health.level, now: t, month: usage.m, daysInMonth: dim, daysLeft: +daysLeft.toFixed(2),
    bandwidth: { used: usage.out, limit: bwLimit, inUsed: usage.in, today: usage.dayOut, perDayLeft: Math.max(0, (bwLimit - usage.out) / daysLeft), perDayAvg: perDay, lastsDays: +lasts.toFixed(1), outPerSec: Math.round(netNow.rOut), inPerSec: Math.round(netNow.rIn) },
    hours: { used: +(usage.sec / 3600).toFixed(2), limit: HOURS_LIMIT, upSec: Math.round(process.uptime()) },
    cpu: { used: +health.cpu.toFixed(4), now: +health.cpuNow.toFixed(4), limit: CPU_LIMIT, known: CPU_KNOWN, loop: +health.loop.toFixed(4), loopNow: +health.loopNow.toFixed(4), cores: CORES }, mem: { used: rss, limit: MEM_LIMIT },
    peaks: { players: usage.pkPl, playersAt: usage.pkPlAt, cpu: usage.pkCpu, cpuAt: usage.pkCpuAt, mem: Math.max(usage.pkMem, rss), worlds: usage.pkRm || 0, worldsAt: usage.pkRmAt || 0, moving: usage.pkMv || 0, movingAt: usage.pkMvAt || 0, things: usage.pkTh || 0, outPerSec: usage.pkOut || 0, outAt: usage.pkOutAt || 0, ctx: usage.pkCtx || null }, days: usage.days || [], record: peak,
    capacity: { total: MAX_TOTAL, perWorld: MAX_PLAYERS, fullQuality: Math.max(1, Math.round(CPU_EFF * 36)) },
    tick: { ms: +tickMs.toFixed(2), budget: TICK_MS, lateMs: +lateP.toFixed(1), step: SIMDT > 0.01 ? 60 : 120 },
    drops: Object.assign({ since: DROPS0 }, DROPS), players: online, maxPlayers: MAX_TOTAL, perWorld: MAX_PLAYERS, physBudget: physBudget(), physCostMs: +phys.cost.toFixed(4), rooms: [...rooms.values()].filter(r => r.players.size).length, things, moving: awake };
}

/* ---------- tracking links (two players tracking each other) ----------
   A device keeps a private random code. Others only ever see a one-way hash of it (the "pub" id), so the code can't be copied.
   Links are mutual and belong to the device, not the name, so they survive coming back later. */
const HEX = /^#[0-9a-f]{6}$/i;
const cleanName = n => P.nameClean(n);   // blank is allowed (v273: the rule is in physics.js, the same on every device: letters, numbers, a space, _ and - only)
const cleanColor = (c, d) => (HEX.test(c) ? c : d);
const cleanBs = a => Array.isArray(a) && a.length >= 3 ? [Math.max(0, Math.min(50, a[0] | 0)), Math.max(0, Math.min(3000, a[1] | 0)), Math.max(0, Math.min(1000000, a[2] | 0))].concat(a.length >= 4 ? [(a[3] | 0) & 7] : []) : undefined;   /* (v273: maps beaten, by kind: classic (of 50), unique, worlds) */
const cleanPat = p => { p = p | 0; return p >= 0 && p < PATTERNS ? p : 0; };

const ADJ = ['Bouncy', 'Zippy', 'Wobbly', 'Sneaky', 'Jolly', 'Fuzzy', 'Speedy', 'Cosmic', 'Mighty', 'Dizzy', 'Cheeky', 'Rowdy', 'Lucky', 'Sunny'], NOUN = ['Fox', 'Owl', 'Bean', 'Pebble', 'Comet', 'Waffle', 'Otter', 'Yeti', 'Moose', 'Panda', 'Gecko', 'Robin', 'Mango', 'Pickle'];
const randomName = () => { for (let i = 0; i < 20; i++) { const n = ADJ[Math.random() * ADJ.length | 0] + NOUN[Math.random() * NOUN.length | 0]; if (n.length <= 12) return n; } return 'Rollie'; };
const PUB = /^[0-9a-f]{16}$/, DEV = /^[A-Za-z0-9_-]{16,64}$/;
const pubOf = dev => crypto.createHash('sha256').update('ballpit:' + dev).digest('hex').slice(0, 16);
const links = new Map();      // pub -> Set(pub)
const gone = new Map();       // pub -> Set(pub): someone ended a link while this device was away
const claimsOf = new Map();   // pub -> Set(pub): what each device says it is linked to (lets links rebuild after a server restart)
const byPub = new Map();      // pub -> connected player
const pend = new Map();       // "from>to" -> { t }
const news = new Map();       // pub -> [{ p, ok, t }]: answers to this player's friend requests that came while they were away (yes or not now), kept until their device says it has seen them
let linksDirty = false, knownDirty = false, linksSavedAt = 0;   // (knownDirty: only when people were last seen or their colours changed. That is written out at most every 5 minutes, so players arriving cost the server almost nothing)
const DAY = 24 * 3600 * 1000, REQ_TTL = 3 * DAY;   // a friend request waits three days for an answer, then it is dropped
const blocks = new Map();     // pub -> Set(pub): people this player has blocked (no requests, no messages, no chat from them)
const pairT = new Map();      // "a|b" (sorted) -> { s: when they became friends, m: when one last messaged the other }
const pairK = (a, b) => a < b ? a + '|' + b : b + '|' + a;
const pairOf = (a, b) => { const k = pairK(a, b); let v = pairT.get(k); if (!v) pairT.set(k, v = { s: 0, m: 0 }); return v; };
const blocked = (a, b) => { const x = blocks.get(a), y = blocks.get(b); return !!((x && x.has(b)) || (y && y.has(a))); };   // (either one blocked the other)
const SHARE_DEF = { on: 1, last: 1, beat: 1, fr: 1, since: 1 };   // what other players may see besides your name and your ball (all on unless you turn them off)
const shareOf = pub => { const k = known.get(pub); return Object.assign({}, SHARE_DEF, (k && k.share) || {}); };
/* (v283) when a player was born, and a parent's lock. bd: [year, month or 0, day or 0, when the month and day were last set, 1 if they have been changed since they were first given].
   kid: { s: the salt their device hashes the password with, ss: ours, h: scrypt of what the device sends }: the password itself is never here, nor on the device */
/* (v284) a private game's time of day, as its maker set it, for the guests' skies: [0 the clock's, 1 morning, 2 midday, 3 night, 4 a day and night of its own, minutes a day lasts, where the morning ends, where the day ends (parts of 1000)] */
const moOf = v => v === 0 || v === 1 ? v : null;   /* (v308: a private game's Monsters switch: 1 on, 0 off, null as the public game has them) */
const dyOf = v => Array.isArray(v) && v.length >= 4 && v.length <= 8 && v.every(x => Number.isFinite(+x)) ? [Math.max(0, Math.min(4, v[0] | 0)), Math.max(1, Math.min(1440, v[1] | 0)), Math.max(20, Math.min(940, v[2] | 0)), Math.max(40, Math.min(980, v[3] | 0)), v.length > 4 ? Math.max(0, Math.min(1000, v[4] | 0)) : Math.round(P.DAY_ST * 1000)] : null;   /* (v316: [4] where each day starts, parts of 1000) */
const cleanBd = v => Array.isArray(v) && v.length >= 3 && v[0] >= 1900 && v[0] <= 2200 && v[1] >= 0 && v[1] <= 12 && v[2] >= 0 && v[2] <= 31 ? [v[0] | 0, v[1] | 0, v[2] | 0, Math.max(0, +v[3] || 0), v[4] ? 1 : 0] : undefined;
const cleanKid = v => v && typeof v === 'object' && /^[0-9a-f]{16,64}$/.test(v.s || '') && /^[0-9a-f]{16,64}$/.test(v.ss || '') && /^[0-9a-f]{64}$/.test(v.h || '') ? { s: v.s, ss: v.ss, h: v.h } : undefined;
const known = new Map();      // pub -> { name, color, last, nameAt }: everyone who has ever been here, so they can be searched for later
const CODE_CH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // short codes skip look-alike letters (no I, L, O, 0, 1)
/* (v273) A friend number belongs to one profile and to nobody else, ever. A profile is the secret a device made for itself (it travels in a backup, so loading a
   backup anywhere is the same profile again: same number, same friends, same everything). The number used to be worked out from the profile alone, and two
   different profiles could land on the same one (by chance, or on purpose: it takes a computer minutes to make a profile whose number matches somebody's).
   Now the server keeps a register: the first profile to have a number keeps it; any other profile that would get the same one gets another. It is kept with
   each remembered player (known.code), so a restart changes nothing. Nobody can ask for a number: it only ever comes from the server. */
const codeReg = new Map();   // number -> the profile that has it
function codeFor(pub) {
  if (!pub || !PUB.test(pub)) return '';
  const k = known.get(pub); if (k && k.code && codeReg.get(k.code) === pub) return k.code;
  { const c0 = codeTmp.get(pub); if (!k && c0 && codeReg.get(c0) === pub) return c0; }
  let c = k && k.code && !codeReg.has(k.code) ? k.code : codeOf(pub), n = 0;
  while (codeReg.has(c) && codeReg.get(c) !== pub && n < 200) { n++; c = codeOf(crypto.createHash('sha256').update('code:' + pub + ':' + n).digest('hex').slice(0, 16)); }
  codeReg.set(c, pub); if (k) { if (k.code !== c) { k.code = c; knownDirty = true; linksDirty = true; } } else { codeTmp.set(pub, c); if (codeTmp.size > 50000) { const f = codeTmp.keys().next().value; if (codeReg.get(codeTmp.get(f)) === f) codeReg.delete(codeTmp.get(f)); codeTmp.delete(f); } }
  return c;
}
const codeTmp = new Map();   // (profiles the server holds nothing else about: their number, while it runs)
function codeBoot() {   // after the server's files are read: everybody remembered takes their number back, the one who has been here longest first
  codeReg.clear(); const L = [...known.entries()].sort((a, b) => (a[1].first || 0) - (b[1].first || 0));
  for (const [pub, k] of L) if (k.code && /^[A-Z2-9]{6}$/.test(k.code) && !codeReg.has(k.code)) codeReg.set(k.code, pub); else if (k.code) k.code = undefined;
  for (const [pub] of L) codeFor(pub);
}
function codeOf(pub) { let n = BigInt('0x' + pub.slice(0, 12)), c = ''; for (let i = 0; i < 6; i++) { c = CODE_CH[Number(n % 31n)] + c; n /= 31n; } return c; }
/* ---------- notifications to phones and computers (Web Push), written with Node's own crypto so nothing extra needs installing ----------
   A device that wants them sends its address ("subscription") and what it wants. Only devices that are not connected right now are pushed to:
   anybody who is in the game gets the same news inside the game. Subscriptions are rebuilt by each device whenever it connects. */
const https = require('https');
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const pushSubs = new Map();   // pub -> { ep, p, a, f, r, i, m, mu: [muted friend pubs], t }
let vapid = null;             // { pub: base64url public key, key: private KeyObject, priv: base64url d }
function makeVapid(pubB64, privB64) {
  try {
    const pub = unb64u(pubB64), d = unb64u(privB64); if (pub.length !== 65 || pub[0] !== 4 || d.length !== 32) return null;
    const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33)), d: b64u(d) }, format: 'jwk' });
    return { pub: b64u(pub), key, priv: b64u(d) };
  } catch (e) { return null; }
}
function newVapid() {
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), j = kp.privateKey.export({ format: 'jwk' });
  return makeVapid(b64u(Buffer.concat([Buffer.from([4]), unb64u(j.x), unb64u(j.y)])), j.d);
}
const PUSH_HOST = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com|mozilla\.com)$/i;
const okPushUrl = u => { try { const x = new URL(u); return process.env.PUSH_ALLOW_ANY === '1' || (x.protocol === 'https:' && PUSH_HOST.test(x.hostname) && String(u).length < 700); } catch (e) { return false; } };
function pushBody(sub, text) {   // RFC 8291 (aes128gcm): the message only the device can read
  const ua = unb64u(sub.p), auth = unb64u(sub.a), ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), secret = ecdh.computeSecret(ua), salt = crypto.randomBytes(16);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)), nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce), ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const hdr = Buffer.alloc(21); salt.copy(hdr, 0); hdr.writeUInt32BE(4096, 16); hdr[20] = asPub.length;
  return Buffer.concat([hdr, asPub, ct]);
}
function sendPush(pub, payload) {
  const sub = pushSubs.get(pub); if (!sub || !vapid) return;
  let u; try { u = new URL(sub.ep); } catch (e) { pushSubs.delete(pub); return; }
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), claims = b64u(JSON.stringify({ aud: u.origin, exp: now + 12 * 3600, sub: process.env.VAPID_SUBJECT || 'https://ballpit.party' }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + claims), { key: vapid.key, dsaEncoding: 'ieee-p1363' });
  let body; try { body = pushBody(sub, JSON.stringify(payload)); } catch (e) { return; }
  const rq = (u.protocol === 'http:' ? http : https).request({ method: 'POST', hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, timeout: 8000, headers: { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', 'Content-Length': body.length, TTL: '3600', Urgency: 'normal', Authorization: 'vapid t=' + head + '.' + claims + '.' + b64u(sig) + ', k=' + vapid.pub } }, res => {
    res.resume(); if (res.statusCode === 404 || res.statusCode === 410) { if (pushSubs.get(pub) === sub) { pushSubs.delete(pub); linksDirty = true; } }
  });
  rq.on('error', () => {}); rq.on('timeout', () => rq.destroy()); rq.end(body);
}
const pushLast = new Map();   // pub + tag -> time: the same news is not pushed again and again
/* Quiet hours: a player can choose a stretch of the day (in their own time zone) with no notifications, for the night */
function cleanQuiet(q) {
  if (!q || typeof q !== 'object') return null; const a = q.a | 0, b = q.b | 0, tz = typeof q.tz === 'string' ? q.tz.slice(0, 64) : '';
  if (a < 0 || a > 1439 || b < 0 || b > 1439 || a === b) return null;
  let ok = ''; if (tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); ok = tz; } catch (e) {} }
  return { a, b, tz: ok, off: Math.max(-900, Math.min(900, q.off | 0)) };
}
function quietNow(q) {   // is it within their quiet hours, where they are?
  if (!q) return false; let m;
  try { if (q.tz) { const f = new Intl.DateTimeFormat('en-US', { timeZone: q.tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date()); m = (+f.find(x => x.type === 'hour').value % 24) * 60 + +f.find(x => x.type === 'minute').value; } } catch (e) {}
  if (m === undefined) { const d = new Date(Date.now() - q.off * 60000); m = d.getUTCHours() * 60 + d.getUTCMinutes(); }   // (no time zone name: by the clock offset the device gave)
  return q.a < q.b ? m >= q.a && m < q.b : m >= q.a || m < q.b;   // (a stretch over midnight, like 22:00 to 07:00, too)
}
function pushTo(pub, kind, n, tag, from) {   // kind: 'f' friends online, 'r' friend requests, 'i' invites, 'm' new map, 'e' nobody playing (dev mode), 's' a map shared with you, 'j' a friend asks to join your game, 'b' a bug you reported is fixed, 'g' a gift, 'x' a new bug report (devs). Only to devices that are not connected right now.
  const sub = pushSubs.get(pub), here = byPub.get(pub); if (!sub || !(kind === 'd' ? sub.d !== 0 : sub[kind]) || (live(here) && !here.hidden) || (from && kind !== 'd' && sub.mu && sub.mu.indexOf(from) >= 0) || (from && kind === 'd' && sub.mm && sub.mm.indexOf(from) >= 0) || quietNow(sub.q)) return;
  const k = pub + tag, t = Date.now(), gap = kind === 'f' ? 20 * 60000 : kind === 'm' ? 60 * 60000 : kind === 'd' ? 60000 : kind === 'e' ? 0 : 30000;   /* ('e', nobody playing: its own rule decides, once each time everyone has left) */ if (t - (pushLast.get(k) || 0) < gap) return; pushLast.set(k, t);   // (v256: this rule had been hidden inside the comment before it since it was written, so the same notification could come again and again)
  if (pushLast.size > 4000) { for (const [kk, v] of pushLast) if (t - v > 3600000) pushLast.delete(kk); }
  sendPush(pub, sub.u ? { title: 'ballpit.party', body: 'Something new is waiting for you', tag } : { title: String(n[0]).slice(0, 60), body: String(n[1]).slice(0, 100), tag });
}

/* "Nobody is playing" (a notification the game's maker turns on in dev mode): when the last player leaves every world, they are told once. Not again until
   somebody comes into a world and everyone has left again. Their own game does not count. (It waits a few seconds first, so a player whose connection
   blinks, or a game that restarts, is not taken for everyone leaving) */
const EMPTY_FOR = +process.env.EMPTY_FOR_MS || 15000, emptyWatch = new Map();   // pub -> { armed, since }
function emptyTick() {
  const now = Date.now();
  const want = new Set(); pushSubs.forEach((sub, pub) => { if (sub.e) want.add(pub); }); for (const [pub, q] of byPub) if (q.devEmpty && live(q)) want.add(pub);   // (asked for it: with notifications, or while the game is open)
  for (const k of emptyWatch.keys()) if (!want.has(k)) emptyWatch.delete(k);
  want.forEach(pub => {
    let w = emptyWatch.get(pub); if (!w) { w = { armed: false, since: 0 }; emptyWatch.set(pub, w); }
    const me = byPub.get(pub), others = Math.max(0, online - (me && me.room ? 1 : 0));
    if (others > 0) { w.armed = true; w.since = 0; return; }   // somebody is playing: the next time everyone has left, say so
    if (!w.armed) return; if (!w.since) w.since = now;
    if (now - w.since < EMPTY_FOR) return;
    w.armed = false; w.since = 0;   // (said once: not again until somebody plays and leaves again)
    if (live(me) && !me.hidden) send(me, { t: 'devempty' });   // (looking at the game: it says so there)
    else if (pushSubs.has(pub)) pushTo(pub, 'e', ['Nobody is playing', 'Every world is empty: a good time to update the game'], 'empty');
  });
}
setInterval(() => { try { emptyTick(); } catch (e) {} }, +process.env.EMPTY_TICK_MS || 3000).unref();
try {
  const o = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
  for (const k in (o.links || {})) if (PUB.test(k)) links.set(k, new Set((o.links[k] || []).filter(v => PUB.test(v)).slice(0, MAX_LINKS)));
  for (const k in (o.gone || {})) if (PUB.test(k)) gone.set(k, new Set((o.gone[k] || []).filter(v => PUB.test(v)).slice(0, 50)));
  for (const k in (o.claims || {})) if (PUB.test(k)) claimsOf.set(k, new Set((o.claims[k] || []).filter(v => PUB.test(v)).slice(0, MAX_LINKS)));   // (who each player says their friends are, so friendships rebuild after a restart even when the two come back at different times)
  for (const k in (o.known || {})) if (PUB.test(k)) { const v = o.known[k] || {}; known.set(k, { name: cleanName(v.name), color: HEX.test(v.color) ? v.color : '#ff4d4d', color2: HEX.test(v.color2) ? v.color2 : '#ffffff', pat: cleanPat(v.pat), last: +v.last || 0, nameAt: +v.nameAt || 0, first: +v.first || +v.last || Date.now(), ach: Array.isArray(v.ach) ? v.ach.filter(okAch).slice(0, ACH_MAX) : undefined, noChat: v.noChat ? 1 : 0, firstEst: v.first ? (v.firstEst ? 1 : 0) : 1, share: v.share && typeof v.share === 'object' ? cleanShare(v.share) : undefined, played: v.played === undefined ? 1 : v.played ? 1 : 0, beat: Math.max(0, Math.min(999, v.beat | 0)), bs: cleanBs(v.bs), code: typeof v.code === 'string' && /^[A-Z2-9]{6}$/.test(v.code) ? v.code : undefined, wc: Math.max(0, Math.min(1e9, Math.floor(+v.wc) || 0)), wg: Math.max(0, Math.min(1e9, Math.floor(+v.wg) || 0)), wi: v.wi ? 1 : 0, wAt: Math.max(0, +v.wAt || 0), wch: typeof v.wch === 'string' ? ['inf', 'nc', 'mon'].filter(x => v.wch.split(',').includes(x)).join(',') : '', wpre: Array.isArray(v.wpre) && v.wpre.length === 2 && v.wpre.every(x => +x >= 0) ? v.wpre.map(x => Math.min(1e9, Math.floor(+x) || 0)) : null, bd: cleanBd(v.bd), kid: cleanKid(v.kid), bdChg: Number.isFinite(+v.bdChg) && +v.bdChg > 0 ? +v.bdChg : undefined }); }
  for (const k in (o.blocks || {})) if (PUB.test(k)) blocks.set(k, new Set((o.blocks[k] || []).filter(v => PUB.test(v)).slice(0, 200)));
  for (const k in (o.pairs || {})) if (/^[0-9a-f]{16}\|[0-9a-f]{16}$/.test(k)) { const v = o.pairs[k] || {}; pairT.set(k, { s: +v.s || 0, m: +v.m || 0, c: +v.c || 0 }); }
  for (const e of (o.pend || [])) if (Array.isArray(e) && /^[0-9a-f]{16}>[0-9a-f]{16}$/.test(e[0]) && Date.now() - e[1] < REQ_TTL) pend.set(e[0], { t: +e[1] });
  if (o.vapid && o.vapid.pub && o.vapid.priv) vapid = makeVapid(o.vapid.pub, o.vapid.priv);
  for (const k in (o.push || {})) if (PUB.test(k) && o.push[k] && okPushUrl(o.push[k].ep)) { const v = o.push[k]; pushSubs.set(k, { ep: String(v.ep), p: String(v.p).slice(0, 100), a: String(v.a).slice(0, 40), f: v.f ? 1 : 0, r: v.r ? 1 : 0, i: v.i ? 1 : 0, m: v.m ? 1 : 0, e: v.e ? 1 : 0, d: v.d === 0 ? 0 : 1, mu: Array.isArray(v.mu) ? v.mu.filter(x => PUB.test(x)).slice(0, 500) : [], mm: Array.isArray(v.mm) ? v.mm.filter(x => PUB.test(x)).slice(0, 500) : [], q: cleanQuiet(v.q), t: +v.t || 0, u: v.u ? 1 : 0 }); }
  for (const e of (o.news || [])) if (Array.isArray(e) && PUB.test(e[0]) && Array.isArray(e[1])) news.set(e[0], e[1].filter(x => x && PUB.test(x.p) && Date.now() - x.t < REQ_TTL).map(x => ({ p: x.p, ok: x.ok ? 1 : 0, t: +x.t })).slice(-30));
  console.log('Restored ' + known.size + ' players, ' + [...links.values()].reduce((a, v) => a + v.size, 0) / 2 + ' friendships, ' + pend.size + ' waiting requests, from ' + LINKS_FILE);
} catch (e) {}
try { codeBoot(); } catch (e) { console.log('friend numbers could not be put in order: ' + (e && e.message)); }   /* (v273: everybody remembered takes their friend number back) */
{ const ev = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY ? makeVapid(process.env.VAPID_PUBLIC_KEY.trim(), process.env.VAPID_PRIVATE_KEY.trim()) : null;
  let dv = null; const seed = process.env.VAPID_SEED || process.env.RENDER_SERVICE_ID || process.env.RENDER_EXTERNAL_HOSTNAME;
  if (seed) { try { const d = crypto.createHash('sha256').update('ballpit-vapid:' + seed).digest(), e = crypto.createECDH('prime256v1'); e.setPrivateKey(d); dv = makeVapid(b64u(e.getPublicKey()), b64u(d)); } catch (x) { dv = null; } }   // (the same keys every time this server starts, even with nothing saved: phones signed up for notifications keep getting them)
  if (ev) vapid = ev; else if (dv) vapid = dv; else if (!vapid) { vapid = newVapid(); linksDirty = true; } }   // (keys from the settings win; otherwise they are made once and kept with the saved links)
function saveLinks(sync) {
  if (knownDirty && (sync || Date.now() - linksSavedAt > 5 * 60000)) linksDirty = true;
  if (!linksDirty) return; linksDirty = false; knownDirty = false; linksSavedAt = Date.now();
  // keep only what is needed: people not seen for 30 days (and not tied to a friend link or a waiting request) are forgotten
  // (v235: everybody who has played or picked a name is remembered for a year after they were last here; somebody who only opened the page, for 30 days. Nobody that anybody has as a friend, or has a request waiting with, is ever forgotten)
  { const old = Date.now() - STALE_MS, yr = Date.now() - KEEP_MS, need = new Set(); links.forEach((v, k) => { if (v.size) { need.add(k); v.forEach(x => need.add(x)); } }); pend.forEach((v, k) => { const p2 = k.split('>'); need.add(p2[0]); need.add(p2[1]); }); news.forEach((v, k) => { need.add(k); v.forEach(x => need.add(x.p)); });
    known.forEach((v, k) => { if (((v.played || v.name) ? v.last < yr : v.last < old) && !need.has(k) && !byPub.has(k)) { known.delete(k); pushSubs.delete(k); blocks.delete(k); gone.delete(k); claimsOf.delete(k); try { fs.unlink(acctFile(k), () => {}); } catch (e) {} } }); }   // (and what was kept for them goes with them: their notifications, their block list)   // (not seen for a month: forgotten, unless somebody has them as a friend or is waiting on a request with them. Their friends keep them)   // (everybody who has really played is kept for good; somebody who only opened the page for a moment is forgotten after a day)
  { let room = KNOWN_MAX; try { if (fs.statfsSync) { const st = fs.statfsSync(path.dirname(LINKS_FILE)); if (st.bavail * st.bsize < 150e6) room = Math.max(1000, Math.floor(known.size * 0.9)); } } catch (e) {}   // (out of room: the disk nearly full, or more players than the ceiling. Then the ones gone longest go first, never anybody's friend)
  if (known.size > room) { const need = new Set(); links.forEach((v, k) => { if (v.size) { need.add(k); v.forEach(x => need.add(x)); } }); [...known.entries()].filter(e => !need.has(e[0]) && !byPub.has(e[0])).sort((a, b) => a[1].last - b[1].last).slice(0, known.size - room).forEach(e => known.delete(e[0])); } }   // (a safety ceiling that never drops anybody's friend)
  const o = { links: {}, gone: {}, known: {}, pend: [...pend.entries()].map(e => [e[0], e[1].t]), news: [...news.entries()].filter(e => e[1].length), vapid: vapid ? { pub: vapid.pub, priv: vapid.priv } : undefined, push: Object.fromEntries(pushSubs) };
  o.blocks = {}; blocks.forEach((v, k) => { if (v.size) o.blocks[k] = [...v]; });
  o.pairs = {}; pairT.forEach((v, k) => { const [a, b] = k.split('|'); if ((links.get(a) && links.get(a).has(b)) || v.m > Date.now() - STALE_MS) o.pairs[k] = v; });   // (kept while they are friends)
  links.forEach((v, k) => { if (v.size) o.links[k] = [...v]; }); gone.forEach((v, k) => { if (v.size) o.gone[k] = [...v]; }); known.forEach((v, k) => { o.known[k] = v; });
  o.claims = {}; claimsOf.forEach((v, k) => { if (v.size && known.has(k)) o.claims[k] = [...v]; });
  const s = JSON.stringify(o);
  try {   /* written to a side file first and then swapped in, so a restart in the middle of saving can never leave a half-written list */
    const tmp = LINKS_FILE + '.tmp';
    if (sync) { fs.writeFileSync(tmp, s); fs.renameSync(tmp, LINKS_FILE); } else fs.writeFile(tmp, s, er => { if (!er) fs.rename(tmp, LINKS_FILE, () => {}); });
  } catch (e) {}
}
const linkSet = pub => { let s = links.get(pub); if (!s) links.set(pub, s = new Set()); return s; };
function addLink(a, b) { if (blocked(a, b)) return; if (!linkSet(a).has(b)) pairOf(a, b).s = Date.now(); linkSet(a).add(b); linkSet(b).add(a); linksDirty = true; }
function dropLink(a, b) { const sa = links.get(a), sb = links.get(b); if (sa) sa.delete(b); if (sb) sb.delete(a); linksDirty = true; dropShares(a, b); dropDms(a, b); }
/* ---------- sharing maps: a player sends their version of one of their private maps to friends. The server holds it (on disk) until each friend
   answers, for up to three days like a friend request, and only ever hands it to that friend ---------- */
const SHARE_FILE = process.env.SHARE_FILE || path.join(path.dirname(LINKS_FILE), 'shares.json');
const SHARE_TTL = +process.env.SHARE_TTL_MS || 3 * DAY, SHARE_MAX = 1500000, SHARE_PER_TO = 20, SHARE_ALL = 150 * 1000 * 1000;
const shares = new Map(), shRes = new Map(); let sharesDirty = false;   // shRes: answers (saved, not saved, ran out) waiting for the one who shared, until they come back
try { const o = JSON.parse(fs.readFileSync(SHARE_FILE, 'utf8')); for (const k in (o && o.res) || {}) if (PUB.test(k) && Array.isArray(o.res[k])) shRes.set(k, o.res[k].filter(x => x && PUB.test(x.pub || '') && Date.now() - x.t < SHARE_TTL + DAY).slice(-40)); for (const v of (o && Array.isArray(o.list) ? o.list : [])) if (v && typeof v.id === 'string' && PUB.test(v.from || '') && PUB.test(v.to || '') && typeof v.data === 'string' && Date.now() - v.t < SHARE_TTL) shares.set(v.id, v); console.log('Restored ' + shares.size + ' shared maps'); } catch (e) {}
function shTell(from, r) {   // tell the one who shared what happened: now if they are on, or the next time they come on
  const q = byPub.get(from); if (live(q)) { send(q, Object.assign({ t: 'shres' }, r)); return; }
  const l = shRes.get(from) || []; l.push(Object.assign({}, r, { t: Date.now() })); shRes.set(from, l.slice(-40)); sharesDirty = true;
}
function saveShares() {
  const now = Date.now(); for (const [id, v] of shares) if (now - v.t > SHARE_TTL) { shares.delete(id); sharesDirty = true; if (!blocked(v.from, v.to)) shTell(v.from, { pub: v.to, name: peerInfo(v.to).name || '', idx: v.idx, ok: -1 }); }   // (nobody answered in time: the one who shared is told)
  for (const [k, l] of shRes) { const n = l.filter(x => now - x.t < SHARE_TTL + DAY); if (n.length !== l.length) { sharesDirty = true; if (n.length) shRes.set(k, n); else shRes.delete(k); } }
  if (!sharesDirty) return; sharesDirty = false;
  try { const tmp = SHARE_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ list: [...shares.values()], res: Object.fromEntries(shRes) })); fs.renameSync(tmp, SHARE_FILE); } catch (e) { console.warn('could not save shares: ' + e.message); }
}
setInterval(saveShares, 20000);
function dropShares(a, b) { for (const [id, v] of shares) if ((v.from === a && v.to === b) || (v.from === b && v.to === a)) { shares.delete(id); sharesDirty = true; } }
const shareMeta = v => ({ id: v.id, from: v.from, name: (byPub.get(v.from) || {}).name || v.fromName || '', idx: v.idx, n: v.n, t: v.t, exp: v.t + SHARE_TTL });
/* ---------- messages between friends: a friend who is not on gets them the next time they come on (kept until then, however long that is; at most 50 waiting from each friend) ---------- */
/* (v235) messages between players are kept encrypted on the server's disk (AES-256-GCM): the waiting ones and the history. The key is in its own file beside
   them (chatkey.json, only the server may read it), or comes from CHAT_KEY (64 hex characters). On their way, messages go over https/wss like everything else. */
const CHATKEY_FILE = process.env.CHATKEY_FILE || path.join(path.dirname(LINKS_FILE), 'chatkey.json');
const chatKey = (() => { const ev = String(process.env.CHAT_KEY || '').trim(); if (/^[0-9a-f]{64}$/i.test(ev)) return Buffer.from(ev, 'hex');
  try { const o = JSON.parse(fs.readFileSync(CHATKEY_FILE, 'utf8')); if (o && /^[0-9a-f]{64}$/.test(o.k)) return Buffer.from(o.k, 'hex'); } catch (e) {}
  const k = crypto.randomBytes(32); try { fs.mkdirSync(path.dirname(CHATKEY_FILE), { recursive: true }); fs.writeFileSync(CHATKEY_FILE, JSON.stringify({ k: k.toString('hex') }), { mode: 0o600 }); } catch (e) { console.log('could not keep the chat key: ' + e.message); } return k; })();
const sealJ = s => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chatKey, iv), d = Buffer.concat([c.update(s, 'utf8'), c.final()]); return JSON.stringify({ enc: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), d: d.toString('base64') }); };
function openJ(file) {   // a saved file, encrypted or (from before) not. One that cannot be opened is set aside, never written over
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { o: null, plain: false }; }
  const o = JSON.parse(raw); if (!o || o.enc !== 1) return { o, plain: true };
  try { const dc = crypto.createDecipheriv('aes-256-gcm', chatKey, Buffer.from(o.iv, 'base64')); dc.setAuthTag(Buffer.from(o.tag, 'base64')); return { o: JSON.parse(Buffer.concat([dc.update(Buffer.from(o.d, 'base64')), dc.final()]).toString('utf8')), plain: false }; }
  catch (e) { const keep = file + '.locked-' + Date.now(); try { fs.renameSync(file, keep); } catch (x) {} console.log('could not open ' + path.basename(file) + ' with this chat key: kept as ' + path.basename(keep)); return { o: null, plain: false }; }
}
const DM_FILE = process.env.DM_FILE || path.join(path.dirname(LINKS_FILE), 'dms.json');
const DM_TTL = Infinity, DM_PER = 50;
const dmBox = new Map(); let dmDirty = false;
try { const J = openJ(DM_FILE), o = J.o; if (o && J.plain) dmDirty = true; for (const k in (o && o.box) || {}) if (PUB.test(k) && Array.isArray(o.box[k])) dmBox.set(k, o.box[k].filter(x => x && PUB.test(x.f || '') && typeof x.s === 'string' && Date.now() - x.at < DM_TTL)); console.log('Restored waiting messages for ' + dmBox.size + ' players'); } catch (e) {}
function saveDms(sync) {
  const now = Date.now(); for (const [k, l] of dmBox) { const n = l.filter(x => now - x.at < DM_TTL); if (n.length !== l.length) { dmDirty = true; if (n.length) dmBox.set(k, n); else dmBox.delete(k); } }
  if (!dmDirty) return; dmDirty = false;
  try { const s = sealJ(JSON.stringify({ box: Object.fromEntries(dmBox) })), tmp = DM_FILE + '.tmp'; if (sync) { fs.writeFileSync(tmp, s); fs.renameSync(tmp, DM_FILE); } else fs.writeFile(tmp, s, er => { if (!er) fs.rename(tmp, DM_FILE, () => {}); }); } catch (e) {}
}
setInterval(saveDms, 15000);
/* every message between two friends is kept here too (the newest 2000 of each pair), so each device can catch up on anything it missed:
   a phone that was asleep, the app and the browser, a new device */
const DMH_FILE = process.env.DMH_FILE || path.join(path.dirname(LINKS_FILE), 'dmhist.json'), DMH_KEEP = 2000;
const dmHist = new Map(); let dmhDirty = false;
try { const J = openJ(DMH_FILE), o = J.o; if (o && J.plain) dmhDirty = true; for (const k in (o && o.h) || {}) if (/^[0-9a-f]{16}\|[0-9a-f]{16}$/.test(k) && Array.isArray(o.h[k])) dmHist.set(k, o.h[k].filter(x => x && PUB.test(x.f || '') && typeof x.s === 'string').slice(-DMH_KEEP)); console.log('Restored chats between ' + dmHist.size + ' pairs of friends'); } catch (e) {}
function saveDmh(sync) {
  if (!dmhDirty) return; dmhDirty = false;
  try { const s = sealJ(JSON.stringify({ h: Object.fromEntries(dmHist) })), tmp = DMH_FILE + '.tmp'; if (sync) { fs.writeFileSync(tmp, s); fs.renameSync(tmp, DMH_FILE); } else fs.writeFile(tmp, s, er => { if (!er) fs.rename(tmp, DMH_FILE, () => {}); }); } catch (e) {}
}
setInterval(saveDmh, 10000);
const pairKey = (a, b) => a < b ? a + '|' + b : b + '|' + a;
function dmKeep(a, b, x) { const k = pairKey(a, b), l = dmHist.get(k) || []; l.push(x); if (l.length > DMH_KEEP) l.splice(0, l.length - DMH_KEEP); if (!dmHist.has(k) && dmHist.size >= 60000) { let old = null, at = Infinity; for (const [kk, v] of dmHist) { const t = v.length ? v[v.length - 1].at : 0; if (t < at) { at = t; old = kk; } } if (old) dmHist.delete(old); } dmHist.set(k, l); dmhDirty = true; }   // (60,000 conversations at most: past that, the one quiet the longest goes)
const dmNewId = () => crypto.randomBytes(6).toString('hex');
const dmSeen = new Map();
/* coins and diamonds given to someone: kept until their device says it has them (sent again when they come back, or when the game wakes up) */
/* ---------- bug reports (v234): anyone can send one and see their own; devs with the right see them all, mark them done (telling the sender, or not) or not done, and can stop someone sending more ---------- */
const BUG_FILE = process.env.BUG_FILE || path.join(path.dirname(LINKS_FILE), 'bugs.json'), BUG_MAX = 5000;
let bugs = [], bugFrz = {}, bugDirty = false, bugSeq = 0;
try { const o = JSON.parse(fs.readFileSync(BUG_FILE, 'utf8')); if (o && Array.isArray(o.list)) bugs = o.list.filter(b => b && typeof b.id === 'string' && typeof b.pub === 'string' && typeof b.txt === 'string').slice(-BUG_MAX); if (o && o.frz && typeof o.frz === 'object') bugFrz = o.frz; } catch (e) {}
function saveBugs(sync) { if (!bugDirty) return; bugDirty = false; try { const s = JSON.stringify({ list: bugs, frz: bugFrz }), tmp = BUG_FILE + '.tmp'; if (sync) { fs.writeFileSync(tmp, s); fs.renameSync(tmp, BUG_FILE); } else fs.writeFile(tmp, s, er => { if (!er) fs.rename(tmp, BUG_FILE, () => {}); }); } catch (e) {} }
setInterval(saveBugs, 5000);
const bugClean = s => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
const bugOwn = b => ({ id: b.id, txt: b.txt, at: b.at, st: b.st | 0, doneAt: b.doneAt || 0 });
const bugDev = b => ({ id: b.id, pub: b.pub, name: b.name || '', txt: b.txt, at: b.at, st: b.st | 0, doneAt: b.doneAt || 0, by: b.by || '', tell: b.tell ? 1 : 0, told: b.told ? 1 : 0, inf: b.inf || {}, frz: bugFrz[b.pub] ? 1 : 0 });
function bugTellFixed(p) {   // fixed reports the sender is to hear about: told when they come in (or now, if they are here)
  if (!p || !p.pub) return; const l = bugs.filter(b => b.pub === p.pub && b.st === 1 && b.tell && !b.told); if (!l.length) return;
  send(p, { t: 'bugfixed', list: l.map(bugOwn) }); for (const b of l) b.told = 1; bugDirty = true;
}
const GIFT_FILE = process.env.GIFT_FILE || path.join(path.dirname(LINKS_FILE), 'gifts.json');
const giftBox = new Map(), giftSeen = new Map(); let giftDirty = false;
try { const o = JSON.parse(fs.readFileSync(GIFT_FILE, 'utf8')); for (const k in (o && o.box) || {}) if (PUB.test(k) && Array.isArray(o.box[k])) giftBox.set(k, o.box[k].filter(x => x && typeof x.gid === 'string').slice(-200)); } catch (e) {}
function saveGifts(sync) { if (!giftDirty) return; giftDirty = false; try { const s = JSON.stringify({ box: Object.fromEntries(giftBox) }), tmp = GIFT_FILE + '.tmp'; if (sync) { fs.writeFileSync(tmp, s); fs.renameSync(tmp, GIFT_FILE); } else fs.writeFile(tmp, s, er => { if (!er) fs.rename(tmp, GIFT_FILE, () => {}); }); } catch (e) {} }
setInterval(saveGifts, 5000);
/* (v266b) the shroud friends uncovered, kept for a while: each player's latest for each map (by seed and size), sent with their friends' ask when they come to
   that map, even with the friend gone. Bands of run-length text, as the devices send them. At most FOG_PER maps a player, FOG_KEEP_MS old, FOG_ALL characters in all
   (the oldest go first). Kept in fogs.json. */
const FOG_FILE = process.env.FOG_FILE || path.join(path.dirname(LINKS_FILE), 'fogs.json'), FOG_PER = 4, FOG_KEEP_MS = 21 * 864e5, FOG_ALL = 24e6, FOG_ONE = 700000;
const fogBox = new Map(); let fogDirty = false, fogChars = 0;
const fogLen = e => e.b.reduce((n, q) => n + q[2].length, 0);
try { const o = JSON.parse(fs.readFileSync(FOG_FILE, 'utf8')); const now = Date.now(); for (const k in o || {}) { if (!PUB.test(k) || !o[k] || typeof o[k] !== 'object') continue; const m = new Map(); for (const sd in o[k]) { const e = o[k][sd]; if (!e || !Array.isArray(e.b) || !(now - e.t < FOG_KEEP_MS)) continue; e.b = e.b.filter(q => Array.isArray(q) && q.length === 3 && typeof q[2] === 'string' && /^[0-9a-z.]*$/.test(q[2])); m.set(sd, e); fogChars += fogLen(e); } if (m.size) fogBox.set(k, m); } } catch (e) {}
function fogTrim() { if (fogChars <= FOG_ALL) return; const all = []; for (const [k, m] of fogBox) for (const [sd, e] of m) all.push([e.t, k, sd, e]); all.sort((a, b) => a[0] - b[0]);
  for (const [, k, sd, e] of all) { if (fogChars <= FOG_ALL * 0.9) break; fogChars -= fogLen(e); const m = fogBox.get(k); m.delete(sd); if (!m.size) fogBox.delete(k); } }
function saveFogs(sync) { if (!fogDirty) return; fogDirty = false; try { const o = {}; const now = Date.now(); for (const [k, m] of fogBox) { const x = {}; for (const [sd, e] of m) if (now - e.t < FOG_KEEP_MS) x[sd] = e; o[k] = x; } const s = JSON.stringify(o), tmp = FOG_FILE + '.tmp'; if (sync) { fs.writeFileSync(tmp, s); fs.renameSync(tmp, FOG_FILE); } else fs.writeFile(tmp, s, er => { if (!er) fs.rename(tmp, FOG_FILE, () => {}); }); } catch (e) {} }
setInterval(saveFogs, 120000);
/* (v267) a history for the dev: every hour and every day, how many were playing (most at once, and how many different players), where (the public world or private
   games, and for how long: player-minutes), on what (touch devices or computers) and how hard the server worked. Only counts: nothing about anybody. Looked at once
   a minute. Hours are kept 14 days, days 400. In history.json, served at /history (Server status, History). */
const HIST_FILE = process.env.HIST_FILE || path.join(path.dirname(LINKS_FILE), 'history.json');
let hist = { h: [], d: [] }, histDirty = false;
try { const o = JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')); if (o && Array.isArray(o.h) && Array.isArray(o.d)) hist = { h: o.h.filter(Array.isArray).slice(-336), d: o.d.filter(Array.isArray).slice(-400) }; } catch (e) {}
const histAcc = () => ({ t: 0, on: 0, pub: 0, prv: 0, pg: 0, u: new Set(), tch: new Set(), pc: new Set(), nw: new Set(), pubMin: 0, prvMin: 0, cpu: 0, lp: 0 });
let histH = histAcc(), histD = histAcc();
const histRow = a => [a.t, a.on, a.pub, a.prv, a.pg, a.u.size, a.tch.size, a.pc.size, a.nw.size, a.pubMin, a.prvMin, Math.round(a.cpu * 100), Math.round(a.lp * 100)];
function histTick() {
  const now = Date.now(), hT = Math.floor(now / 3600000) * 3600000, dT = Math.floor(now / 86400000) * 86400000;
  if (histH.t && histH.t !== hT) { if (histH.u.size || histH.on) { hist.h.push(histRow(histH)); if (hist.h.length > 336) hist.h.shift(); histDirty = true; } histH = histAcc(); }
  if (histD.t && histD.t !== dT) { if (histD.u.size || histD.on) { hist.d.push(histRow(histD)); if (hist.d.length > 400) hist.d.shift(); histDirty = true; } histD = histAcc(); }
  histH.t = hT; histD.t = dT; let pub = 0, prv = 0, pg = 0;
  for (const r of rooms.values()) { if (!r.players.size) continue; if (r.priv) pg++; for (const p of r.players.values()) { if (p.bot) continue; if (r.priv) prv++; else pub++; const id = p.pub || ('#' + p.id);
    for (const a of [histH, histD]) { a.u.add(id); if (p.tc === 1) a.tch.add(id); else if (p.tc === 0) a.pc.add(id); const k = p.pub && known.get(p.pub); if (k && k.first && now - k.first < 86400000) a.nw.add(id); } } }
  const cpu = health.cpu / CPU_LIMIT, lp = health.loopNow || 0;
  for (const a of [histH, histD]) { a.on = Math.max(a.on, pub + prv); a.pub = Math.max(a.pub, pub); a.prv = Math.max(a.prv, prv); a.pg = Math.max(a.pg, pg); a.pubMin += pub; a.prvMin += prv; if (process.uptime() > 30) { a.cpu = Math.max(a.cpu, cpu); a.lp = Math.max(a.lp, lp); } }
}
setInterval(() => { try { histTick(); } catch (e) {} }, 60000).unref();
function saveHist(sync) { if (!histDirty) return; histDirty = false; try { const s2 = JSON.stringify(hist), tmp = HIST_FILE + '.tmp'; if (sync) { fs.writeFileSync(tmp, s2); fs.renameSync(tmp, HIST_FILE); } else fs.writeFile(tmp, s2, er => { if (!er) fs.rename(tmp, HIST_FILE, () => {}); }); } catch (e) {} }
setInterval(saveHist, 300000).unref();
/* ---------- (v304) the usage book: where the processor went, and who played doing what, hour by hour ----------
   Every second the server notes how the whole processor was spent, in parts (UB_PARTS below): the game's own thread by what it was doing (physics; working out
   and sending world updates; passing players' moves on; players' messages; putting worlds together; saving files; web pages; tidying memory; anything else),
   the game's other threads (making maps on the side, or helping: writing files, tidying memory alongside), other programs on the machine, time the host kept
   for others sharing the same hardware, and what was free. Linux's own counters (/proc) give the real processor time; the game's measured times share out
   its thread's. Each hour also keeps its busiest 10 seconds (what each part was then, and what was going on: players, worlds, things, the messages that took
   longest and who sent them), and every player who was on: how long, where (the public world, a private game, the menu), what they did (counted by message
   kind: building, deleting, chat, picking up, finishing, ...) and how much of the server their messages took. One line per hour in usage-hours.jsonl, kept
   for good (a few MB a year); the last 14 days are also kept in memory. Staff ask for it over the websocket (ubq): owners and devs see the processor, only
   owners (the key holder) see players. Days are counted in the asker's own time zone. */
const UB_FILE = process.env.UB_FILE || path.join(path.dirname(LINKS_FILE), 'usage-hours.jsonl'), UB_N = 14, UB_KEEP = 14 * 24;
const ubRecent = [];   // (the last 14 days of hours, oldest first)
let ubHour = null, ubPrev = null, ubKinds = new Map(), ubPm = new Map(), ubGen = 0;
const ubWin = [];   // (the last 10 seconds, for the busiest moment)
function ubReadMain() { try { const s = fs.readFileSync('/proc/self/task/' + process.pid + '/stat', 'utf8'), f = s.slice(s.lastIndexOf(')') + 2).split(' '); const v = ((+f[11]) + (+f[12])) * 10; return Number.isFinite(v) ? v : -1; } catch (e) { return -1; } }   // (the game's own thread: processor time in ms, from Linux's 1/100 s ticks)
function ubReadSys() { try { const l = fs.readFileSync('/proc/stat', 'utf8').split('\n', 1)[0].trim().split(/\s+/).slice(1).map(Number); if (l.length < 4 || !l.every(Number.isFinite)) return null; return { busy: (l[0] + l[1] + l[2] + (l[5] || 0) + (l[6] || 0)) * 10, idle: (l[3] + (l[4] || 0)) * 10, steal: (l[7] || 0) * 10 }; } catch (e) { return null; } }   // (the whole machine, every core: busy, idle and kept by the host)
const ubSnap = () => ({ t: performance.now(), cpu: process.cpuUsage(), main: process.platform === 'linux' ? ubReadMain() : -1, sys: process.platform === 'linux' ? ubReadSys() : null });
const ubNewHour = h => ({ h, n: 0, w: 0, c: CORES, u: new Array(UB_N).fill(0), g: 0, pk: null, on: 0, pl: {}, v: GAME_V });
function ubPlayer(p) { if (!ubHour || !p || p.bot) return null; const id = p.pub || ('#' + p.id); let e = ubHour.pl[id]; if (!e) { if (Object.keys(ubHour.pl).length >= 500) return null; e = ubHour.pl[id] = ['', 0, 0, 0, 0, -1, 0, {}, {}]; } if (p.name) e[0] = String(p.name).slice(0, 24); if (p.tc === 0 || p.tc === 1) e[5] = p.tc; return e; }   // [name, seconds in a world, public, private, on the menu, touch 1 / computer 0, ms of the server their messages took, {message kind: how many}, {map: seconds}]
function ubMsg(p, k, ms) {   // (from msgTimed: every message, by kind and by who sent it)
  ubKinds.set(k, (ubKinds.get(k) || 0) + ms); if (p && !p.bot) ubPm.set(p, (ubPm.get(p) || 0) + ms);
  const e = ubPlayer(p); if (!e) return; e[6] += ms; if (k !== 'position' && k !== 'ping') { const K = e[7]; if (K[k] !== undefined || Object.keys(K).length < 40) K[k] = (K[k] || 0) + 1; }
}
function ubSecond(rm, mv, th) {
  const cur = ubSnap(), pv = ubPrev; ubPrev = cur;
  const H = Math.floor(Date.now() / 3600000); if (!ubHour) ubHour = ubNewHour(H); else if (ubHour.h !== H) { ubFlush(false); ubHour = ubNewHour(H); }
  const kinds = ubKinds, pm = ubPm; ubKinds = new Map(); ubPm = new Map();
  if (!pv) return;
  const wall = Math.max(1, cur.t - pv.t), total = wall * CORES, proc = Math.max(0, ((cur.cpu.user - pv.cpu.user) + (cur.cpu.system - pv.cpu.system)) / 1000);
  const elu = Math.max(0, Math.min(wall, health.loopAct || 0));
  let main = cur.main >= 0 && pv.main >= 0 ? Math.max(0, cur.main - pv.main) : Math.min(elu, proc); main = Math.min(main, proc);
  const help = Math.max(0, proc - main); let other = 0, steal = 0;
  if (cur.sys && pv.sys) { const b = cur.sys.busy - pv.sys.busy, st = cur.sys.steal - pv.sys.steal, id = cur.sys.idle - pv.sys.idle, T = b + st + id; if (T > 0) { const k = total / T; other = Math.max(0, b * k - proc); steal = Math.max(0, st * k); } }
  const openM = Math.max(0, cost.open - cost.openT), raw = [cost.phys, Math.max(0, cost.tick - cost.phys - cost.relay - cost.openT), cost.relay, Math.max(0, cost.msg - openM), cost.open, cost.save, cost.web, cost.gc];
  const sum = raw.reduce((a, b) => a + b, 0), u = new Array(UB_N).fill(0);
  if (elu > 0) { const k = sum > elu ? elu / sum : 1, f = main / elu; for (let i = 0; i < 8; i++) u[i] = raw[i] * k * f; u[8] = Math.max(0, elu - sum * k) * f; } else u[8] = main;
  if (genBusy.size || ubGen > 0) u[9] = help; else u[10] = help; ubGen = Math.max(0, ubGen - 1);
  u[11] = other; u[12] = steal; u[13] = Math.max(0, total - proc - other - steal);
  const Hr = ubHour; Hr.n++; Hr.w += wall; Hr.c = CORES; Hr.g += elu; for (let i = 0; i < UB_N; i++) Hr.u[i] += u[i];
  /* who is on, and where */
  let on = 0; const wd = [];
  for (const r of rooms.values()) { if (!r.players.size) continue; let n = 0; const key = (r.priv ? 'v' : 'p') + seedOfSlot(rslot(r));
    for (const p of r.players.values()) { if (p.bot) continue; n++; const e = ubPlayer(p); if (!e) continue; e[1]++; if (r.priv) e[3]++; else e[2]++; if (e[8][key] !== undefined || Object.keys(e[8]).length < 12) e[8][key] = (e[8][key] || 0) + 1; }
    on += n; if (n) wd.push([seedOfSlot(rslot(r)), r.priv ? 1 : 0, n, r.world ? r.world.dyn.length : 0, r.world ? r.world.nAct | 0 : 0]); }
  for (const ws of wss.clients) { const p = ws._p; if (p && !p.room && p.pub && p.lobby && ws.readyState === 1) { const e = ubPlayer(p); if (e) e[4]++; } }
  Hr.on = Math.max(Hr.on, on);
  /* the busiest 10 seconds of the hour */
  const g = elu / wall, mach = Math.min(1, (total - u[13]) / total), f = u.map(x => x / total);
  ubWin.push({ t: Date.now(), f, g, m: mach, pl: online, rm, mv, th, out: netNow.rOut, lv: health.level, kinds, pm, wd }); if (ubWin.length > 10) ubWin.shift();
  if (ubWin.length >= 5 && process.uptime() > 30) {
    const n = ubWin.length, av = k => ubWin.reduce((a, c) => a + c[k], 0) / n, v = Math.max(av('g'), av('m'));
    if (!Hr.pk || v > Hr.pk.v) {
      const fu = new Array(UB_N).fill(0); for (const c of ubWin) for (let i = 0; i < UB_N; i++) fu[i] += c.f[i] / n;
      const kk = new Map(), pp = new Map(); for (const c of ubWin) { for (const [k, ms] of c.kinds) kk.set(k, (kk.get(k) || 0) + ms / n); for (const [p, ms] of c.pm) pp.set(p, (pp.get(p) || 0) + ms / n); }
      const mx = k => ubWin.reduce((a, c) => Math.max(a, c[k]), 0), last = ubWin[n - 1];
      Hr.pk = { t: last.t, v: +v.toFixed(3), g: +av('g').toFixed(3), m: +av('m').toFixed(3), u: fu.map(x => Math.round(x * 1000)), pl: mx('pl'), rm: mx('rm'), mv: mx('mv'), th: mx('th'), out: Math.round(mx('out')), lv: last.lv,
        ck: [...kk].sort((a, b) => b[1] - a[1]).slice(0, 4).map(q => [q[0], +q[1].toFixed(1)]),
        who: [...pp].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p, ms]) => [String(p.name || '').slice(0, 24), +ms.toFixed(1)]),
        wd: last.wd.slice(0, 6) };
    }
  }
}
function ubLine(o) { return JSON.stringify({ h: o.h, n: o.n, w: Math.round(o.w), c: o.c, u: o.u.map(x => Math.round(x)), g: Math.round(o.g), pk: o.pk, on: o.on, pl: o.pl, v: o.v }); }
function ubFlush(sync) {   // (an hour is over, or the server is stopping: its line goes into the file, and into the last 14 days kept in memory)
  const o = ubHour; if (!o || !o.n) return; ubHour = null;
  const s = ubLine(o) + '\n'; try { fs.mkdirSync(path.dirname(UB_FILE), { recursive: true }); if (sync) fs.appendFileSync(UB_FILE, s); else fs.appendFile(UB_FILE, s, () => {}); } catch (e) {}
  ubRecent.push(JSON.parse(s)); while (ubRecent.length > UB_KEEP + 24) ubRecent.shift(); ubCache = null;
}
try { const fd = fs.openSync(UB_FILE, 'r'), sz = fs.fstatSync(fd).size, n = Math.min(sz, 4e6), b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, sz - n); fs.closeSync(fd);   // (the last 14 days back in memory after a restart)
  const H0 = Math.floor(Date.now() / 3600000) - UB_KEEP; for (const l of b.toString('utf8').split('\n')) { if (!l || l[0] !== '{') continue; try { const o = JSON.parse(l); if (o && o.h >= H0 && Array.isArray(o.u)) ubRecent.push(o); } catch (e) {} } } catch (e) {}
/* reading it back: hours grouped into the asker's own days */
const ubFmt = new Map();
function ubTz(tz) { tz = typeof tz === 'string' && /^[A-Za-z0-9_+\-\/]{1,64}$/.test(tz) ? tz : 'UTC'; let f = ubFmt.get(tz); if (!f) { try { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch (e) { return ubTz('UTC'); } if (ubFmt.size > 20) ubFmt.clear(); ubFmt.set(tz, f); } return f; }
const ubDay = (f, h) => { const s = f.format(new Date(h * 3600000)); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : new Date(h * 3600000).toISOString().slice(0, 10); };
function ubMergePl(into, pl) { for (const id in pl) { const a = pl[id]; if (!Array.isArray(a)) continue; let e = into[id]; if (!e) e = into[id] = ['', 0, 0, 0, 0, -1, 0, {}, {}, 0, 0]; if (a[0]) e[0] = a[0]; for (let i = 1; i <= 4; i++) e[i] += +a[i] || 0; if (a[5] === 0 || a[5] === 1) e[5] = a[5]; e[6] += +a[6] || 0; for (const k in a[7] || {}) e[7][k] = (e[7][k] || 0) + (+a[7][k] || 0); for (const k in a[8] || {}) e[8][k] = (e[8][k] || 0) + (+a[8][k] || 0); } return into; }
function ubSum(hours, withPl) {   // (several hours into one: the parts added up, the busiest moment the busiest of them, players added up)
  const o = { n: 0, w: 0, c: 1, u: new Array(UB_N).fill(0), g: 0, pk: null, on: 0, np: 0, pl: withPl ? {} : undefined, h0: Infinity, h1: -Infinity }; const ids = new Set();
  for (const h of hours) { o.n += h.n || 0; o.w += h.w || 0; o.c = Math.max(o.c, h.c || 1); o.g += h.g || 0; for (let i = 0; i < UB_N; i++) o.u[i] += (h.u && h.u[i]) || 0; if (h.pk && (!o.pk || h.pk.v > o.pk.v)) o.pk = h.pk; o.on = Math.max(o.on, h.on || 0); o.h0 = Math.min(o.h0, h.h); o.h1 = Math.max(o.h1, h.h); for (const id in h.pl || {}) ids.add(id); if (withPl) ubMergePl(o.pl, h.pl || {}); }
  o.np = ids.size; return o;
}
let ubCache = null;   // (the whole file, read for a "full history" question and kept for five minutes)
async function ubAll() {
  if (ubCache && Date.now() - ubCache.at < 300000) return ubCache.L.concat(ubHour && ubHour.n ? [JSON.parse(ubLine(ubHour))] : []);
  let txt = ''; try { txt = await fs.promises.readFile(UB_FILE, 'utf8'); } catch (e) {}
  const L = []; for (const l of txt.split('\n')) { if (!l || l[0] !== '{') continue; try { const o = JSON.parse(l); if (o && Number.isFinite(o.h) && Array.isArray(o.u)) L.push(o); } catch (e) {} }
  ubCache = { at: Date.now(), L }; return L.concat(ubHour && ubHour.n ? [JSON.parse(ubLine(ubHour))] : []);
}
const ubMine = () => ubRecent.concat(ubHour && ubHour.n ? [JSON.parse(ubLine(ubHour))] : []);
const ubPlOut = (pl, own) => own ? Object.entries(pl || {}).map(([id, e]) => ({ id, nm: e[0], s: e[1], sp: e[2], sv: e[3], sm: e[4], tc: e[5], ms: Math.round(e[6]), k: e[7], m: e[8] })).sort((a, b) => (b.s + b.sm) - (a.s + a.sm)).slice(0, 300) : [];
async function ubQuery(p, m) {
  const own = p.role === 'owner', f = ubTz(m.tz), out = { t: 'ub', q: m.q, own, parts: UB_N, now: Date.now(), cores: CORES, rq: typeof m.rq === 'number' ? m.rq : 0 };
  const byDay = hours => { const D = new Map(); for (const h of hours) { const d = ubDay(f, h.h); let a = D.get(d); if (!a) D.set(d, a = []); a.push(h); } return D; };
  if (m.q === 'week') {   // (the last 7 days, today included: each day's parts and busiest moment, and every player on in that time)
    const today = ubDay(f, Math.floor(Date.now() / 3600000)), D = byDay(ubMine()), keys = [...D.keys()].filter(d => d <= today).sort().slice(-7);
    out.days = keys.map(d => { const s = ubSum(D.get(d), false); return { d, n: s.n, w: s.w, c: s.c, u: s.u.map(Math.round), g: Math.round(s.g), pk: s.pk && !own ? Object.assign({}, s.pk, { who: [] }) : s.pk, on: s.on, np: s.np }; });
    const hrs = []; for (const d of keys) hrs.push(...D.get(d)); const pl = ubSum(hrs, true).pl;
    if (own) { const lastOn = {}, dOn = {}; for (const d of keys) for (const h of D.get(d)) for (const id in h.pl || {}) { lastOn[id] = Math.max(lastOn[id] || 0, h.h); (dOn[id] = dOn[id] || new Set()).add(d); }
      out.pl = ubPlOut(pl, true).map(e => Object.assign(e, { last: (lastOn[e.id] || 0) * 3600000, days: dOn[e.id] ? dOn[e.id].size : 0 })); }
    return out;
  }
  if (m.q === 'days') {   // (every day there is: the list in the big window)
    const D = byDay(await ubAll()), all = {};
    out.days = [...D.keys()].sort().reverse().slice(0, 4000).map(d => { const hs = D.get(d), s = ubSum(hs, own); const r = { d, n: s.n, w: s.w, c: s.c, u: s.u.map(Math.round), pk: s.pk ? { t: s.pk.t, v: s.pk.v, u: s.pk.u } : null, on: s.on, np: s.np };
      if (own) { r.nm = Object.values(s.pl).sort((a, b) => (b[1] + b[4]) - (a[1] + a[4])).slice(0, 6).map(e => e[0] || ''); for (const id in s.pl) { const e = s.pl[id]; let a = all[id]; if (!a) a = all[id] = { id, nm: '', s: 0, sm: 0, days: 0, first: d, last: d }; if (e[0] && d >= a.last) a.nm = e[0]; if (!a.nm) a.nm = e[0]; a.s += e[1]; a.sm += e[4]; a.days++; if (d < a.first) a.first = d; if (d > a.last) a.last = d; } }
      return r; });
    if (own) out.pl = Object.values(all).sort((a, b) => a.last < b.last ? 1 : a.last > b.last ? -1 : b.s - a.s).slice(0, 3000);
    return out;
  }
  if (m.q === 'day' && typeof m.d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(m.d)) {   // (one day: hour by hour, and everybody who was on)
    const hrs0 = ubMine(), old = hrs0.length && ubDay(f, hrs0[0].h) < m.d ? null : await ubAll(), hs = (old || hrs0).filter(h => ubDay(f, h.h) === m.d);
    const byH = new Map(); for (const h of hs) { let a = byH.get(h.h); if (!a) byH.set(h.h, a = []); a.push(h); }   // (an hour the server was restarted in has two lines: added up)
    const s = ubSum(hs, own); out.d = m.d; out.sum = { n: s.n, w: s.w, c: s.c, u: s.u.map(Math.round), g: Math.round(s.g), pk: s.pk, on: s.on, np: s.np };
    out.hours = [...byH.entries()].sort((a, b) => a[0] - b[0]).map(([h, L]) => Object.assign(ubSum(L, true), { h })).map(o => ({ h: o.h, n: o.n, w: o.w, c: o.c, u: o.u.map(Math.round), g: Math.round(o.g), pk: o.pk, on: o.on, np: o.np, nm: own ? Object.values(o.pl).sort((a, b) => (b[1] + b[4]) - (a[1] + a[4])).slice(0, 4).map(e => e[0] || '') : undefined }));
    out.pl = ubPlOut(s.pl, own);
    if (!own && s.pk) out.sum.pk = Object.assign({}, s.pk, { who: [] });
    if (!own) for (const o of out.hours) if (o.pk) o.pk = Object.assign({}, o.pk, { who: [] });
    return out;
  }
  if (m.q === 'pl' && own && typeof m.id === 'string' && m.id.length <= 40) {   // (one player: every day they were on)
    const D = byDay((await ubAll()).filter(h => h.pl && h.pl[m.id])); out.id = m.id;
    out.days = [...D.keys()].sort().reverse().map(d => { const e = ubMergePl({}, Object.fromEntries(D.get(d).map((h, i) => [m.id + '|' + h.h + '|' + i, h.pl[m.id]])));   // (each hour separately first, then added up; an hour the server restarted in has two lines)
      const t = { nm: '', s: 0, sp: 0, sv: 0, sm: 0, tc: -1, ms: 0, k: {}, m: {}, hs: [] }; for (const id in e) { const a = e[id]; if (a[0]) t.nm = a[0]; t.s += a[1]; t.sp += a[2]; t.sv += a[3]; t.sm += a[4]; if (a[5] >= 0) t.tc = a[5]; t.ms += a[6]; for (const k in a[7]) t.k[k] = (t.k[k] || 0) + a[7][k]; for (const k in a[8]) t.m[k] = (t.m[k] || 0) + a[8][k]; t.hs.push(+id.split('|')[1]); }
      t.ms = Math.round(t.ms); t.hs = [...new Set(t.hs)].sort((a, b) => a - b); return Object.assign({ d }, t); });
    out.nm = (out.days.find(x => x.nm) || {}).nm || ''; return out;
  }
  out.err = 'what'; return out;
}
const histNow = () => ({ now: Date.now(), cols: ['t', 'most at once', 'most in public', 'most in private', 'most private games', 'different players', 'on touch', 'on computers', 'new players', 'public player-minutes', 'private player-minutes', 'processor %', 'game thread %'], h: hist.h.concat(histH.t ? [histRow(histH)] : []), d: hist.d.concat(histD.t ? [histRow(histD)] : []) });
function sendGifts(p) { const l = giftBox.get(p.pub); if (!l) return; for (const x of l) send(p, { t: 'gift', from: 0, name: x.n, c: x.c, g: x.g, gid: x.gid, w: x.w, idx: x.idx, late: 1 }); }   // (the last message ids each player sent: a message sent twice goes once)
let dmBoxN = 0, dmBoxAt = 0;
function dmQueue(to, from, name, s, at, id) {   // false when that friend's box is full of messages from this one (or every box together is: 100,000 messages waiting)
  const l = dmBox.get(to) || []; if (l.filter(x => x.f === from).length >= DM_PER) return false;
  if (Date.now() - dmBoxAt > 60000) { dmBoxAt = Date.now(); dmBoxN = 0; for (const v of dmBox.values()) dmBoxN += v.length; } if (dmBoxN >= 100000) return false; dmBoxN++;
  l.push(id ? { f: from, n: name, s, at, id } : { f: from, n: name, s, at }); dmBox.set(to, l); dmDirty = true; return true;
}
function dropDms(a, b) { for (const [x, y] of [[a, b], [b, a]]) { const l = dmBox.get(x); if (!l) continue; const n = l.filter(m => m.f !== y); if (n.length !== l.length) { dmDirty = true; if (n.length) dmBox.set(x, n); else dmBox.delete(x); } } }
function sendDmBox(p) {   // what friends wrote while you were away
  const l = dmBox.get(p.pub); if (!l || !l.length) return; dmBox.delete(p.pub); dmDirty = true;
  const cl = claimsOf.get(p.pub) || new Set(), keep = [];
  for (const x of l) if (blocked(p.pub, x.f)) continue; else if (!(linkSet(p.pub).has(x.f) || cl.has(x.f))) keep.push(x); else { const pi = peerInfo(x.f); send(p, { t: 'dm', from: x.f, name: pi.name || x.n, color: pi.color, dv: pi.dv || undefined, s: x.s, at: x.at, id: x.id || undefined, late: 1 }); }
  if (keep.length) dmBox.set(p.pub, keep);   // (not friends again yet: kept until they are)
}
function sendShares(p) { const now = Date.now(), list = [], cl = claimsOf.get(p.pub) || new Set(); for (const v of shares.values()) if (v.to === p.pub && now - v.t <= SHARE_TTL && !blocked(v.from, v.to) && (linkSet(p.pub).has(v.from) || cl.has(v.from))) list.push(shareMeta(v)); if (list.length) send(p, { t: 'shr', list });
  const rl = shRes.get(p.pub); if (rl && rl.length) { shRes.delete(p.pub); sharesDirty = true; for (const r of rl) send(p, { t: 'shres', pub: r.pub, name: r.name, idx: r.idx, ok: r.ok, late: 1 }); } }   // (and what happened to the maps you shared while you were away)   // (only from somebody you have as a friend too)
const KEEP_MS = 365 * 86400000, KNOWN_MAX = +process.env.KNOWN_MAX || 250000;   // (v235: players are remembered for a year, up to this many)
const STALE_MS = 30 * 86400000;   // everybody who has played in the last 30 days is listed; anybody gone longer (and not somebody's friend or in a waiting request) is quietly forgotten
const live = q => !!(q && (q.room || q.lobby));   // connected: playing in a world, or just sitting on the main menu
function cleanShare(o) { const r = {}; for (const k in SHARE_DEF) r[k] = o && o[k] === 0 && (k === 'fr' || k === 'since') ? 0 : 1; return r; }   // (only how many friends you have and when you started can be kept private; the rest is always shown)
/* (v249) achievements: kept for each player (known.ach), sent by their devices and shown on their profile. Each is a short name: a built-in one
   (letters, numbers and _), or 'c:' and the name of one from chat-achievements.js. The server gives two itself: the only finisher of a public map
   ('solewin'), and the chat ones */
function achAdd(pub, ids, tell, conn) {   // (adds what is new; tell: let their devices know at once. conn: the connection it came from, told first)
  const k = known.get(pub); if (!k) return []; const have = new Set(k.ach || []), got = [];
  for (const a of ids || []) if (okAch(a) && !have.has(a) && have.size < ACH_MAX) { have.add(a); got.push(a); }
  if (got.length) { k.ach = [...have]; knownDirty = true; linksDirty = true; if (tell) { const to = new Set(); if (conn) to.add(conn); const q = byPub.get(pub); if (q) to.add(q); for (const r of rooms.values()) for (const o of r.players.values()) if (o.pub === pub) to.add(o); for (const o of to) if (o && o.ws && o.ws.readyState === 1) send(o, { t: 'achgot', ids: got }); } }
  return got;
}
/* (v281) Achievements the owner makes in Dev tools, kept with the game's other rules (mods.ach in mods.json: on the server's own disk, never in the
   public repo). Three kinds: 'say' (typing one of its phrases in a chat: the server sees it and gives it), 'do' (one of the counts a device keeps reaches
   a number: P.ACH_DO) and 'all' (earning some other achievements: all of a list, or so many of it). Devices are sent each one's name, what it is for and,
   for the last two kinds, its rule (they work those out themselves, like the game's own); never the phrases. Every change keeps the list as it was
   (mods.achU, the last 20), so it can be undone. A number is never used twice (mods.achN), so one made later is never found already earned.
   chat-achievements.js, the file these used to be written in, is read once and taken over (mods.achFile), under the same names so nobody loses one. */
const ACHX_MAX = 200, ACHX_UNDO = 20, CHAT_ACH_FILE = process.env.CHAT_ACH_FILE || path.join(__dirname, 'chat-achievements.js');
function cleanAchOne(a) {
  if (!a || typeof a !== 'object') return null; const id = String(a.id || ''); if (!/^x[0-9]{1,6}$/.test(id) && !/^c:.{1,60}$/.test(id)) return null;
  const nm = cleanText(a.nm, 40); if (!nm) return null; const k = a.k === 'do' || a.k === 'all' || a.k === 'name' ? a.k : 'say', r = { id, nm, ab: cleanText(a.ab, 120), fam: a.fam ? 1 : 0, on: a.on === 0 ? 0 : 1, k, at: Math.max(0, Math.floor(+a.at) || 0) }; { const ic = P.icName(a.ic); if (ic) r.ic = ic; }   /* (v282: its picture, when its maker chose one) */
  if (k === 'name') { const ph = [...new Set((Array.isArray(a.ph) ? a.ph : []).map(x => cleanText(x, 40)).filter(Boolean))].slice(0, 30); if (!ph.length) return null; r.ph = ph; r.whole = a.whole ? 1 : 0; }   /* (v289: for what a player calls themselves) */
  else if (k === 'say') { const ph = [...new Set((Array.isArray(a.ph) ? a.ph : []).map(x => cleanText(x, 80)).filter(Boolean))].slice(0, 30); if (!ph.length) return null; r.ph = ph; r.whole = a.whole ? 1 : 0; r.wh = a.wh === 'pub' || a.wh === 'priv' ? a.wh : 'any'; }
  else if (k === 'do') { if (!P.ACH_DO.some(q => q[0] === a.c)) return null; r.c = a.c; r.n = Math.max(1, Math.min(1e9, Math.floor(+a.n) || 1)); r.fr = a.fr ? 1 : 0; }
  else { const ids = [...new Set((Array.isArray(a.ids) ? a.ids : []).filter(x => okAch(x) && x !== id))].slice(0, 40); if (!ids.length) return null; r.ids = ids; r.need = Math.max(0, Math.min(ids.length, Math.floor(+a.need) || 0)); if (r.need === ids.length) r.need = 0; }
  return r;
}
function cleanAchList(L) { const out = [], seen = new Set(); for (const a of Array.isArray(L) ? L : []) { const q = cleanAchOne(a); if (q && !seen.has(q.id) && out.length < ACHX_MAX) { seen.add(q.id); out.push(q); } } return out; }
let chatAch = [];   // (the 'say' ones that are on, with their phrases folded for matching)
let nameAch = [];   /* (v289: the ones for what a player calls themselves) */
const ACH_OLD = process.env.ACH_OLD_KINDS === '1';   /* (tests only: the two older kinds can still be made, so the ones that already exist stay tested. Never set on a real server) */
function achxIndex() { chatAch = (mods.ach || []).filter(a => a.on && a.k === 'say').map(a => ({ id: a.id, wh: a.wh, whole: !!a.whole, ph: a.ph.map(chatNorm).filter(Boolean) }));
  nameAch = (mods.ach || []).filter(a => a.on && a.k === 'name').map(a => ({ id: a.id, whole: !!a.whole, ph: a.ph.map(chatNorm).filter(Boolean) })); }
function nameAchCheck(p) {   /* (when a name is picked, and every time its player comes back: so one made later is earned too) */
  if (!p.pub || !nameAch.length || !p.name) return; const t = chatNorm(p.name), ids = [];
  for (const a of nameAch) if (a.ph.some(ph => a.whole ? t === ph : t.includes(ph))) ids.push(a.id);
  if (ids.length) achAdd(p.pub, ids, true, p);
}
const chatAchInfo = () => (mods.ach || []).filter(a => a.on).map(a => [a.id, a.nm, a.ab, a.fam, a.k === 'say' ? a.wh : '', a.k === 'say' ? 's' : a.k === 'name' ? 'n' : a.k === 'do' ? 'd' : 'a', a.k === 'do' ? [a.c, a.n, a.fr] : a.k === 'all' ? [a.ids, a.need] : 0, a.ic || '']);   // (what devices are sent: never the phrases)
let achxGot = null, achxGotAt = 0;   /* (how many players have earned each of the owner's own, for the owner's list: counted at most every 20 s) */
function achxEarned() { const now = Date.now(); if (achxGot && now - achxGotAt < 20000) return achxGot; const mine = new Set((mods.ach || []).map(a => a.id)), o = {}; if (mine.size) for (const k of known.values()) { const L = k && k.ach; if (!L || !L.length) continue; for (const id of L) if (mine.has(id)) o[id] = (o[id] || 0) + 1; } achxGot = o; achxGotAt = now; return o; }
function achxTell() { achxIndex(); try { const msg = { t: 'achc', chat: chatAchInfo() }; for (const q of allConns()) if (q.ws && q.ws.readyState === 1) send(q, msg); } catch (e) {} }   // (everybody on gets the new list at once)
function achFromFile(strict) {   // what chat-achievements.js holds, as achievements of the new kind (strict: null when the file cannot be read)
  const out = [], seen = new Set();
  try { delete require.cache[require.resolve(CHAT_ACH_FILE)]; const X = require(CHAT_ACH_FILE), L = [];
    if (Array.isArray(X)) for (const e of X) L.push([e, 'pub']); else if (X && typeof X === 'object') for (const [key, wh] of [['publicChat', 'pub'], ['privateChat', 'priv'], ['anyChat', 'any']]) for (const e of Array.isArray(X[key]) ? X[key] : []) L.push([e, wh]);
    for (const [e, wh] of L) { if (!e || typeof e.name !== 'string' || !e.name.trim()) continue; const name = e.name.trim().slice(0, 60); if (seen.has(name.toLowerCase())) continue; seen.add(name.toLowerCase());
      const q = cleanAchOne({ id: 'c:' + name, nm: name, ab: typeof e.about === 'string' ? e.about : '', fam: e.hideInFamily ? 1 : 0, k: 'say', ph: Array.isArray(e.phrases) ? e.phrases : [e.phrases], whole: e.match === 'whole' ? 1 : 0, wh, at: Date.now() }); if (q) out.push(q); }
  } catch (e) { if (!(e && e.code === 'ENOENT') && !(e && e.code === 'MODULE_NOT_FOUND')) { console.log('chat-achievements.js could not be read: ' + (e && e.message)); if (strict) return null; } }
  return out;
}
function achImport() {   // once: what was written in the file becomes achievements kept by the server
  if (mods.achFile) return; const L = achFromFile(), have = new Set((mods.ach || []).map(a => a.id)); for (const a of L) if (!have.has(a.id) && mods.ach.length < ACHX_MAX) mods.ach.push(a);
  mods.achFile = 1; if (modsFresh) mods.fresh = 1; modsDirty = true; if (L.length) console.log('chat-achievements.js: ' + L.length + ' achievement' + (L.length === 1 ? '' : 's') + ' taken over into Dev tools; the file is no longer read'); achxIndex();
}
setImmediate(() => { try { achImport(); achxIndex(); saveMods(false); } catch (e) {} });   // (once everything below is set up)
/* tests only (ACH_FILE_WATCH=1, which tests/serve.sh sets): the file is still watched, as it was before v281, and what it holds takes the place of the
   achievements that came from it; a file with a mistake in it changes nothing. The older tests of chat achievements write that file. Never set on a real server */
if (process.env.ACH_FILE_WATCH === '1') { let at = 0; setInterval(() => { try { const st = fs.statSync(CHAT_ACH_FILE); if (st.mtimeMs === at) return; at = st.mtimeMs; const L = achFromFile(true); if (!L) return; mods.ach = mods.ach.filter(a => !a.id.startsWith('c:')).concat(L).slice(0, ACHX_MAX); modsDirty = true; achxTell(); } catch (e) {} }, process.env.ACH_FILE_MS ? +process.env.ACH_FILE_MS : 15000).unref(); }
/* (v258) chat achievements never care about upper or lower case, in any language: both the phrase and the message are folded the same way (the same letters
   written another way, NFKC; upper then lower, so a capital and a small letter, and 'ß' and 'SS', count as the same), with every run of spaces as one */
function chatNorm(t) { let s = String(t == null ? '' : t); try { s = s.normalize('NFKC'); } catch (e) {} return s.toUpperCase().toLowerCase().replace(/\s+/g, ' ').trim(); }
function chatAchCheck(p, txt, where) {   // where: 'pub' (the public world's chat) or 'priv' (a private game's chat, or a message to a friend)
  if (!p.pub || !chatAch.length) return; const t = chatNorm(txt); const ids = [];
  for (const a of chatAch) if ((a.wh === 'any' || a.wh === where) && a.ph.some(ph => a.whole ? t === ph : t.includes(ph))) ids.push(a.id);
  if (ids.length) achAdd(p.pub, ids, true, p);
}
/* (v249) no player chat for some players: under 18, or turned off. Said in every hello (nochat) and on change (chatmode), kept with the player
   (known.noChat) so it holds while they are away too. They send no chat, emojis or friend messages, and get none: nothing is even queued for them */
const noChatOf = pub => { const q = byPub.get(pub); if (q && live(q)) return !!q.noChat; return !!(known.get(pub) || {}).noChat; };
/* (v254) a chat achievement counts only when somebody else is there to see the message: another player in that world, or the friend it went to, who is on
   right now, has chat on, and has not muted it (the whole chat muted, or that player). Each device says what it does not show (cm, mu) in its hello and chatmode */
function seeSet(p, m) { if (!m || typeof m !== 'object') return; if (m.cm != null) p.chatMu = !!m.cm; if (Array.isArray(m.mu)) { const s = new Set(); for (const k of m.mu.slice(0, 500)) if (typeof k === 'string' && PUB.test(k)) s.add(k); p.muSet = s; } }
const seesFrom = (q, p, world) => !!q && q !== p && live(q) && q.ws.readyState === 1 && !q.noChat && !(world && q.chatMu) && !(p.pub && q.muSet && q.muSet.has(p.pub)) && !(p.pub && q.pub && blocked(p.pub, q.pub));
const friendsBoth = (a, b) => !!a && !!b && a !== b && ((linkSet(a).has(b) && linkSet(b).has(a)) || ((claimsOf.get(a) || NOSET).has(b) && (claimsOf.get(b) || NOSET).has(a)));   /* (v269: friends, by the server's own list or by what both their devices say) */
const NOSET = new Set(), CHAT_ALL = process.env.CHAT_ALL === '1';   /* (CHAT_ALL=1, tests only: typed chat in the public world reaches everybody, as it did before v269) */
const seenInRoom = (p, r) => { if (!r) return false; for (const q of r.players.values()) if (seesFrom(q, p, true)) return true; return false; };
function noChatSet(p, off) { p.wantOff = !!off; off = !!off || teenOf(p.pub);   /* (v283: under 18 by their own birth date: no chat, whatever the device says) */ p.noChat = !!off; const k = p.pub && known.get(p.pub); if (k && !!k.noChat !== !!off) { k.noChat = off ? 1 : 0; knownDirty = true; linksDirty = true; } }
const peerInfo = (pub, viewer) => {   // what one player is told about another: their name and ball always, the rest only as far as they share it
  const k = known.get(pub) || {}, q = byPub.get(pub), sh = shareOf(pub), pr = viewer ? pairT.get(pairK(pub, viewer)) : null, on = live(q);
  return { pub, code: codeFor(pub), name: q ? q.name : (k.name || ''), color: q ? q.color : (k.color || '#cccccc'), color2: q ? q.color2 : (k.color2 || '#ffffff'), pat: q ? q.pat | 0 : (k.pat | 0),
    on: sh.on && on ? 1 : 0, hid: sh.on ? 0 : 1, w: sh.on && q && q.room ? (q.room.priv ? -1 : q.room.id) : 0, last: sh.last ? (on && sh.on ? Date.now() : (k.last || 0)) : 0, b: sh.beat ? k.beat | 0 : -1, bs: sh.beat && k.bs ? k.bs : undefined,
    fr: sh.fr ? linkSet(pub).size : -1, first: sh.since ? k.first || 0 : 0, fe: k.firstEst ? 1 : 0, since: pr ? pr.s : 0, dm: pr ? pr.m : 0, dv: sh.on && on ? dvOf(q) : 0, pg: sh.on && on ? pgOf(pub) : 0, ach: k.ach || [], noch: noChatOf(pub) ? 1 : 0 };
};
function pgOf(pub) {   // (v234) the private game this player made, if it is open: [still getting it ready (in the menus): 1 or 0, how many people are in it, which level]
  const hr = rooms.get(privKey(pub)); if (!hr || !hr.priv || hr.hf) return 0; let n = 0;   /* (v306: hidden from friends by its maker: not shown, and nobody can ask to join it) */ for (const q of hr.players.values()) if (!q.bot) n++;
  return [hr.priv.away ? 1 : 0, n, hr.priv.idx | 0];
}
function sendMe(p) {   // your own profile as others see it, what you share, and who you have blocked
  if (!p.pub) return; const k = known.get(p.pub) || {};
  send(p, { t: 'me', first: k.first || 0, fr: linkSet(p.pub).size, share: shareOf(p.pub), blocks: [...(blocks.get(p.pub) || [])].map(b => { const i = peerInfo(b); return { pub: b, code: i.code, name: i.name, color: i.color, color2: i.color2, pat: i.pat }; }) });
}
function sendLinks(p) {   // everyone this player is linked to, with their short code, whether they are online, and when they were last here
  send(p, { t: 'links', list: [...(links.get(p.pub) || [])].map(f => peerInfo(f, p.pub)) });
}
// a player's name can be changed once a day (only for players with a device code)
function setName(p, nm) {
  if (nm && P.piiCheck(nm)) nm = (known.get(p.pub || '') || {}).name || p.name || randomName();   // (a name is never a phone number or an email)
  if (nm && !p.role && P.nameReserved(nm)) { const was = (known.get(p.pub || '') || {}).name || p.name || ''; if (nm !== was) nm = was && !P.nameReserved(was) ? was : (was || randomName()); }   // (nobody can take a name like Admin or Dev: only a change is refused, so a name somebody already had is left alone)
  if (!p.pub) { p.name = nm; return 0; }
  const now = Date.now(); let k = known.get(p.pub);
  if (!k) { k = { name: nm, color: p.color, color2: p.color2, pat: p.pat | 0, last: now, nameAt: 0, first: now }; known.set(p.pub, k); p.name = nm; linksDirty = true; return 0; }
  if (nm !== k.name) {
    if (k.nameAt && now - k.nameAt < DAY) { p.name = k.name; return DAY - (now - k.nameAt); }
    if (k.name || k.nameAt) k.nameAt = now;
    k.name = nm; linksDirty = true;
  }
  p.name = k.name;
  return k.nameAt && now - k.nameAt < DAY ? DAY - (now - k.nameAt) : 0;
}


/* ---------- rooms ---------- */
let nextId = 1, nextRoomId = 1, online = 0;
const rooms = new Map();
/* (v282) a public map may be given more time by the owner (mods.pub.ext = [its number, the moment it ends]): until then the map stays, whatever the clock says;
   the one after it ends at its own usual time, so maps still change on the hour they always did */
const pubRule = () => { try { return (mods && mods.pub) || null; } catch (e) { return null; } };
const pubExt = () => { const q = pubRule(), e = q && q.ext; return e && e[1] > 0 ? e : null; };
/* (v283) a map's own start and end. As the game came a map is the clock's three-hour slot, and nothing is written down. Otherwise (a length the owner set, one real day a map,
   more time given, or a map that began off the clock's grid) the record ext = [map, when it ends, 1 if the rule set it] says when it ends, run = [map, when it began] when it began,
   and the next map takes the next number: map numbers only ever go up, and may run ahead of the clock when maps are short */
const clockSlot = t => maps.slotOf((t === undefined ? Date.now() : t) - OFFSET_MS);
const slotNow = () => { const c = clockSlot(); if (typeof curSlot !== 'number') return c; const e = pubExt(); if (e && e[0] === curSlot) return Date.now() < e[1] ? curSlot : slotAfter(curSlot); return Math.max(c, curSlot); };
const nextAt = s => { const e = pubExt(); return e && e[0] === s ? e[1] : maps.slotStart(s + 1) + OFFSET_MS; };
const runStart = () => { const q = pubRule(), r = q && q.run; return r && r[0] === curSlot && r[1] > 0 ? r[1] : maps.slotStart(curSlot) + OFFSET_MS; };
function mapEndFor(start, len) {   /* when a map that began at start ends, by the rule (len: P.mapLenOf) */
  if (len > 0) return start + len * 60000; const s0 = clockSlot(start + 20 * 60000);   /* (a boundary less than 20 minutes off is skipped: no map that short by accident) */
  if (len === -1) return maps.slotStart((Math.floor(s0 / 8) + 1) * 8) + OFFSET_MS;   /* (the next midnight, Central time: the clock's slots are three hours from midnight there) */
  return maps.slotStart(s0 + 1) + OFFSET_MS;
}
function runFit(q, fresh) {   /* writes down how the map that is on (curSlot) runs, after a new map began (fresh) or the rule changed */
  const now = Date.now(), len = P.mapLenOf(q.len), grid = maps.slotStart(curSlot) + OFFSET_MS, onGrid = curSlot === clockSlot() && (fresh ? Math.abs(now - grid) < 120000 : !(q.run && q.run[0] === curSlot && Math.abs(q.run[1] - grid) > 120000));
  if (fresh) q.run = [curSlot, onGrid ? grid : now]; const start = q.run && q.run[0] === curSlot ? q.run[1] : grid;
  if (len === 0 && onGrid) { q.ext = null; return; }
  let end = mapEndFor(start, len); if (end < now + 60000) end = len > 0 ? now + 60000 : mapEndFor(now, len);   /* (a rule set late in a map: it ends in a minute, or at the next boundary) */
  q.ext = [curSlot, end, 1];
}
const slotAfter = s => Math.max(s + 1, maps.slotOf(nextAt(s) - OFFSET_MS + 5));   /* (the map that follows map s: the next one, or a later one when s was kept going past a whole map) */
var curSlot = maps.slotOf(Date.now() - OFFSET_MS);
const PRIV_BASE = 3000000, PRIV_MAX = Math.min(20, MAX_PLAYERS);   // a friend's own world (their solo level, with the things they built) is a private room; its slot is the same number the solo game uses
/* the owner book (see physics.js): who built each thing in a world, by their own number. Kept with the world, sent with it, saved with it */
const owBook = B => {
  if (B.ow && typeof B.ow === 'object') return B.ow;
  B.ow = {};   // (a world saved before the owner book: the crates and balls already said whose they were, so that is kept)
  if (B.po && typeof B.po === 'object') for (const q of (B.props || [])) { const t = B.po[q.join(',')]; if (Number.isFinite(t)) P.bookAdd(B.ow, 'p', q, t >>> 0); }
  return B.ow;
};
const owAdd = (B, k, q, t) => P.bookAdd(owBook(B), k, q, t);
/* (v273) what players build is in their colours. A world keeps, beside who built what (the owner book), each builder's two colours as they were when that builder last built there:
   oc: { owner number: [main colour, second colour] }. It goes wherever the owner book goes (the welcome, a rebuilt world, the public world's memory, a host's own world), and a
   change is told to everybody in the world (oc). At most 400 builders a world */
const cleanOc = o => { const out = {}; let n = 0; if (o && typeof o === 'object' && !Array.isArray(o)) for (const k in o) { const v = o[k]; if (n >= 400) break; if (/^\d{1,10}$/.test(k) && Array.isArray(v) && HEX.test(v[0]) && HEX.test(v[1])) { out[k] = [String(v[0]).toLowerCase(), String(v[1]).toLowerCase()]; n++; } } return out; };
function ocNote(r, p) { const B = bstate(r); if (!B || !p || !HEX.test(p.color) || !HEX.test(p.color2)) return; const oc = B.oc && typeof B.oc === 'object' ? B.oc : (B.oc = {}), t = String(p.otag >>> 0), c = [p.color.toLowerCase(), p.color2.toLowerCase()], was = oc[t];
  if (was && was[0] === c[0] && was[1] === c[1]) return; if (!was && Object.keys(oc).length >= 400) return; oc[t] = c; broadcast(r, { t: 'oc', o: p.otag >>> 0, c }); }
function ocTouch(r, p) { try { const B = r && (r.priv || r.build); if (B && B.oc && typeof B.oc === 'object' && B.oc[String(p.otag >>> 0)]) ocNote(r, p); } catch (x) {} }   /* (v274: a builder who comes back, or changes their look: what they built there follows the colours they have now) */
const owDel = (B, k, q, t) => P.bookDel(owBook(B), k, q, t);
function owDiff(B, fn) {   // run something that may take records off the lists, and take their owners off the book with them
  const before = {}; for (const n in P.BOOK_K) before[n] = (B[n] || []).slice();
  const r = fn();
  for (const n in P.BOOK_K) { const now = new Set(B[n] || []); for (const q of before[n]) if (!now.has(q)) owDel(B, P.BOOK_K[n], q); }
  return r;
}
function owFill(B, tag) {   // every record has an owner: any without one (an old save) is the given player's
  const clean = P.bookClean(owBook(B), B), rd = P.bookReader(clean), out = {};
  for (const n in P.BOOK_K) for (const q of (B[n] || [])) { if (!Array.isArray(q)) continue; const t = rd(P.BOOK_K[n], q); if (t !== undefined) P.bookAdd(out, P.BOOK_K[n], q, t); else if (tag) P.bookAdd(out, P.BOOK_K[n], q, tag); }
  B.ow = out; return B;
}
function owCounts(B, k, name) {   // how many of one kind each player has built here
  const m = new Map(), rd = P.bookReader(owBook(B)); for (const q of (B[name] || [])) { const t = rd(k, q); if (t !== undefined) m.set(t, (m.get(t) || 0) + 1); } return m;
}
const bOut = B => ({ props: B.props, gates: B.gates, misc: B.misc, cps: B.cps, dels: B.dels, ow: owBook(B), oc: B.oc || undefined });
const bstate = r => { if (!r) return null; const b = r.priv || (r.build = r.build || { props: [], cps: [], gates: [], misc: [] }); if (!b.dels) b.dels = []; return b; };   // what has been built in a world: a friend's world keeps it with the game, a public world keeps it until the map changes
const rslot = r => (r && r.priv ? r.priv.slot : curSlot);
const privKey = pub => 'p' + pub;

/* ---------- moving to a new server. The new one asks for everything with the dev tools key (move-in.js): the old one saves, hands over all its files
   (friends, messages, requests, shared maps, gifts, the world, bans and the dev team, notifications), and from that moment sends every player to the
   new address. Players' games remember it, so nobody starts again ---------- */
const MOVE_HTTP = process.env.MOVE_ALLOW_HTTP === '1';   // (tests only: a new server on this computer, without https)
const cleanTo = u => { u = String(u || '').trim().replace(/\/+$/, ''); return /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{2,5})?$/i.test(u) || (MOVE_HTTP && /^http:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?$/.test(u)) ? u : ''; };
const MOVE_FILE = path.join(path.dirname(LINKS_FILE), 'moved.json');
let movedTo = cleanTo(process.env.MOVED_TO); if (!movedTo) { try { movedTo = cleanTo(JSON.parse(fs.readFileSync(MOVE_FILE, 'utf8')).to); } catch (e) {} }
if (movedTo) console.log('this server has moved: every player is sent to ' + movedTo);
const ipOf = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 64) || req.socket.remoteAddress || '?';
function tellMoved(ws) {   // a game from 217 on goes straight there (and hangs up itself); an older page still open is asked to reload, which gets it the newest one
  try { ws.send(JSON.stringify({ t: 'moved', to: movedTo })); } catch (e) {}
  setTimeout(() => { if (ws.readyState === 1) { try { ws.send(JSON.stringify({ t: 'update' })); } catch (e) {} } }, 500);
  setTimeout(() => { try { ws.close(4010, 'moved'); } catch (e) {} }, 1200);
}
function moveOut(req, res) {
  let body = '', big = false;
  req.on('data', c => { body += c; if (body.length > 4096) { big = true; req.destroy(); } });
  req.on('end', async () => {
    const out = (code, o) => { try { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); } catch (e) {} };
    if (big) return;
    let m = {}; try { m = JSON.parse(body) || {}; } catch (e) {}
    const st = admCheck(typeof m.key === 'string' ? m.key : '', ipOf(req));
    if (st !== 'ok') return out(403, { error: st === 'wait' ? 'Too many wrong keys: try again in 15 minutes.' : 'That is not this server\'s key (ADMIN_KEY).' });
    const to = cleanTo(m.to); if (!to) return out(400, { error: 'The new address must look like https://play.example.com' });
    if (movedTo && movedTo !== to) return out(409, { error: 'This server has already moved to ' + movedTo });
    try { await fetch(to + '/version', { signal: AbortSignal.timeout(10000), cache: 'no-store' }); }   // (any answer at all: its address and certificate work, so players sent there can reach it)
    catch (e) { return out(502, { error: 'Nothing answers at ' + to + ' yet. Is its DNS record set, and has it got its certificate?' }); }
    saveAll();
    const files = {}; for (const [n, f] of [['links.json', LINKS_FILE], ['stats.json', STATS_FILE], ['shares.json', SHARE_FILE], ['dms.json', DM_FILE], ['dmhist.json', DMH_FILE], ['gifts.json', GIFT_FILE], ['world.json', WORLD_FILE], ['mods.json', MODS_FILE], ['recover.json', RC_FILE], ['chatkey.json', CHATKEY_FILE]]) { try { files[n] = fs.readFileSync(f, 'utf8'); } catch (e) {} }
    out(200, { v: GAME_V, at: Date.now(), files, players: known.size });
    if (m.dry) { console.log('move: everything was copied to ' + to + ' (a trial: players stay here)'); return; }
    movedTo = to; try { fs.writeFileSync(MOVE_FILE, JSON.stringify({ to, at: Date.now() })); } catch (e) {}
    console.log('moved: everything was copied to ' + to + ', and every player is sent there from now on');
    for (const ws of wss.clients) tellMoved(ws);
  });
}
/* ---------- (v278) music: real songs, from the folder named music beside this file (in the repo). Each folder in it is a mood, every music file in a mood's
   folder is a song of that mood (the same song may sit in several). Files whose name starts with a dot (.gitkeep) and anything that is not music are left
   out. /music.json is the list (looked at again every half minute, so a new song shows up without a restart); /music/<mood>/<file> is a song, in parts when
   asked (a phone's player asks for a song in pieces). Only files that are in the list are ever served. ---------- */
const MUSIC_DIR = process.env.MUSIC_DIR || path.join(__dirname, 'music');
const MUSIC_EXT = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', webm: 'audio/webm', weba: 'audio/webm' };
const musicExt = n => { const m = /\.([a-z0-9]+)$/i.exec(n); return m ? m[1].toLowerCase() : ''; };
let musicIdx = { at: 0, json: '{"moods":[],"loose":[]}', files: new Map() };
function musicScan() {
  const now = Date.now(); if (now - musicIdx.at < 30000) return musicIdx; const files = new Map(), moods = [], loose = [];
  const songsIn = (dir, pre) => { const out = []; let ls = []; try { ls = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const d of ls.sort((a, b) => a.name.localeCompare(b.name))) { if (out.length >= 500) break; const n = d.name; if (!d.isFile() || n.charAt(0) === '.' || n.length > 160 || /[\\\/\0]/.test(n)) continue; const type = MUSIC_EXT[musicExt(n)]; if (!type) continue;
      let size = 0; try { size = fs.statSync(path.join(dir, n)).size; } catch (e) { continue; } if (!(size > 0)) continue; const f = pre + n; files.set(f, { file: path.join(dir, n), type, size }); out.push({ f, n: n.replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ').trim() || n }); }
    return out; };
  let top = []; try { top = fs.readdirSync(MUSIC_DIR, { withFileTypes: true }); } catch (e) { top = []; }
  for (const d of top.sort((a, b) => a.name.localeCompare(b.name))) { const n = d.name; if (!d.isDirectory() || n.charAt(0) === '.' || n.length > 60 || moods.length >= 60) continue; const songs = songsIn(path.join(MUSIC_DIR, n), n + '/'); if (songs.length) moods.push({ id: n, songs }); }
  for (const sg of songsIn(MUSIC_DIR, '')) loose.push(sg);   // (songs put straight into music, in no mood's folder: only ever in Random)
  musicIdx = { at: now, json: JSON.stringify({ moods, loose }), files }; return musicIdx;
}
function musicServe(req, res, url) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' };
  if (url === '/music.json') { const b = musicScan().json; useOut(b.length + 200); res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors)); return res.end(req.method === 'HEAD' ? undefined : b); }
  let rel = ''; try { rel = decodeURIComponent(url.slice(7)); } catch (e) { rel = ''; }
  let f = musicScan().files.get(rel); if (!f) { musicIdx.at = 0; f = musicScan().files.get(rel); }   /* (a song added a moment ago) */
  if (!f) { res.writeHead(404, cors); return res.end('Not found'); }
  const head = Object.assign({ 'Content-Type': f.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' }, cors); let a = 0, b = f.size - 1, code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (m && (m[1] || m[2])) { if (m[1]) { a = +m[1]; if (m[2]) b = Math.min(b, +m[2]); } else { a = Math.max(0, f.size - +m[2]); }
    if (!(a >= 0 && a <= b && a < f.size)) { res.writeHead(416, Object.assign({ 'Content-Range': 'bytes */' + f.size }, cors)); return res.end(); } code = 206; head['Content-Range'] = 'bytes ' + a + '-' + b + '/' + f.size; }
  head['Content-Length'] = b - a + 1; res.writeHead(code, head); if (req.method === 'HEAD') return res.end();
  const st = fs.createReadStream(f.file, { start: a, end: b }); st.on('data', d => useOut(d.length)); st.on('error', () => { try { res.destroy(); } catch (e) {} }); res.on('close', () => { try { st.destroy(); } catch (e) {} }); st.pipe(res);
}
const server = http.createServer(ubWeb((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/move-out' && req.method === 'POST') return moveOut(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  if (url === '/music.json' || url.startsWith('/music/')) { try { return musicServe(req, res, url); } catch (e) { try { res.writeHead(500); res.end(); } catch (x) {} return; } }
  if (url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      online, peak, slot: curSlot, map: maps.nameOf(seedOfSlot(curSlot)), seed: seedOfSlot(curSlot), players: known.size, push: pushSubs.size,   // (players: everybody on record; if this drops to a few after a restart, the saved file is not surviving restarts)
      rooms: [...rooms.values()].filter(r => !r.priv).map(r => ({ id: r.id, players: r.players.size })),
      pg: [...rooms.values()].filter(r => r.priv && r.players.size).length, pp: [...rooms.values()].filter(r => r.priv).reduce((a, r) => a + r.players.size, 0)   /* (v267: private games going on, and the players in them: only the counts) */
    }));
  }
  if (url === '/vapid') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({ key: vapid ? vapid.pub : '' }));
  }
  if (url === '/history') { try { histTick(); } catch (e) {} const b = JSON.stringify(histNow()); useOut(b.length + 200); res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }); return res.end(b); }   // (v267: the dev's history: counts only)
  if (url === '/status') {
    const b = JSON.stringify(statusNow()); useOut(b.length + 200);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(b);
  }
  if (TEST_HOOKS && url === '/__t/fog') { const o = {}; for (const [k, m] of fogBox) o[k] = [...m.entries()].map(([sd, e]) => [sd, e.b.length, fogLen(e)]); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(o)); }   // (tests only: the shroud kept for friends)
  if (TEST_HOOKS && url.startsWith('/__t/mon')) {   // (tests only: every world's monsters as the server has them; ?night=1 / 0 / x (as the sky says), ?ghost=x,y puts a ghost there in every world; v309: ?lights=x0,y0,x1,y1 the lights a ghost keeps out of, ?lit=x,y whether that point is in one)
    const q = new URL(req.url, 'http://x').searchParams, out = [];
    for (const r of rooms.values()) { if (q.has('night')) r.monNight = q.get('night') === 'x' ? undefined : q.get('night') === '1'; const st = r.mon; if (q.has('ghost') && st) { const [x, y] = q.get('ghost').split(',').map(Number); P.monAdd(st, P.MON_KG, x, y, Math.random, 1); }
      out.push({ id: r.id, priv: !!r.priv, ph: st ? st.ph : null, on: st ? st.on : null, pls: st && st.pls ? st.pls.map(p => [p.id, Math.round(p.x), Math.round(p.y), p.safe ? 1 : 0, p.lit ? 1 : 0]) : null, who: [...r.players.values()].map(p => [p.id, !!p.has, !!p.dead, !!p.hidden, !!p.bot, p.ws && p.ws.readyState, Math.round(p.x), Math.round(p.y)]), t: st ? Math.round(st.t * 10) / 10 : null, cfg: monCfgOf(r), sea: r.world ? P.monSea(r.world.map).length : 0, m: st ? st.m.map(o => ({ id: o.id, k: o.k, x: Math.round(o.x), y: Math.round(o.y), s: o.s, a: o.a, out: !!o.out, rest: o.rest, in: o.in ? 1 : 0, tgt: o.tgt })) : [],
        lights: q.has('lights') && r.world ? (() => { const [x0, y0, x1, y1] = q.get('lights').split(',').map(Number); return P.monLights(r.world, x0, y0, x1, y1).map(L => L.map(v => Math.round(v))); })() : undefined, lit: q.has('lit') && r.world ? (() => { const [x, y] = q.get('lit').split(',').map(Number); return P.monLitAt(r.world, x, y, 0); })() : undefined }); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); return;
  }
  if (TEST_HOOKS && url === '/__t/dyn') {   // (tests only, never on a real server: every crate, ball and spring in every world, as the server has it)
    const out = []; for (const r of rooms.values()) if (r.world) out.push({ id: r.id, priv: r.priv ? 1 : 0, n: r.players.size, d: r.world.dyn.map(d => [d.uid >>> 0, d.kind, Math.round(d.x * 10) / 10, Math.round(d.y * 10) / 10, Math.round(d.rot * 1000) / 1000, d.burn > 0 ? 1 : 0, d.nap ? 1 : 0, d.gone ? 1 : 0, Math.round(d.vx), Math.round(d.vy), P._sup && !(d.burn > 0) ? (P._sup(r.world, d) ? 1 : 0) : -1]) });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
  }
  if (TEST_HOOKS && url === '/__t/mg') {   // (tests only: every world's mini games as the server has them; ?ball=x,y puts the first soccer ball there, moving at vx,vy)
    const q = (req.url.split('ball=')[1] || '').split(',').map(Number), out = [];
    for (const r of rooms.values()) { if (!r.world || !r.mg) continue; const w = r.world;
      if (q.length >= 2 && q.every(Number.isFinite)) { const s = r.mg.find(s => s.k === 'soc'), d = s && w.dyn.find(o => o.sb === s.i && !o.gone); if (d) { d.x = q[0]; d.y = q[1]; d.vx = q[2] || 0; d.vy = q[3] || 0; d.nap = false; d.sleep = false; d.st = 0; d.tpT = w.tick || 0; } }
      out.push({ id: r.id, priv: r.priv ? 1 : 0, games: (w.games || []).map(g => [g.k, g.x0, g.y0, g.x1, g.y1, g.tx, g.ty, g.b ? 1 : 0]), st: r.mg.map(s => s.k === 'soc' ? { st: s.st, L: s.L, R: s.R, ball: s.d ? [Math.round(s.d.x), Math.round(s.d.y), s.d.gone ? 1 : 0] : null } : { sc: [...s.sc], pz: s.pz, shots: s.shots.length, item: s.item, st: s.st, h: s.h, bars: [...s.bars], lv: [...s.lives] }) }); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
  }
  if (TEST_HOOKS && url === '/__t/dc') {   /* (tests only, v305: every world's decorations as the server has them, any of them in the owner book (there should be none), and its bases) */
    const out = []; for (const r of rooms.values()) { const B = bstate(r); if (!B) continue; const bk = owBook(B) || {}; out.push({ id: r.id, priv: r.priv ? 1 : 0, recs: B.misc.filter(x => x[0] === 'dc'), w: r.world && r.world.dcs ? [...r.world.dcs.values()] : [], book: Object.keys(bk).filter(k => k.indexOf('m:dc,') === 0).length, bases: B.misc.filter(x => x[0] === 'base') }); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
  }
  if (TEST_HOOKS && url === '/__t/rope') {   /* (tests only, v316: every world's rope bridges as the server has them: id, its two ends, gone, the tile at each end; and the rule) */
    const out = []; for (const r of rooms.values()) { const w = r.world, B = bstate(r); if (!w) continue; out.push({ id: r.id, priv: r.priv ? 1 : 0, rule: w.zn && w.zn.rf ? 0 : 1, dels: B ? B.dels.filter(q => q[0] === 'r').length : 0, ropes: (w.ropes || []).filter(q => q.q).map(q => [q.uid >>> 0, q.q[0], q.q[1], q.q[2], q.q[3], q.gone ? 1 : 0, P.tile(w, q.q[0], q.q[1]), P.tile(w, q.q[2], q.q[3])]) }); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
  }
  if (TEST_HOOKS && url === '/__t/held') {   /* (tests only, v316: in the public world, a few blocks of dirt or ice that something needs (P.thingHeld) for each kind, the sky now (roomPhase) and where maps start; ?x=&y= that one block) */
    const room = [...rooms.values()].find(r => !r.priv && r.world), out = { ph: room ? roomPhase(room, Date.now()) : -1, st: ((mods.pub || cleanPub()).day || {}).st };
    if (room) { const w = room.world, G = (x, y) => { const t = P.tile(w, x, y); return t === 1 || t === 3; }, add = (k, x, y) => { if (G(x, y) && P.thingHeld(w, x, y, 0) === k && (out[k] = out[k] || []).length < 6 && !out[k].some(q => q[0] === x && q[1] === y)) out[k].push([x, y]); };
      out.rule = w.zn && w.zn.rf ? 0 : 1; const qs = new URLSearchParams(req.url.split('?')[1] || ''); if (qs.has('x')) { const x = +qs.get('x'), y = +qs.get('y'); out.at = [P.tile(w, x, y), P.thingHeld(w, x, y, 0)]; }
      for (const o of w.see) if (!o.gone) for (let y = Math.ceil((o.cy - 10) / P.TS); y * P.TS <= o.cy + 70; y++) { add('see', Math.floor((o.cx - 1) / P.TS), y); add('see', Math.floor(o.cx / P.TS), y); }
      for (const o of w.pads) if (!o.gone) for (let i = 0; i < (o.w || 2); i++) add('pad', o.x + i, o.y);
      for (let i = 0; i < w.grid.length && !(out.spr && out.spr.length >= 6); i++) if (w.grid[i] === 6) add('spr', i % w.W, Math.floor(i / w.W) + 1);
      for (const e of w.elv || []) if (!e.gone) for (let x = e.q[0] - 1; x <= e.q[0] + P.ELV_W; x++) add('elv', x, e.q[2]);
      out.flat = []; for (let y = 8; y < w.H - 2 && out.flat.length < 3; y++) for (let x = 8; x < w.W - 8 && out.flat.length < 3; x += 3) { let fine = G(x, y) && G(x + 1, y) && G(x, y + 1) && G(x + 1, y + 1) && !P.thingHeld(w, x, y, 0) && !P.thingHeld(w, x + 1, y, 0); for (let yy = y - 4; yy < y && fine; yy++) for (let xx = x - 2; xx <= x + 3; xx++) if (P.tile(w, xx, yy) !== 0 || P.gadgetTile(w, xx, yy)) { fine = false; break; }
        if (fine && miscOkZ(w, ['pad', x, y, 1]) && !P.miscClash(w, ['pad', x, y, 1]) && !inZoneT(w, x, y - 1) && !(w.dyn || []).some(d => Math.abs(d.x - (x + 1) * P.TS) < 200 && Math.abs(d.y - y * P.TS) < 200)) out.flat.push([x, y]); } }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
  }
  if (TEST_HOOKS && url === '/__t/acsave') { acctSaveAll(); res.writeHead(200); return res.end('{}'); }   /* (tests only, v306: every account written to its file now) */
  if (TEST_HOOKS && url === '/__t/bud') { testBud = +(req.url.split('n=')[1] || 0) || 0; res.writeHead(200); return res.end('{}'); }
  if (TEST_HOOKS && url === '/__t/sw') {   // (tests only: every gate, button, plate, coin taken and ground spring, as the server has them)
    const out = []; for (const r of rooms.values()) if (r.world) { const w = r.world, B = bstate(r); out.push({ id: r.id, priv: r.priv ? 1 : 0, n: r.players.size, doors: w.doors.map(d => [d.uid >>> 0, d.x, d.y, d.h, d.open ? 1 : 0, d.gone ? 1 : 0]), btns: w.btns.map(q => [q.x, q.y, q.on ? 1 : 0, Math.round((q.left || 0) * 10) / 10, q.gone ? 1 : 0]), plates: w.plates.map(q => [q.x, q.y, q.on ? 1 : 0, q.gone ? 1 : 0]), sspr: [...(w.sspr || [])].filter(i => w.grid[i] === 6), misc: B ? B.misc.length : 0, gates: B ? B.gates.length : 0, tk: takenList(r).map(e => e[0]) }); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
  }
  if (url === '/version') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({ build: BUILD, home: HOME_URL, v: GAME_V, cp: P.COMPAT }));
  }
  const f = FILES[url];
  if (!f) { res.writeHead(404); return res.end('Not found'); }
  let key = '';
  if (f.type.indexOf('text/html') === 0) {   // the share image needs a full web address, so this site's own address is filled in
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().replace(/[^A-Za-z0-9.:\-]/g, '');
    key = proto.replace(/[^a-z]/g, '') + '://' + host;
  }
  // each file is made ready once (and squeezed with gzip once), then simply handed out: a page load costs the server almost nothing, and about a fifth of the data
  const cache = f.cache || (f.cache = new Map()); if (key && !cache.has(key) && cache.size >= 6) key = cache.keys().next().value;   // (a made-up address in the request does not make the server prepare the page all over again: past a few, the first one is used)
  let c = cache.get(key);
  if (!c || c.src !== f.data) {
    const raw = key ? Buffer.from(f.data.toString('utf8').split('__ORIGIN__').join(key).split('__BUILD__').join(BUILD)) : f.data;
    const zip = /^(text\/|application\/(javascript|json|manifest)|image\/svg)/.test(f.type) && raw.length > 1024;
    c = { src: f.data, raw, gz: zip ? zlib.gzipSync(raw, { level: 9 }) : null }; cache.set(key, c);
  }
  const gz = c.gz && /\bgzip\b/.test(String(req.headers['accept-encoding'] || '')), body = gz ? c.gz : c.raw;
  useOut(body.length + 300);
  const hd = { 'Content-Type': f.type, 'Cache-Control': f.type.indexOf('image/') === 0 ? 'public, max-age=3600' : 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' }; if (key) hd['Content-Security-Policy'] = "frame-ancestors 'self'; object-src 'none'; base-uri 'self'"; if (c.gz) hd.Vary = 'Accept-Encoding'; if (gz) hd['Content-Encoding'] = 'gzip';   // (CSP: the page cannot be shown inside somebody else's site)
  res.writeHead(200, hd);
  res.end(body);
}));
function ubWeb(fn) { return (req, res) => { const t0 = performance.now(); try { return fn(req, res); } finally { cost.web += performance.now() - t0; } }; }   /* (v304: web pages, timed for the usage book) */

const wss = new WebSocketServer({ server, maxPayload: 65536, perMessageDeflate: false });   // (a world's memory, sent back by a player after a restart, comes in parts of up to 60 KB)

// Worlds are numbered 1, 2, 3...  Everyone goes to the lowest-numbered world with space; a new world only opens when the others are full.
function roomFresh(r) {   // a public world this server knows nothing about (it was restarted and lost its memory): a player who was here may have it
  if (!r || r.priv || r.seeded || !r.virgin) return false;
  if (r.snapAt && Date.now() - r.snapAt > 5000) return false;   // (this server has been handing out its own memory of this world for a while: it has not forgotten anything, so nobody's copy is taken over it and the world is never loaded afresh under the players)   // (virgin: there was no memory of it at all when it was opened)
  const b = r.build; return !b || (!b.props.length && !b.misc.length && !b.gates.length && !b.cps.length && !(b.dels || []).length);
}
function snapFor(r) {   // a world's memory as the players keep it: what is built, and where everything is that has been moved
  const w = r.world; if (!w) return null;
  const d = []; for (const o of w.dyn) { if (o.burn >= 1e9) d.push([o.uid >>> 0, 0, 0, 0, 1]); else if (!(o.burn > 0) && (Math.abs(o.x - o.hx) > 1 || Math.abs(o.y - o.hy) > 1 || Math.abs(o.rot) > 0.005)) d.push([o.uid >>> 0, Math.round(o.x * 10) / 10, Math.round(o.y * 10) / 10, Math.round(o.rot * 1000) / 1000]); }
  return { d, s: w.see.filter(q => Math.abs(q.ang) > 0.001).map(q => [q.uid >>> 0, Math.round(q.ang * 1000) / 1000]) };
}
setInterval(() => {   // every few seconds everyone is told the fingerprint of their world: a device that has something else asks for the whole of it again
  for (const r of rooms.values()) { if (!r.players.size) continue; const B = bstate(r); if (!B) continue; const msg = '{"t":"bh","h":' + P.buildHash(B) + '}'; for (const p of r.players.values()) if (p.has && p.ws.readyState === 1) { try { p.ws.send(msg); } catch (e) {} } }
}, 5000).unref();
const hashStr = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
setInterval(() => {   // every few seconds each player is given the world's memory (only when it changed): if this server ever forgets, the last one here brings it back
  const now = Date.now();
  for (const r of rooms.values()) {
    if (r.priv || !r.world || !r.players.size) continue;
    const sn = snapFor(r); if (!sn) continue;
    const bs = JSON.stringify(bstate(r)), bh = hashStr(bs), ds = JSON.stringify(sn), dh = hashStr(ds);
    for (const p of r.players.values()) {
      if (!p.has || p.ws.readyState !== 1 || (p.sbh === bh && p.sdh === dh)) continue;
      const msg = '{"t":"wsnap","k":"' + wkey(r.id) + '","at":' + now + ',"bh":"' + bh + '"' + (p.sbh === bh ? '' : ',"b":' + bs) + ',"w":' + ds + '}';
      try { p.ws.send(msg); p.sbh = bh; p.sdh = dh; if (!r.snapAt) r.snapAt = now; } catch (e) {}
    }
  }
}, 10000).unref();
function loadSaved(r) {   // what this map's room had the last time it was played (things built and where everything ended up)
  const sv = savedWorlds.get(wkey(r.id)); r.build = null; r.snapDyn = undefined; r.snapSee = undefined; r.virgin = !sv; r.seeded = false; r.seedBy = null;
  if (sv) { if (sv.build) r.build = sv.build; r.snapDyn = sv.dyn; r.snapSee = sv.see; r.taken = takenFrom(sv.tk); r.gf = gfFrom(sv.gf); }   // (coins and diamonds taken in the last 10 minutes stay taken, even after the server restarted)
}
function findRoom() {
  const full = [];
  for (let id = 1; id <= rooms.size + 1; id++) {
    const r = rooms.get(id);
    if (r && r.players.size >= MAX_PLAYERS) { full.push(id); continue; }
    if (r) return { room: r, full };
    const nr = { id, players: new Map(), finishers: [], bornAt: Date.now(), fk: pickFin(id), gk: pickGk(id) };
    loadSaved(nr);   // (a world that was here before comes back as it was)
    rooms.set(id, nr);
    return { room: nr, full };
  }
}


/* ---------- the shared world ----------
   Every world (public or private) has ONE set of crates, balls, planks and gates, worked out here with the same physics the game uses (physics.js).
   Players never touch each other, but everybody pushes the same things. Each device is sent where things are and shows exactly that. */
let SIMDT = 1 / 120;   // (the same step the players' own devices take, so everything moves exactly as it does there; only a server that cannot keep up takes bigger steps, see health below)
function srvTerrain(w, tx, r, to) {
  if (tx < 0 || tx >= w.W || r < 0 || r >= w.H) return;
  const i = r * w.W + tx, cur = w.grid[i]; if (cur === 4 || cur === 9 || (cur === 6 && to !== 1)) return;   // (a ground spring can only be turned back into plain ground)
  w.grid[i] = to === 7 ? 1 : to;
  { const g = P.dcGroundGone(w, tx, r); if (g) (w._dcGone || (w._dcGone = [])).push(...g); }   /* (v306: its decorations go with it; dcGoneSync takes them off the room's list) */
  if (w.grid[i] === 1 || w.grid[i] === 3) P.liftOut(w, tx, r); else P.wakeAround(w, tx * P.TS - 4, r * P.TS - 4, (tx + 1) * P.TS + 4, (r + 1) * P.TS + 4);   // (ground taken away: whatever rested on it falls, whether anybody is near or not)
}
function srvBounce(w, tx, r, n, sup) { P.setPad(w, tx, r, n, sup); }
function ropeTidy(r, w, live) {   /* (v316) rope bridges that hang from nothing at one end (their ground went before v316, or while the owner had it the old way) go, as if deleted. live: tell everybody here */
  const L = P.ropeLoose(w); if (!L.length) return; const B = bstate(r); if (!B) return;
  for (const rp of L) { if (B.dels.length >= ROOM_DELS) break; const q = ['r', rp.uid >>> 0]; if (!B.dels.some(e => e[0] === 'r' && e[1] === q[1])) B.dels.push(q); P.applyDel(w, q); worldsDirty = true; if (live) broadcast(r, { t: 'pdel', g: q, o: 0 }); }
}
function dcGoneSync(r, w0) {   /* (v306) decorations whose ground went: off the room's list of what is built, so they never come back */
  const w = w0 || (r && r.world); if (!w || !w._dcGone || !w._dcGone.length) return; const g = w._dcGone; w._dcGone = null; const B = bstate(r); if (!B) return;
  for (const [x, y] of g) for (let i = B.misc.length - 1; i >= 0; i--) { const q = B.misc[i]; if (q[0] === 'dc' && q[1] === x && q[2] === y) { B.misc.splice(i, 1); worldsDirty = true; } }
}
function srvMisc(w, q) {
  const k = q[0], TS = P.TS;
  if (k === 'bnc' || k === 'spr' || k === 'sspr') srvBounce(w, q[1], q[2], k === 'bnc' ? 2 : 1, k === 'sspr');
  else if (k === 'tl') { if (q[3] === -1) { const i = q[2] * w.W + q[1]; if (q[1] >= 0 && q[1] < w.W && q[2] >= 0 && q[2] < w.H) srvTerrain(w, q[1], q[2], w.orig[i]); } else srvTerrain(w, q[1], q[2], q[3]); }
  else if (k === 'lav') { const i = q[2] * w.W + q[1]; if (q[2] < w.H && q[1] >= 0 && q[1] < w.W && (w.grid[i] === 1 || w.grid[i] === 3)) { w.grid[i] = 2; { const g = P.dcGroundGone(w, q[1], q[2]); if (g) (w._dcGone || (w._dcGone = [])).push(...g); }   /* (v306: ground turned to lava takes its decorations too) */ P.wakeAround(w, q[1] * TS - 4, q[2] * TS - 4, (q[1] + 1) * TS + 4, (q[2] + 1) * TS + 4); } }   // (v261: whatever rested on that ground wakes and sinks into the lava, never left lying on it)
  else if (k === 'see') { const cx = (q[1] + 1) * TS, cy = q[2] * TS - 46; w.see.push({ cx, cy, hl: (q[3] === 1 ? 5 : 3) * TS, tilt: 0, ang: 0, av: 0, tq: 0, uid: P.hash32('s' + Math.round(cx) + ',' + Math.round(cy)) }); }
  else if (k === 'base') P.addBase(w, q);
  else if (k === 'por') P.addPortal(w, q);
  else if (k === 'rope') P.addRope(w, q);   // (checked when it was built; it stays even if the ground around it changes later)
  else if (k === 'elv') P.addElv(w, q);   // (v255: an elevator, the same way)
  else if (k === 'pwr') P.addPwr(w, q);
  else if (k === 'pad') P.addPad(w, [q[1], q[2], q[3]]);
  else if (k === 'dc') P.addDeco(w, q);   /* (v305: a decoration: only to look at, kept so the world knows it is there) */
}
function srvGate(w, q) { P.addBuiltGate(w, q); }   // (a gate and its plate, or its red button)
/* (v315) the point that pushes things for a player (p.qx, p.qy) is held back by a crate, ball or spring that the player's own screen is already past: they jumped
   over it there, or rolled by it. Over a slow connection it then pushed that thing along behind them all the way, and out in front of them once they stopped.
   Now, when their device says it is pushing nothing (p.press, sent with every position) and where they really are is clear of every crate, ball and spring,
   the point goes straight there, through what held it. Pushing something for real (the device says so) works as it always has */
const THRU_GAP = 24;   // (px: further behind than this. Two pictures of the same thing on a slow connection differ by less while somebody really pushes it)
function pushThru(w, q) {   // (looked at before the point touches anything this step, so it never gives the thing even one shove first)
  const p = q.p; if (!p || p.press || p.dead || !Number.isFinite(q.tx)) return;
  const gx = q.tx - q.x, gy = q.ty - q.y; if (gx * gx + gy * gy < THRU_GAP * THRU_GAP) return;
  if (P.ballPen(w, q.x, q.y, P.R + 1.5) <= 0) return;   // (at something, or held back by it: not just following along behind)
  if (P.ballPen(w, q.tx, q.ty, P.R - 2.5) > 0 || P.inSolidAt(w, q.tx, q.ty, P.R - 2)) return;   // (where they are is clear: a pixel or two of difference between the two pictures is no reason to stay)
  q.x = q.tx; q.y = q.ty; p.thruN = (p.thruN | 0) + 1;
}
// where the finish is this round: each public map has up to 4 spots and a new one is drawn every round; a private world uses the one its host chose
const mapMemo = new Map();   // maps made here and kept: making one is the single most expensive thing the server does, so the public map (and a few private ones) are made once and kept
const PUB_SEED = TEST_HOOKS && /^\d+$/.test(process.env.PUB_SEED || '') ? maps.seedClamp(+process.env.PUB_SEED) : -1;   // (tests only: every public round on this seed)
/* (v282) which map a public round plays: the one the owner put next in line (mods.pub.q, taken when its round starts and kept as mods.pub.cs = [round, map]),
   or one drawn by the owner's weights (mods.pub.mix; as the game came, exactly maps.pubSeed) */
function pubSeedOf(slot) { const q = pubRule(); if (q) { if (q.cs && q.cs[0] === slot) return q.cs[1]; if (q.q && q.q.length && slot > curSlot && slot === slotAfter(curSlot)) return q.q[0]; if (PUB_SEED >= 0) return PUB_SEED; return maps.pubSeedMix(slot, q.mix); } return PUB_SEED >= 0 ? PUB_SEED : maps.pubSeed(slot); }   /* (PUB_SEED, tests only: the one map every round draws; a map put in line still comes first) */
const seedOfSlot = slot => slot >= PRIV_BASE ? maps.seedClamp(slot - PRIV_BASE) : pubSeedOf(slot);   // (v263: a public round's map is one of the million seeds; a private world's slot is PRIV_BASE + its seed)
const memoTrim = (...keep) => { const pub = seedOfSlot(curSlot); for (const k of mapMemo.keys()) { if (mapMemo.size <= 4) break; if (k !== pub && !keep.includes(k)) mapMemo.delete(k); } };   // (the oldest go first, never the public one)
function genMap(i) {   // a seed's map (v263: any of the million)
  i = maps.seedClamp(i);
  let m = mapMemo.get(i); if (m) { mapMemo.delete(i); mapMemo.set(i, m); return m; }
  m = maps.generate(i); mapMemo.set(i, m); noteEv('a new map was made'); memoTrim(i);
  return m;
}
/* The next public map is made a few minutes early, and a private game's map as soon as it is asked for, on the side (in other threads), so the world
   everybody is playing in never stops for it (v263: big maps take a second or more to make). v267: that thread runs at the lowest priority (Linux: nice 19
   for the thread alone), so on a server with one processor the game always goes first and making a map only uses what is left over. */
const genBusy = new Set();
function mapWait(r, p, raw) {   // (v263) a private world opening while its map is still being made in another thread: the message is handled again in a moment (for up to 8 s; after that the map is made here)
  const sd = seedOfSlot(rslot(r)); if (r.world || mapMemo.has(sd) || !genBusy.has(sd) || !p.reMsg) return false;
  if (!r.mapWaitAt) r.mapWaitAt = Date.now(); if (Date.now() - r.mapWaitAt > 8000) return false;
  p.msgs = Math.max(0, p.msgs - 1); setTimeout(() => { if (p.ws.readyState === 1) try { p.reMsg(raw, false); } catch (e) {} }, 60); return true;
}
function genAhead(i) {
  i = maps.seedClamp(i); if (mapMemo.has(i) || genBusy.has(i) || genBusy.size >= 2) return;
  let wk; try { const { Worker } = require('worker_threads'); wk = new Worker("const { parentPort, workerData } = require('worker_threads'); try { const tid = +require('fs').readlinkSync('/proc/thread-self').split('/').pop(); if (tid > 0) require('os').setPriority(tid, 19); } catch (e) {} const m = require(workerData.f).generate(workerData.i); try { m.monSea = require(workerData.p).monSea(m); } catch (e) {} parentPort.postMessage(m);", { eval: true, workerData: { f: require.resolve('./maps.js'), p: require.resolve('./physics.js'), i } }); }   /* (v308: and where its big water is, for the sea serpents) */
  catch (e) { genMap(i); return; }
  genBusy.add(i);
  wk.once('message', m => { if (!mapMemo.has(i) && m && m.W) { mapMemo.set(i, m); memoTrim(i); } });
  wk.once('error', () => {}); wk.once('exit', () => { genBusy.delete(i); });
}
setInterval(() => { if (nextAt(curSlot) - Date.now() < 3 * 60000) genAhead(seedOfSlot(slotAfter(curSlot))); }, 30000).unref();
try { genMap(seedOfSlot(curSlot)); } catch (e) {}   // (v263: the public map is made before the server takes anybody in, so the first hello is answered at once)
function finCount() { const m = genMap(seedOfSlot(curSlot)); return (m.fins || [1]).length; }
function pickGk(id) {   // (v249) which mini games a public world plays this round: one of the map's four layouts, and how many of its games (MG_SET=0..3: that layout with all of them, none: no games, for tests)
  if (/^[0-3]$/.test(process.env.MG_SET || '')) return +process.env.MG_SET;
  if (process.env.MG_SET === 'none') return maps.gkMake(0, 0);
  return maps.fixedOf(seedOfSlot(curSlot)).gk;   // (v263: the map's seed fixes them, the same as anyone playing that seed gets)
}
function pickFin(id) {   // where the finish is in a public world: the same for this map and this world every time, so a server restart (or a world that empties and fills again) never moves it in the middle of a round
  const sd = seedOfSlot(curSlot); if (sd < maps.CLASSIC) return 0; const n = finCount(); return Math.min(n - 1, Math.floor(maps.fixedOf(sd).u * n));   // (v263: the map's seed fixes where its finish is: the same sum as maps.finOf, from the map made here)
}
/* A guard against too many private games at once. Plenty can run side by side; a new one is only turned away when there are a great many already,
   or when the server is truly falling behind (it has already dropped to its slowest setting) while a fair number are open. */
const PRIV_ROOMS = Math.max(4, +process.env.PRIV_ROOMS || 80), PRIV_ROOMS_BUSY = Math.max(2, +process.env.PRIV_ROOMS_BUSY || 12);
function privCount() { let n = 0; for (const r of rooms.values()) if (r.priv) n++; return n; }
function privFull() { const n = privCount(); if (n >= PRIV_ROOMS || (health.level >= 3 && n >= PRIV_ROOMS_BUSY)) return true;
  try { if (n >= 4 && process.memoryUsage().rss > MEM_LIMIT * 0.72) { noteEv('no new private world: memory is short'); return true; } } catch (e) {}   /* (v276: every private world keeps its own map and everything in it in memory, 30 to 50 MB for a big one. On a small server memory runs out long before the processor does, so past 72% no new one is opened until some close) */
  return false; }
function roomMap(room) { return maps.withGames(maps.withFin(genMap(seedOfSlot(rslot(room))), room.fk | 0), room.gk | 0); }
const inZoneT = (w, tx, ty) => P.zoneT(P.zmap(w), tx, ty);   /* (v288: with the sizes the owner set for this world's circles) */
function miscOkZ(w, q) {   // (the same rule every device uses: nothing built in the start zone or around the finish, wherever the finish is this round)
  if (!Array.isArray(q)) return false;
  if (q[0] === 'por' || q[0] === 'rope') return !inZoneT(w, q[1], q[2]) && !inZoneT(w, q[3], q[4]);
  if (q[0] === 'elv') { for (let c = q[1]; c < q[1] + P.ELV_W; c++) for (let y = q[2] - 2; y <= q[3]; y++) if (inZoneT(w, c, y)) return false; for (const B of P.elvBtnsOf(q)) if (inZoneT(w, B[0], B[1] - 1)) return false; return true; }   // (v255: none of its shaft, nor its buttons)
  return !inZoneT(w, q[1], q[2]) && !inZoneT(w, q[1] + 1, q[2]);
}
/* bases: inside somebody's base only they can build. bLock(w, px, py, otag): is this spot in a base that is not this player's? */
function bLock(w, px, py, otag, del) { if (!w || !w.bases) return false; const all = !del && w.zn && w.zn.own === 0;   /* (v288: the owner's rule that nobody builds in a base, its owner neither. Taking things away in your own base is still yours) */ for (const b of w.bases) { const dx = px - b.cx, dy = py - b.cy; if (dx * dx + dy * dy <= b.r * b.r && (all || (b.o >>> 0) !== ((otag || 0) >>> 0))) return true; } return false; }
const mkey = q => q.slice(0, q[0] === 'por' || q[0] === 'rope' ? 5 : 3).join(',');
function gateOkZ(w, q) { if (!Array.isArray(q) || q.length < 5) return false; return !inZoneT(w, q[0], q[1]) && !inZoneT(w, q[3], q[4]) && !(q.length >= 7 && inZoneT(w, q[5], q[6])); }   // (exactly the client's validGate)
const MG_CAPS = new Map();   // (v240: what each player has earned from gem dash this hour, so it is a game and not a mine)
const gSigOf = B => B ? (B.props || []).length + '|' + (B.gates || []).length + '|' + (B.misc || []).length + '|' + (B.cps || []).length + '|' + (B.dels || []).length : '';   // (v238: anything built or deleted: which mini games there are is looked at again)
function roomWorld(room) {   /* (v304: how long putting a world together takes, for the usage book) */
  if (room.world) return room.world;
  const o0 = performance.now(); try { return roomWorld0(room); } finally { const ms = performance.now() - o0; cost.open += ms; if (cost.inTick) cost.openT += ms; }
}
function roomWorld0(room) {
  const m = roomMap(room), w = P.makeWorld(m); cost.opens++;
  w.orig = w.grid.slice(); w.closeDelay = 0.15;   /* (v262: a plate gate shuts almost the moment nothing is on its plate: just enough not to flicker, never long enough to run through after stepping off) */  w.focus = []; w.follow = false;
  const B = bstate(room);
  owDiff(B, () => { P.normBuild(B); if (B.props) for (let i = B.props.length - 1; i >= 0; i--) if (P.zoneP(m, B.props[i][1], B.props[i][2], P.TS * 0.6)) B.props.splice(i, 1); });   // (nothing built stands in the no-build circles: the same rule every device uses)
  (B.dels || []).forEach(q => { try { if (P.coordDel(q)) P.applyDel(w, q); } catch (e) {} });   // (the map's own portals and boosters that were deleted: before anything built goes in)
  (B.misc || []).forEach(q => { try { if (miscOkZ(w, q)) srvMisc(w, q); } catch (e) {} });
  if (w._dcGone) dcGoneSync(room, w);   /* (v306: a decoration kept from before whose ground was dug out later: off the list now) */
  owDiff(B, () => { if (B.gates) for (let i = B.gates.length - 1; i >= 0; i--) if (!gateOkZ(w, B.gates[i])) B.gates.splice(i, 1); });
  (B.gates || []).forEach(q => { try { srvGate(w, q); } catch (e) {} });
  { const rd = P.bookReader(owBook(B)); (B.props || []).forEach(q => { try { const d = P.addProp(w, q[0], q[1], q[2]), t0 = rd('p', q); if (d) { d.brec = q; const t = t0 !== undefined ? t0 : B.po ? B.po[q.join(',')] : undefined; if (t !== undefined) d.ownTag = t >>> 0; else if (room.priv && room.priv.hostTag) d.ownTag = room.priv.hostTag >>> 0; } } catch (e) {} }); }
  (B.dels || []).forEach(q => { try { if (!P.coordDel(q)) P.applyDel(w, q); } catch (e) {} });   // (and what was deleted stays deleted)
  let restored = false;
  if (room.snapDyn && room.snapDyn.length && Array.isArray(room.snapDyn.find(q => q)) && room.snapDyn.find(q => q).length >= 4) {   // (saved by name: each thing finds its own entry)
    for (const q of room.snapDyn) { if (!q) continue; const d = w.dynBy.get(q[3] >>> 0); if (!d || d.gone) continue; restored = true; if (q[4]) { d.burn = 1e9; d.x = d.y = -99999; d.vx = d.vy = 0; continue; }   /* (the map's own toys at the start that an older version burned up there come back) */ if (Number.isFinite(q[0]) && Number.isFinite(q[1])) { d.x = q[0]; d.y = q[1]; d.rot = q[2] || 0; d.vx = d.vy = 0; d.av = 0; d.nap = true; d.rest = 0; } }
  } else if (room.snapDyn && room.snapDyn.length === w.dyn.length) { for (let i = 0; i < w.dyn.length; i++) { const q = room.snapDyn[i], d = w.dyn[i]; if (q && !d.gone && Number.isFinite(q[0]) && Number.isFinite(q[1])) { d.x = q[0]; d.y = q[1]; d.rot = q[2] || 0; d.vx = d.vy = 0; d.av = 0; d.nap = true; d.rest = 0; } } }
  if (Array.isArray(room.snapSee)) for (const q of room.snapSee) { const e = Array.isArray(q) && w.see.find(o => o.uid === (q[0] >>> 0)); if (e && Number.isFinite(q[1])) e.ang = q[1]; }
  room.seedOk = !room.priv && !restored && !(room.snapDyn && room.snapDyn.length === w.dyn.length); room.seedBy = null; room.worldAt = Date.now();   // (a world the server has no memory of: the first player who remembers it can tell it where everything was)
  room.snapDyn = undefined; room.snapSee = undefined;
  room.world = w; room.verN = 1; room.acc = 0; room.dsig = ''; room.tk = 0;
  w.dyn.forEach(d => { d.ver = 1; d.lx = d.x; d.ly = d.y; d.lr = d.rot; d.lb = false; });
  w.see.forEach(s => { s.lang = s.ang; });
  try { P.znSet(w, (mods.pub || {}).zn, !!room.priv); ropeTidy(room, w, false); } catch (e) { errLog('rope tidy', e); }   /* (v316) */
  P.setGames(w, P.liveGames(m, B)); room.gSig = gSigOf(B);   // (v238: the map's mini games, except where something was built in one, and the ones players built)
  room.mg = P.mgNew(w); for (const d of w.dyn) if ((d.sb >= 0 || d.mgo) && !d.gone) P.mgHome(w, d);   // (v238: the mini games start over with the world: nothing about them is ever kept)
  return w;
}
const worldAdd = {   // somebody built something: it goes into the shared world straight away
  prop: (r, q, replay) => { if (r.world) { const d = P.addProp(r.world, q[0], q[1], q[2]);
    if (replay) { const e = d.r || d.hw; for (let k = 0; k < 12 && r.world.dyn.some(o => o !== d && !(o.burn > 0) && Math.abs(o.x - d.x) < e + (o.r || o.hw) - 2 && Math.abs(o.y - d.y) < e + (o.r || o.hh) - 2); k++) d.y -= e * 2 + 1; }   /* (something built long ago, coming back where it was first put: if that spot is taken, it goes on top instead of inside, so nothing ever bursts apart) */
    d.ver = ++r.verN; (r.chg = r.chg || []).push(d); d.lx = d.x; d.ly = d.y; d.lr = d.rot; d.lb = false; d.brec = q; return d; } },
  misc: (r, q) => { if (r.world) { srvMisc(r.world, q); dcGoneSync(r); } },
  gate: (r, q) => { if (r.world) srvGate(r.world, q); },
  del: (r, q) => { if (!r.world) return; const d = q[0] === 'b' ? r.world.dynBy.get(q[1] >>> 0) : null; if (P.applyDel(r.world, q) && d) { d.ver = ++r.verN; (r.chg = r.chg || []).push(d); } }
};
function doorSig(w) {
  let s = ''; for (const o of w.doors) s += (o.open ? 1 : 0) + (o.latched ? 2 : 0); s += '|'; for (const q of w.btns) s += q.on ? 1 + '.' + (q.rf || 0) : 0; s += '|'; for (const q of w.plates) s += q.on ? 1 : 0; return s;
}
function doorPacket(room) {
  const w = room.world, d = [], b = [], p = [];
  w.doors.forEach(o => { d.push(o.uid, (o.open ? 1 : 0) | (o.latched ? 2 : 0)); });
  const bt = []; w.btns.forEach((q, i) => { if (q.on) { b.push(i); bt.push(Math.round(q.left === undefined ? P.BTN_T : q.left)); } });   // (bt: seconds each pressed button has left)
  w.plates.forEach(q => { if (q.on) p.push(P.hash32('l' + q.x + ',' + q.y)); });
  return { t: 'dr', d, b, bt, p };
}
function plankSend(room, planks, only) {
  if (!planks.length) return;
  const buf = Buffer.allocUnsafe(4 + planks.length * 16); buf[0] = 7; buf.writeUInt16LE(rslot(room) & 0xFFFF, 1); buf[3] = planks.length;   // (type 7: as type 5, plus which player's device is turning it right now)
  planks.forEach((s, k) => { const o = 4 + k * 16; buf.writeUInt32LE(s.uid >>> 0, o); buf.writeFloatLE(s.ang, o + 4); buf.writeFloatLE(Number.isFinite(s.av) ? s.av : 0, o + 8); buf.writeUInt32LE(s.ownT > 0 ? s.ownBy >>> 0 : 0, o + 12); });
  if (only) { if (only.ws.readyState === 1) only.ws.send(buf, { binary: true }); return; }
  for (const p of room.players.values()) if (p.ws.readyState === 1) p.ws.send(buf, { binary: true });
}
let simLast = Date.now();
const ROOM_KEEP_MS = 15 * 60 * 1000;
/* ---------- the public worlds are remembered ----------
   What was built (dirt, gates, props) and where every crate and ball is are written to disk, so a world that empties out, or a server that restarts, comes back exactly as it was
   (until the map changes). */
const WORLD_FILE = process.env.WORLD_FILE || path.join(path.dirname(LINKS_FILE), 'world.json');
const savedWorlds = new Map(), WORLDS_KEEP = 40; let worldsDirty = false;
try {
  const o = JSON.parse(fs.readFileSync(WORLD_FILE, 'utf8'));
  if (o && o.maps) for (const k in o.maps) { const v = o.maps[k]; if (v && Array.isArray(v.dyn) && /^\d+:\d+$/.test(k)) savedWorlds.set(k, v); }   // (every map keeps what was built on it, for good: it comes back with the map)
  else if (o && Number.isFinite(o.slot)) for (const k in (o.rooms || {})) { const v = o.rooms[k]; if (v && Array.isArray(v.dyn)) savedWorlds.set(maps.worldKey(seedOfSlot(o.slot)) + ':' + k, v); }   // (the older kind of file: one map only)
  console.log('Restored ' + savedWorlds.size + ' worlds from ' + WORLD_FILE);
} catch (e) {}
/* (v283) gifts given: which once-a-game gifts (a holiday's, your birthday's) each player has already had in this public game, by account. A device says so when it gives one
   (gifted), the welcome hands the list back (gf), and it is kept with the world, so leaving, another device or a restart never gives one twice */
const GF_OK = /^[gub]:[A-Za-z0-9_.:-]{1,70}$/;
const gfList = r => { const o = []; if (r.gf) r.gf.forEach((v, k) => { if (v.length) o.push([k, v]); }); return o.slice(0, 5000); };
const gfFrom = a => { const m = new Map(); if (Array.isArray(a)) for (const q of a) if (Array.isArray(q) && PUB.test(q[0]) && Array.isArray(q[1])) m.set(q[0], q[1].filter(x => typeof x === 'string' && GF_OK.test(x)).slice(0, 8)); return m; };
function snapRoom(r) {
  const w = r.world; if (!w) return r.snapDyn !== undefined ? { build: r.build || null, tk: takenList(r), gf: gfList(r), dyn: r.snapDyn, see: r.snapSee } : r.build ? { build: r.build, tk: takenList(r), gf: gfList(r), dyn: [], see: [] } : null;
  return { build: r.build || null, tk: takenList(r), gf: gfList(r), dyn: w.dyn.map(d => d.burn >= 1e9 ? [0, 0, 0, d.uid >>> 0, 1] : [Math.round(d.x * 100) / 100, Math.round(d.y * 100) / 100, Math.round(d.rot * 10000) / 10000, d.uid >>> 0]), see: w.see.map(q => [q.uid >>> 0, Math.round(q.ang * 1000) / 1000]) };   // (each thing by its name, so nothing can ever be put back in another's place; teeter-totters too)
}
const wkey = id => maps.worldKey(seedOfSlot(curSlot)) + ':' + id;   // a public world is remembered by its map and its room, never by when it was played
const worldStr = new Map();   // each remembered world, already written out as text: only the worlds people are in are written out again
let worldFileStr = '';
function keepWorlds(sync) { const t0 = performance.now(); try { keepWorlds0(sync); } finally { if (performance.now() - t0 > 15) noteEv('the worlds were saved'); } }   // (noted only when it took a while)
function keepWorlds0(sync) {
  for (const [id, r] of rooms) if (!r.priv && (r.world || r.snapDyn !== undefined || r.build)) {
    const k = wkey(id), sn = snapRoom(r), t = JSON.stringify(sn); savedWorlds.delete(k); savedWorlds.set(k, sn);   /* (to the end: the newest last) */
    if (worldStr.get(k) !== t) { worldStr.set(k, t); worldsDirty = true; }   // (nothing moved and nothing was built: nothing to write)
  }
  { const cur = seedOfSlot(curSlot) + ':'; for (const k of savedWorlds.keys()) { if (savedWorlds.size <= WORLDS_KEEP) break; if (!k.startsWith(cur)) { savedWorlds.delete(k); worldsDirty = true; } } }   /* (v263: with a million maps one seldom comes round again, so only the latest few are kept: the file and the memory stay small) */
  if (!worldsDirty) return; worldsDirty = false;
  const parts = []; savedWorlds.forEach((v, k) => { let t = worldStr.get(k); if (t === undefined) { t = JSON.stringify(v); worldStr.set(k, t); } parts.push(JSON.stringify(k) + ':' + t); });
  for (const k of worldStr.keys()) if (!savedWorlds.has(k)) worldStr.delete(k);
  const str = '{"maps":{' + parts.join(',') + '}}', tmp = WORLD_FILE + '.tmp';
  if (str === worldFileStr && !sync) return; worldFileStr = str;
  try { if (sync) { fs.writeFileSync(tmp, str); fs.renameSync(tmp, WORLD_FILE); } else fs.writeFile(tmp, str, er => { if (!er) fs.rename(tmp, WORLD_FILE, () => {}); }); } catch (e) {}
}
setInterval(() => keepWorlds(false), 20000).unref();
setInterval(() => {   // a private world whose host has not come back in ten minutes closes
  const t = Date.now();
  for (const [id, r] of rooms) if (r.priv && r.priv.away && t - r.priv.away > 10 * 60000) { for (const o of [...r.players.values()]) { send(o, { t: 'pclose', name: r.priv.hostName || 'The host' }); leave(o, true); } privTakenKeep(r); rooms.delete(id); }
}, 15000).unref();
setInterval(() => { const t = Date.now(); for (const [id, r] of rooms) if (r.players.size === 0 && !(id === 1 && !r.priv) && (!r.emptyAt || t - r.emptyAt > ROOM_KEEP_MS)) {   /* (the first public world is never put away: the next player to arrive finds it ready, instead of the server rebuilding it) */ if (!r.priv) { const sn = snapRoom(r); if (sn) { savedWorlds.set(wkey(id), sn); worldStr.delete(wkey(id)); worldsDirty = true; } } rooms.delete(id); } }, 30000).unref();
/* ----- bots in private worlds, when the host switches them on. They fill the world to 10 to 20 players in all (real people always come first: with 20 people there are none),
   come and go now and then, and live here on the server, so they push crates, tip planks, cross bridges and press buttons for everybody, just like a player ----- */
let botIdN = 0;
const BOT_GOALS = [10, 12, 14, 15, 16, 18, 20];
const fillOf = v => Number.isFinite(+v) && +v >= 2 ? Math.min(20, Math.round(+v)) : 0;   // (how many players in all the host wants in their world, bots making up the rest: 2 to 20; 0 from an older game, which lets the crowd wander between 10 and 20)
const botInfo = bt => [bt.id, bt.name, bt.color, bt.color2, bt.pat, bt.crown | 0];
function roomBots(room, w, dtReal) {
  const bs = room.bots || (room.bots = []);
  if (!room.priv) { if (bs.length) { for (const bt of bs) broadcast(room, { t: 'bl', id: bt.id }); bs.length = 0; } return; }
  if (bs.length) {   // the crowd: answers, help, and noticing what people build
    const ctx = roomCtx(room); ctx.players = [...room.players.values()].filter(p => p.has && !p.dead).map(p => ({ id: p.id, x: p.x, y: p.y }));
    ctx.balls = ctx.players.concat(bs.filter(bt => !(bt.dead > 0)).map(bt => bt.b));
    P.botSocial(bs, w, ctx, dtReal); ctx.asks.length = 0; ctx.builds.length = 0; ctx.fins.length = 0;
  }
  room.botRe = (room.botRe || 0) - dtReal;
  if (room.botRe <= 0) { room.botGoal = room.botGoal ? Math.max(10, Math.min(20, room.botGoal + [-2, -1, 0, 0, 1, 2][Math.floor(Math.random() * 6)])) : BOT_GOALS[Math.floor(Math.random() * BOT_GOALS.length)]; room.botRe = 300 + Math.random() * 420; }   // (the crowd changes slowly: now and then one comes or goes, never a stream of them)
  const want = room.botsOn ? Math.max(0, Math.min(MAX_PLAYERS, room.fill || room.botGoal || 15) - room.players.size) : 0;
  room.botT = (room.botT || 0) - dtReal;
  if (bs.length < want && room.botT <= 0) {
    const taken = n => bs.some(b => b.name === n) || [...room.players.values()].some(p => p.name === n);
    const bt = P.botMake(Object.assign({ id: 900000 + (botIdN++ % 90000), name: P.botName(taken) }, P.botLook())); P.botSpawn(bt, w); bs.push(bt);
    broadcast(room, { t: 'bj', b: [botInfo(bt)], say: 1 });
    room.botT = room.fill ? 0.5 + Math.random() * 1.2 : bs.length < 4 ? 0.4 + Math.random() * 0.8 : bs.length < want - 3 ? 1 + Math.random() * 3 : 20 + Math.random() * 40;   // (a world the host said how full to make fills up in a few seconds)
  } else if (bs.length > want && room.botT <= 0) {
    const i = Math.floor(Math.random() * bs.length), bt = bs[i]; bs.splice(i, 1); broadcast(room, { t: 'bl', id: bt.id, say: 1 });
    room.botT = room.botsOn ? (room.fill ? 0.5 + Math.random() * 0.8 : 1 + Math.random() * 2) : 0.3;   // (v234: the host asked for fewer: the extra bots go in a few seconds, not one every 2)
  }
}
const roomCtx = room => room.botCtx || (room.botCtx = Object.assign(P.botCtx(), { finKnown: true }));   // (in a private world the finish is on everybody's map)
function botOut(room, bt) {   // what a bot said, or a block it put down (or took back): everybody in the world gets it
  for (const o of bt.out) {
    if (o.k === 'msg' && (o.a !== undefined ? o.a >= 0 && o.a < 11 && o.b >= 0 && o.b < 15 : o.i >= 0 && o.i < EMOJIS)) broadcast(room, o.a !== undefined ? { t: 'bsay', id: bt.id, a: o.a, b: o.b } : { t: 'bsay', id: bt.id, i: o.i });   // (the same messages a player can send, nothing else)
    else if (o.k === 'tl' && room.world) {   // (bot blocks belong to this world only while it is open: they are never saved into anybody's own world)
      const q = ['tl', o.x, o.y, o.v === -1 ? -1 : 1]; srvMisc(room.world, q); dcGoneSync(room);
      const bt2 = room.botTl || (room.botTl = new Map()), key = o.x + ',' + o.y; if (o.v === -1) bt2.delete(key); else bt2.set(key, q);
      broadcast(room, { t: 'pobj', g: q, bot: 1 });
    }
  }
  bt.out.length = 0;
}
function stepRoomBots(room, w, dt) {   // one step for every bot in this world (inside the world's own steps, so they push things exactly like players)
  const bs = room.bots; if (!bs || !bs.length) return;
  const B = { n: 8 }, ctx = roomCtx(room);
  for (let i = bs.length - 1; i >= 0; i--) {
    const bt = bs[i], e = P.botStep(bt, w, dt, B, ctx); if (bt.out.length) botOut(room, bt);
    if (e === 'fin') { roomCtx(room).fins.push({ x: bt.b.x, y: bt.b.y }); room.finishers.push('b' + bt.id); bt.crown = room.finishers.length; broadcast(room, { t: 'fin', id: bt.id, bot: 1, name: bt.name, rank: bt.crown, ms: 0 }); }
    else if (e === 'leave') { bs.splice(i, 1); broadcast(room, { t: 'bl', id: bt.id, say: 1 }); }
  }
}
function sendBots(room) {   // where every bot is, 20 times a second
  const bs = room.bots; if (!bs || !bs.length) return;
  const a = []; for (const bt of bs) { const b = bt.b; a.push(bt.id, Math.round(b.x), Math.round(b.y), Math.round(b.vx), Math.round(b.vy), bt.dead > 0 ? 1 : 0); }
  broadcast(room, { t: 'bp', a });
}
function giveBack(r, d, by) {   // a built thing is gone (deleted by anyone, or lost): its builder gets that room back
  const pub = d.ownPub || (by && by.pub); if (!pub) return;
  if (!by || by.pub !== pub) for (const q of r.players.values()) if (q.pub === pub) send(q, { t: 'pback', k: d.kind | 0 });
}
/* The physics share: at most about half of what this server may use goes to crates and balls moving, shared out between the worlds where a lot is moving.
   Past that, what is nearest to the players moves first and what is further away waits its turn, so a world where everybody built everything never slows the server down. */
const BUD_MIN = 90;
const BUD_TOP = 900;   /* (v276: with room to spare, up to 900 things move at full speed at once; it was 600. It is still turned down the moment the game's thread gets busy) */
const phys = { cost: 0.012, busy: 1, busyN: 0, bud: BUD_TOP };   // (bud: how many moving things in all; it is turned down when the server is short of processor or running late, and back up when there is room)   // (cost: milliseconds per moving thing per step, measured as it runs)
let testBud = TEST_HOOKS ? +process.env.PHYS_BUD || 0 : 0;
function physBudget(room) { if (testBud > 0) return testBud; const b = Math.max(BUD_MIN, Math.min(BUD_TOP, Math.floor(phys.bud / phys.busy))); return room && room.priv && (health.level >= 1 || phys.bud < 400) ? Math.max(BUD_MIN >> 1, b >> 1) : b; }   /* (v269: never under BUD_MIN: at 30, a big pile being built had 15 things moving properly and hundreds hanging in the air at a fraction of their speed. Resting piles cost far less now, so there is room) */   // (v227: when the server is short of processor, private worlds give way first, so the public world everybody shares stays smooth)   // (PHYS_BUD: tests only, a server pretending to be very busy)   // (shared between the worlds where a lot is moving)
const privHold = (r, now) => !r.priv.ready ? now - (r.priv.at || 0) < 4000 : !!(r.priv.seedAt && !r.priv.seeded && now - r.priv.seedAt < 3000);   // (never more than a few seconds, in case the host's device is an old one or a part goes missing)
/* (v248) errors are written down at most a few times a minute, so one that repeats every update cannot fill the log and the CPU. A public world that keeps
   failing is built again from its map; a private one is left to its host's device to send again */
const errSaid = new Map();
function errLog(k, e) { const now = Date.now(), q = errSaid.get(k) || { t: 0, n: 0 }; q.n++; if (now - q.t > 30000) { try { console.log(k + (q.n > 1 ? ' (x' + q.n + ' in the last 30 s)' : ''), e && e.stack || e); } catch (x) {} q.t = now; q.n = 0; } errSaid.set(k, q); if (errSaid.size > 500) errSaid.clear(); }
function roomFail(room, e) {
  errLog('sim error in ' + String(room && room.id), e);
  const now = Date.now(); if (!room.failT || now - room.failT > 60000) { room.failT = now; room.failN = 0; }
  if (++room.failN >= 120) { room.failN = 0; room.failT = now; if (!room.priv) { try { console.log('world ' + room.id + ' kept failing: built again from its map'); room.world = null; room.acc = 0; } catch (x) {} } }
}
/* (v308) monsters: ghosts on land at night and sea serpents in big water (P.monStep in physics.js), run here for every world somebody is playing in, ten
   times a second, and each time each player is told where the ones near them are ({t:'mon', a}). A device dies when one touches it, as it sees it.
   The public game's monsters are the owner's to set (mods.pub.mon: P.monCfg); a private game uses the same, but its maker can turn them off or on (room.mo).
   They are out when the sky is dark enough (roomPhase: the same sky the devices draw) */
function roomPhase(room, now) {
  if (room.priv) {
    const dy = room.dy, k = dy ? dy[0] : 0;
    if (k >= 1 && k <= 3) return [0, 0.1, 0.55, 0.985][k];
    const st = dy && dy.length > 4 ? P.stOf(dy[4] / 1000) : P.DAY_ST;   /* (v316) where each day starts, as its maker chose (the start of midday unless they chose otherwise) */
    if (k === 4) { const L = Math.max(1, dy[1]) * 60000, sp = [dy[2] / 1000, dy[3] / 1000]; return P.splitPhase((((now % L) + L) % L) / L + P.splitAt(st, sp), sp); }
    return P.mapPhase(st, (now - maps.slotStart(maps.slotOf(now))) / SLOT_MS);
  }
  const d = (mods.pub || cleanPub()).day, c = pubCk(), on = !!(c && c[5]), start = on ? c[5] : nextAt(curSlot) - SLOT_MS, end = on && c[1] > c[5] ? c[1] : start + SLOT_MS;
  if (d && d.m !== 'map') return P.dayPhaseOf(d, now, start, maps.centralOff(now), end);
  if (on && c[1] > c[5]) return P.mapPhase(d && d.st, (now - c[5]) / (c[1] - c[5]));   /* (v316: from where the owner has each map start) */
  return P.mapPhase(d && d.st, 1 - (nextAt(curSlot) - now) / SLOT_MS);
}
const monCfgOf = room => { const c = (mods.pub || cleanPub()).mon || P.monCfg(null); if (room.priv && (room.mo === 0 || room.mo === 1)) return Object.assign({}, c, { on: room.mo }); return c; };
function monTick(room, w, act, now, dt) {
  const st = room.mon || (room.mon = P.monNew()); st.acc = (st.acc || 0) + dt; if (st.acc < 0.1) return; const d = Math.min(0.3, st.acc); st.acc = 0;   /* (ten steps a second, each told at once: smooth enough on the devices, which draw them between) */
  const cfg = monCfgOf(room), ph = roomPhase(room, now), night = TEST_HOOKS && room.monNight !== undefined ? room.monNight : !TEST_MON_OFF && P.monNight(cfg, ph); st.ph = ph; st.on = night;
  if (!cfg.on && !st.m.length) { for (const p of act) if (p.monSent || p.monN) { p.monSent = false; p.monN = 0; send(p, { t: 'mon', a: [] }); } return; }
  const t0 = performance.now(), pls = st.pls || (st.pls = []); pls.length = 0; for (const p of room.players.values()) if (p.has && !p.hidden && !p.bot && p.ws.readyState === 1 && Number.isFinite(p.x)) pls.push({ id: p.id, x: p.x, y: p.y, dead: !!p.dead });   /* (somebody dead for a moment still has their monsters, and still sees; nobody goes for them) */
  P.monStep(w, st, pls, d, cfg, night); cost.phys += performance.now() - t0;
  st.sendAcc = (st.sendAcc || 0) + d; if (st.sendAcc < 0.1) return; st.sendAcc = 0;
  for (const p of act) { const a = P.monSnap(st, p.x, p.y, 2800, 2000), nf = night ? 1 : 0; if (!a.length && !p.monSent && p.monN === nf && !(nf && now - (p.monNT || 0) > 5000)) continue;   /* (v317: whether they are out is told even with none near, as soon as it changes and every 5 s at night: roaming ones can all be far off) */
    p.monSent = a.length > 0; p.monN = nf; p.monNT = now; send(p, { t: 'mon', a, n: nf }); }
}
function simTick() {
  const now = Date.now(), dtReal = Math.min(0.2, (now - simLast) / 1000); simLast = now;
  phys.busy = Math.max(1, phys.busyN); phys.busyN = 0;
  for (const room of rooms.values()) {
    try {
    if (room.world) P.znSet(room.world, (mods.pub || {}).zn, !!room.priv);   /* (v288, v289: the no-build circles as the owner set them, on every map; in a private game they only stop building) */
    if (room.world && !((room.rtk = (room.rtk | 0) + 1) & 15)) try { ropeTidy(room, room.world, true); } catch (e) { errLog('rope tidy', e); }   /* (v316: a rope bridge left hanging from nothing goes; every device does the same by itself) */
    const act = room.actL || (room.actL = []); act.length = 0; for (const p of room.players.values()) { if (p.has && !p.dead && !p.hidden && p.ws.readyState === 1) { act.push(p); p._act = room.tk + 1; } }   // (who is really playing here right now; reused, nothing new made each update)
    if (act.length) room.aloneT = 0; else room.aloneT = (room.aloneT || 0) + dtReal;
    if (!act.length && room.mon && room.mon.m.length && ![...room.players.values()].some(p => p.has && !p.hidden && !p.bot && p.ws.readyState === 1)) { room.mon.m.length = 0; room.mon.chase.clear(); }   /* (v308: nobody playing here: no monsters; new ones come, out of sight, when somebody does) */
    if (!act.length && !(room.world && room.world.nAct > 0 && room.aloneT < 30)) continue;   // (with nobody there, the world still runs until everything that was moving has come to rest, and never more than 30 seconds)
    if (room.priv && privHold(room, now)) continue;
    if (room.priv && !room.world && genBusy.has(seedOfSlot(rslot(room))) && !mapMemo.has(seedOfSlot(rslot(room))) && Date.now() - (room.mapWaitAt || now) < 8000) continue;   /* (v263: its map is still being made on the side) */   // (a private world that has just opened waits for its host's device to send it: everything built, then where everything is. Only then is it sent to anyone, all at once, as the public world is)
    const w = roomWorld(room), slot = rslot(room) & 0xFFFF;
    if (!w._rested) { w._rested = true; try { P.restAll(w); } catch (e) {} }   // (a world just put together from memory: what lies at rest is at rest from the start, so a big world opens without everything in it being worked out all over again)
    room.tk++;
    room.acc += dtReal;
    let n = 0; while (room.acc >= SIMDT && n < 12) { room.acc -= SIMDT; n++; }
    if (room.acc > SIMDT) room.acc = 0;
    for (const p of room.players.values()) if (p._act !== room.tk) p.qx = undefined;
    if (n) {
      room.allIn = true; for (const p of room.players.values()) { if (p.has && p.looked0) { p.outT = 0; continue; } p.outT = p.outT || now; if (now - p.outT < 20000) room.allIn = false; }   // (never longer than 20 seconds for anybody, in case a device never finishes)   // (everybody here has the whole world on their screen: until then no bot moves, joins or speaks)
      if (room.allIn) roomBots(room, w, dtReal);
      { const fo = [], seen = new Set(), add = (x, y) => { const k = Math.floor(x / 48) * 100003 + Math.floor(y / 48); if (seen.has(k)) return; seen.add(k); fo.push({ x, y }); };   // (where the players are, one point for each little square: a crowd standing together counts once)
        for (const p of act) add(p.x, p.y); if (room.bots) for (const bt of room.bots) if (!(bt.dead > 0)) add(bt.b.x, bt.b.y);
        w.focus = fo;
        if (!w.cand || room.tk - (w.candTk | 0) >= 2 || w.dyn.length !== w.candN || fo.length !== w.candF) {   // (the things near a player: worked out every other update, a little wider than needed so nobody outruns it)
          w.candTk = room.tk; w.candN = w.dyn.length; w.candF = fo.length; const R = 450, fc = new Map();
          for (const q of fo) { const c = Math.floor(q.x / R); for (let k = c - 1; k <= c + 1; k++) { let a = fc.get(k); if (!a) fc.set(k, a = []); a.push(q); } }
          w.cand = w.dyn.filter(d => { if (d.burn > 0) return false; const a = fc.get(Math.floor(d.x / R)); if (!a) return false; for (let i = 0; i < a.length; i++) if (Math.abs(d.x - a[i].x) < R && Math.abs(d.y - a[i].y) < R) return true; return false; });
        } else if (w.cand.length && w.cand.some(d => d.burn > 0)) w.cand = w.cand.filter(d => !(d.burn > 0));
      }
      const pbs = w.pbList || (w.pbList = []);
      for (let k = 0; k < n; k++) {
        const tk = now - (n - 1 - k) * SIMDT * 1000, elv = w.elv && w.elv.length;
        pbs.length = 0; for (const p of act) { const o = p.pbo || (p.pbo = { x: 0, y: 0 }); o.x = p.x; o.y = p.y; if (elv && p.posAt) o.y += P.elvCarry(w, p.x, p.y, p.posAt - Math.min(300, (p.rtt || 0) / 2), tk); pbs.push(o); }   // (v260: riding an elevator, where they are now: their word left their device a moment ago, and the deck has carried them on since)
        if (room.bots) for (const bt of room.bots) if (!(bt.dead > 0)) pbs.push(bt.b);   // (where the player really is: never the point carried on ahead for pushing, so nothing is moved by a player who has not reached it)
        w.pb = pbs;   // (every player's ball is solid to everything in the world: nothing is pushed or squeezed into it)
        w.dynBudget = physBudget(room); const pt0 = performance.now();
        w.clk = now - (n - 1 - k) * SIMDT * 1000;   // (v255: the moment this step stands for: the elevators move by it)
        P.stepDyn(w, SIMDT);
        { const ms = performance.now() - pt0; health.physMs += ms; cost.phys += ms; w.physFix = w.physFix === undefined ? ms : w.physFix; if (w.nAct < 8) w.physFix += (ms - w.physFix) * 0.05; else { if (w.nAct > 40) phys.cost += (Math.max(0.004, (ms - Math.min(w.physFix, ms * 0.8)) / w.nAct) - phys.cost) * 0.02; if (k === 0) phys.busyN++; } }   // (what each moving thing costs, apart from what the step costs anyway)
        if (room.allIn && room.bots && room.bots.length && (SIMDT > 1 / 100 || (room.tk + k) % 2)) stepRoomBots(room, w, SIMDT > 1 / 100 ? SIMDT : SIMDT * 2);   // (bots think and move 60 times a second)
        const list = [];
        for (const p of act) {   // each player is a point that moves smoothly along their path (never jumping through a crate between two updates)
          const a0 = (now - (p.tPos || now)) / 1000 + k * SIMDT, age = Math.min(0.12, a0), g = !!(p.st & 0x8000);   // (where the player is now, from their last word: their own screen already shows what they push moving, worked out there by the same physics)
          const tx = p.x + p.vx * age, ty = p.y + Math.min(0, p.vy) * age;   // (sideways it carries on along its path, and up when it is jumping; a fall is not carried on, so it is never sunk into the crate it is landing on)
          if (p.qx === undefined || Math.abs(tx - p.qx) > 220 || Math.abs(ty - p.qy) > 220) { p.qx = tx; p.qy = ty; }
          else {
            const lx = Math.max(2.5, Math.abs(p.vx) * SIMDT * 1.3), ly = Math.max(5, Math.abs(p.vy) * SIMDT * 2);   // (the point never runs ahead faster than the player really moves, so nothing is shoved faster than you push it)
            p.qx += Math.max(-lx, Math.min(lx, tx - p.qx)); p.qy += Math.max(-ly, Math.min(ly, ty - p.qy));
          }
          list.push({ x: p.qx, y: p.qy, vx: p.vx, vy: p.vy, ground: g, id: p.id, p, tx, ty });
        }
        for (const q of list) { pushThru(w, q); const c = { x: q.x, y: q.y, vx: q.vx, vy: q.vy, ground: q.ground, kin: true, dt: SIMDT, own: q.id }; P.collideDyn(c, w); P.seeBody(c, w, P.PLAYER_WT); P.ropeBody(c, w, P.PLAYER_WT / 60); if (q.p) { q.p.qx = c.x; q.p.qy = c.y; } }   // (kin: a player is where they say they are; only the things they touch are moved)
        if (k === n - 1) {   // (the buttons and plates are looked at once per update, along the way each player came since the last look: rolling fast right over one still presses it, even on a busy server)
          for (const q of list) if (q.p.swX !== undefined && q.p.swR === room && !q.p.dead) { q.sx = q.p.swX; q.sy = q.p.swY; }
          P.stepSwitches(w, room.bots && room.bots.length ? list.concat(room.bots.filter(bt => !(bt.dead > 0)).map(bt => bt.b)) : list, SIMDT * n);
          for (const q of list) { q.p.swX = q.x; q.p.swY = q.y; q.p.swR = room; }
          if (w.elv && w.elv.length) { const nowE = Date.now(); if (nowE - (room.elvThT || 0) > 400) { room.elvThT = nowE; try { const L = P.elvThings(w, nowE); if (L.length) broadcast(room, { t: 'elvs', l: L }); } catch (er) {} } }   /* (v290: a crate, ball or spring left on an elevator's button keeps sending it up and down) */
        }
      }
      w.ev.length = 0;
    }
    try { monTick(room, w, act, now, dtReal); } catch (e) { errLog('monsters', e); }
    if (room.mg) { const B = bstate(room), sg = gSigOf(B); if (sg !== room.gSig) { room.gSig = sg; const v0 = w.gamesV; P.setGames(w, P.liveGames(w.map, B)); if (w.gamesV !== v0) { room.mg = P.mgNew(w); for (const d of w.dyn) if ((d.sb >= 0 || d.mgo) && !d.gone) { d.ver = ++room.verN; (room.chg = room.chg || []).push(d); } } } }   // (a game built or deleted, or something in one: every device works out the same list)
    if (room.mg && room.mg.length) {   // (v238) the mini games: only ever looking at where the players are, never moving one
      const pl = room.mgPl || (room.mgPl = []); pl.length = 0;
      for (const p of act) { pl.push({ id: p.id, x: p.x, y: p.y, vx: p.rvx === undefined ? p.vx : p.rvx, land: !!p.mgLand, name: p.name, tag: p.otag >>> 0 }); p.mgLand = false; }
      const out = []; P.mgStep(room.mg, w, pl, now, out, MG_CAPS);
      if (room.mgDV !== w.gamesV) { room.mgDV = w.gamesV; room.mgD = w.dyn.filter(d => d.sb >= 0 || d.mgo); }   // (the games' balls and crates)
      for (const d of room.mgD) if (!d.gone && d.tpT === (w.tick || 0) && d.mgv !== w.tick) { d.mgv = w.tick; d.ver = ++room.verN; if (d._cw !== room.cw) { d._cw = room.cw; (room.chg = room.chg || []).push(d); } d.lx = d.x; d.ly = d.y; d.lr = d.rot; d.lb = false; d.lst = true; }   // (put back where it belongs: told at once)
      if (out.length) broadcast(room, { t: 'mg', e: out, g: P.mgSig(w.games) });
    }
    if (w.lost && w.lost.length) {   // something a player built burned up in lava or fell out of the world: it is off the books, and whoever built it can build it again
      const B = bstate(room);
      for (const d of w.lost) { const i = B && d.brec ? B.props.indexOf(d.brec) : -1; if (i < 0) continue; owDel(B, 'p', B.props[i], d.ownTag); B.props.splice(i, 1); d.brec = null; broadcast(room, { t: 'pdel', g: ['b', d.uid], lost: 1 }); giveBack(room, d, null); }
      w.lost.length = 0;
    }
    if (room.tk % 3 === 0) sendBots(room);
    // what changed, for the dyn things
    const stepped = act.length > 0 && n > 0, tickDt = Math.max(1, n) * SIMDT;   // (only after the world really moved on: a tick with no step in it must not report everything as standing still)
    const chg = room.chg = room.chg || []; if (chg.length > 1500) { room.fullAll = true; chg.length = 0; } room.cw = room.cw | 0;
    w._slpChk = stepped ? 2 : Math.max(0, (w._slpChk | 0) - 1);   // (a couple of moments after the last step)
    /* (v304) a thing at rest far from everybody whose place everybody has been told (TZ, by its place in w.dyn, like the physics' own w._dz) is not even touched
       on seven updates out of eight: going over every one of thousands of things 60 times a second was half of what a big world cost the server. On its eighth it is
       looked at as before, so anything that moved it without waking it is still told within a few updates */
    const DZ = w._dz; let TZ = w._tz; if (!TZ || TZ.length < w.dyn.length) { const t2 = new Uint8Array(w.dyn.length + 512); if (TZ) t2.set(TZ); TZ = w._tz = t2; }
    for (let i = 0; (stepped || w._slpChk) && i < w.dyn.length; i++) {   // (v232: also on the moment after the last thing in the world went to sleep with nothing else moving, so where it stopped is still told: before, the last things far from everyone to come to rest were never told, and a device saved them where it last heard of them)
      if (TZ[i] && DZ && DZ[i] && ((i + room.tk) & 7)) continue;
      const d = w.dyn[i];
      if (d.pcy === 1) { if (d._dorm && d.nap && !(d.burn > 0) && d.x === d.lx && d.y === d.ly) continue; d.pcy = 0; } TZ[i] = 0;   /* (v267: at rest far from everybody and already told where: nothing to work out, thousands of times a second) */
      if (!stepped && !d.sleep) continue;
      if (d.sleep && d.skip && d._spr > 1 && !(d.burn > 0)) continue;   // (a busy server: it is waiting its turn to move on, slowly. Nothing new to tell)
      if (d.sleep) {   // (a thing that went to sleep in the middle of a move is still told to everybody once, where it stopped)
        if (!(d.burn > 0) && (Math.abs(d.x - d.lx) + Math.abs(d.y - d.ly) + Math.abs(d.rot - d.lr) > 0.04 || !d.lst)) { d.ver = ++room.verN; if (d._cw !== room.cw) { d._cw = room.cw; chg.push(d); } d.lx = d.x; d.ly = d.y; d.lr = d.rot; d.lb = false; if (d.ownT > 0) { d.lst = false; d.lvx = d.svx = d.vx; d.lvy = d.svy = d.vy; } else { d.lst = true; d.lvx = d.lvy = d.svx = d.svy = 0; } d.px = undefined; }
        else if (d._dorm && d.nap && d.lst && !(d.burn > 0)) { d.pcy = 1; TZ[i] = 1; }
        continue;
      }
      const bn = d.burn > 0;
      const kx = d.px === undefined ? d.vx : (d.x - d.px) / tickDt, ky = d.px === undefined ? d.vy : (d.y - d.py) / tickDt;
      const kr = d.pr === undefined ? (d.av || 0) : ((d.rot || 0) - d.pr) / tickDt;
      const dm = d.px === undefined ? 99 : Math.abs(d.x - d.px) + Math.abs(d.y - d.py); d.px = d.x; d.py = d.y; d.pr = d.rot || 0;
      d.svx = Math.abs(d.vx - kx) > 30 ? kx : d.vx;   // (what it really did is sent: a pile held up by what is under it, or a crate pinned against another, keeps a speed in its own sums while not moving at all, and the others must not see it carry on)
      d.svy = Math.abs(d.vy - ky) > 30 ? ky : d.vy;
      d.sav = Math.abs((d.av || 0) - kr) > 0.5 ? kr : (d.av || 0);
      if (d._spr > 1) { d.svx = d.vx / d._spr; d.svy = d.vy / d._spr; d.sav = (d.av || 0) / d._spr; }   // (moving at a fraction of its speed on a busy server: that is the speed everyone is told)
      const still = !bn && ((Math.abs(d.svx) < 25 && Math.abs(d.svy) < 25) || dm < 0.4) && Math.abs(d.sav) < 0.3;
      const mv = !bn && (Math.abs(d.x - d.lx) + Math.abs(d.y - d.ly) + Math.abs(d.rot - d.lr) > 0.04 || still !== d.lst || (!still && (Math.abs(d.svx - d.lvx) + Math.abs(d.svy - d.lvy) > 60 || Math.abs(d.sav - (d.lav || 0)) > 0.5)));
      if (bn !== d.lb || mv) { d.ver = ++room.verN; if (d._cw !== room.cw) { d._cw = room.cw; chg.push(d); } d.lx = d.x; d.ly = d.y; d.lr = d.rot; d.lb = bn; d.lst = still; d.lvx = d.svx; d.lvy = d.svy; d.lav = d.sav; }
    }
    // gates and triggers: tell everybody when any of them changes (and now and then anyway)
    const sig = doorSig(w);
    if (sig !== room.dsig || room.tk % 300 === 0) { room.dsig = sig; broadcast(room, doorPacket(room)); }
    // planks
    const planks = []; for (const s of w.see) if (Math.abs(s.ang - s.lang) > 0.0004 || room.tk % 300 === 0) { planks.push(s); s.lang = s.ang; }
    if (planks.length) plankSend(room, planks);
    // crates and balls: each player is told about what changed near them
    const resend = room.tk % 300 === 0, sendNow = room.tk % sendEvery() === 0 || resend;   // (what changed is gathered up between the updates that go out: a player who is all set is only looked at when one goes to them)
    for (const p of room.players.values()) {
      if (!p.has || p.ws.readyState !== 1) continue;
      if (!sendNow && p.looked0 && p.dver && !p.readyDue) continue;
      if (!p.dver) plankSend(room, w.see, p);   // (someone who has just arrived is told how every plank lies, along with everything else)
      if (!p.dver) { p.looked0 = false; if (p.pend) p.pend.clear(); }   // (a new look: they are told once it has all been sent)
      if (!p.dver) { p.dver = new Map(); p.more = 1; }
      else if (resend) {   /* (v304) every 5 seconds: everything near them is told again, and a twelfth of the rest in turn (each far thing at least once a minute). It used to be the whole world every 5 seconds: 84 KB for each player in a world of 3,600 things */
        const sl = p.rsl = ((p.rsl | 0) + 1) % 12; for (let i = 0; i < w.dyn.length; i++) { const d = w.dyn[i]; if (i % 12 === sl || (Math.abs(d.x - p.x) <= SEE_X && Math.abs(d.y - p.y) <= SEE_Y)) p.dver.delete(d.uid); } p.more = 1; }
      const full = p.more || room.fullAll || Math.abs(p.x - p.sx) >= 200 || Math.abs(p.y - p.sy) >= 200;
      const pend = p.pend || (p.pend = new Set()), lastS = p.lastS || (p.lastS = new Map());
      if (full) {   // (a full look: first time, every few seconds, or after moving far: everything around them that they do not have the latest word on yet)
        p.sv = room.verN; p.sx = p.x; p.sy = p.y; p.more = 0;
        for (let i = 0; i < w.dyn.length; i++) { const d = w.dyn[i]; if (p.dver.get(d.uid) === d.ver) continue; const bn = d.burn > 0, x = bn ? d.hx : d.x, y = bn ? d.hy : d.y; if (p.looked0 && !bn && !d.lst && (Math.abs(x - p.x) > SEE_X || Math.abs(y - p.y) > SEE_Y)) continue; pend.add(d); }   /* (v232: far away, but come to rest or burned up since they last heard: told, as the changes would have told them. Before, a full look took the place of the changes and left these out, and the changes were then cleared, so a device could keep something far away in mid-fall for ever, and save it there) */   // (someone who has just arrived is told where everything in the whole world is, once: their map shows every crate and ball that was ever built, where it really lies, not only what is near them. After that they hear about what is around them)
      } else for (let i = 0; i < chg.length; i++) { const d = chg[i]; if (p.dver.get(d.uid) === d.ver) continue; if (!(d.burn > 0) && !d.lst && p.dver.has(d.uid) && (Math.abs(d.x - p.x) > SEE_X || Math.abs(d.y - p.y) > SEE_Y)) continue; pend.add(d); }   // (far away: told where it comes to rest, never left in the air on anybody's map)   // (what is far away is told only now and then, enough for the map: every few seconds at most)
      if (!pend.size) { if (!p.looked0 && full) { p.looked0 = true; plankSend(room, w.see, p); p.ws.send('{"t":"ready"}'); } continue; }
      if (!p.looked0 ? false : !sendNow) continue;   // (30 times a second, which each device fills in smoothly; a server that cannot keep up halves that. A player who has just arrived gets everything as fast as it goes)
      // each moment only so much is sent (a slow connection is never flooded): what has waited longest and what is closest goes first, so nothing is ever left waiting while other things are told again and again. In between, each device carries everything on along its path, falling as it falls
      const cap = !p.looked0 ? 6000 : pend.size > 200 ? 200 : SEND_CAP; let out;   // (someone just arriving gets the whole world in one go, as fast as it goes, so it is simply all there when the loading screen goes, however big it is)
      if (pend.size <= cap) { out = [...pend]; pend.clear(); }
      else {
        const L = []; for (const d of pend) { const dx = Math.abs(d.x - p.x), dy = Math.abs(d.y - p.y), near = dx < 450 && dy < 350 ? 4 : dx < 900 && dy < 700 ? 2 : 1; const ls = lastS.get(d); d._sc = (ls === undefined ? 1e6 : room.tk - ls) * near; L.push(d); }
        out = topScored(L, cap); for (const d of out) pend.delete(d);
      }
      if (out.length >= 90) p.more = 0;   // (a big first look: the device knows more is on its way while it gets 90 or more at a time)
      if (!p.looked0 && !pend.size) { p.looked0 = true; p.readyDue = true; }   // (everything around them has now been sent: they may come in)
      for (const d of out) lastS.set(d, room.tk);
      if (lastS.size > 4000) { for (const [d] of lastS) if (d.burn > 0 || Math.abs(d.x - p.x) > SEE_X + 600) lastS.delete(d); }
      if (!out.length) continue;
      for (let s0 = 0; s0 < out.length; s0 += 250) {   // (at most 250 in a packet: the count is one byte)
      const part = s0 === 0 && out.length <= 250 ? out : out.slice(s0, s0 + 250);
      const buf = Buffer.allocUnsafe(8 + part.length * 23); buf[0] = 9; buf.writeUInt16LE(slot, 1); buf[3] = part.length; buf.writeUInt32LE(Date.now() % 4294967296, 4);   // (type 9: as type 6 (type 4, plus how fast each one is turning), plus the moment on the server it was true, so every device can replay the world's motion exactly as it happened)
      part.forEach((d, k) => {
        const o = 8 + k * 23, bn = d.burn > 0;
        buf.writeUInt32LE(d.uid >>> 0, o); buf.writeFloatLE(bn ? 0 : d.x, o + 4); buf.writeFloatLE(bn ? 0 : d.y, o + 8);
        const rest = bn || d.lst; buf.writeInt16LE(Math.max(-32000, Math.min(32000, Math.round(rest ? 0 : d.svx))), o + 12); buf.writeInt16LE(Math.max(-32000, Math.min(32000, Math.round(rest ? 0 : d.svy))), o + 14);
        buf.writeFloatLE(d.rot || 0, o + 16); buf[o + 20] = (bn ? 1 : 0) | (!bn && d.ownT > 0 && d.ownBy !== p.id && d.ownTouch ? 2 : 0) | (!bn && d.tpT !== undefined && (w.tick || 0) - d.tpT < 90 ? 4 : 0);   /* (4: it has just gone through a portal: screens put it there at once, never draw it flying across) */   /* (2: another player's device is moving this one right now) */ buf.writeInt16LE(Math.max(-32000, Math.min(32000, Math.round((bn || d.lst ? 0 : d.sav || 0) * 1000))), o + 21);
        p.dver.set(d.uid, d.ver);
      });
      p.ws.send(buf, { binary: true });
      }
      if (p.readyDue) { p.readyDue = false; plankSend(room, w.see, p); p.ws.send('{"t":"ready"}'); }   // (planks told once more right before, so nothing is shown at an old angle)   // (the whole world around them has been sent: the loading screen can go)
    }
    if (sendNow) { chg.length = 0; room.fullAll = false; room.cw = (room.cw | 0) + 1; }   // (between updates that go out, what changed keeps gathering)
      } catch (e) { roomFail(room, e); }   // (v248: one world going wrong never stops the others)
  }
}
function topScored(L, cap) {   // the cap highest scores, highest first (picked out without sorting the whole list: hundreds can be waiting, a few dozen go)
  if (L.length > cap * 2) { let lo = 0, hi = L.length - 1; const k = cap - 1;
    while (lo < hi) { const pv = L[(lo + hi) >> 1]._sc; let i = lo, j = hi; while (i <= j) { while (L[i]._sc > pv) i++; while (L[j]._sc < pv) j--; if (i <= j) { const t = L[i]; L[i] = L[j]; L[j] = t; i++; j--; } } if (k <= j) hi = j; else if (k >= i) lo = i; else break; }
    L.length = cap; }
  L.sort((a, b) => b._sc - a._sc); return L.length > cap ? L.slice(0, cap) : L;
}

const okProp = q => (Array.isArray(q) && q.length === 3 && (q[0] | 0) >= 0 && (q[0] | 0) <= P.KINDS_MAX && Number.isFinite(q[1]) && Number.isFinite(q[2]) ? [q[0] | 0, Math.round(q[1]), Math.round(q[2])] : null);
const okGate = q => (Array.isArray(q) && (q.length === 5 || (q.length === 7 && Math.round(q[2]) >= 100)) && q.every(Number.isFinite) && P.gateOkH(Math.round(q[2])) ? q.map(Math.round) : null);   /* (v266: 7 numbers: a gate with two buttons) */
const MG_CODE = 'devgames';   // (v242: the code that unlocks the Games tab: building and taking away mini games)
const mgDevOf = (p, r) => !!(p.mgDev || p.admin || (p.pub && mods.perk[p.pub] && mods.perk[p.pub].g) || (r && r.priv && r.mgb) || (r && !r.priv && mods.pub && mods.pub.pmg));   /* (v279: or the public game's rules let everybody) */   // (v246: in a private game whose maker turned on "Build mini games", everybody in it may)
function mgLockAdd(r, B) {   // (v243) the first change to a world's mini games: from now on it keeps the layout it has (a record everybody gets, saved with what was built)
  if (P.mgLockOf(B) >= 0) return; const e = ['mg', P.MG_LOCK, P.MG_LOCK, r.gk | 0, 0]; B.misc.push(e); broadcast(r, { t: 'pobj', g: e, o: 0 });
}
const okMisc = q => Array.isArray(q) && q.length === 4 && q[0] === 'dc' && q.slice(1).every(Number.isFinite) && P.dcOk(Math.round(q[3])) ? ['dc', Math.round(q[1]), Math.round(q[2]), Math.round(q[3])]   /* (v305: a decoration) */
  : Array.isArray(q) && q.length === 5 && q[0] === 'mg' && q.slice(1).every(Number.isFinite) && (P.MGK[q[3]] || (q[1] === P.MG_LOCK && q[2] === P.MG_LOCK && q[3] >= 0 && q[3] <= 27)) ? ['mg', Math.round(q[1]), Math.round(q[2]), q[3] | 0, q[4] >>> 0]   // (v238: a mini game somebody built, with its builder's number)
  : Array.isArray(q) && q.length === 4 && q[0] === 'base' && q.slice(1).every(Number.isFinite) ? ['base', Math.round(q[1]), Math.round(q[2]), q[3] >>> 0]   // (a base, with its owner's number: it must come with the world, or nobody but the host would see it)
  : Array.isArray(q) && q.length === 5 && q[0] === 'rope' && q.slice(1).every(Number.isFinite) ? ['rope', Math.round(q[1]), Math.round(q[2]), Math.round(q[3]), Math.round(q[4])]
  : Array.isArray(q) && (q.length === 6 || q.length === 8) && q[0] === 'elv' && q.slice(1).every(Number.isFinite) ? q.map((v, i) => i ? Math.round(v) : v)   // (v255: an elevator: its column, the ledge's row, the ground's row, then where its one or two buttons are)
  : (Array.isArray(q) && q.length === 4 && (q[0] === 'bnc' || q[0] === 'spr' || q[0] === 'sspr' || q[0] === 'lav' || q[0] === 'tl' || q[0] === 'pwr') && q.slice(1).every(Number.isFinite) ? [q[0], Math.round(q[1]), Math.round(q[2]), q[0] === 'pwr' ? (q[3] === 3 ? 3 : q[3] === 2 ? 2 : q[3] ? 1 : 0) : Math.round(q[3])] : Array.isArray(q) && q.length === 4 && (q[0] === 'see' || q[0] === 'pad') && q.slice(1).every(Number.isFinite) ? [q[0], Math.round(q[1]), Math.round(q[2]), q[0] === 'pad' && Math.abs(q[3]) >= 2 ? (q[3] < 0 ? -2 : 2) /* (v290: a super floor booster stays one: it was kept as a normal one) */ : q[3] < 0 ? -1 : q[3] > 0 ? 1 : 0] : (Array.isArray(q) && (q.length === 5 || q.length === 6) && q[0] === 'por' && q.slice(1).every(Number.isFinite) ? ['por', Math.round(q[1]), Math.round(q[2]), Math.round(q[3]), Math.round(q[4])].concat(q.length === 6 ? [Math.max(0, Math.min(1073741823, Math.round(q[5])))] : []) : null));
const okDel = q => (Array.isArray(q) && (((q[0] === 'b' || q[0] === 's' || q[0] === 'g' || q[0] === 'r' || q[0] === 'e') && q.length === 2 && Number.isFinite(q[1]) && q[1] >= 0 && q[1] < 4294967296) || ((q[0] === 'pad' || q[0] === 'por' || q[0] === 'c' || q[0] === 'base' || q[0] === 'pwr' || q[0] === 'mg' || q[0] === 'dc') && q.length === 3 && Number.isFinite(q[1]) && Number.isFinite(q[2]))) ? (q.length === 2 ? [q[0], Math.round(q[1])] : [q[0], Math.round(q[1]), Math.round(q[2])]) : null);   // something removed with the delete tool
const okCp = q => (Array.isArray(q) && q.length === 2 && Number.isFinite(q[0]) && Number.isFinite(q[1]) ? [Math.round(q[0]), Math.round(q[1])] : null);
function send(p, obj) { if (p.ws.readyState === 1) p.ws.send(JSON.stringify(obj)); }
function bcastFrom(room, from, obj) {   // something said by one player: to everyone else in the world, except anyone who blocked them (or whom they blocked)
  const s = JSON.stringify(obj);
  const talk = obj.t === 'text' || obj.t === 'say' || obj.t === 'emo'; if (talk && from.noChat) return;   // (v249: no chat from or to a player with chat off)
  for (const q of room.players.values()) if (q !== from && q.ws.readyState === 1 && !(talk && q.noChat) && !(from.pub && q.pub && blocked(from.pub, q.pub))) q.ws.send(s);
}
/* ---------- coins, diamonds, sushi and flowers are shared in a world: whoever touches one first gets it, and it is gone for everybody. v261: coins and diamonds stay
   gone for the rest of the game (3 hours, as long as a public map lasts; a new map has them all again); sushi and flowers come back 10 minutes later ---------- */
const PICK_BACK = 10 * 60000, JACK_BACK = 30 * 60000, COIN_BACK = PICK_BACK /* (v270: coins and diamonds come back 10 minutes after they are taken, like sushi and flowers; they were gone for 3 hours) */, BACK_MAX = P.NEVER_MS + 60000 /* (v280: the rules can keep something gone for the rest of the game) */, DIG_BACK = 3650 * 86400000;   /* (DIG_BACK: a block that gave up its treasure never does again) */
const jkOf = v => Number.isFinite(+v) && v !== null && v !== '' ? Math.max(-1, Math.min(24, Math.round(+v))) : -1;   // (v248: jackpots out in a private game, 0 to 5, or -1 for the map's own 1 to 5)
const takenList = r => { const now = Date.now(), out = []; if (r.taken) for (const [k, t] of r.taken) { if (t > now) out.push([k, t]); else r.taken.delete(k); } return out; };
const takenFrom = L => { const now = Date.now(), m = new Map(); if (Array.isArray(L)) for (const e of L.slice(0, 80000)) if (Array.isArray(e) && typeof e[0] === 'string' && e[0].length <= 20 && Number.isFinite(e[1]) && e[1] > now && e[1] <= now + (e[0][0] === 'd' ? DIG_BACK + 60000 : BACK_MAX)) m.set(e[0], e[1]); return m; };
const privTaken = new Map();   // what was taken in each player's own private world, kept while it is closed (it comes back 10 minutes after it was taken, as everywhere): leave and come straight back, and it is still gone
function privTakenKeep(r) { if (!r || !r.priv || !r.priv.hostPub) return; const L = takenList(r); if (L.length) privTaken.set(privKey(r.priv.hostPub), { idx: r.priv.idx, L }); else privTaken.delete(privKey(r.priv.hostPub)); if (privTaken.size > 5000) privTaken.delete(privTaken.keys().next().value); }
function privTakenGet(r) { const e = r && r.priv && r.priv.hostPub ? privTaken.get(privKey(r.priv.hostPub)) : null; return e && e.idx === r.priv.idx ? takenFrom(e.L) : new Map(); }
/* (v250) jackpots: which ones a game has comes from its seed: a public round's slot, or what the host of a private game drew for this game. Opening
   one makes a fountain (P.jackFountain) kept in r.jdr until every piece is taken (or 10 minutes) */
const jackSeedOf = r => (r && r.priv ? (r.jks >>> 0) : (seedOfSlot(curSlot) >>> 0));   // (v263: a public round's jackpots are where its map's seed puts them)
const JDR_LIFE = 10 * 60000;
/* (v270: a world's pieces are numbered from the clock, not from 0: a world made again a moment later (a private game reopened, a restart) used to hand out the same numbers, and a device that had just taken piece 0 took the new piece 0 for taken too) */
const jdnOf = r => { if (!(r.jdn > 0)) r.jdn = 1 + Math.floor(Date.now() / 100) % 8000000; if (r.jdn > 9900000) r.jdn = 1; return r.jdn; };
function jackBurst(r, p, k, now) {
  const m = roomMap(r), sd = jackSeedOf(r), q = maps.jackList(m, sd)[parseInt(k.slice(1), 10)]; if (!q) return;
  const w = roomWorld(r); if (!w) return; const jdr = r.jdr || (r.jdr = new Map());
  for (const [n, o] of jdr) if (now - o.t0 > JDR_LIFE) jdr.delete(n);
  const jw = P.jackWorth(mods.pub || cleanPub(), parseInt(k.slice(1), 10), sd, q.c, q.d);   /* (v278: what a jackpot is worth; v280: in every game) */
  const recs = P.jackFountain(w, q.x, q.y, jw[0], jw[1], jdnOf(r)); r.jdn = jdnOf(r) + recs.length + 1;
  for (const e of recs) if (!e[10]) jdr.set(e[0], { x: e[6], y: e[7], v: e[1], w: e[2], land: now + e[8] + e[9], t0: now, rec: e });
  const msg = { t: 'jf', d: recs, at: now, by: p.id }; broadcast(r, msg, p); send(p, msg);
}
/* (v270) treasure in the ground: the first time a block of the map's own dirt is dug away, it may give a coin, a five or a diamond (maps.digLoot, from the
   game and the block alone). It comes out as one piece of the same kind as a jackpot's (r.jdr, 'jf'), so everybody sees it at once and the first there
   gets it. The block is noted (r.taken, 'd' + its number, for good), so filling it in and digging again gives nothing. */
function digTreasure(r, p, tx, ty) {
  const w = r.world; if (!w) return; const key = 'd' + (ty * w.W + tx), tk = r.taken || (r.taken = new Map()), now = Date.now(); if ((tk.get(key) || 0) > now) return;
  const sd = r.priv ? ((r.priv.idx >>> 0) ^ 0x51ED) >>> 0 : (seedOfSlot(curSlot) ^ Math.imul(curSlot + 1, 2654435761)) >>> 0, k = P.digKind((mods.pub || cleanPub()).den, maps.digLoot(sd, tx, ty), sd, tx, ty) /* (v278: the rules say how much treasure the ground holds; v280: in every game) */; if (!k) return;
  tk.set(key, now + Math.min(DIG_BACK, P.backMs((mods.pub || cleanPub()).den, k === 3 ? 'g' : 'c')));   /* (v291: treasure in the ground comes back like the coins and diamonds lying about: put the dirt back, and once that time is over digging it gives again. It used to give once and never again) */
  const jdr = r.jdr || (r.jdr = new Map()); for (const [n, o] of jdr) if (now - o.t0 > JDR_LIFE) jdr.delete(n);
  const n = jdnOf(r), rec = P.digPiece(n, tx, ty, k); r.jdn = n + 1;
  jdr.set(n, { x: rec[6], y: rec[7], v: rec[1], w: rec[2], land: now + rec[8] + rec[9], t0: now, rec });
  const msg = { t: 'jf', d: [rec], at: now, by: p.id, dig: 1 }; broadcast(r, msg, p); send(p, msg);
}
const jdrSnap = (r, now) => { const L = []; if (r.jdr) for (const o of r.jdr.values()) if (now - o.t0 < JDR_LIFE) L.push(o.rec.concat([now - o.t0])); return L; };   // (for somebody arriving: what is still lying about, and how long ago it burst)
function pickPos(r, k) {   // where a pick-up is: k is 'c<n>' (a coin or diamond the map placed), 'n<block>' (one the rules put near the ground), 'w<n>' (a power-up the map placed) or 'p<tx>,<ty>' (power-ups somebody set down)
  const m = roomMap(r), den = (mods.pub || cleanPub()).den;   /* (v280: the rules say what lies around a map, in every game) */
  if (/^c\d{1,6}$/.test(k)) { const c = m.coins[+k.slice(1)]; return c && P.ownOn(den, c[2] | 0, c[0], c[1]) ? [c[0], c[1]] : null; }
  if (/^n\d{1,8}$/.test(k)) { const w = r.world; if (!w || !w.orig) return null; const i = +k.slice(1), tx = i % w.W, ty = Math.floor(i / w.W); return P.spotThere(m, w.orig, w.W, w.H, w.games, den, tx, ty) ? [(tx + 0.5) * P.TS, (ty + 0.5) * P.TS] : null; }   /* (v280: a coin, diamond or power-up at a place near the ground) */
  if (/^j\d{1,2}x[0-9a-z]{1,7}$/.test(k)) { const sd = jackSeedOf(r), ji = parseInt(k.slice(1), 10); if (k !== maps.jackKey(ji, sd)) return null; const L = maps.jackList(m, sd), q = L[ji];   /* (v264: up to 16 in a world) */
    if (q && ji >= P.jackHow(den, r.priv ? L.length : maps.fixedOf(seedOfSlot(curSlot)).jk, L.length)) return null;   /* (v279: no more of them than the rules ask for) */ return q ? [q.x, q.y] : null; }   // (v248: a jackpot; v250: of this game)
  if (/^q\d{1,7}$/.test(k)) { const o = r.jdr && r.jdr.get(+k.slice(1)); return o && Date.now() >= o.land - 150 ? [o.x, o.y] : null; }   // (v250: a coin or diamond from a jackpot's fountain, once it has landed)
  if (/^w\d{1,4}$/.test(k)) { const q = (m.powers || [])[+k.slice(1)]; return q && P.ownPow(den, q[0], q[1]) ? [q[0], q[1]] : null; }
  if (/^p-?\d{1,6},-?\d{1,6}$/.test(k)) { const [tx, ty] = k.slice(1).split(',').map(Number); const w = r.world; if (!w) return [(tx + 0.5) * P.TS, (ty + 0.5) * P.TS]; const pw = (w.pwrs || []).find(q => q.tx === tx && q.ty === ty && !q.gone); return pw ? [pw.x, pw.y] : null; }
  return null;
}
/* (v280) how long something taken stays gone: the rules' own time for a coin, a diamond, a power-up or a jackpot, in every game */
function pickBack(r, k) {
  const den = (mods.pub || cleanPub()).den, c0 = k[0];
  if (c0 === 'j') return P.backMs(den, 'j'); if (c0 === 'w' || c0 === 'p') return P.backMs(den, 'p');
  if (c0 === 'c') { const c = roomMap(r).coins[+k.slice(1)]; return P.backMs(den, c && c[2] === 2 ? 'g' : 'c'); }
  if (c0 === 'n') { const w = r.world, i = +k.slice(1), kd = w && w.orig ? P.spotThere(roomMap(r), w.orig, w.W, w.H, null, den, i % w.W, Math.floor(i / w.W)) : 1; return P.backMs(den, kd === 4 ? 'p' : kd === 3 ? 'g' : 'c'); }
  return PICK_BACK;
}
function broadcast(room, obj, except) {
  const s = JSON.stringify(obj);
  for (const p of room.players.values()) if (p !== except && p.ws.readyState === 1) p.ws.send(s);
}
/* a little defence against a page that puts itself at the flag. Every position is checked against the one before: a jump no ball can make that ends
   in the finish (or a first position there that is not where this player just was) means the finish right after it is not counted. Respawning, the start,
   checkpoints and portals are fine */
const WARP_V = 2800, WARP_PAD = 320;
function inFinish(r, x, y) { const f = roomMap(r).flag, dx = x - f[0] * maps.TS, dy = y - f[1] * maps.TS; return Math.abs(dx) <= 14 * maps.TS + 200 && dy <= 320 && dy >= -600; }
function nearSafe(r, x, y) {
  const m = roomMap(r), T = maps.TS, near = (a, b) => Math.abs(a - x) + Math.abs(b - y) < 420;
  if (m.start && near(m.start[0], m.start[1])) return true;
  for (const c of (m.checkpoints || [])) if (near(c[0] * T, c[1] * T)) return true;
  const B = bstate(r); for (const c of ((B && B.cps) || [])) if (near(c[0] * T, c[1] * T)) return true;
  for (const q of ((r.world && r.world.portals) || [])) if (!q.gone && (near(q.a.x, q.a.y) || near(q.b.x, q.b.y))) return true;
  for (const b of ((r.world && r.world.bases) || [])) if (near(b.cx, b.cy)) return true;   /* (v282: a base is where its builder starts again) */
  return false;
}
function warpCheck(p, x, y, d) {
  const r = p.room, now = Date.now(), pv = p.wpv, sl = r ? rslot(r) : -1;
  if (!d && r) {
    let far = false;
    if (pv && pv.r === r && pv.s === sl) { if (!pv.d) { const dt = Math.min(Math.max(0, p.cU - pv.cu), now - pv.t + 250) / 1000; if (Math.abs(x - pv.x) + Math.abs(y - pv.y) > WARP_PAD && Math.hypot(x - pv.x, y - pv.y) > WARP_V * dt + WARP_PAD) far = true; } }
    else { const b = p.pub && r.lastAt && r.lastAt.get(p.pub); far = !(b && b.s === sl && now - b.t < 180000 && Math.abs(b.x - x) + Math.abs(b.y - y) < 2400); }   // (the first place it says it is, this round)
    if (far && inFinish(r, x, y) && !nearSafe(r, x, y)) p.warpAt = now;
  }
  p.wpv = { x, y, d, cu: p.cU, t: now, r, s: sl };
}
const BQ_T = { padd: 1, pcp: 1, pdel: 1, pobj: 1, pgate: 1 };   /* (v302: the build messages a device numbers) */
function resyncSoon(p) {   /* (v302) something this device did that the server will not take: it gets the world as the server has it, so it never shows something else (at most every 2 s) */
  const r = p.room; if (!r || !bstate(r)) return; const now = Date.now(); if (p.rsT) return; const go = () => { p.rsT = 0; if (!p.room || !bstate(p.room) || p.ws.readyState !== 1) return; p.rsAt = Date.now(); p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: p.room.priv ? 1 : 0, b: bOut(bstate(p.room)) }); };
  if (now - (p.rsAt || 0) >= 2000) go(); else p.rsT = setTimeout(go, 2000 - (now - (p.rsAt || 0))); }
function addOk(p) {   // building is rate-limited as a bucket (a burst of placements is fine, a flood is not): dropping one would leave this world and the builder's out of step
  const now = Date.now(); p.tok = Math.min(60, (p.tok === undefined ? 60 : p.tok) + (now - (p.tokT || now)) / 1000 * 25); p.tokT = now;   // (far more than anybody can build by hand: only a flood is ever turned away)
  if (p.tok < 1) return false; p.tok -= 1; return true;
}
const justLeft = new Map();
function siteFull(p) {   // is the whole site full? (somebody whose connection just dropped may always come back)
  if (p.room || online < MAX_TOTAL) return false;
  const t = p.pub && justLeft.get(p.pub); if (t && Date.now() - t < 45000) { justLeft.delete(p.pub); return false; }
  return true;
}
setInterval(() => { const t = Date.now(); for (const [k, v] of justLeft) if (t - v > 45000) justLeft.delete(k); }, 30000).unref();
function leave(p, toLobby) {
  const room = p.room;
  if (!room && !p.lobby) return;
  if (room && p.pub && p.has && !p.dead) { const la = room.lastAt || (room.lastAt = new Map()); la.delete(p.pub); la.set(p.pub, { x: p.x, y: p.y, t: Date.now(), s: rslot(room) }); if (la.size > 500) la.delete(la.keys().next().value); }   // (where they were: a dropped connection that comes straight back carries on from there)
  if (room && room.priv && room.priv.owner === p.id) {
    const heir = [...room.players.values()].find(o => o !== p && !o.bot && o.pub && live(o));   // (v266: the one who has been in it longest takes over)
    if ((toLobby || p.bye) && heir && !rooms.has(privKey(heir.pub))) {   /* (v266) the leader left on purpose with others still playing: the game carries on, led by whoever has been in it longest.
         It is now theirs (its key moves to them, so their friends see it and ask them to join); the one who left is no longer on its list and has to ask to come back */
      rooms.delete(room.id); room.id = privKey(heir.pub); rooms.set(room.id, room);
      room.priv.owner = heir.id; room.priv.hostPub = heir.pub; room.priv.away = 0; room.priv.asks = new Map(); if (room.priv.invited) { room.priv.invited.delete(p.pub); for (const o of room.players.values()) if (o.pub && o !== p) room.priv.invited.add(o.pub); }
      send(heir, { t: 'lead', name: p.name, pub: heir.pub }); for (const o of room.players.values()) if (o !== p && o !== heir) send(o, { t: 'newlead', id: heir.id, pub: heir.pub, name: heir.name, was: p.name });
      for (const o of room.players.values()) if (o.pub) for (const b of (links.get(o.pub) || [])) { const q = byPub.get(b); if (q && q.lobby) sendLinks(q); }
    } else if (toLobby || p.bye || room.players.size <= 1) {   // the host left the game, or closed it, and nobody else is in it: the world closes and everyone in it goes back to their own
      for (const o of [...room.players.values()]) if (o !== p) { send(o, { t: 'pclose', name: p.name }); leave(o, true); }
    } else { room.priv.owner = null; room.priv.away = Date.now(); broadcast(room, { t: 'hostaway', name: p.name }, p); }   // (only their connection dropped: a screen turned off, a network that came and went. The world stays open for a while, and they come straight back into it)
  }
  if (room) {
    p.room = null;
    online--; statsDirty = true;
    if (p.pub && !toLobby && !p.bye) justLeft.set(p.pub, Date.now());   // (a dropped connection: their place is kept for them for a little while)
    room.players.delete(p.id);
    if (!room.priv && room.players.size === 0) { try { keepWorlds(false); } catch (e) {} }   // (the last one out: the world is written down right now, exactly as they left it)
    for (const o of room.players.values()) o.vis.delete(p.id);
    if (room.players.size === 0) { if (room.priv) { privTakenKeep(room); rooms.delete(room.id); } else room.emptyAt = Date.now(); }   // (a public world is kept for a while after the last player leaves, so a dropped connection or a closed tab does not rebuild everything you knocked down)
    else broadcast(room, { t: 'leave', id: p.id, name: p.name, pub: p.pub, n: room.players.size });
  }
  if (p.pub && known.has(p.pub)) { known.get(p.pub).last = Date.now(); knownDirty = true; }
  if (toLobby) {   // back to the main menu: still connected, just not in any world
    p.lobby = true; p.has = false; p.moved = false; p.vis = new Set();
    if (p.pub) for (const b of (links.get(p.pub) || [])) { const q = byPub.get(b); if (q) sendLinks(q); }
    return;
  }
  p.lobby = false;
  if (p.pub && byPub.get(p.pub) === p) { byPub.delete(p.pub); const hid = !shareOf(p.pub).on; for (const b of (links.get(p.pub) || [])) { const q = byPub.get(b); if (q) { if (!hid) send(q, { t: 'loff', pub: p.pub, name: p.name }); sendLinks(q); } } }
}

/* ----- dev tools: owners and devs.
   OWNER: anyone who typed the server's key (ADMIN_KEY) into the game's code box. Owners can do everything, and choose who else is a dev.
   DEV: a player an owner put on the dev team, with the powers that owner picked for them (money, building and codes, boot, ban, closing the game).
   A dev needs no key: the server knows them, on every device of theirs and every visit. Nobody can boot, ban, close out or change an owner or a dev.
   The key: ADMIN_KEY on the server (on Render: the service's Environment). Without it the server makes one, keeps it in admin-key.txt and
   writes it in its log at every start ----- */
const KEY_FILE = process.env.KEY_FILE || path.join(path.dirname(LINKS_FILE), 'admin-key.txt');
const ADMIN_KEY = (() => {
  const env = String(process.env.ADMIN_KEY || '').trim(); if (env) { console.log('Dev tools key: the one set in ADMIN_KEY'); return env; }
  let k = ''; try { k = fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch (e) {}
  if (!/^[a-z0-9-]{12,80}$/.test(k)) { const ch = 'abcdefghjkmnpqrstuvwxyz23456789', r = crypto.randomBytes(16); k = [0, 1, 2, 3].map(g => [...r.subarray(g * 4, g * 4 + 4)].map(x => ch[x % ch.length]).join('')).join('-'); try { fs.writeFileSync(KEY_FILE, k); } catch (e) {} }
  console.log('Dev tools key (made by the server; set ADMIN_KEY in Render’s Environment to choose your own): ' + k);
  return k;
})();
/* ================= (v274) getting an account back, and one device for each account =================
   An account is the device secret a game made on its first visit (dev; its public id is a hash of it). Two things are kept here, in recover.json:
   - the recovery code: 20 digits made by the device that has the account, shown only there, after a warning. The server keeps a hash of it (to find the account)
     and the account's secret locked with the code itself (AES-256-GCM, the key made from the code), so this file alone gives nobody an account.
     Typed on any device (rcget), the code hands that device the account. Five wrong codes from a network in 15 minutes and it waits; 200 from everywhere and everybody waits.
   - the seat: which install of the game has the account now (a random id each install makes for itself; a backup file never carries it, and loading a backup or using
     a recovery code makes a new one). An install the server has not seen for this account takes the seat: whoever had it is signed out (out), at once if they are on,
     the next time they come if not, and that device then starts a new account. So an account is on one device, the one that claimed it last. The same install
     (a second tab, a reconnect) is not a claim: that is still the v273 rule (twin). */
const RC_FILE = process.env.RC_FILE || path.join(path.dirname(LINKS_FILE), 'recover.json'), RC_CODE = /^\d{20}$/, SEAT = /^[a-f0-9]{16}$/;
const rcs = new Map(), rcIdx = new Map(), seats = new Map(); let rcDirty = false;   // rcs: pub -> { h, e, at }; rcIdx: h -> pub; seats: pub -> { cur, old: [], all: [] } (v306: all, every install that has the account; old, the ones signed out)
try { const o = JSON.parse(fs.readFileSync(RC_FILE, 'utf8'));
  for (const k in (o && o.rc) || {}) { const v = o.rc[k]; if (PUB.test(k) && v && /^[0-9a-f]{64}$/.test(v.h) && typeof v.e === 'string' && v.e.length < 400) { rcs.set(k, { h: v.h, e: v.e, at: +v.at || 0 }); rcIdx.set(v.h, k); } }
  for (const k in (o && o.seats) || {}) { const v = o.seats[k]; if (PUB.test(k) && v && SEAT.test(v.cur)) seats.set(k, { cur: v.cur, old: (Array.isArray(v.old) ? v.old : []).filter(x => SEAT.test(x)).slice(-200), all: (Array.isArray(v.all) ? v.all : [v.cur]).filter(x => SEAT.test(x)).slice(-200) }); }
  console.log('Recovery: ' + rcs.size + ' codes, ' + seats.size + ' seats from ' + RC_FILE); } catch (e) {}
function saveRc(sync) { if (!rcDirty) return; rcDirty = false; const s = JSON.stringify({ rc: Object.fromEntries(rcs), seats: Object.fromEntries(seats) }), tmp = RC_FILE + '.tmp';
  try { if (sync) { fs.writeFileSync(tmp, s, { mode: 0o600 }); fs.renameSync(tmp, RC_FILE); } else fs.writeFile(tmp, s, { mode: 0o600 }, er => { if (!er) fs.rename(tmp, RC_FILE, () => {}); }); } catch (e) {} }
setInterval(() => saveRc(false), 15000).unref();
const rcHash = code => crypto.createHash('sha256').update('ballpit-rc:' + code).digest('hex'), rcKey = (code, pub) => crypto.createHash('sha256').update('ballpit-rckey:' + code + ':' + pub).digest();
function rcSeal(dev, code, pub) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', rcKey(code, pub), iv), ct = Buffer.concat([c.update(dev, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); }
function rcOpen(e, code, pub) { try { const b = Buffer.from(e, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', rcKey(code, pub), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch (x) { return ''; } }
const rcFails = new Map(), rcAll = { n: 0, at: 0 };
function rcTry(code, ip) {   // { dev, pub }, 'bad' or 'wait'
  const now = Date.now(), f = rcFails.get(ip);
  if (f && f.n >= 5 && now - f.at < 15 * 60000) return 'wait';
  if (now - rcAll.at > 15 * 60000) { rcAll.n = 0; rcAll.at = now; } if (rcAll.n >= 200) return 'wait';
  const pub = RC_CODE.test(code) ? rcIdx.get(rcHash(code)) : '', rec = pub && rcs.get(pub), dev = rec ? rcOpen(rec.e, code, pub) : '';
  if (dev && DEV.test(dev) && pubOf(dev) === pub) { rcFails.delete(ip); return { dev, pub }; }
  const g = f && now - f.at < 15 * 60000 ? f : { n: 0, at: now }; g.n++; g.at = now; if (!f && rcFails.size >= 20000) rcFails.delete(rcFails.keys().next().value); rcFails.set(ip, g); rcAll.n++; return 'bad';
}
setInterval(() => { const t = Date.now(); for (const [k, v] of rcFails) if (t - v.at > 15 * 60000) rcFails.delete(k); }, 60000).unref();
/* ================= (v306) an account on several devices =================
   An account can be on as many devices as its player likes: its account number (the recovery code) brings it to another one, and nobody is signed out. Only one
   device is online with it at a time: a device that comes on sends the one that was on away (twin, other: 1), which can come back with Play here.
   What the account has that lives on its devices (its look, public money and purses, achievements, maps beaten, history, the friends list, folders and saved maps)
   is kept here too, part by part, so the next device carries on exactly where the last one stopped. A part is a string this server never reads into; each has a
   version (the account's counter when it was written, or null for a part taken away). A device says which versions it has (acq) and is sent whatever is newer
   (acd, in pieces), then sends what it changed (acp, in pieces), each on top of the version it had: if another device wrote it since, it is refused (acpno) and the
   device takes the newer one first. Kept in accts/<public id>.json.gz, in memory while the account is on (and ten minutes after) */
const ACCT_DIR = process.env.ACCT_DIR || path.join(path.dirname(LINKS_FILE), 'accts'), ACP_KEY = /^(look|wal|walv|walg|ach|achc|beat|hist|played|seedrec|links|mutes|fold|m:\d{1,7})$/, ACP_MAX = 3e6, ACCT_MAX = 16e6, ACP_CH = 48000, AC_FLUSH = 3500;
try { fs.mkdirSync(ACCT_DIR, { recursive: true, mode: 0o700 }); } catch (e) {}
const accts = new Map(), acctHold = new Map();   // accts: pub -> { v, p: { part: [version, string or null] }, ok, wq, used, dirty, busy, seen }; acctHold: pub -> { until, wait: [] }
const acctFile = pub => path.join(ACCT_DIR, pub + '.json.gz');
function acctGet(pub, cb) {
  let a = accts.get(pub); if (a && a.ok) { a.seen = Date.now(); cb(a); return; } if (a) { a.wq.push(cb); return; }
  a = { v: 0, p: {}, ok: false, wq: [cb], used: 0, dirty: false, busy: false, seen: Date.now() }; accts.set(pub, a);
  const done = () => { a.ok = true; const q = a.wq; a.wq = []; for (const f of q) { try { f(a); } catch (x) { errLog('acct', x); } } };
  fs.readFile(acctFile(pub), (er, buf) => { if (er || !buf) { done(); return; }
    zlib.gunzip(buf, (e2, raw) => { if (!e2) { try { const o = JSON.parse(raw.toString('utf8')); if (o && typeof o === 'object') { a.v = Math.max(0, Math.floor(+o.v) || 0);
      for (const k in o.p || {}) { const e = o.p[k]; if (ACP_KEY.test(k) && Array.isArray(e) && e[0] > 0 && (typeof e[1] === 'string' || e[1] === null)) { a.p[k] = [Math.floor(e[0]), e[1]]; a.used += e[1] ? e[1].length : 0; } } } } catch (x) { errLog('acct load', x); } } done(); }); });
}
function acctWrite(pub, a, sync) {
  if (a.busy && !sync) return; a.dirty = false; const s = JSON.stringify({ v: a.v, p: a.p }), f = acctFile(pub), tmp = f + '.tmp';
  if (sync) { try { fs.writeFileSync(tmp, zlib.gzipSync(s), { mode: 0o600 }); fs.renameSync(tmp, f); } catch (e) { errLog('acct save', e); } return; }
  a.busy = true; zlib.gzip(s, (er, z) => { if (er) { a.busy = false; a.dirty = true; return; } fs.writeFile(tmp, z, { mode: 0o600 }, e2 => { if (e2) { a.busy = false; a.dirty = true; return; } fs.rename(tmp, f, () => { a.busy = false; }); }); });
}
function acctSaveAll() { for (const [pub, a] of accts) if (a.ok && a.dirty) acctWrite(pub, a, true); }
setInterval(() => { const now = Date.now(); for (const [pub, a] of accts) { if (!a.ok) continue; if (a.dirty) { if (now - (a.wAt || 0) > 30000 || !byPub.has(pub)) { a.wAt = now; acctWrite(pub, a); } } else if (!a.busy && now - a.seen > 10 * 60000 && !byPub.has(pub)) accts.delete(pub); }
  for (const [pub, h] of acctHold) if (now >= h.until) acctRelease(pub); }, 1000).unref();
function acctRelease(pub) { const h = acctHold.get(pub); if (!h) return; acctHold.delete(pub); for (const f of h.wait) { try { f(); } catch (x) { errLog('acct', x); } } }
function acctSend(p, a, keys) {   // the parts a device does not have yet, in pieces, then acdone
  for (const k of keys) { const e = a.p[k]; if (!e) continue; const s = e[1];
    if (s === null) { send(p, { t: 'acd', k, v: e[0], i: 0, n: 1, d: null }); continue; }
    const n = Math.max(1, Math.ceil(s.length / ACP_CH)); for (let i = 0; i < n; i++) send(p, { t: 'acd', k, v: e[0], i, n, d: s.slice(i * ACP_CH, (i + 1) * ACP_CH) }); }
  const st = seats.get(p.pub), vs = {}; for (const k in a.p) vs[k] = a.p[k][0]; send(p, { t: 'acdone', v: a.v, n: st && st.all ? st.all.length : 1, vs });   /* (vs: every part's version here, so a device can tell what this server is missing, after it lost a file, and send it again) */
}
const MODS_FILE = process.env.MODS_FILE || path.join(path.dirname(LINKS_FILE), 'mods.json');
const BAN_HOURS = [1, 24, 168, -1];   // (one hour, a day, a week, for good)
const PERMS = ['m', 'b', 'boot', 'ban', 'lock', 'bugv', 'buge', 'pg'];   /* (v274: pg, the public game's settings) */   // (v234: bugv see the bug reports, buge change them: mark done or not, stop someone sending them)   // money; building and codes; boot; ban; close the game
/* (v274) the public game's settings, set by an owner (or a dev with that power) and kept until changed: ns 1 = no shroud, ul 1 = unlimited coins and diamonds for everybody there,
   pr = prices that differ from the game's own: item id -> [coins, diamonds]. Money and prices live on players' devices, as they always did: the server keeps the settings and tells every device */
/* (v278) they are the game's rules now, and only the holder of the dev tools key (an owner: the "king dev") may change any of them; the old pg power no longer
   does anything. Besides the public game's shroud, money and prices:
     off: { item id: 1 } things nobody can buy or build (anywhere); on: { id: 1 } for the things that are off until turned on (P.DEF_OFF: the tiny square, coins for a diamond)
     nu 1: no unlimited coins in private games. nc 1: no cheat codes anywhere. npc 1: none in private games. nmg 1: no building mini games in private games
     wel: { on, ti, tx, ev, n } a message every player sees when they open the game (ev 1: every time; else once per message, n counts the messages)
     hol: { on, h: { holiday id: { on, c, g, ul, len } } } the holiday events (what is not said is the usual: P.holSet). The server says which one is on today (hn). */
const idMap = (o, max) => { const r = {}; let n = 0; if (o && typeof o === 'object' && !Array.isArray(o)) for (const k in o) { if (n >= max) break; if (/^[a-z0-9]{1,12}$/i.test(k) && o[k]) { r[k] = 1; n++; } } return r; };
const CTRL_RE = new RegExp('[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + String.fromCharCode(127) + String.fromCharCode(0x2028) + String.fromCharCode(0x2029) + ']+', 'g');
const cleanText = (t, max) => String(t === undefined || t === null ? '' : t).replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanHol = o => { const r = { on: !o || o.on === undefined || o.on ? 1 : 0, h: {}, my: P.holMyOf(o && o.my).map(q => Object.assign(q, { nm: cleanText(q.nm, 30) })).filter(q => q.nm) /* (v280: holidays the owner made) */ }, hs = o && o.h; if (hs && typeof hs === 'object') for (const h of P.holAll(r)) { const v = hs[h.id]; if (!v || typeof v !== 'object') continue; const q = {};
    if (v.on !== undefined) q.on = v.on ? 1 : 0; if (Number.isFinite(+v.c) && v.c !== undefined && v.c !== null) q.c = Math.max(0, Math.min(1e7, Math.floor(+v.c))); if (Number.isFinite(+v.g) && v.g !== undefined && v.g !== null) q.g = Math.max(0, Math.min(1e6, Math.floor(+v.g))); if (v.ul) q.ul = 1; if (v.uld !== undefined && v.uld !== null) q.uld = v.uld ? 1 : 0; if (Number.isFinite(+v.len) && v.len !== undefined && v.len !== null) q.len = Math.max(1, Math.min(29, Math.floor(+v.len)));
    for (const k of ['bf', 'af']) if (Number.isFinite(+v[k]) && v[k] !== undefined && v[k] !== null) q[k] = Math.max(0, Math.min(14, Math.floor(+v[k]))); if (v.dm === 'g' || v.dm === 'u') q.dm = v.dm; if (Number.isFinite(+v.dc) && v.dc !== undefined && v.dc !== null) q.dc = Math.max(0, Math.min(1e7, Math.floor(+v.dc))); if (Number.isFinite(+v.dg) && v.dg !== undefined && v.dg !== null) q.dg = Math.max(0, Math.min(1e6, Math.floor(+v.dg)));   { const ic = P.icName(v.ic); if (ic) q.ic = ic; }   /* (v282: its picture, when the owner chose one) */ /* (v280: days before and after, and what the day itself gives) */
    if (Object.keys(q).length) r.h[h.id] = q; } return r; };
const cleanPub = o => { o = o || {}; const r = { ns: o.ns ? 1 : 0, ul: o.ul ? 1 : 0, pr: {}, off: idMap(o.off, 150), on: idMap(o.on, 20), nu: o.nu ? 1 : 0, nc: o.nc ? 1 : 0, npc: o.npc ? 1 : 0, nmg: o.nmg ? 1 : 0, ncp: o.ncp ? 1 : 0, pmg: o.pmg ? 1 : 0, tod: ['morning', 'midday', 'night'].indexOf(o.tod) >= 0 ? o.tod : 'live' }; let n = 0; const pr = o.pr;
  if (pr && typeof pr === 'object' && !Array.isArray(pr)) for (const k in pr) { const v = pr[k]; if (n >= 150) break; if (!/^[a-z0-9]{1,12}$/i.test(k) || !Array.isArray(v)) continue; const c = Math.floor(+v[0]), g = Math.floor(+v[1]); if (!(c >= 0 && c <= 1e7) || !(g >= 0 && g <= 1e6)) continue; r.pr[k] = [c, g]; { const x = Math.floor(+v[2]); if ((k === 'coins' && x >= 1 && x <= 1e7) || (k === 'gems' && x >= 1 && x <= 1e6)) r.pr[k].push(x); } n++; }   /* (v303: the two trades carry what you get: coins for diamonds, diamonds for coins) */
  const w = o.wel || {}; r.wel = { on: w.on ? 1 : 0, ti: cleanText(w.ti, 40), tx: cleanText(w.tx, 400), ev: w.ev ? 1 : 0, n: Math.max(0, Math.floor(+w.n) || 0) };
  { const q = o.st && typeof o.st === 'object' ? o.st : {}, n = (v, hi) => Math.max(0, Math.min(hi, Math.floor(+v) || 0)); r.st = { pc: n(q.pc, 1e7), pg: n(q.pg, 1e6), vc: n(q.vc, 1e7), vg: n(q.vg, 1e6) }; }   /* (v280: what everybody starts a public game with, and a new private game) */
  r.hol = cleanHol(o.hol); r.den = P.denOf(o); r.pm = P.pmObj(o); r.jk = P.jkOf(o);   /* (what lies around the public map) */
  r.day = P.dayOf(o.day, r.tod); r.mix = maps.mixOf(o.mix); r.lim = P.limOf(o.lim); r.zn = P.znOf(o.zn); r.mon = P.monCfg(o.mon);   /* (v308: the monsters, as the owner sets them) */   /* (v288: the sizes of the public game's no-build circles, and who builds in a base) */
  { const b = o.bday && typeof o.bday === 'object' ? o.bday : {}, n = (v, hi, df) => v === undefined ? df : Math.max(0, Math.min(hi, Math.floor(+v) || 0)); r.bday = { on: b.on === undefined ? 1 : b.on ? 1 : 0, c: n(b.c, 1e7, 2000), g: n(b.g, 1e6, 100), ul: b.ul ? 1 : 0, pw: n(b.pw, 15, 0) }; }   /* (v302: ul unlimited money all their birthday in the public game; pw the power-ups given at the start of each game, 1 sushi, 2 flowers, 4 a parachute, 8 a jetpack) */   /* (v283: the birthday gift: every public game on your birthday, as the owner sets it) */   /* (v282: the public game's day, which maps it draws from, and how many of each thing a player may build) */
  r.q = (Array.isArray(o.q) ? o.q : []).map(x => Math.floor(+x)).filter(x => x >= 0 && x < maps.UEND).slice(0, 20);   /* (maps in line to be played next) */
  const pair = v => Array.isArray(v) && Number.isFinite(+v[0]) && Number.isFinite(+v[1]) && +v[1] >= 0 ? [Math.floor(+v[0]), Math.floor(+v[1])] : null; r.ext = pair(o.ext); if (r.ext && o.ext[2]) r.ext.push(1); r.cs = pair(o.cs); r.run = pair(o.run); r.len = P.mapLenOf(o.len);   /* (v283: how long a map lasts, and when the one that is on began) */ return r; };
let mixPend = null;   /* (v309, later) the public game's mix of maps changed during the map being played: { was, slot } (it comes in with the next map) */
const HOL_TZ = process.env.HOL_TZ || 'America/Chicago';   // (whose calendar the holidays go by)
function todayYMD() {   /* (today by the holidays' calendar: [year, month, day]. TEST_DATE=2026-12-25 pretends it is that day, tests only) */
  let y, m, d; const td = /^(\d{4})-(\d\d)-(\d\d)$/.exec(process.env.TEST_DATE || '');
  if (td) { y = +td[1]; m = +td[2]; d = +td[3]; } else { try { const p = new Intl.DateTimeFormat('en-US', { timeZone: HOL_TZ, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date()); y = +p.find(q => q.type === 'year').value; m = +p.find(q => q.type === 'month').value; d = +p.find(q => q.type === 'day').value; } catch (e) { const t = new Date(); y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate(); } }
  return [y, m, d];
}
/* (v283) ages. With only a year, somebody is 18 for sure once this year is 19 or more past it; with the whole date, on their 18th birthday.
   Under 18 means no player chat, whatever their device says (noChatSet), and it cannot be changed by them: it ends by itself on the day they are 18,
   or a parent who set a password can change it. A birthday (month and day) brings the birthday gift every public game that day: the first one given counts at once,
   a changed one only once it has stood for 30 days, so nobody has a birthday every day */
const BD_CHG = (+process.env.BD_CHG_MS >= 0 && process.env.BD_CHG_MS !== undefined && process.env.BD_CHG_MS !== '') ? +process.env.BD_CHG_MS : 30 * 86400000;   /* (v302: a birthday on record changes at most once in this long) */
const BD_WAIT = (+process.env.BD_WAIT_MS >= 0 && process.env.BD_WAIT_MS !== undefined && process.env.BD_WAIT_MS !== '') ? +process.env.BD_WAIT_MS : 30 * 86400000;
const bdValid = (y, m, d, T) => Number.isInteger(y) && Number.isInteger(m) && Number.isInteger(d) && y >= 1900 && y <= T[0] && m >= 0 && m <= 12 && d >= 0 && d <= 31 && (m > 0) === (d > 0) && (!m || d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]) && !(m === 2 && d === 29 && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0))) && !(y === T[0] && m && (m > T[1] || (m === T[1] && d > T[2])));
const bdTeen = (bd, T) => { if (!bd) return false; if (!bd[1]) return T[0] - bd[0] < 19; let a = T[0] - bd[0]; if (T[1] < bd[1] || (T[1] === bd[1] && T[2] < bd[2])) a--; return a < 18; };
const bdToday = (bd, T) => { if (!bd || !bd[1]) return false; if (bd[4] && Date.now() - bd[3] < BD_WAIT) return false; const leap = T[0] % 4 === 0 && (T[0] % 100 !== 0 || T[0] % 400 === 0); return (bd[1] === T[1] && bd[2] === T[2]) || (bd[1] === 2 && bd[2] === 29 && !leap && T[1] === 2 && T[2] === 28); };
const teenOf = pub => { const k = pub && known.get(pub); return !!(k && k.bd && bdTeen(k.bd, todayYMD())); };
function ageMsg(pub) { const k = known.get(pub), bd = k && k.bd; if (!bd) return { t: 'age', none: 1 }; const T = todayYMD(), teen = bdTeen(bd, T), lock = teen ? (k.kid ? 2 : 1) : 0; return { t: 'age', y: bd[0], m: bd[1], d: bd[2], teen: teen ? 1 : 0, lock, ks: lock === 2 ? k.kid.s : undefined, bn: bdToday(bd, T) ? 1 : 0, ty: T[0], cw: bd[1] && k.bdChg && Date.now() - k.bdChg < BD_CHG ? Math.max(1, Math.ceil((BD_CHG - (Date.now() - k.bdChg)) / 86400000)) : 0, cwAt: bd[1] && k.bdChg && Date.now() - k.bdChg < BD_CHG ? k.bdChg + BD_CHG : 0, wait: bd[1] && bd[4] && Date.now() - bd[3] < BD_WAIT ? Math.ceil((BD_WAIT - (Date.now() - bd[3])) / 86400000) : 0 }; }
const rateOk = (p, key, n, ms) => { const now = Date.now(), q = p._rl || (p._rl = {}), e = q[key] || (q[key] = [0, 0]); if (now - e[0] > ms) { e[0] = now; e[1] = 0; } return ++e[1] <= n; };   /* (so many of one kind of message from a connection in so long) */
const kidHash = (h, ss) => crypto.scryptSync(String(h), 'ballpit-kid:' + ss, 32).toString('hex');
const kidTries = new Map();   /* (wrong passwords: five per account in 15 minutes) */
function kidCheck(pub, h) { const k = known.get(pub); if (!k || !k.kid || typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)) return false; const now = Date.now(), t = (kidTries.get(pub) || []).filter(x => now - x < 15 * 60000); if (t.length >= 5) { kidTries.set(pub, t); return null; }
  let ok = false; try { ok = crypto.timingSafeEqual(Buffer.from(kidHash(h, k.kid.ss), 'hex'), Buffer.from(k.kid.h, 'hex')); } catch (e) {} if (!ok) { t.push(now); kidTries.set(pub, t); if (kidTries.size > 5000) kidTries.clear(); } else kidTries.delete(pub); return ok; }
function holToday() {   // the holiday event that is on today, or null
  let y, m, d; { const T = todayYMD(); y = T[0]; m = T[1]; d = T[2]; } const td = null;
  try { return P.holNow((mods.pub || cleanPub()).hol, y, m, d); } catch (e) { return null; }
}
const pubSetMsg = () => { const q = mods.pub || cleanPub(), hn = holToday(); pubSetMsg.hk = hn ? hn.id + ':' + hn.y + ':' + hn.c + ':' + hn.g + ':' + hn.ul : ''; return { t: 'pubset', ns: q.ns, ul: q.ul, pr: q.pr, off: q.off, on: q.on, nu: q.nu, nc: q.nc, npc: q.npc, nmg: q.nmg, ncp: q.ncp, pmg: q.pmg, tod: q.tod, wel: q.wel, hol: q.hol, hn, den: q.den, pm: q.pm, jk: q.jk, st: q.st, day: q.day, mix: q.mix, lim: q.lim, zn: q.zn, mon: q.mon, bday: q.bday, len: q.len | 0, xm: (e => e && e[0] === curSlot && !e[2] ? 1 : 0)(pubExt()), q: q.q, ck: pubCk(), mt: maintMsg() }; };
const pubCk = () => { try { const n = slotAfter(curSlot); return [curSlot, nextAt(curSlot), seedOfSlot(curSlot), n, seedOfSlot(n), runStart()]; } catch (e) { return null; } };   /* (v282: the public round as the server has it: its number, when it ends, its map, the round after it and that one's map, when it began) */
setInterval(() => { try { const was = pubSetMsg.hk, ps = pubSetMsg(); if (was !== undefined && was !== pubSetMsg.hk) for (const q of allConns()) send(q, ps); } catch (e) {} }, 10 * 60000).unref();   /* (a holiday begins or ends: every device is told) */
{ let dayKey = todayYMD().join('-'); setInterval(() => { try { const k = todayYMD().join('-'); if (k === dayKey) return; dayKey = k; for (const q of allConns()) if (q.pub && (known.get(q.pub) || {}).bd) { noChatSet(q, q.wantOff); send(q, ageMsg(q.pub)); } } catch (e) {} }, 5 * 60000).unref(); }   /* (v283: a new day: somebody may be 18 now, or have a birthday) */
let mods = { bans: {}, nob: {}, noc: {}, pend: {}, devs: {}, perk: {}, unch: {}, lock: 0, lockAt: 0, pub: cleanPub(), ach: [], achN: 0, achU: [], achFile: 0, maint: null }, modsDirty = false, modsFresh = true;   // modsFresh: nothing was loaded and no owner has changed anything yet (an owner's device may then hand back what it remembers)
const banLive = b => !!b && (b.until === -1 || b.until > Date.now());
const CHEATS = ['inf', 'nc', 'mon'];   // the codes a player can have on: inf unlimited coins and diamonds (themaker#1), nc no building limits (unlimitedpower), mon money set by a code (maker, zeros)
const cleanPerms = o => { const r = {}; for (const k of PERMS) if (o && o[k]) r[k] = 1; return r; };
/* (v282) closed for maintenance: from a moment (now, or a set time) for a length of time, a day at the most (mods.maint = { a: from, b: until }, in ms).
   While it lasts the game is closed to everybody but owners and devs, exactly as the switch does it, and opens again by itself. Devices are told
   ahead (mt in the rules) and say so ten, five and one minute before */
const maintOf = o => { const a = Math.floor(+(o && o.a)), b = Math.floor(+(o && o.b)); return a > 0 && b > a && b - a <= 86400000 && b > Date.now() ? { a, b } : null; };
const maintOn = () => { try { const q = mods.maint, t = Date.now(); return !!(q && t >= q.a && t < q.b); } catch (e) { return false; } };
const maintMsg = () => { try { const q = mods.maint; return q && Date.now() < q.b ? [q.a, q.b] : null; } catch (e) { return null; } };
let maintWas = false;
setInterval(() => { try { const on = maintOn(); if (on && !maintWas) { maintWas = true; for (const q of allConns()) if (!q.admin && (live(q) || q.pub)) barOut(q, 'closed', mods.maint.b); staffTell({ t: 'admchg', lock: mods.lock }); noteEv('the game closed for maintenance'); }
  else if (!on && maintWas) { maintWas = false; if (mods.maint && Date.now() >= mods.maint.b) { mods.maint = null; modsChanged(); saveMods(false); } const ps = pubSetMsg(); for (const q of allConns()) send(q, ps); staffTell({ t: 'admchg', lock: mods.lock }); noteEv('the game opened again after maintenance'); } } catch (e) {} }, 1000).unref();
function cleanMods(o) {   // only well-formed records, whatever the file or an owner's device says
  const r = { bans: {}, nob: {}, noc: {}, pend: {}, devs: {}, perk: {}, unch: {}, lock: o && o.lock ? 1 : 0, lockAt: Math.max(0, +(o && o.lockAt) || 0), pub: cleanPub(o && o.pub),
    ach: cleanAchList(o && o.ach), achN: Math.max(0, Math.min(999999, Math.floor(+(o && o.achN)) || 0)), achU: (Array.isArray(o && o.achU) ? o.achU : []).slice(-ACHX_UNDO).map(cleanAchList), achFile: o && o.achFile ? 1 : 0, fresh: o && o.fresh ? 1 : 0, maint: maintOf(o && o.maint) };   /* (v281: the achievements the owner made, the next number, and the list as it was before each of the last changes) */
  const ipOk = v => typeof v === 'string' && v.length <= 64 && /^[0-9a-f:.]+$/i.test(v);
  for (const k in (o && o.bans) || {}) { const b = o.bans[k]; if (!PUB.test(k) || !b) continue; const until = b.until === -1 ? -1 : Math.max(0, +b.until || 0); const v = { until, at: Math.max(0, +b.at || 0), name: cleanName(b.name) }; if (ipOk(b.ip)) v.ip = b.ip; if (banLive(v)) r.bans[k] = v; }
  for (const k of ['nob', 'noc']) for (const q in (o && o[k]) || {}) if (PUB.test(q) && o[k][q]) r[k][q] = 1;
  for (const q in (o && o.pend) || {}) { const v = o.pend[q]; if (PUB.test(q) && v) r.pend[q] = { c: Math.max(0, Math.min(1e9, Math.floor(+v.c) || 0)), g: Math.max(0, Math.min(1e9, Math.floor(+v.g) || 0)) }; }
  for (const q in (o && o.devs) || {}) { const v = o.devs[q]; if (PUB.test(q) && v) r.devs[q] = { name: cleanName(v.name), p: cleanPerms(v.p), at: Math.max(0, +v.at || 0) }; }
  for (const q in (o && o.perk) || {}) { const v = o.perk[q]; if (!PUB.test(q) || !v) continue; const e = {}; if (v.c) e.c = 1; if (v.g) e.g = 1; if (e.c || e.g) r.perk[q] = e; }   /* (v274: the no-building-limits extra is gone; and g, may build mini games, is kept: it used to be dropped here on every restart) */   // (extras an admin gave for good: c unlimited coins and diamonds, b no building limits)
  for (const q in (o && o.unch) || {}) { const v = o.unch[q]; if (!PUB.test(q) || !v) continue; const e = {}; for (const k of CHEATS) if (v[k]) e[k] = 1; if (Object.keys(e).length) r.unch[q] = e; }   // (codes an admin turned off while that player was away: off on their device the next time they play)
  return r;
}
try { mods = cleanMods(JSON.parse(fs.readFileSync(MODS_FILE, 'utf8'))); modsFresh = !!mods.fresh; /* (v281: a file that only notes the old achievements file was read is still "nothing remembered") */ } catch (e) {}
try { const q = pubRule(), e = pubExt(), now = Date.now(); if (q) { if (e && now < e[1]) curSlot = e[0];   /* (v282: a map that was given more time is still on after a restart. v283: or one whose length the rule set) */
  else { const hi = Math.max(e ? e[0] : -1, q.run ? q.run[0] : -1); if (hi >= curSlot) { curSlot = hi + 1; runFit(q, true); } else if (P.mapLenOf(q.len) !== 0) runFit(q, true); else if (e) q.ext = null; } } } catch (e) {}   /* (it ended while the server was away: a new map, with the next number, by the rule) */
function saveMods(sync) {
  if (!modsDirty) return; modsDirty = false;
  const s = JSON.stringify(mods), tmp = MODS_FILE + '.tmp';   // (a side file first, then swapped in: a restart halfway can never leave a broken one)
  try { if (sync) { fs.writeFileSync(tmp, s); fs.renameSync(tmp, MODS_FILE); } else fs.writeFile(tmp, s, er => { if (!er) fs.rename(tmp, MODS_FILE, () => {}); }); } catch (e) {}
}
let modsTellT = 0;
function modsChanged() { modsDirty = true; modsFresh = false; mods.fresh = 0; if (!modsTellT) modsTellT = setTimeout(() => { modsTellT = 0; for (const q of allConns()) if (q.role === 'owner') send(q, { t: 'admsnapv', snap: mods }); }, 300); }   // (every owner's device keeps a copy, to hand back after a restart that lost the file)
setInterval(() => { for (const k in mods.bans) if (!banLive(mods.bans[k])) { delete mods.bans[k]; modsDirty = true; } saveMods(false); }, 10000).unref();
const privIp = ip => !ip || ip === '?' || /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|::$|f[cd][0-9a-f]{2}:|fe80:|::ffff:(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/i.test(ip);   // (an address inside a network, or the server's own: never banned, it could be everybody's)
function banOf(pub, ip) {   // a live ban on this device, or on the network it comes from
  const b = pub && mods.bans[pub]; if (banLive(b)) return b;
  if (ip && !privIp(ip)) for (const k in mods.bans) { const v = mods.bans[k]; if (v.ip === ip && banLive(v)) return v; }
  return null;
}
const admFails = new Map();   // ip -> { n, at }: wrong keys. Five in a quarter of an hour and that network is not even asked again until it has passed
const admAll = { n: 0, at: 0, said: 0 };   // wrong keys from everywhere together: past 100 in a quarter of an hour (somebody trying from many networks at once), nobody is asked until it has passed
function admCheck(key, ip) {   // 'ok', 'bad' (wrong key), or 'wait' (too many wrong ones)
  const now = Date.now(), f = admFails.get(ip);
  if (f && f.n >= 5 && now - f.at < 15 * 60000) return 'wait';
  if (now - admAll.at > 15 * 60000) { admAll.n = 0; admAll.at = now; }
  if (admAll.n >= 100) { if (now - admAll.said > 60000) { admAll.said = now; console.log('dev tools: too many wrong keys from everywhere: nobody can sign in with the key for up to 15 minutes'); } return 'wait'; }
  const a = crypto.createHash('sha256').update(String(key || '').trim().slice(0, 300)).digest(), b = crypto.createHash('sha256').update(ADMIN_KEY).digest();
  if (crypto.timingSafeEqual(a, b)) { admFails.delete(ip); return 'ok'; }
  const g = f && now - f.at < 15 * 60000 ? f : { n: 0, at: now }; g.n++; g.at = now; if (!f && admFails.size >= 20000) admFails.delete(admFails.keys().next().value); admFails.set(ip, g); admAll.n++; return 'bad';
}
setInterval(() => { const t = Date.now(); for (const [k, v] of admFails) if (t - v.at > 15 * 60000) admFails.delete(k); }, 60000).unref();
const lastIp = new Map();   // pub -> the network they last came from (only while this server runs: for banning a network after they have left)
const ALLP = { m: 1, b: 1, boot: 1, ban: 1, lock: 1, bugv: 1, buge: 1 };
function setRole(p) {   // owner (proved the key on this connection), dev (on the team), or nobody
  p.role = p.keyOk ? 'owner' : p.pub && mods.devs[p.pub] ? 'dev' : '';
  if (p.role === 'owner' && p.pub && !(mods.owns && mods.owns[p.pub])) { (mods.owns = mods.owns || {})[p.pub] = Date.now(); modsDirty = true; }   // (v235: who the owners are, so a new bug report can reach them when they are away)
  p.perms = p.role === 'owner' ? ALLP : p.role === 'dev' ? mods.devs[p.pub].p : {};
  p.admin = !!p.role;   // (staff: let in when the game is closed, never banned, booted or changed)
  dvSync(p);
}
const dvOf = p => !p.role || !p.showDev ? 0 : p.role === 'owner' && p.showDev === 2 ? 2 : 1;   /* (v282: 2 = 'Dev K', only ever for somebody who has the key and chose it) */   // the Dev badge others see by a name: only an owner or a dev who chose to show it (off unless they turn it on; owners and devs get the same badge, so nobody can tell who has the key)
const infoOf = p => ({ t: 'info', id: p.id, name: p.name, color: p.color, color2: p.color2, pat: p.pat, dv: dvOf(p) });
function dvSync(p) {   // the badge came or went: everyone in their world sees it at once, and so do their friends, in their friends lists
  const d = dvOf(p); if (d === (p.dvNow | 0)) return; p.dvNow = d;
  if (p.room && p.room.players.get(p.id) === p) broadcast(p.room, infoOf(p), p);
  if (p.pub && byPub.get(p.pub) === p) for (const f of (links.get(p.pub) || [])) { const q = byPub.get(f); if (live(q)) sendLinks(q); }
}
const roleMsg = p => ({ t: 'adm', st: p.role ? 'ok' : 'none', role: p.role || '', perms: p.perms || {}, lock: p.role ? mods.lock : 0, sh: dvOf(p) });   // (kst, added where a key was tried: 'ok', 'bad' or 'wait')
const can = (p, k) => p.role === 'owner' || (p.role === 'dev' && !!(p.perms && p.perms[k]));
const perkOf = pub => { const e = pub && mods.perk[pub]; return { c: e && e.c ? 1 : 0, b: 0, g: e && e.g ? 1 : 0 }; };   // (v243: g, may build mini games)   // (unlimited coins and diamonds, no building limits: for good, on every device of theirs)
const modOf = pub => ({ t: 'mod', b: pub && mods.nob[pub] ? 0 : 1, c: pub && mods.noc[pub] ? 0 : 1, pk: perkOf(pub) });
const noBuild = p => !p.admin && !!(p.pub && mods.nob[p.pub]);
function buildNo(p) {   // somebody a dev stopped from building tried anyway: nothing is added, and their device gets the world as it really is
  const r = p.room, now = Date.now(); if (!r || !bstate(r) || now - (p.bnoAt || 0) < 1500) return; p.bnoAt = now;
  send(p, { t: 'mod', b: 0, c: mods.noc[p.pub] ? 0 : 1, again: 1 });
  p.rsAt = now; p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(bstate(r)) });
}
const allConns = () => { const out = []; for (const w of wss.clients) if (w._p) out.push(w._p); return out; };
function barOut(q, why, until) {   // out of the game, with a reason their game shows
  send(q, { t: 'barred', why, until });
  setTimeout(() => { try { q.ws.close(4003, why); } catch (e) {} }, 300);
}
function admList(a, find) {   // every player now, the ones seen in the last three days, the bans and the dev team
  const now = Date.now(), fr = links.get(a.pub) || new Set(), on = [], seen = new Set();
  const look = (pub, x) => ({ pub, code: codeFor(pub), name: x.name || '', color: HEX.test(x.color) ? x.color : '#ff4d4d', color2: HEX.test(x.color2) ? x.color2 : '#ffffff', pat: x.pat | 0, fr: fr.has(pub) ? 1 : 0, nb: mods.nob[pub] ? 1 : 0, nc: mods.noc[pub] ? 1 : 0, ban: banLive(mods.bans[pub]) ? 1 : 0, dev: mods.devs[pub] ? 1 : 0 });
  const named = (pub, nm) => !!String(nm || '').trim() || !!mods.devs[pub];   // (the same players as the Add a friend list: only people with a name. Somebody who never picked one is not listed, unless they are on the dev team)
  for (const q of allConns()) {
    if (!q.pub || seen.has(q.pub) || !live(q)) continue;
    if (q !== a && !named(q.pub, q.name || (known.get(q.pub) || {}).name)) continue; seen.add(q.pub);
    const r = q.room, e = look(q.pub, q.name ? q : Object.assign({}, q, { name: (known.get(q.pub) || {}).name || '' }));
    e.w = r ? (r.priv ? 'priv' : 'pub') : 'menu'; if (r && r.priv && r.priv.hostPub !== q.pub) e.host = (known.get(r.priv.hostPub) || {}).name || '';
    e.since = q.since || now; e.role = q.role || ''; e.me = q === a ? 1 : 0; on.push(e);
  }
  const recent = [];
  for (const [k, v] of known) { if (seen.has(k) || !v.last || now - v.last > STALE_MS || !named(k, v.name) || !(v.played || mods.devs[k] || fr.has(k))) continue; const e = look(k, v); e.last = v.last; recent.push(e); }   // (the same as the Add a friend list: everyone with a name who really played in the last 30 days, and friends and devs. Not visitors who only opened the game, and nobody without a name)
  recent.sort((x, y) => y.last - x.last); if (recent.length > 300) recent.length = 300;
  const bans = [];
  for (const k in mods.bans) { const b = mods.bans[k]; if (!banLive(b)) continue; const e = look(k, known.get(k) || { name: b.name }); e.name = e.name || b.name || ''; e.until = b.until; e.at = b.at; e.ip = b.ip ? 1 : 0; bans.push(e); }
  bans.sort((x, y) => y.at - x.at);
  const devs = []; for (const k in mods.devs) { const d = mods.devs[k], kn = known.get(k) || {}, q = byPub.get(k), e = look(k, kn); e.name = (live(q) && q.name) || kn.name || d.name || ''; e.p = d.p; e.on = live(q) ? 1 : 0; e.last = kn.last; devs.push(e); }
  devs.sort((x, y) => (x.name || '').localeCompare(y.name || ''));
  const friends = [], onBy = new Map(on.map(e => [e.pub, e]));   // (v235: the dev's own friends, online or not)
  for (const k of fr) { if (k === a.pub) continue; const o = onBy.get(k); if (o) { friends.push(o); continue; } const kn = known.get(k) || {}; const e = look(k, kn); e.on = 0; e.last = kn.last || 0; friends.push(e); }
  friends.sort((x, y) => ((y.on !== 0) - (x.on !== 0)) || ((y.last || 0) - (x.last || 0)));
  /* (v278) All: everybody with a name the server has ever known, the ones seen last first (400 of them; alln says how many there are). With something typed (find): the 200 whose name or friend code has it */
  const all = [], fq = String(find || '').toLowerCase().replace(/^#/, '').trim().slice(0, 40); let alln = 0;
  for (const [k, v] of known) { if (!named(k, v.name)) continue; alln++; if (fq && !(String(v.name || '').toLowerCase().includes(fq) || String(codeFor(k)).toLowerCase().includes(fq))) continue; const e = look(k, v); e.last = v.last || 0; e.on = seen.has(k) ? 1 : 0; all.push(e); }
  all.sort((x, y) => (y.on - x.on) || (y.last - x.last)); if (all.length > (fq ? 200 : 400)) all.length = fq ? 200 : 400;
  const out = { t: 'admlist', on, recent, bans, devs, friends, all, alln, allq: fq, lock: mods.lock, lockAt: mods.lockAt };
  if (a.role === 'owner') out.snap = mods;   // (only owners keep a copy: it has network addresses in it)
  return out;
}
function staffTell(obj) { for (const q of allConns()) if (q.role) send(q, obj); }
function admMsg(p, m, ip) {
  const now = Date.now();
  if (m.t === 'adm') {   // the key, typed in the code box
    if (p.keyOk) { send(p, roleMsg(p)); return; }
    if (now - (p.admTry || 0) < 400) { send(p, { t: 'adm', st: 'slow', role: p.role || '', perms: p.perms || {}, try: 1 }); return; } p.admTry = now;   // (one try at a time; the real limit is per network)
    const st = admCheck(m.key, ip); if (st === 'ok') { if (!p.role) p.showDev = false; p.keyOk = true; console.log('dev tools: an owner signed in from', ip); }
    setRole(p); const r = roleMsg(p); r.try = 1; r.kst = st; send(p, r); return;
  }
  if (m.t === 'admupd') { if (p.role === 'owner') srvUpdate(p); return; }   /* (v314) Game version, Update the server (the key holder only) */
  if (m.t === 'admoff') { p.keyOk = false; setRole(p); send(p, roleMsg(p)); return; }   // (an owner forgot the key on that device: they are a dev if they are on the team, or nobody)
  if (m.t === 'admleave') { if (p.role === 'dev' && p.pub && mods.devs[p.pub]) { delete mods.devs[p.pub]; modsChanged(); saveMods(false); } setRole(p); send(p, roleMsg(p)); staffTell({ t: 'admchg' }); return; }   // (a dev leaves the team)
  if (m.t === 'admshow') {   // show the Dev badge to other players, or hide it (only ever shown while they really are an owner or a dev)
    p.showDev = m.on === 2 ? 2 : m.on ? 1 : 0; clearTimeout(p.dshT);
    if (now - (p.dshAt || 0) < 400) { p.dshT = setTimeout(() => { dvSync(p); send(p, { t: 'admsh', on: dvOf(p) }); }, 450); return; }   // (flipped again and again: settled once, a moment later)
    p.dshAt = now; dvSync(p); send(p, { t: 'admsh', on: dvOf(p) }); return;
  }
  if (!p.role) return;   // (everything else is only ever for owners and devs)
  const no = () => send(p, { t: 'admok', what: 'noperm' });
  if (m.t === 'admpend') {   /* (v309, later) what owners and devs changed that is still waiting to take effect: money set and codes turned off for players who are away (until they next play),
                                the public game's new mix of maps (from the next map), maps in line, maintenance set for later. x: call one off while it still waits */
    if (now - (p.pendAt || 0) < 150) return; p.pendAt = now; const nm = pub => { const k = known.get(pub); return (k && k.name) || codeFor(pub); };
    if (m.x && typeof m.x === 'object') { const x = m.x; let ch = false, rules = false;
      if (x.k === 'money' && can(p, 'm') && typeof x.pub === 'string' && mods.pend[x.pub]) { delete mods.pend[x.pub]; ch = true; }
      else if (x.k === 'unch' && (can(p, 'm') || can(p, 'b')) && typeof x.pub === 'string' && mods.unch[x.pub]) { delete mods.unch[x.pub]; ch = true; }
      else if (x.k === 'maint' && can(p, 'lock') && mods.maint && now < mods.maint.a) { mods.maint = null; ch = rules = true; }
      else if (x.k === 'mix' && p.role === 'owner' && mixPend && mixPend.slot === curSlot) { mods.pub = cleanPub(Object.assign({}, mods.pub, { mix: mixPend.was })); mixPend = null; ch = rules = true; }
      else if (x.k === 'q' && p.role === 'owner' && mods.pub && Array.isArray(mods.pub.q) && Number.isInteger(x.i) && x.i >= 0 && x.i < mods.pub.q.length) { mods.pub = cleanPub(Object.assign({}, mods.pub, { q: mods.pub.q.filter((v, i) => i !== x.i) })); ch = rules = true; }
      if (ch) { modsChanged(); saveMods(false); noteEv('a change waiting to take effect was called off'); } if (rules) { const ps = pubSetMsg(); for (const q of allConns()) send(q, ps); } }
    const l = [];
    if (can(p, 'm')) for (const pub in mods.pend) l.push({ k: 'money', pub, n: nm(pub), c: mods.pend[pub].c, g: mods.pend[pub].g });
    if (can(p, 'm') || can(p, 'b')) for (const pub in mods.unch) l.push({ k: 'unch', pub, n: nm(pub), w: Object.keys(mods.unch[pub]) });
    if (mods.maint && now < mods.maint.a) l.push({ k: 'maint', a: mods.maint.a, b: mods.maint.b });
    if (mixPend && mixPend.slot === curSlot) l.push({ k: 'mix' }); else mixPend = null;
    ((mods.pub && mods.pub.q) || []).forEach((sd, i) => l.push({ k: 'q', i, sd }));
    send(p, { t: 'admpend', l: l.slice(0, 200) }); return;
  }
  if (m.t === 'admsnap') {   // after a restart with nothing remembered: an owner's device hands back the bans, the dev team and the switches it last saw
    if (p.role !== 'owner' || !modsFresh || !m.snap || typeof m.snap !== 'object') return;
    mods = cleanMods(m.snap); try { achImport(); achxTell(); } catch (e) {} modsChanged(); saveMods(false);
    for (const q of allConns()) { const was = q.role; if (!was) q.showDev = false; setRole(q); if (q.role !== was) send(q, roleMsg(q)); }   // (the Dev badge starts off for anyone who just became staff)
    staffTell({ t: 'admchg', lock: mods.lock }); return;
  }
  if (m.t === 'admls') { if (now - (p.admLs || 0) < 600) return; p.admLs = now; send(p, admList(p, typeof m.q === 'string' ? m.q : '')); return; }
  if (m.t === 'admach') {   /* (v281) the owner's achievements: list (with the phrases, for the owner alone), put (a new one or a changed one), del, undo */
    if (p.role !== 'owner') return no(); if (now - (p.achAt || 0) < 60) return; p.achAt = now;
    const tell = what => send(p, { t: 'admach', list: mods.ach, undo: mods.achU.length, what: what || '', id: m._id || '', got: achxEarned() });
    if (m.op === 'list') return tell();
    const keep = () => { mods.achU.push(JSON.parse(JSON.stringify(mods.ach))); if (mods.achU.length > ACHX_UNDO) mods.achU.shift(); };
    if (m.op === 'put') { const a = m.a && typeof m.a === 'object' ? Object.assign({}, m.a) : null; if (!a) return tell('bad'); const isNew = !a.id;
      if (isNew) { if (mods.ach.length >= ACHX_MAX) return tell('full'); let n = Math.max(mods.achN | 0, 0) + 1; while (mods.ach.some(q => q.id === 'x' + n)) n++; a.id = 'x' + n; a.at = now; }
      else { const was = mods.ach.find(q => q.id === a.id); if (!was) return tell('gone'); a.at = was.at || now; if (!ACH_OLD && (a.k === 'do' || a.k === 'all') && was.k !== a.k) return tell('kind'); }
      if (!ACH_OLD && isNew && (a.k === 'do' || a.k === 'all')) return tell('kind');   /* (v289: new ones are for saying something or for what a player calls themselves. Ones made before, for doing something or earning others, stay and can still be renamed, turned off or deleted) */
      const q = cleanAchOne(a); if (!q) return tell('bad'); if (mods.ach.some(x => x.id !== q.id && x.nm.toLowerCase() === q.nm.toLowerCase())) return tell('name');
      keep(); if (isNew) { mods.achN = +q.id.slice(1); mods.ach.push(q); } else mods.ach = mods.ach.map(x => x.id === q.id ? q : x); m._id = q.id;
      noteEv(isNew ? 'an achievement was made in Dev tools' : 'an achievement was changed in Dev tools'); achxTell(); modsChanged(); saveMods(false); return tell('saved'); }
    if (m.op === 'del') { if (!mods.ach.some(q => q.id === m.id)) return tell('gone'); keep(); mods.ach = mods.ach.filter(q => q.id !== m.id); noteEv('an achievement was deleted in Dev tools'); achxTell(); modsChanged(); saveMods(false); return tell('deleted'); }
    if (m.op === 'undo') { if (!mods.achU.length) return tell('nothing'); mods.ach = cleanAchList(mods.achU.pop()); noteEv('a change to the achievements was undone'); achxTell(); modsChanged(); saveMods(false); return tell('undone'); }
    return tell('bad');
  }
  if (m.t === 'admpub') {   /* (v274) the public game's settings: the shroud, unlimited money, prices. (v278) and every other rule of the game. Whatever is not in the message stays as it is; reset: 1 puts every one of them back as the game came. Only an owner (the key holder) may */
    if (p.role !== 'owner') return no();
    if (now - (p.pubAt || 0) < 60) { setTimeout(() => { try { admMsg(p, m, ip); } catch (e) {} }, 70); return; } p.pubAt = now;   /* (v280: a device sends its changes together, 200 ms apart at most. v310: one that comes sooner is taken a moment later, never dropped) */
    /* (v284) a change to how the game works while people are playing it: the owner is asked first (admpubask, with how many are in the public game), and sends it again
       with sure: 1; the players then see "The game's rules were updated" for a moment (ch: 1 in the pubset). Putting a map in line or giving a map more time is not such a change.
       RULE_ASK=0 turns the question off (tests) */
    const light = !m.reset && !Object.keys(m).some(k => !['t', 'n', 'sure', 'extend', 'qadd', 'qdel', 'qclr'].includes(k));
    if (!light && !m.sure && process.env.RULE_ASK !== '0') { let n = 0; for (const r of rooms.values()) if (!r.priv) for (const q of r.players.values()) if (q !== p && !q.bot) n++; if (n > 0) { send(p, { t: 'admpubask', n, seq: Math.floor(+m.n) || 0 }); send(p, pubSetMsg()); return; } }
    const cur = mods.pub || cleanPub(), nx = m.reset ? {} : Object.assign({}, cur); if (!m.reset) for (const k of ['ns', 'ul', 'pr', 'off', 'on', 'nu', 'nc', 'npc', 'nmg', 'ncp', 'pmg', 'tod', 'hol', 'den', 'pm', 'jk', 'st', 'day', 'mix', 'lim', 'bday', 'len', 'zn', 'mon']) if (m[k] !== undefined) nx[k] = m[k];
    if (m.reset) { nx.ext = cur.ext; nx.cs = cur.cs; nx.run = cur.run; }   /* (the map being played stays what it is) */
    if (!m.reset && m.day !== undefined && !(m.imp && m.tod !== undefined)) nx.tod = 'live';   /* (v317: rules loaded from a file keep the time of day they had) */
    if (!m.reset && Number.isFinite(+m.extend)) { const x = Math.max(0, Math.min(1440, Math.floor(+m.extend))); if (!x) nx.ext = null; else { const base = nextAt(curSlot); nx.ext = [curSlot, Math.min(now + 86400000, base + x * 60000)]; } }   /* (more time for the map being played, at most a day from now; 0: back to its usual time) */
    if (!m.reset && m.qadd !== undefined) { const sd = Math.floor(+m.qadd); if (sd >= 0 && sd < maps.UEND && maps.uniqOf(sd) !== 3) nx.q = (cur.q || []).concat([sd]).slice(0, 20); }   /* (v283: not an all water map: there is none to play) */
    if (!m.reset && Number.isInteger(m.qdel)) nx.q = (cur.q || []).filter((x, i) => i !== m.qdel);
    if (!m.reset && m.qclr) nx.q = [];
    if (!m.reset && m.hol && typeof m.hol === 'object' && m.hol.my === undefined) nx.hol = Object.assign({}, m.hol, { my: (cur.hol && cur.hol.my) || [] });   /* (v280: the owner's own holidays stay unless the message says otherwise) */
    if (!m.reset && m.wel && typeof m.wel === 'object') { const w = Object.assign({}, cur.wel, m.wel), t0 = cleanText(cur.wel.ti, 40) + '|' + cleanText(cur.wel.tx, 400), t1 = cleanText(w.ti, 40) + '|' + cleanText(w.tx, 400); w.n = t0 !== t1 || m.wel.again ? (cur.wel.n | 0) + 1 : (cur.wel.n | 0); nx.wel = w; }   /* (new words, or "show it again": everybody sees it once more) */
    mods.pub = cleanPub(nx);
    if (m.reset || m.mix !== undefined) { const was = mixPend && mixPend.slot === curSlot ? mixPend.was : cur.mix; mixPend = JSON.stringify(was) === JSON.stringify(mods.pub.mix) ? null : { was, slot: curSlot }; }   /* (v309, later: a new mix of maps comes in with the next map: it waits, and can be called off until then) */
    { const q = mods.pub, e = q.ext && q.ext[0] === curSlot ? q.ext : null, lenCh = P.mapLenOf(cur.len) !== q.len, back = !m.reset && Number.isFinite(+m.extend) && !Math.floor(+m.extend); if (back || ((lenCh || m.reset) && !(e && !e[2]))) runFit(q, false); }   /* (v283: the map that is on ends by the rule: when the rule changes, or when time that was added is taken back. Time added by hand stays) */
    modsChanged(); saveMods(false); noteEv(m.reset ? 'the game\'s rules were all put back' : 'the game\'s rules were changed');
    const ps = pubSetMsg(), psCh = light ? ps : Object.assign({}, ps, { ch: 1 }); for (const q of allConns()) send(q, q === p ? ps : psCh);
    send(p, { t: 'admok', what: 'pub', n: Math.floor(+m.n) || 0 }); return;   /* (v280: which change this answers, so the device can say Saved) */
  }
  if (m.t === 'admmaint') {   /* (v282) close the game for maintenance: now or at a set time, for so many minutes (a day at most); off: 1 calls it off (or ends it early) */
    if (!can(p, 'lock')) return no();
    if (m.off) mods.maint = null; else { const mins = Math.max(1, Math.min(1440, Math.floor(+m.mins) || 0)), a = Math.max(now, Math.min(now + 30 * 86400000, Math.floor(+m.a) || now)); mods.maint = { a, b: a + mins * 60000 }; }
    modsChanged(); saveMods(false); noteEv(m.off ? 'maintenance was called off' : 'maintenance was set'); const ps = pubSetMsg(); for (const q of allConns()) send(q, ps);
    staffTell({ t: 'admchg', lock: mods.lock }); send(p, { t: 'admok', what: m.off ? 'maintoff' : 'maint' }); return;
  }
  if (m.t === 'admlock') {   // close the game to everyone but owners and devs, or open it again
    if (!can(p, 'lock')) return no();
    mods.lock = m.on ? 1 : 0; mods.lockAt = now; modsChanged(); saveMods(false);
    if (mods.lock) for (const q of allConns()) if (!q.admin && (live(q) || q.pub)) barOut(q, 'closed');
    staffTell({ t: 'admchg', lock: mods.lock }); send(p, { t: 'admok', what: mods.lock ? 'closed' : 'opened' }); return;
  }
  const pub = typeof m.pub === 'string' && PUB.test(m.pub) ? m.pub : ''; if (!pub) return;
  const q = byPub.get(pub), on = live(q), k = known.get(pub), qStaff = (on && q.role) || mods.devs[pub] ? (on && q.role === 'owner' ? 'owner' : 'dev') : '';
  if (m.t === 'admp') {   // one player: what there is to know, and their money from their own device
    const b = mods.bans[pub], who = on ? q.ip : lastIp.get(pub), net = can(p, 'ban') && on && q.ip && !privIp(q.ip) ? allConns().filter(x => x !== q && x.ip === q.ip && live(x)).length : 0;
    send(p, { t: 'admp', pub, on: on ? 1 : 0, role: qStaff, me: q === p ? 1 : 0, bf: bugFrz[pub] ? 1 : 0, name: (on ? q.name : k && k.name) || (b && b.name) || (mods.devs[pub] && mods.devs[pub].name) || '', last: k && k.last, first: k && k.first, nb: mods.nob[pub] ? 1 : 0, nc: mods.noc[pub] ? 1 : 0, ban: banLive(b) ? { until: b.until, ip: b.ip ? 1 : 0 } : null, net, ipOk: can(p, 'ban') && who && !privIp(who) ? 1 : 0, pend: can(p, 'm') ? mods.pend[pub] || null : null, dev: mods.devs[pub] ? { p: mods.devs[pub].p } : null, pk: perkOf(pub), mw: can(p, 'm') || can(p, 'b') ? walOf(pub) : null, unch: can(p, 'm') || can(p, 'b') ? mods.unch[pub] || null : null });   // (mw: their money as their device last said it)
    if (on && (can(p, 'm') || can(p, 'b')) && (q === p || !qStaff || (p.role === 'owner' && qStaff !== 'owner'))) { q.walAsk = { by: p.id, at: now }; send(q, { t: 'mwal' }); }
    return;
  }
  const posOk = q === p || !qStaff || (p.role === 'owner' && qStaff !== 'owner');   // good things (money, extras): for players, for yourself, and an owner for devs too. Never anything against an owner or a dev, and never anything against yourself
  if (m.t === 'admperk') {   // extras for good: unlimited coins and diamonds (k 'c', with the money power), no building limits (k 'b', with the building power)
    const k = m.k === 'c' ? 'c' : m.k === 'g' ? 'g' : ''; if (!k) return;   /* (v274: 'b', no building limits, is gone) */
    if (!can(p, k === 'c' ? 'm' : 'b')) return no();
    if (!posOk) { send(p, { t: 'admok', what: qStaff === 'owner' ? 'owner' : 'admin', pub }); return; }
    const e = Object.assign({}, mods.perk[pub]); if (m.on) e[k] = 1; else delete e[k];
    delete e.b; if (e.c || e.g) mods.perk[pub] = e; else delete mods.perk[pub];
    modsChanged(); saveMods(false);
    if (on) send(q, modOf(pub));
    send(p, { t: 'admok', what: 'pk' + k + (m.on ? '1' : '0'), pub }); return;
  }
  if (m.t === 'admset') {   // their money (or your own): set on their device now, or the next time they come in
    if (!can(p, 'm')) return no();
    if (!posOk) { send(p, { t: 'admok', what: qStaff === 'owner' ? 'owner' : 'admin', pub }); return; }
    const c = Math.max(0, Math.min(1e9, Math.floor(+m.c))), g = Math.max(0, Math.min(1e9, Math.floor(+m.g)));
    if (!Number.isFinite(c) || !Number.isFinite(g)) return;
    if (on) { q.walAsk = { by: p.id, at: now }; send(q, { t: 'mset', c, g, self: q === p ? 1 : 0 }); delete mods.pend[pub]; const kk = known.get(pub); if (kk) { kk.wc = c; kk.wg = g; kk.wAt = now; kk.wpre = null; if (kk.wch) kk.wch = kk.wch.split(',').filter(x => x !== 'mon').join(','); knownDirty = true; } }   // (their own amount: unlimited stays on if it was; a code that set their money is over)
    else mods.pend[pub] = { c, g };
    modsChanged(); send(p, { t: 'admok', what: on ? (q === p ? 'moneyme' : 'money') : 'moneylater', pub }); return;
  }
  if (m.t === 'admunch') {   // turn off a code a player has on (or one of your own): unlimited money (inf) or money a code set (mon), with the money power; no building limits (nc), with the building power
    const k = CHEATS.includes(m.k) ? m.k : ''; if (!k) return;
    if (!can(p, k === 'nc' ? 'b' : 'm')) return no();
    if (!posOk) { send(p, { t: 'admok', what: qStaff === 'owner' ? 'owner' : 'admin', pub }); return; }
    if (on) { q.walAsk = { by: p.id, at: now }; send(q, { t: 'unch', k, self: q === p ? 1 : 0 }); }
    else { mods.unch[pub] = Object.assign({}, mods.unch[pub], { [k]: 1 }); }
    { const kk = known.get(pub); if (kk && kk.wAt) {   // (what the page shows straight away: that code gone, as their device will soon say)
      const L = (kk.wch ? kk.wch.split(',') : kk.wi ? ['inf'] : []).filter(x => x !== k); kk.wch = L.join(','); if (k === 'inf') kk.wi = 0;
      if (k === 'mon' && kk.wpre) { kk.wc = Math.min(kk.wc | 0, kk.wpre[0]); kk.wg = Math.min(kk.wg | 0, kk.wpre[1]); kk.wpre = null; } knownDirty = true; } }
    modsChanged(); saveMods(false); send(p, { t: 'admok', what: 'unch' + k + (on ? '' : 'L'), pub }); return;
  }
  if (q === p) return;   // (nothing else on yourself: no booting, banning or limiting yourself)
  if (m.t === 'admdev') {   // owners only: put a player on the dev team with chosen powers, change them, or take them off
    if (p.role !== 'owner') return no();
    if (on && q.role === 'owner') { send(p, { t: 'admok', what: 'owner', pub }); return; }
    if (m.on) { mods.devs[pub] = { name: (on ? q.name : k && k.name) || '', p: cleanPerms(m.p), at: (mods.devs[pub] && mods.devs[pub].at) || now }; delete mods.nob[pub]; delete mods.noc[pub]; delete mods.bans[pub]; }   // (a dev is never also restricted or banned)
    else delete mods.devs[pub];
    modsChanged(); saveMods(false);
    if (on) { const was = q.role; if (!was) q.showDev = false; setRole(q); send(q, roleMsg(q)); if (q.role && !was) send(q, modOf(pub)); }   // (a new dev's badge starts off: they choose to show it)
    staffTell({ t: 'admchg' }); send(p, { t: 'admok', what: m.on ? 'dev1' : 'dev0', pub }); return;
  }
  if (qStaff) { send(p, { t: 'admok', what: qStaff === 'owner' ? 'owner' : 'admin', pub }); return; }   // (an owner or a dev: nobody can change anything about them)
  if (m.t === 'admflag') {   // b: may build. c: may use codes
    if (!can(p, 'b')) return no();
    const key = m.k === 'b' ? 'nob' : m.k === 'c' ? 'noc' : ''; if (!key) return;
    if (m.on) delete mods[key][pub]; else mods[key][pub] = 1; modsChanged();
    if (on) send(q, modOf(pub));
    send(p, { t: 'admok', what: key + (m.on ? '1' : '0'), pub }); return;
  }
  if (m.t === 'admboot') { if (!can(p, 'boot')) return no(); if (!on) return; barOut(q, 'boot'); send(p, { t: 'admok', what: 'boot', pub }); return; }
  if (m.t === 'admban') {
    if (!can(p, 'ban')) return no();
    const h = BAN_HOURS.includes(+m.h) ? +m.h : 24, until = h < 0 ? -1 : now + h * 3600000;
    const ipNow = on ? q.ip : lastIp.get(pub), b = { until, at: now, name: (on ? q.name : k && k.name) || '' };
    if (m.ip && ipNow && !privIp(ipNow)) b.ip = ipNow;
    mods.bans[pub] = b; modsChanged(); saveMods(false);
    if (on) barOut(q, 'ban', until);
    if (b.ip) for (const x of allConns()) if (x !== q && !x.admin && x.ip === b.ip && live(x)) barOut(x, 'ban', until);   // (the same network: everyone on it is out until the ban is over)
    send(p, { t: 'admok', what: 'ban', pub }); return;
  }
  if (m.t === 'admunban') { if (!can(p, 'ban')) return no(); if (mods.bans[pub]) { delete mods.bans[pub]; modsChanged(); saveMods(false); } send(p, { t: 'admok', what: 'unban', pub }); return; }
}
const cleanCh = a => Array.isArray(a) ? CHEATS.filter(k => a.includes(k)) : null;   // (which codes are on, as a device says)
const cleanPre = a => Array.isArray(a) && a.length === 2 && a.every(v => Number.isFinite(+v) && +v >= 0) ? a.map(v => Math.min(1e9, Math.floor(+v))) : null;
function walNote(p, c, g, inf, ch, pre) {   // what a player's device last said about its public-world money and the codes it has on: shown on their page in dev tools, even when they are away. (Only what their own device says: the money lives there)
  const k = p.pub && known.get(p.pub); if (!k) return;
  const n = v => Math.max(0, Math.min(1e9, Math.floor(+v) || 0)); k.wc = n(c); k.wg = n(g); k.wi = inf ? 1 : 0; k.wAt = Date.now(); knownDirty = true;
  const L = cleanCh(ch); if (L) { k.wch = L.join(','); k.wpre = L.includes('mon') ? cleanPre(pre) : null; } else { k.wch = inf ? 'inf' : ''; k.wpre = null; }   // (an older device only says whether money is unlimited)
}
const walOf = pub => { const k = pub && known.get(pub); return k && k.wAt ? { c: k.wc | 0, g: k.wg | 0, inf: k.wi ? 1 : 0, at: k.wAt, ch: k.wch ? k.wch.split(',').filter(x => CHEATS.includes(x)) : (k.wi ? ['inf'] : []), pre: k.wpre || null } : null; };
function walBack(p, m) {   // a player's device answering with its money: kept, and passed on to the dev who just asked
  walNote(p, m.c, m.g, m.inf, m.ch, m.pre);
  const a = p.walAsk; if (!a || Date.now() - a.at > 8000) return; p.walAsk = null;
  const to = allConns().find(x => x.id === a.by); if (!to || !to.role) return;
  const n = v => Math.max(0, Math.min(1e9, Math.floor(+v) || 0));
  const w = walOf(p.pub); send(to, { t: 'admw', pub: p.pub, c: n(m.c), g: n(m.g), inf: m.inf ? 1 : 0, pk: perkOf(p.pub).c, ch: w ? w.ch : [], pre: w ? w.pre : null });
}

const ipCount = new Map();
const MAX_CONN = parseInt(process.env.MAX_CONN, 10) || Math.max(300, MAX_TOTAL * 4);   // (every connection at once, players and main menus together: past this, nobody new until some go. Far above what the game ever needs)
let findBudget = { n: 0, at: 0 };   // (searches for players, for the whole server: each one looks through everybody)
wss.on('connection', (ws, req) => {
  if (TEST_LAG > 0) { const snd = ws.send.bind(ws); ws.send = (...a) => setTimeout(() => { try { if (ws.readyState === 1) snd(...a); } catch (e) {} }, TEST_LAG); }   // (tests only: and everything back to it that late too)
  { const on0 = ws.on.bind(ws); ws.on = (ev, fn) => on0(ev, ev === 'message' ? msgTimed(fn, ws) : fn); }   // (v257: every message's time is counted, by kind)
  if (movedTo) { ws.on('error', () => {}); tellMoved(ws); return; }   // (this server has moved: the game goes to the new one, and remembers it)
  const ip = ipOf(req);
  const c = (ipCount.get(ip) || 0) + 1;
  if (c > MAX_PER_IP || wss.clients.size > MAX_CONN) { ws.close(1013, 'busy'); return; }
  ipCount.set(ip, c);
  { const os = ws.send.bind(ws); ws.send = (d, o, cb) => { useOut((d && (d.length !== undefined ? (typeof d === 'string' ? Buffer.byteLength(d) : d.length) : 0)) + 8); return os(d, o, cb); }; }   // (every byte sent out counts toward the month's data)

  const p = { id: nextId++, ws, ip, since: Date.now(), admin: false, name: '', color: '#ff4d4d', color2: '#ffffff', pat: 0, x: 0, y: 0, vx: 0, vy: 0, st: 0, dead: 0, has: false, moved: false, vis: new Set(), room: null, fin: -1, msgs: 0, pub: '', lastReq: 0, lastFind: 0, lastEmo: 0, rtt: 0, pingAt: 0, pn: 0, press: 0 };
  try { ws._socket.setNoDelay(true); } catch (e) {}
  ws._p = p;   // (so the admin can find every connection)
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; if (p.pingAt) { const r = Math.min(1500, Date.now() - p.pingAt + 2 * TEST_LAG);   /* (TEST_LAG: tests only, the ping itself is not held back) */ p.rtt = p.rtt ? p.rtt * 0.7 + r * 0.3 : r; p.pingAt = 0; } });
  const rate = setInterval(() => { if (p.msgs + (p.pmsgs | 0) > 1500 || p.bytes > 8e6) { DROPS.flood++; try { ws.terminate(); } catch (e) {} } p.msgs = 0; p.pmsgs = 0; p.bytes = 0; if (p.room && !p.pingAt && ++p.pn % 2 === 0) { p.pingAt = Date.now(); try { ws.ping(); } catch (e) {} } else if (p.pingAt && Date.now() - p.pingAt > 3000) p.pingAt = 0; }, 1000);   // (how long a message takes there and back, so what they push is pushed where they really are)

  const wsOnMsg = TEST_LAG > 0 ? fn => { p.reMsg = fn; ws.on('message', (a, b) => setTimeout(() => fn(a, b), TEST_LAG)); } : fn => { p.reMsg = fn; ws.on('message', fn); };   /* (v263: p.reMsg: a message handled again a moment later, see mapWait) */   // (tests only: TEST_LAG holds back every message from a device that long, like a far-away player)
  wsOnMsg((raw, isBinary) => {
    useIn((raw && raw.length || 0) + 8);
    if (p.twin && !(p.twinAt && Date.now() - p.twinAt < AC_FLUSH && !isBinary && raw && raw.length < 70000 && /^\{"t":"ac(p|flush)"/.test(raw.toString('utf8', 0, 20)))) return;   /* (v273: this profile has moved to a newer connection: nothing more is taken from this one. v306: but what another device of it changed in its last moments, for a few seconds) */
    p.lastMsg = Date.now(); p.bytes = (p.bytes || 0) + (raw && raw.length || 0);
    if ((isBinary ? ++p.pmsgs > 600 : ++p.msgs > 200) || p.bytes > 6e6) return;      // simple flood protection (positions alone can be 60 a second; a whole world sent back after a restart is a few MB). Far past that, the connection is closed
    /* (v308: positions are counted apart from everything else, and may come in far more: after a stall on a bad connection a few seconds of them arrive at once, and
       before, those used up the second's 200 and what came with them was dropped unseen: an elevator's button pressed, a coin taken, a gate's button) */
    if (isBinary) {                                   // a position update: [0x70][slot u16][x/2 u16][y u16 (65535 = dead)][vx/5 i8][vy/20 i8][time u15 | grounded<<15]
      if (!p.room || (raw.length < 11 || raw.length > 14) || raw[0] !== 0x70 || raw.readUInt16LE(1) !== (rslot(p.room) & 0xFFFF)) return;
      const hb = raw.length >= 14 ? raw[13] : 0, x = (raw.readUInt16LE(3) + (hb & 15) * 65536) * 2 - P.POFF,   /* (v263/v264: a 14th byte, the high bits of x (low half) and of y (high half) on a very big map) */ yr = raw.readUInt16LE(5), d = !(hb >> 4) && yr === 65535 ? 1 : 0;   // (shifted: see P.POFF)
      const y = d ? p.y : ((hb >> 4) ? yr + (hb >> 4) * 65536 : Math.min(65533, yr)) - P.POFF, vx = raw.readInt8(7) * 5, vy = raw.readInt8(8) * 20, st = raw.readUInt16LE(9);
      if (p.moved && p.has && !p.dead && !d && p.st !== st) { const h = p.hist || (p.hist = []); if (h.length < 16) h.push([p.x, p.y, p.vx, p.vy, p.st]); }   // (several updates came in at once, after a hiccup on their connection: the ones in between are passed on too, so everyone still sees the whole path of a jump)
      if (p.x !== x || p.y !== y || p.dead !== d || p.vx !== vx || p.vy !== vy || p.st !== st || !p.has) p.moved = true;
      if (p.has && !d && !p.dead && !(p.st & 0x8000) && (st & 0x8000) && p.vy >= 300) p.mgLand = true;   // (v238: they have just come down from a jump, for target practice)
      p.x = x; p.y = y; p.posAt = Date.now(); p.dead = d; p.vx = d ? 0 : vx; p.vy = d ? 0 : vy; p.st = st; p.has = true; if (p.pub && !p.playedMark) { if (!p.firstPos) p.firstPos = Date.now(); else if (Date.now() - p.firstPos > 1500) { p.playedMark = true; const k = known.get(p.pub); if (k && !k.played) { k.played = 1; linksDirty = true; } } }   // (in the game for a moment or two: from now on they can always be found and invited)
      { const now = Date.now(), c15 = st & 0x7FFF; p.cU = p.cU === undefined ? c15 : p.cU + ((c15 - (p.cU & 0x7FFF)) & 0x7FFF); const off = now - p.cU; if (p.cOff === undefined || off < p.cOff || off > p.cOff + 2000) p.cOff = off; else p.cOff += 0.05; p.tPos = Math.min(now, p.cU + p.cOff); }
      warpCheck(p, x, y, d);   // (when this was true on their device, on this clock: an update held up on the way is carried on further, so their point never lurches back when updates come bunched)
      p.press = !d && raw.length >= 12 && (raw[11] & 1) ? 1 : 0; p.pv = !d && raw.length >= 12 && (raw[11] & 2) ? 1 : 0; p.rvx = d ? 0 : raw.length >= 13 ? raw.readInt8(12) * 5 : p.pv ? 0 : vx;   // (rvx: how fast they really move, which is what everybody else is shown)   // (pv: the speed is how hard they push against something that holds them, not how fast they move)
      return;
    }
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t.slice(0, 3) === 'adm') { admMsg(p, m, ip); return; }   // (the game admin: see above)
    if (m.t === 'mwal') { walBack(p, m); return; }

    if (m.t === 'hello') {
      if (p.room) return;
      { const now = Date.now(); p.hiT = (p.hiT || []).filter(t => now - t < 10000); if (p.hiT.length >= 10) return; p.hiT.push(now); }   // (a page says hello when it connects and each time it goes into a game: never ten times in ten seconds)
      // everybody must run exactly the same game (same physics): an out-of-date page is told to update and is not let in
      const cb = typeof m.b === 'string' ? m.b.slice(0, 20) : '';
      p.tc = m.tc === 1 ? 1 : m.tc === 0 ? 0 : -1;   /* (v267: a touch device or a computer, for the history's counts: nothing else about the device) */
      if (BUILD_CHECK && cb !== BUILD && cb.charAt(0) !== '_') { send(p, { t: 'update', build: BUILD }); setTimeout(() => { try { ws.close(4001, 'update'); } catch (e) {} }, 400); return; }
      const capped = !m.lobby && siteFull(p);   // (everybody who can play at once is playing: they wait on the main menu, still connected, and get in as soon as somebody leaves)
      const lobby = m.lobby || capped ? 1 : 0, wasOn = p.lobby;   // lobby: the player is only on the main menu. Connected for friends, but not in any world and nobody sees them
      p.color = cleanColor(m.color, '#ff4d4d'); p.color2 = cleanColor(m.color2, '#ffffff'); p.pat = cleanPat(m.pat);
      if (typeof m.dev === 'string' && DEV.test(m.dev)) { p.pub = pubOf(m.dev); p.otag = P.hash32('o:' + m.dev) & 0xffffff; p.dev = m.dev; }
      /* (v306) an account on as many devices as its player likes (each install has a seat of its own, all kept in all). Only one is online at a time (the twin rule
         below). A device that was signed out from another one (Sign out other devices: its seat is in old) starts a new account. (v274 let an account be on one
         device only: the install that claimed it last, and the one before was signed out) */
      p.seat = typeof m.seat === 'string' && SEAT.test(m.seat) ? m.seat : '';
      if (p.pub && p.seat && !(TEST_HOOKS && m.side)) { const o0 = byPub.get(p.pub);
        if (m.ar && o0 && o0 !== p && !o0.twin && o0.seat && o0.seat !== p.seat && live(o0) && o0.ws && o0.ws.readyState === 1) {   /* (v306) a device that started again by itself (it had just taken in what its account had) never takes the account from another device of it that came on meanwhile: it is the one that stops */
          p.twin = true; p.twinAt = 0; send(p, { t: 'twin', other: 1 }); setTimeout(() => { try { p.ws.close(4004, 'twin'); } catch (e) {} }, 250); return; }
        let st = seats.get(p.pub);
        if (!st) { seats.set(p.pub, st = { cur: p.seat, old: [], all: [p.seat] }); rcDirty = true; }
        else if (st.old.includes(p.seat)) { send(p, { t: 'out', why: 'taken' }); p.pub = ''; p.dev = ''; p.seat = ''; p.otag = 0; return; }   // (signed out from another device of this account: it starts a new one)
        else { if (!st.all) st.all = [st.cur]; if (!st.all.includes(p.seat)) { st.all.push(p.seat); if (st.all.length > 200) st.all.shift(); rcDirty = true; } if (st.cur !== p.seat) { st.cur = p.seat; rcDirty = true; } } }
      /* (v273) one profile plays in one place at a time. The same profile arriving on another connection (a backup loaded on a second device, a second tab) is the same
         person: the older connection is told and leaves at once, before anything else happens, so they are never in the game twice. (A device that only lost its
         connection and came back is the same thing: its old, dead connection goes.) */
      if (p.pub && !(TEST_HOOKS && m.side)) {   /* (m.side: tests only, a helper connection speaking for a page that is open) */ const old = byPub.get(p.pub); if (old && old !== p && !old.twin) { const other = !!(old.seat && p.seat && old.seat !== p.seat); old.twin = true; old.twinAt = Date.now(); try { send(old, { t: 'twin', other: other ? 1 : 0 }); } catch (x) {} try { leave(old); } catch (x) { errLog('twin', x); } if (byPub.get(p.pub) === old) byPub.delete(p.pub);
          if (other) { acctRelease(p.pub); acctHold.set(p.pub, { until: Date.now() + AC_FLUSH, wait: [] }); }   /* (one still waiting for an earlier device is let go first: it has just been sent away itself) */   /* (v306: another device of this account: what it changed in its last moments comes in before this one is told what it has) */
          setTimeout(() => { try { old.ws.close(4004, 'twin'); } catch (e) {} }, other ? AC_FLUSH : 250); } }   // (otag: whose base is whose, the same number the player's device works out)
      if (!p.keyOk && !p.akDone && typeof m.ak === 'string' && m.ak) { p.akDone = true; p.admSt = admCheck(m.ak, ip); p.keyOk = p.admSt === 'ok'; }   // (an owner's device sends its key with hello: it is let in even when the game is closed)
      p.showDev = m.dsh === 2 ? 2 : m.dsh ? 1 : 0; setRole(p); if (p.role || m.dv) p.admTell = true;   // (an owner or a dev; m.dv: this device thinks it is one, and must hear if that changed)
      if (p.pub) { lastIp.delete(p.pub); lastIp.set(p.pub, ip); if (lastIp.size > 20000) lastIp.delete(lastIp.keys().next().value); }
      if (!p.admin) {
        const ban = banOf(p.pub, ip); if (ban) { barOut(p, 'ban', ban.until); return; }   // banned: told until when, and not let in
        if (Number.isFinite(m.cp) && m.cp !== P.COMPAT) { send(p, { t: 'barred', why: 'ver', v: GAME_V, cp: P.COMPAT }); setTimeout(() => { try { p.ws.close(4003, 'ver'); } catch (e) {} }, 300); return; }   /* (v314) a game this server cannot play with (P.COMPAT differs: physics or messages changed): kept out until both are the same version. Owners and devs go in anyway. A page from before v314 says nothing: if this server is newer, it updates itself on the welcome */
        if (mods.lock || maintOn()) { barOut(p, 'closed', !mods.lock && maintOn() ? mods.maint.b : 0); return; }   // the game is closed to everyone for now
      }
      let fr = null, room = null, priv = null;
      if (!lobby && m.host && typeof m.host === 'object') {   // open a world of your own for friends: your solo level and what you built on it
        if (!p.pub) { send(p, { t: 'jno', why: 'nodev' }); return; }
        const key = privKey(p.pub), lv = maps.seedClamp(m.host.m | 0); genAhead(lv);   // (v263: its map, made on the side while what they built comes in)
        const hr0 = rooms.get(key);
        if (hr0 && hr0.priv && hr0.priv.away && hr0.priv.hostPub === p.pub) { hr0.priv.owner = p.id; hr0.priv.away = 0; hr0.priv.back = 1; hr0.botsOn = false;   /* (v269: no bots anywhere any more) */ hr0.mk = Math.max(0, Math.min(2000100, m.host.mk | 0)); hr0.fill = fillOf(m.host.fill); hr0.noCheats = !!m.host.nc; hr0.unl = !!m.host.ul; hr0.mgb = !!m.host.mb; hr0.hf = !!m.host.hf; hr0.sh = m.host.sh !== 0; hr0.dy = dyOf(m.host.dy); hr0.mo = moOf(m.host.mo); hr0.jk = jkOf(m.host.jk); if (Number.isFinite(+m.host.jks) && (+m.host.jks >>> 0) !== (hr0.jks >>> 0)) { hr0.jks = +m.host.jks >>> 0; hr0.jdr = null; } room = hr0; p.room = room; fr = { full: [] }; broadcast(room, { t: 'hostback', name: p.name }); }   // the host is back after their connection dropped: their world was kept open for everyone in it
        else if (hr0) { send(p, { t: 'jno', why: 'busy' }); return; }
        else {
        if (privFull()) { send(p, { t: 'jno', why: 'load' }); return; }   // (too many private games for this server to run well: the public world and offline games are still there)
        const props = [], gates = [], misc = [], cps = [], dels = [];   // (what the host built arrives right after, in small pieces)
        if (m.host.fr && p.pub) { try { privTaken.delete(privKey(p.pub)); } catch (x) {} }   /* (v272: the host restarted the map: what was taken in the game before is forgotten) */
        room = { id: key, players: new Map(), finishers: [], fk: Math.max(0, Math.min(3, m.host.fk | 0)), gk: Math.max(0, Math.min(maps.GK_MAX, m.host.gk | 0)), botsOn: false, mk: Math.max(0, Math.min(1000000 + maps.SEEDS, m.host.mk | 0)), fill: fillOf(m.host.fill), noCheats: !!m.host.nc, unl: !!m.host.ul, mgb: !!m.host.mb, hf: !!m.host.hf, sh: m.host.sh !== 0, dy: dyOf(m.host.dy), mo: moOf(m.host.mo), jk: jkOf(m.host.jk), jks: (+m.host.jks >>> 0) || 0, priv: { hostTag: p.otag >>> 0, at: Date.now(), owner: p.id, hostPub: p.pub, slot: PRIV_BASE + maps.seedClamp(lv), idx: maps.seedClamp(lv), props, cps, gates, misc, dels, invited: new Set(), keep: new Set(), once: new Set() } };
        rooms.set(key, room); p.room = room; fr = { full: [] }; room.taken = privTakenGet(room);   // (coins taken here a moment ago, before the world closed, are still taken)
        }
      } else if (!lobby && typeof m.join === 'string' && PUB.test(m.join)) {   // go to a friend's world
        const hr = rooms.get(privKey(m.join));
        if (!hr || !hr.priv) { send(p, { t: 'jno', why: 'gone' }); return; }
        if (!p.pub || !hr.priv.invited.has(p.pub)) { send(p, { t: 'jno', why: 'nope' }); return; }   // (v234: only with an invitation: asking to join and being let in gives one. Being friends is not enough)
        if (hr.players.size >= PRIV_MAX) { send(p, { t: 'jno', why: 'full' }); return; }
        room = hr; p.room = room; fr = { full: [] };
      } else if (!lobby && Number.isInteger(m.pw) && m.pw > 0 && rooms.get(m.pw) && !rooms.get(m.pw).priv && rooms.get(m.pw).players.size < MAX_PLAYERS) {   // a friend's public world, picked from their profile (if it is full, the usual world instead)
        room = rooms.get(m.pw); p.room = room; fr = { full: [] };
      } else if (!lobby) { fr = findRoom(); room = fr.room; p.room = room; }
      p.lobby = lobby;
      if (capped) send(p, { t: 'cap', n: online, max: MAX_TOTAL });
      let nm = cleanName(m.name);
      if (!nm && !lobby) nm = (p.pub && known.get(p.pub) && known.get(p.pub).name) || randomName();   // everybody has a name once they play
      if (!nm && lobby) nm = (p.pub && known.get(p.pub) && known.get(p.pub).name) || '';          // (a brand-new visitor on the menu has not picked one yet: that first pick stays free)
      const nameLeft = setName(p, nm); nameAchCheck(p);
      noChatSet(p, !!m.nochat); seeSet(p, m);
      if (p.pub) send(p, ageMsg(p.pub));   /* (v283: what the server has as their birth date, and what follows from it. Their device goes by this) */
      if (p.pub) { if (Array.isArray(m.ach)) achAdd(p.pub, m.ach.slice(0, ACH_MAX), false); send(p, { t: 'achall', ids: (known.get(p.pub) || {}).ach || [], chat: chatAchInfo() }); }
      if (p.pub) { const k = known.get(p.pub); k.color = p.color; k.color2 = p.color2; k.pat = p.pat | 0; k.last = Date.now(); if (m.beat != null) k.beat = Math.max(0, Math.min(999, m.beat | 0)); if (cleanBs(m.bs)) k.bs = cleanBs(m.bs); knownDirty = true; if (Array.isArray(m.w) && m.w.length >= 3 && m.w.length <= 6) { const w = m.w, ch = w.length === 6 ? [w[2] ? 'inf' : '', w[3] ? 'nc' : '', w[4] >= 0 ? 'mon' : ''] : null; walNote(p, w[0], w[1], w[2], ch, w.length === 6 && w[4] >= 0 ? [w[4], w[5]] : null); } }   // (w: their public-world money, as their device has it)
      if (room) {
        ocTouch(room, p);
        room.players.set(p.id, p);
        const myFin = p.pub && room.finPub && room.finPub.get(p.pub);   // (finished this round already, then left and came back: the crown and the place are still theirs)
        if (myFin && !room.priv) { p.fin = rslot(room); room.finishers[myFin - 1] = p.id; }
        online++; statsDirty = true; noteEv('players arriving');
        if (online > peak) { peak = online; peakDirty = true; }
        if (online > usage.pkPl) { usage.pkPl = online; usage.pkPlAt = Date.now(); }
        send(p, pubSetMsg());   /* (v319: the game's rules first, before the map's welcome and all it brings: the time of day hangs on them, and a device's copy can be out of date) */
        send(p, {
          t: 'welcome', v: GAME_V, cp: P.COMPAT, gf: !room.priv && p.pub && room.gf && room.gf.get(p.pub) || [], elv: room.world && room.world.elv ? room.world.elv.filter(e => e.s0 && !e.gone).map(e => [e.uid, ...P.elvRun(e)]) : [], taken: takenList(room), jdr: jdrSnap(room, Date.now()), jks: jackSeedOf(room), id: p.id, room: room.id, mine: myFin && !room.priv ? myFin : 0, n: room.players.size, max: MAX_PLAYERS, full: fr.full, fresh: roomFresh(room) ? 1 : 0,
          name: p.name, code: p.pub ? codeFor(p.pub) : '', nameLeft, slot: rslot(room), sd: seedOfSlot(rslot(room)), fk: room.fk | 0, gk: room.gk | 0, next: room.priv ? Date.now() + 3e11 : nextAt(curSlot), now: Date.now(), online, peak, mg: room.world && room.mg ? P.mgSnap(room.mg, Date.now()) : undefined,
          build: room.priv ? undefined : bstate(room), priv: room.priv ? { back: room.priv.owner === p.id && room.priv.back ? 1 : 0, host: room.priv.owner === p.id ? 1 : 0, idx: room.priv.idx, props: room.priv.props, cps: room.priv.cps, gates: room.priv.gates, misc: room.priv.misc, dels: room.priv.dels, oc: room.priv.oc || undefined, ow: owBook(room.priv), hostName: (byPub.get(room.priv.hostPub) || {}).name || '', hostPub: room.priv.hostPub, nc: room.noCheats ? 1 : 0, ul: room.unl ? 1 : 0, mb: room.mgb ? 1 : 0, mk: room.mk | 0, sh: room.sh === false ? 0 : 1, mo: room.priv && room.mo !== null && room.mo !== undefined ? room.mo : undefined, dy: room.dy || undefined, jk: room.jk, jks: room.jks >>> 0, pur: (room.pp && p.pub && room.pp.get(p.pub)) || undefined /* (v272: what this player had when the map was saved) */ } : undefined,
          players: [...room.players.values()].filter(o => o !== p).map(o => ({ id: o.id, pub: o.pub, ot: o.otag || 0, code: o.pub ? codeFor(o.pub) : '', name: o.name, color: o.color, color2: o.color2, pat: o.pat, dv: dvOf(o), crown: o.fin === rslot(room) ? Math.max(1, room.finishers.indexOf(o.id) + 1) : 0 }))   // (crown: what place they finished in)
        });
        p.dver = null; if (room.world) { send(p, doorPacket(room)); plankSend(room, room.world.see, p); }
        if (room.bots && room.bots.length) send(p, { t: 'bj', b: room.bots.map(botInfo) });
        if (room.botTl && room.botTl.size) for (const q of room.botTl.values()) send(p, { t: 'pobj', g: q, bot: 1, bulk: 1 });
        broadcast(room, { t: 'join', id: p.id, pub: p.pub, ot: p.otag || 0, code: p.pub ? codeFor(p.pub) : '', name: p.name, color: p.color, color2: p.color2, pat: p.pat, dv: dvOf(p), n: room.players.size, crown: myFin && !room.priv ? myFin : 0 }, p);
      } else {
        send(p, { t: 'welcome', lobby: 1, v: GAME_V, cp: P.COMPAT, id: p.id, name: p.name, code: p.pub ? codeFor(p.pub) : '', nameLeft, slot: curSlot, next: nextAt(curSlot), now: Date.now(), online, peak });
      }
      send(p, pubSetMsg());   /* (v274: the public game's settings, to every device) */
      if (p.admTell || p.admSt) { const r = roleMsg(p); if (p.admSt) r.kst = p.admSt; send(p, r); p.admTell = false; p.admSt = ''; }   // (owner, dev or nobody, and whether the key this device keeps still works)
      if (p.pub) {
        { const old = byPub.get(p.pub); if (old && old !== p && Date.now() - (old.lastMsg || 0) > 5000) { try { old.ws.terminate(); } catch (e) {} } }   // (the same player's old connection that went quiet, from a phone that slept or a network that changed: it goes at once, so no frozen copy of them stands about in the world)
        byPub.set(p.pub, p);
        const mine = new Set(Array.isArray(m.claims) ? m.claims.filter(v => typeof v === 'string' && PUB.test(v) && v !== p.pub).slice(0, MAX_LINKS) : []);
        { const was = claimsOf.get(p.pub); if (!was || was.size !== mine.size || [...mine].some(v => !was.has(v))) linksDirty = true; } claimsOf.set(p.pub, mine);
        const g = gone.get(p.pub), removed = [];
        if (g && g.size) { for (const v of g) { removed.push(v); const ls = links.get(p.pub); if (ls) ls.delete(v); } gone.delete(p.pub); linksDirty = true; }
        for (const v of mine) {   // rebuild a link if both sides still remember it (e.g. after the server restarted)
          if (removed.includes(v)) continue;
          const cv = claimsOf.get(v);
          if (cv && cv.has(p.pub) && !blocked(p.pub, v) && linkSet(p.pub).size < MAX_LINKS && linkSet(v).size < MAX_LINKS) addLink(p.pub, v);
        }
        if (removed.length) send(p, { t: 'unl', gone: removed });
        sendLinks(p); try { bugTellFixed(p); } catch (e) {}   // (v234: a report of theirs was fixed, and the dev chose to tell them)
        rooms.forEach(r => { if (r.priv && (r.priv.keep.has(p.pub) || r.priv.once.has(p.pub)) && r !== p.room) { r.priv.once.delete(p.pub); send(p, { t: 'inv', pub: r.priv.hostPub, name: (byPub.get(r.priv.hostPub) || {}).name || '', idx: r.priv.idx }); } });   // an invite that came while you were away (one that was sent as 'ask once' is only shown the first time)
        { const hid = !shareOf(p.pub).on; for (const b of linkSet(p.pub)) { const q = byPub.get(b); if (live(q)) { sendLinks(q); if (!wasOn && !hid) send(q, { t: 'lon', pub: p.pub, name: p.name }); } if (!wasOn && p.name && !hid) pushTo(b, 'f', [p.name + ' is online', 'Jump in and play together'], 'on-' + p.pub, p.pub); } }   // (somebody who keeps their online status to themselves comes and goes quietly)
        sendMe(p);
        { const nl = news.get(p.pub); if (nl && nl.length) send(p, { t: 'tres', list: nl.map(x => { const pi = peerInfo(x.p); return { pub: x.p, code: pi.code, name: pi.name, ok: x.ok, t: x.t }; }) }); }   // answers to your requests that came while you were away
        { const out = []; pend.forEach((v, k) => { if (k.slice(0, 16) === p.pub) { const to = k.slice(17), pi = peerInfo(to); out.push({ pub: to, code: pi.code, name: pi.name, t: v.t }); } }); send(p, { t: 'tout', list: out }); }   // requests you sent that nobody has answered yet
        sendShares(p);   // (maps friends shared with you while you were away)
        sendDmBox(p); sendGifts(p);
        send(p, modOf(p.pub));   // (what an admin allows this player: building, codes)
        if (mods.pend[p.pub]) { const v = mods.pend[p.pub]; delete mods.pend[p.pub]; modsChanged(); send(p, { t: 'mset', c: v.c, g: v.g }); }   // (money an admin set while they were away)
        if (mods.unch[p.pub]) { const v = mods.unch[p.pub]; delete mods.unch[p.pub]; modsChanged(); for (const k of CHEATS) if (v[k]) send(p, { t: 'unch', k }); }   // (codes an admin turned off while they were away)
        pend.forEach((v, k) => {   // friend requests that arrived while you were away
          if (k.slice(17) !== p.pub) return;
          if (Date.now() - v.t > REQ_TTL) { pend.delete(k); return; }
          const from = k.slice(0, 16), pi = peerInfo(from);
          send(p, { t: 'treq', pub: from, code: pi.code, name: pi.name, color: pi.color, color2: pi.color2, pat: pi.pat });
        });
      }
      return;
    }
    if (!p.room && !p.lobby && !p.twin) return;   /* (v306: a connection sent away by another device of its account is in no world, but its last acp and acflush still count: see above) */
    if (m.bq !== undefined && BQ_T[m.t]) {   /* (v302) a numbered build, dig or delete: answered as soon as it is here, and taken only once (a device sends one again when the answer did not come) */
      if (typeof m.bq !== 'string' || m.bq.length > 32 || !p.room) return; const r = p.room, seen = r.bqSeen || (r.bqSeen = new Map()), key = (p.pub || p.dev || p.id) + '|' + m.bq;
      send(p, { t: 'bk', n: m.bq }); if (seen.has(key)) return; seen.set(key, Date.now()); if (seen.size > 6000) { let k = 0; for (const x of seen.keys()) { seen.delete(x); if (++k >= 1500) break; } } }
    if (m.t === 'lobby') { if (p.room) leave(p, true); return; }
    if (m.t === 'pregen') {   /* (v311) a device has started making a map it may open as its own private game: the server makes it on the side at the same moment, so the game opens as soon
       as the device has it (a world twice as wide takes a second or two more to make, here too). At most one every 8 s from a device, and only while nothing else is being made, so a
       game somebody really opens always finds a thread free to make its map */
      const sd = Math.floor(+m.s), now = Date.now(); if (!Number.isFinite(sd) || sd < maps.CLASSIC || !maps.seedOk(sd) || now - (p.preAt || 0) < 8000 || genBusy.size > 0) return; p.preAt = now; genAhead(sd); return; }
    if (m.t === 'bye') { p.bye = true; return; }   // (the page is being closed for good, not just put away)   // back to the main menu: leave the world, stay connected

    if (m.t === 'rcset') {   /* (v274) the device that has the account sets (or renews) its recovery code */
      const now = Date.now(); p.rcT = (p.rcT || []).filter(t => now - t < 3600000); if (p.rcT.length >= 12 || !p.pub || !p.dev || typeof m.code !== 'string' || !RC_CODE.test(m.code)) { send(p, { t: 'rcno', why: 'bad', set: 1 }); return; } p.rcT.push(now);
      const st = seats.get(p.pub); if (st && p.seat && st.cur !== p.seat) { send(p, { t: 'rcno', why: 'seat', set: 1 }); return; }
      const h = rcHash(m.code), has = rcIdx.get(h), was = rcs.get(p.pub); if (has && has !== p.pub) { send(p, { t: 'rcno', why: 'clash', set: 1 }); return; }
      if (!(was && was.h === h)) { if (was) rcIdx.delete(was.h); rcs.set(p.pub, { h, e: rcSeal(p.dev, m.code, p.pub), at: now }); rcIdx.set(h, p.pub); rcDirty = true; saveRc(false); }
      send(p, { t: 'rcset', ok: 1 }); return;
    }
    if (m.t === 'rcget') {   /* (v274) a recovery code (v306: the account number) typed on some device: the account it belongs to, handed to that device. (v306) Nobody is signed out: the account is on both, one online at a time */
      const r = rcTry(typeof m.code === 'string' ? m.code : '', ip); if (typeof r === 'string') { send(p, { t: 'rcno', why: r }); return; }
      const k = known.get(r.pub), w = walOf(r.pub);
      send(p, { t: 'rcgot', dev: r.dev, name: (k && k.name) || '', color: k && k.color, color2: k && k.color2, pat: k ? k.pat | 0 : 0, w: w ? [w.c, w.g] : null, on: byPub.has(r.pub) ? 1 : 0 }); return;
    }
    if (m.t === 'acq') {   /* (v306) a device that has just come on: which versions of its account's parts it has. It is sent everything newer (once another device of it has finished) */
      if (!p.pub || !p.dev || p.twin || byPub.get(p.pub) !== p || p.acq) return; p.acq = 1; const h = m.h && typeof m.h === 'object' && !Array.isArray(m.h) ? m.h : {};
      const go = () => { if (p.twin || byPub.get(p.pub) !== p) return; acctGet(p.pub, a => { if (p.twin || byPub.get(p.pub) !== p) return; const out = []; for (const k in a.p) if (a.p[k][0] > (Math.floor(+h[k]) || 0)) out.push(k); acctSend(p, a, out); }); };
      const hd = acctHold.get(p.pub); if (hd && Date.now() < hd.until) hd.wait.push(go); else go(); return;
    }
    if (m.t === 'acget') {   /* (v306) one part again (a device's change was refused: another device wrote it since) */
      if (!p.pub || !p.dev || p.twin || byPub.get(p.pub) !== p || typeof m.k !== 'string' || !ACP_KEY.test(m.k)) return; const now = Date.now(); p.agT = (p.agT || []).filter(t => now - t < 10000); if (p.agT.length >= 60) return; p.agT.push(now);
      acctGet(p.pub, a => { if (a.p[m.k]) acctSend(p, a, [m.k]); }); return;
    }
    if (m.t === 'acp') {   /* (v306) a part of the account a device changed, in pieces, on top of the version it had */
      if (!p.pub || !p.dev || !(byPub.get(p.pub) === p || (p.twin && p.twinAt && Date.now() - p.twinAt < AC_FLUSH))) return;
      const k = m.k, n = m.n | 0, i = m.i | 0; if (typeof k !== 'string' || !ACP_KEY.test(k) || !(n >= 1 && n <= Math.ceil(ACP_MAX / ACP_CH) + 1 && i >= 0 && i < n) || !(m.d === null ? n === 1 : typeof m.d === 'string' && m.d.length <= ACP_CH)) return;
      const up = p.acUp || (p.acUp = new Map()); let u = up.get(k); if (!u || i === 0) { if (!u && up.size >= 60) return; u = { b: Math.max(0, Math.floor(+m.b) || 0), n, parts: new Array(n), got: 0 }; up.set(k, u); }
      if (u.n !== n || u.parts[i] !== undefined) return; u.parts[i] = m.d; if (++u.got < n) return; up.delete(k);
      const str = u.parts[0] === null ? null : u.parts.join(''); if (str !== null && str.length > ACP_MAX) { send(p, { t: 'acpno', k, why: 'big' }); return; }
      acctGet(p.pub, a => { const cur = a.p[k], cv = cur ? cur[0] : 0;
        if (cv > u.b) { send(p, { t: 'acpno', k, why: 'old', v: cv }); return; }   // (another device wrote it since this one last had it: it takes that one first)
        const used = a.used - (cur && cur[1] ? cur[1].length : 0) + (str ? str.length : 0); if (str !== null && used > ACCT_MAX) { send(p, { t: 'acpno', k, why: 'full' }); return; }
        if (str === null && !cur) { send(p, { t: 'acpok', k, v: 0 }); return; }
        a.used = used; a.v = Math.max(a.v + 1, Date.now()); a.p[k] = [a.v, str];   /* (by the clock: never a version used before, also after a restart that lost the last few seconds) */ a.dirty = true; a.seen = Date.now(); send(p, { t: 'acpok', k, v: a.v }); }); return;
    }
    if (m.t === 'acflush') { if (p.pub && p.twin) acctRelease(p.pub); return; }   /* (v306) a device sent away has sent all it had: the one that came on is told now */
    if (m.t === 'acout') {   /* (v306) Sign out other devices: every other install of this account starts a new account when it next comes (and the account number was made new by this device) */
      if (!p.pub || !p.dev || !p.seat || p.twin || byPub.get(p.pub) !== p) return; const st = seats.get(p.pub); if (!st) return;
      const others = (st.all || []).filter(x => x !== p.seat); for (const x of others) if (!st.old.includes(x)) st.old.push(x); if (st.old.length > 400) st.old.splice(0, st.old.length - 400); st.all = [p.seat]; st.cur = p.seat; rcDirty = true; saveRc(false);
      send(p, { t: 'acout', n: others.length }); return;
    }
    if (m.t === 'fx') { if (!p.room) return; const now = Date.now(); if (now - (p.fxW || 0) > 1000) { p.fxW = now; p.fxN = 0; } if (++p.fxN > 14) return; const s = (m.s | 0) & 7, e = typeof m.e === 'string' && /^(sj|bs|bn|sp)$/.test(m.e) ? m.e : ''; p.fxS = s; broadcast(p.room, e ? { t: 'fx', id: p.id, s, e } : { t: 'fx', id: p.id, s }, p); return; }   /* (v302: what a player is doing (boosting, a power-up going) and what just happened (an extra tall jump, a boost, a spring, a splash), for everybody else in the world to see on their ball; at most 14 a second) */
    if (m.t === 'jet') { if (!p.room) return; const on = m.on === 2 ? 2 : m.on ? 1 : 0, now = Date.now(); if (on === (p.jet | 0) || now - (p.jetAt || 0) < 150) return; p.jet = on; p.jetAt = now; broadcast(p.room, { t: 'jet', id: p.id, on }, p); return; }   /* (v279: a player has a jetpack (1), is flying with it (2), or it is over (0)) */
    if (m.t === 'chute') { if (!p.room) return; const on = m.on ? 1 : 0, now = Date.now(); if (on === (p.chute | 0) || (on && now - (p.chuteAt || 0) < 400)) return; p.chute = on; p.chuteAt = now; broadcast(p.room, { t: 'chute', id: p.id, on }, p); return; }   /* (v274: a player's parachute is open (or they are down): the others draw it) */
    if (m.t === 'emo') {
      if (!p.room) return;
      const i = m.i | 0, now = Date.now();
      if (i < 0 || i >= EMOJIS || now - p.lastEmo < 900) return;
      p.lastEmo = now;
      bcastFrom(p.room, p, { t: 'emo', id: p.id, pub: p.pub, name: p.name, i });
      if (p.room.bots && p.room.bots.length) { const k = P.askKind('emo', i); if (k) roomCtx(p.room).asks.push({ kind: k, x: p.x, y: p.y, id: p.id }); }
    } else if (m.t === 'say') {   // a message built from a sentence and a pick-list: two small numbers, so nothing can be typed
      if (!p.room) return;
      const a = m.a | 0, b = m.b | 0, now = Date.now();
      if (a < 0 || a >= 16 || b < 0 || b >= 40 || now - p.lastEmo < 900) return;
      p.lastEmo = now;
      bcastFrom(p.room, p, { t: 'say', id: p.id, pub: p.pub, name: p.name, a, b });
      if (p.room.bots && p.room.bots.length) { const k = P.askKind('say', a, b); if (k) roomCtx(p.room).asks.push({ kind: k, x: p.x, y: p.y, id: p.id }); }
    } else if (m.t === 'take') {   // picking something up: the first one there gets it (and only somebody really next to it)
      const r = p.room; if (!r || p.dead || typeof m.k !== 'string' || m.k.length > 20) return;
      const now = Date.now(); if (now - (p.takeT || 0) > 1000) { p.takeT = now; p.takeN = 0; } if (++p.takeN > 120) { send(p, { t: 'tookno', k: m.k }); return; }   /* (v280: a map filled to the brim gives a fast ball far more to take; and the device is told, so it never keeps one the server did not give) */
      const pos = pickPos(r, m.k); if (!pos) { send(p, { t: 'tookno', k: m.k }); return; }
      const tk = r.taken || (r.taken = new Map());
      if ((tk.get(m.k) || 0) > now || Math.hypot(pos[0] - p.x, pos[1] - p.y) > 420) { send(p, { t: 'tookno', k: m.k, back: tk.get(m.k) || 0 }); return; }
      const back = m.k[0] === 'q' ? now + JDR_LIFE : now + pickBack(r, m.k); tk.set(m.k, back);   // (v248: a jackpot takes half an hour to fill up again; v261: coins and diamonds stay taken for the rest of the game)
      if (m.k[0] === 'q' && r.jdr) r.jdr.delete(+m.k.slice(1));
      broadcast(r, { t: 'took', k: m.k, back }, p); send(p, { t: 'took', k: m.k, back, mine: 1 });
      if (m.k[0] === 'j') { try { jackBurst(r, p, m.k, now); } catch (e) { errLog('jackpot', e); } }   // (v250: it bursts into a fountain)
    } else if (m.t === 'shup') {   // sharing one of your maps with friends: it comes in parts, then it is kept for each friend you picked
      if (!p.pub || typeof m.sid !== 'string' || !/^[a-z0-9]{6,16}$/.test(m.sid) || !Number.isFinite(m.n) || !Number.isFinite(m.i) || m.n < 1 || m.n > 30 || m.i < 0 || m.i >= m.n || typeof m.c !== 'string') return;
      const up = p.shUp || (p.shUp = {}); let u = up[m.sid];
      if (!u) { if (Object.keys(up).length >= 3) return; u = up[m.sid] = { n: m.n | 0, a: [], size: 0 }; }
      if (u.n !== (m.n | 0) || u.a[m.i | 0] !== undefined) return; u.size += m.c.length; if (u.size > SHARE_MAX) { delete up[m.sid]; send(p, { t: 'shno', why: 'big' }); return; }
      u.a[m.i | 0] = m.c; if (u.a.filter(x => typeof x === 'string').length < u.n) return;
      delete up[m.sid];
      const str = u.a.join(''); let o = null; try { o = JSON.parse(str); } catch (e) {}
      const to = Array.isArray(m.to) ? [...new Set(m.to.filter(x => typeof x === 'string' && PUB.test(x) && x !== p.pub))].slice(0, 50) : [];
      const idx = m.idx | 0;
      if (!o || typeof o !== 'object' || !o.o || typeof o.o !== 'object' || !Array.isArray(o.o.buys) || idx < 0 || idx >= maps.SEEDS || (o.idx | 0) !== idx || !to.length) { send(p, { t: 'shno', why: 'bad' }); return; }
      let total = 0; for (const v of shares.values()) total += v.data.length;
      const now = Date.now(), nThings = (o.o.buys.length | 0) + ((o.o.gates || []).length | 0) + ((o.o.misc || []).length | 0) + ((o.o.cps || []).length | 0); let sent = 0;
      for (const t of to) {
        if (!(linkSet(p.pub).has(t) || (claimsOf.get(p.pub) || new Set()).has(t)) || blocked(p.pub, t)) continue;   // (your friend, by the server's list or by yours: theirs is checked again when it reaches them)
        for (const [id, v] of shares) if (v.from === p.pub && v.to === t && v.idx === idx) shares.delete(id);   // (a newer version of the same map replaces the one still waiting)
        const mine = [...shares.values()].filter(v => v.to === t).sort((a, b) => a.t - b.t); while (mine.length >= SHARE_PER_TO) shares.delete(mine.shift().id);
        if (total + str.length > SHARE_ALL) { const all = [...shares.values()].sort((a, b) => a.t - b.t); while (all.length && total + str.length > SHARE_ALL) { const x = all.shift(); total -= x.data.length; shares.delete(x.id); } }
        const id = crypto.randomBytes(8).toString('hex'), v = { id, from: p.pub, fromName: p.name || '', to: t, idx, n: nThings, data: str, t: now };
        shares.set(id, v); total += str.length; sent++;
        const q = byPub.get(t); if (live(q) && (linkSet(t).has(p.pub) || (claimsOf.get(t) || new Set()).has(p.pub))) send(q, { t: 'shr', list: [shareMeta(v)] });
        if (linkSet(t).has(p.pub) || (claimsOf.get(t) || new Set()).has(p.pub)) pushTo(t, 's', [(p.name || 'A friend') + ' shared a map with you', 'Open ballpit.party to save it'], 'shr-' + p.pub + '-' + idx);
      }
      sharesDirty = true; saveShares();
      send(p, { t: 'shsent', n: sent, idx });
    } else if (m.t === 'shget') {   // the friend it was shared with wants it: it comes in parts
      const v = typeof m.id === 'string' ? shares.get(m.id) : null; if (!v || v.to !== p.pub || blocked(v.from, v.to)) { send(p, { t: 'shgone', id: typeof m.id === 'string' ? m.id.slice(0, 20) : '' }); return; }
      const now = Date.now(); if (now - (p.lastShGet || 0) < 400) return; p.lastShGet = now;
      const CH = 60000, n = Math.max(1, Math.ceil(v.data.length / CH));
      for (let i = 0; i < n; i++) send(p, { t: 'shd', id: v.id, n, i, c: v.data.slice(i * CH, (i + 1) * CH) });
    } else if (m.t === 'shans') {   // saved it or discarded it: either way it is done, and the one who shared it is told
      const v = typeof m.id === 'string' ? shares.get(m.id) : null; if (!v || v.to !== p.pub) return;
      shares.delete(v.id); sharesDirty = true; saveShares();
      if (!blocked(v.from, v.to)) shTell(v.from, { pub: p.pub, name: p.name || '', idx: v.idx, ok: m.ok ? 1 : 0 });
    } else if (m.t === 'bug') {   // (v234) a bug report
      if (!p.pub) { send(p, { t: 'bugno', why: 'who' }); return; } const now = Date.now();
      if (bugFrz[p.pub]) { send(p, { t: 'bugno', why: 'frozen' }); return; }
      if (now - (p.lastBug || 0) < 20000) { send(p, { t: 'bugno', why: 'slow' }); return; }
      const day = bugs.filter(b => b.pub === p.pub && now - b.at < 86400000).length; if (day >= 10) { send(p, { t: 'bugno', why: 'many' }); return; }
      const txt = bugClean(m.txt).slice(0, 1000); if (txt.length < 4) { send(p, { t: 'bugno', why: 'short' }); return; }
      const i = m.inf && typeof m.inf === 'object' ? m.inf : {}, inf = { v: GAME_V, cv: Math.max(0, Math.min(99999, i.cv | 0)), dv: bugClean(i.dv).slice(0, 120), sc: bugClean(i.sc).slice(0, 20), md: bugClean(i.md).slice(0, 20), lv: Math.max(-1, Math.min(999, i.lv | 0)) };
      p.lastBug = now; const b = { id: now.toString(36) + '-' + (++bugSeq).toString(36) + '-' + crypto.randomBytes(3).toString('hex'), pub: p.pub, name: String(p.name || '').slice(0, 24), txt, at: now, st: 0, inf };
      bugs.push(b); if (bugs.length > BUG_MAX) bugs.splice(0, bugs.length - BUG_MAX); bugDirty = true;
      send(p, { t: 'bugok', b: bugOwn(b) });
      { const to = new Set(Object.keys(mods.owns || {})); for (const k in mods.devs) { const d = mods.devs[k]; if (d && d.p && (d.p.bugv || d.p.buge)) to.add(k); }   // (v235: the owners and every dev who may see reports hear about a new one: in the game at once, and as a notification when they are away, if they asked for it)
        const short = txt.length > 90 ? txt.slice(0, 87) + '…' : txt, nm = b.name || 'Someone';
        for (const k of to) { if (k === p.pub) continue; const q = byPub.get(k); if (live(q) && (can(q, 'bugv') || can(q, 'buge'))) send(q, { t: 'bugnew', name: nm, txt: short, open: bugs.filter(x => !x.st).length }); pushTo(k, 'x', [nm + ' sent a bug report', short], 'bugnew-' + b.id); } }
    } else if (m.t === 'bugmine') {   // your own reports, newest first
      if (!p.pub) return; send(p, { t: 'bugmine', list: bugs.filter(b => b.pub === p.pub).slice(-50).reverse().map(bugOwn), frz: bugFrz[p.pub] ? 1 : 0 });
    } else if (m.t === 'buglog') {   // a dev with the right: the reports
      if (!(can(p, 'bugv') || can(p, 'buge'))) { send(p, { t: 'admok', what: 'noperm' }); return; }
      const f = m.f === 'done' ? 1 : m.f === 'all' ? -1 : 0, L = bugs.filter(b => f < 0 || (b.st | 0) === f).slice(-400).reverse();
      send(p, { t: 'buglog', f: m.f === 'done' || m.f === 'all' ? m.f : 'open', list: L.map(b => Object.assign(bugDev(b), b.pub === p.pub ? { mine: 1 } : {})), open: bugs.filter(b => !b.st).length, edit: can(p, 'buge') ? 1 : 0 });
    } else if (m.t === 'bugset') {   // a dev with the right: done (telling the sender or not) or not done
      if (!can(p, 'buge')) { send(p, { t: 'admok', what: 'noperm' }); return; }
      const b = bugs.find(x => x.id === m.id); if (!b) return;
      if (m.done) { b.st = 1; b.doneAt = Date.now(); b.by = String(p.name || '').slice(0, 24); b.tell = m.tell && b.pub !== p.pub ? 1 : 0; b.told = 0; } else { b.st = 0; b.doneAt = 0; b.by = ''; b.tell = 0; b.told = 0; }   // (v235: never told about a fix they marked done themselves)
      bugDirty = true; send(p, { t: 'bugset', b: Object.assign(bugDev(b), b.pub === p.pub ? { mine: 1 } : {}), open: bugs.filter(x => !x.st).length });
      if (b.st && b.tell) { const q = byPub.get(b.pub); if (live(q)) bugTellFixed(q); pushTo(b.pub, 'b', ['A bug you reported is fixed', b.txt.length > 90 ? b.txt.slice(0, 87) + '…' : b.txt], 'bugfix-' + b.id); }
    } else if (m.t === 'bugdel') {   // (v234) a dev with the right: delete a report outright
      if (!can(p, 'buge')) { send(p, { t: 'admok', what: 'noperm' }); return; }
      const i = bugs.findIndex(x => x.id === m.id); if (i < 0) return; bugs.splice(i, 1); bugDirty = true; send(p, { t: 'bugdel', id: m.id, open: bugs.filter(x => !x.st).length });
    } else if (m.t === 'bugfrz') {   // a dev with the right: stop someone sending reports, or let them again
      if (!can(p, 'buge') || typeof m.pub !== 'string' || !PUB.test(m.pub)) { send(p, { t: 'admok', what: 'noperm' }); return; }
      if (m.on) bugFrz[m.pub] = Date.now(); else delete bugFrz[m.pub]; bugDirty = true; send(p, { t: 'bugfrz', pub: m.pub, on: m.on ? 1 : 0 });
    } else if (m.t === 'ask') {   // asking a friend in a private game if you can join them: they get a pop-up (the one who made the game can invite you)
      const now = Date.now(); if (now - (p.lastAsk || 0) < 3000) return; p.lastAsk = now;
      if (!p.pub || typeof m.to !== 'string' || !PUB.test(m.to) || !linkSet(p.pub).has(m.to) || blocked(p.pub, m.to)) return;
      const q = byPub.get(m.to), hr = rooms.get(privKey(m.to));
      if ((hr && hr.priv && hr.hf) || (live(q) && q.room && q.room.priv && q.room.hf)) { send(p, { t: 'askno', pub: m.to }); return; }   /* (v306: a game hidden from friends: as if there were none. Invites still work) */
      if (live(q) && hr && hr.priv) {   // (v234: their own private game, even while they are still getting it ready in the menus: they are asked "let them in?")
        (hr.priv.asks || (hr.priv.asks = new Map())).set(p.pub, now); send(q, { t: 'ask', pub: p.pub, name: p.name, own: 1 }); send(p, { t: 'asksent', pub: m.to }); pushTo(m.to, 'j', [(p.name || 'A friend') + ' wants to join your game', 'Open ballpit.party to let them in'], 'ask-' + p.pub, p.pub); return; }
      if (!live(q) || !q.room || !q.room.priv) { send(p, { t: 'askno', pub: m.to }); return; }
      send(q, { t: 'ask', pub: p.pub, name: p.name, own: q.room.priv.owner === q.id ? 1 : 0 }); send(p, { t: 'asksent', pub: m.to }); pushTo(m.to, 'j', [(p.name || 'A friend') + ' wants to join your game', 'Open ballpit.party to let them in'], 'ask-' + p.pub, p.pub);
    } else if (m.t === 'askans') {   // (v234) the one who made the game answers a friend who asked to join: let them in, or not
      const hr = rooms.get(privKey(p.pub)); if (!p.pub || !hr || !hr.priv || typeof m.to !== 'string' || !PUB.test(m.to) || !hr.priv.asks || !hr.priv.asks.has(m.to)) return;
      hr.priv.asks.delete(m.to); const q = byPub.get(m.to); if (!live(q) || blocked(p.pub, m.to)) return;
      if (m.ok) { hr.priv.invited.add(m.to); send(q, { t: 'askok', pub: p.pub, name: p.name, idx: hr.priv.idx }); }
      else send(q, { t: 'askno', pub: p.pub, why: 'no', name: p.name });
    } else if (m.t === 'ubq') {   /* (v304) the usage book: owners and devs (players: owners only, see ubQuery) */
      if (p.role !== 'owner' && p.role !== 'dev') return; const now = Date.now(); const rq = typeof m.rq === 'number' ? m.rq : 0;
      if (p.ubBusy || now - (p.ubAt || 0) < 150) { send(p, { t: 'ub', q: m.q, rq, err: 'busy' }); return; } p.ubAt = now; p.ubBusy = true;
      ubQuery(p, m).then(o => send(p, o)).catch(e => { errLog('usage book', e); send(p, { t: 'ub', q: m.q, rq, err: 'fail' }); }).then(() => { p.ubBusy = false; });
    } else if (m.t === 'lkq') {   // (v234) the main menu asks for the friends list again now and then: who has a private game open
      const now = Date.now(); if (now - (p.lastLkq || 0) < 4000) return; p.lastLkq = now; if (p.pub) sendLinks(p);
    } else if (m.t === 'inv') {   // the host asks a friend to come to their world
      const r = p.room; if (!r || !r.priv || r.priv.owner !== p.id || typeof m.to !== 'string' || !PUB.test(m.to) || !linkSet(p.pub).has(m.to)) return;
      const now = Date.now(); if (now - (p.lastInv || 0) < 700) return; p.lastInv = now;
      r.priv.invited.add(m.to);
      const q = byPub.get(m.to), keep = m.keep !== false;   // 'keep open' (the default): they are asked again every time they come back, for as long as the game is open
      if (keep) { r.priv.keep.add(m.to); r.priv.once.delete(m.to); } else { r.priv.keep.delete(m.to); if (!live(q)) r.priv.once.add(m.to); }
      (r.priv.seen || (r.priv.seen = new Set())).delete(m.to);   // (until their device says it showed the invitation)
      if (live(q)) send(q, { t: 'inv', pub: p.pub, name: p.name, idx: r.priv.idx }); pushTo(m.to, 'i', [(p.name || 'A friend') + ' invited you', 'Join their private game'], 'inv-' + p.pub);
      send(p, { t: 'invsent', pub: m.to, on: live(q) ? 1 : 0 });
    } else if (m.t === 'pur') {   // (v272) a device says how many coins and diamonds its player has in this world right now, so that somebody who saves the world can save that with it
      const r = p.room; if (!r || !p.pub) return; const n = v => Math.max(0, Math.min(1e9, Math.floor(+v) || 0));
      const M0 = r.pur || (r.pur = new Map()); M0.delete(p.pub); M0.set(p.pub, [n(m.c), n(m.g)]); if (M0.size > 400) M0.delete(M0.keys().next().value);
    } else if (m.t === 'purq') {   // (v272) about to save this world: what everybody who is or was in it has (the asker's own is on its own device)
      const r = p.room; if (!r) return; const now = Date.now(); if (now - (p.purqT || 0) < 400) return; p.purqT = now;
      const l = []; if (r.pur) for (const [k, v] of r.pur) if (k !== p.pub) l.push([k, v[0], v[1]]); send(p, { t: 'purs', l: l.slice(-300) });
    } else if (m.t === 'hpp') {   // (v272) the leader of a private game on a saved map: what each player had when it was saved. A player who comes in and has nothing of their own kept for this map starts with that
      const r = p.room; if (!r || !r.priv || r.priv.owner !== p.id || !Array.isArray(m.l)) return; const n = v => Math.max(0, Math.min(1e9, Math.floor(+v) || 0));
      r.pp = new Map(); for (const e of m.l.slice(0, 300)) if (Array.isArray(e) && typeof e[0] === 'string' && PUB.test(e[0])) r.pp.set(e[0], [n(e[1]), n(e[2])]);
    } else if (m.t === 'poke') {   // (v269) in the public world: a player asks a friend to come and play there (a call, nothing more: the friend chooses)
      const r = p.room; if (!r || r.priv || !p.pub || typeof m.to !== 'string' || !PUB.test(m.to) || m.to === p.pub || !linkSet(p.pub).has(m.to) || blocked(p.pub, m.to)) return;
      const now = Date.now(); if (now - (p.lastInv || 0) < 700) return; p.lastInv = now;
      const pk = p.pokes || (p.pokes = new Map()); if (now - (pk.get(m.to) || 0) < 25000) return; pk.set(m.to, now); if (pk.size > 200) pk.delete(pk.keys().next().value);   // (the same friend at most every 25 s)
      const q = byPub.get(m.to);
      if (live(q)) send(q, { t: 'poke', pub: p.pub, name: p.name, w: r.id }); else pushTo(m.to, 'i', [(p.name || 'A friend') + ' invited you', 'Come and play in the public world'], 'poke-' + p.pub);
    } else if (m.t === 'pb') {   // a bunch of builds at once (up to 25 of one kind): what somebody had built before joining this world
      if (noBuild(p)) { buildNo(p); return; }   // (an admin stopped this player building)
      const r = p.room; if (!r || !bstate(r)) return;
      const now = Date.now(); if (now - (p.lastPb || 0) < 180) return; p.lastPb = now;
      const B = bstate(r), e = {};
      const host = !!(r.priv && r.priv.owner === p.id), ow = {};   // (whose each one is: the builder's own, or, from the host of a private world, whoever the host's world says built it)
      const take = (key, arr, ok, cap) => { if (!Array.isArray(m[key])) return; const out = [], os = [], given = host && m.ow && Array.isArray(m.ow[key]) ? m.ow[key] : null; m[key].slice(0, 25).forEach((q, i) => { const c0 = ok(q), c = c0 && c0[0] === 'base' && !host && c0[3] !== (p.otag >>> 0) ? null : c0;   /* (only the host's own world can bring somebody else's base) */ if (c && arr.length < cap) { const t = given && Number.isFinite(given[i]) ? given[i] >>> 0 : p.otag >>> 0; arr.push(c); owAdd(B, P.BOOK_K[key], c, t); out.push(c); os.push(t); } }); if (out.length) { e[key] = out; ow[key] = os; } };
      take('props', B.props, okProp, ROOM_PROPS); take('gates', B.gates, okGate, ROOM_GATES); take('misc', B.misc, q => { const c = okMisc(q); return c && r.world && (c[0] === 'tl' || c[0] === 'lav') && P.thingHeld(r.world, c[1], c[2], c[0] === 'lav' ? 2 : c[3]) ? null : c; }, ROOM_MISC);   /* (v316: never the ground a rope bridge hangs from) */ take('cps', B.cps, okCp, ROOM_CPS); take('dels', B.dels, okDel, ROOM_DELS);
      (e.props || []).forEach(q => worldAdd.prop(r, q, true)); (e.gates || []).forEach(q => worldAdd.gate(r, q)); (e.misc || []).forEach(q => worldAdd.misc(r, q)); (e.dels || []).forEach(q => worldAdd.del(r, q));
      if (Object.keys(e).length) { e.ow = ow; e.t = 'pb'; broadcast(r, e, p); }
    } else if (m.t === 'pobj') {   // a teeter-totter or a floor booster, built in a friend's world
      try { if (p.room) ocNote(p.room, p); } catch (x) {}   /* (v273: the builder's colours, for what they build) */
      if (noBuild(p)) { buildNo(p); return; }   // (an admin stopped this player building)
      const r = p.room; if (!bstate(p.room) || !Array.isArray(m.g) || !((m.g.length === 5 && m.g[0] === 'mg') || (m.g.length === 4 && (m.g[0] === 'base' || m.g[0] === 'see' || m.g[0] === 'pad' || m.g[0] === 'bnc' || m.g[0] === 'spr' || m.g[0] === 'sspr' || m.g[0] === 'lav' || m.g[0] === 'tl' || m.g[0] === 'pwr' || m.g[0] === 'dc')) || ((m.g.length === 6 || m.g.length === 8) && m.g[0] === 'elv') || (m.g.length === 5 && (m.g[0] === 'por' || m.g[0] === 'rope')) || (m.g.length === 6 && m.g[0] === 'por')) || !m.g.slice(1).every(Number.isFinite) || bstate(r).misc.length >= ROOM_MISC || ((m.g[0] === 'see' || m.g[0] === 'por' || m.g[0] === 'rope') && bstate(r).misc.filter(q => q[0] === m.g[0]).length >= 80) || (m.g[0] === 'rope' && !P.ropeOk(roomWorld(r), m.g)) || (m.g[0] === 'elv' && bstate(r).misc.filter(q => q[0] === 'elv').length >= 40)) return;
      if (!addOk(p)) return;
      if (m.g[0] === 'mg') {   // (v238) a mini game: one of each kind for each player, on wide flat ground with room above, nothing in the way
        const B = bstate(r), w = roomWorld(r), k = Math.round(m.g[3]), e = ['mg', Math.round(m.g[1]), Math.round(m.g[2]), k, p.otag >>> 0];
        const bad = !mgDevOf(p, r) ? 'dev' : !p.otag || !P.MGK[k] || !w ? 'bad' : P.mgFits(w, P.MGK[k], e[1], e[2], B, B.cps);   // (v242: only with the games code; then as many as fit)
        if (bad) { send(p, { t: 'mgno', why: bad }); p.rsAt = Date.now(); p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(B) }); return; }
        mgLockAdd(r, B); B.misc.push(e); owAdd(B, 'm', e, p.otag >>> 0); broadcast(r, { t: 'pobj', g: e, o: p.otag >>> 0 }, p); (r.mown || (r.mown = new Map())).set(mkey(e), p.otag >>> 0); worldsDirty = true; return;
      }
      if (m.g[0] === 'tl') {   // one record per tile: a newer change replaces the older one, and -1 means the tile is back the way the map made it, so there is nothing to keep
        let held = false;   /* (v316: one was turned away because a rope bridge hangs from it: an older device that tried is put right) */
        const put = (tx, ty, to) => {
          if (r.world && bLock(r.world, (tx + 0.5) * P.TS, (ty + 0.5) * P.TS, p.otag)) return null;   // (somebody else's base)
          if (r.world && P.recInGames(r.world, 'm', ['tl', tx, ty, to])) return null;   // (v238: nothing changes inside a mini game)
          if (r.world && P.thingHeld(r.world, tx, ty, to === -1 ? (r.world.orig && tx >= 0 && tx < r.world.W && ty >= 0 && ty < r.world.H ? r.world.orig[ty * r.world.W + tx] : 0) : to)) { held = true; return null; }   /* (v316: a rope bridge hangs from it, or a teeter-totter, a floor booster, a ground spring or an elevator stands on it. Delete that first) */
          const mb = bstate(r).misc; let had = false; const w0 = r.world, i0 = w0 && tx >= 0 && tx < w0.W && ty >= 0 && ty < w0.H ? ty * w0.W + tx : -1, fresh = i0 >= 0 && (w0.grid[i0] === 1 || w0.grid[i0] === 3) && w0.orig && w0.orig[i0] === w0.grid[i0];   /* (fresh: the map's own dirt, never changed; v306: or its own ice, which counts as dirt) */
          for (let k = mb.length - 1; k >= 0; k--) if (mb[k][0] === 'tl' && mb[k][1] === tx && mb[k][2] === ty) { owDel(bstate(r), 'm', mb[k]); mb.splice(k, 1); had = true; }
          if (to === -1) { worldAdd.misc(r, ['tl', tx, ty, -1]); return [tx, ty, -1]; }
          if (![0, 1, 2, 3, 5, 7].includes(to) || mb.length >= ROOM_MISC) return null;
          if (r.world && P.gadgetTile(r.world, tx, ty)) return null;   // (nothing buried, nothing left floating: the same rule every device uses)
          const e = ['tl', tx, ty, to]; mb.push(e); owAdd(bstate(r), 'm', e, p.otag >>> 0); worldAdd.misc(r, e);
          if (to === 0 && fresh && !had) { try { digTreasure(r, p, tx, ty); } catch (x) { errLog('dig treasure', x); } }
          return [tx, ty, to];
        };
        const g0 = put(Math.round(m.g[1]), Math.round(m.g[2]), Math.round(m.g[3])), ex = [];
        if (Array.isArray(m.ex)) for (const q of m.ex.slice(0, 48)) if (Array.isArray(q) && q.length === 3 && q.every(Number.isFinite)) { const c = put(Math.round(q[0]), Math.round(q[1]), Math.round(q[2])); if (c) ex.push(c); }
        if (g0) broadcast(r, { t: 'pobj', g: ['tl', g0[0], g0[1], g0[2]], ex, o: p.otag >>> 0 }, p);
        if (held) resyncSoon(p);
        if (g0 && r.bots && r.bots.length && (g0[2] === 1 || g0[2] === 3)) roomCtx(r).builds.push({ x: g0[0], y: g0[1] });
        return;
      }
      if (m.g[0] === 'dc') {   /* (v305) a decoration: nobody's (not in the owner book, never counted against anybody), only to look at. Where it can stand, as on every device; one to a block. (v306) With room for it (P.dcStand): a device sends the size that fits (P.dcFit) */
        const B = bstate(r), w = roomWorld(r), e = ['dc', Math.round(m.g[1]), Math.round(m.g[2]), Math.round(m.g[3])], T = P.TS, up = P.dcHang(e[3]) ? 0 : -1, cx = (e[1] + 0.5) * T, cy = (e[2] + up + 0.5) * T;
        const old = B.misc.findIndex(x => x[0] === 'dc' && x[1] === e[1] && x[2] === e[2]);   /* (one there already: refused while it can still be seen; one whose ground is gone is replaced) */
        const bad = !w || !P.dcOk(e[3]) || !P.dcStand(w, e[1], e[2], e[3]) || P.zoneP(P.zmap(w), cx, cy, 0, p.otag >>> 0) || P.dcInGame(w, e[1], e[2]) || bLock(w, cx, cy, p.otag)
          || (old >= 0 && P.dcThere(w, e[1], e[2], B.misc[old][3])) || (old < 0 && (B.misc.length >= ROOM_MISC || B.misc.reduce((n, x) => n + (x[0] === 'dc' ? 1 : 0), 0) >= P.DC_MAX));
        if (bad) { resyncSoon(p); return; }
        if (old >= 0) B.misc.splice(old, 1);
        owDiff(B, () => P.addCancel(B, 'dc', e[1], e[2])); B.misc.push(e); worldAdd.misc(r, e); broadcast(r, { t: 'pobj', g: e }, p); worldsDirty = true; return;
      }
      const e = m.g[0] === 'elv' ? m.g.map((v, i) => i ? Math.round(v) : v) : m.g[0] === 'pwr' ? ['pwr', Math.round(m.g[1]), Math.round(m.g[2]), m.g[3] === 3 ? 3 : m.g[3] === 2 ? 2 : m.g[3] ? 1 : 0] : (m.g[0] === 'bnc' || m.g[0] === 'spr' || m.g[0] === 'sspr' || m.g[0] === 'lav' || m.g[0] === 'tl') ? [m.g[0], Math.round(m.g[1]), Math.round(m.g[2]), Math.round(m.g[3])] : m.g[0] === 'por' || m.g[0] === 'rope' ? [m.g[0], Math.round(m.g[1]), Math.round(m.g[2]), Math.round(m.g[3]), Math.round(m.g[4])].concat(m.g[0] === 'por' && m.g.length === 6 ? [Math.max(0, Math.min(1073741823, Math.round(m.g[5])))] : []) : [m.g[0], Math.round(m.g[1]), Math.round(m.g[2]), m.g[0] === 'pad' && Math.abs(m.g[3]) >= 2 ? (m.g[3] < 0 ? -2 : 2) /* (v290: a super floor booster stays one) */ : m.g[3] < 0 ? -1 : m.g[3] > 0 ? 1 : 0];
      if (e[0] === 'elv') { const ww = roomWorld(r), why = !ww ? 'room' : !miscOkZ(ww, e) ? 'zone' : P.elvBtnsOf(e).some(B => bLock(r.world, (B[0] + 0.5) * P.TS, B[1] * P.TS, p.otag)) || bLock(r.world, (e[1] + 1) * P.TS, e[2] * P.TS, p.otag) ? 'base' : P.recInGames(ww, 'm', e) ? 'game' : !P.elvOk(ww, e, false, true) ? 'room' : ''; if (why) send(p, { t: 'elvno', why }); }   // (v256: a refused elevator: the builder is told why and gets it back)
      if (e[0] === 'elv' && (!roomWorld(r) || !P.elvOk(roomWorld(r), e, false, true) /* (v290: a crate or a spring pushed into its shaft while its buttons were being placed does not turn it away) */ || !miscOkZ(roomWorld(r), e) || P.elvBtnsOf(e).some(B => bLock(r.world, (B[0] + 0.5) * P.TS, B[1] * P.TS, p.otag)) || bLock(r.world, (e[1] + 1) * P.TS, e[2] * P.TS, p.otag) || P.recInGames(roomWorld(r), 'm', e))) { const B = bstate(r); p.rsAt = Date.now(); p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(B) }); return; }   // (v255: an elevator only where it really fits, as the server sees the world: if not, that device gets the world as it really is)
      if (r.world && P.recInGames(r.world, 'm', e)) { const B = bstate(r); p.rsAt = Date.now(); p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(B) }); return; }   // (v238: nothing is built inside a mini game)
      if (e[0] === 'base') { e[3] = p.otag >>> 0 || 0; }   // (a base is always the builder's own)
      if (e[0] === 'base' && (!p.otag || bstate(r).misc.some(x => x[0] === 'base' && (x[3] >>> 0) === (e[3] >>> 0)))) return;
      if (e[0] === 'base' && roomWorld(r)) {   // on dirt or ice, and nothing of anybody else's in the circle (it is not a clearing tool)
        /* (v305) whose each thing in the circle is, from the owner book, for every kind of built thing (it used to know only crates, portals, rope bridges, flags and
           elevators, and the last two only until a restart: anybody's gate, teeter-totter, floor booster or ground spring counted as yours). The map's own things
           are nobody's but the map's: they keep a base out too. Decorations are nobody's and never count. In your own private game everything built is yours */
        const w = r.world, B = bstate(r), hostT = r.priv && r.priv.hostTag, me = p.otag >>> 0, own = new Map(), rd = P.bookReader(owBook(B));
        for (const n in P.BOOK_K) for (const q of (B[n] || [])) { if (!Array.isArray(q)) continue; const t = rd(P.BOOK_K[n], q); if (t !== undefined) own.set(q, t >>> 0); }
        const hostMine = !!(r.priv && hostT !== undefined && (hostT >>> 0) === me);
        const mine = (k, q) => { if (q.mm || (k === 'b' && !q.brec)) return false; if (k === 'spr' && !P.builtRecOf('spr', q, B)) return true;   /* (the map's own ground springs are part of its ground) */
          if (hostMine) return true; const rec = P.builtRecOf(k, q, B); if (!rec) return false; let t = own.get(rec); if (t === undefined && k === 'b' && q.ownTag !== undefined) t = q.ownTag >>> 0; return t !== undefined && t === me; };
        const why = !P.baseGround(w, e[1], e[2]) ? 'ground' : P.baseClear(w, e[1], e[2], mine, B.cps, B.misc);
        if (why) { send(p, { t: 'baseno', why }); p.rsAt = Date.now(); p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(B) }); return; }
      }
      if (e[0] === 'lav' && roomWorld(r) && P.thingHeld(r.world, e[1], e[2], 2)) { resyncSoon(p); return; }   /* (v316: an older device's lava, on the ground a rope bridge hangs from or something stands on) */
      if (e[0] === 'pwr' && roomWorld(r) && (P.zoneP(r.world, (e[1] + 0.5) * P.TS, (e[2] + 0.5) * P.TS, 0) || (r.world.pwrs || []).some(q => !q.gone && Math.abs(q.tx - e[1]) < 2 && Math.abs(q.ty - e[2]) < 2))) return;   // (a power-up: not in the circles at the start or the finish, not on top of another)
      if (e[0] !== 'base' && e[0] !== 'tl' && roomWorld(r) && (bLock(r.world, (e[1] + (e[0] === 'pwr' ? 0.5 : 1)) * P.TS, (e[2] + (e[0] === 'pwr' ? 0.5 : 0)) * P.TS, p.otag) || ((e[0] === 'por' || e[0] === 'rope') && bLock(r.world, (e[3] + (e[0] === 'por' ? 1 : 0)) * P.TS, e[4] * P.TS, p.otag)))) { const B = bstate(r); p.rsAt = Date.now(); p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(B) }); return; }   // (somebody else's base: only they build there)
      if (roomWorld(r) && (((e[0] === 'see' || e[0] === 'pad') && P.miscClash(r.world, e)) || (e[0] === 'base' && !P.baseOk(r.world, e[1], e[2], e[3])))) {   // (somebody else's is already there: this device gets the world as it really is, so nobody is ever left with a different one)
        const B = bstate(r); p.rsAt = Date.now(); p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(B) }); return;
      }
      if (e[0] === 'por' || e[0] === 'pad' || e[0] === 'base' || e[0] === 'pwr') { const B = bstate(r); owDiff(B, () => P.addCancel(B, e[0], e[1], e[2])); }
      bstate(r).misc.push(e); owAdd(bstate(r), 'm', e, p.otag >>> 0); worldAdd.misc(r, e); broadcast(r, { t: 'pobj', g: e, o: p.otag >>> 0 }, p); (r.mown || (r.mown = new Map())).set(mkey(e), p.otag >>> 0);
    } else if (m.t === 'mgdev') {   // (v242) the games code: only with it can a player build or take away mini games. Everyone else just plays the map's own
      if (m.off) { p.mgDev = false; return; }   // (v259: the code ends with the public game, like every other cheat)
      const ok = String(m.c || '').trim().toLowerCase() === MG_CODE; if (ok) p.mgDev = true; send(p, { t: 'mgdev', ok: ok ? 1 : 0, q: m.q ? 1 : 0 });
    } else if (m.t === 'mgsnap') {   // (v246) a screen whose games got out of step asks for how they all stand right now
      const r = p.room; if (!r || !r.mg || !r.world || Date.now() - (p.lastMgSnap || 0) < 1500) return; p.lastMgSnap = Date.now(); send(p, { t: 'mgsnap', s: P.mgSnap(r.mg, Date.now()), g: P.mgSig(r.world.games) });
    } else if (m.t === 'mgrab') {   /* (v308) a sea serpent got this player (their device says so as it dies): it rests a moment */
      const r = p.room; if (!r || !r.mon || !Number.isInteger(m.i)) return; const q = r.mon.m.find(o => o.id === m.i); if (q && q.k === P.MON_KS && Math.hypot(q.x - p.x, q.y - p.y) < 6 * 40) P.monGrab(r.mon, m.i); return;
    } else if (m.t === 'mgj') { p.mgLand = true;   // (v241: their device saw them come down on the floor: target practice fires, if they are on its floor and it has loaded)
    } else if (m.t === 'own') {   // a player's device says where the things it is pushing are: the server takes its word, unless somebody else is right there too
      const r = p.room; if (!r || !r.world || m.s !== rslot(r)) return;
      const w = r.world;   // (the first device to take something has it until it lets go; everyone else sees it as theirs)
      if (Array.isArray(m.pl)) for (const q of m.pl.slice(0, 4)) {   // a teeter-totter this player is on: their device turns it, and the server follows
        if (!Array.isArray(q) || q.length !== 3 || !q.every(Number.isFinite)) continue;
        const s = w.see.find(e => e.uid === (q[0] >>> 0) && !e.gone); if (!s || (s.ownT > 0 && s.ownBy !== p.id) || Math.abs(s.cx - p.x) > s.hl + 400 || Math.abs(s.cy - p.y) > s.hl + 400) continue;
        s.ang = Math.max(-0.36, Math.min(0.36, q[1])); s.av = Math.max(-12, Math.min(12, q[2])); s.ownT = 1.0; s.ownBy = p.id; s.moving = 0.5;
      }
      if (Array.isArray(m.lost)) for (const q of m.lost.slice(0, 12)) {   // something this player's device was moving fell into lava, off the map or into the start: it is gone for everyone
        if (!Array.isArray(q) || q.length !== 3 || !q.every(Number.isFinite)) continue;
        const d = w.dynBy.get(q[0] >>> 0); if (!d || d.gone || d.burn > 0 || (d.ownT > 0 && d.ownBy !== p.id) || Math.abs(d.x - q[1]) + Math.abs(d.y - q[2]) > 600) continue;
        d.burn = 1e9; d.x = d.y = -99999; d.vx = d.vy = 0; d.av = 0; d.ownT = 0; d.nap = false;
      }
      if (!Array.isArray(m.b)) return;
      for (const q of m.b.slice(0, 12)) {
        if (!Array.isArray(q) || (q.length !== 7 && q.length !== 8) || !q.every(Number.isFinite)) continue;
        const d = w.dynBy.get(q[0] >>> 0); if (!d || d.gone || d.burn > 0) continue;
        if (d.sb >= 0 && d.mgHold > Date.now()) continue;
        if (w.elv && w.elv.length && P.elvBusy(w, d)) { d.ownT = 0; continue; }   // (v260: on an elevator about to go or on its way, the server alone works it out: a device's word arrives late, when the deck has already moved on, and put things into it or under it)   // (v238: the soccer ball just put back in the middle: a device's word from before that never pulls it back)
        const again = d.ownBy === p.id && !(d.ownT > 0) && d.ownLeft !== undefined && Date.now() - d.ownLeft < 6000;   // (the one who was moving it, back after their connection stalled: their picture is still the right one)
        if (Math.abs(q[1] - d.x) + Math.abs(q[2] - d.y) > ((d.ownT > 0 && d.ownBy === p.id) || again ? 900 : 400) || q[1] < -P.OOB * P.TS || q[1] > (w.W + P.OOB) * P.TS || q[2] < -P.OOB * P.TS || q[2] > w.H * P.TS) continue;
        if (d.ownT > 0 && d.ownBy !== p.id && d.ownTouch) continue;   // (somebody else is pushing it right now; once they only set it going, anyone may take it over)
        if (!(d.ownT > 0) && !again && Math.abs(q[1] - d.x) + Math.abs(q[2] - d.y) > 150 + Math.max(Math.abs(d.vx) + Math.abs(d.vy), Math.abs(q[3]) + Math.abs(q[4])) * 0.45) continue;   // (taking something over starts from where it really is: a device whose picture of it is far off is not believed, and gives in to the server's)
        if (w.see.length && P.plankCross(w, d.x, d.y, q[1], q[2], d.r || Math.max(d.hw, d.hh))) continue;   // (never taken through a teeter-totter: the two devices must have seen the plank differently, and the server's side of it stands)
        d.x = q[1]; d.y = q[2]; d.vx = Math.max(-1400, Math.min(1400, q[3])); d.vy = Math.max(-1400, Math.min(1400, q[4])); { const per = Math.PI * 2, r0 = Number.isFinite(d.rot) ? d.rot : 0; d.rot = q[5] + Math.round((r0 - q[5]) / per) * per; }   /* (v282: the device's angle, counted in whole turns from where the server had it: a device counts turns its own way, and taking its number as it stood made a spring jump a whole turn, which every other screen drew as a full spin) */ d.av = Math.max(-28, Math.min(28, q[6])); d.ownBy = p.id; d.ownT = 1.2; d.ownLeft = Date.now(); d.ownTouch = q.length === 8 ? (q[7] ? 1 : 0) : 1; d.nap = false; d.st = 0;   // (held for a moment longer than the gap between two reports, so a short stall on a bad connection never hands it back half-way)
      }
    } else if (m.t === 'kick') {   // a spring threw this player, so it was pushed back the other way: the same here (their own screen already shows it). Only springs right by them, the push worked out here, never taken from the message
      const r = p.room; if (!r || !r.world || m.s !== rslot(r) || !Array.isArray(m.k)) return;
      const w = r.world, now = Date.now(), ka = r.kickAt || (r.kickAt = new Map());
      if (ka.size > 2000) ka.clear();
      for (const q of m.k.slice(0, 4)) {
        if (!Array.isArray(q) || q.length !== 5 || !q.every(Number.isFinite)) continue;
        const d = w.dynBy.get(q[0] >>> 0); if (!d || d.gone || d.burn > 0 || d.k !== 'b' || (d.kind !== 5 && d.kind !== 6)) continue;
        if (Math.abs(d.x - p.x) > 420 || Math.abs(d.y - p.y) > 420) continue;   // (near them: by the time this arrives they may already be flying away from it at full speed)
        if (now - (ka.get(d.uid) || 0) < 80) continue; ka.set(d.uid, now);
        const ux = Math.sin(d.rot || 0), uy = -Math.cos(d.rot || 0), dir = q[1] * ux + q[2] * uy >= 0 ? 1 : -1;   // (straight out of its top, or out of its bottom, as the spring lies here)
        P.springKick(d, ux * dir, uy * dir, d.x + Math.max(-40, Math.min(40, q[3])), d.y + Math.max(-40, Math.min(40, q[4])));
      }
    } else if (m.t === 'resync') {   // this device noticed its world is not the same as the server's: it gets the whole of it again
      const r = p.room, B = r && bstate(r); if (!B) return; const now = Date.now(); if (now - (p.rsAt || 0) < 15000) return; p.rsAt = now;
      p.dver = null; p.sbh = p.sdh = null; send(p, { t: 'rebuild', rs: 1, priv: r.priv ? 1 : 0, b: bOut(B) });
    } else if (m.t === 'hbuild') {   // the host's own world, all of it at once (in parts of up to 50 KB): everything built, dug and deleted in it, so everybody who comes in sees exactly that world
      const r = p.room; if (!r || !r.priv || r.priv.owner !== p.id || !Number.isFinite(m.n) || !Number.isFinite(m.i) || m.n < 1 || m.n > 40 || m.i < 0 || m.i >= m.n || typeof m.c !== 'string') return;
      if (!r.hb || r.hb.n !== m.n) r.hb = { n: m.n, a: [] };
      r.hb.a[m.i | 0] = m.c;
      if (r.hb.a.filter(x => typeof x === 'string').length < m.n) return;
      let o = null; try { o = JSON.parse(r.hb.a.join('')); } catch (e) {} r.hb = null;
      if (!o || typeof o !== 'object') return;
      const B = r.priv; B.props.length = 0; B.gates.length = 0; B.misc.length = 0; B.cps.length = 0; B.dels.length = 0;
      const take = (key, ok, cap) => { for (const q of (Array.isArray(o[key]) ? o[key] : []).slice(0, cap)) { const c = ok(q); if (c) B[key].push(c); } };
      take('props', okProp, ROOM_PROPS); take('gates', okGate, ROOM_GATES); take('misc', okMisc, ROOM_MISC); take('cps', okCp, ROOM_CPS); take('dels', okDel, ROOM_DELS);
      B.ow = o.ow && typeof o.ow === 'object' ? o.ow : {}; owFill(B, r.priv.hostTag >>> 0); B.oc = cleanOc(o.oc);   /* (v273: and the builders' colours) */   // (who built what comes with it; anything without an owner is the host's)
      r.world = null; r.priv.ready = true; r.priv.seedAt = Date.now(); r.priv.seeded = false; if (!r.taken || !r.taken.size) r.taken = privTakenGet(r);
      /* (v270) treasure: a block is remembered as dug out only while the world still has it changed. A map played fresh again (a standard map never keeps its digging) has all its treasure back */
      try { if (r.taken && r.taken.size && [...r.taken.keys()].some(k => k[0] === 'd')) { const mW = roomMap(r).W | 0, chg = new Set();   /* (only when there is such a key: the map was played a moment ago, so it is still at hand) */ for (const e of B.misc) if (e && e[0] === 'tl') chg.add(e[2] * mW + e[1]); for (const k of [...r.taken.keys()]) if (k[0] === 'd' && !chg.has(+k.slice(1))) r.taken.delete(k); } } catch (x) { errLog('dig keys', x); }   // (what was taken here a moment ago, before the host left and came back, stays taken)
      const b = bOut(B);
      for (const q of r.players.values()) { q.dver = null; q.sbh = q.sdh = null; if (q !== p) send(q, { t: 'rebuild', priv: 1, b }); }
      if (r.taken.size) broadcast(r, { t: 'tkall', taken: takenList(r) });   // (and what was already taken here, for everyone in it)   // (anyone who came in before it had all arrived loads the world again, now complete)
    } else if (m.t === 'pseed') {   // the host of a private world says where everything is in it: their device is that world's memory
      const r = p.room; if (!r || !r.priv || r.priv.owner !== p.id || Date.now() - (r.priv.at || 0) > 90000 || !Array.isArray(m.d)) return;
      if (mapWait(r, p, raw)) return;   /* (v263: its map is still being made on the side: this part waits for it, instead of the whole server stopping to make it again) */
      const rows = m.d.slice(0, 500).filter(q => Array.isArray(q) && q.length >= 4 && q.slice(0, 4).every(Number.isFinite));
      const w = roomWorld(r);
      for (const q of rows) { const d = w.dynBy.get(q[0] >>> 0); if (!d || d.gone) continue; if (q[4]) { d.burn = 1e9; d.x = d.y = -99999; } else { d.x = q[1]; d.y = q[2]; d.rot = q[3]; d.burn = 0; } d.vx = d.vy = 0; d.av = 0; d.nap = true; d.rest = 0; d.ver = ++r.verN;
        if (!q[4] && q.length >= 8 && Number.isFinite(q[5]) && Number.isFinite(q[6]) && Number.isFinite(q[7])) { d.vx = Math.max(-3000, Math.min(3000, q[5])); d.vy = Math.max(-3000, Math.min(3000, q[6])); d.av = Math.max(-60, Math.min(60, q[7])); d.nap = false; d.st = 0; d.sleep = false; } }   // (v234: something that was moving when it was saved carries on, just as it was going)
      if (Array.isArray(m.s)) for (const q of m.s.slice(0, 200)) { if (!Array.isArray(q) || q.length !== 2 || !q.every(Number.isFinite)) continue; const e = w.see.find(o => o.uid === (q[0] >>> 0)); if (e) { e.ang = Math.max(-0.36, Math.min(0.36, q[1])); e.av = 0; } }
      for (const q of r.players.values()) q.dver = null;   // (everyone is told where it all is again)
      if (m.last || m.d.length < 500 || !r.priv.seedAt) { r.priv.seeded = true; w._rested = false; }   // (the last part: the world is complete and goes out to everyone)
    } else if (m.t === 'ping') {   // (the device measuring how long a message takes there and back)
      p.ws.send(JSON.stringify({ t: 'pong', c: Number.isFinite(m.c) ? m.c : 0, s: Date.now() }));   // (v260: and the server's clock, so devices keep theirs in step)
    } else if (m.t === 'use') {   // a device's copy of this month's counts, from before the server restarted
      if (!p.useGot && p.role) { p.useGot = true; useMerge(m.u); }
    } else if (m.t === 'wseed') {   // the server forgot this world (a restart with nothing saved): a player who was here brings back its memory, in parts
      const r = p.room; if (!r || r.priv || typeof m.k !== 'string' || m.k !== wkey(r.id) || !Number.isFinite(m.n) || !Number.isFinite(m.i) || m.n < 1 || m.n > 40 || typeof m.c !== 'string') return;
      if (!roomFresh(r) || (r.seedBy && r.seedBy !== p.id)) return;
      r.seedBy = p.id; if (!r.seedParts || r.seedParts.n !== m.n) r.seedParts = { n: m.n, a: [] };
      r.seedParts.a[m.i | 0] = m.c;
      if (r.seedParts.a.filter(x => typeof x === 'string').length < m.n) return;
      let o = null; try { o = JSON.parse(r.seedParts.a.join('')); } catch (e) {} r.seedParts = null;
      if (!o || typeof o !== 'object' || !o.b || !o.w) { r.seedBy = null; return; }
      const B = { props: [], cps: [], gates: [], misc: [], dels: [] }, okAny = q => okMisc(q) || (Array.isArray(q) && ((q.length === 4 && (q[0] === 'see' || q[0] === 'pad')) || (q.length === 5 && (q[0] === 'por' || q[0] === 'rope')) || (q.length === 6 && q[0] === 'por')) && q.slice(1).every(Number.isFinite) ? [q[0], ...q.slice(1).map(Math.round)] : null);
      const take = (key, ok, cap) => { for (const q of (Array.isArray(o.b[key]) ? o.b[key] : []).slice(0, cap)) { const c = ok(q); if (c) B[key].push(c); } };
      take('props', okProp, ROOM_PROPS); take('gates', okGate, ROOM_GATES); take('misc', okAny, ROOM_MISC); take('cps', okCp, ROOM_CPS); take('dels', okDel, ROOM_DELS);
      const dyn = (Array.isArray(o.w.d) ? o.w.d : []).filter(q => Array.isArray(q) && q.length >= 4 && q.slice(0, 4).every(Number.isFinite)).map(q => [q[1], q[2], q[3], q[0] >>> 0, q[4] ? 1 : 0]);
      const see = (Array.isArray(o.w.s) ? o.w.s : []).filter(q => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite));
      B.ow = o.b.ow && typeof o.b.ow === 'object' ? o.b.ow : {}; owFill(B, 0);   // (who built what, as that player's device kept it)
      r.build = B; r.world = null; r.snapDyn = dyn; r.snapSee = see; r.seeded = true; worldsDirty = true;
      console.log('World ' + wkey(r.id) + ' brought back by ' + p.name + ': ' + B.props.length + ' things, ' + B.misc.length + ' tiles and gadgets, ' + dyn.length + ' moved');
      for (const q of r.players.values()) { q.dver = null; q.sbh = q.sdh = null; send(q, { t: 'rebuild', b: B }); }   // (everyone here loads the world again, now as it really was)
      keepWorlds(false);
    } else if (m.t === 'dseed') {   // this server forgot the world (it was restarted with nothing saved): a player who was here tells it where things had ended up, so a knocked-down tower stays knocked down
      const r = p.room; if (!r || !r.world || !r.seedOk || Date.now() - r.worldAt > 40000 || !Array.isArray(m.d) || m.s !== rslot(r)) return;
      if (r.seedBy && r.seedBy !== p.id) return; r.seedBy = p.id;
      const w = r.world;
      for (const q of m.d.slice(0, 40)) {
        if (!Array.isArray(q) || !Number.isFinite(q[0])) continue; const d = w.dynBy.get(q[0] >>> 0); if (!d || d.gone) continue;
        if (q[1] === -1) { d.burn = 1e9; d.x = d.y = -99999; d.vx = d.vy = 0; }
        else if (q.length === 4 && q.slice(1).every(Number.isFinite) && q[1] > -P.OOB * P.TS && q[1] < (w.W + P.OOB) * P.TS && q[2] > -P.OOB * P.TS && q[2] < w.H * P.TS) { d.x = q[1]; d.y = q[2]; d.rot = q[3]; d.vx = d.vy = 0; d.av = 0; d.nap = false; d.st = 0; d.burn = 0; }
        else continue;
        d.ver = ++r.verN; (r.chg = r.chg || []).push(d); worldsDirty = true;
      }
    } else if (m.t === 'pdel') {   // somebody deleted something: it is gone for everyone in that world
      if (noBuild(p)) { buildNo(p); return; }   // (an admin stopped this player building)
      const r = p.room, B = bstate(r); if (!B) return;
      const q = okDel(m.g); if (!q) return; if (!addOk(p)) { resyncSoon(p); return; }
      if (q[0] === 'base') { const e = B.misc.find(x => x[0] === 'base' && x[1] === q[1] && x[2] === q[2]); if (!e || (e[3] >>> 0) !== (p.otag >>> 0)) return; }   // (only its owner can take a base away)
      if (q[0] === 'mg') { if (!mgDevOf(p, r) || q[1] === P.MG_LOCK) return; const e = B.misc.find(x => x[0] === 'mg' && x[1] === q[1] && x[2] === q[2]); if (!e && !(r.world && (r.world.games || []).some(g => !g.b && g.tx === q[1] && g.ty === q[2]))) return; mgLockAdd(r, B); }   // (v242: only someone with the games code takes a mini game away, the map's own or a built one)   // (v238: a mini game somebody built: only they take it away. One of the map's: anybody, like the map's other things)
      if (r.world && q[0] !== 'base' && q[0] !== 'mg') {   // nothing in somebody else's base can be deleted by anyone but them
        const w = r.world, T = P.TS; let at = null;
        if (q[0] === 'b') { const d = w.dynBy.get(q[1] >>> 0); if (d && (d.sb >= 0 || d.mgo)) return; if (d) at = [d.x, d.y]; }   // (v238: a game's ball or crates can never be deleted)
        else if (q[0] === 's') { const e = w.see.find(o => o.uid === (q[1] >>> 0)); if (e) at = [e.cx, e.cy]; }
        else if (q[0] === 'g') { const e = w.doors.find(o => o.uid === (q[1] >>> 0)); if (e) at = [(e.x + 0.5) * T, (e.y + e.h / 2) * T]; }
        else if (q[0] === 'r') { const e = (w.ropes || []).find(o => o.uid === (q[1] >>> 0)); if (e) at = [(e.ax + e.bx) / 2, (e.ay + e.by) / 2]; }
        else if (q[0] === 'e') { const e = (w.elv || []).find(o => o.uid === (q[1] >>> 0)); if (e) at = [(e.x0 + e.x1) / 2, e.top]; }   // (v255: an elevator)
        else at = [(q[1] + 1) * T, q[2] * T];
        if (at && bLock(w, at[0], at[1], p.otag, true)) { resyncSoon(p); return; }   /* (v302: somebody else's base: not taken, and this device is put right) */
      }
      if (q[0] === 'b' && r.world) {   // deleting a crate, ball or spring somebody built: it is simply taken off the list of built things, as if it had never been put down. Nothing has to be remembered, so this never runs out
        const d = r.world.dynBy.get(q[1] >>> 0), i = d && d.brec ? B.props.indexOf(d.brec) : -1;
        if (i >= 0) { owDel(B, 'p', B.props[i], d.ownTag); B.props.splice(i, 1); d.brec = null; worldAdd.del(r, q); broadcast(r, { t: 'pdel', g: q, o: p.otag >>> 0 }, p); giveBack(r, d, p); return; }
      }
      if (q[0] === 'dc') { resyncSoon(p); return; }   /* (v306: a decoration is never deleted: it goes only with its ground. An older device that tried is put right) */
      if (P.coordDel(q) && owDiff(B, () => P.delCancel(B, q))) { worldAdd.del(r, q); broadcast(r, { t: 'pdel', g: q, o: p.otag >>> 0 }, p); worldsDirty = true; return; }   // (a built portal, booster or flag: simply off the list, so the same spot can be built on and deleted again)
      if (B.dels.length >= ROOM_DELS) { resyncSoon(p); return; }
      if (B.dels.some(e => e.length === q.length && e.every((v, i) => v === q[i]))) return;
      B.dels.push(q); owAdd(B, 'd', q, p.otag >>> 0); worldAdd.del(r, q); broadcast(r, { t: 'pdel', g: q, o: p.otag >>> 0 }, p);
    } else if (m.t === 'pgate') {   // a gate and its trigger, built in a friend's world
      try { if (p.room) ocNote(p.room, p); } catch (x) {}
      if (noBuild(p)) { buildNo(p); return; }   // (an admin stopped this player building)
      const r = p.room; if (!bstate(p.room) || !Array.isArray(m.g) || !okGate(m.g) || !m.g.every(Number.isFinite) || !P.gateOkH(Math.round(m.g[2])) || bstate(r).gates.length >= ROOM_GATES) return;
      if (!addOk(p)) return;
      const e = m.g.map(Math.round); if (roomWorld(r) && (!gateOkZ(r.world, e) || P.recInGames(r.world, 'g', e) || bLock(r.world, (e[0] + 0.5) * P.TS, (e[1] + P.gateH(e) / 2) * P.TS, p.otag) || bLock(r.world, (e[3] + 1) * P.TS, e[4] * P.TS, p.otag) || (e.length >= 7 && bLock(r.world, (e[5] + 1) * P.TS, e[6] * P.TS, p.otag)))) return;
      (r.mown || (r.mown = new Map())).set('g,' + e.slice(0, 5).join(','), p.otag >>> 0);   // (the same rule every device uses: no gate, and no plate of one, in a no-build circle)
      bstate(r).gates.push(e); owAdd(bstate(r), 'g', e, p.otag >>> 0); worldAdd.gate(r, e); try { const gw = roomWorld(r), gd = gw && gw.doors[gw.doors.length - 1]; if (gd && gd.x === e[0] && gd.y === e[1]) P.doorShut(gw, gd, null); } catch (er) {}   /* (v290: a crate, ball or spring pushed into its doorway while its button was being placed is put out, never left inside the shut gate) */ broadcast(r, { t: 'pgate', g: e, o: p.otag >>> 0 }, p);
    } else if (m.t === 'padd' || m.t === 'pcp') {   // somebody built something in a friend's world: everyone there gets it
      try { if (p.room) ocNote(p.room, p); } catch (x) {}
      if (noBuild(p)) { buildNo(p); return; }   // (an admin stopped this player building)
      const r = p.room; if (!bstate(p.room)) return;
      if (!addOk(p)) { if (m.t === 'padd' && Number.isFinite(m.x) && Number.isFinite(m.y)) send(p, { t: 'pno', k: m.k | 0, x: Math.round(m.x), y: Math.round(m.y), fast: 1 }); return; }   // (faster than anybody builds by hand: that one is not built, and the builder's device is told so, so it takes it back at once instead of keeping something this world does not have)
      if (m.t === 'padd') {
        const k = m.k | 0; if (k < 0 || k > P.KINDS_MAX || !Number.isFinite(m.x) || !Number.isFinite(m.y)) return;
        if (P.kindOff(mods.pub, k)) { send(p, { t: 'pno', k, x: Math.round(m.x), y: Math.round(m.y), off: 1 }); return; }   /* (v278: the key holder turned this thing off for everybody) */
        if (roomWorld(r) && (P.zoneP(r.world, m.x, m.y, P.TS * 0.6, p.otag >>> 0) || bLock(r.world, m.x, m.y, p.otag) || (!(TEST_HOOKS && process.env.TEST_ELV_PUT) && P.elvBox(r.world, m.x, m.y, P.propDims(k).hw || P.propDims(k).r, P.propDims(k).half)))) {   /* (TEST_ELV_PUT: tests only, a stack set straight on a deck) */ send(p, { t: 'pno', k, x: Math.round(m.x), y: Math.round(m.y) }); return; }   /* (v266: never in an elevator's shaft) */
        { // a fair share for everybody: each player in the world always has room for their share of crates, balls and springs of their own; past that they may go on building only while that leaves every other player here their share
          const B = bstate(r), own = owCounts(B, 'p', 'props'), mine = own.get(p.otag >>> 0) || 0; let used = B.props.length, keep = 0;   // (counted from who really built each one, so leaving and coming back changes nothing)
          for (const e of B.dels) if (e[0] === 'b') used--;
          const share = propShare(r); for (const q of r.players.values()) if (q !== p) keep += Math.max(0, share - (own.get(q.otag >>> 0) || 0));
          const free = p.admin;   // (an owner, a dev, or someone given no building limits: only the world's own limit)
          if (B.props.length >= ROOM_PROPS * 2 || used >= ROOM_PROPS || (!free && mine >= share && used + keep >= ROOM_PROPS)) { send(p, { t: 'pno', k, x: Math.round(m.x), y: Math.round(m.y), full: used >= ROOM_PROPS ? 1 : 0 }); return; }
        }
        const e = [k, Math.round(m.x), Math.round(m.y)]; bstate(r).props.push(e); owAdd(bstate(r), 'p', e, p.otag >>> 0); const nd = worldAdd.prop(r, e), nu = nd ? nd.uid : undefined; if (nd) { nd.ownPub = p.pub; nd.ownTag = p.otag >>> 0; } { const B = bstate(r); (B.po || (B.po = {}))[e.join(',')] = p.otag >>> 0; } broadcast(r, { t: 'padd', k: e[0], x: e[1], y: e[2], u: nu, o: p.otag >>> 0 }, p); if (nu !== undefined) send(p, { t: 'puid', k: e[0], x: e[1], y: e[2], u: nu });   // (the server's name for it goes to everyone, so two things put down on the very same spot can never be mixed up)
      } else {
        if (!Number.isFinite(m.x) || !Number.isFinite(m.y) || bstate(r).cps.length >= ROOM_CPS) return;
        if (r.world && bLock(r.world, (m.x + 0.5) * P.TS, m.y * P.TS, p.otag)) return;
        if (r.world && P.recInGames(r.world, 'c', [Math.round(m.x), Math.round(m.y)])) return;   // (v238: not in a mini game)
        (r.mown || (r.mown = new Map())).set('c,' + Math.round(m.x) + ',' + Math.round(m.y), p.otag >>> 0);
        const e = [Math.round(m.x), Math.round(m.y)], B = bstate(r); owDiff(B, () => P.addCancel(B, 'c', e[0], e[1])); B.cps.push(e); owAdd(B, 'c', e, p.otag >>> 0); broadcast(r, { t: 'pcp', x: e[0], y: e[1], o: p.otag >>> 0 }, p);
      }
    } else if (m.t === 'find') {
      const now = Date.now(); if (now - p.lastFind < 250) return; p.lastFind = now;
      if (now - findBudget.at > 1000) findBudget = { n: 0, at: now }; if (++findBudget.n > 30) { p.lastFind = now - 250 + 600; return; }   // (each search looks through everybody: at most 30 a second for the whole server)
      const raw = String(m.q == null ? '' : m.q).trim().slice(0, 12), q = raw.toLowerCase(), qc = raw.toUpperCase().replace(/^#/, ''), mine = links.get(p.pub), out = [];
      const browse = !raw;   // nothing typed: everybody who has played (online first, then the most recent). Typing searches by name or friend number.
      known.forEach((k, pub) => {
        if (pub === p.pub) return;
        const code = codeFor(pub), q2 = byPub.get(pub), on = live(q2) ? (q2.room || true) : null, nm = q2 ? q2.name : k.name, last = on ? now : k.last;
        if (!nm || (!k.played && !on) || (!on && k.last < Date.now() - STALE_MS && !(mine && mine.has(pub)))) return;   // (and nobody who has been away for a month: they are only still there for their friends)   // (only people who have really played: somebody who opened the page for a moment is not listed)
        if (blocked(p.pub, pub)) return;   // (nobody you blocked, and nobody who blocked you)
        const sh = shareOf(pub), linked = !!(mine && mine.has(pub));
        if (!browse && !(nm.toLowerCase().indexOf(q) >= 0 || code === qc || code.indexOf(qc) === 0 && qc.length >= 3)) return;
        out.push({ pub, code, name: nm, color: q2 ? q2.color : k.color, color2: q2 ? q2.color2 : (k.color2 || '#ffffff'), pat: q2 ? q2.pat | 0 : (k.pat | 0), b: sh.beat ? k.beat | 0 : -1, on: on && sh.on ? 1 : 0, hid: sh.on ? 0 : 1, w: on && on !== true && sh.on ? (on.priv ? -1 : on.id) : 0, last: sh.last ? (sh.on ? last : k.last) : 0, here: on && on !== true && on === p.room ? 1 : 0, l: linked ? 1 : 0, fr: sh.fr ? linkSet(pub).size : -1, first: sh.since ? k.first || 0 : 0 });
      });
      out.sort((a, b) => (b.here - a.here) || (b.on - a.on) || (b.last - a.last));   // (somebody who hides when they are on is listed by when they were last seen anyway, without saying)
      send(p, { t: 'found', q: raw, list: out.slice(0, browse ? 120 : 40), n: out.length });
    } else if (m.t === 'treq' || m.t === 'tacc' || m.t === 'tden') {
      if (!p.pub || typeof m.to !== 'string' || !PUB.test(m.to) || m.to === p.pub) return;
      const q = byPub.get(m.to), now = Date.now();
      if (m.t === 'treq') {
        if (now - p.lastReq < 1500) return; p.lastReq = now;
        const kn = known.get(m.to);   // a server that was restarted may have forgotten them; the request still waits for them
        const tn = q ? q.name : kn ? kn.name : String(m.nm || '').replace(/[^\w .\-]/g, '').slice(0, 12);
        if (linkSet(p.pub).has(m.to)) return;
        if (blocked(p.pub, m.to)) { send(p, { t: 'tsent', pub: m.to, name: tn, off: 1 }); return; }   // (blocked: it goes nowhere, and nobody is told why)
        if (linkSet(p.pub).size >= MAX_LINKS) return send(p, { t: 'tno', pub: m.to, name: tn, why: 'mine' });
        if (linkSet(m.to).size >= MAX_LINKS) return send(p, { t: 'tno', pub: m.to, name: tn, why: 'theirs' });
        let n = 0, inN = 0; pend.forEach((v, k) => { if (k.indexOf(p.pub + '>') === 0) n++; else if (k.slice(17) === m.to) inN++; }); if (n >= 20) return;
        if (inN >= 60) { send(p, { t: 'tsent', pub: m.to, name: tn, off: live(q) ? 0 : 1 }); return; }   // (somebody with a pile of requests waiting: no more for now, and the sender is not told)
        const back = m.to + '>' + p.pub;
        if (pend.has(back)) {   // they had already asked you: that is a yes from both sides
          pend.delete(back); addLink(p.pub, m.to);
          const gp = gone.get(p.pub), gq = gone.get(m.to); if (gp) gp.delete(m.to); if (gq) gq.delete(p.pub);
          send(p, { t: 'tok', pub: m.to }); sendLinks(p);
          if (live(q)) { send(q, { t: 'tres', list: [{ pub: p.pub, code: codeFor(p.pub), name: p.name, ok: 1, t: now }] }); sendLinks(q); }
          else { let l = news.get(m.to); if (!l) news.set(m.to, l = []); l.push({ p: p.pub, ok: 1, t: now }); if (l.length > 30) l.shift(); }
          return;
        }
        pend.set(p.pub + '>' + m.to, { t: now }); linksDirty = true;
        if (live(q)) send(q, { t: 'treq', pub: p.pub, code: codeFor(p.pub), name: p.name, color: p.color, color2: p.color2, pat: p.pat | 0 });
        send(p, { t: 'tsent', pub: m.to, name: tn, off: live(q) ? 0 : 1 });
        pushTo(m.to, 'r', [(p.name || 'Someone') + ' wants to be your friend', 'Open ballpit.party to answer'], 'req-' + p.pub);
      } else {
        const k = m.to + '>' + p.pub, pr = pend.get(k);
        if (blocked(p.pub, m.to)) { pend.delete(k); return; }
        if (!pr || Date.now() - pr.t > REQ_TTL) { pend.delete(k); return send(p, { t: 'tno', pub: m.to, why: 'old' }); }
        pend.delete(k); linksDirty = true;
        const tell = ok => { if (live(q)) send(q, { t: 'tres', list: [{ pub: p.pub, code: codeFor(p.pub), name: p.name, ok, t: Date.now() }] }); else { let l = news.get(m.to); if (!l) news.set(m.to, l = []); l.push({ p: p.pub, ok, t: Date.now() }); if (l.length > 30) l.shift(); linksDirty = true; } pushTo(m.to, 'r', [(p.name || 'Someone') + (ok ? ' accepted your friend request' : ' said not now to your friend request'), ok ? 'You are friends now' : 'Open ballpit.party to see'], 'ans-' + p.pub); };   // the one who asked sees the answer now, or the next time they are on
        if (m.t === 'tden') { tell(0); return; }
        if (linkSet(p.pub).size >= MAX_LINKS || linkSet(m.to).size >= MAX_LINKS) return send(p, { t: 'tno', pub: m.to, why: 'full' });
        addLink(p.pub, m.to);
        const gp = gone.get(p.pub), gq = gone.get(m.to); if (gp) gp.delete(m.to); if (gq) gq.delete(p.pub);
        send(p, { t: 'tok', pub: m.to }); sendLinks(p);
        tell(1); if (live(q)) sendLinks(q);
      }
    } else if (m.t === 'psub') {   // this device wants notifications: where to reach it, and which kinds
      if (!p.pub || !m.sub || typeof m.sub !== 'object' || !m.sub.keys || typeof m.sub.endpoint !== 'string' || !okPushUrl(m.sub.endpoint)) return;
      const k1 = unb64u(m.sub.keys.p256dh || ''), k2 = unb64u(m.sub.keys.auth || ''); if (k1.length !== 65 || k1[0] !== 4 || k2.length !== 16) return;
      if (!pushSubs.has(p.pub) && pushSubs.size >= 8000) return;
      const pr = m.prefs && typeof m.prefs === 'object' ? m.prefs : {};
      const ent = { ep: m.sub.endpoint, p: b64u(k1), a: b64u(k2), f: pr.f ? 1 : 0, r: pr.r ? 1 : 0, i: pr.i ? 1 : 0, m: pr.m ? 1 : 0, e: pr.e ? 1 : 0, d: pr.d === 0 ? 0 : 1, s: pr.s === undefined ? (pr.i ? 1 : 0) : (pr.s ? 1 : 0), j: pr.j === 0 ? 0 : 1, b: pr.b === 0 ? 0 : 1, g: pr.g === 0 ? 0 : 1, x: pr.x ? 1 : 0, mu: Array.isArray(pr.mu) ? pr.mu.filter(x => typeof x === 'string' && PUB.test(x)).slice(0, 500) : [], mm: Array.isArray(pr.mm) ? pr.mm.filter(x => typeof x === 'string' && PUB.test(x)).slice(0, 500) : [], q: cleanQuiet(pr.q), t: Date.now() };
      pushSubs.set(p.pub, ent); linksDirty = true;
      for (const f of linkSet(p.pub)) { const q = byPub.get(f); if (q && live(q)) send(q, { t: 'fsub', pub: p.pub, s: ent }); }   // (your friends' devices keep where to reach yours: if this server ever forgets, they tell it again)
      send(p, { t: 'fsubs', l: [...linkSet(p.pub)].filter(f => pushSubs.has(f)).slice(0, 64).map(f => [f, pushSubs.get(f)]) });
    } else if (m.t === 'fsubs') {   // a player's device says where to reach friends' devices that this server has forgotten (after a restart with nothing saved)
      if (!p.pub || !Array.isArray(m.l)) return;
      const mine = linkSet(p.pub), cl = claimsOf.get(p.pub) || new Set();
      for (const e of m.l.slice(0, 64)) {
        if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || !PUB.test(e[0]) || pushSubs.has(e[0]) || !(mine.has(e[0]) || cl.has(e[0]))) continue;
        const s = e[1]; if (!s || typeof s !== 'object' || typeof s.ep !== 'string' || !okPushUrl(s.ep)) continue;
        const k1 = unb64u(String(s.p || '')), k2 = unb64u(String(s.a || '')); if (k1.length !== 65 || k1[0] !== 4 || k2.length !== 16 || pushSubs.size >= 8000) continue;
        pushSubs.set(e[0], { ep: s.ep, p: b64u(k1), a: b64u(k2), f: s.f ? 1 : 0, r: s.r ? 1 : 0, i: s.i ? 1 : 0, m: s.m ? 1 : 0, mu: Array.isArray(s.mu) ? s.mu.filter(x => typeof x === 'string' && PUB.test(x)).slice(0, 500) : [], q: cleanQuiet(s.q), t: Date.now(), u: 1 }); linksDirty = true;   // (u: handed in by somebody else's device, so not proven to be theirs: until their own device sends it again, its notifications never say who or what)
      }
    } else if (m.t === 'devw') {   // dev mode: this game wants to hear when nobody is playing, while it is open
      p.devEmpty = !!m.on && !!p.role;
    } else if (m.t === 'vis') {   // this page is in the background (or back): while it is, the server sends notifications as pushes
      p.hidden = m.h ? 1 : 0;
    } else if (m.t === 'punsub') {
      if (p.pub && pushSubs.delete(p.pub)) linksDirty = true;
    } else if (m.t === 'rack') {   // your device has shown you the answers it was sent
      if (p.pub && news.delete(p.pub)) linksDirty = true;
    } else if (m.t === 'unl') {
      if (!p.pub || typeof m.to !== 'string' || !PUB.test(m.to)) return;
      const had = linkSet(p.pub).has(m.to);
      dropLink(p.pub, m.to);
      const cp = claimsOf.get(p.pub); if (cp) cp.delete(m.to);
      if (had) {
        const q = byPub.get(m.to);
        if (q) { send(q, { t: 'unl', gone: [p.pub], name: p.name }); const cq = claimsOf.get(m.to); if (cq) cq.delete(p.pub); sendLinks(q); }
        else { let g = gone.get(m.to); if (!g) gone.set(m.to, g = new Set()); if (g.size < 50) g.add(p.pub); }
      }
      sendLinks(p);
    } else if (m.t === 'info') {
      { const now = Date.now(); p.infT = (p.infT || []).filter(t => now - t < 10000); if (p.infT.length >= 20) return; p.infT.push(now); }   // (a name or a look changed: twenty times in ten seconds is plenty)
      const want = cleanName(m.name) || p.name, left = setName(p, want); nameAchCheck(p);
      send(p, { t: 'name', name: p.name, left, denied: want !== p.name ? 1 : 0 });
      p.color = cleanColor(m.color, p.color); p.color2 = cleanColor(m.color2, p.color2); p.pat = cleanPat(m.pat);
      if (p.room) ocTouch(p.room, p);
      if (p.pub && known.get(p.pub)) { known.get(p.pub).color = p.color; known.get(p.pub).color2 = p.color2; known.get(p.pub).pat = p.pat | 0; if (m.beat != null) known.get(p.pub).beat = Math.max(0, Math.min(999, m.beat | 0)); if (cleanBs(m.bs)) known.get(p.pub).bs = cleanBs(m.bs); knownDirty = true; }
      if (p.pub) for (const b of linkSet(p.pub)) { const q = byPub.get(b); if (q) sendLinks(q); }
      if (p.room) broadcast(p.room, infoOf(p), p);
    } else if (m.t === 'bots') {   // the host switches the bots in their private world on or off
      const r = p.room; if (!r || !r.priv || r.priv.owner !== p.id) return;
      r.botsOn = false; if (m.fill !== undefined) r.fill = fillOf(m.fill); r.botT = Math.min(r.botT || 0, 0.5);   // (the bots come or go to match at once)
    } else if (m.t === 'rules') {   // the host of a private world changes its game settings ("no cheats", unlimited coins): everyone there is told
      const r = p.room; if (!r || !r.priv || r.priv.owner !== p.id) return;
      if (m.nc !== undefined) r.noCheats = !!m.nc; if (m.ul !== undefined) r.unl = !!m.ul; if (m.mb !== undefined) r.mgb = !!m.mb; if (m.sh !== undefined) r.sh = m.sh !== 0; if (m.hf !== undefined) r.hf = !!m.hf; if (m.dy !== undefined) r.dy = dyOf(m.dy); if (m.mo !== undefined) r.mo = moOf(m.mo); if (m.jk !== undefined) r.jk = jkOf(m.jk); broadcast(r, { t: 'rules', nc: r.noCheats ? 1 : 0, ul: r.unl ? 1 : 0, mb: r.mgb ? 1 : 0, sh: r.sh === false ? 0 : 1, dy: r.dy || undefined, mo: r.mo === null || r.mo === undefined ? undefined : r.mo, jk: r.jk });
    } else if (m.t === 'gift') {   // coins and diamonds from one player to another in the same world (the giver's device takes them off first)
      const gid = typeof m.gid === 'string' && /^[a-z0-9]{6,16}$/.test(m.gid) ? m.gid : '', c = Math.max(0, Math.min(1e6, Math.floor(+m.c || 0))), g = Math.max(0, Math.min(1e4, Math.floor(+m.g || 0)));   // (never more than a million coins and ten thousand diamonds at once)
      const seen = p.pub ? (giftSeen.get(p.pub) || (giftSeen.set(p.pub, []), giftSeen.get(p.pub))) : [];
      if (gid && seen.includes(gid)) { send(p, { t: 'giftok', gid, c, g }); return; }   // (sent again after a lost answer: it already went)
      const r = p.room, q = r ? r.players.get(m.to | 0) : null;
      if (!r || !addOk(p) || !q || q === p || !(c + g) || (typeof m.toPub === 'string' && m.toPub && q.pub !== m.toPub) || (p.pub && q.pub && blocked(p.pub, q.pub))) { send(p, { t: 'giftno', gid, c, g }); return; }   // (not there any more: the giver gets it all back)
      const rec = { gid: gid || dmNewId(), n: p.name || '', c, g, w: r.priv ? 'v' : 'p', idx: r.priv ? (r.priv.idx | 0) : -1, at: Date.now() };
      if (q.pub) { const l = giftBox.get(q.pub) || []; l.push(rec); giftBox.set(q.pub, l.slice(-200)); giftDirty = true; }   // (kept until their device says it has them)
      send(q, { t: 'gift', from: p.id, name: p.name, c, g, gid: rec.gid, w: rec.w, idx: rec.idx }); if (q.pub) pushTo(q.pub, 'g', [(p.name || 'Someone') + ' sent you a gift', [c ? c + ' coins' : '', g ? g + ' diamonds' : ''].filter(Boolean).join(' and ')], 'gift-' + p.pub, p.pub);
      if (gid) { seen.push(gid); if (seen.length > 200) seen.shift(); }
      send(p, { t: 'giftok', to: q.id, gid, c, g });
    } else if (m.t === 'giftack') {   // their device has the coins: done
      if (!p.pub || typeof m.gid !== 'string') return; const l = giftBox.get(p.pub); if (!l) return; const n = l.filter(x => x.gid !== m.gid); if (n.length !== l.length) { giftDirty = true; if (n.length) giftBox.set(p.pub, n); else giftBox.delete(p.pub); }
    } else if (m.t === 'invseen') {   // the invitation popped up on their screen
      if (!p.pub || typeof m.pub !== 'string') return; const hp = byPub.get(m.pub), r = hp && hp.room; if (r && r.priv) (r.priv.seen || (r.priv.seen = new Set())).add(p.pub);
    } else if (m.t === 'sync') {   // back on screen (a phone wakes the game up): anything that might have been missed while it was asleep comes again
      if (!p.pub || !live(p)) return; const now = Date.now(); if (now - (p.lastSyncAll || 0) < 2000) return; p.lastSyncAll = now;
      sendGifts(p); sendShares(p);
      rooms.forEach(r => { if (r.priv && r !== p.room && r.priv.invited && r.priv.invited.has(p.pub) && (r.priv.keep.has(p.pub) || r.priv.once.has(p.pub) || !(r.priv.seen && r.priv.seen.has(p.pub))) && !(r.priv.seen && r.priv.seen.has(p.pub))) send(p, { t: 'inv', pub: r.priv.hostPub, name: (byPub.get(r.priv.hostPub) || {}).name || '', idx: r.priv.idx }); });   // (an invitation that never showed: it comes again)
      pend.forEach((v, k) => { if (k.slice(17) !== p.pub || Date.now() - v.t > REQ_TTL) return; const from = k.slice(0, 16), pi = peerInfo(from); send(p, { t: 'treq', pub: from, code: pi.code, name: pi.name, color: pi.color, color2: pi.color2, pat: pi.pat, again: 1 }); });
    } else if (m.t === 'text') {   // a chat message: anything up to 200 characters, to everyone in your world
      const r = p.room; if (!r || typeof m.s !== 'string' || p.noChat) return; const txt = m.s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''); if (!txt) return;   // (200 characters at most, and never half an emoji)
      { const why = P.piiCheck(txt); if (why) { send(p, { t: 'pii', why }); return; } }   // (phone numbers, emails, addresses, links and other apps never go out)
      const now = Date.now(); p.txT = (p.txT || []).filter(t => now - t < 10000); if (p.txT.length >= 6) { send(p, { t: 'texthold' }); return; } p.txT.push(now);   // (no more than 6 messages in 10 seconds)
      /* (v269) the public world is for meeting people, not for talking to strangers: what you type there goes only to your friends who are in it (both of you have
         to be each other's friend). A private game is friends only anyway, so everybody in it gets it. Emojis are still for everyone. */
      const tmsg = { t: 'text', id: p.id, pub: p.pub, name: p.name, color: p.color, dv: dvOf(p), s: txt, at: now }; let seenBy = false;
      if (r.priv || CHAT_ALL) { bcastFrom(r, p, tmsg); seenBy = seenInRoom(p, r); }
      else { const s = JSON.stringify(tmsg); for (const q of r.players.values()) if (q !== p && q.ws.readyState === 1 && !q.noChat && friendsBoth(p.pub, q.pub) && !blocked(p.pub, q.pub)) { q.ws.send(s); if (seesFrom(q, p, true)) seenBy = true; } }
      try { if (seenBy) chatAchCheck(p, txt, r.priv ? 'priv' : 'pub'); } catch (e) {}   // (v250: public or private, as each achievement says; v254: only with somebody there to see it)
      if (r.bots && r.bots.length) { const k = P.askKind('text', txt); if (k) roomCtx(r).asks.push({ kind: k, x: p.x, y: p.y, id: p.id }); }
    } else if (m.t === 'dm') {   // a message to one friend, from anywhere (a game or the main menu): only to a friend, never to or from someone blocked, and never with personal info
      if (!p.pub || !live(p) || typeof m.to !== 'string' || !PUB.test(m.to) || typeof m.s !== 'string') return;
      const txt = m.s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''); if (!txt) return;   // (200 characters at most, and never half an emoji)
      const mid = typeof m.id === 'string' && /^[a-z0-9]{6,16}$/.test(m.id) ? m.id : '', ids = mid ? (dmSeen.get(p.pub) || (dmSeen.set(p.pub, []), dmSeen.get(p.pub))) : null;
      if (mid && ids.includes(mid)) { send(p, { t: 'dmok', to: m.to, s: '', at: Date.now(), c: m.c | 0, id: mid, q: 0 }); return; }   // (sent again after a lost answer: it already went once)
      const isFr = (a, b) => linkSet(a).has(b) || (claimsOf.get(a) || new Set()).has(b);   // (friends by the server's list, or by yours while it learns them back after a restart)
      if (!isFr(p.pub, m.to) || blocked(p.pub, m.to)) { send(p, { t: 'dmno', to: m.to, why: 'friend', c: m.c | 0, id: mid }); return; }
      if (p.noChat || noChatOf(m.to)) { send(p, { t: 'dmno', to: m.to, why: 'nochat', c: m.c | 0, id: mid }); return; }   // (v249: either of them has chat off)
      { const why = P.piiCheck(txt); if (why) { send(p, { t: 'pii', why, to: m.to, c: m.c | 0, id: mid }); return; } }
      const now = Date.now(); p.dmT = (p.dmT || []).filter(t => now - t < 10000); if (p.dmT.length >= 30) { send(p, { t: 'dmno', to: m.to, why: 'slow', c: m.c | 0, id: mid }); return; } p.dmT.push(now);   // (messages to friends: a lot at once is fine, just not a flood)
      const q = byPub.get(m.to), here = live(q);
      if (!here && !dmQueue(m.to, p.pub, p.name, txt, now, mid || (m._xid = dmNewId()))) { send(p, { t: 'dmno', to: m.to, why: 'full', c: m.c | 0, id: mid }); return; }
      if (mid) { ids.push(mid); if (ids.length > 300) ids.shift(); }   // (not on: kept for them until they come back)
      pairOf(p.pub, m.to).m = now; linksDirty = true;
      const xid = mid || m._xid || dmNewId(); dmKeep(p.pub, m.to, { f: p.pub, s: txt, at: now, id: xid });   // (kept for good, for every device of both)
      if (here) send(q, { t: 'dm', from: p.pub, name: p.name, color: p.color, dv: dvOf(p), s: txt, at: now, id: xid });
      send(p, { t: 'dmok', to: m.to, s: txt, at: now, c: m.c | 0, id: mid, q: here ? 0 : 1 });
      try { if (here && seesFrom(q, p, false)) chatAchCheck(p, txt, 'priv'); } catch (e) {}   // (v250: a message to a friend is a private chat; v254: only when that friend is on to see it)
      if (isFr(m.to, p.pub)) pushTo(m.to, 'd', [p.name || 'A friend', txt], 'dm-' + p.pub, p.pub);   // (only reaches them if they are away from the game, and only from somebody they have as a friend too)
    } else if (m.t === 'dmclr') {   // (v243) wipe the chat with one friend, for both of you, on every device: what was kept, and what is still waiting for them
      if (!p.pub || !live(p) || typeof m.to !== 'string' || !PUB.test(m.to) || m.to === p.pub) return;
      const now = Date.now(); if (now - (p.lastClr || 0) < 1500) return; p.lastClr = now;
      const isFr = linkSet(p.pub).has(m.to) || (claimsOf.get(p.pub) || new Set()).has(m.to); if (!isFr) return;
      dmHist.delete(pairKey(p.pub, m.to)); dmhDirty = true;
      for (const [a, b] of [[m.to, p.pub], [p.pub, m.to]]) { const l = dmBox.get(a); if (!l) continue; const n = l.filter(x => x.f !== b); if (n.length !== l.length) { dmDirty = true; if (n.length) dmBox.set(a, n); else dmBox.delete(a); } }
      pairOf(p.pub, m.to).c = now; linksDirty = true;
      send(p, { t: 'dmclr', w: m.to, at: now, me: 1 }); const q = byPub.get(m.to); if (live(q)) send(q, { t: 'dmclr', w: p.pub, at: now, name: p.name });
    } else if (m.t === 'dmsync') {   // catching up: every message with your friends since the newest one this device has
      if (!p.pub || !live(p)) return; const now = Date.now(); if (now - (p.lastSync || 0) < 1500) return; p.lastSync = now;
      const since = Math.max(0, +m.since || 0), cl = claimsOf.get(p.pub) || new Set(), fr = new Set([...linkSet(p.pub), ...cl]), out = [];
      for (const w of fr) { if (blocked(p.pub, w)) continue; const l = dmHist.get(pairKey(p.pub, w)); if (!l) continue; for (let i = l.length - 1; i >= 0 && l[i].at > since; i--) out.push({ w, f: l[i].f, s: l[i].s, at: l[i].at, id: l[i].id }); }
      out.sort((a, b) => a.at - b.at); const clr = {}; for (const w of fr) { const v = pairT.get(pairK(p.pub, w)); if (v && v.c) clr[w] = v.c; } send(p, { t: 'dmsync', list: out.slice(-600), now, clr });   // (v243: chats wiped since: gone from this device too)
    } else if (m.t === 'fogput') {   // (v266b) a device's own shroud for a map, kept for its friends (see fogBox)
      if (!p.pub) return; const now = Date.now(); p.fogN = (p.fogT && now - p.fogT < 10000) ? (p.fogN | 0) + 1 : 1; if (!p.fogT || now - p.fogT >= 10000) p.fogT = now; if (p.fogN > 80) return;
      if (typeof m.d !== 'string' || m.d.length > 60000 || !/^[0-9a-z.]*$/.test(m.d) || ![m.sd, m.w, m.h, m.y0, m.y1].every(Number.isFinite) || m.w < 1 || m.h < 1 || m.w > 4000 || m.h > 4000 || !(m.y1 > m.y0)) return;
      let pm = fogBox.get(p.pub); if (!pm) { pm = new Map(); fogBox.set(p.pub, pm); } const key = (m.sd | 0) + ':' + (m.w | 0) + 'x' + (m.h | 0); let e = pm.get(key);
      if (!e || m.first) { if (e) fogChars -= fogLen(e); e = { t: now, b: [] }; pm.set(key, e); if (pm.size > FOG_PER) { const old = [...pm.entries()].sort((a, b) => a[1].t - b[1].t)[0]; fogChars -= fogLen(old[1]); pm.delete(old[0]); } }
      if (fogLen(e) + m.d.length > FOG_ONE) return; e.t = now; e.b.push([m.y0 | 0, m.y1 | 0, m.d]); fogChars += m.d.length; fogDirty = true; fogTrim();
    } else if (m.t === 'fogask' || m.t === 'fogdat') {   // (v266) friends in the same world share what each has uncovered of the shroud: one asks, the friends there send theirs in bands (each under the message limit), straight through
      const r = p.room; if (!r || !p.pub) return; const isFr = (a, b) => a && b && (linkSet(a).has(b) || (claimsOf.get(a) || new Set()).has(b));
      const now = Date.now(); p.fogN = (p.fogT && now - p.fogT < 10000) ? (p.fogN | 0) + 1 : 1; if (!p.fogT || now - p.fogT >= 10000) p.fogT = now; if (p.fogN > 80) return;   // (a share is a few dozen parts at most)
      if (m.t === 'fogask') { if (!Number.isFinite(m.s)) return; const here = new Set(); for (const q of r.players.values()) if (q !== p && q.pub && isFr(p.pub, q.pub) && isFr(q.pub, p.pub)) { here.add(q.pub); send(q, { t: 'fogask', from: p.id, s: m.s | 0 }); }
        /* (v266b) and what friends not here (or on another of your devices) uncovered on this map before: kept by the server, newest first, a dozen friends at most */
        if (Number.isFinite(m.sd) && Number.isFinite(m.w) && Number.isFinite(m.h) && now - (p.fogAskT || 0) > 8000) { p.fogAskT = now; const key = (m.sd | 0) + ':' + (m.w | 0) + 'x' + (m.h | 0), got = [];
          for (const f of [p.pub, ...linkSet(p.pub)]) { if (here.has(f) || (f !== p.pub && !isFr(f, p.pub))) continue; const e = fogBox.get(f) && fogBox.get(f).get(key); if (e && now - e.t < FOG_KEEP_MS) got.push(e); }
          got.sort((a, b) => b.t - a.t); for (const e of got.slice(0, 12)) for (const q of e.b) send(p, { t: 'fogdat', s: m.s | 0, sd: m.sd | 0, w: m.w | 0, h: m.h | 0, y0: q[0], y1: q[1], d: q[2] }); }
        return; }
      if (typeof m.d !== 'string' || m.d.length > 60000 || !/^[0-9a-z.]*$/.test(m.d) || ![m.s, m.w, m.h, m.y0, m.y1].every(Number.isFinite)) return;
      const q = [...r.players.values()].find(o => o.id === m.to); if (!q || !q.pub || !isFr(p.pub, q.pub) || !isFr(q.pub, p.pub)) return;
      send(q, { t: 'fogdat', s: m.s | 0, w: m.w | 0, h: m.h | 0, y0: m.y0 | 0, y1: m.y1 | 0, d: m.d });
    } else if (m.t === 'elvp') {   // (v255) an elevator's button: only somebody right by it. v257: one press, one trip to the other end, for everybody in the world
      const r = p.room, w = r && r.world; if (!w || !w.elv || !Number.isFinite(m.u)) return;
      const now = Date.now(); if (now - (p.elvT || 0) < 300) return; p.elvT = now;
      const e = w.elv.find(o => o.uid === (m.u >>> 0) && !o.gone); if (!e) return; const bi = Math.max(0, Math.min(e.btns.length - 1, m.s | 0)), B = e.btns[bi], at = P.elvBtnEnd(e, bi);
      const near = (x, y, k) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - (B[0] + 0.5) * P.TS) <= k * P.TS && Math.abs(y - B[1] * P.TS) <= k * P.TS;
      if (!near(p.x, p.y, 3) && !(near(+m.x, +m.y, 1.5) && Math.abs(+m.x - p.x) < 10 * P.TS && Math.abs(+m.y - p.y) < 10 * P.TS)) { send(p, { t: 'elvs', l: [[e.uid, ...P.elvRun(e)]] }); return; }   // (too far from it: this device is told how it really is. v308: or where the device says it was when it pressed, if that is right by it and near where it was last told: on a bad connection the last word of where it is can be a moment old)
      const t = Number.isFinite(m.t0) ? Math.max(now - 700, Math.min(now, m.t0)) : now;   // (the moment their screen started it, if it is not long ago: so the platform is where they saw it)
      const run = P.elvPress(w, e, at, t); if (!run) { send(p, { t: 'elvs', l: [[e.uid, ...P.elvRun(e)]] }); return; }   /* (v257: already on its way: nothing changes, and this device is told how it really is) */ broadcast(r, { t: 'elvs', l: [[e.uid, ...run]] });
    } else if (m.t === 'btnp') {   /* (v312) a gate's red button, pressed on a device: which one (i) and where the device was (x, y). Taken if that is right on it and near where this player was last heard of, as an elevator's press: on a bad connection the positions that went over it can come late and all at once, and the server never saw the player on it */
      const r = p.room, w = r && r.world; if (!w || !Array.isArray(w.btns) || p.dead || !Number.isInteger(m.i) || !rateOk(p, 'btnp', 12, 3000)) return;
      const q = w.btns[m.i]; if (!q || q.on || q.cool > 0) return;   /* (pressed already, or just popped back up: nothing changes) */
      const TS = P.TS, x0 = q.x * TS - P.R, x1 = (q.x + 1) * TS + P.R, fy = q.y * TS;
      const by = (x, y, k) => Number.isFinite(x) && Number.isFinite(y) && x > x0 - k && x < x1 + k && y + P.R >= fy - 12 - k && y + P.R <= fy + 10 + k;
      if (!by(p.x, p.y, 2 * TS) && !(by(+m.x, +m.y, 0) && Math.abs(+m.x - p.x) < 10 * TS && Math.abs(+m.y - p.y) < 10 * TS)) return;
      q.on = true; q.t = 1; q.pT = Date.now(); q.left = P.BTN_T; q.rf = ((q.rf || 0) + 1) % 1000;   /* (the same as a press seen by the server itself, in P.stepSwitches: its gates open at the next step and everybody is told) */
    } else if (m.t === 'gifted') {   /* (v283) their device has just given them a once-a-game gift in this public game */
      const r = p.room; if (!r || r.priv || !p.pub || typeof m.k !== 'string' || !GF_OK.test(m.k)) return; const g = r.gf || (r.gf = new Map()), a = g.get(p.pub) || []; if (!a.includes(m.k)) { a.push(m.k); if (a.length > 8) a.shift(); g.set(p.pub, a); }
    } else if (m.t === 'birth') {   /* (v283) when they were born: a year, or the whole date; kid: a parent is setting it up, with a password (kh: the device's hash of it, ks: its salt) */
      if (!p.pub || !rateOk(p, 'birth', 8, 60000)) return; const k = known.get(p.pub); if (!k) return; const T = todayYMD(), y = m.y | 0, mo = m.m | 0, d = m.d | 0;
      if (!bdValid(y, mo, d, T)) { send(p, { t: 'ageno', why: 'date' }); send(p, ageMsg(p.pub)); return; }
      const cur = k.bd, nb = [y, mo, d, 0, 0], teenNow = cur && bdTeen(cur, T), teenNew = bdTeen(nb, T);
      if (cur && cur[0] === y && cur[1] === mo && cur[2] === d && !m.kid === !k.kid && !(m.kid && m.kh)) { send(p, ageMsg(p.pub)); return; }   /* (the same answer again: nothing changes) */
      if (teenNow) { if (k.kid) { if (!(p.kidOpen > Date.now())) { send(p, { t: 'ageno', why: 'lock' }); send(p, ageMsg(p.pub)); return; } }   /* (a parent's lock: only after the password) */
        else if (!(cur[0] === y && !cur[1] && mo)) { send(p, { t: 'ageno', why: 'teen' }); send(p, ageMsg(p.pub)); return; } }   /* (under 18 by their own answer: only the month and day can still be added to a bare year) */
      const chg = !!(cur && cur[1] && (cur[0] !== y || cur[1] !== mo || cur[2] !== d));   /* (v302: a full birthday on record being changed: at most once a month; the first one given, and a day added to a bare year, are not changes) */
      if (chg && k.bdChg && Date.now() - k.bdChg < BD_CHG) { send(p, { t: 'ageno', why: 'month', at: k.bdChg + BD_CHG }); send(p, ageMsg(p.pub)); return; }
      if (mo) { const same = cur && cur[1] === mo && cur[2] === d; nb[3] = same ? cur[3] : Date.now(); nb[4] = same ? cur[4] : (cur && cur[1] ? 1 : 0); }
      k.bd = nb; if (chg) k.bdChg = Date.now();
      if (m.kid && teenNew) { if (typeof m.kh === 'string' && /^[0-9a-f]{64}$/.test(m.kh) && typeof m.ks === 'string' && /^[0-9a-f]{16,64}$/.test(m.ks)) { const ss = crypto.randomBytes(16).toString('hex'); k.kid = { s: m.ks, ss, h: kidHash(m.kh, ss) }; } else if (!k.kid) { k.bd = cur; send(p, { t: 'ageno', why: 'pw' }); send(p, ageMsg(p.pub)); return; } }
      else k.kid = undefined;   /* (not a parent's set-up, or 18 and over: no lock) */
      p.kidOpen = 0; knownDirty = true; linksDirty = true; noChatSet(p, p.wantOff); send(p, Object.assign(ageMsg(p.pub), { set: 1 }));
    } else if (m.t === 'kidpw') {   /* (v283) the parent's password, to change what they set */
      if (!p.pub || !rateOk(p, 'kidpw', 30, 60000)) return; const ok = kidCheck(p.pub, m.kh); if (ok) { p.kidOpen = Date.now() + 10 * 60000; send(p, { t: 'kidok' }); } else send(p, { t: 'kidno', wait: ok === null ? 1 : 0 });
    } else if (m.t === 'chatmode') {   // (v249) chat turned on or off on their device
      noChatSet(p, !!m.off); seeSet(p, m);
    } else if (m.t === 'achq') {   // (v250) the achievements window opened: the list as the server has it now
      if (p.achqT && Date.now() - p.achqT < 3000) return; p.achqT = Date.now(); send(p, { t: 'achc', chat: chatAchInfo() });
    } else if (m.t === 'ach') {   // (v249) achievements this device just got
      if (p.pub && Array.isArray(m.ids)) { const now = Date.now(); if (now - (p.achT0 || 0) > 10000) { p.achT0 = now; p.achN = 0; } if (++p.achN > 30) return; achAdd(p.pub, m.ids.slice(0, 50), false); }   // (30 a 10 seconds at most)
    } else if (m.t === 'prof') {   // everything shown on a player's profile, fresh (yours too)
      if (!p.pub) return; const now = Date.now(); if (now - (p.lastProf || 0) < 150) return; p.lastProf = now;
      const who = m.to === 'me' ? p.pub : m.to; if (typeof who !== 'string' || !PUB.test(who) || !known.has(who)) return;
      if (who !== p.pub && blocked(p.pub, who)) return send(p, { t: 'prof', pub: who, blk: 1 });
      send(p, Object.assign({ t: 'prof', me: who === p.pub ? 1 : 0, friend: linkSet(p.pub).has(who) ? 1 : 0 }, peerInfo(who, who === p.pub ? null : p.pub)));
    } else if (m.t === 'blk') {   // block (or unblock) a player: no requests, messages or chat between you, and you are no longer friends
      { const now = Date.now(); p.bkT = (p.bkT || []).filter(t => now - t < 10000); if (p.bkT.length >= 20) return; p.bkT.push(now); }
      if (!p.pub || typeof m.to !== 'string' || !PUB.test(m.to) || m.to === p.pub) return;
      let b = blocks.get(p.pub); if (!b) blocks.set(p.pub, b = new Set());
      if (m.on) {
        if (b.size >= 200) return; b.add(m.to);
        const had = linkSet(p.pub).has(m.to); dropLink(p.pub, m.to); pend.delete(p.pub + '>' + m.to); pend.delete(m.to + '>' + p.pub);
        const cp = claimsOf.get(p.pub); if (cp) cp.delete(m.to); const cq = claimsOf.get(m.to); if (cq) cq.delete(p.pub);
        if (had) { const q = byPub.get(m.to); if (q) { send(q, { t: 'unl', gone: [p.pub], name: p.name }); sendLinks(q); } else { let g = gone.get(m.to); if (!g) gone.set(m.to, g = new Set()); if (g.size < 50) g.add(p.pub); } }   // (to them it looks like being unfriended: they are not told they were blocked)
      } else b.delete(m.to);
      linksDirty = true; sendLinks(p); sendMe(p);
    } else if (m.t === 'share') {   // what you let other players see (your name and ball are always shown)
      { const now = Date.now(); p.shT = (p.shT || []).filter(t => now - t < 10000); if (p.shT.length >= 10) return; p.shT.push(now); }
      if (!p.pub || !m.s || typeof m.s !== 'object') return; const k = known.get(p.pub); if (!k) return;
      const was = shareOf(p.pub).on; k.share = cleanShare(m.s); knownDirty = true; linksDirty = true; sendMe(p);
      for (const b of linkSet(p.pub)) { const q = byPub.get(b); if (live(q)) { sendLinks(q); if (was !== k.share.on && live(p)) send(q, { t: k.share.on ? 'lon' : 'loff', pub: p.pub, name: p.name, quiet: 1 }); } }
    } else if (m.t === 'finish') {
      if (!p.room) return;
      const sl = rslot(p.room);
      if (m.m !== sl || !p.has || p.fin === sl || (p.pub && p.room.finPub && p.room.finPub.has(p.pub))) return;
      if (p.warpAt && Date.now() - p.warpAt < 4000) { console.log('a finish right after a jump no ball can make was not counted: ' + (p.name || '?')); return; }   // (a page that just put itself at the flag)
      const flag = roomMap(p.room).flag;
      const dx = p.x - flag[0] * maps.TS, dy = p.y - flag[1] * maps.TS;
      if (Math.abs(dx) > 14 * maps.TS || dy > 120 || dy < -400) return;   // must really be at the flag
      p.fin = sl;
      const room = p.room;
      room.finishers.push(p.id); if (p.pub) (room.finPub || (room.finPub = new Map())).set(p.pub, room.finishers.length); if (room.bots && room.bots.length) roomCtx(room).fins.push({ x: p.x, y: p.y });
      broadcast(room, { t: 'fin', id: p.id, name: p.name, rank: room.finishers.length, ms: Math.max(0, Math.min(1e9, +m.ms || 0)) });
    }
  });

  ws.on('close', code => { try { const k = 'c' + code; if (k in DROPS) DROPS[k]++; else DROPS.other++; } catch (e) {}
    clearInterval(rate);
    leave(p);
    const n = (ipCount.get(ip) || 1) - 1;
    if (n <= 0) ipCount.delete(ip); else ipCount.set(ip, n);
  });
  ws.on('error', () => {});
});

/* ---------- timers ---------- */
// Position updates. To keep bandwidth tiny, each player only receives (a) players near them,
// and (b) only those who moved since the last update (or just came into range), as a compact
// binary message: 3 header bytes + 8 bytes per player (x is sent at 2-pixel precision so wide maps fit). If nothing changed, nothing is sent.
let tickN = 0;
const corked = [];
function corkAll(on) {   // everything sent to one player in one update goes out in a single packet instead of several (much less work for the server, the same data)
  if (on) { for (const r of rooms.values()) for (const p of r.players.values()) { const so = p.ws && p.ws._socket; if (so && !so.destroyed) { so.cork(); corked.push(so); } } }
  else { for (const so of corked) { try { so.uncork(); } catch (e) {} } corked.length = 0; }   // (every socket corked is uncorked again, even if its player left meanwhile)
}
function relayTick() {   // (runs right after each world update, in the same packet to each player)
  tickN++;
  // (c) a tiny overview every 2 seconds, so everyone shows up on the map even when they are far away
  if (tickN % 120 === 0) {
    for (const room of rooms.values()) {
      const list = [...room.players.values()];
      if (list.length < 2) continue;
      for (const r of list) {
        if (!r.has || r.ws.readyState !== 1) continue;
        const far = [];
        for (const p of list) if (p !== r && p.has && !p.dead && (Math.abs(p.x - r.x) > RANGE || Math.abs(p.y - r.y) > RANGE)) far.push(p);
        if (!far.length) continue;
        const cap = Math.min(far.length, 120), buf = Buffer.allocUnsafe(3 + cap * 8);
        buf[0] = 2; buf.writeUInt16LE(rslot(room) & 0xFFFF, 1);
        for (let k = 0; k < cap; k++) { const p = far[k]; buf.writeUInt32LE(p.id, 3 + k * 8); buf.writeUInt16LE(Math.max(0, Math.min(65535, (p.x + P.POFF) >> 2)), 7 + k * 8); buf.writeUInt16LE(Math.max(0, Math.min(65535, (p.y + P.POFF) >> 1)), 9 + k * 8); }
        r.ws.send(buf, { binary: true });
      }
    }
  }
  // (d) linked players always receive each other's position, wherever they are
  const inSlot = new Map(); for (const q of byPub.values()) if (q.room && q.has) { const sl = rslot(q.room); let a = inSlot.get(sl); if (!a) inSlot.set(sl, a = []); a.push(q); }   // (who is playing on each map: a player with hundreds of friends only costs as much as the people actually there)
  for (const r of byPub.values()) {
    if (!r.room || r.ws.readyState !== 1) continue;
    const ls = links.get(r.pub); if (!ls || !ls.size) continue;
    const here = inSlot.get(rslot(r.room)) || [], arr = []; let fresh = tickN % 60 === 0;
    if (ls.size <= here.length) { for (const b of ls) { const q = byPub.get(b); if (q && q.room && q.has && rslot(q.room) === rslot(r.room)) { arr.push(q); if (q.moved) fresh = true; } } }
    else for (const q of here) if (q !== r && ls.has(q.pub)) { arr.push(q); if (q.moved) fresh = true; }
    if (arr.length > 200) arr.length = 200;
    if (!arr.length || !fresh) continue;   // (only when somebody moved, plus a heartbeat every second)
    const buf = Buffer.allocUnsafe(3 + arr.length * 12);
    buf[0] = 3; buf.writeUInt16LE(rslot(r.room) & 0xFFFF, 1);
    arr.forEach((q, k) => { const o = 3 + k * 12; buf.writeUInt32LE(parseInt(q.pub.slice(0, 8), 16) >>> 0, o); buf.writeUInt16LE(Math.max(0, Math.min(65535, (q.x + P.POFF) >> 2)), o + 4); buf.writeUInt16LE(q.dead ? 65535 : Math.max(0, Math.min(65534, (q.y + P.POFF) >> 1)), o + 6); buf.writeUInt16LE(q.room.id & 0xFFFF, o + 8); buf.writeInt8(q.dead ? 0 : Math.max(-127, Math.min(127, Math.round((q.rvx === undefined ? q.vx : q.rvx) / 5))), o + 10); buf.writeInt8(q.dead ? 0 : Math.max(-127, Math.min(127, Math.round(q.vy / 20))), o + 11); });
    r.ws.send(buf, { binary: true });
  }
  for (const room of rooms.values()) {
    const list = [...room.players.values()];
    if (list.length < 2) { for (const p of list) { p.moved = false; if (p.hist) p.hist.length = 0; } continue; }
    for (const r of list) {
      if (!r.has || r.ws.readyState !== 1) continue;
      let k = 0; const hits = [];
      for (const p of list) {
        if (p === r || !p.has) continue;
        if (Math.abs(p.x - r.x) > RANGE || Math.abs(p.y - r.y) > RANGE || p.stale) {
          if (r.vis.delete(p.id)) hits.push([p, 1]);   // they moved out of your range: tell the client to hide them (no stale ghosts)
          continue;
        }
        if (p.moved || !r.vis.has(p.id)) { hits.push([p, 0]); r.vis.add(p.id); }
      }
      if (!hits.length) continue;
      let extra = 0; for (const h of hits) if (!h[1] && !h[0].dead && h[0].hist) extra += h[0].hist.length;
      let wide = false; for (const h of hits) { if (((h[0].x + P.POFF) >> 1) > 65535 || h[0].y + P.POFF > 65533) wide = true; if (h[0].hist) for (const q of h[0].hist) if (((q[0] + P.POFF) >> 1) > 65535 || q[1] + P.POFF > 65533) wide = true; }   /* (v264: or that deep) */   /* (v263: someone far along a very wide map: type 11, the same with a 13th byte for the high bits of x) */
      const RL = wide ? 13 : 12, XW = v => Math.max(0, Math.min(0xFFFFF, (v + P.POFF) >> 1)), YW = v => Math.max(0, Math.min(0xFFFFF, Math.round(v) + P.POFF)), HB = (x, y) => ((XW(x) >> 16) & 15) | (((YW(y) >> 16) & 15) << 4), YL = v => { const q = YW(v); return q > 65535 ? q & 0xFFFF : Math.min(65533, q); }, buf = Buffer.allocUnsafe(3 + (hits.length + extra) * RL);
      buf[0] = wide ? 11 : 1; buf.writeUInt16LE(rslot(room) & 0xFFFF, 1);
      for (const h of hits) {
        if (!h[1] && !h[0].dead && h[0].hist) for (const q of h[0].hist) { const o = 3 + k * RL; k++; buf.writeUInt32LE(h[0].id, o); buf.writeUInt16LE(XW(q[0]) & 0xFFFF, o + 4); if (wide) buf[o + 12] = HB(q[0], q[1]); buf.writeUInt16LE(wide ? YL(q[1]) : Math.max(0, Math.min(65533, q[1] + P.POFF)), o + 6); buf.writeInt8(Math.max(-127, Math.min(127, Math.round(q[2] / 5))), o + 8); buf.writeInt8(Math.max(-127, Math.min(127, Math.round(q[3] / 20))), o + 9); buf.writeUInt16LE(q[4] & 0xFFFF, o + 10); }   // per player: id u32, x/2 u16, y u16 (65535 = just died, 65534 = out of range), vx/5 i8, vy/20 i8, time+grounded u16
        const p = h[0], o = 3 + k * RL, gone = h[1] || p.dead; k++;
        buf.writeUInt32LE(p.id, o); buf.writeUInt16LE(XW(p.x) & 0xFFFF, o + 4); if (wide) buf[o + 12] = h[1] || p.dead ? (XW(p.x) >> 16) & 15 : HB(p.x, p.y); buf.writeUInt16LE(h[1] ? 65534 : p.dead ? 65535 : wide ? YL(p.y) : Math.max(0, Math.min(65533, p.y + P.POFF)), o + 6);
        buf.writeInt8(gone ? 0 : Math.max(-127, Math.min(127, Math.round((p.rvx === undefined ? p.vx : p.rvx) / 5))), o + 8);   // (someone pressing against a crate is shown standing against it: never carried on into it)
        buf.writeInt8(gone ? 0 : Math.max(-127, Math.min(127, Math.round(p.vy / 20))), o + 9); buf.writeUInt16LE(p.st & 0xFFFF, o + 10);
      }
      r.ws.send(buf, { binary: true });
    }
    for (const p of list) { p.moved = false; if (p.hist) p.hist.length = 0; }
  }
}
let useRot = 0;
setInterval(() => { useRoll(); const u = Object.assign({}, usage); delete u.days; const msg = JSON.stringify({ t: 'use', u }), all = []; for (const r of rooms.values()) for (const p of r.players.values()) if (p.ws.readyState === 1) all.push(p); if (!all.length) return; for (let k = 0; k < Math.min(4, all.length); k++) all[(useRot + k) % all.length].ws.send(msg); useRot = (useRot + 4) % Math.max(1, all.length); }, 30000).unref();   // (the month's counts go to a few players each time, in turn: their devices hand them back if the server restarts. Each day's highs are kept by the dev's device, from the status page)   // (every player's device keeps a copy of the month's counts)
let lastTickAt = Date.now();
setInterval(() => { const t0 = Date.now(), late = Math.max(0, t0 - lastTickAt - TICK_MS); lastTickAt = t0; const h0 = process.hrtime.bigint();
  corkAll(true); cost.inTick = true; try { simTick(); } catch (e) { errLog('sim error', e); } cost.inTick = false; { const r0 = performance.now(); try { relayTick(); } catch (e) { errLog('relay error', e); } cost.relay += performance.now() - r0; } corkAll(false);
  { const tms = Number(process.hrtime.bigint() - h0) / 1e6; cost.tick += tms; health.tickMs.push(tms); } health.late.push(late); if (health.tickMs.length > 600) health.tickMs.shift(); if (health.late.length > 600) health.late.shift(); health.lastTick = Date.now();   // (how long each update takes, and how late it came: the last ten seconds)
}, TICK_MS);

// "N online / record" counter
setInterval(() => {
  if (!statsDirty) return;
  statsDirty = false;
  const s = JSON.stringify({ t: 'stats', online, peak });
  for (const room of rooms.values()) for (const p of room.players.values()) if (p.ws.readyState === 1) p.ws.send(s);
}, 5000);
setInterval(() => { linksDirty = true; }, 6 * 3600000);   // (re-checks who has been gone for two months)
setInterval(() => { linksDirty = true; }, 6 * 3600000);   // (the 30-day clean-up runs at least every six hours, even when nothing else changed)
setInterval(() => { savePeak(false); saveLinks(false); const t = Date.now(); pend.forEach((v, k) => { if (t - v.t > REQ_TTL) pend.delete(k); }); }, 15000);

// Map rotation (every 6 hours)
setInterval(() => {
  const s = slotNow();
  if (s === curSlot) return;
  keepWorlds(false);   // (the map that is ending is kept just as it is, for when it comes round again)
  try { const q = mods.pub || (mods.pub = cleanPub()); let ch = false; const nx = q.q && q.q.length ? q.q[0] : null; const had = JSON.stringify([q.ext, q.run]); if (nx !== null) { q.cs = [s, nx]; q.q = q.q.slice(1); ch = true; } else if (q.cs) { q.cs = null; ch = true; } curSlot = s; runFit(q, true); if (JSON.stringify([q.ext, q.run]) !== had) ch = true; if (ch) { modsChanged(); saveMods(false); } } catch (e) {}   /* (v282: the extra time is used up; the map first in line is this round's) */
  curSlot = s;
  console.log('New session / map:', maps.nameOf(seedOfSlot(curSlot)), '(seed ' + seedOfSlot(curSlot) + ')');
  worldsDirty = true;
  for (const room of rooms.values()) {
    if (room.priv) continue;
    try { if (room.finishers.length === 1 && room.finPub && room.finPub.size === 1) achAdd([...room.finPub.keys()][0], ['solewin'], true); } catch (e) {}   // (v249: the only one to finish this map before it ended)
    room.world = null; room.jdr = null; loadSaved(room); room.fk = pickFin(room.id); room.gk = pickGk(room.id);
    room.finishers = []; room.finPub = new Map(); room.pur = null;   /* (v272: a new public map: everybody starts at 0) */
    for (const p of room.players.values()) { p.has = false; p.dead = 0; p.moved = false; p.vis.clear(); p.dver = null; }
    room.taken = new Map(); room.gf = new Map();   // (a new map: everything is there again, and its gifts are new ones)
    broadcast(room, { t: 'newmap', slot: curSlot, sd: seedOfSlot(curSlot), fk: room.fk | 0, gk: room.gk | 0, next: nextAt(curSlot), now: Date.now(), build: bstate(room) });   // (with what was built on this map the last time it was played)
  }
  keepWorlds(false);
  try { const ps = pubSetMsg(); for (const q of allConns()) send(q, ps); } catch (e) {}   /* (v282: every device hears which round is on, when it ends and what comes next) */
  pushSubs.forEach((v, pub) => { if (v.m) pushTo(pub, 'm', ['A new map has started', maps.nameOf(seedOfSlot(curSlot))], 'map-' + curSlot); });   // (only devices that are not in the game right now)
}, 1000);

// A player whose game has gone quiet (every game in a world says something at least once a second): after 3.5 seconds they are hidden from everybody, so nobody is left looking at them frozen in place; after 10 seconds they are taken out of the world, which tells everybody they left (and their friends that they went offline). If their game wakes up it simply joins again
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) for (const p of room.players.values()) {
    if (!p.has) continue;   // (only players actually in the game: a connection that has not shown itself yet is left alone)
    const q = now - (p.lastMsg || now);
    const st = q > 3500; if (st !== !!p.stale) { p.stale = st; p.moved = true; }
    if (q > (p.hidden ? 120000 : 10000)) { DROPS.quiet++; try { p.ws.terminate(); } catch (e) {} }   // (v255: a page that said it went into the background, a phone switched to another app, gets two minutes: it is hidden from the others meanwhile, and nothing has to reconnect when it comes back)
  }
}, 500).unref();

// Drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { DROPS.dead++; ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

function saveAll() { try { ubFlush(true); } catch (e) {} savePeak(true); saveLinks(true); try { bugDirty = true; saveBugs(true); } catch (e) {} try { modsDirty = true; saveMods(true); } catch (e) {} try { saveDms(true); } catch (e) {} try { dmhDirty = true; saveDmh(true); } catch (e) {} try { giftDirty = true; saveGifts(true); } catch (e) {} try { sharesDirty = true; saveShares(); } catch (e) {} try { keepWorlds(true); } catch (e) {} try { fogDirty = true; saveFogs(true); } catch (e) {} try { histDirty = true; saveHist(true); } catch (e) {} try { rcDirty = true; saveRc(true); } catch (e) {} try { acctSaveAll(); } catch (e) {} }
function shutdown() { saveAll(); process.exit(0); }
/* (v314) Update the server now (Game version, for the owner): the newest files from GitHub at once, instead of a few minutes after the last upload. Only where
   this server runs from a copy of the repo (the Vultr server, set up by vultr-setup.sh): it fetches, and when there is something new it takes it, saves
   everything and stops; systemd starts it again on the new files in 2 seconds (players are back in by themselves). A change to package.json is left to the
   server's own update, which also installs the new parts. Replies { t: 'admupd', st }: same (nothing new), ok (restarting, v: the new version), pkg, nogit, fail, busy */
let srvUpdBusy = false;
function srvUpdate(p) {
  if (srvUpdBusy) { send(p, { t: 'admupd', st: 'busy' }); return; }
  const cp = require('child_process'), git = (a, cb) => cp.execFile('git', a, { cwd: __dirname, timeout: 60000 }, (er, out) => cb(er, String(out || '').trim()));
  srvUpdBusy = true; const done = (st, o) => { srvUpdBusy = false; send(p, Object.assign({ t: 'admupd', st }, o || {})); };
  git(['rev-parse', '--show-toplevel'], (er, root) => {
    if (er || !root) { done('nogit'); return; }
    git(['fetch', '-q', '--depth', '1', 'origin', 'HEAD'], er2 => {
      if (er2) { done('fail'); return; }
      git(['rev-parse', 'HEAD'], (e3, head) => git(['rev-parse', 'FETCH_HEAD'], (e4, fh) => {
        if (e3 || e4 || !head || !fh) { done('fail'); return; }
        if (head === fh) { done('same', { v: GAME_V }); return; }
        git(['diff', '--name-only', 'HEAD', 'FETCH_HEAD'], (e5, names) => {
          if (e5) { done('fail'); return; }
          if (names.split('\n').some(n => /(^|\/)package(-lock)?\.json$/.test(n))) { done('pkg'); return; }
          git(['show', 'FETCH_HEAD:' + path.relative(root, path.join(__dirname, 'server.js')).split(path.sep).join('/')], (e6, txt) => {
            const nv = (/const GAME_V = (\d+)/.exec(txt || '') || [])[1] | 0;
            git(['reset', '-q', '--hard', 'FETCH_HEAD'], e7 => {
              if (e7) { done('fail'); return; }
              console.log('updated from GitHub by the owner (Game version, Update the server): ' + head.slice(0, 7) + ' to ' + fh.slice(0, 7) + ', restarting');
              done('ok', { v: nv || 0 }); setTimeout(shutdown, 1500);
            });
          });
        });
      }));
    });
  });
}
/* (v304) saving files and web pages are timed for the usage book */
function ubTimed(fn) { return function (...a) { const t0 = performance.now(); try { return fn.apply(this, a); } finally { cost.save += performance.now() - t0; } }; }
savePeak = ubTimed(savePeak); saveLinks = ubTimed(saveLinks); saveShares = ubTimed(saveShares); saveDms = ubTimed(saveDms); saveDmh = ubTimed(saveDmh); saveBugs = ubTimed(saveBugs); saveGifts = ubTimed(saveGifts); saveFogs = ubTimed(saveFogs); saveHist = ubTimed(saveHist); keepWorlds = ubTimed(keepWorlds); saveRc = ubTimed(saveRc); saveMods = ubTimed(saveMods);
/* (v245) a safety net: an error in one message or one timer never takes the whole game down for everybody. It is written to the log and play goes on.
   Only if errors keep coming (50 in a minute: something is truly broken) does the server save everything and restart itself cleanly (systemd starts it again at once) */
let crashN = 0, crashAt = 0;
function crashNet(kind, e) {
  try { console.log('[' + kind + '] ' + (e && e.stack || e)); } catch (x) {}
  const t = Date.now(); if (t - crashAt > 60000) { crashAt = t; crashN = 0; }
  if (++crashN >= 50) { try { console.log('too many errors in a minute: saving and restarting'); shutdown(); } catch (x) { process.exit(1); } }
}
process.on('uncaughtException', e => crashNet('uncaught', e));
process.on('unhandledRejection', e => crashNet('unhandled promise', e));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, () => {
  console.log(`ballpit.party running on http://localhost:${PORT}  (map: ${maps.nameOf(seedOfSlot(curSlot))}, record: ${peak})`);
});
