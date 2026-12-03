/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-resource-content.ts の単体テスト。
// MCP サーバーのリソース（resources/read の結果）を、LLM に渡せる Part 配列（@google/genai の型）へ整形する処理を検証する。
//   - テキストはランダムな nonce（使い捨て乱数）付きの区切り行で囲む → サーバーが偽の区切り行を混ぜて
//     LLM を騙す（プロンプトインジェクション）のを防ぐ。
//   - テキスト・バイナリ（blob、base64）それぞれ累積の文字数上限を超えたら切り詰め／スキップし、truncated を立てる
//     → 巨大なリソースでコンテキストウィンドウを溢れさせないため。
//   - summarizeMcpResource() は UI 表示用の短い要約文を作る。
// 利用元: read-mcp-resource.ts（リソース読み取りツール）、mcp-client.ts、cli の atCommandProcessor.ts（@参照）など。
import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import {
  MAX_MCP_RESOURCE_BLOB_CHARS,
  MAX_MCP_RESOURCE_TEXT_CHARS,
  formatMcpResourceContents,
  summarizeMcpResource,
} from './mcp-resource-content.js';

// 【補足】Part 配列からテキスト部分だけを連結して返すヘルパー（inlineData の Part は空文字扱い）。
const textOf = (parts: Part[]) =>
  parts.map((p) => (p as { text?: string }).text ?? '').join('');

// 【補足】区切り行に埋め込まれた「[8 桁の 16 進数]」形式の nonce をすべて抜き出すヘルパー。
const noncesOf = (joined: string) =>
  [...joined.matchAll(/\[([0-9a-f]{8})\]/g)].map((m) => m[1]);

