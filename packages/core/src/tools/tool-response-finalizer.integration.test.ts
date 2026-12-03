/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  finalizeToolResponses,
  type ToolResponseBudgetEntry,
} from './tool-response-finalizer.js';
import { fnResponse } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: tool-response-finalizer.ts の finalizeToolResponses() を、
// 実際の一時ディレクトリ（os.tmpdir() 配下）に書き込ませて検証する統合テスト。
// finalizeToolResponses() は 1 ターン分のツール応答の合計サイズが予算を超えたとき、
// 各結果を切り詰めてプレビューに置き換え、全文をファイルへ退避（persist）する。
// ここでは「退避ファイルが正しく残るか／ファイル名の衝突で上書きされないか」を本物のファイル I/O で確かめる。
// 呼び出し元: core/coreToolScheduler.ts、core/agent-loop.ts、core/llm-chat.ts など。

describe('tool response finalization persistence', () => {
  const tempDirs: string[] = [];
  // 【補足】各テストで作った一時ディレクトリを覚えておき、afterEach でまとめて削除する。
  // splice(0) は配列を空にしつつ中身を取り出す書き方。

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true })),
    );
  });

  // 【補足】テスト用ヘルパー。callIds の数だけ 200 文字の shell 出力（'a'*200, 'b'*200 …）を作り、
  // バッチ予算を 3 文字という極端に小さい値にして finalizeToolResponses() を呼ぶ。
  // → 全エントリーが必ず切り詰め＋ファイル退避の対象になる。
  // 戻り値: 書き込みバイト数・元の内容・退避ファイルのパス・退避ファイルの中身。
  // config は必要なメソッドだけを持つ偽物で、`as unknown as Config` で型を合わせている。
  async function run(callIds: string[]) {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'tool-response-finalizer-'),
    );
    tempDirs.push(tempDir);
    let bytesWritten = 0;
    const config = {
      getToolOutputBatchBudget: () => 3,
      getToolResultBytesWritten: () => bytesWritten,
      trackToolResultBytes: (bytes: number) => {
        bytesWritten += bytes;
      },
      getTruncateToolOutputThreshold: () => 100,
      getTruncateToolOutputLines: () => 100,
      storage: {
        getToolResultsDir: () => tempDir,
        getProjectTempDir: () => tempDir,
      },
    } as unknown as Config;
    const contents = callIds.map((_, index) =>
      String.fromCharCode(97 + index).repeat(200),
    );
    const entries: ToolResponseBudgetEntry[] = callIds.map((callId, index) => ({
      callId,
      toolName: 'shell',
      responseParts: [
        fnResponse('shell', { output: contents[index] }, callId) satisfies Part,
        // 【補足】`satisfies Part` は「Part 型として妥当か」をコンパイル時に検査するだけで、
        // 値の型を Part に広げない（Java のキャストとも違い、実行時には何もしない）。
      ],
    }));

    const finalized = await finalizeToolResponses(config, entries);
    const outputFiles = finalized.flatMap(
      (entry) => entry.persistedOutputFiles ?? [],
    );
    const persistedContents = await Promise.all(
      outputFiles.map((outputFile) => fs.readFile(outputFile, 'utf8')),
    );

    return { bytesWritten, contents, outputFiles, persistedContents };
  }

  // 【補足】シナリオ:
  //   1. 2 万文字超の出力を 1 回目の finalize で退避させ、退避ファイル（artifact）が全文を持つことを確認。
  //   2. 書き込み済みバイト数を上限（MAX_SAFE_INTEGER）にして、以後の永続化が失敗する状態にする。
  //   3. 会話の再構築（chat reconstruction）を想定し、1 回目の結果を予算 500 で再度 finalize する。
  // 期待: 新たな保存はできなくても、既存の退避ファイルのパスはプレビュー内に残り、
  //   パス以外に '/' を含む別パスを捏造せず、500 文字以内に収まり、退避ファイルの中身も壊れない。
  //   これが無いと、モデルが全文を読み直すための手掛かり（ファイルパス）が失われる。
  // 第 3〜7 引数は順に promptIds / observeBoundary / associateBoundary / budgetOverride / includeTopLevelText。
  it('retains a real artifact across chat reconstruction when persistence later fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery path '));
    tempDirs.push(dir);
    let bytesWritten = 0;
    const config = {
      getToolOutputBatchBudget: () => 2000,
      getToolResultBytesWritten: () => bytesWritten,
      trackToolResultBytes: (bytes: number) => {
        bytesWritten += bytes;
      },
      storage: { getToolResultsDir: () => dir },
    } as unknown as Config;
    const original = 'HEAD' + 'x'.repeat(20_000) + 'TAIL';
    const first = await finalizeToolResponses(config, [
      {
        callId: 'original',
        toolName: 'shell',
        responseParts: [fnResponse('shell', { output: original }, 'original')],
      },
    ]);
    const artifact = first[0].persistedOutputFiles![0];
    expect(await fs.readFile(artifact, 'utf8')).toBe(original);
    bytesWritten = Number.MAX_SAFE_INTEGER;
    const second = await finalizeToolResponses(
      config,
      first.map(({ callId, toolName, responseParts }) => ({
        callId,
        toolName,
        responseParts,
      })),
      undefined,
      false,
      false,
      500,
      false,
    );
    const output = second[0].responseParts[0].functionResponse!.response![
      'output'
    ] as string;
    expect(output).toContain(artifact);
    expect(output.split(artifact).join('')).not.toContain('/');
    expect(output.length).toBeLessThanOrEqual(500);
    expect(await fs.readFile(artifact, 'utf8')).toBe(original);
  });

  // 【補足】callId が重複（'call' が 2 つ）すると、2 つ目は 'call-1' のように接尾辞付きで保存される。
  // そのとき、もともと 'call-1' という名前の別呼び出しを上書きしないことを確認する（3 ファイル・600 バイト）。
  it('does not overwrite a natural suffix id when duplicate ids are persisted', async () => {
    const result = await run(['call', 'call', 'call-1']);

    expect(new Set(result.outputFiles).size).toBe(3);
    expect(result.persistedContents).toEqual(result.contents);
    expect(result.bytesWritten).toBe(600);
  });

  // 【補足】'dir/call' はファイル名として正規化されると 'call' と同じ basename になり得る。
  // パス区切りを含む callId でも別ファイルとして保存され、互いに上書きしないことを確認する。
  it('does not overwrite call ids that normalize to the same basename', async () => {
    const result = await run(['dir/call', 'call']);

    expect(new Set(result.outputFiles).size).toBe(2);
    expect(result.persistedContents).toEqual(result.contents);
    expect(result.bytesWritten).toBe(400);
  });
});
