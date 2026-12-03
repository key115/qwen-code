/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-resource-generators.ts の processMcpResourceMentions() のユニットテスト。
// ユーザー入力中の `@サーバー名:リソースURI`（例: `@docs:doc://schema`）を見つけ、MCP サーバーから
// そのリソース（ドキュメント等）を読み込んで添付としてモデルに渡す処理を検証する。
// 重点は (1) URI の完全一致（クエリ文字列も含めて丸ごと扱い、似た URI に勝手に置き換えない）、
// (2) 権限チェック、(3) 一部失敗しても成功分は返す、(4) タイムアウト・ターン中断（AbortSignal）の伝播。
//
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReadResourceResult } from '@modelcontextprotocol/client';
import type { Resource } from '@modelcontextprotocol/client';
import { processMcpResourceMentions } from './mcp-resource-generators.js';

// 【補足】テスト用の MCP リソース源（mcpResources）を組み立てる。
// - resources: 登録済みリソース。クエリ付き URI や空パラメータ付き URI など紛らわしいものを含める。
// - readResource: 読み込みのモック。既定では「content of <URI>」を返す。第 3 引数の AbortSignal を後で検査する。
// - findResource: `サーバー名:URI` を最初のコロンで分割し、両方が完全一致するリソースだけを返す。
// - canUseServer: サーバーの利用許可（既定は許可）。
function setup() {
  const resources = [
    { name: 'Schema', uri: 'doc://schema', serverName: 'docs' },
    { name: 'Versioned schema', uri: 'doc://schema?rev=1&format=json', serverName: 'docs' },
    { name: 'Empty parameter', uri: 'doc://schema?rev=', serverName: 'docs' },
    { name: 'Broken', uri: 'doc://broken', serverName: 'docs' },
  ] as Array<Resource & { serverName: string }>;
  const readResource = vi.fn(
    async (
      _server: string,
      uri: string,
      _signal: AbortSignal,
    ): Promise<ReadResourceResult | undefined> => ({
      contents: [{ uri, text: `content of ${uri}` }],
    }),
  );
  const source = {
    findResource: (identifier: string) => {
      const colonIndex = identifier.indexOf(':');
      if (colonIndex <= 0) return undefined;
      const serverName = identifier.substring(0, colonIndex);
      const uri = identifier.substring(colonIndex + 1);
      return resources.find(
        (resource) => resource.serverName === serverName && resource.uri === uri,
      );
    },
    canUseServer: vi.fn(() => true),
    readResource,
  };
  return { resources, source, readResource, context: { mcpResources: source } };
}

// 【補足】フェイクタイマー（vi.useFakeTimers）を使ったテストの後、本物のタイマーに戻して他テストへの影響を防ぐ。
afterEach(() => vi.useRealTimers());

