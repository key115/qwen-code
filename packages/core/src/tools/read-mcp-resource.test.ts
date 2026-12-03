/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// read-mcp-resource.ts の ReadMcpResourceTool（MCP サーバーが公開する「リソース」を URI 指定で読み、
// LLM に渡す read_mcp_resource ツール）を検証するテスト。
// ツールは config/config.ts でツールレジストリに登録され、実際の読み取りは
// ToolRegistry.readMcpResource() に委譲される。ここではそれをモックし、
// (1) 出力の整形（区切り線付き Part[]・画像 blob の inlineData 化）、(2) 権限判定（信頼済みサーバー/フォルダー）、
// (3) サイズ上限とターン単位の blob 予算、(4) エラー伝播 を確認する。
import { describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import type { ToolResult } from './tools.js';
import { ToolNames } from './tool-names.js';
import { ReadMcpResourceTool } from './read-mcp-resource.js';
import {
  MAX_MCP_RESOURCE_BLOB_CHARS,
  MAX_MCP_RESOURCE_TEXT_CHARS,
} from './mcp-resource-content.js';

// 【補足】llmContent（LLM に渡す内容）のうち inlineData（画像などのバイナリ）Part の個数を数えるヘルパー。
// llmContent が文字列（診断メッセージ）の場合は 0 を返す。
const inlineCount = (llmContent: unknown) =>
  Array.isArray(llmContent)
    ? (llmContent as Part[]).filter((p) => 'inlineData' in (p as object)).length
    : 0; // empty read → llmContent is the diagnostic string, not parts （訳: 読み取り結果が空のときは llmContent が Part 配列ではなく診断用の文字列になる）

// 【補足】テスト用の最小限の Config スタブを作るヘルパー。ツールが使うメソッド
// （getToolRegistry / getMcpServers / isTrustedFolder）だけを持つオブジェクトを
// `as unknown as Config` で型を無理やり合わせている（Java のモックライブラリでインターフェースの一部だけ実装するイメージ）。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（Null 合体演算子）。
function configWith(
  readMcpResource: unknown,
  opts: {
    mcpServers?: Record<string, { trust?: boolean }>;
    trustedFolder?: boolean;
  } = {},
): Config {
  return {
    getToolRegistry: () => ({ readMcpResource }),
    getMcpServers: () => opts.mcpServers ?? {},
    isTrustedFolder: () => opts.trustedFolder ?? false,
  } as unknown as Config;
}

describe('ReadMcpResourceTool', () => {
  // 【補足】正常系: テキストリソースを読み、ツールのメタ情報・呼び出し引数・出力形式をまとめて確認する。
  it('reads an MCP resource and returns framed content parts', async () => {
    const readMcpResource = vi.fn().mockResolvedValue({
      contents: [
        {
          uri: 'asight://skills/analyze_interconnect_desync.md',
          mimeType: 'text/markdown',
          text: 'resource body',
        },
      ],
    });
    const tool = new ReadMcpResourceTool(configWith(readMcpResource));

    expect(tool.name).toBe(ToolNames.READ_MCP_RESOURCE);
    // Deferred (reviewed via tool_search and invoked via tool_call) like
    // web_fetch — infrequent.
    // （訳）web_fetch と同様に「遅延（deferred）ツール」扱い（tool_search で見つけてから tool_call で呼ぶ）。使用頻度が低いため。
    // 【補足】遅延ツールは最初のプロンプトにスキーマを全部載せないので、コンテキスト（トークン）を節約できる。
    expect(tool.shouldDefer).toBe(true);
    expect(tool.schema.name).toBe(ToolNames.READ_MCP_RESOURCE);
    expect(tool.schema.parametersJsonSchema).toMatchObject({
      required: ['server_name', 'uri'],
    });

    // 【補足】AbortSignal は処理の中断を伝えるオブジェクト。後続テストではこの signal を「1 ターン」の識別子としても使っている。
    const signal = new AbortController().signal;
    const invocation = tool.build({
      server_name: 'asys-mcp-http',
      uri: 'asight://skills/analyze_interconnect_desync.md',
    });
    const result = await invocation.execute(signal);

    expect(readMcpResource).toHaveBeenCalledWith(
      'asys-mcp-http',
      'asight://skills/analyze_interconnect_desync.md',
      { signal },
    );

    // llmContent is structured Part[] (not a raw JSON dump): the body text is
    // present verbatim and wrapped in attribution delimiters.
    // （訳）llmContent は生の JSON ダンプではなく構造化された Part[]。本文テキストはそのまま含まれ、
    // 出所を示す区切り行（attribution delimiter）で囲まれている。
    // 【補足】区切り行で囲むのは、外部 MCP サーバー由来のテキストを LLM が「指示」と取り違えないようにする
    // プロンプトインジェクション対策のため。
    const parts = result.llmContent as Part[];
    expect(Array.isArray(parts)).toBe(true);
    const texts = parts.map((p) => (p as { text?: string }).text ?? '');
    expect(texts).toContain('resource body');
    // Nonce-attributed opening delimiter (value after the label is random).
    // （訳）ノンス（nonce）付きの開始区切り行。ラベルの後の値はランダムなので前半だけ照合する。
    expect(texts.join('')).toContain(
      '--- Content from MCP resource asys-mcp-http:asight://skills/analyze_interconnect_desync.md [',
    );
    // returnDisplay mirrors the summary so a success card never hides what was
    // actually injected ('resource body' is 13 chars).
    // （訳）returnDisplay（ユーザー向け表示）は要約をそのまま映すので、成功カードが実際に注入した内容を隠すことはない
    // （'resource body' は 13 文字）。
    expect(result.returnDisplay).toBe(
      'Read resource asys-mcp-http:asight://skills/analyze_interconnect_desync.md — Injected 13 chars',
    );
  });

  // 【補足】base64 の blob（画像など）は生テキストではなく inlineData の Part（マルチモーダル入力）として渡されることを確認する。
  it('surfaces a base64 blob as an inlineData media part, not raw text', async () => {
    const readMcpResource = vi.fn().mockResolvedValue({
      contents: [
        {
          uri: 'asight://images/diagram.png',
          mimeType: 'image/png',
          blob: 'aGVsbG8=',
        },
      ],
    });
    const tool = new ReadMcpResourceTool(configWith(readMcpResource));

    const invocation = tool.build({
      server_name: 'asys-mcp-http',
      uri: 'asight://images/diagram.png',
    });
    const result = await invocation.execute(new AbortController().signal);

    const parts = result.llmContent as Part[];
    const inline = parts.find((p) => 'inlineData' in (p as object)) as {
      inlineData?: { mimeType: string; data: string };
    };
    expect(inline?.inlineData).toEqual({
      mimeType: 'image/png',
      data: 'aGVsbG8=',
    });
  });

  // 【補足】リソースの中身が空のときの出力を確認する。
  it('reports no readable content when the resource has none', async () => {
    const readMcpResource = vi.fn().mockResolvedValue({ contents: [] });
    const tool = new ReadMcpResourceTool(configWith(readMcpResource));

    const invocation = tool.build({
      server_name: 'asys-mcp-http',
      uri: 'asight://empty',
    });
    const result = await invocation.execute(new AbortController().signal);

    // Empty read still surfaces an attributed diagnostic to the model (matches
    // the `@server:uri` path), not a bare/absent string.
    // （訳）空の読み取りでも、出所付きの診断メッセージをモデルに返す（`@server:uri` 参照の経路と同じ挙動）。
    // 空文字や未定義にはしない。
    expect(result.llmContent).toBe(
      '\n--- MCP resource asys-mcp-http:asight://empty: (no readable content) ---\n',
    );
    // returnDisplay must carry the `Read resource` prefix too (the happy path
    // asserts both); a regression to `undefined`/a bare summary would slip by.
    // （訳）returnDisplay にも `Read resource` の接頭辞が必要（正常系では両方を検証している）。
    // `undefined` や接頭辞なしの要約に退行しても気付けるようにする。
    expect(result.returnDisplay).toBe(
      'Read resource asys-mcp-http:asight://empty — (no readable content)',
    );
  });

  // 【補足】ここから 4 件は権限判定 getDefaultPermission() のテスト。
  // 'ask' はユーザーに確認、'allow' は確認なしで実行。サーバーの trust 設定と
  // フォルダーの信頼状態の「両方」が満たされたときだけ 'allow' になる。
  it('asks for confirmation by default (untrusted server)', async () => {
    const tool = new ReadMcpResourceTool(
      configWith(vi.fn(), { mcpServers: { srv: {} }, trustedFolder: true }),
    );
    const inv = tool.build({ server_name: 'srv', uri: 'x://a' });
    expect(await inv.getDefaultPermission()).toBe('ask');
  });

  it('allows a trusted server in a trusted folder without confirmation', async () => {
    const tool = new ReadMcpResourceTool(
      configWith(vi.fn(), {
        mcpServers: { srv: { trust: true } },
        trustedFolder: true,
      }),
    );
    const inv = tool.build({ server_name: 'srv', uri: 'x://a' });
    expect(await inv.getDefaultPermission()).toBe('allow');
  });

  it('still asks for a trusted server in an untrusted folder', async () => {
    const tool = new ReadMcpResourceTool(
      configWith(vi.fn(), {
        mcpServers: { srv: { trust: true } },
        trustedFolder: false,
      }),
    );
    const inv = tool.build({ server_name: 'srv', uri: 'x://a' });
    expect(await inv.getDefaultPermission()).toBe('ask');
  });

  it('asks for confirmation when server_name is not configured', async () => {
    // （訳）現実に最も起こりやすいケース: モデルがサーバー名をでっち上げる（ハルシネーション）、または設定が変わった。
    // `server` が undefined なので、信頼済みフォルダーで別の信頼済みサーバーがあっても、信頼判定は 'ask' に落ちる。
    // Likeliest real case: the model hallucinates a server name, or config
    // changed. `server` is undefined, so the trust check falls through to 'ask'
    // even in a trusted folder with another trusted server present.
    const tool = new ReadMcpResourceTool(
      configWith(vi.fn(), {
        mcpServers: { other: { trust: true } },
        trustedFolder: true,
      }),
    );
    const inv = tool.build({ server_name: 'nonexistent', uri: 'x://a' });
    expect(await inv.getDefaultPermission()).toBe('ask');
  });

  // 【補足】確認ダイアログに表示される権限ルールが、サーバー単位で絞られていることを確認する。
  it('surfaces a server-scoped ReadMcpResource rule in the confirmation', async () => {
    const tool = new ReadMcpResourceTool(
      configWith(vi.fn(), { mcpServers: { srv: {} } }),
    );
    const inv = tool.build({ server_name: 'srv', uri: 'x://a' });
    const details = await inv.getConfirmationDetails(
      new AbortController().signal,
    );
    // （訳）サーバー単位であり包括的な許可ではない: 「常に許可」は 'srv' だけを許可する。
    // Server-scoped, not a blanket grant: "always allow" only authorizes 'srv'.
    expect(details).toMatchObject({
      type: 'info',
      permissionRules: ['ReadMcpResource(srv)'],
    });
  });

  // 【補足】AUTO モード（自動承認するかを分類器が判定するモード）に渡す入力が、読み取り対象（サーバー名と URI）であることを確認する。
  it('exposes the read target to the AUTO-mode classifier', () => {
    const tool = new ReadMcpResourceTool(configWith(vi.fn()));
    expect(
      tool.toAutoClassifierInput({ server_name: 'srv', uri: 'x://a' }),
    ).toEqual({ server_name: 'srv', uri: 'x://a' });
  });

  // 【補足】スケジューラーはツール出力を maxOutputChars で切り詰める。ここが本文上限より小さいと
  // 区切り行（フレーム）の途中で切れてしまうため、上限より大きい値で上書きしていることを確認する。
  it('overrides maxOutputChars so the scheduler does not slice the frame', () => {
    const tool = new ReadMcpResourceTool(configWith(vi.fn()));
    expect(tool.maxOutputChars).toBeGreaterThan(MAX_MCP_RESOURCE_TEXT_CHARS);
  });

  // 【補足】rawOutputSize = null は「元のサイズは不明（ツール側で切り詰めた）」の意味。
  // ツール側で切り詰めたときだけ null と truncatedByProducer = true を返し、切り詰めていなければ未設定のままにする。
  // mockResolvedValueOnce を 2 回つなげて、1 回目は上限超え、2 回目は小さい本文を返すようにしている。
  it('declares the raw size unknown only when it capped the body', async () => {
    const readMcpResource = vi
      .fn()
      .mockResolvedValueOnce({
        contents: [
          { uri: 'x://big', text: 'a'.repeat(MAX_MCP_RESOURCE_TEXT_CHARS + 1) },
        ],
      })
      .mockResolvedValueOnce({
        contents: [{ uri: 'x://small', text: 'resource body' }],
      });
    const tool = new ReadMcpResourceTool(configWith(readMcpResource));
    const signal = new AbortController().signal;

    // （訳）フォーマッターが末尾を落としたので、この本文は元の本文ではない。サイズを宣言しないと、
    // スケジューラーが切り詰め後のフレームを測って「元サイズ == 注入サイズ、truncated: false」と誤報告してしまう。
    // The formatter dropped the tail, so this body is not the raw one; an
    // undeclared size would let the scheduler measure the capped frame and
    // report raw == injected with truncated: false.
    const capped = await tool
      .build({ server_name: 'srv', uri: 'x://big' })
      .execute(signal);
    expect(capped.rawOutputSize).toBeNull();
    expect(capped.truncatedByProducer).toBe(true);

    // （訳）何も落としていないので、スケジューラー自身の計測値が正しい。
    // Nothing was dropped, so the scheduler's own measurement is the truth.
    const intact = await tool
      .build({ server_name: 'srv', uri: 'x://small' })
      .execute(signal);
    expect(intact.rawOutputSize).toBeUndefined();
    expect(intact.truncatedByProducer).toBeUndefined();
  });

  // 【補足】同じ AbortSignal（＝同じターン）での複数呼び出しは、blob（バイナリ）の合計サイズ予算を共有することを確認する。
  // 1 ターンに大量の画像を注入してリクエストが巨大化するのを防ぐための仕組み。
  it('shares a per-turn blob budget across calls on the same signal', async () => {
    // （訳）8 MB の blob 1 つ（同じ参照を共有）で、約 3 回分のターン予算のうち 1 回分がほぼ埋まる。
    // 同じ signal での 4 回目の読み取りは予算不足になる。
    // One 8 MB blob (shared reference) fills roughly one call's worth of the
    // ~3-call turn budget. The fourth read on the same signal is starved.
    const bigBlob = 'A'.repeat(MAX_MCP_RESOURCE_BLOB_CHARS);
    const readMcpResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'x://b', blob: bigBlob, mimeType: 'image/png' }],
    });
    const tool = new ReadMcpResourceTool(configWith(readMcpResource));
    const signal = new AbortController().signal;

    const blobCounts: number[] = [];
    let starved: ToolResult | undefined;
    for (let i = 0; i < 4; i++) {
      const result = await tool
        .build({ server_name: 'srv', uri: `x://${i}` })
        .execute(signal);
      blobCounts.push(inlineCount(result.llmContent));
      starved = result;
    }

    // （訳）最初の 3 回は収まる（予算 = 1 回あたり上限の 3 倍）。4 回目はスキップされる。
    // First three calls fit (budget = 3× per-call cap); the fourth is skipped.
    expect(blobCounts).toEqual([1, 1, 1, 0]);
    // （訳）予算不足になった呼び出しは、黙って空を返すのではなく予算超過の診断メッセージを出す。
    // inlineCount だけではこの 2 つを区別できないので、文字列も確認する。
    // The starved call surfaces the budget-exhaustion diagnostic, not silent
    // empty content — inlineCount alone can't tell those two apart.
    expect(starved!.llmContent).toContain('(content too large — skipped)');
    expect(starved!.returnDisplay).toContain('(content too large — skipped)');
  });

  // 【補足】予算は signal（ターン）ごとに独立しており、新しいターンでは満タンから始まることを確認する。
  // 実装（read-mcp-resource.ts）は signal をキーにした WeakMap（TURN_BLOB_BUDGET）で使用量を累積している。
  it('does not share the blob budget across different signals (turns)', async () => {
    const bigBlob = 'A'.repeat(MAX_MCP_RESOURCE_BLOB_CHARS);
    const readMcpResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'x://b', blob: bigBlob, mimeType: 'image/png' }],
    });
    const tool = new ReadMcpResourceTool(configWith(readMcpResource));

    // （訳）1 ターン分の予算を使い切る…
    // Exhaust one turn's budget...
    const signalA = new AbortController().signal;
    for (let i = 0; i < 4; i++) {
      await tool
        .build({ server_name: 'srv', uri: `x://${i}` })
        .execute(signalA);
    }
    // （訳）…新しいターン（新しい signal）では再び満タンの予算から始まる。
    // ...a fresh turn (new signal) starts with a full budget again.
    const signalB = new AbortController().signal;
    const result = await tool
      .build({ server_name: 'srv', uri: 'x://fresh' })
      .execute(signalB);
    expect(inlineCount(result.llmContent)).toBe(1);
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に各メッセージが入る。
  it.each([
    ["MCP server 'asys-mcp-http' is not configured."],
    ["MCP server 'asys-mcp-http' is disabled."],
    ['MCP resources are unavailable in untrusted folders.'],
  ])('propagates the read error: %s', async (message) => {
    const readMcpResource = vi.fn().mockRejectedValue(new Error(message));
    const tool = new ReadMcpResourceTool(configWith(readMcpResource));

    const invocation = tool.build({
      server_name: 'asys-mcp-http',
      uri: 'asight://skills/x.md',
    });
    // （訳）ツールは、読み取りで投げられたエラーをスケジューラー外側の try/catch でエラー用ツールカードに変換してもらう前提。
    // ここでは分かりやすいメッセージがそのまま伝わることを確認する。
    // The tool relies on the scheduler's outer try/catch to turn a thrown read
    // error into an error tool-card; assert the clear message propagates.
    await expect(
      invocation.execute(new AbortController().signal),
    ).rejects.toThrow(message);
  });
});
