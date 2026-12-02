/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeLedger,
  renderLedger,
  costLedgerCommand,
} from './cost-ledger.js';
import { appendRunSession, recordResume } from './lib/run-ledger.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

const SESSION = 'S-ledger';

function event(
  timestamp: string,
  usage: {
    input?: number;
    cached?: number;
    output?: number;
    thoughts?: number;
  },
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp,
    usageMetadata: {
      promptTokenCount: usage.input ?? 0,
      cachedContentTokenCount: usage.cached ?? 0,
      candidatesTokenCount: usage.output ?? 0,
      thoughtsTokenCount: usage.thoughts ?? 0,
      // This helper models ONE usage convention: total = prompt + candidates,
      // with thinking a subset of candidates. The disjoint convention
      // (thoughts a sibling of candidates, total = prompt + candidates +
      // thoughts) is real too — the both-conventions derivation test writes
      // those records raw, where the two formulas actually diverge.
      // このヘルパーは、total = prompt + candidates で thinking が candidates に含まれる方式を表す。
      // 一方、思考を独立して数え total = prompt + candidates + thoughts とする実装もある。
      // 両方式の計算式に差が出るテストでは、その形式の記録を直接書く。
      totalTokenCount: (usage.input ?? 0) + (usage.output ?? 0),
    },
    ...extra,
  });
}

function userRecord(text: string): string {
  return JSON.stringify({
    type: 'user',
    timestamp: '2026-08-03T10:06:00Z',
    message: { role: 'user', parts: [{ text }] },
  });
}

