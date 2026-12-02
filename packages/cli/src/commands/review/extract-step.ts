/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review extract-step`: lift one workflow step's `run:` script out of a
// workflow file, verbatim, into an executable — so a claim about what a
// workflow DOES can be settled by running the real step instead of reading it.
//
// The strongest workflow verification observed in this repo's own review
// history did exactly this by hand: extract the composer step from both the
// merge base and the PR head, stub `gh`, feed both the same real report, and
// diff what each would have posted. The extraction half of that is entirely
// mechanical — find the job, find the step, take its `run:` string — and doing
// it by hand is where it goes wrong quietly: a hand-copied script silently
// drops the `env:` block that changes its behaviour, or picks the same-named
// step from the wrong job. So the mechanical half lives here.
//
// What this command deliberately does NOT do:
//
//   - **Evaluate `${{ … }}` expressions.** They are GitHub-side interpolation,
//     and any value this command inserted would be an invention. The script is
//     emitted verbatim; every expression site is LISTED in the metadata so the
//     caller knows exactly what to stub — with env vars, a wrapper, or edits.
//   - **Stub anything.** Which commands to fake (`gh`, `curl`, a deploy CLI)
//     depends entirely on the claim under test. Stubbing is the verifier's
//     half; the metadata names the commands the script invokes as a starting
//     point.
//   - **Run anything.** The PR's workflow text is untrusted input; this
//     command only ever reads it and writes a file. Whether and where to run
//     the extraction is the caller's decision — the same trust boundary as
//     build-test running the PR's build.
//
// 日本語
// `qwen review extract-step`: ワークフローファイルから 1 つのステップの `run:` スクリプトを一字一句そのまま
// 取り出し、実行可能ファイルにする。ワークフローが「何をするか」についての主張を、読んで推測するのではなく
// 実際のステップを動かして確かめられるようにするためのもの。
//
// このリポジトリ自身のレビュー履歴で観測された最も強力なワークフロー検証は、まさにこれを手作業で行っていた:
// マージベースと PR ヘッドの両方から composer ステップを取り出し、`gh` をスタブ化し、両方に同じ実際のレポートを
// 与え、それぞれが投稿したであろう内容を diff する。そのうち取り出し部分は完全に機械的（ジョブを探し、ステップを
// 探し、`run:` の文字列を取る）で、手作業だと静かに間違える: 手でコピーしたスクリプトは挙動を変える `env:`
// ブロックを黙って落としたり、別のジョブにある同名ステップを選んだりする。そこで機械的な部分をここに置く。
//
// このコマンドが意図的に「しない」こと:
//
//   - **`${{ … }}` 式の評価。** これは GitHub 側の埋め込みであり、このコマンドが挿入する値はどれも創作になる。
//     スクリプトはそのまま出力し、式の位置はすべてメタデータに「列挙」する。呼び出し側は、環境変数・ラッパー・
//     編集のいずれかで何をスタブ化すべきかを正確に知ることができる。
//   - **何かをスタブ化すること。** どのコマンドを偽装するか（`gh`, `curl`, デプロイ CLI など）は検証する主張に
//     完全に依存する。スタブ化は検証担当の役割で、メタデータはスクリプトが呼び出すコマンドを出発点として示す。
//   - **何かを実行すること。** PR のワークフローのテキストは信頼できない入力であり、このコマンドはそれを読んで
//     ファイルを書くだけである。取り出したものを実行するか、どこで実行するかは呼び出し側が決める。build-test が
//     PR のビルドを実行する場合と同じ信頼境界である。

// 【補足】このファイルの役割: GitHub Actions のワークフロー YAML から 1 ステップの `run:` を抜き出し、
// シバン（#!）・出所・shell 設定・作業ディレクトリ・実効 env をコメントとして付けたスクリプトを書き出す。
// 標準出力には ExtractedStep（式の一覧 expressions、呼び出しコマンドの推定 invokes など）を JSON で出す。
// - 呼び出し方は lib/agent-briefs.ts の検証担当向け指示書に書かれ、エージェントがシェルから実行する。
// - 登録元: packages/cli/src/commands/review.ts（extractStepCommand）。設計理由は
//   packages/core/src/skills/bundled/review/DESIGN.md の「Why extract-step exists」節。
// 主な関数: runExtractStep()（本体）、expressionsOf()（${{ }} の列挙）、invokedCommandsOf()（簡易シェル字句解析で
// 呼び出しコマンドを推定）。後者は「過少報告（見落とし）が最悪、過剰報告は許容」という方針で作られている。

import type { CommandModule } from 'yargs';
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】以下の interface は YAML を parse した結果の最小限の形。値は信頼できない入力なので unknown 型にし、
// 使う箇所で typeof による型の絞り込み（narrowing）をしてから扱う（Java の Object + instanceof に近い）。
interface WorkflowStep {
  name?: unknown;
  id?: unknown;
  run?: unknown;
  shell?: unknown;
  'working-directory'?: unknown;
  env?: unknown;
}

interface RunDefaults {
  shell?: unknown;
  'working-directory'?: unknown;
}

interface WorkflowJob {
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  jobs?: Record<string, WorkflowJob>;
}

/** Which `env:`/`defaults:` level a resolved value came from. （解決した値が、どの階層の `env:`/`defaults:` から来たか。） */
export type EnvScope = 'workflow' | 'job' | 'step';

// 【補足】このコマンドの出力メタデータ（標準出力に JSON で出す）。
export interface ExtractedStep {
  workflow: string;
  job: string;
  /** The step's `name:` (or `id:`), plus its index within the job. （ステップの `name:`（または `id:`）と、ジョブ内での位置。） */
  step: string;
  index: number;
  shell: string;
  workingDirectory?: string;
  /**
   * The EFFECTIVE `env:` the runner would hand the step — workflow, job and
   * step levels merged, nearest wins — values verbatim (they may hold
   * `${{ … }}`). Step-level only would be a lie: a step whose behaviour turns
   * on a job-level `NODE_ENV` is exactly the by-hand transcription error this
   * command exists to remove.
   *
   * 日本語
   * ランナーがステップに渡す「実効」の `env:`。ワークフロー・ジョブ・ステップの各階層をマージし、近い方が優先。
   * 値はそのまま（`${{ … }}` を含み得る）。ステップ階層だけでは嘘になる: ジョブ階層の `NODE_ENV` で挙動が変わる
   * ステップこそ、このコマンドが取り除くために存在する手作業の書き写し誤りである。
   */
  env: Record<string, string>;
  /** Which level each effective `env:` key came from. （実効 `env:` の各キーがどの階層から来たか。） */
  envSources: Record<string, EnvScope>;
  /**
   * Every distinct `${{ … }}` expression in anything this command carries —
   * the script, the effective env, the working directory, the shell template.
   * The stub list, and the caller reads it as complete.
   *
   * 日本語
   * このコマンドが運ぶすべてのもの（スクリプト、実効 env、作業ディレクトリ、shell テンプレート）に含まれる、
   * 重複のない `${{ … }}` 式の一覧。スタブ化すべきものの一覧であり、呼び出し側はこれを網羅的なものとして読む。
   */
  expressions: string[];
  /** Top-level commands the script invokes — a starting point for stubbing. （スクリプトが呼び出すトップレベルのコマンド。スタブ化の出発点。） */
  invokes: string[];
  /** Where the executable was written. （実行可能ファイルを書いた場所。） */
  scriptPath: string;
}

/**
 * Every distinct `${{ … }}` site, in order of first appearance. Scans forward
 * to the closing `}}` rather than matching `[^}]*`: a GitHub expression may
 * legally contain a brace — `format('refs/pull/{0}/head', …)`,
 * `fromJSON('{"a":1}')` — and a pattern that stops at the first `}` does not
 * mis-list such a site, it DROPS it. Silence is the one failure this list
 * cannot afford: the caller reads it as "these are all the values to supply",
 * so a missing entry is a value that never gets stubbed.
 *
 * 日本語
 * 重複のない `${{ … }}` の位置すべてを、最初に現れた順に返す。`[^}]*` で一致させるのではなく、閉じ `}}` まで
 * 前方に走査する。GitHub の式は正当に波括弧を含み得る（`format('refs/pull/{0}/head', …)`、`fromJSON('{"a":1}')`）。
 * 最初の `}` で止まるパターンは、その位置を誤って列挙するのではなく「落とす」。この一覧に許されない唯一の失敗は
 * 沈黙である: 呼び出し側は「これが与えるべき値のすべて」と読むので、欠けた項目はスタブ化されない値になる。
 * 【補足】`...texts` は残余引数で、任意個の文字列を配列として受け取る。Set で重複を除き、挿入順を保つ。
 */
export function expressionsOf(...texts: string[]): string[] {
  const seen = new Set<string>();
  for (const t of texts) {
    let i = t.indexOf('${{');
    while (i !== -1) {
      const end = t.indexOf('}}', i + 3);
      if (end === -1) break; // unterminated — no site to report （閉じていない。報告する位置はない）
      // A site may not span another OPENER. Scanning forward to the next `}}`
      // is right for `format('{0}')`, but a MALFORMED site above a real one
      // has no `}}` of its own, so the scan runs past it to the genuine site's
      // close and swallows both into one blob — measured:
      // `${{ github.event.issue.title }` (one brace) above a real
      // `${{ github.event.comment.body }}` left the second one unenumerated.
      // Dropping an injection site is the one direction this list must not
      // fail in, so an interleaved opener abandons the malformed site and
      // restarts at it.
      // 1 つの位置が別の「開き」をまたいではならない。次の `}}` まで走査するのは `format('{0}')` には正しいが、
      // 本物の位置の上にある「壊れた」位置には自分の `}}` がないので、走査が本物の閉じまで進み両方を 1 つの塊として
      // 飲み込む。実測: `${{ github.event.issue.title }`（波括弧 1 つ）の下にある本物の `${{ github.event.comment.body }}`
      // が列挙されなかった。インジェクション（注入）箇所を落とすことはこの一覧が絶対に失敗してはならない方向なので、
      // 間に開きがあれば壊れた位置を捨て、その開きから走査し直す。
      const nextOpen = t.indexOf('${{', i + 3);
      if (nextOpen !== -1 && nextOpen < end) {
        i = nextOpen;
        continue;
      }
      seen.add(t.slice(i, end + 2).trim());
      i = t.indexOf('${{', end + 2);
    }
  }
  return [...seen];
}

/**
 * Command words a stub would have to cover: the first word of each pipeline
 * segment, minus shell keywords and paths. Heuristic on purpose — it is a
 * starting point handed to a reviewer, not a parse; the script itself is the
 * authority and ships verbatim beside it.
 *
 * 日本語
 * スタブがカバーすべきコマンド語: 各パイプライン区間の先頭語から、シェルのキーワードとパスを除いたもの。
 * 意図的にヒューリスティック（経験則）である。これはレビュー担当に渡す出発点であって構文解析ではない。
 * 正本はスクリプト自身で、そのまま隣に出力される。
 * 【補足】KEYWORDS は「コマンドとして報告しない語」の集合で、invokedCommandsOf() の scanSegment で参照する。
 */
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  'return',
  'exit',
  'local',
  'export',
  'set',
  'echo',
  'printf',
  'read',
  'shift',
  'trap',
  'true',
  'false',
  'cd',
  'test',
  // Builtins and keywords a stub could not intercept anyway.
  // どのみちスタブでは横取りできない組み込みコマンドとキーワード。
  'break',
  'continue',
  'eval',
  'exec',
  'source',
  'unset',
  'wait',
  'declare',
  'readonly',
  'let',
  'command',
  'builtin',
  'type',
  'hash',
  'umask',
  'getopts',
  'alias',
  'pushd',
  'popd',
]);

/**
 * Replace every `${{ … }}` with an opaque token. A GitHub expression is not
 * shell, and it routinely contains `||` — splitting on that as if it were a
 * pipeline reports both operands as invoked commands (`matrix.arch`,
 * `github.event.inputs.version`). The token has to OCCUPY the position rather
 * than vanish from it: masking to a quoted token let the quote-stripper delete
 * it, and `${{ steps.x.outputs.cmd }} arg` then reported `arg` as the command.
 * `$EXPR` survives stripping and cannot match a command word, so an expression
 * in command position contributes nothing — honest, since what it expands to
 * is unknown here by design.
 *
 * 日本語
 * `${{ … }}` をすべて不透明なトークンに置き換える。GitHub の式はシェルではなく、よく `||` を含む。それを
 * パイプラインのように分割すると、両方のオペランド（`matrix.arch`、`github.event.inputs.version`）が呼び出し
 * コマンドとして報告される。トークンはその位置を「占める」必要があり、消えてはならない: クォート付きのトークンに
 * 置き換えるとクォート除去処理に消され、`${{ steps.x.outputs.cmd }} arg` が `arg` をコマンドとして報告した。
 * `$EXPR` は除去を生き残り、コマンド語にも一致しないので、コマンド位置にある式は何も寄与しない。展開結果が
 * ここでは設計上不明なので、それが誠実な扱いである。
 */
function maskExpressions(line: string): string {
  let out = '';
  let i = 0;
  for (;;) {
    const start = line.indexOf('${{', i);
    if (start === -1) return out + line.slice(i);
    const end = line.indexOf('}}', start + 3);
    out += `${line.slice(i, start)}$EXPR`;
    if (end === -1) return out;
    i = end + 2;
  }
}

/**
 * KNOWN LIMIT, measured rather than assumed: the quote walk is FLAT, and shell
 * quoting nests — a `"` inside `$( … )` inside a `"` string opens a fresh
 * context the runner tracks and this does not. Over a long script the two
 * drift, and past roughly 300 lines of this repo's own autofix workflow the
 * drift starts reporting fragments of jq source as commands. Deliberately not
 * papered over: inserting a separator where a blanked span was removes those
 * fragments, but it also splits `a"X"b`, which is one word (`aXb`) to the
 * shell, and no test short enough to be a test can pin the difference — the
 * minimal reproducer is 296 lines. An over-report is the safe direction here
 * and the script itself ships verbatim beside the list, so the junk costs a
 * reviewer a glance; a scanner nobody can pin costs them the next bug.
 *
 * Blank out quoted spans, carrying the quote across lines. Everything inside
 * quotes is DATA, and a line-based word split that runs through a quote reads
 * it as code: `EVIDENCE_SECTION=$'### Evidence images'` steps over the
 * `name=` prefix and then reports `Evidence` as an invoked command — the
 * single largest source of junk measured on this repo's workflows. Command
 * substitutions are read before this runs, so `"$(sanitize …)"` still counts.
 *
 * 日本語
 * 既知の制限（推測ではなく実測）: クォートの走査は「平坦」だが、シェルのクォートは入れ子になる。`"` 文字列の中の
 * `$( … )` の中の `"` は、ランナーが追跡する新しい文脈を開くが、ここでは追跡しない。長いスクリプトでは両者が
 * ずれ、このリポジトリの autofix ワークフローではおよそ 300 行を過ぎると jq ソースの断片をコマンドとして報告し
 * 始める。意図的に取り繕っていない: 空白化した範囲に区切りを入れればその断片は消えるが、シェルでは 1 語（`aXb`）の
 * `a"X"b` まで分割してしまい、テストと呼べる短さのテストでその違いを固定できない（最小再現は 296 行）。ここでは
 * 過剰報告が安全な方向で、スクリプト自体もそのまま一覧の隣に出力されるので、ゴミはレビュー担当が一瞥すれば済む。
 * 誰も固定できないスキャナーは、次のバグという代償を払わせる。
 *
 * クォートされた範囲を空白化し、クォートの状態を行をまたいで引き継ぐ。クォート内はすべて「データ」であり、
 * クォートを貫いて行単位で語分割するとそれをコードとして読む: `EVIDENCE_SECTION=$'### Evidence images'` は
 * `name=` の接頭辞を飛ばした後に `Evidence` を呼び出しコマンドとして報告した。このリポジトリのワークフローで
 * 測った中で最大のゴミの発生源である。コマンド置換はこの処理の前に読むので、`"$(sanitize …)"` も数えられる。
 * 【補足】引数 open は前の行から引き継いだ未閉のクォート（なければ null）。戻り値は、クォート外の文字だけを残した
 * live、行末時点のクォート状態 open、この行で開いたヒアドキュメント heredocs。
 */
function stripQuoted(
  line: string,
  open: '"' | "'" | null,
): { live: string; open: '"' | "'" | null; heredocs: Heredoc[] } {
  let live = '';
  let quote = open;
  // `cat <<A <<B` opens two, and their bodies follow in order. Tracking only
  // the first leaves the second body — and its terminator — read as commands.
  // `cat <<A <<B` は 2 つを開き、その本体は順に続く。最初だけを追跡すると、2 つ目の本体（とその終端語）が
  // コマンドとして読まれる。
  const heredocs: Heredoc[] = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote !== null) {
      if (quote === '"' && c === '\\')
        i++; // \" does not close the span （\" は範囲を閉じない）
      else if (c === quote) quote = null;
      continue;
    }
    // A heredoc opener is only an opener OUTSIDE quotes — this is why the
    // detection lives in here rather than over the raw line. `echo "use <<EOF"`
    // matched as one would start heredoc mode on a string, and every line to
    // the end of the script would be swallowed waiting for a terminator that
    // never comes. The quoted forms (`<<'EOF'`) are consumed by the match, so
    // their quotes never open a span either.
    // ヒアドキュメントの開きは、クォートの「外」にある場合だけ開きになる。検出を生の行ではなくここに置く理由はこれ。
    // `echo "use <<EOF"` を開きとして扱うと文字列でヒアドキュメントモードが始まり、来ない終端語を待ってスクリプトの
    // 最後まですべての行が飲み込まれる。クォート付きの形（`<<'EOF'`）は一致処理がまとめて消費するので、
    // そのクォートが範囲を開くこともない。
    if (c === '<' && line[i + 1] === '<') {
      const m = HEREDOC_OPENER.exec(line.slice(i));
      if (m) {
        heredocs.push({
          word: (m[1] ?? m[2] ?? m[3]) as string,
          dash: line[i + 2] === '-',
        });
        i += m[0].length - 1;
        live += ' ';
        continue;
      }
    }
    if (c === '\\') {
      i++;
      live += ' ';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      break; // trailing comment: the rest is prose, apostrophes and all （行末コメント: 残りはアポストロフィも含めて地の文）
    } else {
      live += c;
    }
  }
  return { live, open: quote, heredocs };
}

