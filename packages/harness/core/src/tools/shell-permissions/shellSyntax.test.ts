/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { initializeShellParsers } from '../../utils/shell-utils.js';
import { analyzeShellCommand } from './shellCommandAnalysis.js';
import { checkShellPermission } from './shellPermissions.js';
import { checkDangerousRemoval } from './dangerousRemoval.js';
import { readShellSyntax, removeShellContinuations } from './shellSyntax.js';
import { countSubstitutions } from './shellExecutionAnalysis.js';

// 【補足】このファイルの役割: shellSyntax.ts（シェル構文の読み取り）と、それを使う権限判定の結合テスト。
// AI が実行しようとする Bash コマンドには「実際に実行されるコマンド」と「ただのデータ」が混在する。
//   - データの例: `printf '%s' 'rm -rf /'` の引用文字列、`cat <<'EOF' ... EOF` のヒアドキュメント本文、`# ...` のコメント
//   - 実行される例: `$(rm -rf /)`（コマンド置換）、`bash <<'EOF' ... EOF`（シェルにヒアドキュメントを流し込む）
// readShellSyntax() は tree-sitter の構文木でこの 2 つを区別し、権限判定（checkShellPermission）は
// 「実行されるもの」だけに deny ルールを当てる。区別できないと、
//   (a) ただの文字列に "rm" が含まれるだけで deny される（誤検知・使い勝手の悪化）、または
//   (b) データに見せかけた実行を見逃す（安全性の欠如）
// のどちらかが起きるため、その両方向をここで固定している。
// 呼び出し元: shellCommandAnalysis.ts の analyzeShellCommand() → shellPermissions.ts の checkShellPermission()
// （最終的には tool-checkers/checkers/bash-checker.ts から呼ばれる）。

// 【補足】tree-sitter（構文解析ライブラリ）の Bash パーサーは WASM を非同期ロードするため、全テストの前に 1 回初期化する。
beforeAll(initializeShellParsers);
// 【補足】ルールが空の権限コンテキスト。テストごとに deny / allow だけを差し替えて使う。
const context = {
  rules: { allow: {}, deny: {}, ask: {} },
  additionalDirectories: [],
};
// 【補足】指定した deny ルール（例: 'Bash(rm:*)' = rm で始まるコマンドを拒否）だけを設定して
// checkShellPermission() を呼ぶヘルパー。戻り値の kind は 'allow' | 'ask'（ユーザーに確認）| 'deny' 等。
// オブジェクトのスプレッド構文 `...context` は Java でいう「コピーして一部だけ上書き」に相当する。
function permission(command: string, deny: string[] = []) {
  return checkShellPermission(
    { command, cwd: '/project' },
    {
      ...context,
      rules: { ...context.rules, deny: { localSettings: deny } },
    },
    'Bash',
  );
}

