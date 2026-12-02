/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Read what the review's agents actually did, from the harness's own records.
//
// Every gate this skill has built read a file the orchestrator wrote, and the
// orchestrator is the thing being checked. The coverage gate asked it to copy the
// agents' returns into `returns.txt`; on its sixth dogfood it fabricated them
// instead — invented file lists, invented `Covered: chunk N lines X-Y` — and the
// check reported 23/23 covered over a diff nobody had read. Evidence authored by
// the subject is not evidence.
//
// The harness writes its own record of every subagent: `<projectDir>/subagents/
// <sessionId>/agent-<id>.jsonl`, one line per event, opened at launch and flushed
// per record. The orchestrator does not author it, is never told its path, and
// cannot retcon it — the launch prompt is the file's first line, written before
// the model has said anything.
//
// Two things are read out of it, and they answer different questions:
//
//   - **Was this agent able to work at all?** Its launch prompt is in the record.
//     Measured across the real runs, 23 of 23 chunk agents were launched with a
//     prompt that named no diff file: no path, no `read_file`, no offset. They
//     could not have read the diff, and all 23 made zero tool calls. That is not
//     a whiff, it is a defective launch, and it needs its own name.
//
//   - **Did it work?** Its tool calls are in the record. A whiffing agent leaves
//     zero — and, crucially, its *prose* looks fine: of 129 real transcripts, 80
//     made no tool call at all, and every one of those returned more than 40
//     characters of plausible, specific-sounding text ("No issues found —
//     reviewed chunk 13 (packages/cli/…)"). Any check on the text of a return is
//     blind to this. Only the tool calls see it.
//
// This module never takes a path from the model. The session id and project dir
// come from the environment the CLI itself exported.
//
// 日本語
// レビューのエージェントが実際に何をしたかを、ハーネス（harness: エージェント実行基盤）自身の記録から読む。
//
// このスキルが作ってきたゲートはどれも、オーケストレーター（orchestrator）が書いたファイルを読んでいたが、
// 検査対象はそのオーケストレーター自身である。カバレッジゲートはエージェントの返答を `returns.txt` に写すよう
// 求めていたが、6 回目のドッグフーディング（dogfood）でオーケストレーターはそれを捏造した。存在しないファイル一覧や
// `Covered: chunk N lines X-Y` をでっち上げ、誰も読んでいない差分に対して検査は 23/23 カバー済みと報告した。
// 検査対象自身が書いた証拠は証拠ではない。
//
// ハーネスはサブエージェントごとに独自の記録を書く: `<projectDir>/subagents/<sessionId>/agent-<id>.jsonl`。
// 1 イベント 1 行で、起動時に開かれレコードごとにフラッシュされる。オーケストレーターはこれを書かず、パスも
// 知らされず、後から書き換えることもできない。起動プロンプトはファイルの 1 行目で、モデルが何か言う前に書かれる。
//
// ここから 2 つのことを読み取り、それぞれ別の問いに答える:
//
//   - **このエージェントはそもそも作業できたか？** 起動プロンプトは記録にある。実運用の計測では、チャンク担当
//     エージェント 23 体のすべてが、差分ファイルを一切指していない（パスも `read_file` も offset もない）
//     プロンプトで起動されていた。差分を読めたはずがなく、23 体すべてがツール呼び出しゼロだった。これは
//     空振り（whiff）ではなく起動の欠陥であり、別の名前が必要である。
//
//   - **実際に作業したか？** ツール呼び出しは記録にある。空振りしたエージェントの呼び出しは 0 だが、重要なのは
//     その「文章」はもっともらしく見えることだ。実際のトランスクリプト 129 件のうち 80 件はツール呼び出しが
//     一切なく、そのすべてが 40 文字を超える具体的に聞こえる文章（"No issues found — reviewed chunk 13
//     (packages/cli/…)"）を返していた。返答の文面を調べる検査はこれを見抜けない。見抜けるのはツール呼び出しだけである。
//
// このモジュールはモデルからパスを受け取らない。セッション ID とプロジェクトディレクトリは、CLI 自身が
// エクスポートした環境変数から得る。
//
// 【補足】このファイルの役割: サブエージェントの JSONL トランスクリプトを読み、AgentRecord（起動プロンプト、
// 成功したツール呼び出し数、差分の読み取り範囲、最終テキストなど）に変換する。主な利用元:
//   - packages/cli/src/commands/review/lib/coverage.ts（差分カバレッジの検査）
//   - packages/cli/src/commands/review/lib/retirement.ts / layer-audit-gate.ts（readRunTranscripts()）
//   - packages/cli/src/commands/review/cost-ledger.ts / recover-findings.ts
// テストは同ディレクトリの transcripts.test.ts。

import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import {
  ToolNames,
  sanitizeFilenameComponent,
} from '@qwen-code/qwen-code-core';
import { join } from 'node:path';
import { priorSessionEntries } from './run-ledger.js';

