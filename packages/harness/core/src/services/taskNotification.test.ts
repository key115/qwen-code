/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: taskNotification.ts の単体テスト。
// バックグラウンドタスク（シェルコマンド・サブエージェント・monitor）の完了や出来事を、モデルに伝えるための
// <task-notification> 形式の XML 風テキストを組み立てる / 解析する関数群を検証する。
// この文字列はコマンドキューに積まれ、次のターンでモデルへのメッセージとして渡される
// （例: shellExecutionService.ts のバックグラウンド完了通知、stallDetection.ts の入力待ち通知）。
// 書式が少しでも崩れるとモデルや UI 側の解析が失敗するため、行構成やエスケープを厳密に確認している。
import { describe, it, expect } from 'vitest';
import {
  buildMonitorEventNotificationXml,
  buildMonitorCompletionSummary,
  buildTaskNotificationXml,
  buildCompletionSummary,
  parseTaskNotificationXml,
} from './taskNotification.js';

describe('taskNotification', () => {
  // 【補足】monitor ツール（コマンド出力を監視してイベントを通知する）の 1 イベント分の通知。
  describe('buildMonitorEventNotificationXml', () => {
    // 【補足】出力全体が期待どおり完全一致すること、& < > が &amp; &lt; &gt; にエスケープされることを確認する。
    // 特に '</event>' のような終了タグに見える文字列がエスケープされないと、XML 構造が壊れ、
    // 悪意ある出力で通知内容を偽装される（プロンプトインジェクション）恐れがある。
    it('matches the monitor event envelope exactly', () => {
      expect(
        buildMonitorEventNotificationXml({
          taskId: 'b123&unsafe',
          description: 'deployment <ready>',
          event: 'healthy </event> & serving',
        }),
      ).toBe(`<task-notification>
<task-id>b123&amp;unsafe</task-id>
<summary>Monitor event: "deployment &lt;ready&gt;"</summary>
<event>healthy &lt;/event&gt; &amp; serving</event>
</task-notification>`);
    });

  });

  // 【補足】タスク完了などの通知 XML を組み立てる関数のテスト群。
  describe('buildTaskNotificationXml', () => {
    // 【補足】完了タスクの通知に task-id・output-file・status・summary の各要素が含まれること。
    it('should produce valid XML for a completed task', () => {
      const xml = buildTaskNotificationXml({
        taskId: 12345,
        outputPath: '/tmp/tasks/task-12345.output',
        status: 'completed',
        summary: 'Background command "ls -la" completed (exit code 0)',
      });

      expect(xml).toContain('<task-notification>');
      expect(xml).toContain('<task-id>12345</task-id>');
      expect(xml).toContain(
        '<output-file>/tmp/tasks/task-12345.output</output-file>',
      );
      expect(xml).toContain('<status>completed</status>');
      expect(xml).toContain(
        '<summary>Background command "ls -la" completed (exit code 0)</summary>',
      );
      expect(xml).toContain('</task-notification>');
    });

    // 【補足】toolUseId（どのツール呼び出しで始めたタスクか）は、指定時のみ出力する。
    it('should include tool-use-id when provided', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'task-1',
        outputPath: '/tmp/out.txt',
        status: 'failed',
        summary: 'failed',
        toolUseId: 'tool_abc123',
      });

      expect(xml).toContain('<tool-use-id>tool_abc123</tool-use-id>');
    });

    it('should omit tool-use-id when not provided', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'task-1',
        outputPath: '/tmp/out.txt',
        status: 'completed',
        summary: 'done',
      });

      expect(xml).not.toContain('<tool-use-id>');
    });

    // 【補足】パスや要約中の < > & はエスケープする。ダブルクォート " はテキスト中なのでエスケープ不要（そのまま残る）。
    it('should escape XML special characters in outputPath and summary', () => {
      const xml = buildTaskNotificationXml({
        taskId: 1,
        outputPath: '/tmp/<test>&path',
        status: 'completed',
        summary: 'Command with <special> & "chars"',
      });

      expect(xml).toContain(
        '<output-file>/tmp/&lt;test&gt;&amp;path</output-file>',
      );
      expect(xml).toContain('Command with &lt;special&gt; &amp; "chars"');
    });

    // 【補足】1 要素 1 行の固定レイアウトであること（行単位で順番まで確認）。
    it('should match expected format exactly (multiline with newlines)', () => {
      const xml = buildTaskNotificationXml({
        taskId: 99,
        outputPath: '/tmp/out',
        status: 'killed',
        summary: 'was stopped',
      });

      const lines = xml.split('\n');
      expect(lines[0]).toBe('<task-notification>');
      expect(lines[1]).toBe('<task-id>99</task-id>');
      expect(lines[2]).toBe('<output-file>/tmp/out</output-file>');
      expect(lines[3]).toBe('<status>killed</status>');
      expect(lines[4]).toBe('<summary>was stopped</summary>');
      expect(lines[5]).toBe('</task-notification>');
    });

    // 【補足】サブエージェントの最終結果（result）もエスケープして含める。
    it('should include escaped result when provided', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'agent-1',
        outputPath: '/tmp/agent.jsonl',
        status: 'completed',
        summary: 'Agent finished',
        result: 'Done <ok> & ready',
      });

      expect(xml).toContain('<result>Done &lt;ok&gt; &amp; ready</result>');
    });

    // 【補足】サブエージェントの使用量（トークン数・ツール使用回数・所要時間）を 1 行の <usage> 要素で出力し、
    // parseTaskNotificationXml() で snake_case のフィールドとして読み戻せること（往復の整合性）。
    it('should include subagent usage in the reference layout', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'agent-1',
        outputPath: '/tmp/agent.jsonl',
        status: 'completed',
        summary: 'Agent finished',
        usage: { totalTokens: 321, toolUses: 4, durationMs: 1_500 },
      });

      expect(xml).toContain(
        '<usage><subagent_tokens>321</subagent_tokens><tool_uses>4</tool_uses><duration_ms>1500</duration_ms></usage>',
      );
      expect(parseTaskNotificationXml(xml)).toMatchObject({
        usage: { total_tokens: 321, tool_uses: 4, duration_ms: 1_500 },
      });
    });
  });

  // 【補足】通知 XML を構造化データに戻す関数のテスト群（UI やセッション処理側で通知の中身を判別するために使う）。
  describe('parseTaskNotificationXml', () => {
    // 【補足】終了状態（terminal: completed/failed など）の通知の各フィールドを正しく読み取る。
    it('parses terminal task notification fields', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'task-1',
        outputPath: '/tmp/out.txt',
        status: 'completed',
        summary: 'Task finished',
        toolUseId: 'toolu-1',
      });

      expect(parseTaskNotificationXml(xml)).toEqual({
        taskId: 'task-1',
        outputFile: '/tmp/out.txt',
        status: 'completed',
        summary: 'Task finished',
        toolUseId: 'toolu-1',
      });
    });

    // 【補足】status が無い通知（入力待ちや途中経過）は status: undefined＝まだ終わっていない、として扱う。
    it('keeps statusless task notifications non-terminal', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'task-1',
        outputPath: '/tmp/out.txt',
        summary: 'Still running',
      });

      expect(parseTaskNotificationXml(xml)).toMatchObject({
        taskId: 'task-1',
        outputFile: '/tmp/out.txt',
        summary: 'Still running',
        status: undefined,
      });
    });

    // 【補足】output-file が空文字でも undefined に変えず空文字のまま保持する。
    it('preserves empty output file fields', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'task-1',
        outputPath: '',
        status: 'completed',
        summary: 'Task finished',
      });

      expect(parseTaskNotificationXml(xml)).toEqual({
        taskId: 'task-1',
        outputFile: '',
        status: 'completed',
        summary: 'Task finished',
        toolUseId: undefined,
      });
    });

    // 【補足】停止（stopped）状態の通知も解析できること。
    it('parses stopped task notifications', () => {
      const xml = buildTaskNotificationXml({
        taskId: 'agent-1',
        outputPath: '/tmp/agent.jsonl',
        status: 'stopped',
        summary: 'Agent was stopped',
      });

      expect(parseTaskNotificationXml(xml)).toMatchObject({
        taskId: 'agent-1',
        outputFile: '/tmp/agent.jsonl',
        status: 'stopped',
        summary: 'Agent was stopped',
      });
    });
  });

  // 【補足】バックグラウンドシェルコマンドの完了要約文（summary 要素に入る英文）を作る関数。
  // 状態（completed / failed / killed）と終了コードの有無で文言が変わる。killed は終了コードを無視して「was stopped」。
  describe('buildCompletionSummary', () => {
    it('should build completed summary with exit code', () => {
      expect(buildCompletionSummary('npm test', 'completed', 0)).toBe(
        'Background command "npm test" completed (exit code 0)',
      );
    });

    it('should build completed summary without exit code', () => {
      expect(buildCompletionSummary('npm test', 'completed')).toBe(
        'Background command "npm test" completed',
      );
    });

    it('should build failed summary with exit code', () => {
      expect(buildCompletionSummary('npm test', 'failed', 1)).toBe(
        'Background command "npm test" failed with exit code 1',
      );
    });

    it('should build failed summary without exit code', () => {
      expect(buildCompletionSummary('npm test', 'failed')).toBe(
        'Background command "npm test" failed',
      );
    });

    it('should build killed summary (ignores exit code)', () => {
      expect(buildCompletionSummary('npm test', 'killed', 137)).toBe(
        'Background command "npm test" was stopped',
      );
    });
  });

  // 【補足】monitor タスク終了時の要約文。正常終了は「stream ended」、失敗は終了コード付き、停止は「stopped」。
  describe('buildMonitorCompletionSummary', () => {
    it('builds the reference terminal summaries', () => {
      expect(
        buildMonitorCompletionSummary('service readiness', 'completed', 0),
      ).toBe('Monitor "service readiness" stream ended');
      expect(
        buildMonitorCompletionSummary('service readiness', 'failed', 2),
      ).toBe('Monitor "service readiness" script failed (exit 2)');
      expect(
        buildMonitorCompletionSummary('service readiness', 'killed', 130),
      ).toBe('Monitor "service readiness" stopped');
    });
  });
});