/**
 * A pending heredoc: the terminator word, and whether the opener was the
 * indent-stripping `<<-` form.
 *
 * The form decides where the body ENDS, and getting that wrong leaks the body
 * into the command list. Bash ends a plain `<<WORD` only on a line that is
 * exactly WORD, so an indented `  EOF` inside the body is still body — matched
 * loosely, an `rm -rf /` two lines further down got reported as an invoked
 * command, which is a frightening entry for a reviewer to chase with nothing
 * behind it. `<<-` is matched more loosely than bash on purpose (bash strips
 * tabs, this strips any leading whitespace): looser can only end a body EARLY,
 * which over-reports, and this file's stated priority is that an under-report
 * is the worse direction — a missed command is a stub nobody writes.
 *
 * 日本語
 * 保留中のヒアドキュメント: 終端語と、開きがインデントを除去する `<<-` 形式だったかどうか。
 *
 * 形式は本体がどこで「終わる」かを決め、それを誤ると本体がコマンド一覧に漏れる。bash は通常の `<<WORD` を、
 * ちょうど WORD だけの行でしか終わらせない。そのため本体内のインデント付き `  EOF` はまだ本体である。緩く一致させると、
 * 2 行下の `rm -rf /` が呼び出しコマンドとして報告された。裏付けのない、レビュー担当が追いかけるには恐ろしい項目である。
 * `<<-` は意図的に bash より緩く一致させている（bash はタブを除去するが、ここは先頭の空白すべてを除去する）。
 * 緩い一致は本体を「早く」終わらせる方向にしか働かず、それは過剰報告になる。このファイルが掲げる優先順位では、
 * 過少報告の方が悪い方向である。見落としたコマンドは誰も書かないスタブになる。
 */
