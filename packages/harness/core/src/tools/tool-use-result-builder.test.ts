/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  ToolUseResultBuilder,
  partListUnionToContent,
} from './tool-use-result-builder.js';
import type { ToolUseContext } from './tool-types.js';
import type { ToolResultContent } from './tool-result-message.js';
import type { PartListUnion } from '@google/genai';
import { READ_FILE_TOOL_NAME } from './tool-names.js';

// 【補足】このファイルの役割: tool-use-result-builder.ts のユニットテスト。
// 検証対象は 2 つ:
//   1. partListUnionToContent() — ツールが返す Gemini 形式（@google/genai の PartListUnion）の結果を、
//      このハーネス内部の「ツール結果コンテンツ」（ToolResultContent: text / image ブロックの配列）へ変換する関数。
//      streaming-tool-executor.ts（tools/ と tool-executor/streaming/ の両方）から呼ばれる。
//   2. ToolUseResultBuilder — 1 回のツール呼び出し（tool_use）に対して LLM へ返すメッセージ列
//      （pre-hook コンテキスト → tool_result → post-hook コンテキスト → 補助メッセージ → stop）を組み立てるクラス。
// メッセージの順序や内容が崩れると、LLM が受け取る会話履歴が壊れる（tool_result が対応する呼び出しと
// 結び付かない、フックの追加情報が欠落する等）ため、細かく検証している。
// なお it() のタイトルの一部は中国語（元の開発者による）で、日本語訳は直前のコメントに記す。

// ---------------------------------------------------------------------------
// partListUnionToContent
// ---------------------------------------------------------------------------
// （partListUnionToContent のテスト群）

