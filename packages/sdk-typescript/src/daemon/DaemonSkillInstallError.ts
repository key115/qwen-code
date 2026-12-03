/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル（skill）アーカイブのインストール要求が失敗したときに
// DaemonClient.ts（installSkillArchive 系メソッド）が投げる例外。
// 元の例外（DaemonHttpError・ネットワークエラー・タイムアウトなど）を cause として包み、
// 加えて「試行 ID（attemptId）」を必ず保持する。
// 呼び出し元の web-shell（SkillInstallDialog.tsx）は、レスポンスを受け取れなかった場合でも
// この attemptId を使ってインストールの成否をデーモンに問い合わせ直せる（【推測】冪等な再試行・状態確認のため）。
import { DaemonHttpError } from './DaemonHttpError.js';

/** Retains the attempt ID even when the daemon's response was never received. （デーモンからのレスポンスを受け取れなかった場合でも試行 ID を保持する） */
export class DaemonSkillInstallError extends Error {
  readonly status: number | undefined;
  readonly body: unknown;

  constructor(
    // 【補足】`readonly attemptId: string` はコンストラクタ引数に修飾子を付けた
    // TypeScript の「パラメータプロパティ」。宣言と代入（this.attemptId = attemptId）を同時に行う。
    readonly attemptId: string,
    cause: unknown,
  ) {
    // 【補足】`{ cause }` は ES2022 の Error cause。元の例外を連鎖として残す（Java の
    // `new RuntimeException(msg, cause)` に相当）。
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'DaemonSkillInstallError';
    // 【補足】HTTP エラーだった場合だけ status/body を引き継ぐ。通信断などでは undefined のまま。
    this.status = cause instanceof DaemonHttpError ? cause.status : undefined;
    this.body = cause instanceof DaemonHttpError ? cause.body : undefined;
  }
}