/** One subagent, as the harness recorded it. （ハーネスが記録したサブエージェント 1 体分。） */
export interface AgentRecord {
  agentId: string;
  agentName: string;
  /** The prompt the agent was launched with — the transcript's first record. （起動時のプロンプト。トランスクリプトの最初のレコード。） */
  launchPrompt: string;
  /** Tool calls that came back without an error. （エラーなしで返ったツール呼び出しの数。） */
  successfulToolCalls: number;
  /**
   * Successful tool calls whose arguments named the diff file.
   *
   * The difference between this and `successfulToolCalls` is the difference
   * between an agent that did *something* and one that opened *the diff*. The old
   * check could not tell them apart: it credited a chunk to any agent that made
   * one successful call, and a `glob` for test files is a successful call. What a
   * review has to be able to say is that someone opened the lines it is about to
   * certify.
   *
   * 日本語
   * 引数で差分ファイルを指した、成功したツール呼び出しの数。
   *
   * これと `successfulToolCalls` の差は、「何かをした」エージェントと「差分を開いた」エージェントの差である。
   * 以前の検査はこの 2 つを区別できず、成功した呼び出しが 1 回でもあればチャンクをそのエージェントの担当済みと
   * みなしていた。テストファイルを探す `glob` も成功した呼び出しである。レビューが言えなければならないのは、
   * これから認定する行を誰かが実際に開いた、ということだ。
   */
  diffToolCalls: number;
  /**
   * Diff line ranges this agent demonstrably read, 1-based and inclusive.
   *
   * Taken from the `offset`/`limit` of its successful `read_file` calls on the
   * diff. This is what it *did*, next to what it was *told* to do — an agent
   * handed the bare diff path with no territory (a reverse-audit pass, a
   * verifier) can still show which lines it opened.
   *
   * 日本語
   * このエージェントが読んだことを示せる差分の行範囲（1 始まり、両端を含む）。
   *
   * 差分に対する成功した `read_file` 呼び出しの `offset`/`limit` から得る。「指示されたこと」と並べて「実際にしたこと」を
   * 示す値で、担当範囲を持たず差分パスだけ渡されたエージェント（逆監査パスや検証役）でも、どの行を開いたかを示せる。
   */
  diffReads: Array<[number, number]>;
  /**
   * The arguments of every successful tool call, serialized.
   *
   * So a check can ask "did this agent open *that* file" of any path, not only the
   * diff. The one that matters is the agent's own brief: the launch prompt now
   * points at it rather than containing it, and whether the agent read it is a fact
   * the harness wrote down, not a hope.
   *
   * 日本語
   * 成功したすべてのツール呼び出しの引数を文字列化したもの。
   *
   * これにより、差分に限らず任意のパスについて「このエージェントは『その』ファイルを開いたか」を問える。重要なのは
   * エージェント自身の指示書（brief）で、起動プロンプトは今や指示書を内包せず指すだけなので、それを読んだかどうかは
   * 期待ではなくハーネスが記録した事実で判断する。
   */
  successfulCallArgs: string[];
  /**
   * The arguments of the successful `read_file` calls, serialized — a subset of
   * `successfulCallArgs` for the checks where NAMING a path is not OPENING it.
   * A `search_file_content` or a `list_directory` over the record dir carries
   * the same stringified path in its args without reading a line; the
   * findings-file floor asks whether the list was read, and only a read is a
   * read.
   *
   * 日本語
   * 成功した `read_file` 呼び出しの引数を文字列化したもの。パスを「名指し」することが「開く」ことにならない検査用の、
   * `successfulCallArgs` の部分集合である。記録ディレクトリへの `search_file_content` や `list_directory` は、
   * 1 行も読まずに同じ文字列化パスを引数に含む。findings ファイルの下限検査は一覧が「読まれたか」を問うので、
   * 読み取りだけを読み取りとして数える。
   */
  successfulReadFileArgs: string[];
  /**
   * The session the harness stamped on the records, when it stamped one.
   * Compared against the directory that supplied the file: a transcript
   * COPIED into another session's directory is not that session's evidence,
   * and on the resume path a copy could otherwise earn recovered coverage
   * for an attempt that never ran it.
   *
   * 日本語
   * ハーネスがレコードに刻んだセッション（刻まれていれば）。ファイルを提供したディレクトリと比較する。別セッションの
   * ディレクトリに「コピーされた」トランスクリプトはそのセッションの証拠ではなく、比較しないと再開（resume）経路で、
   * 実際には実行していない試行がコピーによって回復済みカバレッジを得てしまう。
   */
  recordedSession: string;
  /** The agent's own final text, as the harness saw it. （ハーネスが見た、エージェント自身の最終テキスト。） */
  finalText: string;
  /**
   * True when `finalText` is a RETURN rather than progress: no tool activity
   * follows it in the transcript. `parseTranscript` keeps the last non-empty
   * assistant text, which includes narration emitted between tool calls — so
   * an agent that opened its inputs, said "reading the diff now…" and died
   * (or is still running) carries non-empty finalText that certifies
   * nothing. The harness appends records in order and writes the final
   * message last, so text with tool traffic after it is progress by
   * construction.
   *
   * 日本語
   * `finalText` が途中経過ではなく「返答」である場合に true。つまりトランスクリプト上でそのテキストの後に
   * ツール活動が続かない。`parseTranscript` は最後の空でないアシスタントテキストを保持するが、そこには
   * ツール呼び出しの合間の語り（narration）も含まれる。入力を開いて「今から差分を読みます…」と言って
   * 落ちた（あるいはまだ実行中の）エージェントは、何も認定しない空でない finalText を持つことになる。ハーネスは
   * レコードを順に追記し最終メッセージを最後に書くので、後ろにツール通信があるテキストは構造上、途中経過である。
   */
  returned: boolean;
  /** When the transcript was last written. （トランスクリプトが最後に書き込まれた時刻。） */
  mtimeMs: number;
  /**
   * True when this record came from an EARLIER attempt's session directory —
   * a resumed run reading the interrupted attempt's evidence. Absent on
   * records from the current session, so existing readers are unchanged.
   *
   * 日本語
   * このレコードが「以前の」試行のセッションディレクトリから来た場合に true。中断された試行の証拠を、再開した
   * 実行が読んでいるケース。現在のセッションのレコードでは省略されるので、既存の読み手の挙動は変わらない。
   */
  fromPriorSession?: boolean;
}

/**
 * Why no transcripts could be read. Never conflated with "the agents idled".
 *
 * Carries the underlying readdir failure as `cause` where one exists, so a
 * caller can distinguish "the directory does not exist yet" (ENOENT — the
 * legitimate pre-launch state of a resumed run's own session) from a real
 * infrastructure fault, which must never be absorbed.
 *
 * 日本語
 * トランスクリプトを 1 件も読めなかった理由を表す。「エージェントが何もしなかった」とは決して混同しない。
 *
 * 元となった readdir の失敗がある場合は `cause` として保持するので、呼び出し側は「ディレクトリがまだ存在しない」
 * （ENOENT。再開した実行自身のセッションの起動前としては正当な状態）と、決して握りつぶしてはならない本物の
 * 基盤障害とを区別できる。
 * 【補足】`cause` は ES2022 の Error オプション（new Error(msg, { cause })）で、Java の例外チェーンの cause に相当する。
 */
export class TranscriptsUnavailableError extends Error {}

/**
 * The environment this module reads, validated once and returned together.
 *
 * Both halves come from the environment the CLI exported, never from an argument:
 * a path the model can choose is a path the model can point somewhere flattering.
 * `QWEN_CODE_PROJECT_DIR` exists because the project dir is keyed on the session's
 * *launch* cwd, and this subcommand may well be running inside a PR worktree the
 * skill `cd`-ed into — recomputing it from `process.cwd()` yields a directory that
 * never existed. Callers that need both halves (the chat file lives beside the
 * subagent dir) take them here rather than re-reading the env after `transcriptDir`
 * validated it.
 *
 * 日本語
 * このモジュールが読む環境変数を一度だけ検証し、まとめて返す。
 *
 * どちらの値も CLI がエクスポートした環境変数から得て、引数からは受け取らない。モデルが選べるパスは、モデルが
 * 都合のよい場所に向けられるパスである。`QWEN_CODE_PROJECT_DIR` が存在するのは、プロジェクトディレクトリが
 * セッションの「起動時の」cwd をキーにしているためで、このサブコマンドはスキルが `cd` した PR の worktree 内で
 * 動いているかもしれない。`process.cwd()` から再計算すると存在しないディレクトリになる。両方の値が必要な
 * 呼び出し側（チャットファイルはサブエージェントディレクトリの隣にある）は、`transcriptDir` の検証後に環境変数を
 * 読み直すのではなく、ここから受け取る。
 * 【補足】`env: NodeJS.ProcessEnv = process.env` はデフォルト引数。テストでは任意の env オブジェクトを渡せる。
 */
