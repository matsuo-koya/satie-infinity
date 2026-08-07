/* Salamander Grand Piano のサンプルを public/salamander/ に取り込む。
   出典: https://tonejs.github.io/audio/salamander/ (CC-BY 3.0 / Alexander Holm)
   使い方: npm run fetch:salamander */
import { mkdir, writeFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "https://tonejs.github.io/audio/salamander/";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "salamander");
const KEYS = [];
for (const oct of [1, 2, 3, 4, 5, 6, 7]) for (const n of ["C", "Ds", "Fs", "A"]) KEYS.push(n + oct);
KEYS.unshift("A0");
KEYS.push("C8");

await mkdir(OUT, { recursive: true });

let got = 0;
await Promise.all(
  KEYS.map(async (k) => {
    const file = join(OUT, `${k}.mp3`);
    if (await stat(file).then((s) => s.size > 1024).catch(() => false)) { got++; return; }
    const res = await fetch(BASE + k + ".mp3");
    if (!res.ok) throw new Error(`${k}.mp3 → HTTP ${res.status}`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    got++;
    process.stdout.write(`\r  ${got}/${KEYS.length}`);
  })
);
console.log(`\n✓ ${got} samples in public/salamander/`);
