import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { AgentAdapter, AgentEvent, AgentRunInput, AgentStatus } from "../types.ts";

export const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:11434/v1";
export const PROBE_TIMEOUT_MS = 5_000;
export const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;

type Message = { role: "system" | "user" | "assistant"; content: string };
type Thread = { model: string; messages: Message[] };

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Ollama는 태그를 붙여 보고한다(llama3:latest) → 태그 없이 등록한 이름도 같은 모델로 본다 */
function hasModel(ids: string[], model: string): boolean {
  return ids.includes(model) || (!model.includes(":") && ids.includes(`${model}:latest`));
}

/** `/models`로 연결·모델 존재를 확인한다 (사용량 없음). model을 빼면 연결만 본다. */
export async function probeOpenAICompat(
  baseUrl: string,
  model?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: AgentStatus; models?: string[] }> {
  let res: Response;
  try {
    res = await fetchImpl(`${normalizeBaseUrl(baseUrl)}/models`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch {
    return { status: { state: "unreachable", hint: "로컬 LLM 서버에 연결할 수 없음 — 서버를 켜세요 (예: ollama serve)" } };
  }
  if (!res.ok) return { status: { state: "error", hint: `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}` } };
  let models: string[];
  try {
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    models = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  } catch {
    return { status: { state: "error", hint: "모델 목록 응답을 해석할 수 없음 (OpenAI 호환 주소인지 확인, 보통 /v1로 끝남)" } };
  }
  if (model && !hasModel(models, model)) return { status: { state: "no_model", hint: `모델이 없음 — 예: ollama pull ${model}` }, models };
  return { status: { state: "ok" }, models };
}

/** 대화 기록 파일 내용이 읽을 수 있는 형식인지 (JSON + messages 배열) */
function isThread(raw: string): boolean {
  try {
    return Array.isArray((JSON.parse(raw) as Partial<Thread>)?.messages);
  } catch {
    return false;
  }
}

/**
 * OpenAI 호환 `/chat/completions` 어댑터 (Ollama·LM Studio·vLLM).
 * HTTP 모델은 대화를 기억하지 않는다 → 대화 기록을 threadsDir/<threadScope>/<resumeId>.json에 두고 그 키를 resumeId로 돌려줘
 * (threadScope = 세션 id. 이어하기 폴백으로 새 기록이 생겨도 세션 삭제 때 폴더째 지워진다. 없으면 threadsDir 바로 아래 = 옛 위치)
 * CLI와 같은 resume 흐름을 탄다. 기록 파일이 없으면 error → runSession이 전체 기록 프롬프트로 새로 시작한다.
 */
export class OpenAICompatAgent implements AgentAdapter {
  private baseUrl: string;
  constructor(
    public id: string,
    private opts: { baseUrl: string; model: string; threadsDir: string; fetchImpl?: typeof fetch },
  ) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
  }

  async checkStatus(): Promise<AgentStatus> {
    return (await probeOpenAICompat(this.baseUrl, this.opts.model, this.opts.fetchImpl)).status;
  }

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    let threadId: string;
    let messages: Message[];
    if (input.threadScope !== undefined && !THREAD_ID.test(input.threadScope)) {
      yield { type: "error", message: "잘못된 대화 기록 범위" };
      return;
    }
    const dir = input.threadScope ? join(this.opts.threadsDir, input.threadScope) : this.opts.threadsDir;
    if (input.resumeId) {
      if (!THREAD_ID.test(input.resumeId)) {
        yield { type: "error", message: "잘못된 대화 기록 id" };
        return;
      }
      threadId = input.resumeId;
      if (input.threadScope) {
        // 범위 도입 전 세션의 기록(옛 위치)은 읽기 전에 범위 폴더로 옮긴다. 복사만 하면 이 턴이 실패해 폴백이
        // resumeId를 새 값으로 바꿨을 때 옛 파일을 가리키는 단서가 사라져 세션 삭제 뒤에도 남는다.
        // 옮기지 못하면 fatal로 끝낸다(폴백 금지): 옛 파일이 남아 있는 동안 resumeId가 바뀌지 않게
        try {
          await this.adoptLegacy(dir, threadId);
        } catch (e) {
          yield { type: "error", message: `대화 기록 이전 실패: ${e instanceof Error ? e.message : String(e)}`, fatal: true };
          return;
        }
      }
      try {
        const t = JSON.parse(await readFile(join(dir, `${threadId}.json`), "utf8")) as Thread;
        messages = [...t.messages, { role: "user", content: input.prompt }];
      } catch {
        yield { type: "error", message: "대화 기록 없음 — 처음부터 다시 시작합니다" };
        return;
      }
    } else {
      threadId = nanoid();
      messages = [{ role: "system", content: input.systemPrompt }, { role: "user", content: input.prompt }];
    }

    yield { type: "status", state: "thinking" };
    let text = "";
    try {
      const res = await fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.opts.model, messages, stream: true }),
        signal: input.signal,
      });
      if (!res.ok || !res.body) {
        yield { type: "error", message: `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300) || "응답 없음"}` };
        return;
      }
      const decoder = new TextDecoder();
      let buf = "";
      let finished = false;
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            finished = true;
            break;
          }
          let delta: unknown;
          try {
            delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
          } catch {
            continue; // 해석 못 하는 줄은 건너뛴다
          }
          if (typeof delta === "string" && delta) {
            text += delta;
            yield { type: "text_delta", text: delta };
          }
        }
        if (finished) break;
      }
    } catch (e) {
      yield { type: "error", message: input.signal.aborted ? "중단됨" : `로컬 LLM 연결 오류: ${e instanceof Error ? e.message : String(e)}` };
      return;
    }
    if (input.signal.aborted) {
      yield { type: "error", message: "중단됨" };
      return;
    }
    if (!text) {
      yield { type: "error", message: "빈 응답" };
      return;
    }
    // 성공한 턴만 기록에 남긴다 (실패 턴이 다음 resume 맥락을 오염시키지 않게)
    try {
      await this.saveThread(dir, threadId, { model: this.opts.model, messages: [...messages, { role: "assistant", content: text }] });
    } catch (e) {
      yield { type: "error", message: `대화 기록 저장 실패: ${e instanceof Error ? e.message : String(e)}` };
      return;
    }
    yield { type: "final", text, resumeId: threadId };
  }

  /**
   * 옛 위치 기록을 범위 폴더로 옮긴다. 옛 기록은 검증된 대체본이 있을 때만 지운다:
   * - 범위 파일이 정상(읽힘·형식 맞음)이면 그것이 최신이라 옛 중복본만 지운다
   * - 범위 파일이 없거나 손상됐고 옛 기록이 정상이면 옛 기록으로 덮는다(복구)
   * - 범위 파일이 손상됐는데 옛 기록도 손상이면 둘 다 두고 throw → 호출자가 fatal로 끝낸다
   * 범위 파일이 없고 옛 기록이 손상이면 그대로 옮긴다(잃을 게 없고, 세션 폴더째 삭제 범위에 들어간다).
   */
  private async adoptLegacy(dir: string, id: string) {
    const legacy = join(this.opts.threadsDir, `${id}.json`);
    const scoped = join(dir, `${id}.json`);
    const readOrNull = (p: string) => readFile(p, "utf8").catch((e) => (e?.code === "ENOENT" ? null : Promise.reject(e)));
    const legacyRaw = await readOrNull(legacy);
    if (legacyRaw === null) return;
    const scopedRaw = await readOrNull(scoped);
    if (scopedRaw !== null) {
      if (isThread(scopedRaw)) return rm(legacy, { force: true });
      if (!isThread(legacyRaw)) throw new Error("범위·옛 대화 기록이 모두 손상됨");
    }
    await mkdir(dir, { recursive: true });
    await rename(legacy, scoped);
  }

  private async saveThread(dir: string, id: string, t: Thread) {
    await mkdir(dir, { recursive: true });
    const target = join(dir, `${id}.json`);
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(t));
    await rename(tmp, target);
  }
}
