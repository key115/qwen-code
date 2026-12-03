/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

// 【補足】このファイルの役割: .github/workflows/ci.yml の test ジョブにある
// 「Install tmux and zip tooling」「Provision user-local zip and unzip」ステップを固定（pin）するテスト。
// tmux は実端末で CLI を操作するテスト（packages/cli/src/commands/review/capture-tui.ts 等、
// describe.skipIf(!hasTmux) で囲まれたもの）に、zip/unzip はインストールスクリプトのパッケージングテストに必要。
// このステップが黙ってインストールに失敗すると、それらのテストは「失敗」ではなく「スキップ」になり、
// 必須チェックが緑のまま検証が抜け落ちる。それを防ぐため、ステップの run（bash スクリプト）を
// YAML から読み出し、このファイル内の「bash の簡易モデル」（logicalLinesOf / statementsOf など）で
// 解析して、構造・条件・ガード（`|| echo '::warning::…'`）・タイムアウトなどを細かく検証する。
// 【補足】ファイル前半はその bash モデルのヘルパー関数群と、それ自体の単体テスト。後半が ci.yml の検証。
// コメント中の「pin」は「この性質が変わったらテストが落ちるように固定する検証」の意味。
// A tooling step that quietly stops installing is the same outage as no
// step at all, and it is INVISIBLE: the suites it feeds skip rather than
// fail. The zip half serves the install-script packaging suite; the tmux
// half is pre-landed for #8388, whose real-tmux suite is
// describe.skipIf(!hasTmux)-gated and would silently skip every behaviour
// it covers inside a green required check. Pin the step's existence, its
// condition, and its load-bearing properties.
// Logical lines the way BASH builds them, scanned character by character so
// the pins run on the text bash actually executes. Four rules the previous
// line-at-a-time version got wrong, each probe-verified against bash:
//   - a `#` inside quotes is LITERAL, not a comment (a stripped quoted `#`
//     hid a trailing `&& exit 1` from every advisory pin);
//   - only an ODD run of trailing backslashes continues a line (`\\` is an
//     escaped backslash, and the following line is its own command);
//   - a COMMENT never continues, whatever it ends with (`# note \` followed
//     by `exit 1` leaves the exit as its own logical line);
//   - an incomplete LIST continues: a line ending in `&&`, `||` or a bare
//     pipeline `|` joins the next physical line at runtime (a trailing `&`
//     backgrounds, no join).
// Quoted strings spanning a newline fold into one logical line, as bash does.
//
// 日本語
// 黙ってインストールしなくなったツール導入ステップは、ステップが無いのと同じ障害であり、しかも
// 「目に見えない」。そのツールを使うテストスイートは失敗せずスキップするからだ。zip 側は
// インストールスクリプトのパッケージングテスト用。tmux 側は #8388 向けに先行して入れたもので、
// その実 tmux テストは describe.skipIf(!hasTmux) で条件付きになっており、緑の必須チェックの中で
// 担当する振る舞いをすべて黙ってスキップしてしまう。そこで、ステップの存在・実行条件・
// 要となる性質を固定する。
//
// 以下の logicalLinesOf は、bash と同じ方法で論理行（logical line）を組み立てる。1 文字ずつ走査し、
// 固定検証が bash が実際に実行するテキストに対して働くようにする。以前の「1 行ずつ処理する」版が
// 誤っていた 4 つの規則（いずれも bash で実際に確かめた）:
//   - 引用符内の `#` はコメントではなく文字そのもの（引用符内の `#` を除去してしまい、末尾の
//     `&& exit 1` がすべての advisory（警告のみ）検証から隠れていた）
//   - 行を継続するのは末尾のバックスラッシュが「奇数個」連続する場合だけ（`\\` はエスケープされた
//     バックスラッシュで、次の行は独立したコマンド）
//   - コメントは末尾が何であっても継続しない（`# note \` の次の `exit 1` は独立した論理行）
//   - 未完了のリスト（list）は継続する: `&&`、`||`、パイプ `|` で終わる行は実行時に次の物理行と
//     結合される（末尾の `&` はバックグラウンド実行であり結合しない）
// 改行をまたぐ引用符付き文字列は、bash と同様 1 つの論理行に畳み込む。
// 【補足】入力 run は YAML の `run:` ブロックの文字列、戻り値は論理行の配列。状態変数:
// cur＝組み立て中の行、quote＝現在開いている引用符（' / " / null）、pending＝次の物理行と結合するか。
function logicalLinesOf(run) {
  const lines = [];
  let cur = '';
  let quote = null;
  let pending = false;
  for (const raw of run.split('\n')) {
    // A spliced or quote-continued line keeps its text verbatim; a fresh one
    // is trimmed so indentation never reaches a pin.
    // 結合中または引用符が継続中の行は文字列をそのまま保持する。新しい行は前後の空白を
    // 取り除き、インデントが検証に影響しないようにする。
    const line = pending || quote ? raw : raw.trim();
    pending = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      const last = i + 1 === line.length;
      if (quote === "'") {
        cur += c;
        if (c === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        if (c === '\\') {
          if (last) {
            pending = true;
            break;
          }
          cur += c + line[++i];
          continue;
        }
        cur += c;
        if (c === '"') quote = null;
        continue;
      }
      if (c === '\\') {
        if (last) {
          pending = true;
          break;
        }
        cur += c + line[++i];
        continue;
      }
      // A `#` opens a comment at line start, after whitespace, OR after a
      // shell metacharacter — bash treats `echo hi;#note` as a comment, and
      // a `;#...\` tail spliced the next line into the "comment", hiding
      // its statements from every pin on that logical line.
      //
      // 日本語
      // `#` がコメントを開始するのは、行頭・空白の後・シェルのメタ文字の後のいずれか。bash は
      // `echo hi;#note` をコメントとして扱う。以前は `;#...\` で終わる行が次の行を「コメント」に
      // 結合してしまい、その論理行上の文がすべての検証から隠れていた。
      if (c === '#' && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) break;
      if (c === "'" || c === '"') {
        quote = c;
        cur += c;
        continue;
      }
      cur += c;
    }
    // The fourth continuation: outside quotes and comments, a line whose
    // last token is `&&`, `||`, or a bare pipeline `|` is an incomplete
    // list — bash splices the next physical line into it. A lone trailing
    // `&` is the background separator and does not continue.
    //
    // 日本語
    // 4 つ目の継続規則: 引用符やコメントの外で、最後のトークンが `&&`、`||`、パイプ `|` の行は
    // 未完了のリストであり、bash は次の物理行を結合する。末尾の単独の `&` はバックグラウンド
    // 実行の区切りであり、継続しない。
    // 【補足】`||` も末尾が `|` なので tail.endsWith('|') で同時に拾える。
    if (!quote && !pending) {
      const tail = cur.replace(/\s+$/, '');
      if (tail.endsWith('|') || tail.endsWith('&&')) {
        cur = `${tail} `;
        pending = true;
      }
    }
    if (pending) continue;
    if (quote) {
      cur += ' ';
      continue;
    }
    if (cur.trim()) lines.push(cur.trim());
    cur = '';
  }
  if (cur.trim()) lines.push(cur.trim());
  return lines;
}

// Strip what the shell resolves before the real command: env assignments
// and wrapper verbs WITH their options (`sudo -n`, `timeout -k 1 5`,
// `timeout --signal=KILL 5`, `nice -n 10`, `time`, `nohup`, `stdbuf -oL`).
// An apt-get behind any of them is still an apt-get; option residue used to
// break the recognition check and silently skip the guard requirement.
//
// 日本語
// 本物のコマンドの前でシェルが解決するものを取り除く: 環境変数の代入と、オプション付きの
// ラッパーコマンド（`sudo -n`、`timeout -k 1 5`、`timeout --signal=KILL 5`、`nice -n 10`、
// `time`、`nohup`、`stdbuf -oL`）。それらの後ろにある apt-get も apt-get である。以前は
// オプションの残りかすが判定を壊し、ガード必須の検査を黙って飛ばしていた。
const WRAPPERS = /^(sudo|env|nice|timeout|time|nohup|stdbuf|ionice|setsid)\s+/;

// ONE prefix per call, in shell order: a run of env assignments, one
// wrapper verb, the options that verb takes, then the bare duration.
// unwrapCommand loops it to the fixpoint; runsThroughSudo tests for sudo
// between removals — sudo must be observable the moment it is exposed, or
// the next env assignment lets it slip past unseen. Two copies of this
// pipeline had already drifted (the env strip inside one fixpoint, once up
// front in the other), and the sudo expectation disagreed with the install
// pins on where the command starts.
//
// 日本語
// 1 回の呼び出しで、シェルの順序どおり接頭辞を「1 層」だけ取り除く: 連続する環境変数代入、
// ラッパーコマンド 1 つ、そのコマンドのオプション、最後にむき出しの時間指定。unwrapCommand は
// これを変化しなくなる（不動点）までループし、runsThroughSudo は取り除くたびに sudo かどうかを
// 確かめる——sudo は露出した瞬間に観測しないと、次の環境変数代入に紛れて見逃される。以前は
// この処理のコピーが 2 つあり食い違っていた（一方は不動点ループ内で env を除去、もう一方は
// 最初に一度だけ）。そのせいで sudo の期待値とインストールの検証とで、コマンドの開始位置の
// 認識が一致していなかった。
function stripPrefixLayer(stmt) {
  if (/^\w+=\S+\s+/.test(stmt)) return stmt.replace(/^(\w+=\S+\s+)+/, '');
  if (WRAPPERS.test(stmt)) return stmt.replace(WRAPPERS, '');
  // Options belonging to the wrapper just stripped, plus the bare
  // duration `timeout`/`nice` take before the command word.
  // 直前に取り除いたラッパーのオプションと、`timeout`/`nice` がコマンド名の前に取る時間指定。
  if (/^-{1,2}[\w-]+(=\S+)?\s+/.test(stmt))
    return stmt.replace(/^(-{1,2}[\w-]+(=\S+)?\s+)+/, '');
  if (/^\d+[smhd]?\s+/.test(stmt)) return stmt.replace(/^(\d+[smhd]?\s+)/, '');
  return stmt;
}

function unwrapCommand(stmt) {
  let out = stmt.trim();
  for (;;) {
    const next = stripPrefixLayer(out);
    if (next === out) return out;
    out = next;
  }
}

// The env assignments the prefix layers expose, at EVERY layer — `FOO=1
// cmd` and `timeout 5 env BAR=2 cmd` alike. They ride the prefix the NO_OP
// checks cannot see, and APT_CONFIG among them turns the install into a
// no-op with every other pin green.
//
// 日本語
// 接頭辞の各層に現れる環境変数代入を集める——`FOO=1 cmd` も `timeout 5 env BAR=2 cmd` も同様。
// これらは NO_OP（何もしない）検査からは見えない接頭辞に乗っており、中でも APT_CONFIG は、
// 他の検証がすべて緑のままインストールを何もしない操作に変えてしまう。
function envAssignmentsOf(stmt) {
  const envs = [];
  let out = stmt.trim();
  for (;;) {
    for (;;) {
      const m = out.match(/^(\w+=\S+)\s+/);
      if (!m) break;
      envs.push(m[1]);
      out = out.slice(m[0].length);
    }
    const next = stripPrefixLayer(out);
    if (next === out) return envs;
    out = next;
  }
}

