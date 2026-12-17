import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "web",
  plugins: [react()],
  server: {
    port: 5173,
    // "/api"로 쓰면 web/api.ts 모듈 요청까지 프록시돼 흰 화면이 된다 → 반드시 슬래시 포함
    proxy: { "/api/": "http://127.0.0.1:4317" },
  },
  build: { outDir: "../dist/web", emptyOutDir: true },
});
