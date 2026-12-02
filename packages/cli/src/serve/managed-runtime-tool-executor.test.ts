/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-tool-executor.ts の ManagedToolExecutor
// （Managed Runtime ワーカー内で read_file / write_file / edit / run_shell_command /
// glob / todo_write / web_fetch などの「受け入れ済み（admitted）ツール」を実行し、
// 呼び出しごとにジャーナル（journal）へ記録して status / cancel / acknowledge に答えるクラス）
// の単体テスト。
// 主な検証対象:
//   1. プロセスグループの物理停止（physical stop）と ledger（台帳ファイル）への記録・証拠
//   2. 退役（retirement）時の受付封鎖（admission seal）と drain 観測
//   3. close() によるシャットダウン、CSI（Container Storage Interface でマウントされた
//      Workspace を扱う CSI ファイルワーカー）の同期 ACK 確認
//   4. todo_write、glob 出力の相対化、readWorkspaceContext（AGENTS.md 等の読み込み）、PDF 読み込み
// 本体は packages/cli/src/serve/managed-context-worker.ts や managed-csi-file-worker.ts から
// new ManagedToolExecutor(...) で生成される。

import fs, { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import { formatRecordArtifactReminder } from '@qwen-code/qwen-code-core/tools/artifact/workspace-auto-record.js';
import { isPdftotextAvailable } from '@qwen-code/qwen-code-core/utils/pdf.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  parseManagedCsiBoot,
  ManagedCsiAckRequestError,
  parseManagedCsiAckRequest,
  type ManagedCsiAckRequest,
  type ManagedCsiAckResponse,
  type ManagedCsiBoot,
  type ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';
import { ManagedHookRuntime } from './managed-hook-runtime.js';
import { ManagedMcpRuntime } from './managed-mcp-runtime.js';
import { ManagedRuntimeFileHistory } from './managed-runtime-file-history.js';
import {
  ManagedRuntimeLedger,
  processGroupLiveness,
  queryProcessTable,
  testInternals as ledgerTestInternals,
} from './managed-runtime-ledger.js';
import {
  ManagedMcpToolUnknownError,
  ManagedToolConflictError,
  ManagedToolExecutor,
  ManagedToolInvalidError,
  ManagedToolUnavailableError,
  createManagedToolSet,
  relativizeGlobText,
  type ManagedShellCapturePublisher,
  type ManagedShellCaptureSink,
  type ManagedToolReference,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';

// 【補足】web_fetch が内部で使う undici の fetch を globalThis.fetch に差し替えるモック。
// テスト側で globalThis.fetch を vi.spyOn などで置き換えれば、実ネットワークに出ずに済む。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される（Java の
// 静的初期化子とは異なり、モジュール読み込み自体を差し替える仕組み）。
vi.mock(
  '@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js')
      >();
    return {
      ...actual,
      loadUndici: async () => ({
        ...(await actual.loadUndici()),
        fetch: globalThis.fetch,
      }),
    };
  },
);

// Records each call into the Bash parser module so a test can pin a Shell
// path that should never load the parser. Calls pass through unchanged.
//
// 日本語
// Bash パーサーモジュールへの各呼び出しを記録し、「パーサーを一切読み込むべきでない」
// Shell 経路をテストで固定できるようにする。呼び出し自体はそのまま本物へ素通しする。
// 【補足】vi.hoisted() は vi.mock のファクトリより先に評価される値を作るための仕組み
// （巻き上げられたモック定義から参照する変数はこれで用意する必要がある）。
const bashParserCalls = vi.hoisted(() => [] as string[]);
vi.mock(
  '@qwen-code/qwen-code-core/utils/shellAstParser.js',
  async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return Object.fromEntries(
      Object.entries(actual).map(([name, value]) => [
        name,
        typeof value === 'function'
          ? (...args: unknown[]) => {
              bashParserCalls.push(name);
              return (value as (...callArgs: unknown[]) => unknown)(...args);
            }
          : value,
      ]),
    );
  },
);

// A long-running foreground command the Shell tool admits: a bare
// `sleep N` trips its standalone-sleep refusal long before the budget.
//
// 日本語
// Shell ツールが受け付ける、長時間動き続けるフォアグラウンドコマンド。
// 素の `sleep N` だと、時間予算に達するずっと前に「単独 sleep の拒否」に引っかかってしまう。
// 【補足】Node 自身（process.execPath）で無限 setInterval を回し、キャンセルされるまで終わらない
// プロセスを作っている。
const LONG_RUN = `"${process.execPath}" -e 'setInterval(()=>{},1000)'`;

