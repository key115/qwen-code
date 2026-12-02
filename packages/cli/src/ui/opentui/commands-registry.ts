/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Full-parity slash-command registry for the OpenTUI renderer (PR1 slice 5).
 *
 * Two registrations, both checked against the ORIGINAL sources:
 *
 * 1. Dialog routing — `routeDialogToOpenTui` maps every dialog kind the
 *    original commands can return (`OpenDialogActionReturn['dialog']`,
 *    ui/commands/types.ts) onto the OpenTUI dialog family, mirroring the
 *    `actions.open*` switch in ui/hooks/slashCommandProcessor.ts. The
 *    model-family dialogs all land on OpenTuiModelDialog (dialogs-model.tsx)
 *    with the mode the ink ModelDialog receives; `/resume <id>` and
 *    `/branch` are host actions (handleResume / handleBranch), never dialogs.
 *
 * 2. Command routes — one entry per built-in command module registered by
 *    services/BuiltinCommandLoader.ts. Each entry lists the
 *    action-result kinds the command can produce and the dialogs it opens,
 *    so the OpenTUI dispatcher covers every built-in command the ink TUI
 *    does. `commands-registry.test.ts` cross-checks names, aliases, and
 *    gates against the real command objects.
 *
 * 日本語
 * OpenTUI レンダラー向けの、ink 版と完全に同等（full-parity）なスラッシュコマンド登録表（PR1 スライス 5）。
 *
 * 登録は 2 種類あり、どちらも「オリジナルのソース」と照合されている:
 *
 * 1. ダイアログのルーティング — `routeDialogToOpenTui` は、オリジナルのコマンドが返しうる
 *    すべてのダイアログ種別（`OpenDialogActionReturn['dialog']`、ui/commands/types.ts）を
 *    OpenTUI のダイアログ群に対応付ける。ui/hooks/slashCommandProcessor.ts の
 *    `actions.open*` の switch を写したもの。モデル系ダイアログはすべて
 *    OpenTuiModelDialog（dialogs-model.tsx）に、ink の ModelDialog が受け取るのと同じ
 *    mode 付きで着地する。`/resume <id>` と `/branch` はホスト側アクション
 *    （handleResume / handleBranch）であり、ダイアログにはならない。
 *
 * 2. コマンドのルート — services/BuiltinCommandLoader.ts が登録する組み込みコマンド
 *    モジュールごとに 1 エントリ。各エントリはそのコマンドが生み出しうる
 *    アクション結果の種別と、開くダイアログを列挙する。これにより OpenTUI の
 *    ディスパッチャーが ink TUI と同じ組み込みコマンドをすべてカバーできる。
 *    `commands-registry.test.ts` が名前・別名・ゲートを実際のコマンドオブジェクトと突き合わせる。
 */

// 【補足】このファイルの役割:
// OpenTUI 版のスラッシュコマンド処理で「コマンドが返したダイアログ要求を、どの OpenTUI
// ダイアログで開くか」を決める変換表と、組み込みコマンドの一覧（仕様表）を持つ。
// - routeDialogToOpenTui は commands-dispatch.ts（`case 'dialog'` 処理）から呼ばれ、
//   戻り値 OpenTuiDialogRequest は opentui-dialog-mount.tsx が実際のダイアログ部品に割り当てる。
// - OPEN_TUI_COMMAND_ROUTES / commandRouteFor は実行時には使われず、
//   主に commands-registry.test.ts のパリティ検証で参照される（【推測】ドキュメント兼テスト用の仕様表）。
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import type { OpenDialogActionReturn } from '../commands/types.js';
import type { ModelDialogMode } from './dialogs-model.js';

/** Every dialog kind an original slash command can request. （オリジナルのスラッシュコマンドが要求しうる全ダイアログ種別） */
// 【補足】`X['dialog']` はインデックスアクセス型（indexed access type）で、
// インターフェース X の dialog プロパティの型（文字列リテラルのユニオン）を取り出す。
export type InkDialogKind = OpenDialogActionReturn['dialog'];