export function transcriptPaths(env: NodeJS.ProcessEnv = process.env): {
  projectDir: string;
  sessionId: string;
  dir: string;
} {
  const projectDir = env['QWEN_CODE_PROJECT_DIR']?.trim();
  const sessionId = env['QWEN_CODE_SESSION_ID']?.trim();
  if (!projectDir || !sessionId) {
    throw new TranscriptsUnavailableError(
      'the CLI did not export QWEN_CODE_PROJECT_DIR / QWEN_CODE_SESSION_ID, so ' +
        "this run cannot find the harness's record of what its agents did",
    );
  }
  return {
    projectDir,
    sessionId,
    // The harness writes the directory under the SANITIZED id
    // (`getSubagentSessionDir` maps everything outside [A-Za-z0-9_-] to '_'),
    // so the lookup must apply the same mapping: joined raw, any id carrying
    // a dot reaches a path that does not exist, and every reader silently
    // sees nothing while the harness's records sit one underscore away.
    // ハーネスはディレクトリを「サニタイズ後の」ID で作る（`getSubagentSessionDir` は [A-Za-z0-9_-] 以外を '_' に
    // 置き換える）ので、参照側も同じ変換をかける必要がある。生の ID で join すると、ドットを含む ID では存在しない
    // パスになり、ハーネスの記録がアンダースコア 1 つ違いの場所にあるのに、すべての読み手が黙って何も見ないことになる。
    dir: join(projectDir, 'subagents', sanitizeFilenameComponent(sessionId)),
  };
}

/** Where this session's subagent transcripts live. （このセッションのサブエージェントのトランスクリプトがある場所。） */
export function transcriptDir(env: NodeJS.ProcessEnv = process.env): string {
  return transcriptPaths(env).dir;
}

/** Text out of a record's message parts. （レコードの message.parts からテキストを取り出して連結する。） */
export function textOf(rec: Record<string, unknown>): string {
  const msg = rec['message'] as { parts?: unknown } | undefined;
  const parts = Array.isArray(msg?.parts) ? msg.parts : [];
  return parts
    .map((p) => (p as { text?: unknown }).text)
    .filter((t): t is string => typeof t === 'string')
    .join('');
}

/**
 * The record's RETURN text: text parts minus thinking. The runtime emits
 * ROUND_TEXT carrying `{text, thought: true}` parts BEFORE the round's tool
 * calls, so a thinking-mode agent killed between the two leaves a complete
 * thought-only record as its last line — and counting thoughts made that
 * internal reasoning the agent's `finalText` with `returned: true`. The
 * runtime's own final-text extraction excludes thoughts; this mirrors it.
 *
 * 日本語
 * レコードの「返答」テキスト。テキストパートから思考（thinking）を除いたもの。ランタイムは ROUND_TEXT として
 * `{text, thought: true}` パートを、そのラウンドのツール呼び出しより「前に」出力する。そのため思考モードの
 * エージェントが両者の間で強制終了されると、最後の行が思考だけの完全なレコードになり、思考を数えるとその内部推論が
 * `returned: true` の `finalText` になってしまっていた。ランタイム自身の最終テキスト抽出は思考を除外しており、
 * これはそれに合わせている。
 */
function returnTextOf(rec: Record<string, unknown>): string {
  const msg = rec['message'] as { parts?: unknown } | undefined;
  const parts = Array.isArray(msg?.parts) ? msg.parts : [];
  return parts
    .filter((p) => (p as { thought?: unknown }).thought !== true)
    .map((p) => (p as { text?: unknown }).text)
    .filter((t): t is string => typeof t === 'string')
    .join('');
}

/**
 * Did this tool result come back as an error?
 *
 * The whiff bar is a *successful* call, not any call. The agent runtime writes a
 * `functionCall` record before the permission check and before the tool runs, and
 * it writes one for a hallucinated tool name too. So a single invented or denied
 * call would otherwise clear a bar set at "made a tool call" while having read
 * precisely nothing.
 *
 * Read the response object itself, not the stringified record. A tool whose
 * *output* happens to contain the text `"error":` — a JSON payload with an
 * `error: null` field, a log line, this very file quoted in a diff — is not a
 * failed call, and treating it as one would mark a working agent idle.
 *
 * 日本語
 * このツール結果はエラーとして返ったか？
 *
 * 空振り判定の基準は「成功した」呼び出しであって、任意の呼び出しではない。エージェントランタイムは権限チェックや
 * ツール実行の前に `functionCall` レコードを書き、存在しない（幻覚の）ツール名に対しても書く。基準を「ツール呼び出しを
 * した」にすると、捏造や拒否された呼び出し 1 回で、何も読んでいないのに基準を満たしてしまう。
 *
 * 文字列化したレコードではなくレスポンスオブジェクト自体を見る。出力にたまたま `"error":` という文字列を含む
 * ツール（`error: null` フィールドを持つ JSON、ログ行、差分中に引用されたこのファイル自体など）は失敗した呼び出し
 * ではなく、失敗扱いすると作業中のエージェントを怠けていると判定してしまう。
 */
function isErrorPart(part: FunctionResponsePart): boolean {
  const resp = part.functionResponse?.response as
    | Record<string, unknown>
    | undefined;
  return !!resp && resp['error'] !== undefined && resp['error'] !== null;
}

// 【補足】Gemini 形式のメッセージパートのうち、ここで使うフィールドだけを持つ最小限の型。値は JSON 由来で信用できないため
// すべて unknown とし、使う側で typeof などで確認する（Java の Object を instanceof で確認するのに近い）。
interface FunctionCallPart {
  functionCall?: { id?: unknown; name?: unknown; args?: unknown };
}
interface FunctionResponsePart {
  functionResponse?: { id?: unknown; response?: unknown };
}

