/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  permissionRuleExtractPrefix,
  hasWildcards,
  parsePermissionRule,
  matchWildcardPattern,
  suggestionForExactCommand,
  suggestionForPrefix,
} from './shellRuleMatching.js';

// 【補足】このファイルの役割: shellRuleMatching.ts（Bash 権限ルール文字列の解釈と照合）の単体テスト。
// 設定ファイルの権限ルール `Bash(...)` の括弧内（ruleContent）は次の 3 種類に解釈される:
//   - exact（完全一致）: 'npm install'
//   - prefix（前方一致、旧来の `:*` 記法）: 'git:*' → git で始まるコマンド全般
//   - wildcard（glob 風の * ワイルドカード）: 'npm * --save'
// ここでの解釈を誤ると「許可したつもりのないコマンドが自動実行される」「拒否したはずのコマンドが通る」
// といった権限の穴になるため、境界ケース（エスケープ \*、末尾の * の扱い、大文字小文字）を細かく固定している。
// 呼び出し元: shellPermissions.ts の commandMatchesRule()（ルールとコマンドの照合）や、
// 確認ダイアログで「今後このコマンドを許可」の候補を作る提案生成（suggestion*）から使われる。

describe('shellRuleMatching', () => {
  // ========================================================================
  // permissionRuleExtractPrefix
  // ========================================================================
  // 【補足】末尾が `:*` のルールから前方一致用のプレフィックスを取り出す関数のテスト。
  // `:*` で終わらないもの（完全一致・途中に * を含むワイルドカード・空文字）は null を返す。

  describe('permissionRuleExtractPrefix', () => {
    it('should extract prefix from legacy :* syntax', () => {
      expect(permissionRuleExtractPrefix('npm:*')).toBe('npm');
    });

    it('should extract multi-word prefix', () => {
      expect(permissionRuleExtractPrefix('npm run:*')).toBe('npm run');
    });

    it('should return null for exact commands', () => {
      expect(permissionRuleExtractPrefix('npm install')).toBeNull();
    });

    it('should return null for wildcard patterns', () => {
      expect(permissionRuleExtractPrefix('npm * --save')).toBeNull();
    });

    it('should return null for empty string', () => {
      expect(permissionRuleExtractPrefix('')).toBeNull();
    });
  });

  // ========================================================================
  // hasWildcards
  // ========================================================================
  // 【補足】ルールがワイルドカード（エスケープされていない *）を含むかの判定。
  // 注意: TypeScript の文字列リテラルでは '\\' が実際のバックスラッシュ 1 文字になる。
  //   - 'npm \\* --save' は実際には `npm \* --save`（* がエスケープ済み → ワイルドカードではない）
  //   - 'npm \\\\* --save' は実際には `npm \\* --save`（\\ がバックスラッシュ自体のエスケープで、* は生きている）
  // 旧来の `:*` 記法は prefix として別扱いするので false になる。

  describe('hasWildcards', () => {
    it('should return true for patterns with unescaped *', () => {
      expect(hasWildcards('npm * --save')).toBe(true);
    });

    it('should return true for patterns with * at start', () => {
      expect(hasWildcards('* run test')).toBe(true);
    });

    it('should return false for legacy :* syntax', () => {
      expect(hasWildcards('npm:*')).toBe(false);
    });

    it('should return false for escaped \\*', () => {
      expect(hasWildcards('npm \\* --save')).toBe(false);
    });

    it('should return true for \\\\* (escaped backslash before unescaped *)', () => {
      expect(hasWildcards('npm \\\\* --save')).toBe(true);
    });

    it('should return false for plain commands', () => {
      expect(hasWildcards('npm install')).toBe(false);
    });

    it('should return false for empty string', () => {
      expect(hasWildcards('')).toBe(false);
    });
  });

  // ========================================================================
  // parsePermissionRule
  // ========================================================================
  // 【補足】ルール文字列を判別共用体（discriminated union。type フィールドで種類を見分けるユニオン型。
  // Java の sealed interface + record に近い）の ShellPermissionRule に変換する。
  // 判定順は「`:*` 終端なら prefix」→「未エスケープの * があれば wildcard」→「それ以外は exact」。

  describe('parsePermissionRule', () => {
    it('should parse exact match rule', () => {
      const result = parsePermissionRule('npm install');
      expect(result).toEqual({ type: 'exact', command: 'npm install' });
    });

    it('should parse prefix rule (legacy :* syntax)', () => {
      const result = parsePermissionRule('git:*');
      expect(result).toEqual({ type: 'prefix', prefix: 'git' });
    });

    it('should parse wildcard rule', () => {
      const result = parsePermissionRule('npm * --save');
      expect(result).toEqual({ type: 'wildcard', pattern: 'npm * --save' });
    });

    it('should prioritize prefix over wildcard for :* at end', () => {
      const result = parsePermissionRule('npm:*');
      expect(result.type).toBe('prefix');
    });

    it('should handle escaped stars as exact match', () => {
      const result = parsePermissionRule('echo \\*');
      expect(result.type).toBe('exact');
    });
  });

  // ========================================================================
  // matchWildcardPattern
  // ========================================================================
  // 【補足】ワイルドカードルールとコマンド文字列の照合。内部では正規表現に変換して照合するため、
  // パターン中の " などの正規表現特殊文字がエスケープされること、\* が文字通りの * として扱われることも確認する。

  describe('matchWildcardPattern', () => {
    it('should match simple wildcard', () => {
      expect(matchWildcardPattern('npm *', 'npm install')).toBe(true);
    });

    it('should match wildcard in middle', () => {
      expect(matchWildcardPattern('git * --force', 'git push --force')).toBe(
        true,
      );
    });

    it('should match multiple wildcards', () => {
      expect(matchWildcardPattern('* run *', 'npm run test')).toBe(true);
    });

    it('should not match when pattern does not match', () => {
      expect(matchWildcardPattern('npm *', 'yarn install')).toBe(false);
    });

    it('should handle escaped star as literal', () => {
      expect(matchWildcardPattern('echo \\*', 'echo *')).toBe(true);
      expect(matchWildcardPattern('echo \\*', 'echo hello')).toBe(false);
    });

    it('should handle escaped backslash', () => {
      expect(matchWildcardPattern('echo \\\\', 'echo \\')).toBe(true);
    });

    it('should match bare command with trailing wildcard', () => {
      // 'git *' should match bare 'git' (optional trailing args)
      // 'git *' は引数なしの 'git' にも一致する（末尾の引数は省略可能として扱う）
      expect(matchWildcardPattern('git *', 'git')).toBe(true);
    });

    it('should not make trailing wildcard optional for multi-wildcard patterns', () => {
      // '* run *' should NOT match 'npm run' (no trailing arg)
      // '* run *' は 'npm run'（末尾の引数なし）には一致しない
      // 【補足】末尾 * を省略可能にする特例は、* が 1 つだけのパターンに限る。複数 * のパターンにまで
      // 広げると許可範囲が意図より広がるため、あえて制限している。
      expect(matchWildcardPattern('* run *', 'npm run')).toBe(false);
    });

    // 【補足】既定では大文字小文字を区別する。第 3 引数を真にすると区別しない照合になる
    // （powerShellPermissions.ts が PowerShell のコマンドを照合するときに使う。PowerShell は大文字小文字を区別しないため）。
    it('should be case-sensitive by default', () => {
      expect(matchWildcardPattern('npm *', 'NPM install')).toBe(false);
    });

    it('should support case-insensitive matching', () => {
      expect(matchWildcardPattern('npm *', 'NPM install', true)).toBe(true);
    });

    it('should escape regex special characters in pattern', () => {
      expect(matchWildcardPattern('echo "hello"', 'echo "hello"')).toBe(true);
    });

    it('should match wildcard across multiple words', () => {
      expect(
        matchWildcardPattern('docker *', 'docker run -it ubuntu bash'),
      ).toBe(true);
    });

    it('should trim pattern whitespace', () => {
      expect(matchWildcardPattern('  npm *  ', 'npm install')).toBe(true);
    });
  });

  // ========================================================================
  // Suggestion Generators
  // ========================================================================
  // 提案（suggestion）生成関数
  // 【補足】ユーザーに確認ダイアログを出すとき「今後は自動で許可する」選択肢として提示するルール追加案を作る。
  // 戻り値は PermissionUpdate の配列で、選ばれるとローカル設定（localSettings）の allow にルールが追加される。
  // exact はコマンドそのまま、prefix は末尾に `:*` を付けた形で保存されることを確認する。

  describe('suggestionForExactCommand', () => {
    it('should generate correct permission update', () => {
      const result = suggestionForExactCommand('Bash', 'npm install');
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        type: 'addRules',
        rules: [
          {
            toolName: 'Bash',
            ruleContent: 'npm install',
          },
        ],
        behavior: 'allow',
        destination: 'localSettings',
      });
    });
  });

  describe('suggestionForPrefix', () => {
    it('should generate correct permission update with :* suffix', () => {
      const result = suggestionForPrefix('Bash', 'git');
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        type: 'addRules',
        rules: [
          {
            toolName: 'Bash',
            ruleContent: 'git:*',
          },
        ],
        behavior: 'allow',
        destination: 'localSettings',
      });
    });
  });
});
