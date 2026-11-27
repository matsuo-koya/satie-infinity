/* 残響を掛けたピアノサンプルを public/salamander-rev/ に作る。
   非力な端末では、3.6秒の畳み込み残響を端末で回すと音声が間に合わない
   （再生中でも、先回しの合成でも）。そこで同じ残響をあらかじめ掛けておく。

   中身はアプリの残響（Tone.Reverb: decay 3.6 / preDelay 0.02 / wet 0.3）と同じ:
     ・応答 ＝ 白色雑音 × 指数減衰（Tone.Reverb の作り方）
     ・利得 ＝ ConvolverNode の normalize と同じ式
     ・混ぜ ＝ 等パワー（dry cos / wet sin）
   使い方: npm run bake:reverb   （ffmpeg が要る） */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "public", "salamander"), OUT = join(ROOT, "public", "salamander-rev");
const SR = 44100, DECAY = 3.6, PRE = 0.02, WET = 0.3;
const DRY_G = Math.cos(WET * Math.PI / 2), WET_G = Math.sin(WET * Math.PI / 2);

/* 作り直しても同じ音になるよう、乱数は種を固定する */
let seed = 0x5a71e;
const rand = () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/* 応答 */
const irLen = Math.ceil((DECAY + PRE) * SR), i0 = Math.floor(PRE * SR);
const tc = Math.log(DECAY + 1) / Math.log(200);
const ir = [0, 1].map(() => {
  const d = new Float64Array(irLen);
  for (let i = i0; i < irLen; i++) d[i] = (rand() * 2 - 1) * Math.exp(-(i - i0) / SR / tc);
  return d;
});
/* ConvolverNode の normalize（Blink の calculateNormalizationScale） */
let power = 0;
for (const ch of ir) for (const v of ch) power += v * v;
power = Math.max(Math.sqrt(power / (2 * irLen)), 0.000125);
const scale = (1 / power) * 0.00125 * (44100 / SR);

/* FFT（基数2） */
function fft(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI / len) * (inv ? -1 : 1), wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
function convolve(x, h) {
  const m = x.length + h.length - 1;
  let n = 1; while (n < m) n <<= 1;
  const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
  ar.set(x); br.set(h);
  fft(ar, ai, false); fft(br, bi, false);
  for (let i = 0; i < n; i++) {
    const r = ar[i] * br[i] - ai[i] * bi[i];
    ai[i] = ar[i] * bi[i] + ai[i] * br[i]; ar[i] = r;
  }
  fft(ar, ai, true);
  return ar.subarray(0, m);
}

mkdirSync(OUT, { recursive: true });
const files = readdirSync(SRC).filter((f) => f.endsWith(".mp3")).sort();
let peakAll = 0;
for (const f of files) {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", join(SRC, f), "-f", "f32le", "-ac", "2", "-ar", String(SR), "-"],
    { maxBuffer: 1 << 30 });
  const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const n = pcm.length / 2, m = n + irLen - 1;
  const out = new Float32Array(m * 2);
  let peak = 0;
  for (let ch = 0; ch < 2; ch++) {
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = pcm[i * 2 + ch];
    const w = convolve(x, ir[ch]);
    for (let i = 0; i < m; i++) {
      const v = (i < n ? x[i] * DRY_G : 0) + w[i] * scale * WET_G;
      out[i * 2 + ch] = v; peak = Math.max(peak, Math.abs(v));
    }
  }
  peakAll = Math.max(peakAll, peak);
  /* 尾の末尾は無音まで滑らかに落とす（切り口でプツッと鳴らないように） */
  const fade = Math.floor(0.25 * SR);
  for (let i = 0; i < fade; i++) { const g = i / fade; out[(m - 1 - i) * 2] *= g; out[(m - 1 - i) * 2 + 1] *= g; }
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ac", "2", "-ar", String(SR), "-i", "-",
    "-c:a", "libmp3lame", "-b:a", "64k", join(OUT, f)], { input: Buffer.from(out.buffer), maxBuffer: 1 << 30 });
  process.stdout.write(`  ${f}  ${(n / SR).toFixed(1)}s → ${(m / SR).toFixed(1)}s  peak ${peak.toFixed(3)}\n`);
}
writeFileSync(join(OUT, "CREDITS.txt"), `Salamander Grand Piano — V3（残響つき）
Yamaha C5 の録音を Alexander Holm 氏が制作。
ライセンス: Creative Commons Attribution 3.0 (CC-BY 3.0)
https://archive.org/details/SalamanderGrandPianoV3

public/salamander/ の mp3 に、アプリと同じ残響（減衰3.6秒・wet 0.3）を
あらかじめ掛けて作った改変版。非力な端末で、残響の計算を省くために使う。
作り直すには: npm run bake:reverb
`);
console.log(`✓ ${files.length} samples in public/salamander-rev/  (peak ${peakAll.toFixed(3)}, scale ${scale.toFixed(5)})`);
