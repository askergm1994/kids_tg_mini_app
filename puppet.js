// Live cut-out characters: PNG/WebP parts + the voice file. The mouth follows the voice
// (analysed in the browser when a line is first needed), plus blinking, sway and gestures.
// Puppet.attach(canvas, "ghost", {audio, crop: "full"|"portrait", cheer}) / Puppet.detach(canvas)
const Puppet = (() => {
  const FPS = 30;
  const clamp = (n, a = 0, b = 1) => Math.max(a, Math.min(b, n));
  const mix = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
  const deg = d => d * Math.PI / 180;
  let RIGS = null;
  const views = new Map();
  const lipCache = new Map();
  let actx = null;

  async function load(url = "media/characters/rig/rigs.json") {
    RIGS = await fetch(url).then(r => r.json());
    await Promise.all(Object.values(RIGS).flatMap(rig => rig.parts.map(p => new Promise(res => {
      const im = new Image(); im.onload = im.onerror = res; im.src = p.src; p.img = im;
      if (p.face) { p.cv = document.createElement("canvas"); p.cv.width = p.w; p.cv.height = p.h; }
    }))));
  }

  // ---------- voice analysis: mouth opening and shape, 30 values per second ----------
  function lips(src) {
    if (!src) return Promise.resolve(null);
    if (lipCache.has(src)) return lipCache.get(src);
    const job = (async () => {
      try {
        const buf = await fetch(src).then(r => r.arrayBuffer());
        actx = actx || new (window.AudioContext || window.webkitAudioContext)();
        const audio = await new Promise((res, rej) => { const p = actx.decodeAudioData(buf, res, rej); if (p && p.then) p.then(res, rej); });
        const d = audio.getChannelData(0), sr = audio.sampleRate, step = sr / FPS, n = Math.ceil(d.length / step);
        const cut = [220, 760, 2200, 4300].map(hz => 1 - Math.exp(-2 * Math.PI * hz / sr));
        const band = [0, 0, 0, 0], raw = [];
        for (let f = 0; f < n; f++) {
          let lo = 0, fo = 0, up = 0, na = 0; const s0 = Math.floor(f * step), s1 = Math.min(d.length, Math.floor((f + 1) * step));
          for (let i = s0; i < s1; i++) {
            const v = d[i];
            band[0] += cut[0] * (v - band[0]); band[1] += cut[1] * (v - band[1]); band[2] += cut[2] * (v - band[2]); band[3] += cut[3] * (v - band[3]);
            lo += band[0] * band[0]; const a = band[1] - band[0], b = band[2] - band[1], c = band[3] - band[2];
            fo += a * a; up += b * b; na += c * c;
          }
          const k = Math.max(1, s1 - s0);
          raw.push([Math.sqrt((lo + fo + up) / k), fo / k, up / k, na / k]);
        }
        let peak = 1e-6; for (const r of raw) peak = Math.max(peak, r[0]);
        const open = new Float32Array(n), round = new Float32Array(n), level = new Float32Array(n);
        let env = 0, shape = .5;
        for (let f = 0; f < n; f++) {
          const r = raw[Math.min(n - 1, f + 1)];
          const target = smooth(.05, .55, r[0] / peak);
          env = mix(env, target, target > env ? .75 : .55);
          const rr = clamp(.5 + Math.log((r[1] + 1e-6) / (r[2] + 1e-6)) * .25);
          const cons = clamp(r[3] / (r[1] + r[2] + 1e-6) * 3);
          shape = mix(shape, rr, .5);
          open[f] = env * (1 - .4 * cons); round[f] = shape; level[f] = target;
        }
        return { open, round, level, n };
      } catch (e) { return null; }
    })();
    lipCache.set(src, job);
    return job;
  }

  function attach(cv, who, o = {}) {
    if (!RIGS || !RIGS[who]) return;
    const v = views.get(cv) || {};
    Object.assign(v, { cv, rig: RIGS[who], who, crop: o.crop || "full", audio: o.audio || null, cheer: o.cheer ? performance.now() : 0,
      seed: v.seed || Math.random() * 10, lvl: v.lvl || 0, lip: null, src: null });
    views.set(cv, v);
    if (!loopOn) { loopOn = true; requestAnimationFrame(loop); }
  }
  function detach(cv) { views.delete(cv); }
  function cheer(cv) { const v = views.get(cv); if (v) v.cheer = performance.now(); }

  // ---------- face ----------
  function mouthPath(ctx, M, o, r) {
    const os = smooth(.03, .85, o);
    const hw = M.hw * (1 - .3 * r * os) * (1 + .04 * (1 - r) * os);
    const depth = M.depth * Math.pow(hw / M.hw, .7);
    const curve = u => depth * (1 - Math.pow(Math.abs(u), M.exp));
    const upper = u => curve(u) * (1 - M.lift * os) - 1.5 * os;
    const lower = u => curve(u) + os * (M.open + 8 * r) * Math.pow(1 - u * u, .85 - .35 * r);
    ctx.beginPath();
    for (let i = 0; i <= 32; i++) { const u = -1 + i / 16; i ? ctx.lineTo(u * hw, upper(u)) : ctx.moveTo(u * hw, upper(u)); }
    for (let i = 32; i >= 0; i--) { const u = -1 + i / 16; ctx.lineTo(u * hw, lower(u)); }
    ctx.closePath();
    return { os, hw, upper, lower };
  }
  function drawMouth(ctx, M, o, r) {
    ctx.save(); ctx.translate(M.cx, M.cy); ctx.rotate(deg(M.angle || 0));
    let m = mouthPath(ctx, M, o, r);
    if (m.os < .04 && M.lip) { ctx.restore(); return; }  // closed under the mustache
    ctx.save();
    if (M.shadow) { ctx.shadowColor = M.shadow; ctx.shadowBlur = 7; ctx.shadowOffsetY = 3; }
    ctx.fillStyle = M.in1; ctx.fill(); ctx.restore();
    if (m.os > .04) {
      ctx.save(); mouthPath(ctx, M, o, r); ctx.clip();
      const top = m.upper(0), bot = m.lower(0);
      const g = ctx.createLinearGradient(0, top, 0, bot); g.addColorStop(0, M.in1); g.addColorStop(1, M.in2);
      ctx.fillStyle = g; ctx.fillRect(-m.hw - 10, top - 20, 2 * m.hw + 20, bot - top + 40);
      ctx.fillStyle = M.tongue;
      ctx.beginPath(); ctx.ellipse(4, bot + 2, m.hw * .52, 6 + 16 * m.os, 0, 0, 7); ctx.fill();
      if (M.teeth && m.os > .22) {
        const th = 3 + 8 * smooth(.22, .9, m.os) * (M.hw / 79 + .4);
        ctx.fillStyle = M.teeth; ctx.beginPath();
        for (let i = 0; i <= 20; i++) { const u = -.62 + 1.24 * i / 20; i ? ctx.lineTo(u * m.hw, m.upper(u) - 2) : ctx.moveTo(u * m.hw, m.upper(u) - 2); }
        for (let i = 20; i >= 0; i--) { const u = -.62 + 1.24 * i / 20; ctx.lineTo(u * m.hw, m.upper(u) + th * (1 - u * u * .8)); }
        ctx.closePath(); ctx.fill();
      }
      ctx.restore();
    }
    mouthPath(ctx, M, o, r);
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    if (M.lip) { ctx.lineWidth = 5; ctx.strokeStyle = M.lip; ctx.stroke(); ctx.lineWidth = 1.5; ctx.strokeStyle = M.line; ctx.stroke(); }
    else { ctx.lineWidth = M.lineW; ctx.strokeStyle = M.line; ctx.stroke(); }
    ctx.restore();
  }
  function drawLids(ctx, rig, up, low) {
    for (const e of rig.eyes) {
      if (up < .01 && low < .01) continue;
      ctx.save();
      ctx.beginPath(); ctx.ellipse(e.cx, e.cy, e.rx + 1.5, e.ry + 1.5, 0, 0, 7); ctx.clip();
      const g = ctx.createLinearGradient(0, e.cy - e.ry, 0, e.cy + e.ry);
      g.addColorStop(0, rig.lid[0]); g.addColorStop(.6, rig.lid[1]); g.addColorStop(1, rig.lid[2]);
      ctx.fillStyle = g; ctx.strokeStyle = rig.lidLine; ctx.lineWidth = Math.max(2, e.ry * .06);
      if (up > .01) {
        const y = e.cy - e.ry + 2 * e.ry * up * 1.02;
        ctx.beginPath(); ctx.ellipse(e.cx, y - e.ry * 1.25, e.rx * 1.5, e.ry * 1.25, 0, 0, 7); ctx.fill(); ctx.stroke();
      }
      if (low > .01) {
        const y = e.cy + e.ry - 2 * e.ry * low;
        ctx.lineWidth *= .7;
        ctx.beginPath(); ctx.ellipse(e.cx, y + e.ry * 1.4, e.rx * 1.6, e.ry * 1.4, 0, 0, 7); ctx.fill(); ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ---------- motion ----------
  const key = keys => t => {
    if (t <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < keys.length; i++) if (t <= keys[i][0]) { const [t0, v0] = keys[i - 1], [t1, v1] = keys[i]; return mix(v0, v1, smooth(0, 1, (t - t0) / (t1 - t0))); }
    return keys[keys.length - 1][1];
  };
  const cheerArm = key([[0, 0], [.1, -7], [.36, 1], [.95, .93], [1.4, .45], [2.4, .25], [3, 0]]);
  const cheerJump = key([[0, 0], [.1, 9], [.3, -42], [.5, -12], [.62, 7], [.78, -2], [.9, 0]]);
  const cheerSq = key([[0, 0], [.1, -.035], [.28, .03], [.48, 0], [.62, -.03], [.78, .006], [.9, 0]]);
  const cheerWig = key([[0, 0], [.35, 1], [.9, 1], [1.3, .2], [2, 0]]);
  function pose(v, t, lvl) {
    const c = v.cheer ? (performance.now() - v.cheer) / 1000 : 99, s = v.seed;
    const P = { dx: 0, dy: 0, rot: 0, sx: 1, sy: 1, parts: {}, up: 0, low: 0, wave: 0 };
    const blinkT = (t + s) % 3.4; P.up = Math.max(Math.exp(-(((blinkT - .2) / .055) ** 2)), 0);
    const ch = c < 3 ? 1 : 0;
    if (v.rig.motion === "snowman") {
      P.rot = deg(1.1 * Math.sin(t * 2.3) + .5 * Math.sin(t * 3.7 + 1));
      const sq = cheerSq(c) + .012 * lvl * Math.sin(t * 9);
      P.sx = 1 - sq * .8; P.sy = 1 + sq; P.dy = cheerJump(c) - 5 * lvl;
      const up = cheerArm(c) * 108, wig = cheerWig(c) * 9 * Math.sin(t * 20);
      P.parts.armL = { rot: deg(up + wig + 5 + 12 * lvl + 4 * Math.sin(t * 2.6)) };
      P.parts.armR = { rot: -deg(up * .93 + wig + 5 + 12 * lvl + 4 * Math.sin(t * 2.2 + 1)) };
      P.parts.head = { rot: deg(2.2 * Math.sin(t * 1.7) + 2.5 * lvl * Math.sin(t * 4.3)), dy: -2.5 * lvl + 2 * lvl * Math.sin(t * 9) };
      P.low = .12 + .25 * ch * cheerWig(c);
    } else if (v.rig.motion === "ghost") {
      P.dy = 12 * Math.sin(t * 1.6) + cheerJump(c) * .8 - 4 * lvl; P.rot = deg(2.5 * Math.sin(t * 1.1) + 1.5 * lvl * Math.sin(t * 5));
      const sq = cheerSq(c) + .015 * lvl * Math.sin(t * 8); P.sx = 1 - sq * .8; P.sy = 1 + sq;
      const up = cheerArm(c) * 35, wig = cheerWig(c) * 10 * Math.sin(t * 18);
      P.parts.armL = { rot: deg(up + wig + 6 * Math.sin(t * 2.1) + 14 * lvl * Math.sin(t * 5.3)) };
      P.parts.armR = { rot: -deg(up + wig + 6 * Math.sin(t * 1.9 + 1) + 14 * lvl * Math.sin(t * 4.7 + 1)) };
      P.wave = 1; P.low = .1 + .25 * ch * cheerWig(c);
    } else {
      P.rot = deg(.8 * Math.sin(t * 1.3) + .6 * lvl * Math.sin(t * 3.9)); P.sy = 1 + .006 * Math.sin(t * 2.2) + cheerSq(c) * .5; P.sx = 1 - cheerSq(c) * .3;
      P.dy = cheerJump(c) * .35 - 3 * lvl;
      P.parts.armL = { rot: deg(2 + 3 * Math.sin(t * 1.9) + 7 * lvl * Math.sin(t * 4.1) + cheerArm(c) * 25) };
      P.low = .05;
    }
    return P;
  }

  // ---------- drawing ----------
  let loopOn = false;
  function loop() {
    if (!views.size) { loopOn = false; return; }
    const now = performance.now() / 1000;
    for (const v of views.values()) {
      if (!v.cv.isConnected) { views.delete(v.cv); continue; }
      if (!v.cv.offsetParent && v.cv.getClientRects().length === 0) continue;
      draw(v, now);
    }
    requestAnimationFrame(loop);
  }
  function draw(v, now) {
    const cv = v.cv, rig = v.rig, dpr = Math.min(2, devicePixelRatio || 1);
    const cw = Math.round(cv.clientWidth * dpr), ch = Math.round(cv.clientHeight * dpr);
    if (!cw || !ch) return;
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
    const ctx = cv.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cw, ch);
    // voice -> mouth
    const list = Array.isArray(v.audio) ? v.audio : [v.audio];
    const a = list.find(x => x && !x.paused && !x.ended && x.currentTime > 0) || list[0];
    let open = 0, round = .5, level = 0;
    if (a && a.currentSrc && v.src !== a.currentSrc) { v.src = a.currentSrc; v.lip = null; lips(a.getAttribute("src") || a.currentSrc).then(l => { if (v.src === a.currentSrc) v.lip = l; }); }
    const speaking = a && !a.paused && !a.ended && a.currentTime > 0;
    if (speaking) {
      if (v.lip) { const f = Math.min(v.lip.n - 1, Math.floor(a.currentTime * FPS)); open = v.lip.open[f]; round = v.lip.round[f]; level = v.lip.level[f]; }
      else { open = .35 + .3 * Math.sin(now * 17) * Math.sin(now * 5.3); level = .5; }
    }
    v.lvl = mix(v.lvl, level, level > v.lvl ? .2 : .08);
    const P = pose(v, now, v.lvl);
    // framing
    const box = v.crop === "portrait" ? rig.portrait : (rig.box || [0, 0, rig.w, rig.h]);
    const k = v.crop === "portrait" ? Math.max(cw / box[2], ch / box[3]) : Math.min(cw / box[2], ch / box[3]);
    const ox = (cw - box[2] * k) / 2 - box[0] * k, oy = v.crop === "portrait" ? (ch - box[3] * k) / 2 - box[1] * k : ch - box[3] * k - box[1] * k;
    ctx.setTransform(k, 0, 0, k, ox, oy);
    const [bx, by] = rig.base;
    ctx.translate(bx + P.dx, by + P.dy); ctx.rotate(P.rot); ctx.scale(P.sx, P.sy); ctx.translate(-bx, -by);
    ctx.imageSmoothingQuality = "high";
    for (const p of rig.parts) {
      if (p.overlay) continue;
      let img = p.img;
      if (p.face) {
        const f = p.cv.getContext("2d");
        f.setTransform(1, 0, 0, 1, 0, 0); f.clearRect(0, 0, p.w, p.h); f.drawImage(p.img, 0, 0, p.w, p.h);
        f.translate(-p.x, -p.y);
        drawLids(f, rig, P.up, P.low * (1 - P.up));
        drawMouth(f, rig.mouth, (rig.mouth.rest || 0) * (1 - open) + open, round);
        for (const o of rig.parts) if (o.overlay) f.drawImage(o.img, o.x, o.y, o.w, o.h);
        img = p.cv;
      }
      const T = P.parts[p.id];
      ctx.save();
      if (T) { const [px, py] = p.pivot; ctx.translate(px + (T.dx || 0), py + (T.dy || 0)); ctx.rotate(T.rot || 0); ctx.translate(-px, -py); }
      if (p.wave && P.wave) {
        const S = 6;
        for (let y = 0; y < p.h; y += S) {
          const gy = p.y + y, amp = 3 + 16 * smooth(650, 1350, gy);
          const off = amp * Math.sin(now * 2.4 - gy * .011 + v.seed);
          ctx.drawImage(img, 0, y, p.w, Math.min(S + 1, p.h - y), p.x + off, gy, p.w, Math.min(S + 1, p.h - y));
        }
      } else ctx.drawImage(img, p.x, p.y, p.w, p.h);
      ctx.restore();
    }
  }

  return { load, attach, detach, cheer, lips, get rigs() { return RIGS; } };
})();