describe('literal data and executable shell syntax', () => {
  // 【補足】bash にヒアドキュメントを流し込むと、本文はデータではなく「実行されるスクリプト」になる。
  // `bash.exe` / 大文字 `BASH` / フルパス / バックスラッシュ付きなど表記揺れがあっても
  // シェルとして正規化して本文を再帰的に検査し、本文中の `rm -rf /` に deny ルールを適用することを確認する。
  // it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。%s に値が入る。
  it.each(['bash.exe', 'BASH', '"/usr/bin/BASH.EXE"', '\\bash.exe'])(
    'recursively checks quoted shell input for %s',
    (consumer) => {
      const command = `${consumer} <<'EOF'\nrm -rf /\nEOF`;
      expect(permission(command, ['Bash(rm:*)']).kind).toBe('deny');
    },
  );

  // 【補足】コマンド置換（`...` や $(...)）の数を数えるテスト。実行されるものだけを数える。
  //   1. 引用符付きヒアドキュメント <<'EOF' の本文は展開されない → 0 個
  //   2. 引用符なし <<EOF の本文は展開される → `printf x`、$(printf ...)、内側の $(date) で 3 個
  //   3. コメントと単一引用符の中は実行されない → 0 個
  //   4. $((1 + 2)) は算術展開でありコマンド置換ではない → $(date) の 1 個だけ
  // 【補足】この数は shellExecutionAnalysis.ts の上限（MAX_SUBSTITUTIONS）判定に使われる「解析予算」の入力。
  // データ部分まで数えると、無害な長文データで上限を超えて不必要に確認ダイアログが出てしまう。
  it.each([
    ["cat <<'EOF'\n`rm` $(rm -rf /)\nEOF", 0],
    ['cat <<EOF\n`printf x` $(printf "%s" "$(date)")\nEOF', 3],
    ['# $(rm -rf /)\nprintf "%s" \'`rm`\'', 0],
    ['printf "%s" "$((1 + 2))" "$(date)"', 1],
  ])('counts only executable command substitutions: %s', (command, count) => {
    const syntax = readShellSyntax(command);
    expect(syntax).not.toBeNull();
    // 【補足】`syntax!` の `!` は非 null アサーション（TypeScript の「ここは null でない」という宣言。実行時チェックはない）。
    expect(countSubstitutions(syntax!.substitutionSource)).toBe(count);
  });

  // 【補足】ヒアドキュメントを bash にパイプする場合でも、パイプラインの各コマンド（cat と bash）が
  // allow ルールに一致していれば allow になることを確認する（ルール側の意図を尊重する）。
  it('honors command rules for a pipeline consuming heredoc input', () => {
    const result = checkShellPermission(
      { command: "cat <<'EOF' | bash\nprintf hello\nEOF", cwd: '/project' },
      {
        ...context,
        rules: {
          ...context.rules,
          allow: { localSettings: ['Bash(cat:*)', 'Bash(bash:*)'] },
        },
      },
      'Bash',
    );
    expect(result.kind).toBe('allow');
  });
  // 【補足】引用文字列・コメント・引用符付きヒアドキュメントの中に危険なコマンド文字列があっても、
  // それは「データ」なので deny ルール（rm / git reset）に一致させず allow とする。
  // 改行を含む文字列でも、改行で区切って別コマンドとして扱ってしまわないことも確認している。
  it.each([
    "printf '%s\\n' 'git reset --hard'",
    "printf '%s\\n' 'git\nreset\n--hard'",
    "printf '%s\\n' 'hello\nrm -rf /tmp/example\nworld'",
    "printf '%s\\n' 'DROP TABLE examples'",
    "printf '%s\\n' 'node -e'",
    '# git reset --hard\npwd',
    "cat <<'EOF'\nrm -rf /\nEOF",
    "cat <<'EOF'\n$(rm -rf /)\nEOF",
    "cat <<'EOF'\nhello\nEOF",
  ])(
    'allows literal data without matching command deny rules: %s',
    (command) => {
      expect(
        permission(command, ['Bash(rm:*)', 'Bash(git reset:*)']).kind,
      ).toBe('allow');
    },
  );

  // 【補足】上とは逆に、二重引用符内のコマンド置換・引用符なしヒアドキュメント内の $(...)・bash への流し込みは
  // 実際に実行されるため deny ルールが効き続けることを確認する（すり抜け防止）。
  it.each([
    'echo "$(rm -rf /)"',
    'cat <<EOF\n$(rm -rf /)\nEOF',
    "bash <<'EOF'\nrm -rf /\nEOF",
  ])('keeps deny rules for executable nested commands: %s', (command) => {
    expect(permission(command, ['Bash(rm:*)']).kind).toBe('deny');
  });

  // 【補足】行継続（行末の `\` + 改行）や空文字列引数 '' があるとき、引数の切り出しを誤って
  // 「ディレクトリ削除」の対象を捏造しないことを確認する。
  // checkDangerousRemoval()（dangerousRemoval.ts）は「/ や $HOME の丸ごと削除」のような致命的な削除だけを検出し、
  // ここでは null（該当なし）であるべき。一方で rm 自体は危険コマンドなので、全体としては
  // 'shell.dangerous_command.ask'（危険コマンドとしてユーザーに確認）になる。
  it.each([
    'rm -f /tmp/a \\\n /tmp/b',
    'cd /tmp && rm -rf a \\\n b r3_50_*.cnf',
    "rm -f '' /tmp/a",
  ])('does not invent a directory deletion target: %s', (command) => {
    expect(
      checkDangerousRemoval(command, analyzeShellCommand(command), {
        executionCwd: '/project',
        permissionCwd: '/project',
        additionalDirectories: [],
      }),
    ).toBeNull();
    const result = permission(command);
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask')
      expect(result.reason.decisionPoint).toBe('shell.dangerous_command.ask');
  });

  // 【補足】removeShellContinuations() は単一引用符の外にある「\ + 改行」だけを削除する。
  // 単一引用符内のバックスラッシュは Bash ではただの文字なので残し、'' も消さない。
  it('preserves single-quoted newlines and explicit empty arguments', () => {
    expect(removeShellContinuations("printf '%s' 'a\\\nb' '' \\\n c")).toBe(
      "printf '%s' 'a\\\nb' ''  c",
    );
  });

  // 【補足】"$(...)" の内側は新しい引用文脈になる。外側の二重引用符に引きずられず、
  // 内側の単一引用符の中身を保持することを確認する（解析用 source が元のコマンドと一致する）。
  it('preserves single-quoted continuations inside a double-quoted command substitution', () => {
    const command = 'printf "%s" "$(printf \'%s\' \'a\\\nb\')"';
    expect(readShellSyntax(command)?.source).toBe(command);
  });

  // 【補足】ヒアドキュメント本文をデータとして除去しても、同じ行のファイル書き込み（> /tmp/output）は
  // 消さずに検出し、読み取り専用扱いの自動許可（allow）にしないことを確認する。
  it('does not hide output redirections after a heredoc', () => {
    const command = "cat <<'EOF' > /tmp/output\nhello\nEOF";
    expect(permission(command).kind).toBe('ask');
  });

  // 【補足】無害なヒアドキュメント + 読み取り専用コマンドのパイプラインは自動許可される。
  // 3 つ目は本文中の `> /tmp/data-only` がリダイレクトではなくデータであることを確認している。
  it.each([
    "cat <<'EOF' | head\nhello\nEOF",
    'cat <<EOF\nhello\nEOF',
    "cat <<'EOF'\n> /tmp/data-only\nEOF",
  ])('recognizes inert heredoc data and read-only pipelines: %s', (command) => {
    expect(permission(command).kind).toBe('allow');
  });

  // 【補足】ヒアドキュメントが 2 つ重なるなど対応外の構文は、行ごとの独立コマンドとして誤解析しない
  // （誤解析すると本文の `rm -rf /` に deny が当たる等の不正確な判定になる）。
  // 代わりに「どのルールにも一致しない」= 'shell.no_match.ask' としてユーザー確認に回す安全側の扱いになる。
  it('does not analyze an unsupported heredoc as a sequence of independent commands', () => {
    const result = permission("cat <<'A' <<'B'\nrm -rf /\nA\nhello\nB", [
      'Bash(rm:*)',
    ]);
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask')
      expect(result.reason.decisionPoint).toBe('shell.no_match.ask');
  });

  // 【補足】python3 のようにヒアドキュメントを「プログラムとして実行する」コマンドは、
  // 本文がデータか実行コードか判別できないので、自動許可せず確認（ask）に回す。
  it('keeps unrecognized redirected program input subject to review', () => {
    const result = permission("python3 <<'EOF'\nprint('hello')\nEOF");
    expect(result.kind).toBe('ask');
  });
});
