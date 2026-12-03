/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Short-handle registries. The realtime model refers to sessions as
 * `session_N`, jobs as `job_N`, and screen-capture assets as `asset_N` —
 * short, speakable, and hard to mistranscribe. These maps own the
 * bidirectional translation to the real identities.
 *
 * 日本語
 * 短いハンドル（short handle）の登録簿。Realtime（音声）モデルはセッションを `session_N`、ジョブを `job_N`、
 * 画面キャプチャの素材（asset）を `asset_N` と呼ぶ。短く、声に出しやすく、音声認識で聞き間違えにくいからである。
 * ここの Map 群が、そのハンドルと実際の識別子（バックエンドのセッション ID や UUID など）との双方向の変換を担う。
 *
 * 【補足】このファイルの役割: orchestrator/live-session.ts が HandleRegistry を 1 つ持ち、
 * ツール呼び出しの引数（例: handoff の session: "session_1"）を実体へ解決したり、
 * バックエンドから届いたイベント（jobRef 付き）がどのジョブのものかを逆引きしたりするのに使う。
 */

import type { BackendHandle } from '../adaptor/types.js';

// 【補足】handoff で依頼した 1 件の作業（ジョブ）の記録。jobHandle は job_N、sessionHandle は送信先の session_N、
// state は受付済み → 実行中 → 完了/失敗/取消/中断 と遷移する。task はユーザーの依頼文。
export interface JobRecord {
  jobHandle: string;
  sessionHandle: string;
  backend: BackendHandle;
  /** Adaptor-side correlation id (qwen serve: promptId). （アダプター側の相関 ID。qwen serve の場合は promptId） */
  jobRef?: string;
  state:
    | 'accepted'
    | 'running'
    | 'done'
    | 'failed'
    | 'cancelled'
    | 'interrupted';
  task: string;
  createdAt: number;
}

// 【補足】appshot で撮った画像などの素材。path は一時ファイルの場所、mimeType は画像形式。
export interface AssetRecord {
  assetHandle: string;
  path: string;
  mimeType: string;
  createdAt: number;
}

// 【補足】保持する asset ハンドルの上限数。
const MAX_ASSETS = 32;

export class HandleRegistry {
  // 【補足】session_N → バックエンド実体。
  private readonly sessions = new Map<string, BackendHandle>();
  // 【補足】逆引き: "アダプター名:バックエンドのセッション ID" → session_N。同じセッションに同じハンドルを返すため。
  private readonly sessionsByBackendId = new Map<string, string>();
  /** Sessions whose backend reported closure — handles no longer resolve. （バックエンドが終了を報告したセッション。このハンドルはもう解決されない） */
  private readonly closedSessions = new Set<string>();
  // 【補足】job_N → ジョブ記録。bindJoinedJob() の統合後は、複数のハンドル（別名）が同じ記録を指すことがある。
  private readonly jobs = new Map<string, JobRecord>();
  /**
   * Keyed by `${backend.adaptor}:${jobRef}` — jobRefs are adaptor-local
   * (qwen serve mints prompt UUIDs, an ACP adaptor counts turn-1, turn-2),
   * so the owning adaptor scopes the key or two backends collide.
   *
   * 日本語
   * キーは `${backend.adaptor}:${jobRef}`。jobRef はアダプターごとのローカルな値
   * （qwen serve はプロンプトの UUID を発行し、ACP アダプターは turn-1, turn-2 と数える）なので、
   * 所有するアダプター名でキーを区切らないと、2 つのバックエンドの値が衝突する。
   */
  private readonly jobsByRef = new Map<string, string>();
  private readonly assets = new Map<string, AssetRecord>();
  private sessionSeq = 0;
  private jobSeq = 0;
  private assetSeq = 0;

  /** Register (or return the existing handle for) a backend session. （バックエンドのセッションを登録する。登録済みなら既存のハンドルを返す） */
  session(backend: BackendHandle): string {
    const key = `${backend.adaptor}:${backend.id}`;
    const existing = this.sessionsByBackendId.get(key);
    if (existing) return existing;
    const handle = `session_${++this.sessionSeq}`;
    this.sessions.set(handle, backend);
    this.sessionsByBackendId.set(key, handle);
    return handle;
  }

