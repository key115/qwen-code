/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターンごとの「スキルスナップショット」のリース（lease、貸し出し権）を管理する。
// 親（managed parent / ブリッジ側）は、プロンプト送信前に拡張メソッド経由で prepare（予約）し、
// その後のプロンプト実行で claim（取得）→ 実行終了で settle（決着）→ collect（回収・破棄）という流れになる。
// - 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（TurnSkillLeases のインスタンスを 1 つ保持）。
//   prepare / releaseQueued はスキル予約用の拡張メソッド、claim / settle はプロンプト実行、
//   collect(sessionId, true) はセッション終了時に呼ばれる。
// - スナップショット（TurnSkillSnapshotLease）は core 側で作られ、ターン中に参照するスキルファイル群を
//   固定する。dispose() でファイルなどの資源を解放する。
// 状態遷移: preparing → queued → running → settled →（回収で削除）
import type { TurnSkillSnapshotLease } from '@qwen-code/qwen-code-core';

// 【補足】1 件の予約。key は親が発行する UUID（エントリ Map のキー）。
// drained は「このターンが起動したバックグラウンド作業（シェル・ワークフロー・サブエージェント等）が
// すべて終わったか」を判定する関数で、true になるまでリースを破棄しない。
interface Reservation {
  sessionId: string;
  lease?: TurnSkillSnapshotLease;
  drained?: () => boolean;
  state: 'preparing' | 'queued' | 'running' | 'settled';
}

/** The child owns the files. A lost bridge response cannot dispose a running turn. （ファイルの所有者は子プロセス側。ブリッジの応答が失われても、実行中のターンのリースが破棄されることはない） */
export class TurnSkillLeases {
  // 【補足】entries: 予約キー → 予約。sweeps: セッション ID → 予定済みの回収タイマー（セッションごとに最大 1 つ）。
  private readonly entries = new Map<string, Reservation>();
  private readonly sweeps = new Map<string, ReturnType<typeof setTimeout>>();

  // 【補足】delay ミリ秒後に collect() を実行するよう予約する。既に予約済みなら何もしない。
  // 回収に失敗したら 5 秒後に再試行する。timer.unref() により、このタイマーだけが残っていても
  // Node.js プロセスの終了を妨げない。
  private scheduleCollection(sessionId: string, delay: number): void {
    if (this.sweeps.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.sweeps.delete(sessionId);
      void this.collect(sessionId).catch(() => {
        this.scheduleCollection(sessionId, 5_000);
      });
    }, delay);
    timer.unref();
    this.sweeps.set(sessionId, timer);
  }

  // 【補足】スナップショットを取得（capture）して予約し、スナップショットのダイジェスト（digest）を返す。
  // - 同じキーが既にある、または予約数が上限 128 件に達していればエラー（資源の使い過ぎ防止）。
  // - await 中に予約が取り消された（エントリが入れ替わった）場合は、取得したリースを即破棄してエラーにする。
  // - capture が失敗したら自分のエントリだけを削除して例外を伝播する。
  async prepare(
    sessionId: string,
    key: string,
    capture: () => Promise<TurnSkillSnapshotLease>,
  ): Promise<string> {
    if (this.entries.has(key) || this.entries.size >= 128) {
      throw new Error('Skill snapshot reservation unavailable');
    }
    const entry: Reservation = { sessionId, state: 'preparing' };
    this.entries.set(key, entry);
    try {
      const lease = await capture();
      if (this.entries.get(key) !== entry) {
        await lease.dispose();
        throw new Error('Skill snapshot reservation closed during preparation');
      }
      entry.lease = lease;
      entry.state = 'queued';
      return lease.snapshot.digest;
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }

  // 【補足】プロンプト実行開始時に予約済み（queued）のリースを取り出し、running 状態にする。
  // セッション ID が違う、状態が queued でない、リースが無い場合はエラー（他セッションの予約の横取り防止）。
  claim(sessionId: string, key: string): TurnSkillSnapshotLease {
    const entry = this.entries.get(key);
    if (
      entry?.sessionId !== sessionId ||
      entry.state !== 'queued' ||
      !entry.lease
    ) {
      throw new Error('Prepared skill snapshot unavailable for this prompt');
    }
    entry.state = 'running';
    return entry.lease;
  }

  // 【補足】まだ実行されていない予約を親の要求で解放する。running / settled のものは対象外
  // （実行中のターンのリースは、ブリッジ経由の解放要求では破棄させない）。
  // dispose に失敗したら settled としてエントリを戻し、5 秒後の回収で再試行する。
  async releaseQueued(sessionId: string, key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (
      entry?.sessionId !== sessionId ||
      entry.state === 'running' ||
      entry.state === 'settled'
    )
      return;
    this.entries.delete(key);
    if (entry.lease) {
      try {
        await entry.lease.dispose();
      } catch (error) {
        entry.state = 'settled';
        this.entries.set(key, entry);
        this.scheduleCollection(sessionId, 5_000);
        throw error;
      }
    }
  }

  // 【補足】プロンプト実行が終わったときに呼ぶ。状態を settled にし、drained 判定関数を記録して
  // すぐ（delay 0）回収を予約する。実際の破棄は drained() が true になってから行われる。
  settle(sessionId: string, key: string, drained?: () => boolean): void {
    const entry = this.entries.get(key);
    if (entry?.sessionId !== sessionId || entry.state !== 'running') return;
    entry.state = 'settled';
    entry.drained = drained;
    this.scheduleCollection(sessionId, 0);
  }

  // 【補足】指定セッションのリースを回収（破棄）する。
  // - closed=false（通常の回収）: settled のものだけが対象。
  // - closed=true（セッション終了時）: running 以外すべて（preparing / queued / settled）が対象。
  // settled で drained 判定がある場合、まだ作業が残っていれば 5 秒後に再試行して今回は残す。
  // dispose に失敗したものは settled としてエントリに戻し、再試行を予約したうえで、Promise.all で失敗を呼び出し元へ伝える。
  async collect(sessionId: string, closed = false): Promise<void> {
    const pendingSweep = this.sweeps.get(sessionId);
    if (pendingSweep) clearTimeout(pendingSweep);
    this.sweeps.delete(sessionId);
    const discarded: Array<Promise<void>> = [];
    for (const [key, entry] of this.entries) {
      if (
        entry.sessionId !== sessionId ||
        entry.state === 'running' ||
        (!closed && entry.state !== 'settled')
      )
        continue;
      if (entry.state === 'settled' && entry.drained) {
        // Capture the original Session object. Reopening the same public id
        // cannot clear a detached shell, workflow or subagent from its old turn.
        // 日本語: 元の Session オブジェクトを捕捉しておく（drained は元の Session を参照するクロージャ）。
        // 同じ公開 ID でセッションを開き直しても、古いターンから切り離されたシェル・ワークフロー・
        // サブエージェントが片付いたことにはならないため。
        let drained = false;
        try {
          drained = entry.drained();
        } catch {
          /* keep until verifiable */
          // 日本語: 検証できるようになるまで保持する（判定関数の例外は「未完了」とみなす）
        }
        if (!drained) {
          this.scheduleCollection(sessionId, 5_000);
          continue;
        }
      }
      this.entries.delete(key);
      if (entry.lease)
        discarded.push(
          entry.lease.dispose().catch((error) => {
            this.entries.set(key, { ...entry, state: 'settled' });
            this.scheduleCollection(sessionId, 5_000);
            throw error;
          }),
        );
    }
    await Promise.all(discarded);
  }
}
