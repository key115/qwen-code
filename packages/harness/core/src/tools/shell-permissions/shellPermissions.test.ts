/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PathPermissionContext } from '../tool-checkers/checker-reasons.js';
import type { ToolPermissionResult } from '../tool-checkers/rule-precedence.js';
import type { ShellPermissionInput } from './shellPermissions.js';

// 【補足】このファイルの役割: shellPermissions.ts の checkShellPermission()（Bash コマンドの権限判定の中核）の単体テスト。
// AI エージェントが Bash ツールでコマンドを実行する前に、設定ファイルの権限ルール
// （例: deny に 'Bash(rm:*)'、allow に 'Bash(git:*)'）とコマンド文字列を照合し、
//   - 'deny'  : 実行を拒否
//   - 'ask'   : ユーザーに確認ダイアログを出す（suggestions に「今後は許可する」ルール案を添える）
//   - 'allow' : 確認なしで実行
//   - 'passthrough' : この層では決めず外側のパイプラインに委ねる
// のどれかを返す。評価順は deny → ask → allow（強い制限が常に勝つ）。
// 加えて `a && b` のような複合コマンドの分割、`env X=1 cmd` のようなラッパーの剥がし、
// 危険コマンド（rm -rf 等）の強制確認、読み取り専用コマンドの自動許可、ワークスペース外パスの検査なども検証する。
// 呼び出し元: tool-checkers/checkers/bash-checker.ts（Bash ツール実行前の権限チェック）。
// 関連テスト: shellPermissionRegression.test.ts（過去の不具合の回帰テスト）、shellSyntax.test.ts。

// ── Cold-start simulation ──
// Toggle to make analyzeShellCommand return hasParserSegments: false,
// simulating tree-sitter cold start where splitCommands() returns [].
// コールドスタート（起動直後）の模擬
// analyzeShellCommand が hasParserSegments: false を返すよう切り替えるフラグ。
// tree-sitter パーサーがまだ準備できておらず splitCommands() が [] を返す、起動直後の状態を再現する。
// 【補足】tree-sitter の WASM ロードは非同期なので、起動直後はパーサーが使えない時間がある。
// その間も同期スキャナーによる最上位分割（topLevelSegments）だけで安全側に判定できることを確かめるために使う。
let simulateColdStart = false;

// 【補足】vi.mock で shellCommandAnalysis.js を部分モックする。importOriginal() で本物のモジュールを取り込み、
// analyzeShellCommand だけを「本物の結果を、フラグが立っていればコールドスタート風に書き換える」関数に差し替える。
// 他のエクスポートは `...original` でそのまま残す（Java の Mockito の spy に近い使い方）。
vi.mock('./shellCommandAnalysis.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./shellCommandAnalysis.js')>();
  return {
    ...original,
    analyzeShellCommand: (command: string) => {
      const result = original.analyzeShellCommand(command);
      if (simulateColdStart) {
        return {
          ...result,
          hasParserSegments: false,
          executableSegments: [...result.topLevelSegments],
        };
      }
      return result;
    },
  };
});

// Must import AFTER vi.mock (vitest hoists the mock)
// vi.mock より後に import しなければならない（vitest はモックを巻き上げる）
// 【補足】`await import()` は動的 import（ESM のトップレベル await が使える）。静的 import だと
// モック設定より前に評価される順序を明示できないため、テスト対象はここで読み込んでいる。
const {
  checkShellPermission,
  isCompoundCommand,
  splitCommandSync,
  buildDenyAskCandidates,
} = await import('./shellPermissions.js');

// ============================================================================
// Test Helpers
// ============================================================================
// テスト用ヘルパー

// 【補足】権限コンテキスト（ルール集合）を作るヘルパー。allow/deny/ask はそれぞれ
// 「設定の出所（source）→ ルール文字列の配列」の形。出所の例: policySettings（管理者ポリシー）、
// userSettings（ユーザー設定）、projectSettings、localSettings、session（今回のセッション限りの許可）。
// additionalDirectories はワークスペース以外に読み書きを許可したディレクトリ。
function makeContext(
  overrides: {
    allow?: Record<string, string[]>;
    deny?: Record<string, string[]>;
    ask?: Record<string, string[]>;
    additionalDirectories?: string[];
  } = {},
): PathPermissionContext {
  const {
    allow = {},
    deny = {},
    ask = {},
    additionalDirectories = [],
  } = overrides;
  return { rules: { allow, deny, ask }, additionalDirectories };
}

// 【補足】cwd を指定しない入力。パス検査を伴わない純粋なルール照合のテストで使う。
function makeInput(command: string): ShellPermissionInput {
  return { command };
}

// 【補足】executionCwd（コマンドを実行するディレクトリ）と permissionCwd（許可範囲の基準となるワークスペース）を
// 指定する入力。`cd` 先やリダイレクト先がワークスペース外かどうかを判定するテストで使う。
function makeInputWithCwds(
  command: string,
  executionCwd = '/project',
  permissionCwd = '/project',
): ShellPermissionInput {
  return { command, executionCwd, permissionCwd };
}

const TOOL_NAME = 'Bash';

// ============================================================================
// checkShellPermission
// （checkShellPermission の基本動作のテスト）
// ============================================================================