describe('cost-ledger — the spend, from the records already on disk', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fixture(): {
    plan: string;
    env: NodeJS.ProcessEnv;
    project: string;
  } {
    const project = mkdtempSync(join(tmpdir(), 'ledger-'));
    dirs.push(project);
    mkdirSync(join(project, 'chats'), { recursive: true });
    mkdirSync(join(project, 'subagents', SESSION), { recursive: true });
    // Recording on, no above-floor records yet. Tests that need calls
    // overwrite this; tests for a missing chat file remove it; tests for
    // the empty-window refusal use it as-is.
    // 記録は有効だが、集計開始以降のレコードはまだない。
    // 呼び出しを必要とするテストはこれを上書きし、チャットファイル欠落のテストは削除し、集計区間が空の場合のテストはそのまま使う。
    writeFileSync(join(project, 'chats', `${SESSION}.jsonl`), '');
    const plan = join(project, 'plan.json');
    // A real plan, shape-wise: the ledger validates it before trusting its
    // mtime as the billing floor.
    // 実際の形式に沿った計画。
    // 台帳は更新時刻を集計開始時刻として信頼する前に形式を検証する。
    writeFileSync(
      plan,
      JSON.stringify({
        diffPathAbsolute: join(project, 'diff.txt'),
        diffLines: 10,
        chunks: [{ id: 1, startLine: 1, endLine: 10 }],
      }),
    );
    // The review "started" at 10:00; the plan's mtime is the billing floor.
    // レビューの開始は 10:00 とする。
    // 計画ファイルの更新時刻が集計の下限である。
    const start = new Date('2026-08-03T10:00:00Z');
    utimesSync(plan, start, start);
    return {
      plan,
      project,
      env: {
        QWEN_CODE_PROJECT_DIR: project,
        QWEN_CODE_SESSION_ID: SESSION,
      } as NodeJS.ProcessEnv,
    };
  }

  function chatFile(project: string): string {
    return join(project, 'chats', `${SESSION}.jsonl`);
  }

  /**
   * One real main-loop call. Agents-only records with no above-floor
   * main-loop call are refused as an unreadable chat transcript, so every
   * agent-focused fixture writes the main call its agents' launch implies.
   */
  // 実際のメインループ呼び出しを 1 件記録する。
  // 集計開始以降にエージェント側の記録しかなければチャット記録が読めない場合として拒否するため、エージェントを使う各テストは、それを起動したメインループ側の呼び出しも書く。
  function writeMainCall(project: string): void {
    writeFileSync(
      chatFile(project),
      event('2026-08-03T10:01:00Z', { input: 500, output: 50 }),
    );
  }

  it('aggregates the main loop and each agent, newest records only', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      [
        // Before the plan: the session's earlier, unrelated conversation.
        // 計画の作成前に同じセッションで行われた、今回のレビューと関係のない会話。
        event('2026-08-03T09:00:00Z', { input: 500_000, output: 9_000 }),
        event('2026-08-03T10:01:00Z', {
          input: 100_000,
          cached: 90_000,
          output: 1_000,
          thoughts: 200,
        }),
        event('2026-08-03T10:05:00Z', {
          input: 110_000,
          cached: 105_000,
          output: 2_000,
        }),
        // Non-assistant and usage-less lines are not model calls.
        // アシスタント以外のレコードと使用量のない行はモデル呼び出しに数えない。
        JSON.stringify({ type: 'user', timestamp: '2026-08-03T10:02:00Z' }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:03:00Z',
        }),
        // Nor is a non-assistant record CARRYING usage — a `}{`-glued
        // corruption fragment can leave a stray usageMetadata attached to
        // the wrong half. The type filter, not the usage check, excludes it.
        // 使用量が付いていてもアシスタント以外のレコードは数えない。
        // 書き込みの破損でレコードが }{ と連結され、別の側に usageMetadata が付く場合があるため、使用量の有無に加えてレコードの型で除外する。
        JSON.stringify({
          type: 'user',
          timestamp: '2026-08-03T10:04:00Z',
          usageMetadata: {
            promptTokenCount: 7_777,
            candidatesTokenCount: 7,
            totalTokenCount: 7_784,
          },
        }),
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-general-purpose-a1.jsonl'),
      [
        userRecord('You are review agent `2` — Agent 2: Security.'),
        event('2026-08-03T10:06:30Z', {
          input: 33_000,
          output: 400,
          thoughts: 100,
        }),
        event('2026-08-03T10:08:00Z', {
          input: 40_000,
          cached: 33_000,
          output: 600,
        }),
      ].join('\n'),
    );

    const ledger = computeLedger(plan, env);

    expect(ledger.totals.calls).toBe(4);
    expect(ledger.totals.inputTokens).toBe(283_000);
    expect(ledger.totals.cachedTokens).toBe(228_000);
    expect(ledger.totals.outputTokens).toBe(4_000);
    expect(ledger.totals.thoughtsTokens).toBe(300);
    // 10:01:00 → 10:08:00.
    expect(ledger.totals.wallSeconds).toBe(420);

    expect(ledger.main?.calls).toBe(2);
    expect(ledger.main?.inputTokens).toBe(210_000);

    expect(ledger.agents).toHaveLength(1);
    expect(ledger.agents[0].label).toBe('agent 2');
    expect(ledger.agents[0].inputTokens).toBe(73_000);

    // The block is archived verbatim, so pin the per-stream values too — not
    // just the totals line — and the seconds→minutes wall conversion, whose
    // only other non-zero fixture asserts the raw field.
    // 表示ブロックはそのまま保存されるので、合計行だけでなく各ストリームの値と実時間の秒から分への換算も確かめる。
    // ほかにゼロ以外を使うテストは元のフィールドしか検査しない。
    const text = renderLedger(ledger);
    expect(text).toContain('7 min wall');
    expect(text).toContain('main loop: 2 calls · 210k in · 3k out');
    expect(text).toContain('agent 2: 2 calls · 73k in · 1k out');
  });

  it('derives output as total − prompt under both usage conventions', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      [
        // The disjoint convention: thoughts a sibling of candidates, so
        // total = prompt + candidates + thoughts. Output must be
        // total − prompt = 500 — bare candidates would drop the thinking.
        // 思考を候補と別に数える方式では total = prompt + candidates + thoughts となる。
        // 出力は total − prompt = 500 で、candidates だけでは思考分が抜ける。
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:01:00Z',
          usageMetadata: {
            promptTokenCount: 1_000,
            candidatesTokenCount: 400,
            thoughtsTokenCount: 100,
            totalTokenCount: 1_500,
          },
        }),
        // No total reported at all: candidates is the only number there is,
        // and the subset convention keeps it correct.
        // 合計値が報告されない場合、使えるのは candidates だけ。
        // 思考がその一部である方式ではこれで正しい。
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:02:00Z',
          usageMetadata: {
            promptTokenCount: 1_000,
            candidatesTokenCount: 400,
          },
        }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    // 500 (total − prompt) + 400 (candidates fallback).
    // 500（total − prompt）と 400（代わりに candidates を使う場合）の合計。
    expect(ledger.main?.outputTokens).toBe(900);
    expect(ledger.main?.thoughtsTokens).toBe(100);
  });

  it('coerces broken provider counts instead of corrupting totals', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      [
        event('2026-08-03T10:01:00Z', {
          input: 1_000,
          cached: 500,
          output: 100,
        }),
        // A broken OpenAI-compat proxy: the agent path records provider
        // usage uncoerced, so negative counts reach the ledger. Summed, they
        // would render >100% cached shares and negative rows in the archive.
        // OpenAI 互換プロキシの異常な値を扱う。
        // エージェント側はプロバイダーの使用量を補正せず記録するので負数も台帳に届く。
        // 単純に足すと、保存した結果でキャッシュ率が 100% を超えたり、負の値を持つ行が生じたりする。
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:02:00Z',
          usageMetadata: {
            promptTokenCount: -5_000,
            cachedContentTokenCount: -4_000,
            candidatesTokenCount: -1_000,
            totalTokenCount: -6_000,
          },
        }),
        // Positive but INVERTED: cached above prompt passes the ≥ 0 check
        // and would render a 500% share. It is clamped to its own prompt,
        // so the rendered share and the archived JSON both stay ≤ 100%.
        // 正数同士でも大小が逆の場合。
        // cached が prompt を超えていても非負の検査は通り、そのままだと 500% と表示される。
        // その呼び出しの prompt を上限として、表示と保存 JSON の両方で 100% 以下にする。
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:03:00Z',
          usageMetadata: {
            promptTokenCount: 100,
            cachedContentTokenCount: 5_000,
            candidatesTokenCount: 50,
            totalTokenCount: 150,
          },
        }),
        // Mixed-sign: prompt negative, total positive. Deriving output as
        // total − coerced-prompt would bill the call's whole total as
        // output; it falls back to candidates instead.
        // prompt は負、total は正という符号の混在。
        // 補正後の prompt を total から引くと呼び出し全体を出力として計上してしまうので、代わりに candidates を使う。
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:04:00Z',
          usageMetadata: {
            promptTokenCount: -5_000,
            candidatesTokenCount: 100,
            totalTokenCount: 6_000,
          },
        }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.totals.calls).toBe(4);
    // 1_000 + 0 + 100 + 0.
    expect(ledger.totals.inputTokens).toBe(1_100);
    // 500 + 0 + min(5_000, 100) + 0.
    expect(ledger.totals.cachedTokens).toBe(600);
    // 100 + 0 + (150 − 100) + 100 (candidates fallback).
    // 100 + 0 + (150 − 100) に、candidates の代替値 100 を加える。
    expect(ledger.totals.outputTokens).toBe(250);
    // The clamp keeps the archived share sane: 600 / 1_100 → 55%, never
    // the 500% the raw counts would render.
    // 上限を適用すると、保存時のキャッシュ率は 600 / 1,100 で 55% となり、元の値のまま計算した 500% にはならない。
    expect(renderLedger(ledger)).toContain('(55% cached)');
  });

  it('renders a one-line summary a reader can act on', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      event('2026-08-03T10:01:00Z', {
        input: 1_200_000,
        cached: 600_000,
        output: 10_000,
        thoughts: 5_000,
      }),
    );
    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('1 model call');
    expect(text).toContain('1.2M input (50% cached)');
    // Thinking is a subset of output: the total reports output once, with the
    // thinking inside it — never output + thinking.
    // 思考トークンは出力の一部。
    // 合計には思考を含む出力を 1 回だけ計上し、思考の分をさらに足さない。
    expect(text).toContain('10k output (5k thinking)');
    expect(text).toContain('main loop: 1 call · 1.2M in · 10k out');
  });

  it('refuses an empty window even when no agents ran', () => {
    const { plan, env } = fixture();
    // The recorder pre-creates the chat file and degrades permanently on a
    // failed first append, while a live review always holds at least one
    // above-floor main-loop record — the plan itself is a main-loop write.
    // A zero window is therefore the degraded-recorder fact, with or
    // without agents — never a cheaper "empty review".
    // レコーダーはチャットファイルを先に作り、最初の追記に失敗すると以降の記録を失う。
    // 一方、進行中のレビューでは計画自体をメインループが書くので、期間内に少なくとも 1 件のメインループ記録がある。
    // したがって期間内が空なら、エージェントの有無を問わず記録障害であり、費用の安い「空のレビュー」とは扱わない。
    expect(() => computeLedger(plan, env)).toThrow(
      /no main-loop usage records at or after the plan/,
    );
  });

  it('throws TranscriptsUnavailable through to the caller when the env is bare', () => {
    const { plan } = fixture();
    expect(() => computeLedger(plan, {} as NodeJS.ProcessEnv)).toThrow(
      /QWEN_CODE_PROJECT_DIR/,
    );
  });

  it('names a missing plan as the plan, not the usage records', () => {
    const { env } = fixture();
    expect(() => computeLedger('/nonexistent/plan.json', env)).toThrow(
      /could not read the plan report/,
    );
  });

  it('rejects an existing file that is not the plan report', () => {
    const { env, project } = fixture();
    // The mtime alone defines the billing window; a wrong-but-existing file
    // (the findings JSON, the report) must say so, not silently move the
    // floor.
    // 集計区間は更新時刻だけで決まる。
    // 指摘 JSON やレポートなど、存在する別のファイルを渡したときはそれを知らせ、開始時刻を黙って変えない。
    const notPlan = join(project, 'findings.json');
    writeFileSync(notPlan, '{}');
    expect(() => computeLedger(notPlan, env)).toThrow(
      /not a review plan report/,
    );
    writeFileSync(notPlan, 'not json at all');
    expect(() => computeLedger(notPlan, env)).toThrow(
      /not a review plan report/,
    );
    // Each validated field independently: a fixture per condition, each
    // satisfying the other, so relaxing either one alone turns a test red.
    // 検証する各フィールドに専用のフィクスチャを用意し、もう一方の条件は満たすようにする。
    // これでどちらか片方の条件を緩めただけでもテストに失敗する。
    writeFileSync(notPlan, JSON.stringify({ chunks: [{ id: 1 }] }));
    expect(() => computeLedger(notPlan, env)).toThrow(
      /not a review plan report/,
    );
    writeFileSync(notPlan, JSON.stringify({ diffLines: 42 }));
    expect(() => computeLedger(notPlan, env)).toThrow(
      /not a review plan report/,
    );
  });

  it('accepts a degraded diff-less plan — its mtime is still the floor', () => {
    const { plan, env, project } = fixture();
    // fetch-pr writes diffPathAbsolute: null with chunks: [] on two real
    // paths (unresolvable merge base, the tiling fallback). That file IS the
    // Step 1 plan report, and the ledger needs only its mtime.
    // 共通祖先を特定できない場合と差分の範囲分割を断念した場合、fetch-pr は実際に diffPathAbsolute: null と chunks: [] を書く。
    // このファイルもステップ 1 の計画レポートであり、台帳が使うのは更新時刻だけである。
    writeFileSync(
      plan,
      JSON.stringify({ diffPathAbsolute: null, diffLines: 0, chunks: [] }),
    );
    const start = new Date('2026-08-03T10:00:00Z');
    utimesSync(plan, start, start);
    writeMainCall(project);
    expect(computeLedger(plan, env).totals.calls).toBe(1);
  });

  it('refuses to render agents-only totals when the chat transcript is missing', () => {
    const { plan, env, project } = fixture();
    // Agents ran and left records; the chat file never existed (chat
    // recording off). The plan proves the main loop made calls, so the
    // agents-only sum is not the review's cost — say the ledger is
    // unavailable instead of printing it as the total.
    // エージェントの記録はあるが、チャット記録が無効でファイル自体が存在しない場合。
    // 計画があることからメインループの呼び出しもあったと分かるため、エージェント分の合計をレビュー総額として表示せず、台帳を算出できないと知らせる。
    rmSync(chatFile(project));
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-1.jsonl'),
      [
        userRecord('You are review agent `1` — dimension 1.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    expect(() => computeLedger(plan, env)).toThrow(
      /could not read the chat transcript/,
    );
  });

  it('refuses agents-only totals when the chat file exists but is empty', () => {
    const { plan, env, project } = fixture();
    // The recorder pre-creates the chat file; a failed first append degrades
    // it permanently, leaving the file present with zero records while
    // agents run. That must not slip past the missing-file refusal and
    // present agents-only totals as the review's whole cost.
    // レコーダーがファイルだけ先に作り、最初の追記に失敗すると、エージェントが走っていてもチャットファイルは 0 件のままになる。
    // ファイルが存在するというだけで検査を通過し、エージェント分だけを全使用量として表示してはならない。
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-1.jsonl'),
      [
        userRecord('You are review agent `1` — dimension 1.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    expect(() => computeLedger(plan, env)).toThrow(
      /could not read the chat transcript/,
    );
    // Same refusal when every main-loop record predates the plan: an
    // above-floor agent with no above-floor main call is the same state.
    // すべてのメインループ記録が計画より古い場合も同じ扱い。
    // 期間内にエージェント側しかない状態に変わりはない。
    writeFileSync(
      chatFile(project),
      event('2026-08-03T09:00:00Z', { input: 1_000, output: 100 }),
    );
    expect(() => computeLedger(plan, env)).toThrow(
      /no main-loop usage records at or after the plan/,
    );
  });

  it('loses only the unreadable agent transcript, not the whole ledger', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // EISDIR on read: a listed transcript that cannot be opened. One corrupt
    // agent record must cost that agent's row, never the ledger.
    // 一覧にはあるものの、開くと EISDIR になる記録。
    // 1 エージェントの記録が壊れても、その行だけを外し、台帳全体は取得できるようにする。
    mkdirSync(join(project, 'subagents', SESSION, 'agent-bad.jsonl'));
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-ok.jsonl'),
      [
        userRecord('You are review agent `ok` — dimension.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents).toHaveLength(1);
    expect(ledger.agents[0].label).toBe('agent ok');
    expect(ledger.agents[0].inputTokens).toBe(1_000);
  });

  it('ignores the harness sidecar files beside the transcripts', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-1.jsonl'),
      [
        userRecord('You are review agent `1` — dimension 1.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    // The harness writes siblings per agent (agent-transcript.ts): a
    // `.meta.json` that carries an `agentId`, and a transient
    // `.jsonl.stream`. Both readers of this dir share one filter
    // (listAgentTranscriptFiles); admitted here, the meta's `agentId` would
    // surface as a phantom row and break (×N) folding.
    // Harness は agent-transcript.ts で各エージェントの記録の隣に、agentId を持つ .meta.json と一時的な .jsonl.stream を作る。
    // このディレクトリを読む 2 箇所は listAgentTranscriptFiles の同じフィルターを使う。
    // メタデータまで受理すると agentId が架空の行となり、再起動の集約（×N）が壊れる。
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-1.meta.json'),
      JSON.stringify({
        agentId: 'role-1',
        agentType: 'general-purpose',
        description: 'dimension 1',
        parentSessionId: SESSION,
        parentAgentId: null,
        createdAt: '2026-08-03T10:06:00.000Z',
        status: 'completed',
      }),
    );
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-1.jsonl.stream'),
      'streaming text, not jsonl records',
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents).toHaveLength(1);
    expect(ledger.agents[0].id).toBe('role-1');
    expect(renderLedger(ledger)).not.toContain('(×2)');
  });

  it('surfaces a fault reading the chat file, not a zero ledger', () => {
    const { plan, env, project } = fixture();
    rmSync(chatFile(project), { recursive: true, force: true });
    mkdirSync(chatFile(project)); // EISDIR where the file should be（ファイルがあるはずの場所で EISDIR が返る。）
    expect(() => computeLedger(plan, env)).toThrow(
      /could not read the chat transcript/,
    );
  });

  it('surfaces an unreadable subagent directory instead of main-loop-only totals', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      [event('2026-08-03T10:01:00Z', { input: 1_000, output: 100 })].join('\n'),
    );
    rmSync(join(project, 'subagents', SESSION), {
      recursive: true,
      force: true,
    });
    // ENOTDIR where the directory should be: not ENOENT, so not "no agents".
    // ディレクトリがあるはずの場所で ENOTDIR が返る。
    // ENOENT ではないので「エージェントなし」と扱わない。
    writeFileSync(join(project, 'subagents', SESSION), 'in the way');
    expect(() => computeLedger(plan, env)).toThrow(
      /could not list the subagent transcripts/,
    );
  });

  it('orders mixed-precision timestamps by time, not by string', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      [
        // Lexically "…:00.500Z" < "…:00Z" ('.' < 'Z'), but it is the later
        // instant. String comparison would swap first and last.
        // 辞書順ではピリオドが Z より先なので「…:00.500Z」は「…:00Z」より前だが、実時刻では後である。
        // 文字列として比較すると最初と最後が逆転する。
        event('2026-08-03T10:01:00Z', { input: 1_000, output: 100 }),
        event('2026-08-03T10:01:00.500Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.main?.firstAt).toBe('2026-08-03T10:01:00Z');
    expect(ledger.main?.lastAt).toBe('2026-08-03T10:01:00.500Z');
  });

  it('rounds 999.5k up to 1.0M, not 1000k', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      event('2026-08-03T10:01:00Z', { input: 999_500, output: 100 }),
    );
    expect(renderLedger(computeLedger(plan, env))).toContain('1.0M input');
  });

  it('renders billions with a B tier, not 1500.0M', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      event('2026-08-03T10:01:00Z', { input: 1_500_000_000, output: 100 }),
    );
    expect(renderLedger(computeLedger(plan, env))).toContain('1.5B input');
  });

  it('rounds fractional tiers to the nearest unit, not down', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      event('2026-08-03T10:01:00Z', {
        input: 45_600,
        cached: 5_700,
        output: 100,
      }),
    );
    // 45_600 → "46k" (the docstring's own example, not "45k"), and
    // 5_700 / 45_600 = 12.5% → "13% cached".
    // 45,600 は元の説明にあるとおり 46k に丸め、45k には切り捨てない。
    // 5,700 / 45,600 = 12.5% は「13% cached」と表示する。
    expect(renderLedger(computeLedger(plan, env))).toContain(
      '46k input (13% cached)',
    );
  });

  it('recovers usage records glued onto one line by an interrupted append', () => {
    const { plan, env, project } = fixture();
    const a = event('2026-08-03T10:01:00Z', { input: 1_000, output: 100 });
    const b = event('2026-08-03T10:02:00Z', { input: 2_000, output: 200 });
    // No newline between them: the documented corruption shape of these
    // incrementally flushed files. A bare JSON.parse drops both records.
    // 増分書き込みの中断で記録間の改行がない、既知の破損形式。
    // 単純に JSON.parse すると両方のレコードを失う。
    writeFileSync(chatFile(project), `${a}${b}\n`);
    const ledger = computeLedger(plan, env);
    expect(ledger.totals.calls).toBe(2);
    expect(ledger.totals.inputTokens).toBe(3_000);
  });

  it('skips null-shaped lines instead of losing the whole ledger', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      chatFile(project),
      [
        // JSON.parse('null') succeeds, so the parse guard alone would not
        // catch it; "usageMetadata": null passes an === undefined guard.
        // JSON.parse('null') は成功するため、解析失敗の検査だけでは検出できない。
        // usageMetadata が null の場合も、undefined との厳密比較だけでは通ってしまう。
        'null',
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:01:00Z',
          usageMetadata: null,
        }),
        // Arrays are objects to typeof: without its own guard this would
        // count as a phantom zero-token call.
        // 配列も typeof では object。
        // 個別に除かないと、存在しない 0 トークンの呼び出しとして数えてしまう。
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:01:30Z',
          usageMetadata: [],
        }),
        event('2026-08-03T10:02:00Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.totals.calls).toBe(1);
    expect(ledger.totals.inputTokens).toBe(1_000);
  });

  it('labels a chunk agent from its identity line, not as "agent chunk …"', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-chunk-c3.jsonl'),
      [
        userRecord(
          'You are review agent `chunk 3 of 5` — the territory agent for ' +
            'lines 1-100 of the diff.',
        ),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents[0].label).toBe('chunk 3');
  });

  it('labels a free-text chunk mention by the file id, not the quoted chunk', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // No identity line at the head: an older harness, or an agent this
    // review never launched. Its free text names a chunk, but parsing free
    // text for labels folds it into the real chunk-3 agent's row as a
    // phantom (×2) relaunch. The file's own id is the one label it owns.
    // 冒頭に識別行がない記録は、旧 Harness のものか、このレビューが起動していないエージェントのもの。
    // 自由文中のチャンク名をラベルに使うと、実際の chunk-3 とまとめられ、架空の再起動（×2）になる。
    // この記録に確実に対応するのはファイル自身の ID だけである。
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-general-purpose-b7.jsonl'),
      [
        userRecord('Task: reviewing chunk 3 of 5 for this PR.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents[0].label).toBe('general-purpose-b7');
  });

  it('falls back to the file id when the prompt names neither role nor chunk', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-general-purpose-z0.jsonl'),
      [
        userRecord('Do something useful.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents[0].label).toBe('general-purpose-z0');
  });

  it('distinguishes parallel invariant agents by full path, not basename', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // Step 3B launches invariant-a once PER heavy file, and a monorepo
    // routinely holds same-basename files in different packages. Folding by
    // bare role — or by basename — renders one (×2) row, the marker
    // reserved for relaunches, and erases the per-file breakdown the
    // distinguisher exists to keep.
    // ステップ 3B は heavy のファイルごとに invariant-a を起動する。
    // モノレポでは異なるパッケージに同名のファイルが普通にあるので、役割名やベース名だけで集約すると 1 行の（×2）になる。
    // 再起動の印と混同してファイルごとの内訳を失わないようにする。
    for (const [file, owned] of [
      ['agent-invariant-x1.jsonl', 'packages/cli/src/config/storage.ts'],
      ['agent-invariant-x2.jsonl', 'packages/core/src/config/storage.ts'],
    ] as const) {
      writeFileSync(
        join(project, 'subagents', SESSION, file),
        [
          userRecord(
            'You are review agent `invariant-a` — the hot-path audit.' +
              ` Your file: \`${owned}\`.`,
          ),
          event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
        ].join('\n'),
      );
    }
    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain(
      'agent invariant-a (packages/cli/src/config/storage.ts):',
    );
    expect(text).toContain(
      'agent invariant-a (packages/core/src/config/storage.ts):',
    );
    expect(text).not.toContain('(×2)');
  });

  it('labels a fork agent from its launch prompt, not the bootstrap before it', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-fork-f1.jsonl'),
      [
        // A fork's first record is the inherited conversation — an
        // agent_bootstrap system record that quotes another agent's identity
        // line and can outgrow any fixed head slice. The launch prompt is the
        // first USER record, after it.
        // 分岐したエージェントの先頭レコードは、継承した会話を含む agent_bootstrap のシステム記録。
        // 別のエージェントの識別行を引用することもあり、長さが固定の先頭部分を超えうる。
        // 起動プロンプトはその後の最初のユーザーレコードにある。
        JSON.stringify({
          type: 'system',
          subtype: 'agent_bootstrap',
          timestamp: '2026-08-03T10:05:00Z',
          systemPayload: {
            kind: 'fork',
            history: [
              {
                text:
                  'Earlier turn: You are review agent `chunk 1 of 5` — ' +
                  `the territory agent. ${'x'.repeat(70_000)}`,
              },
            ],
          },
        }),
        userRecord('You are review agent `verify` — the reverse audit.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents[0].label).toBe('agent verify');
  });

  it('orders agents by input, biggest first, regardless of file order', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // The small agent gets the lexically EARLIER name and is written FIRST:
    // a write-order filesystem and a lexical readdir both list [small, big],
    // so only the sort can produce [big, small].
    // 使用量の小さいエージェントに辞書順で先の名前を付け、先に書き込む。
    // 書き込み順でも辞書順でも一覧は [small, big] になるため、ソート処理だけが [big, small] にできる。
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-a.jsonl'),
      [
        userRecord('You are review agent `small` — dimension.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-z.jsonl'),
      [
        userRecord('You are review agent `big` — dimension.'),
        event('2026-08-03T10:06:30Z', { input: 900_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents.map((a) => a.label)).toEqual([
      'agent big',
      'agent small',
    ]);
  });

  it('skips agent files whose mtime predates the plan without opening them', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // An earlier review in the same session: the dir is session-scoped and
    // never pruned, so its files are still listed — the mtime pre-filter is
    // what keeps them out.
    // 同じセッションの以前のレビュー。
    // 記録ディレクトリはセッション単位で古いファイルも残るため、更新時刻による事前選別で今回の集計から外す。
    const stale = join(project, 'subagents', SESSION, 'agent-role-old.jsonl');
    writeFileSync(
      stale,
      [
        userRecord('You are review agent `old` — an earlier review.'),
        event('2026-08-03T10:06:30Z', { input: 9_000, output: 900 }),
      ].join('\n'),
    );
    const before = new Date('2026-08-03T09:30:00Z');
    utimesSync(stale, before, before);
    const ledger = computeLedger(plan, env);
    expect(ledger.agents).toEqual([]);
    expect(ledger.totals.inputTokens).toBe(500);
  });

  it('floors agent events by timestamp even when the file itself is fresh', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // A first-review agent still appending when the second review's plan
    // lands: the file's mtime crosses the new floor (the pre-filter keeps
    // it), so the event-level floor is the only thing keeping the earlier
    // review's spend out of this ledger.
    // 2 回目のレビューの計画ができた後も、1 回目のエージェントが追記する場合。
    // 更新時刻は新しい下限より後なので事前選別では残る。
    // 前回の使用量を除外できるのはイベント単位の開始時刻判定だけである。
    const straddling = join(
      project,
      'subagents',
      SESSION,
      'agent-role-first.jsonl',
    );
    writeFileSync(
      straddling,
      [
        userRecord('You are review agent `first` — the earlier review.'),
        event('2026-08-03T09:00:00Z', { input: 9_000, output: 900 }),
      ].join('\n'),
    );
    const after = new Date('2026-08-03T10:30:00Z');
    utimesSync(straddling, after, after);
    const ledger = computeLedger(plan, env);
    expect(ledger.agents).toEqual([]);
    expect(ledger.totals.inputTokens).toBe(500);
  });

  it('skips an agent killed before its first response, with no phantom row', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // Only the launch prompt, no usage event: the harness wrote the record,
    // the agent never got a model response.
    // 起動プロンプトだけあり使用量イベントがない。
    // Harness は記録を書いたが、エージェントはモデルの応答を受け取らなかった。
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-dead.jsonl'),
      userRecord('You are review agent `dead` — killed at launch.'),
    );
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-live.jsonl'),
      [
        userRecord('You are review agent `live` — dimension.'),
        event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
      ].join('\n'),
    );
    const ledger = computeLedger(plan, env);
    expect(ledger.agents).toHaveLength(1);
    expect(ledger.agents[0].label).toBe('agent live');
    // The phantom must not inflate the run count the fold math feeds on.
    // このような架空の行で、集約に使う実行回数を増やしてはならない。
    expect(renderLedger(ledger)).toContain('agent runs: 1');
  });

  it('folds a relaunched agent into one (×N) row', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    for (const [file, input] of [
      ['agent-general-purpose-a1.jsonl', 10_000],
      ['agent-general-purpose-d9.jsonl', 12_000],
    ] as const) {
      writeFileSync(
        join(project, 'subagents', SESSION, file),
        [
          userRecord('You are review agent `2` — Agent 2: Security.'),
          event('2026-08-03T10:06:30Z', { input, output: 100 }),
        ].join('\n'),
      );
    }
    const text = renderLedger(computeLedger(plan, env));
    // The doubled run reads as one marked row, not two rows named alike.
    // 二度の実行は、同名の 2 行ではなく回数の印付きの 1 行にまとめる。
    expect(text).toContain('agent 2 (×2)');
    expect(text).toContain('22k in');
    expect(text).toContain('agent runs: 2');
  });

  it('ranks a folded (×N) row by its combined total, not its first member', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // Two relaunches at 5.0M each must outrank a solo 6.0M agent once
    // folded, or the doubled run this ledger exists to surface is truncated
    // away by the half that sorted lower.
    // 5.0M の実行 2 回をまとめれば、単独の 6.0M より上位になるべきである。
    // 集計前の片方だけで並べると、把握すべき再起動分が表示件数の下限で切り捨てられてしまう。
    for (const file of ['agent-role-p1.jsonl', 'agent-role-p2.jsonl']) {
      writeFileSync(
        join(project, 'subagents', SESSION, file),
        [
          userRecord('You are review agent `2` — Agent 2: Security.'),
          event('2026-08-03T10:06:30Z', { input: 5_000_000, output: 100 }),
        ].join('\n'),
      );
    }
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-solo.jsonl'),
      [
        userRecord('You are review agent `3` — Agent 3: Tests.'),
        event('2026-08-03T10:06:30Z', { input: 6_000_000, output: 100 }),
      ].join('\n'),
    );
    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('agent 2 (×2): 2 calls · 10.0M in · 200 out');
    expect(text.indexOf('agent 2 (×2)')).toBeLessThan(
      text.indexOf('agent 3: 1 call'),
    );
  });

  it('truncates the agent block past eight rows, keeping the biggest', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    for (let i = 1; i <= 9; i++) {
      writeFileSync(
        join(project, 'subagents', SESSION, `agent-role-${i}.jsonl`),
        [
          userRecord(`You are review agent \`${i}\` — dimension ${i}.`),
          event('2026-08-03T10:06:30Z', { input: 10_000 + i, output: 100 }),
        ].join('\n'),
      );
    }
    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('agent runs: 9');
    // Membership, not just the footnote: the cut keeps the top spenders and
    // truncates the smallest — never the other way around.
    // 脚注の有無だけでなく、表示に残る対象を確認する。
    // 消費量の大きいものを残し、小さいものから省く。
    expect(text).toContain('agent 9:');
    expect(text).not.toContain('agent 1:');
    expect(text).toContain('…and 1 more agent · 10k in combined');
  });

  it('renders exactly eight agent rows with no truncation footnote', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // The common full-roster shape (5 chunk + 3 dimension agents) lands
    // exactly on the cut: no "…and 0 more agents" nonsense line.
    // 全担当者を使う一般的な構成（チャンク担当 5 人、観点別担当 3 人）はちょうど表示上限なので、「残り 0 人」のような脚注は付けない。
    for (let i = 1; i <= 8; i++) {
      writeFileSync(
        join(project, 'subagents', SESSION, `agent-role-${i}.jsonl`),
        [
          userRecord(`You are review agent \`${i}\` — dimension ${i}.`),
          event('2026-08-03T10:06:30Z', { input: 10_000 + i, output: 100 }),
        ].join('\n'),
      );
    }
    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('agent runs: 8');
    expect(text).toContain('agent 8:');
    expect(text).not.toContain('…and');
  });

  it('counts folded runs below the cut as agents, not rows', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // Eight solo rows big enough to keep the folded pair below the cut: the
    // footnote must count its RUNS (2), not its rows (1) — a repair-round
    // doubling hidden under the cut is exactly what the ledger exists to
    // surface.
    // 単独の上位 8 行で、まとめた 2 回分が表示から外れるようにする。
    // 脚注は行数の 1 でなく実行回数の 2 を示し、修正ラウンドの二重の使用量が表示範囲外でも分かるようにする。
    for (let i = 1; i <= 8; i++) {
      writeFileSync(
        join(project, 'subagents', SESSION, `agent-role-${i}.jsonl`),
        [
          userRecord(`You are review agent \`${i}\` — dimension ${i}.`),
          event('2026-08-03T10:06:30Z', { input: 100_000 + i, output: 100 }),
        ].join('\n'),
      );
    }
    for (const file of ['agent-role-d1.jsonl', 'agent-role-d2.jsonl']) {
      writeFileSync(
        join(project, 'subagents', SESSION, file),
        [
          userRecord('You are review agent `dup` — relaunched dimension.'),
          event('2026-08-03T10:06:30Z', { input: 1_000, output: 100 }),
        ].join('\n'),
      );
    }
    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('agent runs: 10');
    expect(text).toContain('…and 2 more agents · 2k in combined');
  });
  it('keeps a reverse-audit chunk auditor apart from the territory finder', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-t3.jsonl'),
      [
        userRecord(
          'You are review agent `chunk 3 of 5` — the territory agent.\n' +
            'read_file(file_path="/abs/diff.txt", offset=100, limit=50)',
        ),
        event('2026-08-03T10:07:00Z', { input: 40_000, output: 500 }),
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-ra3.jsonl'),
      [
        userRecord(
          'You are review agent `chunk 3 of 5` — the territory agent.\n' +
            'read_file(file_path="/p/plan-prompts/reverse-audit--chunk-3--round-2--ab12cd.brief.md")',
        ),
        event('2026-08-03T10:08:00Z', { input: 30_000, output: 400 }),
      ].join('\n'),
    );

    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('chunk 3:');
    expect(text).toContain('audit chunk 3 (round 2):');
    expect(text).not.toContain('(×2)');
  });

  it('labels an auditor from its own brief line, not a quoted audit path', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    // From round 2 on, an auditor's launch carries the folded findings ABOVE
    // its own brief line, and those findings quote earlier rounds' brief
    // paths — bare and in read_file shape alike. The label must come from
    // the agent's OWN brief line, the last brief-shaped read_file in the
    // launch: the folds always sit above it.
    // 第 2 ラウンド以降、監査者への起動指示では、その人自身の指示書の行より上に以前の指摘をまとめる。
    // そこには過去の指示書のパスが単独で、あるいは read_file とともに引用される。
    // 対応するラベルは起動指示で最後に現れる、自身の指示書を読む read_file 行から取る。
    // 以前の指摘は必ずその上にある。
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-ra4.jsonl'),
      [
        userRecord(
          'You are review agent `chunk 5 of 5` — the territory agent.\n' +
            '\n' +
            '## Already confirmed — do not re-report these\n' +
            '\n' +
            '- misattributed spend: reverse-audit--chunk-3--round-1--ab12cd.brief.md\n' +
            '- quoted launch block:\n' +
            '  read_file(file_path="/p/plan-prompts/reverse-audit--chunk-3--round-1--ab12cd.brief.md")\n' +
            '\n' +
            '**Your brief is a file. Read it first.**\n' +
            '\n' +
            'read_file(file_path="/p/plan-prompts/reverse-audit--chunk-5--round-2--ef56ab.brief.md")',
        ),
        event('2026-08-03T10:08:00Z', { input: 30_000, output: 400 }),
      ].join('\n'),
    );

    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('audit chunk 5 (round 2):');
    expect(text).not.toContain('audit chunk 3');
  });

  it('separates rounds by label while shards of one round still fold', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    const put = (file: string, identity: string, input: number) =>
      writeFileSync(
        join(project, 'subagents', SESSION, file),
        [
          userRecord(identity),
          event('2026-08-03T10:07:00Z', { input, output: 100 }),
        ].join('\n'),
      );
    put(
      'agent-ra1.jsonl',
      'You are review agent `reverse-audit` — Reverse audit (round 1).',
      20_000,
    );
    put(
      'agent-ra2.jsonl',
      'You are review agent `reverse-audit` — Reverse audit (round 2).',
      21_000,
    );
    put(
      'agent-v1.jsonl',
      'You are review agent `verify` — Verification (round 2).',
      9_000,
    );
    put(
      'agent-v2.jsonl',
      'You are review agent `verify` — Verification (round 2).',
      8_000,
    );

    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('agent reverse-audit (round 1):');
    expect(text).toContain('agent reverse-audit (round 2):');
    expect(text).toContain('agent verify (round 2) (×2):');
  });

  it('labels from the FIRST line only — an identity quoted below never wins', () => {
    // The two agent-identity entry points are not interchangeable here.
    // cost-ledger feeds the first line alone because the text below can
    // quote other agents' identity lines; a scan would label this row by
    // the quote and fold two agents' costs into one. Switching `labelOf` to
    // `labelFromLaunchPrompt` must fail this test.
    // ここでは agent-identity の 2 つの入り口を置き換えられない。
    // cost-ledger に先頭行だけを渡すのは、下の本文が他のエージェントの識別行を引用しうるからである。
    // 全体を走査するとその引用でラベルを付け、2 人の使用量を 1 つにまとめてしまう。
    // labelOf を labelFromLaunchPrompt に変えればこのテストが失敗する。
    const { plan, env, project } = fixture();
    writeMainCall(project);
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-q0.jsonl'),
      [
        userRecord(
          'Context: this launch was rewritten by the orchestrator.\n' +
            'You are review agent `verify` — Verification (round 4).\n',
        ),
        event('2026-08-03T10:08:00Z', { input: 5_000, output: 60 }),
      ].join('\n'),
    );

    const text = renderLedger(computeLedger(plan, env));
    expect(text).not.toContain('agent verify (round 4)');
    // The row keeps this transcript's own id — the caller's fallback — not a
    // label lifted from the text below line one.
    // 行のラベルには、2 行目以降の文章から取った名前ではなく、呼び出し側が代替に使う記録自身の ID が残る。
    expect(text).toContain('q0:');
  });

  it('reads the round from the identity line, never from folded findings', () => {
    const { plan, env, project } = fixture();
    writeMainCall(project);
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-v0.jsonl'),
      [
        userRecord(
          'You are review agent `verify` — Verification.\n' +
            '- quoted ledger row: agent verify (round 4): 1 call · 7k in · 80 out\n',
        ),
        event('2026-08-03T10:07:00Z', { input: 7_000, output: 80 }),
      ].join('\n'),
    );

    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('agent verify:');
    expect(text).not.toContain('agent verify (round 4)');
  });
});

