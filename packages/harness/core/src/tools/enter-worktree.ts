/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  type ToolResult,
  Kind,
} from './tools.js';
import type { Config } from '../config/config.js';
import { ENTER_WORKTREE_TOOL_NAME } from './tool-names.js';
import { runLogger } from '../utils/runLogger.js';
import { validateWorktreeSlug } from '../services/worktreeService.js';
import { ToolErrorType } from './tool-error.js';

// 【補足】このファイルの役割:
// EnterWorktree ツールの実装。git worktree（同じリポジトリの別ブランチを、別ディレクトリに同時に
// チェックアウトする git の機能）を新しく作るか、既存の登録済み worktree に入り、セッションの作業場所をそこへ切り替える。
// メインの作業ディレクトリを汚さずに、隔離された場所で変更作業をするために使う。
// - 実際の作成・切り替え処理は Config.enterWorktree()（→ services/worktreeSessionService.ts）が担う。
// - 名前（slug）の検証は services/worktreeService.ts の validateWorktreeSlug()。
// - 対になるツール: exit-worktree.ts（ExitWorktree）。
// - lifecycle が 'owner' のセッションは worktree の後片付け（削除するかどうか）の責任を持ち、
//   'attached' のセッションは既存の worktree に入っただけなので削除しない。

// ---------------------------------------------------------------------------
// Parameters
// （パラメータ定義）
// ---------------------------------------------------------------------------

export interface EnterWorktreeParams {
  /** Optional name for the worktree. Must pass validateWorktreeSlug. （worktree の名前。省略可。validateWorktreeSlug の検証を通る必要がある） */
  name?: string;
  /** Existing registered Git worktree to enter instead of creating one. （新規作成せずに入る、既存の登録済み Git worktree のパス） */
  path?: string;
}

// ---------------------------------------------------------------------------
// Invocation
// （1 回のツール呼び出しを表すクラス）
// ---------------------------------------------------------------------------

class EnterWorktreeInvocation extends BaseToolInvocation<
  EnterWorktreeParams,
  ToolResult