/**
 * The diff lines a `read_file` call asked for, 1-based and inclusive.
 *
 * `read_file`'s `offset` is a 0-based line offset. A call with no `limit` asks
 * for as much as one read returns, which is a character budget, not a line count
 * — so it is not a range, and this returns null rather than guessing one. That is
 * deliberate: a guess here would credit a chunk to an agent that read the first
 * screenful of a diff and stopped.
 *
 * 日本語
 * `read_file` 呼び出しが要求した差分の行範囲（1 始まり、両端を含む）。
 *
 * `read_file` の `offset` は 0 始まりの行オフセット。`limit` のない呼び出しは 1 回の読み取りで返る分だけを要求し、
 * それは行数ではなく文字数の予算なので範囲とはいえない。よって推測せず null を返す。これは意図的で、ここで推測すると
 * 差分の最初の 1 画面だけ読んでやめたエージェントにチャンクを認定してしまう。
 * 【補足】例: offset=10, limit=50 → [11, 60]。
 */
function rangeOf(args: Record<string, unknown>): [number, number] | null {
  const offset = args['offset'];
  const limit = args['limit'];
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
    return null;
  }
  const off =
    typeof offset === 'number' && Number.isInteger(offset) && offset >= 0
      ? offset
      : 0;
  return [off + 1, off + limit];
}

/**
 * Do these serialized tool-call args name the EXACT `path`?
 *
 * The comparison is against the whole JSON string value — `JSON.stringify`
 * carries the closing quote — so a `${path}.bak`, or any longer path holding
 * this one as a prefix, is NOT credited. Every certification atom that asks
 * "did the agent name this file" routes here: the diff-read half in
 * `parseTranscript` below, and the brief / findings atoms in
 * `certification.ts`. One copy, so a fix to the match semantics
 * (normalisation, escaping, a stricter compare) reaches the whole bar at once
 * rather than half of it.
 *
 * NOT `namesPath` in `findings.ts`: that one matches a path mentioned in
 * PROSE on a name boundary, so it credits `rm /plan/chunk-3.brief.md` for
 * naming the brief. Crediting an agent for deleting a file it never opened is
 * precisely what this predicate must not do, which is why the two keep
 * separate names.
 *
 * 日本語
 * 文字列化されたツール呼び出し引数が、`path` と「完全に一致する」パスを指しているか？
 *
 * 比較対象は JSON 文字列値全体で、`JSON.stringify` は閉じ引用符まで含むので、`${path}.bak` やこのパスを接頭辞に持つ
 * より長いパスは一致と認めない。「エージェントはこのファイルを名指ししたか」を問う認定要素はすべてここを通る。
 * 下の `parseTranscript` の差分読み取り判定と、`certification.ts` の brief / findings 判定である。実装を 1 か所に
 * まとめることで、一致判定の修正（正規化、エスケープ、より厳密な比較）が基準の半分ではなく全体に一度に届く。
 *
 * `findings.ts` の `namesPath` とは別物である。あちらは「文章中」で名前境界に沿って言及されたパスに一致するので、
 * `rm /plan/chunk-3.brief.md` を指示書を名指ししたと認める。開いてもいないファイルを削除したことでエージェントを
 * 認めるのは、まさにこの述語がしてはならないことであり、だから 2 つは別の名前を持っている。
 * 【補足】例: path が `/tmp/d.diff` なら、引数 JSON に `"/tmp/d.diff"`（引用符込み）が含まれるかを見る。
 */
export function serializedArgsNamePath(
  serializedArgs: string,
  path: string,
): boolean {
  return serializedArgs.includes(JSON.stringify(path));
}

/**
 * Parse one transcript. Returns null for a file that is not one.
 *
 * `diffPath` is what makes a call "a read of the diff" rather than "a call". Pass
 * it and `diffToolCalls` is populated; omit it and the field stays 0.
 *
 * 日本語
 * トランスクリプト 1 件を解析する。トランスクリプトでないファイルなら null を返す。
 *
 * 呼び出しを単なる「呼び出し」ではなく「差分の読み取り」にするのが `diffPath` である。渡せば `diffToolCalls` が
 * 埋まり、省略するとそのフィールドは 0 のまま。
 * 【補足】処理の概要: JSONL を 1 行ずつ JSON.parse し、(1) agentId / agentName / sessionId を拾い、(2) 最初の user
 * レコードを起動プロンプトとし、(3) functionCall と functionResponse を id（無ければ出現順）で対応付けて成功数を数え、
 * (4) 最後のアシスタントテキスト、その後のツール通信の有無、`.meta.json` サイドカー（diedPerSidecar()）から
 * returned を決める。agentId が無い場合とセッション刻印が矛盾する場合は null を返す。
 */