/** The OpenTUI dialog a routed dialog request opens. （ルーティングされたダイアログ要求が開く OpenTUI ダイアログ） */
// 【補足】`dialog` フィールドを判別子とする判別可能ユニオン（discriminated union）。
// Java の sealed interface + record に近く、`dialog` の値で絞り込むと
// その分岐で使えるフィールド（mode, matchedSessions など）が型レベルで確定する。
export type OpenTuiDialogRequest =
  | { dialog: 'help' }
  | { dialog: 'theme' }
  | { dialog: 'editor' }
  | { dialog: 'settings' }
  | { dialog: 'statusline' }
  | { dialog: 'memory' }
  | { dialog: 'auth'; initialError?: string; openedViaCommand?: boolean }
  | { dialog: 'trust' }
  | { dialog: 'permissions' }
  | { dialog: 'approval-mode' }
  | { dialog: 'effort' }
  | { dialog: 'output-style' }
  | { dialog: 'delete' }
  | { dialog: 'resume'; matchedSessions?: SessionListItem[] }
  | { dialog: 'extensions_manage' }
  | { dialog: 'hooks' }
  | { dialog: 'mcp' }
  | { dialog: 'rewind' }
  | { dialog: 'diff' }
  | { dialog: 'stats' }
  | { dialog: 'arena'; mode: 'start' | 'select' | 'stop' | 'status' }
  | { dialog: 'subagent_create' }
  | { dialog: 'subagent_list' }
  | { dialog: 'skills_manage' }
  | {
      dialog: 'model';
      mode: ModelDialogMode;
      persistScope?: 'workspace' | 'user';
    };

/**
 * Parity of the `case 'dialog'` switch in ui/hooks/slashCommandProcessor.ts:
 * every dialog kind maps to exactly the dialog (and mode) the ink actions
 * open. Exhaustive — a new dialog kind fails the `never` check at compile
 * time.
 *
 * 日本語
 * ui/hooks/slashCommandProcessor.ts の `case 'dialog'` の switch と同等の処理:
 * すべてのダイアログ種別を、ink のアクションが開くのとまったく同じダイアログ（と mode）に
 * 対応付ける。網羅的（exhaustive）であり、新しいダイアログ種別が追加されると
 * `never` チェックによりコンパイル時にエラーになる。
 *
 * 【補足】呼び出し元: commands-dispatch.ts のダイアログ結果処理（`request: routeDialogToOpenTui(result)`）。
 * モデル系（model / fast-model / voice-model 等）は mode を変えて同じ 'model' ダイアログに集約される。
 * `...(cond ? { persistScope } : {})` は条件付きでプロパティを足すイディオムで、
 * persistScope が未指定ならキー自体を持たないオブジェクトになる。
 */
