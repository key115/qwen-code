/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PermissionMode } from '../permissions/manager/decision/index.js';

// 【補足】このファイルの役割: ステータスライン機能の型定義。
// - StatusLineConfig: settings.json の `statusLine` 設定の形
// - StatusLineCommandInput: 外部コマンドへ stdin で渡す JSON の形（外部スクリプトとの「契約」）
// 値の組み立ては buildStatusLineInput.ts、コマンド実行は executeStatusLineCommand.ts が担当する。
// `import type` は型だけを取り込む構文で、コンパイル後の JS からは消える（実行時の依存にならない）。

/**
 * StatusLine settings as stored in settings.json.
 *
 * Example:
 * ```json
 * {
 *   "statusLine": {
 *     "type": "command",
 *     "command": "/home/alice/abc/statusline.sh",
 *     "padding": 2
 *   }
 * }
 * ```
 * Here `/home/alice/abc` is an example resolved user config root.
 *
 * 日本語
 * settings.json に保存されるステータスライン設定。
 * 上の例の `/home/alice/abc` は、解決済みのユーザー設定ルートの一例。
 * 【補足】`type: 'command'` は文字列リテラル型で、値は 'command' しか許されない
 * （将来別の種類を追加するときのための判別用フィールド）。`command` はシェルで実行されるコマンド文字列、
 * `padding` は表示時の左右余白（文字数）【推測】。
 */
export interface StatusLineConfig {
  type: 'command';
  command: string;
  padding?: number;
}

/**
 * The rich JSON object piped to the statusline command's stdin.
 *
 * Every optional field is omitted entirely when its source has no value —
 * never emitted as an empty string, zero, or null placeholder. Scripts can
 * therefore rely on `// empty` style jq fallbacks.
 *
 * The field list documented to the `statusline-setup` agent
 * (`../agents/builtin/statusline-setup-agent.ts`) must stay in sync with what
 * `buildStatusLineInput` actually produces; a contract test enforces both
 * directions.
 *
 * 日本語
 * ステータスラインコマンドの stdin に流し込む、情報量の多い JSON オブジェクト。
 *
 * 任意フィールドは、元データに値が無い場合はキーごと省略する。空文字・0・null を
 * 埋め草として出力することはない。そのためスクリプト側は jq の `// empty` のような
 * フォールバック記法に頼ることができる。
 *
 * `statusline-setup` エージェント（`../agents/builtin/statusline-setup-agent.ts`）向けに
 * 文書化しているフィールド一覧は、`buildStatusLineInput` が実際に生成する内容と
 * 一致し続けなければならない。契約テスト（contract test）が両方向の一致を検証している。
 * 【補足】ここのフィールド名は外部スクリプトが読む公開仕様なので、名前を変えるとユーザーの
 * スクリプトが壊れる。【注意】context_window の used_percentage / remaining_percentage だけは
 * 例外的に null を出力しうる（buildStatusLineInput.ts 参照）。
 */
export interface StatusLineCommandInput {
  session_id: string;
  session_name?: string;
  cwd: string;
  /** Absolute path to this session's transcript JSONL file. （このセッションの会話記録 JSONL ファイルの絶対パス） */
  transcript_path?: string;
  /** Active permission mode, e.g. 'default' | 'plan' | 'acceptEdits'. （現在の権限モード。例: 'default' | 'plan' | 'acceptEdits'） */
  permission_mode?: PermissionMode;
  model: {
    id: string;
    display_name: string;
  };
  workspace: {
    current_dir: string;
    project_dir: string;
    added_dirs?: string[];
  };
  version?: string;
  cost?: {
    total_lines_added?: number;
    total_lines_removed?: number;
  };
  context_window?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    used_percentage?: number | null;
    remaining_percentage?: number | null;
  };
  vim?: {
    mode: string;
  };
  agent?: {
    name: string;
  };
  /**
   * Worktree session details. Only `name` and `path` are guaranteed — the
   * other three come from optional fields on the session's worktree settings
   * and are omitted rather than emitted as empty strings when unrecorded.
   *
   * 日本語
   * worktree セッションの詳細。必ず入るのは `name` と `path` だけで、
   * 残りの 3 つはセッションの worktree 設定の任意フィールドから取られ、
   * 記録されていない場合は空文字ではなくキーごと省略される。
   */
  worktree?: {
    name: string;
    path: string;
    branch?: string;
    original_cwd?: string;
    original_branch?: string;
  };
}
