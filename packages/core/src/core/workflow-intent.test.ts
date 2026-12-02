/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ToolMode } from '../tools/code-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import type { WorkflowAuthoringSurface } from '../skills/workflow-authoring-skill.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import {
  buildWorkflowSteeringNotice,
  detectUltracodeKeyword,
  detectWorkflowKeyword,
  resolveWorkflowIntent,
} from './workflow-intent.js';

// 【補足】このファイルの役割: workflow-intent.ts のユニットテスト（DW03 はテスト仕様上の識別子【推測】）。
// ユーザー入力に "workflow" / "ultracode" キーワードがあるとき、モデルに Workflow ツールの利用を促す
// <system-reminder> を作る処理について、
// 1. キーワード検出の厳密な規則（引用・コード・括弧内やパス・拡張子の一部は除外）
// 2. 機能が使えない・設定読み取りに失敗した場合に何もしない（フェイルクローズ）こと
// 3. ツールの提示方法（surface）・nameOnly 設定に応じた文面の違い
// を検証する。本体の resolveWorkflowIntent() は packages/core/src/core/client.ts や
// packages/cli/src/acp-integration/session/Session.ts から送信前に呼ばれる。

// 【補足】'WORKFLOW_INTENT' タグのデバッグロガーの debug() だけを差し替えるモック。
// vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// ファクトリ内で使う変数は vi.hoisted() で同じく先に作っておく必要がある。
// importOriginal で本物のモジュールを読み込み、createDebugLogger だけを部分的に上書きしている。
const logDebug = vi.hoisted(() => vi.fn());
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => ({
      ...actual.createDebugLogger(tag),
      ...(tag === 'WORKFLOW_INTENT' ? { debug: logDebug } : {}),
    }),
  };
});

// 【補足】テストごとにログ呼び出し記録を消し、前のテストの呼び出しが混ざらないようにする。
beforeEach(() => logDebug.mockClear());

// 【補足】テスト用の Config とツールレジストリの偽物を作るファクトリ。各オプションの意味:
//   enabled / keywordEnabled : ワークフロー機能・キーワード起動の設定
//   nameOnly                 : 保存済みワークフローの実行のみ許可するモード
//   names                    : レジストリに登録済みのツール名（既定は Workflow と Skill）
//   deferred / revealed      : ToolSearch の背後に隠れている（遅延）ツール名 / そのうち既に公開済みのツール名
//   surface                  : Workflow ツールが記録しているワークフロー作成スキルの提示方法
//   lazy                     : ツールが未生成（getTool が undefined）の状態を再現する
//   toolMode                 : ツール呼び出し方式（Direct / CodeModeOnly 等）
// `as unknown as Config` は必要なメソッドだけを持つオブジェクトを Config 型として扱うための二重キャスト。
function fixture(
  options: {
    enabled?: boolean;
    keywordEnabled?: boolean;
    nameOnly?: boolean;
    names?: string[];
    deferred?: string[];
    revealed?: string[];
    surface?: WorkflowAuthoringSurface;
    lazy?: boolean;
    toolMode?: ToolMode;
  } = {},
) {
  const names = options.names ?? [ToolNames.WORKFLOW, ToolNames.SKILL];
  const getTool = vi.fn(() =>
    options.lazy
      ? undefined
      : { authoringSurface: options.surface ?? 'pointer' },
  );
  const registry = {
    getAllToolNames: () => names,
    getTool,
    isPermissionDeferred: (name: string) => options.deferred?.includes(name),
    isDeferredToolRevealed: (name: string) => options.revealed?.includes(name),
    ensureTool: vi.fn(),
  };
  const config = {
    isWorkflowsEnabled: () => options.enabled ?? true,
    getWorkflowKeywordTriggerEnabled: () => options.keywordEnabled ?? true,
    isWorkflowNameOnly: () => options.nameOnly ?? false,
    getToolRegistry: () => registry,
    getVisibleTools: () => new Set(),
    getToolMode: () => options.toolMode ?? ToolMode.Direct,
    getSkillManager: () => ({}),
    getDisabledSkillLevels: () => new Set(),
    isSkillEnabled: () => true,
  } as unknown as Config;
  return { config, registry };
}