describe('formatMcpResourceContents', () => {
  it('frames text content with nonce-attributed delimiters', () => {
    const out = formatMcpResourceContents(
      { contents: [{ uri: 'x://a', text: 'hello' }] },
      'srv:x://a',
    );
    expect(out.truncated).toBe(false);
    expect(out.textChars).toBe(5);
    const joined = textOf(out.parts);
    expect(joined).toContain('--- Content from MCP resource srv:x://a [');
    expect(joined).toContain('hello');
    expect(joined).toContain('--- End of MCP resource srv:x://a [');
    // The same per-call nonce appears in both delimiters and is unforgeable by
    // server content (it can't predict the random value).
    // 呼び出しごとの同じ nonce が開始・終了の両方の区切りに現れ、サーバー側の内容からは
    // 偽造できない（乱数値を予測できないため）。
    const nonces = noncesOf(joined);
    expect(nonces).toHaveLength(2);
    expect(nonces[0]).toBe(nonces[1]);
  });

  it('caps text at MAX_MCP_RESOURCE_TEXT_CHARS and flags truncation', () => {
    const big = 'a'.repeat(MAX_MCP_RESOURCE_TEXT_CHARS + 100);
    const out = formatMcpResourceContents(
      { contents: [{ uri: 'x://a', text: big }] },
      'srv:x://a',
    );
    expect(out.truncated).toBe(true);
    expect(out.textChars).toBe(MAX_MCP_RESOURCE_TEXT_CHARS);
    // The closing delimiter carries a truncation notice so the model knows the
    // content is incomplete despite seeing an "End of MCP resource" marker.
    // 終了区切りに切り詰めの注記が付くので、モデルは「End of MCP resource」マーカーを見ても
    // 内容が不完全だと分かる。
    expect(textOf(out.parts)).toContain('[Content truncated');
  });

  // 【補足】境界値テスト: ちょうど上限の長さなら切り詰め扱いにしない（off-by-one の防止）。
  it('does not flag truncation when text is exactly at the cap', () => {
    const exact = 'a'.repeat(MAX_MCP_RESOURCE_TEXT_CHARS);
    const out = formatMcpResourceContents(
      { contents: [{ uri: 'x://a', text: exact }] },
      'srv',
    );
    expect(out.truncated).toBe(false);
    expect(out.textChars).toBe(MAX_MCP_RESOURCE_TEXT_CHARS);
    expect(textOf(out.parts)).not.toContain('[Content truncated');
  });

  // 【補足】上限は 1 アイテムごとではなく、複数アイテムの合計に対して適用されること。
  it('accumulates text chars across items and caps cumulatively', () => {
    const half = Math.ceil(MAX_MCP_RESOURCE_TEXT_CHARS / 2) + 100;
    const out = formatMcpResourceContents(
      {
        contents: [
          { uri: 'x://1', text: 'a'.repeat(half) },
          { uri: 'x://2', text: 'b'.repeat(half) },
        ],
      },
      'srv',
    );
    expect(out.textChars).toBe(MAX_MCP_RESOURCE_TEXT_CHARS);
    expect(out.truncated).toBe(true);
  });

  it('skips blobs once the cumulative cap is exceeded', () => {
    const half = Math.ceil(MAX_MCP_RESOURCE_BLOB_CHARS / 2) + 1;
    const blob = 'b'.repeat(half);
    const out = formatMcpResourceContents(
      {
        contents: [
          { uri: 'x://1', blob, mimeType: 'image/png' },
          { uri: 'x://2', blob, mimeType: 'image/png' }, // pushes over the cap （これで上限を超える）
        ],
      },
      'srv',
    );
    // Only the first blob fits.
    // 収まるのは最初の blob だけ。
    // 【補足】blob は途中で切ると壊れたバイナリになるため、切り詰めではなく丸ごとスキップする。
    expect(out.blobCount).toBe(1);
    expect(out.truncated).toBe(true);
    const inline = out.parts.filter((p) => 'inlineData' in (p as object));
    expect(inline).toHaveLength(1);
  });

  it('returns no parts for a read with no text/blob content', () => {
    const out = formatMcpResourceContents({ contents: [] }, 'srv');
    expect(out.parts).toEqual([]);
    expect(summarizeMcpResource(out)).toBe('(no readable content)');
  });

  it('summarizes injected text and attachments', () => {
    const out = formatMcpResourceContents(
      {
        contents: [
          { uri: 'x://t', text: 'hi' },
          { uri: 'x://b', blob: 'aGk=', mimeType: 'image/png' },
        ],
      },
      'srv',
    );
    expect(summarizeMcpResource(out)).toBe('Injected 2 chars + 1 attachment');
  });

  it('pluralizes the attachment count in the summary', () => {
    const out = formatMcpResourceContents(
      {
        contents: [
          { uri: 'x://1', blob: 'aGk=', mimeType: 'image/png' },
          { uri: 'x://2', blob: 'aGk=', mimeType: 'image/png' },
        ],
      },
      'srv',
    );
    expect(out.blobCount).toBe(2);
    expect(summarizeMcpResource(out)).toBe('Injected 2 attachments');
  });

  // 【補足】mimeType が無い blob は汎用バイナリ（application/octet-stream）として扱うこと。
  it('defaults to application/octet-stream when a blob has no mimeType', () => {
    const out = formatMcpResourceContents(
      { contents: [{ uri: 'x://b', blob: 'aGk=' }] },
      'srv',
    );
    const inline = out.parts.find((p) => 'inlineData' in (p as object)) as {
      inlineData?: { mimeType: string; data: string };
    };
    expect(inline?.inlineData?.mimeType).toBe('application/octet-stream');
  });

  it('silently skips content items that are neither text nor blob', () => {
    // A resource link / metadata entry: no `text`, no `blob`. The SDK type
    // requires one of them, so cast to model the wire-level shape we defend
    // against.
    // 日本語
    // リソースリンクやメタデータのエントリ: `text` も `blob` もない。SDK の型ではどちらかが必須なので、
    // 防御対象である通信上（wire-level）の形をキャストで再現する。
    const out = formatMcpResourceContents(
      { contents: [{ uri: 'x://link' }] } as unknown as ReadResourceResult,
      'srv',
    );
    expect(out.parts).toEqual([]);
    expect(out.truncated).toBe(false);
    expect(summarizeMcpResource(out)).toBe('(no readable content)');
  });

  // 【補足】blob が上限超過でスキップされ何も注入されなかった場合、「内容なし」ではなく「大きすぎてスキップ」と要約すること。
  it('summarizes as "(content too large — skipped)" when only a blob exceeded the cap', () => {
    const out = formatMcpResourceContents(
      {
        contents: [
          {
            uri: 'x://b',
            blob: 'A'.repeat(MAX_MCP_RESOURCE_BLOB_CHARS + 1),
            mimeType: 'image/png',
          },
        ],
      },
      'srv',
    );
    expect(out.blobCount).toBe(0);
    expect(out.blobChars).toBe(0);
    expect(out.truncated).toBe(true);
    expect(summarizeMcpResource(out)).toBe('(content too large — skipped)');
  });

  it('reports blobChars for injected blobs', () => {
    const out = formatMcpResourceContents(
      { contents: [{ uri: 'x://b', blob: 'aGk=', mimeType: 'image/png' }] },
      'srv',
    );
    expect(out.blobChars).toBe(4); // 'aGk=' is 4 base64 chars （'aGk=' は base64 で 4 文字）
  });

  // 【補足】第 3 引数のオプションで blob 上限（maxBlobChars）を呼び出し側から小さく指定できること。
  it('honors the maxBlobChars budget and skips blobs over it', () => {
    const out = formatMcpResourceContents(
      {
        contents: [
          { uri: 'x://b', blob: 'b'.repeat(100), mimeType: 'image/png' },
        ],
      },
      'srv',
      { maxBlobChars: 50 },
    );
    expect(out.blobCount).toBe(0);
    expect(out.blobChars).toBe(0);
    expect(out.truncated).toBe(true);
  });
});
