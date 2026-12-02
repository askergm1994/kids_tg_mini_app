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
      if (p.mesh) buildMesh(p);
    }))));
  }

  // ---------- soft mesh: the whole picture on a grid, bones bend it smoothly (no cut pieces) ----------
  function buildMesh(p) {
    const M = p.mesh, c = M.cell, nx = Math.ceil(p.w / c) + 1, ny = Math.ceil(p.h / c) + 1;
    const rest = new Float32Array(nx * ny * 2), uv = new Float32Array(nx * ny * 2), W = M.bones.map(() => new Float32Array(nx * ny)), U = M.bones.map(() => new Float32Array(nx * ny));
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i, x = p.x + Math.min(p.w, i * c), y = p.y + Math.min(p.h, j * c);
      rest[2 * k] = x; rest[2 * k + 1] = y; uv[2 * k] = (x - p.x) / p.w; uv[2 * k + 1] = (y - p.y) / p.h;
      M.bones.forEach((b, bi) => {
        let wl = 1; if (b.line) { const [[ax, ay], [bx, by]] = b.line; wl = smooth(b.feather[0], b.feather[1], ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / Math.hypot(bx - ax, by - ay)); }
        const wx = !b.x ? 1 : b.x[2] < 0 ? 1 - smooth(b.x[0], b.x[1], x) : smooth(b.x[0], b.x[1], x);
        const d = Math.hypot(x - b.hand[0], y - b.hand[1]);
        // cut: a second line that keeps the bone away from the head above the arm
        let wc = 1; for (const [[cx, cy], [dx, dy], cf] of (b.cuts || (b.cut ? [b.cut] : []))) wc *= smooth(-cf, cf, ((dx - cx) * (y - cy) - (dy - cy) * (x - cx)) / Math.hypot(dx - cx, dy - cy));
        W[bi][k] = wl * wx * wc * (1 - smooth(b.r[0], b.r[1], d));
        U[bi][k] = clamp(Math.hypot(x - b.pivot[0], y - b.pivot[1]) / (b.len || 230));
      });
    }
    // arm triangles go last, so a moving arm is always drawn over the body and head
    const idx = [], top = [], wt = k => Math.max(...W.map(w => w[k]));
    for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i, b = a + 1, d = a + nx, e = d + 1; (Math.max(wt(a), wt(b), wt(d), wt(e)) > .5 ? top : idx).push(a, b, d, b, e, d); }
    const topAt = idx.length; idx.push(...top);
    p.grid = { nx, ny, rest, uv, W, U, top: topAt, idx: new Uint16Array(idx), pos: new Float32Array(nx * ny * 2), buf: null };
  }
  let G = null;
  function glInit() {
    if (G !== null) return G;
    try {
      const cv = document.createElement("canvas"), gl = cv.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: true });
      if (!gl) throw 0;
      const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
      const pr = gl.createProgram();
      gl.attachShader(pr, sh(gl.VERTEX_SHADER, "attribute vec2 p;attribute vec2 t;uniform vec2 r;varying vec2 v;void main(){v=t;gl_Position=vec4(p.x/r.x*2.-1.,1.-p.y/r.y*2.,0.,1.);}"));
      gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, "precision mediump float;varying vec2 v;uniform sampler2D s;uniform float a;void main(){gl_FragColor=texture2D(s,v)*a;}"));
      gl.bindAttribLocation(pr, 0, "p"); gl.bindAttribLocation(pr, 1, "t"); gl.linkProgram(pr);
      if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw 0;
      gl.useProgram(pr);
      const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
      [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(k => gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      G = { cv, gl, r: gl.getUniformLocation(pr, "r"), a: gl.getUniformLocation(pr, "a"), pb: gl.createBuffer(), tb: gl.createBuffer(), ib: gl.createBuffer(), cur: null };
    } catch (e) { G = false; }
    return G;
  }
  // Arms bend like noodles: each bone is a chain of segments, every segment follows the one before
  // with a delay, so the tip lags behind the shoulder and the arm curves. A soft wave runs along it.
  const SEG = 6;
  function chainStep(v, M, P, dt, now) {
    v.chain = v.chain || M.bones.map(b => new Array(SEG).fill((P.parts[b.id] && P.parts[b.id].rot) || 0));
    const k0 = 1 - Math.exp(-dt * 16), k1 = 1 - Math.exp(-dt * (M.follow || 9));
    M.bones.forEach((b, bi) => {
      const s = v.chain[bi], tgt = (P.parts[b.id] && P.parts[b.id].rot) || 0;
      s[0] += (tgt - s[0]) * k0;
      for (let i = 1; i < SEG; i++) s[i] += (s[i - 1] - s[i]) * k1;
    });
    v.hist = v.hist || []; v.hist.push(v.chain.map(s => s.slice())); if (v.hist.length > 10) v.hist.shift();
  }
  function meshPos(m, M, chains, P, now, seed, T, out) {
    const n = m.nx * m.ny, wv = M.wave, nd = deg(M.noodle || 0);
    for (let k = 0; k < n; k++) {
      let x = m.rest[2 * k], y = m.rest[2 * k + 1];
      for (let bi = 0; bi < chains.length; bi++) {
        const w = m.W[bi][k]; if (!w) continue;
        const u = m.U[bi][k], s = chains[bi], f = u * (SEG - 1), i = Math.min(SEG - 2, Math.floor(f));
        let a = mix(s[i], s[i + 1], f - i) + nd * u * Math.sin(now * 3.1 - u * 3.6 + bi * 2.1 + seed);
        a *= w; if (!a) continue;
        const [px, py] = M.bones[bi].pivot, cs = Math.cos(a), sn = Math.sin(a), dx = x - px, dy = y - py;
        x = px + dx * cs - dy * sn; y = py + dx * sn + dy * cs;
      }
      if (wv && P.wave) x += (wv.base + wv.amp * smooth(wv.y0, wv.y1, m.rest[2 * k + 1])) * Math.sin(now * 2.4 - m.rest[2 * k + 1] * .011 + seed);
      out[2 * k] = T.a * x + T.c * y + T.e; out[2 * k + 1] = T.b * x + T.d * y + T.f;
    }
  }
  // ---------- ghost smoke: swirling, grainy smoke around the silhouette (a noise shader, no video) ----------
  // The ghost's own shape, blurred, says where smoke may be; layered noise, warped and rising
  // over time, gives it curls and thin filaments. One layer behind the ghost, a thin one over its edges.
  let SM = null;
  function smokeInit() {
    if (SM !== null) return SM;
    try {
      const cv = document.createElement("canvas"), gl = cv.getContext("webgl", { premultipliedAlpha: true, alpha: true });
      if (!gl) throw 0;
      const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
      const pr = gl.createProgram();
      gl.attachShader(pr, sh(gl.VERTEX_SHADER, "attribute vec2 p;varying vec2 v;void main(){v=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0.,1.);}"));
      gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, `precision mediump float;varying vec2 v;uniform sampler2D m;uniform float t,front,k;uniform vec2 asp;
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fb(vec2 p){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*n(p);p=p*2.03+vec2(1.7,9.2);a*=.5;}return s;}
void main(){
  vec2 p=v*asp*k;
  vec2 q=vec2(fb(p+vec2(0.,t*.35)),fb(p+vec2(5.2,1.3)+vec2(t*.12,t*.28)));
  float d=fb(p*1.6+2.6*q+vec2(0.,t*.55));
  float mk=max(texture2D(m,v+vec2(0.,.04)).a,texture2D(m,v).a*.85);
  float body=smoothstep(.26,.9,d+.55*mk-.2);
  float fil=1.-smoothstep(.0,.1,abs(d-.55));
  float a=(body*.7+fil*.35*smoothstep(.1,.6,body))*smoothstep(.04,.42,mk);
  if(front>.5){a*=smoothstep(.25,.5,mk)*(1.-smoothstep(.55,.85,mk))*.7;}
  a=min(a,.78);
  gl_FragColor=vec4(vec3(.88,.94,1.)*a,a);
}`));
      gl.bindAttribLocation(pr, 0, "p"); gl.linkProgram(pr);
      if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw 0;
      gl.useProgram(pr);
      const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
      [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(q => gl.texParameteri(gl.TEXTURE_2D, q, gl.CLAMP_TO_EDGE));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      const u = s => gl.getUniformLocation(pr, s);
      SM = { cv, gl, t: u("t"), front: u("front"), k: u("k"), asp: u("asp") };
    } catch (e) { SM = false; }
    return SM;
  }
  // blurred silhouette of the drawn ghost, at a quarter of the size
  let maskCv = null;
  function smokeMask(src, cw, ch, sc) {
    const bw = Math.max(8, Math.round(cw / 4)), bh = Math.max(8, Math.round(ch / 4));
    if (!maskCv) {
      maskCv = [document.createElement("canvas"), document.createElement("canvas")];
      const t = maskCv[0].getContext("2d"); t.filter = "blur(2px)"; maskCv.f = t.filter === "blur(2px)";
    }
    const [B, S] = maskCv;
    if (B.width !== bw || B.height !== bh) { B.width = bw; B.height = bh; S.width = Math.max(4, bw >> 3); S.height = Math.max(4, bh >> 3); }
    const b = B.getContext("2d"); b.clearRect(0, 0, bw, bh);
    if (maskCv.f) { b.filter = `blur(${Math.max(3, 15 * sc)}px)`; b.drawImage(src, 0, 0, bw, bh); b.filter = "none"; }
    else { const s2 = S.getContext("2d"); s2.clearRect(0, 0, S.width, S.height); s2.drawImage(src, 0, 0, S.width, S.height); b.drawImage(S, 0, 0, bw, bh); }
    return B;
  }
  // renders one smoke layer at half size and paints it over ctx (identity transform)
  function smokeLayer(ctx, mask, cw, ch, now, front, scale) {
    const s = smokeInit(); if (!s) return;
    const gl = s.gl, w = Math.max(8, cw >> 1), h = Math.max(8, ch >> 1);
    if (s.cv.width !== w || s.cv.height !== h) { s.cv.width = w; s.cv.height = h; }
    gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    if (!front) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask);
    gl.uniform1f(s.t, now % 1000); gl.uniform1f(s.front, front ? 1 : 0);
    gl.uniform1f(s.k, scale); gl.uniform2f(s.asp, cw / ch, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    ctx.drawImage(s.cv, 0, 0, cw, ch);
  }
  // draws the deformed picture with the current 2D transform of ctx; returns false if WebGL is missing
  function drawMesh(ctx, p, img, P, now, v) {
    const g = glInit(); if (!g) return false;
    const gl = g.gl, m = p.grid, M = p.mesh, T = ctx.getTransform(), cw = ctx.canvas.width, ch = ctx.canvas.height, dt = v.dt || 0;
    if (g.cv.width !== cw || g.cv.height !== ch) { g.cv.width = cw; g.cv.height = ch; }
    chainStep(v, M, P, dt, now);
    gl.viewport(0, 0, cw, ch); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(g.r, cw, ch);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.bindBuffer(gl.ARRAY_BUFFER, g.tb); gl.bufferData(gl.ARRAY_BUFFER, m.uv, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.ib); if (g.cur !== m) { gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.idx, gl.STATIC_DRAW); g.cur = m; }
    const pass = (chains, alpha, from) => {
      meshPos(m, M, chains, P, now, v.seed, T, m.pos);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.pb); gl.bufferData(gl.ARRAY_BUFFER, m.pos, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.uniform1f(g.a, alpha);
      gl.drawElements(gl.TRIANGLES, m.idx.length - from, gl.UNSIGNED_SHORT, from * 2);
    };
    // motion trail: older arm poses, fainter, only when the arm actually moves
    if (M.trail && v.hist.length > 6) {
      const cur = v.chain;
      for (const [back, base] of [[6, .22], [3, .32]]) {
        const old = v.hist[v.hist.length - 1 - back];
        let mv = 0; old.forEach((s, bi) => { mv = Math.max(mv, Math.abs(s[SEG - 1] - cur[bi][SEG - 1])); });
        const al = base * smooth(.01, .08, mv);
        if (al > .01) pass(old, al, m.top);
      }
    }
    pass(v.chain, 1, 0);
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (M.smoke) {
      const sc = Math.hypot(T.a, T.b), mask = smokeMask(g.cv, cw, ch, sc), k = ch / ((M.smoke.cell || 240) * sc);
      smokeLayer(ctx, mask, cw, ch, now + v.seed * 10, false, k);
      ctx.drawImage(g.cv, 0, 0);
      smokeLayer(ctx, mask, cw, ch, now + v.seed * 10, true, k);
    } else ctx.drawImage(g.cv, 0, 0);
    ctx.restore();
    return true;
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
      // soft arms: slow idle swing, rise while speaking, big lift on praise
      const up = cheerArm(c) * 40, wig = cheerWig(c) * 8 * Math.sin(t * 9);
      P.parts.armL = { rot: deg(up + wig + 4 + 9 * Math.sin(t * 1.3 + s) + lvl * (11 + 10 * Math.sin(t * 2.3))) };
      P.parts.armR = { rot: -deg(up + wig + 4 + 9 * Math.sin(t * 1.1 + s + 1.7) + lvl * (11 + 10 * Math.sin(t * 2.0 + 1))) };
      // tail, crest and the side wisp sway on their own, so the whole ghost keeps flowing
      P.parts.crest = { rot: deg(9 * Math.sin(t * 1.7 + s) + 5 * lvl * Math.sin(t * 4.2) - 8 * cheerWig(c) * Math.sin(t * 7)) };
      P.parts.tail = { rot: deg(11 * Math.sin(t * 1.25 + s + 1) + 6 * lvl * Math.sin(t * 3.1)) };
      P.parts.wispR = { rot: deg(16 * Math.sin(t * 2.1 + s + 2)) };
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
    // inertia: every joint follows its target like a spring, so gestures start and stop softly
    const dt = Math.min(.1, now - (v.last || now)); v.last = now; v.dt = dt; v.sm = v.sm || {};
    const kk = 1 - Math.exp(-dt * 7);
    for (const id in P.parts) {
      const T = P.parts[id], S = v.sm[id] || (v.sm[id] = { rot: T.rot || 0, dy: T.dy || 0 });
      S.rot += ((T.rot || 0) - S.rot) * kk; S.dy += ((T.dy || 0) - S.dy) * kk;
      T.rot = S.rot; T.dy = S.dy;
    }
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
      if (p.mesh && drawMesh(ctx, p, img, P, now, v)) { /* drawn as a soft mesh */ }
      else if (p.wave && P.wave) {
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

  return { load, attach, detach, cheer, lips, get rigs() { return RIGS; }, get views() { return views; },
    // draws every view once (for tests in a hidden tab, where animation frames do not run)
    tick() { const now = performance.now() / 1000; for (const v of views.values()) draw(v, now); } };
})();
