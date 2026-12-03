// Builds puppet rigs (cut-out parts + face description) from the green-screen character models.
// usage: node rig.mjs <characters dir> <out dir>
import { createCanvas, loadImage, ImageData } from '@napi-rs/canvas';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [,, SRC, OUT] = process.argv;
const W = 900, H = 1600;
const clamp = (n, a = 0, b = 1) => Math.max(a, Math.min(b, n));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };

async function load(name) {
  const img = await loadImage(join(SRC, name + '.png'));
  const c = createCanvas(W, H), x = c.getContext('2d'); x.drawImage(img, 0, 0);
  const S = x.getImageData(0, 0, W, H).data;
  const A = new Float32Array(W * H), K = new Uint8ClampedArray(S.length);
  for (let p = 0, i = 0; p < W * H; p++, i += 4) {
    const r = S[i], b = S[i + 2], d = S[i + 1] - Math.max(r, b);
    const a = clamp(1 - (d - 25) / 110);
    A[p] = a; K[i] = r; K[i + 1] = d > 0 ? Math.max(r, b) + Math.min(d, 6) : S[i + 1]; K[i + 2] = b; K[i + 3] = a * 255;
  }
  return { S, A, K, lum: i => .3 * S[i] + .59 * S[i + 1] + .11 * S[i + 2] };
}

// Laplace fill of masked pixels + fine grain from a clean tile
function inpaint(K, S, mask, [x0, y0, x1, y1], [tx, ty, tw, th], grain = .9) {
  const f = [0, 1, 2].map(k => { const a = new Float32Array(W * H); for (let p = 0; p < W * H; p++) a[p] = K[p * 4 + k]; return a; });
  for (let it = 0; it < 900; it++) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const p = y * W + x; if (!mask[p]) continue;
    for (let k = 0; k < 3; k++) f[k][p] = (f[k][p - 1] + f[k][p + 1] + f[k][p - W] + f[k][p + W]) / 4;
  }
  const blur = (k, p) => { let s = 0; for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) s += S[(p + dy * W + dx) * 4 + k]; return s / 49; };
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const p = y * W + x; if (!mask[p]) continue;
    const q = (ty + (y - y0) % th) * W + tx + (x - x0) % tw;
    for (let k = 0; k < 3; k++) K[p * 4 + k] = f[k][p] + (S[q * 4 + k] - blur(k, q)) * grain;
    K[p * 4 + 3] = 255;
  }
}
function dilate(m, r, [x0, y0, x1, y1]) {
  const o = new Uint8Array(W * H);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    let hit = 0; for (let dy = -r; dy <= r && !hit; dy++) for (let dx = -r; dx <= r; dx++) if (m[(y + dy) * W + x + dx]) { hit = 1; break; }
    o[y * W + x] = hit;
  }
  return o;
}
function inPoly(poly, x, y) {
  let f = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) f = !f;
  }
  return f;
}
// signed distance to line a->b (positive on the left of the direction)
const side = ([ax, ay], [bx, by], x, y) => ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / Math.hypot(bx - ax, by - ay);

async function part(dir, id, K, weight, scale = 1) {
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  const px = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) {
    const w = weight(p); if (w <= 0 || !K[p * 4 + 3]) continue;
    for (let k = 0; k < 3; k++) px[p * 4 + k] = K[p * 4 + k];
    px[p * 4 + 3] = K[p * 4 + 3] * Math.min(1, w);
    if (px[p * 4 + 3] < 2) continue;
    const x = p % W, y = (p / W) | 0;
    if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
  }
  x0 = Math.max(0, x0 - 2); y0 = Math.max(0, y0 - 2); x1 = Math.min(W - 1, x1 + 2); y1 = Math.min(H - 1, y1 + 2);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const full = createCanvas(W, H), fx = full.getContext('2d');
  const d = fx.createImageData(W, H); d.data.set(px); fx.putImageData(d, 0, 0);
  const c = createCanvas(Math.round(w * scale), Math.round(h * scale)), cx = c.getContext('2d');
  cx.drawImage(full, x0, y0, w, h, 0, 0, c.width, c.height);
  const buf = await c.encode('webp', 84);
  writeFileSync(join(OUT, dir, id + '.webp'), buf);
  console.log(dir, id, w + 'x' + h, (buf.length / 1024).toFixed(0) + 'KB');
  return { id, src: `media/characters/rig/${dir}/${id}.webp`, x: x0, y: y0, w, h };
}

