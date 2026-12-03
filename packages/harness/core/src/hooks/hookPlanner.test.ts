/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - hookPlanner.ts の HookPlanner.createExecutionPlan() の単体テスト。
//   「あるフックイベントが起きたとき、登録済みフックのうちどれを・同期/非同期どちらで実行するか」
//   という実行計画（HookExecutionPlan）が正しく作られるかを検証する。
// - 主な検証観点:
//   1. エントリ単位の matcher（ツール名の正規表現・トリガー名）による絞り込み
//   2. 同一フックの重複除去（command / args / if などをキーにする）
//   3. フック設定ごとの `if` 条件（"Bash(git *)" など、ツール名＋引数パターン）による絞り込み
//   4. asyncRewake フックの同期/非同期振り分け（canConsumeRewake 引数）
//   5. インラインスキルのセッションフックのマージ
// - HookRegistry は本物を使わずモック化し、getHooksForEvent() の戻り値を各テストで差し替えて
//   「レジストリにこのフックが登録されている」状況を作る。プランナー単体のロジックだけを検証するため。
// - 本番では packages/harness/core/src/hooks/hookEventHandler.ts の各 fireXxxEvent() から計画作成が依頼される。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { HookPlanner } from './hookPlanner.js';
import type { HookRegistry, HookRegistryEntry } from './hookRegistry.js';
import { ConfigSource, HookEventName, HookType } from './types.js';
import { initializeShellParsers } from '../utils/shell-utils.js';

