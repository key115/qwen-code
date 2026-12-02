/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod ごとの設定値を settings の `pluginConfigs` から解決する。
//   - resolveModOptions(): Mod マニフェストの userConfig 宣言（項目の型・必須・既定値など）を
//     zod で検証し、ユーザーが設定した options とマージして最終的なオプション値を作る。
//   - resolveModToolDialect() / resolveModUnsupportedEvents(): Mod 単位の挙動切り替え設定を読む。
// 主な呼び出し元: packages/cli/src/services/mod-session.ts の ModSession.load()。
//   scopes 引数にはシステム既定 → ユーザー → システム（管理者）の順で pluginConfigs が渡され、
//   後のスコープほど優先される（後勝ちで上書き）。
// 結果は types.ts の ModPlugin に格納され、ワーカー（mod-worker.ts）で Mod の register() に渡される。
// zod は実行時スキーマ検証ライブラリ。TypeScript の型は実行時に消えるため、外部入力の検証に使う
// （Java の Bean Validation に近い役割）。
import { z } from 'zod';
import {
  MOD_MAX_BYTES,
  type ModOptions,
  type ModToolDialect,
  type ModUnsupportedEvents,
} from './types.js';

// 【補足】option: 1 つのオプション値として許す型（文字列・有限の数値・真偽値・文字列配列）。
// field: userConfig の 1 項目の宣言スキーマ。`.strict()` で未知のキーを拒否する。
// `.refine()` は追加の整合性チェックで、options（選択肢）を持つ項目は次をすべて満たす必要がある:
//   - 型が string で、multiple（複数値）でも sensitive（秘密情報）でもない
//   - 各選択肢の前後に空白がなく、制御文字・書式文字（\p{Cc}\p{Cf}）を含まない
//   - 大文字小文字を無視して重複しない
//   - default が無いなら required 必須、default があるなら選択肢のどれかであること
const option = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.array(z.string()),
]);
const field = z
  .object({
    type: z.enum(['string', 'number', 'boolean', 'directory', 'file']),
    title: z.string(),
    description: z.string(),
    required: z.boolean().optional(),
    default: option.optional(),
    multiple: z.boolean().optional(),
    sensitive: z.boolean().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    options: z.array(z.string().min(1).max(64)).nonempty().optional(),
  })
  .strict()
  .refine((value) => {
    if (!value.options) return true;
    return (
      value.type === 'string' &&
      !value.multiple &&
      !value.sensitive &&
      value.options.every(
        (item) => item.trim() === item && !/[\p{Cc}\p{Cf}]/u.test(item),
      ) &&
      new Set(value.options.map((item) => item.toLowerCase())).size ===
        value.options.length &&
      (value.default === undefined
        ? value.required === true
        : value.options.includes(value.default as string))
    );
  });
// 【補足】schema: userConfig 宣言全体（キーは識別子形式の項目名）。
// storedOptions: ユーザーが pluginConfigs の options に書いた値（キーは任意文字列）。
const schema = z.record(z.string().regex(/^[A-Za-z_]\w*$/), field);
const storedOptions = z.record(z.string(), option);

// 【補足】ジェネレーター関数（`function*`）。各スコープ（settings 層）から、この Mod に該当する
// pluginConfigs エントリを順に yield する（Java の Iterator を手軽に書ける構文）。
// キーの探し方:
//   - マーケットプレイス経由のインストールなら "name@marketplace" のみ
//   - そうでなければ "name" と "name@inline" の両方（この順で yield するので後者が優先）
// スコープやエントリがオブジェクトでなければ設定ミスとして例外を投げる（undefined のスコープは無視）。
// Object.hasOwn() を使うのは、"__proto__" などプロトタイプ由来のキーを誤って拾わないため。
function* pluginConfigurations(
  scopes: readonly unknown[],
  name: string,
  marketplace?: string,
): Generator<Record<string, unknown>> {
  const keys = marketplace
    ? [`${name}@${marketplace}`]
    : [name, `${name}@inline`];
  for (const scope of scopes) {
    if (scope === undefined) continue;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
      throw new Error('Invalid Mod pluginConfigs settings.');
    }
    for (const key of keys) {
      if (!Object.hasOwn(scope, key)) continue;
      const config = (scope as Record<string, unknown>)[key];
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('Invalid Mod pluginConfigs entry.');
      }
      yield config as Record<string, unknown>;
    }
  }
}

