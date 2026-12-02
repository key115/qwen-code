/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bridgeClient.ts の A2UI（エージェントが UI を宣言的に描画させるコマンド形式）
// 抽出ヘルパー 3 つ（splitA2uiText / isA2uiToolMeta / extractA2uiToolUpdate）の単体テスト。
// 本番では BridgeClient.prepareSessionUpdateFrames()（packages/acp-bridge/src/bridgeClient.ts）が
// extractA2uiToolUpdate() を呼び、A2UI ツールの結果から JSON コマンドを取り出して
// `sessionUpdate:'a2ui'` フレームとして別配信し、元のツール結果フレームはフォールバックテキストに
// 置き換える（サニタイズ）。生の JSON がトランスクリプトや SSE に流れないことがここでの主な検証対象。
// 【補足】vitest は Java の JUnit に相当するテストフレームワーク。describe がテストクラス、it がテストメソッドに近い。
import { describe, it, expect } from 'vitest';
import {
  splitA2uiText,
  isA2uiToolMeta,
  extractA2uiToolUpdate,
} from './bridgeClient.js';

// 【補足】`Parameters<typeof f>[0]` は関数 f の第 1 引数の型を取り出す TypeScript のユーティリティ型。
// ここでは SessionNotification（ACP のセッション通知）型を import せずに参照するために使っている。
type Params = Parameters<typeof extractA2uiToolUpdate>[0];

// 【補足】テスト用の tool_call_update 通知を組み立てるファクトリ。
// text を渡すと ACP の ToolCallContent 形式（content[].content.text）で結果テキストを入れ、
// rawOutput を渡すと同じテキストを rawOutput にも入れる。`...(cond ? {...} : {})` は
// 条件付きでプロパティを追加するスプレッド構文のイディオム。
// `as unknown as Params` は型を強制変換するキャストで、テストで最小限のフィールドだけ渡すために使う。

function toolUpdate(opts: {
  toolName?: string;
  serverId?: string;
  text?: string;
  rawOutput?: string;
  sessionUpdate?: string;
}): Params {
  return {
    sessionId: 'sess-1',
    update: {
      sessionUpdate: opts.sessionUpdate ?? 'tool_call_update',
      toolCallId: 'call-1',
      _meta: { toolName: opts.toolName, serverId: opts.serverId },
      ...(opts.text !== undefined
        ? {
            content: [
              { type: 'content', content: { type: 'text', text: opts.text } },
            ],
          }
        : {}),
      ...(opts.rawOutput !== undefined ? { rawOutput: opts.rawOutput } : {}),
    },
  } as unknown as Params;
}

// 【補足】指定サーフェス（描画領域）向けの A2UI コマンド JSON 文字列を作るヘルパー。
// kind は createSurface / updateComponents 等のコマンド種別（既定は updateComponents）。
const CMD = (surfaceId: string, kind = 'updateComponents') =>
  `{"version":"v0.9","${kind}":{"surfaceId":"${surfaceId}","components":[]}}`;