// The worst-case wall-clock seconds `timeout` bounds this statement with —
// null when it carries no `timeout` wrapper. The main duration PLUS any
// `-k/--kill-after` value: a TERM-ignoring process only dies on the
// follow-up signal, running duration + kill-after (measured on GNU
// coreutils 9.4: `timeout -k 2 1` → 3.00 s wall) — a budget that summed
// durations alone undercounted every kill-after by its own value. Speaks
// the same grammar unwrapCommand strips: options before the bare duration,
// attached (`--signal=KILL`) or as the next token (`-k 9`), and the
// duration's optional s/m/h/d suffix.
//
// 日本語
// `timeout` がこの文に課す最悪の実時間（秒）。`timeout` ラッパーが無ければ null。
// 主となる時間に `-k/--kill-after` の値を足したもの: TERM を無視するプロセスは追撃のシグナルで
// しか死なないので、時間 + kill-after だけ動き続ける（GNU coreutils 9.4 で計測:
// `timeout -k 2 1` → 実時間 3.00 秒）。時間だけを合計する予算計算は、kill-after の分を毎回
// 少なく見積もっていた。unwrapCommand が取り除くのと同じ文法を解釈する: 時間の前のオプション
// （`--signal=KILL` のように連結、または `-k 9` のように次のトークン）、時間の s/m/h/d 接尾辞。
// 【補足】TIMEOUT_UNITS は接尾辞 → 秒の換算表。
const TIMEOUT_UNITS = { s: 1, m: 60, h: 3600, d: 86400 };
function timeoutSeconds(stmt) {
  const tokens = stmt.trim().split(/\s+/);
  if (tokens[0] !== 'timeout') return null;
  let i = 1;
  let killAfter = 0;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    // -k/--kill-after consumes the next token as its value (or carries it
    // attached, `--kill-after=9`); -s/--signal likewise; every other
    // option stands alone. The kill-after seconds are WORST CASE too: a
    // TERM-ignoring process runs duration + kill-after before KILL lands.
    //
    // 日本語
    // -k/--kill-after は次のトークンを値として消費する（`--kill-after=9` のように連結もありうる）。
    // -s/--signal も同様に次を消費し、それ以外のオプションは単独。kill-after の秒数も最悪値として
    // 数える: TERM を無視するプロセスは KILL が届くまで 時間 + kill-after 動く。
    let value;
    if (/^--?(kill-after|k)$/.test(tokens[i])) {
      value = tokens[i + 1];
      i += 2;
    } else if (/^--kill-after=\S+$/.test(tokens[i])) {
      value = tokens[i].split('=')[1];
      i += 1;
    } else {
      i += /^--?(signal|s)$/.test(tokens[i]) ? 2 : 1;
      continue;
    }
    const k = value?.match(/^(\d+(?:\.\d+)?)([smhd])?$/);
    if (k) killAfter = Number(k[1]) * (TIMEOUT_UNITS[k[2]] ?? 1);
  }
  const m = tokens[i]?.match(/^(\d+(?:\.\d+)?)([smhd])?$/);
  return m ? Number(m[1]) * (TIMEOUT_UNITS[m[2]] ?? 1) + killAfter : null;
}

// The statement with quoted spans blanked out, for questions about SHELL
// syntax (redirections): a `>` inside a warning message is message text,
// and matching it reddened semantics-preserving rewordings — the opposite
// of what the annotation pins are for.
//
// 日本語
// 引用符で囲まれた範囲を空白で塗りつぶした文。シェル構文（リダイレクトなど）についての判定用。
// 警告メッセージ内の `>` はメッセージの文字であり、それにマッチさせると意味を変えない言い換えで
// テストが赤くなっていた——注釈（annotation）の検証の目的とは正反対である。
// 【補足】文字数（オフセット）を保ったまま塗りつぶすので、元の文字列と位置を対応させられる。
function outsideQuotes(stmt) {
  let out = '';
  let quote = null;
  for (const c of stmt) {
    if (quote) {
      if (c === quote) quote = null;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      out += ' ';
      continue;
    }
    out += c;
  }
  return out;
}

// The statement with its single-quoted spans blanked — for asking what
// bash still EXPANDS there: single quotes are inert, but double-quoted
// spans stay live, because bash executes `"$(…)"` while building argv.
//
// 日本語
// シングルクォートの範囲だけを塗りつぶした文。bash がそこで何をまだ「展開」するかを問うためのもの:
// シングルクォート内は不活性だが、ダブルクォート内は生きている。bash は引数（argv）を組み立てる
// 際に `"$(…)"` を実行するからだ。
function outsideSingleQuotes(stmt) {
  let out = '';
  let quote = null;
  for (const c of stmt) {
    if (quote === "'") {
      if (c === "'") quote = null;
      out += ' ';
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else out += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      out += ' ';
      continue;
    }
    out += c;
  }
  return out;
}