function parseTranscript(file: string, diffPath?: string): AgentRecord | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split('\n').filter((l) => l.trim());
  if (lines.length === 0) return null;

  let agentId = '';
  let agentName = '';
  let recordedSession = '';
  let sessionConflict = false;
  let launchPrompt = '';
  let finalText = '';
  let toolTrafficAfterText = true;
  let successfulToolCalls = 0;
  let diffToolCalls = 0;

  // Calls awaiting their result, carrying what we need from them: did the call
  // name the diff, and over which lines? The harness stamps a matching `id` on
  // both halves, so the pairing is exact rather than positional — a turn that
  // issues three calls at once used to be counted as one, and its results
  // attributed by a stack.
  // 結果待ちの呼び出しと、そこから必要な情報（差分を名指ししたか、どの行範囲か）。ハーネスは呼び出しと結果の
  // 両方に同じ `id` を刻むので、対応付けは位置ではなく厳密に行える。以前は 1 ターンで 3 つ同時に出した呼び出しが
  // 1 つと数えられ、結果はスタックで割り当てられていた。
  // 【補足】関数内でインターフェースを宣言できる（このスコープ内でだけ使う型）。
  interface Pending {
    namedTheDiff: boolean;
    readFile: boolean;
    range: [number, number] | null;
    args: string;
  }
  const diffReads: Array<[number, number]> = [];
  const successfulCallArgs: string[] = [];
  const successfulReadFileArgs: string[] = [];
  const byId = new Map<string, Pending>();
  const anonymous: Pending[] = [];

  for (const line of lines) {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // A partial last line: an agent still running. Skip it.（書きかけの最終行＝実行中のエージェント。読み飛ばす。）
    }
    if (!agentId && typeof rec['agentId'] === 'string')
      agentId = rec['agentId'];
    if (!agentName && typeof rec['agentName'] === 'string') {
      agentName = rec['agentName'];
    }
    if (typeof rec['sessionId'] === 'string' && rec['sessionId'] !== '') {
      if (!recordedSession) {
        recordedSession = rec['sessionId'];
      } else if (rec['sessionId'] !== recordedSession) {
        // A transcript whose head is stamped with one session and whose tail
        // carries another is a GRAFT: a forged head (the launch prompt is
        // deterministic per plan) spliced onto another session's genuine
        // records would otherwise pass the ownership check, which keys on
        // the first stamp. One file, one session — a conflict rejects the
        // whole record. Unstamped lines stay accepted for older harness
        // writes.
        // 先頭に 1 つのセッション、末尾に別のセッションが刻まれたトランスクリプトは「接ぎ木（graft）」である。
        // 偽造した先頭（起動プロンプトは計画ごとに決定的）を別セッションの本物のレコードに継ぎ足すと、最初の刻印で
        // 判定する所有権チェックを通ってしまう。1 ファイル 1 セッションとし、矛盾があればレコード全体を拒否する。
        // 刻印のない行は古いハーネスの書き込みとして引き続き受け入れる。
        sessionConflict = true;
      }
    }

    const type = rec['type'];

    // The first `user` record is the launch prompt: the harness writes it when it
    // attaches, before the model has produced anything.
    // 最初の `user` レコードが起動プロンプト。ハーネスはモデルが何かを出力する前、アタッチ時にこれを書く。
    if (!launchPrompt && type === 'user') launchPrompt = textOf(rec);

    // Read the message PARTS, not a regex over the serialized record. An agent
    // reviewing this module's own diff will have `"functionCall"` and
    // `"functionResponse"` sitting inside a `read_file` result as ordinary text,
    // and a substring match would count that as a tool call the agent never made.
    // シリアライズしたレコードに正規表現をかけるのではなく、メッセージの PARTS を読む。このモジュール自身の差分を
    // レビューするエージェントでは、`read_file` の結果の中に `"functionCall"` や `"functionResponse"` が普通の
    // テキストとして含まれ、部分文字列一致だとエージェントがしていないツール呼び出しを数えてしまう。
    const msg = rec['message'] as { parts?: unknown } | undefined;
    const parts = Array.isArray(msg?.parts) ? msg.parts : [];

    for (const part of parts) {
      const fc = (part as FunctionCallPart).functionCall;
      if (!fc) continue;
      // Serialize only the ARGUMENTS. The diff path is a path the agent was told
      // to open; a tool *result* that quotes it (a grep over `.qwen/tmp`, this
      // file in a diff) says nothing about what the agent opened.
      // 「引数」だけをシリアライズする。差分パスはエージェントが開くよう指示されたパスであり、それを引用する
      // ツールの「結果」（`.qwen/tmp` への grep、差分中のこのファイル）は、エージェントが何を開いたかを何も示さない。
      const args = (fc.args ?? {}) as Record<string, unknown>;
      const namedTheDiff = diffPath
        ? serializedArgsNamePath(JSON.stringify(args), diffPath)
        : false;
      const pending: Pending = {
        namedTheDiff,
        readFile: fc.name === ToolNames.READ_FILE,
        range: namedTheDiff ? rangeOf(args) : null,
        args: JSON.stringify(args),
      };
      // 【補足】id があれば id で、無ければ出現順のキュー（anonymous）で結果と対応付ける。
      if (typeof fc.id === 'string' && fc.id) byId.set(fc.id, pending);
      else anonymous.push(pending);
    }

    for (const part of parts) {
      const fr = (part as FunctionResponsePart).functionResponse;
      if (!fr) continue;
      let pending: Pending;
      if (typeof fr.id === 'string' && byId.has(fr.id)) {
        pending = byId.get(fr.id) as Pending;
        byId.delete(fr.id);
      } else if (anonymous.length > 0) {
        // FIFO, not LIFO: a JSONL transcript is chronological, so the oldest
        // un-paired call is the one this earliest un-paired result belongs to.
        // LIFO ではなく FIFO。JSONL トランスクリプトは時系列なので、最も古い未対応の呼び出しが、この最も早い
        // 未対応の結果の持ち主である。
        pending = anonymous.shift() as Pending;
      } else {
        // A result with no call before it is not evidence of a call.
        // 先行する呼び出しのない結果は、呼び出しの証拠にならない。
        continue;
      }
      if (!isErrorPart(part as FunctionResponsePart)) {
        successfulToolCalls++;
        successfulCallArgs.push(pending.args);
        if (pending.readFile) successfulReadFileArgs.push(pending.args);
        if (pending.namedTheDiff) {
          diffToolCalls++;
          if (pending.range) diffReads.push(pending.range);
        }
      }
    }

    if (type === 'assistant') {
      // Thoughts excluded: a thought-only round is not a return, and its
      // reasoning must never be handed downstream as the agent's verdict.
      // 思考は除外する。思考だけのラウンドは返答ではなく、その推論をエージェントの結論として後段に渡してはならない。
      const t = returnTextOf(rec);
      if (t) {
        finalText = t;
        toolTrafficAfterText = false;
      }
    }
    // Any function call or response AFTER the text marks it as progress —
    // the agent went on working, so that text was narration, not a return.
    // テキストの「後」に関数呼び出しや応答があれば途中経過とみなす。エージェントは作業を続けたので、
    // そのテキストは語り（narration）であって返答ではない。
    if (parts.some((p) => (p as FunctionCallPart).functionCall !== undefined))
      toolTrafficAfterText = true;
    if (
      parts.some(
        (p) => (p as FunctionResponsePart).functionResponse !== undefined,
      )
    )
      toolTrafficAfterText = true;
  }

  if (!agentId) return null;
  if (sessionConflict) return null;

  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    /* gone between readdir and stat */
    // readdir と stat の間にファイルが消えた場合。mtimeMs は 0 のままにする。
  }

  return {
    agentId,
    agentName,
    recordedSession,
    launchPrompt,
    successfulToolCalls,
    diffToolCalls,
    diffReads,
    successfulCallArgs,
    successfulReadFileArgs,
    finalText,
    returned:
      finalText.trim() !== '' && !toolTrafficAfterText && !diedPerSidecar(file),
    mtimeMs,
  };
}

