import { afterEach, describe, expect, it, vi } from "vitest";

const orig = process.env.PORT;
afterEach(() => {
  if (orig === undefined) delete process.env.PORT;
  else process.env.PORT = orig;
});

async function proxyTarget(port?: string): Promise<unknown> {
  if (port === undefined) delete process.env.PORT;
  else process.env.PORT = port;
  vi.resetModules();
  const cfg = (await import("../../vite.config.ts")).default as any;
  return cfg.server.proxy["/api/"];
}

describe("Vite API 프록시", () => {
  it("PORT를 서버와 같이 따른다 (데모 서버를 다른 포트로 띄워도 실제 서버로 새지 않게)", async () => {
    expect(await proxyTarget("4318")).toBe("http://127.0.0.1:4318");
  });
  it("PORT가 없으면 4317", async () => {
    expect(await proxyTarget()).toBe("http://127.0.0.1:4317");
  });
});