// The evidence contract of a cancelled Shell is a POSIX process-group one.
// キャンセルされた Shell の「停止の証拠」の契約は POSIX のプロセスグループ単位で定義される。
// 【補足】そのため Windows では describe 全体をスキップする（skipIf）。
// このブロックは ManagedRuntimeLedger（ワーカーが起動したプロセスグループ pgid を記録する
// 台帳ファイル。クラッシュ時にホスト側がそれを見て掃除できる）と連携した
// 「物理的な停止（physical stop）」の振る舞いを検証する。
describe.skipIf(process.platform === 'win32')(
  'ManagedToolExecutor physical stop',
  () => {
    let workspace: string;
    let ledgerFile: string;
    let ledger: ManagedRuntimeLedger;
    const strayGroups = new Set<number>();

    beforeEach(async () => {
      workspace = await mkdtemp(path.join(tmpdir(), 'qwen-m5c-exec-'));
      ledgerFile = path.join(workspace, 'runtime', 'ledger.json');
      ledger = ManagedRuntimeLedger.create({
        workFile: ledgerFile,
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'inc-1',
          startedAt: Date.now(),
        },
      });
    });

    afterEach(async () => {
      for (const pgid of strayGroups) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // gone already
          // 既に消えている
        }
      }
      strayGroups.clear();
      await rm(workspace, { recursive: true, force: true });
    });

    // 【補足】ツール呼び出しの識別子（ManagedToolReference）を作るヘルパー。
    // argsDigest は入力引数の SHA-256 ダイジェストで、同じ callId で異なる引数が来たら
    // 「別の呼び出し」として衝突（conflict）扱いにするために使われる。
    function reference(callId: string, input: unknown): ManagedToolReference {
      return {
        sessionId: 'session-b',
        promptId: 'prompt-1',
        callId,
        argsDigest: `sha256:${managedToolDigest(
          input as Record<string, unknown>,
        )}`,
      };
    }

    function executor(groupEvidenceTimeoutMs = 1_000): ManagedToolExecutor {
      return ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger,
        groupEvidenceTimeoutMs,
      });
    }

    // 【補足】ledger に最初のプロセスグループ（pgid）が書き込まれるまで 25ms 間隔でポーリングし、
    // その pgid を返す。5 秒以内に現れなければ失敗させる。
    async function recordedGroup(): Promise<number> {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const outstanding = ledger.outstandingGroups();
        if (outstanding.length > 0) return outstanding[0]!.pgid;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('No Shell process group reached the ledger.');
    }

    // 【補足】Shell 実行中（まだ settle していない段階）でプロセスグループが ledger ファイルに
    // 永続化されていることを確認する。ワーカーがクラッシュしてもホストが掃除できるための前提。
    it('records a Shell group on disk before the call can settle', async () => {
      const exec = executor();
      const input = {
        command: `sleep 0.2`,
        description: 'short sleeper',
      };
      const running = exec.execute(
        reference('call-1', input),
        'run_shell_command',
        input,
      );
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      // Durable for a crash sweep while the call is still running.
      // 呼び出しがまだ実行中でも、クラッシュ時の掃除（crash sweep）に備えてディスクへ永続化済み。
      const onDisk = JSON.parse(readFileSync(ledgerFile, 'utf8')) as {
        groups: Array<{ pgid: number }>;
      };
      expect(onDisk.groups.map((group) => group.pgid)).toContain(pgid);

      const result = await running;
      expect(result.executionStatus).toBe('success');
      strayGroups.delete(pgid);
    });

    it('records a gate probe’s group like a Shell’s, so an SSH foreground stop reaches what it leaves behind', async () => {
      // The probe's script starts a child it does not wait for; on an SSH
      // Runtime the group is stopped at completion, as for a Shell call.
      //
      // 日本語
      // プローブのスクリプトは待たない子プロセスを起動する。SSH Runtime では Shell 呼び出しと
      // 同様に、完了時にそのプロセスグループが停止される。
      // 【補足】managed_automation_gate（自動化ゲートのプローブ）も Shell と同じく ledger に
      // 記録され、sshForegroundOnly モードでは完了時に置き去りの子（sleep 30）まで止まることを検証。
      await writeFile(
        path.join(workspace, 'probe.sh'),
        'sleep 30 >/dev/null 2>&1 &\nsleep 0.5\necho started\n',
      );
      const tools = createManagedToolSet(workspace, 'session-b');
      const exec = new ManagedToolExecutor(
        async () => tools,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger, sshForegroundOnly: true, groupEvidenceTimeoutMs: 2_000 },
      );
      const input = { gate: 'sh ./probe.sh' };
      const running = exec.execute(
        reference('gate-1', input),
        'managed_automation_gate',
        input,
      );
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      const result = await running;
      expect(result.executionStatus).toBe('success');
      expect(JSON.stringify(result.responseParts)).toContain('started');
      expect(processGroupLiveness(pgid)).toBe('gone');
      await exec.close();
      strayGroups.delete(pgid);
    });

    // 【補足】cancel() 後の結果が 'cancelled' で返る時点で、グループ全体が既に消えている
    // （= settle が停止の証拠を伴う）ことを検証する。
    it('settles a cancel only once the whole process group is gone', async () => {
      const exec = executor();
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const ref = reference('call-2', input);
      const running = exec.execute(ref, 'run_shell_command', input);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      exec.cancel(ref);
      const result = await running;
      expect(result.executionStatus).toBe('cancelled');
      // The settlement carried the evidence: no member of the group answers.
      // settle は証拠を伴っていた: グループのどのメンバーも応答しない。
      expect(processGroupLiveness(pgid)).toBe('gone');
      await exec.close();
      strayGroups.delete(pgid);
    });

    // 【補足】停止の証拠を時間予算内に得られなかった場合、呼び出しは 'unknown'（結果不明）になり、
    // ManagedMcpToolUnknownError で reject され、ledger にグループが残り続けることを検証する。
    it('makes the call unknown when the group outlives the evidence budget', async () => {
      // The exit-evidence answer is doubled: a real group that outlives the
      // escalation window needs a coordination the test host cannot always
      // provide, and what the executor must map is the outcome, not the
      // weather. The ledger double answers 'denied', as an unkillable group
      // would.
      //
      // 日本語
      // グループ終了の証拠の応答はテストダブル（double）にしている。エスカレーション期間を
      // 超えて生き残る本物のグループを作るには、テストホストが常に用意できるとは限らない
      // 協調が必要になる。executor が対応付けるべきなのは「結果」であって「その時々の状況」
      // ではない。ledger のダブルは、殺せないグループと同じく 'denied' を返す。
      // 【補足】ledger の各メソッドは本物を bind して流用し、waitForGroupExit だけ差し替えている。
      const waitForGroupExit = vi.fn(async () => 'denied' as const);
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit,
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const ref = reference('call-3', input);
      const running = exec.execute(ref, 'run_shell_command', input);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      exec.cancel(ref);
      await expect(running).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      expect(exec.status(ref)).toMatchObject({ state: 'unknown' });
      // The call is not journaled settled anywhere: status reports unknown
      // and the ledger keeps naming the group.
      // 呼び出しはどこにも settled として記録されない: status は unknown を返し、
      // ledger はそのグループを記載し続ける。
      expect(waitForGroupExit).toHaveBeenCalledWith(pgid, 800);
      expect(ledger.outstandingGroups().map((group) => group.pgid)).toContain(
        pgid,
      );
      // The memory view is only as good as its file: the on-disk document
      // names the same group, proving the durable-first write carried it.
      // メモリ上の状態はファイルの内容以上には信用できない: ディスク上の文書が同じグループを
      // 記載していることで、「先に永続化する（durable-first）」書き込みが行われたと証明する。
      const onDisk = ledgerTestInternals.readLedgerDocument(ledgerFile);
      expect(onDisk?.groups.map((group) => group.pgid)).toContain(pgid);
      await exec.close();
      strayGroups.delete(pgid);
    });

    it('kills in pid order when the ledger fails to record: never a settle-then-kill', async () => {
      // The failure path has one admissible order: the ledger record is
      // attempted and the kill is INITIATED before the caller hears the call
      // failed. The kill is deliberately not awaited — post-SIGKILL reaping
      // is scheduler-paced, so the group may still be running at the settle.
      //
      // 日本語
      // 失敗経路で許される順序は 1 つだけ: ledger への記録を試み、呼び出し側が失敗を知る前に
      // kill を「開始」する。kill の完了はあえて待たない。SIGKILL 後の回収（reaping）は
      // OS スケジューラ次第なので、settle 時点でグループがまだ動いていることもありうる。
      // 【補足】events 配列に 'record-fail' → 'kill-started' の順で記録されることを確認し、
      // 「settle してから kill」という逆順になっていないことを検証する。
      const events: string[] = [];
      const realWait = ledger.waitForGroupExit.bind(ledger);
      let killed: number | undefined;
      const doubled = {
        addGroup: () => {
          events.push('record-fail');
          throw new Error('ledger disk full');
        },
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: (pgid: number, budgetMs: number) => {
          events.push('kill-started');
          // The doubled addGroup keeps this group out of every ledger view,
          // so the afterEach net is the only reaper left if the test fails
          // before close().
          // ダブル化した addGroup のせいでこのグループはどの ledger ビューにも載らない。
          // close() 前にテストが失敗した場合、afterEach の後始末が唯一の回収手段になる。
          strayGroups.add(pgid);
          killed = pgid;
          return realWait(pgid, budgetMs);
        },
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const result = await exec.execute(
        reference('call-order', input),
        'run_shell_command',
        input,
      );
      expect(events.slice(0, 2)).toEqual(['record-fail', 'kill-started']);
      expect(result.executionStatus).toBe('error');
      await exec.close();
      strayGroups.delete(killed!);
    });

    it('fails the call and kills the group when the ledger cannot record it', async () => {
      // A group that never reached the ledger must not outlive the failure:
      // the pid callback stops it first, then the call fails loudly.
      // ledger に記録できなかったグループは失敗後も生き残ってはならない:
      // pid コールバックがまずそれを停止し、その後に呼び出しがはっきり失敗する。
      const realWait = ledger.waitForGroupExit.bind(ledger);
      const seen: number[] = [];
      const doubled = {
        addGroup: () => {
          throw new Error('ledger disk full');
        },
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: (pgid: number, budgetMs: number) => {
          seen.push(pgid);
          return realWait(pgid, budgetMs);
        },
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const result = await exec.execute(
        reference('call-3a', input),
        'run_shell_command',
        input,
      );
      expect(result.executionStatus).toBe('error');
      expect(result.error?.message).toContain('ledger disk full');
      expect(seen).toHaveLength(1);
      // The kill must be INITIATED before the caller hears the failure. The
      // ledger double never observes signalProcessGroup, so the oracle is
      // the group leader's kernel state after a synchronous spin: long
      // enough for a sent SIGKILL to land, and — a spin yields to the
      // kernel but never to the event loop — proof that a kill deferred to
      // a macrotask cannot have run. Linux-only: /proc is the readable
      // kernel state.
      //
      // 日本語
      // kill は呼び出し側が失敗を知る「前に」開始されていなければならない。ledger のダブルは
      // signalProcessGroup を観測できないので、判定材料はグループリーダーのカーネル状態とする。
      // 同期的なビジーループ（spin）の後に確認する: 送られた SIGKILL が届くには十分な時間で、
      // かつ spin はカーネルには CPU を譲るがイベントループには譲らないため、マクロタスクへ
      // 先送りされた kill はまだ実行されえないことの証明になる。/proc を読めるのは Linux のみ。
      if (process.platform === 'linux') {
        const spinUntil = Date.now() + 40;
        while (Date.now() < spinUntil) {
          // Busy on purpose: yielding would let a deferred kill land here.
          // わざとビジーにしている: ここで処理を譲ると、先送りされた kill が実行されてしまう。
        }
        let state: string | undefined;
        try {
          const stat = readFileSync(`/proc/${seen[0]!}/stat`, 'utf8');
          // `pid (comm) state …` — comm itself may hold spaces and parens,
          // so the state is the first field after the LAST ')'.
          // `pid (comm) state …` の形式。comm 自体に空白や括弧が含まれうるので、
          // 状態は「最後の ')'」の後の最初のフィールドになる。
          state = stat
            .slice(stat.lastIndexOf(')') + 1)
            .trim()
            .split(' ')[0];
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          state = undefined; // Reaped already: not running by any measure. （既に回収済み: どう見ても実行中ではない）
        }
        // 【補足】R（実行中）/ S（スリープ）以外（Z = ゾンビ等）なら SIGKILL は届いている。
        expect(state ?? 'gone').not.toMatch(/^[RS]$/);
      }
      // The callback killed the group it could not record. Post-SIGKILL
      // reaping is scheduler-paced: assert the consequence it settles into,
      // never the instant the kill lands.
      // コールバックは記録できなかったグループを kill した。SIGKILL 後の回収はスケジューラ次第
      // なので、kill が届く瞬間ではなく、最終的に落ち着く結果（グループ消滅）を検証する。
      const deathDeadline = Date.now() + 3_000;
      while (processGroupLiveness(seen[0]!) !== 'gone') {
        if (Date.now() > deathDeadline) {
          throw new Error('the unrecorded group never died');
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await exec.close();
    });

    it('maps a throwing group-exit proof to an unknown outcome', async () => {
      // The settle-evidence read is itself a filesystem move: its failure is
      // contained as 'denied', which makes the outcome unknown — never a
      // settled cancel over a group that may still run.
      // 終了証拠の読み取り自体もファイルシステム操作である。その失敗は 'denied' として
      // 封じ込められ、結果は unknown になる。まだ動いているかもしれないグループに対して
      // 「キャンセル済み」と settle することは決してない。
      const waitForGroupExit = vi.fn(async () => {
        throw new Error('ledger unreadable');
      });
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit,
        killOutstanding: ledger.killOutstanding.bind(ledger),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
        groupEvidenceTimeoutMs: 800,
      });
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const ref = reference('call-3b', input);
      const running = exec.execute(ref, 'run_shell_command', input);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      exec.cancel(ref);
      await expect(running).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      expect(exec.status(ref)).toMatchObject({ state: 'unknown' });
      await exec.close();
      strayGroups.delete(pgid);
    });

    // 【補足】retireSsh()（SSH Runtime の厳格な退役処理）が、ledger の掃除で生き残りが返った場合・
    // 掃除自体が例外を投げた場合・complete() が false を返した場合のいずれでも退役を拒否することを検証。
    it('strict SSH retirement refuses a failed or incomplete ledger sweep', async () => {
      const exec = executor();
      const sweep = vi
        .spyOn(ledger, 'killOutstanding')
        .mockResolvedValue([
          { pgid: 42424242, callId: 'unproven', startedAt: 1 },
        ]);
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      expect(existsSync(ledgerFile)).toBe(true);
      sweep.mockRejectedValueOnce(new Error('disk failed'));
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toThrow('disk failed');
      sweep.mockRestore();
      vi.spyOn(ledger, 'complete').mockReturnValueOnce(false);
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      await exec.close();
    });

    // 【補足】sshForegroundOnly（SSH 経由ではフォアグラウンド実行のみ許可）の executor が、
    // バックグラウンド Shell / Monitor 要求（v2 の execute と v3 の executeV3 の両方）を、
    // ツール解決（toolsFor）やキャプチャ準備（prepare）を行う前に拒否することを検証。
    it('refuses SSH background and monitor requests before resolving any tools or capture', async () => {
      const toolsFor = vi.fn(async () => undefined);
      const prepare = vi.fn();
      const exec = new ManagedToolExecutor(
        toolsFor,
        { prepare },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger, sshForegroundOnly: true },
      );
      for (const input of [
        { command: 'true', is_background: true },
        { command: 'true', is_monitor: true },
      ]) {
        await expect(
          exec.execute(
            reference('blocked-v2', input),
            'run_shell_command',
            input,
          ),
        ).rejects.toBeInstanceOf(ManagedToolConflictError);
      }
      for (const kind of [
        'background',
        'monitor',
        'capture-background',
        'native-monitor',
      ]) {
        const input = {
          command: 'true',
          ...(kind === 'background' ? { is_background: true } : {}),
          ...(kind === 'monitor' ? { is_monitor: true } : {}),
        };
        await expect(
          exec.executeV3({
            reference: reference(`blocked-${kind}`, input),
            capture: {
              ...csiAckFixture.response.captureIdentity,
              capturePolicy: 'complete_required',
              ...(kind === 'capture-background' ? { background: true } : {}),
            },
            toolName:
              kind === 'native-monitor' ? 'monitor' : 'run_shell_command',
            input,
          }),
        ).rejects.toBeInstanceOf(ManagedToolConflictError);
      }
      expect(toolsFor).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      await exec.retireSsh('550e8400-e29b-41d4-a716-446655440000');
    });

    // 【補足】v2（execute）と v3（executeV3、出力キャプチャ付き）の両方で、SSH のフォアグラウンド
    // 呼び出しが nohup で子を残して終了しても、settle 前にその呼び出しのグループだけを停止し、
    // 並行して動いている別の呼び出しのグループ（independent）は生かしたままにすることを検証。
    it.each([2, 3])(
      'stops only the SSH v%i foreground group before settling a leader that leaves children',
      async (version) => {
        const tools = createManagedToolSet(workspace, 'session-b');
        const identity = { ...csiAckFixture.response.captureIdentity };
        const manifest = { ...csiAckFixture.request.acknowledgement.manifest };
        const sink = {
          identity,
          write: async () => {},
          finish: async () => {},
          setStarted: () => {},
          setProcessResult: () => {},
          finalize: async (): Promise<ToolResultEnvelope> => ({
            executionStatus: 'success',
            responseParts: [],
            capture: {
              captureStatus: 'complete',
              captureReason: null,
              manifest,
              deliveryStatus: 'pending',
              previewTruncated: false,
            },
          }),
        } as unknown as ManagedShellCaptureSink;
        const exec = new ManagedToolExecutor(
          async () => tools,
          { prepare: async () => ({ identity, sink }) },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { ledger, sshForegroundOnly: true, groupEvidenceTimeoutMs: 1_000 },
        );
        const slowInput = {
          command: LONG_RUN,
          description: 'independent running call',
        };
        const slowRef = reference('independent', slowInput);
        const slow = exec.execute(slowRef, 'run_shell_command', slowInput);
        const independent = await recordedGroup();
        strayGroups.add(independent);
        const pidFile = path.join(workspace, 'orphan.pid');
        const input = {
          command: `nohup sleep 35 </dev/null >/dev/null 2>&1 & echo $! > '${pidFile.replaceAll("'", "'\\''")}'; sleep 0.3`,
          description:
            'foreground leader with an inherited process group child',
        };
        try {
          const ref = reference('orphan', input);
          const result =
            version === 2
              ? await exec.execute(ref, 'run_shell_command', input)
              : await exec.executeV3({
                  reference: ref,
                  toolName: 'run_shell_command',
                  input,
                  capture: {
                    ...csiAckFixture.capture,
                    sessionId: ref.sessionId,
                    turnId: ref.promptId,
                  },
                });
          for (const group of ledger.outstandingGroups())
            strayGroups.add(group.pgid);
          expect(result).toMatchObject(
            version === 2
              ? { executionStatus: 'success' }
              : { state: 'settled', result: { executionStatus: 'success' } },
          );
          const childPid = Number(await readFile(pidFile, 'utf8'));
          expect(() => process.kill(childPid, 0)).toThrow();
          expect(processGroupLiveness(independent)).toBe('alive');
        } finally {
          exec.cancel(slowRef);
          await slow;
          await exec.close();
        }
      },
    );

    // 【補足】v3 のキャプチャ付き Shell でもグループが ledger に記録され、結果の配信が
    // 'committed' と ACK（acknowledgeV3）されるまでは retireSsh が拒否されること、
    // ACK 後は退役が成功し ledger ファイルが削除されることを検証。
    it('records a captured v3 Shell group and retires only after its committed ACK', async () => {
      const tools = createManagedToolSet(workspace, 'session-b');
      const identity = { ...csiAckFixture.response.captureIdentity };
      const manifest = { ...csiAckFixture.request.acknowledgement.manifest };
      const sink = {
        identity,
        write: async () => {},
        finish: async () => {},
        setStarted: () => {},
        setProcessResult: () => {},
        finalize: async (): Promise<ToolResultEnvelope> => ({
          executionStatus: 'success',
          responseParts: [],
          capture: {
            captureStatus: 'complete',
            captureReason: null,
            manifest,
            deliveryStatus: 'pending',
            previewTruncated: false,
          },
        }),
      } as unknown as ManagedShellCaptureSink;
      const exec = new ManagedToolExecutor(
        async () => tools,
        { prepare: async () => ({ identity, sink }) },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger },
      );
      const input = {
        command: 'sleep 0.2',
        description: 'captured foreground command',
      };
      const ref = reference('ssh-v3', input);
      const capture = {
        ...csiAckFixture.capture,
        sessionId: ref.sessionId,
        turnId: ref.promptId,
      };
      const running = exec.executeV3({
        reference: ref,
        toolName: 'run_shell_command',
        input,
        capture,
      });
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      expect(
        ledgerTestInternals
          .readLedgerDocument(ledgerFile)
          ?.groups.some((group) => group.pgid === pgid),
      ).toBe(true);
      expect((await running).state).toBe('settled');
      const retirementId = '550e8400-e29b-41d4-a716-446655440000';
      await expect(exec.retireSsh(retirementId)).rejects.toBeInstanceOf(
        ManagedToolUnavailableError,
      );
      exec.acknowledgeV3(ref, {
        executionCallId: capture.executionCallId,
        manifest,
        deliveryStatus: 'committed',
        historyRevision: 1,
      });
      await expect(exec.retireSsh(retirementId)).resolves.toBeUndefined();
      expect(existsSync(ledgerFile)).toBe(false);
      expect(processGroupLiveness(pgid)).toBe('gone');
      strayGroups.delete(pgid);
    });

    it('retires a drain-proof lane on its settled capture without a committed ACK', async () => {
      // The external worker holds no control-plane credential: the Broker is
      // its publication's producer and acknowledges the worker's sequences
      // out of band, so no ACK ever reaches this journal. stopDrained calls
      // retireSsh only after every stream's EOF is acknowledged, so requiring
      // a committed ACK here would refuse every external close. Removing the
      // retiresOnDrainProof check in retireSsh turns this red.
      //
      // 日本語
      // 外部ワーカーはコントロールプレーンの資格情報を持たない。Broker がその公開（publication）の
      // 生成者であり、ワーカーのシーケンスを帯域外（out of band）で ACK するため、ACK がこの
      // ジャーナルに届くことはない。stopDrained はすべてのストリームの EOF が ACK された後でしか
      // retireSsh を呼ばないので、ここで committed ACK を必須にすると外部からの close がすべて
      // 拒否されてしまう。retireSsh の retiresOnDrainProof チェックを外すとこのテストは失敗する。
      const tools = createManagedToolSet(workspace, 'session-b');
      const identity = { ...csiAckFixture.response.captureIdentity };
      const manifest = { ...csiAckFixture.request.acknowledgement.manifest };
      const sink = {
        identity,
        write: async () => {},
        finish: async () => {},
        setStarted: () => {},
        setProcessResult: () => {},
        finalize: async (): Promise<ToolResultEnvelope> => ({
          executionStatus: 'success',
          responseParts: [],
          capture: {
            captureStatus: 'complete',
            captureReason: null,
            manifest,
            deliveryStatus: 'pending',
            previewTruncated: false,
          },
        }),
      } as unknown as ManagedShellCaptureSink;
      const exec = new ManagedToolExecutor(
        async () => tools,
        {
          retiresOnDrainProof: true,
          prepare: async () => ({ identity, sink }),
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ledger },
      );
      const input = {
        command: 'sleep 0.2',
        description: 'captured foreground command',
      };
      const ref = reference('ssh-drain-proof', input);
      const capture = {
        ...csiAckFixture.capture,
        sessionId: ref.sessionId,
        turnId: ref.promptId,
      };
      const running = exec.executeV3({
        reference: ref,
        toolName: 'run_shell_command',
        input,
        capture,
      });
      const pgid = await recordedGroup();
      strayGroups.add(pgid);
      expect((await running).state).toBe('settled');
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).resolves.toBeUndefined();
      expect(processGroupLiveness(pgid)).toBe('gone');
      strayGroups.delete(pgid);
    });

    // 【補足】SSH フォアグラウンド Shell の停止証拠が得られない 3 パターン
    // （stopGroup が 'denied' を返す / 例外を投げる / ledger が整合性エラー状態）のいずれでも、
    // 結果が unknown になり、acknowledge も retireSsh も拒否されることを検証。
    // `as const` は配列要素をリテラル型（'denied' | 'throw' | 'integrity'）として扱わせる TS 構文。
    it.each(['denied', 'throw', 'integrity'] as const)(
      'keeps SSH Shell outcome unknown when its group proof fails: %s',
      async (failure) => {
        const tools = createManagedToolSet(workspace, 'session-b');
        const exec = new ManagedToolExecutor(
          async () => tools,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { ledger, sshForegroundOnly: true },
        );
        const stop = vi.spyOn(ledger, 'stopGroup');
        if (failure === 'throw')
          stop.mockRejectedValue(new Error('group proof failed'));
        else stop.mockResolvedValue(failure === 'denied' ? 'denied' : 'gone');
        const integrity =
          failure === 'integrity'
            ? vi
                .spyOn(ledger, 'hasIntegrityFailure', 'get')
                .mockReturnValue(true)
            : undefined;
        const input = {
          command: 'true',
          description: 'uncertain foreground cleanup',
        };
        const ref = reference('unproven-ssh', input);
        try {
          await expect(
            exec.execute(ref, 'run_shell_command', input),
          ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
          expect(exec.status(ref)).toMatchObject({ state: 'unknown' });
          expect(() => exec.acknowledge(ref)).toThrow('has not settled');
          await expect(
            exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
          ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
        } finally {
          stop.mockRestore();
          integrity?.mockRestore();
          await exec.close();
        }
      },
    );

    // 【補足】一度 ledger 書き込み（addGroup）に失敗したら、その後モックを戻して acknowledge しても
    // retireSsh は 'ledger integrity' エラーで拒否される（失敗を後から「きれいな証明」にすり替えない）。
    it('never turns a failed Shell ledger write into a later clean proof', async () => {
      const exec = executor();
      const write = vi.spyOn(ledger, 'addGroup').mockImplementation(() => {
        throw new Error('ledger write failed');
      });
      const input = {
        command: 'sleep 0.2',
        description: 'fail ledger registration',
      };
      const ref = reference('bad-ledger', input);
      await exec.execute(ref, 'run_shell_command', input);
      write.mockRestore();
      exec.acknowledge(ref);
      await expect(
        exec.retireSsh('550e8400-e29b-41d4-a716-446655440000'),
      ).rejects.toThrow('ledger integrity');
      await exec.close();
    });

    it('close() leaves an unproven survivor named in the ledger on disk', async () => {
      // A group that could not be proven stopped keeps the ledger truth for
      // the host's sweeps; close() itself still completes.
      // 停止を証明できなかったグループは、ホスト側の掃除のために ledger 上の事実として残す。
      // それでも close() 自体は完了する。
      // 【補足】complete()（ledger ファイルの削除）が呼ばれず、ファイルが残ることを確認している。
      const survivor = { pgid: 42424242, callId: 'c-x', startedAt: 1 };
      const complete = vi.fn(() => true);
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: ledger.waitForGroupExit.bind(ledger),
        killOutstanding: vi.fn(async () => [survivor]),
        complete,
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
      });
      await expect(exec.close()).resolves.toBeUndefined();
      expect(complete).not.toHaveBeenCalled();
      expect(existsSync(ledgerFile)).toBe(true);
    });

    it('close() contains a failing ledger sweep instead of rejecting', async () => {
      // A bookkeeping filesystem failure at close keeps the ledger and never
      // turns into a shutdown rejection.
      // close 時の記録用ファイルシステム障害では ledger を残し、シャットダウンの reject には決してしない。
      const doubled = {
        addGroup: ledger.addGroup.bind(ledger),
        outstandingGroups: ledger.outstandingGroups.bind(ledger),
        waitForGroupExit: ledger.waitForGroupExit.bind(ledger),
        killOutstanding: vi.fn(async () => {
          throw new Error('ledger directory vanished');
        }),
        complete: ledger.complete.bind(ledger),
        prune: ledger.prune.bind(ledger),
        watch: ledger.watch.bind(ledger),
      } as unknown as ManagedRuntimeLedger;
      const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-b', {
        ledger: doubled,
      });
      await expect(exec.close()).resolves.toBeUndefined();
      expect(existsSync(ledgerFile)).toBe(true);
    });

    // 【補足】実行中の Shell があっても close() がそのグループを kill し、全停止が証明できたら
    // ledger ファイルを削除することを検証。`void running.catch(...)` は未処理 reject の警告を防ぐ定石。
    it('close() kills what is still running and removes a proven ledger', async () => {
      const exec = executor();
      const input = {
        command: LONG_RUN,
        description: 'long-running foreground process',
      };
      const running = exec.execute(
        reference('call-4', input),
        'run_shell_command',
        input,
      );
      void running.catch(() => undefined);
      const pgid = await recordedGroup();
      strayGroups.add(pgid);

      await exec.close();
      expect(processGroupLiveness(pgid)).toBe('gone');
      expect(existsSync(ledgerFile)).toBe(false);
      strayGroups.delete(pgid);
    });

    // 【補足】プロセスを起動しない write_file は ledger に何も記録せず、停止証拠なしで settle する。
    it('leaves a Write outside the ledger and settles without evidence', async () => {
      const exec = executor();
      const input = {
        file_path: path.join(workspace, 'a.txt'),
        content: 'hello',
      };
      const result = await exec.execute(
        reference('call-5', input),
        'write_file',
        input,
      );
      expect(result.executionStatus).toBe('success');
      expect(ledger.outstandingGroups()).toEqual([]);
      await exec.close();
      expect(existsSync(ledgerFile)).toBe(false);
    });

    it('settles a cancel without evidence when no ledger is present', async () => {
      // A worker never given a ledger keeps the M5a behavior: the cancel is
      // the invocation's word, with no group bookkeeping anywhere.
      // ledger を与えられていないワーカーは M5a の挙動を保つ: キャンセルは呼び出し自身の申告で
      // 決まり、グループの記録はどこにも行わない。
      // 【補足】SIGTERM を無視する子プロセスがリーダー終了後も生き残る（= 証拠なしで cancelled になる）
      // ことを示し、その子はテスト内で手動で SIGKILL して後始末する。
      const bare = ManagedToolExecutor.forWorkspace(workspace, 'session-b');
      const input = {
        command: `"${process.execPath}" -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},100)' & echo $!; wait`,
        description: 'group with a SIGTERM-ignoring member',
      };
      const ref = reference('call-6', input);
      const running = bare.execute(ref, 'run_shell_command', input);
      const deadline = Date.now() + 5_000;
      while (bare.status(ref)?.state !== 'executing') {
        if (Date.now() > deadline) throw new Error('call never started');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      bare.cancel(ref);
      const result = await running;
      expect(result.executionStatus).toBe('cancelled');
      // The member it printed kept running past the leader's exit: the M5a
      // witness, cleaned up here by bare hands.
      // 出力された pid のメンバーはリーダー終了後も動き続けた（M5a 挙動の証人）。ここで手作業で片付ける。
      const printed = JSON.stringify(result.responseParts);
      const member = Number(/\b(\d{2,6})\b/u.exec(printed)?.[1]);
      if (Number.isSafeInteger(member) && member > 1) {
        try {
          process.kill(member, 'SIGKILL');
        } catch {
          // gone already
          // 既に消えている
        }
      }
      // Fallback: the runaway member advertises its -e body in ps.
      // 予備策: 暴走したメンバーは ps 上に -e の本文を表示しているので、それで探して kill する。
      for (const row of queryProcessTable().values()) {
        if (row.args.includes('setInterval(()=>{},100)')) {
          try {
            process.kill(row.pid, 'SIGKILL');
          } catch {
            // gone already
            // 既に消えている
          }
        }
      }
      await bare.close();
    });
  },
);
import { MANAGED_WORKSPACE_CONTEXT_FILE_CHARS } from './managed-runtime-provider-protocol.js';