// 【補足】入力の形ごと（文字列 / Part 配列 / 単一 Part）に変換結果を確認する。
// Part は Gemini API のメッセージ部品で、{ text } / { inlineData: base64 画像 } / { fileData: URL } などの形がある。
describe('partListUnionToContent', () => {
  // 【補足】文字列はそのまま返る（配列化しない）ことを確認。
  it('returns string unchanged when input is a string', () => {
    expect(partListUnionToContent('hello')).toBe('hello');
  });

  it('returns empty string unchanged', () => {
    expect(partListUnionToContent('')).toBe('');
  });

  // 【補足】タイトル訳:「ホスト側（Gemini 形式）のテキスト結果を、ツール域のコンテンツブロックに変換する」。
  // { text } の Part が { type: 'text', text } ブロックになることを確認。
  it('将宿主文本结果转换为工具域内容块', () => {
    const result = partListUnionToContent([
      { text: 'line 1' },
      { text: 'line 2' },
    ]);
    expect(result).toEqual([
      { type: 'text', text: 'line 1' },
      { type: 'text', text: 'line 2' },
    ]);
  });

  // 【補足】inlineData（base64 埋め込み画像）は type: 'image' / source.type: 'base64' に変換される。
  // mimeType（Gemini 側の名前）が mediaType（内部側の名前）に詰め替えられる点に注意。
  it('converts Part[] with inlineData to image parts', () => {
    const result = partListUnionToContent([
      { inlineData: { data: 'base64data', mimeType: 'image/jpeg' } },
    ]);
    expect(result).toEqual([
      {
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/jpeg',
          data: 'base64data',
        },
      },
    ]);
  });

  // 【補足】mimeType が無い場合は image/png とみなす既定値を確認。
  it('defaults inlineData mimeType to image/png', () => {
    const result = partListUnionToContent([{ inlineData: { data: 'abc' } }]);
    // 【補足】戻り値は「string | 配列」のユニオン型。string なら throw することで、以降の行では
    // TypeScript が result を配列型に絞り込む（型の絞り込み / narrowing。Java のキャスト不要版のようなもの）。
    // エラーメッセージの訳:「ツール域の画像ブロックが出力されるべき」。
    if (typeof result === 'string') throw new Error('应输出工具域图片块');
    expect(result[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png' },
    });
  });

  // 【補足】LLM API が受け付けない画像形式（SVG 等）は送らず、テキストのプレースホルダーに置き換える。
  // そのまま送るとプロバイダー側で API エラーになるため、ここで弾くのが目的。
  // 対応形式は PNG / JPEG / GIF / WebP（utils/supportedImageTypes.ts で判定）。
  it('replaces unsupported inline SVG data with a text placeholder', () => {
    const result = partListUnionToContent([
      { inlineData: { data: 'PHN2Zz4=', mimeType: 'image/svg+xml' } },
    ]);
    expect(result).toEqual([
      {
        type: 'text',
        text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
      },
    ]);
  });

  // 【補足】fileData（URL 参照の画像）は source.type: 'url' の画像ブロックになる（base64 化はしない）。
  it('converts image fileData to URL image parts', () => {
    const result = partListUnionToContent([
      {
        fileData: {
          fileUri: 'https://assets.example.test/read-image.png',
          mimeType: 'image/png',
        },
      },
    ]);
    expect(result).toEqual([
      {
        type: 'image',
        source: {
          type: 'url',
          url: 'https://assets.example.test/read-image.png',
        },
      },
    ]);
  });

  // 【補足】URL 参照でも非対応形式ならプレースホルダーに置き換えることを確認（inlineData と同じ扱い）。
  it('replaces unsupported SVG fileData with a text placeholder', () => {
    const result = partListUnionToContent([
      {
        fileData: {
          fileUri: 'https://assets.example.test/diagram.svg',
          mimeType: 'image/svg+xml',
        },
      },
    ]);
    expect(result).toEqual([
      {
        type: 'text',
        text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
      },
    ]);
  });

  it('converts string items in Part[] to text parts', () => {
    // @google/genai PartListUnion allows string[] too
    // （@google/genai の PartListUnion は string[] も許容する）
    // 【補足】`as unknown as PartListUnion` は型を強制的に合わせる二段キャスト（テスト用の入力を作るための便宜）。
    const result = partListUnionToContent([
      'hello',
      'world',
    ] as unknown as PartListUnion);
    expect(result).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'text', text: 'world' },
    ]);
  });

  // 【補足】空配列は "(no content)" という文字列になる。空の tool_result を LLM に返すと
  // プロバイダーによってはエラーや混乱の原因になるため、明示的な文字列で埋める【推測】。
  it('returns "(no content)" for empty Part[]', () => {
    expect(partListUnionToContent([])).toBe('(no content)');
  });

  // 【補足】data が空の画像 Part は捨て、有効なテキストだけが残ることを確認。
  it('skips inlineData parts with no data', () => {
    const result = partListUnionToContent([
      { inlineData: { data: '', mimeType: 'image/png' } },
      { text: 'valid' },
    ]);
    expect(result).toEqual([{ type: 'text', text: 'valid' }]);
  });

  // 【補足】配列でない単一 Part の場合: text があれば文字列として返す。
  it('handles a single Part object with text', () => {
    const result = partListUnionToContent({
      text: 'solo',
    } as unknown as PartListUnion);
    expect(result).toBe('solo');
  });

  // 【補足】text の無い単一 Part（functionCall 等）は情報を落とさないよう JSON 文字列化して返す。
  it('JSON-stringifies a single Part object without text', () => {
    const result = partListUnionToContent({
      functionCall: { name: 'x' },
    } as unknown as PartListUnion);
    expect(result).toBe(JSON.stringify({ functionCall: { name: 'x' } }));
  });
});

// ---------------------------------------------------------------------------
// ToolUseResultBuilder
// ---------------------------------------------------------------------------
// （ToolUseResultBuilder のテスト群）