export function routeDialogToOpenTui(
  result: OpenDialogActionReturn,
): OpenTuiDialogRequest {
  const dialog = result.dialog;
  switch (dialog) {
    case 'help':
      return { dialog: 'help' };
    case 'theme':
      return { dialog: 'theme' };
    case 'editor':
      return { dialog: 'editor' };
    case 'settings':
      return { dialog: 'settings' };
    case 'statusline':
      return { dialog: 'statusline' };
    case 'memory':
      return { dialog: 'memory' };
    case 'auth':
      // ink records the /auth result only when the command opened the dialog
      // (useAuth's openedViaCommandRef), never for the boot auth-error open.
      // ink は /auth の結果を、コマンドがダイアログを開いた場合（useAuth の openedViaCommandRef）
      // にだけ記録し、起動時の認証エラーで開いた場合には記録しない。
      return { dialog: 'auth', openedViaCommand: true };
    case 'trust':
      return { dialog: 'trust' };
    case 'permissions':
      return { dialog: 'permissions' };
    case 'approval-mode':
      return { dialog: 'approval-mode' };
    case 'effort':
      return { dialog: 'effort' };
    case 'output-style':
      return { dialog: 'output-style' };
    case 'delete':
      return { dialog: 'delete' };
    case 'resume':
      return result.matchedSessions
        ? { dialog: 'resume', matchedSessions: result.matchedSessions }
        : { dialog: 'resume' };
    case 'branch':
      // Never reached: commands-dispatch intercepts dialog-branch as a host
      // action (handleBranch) before routing. A compile-time exclusion is
      // not expressible — OpenDialogActionReturn is one interface with a
      // union dialog field — so fail loudly if a refactor ever drops the
      // interception instead of returning a request nothing can render.
      //
      // 日本語
      // ここには到達しない: commands-dispatch がルーティング前に dialog-branch を
      // ホストアクション（handleBranch）として横取りする。コンパイル時に除外することは
      // 表現できない — OpenDialogActionReturn は dialog フィールドがユニオン型の単一
      // インターフェースだから — ので、リファクタリングで横取りが消えた場合に
      // 何も描画できない要求を返すのではなく、明示的に例外を投げて気付けるようにしている。
      throw new Error(
        "'/branch' is a host action (handleBranch) and must not route to a dialog",
      );
    case 'extensions_manage':
      return { dialog: 'extensions_manage' };
    case 'hooks':
      return { dialog: 'hooks' };
    case 'mcp':
      return { dialog: 'mcp' };
    case 'rewind':
      return { dialog: 'rewind' };
    case 'diff':
      return { dialog: 'diff' };
    case 'stats':
      return { dialog: 'stats' };
    case 'arena_start':
      return { dialog: 'arena', mode: 'start' };
    case 'arena_select':
      return { dialog: 'arena', mode: 'select' };
    case 'arena_stop':
      return { dialog: 'arena', mode: 'stop' };
    case 'arena_status':
      return { dialog: 'arena', mode: 'status' };
    case 'subagent_create':
      return { dialog: 'subagent_create' };
    case 'subagent_list':
      return { dialog: 'subagent_list' };
    case 'skills_manage':
      return { dialog: 'skills_manage' };
    case 'model':
      return {
        dialog: 'model',
        mode: 'primary',
        ...(result.persistScope ? { persistScope: result.persistScope } : {}),
      };
    case 'advisor-model':
      return { dialog: 'model', mode: 'advisor' };
    case 'fast-model':
      return {
        dialog: 'model',
        mode: 'fast',
        ...(result.persistScope ? { persistScope: result.persistScope } : {}),
      };
    case 'voice-model':
      return {
        dialog: 'model',
        mode: 'voice',
        ...(result.persistScope ? { persistScope: result.persistScope } : {}),
      };
    case 'vision-model':
      return {
        dialog: 'model',
        mode: 'vision',
        ...(result.persistScope ? { persistScope: result.persistScope } : {}),
      };
    case 'compaction-model':
      return {
        dialog: 'model',
        mode: 'compaction',
        ...(result.persistScope ? { persistScope: result.persistScope } : {}),
      };
    case 'image-model':
      return {
        dialog: 'model',
        mode: 'image',
        ...(result.persistScope ? { persistScope: result.persistScope } : {}),
      };
    default: {
      // 【補足】網羅性チェック: 全 case を処理済みなら dialog の型は never に絞り込まれる。
      // 新しい種別が増えて case が漏れると、ここで「never に代入できない」コンパイルエラーになる。
      const unhandled: never = dialog;
      throw new Error(`Unhandled slash command dialog: ${unhandled}`);
    }
  }
}

/** Action-result kinds the original commands can produce. （オリジナルのコマンドが生み出しうるアクション結果の種別） */
// 【補足】各値は ui/commands/types.ts の SlashCommandActionReturn の `type` に対応する
// （'none' はコマンドが何も返さない場合）。commands-dispatch.ts がこの種別ごとに分岐処理する。
export type SlashResultKind =
  | 'none'
  | 'message'
  | 'dialog'
  | 'quit'
  | 'tool'
  | 'submit_prompt'
  | 'load_history'
  | 'confirm_shell_commands'
  | 'confirm_action'
  | 'goal_control'
  | 'stream_messages';

/** Config-based gates mirrored from services/BuiltinCommandLoader.ts. （services/BuiltinCommandLoader.ts から写した、設定に基づくゲート条件） */
// 【補足】ゲートは「設定によってはそのコマンド自体が登録されない」条件を表す
// （例: 'lsp' は LSP 有効時のみ、'folder-trust' はフォルダ信頼機能有効時のみ /trust を登録）。
export type CommandGate =
  | 'workflows-or-mode'
  | 'managed-memory'
  | 'folder-trust'
  | 'lsp';