/** A FIFO is the only non-regular file that blocks a read instead of failing. （FIFO は、読み取りが失敗せずにブロックしてしまう唯一の非通常ファイル） */
// 【補足】mkfifo コマンドが使える環境かどうかを即時実行関数（IIFE）で一度だけ判定する。
// FIFO を使うテストはこのフラグで条件付き実行される。
const hasMkfifo = (() => {
  try {
    execFileSync('mkfifo', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// 【補足】外から resolve できる Promise（Deferred パターン）を作るヘルパー。
// `let resolve!:` の `!` は「代入前に使わないと保証する」明確な代入アサーション（TS 構文）。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

// 【補足】マイクロタスクキューを 10 回分回して、保留中の Promise の then 連鎖を進めるヘルパー。
async function flush() {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

// 【補足】以降の describe で共有するフィクスチャ: 入力・参照（reference）・
// v3 のキャプチャ識別子（capture）・退役 ID（UUID 形式でないと sealAdmission が拒否する）。
const input = { command: 'fixture' };
const reference = {
  sessionId: 'runtime-session-a',
  promptId: 'turn-a',
  callId: 'call-a',
  argsDigest: managedToolDigest(input),
};
const capture = {
  tenantId: 'tenant-a',
  sessionId: 'session-a',
  turnId: 'turn-a',
  executionCallId: 'execution-a',
  bindingGeneration: '1',
  capturePolicy: 'complete_required' as const,
};
const retirementId = '550e8400-e29b-41d4-a716-446655440000';

afterEach(() => vi.restoreAllMocks());

// 【補足】ワーカー退役（retirement）時の「受付封鎖（admission seal）」の検証群。
// sealAdmission(retirementId) で新規呼び出しの受付を止め、getDrainObservation() が
// DRAINING 状態のワーク状況（QUIESCENT = 静止 / PENDING = 処理中 / BLOCKED = 退役を妨げる要因あり）
// と blockers（妨げの理由コード）を返す。退役を担う上位（コントロールプレーン）はこれを見て
// ワーカーを安全に止めてよいか判断する。
describe('Managed Tool worker admission seal', () => {
  // 【補足】executor の封鎖が同じ ManagedHookRuntime にも伝播し（sealAdmission が 1 回呼ばれる）、
  // 使用済みの Hook ライフサイクルは close() 後も 'hook_lifecycle_unqualified' として残ることを検証。
  it('seals the same Hook runtime and keeps its lifecycle blocker after close', async () => {
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    };
    const pin = {
      catalogId: 'hooks',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const hooks = new ManagedHookRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async () => '/fixture',
      {
        version: 1,
        catalogs: [
          {
            ...pin,
            tenantId: sessionKey.tenantId,
            workspaceId: sessionKey.workspaceId,
            hooks: [],
          },
        ],
      },
    );
    const executor = new ManagedToolExecutor(
      async () => undefined,
      undefined,
      undefined,
      hooks,
    );
    const catalog = {
      kind: 'hook-catalog',
      sessionKey,
      operationId: 'catalog',
      pin,
    };
    await hooks.control('runtime-session', catalog);
    const seal = vi.spyOn(hooks, 'sealAdmission');
    executor.sealAdmission(retirementId);
    expect(seal).toHaveBeenCalledOnce();
    expect(executor.getDrainObservation(retirementId)).toMatchObject({
      workState: 'BLOCKED',
      blockers: ['hook_lifecycle_unqualified'],
      pendingStarts: 0,
      pendingInvocations: 0,
    });
    await expect(
      hooks.control('runtime-session', { ...catalog, operationId: 'new' }),
    ).rejects.toThrow('managed_hook_closed');
    await executor.close();
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'hook_lifecycle_unqualified',
    );
  });

  // 【補足】退役 ID は小文字の正規 UUID のみ受け付け（大文字・空文字・任意文字列は Invalid）、
  // 同じ ID での再封鎖は冪等、別 ID なら Conflict。封鎖前の drain 観測も Conflict になる。
  // 何も使っていない executor の観測は QUIESCENT・blockers 空になる。
  it('pins a canonical retirement UUID and never reports durable completion', () => {
    const executor = new ManagedToolExecutor(async () => undefined);
    expect(() => executor.getDrainObservation(retirementId)).toThrow(
      ManagedToolConflictError,
    );
    for (const invalid of ['', retirementId.toUpperCase(), 'retirement-a'])
      expect(() => executor.sealAdmission(invalid)).toThrow(
        ManagedToolInvalidError,
      );
    expect(executor.isAdmissionOpen).toBe(true);
    executor.sealAdmission(retirementId);
    executor.sealAdmission(retirementId);
    expect(executor.isAdmissionOpen).toBe(false);
    expect(() =>
      executor.sealAdmission('550e8400-e29b-41d4-a716-446655440001'),
    ).toThrow(ManagedToolConflictError);
    expect(() =>
      executor.getDrainObservation('550e8400-e29b-41d4-a716-446655440001'),
    ).toThrow(ManagedToolConflictError);
    expect(executor.getDrainObservation(retirementId)).toEqual({
      state: 'DRAINING',
      workState: 'QUIESCENT',
      pendingStarts: 0,
      pendingInvocations: 0,
      blockers: [],
    });
  });

  // 【補足】呼び出しがツール解決（lookup）またはキャプチャ準備（capture）の途中で待たされている
  // （deferred の gate で止めている）間に封鎖された場合、再開後に ManagedToolUnavailableError で
  // 拒否され、ツールの build は一度も呼ばれないことを検証する。キャプチャ準備に入っていた場合は
  // 'capture_preparation_unqualified' が blocker として残る。
  it.each(['v2-lookup', 'v3-lookup', 'v3-capture'] as const)(
    'refuses a parked %s after seal with zero invocation starts',
    async (point) => {
      const entered = deferred();
      const gate = deferred();
      const build = vi.fn();
      const tools: ManagedToolSet = {
        sessionId: reference.sessionId,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'run_shell_command',
            {
              validateToolParams: () => null,
              build,
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      };
      const prepare = vi.fn(async () => {
        if (point === 'v3-capture') {
          entered.resolve();
          await gate.promise;
        }
        return { identity: {}, sink: {} } as Awaited<
          ReturnType<ManagedShellCapturePublisher['prepare']>
        >;
      });
      const executor = new ManagedToolExecutor(
        async () => {
          if (point !== 'v3-capture') {
            entered.resolve();
            await gate.promise;
          }
          return tools;
        },
        { prepare },
      );
      const request =
        point === 'v2-lookup'
          ? executor.execute(reference, 'run_shell_command', input)
          : executor.executeV3({
              reference,
              capture,
              toolName: 'run_shell_command',
              input,
            });
      const refused = request.catch((error: unknown) => error);
      await entered.promise;
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        point === 'v3-capture' ? 'BLOCKED' : 'PENDING',
      );
      gate.resolve();
      expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
      await flush();
      expect(build).not.toHaveBeenCalled();
      expect(executor.getDrainObservation(retirementId).pendingStarts).toBe(0);
      if (point === 'v3-capture')
        expect(executor.getDrainObservation(retirementId).blockers).toContain(
          'capture_preparation_unqualified',
        );
      expect(executor.statusV3(reference).state).toBe('unknown');
    },
  );

  // 【補足】封鎖前に始まった呼び出しは封鎖後も継続し、同じ reference での再送（replay）は
  // 同じ結果を返し、cancel も受け付ける。一方、新しい callId は拒否される。
  // ツール実行・リゾルバ呼び出しがそれぞれ 1 回だけであることも確認する（重複実行しない）。
  it('observes the actual original result, preserving replay and cancellation', async () => {
    const entered = deferred();
    const gate = deferred();
    const execute = vi.fn(async () => {
      entered.resolve();
      await gate.promise;
      return { llmContent: 'original bytes', returnDisplay: 'original bytes' };
    });
    const resolver = vi.fn(async () => ({
      sessionId: reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'read_file',
          { build: () => ({ execute }) } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    const executor = new ManagedToolExecutor(resolver);
    const request = executor.execute(reference, 'read_file', {});
    await entered.promise;
    executor.sealAdmission(retirementId);
    const replay = executor.execute(reference, 'read_file', {});
    expect(executor.cancel(reference)?.state).toBe('cancel_requested');
    expect(executor.getDrainObservation(retirementId).workState).toBe(
      'PENDING',
    );
    await expect(
      executor.execute({ ...reference, callId: 'fresh' }, 'read_file', {}),
    ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    gate.resolve();
    const result = await request;
    expect(await replay).toEqual(result);
    await flush();
    expect(result.responseParts).toEqual([
      { type: 'text', text: 'original bytes' },
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(executor.getDrainObservation(retirementId).workState).toBe(
      'QUIESCENT',
    );
  });

  // 【補足】実ファイルへの write_file / read_file 後に封鎖すると QUIESCENT になり、
  // 既存呼び出しの再送は成功する（記録済み結果の再生）が、新規の書き込みは拒否され
  // ファイル内容が変わらないことを検証。
  it('reads and writes real text before observing quiescence', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-seal-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const executor = ManagedToolExecutor.forWorkspace(
      directory,
      reference.sessionId,
    );
    try {
      const file_path = path.join(directory, 'actual.txt');
      expect(
        (
          await executor.execute(reference, 'write_file', {
            file_path,
            content: 'actual bytes\n',
          })
        ).executionStatus,
      ).toBe('success');
      const read = await executor.execute(
        { ...reference, callId: 'read' },
        'read_file',
        { file_path },
      );
      expect(read.executionStatus).toBe('success');
      expect(JSON.stringify(read.responseParts)).toContain('actual bytes');
      expect(await readFile(file_path, 'utf8')).toBe('actual bytes\n');
      await flush();
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'QUIESCENT',
      );
      expect(
        (
          await executor.execute(reference, 'write_file', {
            file_path,
            content: 'actual bytes\n',
          })
        ).executionStatus,
      ).toBe('success');
      await expect(
        executor.execute(
          { ...reference, callId: 'fresh-write' },
          'write_file',
          { file_path, content: 'bad' },
        ),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      expect(await readFile(file_path, 'utf8')).toBe('actual bytes\n');
    } finally {
      await executor.close();
      unregisterSessionModel(reference.sessionId);
      unregisterSessionProjectDir(reference.sessionId);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    'unknown',
    'partial',
    'uncommitted',
    'blocked',
    'committed',
  ] as const)(
    // 【補足】v3 キャプチャ付き Shell が完了していても、キャプチャ結果の状態
    // （finalize 失敗 = unknown / partial / 未コミット / blocked / committed）に応じた blocker
    // が残ることを検証。Shell は常に 'shell_lifecycle_unqualified' を残すので、どの場合も BLOCKED。
    'retains %s capture blockers despite a fulfilled invocation',
    async (outcome) => {
      const finalize = vi.fn(async () => {
        if (outcome === 'unknown') throw new Error('publication failed');
        return {
          executionStatus: 'success',
          responseParts: [],
          capture: {
            captureStatus: outcome === 'partial' ? 'partial' : 'complete',
            deliveryStatus: outcome === 'blocked' ? 'blocked' : 'pending',
            manifest: {
              resourceId: 'manifest-a',
              kind: 'managed-tool-result-manifest',
              schemaVersion: 1,
              byteLength: 1,
              digest: `sha256:${'a'.repeat(64)}`,
            },
            previewTruncated: false,
          },
        };
      });
      const tools: ManagedToolSet = {
        sessionId: reference.sessionId,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'run_shell_command',
            {
              validateToolParams: () => null,
              build: () => ({
                execute: async () => ({
                  llmContent: 'result',
                  returnDisplay: 'result',
                }),
              }),
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      };
      const executor = new ManagedToolExecutor(async () => tools, {
        prepare: async () =>
          ({ identity: {}, sink: { finalize } }) as unknown as Awaited<
            ReturnType<ManagedShellCapturePublisher['prepare']>
          >,
      });
      const request = {
        reference,
        capture,
        toolName: 'run_shell_command',
        input,
      };
      const original = await executor.executeV3(request);
      await flush();
      executor.sealAdmission(retirementId);
      expect(await executor.executeV3(request)).toEqual(original);
      if (outcome === 'committed') {
        expect(
          executor.acknowledgeV3(reference, {
            executionCallId: capture.executionCallId,
            manifest: original.result!.capture!.manifest,
            deliveryStatus: 'committed',
            historyRevision: 7,
          }).result?.capture?.deliveryStatus,
        ).toBe('committed');
      }
      const observed = executor.getDrainObservation(retirementId);
      expect(observed.workState).toBe('BLOCKED');
      expect(observed.blockers).toContain('shell_lifecycle_unqualified');
      if (outcome === 'unknown')
        expect(observed.blockers).toContain('execution_outcome_unknown');
      else if (outcome !== 'committed')
        expect(observed.blockers).toContain('capture_uncommitted');
      else expect(observed.blockers).not.toContain('capture_uncommitted');
      if (outcome === 'partial')
        expect(observed.blockers).toContain('capture_incomplete');
      await executor.close();
      expect(executor.getDrainObservation(retirementId).blockers).toContain(
        'shutdown_started',
      );
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'BLOCKED',
      );
    },
  );

  // 【補足】通常（v2）の Shell も完了後に 'shell_lifecycle_unqualified' を残し、close() 後は
  // 'shutdown_started' が加わる（blockers はソート済み配列で返る）。
  it('keeps completed ordinary Shell activity blocked after close', async () => {
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'run_shell_command',
          {
            validateToolParams: () => null,
            build: () => ({
              execute: async () => ({
                llmContent: 'shell result',
                returnDisplay: 'shell result',
              }),
            }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    await executor.execute(reference, 'run_shell_command', input);
    executor.sealAdmission(retirementId);
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'shell_lifecycle_unqualified',
    );
    await executor.close();
    expect(executor.getDrainObservation(retirementId).blockers).toEqual([
      'shell_lifecycle_unqualified',
      'shutdown_started',
    ]);
  });

  // 【補足】一度でもプロバイダー（LLM 呼び出し側）セッションを claim したら、unclaim 後も
  // 'provider_lifecycle_unqualified' が残り、封鎖後の新規 claim は Conflict になる。
  it('keeps a provider claim blocked after unclaim and refuses a fresh claim', () => {
    const executor = new ManagedToolExecutor(async () => undefined);
    executor.claimProviderSession('provider-a');
    executor.unclaimProviderSession('provider-a');
    executor.sealAdmission(retirementId);
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'provider_lifecycle_unqualified',
    );
    expect(() => executor.claimProviderSession('provider-b')).toThrow(
      ManagedToolConflictError,
    );
  });

  // 【補足】ManagedRuntimeFileHistory（ファイル変更履歴。巻き戻し用のスナップショットを持つ）が
  // 渡された場合の書き込み系ツールの扱いを検証: 書き込みの前にスナップショットを 1 件記録し、
  // 履歴上のダイジェストが書き込み後の内容と一致する。同じ reference の再試行は記録済み結果を
  // 返し（ツールは 1 回しか実行されない）、履歴外でファイルが変更された後の新規呼び出しは
  // error になってファイルを上書きしない。
  it('uses the composer history for mutation, retains retry results and refuses external changes', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-composer-history-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const file = path.join(directory, 'note.txt');
    await writeFile(file, 'before');
    const history = new ManagedRuntimeFileHistory(
      reference.sessionId,
      directory,
      null,
    );
    await history.ready();
    await history.prepare(reference.promptId, ['note.txt']);
    const invoke = vi.fn(async () => {
      await writeFile(file, 'after');
      return { llmContent: 'written', returnDisplay: 'written' };
    });
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory,
      fileHistory: history,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'write_file',
          {
            build: () => ({ execute: invoke }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    try {
      const result = await executor.execute(reference, 'write_file', {
        file_path: file,
      });
      expect(result.executionStatus).toBe('success');
      expect(await readFile(file, 'utf8')).toBe('after');
      expect(history.state().snapshots).toHaveLength(1);
      expect(history.state().files['note.txt']?.digest).toBe(
        `sha256:${createHash('sha256').update('after').digest('hex')}`,
      );
      expect(
        await executor.execute(reference, 'write_file', { file_path: file }),
      ).toEqual(result);
      expect(invoke).toHaveBeenCalledTimes(1);
      await writeFile(file, 'outside change');
      const refused = await executor.execute(
        { ...reference, callId: 'later-call' },
        'write_file',
        { file_path: file },
      );
      expect(refused.executionStatus).toBe('error');
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(await readFile(file, 'utf8')).toBe('outside change');
    } finally {
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】retainedFileHistory（保持型の履歴ストレージ）がある場合、ファイルパスの閉じ込め
  // （'../escaped.txt' のような Session ディレクトリ外への脱出を拒否）を、realpath / lstat /
  // readlink といった実ファイルシステムの観測なしに字句的に行うことを検証。
  // syncBuiltinESMExports() は fs.promises へのスパイを ESM の名前付き export にも反映させるための呼び出し。
  it('confines retained file inputs without observing ambient pathnames', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-retained-path-'),
    );
    const invoke = vi.fn(async () => ({
      llmContent: 'owned read',
      returnDisplay: 'owned read',
    }));
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory,
      workspaceRoot: path.dirname(directory),
      retainedFileHistory: {} as NonNullable<
        ManagedToolSet['retainedFileHistory']
      >,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'read_file',
          {
            build: () => ({ execute: invoke }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    const metadata = [
      vi.spyOn(fs.promises, 'realpath'),
      vi.spyOn(fs.promises, 'lstat'),
      vi.spyOn(fs.promises, 'readlink'),
    ];
    syncBuiltinESMExports();
    try {
      expect(
        (
          await executor.execute(reference, 'read_file', {
            file_path: 'note.txt',
          })
        ).executionStatus,
      ).toBe('success');
      expect(
        (
          await executor.execute(
            { ...reference, callId: 'escaped-read' },
            'read_file',
            { file_path: '../escaped.txt' },
          )
        ).executionStatus,
      ).toBe('error');
      expect(invoke).toHaveBeenCalledTimes(1);
      for (const observation of metadata)
        expect(observation).not.toHaveBeenCalled();
    } finally {
      await executor.close();
      for (const observation of metadata) observation.mockRestore();
      syncBuiltinESMExports();
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】retainedFileHistory があるのに、組み立て済みの fileHistory が無い（missing）か
  // 別所有者のもの（foreign）だった場合、書き込みツールを実行する前に error にすることを検証。
  it.each(['missing', 'foreign'] as const)(
    'refuses a %s retained composer history before mutation',
    async (fault) => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'qwen-composer-history-refusal-'),
      );
      const invoke = vi.fn();
      const executor = new ManagedToolExecutor(async () => ({
        sessionId: reference.sessionId,
        directory,
        retainedFileHistory: {} as NonNullable<
          ManagedToolSet['retainedFileHistory']
        >,
        fileHistory:
          fault === 'foreign'
            ? new ManagedRuntimeFileHistory('foreign-owner', directory, null)
            : undefined,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'write_file',
            {
              build: () => ({ execute: invoke }),
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      }));
      try {
        expect(
          (
            await executor.execute(reference, 'write_file', {
              file_path: path.join(directory, 'note.txt'),
            })
          ).executionStatus,
        ).toBe('error');
        expect(invoke).not.toHaveBeenCalled();
        expect(existsSync(path.join(directory, 'note.txt'))).toBe(false);
      } finally {
        await executor.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  // 【補足】controlFileHistory（ファイル履歴の bind / snapshot / prepare / rewind 制御）について、
  // 封鎖・Session 受付終了・close 後でも、bind 済み所有者の snapshot 照会は元の結果を返し
  // （リゾルバは再度呼ばない）、別所有者は Conflict、新たな prepare は Unavailable になることを検証。
  it('keeps original history snapshots without resolving a new Workspace', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-history-seal-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const resolver = vi.fn(async () => ({
      sessionId: reference.sessionId,
      directory,
      admitsDirectory: () => true,
      tools: new Map(),
    }));
    const executor = new ManagedToolExecutor(resolver);
    try {
      const original = await executor.controlFileHistory(
        'owner-a',
        reference.sessionId,
        { kind: 'raw-file-history', action: 'bind', state: null },
      );
      executor.sealAdmission(retirementId);
      executor.closeSessionAdmission(reference.sessionId);
      expect(
        await executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).toEqual(original);
      expect(resolver).toHaveBeenCalledTimes(1);
      await expect(
        executor.controlFileHistory('wrong-owner', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).rejects.toBeInstanceOf(ManagedToolConflictError);
      await expect(
        executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'prepare',
          promptId: 'turn-a',
          paths: [],
        }),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      await executor.close();
      expect(
        await executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).toEqual(original);
      expect(executor.getDrainObservation(retirementId).blockers).toContain(
        'shutdown_started',
      );
    } finally {
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】retainedFileHistory だけがあり組み立て済み履歴が無い状態での bind は Conflict で拒否し、
  // バックアップ作成（createBackup）にも進まないことを検証。
  it('refuses retained history binding without the original composed history', async () => {
    const createBackup = vi.fn();
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory: '/unadmitted-retained-workspace',
      admitsDirectory: () => true,
      tools: new Map(),
      retainedFileHistory: {
        withWorkingFile: vi.fn(),
        withBackupFile: vi.fn(),
        createBackup,
      },
    }));
    try {
      await expect(
        executor.controlFileHistory(reference.sessionId, reference.sessionId, {
          kind: 'raw-file-history',
          action: 'bind',
          state: null,
        }),
      ).rejects.toBeInstanceOf(ManagedToolConflictError);
      expect(createBackup).not.toHaveBeenCalled();
    } finally {
      await executor.close();
    }
  });

  // 【補足】履歴の execute 待ち（キュー待ち）中に封鎖された書き込み呼び出しは、実際の開始直前で
  // 'not_started' として settle し、ツールは実行されない。その後 QUIESCENT になることを検証。
  it('refuses a queued original file invocation at its actual start boundary', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-queued-seal-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const entered = deferred();
    const gate = deferred();
    const execute = vi.fn(async () => ({
      llmContent: 'unexpected',
      returnDisplay: 'unexpected',
    }));
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      directory,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'write_file',
          { build: () => ({ execute }) } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    try {
      await executor.controlFileHistory('owner-a', reference.sessionId, {
        kind: 'raw-file-history',
        action: 'bind',
        state: null,
      });
      vi.spyOn(
        ManagedRuntimeFileHistory.prototype,
        'execute',
      ).mockImplementation(async (_file, action) => {
        entered.resolve();
        await gate.promise;
        return action();
      });
      const request = executor.execute(reference, 'write_file', {
        file_path: path.join(directory, 'output.txt'),
      });
      await entered.promise;
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'PENDING',
      );
      gate.resolve();
      expect((await request).executionStatus).toBe('not_started');
      expect(execute).not.toHaveBeenCalled();
      expect(executor.status(reference)?.state).toBe('settled');
      await flush();
      expect(executor.getDrainObservation(retirementId).workState).toBe(
        'QUIESCENT',
      );
    } finally {
      gate.resolve();
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】履歴の prepare / rewind がファイルを一部変更した後で失敗した（または一部ファイルの
  // 巻き戻しに失敗した）場合、要求が終わった後も 'history_control_outcome_unknown' を blocker
  // として保持し続け、close 後も消えないことを検証（部分的な副作用を「無かったこと」にしない）。
  it.each(['prepare-throws', 'rewind-throws', 'rewind-failed-files'] as const)(
    'retains %s history uncertainty after its pending request ends',
    async (failure) => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'qwen-worker-history-failure-'),
      );
      vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
        path.join(directory, 'global'),
      );
      const executor = new ManagedToolExecutor(async () => ({
        sessionId: reference.sessionId,
        directory,
        admitsDirectory: () => true,
        tools: new Map(),
      }));
      const marker = path.join(directory, 'partial-effect.txt');
      try {
        const original = await executor.controlFileHistory(
          'owner-a',
          reference.sessionId,
          { kind: 'raw-file-history', action: 'bind', state: null },
        );
        const mutate = async () => {
          await writeFile(marker, 'original mutation began');
          throw new Error('post-mutation history failure');
        };
        if (failure === 'prepare-throws')
          vi.spyOn(
            ManagedRuntimeFileHistory.prototype,
            'prepare',
          ).mockImplementation(mutate);
        else if (failure === 'rewind-throws')
          vi.spyOn(
            ManagedRuntimeFileHistory.prototype,
            'rewind',
          ).mockImplementation(mutate);
        else
          vi.spyOn(
            ManagedRuntimeFileHistory.prototype,
            'rewind',
          ).mockImplementation(async function (
            this: ManagedRuntimeFileHistory,
          ) {
            await writeFile(marker, 'original mutation began');
            return {
              state: this.state(),
              filesChanged: [],
              filesFailed: ['partial-effect.txt'],
              conflict: false,
            };
          });
        const request = executor.controlFileHistory(
          'owner-a',
          reference.sessionId,
          failure === 'prepare-throws'
            ? {
                kind: 'raw-file-history',
                action: 'prepare',
                promptId: 'turn-a',
                paths: [],
              }
            : {
                kind: 'raw-file-history',
                action: 'rewind',
                promptId: 'turn-a',
              },
        );
        if (failure === 'rewind-failed-files')
          expect(await request).toMatchObject({
            filesFailed: ['partial-effect.txt'],
          });
        else
          await expect(request).rejects.toThrow(
            'post-mutation history failure',
          );
        expect(await readFile(marker, 'utf8')).toBe('original mutation began');
        await flush();
        executor.sealAdmission(retirementId);
        expect(executor.getDrainObservation(retirementId)).toMatchObject({
          workState: 'BLOCKED',
          pendingStarts: 0,
          blockers: ['history_control_outcome_unknown'],
        });
        expect(
          await executor.controlFileHistory('owner-a', reference.sessionId, {
            kind: 'raw-file-history',
            action: 'snapshot',
          }),
        ).toEqual(original);
        executor.closeSessionAdmission(reference.sessionId);
        await executor.close();
        expect(executor.getDrainObservation(retirementId).blockers).toContain(
          'history_control_outcome_unknown',
        );
      } finally {
        await executor.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

// 【補足】退役（seal）を伴わない通常のシャットダウン（close()）時の振る舞いの検証群。
describe('Managed Tool executor shutdown', () => {
  // 【補足】通常の close() 後は封鎖状態ではない（isAdmissionSealed = false）ため、退役時とは異なり
  // 履歴 snapshot の照会も Unavailable で拒否されることを検証。
  it('refuses an original file-history snapshot during ordinary shutdown', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-worker-history-close-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const resolver = vi.fn(async () => ({
      sessionId: reference.sessionId,
      directory,
      admitsDirectory: () => true,
      tools: new Map(),
    }));
    const executor = new ManagedToolExecutor(resolver);
    try {
      await executor.controlFileHistory('owner-a', reference.sessionId, {
        kind: 'raw-file-history',
        action: 'bind',
        state: null,
      });
      await executor.close();
      expect(executor.isAdmissionSealed).toBe(false);
      await expect(
        executor.controlFileHistory('owner-a', reference.sessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      expect(resolver).toHaveBeenCalledTimes(1);
    } finally {
      await executor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】ツール解決やキャプチャ準備の途中で close() された場合、close() はその待機中の処理が
  // 終わるまで完了せず（closed が false のまま）、再開した呼び出しは Unavailable で拒否され、
  // ツールの build は一度も呼ばれないことを検証。
  it.each(['v2-lookup', 'v3-lookup', 'v3-capture'] as const)(
    'waits for %s before returning, without starting a tool',
    async (point) => {
      const entered = deferred();
      const gate = deferred();
      const build = vi.fn(() => {
        throw new Error('No tool may start after shutdown.');
      });
      const tools: ManagedToolSet = {
        sessionId: reference.sessionId,
        admitsDirectory: () => true,
        tools: new Map([
          [
            'run_shell_command',
            {
              validateToolParams: () => null,
              build,
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      };
      const prepare = vi.fn(async () => {
        if (point === 'v3-capture') {
          entered.resolve();
          await gate.promise;
        }
        return { identity: {}, sink: {} } as Awaited<
          ReturnType<ManagedShellCapturePublisher['prepare']>
        >;
      });
      const executor = new ManagedToolExecutor(
        async () => {
          if (point !== 'v3-capture') {
            entered.resolve();
            await gate.promise;
          }
          return tools;
        },
        { prepare },
      );
      const request =
        point === 'v2-lookup'
          ? executor.execute(reference, 'run_shell_command', input)
          : executor.executeV3({
              reference,
              capture,
              toolName: 'run_shell_command',
              input,
            });
      const refused = request.catch((error: unknown) => error);
      await entered.promise;
      let closed = false;
      const closing = executor.close().then(() => {
        closed = true;
      });
      try {
        await flush();
        expect(closed).toBe(false);
        expect(build).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
      }
      expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
      await closing;
      expect(closed).toBe(true);
      expect(build).not.toHaveBeenCalled();
      expect(prepare).toHaveBeenCalledTimes(point === 'v3-capture' ? 1 : 0);
      expect(executor.statusV3(reference).state).toBe('unknown');
    },
  );

  // 【補足】MCP（Model Context Protocol）ツール呼び出し managed_mcp_call でも、シャットダウン中に
  // 再開した呼び出しは ManagedMcpRuntime.invokeTool に到達せず、ジャーナルにも残らない（status が null）。
  it('does not create a new MCP invocation after its lookup resumes during shutdown', async () => {
    const entered = deferred();
    const gate = deferred();
    const mcp = new ManagedMcpRuntime(
      {
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        workspaceGeneration: '1',
      },
      async () => '/fixture',
      { version: 1, servers: [] },
    );
    const invoke = vi.spyOn(mcp, 'invokeTool');
    const executor = new ManagedToolExecutor(
      async () => {
        entered.resolve();
        await gate.promise;
        return {
          sessionId: reference.sessionId,
          admitsDirectory: () => true,
          tools: new Map(),
        };
      },
      undefined,
      mcp,
    );
    const request = executor.execute(reference, 'managed_mcp_call', {});
    const refused = request.catch((error: unknown) => error);
    await entered.promise;
    let closed = false;
    const closing = executor.close().then(() => {
      closed = true;
    });
    try {
      await flush();
      expect(closed).toBe(false);
    } finally {
      gate.resolve();
    }
    expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
    await closing;
    expect(invoke).not.toHaveBeenCalled();
    expect(executor.status(reference)).toBeNull();
  });

  // 【補足】ファイル履歴の bind 要求でも同様に、close() は解決待ちを待ち、再開後は Unavailable で
  // 拒否して ManagedRuntimeFileHistory.ready()（履歴の初期化）を呼ばないことを検証。
  it('waits for an admitted file-history lookup and does not initialize a history after shutdown', async () => {
    const entered = deferred();
    const gate = deferred();
    const ready = vi.spyOn(ManagedRuntimeFileHistory.prototype, 'ready');
    const executor = new ManagedToolExecutor(async () => {
      entered.resolve();
      await gate.promise;
      return {
        sessionId: reference.sessionId,
        directory: '/fixture',
        admitsDirectory: () => true,
        tools: new Map(),
      };
    });
    const request = executor.controlFileHistory(
      'session-a',
      reference.sessionId,
      { kind: 'raw-file-history', action: 'bind', state: null },
    );
    const refused = request.catch((error: unknown) => error);
    await entered.promise;
    let closed = false;
    const closing = executor.close().then(() => {
      closed = true;
    });
    try {
      await flush();
      expect(closed).toBe(false);
    } finally {
      gate.resolve();
    }
    expect(await refused).toBeInstanceOf(ManagedToolUnavailableError);
    await closing;
    expect(ready).not.toHaveBeenCalled();
  });

  // 【補足】実行中のツールがある状態で close() すると、そのツールに渡した AbortSignal が中断され、
  // close() はツールが実際に終わる（終端状態を観測する）まで待つ。その間の新規呼び出しは拒否され、
  // 元の呼び出しは最終的に settled となり、結果も保持されることを検証。
  it('aborts an original execution and waits for its terminal observation', async () => {
    const entered = deferred();
    const gate = deferred();
    let signal: AbortSignal | undefined;
    const tool = {
      build: () => ({
        execute: async (abort: AbortSignal) => {
          signal = abort;
          entered.resolve();
          await gate.promise;
          return {
            llmContent: 'original result',
            returnDisplay: 'original result',
          };
        },
      }),
    } as unknown as AnyDeclarativeTool;
    const executor = new ManagedToolExecutor(async () => ({
      sessionId: reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([['read_file', tool]]),
    }));
    const request = executor.execute(reference, 'read_file', {});
    await entered.promise;
    let closed = false;
    const closing = executor.close().then(() => {
      closed = true;
    });
    try {
      await flush();
      expect(signal?.aborted).toBe(true);
      expect(closed).toBe(false);
      expect(executor.status(reference)?.state).toBe('executing');
      await expect(
        executor.execute({ ...reference, callId: 'new-call' }, 'read_file', {}),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      gate.resolve();
    }
    await request;
    await closing;
    expect(executor.status(reference)?.state).toBe('settled');
    expect(executor.status(reference)?.result?.responseParts).toEqual([
      { type: 'text', text: 'original result' },
    ]);
  });
});

// 【補足】CSI ワーカーの同期 ACK 契約（contract）のフィクスチャ JSON を読み込む。
// Java 側（Broker）と共有される契約テスト用データで、boot（起動情報）・期待 Pod 識別子・
// ACK 要求/応答・キャプチャ識別子を含む。import.meta.url は ESM で「このファイル自身の URL」を表す
// （CommonJS の __dirname に相当）。上の physical stop のテストからも参照される
// （const は巻き上げられないが、テスト関数の実行時には初期化済みなので問題ない）。
const csiAckFixture = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-worker-ack-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  boot: ManagedCsiBoot;
  expectedPod: ManagedCsiPodIdentity;
  input: Record<string, unknown>;
  request: ManagedCsiAckRequest;
  response: ManagedCsiAckResponse;
  capture: LocalShellCaptureRequest['capture'];
};

// 【補足】CSI ワーカー向けの executor を組み立て、フィクスチャの入力で v3 Shell を 1 回実行する
// ヘルパー。outcome でキャプチャ finalize の結果（complete / partial / blocked / unknown /
// manifest 欠落 / not_started）を切り替える。beforeExecute を渡すと実行完了を待たずに返すので、
// 呼び出し側が実行途中の状態を検証できる。accept / retiresOnDrainProof はキャプチャ公開側の
// 振る舞いの差し替え用。
async function originalCsiExecutor(
  fixture = structuredClone(csiAckFixture),
  outcome:
    | 'complete'
    | 'partial'
    | 'blocked'
    | 'unknown'
    | 'missing_manifest'
    | 'not_started' = 'complete',
  beforeExecute?: () => Promise<void>,
  accept?: ManagedShellCapturePublisher['accept'],
  retiresOnDrainProof = false,
) {
  const identity = { ...fixture.response.captureIdentity };
  const manifest = { ...fixture.request.acknowledgement.manifest };
  const finalize = vi.fn(async (): Promise<ToolResultEnvelope> => {
    if (outcome === 'unknown') throw new Error('capture failed');
    return {
      executionStatus: outcome === 'not_started' ? 'not_started' : 'success',
      responseParts: [],
      capture: {
        captureStatus: outcome === 'partial' ? 'partial' : 'complete',
        captureReason: outcome === 'partial' ? 'storage_failed' : null,
        manifest: outcome === 'missing_manifest' ? null : manifest,
        deliveryStatus: outcome === 'blocked' ? 'blocked' : 'pending',
        previewTruncated: false,
      },
    };
  });
  const execute = vi.fn(async () => {
    await beforeExecute?.();
    return { llmContent: 'original result', returnDisplay: 'original result' };
  });
  const resolver = vi.fn(async () => ({
    sessionId: fixture.request.reference.sessionId,
    admitsDirectory: () => true,
    tools: new Map([
      [
        'run_shell_command',
        {
          validateToolParams: () => null,
          build: () => ({ execute }),
        } as unknown as AnyDeclarativeTool,
      ],
    ]),
  }));
  const sink = { identity, finalize } as unknown as ManagedShellCaptureSink;
  const prepare = vi.fn(async () => ({
    identity: { ...identity, captureId: 'unused-prepared-id' },
    sink,
  }));
  const executor = new ManagedToolExecutor(resolver, {
    prepare,
    hasInstalledPublication: true,
    ...(accept ? { accept } : {}),
    ...(retiresOnDrainProof ? { retiresOnDrainProof } : {}),
  });
  const resultPromise = executor.executeV3({
    reference: fixture.request.reference,
    capture: fixture.capture,
    toolName: 'run_shell_command',
    input: fixture.input,
  });
  if (!beforeExecute) await resultPromise;
  return {
    fixture,
    executor,
    identity,
    manifest,
    sink,
    resolver,
    prepare,
    execute,
    finalize,
    resultPromise,
  };
}

// 【補足】retiresOnDrainProof（ACK ではなく drain の証明で退役できるキャプチャ経路。外部ワーカー用）
// の drain 観測の扱いを検証する。
describe('a capture lane that retires on its own drain proof', () => {
  // 【補足】'capture_uncommitted' だけは外れるが、Shell / キャプチャ準備 / 公開のライフサイクル
  // blocker は残り続ける（BLOCKED のまま）ことを検証。
  it('drops the acknowledgement blocker but keeps every other lifecycle gate', async () => {
    const { executor, fixture } = await originalCsiExecutor(
      undefined,
      'complete',
      undefined,
      undefined,
      true,
    );
    executor.sealAdmission(fixture.request.retirementId);
    const observed = executor.getDrainObservation(fixture.request.retirementId);
    // The external worker holds no control-plane credential, so no ACK ever
    // reaches its journal: requiring one would refuse every close.
    // 外部ワーカーはコントロールプレーンの資格情報を持たないため、ACK がジャーナルに届くことはない。
    // ACK を必須にすると、すべての close が拒否されてしまう。
    expect(observed.blockers).not.toContain('capture_uncommitted');
    expect(observed.workState).toBe('BLOCKED');
    for (const blocker of [
      'shell_lifecycle_unqualified',
      'capture_preparation_unqualified',
      'publication_lifecycle_unqualified',
    ])
      expect(observed.blockers).toContain(blocker);
  });

  // 【補足】ただしキャプチャが partial（不完全）なら、どんな drain でも公開できないので
  // 'capture_incomplete' は残る。
  it('still refuses an incomplete capture, which no drain could publish', async () => {
    const { executor, fixture } = await originalCsiExecutor(
      undefined,
      'partial',
      undefined,
      undefined,
      true,
    );
    executor.sealAdmission(fixture.request.retirementId);
    const observed = executor.getDrainObservation(fixture.request.retirementId);
    expect(observed.blockers).toContain('capture_incomplete');
    expect(observed.blockers).not.toContain('capture_uncommitted');
    expect(observed.workState).toBe('BLOCKED');
  });
});

// 【補足】acknowledgeOriginalCsi()（退役時に CSI ワーカーが Broker からの ACK 要求を同期的に
// 確認し、キャプチャ結果の配信状態を committed にする処理）の検証群。要求の形式・身元・
// manifest の一致検査、冪等性、拒否時に状態を変えないことなどを確認する。
describe('original CSI worker synchronous ACK confirmation', () => {
  // 【補足】ACK 確認の応答がフィクスチャの期待値と一致し、captureId は実際の sink の識別子を使う
  // （prepare が返した未使用 ID ではない）こと。確認後は deliveryStatus が committed になり、
  // 'capture_uncommitted' だけが外れ、他の blocker は残る。再確認は同じ結果（冪等）で、新たな
  // ツール実行は起こらず、応答 JSON にブートトークンが漏れないことも確認する。
  it('confirms the actual sink identity, preserves lifecycle blockers and never starts new work', async () => {
    const original = await originalCsiExecutor();
    const { executor, fixture } = original;
    const boot = parseManagedCsiBoot(fixture.boot);
    executor.sealAdmission(fixture.request.retirementId);
    const before = executor.getDrainObservation(fixture.request.retirementId);
    const confirmed = executor.acknowledgeOriginalCsi(
      fixture.request,
      boot,
      fixture.expectedPod,
    );
    expect(confirmed.response).toEqual(fixture.response);
    expect(JSON.parse(confirmed.json)).toEqual(confirmed.response);
    expect(confirmed.response.captureIdentity.captureId).toBe(
      original.sink.identity.captureId,
    );
    expect(confirmed.response.captureIdentity.sessionId).not.toBe(
      fixture.request.reference.sessionId,
    );
    expect(confirmed.response.captureIdentity.turnId).not.toBe(
      fixture.request.reference.promptId,
    );
    expect(
      executor.statusV3(fixture.request.reference).result?.capture
        ?.deliveryStatus,
    ).toBe('committed');
    expect(
      executor.acknowledgeOriginalCsi(
        fixture.request,
        boot,
        fixture.expectedPod,
      ),
    ).toEqual(confirmed);
    const after = executor.getDrainObservation(fixture.request.retirementId);
    expect(before.blockers).toContain('capture_uncommitted');
    expect(after.blockers).not.toContain('capture_uncommitted');
    expect(after.workState).toBe('BLOCKED');
    for (const blocker of [
      'shell_lifecycle_unqualified',
      'capture_preparation_unqualified',
      'publication_lifecycle_unqualified',
    ])
      expect(after.blockers).toContain(blocker);
    expect(original.resolver).toHaveBeenCalledTimes(1);
    expect(original.prepare).toHaveBeenCalledTimes(1);
    expect(original.execute).toHaveBeenCalledTimes(1);
    expect(original.finalize).toHaveBeenCalledTimes(1);
    expect(confirmed.json).not.toContain(boot.context.token);
  });

  // 【補足】ACK 要求の manifest がプロパティ順だけ異なる（意味的に同一）場合も受け付け、
  // acknowledgeV3 には要求側ではなく元の manifest オブジェクト（元のキー順）を渡すことを検証。
  // JSON のキー順は応答バイト列のダイジェストに影響するため、元の順序を保つ必要がある。
  it('accepts semantically equal reordered first ACK and preserves the original manifest order', async () => {
    const { executor, fixture, manifest } = await originalCsiExecutor();
    const reorderedManifest = Object.fromEntries(
      Object.entries(manifest).reverse(),
    );
    const request = parseManagedCsiAckRequest(
      {
        ...fixture.request,
        acknowledgement: {
          ...fixture.request.acknowledgement,
          manifest: reorderedManifest,
        },
      },
      fixture.boot,
      fixture.expectedPod,
    );
    executor.sealAdmission(request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(
      executor.acknowledgeOriginalCsi(
        request,
        fixture.boot,
        fixture.expectedPod,
      ).response,
    ).toEqual(fixture.response);
    expect(setter.mock.calls[0][1].manifest).toBe(manifest);
    expect(Object.keys(manifest)).toEqual(
      Object.keys(fixture.request.acknowledgement.manifest),
    );
  });

  // 【補足】既に通常の acknowledgeV3 で ACK 済みなら、CSI の ACK 確認は保存済みの受領情報を
  // そのまま再生し（acknowledgeV3 を再度呼ばず、受領オブジェクトのキー順も書き換えない）、
  // historyRevision が食い違う要求は拒否することを検証。
  it('replays an earlier ordinary ACK using its unchanged stored object and property order', async () => {
    const { executor, fixture, manifest } = await originalCsiExecutor();
    const receipt = {
      historyRevision: 7,
      deliveryStatus: 'committed' as const,
      manifest,
      executionCallId: fixture.capture.executionCallId,
    };
    executor.acknowledgeV3(fixture.request.reference, receipt);
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ).response,
    ).toEqual(fixture.response);
    expect(setter).not.toHaveBeenCalled();
    expect(Object.keys(receipt)).toEqual([
      'historyRevision',
      'deliveryStatus',
      'manifest',
      'executionCallId',
    ]);
    expect(() =>
      executor.acknowledgeOriginalCsi(
        {
          ...fixture.request,
          acknowledgement: {
            ...fixture.request.acknowledgement,
            historyRevision: 8,
          },
        },
        fixture.boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
  });

  // 【補足】キャプチャ公開側の accept（自動受領）で既に committed になっている場合、
  // 意味的に同一な ACK 要求は確認成功とし、acknowledgeV3 を呼ばず、受領・元 manifest のキー順も
  // 書き換えないことを検証。自動受領済みの呼び出しへの手動 acknowledgeV3 は Conflict になる。
  it('confirms a semantically identical automatic accept receipt without rewriting its manifest order', async () => {
    const receipt = {
      ...csiAckFixture.request.acknowledgement,
      outcomeRef: {
        resourceId: 'outcome-a',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 512,
        digest: 'c'.repeat(64),
      },
      manifest: Object.fromEntries(
        Object.entries(
          csiAckFixture.request.acknowledgement.manifest,
        ).reverse(),
      ) as ManagedCsiAckRequest['acknowledgement']['manifest'],
    };
    const accept = vi.fn(async () => receipt);
    const { executor, fixture, manifest } = await originalCsiExecutor(
      undefined,
      'complete',
      undefined,
      accept,
    );
    expect(
      executor.statusV3(fixture.request.reference).result?.capture
        ?.deliveryStatus,
    ).toBe('committed');
    expect(() =>
      executor.acknowledgeV3(fixture.request.reference, receipt),
    ).toThrow(ManagedToolConflictError);
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ).response,
    ).toEqual(fixture.response);
    expect(setter).not.toHaveBeenCalled();
    expect(Object.keys(receipt.manifest)).toEqual(
      Object.keys(fixture.request.acknowledgement.manifest).reverse(),
    );
    expect(Object.keys(manifest)).toEqual(
      Object.keys(fixture.request.acknowledgement.manifest),
    );
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each([
    'partial',
    'blocked',
    'unknown',
    'missing_manifest',
    'not_started',
    // 【補足】キャプチャ結果が complete 以外（partial / blocked / unknown / manifest 欠落 /
    // not_started）なら ACK 確認を拒否し、acknowledgeV3 を呼ばず状態も変えないことを検証。
  ] as const)('refuses original %s without writing an ACK', async (outcome) => {
    const { executor, fixture } = await originalCsiExecutor(undefined, outcome);
    executor.sealAdmission(fixture.request.retirementId);
    const before = executor.statusV3(fixture.request.reference);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(() =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
    expect(setter).not.toHaveBeenCalled();
    expect(executor.statusV3(fixture.request.reference)).toEqual(before);
  });

  it.each([
    'tenantId',
    'sessionId',
    'turnId',
    'executionCallId',
    'bindingGeneration',
    'callId',
    'invocationDigest',
    'captureId',
    'revision',
    // 【補足】実際の sink 側キャプチャ識別子の各フィールドが要求と食い違う（壊れている）場合、
    // ACK 確認を拒否し、配信状態は pending のまま変えないことを検証。
  ] as const)('refuses damaged actual capture identity %s', async (field) => {
    const { executor, fixture, identity } = await originalCsiExecutor();
    const damaged = identity as unknown as Record<string, unknown>;
    damaged[field] =
      field === 'revision'
        ? 2
        : field === 'bindingGeneration'
          ? '10'
          : field === 'invocationDigest'
            ? 'c'.repeat(64)
            : field === 'captureId'
              ? 'INVALID'
              : 'crossed-original';
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    expect(() =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
    expect(setter).not.toHaveBeenCalled();
    expect(
      executor.statusV3(fixture.request.reference).result?.capture
        ?.deliveryStatus,
    ).toBe('pending');
  });

  // 【補足】未封鎖・退役 ID 違い・reference や executionCallId の差し替え・再起動後の空の executor・
  // v2 で実行されたエントリのいずれも ACK 確認を拒否することを検証（「記録が無い」ことを
  // 「確認できた」と扱わない）。
  it('refuses an unsealed, missing, restarted or v2 entry without treating absence as confirmation', async () => {
    const { executor, fixture } = await originalCsiExecutor();
    const confirm = (worker: ManagedToolExecutor, request = fixture.request) =>
      worker.acknowledgeOriginalCsi(request, fixture.boot, fixture.expectedPod);
    expect(() => confirm(executor)).toThrow(ManagedCsiAckRequestError);
    executor.sealAdmission(fixture.request.retirementId);
    expect(() =>
      confirm(executor, {
        ...fixture.request,
        retirementId: '550e8400-e29b-41d4-a716-446655440001',
      }),
    ).toThrow(ManagedCsiAckRequestError);
    for (const field of ['sessionId', 'promptId', 'callId'] as const)
      expect(() =>
        confirm(executor, {
          ...fixture.request,
          reference: { ...fixture.request.reference, [field]: 'replacement' },
        }),
      ).toThrow(ManagedCsiAckRequestError);
    expect(() =>
      confirm(executor, {
        ...fixture.request,
        acknowledgement: {
          ...fixture.request.acknowledgement,
          executionCallId: 'replacement',
        },
      }),
    ).toThrow(ManagedCsiAckRequestError);
    const restarted = new ManagedToolExecutor(async () => undefined);
    restarted.sealAdmission(fixture.request.retirementId);
    expect(() => confirm(restarted)).toThrow(ManagedCsiAckRequestError);
    const v2 = new ManagedToolExecutor(async () => ({
      sessionId: fixture.request.reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'read_file',
          {
            build: () => ({
              execute: async () => ({ llmContent: 'v2', returnDisplay: 'v2' }),
            }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    await v2.execute(fixture.request.reference, 'read_file', {});
    v2.sealAdmission(fixture.request.retirementId);
    expect(() => confirm(v2)).toThrow(ManagedCsiAckRequestError);
  });

  // 【補足】実行中（executing）やキャンセル要求中（cancel_requested）のエントリへの ACK 確認は拒否し、
  // 実際に settled になった後は確認できる（応答 state が 'ACKNOWLEDGED'）ことを検証。
  it('refuses executing and cancel_requested original entries then allows their real settled result', async () => {
    const entered = deferred();
    const gate = deferred();
    const { executor, fixture, resultPromise } = await originalCsiExecutor(
      undefined,
      'complete',
      async () => {
        entered.resolve();
        await gate.promise;
      },
    );
    await entered.promise;
    executor.sealAdmission(fixture.request.retirementId);
    expect(executor.statusV3(fixture.request.reference).state).toBe(
      'executing',
    );
    const confirm = () =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        fixture.boot,
        fixture.expectedPod,
      );
    expect(confirm).toThrow(ManagedCsiAckRequestError);
    expect(executor.cancelV3(fixture.request.reference).state).toBe(
      'cancel_requested',
    );
    expect(confirm).toThrow(ManagedCsiAckRequestError);
    gate.resolve();
    await resultPromise;
    expect(executor.statusV3(fixture.request.reference).state).toBe('settled');
    expect(confirm().response.state).toBe('ACKNOWLEDGED');
  });

  // 【補足】要求自体は 16 KiB 以内でも、生成される応答が 16 KiB（ACK 応答の上限）を超える場合は、
  // 汎用の acknowledgeV3 を呼ぶ前に拒否し状態を変えないことを検証。
  // JSON エスケープで膨らむ文字（'"' や '\\'）と UTF-8 で 3 バイトになる '界' を使って
  // 応答サイズを意図的に増やしている。physicalKey はストレージ情報から長さ前置きで SHA-256 を
  // 計算し直し、boot の検証を通るようにしている。
  it('refuses a complete prospective response over 16 KiB before the generic ACK setter', async () => {
    const fixture = structuredClone(csiAckFixture);
    fixture.boot = {
      ...fixture.boot,
      context: { ...fixture.boot.context, mountRoot: '/' + '"'.repeat(2047) },
    };
    fixture.boot = {
      ...fixture.boot,
      storage: {
        ...fixture.boot.storage,
        clusterDomain: '界'.repeat(256),
        backendDomain: '界'.repeat(256),
        volumeHandle: '界'.repeat(512),
        pvcUid: '界'.repeat(128),
        pvUid: '界'.repeat(128),
      },
    };
    const hash = createHash('sha256');
    for (const field of [
      'qwen-csi-physical/1',
      fixture.boot.storage.backendDomain,
      fixture.boot.storage.driver,
      fixture.boot.storage.volumeHandle,
    ]) {
      const bytes = Buffer.from(field);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      hash.update(size).update(bytes);
    }
    fixture.boot = {
      ...fixture.boot,
      storage: { ...fixture.boot.storage, physicalKey: hash.digest('hex') },
    };
    const boot = parseManagedCsiBoot(fixture.boot);
    const longId = '\\'.repeat(512);
    fixture.request = {
      ...fixture.request,
      context: {
        ...fixture.request.context,
        mountRoot: boot.context.mountRoot,
      },
      storage: boot.storage,
      reference: {
        ...fixture.request.reference,
        sessionId: longId,
        promptId: longId,
        callId: longId,
      },
      acknowledgement: {
        ...fixture.request.acknowledgement,
        executionCallId: longId,
        manifest: {
          ...fixture.request.acknowledgement.manifest,
          resourceId: longId,
        },
      },
    };
    fixture.capture = {
      ...fixture.capture,
      sessionId: longId,
      turnId: longId,
      executionCallId: longId,
    };
    fixture.response = {
      ...fixture.request,
      state: 'ACKNOWLEDGED',
      captureIdentity: {
        ...fixture.response.captureIdentity,
        sessionId: longId,
        turnId: longId,
        executionCallId: longId,
        callId: longId,
      },
    };
    expect(
      Buffer.byteLength(JSON.stringify(fixture.request)),
    ).toBeLessThanOrEqual(16 * 1024);
    expect(Buffer.byteLength(JSON.stringify(fixture.response))).toBeGreaterThan(
      16 * 1024,
    );
    const { executor } = await originalCsiExecutor(fixture);
    executor.sealAdmission(fixture.request.retirementId);
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    const before = executor.statusV3(fixture.request.reference);
    expect(() =>
      executor.acknowledgeOriginalCsi(
        fixture.request,
        boot,
        fixture.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
    expect(setter).not.toHaveBeenCalled();
    expect(executor.statusV3(fixture.request.reference)).toEqual(before);
  });
});

// #15076: `todo_write` runs in the Worker as per-Session bookkeeping under
// the Worker's own runtime directory. `web_fetch` is admitted as well, since
// it ships on `main`; this block covers only the todo tool.
//
// 日本語
// #15076: `todo_write` は Worker 内で、Worker 自身のランタイムディレクトリ配下にある
// Session ごとの記録として動く。`web_fetch` も `main` に含まれているため受け入れ済みだが、
// このブロックが扱うのは todo ツールだけ。
// 【補足】Storage.setRuntimeBaseDir() でランタイムディレクトリを一時ディレクトリに向け、
// テスト後に undefined で元に戻している。
describe('todo_write in the Worker', () => {
  let workspace: string;
  let runtimeDir: string;

  function reference(callId: string, input: unknown): ManagedToolReference {
    return {
      sessionId: 'session-15076',
      promptId: 'prompt-15076',
      callId,
      argsDigest: managedToolDigest(input as Record<string, unknown>),
    };
  }

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'qwen-15076-'));
    runtimeDir = await mkdtemp(path.join(tmpdir(), 'qwen-15076-runtime-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(undefined);
    await rm(workspace, { recursive: true, force: true });
    await rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】hasTool() が todo_write と web_fetch の両方を受け入れ済みと答えることを検証。
  it('admits todo_write alongside the shipped web_fetch', () => {
    const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-15076');
    expect(exec.hasTool('todo_write')).toBe(true);
    // web_fetch ships on `main` independently of this profile.
    // web_fetch はこのプロファイルとは独立に `main` に含まれている。
    expect(exec.hasTool('web_fetch')).toBe(true);
  });

  // 【補足】同一 Session 内の複数回の todo_write でタスクリストが更新・保持され
  // （<runtimeDir>/todos/<sessionId>.json に保存される）、blockedBy が循環する依存は
  // 'cycle' を含むエラーで拒否されることを検証。
  it('keeps a task list across calls in one Session and refuses a cycle', async () => {
    const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-15076');
    const first = {
      todos: [
        { id: 'a', content: 'first', status: 'completed' as const },
        { id: 'b', content: 'second', status: 'in_progress' as const },
      ],
    };
    const created = await exec.execute(
      reference('todo-1', first),
      'todo_write',
      first,
    );
    expect(created.executionStatus).toBe('success');

    const second = {
      todos: [
        { id: 'a', content: 'first', status: 'completed' as const },
        { id: 'b', content: 'second', status: 'completed' as const },
      ],
    };
    const updated = await exec.execute(
      reference('todo-2', second),
      'todo_write',
      second,
    );
    expect(updated.executionStatus).toBe('success');

    const stored = JSON.parse(
      await readFile(
        path.join(runtimeDir, 'todos', 'session-15076.json'),
        'utf8',
      ),
    ) as { todos: Array<{ id: string; status: string }> };
    expect(stored.todos.map((todo) => [todo.id, todo.status])).toEqual([
      ['a', 'completed'],
      ['b', 'completed'],
    ]);

    const cycle = {
      todos: [
        { id: 'a', content: 'a', status: 'pending' as const, blockedBy: ['b'] },
        { id: 'b', content: 'b', status: 'pending' as const, blockedBy: ['a'] },
      ],
    };
    const refused = await exec.execute(
      reference('todo-3', cycle),
      'todo_write',
      cycle,
    );
    expect(refused.executionStatus).toBe('error');
    expect(refused.error?.message).toContain('cycle');
    await exec.close();
  });

  it('scrubs the runtime root from a failed write reported as success', async () => {
    // A file where the todos directory belongs makes the write fail. Core then
    // reports the failure inside a success-shaped result whose text names the
    // absolute runtime path, outside the tenant Workspace.
    //
    // 日本語
    // todos ディレクトリがあるべき場所にファイルを置くと書き込みが失敗する。その場合 core は
    // 「成功」の形をした結果の中で失敗を報告し、その本文にはテナントの Workspace 外にある
    // ランタイムの絶対パスが含まれてしまう。
    // 【補足】executor がその絶対パス（runtimeDir）を結果テキストから除去することを検証する
    // （内部パスを LLM／テナントへ漏らさないため）。
    await writeFile(path.join(runtimeDir, 'todos'), 'not a directory');
    const exec = ManagedToolExecutor.forWorkspace(workspace, 'session-15076');
    const todos = { todos: [{ id: 'a', content: 'a', status: 'pending' }] };
    const result = await exec.execute(
      reference('todo-failed-write', todos),
      'todo_write',
      todos,
    );
    const text = (result.responseParts as Array<{ text?: string }>)
      .map((part) => part.text ?? '')
      .join('');
    expect(result.executionStatus).toBe('success');
    expect(text).toContain('Failed to modify todos');
    expect(text).not.toContain(runtimeDir);
    await exec.close();
  });
});

// A Hosted Session declares no record_artifact and the Worker forwards no
// artifact metadata, so no Worker result may ask the model to record one.
//
// 日本語
// Hosted Session は record_artifact ツールを宣言せず、Worker も成果物（artifact）の
// メタデータを転送しない。したがって Worker のどの結果も、モデルに成果物の記録を促してはならない。
// 【補足】QWEN_CODE_ENABLE_ARTIFACT 環境変数が空でも '1' でも同じであることを vi.stubEnv で確認する。
describe.skipIf(process.platform === 'win32')(
  'record_artifact guidance in the Worker',
  () => {
    let workspace: string;
    let runtimeDir: string;

    function reference(callId: string, input: unknown): ManagedToolReference {
      return {
        sessionId: 'session-artifact',
        promptId: 'prompt-artifact',
        callId,
        argsDigest: managedToolDigest(input as Record<string, unknown>),
      };
    }

    // 【補足】ツールを実行して成功を確認し、responseParts のテキストを連結して返すヘルパー。
    async function resultText(
      exec: ManagedToolExecutor,
      callId: string,
      toolName: string,
      input: Record<string, unknown>,
    ): Promise<string> {
      const result = await exec.execute(
        reference(callId, input),
        toolName,
        input,
      );
      expect(result.executionStatus).toBe('success');
      return (result.responseParts as Array<{ text?: string }>)
        .map((part) => part.text ?? '')
        .join('');
    }

    beforeEach(async () => {
      workspace = await mkdtemp(path.join(tmpdir(), 'qwen-artifact-'));
      runtimeDir = await mkdtemp(path.join(tmpdir(), 'qwen-artifact-runtime-'));
      Storage.setRuntimeBaseDir(runtimeDir);
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      Storage.setRuntimeBaseDir(undefined);
      await rm(workspace, { recursive: true, force: true });
      await rm(runtimeDir, { recursive: true, force: true });
    });

    // 【補足】ファイルを書いた Shell の結果に record_artifact の案内が含まれず、しかも Bash パーサー
    // が一度も呼ばれない（bashParserCalls が空）ことを検証。
    it.each(['', '1'])(
      'leaves it out of a Shell result that wrote a file (QWEN_CODE_ENABLE_ARTIFACT=%j)',
      async (flag) => {
        vi.stubEnv('QWEN_CODE_ENABLE_ARTIFACT', flag);
        const exec = ManagedToolExecutor.forWorkspace(
          workspace,
          'session-artifact',
        );
        bashParserCalls.length = 0;
        const text = await resultText(exec, 'shell', 'run_shell_command', {
          command: 'echo hello > notes.md',
        });
        expect(await readFile(path.join(workspace, 'notes.md'), 'utf8')).toBe(
          'hello\n',
        );
        expect(text).not.toContain('record_artifact');
        // The reminder was the only reason this path parsed the command, and
        // loading the parser is what grows each resident Worker.
        // この経路がコマンドを解析していた唯一の理由はその案内（reminder）であり、パーサーを
        // 読み込むことこそが常駐 Worker それぞれのメモリを肥大化させる原因になる。
        expect(bashParserCalls).toEqual([]);
        await exec.close();
      },
    );

    // 【補足】write_file / edit で Markdown を書いても、結果に「記録した」旨の文言
    // （formatRecordArtifactReminder の出力）が含まれないことを検証。
    it.each(['', '1'])(
      'does not claim a written or edited Markdown file was recorded (QWEN_CODE_ENABLE_ARTIFACT=%j)',
      async (flag) => {
        vi.stubEnv('QWEN_CODE_ENABLE_ARTIFACT', flag);
        const exec = ManagedToolExecutor.forWorkspace(
          workspace,
          'session-artifact',
        );
        const file = path.join(workspace, 'report.md');
        const written = await resultText(exec, 'write', 'write_file', {
          file_path: file,
          content: '# Report\n',
        });
        const edited = await resultText(exec, 'edit', 'edit', {
          file_path: file,
          old_string: '# Report',
          new_string: '# Final report',
        });
        expect(await readFile(file, 'utf8')).toBe('# Final report\n');
        const claim = formatRecordArtifactReminder('report.md');
        expect(written).not.toContain(claim);
        expect(edited).not.toContain(claim);
        await exec.close();
      },
    );
  },
);

// The route-level fixtures cannot express these geometries (a Session root is
// always a deep unique tmpdir path), so the anchoring invariants are pinned
// against the function directly.
//
// 日本語
// ルート単位のフィクスチャではこうした形状を表現できない（Session ルートは常に深くて一意な
// tmpdir のパスになる）ため、位置合わせ（anchoring）の不変条件は関数を直接呼んで固定する。
// 【補足】relativizeGlobText は glob ツールの出力に含まれる Session ディレクトリの絶対パスを
// 相対パスに書き換える関数（絶対パスをモデルに見せないため）。
describe('relativizeGlobText', () => {
  it('strips the root at token starts but keeps a tail that repeats it', () => {
    // The hit carries the root string twice: once as the path prefix and once
    // as a real directory tail ('backup/srv/api' — a directory named srv
    // holding a file named api). Eating the tail is the corruption the
    // leading boundary exists to prevent.
    //
    // 日本語
    // ヒットしたパスにはルート文字列が 2 回現れる: パスの接頭辞として 1 回、実際のディレクトリ
    // 末尾として 1 回（'backup/srv/api' — srv というディレクトリの中の api というファイル）。
    // 末尾まで削ってしまうのが、先頭境界の判定で防ごうとしている破損である。
    const text =
      'Found 1 file(s) matching "**/*" within /srv/api\n---\n/srv/api/backup/srv/api';
    expect(relativizeGlobText(text, '/srv/api')).toBe(
      'Found 1 file(s) matching "**/*" within .\n---\nbackup/srv/api',
    );
  });

  it('does not fuse a nested directory whose name repeats the root tail', () => {
    // The R2-1 shape: '/app/src/app/component.ts' must become
    // 'src/app/component.ts', never 'srccomponent.ts'.
    // R2-1 の形: '/app/src/app/component.ts' は 'src/app/component.ts' にならなければならず、
    // 'srccomponent.ts' になってはならない。
    const text = '/app/src/app/component.ts';
    expect(relativizeGlobText(text, '/app')).toBe('src/app/component.ts');
  });

  it('keeps the echoed pattern verbatim for a root of /', () => {
    // The degenerate root is both the boundary and every path's prefix: the
    // rewrite must stand down rather than eat the pattern's separators.
    // 退化したルート '/' は境界であると同時にすべてのパスの接頭辞でもある。パターン中の
    // 区切り文字を削ってしまうくらいなら、書き換え自体を行わないべきである。
    const text =
      'Found 3 file(s) matching "etc*/host*" within /\n---\netc/hosts\netc/hostname';
    expect(relativizeGlobText(text, '/')).toBe(text);
  });
});

// 【補足】readWorkspaceContext(sessionId) は Session ディレクトリの QWEN.md / AGENTS.md などの
// プロジェクト指示ファイル（MANAGED_WORKSPACE_CONTEXT_FILES）を読み、文字数上限で切り詰めて返す。
// ここでは、別 Session のファイル混入防止・FIFO でのブロック回避・読み込みサイズの上限を検証する。
describe('readWorkspaceContext', () => {
  it('does not promote a sibling Session file through an in-mount symlink', async () => {
    // Two Sessions share one mount. Session 1's AGENTS.md is a symlink to
    // Session 2's: its realpath stays inside the mount root, so a boundary at
    // the mount would admit the sibling's text into Session 1's instruction.
    //
    // 日本語
    // 2 つの Session が 1 つのマウントを共有している。Session 1 の AGENTS.md は Session 2 の
    // ものへのシンボリックリンクで、その realpath はマウントルート内に留まる。そのため境界を
    // マウント単位にすると、隣の Session の本文が Session 1 の指示に取り込まれてしまう。
    const mount = await mkdtemp(path.join(os.tmpdir(), 'ctx-mount-'));
    try {
      const session1 = path.join(mount, 'session-1');
      const session2 = path.join(mount, 'session-2');
      await mkdir(session1);
      await mkdir(session2);
      await writeFile(path.join(session2, 'AGENTS.md'), 'sibling text');
      await writeFile(path.join(session1, 'QWEN.md'), 'own text');
      await symlink(
        path.join(session2, 'AGENTS.md'),
        path.join(session1, 'AGENTS.md'),
      );

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory: session1,
        workspaceRoot: mount,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      const { files } = await executor.readWorkspaceContext('session-1');

      expect(files.map((file) => file.name)).toEqual(['QWEN.md']);
      expect(files[0]?.text).toBe('own text');
      expect(files.some((file) => file.text.includes('sibling text'))).toBe(
        false,
      );
    } finally {
      await rm(mount, { recursive: true, force: true });
    }
  });

  it('does not promote a sibling Session file when the caller is bound at the mount root', async () => {
    // The ordinary Workspace selection omits `cwd_relative`, so the Session
    // directory IS the mount and the realpath escape test confines nothing:
    // `<root>/AGENTS.md -> b/AGENTS.md` stays inside the boundary. Only the
    // ownership arm the file tools already consult refuses it, and `read_file`
    // of the very same path does refuse it.
    //
    // 日本語
    // 通常の Workspace 選択では `cwd_relative` を省略するので、Session ディレクトリがマウント
    // そのものになり、realpath による脱出判定は何も閉じ込めない: `<root>/AGENTS.md -> b/AGENTS.md`
    // は境界内に留まる。これを拒否できるのは、ファイルツールが既に参照している「所有権」の判定
    // （ownsAnotherSessionDir）だけであり、同じパスへの `read_file` は実際に拒否される。
    const mount = await mkdtemp(path.join(os.tmpdir(), 'ctx-root-'));
    try {
      const sibling = path.join(mount, 'b');
      await mkdir(sibling);
      await writeFile(path.join(sibling, 'AGENTS.md'), 'sibling private rules');
      await writeFile(path.join(mount, 'QWEN.md'), 'own text');
      await symlink(
        path.join(sibling, 'AGENTS.md'),
        path.join(mount, 'AGENTS.md'),
      );

      const toolSet: ManagedToolSet = {
        sessionId: 'session-root',
        directory: mount,
        workspaceRoot: mount,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      // Mirrors the supplier in managed-context-worker.ts: a binding at the
      // mount root owns nothing, a caller bound there has no private estate.
      // The executor feeds this arm realpath-resolved paths only, so the
      // fixture's estate is compared in the same domain — on macOS tmpdir
      // is a symlink layer and the two spellings never compare equal.
      //
      // 日本語
      // managed-context-worker.ts の供給関数を模している: マウントルートへの割り当ては何も所有せず、
      // そこに割り当てられた呼び出し元も私有領域を持たない。executor はこの判定に realpath 解決済み
      // のパスしか渡さないので、フィクスチャの領域も同じ表記で比較する。macOS の tmpdir は
      // シンボリックリンク層を挟むため、2 つの表記は決して一致しない。
      const siblingReal = await fs.promises.realpath(sibling);
      const mountReal = await fs.promises.realpath(mount);
      const installations = new Map([['session-b', siblingReal]]);
      const contains = (directory: string, target: string): boolean => {
        const relative = path.relative(directory, target);
        return (
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      };
      const ownsAnotherSessionDir = async (
        sessionId: string,
        realPath: string,
        ownDirectory: string,
      ): Promise<boolean> => {
        const ownEstate =
          contains(ownDirectory, realPath) && ownDirectory !== mountReal;
        for (const [otherId, directory] of installations) {
          if (otherId === sessionId || directory === mountReal) continue;
          if (!contains(directory, realPath)) continue;
          if (
            !ownEstate ||
            (directory !== ownDirectory && contains(ownDirectory, directory))
          )
            return true;
        }
        return false;
      };
      const executor = new ManagedToolExecutor(
        async () => toolSet,
        undefined,
        undefined,
        undefined,
        ownsAnotherSessionDir,
      );

      const { files } = await executor.readWorkspaceContext('session-root');

      expect(files.map((file) => file.name)).toEqual(['QWEN.md']);
      expect(files.some((file) => file.text.includes('sibling private'))).toBe(
        false,
      );
    } finally {
      await rm(mount, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasMkfifo)(
    'skips a FIFO at an instruction name instead of blocking on it',
    async () => {
      // `fs.readFile` on a FIFO blocks in open(2) forever: the control never
      // answers, and each later attachment pins another threadpool thread.
      // FIFO に対する `fs.readFile` は open(2) で永久にブロックする: 制御要求は応答を返さず、
      // 以降のアタッチのたびに libuv のスレッドプールのスレッドが 1 本ずつ占有されていく。
      const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-fifo-'));
      const fifo = path.join(directory, 'AGENTS.md');
      let unblock: number | undefined;
      try {
        await writeFile(path.join(directory, 'QWEN.md'), 'own text');
        execFileSync('mkfifo', [fifo]);

        const toolSet: ManagedToolSet = {
          sessionId: 'session-1',
          directory,
          workspaceRoot: directory,
          tools: new Map(),
          admitsDirectory: () => true,
        };
        const executor = new ManagedToolExecutor(async () => toolSet);

        // Raced so that a regression fails the case instead of hanging the
        // suite; a stuck reader is released before the assertion throws.
        // 回帰時にテストスイート全体がハングするのではなくこのケースが失敗するよう、5 秒の
        // タイマーと競争（Promise.race）させる。詰まった読み手は例外を投げる前に、書き込み側で
        // FIFO を開いて解放する。
        let timer: ReturnType<typeof setTimeout> | undefined;
        const blocked = new Promise<'blocked'>((resolve) => {
          timer = setTimeout(() => resolve('blocked'), 5000);
        });
        const outcome = await Promise.race([
          executor.readWorkspaceContext('session-1'),
          blocked,
        ]);
        clearTimeout(timer);
        if (outcome === 'blocked') {
          unblock = fs.openSync(fifo, 'w');
          throw new Error(
            'readWorkspaceContext blocked on a FIFO instead of skipping it',
          );
        }

        expect(outcome.files.map((file) => file.name)).toEqual(['QWEN.md']);
      } finally {
        if (unblock !== undefined) fs.closeSync(unblock);
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('reads only the prefix that can fill the character cap', async () => {
    // The cap bounds the reply, not the allocation: a sparse 400 Mi file costs
    // no disk and still materialised in full, in the worker every Session on
    // that runtime shares.
    // 文字数上限が制限するのは応答であって、メモリ確保ではない: 400 Mi の疎（sparse）ファイルは
    // ディスクを消費しないのに丸ごと読み込まれてしまい、しかもそのランタイム上の全 Session が
    // 共有するワーカー内で起きる。
    // 【補足】上限（文字数 × 4 バイト）を超えるファイルは readFile で丸読みせず、open して接頭辞
    // だけ読む実装になっていることを、fs.promises.readFile / open のスパイで確認する。
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-cap-'));
    const budget = MANAGED_WORKSPACE_CONTEXT_FILE_CHARS * 4;
    const overBudget = path.join(directory, 'AGENTS.md');
    const readFileSpy = vi.spyOn(fs.promises, 'readFile');
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');
      await writeFile(overBudget, 'a'.repeat(budget + 4096));

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      const { files } = await executor.readWorkspaceContext('session-1');

      // The reply is unchanged: same names, same capped length, same note.
      // 応答内容は変わらない: 同じファイル名、同じ上限長、同じ切り詰め注記。
      expect(files.map((file) => file.name)).toEqual(['QWEN.md', 'AGENTS.md']);
      expect(files[1]?.text).toHaveLength(MANAGED_WORKSPACE_CONTEXT_FILE_CHARS);
      expect(files[1]?.text).toContain('[Truncated');
      expect(files[0]?.text).toBe('own text');
      // An over-budget file is never handed to a whole-file read; a small one
      // still is, so the prefix path stays size-conditional. The executor
      // resolves before it reads, so the spy target is the realpath spelling
      // (macOS tmpdir is a symlink layer).
      // 上限超過のファイルは決して丸ごと読み込み（readFile）に渡されず、小さいファイルは従来どおり
      // 渡される。つまり接頭辞読みはサイズ条件付きのままである。executor は読む前にパスを解決する
      // ので、スパイの照合対象は realpath 表記にする（macOS の tmpdir はシンボリックリンク層）。
      const overBudgetReal = await fs.promises.realpath(overBudget);
      const smallReal = await fs.promises.realpath(
        path.join(directory, 'QWEN.md'),
      );
      expect(
        readFileSpy.mock.calls.filter(([target]) => target === overBudgetReal),
      ).toEqual([]);
      expect(
        readFileSpy.mock.calls.filter(([target]) => target === smallReal),
      ).toHaveLength(1);
      expect(
        openSpy.mock.calls.filter(([target]) => target === overBudgetReal),
      ).toHaveLength(1);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a Session directory that no longer resolves', async () => {
    // The realpath that establishes the boundary runs outside the per-file
    // try. A directory removed after the tool set was built must answer the
    // declared error: a raw ENOENT reaches the worker's catch-all, which
    // forwards `error.message` — the runtime host's absolute path — to the
    // Broker as a 409 provider failure.
    //
    // 日本語
    // 境界を決める realpath はファイルごとの try の外で実行される。ツールセット構築後に削除された
    // ディレクトリでは、宣言済みのエラー（ManagedToolUnavailableError）を返さなければならない。
    // 生の ENOENT だとワーカーの包括的な catch に届き、`error.message`（ランタイムホストの
    // 絶対パスを含む）が 409 のプロバイダー失敗として Broker に転送されてしまう。
    const mount = await mkdtemp(path.join(os.tmpdir(), 'ctx-gone-'));
    const directory = path.join(mount, 'session-1');
    try {
      await mkdir(directory);
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');
      await rm(directory, { recursive: true, force: true });

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: mount,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      const pending = executor.readWorkspaceContext('session-1');

      await expect(pending).rejects.toBeInstanceOf(ManagedToolUnavailableError);
      await expect(pending).rejects.toThrow(
        'Workspace context is unavailable.',
      );
    } finally {
      await rm(mount, { recursive: true, force: true });
    }
  });

  it('refuses the read once admission is sealed', async () => {
    // A worker that has begun retiring starts no new filesystem work; its
    // sibling control op refuses in the same state.
    // 退役を始めたワーカーは新しいファイルシステム処理を開始しない。兄弟の制御操作も同じ状態で拒否する。
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-sealed-'));
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);
      executor.sealAdmission(retirementId);

      await expect(
        executor.readWorkspaceContext('session-1'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】ツールセットの isActive() が false（その Session の割り当てが既に退役済み）なら
  // 読み込みを Unavailable で拒否することを検証。
  it('refuses a tool set that has retired', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-retired-'));
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
        isActive: () => false,
      };
      const executor = new ManagedToolExecutor(async () => toolSet);

      await expect(
        executor.readWorkspaceContext('session-1'),
      ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('counts an in-flight read as pending drain work', async () => {
    // The drain must not complete underneath a read this worker started.
    // このワーカーが開始した読み込みが残っている間に drain が完了してはならない。
    // 【補足】リゾルバ待ちの読み込みが pendingStarts=1 として数えられることを確認する。
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ctx-drain-'));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await writeFile(path.join(directory, 'QWEN.md'), 'own text');

      const toolSet: ManagedToolSet = {
        sessionId: 'session-1',
        directory,
        workspaceRoot: directory,
        tools: new Map(),
        admitsDirectory: () => true,
      };
      const executor = new ManagedToolExecutor(async () => {
        await gate;
        return toolSet;
      });

      const pending = executor.readWorkspaceContext('session-1');
      executor.sealAdmission(retirementId);
      expect(executor.getDrainObservation(retirementId).pendingStarts).toBe(1);

      release();
      await expect(pending).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

// 【補足】read_file の pages 引数（PDF のページ指定）が Worker 経由でも core の実装どおりに
// 動くことを検証する。PDF は各ページにマーカー文字列を持つ 3 ページの最小 PDF を手組みで生成する。
describe('ManagedToolExecutor PDF page reads', () => {
  const markers = [
    'FIRST_PAGE_MARKER',
    'SECOND_PAGE_MARKER',
    'THIRD_PAGE_MARKER',
  ];
  let workspace: string;
  let runtimeDir: string;
  let executor: ManagedToolExecutor;

  // 【補足】PDF 1.4 の最小構成を文字列で組み立てる: Catalog → Pages → 3 つの Page →
  // フォント → 各ページの内容ストリーム。各オブジェクトのバイトオフセットを記録して
  // 相互参照表（xref）と trailer を作り、pdftotext が正しく解釈できる形式にしている。
  function pdfFixture(): Buffer {
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
      ...markers.map(
        (_, index) =>
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 6 0 R >> >> /Contents ${7 + index} 0 R >>`,
      ),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      ...markers.map((marker) => {
        const stream = `BT /F1 12 Tf 20 100 Td (${marker}) Tj ET`;
        return `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
      }),
    ];
    const offsets: number[] = [];
    let pdf = '%PDF-1.4\n';
    objects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(pdf));
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    pdf += offsets
      .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
      .join('');
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf);
  }

  beforeEach(async () => {
    workspace = fs.realpathSync(
      await mkdtemp(path.join(tmpdir(), 'qwen-managed-pdf-')),
    );
    runtimeDir = await mkdtemp(
      path.join(tmpdir(), 'qwen-managed-pdf-runtime-'),
    );
    Storage.setRuntimeBaseDir(runtimeDir);
    executor = ManagedToolExecutor.forWorkspace(workspace, 'pdf-session');
    await writeFile(path.join(workspace, 'document.pdf'), pdfFixture());
  });

  afterEach(async () => {
    await executor.close();
    unregisterSessionModel('pdf-session');
    unregisterSessionProjectDir('pdf-session');
    Storage.setRuntimeBaseDir(undefined);
    await rm(workspace, { recursive: true, force: true });
    await rm(runtimeDir, { recursive: true, force: true });
  });

  function read(input: Record<string, unknown>) {
    return executor.execute(
      {
        sessionId: 'pdf-session',
        promptId: 'pdf-prompt',
        callId: 'pdf-read',
        argsDigest: managedToolDigest(input),
      },
      'read_file',
      input,
    );
  }

  // 【補足】pages: '2' で 2 ページ目のマーカーだけが抽出されることを検証。
  // pdftotext コマンドが無い環境ではテストコンテキストの skip() で実行時にスキップする。
  it('extracts only page 2 from a real three-page PDF', async ({ skip }) => {
    if (!(await isPdftotextAvailable())) return skip();
    const result = await read({ file_path: 'document.pdf', pages: '2' });
    expect(result.executionStatus).toBe('success');
    const output = JSON.stringify(result.responseParts);
    expect(output).toContain(markers[1]);
    expect(output).not.toContain(markers[0]);
    expect(output).not.toContain(markers[2]);
  });

  // 【補足】不正・未対応のページ指定（0、逆順範囲、終端なし範囲、20 ページ超）が core の
  // エラーメッセージのまま error として返ることを検証。
  it.each([
    ['0', 'Invalid pages parameter'],
    ['3-1', 'Invalid pages parameter'],
    ['2-', 'Open-ended page ranges'],
    ['1-21', 'maximum of 20 pages'],
  ])(
    'rejects unsupported PDF pages %s through Core',
    async (pages, message) => {
      const result = await read({ file_path: 'document.pdf', pages });
      expect(result.executionStatus).toBe('error');
      expect(result.error?.message).toContain(message);
    },
  );

  // 【補足】テキストファイルに pages: null を渡しても（スキーマ上 null は「省略」扱い）、
  // offset / limit による行選択が保たれることを検証。
  it('retains text line selection when PDF pages are omitted with null', async () => {
    await writeFile(
      path.join(workspace, 'notes.txt'),
      'FIRST_TEXT_LINE\nSECOND_TEXT_LINE\nTHIRD_TEXT_LINE\n',
    );
    const result = await read({
      file_path: 'notes.txt',
      offset: 1,
      limit: 1,
      pages: null,
    });
    expect(result.executionStatus).toBe('success');
    const output = JSON.stringify(result.responseParts);
    expect(output).toContain('SECOND_TEXT_LINE');
    expect(output).not.toContain('FIRST_TEXT_LINE');
    expect(output).not.toContain('THIRD_TEXT_LINE');
  });
});

// 【補足】acknowledge()（呼び出し側が結果を永続的に受け取ったことの通知。以後ジャーナルは
// 入力や結果本体を手放し、「再送であること」を判定できる情報だけを残す）と、各ツールの
// 実行結果・計測（measurements）の検証群。
describe('ManagedToolExecutor acknowledgement', () => {
  const roots = new Set<string>();
  afterEach(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    roots.clear();
  });

  function workspace(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mtr-executor-'));
    roots.add(root);
    fs.writeFileSync(path.join(root, 'a.txt'), 'contents');
    return root;
  }

  const sessionReference = {
    sessionId: 'session-a',
    promptId: 'prompt-1',
    callId: 'call-1',
    argsDigest: createHash('sha256').update('args').digest('hex'),
  };

  // 【補足】web_fetch が Worker 内のモデル（LLM）を使わずに HTML をテキスト（Markdown 風）へ変換して
  // 返し、同じ reference の再送では fetch を再実行せず同じ結果を返し、Workspace にファイルを
  // 作らないことを検証。globalThis.fetch はファイル冒頭の undici モックによりスパイ可能になっている。
  it('executes web_fetch as text once without a worker model or host files', async () => {
    const root = workspace();
    const executor = ManagedToolExecutor.forWorkspace(root, 'runtime-01');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<h1>Public docs</h1>', {
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    const input = { url: 'https://8.8.8.8/docs', prompt: 'Summarize' };
    try {
      expect(executor.hasTool('web_fetch')).toBe(true);
      const result = await executor.execute(
        sessionReference,
        'web_fetch',
        input,
      );
      expect(result.executionStatus).toBe('success');
      expect(result.responseParts).toEqual([
        expect.objectContaining({
          text: expect.stringContaining('Public docs\n==========='),
        }),
      ]);
      expect(JSON.stringify(result)).not.toContain('processing failed');
      expect(
        await executor.execute(sessionReference, 'web_fetch', input),
      ).toEqual(result);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(root)).toEqual(['a.txt']);
      expect(executor.acknowledge(sessionReference)?.state).toBe(
        'acknowledged',
      );
      expect(() => executor.closeSessionAdmission('session-a')).not.toThrow();
    } finally {
      fetch.mockRestore();
      await executor.close();
    }
  });

  // 【補足】リンクローカル（169.254.169.254 = クラウドのメタデータサービス）など Runtime ローカルの
  // アドレスへの web_fetch は、リクエストを送る前に 'blocked address' として拒否する
  // （SSRF: サーバーサイドリクエストフォージェリ対策）ことを検証。
  it('blocks web_fetch to Runtime-local addresses before making a request', async () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      const result = await executor.execute(sessionReference, 'web_fetch', {
        url: 'https://169.254.169.254/latest/meta-data',
        prompt: 'Read',
      });
      expect(result.executionStatus).toBe('error');
      expect(JSON.stringify(result)).toContain('blocked address');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      await executor.close();
    }
  });

  // 【補足】settled な呼び出しを acknowledge すると、その Session は「未完了の作業あり」と
  // みなされなくなり、closeSessionAdmission が例外を投げずに通ることを検証。
  it('lets a session close after its settled call is acknowledged', async () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    const result = await executor.execute(sessionReference, 'read_file', {
      file_path: 'a.txt',
    });
    expect(result.executionStatus).toBe('success');

    expect(executor.acknowledge(sessionReference)?.state).toBe('acknowledged');
    // The acknowledged entry no longer holds the session's work open.
    // ACK 済みのエントリは、もはやその Session の作業を開いたままにしない。
    expect(executor.hasActiveSession('session-a')).toBe(false);
    expect(() => executor.closeSessionAdmission('session-a')).not.toThrow();
  });

  // 【補足】封鎖後に settled な read_file を acknowledge すると、blocker も保留もない
  // QUIESCENT（退役してよい状態）が報告されることを検証。
  it('reports a drained worker quiescent once its settled call is acknowledged', async () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    const result = await executor.execute(sessionReference, 'read_file', {
      file_path: 'a.txt',
    });
    expect(result.executionStatus).toBe('success');
    executor.sealAdmission(retirementId);

    expect(executor.acknowledge(sessionReference)?.state).toBe('acknowledged');
    expect(executor.getDrainObservation(retirementId)).toEqual({
      state: 'DRAINING',
      workState: 'QUIESCENT',
      pendingStarts: 0,
      pendingInvocations: 0,
      blockers: [],
    });
  });

  // 【補足】一度も受け取っていない reference には acknowledge も status も null（不明）を返す。
  it('answers unknown for a reference the Runtime never saw', () => {
    const executor = ManagedToolExecutor.forWorkspace(
      workspace(),
      'runtime-01',
    );
    expect(executor.acknowledge(sessionReference)).toBeNull();
    expect(executor.status(sessionReference)).toBeNull();
  });
});
