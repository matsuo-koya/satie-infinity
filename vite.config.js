import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  /* GitHub Pages のプロジェクトページは /<リポジトリ名>/ に置かれる。
     ビルド時に VITE_BASE を渡す（ワークフローがリポジトリ名から自動で入れる）。
     同梱のSalamanderと楽譜は import.meta.env.BASE_URL 経由で読むので、
     ここを変えるだけで置き場所が変わっても動く */
  base: process.env.VITE_BASE || "/",
  server: { port: 5173, open: true },
});