// ---------------- SNOWMAN ----------------
async function snowman() {
  const dir = 'snowman'; mkdirSync(join(OUT, dir), { recursive: true });
  const { S, A, K, lum } = await load('snowman');
  const core = new Uint8Array(W * H);
  for (let y = 690; y < 1140; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, i = p * 4; if (A[p] < .5) continue;
    const l = x < 262 && (y < 880 || x < 190), r = x > 638 && (y < 880 || x > 710);
    if ((l || r) && S[i] - S[i + 1] < 45 && S[i] - S[i + 2] > 4 && lum(i) < 178) core[p] = 1;
  }
  for (const sideL of [true, false]) { // largest component per side
    const lab = new Int32Array(W * H); let best = 0, bestN = 0, id = 0;
    for (let p = 0; p < W * H; p++) {
      if (!core[p] || lab[p] || ((p % W) < 450) !== sideL) continue;
      id++; let n = 0; const st = [p]; lab[p] = id;
      while (st.length) { const q = st.pop(); n++; for (const o of [1, -1, W, -W, W + 1, W - 1, -W + 1, -W - 1]) { const z = q + o; if (core[z] && !lab[z]) { lab[z] = id; st.push(z); } } }
      if (n > bestN) { bestN = n; best = id; }
    }
    for (let p = 0; p < W * H; p++) if (lab[p] && lab[p] !== best) core[p] = 0;
  }
  const arm = new Uint8Array(W * H);
  for (let y = 8; y < H - 8; y++) for (let x = 8; x < W - 8; x++) {
    const p = y * W + x; if (!A[p]) continue;
    let hit = 0; for (let dy = -8; dy <= 8 && !hit; dy += 2) for (let dx = -8; dx <= 8; dx += 2) if (core[p + dy * W + dx]) { hit = 1; break; }
    if (!hit) continue; const i = p * 4;
    if (lum(i) > 180 && S[i + 2] >= S[i] - 6 && A[p] > .5) continue;
    if (S[i] - S[i + 1] > 45) continue;
    arm[p] = 1;
  }
  { // detached leftovers
    const conn = new Uint8Array(W * H); const st = [1100 * W + 450]; conn[st[0]] = 1;
    while (st.length) { const q = st.pop(); for (const o of [1, -1, W, -W]) { const z = q + o; if (!conn[z] && A[z] > .5 && !arm[z]) { conn[z] = 1; st.push(z); } } }
    for (let y = 690; y < 1160; y++) for (let x = 3; x < W - 3; x++) {
      const p = y * W + x; if (!(x < 262 || x > 638) || arm[p] || conn[p] || A[p] <= 0) continue;
      let near = 0; for (let dy = -2; dy <= 2 && !near; dy++) for (let dx = -2; dx <= 2; dx++) if (conn[p + dy * W + dx]) { near = 1; break; }
      if (!near) { const i = p * 4; arm[p] = (lum(i) > 165 && S[i + 2] >= S[i] - 6) ? 2 : 1; }
    }
  }
  const HC = [448, 458], HR = 226, head = new Uint8Array(W * H);
  for (let y = 150; y < 700; y++) for (let x = 150; x < 750; x++) {
    const p = y * W + x, i = p * 4; if (A[p] <= 0 || arm[p]) continue;
    if (y >= 555 && (x - HC[0]) ** 2 + (y - HC[1]) ** 2 > HR * HR) continue;
    const warm = S[i] - S[i + 2] > 18;
    if (y >= 575 && warm) continue;
    if (y >= 560 && (x < 300 || x > 600) && warm) continue;
    if (y >= 560 && S[i] - S[i + 1] > 40) continue;
    head[p] = 1;
  }
  // mouth erase on a copy used for the head
  const KH = K.slice();
  const m = new Uint8Array(W * H);
  for (let y = 524; y < 580; y++) for (let x = 368; x < 548; x++) if (lum((y * W + x) * 4) < 192) m[y * W + x] = 1;
  inpaint(KH, S, dilate(m, 5, [360, 512, 556, 590]), [360, 512, 556, 590], [262, 462, 86, 56]);
  // extend head down behind the scarf
  for (let x = 210; x < 690; x++) {
    let low = -1; for (let y = 699; y >= 200; y--) if (head[y * W + x] && A[y * W + x] > .95) { low = y; break; }
    if (low < 0) continue;
    for (let y = low + 1; y < low + 45; y++) {
      if ((x - HC[0]) ** 2 + (y - HC[1]) ** 2 > (HR + 6) ** 2) break;
      const s = ((low - (y - low) % 6) * W + x) * 4, t = (y * W + x) * 4;
      for (let k = 0; k < 3; k++) KH[t + k] = KH[s + k]; KH[t + 3] = 255; head[y * W + x] = 2;
    }
  }
  let parts;
  const PD = join(SRC, 'snowman-rig', 'parts');
  if (existsSync(join(PD, 'middle.png'))) {
    // Separate parts (Gasan, 2026-12-03): balls, scarf ring, scarf end, arms, head. What is visible comes
    // from the original picture; the drawn parts (snowman-rig/parts, made in GPT) only fill what was hidden.
    const gen = async (name, fit) => {
      const im = await loadImage(join(PD, name + '.png')), c = createCanvas(W, H), x = c.getContext('2d');
      x.drawImage(im, 0, 0, W, H); const s = x.getImageData(0, 0, W, H).data;
      let x0 = W, x1 = 0, y0 = H, y1 = 0;
      for (let p = 0, i = 0; p < W * H; p++, i += 4) {
        const g = s[i + 1] - Math.max(s[i], s[i + 2]), a = clamp(1 - (g - 25) / 110);
        if (g > 0) s[i + 1] = Math.max(s[i], s[i + 2]) + Math.min(g, 6); s[i + 3] = a * 255;
        if (a > .5) { const xx = p % W, yy = (p / W) | 0; if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
      }
      x.putImageData(new ImageData(s, W, H), 0, 0);
      const k = fit.w / (x1 - x0), o = createCanvas(W, H), ox = o.getContext('2d'); ox.imageSmoothingQuality = 'high';
      const tx = fit.cx - (x0 + x1) / 2 * k, ty = fit.bottom != null ? fit.bottom - y1 * k : fit.top - y0 * k;
      ox.drawImage(c, 0, 0, W, H, tx, ty, W * k, H * k);
      return ox.getImageData(0, 0, W, H).data;
    };
    const comp = (G, own, K = KO) => { const o = new Uint8ClampedArray(W * H * 4);
      if (G) { // match the drawn part's colour to the original where both show the same thing
        const sk = [0, 0, 0], sg = [0, 0, 0]; let n = 0;
        for (let p = 0, i = 0; p < W * H; p++, i += 4) if (own(p) && K[i + 3] > 240 && G[i + 3] > 240) { n++; for (let c = 0; c < 3; c++) { sk[c] += K[i + c]; sg[c] += G[i + c]; } }
        if (n > 500) { const gain = sk.map((s, c) => s / sg[c]); G = G.slice(); for (let i = 0; i < G.length; i += 4) for (let c = 0; c < 3; c++) G[i + c] = G[i + c] * gain[c]; }
      }
      for (let p = 0, i = 0; p < W * H; p++, i += 4) {
        const w = own(p) ? K[i + 3] / 255 : 0, ga = G ? G[i + 3] / 255 : 0, a = w + ga * (1 - w);
        if (a <= 0) continue;
        for (let c = 0; c < 3; c++) o[i + c] = (K[i + c] * w + (G ? G[i + c] : 0) * ga * (1 - w)) / a;
        o[i + 3] = a * 255;
      } return o; };
    const KO = K, HKo = KH; // head: original face (mouth erased, extended down), drawn part fills behind the scarf
    const body = p => A[p] > 0 && !arm[p] && head[p] !== 1, warm = i => S[i] - S[i + 2] > 18 || S[i] - S[i + 1] > 40;
    // knit that the arm cut picked up near the shoulders belongs to the scarf
    for (let y = 560; y < 800; y++) for (let x = 150; x < 750; x++) { const p = y * W + x, i = p * 4; if (arm[p] && warm(i) && (lum(i) > 150 || S[i] - S[i + 1] > 45)) arm[p] = 0; }
    const scarf = new Uint8Array(W * H);
    for (let y = 540; y < 1120; y++) for (let x = 150; x < 750; x++) { const p = y * W + x; if (body(p) && warm(p * 4)) scarf[p] = 1; }
    { // close small gaps (light knit highlights), so no loose slivers break off the scarf
      const bx = [150, 540, 750, 1120], d = dilate(scarf, 5, bx), inv = new Uint8Array(W * H);
      for (let p = 0; p < W * H; p++) inv[p] = d[p] ? 0 : 1;
      const e = dilate(inv, 5, bx);
      for (let y = bx[1]; y < bx[3]; y++) for (let x = bx[0]; x < bx[2]; x++) { const p = y * W + x; if (!e[p] && body(p)) scarf[p] = 1; }
    }
    // where the scarf meets the arms: everything that is not dark bark belongs to the scarf
    for (let y = 660; y < 785; y++) for (const [xa, xb] of [[215, 280], [620, 690]]) for (let x = xa; x < xb; x++) { const p = y * W + x, i = p * 4; if (A[p] > 0 && head[p] !== 1 && lum(i) > 125 && S[i] >= S[i + 2] + 4 && (arm[p] || scarf[p - 3] || scarf[p + 3] || scarf[p - 3 * W])) { arm[p] = 0; scarf[p] = 1; } }
    const endM = p => { const x = p % W, y = (p / W) | 0; return scarf[p] && x < 410 && y > 772 - (x - 250) * .08; };
    const inMid = p => { const x = p % W, y = (p / W) | 0; return ((x - 443) / 222) ** 2 + ((y - 822) / 135) ** 2 <= 1; };
    const endBox = p => { const x = p % W, y = (p / W) | 0; return x > 195 && x < 415 && y > 740 && y < 1075; };
    const snow = p => body(p) && !scarf[p] && (p % W) > 150 && (p % W) < 735;
    // snow behind the hanging scarf end: grown from the snow around it, with the ball's own grain,
    // so the balls keep their exact colour and shading when the scarf swings away
    // only real snow pixels are used as known values; scarf and threads are unknown and grown over
    // only inside the outline of the two balls, never in the air around them
    const inBalls = p => { const x = p % W, y = (p / W) | 0; return ((x - 443) / 220) ** 2 + ((y - 822) / 134) ** 2 <= 1 || ((x - 440) / 287) ** 2 + ((y - 1078) / 287) ** 2 <= 1; };
    const ub = [170, 700, 440, 1100], und = new Uint8Array(W * H), KS = K.slice();
    const snowLike = p => { const i = p * 4; return A[p] > .9 && !scarf[p] && S[i + 2] >= S[i] + 3 && lum(i) > 135; };
    for (let y = ub[1]; y < ub[3]; y++) for (let x = ub[0]; x < ub[2]; x++) { const p = y * W + x; if (A[p] > 0 && !arm[p] && head[p] !== 1 && !snowLike(p) && inBalls(p)) und[p] = 1; }
    { const f = [0, 1, 2].map(c => { const a = new Float32Array(W * H); for (let p = 0; p < W * H; p++) a[p] = und[p] ? 225 : K[p * 4 + c]; return a; });
      const ok = p => und[p] || snowLike(p);
      for (let it = 0; it < 700; it++) for (let y = ub[1]; y < ub[3]; y++) for (let x = ub[0]; x < ub[2]; x++) {
        const p = y * W + x; if (!und[p]) continue;
        for (let c = 0; c < 3; c++) { let s = 0, n = 0; for (const o of [-1, 1, -W, W]) if (ok(p + o)) { s += f[c][p + o]; n++; } if (n) f[c][p] = s / n; }
      }
      const blur = (c, q) => { let s = 0; for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) s += S[(q + dy * W + dx) * 4 + c]; return s / 49; };
      for (let y = ub[1]; y < ub[3]; y++) for (let x = ub[0]; x < ub[2]; x++) { const p = y * W + x; if (!und[p]) continue;
        const q = (1100 + (y - ub[1]) % 60) * W + 470 + (x - ub[0]) % 80;
        for (let c = 0; c < 3; c++) KS[p * 4 + c] = f[c][p] + (S[q * 4 + c] - blur(c, q)) * .9; KS[p * 4 + 3] = 255; }
    }
    const ball = p => snow(p) || (und[p] && A[p] > 0);
    const Gb = await gen('bottom', { cx: 440, w: 578, bottom: 1366 }), Gm = await gen('middle', { cx: 443, w: 440, bottom: 958 });
    const Gh = await gen('head', { cx: 448, w: 452, top: 232 }), Ge = await gen('scarf-end', { cx: 322, w: 190, bottom: 1062 });
    const KHd = comp(Gh, p => head[p]); for (let p = 0, i = 0; p < W * H; p++, i += 4) if (head[p]) for (let c = 0; c < 4; c++) KHd[i + c] = HKo[i + c];
    parts = [
      { ...(await part(dir, 'armL', K, p => arm[p] === 1 && p % W < 450)), pivot: [258, 722] },
      { ...(await part(dir, 'armR', K, p => arm[p] === 1 && p % W >= 450)), pivot: [642, 722] },
      // Gasan: both balls are one still body, behind the head and the scarf; the arms sit behind it
      { ...(await part(dir, 'body', (() => {
        const B = comp(Gb, p => ball(p) && !inMid(p) && (p / W | 0) > 900, KS), M = comp(Gm, p => ball(p) && inMid(p), KS);
        for (let p = 0, i = 0; p < W * H; p++, i += 4) { const y = (p / W) | 0;
          const ba = y > 830 ? B[i + 3] / 255 : 0, ma = y > 560 && y < 990 ? M[i + 3] / 255 : 0, a = ma + ba * (1 - ma);
          for (let c = 0; c < 3; c++) B[i + c] = a ? (M[i + c] * ma + B[i + c] * ba * (1 - ma)) / a : 0; B[i + 3] = a * 255; }
        return B; })(), p => snow(p) || inBalls(p) ? 1 : 0)), pivot: [450, 1362] },  // the drawn fill never sticks out of the balls
      { ...(await part(dir, 'head', KHd, p => (p / W | 0) < 760)), pivot: [450, 640], face: true },
      { ...(await part(dir, 'scarfEnd', comp(null, endM), p => { const y = (p / W) | 0, i = p * 4;
        if (y <= 700) return 0;
        if (endM(p)) return S[i + 2] >= S[i] - 3 && lum(i) > 105 ? 0 : 1;  // snow seen between the fringe threads stays on the ball
        return y < 800 ? 1 : 0; })), pivot: [330, 770], bend: { root: 790 } },
      { ...(await part(dir, 'scarfWrap', comp(null, p => scarf[p] && !endM(p)), () => 1)), pivot: [450, 660] }
    ];
  } else parts = [
    { ...(await part(dir, 'armL', K, p => arm[p] === 1 && p % W < 450)), pivot: [258, 722] },
    { ...(await part(dir, 'armR', K, p => arm[p] === 1 && p % W >= 450)), pivot: [642, 722] },
    { ...(await part(dir, 'head', KH, p => head[p])), pivot: [450, 625], face: true },
    { ...(await part(dir, 'body', K, p => !arm[p] && head[p] !== 1)), pivot: [450, 1362] }
  ];
  return {
    name: 'snowman', motion: 'snowman', w: W, h: H, base: [450, 1362], portrait: [190, 220, 520, 560],
    parts,
    eyes: [{ cx: 391, cy: 387, rx: 49, ry: 51 }, { cx: 515, cy: 389, rx: 47, ry: 51 }],
    lid: ['rgb(230,233,240)', 'rgb(220,223,231)', 'rgb(203,207,217)'], lidLine: 'rgba(70,72,85,0.9)',
    mouth: { cx: 456, cy: 531, hw: 79, depth: 38.5, exp: 2.2, angle: 0, rest: 0, open: 44, lift: .58, line: '#33221d', lineW: 3.8,
      in1: '#250a0e', in2: '#4b1a20', tongue: '#c2525c', teeth: '#f6f2ea', shadow: 'rgba(70,80,110,0.28)' }
  };
}

