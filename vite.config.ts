import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 서버(server/main.ts)와 같은 PORT를 써야 한다: 데모 서버를 다른 포트로 띄웠는데 프록시가 4317(실제 서버)로 가면 구독 사용량이 나간다
const apiPort = Number(process.env.PORT ?? 4317);

export default defineConfig({
  root: "web",
  plugins: [react()],
  server: {
    port: 5173,
    // "/api"로 쓰면 web/api.ts 모듈 요청까지 프록시돼 흰 화면이 된다 → 반드시 슬래시 포함
    proxy: { "/api/": `http://127.0.0.1:${apiPort}` },
  },
  build: { outDir: "../dist/web", emptyOutDir: true },
});