// 【補足】splitA2uiText: テキスト先頭の JSON 配列と、その後ろのフォールバックテキストを分割する関数の検証。
describe('splitA2uiText', () => {
  // 【補足】正常系: 先頭の配列がコマンドとして取れ、改行後の文字列がフォールバックになること。
  it('extracts a leading array and returns the remaining fallback text', () => {
    const out = splitA2uiText(`[${CMD('s1')}]\nrendered a card`);
    expect(out).not.toBeNull();
    const [commands, fallback] = out!;
    expect(commands).toHaveLength(1);
    expect(fallback).toBe('rendered a card');
  });

  // 【補足】先頭の空白・改行を読み飛ばすこと、配列の後ろに何も無ければフォールバックが空文字になること。
  // `out!` の `!` は非 null アサーション（null でないとコンパイラに伝える）。
  it('tolerates leading whitespace and empty fallback', () => {
    const out = splitA2uiText(`  \n[${CMD('s1')}]`);
    expect(out).not.toBeNull();
    expect(out![1]).toBe('');
  });

  // 【補足】括弧の深さ追跡が、入れ子の配列や文字列内のエスケープ済み引用符・`]` に惑わされないこと
  // （文字列内の `]` で配列終端と誤判定すると JSON.parse が失敗してしまう）。
  it('handles nested arrays and escaped quotes inside strings', () => {
    const text =
      '[{"version":"v0.9","updateDataModel":{"surfaceId":"s1","path":"/","value":{"rows":[[1,2],[3,4]],"note":"a \\"quoted\\" ] bracket"}}}] tail';
    const out = splitA2uiText(text);
    expect(out).not.toBeNull();
    const [commands, fallback] = out!;
    expect(commands).toHaveLength(1);
    expect(fallback).toBe('tail');
  });

  // 【補足】先頭が `[` でなければ（途中に配列があってもオブジェクトでも）A2UI とみなさないこと。
  it('returns null for text not starting with an array', () => {
    expect(splitA2uiText('hello [1,2]')).toBeNull();
    expect(splitA2uiText('{"a":1}')).toBeNull();
  });

  // 【補足】括弧が閉じていない不完全な入力は null（例外を投げない）こと。
  it('returns null for unbalanced brackets', () => {
    expect(splitA2uiText('[{"a":[1,2}')).toBeNull();
  });

  // 【補足】空配列はコマンド無しとして null、JSON として不正な配列も null になること。
  it('returns null for an empty array or invalid JSON', () => {
    expect(splitA2uiText('[] tail')).toBeNull();
    expect(splitA2uiText('[{"a":}] tail')).toBeNull();
  });
});

// 【補足】isA2uiToolMeta: ツールのメタ情報（_meta.serverId / toolName）から A2UI ツールかを判定する関数の検証。
describe('isA2uiToolMeta', () => {
  // 【補足】serverId に "a2ui" を含めば（大文字小文字を問わず）ツール名に関係なく A2UI と判定すること。
  // サーバーに新ツールを追加してもコード変更不要にするための設計。
  it('matches when serverId contains "a2ui" regardless of tool name', () => {
    expect(isA2uiToolMeta({ serverId: 'a2ui-ui', toolName: 'anything' })).toBe(
      true,
    );
    expect(
      isA2uiToolMeta({
        serverId: 'dq-A2UI',
        toolName: 'present_quality_report',
      }),
    ).toBe(true);
  });

  // 【補足】serverId が無い古いフレーム／リプレイ向けに、既知のツール名（`mcp__x__present_ui` のような
  // `__` 区切りの末尾一致を含む）で判定するフォールバックが働くこと。
  it('falls back to known tool names when serverId is absent', () => {
    expect(isA2uiToolMeta({ toolName: 'mcp__legacy__present_ui' })).toBe(true);
    expect(isA2uiToolMeta({ toolName: 'present_choices' })).toBe(true);
  });

  // 【補足】無関係なツールやメタ情報なし（undefined）を A2UI と誤判定しないこと。
  it('rejects unrelated tools and missing meta', () => {
    expect(
      isA2uiToolMeta({ serverId: 'github', toolName: 'create_issue' }),
    ).toBe(false);
    expect(isA2uiToolMeta(undefined)).toBe(false);
  });
});