// ---------------- GHOST (Сквознячок) ----------------
async function ghost() {
  const dir = 'ghost'; mkdirSync(join(OUT, dir), { recursive: true });
  const { S, A, K, lum } = await load('ghost');
  const m = new Uint8Array(W * H);
  for (let y = 590; y < 700; y++) for (let x = 305; x < 545; x++) if (lum((y * W + x) * 4) < 180) m[y * W + x] = 1;
  const KB = K.slice();
  inpaint(KB, S, dilate(m, 9, [295, 580, 555, 712]), [295, 580, 555, 712], [360, 712, 120, 50], .8);
  const LA = [243, 697], LB = [160, 805], RA = [730, 815], RB = [658, 697];
  // arm = arm side of the cut line, inside a region that follows the green gap above each joint
  const QL = [[195, 600], [10, 600], [10, 845], [185, 845], [268, 700], [243, 690], [205, 665]];
  const QR = [[700, 600], [890, 600], [890, 860], [715, 860], [632, 700], [655, 690], [680, 665]];
  const wL = p => { const x = p % W, y = (p / W) | 0; if (y < 600 || y > 845 || x > 270) return 0; return inPoly(QL, x, y) ? smooth(-6, 6, side(LA, LB, x, y)) : 0; };
  const wR = p => { const x = p % W, y = (p / W) | 0; if (y < 600 || y > 860 || x < 630) return 0; return inPoly(QR, x, y) ? smooth(-6, 6, side(RA, RB, x, y)) : 0; };
  // one whole image; the arms bend through a deformed mesh (bones with soft weights), no cuts
  void wL; void wR;
  const parts = [
    { ...(await part(dir, 'full', KB, () => 1)), pivot: [450, 1000], face: true,
      mesh: { cell: 22, noodle: 12, follow: 6, trail: true, smoke: { cell: 240 }, wave: { y0: 650, y1: 1350, amp: 16, base: 3 },
        bones: [
          { id: 'armL', pivot: [262, 722], line: [LA, LB], feather: [-25, 25], x: [215, 275, -1], cut: [[168, 560], [236, 714], 8], hand: [140, 700], r: [170, 240] },
          { id: 'armR', pivot: [640, 722], line: [RA, RB], feather: [-25, 25], x: [625, 685, 1], cuts: [[[640, 720], [704, 560], 8], [[800, 800], [690, 830], 8]], hand: [760, 700], r: [170, 240] },
              { id: 'crest', pivot: [600, 420], len: 200, hand: [760, 330], r: [60, 200] },
              { id: 'wispR', pivot: [700, 890], len: 90, cuts: [[[690, 830], [800, 800], 8]], hand: [765, 850], r: [40, 120] },
              { id: 'tail', pivot: [620, 1090], len: 320, cuts: [[[300, 1160], [640, 1070], 12]], hand: [480, 1290], r: [100, 300] }
        ] } }
  ];
  return {
    name: 'ghost', motion: 'ghost', w: W, h: H, base: [450, 1000], portrait: [200, 300, 520, 560],
    parts,
    eyes: [{ cx: 341, cy: 559, rx: 50, ry: 52 }, { cx: 481, cy: 546, rx: 49, ry: 51 }],
    lid: ['rgb(188,222,242)', 'rgb(168,206,232)', 'rgb(140,184,214)'], lidLine: 'rgba(40,85,125,0.9)',
    mouth: { cx: 422, cy: 624, hw: 100, depth: 22, exp: 1.8, angle: -11.5, rest: .16, open: 52, lift: .5, line: '#123150', lineW: 3.4,
      in1: '#0e2a47', in2: '#22507a', tongue: '#e58aa6', teeth: null, shadow: 'rgba(40,90,140,0.25)' }
  };
}

