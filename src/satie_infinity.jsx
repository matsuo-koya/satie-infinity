import React, { useState, useRef, useEffect, useCallback } from "react";
import * as Tone from "tone";

/* ══════════════════════════════════════════════════════════════
   SATIE ∞ — 無限サティ機関
   骨格：無限バッハ機関 / SLOWHAND ∞ と同系
   位相生成 → 先読みスケジューラ → Salamander(または felt fallback)
   ══════════════════════════════════════════════════════════════ */

/* ─── 性能プロファイル ───────────────────────────────
   非力なAndroid端末（例: KTC MegPad A25Q5 / Snapdragon 662）では、
   音声バッファが小さいと処理が間に合わず音が割れる（アンダーラン）。
   生成して流すだけで即応性は要らないので、軽量モードでは
   バッファを大きく取り（latencyHint: "playback"）、先読みも長くする。
   タブレットのChromeは既定で「PC版サイト」を名乗りUAからAndroidが消えるので、
   タッチ対応のLinuxも同じ扱いにする。
   ?perf=lite / ?perf=full で強制、画面のボタンで切り替え（localStorageに保存）。 */
export const PERF = (() => {
  const base = { lite: false, auto: false, touch: false };
  if (typeof window === "undefined" || typeof navigator === "undefined") return base;
  let force = null;
  try {
    const q = new URLSearchParams(window.location.search).get("perf");
    force = q === "lite" || q === "full" ? q : window.localStorage.getItem("satie.perf");
    if (force !== "lite" && force !== "full") force = null;
  } catch (e) {}
  const ua = navigator.userAgent || "", plat = navigator.platform || "";
  let coarse = false;
  try { coarse = window.matchMedia("(any-pointer: coarse)").matches; } catch (e) {}
  const touch = (navigator.maxTouchPoints || 0) > 0 || coarse;
  const mobileUA = /Android|iPhone|iPad|iPod/i.test(ua);
  const touchDesktopUA = touch && (/Linux/i.test(plat) || /Mac/i.test(plat)) && !/CrOS/.test(ua);
  const weak = (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 4;
  const auto = mobileUA || touchDesktopUA || weak;
  return { lite: force ? force === "lite" : auto, auto, touch, forced: force,
    why: `${mobileUA ? "携帯UA" : touchDesktopUA ? "タッチ" : weak ? "非力" : "該当なし"}/touch${navigator.maxTouchPoints || 0}/${plat}/${navigator.hardwareConcurrency || "?"}核` };
})();
/* 軽量モードの描画は30fpsから始める。音声と同じCPUを取り合うので、まず音を優先する */
const FPS_PREF = (() => { try { return window.localStorage.getItem("satie.fps"); } catch (e) { return null; } })();
const DPR_CAP = PERF.lite ? 1.5 : 2;          /* 画素数を抑える。1080pパネルなら実質そのまま */
const TAIL_N = PERF.lite ? 6 : 10;            /* 落下する音の尾の分割数 */
const CORE_WAIT = PERF.lite ? 15000 : 2500;   /* 合成音に落とす前にSalamanderを待つ時間 */
/* 音声バッファの大きさ（秒）。実機では "playback" でも21msしか取られなかったので、数値で求める。
   ?lat=0.3 のように変えて試せる */
const LAT_HINT = (() => {
  try { const v = parseFloat(new URLSearchParams(window.location.search).get("lat")); if (v > 0 && v <= 1) return v; } catch (e) {}
  return 0.2;
})();
if (PERF.lite) {
  try {
    /* Tone は読み込まれた時点で既定のコンテキストを作っている。差し替えたら
       古いほうは閉じる（開いたままだと音声スレッドが2本走り続ける） */
    const old = Tone.getContext();
    Tone.setContext(new Tone.Context({ latencyHint: LAT_HINT, lookAhead: 0.3 }));
    try { old.dispose(); } catch (e) {}
  } catch (e) { console.warn("[satie] 音声コンテキストを軽量設定にできず:", e); }
}

/* ─── 描画の使い回し ───────────────────────────────
   紙地・五線・音部記号・鍵盤は毎フレーム同じ絵なので、一度描いて貼る。
   ctx の拡大率に合わせた解像度で持つので、貼っても滲まない */
const LAYERS = new Map();
let FONT_GEN = 0;                             /* 書体が届いたら作り直す */
function layer(ctx, key, w, h, paint) {
  const sc = Math.abs(ctx.getTransform().a) || 1;
  const k = `${key}|${w}|${h}|${sc}|${FONT_GEN}`;
  let cv = LAYERS.get(k);
  if (!cv) {
    if (LAYERS.size > 16) LAYERS.clear();
    cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.ceil(w * sc)); cv.height = Math.max(1, Math.ceil(h * sc));
    const c = cv.getContext("2d");
    c.setTransform(sc, 0, 0, sc, 0, 0);
    paint(c);
    LAYERS.set(k, cv);
  }
  ctx.drawImage(cv, 0, 0, cv.width / sc, cv.height / sc);
}

/* ─── 汎用 ─── */
const NN = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const midiName = (m) => NN[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const rnd = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function wpick(list) {
  const t = list.reduce((s, i) => s + i.w, 0);
  let r = Math.random() * t;
  for (const i of list) { r -= i.w; if (r <= 0) return i; }
  return list[list.length - 1];
}

/* ─── 五線譜の綴り ───────────────────────────────
   MIDI番号だけでは五線のどこに置くか決まらない（G# と Ab は同じ音・違う位置）。
   旋法から各音度の音名を決め、臨時記号が最も少なくなる綴りを採る。 */
const LETTER_PC = [0, 2, 4, 5, 7, 9, 11];        /* C D E F G A B */
/* 調号の作法。♯は F C G D A E B、♭は B E A D G C F の順に並べ、
   置く高さも音名ごとに決まっている（数字は五線上の段数、ト音譜表） */
const SHARP_SEQ = [3, 0, 4, 1, 5, 2, 6];
const FLAT_SEQ = [6, 2, 5, 1, 4, 0, 3];
const SIG_STEP = {
  sharp: { 3: 38, 0: 35, 4: 39, 1: 36, 5: 33, 2: 37, 6: 34 },
  flat: { 6: 34, 2: 37, 5: 33, 1: 36, 4: 32, 0: 35, 3: 31 },
};
/* ヘ音譜表は2オクターヴ下。五線から落ちるものは1オクターヴ上げて収める */
const sigStep = (L, alt, bass) => {
  let s = (alt > 0 ? SIG_STEP.sharp : SIG_STEP.flat)[L];
  if (bass) { s -= 14; if (s < 18) s += 7; }
  return s;
};
const wrap12 = (x) => (((x % 12) + 18) % 12) - 6; /* -6..5 に畳む */
/* 五線上の絶対段数。C4 を 28 とし、1段＝線と間の間隔の半分 */
const stepOf = (midi, L, alt) => (Math.floor((midi - alt) / 12) - 1) * 7 + L;

export function buildSpell(root, scaleName) {
  const scale = SCALES[scaleName], rootPc = ((root % 12) + 12) % 12;
  let best = null;
  for (let L0 = 0; L0 < 7; L0++) {
    const letters = [], alts = [], pcs = [];
    let ok = true, cost = 0;
    for (let i = 0; i < scale.length; i++) {
      const L = (L0 + i) % 7, pc = (rootPc + scale[i]) % 12;
      const alt = wrap12(pc - LETTER_PC[L]);
      if (Math.abs(alt) > 2) { ok = false; break; }
      letters.push(L); alts.push(alt); pcs.push(pc); cost += Math.abs(alt);
    }
    if (ok && (!best || cost < best.cost)) best = { letters, alts, pcs, cost };
  }
  /* どう綴っても破綻する旋法は半音階的に逃がす */
  if (!best) best = { letters: [], alts: [], pcs: [], cost: 0 };
  const sigMap = {};
  best.letters.forEach((L, i) => { if (best.alts[i]) sigMap[L] = best.alts[i]; });
  const inScale = new Set(best.letters);
  /* 調号は作法どおりの順に。旋法なので♯と♭が同居しうる。その場合は♭を先に置く */
  const sigList = Object.entries(sigMap).map(([L, a]) => ({ L: +L, alt: a }))
    .sort((a, b) => (a.alt < 0 ? 0 : 1) - (b.alt < 0 ? 0 : 1)
      || (a.alt < 0 ? FLAT_SEQ : SHARP_SEQ).indexOf(a.L) - (a.alt < 0 ? FLAT_SEQ : SHARP_SEQ).indexOf(b.L));
  return { ...best, sigMap, inScale, sigList };
}
const SPELL_CACHE = new Map();
export const getSpell = (root, scaleName) => {
  const k = `${((root % 12) + 12) % 12}:${scaleName}`;
  if (!SPELL_CACHE.has(k)) SPELL_CACHE.set(k, buildSpell(root, scaleName));
  return SPELL_CACHE.get(k);
};

/* 1音を「五線上の段数」と「書くべき変化記号」に translate する */
export function spellNote(midi, sg) {
  const pc = ((midi % 12) + 12) % 12;
  let L, alt;
  const i = sg.pcs.indexOf(pc);
  if (i >= 0) { L = sg.letters[i]; alt = sg.alts[i]; }
  else {
    /* 旋法外の音。変化量が小さく、かつその旋法が使っている音名を優先 */
    let bestA = 9;
    for (let c = 0; c < 7; c++) {
      const a = wrap12(pc - LETTER_PC[c]);
      const better = Math.abs(a) < Math.abs(bestA)
        || (Math.abs(a) === Math.abs(bestA) && sg.inScale.has(c) && !sg.inScale.has(L));
      if (Math.abs(a) <= 2 && better) { L = c; bestA = a; }
    }
    alt = bestA;
  }
  const sigAlt = sg.sigMap[L] || 0;
  /* alt も返す。臨時記号を書くかどうかは「今出ている調号」と比べて決めるので、
     判定は描画時に行う（転調しても画面上の音符が調号と矛盾しないように） */
  return { step: stepOf(midi, L, alt), alt, acc: alt === sigAlt ? null : alt };
}
/* その調号のもとで、この音に臨時記号が要るか */
export const accFor = (step, alt, sg) =>
  (alt === (sg.sigMap[((step % 7) + 7) % 7] || 0) ? null : alt);

/* ─── 旋法 ─── */
export const SCALES = {
  ionian: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  aeolian: [0, 2, 3, 5, 7, 8, 10],
  harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
  doubleHarmonic: [0, 1, 4, 5, 7, 8, 11],
};
const SCALE_JA = {
  ionian: "イオニア", dorian: "ドリア", phrygian: "フリギア", lydian: "リディア",
  mixolydian: "ミクソリディア", aeolian: "エオリア",
  harmonicMinor: "和声的短音階", doubleHarmonic: "二重和声音階",
};
const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII"];

const sp = (root, sc, deg) => {
  const L = sc.length, o = Math.floor(deg / L), i = ((deg % L) + L) % L;
  return root + 12 * o + sc[i];
};
const chordAt = (root, sc, deg, size) => {
  const out = [];
  for (let i = 0; i < size; i++) out.push(sp(root, sc, deg + i * 2));
  return out;
};
const fold = (m, lo, hi) => { while (m < lo) m += 12; while (m > hi) m -= 12; return m; };
const voice = (ps, lo, hi) => [...new Set(ps.map((p) => fold(p, lo, hi)))].sort((a, b) => a - b);

/* サティ的根音進行：3度関係と保続を厚く、属七解決は薄く */
const MOVES = [
  { d: 0, w: 1.6 }, { d: 2, w: 5 }, { d: -2, w: 5 }, { d: 1, w: 3 },
  { d: -1, w: 3 }, { d: 3, w: 4 }, { d: -3, w: 2.4 }, { d: 4, w: 1 }, { d: -4, w: 1 },
];
const nextDeg = (d) => d + wpick(MOVES).d;

/* ─── 実譜から採った定数 ───────────────────────────────
   同梱の《3つのジムノペディ》を計測すると、次の発音まで届かない音＝
   切れる音が 0%（丁度55% / 重なる45%）。サティはペダルを踏んだまま書いており、
   音が切れる場所がない。生成側も必ず次の音へ渡す。
   旋律の音域も実譜に合わせる（実譜の右手は 60–84 に収まる） */
const LEG = 1.04;                     /* 次の発音を少し越える長さ */
const MEL_HI = 84;                    /* 旋律の上限。実譜はここを越えない */

/* ─── 偏差機関 ───────────────────────────────
   反復は聴き手の予測を固める。固まった予測の上でだけ、微小なズレが
   偏差として際立つ。慣れが飽和したら偏差を入れ、驚きが過大なら
   反復へ戻して予測を建て直す。
   matsuo-koya/deviation-infinity の構造を、サティの語彙に移したもの。

   サティは反復の作曲家（ヴェクサシオン840回、ジムノペディは同じ発想の3変奏）
   なので、毎回作り直すより、主題を保って少しずつ動かすほうが原理的に近い。 */

/* 旋律の地盤。偏差が何をしてもここは必ず戻す。
   地盤が動くと一貫性を測る基準そのものが消え、偏差が偏差として聴こえない */
function anchorMotif(mo, beats) {
  /* 総音価はフレーズ長に合わせる。ここがずれると小節線が動く */
  const sum = mo.dur.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - beats) > 0.01) {
    const k = mo.dur.length - 1;
    mo.dur[k] = clamp(mo.dur[k] + (beats - sum), 0.5, beats);
  }
  mo.deg[0] = Math.round(mo.deg[0] / 2) * 2;   /* 頭は和音の音に置く */
  return mo;
}

/* 偏差の語彙。重みつき */
const MOTIF_OPS = [
  { w: 3.2, fn: (mo) => {
      const i = 1 + Math.floor(Math.random() * (mo.deg.length - 1));
      mo.deg[i] += pick([1, -1, 1, -1, 2, -2]);
      return `${i + 1}番目の音を動かす`; } },
  { w: 2.2, fn: (mo) => {
      if (mo.dur.length < 2) return null;
      const i = Math.floor(Math.random() * mo.dur.length);
      let j = Math.floor(Math.random() * mo.dur.length);
      if (i === j) j = (j + 1) % mo.dur.length;
      const t = mo.dur[i]; mo.dur[i] = mo.dur[j]; mo.dur[j] = t;
      return `${i + 1}番目と${j + 1}番目の音価を入れ替える`; } },
  { w: 1.8, fn: (mo) => {
      const n = 2 + Math.floor(Math.random() * 2);
      const a = Math.floor(Math.random() * Math.max(1, mo.deg.length - n));
      const d = pick([1, -1, 2, -2]);
      for (let i = a; i < Math.min(mo.deg.length, a + n); i++) mo.deg[i] += d;
      return `${a + 1}番目からの${n}音を${d > 0 ? "上" : "下"}へ`; } },
  { w: 1.4, fn: (mo) => {
      const a = Math.floor(Math.random() * Math.max(1, mo.deg.length - 3));
      const seg = mo.deg.slice(a, a + 3);
      if (seg.length < 2) return null;
      const p0 = seg[0];
      seg.forEach((v, i) => (mo.deg[a + i] = p0 - (v - p0)));
      return `${a + 1}番目からの${seg.length}音を反行`; } },
  { w: 1.2, fn: (mo) => {
      const i = Math.floor(Math.random() * mo.deg.length);
      mo.orn[i] = mo.orn[i] ? 0 : 1;
      return `${i + 1}番目の装飾を${mo.orn[i] ? "足す" : "取る"}`; } },
  { w: 1.0, fn: (mo) => {
      const i = Math.floor(Math.random() * mo.deg.length);
      mo.rest[i] = mo.rest[i] ? 0 : 1;
      if (mo.rest.every((r) => r)) mo.rest[0] = 0;    /* 全部休符にはしない */
      return `${i + 1}番目を${mo.rest[i] ? "休符に" : "鳴らす"}`; } },
  { w: 0.7, fn: (mo) => {
      const d = pick([2, -2]);
      for (let i = 0; i < mo.deg.length; i++) mo.deg[i] += d;
      return `主題全体を3度${d > 0 ? "上" : "下"}へ`; } },
];

/* 慣れ ＝ 変わらずに繰り返された回数から。反復が予測を固める。
   原典（EDM）は1小節≒2秒だが、ここは1フレーズ≒10秒。同じ時定数だと
   偏差の間隔が90秒を超えて静止画になるので、尺度を合わせて縮める */
const familiarityOf = (age) => 1 - Math.exp(-age / 2);

/* 制御。慣れが飽和したら偏差を入れ、驚きが過大なら反復へ戻す */
function stepDeviation(mem, beats, appetite) {
  const mo = mem.motif;
  mem.fam = familiarityOf(mem.age);
  if (mem.freeze > 0) { mem.freeze--; mem.age++; mem.last = `反復して予測を建て直す（あと${mem.freeze}）`; return; }
  let n = 0;
  const p = clamp((mem.fam - 0.35) * 2.0, 0, 1) * 0.7 * appetite;
  if (Math.random() < p) n = 1;
  if (mem.fam > 0.9 && Math.random() < 0.45 * appetite) n++;
  if (!n) { mem.age++; mem.last = "反復"; return; }
  const before = mo.deg.slice(), bdur = mo.dur.slice();
  const done = [];
  for (let k = 0; k < n; k++) {
    const op = wpick(MOTIF_OPS);
    const r = op.fn(mo);
    if (r) done.push(r);
  }
  anchorMotif(mo, beats);
  /* 驚き ＝ 実際に変わった割合 */
  let ch = 0;
  mo.deg.forEach((v, i) => { if (v !== before[i] || mo.dur[i] !== bdur[i]) ch++; });
  mem.surprise = ch / mo.deg.length;
  mem.devCount += done.length;
  mem.age = 0;
  mem.last = done.join(" / ") || "反復";
  if (mem.surprise > 0.45) mem.freeze = 1 + Math.floor(Math.random() * 3);
}

/* ─── 旋律生成（共通） ─── */
/* 主題を1つ立てる。以後はこれを保って偏差だけを入れていく */
export function newMotif({ beats, durPool, startDeg, orn }) {
  const deg = [], dur = [], orns = [], rest = [];
  let t = 0, d0 = startDeg;
  let target = startDeg + pick([-5, -4, -3, -2, 2, 3, 4, 5]);
  let guard = 0;
  while (t < beats - 0.01 && guard++ < 64) {
    let d = pick(durPool);
    if (t + d > beats) d = beats - t;
    if (d < 0.45) break;
    const dir = Math.sign(target - d0) || pick([1, -1]);
    d0 += dir * (Math.random() < 0.74 ? 1 : pick([2, 3, 4]));
    if (Math.abs(target - d0) <= 1 && Math.random() < 0.45)
      target = d0 + pick([-5, -4, -3, 3, 4, 5]);
    deg.push(d0); dur.push(d);
    orns.push(Math.random() < orn ? 1 : 0);
    rest.push(0);
    t += d;
  }
  if (!deg.length) { deg.push(startDeg); dur.push(beats); orns.push(0); rest.push(0); }
  return anchorMotif({ deg, dur, orn: orns, rest, beats }, beats);
}

