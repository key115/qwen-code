import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';
import rule from '../../eslint-rules/no-config-object-create.js';

// 【補足】このファイルの役割: 自作 ESLint ルール no-config-object-create
// （eslint-rules/no-config-object-create.js）のロジック単体テスト。
// このルールは「'.../config/config.js' から Config を import しているモジュールで
// Object.create(x) を呼んだら報告する」もの。Config の派生（子 Config の作成）は
// packages/core/src/config/config.ts の deriveConfig() に一本化したいので、
// 各所で Object.create(base) を直接書くこと（状態の共有漏れなどが起きやすい）を禁止している。
// 設定ファイル（eslint.config.js）への組み込み確認は no-config-object-create-config.test.js が担当。

// 【補足】ルールを 1 つだけ登録した Linter でコード文字列を検査し、メッセージ配列を返す補助関数。
// configType: 'eslintrc' は旧形式の設定 API で、defineRule() でルールを直接登録するために使っている
// （flat config では defineRule が使えないため）。

function verify(code) {
  const linter = new Linter({ configType: 'eslintrc' });
  linter.defineRule('qwen-code/no-config-object-create', rule);
  return linter.verify(code, {
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    rules: { 'qwen-code/no-config-object-create': 'error' },
  });
}

describe('no-config-object-create', () => {
  // 【補足】Config を import したモジュールで Object.create(parent) → 違反 1 件（useDeriveConfig）。
  it('rejects prototype derivation in a module that imports Config', () => {
    const messages = verify(`
      import { Config } from '../config/config.js';
      const child = Object.create(parent);
    `);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.messageId).toBe('useDeriveConfig');
  });

  // 【補足】正規ルートの deriveConfig() と、Object.create(null)（プロトタイプを持たない
  // 辞書オブジェクトを作る定番イディオム）は誤検出しないことを確認する。
  it('allows deriveConfig and null-prototype dictionaries', () => {
    expect(
      verify(`
        import { Config, deriveConfig } from '../config/config.js';
        const child = deriveConfig(parent);
        const dictionary = Object.create(null);
      `),
    ).toEqual([]);
  });

  // 【補足】同名の Config でも '../telemetry/config.js' など別モジュール由来なら対象外。
  // ルールは import 元パスが '/config/config.js' で終わるかで判定しているため。
  it('ignores unrelated Config imports', () => {
    expect(
      verify(`
        import { Config } from '../telemetry/config.js';
        const error = Object.create(Object.getPrototypeOf(source));
      `),
    ).toEqual([]);
  });
});