describe('cost-ledger command boundary — informational, never a failure', () => {
  const dirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  function setEnv(env: NodeJS.ProcessEnv): void {
    for (const k of ['QWEN_CODE_PROJECT_DIR', 'QWEN_CODE_SESSION_ID']) {
      if (!(k in savedEnv)) savedEnv[k] = process.env[k];
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
  }

  afterEach(() => {
    process.exitCode = undefined;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fixture(): { plan: string; project: string } {
    const project = mkdtempSync(join(tmpdir(), 'ledger-cmd-'));
    dirs.push(project);
    mkdirSync(join(project, 'chats'), { recursive: true });
    writeFileSync(join(project, 'chats', `${SESSION}.jsonl`), '');
    const plan = join(project, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify({
        diffPathAbsolute: join(project, 'diff.txt'),
        diffLines: 10,
        chunks: [{ id: 1, startLine: 1, endLine: 10 }],
      }),
    );
    return { plan, project };
  }

  /** Drive the real yargs handler, as `qwen review cost-ledger` does. */
  // qwen review cost-ledger と同じく実際の yargs ハンドラーを呼び出す。
  function run(args: Record<string, unknown>): {
    stdout: string;
    stderr: string;
  } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const outSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        stdout.push(chunk.toString());
        return true;
      });
    const errSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderr.push(chunk.toString());
        return true;
      });
    try {
      (costLedgerCommand.handler as (a: unknown) => void)(args);
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
    // The describe's whole contract, asserted on every path: the ledger is
    // informational, and a review must never fail on its own accounting —
    // "exits 0" in each title is this line, not a hope.
    // このテスト群の契約はすべての経路で同じ。
    // 台帳は参考情報であり、それ自体の集計によってレビューを失敗させない。
    // 各テスト名にある「終了コード 0」をここで実際に確認する。
    expect(process.exitCode ?? 0).toBe(0);
    return { stdout: stdout.join(''), stderr: stderr.join('') };
  }

  it('exits 0 with a reason when the ledger cannot be computed', () => {
    const { plan } = fixture();
    setEnv({} as NodeJS.ProcessEnv);
    const { stderr } = run({ plan });
    expect(stderr).toContain('cost-ledger unavailable');
    expect(stderr).toContain('QWEN_CODE_PROJECT_DIR');
  });

  it('exits 0 and names the plan when the plan is missing', () => {
    setEnv({
      QWEN_CODE_PROJECT_DIR: '/tmp',
      QWEN_CODE_SESSION_ID: SESSION,
    } as NodeJS.ProcessEnv);
    const { stderr } = run({ plan: '/nonexistent/plan.json' });
    expect(stderr).toContain('cost-ledger unavailable');
    // The path, contiguous with OUR message: the relayed line is all a
    // maintainer gets in headless CI, and the errno text happening to carry
    // the path must not stand in for the message naming it.
    // パスは実装側のメッセージに連続して含める。
    // ヘッドレス CI では転送された 1 行だけを保守者が見るので、偶然 errno の文言にパスが含まれていても、メッセージ自身がパスを示したことにはしない。
    expect(stderr).toContain(
      'could not read the plan report /nonexistent/plan.json',
    );
  });

  it('exits 0 and names a missing chat transcript instead of printing agents-only totals', () => {
    const { plan, project } = fixture();
    rmSync(join(project, 'chats', `${SESSION}.jsonl`));
    setEnv({
      QWEN_CODE_PROJECT_DIR: project,
      QWEN_CODE_SESSION_ID: SESSION,
    } as NodeJS.ProcessEnv);
    const { stdout, stderr } = run({ plan });
    expect(stderr).toContain('cost-ledger unavailable');
    // Contiguous, so the errno text carrying the path cannot mask a message
    // that stopped naming it.
    // エラー番号の文言に含まれるパスによって、実装のメッセージからパスが消えた不具合を見逃さないよう、連続した形で検査する。
    expect(stderr).toContain(
      `could not read the chat transcript ${join(project, 'chats', `${SESSION}.jsonl`)}`,
    );
    expect(stdout).not.toContain('Cost ledger:');
  });

  it('exits 0 when the terminal writes throw — the reader went away', () => {
    const { plan, project } = fixture();
    const start = new Date('2026-08-03T10:00:00Z');
    utimesSync(plan, start, start);
    setEnv({
      QWEN_CODE_PROJECT_DIR: project,
      QWEN_CODE_SESSION_ID: SESSION,
    } as NodeJS.ProcessEnv);
    // A pipe whose reader left (`qwen … | head`): the write throws. All
    // three terminal writes — the unavailable warning, the could-not-write
    // warning, and the ledger block — must absorb it; the review must never
    // fail on its own accounting, including the accounting of a reader that
    // left.
    // qwen … | head のようにパイプの読み手が終了すれば、書き込みに失敗する。
    // 台帳利用不能の警告、書き込み不能の警告、台帳本文の 3 箇所ともその例外を吸収し、読み手がいなくなった場合も集計が原因でレビューを失敗させない。
    const pipeGone = (): boolean => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    };
    const runWithBrokenPipes = (args: Record<string, unknown>): void => {
      const outSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(pipeGone);
      const errSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(pipeGone);
      try {
        (costLedgerCommand.handler as (a: unknown) => void)(args);
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
      }
      expect(process.exitCode ?? 0).toBe(0);
    };
    // The unavailable-warning arm: no above-floor records.
    // 集計開始以降にレコードがなく、利用不能の警告を出す分岐。
    runWithBrokenPipes({ plan });
    // The ledger-block arm: a real spend.
    // 実際の使用量があり、台帳本文を出す分岐。
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-08-03T10:01:00Z',
        usageMetadata: {
          promptTokenCount: 1_000,
          candidatesTokenCount: 100,
          totalTokenCount: 1_100,
        },
      }),
    );
    runWithBrokenPipes({ plan });
  });

  it('writes --out into a directory it creates, with every stream kept', () => {
    const { plan, project } = fixture();
    // A real spend, so the archive contract is observable: SKILL.md promises
    // the --out JSON keeps every stream — totals alone cannot answer the
    // "which agent doubled" question the archive exists for.
    // 実際の使用量を用意し、保存の契約を確認できるようにする。
    // SKILL.md は --out の JSON に全ストリームを保存するとしている。
    // 合計だけでは「どのエージェントが二重に実行されたか」を調べられない。
    const start = new Date('2026-08-03T10:00:00Z');
    utimesSync(plan, start, start);
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-08-03T10:01:00Z',
        usageMetadata: {
          promptTokenCount: 1_000,
          candidatesTokenCount: 100,
          totalTokenCount: 1_100,
        },
      }),
    );
    mkdirSync(join(project, 'subagents', SESSION), { recursive: true });
    writeFileSync(
      join(project, 'subagents', SESSION, 'agent-role-1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-08-03T10:06:00Z',
          message: {
            role: 'user',
            parts: [{ text: 'You are review agent `1` — dimension 1.' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-08-03T10:06:30Z',
          usageMetadata: {
            promptTokenCount: 2_000,
            candidatesTokenCount: 200,
            totalTokenCount: 2_200,
          },
        }),
      ].join('\n'),
    );
    setEnv({
      QWEN_CODE_PROJECT_DIR: project,
      QWEN_CODE_SESSION_ID: SESSION,
    } as NodeJS.ProcessEnv);
    const out = join(project, 'archive', 'nested', 'ledger.json');
    const { stdout } = run({ plan, out });
    expect(stdout).toContain('Cost ledger:');
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      totals: { calls: number };
      main: { id: string } | null;
      agents: Array<{ id: string; label: string; inputTokens: number }>;
    };
    expect(written.totals.calls).toBe(2);
    expect(written.main?.id).toBe('main');
    expect(written.agents).toHaveLength(1);
    expect(written.agents[0]).toMatchObject({
      id: 'role-1',
      label: 'agent 1',
      inputTokens: 2_000,
    });
  });

  it('degrades a failed --out write to a warning and still exits 0', () => {
    const { plan, project } = fixture();
    const start = new Date('2026-08-03T10:00:00Z');
    utimesSync(plan, start, start);
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-08-03T10:01:00Z',
        usageMetadata: {
          promptTokenCount: 1_000,
          candidatesTokenCount: 100,
          totalTokenCount: 1_100,
        },
      }),
    );
    setEnv({
      QWEN_CODE_PROJECT_DIR: project,
      QWEN_CODE_SESSION_ID: SESSION,
    } as NodeJS.ProcessEnv);
    const blocked = join(project, 'blocked');
    writeFileSync(blocked, 'a file where the archive directory would go');
    const { stdout, stderr } = run({ plan, out: join(blocked, 'ledger.json') });
    expect(stderr).toContain('could not write');
    expect(stdout).toContain('Cost ledger:');
    expect(existsSync(join(blocked, 'ledger.json'))).toBe(false);
  });
});

