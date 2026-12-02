/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: exec ツール（コードモード）の定義。モデルが書いた JavaScript を隔離ランタイム
// （packages/core/src/code-mode/host-client.ts の executeCodeMode()、子プロセス上の QuickJS）で実行し、
// スクリプト内から登録済みツールを入れ子で呼び出せるようにする。
// 入れ子ツールの呼び出しは、スケジューラが AsyncLocalStorage に登録した ToolCallRuntimeContext
// （packages/core/src/code-mode/tool-call-runtime.ts）の dispatch 経由で実ツールに届く。
// ここではその dispatch をラップして、(1) update_goal の順序制御、(2) フックによるターン停止の伝播、
// (3) スキル読み込み状態の整合、(4) 画像等メディアの回収 を行う。登録元: packages/core/src/config/config.ts。

import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  executeCodeMode,
  CodeModeExecutionError,
  type CodeModeExecutionResult,
} from '../code-mode/host-client.js';
import {
  boundCodeModeOutput,
  EXEC_MAX_OUTPUT_CHARS,
} from '../code-mode/output.js';
import { ToolErrorType } from './tool-error.js';
import {
  CodeModeTurnTerminated,
  getToolCallRuntime,
  type ToolCallRuntimeContext,
} from '../code-mode/tool-call-runtime.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { ToolResult } from './tools.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';

interface ExecParams {
  source: string;
}

