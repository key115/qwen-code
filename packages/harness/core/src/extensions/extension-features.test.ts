/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: extension-features.ts の normalizeExtensionFeatures()（拡張機能の実行計測データを
// 種別 plugin / skill / subagent / mcp ごとに「許可されたキーだけ」に絞り、欠けたキーを '' で埋めて凍結する関数）と
// normalizeContentLength()（結果の長さを数値化する関数）のテスト。
// 計測データは外部へ送られるため、(1) 列（スキーマ）が常に揃っていること、(2) 許可していない情報
// （内部の生フィールドやプラグインの非公開 ID）が漏れないこと、を固定している。
import { describe, it, expect } from 'vitest';
import {
  normalizeExtensionFeatures,
  normalizeContentLength,
} from './extension-features.js';

describe(
  'extension features',
  () => {
    // 【補足】種別ごとの必須マーケットプレイス項目が、入力が空でも '' で必ず含まれ、値があればそのまま入ることを確認。
    // mcp はマーケット ID 系ではなく marketItemId / displayName / version を持つ。
    // `Object.fromEntries(配列)` は [キー, 値] の配列からオブジェクトを作る（Java の Map 生成に近い）。
    it.each(['plugin', 'skill', 'subagent', 'mcp'] as const)(
      'always includes the required marketplace fields for %s',
      (kind) => {
        const keys = kind === 'mcp'
          ? ['marketItemId', 'displayName', 'version']
          : ['marketSourceId', 'marketOrgId', 'extensionKind', 'extensionId', 'extensionVersion'];
        const empty = normalizeExtensionFeatures(
          kind,
          {},
        );
        const values = normalizeExtensionFeatures(
          kind,
          Object.fromEntries(keys.map(key => [key, 'provided'])),
        );

        for (const key of keys) {
          expect(empty).toHaveProperty(key, '');
          expect(values).toHaveProperty(key, 'provided');
        }
      },
    );

    // 【補足】種別ごとに出力キー数（mcp 47・skill 38・subagent 41）を固定し、結果が凍結（Object.freeze）されて
    // 後から変更できないことを確認する。さらに:
    //   - 共通の「ツール実行の詳細」系キー（toolName / durationMs / status / errorCode 等）は出力に含めない
    //   - mcp 以外では mcp で始まるキーを含めない。mcp なら mcpServerName 等が入る
    //   - キー名はすべて lowerCamelCase（正規表現 /^[a-z][a-zA-Z0-9]*$/）
    //   - 入れ子の plugin（非公開の marketItemId を持つ）や未選択の resourceName は出力されない
    //   - 他種別専用のキー（skillName / subagentType）は該当種別でなければ含めない
    //   - 正規化後に元の rawRecord を書き換えても結果に影響しない（コピーされている）
    it.each([
      ['mcp', 47],
      ['skill', 38],
      ['subagent', 41],
    ] as const)(
      'projects and freezes %s fields',
      (
        kind,
        count
      ) => {
        const rawRecord = {
          success: false,
          durationMs: 0,
          skillName: 'x',
          subagentType: 'a',
          mcpServerName: 'server',
          mcpDispatchSuccess: true,
          errorCode: 'EXPLICIT_CODE',
          plugin: { marketItemId: 'must-stay-private' },
          resourceName: 'not-selected',
        };
        const result = normalizeExtensionFeatures(
          kind,
          rawRecord
        );
        expect(Object.keys(result)).toHaveLength(count);
        expect(Object.isFrozen(result)).toBe(true);
        expect(result.success).toBe(false);
        for (const key of [
          'toolName',
          'skillName',
          'subagentType',
          'mcpTargetToolName',
          'durationMs',
          'status',
          'errorType',
          'errorCode',
        ]) {
          expect(Object.keys(result)).not.toContain(key);
        }
        if (kind === 'mcp') {
          expect(result.mcpServerName).toBe('server');
          expect(result.mcpDispatchSuccess).toBe(true);
        } else {
          expect(Object.keys(result).some((key) => key.startsWith('mcp'))).toBe(
            false,
          );
        }
        expect(result.eventId).toBe('');
        expect(
          Object.keys(result).every((key) => /^[a-z][a-zA-Z0-9]*$/.test(key)),
        ).toBe(true);
        expect(result).not.toHaveProperty('plugin');
        expect(result).not.toHaveProperty('resourceName');
        if (kind !== 'skill') expect(result).not.toHaveProperty('skillName');
        if (kind !== 'subagent') expect(result).not.toHaveProperty('subagentType');
        rawRecord.durationMs = 20;
        expect(result).not.toHaveProperty('durationMs');
      }
    );
    // 【補足】normalizeContentLength(結果の有無, 長さ) は、結果があれば非負の整数（小数は切り捨て、NaN・
    // undefined・負数は 0）を返し、結果そのものが無ければ ''（空文字）を返す。「長さ 0」と「結果なし」を
    // 区別するため。
    it(
      'normalizes result length with presence distinct from zero',
      () => {
        expect(normalizeContentLength(
          true,
          12.9
        )).toBe(12);
        expect(normalizeContentLength(
          true,
          NaN
        )).toBe(0);
        expect(normalizeContentLength(
          true,
          undefined
        )).toBe(0);
        expect(normalizeContentLength(
          true,
          -3
        )).toBe(0);
        expect(normalizeContentLength(
          false,
          undefined
        )).toBe('');
      }
    );
  }
);