// ---------------- SANTA (Дед Мороз) ----------------
// Built from the layered rig in characters/santa-rig (body without the waving arm and staff,
// a jointed left arm: upper arm -> forearm -> mitten, shoulder fur, lower beard). Face as before.
async function sprite(dir, id, file, from = 'santa-rig-v2/parts') {
  const img = await loadImage(join(SRC, from, file)), c = createCanvas(img.width, img.height);
  c.getContext('2d').drawImage(img, 0, 0);
  const buf = await c.encode('webp', 86); writeFileSync(join(OUT, dir, id + '.webp'), buf);
  console.log(dir, id, img.width + 'x' + img.height, Math.round(buf.length / 1024) + 'KB');
  return { id, src: `media/characters/rig/${dir}/${id}.webp`, w: img.width, h: img.height };
}
// Mouth shapes drawn by Gasan (full face pictures that differ only around the mouth): find where they
// differ, cut that box out of each one with a soft edge, and keep the "rest" face as the base picture.
const VIS = ['rest', 'mbp', 'a', 'o', 'u', 'i', 'e', 'fv', 's', 'sh'];
async function mouths(dir, who, [ox, oy]) {
  const ims = {}; let w = 0, h = 0;
  for (const v of VIS) { const im = await loadImage(join(SRC, 'mouths', who, v + '.png')); w = im.width; h = im.height;
    const c = createCanvas(w, h), x = c.getContext('2d'); x.drawImage(im, 0, 0); ims[v] = x.getImageData(0, 0, w, h).data; }
  const R = ims.rest, m = new Float32Array(w * h);
  for (const v of VIS) for (let p = 0; p < w * h; p++) { const i = p * 4, d = Math.abs(ims[v][i] - R[i]) + Math.abs(ims[v][i + 1] - R[i + 1]) + Math.abs(ims[v][i + 2] - R[i + 2]); if (d > 30) m[p] = 1; }
  // grow the changed area a little and soften its edge (box blur, twice)
  const blur = (a, r) => { const o = new Float32Array(a.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, n = 0; for (let k = -r; k <= r; k++) { const xx = x + k; if (xx >= 0 && xx < w) { s += a[y * w + xx]; n++; } } o[y * w + x] = s / n; }
    const q = new Float32Array(a.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, n = 0; for (let k = -r; k <= r; k++) { const yy = y + k; if (yy >= 0 && yy < h) { s += o[yy * w + x]; n++; } } q[y * w + x] = s / n; }
    return q; };
  let g = blur(m, 4); for (let p = 0; p < w * h; p++) g[p] = g[p] > .02 ? 1 : 0;
  g = blur(blur(g, 3), 3);
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (g[y * w + x] > .01) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, out = [];
  for (const v of VIS) {
    const c = createCanvas(bw, bh), x = c.getContext('2d'), id = x.createImageData(bw, bh);
    for (let y = 0; y < bh; y++) for (let xx = 0; xx < bw; xx++) { const p = (y + y0) * w + xx + x0, i = p * 4, k = (y * bw + xx) * 4;
      id.data[k] = ims[v][i]; id.data[k + 1] = ims[v][i + 1]; id.data[k + 2] = ims[v][i + 2]; id.data[k + 3] = ims[v][i + 3] * g[p]; }
    x.putImageData(id, 0, 0);
    const buf = await c.encode('webp', 90); writeFileSync(join(OUT, dir, 'mouth_' + v + '.webp'), buf);
    out.push({ id: 'mouth_' + v, src: `media/characters/rig/${dir}/mouth_${v}.webp`, w: bw, h: bh, x: ox + x0, y: oy + y0, viseme: v });
  }
  console.log(dir, 'mouths', bw + 'x' + bh, 'at', ox + x0, oy + y0);
  // base face: the "rest" picture as a whole
  const bc = createCanvas(w, h); bc.getContext('2d').drawImage(await loadImage(join(SRC, 'mouths', who, 'rest.png')), 0, 0);
  const bb = await bc.encode('webp', 88); writeFileSync(join(OUT, dir, 'head.webp'), bb);
  return { head: { id: 'head', src: `media/characters/rig/${dir}/head.webp`, w, h, x: ox, y: oy, face: true }, patches: out };
}
// Santa from Gasan's layered rig (santa-rig-v2): every piece is its own picture, the arms are
// shoulder -> elbow -> wrist chains, the right hand holds the staff, the beard sways under the chin.
async function santa() {
  const dir = 'santa'; mkdirSync(join(OUT, dir), { recursive: true });
  const R = JSON.parse(readFileSync(join(SRC, 'santa-rig-v2/parts/rig.json'), 'utf8')), L = R.layers, A = R.arms;
  const { S, lum } = await load('santa');               // original art: texture for the mouth fill
  // the face piece, placed on the full canvas (it matches santa.png pixel for pixel)
  const hi = await loadImage(join(SRC, 'santa-rig-v2/parts/head-face.png')), bc = createCanvas(W, H), bx = bc.getContext('2d');
  bx.drawImage(hi, L.headFace.origin[0], L.headFace.origin[1]);
  const KB = new Uint8ClampedArray(bx.getImageData(0, 0, W, H).data), K = KB.slice();
  const m = new Uint8Array(W * H);
  for (let y = 430; y < 492; y++) for (let x = 395; x < 515; x++) {
    if (((x - 453) / 55) ** 2 + ((y - 461) / 27) ** 2 > 1 || y < 436) continue;
    m[y * W + x] = 1;
  }
  inpaint(KB, S, dilate(m, 3, [388, 425, 522, 498]), [388, 425, 522, 498], [380, 540, 100, 50], .9);
  const over = p => { const x = p % W, y = (p / W) | 0; if (y < 395 || y > 452 || x < 340 || x > 570) return 0; const i = p * 4;
    const l = lum(i), sat = Math.max(S[i], S[i + 1], S[i + 2]) - Math.min(S[i], S[i + 1], S[i + 2]);
    const bright = smooth(165, 195, l) * (1 - smooth(45, 70, sat));
    const lim = 1 - smooth(436, 443, y) * (Math.abs(x - 453) < 60 ? 1 : 0);
    return bright * lim; };
  const at = (o, l) => ({ ...o, x: l.origin[0], y: l.origin[1] });
  // Gasan preferred the animated mouth over the drawn mouth pictures (2026-12-03); mouths() stays for later
  const M = null;
  const parts = [
    ...(M ? [M.head, ...M.patches] : [{ ...(await part(dir, 'head', KB, () => 1)), face: true, layer: 'head' }, { ...(await part(dir, 'over', K, over)), overlay: true }]),
    at(await sprite(dir, 'coat', 'coat.png'), L.coat),
    at(await sprite(dir, 'hat', 'hat.png'), L.hat),
    at(await sprite(dir, 'beardUpper', 'beard-upper.png'), L.beardUpper),
    { ...at(await sprite(dir, 'beardLower', 'beard-lower.png'), L.beardLower), root: L.beardLower.anchor },
    at(await sprite(dir, 'collarR', 'collar-right.png'), L.collarRight),
    at(await sprite(dir, 'collarL', 'collar-left.png'), L.collarLeft),
    at(await sprite(dir, 'bootR', 'boot-right.png'), L.bootRight),
    at(await sprite(dir, 'bootL', 'boot-left.png'), L.bootLeft),
    { ...(await sprite(dir, 'staff', 'staff.png')), grip: L.staff.grip, ground: L.staff.ground, gripOff: L.staff.rightGripOffset }
  ];
  for (const s of ['left', 'right']) {
    const a = A[s];
    parts.push({ ...(await sprite(dir, s + 'Upper', s + '-upper-arm.png')), pin: a.shoulderPin, elbow: a.elbowInUpper });
    parts.push({ ...(await sprite(dir, s + 'Fore', s + '-forearm.png')), pin: a.elbowInForearm, wrist: a.wristInForearm });
    parts.push({ ...(await sprite(dir, s + 'Cuff', s + '-cuff.png')), off: a.cuffOffsetInForearm });
    for (const k of ['rest', 'open', 'grip']) parts.push({ ...(await sprite(dir, s + 'Mitten_' + k, `${s}-mitten-${k}.png`)), pin: a.wristInMitten });
  }
  return {
    name: 'santa', motion: 'santa', layered: true, w: W, h: H, base: [449, 1391], portrait: [215, 180, 470, 500],
    visemes: M ? VIS : null,
    // Gasan's pose (2026-12-03, his reference picture): arms do not move; the right fist holds the staff at the chest,
    // the left fist rests on the hip. [shoulder, elbow, wrist, forearm length, mitten, cuff turns with the hand]
    pose: { right: [38, -150, 112, .42, 'grip', true], left: [-58, 78, 10, .75, 'grip', true], staffGround: [160, 1400] },
    roots: R.roots, shoulders: { left: A.left.shoulder, right: A.right.shoulder }, staffAt: [190, 1405],
    // the hand on the staff: the arm hangs relaxed, the hand holds the shaft a little lower (no squashed sleeve)
    staffGrip: [29, 490], gripArm: { f: 1, side: 1 },
    parts,
    eyes: [{ cx: 421, cy: 357, rx: 20, ry: 11 }, { cx: 489, cy: 357, rx: 18, ry: 11 }],
    lid: ['rgb(238,178,150)', 'rgb(228,160,132)', 'rgb(210,138,112)'], lidLine: 'rgba(120,60,45,0.9)',
    mouth: { cx: 453, cy: 440, hw: 48, depth: 4, exp: 2, angle: 0, rest: .12, open: 40, lift: 0, line: '#7a2a22', lineW: 3,
      in1: '#2a0606', in2: '#5a1515', tongue: '#d8707a', teeth: '#fbf6ee', lip: '#e39a88', shadow: null }
  };
}// Santa as one whole picture (Gasan, 2026-12-03: arms are part of the model, pose from santa-pose.webp:
// staff in the right fist at the chest, left fist on the hip). The picture is scaled onto the usual canvas;
// the face gets blinking eyelids and the voice-driven mouth, the arms do not move.
async function santaPicture() {
  const dir = 'santa'; mkdirSync(join(OUT, dir), { recursive: true });
  // Gasan's picture (green screen, 941x1672), scaled onto the 900x1600 canvas
  const im = await loadImage(readFileSync(join(SRC, 'santa-pose2.png'))), k = W / im.width, ox = 0, oy = 0;
  const c = createCanvas(W, H), x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
  x.drawImage(im, ox, oy, im.width * k, im.height * k);
  const S = x.getImageData(0, 0, W, H).data, K = new Uint8ClampedArray(S.length);
  for (let p = 0, i = 0; p < W * H; p++, i += 4) {
    const r = S[i], b = S[i + 2], d = S[i + 1] - Math.max(r, b), a = clamp(1 - (d - 25) / 110);
    K[i] = r; K[i + 1] = d > 0 ? Math.max(r, b) + Math.min(d, 6) : S[i + 1]; K[i + 2] = b; K[i + 3] = a * S[i + 3];
  }
  const KB = K.slice();
  const P = (px, py) => [ox + px * k, oy + py * k], lum = i => .3 * S[i] + .59 * S[i + 1] + .11 * S[i + 2];
  // lower edge of the mustache over the mouth: an arch, high in the middle, lower at the corners
  const [mx] = P(475, 0), edge = xx => P(0, 411 + 10 * Math.min(1, ((xx - mx) / (62 * k)) ** 2))[1];
  // the open smile is filled with beard; the animated mouth is drawn there instead
  const [cx, cy] = P(475, 440), m = new Uint8Array(W * H), box = [Math.round(cx - 80 * k), Math.round(P(0, 400)[1]), Math.round(cx + 80 * k), Math.round(P(0, 478)[1])];
  for (let y = box[1]; y < box[3]; y++) for (let xx = box[0]; xx < box[2]; xx++)
    if (((xx - cx) / (66 * k)) ** 2 + ((y - cy) / (28 * k)) ** 2 <= 1 && y >= edge(xx) - 1) m[y * W + xx] = 1;
  const [tx, ty] = P(440, 472);
  inpaint(KB, S, dilate(m, 3, box), box, [Math.round(tx), Math.round(ty), Math.round(70 * k), Math.round(30 * k)], .9);
  // mustache over the new mouth: bright, unsaturated fur above its lower edge
  const [ax, ay] = P(390, 380), [bx, by] = P(560, 432);
  const over = p => { const xx = p % W, y = (p / W) | 0; if (y < ay || y > by || xx < ax || xx > bx) return 0; const i = p * 4;
    const l = lum(i), sat = Math.max(S[i], S[i + 1], S[i + 2]) - Math.min(S[i], S[i + 1], S[i + 2]);
    const bright = smooth(165, 200, l) * (1 - smooth(40, 70, sat));
    return bright * (1 - smooth(edge(xx) - 3, edge(xx) + 2, y)); };
  const base = P(470, 1525);
  const parts = [
    { ...(await part(dir, 'body', KB, () => 1)), pivot: base, face: true },
    { ...(await part(dir, 'over', K, over)), pivot: base, overlay: true }
  ];
  const [e1x, e1y] = P(437.5, 325), [e2x, e2y] = P(510, 325), r = v => Math.round(v);
  return {
    name: 'santa', motion: 'santa', w: W, h: H, base, parts,
    portrait: [r(P(285, 0)[0]), r(P(0, 130)[1]), r(375 * k), r(375 * k)],
    eyes: [{ cx: e1x, cy: e1y, rx: 21 * k, ry: 9.5 * k }, { cx: e2x, cy: e2y, rx: 20 * k, ry: 9.5 * k }],
    lid: ['rgb(242,186,158)', 'rgb(232,168,140)', 'rgb(214,146,120)'], lidLine: 'rgba(120,60,45,0.9)',
    mouth: { cx: mx, cy: P(0, 413)[1], hw: 50 * k, depth: 4, exp: 2, angle: 0, rest: 0, open: 40 * k, lift: 0, line: '#7a2a22', lineW: 3,
      in1: '#2a0606', in2: '#5a1515', tongue: '#d8707a', teeth: '#fbf6ee', lip: '#e8a08e', lipDark: '#c97868', shadow: null },
    // the beard rides on the jaw: 20% of the mouth opening, strongest under the chin, fading to the tip
    beard: { x0: r(P(290, 0)[0]), x1: r(P(660, 0)[0]), y0: r(P(0, 436)[1]), chin: r(P(0, 480)[1]), tip: r(P(0, 1080)[1]), k: .2, feather: r(70 * k) }
  };
}mkdirSync(OUT, { recursive: true });
const rigs = { snowman: await snowman(), ghost: await ghost(), santa: await santaPicture() };
for (const r of Object.values(rigs)) { // content box used for full-body framing
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  for (const p of r.parts) { if (p.x == null) continue; x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + p.w); y1 = Math.max(y1, p.y + p.h); }
  const m = 50; r.box = [x0 - m, y0 - m, x1 - x0 + 2 * m, y1 - y0 + 2 * m];
}
rigs.ghost.portrait = [175, 330, 560, 560];
{ // framing: room for the staff and the open hand only when the arms move
  if (rigs.santa.layered) rigs.santa.box = rigs.santa.pose ? [40, 150, 860, 1360] : [40, 150, 1000, 1360]; }
writeFileSync(join(OUT, 'rigs.json'), JSON.stringify(rigs));
console.log('rigs.json written');