describe('DW03: keyword matching', () => {
  // 【補足】"workflow" は従来互換の緩い規則: 大文字小文字無視・前後の記号は除去して単語単位で一致。
  // 'workflows' や 'my-workflow-runner' のように別の単語の一部なら一致しない。
  it.each([
    ['workflow', true],
    ['WORKFLOW: audit', true],
    ['(workflow)?', true],
    ['workflows', false],
    ['workflow2', false],
    ['my-workflow-runner', false],
    ['', false],
  ])('retains the workflow compatibility rule: %s', (text, expected) => {
    expect(detectWorkflowKeyword(text)).toBe(expected);
  });

  // Frozen behavioral cases, not a runtime dependency on another CLI.
  //
  // 日本語
  // 動作を固定したテストケースで、別の CLI を実行時の依存先にしているわけではありません。
  const ultracodeCases: Array<[string, string, boolean]> = [
    ['plain', 'ultracode', true],
    ['case', 'ULTRACODE: audit', true],
    ['sentence', 'Please ultracode audit this.', true],
    ['workflow-is-not-keyword', 'use a workflow', false],
    ['word-suffix', 'ultracodes', false],
    ['word-prefix', 'xultracode', false],
    ['underscore-before', '_ultracode', false],
    ['underscore-after', 'ultracode_task', false],
    ['digit-before', '7ultracode', false],
    ['digit-after', 'ultracode7', false],
    ['hyphen-before', 'x-ultracode', false],
    ['hyphen-after', 'ultracode-task', false],
    ['hyphen-separated', '- ultracode', true],
    ['non-ascii-han', '中文ultracode中文', true],
    ['non-ascii-latin', 'éultracodeé', true],
    ['single-quoted', "'ultracode'", false],
    ['double-quoted', '"ultracode"', false],
    ['inline-code', '`ultracode`', false],
    ['fenced', '```\nultracode\n```', false],
    ['unclosed-single', "'ultracode", true],
    ['unclosed-double', '"ultracode', true],
    ['unclosed-backtick', '`ultracode', true],
    ['unclosed-fence', '```\nultracode', true],
    ['parentheses', '(ultracode)', false],
    ['brackets', '[ultracode]', false],
    ['braces', '{ultracode}', false],
    ['angle', '<ultracode>', false],
    ['angle-space', '< ultracode >', true],
    ['unclosed-parenthesis', '(ultracode', true],
    ['unclosed-bracket', '[ultracode', true],
    ['unclosed-brace', '{ultracode', true],
    ['apostrophe-word', "don't ultracode this", true],
    ['apostrophe-suffix', "'ultracode's", true],
    ['slash-command', '/say ultracode', false],
    ['slash-before', 'read /ultracode', false],
    ['backslash-before', 'read \\ultracode', false],
    ['slash-after', 'ultracode/file', false],
    ['backslash-after', 'ultracode\\file', false],
    ['question-after', 'ultracode?', false],
    ['dot-extension', 'ultracode.js', false],
    ['dot-underscore', 'ultracode._', false],
    ['dot-digit', 'ultracode.1', false],
    ['dot-non-ascii', 'ultracode.中文', false],
    ['dot-ending', 'ultracode.', true],
    ['dot-space', 'ultracode. audit', true],
    ['dot-before', '.ultracode', true],
    ['colon-ending', 'ultracode: audit', true],
    ['quoted-and-bare', '`ultracode` then ultracode', true],
    ['leading-space-slash-helper-only', ' /say ultracode', true],
  ];
  // 【補足】上の表の読み方: [ケース名, 入力, 期待値]。"ultracode" は次の場合に一致しない:
  // 単語の一部（前後が文字・数字・_・-）、引用符・バッククォート・コードブロック・括弧・<タグ> で閉じた範囲内、
  // スラッシュコマンドやパスの一部（/ や \ の前後）、拡張子や ? が続く場合。
  // ただし閉じていない引用・括弧や、非 ASCII 文字（漢字・アクセント付き文字）に接している場合は一致する。
  // 先頭が空白の ' /say ultracode' はスラッシュコマンドとして扱われないので一致する。

  it.each(ultracodeCases)('%s', (_id, text, expected) => {
    expect(detectUltracodeKeyword(text)).toBe(expected);
  });

  // 【補足】閉じた括弧が大量（4096 個）にあっても正しく判定できること（性能・正しさの確認）。
  // 括弧内のキーワードは無視され、括弧の外の前後にあるキーワードは検出される。
  it('handles many closed spans and a keyword before or after them', () => {
    const quoted = '(ultracode) '.repeat(4096);
    expect(detectUltracodeKeyword(quoted)).toBe(false);
    expect(detectUltracodeKeyword(`${quoted}ultracode`)).toBe(true);
    expect(detectUltracodeKeyword(`ultracode ${quoted}`)).toBe(true);
  });
});

