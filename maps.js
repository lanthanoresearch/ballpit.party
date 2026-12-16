/* Shared map generator: runs in Node (server) and in the browser (client).
   Maps are deterministic from their seed, so the server only says "map number N"
   and every player builds exactly the same world.

   Each map is: one real route to the finish + a long decoy route the other way, both made of
   themed regions (meadow, desert, caves, crystals, snow, ice caves, volcano, sky...), with lots
   of side branches (shafts, towers, tunnels) that end in explorable rooms. */
(function (root) {
  'use strict';
  const TS = 40; // tile size in px
  const R = 14;  // ball radius in px

  // Tile types: 0 air, 1 solid, 2 lava, 3 ice, 4 finish (solid, checkered), 5 water, 6 bounce pad (flush with the floor), 9 door (added by the game, never in rects)
  const THEMES = [
    { id: 'meadow',   bg: '#78c4ec', solid: '#7b5a3a', top: '#5cbc42', deco: 'tree' },
    { id: 'forest',   bg: '#2c6a4a', solid: '#55402a', top: '#3f9a3a', deco: 'pine' },
    { id: 'desert',   bg: '#efc489', solid: '#b6764a', top: '#e0ad66', deco: 'cactus' },
    { id: 'cave',     bg: '#1d1b27', solid: '#4b4760', top: '#6c6788', deco: 'rock', cave: 1 },
    { id: 'crystal',  bg: '#16123a', solid: '#383072', top: '#7b6ce0', deco: 'crystal', cave: 1 },
    { id: 'mushroom', bg: '#2b1634', solid: '#5a3a6c', top: '#c85aa0', deco: 'mushroom', cave: 1 },
    { id: 'snow',     bg: '#38526f', solid: '#c7d2de', top: '#f6f9fc', deco: 'snowpine' },
    { id: 'icecave',  bg: '#0e2740', solid: '#2c5b7e', top: '#5f98c2', deco: 'icicle', cave: 1 },
    { id: 'volcano',  bg: '#2c1011', solid: '#4a3032', top: '#6e4748', deco: 'spike', cave: 1 },
    { id: 'sky',      bg: '#a9dcff', solid: '#eef2f9', top: '#ffffff', deco: 'cloud' },
    { id: 'night',    bg: '#130e2e', solid: '#3b3663', top: '#5c559e', deco: 'star' },
    { id: 'dunes',    bg: '#f7d9a0', solid: '#d8a35e', top: '#f4d58c', deco: 'palm' },
    { id: 'jungle',   bg: '#1d6a3c', solid: '#4b3a20', top: '#27b04a', deco: 'jungle' },
    { id: 'wasteland', bg: '#55453d', solid: '#6e5c50', top: '#93806f', deco: 'dead' },
    { id: 'swamp',    bg: '#2c4230', solid: '#413d22', top: '#76933c', deco: 'reed' },
    { id: 'autumn',   bg: '#efb277', solid: '#6d4527', top: '#dd7a2c', deco: 'maple' },
    { id: 'ruins',    bg: '#35404f', solid: '#80838c', top: '#adb0b8', deco: 'column' },
    { id: 'ashland',  bg: '#241616', solid: '#2f2624', top: '#52403c', deco: 'ember' }
  ];
  const TH = {}; THEMES.forEach((t, i) => { TH[t.id] = i; });

  // what lies beneath / beside each kind of place (for side branches)
  const UNDER = {
    meadow: ['cave', 'mushroom', 'forest'], forest: ['cave', 'mushroom', 'crystal'], desert: ['cave', 'desert', 'volcano'],
    cave: ['crystal', 'cave', 'mushroom', 'icecave'], crystal: ['crystal', 'cave', 'icecave'], mushroom: ['mushroom', 'cave', 'crystal'],
    snow: ['icecave', 'snow', 'cave'], icecave: ['icecave', 'crystal', 'snow'], volcano: ['volcano', 'cave', 'crystal'],
    sky: ['sky', 'night'], night: ['night', 'sky', 'crystal'],
    dunes: ['cave', 'desert', 'ruins'], jungle: ['mushroom', 'cave', 'swamp'], wasteland: ['cave', 'volcano', 'ashland'],
    swamp: ['mushroom', 'cave', 'jungle'], autumn: ['cave', 'forest', 'mushroom'], ruins: ['cave', 'crystal', 'ruins'], ashland: ['volcano', 'ashland', 'cave']
  };

  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const BIG = 1.6;   // every map is this much bigger than its base outline
const S = (m, n, th, o) => Object.assign({ m, n: Math.max(3, Math.round(n * BIG)), th }, o || {});
  const SEG = (m, n, th, o) => Object.assign({ m, n, th }, o || {});

  /* Two big levels. Each one is a rectangle: a walkable ground at the bottom (with lava, water and ice only in patches),
     and above it "lanes" of platforms that snake across the whole width, one above the other. From the start platform in the
     middle one snake climbs up (to the hidden finish in a far top corner) and another snake steps down towards the ground,
     so the level fills the whole area instead of running along one diagonal. */
  const WIDE = { plain: 4, hill: 3, pond: 2, lava: 2, room: 3 };
  const DEFS = [
    { name: 'Emberfall Expanse', seed: 505, mirror: true, xl: -840, xr: 840, ls: 23, up: 8, dn: 4, gOff: 0, cu: 9, cd: 8, ladder: 70, br: [2, 4],   // a long journey east to west: snow, swamp, woods, meadow, dunes, ruins, ashlands
      lo: { wd: [5, 10], un: ['round', 'ragged', 'legs', 'flat', 'stem'], drift: 4, see: 0.055 }, hz: { lava: 2.2, water: 1.4, pillar: 1.5 },
      rw: { oasis: 3, dunes: 3, columns: 4, vines: 3, crater: 5, bridge: 4, rink: 3 },
      ice: 0.14, lava: 0.18, pillar: 0.12, narrow: 0.08, water: 0.12,
      bands: [
        { x1: -600, g: { th: 'snow', amp: 4, w: { plain: 3, hill: 3, ice: 5, pond: 2, lava: 1, room: 3 }, rooms: ['rink', 'lake', 'play', 'vault', 'arch', 'pit'] },
          lane: r => r >= 4 ? 'night' : r === 3 ? 'sky' : r <= -2 ? 'icecave' : 'snow' },
        { x1: -360, g: { th: 'swamp', amp: 5, w: { plain: 3, hill: 2, pond: 5, lava: 1, room: 3 }, rooms: ['vines', 'lake', 'pit', 'tramp', 'play'] },
          lane: r => r >= 4 ? 'night' : r === 3 ? 'sky' : r <= -2 ? 'mushroom' : (r & 1) ? 'swamp' : 'jungle' },
        { x1: -130, g: { th: 'autumn', amp: 6, w: { plain: 4, hill: 4, pond: 1, lava: 1, room: 3 }, rooms: ['play', 'pit', 'arch', 'tramp', 'pyramid', 'vault'] },
          lane: r => r >= 4 ? 'night' : r === 3 ? 'sky' : r <= -2 ? 'cave' : (r & 1) ? 'autumn' : 'forest' },
        { x1: 130, g: { th: 'meadow', amp: 5, w: { plain: 5, hill: 3, pond: 2, lava: 1, room: 3 }, rooms: ['play', 'pit', 'lake', 'arch', 'tramp', 'pyramid'] },
          lane: r => r >= 4 ? 'night' : r === 3 ? 'sky' : r <= -2 ? 'crystal' : 'meadow' },
        { x1: 380, g: { th: 'dunes', amp: 8, w: { plain: 4, hill: 4, pond: 1, lava: 2, pillars: 1, room: 3 }, rooms: ['oasis', 'dunes', 'pyramid', 'columns', 'crater', 'vault'] },
          lane: r => r >= 4 ? 'night' : r === 3 ? 'sky' : r <= -2 ? 'cave' : (r & 1) ? 'desert' : 'dunes' },
        { x1: 620, g: { th: 'ruins', amp: 4, w: { plain: 3, pillars: 4, hill: 2, lava: 2, chasm: 2, room: 3 }, rooms: ['columns', 'arch', 'vault', 'crater', 'pyramid'] },
          lane: r => r >= 4 ? 'night' : r === 3 ? 'sky' : r <= -2 ? 'crystal' : (r & 1) ? 'wasteland' : 'ruins' },
        { x1: 9999, g: { th: 'ashland', amp: 7, w: { plain: 3, hill: 3, lava: 6, chasm: 3, pillars: 1, room: 2 }, rooms: ['crater', 'lava', 'vault'] },
          lane: r => r >= 4 ? 'night' : r === 3 ? 'sky' : r <= -2 ? 'volcano' : (r & 1) ? 'wasteland' : 'ashland' }
      ] },
    { name: 'Skyline Climb', seed: 303, mirror: false, xl: -520, xr: 520, ls: 23, up: 11, dn: 4, gOff: 0, cu: 10, cd: 8, ladder: 60, br: [2, 4],   // a mountain: jungle at its foot, then forest, snow, crystal and finally the stars
      lo: { wd: [3, 7], un: ['stem', 'round', 'legs'], oo: [-3, -2, -2, -1, 0, 0, 1, 2, 3, 3], drift: 4, see: 0.06 }, hz: { lava: 2.2, water: 1.4, pillar: 1.5 },
      rw: { vines: 10, tramp: 10, isle: 10, columns: 5, bridge: 5, play: 8, pit: 5, vault: 10, gauntlet: 8, arch: 6, oasis: 2 },
      ice: 0.15, lava: 0.1, pillar: 0.08, narrow: 0.1, water: 0.05,
      bands: [
        { x1: -170, g: { th: 'swamp', amp: 5, w: { plain: 3, hill: 2, pond: 5, lava: 1, room: 3 }, rooms: ['vines', 'lake', 'pit', 'tramp', 'play'] },
          lane: r => ALT[r < -3 ? -3 : r > 7 ? 7 : r][0] },
        { x1: 170, g: { th: 'meadow', amp: 5, w: { plain: 5, hill: 4, pond: 2, lava: 1, room: 3 }, rooms: ['play', 'pit', 'lake', 'arch', 'tramp', 'pyramid'] },
          lane: r => ALT[r < -3 ? -3 : r > 7 ? 7 : r][1] },
        { x1: 9999, g: { th: 'dunes', amp: 7, w: { plain: 4, hill: 4, lava: 3, pillars: 2, chasm: 1, room: 3 }, rooms: ['oasis', 'dunes', 'columns', 'crater', 'vault', 'pyramid'] },
          lane: r => ALT[r < -3 ? -3 : r > 7 ? 7 : r][2] }
      ] }
  ];
  var ALT = { '-3': ['cave', 'crystal', 'cave'], '-2': ['mushroom', 'cave', 'crystal'], '-1': ['jungle', 'swamp', 'ruins'], 0: ['forest', 'meadow', 'autumn'], 1: ['autumn', 'forest', 'jungle'],
    2: ['forest', 'autumn', 'snow'], 3: ['snow', 'snow', 'snow'], 4: ['icecave', 'icecave', 'icecave'], 5: ['crystal', 'crystal', 'crystal'], 6: ['sky', 'sky', 'sky'], 7: ['night', 'night', 'night'] };

  /* ---------- 48 more levels, all made from a number ----------
     Each one picks its own size, a journey of themed regions from one side to the other, how mean the lava is,
     how much water and ice there is, and how many teeter-totters and gates it has. */
  const GPROF = {   // what the ground looks like in each kind of place
    snow:      { amp: 4, w: { plain: 3, hill: 3, ice: 5, pond: 2, lava: 2, room: 3 }, rooms: ['rink', 'lake', 'play', 'vault', 'arch', 'pit'], surf: ['snow', 'snow'], under: 'icecave' },
    swamp:     { amp: 5, w: { plain: 3, hill: 2, pond: 5, lava: 2, room: 3 }, rooms: ['vines', 'lake', 'pit', 'tramp', 'play'], surf: ['swamp', 'jungle'], under: 'mushroom' },
    autumn:    { amp: 6, w: { plain: 4, hill: 4, pond: 1, lava: 2, room: 3 }, rooms: ['play', 'pit', 'arch', 'tramp', 'pyramid', 'vault'], surf: ['autumn', 'forest'], under: 'cave' },
    forest:    { amp: 5, w: { plain: 4, hill: 4, pond: 2, lava: 2, room: 3 }, rooms: ['play', 'vines', 'tramp', 'lake', 'vault'], surf: ['forest', 'autumn'], under: 'mushroom' },
    meadow:    { amp: 5, w: { plain: 5, hill: 3, pond: 2, lava: 2, room: 3 }, rooms: ['play', 'pit', 'lake', 'arch', 'tramp', 'pyramid'], surf: ['meadow', 'forest'], under: 'crystal' },
    dunes:     { amp: 8, w: { plain: 4, hill: 4, pond: 1, lava: 3, pillars: 1, room: 3 }, rooms: ['oasis', 'dunes', 'pyramid', 'columns', 'crater', 'vault'], surf: ['desert', 'dunes'], under: 'cave' },
    desert:    { amp: 6, w: { plain: 4, hill: 3, lava: 3, pillars: 2, room: 3 }, rooms: ['oasis', 'pyramid', 'columns', 'crater', 'vault'], surf: ['desert', 'dunes'], under: 'volcano' },
    ruins:     { amp: 4, w: { plain: 3, pillars: 4, hill: 2, lava: 3, chasm: 2, room: 3 }, rooms: ['columns', 'arch', 'vault', 'crater', 'pyramid'], surf: ['ruins', 'wasteland'], under: 'crystal' },
    jungle:    { amp: 5, w: { plain: 3, hill: 3, pond: 3, lava: 2, pillars: 1, room: 3 }, rooms: ['vines', 'tramp', 'play', 'lake', 'pit'], surf: ['jungle', 'swamp'], under: 'mushroom' },
    wasteland: { amp: 6, w: { plain: 3, hill: 3, lava: 5, chasm: 2, pillars: 2, room: 2 }, rooms: ['crater', 'lava', 'vault', 'columns'], surf: ['wasteland', 'ruins'], under: 'volcano' },
    ashland:   { amp: 7, w: { plain: 3, hill: 3, lava: 7, chasm: 3, pillars: 1, room: 2 }, rooms: ['crater', 'lava', 'vault'], surf: ['wasteland', 'ashland'], under: 'volcano' }
  };
  const GKEYS = Object.keys(GPROF);
  const N_ADJ = ['Amber', 'Brisk', 'Cinder', 'Dusky', 'Echo', 'Frosted', 'Gilded', 'Hollow', 'Ivory', 'Jade', 'Kindled', 'Lunar', 'Misty', 'Nimble', 'Opal', 'Pebble', 'Quiet', 'Rusty', 'Sunken', 'Tangled', 'Umber', 'Velvet', 'Wandering', 'Yonder', 'Zephyr', 'Crooked', 'Drifting', 'Emerald', 'Fabled', 'Gentle', 'Hidden', 'Icy', 'Jolly', 'Lofty', 'Mossy', 'Northern', 'Ochre', 'Painted', 'Restless', 'Silver', 'Thorny', 'Upper', 'Verdant', 'Windy', 'Ancient', 'Bouncy', 'Copper', 'Dizzy'];
  const N_NOUN = ['Crossing', 'Highlands', 'Run', 'Reach', 'Passage', 'Frontier', 'Ascent', 'Ridge', 'Trail', 'Basin', 'Terraces', 'Spires', 'Meander', 'Gauntlet', 'Journey', 'Expanse', 'Stairway', 'Valleys', 'Horizon', 'Circuit', 'Labyrinth', 'Overlook', 'Wilds', 'Cascade', 'Traverse', 'Rise', 'Vista', 'Sprawl', 'Heights', 'Roam'];
  function procDef(k, sz) {   // (v263: sz = [how much wider, how many more levels up, how many more down] for a seed past the classic 50; the classic ones never pass it, so they stay exactly as they were)
    const r = rng(7001 + k * 7919), ri = (a, b) => a + Math.floor(r() * (b - a + 1)), rf = (a, b) => a + r() * (b - a), pk = a => a[Math.floor(r() * a.length)];
    let half = ri(380, 900), up = ri(5, 12), dn = ri(2, 5), nb = ri(3, 6), flip = r() < 0.5;
    const WK = sz ? sz[3] : '';   // (v264: a world's character: see WORLDS)
    if (sz) { half = Math.round(sz[4]); up = sz[1]; dn = sz[2]; nb = Math.max(6, Math.round(half / 150) + ri(-1, 1)); }   /* (v264: the size and the levels up and down a world says, the start in the middle; an area of its own every 300 blocks or so) */
    const LR = rng(31000 + k * 17), LK = ['full', 'taper', 'flare', 'diamond', 'hourglass', 'stair', 'ragged'], lk = sz ? (LR() < 0.6 ? 'full' : 'ragged') : LK[(k * 5 + (k >> 3)) % LK.length];
    const lay = { k: lk, lo: 0.88 + LR() * 0.12, w: 0.9, sgn: LR() < 0.5 ? -1 : 1, j: LR() < 0.5 ? 0.04 + LR() * 0.06 : 0 };
    
    const style = pk(['mix', 'alt', 'mix']);
    /* (v264) every area of a world has a character, drawn from what its world likes, never the same twice side by side unless the world is mostly one thing */
    const AW = sz ? WORLDS[WK].w : null, AWK = AW ? Object.keys(AW) : null, AWT = AW ? AWK.reduce((q, x) => q + AW[x], 0) : 0;
    const barch = []; if (AW) for (let i = 0; i < nb; i++) { let t = AWK[0], u = r() * AWT; for (const x of AWK) { u -= AW[x]; if (u < 0) { t = x; break; } } if (t === barch[i - 1] && AWK.length > 2 && r() < 0.6) { u = r() * AWT; for (const x of AWK) { u -= AW[x]; if (u < 0) { t = x; break; } } } barch.push(t); }
    const AKS = { lava: ['desert', 'wasteland', 'ashland', 'dunes', 'ruins'], ocean: ['swamp', 'jungle', 'meadow', 'forest'], frost: ['snow', 'snow', 'meadow'], deep: ['ruins', 'autumn', 'forest', 'desert'], sky: ['meadow', 'forest', 'autumn', 'jungle'] };
    // the journey: a few kinds of ground in a row, never the same twice in a row
    const seq = []; while (seq.length < nb) { const AK = sz ? AKS[barch[seq.length]] : null, t = pk(AK || GKEYS); if (t !== seq[seq.length - 1] || (AK && AK.every(q => q === t))) seq.push(t); }
    const lava = rf(0.8, 2.6), water = rf(0.5, 2.6), ice = rf(0.5, 2.2);
    const wide = r() < 0.3, swamp = r() < 0.25;   // some levels have huge swaths of lava or of water
    const bands = seq.map((th, i) => {
      const P = GPROF[th], w = Object.assign({}, P.w), ba = sz ? barch[i] : '';
      const mL = ba === 'lava' ? 2.4 : ba === 'ocean' || ba === 'frost' ? 0.3 : 1, mW = ba === 'ocean' ? 3 : ba === 'lava' ? 0.3 : 1, mI = ba === 'frost' ? 3 : 1;
      if (w.lava) w.lava = Math.max(1, Math.round(w.lava * lava * mL)); if (w.pond || mW > 1) w.pond = Math.max(1, Math.round((w.pond || 2) * water * mW)); if (w.ice || mI > 1) w.ice = Math.max(1, Math.round((w.ice || 2) * ice * mI));
      if (r() < 0.4) w.chasm = (w.chasm || 0) + ri(1, 2);
      const g = { th, amp: P.amp + ri(-1, 2), w, rooms: P.rooms };
      if (wide || ba === 'lava') g.lw = ba === 'lava' ? [14, 40] : [8, 22]; if (swamp || ba === 'ocean') g.pw = ba === 'ocean' ? [34, 90] : [14, 30];   /* (v264: a lava area has lakes of it, an ocean area seas) */
      const a = P.surf[0], b = P.surf[1], un = P.under;
      const UG = ['cave', 'crystal', 'mushroom', un, un === 'volcano' ? 'volcano' : 'cave'], ug = j => UG[(((i + j) % UG.length) + UG.length) % UG.length];
      const lane0 = style === 'alt'
        ? (rr => { const q = rr < -3 ? -3 : rr > 7 ? 7 : rr; return ALT[q][i % 3]; })
        : (rr => rr >= up - 1 && up >= 5 ? 'night' : rr === up - 2 && up >= 5 ? 'sky' : rr <= -2 ? un : (rr & 1) ? a : b);
      const lane = !sz ? lane0   /* (v264) in a world the sky is up top and the caves deep down; a deep area is caves almost all the way up, a sky area sky and night above the middle */
        : ba === 'deep' || ba === 'dirt' ? (rr => rr >= up - 3 ? (rr >= up - 1 ? 'night' : 'sky') : rr >= -1 && rr <= 1 ? lane0(rr) : ug(rr >> 2))
        : ba === 'sky' ? (rr => rr >= 3 ? ((rr >> 2) & 1 ? 'night' : 'sky') : rr <= -up * 0.5 ? ug(rr >> 2) : lane0(rr))
        : ba === 'lava' ? (rr => rr >= up * 0.75 ? 'sky' : rr <= -2 ? (((rr >> 2) & 1) ? 'volcano' : un) : lane0(rr))
        : (rr => rr >= up * 0.8 ? (rr >= up - 2 ? 'night' : 'sky') : rr <= -dn * 0.4 ? ug(rr >> 2) : rr <= -2 ? un : lane0(((rr % 6) + 6) % 6 - 2));
      const WDO = [[2, 4], [3, 7], [5, 10], [8, 16], [3, 7], [5, 10]], laneW = !sz ? lane : (rr => { const v = lane(rr), h = (Math.imul(i * 977 + k, 2654435761) ^ Math.imul(rr + 500, 2246822519)) >>> 0; return [Array.isArray(v) ? v[0] : v, Object.assign({}, Array.isArray(v) ? v[1] : {}, { wd: WDO[(h >>> 7) % WDO.length] }, rr > -dn + 2 ? { cave: 0, lavasea: 0 } : {})]; });   /* (no tunnel roofs on the levels of a world's middle: they would block the way between its levels; the land masses make its caves) */   /* (v264: in a world every level of every area has its own size of platform: single blocks, little steps, long stretches of land) */
      return { x1: i === nb - 1 ? 9999 : Math.round(-half + (2 * half * (i + 1)) / nb + ri(-30, 30)), g, lane: laneW, arch: ba };
    });
    const unders = ['round', 'ragged', 'legs', 'flat', 'stem', 'stalac'].filter(() => r() < 0.7); if (!unders.length) unders.push('round');
    const rw = {}; ['vines', 'tramp', 'isle', 'columns', 'bridge', 'play', 'pit', 'vault', 'gauntlet', 'arch', 'oasis'].forEach(n => { if (r() < 0.55) rw[n] = ri(3, 12); });
    return { name: N_ADJ[(k * 7 + ri(0, 3)) % N_ADJ.length] + ' ' + N_NOUN[(k * 11 + ri(0, 5)) % N_NOUN.length], seed: 9000 + k * 131, mirror: flip, xl: -half, xr: half, ls: sz ? (ri(19, 27), WLS) : ri(19, 27), up, dn, gOff: 0, cu: 9, cd: 8, ladder: 60, br: [2, 4],
      lo: { wd: pk([[5, 10], [3, 7], [4, 9], [6, 12]]), un: unders, drift: ri(3, 5), see: rf(0.035, 0.08), oo: r() < 0.4 ? [-3, -2, -2, -1, 0, 0, 1, 2, 3, 3] : undefined },
      hz: { lava: rf(1.6, 3), water: rf(0.8, 2), pillar: rf(1, 2.2), narrow: rf(0.8, 1.8) },
      rw, mainStruct: rf(0.15, 0.4), bands, lay, wk: WK, big: !!sz };
  }
  for (let k = 2; k < 50; k++) DEFS.push(procDef(k));
  { const used = {}; DEFS.forEach((d, i) => { let n = d.name; while (used[n]) n += ' II'; used[n] = 1; d.name = n; }); }
  /* (v263) seeds: a million maps. 0 to 49 are the classic levels, exactly as they always were; every other number makes its own map from the same recipe,
     most of them two or three times as big, some huge. Each seed also fixes its name, where the finish is, how many jackpots and which mini games it has. */
  /* (v269) the seed numbers, in ranges. 0 to 49: the classic maps. 50 to 1,000,049: the million worlds (Map #1 to #1,000,000), laid out the v269 way (the start
     three quarters of the way up). 1,000,050 to 1,001,049: a thousand blank maps (a start, a finish, nothing else). 2,000,050 to 3,000,049: the same million
     worlds as they were laid out before v269 (the start in the middle): only maps saved before v269 are on those, so what was built on them still fits. */
  /* (v270) the unique maps: a thousand each of blank (land only at the start and the finish), all dirt (open only at the start and the finish) and all water.
     And one more range: 4,000,000 + seed is that seed as v269 laid it out (the start a quarter of the way down), for maps saved in v269: v270 puts the start
     a little lower (three eighths of the way down). gen(s): 0 before v269, 1 v269, 2 now. */
  const WEND = 1000050, BLANK0 = WEND, BLANKS = 1000, DIRT0 = BLANK0 + BLANKS, WATER0 = DIRT0 + BLANKS, UEND = WATER0 + BLANKS, BEND = UEND, OLD0 = 2000000, OLD1 = 4000000, END1 = OLD1 + DIRT0, OLD2 = 6000000, OLD3 = 8000000, OLD4 = 10000000, OLD5 = 12000000, OLD6 = 14000000, OLD7 = 16000000, SEEDS = OLD7 + WEND, CLASSIC = DEFS.length;   /* (v311: OLD7 + a world's number is that world as v301 to v310 made it: half as wide, no caves) */   /* (v301: OLD6 + a world's number is that world as v300 made it) */   /* (v300: OLD5 + a world's number is that world as v299 made it: its open air filled in thickly) */   /* (v299: OLD4 + a world's number is that world as v298 made it: rows of small platforms in its open air) */   /* (v298: OLD3 + a world's number is that world as v295 to v297 made it: without the stepping stones in its open air) */   /* (v295: OLD2 + a world's number is that world as v270 to v294 laid it out: the same but for its start, which was one playground copied into every world) */
  const gen = s => (s >= OLD1 + CLASSIC && s < END1 ? 1 : s >= OLD0 + CLASSIC && s < OLD0 + WEND ? 0 : s >= OLD2 + CLASSIC && s < OLD2 + WEND ? 2 : s >= OLD3 + CLASSIC && s < OLD3 + WEND ? 3 : s >= OLD4 + CLASSIC && s < OLD4 + WEND ? 4 : s >= OLD5 + CLASSIC && s < OLD5 + WEND ? 5 : s >= OLD6 + CLASSIC && s < OLD6 + WEND ? 6 : s >= OLD7 + CLASSIC && s < SEEDS ? 7 : 8), isOld = s => gen(s) < 8, baseOf = s => (gen(s) === 1 ? s - OLD1 : gen(s) === 0 ? s - OLD0 : gen(s) === 2 ? s - OLD2 : gen(s) === 3 ? s - OLD3 : gen(s) === 4 ? s - OLD4 : gen(s) === 5 ? s - OLD5 : gen(s) === 6 ? s - OLD6 : gen(s) === 7 ? s - OLD7 : s);   /* (v311: 7 is v301 to v310, 8 now) */   /* (v301: 6 is v300, 7 now) */   /* (v299: 4 is v298; v300: 5 is v299, 6 now) */   /* (v298: 3 is v295 to v297, 4 now) */   /* (v295: 0 before v269, 1 v269, 2 v270 to v294, 3 now) */
  const uniqOf = s => { s = baseOf(s); return s >= BLANK0 && s < DIRT0 ? 1 : s >= DIRT0 && s < WATER0 ? 2 : s >= WATER0 && s < UEND ? 3 : 0; }, isUniq = s => uniqOf(s) > 0, isBlank = s => uniqOf(s) === 1;   /* (1 blank, 2 all dirt, 3 all water) */
  const UNAMES = ['', 'Blank map', 'All dirt', 'All water'], UNIQ0 = [0, BLANK0, DIRT0, WATER0], UJK = 12;   /* (UJK: the jackpots of a unique map: two at the start, ten at the finish) */
  const oldOf = s => (s >= CLASSIC && s < WEND ? s + OLD0 : s);
  /* the seed a saved map (or a shared one) is really on, from the seed it says (sd) and the layout it was saved under (g: nothing before v269, 2 in v269, 3 now) */
  const ofGen = (sd, g) => { sd = Math.floor(+sd) || 0; if (g === 9 || gen(sd) < 8 || sd < CLASSIC) return sd; if (g === 8) return sd < WEND ? sd + OLD7 : sd;   /* (v311: saved from v301 to v310) */ if (g === 7) return sd < WEND ? sd + OLD6 : sd;   /* (v301: saved in v300) */ if (g === 6) return sd < WEND ? sd + OLD5 : sd;   /* (v300: saved in v299) */ if (g === 5) return sd < WEND ? sd + OLD4 : sd;   /* (v299: saved in v298) */ if (g === 4) return sd < WEND ? sd + OLD3 : sd;   /* (v298: saved from v295 to v297) */ if (g === 3) return sd < WEND ? sd + OLD2 : sd;   /* (v295: saved from v270 to v294: its world with the start it had then) */ if (g === 2) return sd < DIRT0 ? sd + OLD1 : sd; return sd < WEND ? sd + OLD0 : sd; };
  const seedOk = s => Number.isInteger(s) && s >= 0 && (s < UEND || (s >= OLD0 + CLASSIC && s < OLD0 + WEND) || (s >= OLD1 + CLASSIC && s < END1) || (s >= OLD2 + CLASSIC && s < OLD2 + WEND) || (s >= OLD3 + CLASSIC && s < OLD3 + WEND) || (s >= OLD4 + CLASSIC && s < OLD4 + WEND) || (s >= OLD5 + CLASSIC && s < OLD5 + WEND) || (s >= OLD6 + CLASSIC && s < OLD6 + WEND) || (s >= OLD7 + CLASSIC && s < SEEDS));
  const seedClamp = s => { s = Math.floor(+s); if (!Number.isFinite(s)) return 0; s = ((s % SEEDS) + SEEDS) % SEEDS; return seedOk(s) ? s : s % WEND; };   /* (a number in the gap between the ranges is brought back into the worlds) */
  const sHash = (s, salt) => { let h = (Math.imul((s >>> 0) ^ 0x5bd1e995, 2654435761) ^ Math.imul(salt + 0x27d4eb2d, 2246822519)) >>> 0; h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h ^= h >>> 13; h = Math.imul(h, 3266489917) >>> 0; return (h ^ (h >>> 16)) >>> 0; };
  function sizeOf(s) {   // 0 like the classic ones, 1 big (2 to 2.7 times as wide, more levels up and down), 2 huge (3 to 3.6 times)
    if (s < CLASSIC) return 0; const u = sHash(s, 11) / 4294967296; return u < 0.14 ? 0 : u < 0.84 ? 1 : 2;
  }
  const N_OF = ['of Embers', 'of the Wilds', 'Beyond', 'of Echoes', 'of Glass', 'of the Deep', 'of Thorns', 'of Lanterns', 'of the North', 'of Storms', 'of Dust', 'of Moss', 'of the Moon', 'of Kings', 'of Mist', 'of Ash', 'of Bells', 'of Giants', 'of the Lost', 'of Tides', 'of Copper', 'of Feathers', 'of Clocks', 'of Shadows', 'of Honey', 'of Iron', 'of Whispers', 'of the Sun', 'of Frost', 'of Ruins'];
  function nameOf(s) {   // a seed's name: the classic name, or one made from the seed (the same everywhere, for ever)
    s = baseOf(seedClamp(s)); if (s < CLASSIC) return DEFS[s].name; if (isUniq(s)) return UNAMES[uniqOf(s)]; const h = sHash(s, 3), h2 = sHash(s, 5);
    const base = N_ADJ[h % N_ADJ.length] + ' ' + N_NOUN[(h >>> 8) % N_NOUN.length]; return (h2 & 3) === 0 ? base : base + ' ' + N_OF[(h2 >>> 4) % N_OF.length];
  }
  /* (v277) looking through the million worlds for the picker's Find a map, a slice at a time (from..to, at most max; returns { list, next }: next is where to
     carry on). findNames: q somewhere in the name. findMaps: every word of terms (lower case) somewhere in the name, the kind of world (Oceans, Wild, …), the
     kinds of place it likes (jungle, snow, desert, …) or its number. Names are made exactly as nameOf makes them. */
  let N_LOW = null;
  const nLow = () => N_LOW || (N_LOW = [N_ADJ.map(t => t.toLowerCase()), N_NOUN.map(t => t.toLowerCase()), N_OF.map(t => t.toLowerCase())]);
  const TH_WORDS = { meadow: 'meadow grass', dunes: 'dunes desert sand', jungle: 'jungle', swamp: 'swamp water sea', crystal: 'crystal cave', sky: 'sky', ashland: 'ashland lava ash', snow: 'snow ice', ruins: 'ruins' };
  function kindWords(s) {   // what a search may call this map besides its name
    const m = metaOf(s), out = [m.kind || '', m.size === 0 ? 'classic' : m.uniq ? 'unique' : 'world']; for (const t of (m.th || [])) out.push(TH_WORDS[t] || t); return out.join(' ').toLowerCase();
  }
  function findNames(q, from, to, max) {
    const L = nLow(), A = L[0], B = L[1], O = L[2], out = []; let s = Math.max(from | 0, CLASSIC); const end = Math.min(to, WEND); max = max || 20; q = String(q || '');
    for (; s < end && out.length < max; s++) { const h = sHash(s, 3), h2 = sHash(s, 5); let nm = A[h % A.length] + ' ' + B[(h >>> 8) % B.length]; if ((h2 & 3) !== 0) nm += ' ' + O[(h2 >>> 4) % O.length]; if (nm.indexOf(q) >= 0) out.push(s); }
    return { list: out, next: s };
  }
  function findMaps(terms, from, to, max) {
    const L = nLow(), A = L[0], B = L[1], O = L[2], out = []; let s = Math.max(from | 0, CLASSIC); const end = Math.min(to, WEND); max = max || 20; terms = (terms || []).map(t => String(t)).filter(Boolean); if (!terms.length) return { list: out, next: end };
    const KW = WKEYS.map((k, i) => { let sd = CLASSIC; for (let n = 0; n < 4000; n++) if (sHash(CLASSIC + n, 61) % WKEYS.length === i) { sd = CLASSIC + n; break; } return kindWords(sd); });   /* (the words of each kind of world, from any world of that kind) */
    const kOk = terms.map(t => KW.map(w => w.indexOf(t) >= 0)), num = terms.map(t => /^\d+$/.test(t)), nT = terms.length;
    for (; s < end && out.length < max; s++) { const wk = sHash(s, 61) % WKEYS.length; let nm = null, ok = true;
      for (let i = 0; i < nT && ok; i++) { if (kOk[i][wk]) continue; if (num[i]) { ok = ('000000' + (s - CLASSIC + 1)).slice(-7).indexOf(terms[i]) >= 0; continue; }
        if (nm === null) { const h = sHash(s, 3), h2 = sHash(s, 5); nm = A[h % A.length] + ' ' + B[(h >>> 8) % B.length]; if ((h2 & 3) !== 0) nm += ' ' + O[(h2 >>> 4) % O.length]; } ok = nm.indexOf(terms[i]) >= 0; }
      if (ok) out.push(s); }
    return { list: out, next: s };
  }
  const defMemo = new Map();
  function defOf(s) {   // the recipe of a seed's map
    s = seedClamp(s); if (s < CLASSIC) return DEFS[s]; if (defMemo.has(s)) return defMemo.get(s);
    const T = Math.round((WTH - 150) / WLS) + (sHash(s, 8) % 3) - 1, upN = Math.ceil((T + 3) / 2);   /* (v264: about 1,800 blocks tall, the start in the middle) */
    const sz = [1, upN, T - upN, worldKind(s), WTW / 2 - 8 + (sHash(s, 7) % 30) - 15];
    const d = procDef(CLASSIC + (sHash(s, 1) % 999983), sz); d.name = nameOf(s); d.seed = 20000 + (sHash(s, 2) % 9000000);
    defMemo.set(s, d); if (defMemo.size > 64) defMemo.delete(defMemo.keys().next().value); return d;
  }
  function fixedOf(s) {   // (v263) what a seed fixes besides its ground: u picks the finish among its finish spots, gk its mini games (layout and how many), and its jackpot count 1 to 5
    const g0 = gen(seedClamp(s)); s = baseOf(seedClamp(s)); if (isUniq(s)) return { u: 0, gk: 4, jk: g0 < 2 ? 0 : UJK };   /* (v270: a unique map has its own twelve jackpots; as v269 laid a blank map out, none) */ const a = sHash(s, 21), b = sHash(s, 22), c = sHash(s, 23);
    const n = b % 10 < 2 ? 0 : b % 10 < 6 ? 1 : b % 10 < 9 ? 2 : 3;   // (mostly one or two mini games, sometimes none, now and then three)
    if (s < CLASSIC) return { u: (a >>> 8) / 16777216, gk: (b >>> 12) % 4 + 4 * (n + 1), jk: 1 + (c % 5) };
    const J = WORLDS[worldKind(s)].jk, n2 = b % 10 < 1 ? 0 : b % 10 < 4 ? 2 : b % 10 < 7 ? 3 : b % 10 < 9 ? 4 : 5;   // (v264: a world has more room: two to five mini games most of the time, and its own number of jackpots)
    return { u: (a >>> 8) / 16777216, gk: (b >>> 12) % 4 + 4 * (n2 + 1), jk: J[0] + (c % (J[1] - J[0] + 1)) };
  }
  const pubSeed = slot => { const h = sHash(Math.floor(slot) >>> 0, 41), u = h % 1000; return u < 50 ? sHash(h, 43) % CLASSIC : u < 100 ? BLANK0 + sHash(h, 45) % BLANKS /* (blank ones only: all dirt is for private games) */ : CLASSIC + sHash(h, 47) % (WEND - CLASSIC); };   /* (v269: about 5 in 100 a classic map, 5 in 100 a blank one, every other one a world) */   /* (v265: each public round rolls the dice: about 3 in 100 a classic map, every other one a world) */
  // sensible hazards for each kind of place
  const TOPT = { snow: { ice: 0.35 }, icecave: { cave: 1, ice: 0.45 }, cave: { cave: 1 }, crystal: { cave: 1 }, mushroom: { cave: 1 }, volcano: { cave: 1, lavasea: 1, lava: 0.3, ice: 0 },
    swamp: { water: 0.3 }, jungle: { water: 0.2 }, dunes: { lava: 0.12 }, desert: { lava: 0.2 }, ashland: { lavasea: 1, lava: 0.3, ice: 0 }, night: { ice: 0.2 }, sky: { ice: 0.2 },
    ruins: { lava: 0.14 }, wasteland: { lava: 0.2 }, meadow: { ice: 0.04, lava: 0.08 } };

  /* Platforms are tracked in a spatial grid so side branches never cross anything. */
  function Occ() {
    const CS = 8, g = new Map(), boxes = [];
    const key = (cx, cy) => (cx + 6000) * 12011 + (cy + 6000);
    function cells(x0, y0, x1, y1, fn) {
      for (let cx = Math.floor(x0 / CS); cx <= Math.floor(x1 / CS); cx++)
        for (let cy = Math.floor(y0 / CS); cy <= Math.floor(y1 / CS); cy++) fn(key(cx, cy));
    }
    return {
      add(x0, y0, x1, y1) {
        const b = [x0, y0, x1, y1]; boxes.push(b);
        cells(x0, y0, x1, y1, k => { let l = g.get(k); if (!l) { l = []; g.set(k, l); } l.push(b); });
        return b;
      },
      freeEx(x0, y0, x1, y1, ex) {   // like free(), but one known box (the start platform's own) is ignored
        let ok = true;
        cells(x0, y0, x1, y1, k => {
          if (!ok) return;
          const l = g.get(k); if (!l) return;
          for (let i = 0; i < l.length; i++) { const b = l[i]; if (b !== ex && b[0] < x1 && b[2] > x0 && b[1] < y1 && b[3] > y0) { ok = false; return; } }
        });
        return ok;
      },
      free2(x0, y0, x1, y1, ea, eb) {   // like free(), ignoring two known boxes
        let ok = true;
        cells(x0, y0, x1, y1, k => {
          if (!ok) return;
          const l = g.get(k); if (!l) return;
          for (let i = 0; i < l.length; i++) { const b = l[i]; if (b !== ea && b !== eb && b[0] < x1 && b[2] > x0 && b[1] < y1 && b[3] > y0) { ok = false; return; } }
        });
        return ok;
      },
      freeX(x0, y0, x1, y1, exs) {   // like free(), ignoring any number of known boxes
        let ok = true;
        cells(x0, y0, x1, y1, k => {
          if (!ok) return;
          const l = g.get(k); if (!l) return;
          for (let i = 0; i < l.length; i++) { const b = l[i]; if (b[0] < x1 && b[2] > x0 && b[1] < y1 && b[3] > y0 && exs.indexOf(b) < 0) { ok = false; return; } }
        });
        return ok;
      },
      free(x0, y0, x1, y1) {
        let ok = true;
        cells(x0, y0, x1, y1, k => {
          if (!ok) return;
          const l = g.get(k); if (!l) return;
          for (let i = 0; i < l.length; i++) { const b = l[i]; if (b[0] < x1 && b[2] > x0 && b[1] < y1 && b[3] > y0) { ok = false; return; } }
        });
        return ok;
      }
    };
  }

  /* Builds one chain of platforms growing out of a virtual start platform at (0,0).
     o: seed, segs, p (default hazard odds), withFinish, startW, ok(nx,ny,L,h) -> may this platform exist? */
  function chain(o) {
    const Rn = rng(o.seed);
    const ri = (a, b) => a + Math.floor(Rn() * (b - a + 1));
    const pick = a => a[Math.floor(Rn() * a.length)];
    const segs = o.segs, rects = [], path = [], see = [];
    let fin = null, gid = 0, ng = 1; const placedP = [];
    let px = 0, py = 0, pl = o.startW || 9;
    let si = 0, seg = segs[0], mode = seg.m, sleft = seg.n;
    let hdir = 1, lo = (seg.lo0 !== undefined ? seg.lo0 : -1), hi = pl + (seg.zw || (mode === 'up' ? 30 : 34));
    let baseY = 0, lock = 0, lockSign = 0, prevMode = mode, ext = 0;
    const sp = k => (seg[k] !== undefined ? seg[k] : o.p[k]);
    let nextSee = 0, prevWater = false;
    let total = 0; segs.forEach(s => { total += s.n + (s.ext ? 1 : 0); });
    if (o.withFinish) total += 1;

    function enter(nm) {
      if (nm === 'right') {
        if (prevMode === 'down') { lock = 10; lockSign = 1; }
        else if (prevMode === 'up') { lock = 10; lockSign = -1; }
        baseY = py;
      } else {
        hdir = 1; lo = px + (seg.lo0 !== undefined ? seg.lo0 : -1); hi = px + pl + (seg.zw || (nm === 'up' ? 30 : 34));
      }
      prevMode = nm; mode = nm;
    }

    for (let i = 1; i <= total; i++) {
      const last = o.withFinish && i === total;
      if (!last && sleft <= 0 && mode !== 'right' && (segs[si + 1] || seg.ext) && ext < 18 && (seg.endlo ? !(hdir < 0 && px - lo < 8) : px + pl < hi - 10)) { sleft = 1; ext++; total++; }   // finish the zig-zag on the open side, so the route that follows never runs back over it
      if (!last && sleft <= 0) {
        if (!segs[si + 1]) break;
        si++; seg = segs[si]; sleft = seg.n; gid = ng++; ext = 0;
        enter(seg.m);
      }
      sleft--;

      const rest = (!last && i % (seg.rest || 18) === 0 && mode === 'right');                                   // safe breather platform
      const narrow = (!last && !rest && i > 2 && Rn() < sp('narrow'));
      const water = (!last && !rest && !narrow && mode === 'right' && lock <= 0 && Rn() < sp('water'));
      const wd = sp('wd') || [5, 10], gpr = sp('gp') || [2, 4], ooL = sp('oo') || [-3, -2, -1, -1, 0, 0, 0, 1, 1, 2, 3, 4];
      // a teeter-totter: a gap too wide to jump, with a seesaw plank laid across it. Hop off its far end.
      // (decided one platform ahead, so the platforms on both sides of it are kept free of hazards)
      let seeG = nextSee; nextSee = 0;
      if (seeG && (last || rest || narrow || water || mode !== 'right' || lock > 0)) seeG = 0;
      let L = last ? 16 : rest ? 13 : water ? ri(8, 11) : narrow ? ri(2, 3) : (mode === 'up' ? ri(4, Math.min(7, wd[1])) : ri(wd[0], wd[1]));
      if (seeG) L = Math.max(L, 8);
      if (!last && !rest && !narrow && !water && !seeG && mode === 'right' && lock <= 0 && i > 2 && L >= 6 && sp('see') && Rn() < sp('see')) nextSee = ri(8, 10);

      let dy, gap;
      if (mode === 'right') {
        let oo = ooL.slice();
        const off = py - (seg.home != null ? seg.home : baseY);
        const dr = sp('drift') || 12;
        if (off > dr) oo = oo.filter(v => v <= 0); else if (off < -dr) oo = oo.filter(v => v >= 0);
        if (!oo.length) oo = [0];
        if (lock > 0) { oo = oo.filter(v => v * lockSign >= 0); if (!oo.length) oo = [0]; lock--; }
        dy = pick(oo);
        gap = dy <= -3 ? 2 : ri(gpr[0], gpr[1]);
      } else if (mode === 'down') {
        dy = ri(3, 4);   // steps you can climb back up as well as drop down
        gap = dy >= 4 ? 2 : ri(2, 3);
      } else {
        dy = -3;         // always a full 3-tile step so zig-zag layers keep head-room
        gap = 2;
      }

      if (seeG) { dy = 0; gap = seeG; }
      if (narrow || pl <= 3 || water || prevWater) gap = Math.min(gap, 3);
      prevWater = water;
      if (dy >= 3) gap = Math.min(gap, 3);
      if (gap >= 5 && dy > 0) dy = 0;
      if (gap >= 6) dy = 0;
      let nx;
      if (mode === 'right') {
        nx = px + pl + gap;
      } else {
        const place = () => (hdir > 0 ? px + pl + gap : px - gap - L);
        nx = place();
        if (hdir > 0 && nx + L > hi) { hdir = -1; gap = 2; nx = place(); }
        else if (hdir < 0 && nx < lo) { hdir = 1; gap = 2; nx = place(); }
      }
      let ny = py + dy;
      if (mode === 'down') {   // never land right under an earlier layer of this same shaft: keep at least 5 tiles of room above you
        for (let tries = 0; tries < 6; tries++) {
          let bad = false;
          for (let k = placedP.length - 2; k >= 0 && k >= placedP.length - 14; k--) { const q = placedP[k]; if (q.x1 > nx - 1 && q.x0 < nx + L + 1 && q.top < ny && ny - (q.top + 4) < 5) { bad = true; break; } }
          if (!bad) break; ny++;
        }
      }
      const h = water ? 4 : 2;
      if (o.ok && !(seeG ? o.ok(nx - gap, ny, L + gap, h) : o.ok(nx, ny, L, h))) break;
      if (seeG) see.push([nx - gap / 2, ny + 0.15, gap / 2 + 0.8, 0]);

      const thI = TH[seg.th];
      let t = 1, hz = 0;
      if (!rest && !last && !narrow && !water && !seeG && !nextSee && Rn() < sp('ice')) t = 3;
      if (last) {
        rects.push([nx, ny, L, 1, 4, thI, gid]);
        rects.push([nx, ny + 1, L, 1, 1, thI, gid]);
        fin = [nx, ny, L];
      } else if (water) {
        const w = ri(4, L - 4), off = ri(2, L - w - 2);
        rects.push([nx, ny, L, 4, 1, thI, gid]);            // thick platform...
        rects.push([nx + off, ny, w, 3, 5, thI, gid]);      // ...with a 3-deep water pool carved into it
      } else {
        rects.push([nx, ny, L, 2, t, thI, gid]);
        if (L >= 5) {   // a hand-built underside, in a style that depends on the place, so islands do not all look alike
          const un = sp('un') ? pick(sp('un')) : 'round';
          if (un === 'flat') rects.push([nx, ny + 2, L, 1, 1, thI, gid]);
          else if (un === 'legs') { rects.push([nx + 1, ny + 2, 1, 2, 1, thI, gid]); rects.push([nx + L - 2, ny + 2, 1, 2, 1, thI, gid]); }
          else if (un === 'ragged') { for (let q = 1; q < L - 1; q++) if (Rn() < 0.6) rects.push([nx + q, ny + 2, 1, Rn() < 0.4 ? 2 : 1, 1, thI, gid]); }
          else if (un === 'stalac') { rects.push([nx + 1, ny + 2, L - 2, 1, 1, thI, gid]); for (let q = 2; q < L - 2; q += 2) if (Rn() < 0.7) rects.push([nx + q, ny + 3, 1, 1, 1, thI, gid]); }
          else if (un === 'stem') { rects.push([nx + 1, ny + 2, L - 2, 1, 1, thI, gid]); rects.push([nx + (L >> 1) - 1, ny + 3, 2, 1, 1, thI, gid]); }
          else { rects.push([nx + 1, ny + 2, L - 2, 1, 1, thI, gid]); if (L >= 7) rects.push([nx + 2, ny + 3, L - 4, 1, 1, thI, gid]); }
        }
      }
      if (!rest && !last && !narrow && !water && !seeG && !nextSee && (t === 1 || Rn() < 0.25)) {
        if (L >= 7 && !rest && Rn() < sp('lava')) {
          const lw = ri(1, 2), off = ri(2, L - lw - 2);
          rects.push([nx + off, ny, lw, 2, 2, thI, gid]);   // lava pit
          hz = 1;
        } else if (L >= 7 && Rn() < sp('pillar')) {
          const off = ri(2, L - 4);   // leaves 3+ tiles to land on after hopping it
          rects.push([nx + off, ny - 1, 1, 1, 2, thI, gid]); // lava block on top
          hz = 1;
        }
      }
      if (!hz && !last && !water && !narrow && !rest && !seeG && !nextSee && t === 1 && mode === 'right' && L >= 6 && Rn() < 0.12) {
        rects.push([nx + L - 3, ny - 1, 3, 1, 1, thI, gid]);   // raised ledge at the exit end
        hz = 1;
      }
      path.push([nx, ny, L, thI, mode === 'right' ? 0 : mode === 'down' ? 1 : 2, gid, seg.cave ? 1 : 0, h, seg.lavasea ? 1 : 0,
        (!hz && !last && !water && !narrow && !seeG && !nextSee && t === 1 && L >= 7) ? 1 : 0, rest ? 1 : 0, 0, seeG]);
      placedP.push({ x0: nx, x1: nx + L, top: ny }); px = nx; py = ny; pl = L;
    }
    return { rects, fin, path, ng, see };
  }

  const cache = {}, cacheOrder = [];

  const has = idx => !!cache[seedClamp(idx)];   // (v265) a map already made (a classic level is quick to make anyway)
  function put(idx, map) {   // (v265) a map made somewhere else (a device makes worlds in a background worker, so the screen never stops for it): kept as if made here
    idx = seedClamp(idx); if (!map || cache[idx] || map.idx !== idx) return; cache[idx] = map; cacheOrder.push(idx); while (cacheOrder.length > 3) delete cache[cacheOrder.shift()];
  }
  function generate(idx) {
    idx = seedClamp(idx);   // (v263: any seed)
    if (cache[idx]) return cache[idx];
    const map = idx < CLASSIC ? build(idx, DEFS[idx]) : isUniq(idx) ? blank(idx) : scatter(baseOf(idx), idx);   // (v264: a classic level exactly as it was; any other seed a whole world)
    cache[idx] = map; cacheOrder.push(idx);
    while (cacheOrder.length > 3) delete cache[cacheOrder.shift()];   /* (v265: three: the map you are on, and one or two made ahead) */   // (big maps would add up: only the latest few are kept)
    return map;
  }
  function build(idx, d) {   // one level (a classic one, or one region of a world) from its recipe
    const occ = Occ(), occB = Occ();   // occ: platforms + their jump room; occB: just the solid bodies (for floating districts)
    let ABS = null;
    const rects = [], gz = {};
    let gidN = 0, branchCount = 0; const chains = [];
    const MAXB = 1500;
    const coins = [], gad = { doors: [], plates: [], btns: [], see: [] }, decor = [];
    const coin = (x, y, k) => coins.push([x, y, k || 0]);
    const coinRow = (x, y, n, st, k) => { for (let i = 0; i < n; i++) coin(x + i * st, y, k); };
    const BR = rng(d.seed + 4242);
    const bri = (a, b) => a + Math.floor(BR() * (b - a + 1));
    /* every map has its own "taste" (made from its own seed, so everybody gets the same one): which extra shapes it likes to put on its platforms,
       how often it swaps a plain structure for one, and how many high-up ledges (a power jump reaches them) it has. This never touches the route itself. */
    const VR = rng(d.seed * 7 + 12345), VK = ['mesa', 'pyr', 'pillars', 'ridge', 'ruin', 'cairn', 'ledge', 'steps', 'notch', 'bumps'];
    const VW = VK.map(() => { const u = VR(); return u < 0.3 ? 0 : 0.6 + VR() * 3; }); if (!VW.some(w => w > 0)) VW[Math.floor(VR() * VK.length)] = 2;
    const VP = 0.35 + VR() * 0.5, VFP = 0.1 + VR() * 0.5, VFW = [3 + Math.floor(VR() * 2), 5 + Math.floor(VR() * 3)];
    const vri = (a, b) => a + Math.floor(VR() * (b - a + 1));
    function vpick() { let t = 0; for (const w of VW) t += w; let u = VR() * t; for (let i = 0; i < VK.length; i++) { u -= VW[i]; if (u < 0) return VK[i]; } return VK[0]; }
    const vfree = (x0, y0, x1, y1) => { for (let y = Math.floor(y0); y < y1; y++) for (let x = Math.floor(x0); x < x1; x++) if (typeAt(x, y)) return false; return true; };
    function stampVar(kind, e) {   // one of this map's own shapes, standing on platform e (3 tiles clear of both ends, so the way across is never blocked)
      const L = e[2], y = e[1], th = e[3], g = e[5], lo = e[0] + 3, room = L - 6;
      if (room < 4) return;
      const add = (x, yy, w, h) => { if (vfree(x, yy, x + w, yy + h)) addRect([x, yy, w, h, 1, th, g]); };
      if (kind === 'mesa') { const w = Math.min(room, vri(4, 8)), h = vri(2, 3); add(lo + vri(0, room - w), y - h, w, h); }
      else if (kind === 'pyr') { const w = Math.min(room, 6); const x = lo + vri(0, room - w); add(x, y - 1, 6, 1); add(x + 1, y - 2, 4, 1); add(x + 2, y - 3, 2, 1); }
      else if (kind === 'pillars') { const n = Math.min(vri(2, 3), Math.floor((room + 2) / 4)); const x = lo + vri(0, room - (n * 4 - 3)); for (let i = 0; i < n; i++) { const h = vri(2, 4); add(x + i * 4, y - h, 1, h); } }
      else if (kind === 'ridge') { const n = vri(3, 5), x = lo + vri(0, Math.max(0, room - (n * 2 - 1))); for (let i = 0; i < n; i++) add(x + i * 2, y - 1, 1, 1); }
      else if (kind === 'ruin') { const w = Math.min(room, vri(4, 6)), x = lo + vri(0, room - w); let h = vri(1, 3); for (let i = 0; i < w; i++) { add(x + i, y - h, 1, h); h = Math.max(1, Math.min(3, h + vri(-1, 1))); } }
      else if (kind === 'cairn') { const x = lo + vri(0, room - 3); add(x, y - 1, 3, 1); add(x + 1, y - 2, 1, 1); }
      else if (kind === 'ledge') { const w = Math.min(room, vri(4, 6)), x = lo + vri(0, room - w); if (vfree(x, y - 6, x + w, y - 3)) { addRect([x, y - 4, w, 1, 1, th, g]); for (let i = 0; i < w - 1; i += 2) coin(x + 0.5 + i, y - 5.0, 0); } }
      else if (kind === 'steps') { const n = Math.min(3, Math.floor(room / 2)), x = lo + vri(0, Math.max(0, room - n * 2)); for (let i = 0; i < n; i++) add(x + i * 2, y - (i + 1), 2, i + 1); }
      else if (kind === 'notch') { const w = Math.min(room, vri(5, 8)), x = lo + vri(0, room - w); add(x, y - 2, 2, 2); add(x + w - 2, y - 2, 2, 2); add(x + 2, y - 1, w - 4, 1); }
      else if (kind === 'bumps') { const w = Math.min(room, vri(6, 10)), x = lo + vri(0, room - w); for (let i = 0; i < w; i += 3) add(x + i, y - 1, vri(1, 2), 1); }
    }
    const LS = d.ls, xl = d.xl, xr = d.xr, UPN = d.up, DNN = d.dn;
    const GY = LS * (DNN + 1) + (d.gOff || 0), YB = GY + 62, YT = -LS * (UPN - 1) - 40;
    const BP = { ice: 0.08, lava: 0.1, pillar: 0.06, narrow: 0.05, water: 0.1, wd: d.wd, gp: d.gp, oo: d.oo, un: d.un };

    const rIdx = new Map();   // rectangles by 16x16 tile cell, so "what is at this tile?" is quick
    function addRect(r) {
      rects.push(r);
      for (let cx = Math.floor(r[0] / 16); cx <= Math.floor((r[0] + r[2] - 1) / 16); cx++) for (let cy = Math.floor(r[1] / 16); cy <= Math.floor((r[1] + r[3] - 1) / 16); cy++) { const k = cx * 100003 + cy; let l = rIdx.get(k); if (!l) rIdx.set(k, l = []); l.push(r); }
      let z = gz[r[6]];
      if (!z) z = gz[r[6]] = [1e9, 1e9, -1e9, -1e9, r[5]];
      if (r[0] < z[0]) z[0] = r[0]; if (r[1] < z[1]) z[1] = r[1];
      if (r[0] + r[2] > z[2]) z[2] = r[0] + r[2]; if (r[1] + r[3] > z[3]) z[3] = r[1] + r[3];
    }
    const boxOf = e => [e[0] - 1, e[1] - 6, e[0] + e[2] + 1, e[1] + e[7] + 2];

    // put a relative chain into the world: origin platform spans [X, X+PL] at height Y; dir -1 mirrors it
    function placeChain(res, X, Y, PL, dir, gbase) {
      for (const r of res.rects) {
        const w = r[2], x = dir > 0 ? X + r[0] : X + PL - r[0] - w;
        addRect([x, Y + r[1], w, r[3], r[4], r[5], r[6] + gbase]);
      }
      for (const q of (res.see || [])) gad.see.push([dir > 0 ? X + q[0] : X + PL - q[0], Y + q[1], q[2], q[3]]);
      const out = [];
      for (const e of res.path) {
        const x = dir > 0 ? X + e[0] : X + PL - e[0] - e[2];
        const w = [x, Y + e[1], e[2], e[3], e[4], e[5] + gbase, e[6], e[7], e[8], e[9], e[10] || 0, 0, e[12] || 0];
        out.push(w); const b = boxOf(w); w.box = occ.add(b[0], b[1], b[2], b[3]); w.bb = occB.add(w[0] - 1, w[1] - 1, w[0] + w[2] + 1, w[1] + w[7] + 1);
      }
      return out;
    }

    // a tunnel roof above cave-themed 'right' platforms (never where something else lives)
    function addCeilings(pw) {
      for (let i = 0; i < pw.length; i++) {
        const e = pw[i];
        if (!e[6] || e[4] !== 0) continue;
        let m = 1e9;
        for (let j = Math.max(0, i - 3); j <= Math.min(pw.length - 1, i + 3); j++) m = Math.min(m, pw[j][1]);
        const cy = m - 10, a = e[0], b = e[0] + e[2];
        let x0 = a, x1 = b;
        if (i > 0) { const p = pw[i - 1], pa = p[0], pb = p[0] + p[2]; if (pb <= a) x0 = pb; else if (b <= pa) x1 = pa; }
        if (!occ.free(x0, cy - 5, x1, cy)) continue;
        occ.add(x0, cy - 5, x1, cy);
        addRect([x0, cy - 5, x1 - x0, 5, 1, e[3], e[5]]);
        for (let x = x0 + 1; x < x1 - 1; x += 3) if (BR() < 0.4) addRect([x, cy, 1, 1, 1, e[3], e[5]]);   // hanging rock
      }
    }
    // little things to climb on
    function addStructures(pw, chance) {
      for (let i = 0; i < pw.length; i++) {
        const e = pw[i];
        if (!e[9] || e[4] !== 0 || BR() > (chance === undefined ? 0.5 : chance)) continue;
        const L = e[2], y = e[1], th = e[3], g = e[5], k = BR();
        e[9] = 0;   // something stands here now
        const vv = (L >= 10 && VR() < VP) ? vpick() : null;   // (a separate random stream: the plain draws below stay exactly as before)
        const ar = vv ? (() => {}) : addRect;
        if (k < 0.4) {            // little hill: steps up and down, one tile each
          const w = bri(5, L - 4), x = e[0] + bri(2, L - w - 2);
          ar([x, y - 1, w, 1, 1, th, g]); ar([x + 1, y - 2, w - 2, 1, 1, th, g]);
          if (w >= 7) ar([x + 2, y - 3, w - 4, 1, 1, th, g]);
        } else if (k < 0.65) {    // two stumps to hop between
          const x = e[0] + bri(2, L - 7);
          ar([x, y - 2, 1, 2, 1, th, g]); ar([x + 4, y - 2, 1, 2, 1, th, g]);
        } else if (k < 0.85) {    // a single block
          ar([e[0] + bri(2, L - 5), y - 1, 2, 1, 1, th, g]);
        } else if (k < 0.93 && L >= 7) {   // a Jenga tower or a crate pyramid to knock down
          const x = e[0] + bri(2, L - 5);
          if (BR() < 0.55) jenga(x, y, bri(4, 7)); else cratePyramid(x, y, bri(3, 4));
          continue;
        } else if (L >= 12 && !e[6]) {   // an arch to walk through
          const x = e[0] + bri(2, L - 9);
          ar([x, y - 4, 1, 4, 1, th, g]); ar([x + 5, y - 4, 1, 4, 1, th, g]); ar([x - 1, y - 5, 8, 1, 1, th, g]);
        }
        if (vv) stampVar(vv, e);
      }
    }
    // high-up ledges with coins (and now and then a gem): only a power jump gets you there
    function floaters(pw, prob) {
      for (let i = 0; i < pw.length; i++) {
        const e = pw[i];
        if (e[2] < 9 || e[4] !== 0 || VR() > prob) continue;
        const w = vri(VFW[0], VFW[1]), x = e[0] + vri(2, e[2] - w - 2), ty = e[1] - vri(8, 9);
        if (!occ.free(x - 1, ty - 3, x + w + 1, ty + 3) || !vfree(x - 1, ty - 4, x + w + 1, ty + 3)) continue;
        occ.add(x - 1, ty - 3, x + w + 1, ty + 3);
        addRect([x, ty, w, 1, 1, e[3], e[5]]);
        for (let c = 0; c < w - 1; c += 1) coin(x + 0.5 + c, ty - 1.0, 0);
        if (VR() < 0.18) coin(x + w / 2, ty - 2.2, 2);
      }
    }
    // pushable yellow crates and balls (each player gets their own copy; they are optional toys and shortcuts)
    const props = [];
    function jenga(x, y, layers) {      // a Jenga-style tower of small crates: knock it over
      for (let k = 0; k < layers; k++) {
        const ty = y - 0.9 * k - 0.02;
        if (k % 2 === 0) { props.push([0, x, ty]); props.push([0, x + 0.96, ty]); } else { props.push([0, x + 0.48, ty]); }
      }
    }
    function cratePyramid(x, y, rows) {
      for (let r = 0; r < rows; r++) for (let c = 0; c < rows - r; c++) props.push([0, x + r * 0.5 + c * 0.96, y - 0.9 * r - 0.02]);
    }
    function crateColumn(x, y, n) { for (let k = 0; k < n; k++) props.push([0, x, y - 0.9 * k - 0.02]); }
    function padShelf(e) {   // a bounce pad that throws you up to a shelf full of coins
      const x = e[0] + 2 + bri(0, Math.max(0, e[2] - 9)), y = e[1];
      if (!occ.free(x - 2, y - 14, x + 9, y - 5)) return false;
      occ.add(x - 2, y - 14, x + 9, y - 5);
      addRect([x, y, 3, 1, 6, e[3], e[5]]);
      const sx = x + 2 + (BR() < 0.5 ? 0 : 1), sh = bri(6, 7);
      addRect([sx, y - sh, 6, 2, 1, e[3], e[5]]);
      coinRow(sx + 0.5 + 0.5, y - sh - 0.9, 5, 1, 0); coin(sx + 3, y - sh - 2.1, 1);
      coinRow(x + 0.5, y - 3.2, 1, 1, 0); coin(x + 1.5, y - 4.4, 0); coin(x + 1.5, y - 5.6, 0);
      return true;
    }
    function addProps(pw, prob) {
      for (let i = 0; i < pw.length; i++) {
        const e = pw[i];
        if (!e[9] || BR() > prob) continue;
        const k = BR(), kind = k < 0.4 ? 0 : k < 0.62 ? 1 : k < 0.84 ? 2 : 3;
        if (BR() < 0.14 && e[2] >= 10) { jenga(e[0] + bri(2, e[2] - 6), e[1], bri(4, 8)); continue; }
        if (BR() < 0.25 && e[2] >= 9) { crateColumn(e[0] + bri(2, e[2] - 4), e[1], bri(3, 5)); continue; }
        const n = (kind === 0 && BR() < 0.4) ? 2 : 1;                    // sometimes two crates side by side
        const x = e[0] + bri(2, e[2] - 3);
        props.push([kind, x, e[1]]);
        if (n === 2 && x + 1 < e[0] + e[2] - 1) props.push([0, x + 1, e[1]]);
        else if (kind === 0 && BR() < 0.3) props.push([0, x, e[1] - 1]);  // stacked
      }
    }
    function addCoins(pw, dens) {
      for (let i = 0; i < pw.length; i++) {
        const e = pw[i];
        if (e[2] >= 3 && BR() < dens) {
          const n = Math.min(6, Math.floor((e[2] - 1) / 2)), x0 = e[0] + e[2] / 2 - (n - 1);
          for (let k = 0; k < n; k++) coin(x0 + k * 2, e[1] - 1.0, 0);
        }
        const nx = pw[i + 1];
        if (nx && e[4] === 0 && nx[4] === 0 && BR() < dens * 0.7) {
          const a = nx[0] >= e[0] + e[2] ? e[0] + e[2] : nx[0] + nx[2] <= e[0] ? nx[0] + nx[2] : null;
          if (a !== null) {
            const b = nx[0] >= e[0] + e[2] ? nx[0] : e[0], mid = (a + b) / 2, top = Math.min(e[1], nx[1]) - 3.4;
            coin(mid - 1, top + 0.9, 0); coin(mid, top, 0); coin(mid + 1, top + 0.9, 0);
          }
        }
      }
    }
    // a river of lava a few tiles below the platforms
    function addLavaSea(pw) {
      for (let i = 0; i < pw.length; i++) {
        const e = pw[i];
        if (!e[8] || e[4] !== 0) continue;
        let m = -1e9;
        for (let j = Math.max(0, i - 3); j <= Math.min(pw.length - 1, i + 3); j++) m = Math.max(m, pw[j][1] + pw[j][7]);
        const ly = m + 4, a = e[0], b = e[0] + e[2];
        let x0 = a, x1 = b;
        if (i > 0) { const p = pw[i - 1], pa = p[0], pb = p[0] + p[2]; if (pb <= a) x0 = pb; else if (b <= pa) x1 = pa; }
        if (!occ.free(x0, ly, x1, ly + 3)) continue;
        occ.add(x0, ly, x1, ly + 3);
        addRect([x0, ly, x1 - x0, 3, 2, e[3], e[5]]);
      }
    }

    // grow a side chain out of world platform e; tries both directions, keeps the longer one
    function grow(e, segs, seed, lite) {
      const X = e[0], Y = e[1], PL = e[2];
      let best = null;
      for (const dir of ((seed & 1) ? [1, -1] : [-1, 1])) {
        const ok = (nx, ny, L, h) => {
          const x0 = dir > 0 ? X + nx - 1 : X + PL - nx - L - 1, x1 = dir > 0 ? X + nx + L + 1 : X + PL - nx + 1;
          if (x0 < xl + 4 || x1 > xr - 4 || Y + ny < YT || Y + ny + h + 2 > YB) return false;
          if (lite) return occB.free(x0, Y + ny - 1, x1, Y + ny + h + 1);
          const okk = occ.free(x0, Y + ny - 6, x1, Y + ny + h + 2); return okk;
        };
        const res = chain({ seed: seed + (dir > 0 ? 0 : 99), segs, p: BP, withFinish: false, startW: PL, ok });
        if (!best || res.path.length > best.res.path.length) best = { res, dir };
      }
      if (!best || best.res.path.length < 3) return null;
      const base = gidN; gidN += best.res.ng;
      const out = placeChain(best.res, X, Y, PL, best.dir, base); out.forEach(q => { q[11] = best.dir; }); return out;
    }

    // finds space next to a platform for a destination of width W; fn gets a mirror-aware helper
    let lastPl = null;
    function place(e, W, up, down, fn) {
      const A = ABS;
      for (const dir of (A ? [A.side] : BR() < 0.5 ? [1, -1] : [-1, 1])) {
        const nx = A ? (dir > 0 ? A.edge : A.edge - W) : dir > 0 ? e[0] + e[2] + 3 : e[0] - 3 - W, ny = A ? A.ny : e[1];
        if (!occ.free(nx - 1, ny - up, nx + W + 1, ny + down)) continue;   // never hang over a route: you must always have room to jump
        occ.add(nx - 1, ny - up, nx + W + 1, ny + down); occB.add(nx - 1, ny - up, nx + W + 1, ny + down);
        lastPl = { nx, W, ny };
        fn({ nx, ny, W, dir, th: e[3], gid: e[5], X: (o, w) => (dir > 0 ? nx + o : nx + W - o - (w || 1)) });
        return true;
      }
      return false;
    }
    const FLAT = (c, W, hh) => { addRect([c.nx, c.ny, W, hh, 1, c.th, c.gid]); addRect([c.nx + 2, c.ny + hh, W - 4, 1, 1, c.th, c.gid]); if (W > 14) addRect([c.nx + 5, c.ny + hh + 1, W - 10, 1, 1, c.th, c.gid]); };
    function roomLake(e) { return place(e, 20, 7, 9, c => { FLAT(c, 20, 4); addRect([c.nx + 6, c.ny, 8, 3, 5, c.th, c.gid]); coinRow(c.nx + 7, c.ny + 1.5, 6, 1, 0); coin(c.nx + 10, c.ny - 2, 1); }); }
    function roomLavaLake(e) { return place(e, 20, 7, 9, c => { FLAT(c, 20, 4); addRect([c.nx + 5, c.ny, 9, 3, 2, c.th, c.gid]); addRect([c.nx + 8, c.ny, 3, 3, 1, c.th, c.gid]); coin(c.nx + 9.5, c.ny - 1, 1); coinRow(c.nx + 6, c.ny - 3.2, 7, 1, 0); }); }
    function roomPyramid(e) { return place(e, 18, 8, 7, c => { FLAT(c, 18, 3); addRect([c.nx + 3, c.ny - 1, 12, 1, 1, c.th, c.gid]); addRect([c.nx + 5, c.ny - 2, 8, 1, 1, c.th, c.gid]); addRect([c.nx + 7, c.ny - 3, 4, 1, 1, c.th, c.gid]); coin(c.nx + 9, c.ny - 4, 1); coinRow(c.nx + 4, c.ny - 1.9, 3, 1, 0); }); }
    function roomArch(e) { return place(e, 16, 9, 7, c => { FLAT(c, 16, 3); addRect([c.nx + 3, c.ny - 4, 1, 4, 1, c.th, c.gid]); addRect([c.nx + 12, c.ny - 4, 1, 4, 1, c.th, c.gid]); addRect([c.nx + 2, c.ny - 5, 12, 1, 1, c.th, c.gid]); coinRow(c.nx + 5, c.ny - 1, 6, 1, 0); coin(c.nx + 8, c.ny - 6.2, 1); jenga(c.nx + 7, c.ny, 5); }); }
    function roomPlay(e) {   // a playground: seesaws, a trampoline, a big ice slide, toys
      const W = 46;
      return place(e, W, 14, 8, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 4);
        addRect([X(2, 3), ny, 3, 1, 6, th, gid]); coin(X(2, 3) + 1.5, ny - 3.3, 0); coin(X(2, 3) + 1.5, ny - 5, 0);
        const sA = X(7, 7), sB = X(17, 7);
        gad.see.push([sA + 3.5, ny - 1.6, 3.2, BR() < 0.5 ? 0.12 : -0.12]); gad.see.push([sB + 3.5, ny - 1.6, 3.2, BR() < 0.5 ? 0.12 : -0.12]);
        coinRow(sA + 0.5, ny - 3.4, 7, 1, 0); coinRow(sB + 0.5, ny - 3.4, 7, 1, 0);
        props.push([3, X(26, 1), ny]); props.push([0, X(25, 1), ny]); props.push([0, X(27, 1), ny]);
        for (let i = 0; i < 4; i++) addRect([X(29 + 2 * i, 2), ny - (i + 1), 2, i + 1, 1, th, gid]);
        addRect([X(37, 3), ny - 5, 3, 5, 1, th, gid]); coin(X(37, 3) + 1.5, ny - 6.1, 1); coin(X(37, 3) + 0.5, ny - 6.1, 0); coin(X(37, 3) + 2.5, ny - 6.1, 0);
        for (let j = 0; j < 3; j++) { const top = ny - (3 - j); addRect([X(40 + 2 * j, 2), top, 2, 1, 3, th, gid]); if (3 - j > 1) addRect([X(40 + 2 * j, 2), top + 1, 2, 3 - j - 1, 1, th, gid]); }
      });
    }
    function roomPit(e) {   // a ball pit
      const W = 26;
      return place(e, W, 9, 8, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 4);
        addRect([X(0, 1), ny - 2, 1, 2, 1, th, gid]); addRect([X(W - 1, 1), ny - 4, 1, 4, 1, th, gid]);
        const x0 = Math.min(X(1, 1), X(W - 2, 1)), n = 28;
        for (let i = 0; i < n; i++) props.push([4, x0 + 0.3 + i * 0.82, ny]);
        for (let i = 0; i < n - 1; i++) props.push([4, x0 + 0.7 + i * 0.82, ny - 0.74]);
        coinRow(x0 + 4, ny - 3, 17, 1, 0); coin(x0 + 12, ny - 4.6, 1);
      });
    }
    function roomTramp(e) {   // trampolines up to coin ledges
      const W = 34;
      return place(e, W, 22, 6, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 3);
        addRect([X(3, 3), ny, 3, 1, 6, th, gid]); addRect([X(26, 3), ny, 3, 1, 6, th, gid]);
        addRect([X(8, 7), ny - 7, 7, 2, 1, th, gid]); addRect([X(11, 3), ny - 7, 3, 1, 6, th, gid]);
        addRect([X(18, 8), ny - 15, 8, 2, 1, th, gid]); addRect([X(21, 3), ny - 15, 3, 1, 6, th, gid]);
        coinRow(X(9, 5) + 0.5, ny - 8, 5, 1, 0); coin(X(20, 4) + 1, ny - 16.2, 1); coinRow(X(19, 6) + 0.5, ny - 16, 6, 1, 0);
        coin(X(5, 1), ny - 5, 0); coin(X(9, 1), ny - 10, 0); coin(X(15, 1), ny - 12, 0); coin(X(25, 1), ny - 9, 0);
        addRect([X(14, 6), ny - 22, 6, 1, 1, th, gid]); coin(X(14, 6) + 3, ny - 23.2, 2); coin(X(14, 6) + 2, ny - 23.2, 1); coin(X(14, 6) + 4, ny - 23.2, 1);
      });
    }
    function roomGauntlet(e) {   // hard: lava below, lava ceilings above, tiny platforms. gems at the end
      const n = bri(8, 12), W = n * 5 + 14;
      return place(e, W, 12, 8, c => {
        const { ny, th, gid, X } = c;
        addRect([X(0, 4), ny, 4, 2, 1, th, gid]);
        addRect([c.nx, ny + 3, W, 4, 2, th, gid]);
        let h = 0;
        for (let i = 0; i < n; i++) {
          const o = 6 + i * 5; h = clamp2(h + bri(-1, 1), -3, 2);
          addRect([X(o, 2), ny + h, 2, 2, 1, th, gid]);
          if (BR() < 0.65) addRect([X(o - 1, 4), ny + h - 6, 4, 1, 2, th, gid]);     // a lava ceiling
          else if (BR() < 0.4) addRect([X(o, 1), ny + h - 1, 1, 1, 2, th, gid]);       // a lava block on the platform
          coin(X(o, 2) + 1, ny + h - 1.1, 0); if (i % 3 === 2) coin(X(o, 2) + 1, ny + h - 2.4, 1);
        }
        const eo = 6 + n * 5;
        addRect([X(eo, 6), ny + h, 6, 2, 1, th, gid]);
        coin(X(eo, 6) + 1, ny + h - 1.1, 2); coin(X(eo, 6) + 2.5, ny + h - 1.1, 2); coin(X(eo, 6) + 4, ny + h - 1.1, 2); coin(X(eo, 6) + 2.5, ny + h - 2.5, 1);
      });
    }
    const clamp2 = (v, a, b) => (v < a ? a : v > b ? b : v);
    function roomVault(e, pw) {   // a locked treasure room: open it with a button on the way in, or with a crate on a plate
      const W = 20;
      return place(e, W, 11, 6, c => {
        const { ny, th, gid, X } = c, id = gad.doors.length;
        addRect([c.nx, ny, W, 3, 1, th, gid]); addRect([c.nx + 2, ny + 3, W - 4, 1, 1, th, gid]);
        addRect([X(7, W - 7), ny - 9, W - 7, 2, 1, th, gid]); addRect([X(W - 1, 1), ny - 9, 1, 9, 1, th, gid]);
        gad.doors.push([X(7, 1), ny - 7, 1, 7]);
        coinRow(X(9, 8) + 0.5, ny - 1, 8, 1, 1); coin(X(12, 4) + 1, ny - 3, 2); coin(X(14, 4) + 1, ny - 3, 2); coin(X(16, 4) + 1, ny - 3, 2);
        decor.push([0, X(W - 3, 1), ny]);
        let q = null;
        for (let k = pw.length - 2; k >= Math.max(0, pw.length - 5); k--) if (pw[k][2] >= 3 && pw[k][4] === 0) { q = pw[k]; break; }
        if (q && BR() < 0.5) { gad.btns.push([q[0] + 1, q[1], [id]]); decor.push([1, q[0] + 1, q[1]]); coinRow(q[0] + 1, q[1] - 1.5, 2, 1, 0); }
        else { gad.plates.push([Math.min(X(3, 1), X(4, 1)), ny, 2, [id]]); props.push([0, X(0, 1), ny]); props.push([0, X(1, 1), ny]); }
      });
    }
    function roomIsle(e) {   // a huge island: platforms above and below, a guaranteed floor in the middle, lots to push around
      const W = 64;
      return place(e, W, 20, 18, c => {
        const { ny, th, gid, X } = c, x0 = c.nx;
        addRect([x0, ny, W, 5, 1, th, gid]); addRect([x0 + 3, ny + 5, W - 6, 2, 1, th, gid]); addRect([x0 + 9, ny + 7, W - 18, 2, 1, th, gid]); addRect([x0 + 18, ny + 9, W - 36, 1, 1, th, gid]);
        for (let i = 0; i < 5; i++) { const px = x0 + 4 + i * 12 + bri(0, 3), ph = bri(5, 8); addRect([px, ny - ph, bri(4, 7), 1, 1, th, gid]); coinRow(px + 0.5, ny - ph - 1, 3, 1, 0); }
        for (let i = 0; i < 4; i++) { const px = x0 + 8 + i * 14 + bri(0, 3); addRect([px, ny + 12, bri(5, 8), 2, 1, th, gid]); coinRow(px + 1, ny + 11, 3, 1, 0); }
        jenga(x0 + 14, ny, 6); jenga(x0 + 44, ny, 7); cratePyramid(x0 + 28, ny, 4); crateColumn(x0 + 36, ny, 5);
        for (let i = 0; i < 5; i++) { const k = BR(); props.push([k < 0.4 ? 2 : k < 0.7 ? 3 : 0, x0 + 6 + i * 11 + bri(0, 4), ny]); }
        addRect([x0 + 20, ny, 3, 1, 6, th, gid]); addRect([x0 + 50, ny, 3, 1, 6, th, gid]);
        addRect([x0 + 22, ny - 14, 8, 2, 1, th, gid]); coin(x0 + 26, ny - 15.2, 1); coin(x0 + 24, ny - 15.2, 2); coin(x0 + 28, ny - 15.2, 2);
        coinRow(x0 + 3, ny - 1, 28, 2, 0);
      });
    }
    function roomOasis(e) {   // sand, a pool, stepping stones, and a bounce pad up to a ledge of gems
      const W = 30;
      return place(e, W, 10, 7, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 4);
        addRect([X(9, 12), ny, 12, 3, 5, th, gid]);
        addRect([X(11, 2), ny - 3, 2, 1, 1, th, gid]); addRect([X(15, 2), ny - 4, 2, 1, 1, th, gid]); addRect([X(19, 2), ny - 3, 2, 1, 1, th, gid]);
        coin(X(11, 2) + 1, ny - 4.2, 0); coin(X(15, 2) + 1, ny - 5.4, 1); coin(X(19, 2) + 1, ny - 4.2, 0); coinRow(X(10, 10) + 0.5, ny + 1.4, 10, 1, 0);
        addRect([X(1, 3), ny, 3, 1, 6, th, gid]); addRect([X(2, 8), ny - 9, 8, 1, 1, th, gid]);
        coinRow(X(3, 6) + 0.5, ny - 10.1, 6, 1, 2); coin(X(5, 1), ny - 4, 0);
        decor.push([2, X(W - 3, 1), ny]);
      });
    }
    function roomDunes(e) {   // a rolling run of sand hills: easy, and full of coins on the crests
      const W = 52;
      return place(e, W, 8, 6, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 3);
        for (let i = 0; i < 5; i++) {
          const w = bri(9, 11), x = 2 + i * 10, h = bri(2, 4);
          addRect([X(x, w), ny - 1, w, 1, 1, th, gid]);
          if (h >= 2) addRect([X(x + 1, w - 2), ny - 2, w - 2, 1, 1, th, gid]);
          if (h >= 3) addRect([X(x + 2, w - 4), ny - 3, w - 4, 1, 1, th, gid]);
          if (h >= 4) addRect([X(x + 3, w - 6), ny - 4, w - 6, 1, 1, th, gid]);
          coinRow(X(x + 3, 1) + 0.5, ny - h - 1.2, Math.max(2, w - 6), 1, 0);
        }
        coin(X(W - 3, 1), ny - 1.5, 2); coin(X(W - 5, 1), ny - 1.5, 2);
      });
    }
    function roomColumns(e) {   // broken temple pillars, climbing up and down
      const W = 36;
      return place(e, W, 11, 6, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 3);
        const hs = [3, 5, 7, 9, 7, 5, 8, 6]; let k = 0;
        for (let x = 3; x + 3 <= W - 3 && k < hs.length; x += 4, k++) {
          const h = hs[k]; addRect([X(x, 2), ny - h, 2, h, 1, th, gid]); addRect([X(x - 1, 4), ny - h - 1, 4, 1, 1, th, gid]);
          coin(X(x, 2) + 1, ny - h - 2.2, k === 3 ? 2 : 0); if (k % 2 === 0) coin(X(x, 2) + 1, ny - h - 3.4, 1);
        }
        coinRow(X(1, 1) + 0.5, ny - 1.2, 2, 1, 0);
      });
    }
    function roomVines(e) {   // a zig-zag ladder of small leaf platforms, going up
      const W = 16;
      return place(e, W, 26, 4, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 3);
        for (let i = 0; i < 7; i++) {
          const left = i % 2 === 0, x = left ? 0 : 10;
          addRect([X(x, 6), ny - 4 - i * 3, 6, 1, 1, th, gid]); coinRow(X(x, 6) + 1.5, ny - 5.2 - i * 3, 2, 1, i === 6 ? 2 : 0);
        }
        addRect([X(5, 6), ny - 25, 6, 1, 1, th, gid]); coin(X(5, 6) + 2, ny - 26.4, 2); coin(X(5, 6) + 4, ny - 26.4, 2); coin(X(5, 6) + 3, ny - 27.8, 1);
        addRect([X(6, 3), ny, 3, 1, 6, th, gid]);
      });
    }
    function roomCrater(e) {   // a lava pit you cross on little stones; a gem sits in the middle
      const W = 36;
      return place(e, W, 9, 8, c => {
        const { ny, th, gid, X } = c; FLAT(c, W, 4);
        addRect([X(10, 16), ny, 16, 4, 2, th, gid]);
        for (let i = 0; i < 4; i++) { addRect([X(12 + i * 4, 2), ny - 1 - (i % 2), 2, 1 + (i % 2), 1, th, gid]); coin(X(12 + i * 4, 2) + 1, ny - 2.4 - (i % 2), i === 1 ? 2 : 0); }
        coinRow(X(3, 5) + 0.5, ny - 1, 5, 1, 0); coinRow(X(28, 5) + 0.5, ny - 1, 5, 1, 0);
      });
    }
    function roomBridge(e) {   // a long, thin bridge over lava, with a few gaps to hop
      const W = 44;
      return place(e, W, 8, 8, c => {
        const { ny, th, gid, X } = c;
        addRect([X(0, 6), ny, 6, 3, 1, th, gid]); addRect([X(W - 6, 6), ny, 6, 3, 1, th, gid]);
        addRect([X(6, W - 12), ny + 4, W - 12, 3, 2, th, gid]);
        let x = 6; while (x < W - 6) { const w = bri(5, 8), ww = Math.min(w, W - 6 - x); addRect([X(x, ww), ny, ww, 1, 1, th, gid]); coinRow(X(x, ww) + 0.5, ny - 1.1, Math.max(1, ww - 1), 1, 0); x += ww + 2; }
        coin(X(W - 4, 1), ny - 1.2, 2); coin(X(W - 3, 1), ny - 1.2, 2);
      });
    }
    function roomRink(e) {   // a long sheet of ice with walls at the ends
      const W = 40;
      return place(e, W, 9, 5, c => {
        const { ny, th, gid, X } = c;
        addRect([c.nx, ny, W, 3, 1, th, gid]); addRect([X(2, W - 4), ny - 1, W - 4, 1, 3, th, gid]);
        addRect([X(0, 1), ny - 5, 1, 5, 1, th, gid]); addRect([X(W - 1, 1), ny - 5, 1, 5, 1, th, gid]);
        coinRow(X(4, 1) + 0.5, ny - 2.2, 16, 2, 0); coin(X(W - 3, 1), ny - 2.2, 2); coin(X(2, 1), ny - 2.2, 2);
      });
    }
    /* ---- more big places: gate halls, seesaw runs, slaloms, parkour towers ---- */
    function roomGateHall(e) {   // a hall cut in two by a door. Hop up to a switch on a high ledge, or park a crate on the plate. Treasure waits behind it.
      const W = 40;
      return place(e, W, 15, 7, c => {
        const { ny, th, gid, X } = c, id = gad.doors.length;
        FLAT(c, W, 4);
        addRect([X(0, 1), ny - 6, 1, 6, 1, th, gid]);
        addRect([X(2, 3), ny, 3, 1, 6, th, gid]); addRect([X(7, 6), ny - 6, 6, 2, 1, th, gid]);
        gad.btns.push([X(10, 1), ny - 6, [id]]); decor.push([1, X(10, 1), ny - 6]); coinRow(X(7, 6) + 0.5, ny - 7.4, 5, 1, 0);
        gad.plates.push([Math.min(X(15, 1), X(16, 1)), ny, 2, [id]]);
        props.push([0, X(18, 1), ny]); props.push([0, X(19, 1), ny]); props.push([0, X(20, 1), ny]);
        gad.doors.push([X(24, 1), ny - 7, 1, 7]); addRect([X(24, 1), ny - 15, 1, 8, 1, th, gid]); decor.push([2, X(24, 1), ny]);
        // behind the door: the vault
        addRect([X(W - 1, 1), ny - 15, 1, 15, 1, th, gid]); addRect([X(25, W - 25), ny - 15, W - 25, 1, 1, th, gid]);
        coinRow(X(26, 9) + 0.5, ny - 1.2, 8, 1, 1); coinRow(X(27, 7) + 0.5, ny - 3.4, 6, 1, 2); coin(X(30, 1), ny - 5.4, 2);
        jenga(X(33, 2), ny, 6); cratePyramid(X(36, 2), ny, 3);
        decor.push([0, X(W - 3, 1), ny]);
      });
    }
    function roomSeesawRun(e) {   // three lava gaps in a row, each with a teeter-totter laid across it
      const W = 52;
      return place(e, W, 9, 8, c => {
        const { ny, th, gid, X } = c;
        addRect([c.nx, ny + 4, W, 3, 1, th, gid]);
        let o = 0; const parts = [5, 9, 5, 10, 5, 9, 9];
        parts.forEach((w, k) => {
          const x = X(o, w);
          if (k % 2 === 0) { addRect([x, ny, w, 4, 1, th, gid]); coinRow(x + 0.5, ny - 1.2, Math.max(1, w - 1), 1, 0); }
          else { addRect([x, ny, w, 4, 2, th, gid]); gad.see.push([x + w / 2, ny + 0.15, w / 2 + 0.8, BR() < 0.5 ? 0.12 : -0.12]); coinRow(x + 1, ny - 3.6, w - 2, 1, k === 3 ? 1 : 0); }
          o += w;
        });
        addRect([X(0, 1), ny - 4, 1, 4, 1, th, gid]); addRect([X(W - 1, 1), ny - 4, 1, 4, 1, th, gid]);
        coin(X(W - 4, 1), ny - 1.4, 2); coin(X(W - 3, 1), ny - 1.4, 2);
      });
    }
    function roomSlalom(e) {   // a long sheet of ice dotted with lava blocks to hop over, with walls at the ends
      const W = 46;
      return place(e, W, 10, 5, c => {
        const { ny, th, gid, X } = c;
        addRect([c.nx, ny, W, 3, 1, th, gid]); addRect([X(1, W - 2), ny - 1, W - 2, 1, 3, th, gid]);
        addRect([X(0, 1), ny - 7, 1, 7, 1, th, gid]); addRect([X(W - 1, 1), ny - 7, 1, 7, 1, th, gid]);
        for (let o = 9; o < W - 6; o += bri(6, 8)) { addRect([X(o, 1 + (BR() < 0.3 ? 1 : 0)), ny - 2, 1, 1, 2, th, gid]); coin(X(o, 1) + 0.5, ny - 4.2, 0); coin(X(o, 1) + 0.5, ny - 5.4, 0); }
        coinRow(X(2, 1) + 0.5, ny - 2.4, 5, 1, 0); coin(X(W - 3, 1), ny - 2.4, 2); coin(X(W - 5, 1), ny - 2.4, 2);
      });
    }
    function roomParkour(e) {   // a sea of lava and a staircase of tiny stones: precision jumping, gems at the top
      const W = 42;
      return place(e, W, 20, 8, c => {
        const { ny, th, gid, X } = c;
        addRect([X(0, 5), ny, 5, 3, 1, th, gid]);
        addRect([X(5, W - 10), ny + 4, W - 10, 3, 2, th, gid]); addRect([c.nx, ny + 7, W, 1, 1, th, gid]);
        let o = 7, y = ny;
        for (let i = 0; i < 7; i++) {
          const dy = bri(-1, 1) - (i > 1 ? 1 : 0); y = Math.max(ny - 14, Math.min(ny, y + dy));
          addRect([X(o, 2), y, 2, 1, 1, th, gid]); coin(X(o, 2) + 1, y - 1.2, i === 3 ? 1 : 0);
          o += bri(4, 5);
        }
        o = Math.min(o, W - 7); addRect([X(o, 6), y - 1, 6, 2, 1, th, gid]);
        coinRow(X(o, 6) + 0.5, y - 2.2, 5, 1, 2); coin(X(o, 6) + 3, y - 3.8, 2);
      });
    }
    // how often each kind of place turns up (a map can change these to feel different)
    const RW0 = { gatehall: 12, seesaw: 8, slalom: 5, parkour: 8, up: 7, lake: 5, lava: 6, pyramid: 5, arch: 5, play: 14, pit: 10, vault: 14, gauntlet: 12, tramp: 10, isle: 12, oasis: 0, dunes: 0, columns: 0, vines: 0, crater: 0, bridge: 0, rink: 0 };
    const RW = Object.assign({}, RW0, d.rw || {});
    const RFN = { lake: roomLake, lava: roomLavaLake, pyramid: roomPyramid, arch: roomArch, play: roomPlay, pit: roomPit, vault: roomVault, gauntlet: roomGauntlet, tramp: roomTramp, isle: roomIsle,
      oasis: roomOasis, dunes: roomDunes, columns: roomColumns, vines: roomVines, crater: roomCrater, bridge: roomBridge, rink: roomRink, gatehall: roomGateHall, seesaw: roomSeesawRun, slalom: roomSlalom, parkour: roomParkour };
    const RKEYS = Object.keys(RW).filter(k => RW[k] > 0), RSUM = RKEYS.reduce((a, k) => a + RW[k], 0);
    function pickRoom(noUp) {
      let r = BR() * (noUp ? RSUM - (RW.up || 0) : RSUM);
      for (const k of RKEYS) { if (noUp && k === 'up') continue; r -= RW[k]; if (r <= 0) return k; }
      return 'play';
    }
    function room(e, pw) {
      const k = pickRoom(false);
      if (k === 'up') { grow(e, [S('up', bri(6, 12), THEMES[e[3]].id)], bri(1, 99999)); return; }
      let ok = RFN[k](e, pw);
      if (!ok) roomLake(e) || roomArch(e);
    }

    // floating districts: a bounce pad on the route throws you up to an island full of things to do
    function skyDistricts(pw) {
      let i = bri(2, 5);
      while (i < pw.length - 3) {
        const e = pw[i];
        if (e[9] && e[4] === 0 && !e[6] && e[2] >= 8) {
          let side = BR() < 0.5 ? 1 : -1, px = side > 0 ? e[0] + e[2] - 4 : e[0] + 1;
          const kinds = null;
          for (let t = 0; t < 10; t++) {
            if (t > 0 && t % 2 === 0) { side = -side; px = side > 0 ? e[0] + e[2] - 4 : e[0] + 1; }
            const up = 6 + (t >> 2);
            const fn = RFN[pickRoom(true)];
            ABS = { side, edge: side > 0 ? px + 5 : px - 2, ny: e[1] - up };
            const ok = fn(e, []);
            ABS = null;
            if (ok) {
              addRect([px, e[1], 3, 1, 6, e[3], e[5]]); e[9] = 0;
              coin(px + 1.5, e[1] - 3, 0); coin(px + 1.5, e[1] - 5, 0);
              break;
            }
          }
        }
        i += bri(1, 3);
      }
    }
    function branches(pw, depth) {
      let i = bri(3, 6);
      while (i < pw.length - 3 && branchCount < MAXB) {
        makeBranch(pw[i], depth);
        i += bri(d.br[0], d.br[1]) * (depth ? 1.6 : 1) | 0;
      }
    }
    function makeBranch(e, depth) {
      const cand = UNDER[THEMES[e[3]].id] || ['cave'];
      const th = cand[Math.floor(BR() * cand.length)], cave = THEMES[TH[th]].cave ? 1 : 0;
      const ice = (th === 'snow' || th === 'icecave') ? 0.35 : 0.08;
      let pw = null;
      for (let attempt = 0; attempt < 4 && !pw; attempt++) {
        const f = [1, 0.7, 0.45, 0.3][attempt], sc = (a, b) => bri(Math.max(3, Math.round(a * f)), Math.max(4, Math.round(b * f)));
        let segs;
        if (e[4] === 0) {   // route runs sideways -> shafts down or towers up
          segs = BR() < 0.6 ? [S('down', sc(8, 26), th, { ice }), S('right', sc(6, 18), th, { cave, ice })]
            : [S('up', sc(8, 22), th, { ice }), S('right', sc(6, 16), th, { ice })];
        } else {            // route runs up/down -> tunnels out sideways
          segs = [S('right', sc(10, 34), th, { cave, ice })];
          if (BR() < 0.45) segs.push(S('down', sc(4, 12), th, { ice }), S('right', sc(6, 14), th, { cave, ice }));
        }
        pw = grow(e, segs, bri(1, 99999));
      }
      if (!pw) return;
      branchCount++; chains.push([e].concat(pw));
      addStructures(pw);
      gates(pw, 0.4, true);
      addProps(pw, 0.6);
      addCeilings(pw);
      addCoins(pw, 0.7);
      if (BR() < 0.22) padShelf(pw[bri(0, pw.length - 1)]);
      room(pw[pw.length - 1], pw);
      if (depth < 4 && BR() < 0.7) branches(pw, depth + 1);
    }

    /* ================= the world: ground, lanes, ladders ================= */
    const GR = rng(d.seed + 999);
    const gri = (a, b) => a + Math.floor(GR() * (b - a + 1));
    const gpick = a => a[Math.floor(GR() * a.length)];
    const bands = d.bands;
    const bandAt = x => { for (let i = 0; i < bands.length; i++) if (x < bands[i].x1) return i; return bands.length - 1; };
    const bx0 = i => (i === 0 ? xl : bands[i - 1].x1), bx1 = i => Math.min(xr, bands[i].x1);
    const mainSet = new Set();
    const laneOf = (bi, r) => { const v = bands[bi].lane(r); const th = Array.isArray(v) ? v[0] : v, ex = Array.isArray(v) ? v[1] : {}; const o = Object.assign({}, TOPT[th] || {}, d.lo, ex, { th });
      if (d.hz) for (const k in d.hz) if (o[k] !== undefined || k === 'lava' || k === 'water') o[k] = Math.min(k === 'water' ? 0.35 : 0.65, (o[k] === undefined ? (k === 'lava' ? 0.1 : 0.08) : o[k]) * d.hz[k]);   // some levels are meaner than others
      return o; };

    // soft coloured backgrounds: one block per band and lane, so the sky above the ground changes with the place and the height
    const bgG = [];
    for (let bi = 0; bi < bands.length; bi++) {
      for (let r = -DNN - 1; r <= UPN - 1; r++) {
        const g = gidN++, y0 = r === UPN - 1 ? YT - 30 : -LS * r - LS / 2, y1 = r === -DNN - 1 ? YB : -LS * r + LS / 2;
        const th = r === -DNN - 1 ? bands[bi].g.th : laneOf(bi, r).th;
        gz[g] = [bx0(bi) - 2, y0, bx1(bi) + 2, y1, TH[th]]; bgG.push(g);
      }
    }
    const startGid = gidN++;
    const hubTh = TH[laneOf(bandAt(0), 0).th];

    /* --- the ground --- */
    const NW = xr - xl + 1, gh = new Int16Array(NW).fill(GY), tt = new Uint8Array(NW);
    const gi = x => x - xl, gfeat = [], gruns = [], noUG = [];
    const bandG = bands.map(() => gidN++);
    const fill = (x0, x1, lvl, t) => { for (let x = Math.max(xl, x0); x < Math.min(xr + 1, x1); x++) { gh[gi(x)] = lvl; tt[gi(x)] = t || 0; } };
    const RFNG = { lake: roomLake, lava: roomLavaLake, pyramid: roomPyramid, arch: roomArch, play: roomPlay, pit: roomPit, vault: roomVault, oasis: roomOasis, dunes: roomDunes, columns: roomColumns, crater: roomCrater, rink: roomRink, vines: roomVines, tramp: roomTramp, gauntlet: roomGauntlet, bridge: roomBridge, gatehall: roomGateHall, seesaw: roomSeesawRun, slalom: roomSlalom, parkour: roomParkour, isle: roomIsle };
    const gwpick = w => { let s = 0, ks = Object.keys(w); ks.forEach(k => { s += w[k]; }); let r = GR() * s; for (const k of ks) { r -= w[k]; if (r <= 0) return k; } return 'plain'; };
    const gmid = (x0, w) => x0 + w / 2;
    (function ground() {
      let level = GY, x = xl + 4, since = 0;
      while (x < xr - 6) {
        const bi = bandAt(x), bd = bands[bi], g = bd.g, gth = TH[g.th], gid = bandG[bi], amp = g.amp;
        const kind = since < 2 ? 'plain' : gwpick(g.w);
        since++;
        if (kind === 'plain') {
          const n = gri(2, 4);
          for (let k = 0; k < n && x < xr - 6; k++) {
            level = Math.max(GY - amp, Math.min(GY + amp, level + gpick([-2, -1, -1, 0, 0, 0, 1, 1, 2])));
            const len = gri(3, 9); fill(x, x + len, level); if (len >= 5) gruns.push([x, level, len, gth, 0, gid, 0, 2, 0, 1, 0]); x += len;
          }
        } else if (kind === 'hill') {
          const rise = gri(3, 6), top = gri(4, 10); let s = 0;
          for (let k = 1; k <= rise; k++) { fill(x, x + 2, level - k); x += 2; }
          fill(x, x + top, level - rise); coinRow(x + 1, level - rise - 1.2, Math.min(5, top - 1), 1, 0); gruns.push([x, level - rise, top, gth, 0, gid, 0, 2, 0, 1, 0]); x += top;
          for (let k = rise - 1; k >= 0; k--) { fill(x, x + 2, level - k); x += 2; }
          since = 0;
        } else if (kind === 'pond') {
          const w = g.pw ? gri(g.pw[0], g.pw[1]) : gri(9, 16);
          fill(x, x + w, level + 3); fill(x, x + 1, level + 1); fill(x + w - 1, x + w, level + 1);
          gfeat.push([x + 1, level, w - 2, 3, 5, gth, gid]); coinRow(x + 2, level + 1.5, Math.min(7, w - 4), 1, 0);
          if (w > 11) { for (let k = 1; k <= Math.floor(w / 9); k++) gfeat.push([x + Math.round(w * k / (Math.floor(w / 9) + 1)) - 1, level + 1, 2, 2, 1, gth, gid]); }
          x += w; since = 0;
        } else if (kind === 'lava') {
          const w = g.lw ? gri(g.lw[0], g.lw[1]) : gri(4, 11), dep = 4;
          fill(x, x + w, level + dep); gfeat.push([x, level, w, dep, 2, gth, gid]);
          const useSee = w >= 8 && w <= 11 && GR() < 0.45;   // sometimes a teeter-totter is laid across the lava instead of stepping stones
          if (useSee) gad.see.push([x + w / 2, level + 0.15, w / 2 + 0.8, 0]);
          else if (w >= 6) { const n = Math.max(1, Math.floor((w - 1) / 5)); for (let k = 1; k <= n; k++) { const sx = Math.round(x + (w * k) / (n + 1)) - 1; gfeat.push([sx, level, 2, dep, 1, gth, gid]); } }
          coin(x + w / 2, level - 3.2, 1); coinRow(x + 1, level - 1.4, Math.max(1, w - 2), 1, 0);
          x += w; since = 0;
        } else if (kind === 'chasm') {
          const w = gri(14, 22), dep = 5;
          fill(x, x + w, level + dep); gfeat.push([x, level, w, dep, 2, gth, gid]);
          let px = x; while (px < x + w) { const pw = Math.min(gri(3, 5), x + w - px); if (pw >= 2) { gfeat.push([px, level, pw, 1, 1, gth, gid]); coinRow(px + 0.5, level - 1.1, Math.max(1, pw - 1), 1, 0); } px += pw + 2; }
          gfeat.push([x - 1, level - 1, 1, 1, 1, gth, gid]); gfeat.push([x + w, level - 1, 1, 1, 1, gth, gid]);
          coin(x + w / 2, level - 3, 2);
          x += w; since = 0;
        } else if (kind === 'ice') {
          const len = gri(10, 26); fill(x, x + len, level, 3); gruns.push([x, level, len, gth, 0, gid, 0, 2, 0, 0, 0]); x += len;
        } else if (kind === 'pillars') {
          const len = gri(16, 28); fill(x, x + len, level);
          for (let px = x + 3; px < x + len - 4; px += gri(4, 6)) {
            const h = gri(2, 7); gfeat.push([px, level - h, 2, h, 1, gth, gid]); if (GR() < 0.6) gfeat.push([px - 1, level - h - 1, 4, 1, 1, gth, gid]);
            coin(px + 1, level - h - (GR() < 0.6 ? 2.4 : 1.2), GR() < 0.2 ? 1 : 0);
          }
          x += len; since = 0;
        } else {   // room: a proper destination standing on the ground
          const rk = GR() < 0.4 ? gpick(['gatehall', 'parkour', 'seesaw', 'slalom', 'gauntlet', 'bridge', 'gatehall', 'isle']) : gpick(g.rooms), fn = RFNG[rk];
          ABS = { side: 1, edge: x + 1, ny: level }; lastPl = null;
          const e = [x, level, 4, gth, 0, gid, 0, 2, 0, 0, 0];
          let ok = false; try { ok = fn(e, []); } finally { ABS = null; }
          if (ok && lastPl) { fill(lastPl.nx - 1, lastPl.nx + lastPl.W + 1, level); noUG.push([lastPl.nx - 3, lastPl.nx + lastPl.W + 4]); x = lastPl.nx + lastPl.W + 2; since = 0; }
          else { fill(x, x + 5, level); x += 5; }
        }
      }
    })();
    // the ground slab, with a whole underground carved into it (see below)
    const gStart = rects.length;
    const ugCps = [], ugStats = { shafts: 0, gates: 0, halls: 0, list: [] };
    (function groundAndUnderground() {
      const U0 = GY + 19, UB = YB - 3;                       // the cave layer lives between these rows: two floors of tunnels
      let MT = 1e9; for (let i = 0; i < NW; i++) if (gh[i] < MT) MT = gh[i]; MT -= 2;
      const MH = YB - MT, mix = (x, y) => (y - MT) * NW + (x - xl);
      const mk = new Uint8Array(NW * MH);                       // 0 air, 1 solid, 2 lava, 3 ice, 5 water, 6 bounce pad
      for (let x = xl; x <= xr; x++) { const top = gh[gi(x)]; for (let y = Math.max(MT, top); y < YB; y++) mk[mix(x, y)] = (y === top && tt[gi(x)] === 3) ? 3 : 1; }
      const put = (x0, y0, x1, y1, t) => { for (let x = Math.max(xl, x0); x < Math.min(xr + 1, x1); x++) for (let y = Math.max(MT, y0); y < Math.min(YB - 1, y1); y++) mk[mix(x, y)] = t; };
      const UR = rng(d.seed + 31337), ui = (a, b) => a + Math.floor(UR() * (b - a + 1));
      const caveTh = bi => { const c = (UNDER[bands[bi].g.th] || ['cave']).filter(t => THEMES[TH[t]].cave); return c.length ? c[(bi * 7 + (d.seed % 5)) % c.length] : 'cave'; };
      const ugBand = bands.map(() => gidN++);
      const spineLo = xl + 16, spineHi = xr - 16;
      const heavy = (th => th === 'volcano' ? { lava: 6, lake: 4 } : th === 'icecave' ? { ice: 6 } : th === 'mushroom' || th === 'cave' ? { pit: 3, crates: 3 } : { shelf: 3 })(caveTh(0));
      const flavour = [ui(0, 3), ui(0, 3), ui(0, 3)];
      /* one floor of tunnels: a long winding corridor with halls, hazards and puzzles along it */
      function spine(T) {
        const fl = new Int16Array(NW), kd = new Uint8Array(NW), FL = x => fl[gi(x)];
        const KW = { plain: 5, lava: 4, wide: 3, water: 3, ice: 2, shelf: 4, gate: 4 + T.deep * 2, lake: 3, crates: 3, pit: 3 };
        for (const k in heavy) KW[k] = (KW[k] || 0) + heavy[k];
        if (flavour[0] === 0) KW.gate += 5; if (flavour[1] === 0) KW.lava += 4 + T.deep * 3; if (flavour[2] === 0) KW.water += 4;
        const pickK = () => { let t = 0; for (const k in KW) t += KW[k]; let r = UR() * t; for (const k in KW) { r -= KW[k]; if (r <= 0) return k; } return 'plain'; };
        const flat = (x0, x1, f, h, kind) => { for (let x = x0; x < x1; x++) { fl[gi(x)] = f; kd[gi(x)] = kind || 1; put(x, Math.max(T.top, f - h), x + 1, f, 0); } };
        let x = spineLo, f = T.f0, lastGate = -99, segN = 0;
        const stepTo = (tf, h) => { while (f !== tf && x < spineHi) { f += f < tf ? 1 : -1; flat(x, x + 2, f, h || HT); x += 2; } };
        let cavL = 0, cavH = 0;   // a stretch of cavern: the roof lifts well above the usual tunnel
        const walk = (len, h, kind) => {
          const x1 = Math.min(spineHi, x + len);
          while (x < x1) {
            if (cavL <= 0 && kind === 1 && UR() < 0.14) { cavL = ui(10, 24); cavH = ui(2, 6); }
            const hh = h + (cavL > 0 && kind === 1 ? cavH : 0), run = Math.min(ui(3, 7), x1 - x);   // (a run never skips columns: nothing is left standing between two stretches)
            flat(x, x + run, f, hh, kind); x += run; cavL -= run;
            if (x < x1 - 2 && UR() < 0.5) { f = Math.max(T.fmin, Math.min(T.fmax, f + (UR() < 0.5 ? -1 : 1))); flat(x, x + 2, f, hh, kind); x += 2; cavL -= 2; }
          }
        };
        const coinsAlong = (x0, x1, step) => { for (let c = x0 + 1; c < x1 - 1; c += step) if (kd[gi(c)] <= 2) coin(c + 0.5, FL(c) - 1.2, 0); };
        const hall = (W, h) => { const x0 = x; for (let c = x0; c < x0 + W; c++) { fl[gi(c)] = f; kd[gi(c)] = 3; put(c, Math.max(T.top, f - h), c + 1, f, 0); } return x0; };
        while (x < spineHi - 30) {
          const zn = T.zones.find(q => q[1] > x);
          if (zn && zn[0] - x < 60) { if (x < zn[0]) walk(zn[0] - x, HT, 1); walk(zn[1] - x + 2, HT, 1); continue; }   // a shaft comes down here: plain tunnel
          const kind = segN < 2 ? 'plain' : pickK(); segN++;
          const x00 = x;
          if (kind === 'plain') { walk(ui(14, 34), HT, 1); coinsAlong(x00, x, 2); if (UR() < 0.4 && x - x00 > 12) crateColumn(x00 + ui(3, x - x00 - 5), FL(x00 + 4), ui(2, 4)); if (UR() < 0.25) jenga(x00 + ui(2, Math.max(2, x - x00 - 6)), FL(x00 + 3), ui(4, 6)); }
          else if (kind === 'ice') { walk(ui(12, 22), HT, 2); for (let c = x00; c < x; c++) mk[mix(c, FL(c))] = 3; coinsAlong(x00, x, 3); }
          else if (kind === 'lava' || kind === 'wide' || kind === 'water') {
            walk(ui(4, 8), HT, 1); stepTo(Math.min(T.fmax - 3, Math.max(T.fmin, f)), HT);
            const w = kind === 'lava' ? ui(3, 5) : kind === 'wide' ? ui(8, 11) : ui(8, 14), x0 = x;
            for (let c = x0; c < x0 + w; c++) { fl[gi(c)] = f; kd[gi(c)] = 3; put(c, Math.max(T.top, f - HT), c + 1, f, 0); put(c, f, c + 1, f + 3, kind === 'water' ? 5 : 2); }
            if (kind === 'wide') gad.see.push([x0 + w / 2, f + 0.15, w / 2 + 0.8, 0]);
            if (kind === 'water') { for (let c = x0 + 3; c < x0 + w - 2; c += 3) put(c, f - 1, c + 1, f, 1); coinRow(x0 + 1, f + 1.4, w - 2, 1, 0); }
            else { coin(x0 + w / 2, f - 3.2, 1); coinRow(x0 + 0.5, f - 2.2, w, w > 6 ? 2 : 1, 0); }
            x += w; walk(ui(4, 8), HT, 1);
          } else if (kind === 'shelf') {
            walk(4, HT, 1); stepTo(Math.max(T.fmin + 5, Math.min(T.fmax, f)), HT);
            const W = 13, x0 = hall(W, 13);
            put(x0 + 1, f, x0 + 4, f + 1, 6); put(x0 + 7, f - 6, x0 + W, f - 4, 1);
            coinRow(x0 + 7.5, f - 7.2, 5, 1, 0); coin(x0 + 10, f - 8.6, 2); coin(x0 + 2.5, f - 3.5, 0); coin(x0 + 2.5, f - 5, 0);
            x += W; walk(ui(3, 6), HT, 1);
          } else if (kind === 'gate' && x - lastGate > 60) {
            walk(3, HT, 1); stepTo(Math.max(T.top + 12, Math.min(T.fmax, f)), HT);
            const W = 38, x0 = hall(W, 12), id = gad.doors.length, dx = x0 + 19;
            gad.doors.push([dx, f - 7, 1, 7]); put(dx, Math.max(T.top, f - 12), dx + 1, f - 7, 1); decor.push([2, dx, f]);
            for (const side of [-1, 1]) {
              const base = side < 0 ? x0 + 3 : x0 + W - 6; put(base, f, base + 3, f + 1, 6);
              const lx = side < 0 ? base + 4 : base - 7; put(lx, f - 6, lx + 6, f - 4, 1);
              const bx = lx + 3; gad.btns.push([bx, f - 6, [id]]); decor.push([1, bx, f - 6]); coinRow(lx + 0.5, f - 7.4, 5, 1, 0);
            }
            gad.plates.push([dx - 5, f, 2, [id]]); gad.plates.push([dx + 4, f, 2, [id]]);
            for (const o of [-9, -8, -7, 8, 9, 10]) props.push([0, dx + o, f]);
            coinRow(dx + 2, f - 1.2, 3, 1, 1); coin(dx - 3, f - 1.2, 2);
            ugCps.push([dx + 6, f]); x += W; lastGate = x; ugStats.gates++; ugStats.halls++; walk(ui(3, 6), HT, 1);
          } else if (kind === 'lake') {
            walk(3, HT, 1); stepTo(Math.max(T.fmin + 4, Math.min(T.fmax - 3, f)), HT);
            const W = 24, x0 = hall(W, 11);
            put(x0 + 4, f, x0 + W - 4, f + 4, 2);
            for (let sx = x0 + 6, k = 0; sx < x0 + W - 6; sx += 4, k++) { put(sx, f - 1 - (k % 2), sx + 2, f + 4, 1); coin(sx + 1, f - 2.4 - (k % 2), k === 1 ? 2 : 0); }
            coinRow(x0 + 1, f - 1.2, 3, 1, 0); coinRow(x0 + W - 4, f - 1.2, 3, 1, 0);
            x += W; walk(ui(3, 6), HT, 1);
          } else if (kind === 'crates') {
            walk(3, HT, 1); const W = 26, x0 = hall(W, 10);
            jenga(x0 + 4, f, ui(5, 7)); cratePyramid(x0 + 10, f, 4); crateColumn(x0 + 17, f, ui(4, 6)); props.push([2, x0 + 21, f]); props.push([3, x0 + 23, f]);
            coinRow(x0 + 2, f - 1.2, 22, 2, 0); x += W; walk(ui(3, 6), HT, 1);
          } else if (kind === 'pit') {
            walk(3, HT, 1); const W = 22, x0 = hall(W, 9);
            put(x0 + 3, f, x0 + W - 3, f + 2, 0);
            for (let i = 0; i < 18; i++) props.push([4, x0 + 3.4 + i * 0.82, f + 2]);
            for (let i = 0; i < 17; i++) props.push([4, x0 + 3.8 + i * 0.82, f + 1.26]);
            coinRow(x0 + 5, f - 1.2, 12, 1, 0); coin(x0 + 11, f - 2.8, 1); x += W; walk(ui(3, 6), HT, 1);
          } else walk(ui(8, 14), HT, 1);
          if (segN % 5 === 0) ugCps.push([x - 3, FL(x - 3)]);
        }
        const endX = x; for (let c = endX; c < spineHi; c++) { fl[gi(c)] = f; kd[gi(c)] = 1; put(c, Math.max(T.top, f - 7), c + 1, f, 0); }
        return { fl, kd, endX };
      }
      const SWID = 14, HT = 10, LTOP = U0 + 21;   // tunnels are 10 tiles tall (caverns even taller)
      const bad = new Uint8Array(NW + 40);
      for (const q of gfeat) for (let c = Math.floor(q[0]) - 3; c <= q[0] + q[2] + 3; c++) if (c >= xl && c <= xr) bad[gi(c)] = 1;
      for (const q of noUG) for (let c = q[0]; c <= q[1]; c++) if (c >= xl && c <= xr) bad[gi(c)] = 1;
      for (const q of gad.see) for (let c = Math.floor(q[0] - q[2]) - 3; c <= q[0] + q[2] + 3; c++) if (c >= xl && c <= xr) bad[gi(c)] = 1;
      // plan where the shafts will go first, so the tunnels underneath can be made plain right there
      const sitesU = [], sitesL = [], zU = [], zL = [];
      const nS = ui(10, 16), nS2 = ui(8, 13);
      const siteOk = x0 => { let lo = 1e9, hi = -1e9; for (let c = x0 - 2; c <= x0 + SWID + 2; c++) { if (bad[gi(c)]) return false; const g = gh[gi(c)]; lo = Math.min(lo, g); hi = Math.max(hi, g); } return hi - lo <= 6 && hi < U0 - 3; };
      for (let tries = 0; tries < 4000 && sitesU.length < nS; tries++) {
        const x0 = ui(spineLo + 8, spineHi - SWID - 8); if (!siteOk(x0)) continue;
        if (sitesU.some(q => Math.abs(q - x0) < SWID + 22)) continue;
        sitesU.push(x0); zU.push([x0 - 4, x0 + SWID + 4]);
      }
      for (let tries = 0; tries < 4000 && sitesL.length < nS2; tries++) {
        const x0 = ui(spineLo + 8, spineHi - SWID - 8);
        if (sitesL.some(q => Math.abs(q - x0) < SWID + 30) || sitesU.some(q => Math.abs(q - x0) < SWID + 8)) continue;
        sitesL.push(x0); zU.push([x0 - 4, x0 + SWID + 4]); zL.push([x0 - 4, x0 + SWID + 4]);
      }
      zU.sort((p, q) => p[0] - q[0]); zL.sort((p, q) => p[0] - q[0]);
      const upper = spine({ top: U0 + 1, f0: U0 + 15, fmin: U0 + 11, fmax: U0 + 17, deep: 0, zones: zU });
      const lower = spine({ top: LTOP, f0: UB - 8, fmin: UB - 10, fmax: UB - 5, deep: 1, zones: zL });
      const shafts = [], shafts2 = [];
      const ledges = (x0, rimL, rimR, bottom) => {   // ledges spaced evenly from the floor up to the rim, never more than 4 apart, alternating sides
        const T = Math.min(rimL, rimR), topSide = rimL <= rimR ? 0 : 1, H = bottom - (T + 3), n = Math.max(1, Math.ceil(H / 4)), out = [];
        for (let j = 0; j < n; j++) {
          const yy = bottom - Math.round((bottom - (T + 3)) * (j + 1) / n);
          const side = ((n - 1 - j) % 2 === 0) ? topSide : 1 - topSide;
          if (side === 0) put(x0, yy, x0 + 6, yy + 2, 1); else put(x0 + SWID - 6, yy, x0 + SWID, yy + 2, 1);
          out.push([side === 0 ? x0 : x0 + SWID - 6, yy]);
        }
        return out;
      };
      for (let tries = 0; tries < 2500 && shafts.length < nS; tries++) {   // surface -> upper tunnels
        const x0 = tries < sitesU.length ? sitesU[tries] : ui(spineLo + 4, Math.min(spineHi, upper.endX) - SWID - 4);
        if (x0 < spineLo + 4 || x0 + SWID > upper.endX - 4) continue;
        let lo = 1e9, hi = -1e9, fmax = -1e9, ok = true;
        for (let c = x0 - 2; c <= x0 + SWID + 2 && ok; c++) { const g = gh[gi(c)]; lo = Math.min(lo, g); hi = Math.max(hi, g); if (bad[gi(c)]) ok = false; if (c >= x0 && c < x0 + SWID) { const k = upper.kd[gi(c)]; if (k !== 1 && k !== 2) ok = false; fmax = Math.max(fmax, upper.fl[gi(c)]); } }
        if (!ok || hi - lo > 6 || fmax - hi < 12 || hi >= U0 - 3) continue;
        if (shafts.some(s => Math.abs(s - x0) < SWID + 14)) continue;
        shafts.push(x0); const rim = gh[gi(x0 - 1)];
        for (let c = x0; c < x0 + SWID; c++) put(c, gh[gi(c)], c + 1, upper.fl[gi(c)], 0);
        for (let c = x0; c < x0 + SWID; c++) { if (upper.fl[gi(c)] !== fmax) { put(c, fmax, c + 1, upper.fl[gi(c)], 1); put(c, Math.max(U0 + 1, fmax - HT), c + 1, fmax, 0); upper.fl[gi(c)] = fmax; } }
        const led = ledges(x0, gh[gi(x0 - 1)], gh[gi(x0 + SWID)], fmax);
        coinRow(x0 + 1.5, rim + 1.8, 3, 1, 0); coinRow(x0 + SWID - 4.5, rim + 4.8, 3, 1, 0); ugCps.push([x0 + 7, fmax]);
        occ.add(x0 - 2, rim - 14, x0 + SWID + 2, fmax + 1); occB.add(x0 - 2, rim - 14, x0 + SWID + 2, fmax + 1);
        for (let i = gruns.length - 1; i >= 0; i--) { const r = gruns[i]; if (r[0] < x0 + SWID + 3 && r[0] + r[2] > x0 - 3) gruns.splice(i, 1); }
        ugStats.shafts++; ugStats.list.push([x0, gh[gi(x0 - 1)], fmax, gh[gi(x0 + SWID)], led]);
      }
      for (let tries = 0; tries < 3000 && shafts.length < 5; tries++) {   // a level with too few ways down: accept bumpier ground
        const x0 = ui(spineLo + 4, Math.min(spineHi, upper.endX) - SWID - 4);
        if (x0 < spineLo + 4 || x0 + SWID > upper.endX - 4) continue;
        let lo = 1e9, hi = -1e9, fmax = -1e9, ok = true;
        for (let c = x0 - 2; c <= x0 + SWID + 2 && ok; c++) { const g = gh[gi(c)]; lo = Math.min(lo, g); hi = Math.max(hi, g); if (bad[gi(c)]) ok = false; if (c >= x0 && c < x0 + SWID) { const k = upper.kd[gi(c)]; if (k !== 1 && k !== 2) ok = false; fmax = Math.max(fmax, upper.fl[gi(c)]); } }
        if (!ok || hi - lo > 9 || fmax - hi < 12 || hi >= U0 - 3) continue;
        if (shafts.some(s => Math.abs(s - x0) < SWID + 10)) continue;
        shafts.push(x0);
        for (let c = x0; c < x0 + SWID; c++) put(c, gh[gi(c)], c + 1, upper.fl[gi(c)], 0);
        for (let c = x0; c < x0 + SWID; c++) { if (upper.fl[gi(c)] !== fmax) { put(c, fmax, c + 1, upper.fl[gi(c)], 1); put(c, Math.max(U0 + 1, fmax - HT), c + 1, fmax, 0); upper.fl[gi(c)] = fmax; } }
        const rL = gh[gi(x0 - 1)], rR = gh[gi(x0 + SWID)], led = ledges(x0, rL, rR, fmax);
        coinRow(x0 + 1.5, Math.min(rL, rR) + 1.8, 3, 1, 0); ugCps.push([x0 + 7, fmax]);
        occ.add(x0 - 2, Math.min(rL, rR) - 14, x0 + SWID + 2, fmax + 1); occB.add(x0 - 2, Math.min(rL, rR) - 14, x0 + SWID + 2, fmax + 1);
        for (let i = gruns.length - 1; i >= 0; i--) { const r = gruns[i]; if (r[0] < x0 + SWID + 3 && r[0] + r[2] > x0 - 3) gruns.splice(i, 1); }
        ugStats.shafts++; ugStats.list.push([x0, rL, fmax, rR, led]);
      }
      for (let tries = 0; tries < 2500 && shafts2.length < nS2; tries++) {   // upper -> lower tunnels
        const x0 = tries < sitesL.length ? sitesL[tries] : ui(spineLo + 4, Math.min(upper.endX, lower.endX) - SWID - 4);
        if (x0 < spineLo + 4 || x0 + SWID > Math.min(upper.endX, lower.endX) - 4) continue;
        let ok = true, fu = -1e9, fd = -1e9;
        for (let c = x0; c < x0 + SWID && ok; c++) { const k1 = upper.kd[gi(c)], k2 = lower.kd[gi(c)]; if ((k1 !== 1 && k1 !== 2) || (k2 !== 1 && k2 !== 2)) ok = false; fu = Math.max(fu, upper.fl[gi(c)]); fd = Math.max(fd, lower.fl[gi(c)]); }
        if (!ok || fd - fu < 10) continue;
        if (shafts2.some(s => Math.abs(s - x0) < SWID + 30) || shafts.some(s => Math.abs(s - x0) < SWID + 6)) continue;
        shafts2.push(x0);
        for (let c = x0; c < x0 + SWID; c++) { put(c, upper.fl[gi(c)], c + 1, lower.fl[gi(c)], 0); }
        for (let c = x0; c < x0 + SWID; c++) { if (lower.fl[gi(c)] !== fd) { put(c, fd, c + 1, lower.fl[gi(c)], 1); put(c, Math.max(LTOP, fd - HT), c + 1, fd, 0); lower.fl[gi(c)] = fd; } }
        const led = ledges(x0, fu, fu, fd);
        // a lip around the top so you do not step into it by accident
        coinRow(x0 + 1.5, fu + 1.8, 3, 1, 0); ugCps.push([x0 + 7, fd]);
        ugStats.shafts++; ugStats.list.push([x0, fu, fd, fu, led]);
      }
      // turn the grid back into rectangles: columns with the same run of the same kind of tile are merged
      const cur = new Map();
      const emit = (x0, y0, w, h, t, bi) => {
        if (y0 >= U0) addRect([x0, y0, w, h, t, TH[caveTh(bi)], ugBand[bi]]);
        else rects.push([x0, y0, w, h, t, TH[bands[bi].g.th], bandG[bi]]);
      };
      for (let x = xl; x <= xr + 1; x++) {
        const bi = x <= xr ? bandAt(x) : -1, seen = new Set();
        if (x <= xr) {
          let y = MT;
          while (y < YB) {
            const t = mk[mix(x, y)]; if (!t) { y++; continue; }
            let y2 = y + 1; while (y2 < YB && mk[mix(x, y2)] === t && (y2 < U0) === (y < U0)) y2++;
            const key = bi + ':' + y + ':' + (y2 - y) + ':' + t; seen.add(key);
            const o = cur.get(key); if (o) o.w++; else cur.set(key, { x0: x, y0: y, h: y2 - y, t, bi, w: 1 });
            y = y2;
          }
        }
        for (const [key, o] of cur) if (!seen.has(key)) { emit(o.x0, o.y0, o.w, o.h, o.t, o.bi); cur.delete(key); }
      }
      occ.add(xl, U0, xr, YB); occB.add(xl, U0, xr, YB);   // nothing else is ever built down here
    })();
    for (const f of gfeat) rects.push(f);
    // walls at both ends of the world, so nobody walks off the side
    { const th = TH[bands[0].g.th], th2 = TH[bands[bands.length - 1].g.th];
      rects.push([xl - 3, YT - 6, 3, YB - YT + 6, 1, th, bandG[0]]); rects.push([xr + 1, YT - 6, 3, YB - YT + 6, 1, th2, bandG[bands.length - 1]]); }
    // things to find on the ground
    addStructures(gruns); addProps(gruns, 0.35); addCoins(gruns, 0.55);
    for (let i = gStart; i < rects.length; i++) { const r = rects[i]; occ.add(r[0] - 1, r[1] - 1, r[0] + r[2] + 1, r[1] + r[3] + 1); occB.add(r[0] - 1, r[1] - 1, r[0] + r[2] + 1, r[1] + r[3] + 1); }
    const groundAt = (x0, x1) => { let m = 1e9; for (let x = Math.max(xl, Math.floor(x0)); x <= Math.min(xr, Math.ceil(x1)); x++) m = Math.min(m, gh[gi(x)]); return m; };

    /* --- the start platform --- */
    const sTh = TH[laneOf(bandAt(0), 0).th];
    // A roomy, harmless playground: a little of everything and nothing that kills you.
    const SO = 6, SW = 41 + SO;   // (the first 12 blocks are an open plaza: nothing can be built or left in the wide circle around the spawn, so the playground starts right at its edge)
    /* Every map has its own start (made from its own seed, so everybody gets the same one): the spawn on the left and the lookout with its
       vault on the right stay put, and in between a few play stations are picked, shuffled and filled with different toys. */
    const c0 = coins.length, rs0 = rects.length;
    const SR = rng(d.seed * 13 + 9001), sri = (a, b) => a + Math.floor(SR() * (b - a + 1)), spick = a => a[Math.floor(SR() * a.length)];
    const toy = (x, y) => { const k = spick([0, 0, 2, 2, 7, 7, 3, 5, 4]); props.push([k, x, y]); };
    addRect([0, 0, 3, 2, 1, sTh, startGid]);                       // where you appear
    addRect([3, 0, 3 + SO, 2, 1, sTh, startGid]); coinRow(4.5, -1.4, 5, 1, 0);
    const ST = {
      pad: w => [6, x => { addRect([x, 0, 6, 2, 1, sTh, startGid]); addRect([x + 3, 0, 2, 1, 6, sTh, startGid]); coin(x + 3.5, -3.2, 0); coin(x + 3.5, -5.2, 0); coin(x + 3.5, -7.6, 1); toy(x + 1, 0); }],
      basin: w => [8, x => { addRect([x, 1, 8, 1, 1, sTh, startGid]); const v = sri(0, 2); if (v === 0) { cratePyramid(x + 1.2, 1, 3); jenga(x + 5.2, 1, 5); } else if (v === 1) { for (let k = 0; k < 7; k++) props.push([spick([2, 7, 4]), x + 0.6 + k * 1.05, 1]); crateColumn(x + 6.6, 1, 3); } else { props.push([1, x + 1.6, 1]); props.push([0, x + 1.6, -0.9]); props.push([3, x + 5.4, 1]); toy(x + 3.6, 1); } coinRow(x + 2, -0.4, 5, 1, 0); }],
      ice: w => [6, x => { addRect([x, 0, 6, 2, 1, sTh, startGid]); addRect([x + 1, 0, 4, 1, 3, sTh, startGid]); coinRow(x + 1.5, -1.6, 3, 1, 0); if (SR() < 0.6) props.push([spick([0, 2, 5]), x + 2.5, 0]); }],
      seesaw: w => [11, x => { addRect([x, 0, 1, 5, 1, sTh, startGid]); addRect([x + 10, 0, 1, 5, 1, sTh, startGid]); addRect([x + 1, 3, 9, 2, 1, sTh, startGid]); gad.see.push([x + 5.5, 0.15, 5.3, 0]); const k = spick([4, 4, 7, 2]); for (let i = 0; i < 8; i++) props.push([k, x + 1.9 + i * 0.95, 3]); if (k !== 2) for (let i = 0; i < 7; i++) props.push([k, x + 2.4 + i * 0.95, 2.3]); coinRow(x + 3, -3.4, 5, 1, 0); }],   // (its plank reaches over the edges of the dip: nothing is put down within its reach, so it can always swing)
      steps: w => [6, x => { addRect([x, 0, 6, 2, 1, sTh, startGid]); addRect([x + 2, -1, 3, 1, 1, sTh, startGid]); addRect([x + 3, -2, 2, 1, 1, sTh, startGid]); crateColumn(x + 3.6, -2, sri(2, 4)); coin(x + 1, -1.5, 0); coin(x + 2.5, -2.6, 0); coin(x + 4, -3.6 - 0.9 * 3, 1); }],
      springs: w => [6, x => { addRect([x, 0, 6, 2, 1, sTh, startGid]); props.push([5, x + 1, 0]); props.push([5, x + 4, 0]); if (SR() < 0.4) props.push([6, x + 2.5, 0]); coinRow(x + 0.5, -6.5, 5, 1, SR() < 0.3 ? 1 : 0); }],
      tower: w => [5, x => { addRect([x, 0, 5, 2, 1, sTh, startGid]); if (SR() < 0.5) jenga(x + 1.6, 0, sri(4, 7)); else { cratePyramid(x + 0.6, 0, 3); props.push([1, x + 1.5, -2.7]); } coin(x + 2.5, -7, 1); }],
      pit: w => [7, x => { addRect([x, 2, 7, 2, 1, sTh, startGid]); for (let i = 0; i < 12; i++) props.push([spick([2, 7, 7, 4, 3]), x + 0.7 + (i % 6) * 1.05, 2 - Math.floor(i / 6) * 0.9]); coinRow(x + 1, -0.6, 5, 1, 0); }]
    };
    { let x = 6 + SO; const pool = Object.keys(ST); for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(SR() * (i + 1)); const t = pool[i]; pool[i] = pool[j]; pool[j] = t; }
      for (const k of pool) { const [wd, draw] = ST[k](); if (x + wd > 34 + SO) continue; draw(x); x += wd; if (x >= 31 + SO) break; }
      if (x < 34 + SO) { addRect([x, 0, 34 + SO - x, 2, 1, sTh, startGid]); coinRow(x + 0.5, -1.4, 34 + SO - x, 1, 0); } }
    addRect([34 + SO, 0, 7, 2, 1, sTh, startGid]);                      // a little lookout
    crateColumn(35.2 + SO, 0, sri(2, 4)); coinRow(36 + SO, -1.4, 4, 1, 0); coin(38 + SO, -3.4, 1);
    occ.add(-1, -9, SW + 1, 3); occ.add(-1, -6, SW + 1, 8);
    addRect([0, 7, 9, 2, 1, sTh, startGid]); addRect([4, 7, 1, 1, 6, sTh, startGid]);
    occ.add(-1, 5, 11, 12); occB.add(-1, 5, 11, 12); occB.add(-1, -9, SW + 1, 12);
    coinRow(0.5, 5.4, 3, 1, 0); coinRow(6.5, 5.4, 3, 1, 0); coinRow(4, 3.2, 1, 1, 1);
    // ---- up in the sky: ledges to climb, at different places on every map ----
    occ.add(-1, -14, SW + 1, -9); occB.add(-1, -14, SW + 1, -9);
    const L1 = sri(11, 15) + SO, L2 = sri(18, 22) + SO, L3 = sri(26, 29) + SO, H1 = -sri(4, 6), H2 = -sri(8, 9), H3 = -sri(11, 12);
    addRect([L1, H1, 5, 1, 1, sTh, startGid]); addRect([L2, H2, 5, 1, 1, sTh, startGid]); addRect([L3, H3, 6, 1, 1, sTh, startGid]);
    coinRow(L1 + 0.5, H1 - 1.2, 4, 1, 0); coinRow(L2 + 0.5, H2 - 1.2, 4, 1, 0); coinRow(L3 + 0.5, H3 - 1.2, 5, 1, 0); coin(L3 + 3, H3 - 2.8, 2); coin(L2 + 2, H2 - 2.8, 1);
    if (SR() < 0.6) props.push([spick([0, 2, 7]), L2 + 2, H2]);
    // a switch on the first ledge opens a little vault at the lookout: crates and coins inside
    { const id = gad.doors.length; gad.btns.push([L1 + 2, H1, [id]]); decor.push([1, L1 + 2, H1]);
      gad.doors.push([37 + SO, -6, 1, 6]); decor.push([2, 37 + SO, 0]); addRect([37 + SO, -7, 4, 1, 1, sTh, startGid]);
      coinRow(38 + SO, -1.2, 3, 1, 1); coin(39 + SO, -3, 2); props.push([0, 39 + SO, 0]); props.push([spick([0, 5, 1]), 40 + SO, 0]); props.push([spick([3, 2, 7]), 38.5 + SO, 0]); }
    // a coin wave over everything
    SR(); SR();   // (no loose coins scattered across the sky: every coin here sits over something to reach it from)
    // a few things to build with near the spawn, and the lower hideout's hoard
    if (SR() < 0.5) SR(); else { SR(); SR(); }   // (the things to build with wait in the playground now, just past the plaza)
    { const rr = rects.slice(rs0), keep = coins.slice(0, c0);   // (no coin inside or right against a platform of the start, and none on top of another)
      for (const c of coins.slice(c0)) { if (rr.some(r => c[0] > r[0] - 0.35 && c[0] < r[0] + r[2] + 0.35 && c[1] > r[1] - 0.45 && c[1] < r[1] + Math.max(r[3], 1) + 0.35)) continue; if (keep.slice(c0).some(o => Math.abs(o[0] - c[0]) < 0.7 && Math.abs(o[1] - c[1]) < 0.7)) continue; keep.push(c); }
      coins.length = 0; keep.forEach(c => coins.push(c)); }
    coinRow(1.5, 5.4, 6, 1, 0); crateColumn(7, 7, sri(2, 3)); props.push([spick([2, 7, 4]), 8.1, 7]); props.push([spick([3, 2, 5]), 6.2, 7]);
    const startPlat = [0, 0, SW, sTh, 0, startGid, 0, 2, 0, 0, 0];

    /* --- lanes --- */
    function growDir(e, segs, seed, dir, lim, o) {
      o = o || {};
      const X = e[0], Y = e[1], PL = e[2];
      const ok = (nx, ny, L, h) => {
        const x0 = dir > 0 ? X + nx - 1 : X + PL - nx - L - 1, x1 = dir > 0 ? X + nx + L + 1 : X + PL - nx + 1;
        if (x0 < lim[0] || x1 > lim[1] || Y + ny < YT || Y + ny + h + 2 > YB) return false;
        if (o.lite) return occB.free(x0, Y + ny - 1, x1, Y + ny + h + 1);
        return o.ex ? occ.free2(x0, Y + ny - 6, x1, Y + ny + h + 2, o.ex[0], o.ex[1]) : occ.free(x0, Y + ny - 6, x1, Y + ny + h + 2);
      };
      const res = chain({ seed, segs, p: BP, withFinish: !!o.fin, startW: PL, ok });
      if (!res.path.length) return null;
      if (o.fin && !res.fin) return null;
      if (o.accept && !o.accept(res, X, Y, PL, dir)) return null;
      const base = gidN; gidN += res.ng;
      if (o.main) for (let k = 0; k < res.ng; k++) mainSet.add(base + k);
      const pw = placeChain(res, X, Y, PL, dir, base);
      pw.forEach(q => { q[11] = dir; });
      if (res.fin) pw.fin = dir > 0 ? [X + res.fin[0], Y + res.fin[1], res.fin[2]] : [X + PL - res.fin[0] - res.fin[2], Y + res.fin[1], res.fin[2]];
      { const c = [e].concat(pw); c.k = o.kind || 'x'; chains.push(c); }
      return pw;
    }
    const WHOLE = [xl + 4, xr - 4], LM = 36;
    // the lowest lane dips down to the ground and climbs back up again, so anyone who ends up on the ground can find a way back
    function dip(e, dir, r) {
      const lt = laneOf(bandAt(e[0]), r), gAt = groundAt(e[0] - 6, e[0] + e[2] + 36 * dir);
      for (let att = 0; att < 16; att++) {
        const n = Math.max(2, Math.round((gAt - e[1]) / 3.6) - 3 + (att % 7));
        const dn = growDir(e, [SEG('down', n, lt.th, Object.assign({}, lt, { zw: 26, cave: 0, lo0: e[2] + 1 }))], d.seed + 8100 + att * 31 + (e[0] | 0), dir, WHOLE, { lite: true, kind: 'dip',
          accept: (res, X, Y, PL, dd) => { const q = res.path[res.path.length - 1], qx = dd > 0 ? X + q[0] : X + PL - q[0] - q[2], gap = groundAt(qx - 2, qx + q[2] + 2) - (Y + q[1]); return gap >= 4 && gap <= 5; } });
        if (!dn) continue;
        const laneY = -LS * r;
        // a ledge on the ground, a little further along, where the climb back up begins
        let far = dir > 0 ? -1e9 : 1e9; for (const q of dn) far = dir > 0 ? Math.max(far, q[0] + q[2]) : Math.min(far, q[0]);
        let ux = 0, gy0 = 0, found = false;
        for (let k = 0; k < 40 && !found; k++) { ux = dir > 0 ? far + 5 + k * 2 : far - 10 - k * 2; gy0 = groundAt(ux - 1, ux + 6); if (ux > xl + 10 && ux < xr - 20 && occB.free(ux - 1, gy0 - 5, ux + 6, gy0 - 1)) found = true; }
        if (!found) return dn;
        const g = [ux, gy0 - 4, 5, lt.th !== undefined ? TH[lt.th] : 0, 0, dn[0][5], 0, 2, 0, 0, 0];
        addRect([ux, gy0 - 4, 5, 2, 1, g[3], g[5]]); occ.add(ux - 1, gy0 - 10, ux + 6, gy0 - 1); occB.add(ux - 1, gy0 - 5, ux + 6, gy0 - 1);
        coinRow(ux + 0.5, gy0 - 5.2, 4, 1, 0);
        for (let a2 = 0; a2 < 16; a2++) {
          const n2 = Math.max(2, Math.round((g[1] - laneY) / 3) - 3 + (a2 % 7)); if (a2 === 0) ;
          const up = growDir(g, [SEG('up', n2, lt.th, Object.assign({}, lt, { zw: 26, cave: 0, lo0: g[2] + 1, ext: 1 }))], d.seed + 8200 + a2 * 37 + (g[0] | 0), dir, WHOLE, { lite: true, kind: 'dip',
            accept: (res, X, Y) => { const q = res.path[res.path.length - 1]; return Math.abs(Y + q[1] - laneY) <= 4; } });
          if (up) return dn.concat(up);
        }
        return dn;   // a way down at least
      }
      return null;
    }
    // each lane is cut into short chunks of very different character, so no stretch looks like the one before it
    const FLAV = {
      plain: {},
      islets: { wd: [3, 5], gp: [3, 4], narrow: 0.22, oo: [-4, -3, -2, 2, 3, 4, -1, 1], drift: 5, lava: 0.05 },
      lavarun: { wd: [8, 14], lava: 0.85, pillar: 0.45, ice: 0, oo: [0, 0, 1, -1], gp: [2, 3] },
      iceslide: { wd: [8, 13], ice: 0.9, lava: 0.25, oo: [0, 0, -1, 1, -2], gp: [2, 3] },
      waterhop: { wd: [8, 11], water: 0.55, oo: [0, 0, -1, 1], gp: [2, 3] },
      seesaws: { wd: [8, 12], see: 0.6, lava: 0.2, oo: [0, 0, 0, 1], gp: [2, 3] },
      stones: { wd: [2, 4], gp: [2, 3], narrow: 0.5, oo: [-3, -2, -1, 1, 2, 3], drift: 5, ice: 0.1 },
      arena: { wd: [11, 17], gp: [2, 3], oo: [0, 0, 1, -1], pillar: 0.5, lava: 0.4 },
      stairs: { wd: [4, 7], gp: [2, 3], oo: [-3, -3, -2, -3, -1, 1], drift: 5 },
      drops: { wd: [4, 8], gp: [2, 4], oo: [3, 3, 2, 3, 3, -1, 1], drift: 5 },
      wisp: { wd: [2, 4], gp: [4, 6], oo: [0, 0, -1, -1, -2, 1], narrow: 0.35, lava: 0, pillar: 0, ice: 0.12, water: 0, rest: 99, drift: 5 },
      perch: { wd: [3, 4], gp: [5, 6], oo: [0, 0, 0, -1, -2], narrow: 0.5, lava: 0, pillar: 0, ice: 0, water: 0, rest: 99, drift: 5 },
      cloud: { wd: [4, 7], gp: [3, 5], oo: [0, -1, -2, -3, 1], narrow: 0.15, lava: 0.08, pillar: 0.05, ice: 0.3, rest: 99, drift: 5 },
      zigzag: { wd: [4, 8], gp: [2, 4], oo: [3, -3, 3, -3, 2, -2, 4, -4], drift: 5 },
      wild: { wd: [2, 15], gp: [2, 4], oo: [-4, -3, -2, -1, 0, 1, 2, 3, 4], narrow: 0.2, lava: 0.3, ice: 0.25, water: 0.15, see: 0.15, pillar: 0.25, drift: 5 },
      wild2: { wd: [3, 12], gp: [2, 4], oo: [-3, -2, 0, 2, 3, 4, -4], narrow: 0.12, lava: 0.35, ice: 0.3, water: 0.2, pillar: 0.3, drift: 5 },
      plaza: { wd: [15, 21], gp: [2, 3], oo: [0, 0, 1, -1], narrow: 0, lava: 0, ice: 0, water: 0, pillar: 0, see: 0, drift: 3 }   // a broad flat square: room for a crowd, a shortcut, or a pile of toys
    };
    /* every map is built around its own idea: islands in the sky, rivers of lava, ice and water, stairs and zigzags, plazas and toys, or a bit of everything.
       The idea decides which kinds of stretch the map uses a lot and which it hardly uses, so two maps are different builds and not just a different amount of the same thing. */
    const ARCH = [
      { islets: 1, wisp: 1, perch: 1, cloud: 1, drops: 1, stones: 1 },
      { lavarun: 1, stones: 1, wild: 1, wild2: 1, arena: 1, seesaws: 1 },
      { iceslide: 1, waterhop: 1, seesaws: 1, drops: 1, plain: 1 },
      { stairs: 1, zigzag: 1, drops: 1, plain: 1, plaza: 1, wild: 1 },
      { plaza: 1, arena: 1, seesaws: 1, plain: 1, stairs: 1, iceslide: 1 },
      null];
    const arch = ARCH[(idx * 3 + Math.floor(idx / 5)) % ARCH.length];
    const FW = {}; for (const k in FLAV) FW[k] = idx < 2 ? 0.4 + BR() * 2.2 : (0.3 + BR() * 1.1) * (arch ? (arch[k] ? 2.6 : 0.3) : 1 + BR() * 1.2);
    const FKEYS = Object.keys(FLAV);
    const sm = (a, b, x) => { const u = Math.max(0, Math.min(1, (x - a) / (b - a))); return u * u * (3 - 2 * u); };
    const heightT = r => Math.max(0, Math.min(1, (r + DNN) / Math.max(1, UPN - 1 + DNN)));   // 0 at the bottom of the sky, 1 at the very top
    const WISPY = { wisp: 1, perch: 1, cloud: 1, islets: 0.7, stones: 0.6, drops: 0.4 };
    function pickFlav(r) {
      const t = heightT(r), thick = 1 - sm(0.22, 0.78, t), thin = sm(0.28, 0.9, t);
      const w = { plain: 0.9, islets: 2, lavarun: 3, iceslide: 2, waterhop: 2, seesaws: 3, stones: 2, arena: 3, stairs: 2, drops: 2, zigzag: 3, wild: 5, wild2: 4, wisp: 4, perch: 2.5, cloud: 3 };
      for (const k in w) w[k] *= FW[k] * (WISPY[k] ? 0.04 + thin * 2.6 * WISPY[k] : 0.12 + thick * 1.2);
      w.plaza = 1.9 * (0.55 + 0.45 * FW.plaza / 2.6);   // (broad squares appear on every level, high or low)
      let tot = 0; for (const k of FKEYS) tot += w[k]; let q = BR() * tot;
      for (const k of FKEYS) { q -= w[k]; if (q <= 0) return k; }
      return 'plain';
    }
    /* the overall shape of the whole level: how far each lane reaches. Full width, a pyramid, a tower that flares out, an hourglass, a diamond,
       a staircase that slides across, or ragged. Only the far end of each lane is cut short, so every lane still starts where the one before it ended. */
    function layExt(r) {
      const T = (xr - LM - 8) - (xl + LM + 8), L = d.lay, full = [xl + LM + 8, xr - LM - 8];
      if (!L || L.k === 'full') return full;
      const t = Math.max(0, Math.min(1, (r + DNN) / Math.max(1, UPN + DNN - 1)));
      let h = T / 2, c = 0; const lo = L.lo;
      if (L.k === 'taper') h = T / 2 * (1 - (1 - lo) * t);
      else if (L.k === 'flare') h = T / 2 * (lo + (1 - lo) * t);
      else if (L.k === 'diamond') h = T / 2 * (lo + (1 - lo) * (1 - Math.abs(2 * t - 1)));
      else if (L.k === 'hourglass') h = T / 2 * (lo + (1 - lo) * Math.abs(2 * t - 1));
      else if (L.k === 'stair') { h = T / 2 * L.w; const u = r >= 0 ? r / Math.max(1, UPN - 1) : r / Math.max(1, DNN); c = L.sgn * (T / 2 - h) * u; }
      else if (L.k === 'ragged') { const q = rng(d.seed + 313 + r * 29); h = T / 2 * (lo + (1 - lo) * q()); c = (q() - 0.5) * (T / 2 - h); }
      if (L.j) { const q = rng(d.seed + 911 + r * 37); h *= 1 - L.j * q(); }
      h = Math.max(h, 130);
      return [Math.max(full[0], c - h), Math.min(full[1], c + h)];
    }
    function lane(e, dir, r, main, dips) {
      const out = []; let guard = 0, lastBi = -1, lastF = '', shorts = 0;
      while (guard++ < 120) {
        const nxt = e[0] + (dir > 0 ? e[2] + 10 : -10);
        const EX = layExt(r), eL = dir > 0 ? xl + LM + 8 : EX[0], eR = dir > 0 ? EX[1] : xr - LM - 8;   // this lane's own far edge (levels differ in the overall shape of their lanes)
        if (nxt < eL || nxt > eR) break;
        const bi = bandAt(nxt), lt = laneOf(bi, r);
        if (dips && lastBi >= 0 && bi !== lastBi) { const dp = dip(e, dir, r); if (dp) { out.push(...dp); e = dp[dp.length - 1]; continue; } }
        lastBi = bi;
        let fl = pickFlav(r); if (fl === lastF && fl !== 'plain') fl = 'plain'; lastF = fl;
        if (r === -DNN || shorts) fl = 'plain';   // (the lowest lane keeps to the ground)
        let pw = null;
        for (let att = 0; att < 5 && !pw; att++) {   // if a chunk will not fit, try another flavour, then the plain one
          const f2 = att < 2 ? fl : att < 4 ? pickFlav(r) : 'plain', ff = FLAV[f2];
          const segs = [SEG('right', att < 3 ? bri(3, 16) : bri(3, 8), lt.th, Object.assign({}, lt, ff, { home: -LS * r - e[1], rest: ff.rest || 7, drift: ff.drift || lt.drift }))];
          pw = growDir(e, segs, d.seed + r * 101 + guard * 7 + att * 977 + (dir > 0 ? 3 : 0), dir, [Math.max(bx0(bi) - 8, eL - 4), Math.min(bx1(bi) + 8, eR + 4)], { main, kind: 'lane' });
          if (pw) pw.forEach(q => { q[13] = f2; });
        }
        if (!pw) break;
        out.push(...pw); e = pw[pw.length - 1];
        if (pw.length < 2) { if (++shorts >= 3) break; } else shorts = 0;
      }
      return { pw: out, end: e };
    }
    function connect(e, odir, up, nr, main) {
      const lt = laneOf(bandAt(e[0]), nr);
      const n0 = Math.round(LS / (up ? 3.2 : 4));
      for (let att = 0; att < 18; att++) {
        const n = n0 - 3 + (att % 7);
        const segs = [SEG(up ? 'up' : 'down', n, lt.th, Object.assign({}, lt, { zw: 26, endlo: 1, ext: 1 }))];
        const pw = growDir(e, segs, d.seed + nr * 53 + att * 17, odir, WHOLE, { main, kind: 'conn', accept: (res) => { const last = res.path[res.path.length - 1], rise = Math.abs(last[1] - 0); return rise >= LS - 7 && rise <= LS + 9; } });
        if (pw) return pw;
      }
      return null;
    }

    /* ---- chaos: a pile of set-pieces dropped onto the platforms of the middle and the sky, so every stretch has something going on ---- */
    const CH = {
      pits(e, x, y, L, th, g) {        // two lava pits with a solid island between them
        if (L < 14) return 0; const a = e[0] + 3, b = e[0] + L - 5;
        addRect([a, y, 2, 2, 2, th, g]); addRect([b, y, 2, 2, 2, th, g]); addRect([a + 4, y - 1, L - 14 > 3 ? 3 : 2, 1, 1, th, g]);
        coinRow(a + 0.5, y - 3.4, 3, 1, 0); coin(b + 1, y - 3.4, 1); return 1;
      },
      moat(e, x, y, L, th, g) {        // a stepped hill ringed by lava
        if (L < 16) return 0; const a = e[0] + 3;
        addRect([a, y, 2, 2, 2, th, g]); addRect([a + 2, y - 1, 8, 1, 1, th, g]); addRect([a + 3, y - 2, 6, 1, 1, th, g]); addRect([a + 4, y - 3, 4, 1, 1, th, g]);
        addRect([a + 10, y, 2, 2, 2, th, g]); coinRow(a + 4.5, y - 4.4, 3, 1, 0); coin(a + 6, y - 5.8, 1); return 1;
      },
      padisle(e, x, y, L, th, g) {     // lava between two edges with a bounce pad floating in the middle
        if (L < 18) return 0; const a = e[0] + 3, w = 11;
        addRect([a, y, w, 2, 2, th, g]); addRect([a + 4, y, 3, 1, 6, th, g]);
        coin(a + 5.5, y - 3.4, 0); coin(a + 5.5, y - 5.4, 0); coin(a + 5.5, y - 7.8, 1); return 1;
      },
      stones(e, x, y, L, th, g) {      // a long lava pool crossed on floating stones
        if (L < 16) return 0; const a = e[0] + 3, w = 10;
        addRect([a, y, w, 2, 2, th, g]); addRect([a + 2, y - 1, 2, 1, 1, th, g]); addRect([a + 6, y - 1, 2, 1, 1, th, g]); coinRow(a + 2.5, y - 3, 2, 4, 0); return 1;
      },
      crates(e, x, y, L, th, g) {      // two walls of crates to shove through, coins between
        if (L < 11) return 0; const a = e[0] + 3;
        crateColumn(a, y, bri(3, 4)); crateColumn(a + 4.6, y, bri(3, 4)); coinRow(a + 1.8, y - 1.2, 3, 1, 0); if (L >= 17) { crateColumn(a + 9.3, y, 3); } return 1;
      },
      dominoes(e, x, y, L, th, g) {    // a row of crates, set up to topple
        if (L < 10) return 0; const a = e[0] + 2; for (let k = 0; k < Math.min(9, L - 4); k++) props.push([0, a + k * 1.15, y]); coinRow(a + 1, y - 2.6, 4, 1.4, 0); return 1;
      },
      ballpit(e, x, y, L, th, g) {     // a little ball pit with low walls
        if (L < 12) return 0; const a = e[0] + 3, w = 8;
        addRect([a - 1, y - 1, 1, 1, 1, th, g]); addRect([a + w, y - 1, 1, 1, 1, th, g]);
        for (let k = 0; k < w; k++) props.push([4, a + 0.4 + k * 0.95, y]); for (let k = 0; k < w - 1; k++) props.push([4, a + 0.9 + k * 0.95, y - 0.78]);
        coin(a + w / 2, y - 3, 1); return 1;
      },
      ice(e, x, y, L, th, g) {         // a slick ice slab to run across
        if (L < 10) return 0; const a = e[0] + 2, w = Math.min(L - 5, 9);
        addRect([a, y - 1, w, 1, 3, th, g]); coinRow(a + 1, y - 2.4, w - 2, 1, 0); return 1;
      },
      stilts(e, x, y, L, th, g) {      // pillars of growing height to hop up and down
        if (L < 12) return 0; const a = e[0] + 2;
        addRect([a, y - 2, 1, 2, 1, th, g]); addRect([a + 3, y - 3, 1, 3, 1, th, g]); addRect([a + 6, y - 4, 1, 4, 1, th, g]);
        if (L >= 16) { addRect([a + 9, y - 3, 1, 3, 1, th, g]); addRect([a + 12, y - 2, 1, 2, 1, th, g]); }
        coin(a + 0.5, y - 3.4, 0); coin(a + 3.5, y - 4.4, 0); coin(a + 6.5, y - 5.4, 1); return 1;
      },
      teeth(e, x, y, L, th, g) {       // a low ceiling with lava teeth hanging from it: don't jump too high
        if (L < 14) return 0; const a = e[0] + 4, w = L - 8;
        if (!occ.free2(a, y - 9, a + w, y - 6, e.box, null)) return 0;
        occ.add(a, y - 9, a + w, y - 6);
        addRect([a, y - 8, w, 2, 1, th, g]); for (let k = 1; k < w - 1; k += 3) addRect([k + a, y - 6, 1, 1, 2, th, g]);
        coinRow(a + 1.5, y - 1.2, Math.min(5, w >> 1), 1.5, 0); return 1;
      },
      lavabars(e, x, y, L, th, g) {    // lava blocks standing on the floor at different heights: weave between them
        if (L < 12) return 0; const a = e[0] + 3;
        for (let k = 0; k < 3 + (L > 15 ? 1 : 0); k++) { addRect([a + k * 3, y - 1, 1, 1, 2, th, g]); if (k % 2) addRect([a + k * 3, y - 2, 1, 1, 2, th, g]); }
        coinRow(a + 1.5, y - 3.6, 3, 3, 0); return 1;
      },
      jenga(e, x, y, L, th, g) { if (L < 9) return 0; jenga(e[0] + bri(2, L - 5), y, bri(5, 8)); cratePyramid(e[0] + L - 6, y, 3); return 1; }
    };
    const CHF = {   // what each kind of stretch likes
      lavarun: ['pits', 'moat', 'padisle', 'stones', 'lavabars', 'teeth'],
      iceslide: ['ice', 'stilts', 'pits', 'lavabars'],
      arena: ['crates', 'dominoes', 'ballpit', 'teeth', 'moat', 'jenga', 'stilts'],
      plain: ['crates', 'dominoes', 'ice', 'stilts', 'pits', 'jenga', 'ballpit', 'lavabars'],
      zigzag: ['stilts', 'ice'], wild: ['pits', 'moat', 'padisle', 'stones', 'lavabars', 'teeth', 'crates', 'dominoes', 'ballpit', 'ice', 'stilts', 'jenga'], wild2: ['pits', 'moat', 'padisle', 'stones', 'lavabars', 'teeth', 'crates', 'ballpit', 'ice', 'stilts'],
      waterhop: ['stilts', 'dominoes', 'crates'], seesaws: ['dominoes', 'crates'],
      islets: [], stones: [], stairs: ['ice'], drops: ['ice'], wisp: [], perch: [], cloud: []
    };
    function chaos(pw, p) {
      for (let i = 1; i < pw.length - 1; i++) {
        const e = pw[i];
        if (!e[9] || e[4] !== 0 || e[6] || e[10] || e[12] || e[2] < 8 || BR() > p) continue;
        const kinds = CHF[e[13]] || CHF.plain; if (!kinds.length) continue;
        const k = kinds[Math.floor(BR() * kinds.length)];
        if (CH[k](e, e[0], e[1], e[2], e[3], e[5])) e[9] = 0;
      }
    }
    // a bounce pad throws you up to something floating above the platform
    function satellite(e) {
      const L = e[2], y = e[1], th = e[3], g = e[5], kind = BR();
      const px = e[0] + 1;   // the pad sits at the far end of the platform; everything it throws you to hangs over the platform
      const reserve = (x0, y0, x1, y1) => { if (!occ.free2(x0, y0, x1, y1, e.box, null)) return false; occ.add(x0, y0, x1, y1); return true; };
      if (kind < 0.2 && L >= 11) {   // a spring you can push around, and a shelf out of normal jumping reach: bounce on the spring to get up there
        if (!reserve(px - 2, y - 13, px + 13, y - 5)) return false;
        const sx = px + 4, sy = y - 6;
        addRect([sx, sy, 8, 1, 1, th, g]); props.push([5, px + 1, y]);
        jenga(sx + 1, sy, bri(2, 4)); coinRow(sx + 0.5, sy - 1.2, 7, 1, 0); coin(sx + 4, sy - 2.8, 1);
      } else if (kind < 0.35 && L >= 12) {   // a shelf with a pile of toys
        if (!reserve(px - 2, y - 13, px + 12, y - 6)) return false;
        addRect([px, y, 3, 1, 6, th, g]); const sx = px + 3, sy = y - 7;
        addRect([sx, sy, 8, 1, 1, th, g]);
        jenga(sx + 1, sy, bri(3, 5)); props.push([3, sx + 6, sy]); coinRow(sx + 0.5, sy - 3.4, 7, 1, 0); coin(sx + 4, sy - 4.6, 1);
      } else if (kind < 0.62 && L >= 14) {   // two shelves, one above the other, a pad on each
        if (!reserve(px - 2, y - 24, px + 15, y - 6)) return false;
        addRect([px, y, 3, 1, 6, th, g]); const sx = px + 3, sy = y - 7;
        addRect([sx, sy, 6, 1, 1, th, g]); addRect([sx + 1, sy, 3, 1, 6, th, g]);
        const s2x = sx + 4, s2y = sy - 8; addRect([s2x, s2y, 7, 1, 1, th, g]);
        coinRow(s2x + 0.5, s2y - 1.1, 6, 1, 0); coin(s2x + 3.5, s2y - 3, 2); coin(sx + 2.5, sy - 4, 0); coin(sx + 2.5, sy - 5.4, 0);
      } else if (kind < 0.85 && L >= 10) {   // a diagonal trail of stones up and away
        if (!reserve(px - 2, y - 14, px + 22, y - 6)) return false;
        addRect([px, y, 3, 1, 6, th, g]); let sx = px + 3, sy = y - 7;
        for (let k = 0; k < 3; k++) { addRect([sx, sy, 3, 1, 1, th, g]); coin(sx + 1.5, sy - 1.4, 0); sx += 4; sy -= 1; }
        addRect([sx, sy, 5, 1, 1, th, g]); coinRow(sx + 0.5, sy - 1.2, 4, 1, 0); coin(sx + 2.5, sy - 2.6, 1);
      } else if (L >= 12) {   // a hanging shelf with lava on it
        if (!reserve(px - 2, y - 13, px + 14, y - 6)) return false;
        addRect([px, y, 3, 1, 6, th, g]); const sx = px + 4, sy = y - 8;
        addRect([sx, sy, 8, 1, 1, th, g]); addRect([sx + 2, sy - 1, 1, 1, 2, th, g]); addRect([sx + 5, sy - 1, 1, 1, 2, th, g]);
        coin(sx + 1, sy - 1.5, 0); coin(sx + 3.5, sy - 3, 0); coin(sx + 6.5, sy - 1.5, 1);
      } else return false;
      coin(px + 1.5, y - 3.2, 0); coin(px + 1.5, y - 5.2, 0);
      return true;
    }
    function satellites(pw, p) {
      for (let i = 1; i < pw.length - 1; i++) {
        const e = pw[i];
        if (!e[9] || e[4] !== 0 || e[6] || e[10] || e[12] || e[2] < 9 || BR() > p) continue;
        if (satellite(e)) e[9] = 0;
      }
    }
    const lanePw = {};
    function snake(dir0, rSign, nLanes, main) {
      const all = []; let e = startPlat, dir = dir0, r = rSign > 0 ? 0 : -1;
      for (let li = 0; li < nLanes; li++) {
        const L = lane(e, dir, r, main, !main && r === -DNN);
        (lanePw[r] = lanePw[r] || []).push(...L.pw); all.push(...L.pw); e = L.end;
        if (li === nLanes - 1) break;
        const nr = r + rSign, ndir = -dir;
        let cp = connect(e, dir, rSign > 0, nr, main);
        if (!cp && d.big) for (let t = 2; !cp && t <= 14 && t <= L.pw.length; t += 2) { const ee = L.pw[L.pw.length - t]; cp = connect(ee, dir, rSign > 0, nr, main); }   /* (v264, a world: the way to the next level could not go from the end of this one: it goes from a little before it instead, so a tall world never stops halfway) */
        if (!cp && d.big) {   /* (v264, a world: still no way from this level to the next: a landing a level further on, under (or over) the end of this one, and the way goes on from there) */
          const th = laneOf(bandAt(e[0]), nr).th, ty = e[1] - rSign * LS, gid = gidN++;
          for (const dx of [0, -12, 12, -24, 24, -40, 40]) { const x = Math.max(xl + 6, Math.min(xr - 16, e[0] + (dir > 0 ? e[2] - 10 : 0) + dx)); if (!occ.free(x - 2, ty - 7, x + 12, ty + 3)) continue;
            addRect([x, ty, 10, 2, 1, TH[th] === undefined ? 0 : TH[th], gid]); const np = [x, ty, 10, TH[th] === undefined ? 0 : TH[th], 0, gid, 0, 2, 0, 1, 0, 0, 0]; np.box = occ.add(x - 1, ty - 6, x + 11, ty + 2); np.bb = occB.add(x - 1, ty - 1, x + 11, ty + 3); cp = [np]; break; }
        }
        if (!cp) { if (typeof process !== 'undefined' && process.env.SNKDBG) console.log('snake stop', rSign, 'lane', r, 'of', nLanes, 'at', e[0], e[1], 'dir', dir, 'xl', xl, 'xr', xr, 'pw', L.pw.length); break; }
        all.push(...cp); e = cp[cp.length - 1]; dir = ndir; r = nr;
      }
      return { all, end: e, dir };
    }
    const mainDir = d.mirror ? -1 : 1;
    const DOWN = DNN >= 3 && rng(d.seed + 4242)() < 0.42;   // on some maps the real route is the one that goes DOWN from the start (into the deep), and the climb is the decoy: the finish can be anywhere, not always up top
    const up = snake(DOWN ? -mainDir : mainDir, 1, UPN, !DOWN);
    const dn = snake(DOWN ? mainDir : -mainDir, -1, DNN, DOWN);
    const mainPath = DOWN ? dn.all : up.all, decPath = DOWN ? up.all : dn.all;
    // the hidden finish: somewhere far from the start, picked at random along the climb (not always in a far corner). The part of the climb beyond it stays as extra world.
    let fin = null; const tailPath = [];
    {
      const FR = rng(d.seed + 7771), hh = Math.max(40, LS * (DOWN ? DNN : UPN - 1));
      const far = FR(), lo = far < 0.22 ? 0.3 : far < 0.48 ? 0.5 : far < 0.78 ? 0.68 : 0.85, hi = lo + 0.3;   // how far from the start this map's finish is: near, middling, far or very far, anywhere along the route
      const nd = e => Math.hypot((e[0] + e[2] / 2) / Math.max(100, xr), e[1] / hh);
      let cand = []; mainPath.forEach((e, i) => { if (i >= mainPath.length * 0.2 && nd(e) >= lo && nd(e) <= hi) cand.push(i); });
      if (cand.length < 6) { const o = mainPath.map((e, i) => i).filter(i => i >= mainPath.length * 0.2).sort((p, q) => Math.abs(nd(mainPath[p]) - lo - 0.15) - Math.abs(nd(mainPath[q]) - lo - 0.15)); cand = o.slice(0, Math.max(6, Math.floor(o.length * 0.15))); }
      for (let k = cand.length - 1; k > 0; k--) { const j = Math.floor(FR() * (k + 1)); const t = cand[k]; cand[k] = cand[j]; cand[j] = t; }
      const direct = FR() < 0.55;   // either build a little finish platform out from a spot on the climb, or put the flag right on a broad platform of it (which can be anywhere, not only at the far ends)
      if (direct) {
        const plain = cand.filter(i => { const e = mainPath[i]; return e[2] >= 8 && e[4] === 0 && !e[6] && !e[12]; });
        if (plain.length) { const i = plain[Math.floor(FR() * plain.length)], e = mainPath[i]; fin = [e[0], e[1], e[2]]; addRect([e[0], e[1], e[2], 1, 4, e[3], e[5]]); e[9] = 0; e[12] = 1; tailPath.push(...mainPath.splice(i + 1)); }
      }
      for (let ci = 0; ci < Math.min(cand.length, 40) && !fin; ci++) {
        const i = cand[ci], e = mainPath[i], row = Math.max(DOWN ? -DNN : 0, Math.min(UPN - 1, Math.round(-e[1] / LS))), lt = laneOf(bandAt(e[0]), row);
        for (let att = 0; att < 8 && !fin; att++) {
          const dir = att % 2 ? -(e[11] || 1) : (e[11] || 1);
          const mode = att < 4 ? (att < 2 ? 'up' : 'right') : att < 6 ? 'right' : 'up';   // up in the open air between two lanes first, so the finish can be anywhere along a lane
          const pw = growDir(e, [SEG(mode, mode === 'up' ? 3 + (att & 1) : 3, lt.th, Object.assign({}, lt, mode === 'up' ? { zw: 26, ext: 1 } : {}))], d.seed + 4000 + att * 11 + ci * 3, dir, WHOLE, { fin: true, main: true, kind: 'fin' });
          if (pw && pw.fin) { fin = pw.fin; tailPath.push(...mainPath.splice(i + 1)); mainPath.push(...pw); }
        }
      }
    }
    for (let back = 0; back < 12 && !fin && back < mainPath.length; back++) {   // (if that found nothing: the very end of the climb)
      const e = mainPath[mainPath.length - 1 - back], lt = laneOf(bandAt(e[0]), DOWN ? -DNN : UPN - 1);
      for (let att = 0; att < 8 && !fin; att++) {
        const dir = att % 2 ? -(e[11] || 1) : (e[11] || 1);
        const pw = growDir(e, [SEG('right', 3, lt.th, lt)], d.seed + 4000 + att * 11 + back * 3, dir, WHOLE, { fin: true, main: true, kind: 'fin' });
        if (pw && pw.fin) { fin = pw.fin; if (back > 0) mainPath.splice(mainPath.length - back, back); mainPath.push(...pw); }
      }
    }
    if (!fin) { const e = mainPath[mainPath.length - 1]; fin = [e[0], e[1], e[2]]; addRect([e[0], e[1], e[2], 1, 4, e[3], e[5]]); }

    /* ---- shortcuts: ways up that skip most of a lane, so the climb is not one endless zig-zag.
       Each is a tall zig-zag of little shelves with a bounce pad on every one: a pad throws you up to the next shelf, left, right, left..., and the last one
       throws you up through a gap in a higher lane. Some begin in a nook where you push a spring under a hole in the roof first.
       (Nothing on the real route depends on them.) ---- */
    const shortcutList = []; const DBG = { try: 0, D: 0, noC: 0, free: 0 };
    function typeAt(x, y) {   // what is at this tile right now (0 = air)? later rectangles are painted on top of earlier ones
      const l = rIdx.get(Math.floor(x / 16) * 100003 + Math.floor(y / 16)); if (!l) return 0;
      for (let i = l.length - 1; i >= 0; i--) { const r = l[i]; if (x >= r[0] && x < r[0] + r[2] && y >= r[1] && y < r[1] + r[3]) return r[4]; }
      return 0;
    }
    const solidTop = e => typeAt(Math.floor(e[0] + e[2] / 2), e[1]) === 1;
    const airBox = (x0, y0, x1, y1) => { for (let y = Math.floor(y0); y < y1; y++) for (let x = Math.floor(x0); x < x1; x++) if (typeAt(x, y)) return false; return true; };   // nothing at all in this block of tiles
    const floorRun = (x0, x1, y) => { for (let x = Math.floor(x0); x < x1; x++) { const t = typeAt(x, y); if (t !== 1 && t !== 3) return false; } return true; };   // solid ground along here
    function express() {
      // where the real route jumps: a shelf must never hang in the way of a jump (the run-up and the arc, around every gap of the route)
      const occJ = Occ();
      for (let i = 0; i + 1 < mainPath.length; i++) {
        const Q = mainPath[i], Q2 = mainPath[i + 1], gl = Math.min(Q[0] + Q[2], Q2[0] + Q2[2]), gr = Math.max(Q[0], Q2[0]);
        const x0 = gr > gl ? gl - 2.6 : Math.min(Q[0], Q2[0]) - 1, x1 = gr > gl ? gr + 2.6 : Math.max(Q[0] + Q[2], Q2[0] + Q2[2]) + 1;
        occJ.add(x0, Math.min(Q[1], Q2[1]) - 6.8, x1, Math.max(Q[1], Q2[1]) + 1.5);
      }
      function tryLadder(A, B, N, dd, kind) {
        const fx = (x, w) => dd > 0 ? x : -(x + w);   // build as if climbing towards +x; this turns it back into real tiles
        const gl = Math.min(B[0] + B[2], N[0] + N[2]), gr = Math.max(B[0], N[0]);   // the gap between the two platforms, in real tiles
        const T = B[1] <= N[1] ? B : N, Ay = A[1], Ty = T[1], D = Ay - Ty, sp = kind === 'spring';
        const A0 = dd > 0 ? A[0] : -(A[0] + A[2]), A1 = A0 + A[2], G0 = dd > 0 ? gl : -gr, G1 = dd > 0 ? gr : -gl;
        DBG.try++;
        if (D < 13 || D > 52 || G1 - G0 < 3) { DBG.D++; return false; }
        const n = Math.ceil(D / 6), m = n - 1;
        const rises = []; let rem = D;
        if (sp) { rises.push(6); rem -= 6; }
        for (let k = rises.length; k < n; k++) { const r = Math.ceil(rem / (n - k)); rises.push(r); rem -= r; }
        if (rises.some(r => r < 3 || r > 6)) return false;
        const lead = sp ? 4 : 3, need = sp ? 12 : 9;            // the pad (or the nook) on A, then the first shelf above A
        const opts = [];
        for (let a = A0 + 1; a + (sp ? need : 3) <= A1; a++) {
          for (let off = 0; off <= G1 - G0 - 3; off++) {
            const px = G0 + off, tot = (px - 3) - (a + lead);   // the shelves between the first one and the top one
            const minW = sp ? 8 + 6 * (m - 2) : 6 * (m - 1), maxW = sp ? 8 + 10 * (m - 2) : 10 * (m - 1);
            if (m === 1 ? tot === 0 : (tot >= minW && tot <= maxW)) opts.push([a, px, tot]);
          }
        }
        if (!opts.length) { DBG.noC++; return false; }
        for (let tries = 0; tries < 4 && opts.length; tries++) {
          const oi = Math.floor(BR() * opts.length), [a, px, tot] = opts.splice(oi, 1)[0];
          const ws = []; for (let k = 0; k < m - 1; k++) ws.push(sp && k === 0 ? 8 : 6);
          let extra = tot - ws.reduce((x, y) => x + y, 0);
          for (let guard = 0; extra > 0 && guard < 300; guard++) { const k = Math.floor(BR() * ws.length); if (ws[k] < 10 && !(sp && k === 0)) { ws[k]++; extra--; } }
          if (extra !== 0) continue;
          const shelves = []; let sx = a + lead, y = Ay;
          for (let k = 0; k < m - 1; k++) { y -= rises[k]; shelves.push({ x: sx, w: ws[k], y }); sx += ws[k]; }
          y -= rises[m - 1]; shelves.push({ x: px - 3, w: 6, y });       // the top shelf sits right under the gap
          const exs = [A.box, B.box, N.box];
          const free = (x0, y0, x1, y1) => { const r0 = fx(x0, x1 - x0); return occ.freeX(r0, y0, r0 + (x1 - x0), y1, exs); };
          let ok = true;
          if (sp && !free(a - 1, Ay - 9, a + 13, Ay + 1)) ok = false;
          if (ok && !sp && !free(a - 1, Ay - rises[0], a + 3, Ay)) ok = false;
          for (let k = 0; k < m && ok; k++) {
            const P = shelves[k]; if (!free(P.x - 1, P.y - 8, P.x + P.w + 1, P.y + 2)) ok = false;
            else { const q = fx(P.x, P.w); if (!occJ.free(q, P.y, q + P.w, P.y + 2)) ok = false; }
            if (ok && k > 0 && k < m - 1) { const P0 = shelves[k - 1]; if (!free(P.x - 4, P.y, P.x + 1, P0.y)) ok = false; }   // (the climb of each bounce)
          }
          if (ok && sp) { const q = fx(a, 12); if (!occJ.free(q, Ay - 6, q + 12, Ay)) ok = false; }
          if (ok && !free(px, Ty - 8, px + 3, shelves[m - 1].y)) ok = false;
          if (!ok) { DBG.free++; continue; }
          // the ground must really be plain ground and the air really empty (a lava pit or a stray block would spoil it)
          const real = (x0, x1) => { const q = fx(x0, x1 - x0); return [q, q + (x1 - x0)]; };
          let okT = solidTop(B) && solidTop(N);
          if (okT) { const [a0, a1] = sp ? real(a, a + 12) : real(a, a + 3); okT = floorRun(a0, a1, Ay) && airBox(a0, Ay - (sp ? 6 : 3), a1, Ay); }
          for (let k = 0; k < m && okT; k++) {
            const P = shelves[k], [q0, q1] = real(P.x - 1, P.x + P.w + 1), low = k === m - 1 ? Math.max(B[1] + B[7], N[1] + N[7]) + 1 : P.y - 8;
            if (P.y - 1 < low) okT = false; else okT = airBox(q0, low, q1, P.y + 3);
          }
          if (!okT) { DBG.typ = (DBG.typ || 0) + 1; continue; }
          // build it
          const thA = A[3], gA = A[5], thB = T[3], gB = T[5];
          const Rc = (x, yy, w, h, t, k) => addRect([fx(x, w), yy, w, h, t, k < m / 2 ? thA : thB, k < m / 2 ? gA : gB]);
          const hops = [];
          if (sp) {
            Rc(a, Ay - 6, 1, 6, 1, 0); Rc(a + 11, Ay - 1, 1, 1, 1, 0);   // the back wall of the nook, and a low lip so the spring cannot roll away
            props.push([5, fx(a + 7, 1), Ay]);
            const bx = fx(a - 1, 14); occ.add(bx, Ay - 9, bx + 14, Ay + 1);
          } else {
            Rc(a, Ay, 3, 1, 6, 0);
            coin(fx(a + 1.5, 0), Ay - 3.4, 0); coin(fx(a + 1.5, 0), Ay - 5.2, 0);
            hops.push({ px: fx(a + 1.5, 0), py: Ay, ty: shelves[0].y });
          }
          shelves.forEach((P, k) => {
            Rc(P.x, P.y, P.w, 2, 1, k);
            const padx = P.x + P.w - 3; Rc(padx, P.y, 3, 1, 6, k);
            const bx = fx(P.x, P.w); occ.add(bx - 1, P.y - 8, bx + P.w + 1, P.y + 3); occB.add(bx - 1, P.y - 1, bx + P.w + 1, P.y + 3);
            const pc = fx(padx + 1.5, 0);
            coin(pc, P.y - 3.4, 0); coin(pc, P.y - 5.2, k === m - 1 ? 1 : 0); coin(fx(P.x + 1.5, 0), P.y - 1.2, 0);
            hops.push({ px: pc, py: P.y, ty: k + 1 < m ? shelves[k + 1].y : Ty });
          });
          const roof = sp ? shelves[0] : null;
          shortcutList.push({ kind, hops: m + 1, ax: A[0], ay: Ay, tx: T[0], tw: T[2], ty: Ty, c: fx(a, 0), dd, pads: hops, spring: sp ? [fx(a + 7, 1), Ay] : null,
            shelves: shelves.map(P => [fx(P.x, P.w), P.y, P.w, 0]), gap: [gl, gr] });
          A[9] = 0; B[9] = 0; N[9] = 0;
          return true;
        }
        return false;
      }
      for (let r = 0; r < UPN - 1; r++) {
        const LA = (lanePw[r] || []).filter(e => e[4] === 0 && !e[12] && e[2] >= 14 && e[9] === 1);
        for (let i = LA.length - 1; i > 0; i--) { const j = Math.floor(BR() * (i + 1)); const t = LA[i]; LA[i] = LA[j]; LA[j] = t; }
        const done = []; let made = 0;
        for (let t = 0; t < LA.length && made < (d.big ? Math.max(16, Math.round(NW / 45)) : 16); t++) {   /* (v264: a wide seed has ways up between its levels all along, not just every so often) */
          const A = LA[t]; let near = false;
          for (const x of done) if (Math.abs(x - A[0]) < 22) { near = true; break; }
          if (near) continue;
          const skip2 = r + 2 < UPN && BR() < 0.3, LB = lanePw[skip2 ? r + 2 : r + 1] || [], cand = [];
          for (let i = 0; i + 1 < LB.length; i++) { const B = LB[i], N = LB[i + 1]; if (B[4] !== 0 || N[4] !== 0 || B[12] || N[12] || B[8] || N[8]) continue; if (Math.abs(B[0] - A[0]) < 40) cand.push([B, N]); }
          for (let i = cand.length - 1; i > 0; i--) { const j = Math.floor(BR() * (i + 1)); const t2 = cand[i]; cand[i] = cand[j]; cand[j] = t2; }
          let ok = false;
          for (let bi = 0; bi < cand.length && !ok; bi++) {
            const [B, N] = cand[bi], kind = BR() < 0.4 ? 'spring' : 'ladder', other = kind === 'spring' ? 'ladder' : 'spring';
            ok = tryLadder(A, B, N, 1, kind) || tryLadder(A, B, N, -1, kind) || tryLadder(A, B, N, 1, other) || tryLadder(A, B, N, -1, other);
          }
          if (ok) { made++; done.push(A[0]); }
        }
      }
    }
    express(); if (typeof process !== 'undefined' && process.env.MAPDBG) console.log('express', JSON.stringify(DBG), shortcutList.length);
    const cps = [];
    // flags are spread evenly over the whole map (ground, middle and sky alike): pick calm platforms at random, but never two close together
    {
      const cand = [];
      for (const pw of [mainPath, decPath, gruns]) for (const e of pw) if (e[2] >= 7 && e[9] === 1 && e[4] === 0 && !e[6] && !e[12]) cand.push({ x: Math.floor(e[0] + e[2] / 2), y: e[1], e });
      for (const q of ugCps) cand.push({ x: q[0], y: q[1], ug: q });
      for (let i = cand.length - 1; i > 0; i--) { const j = Math.floor(BR() * (i + 1)); const t = cand[i]; cand[i] = cand[j]; cand[j] = t; }
      const got = [];
      for (const c of cand) {
        let ok = true;
        for (const g of got) { const dx = (c.x - g.x) / 140, dy = (c.y - g.y) / 76; if (dx * dx + dy * dy < 1) { ok = false; break; } }
        if (!ok) continue;
        got.push(c); cps.push([c.x, c.y]); if (c.e) c.e[9] = 0;
      }
    }
    satellites(decPath, 0.4); satellites(tailPath, 0.4); satellites(mainPath, 0.35); satellites(gruns, 0.3);
    chaos(decPath, 1); chaos(tailPath, 1); chaos(mainPath, 0.95); chaos(gruns, 0.6);
    addStructures(decPath); addStructures(tailPath);   // (the real route stays plain so it is always fair)
    // crate gates on the real route: a tall door that only opens while something heavy sits on the plate. Three crates are provided; waste them and you are stuck.
    function gates(pw, p, any) {
      for (let i = 0; i < pw.length - 1; i++) {
        const e = pw[i];
        if ((!e[10] && !any) || e[4] !== 0 || (e[6] && !any) || e[2] < 11 || !e[9] || BR() > p) continue;
        const L = e[2], hd = e[11] || mainDir, X = o => (hd > 0 ? e[0] + o : e[0] + L - 1 - o), id = gad.doors.length, k = BR();
        gad.doors.push([X(9), e[1] - 7, 1, 7]);
        if (k < 0.45) {   // crates on the plate hold it open: three are provided, waste them and you are stuck
          gad.plates.push([Math.min(X(5), X(6)), e[1], 2, [id]]);
          props.push([0, X(1), e[1]]); props.push([0, X(2), e[1]]); props.push([0, X(3), e[1]]);
          coinRow(Math.min(X(5), X(6)) + 0.5, e[1] - 1.2, 2, 1, 0);
        } else if (k < 0.8) {   // a button on a little ledge at the back: roll over it and the gate stays open
          gad.btns.push([X(4), e[1] - 3, [id]]); decor.push([1, X(4), e[1] - 3]);
          addRect([Math.min(X(3), X(5)), e[1] - 3, 3, 1, 1, e[3], e[5]]); addRect([Math.min(X(1), X(2)), e[1] - 2, 2, 1, 1, e[3], e[5]]);
          coinRow(X(4) - 1, e[1] - 5, 3, 1, 0);
        } else {   // a plain button on the floor, with a tower of blocks to knock down for the coins behind it
          gad.btns.push([X(4), e[1], [id]]); decor.push([1, X(4), e[1]]);
          jenga(Math.min(X(1), X(2)), e[1], bri(4, 6));
        }
        decor.push([2, X(9), e[1]]); e[9] = 0;
      }
    }
    gates(mainPath, 0.9); gates(decPath, 0.8);
    gates(mainPath, 0.55, true); gates(decPath, 0.75, true);
    addStructures(mainPath, d.mainStruct === undefined ? 0.28 : d.mainStruct);
    // bounce pads on the side route and the ground: a hop up to a little trail of coins
    function padFun(pw, p) {
      for (const e of pw) {
        if (!e[9] || e[4] !== 0 || e[6] || e[2] < 8 || BR() > p) continue;
        const x = e[0] + bri(2, e[2] - 5);
        addRect([x, e[1], 2, 1, 6, e[3], e[5]]);
        coin(x + 1, e[1] - 3.2, 0); coin(x + 1, e[1] - 5.2, 0); coin(x + 1, e[1] - 7.5, 1);
        e[9] = 0;
      }
    }
    padFun(decPath, 0.3); padFun(tailPath, 0.3); padFun(gruns, 0.22);
    // checkpoint flags: one on a calm platform every so often. Touch one and your next fall brings you back to it (once).
    skyDistricts(mainPath); skyDistricts(decPath); skyDistricts(tailPath);
    satellites(mainPath, 0.5); satellites(decPath, 0.55); satellites(tailPath, 0.55); satellites(gruns, 0.3);
    addProps(mainPath, 0.9); addProps(decPath, 0.95); addProps(tailPath, 0.95);
    addCoins(mainPath, 0.62); addCoins(decPath, 0.55); addCoins(tailPath, 0.55);
    addCeilings(mainPath); addCeilings(decPath); addCeilings(tailPath);
    addLavaSea(mainPath); addLavaSea(decPath); addLavaSea(tailPath);
    // a bounce pad on a wide platform throws you up to a ledge, and a little tower of ledges climbs on from there, ending in a room
    function towerUp(A) {
      if (A[4] !== 0 || A[2] < 9 || !A[9] || A[6]) return false;
      const px = A[0] + 1, sx = px + 3, sy = A[1] - 6;
      if (!occ.free2(sx - 1, sy - 6, sx + 7, sy + 4, A.box, null)) return false;
      const th = A[3], cand = UNDER[THEMES[th].id] || ['cave'], nth = cand[Math.floor(BR() * cand.length)], ice = (nth === 'snow' || nth === 'icecave') ? 0.35 : 0.08;
      const V = [sx, sy, 6, th, 0, A[5], 0, 2, 0, 0, 0];
      let pw = null; const sd = bri(1, 99999);
      for (const dd of ((sd & 1) ? [1, -1] : [-1, 1])) { pw = growDir(V, [SEG('up', bri(3, 6), nth, { ice, cave: 0 })], sd + (dd > 0 ? 0 : 99), dd, WHOLE, { ex: [A.box, null], kind: 'tw' }); if (pw && pw.length >= 3) break; pw = null; }
      if (!pw) return false;
      A[9] = 0; branchCount++;
      occ.add(sx - 1, sy - 6, sx + 7, sy + 4); occB.add(sx - 1, sy - 1, sx + 7, sy + 3);
      addRect([px, A[1], 3, 1, 6, th, A[5]]); addRect([sx, sy, 6, 2, 1, th, A[5]]); addRect([sx + 1, sy + 2, 4, 1, 1, th, A[5]]);
      coin(px + 1.5, A[1] - 3.2, 0); coin(px + 1.5, A[1] - 4.6, 0); coinRow(sx + 0.5, sy - 1.1, 5, 1, 0);
      addStructures(pw); addProps(pw, 0.4); addCoins(pw, 0.8);
      const c1 = [A, V].concat(pw); c1.k = 'tw'; chains.push(c1);
      room(pw[pw.length - 1], pw);
      return true;
    }
    function towers(pw, prob) { for (const e of pw) if (e[2] >= 9 && e[4] === 0 && BR() < prob && branchCount < MAXB) towerUp(e); }
    branches(mainPath, 0); branches(decPath, 0); branches(tailPath, 0); branches(gruns, 1);
    towers(mainPath, 0.95); towers(decPath, 0.95); towers(tailPath, 0.95); towers(gruns, 0.5);
    floaters(decPath, VFP); floaters(tailPath, VFP); floaters(gruns, VFP * 0.7); floaters(mainPath, VFP * 0.4);

    const path = [mainPath.length && mainPath[0][0] + mainPath[0][2] / 2 < SW / 2 ? [0, 0, 9] : [SW - 9, 0, 9]].concat(mainPath.map(e => [e[0], e[1], e[2], e[12] || 0]));

    let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    for (const r of rects) {
      minX = Math.min(minX, r[0]); minY = Math.min(minY, r[1]);
      maxX = Math.max(maxX, r[0] + r[2]); maxY = Math.max(maxY, r[1] + r[3]);
    }
    const ox = 3 - minX, oy = 14 - minY;
    // more places the finish can be: wide, flat platforms all along the real route (and on past the first finish). The world picks one of these each round, so nobody can learn where it is
    const fins = [[fin[0], fin[1], fin[2]]], finPool = [];
    {
      const AR = rng(d.seed + 9191), all = mainPath.concat(tailPath), n = all.length;
      all.forEach((e, i) => { if (i >= n * 0.15 && e[2] >= 6 && e[4] === 0 && !e[12]) finPool.push([e[0], e[1], e[2]]); });
      for (let k = finPool.length - 1; k > 0; k--) { const j = Math.floor(AR() * (k + 1)); const t = finPool[k]; finPool[k] = finPool[j]; finPool[j] = t; }
    }
    for (const r of rects) { r[0] += ox; r[1] += oy; }
    for (const q of path) { q[0] += ox; q[1] += oy; }
    const chainsOut = chains.map(c => { const o = c.map(e => [e[0] + ox, e[1] + oy, e[2]]); o.k = c.k; return o; });
    fin[0] += ox; fin[1] += oy;
    for (const f of fins.concat(finPool)) { f[0] += ox; f[1] += oy; }
    for (const q of props) { q[1] += ox; q[2] += oy; }
    for (const q of coins) { q[0] += ox; q[1] += oy; }
    for (const q of decor) { q[1] += ox; q[2] += oy; }
    for (const q of gad.doors) { q[0] += ox; q[1] += oy; }
    for (const q of gad.plates) { q[0] += ox; q[1] += oy; }
    for (const q of gad.btns) { q[0] += ox; q[1] += oy; }
    for (const q of gad.see) { q[0] += ox; q[1] += oy; }
    for (const q of cps) { q[0] += ox; q[1] += oy; }
    for (const sc of shortcutList) {   // (for the tests: where each bounce pad is and where it should land)
      sc.ax += ox; sc.ay += oy; sc.tx += ox; sc.ty += oy; sc.c += ox; sc.gap = [sc.gap[0] + ox, sc.gap[1] + ox];
      sc.pads = sc.pads.map(h => ({ px: h.px + ox, py: h.py + oy, ty: h.ty + oy })); sc.shelves = sc.shelves.map(q => [q[0] + ox, q[1] + oy, q[2], q[3]]); if (sc.spring) sc.spring = [sc.spring[0] + ox, sc.spring[1] + oy];
    }
    for (const q of ugStats.list) { q[0] += ox; q[1] += oy; q[2] += oy; q[3] += oy; for (const l of q[4]) { l[0] += ox; l[1] += oy; } }

    // background regions (drawn in order, so later ones sit on top)
    // side branches and the decoy are painted first; the real route and the start area on top, so the spawn always looks like its own region
    const isMain = k => k === startGid || mainSet.has(k);
    const zones = Object.keys(gz).map(Number).sort((a, b) => (isMain(a) - isMain(b)) || (a - b)).map(k => {
      const z = gz[k]; return [z[0] + ox - 7, z[1] + oy - 7, z[2] + ox + 7, z[3] + oy + 7, z[4]];
    });

    const W = maxX + ox + 3;
    const maxBottom = maxY + oy;
    const H = maxBottom + 18;
    // keep coins out of solid ground, and out of the doors' way
    const gridT = new Uint8Array(W * H);
    for (const r of rects) for (let yy = r[1]; yy < r[1] + r[3]; yy++) { if (yy < 0 || yy >= H) continue; for (let xx = r[0]; xx < r[0] + r[2]; xx++) if (xx >= 0 && xx < W) gridT[yy * W + xx] = r[4]; }
    if (d.big) {   /* (v264) a world's big shapes: masses of land and dirt of every size, blob-shaped (from a smooth noise over the whole world, so they never follow
       straight lines), with the way along each level left open through them as a tunnel; and in ocean worlds a sea from a few levels under the middle to the bottom */
      const WD = WORLDS[d.wk] || WORLDS.continents, SR = rng(d.seed + 5151), nz = (() => { const S0 = d.seed >>> 0, hv = (x, y, o) => { let h = (Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(o + 7, 2246822519) ^ S0) >>> 0; h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; h = Math.imul(h, 2246822519); h ^= h >>> 13; return (h >>> 0) / 4294967296; };
        const v = (x, y, c, o) => { const gx = x / c, gy = y / c, x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
          const a = hv(x0, y0, o), b = hv(x0 + 1, y0, o), c2 = hv(x0, y0 + 1, o), d2 = hv(x0 + 1, y0 + 1, o); return a + (b - a) * sx + (c2 - a) * sy + (a - b - c2 + d2) * sx * sy; };
        const f = (x, y) => v(x, y, 150, 1) * 0.55 + v(x, y, 60, 2) * 0.3 + v(x, y, 22, 3) * 0.15, CW = Math.ceil(W / 2) + 2, CH = Math.ceil(H / 2) + 2, memo = new Map();
        return (x, y) => { const ox2 = x >= 7000 ? 1 : 0; let g = memo.get(ox2); if (!g) { g = new Float32Array(CW * CH); for (let j = 0; j < CH; j++) for (let i = 0; i < CW; i++) g[j * CW + i] = f(i * 2 + ox2 * 7919, j * 2 + ox2 * 3571); memo.set(ox2, g); }   /* (worked out once every two blocks, and looked up: quick) */
          const i = Math.min(CW - 1, (x - ox2 * 7919) >> 1), j = Math.min(CH - 1, (y - ox2 * 3571) >> 1); return g[j * CW + i]; }; })();
      const thr = (typeof process !== 'undefined' && process.env.MAPNOMASS) ? 9 : { caverns: 0.5, wild: 0.6, frontier: 0.63, continents: 0.64, crowded: 0.68, skyward: 0.7, oceanic: 0.72, archipelago: 0.7 }[d.wk] || 0.65;
      const solid = v => v === 1 || v === 3 || v === 4 || v === 6 || v === 9, sx = ox + 1, sy = oy;
      const fade = (xx, yy) => { const dx = (xx - sx) / 80, dy = (yy - sy) / 40, c = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy)), e = Math.min(1, xx / 70, (W - xx) / 70, yy / 70); return c * c * 0.9 + (1 - e) * (1 - e) * 0.6; };   // (none right round the start, and less and less towards the edges of the world, so nothing stops in a straight line)
      const walk = (xx, yy) => { for (let k = 1; k <= 5; k++) { const v = yy + k < H ? gridT[(yy + k) * W + xx] : 1; if (solid(v)) return true; if (v === 2 || v === 5) return false; } return false; };
      for (let yy = 2; yy < maxBottom; yy++) {
        const deep = yy > sy ? Math.min(1, (yy - sy) / (maxBottom - sy)) : 0, up = yy < sy ? Math.min(1, (sy - yy) / Math.max(1, sy)) : 0, bias = deep * 0.12 - up * 0.04;   // (more of it deep down, a little less up high)
        let a = -1, th = 0;
        for (let xx = 4; xx <= W - 4; xx++) {
          let o = false;
          if (xx < W - 4 && gridT[yy * W + xx] === 0) { const n = nz(xx, yy) + bias - fade(xx, yy); if (n > thr && !walk(xx, yy)) o = true; }
          if (o && a < 0) { a = xx; th = TH[bands[bandAt(xx - ox)].g.th]; } else if (!o && a >= 0) { rects.push([a, yy, xx - a, 1, 1, th, startGid]); for (let q = a; q < xx; q++) gridT[yy * W + q] = 1; a = -1; }
        }
      }
      {   /* water: seas and lakes of every shape (another smooth noise, on a grid of 2 by 2 blocks), more of it the deeper you go, a lot of it in an ocean world. Each body
           of water is level on top (the top part of its shape stays open air) and sits in a basin: what is open under it and beside it is made ground, two blocks thick
           (never across the way along a level, so you can still walk in) */
        const wthr = { oceanic: 0.5, archipelago: 0.52, wild: 0.6 }[d.wk] || 0.68, CW2 = Math.ceil(W / 2), CH2 = Math.ceil(H / 2), mk = new Int32Array(CW2 * CH2).fill(-1), msk = new Uint8Array(CW2 * CH2);
        for (let j = 1; j < CH2 - 1; j++) { const yy = j * 2, deep = yy > sy ? Math.min(1, (yy - sy) / (maxBottom - sy)) : 0, bias = deep * 0.22 - (yy < sy ? 0.08 + 0.25 * (sy - yy) / sy : 0);
          for (let i = 2; i < CW2 - 2; i++) { const xx = i * 2; if (yy < maxBottom && nz(xx + 7919, yy + 3571) + bias - fade(xx, yy) > wthr) msk[j * CW2 + i] = 1; } }
        const lev = []; { const st = []; for (let c0 = 0; c0 < msk.length; c0++) { if (!msk[c0] || mk[c0] >= 0) continue; const id = lev.length; let top = 1e9, bot = -1, n = 0; st.push(c0); mk[c0] = id;
          while (st.length) { const c = st.pop(), j = (c / CW2) | 0, i = c - j * CW2; n++; if (j < top) top = j; if (j > bot) bot = j; for (const q of [c - 1, c + 1, c - CW2, c + CW2]) if (q >= 0 && q < msk.length && msk[q] && mk[q] < 0) { mk[q] = id; st.push(q); } }
          lev.push(n < 10 ? 1e9 : (top + Math.ceil((bot - top) * 0.3)) * 2); } }   // (the water line of each body: three tenths of the way down its shape; little ones are left out)
        const ov = new Uint8Array(W * H);
        for (let yy = 2; yy < maxBottom; yy++) for (let xx = 4; xx < W - 4; xx++) { const c = mk[(yy >> 1) * CW2 + (xx >> 1)]; if (c >= 0 && yy >= lev[c] && gridT[yy * W + xx] === 0) ov[yy * W + xx] = 5; }
        for (let yy = 2; yy < maxBottom; yy++) for (let xx = 4; xx < W - 4; xx++) { if (ov[yy * W + xx] !== 5) continue;
          for (const [dx, dy] of [[0, 1], [0, 2], [-1, 0], [-2, 0], [1, 0], [2, 0], [-1, 1], [1, 1]]) { const x2 = xx + dx, y2 = yy + dy; if (x2 < 3 || x2 >= W - 3 || y2 >= H - 1) continue; const k2 = y2 * W + x2; if (ov[k2] || gridT[k2] !== 0 || walk(x2, y2)) continue; ov[k2] = 1; } }
        for (let yy = 2; yy < H - 1; yy++) { let a = -1, t = 0; for (let xx = 3; xx <= W - 3; xx++) { const v = xx < W - 3 ? ov[yy * W + xx] : 0; if (v !== t || xx === W - 3) { if (t && a >= 0) { rects.push([a, yy, xx - a, 1, t, t === 5 ? TH.swamp : TH[bands[bandAt(a - ox)].g.th], startGid]); for (let q = a; q < xx; q++) gridT[yy * W + q] = t; } a = xx; t = v; } } }
      }
      { const FR = rng(d.seed + 6161); for (let q = cps.length - 1; q >= 0; q--) { const c = cps[q], up = (c[1] - 1) * W + c[0]; if (gridT[up] !== 0 || FR() > WD.flags) cps.splice(q, 1); } }   // (flags: how many this world has, and none under water or buried)
    }
    let map_cleaned = 0;
    // a finish spot must be solid ground all the way across, with clear air above it (the widest such stretch of each platform, and spread out: far from each other and from the start)
    {
      const colOk = (xx, y) => { const g = gridT[y * W + xx]; if (!(g === 1 || g === 3)) return false; for (let yy = y - 6; yy < y; yy++) if (yy < 0 || gridT[yy * W + xx]) return false; return true; };
      const far = (a, b) => Math.abs(a[0] + a[2] / 2 - b[0] - b[2] / 2) + Math.abs(a[1] - b[1]) * 2, st = [ox + 1, oy, 1], good = [];
      for (const c of finPool) {
        let best = null, run = 0;
        for (let xx = c[0]; xx <= c[0] + c[2]; xx++) { if (xx < c[0] + c[2] && xx > 0 && xx < W - 1 && colOk(xx, c[1])) run++; else { if (run >= 5 && (!best || run > best[2])) best = [xx - run, c[1], run]; run = 0; } }
        if (!best) continue;
        if (best[2] > 10) { best[0] += Math.floor((best[2] - 10) / 2); best[2] = 10; }
        if (best[2] > 6) { best[0]++; best[2] -= 2; }   // (not right at the edge)
        if (far(best, st) < Math.max(150, W * 0.22)) continue;   // (v248: a good way from the start, never just round the corner from it)
        good.push(best);
      }
      for (const lim of [70, 40, 22]) for (const c of good) { if (fins.length >= 4) break; if (fins.every(f => far(f, c) > lim)) fins.push(c); }
    }

    /* ---- final clean-up: nothing may be buried in the ground, hang in mid-air, or be impossible to use ---- */
    const zS = startZone([(ox + 1.5) * TS, oy * TS - R - 1]);
    { const n0 = props.length; for (let i = props.length - 1; i >= 0; i--) if (inZone(zS, props[i][1] + 0.5, props[i][2] - 0.4, 2)) props.splice(i, 1);   // (nothing of the map's own stands in the circle around the spawn)
      const s0 = gad.see.length; for (let i = gad.see.length - 1; i >= 0; i--) if (inZone(zS, gad.see[i][0], gad.see[i][1], gad.see[i][2])) gad.see.splice(i, 1); void n0; void s0; }
    const SOLT = t => t === 1 || t === 3 || t === 4 || t === 6;
    const gt = (x, y) => (x < 0 || x >= W || y < 0 || y >= H) ? 0 : gridT[y * W + x];
    const gtn = (x, y) => (x < 0 || x >= W || y < 0 || y >= H) ? 1 : gridT[y * W + x];
    let cleaned = 0;
    {
      // crates, boxes and balls: not inside solid or lava, and not hanging with nothing under them (a stack counts as support)
      const dims = k => (k === 0 || k === 5 ? [0.45, 0.9] : k === 1 ? [0.9, 1.8] : k === 2 ? [0.4, 0.8] : k === 3 ? [0.85, 1.7] : [0.35, 0.7]);
      const order = props.slice().sort((a, b) => b[2] - a[2]), good = [], byX = new Map();   // (v263: good ones kept by column too, so each only looks at its neighbours: big maps have thousands)
      const nearGood = (x, f) => { const c0 = Math.floor(x); for (let c = c0 - 3; c <= c0 + 3; c++) { const a = byX.get(c); if (a) for (const o of a) if (f(o)) return true; } return false; };
      for (const q of order) {
        const [k, x, y0] = q, [hw, hh] = dims(k), cx = x + 0.5;
        let y = y0, bad = false;
        for (let tx = Math.floor(cx - hw + 0.08); tx <= Math.floor(cx + hw - 0.08) && !bad; tx++) for (let ty = Math.floor(y - hh + 0.1); ty <= Math.floor(y - 0.1); ty++) { const t = gt(tx, ty); if (SOLT(t) || t === 2) { bad = true; break; } }
        if (!bad) {
          // find what it comes to rest on: floor under its centre, or the top of a crate beneath it. Then sit exactly on it, so nothing drops or tips at the start.
          let best = null;
          for (let dy = 0; dy < 6; dy++) { const row = Math.floor(y + 0.12) + dy; if (SOLT(gt(Math.floor(cx), row))) { best = row; break; } if (gt(Math.floor(cx), row) === 2) break; }
          nearGood(x, o => { const [hw2, hh2] = dims(o[0]), top = o[2] - hh2; if (Math.abs(o[1] - x) < hw2 + 0.02 && top >= y - 0.45 && top <= y + 6 && (best === null || top < best)) best = top; return false; });
          if (best === null) bad = true;
          else if (gad.doors.some(dd => x + 0.5 + hw > dd[0] + 0.02 && x + 0.5 - hw < dd[0] + dd[2] - 0.02 && best > dd[1] && best - hh < dd[1] + dd[3]) ||
                   gad.btns.some(bb => x + 0.5 + hw > bb[0] && x + 0.5 - hw < bb[0] + 1 && Math.abs(best - bb[1]) < 0.3)) bad = true;   // not inside a gate, and not hiding a button
          else {
            q[2] = best;
            if (nearGood(x, o => { const [hw2, hh2] = dims(o[0]); return Math.abs(o[1] - x) < hw + hw2 - 0.06 && Math.abs((o[2] - hh2 / 2) - (best - hh / 2)) < (hh + hh2) / 2 - 0.06; })) bad = true;   // two things never share the same space
          }
        }
        if (bad) cleaned++; else { good.push(q); const c = Math.floor(q[1]); if (!byX.has(c)) byX.set(c, []); byX.get(c).push(q); }
      }
      const gs = new Set(good), kept = props.filter(q => gs.has(q));
      props.length = 0; for (const q of kept) props.push(q);
    }
    {
      // doors must stand on something and be free of solid; each needs at least one working button or plate
      const okCtl = (x, y, w) => { for (let tx = x; tx < x + w; tx++) { if (!SOLT(gt(tx, y))) return false; if (SOLT(gt(tx, y - 1)) || SOLT(gt(tx, y - 2))) return false; } return true; };
      const doors = gad.doors, plates = gad.plates.filter(q => okCtl(q[0], q[1], q[2]) && !inZone(zS, q[0] + q[2] / 2, q[1], q[2] / 2)), btns = gad.btns.filter(q => okCtl(q[0], q[1], 1) && !inZone(zS, q[0] + 0.5, q[1], 0.5));
      cleaned += (gad.plates.length - plates.length) + (gad.btns.length - btns.length);
      const has = new Set(); plates.forEach(q => q[3].forEach(i => has.add(i))); btns.forEach(q => q[2].forEach(i => has.add(i)));
      const map2 = new Map(), nd = [];
      doors.forEach((d, i) => {
        let buried = false, floor = true;
        for (let tx = d[0]; tx < d[0] + d[2]; tx++) { for (let ty = d[1]; ty < d[1] + d[3]; ty++) if (SOLT(gt(tx, ty))) buried = true; if (!SOLT(gt(tx, d[1] + d[3]))) floor = false; }
        if (buried || !floor || !has.has(i) || doorIn(zS, d)) { cleaned++; return; }
        map2.set(i, nd.length); nd.push(d);
      });
      const remap = a => a.map(i => map2.get(i)).filter(i => i !== undefined);
      gad.doors.length = 0; nd.forEach(d => gad.doors.push(d));
      gad.plates.length = 0; plates.forEach(q => { const r = remap(q[3]); if (r.length) { q[3] = r; gad.plates.push(q); } else cleaned++; });
      gad.btns.length = 0; btns.forEach(q => { const r = remap(q[2]); if (r.length) { q[2] = r; gad.btns.push(q); } else cleaned++; });
      // door frames and button pictures follow what is left
      const dk = new Set(gad.doors.map(d => d[0] + ',' + (d[1] + d[3]))), bk = new Set(gad.btns.map(q => q[0] + ',' + q[1]));
      const dc = decor.filter(q => q[0] === 2 ? dk.has(q[1] + ',' + q[2]) : q[0] === 1 ? bk.has(q[1] + ',' + q[2]) : true);
      decor.length = 0; dc.forEach(q => decor.push(q));
    }
    {
      // checkpoint flags: on something solid with open air above. Slide one sideways if it is not; drop it if nothing fits.
      const okCp = (x, y) => SOLT(gt(x, y)) && !SOLT(gt(x, y - 1)) && !SOLT(gt(x, y - 2)) && !SOLT(gt(x, y - 3)) && gt(x, y) !== 2 && gt(x, y - 1) !== 2;
      for (let i = cps.length - 1; i >= 0; i--) {
        const q = cps[i]; if (okCp(q[0], q[1])) continue;
        let fx = null; for (let d = 1; d <= 10 && fx === null; d++) for (const sx of [q[0] + d, q[0] - d]) if (okCp(sx, q[1])) { fx = sx; break; }
        if (fx === null) { cps.splice(i, 1); cleaned++; } else q[0] = fx;
      }
    }
    for (const r of rects) {   // a bounce pad needs clear air above it
      if (r[4] !== 6) continue; let cov = 0;
      for (let tx = r[0]; tx < r[0] + r[2]; tx++) for (let k = 1; k <= 2; k++) if (SOLT(gt(tx, r[1] - k))) cov++;
      if (cov) { r[4] = 1; cleaned++; }
    }
    map_cleaned = cleaned;

    const coinsOut = [], seen = new Set();
    for (const q of coins) {
      const tx = Math.floor(q[0]), ty = Math.floor(q[1]); if (tx < 0 || tx >= W || ty < 0 || ty >= H) continue;
      const t = gridT[ty * W + tx]; if (t === 1 || t === 3 || t === 4 || t === 6) continue;
      const key = Math.round(q[0] * 2) * 100003 + Math.round(q[1] * 2); if (seen.has(key)) continue; seen.add(key);
      coinsOut.push([Math.round((q[0]) * TS), Math.round(q[1] * TS), q[2]]);
    }
    coinsOut.sort((a, b) => a[0] - b[0]);
    // the ground is solid all the way down, so the kill line just sits under the world
    const floorY = new Int16Array(W).fill(maxBottom + 6);

    const map = {
      idx, name: d.name, bg: '#0c0c16',
      TS, W, H, rects, path, zones, props, coins: coinsOut, gadgets: gad, decor, floorY,
      checkpoints: cps, shortcuts: shortcutList, ug: ugStats, cleaned: map_cleaned,
      start: [(ox + 1.5) * TS, oy * TS - R - 1],   // the one community spawn point
      finish: fin,
      flag: [fin[0] + fin[2] / 2, fin[1]],
      fins,   // (every place the finish can be: the first is where it always was)
      killY: (maxBottom + 6) * TS, chains: chainsOut
    };
    /* (v238) mini games: on flat open ground, a good way from the start and from every place the finish can be. Each level has its own set (none, some or all
       three: soccer, the blaster arena, target practice), always the same for that level, at its own spots. Nothing of the level stays inside one (coins, toys,
       little things), and nothing can be built there. A game never moves or stops a player: its edges are only drawn. */
    { let h = (idx * 2246822519 + 3266489917) >>> 0; const rnd = () => { h = (h * 1664525 + 1013904223) >>> 0; return h / 4294967296; };
      const want = ['soc', 'sht', 'tgt', 'gem', 'tag']; for (let i = want.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = want[i]; want[i] = want[j]; want[j] = t; }   // (v240: the kinds in this level's own order)
      /* (v243) four layouts for every level, like the finish's four spots: one with no games at all, the others with 1 to 4 (1 or 2 most of the time, 3 or 4 rarely),
         each at its own places. A world plays one of them (a public world draws one each round; a private game picks one, or Random) */
      const SZ = { soc: [35, 43, 10, 11], sht: [22, 30, 13, 14], tgt: [18, 26, 9, 10], gem: [22, 30, 9, 10], tag: [30, 38, 11, 12] }, NSET = 4, gsets = [], none = Math.floor(rnd() * NSET);
      const dim = want.map(k => { const z = SZ[k]; let aw = z[0] + Math.floor(rnd() * (z[1] - z[0] + 1)); if (k === 'soc' && !(aw & 1)) aw++; return [aw, z[2] + Math.floor(rnd() * (z[3] - z[2] + 1))]; }), cands = want.map(() => []);   // (a soccer field is always an odd number of blocks wide: its ball sits right in the middle)
      { const g8 = new Uint8Array(W * H); for (const r of rects) for (let yy = Math.max(0, r[1]); yy < Math.min(H, r[1] + r[3]); yy++) g8.fill(r[4], yy * W + Math.max(0, r[0]), yy * W + Math.min(W, r[0] + r[2]));
        const air = new Uint16Array(W * H);   // (air: how many open blocks are right above each block)
        for (let y = 1; y < H; y++) { const o = y * W, u = o - W; for (let x = 0; x < W; x++) air[o + x] = g8[u + x] === 0 ? Math.min(60000, air[u + x] + 1) : 0; }   // (row by row: quick)
        const st = [map.start[0] / TS, map.start[1] / TS], fz = (fins || []).concat([fin]).filter(Boolean).map(f => [f[0] + (f[2] || 2) / 2, f[1]]);
        const nK = want.length, run = new Int32Array(nK);   // (one pass over the level for all of them: flat solid ground with open air above (the arena, its billboard and a block more), a good way from the start and the finishes)
        for (let fy = 5; fy < H - 1; fy++) { run.fill(0); let rz = true; const o = fy * W; for (let x = 1; x < W - 1; x++) {
          const t = g8[o + x], ok = t === 1 || t === 3, a = air[o + x];
          if (!ok) { if (!rz) { run.fill(0); rz = true; } continue; } rz = false;   /* (v263: not ground: every run is 0, the same as below, without the sums: big maps are made much quicker) */
          for (let q = 0; q < nK; q++) { const aw = dim[q][0], ah = dim[q][1]; run[q] = ok && a >= ah + 4 && fy > ah + 7 ? run[q] + 1 : 0;
            if (run[q] < aw + 2 || x % 3) continue; const x0 = x - aw;
            const cx = x0 + aw / 2, cy = fy - ah / 2, dS = 60 + aw / 2, dF = 45 + aw / 2; if ((cx - st[0]) ** 2 + (cy - st[1]) ** 2 < dS * dS) continue; let nf = false; for (let f = 0; f < fz.length && !nf; f++) nf = (cx - fz[f][0]) ** 2 + (cy - fz[f][1]) ** 2 < dF * dF; if (nf) continue;
            cands[q].push(x0 * 4096 + fy); } } } }
      const inR = (x, y, a) => x >= a[0] && x < a[2] && y >= a[1] && y < a[3];
      const clash = a => (gad.doors || []).some(d => d[0] < a[2] && d[0] + d[2] > a[0] && d[1] < a[3] && d[1] + d[3] > a[1]) || (gad.plates || []).some(q => inR(q[0], q[1], a) || inR(q[0] + q[2], q[1], a)) ||
        (gad.btns || []).some(q => inR(q[0], q[1], a)) || (gad.see || []).some(q => inR(q[0], q[1], [a[0] - q[2], a[1] - 2, a[2] + q[2], a[3] + 2])) || cps.some(q => inR(q[0], q[1], a)) ||
        (chainsOut || []).some(c => c.some(e => inR(e[0], e[1], [a[0] - 1, a[1] - 1, a[2] + 1, a[3] + 1]) || inR(e[0] + (e[2] || 0), e[1], a)));
      for (let set = 0; set < NSET; set++) {
        rnd(); const howMany = want.length, order = want.slice(), games = []; void none;   // (v249: every layout places every kind it has room for, in its own order. How many of them a world plays is its own setting: the first ones of that order)
        for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }   // (each layout its own kinds, never the same kind twice)
        for (let n = 0; n < order.length && games.length < howMany; n++) {   // (in order, until the layout has its number: a kind with no room here lets the next one try)
          const q = want.indexOf(order[n]), k = want[q], aw = dim[q][0], ah = dim[q][1], cand = cands[q];
          let got = null; for (let t = 0; t < 80 && cand.length && !got; t++) { const cc = cand[Math.floor(rnd() * cand.length)], c = [Math.floor(cc / 4096), cc % 4096], a = [c[0] - 1, c[1] - ah - 5, c[0] + aw + 1, c[1]];
            if (games.some(o => c[0] < o.x1 + 14 && c[0] + aw > o.x0 - 14 && c[1] - ah - 4 < o.y1 + 10 && c[1] > o.y0 - 14)) continue; if (!clash(a)) got = c; }   // (well apart from each other)
          if (!got) continue;
          const g = { k, r: games.length, x0: got[0], x1: got[0] + aw, y0: got[1] - ah, y1: got[1], seed: (idx * 977 + set * 53 + games.length * 131 + 7) >>> 0 };
          if (k === 'soc') g.bx = g.x0 + ((g.x1 - g.x0) >> 1);   // (the ball's spot: the middle block)
          games.push(g);
        }
        gsets.push(games.sort((a, b) => a.x0 - b.x0));
      }
      const all = [].concat(...gsets);
      if (all.length) {   // nothing of the level's own stays where a game of any layout can be (the soccer ball comes with its field, in the world)
        const inG = (x, y) => all.some(g => x >= g.x0 - 1 && x < g.x1 + 1 && y >= g.y0 - 2 && y < g.y1 + 0.5);
        map.props = (map.props || []).filter(p => !inG(p[1] + 0.5, p[2] - 0.5));   // (the coins stay where they were: saved games count them in order)
        map.decor = (map.decor || []).filter(q => q[0] !== 0 || !inG(q[1], q[2]));
      }
      map.gsets = gsets; map.games = gsets[0]; }
    /* power-ups: a few, far apart, each where a coin was (so it can be reached): sushi (a minute of super speed) or a flower bouquet (a minute of super jumps) */
    { let h = (idx * 2654435761 + 97) >>> 0; const rnd = () => { h = (h * 1664525 + 1013904223) >>> 0; return h / 4294967296; };
      const zs = startZone([(ox + 1.5) * TS, oy * TS - R - 1]), pw = [], keep = [], lanes = new Map();   // (each level of the map, top to bottom, gets 0 to 5 of them)
      const laneOf = c => Math.round(-((c[1] / TS) - oy) / LS);
      map.coins.forEach((c, i) => { if (c[2]) return; const l = laneOf(c); if (!lanes.has(l)) lanes.set(l, []); lanes.get(l).push(i); });
      for (const l of [...lanes.keys()].sort((a, b) => a - b)) {
        const order = lanes.get(l); for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
        const want = Math.floor(rnd() * 6), mine = [], gapT = Math.max(25, map.W / 12);
        for (const i of order) { if (mine.length >= want) break; const c = map.coins[i], tx = c[0] / TS, ty = c[1] / TS; if (inZone(zs, tx, ty, 3) || mine.some(p => Math.abs(p[0] / TS - tx) < gapT)) continue; const p = [c[0], c[1] - 4, rnd() < 0.5 ? 0 : 1]; mine.push(p); pw.push(p); keep.push(i); }
      }
      const drop = new Set(keep); map.coins = map.coins.filter((c, i) => !drop.has(i)); map.powers = pw.sort((a, b) => a[0] - b[0]); }
    try { Object.defineProperty(map, '_raw', { value: map, enumerable: false }); } catch (e) {}
    if (idx >= CLASSIC) {   // (v263, new seeds only: the classic levels stay exactly as they were) every finish spot has open air over its flag: a little shape stamped on the ground there is cleared
      const R2 = map.rects, at = (x, y) => { for (let k = R2.length - 1; k >= 0; k--) { const r = R2[k]; if (x >= r[0] && x < r[0] + r[2] && y >= r[1] && y < r[1] + r[3]) return r[4]; } return 0; };
      for (const f of (map.fins || [])) for (let y = f[1] - 4; y < f[1]; y++) for (let x = f[0]; x < f[0] + Math.max(3, Math.min(6, f[2] || 3)); x++) if (at(x, y) !== 0) R2.push([x, y, 1, 1, 0, 0, 0]);
    }
    return finClean(map);
  }

  /* (v264) a world: every seed past the classic 50 is one level about 2,700 blocks wide and 1,800 tall (3 to 2), the start in the middle. Across it, areas
     of their own character blend into each other (each band of the level has one: open, crowded, ocean, deep caves, sky, lava, frost, solid dirt to dig through),
     and the world as a whole has a character too (WORLDS): which kinds of area it likes, and how many flags and jackpots it has. */
  const WORLDS = {
    continents: { w: { mix: 4, open: 2, dense: 2, frost: 1, deep: 1, lava: 0.6 }, flags: 0.8, jk: [7, 13] },
    oceanic:    { w: { ocean: 4, mix: 2, open: 2, sky: 1 }, flags: 0.7, jk: [8, 14] },
    caverns:    { w: { dirt: 3, deep: 3, mix: 2, lava: 1 }, flags: 0.6, jk: [12, 22] },
    skyward:    { w: { sky: 4, mix: 2, open: 2, frost: 1 }, flags: 0.7, jk: [7, 12] },
    archipelago:{ w: { ocean: 3, open: 3, mix: 2, sky: 1 }, flags: 0.55, jk: [9, 16] },
    wild:       { w: { mix: 1, open: 1, dense: 1, ocean: 1, deep: 1, sky: 1, lava: 1, frost: 1, dirt: 1 }, flags: 0.9, jk: [14, 24] },
    crowded:    { w: { dense: 4, mix: 2, deep: 1, frost: 1 }, flags: 1, jk: [9, 16] },
    frontier:   { w: { open: 4, mix: 2, frost: 1, lava: 1, dirt: 1 }, flags: 0.35, jk: [5, 9] }
  };
  const WORLD_NAMES = { continents: 'Continents', oceanic: 'Oceans', caverns: 'Caverns', skyward: 'Skyward', archipelago: 'Islands', wild: 'Wild', crowded: 'Crowded', frontier: 'Frontier' };
  const WKEYS = Object.keys(WORLDS), WLS = 25, WTW = 2700, WTH = 1800;   // (WLS: the height of one level of a world, in blocks)
  function worldKind(s) { return WKEYS[sHash(baseOf(s), 61) % WKEYS.length]; }
  /* (v282) which maps the public game draws from, as its owner sets it. c, w, b, d, a: how heavily classic maps, worlds, blank maps, all dirt and all water
     weigh (0 to 100; 0 = never); eq: instead, every single map has the same chance (a kind still at 0 is left out; blank, all dirt and all water count as one
     map each); off: kinds of world that never come up. As the game came (5 classic, 90 worlds, 5 blank) it is exactly pubSeed, as it always was */
  const MIX_DEF = { eq: 0, c: 5, w: 90, b: 5, d: 0, a: 0 };
  function mixOf(o) { o = o && typeof o === 'object' ? o : {}; const n = (v, d) => { v = Math.floor(+v); return v >= 0 && v <= 100 ? v : d; }, r = { eq: o.eq ? 1 : 0, c: n(o.c, 5), w: n(o.w, 90), b: n(o.b, 5), d: n(o.d, 0), a: 0 /* (v283: all water is not a map anybody can play any more: never drawn, whatever is asked) */, off: {} };
    if (o.off && typeof o.off === 'object') for (const k of WKEYS) if (o.off[k]) r.off[k] = 1; if (Object.keys(r.off).length >= WKEYS.length) r.off = {}; if (!(r.c + r.w + r.b + r.d + r.a)) { r.c = 5; r.w = 90; r.b = 5; } return r; }
  const mixPlain = m => !m.eq && m.c === 5 && m.w === 90 && m.b === 5 && !m.d && !m.a && !Object.keys(m.off).length;
  function pubSeedMix(slot, mix) { const m = mixOf(mix); if (mixPlain(m)) return pubSeed(slot); const h = sHash(Math.floor(slot) >>> 0, 41), NW = WEND - CLASSIC;
    const W = m.eq ? [m.c ? CLASSIC : 0, m.w ? NW : 0, m.b ? 1 : 0, m.d ? 1 : 0, m.a ? 1 : 0] : [m.c, m.w, m.b, m.d, m.a], tot = W[0] + W[1] + W[2] + W[3] + W[4]; let u = (sHash(h, 49) / 4294967296) * tot, k = 0; while (k < 4 && u >= W[k]) { u -= W[k]; k++; }
    if (k === 0) return sHash(h, 43) % CLASSIC; if (k !== 1) return (k === 2 ? BLANK0 : k === 3 ? DIRT0 : WATER0) + sHash(h, 45) % BLANKS;
    let sd = CLASSIC + sHash(h, 47) % NW; for (let i = 0; i < 200 && m.off[worldKind(sd)]; i++) sd = CLASSIC + (sd - CLASSIC + 7919) % NW; return sd; }
  /* (v264) a world (every seed past the classic 50): one level about 2,700 blocks wide and 1,800 tall (3 to 2), the start in the middle. No rows of levels:
     ground of every size scattered all over (single blocks, little steps, long slabs, pillars, floating islands), grown outward from the start so every piece
     can be reached by a jump from one already there (never more than 4 up and 4 across), thicker in some places and thinner in others (a smooth noise, so it
     blends). Big masses of land and dirt (another noise) here and there, with lakes and seas sitting in basins in them, and lava pools in their basins too.
     Its look (sky up high, caves deep down, every kind of place in between) follows a third noise, so nothing changes in a straight line. */
  /* (v269) a blank map: a chunk of land to start on, a chunk with the finish 300 to 700 away (as the arrows count it), and nothing else at all. No walls, no floor: you build
     the way across yourself, and a slip is a long fall into the dark. The same size as a world, the start three quarters of the way up. */
  function blank(full) {   /* (v270: also all dirt and all water, and each as v269 laid it out or as now) */
    const s = baseOf(full), G1 = gen(full) === 1, U = uniqOf(full), R0 = rng(sHash(s, 90)), W = WTW, H = WTH, sy0 = Math.round(H * (G1 ? 0.25 : 0.375)), th = (U === 2 ? TH.cave : U === 3 ? TH.swamp : TH.meadow) | 0;
    /* (how far: 300 to 700 as the game itself counts distance on its arrows, where one is two blocks: 600 to 1,400 blocks) */
    const dist = 2 * (300 + Math.floor(R0() * 401)), ang = (R0() * 0.9 - 0.25) * 0.9, dir = R0() < 0.5 ? -1 : 1;   // (mostly across, a little up or a good way down)
    const dx = dist * Math.cos(ang), sx0 = Math.round(W / 2 - dir * dx / 2);   // (the two set either side of the middle, so both are well inside the map)
    const fx = Math.max(60, Math.min(W - 72, Math.round(sx0 + dir * dx) - 6)), fy = Math.max(60, Math.min(H - 60, Math.round(sy0 + dist * Math.sin(ang))));
    /* (v270) as laid out now, each unique map has a wide place to start on with coins, diamonds and two jackpots, and a far wider one at the finish with five times as much. As v269 laid a blank map out (kept for maps saved on it): two little islands and nothing else */
    const BIG = !G1, SWD = BIG ? 96 : 20, FWD = BIG ? 240 : 12, fcx = fx + 6;
    const rects = [], isle = (x, y, w) => { let yy = y; for (const q of [[0, 3], [2, 2], [5, 2], [10, 2], [17, 2], [26, 3], [38, 3], [54, 4], [76, 4]]) { if (w - q[0] * 2 < 1) break; rects.push([x + q[0], yy, w - q[0] * 2, q[1], 1, th, 0]); yy += q[1]; } };   // (a floating island: wide on top, narrower layer by layer under it)
    const hall = (cx, fl, a, b) => { for (let dy = 0; dy < b; dy++) { const hw = Math.round(a * Math.sqrt(Math.max(0, 1 - dy * dy / (b * b)))); rects.push([cx - hw, fl - 1 - dy, hw * 2, 1, 0, th, 0]); } };   // (open air over a floor: a wide round-topped cave)
    const sIsle = () => { if (BIG) isle(sx0 - (SWD >> 1), sy0, SWD); else isle(sx0 - 10, sy0, 20); }, fIsle = () => { if (BIG) isle(fcx - (FWD >> 1), fy, FWD); else isle(fx, fy, 12); };
    if (U === 2) { rects.push([0, 0, W, H, 1, th, 0]); if (BIG) { hall(sx0, sy0, 54, 16); hall(fcx, fy, 128, 26); } else { hall(sx0, sy0, 12, 12); hall(fx + 8, fy, 14, 14); } }   /* all dirt: nothing open but a cave at the start and one at the finish, each far wider than its no-build circle, so you can dig your way out */
    else if (U === 3) { rects.push([0, 0, W, H - 3, 5, th, 0]); rects.push([0, H - 3, W, 3, 1, th, 0]); sIsle(); fIsle(); }   /* all water, over a floor of dirt: an island under the water at the start and one at the finish */
    else { sIsle(); fIsle(); }
    const fin = [fx + 3, fy, 6]; rects.push([fin[0], fin[1], fin[2], 1, 4, th, 0]);
    /* what lies on them: coins in rows along the ground (the lowest to roll through, the next to jump for), diamonds over them, and jackpots: [x, y, kind] in blocks, and which of them are jackpots */
    const cl = [], jk = [];
    const stock = (cx, fl, w, nC, nG, offs, clear) => {
      const jc = new Set(offs.map(o => cx + o)), cols = []; for (let x = cx - (w >> 1) + 3; x < cx + (w >> 1) - 3; x++) if (!jc.has(x) && Math.abs(x - cx) > clear) cols.push(x);   /* (clear: nothing right where you appear) */
      for (const x of jc) { jk.push(cl.length); cl.push([x + 0.5, fl - 0.75, 0]); }
      let left = nC, row = 0; for (; left > 0; row++) { const n = Math.min(left, cols.length); for (let j = 0; j < n; j++) { const x = cols[Math.floor((j + 0.5) * cols.length / n)]; cl.push([x + 0.5, fl - 0.7 - row * 1.4, (j + row * 3) % 8 === 5 ? 1 : 0]); } left -= n; }   /* (the lowest row is picked up just by rolling along) */
      for (let j = 0; j < nG; j++) { const x = cols[Math.floor((j + 0.5) * cols.length / nG)]; cl.push([x + 0.5, fl - 1.2 - row * 1.4, 2]); }
    };
    if (BIG) { stock(sx0, sy0, SWD, 80, 8, [-14, 14], 2); stock(fcx, fy, FWD, 400, 40, [-85, -67, -49, -31, -14, 14, 31, 49, 67, 85], -1); }
    const coinsOut = cl.map((q, i) => [Math.round(q[0] * TS), Math.round(q[1] * TS), q[2], jk.indexOf(i)]).sort((p, q) => p[0] - q[0] || p[1] - q[1]), jspots = []; coinsOut.forEach((q, i) => { if (q[3] >= 0) jspots[q[3]] = i; q.length = 3; });
    const name = UNAMES[U] || 'Blank map', zth = (U === 2 ? TH.cave : U === 3 ? TH.swamp : TH.night) | 0;
    const map = { idx: full, name, bg: '#0c0c16', TS, W, H, rects, path: BIG ? [[sx0 - (SWD >> 1), sy0, SWD, 0], [fcx - (FWD >> 1), fy, FWD, 0]] : [[sx0 - 10, sy0, 20, 0], [fx, fy, 12, 0]], zones: [[-45, -45, W + 45, H + 45, zth]], props: [], coins: coinsOut, gadgets: { doors: [], plates: [], btns: [], see: [] }, decor: [], floorY: new Int16Array(W).fill(H + 110), checkpoints: [], shortcuts: [], ug: { list: [] }, cleaned: 0,
      start: [(sx0 + 0.5) * TS, sy0 * TS - R - 1], finish: fin, flag: [fin[0] + fin[2] / 2, fin[1]], fins: [fin], killY: (H + 110) * TS, chains: [], world: ['blank', 'blank', 'dirt', 'water'][U] || 'blank', blank: 1, uniq: U, gsets: [[], [], [], []], games: [], powers: [] };
    if (jspots.length) map.jspots = jspots;   // (its jackpots are exactly these coin spots: jackList)
    try { Object.defineProperty(map, '_raw', { value: map, enumerable: false }); } catch (e) {}
    return map;
  }
  /* (v270) treasure in the ground: digging away a block of the map's own dirt sometimes uncovers a coin (most often), a five-coin or, rarely, a diamond.
     Which block holds what comes from the game's seed and the block alone, so the server and every device agree without a word: 0 nothing, 1 a coin, 2 a five, 3 a diamond. */
  const digLoot = (seed, tx, ty) => { let h = (Math.imul((seed >>> 0) ^ 0x9E3779B1, 2654435761) ^ Math.imul(tx + 7919, 374761393) ^ Math.imul(ty + 104729, 668265263)) >>> 0; h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0; h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0; h = (h ^ (h >>> 16)) >>> 0; const u = h % 1000; return u < 6 ? 3 : u < 26 ? 2 : u < 90 ? 1 : 0; };   // (6.4% a coin, 2% a five, 0.6% a diamond)
  function scatter(s, full) {   /* (v269: s is the world's own number, full the seed asked for: an old-layout seed makes the same world as it was before v269) */
    if (full === undefined) full = s; const GEN = gen(full), OLD = GEN === 0;
    const idx = s, WK = worldKind(s), WD = WORLDS[WK], R0 = rng(sHash(s, 70)), rf = (a, b) => a + R0() * (b - a), ri = (a, b) => a + Math.floor(R0() * (b - a + 1));
    const KW = GEN >= 8 ? 2 : 1, W = (WTW + ri(-12, 12)) * KW, H = WTH + ri(-10, 10) + (OLD ? 0 : GEN === 1 ? 4 : 8), S0 = sHash(s, 71);   /* (v311: twice as wide: KW) */   /* (v270: eight) */   /* (v269: four blocks taller, so nothing kept for the old layout (the shroud uncovered, a public world's memory) is mistaken for this one's) */
    const hv = (x, y, o) => { let h = (Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(o + 7, 2246822519) ^ S0) >>> 0; h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; h = Math.imul(h, 2246822519); h ^= h >>> 13; return (h >>> 0) / 4294967296; };
    const VQ = new Float64Array(512 * 7).fill(NaN);   /* (v311: for each noise, the four corners it last looked up: the next look is most often in the same square, so they are not worked out again. The same answers, sooner) */
    const vn = (x, y, c, o) => { const gx = x / c, gy = y / c, x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy), q = (o & 511) * 7; let a, b, c2, d2;
      if (VQ[q] === o && VQ[q + 1] === x0 && VQ[q + 2] === y0) { a = VQ[q + 3]; b = VQ[q + 4]; c2 = VQ[q + 5]; d2 = VQ[q + 6]; } else { a = hv(x0, y0, o); b = hv(x0 + 1, y0, o); c2 = hv(x0, y0 + 1, o); d2 = hv(x0 + 1, y0 + 1, o); VQ[q] = o; VQ[q + 1] = x0; VQ[q + 2] = y0; VQ[q + 3] = a; VQ[q + 4] = b; VQ[q + 5] = c2; VQ[q + 6] = d2; }
      return a + (b - a) * sx + (c2 - a) * sy + (a - b - c2 + d2) * sx * sy; };
    const CW = (W >> 1) + 2, CH = (H >> 1) + 2, field = (f) => { const g = new Float32Array(CW * CH); for (let j = 0; j < CH; j++) for (let i = 0; i < CW; i++) g[j * CW + i] = f(i * 2, j * 2); return (x, y) => g[Math.max(0, Math.min(CH - 1, y >> 1)) * CW + Math.max(0, Math.min(CW - 1, x >> 1))]; };
    const DEN = field((x, y) => vn(x, y, 260, 1) * 0.6 + vn(x, y, 90, 2) * 0.4);   // how thick the ground is scattered here
    const MAS = field((x, y) => vn(x, y, 170, 3) * 0.55 + vn(x, y, 60, 4) * 0.3 + vn(x, y, 20, 5) * 0.15);   // land masses
    const BIO = field((x, y) => vn(x, y, 320, 6) * 0.7 + vn(x, y, 80, 7) * 0.3);   // what kind of place
    const sx0 = W >> 1, sy0 = OLD ? H >> 1 : Math.round(H * (GEN === 1 ? 0.25 : 0.375));   /* (v270: three eighths of the way down: half way between v269's quarter and the middle. Room to go up, more to go down) */   /* (v269: the start is three quarters of the way up: far more world below you than above) */
    const fade = (x, y) => { const dx = (x - sx0) / 90, dy = (y - sy0) / 45, c = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy)), e = Math.min(1, x / 80, (W - x) / 80, y / 80); return c * c + (1 - e) * (1 - e) * 0.7; };
    // the look of each place: sky and night up high, caves deep down, the kinds of ground in between, the world's own favourites more often
    const LOOK = { mix: ['meadow', 'forest', 'autumn', 'jungle', 'ruins', 'desert'], open: ['meadow', 'dunes', 'autumn'], dense: ['jungle', 'forest', 'ruins'], ocean: ['swamp', 'jungle', 'meadow'], deep: ['cave', 'crystal', 'mushroom'], sky: ['sky', 'night', 'meadow'], lava: ['ashland', 'wasteland', 'volcano', 'desert'], frost: ['snow', 'icecave', 'snow'], dirt: ['ruins', 'autumn', 'cave'] };
    const AWK = Object.keys(WD.w), AWT = AWK.reduce((q, k) => q + WD.w[k], 0), likeAt = u => { let t = u * AWT; for (const k of AWK) { t -= WD.w[k]; if (t < 0) return k; } return AWK[0]; };
    const lookAt = (x, y) => { const b = BIO(x, y), hgt = y / H, k = likeAt(Math.min(0.999, b)), L = LOOK[k] || LOOK.mix, j = Math.floor(vn(x, y, 140, 8) * L.length * 0.999);
      if (hgt < 0.12 + b * 0.1) return hgt < 0.06 + b * 0.06 ? 'night' : 'sky'; if (hgt > 0.86 - b * 0.08) return ['cave', 'crystal', 'mushroom', 'volcano', 'icecave'][Math.floor(vn(x, y, 200, 9) * 4.99)]; return L[j]; };
    const kindAt = (x, y) => likeAt(Math.min(0.999, BIO(x, y)));
    const thAt = (x, y) => TH[lookAt(x, y)] | 0;
    // the grid: 0 open, 1 ground, 2 lava, 3 ice, 5 water, 6 bounce pad
    const g = new Uint8Array(W * H), gth = new Uint8Array(W * H), at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 1 : g[y * W + x]);
    const fill = (x0, y0, w, h, t, th) => { for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) { g[y * W + x] = t; gth[y * W + x] = th; } };
    // the ground at the very bottom: rolling, with lava under the world's floor in places
    const bot = new Int16Array(W); for (let x = 0; x < W; x++) bot[x] = H - 14 - Math.round(vn(x, 0, 120, 10) * 40 + vn(x, 0, 30, 11) * 12);
    (() => { for (let x = 0; x < W; x++) for (let y = bot[x]; y < H; y++) { g[y * W + x] = 1; gth[y * W + x] = thAt(x, y); } })();
    // the land masses (none right round the start, fewer near the edges); the thresholds are the world's own: a cavern world is mostly land, a sky world mostly air
    const mthr = { caverns: 0.56, wild: 0.6, frontier: 0.63, continents: 0.62, crowded: 0.67, skyward: 0.72, oceanic: 0.66, archipelago: 0.64 }[WK] || 0.65;
    const midY = H >> 1;   /* (v269: how much land there is still goes by the middle of the world, wherever the start is: measured from the start, three quarters of a world counted as deep and filled up, with a third of the coins and toys) */
    (() => { for (let y = 4; y < H; y++) { const deep = Math.max(0, (y - midY) / (H - midY)), up = Math.max(0, (midY - y) / midY), bias = deep * 0.14 - up * 0.06;
      for (let x = 4; x < W - 4; x++) { const i = y * W + x; if (g[i]) continue; const mv = MAS(x, y) + bias; if (mv > mthr && mv - fade(x, y) > mthr) { g[i] = 1; gth[i] = thAt(x, y); } } } })();   /* (v311: the fade only ever takes away: not worked out where the land is not there anyway) */
    // the outer walls
    fill(0, 0, 3, H, 1, TH.cave); fill(W - 3, 0, 3, H, 1, TH.cave);
    // an ocean world's sea: level, from a good way under the middle down to the ground at the bottom (the world's walls and floor hold it)
    const SEA = WK === 'oceanic' ? Math.round(H * rf(0.62, 0.7)) : WK === 'archipelago' ? Math.round(H * rf(0.74, 0.8)) : 0;
    // the scattered ground, grown out from the start
    const P = [], cell = new Map(), CS = 32, key = (cx, cy) => cx * 65536 + cy;
    const boxOf = p => [p.x - 1, p.y - 6, p.x + p.w + 1, p.y + p.h + 1];   // (the ground itself and the room over it to stand and jump: nothing else may be in there)
    const free = (b) => { for (let cx = Math.floor(b[0] / CS); cx <= Math.floor(b[2] / CS); cx++) for (let cy = Math.floor(b[1] / CS); cy <= Math.floor(b[3] / CS); cy++) { const L = cell.get(key(cx, cy)); if (L) for (const q of L) { const c = q.b; if (b[0] < c[2] && b[2] > c[0] && b[1] < c[3] && b[3] > c[1]) return false; } }
      for (let y = Math.max(0, b[1]); y < Math.min(H, b[3]); y += 2) for (let x = Math.max(0, b[0]); x < Math.min(W, b[2]); x += 2) if (g[y * W + x]) return false; return true; };
    const addP = (p) => { p.b = boxOf(p); P.push(p); for (let cx = Math.floor(p.b[0] / CS); cx <= Math.floor(p.b[2] / CS); cx++) for (let cy = Math.floor(p.b[1] / CS); cy <= Math.floor(p.b[3] / CS); cy++) { const k = key(cx, cy); let L = cell.get(k); if (!L) cell.set(k, L = []); L.push(p); } };
    const shape = () => { const u = R0(); if (u < 0.12) return [ri(1, 2), ri(1, 2), 'block']; if (u < 0.42) return [ri(3, 6), 1, 'slab']; if (u < 0.7) return [ri(7, 14), R0() < 0.7 ? 1 : 2, 'slab']; if (u < 0.82) return [ri(15, 30), ri(1, 3), 'slab'];
      if (u < 0.88) return [ri(1, 2), ri(3, 9), 'pillar']; if (u < 0.96) return [ri(10, 26), ri(4, 10), 'island']; return [ri(30, 60), ri(6, 16), 'island']; };
    const start = { x: sx0 - 8, y: sy0, w: 16, h: 3, k: 'slab', d: 0 }; addP(start);
    /* grown like a tree that reaches out to random spots all over the world (so it fills it evenly, and every piece hangs off one you can already get to): a spot
       (more often where the ground is thick), the nearest piece to it, and a new piece a jump from that one, towards the spot */
    const CAP = 24000 * KW, PG = new Map(), PGS = 24;   // (a second grid with each piece once, by its middle, to find the nearest one quickly)
    const PGC = new Map(), pgAdd = q => { const i = Math.floor((q.x + q.w / 2) / PGS), j = Math.floor(q.y / PGS), k = key(i, j); let L = PG.get(k); if (!L) PG.set(k, L = []); L.push(q); const kc = key(i >> 2, j >> 2); PGC.set(kc, (PGC.get(kc) || 0) + 1); };
    const nearest = (tx, ty) => { const cx = Math.floor(tx / PGS), cy = Math.floor(ty / PGS); let best = null, bd = 1e18, any = false;
      for (let i = (cx >> 2) - 3; i <= (cx >> 2) + 3 && !any; i++) for (let j = (cy >> 2) - 3; j <= (cy >> 2) + 3; j++) if (PGC.get(key(i, j))) { any = true; break; }
      if (!any) return null;   /* (v311: nothing anywhere near, so no need to look ring by ring: the same answer, sooner) */
      const look = (i, j) => { const L = PG.get(key(i, j)); if (L) for (const q of L) { const d = (q.x + q.w / 2 - tx) ** 2 + ((q.y - ty) * 1.5) ** 2; if (d < bd) { bd = d; best = q; } } };
      for (let r = 0; r < 12; r++) { if (!r) look(cx, cy); else { for (let i = cx - r; i <= cx + r; i++) { look(i, cy - r); look(i, cy + r); } for (let j = cy - r + 1; j < cy + r; j++) { look(cx - r, j); look(cx + r, j); } } if (best && r >= 1) return best; }
      return best; };
    pgAdd(start);
    const SCD = { free: 0, acc: 0 };
    let miss = 0, mi = 0;   /* (v311: a world twice as wide takes four times the tries: twice the room, and half as many spots near what has grown so far while it reaches out) */
    for (let it = 0; it < (GEN >= 8 ? 400000 : 160000) && P.length < CAP && miss < (GEN >= 8 ? 40000 : 20000); it++) {
      const tx = 8 + R0() * (W - 16), ty = 16 + R0() * (H - 30), D = DEN(Math.floor(tx), Math.floor(ty)); if (R0() > 0.15 + 0.85 * D) { SCD.acc++; continue; }   // (thin here, thick there)
      if (g[Math.floor(ty) * W + Math.floor(tx)]) { SCD.acc++; continue; }   // (a spot inside the land: another one)
      const p = nearest(tx, ty); if (!p) { miss++; mi++; continue; } miss = 0; const [w, h, k] = shape(), cxp = p.x + p.w / 2, side = Math.abs(tx - cxp) < 3 ? (R0() < 0.5 ? -1 : 1) : Math.sign(tx - cxp), gap = ri(1, 4);
      const want = ty - p.y, dy = Math.abs(want) < 2 ? ri(-1, 1) : Math.sign(want) * ri(Math.abs(want) > 8 ? 2 : 1, 4);
      const x = side > 0 ? p.x + p.w + gap : p.x - gap - w, y = p.y + dy;
      if (x < 6 || x + w > W - 6 || y < 14 || y + h > H - 6) continue;
      const q = { x, y, w, h, k, d: p.d + 1, par: p }; if (!free(boxOf(q))) { SCD.free++; continue; }
      addP(q); pgAdd(q);
    }
    { const n0 = P.length; for (let it = 0; it < 30000 * KW && P.length < n0 + 4000 * KW; it++) {   // pockets nobody can get into yet (a cave sealed in the land, say) get a little something too: dig in and find it
      const x = ri(8, W - 70), y = ri(20, H - 30); if (g[y * W + x]) continue; let nb = false; for (let i = Math.floor(x / CS) - 1; i <= Math.floor(x / CS) + 1 && !nb; i++) for (let j = Math.floor(y / CS) - 1; j <= Math.floor(y / CS) + 1 && !nb; j++) if (cell.get(key(i, j))) nb = true; if (nb) continue; const [w, h, k] = shape(), q = { x, y, w, h, k, d: 999, par: null }; if (free(boxOf(q))) addP(q); } }
    if (typeof process !== 'undefined' && process.env.SCDBG) console.log('grown', P.length, JSON.stringify(SCD), 'start', start.x, start.y, 'g at start', g[(start.y) * W + start.x], DEN(start.x, start.y));
    const rects = [], coins = [], props = [], decor = [], gad = { doors: [], plates: [], btns: [], see: [] };
    const coin = (x, y, k) => coins.push([x, y, k || 0]), seeC = [];
    for (const p of P) {
      const th = thAt(p.x + (p.w >> 1), p.y), look = THEMES[th] ? THEMES[th].id : 'meadow', icy = look === 'snow' || look === 'icecave', kd = kindAt(p.x, p.y);
      if (p.k === 'island') {   // a floating island: flat on top, tapering to a point underneath, never quite symmetrical
        let L = p.x, Rr = p.x + p.w; for (let r = 0; r < p.h; r++) { if (Rr - L < 2) break; fill(L, p.y + r, Rr - L, 1, 1, th); if (r > 0) { L += ri(0, 2); Rr -= ri(0, 2); } }
      } else fill(p.x, p.y, p.w, p.h, icy && R0() < 0.6 ? 3 : 1, th);
      // what is on it: pools of lava or water sunk into wide thick ground (they sit in it), bounce pads, coins, toys
      if (p.w >= 10 && p.h >= 2 && p !== start) { const u = R0(), lw = Math.min(p.w - 6, ri(3, 9)), lx = p.x + 3 + ri(0, p.w - 6 - lw);
        if (u < (kd === 'lava' ? 0.35 : 0.08)) fill(lx, p.y, lw, 1, 2, th); else if (u < (kd === 'lava' ? 0.4 : kd === 'ocean' ? 0.4 : 0.15)) fill(lx, p.y, lw, Math.min(2, p.h - 1), 5, th); }
      if (p.w >= 5 && p !== start && p.k !== 'island' && R0() < (kd === 'lava' || kd === 'ocean' ? 0.3 : 0.17)) {   // (v264) little puddles of lava or water sunk into the ground here and there, one to three blocks, like the classic levels: the ground is made two thick under them, so they always sit in something
        const lw = Math.min(p.w - 4, ri(1, 3)), lx = p.x + 2 + ri(0, p.w - 4 - lw), t = kd === 'lava' ? (R0() < 0.75 ? 2 : 5) : kd === 'ocean' ? (R0() < 0.8 ? 5 : 2) : kd === 'frost' ? (R0() < 0.6 ? 3 : 5) : (R0() < 0.5 ? 2 : 5);
        if (p.h < 2) fill(p.x, p.y + 1, p.w, 1, 1, th); fill(lx, p.y, lw, 1, t, th); }
      if (p.w >= 4 && p.h >= 1 && R0() < 0.07 && p !== start) fill(p.x + ri(1, p.w - 3), p.y, 2, 1, 6, th);   /* (v265: twice as many ground springs) */
      if (p.w >= 11 && p !== start && p.k !== 'island' && R0() < (kd === 'open' ? 0.09 : 0.06)) seeC.push([p.x + ri(5, p.w - 6), p.y]);   /* (v265: teeter-totters on wide ground, checked once everything is made) */
      if (p.w >= 3 && R0() < 0.55) { const n = Math.min(8, p.w - 1), y = p.y - 1.4 - (R0() < 0.3 ? 2 : 0); for (let i = 0; i < n; i++) if (R0() < 0.8) coin(p.x + 0.5 + i * (p.w - 1) / Math.max(1, n - 1), y, R0() < 0.03 ? 1 : 0); }
      else if (p.w < 3 && R0() < 0.5) coin(p.x + p.w / 2, p.y - 1.6, R0() < 0.06 ? 1 : 0);
      if (p.w >= 4 && R0() < (kd === 'dense' ? 0.42 : kd === 'open' ? 0.16 : 0.24) && p !== start) { const n = R0() < 0.3 ? ri(2, 4) : 1;   /* (v265: more toys about, even in the open worlds) */ for (let i = 0; i < n; i++) props.push([[0, 0, 2, 2, 7, 7, 3, 5, 4][Math.floor(R0() * 9)], p.x + 0.5 + R0() * (p.w - 1.5), p.y]); }
    }
    // lakes and seas sitting in the land masses, and lava pools in their basins: dug down into the top of the land, the land around them left as their walls
    { const lavaW = { caverns: 0.25, wild: 0.3, frontier: 0.3 }[WK] || 0.15, nb = Math.round(W * H / (WK === 'oceanic' || WK === 'archipelago' ? 9000 : 22000));
      for (let n = 0; n < nb; n++) { const x = ri(30, W - 60), wd = ri(12, WK === 'oceanic' ? 140 : 60); let y = -1; for (let yy = 20; yy < H - 20; yy++) if (g[yy * W + x] === 1 && g[(yy - 1) * W + x] === 0 && g[(yy - 1) * W + x + wd] === 0 && g[yy * W + x + wd] === 1) { y = yy; break; }
        if (y < 0) continue; const dep = Math.max(3, Math.round(wd * rf(0.15, 0.35))), t = R0() < lavaW ? 2 : 5; let okB = true;
        for (let c = 0; c < wd && okB; c++) { const d0 = Math.round(dep * Math.sin(Math.PI * (c + 0.5) / wd)); for (let r = 0; r <= d0 + 2; r++) if (g[(y + r) * W + x + c] !== 1) { okB = false; break; } }   // (solid all round under it: a real basin)
        if (!okB) continue;
        for (let c = 0; c < wd; c++) { const d0 = Math.round(dep * Math.sin(Math.PI * (c + 0.5) / wd)); for (let r = 0; r < d0; r++) { g[(y + r) * W + x + c] = t; } if (t === 5 && d0 > 1 && R0() < 0.05) coin(x + c + 0.5, y + d0 - 0.6, 0); } } }
    if (SEA) (() => { for (let y = SEA; y < H; y++) for (let x = 3; x < W - 3; x++) if (!g[y * W + x]) { g[y * W + x] = 5; gth[y * W + x] = TH.swamp; } })();
    // the start: clear round it, a good wide piece of ground
    for (let y = sy0 - 12; y < sy0; y++) for (let x = sx0 - 14; x < sx0 + 14; x++) if (g[y * W + x] && !(y >= start.y && y < start.y + start.h)) g[y * W + x] = 0;
    fill(start.x, start.y, start.w, start.h, 1, thAt(sx0, sy0));
    /* (v266) the old maps' fun structures, here and there across a world, each standing on wide ground with room above it: a jump staircase, a crate pyramid,
       a Jenga tower, an arch with coins under it, a row of ground springs with coins over it, pillars to hop along, a floating step run. Never by the start */
    { const NS = Math.round(W * H / 26000), clear = (x0, y0, x1, y1) => { if (x0 < 4 || x1 >= W - 4 || y0 < 4 || y1 >= H - 4) return false; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (g[y * W + x] !== 0) return false; return true; };
      const solidRow = (x0, x1, y) => { for (let x = x0; x <= x1; x++) if (g[y * W + x] !== 1) return false; return true; }, done = [];
      for (let n = 0, tries = 0; n < NS && tries < NS * 30; tries++) {
        const p = P[Math.floor(R0() * P.length)]; if (!p || p.w < 14 || p === start) continue;
        const kind = Math.floor(R0() * 7), wd = [26, 9, 5, 13, 16, 22, 24][kind], ht = [16, 8, 12, 8, 8, 9, 14][kind], x0 = p.x + 1 + Math.floor(R0() * Math.max(1, p.w - wd - 2)), y = p.y;
        if (x0 + wd > p.x + p.w - 1 || Math.abs(x0 - sx0) < 60 && Math.abs(y - sy0) < 30 || done.some(q => Math.abs(q[0] - x0) < 60 && Math.abs(q[1] - y) < 30)) continue;
        if (!solidRow(x0, x0 + wd, y) || !clear(x0 - 1, y - ht - 3, x0 + wd + 1, y - 1)) continue;
        const th = thAt(x0, y); done.push([x0, y]); n++;
        if (kind === 0) { for (let k = 0; k < 8; k++) { const sx = x0 + 1 + k * 3, sy = y - 2 - k * 2; fill(sx, sy, 2, 1, 1, th); coin(sx + 1, sy - 1.4, k === 7 ? 1 : 0); } }   // a jump staircase, up and up, a diamond on the top step
        else if (kind === 1) { const L = [3, 2, 1]; let r = 0; for (const c of L) { for (let i = 0; i < c; i++) props.push([0, x0 + 1.5 + (3 - c) * 0.5 * 1 + i * 1 + 0.5, y - r]); r++; } }   // a crate pyramid to knock down
        else if (kind === 2) { for (let r = 0; r < 5; r++) props.push([0, x0 + 2.5, y - r]); coin(x0 + 2.5, y - 6.5, 1); }   // a Jenga tower with a diamond on top
        else if (kind === 3) { fill(x0, y - 6, 2, 6, 1, th); fill(x0 + wd - 2, y - 6, 2, 6, 1, th); fill(x0, y - 7, wd, 1, 1, th); for (let i = 3; i < wd - 3; i++) coin(x0 + i + 0.5, y - 1.4, 0); for (let i = 1; i < wd - 1; i += 2) coin(x0 + i + 0.5, y - 8.4, 0); }   // an arch: coins under it and over it
        else if (kind === 4) { for (let i = 0; i < 4; i++) { fill(x0 + 1 + i * 4, y, 2, 1, 6, th); coin(x0 + 2 + i * 4, y - 6, i === 3 ? 1 : 0); } }   // a row of ground springs with coins high over each
        else if (kind === 5) { for (let i = 0; i < 5; i++) { const h = 2 + ((i * 3 + (x0 & 3)) % 4); fill(x0 + 1 + i * 4, y - h, 2, h, 1, th); coin(x0 + 2 + i * 4, y - h - 1.4, 0); } }   // pillars of different heights to hop along
        else { for (let k = 0; k < 6; k++) { const sx = x0 + 1 + k * 4, sy = y - 3 - Math.round(Math.sin(k * 1.1) * 3 + 3); fill(sx, sy, 2, 1, 1, th); coin(sx + 1, sy - 1.4, 0); } }   // a floating step run, up and down
      }
    }
    /* (v295) the start, different in every world: how wide it is, how its ground steps up and down, what stands on it (springs, a pond, a pile or a tower of crates, balls, a teeter-totter,
       floating steps, an arch, pillars, a sheet of ice, loose toys), its ledges of coins and the shape of the coins over the start all come from the world's own number. The plaza round the start
       itself stays level and bare (nothing may be left in its circle). Its own random numbers (PR), and five of the world's used up as the old playground did, so the rest of the world is exactly
       as it was. Water or lava the playground cuts into is banked with ground, never left open at the side */
    function playNew() {
      const PR = rng(sHash(s, 301)), pi = (a, b) => a + Math.floor(PR() * (b - a + 1)), th0 = thAt(sx0, sy0), L = sx0 - pi(30, 38), Rr = sx0 + pi(30, 38), n = Rr - L + 1, top = new Int16Array(n).fill(sy0);
      for (const sd of [-1, 1]) { let x = sx0 + sd * 11, y = sy0; for (;;) { if (sd < 0 ? x <= L + 2 : x >= Rr - 2) break; const len = pi(5, 10); if (PR() > 0.5) y = Math.max(sy0 - 3, Math.min(sy0 + 3, y + (PR() < 0.5 ? -1 : 1) * pi(1, 2))); for (let k = 0; k < len; k++) { const xx = x + sd * k; if (xx < L || xx > Rr) break; top[xx - L] = y; } x += sd * len; } }
      for (let x = L; x <= Rr; x++) { const t = top[x - L], e = Math.min(x - L, Rr - x), up = 8 + Math.round(9 * Math.min(1, e / 8)); for (let y = Math.max(1, t - up); y < t; y++) g[y * W + x] = 0; fill(x, t, 1, sy0 + 6 - t, 1, th0); }
      fill(L, top[0] - 3, 2, 3, 1, th0); fill(Rr - 1, top[n - 1] - 3, 2, 3, 1, th0);   // (a low wall at each end, so toys stay on it)
      const segs = []; for (let x = L + 2; x <= Rr - 2;) { if (Math.abs(x - sx0) < 11) { x++; continue; } let e = x; while (e + 1 <= Rr - 2 && top[e + 1 - L] === top[x - L] && Math.abs(e + 1 - sx0) >= 11) e++; segs.push({ x0: x, x1: e, y: top[x - L], len: e - x + 1 }); x = e + 1; }
      const deck = ['springs', 'pond', 'pile', 'tower', 'balls', 'see', 'steps', 'arch', 'pillars', 'ice', 'toys']; for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(PR() * (i + 1)), t = deck[i]; deck[i] = deck[j]; deck[j] = t; }
      const need = { springs: 5, pond: 6, pile: 5, tower: 4, balls: 5, see: 9, steps: 7, arch: 8, pillars: 7, ice: 6, toys: 4 };
      segs.sort((a, b) => b.len - a.len); { const i = deck.indexOf('see'); if (i > 0 && segs.length && segs[0].len >= need.see) { deck.splice(i, 1); deck.unshift('see'); } }   /* (a teeter-totter goes on the longest stretch whenever one is long enough) */
      const n0 = props.length;
      for (const q of segs) { const di = deck.findIndex(k => need[k] <= q.len); if (di < 0) { if (q.len >= 2) props.push([[0, 2, 7, 8][pi(0, 3)], q.x0 + 1 + 0.5, q.y]); continue; } const k = deck.splice(di, 1)[0], y = q.y, c = (q.x0 + q.x1) >> 1;
        if (k === 'springs') { fill(c - 1, y, 2, 1, 6, th0); for (let i = 0; i < 3; i++) coin(c + 0.5, y - 5 - i, i === 2 && PR() < 0.4 ? 1 : 0); if (q.len >= 9) { fill(c + 3, y, 1, 1, 6, th0); coin(c + 3.5, y - 6, 0); } }
        else if (k === 'pond') { const wd = Math.min(q.len - 2, pi(3, 6)); fill(c - (wd >> 1), y, wd, 1, 5, th0); }
        else if (k === 'pile') { for (let i = 0; i < 3; i++) props.push([0, c - 1 + i + 0.5, y]); props.push([0, c, y - 1]); props.push([0, c + 1, y - 1]); props.push([0, c + 0.5, y - 2]); }
        else if (k === 'tower') { const h = pi(3, 5); for (let r = 0; r < h; r++) props.push([0, c + 0.5, y - r]); coin(c + 0.5, y - h - 1.5, 1); }
        else if (k === 'balls') { const B = [7, 2, 3, 2, 7], m = Math.min(5, q.len - 2); for (let i = 0; i < m; i++) props.push([B[(i + pi(0, 4)) % 5], c - m * 0.7 + i * 1.4 + 0.5, y]); }
        else if (k === 'see') gad.see.push([c + 0.5, y - 1.6, 3.2, PR() < 0.5 ? 0.12 : -0.12]);
        else if (k === 'steps') { const dir = PR() < 0.5 ? 1 : -1, x0 = dir > 0 ? q.x0 + 1 : q.x1 - 2; for (let i = 0; i < 3 && (dir > 0 ? x0 + i * 3 + 1 <= q.x1 : x0 - i * 3 >= q.x0); i++) { const sx = x0 + dir * i * 3, sy = y - 3 - i * 2; fill(sx, sy, 2, 1, 1, th0); coin(sx + 1, sy - 1.4, i === 2 ? 1 : 0); } }
        else if (k === 'arch') { const a = c - 3, b = c + 3; fill(a, y - 4, 1, 4, 1, th0); fill(b, y - 4, 1, 4, 1, th0); fill(a, y - 5, b - a + 1, 1, 1, th0); for (let x = a + 1; x < b; x++) coin(x + 0.5, y - 1.4, 0); for (let x = a + 1; x < b; x += 2) coin(x + 0.5, y - 6.4, 0); }
        else if (k === 'pillars') { for (let i = 0; i < 3; i++) { const h = pi(1, 3), px = c - 3 + i * 3; fill(px, y - h, 1, h, 1, th0); coin(px + 0.5, y - h - 1.4, 0); } }
        else if (k === 'ice') { fill(q.x0 + 1, y, q.len - 2, 1, 3, th0); for (let x = q.x0 + 1; x < q.x1; x += 2) coin(x + 0.5, y - 1.4, 0); }
        else { const T = [0, 1, 8, 5, 2]; for (let i = 0; i < Math.min(3, q.len - 1); i++) props.push([T[pi(0, 4)], q.x0 + 1 + i * 1.3 + 0.5, y]); } }
      /* plenty to push about: loose toys on the open ground until there are a dozen or more */
      { const want = 13 + pi(0, 5), cand = []; for (let x = L + 3; x <= Rr - 3; x++) { const t = top[x - L]; if (Math.abs(x - sx0) >= 11 && g[t * W + x] === 1 && g[(t - 1) * W + x] === 0 && g[(t - 2) * W + x] === 0 && (top[x - 1 - L] === t || top[x + 1 - L] === t) && !gad.see.some(q => Math.abs(q[0] - x - 0.5) < 4.2 && Math.abs(q[1] - t) < 4)) cand.push(x); }
        for (let i = cand.length - 1; i > 0; i--) { const j = Math.floor(PR() * (i + 1)), t = cand[i]; cand[i] = cand[j]; cand[j] = t; }
        for (const x of cand) { if (props.length - n0 >= want) break; const t = top[x - L]; let near = false; for (let i = n0; i < props.length; i++) if (Math.abs(props[i][1] - x - 0.5) < 1.15 && Math.abs(props[i][2] - t) < 4) { near = true; break; } if (!near) props.push([[0, 0, 0, 2, 2, 7, 7, 8, 5][pi(0, 8)], x + 0.5, t]); } }   /* (small ones: side by side they never start inside each other, so the tidying leaves them be) */
      for (let i = 0, m = pi(2, 5); i < m; i++) { const w0 = pi(3, 6), x0 = pi(L + 4, Rr - 4 - w0), y0 = sy0 - pi(8, 13); if (Math.abs(x0 + w0 / 2 - sx0) < 9 && y0 > sy0 - 12) continue; let free = true; for (let x = x0 - 1; x <= x0 + w0 && free; x++) for (let y = y0 - 2; y <= y0 + 2; y++) if (g[y * W + x] !== 0) { free = false; break; } if (!free) continue;
        fill(x0, y0, w0, 1, 1, th0); for (let k = 0; k < w0; k++) coin(x0 + k + 0.5, y0 - 1.4, k === (w0 >> 1) && PR() < 0.5 ? 1 : 0); }
      { const v = pi(0, 2); for (let i = 0; i < 9; i++) { const t = i / 8; coin(sx0 - 4 + i + 0.5, v === 0 ? sy0 - 4 - Math.sin(Math.PI * t) * 3 : v === 1 ? sy0 - 5 - Math.sin(Math.PI * 2 * t) * 1.6 : sy0 - 4 - (i < 5 ? i : 8 - i) * 0.8, 0); } }
      /* water or lava beside or over the open air of the playground (a lake it cut into): its edge becomes ground, so it is held in again */
      for (let pass = 0; pass < 6; pass++) { let ch = false; for (let y = Math.max(1, sy0 - 22); y <= Math.min(H - 2, sy0 + 8); y++) for (let x = Math.max(1, L - 4); x <= Math.min(W - 2, Rr + 4); x++) { const v = g[y * W + x]; if ((v === 5 || v === 2 || v === 7) && (g[y * W + x - 1] === 0 || g[y * W + x + 1] === 0 || g[(y + 1) * W + x] === 0)) { g[y * W + x] = 1; gth[y * W + x] = th0; ch = true; } } if (!ch) break; }
      for (let i = 0; i < 5; i++) R0();   // (the old playground used five of the world's random numbers: the same number here, so everything made after it is as it was)
    }
    /* (v265) the start: a playground round it, whatever the world is like. Wide ground either side, toys to push and stack, springs, a teeter-totter, a puddle,
       little ledges with coins over it all: something fun to do from the first moment, outside the circle where nothing can be built */
    if (GEN >= 3) playNew(); else { const th0 = thAt(sx0, sy0), L = sx0 - 34, Rr = sx0 + 34;
      for (let y = sy0 - 16; y < sy0; y++) for (let x = L; x < Rr; x++) g[y * W + x] = 0;
      fill(L, sy0, Rr - L, 3, 1, th0); fill(L + 2, sy0 + 3, Rr - L - 4, 1, 1, th0);
      fill(L, sy0 - 3, 2, 3, 1, th0); fill(Rr - 2, sy0 - 3, 2, 3, 1, th0);   // (a low wall at each end, so toys stay on it)
      fill(sx0 - 22, sy0, 2, 1, 6, th0); fill(sx0 + 20, sy0, 2, 1, 6, th0);   // (ground springs)
      fill(sx0 - 30, sy0, 3, 1, 5, th0);   // (a little puddle)
      const PK = [[0, -27], [0, -26], [1, -25], [0, -24], [2, -16], [7, -14], [7, -13], [3, -11], [5, 11], [6, 13], [2, 15], [3, 17], [7, 26], [7, 27], [1, 29], [0, 30]];
      for (const q of PK) props.push([q[0], sx0 + q[1] + 0.5, sy0]);
      gad.see.push([sx0 + 23.5, sy0 - 1.6, 3.2, R0() < 0.5 ? 0.12 : -0.12]);
      for (const [x0, y0, w0] of [[sx0 - 20, sy0 - 7, 5], [sx0 + 9, sy0 - 9, 4], [sx0 - 6, sy0 - 13, 6], [sx0 + 24, sy0 - 11, 5]]) { fill(x0, y0, w0, 1, 1, th0); for (let i = 0; i < w0; i++) coin(x0 + i + 0.5, y0 - 1.4, i === (w0 >> 1) && R0() < 0.5 ? 1 : 0); }
      for (let i = 0; i < 9; i++) coin(sx0 - 4 + i + 0.5, sy0 - 4 - Math.sin(Math.PI * i / 8) * 3, 0);   // (an arc of coins over the start)
    }
    for (const [x, y] of seeC) {   // (v265) the teeter-totters: on flat ground, with room above them and nothing near the start
      if (Math.abs(x - sx0) < 40 && Math.abs(y - sy0) < 20) continue; let ok = true;
      for (let c = x - 4; c <= x + 4 && ok; c++) { if (g[y * W + c] !== 1) ok = false; for (let r = 1; r <= 5 && ok; r++) if (g[(y - r) * W + c]) ok = false; }
      if (ok && !gad.see.some(q => Math.abs(q[0] - x) < 12 && Math.abs(q[1] - y) < 6)) gad.see.push([x + 0.5, y - 1.6, 3.2, R0() < 0.5 ? 0.12 : -0.12]);
    }
    /* (v268) never a block on top of a ground spring: a spring with anything but air over it is plain ground instead */
    (() => { for (let y = 1; y < H; y++) for (let x = 0; x < W; x++) if (g[y * W + x] === 6 && g[(y - 1) * W + x] !== 0) g[y * W + x] = 1; })();
    for (const q of gad.see) for (let x = Math.floor(q[0] - q[2]); x <= Math.ceil(q[0] + q[2]); x++) for (let y = Math.floor(q[1]); y <= Math.floor(q[1]) + 3; y++) if (x >= 0 && x < W && y >= 0 && y < H && g[y * W + x] === 6) g[y * W + x] = 1;   /* (nor a teeter-totter's plank over one) */
    // the grid becomes rows of rectangles (what the game is made from)
    (() => { for (let y = 0; y < H; y++) { let a = 0, t = g[y * W], th = gth[y * W]; for (let x = 1; x <= W; x++) { const v = x < W ? g[y * W + x] : -1, vt = x < W ? gth[y * W + x] : -1; if (v !== t || (t && vt !== th)) { if (t) rects.push([a, y, x - a, 1, t, th, 0]); a = x; t = v; th = vt; } } } })();
    // flags, the finish, a route for the bots
    const cps = []; { const C = P.filter(p => p.w >= 5 && p.h <= 4 && p !== start), seen = []; for (let i = C.length - 1; i > 0; i--) { const j = Math.floor(R0() * (i + 1)); const t = C[i]; C[i] = C[j]; C[j] = t; }
      for (const p of C) { const x = p.x + (p.w >> 1), y = p.y; if (g[(y - 1) * W + x] !== 0 || g[(y - 2) * W + x] !== 0 || g[y * W + x] !== 1) continue; if (seen.some(q => ((q[0] - x) / 300) ** 2 + ((q[1] - y) / 160) ** 2 < 1)) continue;   /* (v265: checkpoints are rare in a world, about 4 times fewer) */ if (Math.abs(x - sx0) < 40 && Math.abs(y - sy0) < 20) continue; seen.push([x, y]); if (R0() < WD.flags) cps.push([x, y]); } }
    const flat = p => { for (let x = p.x; x < p.x + Math.min(p.w, 6); x++) { if (g[p.y * W + x] !== 1) return false; for (let r = 1; r <= 6; r++) if (g[(p.y - r) * W + x]) return false; } return true; };
    const far = P.filter(p => p.w >= 6 && p.h <= 6 && flat(p)).map(p => ({ p, d: Math.hypot(p.x - sx0, (p.y - sy0) * 1.6) })).filter(q => q.d > 700).sort((a, b) => hv(a.p.x, a.p.y, 12) - hv(b.p.x, b.p.y, 12));
    const finsP = []; for (const q of far) { if (finsP.length >= 4) break; if (finsP.some(o => Math.hypot(o.x - q.p.x, o.y - q.p.y) < 600)) continue; finsP.push(q.p); }
    for (let i = cps.length - 1; i >= 0; i--) if (finsP.some(f => Math.abs(cps[i][0] - (f.x + 3)) < 60 && Math.abs(cps[i][1] - f.y) < 35)) cps.splice(i, 1);   /* (v265: never a checkpoint by a finish spot) */
    if (!finsP.length) finsP.push(P[P.length - 1]);
    const fins = finsP.map(p => [p.x, p.y, Math.min(p.w, 6)]), fin = fins[0];
    rects.push([fin[0], fin[1], fin[2], 1, 4, gth[fin[1] * W + fin[0]] | 0, 0]);
    const path = []; { let p = finsP[0]; const L = []; while (p) { L.push(p); p = p.par; } L.reverse(); for (const q of L) path.push([q.x, q.y, q.w, 0]); }
    // the look of the background: big soft patches that follow the same noise
    const zones = []; for (let y = -45; y < H; y += 90) for (let x = -45; x < W; x += 90) { const j = q => Math.floor(hv(x, y, 20 + q) * 50); zones.push([x - j(1), y - j(2), x + 120 + j(3), y + 120 + j(4), thAt(x + 60, y + 60)]); }   // (overlapping and uneven, so one kind of place runs into the next with no straight line)
    const coinsOut = []; { const seen = new Set(); for (const q of coins) { const tx = Math.floor(q[0]), ty = Math.floor(q[1]); if (tx < 0 || tx >= W || ty < 0 || ty >= H) continue; const t = g[ty * W + tx]; if (t === 1 || t === 3 || t === 4 || t === 6) continue; const k = Math.round(q[0] * 2) * 100003 + Math.round(q[1] * 2); if (seen.has(k)) continue; seen.add(k); coinsOut.push([Math.round(q[0] * TS), Math.round(q[1] * TS), q[2]]); } coinsOut.sort((a, b) => a[0] - b[0]); }
    const DROP = OLD ? 60 : 110;   /* (v269: out of the bottom of a world you fall about five seconds through the dark before it ends) */
    const floorY = new Int16Array(W).fill(H + DROP);   // (well past the world's floor: no lava line shows under it)
    /* (v267) the world's own things are tidied before the map is made: none inside the ground, none inside another, and each one resting on ground, on water, on a
       teeter-totter or on a thing that is itself held up. Whatever does not fit is left out (the first one put somewhere stays). Before this about one thing in six
       started inside another or in mid-air, and burst apart or dropped as soon as somebody came near. */
    { const HALF = { 0: 18, 1: 36, 2: 16, 3: 34, 4: 14, 5: 18, 6: 18, 7: 9 }, RND = { 2: 1, 3: 1, 4: 1, 7: 1 };
      const tl = (px, py) => { const tx = Math.floor(px / TS), ty = Math.floor(py / TS); return tx < 0 || tx >= W || ty < 0 || ty >= H ? 0 : g[ty * W + tx]; }, sol = (px, py) => { const t = tl(px, py); return t === 1 || t === 3 || t === 4 || t === 6; };
      const B = props.map(q => { const h = HALF[q[0]] || 18; return { q, h, x: (q[1] + 0.5) * TS, y: q[2] * TS - h - 0.5, rd: !!RND[q[0]], keep: true, sup: false }; });
      for (const b of B) for (const [ox, oy] of [[0, 0], [-0.7, 0], [0.7, 0], [0, -0.7], [0, 0.7]]) if (sol(b.x + ox * b.h, b.y + oy * b.h)) { b.keep = false; break; }
      /* (v268) and never a thing on top of a spring: not over a ground spring (up to two blocks above it), not resting on a spring from the shop's kind */
      for (const b of B) { if (!b.keep) continue; for (const ox of [-0.8, 0, 0.8]) { const fx = b.x + ox * b.h, fy = b.y + b.h + 4; if (tl(fx, fy) === 6 || (tl(fx, fy) === 0 && tl(fx, fy + TS) === 6)) { b.keep = false; break; } } }
      const G = new Map(), key = (x, y) => Math.floor(x / 160) * 65536 + Math.floor(y / 160), near = b => { const o = []; for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const l = G.get(key(b.x + dx * 160, b.y + dy * 160)); if (l) for (const e of l) o.push(e); } return o; };
      for (const b of B) { if (!b.keep) continue;
        for (const o of near(b)) { const dx = Math.abs(o.x - b.x), dy = Math.abs(o.y - b.y), pen = b.rd && o.rd ? b.h + o.h - Math.hypot(dx, dy) : Math.min(b.h + o.h - dx, b.h + o.h - dy); if (pen > 3) { b.keep = false; break; } }
        if (b.keep) { const k = key(b.x, b.y); let l = G.get(k); if (!l) G.set(k, l = []); l.push(b); } }
      /* (v269) and nothing sitting on top of a spring that is itself on a teeter-totter (the plank counted as holding it up, so the rule below let it by) */
      if (!OLD) for (const b of B) { if (!b.keep) continue; for (const o of near(b)) { if (o === b || !o.keep || (o.q[0] !== 5 && o.q[0] !== 6) || o.y <= b.y) continue; if (Math.abs(o.x - b.x) < b.h + o.h - 3 && Math.abs((o.y - o.h) - (b.y + b.h)) < 10) { b.keep = false; const l = G.get(key(b.x, b.y)); if (l) { const i = l.indexOf(b); if (i >= 0) l.splice(i, 1); } break; } } }
      const planks = (gad.see || []).map(q => [q[0] * TS, q[1] * TS, q[2] * TS]);
      /* (v269) and nothing standing where a teeter-totter's plank swings (beside its stand, under an end): the plank pressed it into the ground on a device while the server left it be, and the two never agreed where it was */
      if (!OLD) for (const b of B) { if (!b.keep) continue; if (planks.some(q => Math.abs(b.x - q[0]) < q[2] + b.h * 0.8 && b.y - b.h < q[1] + 22 && b.y + b.h > q[1] + 14)) { b.keep = false; const l = G.get(key(b.x, b.y)); if (l) { const i = l.indexOf(b); if (i >= 0) l.splice(i, 1); } } }
      const low = B.filter(b => b.keep).sort((a, b) => b.y - a.y);   // (from the lowest up: what holds a thing up is looked at before the thing)
      for (const b of low) { const fy = b.y + b.h + 4;
        if (sol(b.x - b.h * 0.7, fy) || sol(b.x, fy) || sol(b.x + b.h * 0.7, fy) || tl(b.x, fy) === 5 || tl(b.x, b.y) === 5) b.sup = true;
        else if (planks.some(q => Math.abs(b.x - q[0]) < q[2] && b.y + b.h > q[1] - 44 && b.y + b.h < q[1] + 12)) b.sup = true;
        else for (const o of near(b)) { if (o === b || !o.sup || o.y <= b.y + 2 || o.q[0] === 5 || o.q[0] === 6) continue; const dx = Math.abs(o.x - b.x); if (b.rd && o.rd ? Math.hypot(dx, o.y - b.y) < b.h + o.h + 8 : (dx < b.h + o.h - 3 && Math.abs((o.y - o.h) - (b.y + b.h)) < 8)) { b.sup = true; break; } }
        if (!b.sup) { b.keep = false; const l = G.get(key(b.x, b.y)); if (l) { const i = l.indexOf(b); if (i >= 0) l.splice(i, 1); } } }
      const kept = B.filter(b => b.keep).map(b => b.q); props.length = 0; for (const q of kept) props.push(q); }
    const chainsOut = [];
    const map = { idx: full, name: nameOf(s), bg: '#0c0c16', TS, W, H, rects, path, zones, props, coins: coinsOut, gadgets: gad, decor, floorY, checkpoints: cps, shortcuts: [], ug: { list: [] }, cleaned: 0,
      start: [(sx0 + 0.5) * TS, sy0 * TS - R - 1], finish: fin, flag: [fin[0] + fin[2] / 2, fin[1]], fins, killY: (H + DROP) * TS, chains: chainsOut, world: WK };
    /* (v238) mini games: on flat open ground, a good way from the start and from every place the finish can be. Each level has its own set (none, some or all
       three: soccer, the blaster arena, target practice), always the same for that level, at its own spots. Nothing of the level stays inside one (coins, toys,
       little things), and nothing can be built there. A game never moves or stops a player: its edges are only drawn. */
    { let h = (idx * 2246822519 + 3266489917) >>> 0; const rnd = () => { h = (h * 1664525 + 1013904223) >>> 0; return h / 4294967296; };
      const want = ['soc', 'sht', 'tgt', 'gem', 'tag']; for (let i = want.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = want[i]; want[i] = want[j]; want[j] = t; }   // (v240: the kinds in this level's own order)
      /* (v243) four layouts for every level, like the finish's four spots: one with no games at all, the others with 1 to 4 (1 or 2 most of the time, 3 or 4 rarely),
         each at its own places. A world plays one of them (a public world draws one each round; a private game picks one, or Random) */
      const SZ = { soc: [35, 43, 10, 11], sht: [22, 30, 13, 14], tgt: [18, 26, 9, 10], gem: [22, 30, 9, 10], tag: [30, 38, 11, 12] }, NSET = 4, gsets = [], none = Math.floor(rnd() * NSET);
      const dim = want.map(k => { const z = SZ[k]; let aw = z[0] + Math.floor(rnd() * (z[1] - z[0] + 1)); if (k === 'soc' && !(aw & 1)) aw++; return [aw, z[2] + Math.floor(rnd() * (z[3] - z[2] + 1))]; }), cands = want.map(() => []);   // (a soccer field is always an odd number of blocks wide: its ball sits right in the middle)
      { const g8 = new Uint8Array(W * H); for (const r of rects) for (let yy = Math.max(0, r[1]); yy < Math.min(H, r[1] + r[3]); yy++) g8.fill(r[4], yy * W + Math.max(0, r[0]), yy * W + Math.min(W, r[0] + r[2]));
        const air = new Uint16Array(W * H);   // (air: how many open blocks are right above each block)
        (() => { for (let y = 1; y < H; y++) { const o = y * W, u = o - W; for (let x = 0; x < W; x++) air[o + x] = g8[u + x] === 0 ? Math.min(60000, air[u + x] + 1) : 0; } })();   // (row by row: quick)
        const st = [map.start[0] / TS, map.start[1] / TS], fz = (fins || []).concat([fin]).filter(Boolean).map(f => [f[0] + (f[2] || 2) / 2, f[1]]);
        const nK = want.length, run = new Int32Array(nK);   // (one pass over the level for all of them: flat solid ground with open air above (the arena, its billboard and a block more), a good way from the start and the finishes)
        (() => { for (let fy = 5; fy < H - 1; fy++) { run.fill(0); let rz = true; const o = fy * W; for (let x = 1; x < W - 1; x++) {
          const t = g8[o + x], ok = t === 1 || t === 3, a = air[o + x];
          if (!ok) { if (!rz) { run.fill(0); rz = true; } continue; } rz = false;   /* (v263: not ground: every run is 0, the same as below, without the sums: big maps are made much quicker) */
          for (let q = 0; q < nK; q++) { const aw = dim[q][0], ah = dim[q][1]; run[q] = ok && a >= ah + 4 && fy > ah + 7 ? run[q] + 1 : 0;
            if (run[q] < aw + 2 || x % 3) continue; const x0 = x - aw;
            const cx = x0 + aw / 2, cy = fy - ah / 2, dS = 60 + aw / 2, dF = 45 + aw / 2; if ((cx - st[0]) ** 2 + (cy - st[1]) ** 2 < dS * dS) continue; let nf = false; for (let f = 0; f < fz.length && !nf; f++) nf = (cx - fz[f][0]) ** 2 + (cy - fz[f][1]) ** 2 < dF * dF; if (nf) continue;
            cands[q].push(x0 * 4096 + fy); } } } })(); }
      const inR = (x, y, a) => x >= a[0] && x < a[2] && y >= a[1] && y < a[3];
      const clash = a => (gad.doors || []).some(d => d[0] < a[2] && d[0] + d[2] > a[0] && d[1] < a[3] && d[1] + d[3] > a[1]) || (gad.plates || []).some(q => inR(q[0], q[1], a) || inR(q[0] + q[2], q[1], a)) ||
        (gad.btns || []).some(q => inR(q[0], q[1], a)) || (gad.see || []).some(q => inR(q[0], q[1], [a[0] - q[2], a[1] - 2, a[2] + q[2], a[3] + 2])) || cps.some(q => inR(q[0], q[1], a)) ||
        (chainsOut || []).some(c => c.some(e => inR(e[0], e[1], [a[0] - 1, a[1] - 1, a[2] + 1, a[3] + 1]) || inR(e[0] + (e[2] || 0), e[1], a)));
      for (let set = 0; set < NSET; set++) {
        rnd(); const howMany = want.length, order = want.slice(), games = []; void none;   // (v249: every layout places every kind it has room for, in its own order. How many of them a world plays is its own setting: the first ones of that order)
        for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }   // (each layout its own kinds, never the same kind twice)
        for (let n = 0; n < order.length && games.length < howMany; n++) {   // (in order, until the layout has its number: a kind with no room here lets the next one try)
          const q = want.indexOf(order[n]), k = want[q], aw = dim[q][0], ah = dim[q][1], cand = cands[q];
          let got = null; for (let t = 0; t < 80 && cand.length && !got; t++) { const cc = cand[Math.floor(rnd() * cand.length)], c = [Math.floor(cc / 4096), cc % 4096], a = [c[0] - 1, c[1] - ah - 5, c[0] + aw + 1, c[1]];
            if (games.some(o => c[0] < o.x1 + 14 && c[0] + aw > o.x0 - 14 && c[1] - ah - 4 < o.y1 + 10 && c[1] > o.y0 - 14)) continue; if (!clash(a)) got = c; }   // (well apart from each other)
          if (!got) continue;
          const g = { k, r: games.length, x0: got[0], x1: got[0] + aw, y0: got[1] - ah, y1: got[1], seed: (idx * 977 + set * 53 + games.length * 131 + 7) >>> 0 };
          if (k === 'soc') g.bx = g.x0 + ((g.x1 - g.x0) >> 1);   // (the ball's spot: the middle block)
          games.push(g);
        }
        gsets.push(games.sort((a, b) => a.x0 - b.x0));
      }
      const all = [].concat(...gsets);
      if (all.length) {   // nothing of the level's own stays where a game of any layout can be (the soccer ball comes with its field, in the world)
        const inG = (x, y) => all.some(g => x >= g.x0 - 1 && x < g.x1 + 1 && y >= g.y0 - 2 && y < g.y1 + 0.5);
        map.props = (map.props || []).filter(p => !inG(p[1] + 0.5, p[2] - 0.5));   // (the coins stay where they were: saved games count them in order)
        map.decor = (map.decor || []).filter(q => q[0] !== 0 || !inG(q[1], q[2]));
      }
      map.gsets = gsets; map.games = gsets[0]; }

    /* (v298) stepping stones in the open air: a world's big empty stretches get fields of small platforms, here thick and there thin (a slow noise of their own), each with clear air all
       round it (3 blocks beside, 6 above, 3 below), one in five with a coin. Never near the start, a finish, a checkpoint or a mini game, and nothing that was there is moved or taken away: only added,
       with random numbers of their own. Maps saved before keep the world without them (OLD3) */
    /* (v299) the open air filled in the world's own way: the same kinds of ground the world is grown from (single blocks, short and long slabs, pillars, floating islands), hung off the
       ground that is already there a jump away, towards wherever there is a big empty stretch, until none is left (but for the wide open places a slow noise keeps, and thick here, thin
       there). Each has what the world's own pieces have: coins, a toy, a puddle, a ground spring, a teeter-totter. Nothing that was there is moved or taken away, nothing goes in water,
       by the start, a finish, a checkpoint or a mini game. Its own random numbers (AR). Maps saved before keep their world (OLD3: none of it, OLD4: v298's rows) */
    /* (v300) v299's fill felt crowded everywhere. From here on (ROOMY) every part of a world has its own mix, and every world its own: how much room the growth leaves (from packed, a
       jump between everything, through most places with room to breathe, to airy stretches with long falls between trails of ground, and wide open sky now and then) comes from two
       noises, a big one and a smaller one, plus the world's own lean; what it grows (small blocks and slabs, or big islands) from another; how wet it is (puddles, and pools across an
       island's top) from another. Most places are blends; the ends show up too. A step up or down is never further across than a jump allows; only now and then a piece on its own,
       out of reach until you build to it. OLD5: v299's as it was */
    /* (v301) v300 was still far too full: nowhere left to fall to your death. From here on (TRAIL) the open air is not filled, it is crossed: trails of ground a jump apart leave the
       edges of the world's own ledges and wander out across the open air (level, climbing or dropping, now and then a rest on a bigger island) until they reach other ground, or just
       end. Between them the air stays open, with long and deadly falls. How close the trails run (from crisscrossed to one far across a wide sky) comes from the same noises and the
       world's own lean as v300's room; a gap now and then is too wide to jump (build across, or use a boost); a few islands float on their own far out. OLD6: v300's as it was */
    if (GEN >= 5) { const ROOMY = GEN >= 6, TRAIL = GEN >= 7, AR = rng(sHash(s, TRAIL ? 309 : ROOMY ? 306 : 305)),
      wq = k => (sHash(s, 307 + k) % 1000) / 1000, wDen = (wq(0) - 0.5) * 0.2, wOpen = 0.07 + 0.2 * wq(1) * wq(1), wShape = (wq(2) - 0.5) * 0.3, wWet = (wq(3) - 0.5) * 0.24,   /* (the world's own lean: packed or airy, how much open sky, small pieces or islands, wet or dry) */
      roomAt = (tx, ty) => { const D = 0.6 * vn(tx, ty, 340, 131) + 0.4 * vn(tx, ty, 95, 121) + wDen, t = Math.max(0, Math.min(1, (0.77 - D) / 0.48)), vx = Math.round(4 + 18 * Math.pow(t, 1.4)); return [vx, Math.round(3 + vx * 0.45)]; },
      shapeAt = (tx, ty) => Math.pow(2, (0.5 - vn(tx, ty, 210, 141) - wShape) * 2.5), wetAt = (tx, ty) => vn(tx, ty, 230, 151) + wWet, ai = (a, b) => a + Math.floor(AR() * (b - a + 1)), gamesAll = [].concat(...(map.gsets || [])), NEWP = [], addC = [], SEE = map.gadgets.see || (map.gadgets.see = []);
      const occ = new Uint8Array(W * H), mark = (x0, y0, x1, y1) => { for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) occ[y * W + x] = 1; };   /* (occ: where the world's own coins, toys and teeter-totters are: nothing goes there) */
      for (const c of map.coins) { const tx = Math.floor(c[0] / TS), ty = Math.floor(c[1] / TS); mark(tx - 1, ty - 1, tx + 1, ty + 1); }
      for (const p of (map.props || [])) { const tx = Math.floor(p[1]), ty = Math.floor(p[2]); mark(tx - 2, ty - 3, tx + 2, ty + 1); }
      for (const q of SEE) mark(Math.floor(q[0] - q[2]) - 1, Math.floor(q[1]) - 4, Math.ceil(q[0] + q[2]) + 1, Math.floor(q[1]) + 2);
      const Z = [[sx0 - 42, sy0 - 20, sx0 + 42, sy0 + 12]]; for (const f of fins) Z.push([f[0] - 16, f[1] - 18, f[0] + 22, f[1] + 18]); for (const c of cps) Z.push([c[0] - 6, c[1] - 8, c[0] + 6, c[1] + 8]); for (const q of gamesAll) Z.push([q.x0 - 8, q.y0 - 12, q.x1 + 8, q.y1 + 6]);
      const inZ = (x0, y0, x1, y1) => Z.some(z => x0 <= z[2] && x1 >= z[0] && y0 <= z[3] && y1 >= z[1]);
      const clr = (q, x0, y0, x1, y1) => { if (x0 < 6 || x1 > W - 7 || y0 < 8 || y1 > H - 8) return false; for (let y = y0; y <= y1; y++) for (let x = x0, i = y * W + x0; x <= x1; x++, i++) if (q[i] !== 0) return false; return true; };
      /* (room: open air one block beside it, 6 over it to stand and jump, 6 under it so what is below keeps its headroom) */
      const fits = (x, y, w, h) => clr(g, x - 1, y - 6, x + w, y + h + 6) &&   /* (one more under it: a thin piece with a puddle is made two thick) */ clr(occ, x, y - 2, x + w - 1, y + h) && !inZ(x - 1, y - 6, x + w, y + h + 1);
      const empty = (tx, ty, vx, vy) => { const x0 = Math.max(3, tx - vx), x1 = Math.min(W - 4, tx + vx), y0 = Math.max(2, ty - vy), y1 = Math.min(H - 2, ty + vy); for (let y = y0; y <= y1; y++) for (let x = x0, i = y * W + x0; x <= x1; x += 2, i += 2) if (g[i] !== 0) return false; return true; };
      /* (ROOMY looks at far bigger stretches: a coarse copy of the world, one cell for 4 by 4 blocks, 1 where any of them is not air) */
      const CW = Math.ceil(W / 4), CH = Math.ceil(H / 4), cg = ROOMY ? new Uint8Array(CW * CH) : null, cgMark = (x0, y0, x1, y1) => { for (let cy = y0 >> 2; cy <= (y1 >> 2); cy++) for (let cx = x0 >> 2; cx <= (x1 >> 2); cx++) cg[cy * CW + cx] = 1; };
      if (ROOMY) for (let y = 0; y < H; y++) for (let x = 0, i = y * W; x < W; x++, i++) if (g[i] !== 0) cg[(y >> 2) * CW + (x >> 2)] = 1;
      const emptyC = (tx, ty, vx, vy) => { const x0 = Math.max(0, (tx - vx) >> 2), x1 = Math.min(CW - 1, (tx + vx) >> 2), y0 = Math.max(0, (ty - vy) >> 2), y1 = Math.min(CH - 1, (ty + vy) >> 2); for (let y = y0; y <= y1; y++) for (let x = x0, i = y * CW + x0; x <= x1; x++, i++) if (cg[i]) return false; return true; };
      const shapeN = (ex) => { const u = ex ? Math.pow(AR(), ex) : AR();   /* (ex: over 1 leans to small blocks and slabs, under 1 to islands) */ if (u < 0.12) return [ai(1, 2), ai(1, 2), 'block']; if (u < 0.42) return [ai(3, 6), 1, 'slab']; if (u < 0.7) return [ai(7, 14), AR() < 0.7 ? 1 : 2, 'slab']; if (u < 0.8) return [ai(15, 30), ai(1, 3), 'slab'];
        if (u < 0.86) return [ai(1, 2), ai(3, 9), 'pillar']; if (u < 0.96) return [ai(10, 26), ai(4, 10), 'island']; return [ai(30, 60), ai(6, 16), 'island']; };
      const dress = (p) => { const th = thAt(p.x + (p.w >> 1), p.y), look = THEMES[th] ? THEMES[th].id : 'meadow', icy = look === 'snow' || look === 'icecave', kd = kindAt(p.x, p.y), top = c => { const t = g[p.y * W + c]; return t === 1 || t === 3; }; p.hh = p.h;
        if (p.k === 'island') { let L = p.x, Rr = p.x + p.w; for (let r = 0; r < p.h; r++) { if (Rr - L < 2) break; fill(L, p.y + r, Rr - L, 1, 1, th); if (r > 0) { L += ai(0, 2); Rr -= ai(0, 2); } } }
        else fill(p.x, p.y, p.w, p.h, icy && AR() < 0.6 ? 3 : 1, th);
        const wet = ROOMY ? wetAt(p.x, p.y) : 0.5, wm = !ROOMY ? 1 : wet > 0.63 ? 4.5 : wet > 0.55 ? 2 : wet < 0.34 ? 0.2 : 1;   /* (ROOMY: wet places have many more puddles, and pools across an island's top) */
        if (p.w >= 5 && AR() < (kd === 'lava' || kd === 'ocean' ? 0.2 : 0.1) * wm) {   /* (a puddle sunk into its top, the ground two thick under it and two wide either side: it always sits in something) */
          const lw = Math.min(p.w - 4, ROOMY && wet > 0.6 && p.k === 'island' ? p.w - 4 - ai(0, 3) : p.w >= 12 ? ai(2, 6) : ai(1, 3)), lx = p.x + 2 + ai(0, p.w - 4 - lw), t = kd === 'lava' ? (AR() < 0.75 ? 2 : 5) : kd === 'ocean' ? (AR() < 0.8 ? 5 : 2) : kd === 'frost' ? (AR() < 0.6 ? 3 : 5) : (AR() < 0.5 ? 2 : 5);
          if (p.h < 2) { fill(p.x, p.y + 1, p.w, 1, 1, th); p.hh = 2; } fill(lx, p.y, lw, 1, t, th); }
        if (p.w >= 4 && AR() < 0.06) { const bx = p.x + ai(1, p.w - 3); if (top(bx) && top(bx + 1)) fill(bx, p.y, 2, 1, 6, th); }
        let seeX = -99; if (p.w >= 11 && p.k !== 'island' && AR() < 0.05) { const cx = p.x + ai(5, p.w - 6); let ok = true; for (let c = cx - 4; c <= cx + 4; c++) if (g[p.y * W + c] !== 1) ok = false;
          if (ok && !SEE.some(q => Math.abs(q[0] - cx) < 12 && Math.abs(q[1] - p.y) < 6)) { SEE.push([cx + 0.5, p.y - 1.6, 3.2, AR() < 0.5 ? 0.12 : -0.12]); seeX = cx; } }
        if (p.w >= 3 && AR() < 0.15) { const n = Math.min(5, p.w - 1), yc = p.y - 1.4 - (AR() < 0.3 ? 2 : 0); for (let i = 0; i < n; i++) if (AR() < 0.8) addC.push([Math.round((p.x + 0.5 + i * (p.w - 1) / Math.max(1, n - 1)) * TS), Math.round(yc * TS), AR() < 0.03 ? 1 : 0]); }
        else if (p.w < 3 && AR() < 0.2) addC.push([Math.round((p.x + p.w / 2) * TS), Math.round((p.y - 1.6) * TS), AR() < 0.06 ? 1 : 0]);
        if (p.w >= 4 && AR() < (kd === 'dense' ? 0.1 : kd === 'open' ? 0.04 : 0.06)) { const n = AR() < 0.3 ? ai(2, 3) : 1, used = [];   /* (a toy or a few, each wholly on plain ground, apart from each other and from a teeter-totter) */
          for (let i = 0; i < n; i++) { const c = p.x + ai(0, p.w - 2), kind = [0, 0, 2, 2, 7, 7, 3, 5, 4][Math.floor(AR() * 9)], off = 0.25 + AR() * 0.5; if (!top(c) || !top(c + 1) || Math.abs(c - seeX) < 7 || used.some(u => Math.abs(u - c) < 3)) continue; used.push(c); map.props.push([kind, c + off, p.y]); } } };
      if (TRAIL) {
        /* (where a trail can start: the end of a ledge of the world's own ground, open air beyond it) */
        const EDG = []; (() => { for (let y = 12; y < H - 14; y++) for (let x = 10; x < W - 10; x++) { const i = y * W + x, t = g[i]; if (!(t === 1 || t === 3) || g[i - W] !== 0 || g[i - 2 * W] !== 0) continue; if (g[i - 1] === 0 && g[i - 1 - W] === 0) EDG.push(x, y, -1); if (g[i + 1] === 0 && g[i + 1 - W] === 0) EDG.push(x, y, 1); } })();
        const NE = EDG.length / 3, ord = new Int32Array(NE); for (let i = 0; i < NE; i++) ord[i] = i; for (let i = NE - 1; i > 0; i--) { const j = Math.floor(AR() * (i + 1)), t = ord[i]; ord[i] = ord[j]; ord[j] = t; }
        const spaceAt = (tx, ty) => { const D = 0.6 * vn(tx, ty, 340, 131) + 0.4 * vn(tx, ty, 95, 121) + wDen, t = Math.max(0, Math.min(1, (0.77 - D) / 0.48)); return Math.round(30 + 120 * Math.pow(t, 1.3)); };   /* (how far apart trails run here: 30 to 150 blocks) */
        const topNear = (x0, x1, y0, y1) => { for (let y = Math.max(1, y0); y <= Math.min(H - 2, y1); y++) for (let x = Math.max(1, x0); x <= Math.min(W - 2, x1); x++) { const t = g[y * W + x]; if ((t === 1 || t === 3) && g[(y - 1) * W + x] === 0 && g[(y - 2) * W + x] === 0) return true; } return false; };
        const shapeT = (ex) => { const u = Math.pow(AR(), ex); if (u < 0.12) return [ai(1, 2), 1, 'block']; if (u < 0.62) return [ai(3, 7), 1, 'slab']; if (u < 0.84) return [ai(8, 14), AR() < 0.7 ? 1 : 2, 'slab']; if (u < 0.88) return [ai(1, 2), ai(3, 6), 'pillar']; if (u < 0.98) return [ai(9, 18), ai(3, 6), 'island']; return [ai(20, 34), ai(5, 9), 'island']; };
        /* (two kinds of trail) a safe path: wide ledges, short easy jumps, gentle slopes; most near the start, fewer further out, and they do not go everywhere. A risky trail: small
           ledges and single blocks, every jump close to the most you can make (HARD, by how far up or down: a jump is about 5 blocks high and 6 across on the level, more going down),
           out into the dead air; it often ends at a treasure island one more hard jump on, or just ends. Risky trails also leave the safe paths: the safe way goes on, the bold one
           goes somewhere better */
        const HARD = dy => dy <= -4 ? ai(2, 3) : dy <= -2 ? ai(3, 4) : dy <= 1 ? ai(4, 5) : dy <= 4 ? ai(5, 6) : ai(6, 7);   /* (blocks of air between: the ball goes about 6.4 across on the level, 4.7 going up 4, 7.6 going down 5; these leave under a block to spare) */
        const EASY = dy => dy <= -2 ? ai(1, 2) : dy <= 1 ? ai(2, 3) : ai(2, 4);
        const shapeS = () => { const u = AR(); if (u < 0.75) return [ai(5, 12), AR() < 0.6 ? 1 : 2, 'slab']; if (u < 0.92) return [ai(10, 20), ai(3, 6), 'island']; return [ai(13, 22), 1, 'slab']; };
        const shapeR = (ex) => { const u = Math.pow(AR(), ex); if (u < 0.3) return [ai(1, 2), 1, 'block']; if (u < 0.8) return [ai(2, 5), 1, 'slab']; if (u < 0.93) return [ai(6, 9), 1, 'slab']; return [1, ai(3, 6), 'pillar']; };
        const treasure = q => { const n = Math.min(7, q.w - 2); for (let i = 0; i < n; i++) addC.push([Math.round((q.x + 1.5 + i * (q.w - 3) / Math.max(1, n - 1)) * TS), Math.round((q.y - 1.4) * TS), i % 3 === 1 || AR() < 0.2 ? 1 : 0]); };
        const put = q => { dress(q); pgAdd(q); NEWP.push(q); cgMark(q.x, q.y, q.x + q.w - 1, q.y + q.hh - 1); };
        const BR = []; let trails = 0, safeN = 0, arrived = 0, wide = 0, treas = 0;
        const walk = (ex, ey, d, safe, L) => { let cx0 = ex, cx1 = ex, cy = ey, sl = safe ? (AR() - 0.5) * 0.4 : (AR() - 0.45) * 0.9, reached = false; const ex2 = shapeAt(ex, ey), out = [];
          for (let st = 0; st < L; st++) { let q = null;
            for (let tr = 0; tr < 6 && !q; tr++) { const [w, h, kk] = safe ? shapeS() : shapeR(ex2), far = !safe && st > 1 && AR() < 0.03, want = Math.round(sl * (safe ? 5 : 7) + (AR() - 0.5) * (safe ? 2 : 4)), dy = Math.max(safe ? -2 : -4, Math.min(safe ? 4 : 8, far ? Math.max(0, want) : want));
              const gap = far ? ai(9, 12) : safe ? EASY(dy) : HARD(dy), x = d > 0 ? cx1 + 1 + gap : cx0 - gap - w, y = cy + dy;   /* (far: one you cannot jump: build across, or boost) */
              if (fits(x, y, w, h)) { q = { x, y, w, h, k: kk, d: st, par: out.length ? out[out.length - 1] : null, safe }; if (far) wide++; } }
            if (!q) { reached = topNear(d > 0 ? cx1 + 1 : cx0 - 7, d > 0 ? cx1 + 7 : cx0 - 1, cy - 4, cy + 8); if (reached) arrived++; break; }   /* (no room for the next step: it has reached other ground, or it ends here) */
            put(q); out.push(q); cx0 = q.x; cx1 = q.x + q.w - 1; cy = q.y; sl = Math.max(safe ? -0.3 : -0.6, Math.min(safe ? 0.4 : 0.9, sl + (AR() - 0.5) * (safe ? 0.2 : 0.45))); }
          if (!safe && !reached && out.length >= 3 && AR() < 0.55) { const last = out[out.length - 1], w = ai(6, 13), h = ai(3, 5), dy = ai(-2, 1);
            for (let tr = 0; tr < 4; tr++) { const gap = HARD(dy), x = d > 0 ? last.x + last.w + gap : last.x - gap - w, y = last.y + dy; if (fits(x, y, w, h)) { const q = { x, y, w, h, k: 'island', d: 998, par: last }; put(q); treasure(q); treas++; break; } } }
          return out; };
        for (let k = 0; k < NE; k++) { const e = ord[k] * 3, ex = EDG[e], ey = EDG[e + 1], d = EDG[e + 2]; if (g[ey * W + ex + d] !== 0) continue;
          if (vn(ex, ey, 190, 120) < wOpen) continue;   /* (wide open sky, here and there) */
          const S = spaceAt(ex, ey); if (!emptyC(ex + d * ((S >> 1) + 4), ey + (S >> 3), S >> 1, S >> 2) || AR() < 0.25) continue;   /* (no other ground, trails included, in a stretch of the open air ahead about as wide as trails run apart here) */
          const safe = AR() < 0.2 + 0.5 * Math.exp(-Math.hypot(ex - sx0, (ey - sy0) * 1.5) / 260); trails++; if (safe) safeN++;   /* (safe paths mostly round the start) */
          const out = walk(ex, ey, d, safe, safe ? ai(20, 80) : ai(6, 30)); if (safe) for (const q of out) if (q.w >= 5 && AR() < 0.12) BR.push(q); }
        for (const q of BR) { const d = AR() < 0.5 ? -1 : 1, ex = d > 0 ? q.x + q.w - 1 : q.x; if (!emptyC(ex + d * 16, q.y + 4, 12, 8)) continue; trails++; walk(ex, q.y, d, false, ai(5, 22)); }
        /* (now and then an island on its own, far out in the open air: build to it) */
        let lone = 0; for (let it = 0, cap = Math.round(W * H / 45000); it < 40000 && lone < cap; it++) { const tx = 20 + Math.floor(AR() * (W - 40)), ty = 30 + Math.floor(AR() * (H - 60)); if (g[ty * W + tx] || !emptyC(tx, ty, 30, 18) || vn(tx, ty, 190, 120) < wOpen) continue;
          const q = { x: tx - ai(4, 11), y: ty, w: ai(9, 22), h: ai(3, 7), k: 'island', d: 999, par: null }; if (!fits(q.x, q.y, q.w, q.h)) continue; put(q); lone++;
          if (AR() < 0.6) treasure(q); }
        if (typeof process !== 'undefined' && process.env.SCDBG) console.log('trails', trails, 'safe', safeN, 'reached ground', arrived, 'too wide', wide, 'treasure', treas, 'lone', lone); }
      else for (let it = 0, n = 0; it < 600000 && n < 30000; it++) {
        const tx = 8 + Math.floor(AR() * (W - 16)), ty = 16 + Math.floor(AR() * (H - 32)); if (g[ty * W + tx]) continue;
        if (vn(tx, ty, 190, 120) < (ROOMY ? wOpen : 0.27)) continue;   /* (wide open places, here and there: ROOMY, as many as the world's own lean says) */
        const d = ROOMY ? 0 : vn(tx, ty, 80, 121), tier = d > 0.64 ? 0 : d > 0.5 ? 1 : d > 0.36 ? 2 : 3, [vx, vy] = ROOMY ? roomAt(tx, ty) : [[5, 7, 10, 14][tier], [3, 5, 7, 9][tier]]; if (!(ROOMY && vx >= 10 ? emptyC(tx, ty, vx, vy) : empty(tx, ty, vx, vy))) continue;   /* (thick here, thin there) */
        const [w, h, k] = shapeN(ROOMY ? shapeAt(tx, ty) : 0), p = nearest(tx, ty); let q = null;
        if (p) { const cxp = p.x + p.w / 2, s0 = Math.abs(tx - cxp) < 3 ? (AR() < 0.5 ? -1 : 1) : Math.sign(tx - cxp), want = ty - p.y;   /* (a jump from the nearest ground, on the side of the spot; no room there: another gap and height, then its other side) */
          for (let tr = 0; tr < 4 && !q; tr++) { const side = tr < 2 ? s0 : -s0; let gap = ROOMY ? 0 : ai(1, 4); const dy = Math.abs(want) < 2 ? ai(-1, 1) : Math.sign(want) * ai(Math.abs(want) > 8 ? 2 : 1, 4); if (ROOMY) gap = Math.abs(dy) >= 3 ? ai(1, 3) : Math.abs(dy) === 2 ? ai(2, 4) : ai(2, 5);   /* (the higher the step, the nearer: always a jump you can make, both ways) */ const x = side > 0 ? p.x + p.w + gap : p.x - gap - w, y = p.y + dy;
            if (fits(x, y, w, h)) q = { x, y, w, h, k, d: p.d + 1, par: p }; } }
        if (!q && (!ROOMY || AR() < 0.3)) { const w2 = Math.min(w, 2 * vx - 1), h2 = Math.min(h, vy), x = tx - (w2 >> 1); if (fits(x, ty, w2, h2)) q = { x, y: ty, w: w2, h: h2, k, d: 999, par: null }; }   /* (no room beside the nearest ground: right there in the empty stretch, then) */
        if (!q) continue; dress(q); pgAdd(q); NEWP.push(q); n++; if (ROOMY) cgMark(q.x, q.y, q.x + q.w - 1, q.y + q.hh - 1); }
      for (const p of NEWP) for (let y = p.y; y < p.y + p.hh; y++) { let a = p.x, t = g[y * W + a], th = gth[y * W + a]; for (let x = p.x + 1; x <= p.x + p.w; x++) { const v = x < p.x + p.w ? g[y * W + x] : -1, vt = x < p.x + p.w ? gth[y * W + x] : -1; if (v !== t || (t && vt !== th)) { if (t) rects.push([a, y, x - a, 1, t, th, 0]); a = x; t = v; th = vt; } } }
      if (addC.length) { for (const q of addC) map.coins.push(q); map.coins.sort((a, b) => a[0] - b[0]); }
      if (typeof process !== 'undefined' && process.env.SCDBG) console.log('filled in', NEWP.length, 'on their own', NEWP.filter(q => !q.par).length, 'coins', addC.length); }
    if (GEN === 4) { const AR = rng(sHash(s, 303)), LW = 10, LH = 4, gamesAll = [].concat(...(map.gsets || [])), add = [], g0 = g.slice();   /* (g0: the world as it was before this pass) */
      const busyIn = (q, x0, y0, x1, y1) => { if (x0 < 5 || x1 >= W - 5 || y0 < 6 || y1 >= H - 6) return true; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (q[y * W + x] !== 0) return true; return false; };
      /* (clear of the world's own ground by 3 blocks beside, 6 above and 3 below; of each other only enough to jump: nothing over one for 6 blocks, none nearer than 2 blocks beside it, so the next one up is a jump away) */
      /* (occ: where the world's own coins, toys and teeter-totters are, with a little room round each: no stone goes there, so none is ever buried in one) */
      const occ = new Uint8Array(W * H), mark = (x0, y0, x1, y1) => { for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) occ[y * W + x] = 1; };
      for (const c of map.coins) { const tx = Math.floor(c[0] / TS), ty = Math.floor(c[1] / TS); mark(tx - 1, ty - 1, tx + 1, ty + 1); }
      for (const p of (map.props || [])) { const tx = Math.floor(p[1]), ty = Math.floor(p[2]); mark(tx - 2, ty - 3, tx + 2, ty + 1); }
      for (const q of ((map.gadgets || {}).see || [])) mark(Math.floor(q[0] - q[2]) - 1, Math.floor(q[1]) - 4, Math.ceil(q[0] + q[2]) + 1, Math.floor(q[1]) + 2);
      const busy = (x, y, w) => busyIn(occ, x, y, x + w - 1, y) || busyIn(g0, x - 3, y - 6, x + w + 2, y + 3) || busyIn(g, x - 1, y - 6, x + w, y - 1) || busyIn(g, x - 2, y - 2, x + w + 1, y + 3);
      const special = (x, y) => (Math.abs(x - sx0) < 46 && Math.abs(y - sy0) < 26) || fins.some(f => Math.abs(x - f[0]) < 16 && Math.abs(y - f[1]) < 18) || cps.some(c => Math.abs(x - c[0]) < 6 && Math.abs(y - c[1]) < 8) || gamesAll.some(q => x > q.x0 - 8 && x < q.x1 + 8 && y > q.y0 - 12 && y < q.y1 + 6);
      for (let cy = 2; cy * LH < H - 12; cy++) for (let cx = 1; cx * LW < W - 12; cx++) { const r1 = AR(), r2 = AR(), r3 = AR(), r4 = AR(), r5 = AR(), dens = Math.max(0, Math.min(0.85, (vn(cx * 9, cy * 5, 110, 55) - 0.38) * 2.2)); if (r1 >= dens) continue;
        const w0 = 3 + Math.floor(r2 * 3), x = cx * LW + ((cy & 1) ? 5 : 0) + Math.floor(r3 * 3), y = cy * LH + Math.floor(r4 * 2);   /* (every other row half a step along, so they never stand in columns) */ if (special(x + w0 / 2, y) || busy(x, y, w0)) continue;
        const th = thAt(x, y); for (let k = 0; k < w0; k++) { g[y * W + x + k] = 1; gth[y * W + x + k] = th; } rects.push([x, y, w0, 1, 1, th, 0]);
        if (r5 < 0.14) add.push([Math.round((x + (w0 >> 1) + 0.5) * TS), Math.round((y - 1.4) * TS), r5 < 0.012 ? 1 : 0]); }   /* (a coin on one in five, now and then a diamond: the world's money stays about what it was) */
      if (add.length) { for (const q of add) map.coins.push(q); map.coins.sort((a, b) => a[0] - b[0]); } }
    /* (v311) caves, through all of a world's land: winding tunnels and round chambers, two blocks of ground left round them everywhere (so nothing on the ground
       loses what holds it up, and no water, lava, ice or ground spring is next to one) but where a third noise lets one break out into the open (never by water,
       lava, a ground spring or the finish). Nothing is cut where something must stay as it is: the start's playground, the finish spots, the mini games, the flags,
       the toys, the teeter-totters. Under an ocean world's sea they are full of water. Now and then coins along a cave's floor, a diamond deep down. Then the whole
       world is made into rectangles again. Maps saved before keep the world without them (OLD7) */
    if (GEN >= 8) { const XR = rng(sHash(s, 311)), KEEP = new Uint8Array(W * H), keep = (x0, y0, x1, y1) => { for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) KEEP[y * W + x] = 1; };
      keep(sx0 - 50, sy0 - 30, sx0 + 50, sy0 + 15); for (const f of fins) keep(f[0] - 24, f[1] - 20, f[0] + 30, f[1] + 8); for (const c of map.checkpoints) keep(c[0] - 6, c[1] - 8, c[0] + 6, c[1] + 3);
      for (const q of [].concat(...(map.gsets || []))) keep(q.x0 - 6, q.y0 - 10, q.x1 + 6, q.y1 + 4);
      for (const p of (map.props || [])) { const tx = Math.floor(p[1]), ty = Math.floor(p[2]); keep(tx - 2, ty - 3, tx + 2, ty + 2); }
      for (const q of ((map.gadgets || {}).see || [])) keep(Math.floor(q[0] - q[2]) - 1, Math.floor(q[1]) - 4, Math.ceil(q[0] + q[2]) + 1, Math.floor(q[1]) + 3);
      const plain = (x, y) => at(x, y) === 1, solidR = (x, y) => plain(x - 1, y) && plain(x + 1, y) && plain(x, y - 1) && plain(x, y + 1) && plain(x - 2, y) && plain(x + 2, y) && plain(x, y - 2) && plain(x, y + 2);
      const dryBox = (x, y) => { for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const t = at(x + dx, y + dy); if (t !== 0 && t !== 1) return false; } return true; };
      const half = (W >> 1) + 2, rb = new Float32Array(half), ro = new Float32Array(half), cut = []; let rowJ = -1;   /* (the two slow noises once for every 2 by 2 blocks) */
      (() => { for (let y = 24; y < H - 8; y++) { const j = y >> 1; if (j !== rowJ) { rowJ = j; rb.fill(-1); }
        for (let x = 6; x < W - 6; x++) { const i = y * W + x; if (g[i] !== 1 || KEEP[i]) continue;
          const ci = x >> 1; if (rb[ci] < 0) { rb[ci] = vn(x & ~1, y & ~1, 150, 402); ro[ci] = vn(x & ~1, y & ~1, 70, 404); }
          const b = rb[ci], c = vn(x * 0.9, y * 1.4, 28, 403); let hit = c > 0.83 - 0.12 * b; if (!hit && b > 0.3) { const a = vn(x, y * 1.7, 44, 401); hit = Math.abs(a - 0.5) < 0.03 + 0.045 * (b - 0.3); }
          if (!hit || !(solidR(x, y) || (ro[ci] > 0.72 && dryBox(x, y)))) continue; cut.push(i); } } })();
      for (const i of cut) { const y = (i / W) | 0; if (SEA && y >= SEA) { g[i] = 5; gth[i] = TH.swamp; } else g[i] = 0; }
      let nc = 0; for (const i of cut) { if (g[i] !== 0 || g[i + W] !== 1 || g[i - W] !== 0 || g[i - 2 * W] !== 0) continue; const y = (i / W) | 0, x = i % W; if (XR() < 0.035) { map.coins.push([Math.round((x + 0.5) * TS), Math.round((y - 0.6) * TS), y / H > 0.7 && XR() < 0.25 ? 1 : 0]); nc++; } }
      if (nc) map.coins.sort((a, b) => a[0] - b[0]);
      rects.length = 0; (() => { for (let y = 0; y < H; y++) { let a = 0, t = g[y * W], th = gth[y * W]; for (let x = 1; x <= W; x++) { const v = x < W ? g[y * W + x] : -1, vt = x < W ? gth[y * W + x] : -1; if (v !== t || (t && vt !== th)) { if (t) rects.push([a, y, x - a, 1, t, th, 0]); a = x; t = v; th = vt; } } } })();
      rects.push([fin[0], fin[1], fin[2], 1, 4, gth[fin[1] * W + fin[0]] | 0, 0]);
      map.wide = KW;   /* (how many times as wide as a world used to be) */
      if (typeof process !== 'undefined' && process.env.SCDBG) console.log('caves', cut.length, 'cave coins', nc); }
    { const P2 = []; const rnd = rng(sHash(s, 72)); const zs = startZone(map.start); for (const c of map.coins) { if (c[2] || P2.length > ((idx | 0) >= CLASSIC ? 360 * KW : 60)) continue; if (rnd() > ((idx | 0) >= CLASSIC ? 0.014 : 0.002)) continue;   /* (v266: power-ups more common in a world) */ const tx = c[0] / TS, ty = c[1] / TS; if (inZone(zs, tx, ty, 3) || P2.some(p => Math.abs(p[0] - c[0]) < ((idx | 0) >= CLASSIC ? 160 : 400) && Math.abs(p[1] - c[1]) < 400)) continue; P2.push([c[0], c[1] - 4, rnd() < 0.5 ? 0 : 1]); } map.powers = P2.sort((a, b) => a[0] - b[0]); }   // power-ups: a few, far apart, where coins were
    try { Object.defineProperty(map, '_raw', { value: map, enumerable: false }); } catch (e) {}
    return finClean(map);
  }
  /* The public maps change every 3 hours on the clock in US Central time (12, 3, 6, 9, 12, 3, 6, 9), summer time included. */
  const SLOT_LEN = 3 * 3600 * 1000, HR = 3600000;
  /* Nothing at all stands in the wide no-build circles: around the spawn (7.5 blocks) and around the finish flag (9 blocks), wherever the finish is this round.
     (The same circles physics.js uses: noBuild there. In blocks here.) */
  function startZone(st) { const sx = Math.floor(st[0] / TS), sy = Math.floor(st[1] / TS); return { cx: sx + 0.5, cy: sy - 0.5, r: 7.5 }; }
  function finZone(flag) { const fx = Math.floor(flag[0]), fy = Math.round(flag[1]); return { cx: fx + 2, cy: fy - 2, r: 9 }; }
  function inZone(z, x, y, m) { const dx = x - z.cx, dy = y - z.cy, rr = z.r + (m || 0); return dx * dx + dy * dy <= rr * rr; }
  function doorIn(z, d) { for (let ty = d[1]; ty <= d[1] + d[3]; ty++) if (inZone(z, d[0] + d[2] / 2, ty, 0.6)) return true; return false; }
  function finClean(m) {   // the map with everything of its own taken out of the circle around this round's finish
    const z = finZone(m.flag), G = m.gadgets || {};
    const props = (m.props || []).filter(p => !inZone(z, p[1] + 0.5, p[2] - 0.4, 0.6)), see = (G.see || []).filter(q => !inZone(z, q[0], q[1], q[2]));
    const powers = (m.powers || []).filter(p => !inZone(z, p[0] / TS, p[1] / TS, 1));
    const keepD = (G.doors || []).map(d => !doorIn(z, d)), re = new Map(); let n = 0; keepD.forEach((k, i) => { if (k) re.set(i, n++); });
    const remap = a => a.map(i => re.get(i)).filter(i => i !== undefined);
    const plates = [], btns = [];
    (G.plates || []).forEach(q => { if (inZone(z, q[0] + q[2] / 2, q[1], q[2] / 2)) return; const r = remap(q[3]); if (r.length) plates.push([q[0], q[1], q[2], r]); });
    (G.btns || []).forEach(q => { if (inZone(z, q[0] + 0.5, q[1], 0.5)) return; const r = remap(q[2]); if (r.length) btns.push([q[0], q[1], r]); });
    const has = new Set(); plates.forEach(q => q[3].forEach(i => has.add(i))); btns.forEach(q => q[2].forEach(i => has.add(i)));
    const doors = (G.doors || []).filter((d, i) => keepD[i]);   // (a gate whose only switch went stays: it is simply shut, as a wall)
    if (powers.length === (m.powers || []).length && props.length === (m.props || []).length && see.length === (G.see || []).length && doors.length === (G.doors || []).length && plates.length === (G.plates || []).length && btns.length === (G.btns || []).length) return m;
    const dk = new Set(doors.map(d => d[0] + ',' + (d[1] + d[3]))), bk = new Set(btns.map(q => q[0] + ',' + q[1]));
    const decor = (m.decor || []).filter(q => q[0] === 2 ? dk.has(q[1] + ',' + q[2]) : q[0] === 1 ? bk.has(q[1] + ',' + q[2]) : true);
    const out = Object.assign({}, m, { props, decor, powers, gadgets: Object.assign({}, G, { see, doors, plates, btns }) });
    try { Object.defineProperty(out, '_raw', { value: m._raw || m, enumerable: false }); } catch (e) {}
    return out;
  }
  function centralOff(t) {   // what to add to UTC to get Central time: -6h in winter, -5h in summer
    const y = new Date(t).getUTCFullYear(), nthSun = (m, n) => { const first = (7 - new Date(Date.UTC(y, m, 1)).getUTCDay()) % 7 + 1; return first + (n - 1) * 7; };
    return t >= Date.UTC(y, 2, nthSun(2, 2), 8) && t < Date.UTC(y, 10, nthSun(10, 1), 7) ? -5 * HR : -6 * HR;
  }
  const slotOf = t => Math.floor((t + centralOff(t)) / SLOT_LEN);
  function slotStart(s) {   // the moment map number s begins
    for (const off of [-6 * HR, -5 * HR]) { const t = s * SLOT_LEN - off; if (slotOf(t) === s && slotOf(t - 1) === s - 1) return t; }
    return s * SLOT_LEN + 6 * HR;
  }
  const ZMETA = [["sky","snow","meadow","night","cave","crystal","mushroom","volcano"],["snow","autumn","sky","forest","night","cave","crystal","icecave"],["desert","dunes","jungle","swamp","sky","wasteland","ruins","night"],["snow","jungle","forest","autumn","sky","night","cave","mushroom"],["ruins","wasteland","snow","jungle","sky","forest","autumn","night"],["snow","autumn","forest","sky","night","cave","icecave","crystal"],["forest","autumn","swamp","desert","night","cave","mushroom","volcano"],["snow","autumn","sky","forest","jungle","night","cave","crystal"],["forest","wasteland","jungle","meadow","swamp","sky","autumn","ruins"],["dunes","desert","ashland","meadow","forest","sky","wasteland","night"],["snow","meadow","sky","dunes","desert","forest","night","cave"],["snow","forest","autumn","crystal","cave","mushroom","icecave"],["sky","meadow","wasteland","swamp","forest","desert","ashland","dunes"],["wasteland","jungle","swamp","ashland","desert","sky","ruins","dunes"],["sky","snow","forest","autumn","mushroom","crystal","volcano","cave"],["wasteland","ruins","ashland","desert","dunes","sky","volcano","night"],["forest","snow","autumn","jungle","crystal","cave","mushroom","icecave"],["snow","forest","autumn","ashland","jungle","night","cave","icecave"],["forest","autumn","sky","meadow","swamp","jungle","mushroom","night"],["snow","forest","jungle","wasteland","autumn","swamp","ruins","sky"],["jungle","snow","swamp","sky","dunes","autumn","forest","desert"],["snow","forest","sky","autumn","night","cave","crystal","mushroom"],["forest","snow","autumn","cave","icecave","crystal","mushroom","volcano"],["wasteland","autumn","sky","swamp","ruins","ashland","jungle","forest"],["forest","snow","sky","autumn","swamp","ruins","night","mushroom"],["ruins","wasteland","sky","snow","jungle","swamp","night","crystal"],["autumn","wasteland","forest","ashland","meadow","sky","ruins","night"],["snow","sky","forest","autumn","night","cave","crystal","mushroom"],["snow","forest","sky","autumn","night","cave","crystal","icecave"],["wasteland","sky","desert","dunes","meadow","ruins","ashland","volcano"],["jungle","desert","forest","swamp","ruins","dunes","wasteland","sky"],["autumn","snow","forest","crystal","cave","icecave","mushroom","volcano"],["ashland","desert","wasteland","dunes","sky","ruins","night","cave"],["jungle","dunes","swamp","sky","desert","autumn","night","mushroom"],["wasteland","ashland","dunes","autumn","ruins","desert","sky","forest"],["sky","wasteland","jungle","forest","desert","dunes","ruins","cave"],["snow","autumn","sky","jungle","forest","night","cave","crystal"],["dunes","snow","desert","wasteland","sky","ruins","swamp","jungle"],["meadow","desert","ruins","sky","dunes","forest","wasteland","night"],["snow","forest","autumn","jungle","ashland","icecave","volcano","cave"],["dunes","sky","wasteland","desert","ashland","forest","swamp","night"],["snow","autumn","forest","meadow","sky","night","cave","crystal"],["sky","snow","autumn","forest","jungle","cave","crystal","icecave"],["snow","autumn","sky","forest","jungle","cave","night","crystal"],["sky","wasteland","forest","autumn","ashland","ruins","meadow","night"],["snow","autumn","forest","sky","cave","night","crystal","icecave"],["forest","autumn","snow","sky","night","crystal","cave","mushroom"],["forest","snow","autumn","swamp","icecave","cave","mushroom","crystal"],["forest","sky","snow","wasteland","meadow","ashland","ruins","night"],["snow","forest","autumn","jungle","icecave","cave","crystal","mushroom"]];   /* the grounds each level really has, surface grounds first, then caves and night (worked out from the finished maps, so the level picker shows what you will actually meet) */
  const ROUTE = [395,441,578,740,563,215,325,446,638,741,299,305,412,167,346,647,425,727,298,142,113,377,586,612,772,426,543,260,443,287,417,408,62,257,533,187,556,195,293,681,227,414,677,504,610,231,350,265,468,171];   /* how far the finish is from the start in a straight line, in blocks, worked out from the finished maps (the level picker's Short, Medium, Long and Very long come from this) */
  const meta = DEFS.map((d, i) => ({ len: ROUTE[i] || Math.round(((d.xr || 0) - (d.xl || 0)) || 0), th: ZMETA[i] || [...new Set((d.bands || []).map(b => b.g && b.g.th).filter(Boolean))] }));   // (what the level picker shows: how long, which kinds of ground)
  // the same map with its finish moved to spot k (0 = where it always was)
  function withFin(m, k) {
    const fs = m.fins || [], f = fs[k | 0];
    if (!k || !f) return m;
    const fc = m._fc || {}; if (fc[k | 0]) return fc[k | 0];
    const cooked = m; m = m._raw || m;
    const f0 = fs[0], rects = m.rects.map(r => (r[4] === 4 && r[3] === 1 && r[0] === f0[0] && r[1] === f0[1]) ? [r[0], r[1], r[2], r[3], 1, r[5], r[6]] : r);
    const under = m.rects.find(r => (r[4] === 1 || r[4] === 3) && f[0] + 1 >= r[0] && f[0] + 1 < r[0] + r[2] && f[1] >= r[1] && f[1] < r[1] + r[3]);
    rects.push([f[0], f[1], f[2], 1, 4, under ? under[5] : m.rects[0][5], under ? under[6] : m.rects[0][6]]);
    const res = finClean(Object.assign({}, m, { rects, finish: [f[0], f[1], f[2]], flag: [f[0] + f[2] / 2, f[1]], fk: k | 0 }));
    try { if (!cooked._fc) Object.defineProperty(cooked, '_fc', { value: fc, enumerable: false }); fc[k | 0] = res; } catch (e) {}
    return res;
  }
  /* (v249) which mini games a world plays, in one number gk: the layout (0 to 3, where they go) and how many (0 to all, the first ones of that layout's own
     order). gk = layout + 4 * (how many + 1); 0 to 3 alone (from before) is that layout with all of its games */
  const GSETS = 4, GK_MAX = 4 * 7 - 1;
  const gkSplit = k => { k = Math.max(0, Math.min(GK_MAX, k | 0)); return [k & 3, k < 4 ? 99 : (k >> 2) - 1]; };
  const gkMake = (lay, n) => (Math.max(0, Math.min(3, lay | 0))) + 4 * (Math.max(0, Math.min(5, n | 0)) + 1);
  const gamesFor = (m, k) => { const gs = m && m.gsets; if (!gs) return (m && m.games) || []; const [l, n] = gkSplit(k), set = gs[l] || []; return n >= set.length ? set : set.filter(g => (g.r === undefined ? set.indexOf(g) : g.r) < n); };
  function withGames(m, k) {
    const gs = m.gsets; k = k | 0; if (!gs) return m;
    const gc = m._gc || {}; if (gc[k]) return gc[k]; if (gamesFor(m, k) === m.games) return m;
    const res = Object.assign({}, m, { games: gamesFor(m, k), gk: k });
    try { if (!m._gc) Object.defineProperty(m, '_gc', { value: gc, enumerable: false }); gc[k] = res; } catch (e) {}
    return res;
  }
  /* (v248) jackpots: up to 5 places on every map, each a big pile of coins (some with lots of diamonds). Where they are and what they hold come from
     the map itself, so every device and the server agree. Each sits on one of the map's own coin spots (a place you can reach), away from the start,
     away from every mini game layout, and far apart. How many are out: 1 to 5 at random per map, or what a private game's maker chose */
  const JACK_MAX = 5, JACK_MAXW = 24;   // (v264: up to 16 in a world; v266: up to 24, more of them everywhere)
  const JHC = typeof WeakMap === 'function' ? new WeakMap() : null;   // (v255: worked out once per map: it was asked for every coin on every frame)
  function jackHash(m) { const cs = m.coins || []; if (JHC) { const c = JHC.get(m); if (c && c.cs === cs && c.n === cs.length) return c.h; } const h = jackHash0(m); if (JHC) JHC.set(m, { cs, n: cs.length, h }); return h; }
  function jackHash0(m) { let h = 2166136261 >>> 0; const cs = m.coins || []; h = Math.imul(h ^ cs.length, 16777619) >>> 0; for (let i = 0; i < cs.length; i += 7) { h = Math.imul(h ^ (cs[i][0] | 0), 16777619) >>> 0; h = Math.imul(h ^ (cs[i][1] | 0), 16777619) >>> 0; } return h >>> 0; }
  function jackRnd(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function lavaSpots(m) {   // (v261) which of the map's own coin spots are in lava (v263: or in a gate) (the rects painted in order, as the world is made): no jackpot is put there
    if (m._lv) return m._lv; const W = m.W, H = m.H, g = new Uint8Array(W * H), out = new Set();
    for (const r of m.rects || []) for (let y = Math.max(0, r[1]); y < Math.min(H, r[1] + r[3]); y++) for (let x = Math.max(0, r[0]); x < Math.min(W, r[0] + r[2]); x++) g[y * W + x] = r[4];
    for (const d of ((m.gadgets || {}).doors || [])) for (let y = Math.max(0, d[1]); y < Math.min(H, d[1] + d[3]); y++) for (let x = Math.max(0, d[0]); x < Math.min(W, d[0] + d[2]); x++) g[y * W + x] = 9;   // (v263: and gates: no chest stands in one)
    const cs = m.coins || []; for (let i = 0; i < cs.length; i++) { const x = Math.floor(cs[i][0] / TS), y = Math.floor(cs[i][1] / TS); if (x >= 0 && x < W && y >= 0 && y < H && (g[y * W + x] === 2 || g[y * W + x] === 9)) out.add(i); }
    try { Object.defineProperty(m, '_lv', { value: out, enumerable: false, writable: true, configurable: true }); Object.defineProperty(m, '_lg', { value: g, enumerable: false, writable: true, configurable: true }); } catch (e) {}
    return out;
  }
  function nearLava(m, x, y) {   // (v263) lava a little below or beside a spot: a jackpot opened there would pour most of itself into it
    const g = m._lg; if (!g) return false; const W = m.W, H = m.H, tx = Math.floor(x / TS), ty = Math.floor(y / TS);
    for (let yy = Math.max(0, ty - 14); yy < Math.min(H, ty + 19); yy++) for (let xx = Math.max(0, tx - 16); xx < Math.min(W, tx + 17); xx++) if (g[yy * W + xx] === 2) return true;
    return false;
  }
  function openBelow(m, x, y) {   // (v264) a world has wide open drops: a jackpot on a ledge over one would pour most of itself into the void. Most columns either side need ground (not lava) within 50 blocks below
    const g = m._lg; if (!g || (m.idx | 0) < CLASSIC) return false; const W = m.W, H = m.H, tx = Math.floor(x / TS), ty = Math.floor(y / TS); let bad = 0, n = 0;
    for (let xx = tx - 18; xx <= tx + 18; xx += 2) { n++; let hit = 0; if (xx < 0 || xx >= W) { bad++; continue; } for (let yy = Math.max(0, ty - 3); yy < Math.min(H, ty + 50); yy++) { const v = g[yy * W + xx]; if (v && v !== 9) { hit = v; break; } } if (!hit || hit === 2) bad++; }
    return bad > n * 0.2;
  }
  function jackList(m, seed) {   // [{ i (its coin spot), x, y, c (coins), d (diamonds), big (a diamond jackpot) }]: 5 (or fewer on a tiny map). v250: seed = the game (a public round, or a private game): a new game, new places and new amounts
    if (!m) return []; seed = (seed >>> 0) || 0; const ck = m._jk || null; if (ck && ck.s === seed) return ck.L;
    const cs = m.coins || [], h = (jackHash(m) ^ Math.imul(seed + 0x9E37, 2654435761)) >>> 0, rnd = jackRnd(h), sx = m.start ? m.start[0] : 0, sy = m.start ? m.start[1] : 0;
    const rects = [].concat(...(m.gsets || [m.games || []])).filter(Boolean);
    const inGame = (x, y) => { const tx = x / TS, ty = y / TS; return rects.some(r => tx >= r.x0 - 2 && tx <= r.x1 + 2 && ty >= r.y0 - 2 && ty <= r.y1 + 2); };
    const lv = lavaSpots(m), cand = []; for (let i = 0; i < cs.length; i++) { const c = cs[i]; if (lv.has(i)) continue; if (Math.hypot(c[0] - sx, c[1] - sy) < 14 * TS || inGame(c[0], c[1])) continue; if ((m.idx | 0) >= CLASSIC && (c[0] < 90 * TS || c[0] > (m.W - 90) * TS || c[1] < 30 * TS)) continue; cand.push(i); }   /* (v264: in a world, never right by its edges: a jackpot there would pour itself off the world) */
    for (let i = cand.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = cand[i]; cand[i] = cand[j]; cand[j] = t; }
    const out = [];
    if (m.jspots) { for (const i of m.jspots) if (cs[i]) out.push({ i, x: cs[i][0], y: cs[i][1] }); }   /* (v270: a unique map says where its jackpots are) */
    else {
    const nl = new Map(), near = i => { let v = nl.get(i); if (v === undefined) { v = nearLava(m, cs[i][0], cs[i][1]) || openBelow(m, cs[i][0], cs[i][1]); nl.set(i, v); } return v; };   /* (v263: spots away from lava first; next to it only if a map has no other room) */
    const JM = (m.idx | 0) >= CLASSIC ? JACK_MAXW : JACK_MAX; for (const far of [true, false]) { for (const gap of [40, 24, 12, 4]) { for (const i of cand) { if (out.length >= JM) break; const c = cs[i]; if (far && near(i)) continue; if (out.some(o => o.i === i || Math.hypot(o.x - c[0], o.y - c[1]) < gap * TS)) continue; out.push({ i, x: c[0], y: c[1] }); } if (out.length >= JM) break; } if (out.length >= JM) break; } }
    for (const o of out) { const big = rnd() < 0.35; o.big = big; o.c = big ? 150 + Math.floor(rnd() * 251) : 600 + Math.floor(rnd() * 1401); o.d = big ? 40 + Math.floor(rnd() * 81) : Math.floor(rnd() * 6); }
    try { Object.defineProperty(m, '_jk', { value: { s: seed, L: out }, enumerable: false, writable: true, configurable: true }); } catch (e) { try { m._jk = { s: seed, L: out }; } catch (x) {} }
    return out;
  }
  const jackCount = (m, seed) => 1 + (((jackHash(m) ^ Math.imul((seed >>> 0) + 7, 2246822519)) >>> 0) % 5);   // (how many are out when it is left to chance: 1 to 5, the same for everyone in this game)
  const jackKey = (i, seed) => 'j' + i + 'x' + ((seed >>> 0) % 2176782336).toString(36);   // (v250: a jackpot's pick-up name carries its game, so one taken in an earlier game never hides this game's)
  function metaOf(s) {   // (v263) what the picker shows for any seed without making its map: name, how long a run it is, which kinds of ground, and its size (0 classic, 1 big, 2 huge)
    const old = isOld(seedClamp(s)); s = baseOf(seedClamp(s)); if (s < CLASSIC) return Object.assign({ name: DEFS[s].name, size: 0 }, meta[s]);
    if (isUniq(s)) { const u = uniqOf(s); return { name: UNAMES[u], len: 0, th: [u === 2 ? 'cave' : u === 3 ? 'swamp' : 'sky'], size: 3, arch: ['', 'blank', 'dirt', 'water'][u], kind: ['', 'Blank', 'All dirt', 'All water'][u], jk: old ? 0 : UJK, blank: 1, uniq: u, old: old ? 1 : 0 }; }
    const wk = worldKind(s), W = WORLDS[wk], fav = Object.keys(W.w).sort((a, b) => W.w[b] - W.w[a]), LK = { mix: 'meadow', open: 'dunes', dense: 'jungle', ocean: 'swamp', deep: 'crystal', sky: 'sky', lava: 'ashland', frost: 'snow', dirt: 'ruins' };
    return { name: nameOf(s), len: 0, th: fav.slice(0, 4).map(k => LK[k]).filter(Boolean), size: 3, arch: wk, kind: WORLD_NAMES[wk] || 'World', jk: fixedOf(s).jk, old: old ? 1 : 0 };   /* (v264: a world: its character and the kinds of place it likes) */
  }
  function finOf(s) {   // (v263) which of its finish spots a seed's finish is at, for good (a classic level: where it always was)
    s = seedClamp(s); if (s < CLASSIC) return 0; const m = generate(s), n = (m.fins || [1]).length; return Math.min(n - 1, Math.floor(fixedOf(s).u * n));
  }
  const worldKey = sd => (sd = seedClamp(sd), sd < CLASSIC ? sd : sd < WEND ? sd + 20000000 : sd + 9000000);   /* (v311: the worlds laid out anew, twice as wide: what was built on a public one before is left behind) */   /* (v270: laid out anew again) */   /* (v269: the worlds are laid out anew, so what was built on the public ones before is left behind) */   // (v264: what a public world is remembered under: the seeds' maps changed in v264, so what was built on them in v263 is left behind)
  const api = { findNames, findMaps, kindWords, WORLD_NAMES, WORLD_KINDS: Object.keys(WORLD_NAMES), has, put, worldKey, TS, R, count: DEFS.length, CLASSIC, SEEDS, WEND, BLANK0, BLANKS, DIRT0, WATER0, UEND, UNIQ0, UNAMES, OLD0, OLD1, OLD2, OLD3, OLD4, OLD5, OLD6, OLD7, gen, isOld, isBlank, isUniq, uniqOf, baseOf, oldOf, ofGen, digLoot, names: DEFS.map(d => d.name), meta, metaOf, nameOf, sizeOf, fixedOf, finOf, pubSeed, pubSeedMix, mixOf, mixPlain, MIX_DEF, centralOff, worldKind, seedOk, seedClamp, themes: THEMES, generate, withFin, withGames, GSETS, GK_MAX, gkSplit, gkMake, gamesFor, slotOf, slotStart, SLOT_LEN, jackList, jackCount, jackKey, JACK_MAX };   // (count: the classic levels, 50)
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BallMaps = api;
})(typeof window !== 'undefined' ? window : globalThis);