/**
 * Does the harness's own lifecycle record say this agent never finished?
 *
 * The transcript alone cannot: the harness appends ROUND_TEXT before the
 * round's tool calls and writes NO terminal record on completion, so an
 * agent killed after a text flush and before its next record ends
 * IDENTICALLY to a completed one. The `agent-<id>.meta.json` sidecar is the
 * authoritative signal — a killed agent's persisted status stays 'running'.
 * Any persisted status other than 'completed' (running, paused, failed,
 * cancelled) means the final text is where the agent WAS, not what it
 * concluded. A missing or unreadable sidecar proves nothing and changes
 * nothing: content inference stands, so older harness writes and fixtures
 * without sidecars keep their meaning.
 *
 * 日本語
 * ハーネス自身のライフサイクル記録は、このエージェントが完了しなかったと言っているか？
 *
 * トランスクリプトだけでは判断できない。ハーネスはラウンドのツール呼び出しの前に ROUND_TEXT を追記し、完了時に
 * 終端レコードを書かないので、テキストをフラッシュした後、次のレコードの前に強制終了されたエージェントは、完了した
 * ものと「まったく同じ」終わり方になる。`agent-<id>.meta.json` サイドカーファイルが権威ある信号で、強制終了された
 * エージェントの保存済み status は 'running' のまま残る。'completed' 以外の保存済み status（running, paused, failed,
 * cancelled）は、最終テキストがエージェントの「到達点」であって結論ではないことを意味する。サイドカーが無い・読めない
 * 場合は何も証明せず何も変えない。内容による推定がそのまま有効なので、古いハーネスの書き込みやサイドカーのない
 * テストフィクスチャも意味を保つ。
 */
function diedPerSidecar(transcriptFile: string): boolean {
  const metaPath = transcriptFile.replace(/\.jsonl$/, '.meta.json');
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      status?: unknown;
    };
    return typeof meta.status === 'string' && meta.status !== 'completed';
  } catch {
    return false;
  }
}

/**
 * The session's subagent transcript files, one listing every reader shares.
 *
 * The coverage gate and the cost ledger both claim to read "the same records",
 * and the harness writes sibling file kinds per agent (`.meta.json`,
 * `.jsonl.stream`) with a generalized `<kind>-<id>.jsonl` namespace planned —
 * so the definition of "which files are transcripts" lives here, once, not in
 * each reader's own filter. Throws on any readdir failure; what the caller
 * does with that (name the fault, or treat an absent dir as "no agents") is
 * its decision.
 *
 * 日本語
 * セッションのサブエージェントのトランスクリプトファイル一覧。すべての読み手が共有する 1 つの一覧である。
 *
 * カバレッジゲートとコスト台帳はどちらも「同じ記録」を読むと主張し、ハーネスはエージェントごとに兄弟ファイル
 * （`.meta.json`, `.jsonl.stream`）を書き、汎用的な `<kind>-<id>.jsonl` 名前空間も予定されている。だから
 * 「どのファイルがトランスクリプトか」の定義は各読み手のフィルターではなく、ここ 1 か所に置く。readdir の失敗は
 * すべて例外として投げる。それをどう扱うか（障害として報告するか、ディレクトリ不在を「エージェントなし」とするか）は
 * 呼び出し側が決める。
 */
export function listAgentTranscriptFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
}

/**
 * Every subagent this session launched, as the harness recorded it.
 *
 * `since` drops transcripts older than the plan they are supposed to be evidence
 * for. The transcript dir is scoped to the *session*, not the review, and nothing
 * prunes it — so a second `/review` in one session would otherwise be satisfied
 * by the first one's agents, and the diff path is stable across runs, so the
 * collision is silent. Pass the plan's mtime.
 *
 * 日本語
 * このセッションが起動したすべてのサブエージェント（ハーネスの記録どおり）。
 *
 * `since` は、証拠となるべき計画より古いトランスクリプトを除外する。トランスクリプトディレクトリはレビュー単位ではなく
 * 「セッション」単位で、誰も掃除しない。除外しないと、1 セッション内の 2 回目の `/review` が 1 回目のエージェントで
 * 満たされてしまい、差分パスは実行をまたいで同じなので衝突は黙って起こる。計画ファイルの mtime を渡すこと。
 */
export function readTranscripts(
  since?: number,
  env: NodeJS.ProcessEnv = process.env,
  diffPath?: string,
): AgentRecord[] {
  const dir = transcriptDir(env);
  let names: string[];
  try {
    names = listAgentTranscriptFiles(dir);
  } catch (err) {
    // No directory at all is an *infrastructure* fact, not a verdict about the
    // agents. Conflating the two would let a read-only HOME or a full disk read
    // as "every agent idled" and block every review with no diagnosable cause.
    // ディレクトリがまったく無いのは「基盤」の事実であり、エージェントについての判定ではない。両者を混同すると、
    // 読み取り専用の HOME やディスク満杯が「全エージェントが怠けた」と読まれ、原因不明のまますべてのレビューを止めてしまう。
    throw new TranscriptsUnavailableError(
      `no subagent transcripts at ${dir} (${(err as Error).message}). The ` +
        'harness writes one per agent; if there are none, either no agents ran ' +
        'or the harness could not write them.',
      // The original errno travels with it: a caller that tolerates "the dir
      // does not exist yet" must be able to tell that apart from EACCES/EIO,
      // and the flattened message string cannot say which it was.
      // 元の errno も一緒に渡す。「ディレクトリがまだ無い」を許容する呼び出し側は、それを EACCES/EIO と区別できる
      // 必要があり、平坦化したメッセージ文字列ではどれだったか分からない。
      { cause: err },
    );
  }

  // The same ownership check the prior directories get. A record stamped
  // with a DIFFERENT session was copied here — `since` cannot catch it (a
  // copy gets a fresh mtime) and the launch-prompt pairing passes (prompts
  // are deterministic per plan) — and a copy is not evidence of THIS
  // session's work any more than it was of the attempt it was planted in.
  // 以前のセッションのディレクトリと同じ所有権チェック。「別の」セッションが刻まれたレコードはここにコピーされた
  // ものである。`since` では捕まえられず（コピーは新しい mtime を得る）、起動プロンプトの対応付けも通る（プロンプトは
  // 計画ごとに決定的）。コピーは、仕込まれた先の試行の証拠でないのと同様に、「この」セッションの作業の証拠でもない。
  return recordsIn(dir, names, since, diffPath, {
    sessionId: transcriptPaths(env).sessionId,
  });
}

/**
 * The files-to-records pipeline, in ONE place.
 *
 * Both readers below walk it — the current session's directory and each
 * prior session's — so a record-level filter or validation added here cannot
 * apply to live evidence while silently bypassing recovered evidence, which
 * is precisely the evidence a fabrication concern is about. The callers keep
 * only the policy that genuinely differs between them: throw versus skip on
 * an unreadable directory.
 *
 * 日本語
 * ファイル群からレコード群への変換処理を 1 か所にまとめたもの。
 *
 * 下の 2 つの読み手（現在のセッションのディレクトリと、以前の各セッションのディレクトリ）がどちらもこれを通る。
 * そのためここに追加したレコード単位のフィルターや検証が、現在の証拠には効くのに回復した証拠を黙って素通りさせる、
 * ということが起こらない。捏造が懸念されるのはまさに回復した証拠である。呼び出し側に残すのは本当に異なる方針だけ、
 * つまり読めないディレクトリで例外を投げるか読み飛ばすかである。
 */
