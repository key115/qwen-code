/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/restore` コマンドの定義（ファイルチェックポイント機能が有効な場合のみ登録）。
// 編集系ツール（edit / write_file など）の承認待ち時点で packages/cli/src/ui/hooks/use-llm-stream.ts が
// 保存したチェックポイント JSON（プロジェクトの一時ディレクトリ配下）を読み、次の状態へ巻き戻す:
//   - ワークスペースのファイル（FileHistoryService.rewind()）
//   - 画面の履歴（ui.loadHistory）と LLM へ送る会話履歴（LlmClient.setHistory）
// その後、保存されていたツール呼び出しを 'tool' アクションとして返し、もう一度実行させる（リプレイ）。
// ツールの実行結果を履歴末尾の未応答 functionCall に正しく紐付けるための束縛（binding）は
// packages/cli/src/ui/utils/restore-tool-response.ts が担当する。
// 処理の途中で await を挟むたびに isCurrent() で「状況が変わっていないか」を確認し、
// 古くなった場合は黙って中断するのがこのファイル全体の重要な設計。

import {
  createRestoreToolResponseBinding,
  selectRestoreCheckpointCall,
  isRestoreToolResponseBindingCurrent,
  type RestoreToolResponseBinding,
} from '../utils/restore-tool-response.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  InteractiveModToolScheduler,
  type InteractiveCompletedToolCall,
} from '../../services/interactive-mod-tool-scheduler.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  ToolConfirmationOutcome,
  type ToolCallConfirmationDetails,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
  CommandKind,
} from './types.js';
import type { Content } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { t } from '../../i18n/index.js';
import type { HistoryItem } from '../types.js';

// 【補足】/restore の本体。args が空ならチェックポイント一覧を表示し、ファイル名（拡張子 .json は省略可）を
// 指定されたらそのチェックポイントを復元してツール呼び出しを再実行させる。
// 戻り値 void（undefined）は「何も表示しない」ことを意味し、状況が古くなって中断した場合に使われる。
async function restoreAction(
  context: CommandContext,
  args: string,
): Promise<void | SlashCommandActionReturn> {
  const { services, ui } = context;
  const { config } = services;
  const { addItem, loadHistory } = ui;
  const sessionId = config?.getSessionId();
  const expectedHistory = ui.history;
  let loadedHistory: HistoryItem[] | undefined;
  let restoreNoticeId: number | undefined;
  let restoreResponseBinding: RestoreToolResponseBinding | undefined;
  let restoreRecorder: ReturnType<Config['getChatRecordingService']>;
  // 【補足】この復元処理がまだ有効かどうかを判定する関数（クロージャ）。以下をすべて満たすと true:
  // 1. ESC などで中断されていない（abortSignal）
  // 2. 記録サービス・セッション ID が開始時から変わっていない（別セッションに切り替わっていない）
  // 3. 応答の束縛（restoreResponseBinding）がまだ有効
  // 4. モデルのターンが実行中でない（isIdleRef）
  // 5. 画面履歴が次のいずれかと一致: (a) 開始時の履歴（＋このコマンド自身の入力行）、
  //    (b) 復元で読み込んだ履歴、(c) 開始時の履歴＋復元完了の通知 1 行
  // 非同期処理（ファイル I/O など）の間にユーザーが別操作をした場合に、古い前提で上書きしないための防御。
  const isCurrent = () => {
    const history = ui.history;
    const loaded = loadedHistory;
    // Ink can publish this command's queued user item while filesystem work awaits.
    // 日本語: ファイルシステム処理を await している間に、Ink がこのコマンドのキュー済みユーザー入力項目を
    // 履歴へ反映することがある（そのため、その 1 行が増えていても「変化なし」とみなす）。
    const invocation = history[expectedHistory.length];
    const ownInvocationPublished =
      context.invocation?.historyItemId !== undefined &&
      invocation?.id === context.invocation.historyItemId &&
      invocation.type === 'user' &&
      invocation.text === context.invocation.raw;
    const expectedLength =
      expectedHistory.length + (ownInvocationPublished ? 1 : 0);
    return (
      !context.abortSignal?.aborted &&
      (!restoreRecorder ||
        config?.getChatRecordingService() === restoreRecorder) &&
      (!restoreResponseBinding ||
        isRestoreToolResponseBindingCurrent(restoreResponseBinding)) &&
      config?.getSessionId() === sessionId &&
      ui.isIdleRef.current &&
      ((history.length === expectedLength &&
        expectedHistory.every((item, index) => item === history[index])) ||
        (loaded !== undefined &&
          history.length === loaded.length &&
          history.every((item, index) => item === loaded[index])) ||
        (restoreNoticeId !== undefined &&
          history.length === expectedLength + 1 &&
          history.at(-1)?.id === restoreNoticeId &&
          expectedHistory.every((item, index) => item === history[index])))
    );
  };

  // 【補足】シェル実行サンドボックスが有効な場合はファイル復元を提供せず、エラーを返す。
  // 【推測】サンドボックス外のファイルを書き戻す復元・リプレイは安全性を保証できないため。
  if (config?.getShellExecutionSandbox?.()) {
    return {
      type: 'message',
      messageType: 'error',
      content: 'File restore is unavailable in tool sandbox.',
    };
  }

  const checkpointDir = config?.storage.getProjectTempCheckpointsDir();

  if (!checkpointDir) {
    return {
      type: 'message',
      messageType: 'error',
      content: 'Could not determine the .qwen directory path.',
    };
  }

  try {
    // Ensure the directory exists before trying to read it.
    // 日本語: 読み取る前にディレクトリが存在することを保証する（recursive: true なので既存でもエラーにならない）。
    await fs.mkdir(checkpointDir, { recursive: true });
    const files = await fs.readdir(checkpointDir);
    if (!isCurrent()) return;
    const jsonFiles = files.filter((file) => file.endsWith('.json'));

    // 【補足】引数なし: 復元可能なチェックポイントの一覧（拡張子を除いたファイル名）を表示して終わる。
    if (!args) {
      if (jsonFiles.length === 0) {
        return {
          type: 'message',
          messageType: 'info',
          content: 'No restorable tool calls found.',
        };
      }
      const truncatedFiles = jsonFiles.map((file) => {
        const components = file.split('.');
        if (components.length <= 1) {
          return file;
        }
        components.pop();
        return components.join('.');
      });
      const fileList = truncatedFiles.join('\n');
      return {
        type: 'message',
        messageType: 'info',
        content: `Available tool calls to restore:\n\n${fileList}`,
      };
    }

    const selectedFile = args.endsWith('.json') ? args : `${args}.json`;

    if (!jsonFiles.includes(selectedFile)) {
      return {
        type: 'message',
        messageType: 'error',
        content: `File not found: ${selectedFile}`,
      };
    }

    const filePath = path.join(checkpointDir, selectedFile);
    const data = await fs.readFile(filePath, 'utf-8');
    if (!isCurrent()) return;
    // 【補足】JSON.parse の結果は any 型なので、以降は存在チェックを自前で行っている。
    const toolCallData = JSON.parse(data);

    // 【補足】commitHash（Git ベースの旧チェックポイント）だけを持ち promptId が無い古い形式は非対応。
    if (toolCallData.commitHash && !toolCallData.promptId) {
      return {
        type: 'message',
        messageType: 'error',
        content:
          'This checkpoint uses a legacy format that is no longer supported. Please create a new checkpoint.',
      };
    }

    // 【補足】再実行するツール呼び出しの形式検証。name は必須、callId はあるなら空でない文字列であること。
    const toolCall = toolCallData.toolCall;
    if (
      !toolCall ||
      typeof toolCall !== 'object' ||
      typeof toolCall.name !== 'string' ||
      (toolCall.callId !== undefined &&
        (typeof toolCall.callId !== 'string' || toolCall.callId.length === 0))
    ) {
      throw new Error('Checkpoint is missing a valid toolCall.');
    }

    const checkpointHistory: Content[] | undefined = Array.isArray(
      toolCallData.clientHistory,
    )
      ? toolCallData.clientHistory
      : undefined;
    // 【補足】会話履歴がある場合の事前検証（まだ何も変更しない段階）:
    // 1. 各履歴エントリにプロンプト ID を付け直す（理由は下の clientHistory 部分のコメント参照）。
    // 2. 履歴末尾の model 発話から、再実行対象の functionCall を 1 つ特定する。
    // 3. チャット記録（JSONL）の分岐点として成立するかを assertRestoreToolBranchAnchor() で検査し、
    //    不整合なら例外を投げる（外側の catch でエラーメッセージになる）。
    if (checkpointHistory) {
      const promptIds: unknown[] = Array.isArray(toolCallData.promptIds)
        ? toolCallData.promptIds
        : [];
      checkpointHistory.forEach((content, index) =>
        markApiHistoryPrompt(content, promptIds[index]),
      );
      const selected = selectRestoreCheckpointCall(
        checkpointHistory,
        toolCall.name,
        toolCall.callId,
      );
      if (selected) {
        if (!config) throw new Error('Configuration is not available.');
        restoreRecorder = config.getChatRecordingService();
        if (
          selected.promptId &&
          toolCallData.promptId &&
          selected.promptId !== toolCallData.promptId
        )
          throw new Error(
            'Checkpoint prompt identity does not match its pending call.',
          );
        restoreRecorder?.assertRestoreToolBranchAnchor({
          sessionId: sessionId!,
          originalCallId: selected.callId,
          name: selected.name,
          args: selected.args,
          promptId: selected.promptId ?? toolCallData.promptId,
        });
      }
    }

    // 【補足】ファイルの巻き戻し。promptId のターン開始時点の状態に、追跡中のファイルを戻す。
    // 一部でも失敗したら、ツールのリプレイは危険なので警告を出して中断する。
    if (toolCallData.promptId) {
      if (!config) {
        return {
          type: 'message',
          messageType: 'error',
          content: 'Configuration is not available.',
        };
      }
      try {
        const result = await config
          .getFileHistoryService()
          .rewind(toolCallData.promptId, true);
        if (!isCurrent()) return;
        if (result.filesFailed.length > 0) {
          addItem(
            {
              type: 'warning',
              text: `Partially restored: ${result.filesChanged.length} file(s) reverted, ${result.filesFailed.length} file(s) failed. Aborting tool replay.`,
            },
            Date.now(),
          );
          return;
        }
        restoreNoticeId = addItem(
          {
            type: 'info',
            text: 'Restored project to the state at the start of this turn.',
          },
          Date.now(),
        );
      } catch (error) {
        if (!isCurrent()) return;
        addItem(
          {
            type: 'warning',
            text: `Could not restore files: ${error instanceof Error ? error.message : String(error)}`,
          },
          Date.now(),
        );
        return;
      }
    }

    if (toolCallData.history) {
      if (!loadHistory) {
        return {
          type: 'message',
          messageType: 'error',
          content: 'loadHistory function is not available.',
        };
      }
      context.ui.clearPendingState?.();
      // Ink publishes loadHistory through React before its command-context
      // ref updates. Accept the exact requested snapshot on either side of it.
      // 日本語: Ink は、コマンドコンテキストの ref が更新される前に React 経由で loadHistory の結果を
      // 反映する。そのため、更新の前後どちらで見ても、要求したとおりのスナップショットなら受け入れる
      // （isCurrent() の条件 (b) で使うため loadedHistory に保持しておく）。
      loadedHistory = toolCallData.history;
      loadHistory(toolCallData.history);
    }

    if (toolCallData.clientHistory) {
      // A checkpoint is JSON, so the Symbol-keyed prompt identity of each
      // model-facing entry cannot survive the round trip. Re-mark from the
      // parallel array the writer persisted; without it a restored turn is
      // identified in the UI but unresolvable in the API history, and
      // conversation rewind fails closed across the whole restored range.
      //
      // 日本語
      // チェックポイントは JSON なので、モデル向け各エントリに Symbol キーで付けたプロンプト識別子は
      // 保存・読込の往復で失われる。書き込み側が永続化した並行配列（promptIds）から付け直す。
      // これが無いと、復元したターンは UI 上では識別できても API 履歴では解決できず、
      // 復元した範囲全体で会話の巻き戻し（/rewind）が安全側に倒れて失敗する。
      const promptIds: unknown[] = Array.isArray(toolCallData.promptIds)
        ? toolCallData.promptIds
        : [];
      toolCallData.clientHistory.forEach((content: Content, index: number) => {
        markApiHistoryPrompt(content, promptIds[index]);
      });
      const historyInstalled = config
        ?.getLlmClient()
        ?.setHistory(toolCallData.clientHistory);
      const pendingTail = toolCallData.clientHistory?.at(-1);
      // 【補足】履歴末尾が functionCall を含む model 発話（＝応答待ちのツール呼び出し）なら、
      // リプレイ結果をその呼び出しへの応答として返せるよう束縛を作る。restoreRecorder があれば
      // ディスク上の記録にも反映できるよう、切り捨てた記録件数（truncatedCount）なども渡す。
      restoreResponseBinding =
        config &&
        pendingTail?.role === 'model' &&
        pendingTail.parts?.some(
          (part: NonNullable<Content['parts']>[number]) => part.functionCall,
        )
          ? createRestoreToolResponseBinding(
              config,
              toolCall.name,
              toolCall.args,
              restoreRecorder
                ? {
                    recorder: restoreRecorder,
                    truncatedCount: Math.max(
                      0,
                      expectedHistory.length -
                        (toolCallData.history?.length ??
                          expectedHistory.length),
                    ),
                    promptId: toolCallData.promptId,
                  }
                : undefined,
              toolCall.callId,
            )
          : undefined;
      // 【補足】setHistory() の完了を、束縛を作った後で待つ（Promise を先に開始しておき、後で await する形）。
      await historyInstalled;
      if (!isCurrent()) return;
    }

    // 【補足】リプレイするのが編集系ツールで、対象ファイルが存在する場合は、先に read_file を
    // クライアント起点で実行して「読み取り済み」をファイル読み取りキャッシュに記録する。
    // edit / write_file ツールは「事前に読んだ内容から変わっていないか」を checkPriorRead() で検査するため
    // （packages/core/src/tools/edit.ts）、ファイル復元後に読み直しておかないとリプレイが拒否されてしまう。
    // 'replace' は edit ツールの旧来の別名（use-llm-stream.ts の EDIT_TOOL_NAMES と同じ扱い）。
    const editable = [
      ToolNames.EDIT,
      'replace',
      ToolNames.WRITE_FILE,
      ToolNames.NOTEBOOK_EDIT,
    ].includes(toolCall.name);
    const target =
      toolCall.args?.[
        toolCall.name === ToolNames.NOTEBOOK_EDIT
          ? 'notebook_path'
          : 'file_path'
      ];
    if (
      config &&
      editable &&
      typeof target === 'string' &&
      target &&
      !config.getFileReadCacheDisabled()
    ) {
      let exists = true;
      try {
        await fs.stat(target);
      } catch (error) {
        // 【補足】ENOENT（ファイルが存在しない）だけは想定内。それ以外のエラーは再 throw する。
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        exists = false;
      }
      if (!isCurrent()) return;
      if (exists) {
        // 【補足】この read 専用の中断シグナル。AbortSignal.any() で「自前の controller」と「コマンド全体の
        // abortSignal（ESC）」のどちらかが中断されたら中断されるシグナルを合成する。
        const controller = new AbortController();
        const signal = context.abortSignal
          ? AbortSignal.any([controller.signal, context.abortSignal])
          : controller.signal;
        let waiting: ToolCallConfirmationDetails | undefined;
        let approval: AbortController | undefined;
        try {
          // 【補足】コールバック形式のスケジューラを Promise に包み、ツール実行の完了まで待つ。
          // - onAllToolCallsComplete: 完了した呼び出しで resolve。
          // - onToolCallsUpdate: 承認待ち（awaiting_approval）になったら、確認ダイアログを表示する。
          //   情報系（info）以外の確認や、状況が古くなっている場合は自動的に Cancel する。
          //   ユーザーが承認すれば ProceedOnce（今回だけ許可）で続行する。
          const read = await new Promise<InteractiveCompletedToolCall>(
            (resolve, reject) => {
              const callId = randomUUID();
              const scheduler = new InteractiveModToolScheduler({
                config,
                getPreferredEditor: () => undefined,
                onEditorClose: () => {},
                onAllToolCallsComplete: async (calls) => {
                  if (calls[0]) resolve(calls[0]);
                  else reject(new Error('Restore read did not complete.'));
                },
                onToolCallsUpdate: (calls) => {
                  const call = calls.find(
                    (call) => call.request.callId === callId,
                  );
                  if (call?.status !== 'awaiting_approval') {
                    waiting = undefined;
                    approval?.abort();
                    approval = undefined;
                    return;
                  }
                  const details = call.confirmationDetails;
                  if (waiting === details) return;
                  waiting = details;
                  approval?.abort();
                  approval = new AbortController();
                  if (details.type !== 'info' || !isCurrent()) {
                    void details
                      .onConfirm(ToolConfirmationOutcome.Cancel)
                      .catch(reject);
                    return;
                  }
                  let answered = false;
                  ui.addConfirmUpdateExtensionRequest({
                    prompt: `${details.title}\n\n${details.prompt}`,
                    signal: AbortSignal.any([signal, approval.signal]),
                    isCurrent,
                    onConfirm: (confirmed) => {
                      if (answered || waiting !== details) return;
                      answered = true;
                      void details
                        .onConfirm(
                          confirmed && isCurrent()
                            ? ToolConfirmationOutcome.ProceedOnce
                            : ToolConfirmationOutcome.Cancel,
                        )
                        .catch(reject);
                    },
                  });
                },
              });
              void scheduler
                .schedule(
                  {
                    callId,
                    name: ToolNames.READ_FILE,
                    args: { file_path: target },
                    prompt_id: toolCallData.promptId ?? randomUUID(),
                    isClientInitiated: true,
                    executionOrigin: { kind: 'client' },
                  },
                  signal,
                )
                .catch(reject);
            },
          );
          if (!isCurrent()) return;
          if (read.status !== 'success' || read.response.error) {
            return {
              type: 'message',
              messageType: 'error',
              content: `Could not read the restored file: ${read.response.error?.message ?? read.status}`,
            };
          }
        } finally {
          waiting = undefined;
          approval?.abort();
          controller.abort();
        }
      }
    }

    // 【補足】最終確認の後、保存されていたツール呼び出しの再実行を要求する。restoreResponseBinding が
    // あるときだけ、スプレッド構文 `...(条件 ? {...} : {})` でそのプロパティを付け加える。
    if (!isCurrent()) return;
    return {
      type: 'tool',
      toolName: toolCall.name,
      toolArgs: toolCall.args,
      ...(restoreResponseBinding ? { restoreResponseBinding } : {}),
    };
  } catch (error) {
    if (!isCurrent()) return;
    return {
      type: 'message',
      messageType: 'error',
      content: `Could not read restorable tool calls. This is the error: ${error}`,
    };
  }
}

// 【補足】引数補完: チェックポイントディレクトリ内の .json ファイル名（拡張子なし）を候補として返す。
// 読み取りに失敗しても補完が無いだけなので空配列を返す。
async function completion(
  context: CommandContext,
  _partialArg: string,
): Promise<string[]> {
  const { services } = context;
  const { config } = services;
  const checkpointDir = config?.storage.getProjectTempCheckpointsDir();
  if (!checkpointDir) {
    return [];
  }
  try {
    const files = await fs.readdir(checkpointDir);
    return files
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.replace('.json', ''));
  } catch (_err) {
    return [];
  }
}

// 【補足】他のコマンドと違い、config を受け取ってコマンドを返すファクトリ関数。ファイルチェックポイント機能が
// 無効なら null を返し、コマンド自体を登録しない（packages/cli/src/services/BuiltinCommandLoader.ts から呼ばれる）。
export const restoreCommand = (config: Config | null): SlashCommand | null => {
  if (!config?.getFileCheckpointingEnabled()) {
    return null;
  }

  return {
    name: 'restore',
    get description() {
      return t(
        'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested',
      );
    },
    kind: CommandKind.BUILT_IN,
    supportedModes: ['interactive'] as const,
    action: restoreAction,
    completion,
  };
};
