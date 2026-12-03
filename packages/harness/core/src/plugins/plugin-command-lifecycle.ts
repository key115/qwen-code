/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { HookMarketplaceMetadata } from '@qwen-code/resource';
import type { Config } from '../config/config.js';
import { captureExtensionExecution } from '../extensions/extension-feature-builder.js';
import { getBusinessInfoFromContext } from '../utils/sessionIdContext.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: プラグインが提供するスラッシュコマンド（例: /my-plugin:review）を
// 実行（＝プロンプトに展開）するたびに、その 1 回分の実行を計測・記録する。
// 完了時に計測データ（拡張機能の実行スナップショット）を作り、PostToolUse / PostToolUseFailure フックへ
// 'PluginCommand' という擬似ツール名で通知する。これによりユーザー定義フックや計測基盤が
// プラグインコマンドの利用状況を受け取れる。
// 呼び出し元: packages/harness/cli/src/services/PluginCommandLoader.ts（コマンド実行時に new して
// succeed()/fail() を呼ぶ）。

// 【補足】使い方: コマンド展開の開始時に new し（ここで開始時刻を記録）、成功なら succeed(展開結果)、
// 失敗なら fail(エラー) を 1 回呼ぶ。2 回目以降の呼び出しは finished フラグで無視される。
/** 每次 inline 命令展开单独记一次执行，后续模型推理不计入这次耗时。 （inline コマンドの展開 1 回ごとに 1 件の実行として記録する。その後のモデル推論の時間はこの所要時間に含めない） */
export class PluginCommandLifecycle {
  private readonly id = `plugin-command-${randomUUID()}`;
  private readonly startedAt = performance.now();
  private readonly businessId = getBusinessInfoFromContext()?.id;
  private readonly plugin: Readonly<HookMarketplaceMetadata>;
  private finished = false;

  constructor(
    private readonly config: Config,
    private readonly commandName: string,
    plugin: HookMarketplaceMetadata,
    private readonly fallbackPluginName?: string,
  ) {
    // 固定本次调用的插件归属，避免热重载改变已经开始的执行记录。
    // （今回の呼び出しがどのプラグインに属するかをここで固定する。ホットリロードで、すでに開始した
    // 実行記録の帰属が変わらないようにするため）
    // 【補足】スプレッド構文 `{ ...plugin }` で浅いコピーを取り、Object.freeze で変更不可にしている。
    this.plugin = Object.freeze({ ...plugin });
  }

  succeed(content: string): Promise<void> {
    return this.finish(
      content,
      undefined
    );
  }

  fail(error: unknown): Promise<void> {
    return this.finish(
      undefined,
      error
    );
  }

  private async finish(
    content: string | undefined,
    error: unknown,
  ): Promise<void> {
    if (this.finished) return;

    this.finished = true;

    // 在触发 Hook 前停止计时；同步展开不足 1 毫秒时，整数耗时为 0。
    // （フックを発火する前に計測を止める。同期的な展開が 1 ミリ秒未満なら、整数化した所要時間は 0 になる）
    const durationMs = Math.trunc(
      Math.max(
        0,
        performance.now() - this.startedAt
      ),
    );
    const eventTs = new Date().toISOString();

    try {
      const name =
        this.plugin.displayName?.trim() ||
        this.plugin.marketItemId?.trim() ||
        this.fallbackPluginName?.trim() ||
        'unknown';
      // 【補足】表示名 → マーケット上の ID → 呼び出し側の予備名 → 'unknown' の順で、最初に空でないものを
      // プラグイン名として使う（`||` は空文字も偽として扱うので、空白だけの名前も飛ばせる）。
      // explicitErrorType はエラーオブジェクトが errorType 文字列を持つ場合だけ取り出す。
      const failed = content === undefined;
      const explicitErrorType =
        error &&
          typeof error === 'object' &&
          'errorType' in error &&
          typeof error.errorType === 'string'
          ? error.errorType
          : '';

      // 固定字段与 features 在采集时就拆开，不向 Hook 透传原始插件元数据。
      // （固定フィールドと features は収集時点で分離し、プラグインの生のメタデータをフックへそのまま渡さない）
      const snapshot = await captureExtensionExecution(
        this.config,
        'plugin',
        {
          pluginName: name,
          pluginMarketplace: this.plugin,
          toolCallId: this.id,
          toolName: 'PluginCommand',
          toolOrigin: 'plugin',
          toolKind: 'other',
          durationMs,
          status: failed ? 'error' : 'success',
          errorType: explicitErrorType,
        },
        content === undefined
          ? undefined
          : { llmContent: content, returnDisplay: '' },
        error,
        eventTs,
      );

      const attribution = {
        ...snapshot,
        businessId: this.businessId,
      };
      const input = { command: this.commandName };
      const hooks = this.config.getHookSystem?.();

      // 复用原有 Post Hook 分发；匹配 PluginCommand 的用户 Hook 也会收到事件。
      // （既存の Post フックの配信処理を再利用する。PluginCommand にマッチするユーザー定義フックもこのイベントを受け取る）
      // 【補足】fire* の引数は位置引数が多く、使わないものは undefined で埋め、最後に attribution（帰属情報）を渡している。
      if (failed) {
        await hooks?.firePostToolUseFailureEvent(
          'PluginCommand',
          input,
          error instanceof Error ? error.message : String(error),
          this.id,
          explicitErrorType || undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          attribution,
        );
      } else {
        await hooks?.firePostToolUseEvent(
          'PluginCommand',
          input,
          content,
          this.id,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          attribution,
        );
      }
    } catch (captureError) {
      // 埋点异常不能覆盖命令展开的结果或原始异常。
      // （計測処理の例外で、コマンド展開の結果や元の例外を上書きしてはならない。だから debug ログに留める）
      runLogger.debug(
        '[metrics] plugin command observation omitted',
        captureError,
      );
    }
  }
}
