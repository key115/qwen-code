/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modalityDefaults.ts の defaultModalities() が、models.dev カタログ
// （models/model-catalog.ts の lookupModelCatalog()）の情報とモデル名の正規表現ルール
// （MODALITY_PATTERNS）をどうマージするかを検証する単体テスト。
// 本物のカタログは内容が更新されうるので、vi.mock で架空モデルだけを持つ固定カタログに差し替え、
// マージ規則そのもの（カタログで拡張できる / PDF はカタログから採用しない / 正規化後の ID で引く）を固定する。
// 本物のバンドル済みカタログに対する検証は modalityDefaults.test.ts 側で行う。
import { describe, it, expect, vi } from 'vitest';
import { defaultModalities } from './modalityDefaults.js';

// 【補足】vi.mock はモジュール読み込み前に巻き上げ（hoist）られ、modalityDefaults.ts が import する
// lookupModelCatalog をこの偽実装に置き換える。存在しないキーは undefined を返す。
vi.mock('../models/model-catalog.js', () => {
  const entries: Record<string, { modalities?: Record<string, boolean> }> = {
    'qwen-catalog-vision': { modalities: { image: true } },
    'qwen3-vl-catalog': { modalities: { pdf: true } },
    'catalog-only-model': { modalities: { audio: true } },
    'catalog-pdf-model': { modalities: { pdf: true } },
    'catalog-vision-model': { modalities: { image: true } },
  };
  return { lookupModelCatalog: (model: string) => entries[model] };
});

describe('models.dev catalog', () => {
  // 【補足】正規表現ルールではテキストのみ扱いの qwen 系名でも、カタログが image を持てば追加される。
  it('adds catalog modalities to a text-only family', () => {
    expect(defaultModalities('qwen-catalog-vision')).toEqual({ image: true });
  });

  // 【補足】カタログが pdf: true でも PDF は採用されず、ファミリールール（qwen3-vl → 画像 + 動画）が使われる。
  // PDF は別のファイル読み込み経路を選ぶため、明示ルールだけで決める設計。
  it('keeps PDF controlled by an existing family rule', () => {
    expect(defaultModalities('qwen3-vl-catalog')).toEqual({
      image: true,
      video: true,
    });
  });

  // 【補足】どのファミリールールにも当たらないモデルはカタログ値だけで決まる（PDF のみなら空 = テキストのみ）。
  it('uses the catalog alone for a model no family pattern matches', () => {
    expect(defaultModalities('catalog-only-model')).toEqual({ audio: true });
    expect(defaultModalities('catalog-pdf-model')).toEqual({});
    expect(defaultModalities('unknown-model')).toEqual({});
  });

  // 【補足】プロバイダー接頭辞（provider/）、大文字、`:free` のようなタグを除いた正規化後の ID でカタログを引く。
  it('looks the catalog up by normalized id', () => {
    expect(defaultModalities('provider/Catalog-Vision-Model:free')).toEqual({
      image: true,
    });
  });
});