// 【補足】ToolUseResultBuilder はビルダーパターン（Java の StringBuilder や Lombok @Builder と同じ発想）。
// コンストラクタに (toolCallId, ツール名) を渡し、add* メソッドで部品を積み、build() で
// ToolResultMessage[] を得る。各要素の message.type は
// 'tool_result' | 'hook_context' | 'supplementary' | 'stop' の判別可能ユニオン（discriminated union）。
// テスト中の `if (messages[0].message.type === 'tool_result')` は、type の値で型を絞り込み、
// その型固有のフィールド（toolCallId など）へ安全にアクセスするための書き方。
describe('ToolUseResultBuilder', () => {
  // 【補足】最小構成（ツール結果だけ）の場合の出力を確認する。
  describe('build() with only addToolResult', () => {
    // 【補足】tool_result が 1 件だけ生成され、呼び出し ID・内容・エラーフラグが保持されること。
    // toolCallId は LLM が発行したツール呼び出し ID で、これが一致しないと LLM 側で結果を対応付けられない。
    it('produces a single tool_result message', () => {
      const builder = new ToolUseResultBuilder('call-1', READ_FILE_TOOL_NAME);
      builder.addToolResult('file contents', false);

      const messages = builder.build();
      expect(messages).toHaveLength(1);
      expect(messages[0].message.type).toBe('tool_result');
      if (messages[0].message.type === 'tool_result') {
        expect(messages[0].message.toolCallId).toBe('call-1');
        expect(messages[0].message.content).toBe('file contents');
        expect(messages[0].message.isError).toBe(false);
      }
    });

    // 【補足】addToolResult の第 2 引数 true が isError: true として反映されること（LLM にエラーと伝える）。
    it('marks error tool_results correctly', () => {
      const builder = new ToolUseResultBuilder('call-2', 'bash');
      builder.addToolResult('Permission denied', true);

      const messages = builder.build();
      expect(messages[0].message.type).toBe('tool_result');
      if (messages[0].message.type === 'tool_result') {
        expect(messages[0].message.isError).toBe(true);
      }
    });

    // 【補足】タイトル訳:「ツール域の結果コンテンツをそのまま保持する」。
    // toEqual（値が等しい）に加えて toBe（同一参照）も確認し、ビルダーが配列をコピー・変換しないことを保証する。
    it('保留工具域结果内容', () => {
      const content: ToolResultContent = [
        { type: 'text', text: 'prefix' },
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'abc' },
        },
      ];
      const builder = new ToolUseResultBuilder('call-3', 'screenshot');
      builder.addToolResult(content, false);

      const messages = builder.build();
      if (messages[0].message.type === 'tool_result') {
        expect(messages[0].message.content).toEqual(content);
        expect(messages[0].message.content).toBe(content);
      }
    });

    // 【補足】タイトル訳:「読み取り専用（freeze 済み）のツール域コンテンツを受け取り、キャッシュ指定・
    // エラーフラグ・呼び出し ID の帰属を保持する」。
    // Object.freeze で凍結した入力でも例外なく扱え、cacheControl（プロンプトキャッシュ指定）も落とさないことを検証。
    // `as const` はリテラル型（'text' など）として固定する指定、`satisfies` は型に適合するかだけを
    // チェックし推論された型は保つ演算子（Java には直接の対応なし）。
    it('收集只读工具域内容并保留缓存、错误标记和调用归属', () => {
      const content = Object.freeze([
        Object.freeze({
          type: 'text' as const,
          text: 'details',
          cacheControl: Object.freeze({
            type: 'ephemeral' as const,
            ttl: '5m',
          }),
        }),
        Object.freeze({
          type: 'image' as const,
          source: Object.freeze({
            type: 'url' as const,
            url: 'https://assets.example.test/tool.png',
          }),
        }),
      ]) satisfies ToolResultContent;
      const builder = new ToolUseResultBuilder('frozen-call', 'screenshot');
      builder.addToolResult(content, true);
      expect(builder.build()[0].message).toEqual({
        type: 'tool_result',
        toolCallId: 'frozen-call',
        content,
        isError: true,
      });
    });
  });

  // 【補足】addNewMessages: ツールが tool_result とは別に会話へ追加したいメッセージ（例: 読み込んだ画像を
  // 別の user メッセージとして渡す）を 'supplementary' として積む。
  describe('addNewMessages', () => {
    // 【補足】補助メッセージが tool_result の後ろに、渡した順で追加されること。
    it('appends supplementary messages after tool_result', () => {
      const builder = new ToolUseResultBuilder('call-4', READ_FILE_TOOL_NAME);
      builder.addToolResult('ok', false);
      builder.addNewMessages([
        { role: 'user', content: 'supplementary text' },
        { role: 'user', content: [{ text: 'multi-modal' }] },
      ]);

      const messages = builder.build();
      expect(messages).toHaveLength(3);
      expect(messages[0].message.type).toBe('tool_result');
      expect(messages[1].message.type).toBe('supplementary');
      expect(messages[2].message.type).toBe('supplementary');

      if (messages[1].message.type === 'supplementary') {
        expect(messages[1].message.content).toBe('supplementary text');
      }
    });

    // 【補足】undefined / 空配列を渡しても例外にならず、何も追加されないこと（ツールが newMessages を返さない通常ケース）。
    it('handles undefined newMessages gracefully', () => {
      const builder = new ToolUseResultBuilder('call-5', 'test');
      builder.addToolResult('ok', false);
      builder.addNewMessages(undefined);

      const messages = builder.build();
      expect(messages).toHaveLength(1);
    });

    it('handles empty newMessages array gracefully', () => {
      const builder = new ToolUseResultBuilder('call-6', 'test');
      builder.addToolResult('ok', false);
      builder.addNewMessages([]);

      const messages = builder.build();
      expect(messages).toHaveLength(1);
    });
  });

  // 【補足】addPreHookContext: ツール実行前フック（PreToolUse hook。ユーザー設定のスクリプト等）が返した
  // 追加コンテキスト（additionalContext）を hook_context メッセージとして積む。
  describe('addPreHookContext', () => {
    // 【補足】先に呼べば tool_result より前に並び、source が 'PreToolUse:<ツール名>' になること。
    // ビルダーは並べ替えをしないので、呼び出し順がそのまま出力順になる。
    it('inserts hook_context before tool_result when called first', () => {
      const builder = new ToolUseResultBuilder('call-7', 'bash');
      builder.addPreHookContext({ additionalContext: 'CWD is /home' });
      builder.addToolResult('ok', false);

      const messages = builder.build();
      expect(messages).toHaveLength(2);
      expect(messages[0].message.type).toBe('hook_context');
      if (messages[0].message.type === 'hook_context') {
        expect(messages[0].message.source).toBe('PreToolUse:bash');
        expect(messages[0].message.text).toBe('CWD is /home');
      }
      expect(messages[1].message.type).toBe('tool_result');
    });

    it('skips when hookResult is undefined', () => {
      const builder = new ToolUseResultBuilder('call-8', 'bash');
      builder.addPreHookContext(undefined);
      builder.addToolResult('ok', false);

      expect(builder.build()).toHaveLength(1);
    });

    // 【補足】フック結果があっても additionalContext が無ければ（許可判定だけ等）メッセージを作らない。
    it('skips when additionalContext is undefined', () => {
      const builder = new ToolUseResultBuilder('call-9', 'bash');
      builder.addPreHookContext({ hookPermissionResult: 'allow' });
      builder.addToolResult('ok', false);

      expect(builder.build()).toHaveLength(1);
    });
  });

  // 【補足】addPostHookContext: ツール実行後フック（PostToolUse hook）の追加コンテキストを積む。
  // pre と違い additionalContexts は配列で、要素ごとに 1 メッセージになる。
  describe('addPostHookContext', () => {
    it('inserts hook_context messages after tool_result', () => {
      const builder = new ToolUseResultBuilder('call-10', 'write');
      builder.addToolResult('ok', false);
      builder.addPostHookContext({
        additionalContexts: ['File was backed up', 'Lint passed'],
      });

      const messages = builder.build();
      expect(messages).toHaveLength(3);
      expect(messages[1].message.type).toBe('hook_context');
      expect(messages[2].message.type).toBe('hook_context');
      if (messages[1].message.type === 'hook_context') {
        expect(messages[1].message.source).toBe('PostToolUse:write');
        expect(messages[1].message.text).toBe('File was backed up');
      }
    });

    it('skips when hookResult is undefined', () => {
      const builder = new ToolUseResultBuilder('call-11', 'test');
      builder.addToolResult('ok', false);
      builder.addPostHookContext(undefined);

      expect(builder.build()).toHaveLength(1);
    });
  });

  // 【補足】addStop: フック等がエージェントループの停止を要求したとき、その理由を stop メッセージとして末尾に積む。
  describe('addStop', () => {
    it('appends a stop message last', () => {
      const builder = new ToolUseResultBuilder('call-12', 'bash');
      builder.addToolResult('ok', false);
      builder.addStop('hook requested stop');

      const messages = builder.build();
      expect(messages).toHaveLength(2);
      expect(messages[1].message.type).toBe('stop');
      if (messages[1].message.type === 'stop') {
        expect(messages[1].message.reason).toBe('hook requested stop');
      }
    });
  });

  // 【補足】全種類のメッセージを規定順で積んだときに、その順序が保たれることを確認する総合テスト。
  describe('full pipeline ordering', () => {
    it('maintains [preHook, tool_result, postHook, supplementary, stop] order', () => {
      const builder = new ToolUseResultBuilder('call-13', READ_FILE_TOOL_NAME);
      builder.addPreHookContext({ additionalContext: 'pre ctx' });
      builder.addToolResult('file data', false);
      builder.addPostHookContext({ additionalContexts: ['post ctx'] });
      builder.addNewMessages([{ role: 'user', content: 'image data' }]);
      builder.addStop('user requested');

      const messages = builder.build();
      const types = messages.map((m) => m.message.type);
      expect(types).toEqual([
        'hook_context', // pre （実行前フック）
        'tool_result', // main （ツール本体の結果）
        'hook_context', // post （実行後フック）
        'supplementary', // newMessages （補助メッセージ）
        'stop', // stop （停止要求）
      ]);
    });
  });

  // 【補足】contextModifier: ツールが「以降のツール実行で使う ToolUseContext を書き換える関数」を返せる仕組み。
  // ビルダーはそれを保持し、tool_result メッセージにも { toolCallId, modifyContext } として添付する。
  // 実行器（streaming-tool-executor.ts）側がこれを使ってコンテキストを更新する。
  describe('contextModifier', () => {
    // 【補足】`...ctx` はスプレッド構文。元オブジェクトをコピーし callId だけ上書きした新オブジェクトを返す。
    it('stores contextModifier and exposes via getContextModifier()', () => {
      const modifier = (ctx: ToolUseContext): ToolUseContext => ({
        ...ctx,
        callId: 'modified',
      });

      const builder = new ToolUseResultBuilder('call-14', 'bash');
      builder.addToolResult('ok', false, modifier);

      expect(builder.getContextModifier()).toBe(modifier);
    });

    // 【補足】`!`（非 null アサーション）は「ここでは undefined でない」とコンパイラに伝える記法。
    it('attaches contextModifier to the tool_result message', () => {
      const modifier = (ctx: ToolUseContext): ToolUseContext => ctx;

      const builder = new ToolUseResultBuilder('call-15', 'bash');
      builder.addToolResult('ok', false, modifier);

      const messages = builder.build();
      expect(messages[0].contextModifier).toBeDefined();
      expect(messages[0].contextModifier!.toolCallId).toBe('call-15');
      expect(messages[0].contextModifier!.modifyContext).toBe(modifier);
    });

    it('returns undefined when no contextModifier provided', () => {
      const builder = new ToolUseResultBuilder('call-16', 'bash');
      builder.addToolResult('ok', false);

      expect(builder.getContextModifier()).toBeUndefined();
      expect(builder.build()[0].contextModifier).toBeUndefined();
    });
  });

  // 【補足】build() は内部配列をそのまま返さず、毎回新しい配列（防御的コピー）を返すことを確認。
  // 呼び出し側が戻り値を変更してもビルダー内部の状態が壊れないようにするため。
  describe('build() immutability', () => {
    it('returns a defensive copy', () => {
      const builder = new ToolUseResultBuilder('call-17', 'test');
      builder.addToolResult('ok', false);

      const first = builder.build();
      const second = builder.build();

      expect(first).toEqual(second);
      expect(first).not.toBe(second); // different array instances （別の配列インスタンスであること）
    });
  });
});
