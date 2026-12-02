/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import { validateAuthMethod } from './config/auth.js';
import { type LoadedSettings } from './config/settings.js';
import { JsonOutputAdapter } from './nonInteractive/io/JsonOutputAdapter.js';
import { StreamJsonOutputAdapter } from './nonInteractive/io/StreamJsonOutputAdapter.js';
import { runExitCleanup } from './utils/cleanup.js';
import { writeStderrLine } from './utils/stdioHelpers.js';

// 【補足】このファイルの役割: 非対話モード（`qwen -p "..."` やパイプ入力など）で実行する前に、
// 認証方式が選択済み・ポリシーに適合・必要な認証情報が揃っているかを検証し、認証を確立（refreshAuth）する。
// 主な呼び出し元: packages/cli/src/llm.tsx（非対話モードの起動処理）。
// 処理の流れ:
// 1. 設定・環境変数・CLI 引数を解決済みの Config から現在の認証方式（authType）を得る。未選択ならエラー
// 2. 設定 security.auth.enforcedType（組織などで強制された認証方式）と異なればエラー
// 3. 外部認証（useExternalAuth）でなければ validateAuthMethod() で必要な API キー等の有無を確認
// 4. refreshAuth() で実際に認証クライアントを初期化し、Config を返す
// 失敗時はプロセスを終了する（戻らない）。JSON / ストリーム JSON 出力モードでは機械可読なエラー結果を出力してから、
// テキストモードでは stderr にメッセージを出してから、いずれも終了コード 1 で終了する。
export async function validateNonInteractiveAuth(
  useExternalAuth: boolean | undefined,
  nonInteractiveConfig: Config,
  settings: LoadedSettings,
): Promise<Config> {
  try {
    // Get the actual authType from config which has already resolved CLI args, env vars, and settings
    // CLI 引数・環境変数・設定をすでに解決済みの config から、実際の authType を取得する。
    const authType = nonInteractiveConfig
      .getModelsConfig()
      .getCurrentAuthType();
    if (!authType) {
      throw new Error(
        'No auth type is selected. Please configure an auth type (e.g. via settings or `--auth-type`) before running in non-interactive mode.',
      );
    }
    // 【補足】NonNullable<T> は T から null/undefined を除いた型。上の if で undefined でないことは確定しているが、
    // 明示的な型注釈付き変数に入れ直して以降の処理で非 null を保証している。
    const resolvedAuthType: NonNullable<typeof authType> = authType;

    const enforcedType = settings.merged.security?.auth?.enforcedType;
    if (enforcedType && enforcedType !== resolvedAuthType) {
      const message = `The configured auth type is ${enforcedType}, but the current auth type is ${resolvedAuthType}. Please re-authenticate with the correct type.`;
      throw new Error(message);
    }

    if (!useExternalAuth) {
      const err = validateAuthMethod(resolvedAuthType, nonInteractiveConfig);
      if (err != null) {
        throw new Error(err);
      }
    }

    await nonInteractiveConfig.refreshAuth(resolvedAuthType);
    return nonInteractiveConfig;
  } catch (error) {
    const outputFormat = nonInteractiveConfig.getOutputFormat();

    // In JSON and STREAM_JSON modes, emit error result and exit
    // JSON と STREAM_JSON モードでは、エラー結果を出力して終了する。
    // 【補足】呼び出し側のプログラムが出力をパースできるよう、通常の実行結果と同じ形式（isError: true）で返す。
    // process.exit の前に runExitCleanup() で登録済みの後片付け（一時ファイル削除など）を実行する。
    if (
      outputFormat === OutputFormat.JSON ||
      outputFormat === OutputFormat.STREAM_JSON
    ) {
      let adapter;
      if (outputFormat === OutputFormat.JSON) {
        adapter = new JsonOutputAdapter(nonInteractiveConfig);
      } else {
        adapter = new StreamJsonOutputAdapter(
          nonInteractiveConfig,
          nonInteractiveConfig.getIncludePartialMessages(),
        );
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      adapter.emitResult({
        isError: true,
        errorMessage,
        durationMs: 0,
        apiDurationMs: 0,
        numTurns: 0,
        usage: undefined,
      });
      await runExitCleanup();
      process.exit(1);
    }

    // For other modes (text), use existing error handling
    // それ以外（テキスト）モードでは、従来どおりのエラー処理を行う。
    writeStderrLine(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