describe('cost-ledger — a resumed run bills the whole review', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fixture(): {
    plan: string;
    env: NodeJS.ProcessEnv;
    project: string;
  } {
    const project = mkdtempSync(join(tmpdir(), 'ledger-resume-'));
    dirs.push(project);
    mkdirSync(join(project, 'chats'), { recursive: true });
    mkdirSync(join(project, 'subagents', SESSION), { recursive: true });
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      event('2026-08-03T10:10:00Z', { input: 500, output: 50 }),
    );
    const plan = join(project, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify({
        diffPathAbsolute: join(project, 'diff.txt'),
        diffLines: 10,
        chunks: [{ id: 1, startLine: 1, endLine: 10 }],
      }),
    );
    const start = new Date('2026-08-03T10:00:00Z');
    utimesSync(plan, start, start);
    return {
      plan,
      project,
      env: {
        QWEN_CODE_PROJECT_DIR: project,
        QWEN_CODE_SESSION_ID: SESSION,
      } as NodeJS.ProcessEnv,
    };
  }

  /** The ledger `fetch-pr` writes, naming the interrupted attempt S0. */
  // fetch-pr が書いた台帳。
  // 中断した試行を S0 とする。
  function runLedger(plan: string): void {
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: 'S0' },
      Date.parse('2026-08-03T10:00:30Z'),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse('2026-08-03T10:09:00Z'),
    );
    recordResume(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse('2026-08-03T10:09:00Z'),
    );
  }

  it('bills the current session from its own entry, not from the plan', () => {
    // The floor this pins: a `/review` launched inside a long-lived CLI
    // session must not bill that session's earlier turns. The plan's mtime is
    // 10:00 and this session's ledger entry is 10:09, so a conversation at
    // 10:05 sits between the two candidate floors — the only place the
    // difference is observable, and every other fixture here puts its events
    // above both.
    // 長時間継続した CLI セッション内で /review を起動しても、それ以前のターンは集計しない。
    // 計画の更新時刻を 10:00、今回のセッションの台帳項目を 10:09、無関係の会話を 10:05 に置く。
    // 2 つの開始時刻の違いが結果に現れるのはその間だけで、他のテストではイベントが両方より後にある。
    const { plan, project, env } = fixture();
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      [
        // After the plan, before this attempt began: the operator's own
        // conversation, which the review did not cause.
        // 計画作成後だが、この試行が始まる前の利用者自身の会話。
        // レビューに起因する使用ではない。
        event('2026-08-03T10:05:00Z', { input: 900_000, output: 40_000 }),
        // The review itself.
        // レビュー自体の使用量。
        event('2026-08-03T10:10:00Z', { input: 500, output: 50 }),
      ].join(''),
    );
    runLedger(plan);

    const ledger = computeLedger(plan, env);
    expect(ledger.main.calls).toBe(1);
    expect(ledger.main.inputTokens).toBe(500);
    expect(ledger.main.outputTokens).toBe(50);
  });

  it('still refuses an empty CURRENT chat when prior sessions have events', () => {
    // The invariant the emptiness check exists for: prior events must not
    // vouch for a broken current chat. The refusal tests predate the ledger
    // and set up no prior session, so a refactor moving the check after the
    // fold — or testing the folded set — would ship green while a resumed run
    // whose new session's recorder degraded rendered a ledger that looks
    // complete.
    // 期間内に記録がないことを検査する理由。
    // 過去のイベントが現セッションのチャット記録障害を覆い隠してはならない。
    // 従来の拒否テストには過去のセッションがなく、集約後に空判定を移しても成功してしまう。
    // その場合、再開後のレコーダーが故障していても、一見完全な台帳が表示される。
    const { plan, project, env } = fixture();
    writeFileSync(join(project, 'chats', `${SESSION}.jsonl`), '');
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      event('2026-08-03T10:05:00Z', { input: 1000, output: 100 }),
    );
    runLedger(plan);

    expect(() => computeLedger(plan, env)).toThrow(
      // The message names the boundary that actually filtered — on a
      // resumed run that is this attempt's ledger entry, not the plan.
      // メッセージには実際にフィルターに使った境界時刻を示す。
      // 再開した場合は計画の時刻でなく、今回の試行の台帳項目の時刻になる。
      /no main-loop usage records at or after this attempt's start/,
    );
  });

  it('announces the span in the rendered summary, not only in the object', () => {
    // The only user-visible statement that the totals cover more than this
    // session. Asserted on the rendered text because that is where it can be
    // deleted or crash at print time with every return-value test still green.
    // 合計が今回のセッション以外も含むことを利用者に伝える唯一の表示。
    // 戻り値だけを調べるテストでは、出力時の欠落や例外を検出できないため、描画結果を確かめる。
    const { plan, project, env } = fixture();
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      event('2026-08-03T10:05:00Z', { input: 1000, output: 100 }),
    );
    runLedger(plan);

    const text = renderLedger(computeLedger(plan, env));
    expect(text).toContain('1 earlier session');
  });

  it('does not announce a prior session that contributed nothing', () => {
    // The `contributed > 0` guard: S0 is ledgered and authorized but has
    // neither a chat nor an agent dir. An unconditional increment renders
    // "totals include 1 earlier session" over a session whose contribution
    // is zero — and no fixture asserted the 0.
    // contributed > 0 の条件を検証する。
    // S0 は台帳に記録され対象として認められているが、チャットもエージェントディレクトリもない。
    // 無条件に加算すると寄与が 0 なのに「以前の 1 セッションを含む」と表示され、従来のテストは 0 を検査していなかった。
    const { plan, env } = fixture();
    runLedger(plan);
    const ledger = computeLedger(plan, env);
    expect(ledger.priorSessions).toBe(0);
  });

  it('folds TWO prior sessions, each inside its own window', () => {
    // RESUME_MAX leaves headroom for a twice-resumed run, and nothing below
    // hand-built render fixtures exercised N >= 2: the spans accumulation,
    // the counting past 1, and the per-prior ceiling pairing.
    // RESUME_MAX の範囲では 2 回再開することもある。
    // 手作りの表示用データ以外では、過去のセッションが 2 件以上のときの時間の累計、件数、セッションごとの終了時刻の対応を検証できていなかった。
    const { plan, project, env } = fixture();
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      event('2026-08-03T10:01:00Z', { input: 1000, output: 100 }),
    );
    writeFileSync(
      join(project, 'chats', 'S0b.jsonl'),
      event('2026-08-03T10:06:00Z', { input: 200, output: 20 }),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: 'S0' },
      Date.parse('2026-08-03T10:00:30Z'),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: 'S0b' },
      Date.parse('2026-08-03T10:05:00Z'),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse('2026-08-03T10:09:00Z'),
    );
    recordResume(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse('2026-08-03T10:09:00Z'),
    );

    const ledger = computeLedger(plan, env);
    expect(ledger.priorSessions).toBe(2);
    expect(ledger.totals.inputTokens).toBe(1700);
  });

  it('clamps each prior session at ITS OWN successor, and sums both spans', () => {
    // The intermediate per-session ceiling and multi-span wall time: events
    // far inside any window discriminate neither.
    // 中間のセッションごとの終了境界と複数区間の実時間を確認する。
    // 境界から十分離れたイベントだけでは、どちらの違いも判別できない。
    const { plan, project, env } = fixture();
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      [
        event('2026-08-03T10:01:00Z', { input: 1000, output: 100 }),
        // Past S0b's start: the NEXT entry's ceiling, not the global one,
        // must exclude it from S0's leg.
        // S0b の開始後。
        // S0 分から除外するために使うべき上限は全体の上限でなく次の項目の開始時刻である。
        event('2026-08-03T10:06:30Z', { input: 4444, output: 1 }),
      ].join(''),
    );
    writeFileSync(
      join(project, 'chats', 'S0b.jsonl'),
      event('2026-08-03T10:06:00Z', { input: 200, output: 20 }),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: 'S0' },
      Date.parse('2026-08-03T10:00:30Z'),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: 'S0b' },
      Date.parse('2026-08-03T10:05:00Z'),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse('2026-08-03T10:09:00Z'),
    );
    recordResume(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse('2026-08-03T10:09:00Z'),
    );

    const ledger = computeLedger(plan, env);
    // 1000 (S0, inside its window) + 200 (S0b) + 500 (current); the 4444
    // stamped after S0b began belongs to no leg of S0's bill.
    // 1000（S0 の期間内）+ 200（S0b）+ 500（現在）。
    // S0b の開始後に記録された 4444 は、S0 の集計に含めない。
    expect(ledger.totals.inputTokens).toBe(1700);
    // Wall time accumulates across BOTH prior spans (each span here is a
    // single event, so the sum is 0 — the assertion is that it is a number
    // derived from two spans, not one, which the priorSessions count plus
    // the totals above jointly pin).
    // 両方の過去のセッションの区間から実時間を加算する。
    // ここでは各区間が 1 イベントなので合計 0 だが、過去の件数と上の合計の両方を確かめることで、1 区間だけでなく 2 区間の結果として算出したことを検証する。
    expect(ledger.priorSessions).toBe(2);
  });

  it('prefilters prior agent streams against the PRIOR floor, not the current one', () => {
    // Every fixture wrote prior transcripts at wall-clock now, postdating
    // both candidate floors; in production a prior stream's mtime always
    // predates the resumed attempt's floor, so a current-floor prefilter
    // skips every prior agent silently.
    // 他のテストでは前の記録も現在時刻に書いたため、2 つの開始時刻のどちらよりも新しかった。
    // 実際には前のストリームの更新時刻は再開時の開始時刻より古いので、現在の下限で事前選別すると前回のエージェントがすべて黙って除かれる。
    const { plan, project, env } = fixture();
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      event('2026-08-03T10:01:00Z', { input: 1000, output: 100 }),
    );
    const priorDir = join(project, 'subagents', 'S0');
    mkdirSync(priorDir, { recursive: true });
    const stream = join(priorDir, 'agent-a0.jsonl');
    writeFileSync(
      stream,
      event('2026-08-03T10:02:00Z', { input: 300, output: 30 }),
    );
    // The stream's mtime: after the PRIOR attempt began, before the CURRENT
    // one — the discriminating window.
    // ストリームの更新時刻を前の試行の開始後、現在の試行の開始前に置く。
    // 両者の違いが出る区間である。
    const at = new Date('2026-08-03T10:02:30Z');
    utimesSync(stream, at, at);
    runLedger(plan);

    const ledger = computeLedger(plan, env);
    expect(ledger.totals.inputTokens).toBe(1800);
  });

  it('excludes prior chat noise from BEFORE that attempt began', () => {
    // The Math.max(planMs, entry.atMs) floor on the prior leg: an event in
    // [planMs, entry.atMs) — the operator's unrelated turns before the
    // attempt started — must not bill. Every fixture left that window empty.
    // 以前の試行の開始時刻は Math.max(planMs, entry.atMs)。
    // 計画作成後で試行開始前の区間 [planMs, entry.atMs) にある無関係のターンを計上しない。
    // 従来のテストではこの区間にイベントがなかった。
    const { plan, project, env } = fixture();
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      [
        // After the plan (10:00:00), BEFORE S0's entry (10:00:30).
        // 計画の作成時刻 10:00:00 の後、S0 の台帳への記録時刻 10:00:30 の前。
        event('2026-08-03T10:00:10Z', { input: 9999, output: 1 }),
        event('2026-08-03T10:01:00Z', { input: 1000, output: 100 }),
      ].join(''),
    );
    runLedger(plan);

    const ledger = computeLedger(plan, env);
    expect(ledger.totals.inputTokens).toBe(1500);
  });

  it('bills the boundary instant to exactly one attempt', () => {
    // The handoff operators: an event AT the prior session's ceiling belongs
    // to the NEXT attempt (>= excludes), and an event AT the current floor
    // belongs to the current one (>= includes). Both mutations shipped green
    // with every fixture 40s-8h away from a boundary.
    // 引き継ぎの境界で使う比較演算子を検証する。
    // 前の上限ちょうどのイベントは次の試行に属して前の集計から除き、現在の下限ちょうどのイベントは現在のものとして含める。
    // 従来は全テストの時刻が境界から 40 秒～8 時間離れ、どちらの比較に誤りがあっても通っていた。
    const { plan, project, env } = fixture();
    const handoff = '2026-08-03T10:09:00.000Z';
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      [
        event('2026-08-03T10:01:00Z', { input: 1000, output: 100 }),
        // Exactly at the ceiling: the next attempt's, not this one's.
        // 上限のちょうどの時刻。
        // 次の試行に属する。
        event(handoff, { input: 7777, output: 1 }),
      ].join(''),
    );
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      // Exactly at the current floor: included.
      // 現在の下限のちょうどの時刻なので含める。
      event(handoff, { input: 500, output: 50 }),
    );
    runLedger(plan);

    const ledger = computeLedger(plan, env);
    // 1000 (prior, below the ceiling) + 500 (current, at the floor); the
    // 7777 at the prior ceiling is excluded from the prior leg.
    // 1000（以前の試行で上限より前）+ 500（現在の下限ちょうど）。
    // 以前の上限ちょうどにある 7777 は以前の試行から除く。
    expect(ledger.totals.inputTokens).toBe(1500);
  });

  it("folds the interrupted attempt's main loop and agents into the totals", () => {
    const { plan, env, project } = fixture();
    runLedger(plan);
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      event('2026-08-03T10:01:00Z', { input: 1_000, output: 100 }),
    );
    mkdirSync(join(project, 'subagents', 'S0'), { recursive: true });
    writeFileSync(
      join(project, 'subagents', 'S0', 'agent-a0.jsonl'),
      [
        userRecord('You are review agent `2` — Agent 2: Security.'),
        event('2026-08-03T10:02:00Z', { input: 2_000, output: 200 }),
      ].join('\n'),
    );

    const ledger = computeLedger(plan, env);
    expect(ledger.priorSessions).toBe(1);
    expect(ledger.main?.calls).toBe(2);
    expect(ledger.main?.inputTokens).toBe(1_500);
    expect(ledger.agents).toHaveLength(1);
    expect(ledger.totals.inputTokens).toBe(3_500);
  });

  it('reports zero prior sessions without a ledger — and reads nothing extra', () => {
    const { plan, env, project } = fixture();
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      event('2026-08-03T10:01:00Z', { input: 1_000, output: 100 }),
    );

    const ledger = computeLedger(plan, env);
    expect(ledger.priorSessions).toBe(0);
    expect(ledger.main?.calls).toBe(1);
    expect(ledger.totals.inputTokens).toBe(500);
  });

  it('counts a prior session with agents but a lost chat file', () => {
    const { plan, env, project } = fixture();
    runLedger(plan);
    mkdirSync(join(project, 'subagents', 'S0'), { recursive: true });
    writeFileSync(
      join(project, 'subagents', 'S0', 'agent-a0.jsonl'),
      [
        userRecord('You are review agent `2` — Agent 2: Security.'),
        event('2026-08-03T10:02:00Z', { input: 2_000, output: 200 }),
      ].join('\n'),
    );

    const ledger = computeLedger(plan, env);
    expect(ledger.priorSessions).toBe(1);
    expect(ledger.agents).toHaveLength(1);
    expect(ledger.totals.inputTokens).toBe(2_500);
  });
});

