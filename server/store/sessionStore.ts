import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionEvent, SessionMeta, SessionRecord, SessionStatus, StoredEvent } from "../types.ts";

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/**
 * 세션별 JSON 파일 저장소. 세션 단위로 쓰기를 직렬화하고 임시 파일 → rename으로 원자적으로 쓴다.
 * text_delta는 저장하지 않고(턴 단위 turn_end.text로 저장) seq만 부여해 돌려준다.
 */
export class SessionStore {
  private cache = new Map<string, SessionRecord>();
  private seqs = new Map<string, number>();
  private queues = new Map<string, Promise<void>>();

  constructor(private dir: string) {}

  private path(id: string) {
    return join(this.dir, `${id}.json`);
  }

  private enqueue<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const next = prev.then(fn);
    this.queues.set(id, next.then(() => undefined, () => undefined));
    return next;
  }

  private async write(rec: SessionRecord) {
    await mkdir(this.dir, { recursive: true });
    const p = this.path(rec.meta.id);
    const tmp = `${p}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(rec));
    await rename(tmp, p);
  }

  private async load(id: string): Promise<SessionRecord | null> {
    if (!SAFE_ID.test(id)) return null;
    const cached = this.cache.get(id);
    if (cached) return cached;
    try {
      const rec = JSON.parse(await readFile(this.path(id), "utf8")) as SessionRecord;
      // 대소문자 무시 파일 시스템(macOS 기본)에선 대소문자만 다른 id도 같은 파일을 연다 → 별도 캐시가 생겨 서로 덮어쓰므로 거부
      if (rec.meta.id !== id) return null;
      // 읽는 동안 다른 load가 먼저 캐시를 채웠으면 그것을 쓴다: 덮어쓰면 그쪽에 들어간 이벤트가 빠진 객체로 다음 저장이 된다
      const raced = this.cache.get(id);
      if (raced) return raced;
      this.cache.set(id, rec);
      this.seqs.set(id, rec.events.at(-1)?.seq ?? 0);
      return rec;
    } catch {
      return null;
    }
  }

  async create(meta: SessionMeta): Promise<void> {
    if (!SAFE_ID.test(meta.id)) throw new Error(`잘못된 세션 id: ${meta.id}`);
    const rec: SessionRecord = { meta, events: [] };
    // 저장이 성공한 뒤에만 캐시에 넣는다 (실패하면 디스크에 없는 세션이 캐시에만 남는다)
    await this.enqueue(meta.id, async () => {
      await this.write(rec);
      this.cache.set(meta.id, rec);
      this.seqs.set(meta.id, 0);
    });
  }

  async append(id: string, e: SessionEvent): Promise<StoredEvent> {
    const rec = await this.load(id);
    if (!rec) throw new Error(`세션 없음: ${id}`);
    const seq = (this.seqs.get(id) ?? 0) + 1;
    this.seqs.set(id, seq);
    const stored: StoredEvent = { ...e, seq, ts: new Date().toISOString() };
    if (e.type === "text_delta") return stored;
    // 복제본을 먼저 저장하고 성공한 뒤에만 캐시에 넣는다: 실패한 이벤트가 캐시에 남으면 실시간 화면엔 없는데
    // 다음 저장 때 디스크에 섞여 들어가 재접속 화면에만 나타난다
    await this.enqueue(id, async () => {
      await this.write({ meta: rec.meta, events: [...rec.events, stored] });
      rec.events.push(stored);
    });
    return stored;
  }

  /**
   * 세션을 끝낸다: session_end 이벤트·메타·결과 파일을 함께 기록한다.
   * 저장에 성공한 뒤에만 캐시에 반영하므로, 실패하면 reject되고 상태는 그대로다(결과 없이 다시 finish 가능).
   * 결과 파일은 임시 파일 → rename으로 교체해 쓰다 실패해도 기존 결론이 보존된다.
   */
  async finish(id: string, status: SessionStatus, result?: string, before: SessionEvent[] = []): Promise<StoredEvent> {
    const rec = await this.load(id);
    if (!rec) throw new Error(`세션 없음: ${id}`);
    return this.enqueue(id, async () => {
      // before: 종료와 함께 확정해야 하는 이벤트(실행 모드 discarded 등). 같은 쓰기로 저장해 중간 상태가 디스크에 남지 않게 한다
      const ts = new Date().toISOString();
      const base = this.seqs.get(id) ?? 0;
      const extra: StoredEvent[] = before.map((e, i) => ({ ...e, seq: base + i + 1, ts }));
      const seq = base + extra.length + 1;
      const end: StoredEvent = { type: "session_end", status, ...(result !== undefined ? { result } : {}), seq, ts };
      const meta: SessionMeta = { ...rec.meta, status, endedAt: end.ts };
      const target = join(this.dir, `${id}.result.md`);
      // 세션 JSON 저장까지 성공해야 확정이다. 실패하면 직전 결론 파일로 되돌린다(null = 원래 없었음)
      let previous: string | null | undefined;
      if (result !== undefined) {
        previous = await readFile(target, "utf8").catch((e) => (e?.code === "ENOENT" ? null : Promise.reject(e)));
        await this.replaceFile(target, result);
      }
      try {
        await this.write({ meta, events: [...rec.events, ...extra, end] });
      } catch (e) {
        if (previous !== undefined) {
          await (previous === null ? rm(target, { force: true }) : this.replaceFile(target, previous)).catch((err) =>
            console.error("[store] 결론 파일 복원 실패", err),
          );
        }
        throw e;
      }
      this.seqs.set(id, seq);
      rec.meta = meta;
      rec.events.push(...extra, end);
      return end;
    });
  }

  /**
   * 저장이 계속 실패할 때 메모리(캐시)에서만 세션을 끝낸다: 종료 이벤트를 seq와 함께 캐시 기록에 넣어
   * 재구독 리플레이에도 나오게 한다. 디스크는 재시작 시 markInterrupted가 정리한다.
   * before: 종료 앞에 같이 넣을 이벤트(finish와 같은 순서, seq = end.seq - before.length + i)
   */
  endInMemory(id: string, status: SessionStatus, before: SessionEvent[] = []): StoredEvent | null {
    const rec = this.cache.get(id);
    if (!rec) return null;
    const ts = new Date().toISOString();
    const base = this.seqs.get(id) ?? 0;
    const seq = base + before.length + 1;
    this.seqs.set(id, seq);
    const end: StoredEvent = { type: "session_end", status, seq, ts };
    rec.events.push(...before.map((e, i) => ({ ...e, seq: base + i + 1, ts })), end);
    rec.meta = { ...rec.meta, status, endedAt: end.ts };
    return end;
  }

  /** 임시 파일 → rename으로 원자적으로 교체한다 */
  private async replaceFile(target: string, content: string): Promise<void> {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, content);
      await rename(tmp, target);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** 메타 변경을 복제본으로 저장하고, 성공한 뒤에만 캐시에 반영한다 */
  private async updateMeta(id: string, change: (m: SessionMeta) => SessionMeta): Promise<void> {
    const rec = await this.load(id);
    if (!rec) throw new Error(`세션 없음: ${id}`);
    await this.enqueue(id, async () => {
      const meta = change({ ...rec.meta });
      await this.write({ meta, events: rec.events });
      rec.meta = meta;
    });
  }

  /** 후속 질문으로 세션을 다시 실행 상태로 되돌린다 */
  async reopen(id: string): Promise<void> {
    await this.updateMeta(id, ({ endedAt: _endedAt, ...m }) => ({ ...m, status: "running" }));
  }

  async setResumeId(id: string, slotId: string, resumeId: string): Promise<void> {
    await this.updateMeta(id, (m) => ({ ...m, resumeIds: { ...m.resumeIds, [slotId]: resumeId } }));
  }

  /** 보관 표시를 저장한다. 해제하면 키를 지운다 */
  async setArchived(id: string, archived: boolean): Promise<SessionMeta> {
    await this.updateMeta(id, ({ archived: _archived, ...m }) => (archived ? { ...m, archived: true } : m));
    return this.cache.get(id)!.meta;
  }

  /** 삭제 시작 표시를 저장한다 (파일을 지우기 전에). 실패하면 아무것도 지우지 않아야 한다 */
  async setDeletePending(id: string): Promise<void> {
    await this.updateMeta(id, (m) => ({ ...m, deletePending: true }));
  }

  /**
   * 세션 파일(결론 → JSON 순)을 지운다. JSON이 마지막이라 중간에 실패해도 세션이 목록에 남아 다시 지울 수 있다.
   * 디스크 삭제가 모두 성공한 뒤에만 캐시를 비운다. 없거나 잘못된 id(대소문자만 다른 id 포함)면 false.
   */
  async remove(id: string): Promise<boolean> {
    const rec = await this.load(id);
    if (!rec) return false;
    await this.enqueue(id, async () => {
      await rm(join(this.dir, `${id}.result.md`), { force: true });
      await rm(this.path(id), { force: true });
      this.cache.delete(id);
      this.seqs.delete(id);
    });
    // queues 항목은 남겨 둔다: 지우면 뒤에 이미 걸린 작업과의 직렬화가 끊긴다 (해결된 Promise 하나라 비용 없음)
    return true;
  }

  async get(id: string): Promise<SessionRecord | null> {
    return this.load(id);
  }

  async list(): Promise<SessionMeta[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return [];
    }
    const recs = await Promise.all(
      files.filter((f) => f.endsWith(".json")).map((f) => this.load(f.slice(0, -".json".length))),
    );
    return recs
      .filter((r): r is SessionRecord => r !== null)
      .map((r) => r.meta)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * 결론 파일을 세션 JSON의 마지막 확정 결론(session_end.result)에 맞춘다. finish는 결론 파일을 바꾼 뒤 JSON을
   * 쓰므로, 그 사이에 프로세스가 죽으면 확정되지 않은 결론 파일이 남는다. 시작 시 호출. 고친 파일 수를 돌려준다.
   */
  async reconcileResults(): Promise<number> {
    let fixed = 0;
    for (const m of await this.list()) {
      const rec = await this.load(m.id);
      // 삭제 시작 표시가 있으면 결론 파일이 지워진 게 정상이다 → 되살리지 않는다 (다시 삭제할 세션)
      if (!rec || rec.meta.deletePending) continue;
      const confirmed = rec.events.findLast((e) => e.type === "session_end" && e.result !== undefined);
      const want = confirmed?.type === "session_end" ? confirmed.result : undefined;
      const target = join(this.dir, `${m.id}.result.md`);
      const have = await readFile(target, "utf8").catch(() => undefined);
      if (have === want) continue;
      if (want === undefined) await rm(target, { force: true });
      else await this.replaceFile(target, want);
      fixed++;
    }
    return fixed;
  }

  async markInterrupted(): Promise<number> {
    const metas = await this.list();
    const running = metas.filter((m) => m.status === "running");
    // finish가 session_end 이벤트도 남기므로 상세 화면·SSE도 종료를 안다
    for (const m of running) await this.finish(m.id, "interrupted");
    return running.length;
  }
}
