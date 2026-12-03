/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Startup mode determination - pure function.
 * Consolidates the scattered mode detection from the TUI entry module into one place.
 */
// 起動モードを判定する純粋関数。
// TUI のエントリーモジュール内に散らばっていたモード判定を一か所にまとめる。

import { isHeadlessMode } from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';

// 【補足】このファイルの役割: 解析済み CLI 引数から「どの起動経路を使うか」と、
// 共有ランタイム/マルチセッションホストかどうかを判定する純粋関数群。
// 主な呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts
// （determineStartupMode / usesSharedRuntime / isMultiSessionHost）、
// packages/harness/cli/src/startup/startupWorkspace.ts、packages/harness/cli/src/config/config.ts。

// 【補足】kind フィールドで区別する判別可能ユニオン（discriminated union）。
export type StartupMode =
  | { kind: 'acp' }
  | { kind: 'daemon' }
  | { kind: 'headless' }
  | { kind: 'interactive' };

/** 常驻 Host 不在进程启动时绑定会话项目。 */
// （上の中国語コメントの訳）常駐ホストは、プロセス起動時にはセッションのプロジェクトに
// 結び付かない。
// 【補足】--sdk か --acp で起動された場合は、1 プロセスで複数セッションを扱う常駐ホスト。
// `Pick<CliArgs, 'sdk' | 'acp'>` は CliArgs から必要なプロパティだけを抜き出した型で、
// 呼び出し側は CliArgs 全体でなくその 2 つを持つオブジェクトを渡せばよい。
// `!!` は値を boolean に変換する慣用句。
export function isMultiSessionHost(
  argv: Pick<CliArgs, 'sdk' | 'acp'>,
): boolean {
  return !!(argv.sdk || argv.acp);
}

/**
 * 是否借用应用级共享运行期（插件与用户资源）。bare 与非交互短操作不借用；
 * 根入口的资源等待、scope 选择与 loadCliConfig 的插件接线共用这一判据。
 *
 * 日本語
 * アプリケーション全体で共有するランタイム（プラグインとユーザーリソース）を借りるか
 * どうか。bare と非対話の短い操作は借りない。ルートエントリーでのリソース待ち、
 * スコープ（scope）の選択、loadCliConfig でのプラグイン接続は、この同じ判定基準を使う。
 * 【補足】false になるのは (a) --bare 指定時、または (b) --acp/--sdk なしで
 * --list-extensions / --list-sessions / --list-models / --delete-session のような
 * 一覧・削除だけの短命コマンドの時。
 */
export function usesSharedRuntime(
  argv: Pick<
    CliArgs,
    | 'bare'
    | 'acp'
    | 'sdk'
    | 'listExtensions'
    | 'listSessions'
    | 'listModels'
    | 'deleteSession'
  >,
): boolean {
  return (
    !argv.bare &&
    !(
      !argv.acp &&
      !argv.sdk &&
      (argv.listExtensions ||
        argv.listSessions ||
        argv.listModels ||
        argv.deleteSession !== undefined)
    )
  );
}

/**
 * Determine the startup mode from parsed arguments and the SDK entrypoint environment.
 *
 * Priority order:
 * 1. daemon - product-supplied daemon flag (the commercial SDK entry uses --sdk)
 * 2. acp - --acp
 * 3. sdk - Agent SDK entrypoint env present + --print + stream-json I/O
 * 4. headless - explicit non-interactive flags without SDK entrypoint
 * 5. interactive - default REPL/TUI
 */
// 解析済みの引数と SDK のエントリーポイントの環境変数から起動モードを決める。
// 優先順位。
// 1. daemon は製品が提供するデーモンフラグで選ぶ（商用 SDK のエントリーでは --sdk）。
// 2. acp は --acp で選ぶ。
// 3. sdk は Agent SDK 用のエントリーポイント環境変数、--print、stream-json の入出力がそろっている場合。
// 4. headless は SDK 用エントリーポイントを使わず、非対話フラグを明示した場合。
// 5. interactive は既定の REPL/TUI。
// 【注意: 実装との差異】上記 3 の「sdk」モードは StartupMode 型にも実装にも存在しない。
// 実装では --sdk は 1 の daemon になり、残りは acp → headless → interactive の順に判定する
// （コード内のコメントも 3 → 5 と番号が飛んでいる）。
export function determineStartupMode(argv: CliArgs): StartupMode {
  // 1. Product daemon (the commercial SDK entry supplies --sdk).
  // 1. 製品のデーモン（商用 SDK のエントリーでは --sdk を指定する）。
  if (argv.sdk) {
    return { kind: 'daemon' };
  }

  // 2. ACP mode
  // 2. ACP モード。
  if (argv.acp) {
    return { kind: 'acp' };
  }

  // 3. Headless. Keep route selection aligned with Config's interactive
  // setting, including CI and stdin/stdout TTY detection.
  // 3. ヘッドレス。CI や標準入出力の TTY 判定も含め、
  // 経路の選択を Config の対話設定と一致させる。
  if (
    isHeadlessMode({
      prompt: argv.prompt,
      inputFormat: argv.inputFormat,
      print: argv.print,
    })
  ) {
    return { kind: 'headless' };
  }

  // 5. Interactive (default)
  // 5. 対話モード（既定）。
  return { kind: 'interactive' };
}