interface Heredoc {
  word: string;
  dash: boolean;
}

/** `<<WORD`, `<<-WORD`, `<<'WORD'` — the body that follows is data. （続く本体はデータである。） */
// 【補足】3 つの捕捉グループはそれぞれ 'WORD'、"WORD"、WORD（クォートなし）の形に対応し、どれか 1 つだけが埋まる。
const HEREDOC_OPENER =
  /^<<-?\s*(?:'([A-Za-z_][\w-]*)'|"([A-Za-z_][\w-]*)"|([A-Za-z_][\w-]*))/;

/** A line ending in an unescaped `\` continues into the next one. （エスケープされていない `\` で終わる行は次の行に続く。） */
// 【補足】直前の `\\` の組（エスケープされたバックスラッシュ）を偶数個許し、その後の単独の `\` が行末にあるかを見る。
const CONTINUES = /(?:^|[^\\])(?:\\\\)*\\$/;

/**
 * Every `$( … )` body in a line, OUTER ONES INCLUDED.
 *
 * A `[^()]*` pattern only ever matches the innermost pair, so
 * `X=$(gh api $(build_url))` reported `build_url` and lost `gh` entirely — an
 * under-report, and the direction this file treats as the dangerous one: a
 * missed command is a stub the verifier never writes, so the extraction
 * reaches the network. Depth-counted instead, and every nesting level is
 * returned as its own body so each one's command word is found.
 *
 * 日本語
 * 行内のすべての `$( … )` の本体を、「外側のものも含めて」返す。
 *
 * `[^()]*` のパターンは最も内側の組にしか一致しないので、`X=$(gh api $(build_url))` では `build_url` を報告して
 * `gh` を完全に失った。過少報告であり、このファイルが危険とみなす方向である: 見落としたコマンドは検証担当が
 * 書かないスタブになり、取り出したスクリプトがネットワークに到達する。代わりに深さを数え、入れ子の各段を
 * それぞれ独立した本体として返し、各段のコマンド語が見つかるようにする。
 */