// Mock runLogger using vi.hoisted
// vi.hoisted を使って runLogger をモックする
const mockRunLogger = vi.hoisted(() => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

// 【補足】vi.mock() は import より先に評価される（ファイル先頭に巻き上げ＝hoist される）ため、
// モックの中で使う変数は vi.hoisted() で同じく先に作っておく必要がある。
// ここでは runLogger をモックにし、「重複除去したときに debug ログが出たか」を後で検証できるようにしている。
vi.mock('../utils/runLogger.js', () => ({
  runLogger: mockRunLogger,
}));

// 【補足】HookPlanner 全体のテスト。beforeEach で毎回モックをリセットし、テスト間で状態が漏れないようにする。
describe('HookPlanner', () => {
  let hookPlanner: HookPlanner;
  let mockHookRegistry: HookRegistry;

  // 【補足】モックの HookRegistry を作る。
  // - getHooksForEvent: 通常（設定ファイル由来など）のフック一覧。各テストで mockReturnValue により差し替える。
  // - getInlineSkillSessionHooksForEvent: インラインスキルのセッションフック。既定は空配列。
  // `as unknown as HookRegistry` は必要なメソッドだけを持つオブジェクトを HookRegistry 型として扱うための
  // 二段キャスト（Java の強制キャストに近いが、TypeScript では実行時チェックは一切行われない）。
  beforeEach(() => {
    vi.resetAllMocks();

    mockHookRegistry = {
      getHooksForEvent: vi.fn(),
      getInlineSkillSessionHooksForEvent: vi.fn().mockReturnValue([]),
    } as unknown as HookRegistry;

    hookPlanner = new HookPlanner(mockHookRegistry);
  });

  // 【補足】createExecutionPlan() の振る舞いをまとめて検証するグループ。
  describe('createExecutionPlan', () => {
    // 【補足】ImagePrepare（画像の前処理）イベントでも特別扱いされず、通常の計画ルールが適用されることを確認する。
    // it.each は同じテストを引数を変えて繰り返す仕組み（JUnit の @ParameterizedTest に相当）。%s に kind が入る。
    // - external: ソースを User に変えた外部フック → 同期実行に入る
    // - command : コマンド型フック → 同期実行に入る
    // - async   : エントリの async=true → asyncHookConfigs 側に入る
    // - session : getHooksForEvent は空で、インラインスキルのセッションフックとして渡す → マージされて同期実行に入る
    it.each(['external', 'command', 'async', 'session'])(
      'uses ordinary planning rules for ImagePrepare: %s',
      (kind) => {
        const entry: HookRegistryEntry = {
          config: { type: HookType.Runtime, internal: true, name: 'images', action: async () => {} },
          source: ConfigSource.System,
          eventName: HookEventName.ImagePrepare,
          enabled: true,
        };
        if (kind === 'external') entry.source = ConfigSource.User;
        if (kind === 'command') entry.config = { type: HookType.Command, command: 'echo' };
        if (kind === 'async') entry.async = true;
        if (kind === 'session') {
          entry.source = ConfigSource.User;
          vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
          vi.mocked(mockHookRegistry.getInlineSkillSessionHooksForEvent).mockReturnValue([entry]);
        } else {
          vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([entry]);
        }
        const plan = hookPlanner.createExecutionPlan(HookEventName.ImagePrepare);
        expect(plan).not.toBeNull();
        expect(plan!.hookConfigs).toEqual(kind === 'async' ? [] : [entry.config]);
        expect(plan!.asyncHookConfigs).toEqual(kind === 'async' ? [entry.config] : []);
      },
    );

    // 【補足】フックが 1 件も登録されていなければ、計画は null（＝何も実行しない）になることを確認する。
    it('should return empty plan when no hooks registered', () => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);

      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);

      expect(plan).toBeNull();
    });

    // 【補足】matcher の無いフックは全てのツールに合致し、登録順のまま計画に入ることを確認する。
    it('should create plan for hooks without matchers', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './hook1.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: './test-hook.sh',
          },
          source: ConfigSource.User,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);

      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(2);
      expect(plan!.hookConfigs[0].command).toBe('./hook1.sh');
      expect(plan!.hookConfigs[1].command).toBe('./test-hook.sh');
    });

    // 【補足】matcher 'EditTool' を持つフックと matcher 無しのフックが、toolName='EditTool' のとき両方選ばれることを確認する。
    it('should filter hooks by tool name matcher', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './edit_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          matcher: 'EditTool',
          enabled: true,
        },
        {
          config: { type: HookType.Command, command: './general_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      // EditTool のコンテキストでテストする
      // Test with EditTool context
      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
        toolName: 'EditTool',
      });

      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(2); // Both should match (one specific, one general) （特定ツール向けと汎用の両方が合致するはず）
    });

    // 【補足】matcher は正規表現として扱われる。'Edit|Write' は「Edit または Write を含む」なので
    // 'EditTool' や 'WriteTool' にも合致する（部分一致。^ や $ で固定していないため）。
    it('should filter hooks by regex matcher', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './edit_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          matcher: 'Edit|Write',
          enabled: true,
        },
        {
          config: { type: HookType.Command, command: './read_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          matcher: 'ReadTool',
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      // EditTool では 1 つ目のフックに合致するはず
      // Test with EditTool - should match first hook
      const editPlan = hookPlanner.createExecutionPlan(
        HookEventName.PreToolUse,
        { toolName: 'EditTool' },
      );
      expect(editPlan).not.toBeNull();
      expect(editPlan!.hookConfigs).toHaveLength(1);
      expect(editPlan!.hookConfigs[0].command).toBe('./edit_hook.sh');

      // WriteTool でも 1 つ目のフックに合致するはず
      // Test with WriteTool - should match first hook
      const writePlan = hookPlanner.createExecutionPlan(
        HookEventName.PreToolUse,
        { toolName: 'WriteTool' },
      );
      expect(writePlan).not.toBeNull();
      expect(writePlan!.hookConfigs).toHaveLength(1);
      expect(writePlan!.hookConfigs[0].command).toBe('./edit_hook.sh');

      // ReadTool では 2 つ目のフックに合致するはず
      // Test with ReadTool - should match second hook
      const readPlan = hookPlanner.createExecutionPlan(
        HookEventName.PreToolUse,
        { toolName: 'ReadTool' },
      );
      expect(readPlan).not.toBeNull();
      expect(readPlan!.hookConfigs).toHaveLength(1);
      expect(readPlan!.hookConfigs[0].command).toBe('./read_hook.sh');

      // どれにも合致しないツールでは、フックは 1 件も選ばれない（計画は null）
      // Test with unmatched tool - should match no hooks
      const otherPlan = hookPlanner.createExecutionPlan(
        HookEventName.PreToolUse,
        { toolName: 'OtherTool' },
      );
      expect(otherPlan).toBeNull();
    });

    // 【補足】matcher '*' はワイルドカードとして全ツールに合致する（正規表現としては不正なので特別扱いされる）。
    it('should handle wildcard matcher', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './wildcard_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          matcher: '*',
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
        toolName: 'AnyTool',
      });

      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(1);
    });

    // 【補足】matcher が空文字の場合も「指定なし」とみなし、全ツールに合致する。
    it('should handle empty string matcher', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: {
            type: HookType.Command,
            command: './empty_matcher_hook.sh',
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          matcher: '',
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
        toolName: 'AnyTool',
      });

      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(1);
    });

    // 【補足】matcher が正規表現として不正（'[' が閉じていない）でも例外にならず、
    // ツール名の完全一致にフォールバックすることを確認する。ユーザーの設定ミスでフック処理全体が落ちないようにするため。
    it('should handle invalid regex matcher gracefully', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: {
            type: HookType.Command,
            command: './invalid_regex_hook.sh',
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          matcher: '[invalid-regex',
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      // toolName が不正な正規表現パターンと完全に同じ文字列なら合致するはず
      // Should match when toolName exactly equals the invalid regex pattern
      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
        toolName: '[invalid-regex',
      });

      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(1); // Should fall back to exact match （完全一致にフォールバックするはず）

      // toolName がパターンと完全一致しなければ合致しないはず
      // Should not match when toolName doesn't exactly equal the pattern
      const planNoMatch = hookPlanner.createExecutionPlan(
        HookEventName.PreToolUse,
        {
          toolName: 'other-tool',
        },
      );

      expect(planNoMatch).toBeNull();
    });

    // 【補足】ユーザー設定とプロジェクト設定の両方に同じコマンドが書かれていた場合などに、
    // 同じフックが 2 回実行されないよう重複除去されることを確認する。除去時には debug ログが出る。
    it('should deduplicate identical hooks', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './same_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: { type: HookType.Command, command: './same_hook.sh' },
          source: ConfigSource.User,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: './test-hook.sh',
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: './test-hook.sh',
          },
          source: ConfigSource.User,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);

      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(2); // Should be deduplicated to 2 unique hooks （重複除去されて一意な 2 件になるはず）
      expect(mockRunLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining('Deduplicated hook'),
      );
    });

    // 【補足】重複判定のキーは command / shell / if 等の「実行内容」であり、
    // 設定のソース（Project / User）や名前は区別に使わないことを確認する。
    it('should deduplicate based on command, shell, and if (name is not identity)', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: {
            type: HookType.Command,
            command: './same.sh',
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: './same.sh',
          },
          source: ConfigSource.User,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        }, // Same command -> deduplicate （同じコマンド → 重複除去）
        {
          config: {
            type: HookType.Command,
            command: './same.sh',
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        }, // Same command -> still deduplicate （同じコマンド → やはり重複除去）
        {
          config: {
            type: HookType.Command,
            command: './different.sh',
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        }, // Different command -> distinct （異なるコマンド → 別物として残す）
        {
          config: { type: HookType.Command, command: './no-name.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: { type: HookType.Command, command: './no-name.sh' },
          source: ConfigSource.User,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        }, // Same command -> deduplicate （同じコマンド → 重複除去）
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);

      expect(plan).not.toBeNull();
      // same.sh（3 件が 1 件に）、different.sh、no-name.sh（重複除去済み）で計 3 件
      // same.sh (3 entries deduped to 1), different.sh, no-name.sh (deduped)
      expect(plan!.hookConfigs).toHaveLength(3);
    });

    // 【補足】exec 形式（command＋args 配列で、シェルを介さず直接起動する形式）でも、
    // command と args が同じなら重複除去されることを確認する。
    it('should deduplicate exec-form hooks with identical command and args', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: {
            type: HookType.Command,
            command: '/bin/echo',
            args: ['hi', 'there'],
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: '/bin/echo',
            args: ['hi', 'there'],
          },
          source: ConfigSource.User,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);
      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);
      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(1);
    });

    // 【補足】exec 形式で command が同じでも args が違えば別のフックとして両方残ることを確認する。
    it('should NOT deduplicate exec-form hooks with same command but different args', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: {
            type: HookType.Command,
            command: '/bin/echo',
            args: ['a'],
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: '/bin/echo',
            args: ['b'],
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);
      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);
      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(2);
    });

    // 【補足】exec 形式はシェルを使わないため shell フィールドは意味を持たず（exec に正規化される）、
    // shell の値だけが違うフックは同一とみなされることを確認する。
    it('should ignore shell field when deduping exec-form hooks (shell normalized to exec)', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: {
            type: HookType.Command,
            command: '/bin/echo',
            args: ['x'],
            shell: 'bash',
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: '/bin/echo',
            args: ['x'],
            shell: 'powershell',
          },
          source: ConfigSource.User,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);
      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);
      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(1);
    });

    // 【補足】シェル形式（args なし）と exec 形式（args: []）は、command が同じでも実行のされ方が違うため、
    // 重複除去されず両方残ることを確認する。
    it('should NOT dedupe shell-form vs exec-form even with identical command', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: '/bin/echo' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
        {
          config: {
            type: HookType.Command,
            command: '/bin/echo',
            args: [],
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);
      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse);
      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(2);
    });

    // 【補足】フック設定ごとの `if` 条件による 2 段目の絞り込みを検証するグループ。
    // `if` は "ToolName" または "ToolName(引数パターン)" の形式で、パターンは権限ルール（permission rule）と同じ書式。
    describe('if field filtering', () => {
      // 【補足】`if: 'Bash'` のようにツール名だけの条件で絞り込めることを確認する。
      it('should filter by if condition with tool name only', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Bash',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // toolName が Bash なら合致するはず
        // Should match when toolName is Bash
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Bash',
        });
        expect(plan).not.toBeNull();
        expect(plan!.hookConfigs).toHaveLength(1);

        // toolName が Edit なら合致しないはず
        // Should not match when toolName is Edit
        const planNoMatch = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Edit' },
        );
        expect(planNoMatch).toBeNull();
      });

      // 【補足】ツール名＋引数パターン（Bash の command に対する glob）で絞り込めることを確認する。
      it('should filter by if condition with tool name and arg pattern', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Bash(git *)',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // toolName が Bash で、コマンドが "git " で始まるなら合致するはず
        // Should match when toolName is Bash and command starts with "git "
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Bash',
          toolInput: { command: 'git push origin main' },
        });
        expect(plan).not.toBeNull();
        expect(plan!.hookConfigs).toHaveLength(1);

        // コマンドがパターンに合致しなければ合致しないはず
        // Should not match when command doesn't match pattern
        const planNoMatch = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'npm install' } },
        );
        expect(planNoMatch).toBeNull();
      });

      // 【補足】ファイル系ツールでは主引数 file_path に対してパターン（*.ts）が照合されることを確認する。
      it('should filter by if condition with file path pattern', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Edit(*.ts)',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // .ts ファイルなら合致するはず
        // Should match .ts file
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Edit',
          toolInput: { file_path: 'foo.ts' },
        });
        expect(plan).not.toBeNull();
        expect(plan!.hookConfigs).toHaveLength(1);

        // .js ファイルなら合致しないはず
        // Should not match .js file
        const planNoMatch = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Edit', toolInput: { file_path: 'foo.js' } },
        );
        expect(planNoMatch).toBeNull();
      });

      // 【補足】引数パターンが合っていても、ツール名が違えば合致しないことを確認する（ツール名の照合が先）。
      it('should not match if condition when tool name is wrong', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Bash(git *)',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // コマンドはパターンに合っているが、ツール名が違う
        // Wrong tool name, even though command matches pattern
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Edit',
          toolInput: { command: 'git push' },
        });
        expect(plan).toBeNull();
      });

      // 【補足】`if` を持たないフックは常に合致し、`if` を持つフックだけが条件で落とされることを確認する。
      it('should always match hooks without if field', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './no-if-hook.sh',
              // No if field （if フィールドなし）
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
          {
            config: {
              type: HookType.Command,
              command: './with-if-hook.sh',
              if: 'Bash',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // if の無いフックは常に合致し、if: "Bash" のフックは Edit には合致しないはず
        // Hook without if should always match; hook with if: "Bash" should not match Edit
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Edit',
        });
        expect(plan).not.toBeNull();
        expect(plan!.hookConfigs).toHaveLength(1);
        expect(plan!.hookConfigs[0].command).toBe('./no-if-hook.sh');
      });

      // 【補足】toolInput（ツールの引数）がコンテキストに無い場合は、引数パターンの照合を省略し、
      // ツール名だけで判定することを確認する。
      it('should match on tool name alone when toolInput is missing', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Bash(git *)',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // toolInput が無い — 引数パターンはスキップされ、ツール名だけで合致する
        // toolInput is missing — arg pattern is skipped, matches on tool name alone
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Bash',
        });
        expect(plan).not.toBeNull();
        expect(plan!.hookConfigs).toHaveLength(1);
      });

      // 【補足】`if` 条件はツール名を前提にしているため、toolName の無いコンテキスト
      // （SessionStart のように trigger だけを持つイベント）では合致しないことを確認する。
      it('should not match when toolName is missing in context', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Bash',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // コンテキストに toolName が無い — if 条件はツール名を必要とするので不一致になる
        // No toolName in context — if condition requires a tool name, so it fails
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          trigger: 'some-trigger',
        });
        expect(plan).toBeNull();
      });

      // 【補足】`if` のツール名部分も matcher と同様に正規表現として扱われ、'Edit|Write' が使えることを確認する。
      it('should handle if condition with regex-like tool name', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Edit|Write',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // Edit に合致するはず
        // Should match Edit
        const editPlan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Edit' },
        );
        expect(editPlan).not.toBeNull();

        // Write に合致するはず
        // Should match Write
        const writePlan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Write' },
        );
        expect(writePlan).not.toBeNull();

        // Read には合致しないはず
        // Should not match Read
        const readPlan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Read' },
        );
        expect(readPlan).toBeNull();
      });

      // 【補足】引数パターン中の `?` は「任意の 1 文字」を表すことを確認する（'?.ts' は a.ts には合うが ab.ts には合わない）。
      it('should handle if condition with ? wildcard in arg pattern', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Edit(?.ts)',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // 1 文字のファイル名なら合致するはず
        // Should match single-character prefix
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Edit',
          toolInput: { file_path: 'a.ts' },
        });
        expect(plan).not.toBeNull();

        // 2 文字以上のファイル名なら合致しないはず
        // Should not match multi-character prefix
        const planNoMatch = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Edit', toolInput: { file_path: 'ab.ts' } },
        );
        expect(planNoMatch).toBeNull();
      });

      // 【補足】toolInput に複数の文字列フィールドがあるとき、主引数は PRIMARY_ARG_KEYS の優先順
      // （command → file_path → filePath → path → …）で選ばれることを確認する。
      it('should use priority order for extracting primary arg', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './hook.sh',
              if: 'Bash(git *)',
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        // "command" は "path" より優先度が高い
        // "command" has higher priority than "path"
        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Bash',
          toolInput: {
            path: '/some/path',
            command: 'git status',
          },
        });
        expect(plan).not.toBeNull();
      });

      // 【補足】`if` 条件はコマンド型だけでなく、プロンプト型フック（LLM に判断を聞くフック）でも効くことを確認する。
      it('should work with prompt hook configs that have if field', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Prompt,
              prompt: 'Is this safe?',
              if: 'Bash',
            },
            source: ConfigSource.User,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Bash',
        });
        expect(plan).not.toBeNull();
        expect(plan!.hookConfigs).toHaveLength(1);

        const planNoMatch = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Edit' },
        );
        expect(planNoMatch).toBeNull();
      });

      // 【補足】エージェント型フック（サブエージェントにツールを使わせて評価させるフック）でも `if` が効くことを確認する。
      it('should work with agent hook configs that have if field', () => {
        const mockEntries: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Agent,
              prompt: 'Evaluate this tool use',
              tools: ['Read'],
              if: 'Bash(rm *)',
            },
            source: ConfigSource.User,
            eventName: HookEventName.PreToolUse,
            enabled: true,
          },
        ];

        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          mockEntries,
        );

        const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
          toolName: 'Bash',
          toolInput: { command: 'rm -rf /tmp/test' },
        });
        expect(plan).not.toBeNull();

        const planNoMatch = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'ls -la' } },
        );
        expect(planNoMatch).toBeNull();
      });
    });

    // 【補足】`if` の引数パターンで `:*` 接尾辞（例: "git commit:*"）を使う前方一致構文を検証するグループ。
    // "git commit:*" は「コマンドが git commit そのもの、または 'git commit ' で始まる」に合致する。
    // 先頭からの一致（anchored）なので、途中に含まれるだけ（vgit commit）では合致しない。
    // makeEntry は `if` の値だけ変えたフックエントリを作るテスト用ヘルパー。
    describe('if condition `:*` prefix syntax', () => {
      const makeEntry = (
        ifValue: string,
      ): HookRegistryEntry[] => [
        {
          config: {
            type: HookType.Command,
            command: './hook.sh',
            if: ifValue,
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      it('matches "Bash(git commit:*)" against `git commit -m "x"`', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(git commit:*)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'git commit -m "x"' } },
        );
        expect(plan).not.toBeNull();
      });

      it('matches "Bash(git commit:*)" against bare `git commit`', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(git commit:*)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'git commit' } },
        );
        expect(plan).not.toBeNull();
      });

      it('does NOT match "Bash(git commit:*)" against `git push`', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(git commit:*)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'git push origin main' } },
        );
        expect(plan).toBeNull();
      });

      it('does NOT match "Bash(git commit:*)" against `vgit commit` (anchored)', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(git commit:*)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'vgit commit' } },
        );
        expect(plan).toBeNull();
      });

      it('matches "Bash(git push:*)" against `git push origin main`', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(git push:*)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'git push origin main' } },
        );
        expect(plan).not.toBeNull();
      });

      // Compound commands (e.g. "VAR=1 git push", "ls && git push") rely on
      // tree-sitter parsing in `parseBashCommandDetails`. Force-init the
      // parser before these assertions so the matcher walks each split
      // sub-command instead of falling back to raw whole-string matching.
      //
      // 日本語
      // 複合コマンド（例: "VAR=1 git push"、"ls && git push"）の扱いは、`parseBashCommandDetails` 内の
      // tree-sitter（構文解析ライブラリ）によるパースに依存する。これらの検証の前にパーサーを強制的に初期化し、
      // 文字列全体をそのまま照合するフォールバックではなく、分割した各サブコマンドごとに照合させる。
      // 【補足】`ls && git push` のように別コマンドの後ろに git push が続いても、フックの `if` 条件
      // "Bash(git push:*)" が見逃さないことを保証するためのテスト。
      describe('compound command splitting via tree-sitter', () => {
        beforeAll(async () => {
          await initializeShellParsers();
        });

        it('matches `VAR=1 git push` against "Bash(git push:*)"', () => {
          vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
            makeEntry('Bash(git push:*)'),
          );
          const plan = hookPlanner.createExecutionPlan(
            HookEventName.PreToolUse,
            { toolName: 'Bash', toolInput: { command: 'VAR=1 git push' } },
          );
          expect(plan).not.toBeNull();
          expect(plan!.hookConfigs).toHaveLength(1);
        });

        it('matches `ls && git push` against "Bash(git push:*)"', () => {
          vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
            makeEntry('Bash(git push:*)'),
          );
          const plan = hookPlanner.createExecutionPlan(
            HookEventName.PreToolUse,
            { toolName: 'Bash', toolInput: { command: 'ls && git push' } },
          );
          expect(plan).not.toBeNull();
          expect(plan!.hookConfigs).toHaveLength(1);
        });
      });
    });

    // 【補足】`if` の引数パターンにおけるワイルドカード `*` の細かい意味を検証するグループ。
    // - `\*` はエスケープされたリテラルのアスタリスク
    // - 末尾のワイルドカードが 1 つだけなら省略可能、複数あれば省略不可
    describe('if condition wildcard semantics', () => {
      const makeEntry = (
        ifValue: string,
      ): HookRegistryEntry[] => [
        {
          config: {
            type: HookType.Command,
            command: './hook.sh',
            if: ifValue,
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      // 【補足】`\*` とエスケープすると、ワイルドカードではなく文字としての `*` に合致することを確認する。
      it('"Bash(\\*)" matches a literal asterisk command', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(\\*)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: '*' } },
        );
        expect(plan).not.toBeNull();
      });

      // 【補足】エスケープされた `\*` は任意の文字列には合致しない（ワイルドカードとして働かない）ことを確認する。
      it('"Bash(\\*)" does NOT match arbitrary text (escape suppresses wildcard)', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(\\*)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'abc' } },
        );
        expect(plan).toBeNull();
      });

      // 【補足】末尾が " *" のパターン（ワイルドカードが 1 つだけ）は、末尾部分を省略可能として扱う調整が入るため、
      // "git *" は引数なしの `git` にも合致することを確認する。
      it('"Bash(git *)" also matches bare `git` (single trailing wildcard tweak)', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(git *)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'git' } },
        );
        expect(plan).not.toBeNull();
      });

      // 【補足】ワイルドカードが 2 つ以上あるパターンでは、末尾を省略可能にする調整は適用されないことを確認する。
      it('"Bash(* run *)" does NOT trim trailing wildcard (multi-wildcard pattern)', () => {
        // Two unescaped `*` → trailing-optional tweak should NOT apply.
        // `npm run` (no trailing arg) must NOT match.
        // ワイルドカード `*` が 2 つ（エスケープなし）→ 末尾を省略可能にする調整は適用しない。
        // 末尾の引数が無い `npm run` は合致してはならない。
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(* run *)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'npm run' } },
        );
        expect(plan).toBeNull();
      });

      // 【補足】複数ワイルドカードのパターン "* run *" が、両側に文字列がある `npm run build` には合致することを確認する。
      it('"Bash(* run *)" matches `npm run build`', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          makeEntry('Bash(* run *)'),
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash', toolInput: { command: 'npm run build' } },
        );
        expect(plan).not.toBeNull();
      });
    });

    // 【補足】asyncRewake フック（バックグラウンドで実行し、終了後にエージェントを再起動して結果を伝えるフック）の
    // 振り分けを検証するグループ。createExecutionPlan() の第 3 引数 canConsumeRewake が
    // - true（既定）: 再起動通知を受け取る常駐の消費者がいる → 非同期（asyncHookConfigs）へ
    // - false: 単発のヘッドレス実行など、次のターンが無く結果を受け取れない → 同期（hookConfigs）へ格下げ
    describe('asyncRewake gating by canConsumeRewake', () => {
      const rewakeEntry: HookRegistryEntry[] = [
        {
          config: {
            type: HookType.Command,
            command: './rewake.sh',
            asyncRewake: true,
          },
          source: ConfigSource.Project,
          eventName: HookEventName.PreToolUse,
          enabled: true,
        },
      ];

      // 【補足】第 3 引数を省略したとき（既定値 true）、asyncRewake は非同期側に入ることを確認する。
      it('routes asyncRewake to async bucket when canConsumeRewake=true (default)', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          rewakeEntry,
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash' },
          // canConsumeRewake defaults to true （canConsumeRewake の既定値は true）
        );
        expect(plan).not.toBeNull();
        expect(plan!.asyncHookConfigs).toHaveLength(1);
        expect(plan!.hookConfigs).toHaveLength(0);
      });

      // 【補足】canConsumeRewake=true を明示した場合も非同期側に入ることを確認する。
      it('routes asyncRewake to async bucket when canConsumeRewake=true explicitly', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          rewakeEntry,
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash' },
          true,
        );
        expect(plan).not.toBeNull();
        expect(plan!.asyncHookConfigs).toHaveLength(1);
        expect(plan!.hookConfigs).toHaveLength(0);
      });

      // 【補足】canConsumeRewake=false のとき、asyncRewake は同期側に格下げされることを確認する。
      it('downgrades asyncRewake to sync bucket when canConsumeRewake=false', () => {
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          rewakeEntry,
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash' },
          false,
        );
        expect(plan).not.toBeNull();
        expect(plan!.asyncHookConfigs).toHaveLength(0);
        expect(plan!.hookConfigs).toHaveLength(1);
      });

      // 【補足】エントリ定義側で async:true が付いていても、asyncRewake の判定が優先され、
      // canConsumeRewake=false なら同期に格下げされることを確認する（結果を受け取れないまま捨てないため）。
      it('downgrades asyncRewake even when definition-level async:true + canConsumeRewake=false', () => {
        const entryWithDefAsync: HookRegistryEntry[] = [
          {
            config: {
              type: HookType.Command,
              command: './rewake.sh',
              asyncRewake: true,
            },
            source: ConfigSource.Project,
            eventName: HookEventName.PreToolUse,
            enabled: true,
            async: true, // definition-level async （定義レベルの async 指定）
          },
        ];
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
          entryWithDefAsync,
        );
        const plan = hookPlanner.createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'Bash' },
          false,
        );
        expect(plan).not.toBeNull();
        expect(plan!.asyncHookConfigs).toHaveLength(0);
        expect(plan!.hookConfigs).toHaveLength(1);
      });
    });

    // 【補足】ツールを伴わないセッション系イベント（SessionStart）では、matcher がツール名ではなく
    // trigger（startup / resume など、セッション開始の理由）と照合されることを確認する。
    it('should match trigger for session events', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './startup_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.SessionStart,
          matcher: 'startup',
          enabled: true,
        },
        {
          config: { type: HookType.Command, command: './resume_hook.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.SessionStart,
          matcher: 'resume',
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      // startup トリガーでテスト
      // Test startup trigger
      const startupPlan = hookPlanner.createExecutionPlan(
        HookEventName.SessionStart,
        { trigger: 'startup' },
      );
      expect(startupPlan).not.toBeNull();
      expect(startupPlan!.hookConfigs).toHaveLength(1);
      expect(startupPlan!.hookConfigs[0].command).toBe('./startup_hook.sh');

      // resume トリガーでテスト
      // Test resume trigger
      const resumePlan = hookPlanner.createExecutionPlan(
        HookEventName.SessionStart,
        { trigger: 'resume' },
      );
      expect(resumePlan).not.toBeNull();
      expect(resumePlan!.hookConfigs).toHaveLength(1);
      expect(resumePlan!.hookConfigs[0].command).toBe('./resume_hook.sh');
    });

    // 【補足】trigger の matcher ではパイプ区切り（'startup|resume'）を「いずれかに完全一致」として扱うことを確認する。
    // ツール名の matcher（部分一致の正規表現）と違い、'other' などには合致しない。
    it('should match pipe-separated trigger values', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './multi_trigger.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.SessionStart,
          matcher: 'startup|resume',
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      // 'startup' に合致するはず
      // Should match 'startup'
      const startupPlan = hookPlanner.createExecutionPlan(
        HookEventName.SessionStart,
        { trigger: 'startup' },
      );
      expect(startupPlan).not.toBeNull();
      expect(startupPlan!.hookConfigs).toHaveLength(1);

      // 'resume' に合致するはず
      // Should match 'resume'
      const resumePlan = hookPlanner.createExecutionPlan(
        HookEventName.SessionStart,
        { trigger: 'resume' },
      );
      expect(resumePlan).not.toBeNull();
      expect(resumePlan!.hookConfigs).toHaveLength(1);

      // 'other' には合致しないはず
      // Should NOT match 'other'
      const otherPlan = hookPlanner.createExecutionPlan(
        HookEventName.SessionStart,
        { trigger: 'other' },
      );
      expect(otherPlan).toBeNull();
    });

    // 【補足】trigger の matcher に正規表現メタ文字（. や *）が含まれる場合は正規表現として照合されることを確認する。
    // PreCompact（コンテキスト圧縮の直前）イベントの trigger（auto / manual）を例に使っている。
    it('should match regex trigger patterns', () => {
      const mockEntries: HookRegistryEntry[] = [
        {
          config: { type: HookType.Command, command: './regex_trigger.sh' },
          source: ConfigSource.Project,
          eventName: HookEventName.PreCompact,
          matcher: 'auto.*',
          enabled: true,
        },
      ];

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(mockEntries);

      // 'auto' に合致するはず（正規表現の .* は空文字にも合致する）
      // Should match 'auto' (regex .* matches empty)
      const autoPlan = hookPlanner.createExecutionPlan(
        HookEventName.PreCompact,
        { trigger: 'auto' },
      );
      expect(autoPlan).not.toBeNull();

      // 'auto_scheduled' に合致するはず
      // Should match 'auto_scheduled'
      const autoSchedPlan = hookPlanner.createExecutionPlan(
        HookEventName.PreCompact,
        { trigger: 'auto_scheduled' },
      );
      expect(autoSchedPlan).not.toBeNull();

      // 'manual' には合致しないはず
      // Should NOT match 'manual'
      const manualPlan = hookPlanner.createExecutionPlan(
        HookEventName.PreCompact,
        { trigger: 'manual' },
      );
      expect(manualPlan).toBeNull();
    });

    // 【補足】context に agentId が無い（＝メインエージェント）場合、インラインスキル用のセッションフック
    // （スキル実行中だけ有効になるフック）が getInlineSkillSessionHooksForEvent() から取り込まれることを確認する。
    // サブエージェント（agentId あり）の場合は代わりに getSessionHooksForEvent() が使われる。
    it('should include inline skill session hooks when no agentId in context', () => {
      const skillHookEntry: HookRegistryEntry = {
        config: { type: HookType.Command, command: './skill-hook.sh' },
        source: ConfigSource.Runtime,
        eventName: HookEventName.PreToolUse,
        matcher: 'Bash',
        enabled: true,
      };

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
      vi.mocked(
        mockHookRegistry.getInlineSkillSessionHooksForEvent,
      ).mockReturnValue([skillHookEntry]);

      // agentId なし — メインエージェントのコンテキストを模擬している
      // No agentId — simulates main agent context
      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
        toolName: 'Bash',
      });

      expect(plan).not.toBeNull();
      expect(plan!.hookConfigs).toHaveLength(1);
      expect(plan!.hookConfigs[0].command).toBe('./skill-hook.sh');
    });

    // 【補足】取り込んだインラインスキルのフックにも matcher が適用され、ツールが合わなければ除外されることを確認する。
    it('should not include inline skill hooks that do not match the tool', () => {
      const skillHookEntry: HookRegistryEntry = {
        config: { type: HookType.Command, command: './skill-hook.sh' },
        source: ConfigSource.Runtime,
        eventName: HookEventName.PreToolUse,
        matcher: 'Edit',
        enabled: true,
      };

      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
      vi.mocked(
        mockHookRegistry.getInlineSkillSessionHooksForEvent,
      ).mockReturnValue([skillHookEntry]);

      const plan = hookPlanner.createExecutionPlan(HookEventName.PreToolUse, {
        toolName: 'Bash',
      });

      expect(plan).toBeNull();
    });
  });
});