/** Route entry for one built-in command module. （組み込みコマンドモジュール 1 つ分のルートエントリ） */
// 【補足】`readonly` は再代入禁止（Java の final フィールドに近い）。`?:` は省略可能プロパティ。
export interface CommandRouteSpec {
  readonly name: string;
  readonly altNames?: readonly string[];
  /** Union of result kinds across the command and its subcommands. （コマンドとそのサブコマンド全体で生じる結果種別の和集合） */
  readonly results: readonly SlashResultKind[];
  /** Dialog kinds the command may open (subset of `results` ∋ 'dialog'). （コマンドが開きうるダイアログ種別。`results` に 'dialog' を含む場合の内訳） */
  readonly dialogs?: readonly InkDialogKind[];
  readonly gatedBy?: CommandGate;
}

/**
 * All built-in command modules, one entry each, in the registration order
 * of BuiltinCommandLoader.ts. `/status` is aboutCommand's canonical name
 * ('about' is the alias); names with subcommands list the union of the whole
 * command tree.
 *
 * 日本語
 * すべての組み込みコマンドモジュールを、BuiltinCommandLoader.ts の登録順に 1 つずつ列挙する。
 * `/status` は aboutCommand の正規名（'about' は別名）。サブコマンドを持つものは、
 * コマンドツリー全体の和集合を列挙している。
 */