function commandSubstitutionsOf(line: string): string[] {
  const bodies: string[] = [];
  for (let i = 0; i < line.length - 1; i++) {
    if (line[i] !== '$' || line[i + 1] !== '(') continue;
    // `$(( … ))` is ARITHMETIC, not a substitution, and nothing in it runs.
    // Read as one, `N=$((N + 1))` reported `N` as a command to stub — measured
    // across this repo's 434 run: steps, where it was the single largest
    // source of all-caps junk in the list. Skipping past the whole construct
    // costs the vanishingly rare `$( (a; b) )` subshell form, which is written
    // with a space in practice.
    // `$(( … ))` は「算術式」であって置換ではなく、中では何も実行されない。置換として読むと `N=$((N + 1))` が
    // `N` をスタブ化すべきコマンドとして報告した。このリポジトリの 434 個の run: ステップで測ると、一覧中の
    // 大文字だけのゴミの最大の発生源だった。構文全体を飛ばす代償は、ごくまれな `$( (a; b) )` のサブシェル形式だが、
    // 実際にはスペース付きで書かれる。
    if (line[i + 2] === '(') {
      const close = line.indexOf('))', i + 3);
      i = close === -1 ? line.length : close + 1;
      continue;
    }
    let depth = 0;
    for (let j = i + 1; j < line.length; j++) {
      if (line[j] === '(') depth++;
      else if (line[j] === ')') {
        depth--;
        if (depth === 0) {
          bodies.push(line.slice(i + 2, j));
          break;
        }
      }
    }
  }
  return bodies;
}

