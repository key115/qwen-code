/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンの Conversations ランタイムが起動した ACP 子プロセスであることを
// 子プロセスに伝えるための、内部専用の環境変数名とその有効値（'1'）を定義する。
// 値は依存の少ない定数だけにして、高速起動パスから安全に import できるようにしている。

/**
 * Private provenance marker for ACP children hosted by the daemon's
 * Conversations runtime.
 *
 * The marker forces the session writer lease for every writer that runtime
 * hosts, independent of the experimental user setting. It is enable-only,
 * captured and deleted by the CLI entry point before any environment-file
 * load, excluded from project `.env` files, and never a user-facing setting.
 *
 * Kept in its own leaf module — and exported through a package subpath — so
 * serve fast-path modules can read the constant without pulling the core
 * barrel into their static import closure.
 *
 * 日本語
 * デーモン（daemon）の Conversations ランタイムがホストする ACP 子プロセスであることを示す、
 * 内部専用の出自マーカー（provenance marker）。
 *
 * このマーカーがあると、実験的なユーザー設定に関係なく、そのランタイムがホストするすべての
 * 書き込み主体（writer）に対してセッション書き込みリース（session writer lease）を強制する。
 * 有効化専用（無効化には使わない）で、CLI のエントリポイントが環境ファイルを読み込む前に
 * 値を取り込んでから環境変数から削除する。プロジェクトの `.env` ファイルからは読み込まれず、
 * ユーザー向けの設定項目では決してない。
 *
 * 独立した末端モジュール（leaf module）に置き、パッケージのサブパス export 経由で公開している。
 * これにより serve の高速パス（fast-path）モジュールが、core のバレル（barrel: index.ts の一括 export）を
 * 静的 import の依存関係に引き込まずにこの定数を読める。
 *
 * 【補足】主な利用箇所: packages/cli/src/serve/run-qwen-serve.ts（子プロセス起動時に設定）、
 * packages/cli/src/llm.tsx（起動時に読み取り・削除）、packages/acp-bridge/src/session-control-plane.ts、
 * packages/cli/src/config/shared-env-keys.ts。
 */
export const PRIVATE_CONVERSATIONS_RUNTIME_ENV =
  'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME';
export const PRIVATE_CONVERSATIONS_RUNTIME_ENABLE = '1';