function recordsIn(
  dir: string,
  names: string[],
  since: number | undefined,
  diffPath: string | undefined,
  opts: { sessionId?: string; until?: number } = {},
): AgentRecord[] {
  const out: AgentRecord[] = [];
  for (const name of names) {
    const rec = parseTranscript(join(dir, name), diffPath);
    if (!rec) continue;
    if (since !== undefined && rec.mtimeMs < since) continue;
    // Each attempt's window closes when the next one opened: a session that
    // kept running after the resume took over is no longer this review's,
    // and its later transcripts must not be credited to it.
    // 各試行の時間窓は次の試行が始まった時点で閉じる。再開に引き継がれた後も動き続けたセッションはもうこのレビューの
    // ものではなく、その後のトランスクリプトをこのレビューの実績にしてはならない。
    if (opts.until !== undefined && rec.mtimeMs >= opts.until) continue;
    // The record must belong to the directory that supplied it. The harness
    // stamps the session on its records; a file that names a DIFFERENT one
    // was copied there, and a copy is not evidence of the attempt whose
    // directory it sits in. A record with no stamp is accepted — older
    // harness writes carry none — but a mismatch is refused.
    // レコードは、それを提供したディレクトリのものでなければならない。ハーネスはレコードにセッションを刻むので、
    // 「別の」セッションを名乗るファイルはそこへコピーされたものであり、置かれたディレクトリの試行の証拠ではない。
    // 刻印のないレコードは受け入れる（古いハーネスは刻まない）が、不一致は拒否する。
    // 【補足】比較は大文字小文字を区別しない（toLowerCase）。
    if (
      opts.sessionId !== undefined &&
      rec.recordedSession !== '' &&
      rec.recordedSession.toLowerCase() !== opts.sessionId.toLowerCase()
    ) {
      continue;
    }
    out.push(rec);
  }
  return out;
}

/**
 * The EARLIER sessions of this run, as directories that are actually inside
 * the harness's own tree.
 *
 * The ledger's charset gate keeps an id from traversing out with `..` or a
 * separator, but `subagents/<id>` can itself BE a symlink — and `readdirSync`
 * and `readFileSync` follow one. That would defeat the containment this
 * feature's threat model rests on ("a fabricated id can at most point a
 * reader at a directory inside the harness's own subagents tree"), so a
 * symlinked (or unstattable) prior directory is skipped: invisible evidence
 * re-owes the work, which is the failure direction every reader here takes.
 *
 * Shared by every prior-session consumer — the transcript union and the cost
 * ledger both assemble their paths from this, so the guard cannot be
 * bypassed by a call site that builds its own `join`.
 *
 * 日本語
 * この実行の「以前の」セッションを、実際にハーネス自身のツリー内にあるディレクトリとして返す。
 *
 * 台帳（ledger）の文字種チェックにより ID が `..` や区切り文字で外へ出ることは防げるが、`subagents/<id>` 自体が
 * シンボリックリンクでありうるし、`readdirSync` と `readFileSync` はそれを辿る。それではこの機能の脅威モデルが前提と
 * する封じ込め（「捏造された ID でも、せいぜいハーネス自身の subagents ツリー内のディレクトリを指せるだけ」）が
 * 崩れるので、シンボリックリンクの（または stat できない）以前のディレクトリは読み飛ばす。見えない証拠は作業のやり直しを
 * 求めることになり、それはここのすべての読み手がとる失敗方向である。
 *
 * 以前のセッションを使うすべての利用者（トランスクリプトの和集合とコスト台帳）がパスをここから組み立てるので、
 * 独自に `join` する呼び出し箇所によってこのガードが迂回されることはない。
 * 【補足】以前のセッション ID 一覧は ./run-ledger.ts の priorSessionEntries() から得る。
 */