// 【補足】スクリプトが呼び出すコマンド名を推定して、ソート済みの配列で返す。処理の流れ:
// 1. 行ごとに見て、ヒアドキュメントの本体中なら終端語が来るまで飛ばす。
// 2. 行末 `\` の継続行は 1 行に連結する（論理行）。
// 3. 論理行ごとに、式をマスク → `$( )` の中身を走査 → クォートを空白化 → `||` `&&` `|` `;` で区間に分割。
// 4. 各区間の先頭語（代入 `X=…` や case ラベル `foo)` を飛ばした後）が KEYWORDS 以外ならコマンドとして記録。
export function invokedCommandsOf(script: string): string[] {
  const seen = new Set<string>();
  const scanSegment = (seg: string) => {
    const words = seg
      .trim()
      .replace(/^[\s(]+/, '')
      .split(/\s+/);
    for (const word of words) {
      // Step over leading `name=value` assignment prefixes, any case — but
      // only when the value is CLOSED. `X=$(gh api $(u))` splits into
      // `X=$(gh`, `api`, …, and stepping over the first put `api` in command
      // position, reporting a subcommand as a command to stub. An unbalanced
      // `(` means the rest of this line is still inside the substitution, and
      // `commandSubstitutionsOf` above already reported what runs in there.
      // 先頭の `name=value` 形式の代入接頭辞を、大文字小文字を問わず飛ばす。ただし値が「閉じている」場合に限る。
      // `X=$(gh api $(u))` は `X=$(gh`, `api`, … に分割され、最初を飛ばすと `api` がコマンド位置に来て、
      // サブコマンドをスタブ化すべきコマンドとして報告した。`(` が釣り合っていなければ、この行の残りはまだ置換の中であり、
      // そこで実行されるものは上の `commandSubstitutionsOf` がすでに報告している。
      if (/^[\w]+=/.test(word)) {
        const opens = (word.match(/\(/g) ?? []).length;
        const closes = (word.match(/\)/g) ?? []).length;
        if (opens > closes) break;
        continue;
      }
      // ...and over a `case` pattern label, whose command follows it on the
      // same line: `blocked) gh api x ;;` invokes `gh`, and stopping at the
      // label loses it. An UNDER-report is the worse direction here — a
      // missed `gh` is a stub the verifier does not write, so the extraction
      // reaches the network.
      // …さらに、同じ行にコマンドが続く `case` のパターンラベルも飛ばす。`blocked) gh api x ;;` は `gh` を
      // 呼び出しており、ラベルで止まるとそれを失う。ここでは過少報告の方が悪い方向である。見落とした `gh` は
      // 検証担当が書かないスタブになり、取り出したスクリプトがネットワークに到達する。
      if (/^[^()\s]+\)$/.test(word)) continue;
      if (/^[A-Za-z][\w.:+-]*$/.test(word) && !KEYWORDS.has(word)) {
        seen.add(word);
      }
      break; // only the command position; arguments are not invocations （見るのはコマンド位置だけ。引数は呼び出しではない）
    }
  };
  const scanLogicalLine = (rawLine: string, openQuote: '"' | "'" | null) => {
    const masked = maskExpressions(rawLine);
    // Command substitutions first, on the unstripped text — `body="$(sanitize
    // < f)"` is an assignment whose real invocation lives inside the `$()`.
    // コマンド置換を先に、クォートを除去していないテキストで処理する。`body="$(sanitize < f)"` は代入で、
    // 本当の呼び出しは `$()` の中にある。
    for (const body of commandSubstitutionsOf(masked)) scanSegment(body);
    const stripped = stripQuoted(masked, openQuote);
    const line = stripped.live.trim();
    if (line && !line.startsWith('#')) {
      for (const seg of line.split(/(?:\|\||&&|\||;)/)) scanSegment(seg);
    }
    return stripped;
  };

  const heredocQueue: Heredoc[] = [];
  const terminates = (rawLine: string, h: Heredoc): boolean =>
    h.dash ? rawLine.trim() === h.word : rawLine === h.word;
  let openQuote: '"' | "'" | null = null;
  // A backslash-continued command is ONE command: scanning the continuation
  // as its own line puts the next argument in command position, which is how
  // `apt-get install -y \` / `  libx11-dev` reported the package as a command.
  // バックスラッシュで継続したコマンドは 1 つのコマンドである。継続行を独立した行として走査すると次の引数が
  // コマンド位置に来る。`apt-get install -y \` / `  libx11-dev` がパッケージ名をコマンドとして報告したのはこのため。
  let pending: string | null = null;
  for (const rawLine of script.split('\n')) {
    if (heredocQueue.length > 0) {
      // a heredoc body is input to a command, not a list of them
      // ヒアドキュメントの本体はコマンドへの入力であり、コマンドの並びではない
      if (terminates(rawLine, heredocQueue[0])) heredocQueue.shift();
      continue;
    }
    // Annotated because the narrowing is loop-carried: `pending`'s type at
    // this line is the union of the entry value and the back edge below, and
    // that back edge is derived from `joined` — a cycle the checker gives up
    // on with an implicit `any` (TS7022) unless the type is stated outright.
    // 型注釈を付けているのは、絞り込みがループをまたいで伝わるため。この行での `pending` の型は、初期値と下の
    // 戻り辺（back edge）の型のユニオンで、その戻り辺は `joined` から導かれる。この循環で型チェッカーは推論を諦め、
    // 型を明示しないと暗黙の `any`（TS7022）になる。
    const joined: string = pending === null ? rawLine : pending + rawLine;
    if (CONTINUES.test(joined)) {
      pending = `${joined.slice(0, -1)} `;
      continue;
    }
    pending = null;
    const { open, heredocs } = scanLogicalLine(joined, openQuote);
    openQuote = open;
    heredocQueue.push(...heredocs);
  }
  if (pending !== null) scanLogicalLine(pending, openQuote);
  return [...seen].sort();
}

/**
 * `text` rendered as comment lines — EVERY line, not just the first. A YAML
 * block scalar (`SETTINGS_JSON: |`) reaches here as a multi-line string, and a
 * continuation line that escaped the `#` would sit in command position: under
 * the `set -e` this header emits, the extracted step then dies in its own
 * preamble, before its `run:` body ever runs.
 *
 * 日本語
 * `text` をコメント行として表したもの。最初の行だけでなく「すべての」行をコメントにする。YAML のブロックスカラー
 * （`SETTINGS_JSON: |`）は複数行の文字列としてここに来るので、`#` から漏れた継続行はコマンド位置に置かれる:
 * このヘッダーが出力する `set -e` の下では、取り出したステップは `run:` 本体が動く前に自分の前置き部分で停止する。
 * 【補足】1 行目は firstPrefix を付け、2 行目以降は `#   ` を付ける。`const [first = '', ...rest]` は配列の分割代入で、
 * 先頭要素（既定値 ''）と残り全部を受け取る。
 */
