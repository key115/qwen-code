/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Discovers saved workflow scripts under `.qwen/workflows/`
 * (project) and `~/.qwen/workflows/` (user), plus the workflows active
 * extensions ship, and exposes each as a `/<name>` slash command.
 *
 * Typed in the interactive UI, the command dispatches the `workflow` tool with
 * the file's path; the script is read at execution time (by the tool), so edits
 * take effect on the next invocation. Everywhere else — headless, ACP, and the
 * model invoking the command through the Skill tool — a `{type:'tool'}` return
 * cannot run, so the command expands to a prompt asking the model to call
 * `Workflow({ name })`.
 *
 * An extension workflow whose script declares `meta.whenToUse` is listed for
 * the model, so the model can start it when a request matches that condition.
 * Every run still goes through the workflow approval.
 *
 * In a session that runs named workflows only (`tools.workflowNameOnly`) the
 * Workflow tool refuses a `scriptPath`, so the interactive command dispatches
 * the workflow by name instead.
 *
 * Enumeration, project-over-user precedence, and the name constraint all live
 * in core's `listSavedWorkflows` — the single source of truth shared with the
 * `workflow('<name>')` in-script global. This loader only adapts the
 * discovered entries into `SlashCommand` objects.
 *
 * 日本語
 * `.qwen/workflows/`（プロジェクト）と `~/.qwen/workflows/`（ユーザー）配下に保存されたワークフロー
 * スクリプト、および有効な拡張機能（extension）が同梱するワークフローを検出し、それぞれを
 * `/<name>` スラッシュコマンドとして公開する。
 *
 * 対話型 UI で入力されると、コマンドはファイルのパスを付けて `workflow` ツールを呼び出す。
 * スクリプトは実行時に（ツールによって）読み込まれるので、編集は次の呼び出しから反映される。
 * それ以外の場面 — ヘッドレス、ACP、そしてモデルが Skill ツール経由でコマンドを呼ぶ場合 — では
 * `{type:'tool'}` という戻り値を実行できないので、コマンドはモデルに
 * `Workflow({ name })` の呼び出しを依頼するプロンプトに展開される。
 *
 * スクリプトで `meta.whenToUse` を宣言している拡張機能のワークフローはモデル向けに一覧化されるので、
 * 依頼がその条件に合えばモデルが開始できる。どの実行もワークフローの承認は必ず経由する。
 *
 * 名前付きワークフローのみを実行するセッション（`tools.workflowNameOnly`）では、Workflow ツールが
 * `scriptPath` を拒否するので、対話型コマンドは代わりに名前でワークフローを呼び出す。
 *
 * 列挙、プロジェクト優先（ユーザーより上）の優先順位、名前の制約はすべて core の
 * `listSavedWorkflows` にある — スクリプト内グローバルの `workflow('<name>')` と共有する
 * 唯一の正（single source of truth）。このローダーは検出されたエントリを `SlashCommand`
 * オブジェクトに変換するだけ。
 *
 * 【補足】このファイルの役割（補足）: ICommandLoader の実装の 1 つ。生成元は
 * packages/cli/src/ui/hooks/slashCommandProcessor.ts（対話型）、
 * packages/cli/src/nonInteractiveCliCommands.ts（非対話型）、
 * packages/cli/src/ui/opentui/slash-dispatch.ts。これらが CommandService に複数のローダーを渡し、
 * 結果のコマンド一覧が統合される。
 */

import type { Config, SavedWorkflowEntry } from '@qwen-code/qwen-code-core';
import {
  listSavedWorkflows,
  ToolNames,
  createDebugLogger,
} from '@qwen-code/qwen-code-core';
import type { ICommandLoader } from './types.js';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';
import { extensionOwnerLabel } from './commandMetadata.js';

const debugLogger = createDebugLogger('SavedWorkflowLoader');