export function priorSessionDirs(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Array<{
  sessionId: string;
  dir: string;
  chatFile: string;
  /** When the NEXT attempt began — this one's upper window. （「次の」試行が始まった時刻。この試行の時間窓の上限。） */
  endsAtMs: number | null;
}> {
  const { projectDir } = transcriptPaths(env);
  const out: Array<{
    sessionId: string;
    dir: string;
    chatFile: string;
    endsAtMs: number | null;
  }> = [];
  for (const { sessionId, endsAtMs } of priorSessionEntries(planPath, env)) {
    const dir = join(
      projectDir,
      'subagents',
      sanitizeFilenameComponent(sessionId),
    );
    try {
      if (lstatSync(dir).isSymbolicLink()) continue;
    } catch {
      // Absent (the attempt died before launching any agent) or unstattable:
      // either way there is nothing here this run may read.
      // 存在しない（試行がエージェントを 1 つも起動する前に落ちた）か stat できない。いずれにせよ、この実行が
      // 読んでよいものはここに無い。
      continue;
    }
    out.push({
      sessionId,
      dir,
      chatFile: join(projectDir, 'chats', `${sessionId}.jsonl`),
      endsAtMs,
    });
  }
  return out;
}

/**
 * Every subagent THIS RUN launched, across all of the run's sessions.
 *
 * The single-session `readTranscripts` contract is preserved exactly for the
 * current session: an unreadable current directory is an infrastructure fact
 * and throws. A prior session's directory that cannot be read is different —
 * its absence only means the earlier attempt's evidence is invisible, and the
 * failure direction of invisible evidence is "require the work again", which
 * every downstream gate already implements. So prior directories are skipped
 * silently, never fabricated and never fatal.
 *
 * `since` stays the plan's mtime: a resumed run deliberately does not rewrite
 * the plan, which is what keeps the first attempt's records inside the fence.
 *
 * `currentDirOptional` exists for exactly one caller shape: a resumed run
 * reading the PREVIOUS attempt's evidence before this session has launched
 * any agent — the harness creates `subagents/<session>` on the first launch,
 * so at that moment the current directory legitimately does not exist. It is
 * deliberately narrow on both axes: only ENOENT is absorbed (a permission or
 * I/O fault on an existing directory is a live infrastructure fault), and
 * only when this run actually has prior-session evidence to read instead —
 * a run with no ledger and no directory has shown nothing, which is the
 * infrastructure fact this module has always refused to certify past. A
 * missing ENVIRONMENT (no session id, no project dir) still throws.
 *
 * 日本語
 * 「この実行」が起動したすべてのサブエージェントを、実行の全セッションにわたって返す。
 *
 * 現在のセッションについては、単一セッション版 `readTranscripts` の契約をそのまま保つ。現在のディレクトリが読めない
 * のは基盤の事実であり、例外を投げる。以前のセッションのディレクトリが読めない場合は別で、それは以前の試行の証拠が
 * 見えないことを意味するだけである。見えない証拠の失敗方向は「作業をもう一度要求する」で、後段のすべてのゲートが
 * 既にそう実装している。よって以前のディレクトリは黙って読み飛ばし、捏造もせず致命的エラーにもしない。
 *
 * `since` は計画の mtime のままでよい。再開した実行は意図的に計画を書き換えないので、最初の試行のレコードも境界内に残る。
 *
 * `currentDirOptional` はちょうど 1 種類の呼び出し方のためにある。再開した実行が、このセッションでまだエージェントを
 * 起動する前に、「前の」試行の証拠を読む場合だ。ハーネスは最初の起動時に `subagents/<session>` を作るので、その時点では
 * 現在のディレクトリが無いのは正当である。この許容は 2 つの軸で意図的に狭くしてある。吸収するのは ENOENT だけ
 * （既存ディレクトリでの権限や I/O の障害は現在進行形の基盤障害）で、しかもこの実行に代わりに読める以前のセッションの
 * 証拠が実際にある場合だけである。台帳もディレクトリも無い実行は何も示しておらず、それはこのモジュールが一貫して
 * 認定を拒んできた基盤の事実である。「環境変数」の欠落（セッション ID もプロジェクトディレクトリも無い）は引き続き例外を投げる。
 */
export function readRunTranscripts(
  planPath: string,
  since?: number,
  env: NodeJS.ProcessEnv = process.env,
  diffPath?: string,
  opts: { currentDirOptional?: boolean } = {},
): AgentRecord[] {
  // Validates the env first, so the optional-dir branch below can only ever
  // be absorbing "no directory yet", never "no environment".
  // 先に環境変数を検証する。これで下の「ディレクトリ省略可」分岐が吸収するのは「まだディレクトリが無い」だけになり、
  // 「環境が無い」を吸収することはない。
  transcriptPaths(env);
  const priors = priorSessionDirs(planPath, env);
  let out: AgentRecord[];
  try {
    out = readTranscripts(since, env, diffPath);
  } catch (err) {
    // 【補足】readTranscripts() が投げた TranscriptsUnavailableError の cause（元の readdir 例外）から errno コード
    // （'ENOENT' など）を取り出す。`as` は Java のキャストと違い実行時検査をしない型注釈なので、`?.` で安全に辿っている。
    const code = (
      (err as { cause?: NodeJS.ErrnoException } | undefined)?.cause as
        | NodeJS.ErrnoException
        | undefined
    )?.code;
    if (
      !(err instanceof TranscriptsUnavailableError) ||
      opts.currentDirOptional !== true ||
      // ONLY the not-created-yet case. EACCES/EIO/ENOTDIR on an existing
      // directory is a live infrastructure fault: absorbing it would let a
      // run certify on prior-session evidence alone while the current
      // session's records are unreadable and nothing says so.
      // 「まだ作られていない」場合「だけ」。既存ディレクトリでの EACCES/EIO/ENOTDIR は現在進行形の基盤障害であり、
      // 吸収すると、現在のセッションのレコードが読めないのに誰もそれを言わないまま、以前のセッションの証拠だけで
      // 認定できてしまう。
      code !== 'ENOENT' ||
      // ...and only when there IS prior evidence to read instead. With no
      // ledgered session this is a run that has shown nothing, which every
      // reader here must keep refusing to certify past.
      // ……しかも代わりに読める以前の証拠が「ある」場合だけ。台帳に記録されたセッションが無ければ、これは何も示して
      // いない実行であり、ここのすべての読み手は引き続き認定を拒まなければならない。
      priors.length === 0
    ) {
      throw err;
    }
    out = [];
  }
  for (const prior of priors) {
    let names: string[];
    try {
      names = listAgentTranscriptFiles(prior.dir);
    } catch {
      continue; // Earlier attempt's evidence invisible → its work is re-owed.（以前の試行の証拠が見えない → その作業はやり直し扱い。）
    }
    for (const rec of recordsIn(prior.dir, names, since, diffPath, {
      sessionId: prior.sessionId,
      until: prior.endsAtMs ?? undefined,
    })) {
      rec.fromPriorSession = true;
      out.push(rec);
    }
  }
  return out;
}

/**
 * Was this agent given any way to reach the diff?
 *
 * The launch prompt is the harness's record of what the orchestrator actually
 * asked for. A chunk agent whose prompt never names the diff file could not have
 * read it, however confident its answer sounds — and 23 of 23 real ones were
 * launched exactly that way, then said the sentence their prompt had handed them.
 *
 * This is checked against the *prompt*, not the agent's behaviour, because it
 * names the actor that actually failed. "Relaunch the agent" cannot fix a prompt
 * with no diff in it; the second launch is as blind as the first.
 *
 * 日本語
 * このエージェントには差分に到達する手段が与えられていたか？
 *
 * 起動プロンプトは、オーケストレーターが実際に何を依頼したかのハーネスによる記録である。プロンプトが差分ファイルを
 * 一度も名指ししないチャンク担当エージェントは、答えがどれほど自信ありげでも差分を読めたはずがない。実際の 23 体の
 * すべてがまさにそのように起動され、プロンプトに渡された文をそのまま返していた。
 *
 * これはエージェントの振る舞いではなく「プロンプト」に対して検査する。実際に失敗した主体を名指しするためである。
 * 差分の入っていないプロンプトは「エージェントを再起動する」では直らず、2 回目の起動も 1 回目と同じく盲目である。
 */
export function wasGivenTheDiff(rec: AgentRecord, diffPath: string): boolean {
  const p = rec.launchPrompt;
  if (!p) return false;
  // The diff file, by name. Nothing weaker: a bare `read_file(` in the prompt
  // proves only that *some* file was named, and a prompt that points an agent at
  // source files while never mentioning the diff is exactly as blind as one that
  // names no file at all. It would pass a `read_file`-anywhere check, be called
  // "not blind", and its silence would then be read as a whiff — sending the
  // reader to relaunch an agent whose prompt is the actual defect.
  // 差分ファイルを名前で探す。これより弱い判定は使わない。プロンプト中の単なる `read_file(` は「何か」のファイルが
  // 名指しされたことしか示さず、ソースファイルを指しつつ差分には一切触れないプロンプトは、ファイルを何も名指ししない
  // プロンプトとまったく同じく盲目である。それは「どこかに read_file があるか」の検査を通って「盲目でない」とされ、
  // 沈黙が空振りと解釈されて、プロンプトこそが欠陥であるエージェントの再起動へ読み手を誘導してしまう。
  return p.includes(diffPath);
}
