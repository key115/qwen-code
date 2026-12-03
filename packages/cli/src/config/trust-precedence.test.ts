/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getPathComparisonVariants } from './path-comparison.js';
import {
  buildTrustPrecedenceRules,
  resolveTrustDecision,
  resolveTrustRule,
} from './trust-precedence.js';

// 【補足】このファイルの役割: フォルダ信頼（trusted folders）の優先順位ルール（trust-precedence.ts）の単体テスト。
// trustedFolders.json には「パス → 信頼レベル」の規則が並ぶ:
//   TRUST_FOLDER（そのフォルダ以下を信頼）/ TRUST_PARENT（親フォルダを信頼）/ DO_NOT_TRUST（信頼しない）
// 信頼されていないワークスペースでは、プロジェクトの設定や hooks などが無効化される（悪意あるリポジトリ対策）。
// 規則の決定方法:
//   1. TRUST_PARENT は「親フォルダへの TRUST_FOLDER」に変換する
//   2. 対象パスを含む規則のうち、最も深い（具体的な）パスの規則を採用する（記録順には依存しない）
//   3. 同じ深さで信頼と不信が並んだら不信を優先する（安全側）
//   4. どの規則にも含まれなければ undefined（未決定）

// 【補足】{ パス: 信頼レベル } の簡易表記から規則を組み立てて、location の判定結果（true=信頼 / false=不信 / undefined）を返すヘルパー。
// getPathComparisonVariants は、大文字小文字やシンボリックリンクの違いを吸収した比較用のパス表記の一覧を作る【推測】。
function decision(
  config: Record<string, 'TRUST_FOLDER' | 'TRUST_PARENT' | 'DO_NOT_TRUST'>,
  location: string,
): boolean | undefined {
  return resolveTrustDecision(
    buildTrustPrecedenceRules(
      Object.entries(config).map(([path, trustLevel]) => ({
        path,
        trustLevel,
      })),
    ),
    getPathComparisonVariants(location),
  );
}

describe('trust precedence', () => {
  it('uses the deepest matching rule in either direction', () => {
    const config = {
      '/projects': 'TRUST_FOLDER' as const,
      '/projects/evil': 'DO_NOT_TRUST' as const,
      '/projects/good': 'TRUST_FOLDER' as const,
    };

    expect(decision(config, '/projects/evil/packages/foo')).toBe(false);
    expect(decision(config, '/projects/good/src')).toBe(true);
  });

  it('is independent of persisted rule insertion order', () => {
    const forward = {
      '/projects': 'TRUST_FOLDER' as const,
      '/projects/evil': 'DO_NOT_TRUST' as const,
    };
    const reversed = {
      '/projects/evil': 'DO_NOT_TRUST' as const,
      '/projects': 'TRUST_FOLDER' as const,
    };

    expect(decision(forward, '/projects/evil/src')).toBe(false);
    expect(decision(reversed, '/projects/evil/src')).toBe(false);
  });

  it('lets distrust win an exact-depth tie', () => {
    const winner = resolveTrustRule(
      [
        {
          level: 'trusted' as const,
          variants: getPathComparisonVariants('/projects/evil'),
        },
        {
          level: 'untrusted' as const,
          variants: getPathComparisonVariants('/projects/evil'),
        },
      ],
      getPathComparisonVariants('/projects/evil/src'),
    );

    expect(winner?.level).toBe('untrusted');
  });

  it('collapses TRUST_PARENT before applying specificity', () => {
    const config = {
      '/projects': 'DO_NOT_TRUST' as const,
      '/projects/good/marker': 'TRUST_PARENT' as const,
    };

    expect(decision(config, '/projects/good/src')).toBe(true);
    expect(decision(config, '/projects/other/src')).toBe(false);
  });

  it('returns undefined when no rule contains the location', () => {
    expect(
      decision({ '/projects': 'TRUST_FOLDER' }, '/other/project'),
    ).toBeUndefined();
  });
});