/* 主題を音符に起こす。mem を渡すと偏差機関が働き、主題は保たれる */
export function makeMelody({ sc, root, beats, beat, startDeg, durPool, reg, orn, rest, vel, mem, appetite }) {
  let mo;
  if (mem) {
    if (!mem.motif || mem.motif.beats !== beats) {
      mem.motif = newMotif({ beats, durPool, startDeg, orn });
      mem.age = 0; mem.freeze = 0; mem.devCount = 0; mem.fam = 0; mem.surprise = 0;
      mem.last = "主題を立てる";
    } else stepDeviation(mem, beats, appetite == null ? 1 : appetite);
    mo = mem.motif;
  } else mo = newMotif({ beats, durPool, startDeg, orn });

  const notes = [];
  const hi = Math.min(reg[1], MEL_HI);
  let t = 0, deg = 0;
  for (let i = 0; i < mo.deg.length && t < beats - 0.01; i++) {
    const d = Math.min(mo.dur[i], beats - t);
    if (d < 0.2) break;
    deg = mo.deg[i];
    let midi = sp(root, sc, deg);
    while (midi < reg[0]) { deg += sc.length; midi = sp(root, sc, deg); }
    while (midi > hi) { deg -= sc.length; midi = sp(root, sc, deg); }
    if (mo.rest[i] || (!mem && rest > 0 && Math.random() < rest)) {
      /* 休符。サティは穴を空けるより音を保つので、多くは直前を伸ばす */
      const last = notes[notes.length - 1];
      if (last && Math.random() < 0.7) last.dur += d * beat;
      t += d; continue;
    }
    if (mo.orn[i]) {
      notes.push({ off: (t - 0.09) * beat, midi: sp(root, sc, deg + pick([1, -1, 2])),
        dur: 0.1 * beat, vel: vel * 0.66, hand: "R" });
      if (Math.random() < 0.4)
        notes.push({ off: (t - 0.19) * beat, midi: sp(root, sc, deg + pick([-1, 1])),
          dur: 0.1 * beat, vel: vel * 0.6, hand: "R" });
    }
    notes.push({ off: t * beat, midi, dur: d * beat * LEG, vel: vel * rnd(0.86, 1.14), hand: "R" });
    t += d;
  }
  const last = notes[notes.length - 1];
  if (last) last.dur = Math.max(last.dur, (beats * beat - last.off) * LEG);
  return { notes, endDeg: deg };
}

/* 様式ごとの主題の記憶 */
const mem = (m, key) => (m.mem[key] = m.mem[key] || {});

/* ─── 各様式エンジン ─── */
function genGymnopedie(m) {
  const beat = 60 / m.tempo, bar = beat * 3, bars = 4;
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  if (m.phraseCount % 4 === 0) { m.gA = m.deg; m.gB = nextDeg(m.deg); }
  for (let b = 0; b < bars; b++) {
    const deg = b % 2 === 0 ? m.gA : m.gB;
    const ch = chordAt(root, sc, deg, 4);
    notes.push({ off: b * bar, midi: fold(sp(root, sc, deg), 33, 45), dur: bar * LEG, vel: 0.30, hand: "L" });
    voice(ch.slice(1), 52, 69).forEach((p, i) =>
      notes.push({ off: b * bar + beat + i * 0.009, midi: p, dur: (bar - beat) * LEG, vel: 0.23, hand: "L" }));
  }
  const mel = makeMelody({ sc, root, beats: bars * 3 - 1.5, beat, startDeg: m.melDeg,
    durPool: [3, 2, 1, 1.5, 4, 6, 3, 2], reg: [62, 81], orn: 0.05, rest: 0.10, vel: 0.40,
    mem: mem(m, "gymnopedie"), appetite: m.appetite });
  mel.notes.forEach((n) => notes.push({ ...n, off: n.off + beat }));
  m.deg = m.gB; m.melDeg = mel.endDeg;
  m.chordLabel = ROMAN[((m.gA % 7) + 7) % 7] + "M7 ⇄ " + ROMAN[((m.gB % 7) + 7) % 7] + "M7";
  m.note = "低音—和音の2拍子的伴奏の上を、拍を跨いだ長い旋律が漂う。長7度が終止せずに置かれる。";
  return { notes, length: bars * bar, bar };
}

function genGnossienne(m) {
  const beat = 60 / m.tempo, bar = beat * 4, bars = 2;
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  const degs = [];
  for (let b = 0; b < bars; b++) {
    const deg = b === 0 ? m.deg : nextDeg(m.deg);
    degs.push(deg);
    notes.push({ off: b * bar, midi: fold(sp(root, sc, deg), 33, 45), dur: bar * LEG, vel: 0.28, hand: "L" });
    const ch = voice(chordAt(root, sc, deg, 4).slice(1), 50, 66);
    for (let k = 1; k < 4; k++)
      ch.forEach((p, i) => notes.push({ off: b * bar + k * beat + i * 0.008, midi: p, dur: beat * LEG, vel: 0.19, hand: "L" }));
  }
  m.deg = degs[degs.length - 1];
  const mel = makeMelody({ sc, root, beats: bars * 4, beat, startDeg: m.melDeg,
    durPool: [1, 0.5, 1.5, 2, 3, 0.75, 1], reg: [60, 81], orn: 0.34, rest: 0.13, vel: 0.42,
    mem: mem(m, "gnossienne"), appetite: m.appetite });
  mel.notes.forEach((n) => notes.push(n));
  m.melDeg = mel.endDeg;
  m.chordLabel = degs.map((d) => ROMAN[((d % 7) + 7) % 7]).join(" → ");
  m.note = "小節線のない流儀。左手は8分の定型を刻み続け、右手が装飾音と気まぐれな伸縮で歌う。";
  return { notes, length: bars * bar, bar: 0 };   /* 原譜に小節線がない */
}

function genSarabande(m) {
  const beat = 60 / (m.tempo * 0.9), bar = beat * 3, bars = 4;
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  let deg = m.deg;
  for (let b = 0; b < bars; b++) {
    for (const k of [0, 2]) {
      const stack = [0, 2, 4, 6, 8].map((i) => sp(root, sc, deg + i));
      let sh = 0;
      while (stack[4] + sh > 86) sh -= 12;
      while (stack[4] + sh < 74) sh += 12;
      const v = stack.map((p) => p + sh);
      v.forEach((p, i) =>
        notes.push({ off: b * bar + k * beat + i * 0.011, midi: p, dur: (k === 0 ? 2 : 1) * beat * LEG,
          vel: i === 4 ? 0.38 : 0.20, hand: i === 4 ? "R" : "L" }));
      notes.push({ off: b * bar + k * beat, midi: fold(v[0], 34, 46), dur: (k === 0 ? 2 : 1) * beat * LEG, vel: 0.27, hand: "L" });
      deg += pick([-1, 1, -2, 2, -1, 1]);
      if (Math.random() < 0.2) deg = nextDeg(deg);
    }
  }
  m.deg = deg; m.chordLabel = "9の和音の平行進行";
  m.note = "9の和音を解決させないまま平行に滑らせる。1887年の《サラバンド》が印象派を10年先取りした手つき。";
  return { notes, length: bars * bar, bar };
}

function genOgive(m) {
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  if (!m.ogive || m.ogiveStage === 0) {
    const ph = []; let d = pick([0, 2, 4]);
    for (let i = 0; i < 9; i++) { ph.push(d); d += pick([1, -1, 1, -1, 2, -2, 0]); }
    m.ogive = ph;
  }
  const stage = m.ogiveStage % 4;
  const unit = rnd(0.95, 1.35);
  let t = 0;
  m.ogive.forEach((d) => {
    const base = sp(root, sc, d);
    if (stage === 0) notes.push({ off: t, midi: fold(base, 60, 72), dur: unit * LEG, vel: 0.34, hand: "R" });
    else if (stage === 1) {
      voice(chordAt(root, sc, d, 4), 62, 84).forEach((p, i) =>
        notes.push({ off: t + i * 0.006, midi: p, dur: unit * LEG, vel: 0.20, hand: i === 3 ? "R" : "L" }));
    } else if (stage === 2) {
      const v = voice(chordAt(root, sc, d, 4), 55, 79);
      v.forEach((p, i) => notes.push({ off: t + i * 0.005, midi: p, dur: unit * LEG, vel: 0.55, hand: "R" }));
      notes.push({ off: t, midi: fold(base, 31, 43), dur: unit * LEG, vel: 0.6, hand: "L" });
      notes.push({ off: t, midi: fold(base, 43, 55), dur: unit * LEG, vel: 0.55, hand: "L" });
    } else notes.push({ off: t, midi: fold(base, 48, 60), dur: unit * LEG, vel: 0.15, hand: "L" });
    t += unit;
  });
  m.ogiveStage = (m.ogiveStage + 1) % 4;
  m.chordLabel = ["単旋律", "和声づけ p", "オクターヴ重ね ff", "単旋律 ppp"][stage];
  m.note = "グレゴリオ聖歌をそのまま鍵盤に移し、同じ旋律を強弱と厚みだけ変えて4回並べる。展開部は存在しない。";
  return { notes, length: t + rnd(1.4, 3.2), bar: 0 };   /* 聖歌なので小節線なし */
}

function genVexations(m) {
  const notes = [];
  if (!m.vexTheme) {
    let p = 45; const th = [p];
    for (let i = 0; i < 12; i++) { p += pick([-3, -4, 3, 4, -6, 6, 1, -1, -5, 5]); p = clamp(p, 34, 55); th.push(p); }
    m.vexTheme = th;
    m.vexH = [0, 1].map(() => th.map(() => pick([[3, 6, 10], [4, 7, 10], [3, 7, 11], [4, 8, 11], [3, 6, 9]])));
  }
  const stage = m.vexStage % 4;
  const unit = 1.55;
  m.vexTheme.forEach((b, i) => {
    notes.push({ off: i * unit, midi: b, dur: unit * LEG, vel: 0.20, hand: "L" });
    if (stage === 1 || stage === 3) {
      const h = m.vexH[stage === 1 ? 0 : 1][i];
      h.forEach((iv, k) => notes.push({ off: i * unit + k * 0.008, midi: b + 12 + iv, dur: unit * LEG, vel: 0.15, hand: "R" }));
    }
  });
  m.vexStage++;
  if (m.vexStage % 4 === 0) m.vexCount++;
  m.chordLabel = ["主題（単声）", "和声づけ その1", "主題（単声）", "和声づけ その2"][stage];
  m.note = `同じ13音の主題と2つの和声づけを、ただ交互に。サティの指示は840回。現在 ${m.vexCount} / 840。`;
  return { notes, length: m.vexTheme.length * unit + 0.9, bar: 0 };   /* 原譜に小節線がない */
}

/* 音階上を3つ飛ばしで積むと、3度堆積ではなく4度堆積になる */
function genFilsDesEtoiles(m) {
  const beat = 60 / (m.tempo * 0.82), bar = beat * 2, bars = 6;
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  let deg = m.deg; const degs = [];
  for (let b = 0; b < bars; b++) {
    degs.push(deg);
    const stack = [0, 3, 6, 9, 12].map((i) => sp(root, sc, deg + i));
    let sh = 0;
    while (stack[0] + sh < 47) sh += 12;
    while (stack[0] + sh > 59) sh -= 12;
    stack.map((p) => p + sh).forEach((p, i) =>
      notes.push({ off: b * bar + i * 0.013, midi: p, dur: bar * LEG,
        vel: i === 4 ? 0.29 : 0.17, hand: i < 2 ? "L" : "R" }));
    notes.push({ off: b * bar, midi: fold(sp(root, sc, deg), 33, 45), dur: bar * LEG, vel: 0.24, hand: "L" });
    deg += pick([0, 1, -1, 2, -2, 1, -1]);
  }
  m.deg = deg;
  /* 和音だけでは4秒に1打の静止画になる。上に緩い旋律を通す */
  const mel = makeMelody({ sc, root, beats: bars * 2, beat, startDeg: m.melDeg,
    durPool: [2, 1, 3, 1.5, 2, 4], reg: [67, 84], orn: 0, rest: 0.16, vel: 0.34,
    mem: mem(m, "filsDesEtoiles"), appetite: m.appetite });
  mel.notes.forEach((n) => notes.push(n));
  m.melDeg = mel.endDeg;
  m.chordLabel = degs.map((d) => ROMAN[((d % 7) + 7) % 7]).join(" ") + "（4度堆積）";
  m.note = "3度ではなく4度を積んだ和音を、解決させずにただ平行移動させる。1891年、薔薇十字教団のための劇音楽の前奏曲。";
  return { notes, length: bars * bar, bar };
}

/* 空虚5度の聖歌。3度を薄くして鐘の響きに寄せる */
function genSonneries(m) {
  const beat = 60 / (m.tempo * 0.72), bar = beat * 2, bars = 6;
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  let deg = m.deg;
  for (let b = 0; b < bars; b++) {
    const r = sp(root, sc, deg), lo = fold(r, 33, 44);
    /* 低音の空虚5度は保つ */
    notes.push({ off: b * bar, midi: lo, dur: bar * LEG, vel: 0.30, hand: "L" });
    notes.push({ off: b * bar + 0.011, midi: lo + 7, dur: bar * LEG, vel: 0.21, hand: "L" });
    /* その上の聖歌句を、小節内で拍ごとに動かす。
       2オクターヴ隔てた重ねがこの曲の肝なので、動く音にも重ねを付ける */
    const line = [deg, deg + pick([1, -1, 2]), deg + pick([0, 1, -1, 2, -2])];
    line.forEach((d, k) => {
      const p = sp(root, sc, d);
      notes.push({ off: b * bar + (k * 2) / 3 * beat, midi: fold(p, 59, 71),
        dur: (2 / 3) * beat * LEG, vel: 0.23, hand: "R" });
      notes.push({ off: b * bar + (k * 2) / 3 * beat + 0.014, midi: fold(p, 76, 88),
        dur: (2 / 3) * beat * LEG, vel: 0.26, hand: "R" });
    });
    deg += pick([1, -1, 2, -2, 3, -3, 0]);
  }
  m.deg = deg;
  m.chordLabel = "空虚5度＋2オクターヴの重ね";
  m.note = "低音は完全5度だけを鳴らし、聖歌句を2オクターヴ隔てて重ねる。教団の儀式のために書かれた、和声の進まない鐘の音楽。";
  return { notes, length: bars * bar, bar };
}

/* 分散和音の上を、まばらな旋律が漂う後期の書法 */
function genNocturne(m) {
  const beat = 60 / (m.tempo * 0.95), bar = beat * 4, bars = 2;
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  const degs = [];
  for (let b = 0; b < bars; b++) {
    const deg = b === 0 ? m.deg : nextDeg(m.deg);
    degs.push(deg);
    const arp = voice(chordAt(root, sc, deg, 4), 40, 64);
    const seq = [...arp, ...arp.slice(0, -1).reverse()];
    notes.push({ off: b * bar, midi: fold(sp(root, sc, deg), 31, 41), dur: bar * LEG, vel: 0.27, hand: "L" });
    seq.forEach((p, i) =>
      notes.push({ off: b * bar + (i * 4) / seq.length * beat, midi: p,
        dur: (4 / seq.length) * beat * LEG * 1.7, vel: 0.15 + 0.03 * Math.sin((i / seq.length) * Math.PI * 2), hand: "L" }));
  }
  m.deg = degs[degs.length - 1];
  const mel = makeMelody({ sc, root, beats: bars * 4, beat, startDeg: m.melDeg,
    durPool: [2, 3, 1.5, 4, 2, 1, 6], reg: [64, 83], orn: 0.10, rest: 0.22, vel: 0.38,
    mem: mem(m, "nocturne"), appetite: m.appetite });
  mel.notes.forEach((n) => notes.push(n));
  m.melDeg = mel.endDeg;
  m.chordLabel = degs.map((d) => ROMAN[((d % 7) + 7) % 7]).join(" → ") + "（分散）";
  m.note = "1919年の晩年様式。左手が和音をほどいて上下し、右手はほとんど休符でできている。標題も洒落もない。";
  return { notes, length: bars * bar, bar };
}

/* 酒場のワルツ。低音—和音—和音の3拍子だけは律儀に守る */
/* シャンソンのワルツ。ここだけは機能和声と厳格な拍で書く。
   ジムノペディ用の「解決しない3度関係の漂流」を酒場のワルツに当てると、
   拍も和声も定まらず、歌にならない（外部からの指摘どおりだった） */
const VALSE = [0, 0, 4, 4, 3, 3, 4, 0];        /* I I V V IV IV V I */
function genJeTeVeux(m) {
  const beat = 60 / (m.tempo * 1.55), bar = beat * 3, bars = 4;
  const sc = SCALES[m.scaleName], root = m.root, notes = [];
  const degs = [];
  for (let b = 0; b < bars; b++) {
    /* 8小節の型を2フレーズかけて回す。毎小節ランダムに動かさない */
    const deg = VALSE[(m.valseBar + b) % VALSE.length];
    degs.push(deg);
    /* ブン・チャッ・チャッ。低音は必ず1拍目、和音は2・3拍目 */
    notes.push({ off: b * bar, midi: fold(sp(root, sc, deg), 33, 45), dur: beat * LEG, vel: 0.34, hand: "L" });
    const ch = voice(chordAt(root, sc, deg, 3), 52, 67);
    for (const k of [1, 2])
      ch.forEach((p, i) => notes.push({ off: b * bar + k * beat + i * 0.006, midi: p,
        dur: beat * LEG, vel: 0.17, hand: "L" }));
  }
  m.valseBar = (m.valseBar + bars) % VALSE.length;
  m.deg = degs[degs.length - 1];
  const mel = makeMelody({ sc, root, beats: bars * 3, beat, startDeg: m.melDeg,
    durPool: [1, 1, 2, 0.5, 1.5, 3, 1, 1], reg: [65, 84], orn: 0.16, rest: 0.09, vel: 0.42,
    mem: mem(m, "jeTeVeux"), appetite: 0.55 });   /* 歌なので偏差は控えめ */
  mel.notes.forEach((n) => notes.push(n));
  m.melDeg = mel.endDeg;
  m.chordLabel = degs.map((d) => ROMAN[((d % 7) + 7) % 7]).join(" ") + "（8小節の型）";
  m.note = "モンマルトルの酒場で伴奏をして食いつないでいた頃の顔。ワルツなので拍は揺らさず、和声も型どおりに回す。";
  return { notes, length: bars * bar, bar };
}

export const ENGINES = {
  gymnopedie: { ja: "ジムノペディ", fr: "Gymnopédie", fn: genGymnopedie },
  gnossienne: { ja: "グノシエンヌ", fr: "Gnossienne", fn: genGnossienne },
  sarabande: { ja: "サラバンド", fr: "Sarabande", fn: genSarabande },
  ogive: { ja: "オジーヴ", fr: "Ogive", fn: genOgive },
  vexations: { ja: "ヴェクサシオン", fr: "Vexations", fn: genVexations },
  filsDesEtoiles: { ja: "星たちの息子", fr: "Le Fils des étoiles", fn: genFilsDesEtoiles },
  sonneries: { ja: "薔薇十字の鐘", fr: "Sonneries de la Rose+Croix", fn: genSonneries },
  nocturne: { ja: "夜想曲", fr: "Nocturne", fn: genNocturne },
  jeTeVeux: { ja: "ジュ・トゥ・ヴ", fr: "Je te veux", fn: genJeTeVeux, steady: true },
};
/* 家具の音楽（自動漂流）での出やすさ */
const ENGINE_W = [
  { k: "gymnopedie", w: 4 }, { k: "gnossienne", w: 4 }, { k: "nocturne", w: 2.6 },
  { k: "sarabande", w: 2.4 }, { k: "filsDesEtoiles", w: 2.2 }, { k: "sonneries", w: 1.8 },
  { k: "ogive", w: 1.5 }, { k: "jeTeVeux", w: 1.2 }, { k: "vexations", w: 1 },
];
const ENGINE_KEYS = Object.keys(ENGINES);

/* ─── 人間化（フレーズ末のリタルダンド＋両手のずれ） ─── */
/* 以前はフレーズごとに必ず末尾でリタルダンドをかけ、さらに位相全体を3%伸ばしていた。
   引くばかりで押し返しがないので、継ぎ目のたびに間延びして聞こえていた。
   基本は平均ゼロの押し引き（前半で溜め、後半で取り返す）にして、
   本物のリタルダンドは終止フレーズだけに置く。 */
