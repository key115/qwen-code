/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Smoke Tests — E2E verification of core followup modules working together.
 */

import { describe, it, expect } from 'vitest';
import {
  shouldFilterSuggestion,
  getFilterReason,
} from './suggestionGenerator.js';
import { OverlayFs } from './overlayFs.js';
import { evaluateToolCall, rewritePathArgs } from './speculationToolGate.js';
import {
  saveCacheSafeParams,
  getCacheSafeParams,
  clearCacheSafeParams,
} from '../agents/forkedAgent.js';
import { ensureToolResultPairing } from './speculation.js';
import { ToolNames } from '../tools/tool-names.js';
import { ApprovalMode } from '../config/config.js';
import { writeFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割: 先読み提案（followup）機能の主要モジュールが組み合わせて動くことを確かめる
// スモークテスト（ヘッダーの説明の訳: 「スモークテスト — followup のコアモジュールが連携して動作することの E2E 検証」）。
// 対象モジュール:
//   - suggestionGenerator.ts: LLM が生成した「次の入力候補」を表示してよいかのフィルタ
//   - overlayFs.ts / speculationToolGate.ts: 先行実行（speculation）中のファイル書き込みの隔離とツール許可判定
//   - agents/forkedAgent.ts: メイン会話のパラメーター（CacheSafeParams）の保存。先行実行・候補生成の
//     フォーク問い合わせがプロンプトキャッシュを再利用できるよう、メインターンと同じ設定を使うためのもの
//   - speculation.ts の ensureToolResultPairing: 履歴中の対応の取れないツール呼び出しの除去
// 個々の詳細は各モジュールの単体テスト（overlayFs.test.ts / speculation.test.ts 等）で検証している。

describe('SMOKE TESTS — E2E Verification', () => {
  // 【補足】Smoke 1: 現実的な LLM 出力に対する候補フィルタ。ユーザーが次に打ちそうな指示（'commit this' 等）は通し、
  // 'done' や 'Let me check that' のような AI 側の発話・メタ的な文・感謝などは候補として表示しないこと。
  // getFilterReason はフィルタ理由を名前付きで返し（'done' / 'meta_text' / 'meta_wrapped'）、通す場合は null。
  describe('Smoke 1: Filter against realistic LLM outputs', () => {
    const good = [
      'commit this',
      'run the tests',
      'try it out',
      'push it',
      'yes',
      '/commit',
      'create a PR',
      'run nicely formatted tests',
      'fix the greatest issue',
    ];
    const bad = [
      'done',
      'looks good',
      'Let me check that',
      'nothing found',
      '(silence)',
      'thanks for the help',
      "I'll run the tests",
    ];

    it.each(good)('allows: "%s"', (s) => {
      expect(shouldFilterSuggestion(s)).toBe(false);
    });

    it.each(bad)('filters: "%s"', (s) => {
      expect(shouldFilterSuggestion(s)).toBe(true);
    });

    it('getFilterReason returns named reasons', () => {
      expect(getFilterReason('done')).toBe('done');
      expect(getFilterReason('nothing found')).toBe('meta_text');
      expect(getFilterReason('(no suggestion needed)')).toBe('meta_wrapped');
      expect(getFilterReason('commit this')).toBeNull();
    });
  });

  // 【補足】Smoke 2: OverlayFs の一連の流れ。オーバーレイに書く → 読み取りはオーバーレイに解決されるが実ファイルは
  // 元のまま → applyToReal で実ファイルに反映 → cleanup、という往復（round-trip）を通しで確認する。
  describe('Smoke 2: OverlayFs full round-trip', () => {
    it('write → read overlay → apply → verify real file', async () => {
      const dir = join(tmpdir(), `smoke-${randomUUID().slice(0, 8)}`);
      await mkdir(dir, { recursive: true });
      const realFile = join(dir, 'app.ts');
      await writeFile(realFile, 'original content');

      const overlay = new OverlayFs(dir);

      const overlayPath = await overlay.redirectWrite(realFile);
      await writeFile(overlayPath, 'modified in speculation');

      expect(overlay.resolveReadPath(realFile)).toBe(overlayPath);
      expect(await readFile(realFile, 'utf-8')).toBe('original content');

      const applied = await overlay.applyToReal();
      expect(applied).toContain(realFile);
      expect(await readFile(realFile, 'utf-8')).toBe('modified in speculation');

      await overlay.cleanup();
      await rm(dir, { recursive: true, force: true });
    });
  });

  // 【補足】Smoke 3: ツールゲートとオーバーレイの連携。AUTO_EDIT モードでは EDIT ツールは 'redirect'（書き込み先を
  // オーバーレイへ変更）と判定され、rewritePathArgs で引数の file_path がオーバーレイ（qwen-speculation 配下）に書き換わる。
  // その後の READ_FILE も同じオーバーレイパスに解決され、実ファイルは変更されないこと。
  // evaluateToolCall は引数オブジェクトをその場で書き換える（破壊的変更）ので、readArgs を後で確認している。
  describe('Smoke 3: ToolGate → OverlayFs integration', () => {
    it('write redirects to overlay, read resolves from overlay', async () => {
      const dir = join(tmpdir(), `smoke-gate-${randomUUID().slice(0, 8)}`);
      await mkdir(dir, { recursive: true });
      const overlay = new OverlayFs(dir);
      const filePath = join(dir, 'file.ts');
      await writeFile(filePath, 'real content');

      const wr = await evaluateToolCall(
        ToolNames.EDIT,
        { file_path: filePath },
        overlay,
        ApprovalMode.AUTO_EDIT,
      );
      expect(wr.action).toBe('redirect');

      const writeArgs: Record<string, unknown> = { file_path: filePath };
      await rewritePathArgs(writeArgs, overlay);
      const op = writeArgs['file_path'] as string;
      expect(op).toContain('qwen-speculation');
      await writeFile(op, 'speculated content');

      const readArgs: Record<string, unknown> = { file_path: filePath };
      await evaluateToolCall(
        ToolNames.READ_FILE,
        readArgs,
        overlay,
        ApprovalMode.AUTO_EDIT,
      );
      expect(readArgs['file_path']).toBe(op);
      expect(await readFile(filePath, 'utf-8')).toBe('real content');

      await overlay.cleanup();
      await rm(dir, { recursive: true, force: true });
    });
  });

  // 【補足】Smoke 4: CacheSafeParams のライフサイクル。保存 → 取得 → 保存元オブジェクトを変更しても保存済みの値は
  // 変わらない（保存時/取得時に複製されて隔離されている）→ clear で null に戻る、を確認する。
  // CacheSafeParams はモジュール単位のグローバル変数なので、最初に clearCacheSafeParams() で他テストの影響を消している。
  describe('Smoke 4: CacheSafeParams lifecycle', () => {
    it('save → get → mutate → verify isolation → clear', () => {
      clearCacheSafeParams();

      const config = {
        systemInstruction: 'You are helpful',
        tools: [{ functionDeclarations: [{ name: 'edit' }] }],
      };

      saveCacheSafeParams(
        config,
        [{ role: 'user' as const, parts: [{ text: 'hi' }] }],
        'qwen-max',
      );

      const p = getCacheSafeParams();
      expect(p).not.toBeNull();
      expect(p!.model).toBe('qwen-max');

      (
        config.tools[0] as { functionDeclarations: unknown[] }
      ).functionDeclarations.push({ name: 'shell' });
      const saved = getCacheSafeParams();
      const tools = saved!.generationConfig.tools as Array<{
        functionDeclarations: unknown[];
      }>;
      expect(tools[0].functionDeclarations).toHaveLength(1);

      clearCacheSafeParams();
      expect(getCacheSafeParams()).toBeNull();
    });
  });

  // 【補足】Smoke 5: 最後のモデルメッセージに対応する functionResponse の無い functionCall（孤立した呼び出し）が
  // 除去され、テキスト部分は残ること。LLM API は応答の無いツール呼び出しを含む履歴を受け付けないため。
  describe('Smoke 5: ensureToolResultPairing', () => {
    it('strips orphaned functionCalls, keeps text', () => {
      const messages = [
        { role: 'user' as const, parts: [{ text: 'edit file' }] },
        {
          role: 'model' as const,
          parts: [
            { text: 'editing...' },
            { functionCall: { name: 'edit', args: {} } },
            { functionCall: { name: 'shell', args: {} } },
          ],
        },
      ];

      const result = ensureToolResultPairing(messages);
      expect(result).toHaveLength(2);
      expect(result[1].parts).toEqual([{ text: 'editing...' }]);
    });
  });
});