// 【補足】Config が null のこともある（初期化前や一部のテスト）ため、その場合は空配列を返す。
export class SavedWorkflowLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  async loadCommands(signal: AbortSignal): Promise<SlashCommand[]> {
    if (!this.config) return [];
    // Feature gate: the `workflow` tool is only registered when the feature
    // flag is on, so without this guard the commands would dispatch a tool
    // that doesn't exist.
    // 機能ゲート: `workflow` ツールは機能フラグが有効なときだけ登録されるので、このガードが無いと
    // コマンドが存在しないツールを呼び出してしまう。
    // 【補足】isWorkflowsEnabled?.() はメソッドが無い Config（モック等）でも落ちないオプショナル呼び出し。
    if (!this.config.isWorkflowsEnabled?.()) return [];
    // Mirror FileCommandLoader: saved workflows execute project-local code, so
    // skip discovery in bare mode and in untrusted folders.
    // FileCommandLoader と同じ扱い: 保存されたワークフローはプロジェクトローカルのコードを実行するので、
    // ベアモード（bare mode）や信頼されていないフォルダでは検出をスキップする。
    // 【補足】フォルダ信頼（folder trust）機能が有効で、かつ現在のフォルダが未信頼なら何も読み込まない
    // （悪意あるリポジトリを開いただけでスクリプトがコマンド化されるのを防ぐセキュリティ上の判断）。
    if (this.config.getBareMode?.()) return [];
    const folderTrustEnabled = !!this.config.getFolderTrustFeature?.();
    const folderTrust = !!this.config.getFolderTrust?.();
    if (folderTrustEnabled && !folderTrust) return [];

    let entries: SavedWorkflowEntry[];
    try {
      entries = await listSavedWorkflows(this.config);
    } catch (e) {
      debugLogger.debug(`listSavedWorkflows failed: ${e}`);
      return [];
    }
    // 【補足】列挙の await 中に読み込みが中断（AbortSignal）されていたら、結果を捨てる。
    if (signal.aborted) return [];
    return entries.map((entry) => this.toCommand(entry));
  }

  private toCommand(entry: SavedWorkflowEntry): SlashCommand {
    // An extension workflow shows its own description; its owner is carried
    // once, by the source badge.
    // 拡張機能のワークフローは自身の説明文を表示する。所有者（拡張機能名）は出所バッジで 1 回だけ示す。
    const description =
      entry.source === 'extension' && entry.description
        ? entry.description
        : `Run the "${entry.name}" saved workflow (${entry.source})`;
    // Listed for the model only when a third-party author said when the
    // workflow applies. A user who consented to the extension still approves
    // every run; a workflow without the condition is left to the user.
    // サードパーティの作者が「いつ使うか（whenToUse）」を書いた場合に限り、モデル向けに一覧化する。
    // 拡張機能に同意したユーザーでも各実行は承認する。条件の無いワークフローはユーザーの操作に任せる。
    const modelInvocable = entry.source === 'extension' && !!entry.whenToUse;
    return {
      name: entry.name,
      description,
      // 【補足】`...(条件 ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
      ...(modelInvocable
        ? {
            modelInvocable: true,
            // Commands reach the skill listing as a name and a description,
            // so the condition rides in the description, as it does for a
            // skill entry.
            // コマンドは名前と説明文としてスキル一覧に載るので、スキルのエントリと同様に、
            // 条件は説明文に乗せて運ぶ。
            modelDescription: `${description} — ${entry.whenToUse}`,
            whenToUse: entry.whenToUse,
          }
        : {}),
      // File-derived command (all execution modes via commandUtils fallback);
      // `source` carries the distinct workflow identity for display/telemetry.
      // ファイル由来のコマンド（commandUtils のフォールバックにより全実行モードで動く）。
      // `source` は表示/テレメトリ用に、ワークフローであることを区別する識別子を運ぶ。
      kind: CommandKind.FILE,
      source: 'workflow-command',
      // An extension workflow names its owner, which becomes its source badge.
      // 拡張機能のワークフローは所有者名を示し、それが出所バッジになる。
      sourceLabel: entry.extensionName
        ? extensionOwnerLabel({
            name: entry.extensionName,
            displayName: entry.extensionDisplayName,
          })
        : 'Workflow',
      sourceDetail: entry.source, // 'project' | 'user' | 'extension' （ワークフローの出所。3 種類のいずれか）
      // An extension workflow is an extension command. On a collision with its
      // extension's same-named skill, `CommandService` renames it to
      // `<extension>.<name>` and the skill keeps its surfaces; `workflowName`
      // keeps a denylist entry written with the documented name matching. A
      // user or project custom command of the same name still takes the slash
      // command, because `FileCommandLoader` loads after this loader.
      // 拡張機能のワークフローは拡張機能コマンドである。同じ拡張機能の同名スキルと衝突した場合、
      // `CommandService` がこれを `<extension>.<name>` に改名し、スキル側はそのまま表示される。
      // `workflowName` は、ドキュメント記載の名前で書かれた拒否リスト（denylist）のエントリが一致し続けるよう保持する。
      // ユーザーやプロジェクトの同名カスタムコマンドは引き続きスラッシュコマンドを取る。
      // `FileCommandLoader` がこのローダーより後に読み込まれる（後勝ち）からである。
      ...(entry.extensionName
        ? { extensionName: entry.extensionName, workflowName: entry.name }
        : {}),
      acceptsInput: true,
      argumentHint: '[json-args]',
      action: (
        context: CommandContext,
        args: string,
      ): SlashCommandActionReturn => {
        // 【補足】実行モードで分岐する:
        //   - non_interactive（ヘッドレス）/ acp: ツールを直接呼べないので、モデルへの依頼プロンプトを返す。
        //   - それ以外（対話型 UI）: `type: 'tool'` を返し、UI 側が Workflow ツールを直接実行する。
        const workflowArgs = parseWorkflowArgs(args);
        if (
          context.executionMode === 'non_interactive' ||
          context.executionMode === 'acp'
        ) {
          return {
            type: 'submit_prompt',
            content: buildWorkflowInvocationPrompt(entry, workflowArgs),
          };
        }
        return {
          type: 'tool',
          toolName: ToolNames.WORKFLOW,
          toolArgs: {
            // The tool reads the file fresh at execution time (hot reload).
            // A path keeps grants written as Workflow(scriptPath:...) working;
            // a name-only session refuses paths, so it names the workflow.
            // ツールは実行時にファイルを新たに読み込む（ホットリロード）。
            // パスを渡すことで Workflow(scriptPath:...) の形で書かれた許可設定が引き続き機能する。
            // 名前のみのセッションはパスを拒否するので、その場合はワークフロー名を渡す。
            ...(this.config?.isWorkflowNameOnly?.() === true
              ? { name: entry.name }
              : { scriptPath: entry.scriptPath }),
            ...(workflowArgs !== undefined ? { args: workflowArgs } : {}),
          },
        };
      },
    };
  }
}