describe('DW03: workflow intent capability', () => {
  // 【補足】ツールレジストリ取得が例外を投げても null（リマインダー無し）を返し、デバッグログには例外を記録するが、
  // ユーザーの入力本文はログに出さない（プライバシー保護）ことを確認する。
  // vi.spyOn(obj, 'method').mockImplementation(...) は既存メソッドを差し替えるスパイ（Mockito の spy + doThrow に近い）。
  it('traces a failed capability read without logging the human text', () => {
    const { config } = fixture();
    const error = new Error('registry unavailable');
    vi.spyOn(config, 'getToolRegistry').mockImplementation(() => {
      throw error;
    });
    const text = 'ultracode private human text';
    expect(resolveWorkflowIntent(config, { text })).toBeNull();
    expect(logDebug).toHaveBeenCalledWith(
      'Workflow keyword intent unavailable:',
      error,
    );
    expect(JSON.stringify(logDebug.mock.calls)).not.toContain(text);
  });
  // 【補足】入力が無い・空白のみ・キーワードを含まない場合は null を返すこと。
  it('requires an explicit nonempty human input', () => {
    const { config } = fixture();
    expect(resolveWorkflowIntent(config, undefined)).toBeNull();
    expect(resolveWorkflowIntent(config, { text: '  ' })).toBeNull();
    expect(
      resolveWorkflowIntent(config, { text: 'ordinary request' }),
    ).toBeNull();
  });

  it.each([
    { enabled: false },
    { keywordEnabled: false },
    { names: [] },
    { names: [ToolNames.SKILL] },
    // 【補足】上の各設定: 機能無効・キーワード起動無効・ツールが 1 つも無い・Workflow ツールが無い。
    // いずれの場合もキーワードがあっても案内しない（使えないツールを勧めない）。
  ])('fails closed when the capability is unavailable: %j', (options) => {
    const { config } = fixture(options);
    expect(resolveWorkflowIntent(config, { text: 'ultracode' })).toBeNull();
  });

  // 【補足】サブエージェント内の実行（subagentNameContext.run() で AsyncLocalStorage に名前がある状態）では、
  // 入力に ultracode が含まれていても人間の入力とはみなさず null を返すこと。
  it('does not turn a subagent request into a human main turn', () => {
    const { config } = fixture();
    expect(
      subagentNameContext.run('child', () =>
        resolveWorkflowIntent(config, { text: 'ultracode' }),
      ),
    ).toBeNull();
  });

  // 【補足】レジストリのメソッドが失敗したら推測で案内せず null を返すこと。
  // `as const` は配列をリテラル型のタプルとして扱わせ、spyOn にメソッド名として渡せるようにする。
  it.each(['getAllToolNames', 'getTool'] as const)(
    'does not guess after %s fails',
    (method) => {
      const { config, registry } = fixture();
      vi.spyOn(registry, method).mockImplementation(() => {
        throw new Error('unavailable');
      });
      expect(resolveWorkflowIntent(config, { text: 'ultracode' })).toBeNull();
    },
  );

  // 【補足】nameOnly 設定の読み取りが失敗した場合、制限を外して（スクリプト作成を促す文面で）案内するのではなく
  // null を返すこと。制限の取りこぼしを防ぐフェイルクローズ。
  it('does not lose a name-only lock when its read fails', () => {
    const { config } = fixture({ nameOnly: true });
    vi.spyOn(config, 'isWorkflowNameOnly').mockImplementation(() => {
      throw new Error('unavailable');
    });
    expect(resolveWorkflowIntent(config, { text: 'workflow' })).toBeNull();
  });

  // 【補足】両方のキーワードがある場合は ultracode を優先し、リマインダーは 1 つの <system-reminder> だけ、
  // かつ入力オブジェクト（Object.freeze で凍結）を書き換えないこと。
  it('chooses ultracode when both words occur, without mutating the source', () => {
    const { config } = fixture();
    const input = Object.freeze({ text: 'workflow and ultracode' });
    const intent = resolveWorkflowIntent(config, input);
    expect(intent?.trigger).toBe('ultracode');
    expect(intent?.reminder).toContain('"ultracode" keyword');
    expect(intent?.reminder.match(/<system-reminder>/g)).toHaveLength(1);
    expect(input.text).toBe('workflow and ultracode');
  });

  // 【補足】Workflow ツールが ToolSearch の背後に隠れている（deferred）場合、呼び出すには tool_search と
  // tool_call の両方が必要。どちらかが欠けていれば案内しないこと。
  it.each([[], [ToolNames.TOOL_SEARCH], [ToolNames.TOOL_CALL]])(
    'requires both hidden-tool bridge halves: %j',
    (...halves: string[]) => {
      const { config } = fixture({
        names: [ToolNames.WORKFLOW, ...halves],
        deferred: [ToolNames.WORKFLOW],
      });
      expect(resolveWorkflowIntent(config, { text: 'workflow' })).toBeNull();
    },
  );

  // 【補足】両方揃っていれば、案内文に `tool_search` と `tool_call` の使い方を含めること。
  // また判定のためにツールを生成（ensureTool）しないこと（遅延生成のコストを無駄に発生させない）。
  it('names both bridge halves when a lazy Workflow is hidden', () => {
    const { config, registry } = fixture({
      names: [ToolNames.WORKFLOW, ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL],
      deferred: [ToolNames.WORKFLOW],
      lazy: true,
    });
    const notice = resolveWorkflowIntent(config, { text: 'workflow' });
    expect(notice?.reminder).toContain('`tool_search`');
    expect(notice?.reminder).toContain('`tool_call`');
    expect(registry.ensureTool).not.toHaveBeenCalled();
  });

  // 【補足】隠れていたツールがすでに公開済み（revealed）なら直接呼べるので、tool_call 経由の案内を付けないこと。
  it('allows a revealed tool without suggesting an unavailable bridge', () => {
    const { config } = fixture({
      deferred: [ToolNames.WORKFLOW],
      revealed: [ToolNames.WORKFLOW],
    });
    const intent = resolveWorkflowIntent(config, { text: 'workflow' });
    expect(intent).not.toBeNull();
    expect(intent?.reminder).not.toContain('`tool_call`');
  });

  // 【補足】CodeModeOnly モード（exec ツール経由でツールを呼ぶ方式）では、Direct モード用の tool_call を案内しないこと。
  it('keeps the CodeModeOnly route instead of naming the Direct bridge', () => {
    const { config } = fixture({
      toolMode: ToolMode.CodeModeOnly,
      names: [ToolNames.WORKFLOW, ToolNames.EXEC],
      deferred: [ToolNames.WORKFLOW],
    });
    const intent = resolveWorkflowIntent(config, { text: 'workflow' });
    expect(intent).not.toBeNull();
    expect(intent?.reminder).not.toContain('`tool_call`');
  });

  it.each([
    'pointer',
    'pointer-via-tool-search',
    'inline',
    'withheld',
    // 【補足】surface（作成スキルの提示方法）ごとの文面: 'pointer' 系なら「スクリプトを書く前に
    // workflow-authoring スキルを読み込め」と案内し、'pointer-via-tool-search' ではスキルツールが隠れている旨も足す。
    // どの場合もスキル本文（'# Workflow authoring'）そのものは埋め込まない。
  ] as const)('uses the recorded authoring surface: %s', (surface) => {
    const { config } = fixture({ surface });
    const reminder = resolveWorkflowIntent(config, {
      text: 'workflow',
    })?.reminder;
    expect(reminder).toBeDefined();
    expect(reminder?.includes('load the `workflow-authoring`')).toBe(
      surface === 'pointer' || surface === 'pointer-via-tool-search',
    );
    expect(reminder?.includes('If the Skill tool')).toBe(
      surface === 'pointer-via-tool-search',
    );
    expect(reminder).not.toContain('# Workflow authoring');
  });

  // 【補足】ツールが未生成でも、ツールを生成せずに設定から surface を求めて案内できること。
  it('resolves a registered lazy tool surface without constructing it', () => {
    const { config, registry } = fixture({ lazy: true });
    expect(
      resolveWorkflowIntent(config, { text: 'ultracode' })?.reminder,
    ).toContain('load the `workflow-authoring`');
    expect(registry.ensureTool).not.toHaveBeenCalled();
  });

  it.each([
    'pointer',
    'pointer-via-tool-search',
    'inline',
    'withheld',
  ] as const)(
    // 【補足】nameOnly ではどの surface でも「{ name, args } で名前付きワークフローを実行」とだけ案内し、
    // スクリプト作成や作成スキルには触れないこと。
    'name-only never asks for a script or authoring skill: %s',
    (surface) => {
      const { config } = fixture({ surface, nameOnly: true });
      const reminder = resolveWorkflowIntent(config, {
        text: 'workflow',
      })?.reminder;
      expect(reminder).toContain('{ name, args }');
      expect(reminder).toContain('do not write a workflow script');
      expect(reminder).not.toContain('author a script');
      expect(reminder).not.toContain('workflow-authoring');
    },
  );

  // 【補足】案内は強制ではなく「適さなければ通常どおり進めよ（proceed normally）」という柔らかい促しであること。
  it('keeps the reminder a soft nudge', () => {
    expect(buildWorkflowSteeringNotice()).toContain('proceed normally');
  });
});