// 【補足】列挙値の設定 1 つを解決する汎用関数。既定値は choices の先頭要素で、
// 該当する全エントリを順に見て最後に見つかった値を採用する（後勝ち）。choices 外の値は例外。
// `readonly [T, ...T[]]` は「少なくとも 1 要素ある読み取り専用タプル」の型で、choices[0] が必ず存在することを保証する。
function resolveModChoice<T extends string>(
  scopes: readonly unknown[],
  name: string,
  marketplace: string | undefined,
  key: string,
  choices: readonly [T, ...T[]],
): T {
  let choice = choices[0];
  for (const config of pluginConfigurations(scopes, name, marketplace)) {
    const value = config[key];
    if (value === undefined) continue;
    if (!choices.includes(value as T))
      throw new Error(`Invalid Mod ${key}: expected ${choices.join(' or ')}.`);
    choice = value as T;
  }
  return choice;
}

// 【補足】pluginConfigs の toolDialect を解決する（既定 'native'）。'claude' にすると、
// ツールフックが Claude Code のツール名・引数で入力を受け取る（tool-dialect.ts の modToolInputView()）。
export function resolveModToolDialect(
  scopes: readonly unknown[],
  name: string,
  marketplace?: string,
): ModToolDialect {
  return resolveModChoice(scopes, name, marketplace, 'toolDialect', [
    'native',
    'claude',
  ]);
}

// 【補足】pluginConfigs の unsupportedEvents を解決する（既定 'skip'）。'reject' にすると、
// ホストが扱えないイベントへのフックを持つ Mod はロード時にエラーになる（mod-worker.ts の load 処理）。
export function resolveModUnsupportedEvents(
  scopes: readonly unknown[],
  name: string,
  marketplace?: string,
): ModUnsupportedEvents {
  return resolveModChoice(scopes, name, marketplace, 'unsupportedEvents', [
    'skip',
    'reject',
  ]);
}

// 【補足】Mod のオプション値を確定する。手順:
//   1. userConfig 宣言（declaration）を検証。項目が無ければ空オブジェクトを返す。
//      sensitive（秘密情報）項目は未対応なのでエラー。
//   2. 全スコープの options を後勝ちでマージ（stored）。値の形が不正ならエラー（キー名は 64 文字で切る）。
//   3. 既定値で result を初期化（default がある項目、または必須でない項目。後者は '' で初期化）。
//   4. stored の値で上書き。ただし選択肢（options）付き項目は選択肢に含まれる値だけを採用。
//      宣言に無いキーもそのまま通る。defineProperty を使うのは "__proto__" のようなキーでも
//      プロトタイプを書き換えず通常のプロパティとして定義するため。
//   5. 各宣言項目を検証: 必須なのに未設定/空ならエラー。number は min/max、boolean は型、
//      それ以外（string/directory/file）は文字列か（multiple な string のみ配列も可）。
//   6. 合計サイズが MOD_MAX_BYTES（256 KiB）を超えたらエラー（ワーカーへのメッセージに収めるため）。
export function resolveModOptions(
  declaration: unknown,
  scopes: readonly unknown[],
  name: string,
  marketplace?: string,
): ModOptions {
  const parsed = schema.safeParse(declaration === undefined ? {} : declaration);
  if (!parsed.success) throw new Error('Invalid Mod userConfig declaration.');
  const fields = Object.entries(parsed.data);
  if (!fields.length) return {};
  if (fields.some(([, value]) => value.sensitive)) {
    throw new Error('Sensitive Mod userConfig is not supported yet.');
  }
  let stored: ModOptions = {};
  for (const config of pluginConfigurations(scopes, name, marketplace)) {
    const options = config['options'];
    if (options === undefined) continue;
    const values = storedOptions.safeParse(options);
    if (!values.success)
      throw new Error(
        `Invalid Mod configured option: ${String(values.error.issues[0]?.path[0] ?? '').slice(0, 64)}.`,
      );
    stored = { ...stored, ...values.data };
  }
  const result: ModOptions = Object.fromEntries(
    fields
      .filter(([, config]) => config.default !== undefined || !config.required)
      .map(([key, config]) => [key, config.default ?? '']),
  );
  for (const [key, value] of Object.entries(stored)) {
    const choices = Object.hasOwn(parsed.data, key)
      ? parsed.data[key].options
      : undefined;
    if (!choices || choices.includes(value as string))
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
  }
  for (const [key, config] of fields) {
    const value = Object.hasOwn(result, key) ? result[key] : undefined;
    if (value === undefined || value === '') {
      if (config.required)
        throw new Error(`Missing required Mod option: ${key}.`);
    } else {
      const valid =
        config.type === 'number'
          ? typeof value === 'number' &&
            (config.min === undefined || value >= config.min) &&
            (config.max === undefined || value <= config.max)
          : config.type === 'boolean'
            ? typeof value === 'boolean'
            : typeof value === 'string' ||
              (config.type === 'string' &&
                config.multiple &&
                Array.isArray(value));
      if (!valid) throw new Error(`Invalid Mod option: ${key}.`);
    }
  }
  if (Buffer.byteLength(JSON.stringify(result)) > MOD_MAX_BYTES) {
    throw new Error('Mod options exceed the 256 KiB limit.');
  }
  return result;
}