export function commentLines(firstPrefix: string, text: string): string[] {
  const [first = '', ...rest] = text.split('\n');
  return [`${firstPrefix}${first}`, ...rest.map((line) => `#   ${line}`)];
}

/** The nearest level that set a scalar — step, then job, then workflow. （スカラー値を設定した最も近い階層の値。ステップ → ジョブ → ワークフローの順。） */
function nearestString(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string');
}

/** The same, plus WHICH level won — the header labels it the way it labels env. （同上に加えて、どの階層が採用されたかも返す。ヘッダーは env と同じ方法でそれを表示する。） */
function nearestScoped(
  ...values: Array<[EnvScope, unknown]>
): { value: string; scope: EnvScope } | undefined {
  const hit = values.find(([, v]) => typeof v === 'string');
  return hit ? { value: hit[1] as string, scope: hit[0] } : undefined;
}

/** `defaults.run` of a workflow or job, tolerating any shape the YAML holds. （ワークフローまたはジョブの `defaults.run`。YAML がどんな形でも例外にせず扱う。） */
function runDefaultsOf(container: unknown): RunDefaults {
  const defaults = (container as { defaults?: unknown } | undefined)?.defaults;
  const run =
    defaults && typeof defaults === 'object'
      ? (defaults as { run?: unknown }).run
      : undefined;
  return run && typeof run === 'object' ? (run as RunDefaults) : {};
}

/**
 * An env value as the runner would hand it over. GitHub requires a scalar
 * here; a map or sequence is a malformed workflow, and `[object Object]` would
 * hide that behind a plausible-looking string. A bare `FOO:` is YAML null,
 * which the runner passes as the empty string.
 *
 * 日本語
 * ランナーが渡すのと同じ形の env の値。GitHub はここにスカラーを要求する。マップや配列は不正なワークフローであり、
 * `[object Object]` にするとそれをもっともらしい文字列の陰に隠してしまう（そのため JSON 文字列にする）。
 * 値のない `FOO:` は YAML の null で、ランナーは空文字列として渡す。
 */
function envValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * Merge one level's `env:` over what the outer levels set. Called
 * workflow → job → step, so the nearest level wins, exactly as the runner
 * resolves it.
 *
 * 日本語
 * 1 つの階層の `env:` を外側の階層の設定の上にマージする。ワークフロー → ジョブ → ステップの順に呼ぶので、
 * ランナーの解決方法と同じく最も近い階層が優先される。
 * 【補足】env と sources は呼び出し側のオブジェクトを直接書き換える（戻り値なしの出力引数）。
 */
function mergeEnv(
  container: unknown,
  scope: EnvScope,
  env: Record<string, string>,
  sources: Record<string, EnvScope>,
): void {
  const raw = (container as { env?: unknown } | undefined)?.env;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    env[k] = envValue(v);
    sources[k] = scope;
  }
}

/**
 * Nearest level first — the step's own `env:`, then the job's, then the
 * workflow's. The merged map has no natural order, and merge order puts the
 * inherited entries first: on a workflow with a large top-level `env:` block
 * that buries the step's own vars, which are the ones a verifier reaches for.
 * `sort` is stable, so within a level the workflow's own order survives.
 *
 * 日本語
 * 近い階層を先に並べる: ステップ自身の `env:`、次にジョブ、次にワークフロー。マージ後のマップには自然な順序がなく、
 * マージ順だと継承した項目が先に来る。トップレベルに大きな `env:` ブロックを持つワークフローでは、検証担当が
 * 求めるステップ自身の変数が埋もれてしまう。`sort` は安定ソートなので、同じ階層内ではワークフロー上の順序が保たれる。
 */
const SCOPE_ORDER: Record<EnvScope, number> = { step: 0, job: 1, workflow: 2 };

function nearestFirst(
  env: Record<string, string>,
  sources: Record<string, EnvScope>,
): Record<string, string> {
  const ordered: Record<string, string> = {};
  for (const k of Object.keys(env).sort(
    (a, b) => SCOPE_ORDER[sources[a]] - SCOPE_ORDER[sources[b]],
  )) {
    ordered[k] = env[k];
  }
  return ordered;
}

// 【補足】yargs から渡される引数。step はステップ名・id・0 始まりの番号のいずれか（数字だけなら常に番号として読む）。
export interface ExtractStepArgs {
  workflow: string;
  job: string;
  step: string;
  out: string;
}