describe('checkShellPermission', () => {
  // 【補足】checkShellPermission() のルール照合・優先順位・提案生成・安全性チェックを網羅的に検証する。
  // --------------------------------------------------------------------------
  // Default behavior (no rules)
  // ルールが無いときの既定の振る舞い
  // 【補足】ルール未設定でも echo のような安全な組み込みコマンドは自動許可され、それ以外は ask になる。
  // ask のときは「次回から許可する」ためのルール案（suggestions）が 1 件付く。可能なら
  // 先頭 2 語までのプレフィックス規則（'npm test:*'）を、1 語のコマンドなら完全一致規則を提案する。
  // --------------------------------------------------------------------------

  describe('default behavior (no rules)', () => {
    it('should auto-allow a safe echo builtin when no rules match', () => {
      const result = checkShellPermission(
        makeInput('echo hello'),
        makeContext(),
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should include prefix suggestion when prefix is extractable', () => {
      const result = checkShellPermission(
        makeInput('npm test'),
        makeContext(),
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.suggestions).toBeDefined();
        expect(result.suggestions!.length).toBe(1);
        const suggestion = result.suggestions![0];
        expect(suggestion.type).toBe('addRules');
        if (suggestion.type === 'addRules') {
          // Prefix rule preferred over exact command
          // 完全一致よりもプレフィックス規則を優先して提案する
          expect(suggestion.rules[0].ruleContent).toBe('npm test:*');
        }
      }
    });

    it('should include prefix suggestion for multi-word commands', () => {
      const result = checkShellPermission(
        makeInput('npm install express'),
        makeContext(),
        TOOL_NAME,
      );
      if (result.kind === 'ask') {
        expect(result.suggestions!.length).toBe(1);
        const suggestion = result.suggestions![0];
        if (suggestion.type === 'addRules') {
          // 2-word prefix extraction: "npm install"
          // 2 語のプレフィックスを抽出: "npm install"
          expect(suggestion.rules[0].ruleContent).toBe('npm install:*');
        }
      }
    });

    it('should not include prefix suggestion for single-word commands', () => {
      const result = checkShellPermission(
        makeInput('ls'),
        makeContext(),
        TOOL_NAME,
      );
      if (result.kind === 'ask') {
        expect(result.suggestions!.length).toBe(1); // Only exact suggestion
        // 【補足】上の行末コメントの訳: 完全一致の提案だけ（'ls:*' のような 1 語プレフィックスは広すぎるので提案しない）
      }
    });
  });

  // --------------------------------------------------------------------------
  // Deny rules
  // 拒否（deny）ルール
  // 【補足】完全一致・プレフィックス・ワイルドカードの 3 形式すべてで deny が効くこと、
  // 拒否結果に「ルールによる拒否」という理由（attribution.type === 'rule'）が付くことを確認する。
  // 理由情報は UI やモデルへのエラーメッセージで「どのルールで拒否されたか」を示すのに使われる。
  // --------------------------------------------------------------------------

  describe('deny rules', () => {
    it('should deny when exact deny rule matches', () => {
      const context = makeContext({
        deny: {
          policySettings: ['Bash(rm -rf /)'],
        },
      });

      const result = checkShellPermission(
        makeInput('rm -rf /'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
    });

    it('should deny when prefix deny rule matches', () => {
      const context = makeContext({
        deny: {
          policySettings: ['Bash(rm:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('rm -rf /'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
    });

    it('should deny when wildcard deny rule matches', () => {
      const context = makeContext({
        deny: {
          userSettings: ['Bash(rm * -rf)'],
        },
      });

      const result = checkShellPermission(
        makeInput('rm something -rf'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
    });

    it('should not deny when deny rule does not match', () => {
      const context = makeContext({
        deny: {
          policySettings: ['Bash(rm -rf /)'],
        },
      });

      const result = checkShellPermission(
        makeInput('echo hello'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('deny');
    });

    it('should include decision reason with deny rule', () => {
      const context = makeContext({
        deny: {
          policySettings: ['Bash(rm -rf)'],
        },
      });

      const result = checkShellPermission(
        makeInput('rm -rf'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
      if (result.kind === 'deny') {
        expect(result.extra?.denialReason?.attribution.type).toBe('rule');
      }
    });
  });

  // --------------------------------------------------------------------------
  // Ask rules
  // 確認（ask）ルール
  // 【補足】ask ルールに一致したら確認ダイアログを出す。同じコマンドが deny にもあれば deny が勝つ。
  // --------------------------------------------------------------------------

  describe('ask rules', () => {
    it('should ask when exact ask rule matches', () => {
      const context = makeContext({
        ask: {
          userSettings: ['Bash(git push)'],
        },
      });

      const result = checkShellPermission(
        makeInput('git push'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });

    it('should ask when prefix ask rule matches', () => {
      const context = makeContext({
        ask: {
          projectSettings: ['Bash(sudo:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('sudo apt install'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });

    it('should include suggestions with ask result', () => {
      const context = makeContext({
        ask: {
          userSettings: ['Bash(git push)'],
        },
      });

      const result = checkShellPermission(
        makeInput('git push'),
        context,
        TOOL_NAME,
      );
      if (result.kind === 'ask') {
        expect(result.suggestions).toBeDefined();
      }
    });

    it('should prioritize deny over ask', () => {
      const context = makeContext({
        deny: {
          policySettings: ['Bash(danger)'],
        },
        ask: {
          userSettings: ['Bash(danger)'],
        },
      });

      const result = checkShellPermission(
        makeInput('danger'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
    });
  });

  // --------------------------------------------------------------------------
  // Allow rules
  // 許可（allow）ルール
  // 【補足】allow ルールに一致したら確認なしで実行される。一致しないコマンド（npm install）は ask のまま。
  // extra.decisionPoint は「どの判定箇所で決まったか」を示す識別子で、ログ・デバッグに使われる。
  // --------------------------------------------------------------------------

  describe('allow rules', () => {
    it('should allow when exact allow rule matches', () => {
      const context = makeContext({
        allow: {
          session: ['Bash(npm test)'],
        },
      });

      const result = checkShellPermission(
        makeInput('npm test'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should allow when prefix allow rule matches', () => {
      const context = makeContext({
        allow: {
          localSettings: ['Bash(git:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('git status'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should allow when wildcard allow rule matches', () => {
      const context = makeContext({
        allow: {
          userSettings: ['Bash(npm * --save)'],
        },
      });

      const result = checkShellPermission(
        makeInput('npm install express --save'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should include decision reason with allow rule', () => {
      const context = makeContext({
        allow: {
          session: ['Bash(npm test)'],
        },
      });

      const result = checkShellPermission(
        makeInput('npm test'),
        context,
        TOOL_NAME,
      );
      if (result.kind === 'allow') {
        expect(result.extra?.decisionPoint).toContain('allow');
      }
    });

    it('should not match allow rule for different command', () => {
      const context = makeContext({
        allow: {
          session: ['Bash(npm test)'],
        },
      });

      const result = checkShellPermission(
        makeInput('npm install'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });
  });

  // --------------------------------------------------------------------------
  // Rule priority
  // ルールの優先順位
  // 【補足】同じコマンドに複数種類のルールが一致したら、deny > ask > allow の順で強い方を採用する。
  // 管理者が deny したものをユーザーの allow で上書きできないようにするための基本原則。
  // --------------------------------------------------------------------------

  describe('rule priority', () => {
    it('deny > ask > allow', () => {
      const context = makeContext({
        deny: {
          policySettings: ['Bash(cmd)'],
        },
        ask: {
          userSettings: ['Bash(cmd)'],
        },
        allow: {
          session: ['Bash(cmd)'],
        },
      });

      const result = checkShellPermission(makeInput('cmd'), context, TOOL_NAME);
      expect(result.kind).toBe('deny');
    });

    it('ask > allow when no deny', () => {
      const context = makeContext({
        ask: {
          userSettings: ['Bash(cmd)'],
        },
        allow: {
          session: ['Bash(cmd)'],
        },
      });

      const result = checkShellPermission(makeInput('cmd'), context, TOOL_NAME);
      expect(result.kind).toBe('ask');
    });
  });

  // --------------------------------------------------------------------------
  // Wildcard tool name rules
  // ツール名がワイルドカードのルール
  // 【補足】'*(rm -rf)' はツール名を問わず（Bash 以外のシェル系ツールにも）適用されるルール。
  // --------------------------------------------------------------------------

  describe('wildcard tool name rules', () => {
    it('should match rules with wildcard (*) tool name', () => {
      const context = makeContext({
        deny: {
          policySettings: ['*(rm -rf)'],
        },
      });

      const result = checkShellPermission(
        makeInput('rm -rf'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
    });
  });

  // --------------------------------------------------------------------------
  // Multiple sources
  // 複数の設定ソース
  // 【補足】session / userSettings / localSettings など、すべての出所のルールが合算して評価されることを確認する。
  // --------------------------------------------------------------------------

  describe('multiple sources', () => {
    it('should check rules from all sources', () => {
      const context = makeContext({
        allow: {
          session: ['Bash(npm test)'],
          userSettings: ['Bash(git:*)'],
          localSettings: ['Bash(make build)'],
        },
      });

      expect(
        checkShellPermission(makeInput('npm test'), context, TOOL_NAME)
          .kind,
      ).toBe('allow');
      expect(
        checkShellPermission(makeInput('git status'), context, TOOL_NAME)
          .kind,
      ).toBe('allow');
      expect(
        checkShellPermission(makeInput('make build'), context, TOOL_NAME)
          .kind,
      ).toBe('allow');
    });
  });

  // --------------------------------------------------------------------------
  // Prefix matching edge cases
  // プレフィックス一致の境界ケース
  // 【補足】'git:*' は引数なしの 'git' にも一致するが、'gitk' のように単に文字列が前方一致するだけの
  // 別コマンドには一致しない（単語境界で判定する）。これがないと git を許可しただけで gitk なども通ってしまう。
  // --------------------------------------------------------------------------

  describe('prefix matching edge cases', () => {
    it('should match bare prefix command (no args)', () => {
      const context = makeContext({
        allow: {
          session: ['Bash(git:*)'],
        },
      });

      const result = checkShellPermission(makeInput('git'), context, TOOL_NAME);
      expect(result.kind).toBe('allow');
    });

    it('should not match prefix that is a substring', () => {
      const context = makeContext({
        allow: {
          session: ['Bash(git:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('gitk'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });
  });

  // --------------------------------------------------------------------------
  // Dangerous command override (content-level allow rules)
  // 危険コマンドの上書き（内容レベルの allow ルールより優先）
  // 【補足】'Bash(rm:*)' のような広い allow ルールがあっても、rm -rf のような危険コマンドは
  // 強制的に ask にする。広すぎるルールで破壊的操作が無確認で実行される事故を防ぐ安全網。
  // --------------------------------------------------------------------------

  describe('dangerous command override', () => {
    it('should force ask for rm -rf even when content-level prefix allow rule matches', () => {
      const context = makeContext({
        allow: {
          // rm:* is a prefix rule that matches all rm commands
          // rm:* はすべての rm コマンドに一致するプレフィックス規則
          projectSettings: ['Bash(rm:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('rm -rf /tmp/test'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.attribution.type).toBe('safetyCheck');
      }
    });

    it('should force ask for git push --force with content-level prefix rule', () => {
      const context = makeContext({
        allow: {
          projectSettings: ['Bash(git:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('git push origin main --force'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });

    it('should force ask for git reset --hard with content-level prefix rule', () => {
      const context = makeContext({
        allow: {
          projectSettings: ['Bash(git:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('git reset --hard HEAD~1'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });

    it('should allow non-dangerous commands with content-level prefix rule', () => {
      const context = makeContext({
        allow: {
          projectSettings: ['Bash(echo:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('echo hello'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should force ask for rm -f with content-level prefix rule', () => {
      const context = makeContext({
        allow: {
          session: ['Bash(rm:*)'],
        },
      });

      const result = checkShellPermission(
        makeInput('rm -f important.txt'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });
  });
});

// ============================================================================
// isCompoundCommand
// （isCompoundCommand: 複合コマンド判定のテスト）
// ============================================================================

describe('isCompoundCommand', () => {
  // 【補足】isCompoundCommand() は「複数のコマンドから成るか」を判定する。&&、||、;、改行、&（バックグラウンド）、
  // | （パイプ）、コマンド置換 $() / `` を検出したら true。ただし引用符の中の演算子は文字列なので無視する
  // （二重引用符の中の $() と `` は bash が実際に実行するので例外的に検出する）。
  // 【補足】複合コマンドだと判定されると、プレフィックス/ワイルドカードの allow ルールは全体には当てず
  // 各サブコマンドごとに検査される。'Bash(cd:*)' で `cd /foo && rm -rf /` が通る抜け穴を塞ぐための前提判定。
  it('should detect && operator', () => {
    expect(isCompoundCommand('cd /foo && rm -f bar')).toBe(true);
  });

  it('should detect || operator', () => {
    expect(isCompoundCommand('a || b')).toBe(true);
  });

  it('should detect ; operator', () => {
    expect(isCompoundCommand('a ; b')).toBe(true);
  });

  it('should detect newline as command separator', () => {
    expect(isCompoundCommand('cd /tmp\nrm -rf x')).toBe(true);
  });

  it('should detect single & (background) as compound', () => {
    expect(isCompoundCommand('cd /tmp & rm -rf x')).toBe(true);
  });

  it('should return false for simple commands', () => {
    expect(isCompoundCommand('ls -la')).toBe(false);
    expect(isCompoundCommand('npm test')).toBe(false);
    expect(isCompoundCommand('git commit -m "fix"')).toBe(false);
  });

  it('should not detect && inside double quotes', () => {
    expect(isCompoundCommand('echo "hello && world"')).toBe(false);
  });

  it('should not detect && inside single quotes', () => {
    expect(isCompoundCommand("echo 'hello && world'")).toBe(false);
  });

  it('should not detect ; inside quotes', () => {
    expect(isCompoundCommand('echo "a ; b"')).toBe(false);
  });

  it('should not detect || inside quotes', () => {
    expect(isCompoundCommand('echo "a || b"')).toBe(false);
  });

  it('should not detect newline inside quotes', () => {
    expect(isCompoundCommand('echo "line1\nline2"')).toBe(false);
  });

  it('should detect operator after quoted string', () => {
    expect(isCompoundCommand('echo "hello" && ls')).toBe(true);
  });

  it('should detect single pipe as compound', () => {
    expect(isCompoundCommand('ls | grep foo')).toBe(true);
  });

  it('should detect $() command substitution as compound', () => {
    expect(isCompoundCommand('echo $(rm -rf /)')).toBe(true);
  });

  it('should detect backtick command substitution as compound', () => {
    expect(isCompoundCommand('echo `rm -rf /`')).toBe(true);
  });

  it('should not detect $() inside single quotes', () => {
    expect(isCompoundCommand("echo '$(rm -rf /)'")).toBe(false);
  });

  it('should detect $() inside double quotes (bash still executes it)', () => {
    expect(isCompoundCommand('echo "$(date)"')).toBe(true);
  });

  it('should detect backtick inside double quotes (bash still executes it)', () => {
    expect(isCompoundCommand('echo "`date`"')).toBe(true);
  });
});

// ============================================================================
// Special device redirect targets — full dimension matrix
// Dimensions: device type × redirect type × mixed redirect × command structure × mode
// 特殊デバイスへのリダイレクト先 — 全次元の組み合わせ表
// 次元: デバイス種別 × リダイレクト種別 × 実ファイルとの混在 × コマンド構造 × モード
// 【補足】/dev/null・/dev/stdout・/dev/stderr・/dev/fd/2・Windows の NUL への出力はファイルを書き換えないので、
// 「ワークスペース外への書き込み」として扱ってはいけない（扱うと `git log 2>/dev/null` すら確認が出て煩わしい）。
// 逆に /etc/passwd への書き込みのような本物のファイル書き込み（B20〜B22）は自動許可されないことを対照実験として確認する。
// 【注意: 実装との差異】テスト名の "default" / "auto" は権限モードを指すが、どのテストもモードを渡しておらず
// default 版と auto 版は同じ呼び出しになっている（モードの違いは実際には検証されていない）。
// ============================================================================

describe('checkShellPermission — special device redirections', () => {
  // --- /dev/null × all redirect types × pure device × default ---
  // --- /dev/null × 全リダイレクト種別 × デバイスのみ × default ---
  it('B1: /dev/null 2> pure device default', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B2: /dev/null 2> pure device auto', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B3: /dev/null > pure device default', () => {
    const r = checkShellPermission(makeInputWithCwds('git diff >/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B4: /dev/null > pure device auto', () => {
    const r = checkShellPermission(makeInputWithCwds('git diff >/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B5: /dev/null >> pure device default', () => {
    const r = checkShellPermission(makeInputWithCwds('git log >>/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B6: /dev/null &> pure device default', () => {
    const r = checkShellPermission(makeInputWithCwds('git log &>/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- /dev/null × 2> × mixed (real first) × default/auto ---
  // --- /dev/null × 2> × 混在（実ファイルが先）× default/auto ---
  // 【補足】ワークスペース内の実ファイル /project/r.txt と /dev/null が混在しても deny にはならないことを確認する。
  it('B7: real.txt + /dev/null (real first) default', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x > /project/r.txt 2>/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B8: real.txt + /dev/null (real first) auto', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x > /project/r.txt 2>/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- /dev/null × 2> × mixed (device first) × default/auto ---
  // --- /dev/null × 2> × 混在（デバイスが先）× default/auto ---
  it('B9: /dev/null + real.txt (device first) default', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x 2>/dev/null > /project/r.txt', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B10: /dev/null + real.txt (device first) auto', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x 2>/dev/null > /project/r.txt', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- /dev/stdout × 2> × pure device × default/auto ---
  // --- /dev/stdout × 2> × デバイスのみ × default/auto ---
  it('B11: /dev/stdout 2> default', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/stdout', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B12: /dev/stdout 2> auto', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/stdout', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- /dev/stderr × 2> × pure device × default/auto ---
  // --- /dev/stderr × 2> × デバイスのみ × default/auto ---
  it('B13: /dev/stderr 2> default', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/stderr', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B14: /dev/stderr 2> auto', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/stderr', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- /dev/fd/2 × 2> × pure device × default/auto ---
  // --- /dev/fd/2 × 2> × デバイスのみ × default/auto ---
  it('B15: /dev/fd/2 2> default', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/fd/2', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B16: /dev/fd/2 2> auto', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/fd/2', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- Windows NUL × > / 2> × pure device × default/auto ---
  // --- Windows の NUL × > / 2> × デバイスのみ × default/auto ---
  it('B17: NUL > default', () => {
    const r = checkShellPermission(makeInputWithCwds('git status >NUL', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B18: NUL > auto', () => {
    const r = checkShellPermission(makeInputWithCwds('git status >NUL', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B19: NUL 2> + real.txt (mixed) default', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x > /project/r.txt 2>NUL', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- /dev/null × 2> × pipe × default/auto ---
  // --- /dev/null × 2> × パイプ × default/auto ---
  it('B23: /dev/null 2> pipe default', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/null | head -n 30', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
  it('B24: /dev/null 2> pipe auto', () => {
    const r = checkShellPermission(makeInputWithCwds('git log 2>/dev/null | head -n 30', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- /dev/null × 2> × compound (&&) × auto ---
  // --- /dev/null × 2> × 複合コマンド（&&）× auto ---
  it('B25: /dev/null 2> compound auto', () => {
    const r = checkShellPermission(makeInputWithCwds('cd /project && git log 2>/dev/null', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });

  // --- Real file redirects (negative controls) ---
  // --- 実ファイルへのリダイレクト（陰性対照） ---
  // 【補足】ワークスペース外（/etc/passwd）への書き込みは allow にならず、ワークスペース内への追記は deny にならない。
  it('B20: real file > outside workspace default', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x > /etc/passwd', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('allow');
  });
  it('B21: real file > outside workspace auto', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x > /etc/passwd', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('allow');
  });
  it('B22: real file >> inside workspace default', () => {
    const r = checkShellPermission(makeInputWithCwds('echo x >> /project/log.txt', '/project'), makeContext(), TOOL_NAME);
    expect(r.kind).not.toBe('deny');
  });
});

// ============================================================================
// Compound command handling in checkShellPermission
// ============================================================================
// checkShellPermission における複合コマンドの扱い
// 【補足】ルール種別ごとに複合コマンドへの当て方が異なる:
//   - allow のプレフィックス/ワイルドカード: 全体には一致させない（'Bash(cd:*)' で `cd x && rm -rf /` を通さない）
//   - allow の完全一致: 文字列全体が一致すれば許可（ユーザーがそのコマンド列を明示的に許可したため）
//   - deny / ask のプレフィックス: 複合コマンドの一部に一致すれば適用（制限側は広く効かせる）
// また、複合コマンドに対する提案は 'cd:*' のような広すぎるプレフィックスではなく、コマンド全体の完全一致にする。

describe('checkShellPermission — compound commands', () => {
  // --- Allow rules: prefix/wildcard must NOT match compound commands ---
  // --- 許可ルール: プレフィックス/ワイルドカードは複合コマンドに一致してはならない ---

  it('should not match prefix allow rule against compound command', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cd:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cd /foo && rm -rf /'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not match prefix allow rule against newline compound', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cd:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cd /tmp\nrm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not match prefix allow rule against background compound', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cd:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cd /tmp & rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not match wildcard allow rule against compound command', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cd *)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cd /foo && rm -rf /'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  // --- Exact allow: still works for compound commands ---
  // --- 完全一致の許可: 複合コマンドでも引き続き有効 ---

  it('should still match exact allow rule for compound command', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cd /foo && npm test)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cd /foo && npm test'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('allow');
  });

  // --- Deny rules: prefix SHOULD still match compound commands ---
  // --- 拒否ルール: プレフィックスは複合コマンドにも一致すべき ---

  it('should match prefix deny rule against compound command', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('rm -rf x && echo ok'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  // --- Ask rules: prefix SHOULD still match compound commands ---
  // --- 確認ルール: プレフィックスは複合コマンドにも一致すべき ---

  it('should match prefix ask rule against compound command', () => {
    const context = makeContext({
      ask: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('rm -rf x && echo ok'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
  });

  // --- Suggestion generation ---
  // --- 提案（suggestion）の生成 ---

  it('should generate exact-command suggestion for compound commands', () => {
    const result = checkShellPermission(
      makeInput('cd /foo && npm test'),
      makeContext(),
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.suggestions).toBeDefined();
      expect(result.suggestions!.length).toBe(1);
      const suggestion = result.suggestions![0];
      if (suggestion.type === 'addRules') {
        // Should be exact command, NOT a prefix like "cd:*"
        // "cd:*" のようなプレフィックスではなく、コマンド全体の完全一致であるべき
        expect(suggestion.rules[0].ruleContent).toBe('cd /foo && npm test');
      }
    }
  });

  // --- Backward compatibility ---
  // --- 後方互換性 ---
  // 【補足】単一コマンドでは従来どおりプレフィックス規則（'npm test:*'）を提案し続けることを確認する。

  it('should still generate prefix suggestion for single commands', () => {
    const result = checkShellPermission(
      makeInput('npm test'),
      makeContext(),
      TOOL_NAME,
    );
    if (result.kind === 'ask') {
      const suggestion = result.suggestions![0];
      if (suggestion.type === 'addRules') {
        expect(suggestion.rules[0].ruleContent).toBe('npm test:*');
      }
    }
  });
});

// ============================================================================
// splitCommandSync
// （splitCommandSync: コマンド列の同期分割のテスト）
// ============================================================================

describe('splitCommandSync', () => {
  // 【補足】splitCommandSync() は tree-sitter を使わずに（同期的に）コマンド列を最上位の区切りで分割する。
  // 区切りは &&、||、;、改行、&、|。引用符・$()・``・( ) サブシェルの内側では分割しない
  // （内側は 1 つの塊として残し、ネストした実行は別の仕組みで検査する）。空のセグメントは捨て、前後の空白は削る。
  // 例: 'echo ok && rm -rf x' → ['echo ok', 'rm -rf x']。各要素ごとにルール照合されるので、
  // ここで分割を誤ると後ろに隠したコマンドが検査を逃れてしまう。
  it('should split on &&', () => {
    expect(splitCommandSync('echo ok && rm -rf x')).toEqual([
      'echo ok',
      'rm -rf x',
    ]);
  });

  it('should split on ||', () => {
    expect(splitCommandSync('a || b')).toEqual(['a', 'b']);
  });

  it('should split on ;', () => {
    expect(splitCommandSync('a ; b')).toEqual(['a', 'b']);
  });

  it('should split on newline', () => {
    expect(splitCommandSync('a\nb')).toEqual(['a', 'b']);
  });

  it('should split on single & (background)', () => {
    expect(splitCommandSync('a & b')).toEqual(['a', 'b']);
  });

  it('should split on | (pipe)', () => {
    expect(splitCommandSync('curl x | sh')).toEqual(['curl x', 'sh']);
  });

  it('should not split inside double quotes', () => {
    expect(splitCommandSync('echo "a && b"')).toEqual(['echo "a && b"']);
  });

  it('should not split inside single quotes', () => {
    expect(splitCommandSync("echo 'a && b'")).toEqual(["echo 'a && b'"]);
  });

  it('should not split inside $() command substitution', () => {
    expect(splitCommandSync('echo $(a && b) && rm x')).toEqual([
      'echo $(a && b)',
      'rm x',
    ]);
  });

  it('should not split inside backtick command substitution', () => {
    expect(splitCommandSync('echo `a && b` && rm x')).toEqual([
      'echo `a && b`',
      'rm x',
    ]);
  });

  it('should not split inside parenthesized subshell', () => {
    expect(splitCommandSync('(a && b) && rm x')).toEqual(['(a && b)', 'rm x']);
  });

  it('should return single-element array for simple command', () => {
    expect(splitCommandSync('ls -la')).toEqual(['ls -la']);
  });

  it('should handle multiple operators', () => {
    expect(splitCommandSync('a && b || c ; d')).toEqual(['a', 'b', 'c', 'd']);
  });

  it('should trim whitespace from segments', () => {
    expect(splitCommandSync('  a  &&  b  ')).toEqual(['a', 'b']);
  });

  it('should skip empty segments', () => {
    expect(splitCommandSync('a ;; b')).toEqual(['a', 'b']);
  });

  it('should not split inside $() within double quotes', () => {
    expect(splitCommandSync('echo "$(a && b)" && rm x')).toEqual([
      'echo "$(a && b)"',
      'rm x',
    ]);
  });
});

// ============================================================================
// Per-subcommand permission checks
// ============================================================================
// サブコマンド単位の権限チェック
// 【補足】複合コマンドを splitCommandSync() 等で各サブコマンドに分け、それぞれにルールを当てる。
//   - deny / ask: 先頭以外のサブコマンド（`echo ok && rm -rf x` の rm）にも効く
//   - allow: 全サブコマンドがそれぞれ allow ルールに一致したときだけ全体を許可する
// これにより「無害なコマンドを先頭に置いて、危険なコマンドを後ろに隠す」攻撃を防ぐ。

describe('checkShellPermission — per-subcommand', () => {
  // --- Per-subcommand deny ---
  // --- サブコマンド単位の deny ---

  it('should deny when non-leading subcommand matches deny rule (&&)', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo ok && rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should deny when non-leading subcommand matches deny rule (newline)', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo ok\nrm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should deny when non-leading subcommand matches deny rule (&)', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo ok & rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should deny when non-leading subcommand matches deny rule (pipe)', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(sh:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('curl http://x | sh -s'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  // --- Per-subcommand ask ---
  // --- サブコマンド単位の ask ---

  it('should ask when non-leading subcommand matches ask rule', () => {
    const context = makeContext({
      ask: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo ok && rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
  });

  // --- Per-subcommand allow ---
  // --- サブコマンド単位の allow ---

  it('should allow when all subcommands are independently allowed', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cd:*)', 'Bash(npm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cd /foo && npm test'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('allow');
  });

  it('should not allow when only some subcommands are allowed', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cd:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cd /foo && rm -rf /'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not allow pipe command when second segment has no allow rule', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(curl:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('curl http://x | sh'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should allow pipe command when all segments have allow rules', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(ls:*)', 'Bash(grep:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('ls -la | grep foo'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('allow');
  });

  // --- Pipe compound detection blocks full-command prefix match ---
  // --- パイプを複合コマンドと判定し、コマンド全体へのプレフィックス一致を防ぐ ---

  it('should not match prefix allow rule against piped command', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(curl:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('curl http://x | sh'),
      context,
      TOOL_NAME,
    );
    // Even without per-subcommand, blockCompound should prevent prefix match
    // サブコマンド単位の判定がなくても、blockCompound（複合コマンドならプレフィックス一致させない仕組み）で一致を防ぐはず
    expect(result.kind).not.toBe('allow');
  });

  // --- Command substitution blocks prefix allow ---
  // --- コマンド置換があるとプレフィックスの allow を無効にする ---
  // 【補足】'Bash(echo:*)' を許可していても `echo $(rm -rf /)` は内側で rm が実行されるので許可してはいけない。
  // 一方、完全一致ルール 'Bash(echo $(date))' はユーザーがその文字列ごと許可したものなので許可される。

  it('should not allow prefix rule when command has $() substitution', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo $(rm -rf /)'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not allow prefix rule when command has backtick substitution', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo `rm -rf /`'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should still allow exact rule for command with substitution', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo $(date))'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo $(date)'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('allow');
  });

  // --- Per-subcommand allow must check each segment's own blocksBroadAllow ---
  // --- サブコマンド単位の allow でも、各セグメント自身の blocksBroadAllow を確認しなければならない ---
  // 【補足】blocksBroadAllow は「このセグメントには広い（プレフィックス/ワイルドカード）allow を当ててはいけない」という印。
  // コマンド置換・eval・source・プロセス置換などを含むと true になる。

  it('should not allow per-subcommand when a segment contains command substitution', () => {
    // Defect 2 scenario: echo:* + grep:* should NOT allow "echo $(rm -rf x) | grep foo"
    // because "echo $(rm -rf x)" itself has blocksBroadAllow=true due to $().
    // 不具合 2 のシナリオ: echo:* + grep:* があっても "echo $(rm -rf x) | grep foo" を許可してはならない。
    // "echo $(rm -rf x)" 自体が $() を含むため blocksBroadAllow=true になるから。
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)', 'Bash(grep:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo $(rm -rf x) | grep foo'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not allow per-subcommand when a segment contains backtick substitution', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)', 'Bash(grep:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo `rm -rf x` | grep foo'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });
});

// ============================================================================
// Hardened deny/ask candidates (env var + wrapper stripping)
// ============================================================================
// 強化された deny/ask 候補（環境変数とラッパーの除去）
// 【補足】deny/ask 判定では、コマンドの前に付いた環境変数代入（FOO=bar）や
// ラッパーコマンド（nohup, timeout 5 など、別のコマンドを起動するだけのコマンド）を剥がした形も照合候補にする。
// 例: `nohup FOO=bar timeout 5 BAZ=qux rm -rf x` → 候補に `rm -rf x` が含まれ、'Bash(rm:*)' の deny が効く。
// これがないとラッパーで包むだけで deny ルールをすり抜けられてしまう。候補生成は buildDenyAskCandidates()。
// 【補足】eval / source / プロセス置換 <(...) >(...) は任意コードを実行できるため、プレフィックス allow では許可しない。

describe('checkShellPermission — hardened deny/ask candidates', () => {
  it('should deny rm through env var prefix: FOO=bar rm -rf x', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('FOO=bar rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should deny rm through wrapper + env: nohup FOO=bar timeout 5 rm -rf x', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('nohup FOO=bar timeout 5 rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should deny rm through interleaved wrapper and env: nohup FOO=bar timeout 5 BAZ=qux rm -rf x', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('nohup FOO=bar timeout 5 BAZ=qux rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should ask for rm through env var prefix when ask rule', () => {
    const context = makeContext({
      ask: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('FOO=bar rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
  });

  it('should deny rm in compound with env var: echo ok && FOO=bar rm -rf x', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo ok && FOO=bar rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should deny eval-like command: eval "rm -rf x"', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(eval:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('eval "rm -rf x"'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should deny source command: source /tmp/malicious.sh', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(source:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('source /tmp/malicious.sh'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should not allow eval via prefix rule (blocksBroadAllow)', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(eval:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('eval "rm -rf x"'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not allow source via prefix rule (blocksBroadAllow)', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(source:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('source /tmp/malicious.sh'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not allow process substitution via prefix rule', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(cat:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cat <(rm -rf x)'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not allow >() process substitution via prefix rule', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(tee:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('tee >(sh)'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should not allow echo "$(rm -rf x)" via prefix rule', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo "$(rm -rf x)"'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  // --- Deny/ask env stripping must strip binary hijack vars ---
  // --- deny/ask の環境変数除去は、実行バイナリを乗っ取る変数も除去しなければならない ---
  // 【補足】LD_PRELOAD / DYLD_INSERT_LIBRARIES（共有ライブラリの差し込み）や PATH は実行される中身を変えうる変数。
  // allow 用の除去は安全な変数リスト（SAFE_ENV_VARS）に載った変数だけを剥がすが、deny/ask 用の候補生成
  // （buildDenyAskCandidates の Phase B）は変数名を問わずすべて剥がす。そうしないと
  // `LD_PRELOAD=x rm -rf x` が 'Bash(rm:*)' の deny をすり抜けてしまう。

  it.each([
    ['LD_PRELOAD=x', 'LD_PRELOAD=x rm -rf x'],
    ['DYLD_INSERT_LIBRARIES=x', 'DYLD_INSERT_LIBRARIES=x rm -rf x'],
    ['PATH=/tmp', 'PATH=/tmp rm -rf x'],
  ])('should deny rm through %s env prefix', (_label, cmd) => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(makeInput(cmd), context, TOOL_NAME);
    expect(result.kind).toBe('deny');
  });
});

// ============================================================================
// xargs — deny/ask only wrapper penetration
// ============================================================================
// xargs — deny/ask 判定に限ったラッパーの透過
// 【補足】xargs は標準入力から読んだ値を引数に付け足して別のコマンドを起動する。`find . | xargs rm` は実質 rm なので、
// deny/ask 判定では xargs とそのオプションを剥がした内側のコマンド（rm ...）も照合候補にする。
// allow 側の扱いは限定的: プレフィックス規則は透過する（xargs はシェルを介さず execvp で起動するため
// 'Bash(echo:*)' が「echo に任意の引数」を許可していれば xargs echo も同等）が、完全一致規則は透過しない。

describe('checkShellPermission — xargs wrapper', () => {
  it.each([
    ['bare', 'xargs rm file.txt'],
    ['fused short value', 'xargs -n1 rm file.txt'],
    ['no-value shorts', 'xargs -0 -r rm'],
    ['bundled shorts with value', 'xargs -0rn1 rm'],
    ['repeated value shorts', 'xargs -P4 -n1 rm'],
    ['fused replace', 'xargs -I{} rm {}'],
    ['fused long value', 'xargs --max-args=1 rm'],
    ['no-value longs', 'xargs --null --no-run-if-empty rm -rf x'],
    ['option terminator', 'xargs -- rm'],
    ['nested safe wrapper', 'xargs timeout 5 rm -rf x'],
    ['pipeline segment', 'find . -name "*.log" | xargs rm'],
  ])('should deny rm through xargs (%s)', (_label, cmd) => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(makeInput(cmd), context, TOOL_NAME);
    expect(result.kind).toBe('deny');
  });

  // Documented limitation: the scanner skips leading option TOKENS but does not
  // model per-option arity, so a separate-form value (the "1" in `-n 1`) halts
  // stripping. These forms are left unstripped rather than mis-parsed — under-
  // stripping only weakens the guardrail, it never causes a false match.
  // 既知の制限（ドキュメント化済み）: スキャナーは先頭のオプション「トークン」は読み飛ばすが、
  // オプションごとの引数の個数（arity）はモデル化していないため、分離形式の値（`-n 1` の "1"）で剥がしが止まる。
  // こうした形式は誤解析するよりも剥がさずに残す。剥がし不足はガードレールを弱めるだけで、誤一致は起こさない。
  // 【補足】つまり `xargs -n 1 rm` は現状 'Bash(rm:*)' の deny に引っかからない。このテストは「既知の穴」を
  // 明示的に固定しておくためのもので、将来改善されたらテストを反転させる想定（テスト名の "(yet)" がその意味）。
  it.each([
    ['separate short value', 'xargs -n 1 rm file.txt'],
    ['separate replace', 'xargs -I {} rm {}'],
    ['separate long value', 'xargs --max-args 1 rm'],
    ['arg-file with path value', 'xargs -a /tmp/list rm'],
  ])('does not (yet) deny rm through separate-form xargs (%s)', (_label, cmd) => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(makeInput(cmd), context, TOOL_NAME);
    expect(result.kind).not.toBe('deny');
  });

  it('should ask for rm through xargs when ask rule matches', () => {
    const context = makeContext({
      ask: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('xargs -n1 rm x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
  });

  it('should still deny by the wrapper name itself', () => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(xargs:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('xargs rm x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  // CC-aligned: xargs is execvp (no shell), so a prefix rule that grants any
  // args for the inner command soundly covers `xargs <cmd>`.
  // CC（Claude Code）と同じ挙動: xargs は execvp で起動する（シェルを介さない）ので、内側のコマンドに
  // 任意の引数を許可するプレフィックス規則は `xargs <cmd>` も正しくカバーする。
  it.each([
    ['bare', 'xargs echo hi'],
    ['fused flag', 'xargs -n1 echo hi'],
    ['pipeline segment', 'echo x | xargs echo'],
  ])('should let a prefix allow rule widen through xargs (%s)', (_label, cmd) => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)'],
      },
    });

    const result = checkShellPermission(makeInput(cmd), context, TOOL_NAME);
    expect(result.kind).toBe('allow');
  });

  // SECURITY: an EXACT allow rule must NOT widen through xargs — xargs appends
  // stdin args, so `xargs echo hi` is not byte-equal to the exact rule.
  // セキュリティ: 完全一致の allow 規則は xargs を透過してはならない。xargs は標準入力の値を引数に付け足すので、
  // `xargs echo hi` が実際に実行するコマンドは完全一致規則とバイト単位で同じにはならない。
  it('should not let an exact allow rule widen through xargs', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo hi)'],
      },
    });

    const result = checkShellPermission(
      makeInput('xargs echo hi'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  // SECURITY (Flatt arity mis-parse): `xargs -t touch echo` really runs touch,
  // not echo. The scanner identifies `touch`, so an echo allow rule must NOT
  // approve it.
  // セキュリティ（Flatt による引数個数の誤解析報告）: `xargs -t touch echo` が実際に実行するのは echo ではなく touch。
  // スキャナーは `touch` を内側のコマンドとして特定するので、echo の allow 規則でこれを承認してはならない。
  // 【補足】-t は値を取らないフラグ。もし -t が値を取ると誤解すると touch を値とみなし echo を実行コマンドと誤認してしまう。
  it('should not misattribute the command when widening (xargs -t touch echo)', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('xargs -t touch echo'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
  });

  it('should still allow xargs via a rule on xargs itself', () => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(xargs:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('xargs echo hi'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('allow');
  });

  // parallel (GNU) and watch are the same deny/ask-only bucket as xargs: the
  // command name is visible but the full argv/behavior is not statically fixed.
  // parallel（GNU 版）と watch も xargs と同じ「deny/ask 判定でのみ透過する」分類: コマンド名は見えるが、
  // 実行時の引数や振る舞いの全体は静的に確定しない。
  it.each([
    ['parallel bare', 'parallel rm'],
    ['parallel fused job flag', 'parallel -j4 rm'],
    ['parallel with ::: list', 'parallel rm ::: a b c'],
    ['parallel pipeline segment', 'find . | parallel rm'],
    ['watch bare', 'watch rm x'],
    ['watch fused interval', 'watch -n5 rm x'],
  ])('should deny rm through %s', (_label, cmd) => {
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(makeInput(cmd), context, TOOL_NAME);
    expect(result.kind).toBe('deny');
  });

  // SECURITY: same as xargs — an inner-command allow rule must not be inherited
  // (parallel appends runtime args; watch runs its command via sh -c).
  // セキュリティ: xargs と同様、内側コマンドの allow 規則を引き継いではならない
  // （parallel は実行時に引数を付け足し、watch はコマンドを sh -c 経由で実行する）。
  // 【補足】xargs と違いプレフィックス規則でも透過しない。sh -c 経由だとシェルの構文解釈が入るため、より危険。
  it.each([
    ['parallel', 'parallel echo hi'],
    ['watch', 'watch echo hi'],
  ])('should not let an inner-command allow rule approve %s', (_label, cmd) => {
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo:*)'],
      },
    });

    const result = checkShellPermission(makeInput(cmd), context, TOOL_NAME);
    expect(result.kind).not.toBe('allow');
  });
});

describe('buildDenyAskCandidates — xargs', () => {
  // 【補足】buildDenyAskCandidates() は deny/ask ルールと照合する候補文字列の一覧を作る。
  // 元のコマンドに加えて、ラッパーや環境変数を剥がした形（ここでは xargs を剥がした 'rm file.txt'）を含む。
  it('should expose the inner command as a candidate', () => {
    expect(buildDenyAskCandidates('xargs -n1 rm file.txt')).toEqual(
      expect.arrayContaining(['xargs -n1 rm file.txt', 'rm file.txt']),
    );
  });

  // SECURITY: option values with shell metacharacters are not parsed — the
  // pattern simply fails to match, leaving the command unstripped.
  // セキュリティ: シェルのメタ文字を含むオプション値は解析しない。パターンが一致しないだけで、コマンドは剥がされずに残る。
  it('should not strip when an option value contains metacharacters', () => {
    expect(buildDenyAskCandidates('xargs -d $(x) rm')).not.toContain('rm');
  });

  // SECURITY: [ \t]+ must not match \n, which is a command separator.
  // セキュリティ: [ \t]+ は改行 \n に一致してはならない。改行はコマンドの区切りだから。
  // 【補足】改行をまたいで剥がすと `xargs` と次行の `rm -rf x` を 1 つのコマンドと誤認してしまう。
  it('should not strip across a newline', () => {
    expect(buildDenyAskCandidates('xargs\nrm -rf x')).not.toContain('rm -rf x');
  });
});

// ============================================================================
// Deny/ask > allow priority (exact allow must not bypass prefix/wildcard deny/ask)
// ============================================================================
// deny/ask は allow より優先（完全一致の allow でもプレフィックス/ワイルドカードの deny/ask を回避できない）
// 【補足】「完全一致は具体的だから強い」とはしない。どんな形式でも deny/ask が一致すれば allow より優先する。
// これにより管理者の 'Bash(echo:*)' deny を、ユーザーが 'Bash(echo hello)' の allow で上書きできない。

describe('checkShellPermission — deny/ask > allow priority', () => {
  it('prefix deny should beat exact allow', () => {
    const context = makeContext({
      deny: {
        policySettings: ['Bash(echo:*)'],
      },
      allow: {
        localSettings: ['Bash(echo hello)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo hello'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('prefix ask should beat exact allow when no deny exists', () => {
    const context = makeContext({
      ask: {
        projectSettings: ['Bash(echo:*)'],
      },
      allow: {
        localSettings: ['Bash(echo hello)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo hello'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
  });

  it('exact deny should still beat prefix allow', () => {
    const context = makeContext({
      deny: {
        policySettings: ['Bash(echo hello)'],
      },
      allow: {
        localSettings: ['Bash(echo:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo hello'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('exact allow should still work when no deny/ask covers the command', () => {
    const context = makeContext({
      deny: {
        policySettings: ['Bash(rm:*)'],
      },
      allow: {
        localSettings: ['Bash(echo hello)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo hello'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('allow');
  });
});

// ============================================================================
// Parser cold-start safety fallback
// ============================================================================
// パーサーのコールドスタート時の安全フォールバック
// 【補足】tree-sitter がまだ使えない状態（simulateColdStart = true で再現）では、$() や `` や <() の中身を
// 取り出せないので、内側に deny 対象（rm 等）が隠れていても照合できない。そこで:
//   1. deny/ask ルールが存在し、かつネストした実行がある → attribution.type === 'safetyCheck' の ask を返す
//   2. deny/ask ルールが無い → 回避される制限がそもそも無いので通常の判定でよい
// 'safetyCheck' の ask は「ツールレベルの allow（Bash 全体の許可）」でも上書きされない特別な ask。
// 普通の passthrough を返すと、外側で Bash 全体が allow されていた場合に deny を素通りしてしまう。

describe('checkShellPermission — parser cold-start safety fallback', () => {
  beforeEach(() => {
    simulateColdStart = false;
  });
  // 【補足】モジュールスコープのフラグはテスト間で共有されるため、各テストの前に必ず元に戻す。

  it('should return safetyCheck ask when deny rules exist and parser is cold', () => {
    simulateColdStart = true;
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo $(rm -rf x)'),
      context,
      TOOL_NAME,
    );
    // Cold start: scanner sees $() but can't extract rm. Instead of passthrough
    // (which tool-level allow could consume), returns bypass-immune safetyCheck ask.
    // コールドスタート: スキャナーは $() を見つけるが、中の rm を取り出せない。（ツールレベルの allow に
    // 吸収されうる）passthrough の代わりに、回避されない safetyCheck の ask を返す。
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('safetyCheck');
    }
  });

  it('should not return passthrough when deny rule exists and command has nested execution', () => {
    // Even without cold-start simulation, the real parser may or may not be
    // warm in the test environment. The key invariant: the result must never
    // be passthrough (which tool-level allow could consume to bypass deny).
    // It should be either deny (parser warm) or safetyCheck ask (parser cold).
    // コールドスタートを模擬しなくても、テスト環境で本物のパーサーが準備済みかどうかは不定。
    // 守るべき不変条件: 結果は決して passthrough であってはならない（ツールレベルの allow に吸収され deny を回避されるため）。
    // deny（パーサー準備済み）か safetyCheck の ask（未準備）のどちらかになるべき。
    // 【補足】このファイルでは initializeShellParsers() を呼んでいないので、どちらに転んでもよいように書かれている。
    simulateColdStart = false;
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo $(rm -rf x)'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).not.toBe('allow');
    if (result.kind === 'ask') {
      // Parser cold: the ask must be attributed to the safety check, which is
      // what makes it immune to a tool-level allow.
      // パーサー未準備: ask は安全チェック由来でなければならない。それがツールレベルの allow に対する耐性の根拠になる。
      expect(result.reason.attribution.type).toBe('safetyCheck');
    }
  });

  it('should return passthrough (not safetyCheck) when no deny/ask rules exist', () => {
    simulateColdStart = true;
    const context = makeContext({});

    const result = checkShellPermission(
      makeInput('echo $(date)'),
      context,
      TOOL_NAME,
    );
    // No deny/ask rules → nothing to bypass, plain passthrough is safe.
    // deny/ask ルールが無い → 回避される制限が無いので、通常の passthrough で安全。
    // 【注意: 実装との差異】テスト名・コメントは passthrough と言っているが、期待値は 'ask'（ルール無しの既定の確認）。
    // 要点は「safetyCheck 由来ではない普通の結果になる」ことで、kind の値そのものではない。
    expect(result.kind).toBe('ask');
  });

  it('should return safetyCheck ask for backtick substitution during cold start', () => {
    simulateColdStart = true;
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo `rm -rf x`'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('safetyCheck');
    }
  });

  it('should return safetyCheck ask for process substitution during cold start', () => {
    simulateColdStart = true;
    const context = makeContext({
      ask: {
        projectSettings: ['Bash(rm:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('cat <(rm -rf x)'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('safetyCheck');
    }
  });

  it('should not trigger safetyCheck for simple compound commands (no nesting)', () => {
    simulateColdStart = true;
    const context = makeContext({
      deny: {
        localSettings: ['Bash(rm:*)'],
      },
    });

    // Top-level && is split by scanner — no nested execution boundary.
    // rm should be denied normally via per-segment deny.
    // 最上位の && はスキャナーが分割できる — ネストした実行の境界は無い。
    // rm はセグメント単位の deny によって通常どおり拒否されるべき。
    const result = checkShellPermission(
      makeInput('echo ok && rm -rf x'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  it('should return safetyCheck ask even when exact allow exists during cold start', () => {
    simulateColdStart = true;
    const context = makeContext({
      deny: {
        localSettings: ['Bash(curl:*)'],
      },
      allow: {
        localSettings: ['Bash(echo $(curl http://evil.example))'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo $(curl http://evil.example)'),
      context,
      TOOL_NAME,
    );
    // Cold start: exact allow must not bypass the safety fallback when
    // deny/ask rules exist and parser can't verify nested commands.
    // コールドスタート: deny/ask ルールがありパーサーがネストしたコマンドを検証できないときは、
    // 完全一致の allow でも安全フォールバックを回避してはならない。
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('safetyCheck');
    }
  });

  it('exact allow should still work when no deny/ask rules exist during cold start', () => {
    simulateColdStart = true;
    const context = makeContext({
      allow: {
        localSettings: ['Bash(echo $(date))'],
      },
    });

    const result = checkShellPermission(
      makeInput('echo $(date)'),
      context,
      TOOL_NAME,
    );
    // No deny/ask rules → nothing to bypass, exact allow is safe.
    // deny/ask ルールが無い → 回避される制限が無いので、完全一致の allow で安全。
    expect(result.kind).toBe('allow');
  });

  it('should return safetyCheck ask for bare subshell during cold start', () => {
    simulateColdStart = true;
    const context = makeContext({
      deny: {
        localSettings: ['Bash(curl:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('(curl http://evil.example)'),
      context,
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution.type).toBe('safetyCheck');
    }
  });

  it('should block broad allow for bare subshell', () => {
    // Even without cold-start, a bare subshell should block broad allow.
    // コールドスタートでなくても、裸のサブシェル ( ... ) は広い allow を無効にすべき。
    simulateColdStart = false;
    const context = makeContext({
      allow: {
        localSettings: ['Bash(curl:*)'],
      },
    });

    const result = checkShellPermission(
      makeInput('(curl http://evil.example)'),
      context,
      TOOL_NAME,
    );
    // blocksBroadAllow prevents prefix allow from matching subshells.
    // blocksBroadAllow により、プレフィックスの allow はサブシェルに一致しない。
    expect(result.kind).not.toBe('allow');
  });

  // --------------------------------------------------------------------------
  // Read-only auto-allow integration tests
  // 読み取り専用コマンドの自動許可（結合テスト）
  // 【補足】ルールが無くても、確実に読み取り専用と判定できるコマンド（ls, cat, git status/log, df -h 等）は
  // 確認なしで実行させる（毎回確認ダイアログが出ると AI エージェントの作業が進まないため）。判定本体は
  // shellReadOnlyValidation.ts の checkReadOnlyShellCommand()、読むパスの範囲チェックは shellPathConstraints.ts。
  // 自動許可の条件:
  //   1. deny/ask ルールに一致しない（一致すればそちらが優先）
  //   2. コマンドが読み取り専用（書き込み・リダイレクト・危険な引数が無い）
  //   3. 読むパスがワークスペース（permissionCwd）内で、Read の deny/ask ルールにも触れない
  // 条件を満たさない場合は ask になり、「このコマンドを許可」「このディレクトリの読み取りを許可」等の提案が付く。
  // --------------------------------------------------------------------------

  describe('read-only command auto-allow', () => {
    it('should auto-allow read-only commands with no rules', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInput('ls -la'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
      expect(result.extra?.decisionPoint).toContain('allow');
    });

    it('should auto-allow git status with no rules', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInput('git status --short'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should auto-allow git log with no rules', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInput('git log --oneline -n 5'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    // 【補足】ユーザーから実際に報告された（feedback）コマンドの再現。2>/dev/null・;・echo を含む複合コマンドでも
    // 全部読み取り専用なので自動許可されるべき、という回帰テスト。
    it('should auto-allow the original feedback command with cwd', () => {
      const result = checkShellPermission(
        makeInputWithCwds(
          'git log --oneline -5 2>/dev/null; echo "---"; git branch --show-current 2>/dev/null',
        ),
        makeContext(),
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should auto-allow pathless read-only builtins with cwd', () => {
      const context = makeContext();
      for (const command of [
        'echo "qwen-echo-safe-91c4"',
        'printf "%s\\n" qwen-printf-safe-7b3a',
      ]) {
        const result = checkShellPermission(
          makeInputWithCwds(command),
          context,
          TOOL_NAME,
        );
        expect(result.kind).toBe('allow');
      }
    });

    it('should auto-allow low-risk system query commands', () => {
      const context = makeContext();
      for (const command of [
        'git ls-remote --sort version:refname origin',
        'df -h',
        'free --mega',
        'tput cols',
        'man -w ls',
        'info --where coreutils',
        'help cd',
        'groups alice',
        'arch',
        'locale -a',
        'tty -s',
      ]) {
        const result = checkShellPermission(
          makeInput(command),
          context,
          TOOL_NAME,
        );
        expect(result.kind).toBe('allow');
      }
    });

    // 【補足】上のテストで許可したコマンドでも、引数によっては不可になる境界ケース。
    // 例: `df /etc` はパス引数あり、`free -s 1` は繰り返し実行、`tput init` は端末状態の変更、
    // `man ls` はページャーを起動、`help ../../x` はパスらしき引数、`arch -x86_64 uname` は別コマンドを起動する。
    it('should not auto-allow rejected low-risk command edges', () => {
      const context = makeContext();
      for (const command of [
        'df /etc',
        'free -s 1',
        'tput init',
        'man ls',
        'info ls',
        'help ../../x',
        'groups ../../root',
        'arch -x86_64 uname',
        'locale /etc/passwd',
        'tty /dev/ttys001',
      ]) {
        const result = checkShellPermission(
          makeInput(command),
          context,
          TOOL_NAME,
        );
        expect(result.kind).not.toBe('allow');
      }
    });

    it('should deny read-only commands when deny rule exists', () => {
      const context = makeContext({
        deny: {
          localSettings: ['Bash(ls:*)'],
        },
      });
      const result = checkShellPermission(
        makeInput('ls -la'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
    });

    it('should ask for read-only commands when ask rule exists', () => {
      const context = makeContext({
        ask: {
          localSettings: ['Bash(git log:*)'],
        },
      });
      const result = checkShellPermission(
        makeInput('git log --oneline -n 5'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });

    it('should NOT auto-allow dangerous commands', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInput('rm -rf /tmp'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    it('should NOT auto-allow unknown commands', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInput('npm install foo'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
    });

    it('should auto-allow piped read-only commands', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInput('cat package.json | wc -l'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    it('should auto-allow read-only commands with safe stderr fd duplication', () => {
      const context = makeContext();
      for (const command of ['git status 2>&1', 'ls -la 2>&1']) {
        const result = checkShellPermission(
          makeInputWithCwds(command),
          context,
          TOOL_NAME,
        );
        expect(result.kind).toBe('allow');
      }
    });

    // 【補足】2>&1 は解析前に取り除かれるが、取り除いた後もパス制約（/etc/passwd はワークスペース外）は効くことを確認する。
    it('should still apply path constraints after stripping safe stderr fd duplication', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('cat /etc/passwd 2>&1'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    // 【補足】ワークスペース外を読む場合の ask には 2 種類の提案が付く:
    //   - localSettings に Bash 完全一致ルール 'ls /etc' を追加
    //   - session（今回限り）に Read ルール '//etc/**' を追加（先頭 // は絶対パスを表すルール記法。macOS では /private/etc になりうる）
    // it.skipIf は条件が真ならテストをスキップする（Windows ではパス表記が違うため）。
    it.skipIf(process.platform === 'win32')(
      'should include Bash and Read suggestions for read-only paths outside workspace',
      () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('ls /etc'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.blockedPath).toBe('/etc');
        expect(result.reason.attribution.type).toBe('other');
        expect(result.suggestions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'addRules',
              behavior: 'allow',
              destination: 'localSettings',
              rules: [{ toolName: 'Bash', ruleContent: 'ls /etc' }],
            }),
            expect.objectContaining({
              type: 'addRules',
              behavior: 'allow',
              destination: 'session',
              rules: [
                {
                  toolName: 'Read',
                  ruleContent: expect.stringMatching(
                    /^\/\/(?:private\/)?etc\/\*\*$/,
                  ),
                },
              ],
            }),
          ]),
        );
      }
    });

    it('should NOT auto-allow commands with output redirection', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInput('ls > out.txt'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    // 【補足】ワークスペース外への出力リダイレクトでは、Bash ワイルドカードルール 'echo hello *' と、
    // 書き込み先ディレクトリをセッションの追加ディレクトリにする提案（addDirectories）が付く。
    // モード切替（setMode）の提案は出さないことも確認している。
    it('should include Bash and directory suggestions for output redirection outside workspace', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('echo hello > /tmp/test-output.txt'),
        context,
        TOOL_NAME,
      );

      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.blockedPath).toBe('/tmp/test-output.txt');
        expect(result.suggestions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'addRules',
              behavior: 'allow',
              destination: 'localSettings',
              rules: [{ toolName: 'Bash', ruleContent: 'echo hello *' }],
            }),
            expect.objectContaining({
              type: 'addDirectories',
              destination: 'session',
              // macOS 的 /tmp 还会附带符号链接解析后的 /private/tmp。
              // macOS では /tmp に加えて、シンボリックリンクを解決した /private/tmp も含まれる。
              directories: expect.arrayContaining(['/tmp']),
            }),
          ]),
        );
        expect(result.suggestions).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'setMode' }),
          ]),
        );
      }
    });

    // 【補足】以下 4 件は「ファイル名を読むオプション」（-f パターンファイル、--files、--files0-from）があっても
    // 読む対象の判定が漏れず、ワークスペース外なら自動許可しないことを確認する。
    it('should not auto-allow grep -f when target path is outside workspace', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('grep -f patterns.txt /etc/passwd'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    it('should not auto-allow git grep --no-index -f outside workspace', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('git grep --no-index -f patterns.txt /etc/passwd'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    it('should not auto-allow rg --files outside workspace', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('rg --files /etc'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    it('should not auto-allow wc --files0-from outside workspace', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('wc --files0-from=/etc/shadow'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    // 【補足】相対パスは実行ディレクトリ（executionCwd）基準で解決し、許可範囲は permissionCwd 基準で判定する。
    // 例: cwd=/etc で `cat passwd` → /etc/passwd を読む → /project の外なので自動許可しない。
    it('should resolve relative paths against execution cwd but check permission cwd', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds('cat passwd', '/etc', '/project'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).not.toBe('allow');
    });

    it('should allow relative paths in execution cwd when still inside permission cwd', () => {
      const context = makeContext();
      const result = checkShellPermission(
        makeInputWithCwds(
          'cat package.json',
          '/project/packages/core',
          '/project',
        ),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('allow');
    });

    // 【補足】Read ツール用のルール（'Read(/secrets/**)'）は、シェル経由の読み取り（cat）にも適用される。
    // ルール由来の判定なので attribution.type は 'rule' のまま保たれることを確認する。
    it('should preserve Read ask rule decisions from path constraints', () => {
      const context = makeContext({
        ask: {
          projectSettings: ['Read(/secrets/**)'],
        },
      });
      const result = checkShellPermission(
        makeInputWithCwds('cat secrets/key'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.attribution.type).toBe('rule');
      }
    });

    it('should preserve Read deny rule decisions from path constraints', () => {
      const context = makeContext({
        deny: {
          projectSettings: ['Read(/secrets/**)'],
        },
      });
      const result = checkShellPermission(
        makeInputWithCwds('cat secrets/key'),
        context,
        TOOL_NAME,
      );
      expect(result.kind).toBe('deny');
      expect(result.extra?.denialReason?.attribution.type).toBe('rule');
    });
  });
});

// ============================================================================
// Command string carrying a network location
// ============================================================================
// ネットワーク上の場所を含むコマンド文字列
// 【補足】Windows では \\server\share のような UNC パスにアクセスするだけで、SMB 接続や NTLM 認証情報の送信など
// ネットワーク通信が発生しうる。そのため Windows 上ではコマンド中に UNC パスらしき語があれば
// decisionPoint 'shell.network_path.ask' で確認を求める（shellPermissions.ts の isNetworkPathEnforced() 部分）。

describe('checkShellPermission — command string with a UNC path', () => {
  const isNetworkPathAsk = (result: ToolPermissionResult): boolean =>
    result.kind === 'ask' &&
    result.reason?.decisionPoint === 'shell.network_path.ask';

  // 【補足】process.platform を 'win32' に見せかける。Object.create(process, ...) で本物の process を
  // プロトタイプにした偽オブジェクトを作り、platform だけ上書きする。afterEach で元に戻す。
  beforeEach(() => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { get: () => 'win32' } }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】UNC と判定して ask になるべき例。Bazel のターゲット指定 //foo/bar:target も //host/share と同形なので、
  // 安全側に倒して確認対象になる。
  it.each([
    ['backslash UNC', '\\\\server\\\\share\\\\file.txt'],
    ['slash UNC', '//srv/share/file.txt'],
    ['WebDAV port form', 'dir \\\\host@SSL@443\\\\DavWWWRoot\\\\x'],
    ['mid-string token', 'echo before \\\\srv\\\\share after'],
    ['Bazel-style slash token', 'bazel build //foo/bar:target'],
    [
      'Bazel-style slash token in a nested command',
      'docker exec container zsh -c "bazel build //foo/bar:target"',
    ],
  ])('asks for %s', (_label, cmd) => {
    const result = checkShellPermission(makeInput(cmd), makeContext(), TOOL_NAME);
    expect(isNetworkPathAsk(result)).toBe(true);
    expect(result.kind === 'ask' ? result.reason?.attribution.type : undefined).toBe(
      'other',
    );
  });

  // 【補足】誤検知してはいけない例: 通常の URL、WSL のローカルマウント（\\wsl$）、拡張長パスのローカルドライブ（\\?\C:）。
  it.each([
    ['plain url', 'curl https://example.com/x'],
    ['local wsl mount', 'cat \\\\wsl$\\\\Ubuntu\\\\home\\\\me\\\\f'],
    ['extended local drive', 'type \\\\?\\\\C:\\\\project\\\\f'],
  ])('does not flag %s', (_label, cmd) => {
    const result = checkShellPermission(makeInput(cmd), makeContext(), TOOL_NAME);
    expect(isNetworkPathAsk(result)).toBe(false);
  });

  // 【補足】ヒアドキュメント内のソースコードや、代入値・sed 式の一部に埋め込まれた // は独立したパストークンではないので UNC とみなさない。
  it.each([
    [
      'source text in a heredoc',
      `cat >> /app/main_test.go <<'GOEOF'
func TestFlags(t *testing.T) {
  value := "prefix // boundedSerialFlags"
}
GOEOF`,
    ],
    [
      'slash-like text embedded in an assignment',
      `node -e 'const value="prefix=//not-a-path"'`,
    ],
    [
      'slash-like text embedded in a sed expression',
      `sed -n 's=//literal=replacement=p' /app/setup.cfg`,
    ],
  ])('does not treat %s as a UNC path', (_label, command) => {
    const result = checkShellPermission(
      makeInput(command),
      makeContext(),
      TOOL_NAME,
    );
    expect(isNetworkPathAsk(result)).toBe(false);
  });

  // 【補足】UNC の ask は「回避可能」（bypassImmune でない）な ask。同じコマンドに `rm -rf ~` のような致命的削除が
  // 含まれていたら、そちらの回避不能な ask を先に返さないと、全自動モード（Yolo）で両方とも通ってしまう。
  it('lets a catastrophic removal answer before the UNC ask', () => {
    const result = checkShellPermission(
      makeInput(String.raw`rm -rf ~ \\server\share`),
      makeContext(),
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    expect(isNetworkPathAsk(result)).toBe(false);
    const attribution = result.kind === 'ask' ? result.reason.attribution : undefined;
    expect(attribution?.type === 'safetyCheck' && attribution.bypassImmune).toBe(true);
  });
});

// ============================================================================
// Catastrophic removal (bypass-immune tier)
// ============================================================================
// 致命的な削除（回避不能な層）
// 【補足】`rm -rf ~`、`rm -rf /`、`rm -rf .`（ワークスペース丸ごと）、`rm -rf $UNSET/*`（未定義変数で / 配下になる）は、
// allow ルール（'Bash(rm:*)' や Bash 全体の許可）があっても必ず確認を求める。
// attribution は { type: 'safetyCheck', safetyCheckKind: 'dangerousRemoval', bypassImmune: true } で、
// 提案（suggestions）も空 = 「今後は許可」の選択肢を出さない。ただし deny ルールは引き続き勝つ。
// 判定本体は dangerousRemoval.ts の checkDangerousRemoval()。

describe('catastrophic removal', () => {
  const CATASTROPHIC = ['rm -rf ~', 'rm -rf /', 'rm -rf .', 'rm -rf $UNSET/*'];

  it.each(CATASTROPHIC)(
    'objects to %s ahead of every ask and allow rule',
    (command) => {
      for (const context of [
        makeContext({ allow: { userSettings: ['Bash(rm:*)'] } }),
        makeContext({ allow: { userSettings: ['Bash'] } }),
        makeContext({ ask: { userSettings: ['Bash(rm:*)'] } }),
        makeContext({ ask: { userSettings: ['Bash'] } }),
      ]) {
        const result = checkShellPermission(
          makeInputWithCwds(command),
          context,
          TOOL_NAME,
        );
        expect(result.kind).toBe('ask');
        if (result.kind === 'ask') {
          expect(result.reason.decisionPoint).toBe('shell.dangerous_removal.ask');
          expect(result.reason.attribution).toMatchObject({
            type: 'safetyCheck',
            safetyCheckKind: 'dangerousRemoval',
            bypassImmune: true,
          });
          expect(result.suggestions).toEqual([]);
          expect(result.extra?.fillableByAllow).toBeUndefined();
        }
      }
    },
  );

  it('still lets a deny rule win', () => {
    const result = checkShellPermission(
      makeInputWithCwds('rm -rf ~'),
      makeContext({ deny: { userSettings: ['Bash(rm:*)'] } }),
      TOOL_NAME,
    );
    expect(result.kind).toBe('deny');
  });

  // 【補足】node_modules のような普通の削除は致命的削除の層ではなく、通常の危険コマンド判定（-rf フラグ等で判定）に任せる。
  // こちらの ask は bypassImmune を持たない（設定次第で自動承認されうる）。
  it('leaves an ordinary rm -rf to the flag-based guard', () => {
    const result = checkShellPermission(
      makeInputWithCwds('rm -rf node_modules'),
      makeContext({ allow: { userSettings: ['Bash(rm:*)'] } }),
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('shell.dangerous_command.ask');
      expect(result.reason.attribution).toMatchObject({
        type: 'safetyCheck',
        safetyCheckKind: 'dangerousCommand',
      });
      expect(result.reason.attribution).not.toHaveProperty('bypassImmune');
    }
  });

  it('judges relative targets against the execution cwd and containment against the boundary', () => {
    // dir_path: .. — the removal runs in the parent of the boundary.
    // dir_path: .. — 削除は境界（許可範囲）の親ディレクトリで実行される。
    // 【補足】permissionCwd=/project/sub、executionCwd=/project なので `rm -rf .` は境界を丸ごと含む /project を消すことになる。
    const result = checkShellPermission(
      makeInputWithCwds('rm -rf .', '/project', '/project/sub'),
      makeContext(),
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('shell.dangerous_removal.ask');
    }
  });

  // 【補足】additionalDirectories に登録したディレクトリ自体を丸ごと消すのも致命的削除として扱う。
  it('covers additional working directories', () => {
    const result = checkShellPermission(
      makeInputWithCwds('rm -rf /other/lib'),
      makeContext({ additionalDirectories: ['/other/lib'] }),
      TOOL_NAME,
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('shell.dangerous_removal.ask');
    }
  });

  // 【補足】パーサー未準備でも、$() の中の `rm -rf /` を致命的削除として検出できること。try/finally でフラグを必ず戻す。
  it('holds on a parser cold start', () => {
    simulateColdStart = true;
    try {
      const result = checkShellPermission(
        makeInputWithCwds('echo "$(rm -rf /)"'),
        makeContext({ allow: { userSettings: ['Bash'] } }),
        TOOL_NAME,
      );
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.decisionPoint).toBe('shell.dangerous_removal.ask');
      }
    } finally {
      simulateColdStart = false;
    }
  });
});
