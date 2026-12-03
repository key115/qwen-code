/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The set of backends a live call can drive. One of them is the default
 * (what a bare session_create/handoff resolves to); the rest are named
 * targets the voice model selects via session_create's `backend` arg.
 *
 * Preflight policy: the DEFAULT backend's failure aborts daemon start
 * before the discovery file is claimed (the product cannot run without
 * it). Secondary backends are best-effort — a failure marks them
 * unavailable with the last error; the daemon still starts, session_list
 * omits them, and session_create naming them returns the stored error.
 *
 * 日本語
 * ライブ通話（音声セッション）が操作できるバックエンドの集合。そのうち 1 つが既定
 * （引数なしの session_create / handoff が解決される先）で、残りは音声モデルが
 * session_create の `backend` 引数で選ぶ名前付きの対象である。
 *
 * 事前確認（preflight）の方針: 既定バックエンドの失敗は、ディスカバリファイル
 * （~/.qwen/live/daemon.json）を取得する前にデーモンの起動を中止させる（それが無いと製品が動かないため）。
 * 副バックエンドはベストエフォートで、失敗したら最後のエラーとともに unavailable と記録される。
 * デーモンは起動を続け、session_list はそれらを省き、それらを指定した session_create は保存済みのエラーを返す。
 * 【補足】このファイルの役割: 複数の BackendAdaptor（qwen-code-adaptor.ts / acp-adaptor.ts）を名前で束ねる
 * レジストリ。packages/qwen-live/src/daemon.ts の LiveDaemon コンストラクタで生成され、start() で preflight() が
 * 呼ばれる（停止時は daemon.ts が all() で各アダプターの close() を個別に呼ぶ）。orchestrator/live-session.ts や
 * permissions/permission-broker.ts は
 * adaptorFor() でハンドルから担当アダプターを引く。
 */

import type { BackendAdaptor, BackendHandle } from './types.js';

// 【補足】登録済みバックエンド 1 件。status / lastError だけは preflight() の結果で書き換わる（readonly でない）。
export interface RegisteredBackend {
  readonly adaptor: BackendAdaptor;
  readonly isDefault: boolean;
  status: 'ready' | 'unavailable';
  lastError?: string;
}

// 【補足】ログ出力用のコールバック型（daemon.ts では logger.warn を渡す）。
export type RegistryLog = (message: string) => void;

export class BackendRegistry {
  private readonly entries: RegisteredBackend[];
  private readonly byName: Map<string, RegisteredBackend>;

  // 【補足】entries の順序を保持し、名前引き用の Map も作る。'ready' as const は、型を string ではなく
  // リテラル型 'ready' として推論させるための TypeScript の書き方（ユニオン型 status に代入するため）。
  constructor(
    entries: ReadonlyArray<{ adaptor: BackendAdaptor; isDefault: boolean }>,
  ) {
    if (entries.length === 0) {
      throw new Error('at least one backend must be configured');
    }
    this.entries = entries.map((entry) => ({
      adaptor: entry.adaptor,
      isDefault: entry.isDefault,
      status: 'ready' as const,
    }));
    this.byName = new Map(
      this.entries.map((entry) => [entry.adaptor.name, entry]),
    );
  }

  get defaultAdaptor(): BackendAdaptor {
    const entry = this.entries.find((candidate) => candidate.isDefault);
    if (!entry) {
      // Constructor enforces exactly one default; unreachable.
      // コンストラクタが既定がちょうど 1 つであることを保証しているので、ここには到達しない。
      // 【注意: 実装との差異】このコンストラクタ自体は entries が空でないことしか検査していない。
      // 既定がちょうど 1 つであることは packages/qwen-live/src/config.ts のバックエンド設定検証で保証されている。
      throw new Error('no default backend configured');
    }
    return entry.adaptor;
  }

  get defaultName(): string {
    return this.defaultAdaptor.name;
  }

  names(): string[] {
    return this.entries.map((entry) => entry.adaptor.name);
  }

  /** All registered backends, default first. （登録済みの全バックエンド。既定が先頭） */
  // 【注意: 実装との差異】この関数自体は並べ替えをせず、コンストラクタに渡された順序のまま返す。
  // 「既定が先頭」は呼び出し側（設定の並び順）に依存する。
  all(): readonly RegisteredBackend[] {
    return this.entries;
  }

  byAdaptorName(name: string): RegisteredBackend | undefined {
    return this.byName.get(name);
  }

  /**
   * The adaptor that owns a backend handle. Handles are minted only by
   * registered adaptors, so an unknown name is an invariant violation —
   * throw rather than guess.
   *
   * 日本語
   * バックエンドのハンドルを所有するアダプターを返す。ハンドルは登録済みアダプターだけが
   * 発行するので、未知の名前は不変条件（invariant）違反である。推測せずに例外を投げる。
   */
  adaptorFor(handle: BackendHandle): BackendAdaptor {
    const entry = this.byName.get(handle.adaptor);
    if (!entry) {
      throw new Error(
        `unknown backend '${handle.adaptor}' (configured: ${this.names().join(', ')})`,
      );
    }
    return entry.adaptor;
  }

  async preflight(log: RegistryLog): Promise<void> {
    // Default first, and its failure aborts startup.
    // 既定バックエンドを最初に確認し、その失敗は起動を中止させる（例外がそのまま伝播する）。
    // 【補足】副バックエンドは Promise.allSettled で並列に確認し、個々の失敗は status に記録するだけにする。
    await this.defaultAdaptor.preflight();
    const secondaries = this.entries.filter((entry) => !entry.isDefault);
    await Promise.allSettled(
      secondaries.map(async (entry) => {
        try {
          await entry.adaptor.preflight();
        } catch (error) {
          entry.status = 'unavailable';
          entry.lastError =
            error instanceof Error ? error.message : String(error);
          log(
            `backend '${entry.adaptor.name}' unavailable: ${entry.lastError}`,
          );
        }
      }),
    );
  }

  // 【補足】全アダプターを並列に close する（現状 packages/qwen-live/src 内に呼び出し元は見当たらない）。1 つの失敗が他の後始末を妨げないよう allSettled を使い、失敗はログのみ。
  async closeAll(log: RegistryLog): Promise<void> {
    await Promise.allSettled(
      this.entries.map(async (entry) => {
        try {
          await entry.adaptor.close();
        } catch (error) {
          log(
            `closing backend '${entry.adaptor.name}' failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }),
    );
  }
}