// Expansion syntax bash EXECUTES while building argv — command
// substitution, backticks, and process substitution in either direction.
// `<(` carries no `>`, so the redirect pin cannot see a payload hidden in
// it, and a `$(…)` in the guard's own message runs while the annotation
// is still visibly emitted.
//
// 日本語
// bash が引数を組み立てる際に「実行」する展開構文: コマンド置換 `$(…)`、バッククォート、
// 両方向のプロセス置換 `<(…)` `>(…)`。`<(` には `>` が含まれないのでリダイレクトの検証には
// 見えず、ガード自身のメッセージ内の `$(…)` は、注釈が見かけ上きちんと出力されている間に実行されてしまう。
const RUNTIME_EXPANSION = /\$\(|`|<\(|>\(/;

// The shell separator alphabet for QUOTE-BLIND questions (the guard walk
// below). rawStatementsOf's char loop mirrors the same alphabet quote-
// aware — the two encodings are NOT shared and must stay in sync; they
// drifted once before, and a pin whose model of bash depends on which
// function you ask is not a model.
//
// 日本語
// 引用符を考慮しない判定（下のガードの走査）用のシェル区切り文字の集合。rawStatementsOf の
// 1 文字ずつのループは、同じ集合を引用符を考慮して再現している——2 つの表現は共有されて
// おらず、同期を保たなければならない。以前一度ずれたことがあり、どの関数に聞くかで bash の
// 解釈が変わるようなモデルはモデルとは言えない。
// 【補足】`(?<!>)&(?!>)` は「前後が > でない &」（2>&1 や &> のリダイレクトを除外）という否定先読み・後読み。
const SEPARATORS = /(\|\||&&|;|\||(?<!>)&(?!>))/;

// Does this statement reach its command through sudo? The wrappers stack
// (`timeout 280 sudo -n apt-get …`), so walk the same prefix unwrapCommand
// walks and look for sudo anywhere along it — requiring it FIRST would red
// a legitimately bounded install.
//
// 日本語
// この文は sudo 経由でコマンドに到達するか。ラッパーは積み重なる（`timeout 280 sudo -n apt-get …`）
// ので、unwrapCommand と同じ順で接頭辞を辿り、途中のどこかに sudo があるかを見る——sudo が
// 先頭であることを要求すると、正当に時間制限を付けたインストールが赤くなってしまう。
function runsThroughSudo(stmt) {
  let out = stmt.trim();
  for (;;) {
    if (/^sudo\b/.test(out)) return true;
    const next = stripPrefixLayer(out);
    if (next === out) return false;
    out = next;
  }
}

// Is this statement a real apt-get invocation, or a mention of one? A
// `command -v apt-get` probe names it without running it; anything else
// that reaches apt-get — behind any wrapper, in any group — runs it.
//
// 日本語
// この文は apt-get の実際の呼び出しか、単なる言及か。`command -v apt-get` という存在確認は
// 名前を出すだけで実行しない。それ以外で apt-get に到達するもの——どのラッパーの後ろでも、
// どのグループ内でも——は実行する。
function isAptGet(stmt) {
  const bare = unwrapCommand(stmt.replace(/^[\s({]+/, ''));
  return /^apt-get\b/.test(bare);
}

// The commands on one logical line, with grouping punctuation removed: a
// subshell-wrapped `(exit 1)` is an exit like any other, and it gives its
// enclosing if/elif/else branch the same status. A single `&` separates
// statements too — `sleep 1 & exit 1` is two commands.
// QUOTE-AWARE, like the line scanner: a `;` inside a warning message is
// message text, and splitting on it tore an `echo '…; …' > /dev/null` into
// fragments where the redirect no longer belonged to any echo — so the
// annotation pins never saw it.
//
// 日本語
// 1 つの論理行に含まれるコマンドを、グループ化の記号を除いて返す。サブシェルで包まれた
// `(exit 1)` も他と同じ exit であり、それを囲む if/elif/else 分岐に同じ終了ステータスを与える。
// 単独の `&` も文を区切る——`sleep 1 & exit 1` は 2 つのコマンドである。
// 行の走査と同様に引用符を考慮する: 警告メッセージ内の `;` はメッセージの文字であり、そこで
// 分割すると `echo '…; …' > /dev/null` が断片に裂け、リダイレクトがどの echo にも属さなくなって
// 注釈の検証がそれを見逃していた。
function rawStatementsOf(line) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      // A backslash-escaped quote inside double quotes is literal text,
      // not the string's end — closing there re-opens a phantom quote that
      // swallows every separator after it. Single quotes have no escapes.
      // Mirrors logicalLinesOf's double-quote rule.
      //
      // 日本語
      // ダブルクォート内でバックスラッシュでエスケープされた引用符は文字であり、文字列の終わりでは
      // ない——そこで閉じてしまうと存在しない引用符が開き、以降の区切りをすべて飲み込む。
      // シングルクォートにはエスケープが無い。logicalLinesOf のダブルクォートの規則と同じ。
      if (quote === '"' && c === '\\' && i + 1 < line.length) {
        cur += c + line[++i];
        continue;
      }
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    const two = line.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      parts.push(cur);
      cur = '';
      i++;
      continue;
    }
    // `&` separates statements, EXCEPT in a redirection: `2>&1` (preceded
    // by `>`) and bash's `&>file` (followed by `>`). Splitting on the
    // latter tore `echo '::warning::…' &> /dev/null` into a clean echo and
    // an unchecked `> /dev/null`, so the annotation pins never saw the
    // redirect that silenced it.
    //
    // 日本語
    // `&` は文を区切るが、リダイレクト内では区切らない: `2>&1`（直前が `>`）と bash の
    // `&>file`（直後が `>`）。後者で分割していたため `echo '::warning::…' &> /dev/null` が
    // 問題の無い echo と検査されない `> /dev/null` に裂け、注釈を黙らせたリダイレクトを
    // 検証が見逃していた。
    if (
      c === ';' ||
      c === '|' ||
      (c === '&' && line[i - 1] !== '>' && line[i + 1] !== '>')
    ) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return (
    parts
      // Keyword boundaries only where no quoting is in play — inside a
      // message, `then` is a word.
      // キーワード境界での分割は引用符が無い部分でのみ行う——メッセージ内の `then` はただの単語。
      .flatMap((p) =>
        /['"]/.test(p) ? [p] : p.split(/\bthen\b|\belse\b|\bdo\b|\bfi\b/),
      )
      .map((x) => x.replace(/^[\s({]+/, '').replace(/[\s)}]+$/, ''))
      .filter(Boolean)
  );
}

// The same statements with their wrappers stripped. Split and unwrap are
// separate because some questions are about the wrapper itself — "does this
// install run through sudo?" cannot be asked of a statement sudo has
// already been removed from.
//
// 日本語
// 同じ文から、ラッパーを取り除いたもの。分割と取り除きを分けているのは、ラッパー自体についての
// 問いがあるから——「このインストールは sudo 経由か」は、既に sudo を取り除いた文には問えない。
function statementsOf(line) {
  return rawStatementsOf(line).map(unwrapCommand).filter(Boolean);
}

// Does this `set` enable errexit? Any position, any spelling — `set -e`,
// clustered `set -euo pipefail`, `set -u -e`, `set -o errexit`,
// `set -o pipefail -e`. `set +e` DISABLES it and must not match, and
// `--` ends option parsing: `set -- -e` assigns `-e` as a positional
// parameter, it does not enable errexit.
//
// 日本語
// この `set` は errexit（エラーで即終了する -e モード）を有効にするか。位置も綴りも問わない——
// `set -e`、まとめた `set -euo pipefail`、`set -u -e`、`set -o errexit`、`set -o pipefail -e`。
// `set +e` は無効化なので一致してはならず、`--` はオプション解析の終わりを示す:
// `set -- -e` は `-e` を位置パラメータとして代入するだけで、errexit は有効にならない。
// 【補足】errexit が有効だとガード付きでない失敗でステップが止まり、advisory（警告のみ）でなくなるため検出する。
function enablesErrexit(stmt) {
  return /^set\b.*?(\s-\w*e\w*|\s-o\s+errexit)(\s|$)/.test(
    stmt.split(/\s--(?:\s|$)/)[0],
  );
}

// Whether one install argument names the EXACT package: apt's documented
// `pkg=version` and `pkg:arch` qualifications install that package and
// nothing else — rejecting them reddened a version-pinned install of the
// very same package. Near-misses stay caught: `powerline-tmux=1.0` starts
// with neither `tmux=` nor `tmux:`.
//
// 日本語
// インストール引数の 1 つが「その」パッケージを正確に指しているか。apt の公式な
// `pkg=version` と `pkg:arch` の修飾は、そのパッケージだけをインストールする——これを拒否すると、
// まさに同じパッケージをバージョン固定でインストールする場合に赤くなっていた。紛らわしいものは
// 引き続き検出する: `powerline-tmux=1.0` は `tmux=` でも `tmux:` でも始まらない。
function isPackageToken(token, pkg) {
  return (
    token === pkg || token.startsWith(`${pkg}=`) || token.startsWith(`${pkg}:`)
  );
}

// Whether this argv-ish line installs the EXACT package, as a whole token:
// `\btmux` matches across a hyphen, so `powerline-tmux` satisfied a \b
// anchor while installing no tmux binary at all.
//
// 日本語
// この（argv 風の）行が、正確にそのパッケージを独立したトークンとしてインストールするか。
// `\btmux` はハイフンをまたいで一致するので、`powerline-tmux` が \b アンカーを満たしてしまい、
// tmux のバイナリを全くインストールしていないのに合格していた。
function installsPackage(line, pkg) {
  // Against the install STATEMENT's own arguments: matching the whole
  // logical line let a package dropped from the install survive as long as
  // its bare token appeared anywhere else on that line — in the guard's
  // warning message, for instance.
  //
  // 日本語
  // インストール文自身の引数に対して判定する。論理行全体と照合すると、インストールから外された
  // パッケージも、その行のどこか（例えばガードの警告メッセージ内）に単語として残っている限り合格してしまっていた。
  return statementsOf(line).some(
    (stmt) =>
      isAptGet(stmt) &&
      /^apt-get\s+install\b/.test(unwrapCommand(stmt)) &&
      unwrapCommand(stmt)
        .split(/\s+/)
        .some((t) => isPackageToken(t, pkg)),
  );
}

// Flags that make `apt-get install` exit 0 having installed NOTHING — the
// quietest failure of all: the step stays green, no warning fires, and the
// real-tmux suite skips inside the required check.
//
// 日本語
// `apt-get install` を「何もインストールせずに」終了コード 0 で終わらせるフラグ——最も静かな
// 失敗である: ステップは緑のまま、警告も出ず、実 tmux のテストは必須チェックの中でスキップされる。
const NO_OP_INSTALL_FLAGS = new Set([
  '-s',
  '--simulate',
  '--just-print',
  '--dry-run',
  '--recon',
  '--no-act',
  '--download-only',
  '-d',
  '--print-uris',
  // The short forms of --help and --version: apt PRINTS and exits 0
  // without installing anything, from any argument position.
  // --help と --version の短縮形: apt は表示して終了コード 0 で終わり、何もインストールしない。
  // 引数のどの位置にあっても同じ。
  '-h',
  '-v',
]);

// The same no-op modes reachable through apt's generic option override:
// `-o APT::Get::Simulate=true` is exactly what `-s` sets, and the token
// blacklist above cannot see it.
//
// 日本語
// 同じ「何もしない」モードに、apt の汎用オプション上書きでも到達できる:
// `-o APT::Get::Simulate=true` は `-s` が設定するものと全く同じで、上のトークンの禁止リストでは見えない。
const NO_OP_INSTALL_OPTION =
  /(-o|--option)[\s=]*(APT::Get::)?(Simulate|Just-Print|Download-Only|Print-URIs|No-Act|Recon)\s*=\s*(true|1|yes|on|with|enable)/i;

// The same no-op modes as long options with a value (`--simulate=yes`), and
// the two flags that make apt print and exit without installing anything.
//
// 日本語
// 同じ「何もしない」モードを値付きの長いオプション（`--simulate=yes`）で書いたもの、
// および apt に表示だけさせて何もインストールせず終了させる 2 つのフラグ（--version / --help）。
const NO_OP_INSTALL_LONG =
  /--(simulate|just-print|dry-run|recon|no-act|download-only|print-uris)(=(true|1|yes|on)|\b)|--(version|help)\b/i;

// The same no-op modes hidden in apt's getopt short-flag clustering — the
// shipped step's own `-qq` (= `-q -q`) proves apt parses clusters, so
// `-qs` is `-q -s`: simulate, exit 0, nothing installed. apt-get install
// uses the short letters s/d for nothing but simulate/download-only, and
// package arguments never start with `-`.
//
// 日本語
// 同じ「何もしない」モードが、apt の getopt による短いフラグのまとめ書きに隠れている場合——
// 出荷されたステップ自身の `-qq`（= `-q -q`）が apt がまとめ書きを解釈する証拠なので、
// `-qs` は `-q -s`、つまりシミュレートして終了コード 0、何もインストールしない。apt-get install は
// 短い文字 s/d をシミュレート／ダウンロードのみ以外に使わず、パッケージ引数は `-` で始まらない。
const NO_OP_INSTALL_CLUSTER = /^-\w*[sd]\w*$/;

// The only env assignments that may qualify an apt call: DEBIAN_FRONTEND
// and the locale variables change how apt prompts and prints, never WHAT
// it installs. Anything else rides the prefix the NO_OP checks cannot see.
//
// 日本語
// apt の呼び出しに付けてよい環境変数代入はこれだけ: DEBIAN_FRONTEND とロケール変数は、apt の
// 問い合わせ方や表示を変えるだけで、「何を」インストールするかは決して変えない。それ以外は
// NO_OP の検査から見えない接頭辞に乗ってしまう。
const SAFE_APT_ENV = /^(DEBIAN_FRONTEND|LC_ALL|LANG)=/;

// Statements that HARD-FAIL the step, so nothing may BE one. `exit` and
// `false` were the known pair; `return` and `exec` are the same family
// under the runner's `bash -e` — `return 0` errors outside a function and
// `-e` makes that fatal before the first branch runs, `exec true` replaces
// the shell — and either one leaves the required check green with nothing
// installed and not even the else-branch warning emitted. The argument
// does not save it: `exit $?` exits 0 at step top (the prior status) and
// `exit foo` errors to a status continue-on-error absorbs — both silent.
//
// 日本語
// ステップを強制的に失敗させる文。どの文もこれであってはならない。`exit` と `false` は既知の組。
// `return` と `exec` もランナーの `bash -e` の下では同類である——`return 0` は関数の外では
// エラーになり、-e がそれを最初の分岐の前で致命的にする。`exec true` はシェル自体を置き換える——
// どちらも、何もインストールせず else 分岐の警告すら出さないまま必須チェックを緑にしてしまう。
// 引数があっても救われない: `exit $?` はステップ先頭では直前のステータスである 0 で終了し、
// `exit foo` は continue-on-error が吸収するステータスのエラーになる——どちらも静かに失敗する。
const HARD_FAIL = /^(exit(\s.*)?|false|return(\s.*)?|exec(\s.*)?)$/;

// The only statements a branch body may execute: the apt calls, the
// guard/fallback echoes, and the three already-installed probes (each
// pinned as an invocation elsewhere). Anything else there executes
// unpinned — a wrapper-shadowing function, a budget-eating sleep, an EXIT
// trap, a self-kill — silent, green, unannotated. `(\s|$)` after the probe
// flags: `tmux -V(` is a function definition, not a probe.
//
// 日本語
// 分岐の本体で実行してよいのはこれらの文だけ: apt の呼び出し、ガード／フォールバックの echo、
// 3 つの「インストール済みか」の確認（それぞれ別の箇所で呼び出しとして固定済み）。それ以外は
// 検証されないまま実行される——ラッパーを隠す関数定義、予算を食い潰す sleep、EXIT トラップ、
// 自分自身の kill——いずれも静かで、緑で、注釈も無い。確認フラグの後の `(\s|$)`:
// `tmux -V(` は関数定義であって確認ではない。
const BRANCH_STATEMENT =
  /^(apt-get\s+(update|install)\b|echo\b|(tmux|zip|unzip)\s+-(V|v)(\s|$))/;

// A branch condition that can be satisfied without the tools it claims to
// test: a literal constant, or bash's null command `:` (status 0 always).
//
// 日本語
// 検査対象のツールが無くても成立してしまう分岐条件: リテラル定数、または bash の null コマンド
// `:`（常にステータス 0）。例: `command -v tmux || true`。
function hasForcingTerm(line) {
  return /(^|[\s;&|(])(\|\|\s*(true|:)|&&\s*false)(\s|;|$)/.test(line);
}

// A constant as the condition's COMMAND — `elif true && …`, `if :; then`,
// `if command -v tmux; true; then` (the condition list's status is the
// LAST command's). Command position is the first word of each &&/||/;
// segment, after env assignments and the condition keyword: matching any
// whitespace position caught `sudo -n true` — the passwordless-sudo probe,
// where `true` is an ARGUMENT of sudo — and reddened a semantics-
// preserving rewording of the shipped elif. Split the QUOTE-BLANKED line,
// like the rest of this file: a separator inside a quoted word is text.
//
// 日本語
// 条件の「コマンド」として定数が使われていないか——`elif true && …`、`if :; then`、
// `if command -v tmux; true; then`（条件リストのステータスは最後のコマンドのもの）。コマンド位置とは、
// 環境変数代入と条件キーワードの後の、&&/||/; で区切った各部分の最初の単語。空白の後ならどこでも
// 一致させると `sudo -n true`——パスワード不要の sudo かの確認で、`true` は sudo の「引数」——を
// 誤検出し、出荷済みの elif の意味を変えない言い換えを赤くしていた。このファイルの他の箇所と同様、
// 引用符を塗りつぶした行を分割する: 引用符内の区切り文字はただの文字。
function hasConstantCommand(line) {
  return outsideQuotes(line)
    .split(/&&|\|\||;/)
    .some((segment) =>
      /^(true|false|:)(\s|$)/.test(
        segment
          .trim()
          .replace(/^(if|elif|while|until)\s+/, '')
          .replace(/^(\w+=\S+\s+)+/, ''),
      ),
    );
}

// The helpers above are the ORACLE every pin below reasons through: if
// they mismodel bash, the pins describe a script nothing runs. Each rule
// here was learned from a mutation that escaped an earlier version.
//
// 日本語
// 上のヘルパー群は、以下のすべての検証が拠り所にする「判定基準（oracle）」である。もし bash の
// モデル化を誤れば、検証は実際には誰も実行しないスクリプトを記述していることになる。ここの各規則は、
// 以前の版をすり抜けた変異（mutation: わざと壊した入力）から学んだもの。
describe('the bash model these pins run on', () => {
  it('builds logical lines the way bash does', () => {
    // Continuations: only an ODD run of trailing backslashes continues.
    // `\<newline>` is removed; the space BEFORE the backslash survives.
    //
    // 日本語
    // 継続: 末尾のバックスラッシュが奇数個のときだけ継続する。
    // `\<改行>` は取り除かれ、バックスラッシュの「前」の空白は残る。
    expect(logicalLinesOf('echo a \\\nb')).toEqual(['echo a b']);
    expect(logicalLinesOf('echo a \\\\\nexit 1')).toEqual([
      'echo a \\\\',
      'exit 1',
    ]);
    // A comment never continues, whatever it ends with.
    // コメントは末尾が何であっても継続しない。
    expect(logicalLinesOf('# note \\\nexit 1')).toEqual(['exit 1']);
    // A `#` opens a comment after whitespace or a metacharacter, and is
    // literal inside quotes.
    //
    // 日本語
    // `#` は空白やメタ文字の後でコメントを開始し、引用符内では文字そのもの。
    expect(logicalLinesOf('echo hi;#note')).toEqual(['echo hi;']);
    expect(logicalLinesOf("echo '::warning::a # b' && exit 1")).toEqual([
      "echo '::warning::a # b' && exit 1",
    ]);
    // A quoted string spanning a newline folds into one logical line, as
    // bash does (the model joins the fold with a space).
    //
    // 日本語
    // 改行をまたぐ引用符付き文字列は、bash と同様 1 つの論理行に畳み込む（モデルは空白で結合する）。
    expect(logicalLinesOf("echo 'a\nb'")).toEqual(["echo 'a b'"]);
    // An incomplete LIST continues: a trailing `&&`, `||`, or bare `|`
    // joins the next physical line; a trailing `&` backgrounds, no join.
    //
    // 日本語
    // 未完了のリストは継続する: 末尾の `&&`、`||`、パイプ `|` は次の物理行と結合する。
    // 末尾の `&` はバックグラウンド実行で、結合しない。
    expect(logicalLinesOf('echo a &&\nexit 1')).toEqual(['echo a && exit 1']);
    expect(logicalLinesOf('echo a ||\nexit 1')).toEqual(['echo a || exit 1']);
    expect(logicalLinesOf('echo a |\nwc -c')).toEqual(['echo a | wc -c']);
    expect(logicalLinesOf('sleep 1 &\nexit 1')).toEqual([
      'sleep 1 &',
      'exit 1',
    ]);
  });

  it('splits statements on real separators only', () => {
    expect(statementsOf('sleep 1 & exit 1')).toEqual(['sleep 1', 'exit 1']);
    // Redirections are not separators, in either spelling.
    // リダイレクトは、どちらの綴り（2>&1 / &>）でも区切りではない。
    expect(statementsOf('cmd > /dev/null 2>&1 && next')).toEqual([
      'cmd > /dev/null 2>&1',
      'next',
    ]);
    expect(statementsOf("echo '::warning::x' &> /dev/null")).toEqual([
      "echo '::warning::x' &> /dev/null",
    ]);
    // A `;` inside a message is message text.
    // メッセージ内の `;` はメッセージの文字。
    expect(statementsOf("echo 'a; b'")).toEqual(["echo 'a; b'"]);
    // Grouping punctuation comes off: a subshell's exit is an exit.
    // グループ化の記号は取り除く: サブシェル内の exit も exit である。
    expect(statementsOf('if [ x ]; then (exit 1); fi')).toEqual([
      'if [ x ]',
      'exit 1',
    ]);
    // A backslash-escaped quote inside double quotes is literal text, not
    // the string's end — closing there re-opens a phantom quote that
    // swallowed every separator after it.
    //
    // 日本語
    // ダブルクォート内でバックスラッシュでエスケープされた引用符は文字であり、文字列の終わりでは
    // ない——そこで閉じると存在しない引用符が開き、以降の区切りをすべて飲み込んでいた。
    expect(statementsOf('echo "a\\" b" && rm -rf x')).toEqual([
      'echo "a\\" b"',
      'rm -rf x',
    ]);
  });

  // 【補足】sudo / timeout / time / 環境変数代入などのラッパーを剥がして、下にある本当のコマンドを得られること。
  it('sees through wrappers to the command underneath', () => {
    expect(unwrapCommand('sudo -n apt-get install -y tmux')).toBe(
      'apt-get install -y tmux',
    );
    expect(unwrapCommand('timeout --signal=KILL 5 apt-get update')).toBe(
      'apt-get update',
    );
    expect(unwrapCommand('time sudo apt-get update')).toBe('apt-get update');
    // Nested wrappers with wrapper options, all stripped in one pass.
    // オプション付きの入れ子のラッパーも、1 回の呼び出しですべて取り除く。
    expect(unwrapCommand('timeout -k 1 5 sudo apt-get update')).toBe(
      'apt-get update',
    );
    expect(unwrapCommand('DEBIAN_FRONTEND=noninteractive apt-get update')).toBe(
      'apt-get update',
    );
    // A MENTION is not an invocation.
    // 言及は呼び出しではない。
    expect(isAptGet('command -v apt-get')).toBe(false);
    expect(isAptGet('( sudo apt-get install -y tmux')).toBe(true);
  });

  // 【補足】errexit を有効にするあらゆる綴りを検出し、無効化（+e）や `--` 後の -e は検出しないこと。
  it('detects errexit in every spelling, and only when enabled', () => {
    for (const on of [
      'set -e',
      'set -euo pipefail',
      'set -u -e',
      'set -o errexit',
      'set -o pipefail -e',
      'set -o nounset -o errexit',
    ]) {
      expect(enablesErrexit(on), on).toBe(true);
    }
    for (const off of ['set +e', 'set -u', 'set -o pipefail', 'set -- -e']) {
      expect(enablesErrexit(off), off).toBe(false);
    }
  });

  // 【補足】パッケージ名は引数トークン全体で照合すること（tmuxinator や powerline-tmux は tmux ではない）。
  it('matches packages as whole install arguments', () => {
    expect(installsPackage('sudo apt-get install -y tmux zip', 'tmux')).toBe(
      true,
    );
    expect(installsPackage('sudo apt-get install -y tmuxinator', 'tmux')).toBe(
      false,
    );
    expect(
      installsPackage('sudo apt-get install -y powerline-tmux', 'tmux'),
    ).toBe(false);
    // apt's qualification forms install the exact package; a near-miss
    // keeps failing under them too.
    //
    // 日本語
    // apt の修飾形式（=バージョン、:アーキテクチャ）は正確にそのパッケージをインストールする。
    // 紛らわしい名前は修飾形式でも引き続き不一致になる。
    expect(
      installsPackage('sudo apt-get install -y tmux=1:3.5-1build1', 'tmux'),
    ).toBe(true);
    expect(installsPackage('sudo apt-get install -y tmux:amd64', 'tmux')).toBe(
      true,
    );
    expect(
      installsPackage('sudo apt-get install -y powerline-tmux=1.0', 'tmux'),
    ).toBe(false);
    // Not from the guard's message, only from the install's arguments.
    // ガードのメッセージからではなく、インストール文の引数からのみ判定する。
    expect(
      installsPackage(
        "apt-get install -y zip || echo '::warning::tmux'",
        'tmux',
      ),
    ).toBe(false);
  });

  // 【補足】`|| true` / `|| :` / `&& false` で強制的に成立（または不成立）させた条件を見抜くこと。
  it('knows a forced condition, `:` included', () => {
    expect(hasForcingTerm('if command -v tmux || true; then')).toBe(true);
    expect(hasForcingTerm('if command -v tmux || :; then')).toBe(true);
    expect(hasForcingTerm('if command -v tmux && false; then')).toBe(true);
    expect(hasForcingTerm('if command -v tmux > /dev/null 2>&1; then')).toBe(
      false,
    );
  });

  // 【補足】シェル構文の判定前に引用符内を塗りつぶすこと。
  it('blanks quoted spans before asking about shell syntax', () => {
    // A `>` inside a message is text; the one outside is a redirection.
    // メッセージ内の `>` は文字、外側の `>` はリダイレクト。
    expect(outsideQuotes("echo '::warning::a > b'")).not.toMatch(/>/);
    expect(outsideQuotes("echo '::warning::a' > /dev/null")).toMatch(/>/);
  });

  // 【補足】ラッパーや環境変数代入が何層あっても、途中の sudo を見つけること。
  it('finds sudo at any wrapper layer, env assignments included', () => {
    expect(runsThroughSudo('timeout 140 sudo -n apt-get update')).toBe(true);
    expect(
      runsThroughSudo('FOO=1 nice -n 10 BAR=2 sudo apt-get install -y tmux'),
    ).toBe(true);
    expect(
      runsThroughSudo(
        'timeout 140 DEBIAN_FRONTEND=noninteractive sudo -n apt-get install -y tmux',
      ),
    ).toBe(true);
    expect(runsThroughSudo('timeout 140 apt-get update')).toBe(false);
  });

  // 【補足】timeout の秒数（単位付き・kill-after 込みの最悪値）を正しく読み取ること。
  it('reads a timeout bound in the wrapper grammar', () => {
    expect(timeoutSeconds('timeout 140 apt-get update -qq')).toBe(140);
    expect(timeoutSeconds('timeout 140s apt-get update -qq')).toBe(140);
    expect(timeoutSeconds('timeout 2m apt-get update -qq')).toBe(120);
    // Worst case is duration PLUS kill-after: `timeout -k 9 140` can run
    // 149 s wall against a TERM-ignoring process.
    //
    // 日本語
    // 最悪値は 時間 + kill-after: `timeout -k 9 140` は TERM を無視するプロセスに対して実時間 149 秒動きうる。
    expect(timeoutSeconds('timeout -k 9 140 apt-get update -qq')).toBe(149);
    expect(timeoutSeconds('timeout --kill-after=100 140 apt-get update')).toBe(
      240,
    );
    expect(timeoutSeconds('timeout --signal=KILL 5 apt-get update')).toBe(5);
    expect(timeoutSeconds('timeout 0 apt-get update')).toBe(0);
    expect(timeoutSeconds('apt-get update')).toBe(null);
  });

  // 【補足】`timeout 140 env APT_CONFIG=...` のように奥に埋もれた環境変数代入も集めること。
  it('collects env assignments at every prefix layer', () => {
    expect(
      envAssignmentsOf(
        'timeout 140 env APT_CONFIG=/tmp/sim.conf apt-get install -y tmux',
      ),
    ).toEqual(['APT_CONFIG=/tmp/sim.conf']);
    expect(
      envAssignmentsOf('DEBIAN_FRONTEND=noninteractive apt-get update'),
    ).toEqual(['DEBIAN_FRONTEND=noninteractive']);
    expect(envAssignmentsOf('timeout 140 apt-get update')).toEqual([]);
  });

  // 【補足】定数（true / false / :）は「コマンド位置」にある場合だけ検出する。`sudo -n true` の true は
  // sudo の引数なので検出しない。
  it('anchors a constant condition to command position', () => {
    expect(hasConstantCommand('elif true && command -v apt-get; then')).toBe(
      true,
    );
    expect(hasConstantCommand('if :; then')).toBe(true);
    expect(hasConstantCommand('if command -v tmux; true; then')).toBe(true);
    expect(
      hasConstantCommand('elif sudo -n true && command -v apt-get; then'),
    ).toBe(false);
    expect(
      hasConstantCommand('if command -v tmux > /dev/null 2>&1; then'),
    ).toBe(false);
  });
});

