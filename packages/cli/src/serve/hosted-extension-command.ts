/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  parseManagedToolStage,
  type ManagedToolStage,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-stage-record.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { HostedCommand } from './hosted-skill-catalog.js';
import type { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { extractInjections } from '../services/prompt-processors/injectionParser.js';
// 【補足】このファイルの役割: 拡張機能が提供するスラッシュコマンド（例: /foo）の
// プロンプトテンプレートを、ホスト（Managed Session）上で展開する expandHostedExtensionCommand を提供する。
// テンプレート中の `!{...}`（Shell 実行の埋め込み）と `@{...}`（ファイル読み込みの埋め込み）を
// 1 ステップずつ権限判定 → ランタイムで実行 → 出力で置換し、`{{args}}` / `$ARGUMENTS` /
// `${extensionPath}` のプレースホルダーも置換して、最後に <extension_command> タグで包んで返す。
// 各ステップは tool_stage レコードとして権威ストアに記録されるため、プロセス再起動後も
// 途中から再開（resume）でき、同じステップを二重実行しない。
// - 呼び出し元: packages/cli/src/serve/hosted-workspace-tool-turn.ts（通常の展開）、
//   packages/cli/src/serve/hosted-runtime-recovery.ts（復旧時の再展開）
// - 埋め込みの構文解析: packages/cli/src/services/prompt-processors/injectionParser.ts の extractInjections

// 【補足】展開をユーザー/モデル向けに「拒否」として扱うべき失敗を表す例外。
// hosted-workspace-tool-turn.ts はこの型かどうかで、拒否メッセージとして返すか
// 内部エラーとして扱うかを分けている。
export class HostedCommandExpansionRefusedError extends Error {}

// 【補足】1 ステップ分の権限判定結果。approvalMode や各種フックの発生 ID なども含み、
// 監査用に 'managed-extension-command-permission' リソースとして保存される。
export interface HostedCommandPermission {
  readonly allowed: boolean;
  readonly toolName: 'read_file' | 'shell';
  readonly input: Record<string, unknown>;
  readonly inputRef?: ManagedSessionDurableRef;
  readonly approvalMode: 'default' | 'auto-edit' | 'auto' | 'yolo';
  readonly preHookOccurrence: string | null;
  readonly permissionHookOccurrence: string | null;
  readonly actionRequestId: string | null;
}

export async function expandHostedExtensionCommand(options: {
  session: ManagedSession;
  broker: HostedWorkspaceBroker;
  promptId: string;
  callId: string;
  revision: number;
  command: HostedCommand;
  args: string;
  signal: AbortSignal;
  definitionDigest(toolName: 'read_file' | 'shell'): string;
  decide(
    toolStageId: string,
    toolName: 'read_file' | 'shell',
    input: Record<string, unknown>,
  ): Promise<HostedCommandPermission>;
  completed(
    toolStageId: string,
    toolName: 'read_file' | 'shell',
    input: Record<string, unknown>,
    result: Record<string, unknown>,
  ): Promise<void>;
}): Promise<string> {
  // 【補足】引数オブジェクトの意味:
  // - decide: 各ステップの権限判定（呼び出し側が承認モードやフックを適用する）
  // - completed: 各ステップ完了の通知（呼び出し側がトランスクリプト等に記録する）【推測】
  // - definitionDigest: ツール定義のダイジェスト（レコードに記録して定義の同一性を保証）
  // - signal: 中断シグナル（AbortSignal）。中断されると実行中のステップに cancel を送る
  const { session, broker, command, signal } = options;
  // 【補足】展開全体の ID。セッション・プロンプト・呼び出し・リビジョン・コマンド名から
  // 決定的に作るので、同じ呼び出しを再展開すると同じ ID → 同じ toolStageId になり、
  // 保存済みのステップを再利用できる。
  const expansionId = `command-${hash([session.authority.sessionHeader.sessionKey, options.promptId, options.callId, options.revision, command.name])}`;
  const original = command.prompt;
  // 【補足】`!{` を Shell、`@{` を read_file として抽出し、出現位置順に並べる。
  // `as const` はリテラル型（'shell' など）として推論させるための指定。
  const injections = [
    ...injectionsFor('!{').map((entry) => ({
      ...entry,
      toolName: 'shell' as const,
    })),
    ...injectionsFor('@{').map((entry) => ({
      ...entry,
      toolName: 'read_file' as const,
    })),
  ].sort((a, b) => a.startIndex - b.startIndex);
  // 【補足】範囲が重なる（入れ子になった）埋め込みは未対応として拒否する。
  if (
    injections.some(
      (entry, index) =>
        index > 0 && entry.startIndex < injections[index - 1]!.endIndex,
    )
  )
    throw new HostedCommandExpansionRefusedError(
      'Nested file and shell command preprocessing is unsupported.',
    );
  // 【補足】ループの流れ（埋め込み 1 つ = 1 ステップ）:
  // 1. 直前の埋め込みから今回の埋め込みまでの地の文を、プレースホルダー置換して prompt に足す
  // 2. 保存済みの tool_stage があれば再利用、無ければ権限判定して admitted で記録
  //    （拒否なら not_started_proven / cancelled の結果も記録）
  // 3. 結果が未保存ならランタイムへ execute（再開時は status）を送り、完了までポーリング
  // 4. 結果を保存して settled/failed に更新し、completed() を通知
  // 5. 成功した出力テキスト（48 KiB 以内）を prompt に足す
  let prompt = '';
  let offset = 0;
  for (const [stepIndex, injection] of injections.entries()) {
    signal.throwIfAborted();
    const toolStageId = `command-step-${hash([expansionId, stepIndex])}`;
    prompt += raw(original.slice(offset, injection.startIndex));
    offset = injection.endIndex;
    if (!injection.content) continue;
    // 【補足】Shell の場合: `${extensionPath}` を環境変数 `${QWEN_EXTENSION_ROOT}` に置換し、
    // 引数プレースホルダーはシェル安全にクォートして埋め込む（タイムアウト 120 秒）。
    // read_file の場合: パス中のプレースホルダーを置換するだけ。
    const input: Record<string, unknown> =
      injection.toolName === 'shell'
        ? {
            command: renderShellArguments(
              injection.content.replaceAll(
                '${extensionPath}',
                '${QWEN_EXTENSION_ROOT}',
              ),
              options.args,
            ),
            timeout: 120000,
          }
        : { file_path: raw(injection.content) };
    const saved = session.authority.extensionRecord('tool_stage', toolStageId);
    let stage: ManagedToolStage;
    if (saved) {
      // 【補足】再開時: 保存済みステップが同じ展開・同じ位置・同じツールのものか確認する。
      // 一致しなければテンプレートが変わったなどの矛盾なので例外にする。
      stage = parseManagedToolStage(saved.record);
      if (
        stage.expansionId !== expansionId ||
        stage.stepIndex !== stepIndex ||
        stage.toolName !== injection.toolName
      )
        throw new Error('Command preprocessing identity conflicts.');
    } else {
      const decision = await options.decide(
        toolStageId,
        injection.toolName,
        input,
      );
      const inputRef =
        decision.inputRef ??
        (await publish('managed-extension-command-input', decision.input));
      // 【補足】分割代入の残余（rest）構文で input / inputRef を除いたフィールドだけを
      // permission に集める（`_` 付きの変数は使わないことを示す慣習）。
      const { input: _input, inputRef: _inputRef, ...permission } = decision;
      const permissionRef = await publish(
        'managed-extension-command-permission',
        { ...permission, inputRef },
      );
      stage = {
        kind: 'tool_stage',
        toolStageId,
        expansionId,
        stepIndex,
        toolName: injection.toolName,
        inputRef,
        permissionRef,
        resultRef: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: {
            definitionId: injection.toolName,
            definitionRevision: 1,
            definitionDigest: options.definitionDigest(injection.toolName),
          },
          executionCallId: toolStageId,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'intent',
          runtime: null,
          delivery: null,
        },
      };
      await commit(stage);
      // 【補足】拒否された場合も「実行していないことが証明された」結果として記録し、
      // 後段の executionStatus !== 'success' 判定で HostedCommandExpansionRefusedError になる。
      if (!decision.allowed) {
        const result = {
          executionStatus: 'not_started',
          responseParts: [
            { text: 'The command preprocessing step was denied.' },
          ],
        };
        stage = {
          ...stage,
          resultRef: await publish('managed-extension-command-result', result),
          run: {
            ...stage.run,
            state: 'cancelled',
            execution: 'not_started_proven',
          },
        };
        await commit(stage);
      }
    }
    const actualInput = await read<Record<string, unknown>>(stage.inputRef);
    let result: Record<string, unknown>;
    if (stage.resultRef) result = await read(stage.resultRef);
    else {
      if (!broker.runtime)
        throw new Error('Command Runtime owner is unavailable.');
      const runtime = {
        runtimeBindingId: broker.runtime.bindingId,
        generation: broker.runtime.generation,
      };
      // 【補足】一度ディスパッチしたステップは元のランタイム（バインディング ID と世代）でしか
      // 続行できない。ランタイムが入れ替わっていたら結果を確かめようがないため例外にする。
      if (stage.run.runtime && !isDeepStrictEqual(stage.run.runtime, runtime))
        throw new Error(
          'Command preprocessing belongs to its original Runtime.',
        );
      // 【補足】execution が 'intent' 以外 = すでにディスパッチ済み。その場合は再実行せず
      // status 問い合わせで結果を取りに行く（二重実行の防止）。
      const resume = stage.run.execution !== 'intent';
      if (!resume) {
        stage = {
          ...stage,
          run: {
            ...stage.run,
            state: 'running',
            execution: 'dispatch_started',
            runtime,
          },
        };
        await commit(stage);
      }
      const operation = {
        kind: 'extension-command' as const,
        operationId: toolStageId,
        toolName: injection.toolName,
        input: actualInput,
        revision: options.revision,
        extensionId: command.extensionId,
      };
      // 【補足】ランタイムへの要求を送る関数。毎回、この tool_stage レコードに限定した
      // 操作許可（operation grant、リース 60 秒）を発行して添付する。
      // 実行中（state='running'）の間は 250ms 間隔でポーリングし、中断されたら cancel を送る。
      const send = (action: 'execute' | 'status' | 'cancel') =>
        broker.extensionCommand({
          ...operation,
          action,
          grant: session.authority.issueOperationGrant({
            domain: 'tool_stage',
            recordId: toolStageId,
            ownerId: broker.runtimeSessionId,
            workspaceGeneration: broker.runtime!.workspaceGeneration,
            phases: ['execute', 'status', 'cancel'],
            leaseDurationMs: 60_000,
          }),
        });
      let response = await send(resume ? 'status' : 'execute');
      while (response['state'] === 'running') {
        if (signal.aborted) {
          response = await send('cancel');
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
        response = await send('status');
      }
      if (
        response['state'] !== 'settled' ||
        !response['result'] ||
        typeof response['result'] !== 'object'
      )
        throw new Error(
          'Command preprocessing outcome is unknown; query its original operation.',
        );
      result = response['result'] as Record<string, unknown>;
      stage = {
        ...stage,
        resultRef: await publish('managed-extension-command-result', result),
        run: {
          ...stage.run,
          state: result['executionStatus'] === 'success' ? 'settled' : 'failed',
          execution: 'settled',
        },
      };
      await commit(stage);
    }
    await options.completed(
      toolStageId,
      injection.toolName,
      actualInput,
      result,
    );
    if (result['executionStatus'] !== 'success')
      throw new HostedCommandExpansionRefusedError(
        'Command preprocessing did not complete successfully.',
      );
    if (!Array.isArray(result['responseParts']))
      throw new Error('Command preprocessing returned invalid text.');
    // 【補足】responseParts のうち text を持つ要素だけを改行で連結して出力とする。
    const output = result['responseParts']
      .map((part: unknown) =>
        part &&
        typeof part === 'object' &&
        'text' in part &&
        typeof part.text === 'string'
          ? part.text
          : '',
      )
      .join('\n');
    if (Buffer.byteLength(output) > 48 * 1024)
      throw new HostedCommandExpansionRefusedError(
        'Command preprocessing output exceeds the inline limit.',
      );
    prompt += output;
  }
  prompt += raw(original.slice(offset));
  // 【補足】テンプレートに引数プレースホルダーが無いのに引数が渡された場合は、
  // 引数が失われないよう末尾に `/コマンド名 引数` を追記する。
  if (
    !original.includes('{{args}}') &&
    !original.includes('$ARGUMENTS') &&
    options.args.trim()
  )
    prompt += `\n\n/${command.name} ${options.args}`;
  if (Buffer.byteLength(prompt) > 48 * 1024)
    throw new HostedCommandExpansionRefusedError(
      'Expanded command exceeds the inline limit.',
    );
  return `<extension_command name="${command.name}" source="extension://${command.extensionId}/" revision="${options.revision}">\n${prompt}\n</extension_command>`;

  // 【補足】以下は関数宣言の巻き上げ（hoisting）を利用した内部ヘルパー。return より後に
  // 書かれていても関数本体内のどこからでも呼べる（Java のローカルクラス/ラムダとは違う JS の特性）。
  // raw: 地の文のプレースホルダーを置換する（`${extensionPath}` → `extension://<id>`、
  // `{{args}}` / `$ARGUMENTS` → 引数そのまま。Shell 用のクォートはしない）。
  function raw(text: string): string {
    return text.replace(
      /\{\{args\}\}|\$ARGUMENTS|\$\{extensionPath\}/g,
      (placeholder) =>
        placeholder === '${extensionPath}'
          ? `extension://${command.extensionId}`
          : options.args,
    );
  }
  // 【補足】extractInjections の構文エラー（括弧の閉じ忘れ等）を拒否例外に変換する。
  function injectionsFor(trigger: string) {
    try {
      return extractInjections(original, trigger, command.name);
    } catch (cause) {
      throw new HostedCommandExpansionRefusedError(
        cause instanceof Error
          ? cause.message
          : 'Invalid command preprocessing.',
      );
    }
  }
  // 【補足】publish/read: JSON を Session のリソースストアへ保存/読み出しする。
  // commit: tool_stage レコードをリビジョン付き commandId でコミットする
  // （hosted-child-run-session.ts の commit() と同じリプレイ安全な方式）。
  function publish(kind: string, value: unknown) {
    return session.resources.publish(kind, Buffer.from(JSON.stringify(value)));
  }
  function read<T>(ref: ManagedSessionDurableRef): Promise<T> {
    return session.resources
      .read(ref)
      .then((bytes) => JSON.parse(bytes.toString('utf8')) as T);
  }
  async function commit(stage: ManagedToolStage): Promise<void> {
    const previous = session.authority.extensionRecord(
      'tool_stage',
      stage.toolStageId,
    );
    await session.authority.commitExtensionRecord(
      {
        operation: 'commitCommandToolStage',
        commandId: previous
          ? `${stage.toolStageId}:${previous.revision + 1}`
          : stage.toolStageId,
        sessionKey: session.authority.sessionHeader.sessionKey,
        contentDigest: hash(stage),
      },
      { domain: 'tool_stage', record: stage },
      { class: 'trusted_entry' },
    );
  }
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
// 【補足】POSIX シェルのシングルクォートで囲む。中の `'` は `'\''`（閉じる→エスケープした ' →開く）に置換する。
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// 【補足】Shell コマンドテンプレートの引数プレースホルダーを、シェルインジェクションが
// 起きないように置換する。テンプレートを 1 文字ずつ走査し、現在のクォート状態に応じて
// 埋め込み方を変える:
// - シングルクォート内: `'` だけをエスケープ
// - ダブルクォート内: `\ $ \` "` をバックスラッシュでエスケープ
// - クォート外: quote() でシングルクォートに包む
// コマンド置換（バッククォート、`$(`）やヒアドキュメント（`<<`）を含むテンプレートで
// プレースホルダーを使うことは安全に扱えないため拒否する。
function renderShellArguments(template: string, args: string): string {
  if (
    (template.includes('{{args}}') || template.includes('$ARGUMENTS')) &&
    /`|\$\(|<</u.test(template)
  )
    throw new HostedCommandExpansionRefusedError(
      'Argument placeholders in Shell substitutions and here-documents are unsupported.',
    );
  let result = '';
  let quoted: "'" | '"' | undefined;
  for (let index = 0; index < template.length; index++) {
    const placeholder = template.startsWith('{{args}}', index)
      ? '{{args}}'
      : template.startsWith('$ARGUMENTS', index)
        ? '$ARGUMENTS'
        : undefined;
    if (placeholder) {
      result +=
        quoted === "'"
          ? args.replaceAll("'", "'\\''")
          : quoted === '"'
            ? args.replace(/[\\$`"]/gu, '\\$&')
            : quote(args);
      index += placeholder.length - 1;
      continue;
    }
    const character = template[index]!;
    result += character;
    if (character === '\\' && quoted !== "'" && index + 1 < template.length) {
      result += template[++index];
      continue;
    }
    if (character === quoted) quoted = undefined;
    else if (!quoted && (character === "'" || character === '"'))
      quoted = character;
  }
  return result;
}