> {
  constructor(
    params: EnterWorktreeParams,
    toolName: string,
    toolDisplayName: string,
    private config: Config,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    if (this.params.path) {
      return `Entering worktree: ${this.params.path}`;
    }
    return this.params.name
      ? `Creating worktree: ${this.params.name}`
      : 'Creating worktree';
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    // Check if already in a worktree session
    // すでに worktree セッション中かどうかを確認する。
    // 【補足】worktree 中に「新規作成」はできない（先に ExitWorktree が必要）。ただし path 指定で
    // 別の既存 worktree へ移ることは許可している。その場合、前の worktree は削除されずに残る。
    const activeWorktreeSettings = this.config.getWorktreeSettings();
    if (activeWorktreeSettings && !this.params.path) {
      return {
        llmContent:
          'Already in a worktree session. Pass path to switch into another existing worktree, or use ExitWorktree to leave first.',
        returnDisplay: 'Already in a worktree session.',
      };
    }

    // Generate a slug if no name provided
    // 名前が指定されていなければスラッグ（短い識別名）を生成する。
    // 【補足】例: "swift-owl-k3f9"。形容詞 + 名詞 + 36 進数のランダム 4 文字で、重複しにくく読みやすい名前にする。
    // `?.trim()` は name が undefined なら trim を呼ばずに undefined を返すオプショナルチェーン。
    let slug = this.params.name?.trim();
    if (!slug && !this.params.path) {
      const adjectives = ['swift', 'bright', 'calm', 'keen', 'bold'];
      const nouns = ['fox', 'owl', 'elm', 'oak', 'ray'];
      const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
      const noun = nouns[Math.floor(Math.random() * nouns.length)];
      const suffix = Math.random().toString(36).slice(2, 6);
      slug = `${adj}-${noun}-${suffix}`;
    }

    // Validate the slug
    // スラッグを検証する。
    // 【補足】validateWorktreeSlug は不正な名前なら例外を投げるので、try/catch でツールのエラー結果に変換する。
    // ツールは例外を投げずに error フィールド付きの結果を返すのが、このコードベースの流儀。
    try {
      if (slug) validateWorktreeSlug(slug);
    } catch (e: unknown) {
      return {
        llmContent: `Invalid worktree name: ${(e as Error).message}`,
        returnDisplay: `Error: ${(e as Error).message}`,
        error: {
          message: (e as Error).message,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }

    try {
      // 【補足】path 指定なら既存 worktree への接続（attach）、そうでなければ新規作成（create）を要求する。
      // `{ kind: 'attach', ... } | { kind: 'create', ... }` は判別可能ユニオン（discriminated union）で、
      // kind の値によって他のフィールドの型が決まる（Java の sealed interface + record に近い）。
      // `slug!` は「この分岐では slug が必ず設定済み」と型検査器に伝える非 null アサーション。
      const settings = await this.config.enterWorktree(
        this.params.path
          ? {
              kind: 'attach',
              path: this.params.path,
            }
          : {
              kind: 'create',
              name: slug!,
            },
      );

      // 【補足】以下は LLM 向けメッセージの部品。
      // - hookNote: WorktreeCreate フックで作られた worktree の場合に付ける注記。
      // - existedNote: 新規作成でも既存への接続でもない＝同名の worktree が既にあって再開した場合の注記。
      // - attachedNote: このセッションが後片付けの責任者（owner）でない場合、「worktree を削除しない」と明示する。
      // - exitGuidance: 抜け方の案内（owner なら終了時に保持/削除を選べる、attached なら "keep" で抜ける）。
      // - entryWarning: 入る際に発生した警告があれば末尾に付ける。
      const branchInfo = settings.worktreeBranch
        ? ` on branch ${settings.worktreeBranch}`
        : '';
      const hookNote = settings.hookBased ? ' (hook-based)' : '';
      const existedNote =
        !settings.enteredExisting && !settings.created
          ? ' (resumed existing worktree)'
          : '';
      const attachedNote =
        settings.lifecycle === 'owner'
          ? undefined
          : settings.enteredExisting
            ? 'This session entered an existing worktree and will never remove it.'
            : 'Lifecycle ownership could not be verified, so this session is attached and will never remove the worktree.';
      const exitGuidance =
        settings.lifecycle === 'owner'
          ? 'Use ExitWorktree to leave mid-session, or exit the session to choose whether to keep or remove it.'
          : 'Use ExitWorktree with action "keep" to return to the original directory, or exit the CLI normally to leave the worktree untouched.';
      const previousWorktreeNote = activeWorktreeSettings
        ? ` The previous worktree is preserved at ${activeWorktreeSettings.path}.`
        : '';
      const entryWarning = settings.entryWarning
        ? `\n\nWarning: ${settings.entryWarning}`
        : '';

      const action = settings.enteredExisting ? 'Entered' : 'Created';
      const message =
        `${action} worktree at ${settings.path}${branchInfo}${hookNote}${existedNote}.\n\n` +
        `The session is now working in the worktree. ` +
        `${attachedNote ? `${attachedNote} ` : ''}${exitGuidance}${previousWorktreeNote}` +
        entryWarning;
      return {
        llmContent: message,
        returnDisplay: `Worktree ${settings.enteredExisting ? 'entered' : 'created'} at ${settings.path}${branchInfo}`,
        toolUseResult: {
          worktreePath: settings.path,
          worktreeBranch: settings.worktreeBranch,
          message,
        },
      };
    } catch (e: unknown) {
      // 【補足】TS の catch 変数は unknown 型（何が投げられたか分からない）なので、Error かどうか確認してから message を使う。
      const errorMessage = e instanceof Error ? e.message : String(e);
      runLogger.warn(`Failed to create or enter worktree: ${errorMessage}`);
      return {
        llmContent: `Error creating or entering worktree: ${errorMessage}`,
        returnDisplay: 'Error creating or entering worktree.',
        error: {
          message: errorMessage,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Tool class
// （ツール本体の定義クラス）
// ---------------------------------------------------------------------------

// 【補足】Kind.SwitchMode はセッションの作業状態を切り替える種類のツールであることを示す（権限判定や UI 表示で使われる）。
// MODEL_ONLY_HINTS により、CodeMode のスクリプトからは呼べずモデルだけが呼べる。

export class EnterWorktreeTool extends BaseDeclarativeTool<
  EnterWorktreeParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = ENTER_WORKTREE_TOOL_NAME;

  constructor(private config: Config) {
    super(
      EnterWorktreeTool.Name,
      'Enter Worktree',
      'Creates an isolated git worktree, or enters an existing registered worktree, and switches the session into it. ' +
        'Use this to work on changes in isolation without affecting the main working directory.',
      Kind.SwitchMode,
      {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Optional name for the worktree. Each "/"-separated segment may contain only ' +
              'letters, digits, dots, underscores, and dashes; max 64 chars total. ' +
              'A random name is generated if not provided.',
          },
          path: {
            type: 'string',
            description:
              'Path to an existing registered Git worktree to enter instead of creating a new one. ' +
              'Mutually exclusive with name.',
          },
        },
      },
    );
  }

  // 【補足】JSON Schema では表現しにくい追加検証。name と path の同時指定禁止、空の path 禁止、name の形式チェック。
  // ここでエラー文字列を返すと execute() は呼ばれず、そのメッセージが LLM に返る。
  protected override validateToolParamValues(
    params: EnterWorktreeParams,
  ): string | null {
    if (params.name !== undefined && params.path !== undefined) {
      return 'Provide at most one of name or path, not both.';
    }
    if (params.path !== undefined && params.path.trim().length === 0) {
      return 'Worktree path must not be empty.';
    }
    if (params.name) {
      try {
        validateWorktreeSlug(params.name);
      } catch (e: unknown) {
        return (e as Error).message;
      }
    }
    return null;
  }

  protected createInvocation(
    params: EnterWorktreeParams,
    toolName: string,
    toolDisplayName: string,
  ): EnterWorktreeInvocation {
    return new EnterWorktreeInvocation(
      params,
      toolName,
      toolDisplayName,
      this.config,
    );
  }
}
