// Builds puppet rigs (cut-out parts + face description) from the green-screen character models.
// usage: node rig.mjs <characters dir> <out dir>
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { writeFileSync, mkdirSync } from 'node:fs';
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
  const parts = [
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
async function santa() {
  const dir = 'santa'; mkdirSync(join(OUT, dir), { recursive: true });
  const { S, A, K, lum } = await load('santa');
  const KB = K.slice();
  // mouth: ellipse under the mustache
  const m = new Uint8Array(W * H);
  for (let y = 430; y < 492; y++) for (let x = 395; x < 515; x++) {
    if (((x - 453) / 55) ** 2 + ((y - 461) / 27) ** 2 > 1 || y < 436) continue;
    m[y * W + x] = 1;
  }
  inpaint(KB, S, dilate(m, 3, [388, 425, 522, 498]), [388, 425, 522, 498], [380, 540, 100, 50], .9);
  // mustache overlay: bright fur above the mouth line, redrawn over the new mouth
  const over = p => { const x = p % W, y = (p / W) | 0; if (y < 395 || y > 452 || x < 340 || x > 570) return 0; const i = p * 4;
    const l = lum(i), sat = Math.max(S[i], S[i + 1], S[i + 2]) - Math.min(S[i], S[i + 1], S[i + 2]);
    const bright = smooth(165, 195, l) * (1 - smooth(45, 70, sat));
    const lim = 1 - smooth(436, 443, y) * (Math.abs(x - 453) < 60 ? 1 : 0);
    return bright * lim; };
  const poly = [[245, 530], [262, 580], [238, 640], [232, 760], [232, 860], [214, 890], [212, 960], [185, 1015], [80, 1015], [55, 860], [95, 760], [120, 600], [180, 528]];
  const arm = new Uint8Array(W * H);
  for (let y = 520; y < 1020; y++) for (let x = 40; x < 270; x++) if (A[y * W + x] > 0 && inPoly(poly, x, y)) arm[y * W + x] = 1;
  // fill the coat behind the arm (mirror the coat texture leftwards)
  const KC = KB.slice();
  for (let y = 560; y < 1015; y++) {
    let xb = -1; for (let x = 150; x < 320; x++) { const p = y * W + x; if (!arm[p] && A[p] > .9) { xb = x; break; } }
    if (xb < 0) continue;
    for (let k = 1; k <= 40; k++) { const t = y * W + xb - k, s = y * W + xb + k; if (!arm[t]) continue; for (let c = 0; c < 4; c++) KC[t * 4 + c] = KB[s * 4 + c]; KC[t * 4 + 3] = 255; arm[t] = 2; }
  }
  const parts = [
    { ...(await part(dir, 'body', KC, p => arm[p] !== 1)), pivot: [450, 1385], face: true },
    { ...(await part(dir, 'over', K, over)), pivot: [450, 1385], overlay: true },
    { ...(await part(dir, 'armL', K, p => arm[p] === 1)), pivot: [228, 585] }
  ];
  return {
    name: 'santa', motion: 'santa', w: W, h: H, base: [450, 1385], portrait: [215, 180, 470, 500],
    parts,
    eyes: [{ cx: 421, cy: 357, rx: 20, ry: 11 }, { cx: 489, cy: 357, rx: 18, ry: 11 }],
    lid: ['rgb(238,178,150)', 'rgb(228,160,132)', 'rgb(210,138,112)'], lidLine: 'rgba(120,60,45,0.9)',
    mouth: { cx: 453, cy: 440, hw: 48, depth: 4, exp: 2, angle: 0, rest: .12, open: 40, lift: 0, line: '#7a2a22', lineW: 3,
      in1: '#2a0606', in2: '#5a1515', tongue: '#d8707a', teeth: '#fbf6ee', lip: '#e39a88', shadow: null }
  };
}

mkdirSync(OUT, { recursive: true });
const rigs = { snowman: await snowman(), ghost: await ghost(), santa: await santa() };
for (const r of Object.values(rigs)) { // content box used for full-body framing
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  for (const p of r.parts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + p.w); y1 = Math.max(y1, p.y + p.h); }
  const m = 50; r.box = [x0 - m, y0 - m, x1 - x0 + 2 * m, y1 - y0 + 2 * m];
}
rigs.ghost.portrait = [175, 330, 560, 560];
writeFileSync(join(OUT, 'rigs.json'), JSON.stringify(rigs));
console.log('rigs.json written');