// 【補足】コマンド本体。処理の流れ:
// 1. ワークフローファイルを読み、YAML として parse する（読めない／解析できないを別のエラーにする）。
// 2. ジョブを探し、ステップを名前・id・番号で 1 つに特定する（同名が複数なら拒否）。`run:` がなければ拒否。
// 3. env / shell / working-directory を 3 階層（workflow → job → step）で解決する。
// 4. シバンと出所・設定のコメントを並べたヘッダー + 元の `run:` 本体をファイルに書き、実行権限（0o755）を付ける。
// 5. 式の一覧と呼び出しコマンドの推定を含むメタデータを返す。
// エラーは Error を投げ、ハンドラーが終了コード 1 とメッセージに変換する。
export function runExtractStep(args: ExtractStepArgs): ExtractedStep {
  const wfPath = resolve(args.workflow);
  // Read and parse are separate failures with separate fixes: a missing path
  // reported as "cannot parse" sends the caller hunting for a YAML error.
  // 読み込みと解析は別の失敗で、直し方も別である。パスが存在しないのに「解析できない」と報告すると、
  // 呼び出し側は YAML の誤りを探し回ることになる。
  let text: string;
  try {
    text = readFileSync(wfPath, 'utf8');
  } catch (err) {
    throw new Error(
      `extract-step: cannot read ${args.workflow}: ${(err as Error).message}`,
    );
  }
  let doc: WorkflowDoc;
  try {
    doc = parse(text) as WorkflowDoc;
  } catch (err) {
    throw new Error(
      `extract-step: cannot parse ${args.workflow}: ${(err as Error).message}`,
    );
  }
  // 【補足】`?.` はオプショナルチェーン。途中が null/undefined なら例外を出さず undefined を返す。
  const job = doc?.jobs?.[args.job];
  if (!job) {
    throw new Error(
      `extract-step: no job \`${args.job}\` in ${args.workflow} — jobs: ${Object.keys(doc?.jobs ?? {}).join(', ') || '(none)'}`,
    );
  }
  const steps = Array.isArray(job.steps) ? job.steps : [];
  // Match by name, id, or 0-based index — exact, never substring: two steps
  // named "Post comment" and "Post comment (retry)" must not alias.
  // 名前・id・0 始まりの番号で一致させる。完全一致のみで部分一致はしない: "Post comment" と
  // "Post comment (retry)" という 2 つのステップを取り違えてはならない。
  // 【補足】flatMap で一致したステップの番号だけを集める（一致しなければ空配列を返して除外する）。
  const byName = steps.flatMap((s, i) =>
    s?.name === args.step || s?.id === args.step ? [i] : [],
  );
  // A job may legally hold two steps with the SAME name, and taking the first
  // is the failure this command's own header names: "picks the same-named step
  // from the wrong job". A/B extraction runs this twice, once per tree, and a
  // PR that adds or reorders a duplicate then has the two sides comparing
  // different steps while reporting on one. Ambiguity is refused out loud —
  // the index is always available and is never ambiguous.
  // ジョブは正当に「同じ名前」のステップを 2 つ持てる。最初のものを取るのは、このコマンドのヘッダー自身が挙げる
  // 失敗「別のジョブの同名ステップを選ぶ」と同じである。A/B の取り出しはツリーごとに 1 回ずつ計 2 回これを実行するので、
  // 重複を追加したり並べ替えたりする PR では、両側が別のステップを比較しながら 1 つについて報告することになる。
  // 曖昧さは明示的に拒否する。番号は常に使え、曖昧になることはない。
  if (byName.length > 1) {
    throw new Error(
      `extract-step: step \`${args.step}\` is ambiguous in job \`${args.job}\` — ${byName.length} steps share that name (indices ${byName.join(', ')}); pass the index instead`,
    );
  }
  const index = /^\d+$/.test(args.step) ? Number(args.step) : (byName[0] ?? -1);
  const step = steps[index];
  if (!step) {
    const named = steps
      .map((s, i) => `${i}: ${String(s?.name ?? s?.id ?? '(unnamed)')}`)
      .join('; ');
    throw new Error(
      `extract-step: no step \`${args.step}\` in job \`${args.job}\` — steps: ${named || '(none)'}`,
    );
  }
  if (typeof step.run !== 'string' || !step.run.trim()) {
    throw new Error(
      `extract-step: step \`${args.step}\` has no \`run:\` script (a \`uses:\` action cannot be extracted)`,
    );
  }

  // `env:`, `shell:` and `working-directory:` are all THREE-level settings on
  // GitHub — workflow, job, step, nearest wins — and only the step level is
  // visible in the step's own text. Reading step-level alone reproduces by
  // machine the transcription error this command exists to remove: the script
  // runs with an empty `$NODE_ENV` a job-level `env:` would have set, in the
  // wrong directory, and nothing says so.
  // `env:`、`shell:`、`working-directory:` は GitHub ではいずれも 3 階層（ワークフロー、ジョブ、ステップ、近い方が
  // 優先）の設定であり、ステップ自身のテキストに見えるのはステップ階層だけである。ステップ階層だけを読むと、
  // このコマンドが取り除くための書き写し誤りを機械で再現してしまう: スクリプトは、ジョブ階層の `env:` が設定した
  // はずの `$NODE_ENV` が空のまま、誤ったディレクトリで実行され、そのことは何も示されない。
  const workflowDefaults = runDefaultsOf(doc);
  const jobDefaults = runDefaultsOf(job);
  const merged: Record<string, string> = {};
  const envSources: Record<string, EnvScope> = {};
  mergeEnv(doc, 'workflow', merged, envSources);
  mergeEnv(job, 'job', merged, envSources);
  mergeEnv(step, 'step', merged, envSources);
  const env = nearestFirst(merged, envSources);

  // GitHub's default for run steps on non-Windows runners is `bash -e {0}`; a
  // `shell:` at any level overrides it. Declaring `shell: bash` is NOT the
  // same as taking the default — the runner then uses
  // `bash --noprofile --norc -eo pipefail {0}`, so a pipeline whose middle
  // command fails aborts there and would not under a bare `set -e`. Carry the
  // distinction or the extraction measures a different script than the runner.
  // GitHub の非 Windows ランナーにおける run ステップの既定は `bash -e {0}` で、どの階層の `shell:` もこれを上書きする。
  // `shell: bash` と宣言するのは既定を使うのと同じではない。その場合ランナーは
  // `bash --noprofile --norc -eo pipefail {0}` を使うので、途中のコマンドが失敗したパイプラインはそこで中断する。
  // 素の `set -e` ではそうならない。この違いを引き継がないと、取り出したものはランナーとは別のスクリプトを測ることになる。
  const declaredShell = nearestString(
    step.shell,
    jobDefaults.shell,
    workflowDefaults.shell,
  );
  const shell = declaredShell ?? 'bash';
  // A `shell:` value is a command TEMPLATE (`perl {0}`), so only its first
  // word can go in a shebang; the full template is recorded beside it.
  // `shell:` の値はコマンドの「テンプレート」（`perl {0}`）なので、シバンに書けるのは最初の語だけ。
  // テンプレート全体はその横に記録する。
  const shellCommand = shell.trim().split(/\s+/)[0] || 'bash';
  // 【補足】`shell: bash` をそのまま明示 → `set -eo pipefail`、未指定（既定 bash）や先頭語が bash/sh のその他の指定 → `set -e`、
  // それ以外のシェル（python など）→ 何も付けない。
  const setLine =
    declaredShell === 'bash'
      ? 'set -eo pipefail'
      : shellCommand === 'bash' || shellCommand === 'sh'
        ? 'set -e'
        : undefined;
  const workingDir = nearestScoped(
    ['step', step['working-directory']],
    ['job', jobDefaults['working-directory']],
    ['workflow', workflowDefaults['working-directory']],
  );
  const workingDirectory = workingDir?.value;

  const script = step.run;
  const stepLabel = String(step.name ?? step.id ?? index);
  const outPath = resolve(args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  // Verbatim body under a header that names its provenance. The env block is
  // emitted as COMMENTS, not exports: its values may hold `${{ … }}` the
  // caller must stub, and a half-substituted export would run where a loud
  // unbound variable should. Each entry carries the level it came from, so a
  // reader of the script alone can tell an inherited value from the step's own.
  // 出所を示すヘッダーの下に本体をそのまま置く。env ブロックは export ではなく「コメント」として出力する: 値には
  // 呼び出し側がスタブ化すべき `${{ … }}` が含まれ得るので、半端に置換された export は、未定義変数として
  // はっきり失敗すべきところで動いてしまう。各項目には由来の階層を付け、スクリプトだけを読む人でも
  // 継承した値とステップ自身の値を区別できるようにする。
  const header = [
    `#!/usr/bin/env ${shellCommand}`,
    ...commentLines(
      '# extracted verbatim from ',
      `${args.workflow} — job \`${args.job}\`, step \`${stepLabel}\``,
    ),
    ...(shell === shellCommand
      ? []
      : commentLines('# shell (runner invokes it this way): ', shell)),
    ...(setLine ? [setLine] : []),
    // A comment, not a `cd`, for the reason the env block is comments: the
    // value may hold `${{ … }}`, and this command substitutes nothing. But it
    // has to be HERE and not only in the metadata — this file's own argument
    // for reading all three levels is that a step run "in the wrong directory,
    // and nothing says so" is the transcription error it exists to remove, and
    // a reader of the script alone was told nothing.
    // `cd` ではなくコメントにするのは env ブロックをコメントにするのと同じ理由: 値に `${{ … }}` が含まれ得て、
    // このコマンドは何も置換しない。しかしメタデータだけでなく「ここ」にも必要である。3 階層すべてを読む根拠として
    // このファイルが挙げているのは「誤ったディレクトリで実行され、そのことは何も示されない」という書き写し誤りであり、
    // スクリプトだけを読む人には何も伝わっていなかった。
    ...(workingDir
      ? commentLines(
          `# working-directory [${workingDir.scope}] (run FROM here): `,
          workingDir.value,
        )
      : []),
    ...Object.entries(env).flatMap(([k, v]) =>
      commentLines(`# env [${envSources[k]}] ${k}=`, v),
    ),
    '',
  ].join('\n');
  writeFileSync(outPath, header + script + (script.endsWith('\n') ? '' : '\n'));
  // 【補足】0o755 は 8 進数リテラルで、所有者に読み書き実行、グループと他者に読み取りと実行の権限を与える（chmod 755）。
  chmodSync(outPath, 0o755);

  return {
    workflow: args.workflow,
    job: args.job,
    step: stepLabel,
    index,
    shell,
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
    env,
    envSources,
    // Every setting this command carries, not just the script and its env:
    // a `working-directory: ${{ github.workspace }}/x` left off the list is a
    // caller told there is nothing to stub, who then runs in a literal
    // `${{ … }}` directory. The `shell:` template is on the same footing.
    // スクリプトとその env だけでなく、このコマンドが運ぶすべての設定を対象にする。
    // `working-directory: ${{ github.workspace }}/x` が一覧から漏れると、呼び出し側はスタブ化するものはないと伝えられ、
    // 文字どおり `${{ … }}` という名前のディレクトリで実行することになる。`shell:` テンプレートも同じ扱い。
    expressions: expressionsOf(
      script,
      ...Object.values(env),
      workingDirectory ?? '',
      shell,
    ),
    invokes: invokedCommandsOf(script),
    scriptPath: outPath,
  };
}

// 【補足】yargs のコマンド定義。成功時はメタデータ JSON を標準出力に、要約 1 行を標準エラー出力に出す。
export const extractStepCommand: CommandModule = {
  command: 'extract-step',
  describe:
    "Extract one workflow step's run: script, verbatim, into an executable — with its env and ${{ }} stub list as metadata",
  builder: (yargs) =>
    yargs
      .option('workflow', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the workflow YAML (in the tree being reviewed)',
      })
      .option('job', { type: 'string', demandOption: true, describe: 'Job id' })
      .option('step', {
        type: 'string',
        demandOption: true,
        describe:
          'Step name, id, or 0-based index within the job (an all-digit value is always read as an index)',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Where to write the executable script',
      }),
  handler: (argv) => {
    // Caught, like `base-tree` and `test-plan` next door. Every throw above is
    // a message written FOR the caller — read vs parse, no job vs no step vs
    // no `run:` — and letting it propagate re-frames all of them as "an
    // unexpected critical error" under a stack trace, which is the hunt those
    // messages exist to prevent.
    // 隣の `base-tree` や `test-plan` と同様に例外を捕捉する。上で投げる例外はどれも呼び出し側のために書いた
    // メッセージ（読み込みか解析か、ジョブがないかステップがないか `run:` がないか）であり、そのまま伝播させると
    // スタックトレース付きの「予期しない重大なエラー」に見え、それらのメッセージが防ぐための原因探しを招く。
    try {
      const meta = runExtractStep(argv as unknown as ExtractStepArgs);
      writeStdoutLine(JSON.stringify(meta, null, 2));
      const inherited = Object.values(meta.envSources).filter(
        (scope) => scope !== 'step',
      ).length;
      writeStderrLine(
        `extract-step: wrote ${meta.scriptPath} (${meta.expressions.length} \${{ }} site(s) to stub, ` +
          `${Object.keys(meta.env).length} env var(s), ${inherited} inherited from job/workflow, ` +
          `invokes: ${meta.invokes.join(', ') || '(none detected)'})`,
      );
    } catch (err) {
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};