describe('processMcpResourceMentions', () => {
  // 【補足】ホスト側がリソース源（context）を渡して明示的に有効化しない限り、メンションがあっても何も読まないこと。
  it('requires explicit host opt-in', async () => {
    expect(await processMcpResourceMentions('@docs:doc://schema')).toEqual([]);
  });

  // 【補足】同じ URI が 2 回書かれても読み込みは 1 回だけ（重複排除）で、`?rev=1&format=json` や
  // 空値の `?rev=` を含む URI 全体をそのまま読み込み・添付に使うこと（途中で切らない）。
  it('reads each exact resource once, preserving the entire URI', async () => {
    const { context, readResource } = setup();
    const attachments = await processMcpResourceMentions(
      '@docs:doc://schema?rev=1&format=json @docs:doc://schema?rev=1&format=json @docs:doc://schema?rev=',
      context,
    );
    expect(readResource.mock.calls.map((call) => call[1])).toEqual([
      'doc://schema?rev=1&format=json',
      'doc://schema?rev=',
    ]);
    expect(attachments.map((a) => a.uri)).toEqual([
      'doc://schema?rev=1&format=json',
      'doc://schema?rev=',
    ]);
  });

  // 【補足】未登録の URI（rev=2）や未知のサーバーを、登録済みの似た URI（doc://schema）に「格下げ」して読まないこと。
  // 勝手に別リソースを読むと、ユーザーの意図と違う内容をモデルに渡してしまう。
  it('does not downgrade an unknown URI to a registered base URI', async () => {
    const { context, readResource } = setup();
    expect(
      await processMcpResourceMentions(
        '@docs:doc://schema?rev=2 @other:doc://schema',
        context,
      ),
    ).toEqual([]);
    expect(readResource).not.toHaveBeenCalled();
  });

  // 【補足】単語の途中の `x@docs:...`（メールアドレス等）やバックスラッシュでエスケープした `\@docs:...` は
  // メンションとして扱わないこと。String.raw はエスケープを解釈しない生の文字列リテラル。
  it('ignores embedded and escaped mentions', async () => {
    const { context, readResource } = setup();
    expect(
      await processMcpResourceMentions(
        String.raw`x@docs:doc://schema \@docs:doc://schema`,
        context,
      ),
    ).toEqual([]);
    expect(readResource).not.toHaveBeenCalled();
  });

  // 【補足】サーバーの利用が権限で許可されていなければ、読み込み自体を行わないこと（セキュリティ上の確認）。
  it('checks server permission before reading', async () => {
    const { context, source, readResource } = setup();
    source.canUseServer.mockReturnValue(false);
    expect(
      await processMcpResourceMentions('@docs:doc://schema', context),
    ).toEqual([]);
    expect(readResource).not.toHaveBeenCalled();
  });

  // 【補足】1 つ目は読み込み例外、2 つ目はクライアント無し（undefined）でも、3 つ目の成功分は失わず返すこと。
  // mockRejectedValueOnce / mockResolvedValueOnce は「次の 1 回だけ」の戻り値を指定するモック API。
  it('preserves successes when another resource fails or has no client', async () => {
    const { context, readResource } = setup();
    readResource.mockRejectedValueOnce(new Error('read failed'));
    readResource.mockResolvedValueOnce(undefined);
    const attachments = await processMcpResourceMentions(
      '@docs:doc://broken @docs:doc://schema?rev= @docs:doc://schema',
      context,
    );
    expect(attachments).toEqual([
      expect.objectContaining({ server: 'docs', uri: 'doc://schema' }),
    ]);
  });

  // 【補足】同じ URI でもサーバーが違えば別リソースとして両方読むこと（サーバー＋URI の組で識別）。
  it('keeps server identities distinct for the same URI', async () => {
    const { resources, context, readResource } = setup();
    resources.push({
      name: 'Other schema',
      uri: 'doc://schema',
      serverName: 'other',
    } as (typeof resources)[number]);
    const attachments = await processMcpResourceMentions(
      '@docs:doc://schema @other:doc://schema',
      context,
    );
    expect(readResource).toHaveBeenCalledTimes(2);
    expect(attachments.map((a) => a.server)).toEqual(['docs', 'other']);
  });

  // 【補足】応答しない読み込み（永遠に解決しない Promise）があっても、10 秒のタイムアウトで
  // その読み込みの AbortSignal を中断（aborted=true）し、他の成功分は返すこと。
  // フェイクタイマーで時間を進めて待ち時間なしに検証し、最後にタイマーが残っていない（後片付け済み）ことも確認する。
  it('aborts timed-out reads while preserving successful resources', async () => {
    vi.useFakeTimers();
    const { context, readResource } = setup();
    readResource.mockImplementationOnce(() => new Promise(() => {}));
    const result = processMcpResourceMentions(
      '@docs:doc://broken @docs:doc://schema',
      context,
    );
    const readSignal = readResource.mock.calls[0][2];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readSignal.aborted).toBe(true);
    expect(await result).toEqual([
      expect.objectContaining({ uri: 'doc://schema' }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】ターン全体の中断（ユーザーが Esc でキャンセル等）を表す AbortController を abort すると、
  // 処理全体がその理由（error）で reject され、実行中の読み込みにも中断が伝わること。
  it('propagates turn cancellation and aborts the active read', async () => {
    const { context, readResource } = setup();
    const controller = new AbortController();
    readResource.mockImplementationOnce(() => new Promise(() => {}));
    const result = processMcpResourceMentions(
      '@docs:doc://schema',
      context,
      controller.signal,
    );
    const readSignal = readResource.mock.calls[0][2];
    const error = new Error('turn cancelled');
    controller.abort(error);
    await expect(result).rejects.toBe(error);
    expect(readSignal.aborted).toBe(true);
  });

  // 【補足】すでに中断済みのシグナルが渡されたら、読み込みを始めずに reject すること。
  it('does not read after cancellation', async () => {
    const { context, readResource } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      processMcpResourceMentions(
        '@docs:doc://schema',
        context,
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(readResource).not.toHaveBeenCalled();
  });
});