// 【補足】1 回分の exec 呼び出し。params.source が実行する JavaScript ソース。
class ExecInvocation extends BaseToolInvocation<ExecParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: ExecParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'Execute isolated JavaScript with access to registered tools. Use text(), image(), audio(), or generatedImage() to return output.';
  }

  // 【補足】実行の流れ:
  //  1. 監査付きツール呼び出しランタイム（runtime）を取得（無ければスケジューラ外からの呼び出しなのでエラー）
  //  2. スクリプトに公開するツールの束縛計画（binding plan）を作る（allowedToolNames で制限可能）
  //  3. dispatch をラップした contextRuntime を作り、executeCodeMode() でスクリプトを実行
  //  4. 出力を上限文字数に切り詰め、メディアやメタデータ（モデル変更・ターン終了等）を付けて ToolResult にする
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const runtime = getToolCallRuntime();
    if (!runtime) {
      throw new Error(
        'exec is unavailable outside the audited tool-call runtime.',
      );
    }
    const plan = this.config
      .getToolRegistry()
      .getCodeModeBindingPlan(
        runtime.allowedToolNames
          ? new Set(runtime.allowedToolNames)
          : undefined,
      );
    // 【補足】入れ子ツールの状態を集める変数群:
    //  - media: 入れ子ツールが返した画像等のパーツ（モデルに渡す）
    //  - metadata: modelOverride / terminateTurn / hookStopReason を親の結果に引き継ぐ
    //    （Pick<T, K> は型 T から指定キーだけを取り出すユーティリティ型）
    //  - skillAttempted / skillOutputs: スキルの読み込み結果がモデルに届いたかの追跡
    const media: Part[] = [];
    let retainedOmniMedia = false;
    const metadata: Pick<
      ToolResult,
      'modelOverride' | 'terminateTurn' | 'hookStopReason'
    > = {};
    const turnEnded = () =>
      metadata.terminateTurn === true || metadata.hookStopReason !== undefined;
    let skillAttempted = false;
    const skillOutputs: string[] = [];
    const sessionId = this.config.getSessionId();
    // 【補足】スキルツールの「読み込み済み」記録を消し、同じスキルを再読み込みできるようにする。
    // セッションが切り替わっていたら（sessionId が変化）別セッションの状態なので触らない。
    const clearSkillTracking = () => {
      if (this.config.getSessionId() !== sessionId) return;
      const skill = this.config.getToolRegistry().getTool(ToolNames.SKILL);
      if (
        skill &&
        'clearLoadedSkills' in skill &&
        typeof skill.clearLoadedSkills === 'function'
      ) {
        skill.clearLoadedSkills();
      }
    };
    const clearSkillsOnAbort = () => {
      if (skillAttempted) clearSkillTracking();
    };
    // 【補足】active: 実行中の入れ子ツールの Promise 集合。goalBarrier: 直近の update_goal の完了を表す Promise。
    // update_goal は先行する全呼び出しの完了を待ってから実行し、後続の呼び出しは update_goal の完了を待つ
    // （ゴール更新を他のツール呼び出しと順序付けするためのバリア）。
    const active = new Set<Promise<unknown>>();
    let goalBarrier: Promise<unknown> = Promise.resolve();
    const contextRuntime: ToolCallRuntimeContext = {
      ...runtime,
      // 【補足】スクリプト内の tools.xxx() 呼び出しごとに呼ばれる。即時実行の async 関数（IIFE）で
      // タスクを作り、active に登録して返す。ターンが既に終了していれば CodeModeTurnTerminated を投げて止める。
      dispatch: (name, args, nestedSignal, onResult) => {
        const isSkill = name === ToolNames.SKILL;
        const predecessors =
          name === ToolNames.UPDATE_GOAL
            ? Promise.allSettled([...active])
            : goalBarrier;
        const task = (async () => {
          await predecessors;
          if (turnEnded()) throw new CodeModeTurnTerminated();
          if (nestedSignal.aborted) throw nestedSignal.reason;
          if (isSkill) skillAttempted = true;
          const pending = runtime.dispatch(
            name,
            args,
            nestedSignal,
            (response) => {
              onResult?.(response);
              // A hook stop ends the turn whatever the call's outcome. （フックによる停止は、呼び出しの成否に関係なくターンを終了させる）
              if (
                response.hookStopReason !== undefined &&
                metadata.hookStopReason === undefined
              ) {
                metadata.hookStopReason = response.hookStopReason;
              }
              if (
                isSkill &&
                !signal.aborted &&
                !nestedSignal.aborted &&
                response.executionStatus === 'cancelled'
              ) {
                clearSkillTracking();
              }
              // 【補足】以下、失敗/キャンセルされた呼び出しの結果はメタデータやメディアに反映しない。
              // 成功時のみ modelOverride・terminateTurn を引き継ぎ、Omni 有効時はメディアを保持、
              // capture_screen_context の画像は inlineData/fileData だけを回収する。
              const native = response.responseParts.find(
                (part) => part.functionResponse,
              )?.functionResponse;
              if (
                signal.aborted ||
                nestedSignal.aborted ||
                response.error ||
                response.executionStatus === 'cancelled' ||
                response.executionStatus === 'error' ||
                native?.response?.['error']
              )
                return;
              if ('modelOverride' in response)
                metadata.modelOverride = response.modelOverride;
              if (response.terminateTurn) metadata.terminateTurn = true;
              const nestedParts = (native?.parts ?? []) as Part[];
              const hasOmniMedia =
                this.config.isOmniEnabled() &&
                nestedParts.some(
                  (part) => part.fileData || part.text !== undefined,
                );
              if (hasOmniMedia) {
                retainedOmniMedia = true;
                media.push(...nestedParts);
              } else if (name === 'capture_screen_context') {
                for (const part of nestedParts) {
                  if (part.inlineData)
                    media.push({ inlineData: part.inlineData });
                  if (part.fileData) media.push({ fileData: part.fileData });
                }
              }
            },
          );
          return pending
            .then((result) => {
              if (isSkill) skillOutputs.push(result.output);
              // 【補足】画像本体（content）はスクリプトに渡さず、テキスト部分だけを返す（画像は media 経由でモデルへ）。
              if (name === 'capture_screen_context') {
                const { content: _content, ...textResult } = result;
                return textResult;
              }
              return result;
            })
            .finally(() => {
              // A rejected tool call can carry the same stop signal. （失敗した呼び出しも同じ停止シグナルを持ち得る）
              if (turnEnded()) throw new CodeModeTurnTerminated();
            });
        })();
        active.add(task);
        const release = () => active.delete(task);
        const settled = task.then(release, release);
        if (name === ToolNames.UPDATE_GOAL) goalBarrier = settled;
        return task;
      },
    };
    // 【補足】スクリプト実行。中断（abort）時はスキル読み込み状態を消すリスナーを一時的に登録する。
    // ユーザー中断なら例外をそのまま投げ直し、それ以外の失敗は部分出力 + エラーメッセージとして結果に含める。
    let result: CodeModeExecutionResult;
    let failure: string | undefined;
    signal.addEventListener('abort', clearSkillsOnAbort, { once: true });
    try {
      result = await executeCodeMode(
        this.params.source,
        plan,
        contextRuntime,
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      if (skillAttempted && skillOutputs.length === 0) clearSkillTracking();
      result =
        error instanceof CodeModeExecutionError ? error.result : { output: '' };
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      signal.removeEventListener('abort', clearSkillsOnAbort);
    }
    const sections: string[] = [];
    if (result.output) sections.push(result.output);
    if (failure !== undefined) sections.push(`Script error:\n${failure}`);
    const output = boundCodeModeOutput(
      sections.join('\n'),
      EXEC_MAX_OUTPUT_CHARS,
    );
    // A skill result the script never printed did not reach the model, so
    // the skill must stay reloadable instead of answering "already loaded".
    // text() prints objects as JSON, which escapes the body.
    //
    // 日本語
    // スクリプトが一度も出力しなかったスキルの結果はモデルに届いていないので、そのスキルは
    // 「読み込み済み」と答えるのではなく再読み込み可能なままにしておく必要がある。
    // text() はオブジェクトを JSON として出力し、本文がエスケープされるため、JSON 文字列化した形でも照合する。
    if (
      skillOutputs.some(
        (skillOutput) =>
          !output.includes(skillOutput) &&
          !output.includes(JSON.stringify(skillOutput).slice(1, -1)),
      )
    ) {
      clearSkillTracking();
    }
    const display = output;
    const llmContent: Part[] = [{ text: display }, ...media];
    for (const item of result.content ?? []) {
      llmContent.push({
        inlineData: {
          mimeType: item.mimeType,
          data: item.data,
        },
      });
    }
    // 【補足】Omni メディアを保持した場合は、ネイティブの functionResponse 形式（parts にメディアを入れる）で返す。
    // そうでなければテキスト + メディアの Part 配列をそのまま llmContent にする。
    return {
      llmContent: retainedOmniMedia
        ? [
            {
              functionResponse: {
                id: runtime.parentCallId,
                name: ToolNames.EXEC,
                response: { output: display },
                parts: llmContent.slice(1),
              },
            },
          ]
        : llmContent,
      returnDisplay: display,
      ...metadata,
      persistedOutputFiles: [],
      // The error path would drop native media and the nested turn metadata.
      // エラー扱いにするとネイティブのメディアや入れ子ターンのメタデータが失われる。
      // 【補足】そのため、失敗していてもメディアやメタデータがある場合は error を付けない。
      ...(failure === undefined ||
      media.length > 0 ||
      Object.keys(metadata).length > 0
        ? {}
        : {
            error: { message: output, type: ToolErrorType.EXECUTION_FAILED },
          }),
    };
  }
}

// 【補足】exec ツールの宣言クラス。引数は source（JavaScript ソース）のみ。
// 末尾の false, false, false, true は isOutputMarkdown, canUpdateOutput, shouldDefer, alwaysLoad。
export class ExecTool extends BaseDeclarativeTool<ExecParams, ToolResult> {
  constructor(private readonly config: Config) {
    super(
      ToolNames.EXEC,
      ToolDisplayNames.EXEC,
      'Execute JavaScript in an isolated runtime. Use text(), image(), audio(), or generatedImage() to return output.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            description: 'JavaScript source to execute.',
          },
        },
        required: ['source'],
        additionalProperties: false,
      },
      false,
      false,
      false,
      true,
    );
  }

  // 【補足】汎用の出力上限は無効化する（出力は execute() 内で EXEC_MAX_OUTPUT_CHARS に切り詰め済みのため）。
  override get maxOutputChars(): number {
    return Number.POSITIVE_INFINITY;
  }

  protected createInvocation(params: ExecParams): ExecInvocation {
    return new ExecInvocation(this.config, params);
  }
}
