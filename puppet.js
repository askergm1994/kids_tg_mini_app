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
      // Phones run mediump as 16-bit floats: the sin() hash then breaks and the smoke disappears.
      // Ask for highp where the GPU has it; otherwise use a hash that survives low precision.
      gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
#else
precision mediump float;
float h(vec2 p){p=mod(p,64.);vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+19.19);return fract((q.x+q.y)*q.z);}
#endif
varying vec2 v;uniform sampler2D m;uniform float t,front,k;uniform vec2 asp;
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
    const st = (v.mst = v.mst || {})[p.id] || (v.mst[p.id] = {});  // chain state per mesh part
    chainStep(st, M, P, dt, now);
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
    if (M.trail && st.hist.length > 6) {
      const cur = st.chain;
      for (const [back, base] of [[6, .22], [3, .32]]) {
        const old = st.hist[st.hist.length - 1 - back];
        let mv = 0; old.forEach((s, bi) => { mv = Math.max(mv, Math.abs(s[SEG - 1] - cur[bi][SEG - 1])); });
        const al = base * smooth(.01, .08, mv);
        if (al > .01) pass(old, al, m.top);
      }
    }
    pass(st.chain, 1, 0);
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
  // one download per voice line: the same bytes feed the mouth analysis and the player (blob: URL)
  const voiceCache = new Map();
  function voice(src) {
    if (!voiceCache.has(src)) {
      const job = fetch(src).then(r => { if (!r.ok) throw new Error(r.status); return r.blob(); })
        .then(b => ({ blob: b, url: URL.createObjectURL(b) }));
      job.catch(() => voiceCache.delete(src));
      voiceCache.set(src, job);
    }
    return voiceCache.get(src);
  }
  function voiceUrl(src) { return voice(src).then(v => v.url, () => src); }
  function lips(src) {
    if (!src) return Promise.resolve(null);
    if (lipCache.has(src)) return lipCache.get(src);
    const job = (async () => {
      try {
        const buf = await (await voice(src)).blob.arrayBuffer();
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
        const open = new Float32Array(n), round = new Float32Array(n), level = new Float32Array(n), sib = new Float32Array(n);
        let env = 0, shape = .5;
        for (let f = 0; f < n; f++) {
          const r = raw[Math.min(n - 1, f + 1)];
          const target = smooth(.05, .55, r[0] / peak);
          env = mix(env, target, target > env ? .75 : .55);
          const rr = clamp(.5 + Math.log((r[1] + 1e-6) / (r[2] + 1e-6)) * .25);
          const cons = clamp(r[3] / (r[1] + r[2] + 1e-6) * 3);
          shape = mix(shape, rr, .5);
          open[f] = env * (1 - .4 * cons); round[f] = shape; level[f] = target; sib[f] = cons;
        }
        // lip roundness relative to this voice: 0 = most spread, 1 = most round among its sounds
        const vr = [...round].filter((x, i) => level[i] > .15).sort((a, b) => a - b), pq = q => vr.length ? vr[Math.floor(q * (vr.length - 1))] : .5;
        const r0 = pq(.15), r1 = Math.max(r0 + .05, pq(.85)), rn = round.map(x => clamp((x - r0) / (r1 - r0)));
        return { open, round, level, sib, rn, n };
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
  // the mouth: a dark, deep cavity, upper teeth in shade under the lip, a rounded lit tongue,
  // soft shadows in the corners and a moist highlight on the lower lip
  function closedLips(ctx, M, a) {
    const w = M.hw * .56, lh = Math.max(7, M.hw * .24), soft = px => { ctx.filter = `blur(${px}px)`; };
    const top = u => -M.depth * .35 * u * u;  // the ends tuck up under the mustache
    const lipPath = () => { ctx.beginPath();
      for (let i = 0; i <= 24; i++) { const u = -1 + i / 12; i ? ctx.lineTo(u * w, top(u)) : ctx.moveTo(u * w, top(u)); }
      for (let i = 24; i >= 0; i--) { const u = -1 + i / 12; ctx.lineTo(u * w, top(u) + lh * Math.pow(1 - u * u, .8)); }
      ctx.closePath(); };
    ctx.save(); ctx.globalAlpha = a;
    // shade under the mustache, where the lips meet
    soft(3); ctx.fillStyle = "rgba(70,25,20,.32)"; ctx.beginPath(); ctx.ellipse(0, 0, w * 1.15, 4.5, 0, 0, 7); ctx.fill();
    // shadow the lip casts on the beard below it
    soft(4); ctx.fillStyle = "rgba(80,40,30,.22)"; ctx.beginPath(); ctx.ellipse(0, lh + 2, w * .75, lh * .5, 0, 0, 7); ctx.fill();
    // the lower lip: in shade at the top, lit in the middle, deeper below
    soft(1.1); lipPath();
    const g = ctx.createLinearGradient(0, -1, 0, lh);
    g.addColorStop(0, "rgba(120,45,38,1)"); g.addColorStop(.3, M.lipDark || "#c9786a"); g.addColorStop(.6, M.lip); g.addColorStop(1, M.lipDark || "#c9786a");
    ctx.fillStyle = g; ctx.fill();
    // moist highlight
    soft(1.6); ctx.fillStyle = "rgba(255,240,235,.4)"; ctx.beginPath(); ctx.ellipse(-w * .12, lh * .55, w * .22, lh * .11, 0, 0, 7); ctx.fill();
    ctx.filter = "none"; ctx.restore();
  }  function drawMouth(ctx, M, o, r) {
    ctx.save(); ctx.translate(M.cx, M.cy); ctx.rotate(deg(M.angle || 0));
    let m = mouthPath(ctx, M, o, r);
    if (M.lip) {
      // closed: a soft full lower lip tucked under the mustache, a soft crease, a shadow under it;
      // it fades out as the mouth opens, so there is never a thin cartoon line
      const ca = 1 - smooth(.04, .3, m.os);
      if (ca > 0) closedLips(ctx, M, ca);
      if (m.os < .04) { ctx.restore(); return; }
    }
    const hw = m.hw, top = m.upper(0), bot = m.lower(0), H = Math.max(1, bot - top), soft = (x, px) => { x.filter = `blur(${px}px)`; };
    ctx.save();
    if (M.shadow) { ctx.shadowColor = M.shadow; ctx.shadowBlur = 7; ctx.shadowOffsetY = 3; }
    ctx.fillStyle = M.in1; ctx.fill(); ctx.restore();
    if (m.os > .04) {
      ctx.save(); mouthPath(ctx, M, o, r); ctx.clip();
      // cavity: warm red near the lips, almost black deep inside
      const cav = ctx.createRadialGradient(0, top + H * .45, 1, 0, top + H * .5, Math.max(hw, H) * 1.1);
      cav.addColorStop(0, M.deep || "#140203"); cav.addColorStop(.45, M.in1); cav.addColorStop(1, M.in2);
      ctx.fillStyle = cav; ctx.fillRect(-hw - 10, top - 20, 2 * hw + 20, H + 40);
      // lower teeth, barely visible behind the tongue when the jaw is low
      if (M.teeth && m.os > .45) {
        const lh = 2 + 5 * smooth(.45, 1, m.os), g = ctx.createLinearGradient(0, bot - lh - 6, 0, bot);
        g.addColorStop(0, M.teeth); g.addColorStop(1, "rgba(150,120,105,1)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(0, bot - 2, hw * .42, lh + 4, 0, Math.PI, 0); ctx.fill();
      }
      // tongue: a rounded body lit from above, darker at its back, with a faint middle groove
      const try_ = bot + 3, rx = hw * .56, ry = 6 + 15 * m.os;
      ctx.fillStyle = M.tongue; ctx.beginPath(); ctx.ellipse(3, try_, rx, ry, 0, 0, 7); ctx.fill();
      const tl = ctx.createRadialGradient(-rx * .15, try_ - ry * .7, 1, 3, try_, rx);
      tl.addColorStop(0, "rgba(255,225,225,.55)"); tl.addColorStop(.45, "rgba(255,200,200,0)"); tl.addColorStop(1, "rgba(60,0,10,.45)");
      ctx.fillStyle = tl; ctx.fill();
      ctx.strokeStyle = "rgba(90,15,25,.28)"; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(3, try_ - ry * .85); ctx.quadraticCurveTo(2, try_ - ry * .3, 3, try_); ctx.stroke();
      // depth: dark band under the upper lip and the throat behind the tongue
      soft(ctx, 3);
      ctx.fillStyle = "rgba(10,0,0,.5)"; ctx.beginPath(); ctx.ellipse(0, top + H * .42, hw * .38, H * .26, 0, 0, 7); ctx.fill();
      soft(ctx, 0); ctx.filter = "none";
      // upper teeth: a soft white row in the shade of the lip, with faint gaps
      if (M.teeth && m.os > .18) {
        const th = 3 + 8 * smooth(.18, .9, m.os) * (M.hw / 79 + .4), tw = .64;
        ctx.save(); ctx.beginPath();
        for (let i = 0; i <= 20; i++) { const u = -tw + 2 * tw * i / 20; i ? ctx.lineTo(u * hw, m.upper(u) - 2) : ctx.moveTo(u * hw, m.upper(u) - 2); }
        for (let i = 20; i >= 0; i--) { const u = -tw + 2 * tw * i / 20; ctx.lineTo(u * hw, m.upper(u) + th * (1 - u * u * .9)); }
        ctx.closePath();
        const tg = ctx.createLinearGradient(0, top - 2, 0, top + th);
        tg.addColorStop(0, "#cfc2b4"); tg.addColorStop(.35, M.teeth); tg.addColorStop(1, "#e9ddd0");
        ctx.fillStyle = tg; ctx.fill(); ctx.clip();
        ctx.strokeStyle = "rgba(120,90,75,.22)"; ctx.lineWidth = 1;
        for (const u of [-.42, -.2, 0, .2, .42]) { ctx.beginPath(); ctx.moveTo(u * hw, m.upper(u)); ctx.lineTo(u * hw * .97, m.upper(u) + th); ctx.stroke(); }
        // the teeth darken towards the corners of the mouth
        const side = ctx.createLinearGradient(-hw * tw, 0, hw * tw, 0);
        side.addColorStop(0, "rgba(60,25,20,.45)"); side.addColorStop(.25, "rgba(60,25,20,0)"); side.addColorStop(.75, "rgba(60,25,20,0)"); side.addColorStop(1, "rgba(60,25,20,.45)");
        ctx.fillStyle = side; ctx.fillRect(-hw, top - 5, 2 * hw, th + 10);
        ctx.restore();
      }
      // shade under the upper lip and in both corners
      const us = ctx.createLinearGradient(0, top - 3, 0, top + Math.min(10, H * .4));
      us.addColorStop(0, "rgba(25,0,0,.55)"); us.addColorStop(1, "rgba(25,0,0,0)");
      ctx.fillStyle = us; ctx.fillRect(-hw - 5, top - 5, 2 * hw + 10, 18);
      for (const sx of [-1, 1]) {
        const cg = ctx.createRadialGradient(sx * hw, (top + bot) / 2, 1, sx * hw, (top + bot) / 2, hw * .45);
        cg.addColorStop(0, "rgba(15,0,0,.6)"); cg.addColorStop(1, "rgba(15,0,0,0)");
        ctx.fillStyle = cg; ctx.fillRect(-hw - 10, top - 20, 2 * hw + 20, H + 40);
      }
      ctx.restore();
    }
    mouthPath(ctx, M, o, r);
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    if (M.lip) {
      // soft shade all along the inside edge, so the opening has depth instead of an outline
      ctx.save(); ctx.clip(); soft(ctx, 2.5); ctx.lineWidth = 7; ctx.strokeStyle = "rgba(35,0,0,.5)"; mouthPath(ctx, M, o, r); ctx.stroke(); ctx.restore();
      // lower lip: a full soft band under the opening, lit on top, with a moist highlight
      const lt = 5 + 3 * m.os, band = () => {
        ctx.beginPath();
        for (let i = 0; i <= 32; i++) { const u = -1 + i / 16; i ? ctx.lineTo(u * hw, m.lower(u) - .5) : ctx.moveTo(u * hw, m.lower(u) - .5); }
        for (let i = 32; i >= 0; i--) { const u = -1 + i / 16; ctx.lineTo(u * hw, m.lower(u) + lt * Math.pow(1 - u * u, .6)); }
        ctx.closePath(); };
      ctx.save(); soft(ctx, .8); band();
      const lg = ctx.createLinearGradient(0, bot - 1, 0, bot + lt);
      lg.addColorStop(0, M.lip); lg.addColorStop(1, M.lipDark || "#c9786a");
      ctx.fillStyle = lg; ctx.fill(); ctx.restore();
      if (m.os > .1) { ctx.save(); soft(ctx, 1.5); ctx.fillStyle = "rgba(255,240,235,.5)"; ctx.beginPath(); ctx.ellipse(-hw * .12, bot + lt * .4, hw * .2, 1.6, 0, 0, 7); ctx.fill(); ctx.restore(); }
      // the upper edge melts into the mustache shadow
      ctx.save(); soft(ctx, 1.5); ctx.beginPath();
      for (let i = 0; i <= 32; i++) { const u = -1 + i / 16; i ? ctx.lineTo(u * hw, m.upper(u)) : ctx.moveTo(u * hw, m.upper(u)); }
      ctx.lineWidth = 2.5; ctx.strokeStyle = "rgba(70,20,15,.55)"; ctx.stroke(); ctx.restore();
    }    else { ctx.lineWidth = M.lineW; ctx.strokeStyle = M.line; ctx.stroke(); }
    ctx.restore();
  }  // the beard below the mouth follows the jaw: rows are pulled down by d at the chin, less towards the tip,
  // and only in the middle (feathered at the sides), so it stretches softly with no seams
  let jawCv = null;
  function beardJaw(f, p, rig, d) {
    if (d < .25) return;
    const B = rig.beard, x0 = B.x0 - p.x, w = B.x1 - B.x0, y0 = B.y0 - p.y, y1 = B.tip + 50 - p.y, h = y1 - y0;
    if (!jawCv) jawCv = document.createElement("canvas");
    if (jawCv.width !== w || jawCv.height !== h) { jawCv.width = w; jawCv.height = h; }
    const j = jawCv.getContext("2d"); j.globalCompositeOperation = "source-over"; j.clearRect(0, 0, w, h);
    const sh = y => { const Y = y + p.y; return d * smooth(B.y0, B.chin, Y) * (1 - .65 * smooth(B.chin, B.tip, Y)) * (1 - smooth(B.tip, B.tip + 50, Y)); };
    for (let y = 0; y < h; y += 3) { const s = sh(y0 + y); j.drawImage(p.img, x0, y0 + y - s, w, 3, 0, y, w, 3); }
    // keep only the middle: soft edges left and right
    j.globalCompositeOperation = "destination-in";
    const g = j.createLinearGradient(0, 0, w, 0), fe = Math.min(.45, B.feather / w);
    g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(fe, "#000"); g.addColorStop(1 - fe, "#000"); g.addColorStop(1, "rgba(0,0,0,0)");
    j.fillStyle = g; j.fillRect(0, 0, w, h);
    f.drawImage(jawCv, x0, y0);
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
  const cheerArm = key([[0, 0], [.1, -.07], [.36, 1], [.95, .93], [1.4, .45], [2.4, .25], [3, 0]]);
  const cheerJump = key([[0, 0], [.1, 9], [.3, -42], [.5, -12], [.62, 7], [.78, -2], [.9, 0]]);
  const cheerSq = key([[0, 0], [.1, -.035], [.28, .03], [.48, 0], [.62, -.03], [.78, .006], [.9, 0]]);
  const cheerWig = key([[0, 0], [.35, 1], [.9, 1], [1.3, .2], [2, 0]]);
  // Santa's "look here" gesture with the left hand (video time, seconds; degrees).
  // [t, shoulder, elbow, wrist, forearm length]: the forearm gets shorter when it points at the camera.
  // Elbow angles are not wrapped, so the hand opens over the top and lowers on the outer side.
  const G0 = 2.75, G1 = 6;
  const gestL = [[2.75, -5, 12, 0, 1], [3.12, -12, 22, 0, .9], [3.35, -24, 75, -5, .6], [3.6, -35, 155, -10, .5], [3.8, -33, 215, -20, .35],
    [4, -28, 293, -45, .85], [4.5, -27, 296, -42, .87], [5, -30, 302, -20, .87], [5.22, -15, 342, 0, .95], [5.43, -7, 374, 0, 1], [6, -9, 372, 0, 1]];
  // one smooth curve through all keys (no stop at every pose): cubic Hermite with Catmull-Rom slopes
  const keyN = (keys, t, j) => {
    const n = keys.length, at = i => keys[clamp(i, 0, n - 1)];
    if (t <= keys[0][0]) return keys[0][j + 1];
    if (t >= keys[n - 1][0]) return keys[n - 1][j + 1];
    let i = 1; while (t > keys[i][0]) i++;
    const a = keys[i - 1], b = keys[i], h = b[0] - a[0], u = (t - a[0]) / h;
    const slope = k => (k <= 0 || k >= n - 1) ? 0 : (at(k + 1)[j + 1] - at(k - 1)[j + 1]) / (at(k + 1)[0] - at(k - 1)[0]);
    const m0 = slope(i - 1) * h, m1 = slope(i) * h, u2 = u * u, u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * a[j + 1] + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * b[j + 1] + (u3 - u2) * m1;
  };
  // the shoulder leads, the elbow follows a little later, the hand later still
  const LAG = [0, .07, .14, .07];  const wrap = d => ((d % 360) + 540) % 360 - 180;  function pose(v, t, lvl) {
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
      // separate parts: the middle ball rocks a little on the bottom one, the scarf ring follows the head,
      // the scarf end swings behind the motion (the joint spring gives it the lag)
      const midPart = v.rig.parts.some(p => p.id === "middle");  // older split with a rocking middle ball
      P.parts.middle = midPart ? { rot: deg(1.2 * Math.sin(t * 1.9 + s) + 1.5 * lvl * Math.sin(t * 3.4) + 2 * cheerWig(c) * Math.sin(t * 11)), dy: -1.5 * lvl } : { rot: 0, dy: 0 };
      P.parts.scarfWrap = { rot: P.parts.head.rot * .45 + P.parts.middle.rot * .5, dy: P.parts.head.dy * .5 };
      P.parts.scarfEnd = { rot: deg(-3 * Math.sin(t * 2.3 + s) - 4 * lvl * Math.sin(t * 4.1) - 9 * cheerWig(c) * Math.sin(t * 9)) + P.parts.middle.rot * 1.2, dy: -1.5 * lvl };
      if (midPart) {
        // everything above the middle ball rides on it: carry each pivot along the ball's rotation
        const a = P.parts.middle.rot, ride = (id, px, py, spin) => { const T = P.parts[id]; if (!T) return;
          T.dx = (T.dx || 0) + (955 - py) * Math.sin(a) + (px - 445) * (Math.cos(a) - 1);
          T.dy = (T.dy || 0) + (px - 445) * Math.sin(a) - (955 - py) * (1 - Math.cos(a)) + P.parts.middle.dy; if (spin) T.rot += a; };
        ride("head", 450, 640, 1); ride("scarfWrap", 450, 660, 0); ride("scarfEnd", 330, 770, 0); ride("armL", 258, 722, 1); ride("armR", 642, 722, 1);
      }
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
      // feet stay planted: the body sways from the hips, the head follows the speech
      const g = G0 + c, on = g < G1 + .7 && !v.rig.pose ? 1 : 0, back = smooth(G1, G1 + .7, g);
      const idle = [-5 + 1.2 * Math.sin(t * 1.3 + s) - 2 * lvl, 12 + 3 * Math.sin(t * 1.7 + 1) + 6 * lvl * Math.sin(t * 3.1), 2 * Math.sin(t * 2.1), 1];
      let L = idle;
      if (on) { L = idle.map((x, j) => { let k = keyN(gestL, g - LAG[j], j); if (j === 1) k = wrap(k); return mix(k, x, back); }); L[1] += (1 - back) * 1.5 * Math.sin(t * 2.6) * smooth(4, 4.3, g); }
      // follow-through: every joint rides on a soft spring, so it slightly overshoots and settles
      const js = v.js || (v.js = { x: L.slice(), vel: [0, 0, 0, 0] }), dtp = Math.min(.05, v.dt || .016);
      for (let j = 0; j < 4; j++) {
        if (j === 1 && Math.abs(L[1] - js.x[1]) > 180) js.x[1] += 360 * Math.sign(L[1] - js.x[1]);
        for (let i = 0; i < 4; i++) { const h = dtp / 4; js.vel[j] += (220 * (L[j] - js.x[j]) - 19 * js.vel[j]) * h; js.x[j] += js.vel[j] * h; }
      }
      L = js.x.slice();
      const gw = g - LAG[2];      const push = on ? smooth(3.05, 3.6, g) * (1 - smooth(4.9, 5.5, g)) : 0;
      P.santa = {
        L, mit: on && gw > 3.8 && gw < 5.15 ? "open" : "rest", front: on && g > 3.15 && gw < 5.35,
        tilt: .7 * Math.sin(t * 1.1 + s) + .6 * lvl * Math.sin(t * 3.3) - .8 * push, chest: .5 * Math.sin(t * 1.4 + 1) + .4 * lvl * Math.sin(t * 4.1),
        cdx: 3 * Math.sin(t * 1.1 + s) + 3 * push, dy: 1.2 * Math.sin(t * 2.2),
        head: 1.4 * Math.sin(t * 1.7 + s) + 2.2 * lvl * Math.sin(t * 4.3) - 1.2 * push, hdy: -1.5 * lvl + lvl * Math.sin(t * 9),
        staff: 1.2 * Math.sin(t * 1.1 + s) + .5 * lvl * Math.sin(t * 3.3)
      };      P.low = .05;
      if (!v.rig.layered) {
        // one whole picture: the body sways gently from the feet and breathes, a little livelier while talking
        P.rot = deg(.7 * Math.sin(t * 1.1 + s) + .5 * lvl * Math.sin(t * 3.3) + .5 * cheerJump(c) * Math.sin(t * 6));
        P.sy = 1 + .006 * Math.sin(t * 2.2) + .004 * lvl; P.sx = 1 - .003 * Math.sin(t * 2.2);
        P.dy = -2 * lvl + cheerJump(c) * .3;
      }
    }    return P;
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
  // ---------- mouth shapes from the voice: which drawn mouth fits this moment ----------
  // Loudness opens the jaw, the low/high balance tells round lips (о, у) from spread ones (и, э),
  // hiss picks с/ш/ф, and a short quiet dip between loud sounds closes the lips (м, б, п).
  function pickViseme(l, f) {
    const L = i => l.level[clamp(i, 0, l.n - 1)], o = l.open[f], r = l.rn[f], s = l.sib[f], lv = L(f);
    if (lv < .08) {
      let before = 0, after = 0; for (let k = 1; k <= 4; k++) { before = Math.max(before, L(f - k)); after = Math.max(after, L(f + k)); }
      return before > .3 && after > .3 ? "mbp" : "rest";
    }
    if (s > .6 && o < .45) return lv < .2 ? "fv" : r > .6 ? "sh" : "s";
    if (o > .55) return r > .72 ? "o" : "a";
    if (o > .28) return r > .75 ? "o" : r < .3 ? "i" : "e";
    return r > .7 ? "u" : r < .35 ? "i" : "e";
  }
  function drawVisemes(fc, v, rig, Pt, now, speaking, a) {
    const vs = v.vs || (v.vs = { cur: "rest", prev: "rest", at: 0, hold: 0 });
    let want = "rest";
    if (speaking && v.lip) want = pickViseme(v.lip, Math.min(v.lip.n - 1, Math.floor(a.currentTime * FPS)));
    else if (speaking) want = ["a", "e", "o", "rest"][Math.floor(now * 7) % 4];
    if (want !== vs.cur && now - vs.at > .06) { vs.prev = vs.cur; vs.cur = want; vs.at = now; }
    const k = smooth(0, .07, now - vs.at), P = id => Pt["mouth_" + id];
    const pa = P(vs.prev), pb = P(vs.cur);
    if (k < 1 && pa) fc.drawImage(pa.img, pa.x, pa.y, pa.w, pa.h);
    if (pb) { fc.globalAlpha = k < 1 && pa ? k : 1; fc.drawImage(pb.img, pb.x, pb.y, pb.w, pb.h); fc.globalAlpha = 1; }
  }
  // ---------- Santa: separate pictures on a skeleton (hips -> chest -> neck; shoulder -> elbow -> wrist) ----------
  function drawLayered(ctx, v, P, now, open, round, speaking, au) {
    const rig = v.rig, Q = P.santa, base = ctx.getTransform(), dt = v.dt || 0;
    const Pt = rig.byId || (rig.byId = Object.fromEntries(rig.parts.map(p => [p.id, p])));
    const rot = (M, [x, y], a) => M.translate(x, y).rotate(a).translate(-x, -y);
    const R = rig.roots, I = new DOMMatrix();
    const At = rot(I.translate(0, Q.dy), R.body, Q.tilt), Ac = rot(At.translate(Q.cdx, 0), R.chest, Q.chest), Ah = rot(Ac.translate(0, Q.hdy), R.neck, Q.head);
    const put = (M, p, x, y, w = p.w, h = p.h, im = p.img) => { ctx.setTransform(base.multiply(M)); ctx.drawImage(im, x, y, w, h); };
    const lay = (M, id) => { const p = Pt[id]; put(M, p, p.x, p.y); };
    // one arm: upper arm on the shoulder, forearm on the elbow (shortened by f), mitten on the wrist
    // cuffHand: a forearm pointing at the camera shows its cuff as a ring around the hand
    const arm = (side, s, e, w, f, mit, cuffHand) => {
      const [sx, sy] = rig.shoulders[side], U = Pt[side + "Upper"], F = Pt[side + "Fore"], C = Pt[side + "Cuff"], Mi = Pt[side + "Mitten_" + mit];
      const Mu = Ac.translate(sx, sy).rotate(s), Mf = Mu.translate(U.elbow[0] - U.pin[0], U.elbow[1] - U.pin[1]).rotate(e).scale(1, f);
      const Mw = Mf.translate(F.wrist[0] - F.pin[0], F.wrist[1] - F.pin[1]).scale(1, 1 / f);
      return {
        up: () => put(Mu, U, -U.pin[0], -U.pin[1]), fore: () => put(Mf, F, -F.pin[0], -F.pin[1]),
        cuff: () => put(cuffHand ? Mw.rotate(w) : Mw, C, C.off[0] - F.wrist[0], C.off[1] - F.wrist[1]),
        mit: () => put(Mw.rotate(w), Mi, -Mi.pin[0], -Mi.pin[1]),
        gripAt: ([gx, gy]) => Mw.rotate(w).transformPoint(new DOMPoint(gx, gy))
      };
    };
    // staff: stands on its lower end and leans a little; the right hand is solved to hold its grip
    const S = Pt.staff, Gp = rig.staffAt, Ms = rot(I.translate(Gp[0] - S.ground[0], Gp[1] - S.ground[1]), S.ground, Q.staff);
    const Sg = rig.staffGrip || S.grip, grip = Ms.transformPoint(new DOMPoint(Sg[0], Sg[1])), ra = deg(Q.staff);
    const wx = grip.x - (Math.cos(ra) * S.gripOff[0] - Math.sin(ra) * S.gripOff[1]), wy = grip.y - (Math.sin(ra) * S.gripOff[0] + Math.cos(ra) * S.gripOff[1]);
    const loc = Ac.inverse().transformPoint(new DOMPoint(wx, wy)), [rsx, rsy] = rig.shoulders.right, GA = rig.gripArm || { f: .5, side: -1 }, fR = GA.f;
    const L1 = 139, L2 = 194 * fR, dx = loc.x - rsx, dy = loc.y - rsy, d = clamp(Math.hypot(dx, dy), Math.abs(L1 - L2) + 1, L1 + L2 - .5);
    const phi = Math.atan2(-dx, dy) * 180 / Math.PI, bend = Math.acos(clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1)) * 180 / Math.PI;
    const s1 = phi + GA.side * bend, ex = rsx - L1 * Math.sin(deg(s1)), ey = rsy + L1 * Math.cos(deg(s1));
    const s2 = Math.atan2(-(loc.x - ex), loc.y - ey) * 180 / Math.PI, chestRot = Q.tilt + Q.chest;
    // still pose (rig.pose): fixed arms, the staff stands on the ground and passes through the right fist
    const SP = rig.pose, still = !!SP;
    let AR, AL, Mst = Ms;
    if (still) {
      AR = arm("right", ...SP.right); AL = arm("left", ...SP.left);
      const g = AR.gripAt(S.gripOffInMitten || [S.gripOff[0], S.gripOff[1]]), G2 = SP.staffGround;
      const want = Math.atan2(g.x - G2[0], -(g.y - G2[1])), have = Math.atan2(S.grip[0] - S.ground[0], -(S.grip[1] - S.ground[1]));
      Mst = rot(I.translate(G2[0] - S.ground[0], G2[1] - S.ground[1]), S.ground, (want - have) * 180 / Math.PI);
    } else {
      AR = arm("right", s1, s2 - s1, Q.staff - chestRot - s2, fR, "grip");
      const [ls, le, lw, lf] = Q.L; AL = arm("left", ls, le, lw, lf, Q.mit);
    }
    // beard: the root stays under the chin, the middle and the tip follow it a few frames late
    const B = Pt.beardLower, root = Ah.transformPoint(new DOMPoint(B.x + B.root[0], B.y + B.root[1])).x;
    const sp = (o, k, c) => { for (let i = 0; i < 4; i++) { const h = dt / 4; o.vel += (k * (root - o.x) - c * o.vel) * h; o.x += o.vel * h; } return o.x - root; };
    const bm = v.bm || (v.bm = { x: root, vel: 0 }), bt = v.bt || (v.bt = { x: root, vel: 0 });
    const mid = clamp(sp(bm, 260, 26) + 1.2 * Math.sin(now * 1.6 + v.seed), -5, 5), tip = clamp(sp(bt, 120, 15) + 2.5 * Math.sin(now * 1.6 + v.seed - .8) + 1.5 * v.lvl * Math.sin(now * 4.4), -10, 10);
    // face: eyelids, the mouth from the voice, the mustache over it
    const H = Pt.head, fc = H.cv.getContext("2d");
    fc.setTransform(1, 0, 0, 1, 0, 0); fc.clearRect(0, 0, H.w, H.h); fc.drawImage(H.img, 0, 0, H.w, H.h); fc.translate(-H.x, -H.y);
    drawLids(fc, rig, P.up, P.low * (1 - P.up));
    if (rig.visemes) drawVisemes(fc, v, rig, Pt, now, speaking, au);
    else { drawMouth(fc, rig.mouth, (rig.mouth.rest || 0) * (1 - open) + open, round); fc.drawImage(Pt.over.img, Pt.over.x, Pt.over.y, Pt.over.w, Pt.over.h); }
    // back to front
    lay(I, "bootR"); lay(I, "bootL"); lay(At, "coat");
    AR.up(); AL.up(); AR.fore(); if (!Q.front) AL.fore();
    if (!still) { put(Mst, S, 0, 0); AR.mit(); }
    if (!Q.front) AL.mit(); if (!still) AR.cuff(); if (!Q.front) AL.cuff();
    lay(Ac, "collarR"); lay(Ac, "collarL");
    // still pose: the staff rises in front of the sleeve and the collar, the fingers close over it
    if (still) { AR.cuff(); put(Mst, S, 0, 0); AR.mit(); }
    // the upper beard goes under the face picture: the face already has the beard around the mouth
    lay(Ah, "beardUpper"); put(Ah, H, H.x, H.y, H.w, H.h, H.cv); lay(Ah, "hat");
    ctx.setTransform(base.multiply(Ah));
    for (let y = 0; y < B.h; y += 4) {
      const u = clamp((y - B.root[1]) / (B.h - 40 - B.root[1])), off = u < .47 ? mid * Math.pow(u / .47, 1.5) : mix(mid, tip, (u - .47) / .53), hh = Math.min(5, B.h - y);
      ctx.drawImage(B.img, 0, y, B.w, hh, B.x + off, B.y + y, B.w, hh);
    }
    if (Q.front) { AL.fore(); AL.mit(); AL.cuff(); }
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
    if (a && a.currentSrc && v.src !== a.currentSrc) { v.src = a.currentSrc; v.lip = null; lips(a._voice || a.getAttribute("src") || a.currentSrc).then(l => { if (v.src === a.currentSrc) v.lip = l; }); }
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
      if (T.raw) { S.rot = T.rot || 0; S.dy = T.dy || 0; continue; }  // keyframed motion is already eased
      S.rot += ((T.rot || 0) - S.rot) * kk; S.dy += ((T.dy || 0) - S.dy) * kk;
      T.rot = S.rot; T.dy = S.dy;
    }
    // framing
    const box = v.crop === "portrait" ? rig.portrait : (rig.box || [0, 0, rig.w, rig.h]);
    const k = v.crop === "portrait" ? Math.max(cw / box[2], ch / box[3]) : Math.min(cw / box[2], ch / box[3]);
    const ox = (cw - box[2] * k) / 2 - box[0] * k, oy = v.crop === "portrait" ? (ch - box[3] * k) / 2 - box[1] * k : ch - box[3] * k - box[1] * k;
    ctx.setTransform(k, 0, 0, k, ox, oy);
    if (rig.layered) { drawLayered(ctx, v, P, now, open, round, speaking, a); return; }
    const [bx, by] = rig.base;
    ctx.translate(bx + P.dx, by + P.dy); ctx.rotate(P.rot); ctx.scale(P.sx, P.sy); ctx.translate(-bx, -by);
    ctx.imageSmoothingQuality = "high";
    // bones (shoulder -> elbow -> wrist): each child inherits its parent's rotation
    const BM = {};
    if (rig.bones) for (const [id, b] of Object.entries(rig.bones)) {
      const a = (P.parts[id] && P.parts[id].rot) || 0;
      BM[id] = (b.parent ? BM[b.parent] : new DOMMatrix()).translate(b.at[0], b.at[1]).rotate(a * 180 / Math.PI);
    }
    // beard: its tip follows the body with a short lag (a damped spring), so it sways and settles
    const bTarget = P.dx + P.rot * 400;
    const bd = v.bd || (v.bd = { x: bTarget, vel: 0 });
    for (let i = 0, n = 4; i < n; i++) { const h = dt / n; bd.vel += (60 * (bTarget - bd.x) - 9 * bd.vel) * h; bd.x += bd.vel * h; }
    const beardOff = (bd.x - bTarget) + 1.5 * Math.sin(now * 1.6 + v.seed) + 1.5 * v.lvl * Math.sin(now * 4.4);
    for (const p of rig.parts) {
      if (p.overlay) continue;
      let img = p.img;
      if (p.face) {
        const f = p.cv.getContext("2d");
        f.setTransform(1, 0, 0, 1, 0, 0); f.clearRect(0, 0, p.w, p.h); f.drawImage(p.img, 0, 0, p.w, p.h);
        const mo = (rig.mouth.rest || 0) * (1 - open) + open;
        if (rig.beard) beardJaw(f, p, rig, smooth(.03, .85, mo) * rig.mouth.open * rig.beard.k);
        f.translate(-p.x, -p.y);
        drawLids(f, rig, P.up, P.low * (1 - P.up));
        drawMouth(f, rig.mouth, mo, round);
        for (const o of rig.parts) if (o.overlay) f.drawImage(o.img, o.x, o.y, o.w, o.h);
        img = p.cv;
      }
      const T = P.parts[p.id];
      ctx.save();
      // rest: the part's own place, turn and size set by hand in the workshop (around its pivot)
      const Rr = p.rest;
      if (T || Rr) { const [px, py] = p.pivot; ctx.translate(px + ((T && T.dx) || 0) + ((Rr && Rr.dx) || 0), py + ((T && T.dy) || 0) + ((Rr && Rr.dy) || 0));
        ctx.rotate((T && !p.bend ? T.rot || 0 : 0) + (Rr ? (Rr.rot || 0) * Math.PI / 180 : 0)); if (Rr && Rr.s) ctx.scale(Rr.s, Rr.s); ctx.translate(-px, -py); }
      if (p.bone) { ctx.setTransform(ctx.getTransform().multiply(BM[p.bone])); ctx.drawImage(img, -p.pivot[0], -p.pivot[1], p.w, p.h); }
      else if (p.beard) {
        const B = p.beard, S = 4, off = clamp(beardOff, -B.max, B.max);
        for (let y = 0; y < p.h; y += S) {
          const f = Math.pow(clamp((y - B.root) / (p.h - B.root)), 1.4), hh = Math.min(S + 1, p.h - y);
          ctx.drawImage(img, 0, y, p.w, hh, p.x + off * f, p.y + y, p.w, hh);
        }
      }
      else if (p.bend) {
        // a soft hanging piece (scarf end): it bends a little at every row, more towards the tip,
        // and the tip trails behind on its own spring, so it swings like cloth instead of a stiff plank
        const a = (T && T.rot) || 0, root = p.bend.root - p.y, L = p.h - root, S = 3;
        const sb = v.sb || (v.sb = {}), b = sb[p.id] || (sb[p.id] = { x: a, vel: 0 });
        for (let i = 0, n = 4; i < n; i++) { const h = dt / n; b.vel += (26 * (a - b.x) - 4.5 * b.vel) * h; b.x += b.vel * h; }
        for (let y = 0; y < p.h; y += S) {
          const f = clamp((y - root) / L), hh = Math.min(S + 1, p.h - y);
          const dx = -L * (a * (.45 * f + .2 * f * f) + b.x * .55 * Math.pow(f, 2.2));
          ctx.drawImage(img, 0, y, p.w, hh, p.x + dx, p.y + y, p.w, hh);
        }
      }
      else if (p.mesh && drawMesh(ctx, p, img, P, now, v)) { /* drawn as a soft mesh */ }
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

  return { load, attach, detach, cheer, lips, voiceUrl, pickViseme, get rigs() { return RIGS; }, get views() { return views; },
    // draws every view once (for tests in a hidden tab, where animation frames do not run)
    tick() { const now = performance.now() / 1000; for (const v of views.values()) draw(v, now); } };
})();