  // 【補足】モデルが渡したハンドル文字列を実体に解決する。前後の空白は除去（音声由来の揺れ対策）。
  // 終了済みセッションや未知のハンドルは undefined。
  resolveSession(handle: string): BackendHandle | undefined {
    const key = handle.trim();
    if (this.closedSessions.has(key)) return undefined;
    return this.sessions.get(key);
  }

  /** Mark a session closed: its handle stops resolving from now on. （セッションを終了済みにする。以後このハンドルは解決されない） */
  closeSession(handle: string): void {
    const normalized = handle.trim();
    this.closedSessions.add(normalized);
    // Clear the reverse mapping so a respawned agent reusing the same
    // backend session id gets a fresh handle, not the poisoned closed one.
    // 逆引きを消しておく。再起動したエージェントが同じバックエンドのセッション ID を再利用しても、
    // 使えなくなった古いハンドルではなく新しいハンドルが割り当てられるようにするため。
    const backend = this.sessions.get(normalized);
    if (backend) {
      this.sessionsByBackendId.delete(`${backend.adaptor}:${backend.id}`);
    }
  }

  /**
   * Register a new job. Idempotent by (backend, jobRef): a jobRef already
   * registered for that backend means the backend attributed the prompt to
   * that existing turn (e.g. a steer that joined it), so the existing record
   * is returned instead of minting a second job that would orphan the first
   * in 'running'.
   *
   * 日本語
   * 新しいジョブを登録する。(バックエンド, jobRef) の組で冪等（idempotent）。その組が既に登録済みなら、
   * バックエンドがこのプロンプトを既存のターンに属するものとみなした（例: 実行中ターンへ合流した追加指示 steer）
   * ということなので、既存の記録を返す。2 つ目のジョブを作ると、1 つ目が 'running' のまま
   * 取り残され（孤立し）てしまうため。
   */
  createJob(fields: {
    sessionHandle: string;
    backend: BackendHandle;
    jobRef?: string;
    task: string;
  }): JobRecord {
    if (fields.jobRef !== undefined) {
      const existing = this.jobByRef(fields.backend, fields.jobRef);
      if (existing) return existing;
    }
    // 【補足】`...(cond ? { jobRef } : {})` は「jobRef があるときだけプロパティを付ける」書き方。
    // jobRef: undefined というキーを作らないため（exactOptionalPropertyTypes 等で区別される）。
    const record: JobRecord = {
      jobHandle: `job_${++this.jobSeq}`,
      sessionHandle: fields.sessionHandle,
      backend: fields.backend,
      ...(fields.jobRef !== undefined ? { jobRef: fields.jobRef } : {}),
      state: 'accepted',
      task: fields.task,
      createdAt: Date.now(),
    };
    this.jobs.set(record.jobHandle, record);
    if (record.jobRef !== undefined) {
      this.jobsByRef.set(
        `${fields.backend.adaptor}:${record.jobRef}`,
        record.jobHandle,
      );
    }
    return record;
  }

  resolveJob(handle: string): JobRecord | undefined {
    return this.jobs.get(handle.trim());
  }

  /** Bind an exact join acknowledgement while preserving any promised alias. （合流の確認通知を正確に紐付ける。モデルに既に伝えたハンドル（別名）は使えるまま残す） */
  // 【補足】live-session.ts の bindJoinedTask() から呼ばれる。handoff 直後は jobRef 不明のまま job_N を作ることがあり、
  // 後からバックエンドが「このメッセージは jobRef のターンに合流した」と通知してくる。処理:
  // 1. ジョブが存在し、同じバックエンドで、jobRef が未設定か一致していることを確認（違えば undefined）。
  // 2. その jobRef に別のジョブが既に紐付いていれば、同じセッション・未終了であることを確認したうえで、
  //    このジョブを指していた全ハンドルを既存ジョブへ付け替えて既存ジョブを返す（モデルが知る job_N は生きたまま）。
  // 3. そうでなければ、このジョブに jobRef を設定して逆引きへ登録する。
  bindJoinedJob(
    handle: string,
    backend: BackendHandle,
    jobRef: string,
  ): JobRecord | undefined {
    const job = this.resolveJob(handle);
    if (
      !job ||
      !jobRef ||
      job.backend.adaptor !== backend.adaptor ||
      job.backend.id !== backend.id ||
      (job.jobRef !== undefined && job.jobRef !== jobRef)
    )
      return undefined;
    const existing = this.jobByRef(backend, jobRef);
    if (existing && existing !== job) {
      if (
        existing.sessionHandle !== job.sessionHandle ||
        existing.backend.id !== backend.id ||
        !['accepted', 'running', 'interrupted'].includes(job.state)
      )
        return undefined;
      for (const [alias, candidate] of this.jobs)
        if (candidate === job) this.jobs.set(alias, existing);
      return existing;
    }
    job.jobRef = jobRef;
    this.jobsByRef.set(`${backend.adaptor}:${jobRef}`, job.jobHandle);
    return job;
  }