function humanize(ph, amt, cadence, steady) {
  const L = Math.max(0.5, ph.length);
  /* sin(2πx) と sin(4πx) は x=0,1 で必ず0。両端を固定したまま中だけ揺らせる。
     |a1|+2|a2| < 1/2π を守れば時間は逆行しない。
     steady のときは押し引きも終止の減速も止める。本物と混ぜる場面では、
     生成側だけが息をすると、そこで正体が割れてしまう */
  const a1 = steady ? 0 : rnd(-1, 1) * 0.04 * amt;
  const a2 = steady ? 0 : rnd(-1, 1) * 0.02 * amt;
  const k = cadence && !steady ? 0.13 * amt : 0;
  ph.notes.forEach((n) => {
    const x = clamp(n.off / L, 0, 1);
    let u = x + a1 * Math.sin(2 * Math.PI * x) + a2 * Math.sin(4 * Math.PI * x);
    u = (u + k * u * u * u) / (1 + k);
    /* 手のずれと微細なゆらぎだけは残す。実譜側にも同じものを掛けてあるので、
       ここが揃っていれば「機械的すぎる／人間的すぎる」の差も出ない */
    n.off = u * L
      + (n.hand === "L" ? (steady ? -0.013 : -0.016) : (steady ? 0.010 : 0.013)) * amt
      + rnd(-(steady ? 0.009 : 0.012), steady ? 0.009 : 0.012) * amt;
    n.vel = clamp(n.vel * (1 + rnd(-0.08, 0.08) * amt), 0.05, 0.92);
    if (n.off < 0.004) n.off = 0.004;
  });
  ph.length = L * (cadence ? 1 + 0.05 * amt : 1);
}

/* ─── 演奏指示（原作にならった自家製） ─── */
const D_A = [["Jouez", "弾きなさい"], ["Écoutez", "聴きなさい"], ["Oubliez", "忘れなさい"],
  ["Enterrez", "埋めなさい"], ["Comptez", "数えなさい"], ["Caressez", "撫でなさい"],
  ["Interrogez", "問いなさい"], ["Ne réveillez pas", "起こしてはいけない"], ["Pesez", "量りなさい"],
  ["Pardonnez à", "許しなさい"], ["Attendez", "待ちなさい"], ["Suivez", "ついて行きなさい"]];
const D_B = [["le mardi qui hésite", "ためらっている火曜日を"], ["votre propre ombre", "あなた自身の影を"],
  ["la poussière du piano", "ピアノの埃を"], ["un chagrin poli", "礼儀正しい悲しみを"],
  ["la note d'avant", "ひとつ前の音を"], ["le silence qui a froid", "寒がっている沈黙を"],
  ["la clef perdue", "失くした鍵を"], ["une hirondelle administrative", "事務的な燕を"],
  ["le plafond bienveillant", "親切な天井を"], ["votre ennui du dimanche", "日曜日の退屈を"],
  ["la lampe qui ment", "嘘をつくランプを"], ["un souvenir mal repassé", "アイロンの下手な思い出を"]];
const D_C = [["sans y toucher", "触れずに"], ["comme si personne n'écoutait", "誰も聴いていないかのように"],
  ["avec beaucoup de politesse", "たいへん丁重に"], ["du bout des dents", "歯の先で"],
  ["en regardant ailleurs", "よそ見をしながら"], ["sur la pointe du cœur", "心のつま先で"],
  ["jusqu'à demain matin", "明日の朝まで"], ["puis excusez-vous", "そのあと謝りなさい"]];
const D_FX = [
  /* 上げ幅と下げ幅は必ず釣り合わせる。片方が大きいと、長く鳴らすうちに
     速度がその向きへ酔歩して戻らなくなる */
  ["Très lentement, comme un escalier", "とてもゆっくり、階段のように", { tempo: -6 }],
  ["Un peu plus vivant", "少し生き生きと", { tempo: 6 }],
  ["Ouvrez les rideaux", "カーテンを開けなさい", { bright: 1 }],
  ["Sans lumière", "光なしで", { bright: -1 }],
  ["Presque rien", "ほとんど無", { vel: -1 }],
  ["Avec insistance", "しつこく", { vel: 1 }],
  ["Modulez, discrètement", "ひそかに転調しなさい", { mod: 1 }],
];
function newDirection() {
  if (Math.random() < 0.3) { const d = pick(D_FX); return { fr: d[0], ja: d[1], fx: d[2] }; }
  const a = pick(D_A), b = pick(D_B), c = pick(D_C);
  return { fr: `${a[0]} ${b[0]}, ${c[0]}.`, ja: `${b[1]}${c[1]}${a[1]}。`, fx: null };
}

/* ─── SMF読み込み ───────────────────────────────
   実際の楽譜（標準MIDIファイル）をこの機関の形式に取り込む。
   format 0 / 1 に対応。tick→秒はテンポ変化を追って積算する */
function readVar(u8, p) {
  let v = 0, c;
  do { c = u8[p++]; v = (v << 7) | (c & 0x7f); } while (c & 0x80 && p < u8.length);
  return [v, p];
}
function readTrack(u8, start, end) {
  let p = start, tick = 0, run = 0;
  const ev = [];
  while (p < end) {
    let d; [d, p] = readVar(u8, p); tick += d;
    let st = u8[p];
    if (st & 0x80) { p++; run = st; } else st = run;      /* ランニングステータス */
    if (st === 0xff) {
      const meta = u8[p++]; let len; [len, p] = readVar(u8, p);
      ev.push({ tick, meta, data: u8.subarray(p, p + len) });
      p += len;
    } else if (st === 0xf0 || st === 0xf7) {
      let len; [len, p] = readVar(u8, p); p += len;
    } else {
      const k = st & 0xf0, a = u8[p++];
      const b = (k === 0xc0 || k === 0xd0) ? 0 : u8[p++];
      ev.push({ tick, st: k, ch: st & 0x0f, a, b });
    }
  }
  return ev;
}
export function parseSMF(buffer) {
  const u8 = new Uint8Array(buffer), dv = new DataView(buffer);
  const tag = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  if (u8.length < 14 || tag(0) !== "MThd") throw new Error("MIDIファイルではありません");
  const ntrk = dv.getUint16(10), div = dv.getInt16(12);
  if (div <= 0) throw new Error("SMPTE単位のMIDIには対応していません");
  let p = 8 + dv.getUint32(4);
  const tracks = [];
  for (let i = 0; i < ntrk && p + 8 <= u8.length; i++) {
    if (tag(p) !== "MTrk") break;
    const len = dv.getUint32(p + 4);
    tracks.push(readTrack(u8, p + 8, Math.min(p + 8 + len, u8.length)));
    p += 8 + len;
  }
  if (!tracks.length) throw new Error("トラックが見つかりません");

  /* テンポ地図。区間ごとの開始秒を先に積む */
  const tempo = [];
  tracks.forEach((ev) => ev.forEach((e) => {
    if (e.meta === 0x51 && e.data.length >= 3)
      tempo.push({ tick: e.tick, us: (e.data[0] << 16) | (e.data[1] << 8) | e.data[2] });
  }));
  tempo.sort((a, b) => a.tick - b.tick);
  if (!tempo.length || tempo[0].tick > 0) tempo.unshift({ tick: 0, us: 500000 });
  let acc = 0;
  tempo.forEach((t, i) => {
    t.sec = acc;
    if (i + 1 < tempo.length) acc += ((tempo[i + 1].tick - t.tick) / div) * (t.us / 1e6);
  });
  const toSec = (tick) => {
    let i = 0;
    while (i + 1 < tempo.length && tempo[i + 1].tick <= tick) i++;
    return tempo[i].sec + ((tick - tempo[i].tick) / div) * (tempo[i].us / 1e6);
  };

  /* 音の対応づけ。同じ高さが重なっても取りこぼさないよう積む */
  const notes = [], names = [];
  let title = "", keySig = null, beatsPerBar = 4;
  tracks.forEach((ev, ti) => {
    const open = new Map();
    let lastTick = 0;
    ev.forEach((e) => {
      lastTick = Math.max(lastTick, e.tick);
      if (e.meta === 0x03 && !names[ti]) names[ti] = new TextDecoder().decode(e.data).trim();
      if (e.meta === 0x01 && !title) title = new TextDecoder().decode(e.data).trim();
      if (e.meta === 0x59 && e.data.length >= 2 && !keySig)
        keySig = { sf: (e.data[0] << 24) >> 24, mi: e.data[1] };
      /* 拍子。1小節の拍数＝分子 ÷ (分母/4) */
      if (e.meta === 0x58 && e.data.length >= 2 && e.tick === 0)
        beatsPerBar = e.data[0] / (Math.pow(2, e.data[1]) / 4);
      if (e.st === 0x90 && e.b > 0) {
        const k = e.ch * 128 + e.a;
        if (!open.has(k)) open.set(k, []);
        open.get(k).push({ tick: e.tick, vel: e.b });
      } else if (e.st === 0x80 || (e.st === 0x90 && e.b === 0)) {
        const q = open.get(e.ch * 128 + e.a);
        if (q && q.length) {
          const on = q.shift();
          notes.push({ track: ti, midi: e.a, t: toSec(on.tick),
            dur: Math.max(0.06, toSec(e.tick) - toSec(on.tick)), vel: on.vel / 127 });
        }
      }
    });
    /* 閉じずに終わった音は曲末で切る */
    open.forEach((q, k) => q.forEach((on) => notes.push({
      track: ti, midi: k % 128, t: toSec(on.tick),
      dur: Math.max(0.06, toSec(lastTick) - toSec(on.tick)), vel: on.vel / 127 })));
  });
  if (!notes.length) throw new Error("音符が入っていません");
  notes.sort((a, b) => a.t - b.t || a.midi - b.midi);
  const bpm0 = 60e6 / tempo[0].us;
  return { notes, trackNames: names, title, keySig, trackCount: tracks.length,
    bpm0, beatsPerBar, barLen: (beatsPerBar * 60) / bpm0 };
}

/* 調号メタ（♯♭の数と長短）から主音と旋法を出す */
function keyFromSig(sf, mi) {
  let pc = (((sf * 7) % 12) + 12) % 12;          /* 長調の主音 */
  if (mi) pc = (pc + 9) % 12;                    /* 短調は3度下 */
  return { pc, scaleName: mi ? "aeolian" : "ionian" };
}
/* 調号が無いファイル向け。音の出現から一番よく合う調を選ぶ */
function guessKey(notes) {
  const hist = new Array(12).fill(0);
  notes.forEach((n) => (hist[((n.midi % 12) + 12) % 12] += n.dur));
  let best = { pc: 0, scaleName: "ionian", score: -1 };
  for (let pc = 0; pc < 12; pc++)
    for (const scaleName of ["ionian", "aeolian", "dorian", "mixolydian", "lydian", "phrygian"]) {
      const set = new Set(SCALES[scaleName].map((i) => (pc + i) % 12));
      let s = 0;
      for (let k = 0; k < 12; k++) if (set.has(k)) s += hist[k];
      s -= scaleName === "ionian" || scaleName === "aeolian" ? 0 : 0.01;  /* 同点なら長短を採る */
      if (s > best.score) best = { pc, scaleName, score: s };
    }
  return best;
}

/* 読み込んだMIDIを、この機関が扱う音符の形に直す */
export function midiToScore(parsed, name, jaName) {
  const { notes, trackNames, keySig } = parsed;
  /* 左右手。トラック名があればそれに従い、無ければ平均音高の高い方を右手にする */
  const tracks = [...new Set(notes.map((n) => n.track))];
  const avg = {}, cnt = {};
  notes.forEach((n) => { avg[n.track] = (avg[n.track] || 0) + n.midi; cnt[n.track] = (cnt[n.track] || 0) + 1; });
  tracks.forEach((t) => (avg[t] /= cnt[t]));
  const hand = {};
  let named = 0;
  tracks.forEach((t) => {
    const nm = (trackNames[t] || "").toLowerCase();
    if (/bass|left|lower|l\.h|下|低/.test(nm)) { hand[t] = "L"; named++; }
    else if (/treble|right|upper|r\.h|上|高/.test(nm)) { hand[t] = "R"; named++; }
  });
  if (named < tracks.length) {
    if (tracks.length >= 2) {
      const hi = tracks.slice().sort((a, b) => avg[b] - avg[a])[0];
      tracks.forEach((t) => { if (!hand[t]) hand[t] = t === hi ? "R" : "L"; });
    } else hand[tracks[0]] = null;               /* 1声部は音高で分ける */
  }
  const mid = tracks.length === 1
    ? clamp(Math.round(notes.map((n) => n.midi).sort((a, b) => a - b)[Math.floor(notes.length / 2)]), 55, 66)
    : 60;

  const k = keySig ? keyFromSig(keySig.sf, keySig.mi) : guessKey(notes);
  const rootMidi = k.pc + 60;
  const sg = getSpell(rootMidi, k.scaleName);
  const out = notes.map((n) => ({
    t: n.t, midi: n.midi, dur: n.dur,
    /* 浄書ソフトの書き出しなので強弱はほぼ一定（0.49–0.97）。
       そのまま鳴らすと生成側（0.17–0.51）より明らかに大きいので、同じ幅へ移す */
    vel: clamp(0.13 + (n.vel - 0.40) * 0.62, 0.10, 0.62),
    hand: hand[n.track] || (n.midi >= mid ? "R" : "L"),
    ...spellNote(n.midi, sg),
  }));
  const t0 = out[0].t;
  out.forEach((n) => (n.t -= t0));               /* 頭の空白を詰める */
  const dur = out.reduce((s, n) => Math.max(s, n.t + n.dur), 0);
  return { name, jaName, notes: out, dur, rootMidi, scaleName: k.scaleName,
    bpm0: parsed.bpm0, barLen: parsed.barLen,
    keyFrom: keySig ? "調号メタ" : "推定", i: 0, t0: 0, pass: 1, loop: true };
}

/* 同梱の楽譜。いずれもパブリックドメイン（public/scores/CREDITS.txt 参照） */
const SCORES = [
  { file: "gymnopedie_1.mid", fr: "Gymnopédie No 1", ja: "ジムノペディ 第1番",
    note: "1888年。3拍子の伴奏の上を、拍を跨いだ旋律が漂う。ここに鳴っているのはサティが書いた音そのもの。" },
  { file: "gymnopedie_2.mid", fr: "Gymnopédie No 2", ja: "ジムノペディ 第2番",
    note: "3曲のうち最も動きが少ない。同じ音型が姿を変えずに戻ってくる。" },
  { file: "gymnopedie_3.mid", fr: "Gymnopédie No 3", ja: "ジムノペディ 第3番",
    note: "3曲中もっとも短く、もっとも早く終わる。終止は用意されず、ただ止む。" },
];
const scoreLabel = (sc) => ({
  t: sc.t0, key: midiName(sc.rootMidi).replace(/-?\d+$/, ""), scale: SCALE_JA[sc.scaleName],
  chord: `実譜 · ${sc.pass}周目 · 調号は${sc.keyFrom}`, note: sc.note, eng: "score", vex: 0,
  fr: sc.name, ja: sc.jaName,
});

