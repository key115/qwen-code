/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared shell string scanning helpers.
 *
 * Kept independent from command validation modules so low-level quote and
 * expansion checks do not create circular imports between validators.
 *
 * 日本語
 * シェルコマンド文字列を走査するための共通ヘルパー群。
 * 引用符（quote）や変数展開（expansion）を調べる低レベルな処理を、コマンド検証モジュールから
 * 切り離して置くことで、バリデーター同士の循環 import（circular import）を防いでいる。
 */

// 【補足】このファイルの役割:
// シェルの権限判定（shell-permissions）で使う「最下層」の部品をまとめたファイル。
// - SHELL_INTERPRETERS / SHELL_WRAPPERS / SHELL_STDIN_FORWARDERS: コマンド名の分類表。
//   shellSyntax.ts（ヒアドキュメントの消費者判定）や shellExecutionAnalysis.ts（入れ子実行の追跡）が参照する。
// - normalizeShellCommandName(): `/usr/bin/BASH.exe` → `bash` のようにコマンド名を正規化する。
// - walkUnquoted(): 引用符の外側の文字だけを訪問する走査器。shellReadOnlyValidation.ts が使う。
// - containsUnquotedExpansion(): `$VAR` やグロブ（glob）を含むかの判定。shellCommandValidation.ts が使う。
// 他のどのバリデーターにも依存しない（import が無い）ことが重要で、これにより循環参照を避けている。

// 【補足】シェルインタープリター（別のシェルを起動するコマンド）の一覧。
// `bash -c '...'` や `cat x | sh` のように、引数や標準入力を「スクリプトとして実行」できるため、
// 権限判定では中身を再帰的に調べるか、安全側（要承認）に倒す必要がある。
// ReadonlySet<string> は Java の Collections.unmodifiableSet 相当の「読み取り専用」型（型レベルのみの制約）。

export const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'ash',
  'mksh',
  'csh',
  'tcsh',
]);

/** Wrappers whose argv determines the program or script that actually runs. */
// argv（引数列）によって実際に実行されるプログラムやスクリプトが決まるラッパーコマンド。
// 【補足】例: `sudo rm -rf /` の本体は `rm`、`xargs sh -c ...` の本体は `sh`。
// 権限判定ではラッパー自体ではなく、引数に現れる「本当に実行されるコマンド」を見る必要がある。
export const SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  'sudo',
  'doas',
  'pkexec',
  'runuser',
  'exec',
  'command',
  'env',
  'nice',
  'nohup',
  'timeout',
  'stdbuf',
  'setsid',
  'ionice',
  'busybox',
  'time',
  'eval',
  'xargs',
  'parallel',
  'watch',
]);

/** May hand stdin to another execution environment; their argv is not a transparent wrapper. */
// 標準入力（stdin）を別の実行環境に渡しうるコマンド。argv をそのまま「中身のコマンド」とみなせる単純なラッパーではない。
// 【補足】例: `ssh host <<'EOF' ... EOF` はヒアドキュメントの中身がリモートのシェルで実行される。
// shellSyntax.ts の isStaticDataConsumer() で「入力を単なるデータとして読むだけ」と言えないコマンドとして扱われる。
export const SHELL_STDIN_FORWARDERS: ReadonlySet<string> = new Set([
  'su',
  'ssh',
  'nsenter',
  'chroot',
  'docker',
  'podman',
  'kubectl',
  'wsl',
  'rsh',
  'mosh',
  'nerdctl',
  'lxc',
  'incus',
  'powershell',
  'pwsh',
  'cmd',
]);

/** Safety classification only; authorization rules keep the original executable identity. */
// 安全性の分類にだけ使う正規化。許可ルール（authorization rules）とのマッチングでは元の実行ファイル名をそのまま使う。
// 【補足】処理内容（上から順に）:
//   1. 先頭のバックスラッシュを除去（`\rm` はエイリアス回避の書き方で、実体は `rm`）
//   2. パス部分を除去（`/usr/bin/rm` → `rm`、Windows の `C:\bin\rm` も同様）
//   3. 拡張子 `.exe` を除去（大文字小文字を区別しない）
//   4. 小文字化
// ここで正規化した名前を許可ルールに使わないのは、`/tmp/evil/rm` を `rm` の許可で通してしまわないため。
export function normalizeShellCommandName(token: string): string {
  return token
    .replace(/^\\/, '')
    .replace(/^[^\s=]*[\\/]/, '')
    .replace(/\.exe$/iu, '')
    .toLowerCase();
}

/**
 * Walks a command string character-by-character, tracking quote state, and
 * invokes the visitor for each unquoted character. The visitor receives the
 * character, its index, and whether we're inside double quotes.
 *
 * Return `true` from the visitor to short-circuit and report "found".
 *
 * 日本語
 * コマンド文字列を 1 文字ずつ走査し、引用符の状態を追跡しながら、引用符の外にある各文字について
 * visitor（コールバック）を呼び出す。visitor には文字・その位置・ダブルクォート内かどうかが渡される。
 *
 * visitor が `true` を返すと走査を打ち切り（short-circuit）、「見つかった」として true を返す。
 *
 * 【補足】
 * - シングルクォート内（'...'）の文字は visitor に渡さない（シェルでは一切展開されないため）。
 * - ダブルクォート内（"..."）の文字は渡すが inDoubleQuote=true とする（`$` は展開されるがグロブは効かない、
 *   という違いを呼び出し側が判定できるようにするため）。
 * - バックスラッシュ（シングルクォート外）は次の 1 文字をエスケープするので、その文字ごと読み飛ばす。
 * - 引用符文字そのものは visitor に渡さない。
 * - visitor の戻り値型 `boolean | void` は「何も返さない（undefined）なら継続」という意味。
 */
export function walkUnquoted(
  command: string,
  visitor: (ch: string, i: number, inDoubleQuote: boolean) => boolean | void,
): boolean {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (ch === '\\' && !inSingle) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;

    if (visitor(ch, i, inDouble)) return true;
  }
  return false;
}

/**
 * Checks if the command contains unquoted variable expansion ($VAR, ${VAR}) or
 * unquoted glob characters (*, ?, []).
 *
 * 日本語
 * 引用符で守られていない変数展開（$VAR, ${VAR}）やグロブ文字（*, ?, []）を含むか判定する。
 *
 * 【補足】展開を含むコマンドは、実行前に文字列だけを見ても実際の引数が確定しない
 * （例: `rm $TARGET` は TARGET の値次第で何でも消せる）。そのため権限判定では安全側に倒す材料になる。
 * shellCommandValidation.ts から呼ばれる。
 */
export function containsUnquotedExpansion(command: string): boolean {
  return walkUnquoted(command, (ch, i, inDouble) => {
    // $ expansion is dangerous inside double quotes and unquoted.
    // $ による展開はダブルクォート内でも引用符なしでも危険（どちらでも展開されるため）。
    // 【補足】`$` の次が変数名・特殊変数（$@ $* $# $? $! $$ $0-9）・`(`（コマンド置換）・`{`・`-` のときだけ展開とみなす。
    // 単独の `$` や `$ ` は展開されないので対象外。
    if (ch === '$') {
      const next = command[i + 1];
      if (next && /[A-Za-z_@*#?!$0-9({-]/.test(next)) {
        return true;
      }
    }

    // Glob characters are only dangerous outside all quotes.
    // グロブ文字は、どの引用符にも囲まれていない場合だけ危険（引用符内ではただの文字として扱われる）。
    if (!inDouble && ch && /[?*[\]]/.test(ch)) {
      return true;
    }
    return false;
  });
}