// 【補足】ここから実際の .github/workflows/ci.yml を YAML として読み、test ジョブのステップを検証する。
// INSTALL＝tmux/zip/unzip を apt-get で入れるステップ、PROVISION_ARCHIVES＝apt が使えない場合に
// zip/unzip をユーザー領域に展開して用意するフォールバックステップ。
// 【補足】readFileSync の相対パスはカレントディレクトリ（リポジトリルートで vitest を実行する前提）基準。
describe('ci.yml capture tooling', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const doc = parse(ci);
  const steps = doc.jobs['test'].steps;
  const nameIndex = (name) => steps.findIndex((st) => st.name === name);
  const INSTALL = 'Install tmux and zip tooling';
  const PROVISION_ARCHIVES = 'Provision user-local zip and unzip';

  // 【補足】フォールバックステップが INSTALL の後・テスト実行の前にあり、同じ if 条件、
  // 5 分の時間制限、continue-on-error（失敗してもジョブを止めない）を持つこと。
  it('runs the user-local fallback on the same Linux lane before unit tests', () => {
    const index = nameIndex(PROVISION_ARCHIVES);
    expect(index).toBeGreaterThan(nameIndex(INSTALL));
    expect(index).toBeLessThan(nameIndex('Run tests and generate reports'));
    expect(steps[index].if).toBe(steps[nameIndex(INSTALL)].if);
    expect(steps[index]['timeout-minutes']).toBe(5);
    expect(steps[index]['continue-on-error']).toBe(true);
  });

  // 【補足】PROVISION_ARCHIVES ステップの run を、偽の zip / unzip / sudo / apt-get / dpkg-deb を
  // PATH に置いた bash で実際に実行する（Windows ではスキップ）。パラメータの意味:
  //   hostStatus: ホストの zip/unzip の終了コード（1＝使えない → フォールバックが動く、0＝使える → 何もしない）
  //   brokenTool: 展開した結果、壊れている（-v が失敗する）ツール
  //   status: 期待するステップの終了コード、published: GITHUB_PATH に bin ディレクトリが追記されるか
  // 偽 apt-get は `-o Dir::State::lists=...`（ユーザー領域のパッケージ一覧）付きで update → download の
  // 順に呼ばれることを確認し、偽 dpkg-deb は .deb を展開した体で usr/bin/<tool> を作る。
  // 【補足】`\${2##*/}` の `\$` はテンプレートリテラルの埋め込みにせず、シェル変数展開として残すためのエスケープ。
  it.skipIf(process.platform === 'win32').each([
    { hostStatus: 1, brokenTool: '', status: 0, published: true },
    { hostStatus: 1, brokenTool: 'zip', status: 1, published: false },
    { hostStatus: 1, brokenTool: 'unzip', status: 1, published: false },
    { hostStatus: 0, brokenTool: '', status: 0, published: false },
  ])(
    'provisions archives with host status $hostStatus and broken tool "$brokenTool"',
    ({ hostStatus, brokenTool, status, published }) => {
      const temp = mkdtempSync(join(tmpdir(), 'qwen-zip-ci-test-'));
      try {
        const bin = join(temp, 'bin');
        const githubPath = join(temp, 'github-path');
        mkdirSync(bin);
        writeFileSync(githubPath, '');
        for (const [tool, body] of Object.entries({
          zip: `exit ${hostStatus}`,
          unzip: `exit ${hostStatus}`,
          sudo: 'exit 1',
          'apt-get': `
            test "$3" = -o
            test "$4" = "Dir::State::lists=$PWD/lists"
            shift 4
            case "$*" in
              *' update -qq') touch lists/partial/refreshed ;;
              'download zip unzip')
                test -f lists/partial/refreshed
                touch zip_fixture.deb unzip_fixture.deb ;;
              *) exit 1 ;;
            esac`,
          'dpkg-deb': `
            test "$1" = --extract
            test -f "$2"
            test "$3" = .
            mkdir -p usr/bin
            archive=\${2##*/}
            tool=\${archive%%_*}
            code=0
            if [ "$tool" = '${brokenTool}' ]; then code=1; fi
            printf '#!/bin/sh\nexit %s\n' "$code" > "usr/bin/$tool"
            chmod +x "usr/bin/$tool"`,
        })) {
          writeFileSync(join(bin, tool), `#!/bin/sh -e\n${body}\n`, {
            mode: 0o755,
          });
        }

        const run = steps[nameIndex(PROVISION_ARCHIVES)].run;
        const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', run], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: temp,
            GITHUB_PATH: githubPath,
          },
        });
        expect(result.status, result.stderr).toBe(status);
        const path = readFileSync(githubPath, 'utf8');
        if (published) {
          const binDir = path.trim();
          expect(binDir).toMatch(/\/qwen-zip\.[^/]+\/usr\/bin$/);
          for (const tool of ['zip', 'unzip']) {
            expect(spawnSync(join(binDir, tool), ['-v']).status).toBe(0);
          }
        } else {
          expect(path).toBe('');
        }
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it('installs tmux INSIDE the test job, before the tests run', () => {
    // Whole-file substring pins survive the step moving to another job or
    // below the test step — where the real-tmux suite silently skips, the
    // exact failure mode this file exists to prevent.
    //
    // 日本語
    // ファイル全体に対する部分文字列の検証では、ステップが別ジョブやテストステップより後ろに
    // 移動しても通ってしまう——そこでは実 tmux のテストが黙ってスキップされる、まさにこのファイルが
    // 防ぐために存在する失敗パターンである。
    const install = nameIndex(INSTALL);
    const runTests = nameIndex('Run tests and generate reports');
    expect(install).toBeGreaterThan(-1);
    expect(runTests).toBeGreaterThan(-1);
    expect(install).toBeLessThan(runTests);
    // ...and AFTER the step whose output its `if:` reads. Above it, the
    // output is empty, the condition is false, and the step never runs —
    // the same silent skip, reached by moving rather than editing.
    //
    // 日本語
    // ……かつ、`if:` が参照する出力を作るステップ（ci_profile）より「後」にあること。それより前だと
    // 出力は空で条件は偽になり、ステップは決して実行されない——編集ではなく移動によって生じる、同じ静かなスキップ。
    const profile = steps.findIndex((st) => st.id === 'ci_profile');
    expect(profile, 'no ci_profile step').toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(profile);
    // Over LOGICAL lines (comments cannot satisfy these) and by WHOLE
    // package token: `\btmux` matches across a hyphen, so a refactor to
    // `powerline-tmux` kept the pin green while installing no tmux.
    //
    // 日本語
    // 論理行に対して（コメントではこれらを満たせない）、かつパッケージのトークン単位で検証する:
    // `\btmux` はハイフンをまたいで一致するので、`powerline-tmux` への書き換えで、tmux を
    // インストールしないまま検証が緑のままだった。
    const installLines = logicalLinesOf(steps[install].run);
    for (const pkg of ['tmux', 'zip', 'unzip']) {
      expect(
        // Execution-aware, like the guard walk: a mere MENTION of an
        // install (inside an `echo '::warning::apt-get install tmux …'`)
        // satisfied a containment pin while the guard walker correctly
        // waived it as a message — the two pins disagreeing let a step that
        // installs NOTHING pass both.
        //
        // 日本語
        // ガードの走査と同様に「実行されるか」を考慮する: インストールへの単なる言及
        // （`echo '::warning::apt-get install tmux …'` の中）が包含の検証を満たし、一方でガードの
        // 走査はそれを正しくメッセージとして免除していた——2 つの検証の食い違いにより、何も
        // インストールしないステップが両方を通過できてしまっていた。
        installLines.some(
          (l) =>
            statementsOf(l).some((stmt) => isAptGet(stmt)) &&
            installsPackage(l, pkg),
        ),
        `no apt-get install of the exact package ${pkg}`,
      ).toBe(true);
    }
    // The flags that make it work UNATTENDED: without -y apt-get prompts
    // and fails on a runner with no tty, and without root it cannot write
    // /var/lib/dpkg — both keep every structural pin green while installing
    // nothing. Checked PER install statement, not just the first: splitting
    // the install in two exempted the second from both requirements.
    // The step carries one install chain PER lane: a root branch (root
    // containers have no sudo and need none) and a sudo branch. Each branch
    // must install on ITS OWN — a chain that only lives in one branch
    // leaves the other lane with no tooling and every whole-step pin green.
    //
    // 日本語
    // 無人で動くためのフラグ: -y が無いと apt-get は確認を求め、tty の無いランナーでは失敗する。
    // root 権限が無いと /var/lib/dpkg に書き込めない——どちらも構造の検証を緑に保ったまま何も
    // インストールしない。最初の 1 つだけでなく、インストール文ごとに検査する: インストールを 2 つに
    // 分けると、2 つ目が両方の要件から外れていた。
    // ステップには実行環境（レーン）ごとにインストールの連鎖が 1 つずつある: root 分岐（root の
    // コンテナには sudo が無く、必要もない）と sudo 分岐。各分岐が「単独で」インストールできなければ
    // ならない——片方の分岐にしか無い連鎖では、もう一方のレーンにツールが入らず、ステップ全体に
    // 対する検証はすべて緑のままになる。
    const elifIdxs = installLines
      .map((l, i) => (l.startsWith('elif ') ? i : -1))
      .filter((i) => i > -1);
    const elseLineIdx = installLines.findIndex((l) => l === 'else');
    expect(elifIdxs.length, 'expected the root and sudo install branches').toBe(
      2,
    );
    const statementsBetween = (from, to) =>
      installLines.slice(from + 1, to).flatMap((l) => rawStatementsOf(l));
    // The budget the inner apt bounds must collectively stay under —
    // when the step-level timeout fires there is no `|| echo`, so a chain
    // that can outlast it loses the lane its tooling with no annotation.
    //
    // 日本語
    // 内側の apt の時間制限の合計が下回らなければならない予算。ステップ単位のタイムアウトが発火した
    // ときは `|| echo` が実行されないので、それより長く続きうる連鎖は、注釈も無いままそのレーンの
    // ツールを失わせる。
    const stepBudget = steps[install]['timeout-minutes'] * 60;
    const branches = [
      {
        name: 'root',
        statements: statementsBetween(elifIdxs[0], elifIdxs[1]),
        throughSudo: false,
      },
      {
        name: 'sudo',
        statements: statementsBetween(elifIdxs[1], elseLineIdx),
        throughSudo: true,
      },
    ];
    for (const branch of branches) {
      const installStatements = branch.statements.filter((stmt) =>
        /^apt-get\s+install\b/.test(unwrapCommand(stmt)),
      );
      // EXACTLY one per branch: an always-failing `apt-get install`
      // prefixed in the same && chain short-circuits the real install, and
      // every per-statement pin binds to a statement on the line — none of
      // them sees the skip.
      //
      // 日本語
      // 分岐ごとに「ちょうど 1 つ」: 必ず失敗する `apt-get install` を同じ && 連鎖の前に付けると
      // 本物のインストールが短絡（short-circuit）で飛ばされるが、文ごとの検証はいずれも行内の
      // どれかの文に当てはまるため、どれもその飛ばしに気付かない。
      expect(
        installStatements.length,
        `${branch.name} branch: expected exactly one apt-get install`,
      ).toBe(1);
      // WHICH packages too: the step-wide pin above is satisfied when ONE
      // branch installs all three and the other installs nothing — and
      // each branch must install on ITS OWN.
      //
      // 日本語
      // 「どの」パッケージかも検査する: 上のステップ全体の検証は、片方の分岐が 3 つ全部を入れ、
      // もう片方が何も入れなくても満たされてしまう——各分岐が単独でインストールしなければならない。
      for (const pkg of ['tmux', 'zip', 'unzip']) {
        expect(
          installStatements.some((s) =>
            unwrapCommand(s)
              .split(/\s+/)
              .some((t) => isPackageToken(t, pkg)),
          ),
          `${branch.name} branch does not install ${pkg}`,
        ).toBe(true);
      }
      for (const stmt of installStatements) {
        expect(unwrapCommand(stmt).split(/\s+/), stmt).toContain('-y');
        // The sudo branch runs through sudo, in any of its spellings and
        // behind any other wrapper: `sudo -n apt-get` is the sibling
        // workflow's convention and `timeout 140 sudo -n apt-get` is what a
        // bounded install looks like. Requiring sudo FIRST would red both.
        // The root branch must NOT: root lanes may ship no sudo binary, so
        // a sudo-wrapped chain there exits 127, the guard fires, and
        // nothing installs.
        //
        // 日本語
        // sudo 分岐は、どの綴りでも、他のどのラッパーの後ろでも sudo 経由で実行すること:
        // `sudo -n apt-get` は兄弟ワークフローの慣習であり、`timeout 140 sudo -n apt-get` が
        // 時間制限付きインストールの形である。sudo を先頭に要求すると両方が赤くなる。
        // root 分岐は sudo を使ってはならない: root のレーンには sudo バイナリが無いことがあり、
        // そこで sudo 付きの連鎖は 127（コマンドが見つからない）で終了し、ガードが発火して何も入らない。
        expect(
          runsThroughSudo(stmt),
          `${branch.name} branch: ${stmt} sudo expectation`,
        ).toBe(branch.throughSudo);
        expect(NO_OP_INSTALL_OPTION.test(stmt), `${stmt} simulates`).toBe(
          false,
        );
        expect(NO_OP_INSTALL_LONG.test(stmt), `${stmt} installs nothing`).toBe(
          false,
        );
      }
      // The index refresh the install depends on: without it a stale list
      // fails the install on a runner whose image is a few days old — and
      // it must come FIRST in the branch, or the install still reads the
      // stale list. Same sudo shape as the branch's install: without root
      // (or sudo) it cannot write the package lists it exists to refresh.
      //
      // 日本語
      // インストールが依存するパッケージ一覧の更新（apt-get update）: これが無いと、イメージが
      // 数日古いランナーでは古い一覧のせいでインストールが失敗する——しかも分岐の「最初」に
      // なければならず、そうでないとインストールは古い一覧を読んでしまう。sudo の扱いは分岐の
      // インストールと同じ: root（または sudo）でなければ、更新対象のパッケージ一覧に書き込めない。
      const updateStatements = branch.statements.filter((stmt) =>
        /^apt-get\s+update\b/.test(unwrapCommand(stmt)),
      );
      expect(
        updateStatements.length,
        `${branch.name} branch: expected one apt-get update`,
      ).toBe(1);
      expect(
        branch.statements.indexOf(updateStatements[0]),
        `${branch.name} branch: apt-get update must come before the install`,
      ).toBeLessThan(branch.statements.indexOf(installStatements[0]));
      expect(
        runsThroughSudo(updateStatements[0]),
        `${branch.name} branch: ${updateStatements[0]} sudo expectation`,
      ).toBe(branch.throughSudo);
      // Each apt call is wrapped in its OWN timeout — `unwrapCommand`
      // strips it, so ask the RAW statement — and the branch's bounds
      // together stay under the step budget, or the guard never runs.
      //
      // 日本語
      // 各 apt 呼び出しはそれぞれ「自分の」timeout で包まれていること——`unwrapCommand` はそれを
      // 取り除いてしまうので、生の文に問い合わせる——そして分岐内の制限時間の合計はステップの
      // 予算を下回ること。そうでなければガードは決して実行されない。
      let innerTotal = 0;
      for (const stmt of branch.statements.filter((s) => isAptGet(s))) {
        const bound = timeoutSeconds(
          // See through the env prefix the env pin below allows:
          // `DEBIAN_FRONTEND=noninteractive timeout 140 …` is bounded at
          // 140 exactly like the bare form.
          //
          // 日本語
          // 下の env の検証が許す環境変数接頭辞を透かして見る:
          // `DEBIAN_FRONTEND=noninteractive timeout 140 …` も、接頭辞の無い形と全く同じく 140 秒で制限される。
          stmt.replace(/^(\w+=\S+\s+)+/, ''),
        );
        expect(
          bound,
          `${branch.name} branch: ${stmt} carries no inner bound`,
        ).not.toBeNull();
        // GNU `timeout 0` DISABLES the bound — the command runs unbounded.
        // GNU の `timeout 0` は制限を「無効化」する——コマンドは無制限に実行される。
        expect(
          bound,
          `${branch.name} branch: ${stmt} bound is zero, which disables it`,
        ).toBeGreaterThan(0);
        innerTotal += bound;
      }
      expect(
        innerTotal,
        `${branch.name} branch: inner bounds outlast the step budget`,
      ).toBeLessThan(stepBudget);
      // The env assignments the unwrap strips ride the prefix no NO_OP
      // check can see: APT_CONFIG pointing at a simulate config turns the
      // install into a no-op with every other pin green. Only variables
      // that cannot change WHAT apt installs may ride there — at any
      // layer, since `timeout 140 env VAR=x apt-get` buries them one in.
      //
      // 日本語
      // unwrap が取り除く環境変数代入は、どの NO_OP 検査からも見えない接頭辞に乗っている:
      // APT_CONFIG がシミュレート用の設定を指すと、他の検証がすべて緑のままインストールが何もしなく
      // なる。そこに乗せてよいのは apt が「何を」インストールするかを変えられない変数だけ——どの層でも。
      // `timeout 140 env VAR=x apt-get` は 1 層奥に埋め込むからである。
      for (const stmt of branch.statements.filter((s) => isAptGet(s))) {
        for (const env of envAssignmentsOf(stmt)) {
          expect(
            SAFE_APT_ENV.test(env),
            `${branch.name} branch: ${env} qualifies ${stmt}`,
          ).toBe(true);
        }
      }
    }
    // Nothing foreign may EXECUTE anywhere in the step: allowlist every
    // statement of every branch body. Nothing else pins the bodies' other
    // statements — `function timeout { :; }` shadows the chain's wrapper
    // into a no-op, `sleep 295` eats the step budget before apt starts,
    // `trap 'rm …' EXIT` defers deletion past a fully green step, and
    // `kill -9 $$` SIGKILLs the runner shell: silent, green, unannotated.
    // (Statements before the `if` and after the `fi` are closed by the
    // boundary pins; the branch conditions are pinned whole, verbatim.)
    //
    // 日本語
    // ステップ内のどこでも、許可されていないものを実行してはならない: すべての分岐本体の全文を
    // 許可リスト（allowlist）で検査する。本体のそれ以外の文を固定するものは他に無い——
    // `function timeout { :; }` は連鎖のラッパーを何もしない関数で隠し、`sleep 295` は apt の開始前に
    // ステップの予算を食い潰し、`trap 'rm …' EXIT` は完全に緑のステップの後まで削除を遅らせ、
    // `kill -9 $$` はランナーのシェルを SIGKILL する: どれも静かで、緑で、注釈も無い。
    // （`if` の前と `fi` の後の文は境界の検証で塞いでおり、分岐条件は全文そのまま固定している。）
    const ifIdx = installLines.findIndex((l) => l.startsWith('if '));
    const fiIdx = installLines.findIndex((l) => l === 'fi');
    const bodies = [
      { name: 'already-installed', from: ifIdx, to: elifIdxs[0] },
      { name: 'root', from: elifIdxs[0], to: elifIdxs[1] },
      { name: 'sudo', from: elifIdxs[1], to: elseLineIdx },
      {
        name: 'else',
        from: elseLineIdx,
        to: fiIdx === -1 ? installLines.length : fiIdx,
      },
    ];
    for (const body of bodies) {
      for (const stmt of statementsBetween(body.from, body.to).map(
        unwrapCommand,
      )) {
        // Subcommand and shape alike: `apt-get remove` is not an install,
        // `echo() {…;}` is not an echo.
        // サブコマンドも形も検査する: `apt-get remove` はインストールではなく、`echo() {…;}` は echo ではない。
        expect(
          BRANCH_STATEMENT.test(stmt),
          `${body.name} branch executes ${stmt}`,
        ).toBe(true);
        // Interior grouping is a function definition or a syntax error —
        // either executes nothing the pins describe. Leading/trailing
        // grouping already came off in the unwrap.
        //
        // 日本語
        // 文の内部のグループ化記号は、関数定義か構文エラーのどちらか——いずれも検証が想定するものを
        // 何も実行しない。先頭・末尾のグループ化記号は unwrap で既に取り除いてある。
        expect(
          outsideQuotes(stmt),
          `${stmt} smuggles grouping into the ${body.name} branch`,
        ).not.toMatch(/[()]/);
        // Expansion syntax bash runs while building argv — including
        // inside the guard's own message: the offending statement IS the
        // allowlisted echo.
        //
        // 日本語
        // bash が引数を組み立てる際に実行する展開構文——ガード自身のメッセージ内も含む:
        // 問題の文そのものが、許可リストに載っている echo なのである。
        expect(
          RUNTIME_EXPANSION.test(outsideSingleQuotes(stmt)),
          `runtime expansion in the ${body.name} branch :: ${stmt}`,
        ).toBe(false);
      }
    }
    // And it must really install: `-s`/`--download-only` and friends exit 0
    // having installed nothing, with no warning — the step stays green while
    // the real-tmux suite skips inside the required check. On the install
    // STATEMENT's own tokens, not the whole logical line: the guard's
    // quoted message shares the line, and a rewording that mentions `-s`
    // in it reddened this pin while the install itself stayed clean.
    //
    // 日本語
    // そして実際にインストールしなければならない: `-s`/`--download-only` などは何もインストール
    // せずに終了コード 0 で終わり、警告も出ない——ステップは緑のまま、実 tmux のテストは必須チェックの
    // 中でスキップされる。論理行全体ではなくインストール文自身のトークンで判定する: ガードの引用符付き
    // メッセージが同じ行にあり、そこで `-s` に言及する言い換えをすると、インストール自体は問題無いのに
    // この検証が赤くなっていた。
    for (const line of installLines) {
      for (const stmt of statementsOf(line)) {
        if (!/^apt-get\s+install\b/.test(stmt)) continue;
        for (const token of stmt.split(/\s+/)) {
          expect(
            NO_OP_INSTALL_FLAGS.has(token) || NO_OP_INSTALL_CLUSTER.test(token),
            `${token} makes the install a no-op :: ${line}`,
          ).toBe(false);
          // A no-op flag smuggled through expansion (`EVIL=--simulate` +
          // `… $EVIL`) is invisible as a literal token — reject the
          // indirection itself; the shipped install takes no variables.
          //
          // 日本語
          // 展開を通じて持ち込まれた「何もしない」フラグ（`EVIL=--simulate` + `… $EVIL`）は
          // リテラルのトークンとしては見えない——間接参照そのものを拒否する。出荷されたインストールは変数を取らない。
          expect(
            /[$`]/.test(token),
            `runtime indirection in install argument :: ${token}`,
          ).toBe(false);
        }
      }
    }
  });

  it('pins the if-condition — it decides whether the step runs on the Linux lane at all', () => {
    // A mutated condition (runner.os flipped, a typo in the skip_ci /
    // ci_profile gates) means the ubuntu lane never installs the tooling:
    // hasTmux is false and the real-tmux suite silently skips inside the
    // required green Test check while every other pin in this file stays
    // green — the exact silent-skip regression this file exists to prevent.
    //
    // 日本語
    // 条件が書き換えられる（runner.os が反転、skip_ci / ci_profile の判定の誤字）と、ubuntu レーンは
    // ツールを一切インストールしない: hasTmux が false になり、このファイルの他の検証がすべて緑の
    // まま、実 tmux のテストが必須の Test チェックの中で黙ってスキップされる——まさにこのファイルが
    // 防ぐために存在する、静かなスキップという退行である。
    const install = steps[nameIndex(INSTALL)];
    // EXACT equality, not containment: `A && (B || true)` still contains
    // every pinned substring while the gate is destroyed.
    //
    // 日本語
    // 包含ではなく完全一致で検証する: `A && (B || true)` は固定したすべての部分文字列を含んだまま、
    // 条件判定を破壊できてしまう。
    expect(install.if.replace(/\s+/g, ' ').trim()).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'full' && runner.os == 'Linux' }}",
    );
  });

  it('keeps the step BOUNDED and ADVISORY — the two step-level keys', () => {
    // The run script's own guards cannot save the check from a step-level
    // failure or a hang. Dropping continue-on-error reds the required Test
    // check when the 5-minute bound fires on a stalled mirror; dropping
    // timeout-minutes lets a dpkg lock block toward the job's 60-minute cap
    // with no test run. Both shipped 3/3 green before this pin.
    //
    // 日本語
    // run スクリプト自身のガードでは、ステップ単位の失敗やハングからチェックを救えない。
    // continue-on-error を外すと、ミラーが止まって 5 分の制限が発火したときに必須の Test チェックが
    // 赤くなる。timeout-minutes を外すと、dpkg のロックがジョブの 60 分の上限まで、テストを実行
    // しないまま居座りうる。この検証ができる前、両方とも 3/3 で緑のまま出荷されていた。
    const install = steps[nameIndex(INSTALL)];
    expect(install['continue-on-error']).toBe(true);
    expect(install['timeout-minutes']).toBe(5);
    // The interpreter that parses the whole run block: every pin in this
    // file reasons in bash, and `shell: powershell` would leave them
    // describing a script nothing runs. A step with no `shell:` key
    // inherits defaults.run.shell, so follow GitHub's resolution chain —
    // a literal fallback let a pwsh default pass while PowerShell parsed
    // the block and the script died before its first branch.
    //
    // 日本語
    // run ブロック全体を解釈するインタプリタ: このファイルのすべての検証は bash を前提に推論しており、
    // `shell: powershell` ならそれらは誰も実行しないスクリプトを記述していることになる。`shell:` キーの
    // 無いステップは defaults.run.shell を継承するので、GitHub の解決順序に従う——リテラルの既定値で
    // 代用していたら、pwsh の既定値が通ってしまい、PowerShell がブロックを解析して最初の分岐の前で
    // スクリプトが死んでいた。
    expect(install['shell'] ?? doc.defaults?.run?.shell ?? 'bash').toMatch(
      /^bash/,
    );
  });

  it('keeps the install branch REACHABLE — the conditions, not just the lines', () => {
    // Mutations that leave every pinned line in place while making the
    // apt-get branch dead shipped green: `command -v tmux … || true` makes
    // the already-installed branch always taken, and `elif false && …`
    // kills the install branch outright. Either way tmux is never
    // installed and the real-tmux suite silently skips.
    //
    // 日本語
    // 固定したすべての行を残したまま apt-get の分岐を到達不能にする変異が、緑のまま出荷されていた:
    // `command -v tmux … || true` はインストール済みの分岐を常に選ばせ、`elif false && …` は
    // インストール分岐を完全に殺す。どちらでも tmux は決してインストールされず、実 tmux のテストは黙ってスキップされる。
    const lines = logicalLinesOf(steps[nameIndex(INSTALL)].run);
    const ifLine = lines.find((l) => l.startsWith('if '));
    const elifLines = lines.filter((l) => l.startsWith('elif '));
    expect(ifLine, 'no `if` line in the install step').toBeDefined();
    expect(
      elifLines.length,
      'expected the root and sudo install branches',
    ).toBe(2);
    // The already-installed branch must test for ALL THREE tools with AND,
    // pinned whole: a prefix-only pin let a one-character `&&`→`||` typo
    // (`command -v tmux || command -v zip …`) take the branch on a lane
    // with zip but no tmux, killing the install with every pin green.
    //
    // 日本語
    // インストール済みの分岐は、3 つのツールすべてを AND で検査しなければならず、全文で固定する:
    // 先頭部分だけの検証では、1 文字の `&&`→`||` の誤字（`command -v tmux || command -v zip …`）で、
    // zip はあるが tmux が無いレーンでもこの分岐が選ばれ、すべての検証が緑のままインストールが殺されていた。
    expect(ifLine.replace(/\s+/g, ' ')).toBe(
      'if command -v tmux > /dev/null 2>&1 && command -v zip > /dev/null 2>&1 && command -v unzip > /dev/null 2>&1; then',
    );
    // Nothing may force any branch: a literal constant, or bash's null
    // command `:` — `command -v tmux || :` is permanently true.
    //
    // 日本語
    // どの分岐も強制してはならない: リテラル定数や bash の null コマンド `:` ——
    // `command -v tmux || :` は常に真である。
    for (const line of [ifLine, ...elifLines]) {
      expect(hasForcingTerm(line), `forced condition :: ${line}`).toBe(false);
      expect(
        hasConstantCommand(line),
        `constant as the branch condition :: ${line}`,
      ).toBe(false);
    }
    // The install branches are pinned WHOLE: a near-miss falsifier
    // (`elif false2 && …`, a command that does not exist and therefore
    // always fails) kills the branch while satisfying a containment pin
    // and the forcing-term blacklist alike. The root branch sits FIRST:
    // root-container lanes have no sudo, so their chain must not reach
    // for it, and the per-branch pins below bind each chain to its
    // position.
    //
    // 日本語
    // インストール分岐は全文で固定する: 紛らわしい偽装（`elif false2 && …`——存在しないコマンドなので
    // 常に失敗する）は、包含の検証も強制項目の禁止リストも満たしたまま分岐を殺す。root 分岐が
    // 「先」に来る: root コンテナのレーンには sudo が無いので、その連鎖は sudo を使ってはならず、
    // 下の分岐ごとの検証は各連鎖をその位置に結び付けている。
    expect(elifLines[0].replace(/\s+/g, ' ')).toBe(
      'elif [ "$(id -u)" = \'0\' ] && command -v apt-get > /dev/null 2>&1; then',
    );
    expect(elifLines[1].replace(/\s+/g, ' ')).toBe(
      'elif sudo -n true > /dev/null 2>&1 && command -v apt-get > /dev/null 2>&1; then',
    );
    // The already-installed branch is not empty either: it must verify the
    // tool it claims is present, advisorily. An emptied body (`:`) leaves a
    // broken-but-installed tmux undetected on the lane that takes it.
    //
    // 日本語
    // インストール済みの分岐も空であってはならない: 存在すると主張するツールを、警告扱いで検証
    // しなければならない。本体を空（`:`）にすると、その分岐を通るレーンで「インストール済みだが壊れた」
    // tmux が検出されない。
    const thenIdx = lines.findIndex((l) => l.startsWith('if '));
    const elifIdx = lines.findIndex((l) => l.startsWith('elif '));
    // ALL THREE tools, not just tmux: the branch is taken when each is
    // present, and a broken-but-present zip fails the packaging suite with
    // no warning to explain it. Each check carries its own advisory guard,
    // because a broken tool must not red the required check either.
    //
    // 日本語
    // tmux だけでなく 3 つのツールすべて: この分岐は 3 つ全部が存在するときに選ばれ、存在するが
    // 壊れた zip はパッケージングテストを、説明する警告も無く失敗させる。各確認にはそれぞれ警告用の
    // ガードを付ける。壊れたツールで必須チェックが赤くなってもいけないからである。
    const thenBody = lines.slice(thenIdx + 1, elifIdx);
    // Word-anchored, because `unzip -v` CONTAINS `zip -v`: a substring
    // search reported the zip probe present after it had been deleted —
    // this pin's own first version passed that mutant for exactly that
    // reason.
    //
    // 日本語
    // 単語境界で固定する。`unzip -v` は `zip -v` を「含む」ので、部分文字列検索では zip の確認を
    // 削除した後も存在すると報告していた——この検証の最初の版自体が、まさにその理由でその変異を通していた。
    for (const probe of ['tmux -V', 'zip -v', 'unzip -v']) {
      // As an INVOCATION, not a mention: the probe must BE a statement's
      // command — an echo that merely names the probe in its message
      // satisfied the old text anchor while the probe never ran.
      //
      // 日本語
      // 言及ではなく呼び出しとして: 確認コマンドは文のコマンドそのものでなければならない——
      // メッセージで確認コマンドの名前を出すだけの echo が、以前のテキストのアンカーを満たし、
      // 確認自体は一度も実行されていなかった。
      const at = new RegExp(`^${probe.replace(' ', '\\s+')}(\\s|$)`);
      const line = thenBody.find((l) =>
        statementsOf(l).some((s) => at.test(s)),
      );
      expect(
        line,
        `the already-installed branch never runs ${probe}`,
      ).toBeDefined();
      expect(line, `${probe} is unguarded`).toMatch(/\|\|\s*(?:\{\s*)?echo\b/);
    }
    // The ELSE fallback reports that system provisioning is unavailable
    // before the separate step checks zip and unzip.
    //
    // 日本語
    // else のフォールバックは、システムへのインストールが使えないことを報告する。その後、
    // 別のステップ（PROVISION_ARCHIVES）が zip と unzip を確認する。
    const elseIdx = lines.findIndex((l) => l === 'else');
    expect(elseIdx, 'no `else` fallback branch').toBeGreaterThan(-1);
    // And the conditional is CLOSED and BOUNDED: without `fi`, bash
    // rejects the block and the step runs nothing at all — which passed
    // every other pin. EXACTLY one `fi`, and nothing outside it: a stray
    // second `fi` is a syntax error the runner absorbs, and a statement
    // before the `if` or after the `fi` executes where no pin looks.
    //
    // 日本語
    // さらに条件分岐が「閉じて」いて「範囲が限定」されていること: `fi` が無いと bash はブロックを
    // 拒否し、ステップは何も実行しない——それが他のすべての検証を通っていた。`fi` はちょうど 1 つで、
    // その外側には何も無いこと: 余分な 2 つ目の `fi` はランナーが吸収してしまう構文エラーであり、
    // `if` の前や `fi` の後の文は、どの検証も見ていない場所で実行される。
    expect(
      lines.filter((l) => l === 'fi').length,
      'expected exactly one fi closing the block',
    ).toBe(1);
    expect(
      lines[lines.length - 1],
      'statements may follow the closing fi',
    ).toBe('fi');
    expect(lines[0], 'statements may precede the if').toBe(ifLine);
    expect(
      lines
        .slice(elseIdx + 1)
        .flatMap((l) => statementsOf(l))
        .some((stmt) => /^echo\b/.test(stmt) && stmt.includes('::warning::')),
      'the else branch emits no ::warning:: annotation',
    ).toBe(true);
  });

  // 【補足】ステップは「advisory（警告のみ）」でなければならない: どの分岐も必須チェックを失敗させず、
  // 問題は `::warning::` 注釈で知らせる。各論理行について以下を検証する。
  it('keeps the step advisory — no branch may fail the required check', () => {
    const run = steps[nameIndex(INSTALL)].run;
    const logicalLines = logicalLinesOf(run);
    for (const line of logicalLines) {
      // EVERY tmux -V invocation carries its own advisory guard — a bare
      // one in the already-installed branch reds the check on a broken-
      // but-installed tmux.
      //
      // 日本語
      // すべての `tmux -V` 呼び出しに個別の警告ガードが付いていること——インストール済み分岐の
      // ガード無しの呼び出しは、インストール済みだが壊れた tmux でチェックを赤くする。
      if (/\btmux -V\b/.test(line)) {
        expect(line, line).toMatch(/tmux -V[^;&|]*\|\|\s*(?:\{\s*)?echo\b/);
      }
      // NOTHING may hard-fail the step: no statement may BE one (including
      // a subshell-wrapped one, whose status is the branch's), and no `set`
      // may enable errexit in any spelling or position.
      //
      // 日本語
      // 何もステップを強制失敗させてはならない: どの文もそれであってはならず（サブシェルで包んだ
      // もの——そのステータスは分岐のステータスになる——も含む）、どの `set` も、どの綴り・位置でも errexit を有効にしてはならない。
      for (const stmt of statementsOf(line)) {
        expect(HARD_FAIL.test(stmt), `${stmt} :: ${line}`).toBe(false);
        expect(enablesErrexit(stmt), `${stmt} :: ${line}`).toBe(false);
      }
      // Each apt-get invocation — behind any wrapper — must be guarded by
      // the very next control operator after it. Three probe-verified
      // escapes this closes: `|| echoX` (substring match, chain exits 127
      // with no annotation), `apt-get … | tee … || echo` (the `||` binds
      // to tee's zero status), and `apt-get …; : || echo` (it binds to a
      // different statement).
      //
      // 日本語
      // 各 apt-get 呼び出し（どのラッパーの後ろでも）は、その直後の制御演算子でガードされていなければ
      // ならない。これで塞ぐ、bash で確認済みの 3 つの抜け道: `|| echoX`（部分文字列一致。連鎖は注釈無しで
      // 127 終了）、`apt-get … | tee … || echo`（`||` は tee の 0 ステータスに結び付く）、
      // `apt-get …; : || echo`（別の文に結び付く）。
      let from = 0;
      for (;;) {
        const at = line.indexOf('apt-get', from);
        if (at === -1) break;
        from = at + 1;
        // An apt-get INSIDE the guard's quoted message is message text:
        // outsideQuotes blanks quoted spans while preserving offsets, so a
        // blanked span at this offset is a mention, not an invocation.
        //
        // 日本語
        // ガードの引用符付きメッセージ内の apt-get はメッセージの文字である: outsideQuotes は
        // オフセットを保ったまま引用符内を塗りつぶすので、この位置が塗りつぶされていれば言及であり呼び出しではない。
        if (
          outsideQuotes(line)
            .slice(at, at + 7)
            .trim() === ''
        )
          continue;
        const stmt =
          line
            .slice(0, at)
            .split(
              new RegExp(`${SEPARATORS.source}|\\bthen\\b|\\belse\\b|\\bdo\\b`),
            )
            .pop() + 'apt-get';
        // isAptGet strips grouping punctuation and every wrapper (with its
        // options) before deciding — a `( sudo apt-get …` or a
        // `time sudo apt-get …` used to be misread as a mere mention and
        // skipped the guard requirement entirely.
        //
        // 日本語
        // isAptGet は判定前にグループ化記号とすべてのラッパー（オプション込み）を取り除く——
        // 以前は `( sudo apt-get …` や `time sudo apt-get …` を単なる言及と誤読し、ガード必須の検査を丸ごと飛ばしていた。
        if (!isAptGet(stmt)) continue; // `command -v apt-get`, a message （存在確認やメッセージ内の言及は対象外）
        const rest = line.slice(at);
        // Walk the operators after this apt-get. `&&` is transparent — the
        // status of `A && B` is A's when A fails, so a later `|| echo`
        // still guards A. `;` starts a new statement and `|` makes the
        // status the pipeline's last command: either one ends the guard's
        // reach, and the apt-get is unguarded.
        //
        // 日本語
        // この apt-get の後の演算子を順に見る。`&&` は透過的——`A && B` は A が失敗すれば A の
        // ステータスになるので、後ろの `|| echo` は依然として A をガードする。`;` は新しい文を始め、
        // `|` はステータスをパイプラインの最後のコマンドのものにする: どちらでもガードの効果は途切れ、
        // apt-get はガードされていないことになる。
        let guarded = false;
        // SEPARATORS again — rawStatementsOf's quote-aware char loop
        // mirrors the same alphabet (the two are not shared; keep them in
        // sync). `2>&1` and `&>` are redirections, not separators, and a
        // copy of this rule that drifts from the other is how a guarded
        // chain got misread as unguarded.
        //
        // 日本語
        // ここでも SEPARATORS を使う——rawStatementsOf の引用符を考慮した 1 文字ずつのループは同じ
        // 文字集合を再現している（共有はしていないので同期を保つこと）。`2>&1` と `&>` は区切りではなく
        // リダイレクトであり、この規則のコピーがもう一方とずれたことで、ガード済みの連鎖がガード無しと誤読されたことがある。
        const ops = new RegExp(SEPARATORS.source, 'g');
        for (let m = ops.exec(rest); m !== null; m = ops.exec(rest)) {
          if (m[1] === '&&') continue;
          guarded =
            m[1] === '||' &&
            /^\|\|\s*(?:\{\s*)?echo\b/.test(rest.slice(m.index));
          break;
        }
        expect(guarded, `apt-get reaches no \`|| echo\` guard :: ${line}`).toBe(
          true,
        );
      }
      // An annotation the runner never SEES is none at all: piped to a
      // sink, the echo's stdout never reaches the runner — it parses
      // workflow commands from stdout only. No statement-level pin can see
      // the pipe (rawStatementsOf splits on it), so ask the logical line:
      // the echo must be pipeline-terminal. `||` is not a pipe; the
      // guard's second `|` satisfies the prefix.
      //
      // 日本語
      // ランナーが「見ない」注釈は無いのと同じ: シンクにパイプされると echo の stdout はランナーに
      // 届かない——ランナーはワークフローコマンドを stdout からしか解析しない。文単位の検証では
      // パイプが見えない（rawStatementsOf がそこで分割する）ので、論理行に問い合わせる: echo は
      // パイプラインの末尾でなければならない。`||` はパイプではなく、ガードの 2 つ目の `|` が前置部分を満たす。
      if (
        statementsOf(line).some(
          (s) => /^echo\b/.test(s) && s.includes('::warning::'),
        )
      ) {
        expect(
          /(^|\|)\s*(?:\{\s*)?echo\b[^|]*$/.test(outsideQuotes(line)),
          `annotation piped to a sink :: ${line}`,
        ).toBe(true);
      }
      // EVERY message this step emits is an annotation. Keying on message
      // words pinned the wording, not the annotation: rewording an echo
      // while dropping `::warning::` escaped, and a lane where the install
      // permanently fails then hides the loss in a multi-thousand-line log
      // instead of showing it in the check UI.
      //
      // 日本語
      // このステップが出すメッセージはすべて注釈でなければならない。メッセージの単語で判定すると、
      // 固定されるのは文言であって注釈ではない: echo を言い換えつつ `::warning::` を落とすとすり抜け、
      // インストールが恒久的に失敗するレーンは、チェック画面に表示する代わりに数千行のログの中に損失を隠してしまう。
      for (const stmt of statementsOf(line)) {
        if (!/^echo\b/.test(stmt)) continue;
        expect(stmt, `echo without an annotation :: ${line}`).toContain(
          '::warning::',
        );
        // A workflow command is only a command if the runner SEES it: the
        // runner parses stdout, so bytes sent to a file or /dev/null, or to
        // stderr, are just log noise — and `::warning::` must open the
        // line, since the runner does not scan mid-line.
        // The TARGET may be quoted (`>'/dev/null'`) — blanking quoted spans
        // leaves the operator, so match on the operator alone rather than
        // requiring a visible target after it.
        //
        // 日本語
        // ワークフローコマンドはランナーが「見て」初めてコマンドになる: ランナーは stdout を解析するので、
        // ファイルや /dev/null、stderr に送られたバイトはただのログのノイズ——また、ランナーは行の途中を
        // 走査しないので `::warning::` は行頭になければならない。
        // リダイレクト先は引用符付きのこともある（`>'/dev/null'`）——引用符内を塗りつぶしても演算子は
        // 残るので、後ろに見える宛先を要求せず演算子だけで照合する。
        expect(
          outsideQuotes(stmt),
          `annotation redirected away :: ${line}`,
        ).not.toMatch(/\d?>(>|&\d)?/);
        expect(stmt, `annotation not at line start :: ${line}`).toMatch(
          /^echo\s+(-[a-zA-Z]+\s+)*['"]?::warning::/,
        );
      }
    }
  });

  it('catches a hard-fail statement spliced into the step', () => {
    // The axis HARD_FAIL pins, end to end: splice one in as the first run
    // line and the oracle must surface it as a statement. Under the runner's
    // `bash -e` any one kills the step before its first branch — a green
    // check with nothing installed and no ::warning:: anywhere.
    //
    // 日本語
    // HARD_FAIL が固定する観点を端から端まで確かめる: run の 1 行目にそれを差し込んだとき、判定基準
    // （oracle）がそれを文として検出しなければならない。ランナーの `bash -e` の下では、どれか 1 つでも
    // 最初の分岐の前にステップを殺す——何もインストールされず、どこにも ::warning:: が無いまま緑のチェックになる。
    const run = steps[nameIndex(INSTALL)].run;
    for (const splice of ['return 0', 'exec true', 'exit $?']) {
      const stmts = logicalLinesOf(splice + '\n' + run).flatMap((l) =>
        statementsOf(l),
      );
      expect(
        stmts.some((s) => HARD_FAIL.test(s)),
        splice,
      ).toBe(true);
    }
  });
});
