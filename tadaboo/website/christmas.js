// Santa's Sleigh Run: the Christmas game page (christmas.html). Classic script, no inline script (CSP).
//
// Engine: window.SleighGame = { LEVEL_CFG, create(canvas, levelConfig, opts) -> game }
//   opts: { onCaught(caught), onCrash(lives, caught, lost 0|1), onEnd({ won, caught, ms, reason }), onTick({ ms, caught, lives }),
//           seed (number: seeded RNG, same run every time), manual (no animation loop: the caller calls step(dt)),
//           reduced (prefers-reduced-motion: 0.8x speed, no shake, no parallax), images: [loaded <img>], sprites }
//   game: { start(), pause(), resume(), destroy(), step(dt seconds), draw(), resize(), setTarget(y 0..100),
//           state() -> { t, caught, lives, over, won, sleigh: { x, y }, gifts: [{ x, y, r }], obstacles: [...] },
//           forceWin() }
// World units: the stage is 100 units tall and (100 x aspect) wide; gifts cross it in the same time on any screen
// (the same warning time on a phone as on a desktop). Narrow stages space obstacles further apart in time so they
// are as far apart in space as on a MINW-wide stage.
//
// Page: start screen (levels, prizes left from GET /game/status) → play (POST /game/start for a signed token) →
// win: POST /game/clear { token, caught, ms } → { ticket }, kept in sessionStorage "tb_santa_ticket" as
// { level, ticket, at } for the claim step, then the prize card. Claim my prize dispatches a NON-cancelable
// "santa:claim" event on document ({ detail: { level, ticket } }, ticket from the run, else sessionStorage) and
// always shows #claim-slot: the grown-up phone gate (Task 6) listens for it and mounts itself there.
// Counts: none from the game. The page's own visit (visit.js, once per session) is labelled land "game".
// Test hooks (?test=1, only on localhost / 127.0.0.1): &seed=N (seeded RNG), &now=<ISO date> (mock clock),
// window.__sleigh.
(function () {
  'use strict';

  // ---------------------------------------------------------------- engine
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // speed: screen widths per second the world scrolls; spawnMs: one gift every spawnMs; jump: largest height change
  // between two gifts in a row (small = easy to chain); obstacleMs: one chimney or cloud every obstacleMs;
  // Touching a chimney or cloud costs 1 gift (never below 0) in every level; Levels 2-3 also cost a life (Level 1 has
  // unlimited lives, so a touch never ends the run). The win test uses the net count.
  // minMs: the run must last at least this long to count (the Worker's MIN_MS plus a little).
  var LEVEL_CFG = Object.freeze({
    1: Object.freeze({ level: 1, name: 'Warm-up', speed: 0.22, spawnMs: 950, jump: 36, obstacles: true, obstacleMs: 2400,
      wind: false, snow: false, lives: Infinity, target: 12, seconds: 40, minMs: 11500, sway: 0 }),
    2: Object.freeze({ level: 2, name: 'Chimney Dash', speed: 0.32, spawnMs: 1000, jump: 55, obstacles: true, obstacleMs: 850,
      wind: false, snow: false, lives: 3, target: 18, seconds: 45, minMs: 15000, sway: 4 }),
    3: Object.freeze({ level: 3, name: 'Snowstorm', speed: 0.38, spawnMs: 1050, jump: 90, obstacles: true, obstacleMs: 880,
      wind: true, snow: true, lives: 3, target: 25, seconds: 50, minMs: 20000, sway: 7 }),
  });

  var STEER = 95;          // units per second the sleigh can climb or dive
  var GIFT_R = 5.5;
  var MINW = 150;          // narrower stages get obstacles less often (x MINW / W), so they are as far apart in space

  function create(canvas, cfg, opts) {
    opts = opts || {};
    var rng = opts.seed != null && isFinite(opts.seed) ? mulberry32(Number(opts.seed)) : Math.random;
    var reduced = !!opts.reduced, mul = reduced ? 0.8 : 1;
    var ctx = canvas.getContext('2d');
    var images = (opts.images || []).filter(function (im) { return im && im.complete && im.naturalWidth; });
    var sp = opts.sprites || {};
    var W = 160, H = 100, px = 1, dpr = 1;
    var s = {
      t: 0, caught: 0, lives: cfg.lives, over: false, won: false, running: false,
      sleigh: { x: 30, y: 50, vy: 0, ty: 50, inv: 0, tilt: 0 },
      gifts: [], obs: [], fx: [], flakes: [], obsN: 0,
      giftT: 0.4, obsT: cfg.obstacleMs ? 1.6 : 0, lastY: 50,
      wind: { f: 0, from: 0, to: 0, peak: 0, next: 4, warn: 0 },
      shake: 0, bg: 0,
    };
    var raf = 0, last = 0, keys = { up: false, down: false };

    function resize() {
      var r = canvas.getBoundingClientRect();
      var cw = Math.max(1, r.width || canvas.clientWidth || 320), ch = Math.max(1, r.height || canvas.clientHeight || 200);
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr);
      px = ch / H; W = H * cw / ch;
      s.sleigh.x = Math.max(24, W * 0.2);
      draw();
    }

    function setTarget(y) { s.sleigh.ty = Math.max(6, Math.min(94, y)); }

    // ---- spawning (all sim randomness from rng, visuals from Math.random) ----
    function spawnGift() {
      var y = 0, tries = 0;
      do {
        var lo = Math.max(10, s.lastY - cfg.jump), hi = Math.min(90, s.lastY + cfg.jump);
        y = lo + rng() * (hi - lo);
        tries++;
      } while (tries < 12 && blocked(W + 8, y));
      while (tries < 24 && blocked(W + 8, y)) { y = 10 + rng() * 80; tries++; }
      s.lastY = y;
      s.gifts.push({ x: W + 8, y0: y, y: y, r: GIFT_R, ph: rng() * 6.28, img: images.length ? images[Math.floor(Math.random() * images.length)] : null });
    }
    function blocked(x, y) {
      // Keep each gift clear of the obstacles beside it (0.6 s of flight either side), so going for a gift
      // never means flying into the chimney or cloud right next to it.
      var reach = Math.max(20, 0.6 * cfg.speed * W * mul);
      for (var i = 0; i < s.obs.length; i++) {
        var o = s.obs[i], x0 = o.kind === 'chimney' ? o.x - 8 : o.x, x1 = o.kind === 'chimney' ? o.x + o.w + 6 : o.x + o.w;
        if (x < x0 - reach || x > x1 + reach) continue;
        if (y > o.top - 11 && y < o.bottom + 9) return true;
      }
      return false;
    }
    // Obstacles keep clear of the gifts already flying near where they appear (same reach as blocked()).
    function spawnObstacle() {
      var x = W + 20, reach = Math.max(20, 0.6 * cfg.speed * W * mul), near = [];
      s.gifts.forEach(function (g) { if (g.x > x - 8 - reach && g.x < x + 34 + reach) near.push(g.y0); });
      if (rng() < 0.55) {
        var h = 30 + rng() * 26, lowest = Math.max.apply(null, near.concat([0]));   // chimney rising from a rooftop
        h = Math.min(h, H - lowest - 11);
        if (h < 22) return;
        s.obs.push({ id: ++s.obsN, kind: 'chimney', x: x, w: 12, top: H - h, bottom: H, roof: H - h * 0.4 });
      } else {
        for (var i = 0; i < 6; i++) {                                                  // storm cloud
          var cy = 14 + rng() * 46, ok = near.every(function (y) { return y < cy - 6 - 11 || y > cy + 6 + 9; });
          if (ok) return void s.obs.push({ id: ++s.obsN, kind: 'cloud', x: x, w: 28, top: cy - 6, bottom: cy + 6, cy: cy, bob: rng() * 6.28 });
        }
      }
    }

    // ---- simulation ----
    function step(dt) {
      if (s.over) return;
      dt = Math.min(dt, 0.05);
      s.t += dt * 1000;
      var vx = cfg.speed * W * mul, sl = s.sleigh;

      // steering
      if (keys.up) setTarget(sl.ty - STEER * 1.1 * dt);
      if (keys.down) setTarget(sl.ty + STEER * 1.1 * dt);
      var want = Math.max(-STEER, Math.min(STEER, (sl.ty - sl.y) * 8));
      sl.vy += (want - sl.vy) * Math.min(1, dt * 14);

      // wind gusts (Snowstorm): a warning, then a push up or down for a second or two
      var w = s.wind, sec = s.t / 1000;
      if (cfg.wind) {
        if (sec >= w.next && sec >= w.to) {
          w.from = sec + 0.9; w.to = w.from + 1.6 + rng() * 1.0;
          w.peak = (rng() < 0.5 ? -1 : 1) * (cfg.gust || 30) * (0.8 + rng() * 0.4);
          w.next = w.to + 2.5 + rng() * 2.5;
        }
        w.warn = sec < w.from && w.from - sec < 0.9 ? w.peak : 0;
        w.f = sec >= w.from && sec < w.to ? w.peak * Math.sin(Math.PI * (sec - w.from) / (w.to - w.from)) : 0;
      }
      sl.y = Math.max(6, Math.min(94, sl.y + (sl.vy + w.f) * dt));
      sl.tilt = sl.vy * 0.004;
      if (sl.inv > 0) sl.inv -= dt;

      // spawn
      s.giftT -= dt;
      if (s.giftT <= 0) { spawnGift(); s.giftT += cfg.spawnMs / 1000 / mul; }
      if (cfg.obstacles) {
        s.obsT -= dt;
        if (s.obsT <= 0) { spawnObstacle(); s.obsT += (cfg.obstacleMs / 1000) * Math.max(1, MINW / W) * (0.8 + rng() * 0.4) / mul; }
      }

      // move gifts, catch
      var cx0 = sl.x - 14, cx1 = sl.x + 18, cy0 = sl.y - 9, cy1 = sl.y + 7;
      for (var i = s.gifts.length - 1; i >= 0; i--) {
        var g = s.gifts[i];
        g.x -= vx * dt;
        g.y0 += w.f * 0.5 * dt;
        g.y = Math.max(8, Math.min(92, g.y0 + (cfg.sway ? cfg.sway * Math.sin(sec * 2.2 + g.ph) : 0)));
        var dx = Math.max(cx0 - g.x, 0, g.x - cx1), dy = Math.max(cy0 - g.y, 0, g.y - cy1);
        if (dx * dx + dy * dy < g.r * g.r) {
          s.gifts.splice(i, 1); s.caught++;
          burst(g.x, g.y, ['#FFC63A', '#FF6B2C', '#FFF8F0'], 10);
          s.fx.push({ kind: 'plus', x: g.x, y: g.y - 4, life: 0.7 });
          if (opts.onCaught) opts.onCaught(s.caught);
        } else if (g.x < -10) s.gifts.splice(i, 1);
      }

      // move obstacles, crash
      var bx0 = sl.x - 10, bx1 = sl.x + 13, by0 = sl.y - 3, by1 = sl.y + 4;
      for (var j = s.obs.length - 1; j >= 0; j--) {
        var o = s.obs[j];
        o.x -= vx * dt;
        if (o.kind === 'cloud') { o.cy += Math.sin(sec * 1.5 + o.bob) * 4 * dt; o.top = o.cy - 6; o.bottom = o.cy + 6; }
        if (o.x + o.w < -30) { s.obs.splice(j, 1); continue; }
        if (sl.inv > 0 || o.hit) continue;                 // each obstacle can cost at most one gift (and one life)
        var hit;
        if (o.kind === 'chimney') {
          hit = (bx1 > o.x + 1 && bx0 < o.x + o.w - 1 && by1 > o.top + 2) ||
            (bx1 > o.x - 8 && bx0 < o.x + o.w + 6 && by1 > o.roof);
        } else {
          hit = bx1 > o.x + 5 && bx0 < o.x + o.w - 5 && by1 > o.cy - 3.5 && by0 < o.cy + 3.5;   // forgiving: the fluffy edge doesn't count
        }
        if (hit) {
          o.hit = true;                                   // this obstacle never hits again (a narrow phone stage takes
          sl.inv = 1.5;                                   // longer than the grace to fly past it); grace for the next ones
          if (s.lives !== Infinity) s.lives--;
          var lost = s.caught > 0 ? 1 : 0;                // the count is the net count and never goes below 0
          s.caught -= lost;
          s.fx.push({ kind: lost ? 'minus' : 'bump', x: sl.x + 2, y: sl.y - 8, life: 0.9 });   // no "−1" when there was nothing to lose
          if (!reduced) s.shake = 0.35;
          burst(sl.x + 6, sl.y, ['#FFFFFF', '#C9CCE6'], 14);
          if (opts.onCrash) opts.onCrash(s.lives, s.caught, lost);
          if (s.lives <= 0) return end(false, 'crash');
        }
      }

      // visuals only
      if (!reduced) s.bg += vx * dt;
      if (s.shake > 0) s.shake -= dt;
      for (var k = s.fx.length - 1; k >= 0; k--) {
        var f = s.fx[k]; f.life -= dt;
        if (f.vx != null) { f.x += f.vx * dt; f.y += f.vy * dt; f.vy += 30 * dt; }
        else if (!((f.kind === 'minus' || f.kind === 'bump') && reduced)) f.y -= 10 * dt;   // reduced motion: the -1 stays put
        if (f.life <= 0) s.fx.splice(k, 1);
      }
      if (cfg.snow) snow(dt, vx);

      if (opts.onTick) opts.onTick({ ms: s.t, caught: s.caught, lives: s.lives });
      if (s.caught >= cfg.target && s.t >= cfg.minMs) return end(true, 'target');
      if (s.t >= cfg.seconds * 1000) return end(s.caught >= cfg.target, 'time');
    }

    function burst(x, y, colors, n) {
      for (var i = 0; i < n; i++) {
        var a = Math.random() * 6.28, v = 10 + Math.random() * 18;
        s.fx.push({ x: x, y: y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 6, life: 0.5 + Math.random() * 0.3, c: colors[i % colors.length] });
      }
    }
    function snow(dt, vx) {
      while (s.flakes.length < 70) s.flakes.push({ x: Math.random() * (W + 20), y: Math.random() * H, r: 0.4 + Math.random() * 1.1, v: 0.4 + Math.random() });
      for (var i = 0; i < s.flakes.length; i++) {
        var f = s.flakes[i];
        f.x -= vx * f.v * 0.9 * dt; f.y += (8 + s.wind.f * 0.8) * f.v * dt;
        if (f.x < -2) f.x += W + 4; if (f.y > H + 2) f.y -= H + 4; if (f.y < -2) f.y += H + 4;
      }
    }

    function end(won, reason) {
      if (s.over) return;
      s.over = true; s.won = won; s.running = false;
      cancelAnimationFrame(raf);
      draw();
      if (opts.onEnd) opts.onEnd({ won: won, caught: s.caught, ms: Math.round(s.t), reason: reason });
    }

    // ---- drawing ----
    var stars = [];
    (function () { var r = mulberry32(7); for (var i = 0; i < 60; i++) stars.push({ x: r(), y: r() * 0.6, s: 0.2 + r() * 0.5 }); })();
    var town = [];
    (function () { var r = mulberry32(11); var x = 0; while (x < 400) { var w = 10 + r() * 14; town.push({ x: x, w: w, h: 5 + r() * 11, win: r() }); x += w + 1 + r() * 4; } })();

    function draw() {
      var c = ctx;
      c.setTransform(dpr * px, 0, 0, dpr * px, 0, 0);
      var sx = 0, sy = 0;
      if (s.shake > 0) { sx = (Math.random() - 0.5) * 2.4; sy = (Math.random() - 0.5) * 2.4; }
      c.save(); c.translate(sx, sy);
      // sky
      var g = c.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, '#161838'); g.addColorStop(1, '#2D3166');
      c.fillStyle = g; c.fillRect(-4, -4, W + 8, H + 8);
      c.fillStyle = '#FFF8F0';
      stars.forEach(function (st) { c.globalAlpha = 0.5 + st.s; c.fillRect(st.x * W, st.y * H, st.s, st.s); });
      c.globalAlpha = 1;
      c.fillStyle = 'rgba(255,243,196,.12)'; c.beginPath(); c.arc(W * 0.82, 14, 11, 0, 6.29); c.fill();
      c.fillStyle = '#FFF3C4'; c.beginPath(); c.arc(W * 0.82, 14, 6.5, 0, 6.29); c.fill();
      c.fillStyle = 'rgba(214,205,170,.6)'; c.beginPath(); c.arc(W * 0.82 - 2, 12.5, 1.4, 0, 6.29); c.arc(W * 0.82 + 2.2, 16, 1, 0, 6.29); c.fill();
      // far town (parallax)
      var off = (s.bg * 0.25) % 400;
      c.fillStyle = '#1E2148';
      for (var rep = 0; rep * 400 - off < W + 40; rep++) {
        town.forEach(function (b) {
          var x = rep * 400 + b.x - off; if (x > W || x + b.w < 0) return;
          c.fillRect(x, H - 8 - b.h, b.w, b.h + 8);
          c.beginPath(); c.moveTo(x - 1, H - 8 - b.h); c.lineTo(x + b.w / 2, H - 14 - b.h); c.lineTo(x + b.w + 1, H - 8 - b.h); c.fill();
          if (b.win > 0.3) { c.fillStyle = '#FFC63A'; c.fillRect(x + b.w * 0.3, H - 4 - b.h, 2, 2.4); if (b.win > 0.6) c.fillRect(x + b.w * 0.6, H - 4 - b.h, 2, 2.4); c.fillStyle = '#1E2148'; }
        });
      }
      c.fillStyle = '#E8ECF7'; c.fillRect(-4, H - 5, W + 8, 10);
      // obstacles
      s.obs.forEach(function (o) {
        if (o.kind === 'chimney') {
          var hx = o.x - 10, hw = o.w + 18;
          if (sp.chimney) c.drawImage(sp.chimney, o.x - 1, o.top - 3, o.w + 2, (o.w + 2) * 160 / 60);
          else { c.fillStyle = '#B5483A'; c.fillRect(o.x, o.top, o.w, H - o.top); }
          c.fillStyle = '#3A3D63'; c.fillRect(hx, o.roof + 4, hw, H - o.roof);
          c.fillStyle = '#5B2C3A'; c.beginPath(); c.moveTo(hx - 3, o.roof + 5); c.lineTo(hx + hw / 2, o.roof - 3); c.lineTo(hx + hw + 3, o.roof + 5); c.fill();
          c.fillStyle = '#FFFFFF'; c.beginPath(); c.moveTo(hx - 3, o.roof + 5); c.lineTo(hx + hw / 2, o.roof - 3); c.lineTo(hx + hw + 3, o.roof + 5); c.lineTo(hx + hw / 2, o.roof); c.fill();
          c.fillStyle = '#FFC63A'; c.fillRect(hx + 4, o.roof + 9, 4, 4); c.fillRect(hx + hw - 8, o.roof + 9, 4, 4);
          if (!reduced) { c.fillStyle = 'rgba(255,248,240,.25)'; var ph = s.t / 400; for (var q = 0; q < 3; q++) { c.beginPath(); c.arc(o.x + o.w / 2 + Math.sin(ph + q) * 2, o.top - 4 - q * 4 - (ph % 1) * 4, 2 + q, 0, 6.29); c.fill(); } }
        } else if (sp.cloud) c.drawImage(sp.cloud, o.x, o.cy - 8, o.w, o.w / 2 + 2);
        else { c.fillStyle = '#4A4F7E'; c.fillRect(o.x, o.top, o.w, o.bottom - o.top); }
      });
      // gifts
      s.gifts.forEach(function (gf) {
        c.save(); c.translate(gf.x, gf.y);
        c.fillStyle = '#FFC63A'; c.beginPath(); c.arc(0, 0, gf.r + 0.9, 0, 6.29); c.fill();
        c.fillStyle = '#FFFFFF'; c.beginPath(); c.arc(0, 0, gf.r, 0, 6.29); c.fill();
        if (gf.img) { c.save(); c.beginPath(); c.arc(0, 0, gf.r - 0.3, 0, 6.29); c.clip(); c.drawImage(gf.img, -gf.r, -gf.r, gf.r * 2, gf.r * 2); c.restore(); }
        else { c.fillStyle = '#FF6B2C'; c.fillRect(-3.5, -3, 7, 6); c.fillStyle = '#FFC63A'; c.fillRect(-0.8, -3, 1.6, 6); }
        c.fillStyle = '#FF6B2C';
        c.beginPath(); c.ellipse(-1.8, -gf.r - 0.6, 1.8, 1.1, -0.5, 0, 6.29); c.ellipse(1.8, -gf.r - 0.6, 1.8, 1.1, 0.5, 0, 6.29); c.fill();
        c.restore();
      });
      // sleigh
      var sl = s.sleigh;
      if (!(sl.inv > 0 && Math.floor(sl.inv * 10) % 2)) {
        c.save(); c.translate(sl.x, sl.y); c.rotate(sl.tilt);
        if (sp.sleigh) c.drawImage(sp.sleigh, -15, -10, 36, 18);
        else { c.fillStyle = '#C8102E'; c.fillRect(-12, -4, 27, 9); }
        c.restore();
      }
      // effects
      s.fx.forEach(function (f) {
        if (f.kind === 'plus') {
          c.globalAlpha = Math.max(0, f.life / 0.7); c.fillStyle = '#FFC63A'; c.font = '700 6px Fredoka, system-ui, sans-serif'; c.textAlign = 'center';
          c.fillText('+1', f.x, f.y); c.globalAlpha = 1;
        } else if (f.kind === 'minus' || f.kind === 'bump') {
          var label = f.kind === 'minus' ? '\u22121' : 'Bump!';
          c.globalAlpha = Math.max(0, Math.min(1, f.life * 2)); c.fillStyle = '#FF8A8A'; c.font = '700 ' + (f.kind === 'minus' ? 8 : 6) + 'px Fredoka, system-ui, sans-serif'; c.textAlign = 'center';
          c.strokeStyle = '#23264A'; c.lineWidth = 1.2; c.strokeText(label, f.x, f.y); c.fillText(label, f.x, f.y); c.globalAlpha = 1;
        } else { c.globalAlpha = Math.max(0, Math.min(1, f.life * 2)); c.fillStyle = f.c; c.fillRect(f.x - 0.6, f.y - 0.6, 1.2, 1.2); c.globalAlpha = 1; }
      });
      // snowstorm: flakes and a white-out on the far side
      if (cfg.snow) {
        c.fillStyle = '#FFFFFF';
        s.flakes.forEach(function (f) { c.globalAlpha = 0.85; c.beginPath(); c.arc(f.x, f.y, f.r, 0, 6.29); c.fill(); });
        c.globalAlpha = 1;
        var fog = c.createLinearGradient(W * 0.55, 0, W, 0);
        fog.addColorStop(0, 'rgba(232,236,247,0)'); fog.addColorStop(1, 'rgba(232,236,247,.72)');
        c.fillStyle = fog; c.fillRect(W * 0.55, -4, W * 0.45 + 4, H + 8);
      }
      // wind warning arrows
      var wv = s.wind.warn || s.wind.f;
      if (cfg.wind && wv) {
        c.globalAlpha = s.wind.warn ? (reduced ? 0.8 : 0.55 + 0.45 * Math.sin(s.t / 60)) : 0.5;
        c.strokeStyle = '#FFF8F0'; c.lineWidth = 1.6; c.lineCap = 'round';
        var dir = wv > 0 ? 1 : -1, ax = W * 0.5;
        for (var m = -1; m <= 1; m++) {
          var x = ax + m * 12, y = 50 - dir * 8;
          c.beginPath(); c.moveTo(x, y); c.lineTo(x, y + dir * 14); c.moveTo(x - 3.5, y + dir * 10); c.lineTo(x, y + dir * 14); c.lineTo(x + 3.5, y + dir * 10); c.stroke();
        }
        c.globalAlpha = 1;
      }
      c.restore();
    }

    // ---- loop and input ----
    function frame(ts) {
      if (!s.running) return;
      var dt = last ? (ts - last) / 1000 : 0;
      last = ts;
      step(dt);
      draw();
      if (s.running) raf = requestAnimationFrame(frame);
    }
    function pointerY(e) { var r = canvas.getBoundingClientRect(); return ((e.clientY - r.top) / r.height) * H; }
    function onPointer(e) {
      if (e.pointerType === 'mouse' || e.buttons || e.type === 'pointerdown') setTarget(pointerY(e));
      if (e.type === 'pointerdown' && canvas.setPointerCapture) { try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* fine */ } }
    }
    function onKey(e) {
      var down = e.type === 'keydown', k = e.key;
      if (k === 'ArrowUp' || k === 'w' || k === 'W') { keys.up = down; e.preventDefault(); }
      else if (k === 'ArrowDown' || k === 's' || k === 'S') { keys.down = down; e.preventDefault(); }
    }
    canvas.addEventListener('pointerdown', onPointer);
    canvas.addEventListener('pointermove', onPointer);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);

    resize();
    return {
      start: function () { if (s.over || s.running) return; s.running = true; last = 0; if (!opts.manual) raf = requestAnimationFrame(frame); },
      pause: function () { if (!s.running) return; s.running = false; cancelAnimationFrame(raf); keys.up = keys.down = false; },
      resume: function () { if (s.over || s.running) return; s.running = true; last = 0; if (!opts.manual) raf = requestAnimationFrame(frame); },
      destroy: function () {
        s.running = false; s.over = true; cancelAnimationFrame(raf);
        canvas.removeEventListener('pointerdown', onPointer); canvas.removeEventListener('pointermove', onPointer);
        window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKey);
      },
      step: step, draw: draw, resize: resize, setTarget: setTarget,
      isRunning: function () { return s.running; },
      state: function () {
        return {
          t: s.t, caught: s.caught, lives: s.lives, over: s.over, won: s.won, W: W, H: H,
          shake: s.shake, fx: s.fx.filter(function (f) { return f.kind; }).map(function (f) { return { kind: f.kind, y: f.y }; }),
          sleigh: { x: s.sleigh.x, y: s.sleigh.y },
          gifts: s.gifts.map(function (g) { return { x: g.x, y: g.y, r: g.r }; }),
          obstacles: s.obs.map(function (o) { return { id: o.id, hit: !!o.hit, kind: o.kind, x: o.x, w: o.w, top: o.top, bottom: o.bottom }; }),
        };
      },
      forceWin: function () { if (s.over) return; s.caught = Math.max(s.caught, cfg.target); s.t = Math.max(s.t, cfg.minMs); end(true, 'target'); },
    };
  }

  window.SleighGame = Object.freeze({ LEVEL_CFG: LEVEL_CFG, create: create });

  // ---------------------------------------------------------------- page
  var R = window.SantaRules;
  var app = document.getElementById('app');
  if (!app || !R) return;

  var Q = new URLSearchParams(location.search);
  var TEST = Q.get('test') === '1' && /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  var SEED = TEST && Q.get('seed') != null ? Number(Q.get('seed')) : null;
  var NOW0 = TEST && Q.get('now') ? Date.parse(Q.get('now')) : NaN, T0 = Date.now();
  var now = function () { return isFinite(NOW0) ? NOW0 + (Date.now() - T0) : Date.now(); };
  var REDUCED = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  var me = document.currentScript || document.querySelector('script[data-api]');
  var API = (me && me.dataset.api) || '';
  var TICKET_KEY = 'tb_santa_ticket', PROGRESS_KEY = 'tb_santa_progress';
  var LV = {}; R.LEVELS.forEach(function (l) { LV[l.level] = l; });

  var $ = function (id) { return document.getElementById(id); };
  var screens = ['screen-start', 'screen-play', 'screen-win', 'screen-lose', 'screen-closed'];
  var status = null, statusDay = '', giftList = [], giftImgs = [], sprites = {}, game = null, run = null;
  var rupee = function (n) { return '₹' + Number(n).toLocaleString('en-IN'); };

  // Each screen change moves keyboard focus to the new screen (its heading, or the game itself), never to <body>
  // or a hidden element. Later steps (claim code, messages) may move it on again.
  var FOCUS = { 'screen-start': 'title', 'screen-play': 'game', 'screen-win': 'prize-title', 'screen-lose': 'lose-title', 'screen-closed': 'closed-title' };
  function show(id) {
    screens.forEach(function (s) { $(s).hidden = s !== id; });
    document.body.classList.toggle('playing', id === 'screen-play');
    window.scrollTo(0, 0);
    var f = $(FOCUS[id]); if (f) f.focus({ preventScroll: true });
  }
  function say(t) { $('live').textContent = t; }
  function store(k, v) { try { if (v == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (_) { /* private mode */ } }
  function progress() { try { return Math.max(0, Math.min(3, Number(localStorage.getItem(PROGRESS_KEY)) || 0)); } catch (_) { return 0; } }
  function setProgress(n) { try { if (n > progress()) localStorage.setItem(PROGRESS_KEY, String(n)); } catch (_) { /* fine */ } }

  // Window: 20–31 Dec IST (santa-rules.js), checked on every action, so a tab left open past the end closes.
  function windowState() {
    var day = R.istDay(now());
    return day < R.WINDOW.from ? 'before' : day > R.WINDOW.to ? 'after' : 'open';
  }
  function showClosed(which) {
    if (game) { game.destroy(); game = null; }
    if (which === 'before') {
      $('closed-title').textContent = "Santa's sleigh takes off on 20 December";
      $('closed-text').textContent = 'Come back then to fly, catch gifts and win money off your order. The shop is open now.';
    } else {
      $('closed-title').textContent = 'See you next Christmas';
      $('closed-text').textContent = "Santa's sleigh is resting until next year. Thank you for flying with us! The shop is open all year round.";
    }
    show('screen-closed');
  }
  function guard() { var w = windowState(); if (w !== 'open') { showClosed(w); return false; } return true; }

  function api(path, body) {
    var o = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {};
    return fetch(API + path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, ok: r.ok, body: j || {} }; });
    });
  }
  // ---- start screen ----
  function levelCopy(n) {
    var c = LEVEL_CFG[n];
    return 'Catch ' + c.target + ' gifts in ' + c.seconds + ' seconds' + (n === 1 ? '. Mind the chimneys: a bump costs a gift.' : n === 2 ? '. Dodge chimneys and clouds. A bump costs a gift and a life.' : '. Wind and snow! A bump costs a gift and a life.');
  }
  // Prizes are released per IST day (Worker /game/status: left = today, season = whole sale, lastDay). An older
  // status without `season` is read as season totals.
  function pacedToday(n) { return !!(status && status.season && !status.lastDay && status.season[n] > 0); }
  function moreTomorrow(n) { return pacedToday(n) && status.left && status.left[n] <= 0 && statusDay === R.istDay(now()); }
  function todayGoneCopy(n) {
    return "Today's " + rupee(LV[n].amount) + ' prizes are all claimed. New prizes come every day, so come back tomorrow! Your 10% Christmas discount still applies.';
  }
  function renderLevels() {
    var ol = $('levels'), done = progress();
    ol.textContent = '';
    [1, 2, 3].forEach(function (n) {
      var l = LV[n], c = LEVEL_CFG[n], li = document.createElement('li'), locked = n > done + 1;
      li.className = 'card level' + (locked ? ' locked' : '') + (n <= done ? ' cleared' : '');
      li.dataset.level = n;
      var left = status && status.left ? status.left[n] : null;
      li.innerHTML =
        '<div class="lv-head"><span class="lv-num">' + n + '</span><div><p class="label">Level ' + n + (n <= done ? ' · cleared' : '') + '</p>' +
        '<h2 class="lv-name">' + c.name + '</h2></div></div>' +
        '<p class="lv-goal">' + levelCopy(n) + '</p>' +
        '<p class="chip">' + rupee(l.amount) + ' off orders of ' + rupee(l.min) + '+</p>' +
        '<p class="left" data-left="' + n + '"></p>' +
        '<button class="btn ' + (locked ? 'btn-2' : 'btn-go') + '" type="button" data-play="' + n + '"' + (locked ? ' disabled' : '') + '>' +
        (locked ? 'Clear level ' + (n - 1) + ' first' : n <= done ? 'Play again' : 'Play') + '</button>';
      var lp = li.querySelector('.left'), paced = pacedToday(n);
      if (left == null) lp.hidden = true;
      else if (left <= 0) { lp.textContent = moreTomorrow(n) ? "Today's prizes are all claimed. More tomorrow!" : 'Prizes for this level are all claimed'; lp.classList.add('out'); }
      else lp.textContent = left + (left === 1 ? ' prize left' : ' prizes left') + (paced ? ' today' : '');
      ol.appendChild(li);
    });
  }
  app.addEventListener('click', function (e) {
    var b = e.target.closest('[data-play]');
    if (b && !b.disabled) play(Number(b.dataset.play));
  });

  function renderGiftRow() {
    var row = $('gift-row');
    row.textContent = '';
    giftImgs.slice(0, 6).forEach(function (im) {
      var i = document.createElement('img');
      i.src = im.src; i.alt = im.alt; i.width = 64; i.height = 64; i.loading = 'lazy';
      row.appendChild(i);
    });
  }

  // ---- play ----
  function hearts(n) {
    var el = $('hud-lives');
    if (n === Infinity) { el.hidden = true; return; }
    el.hidden = false; el.textContent = '';
    for (var i = 0; i < LEVEL_CFG[run.level].lives; i++) {
      var h = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      h.setAttribute('viewBox', '0 0 24 24'); h.setAttribute('class', 'heart' + (i < n ? '' : ' lost'));
      h.innerHTML = '<path d="M12 21s-7.5-4.6-9.6-9.3C.9 8.2 3 4.5 6.6 4.5c2.2 0 3.9 1.3 5.4 3.2 1.5-1.9 3.2-3.2 5.4-3.2 3.6 0 5.7 3.7 4.2 7.2C19.5 16.4 12 21 12 21z"/>';
      el.appendChild(h);
    }
    el.setAttribute('aria-label', n + ' lives left');
  }
  function bump(el) { if (REDUCED) return; el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }

  function play(level) {
    if (!guard()) return;
    loadStatus();                                   // prizes are released per IST day: read today's count for this run
    if (game) { game.destroy(); game = null; }
    var cfg = LEVEL_CFG[level];
    run = { level: level, token: null, tokenP: null, ended: false };
    show('screen-play');
    $('hud-caught').textContent = '0'; $('hud-target').textContent = cfg.target;
    $('hud-time').textContent = cfg.seconds;
    hearts(cfg.lives);
    $('stage-tip').textContent = level === 1 ? 'Catch the gifts. Bumping a chimney or cloud costs 1 gift.' : level === 2 ? 'Dodge chimneys and clouds: a bump costs 1 gift and 1 life.' : 'Arrows mean wind is coming. A bump costs 1 gift and 1 life.';
    $('paused').hidden = true; $('tada').hidden = true;
    var thisRun = run;
    run.tokenP = api('/game/start', { level: level }).then(function (r) {
      if (r.status === 410) { thisRun.closed = true; return null; }
      thisRun.token = r.ok && r.body.token ? r.body.token : null;
      return thisRun.token;
    }, function () { thisRun.netFail = true; return null; });
    var lastSec = -1;
    game = create($('game'), cfg, {
      seed: SEED, reduced: REDUCED, images: giftImgs, sprites: sprites,
      onCaught: function (n) { $('hud-caught').textContent = n; bump($('hud-caught').parentNode); },
      onCrash: function (n, caught, lost) {
        hearts(n);
        $('hud-caught').textContent = caught;
        var pill = $('hud-caught').parentNode;
        say(lost ? 'Bump! Minus one gift. ' + caught + ' now.' : 'Bump!' + (n !== Infinity ? ' ' + n + (n === 1 ? ' life' : ' lives') + ' left.' : ''));
        if (!REDUCED) { pill.classList.remove('hit'); void pill.offsetWidth; pill.classList.add('hit'); }
      },
      onTick: function (t) {
        var left = Math.max(0, Math.ceil(cfg.seconds - t.ms / 1000));
        if (left !== lastSec) { lastSec = left; $('hud-time').textContent = left; }
      },
      onEnd: function (res) { onEnd(thisRun, res); },
    });
    countdown(function () { if (game && run === thisRun && !thisRun.ended) game.start(); });
  }

  function countdown(done) {
    var el = $('countdown'), n = 3;
    $('count-tip').textContent = matchMedia('(pointer: coarse)').matches ? 'Drag up and down to steer' : 'Move the mouse or press ↑ ↓ to steer';
    el.hidden = false;
    (function tick() {
      if (!run || run.ended) { el.hidden = true; return; }
      if (document.hidden) { n = 3; return void setTimeout(tick, 250); }   // a hidden tab never starts a run; count again on return
      $('count-num').textContent = n > 0 ? n : 'Go!';
      if (n < 0) { el.hidden = true; return done(); }
      n--;
      setTimeout(tick, TEST ? 120 : 650);
    })();
  }

  function onEnd(thisRun, res) {
    thisRun.ended = true;
    thisRun.res = res;
    $('countdown').hidden = true;
    if (!res.won) return lose(thisRun, res);
    setProgress(thisRun.level);
    say('Level ' + thisRun.level + ' cleared! TADA!');
    $('tada').hidden = false;
    setTimeout(function () { if (run === thisRun) claimTicket(thisRun); }, TEST ? 50 : 1100);
  }

  function lose(thisRun, res) {
    if (game) { game.destroy(); game = null; }
    var cfg = LEVEL_CFG[thisRun.level];
    $('lose-kicker').textContent = 'Level ' + thisRun.level + ' · ' + cfg.name;
    $('lose-title').textContent = res.reason === 'crash' ? 'Bump! Out of lives' : 'So close!';
    $('lose-text').textContent = 'You caught ' + res.caught + ' of ' + cfg.target + ' gifts. Have another go!';
    show('screen-lose');
    say($('lose-title').textContent + ' ' + $('lose-text').textContent);
  }

  // POST /game/clear → ticket (sessionStorage) → prize card.
  function claimTicket(thisRun) {
    if (!guard()) return;
    var res = thisRun.res;
    thisRun.tokenP.then(function (token) {
      if (thisRun.closed) return showClosed(windowState() === 'before' ? 'before' : 'after');
      if (!token) return prize(thisRun, thisRun.netFail && navigator.onLine === false ? 'offline' : 'nostart');
      return api('/game/clear', { token: token, caught: res.caught, ms: res.ms }).then(function (r) {
        if (r.ok && r.body.ticket) {
          thisRun.ticket = r.body.ticket;
          store(TICKET_KEY, JSON.stringify({ level: thisRun.level, ticket: r.body.ticket, at: Date.now() }));
          return prize(thisRun, 'ok');
        }
        return prize(thisRun, r.status >= 500 ? 'retry' : 'nocount');
      }, function () { return prize(thisRun, 'retry'); });
    });
  }

  function prize(thisRun, how, quiet) {
    // A "0 left" read on an earlier IST day says nothing about today (prizes are released daily): then only a season
    // total of 0 counts, and the claim's own answer (409 sold-out, today) decides.
    var n = thisRun.level, l = LV[n], fresh = statusDay === R.istDay(now());
    var soldOut = !!(status && (fresh ? status.left && status.left[n] <= 0 : status.season && status.season[n] <= 0));
    if (game) { game.destroy(); game = null; }
    var card = $('prize');
    card.dataset.level = n;
    card.dataset.state = how;
    var ok = how === 'ok' && !soldOut, nextLeft = n < 3 && !(status && status.left && status.left[n + 1] <= 0);
    $('prize-kicker').textContent = 'Level ' + n + ' cleared';
    $('prize-amount').textContent = rupee(l.amount) + ' off';
    // Only a prize that can be claimed is celebrated: otherwise no amount badge and no "you unlocked".
    $('prize-amount').hidden = !ok;
    $('prize-title').textContent = ok ? 'You unlocked ' + rupee(l.amount) + ' off orders of ' + rupee(l.min) + '+'
      : how === 'ok' ? 'Great flying! TADA!' : 'Nice flying!';
    // Sold out: the budgets are for the whole sale, so no "try again tomorrow".
    $('prize-copy').textContent = ok ? (n < 3 ? 'Stop here and keep ' + rupee(l.amount) + ' off, or play on for more. TADA!'
      : 'You flew through the snowstorm! The biggest prize is yours. TADA!')
      : how === 'ok' && moreTomorrow(n) ? todayGoneCopy(n) + (nextLeft ? ' Level ' + (n + 1) + ' still has prizes today.' : '')
      : how === 'ok' ? 'All ' + rupee(l.amount) + ' prizes have been claimed. Your 10% Christmas discount still applies.' +
        (nextLeft ? ' Level ' + (n + 1) + ' still has prizes.' : '')
      : '';
    var note = $('prize-note');
    note.hidden = how === 'ok';
    note.textContent = how === 'offline' ? "You're offline, so this win can't be checked yet. Connect to the internet and play the level again to win the prize."
      : how === 'nostart' ? "Couldn't reach Santa's workshop, so this win can't be checked. Please play the level again to win the prize."
      : how === 'retry' ? "Couldn't reach Santa's workshop to check this win. Tap Try again."
      : how === 'nocount' ? "That run didn't count, so there's no prize this time. Please play the level again."
      : '';
    $('prize-one').hidden = !ok;
    $('prize-copy').hidden = !$('prize-copy').textContent;
    $('claim').hidden = !ok;
    $('retry-clear').hidden = how !== 'retry';
    $('next-level').hidden = n >= 3;
    // DESIGN.md: moving on gives up the smaller prize (one prize per phone). Said plainly under the button.
    $('prize-forgo').textContent = 'Playing on gives up this ' + rupee(l.amount) + ' prize.';
    $('prize-forgo').hidden = !(ok && n < 3);
    card.classList.remove('claimed');
    $('win-levels').hidden = !(n >= 3 || how === 'offline' || how === 'nostart' || how === 'nocount');
    $('claim-slot').hidden = true;
    $('claim-slot').textContent = '';
    show('screen-win');
    card.classList.remove('enter'); void card.offsetWidth; card.classList.add('enter');
    if (ok && !REDUCED && !quiet) confetti();
    say($('prize-title').textContent);
  }

  // ---- confetti (≤ 40 pieces, 900 ms) ----
  function confetti() {
    var box = $('confetti'), colors = ['#FFC63A', '#FF6B2C', '#23264A', '#D9A21F'];
    box.textContent = '';
    for (var i = 0; i < 36; i++) {
      var p = document.createElement('i');
      p.style.left = (5 + Math.random() * 90) + '%';
      p.style.background = colors[i % colors.length];
      p.style.setProperty('--dx', (Math.random() * 160 - 80).toFixed(0) + 'px');
      p.style.setProperty('--r', (Math.random() * 720 - 360).toFixed(0) + 'deg');
      p.style.animationDelay = (Math.random() * 120).toFixed(0) + 'ms';
      box.appendChild(p);
    }
    setTimeout(function () { box.textContent = ''; }, 1300);
  }

  // ---- buttons ----
  $('claim').addEventListener('click', function () {
    if (!guard()) return;
    var t = run && run.ticket ? { level: run.level, ticket: run.ticket } : null;
    if (!t) { try { t = JSON.parse(sessionStorage.getItem(TICKET_KEY) || 'null'); } catch (_) { /* fine */ } }
    document.dispatchEvent(new CustomEvent('santa:claim', { detail: { level: t ? t.level : run && run.level, ticket: t ? t.ticket : null } }));
    $('claim-slot').hidden = false;
  });
  $('retry-clear').addEventListener('click', function () { if (run) claimTicket(run); });
  // Playing on gives up an unclaimed prize: its ticket goes, so a reload doesn't offer it again.
  $('next-level').addEventListener('click', function () { store(TICKET_KEY, null); play(Math.min(3, Number($('prize').dataset.level) + 1)); });
  function toLevels() { if (game) { game.destroy(); game = null; } run = null; if (guard()) { renderLevels(); show('screen-start'); } }
  $('win-levels').addEventListener('click', toLevels);
  $('lose-levels').addEventListener('click', toLevels);
  $('quit-btn').addEventListener('click', toLevels);
  $('again-btn').addEventListener('click', function () { play(run ? run.level : 1); });
  function pause() { if (game && game.isRunning()) { game.pause(); $('paused').hidden = false; $('resume-btn').focus(); } }
  function resume() { if (!guard()) return; $('paused').hidden = true; if (game) game.resume(); $('pause-btn').focus(); }
  // While paused, Tab stays inside the pause card (Keep flying ↔ All levels).
  $('paused').addEventListener('keydown', function (e) {
    if (e.key !== 'Tab') return;
    var a = $('resume-btn'), b = $('quit-btn');
    if (e.shiftKey ? document.activeElement === a : document.activeElement === b) { e.preventDefault(); (e.shiftKey ? b : a).focus(); }
  });
  $('pause-btn').addEventListener('click', pause);
  $('resume-btn').addEventListener('click', resume);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) pause();
    else if (statusDay && statusDay !== R.istDay(now())) loadStatus();   // back on a new IST day: new prizes
  });
  window.addEventListener('keydown', function (e) { if ((e.key === 'Escape' || e.key === 'p' || e.key === 'P') && !$('screen-play').hidden) { if ($('paused').hidden) pause(); else resume(); } });
  window.addEventListener('resize', function () { if (game) game.resize(); });

  // ---- claim: grown-up phone gate in #claim-slot → POST /game/claim → Santa code ----
  // The phone is sent once to /game/claim (normalised) and kept nowhere: localStorage['tb-santa'] holds only
  // { code, level, amount, min } for the checkout. The ticket stays in sessionStorage until a code is issued, so
  // "Try again" after a failure never means replaying the level.
  var SANTA_KEY = 'tb-santa';
  var GATE_LABEL = 'Grown-ups: enter your mobile to save this prize';
  var BAD_PHONE = 'Please enter an Indian mobile number (10 digits, starting with 6, 7, 8 or 9), like 98765 43210.';
  var TICKET_MS = 2 * 3600e3 - 60e3;   // the Worker honours a ticket for 2 h (game.js TICKET_HOURS); a minute's margin
  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }
  function patchTicket(f) { var t = storedTicket(); if (t) { f(t); store(TICKET_KEY, JSON.stringify(t)); } }
  function markTried(ticket) { patchTicket(function (t) { if (t.ticket === ticket) t.tried = true; }); }
  function wasTried(ticket) { var t = storedTicket(); return !!(t && t.ticket === ticket && t.tried); }
  function markDone() { patchTicket(function (t) { t.done = true; }); }
  // Reload after a failed claim: an unclaimed ticket (under 2 h old) brings back its prize card, no replay.
  function resumeClaim() {
    var t = storedTicket();
    if (!t || !t.ticket || t.done || !LV[t.level] || !(Date.now() - Number(t.at) < TICKET_MS)) { if (t && !t.done) store(TICKET_KEY, null); return false; }
    run = { level: t.level, ticket: t.ticket, ended: true };
    prize(run, 'ok', true);
    return true;
  }
  function storedTicket() { try { return JSON.parse(sessionStorage.getItem(TICKET_KEY) || 'null'); } catch (_) { return null; } }

  function mountGate(detail) {
    var slot = $('claim-slot'), level = Number(detail && detail.level) || Number($('prize').dataset.level);
    var ticket = (detail && detail.ticket) || ((storedTicket() || {}).level === level ? storedTicket().ticket : null);
    slot.textContent = '';
    slot.hidden = false;
    $('claim').hidden = true;
    var acts = $('prize').querySelector('.actions');
    if (slot.nextElementSibling !== acts) acts.parentNode.insertBefore(slot, acts);   // gate first, other choices after
    var form = el('form', { class: 'gate', id: 'gate', novalidate: '' });
    form.appendChild(el('label', { for: 'gate-phone', class: 'gate-label' }, GATE_LABEL));
    var input = el('input', { id: 'gate-phone', name: 'tel', type: 'tel', autocomplete: 'tel', inputmode: 'numeric',
      placeholder: '98765 43210', maxlength: '20', 'aria-describedby': 'gate-note gate-err' });
    form.appendChild(input);
    var note = el('p', { id: 'gate-note', class: 'gate-note' },
      'We only use this number to link the prize to you. It is deleted after 31 Jan 2027. ');
    note.appendChild(el('a', { href: '/policies#christmas-game' }, 'Privacy'));
    form.appendChild(note);
    var err = el('p', { id: 'gate-err', class: 'gate-err', 'aria-live': 'assertive' });
    form.appendChild(err);
    var go = el('button', { id: 'gate-go', class: 'btn btn-go', type: 'submit' }, 'Save my prize');
    form.appendChild(go);
    slot.appendChild(form);
    input.focus();
    if (!ticket) return claimDone(level, "This win can't be claimed any more. Please play the level again.", true);

    function fail(msg) { err.textContent = msg; input.setAttribute('aria-invalid', 'true'); input.focus(); }
    input.addEventListener('input', function () { if (input.getAttribute('aria-invalid')) { input.removeAttribute('aria-invalid'); err.textContent = ''; } });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (go.getAttribute('aria-disabled') === 'true') return;
      if (!guard()) return;
      var phone = R.normPhone(input.value);
      if (!phone) return fail(BAD_PHONE);
      err.textContent = '';
      input.removeAttribute('aria-invalid');
      // aria-disabled, not disabled: a disabled button drops keyboard focus to <body>.
      go.setAttribute('aria-disabled', 'true'); form.setAttribute('aria-busy', 'true'); go.textContent = 'Saving…';
      var settle = function () { go.removeAttribute('aria-disabled'); form.removeAttribute('aria-busy'); };
      // A failed try may still have saved the code (reply lost): the retry then comes back existing:true for this
      // same win, and is shown as a normal success. Kept on the stored ticket so it survives a reload too.
      var retry = function () { markTried(ticket); settle(); go.textContent = 'Try again'; err.textContent = "Couldn't save your prize. Check your connection and tap Try again."; go.focus(); };
      api('/game/claim', { ticket: ticket, phone: phone }).then(function (r) {
        phone = null;
        var b = r.body || {};
        if (r.ok && b.code) return claimWon(b, b.existing && Number(b.level) === level && wasTried(ticket));
        settle();
        if (r.status === 410) return showClosed(windowState() === 'before' ? 'before' : 'after');
        if (r.status === 422 && b.error === 'phone') { go.textContent = 'Save my prize'; return fail(BAD_PHONE); }
        if (r.status === 409 && b.error === 'sold-out') {
          if (status && status.left) status.left[level] = 0;
          $('prize-amount').hidden = true;
          $('prize-title').textContent = 'Great flying! TADA!';
          if (b.today) return claimDone(level, 'Sorry! ' + todayGoneCopy(level) + (level < 3 ? ' You can still play the next level.' : ''), false);
          return claimDone(level, 'Sorry! All ' + rupee(LV[level].amount) + ' prizes for this level have just been claimed. Your 10% Christmas discount still applies.' +
            (level < 3 ? ' You can still play the next level.' : ''), false);
        }
        if (r.status === 429 && b.error === 'too-many') {
          $('prize-amount').hidden = true;
          return claimDone(level, "Lots of prizes have been saved from this internet connection today, so this one can't be saved." +
            (R.istDay(now()) < R.WINDOW.to ? ' Please play again tomorrow.' : ''), true);
        }
        if (r.status === 409 && b.error === 'ticket-used') {
          store(TICKET_KEY, null);
          return claimDone(level, 'This prize has already been saved to another number. One prize per win.', true);
        }
        if (r.status === 422) {
          store(TICKET_KEY, null);
          return claimDone(level, "This win is too old to claim. Please play the level again.", true);
        }
        if (r.status >= 500 || r.status === 429) return retry();
        return claimDone(level, "Sorry, this prize can't be saved. Please play the level again.", true);
      }, function () { phone = null; retry(); });
    });
  }

  // No code: replace the gate with a short message; offer the other ways on.
  function claimDone(level, msg, again) {
    var slot = $('claim-slot');
    slot.textContent = '';
    var p = el('p', { id: 'claim-msg', class: 'claim-msg', tabindex: '-1' }, msg);
    slot.appendChild(p);
    $('prize-copy').hidden = true;
    $('prize-forgo').hidden = true;
    $('next-level').hidden = level >= 3;
    $('win-levels').hidden = !(level >= 3 || again);
    p.focus();
    say(msg);
  }

  function claimWon(b, sameWin) {
    var l = LV[b.level] || {}, amount = Number(b.amount) || l.amount, min = Number(b.min) || l.min, level = Number(b.level);
    try { localStorage.setItem(SANTA_KEY, JSON.stringify({ code: b.code, level: level, amount: amount, min: min })); } catch (_) { /* private mode: code still shown */ }
    var other = b.existing && !sameWin;           // an earlier prize of this number, not this win
    if (!other) store(TICKET_KEY, null);
    else markDone();                              // kept for another number in this page, not offered again after reload
    var slot = $('claim-slot');
    slot.textContent = '';
    var box = el('div', { class: 'won' });
    box.appendChild(el('p', { id: 'claim-msg', class: 'won-head' }, other ? 'This number already has a prize: ' + b.code : 'TADA! Your Santa code'));
    var code = el('p', { id: 'santa-code', class: 'santa-code', tabindex: '-1' }, b.code);
    box.appendChild(code);
    var terms = el('p', { class: 'won-terms' }, rupee(amount) + ' off orders of ' + rupee(min) + '+ (item total after the 10% off). ' +
      'Use it at checkout with the same mobile number by 11:59 pm on 31 December. ');
    terms.appendChild(el('a', { href: '/policies#santa-terms' }, 'Offer terms'));
    box.appendChild(terms);
    var acts = el('div', { class: 'actions' });
    var copy = el('button', { id: 'copy-code', class: 'btn btn-win', type: 'button' }, 'Copy code');
    acts.appendChild(copy);
    acts.appendChild(el('a', { id: 'shop-now', class: 'btn btn-go', href: '/?santa=1' }, 'Shop now'));
    box.appendChild(acts);
    slot.appendChild(box);
    $('prize-copy').textContent = Number($('prize').dataset.level) < 3 ? 'Your prize is saved. Play on just for fun!' : 'Your prize is saved. TADA!';
    $('prize-one').hidden = false;
    $('prize-forgo').hidden = true;                // the prize is saved: playing on gives nothing up
    $('prize').classList.add('claimed');            // the code is now the one big yellow thing on the card
    copy.addEventListener('click', function () { copyText(b.code, copy); });
    code.focus();
    say((other ? 'This number already has a prize: ' : 'Your Santa code is ') + b.code.split('').join(' '));
  }

  function copyText(text, btn) {
    var done = function () { btn.textContent = 'Copied!'; say('Copied'); setTimeout(function () { btn.textContent = 'Copy code'; }, 2000); };
    var fallback = function () {
      var t = el('textarea', { readonly: '', 'aria-hidden': 'true' });
      t.value = text; t.style.position = 'fixed'; t.style.opacity = '0'; t.style.top = '0';
      document.body.appendChild(t); t.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (_) { /* old browser */ }
      document.body.removeChild(t); btn.focus();
      if (ok) done(); else { say('Select the code and copy it'); selectCode(); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  }
  function selectCode() {
    var c = $('santa-code'); if (!c || !window.getSelection) return;
    var r = document.createRange(); r.selectNodeContents(c);
    var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
  }

  document.addEventListener('santa:claim', function (e) { mountGate(e.detail); });

  // ---- Share the game: the page link only (never a code or a phone number) ----
  var SHARE_URL = 'https://www.tadaboo.com/christmas';
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-share]');
    if (!b) return;
    var label = b.textContent;
    var copied = function () { b.textContent = 'Link copied!'; say('Link copied'); setTimeout(function () { b.textContent = label; }, 2000); };
    var copyLink = function () {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(SHARE_URL).then(copied, function () { say(SHARE_URL); b.textContent = SHARE_URL; });
      else { say(SHARE_URL); b.textContent = SHARE_URL; }
    };
    if (navigator.share) navigator.share({ title: "Santa's Sleigh Run · TadaBoo", url: SHARE_URL }).catch(function (err) { if (!err || err.name !== 'AbortError') copyLink(); });
    else copyLink();
  });

  // ---- load: sprites, gift photos (xmas-gifts.json), prizes left ----
  function loadImg(src, alt) {
    return new Promise(function (ok) {
      var im = new Image(); im.decoding = 'async'; im.alt = alt || '';
      im.onload = function () { ok(im); }; im.onerror = function () { ok(null); };
      im.src = src;
    });
  }
  function shuffle(a, r) { for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(r() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; } return a; }

  ['sleigh', 'cloud', 'chimney'].forEach(function (k) { loadImg('img/xmas/' + k + '.svg').then(function (im) { if (im) sprites[k] = im; }); });

  var w0 = windowState();
  if (w0 !== 'open') { showClosed(w0); return; }
  renderLevels();
  resumeClaim();

  fetch('xmas-gifts.json').then(function (r) { return r.json(); }).then(function (j) {
    giftList = (j && j.gifts) || [];
    var pick = shuffle(giftList.slice(), SEED != null ? mulberry32(SEED) : Math.random).slice(0, 10);
    return Promise.all(pick.map(function (g) { return loadImg(g.img, g.name); }));
  }).then(function (ims) { giftImgs = ims.filter(Boolean); renderGiftRow(); }).catch(function () { /* plain boxes instead */ });

  function loadStatus() {
    if (!API) return;
    var day = R.istDay(now());
    api('/game/status').then(function (r) {
      if (!r.ok) return;
      status = r.body; statusDay = day;
      if (status.open === false) { var w = windowState(); return showClosed(w === 'before' ? 'before' : 'after'); }
      if ($('screen-start').hidden === false) renderLevels();
    }, function () { /* offline: play anyway; a stale count never hides a claim (prize()) */ });
  }
  loadStatus();

  if (TEST) {
    window.__sleigh = {
      forceWin: function () { if (game) game.forceWin(); },
      game: function () { return game; },
      state: function () { return game ? game.state() : null; },
      giftSrcs: function () { return giftImgs.map(function (im) { return im.src; }); },
      giftList: function () { return giftList; },
      now: now, cfg: LEVEL_CFG, TICKET_KEY: TICKET_KEY,
      setNow: function (iso) { NOW0 = Date.parse(iso); T0 = Date.now(); },
    };
  }
})();