/**
 * The prompt a workflow command expands to where it cannot dispatch the tool
 * itself. It names the workflow by its qualified name, not the command's: a
 * command renamed on a collision (`gcp.gcp:audit`) still runs `gcp:audit`.
 *
 * 日本語
 * ツールを自分で呼び出せない場面で、ワークフローコマンドが展開されるプロンプト。
 * ワークフローはコマンド名ではなく修飾名で指定する: 衝突で改名されたコマンド（`gcp.gcp:audit`）でも
 * 実行されるのは `gcp:audit`。
 * 【補足】説明文や whenToUse が空なら filter で除外し、段落を空行（\n\n）で連結する。
 * 名前や引数は JSON.stringify でクォートし、プロンプト内でも曖昧さなく渡せるようにしている。
 */
export function buildWorkflowInvocationPrompt(
  entry: SavedWorkflowEntry,
  workflowArgs: unknown,
): string {
  const name = JSON.stringify(entry.name);
  const call =
    workflowArgs === undefined
      ? `{ name: ${name} }`
      : `{ name: ${name}, args: ${JSON.stringify(workflowArgs)} }`;
  return [
    entry.source === 'extension'
      ? `Run the "${entry.name}" workflow.`
      : `Run the "${entry.name}" saved workflow (${entry.source}).`,
    entry.description,
    entry.whenToUse,
    `Invoke: Workflow(${call})`,
  ]
    .filter((part) => part)
    .join('\n\n');
}

/**
 * The script's `args` global from the text after the command. JSON when valid
 * (objects / arrays / numbers — matching the tool's "actual JSON value"
 * contract), else the raw string so plain text still reaches the script;
 * `undefined` when nothing was typed.
 *
 * 日本語
 * コマンドの後ろに入力されたテキストから、スクリプトの `args` グローバルを作る。
 * 有効な JSON ならそれ（オブジェクト / 配列 / 数値 — ツールの「実際の JSON 値」という約束に合わせる）、
 * そうでなければ生の文字列を返し、普通のテキストもスクリプトに届くようにする。
 * 何も入力されていなければ `undefined`。
 */
function parseWorkflowArgs(raw: string): unknown {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 ? tryParseJson(trimmed) : undefined;
}

// 【補足】JSON として解析できなければ元の文字列をそのまま返す（例外は外に出さない）。
function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