export const OPEN_TUI_COMMAND_ROUTES: readonly CommandRouteSpec[] = [
  { name: 'upgrade', results: ['message'] },
  {
    name: 'logout',
    results: ['message', 'dialog'],
    dialogs: ['auth'],
  },
  { name: 'status', altNames: ['about'], results: ['none', 'message'] },
  {
    name: 'agents',
    results: ['dialog'],
    dialogs: ['subagent_create', 'subagent_list'],
  },
  { name: 'tasks', results: ['message'] },
  { name: 'workflows', results: ['message'], gatedBy: 'workflows-or-mode' },
  {
    name: 'arena',
    results: ['dialog', 'message', 'confirm_action'],
    dialogs: ['arena_start', 'arena_select', 'arena_stop', 'arena_status'],
  },
  {
    name: 'approval-mode',
    results: ['dialog', 'message'],
    dialogs: ['approval-mode'],
  },
  {
    name: 'advisor',
    results: ['dialog', 'message'],
    dialogs: ['advisor-model'],
  },
  {
    name: 'auth',
    altNames: ['connect', 'login'],
    results: ['dialog', 'message'],
    dialogs: ['auth'],
  },
  // /branch returns a dialog-kind result but no renderer opens a dialog for
  // it — both ink and OpenTUI intercept it as a host action (handleBranch).
  // /branch は dialog 種別の結果を返すが、それに対してダイアログを開くレンダラーはない —
  // ink も OpenTUI もホストアクション（handleBranch）として横取りする。
  { name: 'branch', results: ['dialog', 'message'] },
  { name: 'btw', results: ['message'] },
  { name: 'fork', results: ['message'] },
  { name: 'bug', results: ['none'] },
  { name: 'cd', results: ['confirm_action', 'message'] },
  { name: 'clear', altNames: ['reset', 'new'], results: ['message'] },
  { name: 'commit', results: ['submit_prompt'] },
  {
    name: 'compress',
    altNames: ['summarize'],
    results: ['message', 'stream_messages'],
  },
  { name: 'compress-fast', results: ['message', 'stream_messages'] },
  { name: 'config', results: ['message'] },
  { name: 'context', results: ['message'] },
  { name: 'context-window', results: ['message'] },
  { name: 'curator', results: ['message'] },
  { name: 'copy', results: ['message'] },
  { name: 'diff', results: ['dialog', 'message'], dialogs: ['diff'] },
  { name: 'delete', results: ['dialog'], dialogs: ['delete'] },
  { name: 'docs', results: ['message'] },
  { name: 'doctor', results: ['message'] },
  { name: 'directory', altNames: ['dir'], results: ['message'] },
  { name: 'editor', results: ['dialog'], dialogs: ['editor'] },
  { name: 'effort', results: ['dialog', 'message'], dialogs: ['effort'] },
  { name: 'export', results: ['message'] },
  {
    name: 'extensions',
    results: ['dialog', 'message'],
    dialogs: ['extensions_manage'],
  },
  { name: 'help', altNames: ['?'], results: ['dialog'], dialogs: ['help'] },
  { name: 'history', results: ['message'] },
  { name: 'hooks', results: ['dialog', 'message'], dialogs: ['hooks'] },
  { name: 'ide', results: ['message'] },
  { name: 'import-config', results: ['message'] },
  { name: 'init', results: ['confirm_action', 'message', 'submit_prompt'] },
  { name: 'language', results: ['message'] },
  { name: 'learn', results: ['message', 'submit_prompt'] },
  { name: 'mcp', results: ['dialog', 'message'], dialogs: ['mcp'] },
  {
    name: 'dream',
    results: ['message', 'submit_prompt'],
    gatedBy: 'managed-memory',
  },
  { name: 'forget', results: ['message'], gatedBy: 'managed-memory' },
  { name: 'goal', results: ['goal_control', 'message'] },
  { name: 'memory', results: ['dialog', 'message'], dialogs: ['memory'] },
  {
    name: 'model',
    results: ['dialog', 'message', 'submit_prompt'],
    dialogs: [
      'model',
      'fast-model',
      'voice-model',
      'vision-model',
      'compaction-model',
      'image-model',
    ],
  },
  {
    name: 'output-style',
    results: ['dialog', 'message'],
    dialogs: ['output-style'],
  },
  { name: 'remember', results: ['message', 'submit_prompt'] },
  { name: 'plan', results: ['message', 'submit_prompt'] },
  { name: 'peers', results: ['message'] },
  { name: 'permissions', results: ['dialog'], dialogs: ['permissions'] },
  { name: 'pr', results: ['message'] },
  {
    name: 'trust',
    results: ['dialog'],
    dialogs: ['trust'],
    gatedBy: 'folder-trust',
  },
  { name: 'quit', altNames: ['exit'], results: ['quit'] },
  { name: 'recap', results: ['message'] },
  { name: 'reload-plugins', results: ['message'] },
  { name: 'rename', altNames: ['tag'], results: ['message'] },
  { name: 'restore', results: ['message', 'tool'] },
  {
    name: 'resume',
    altNames: ['continue'],
    results: ['dialog', 'message'],
    dialogs: ['resume'],
  },
  {
    name: 'rewind',
    altNames: ['rollback'],
    results: ['dialog'],
    dialogs: ['rewind'],
  },
  {
    name: 'skills',
    results: ['dialog', 'message'],
    dialogs: ['skills_manage'],
  },
  {
    name: 'stats',
    altNames: ['usage'],
    results: ['dialog', 'message'],
    dialogs: ['stats'],
  },
  { name: 'summary', results: ['message', 'stream_messages'] },
  { name: 'theme', results: ['dialog', 'message'], dialogs: ['theme'] },
  { name: 'tools', results: ['none'] },
  { name: 'settings', results: ['dialog'], dialogs: ['settings'] },
  { name: 'vim', results: ['message'] },
  { name: 'update', results: ['message'] },
  { name: 'voice', results: ['message'] },
  { name: 'setup-github', results: ['tool'] },
  { name: 'terminal-setup', results: ['message'] },
  { name: 'insight', results: ['message', 'stream_messages'] },
  {
    name: 'statusline',
    results: ['dialog', 'submit_prompt'],
    dialogs: ['statusline'],
  },
  { name: 'lsp', results: ['message'], gatedBy: 'lsp' },
];

/** Route lookup by canonical command name. （正規のコマンド名でルートを検索する。別名では見つからない） */
export function commandRouteFor(name: string): CommandRouteSpec | undefined {
  return OPEN_TUI_COMMAND_ROUTES.find((route) => route.name === name);
}
