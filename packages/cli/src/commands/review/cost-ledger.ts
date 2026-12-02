/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review cost-ledger`: what this review actually cost, from the
// harness's own usage records.
//
// The number exists because it kept having to be excavated. A maintainer's
// "0.21.3 was fine, 0.21.4 got slow" was settled only by replaying a whole
// review under a telemetry exporter and hand-aggregating half a million
// telemetry lines — hours of forensics for a question one printed table
// answers. The same excavation found the money: a small +93/-48 PR at high
// effort cost 523 model calls and 37.8M input tokens, 9.7M of them a repair
// round redelivering prompts the agents had already acted on. Nobody chose
// that spend; nobody could see it either.
//
// The data was on disk the whole time: every chat and subagent transcript
// event carries `usageMetadata` (prompt / candidates / thoughts / cached
// counts). This subcommand aggregates those records — the same records
// `check-coverage` trusts for delivery, read from the same
// environment-exported location — into per-stream totals. It is
// **informational**: a ledger that cannot be computed prints why and exits 0,
// because a review must never fail on its own accounting.
//
// A "model call" is an assistant record carrying `usageMetadata`; a turn
// whose provider returned no usage is invisible, so call counts are a floor,
// not an exact API-call tally.
// qwen review cost-ledger は Harness 自身の使用量記録から、今回のレビューが実際に使った量を集計する。
// 従来は「0.21.3 では速かったのに 0.21.4 で遅くなった」という疑問に答えるだけでも、テレメトリーを有効にしてレビューを丸ごと再現し、50 万行を手で集計する必要があった。
// この調査で、+93/-48 の小さな PR の高 effort レビューにモデル呼び出し 523 回、入力 3,780 万トークンを費やし、そのうち 970 万は修正ラウンドで処理済みのプロンプトを再送した分だと分かった。
// この使用量は誰かが選んだわけでも、すぐ確認できたわけでもなかった。
// チャットとサブエージェントの記録には、プロンプト、候補、思考、キャッシュの数を示す usageMetadata がすでにある。
// check-coverage と同じ、環境変数で示された場所の記録を読み、ストリーム別に集計する。
// これは参考情報なので、算出できなければ理由を表示して終了コード 0 を返し、集計の失敗でレビュー自体を失敗させない。
// 「モデル呼び出し」は usageMetadata を持つアシスタント記録を指す。
// プロバイダーが使用量を返さないターンは見えないため、件数は API 呼び出し回数の下限である。

import type { CommandModule } from 'yargs';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseLineTolerant } from '@qwen-code/qwen-code-core';
import {
  writeStdoutLineSafe,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  transcriptPaths,
  listAgentTranscriptFiles,
  priorSessionDirs,
  TranscriptsUnavailableError,
  textOf,
} from './lib/transcripts.js';
import { labelFromIdentityLine } from './lib/agent-identity.js';
import { currentSessionEntry, priorSessionEntries } from './lib/run-ledger.js';

interface CostLedgerArgs {
  plan: string;
  out?: string;
}

interface StreamCost {
  /** `main` for the orchestrator session, else the agent file's id. */
  // 取りまとめ役のセッションなら main、それ以外はエージェントの記録ファイルの ID。
  id: string;
  /** Human label: the role parsed from the launch prompt when one is found. */
  // 表示用のラベル。
  // 起動プロンプトから役割を取得できればその役割名を使う。
  label: string;
  calls: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
  firstAt: string | null;
  lastAt: string | null;
}

interface Ledger {
  totals: Omit<StreamCost, 'id' | 'label'> & { wallSeconds: number };
  /**
   * Never null: `computeLedger` throws before folding when the current
   * session's chat holds no above-floor record, so a ledger that exists
   * always carries its main loop.
   */
  // 常に値がある。
  // 現セッションのチャットに集計開始以降の記録がなければ computeLedger は集約前に例外を送出するため、作成できた台帳には必ずメインループが載る。
  main: StreamCost;
  agents: StreamCost[];
  /**
   * How many EARLIER sessions of this run (a resumed review) contributed
   * streams. Zero on a run that never resumed; the field then reads as "this
   * ledger is one session's". The interrupted attempt's cost is part of the
   * review's cost — a resume that hid it would report a review as cheaper
   * than it was.
   */
  // 再開したレビューで、今回より前のセッションのうち使用量を加えた件数。
  // 一度も再開しなければ 0 で、この台帳が 1 セッションのみを表すと分かる。
  // 中断した試行の使用量もレビューの一部なので、再開時に隠せば実際より小さい値を報告してしまう。
  priorSessions: number;
  /**
   * Streams that exist but could not be read (a stat, read or parse failure).
   * A silent skip would present a lower total as a complete one.
   */
  // 存在するものの、属性の取得、読み取り、解析のどれかに失敗したストリーム。
  // 黙って飛ばすと、実際より小さい合計が完全な値に見えてしまう。
  missingStreams: number;
}

interface UsageEvent {
  timestampMs: number;
  timestamp: string;
  input: number;
  cached: number;
  output: number;
  thoughts: number;
}

/**
 * One read of a transcript: its usage-bearing assistant events, floor-filtered,
 * plus the launch prompt the label comes from.
 *
 * The launch prompt is the first `user` record's text — the same anchor
 * `parseTranscript` in lib/transcripts.ts uses — never a raw byte slice of the
 * file: a fork agent's transcript opens with an `agent_bootstrap` system
 * record carrying the entire inherited conversation, which can quote other
 * agents' identity lines and outgrow any fixed head window.
 *
 * Read failures throw; the caller decides what they mean — for the chat file,
 * "the ledger cannot be computed"; for one agent file, "that agent is lost".
 */
// 記録を一度読み、集計開始以降の使用量付きアシスタントイベントと、ラベルの基になる起動プロンプトを返す。
// 起動プロンプトは lib/transcripts.ts の parseTranscript と同じく、最初の user レコードの本文から取る。
// 先頭の固定バイト数で代用できない。
// 分岐したエージェントの記録は継承した会話全体を含む agent_bootstrap のシステム記録で始まり、他の担当者の識別行を引用することも、どんな固定長をも超えることもある。
// 読み取り失敗は例外とし、その意味は呼び出し側が決める。
// チャットなら台帳の算出不能、1 人分の記録ならそのエージェントの行の欠落となる。
function readUsage(
  file: string,
  floorMs: number,
  ceilingMs?: number,
): { events: UsageEvent[]; launch: string } {
  const raw = readFileSync(file, 'utf8');
  const events: UsageEvent[] = [];
  let launch = '';
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    // parseLineTolerant recovers the `}{`-glued records an interrupted append
    // leaves behind — the documented corruption shape of these incrementally
    // flushed files — and drops non-object lines, which a bare JSON.parse
    // parses happily (`null`, `42`) only to trip the property reads below.
    // parseLineTolerant は、中断した追記のため }{ と連結されたレコードを復旧する。
    // これは順次書き出すファイルで既知の破損形式である。
    // null や 42 のように、JSON.parse は成功しても後のプロパティ読み取りに適さない、オブジェクト以外の行は除外する。
    for (const rec of parseLineTolerant<Record<string, unknown>>(line, file)) {
      if (launch === '' && rec['type'] === 'user') {
        launch = textOf(rec);
      }
      if (rec['type'] !== 'assistant') continue;
      const usage = rec['usageMetadata'];
      if (usage === null || typeof usage !== 'object') continue;
      if (Array.isArray(usage)) continue;
      const u = usage as Record<string, unknown>;
      const ts = rec['timestamp'];
      if (typeof ts !== 'string') continue;
      const tsMs = Date.parse(ts);
      // The chat file spans the whole session, not the review: a `/review`
      // launched an hour into a working session would otherwise bill that hour's
      // conversation to the review. The plan's own mtime marks the review start
      // — the same floor `check-coverage` applies to transcripts.
      // チャットファイルにはレビューでなくセッション全体が入るため、作業開始 1 時間後に /review を起動した場合、その前の 1 時間の会話をレビューに計上してはならない。
      // 計画自身の更新時刻を開始時刻とし、check-coverage が記録に使う下限とそろえる。
      if (!Number.isFinite(tsMs) || tsMs < floorMs) continue;
      // A prior session's window closes when the NEXT attempt began: the old
      // CLI session may have gone on serving unrelated turns after this
      // review was interrupted, and billing those to the review is the exact
      // mirror of the omission folding prior cost exists to fix.
      // 以前のセッションの対象期間は次の試行の開始時に閉じる。
      // 中断後も元の CLI セッションで無関係な会話が続きうる。
      // 以前の分の計上漏れを補う際に、逆にその後の分まで過剰計上しないためである。
      if (ceilingMs !== undefined && tsMs >= ceilingMs) continue;
      // Finite ≥ 0, else null: the main loop coerces broken-proxy usage
      // (negative or NaN counts) before recording, but the agent path records
      // raw provider usage, and each consumer below picks its own fallback
      // for a count that did not survive the provider.
      // 有限かつ 0 以上なら値を残し、それ以外は null。
      // メインループは異常なプロキシの負数や NaN を記録前に補正するが、エージェント側はプロバイダーの値をそのまま記録する。
      // 使えない値の代替は各集計箇所で決める。
      const rawCount = (k: string): number | null => {
        const v = u[k];
        return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
      };
      const rawPrompt = rawCount('promptTokenCount');
      const rawTotal = rawCount('totalTokenCount');
      const prompt = rawPrompt ?? 0;
      const candidates = rawCount('candidatesTokenCount') ?? 0;
      events.push({
        timestampMs: tsMs,
        timestamp: ts,
        input: prompt,
        // Cached is part of the prompt it is reported with; a broken proxy
        // can report the pair inverted, and the inversion would otherwise
        // land in BOTH the rendered share and the archived --out JSON.
        // キャッシュ分は同時に報告されたプロンプトの一部である。
        // プロキシが両者の大小を逆に報告した場合は、表示する比率と --out に保存する JSON の両方を補正する。
        cached: Math.min(rawCount('cachedContentTokenCount') ?? 0, prompt),
        // `total − prompt` is the output including thinking under BOTH usage
        // conventions — reasoning inside candidates, and thoughts disjoint
        // from them — the same derivation tokenEstimation uses. Candidates
        // alone is the fallback when the provider reported no total; it stays
        // correct for the providers this CLI converts, which clamp thoughts
        // inside candidates. Derive it only when BOTH operands survived the
        // provider intact: a mixed-sign record coerces prompt to 0 while
        // keeping a positive total, and the subtraction would bill the
        // call's whole total as output.
        // 思考が candidates に含まれる方式でも独立している方式でも、total − prompt は思考を含む出力トークン数になる。
        // tokenEstimation と同じ算出法。
        // 合計が報告されなければ candidates を使う。
        // この CLI が変換するプロバイダーでは思考を candidates に含めるため、それで正しい。
        // ただし引き算は元の両値が有効な場合だけにする。
        // 負の prompt を 0 に補正し total は正数のままという記録で引くと、全トークンが出力として計上されてしまう。
        output:
          rawPrompt !== null && rawTotal !== null && rawTotal > rawPrompt
            ? rawTotal - rawPrompt
            : candidates,
        thoughts: rawCount('thoughtsTokenCount') ?? 0,
      });
    }
  }
  return { events, launch };
}

/**
 * An auditor's own brief line, exactly as `buildRoleLaunchPrompt` prints it.
 * A bare `reverse-audit--chunk-N--round-M--<hex>` path mentioned anywhere is
 * NOT this — quoted mentions must never be credited. The findings section
 * cannot inject one: since #8597 it is a pointer to a `.findings.md` file,
 * which this regex's `.brief.md` suffix cannot match, and the list itself no
 * longer rides the launch prompt.
 */
// buildRoleLaunchPrompt が出力する、監査者自身の指示書の行。
// 文章中に reverse-audit--chunk-N--round-M--<hex> とだけ書かれたパスは対象外で、引用を本人の識別に使わない。
// #8597 以降は指摘一覧自体を起動プロンプトに載せず、.findings.md への参照を置くので、.brief.md を要求する正規表現は指摘一覧の参照に一致しない。
const AUDIT_BRIEF_RE =
  /read_file\(file_path="[^"]*reverse-audit--chunk-(\d+)--round-(\d+)--[0-9a-f][^"]*\.brief\.md"\)/g;

/** A role label out of the launch prompt, else the fallback. */
// 起動プロンプトから役割ラベルを取り出し、得られなければ代替値を使う。
function labelOf(launch: string, fallback: string): string {
  // Every identity-based parse stays on the identity LINE, and nothing runs
  // at all without one at the head. The text below it — the findings section,
  // the builder's own prose — can quote budget disclosures' "(round N)",
  // other agents' `Your file:` lines, ledger rows, and `You are review agent`
  // lines — a whole-launch match would hand the quoted label to the agent
  // carrying the quote. A prompt with no identity line is an older harness's,
  // or an agent this review never launched (the session's transcript dir also
  // holds nested subagents): its free text can name anything, so keep the one
  // label it owns — the file id.
  // 識別情報は冒頭の識別行だけを解析し、それがなければ解析しない。
  // 下の指摘一覧や説明文には、使用量の「(round N)」、別の担当者の「Your file:」、台帳行、「You are review agent」などが引用される。
  // 全体を検索すると引用した担当者に引用先のラベルが付く。
  // 識別行がない記録は旧 Harness のものか、このレビューが起動していない担当者のものかもしれない。
  // セッションの記録ディレクトリには入れ子のサブエージェントも入るため、自由文から推測せず、そのファイル自身の ID を残す。
  const nl = launch.indexOf('\n');
  const identity = nl === -1 ? launch : launch.slice(0, nl);
  const parsed = labelFromIdentityLine(identity);
  if (parsed === null) return fallback;
  // A reverse-audit chunk auditor shares its launch shape with the territory
  // finder; only its brief path carries the stage and the round — without
  // it, five audit rounds fold into one row and the ledger reports one agent
  // where six pipeline stages ran. Match the agent's OWN brief line, never a
  // quoted mention: the findings section sits ABOVE the agent's own brief
  // line (foldFindings puts it there), so the last brief-shaped read_file in
  // the launch is the agent's own.
  // チャンクを逆方向から監査する担当者は、領域別の指摘担当と同じ形式で起動する。
  // 工程とラウンドが分かるのは指示書のパスだけで、それを見ないと監査 5 ラウンドを 1 行にまとめ、6 工程を担当者 1 人として報告してしまう。
  // 引用ではなく本人の指示書の行を照合する。
  // foldFindings は指摘一覧をこの行の前に配置するため、起動指示の中で最後に指示書形式の read_file が現れる行が本人のものである。
  let auditChunk: RegExpExecArray | null = null;
  for (const m of launch.matchAll(AUDIT_BRIEF_RE)) auditChunk = m;
  if (auditChunk) {
    return `audit chunk ${auditChunk[1]} (round ${auditChunk[2]})`;
  }
  // The chunk / round / owned-file grammar lives in the shared parser
  // (agent-identity.ts), alongside coverage's disclosure labels — one format,
  // one parser, so the two readers cannot drift apart again.
  // チャンク、ラウンド、担当ファイルの表記は、確認範囲の説明用ラベルとともに共通の agent-identity.ts で解析する。
  // 形式と解析処理を共有し、2 つの読み取り元で食い違わないようにする。
  return parsed;
}

function foldEvents(
  id: string,
  label: string,
  events: UsageEvent[],
): StreamCost {
  const s: StreamCost = {
    id,
    label,
    calls: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    thoughtsTokens: 0,
    firstAt: null,
    lastAt: null,
  };
  let firstMs = Number.POSITIVE_INFINITY;
  let lastMs = Number.NEGATIVE_INFINITY;
  for (const e of events) {
    s.calls += 1;
    s.inputTokens += e.input;
    s.cachedTokens += e.cached;
    s.outputTokens += e.output;
    s.thoughtsTokens += e.thoughts;
    if (e.timestampMs < firstMs) {
      firstMs = e.timestampMs;
      s.firstAt = e.timestamp;
    }
    if (e.timestampMs > lastMs) {
      lastMs = e.timestampMs;
      s.lastAt = e.timestamp;
    }
  }
  return s;
}

/** 12_345_678 → "12.3M"; 45_600 → "46k"; 890 → "890". */
function human(n: number): string {
  // 999_500 rounds to 1000k; from there up, render in M so it reads "1.0M".
  // The same boundary at the B tier keeps 1.5e9 from reading "1500.0M".
  // 999,500 を k 単位で丸めると 1000k になるので、そこからは M を使い「1.0M」と表示する。
  // 同じ規則を B の境界でも使い、15 億を「1500.0M」と表示しない。
  if (n >= 999_500_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 999_500) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** "1 call", "2 calls" — the rendered block is archived verbatim. */
// 1 回は「1 call」、2 回は「2 calls」。
// 表示ブロックはそのまま保存される。
const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The plan's mtime is the billing floor. Validate the file IS a Step 1 plan
 * report before trusting that mtime: a wrong-but-existing file (the findings
 * JSON, the report written minutes earlier) would move the floor silently in
 * either direction. The shape checked is the pair every Step 1 report carries
 * — `diffLines` and `chunks` — not `check-coverage`'s stricter contract: a
 * degraded capture (unresolvable merge base, the tiling fallback) writes
 * `diffPathAbsolute: null` with `chunks: []`, and that report's mtime is
 * still exactly the floor this ledger needs.
 */
// 集計開始時刻に使う更新時刻を信頼する前に、対象がステップ 1 の計画レポートであることを検証する。
// 存在する別のファイル（指摘 JSON、数分前のレポートなど）の時刻を使うと、期間の始まりが早くも遅くもなる。
// すべてのステップ 1 レポートが持つ diffLines と chunks を調べる。
// check-coverage のより厳しい条件までは求めない。
// 共通祖先の解決や範囲分割ができないと diffPathAbsolute: null、chunks: [] となるが、その更新時刻も集計の正しい下限である。
function planFloorMs(planPath: string): number {
  let raw: string;
  let floorMs: number;
  try {
    raw = readFileSync(planPath, 'utf8');
    floorMs = statSync(planPath).mtimeMs;
  } catch (err) {
    throw new Error(
      `could not read the plan report ${planPath}: ${(err as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const plan =
    parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : undefined;
  if (
    typeof plan?.['diffLines'] !== 'number' ||
    !Array.isArray(plan?.['chunks'])
  ) {
    throw new Error(`not a review plan report: ${planPath}`);
  }
  return floorMs;
}

/** The first and last moment a set of usage events covers. */
// 使用量イベントの集合について、最初と最後の時刻を返す。
function spanOf(events: UsageEvent[]): { firstMs: number; lastMs: number } {
  let firstMs = Number.POSITIVE_INFINITY;
  let lastMs = Number.NEGATIVE_INFINITY;
  for (const e of events) {
    if (e.timestampMs < firstMs) firstMs = e.timestampMs;
    if (e.timestampMs > lastMs) lastMs = e.timestampMs;
  }
  return Number.isFinite(firstMs)
    ? { firstMs, lastMs }
    : { firstMs: 0, lastMs: 0 };
}

export function computeLedger(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Ledger {
  const planMs = planFloorMs(planPath);
  const { projectDir, sessionId, dir } = transcriptPaths(env);
  // A review that starts inside an EXISTING session must not bill that
  // session's earlier turns; its ledger entry says when it became an attempt.
  // すでに使っていたセッションでレビューを開始しても、それより前のターンは集計しない。
  // 台帳の項目が、そのセッションで試行が始まった時刻を示す。
  const own = currentSessionEntry(planPath, env);
  const floorMs = own === null ? planMs : Math.max(planMs, own.atMs);

  const chatFile = join(projectDir, 'chats', `${sessionId}.jsonl`);
  let mainEvents: UsageEvent[];
  try {
    mainEvents = readUsage(chatFile, floorMs).events;
  } catch (err) {
    // The plan's existence proves the main loop ran: a missing or unreadable
    // chat file is an infrastructure fact (chat recording off, or a fault),
    // not a verdict that the loop made no calls. Agents-only totals would
    // read as the review's whole cost, so say the ledger cannot be computed.
    // 計画の存在によってメインループが動いたことは分かる。
    // チャットファイルがない、または読めない場合は記録無効や読み取り障害などの事情であり、呼び出しが 0 回という判定ではない。
    // エージェントだけの合計がレビュー全体の使用量に見えないよう、台帳を算出できないと知らせる。
    throw new Error(
      `could not read the chat transcript ${chatFile}: ` +
        `${(err as Error).message}`,
    );
  }
  let files: string[];
  try {
    files = listAgentTranscriptFiles(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      // No subagent dir is a real state (a low-effort review runs no agents);
      // the ledger reports what exists.
      // サブエージェントのディレクトリがない場合は正常なこともある。
      // 低 effort のレビューはエージェントを起動しないので、存在する分だけ報告する。
      files = [];
    } else {
      // EACCES/EIO/ENOTDIR are not "no agents": main-loop-only totals would
      // read as the complete ledger.
      // EACCES、EIO、ENOTDIR は「エージェントなし」ではない。
      // ここでメインループだけを合計すると、それが完全な台帳だと誤解される。
      throw new Error(
        `could not list the subagent transcripts at ${dir}: ` +
          `${(err as Error).message}`,
      );
    }
  }

  const agents: StreamCost[] = [];
  const agentEvents: UsageEvent[] = [];
  // Streams that exist but could not be read: a silent skip would present a
  // lower total as a complete one.
  // 存在するが読み取れなかったストリーム。
  // 黙って外すと少なすぎる合計を完全な結果として示してしまう。
  let missingStreams = 0;
  const readAgentDir = (
    agentDir: string,
    names: string[],
    ceilingMs?: number,
    streamFloorMs?: number,
  ): number => {
    let streams = 0;
    for (const f of names) {
      const full = join(agentDir, f);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        missingStreams++;
        continue; // Gone between listing and stat.（一覧取得後、stat の前にファイルが消えた。）
      }
      // The transcript dir is session-scoped and never pruned: files from
      // earlier reviews this session predate the floor, and a file whose last
      // write predates it cannot hold an above-floor record — the same
      // membership test `readTranscripts` applies. Skip it without opening.
      // 記録ディレクトリはセッション単位で古いファイルも残す。
      // 前回のレビューのファイルで最終更新が下限より古ければ、期間内の記録を持ちえない。
      // readTranscripts と同じ採用条件に従い、開かずに除外する。
      if (mtimeMs < (streamFloorMs ?? floorMs)) continue;
      let read: { events: UsageEvent[]; launch: string };
      try {
        read = readUsage(full, streamFloorMs ?? floorMs, ceilingMs);
      } catch {
        missingStreams++;
        continue; // This agent's record is lost; the rest still count.（このエージェントの記録は失われても、残りは引き続き集計する。）
      }
      if (read.events.length === 0) continue;
      const id = f.replace(/^agent-/, '').replace(/\.jsonl$/, '');
      agents.push(foldEvents(id, labelOf(read.launch, id), read.events));
      agentEvents.push(...read.events);
      streams++;
    }
    return streams;
  };
  readAgentDir(dir, files);

  // Earlier sessions of THIS run (a resumed review): their cost is part of
  // the review's cost. Unlike the current session, a prior session whose
  // records cannot be read only makes the ledger a floor, not a fabrication —
  // so unreadable prior state is skipped, never fatal, and the count of
  // sessions that did contribute is reported.
  // 同じレビューの過去のセッション（中断後に再開した場合）の使用量も含める。
  // 現セッションとは違い、過去の記録が読めなくても、得られた集計は実値の下限として意味がある。
  // 読み取り不能は致命的エラーにせず、実際に使用量を加えた過去のセッション数を報告する。
  const priorMainEvents: UsageEvent[] = [];
  const priorSpans: Array<{ firstMs: number; lastMs: number }> = [];
  // The prior-session events, by identity: the wall-clock sum below folds
  // each session's own span, so the current session's must exclude them.
  // 過去のセッションに属するイベントを、同一性で識別する。
  // 後の実時間計算では各セッションの区間を別々に合計するため、現セッションの区間に含めない。
  const priorEventSet = new Set<UsageEvent>();
  let priorSessions = 0;
  // Paths come from the shared accessor, which drops a symlinked prior
  // directory: the ledger reads file CONTENT with no certification step, so
  // it is the consumer a planted link would mislead most cheaply.
  // パスは共通の取得処理で得る。
  // 過去のディレクトリがシンボリックリンクの場合は除外する。
  // 台帳は追加の認定なしでファイルの内容を読むため、認めてしまうと別の記録を容易に集計してしまう。
  const priorDirs = new Map(
    priorSessionDirs(planPath, env).map((p) => [p.sessionId, p]),
  );
  for (const entry of priorSessionEntries(planPath, env)) {
    const paths = priorDirs.get(entry.sessionId);
    let contributed = 0;
    let events: UsageEvent[] = [];
    try {
      events = readUsage(
        paths?.chatFile ??
          join(projectDir, 'chats', `${entry.sessionId}.jsonl`),
        // Floored at the moment THIS attempt began — the plan floor plus
        // that session's own start. NOT the current attempt's floor, which is
        // later and would erase the prior attempt entirely.
        // この試行の開始時刻を下限とする。
        // 計画に基づく下限に加え、そのセッション自身の開始も考慮する。
        // 現在の試行の下限を使うと、過去の試行はすべてそれより前なので消えてしまう。
        Math.max(planMs, entry.atMs),
        entry.endsAtMs ?? undefined,
      ).events;
      priorMainEvents.push(...events);
      contributed += events.length;
    } catch {
      // The prior attempt's chat is lost; its agents may still count.
      // 過去の試行のチャットは失われたが、そのエージェントはまだ集計できる可能性がある。
    }
    let priorAgentEvents: UsageEvent[] = [];
    if (paths !== undefined) {
      const before = agentEvents.length;
      try {
        contributed += readAgentDir(
          paths.dir,
          listAgentTranscriptFiles(paths.dir),
          // The same window the chat gets: an interrupted CLI session whose
          // operator kept working would otherwise fold unrelated subagent
          // cost into this review.
          // チャットと同じ時間区間を使う。
          // 中断後も利用者がその CLI セッションで作業を続けたとき、後に起動した無関係のサブエージェントの使用量をこのレビューに加えないためである。
          entry.endsAtMs ?? undefined,
          Math.max(planMs, entry.atMs),
        );
      } catch (err) {
        // Absent is the legitimate state (the attempt died before launching
        // anything). Any OTHER fault is disclosed rather than silently
        // floored: the summary would otherwise announce that this session's
        // cost is included while omitting all of its agents.
        // ディレクトリが存在しないのは、試行が起動前に終了した場合に起こる正常な状態。
        // ほかの障害は知らせる。
        // そうしないと「このセッションの使用量を含む」と表示しながら、実際にはエージェントの分が丸ごと抜ける。
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          writeStderrLineSafe(
            `WARNING: could not list the prior session's subagent transcripts at ` +
              `${paths.dir} (${(err as NodeJS.ErrnoException)?.code ?? (err as Error).message}); ` +
              `that attempt's agent cost is missing from this ledger.`,
          );
        }
      }
      priorAgentEvents = agentEvents.slice(before);
    }
    // ONE span per session, from the union of its chat and agent events: the
    // agent window is nested inside the session's, so pushing both would
    // count the nested minutes twice.
    // 各セッションのチャットとエージェントのイベントを合わせて実時間の区間を 1 つ求める。
    // エージェントの活動はセッションの時間内に収まるので、別々に加えると重なる時間を二重計上する。
    const sessionEvents = [...events, ...priorAgentEvents];
    if (sessionEvents.length > 0) {
      priorSpans.push(spanOf(sessionEvents));
      for (const e of sessionEvents) priorEventSet.add(e);
    }
    if (contributed > 0) priorSessions++;
  }
  agents.sort((a, b) => b.inputTokens - a.inputTokens);

  // A present-but-empty window is not a lighter version of a missing one.
  // The recorder pre-creates the chat file and degrades permanently if its
  // first append fails, so "exists, yet no above-floor records" — with or
  // without agents — is the same infrastructure fact as "unreadable": a live
  // review holds at least one above-floor main-loop record, because the plan
  // itself is a main-loop write. Rendering a zero ledger from this shape
  // would be diffed against real numbers — exactly the fabrication the
  // refusal above names.
  // ファイルは存在しても対象期間が空なら、欠落より軽い問題とは限らない。
  // 記録処理はチャットファイルを先に作り、初回の追記に失敗するとそれ以降も記録されない。
  // レビューが動けば計画の作成自体がメインループの作業なので、期間内に少なくとも 1 件はあるはずである。
  // エージェントの有無を問わず、ファイルはあるが期間内の記録が 0 件なら、読み取り不能と同じく基盤の問題と扱う。
  // 0 の台帳を表示すれば、存在しない 0 という測定値が実際の記録と比較されてしまう。
  if (mainEvents.length === 0) {
    throw new Error(
      `could not read the chat transcript ${chatFile}: no main-loop usage ` +
        // Name the boundary that actually filtered: on a resumed or
        // long-lived session the floor is this attempt's ledger entry, not
        // the plan — and an operator pointed at "after the plan" finds
        // records plainly there and distrusts the refusal.
        // 実際の絞り込みに使った境界時刻を知らせる。
        // 再開時や長時間続くセッションでは計画の時刻ではなく、この試行の台帳項目の時刻を使う。
        // 「計画作成後」と案内するとその時刻以降の記録は見つかるため、算出不能という説明が信用されなくなる。
        (own === null
          ? 'records at or after the plan'
          : `records at or after this attempt's start (its run-ledger entry)`),
    );
  }

  // One `main` row for the run: a resumed run's orchestrator turns span two
  // chat files, but they are the same loop doing the same job. Folded after
  // the emptiness check above, which is deliberately about the CURRENT
  // session only — prior events must not vouch for a broken current chat.
  // 1 回のレビューに main 行は 1 つ。
  // 再開した取りまとめ役のターンが 2 つのチャットファイルに分かれても同じメインループによる作業である。
  // 上の空判定は現セッションだけを調べ、過去の記録で今のチャット障害を隠さないよう、その後で集約する。
  const allMainEvents = [...priorMainEvents, ...mainEvents];
  const main = foldEvents('main', 'main loop', allMainEvents);

  // The same events the per-stream rows fold, folded once more — one
  // accumulator, so a new usage counter cannot land in the rows and miss the
  // headline.
  // ストリーム別の各行で使うイベントを、同じ集計器で合計する。
  // 新しい使用量カウンターを追加したときに各行だけに載って見出しの合計から抜けることを防ぐ。
  const totals = foldEvents('totals', 'totals', [
    ...allMainEvents,
    ...agentEvents,
  ]);
  // The time this review SPENT, not the envelope it spans. On a resumed run
  // the envelope would include the dead gap between the interrupted attempt
  // and the continuation — minutes to hours of nothing — and the ledger
  // renders this as "min wall" beside real token counts. Summing each
  // session's own span is identical on a single-session run (one span) and
  // honest on a resumed one.
  // レビューに実際に費やした時間を求める。
  // 中断から再開までの数分～数時間を含む外側の時間幅を使うと、実トークン数と並ぶ「min wall」に何もしていない時間が入ってしまう。
  // 各セッション自身の実時間を加えれば、単独セッションでは同じ結果で、再開時も空白を除外できる。
  const currentEvents = [...mainEvents, ...agentEvents].filter(
    (e) => !priorEventSet.has(e),
  );
  const spans = [...priorSpans];
  if (currentEvents.length > 0) spans.push(spanOf(currentEvents));
  const wallSeconds = spans.reduce(
    (acc, sp) => acc + Math.max(0, Math.round((sp.lastMs - sp.firstMs) / 1000)),
    0,
  );

  const { id: _i, label: _l, ...totalsRest } = totals;
  return {
    totals: { ...totalsRest, wallSeconds },
    main,
    agents,
    priorSessions,
    missingStreams,
  };
}

/** The printed block: one summary line, the main loop, the top consumers. */
// 表示ブロックは要約 1 行、メインループ、使用量の多い担当者の順。
export function renderLedger(ledger: Ledger): string {
  const t = ledger.totals;
  const cachedPct =
    t.inputTokens > 0 ? Math.round((t.cachedTokens / t.inputTokens) * 100) : 0;
  const lines: string[] = [];
  lines.push(
    `Cost ledger: ${plural(t.calls, 'model call')} · ` +
      `${human(t.inputTokens)} input (${cachedPct}% cached) · ` +
      `${human(t.outputTokens)} output (${human(t.thoughtsTokens)} thinking) · ` +
      `${Math.round(t.wallSeconds / 60)} min wall`,
  );
  const m = ledger.main;
  lines.push(
    `  main loop: ${plural(m.calls, 'call')} · ${human(m.inputTokens)} in · ` +
      `${human(m.outputTokens)} out`,
  );
  if (ledger.priorSessions > 0) {
    lines.push(
      `  resumed run: totals include ${plural(ledger.priorSessions, 'earlier session')} of this review`,
    );
  }
  if (ledger.missingStreams > 0) {
    lines.push(
      `  ⚠️ ${plural(ledger.missingStreams, 'stream')} could not be read; this ledger is a floor`,
    );
  }
  if (ledger.agents.length > 0) {
    // Equal labels fold into one row marked (×N): a relaunched agent keeps
    // its label, and verify shards deliberately share one — the marker reads
    // "N runs under this label", and the repair round this ledger exists to
    // surface becomes visible, not merely present. Rounds and audit chunks
    // do NOT share labels (labelOf carries their stage and round), so a
    // five-round audit is five rows, not a phantom ×5 relaunch.
    // 同じラベルを持つ実行は（×N）を付けて 1 行にまとめる。
    // 再起動した担当者は同じラベルを使い、並列の検証分担も意図して同じものを使うので、この印は「このラベルで N 回実行」を意味する。
    // 修正時の再実行が数値だけでなく表示でも分かる。
    // 異なる監査チャンクやラウンドは labelOf が工程とラウンドを含めるため別の行になり、監査 5 ラウンドを架空の再起動 ×5 と表示しない。
    const rows: Array<{
      label: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      count: number;
    }> = [];
    for (const a of ledger.agents) {
      const row = rows.find((r) => r.label === a.label);
      if (row) {
        row.calls += a.calls;
        row.inputTokens += a.inputTokens;
        row.outputTokens += a.outputTokens;
        row.count += 1;
      } else {
        rows.push({
          label: a.label,
          calls: a.calls,
          inputTokens: a.inputTokens,
          outputTokens: a.outputTokens,
          count: 1,
        });
      }
    }
    // Rank by the folded total, not the first member's share: a doubled run
    // must not be truncated away by the half that sorted lower.
    // 最初の 1 回分でなく、同じラベルをまとめた合計で順位を決める。
    // 2 回分の片方が下位だったというだけで、大きな合計が表示から漏れるのを防ぐ。
    rows.sort((a, b) => b.inputTokens - a.inputTokens);
    lines.push(`  agent runs: ${ledger.agents.length}`);
    for (const r of rows.slice(0, 8)) {
      const label = r.count > 1 ? `${r.label} (×${r.count})` : r.label;
      lines.push(
        `    ${label}: ${plural(r.calls, 'call')} · ` +
          `${human(r.inputTokens)} in · ${human(r.outputTokens)} out`,
      );
    }
    if (rows.length > 8) {
      const rest = rows.slice(8);
      const restIn = rest.reduce((n, r) => n + r.inputTokens, 0);
      const restAgents = rest.reduce((n, r) => n + r.count, 0);
      lines.push(
        `    …and ${plural(restAgents, 'more agent')} · ` +
          `${human(restIn)} in combined`,
      );
    }
  }
  return lines.join('\n');
}

function runCostLedger(args: CostLedgerArgs): void {
  // EPIPE arrives two ways when the reader goes away (`qwen … | head`, a
  // daemon's closed redirect): a sync throw out of the write, and an async
  // 'error' event on the pipe. The safe writers catch the first; destroy the
  // stream on the second — the convention nonInteractiveCli uses — and
  // detach both listeners on exit. A review must never fail on its own
  // accounting, including the accounting of a reader that left.
  // qwen … | head やデーモンがリダイレクト先を閉じるなど、パイプの読み手がいなくなると、EPIPE は同期的な書き込み例外と非同期の error イベントの両方で届きうる。
  // 前者は書き込み処理で捕捉し、後者は nonInteractiveCli と同じくストリームを破棄する。
  // 終了時に両方のリスナーを外す。
  // 読み手が消えた場合も、使用量の集計でレビューを失敗させない。
  const stdoutErrorHandler = (err: NodeJS.ErrnoException): void => {
    if (err.code === 'EPIPE') process.stdout.destroy();
  };
  const stderrErrorHandler = (err: NodeJS.ErrnoException): void => {
    if (err.code === 'EPIPE') process.stderr.destroy();
  };
  process.stdout.on('error', stdoutErrorHandler);
  process.stderr.on('error', stderrErrorHandler);
  try {
    let ledger: Ledger;
    try {
      ledger = computeLedger(args.plan, process.env);
    } catch (err) {
      // Informational, always: a review must never fail on its own accounting.
      // 台帳は常に参考情報。
      // レビュー自身の集計でレビューを失敗させない。
      const why =
        err instanceof TranscriptsUnavailableError
          ? err.message
          : (err as Error).message;
      writeStderrLineSafe(`cost-ledger unavailable — ${why}`);
      return;
    }
    if (args.out !== undefined && args.out.length > 0) {
      // A failed archive write degrades to a warning: the ledger was computed,
      // and the exit code must stay 0 either way.
      // 保存先への書き込み失敗は警告とする。
      // 台帳の計算は済んでいるため、保存の成否にかかわらず終了コードは 0 のままとする。
      try {
        mkdirSync(dirname(resolve(args.out)), { recursive: true });
        writeFileSync(args.out, JSON.stringify(ledger, null, 2));
      } catch (err) {
        writeStderrLineSafe(
          `cost-ledger: could not write ${args.out} — ${(err as Error).message}`,
        );
      }
    }
    writeStdoutLineSafe(renderLedger(ledger));
  } finally {
    process.stdout.removeListener('error', stdoutErrorHandler);
    process.stderr.removeListener('error', stderrErrorHandler);
  }
}

export const costLedgerCommand: CommandModule = {
  command: 'cost-ledger',
  describe:
    "Aggregate this review's model-call cost from the harness's usage records",
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe:
          'The plan report from Step 1 — its mtime marks the review start',
      })
      .option('out', {
        type: 'string',
        describe: 'Also write the full ledger as JSON to this path',
      }),
  handler: (args) => {
    runCostLedger(args as unknown as CostLedgerArgs);
  },
};
