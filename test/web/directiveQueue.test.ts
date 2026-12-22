import { describe, expect, it } from "vitest";
import { clearIfUnchanged, pendingCount } from "../../web/directiveQueue.ts";

describe("pendingCount", () => {
  it("보낸 뒤 같은 문구의 지시가 저장되면 대기에서 빠진다", () => {
    const sent = [{ text: "X", after: 0 }];
    expect(pendingCount(sent, [])).toBe(1);
    expect(pendingCount(sent, ["X"])).toBe(0);
  });

  it("보내기 전에 이미 있던 지시는 차감하지 않는다 (새로고침 전 반영된 지시)", () => {
    // 이전 지시 A가 이미 기록에 있는 상태에서 새 지시 B를 보냄
    expect(pendingCount([{ text: "B", after: 1 }], ["A"])).toBe(1);
  });

  it("다른 화면에서 보낸 다른 문구의 지시는 차감하지 않는다", () => {
    expect(pendingCount([{ text: "B", after: 0 }], ["다른 탭 지시"])).toBe(1);
    expect(pendingCount([{ text: "B", after: 0 }], ["다른 탭 지시", "B"])).toBe(0);
  });

  it("같은 문구 두 번은 저장된 것 하나당 하나씩만 빠진다", () => {
    const sent = [{ text: "X", after: 0 }, { text: "X", after: 0 }];
    expect(pendingCount(sent, ["X"])).toBe(1);
    expect(pendingCount(sent, ["X", "X"])).toBe(0);
  });
});

describe("clearIfUnchanged", () => {
  it("응답 시점 입력이 보낸 문구 그대로면 비운다 (앞뒤 공백 무시)", () => {
    expect(clearIfUnchanged("  X ", "X")).toBe("");
  });

  it("전송 중 새로 고쳐 쓴 입력은 지우지 않는다", () => {
    expect(clearIfUnchanged("다음 지시 작성 중", "X")).toBe("다음 지시 작성 중");
  });
});