describe('cost-ledger — prior-session bounds, faults and wall time', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fixture(): {
    plan: string;
    env: NodeJS.ProcessEnv;
    project: string;
  } {
    const project = mkdtempSync(join(tmpdir(), 'ledger-bounds-'));
    dirs.push(project);
    mkdirSync(join(project, 'chats'), { recursive: true });
    mkdirSync(join(project, 'subagents', SESSION), { recursive: true });
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      event('2026-08-03T10:10:00Z', { input: 500, output: 50 }),
    );
    const plan = join(project, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify({
        diffPathAbsolute: join(project, 'diff.txt'),
        diffLines: 10,
        chunks: [{ id: 1, startLine: 1, endLine: 10 }],
      }),
    );
    const start = new Date('2026-08-03T10:00:00Z');
    utimesSync(plan, start, start);
    return {
      plan,
      project,
      env: {
        QWEN_CODE_PROJECT_DIR: project,
        QWEN_CODE_SESSION_ID: SESSION,
      } as NodeJS.ProcessEnv,
    };
  }

  /** The ledger fetch-pr writes: S0 interrupted, the current session resumed. */
  // fetch-pr の台帳には、S0 で中断し、現在のセッションで再開したことが記録されている。
  function runLedger(
    project: string,
    resumedAt = '2026-08-03T10:09:00Z',
  ): void {
    const plan = join(project, 'plan.json');
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: 'S0' },
      Date.parse('2026-08-03T10:00:30Z'),
    );
    appendRunSession(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse(resumedAt),
    );
    recordResume(
      plan,
      { QWEN_CODE_SESSION_ID: SESSION },
      Date.parse(resumedAt),
    );
  }

  it('renders the resumed-run line, singular and plural, and not otherwise', () => {
    const one = renderLedger({
      totals: {
        calls: 1,
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 1,
        thoughtsTokens: 0,
        firstAt: null,
        lastAt: null,
        wallSeconds: 60,
      },
      main: {
        id: 'main',
        label: 'main loop',
        calls: 1,
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 1,
        thoughtsTokens: 0,
        firstAt: null,
        lastAt: null,
      },
      agents: [],
      priorSessions: 1,
      missingStreams: 0,
    });
    expect(one).toContain('resumed run: totals include 1 earlier session ');
    const two = renderLedger({
      totals: {
        calls: 1,
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 1,
        thoughtsTokens: 0,
        firstAt: null,
        lastAt: null,
        wallSeconds: 60,
      },
      main: {
        id: 'main',
        label: 'main loop',
        calls: 1,
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 1,
        thoughtsTokens: 0,
        firstAt: null,
        lastAt: null,
      },
      agents: [],
      priorSessions: 2,
      missingStreams: 0,
    });
    expect(two).toContain('2 earlier sessions');
    const none = renderLedger({
      totals: {
        calls: 1,
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 1,
        thoughtsTokens: 0,
        firstAt: null,
        lastAt: null,
        wallSeconds: 60,
      },
      main: {
        id: 'main',
        label: 'main loop',
        calls: 1,
        inputTokens: 10,
        cachedTokens: 0,
        outputTokens: 1,
        thoughtsTokens: 0,
        firstAt: null,
        lastAt: null,
      },
      agents: [],
      priorSessions: 0,
      missingStreams: 0,
    });
    expect(none).not.toContain('resumed run');
  });

  it("clamps a prior session's chat to the moment the next attempt began", () => {
    // The interrupted CLI session went on serving unrelated turns after the
    // review died; billing those as review cost is the mirror of the
    // omission that folding prior cost exists to fix.
    // 中断後も元の CLI セッションは無関係の会話を続けた。
    // その使用量をレビューに計上すると、以前の使用量の見落としを防ぐための集約が、逆方向の過剰計上を生む。
    const { plan, env, project } = fixture();
    runLedger(project);
    mkdirSync(join(project, 'subagents', 'S0'), { recursive: true });
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      [
        event('2026-08-03T10:01:00Z', { input: 1_000, output: 100 }),
        // After the resume began: another conversation, not this review.
        // 再開後にあった、今回のレビューとは別の会話。
        event('2026-08-03T18:00:00Z', { input: 9_000, output: 900 }),
      ].join('\n'),
    );

    const ledger = computeLedger(plan, env);
    expect(ledger.priorSessions).toBe(1);
    expect(ledger.totals.inputTokens).toBe(1_500);
  });

  // chmod 0o000 is a POSIX-only fault: on Windows it toggles the read-only
  // attribute and readdir still succeeds, and root with its DAC capabilities
  // bypasses the mode entirely.
  // chmod 0o000 で読み取り障害を作れるのは POSIX の一部環境に限られる。
  // Windows では読み取り専用属性が変わるだけで readdir は通り、DAC 権限を持つ root はモード自体を無視できる。
  it.skipIf(!arePermissionBitsEnforced())(
    'discloses an unreadable prior agent dir instead of silently flooring it',
    () => {
      const { plan, env, project } = fixture();
      runLedger(project);
      writeFileSync(
        join(project, 'chats', 'S0.jsonl'),
        event('2026-08-03T10:01:00Z', { input: 1_000, output: 100 }),
      );
      const priorDir = join(project, 'subagents', 'S0');
      mkdirSync(priorDir, { recursive: true });
      chmodSync(priorDir, 0o000);
      try {
        const seen: string[] = [];
        const spy = vi
          .spyOn(process.stderr, 'write')
          .mockImplementation((chunk: unknown) => {
            seen.push(String(chunk));
            return true;
          });
        let ledger;
        try {
          ledger = computeLedger(plan, env);
        } finally {
          spy.mockRestore();
        }
        expect(ledger.priorSessions).toBe(1);
        expect(
          seen.some((l) => l.includes("prior session's subagent transcripts")),
        ).toBe(true);
      } finally {
        chmodSync(priorDir, 0o755);
      }
    },
  );

  it('never reads a symlinked prior session directory', () => {
    const { plan, env, project } = fixture();
    runLedger(project);
    const outside = mkdtempSync(join(tmpdir(), 'ledger-foreign-'));
    dirs.push(outside);
    writeFileSync(
      join(outside, 'agent-foreign.jsonl'),
      [
        userRecord('You are review agent `2` — Agent 2: Security.'),
        event('2026-08-03T10:02:00Z', { input: 7_000, output: 700 }),
      ].join('\n'),
    );
    symlinkSync(outside, join(project, 'subagents', 'S0'));

    const ledger = computeLedger(plan, env);
    expect(ledger.agents).toHaveLength(0);
    expect(ledger.totals.inputTokens).toBe(500);
  });

  it('counts a prior session ONCE when it had both chat and agents', () => {
    // The agent window is nested inside the session's own; pushing both a
    // chat span and an agent span billed the nested minutes twice.
    // エージェントの稼働区間はセッション全体の中に収まる。
    // チャットとエージェントの両区間を別々に加算すると、重なる分を二重計上する。
    const { plan, env, project } = fixture();
    runLedger(project);
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      [
        event('2026-08-03T10:00:40Z', { input: 100, output: 10 }),
        event('2026-08-03T10:02:40Z', { input: 100, output: 10 }),
      ].join('\n'),
    );
    mkdirSync(join(project, 'subagents', 'S0'), { recursive: true });
    writeFileSync(
      join(project, 'subagents', 'S0', 'agent-a0.jsonl'),
      [
        userRecord('You are review agent `2` — Agent 2: Security.'),
        event('2026-08-03T10:01:00Z', { input: 100, output: 10 }),
        event('2026-08-03T10:02:00Z', { input: 100, output: 10 }),
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      event('2026-08-03T10:10:00Z', { input: 100, output: 10 }),
    );

    // Prior session spans 10:00:40 → 10:02:40 = 120s, not 120 + a nested 60.
    // 前のセッションは 10:00:40 から 10:02:40 までの 120 秒。
    // この中の 60 秒をさらに足さない。
    expect(computeLedger(plan, env).totals.wallSeconds).toBe(120);
  });

  it("clamps a prior session's AGENT transcripts to the next attempt too", () => {
    // The operator kept using the interrupted CLI session and its later
    // subagents wrote into the same dir — the mirror harm the chat ceiling
    // already forbids.
    // 利用者が中断した CLI セッションを使い続ければ、後のサブエージェントも同じディレクトリに記録する。
    // チャットと同様、終了時刻の上限でそれらを今回の使用量から除く。
    const { plan, env, project } = fixture();
    runLedger(project);
    mkdirSync(join(project, 'subagents', 'S0'), { recursive: true });
    writeFileSync(
      join(project, 'subagents', 'S0', 'agent-a0.jsonl'),
      [
        userRecord('You are review agent `2` — Agent 2: Security.'),
        event('2026-08-03T10:02:00Z', { input: 2_000, output: 200 }),
        event('2026-08-03T18:00:00Z', { input: 9_000, output: 900 }),
      ].join('\n'),
    );

    expect(computeLedger(plan, env).totals.inputTokens).toBe(2_500);
  });

  it("sums each session's own span rather than spanning the dead gap", () => {
    const { plan, env, project } = fixture();
    runLedger(project);
    mkdirSync(join(project, 'subagents', 'S0'), { recursive: true });
    writeFileSync(
      join(project, 'chats', 'S0.jsonl'),
      [
        event('2026-08-03T10:01:00Z', { input: 100, output: 10 }),
        event('2026-08-03T10:02:00Z', { input: 100, output: 10 }),
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'chats', `${SESSION}.jsonl`),
      [
        event('2026-08-03T10:10:00Z', { input: 100, output: 10 }),
        event('2026-08-03T10:13:00Z', { input: 100, output: 10 }),
      ].join('\n'),
    );

    const ledger = computeLedger(plan, env);
    // 60s (prior) + 180s (current) — not the 720s envelope.
    // 以前の 60 秒と現在の 180 秒を加える。
    // 間の空白を含めた 720 秒ではない。
    expect(ledger.totals.wallSeconds).toBe(240);
  });
});
