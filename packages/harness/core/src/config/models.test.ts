/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/models.ts のモデル判定・表示用ヘルパーのテスト。
// モデル名（キー）やモデルカタログのエントリ（Model）から、表示名、auto 判定、
// スキル一覧のトークン見積もり係数などを求める関数を検証する。
// 「Qoder」はこのフォークの製品名（提供元のモデルカタログ）を指す。

import { describe, it, expect } from 'vitest';
import type { Model } from '../provider/model/model.js';
import {
  isGen3Model,
  isCustomModel,
  isAutoModel,
  getDisplayString,
  getSkillListingColumnsPerToken,
  supportsMultimodalFunctionResponse,
  isProModel,
  MODEL_ALIAS_AUTO,
} from './models.js';
import { testListedModel } from '../test-utils/listed-model.js';

describe('Qoder model helpers', () => {
  // 【補足】getSkillListingColumnsPerToken(): スキル一覧をプロンプトに載せる際、文字数をトークン数に
  // 換算する係数（1 トークンあたり何文字か）を返す。旧世代 Claude（4.6 以前）や不明なモデルは 4、
  // 新しいモデルは 3。接頭辞（us.anthropic.）・日付接尾辞・'.' や '_' 表記の揺れも吸収することを確認する。
  describe('getSkillListingColumnsPerToken', () => {
    it.each([
      [undefined, 4],
      ['', 4],
      ['claude-opus-4-6', 4],
      ['claude-opus-4-7', 3],
      ['claude-sonnet-4-7', 3],
      ['claude-opus-5', 3],
      ['qwen-max', 3],
      ['claude-3-5-sonnet-20241022', 4],
      ['us.anthropic.claude-opus-4-6-v1:0', 4],
      ['Claude_Opus_4.6', 4],
      ['claude-opus-4', 4],
      ['claude-sonnet-4-20250514', 4],
    ])('selects the listing estimate for %s', (model, columns) => {
      expect(getSkillListingColumnsPerToken(undefined, model)).toBe(columns);
    });

    // 【補足】カタログのエントリがあれば、表示名（第 2 引数）ではなくエントリの実モデル ID で判定する。
    // 直接接続のエントリは connection.model が key より優先される。$entry はテスト名にオブジェクトを埋め込む記法。
    it.each([
      { entry: { key: 'claude-opus-4-6' }, columns: 4 },
      {
        entry: {
          key: 'provider/legacy',
          connection: { model: 'claude-opus-4-6' },
        },
        columns: 4,
      },
      {
        entry: {
          key: 'claude-opus-4-6',
          connection: { model: 'claude-opus-4-7' },
        },
        columns: 3,
      },
    ])(
      'uses the listed model identity $entry for a display name',
      ({ entry, columns }) => {
        expect(
          getSkillListingColumnsPerToken(
            entry as unknown as Model,
            'Selected model',
          ),
        ).toBe(columns);
      },
    );
  });

  describe('isAutoModel', () => {
    it('only treats Qoder auto as an auto model', () => {
      expect(isAutoModel(MODEL_ALIAS_AUTO)).toBe(true);
      expect(isAutoModel('auto-gemini-2.5')).toBe(false);
      expect(isAutoModel('qwen-max')).toBe(false);
    });
  });

  describe('getDisplayString', () => {
    // 【補足】テスト名（中国語）の訳: 「モデルの表示名を優先して使う」。カタログの display_name を
    // 先頭大文字にして返すことを確認する。
    it('优先使用模型展示名', () => {
      expect(
        getDisplayString(
          testListedModel('internal', {
            display_name: 'display label',
          }),
        ),
      ).toBe('Display label');
    });
    it('uses Qoder auto display text and falls back to capitalized keys', () => {
      expect(getDisplayString(undefined, 'auto')).toBe('Auto');
      expect(getDisplayString(undefined, 'qwen-max')).toBe('Qwen-max');
    });
  });

  describe('isCustomModel', () => {
    it('treats non-auto model keys as explicit model selections', () => {
      expect(isCustomModel('qwen-max')).toBe(true);
      expect(isCustomModel('auto')).toBe(false);
    });
  });

  describe('isProModel', () => {
    it('keeps simple pro-name detection for quota copy', () => {
      expect(isProModel('qwen-pro')).toBe(true);
      expect(isProModel('qwen-max')).toBe(false);
    });
  });

  describe('isGen3Model', () => {
    // 【補足】Gemini CLI からのフォーク由来の古い判定関数。互換のために残しているだけ。
    it('is retained only for direct legacy compatibility checks', () => {
      expect(isGen3Model('gemini-3-pro-preview')).toBe(true);
      expect(isGen3Model('qwen-max')).toBe(false);
    });
  });

  describe('supportsMultimodalFunctionResponse', () => {
    // 【補足】ツール応答（function response）に画像などを含められるかの判定。カタログに無いモデルは
    // 安全側の false（非対応扱い）にする。
    it('defaults to false when the model is not present in the Qoder catalog', () => {
      expect(supportsMultimodalFunctionResponse(undefined)).toBe(false);
    });
  });
});
