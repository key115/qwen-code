/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: conversationExport.ts のテスト。/export コマンド（commands/exportCommand.tsx）が
// 会話履歴をテキストファイルに書き出すときの処理を検証する。
// - renderMessagesToPlainText: 履歴（Message[]）を実際の TUI と同じ React コンポーネントで描画し、
//   ANSI 色コードを除いたプレーンテキストに変換する（実体は exportRenderer.tsx）。
// - buildDefaultExportFilename / normalizeExportFilename / sanitizeExportFilename: 保存ファイル名の生成と整形。
// createMockSettings() はテスト用の設定オブジェクト（思考表示モードなど描画に影響する設定）を作るヘルパー。
import { describe, expect, it } from 'vitest';
import { cloneUsage, type Message } from '@qwen-code/core';
import {
  buildDefaultExportFilename,
  normalizeExportFilename,
  renderMessagesToPlainText,
  sanitizeExportFilename,
} from './conversationExport.js';
import { loadMermaidRenderer } from './MermaidBlock.js';
import { createMockSettings } from '../../test-utils/settings.js';

describe('conversationExport', () => {
  // 【補足】Message は Anthropic 形式に近い内部の履歴型。assistant メッセージには id や usage など
  // API レスポンス由来の必須フィールドがあるため、テストでもダミー値（cloneUsage() で空の使用量）を埋めている。
  describe('renderMessagesToPlainText', () => {
    // 【補足】ユーザーとアシスタントの本文がそれぞれちょうど 1 回だけ出力されることを確認する（重複描画の防止）。
    it('renders user and assistant messages', async () => {
      const messages: Message[] = [
        {
          type: 'user',
          uuid: 'user-1',
          timestamp: '2026-04-21T10:00:00.000Z',
          message: {
            role: 'user',
            content: 'Hello world',
          },
        },
        {
          type: 'assistant',
          uuid: 'assistant-1',
          timestamp: '2026-04-21T10:00:01.000Z',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            stop_sequence: null,
            container: null,
            context_management: null,

            model: 'test-model',
            stop_reason: 'end_turn',

            usage: cloneUsage(),
            content: [
              {
                type: 'text',
                text: 'Hi there!',
              },
            ],
          },
        },
      ];

      const result = await renderMessagesToPlainText(
        messages,
        createMockSettings(),
      );
      expect(result.match(/Hello world/g)).toHaveLength(1);
      expect(result.match(/Hi there!/g)).toHaveLength(1);
    });

    // 【補足】Mermaid（テキストで図を書く記法）は TUI 上では罫線文字で図として描画されることがあるが、
    // エクスポートでは元のソースを残すべき。描画器を事前に読み込んで「描画できる状態」にしても、
    // エクスポート側の無効化設定（exportRenderer.tsx の MermaidRenderContext に false を渡す処理）によって
    // ソースが残り、罫線文字（┌）が出ないことを確認する。
    it('keeps mermaid source instead of drawing a diagram', async () => {
      const messages: Message[] = [
        {
          type: 'assistant',
          uuid: 'assistant-mermaid',
          timestamp: '2026-04-21T10:00:01.000Z',
          message: {
            id: 'msg_mermaid',
            type: 'message',
            role: 'assistant',
            stop_sequence: null,
            container: null,
            context_management: null,

            model: 'test-model',
            stop_reason: 'end_turn',

            usage: cloneUsage(),
            content: [
              {
                type: 'text',
                text: 'Flow:\n\n```mermaid\ngraph TD\nA[Start]-->B[Done]\n```',
              },
            ],
          },
        },
      ];

      // Load the renderer first so only the export opt-out keeps the source.
      // レンダラーを先に読み込み、エクスポートを無効にする設定だけが元の内容を維持する条件になるようにする。
      await loadMermaidRenderer();
      const result = await renderMessagesToPlainText(
        messages,
        createMockSettings(),
      );
      expect(result).toContain('A[Start]-->B[Done]');
      expect(result).not.toContain('┌');
    });

    // 【補足】isMeta はシステムが内部的に差し込んだメッセージ（ユーザーには見せない補助情報）を表す。
    // エクスポート結果に含まれないことを確認する。
    it('filters out isMeta messages', async () => {
      const messages: Message[] = [
        {
          type: 'user',
          uuid: 'user-1',
          timestamp: '2026-04-21T10:00:00.000Z',
          isMeta: true,
          message: {
            role: 'user',
            content: 'This is a meta message that should not appear',
          },
        },
        {
          type: 'user',
          uuid: 'user-2',
          timestamp: '2026-04-21T10:00:01.000Z',
          message: {
            role: 'user',
            content: 'Visible user message',
          },
        },
      ];

      const result = await renderMessagesToPlainText(
        messages,
        createMockSettings(),
      );
      expect(result).not.toContain('meta message');
      expect(result).toContain('Visible user message');
    });

    // 【補足】ツール呼び出し（tool_use）とその結果（tool_result）が、生の JSON ではなく画面表示と同じ形で出力されることを確認する。
    it('renders tool use messages without raw JSON', async () => {
      const messages: Message[] = [
        {
          type: 'assistant',
          uuid: 'assistant-1',
          timestamp: '2026-04-21T10:00:01.000Z',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            stop_sequence: null,
            container: null,
            context_management: null,

            model: 'test-model',
            stop_reason: 'tool_use',

            usage: cloneUsage(),
            content: [
              {
                type: 'text',
                text: 'Let me read that file.',
              },
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'Read',
                input: {
                  path: 'README.md',
                },
              },
            ],
          },
        },
        {
          type: 'user',
          uuid: 'user-2',
          timestamp: '2026-04-21T10:00:02.000Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: 'README contents here',
                is_error: false,
              },
            ],
          },
        },
      ];

      const result = await renderMessagesToPlainText(
        messages,
        createMockSettings(),
      );
      expect(result).toContain('Let me read that file.');
      // Tool name should appear in some form (the exact format depends on UI rendering)
      // ツール名が何らかの形で現れること。
      // 正確な書式は UI の描画によって決まる。
      expect(result).toContain('Read');
    });

    // 【補足】スラッシュコマンドの記録は <command-name> などのタグ付きで保存されている（commandFormat.ts 参照）。
    // エクスポートでは人が読める形に変換され、タグ自体は出ないことを確認する。
    it('does not render raw XML tags for local commands', async () => {
      const messages: Message[] = [
        {
          type: 'system',
          uuid: 'system-0',
          timestamp: '2026-04-21T10:00:01.500Z',
          subtype: 'local_command',
          content:
            '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>fast</command-args>',
          level: 'info',
        },
      ];

      const result = await renderMessagesToPlainText(
        messages,
        createMockSettings(),
      );
      // XML tags should NOT appear in output
      // 出力に XML タグが含まれないこと。
      expect(result).not.toContain('<command-name>');
      expect(result).not.toContain('<command-message>');
      expect(result).not.toContain('<command-args>');
    });

    it('does not render raw XML for local command output', async () => {
      const messages: Message[] = [
        {
          type: 'system',
          uuid: 'system-1',
          timestamp: '2026-04-21T10:00:03.000Z',
          subtype: 'local_command_output',
          content:
            '<local-command-stdout>Conversation exported to: /tmp/output.txt</local-command-stdout>',
          level: 'info',
        },
      ];

      const result = await renderMessagesToPlainText(
        messages,
        createMockSettings(),
      );
      expect(result).not.toContain('<local-command-stdout>');
      expect(result).not.toContain('</local-command-stdout>');
    });

    // 【補足】描画は 40 件ずつのチャンク（chunk）に分けて行われる（exportRenderer.tsx の DEFAULT_CHUNK_SIZE）。
    // 45 件のメッセージで 2 チャンクにまたがるようにし、渡した思考表示設定（inlineThinkingMode）が
    // 2 つ目以降のチャンクでも使われることを確認する。
    // - 'off': 思考（thinking）は出力されない。'full': 各思考がちょうど 1 回出力される。
    // split(...) の結果の長さが 2 なら、その文字列がちょうど 1 回だけ含まれることを意味する。
    // `as const` は配列を readonly のリテラル型 ['off', 'full'] として扱わせ、引数の型を 'off' | 'full' に絞るため。
    it.each(['off', 'full'] as const)(
      'uses supplied thinking settings across chunks (%s)',
      async (inlineThinkingMode) => {
        const messages: Message[] = Array.from(
          { length: 45 },
          (_, index): Message => ({
            type: 'assistant',
            uuid: `assistant-${index}`,
            timestamp: '2026-04-21T10:00:01.000Z',
            message: {
              id: `msg_${index}`,
              type: 'message',
              role: 'assistant',
              stop_sequence: null,
              container: null,
              context_management: null,
              usage: cloneUsage(),
              model: 'test-model',
              stop_reason: 'end_turn',
              content: [
                {
                  type: 'thinking',
                  thinking: `Thought [${index}]`,
                  signature: '',
                },
                { type: 'text', text: `Answer [${index}]` },
              ],
            },
          }),
        );
        const settings = createMockSettings({ ui: { inlineThinkingMode } });

        const result = await renderMessagesToPlainText(messages, settings);

        for (let index = 0; index < messages.length; index++) {
          expect(result.split(`Answer [${index}]`)).toHaveLength(2);
          if (inlineThinkingMode === 'off') {
            expect(result).not.toContain(`Thought [${index}]`);
          } else {
            expect(result.split(`Thought [${index}]`)).toHaveLength(2);
          }
        }
      },
    );

    it('returns an empty string when no messages are provided', async () => {
      const result = await renderMessagesToPlainText([], createMockSettings());
      expect(result).toBe('');
    });
  });

  // 【補足】エクスポート先のファイル名を自動生成・整形する関数のテスト。
  describe('filename utilities', () => {
    // 【補足】"/help" のようなスラッシュコマンドは飛ばし、最初の意味のあるユーザー入力から
    // 「日時-入力内容のスラッグ.txt」というファイル名を作ることを確認する。
    // new Date(2026, 3, 21, ...) の月は 0 始まりなので 3 は 4 月（Java の旧 Date/Calendar と同じ）。
    it('builds a default filename from the first meaningful user prompt', () => {
      const messages: Message[] = [
        {
          type: 'user',
          uuid: 'user-1',
          timestamp: '2026-04-21T10:00:00.000Z',
          message: {
            role: 'user',
            content: '/help',
          },
        },
        {
          type: 'user',
          uuid: 'user-2',
          timestamp: '2026-04-21T10:00:01.000Z',
          message: {
            role: 'user',
            content: 'Generate release notes for Qwen CLI',
          },
        },
      ];

      expect(
        buildDefaultExportFilename(messages, new Date(2026, 3, 21, 10, 0, 2)),
      ).toBe('2026-04-21-100002-generate-release-notes-for-qwen-cli.txt');
    });

    // 【補足】多くのファイルシステムでファイル名の上限は 255 文字。長い入力でも上限内に収まり、拡張子 .txt が残ることを確認する。
    it('caps the generated default filename length', () => {
      const longPrompt = 'a'.repeat(400);
      const messages: Message[] = [
        {
          type: 'user',
          uuid: 'user-1',
          timestamp: '2026-04-21T10:00:00.000Z',
          message: {
            role: 'user',
            content: longPrompt,
          },
        },
      ];

      const filename = buildDefaultExportFilename(
        messages,
        new Date(2026, 3, 21, 10, 0, 2),
      );

      expect(filename.endsWith('.txt')).toBe(true);
      expect(filename.length).toBeLessThanOrEqual(255);
    });

    // 【補足】拡張子がない場合も .md など別の拡張子の場合も、出力形式に合わせて .txt にそろえる。
    it('normalizes filenames to .txt', () => {
      expect(normalizeExportFilename('conversation')).toBe('conversation.txt');
      expect(normalizeExportFilename('conversation.md')).toBe(
        'conversation.txt',
      );
    });

    // 【補足】小文字化し、記号を除き、空白をハイフンにした ASCII のスラッグ（slug）にする。ファイル名として安全な文字だけにするため。
    it('sanitizes filenames to ascii slugs', () => {
      expect(sanitizeExportFilename('Release Notes: Qwen CLI!')).toBe(
        'release-notes-qwen-cli',
      );
    });
  });
});