// 【補足】extractA2uiToolUpdate: 通知全体から A2UI コマンドを抽出し、サニタイズ済み通知を作る関数の検証。
describe('extractA2uiToolUpdate', () => {
  // 【補足】対象外の通知は null（= そのまま転送）になること。1 つ目は sessionUpdate が tool_call
  // （結果ではなく呼び出し開始）なので対象外、2 つ目は A2UI ではないシェルツールなので対象外。
  it('ignores non tool_call_update notifications and non-a2ui tools', () => {
    expect(
      extractA2uiToolUpdate(
        toolUpdate({
          toolName: 'present_ui',
          serverId: 'a2ui-ui',
          text: `[${CMD('s1')}]`,
          sessionUpdate: 'tool_call',
        }),
      ),
    ).toBeNull();
    expect(
      extractA2uiToolUpdate(
        toolUpdate({ toolName: 'run_shell_command', text: `[${CMD('s1')}]` }),
      ),
    ).toBeNull();
  });

  // 【補足】主要な正常系。3 つのコマンドがサーフェス s1（2 件）と s2（1 件）に初出順でまとめられること、
  // toolCallId が callId として返ること、サニタイズ後の content と rawOutput の両方から
  // コマンド JSON が消えてフォールバックテキストだけになることを確認する。
  it('extracts commands, groups by surface, and sanitizes the original frame', () => {
    const text = `[${CMD('s1', 'createSurface')},${CMD('s1')},${CMD('s2')}]\nfallback summary`;
    const result = extractA2uiToolUpdate(
      toolUpdate({
        serverId: 'a2ui-ui',
        toolName: 'mcp__a2ui-ui__present_ui',
        text,
        rawOutput: text,
      }),
    );
    expect(result).not.toBeNull();
    expect(result!.callId).toBe('call-1');
    expect(result!.surfaces.map((s) => s.surfaceId)).toEqual(['s1', 's2']);
    expect(result!.surfaces[0].commands).toHaveLength(2);
    expect(result!.surfaces[1].commands).toHaveLength(1);
    const sanitized = result!.sanitizedParams as unknown as {
      update: {
        content: Array<{ content: { text: string } }>;
        rawOutput: string;
      };
    };
    expect(sanitized.update.content[0].content.text).toBe('fallback summary');
    expect(sanitized.update.rawOutput).toBe('fallback summary');
    expect(sanitized.update.content[0].content.text).not.toContain(
      'createSurface',
    );
  });

  // 【補足】updateDataModel だけの結果も正当なコマンドとして扱うこと、フォールバックテキストが空のときは
  // プレースホルダー '[A2UI surface rendered]' で置き換えること。toolName 無しでも serverId だけで検出される。
  it('accepts updateDataModel-only results and uses the placeholder when fallback is empty', () => {
    const text = `[{"version":"v0.9","updateDataModel":{"surfaceId":"s9","path":"/x","value":1}}]`;
    const result = extractA2uiToolUpdate(
      toolUpdate({ serverId: 'a2ui-ui', text }),
    );
    expect(result).not.toBeNull();
    expect(result!.surfaces).toEqual([
      {
        surfaceId: 's9',
        commands: [
          {
            version: 'v0.9',
            updateDataModel: { surfaceId: 's9', path: '/x', value: 1 },
          },
        ],
      },
    ]);
    const sanitized = result!.sanitizedParams as unknown as {
      update: { content: Array<{ content: { text: string } }> };
    };
    expect(sanitized.update.content[0].content.text).toBe(
      '[A2UI surface rendered]',
    );
  });

  // 【補足】surfaceId を持たないコマンドは捨てられ surfaces は空になるが、A2UI 出力として検出された以上
  // サニタイズは行われ、生の JSON（'noop' を含む）がトランスクリプトへ漏れないこと。
  it('sanitizes detected a2ui output even when no command carries a surfaceId', () => {
    const text = '[{"version":"v0.9","noop":{}}]\nfallback summary';
    const result = extractA2uiToolUpdate(
      toolUpdate({
        serverId: 'a2ui-ui',
        text,
        rawOutput: text,
      }),
    );
    expect(result).not.toBeNull();
    expect(result!.surfaces).toEqual([]);
    const sanitized = result!.sanitizedParams as unknown as {
      update: {
        content: Array<{ content: { text: string } }>;
        rawOutput: string;
      };
    };
    expect(sanitized.update.content[0].content.text).toBe('fallback summary');
    expect(sanitized.update.rawOutput).toBe('fallback summary');
    expect(sanitized.update.content[0].content.text).not.toContain('noop');
  });

  // 【補足】A2UI サーバーからの結果でも、テキストが JSON 配列で始まらなければ null（加工せず転送）になること。
  it('returns null when text is not a2ui', () => {
    expect(
      extractA2uiToolUpdate(
        toolUpdate({ serverId: 'a2ui-ui', text: 'plain text result' }),
      ),
    ).toBeNull();
  });
});
