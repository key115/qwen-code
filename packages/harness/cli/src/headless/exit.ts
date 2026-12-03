/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ExitCodes, sessionLogger } from '@qwen-code/core';
import { gracefulExit } from '../utils/cleanup.js';

// 【補足】このファイルの役割: headless（非対話 `-p` / stream-json）実行の終了処理をまとめる。
//   - resetHeadlessExitCode(): 実行開始時に process.exitCode を未設定へ戻す。
//   - HeadlessStartupAbort: 起動段階の失敗を「結果フレームは出力済み」として run() に伝える専用例外。
//   - exitHeadlessMode(): 確定した process.exitCode でセッションログに終了理由を残し、後片付け付きで終了する。
// 主な呼び出し元は headlessSession.ts の HeadlessSession.run()。製品側は headless.ts 経由で
// HeadlessStartupAbort を受け取り、独自の認証失敗などで投げる。

// 【補足】process.exitCode は「イベントループが空になって自然終了するとき」に使われる終了コード。
// 同一プロセス内で前回の値が残っていると誤った終了コードになるため、run() の冒頭で必ず消す。
export function resetHeadlessExitCode(): void {
  process.exitCode = undefined;
}

/**
 * 启动阶段已确定失败、且失败结果已经按输出格式写出后抛出：`run()` 不再进入
 * 正常输入/轮次流程，只做会话收尾并按已写入的 `process.exitCode` 退出。
 *
 * 用于「配置/认证阶段无法继续，但 headless 消费者仍应拿到 result 帧」的错误，
 * 例如非法 `-m`：不能再让它以空 stdout + 42 结束。
 *
 * 日本語
 * 起動段階で失敗が確定し、かつその失敗結果を出力形式に沿って書き出し終えた後に投げる。
 * これを受けた `run()` は通常の入力処理・ターン処理には進まず、セッションの後始末だけを行い、
 * すでに設定済みの `process.exitCode` で終了する。
 *
 * 「設定・認証の段階で先に進めないが、headless の利用側には result フレームを渡すべき」
 * エラーに使う。例えば不正な `-m`（モデル指定）の場合、stdout が空のまま終了コード 42 で
 * 終わらせてはならない。
 *
 * 【補足】failure には元のエラーを入れる。HeadlessSession.run() の catch で
 * `instanceof HeadlessStartupAbort` を判定し、renderStartupFailure(error.failure) で
 * text / json / stream-json いずれの形式でも result フレームと終了コード 1 を出す。
 * `readonly failure` はコンストラクター引数プロパティ（parameter property）で、
 * Java ならフィールド宣言＋代入を 1 行で書いたものに相当する。
 */
export class HeadlessStartupAbort extends Error {
  constructor(readonly failure: unknown) {
    super('headless startup aborted');
    this.name = 'HeadlessStartupAbort';
  }
}

// 【補足】headless 実行の最終出口。戻り値型 Promise<never> は「この Promise は正常に解決されない
// （プロセスが終了する）」ことを表す。process.exitCode が数値ならそれを、未設定なら SUCCESS(0) を採用し、
// sessionLogger に終了理由を記録してから gracefulExit()（utils/cleanup.ts、タイムアウト付き後片付け）で終了する。
// source の 'gemini.' 接頭辞は Gemini CLI 由来の名残【推測】。
export async function exitHeadlessMode(): Promise<never> {
  const exitCode =
    typeof process.exitCode === 'number' ? process.exitCode : ExitCodes.SUCCESS;
  sessionLogger.setExitContext({
    reason: exitCode === ExitCodes.SUCCESS ? 'success' : 'fatal_error',
    exit_code: exitCode,
    message:
      exitCode === ExitCodes.SUCCESS
        ? 'Headless session completed successfully'
        : 'Headless session exited with error',
    source: 'gemini.exitHeadlessMode',
  });
  return gracefulExit(exitCode, {
    exitReason: exitCode === ExitCodes.SUCCESS ? 'natural_end' : 'error',
  });
}