/* ─── SMF書き出し ─── */
function midiFile(notes, bpm = 60) {
  const ppq = 480, ev = [];
  notes.forEach((n) => {
    const on = Math.max(0, Math.round(n.t * ppq * bpm / 60));
    const off = Math.max(on + 2, Math.round((n.t + n.dur) * ppq * bpm / 60));
    ev.push({ tick: on, type: 0x90, m: n.midi, v: Math.max(1, Math.round(n.vel * 127)) });
    ev.push({ tick: off, type: 0x80, m: n.midi, v: 0 });
  });
  ev.sort((a, b) => a.tick - b.tick || (a.type === 0x80 ? -1 : 1));
  const vlq = (v) => { const b = [v & 0x7f]; v >>= 7; while (v > 0) { b.unshift((v & 0x7f) | 0x80); v >>= 7; } return b; };
  const body = [];
  const us = Math.round(60000000 / bpm);
  body.push(...vlq(0), 0xff, 0x51, 0x03, (us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff);
  let last = 0;
  ev.forEach((e) => { body.push(...vlq(e.tick - last)); last = e.tick; body.push(e.type, e.m & 0x7f, e.v & 0x7f); });
  body.push(...vlq(0), 0xff, 0x2f, 0x00);
  const L = body.length;
  return new Uint8Array([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (ppq >> 8) & 0xff, ppq & 0xff,
    0x4d, 0x54, 0x72, 0x6b, (L >>> 24) & 0xff, (L >>> 16) & 0xff, (L >>> 8) & 0xff, L & 0xff, ...body]);
}
/* ─── 録画形式 ───────────────────────────────
   MP4(H.264+AAC)を優先し、対応していない環境だけWebMに落とす。
   Chrome/Safari は MP4 可、Firefox は WebM のみ。 */
const REC_FORMATS = [
  { mime: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", ext: "mp4", type: "video/mp4", label: "MP4" },
  { mime: "video/mp4;codecs=avc1,mp4a.40.2", ext: "mp4", type: "video/mp4", label: "MP4" },
  { mime: "video/mp4", ext: "mp4", type: "video/mp4", label: "MP4" },
  { mime: "video/webm;codecs=vp9,opus", ext: "webm", type: "video/webm", label: "WebM" },
  { mime: "video/webm;codecs=vp8,opus", ext: "webm", type: "video/webm", label: "WebM" },
  { mime: "video/webm", ext: "webm", type: "video/webm", label: "WebM" },
];
const pickRecFormat = () => {
  if (typeof MediaRecorder === "undefined") return null;
  return REC_FORMATS.find((f) => MediaRecorder.isTypeSupported(f.mime)) || null;
};

function download(data, name, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  /* Androidは保存の開始が遅い。早く破棄すると録画の保存に失敗する */
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* ─── Salamander Grand Piano ───────────────────────────────
   Alexander Holm 版（CC-BY 3.0）を3半音おきに30音。
   public/salamander/ に同梱してあるので既定はオフライン。
   取り込み直しは `npm run fetch:salamander`。 */
const SAL_KEYS = ["A0","C1","D#1","F#1","A1","C2","D#2","F#2","A2","C3","D#3","F#3","A3",
  "C4","D#4","F#4","A4","C5","D#5","F#5","A5","C6","D#6","F#6","A6","C7","D#7","F#7","A7","C8"];
/* 先に鳴らせるようにする最小セット。残りは背後で足していく */
const SAL_CORE = ["C2","F#2","C3","F#3","C4","F#4","C5","F#5","C6","A6"];
const SAL_URL = (key) => key.replace("#", "s") + ".mp3";

const SAL_SOURCES = [
  /* 軽量モードは残響つきを先に試す。届かなければ素のサンプル＋その場の残響に戻る */
  ...(PERF.lite ? [{ id: "local-rev", label: "同梱・残響つき", baked: true,
    baseUrl: import.meta.env.BASE_URL + "salamander-rev/" }] : []),
  { id: "local", label: "同梱", baseUrl: import.meta.env.BASE_URL + "salamander/" },
  { id: "cdn", label: "CDN", baseUrl: "https://tonejs.github.io/audio/salamander/" },
];

/* ─── 先回し合成（軽量モード） ───────────────────────────────
   1音ごとに音源ノードを立てて鳴らすと、和音が重なった瞬間に音声スレッドが
   締め切りに間に合わず、プチプチと途切れる（非力な端末）。
   そこで数秒ぶんの音符を裏で1本の波形に合成しておき、本番ではそれを流すだけにする。
   再生時の負荷は和音の厚みに依らず一定になる。
   合成の中身は Tone.Sampler と同じ（最寄りのサンプルを移調、指数的な離鍵）。
   残響（3.6秒の畳み込み）は、この種の端末では再生中に回しても、先回しの合成に入れても
   間に合わない（実機で合成が毎回遅れ、音が出なかった）。そこで同じ残響をあらかじめ掛けた
   サンプル（public/salamander-rev/、scripts/bake-reverb.mjs で作る）を使い、
   端末では残響を一切計算しない。音色と音量は再生側で掛けるので、演奏指示はそのまま効く */
const REV_WET = 0.3;
const PRE_CH = 4;                              /* 何秒ずつまとめて合成するか */
const PRE_LOOK = 9;                            /* 先読み。合成の時間を見込んで長めに */
const SAL_REL = 2.4;                           /* 離鍵の長さ。残響の尾を切り落とさないよう、素のサンプル（1.8）より長め */
const SAL_REL_TC = Math.log(SAL_REL + 1) / Math.log(200);   /* Tone の指数フェードと同じ時定数 */
const NOTE_MIDI = (key) => {
  const m = /^([A-G])(#?)(-?\d+)$/.exec(key);
  return m ? LETTER_PC[(m[1].charCodeAt(0) - 60) % 7] + (m[2] ? 1 : 0) + (parseInt(m[3], 10) + 1) * 12 : -1;
};
/* 最寄りのサンプル。Sampler と同じく、同距離なら高いほうを採って下げる */
function closestSample(bufs, midi) {
  for (let d = 0; d < 96; d++) {
    if (bufs.has(midi + d)) return { buf: bufs.get(midi + d), rate: Math.pow(2, -d / 12) };
    if (bufs.has(midi - d)) return { buf: bufs.get(midi - d), rate: Math.pow(2, d / 12) };
  }
  return null;
}

/* 1音ぶんの読み込み。失敗は例外で上に返す */
const loadBuf = (baseUrl, key) => new Tone.ToneAudioBuffer().load(baseUrl + SAL_URL(key));

/* ─── 配色 ─── */
const C = {
  ink: "#171326", ink2: "#211c33", paper: "#e7dcc4", paper2: "#d8c9a9",
  sepia: "#4a3a26", gold: "#b8934a", red: "#9d2b3c", mute: "#8b83a0", text: "#ded6ea",
};

/* ─── 録画フレーム ───────────────────────────────
   画面そのままではなく、題字・曲名・解説を組んだ1280×720を別に描いて録る */
const REC_W = 1280, REC_H = 720;
const F_SERIF = "'Cormorant Garamond', Georgia, 'Hiragino Mincho ProN', 'Yu Mincho', serif";
const F_MONO = "Cousine, 'Courier New', 'Hiragino Sans', monospace";
const F_SCRIPT = "'Petit Formal Script', 'Cormorant Garamond', cursive";
const F_MUSIC = "'Bravura', 'Noto Music', 'Segoe UI Symbol', serif";
const GLYPH = { gclef: "\u{1D11E}", fclef: "\u{1D122}" };

/* 変化記号は書体に頼らず描く。代替書体の ♯ は字面がほぼ正方形で、
   実際の版面（縦長・幅1間）とは比率が違い、隣と重なってしまう。
   寸法の単位は「間」＝線と線の間隔。ACC_W は次の記号までの送り幅 */
const ACC_W = { 1: 1.05, "-1": 0.88, 0: 0.85, 2: 0.95, "-2": 1.62 };

function drawAcc(ctx, alt, x, y, SP) {
  ctx.save();
  ctx.translate(x, y);
  /* 右上がりの平行四辺形。実際の♯♮の横棒はこの形 */
  const bar = (yy, halfW, th, slant) => {
    ctx.beginPath();
    ctx.moveTo(-halfW, yy - th / 2 + slant);
    ctx.lineTo(halfW, yy - th / 2 - slant);
    ctx.lineTo(halfW, yy + th / 2 - slant);
    ctx.lineTo(-halfW, yy + th / 2 + slant);
    ctx.closePath(); ctx.fill();
  };
  /* ♭の輪。縦棒の下部に付く洋梨形 */
  const bowl = (sx) => {
    ctx.beginPath();
    ctx.moveTo(sx, -SP * 0.50);
    ctx.bezierCurveTo(SP * 0.66, -SP * 0.60, SP * 0.54, SP * 0.24, sx, SP * 0.62);
    ctx.bezierCurveTo(SP * 0.30, SP * 0.16, SP * 0.28, -SP * 0.22, sx, -SP * 0.30);
    ctx.closePath(); ctx.fill();
  };
  const flat = (dx) => {
    const sx = dx - SP * 0.24;
    ctx.fillRect(sx - SP * 0.05, -SP * 1.72, SP * 0.10, SP * 2.34);
    ctx.save(); ctx.translate(dx, 0); bowl(-SP * 0.19); ctx.restore();
  };

  if (alt === 1) {                                    /* ♯ */
    const sw = SP * 0.10, hh = SP * 1.12;
    ctx.fillRect(-SP * 0.20 - sw / 2, -hh + SP * 0.10, sw, hh * 2);
    ctx.fillRect(SP * 0.20 - sw / 2, -hh - SP * 0.10, sw, hh * 2);
    bar(-SP * 0.40, SP * 0.46, SP * 0.25, SP * 0.10);
    bar(SP * 0.44, SP * 0.46, SP * 0.25, SP * 0.10);
  } else if (alt === 0) {                             /* ♮ */
    const sw = SP * 0.095;
    ctx.fillRect(-SP * 0.20 - sw / 2, -SP * 1.20, sw, SP * 1.72);
    ctx.fillRect(SP * 0.20 - sw / 2, -SP * 0.52, sw, SP * 1.72);
    bar(-SP * 0.32, SP * 0.245, SP * 0.23, SP * 0.075);
    bar(SP * 0.32, SP * 0.245, SP * 0.23, SP * 0.075);
  } else if (alt === -1) flat(0);
  else if (alt === -2) { flat(-SP * 0.38); flat(SP * 0.38); }
  else if (alt === 2) {                               /* 𝄪 */
    const a = SP * 0.42, t = SP * 0.13;
    for (const r of [Math.PI / 4, -Math.PI / 4]) {
      ctx.save(); ctx.rotate(r); ctx.fillRect(-a, -t, a * 2, t * 2); ctx.restore();
    }
  }
  ctx.restore();
}

/* ─── ピアノ鍵盤 ───────────────────────────────
   A0–C8 の88鍵。Salamanderの収録範囲と同じ */
const KB_LO = 21, KB_HI = 108;
const BLACK_PC = new Set([1, 3, 6, 8, 10]);
const isBlack = (m) => BLACK_PC.has(((m % 12) + 12) % 12);
/* 黒鍵は白鍵の境目ちょうどではなく、3つ組・2つ組の中で等間隔に割り付ける */
const BLACK_OFF = { 1: -0.05, 3: 0.05, 6: -0.10, 8: 0, 10: 0.10 };
const KB = (() => {
  const white = [], at = {};
  for (let m = KB_LO; m <= KB_HI; m++) if (!isBlack(m)) { at[m] = white.length; white.push(m); }
  return { white, at, count: white.length };
})();
const KEY_ON = { R: "#c9a04f", L: "#a8763c" };        /* 白鍵 */
const KEY_ON_B = { R: "#e3b662", L: "#c08f42" };      /* 黒鍵は明るめに */
/* 鍵の中心x。鍵盤の幅 w に対して */
const keyX = (midi, w) => {
  const m = clamp(midi, KB_LO, KB_HI), kw = w / KB.count;
  if (!isBlack(m)) return (KB.at[m] + 0.5) * kw;
  return (KB.at[m - 1] + 1 + BLACK_OFF[((m % 12) + 12) % 12]) * kw;
};

/* ─── 譜面の時間軸。落下レーンと共有する ─── */
const WIN = 15;            /* 譜面に映す秒数 */
const NOW_X = 0.72;        /* 赤線（現在）の横位置 */
const FALL = 2.0;          /* 音符が譜面を離れてから鍵に届くまでの秒数 */
const BAND_H = 290, LANE_H = 132, KB_H = 96;
/* 横長の大画面（24.5型・1920×1080 など）では2段組にして、版面を画面いっぱいに取る。
   uiScale は文字と操作類の拡大率。等倍表示の1080pだと字が小さすぎるので広げる */
const viewport = () => (typeof window === "undefined" ? { w: 1024, h: 768 }
  : { w: window.innerWidth, h: window.innerHeight });
const isWide = (vp) => vp.w >= 1180 && vp.w > vp.h * 1.2;
const uiScale = (vp) => (isWide(vp) ? clamp(vp.w / 1500, 1, 1.4) : 1);
const SIDE_W = 380;
function panelDims(vp) {
  if (!isWide(vp)) return { band: BAND_H, lane: LANE_H, kb: KB_H };
  const U = uiScale(vp);
  const W = vp.w - 48 - 22 - SIDE_W * U;                 /* 版面の幅 */
  /* 題字・注記・ボタン列を除いた残りの高さを版面に充てる */
  const H = Math.round(clamp(vp.h - 60 - 205 * U, 400, 940) / 2) * 2;
  const kb = Math.round(clamp((W / KB.count) * 4.6, 84, H * 0.22));
  const band = Math.round((H - kb) * 0.69);
  return { band, lane: H - kb - band, kb };
}
/* 進み具合 q のときの、譜面上の横位置。now に依らず決まる */
const fallX = (q, w) => (FALL * (1 - q) / WIN + NOW_X) * w;
const lerp3 = (a, b, t) =>
  `rgb(${Math.round(a[0] + (b[0] - a[0]) * t)},${Math.round(a[1] + (b[1] - a[1]) * t)},${Math.round(a[2] + (b[2] - a[2]) * t)})`;
const INK_RGB = [36, 28, 16];
const ON_RGB = { R: [201, 160, 79], L: [168, 118, 60] };

/* 譜面の紙地 */
function paper(ctx, w, h) {
  ctx.fillStyle = C.paper; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = C.paper2;
  for (let i = 0; i < 260; i++) ctx.fillRect((i * 97.3) % w, (i * 53.7) % h, 1, 1);
}

/* 記号を、字面の高さが targetH・上端が topY になるよう置く。
   代替書体ごとに寸法が違うので実測して合わせる */
function glyph(ctx, ch, x, topY, targetH, align) {
  if (!ch) return 0;
  ctx.font = `100px ${F_MUSIC}`;
  const m = ctx.measureText(ch);
  const h0 = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  if (!h0) return 0;
  ctx.font = `${(100 * targetH) / h0}px ${F_MUSIC}`;
  const m2 = ctx.measureText(ch);
  /* 字面の実幅で揃える。代替書体は左右の余白がまちまちなので advance では合わない */
  const inkL = m2.actualBoundingBoxLeft, inkR = m2.actualBoundingBoxRight;
  const inkW = inkL + inkR;
  const dx = align === "right" ? -inkR : inkL;
  ctx.fillText(ch, x + dx, topY + m2.actualBoundingBoxAscent);
  return inkW;
}

/* 欧文は単語で、和文は文字で折る */
const wrapText = (ctx, text, maxW) => {
  const segs = text.match(/[A-Za-zÀ-ÿ0-9''’“”()\-—.,;:!?]+|\s+|[\s\S]/g) || [];
  const out = []; let line = "";
  for (const s of segs) {
    if (ctx.measureText(line + s).width > maxW && line) { out.push(line.trimEnd()); line = /^\s+$/.test(s) ? "" : s; }
    else line += s;
  }
  if (line.trim()) out.push(line.trimEnd());
  return out;
};
/* 1行に収める。溢れたら末尾を省略 */
const fitText = (ctx, text, maxW) => {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
  return t + "…";
};
/* 文字を切る前に級数を落として1行に収める。ctx.font を設定して返す */
const fitFont = (ctx, text, maxW, family, maxPx, minPx) => {
  let px = maxPx;
  for (; px > minPx; px -= 0.5) {
    ctx.font = `${px}px ${family}`;
    if (ctx.measureText(text).width <= maxW) return;
  }
  ctx.font = `${minPx}px ${family}`;
};

/* 音量つまみ（0〜100）を利得に。耳には2乗くらいが素直に聞こえる */
const volGain = (v) => Math.pow(clamp(v, 0, 100) / 100, 2);

/* 小見出しの字面。Slider から使うのでコンポーネントの外に置く */
const LAB = { fontFamily: "Cousine, monospace", fontSize: 9.5, letterSpacing: "0.22em",
  textTransform: "uppercase", color: C.mute };

/* つまみ。コンポーネントの中で定義すると、再描画のたびに型が変わって
   Reactが input を作り直してしまい、掴んでいる最中の操作が落ちる */
function Slider({ label, val, set, min, max, step, fmt }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 5 }}>
        <span style={LAB}>{label}</span>
        <span style={{ ...LAB, color: C.gold }}>{fmt ? fmt(val) : val}</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={val}
        onChange={(e) => set(parseFloat(e.target.value))}
        style={{ width: "100%", accentColor: C.gold, ...(PERF.touch ? { height: 30, margin: 0 } : null) }} />
    </div>
  );
}

export default function SatieInfinity() {
  const [running, setRunning] = useState(false);
  const [ready, setReady] = useState(false);
  const [source, setSource] = useState("—");
  const [engine, setEngine] = useState("gymnopedie");
  const [autoMode, setAutoMode] = useState(true);
  const [tempo, setTempo] = useState(62);
  const [rubato, setRubato] = useState(0.85);
  const [oddity, setOddity] = useState(0.6);
  /* 映像を何ミリ秒遅らせるか。音と画の合い方は再生環境と人の知覚で変わるので、
     目で合わせられるようにしてある。正の値で映像が遅れる */
  const [syncMs, setSyncMs] = useState(0);
  const [dir, setDir] = useState({ fr: "", ja: "" });
  const [info, setInfo] = useState({ key: "—", scale: "—", chord: "—", note: "", eng: "—", vex: 0 });
  const [score, setScore] = useState(0);
  const [recording, setRecording] = useState(false);
  const [recWait, setRecWait] = useState(0);   /* 譜面が埋まるまでの残り秒 */
  const [recFormat] = useState(pickRecFormat);
  const [notation, setNotation] = useState("staff");
  const [scoreOn, setScoreOn] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [drag, setDrag] = useState(false);
  const [blendOn, setBlendOn] = useState(false);
  const [blind, setBlind] = useState(true);
  const [vol, setVol] = useState(() => {
    try { const v = parseFloat(window.localStorage.getItem("satie.vol")); return v >= 0 && v <= 100 ? v : 100; }
    catch (e) { return 100; }
  });
  const [vp, setVp] = useState(viewport);
  const wide = isWide(vp), U = uiScale(vp);
  const dims = panelDims(vp);
  const panelH = dims.band + dims.lane + dims.kb;
  const dimsRef = useRef(dims);
  dimsRef.current = dims;
  const outRef = useRef(null), volRef = useRef(vol);
  volRef.current = vol;

  const sampRef = useRef(null), filtRef = useRef(null), masterRef = useRef(null);
  const salamanderRef = useRef(null), loadingRef = useRef(false), loadGenRef = useRef(0);
  const cursorRef = useRef(0), recRef = useRef([]), midiRef = useRef([]);
  const labelsRef = useRef([]), shownRef = useRef(null), scoreRef = useRef(null);
  const barsRef = useRef([]);                  /* 小節線の時刻 */
  const blendRef = useRef(null), blindRef = useRef(true);
  blindRef.current = blind;
  const canvasRef = useRef(null), rafRef = useRef(0), mrRef = useRef(null), chunksRef = useRef([]);
  const recCanvasRef = useRef(null), recordingRef = useRef(false);
  const waitRef = useRef(false), startAtRef = useRef(0);   /* 演奏を始めた時刻 */
  const runningRef = useRef(false);
  runningRef.current = running;
  /* 描画の調速。level 0＝毎フレーム / 1＝30fps / 2＝30fps＋等倍 */
  const govRef = useRef({ level: PERF.lite && FPS_PREF !== "60" ? 1 : 0, fps: 0, fc: 0, ft: 0, last: 0, lastRec: 0, pruned: 0, sum: 0, n: 0, slow: 0, liveAt: 0, live: false });
  const latRef = useRef({ v: 0, at: -1e9 });
  /* 先回し合成の状態。bufs＝素のサンプル、pend＝まだ合成していない音、live＝再生中の波形 */
  const preRef = useRef({ bufs: new Map(), baked: false, lateRun: 0, pend: [], nextB: PRE_CH, gen: 0, chain: Promise.resolve(),
    live: new Set(), chunks: 0, late: 0, ms: 0, sec: 0 });
  const inRef = useRef(null);
  const [diag, setDiag] = useState("");
  const [diagOn, setDiagOn] = useState(false);
  const fitRef = useRef(() => {});
  const [gfx, setGfx] = useState(PERF.lite && FPS_PREF !== "60" ? 1 : 0);
  const notationRef = useRef(notation);
  notationRef.current = notation;
  const syncRef = useRef(0);
  syncRef.current = syncMs;
  const cfg = useRef({ tempo, rubato, oddity, engine, autoMode });
  cfg.current = { tempo, rubato, oddity, engine, autoMode };
  /* 描画ループはRAF側にいるので、表示中の値をrefに写して渡す */
  const hudRef = useRef({});
  if (typeof window !== "undefined") window.__satie = { perf: PERF, pre: null };
  hudRef.current = { dir, info, score, source };

  const mus = useRef({
    root: 62, scaleName: "dorian", deg: 0, melDeg: 7, tempo: 62,
    phraseCount: 0, section: 0, gA: 0, gB: 2, ogive: null, ogiveStage: 0,
    vexTheme: null, vexH: null, vexStage: 0, vexCount: 0,
    chordLabel: "—", note: "", cur: "gymnopedie",
    mem: {}, valseBar: 0, appetite: 1,
  });

  const T = () => (typeof Tone.getTransport === "function" ? Tone.getTransport() : Tone.Transport);
  const DEST = () => (typeof Tone.getDestination === "function" ? Tone.getDestination() : Tone.Destination);
  const CTX = () => (typeof Tone.getContext === "function" ? Tone.getContext() : Tone.context);

  /* 描画に使う時刻。
     Transport.seconds は内部で now() ＝ currentTime + lookAhead（既定0.1秒）を使うので、
     そのまま描くと常に0.1秒先の状態が映り、音より画が先に動く。
     いま音として作られている時刻＝ immediate() を基準にする。
       ・録画は master の出口を録るので、その時刻がそのまま合う
       ・画面はスピーカーまでの遅れ（outputLatency）ぶん、さらに戻す */
  const audioNow = useCallback((forRecording) => {
    try {
      const ctx = CTX(), t = T();
      let at = ctx.immediate();
      if (!forRecording) {
        /* outputLatency は Tone が包んだコンテキストには出ていないので、素のものから読む。
           Androidは出力までが長く（百ミリ秒単位）、ここを取り損ねると音が画より遅れる。
           値は細かく揺れるので、ときどき読んで均す（毎フレーム読むと画が震える） */
        const L = latRef.current, ms = performance.now();
        if (ms - L.at > 500) {
          const raw = ctx.rawContext || ctx;
          const nat = raw._nativeAudioContext || raw._nativeContext || raw;
          const ol = nat.outputLatency > 0 ? nat.outputLatency : (nat.baseLatency || raw.baseLatency || 0);
          const v = clamp(ol || 0, 0, 1);
          L.v = L.at < 0 || Math.abs(v - L.v) > 0.08 ? v : L.v + (v - L.v) * 0.25;
          L.at = ms;
        }
        at -= L.v;
      }
      return t.getSecondsAtTime(Math.max(0, at));
    } catch (e) {
      return T().seconds;                       /* 取れない環境では従来どおり */
    }
  }, []);

  /* 書体 */
  useEffect(() => {
    const l = document.createElement("link");
    l.rel = "stylesheet";
    l.href = "https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,300;0,500;1,300;1,400&family=Petit+Formal+Script&family=Cousine&family=Noto+Music&display=swap";
    /* 音部記号（U+1D11E など）を持つ書体はAndroidに入っているとは限らない。
       Noto Music を取り寄せ、届いたら使い回しの絵を作り直す */
    const bump = () => { FONT_GEN++; };
    l.onload = () => {
      try { document.fonts.load("20px 'Noto Music'", GLYPH.gclef + GLYPH.fclef).then(bump, () => {}); } catch (e) {}
    };
    document.head.appendChild(l);
    try { document.fonts.addEventListener("loadingdone", bump); } catch (e) {}
    return () => {
      try { document.fonts.removeEventListener("loadingdone", bump); } catch (e) {}
      try { document.head.removeChild(l); } catch (e) {}
    };
  }, []);

  /* 信号経路（音源より先に一度だけ組む） */
  const buildChain = useCallback(async () => {
    if (masterRef.current) return inRef.current;
    const master = new Tone.Volume(-4);
    const rev = new Tone.Reverb({ decay: 3.6, preDelay: 0.02, wet: REV_WET });
    if (rev.ready) { try { await rev.ready; } catch (e) {} }
    const filt = new Tone.Filter({ type: "lowpass", frequency: 4800, rolloff: -12, Q: 0.4 });
    /* 軽量モードの本線は残響つきサンプルなので、残響を通さず 波形 → 音色 → 音量 だけ。
       合成音と素のサンプル（残響つきが届かなかったとき）だけが、ここの残響を通る */
    if (PERF.lite) { rev.connect(filt); filt.connect(master); }
    else { filt.connect(rev); rev.connect(master); }
    const entry = PERF.lite ? rev : filt;
    /* 音量つまみ。演奏指示が動かす master とは別に、出口で掛ける */
    const out = new Tone.Gain(volGain(volRef.current));
    out.connect(DEST()); outRef.current = out;
    /* 出口の最大値は実測で0.28ほど（上限1.0）。歪み止めの圧縮は要らない */
    master.connect(out);
    filtRef.current = filt; masterRef.current = master; inRef.current = entry;
    return entry;
  }, []);

  /* フェルト・ピアノ合成（Salamanderが来るまでの繋ぎ、兼 最終手段） */
  const buildFelt = useCallback((filt) => {
    const fm = new Tone.PolySynth(Tone.FMSynth, {
      maxPolyphony: 24, harmonicity: 2.01, modulationIndex: 3.2,
      oscillator: { type: "sine" }, modulation: { type: "sine" },
      envelope: { attack: 0.006, decay: 2.4, sustain: 0.04, release: 3.4 },
      modulationEnvelope: { attack: 0.004, decay: 0.32, sustain: 0, release: 0.4 },
      volume: -9,
    });
    const bod = new Tone.PolySynth(Tone.Synth, {
      maxPolyphony: 24, oscillator: { type: "triangle" },
      envelope: { attack: 0.008, decay: 2.6, sustain: 0.03, release: 3.0 }, volume: -14,
    });
    fm.connect(filt); bod.connect(filt);
    return {
      _felt: true,
      triggerAttackRelease: (n, d, t, v) => { fm.triggerAttackRelease(n, d, t, v); bod.triggerAttackRelease(n, d, t, v * 0.7); },
      releaseAll: () => { try { fm.releaseAll(); bod.releaseAll(); } catch (e) {} },
      dispose: () => { fm.dispose(); bod.dispose(); },
    };
  }, []);

  /* Salamander の読み込み。
     ① 同梱 → ② CDN の順に試す
     ② 中核10音が揃った時点で差し替え、残り20音は鳴らしながら後追いで足す
     ③ どの経路も駄目なときだけフェルト合成に留まる */
  const loadSalamander = useCallback(async (filt, onCore = () => {}) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    const gen = ++loadGenRef.current;
    const alive = () => gen === loadGenRef.current;

    try {
      for (const src of SAL_SOURCES) {
        try {
          let done = 0;
          setSource(`Salamander 読込中（${src.label}）… 0 / ${SAL_KEYS.length}`);
          const bump = () => { done++; if (alive()) setSource(`Salamander 読込中（${src.label}）… ${done} / ${SAL_KEYS.length}`); };

          /* 中核だけ先に待つ */
          const core = {};
          const P = preRef.current;
          P.bufs = new Map(); P.baked = false;
          const keep = (k, b) => { if (!src.baked) return; try { const ab = b.get(); if (ab) P.bufs.set(NOTE_MIDI(k), ab); } catch (e) {} };
          await Promise.all(SAL_CORE.map(async (k) => { core[k] = await loadBuf(src.baseUrl, k); bump(); }));
          SAL_CORE.forEach((k) => keep(k, core[k]));
          P.baked = !!src.baked;
          if (!alive()) return;

          const sampler = new Tone.Sampler({ urls: core, release: src.baked ? SAL_REL : 1.8, curve: "exponential" });
          /* 残響つきは残響を飛ばして音色へ直結する */
          sampler.connect(src.baked && filtRef.current ? filtRef.current : filt);
          const prev = sampRef.current;
          sampRef.current = sampler;             /* ここから実音がSalamanderに変わる */
          salamanderRef.current = sampler;
          if (prev && prev._felt) setTimeout(() => { try { prev.dispose(); } catch (e) {} }, 4000);
          setReady(true); onCore();

          /* 残りは鳴らしながら埋める */
          const rest = SAL_KEYS.filter((k) => !SAL_CORE.includes(k));
          await Promise.all(rest.map(async (k) => {
            const buf = await loadBuf(src.baseUrl, k);
            if (!alive() || sampRef.current !== sampler) return;
            sampler.add(k, buf); keep(k, buf);
            bump();
          }));
          if (!alive()) return;
          setSource(`Salamander Grand Piano — ${src.label} · CC-BY / A. Holm`);
          return;                                /* 成功。以降の経路は試さない */
        } catch (e) {
          if (!alive()) return;
          console.warn(`[satie] Salamander (${src.id}) 読み込み失敗 — 次の経路へ:`, e);
        }
      }
      if (alive() && !salamanderRef.current) setSource("フェルト・ピアノ合成（Salamanderに到達できず）");
    } finally {
      if (alive()) loadingRef.current = false;
      onCore();
    }
  }, []);

  /* 音源構築：まず即座に音を出せる状態にし、Salamanderは並行で取りに行く */
  const build = useCallback(async () => {
    const filt = await buildChain();
    if (!sampRef.current) { sampRef.current = buildFelt(filt); setReady(true); }
    if (salamanderRef.current) return;
    /* 中核が揃うまで少しだけ待つ。同梱サンプルなら一瞬なので初手からピアノで鳴る。
       遅いときは待たずに合成音で始め、揃い次第そのまま差し替わる */
    let core; const ready = new Promise((r) => (core = r));
    loadSalamander(filt, core);
    /* 軽量モードでは長めに待つ。合成音（FM 24声×2）のほうがずっと重く、
       非力な端末ではそれ自体が音割れの原因になる */
    await Promise.race([ready, new Promise((r) => setTimeout(r, CORE_WAIT))]);
  }, [buildChain, buildFelt, loadSalamander]);

  /* 手動で読み直す（回線が復帰したとき用） */
  const retrySalamander = useCallback(async () => {
    if (loadingRef.current) return;
    const filt = await buildChain();
    if (!sampRef.current) { sampRef.current = buildFelt(filt); setReady(true); }
    salamanderRef.current = null;
    loadSalamander(filt);
  }, [buildChain, buildFelt, loadSalamander]);

  /* 先回し合成を使えるか。サンプルが揃うまでは従来どおり1音ずつ鳴らす */
  const preOn = () => PERF.lite && !preRef.current.failed && typeof OfflineAudioContext !== "undefined"
    && preRef.current.baked && preRef.current.bufs.size >= SAL_CORE.length && !!filtRef.current;
  /* 従来の発音。先回し合成が使えないとき、失敗したときの受け皿 */
  const liveNote = (e) => {
    const tr = T();
    if (e.t < tr.seconds + 0.05) return;
    tr.schedule((time) => {
      const samp = sampRef.current; if (!samp) return;
      try { samp.triggerAttackRelease(midiName(e.midi), e.dur, time, e.vel); } catch (err) {}
    }, e.t);
  };

  /* 音符のまとまりを1本の波形に合成し、鳴るべき時刻に流す */
  const renderChunk = useCallback(async (ev, gen) => {
    const P = preRef.current, sr = CTX().rawContext.sampleRate;
    let t0 = Infinity, t1 = 0;
    for (const e of ev) { t0 = Math.min(t0, e.t); t1 = Math.max(t1, e.t + e.dur + SAL_REL); }
    const origin = t0 - 0.02;
    const began = performance.now();
    const off = new OfflineAudioContext(2, Math.ceil((t1 - origin + 0.05) * sr), sr);
    for (const e of ev) {
      const smp = closestSample(P.bufs, e.midi);
      if (!smp) continue;
      const at = e.t - origin;
      const src = off.createBufferSource(), g = off.createGain();
      src.buffer = smp.buf; src.playbackRate.value = smp.rate;
      g.gain.setValueAtTime(e.vel, at);
      g.gain.setTargetAtTime(0, at + e.dur, SAL_REL_TC);
      src.connect(g); g.connect(off.destination);
      src.start(at); src.stop(at + e.dur + SAL_REL);
    }
    const buf = await off.startRendering();
    P.ms += performance.now() - began; P.sec += buf.duration; P.chunks++;
    if (gen !== P.gen || !filtRef.current) return;
    const play = (time, offset) => {
      if (gen !== P.gen) return;
      const src = new Tone.ToneBufferSource({ url: buf, fadeIn: offset > 0 ? 0.02 : 0, fadeOut: 0.5 });
      src.connect(filtRef.current);
      src.onended = () => { P.live.delete(src); try { src.dispose(); } catch (e) {} };
      P.live.add(src);
      src.start(time, offset);
    };
    const tr = T(), late = tr.seconds - origin;
    if (late < -0.05) tr.schedule((time) => play(time, 0), origin);
    else {
      /* 合成が遅れたら途中から合流する。続くようなら、この端末では先回しが成り立たない */
      P.late++; P.lateRun++;
      if (late < buf.duration - 0.3) play(CTX().now(), Math.max(0, late));
      if (P.lateRun >= 3) throw new Error("合成が再生に追いつかない");
      return;
    }
    P.lateRun = 0;
  }, []);

  /* horizon より前の音はもう増えない。区切りを越えたぶんから順に合成へ回す */
  const flushPre = useCallback((horizon) => {
    const P = preRef.current;
    while (horizon >= P.nextB + 0.25) {
      const b = P.nextB; P.nextB += PRE_CH;
      const ev = [], rest = [];
      for (const e of P.pend) (e.t < b ? ev : rest).push(e);
      P.pend = rest;
      if (!ev.length) continue;
      const gen = P.gen;
      /* 1つずつ順に。同時に走らせるとCPUを取り合って、かえって遅れる */
      P.chain = P.chain.then(() => (gen === P.gen && !P.failed ? renderChunk(ev, gen) : null))
        .catch((e) => {
          /* 合成できない端末では黙り込まず、従来の発音に戻す */
          console.warn("[satie] 先回し合成に失敗:", e);
          P.failed = true; P.why = "合成に失敗: " + (e && e.message);
          if (gen !== P.gen) return;
          ev.forEach(liveNote); P.pend.forEach(liveNote); P.pend = [];
        });
    }
  }, [renderChunk]);
  if (typeof window !== "undefined" && window.__satie) window.__satie.pre = preRef.current;
  const resetPre = () => {
    const P = preRef.current;
    P.gen++; P.pend = []; P.nextB = PRE_CH; P.lateRun = 0;
    P.live.forEach((src) => { try { src.stop(); } catch (e) {} });
    P.live.clear();
  };

  /* 生成＋先読みスケジュール */
  const tick = useCallback(() => {
    const t = T(), m = mus.current, c = cfg.current;
    m.tempo = c.tempo;
    const pre = preOn(), LOOK = pre ? PRE_LOOK : 6;
    const send = (at, midi, dur, vel) =>
      preRef.current.pend.push({ t: at, midi, dur, vel: clamp(vel, 0.04, 0.95) });

    /* 楽譜モード。書かれた音をそのまま先読み窓へ送る */
    const sc = scoreRef.current;
    if (sc) {
      let g = 0;
      while (sc.i < sc.notes.length && sc.t0 + sc.notes[sc.i].t < t.seconds + LOOK && g++ < 600) {
        const n = sc.notes[sc.i++];
        /* 書かれたリズムは動かさない。両手のわずかなずれと強弱の揺れだけ足す */
        const j = c.rubato;
        const at = Math.max(0.05, sc.t0 + n.t
          + (n.hand === "L" ? -0.013 : 0.010) * j + rnd(-0.009, 0.009) * j);
        const vel = clamp(n.vel * (1 + rnd(-0.09, 0.09) * j), 0.05, 0.92);
        if (pre) send(at, n.midi, Math.max(0.08, n.dur), vel);
        else t.schedule((time) => {
          const samp = sampRef.current; if (!samp) return;
          try { samp.triggerAttackRelease(midiName(n.midi), Math.max(0.08, n.dur), time, clamp(vel, 0.04, 0.95)); }
          catch (e) {}
        }, at);
        const e = { t: at, midi: n.midi, dur: n.dur, vel, hand: n.hand, step: n.step, alt: n.alt };
        recRef.current.push(e); midiRef.current.push(e);
      }
      if (midiRef.current.length > 6000) midiRef.current.splice(0, 2000);
      /* 実譜の小節線。拍子メタから割り出した小節長で刻む */
      if (sc.barLen > 0.2 && sc.i >= sc.notes.length)
        for (let x = 0; x < sc.dur; x += sc.barLen) barsRef.current.push(sc.t0 + x);
      /* 送り終えたら、頭から繰り返す */
      if (sc.i >= sc.notes.length && sc.loop) {
        sc.t0 += sc.dur + 2.4; sc.i = 0; sc.pass++;
        labelsRef.current.push(scoreLabel(sc));
      }
      if (pre) flushPre(t.seconds + LOOK);
      return;
    }

    let guard = 0;
    while (cursorRef.current < t.seconds + LOOK && guard++ < 8) {
      const bl = blendRef.current;
      if (bl) {
        /* 本物と生成を交互に。区間が尽きたら入れ替える */
        if (bl.left <= 0) {
          bl.real = !bl.real;
          if (bl.real) {
            const s = pick(bl.scores);
            const bars = 4 + Math.floor(Math.random() * 5);          /* 4〜8小節 */
            const total = Math.floor(s.dur / s.barLen);
            const from = Math.floor(Math.random() * Math.max(1, total - bars - 1)) * s.barLen;
            bl.seg = { s, from, to: from + bars * s.barLen, bars };
            /* 継ぎ目で調が飛ばないよう、生成側の調を実譜に合わせる */
            m.root = s.rootMidi; m.scaleName = s.scaleName;
            bl.left = 1;
          } else bl.left = 1 + Math.floor(Math.random() * 3);        /* 生成は1〜3フレーズ */
        }
        if (bl.real) {
          const { s, from, to, bars } = bl.seg;
          const start = cursorRef.current;
          /* 実譜は原速。スライダーの速さに合わせて伸縮させ、継ぎ目で走らない */
          const rate = s.bpm0 / c.tempo;
          s.notes.forEach((n) => {
            if (n.t < from - 0.001 || n.t >= to - 0.001) return;
            const j = c.rubato;
            const at = start + (n.t - from) * rate
              + (n.hand === "L" ? -0.013 : 0.010) * j + rnd(-0.009, 0.009) * j;
            const dur = n.dur * rate;
            const vel = clamp(n.vel * (1 + rnd(-0.09, 0.09) * j), 0.05, 0.92);
            if (pre) send(Math.max(0.05, at), n.midi, Math.max(0.08, dur), vel);
            else t.schedule((time) => {
              const samp = sampRef.current; if (!samp) return;
              try { samp.triggerAttackRelease(midiName(n.midi), Math.max(0.08, dur), time, clamp(vel, 0.04, 0.95)); }
              catch (e) {}
            }, Math.max(0.05, at));
            const e = { t: at, midi: n.midi, dur, vel, hand: n.hand, step: n.step, alt: n.alt };
            recRef.current.push(e); midiRef.current.push(e);
          });
          if (midiRef.current.length > 6000) midiRef.current.splice(0, 2000);
          labelsRef.current.push({
            t: start, key: midiName(s.rootMidi).replace(/-?\d+$/, ""), scale: SCALE_JA[s.scaleName],
            chord: blindRef.current ? "？" : `本物 · ${bars}小節`, eng: "score",
            note: blindRef.current ? "本物と生成が入れ替わりながら続く。どちらが鳴っているかは伏せてある。"
              : `サティが書いた音。《${s.jaName}》の途中${bars}小節をそのまま。`,
            fr: blindRef.current ? "Gymnopédie" : s.name,
            ja: blindRef.current ? "？" : s.jaName, vex: 0,
          });
          if (s.barLen > 0.2)
            for (let x = 0; x < (to - from) - 0.01; x += s.barLen)
              barsRef.current.push(start + x * rate);
          cursorRef.current = start + (to - from) * rate;   /* 継ぎ目に間を置かない */
          bl.left = 0;
          continue;
        }
        m.cur = "gymnopedie";                                        /* 生成側も同じ様式で */
        bl.left--;
      } else if (c.autoMode && m.phraseCount % 6 === 0) m.cur = wpick(ENGINE_W).k;
      else if (!c.autoMode) m.cur = c.engine;

      /* 混在モードでは息継ぎもしない。拍が乱れた瞬間に生成側だと分かるため。
         ワルツなど拍を守る様式も同じ扱いにする（揺らすと歌にならない） */
      const steady = !!blendRef.current || !!ENGINES[m.cur].steady;
      const cadence = !steady && m.phraseCount % 4 === 3;
      const ph = ENGINES[m.cur].fn(m);
      humanize(ph, c.rubato, cadence, steady);
      const start = cursorRef.current;
      if (pre) ph.notes.forEach((n) => send(start + n.off, n.midi, Math.max(0.1, n.dur), n.vel));
      else t.schedule((time) => {
        /* 発音の瞬間に参照する。読み込み完了で音源が差し替わっても追随させるため */
        const samp = sampRef.current;
        if (!samp) return;
        ph.notes.forEach((n) => {
          try { samp.triggerAttackRelease(midiName(n.midi), Math.max(0.1, n.dur), time + n.off, clamp(n.vel, 0.04, 0.95)); }
          catch (e) {}
        });
      }, start);
      /* 小節線。その様式の小節長ぶんだけ刻む（原譜に小節線がない曲は引かない） */
      if (ph.bar > 0.2)
        for (let x = 0; x < ph.length - 0.01; x += ph.bar)
          barsRef.current.push(start + x);

      /* 五線上の位置は、その音が書かれた時点の調と旋法で決まる */
      const sg = getSpell(m.root, m.scaleName);
      ph.notes.forEach((n) => {
        const e = { t: start + n.off, midi: n.midi, dur: n.dur, vel: n.vel, hand: n.hand,
          ...spellNote(n.midi, sg) };
        recRef.current.push(e); midiRef.current.push(e);
      });
      if (midiRef.current.length > 6000) midiRef.current.splice(0, 2000);

      /* 表示は「最後に書いたフレーズ」ではなく「いま鳴っているフレーズ」のもの。
         先読みが6秒あるので、そのまま出すと曲名が先走る */
      const hide = blendRef.current && blindRef.current;
      labelsRef.current.push({ t: start, key: midiName(m.root).replace(/-?\d+$/, ""),
        scale: SCALE_JA[m.scaleName],
        chord: blendRef.current ? (hide ? "？" : "生成") : m.chordLabel,
        note: hide ? "本物と生成が入れ替わりながら続く。どちらが鳴っているかは伏せてある。" : m.note,
        eng: m.cur, vex: m.vexCount,
        fr: ENGINES[m.cur].fr, ja: hide ? "？" : ENGINES[m.cur].ja,
        dev: hide ? null : m.mem[m.cur] });

      /* 継ぎ目の間。以前は毎回0〜0.5秒の無音を挟んでいたので、
         フレーズが変わるたび拍が抜けて聞こえた。息継ぎは終止だけにする */
      const breath = steady ? 0                  /* 升目を崩さない */
        : m.cur === "ogive" ? 0
        : (cadence ? rnd(0.10, 0.42) : rnd(-0.02, 0.05)) * c.oddity;
      cursorRef.current = start + ph.length + breath;
      m.phraseCount++;

      /* 転調・旋法の漂流。混在中は実譜の調に留まる */
      if (!blendRef.current && m.phraseCount % 8 === 0) {
        if (Math.random() < 0.5) m.root = clamp(m.root + pick([-4, -3, 3, 4, -5, 5, 2, -2]), 55, 68);
        if (Math.random() < 0.35) m.scaleName = pick(Object.keys(SCALES));
        m.ogiveStage = 0; m.ogive = null;
      }
      /* 演奏指示 */
      if (m.phraseCount % 3 === 0) {
        const d = newDirection();
        setDir(d);
        if (d.fx) {
          /* 混在中は速度と転調を動かさない。生成側だけが揺れると正体が割れる。
             音色と音量の指示は両方に等しく掛かるので、そのまま効かせる */
          const bl = blendRef.current;
          /* 酔歩が下限に張り付かないよう、可動域はスライダー値の周辺に留める */
          if (d.fx.tempo && !bl) setTempo((v) => clamp(v + d.fx.tempo, 46, 96));
          if (d.fx.bright && filtRef.current)
            filtRef.current.frequency.rampTo(d.fx.bright > 0 ? 7200 : 2400, 3);
          if (d.fx.vel && masterRef.current)
            masterRef.current.volume.rampTo(clamp(masterRef.current.volume.value + d.fx.vel * 3, -16, 0), 3);
          if (d.fx.mod && !bl) m.root = clamp(m.root + pick([-5, -4, 3, 4]), 55, 68);
        }
      }
    }
    if (pre) flushPre(cursorRef.current);
  }, [flushPre]);

  /* 鳴っている時刻に追いついた表示だけを採る */
  const syncInfo = useCallback((now) => {
    const q = labelsRef.current;
    let cur = null;
    while (q.length > 1 && q[1].t <= now) q.shift();
    if (q.length && q[0].t <= now) cur = q[0];
    if (!cur || cur === shownRef.current) return;
    shownRef.current = cur;
    setInfo(cur);
  }, []);

  /* サティ度 */
  const evaluate = useCallback(() => {
    const ns = recRef.current.slice(-260);
    if (ns.length < 24) return;
    const vs = ns.map((n) => n.vel);
    const dyn = Math.max(...vs) - Math.min(...vs);
    const s1 = clamp(1 - (dyn - 0.18) / 0.55, 0, 1);
    const lt = ns.filter((n) => ((n.midi - mus.current.root) % 12 + 12) % 12 === 11).length / ns.length;
    const s2 = clamp(1 - lt / 0.09, 0, 1);
    const buckets = {};
    ns.forEach((n) => { const k = Math.round(n.t * 4); (buckets[k] = buckets[k] || []).push(n.midi); });
    let m7 = 0, tot = 0;
    Object.values(buckets).forEach((g) => {
      if (g.length < 2) return; tot++;
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++)
        if ((Math.abs(g[i] - g[j]) % 12) === 11) { m7++; return; }
    });
    const s3 = clamp(tot ? m7 / tot / 0.45 : 0, 0, 1);
    const pcs = new Set(ns.map((n) => n.midi % 12));
    const s4 = clamp(1 - (pcs.size - 6) / 6, 0, 1);
    setScore(Math.round((s1 * 26 + s2 * 26 + s3 * 26 + s4 * 22)));
  }, []);

  /* 診断。実機で何が起きているかを画面から読めるようにする */
  const report = useCallback(() => {
    try {
      const raw = CTX().rawContext, nat = raw._nativeAudioContext || raw._nativeContext || raw;
      const P = preRef.current, g = govRef.current, ms = (v) => Math.round((v || 0) * 1000);
      setDiag([
        `${nat.sampleRate}Hz`,
        `バッファ${ms(nat.baseLatency)}ms`,
        `出力遅延${ms(nat.outputLatency)}ms`,
        `軽量${PERF.lite ? "入" : "切"}（${PERF.forced ? "手動" : "自動"}・${PERF.why}）`,
        P.chunks ? `先回し合成${P.chunks}回・1秒ぶんに${(P.ms / Math.max(0.1, P.sec)).toFixed(1)}ms・遅れ${P.late}回`
          : `先回し合成なし（残響つきサンプル${P.baked ? P.bufs.size : "なし"}${P.why ? "・" + P.why : ""}）`,
        `再生中の波形${P.live.size}`,
        `描画${g.fps || "—"}fps`,
      ].join(" · "));
    } catch (e) {}
  }, []);

  /* 五線譜（大譜表）。画面用と録画用で同じものを解像度だけ変えて描く。
     小節線は引かない — グノシエンヌに倣う */
  const paintStaff = useCallback((ctx, w, h, now) => {
    const INK = "#241c10", LINE = "rgba(74,58,38,0.5)";

    const SP = h / 19;                       /* 線と線の間隔 */
    const yMid = h / 2;                      /* ここが中央ハ（step 28） */
    const yOf = (s) => yMid - (s - 28) * (SP / 2);
    const TREBLE = [30, 38], BASS = [18, 26];

    /* 音部記号と調号の領域。調号の数だけ幅を取る */
    const sg = getSpell(mus.current.root, mus.current.scaleName);
    const KX = SP * 4.6;                     /* 調号の開始位置 */
    const X0 = KX + sg.sigList.reduce((s, a) => s + SP * (ACC_W[a.alt] + 0.06), 0) + SP * 0.7;
    const staffLines = (ctx, x0, x1) => {
      ctx.strokeStyle = LINE; ctx.lineWidth = 1;
      for (const [lo] of [TREBLE, BASS])
        for (let i = 0; i < 5; i++) {
          const y = Math.round(yOf(lo + i * 2)) + 0.5;
          ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
        }
    };
    layer(ctx, "staffbg", w, h, (c) => { paper(c, w, h); staffLines(c, 0, w); });

    /* 小節線。両譜表を貫いて引く。
       グノシエンヌ・オジーヴ・ヴェクサシオンは原譜に小節線がないので出ない */
    ctx.strokeStyle = "rgba(74,58,38,0.42)"; ctx.lineWidth = 1;
    barsRef.current.forEach((bt) => {
      const bx = Math.round(((bt - (now - WIN * NOW_X)) / WIN) * w) + 0.5;
      if (bx < X0 || bx > w) return;
      ctx.beginPath(); ctx.moveTo(bx, yOf(38)); ctx.lineTo(bx, yOf(30)); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(bx, yOf(26)); ctx.lineTo(bx, yOf(18)); ctx.stroke();
    });

    /* 音符（音部記号の内側には流さない） */
    ctx.save();
    ctx.beginPath(); ctx.rect(X0, 0, w - X0, h); ctx.clip();
    /* ほぼ同時に鳴る音は1つの和音として、符幹を1本にまとめる */
    const chords = new Map();
    recRef.current.forEach((n) => {
      const x = ((n.t - (now - WIN * NOW_X)) / WIN) * w;
      if (x < X0 - SP * 3 || x > w + SP * 3) return;
      const step = n.step != null ? n.step : stepOf(n.midi, 0, 0);
      const key = Math.round(n.t * 14) * 2 + (step >= 28 ? 1 : 0);
      let g = chords.get(key);
      if (!g) { g = { x, t: n.t, treble: step >= 28, lo: step, hi: step, dur: n.dur, ns: [] }; chords.set(key, g); }
      g.lo = Math.min(g.lo, step); g.hi = Math.max(g.hi, step);
      g.dur = Math.max(g.dur, n.dur);
      g.ns.push({ step, acc: n.alt != null ? accFor(step, n.alt, sg) : n.acc });
    });

    chords.forEach((g) => {
      const { x } = g;
      ctx.globalAlpha = g.t > now
        ? 0.2 + 0.55 * clamp(1 - (g.t - now) / 4, 0, 1)
        : clamp(1 - (now - g.t) / (WIN * NOW_X), 0.12, 1);
      ctx.fillStyle = INK; ctx.strokeStyle = INK;
      const [lo, hi] = g.treble ? TREBLE : BASS;
      const filled = g.dur < 1.55;

      g.ns.forEach(({ step }) => {
        /* 加線 */
        ctx.lineWidth = Math.max(1, SP * 0.1);
        const led = (s) => {
          const ly = Math.round(yOf(s)) + 0.5;
          ctx.beginPath(); ctx.moveTo(x - SP * 0.95, ly); ctx.lineTo(x + SP * 0.95, ly); ctx.stroke();
        };
        if (step > hi) for (let s = hi + 2; s <= step; s += 2) led(s);
        if (step < lo) for (let s = lo - 2; s >= step; s -= 2) led(s);
        /* 符頭 */
        ctx.beginPath(); ctx.ellipse(x, yOf(step), SP * 0.62, SP * 0.47, -0.33, 0, Math.PI * 2);
        if (filled) ctx.fill(); else { ctx.lineWidth = SP * 0.17; ctx.stroke(); }
      });

      /* 符幹（和音に1本）と符尾。
         標準の長さは1オクターヴ＝3.5間。和音が広いほど少し詰める。
         大譜表の反対側へは食い込ませない（中央ハで止め、余裕がなければ向きを変える）*/
      if (g.dur < 3.1) {
        /* 境は中央ハの1段手前。両譜表の符幹が同じ点で止まると、
           xが揃ったとき1本の線につながって見えるため、必ず隙間を残す */
        const roomUp = g.treble ? Infinity : yOf(g.hi) - yOf(27);
        const roomDown = g.treble ? yOf(29) - yOf(g.lo) : Infinity;
        let up = (g.lo + g.hi) / 2 < (g.treble ? 34 : 22);
        if (up && roomUp < SP * 2) up = false;
        else if (!up && roomDown < SP * 2) up = true;

        const span = (g.hi - g.lo) / 2;                  /* 和音の幅（間） */
        const std = SP * clamp(3.5 - span * 0.18, 2.5, 3.5);
        const free = Math.min(std, up ? roomUp : roomDown);
        const sx = x + (up ? SP * 0.58 : -SP * 0.58);
        const y0 = yOf(up ? g.lo : g.hi);                /* 根元＝反対端の符頭 */
        const y1 = yOf(up ? g.hi : g.lo) + (up ? -free : free);
        ctx.lineWidth = Math.max(1, SP * 0.11);
        ctx.beginPath(); ctx.moveTo(sx, y0); ctx.lineTo(sx, y1); ctx.stroke();
        if (g.dur < 0.62) {
          ctx.beginPath(); ctx.moveTo(sx, y1);
          ctx.quadraticCurveTo(sx + SP * 1.0, y1 + (up ? SP * 0.62 : -SP * 0.62),
            sx + SP * 0.68, y1 + (up ? SP * 1.7 : -SP * 1.7));
          ctx.lineWidth = Math.max(1, SP * 0.14); ctx.stroke();
        }
      }

      /* 臨時記号。符頭のすぐ左に右端を揃える。
         縦に離れていれば同じ列に置き、近いものだけ左へ送る（版面の作法） */
      const cols = [];
      g.ns.filter((v) => v.acc != null).sort((a, b) => b.step - a.step)
        .forEach(({ step, acc }) => {
          let c = cols.findIndex((last) => last - step >= 5);
          if (c < 0) { c = cols.length; cols.push(step); } else cols[c] = step;
          const wA = SP * ACC_W[acc];
          /* 右端を符頭のすぐ左に。列が増えるぶんだけ左へ送る */
          drawAcc(ctx, acc, x - SP * 0.92 - c * (wA + SP * 0.16) - wA / 2, yOf(step), SP);
        });
    });
    ctx.restore();
    ctx.globalAlpha = 1;

    /* 音部記号と調号。流れてきた音符を隠してから五線を引き直す。
       調が変わるまで同じ絵なので使い回す（記号の採寸は毎フレームやると重い） */
    const sigKey = sg.sigList.map((a) => a.L + ":" + a.alt).join(",");
    layer(ctx, "clef|" + sigKey, Math.ceil(X0 + SP * 2), h, (ctx) => {
      ctx.fillStyle = C.paper; ctx.fillRect(0, 0, X0 - SP * 0.3, h);
      staffLines(ctx, 0, X0 - SP * 0.3);
      ctx.fillStyle = INK;
      glyph(ctx, GLYPH.gclef, SP * 1.5, yOf(38) - SP * 1.25, SP * 6.6);
      glyph(ctx, GLYPH.fclef, SP * 1.5, yOf(26) - SP * 0.15, SP * 3.3);

      let kx = KX;
      sg.sigList.forEach(({ L, alt }) => {
        const wA = SP * ACC_W[alt];
        for (const bass of [false, true])
          drawAcc(ctx, alt, kx + wA / 2, yOf(sigStep(L, alt, bass)), SP);
        kx += wA + SP * 0.06;
      });

      /* 大括弧。先が細く中ほどが太い、両端で中央にくびれる形 */
      const yT = yOf(38), yB = yOf(18), half = (yB - yT) / 2, bx = SP * 0.5, k = SP * 0.58;
      ctx.fillStyle = INK;
      ctx.beginPath();
      ctx.moveTo(bx + k, yT);
      ctx.bezierCurveTo(bx - k * 0.55, yT + half * 0.42, bx + k * 0.85, yMid - half * 0.3, bx - k * 0.15, yMid);
      ctx.bezierCurveTo(bx + k * 0.85, yMid + half * 0.3, bx - k * 0.55, yB - half * 0.42, bx + k, yB);
      ctx.bezierCurveTo(bx + k * 0.2, yB - half * 0.44, bx + k * 1.5, yMid + half * 0.32, bx + k * 0.55, yMid);
      ctx.bezierCurveTo(bx + k * 1.5, yMid - half * 0.32, bx + k * 0.2, yT + half * 0.44, bx + k, yT);
      ctx.fill();
    });
    const nx = w * NOW_X;
    ctx.strokeStyle = C.red; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(nx, yOf(38) - SP); ctx.lineTo(nx, yOf(18) + SP); ctx.stroke();
  }, []);

  /* ピアノロール帯（従来の表示） */
  const paintRoll = useCallback((ctx, w, h, now) => {
    paper(ctx, w, h);
    ctx.strokeStyle = "rgba(74,58,38,0.16)"; ctx.lineWidth = 1;
    for (let i = 1; i < 6; i++) { const y = (h * i) / 6; ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(w, y + 0.5); ctx.stroke(); }

    recRef.current.forEach((n) => {
      const x = ((n.t - (now - WIN * NOW_X)) / WIN) * w;
      if (x < -14 || x > w + 14) return;
      const y = h - ((clamp(n.midi, 28, 96) - 28) / 68) * h;
      const fut = n.t > now;
      const a = fut ? 0.22 + 0.5 * clamp(1 - (n.t - now) / 4, 0, 1) : clamp(1 - (now - n.t) / (WIN * NOW_X), 0.1, 1);
      const r = 2.4 + n.vel * 6;
      ctx.globalAlpha = a;
      ctx.fillStyle = n.hand === "R" ? "#2f2415" : "#6b5a41";
      ctx.beginPath(); ctx.ellipse(x, y, r * 1.25, r, -0.35, 0, Math.PI * 2); ctx.fill();
      if (n.hand === "L") { ctx.strokeStyle = "rgba(74,58,38,0.35)"; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + (n.dur / WIN) * w, y); ctx.stroke(); }
    });
    ctx.globalAlpha = 1;
    const nx = w * NOW_X;
    ctx.strokeStyle = C.red; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(nx, 0); ctx.lineTo(nx, h); ctx.stroke();
  }, []);

  /* ピアノ鍵盤。いま指が置かれている鍵を光らせる */
  const paintKeys = useCallback((ctx, w, h, now) => {
    const on = new Map();
    recRef.current.forEach((n) => {
      if (n.t > now || now >= n.t + n.dur) return;      /* 鳴っている最中だけ */
      const p = on.get(n.midi);
      if (!p || n.vel > p.vel) on.set(n.midi, n);
    });

    const FELT = 4;                                     /* 鍵の手前の赤いフェルト */
    const top = FELT, kh = h - FELT;
    const kw = w / KB.count, bw = kw * 0.64, bh = kh * 0.62;
    const rad = Math.min(3, kw * 0.2);
    const key = (c, x, y, ww, hh) => {
      c.beginPath();
      if (c.roundRect) c.roundRect(x, y, ww, hh, [0, 0, rad, rad]);
      else c.rect(x, y, ww, hh);
    };
    const white = (c, i, hit, grad) => {
      c.fillStyle = hit ? (KEY_ON[hit.hand] || KEY_ON.R) : grad;
      key(c, i * kw + 0.5, top, kw - 1, kh); c.fill();
      c.strokeStyle = "rgba(74,58,38,0.45)"; c.lineWidth = 1; c.stroke();
    };
    const black = (c, m, hit) => {
      const cx = keyX(m, w);
      c.fillStyle = hit ? (KEY_ON_B[hit.hand] || KEY_ON_B.R) : "#241c10";
      key(c, cx - bw / 2, top, bw, bh); c.fill();
      if (!hit) {
        c.fillStyle = "rgba(255,255,255,0.10)";
        key(c, cx - bw / 2, top, bw, bh * 0.16); c.fill();
      }
    };
    /* オクターヴの目印。中央ハだけ色を変える */
    const label = (c, m) => {
      if (kw <= 9 || m % 12) return;
      c.font = `${Math.min(9, kw * 0.62)}px ${F_MONO}`;
      c.textAlign = "center";
      c.fillStyle = m === 60 ? C.red : "rgba(74,58,38,0.5)";
      c.fillText("C" + (m / 12 - 1), KB.at[m] * kw + kw / 2, top + kh - 5);
      c.textAlign = "left";
    };

    /* 誰も触れていない鍵盤は一度だけ描く。88鍵を毎フレーム塗り直さない */
    layer(ctx, "keys", w, h, (c) => {
      c.fillStyle = C.ink; c.fillRect(0, 0, w, h);
      c.fillStyle = C.red; c.fillRect(0, 0, w, FELT);
      const g = c.createLinearGradient(0, top, 0, top + kh);
      g.addColorStop(0, "#f0e7d3"); g.addColorStop(1, C.paper2);
      KB.white.forEach((m, i) => white(c, i, null, g));
      for (let m = KB_LO; m <= KB_HI; m++) if (isBlack(m)) black(c, m, null);
      KB.white.forEach((m) => label(c, m));
    });
    if (!on.size) return;

    /* 光っている鍵だけ上から塗る。白鍵を塗ると隣の黒鍵が欠けるので、それも描き直す */
    const redo = new Set();
    on.forEach((hit, m) => {
      if (m < KB_LO || m > KB_HI) return;
      if (isBlack(m)) { redo.add(m); return; }
      white(ctx, KB.at[m], hit, null); label(ctx, m);
      if (m - 1 >= KB_LO && isBlack(m - 1)) redo.add(m - 1);
      if (m + 1 <= KB_HI && isBlack(m + 1)) redo.add(m + 1);
    });
    redo.forEach((m) => black(ctx, m, on.get(m)));
  }, []);

  /* 表示切替。画面も録画も同じものが出る */
  const paintBand = useCallback((ctx, w, h, now) =>
    (notationRef.current === "staff" ? paintStaff : paintRoll)(ctx, w, h, now),
  [paintStaff, paintRoll]);

  /* その音符が譜面帯のどの高さにいるか */
  const noteY = useCallback((n, h) => {
    if (notationRef.current !== "staff")
      return h - ((clamp(n.midi, 28, 96) - 28) / 68) * h;
    const SP = h / 19;
    return h / 2 - ((n.step != null ? n.step : stepOf(n.midi, 0, 0)) - 28) * (SP / 2);
  }, []);

  /* 譜面から鍵盤へ落ちていく音。
     鳴る FALL 秒前に音符から剥がれ、鳴る瞬間にちょうど自分の鍵へ着く */
  const paintFall = useCallback((ctx, w, now, band, lane) => {
    const yk = band + lane;                         /* 鍵盤の上端 */
    recRef.current.forEach((n) => {
      const dt = n.t - now;
      if (dt < 0 || dt > FALL) return;
      const q0 = 1 - dt / FALL;
      const ys = noteY(n, band);
      const xk = keyX(n.midi, w);
      const to = ON_RGB[n.hand] || ON_RGB.R;
      /* 進み具合 q での位置。縦はほぼ等速（強く加速させると譜面に張りついて
         レーンをほとんど通らない）、横だけなめらかに寄せる */
      const at = (q) => {
        const sx = fallX(q, w);
        const e = q * q * (3 - 2 * q);
        return [sx + (xk - sx) * e, ys + (yk - ys) * Math.pow(q, 1.15)];
      };
      /* 尾。譜面の上では細く、降りるほど太く明るく */
      const N = TAIL_N, span = 0.34;
      ctx.lineCap = "round";
      for (let k = 0; k < N; k++) {
        const a = Math.max(0, q0 - span * (k + 1) / N), b = Math.max(0, q0 - span * k / N);
        if (b <= 0) break;
        const [x1, y1] = at(a), [x2, y2] = at(b);
        ctx.globalAlpha = (1 - k / N) * 0.85 * (0.35 + n.vel * 1.1);
        ctx.strokeStyle = lerp3(INK_RGB, to, b);
        ctx.lineWidth = (1.3 + n.vel * 4.2) * (0.5 + 0.75 * b) * (1 - k / N * 0.65);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      }
      /* 頭 */
      const [x, y] = at(q0);
      const r = (2.1 + n.vel * 5) * (0.6 + 0.55 * q0);
      ctx.globalAlpha = 0.5 + 0.5 * q0;
      ctx.fillStyle = lerp3(INK_RGB, to, q0);
      ctx.beginPath(); ctx.ellipse(x, y, r * 1.15, r, 0, 0, Math.PI * 2); ctx.fill();
      /* 着地の閃光 */
      if (q0 > 0.86) {
        const f = (q0 - 0.86) / 0.14;
        const g = ctx.createRadialGradient(xk, yk, 0, xk, yk, 16 + n.vel * 26);
        g.addColorStop(0, `rgba(${to[0]},${to[1]},${to[2]},${0.5 * f})`);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.globalAlpha = 1; ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(xk, yk, 16 + n.vel * 26, 0, Math.PI * 2); ctx.fill();
      }
    });
    ctx.globalAlpha = 1;
  }, [noteY]);

  /* 譜面・落下レーン・鍵盤をひと続きに描く。画面と録画で寸法だけ変える。
     onLane は中間部に載せるもの（録画では曲名と解説）。音符より下に敷く */
  const paintPanel = useCallback((ctx, w, now, d) => {
    const { band, lane, kb, onLane } = d;
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, w, band); ctx.clip();
    paintBand(ctx, w, band, now);
    ctx.restore();

    /* レーンの地。紙が影に溶けて鍵盤へ続く。
       文字を載せる録画では、紙の明るいところを長めに取る */
    const g = ctx.createLinearGradient(0, band, 0, band + lane);
    (d.stops || [[0, C.paper], [0.44, "#d5c5a0"], [0.78, "#5b5064"], [1, C.ink]])
      .forEach(([o, col]) => g.addColorStop(o, col));
    ctx.fillStyle = g; ctx.fillRect(0, band, w, lane);
    /* 現在線をレーンにも延ばす */
    ctx.strokeStyle = "rgba(157,43,60,0.32)"; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(w * NOW_X, band); ctx.lineTo(w * NOW_X, band + lane * 0.42); ctx.stroke();

    if (onLane) { ctx.save(); ctx.translate(0, band); onLane(ctx, w, lane); ctx.restore(); }
    paintFall(ctx, w, now, band, lane);

    ctx.save(); ctx.translate(0, band + lane);
    paintKeys(ctx, w, kb, now);
    ctx.restore();
  }, [paintBand, paintFall, paintKeys]);

  /* 録画用フレーム：題字・曲名・調・解説・演奏指示を譜面帯の周りに組む */
  const paintVideo = useCallback((now) => {
    const cv = recCanvasRef.current; if (!cv) return;
    const ctx = cv.getContext("2d");
    const { dir: d, info: nfo, score: sc, source: srcLabel } = hudRef.current;
    const W = REC_W, H = REC_H, PAD = 56;
    const IW = W - PAD * 2;
    const eng = ENGINES[nfo.eng];

    /* 地色 */
    const g = ctx.createRadialGradient(W / 2, -H * 0.25, 0, W / 2, -H * 0.25, H * 1.5);
    g.addColorStop(0, C.ink2); g.addColorStop(1, C.ink);
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

    ctx.textBaseline = "alphabetic";
    const tracked = (px) => { if ("letterSpacing" in ctx) ctx.letterSpacing = px + "px"; };
    const noTrack = () => tracked(0);

    /* ── 題字 ── */
    ctx.font = `300 54px ${F_SERIF}`; tracked(8); ctx.fillStyle = C.paper;
    ctx.fillText("SATIE", PAD, PAD + 44);
    const wSatie = ctx.measureText("SATIE ").width;
    ctx.fillStyle = C.gold; ctx.fillText("∞", PAD + wSatie, PAD + 44);
    noTrack();

    ctx.font = `12px ${F_MONO}`; tracked(3.4); ctx.fillStyle = C.gold;
    ctx.fillText(`無限サティ機関 — MACHINE INFINIE D'APRÈS ERIK SATIE · ${ENGINE_KEYS.length} STYLES`, PAD, PAD + 72);
    noTrack();

    const rule = (y) => {
      const lg = ctx.createLinearGradient(PAD, 0, PAD + IW, 0);
      lg.addColorStop(0, "rgba(184,147,74,0)"); lg.addColorStop(0.5, C.gold); lg.addColorStop(1, "rgba(184,147,74,0)");
      ctx.fillStyle = lg; ctx.globalAlpha = 0.5; ctx.fillRect(PAD, y, IW, 1); ctx.globalAlpha = 1;
    };
    rule(PAD + 90);

    /* ── 演奏指示（赤インク） ── */
    ctx.fillStyle = C.red;
    fitFont(ctx, d.fr || "—", IW, F_SCRIPT, 30, 21);
    ctx.fillText(fitText(ctx, d.fr || "—", IW), PAD, PAD + 132);
    ctx.fillStyle = C.mute;
    fitFont(ctx, d.ja || "", IW, F_SERIF, 18, 14);
    ctx.fillText(fitText(ctx, d.ja || "", IW), PAD, PAD + 158);

    /* ── 譜面 → 中間部 → 鍵盤。画面と同じひと続きの版面 ── */
    const SY = PAD + 166, SH = 200, LH = 176, KH = 84;
    const title = nfo.fr || (eng ? eng.fr : "—");
    const titleJa = nfo.ja || (eng ? eng.ja : "");

    /* 中間部に敷く曲名と解説。落下する音符はこの上を通る */
    const onLane = (c2, lw, lh) => {
      c2.textBaseline = "alphabetic";
      c2.font = `300 30px ${F_SERIF}`; tracked(1.6); c2.fillStyle = "#241c10";
      c2.fillText(fitText(c2, title, lw * 0.62), 0, 34);
      const wT = c2.measureText(fitText(c2, title, lw * 0.62)).width;
      noTrack();
      c2.font = `17px ${F_SERIF}`; c2.fillStyle = "rgba(74,58,38,0.72)";
      c2.fillText(titleJa, wT + 14, 34);

      c2.font = `12px ${F_MONO}`; tracked(1.4); c2.fillStyle = "#6b5320";
      c2.fillText(`${nfo.key} ${nfo.scale} · ${nfo.chord}`, 0, 57);
      noTrack();

      /* 解説は紙が明るいうちに収める */
      c2.font = `17px ${F_SERIF}`; c2.fillStyle = "rgba(30,24,14,0.82)";
      wrapText(c2, nfo.note || "", lw - 250).slice(0, 2)
        .forEach((ln, i) => c2.fillText(ln, 0, 80 + i * 23));

      /* サティ度は右肩に */
      const BW = 200, BX = lw - BW;
      c2.font = `10px ${F_MONO}`; tracked(2.2); c2.fillStyle = "rgba(74,58,38,0.7)";
      c2.fillText("SATIE-NESS", BX, 20);
      c2.fillStyle = "#6b5320"; c2.textAlign = "right";
      c2.fillText(String(sc), lw, 20);
      c2.textAlign = "left"; noTrack();
      c2.fillStyle = "rgba(74,58,38,0.22)"; c2.fillRect(BX, 28, BW, 3);
      c2.fillStyle = "#8a6a2a"; c2.fillRect(BX, 28, (BW * clamp(sc, 0, 100)) / 100, 3);
      if (nfo.eng === "vexations") {
        c2.font = `12px ${F_MONO}`; c2.fillStyle = C.red; c2.textAlign = "right";
        c2.fillText(`VEXATIONS ${nfo.vex} / 840`, lw, 52);
        c2.textAlign = "left";
      }
      c2.textBaseline = "alphabetic";
    };

    ctx.save();
    ctx.beginPath(); ctx.rect(PAD, SY, IW, SH + LH + KH); ctx.clip();
    ctx.translate(PAD, SY);
    paintPanel(ctx, IW, now, { band: SH, lane: LH, kb: KH, onLane,
      stops: [[0, C.paper], [0.58, "#dccca8"], [0.86, "#5b5064"], [1, C.ink]] });
    ctx.restore();
    ctx.strokeStyle = C.sepia; ctx.lineWidth = 1;
    ctx.strokeRect(PAD + 0.5, SY + 0.5, IW - 1, SH + LH + KH - 1);

    /* ── 脚註 ── */
    ctx.font = `10.5px ${F_MONO}`; tracked(1.6); ctx.fillStyle = C.mute;
    ctx.fillText(nfo.eng === "score"
      ? "楽曲はパブリックドメイン。譜面データは Mutopia Project（浄書 E. Robertson）"
      : "実曲ではなく、様式規則から毎回新たに生成された譜面です", PAD, H - 20);
    ctx.textAlign = "right"; ctx.fillStyle = C.gold;
    ctx.fillText(srcLabel || "", W - PAD, H - 20);
    ctx.textAlign = "left"; noTrack();
  }, [paintPanel]);

  /* 描画ループ */
  const draw = useCallback((ts) => {
    rafRef.current = requestAnimationFrame(draw);
    const g = govRef.current;
    if (!(ts > 0)) ts = performance.now();
    const live = runningRef.current || recordingRef.current;
    if (live !== g.live) { g.live = live; g.liveAt = ts; g.sum = 0; g.n = 0; g.slow = 0; }
    /* 止まっている間は絵が動かないので、ゆっくり描けば足りる（発熱と電池のため）。
       60fpsを保てない端末では30fpsに揃える。間引くと音声側にCPUが回り、
       不揃いな60fpsよりも滑らかに見える */
    const gap = !live ? 240 : g.level > 0 ? 30 : 0;
    const dt = ts - g.last;
    if (dt < gap - 4) return;
    g.last = ts;
    g.fc++;
    if (ts - g.ft >= 2000) { g.fps = Math.round((g.fc * 1000) / (ts - g.ft)); g.fc = 0; g.ft = ts; }
    /* 調速。始めた直後（読み込みと復号で重い）は測らない。下げる一方で、戻さない */
    if (live && g.level < 2 && dt < 250 && ts - g.liveAt > 4000) {
      g.sum += dt; g.n++;
      if (g.n >= 90) {
        g.slow = g.sum / g.n > (g.level ? 40 : 21) ? g.slow + 1 : 0;
        g.sum = 0; g.n = 0;
        if (g.slow >= 2) {
          g.level++; g.slow = 0; g.liveAt = ts; setGfx(g.level);
          if (g.level === 2) fitRef.current();
        }
      }
    }
    /* 画面はスピーカーで聞こえている時刻、録画は録り口の時刻。基準が違う。
       そこから、目で合わせた分だけ映像を遅らせる（過去の状態を描く） */
    const trim = syncRef.current / 1000;
    const now = audioNow(false) - trim;
    const recNow = (recordingRef.current ? audioNow(true) : audioNow(false)) - trim;
    /* 古い音の掃除は1秒に1度。毎フレーム配列を作り直すとGCで引っかかる */
    if (ts - g.pruned > 1000) {
      g.pruned = ts;
      const old = Math.min(now, recNow);
      recRef.current = recRef.current.filter((n) => n.t > old - 15);
      barsRef.current = barsRef.current.filter((bt) => bt > old - WIN);
    }
    syncInfo(now);
    const cv = canvasRef.current;
    if (cv) {
      const ctx = cv.getContext("2d"), dpr = cv._dpr || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintPanel(ctx, cv.width / dpr, now, dimsRef.current);
    }
    /* 録画は30fpsで取り込むので、それ以上描いても捨てられる */
    if (recordingRef.current && ts - g.lastRec > 29) { g.lastRec = ts; paintVideo(recNow); }
  }, [paintPanel, paintVideo, syncInfo, audioNow]);

  /* 起動・停止 */
  const start = async () => {
    await Tone.start();
    await build();
    const t = T();
    t.stop(); t.cancel(); t.seconds = 0;
    resetPre();
    /* 先回し合成では最初のひとまとまりを作る時間が要るので、頭を少し空ける */
    const lead = preOn() ? 0.8 : 0;
    cursorRef.current = 0.6 + lead; recRef.current = []; midiRef.current = [];
    labelsRef.current = []; shownRef.current = null; barsRef.current = [];
    mus.current.phraseCount = 0; mus.current.vexStage = 0; mus.current.ogiveStage = 0; mus.current.ogive = null;
    const sc = scoreRef.current;
    if (sc) { sc.i = 0; sc.t0 = 0.8 + lead; sc.pass = 1; labelsRef.current.push(scoreLabel(sc)); }
    t.scheduleRepeat(() => tick(), 0.25, 0);
    t.scheduleRepeat(() => { evaluate(); report(); }, 2.5, 2);
    t.start();
    startAtRef.current = 0;                   /* この時刻から譜面が育ち始める */
    setDir(newDirection());
    setRunning(true);
  };
  const stop = () => {
    waitRef.current = false; setRecWait(0);
    const t = T(); t.cancel(); t.stop();
    resetPre();
    try { sampRef.current && sampRef.current.releaseAll && sampRef.current.releaseAll(); } catch (e) {}
    setRunning(false);
  };

  /* 楽譜を読み込む。src は同梱ファイルのURL、または開いたファイルの中身 */
  const loadScore = useCallback(async (src, meta) => {
    setLoadErr("");
    try {
      const buf = src instanceof ArrayBuffer ? src
        : await (await fetch(src)).arrayBuffer();
      const sc = midiToScore(parseSMF(buf), meta.fr, meta.ja);
      sc.note = meta.note || `読み込んだ楽譜。${sc.notes.length}音 / ${Math.round(sc.dur)}秒。`;
      scoreRef.current = sc;
      mus.current.root = sc.rootMidi; mus.current.scaleName = sc.scaleName;
      setScoreOn({ fr: sc.name, ja: sc.jaName, n: sc.notes.length, dur: sc.dur, keyFrom: sc.keyFrom });
      setAutoMode(false);
      await start();
    } catch (e) {
      console.warn("[satie] 楽譜の読み込みに失敗:", e);
      setLoadErr(e.message || "読み込めませんでした");
      scoreRef.current = null; setScoreOn(null);
    }
  }, []);

  /* 生成に戻る */
  const leaveScore = useCallback(() => {
    scoreRef.current = null; setScoreOn(null); setLoadErr("");
    blendRef.current = null; setBlendOn(false);
    mus.current.root = 62; mus.current.scaleName = "dorian";
  }, []);

  /* 本物と生成を交互に繋ぐ */
  const startBlend = useCallback(async () => {
    setLoadErr("");
    try {
      const scores = await Promise.all(SCORES.map(async (s) => {
        const buf = await (await fetch(import.meta.env.BASE_URL + "scores/" + s.file)).arrayBuffer();
        return midiToScore(parseSMF(buf), s.fr, s.ja);
      }));
      scoreRef.current = null; setScoreOn(null);
      blendRef.current = { scores, real: false, left: 0, seg: null };
      setBlendOn(true); setAutoMode(false);
      await start();
    } catch (e) {
      console.warn("[satie] 混在モードを開始できず:", e);
      setLoadErr(e.message || "楽譜を読めませんでした");
      blendRef.current = null; setBlendOn(false);
    }
  }, []);

  const onFile = useCallback(async (f) => {
    if (!f) return;
    if (!/\.midi?$/i.test(f.name)) { setLoadErr("MIDIファイル（.mid）を選んでください"); return; }
    const base = f.name.replace(/\.midi?$/i, "");
    await loadScore(await f.arrayBuffer(), { fr: base, ja: "読み込んだ楽譜" });
  }, [loadScore]);

  useEffect(() => {
    /* 画面の回転や窓幅の変化にも追随する（回転できるモニターなので） */
    const fit = () => {
      const cv = canvasRef.current;
      if (!cv) return;
      const dpr = govRef.current.level >= 2 ? 1 : Math.min(DPR_CAP, window.devicePixelRatio || 1);
      const cw = cv.clientWidth;               /* 枠線を除いた、絵が載る幅 */
      const d = dimsRef.current;
      const W = Math.round(cw * dpr), H = Math.round((d.band + d.lane + d.kb) * dpr);
      if (!cw || (cv.width === W && cv.height === H && cv._dpr === dpr)) return;
      cv.width = W; cv.height = H; cv._dpr = dpr;
      govRef.current.last = 0;                /* すぐ描き直す */
    };
    fitRef.current = fit;
    fit();
    /* 幅と高さから版面の寸法を決め直す。寸法が変わると下の effect が合わせ直す */
    const onSize = () => { setVp(viewport()); fit(); };
    window.addEventListener("resize", onSize);
    window.addEventListener("orientationchange", onSize);
    rafRef.current = requestAnimationFrame(draw);
    return () => {
      window.removeEventListener("resize", onSize);
      window.removeEventListener("orientationchange", onSize);
      cancelAnimationFrame(rafRef.current);
      loadGenRef.current++;            /* 進行中の読み込みを孤児にする */
      preRef.current.gen++; preRef.current.live.clear();
      try { const t = T(); t.cancel(); t.stop(); } catch (e) {}
      try { sampRef.current && sampRef.current.dispose && sampRef.current.dispose(); } catch (e) {}
      sampRef.current = null; salamanderRef.current = null;
    };
  }, [draw]);

  /* 鳴らしている間は画面を消させない。動画ではないので、放っておくと
     端末のスリープで画面が落ちる。戻ってきたら音声も起こし直す */
  useEffect(() => {
    if (!running) return;
    let lock = null, dead = false;
    const hold = async () => {
      try {
        if (!dead && !lock && navigator.wakeLock && document.visibilityState === "visible") {
          const l = await navigator.wakeLock.request("screen");
          if (dead) { l.release().catch(() => {}); return; }
          lock = l;
          l.addEventListener("release", () => { if (lock === l) lock = null; });
        }
      } catch (e) {}
    };
    const wake = () => {
      if (document.visibilityState !== "visible") return;
      hold();
      try {
        const raw = CTX().rawContext;
        if (raw && raw.state !== "running" && raw.resume) raw.resume().catch(() => {});
      } catch (e) {}
    };
    hold();
    document.addEventListener("visibilitychange", wake);
    return () => {
      dead = true;
      document.removeEventListener("visibilitychange", wake);
      try { lock && lock.release().catch(() => {}); } catch (e) {}
    };
  }, [running]);

  /* 版面の寸法が変わったらキャンバスを合わせ直す */
  useEffect(() => { fitRef.current(); }, [panelH, wide, U]);

  /* 音量 */
  useEffect(() => {
    try { window.localStorage.setItem("satie.vol", String(vol)); } catch (e) {}
    const o = outRef.current;
    if (o) { try { o.gain.rampTo(volGain(vol), 0.06); } catch (e) {} }
  }, [vol]);

  const toggleFull = () => {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
    } catch (e) {}
  };

  /* 描画の速さ。軽量モードの既定は30fps。60fpsにしても、追いつかなければ自動で戻る */
  const toggleFps = () => {
    const g = govRef.current, to = g.level > 0 ? 0 : 1;
    g.level = to; g.slow = 0; g.sum = 0; g.n = 0; g.liveAt = performance.now();
    setGfx(to); fitRef.current();
    try { window.localStorage.setItem("satie.fps", to ? "30" : "60"); } catch (e) {}
  };

  /* 軽量モードの切り替え。音声コンテキストの設定は作り直せないので読み込み直す */
  const togglePerf = () => {
    try {
      window.localStorage.setItem("satie.perf", PERF.lite ? "full" : "lite");
      const u = new URL(window.location.href);
      u.searchParams.delete("perf");
      window.location.replace(u.toString());
    } catch (e) {}
  };

  /* 書き出し */
  const exportMidi = () => {
    if (!midiRef.current.length) return;
    const t0 = midiRef.current[0].t;
    download(midiFile(midiRef.current.map((n) => ({ ...n, t: n.t - t0 }))), "satie-infinity.mid", "audio/midi");
  };
  const toggleRec = async () => {
    if (waitRef.current) {                        /* 待っている最中なら取りやめ */
      waitRef.current = false; setRecWait(0); return;
    }
    if (recording) { try { mrRef.current && mrRef.current.stop(); } catch (e) {} return; }
    try {
      /* 書体が来ていないと1フレーム目が代替書体で写る */
      if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch (e) {} }

      /* 赤線の左は「すでに鳴った過去」なので、始めた直後は空のまま。
         埋まるまで待ってから録り始める（先頭が白紙の動画にならないように） */
      waitRef.current = true;
      const need = WIN * NOW_X;
      for (;;) {
        const played = T().seconds - startAtRef.current;
        const left = need - played;
        if (!waitRef.current) { setRecWait(0); return; }   /* 取りやめ */
        if (left <= 0) break;
        setRecWait(Math.ceil(left));
        await new Promise((r) => setTimeout(r, 200));
      }
      waitRef.current = false; setRecWait(0);
      const raw = Tone.getContext().rawContext;
      const sd = raw.createMediaStreamDestination();
      masterRef.current.connect(sd);
      recordingRef.current = true;
      paintVideo(audioNow(true));                 /* 1フレーム目を白紙にしない */
      const cs = recCanvasRef.current.captureStream(30);
      const ms = new MediaStream([...cs.getVideoTracks(), ...sd.stream.getAudioTracks()]);
      const f = recFormat || { ext: "webm", type: "video/webm" };
      const mr = new MediaRecorder(ms, f.mime ? { mimeType: f.mime } : undefined);
      chunksRef.current = [];
      mr.ondataavailable = (e) => e.data.size && chunksRef.current.push(e.data);
      mr.onstop = () => {
        download(new Blob(chunksRef.current, { type: f.type }), `satie-infinity.${f.ext}`, f.type);
        chunksRef.current = [];
        /* 録るたびに出力先が積み上がらないよう外す */
        try { masterRef.current.disconnect(sd); } catch (e) {}
        try { cs.getTracks().forEach((t) => t.stop()); } catch (e) {}
        recordingRef.current = false;
        setRecording(false);
      };
      mr.start(1000); mrRef.current = mr; setRecording(true);
    } catch (e) { recordingRef.current = false; setRecording(false); }
  };
  const sunoPrompt = () => {
    const m = mus.current;
    const p = `Solo piano only, Erik Satie style ${ENGINES[m.cur].fr}, very slow ${cfg.current.tempo} BPM, ${info.key} ${m.scaleName} mode, unresolved major-seventh and ninth chords, static ostinato left hand, sparse melody, wide rubato, soft felt hammers, close-miked salon upright, Belle Époque Montmartre, pp dynamics throughout, no drums, no bass, no vocals, no build-up`;
    navigator.clipboard && navigator.clipboard.writeText(p);
    setDir({ fr: "Copié dans le presse-papiers.", ja: "Sunoスタイル文をコピーしました。" });
  };

  /* ─── UI ─── */
  const S = {
    wrap: { background: `radial-gradient(120% 90% at 50% 0%, ${C.ink2}, ${C.ink})`, color: C.text,
      minHeight: "100%", padding: "26px 20px 34px", fontFamily: "'Cormorant Garamond', Georgia, serif" },
    inner: { maxWidth: 980, margin: "0 auto" },
    h1: { fontSize: 46, fontWeight: 300, letterSpacing: "0.16em", margin: 0, color: C.paper },
    sub: { fontFamily: "Cousine, monospace", fontSize: 10.5, letterSpacing: "0.28em",
      textTransform: "uppercase", color: C.gold, marginTop: 8 },
    rule: { height: 1, background: `linear-gradient(90deg, transparent, ${C.gold}, transparent)`, margin: "18px 0 22px", opacity: 0.5 },
    lab: { fontFamily: "Cousine, monospace", fontSize: 9.5, letterSpacing: "0.22em",
      textTransform: "uppercase", color: C.mute },
    btn: (on) => ({ background: on ? C.gold : "transparent", color: on ? C.ink : C.text,
      border: `1px solid ${on ? C.gold : "rgba(184,147,74,0.4)"}`, padding: "7px 13px",
      fontFamily: "'Cormorant Garamond', serif", fontSize: 15, letterSpacing: "0.06em",
      cursor: "pointer", borderRadius: 1, touchAction: "manipulation",
      ...(PERF.touch ? { padding: "10px 15px" } : null) }),
    big: { background: C.red, color: C.paper, border: "none", padding: "13px 34px", fontSize: 19,
      letterSpacing: "0.2em", cursor: "pointer", fontFamily: "'Cormorant Garamond', serif", borderRadius: 1 },
    card: { border: "1px solid rgba(184,147,74,0.22)", padding: "14px 16px", background: "rgba(255,255,255,0.02)" },
  };

  /* 文字と操作類だけを拡大する。キャンバスは自前で解像度を合わせるので含めない */
  const Z = U > 1 ? { zoom: U } : null;
  const dirBlock = (
    <div style={wide ? { flex: 1, minWidth: 0, textAlign: "right" } : { minHeight: 62, marginBottom: 14 }}>
      <div style={{ fontFamily: "'Petit Formal Script', cursive", color: C.red, fontSize: wide ? 22 : 25, lineHeight: 1.35,
        ...(wide ? { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } : null) }}>
        {dir.fr || "—"}
      </div>
      <div style={{ fontSize: 15, color: C.mute, marginTop: 2 }}>{dir.ja}</div>
    </div>
  );
  const head = wide ? (
    <div style={Z}>
      <div style={{ display: "flex", alignItems: "flex-end", gap: 28, minHeight: 64 }}>
        <header style={{ flex: "none" }}>
          <h1 style={{ ...S.h1, fontSize: 36 }}>SATIE <span style={{ color: C.gold }}>∞</span></h1>
          <div style={{ ...S.sub, marginTop: 4 }}>無限サティ機関 · {ENGINE_KEYS.length} styles</div>
        </header>
        {dirBlock}
      </div>
      <div style={{ ...S.rule, margin: "12px 0 14px" }} />
    </div>
  ) : (
    <>
      <header>
        <h1 style={S.h1}>SATIE <span style={{ color: C.gold }}>∞</span></h1>
        <div style={S.sub}>無限サティ機関 — Machine infinie d'après Erik Satie · {ENGINE_KEYS.length} styles</div>
      </header>
      <div style={S.rule} />
      {/* 演奏指示（赤インク） */}
      {dirBlock}
    </>
  );
  const scoresCard = (
        <div style={{ ...S.card, marginBottom: wide ? 0 : 18,
          borderColor: drag ? C.gold : "rgba(184,147,74,0.22)",
          background: drag ? "rgba(184,147,74,0.08)" : "rgba(255,255,255,0.02)" }}
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); onFile(e.dataTransfer.files[0]); }}>
          <div style={{ ...S.lab, marginBottom: 12, display: "flex", justifyContent: "space-between" }}>
            <span>実際の楽譜 — Partitions</span>
            <span style={{ textTransform: "none", letterSpacing: "0.06em" }}>
              サティ 1925年没・楽曲はパブリックドメイン
            </span>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {SCORES.map((s) => (
              <button key={s.file} style={S.btn(scoreOn && scoreOn.fr === s.fr)}
                onClick={() => loadScore(import.meta.env.BASE_URL + "scores/" + s.file, s)}>
                {s.ja}
              </button>
            ))}
            <label style={{ ...S.btn(false), display: "inline-block" }}>
              MIDIを開く…
              <input type="file" accept=".mid,.midi,audio/midi,audio/mid,audio/x-midi,audio/sp-midi" style={{ display: "none" }}
                onChange={(e) => { onFile(e.target.files[0]); e.target.value = ""; }} />
            </label>
            <span style={{ width: 1, height: 22, background: "rgba(184,147,74,0.3)", margin: "0 4px" }} />
            <button style={S.btn(blendOn)} onClick={startBlend}>本物と生成を混ぜる</button>
            {blendOn && (
              <button style={S.btn(!blind)} onClick={() => setBlind((v) => !v)}>
                {blind ? "種明かしを出す" : "種明かしを伏せる"}
              </button>
            )}
            {(scoreOn || blendOn) && (
              <button style={{ ...S.btn(false), borderColor: C.red, color: C.red }}
                onClick={() => { leaveScore(); setAutoMode(true); }}>生成に戻す</button>
            )}
          </div>
          <div style={{ ...S.lab, marginTop: 11, textTransform: "none", letterSpacing: "0.06em",
            lineHeight: 1.8, color: loadErr ? C.red : C.mute }}>
            {loadErr ? `読み込めませんでした — ${loadErr}`
              : blendOn ? `本物の《3つのジムノペディ》から4〜8小節を抜いてきては、生成の1〜3フレーズを挟む、を繰り返す。継ぎ目で調と速さは実譜に合わせるので、どこで入れ替わったか分かりにくい。${blind ? "いまは種明かしを伏せている。" : "いまは種明かしを出している。"}`
              : scoreOn ? `${scoreOn.fr} — ${scoreOn.n}音 / ${Math.floor(scoreOn.dur / 60)}分${String(Math.round(scoreOn.dur % 60)).padStart(2, "0")}秒 · 調号は${scoreOn.keyFrom}から · 終わると頭に戻る`
              : "同梱の3曲は Mutopia Project のパブリックドメイン版（浄書 Evin Robertson）。手元のMIDIはここへ落とすか「MIDIを開く」から。"}
          </div>
        </div>
  );
  const settingsCard = (
          <div style={S.card}>
            <div style={{ ...S.lab, marginBottom: 12 }}>調整 — Réglages</div>
            <Slider label="音量" val={vol} set={setVol} min={0} max={100} step={1}
              fmt={(v) => (v <= 0 ? "消音" : v + " %")} />
            <Slider label="速度" val={tempo} set={setTempo} min={34} max={104} step={1} fmt={(v) => v + " BPM"} />
            <Slider label="ルバート" val={rubato} set={setRubato} min={0} max={1.6} step={0.05} fmt={(v) => v.toFixed(2)} />
            <Slider label="奇矯度" val={oddity} set={setOddity} min={0} max={1.5} step={0.05} fmt={(v) => v.toFixed(2)} />
            <Slider label="映像の同期" val={syncMs} set={setSyncMs} min={-250} max={250} step={10}
              fmt={(v) => (v > 0 ? `映像を${v}ms遅らせる` : v < 0 ? `映像を${-v}ms早める` : "ずらさない")} />
            <div style={{ ...S.lab, marginTop: -6, marginBottom: 10, textTransform: "none",
              letterSpacing: "0.06em", lineHeight: 1.7 }}>
              音符が赤線を通る瞬間と音が合うように。音のほうが早く聞こえるなら左（早める）へ。
              画面と録画の両方に効く
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
              <button style={S.btn(false)} onClick={exportMidi}>MIDI保存</button>
              <button style={S.btn(recording || recWait > 0)} onClick={toggleRec}
                title={recWait > 0 ? "譜面が埋まるのを待っています。押すと取りやめ" : ""}>
                {recording ? "録画を止める"
                  : recWait > 0 ? `録画まで あと${recWait}秒`
                  : `録画（${recFormat ? recFormat.label : "非対応"}）`}
              </button>
              <button style={S.btn(false)} onClick={sunoPrompt}>Suno文をコピー</button>
              <button style={S.btn(PERF.lite)} onClick={togglePerf}
                title="音声バッファを大きく取り、描画を軽くする。切り替えると読み込み直す">
                軽量モード {PERF.lite ? "入" : "切"}
              </button>
              <button style={S.btn(false)} onClick={toggleFps}
                title="描画の速さ。音が途切れるなら30fpsに">
                描画 {gfx > 0 ? "30fps" : "60fps"}
              </button>
              <button style={S.btn(diagOn)} onClick={() => setDiagOn((v) => !v)}
                title="音声と描画の状態を表示する">
                診断
              </button>
            </div>
            <div style={{ ...S.lab, marginTop: 9, textTransform: "none", letterSpacing: "0.06em", lineHeight: 1.7 }}>
              {PERF.lite ? "軽量モード：音切れを防ぐため音声バッファを大きく取っている。" : "標準モード。音が割れる・途切れる端末では軽量モードに。"}
            </div>
            {diagOn && (
              <div style={{ ...S.lab, marginTop: 6, textTransform: "none", letterSpacing: "0.04em", lineHeight: 1.7,
                color: C.gold, opacity: 0.85 }}>
                診断：{diag || "「はじめる」を押すと出ます"}
              </div>
            )}
          </div>
  );
  const analysisCard = (
          <div style={S.card}>
            <div style={{ ...S.lab, marginBottom: 12 }}>いま鳴っているもの — Analyse</div>
            <div style={{ fontSize: 26, fontWeight: 300, color: C.paper, letterSpacing: "0.05em" }}>
              {info.fr || (ENGINES[info.eng] ? ENGINES[info.eng].fr : "—")}
              {info.ja && <span style={{ fontSize: 15, color: C.mute, marginLeft: 12 }}>{info.ja}</span>}
            </div>
            <div style={{ fontFamily: "Cousine, monospace", fontSize: 11.5, color: C.gold, margin: "6px 0 12px" }}>
              {info.key} {info.scale} · {info.chord}
            </div>
            <div style={{ fontSize: 15.5, lineHeight: 1.65, color: C.text, opacity: 0.85, minHeight: 72 }}>
              {info.note || "停止中。"}
            </div>
            {info.dev && info.dev.motif && (
              <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid rgba(184,147,74,0.18)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                  <span style={S.lab}>偏差機関 — Déviation</span>
                  <span style={{ ...S.lab, color: C.gold }}>
                    {"●".repeat(Math.round((info.dev.fam || 0) * 5)).padEnd(5, "○")} 慣れ ／ 偏差 {info.dev.devCount || 0}
                  </span>
                </div>
                <div style={{ ...S.lab, marginTop: 5, textTransform: "none", letterSpacing: "0.05em",
                  color: info.dev.freeze > 0 ? C.red : C.text, opacity: 0.8, lineHeight: 1.6 }}>
                  {info.dev.last || "—"}
                </div>
              </div>
            )}
            <div style={{ marginTop: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={S.lab}>サティ度（参考値）</span>
                <span style={{ ...S.lab, color: C.gold }}>{score}</span>
              </div>
              <div style={{ height: 3, background: "rgba(255,255,255,0.09)", marginTop: 6 }}>
                <div style={{ height: "100%", width: `${score}%`, background: C.gold, transition: "width 1.2s" }} />
              </div>
              <div style={{ ...S.lab, marginTop: 6, letterSpacing: "0.08em", textTransform: "none" }}>
                長7度の含有率・導音の少なさ・強弱の狭さ・音組織の閉じ方から算出
              </div>
            </div>
            {info.eng === "vexations" && (
              <div style={{ marginTop: 14, fontFamily: "Cousine, monospace", fontSize: 12, color: C.red }}>
                VEXATIONS {info.vex} / 840
              </div>
            )}
          </div>
  );

  return (
    <div style={{ ...S.wrap, ...(wide ? { padding: "16px 24px 24px" } : null) }}>
      <div style={wide ? { maxWidth: 2600, margin: "0 auto" } : S.inner}>
        <div style={wide ? { display: "grid", gridTemplateColumns: `minmax(0, 1fr) ${Math.round(SIDE_W * U)}px`,
          gap: 22, alignItems: "start" } : null}>
          <div style={{ minWidth: 0 }}>
            {head}
            {/* 譜面 → 落下レーン → 鍵盤。ひと続きのパネル */}
        <canvas ref={canvasRef} style={{ width: "100%", height: panelH, display: "block",
          boxShadow: "0 8px 34px rgba(0,0,0,0.55)", border: `1px solid ${C.sepia}` }} />
            <div style={Z}>
        <div style={{ ...S.lab, marginTop: 7, display: "flex", justifyContent: "space-between",
          alignItems: "center", gap: 12 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button onClick={() => setNotation((v) => (v === "staff" ? "roll" : "staff"))}
              style={{ ...S.lab, background: "none", border: `1px solid rgba(184,147,74,0.4)`,
                color: C.gold, cursor: "pointer", padding: "3px 9px", letterSpacing: "0.18em" }}>
              {notation === "staff" ? "五線譜" : "ピアノロール"}
            </button>
            <span>
              {notation === "staff"
                ? "赤線＝現在。音符は鳴る2秒前に譜面を離れ、鳴る瞬間に自分の鍵へ着く"
                : "赤線＝現在。音符は鳴る2秒前に帯を離れ、鳴る瞬間に自分の鍵へ着く"}
              <span style={{ color: KEY_ON.R }}> ■</span> 右手
              <span style={{ color: KEY_ON.L }}> ■</span> 左手
            </span>
          </span>
          <span style={{ whiteSpace: "nowrap" }}>
            <span style={{ color: C.gold }}>{source}</span>
            <button onClick={retrySalamander} title="Salamanderを読み直す"
              style={{ ...S.lab, background: "none", border: "none", color: C.mute,
                cursor: "pointer", padding: "0 0 0 10px", letterSpacing: "0.22em" }}>
              ↻ 読み直す
            </button>
          </span>
        </div>
        {/* 操作 */}
        <div style={{ display: "flex", alignItems: "center", gap: 14, margin: wide ? "16px 0 0" : "22px 0 18px", flexWrap: "wrap" }}>
          <button style={S.big} onClick={running ? stop : start}>
            {running ? "止める" : "はじめる"}
          </button>
          <button style={S.btn(autoMode && !scoreOn)}
            onClick={() => { leaveScore(); setAutoMode(true); }}>家具の音楽（自動漂流）</button>
          {ENGINE_KEYS.map((k) => (
            <button key={k} style={S.btn(!autoMode && !scoreOn && engine === k)}
              onClick={() => { leaveScore(); setAutoMode(false); setEngine(k); }}>{ENGINES[k].ja}</button>
          ))}
          <button style={{ ...S.btn(false), marginLeft: "auto" }} onClick={toggleFull}>全画面</button>
        </div>
            </div>
          </div>
          {wide ? (
            <div style={{ ...Z, display: "flex", flexDirection: "column", gap: 16 }}>
              {analysisCard}
              {settingsCard}
              {scoresCard}
            </div>
          ) : (
            <div>
              {scoresCard}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 18 }}>
                {settingsCard}
                {analysisCard}
              </div>
            </div>
          )}
        </div>

        {/* 録画用の版面。画面には出さず、ここを録る */}
        <canvas ref={recCanvasRef} width={REC_W} height={REC_H} aria-hidden="true"
          style={{ position: "fixed", left: -9999, top: 0, width: REC_W, height: REC_H, pointerEvents: "none" }} />

        <div style={{ ...S.lab, marginTop: 22, lineHeight: 1.9, textTransform: "none", letterSpacing: "0.06em" }}>
          サティの楽曲は著作権保護期間を満了しています。ここで鳴っているのは実曲ではなく、様式規則から毎回新たに生成された譜面です。
          演奏指示のフランス語もすべて自動生成の自家製です。
        </div>
      </div>
    </div>
  );
}
