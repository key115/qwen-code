/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { applySedSubstitution, parseSedEditCommand } from './sedEditParser.js';

// 【補足】このファイルの役割: sedEditParser.ts の単体テスト。
// モデルがシェルツールで `sed -i 's/foo/bar/g' file` のような置換を実行しようとすると、
// packages/core/src/tools/shell.ts は本物の sed を起動する代わりに、このパーサーで解析し JavaScript の
// 正規表現で置換結果を「シミュレーション」する（差分プレビューや承認、事前読み込みチェックを効かせるため）。
// 本物の sed と結果が 1 バイトでも食い違うとファイルを壊すので、テストの大半は次の 2 種類:
// - parseSedEditCommand が null を返す（＝シミュレーションを諦めて本物の sed に任せる）べきケース
// - シミュレーション結果（applySedSubstitution）が GNU/BSD sed の実際の出力と一致するケース
// 用語: BRE＝基本正規表現（sed の既定。`\+` のようにエスケープすると演算子）、ERE＝拡張正規表現（-E / -r）。
describe('sedEditParser', () => {
  // Parses `command`, asserting the simulation accepts it.
  // （訳）`command` をパースし、シミュレーションで受理される（null でない）ことをアサートして結果を返す。
  // 【補足】末尾の `!` は「null ではない」とコンパイラに断言する非 null アサーション（TS 固有の構文）。
  const parseOk = (command: string) => {
    const sedInfo = parseSedEditCommand(command);
    expect(sedInfo).not.toBeNull();
    return sedInfo!;
  };
  // 【補足】コマンドを解析して、入力文字列に置換を適用した結果を返すヘルパー。
  const applySed = (command: string, input: string) =>
    applySedSubstitution(input, parseOk(command));

  // 【補足】最も基本的な `sed -i 's/foo/bar/g' ファイル` が、ファイルパス・パターン・置換文字列・フラグに分解されること。
  it('parses a simple in-place substitution', () => {
    expect(parseSedEditCommand("sed -i 's/foo/bar/g' src/a.ts")).toEqual({
      filePath: 'src/a.ts',
      pattern: 'foo',
      replacement: 'bar',
      flags: 'g',
      extendedRegex: false,
    });
  });

  // 【補足】--in-place（-i の長い形式）の直後にある置換式を、バックアップ拡張子と誤認して食べないこと。
  it('parses long in-place flag without consuming the expression', () => {
    expect(parseSedEditCommand("sed --in-place 's/foo/bar/' file.txt")).toEqual(
      {
        filePath: 'file.txt',
        pattern: 'foo',
        replacement: 'bar',
        flags: '',
        extendedRegex: false,
      },
    );
  });

  // 【補足】macOS（BSD sed）では `-i ''` で空のバックアップ拡張子を指定するが、--in-place '' は GNU では
  // 意味が異なる（'' が式扱いになる）ため、曖昧なので null（本物の sed に任せる）にする。
  it('rejects macOS empty suffix after the long in-place flag', () => {
    expect(
      parseSedEditCommand("sed --in-place '' 's/foo/bar/' file.txt"),
    ).toBeNull();
  });

  // 【補足】行末アンカー `$` を含むパターンも受理されること。
  it('keeps regex end anchors supported', () => {
    expect(parseSedEditCommand("sed -i 's/foo$/bar/' src/a.ts")).toEqual({
      filePath: 'src/a.ts',
      pattern: 'foo$',
      replacement: 'bar',
      flags: '',
      extendedRegex: false,
    });
  });

  // 【補足】macOS 流の `-i ''` と -E（拡張正規表現）の組み合わせを受理し、extendedRegex: true になること。
  it('parses macOS empty suffix and extended regex flags', () => {
    expect(
      parseSedEditCommand("sed -i '' -E 's/foo|bar/baz/g' src/a.ts"),
    ).toEqual({
      filePath: 'src/a.ts',
      pattern: 'foo|bar',
      replacement: 'baz',
      flags: 'g',
      extendedRegex: true,
    });
  });

  // 【補足】-Ei / -ri / -Eri のように i が最後にある結合フラグは受理する。
  // 一方 -iE は「-i の後ろ全てがバックアップ拡張子」なので拡張子 'E' と解釈され、null になる。
  it('parses safe combined in-place and extended regex flags', () => {
    const expected = {
      filePath: 'src/a.ts',
      pattern: 'foo|bar',
      replacement: 'baz',
      flags: 'g',
      extendedRegex: true,
    };
    expect(parseSedEditCommand("sed -Ei 's/foo|bar/baz/g' src/a.ts")).toEqual(
      expected,
    );
    expect(parseSedEditCommand("sed -ri 's/foo|bar/baz/g' src/a.ts")).toEqual(
      expected,
    );
    expect(parseSedEditCommand("sed -Eri 's/foo|bar/baz/g' src/a.ts")).toEqual(
      expected,
    );
    expect(
      parseSedEditCommand("sed -iE 's/foo|bar/baz/g' src/a.ts"),
    ).toBeNull();
  });

  // Everything after -i is the backup suffix: -Eir is `-E` plus in-place with
  // an `r` suffix, so real sed writes src/a.tsr. The simulation makes no
  // backup, so these fall through to real sed (as `-i.bak` does below).
  //
  // 日本語
  // -i の後ろにある文字はすべてバックアップ拡張子になる。たとえば -Eir は `-E` と「拡張子 `r` 付きの in-place」
  // なので、本物の sed は src/a.tsr を書き出す。シミュレーションはバックアップを作らないので、
  // これらは本物の sed にフォールバックさせる（下の `-i.bak` と同じ扱い）。
  it('rejects combined flags where in-place is not last', () => {
    expect(
      parseSedEditCommand("sed -Eir 's/foo|bar/baz/g' src/a.ts"),
    ).toBeNull();
    expect(
      parseSedEditCommand("sed -riE 's/foo|bar/baz/g' src/a.ts"),
    ).toBeNull();
    expect(parseSedEditCommand("sed -iri 's/foo/bar/' src/a.ts")).toBeNull();
  });

  // 【補足】式の指定方法 -e / --expression / --expression= のいずれでも同じ結果になること。
  // 式が欠けた `sed -i -e` は null。
  it('parses expression flag forms', () => {
    const expected = {
      filePath: 'file.txt',
      pattern: 'foo',
      replacement: 'bar',
      flags: '',
      extendedRegex: false,
    };
    expect(parseSedEditCommand("sed -i -e 's/foo/bar/' file.txt")).toEqual(
      expected,
    );
    expect(
      parseSedEditCommand("sed -i --expression 's/foo/bar/' file.txt"),
    ).toEqual(expected);
    expect(
      parseSedEditCommand("sed -i --expression='s/foo/bar/' file.txt"),
    ).toEqual(expected);
    expect(parseSedEditCommand('sed -i -e')).toBeNull();
  });

  // 【補足】シミュレーションしてはいけないコマンドの一覧（すべて null を期待）:
  // - `&&` によるコマンド連結、グロブ（*.ts）、複数ファイル → 対象ファイルが 1 つに定まらない
  // - -n（出力抑制）、-i.bak（バックアップ作成）→ 振る舞いを再現できない
  // - e（コマンド実行）/ p（出力）/ I（大文字小文字無視）フラグや 1g2 のような不正フラグ
  // - $FILE / $FOO / $1 / $(whoami) / `whoami` などシェル展開を含むもの → 実行時まで値が分からない
  // - 壊れた正規表現 `[`、空パターン、置換中の `\n`（sed 実装で解釈が違う）
  it('rejects command chains, globs, multiple files, and unsafe flags', () => {
    expect(
      parseSedEditCommand("sed -i 's/foo/bar/' a.ts && echo done"),
    ).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/bar/' *.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/bar/' a.ts b.ts")).toBeNull();
    expect(parseSedEditCommand("sed -n -i 's/foo/bar/' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i.bak 's/foo/bar/' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/bar/e' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/bar/p' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/bar/I' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/bar/1g2' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/bar/' $FILE")).toBeNull();
    expect(parseSedEditCommand('sed -i "s/$FOO/bar/" a.ts')).toBeNull();
    // A byte-valued ANSI-C escape parses to the same-numbered code point
    // while bash passes the raw byte, so the simulated write would land on
    // a different file than the one sed edits; the command must fall back
    // to real shell execution instead.
    //
    // 日本語
    // バイト値を表す ANSI-C エスケープ（$'\xc3\xbf' 等）は、パーサーでは同じ番号のコードポイント（文字）として
    // 解釈されるが、bash は生のバイトを渡す。そのためシミュレーションの書き込み先が sed が編集するファイルと
    // 別のファイルになってしまう。こうしたコマンドは本物のシェル実行にフォールバックしなければならない。
    expect(
      parseSedEditCommand(String.raw`sed -i 's/base/changed/' $'\xc3\xbf'`),
    ).toBeNull();
    expect(
      parseSedEditCommand(String.raw`sed -i 's/base/changed/' $'\377'`),
    ).toBeNull();
    expect(
      parseSedEditCommand(String.raw`sed -i 's/foo/bar/' $'\u00ff'`),
    ).toBeNull();
    expect(parseSedEditCommand('sed -i "s/$1/bar/" a.ts')).toBeNull();
    expect(parseSedEditCommand('sed -i "s/$(whoami)/root/" a.ts')).toBeNull();
    expect(parseSedEditCommand("sed -i 's/`whoami`/root/' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/[//g' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's//bar/' a.ts")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/foo/\\n/' a.ts")).toBeNull();
  });

  // 【補足】BRE の `\+`（1 回以上の繰り返し）が JS の `+` に変換されて正しく置換されること。
  it('applies supported sed substitutions', () => {
    expect(applySed("sed -i 's/a\\+/X/g' file.txt", 'aa aaa b')).toBe('X X b');
  });

  // 【補足】置換文字列中の `&` は「マッチした部分全体」を表す（sed の仕様）。
  it('supports replacement ampersands', () => {
    expect(applySed("sed -i 's/foo/[&]/g' file.txt", 'foo foo')).toBe(
      '[foo] [foo]',
    );
  });

  // 【補足】`\&` はリテラルの & になる。
  it('supports escaped replacement ampersands', () => {
    expect(applySed("sed -i 's/foo/\\&/g' file.txt", 'foo foo')).toBe('& &');
  });

  // 【補足】区切り文字 / を `\/` でエスケープすると置換文字列にリテラルの / を入れられる。
  it('supports escaped replacement delimiters', () => {
    expect(applySed("sed -i 's/foo/\\//g' file.txt", 'foo foo')).toBe('/ /');
  });

  // 【補足】`\\` は 1 文字のバックスラッシュになる（TS の文字列リテラル上は "\\\\" と 4 本書く必要がある点に注意）。
  it('supports literal backslashes in replacements', () => {
    expect(applySed("sed -i 's/foo/\\\\bar/g' file.txt", 'foo foo')).toBe(
      '\\bar \\bar',
    );
  });

  // 【補足】`\\&` は「リテラルのバックスラッシュ + マッチ全体」になる。
  it('keeps literal backslashes before replacement ampersands', () => {
    expect(applySed("sed -i 's/foo/\\\\&/g' file.txt", 'foo foo')).toBe(
      '\\foo \\foo',
    );
  });

  // 【補足】BRE ではエスケープなしの `{2}` はリテラル文字列 "{2}" として扱われる（JS では量指定子になるので変換が必要）。
  it('keeps unescaped BRE braces literal', () => {
    expect(applySed("sed -i 's/a{2}/X/g' file.txt", 'aa a{2} aaa')).toBe(
      'aa X aaa',
    );
  });

  // 【補足】BRE の `\{2\}` は「ちょうど 2 回」の量指定子に変換される。'aaa' は先頭 2 文字だけ X になり 'Xa'。
  it('converts escaped BRE braces to intervals', () => {
    expect(applySed("sed -i 's/a\\{2\\}/X/g' file.txt", 'aa a{2} aaa')).toBe(
      'X a{2} Xa',
    );
  });

  // 【補足】ブラケット式 [...] の中では `\+` はバックスラッシュと + の 2 文字のリテラルになる。
  it('keeps BRE operators literal inside bracket expressions', () => {
    expect(applySed("sed -i 's/[\\+]/X/g' file.txt", 'a + \\ b')).toBe(
      'a X X b',
    );
  });

  // 【補足】行頭/行末以外の位置にある ^ や $ は、BRE ではアンカーではなくリテラル文字になる。
  it('keeps non-position BRE anchors literal', () => {
    expect(applySed("sed -i 's/a^/X/g' file.txt", 'a^ a')).toBe('X a');
    expect(applySed("sed -i 's/a$-/X/g' file.txt", 'a$- a')).toBe('X a');
  });

  // 【補足】g フラグなしの置換はファイル全体ではなく「各行で最初の 1 回」だけ行われる（sed は行単位で処理する）。
  it('applies non-global substitutions once per line', () => {
    expect(applySed("sed -i 's/foo/bar/' file.txt", 'foo foo\nfoo foo')).toBe(
      'bar foo\nbar foo',
    );
  });

  // 【補足】数値フラグ 2 は「2 回目の出現だけ」を置換する。\1 はキャプチャグループ 1 の参照。
  it('supports numeric occurrences and capture replacements', () => {
    expect(
      applySed("sed -E -i 's/(foo)/[\\1]/2' file.txt", 'foo foo foo'),
    ).toBe('foo [foo] foo');
  });

  // 【補足】存在しないキャプチャグループを参照する \1 / \2 / \3 は sed ではエラーになるので null にする。
  // グループ数の範囲内なら（\2\1）受理される。
  it('rejects replacement backrefs without matching capture groups', () => {
    expect(parseSedEditCommand("sed -i 's/foo/\\1/' file.txt")).toBeNull();
    expect(parseSedEditCommand("sed -E -i 's/(a)b/\\2/g' file.txt")).toBeNull();
    expect(
      parseSedEditCommand("sed -E -i 's/(a)(b)/\\1\\3/g' file.txt"),
    ).toBeNull();
    expect(
      parseSedEditCommand("sed -E -i 's/(a)(b)/\\2\\1/g' file.txt"),
    ).not.toBeNull();
  });

  // 【補足】(a*)* のような入れ子の量指定子は、JS 正規表現で破滅的バックトラック（ReDoS、処理時間の爆発）を
  // 起こしうるため、シミュレーション前に拒否する。
  it('rejects nested quantifier patterns before simulated edits', () => {
    expect(parseSedEditCommand("sed -E -i 's/(a*)*b/X/g' file.txt")).toBeNull();
  });

  // 【補足】(a|aa)* のような量指定子付きの選択も同様にバックトラックが爆発しうるので拒否する。
  it('rejects quantified alternation groups before simulated edits', () => {
    expect(
      parseSedEditCommand("sed -E -i 's/(a|aa)*b/X/g' file.txt"),
    ).toBeNull();
  });

  // 【補足】[[:space:]] などの POSIX 文字クラスは JS 正規表現に存在しないため拒否する。
  it('rejects POSIX bracket expressions before simulated edits', () => {
    expect(
      parseSedEditCommand("sed -i 's/[[:space:]]*$//' file.txt"),
    ).toBeNull();
    expect(
      parseSedEditCommand("sed -i 's/[[:digit:]]/X/g' file.txt"),
    ).toBeNull();
    // Negated, mixed and equivalence-class forms do not contain the
    // self-contained `[[:alpha:]]` shape the old guard matched.
    // （訳）否定形・混在形・等価クラス形は、旧ガードが一致を見ていた単独の `[[:alpha:]]` という形を含まない
    // （それでも拒否できることを確認する）。
    expect(
      parseSedEditCommand("sed -i 's/[^[:space:]]/X/g' file.txt"),
    ).toBeNull();
    expect(
      parseSedEditCommand("sed -i 's/[[:alpha:]abc]/X/g' file.txt"),
    ).toBeNull();
    expect(parseSedEditCommand("sed -i 's/[[=a=]]/X/g' file.txt")).toBeNull();
  });

  it('rejects an escaped `[` followed by a POSIX-looking opener', () => {
    // `\[[:alpha:]]` is a literal `[` and an ordinary class to BSD sed, but
    // GNU sed rejects it as a malformed bracket expression. A simulation has
    // to match both, so it declines and lets whichever sed is installed decide.
    //
    // 日本語
    // `\[[:alpha:]]` は BSD sed ではリテラルの `[` と通常の文字クラスだが、GNU sed は不正なブラケット式として
    // 拒否する。シミュレーションは両方に合わせる必要があるので、ここでは辞退し、インストールされている sed に判断させる。
    expect(
      parseSedEditCommand(String.raw`sed -i 's/\[[:alpha:]]/X/g' f.txt`),
    ).toBeNull();
    expect(
      parseSedEditCommand(String.raw`sed -i 's/\[[.a.]]/X/g' f.txt`),
    ).toBeNull();
    // A doubled backslash leaves a real `[[:alpha:]]` bracket expression,
    // which the existing POSIX guard rejects on its own.
    // （訳）バックスラッシュを 2 つ重ねると本物の `[[:alpha:]]` ブラケット式が残り、既存の POSIX ガードが単独で拒否する。
    expect(
      parseSedEditCommand("sed -i 's/\\[[:alpha:]]/X/g' f.txt"),
    ).toBeNull();
  });

  it('keeps plain bracket classes whose first member is `:`, `.` or `=`', () => {
    // Not POSIX constructs: the `:`/`.`/`=` is a literal class member, and the
    // translator handles them exactly like sed.
    // （訳）これらは POSIX 構文ではない。`:` / `.` / `=` は文字クラスのリテラルの要素であり、変換処理は sed と全く同じに扱う。
    expect(parseSedEditCommand("sed -i 's/[.]/X/g' f.txt")).not.toBeNull();
    expect(parseSedEditCommand("sed -i 's/[=]/X/g' f.txt")).not.toBeNull();
    expect(parseSedEditCommand("sed -i 's/[:]/X/g' f.txt")).not.toBeNull();
    expect(applySed("sed -i 's/[.]$//' f.txt", 'ab.\n')).toBe('ab\n');
  });

  // 【補足】`\d`（JS では数字、sed では未定義）や `\<` `\>`（GNU sed の単語境界）のように、
  // sed と JS で意味が異なるエスケープは拒否する。
  it('rejects sed escapes that diverge in JavaScript regexes', () => {
    expect(parseSedEditCommand("sed -i 's/\\d/X/g' file.txt")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/\\</X/g' file.txt")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/\\>/X/g' file.txt")).toBeNull();
    // Under the `u` flag these are JavaScript Unicode property / code-point
    // escapes, so the simulation used to rewrite files that real sed rejects
    // (`\p{L}`) or leaves unchanged (`\u{41}`).
    // （訳）`u` フラグ付きの JS 正規表現では、これらは Unicode プロパティ / コードポイントのエスケープになる。
    // そのためシミュレーションは、本物の sed が拒否する（`\p{L}`）か何も変えない（`\u{41}`）ファイルを
    // 書き換えてしまっていた。
    expect(parseSedEditCommand("sed -E -i 's/\\p{L}/X/g' file.txt")).toBeNull();
    expect(parseSedEditCommand("sed -E -i 's/\\P{L}/X/g' file.txt")).toBeNull();
    expect(
      parseSedEditCommand("sed -E -i 's/\\u{41}/X/g' file.txt"),
    ).toBeNull();
    // `\0` is a NUL to an ES regex with the `u` flag, but a literal `0` to sed.
    // （訳）`\0` は `u` フラグ付きの ES 正規表現では NUL 文字だが、sed ではリテラルの `0`。
    expect(parseSedEditCommand("sed -i 's/\\0/X/g' file.txt")).toBeNull();
  });

  // 【補足】`\-` や `\ `（空白）、ERE の閉じない `{` は、`u` フラグ付きの JS 正規表現でだけ構文エラーになる。
  // sed では有効なので、シミュレーションを辞退して本物の sed に実行させる。
  it('declines u-only invalid escapes so the real sed runs', () => {
    expect(parseSedEditCommand("sed -i 's/a\\-b/X/g' file.txt")).toBeNull();
    expect(parseSedEditCommand("sed -i 's/a\\ b/X/g' file.txt")).toBeNull();
    expect(parseSedEditCommand("sed -E -i 's/a{/X/g' file.txt")).toBeNull();
  });

  // 【補足】CRLF のファイルでは行末の \r がパターン空間に残る（sed と同じ）。そのため foo$ は 'foo\r' に一致せず、
  // `\r$` を消す置換で CRLF → LF に変換できる。
  it('preserves carriage returns in sed pattern space', () => {
    expect(applySed("sed -i 's/foo$/bar/' file.txt", 'foo\r\n')).toBe(
      'foo\r\n',
    );
    expect(applySed("sed -i 's/\\r$//g' file.txt", 'foo\r\n')).toBe('foo\n');
  });

  it('matches one character for . and bracket expressions', () => {
    // sed matches `\r` with `.`, and treats an astral character as one
    // character rather than two UTF-16 code units.
    // （訳）sed は `\r` にも `.` で一致し、また絵文字などのアストラル文字（UTF-16 では 2 コードユニット）を 2 文字ではなく 1 文字として扱う。
    // 【補足】JS の文字列は UTF-16 なので、`u` フラグ無しの正規表現では 😀 が 2 文字扱いになり結果がずれる。
    expect(applySed("sed -i 's/^.//' f.txt", '😀 Title\n')).toBe(' Title\n');
    expect(applySed("sed -E -i 's/^.//' f.txt", '😀 Title\n')).toBe(' Title\n');
    expect(applySed("sed -i 's/.$//' f.txt", 'abc😀\n')).toBe('abc\n');
    expect(applySed("sed -i 's/[^a-z]/_/g' f.txt", 'a😀b\n')).toBe('a_b\n');
    // BSD sed advances over characters for zero-width global matches; GNU sed
    // advances over bytes for this pattern.
    // （訳）幅ゼロのグローバルマッチでは、BSD sed は文字単位で進み、GNU sed はこのパターンではバイト単位で進む。
    // 【補足】シミュレーションは文字単位（BSD 寄り）の結果になる。
    expect(applySed("sed -i 's/x*/-/g' f.txt", '😀\n')).toBe('-😀-\n');
    // The same split covers backreferences: with `u`, `\(.\)\1` matches one
    // astral character repeated, as GNU sed does in a UTF-8 locale; BSD sed
    // compares bytes and leaves this file alone.
    // （訳）後方参照も同じ分かれ方をする。`u` 付きでは `\(.\)\1` は同じアストラル文字の繰り返しに一致し、
    // UTF-8 ロケールの GNU sed と同じになる。BSD sed はバイト単位で比較するので、このファイルは変更されない。
    expect(applySed("sed -i 's/\\(.\\)\\1/X/g' f.txt", '😀😀x\n')).toBe('Xx\n');
    // 【補足】`.*$` は行末の \r も含めて消すため、CRLF の各行が LF になる。
    expect(applySed("sed -i 's/=.*$/=new/' f.txt", 'key=old\r\nk2=v\r\n')).toBe(
      'key=new\nk2=new\n',
    );
  });

  // 【補足】空行（^$）にも置換が適用されること。
  it('applies substitutions to empty lines', () => {
    expect(applySed("sed -i 's/^$/X/g' file.txt", 'line1\n\nline3')).toBe(
      'line1\nX\nline3',
    );
  });

  // 【補足】末尾の改行の後ろに「幻の空行」があると見なして処理しないこと。
  // 例: 'hello\n' → 'hello!\n'（'hello!\n!' にならない）。空ファイルは空のまま。
  it('does not process a phantom line after a trailing newline', () => {
    const sedInfo = parseOk("sed -i 's/$/!/g' file.txt");
    expect(applySedSubstitution('', sedInfo)).toBe('');
    expect(applySedSubstitution('hello\n', sedInfo)).toBe('hello!\n');
    expect(applySedSubstitution('\n', sedInfo)).toBe('!\n');
  });

  // 【補足】2 桁の数値フラグ（10 回目の出現）も正しく扱えること。
  it('supports multi-digit numeric occurrences', () => {
    expect(
      applySed("sed -i 's/x/y/10' file.txt", 'x x x x x x x x x x x'),
    ).toBe('x x x x x x x x x y x');
  });

  // 【補足】2g は「2 回目以降をすべて」置換する（GNU sed の拡張）。
  it('supports global substitutions from a numeric occurrence', () => {
    expect(applySed("sed -i 's/foo/bar/2g' file.txt", 'foo foo foo foo')).toBe(
      'foo bar bar bar',
    );
  });

  // 【補足】幅ゼロのマッチ（a* が空文字列に一致する場合など）の扱いを sed に合わせる一連のテスト。
  // JS の String.replace とは結果が異なるため、実装で独自にマッチ位置を進めている。
  // ここでは非空マッチの直後、行末にある幅ゼロのマッチが置換されないことを確認する。
  it('suppresses trailing zero-width global matches like sed', () => {
    expect(applySed("sed -i 's/a*/X/g' file.txt", 'aaa')).toBe('X');
    expect(applySed("sed -i 's/.*/X/g' file.txt", 'aaa')).toBe('X');
  });

  // 【補足】非空マッチの直後の幅ゼロマッチは無視する（sed の挙動）。'a  b c' → '_a_b_c_'。
  it('suppresses zero-width global matches after non-empty matches like sed', () => {
    expect(applySed("sed -i 's/ */_/g' file.txt", 'a  b c')).toBe('_a_b_c_');
    expect(applySed("sed -i 's/[0-9]*/N/g' file.txt", 'x12y3z')).toBe(
      'NxNyNzN',
    );
    expect(applySed("sed -i 's/a*/X/g' file.txt", 'aabaaa')).toBe('XbX');
  });

  // 【補足】直前も幅ゼロマッチだった場合は、行末の幅ゼロマッチも置換される。'bbb' → 'foobfoobfoobfoo'。
  it('applies trailing zero-width matches after prior zero-width matches', () => {
    expect(applySed("sed -i 's/a*/foo/g' file.txt", 'bbb')).toBe(
      'foobfoobfoobfoo',
    );
  });

  // 【補足】パースを経由せず不正なパターンで直接呼んだ場合は、明確なメッセージ付きの例外を投げる
  // （shell.ts 側はこれを捕まえて本物の sed に任せる、または失敗として扱う）。
  it('throws when direct sed simulation cannot compile the pattern', () => {
    expect(() =>
      applySedSubstitution('foo', {
        filePath: 'file.txt',
        pattern: '[',
        replacement: 'bar',
        flags: '',
        extendedRegex: true,
      }),
    ).toThrow(/sed pattern simulation failed/);
  });

  // In POSIX BRE/ERE a `]` right after `[` or `[^` is a literal member; JS
  // reads `[]` as an empty class and `[^]` as "any character", so simulating
  // would rewrite the file differently. Null hands the command back to real
  // sed. Real-sed behaviour below was measured, not assumed.
  //
  // 日本語
  // POSIX の BRE/ERE では、`[` や `[^` の直後の `]` はリテラルの要素。一方 JS は `[]` を空のクラス、
  // `[^]` を「任意の 1 文字」と読むので、シミュレーションするとファイルを別の結果に書き換えてしまう。
  // null を返してコマンドを本物の sed に戻す。以下の本物の sed の挙動は推測ではなく実測したもの。
  it('declines a bracket expression whose first member is a literal ]', () => {
    // On `a]b`, sed writes `XXb`; the simulation matched nothing at all.
    // （訳）`a]b` に対して sed は `XXb` を書き出すが、シミュレーションは何にも一致しなかった。
    expect(parseSedEditCommand("sed -i 's/[]a]/X/g' f.txt")).toBeNull();
    // On `a]b`, sed writes `X]X`; the simulation wrote `Xb`, losing a byte,
    // because JS reads `[^]` as "any character" and leaves `]` a literal.
    // （訳）`a]b` に対して sed は `X]X` を書き出すが、シミュレーションは `Xb` を書いて 1 バイト失っていた。
    // JS は `[^]` を「任意の 1 文字」と読み、`]` をリテラルのまま残すため。
    expect(parseSedEditCommand("sed -i 's/[^]]/X/g' f.txt")).toBeNull();
  });

  it('declines the same bracket expressions under -E', () => {
    // -E goes through the same bracket translation, so the same check
    // declines these.
    // （訳）-E も同じブラケット変換を通るので、同じチェックでこれらを辞退する。
    expect(parseSedEditCommand("sed -E -i 's/[]a]/X/g' f.txt")).toBeNull();
    expect(parseSedEditCommand("sed -E -i 's/[^]]/X/g' f.txt")).toBeNull();
  });

  it('still simulates ordinary bracket expressions', () => {
    // Guards over-correcting (declining everything would pass the tests
    // above): a non-first `]` and an escaped `[` translate exactly and must
    // keep their fast path.
    // （訳）修正のやりすぎを防ぐガード（すべてを辞退すれば上のテストは通ってしまう）。先頭以外の `]` と
    // エスケープされた `[` は正確に変換できるので、高速経路（シミュレーション）を維持しなければならない。
    expect(applySed("sed -i 's/[abc]/X/g' f.txt", 'a]b')).toBe('X]X');
    expect(applySed("sed -i 's/[^abc]/X/g' f.txt", 'a]b')).toBe('aXb');
    expect(applySed("sed -i 's/a\\[b/X/g' f.txt", 'a[b]c')).toBe('X]c');
  });

  // A backslash inside a bracket expression is a literal member under -E
  // too; JS read it as an escape. Expected values measured with GNU sed 4.9.
  //
  // 日本語
  // -E でもブラケット式の中のバックスラッシュはリテラルの要素だが、JS はエスケープとして読んでいた。
  // 期待値は GNU sed 4.9 で実測したもの。
  it('keeps backslashes literal inside bracket expressions under -E', () => {
    // [\[\]] is the class {\, [} followed by a literal ]; sed leaves this
    // input alone, the simulation deleted both brackets.
    // （訳）[\[\]] は {\, [} というクラスの後にリテラルの ] が続くもの。sed はこの入力を変更しないが、
    // シミュレーションは両方の括弧を削除していた。
    expect(applySed("sed -E -i 's/[\\[\\]]//g' f.txt", 'a[b]c')).toBe('a[b]c');
    expect(applySed("sed -E -i 's/[\\+]/X/g' f.txt", 'a + \\ b')).toBe(
      'a X X b',
    );
    expect(applySed("sed -E -i 's/[\\.]/X/g' f.txt", 'a.b\\c')).toBe('aXbXc');
    expect(applySed("sed -E -i 's/[\\]]/X/g' f.txt", 'a\\]b]')).toBe('aXb]');
    // \-c is a range from backslash to c, so it covers b as well.
    // （訳）\-c はバックスラッシュから c までの範囲なので、b も含まれる。
    expect(applySed("sed -E -i 's/[a\\-c]/X/g' f.txt", 'a-b\\c')).toBe('X-XXX');
  });

  // GNU sed expands \t, \n and friends inside a bracket expression, so
  // [ \t] is a space or a TAB there; the BRE translation read it as a space,
  // backslash or t. Other seds disagree with GNU, so these go to real sed.
  //
  // 日本語
  // GNU sed はブラケット式の中でも \t や \n などを展開するので、そこでの [ \t] は空白または TAB になる。
  // BRE 変換はこれを空白・バックスラッシュ・t と読んでいた。他の sed 実装は GNU と挙動が異なるため、
  // これらは本物の sed に任せる。
  it('declines character escapes inside bracket expressions', () => {
    // On 'bat', sed writes 'bat'; the simulation wrote 'ba'.
    // （訳）'bat' に対して sed は 'bat' を書き出すが、シミュレーションは 'ba' を書いていた。
    expect(parseSedEditCommand("sed -i 's/[ \\t]*$//' f.txt")).toBeNull();
  });

  // 【補足】it.each は配列の各要素でテストを繰り返す（パラメータ化テスト。JUnit の @ParameterizedTest に相当）。
  // テスト名の %s に要素が入る。\n, \t, \d065（10 進）, \o101（8 進）, \x41（16 進）, \cA（制御文字）など、
  // ブラケット内のエスケープはすべて BRE / ERE の両方で辞退することを確認する。
  it.each(['n', 't', 'r', 'f', 'v', 'a', 'd065', 'o101', 'x41', 'cA'])(
    'declines [\\%s] under BRE and -E',
    (escape) => {
      expect(
        parseSedEditCommand(`sed -i 's/[\\${escape}]/X/g' f.txt`),
      ).toBeNull();
      expect(
        parseSedEditCommand(`sed -E -i 's/[\\${escape}]/X/g' f.txt`),
      ).toBeNull();
    },
  );

  it('still simulates escapes outside brackets and escaped backslashes', () => {
    // Guards over-correcting. GNU sed reads \t outside a bracket as a TAB,
    // as the simulation does; the ] in [a]\t closes the bracket, so that \t
    // is simulated (GNU sed 4.9 writes 'at Xb'); a \\ inside a bracket
    // leaves the t after it literal; and under -E an escaped [ does not
    // open a bracket expression.
    // （訳）修正のやりすぎを防ぐガード。GNU sed はブラケット外の \t を TAB と読み、シミュレーションも同じ。
    // [a]\t の ] でブラケットが閉じるので、その \t はシミュレーションされる（GNU sed 4.9 は 'at Xb' を出力）。
    // ブラケット内の \\ はその後ろの t をリテラルのまま残す。また -E ではエスケープされた [ は
    // ブラケット式を開始しない。
    expect(applySed("sed -i 's/a\\tb/X/g' f.txt", 'a\tb')).toBe('X');
    expect(applySed("sed -i 's/[a]\\t/X/' f.txt", 'at a\tb')).toBe('at Xb');
    expect(applySed("sed -E -i 's/[a]\\t/X/' f.txt", 'at a\tb')).toBe('at Xb');
    expect(applySed("sed -i 's/[\\\\t]/X/g' f.txt", 'a\tb\\t')).toBe('a\tbXX');
    expect(applySed("sed -E -i 's/[\\\\t]/X/g' f.txt", 'a\tb\\t')).toBe(
      'a\tbXX',
    );
    expect(applySed("sed -E -i 's/a\\.b/X/g' f.txt", 'a.b axb')).toBe('X axb');
    expect(applySed("sed -E -i 's/\\[a\\]/X/g' f.txt", '[a] a\\]')).toBe(
      'X a\\]',
    );
  });
});