  /** Find the job a backend event's jobRef (on its backend) belongs to. （バックエンドのイベントが持つ jobRef から、それが属するジョブを探す） */
  jobByRef(backend: BackendHandle, jobRef: string): JobRecord | undefined {
    const handle = this.jobsByRef.get(`${backend.adaptor}:${jobRef}`);
    return handle ? this.jobs.get(handle) : undefined;
  }

  /**
   * Reconcile a session's non-terminal jobs against reality: the backend
   * reports idle, so any 'accepted'/'running' record left over from a
   * terminal event lost on transport interruption becomes 'interrupted'. Gated on
   * the caller's isBusy check so a genuinely busy backend is never
   * touched.
   *
   * 日本語
   * セッションの未終了ジョブを実際の状態と突き合わせる。バックエンドが idle（待機中）と報告しているのに
   * 'accepted'/'running' のまま残っている記録は、通信の中断で終了イベントを取りこぼしたものなので
   * 'interrupted'（中断）にする。呼び出し側が isBusy で確認してから呼ぶ前提なので、
   * 本当に処理中のバックエンドに手を付けることはない。戻り値は今回 interrupted にしたジョブの一覧。
   */
  reconcileIdleSession(sessionHandle: string): JobRecord[] {
    const interrupted: JobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (job.sessionHandle !== sessionHandle) continue;
      if (job.state === 'done' || job.state === 'failed') continue;
      if (job.state === 'cancelled') continue;
      if (job.state === 'interrupted') continue;
      job.state = 'interrupted';
      interrupted.push(job);
    }
    return interrupted;
  }

  /** The most recent non-terminal job for a session, if any. （セッションの未終了ジョブのうち最も新しいもの。無ければ undefined） */
  activeJobForSession(sessionHandle: string): JobRecord | undefined {
    let candidate: JobRecord | undefined;
    for (const job of this.jobs.values()) {
      if (job.sessionHandle !== sessionHandle) continue;
      if (job.state === 'done' || job.state === 'failed') continue;
      if (job.state === 'cancelled') continue;
      if (job.state === 'interrupted') continue;
      if (!candidate || job.createdAt > candidate.createdAt) candidate = job;
    }
    return candidate;
  }

  registerAsset(fields: { path: string; mimeType: string }): AssetRecord {
    const record: AssetRecord = {
      assetHandle: `asset_${++this.assetSeq}`,
      path: fields.path,
      mimeType: fields.mimeType,
      createdAt: Date.now(),
    };
    this.assets.set(record.assetHandle, record);
    // Bounded: assets reference temp files with short TTLs; keep the newest.
    // 件数に上限を設ける。asset は寿命（TTL）の短い一時ファイルを指すので、新しいものだけ残せばよい。
    // 【補足】JS の Map は挿入順を保つので、keys() の先頭が最も古いエントリになる（Java の LinkedHashMap と同様）。
    while (this.assets.size > MAX_ASSETS) {
      const oldest = this.assets.keys().next().value;
      if (oldest === undefined) break;
      this.assets.delete(oldest);
    }
    return record;
  }

  resolveAsset(handle: string): AssetRecord | undefined {
    return this.assets.get(handle.trim());
  }
}
