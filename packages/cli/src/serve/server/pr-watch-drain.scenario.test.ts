/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-scenario coverage for the drain: a real `gh` child process (a PATH
 * stub, the GitHub boundary), the real observation tick, real PR sidecars and
 * transcripts read by the real bindings scan, the real watch store under a
 * real PathMutexRegistry, and the real `admitSessionPrompt` with its
 * idempotency ring and key cap. Only the agent bridge (the model boundary)
 * and the restore handler the enablement increment extracts are substituted.
 *
 * 日本語
 * ドレイン（drain）を実際に近いシナリオで検証する: 本物の `gh` 子プロセス（PATH 上のスタブで、
 * GitHub との境界）、本物の観測ティック、本物のバインディング走査が読む本物の PR サイドカー（*.pr.json）と
 * トランスクリプト、本物の PathMutexRegistry 配下の本物のウォッチストア、そして冪等性リング
 * （idempotency ring）とキー長上限を持つ本物の `admitSessionPrompt`。差し替えるのはエージェントブリッジ
 * （モデルとの境界）と、有効化の増分で切り出される復元ハンドラーだけ。
 *
 * 【補足】このファイルの役割: 観測（pr-watch-observation.ts）→ ウォッチファイル（pr-watch-store.ts）→
 * ドレイン（pr-watch-drain.ts）→ プロンプト受付（routes/session-prompt-admission.ts）という
 * PR ウォッチの一連の流れを、ファイルシステムと子プロセスを実際に使って通しで検証する統合寄りのテスト。
 * 典型的な流れ: writeView() で gh が返す PR の状態を用意 → observe() で遷移を検出し pending に保存 →
 * drain() で紐付いたセッションへ配信 → admissions / enqueued で何が誰に届いたかを確認する。
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { upsertSessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  autofixPrPaths,
  readState,
  sameRepository,
  vouchedScanRoots,
  writeState,
  type AutofixPrState,
} from '../../commands/autofix-pr/state.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { cloneWorktreesOf } from '../routes/autofix-pr-watches.js';
import {
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import { admitSessionPrompt } from '../routes/session-prompt-admission.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import {
  createPrWatchDrainState,
  runPrWatchDrainTick,
  type PrWatchDrainDeps,
  type PrWatchDrainState,
  type PrWatchRecipient,
} from './pr-watch-drain.js';
import {
  prWatchIdentityFromUrl,
  runPrWatchObservationTick,
} from './pr-watch-observation.js';
import {
  prWatchFilePath,
  readPrWatchStateSync,
  writePrWatchStateSync,
} from './pr-watch-store.js';

// 【補足】シナリオで使う PR（acme/widgets#42）と、head コミットの SHA（40 桁）3 種類。
const REPO = 'acme/widgets';
const PR = 42;
const PR_URL = `https://github.com/${REPO}/pull/${PR}`;
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const HEAD_C = 'c'.repeat(40);

// 【補足】admitPrompt が呼ばれるたびに記録する受付履歴の 1 件。deduplicated は冪等性リングにより
// 「既に受け付け済み」と判定され新しいターンにならなかったことを示す。
interface Admission {
  sessionId: string;
  key: string;
  text: string;
  deduplicated: boolean;
}

// 【補足】beforeEach で毎回作り直すテスト用の状態。ws は主ワークスペース、watchDir はウォッチファイルの
// ディレクトリ、viewsDir は gh スタブが返す JSON の置き場、ghLog は gh 呼び出しの記録、live はライブ
// セッション一覧、enqueued はブリッジの sendPrompt に実際に積まれたプロンプト（＝新しいターン）の記録。
let root: string;
let runtimeDir: string;
let ws: string;
let watchDir: string;
let viewsDir: string;
let binDir: string;
let ghLog: string;
let locks: PathMutexRegistry;
let drainState: PrWatchDrainState;
let sweepOffsets: Map<string, number>;
let live: Map<string, BridgeSessionSummary>;
let admissions: Admission[];
let enqueued: Array<{ sessionId: string; text: string }>;
let logs: string[];
let runtime: WorkspaceRuntime;
let extraRuntimes: WorkspaceRuntime[];
let drainDeps: PrWatchDrainDeps;
/** Runs just before each real admission: the fault-injection point. （本物の受付の直前に毎回実行される: 障害注入のポイント） */
let beforeAdmit: (() => void) | undefined;
// 【補足】既定では静的 import した admitSessionPrompt を使う。再起動のシナリオでは vi.resetModules() 後に
// 動的 import し直したものへ差し替える。
/**
 * The admission entry point the harness calls. A real-restart scenario
 * replaces it with a freshly imported module, whose process-global
 * idempotency ring is empty — what a new process actually starts with.
 *
 * 日本語
 * テストハーネスが呼ぶ受付処理の入口。本当の再起動のシナリオでは、新しく import し直したモジュールに置き換える。
 * そのモジュールのプロセス全体の冪等性リングは空 — 新しいプロセスが実際に持って始まる状態と同じ。
 */
let admitImpl: typeof admitSessionPrompt;

function allRuntimes(): WorkspaceRuntime[] {
  return [runtime, ...extraRuntimes];
}

// 【補足】ワークスペースのチャット保存ディレクトリ（トランスクリプトと PR サイドカーの置き場）。
function chatsDir(cwd: string = ws): string {
  return path.join(new Storage(cwd).getProjectDir(), 'chats');
}

// 【補足】gh スタブが追記したログを行配列で返す。各行は「引数|作業ディレクトリ」の形式。
function ghCalls(): string[] {
  if (!existsSync(ghLog)) return [];
  return readFileSync(ghLog, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

/** The `gh pr view --json` payload GitHub returns for the scenario's PR. （シナリオの PR について GitHub が返す `gh pr view --json` のペイロードを書き出す） */
function writeView(
  head: string,
  opts: {
    checks?: 'passing' | 'failing';
    state?: 'OPEN' | 'MERGED' | 'CLOSED';
    mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
    url?: string;
  } = {},
): void {
  const conclusion = opts.checks === 'failing' ? 'FAILURE' : 'SUCCESS';
  writeFileSync(
    path.join(viewsDir, `${PR}.json`),
    JSON.stringify({
      url: opts.url ?? PR_URL,
      title: 'Scenario PR',
      headRefOid: head,
      mergeable: opts.mergeable ?? 'MERGEABLE',
      state: opts.state ?? 'OPEN',
      statusCheckRollup: [
        {
          __typename: 'CheckRun',
          name: 'unit',
          workflowName: 'CI',
          status: 'COMPLETED',
          conclusion,
        },
      ],
    }),
    'utf8',
  );
}

// 【補足】セッションを 1 つ用意する: トランスクリプト（.jsonl）と PR サイドカー（.pr.json）を実際に書き、
// 既定ではライブセッションとして live に登録する。mtime はトランスクリプトの更新時刻で、
// ドレインが「最も最近アクティブな受信者」を選ぶ基準になる。role はロールグループの指定。
async function seedSession(
  opts: {
    role?: 'review' | 'verify' | 'fix';
    mtime?: Date;
    live?: boolean;
    cwd?: string;
    url?: string;
    number?: number;
  } = {},
): Promise<string> {
  const cwd = opts.cwd ?? ws;
  const sessionId = randomUUID();
  mkdirSync(chatsDir(cwd), { recursive: true });
  const transcript = path.join(chatsDir(cwd), `${sessionId}.jsonl`);
  writeFileSync(
    transcript,
    JSON.stringify({
      uuid: `${sessionId}-user-1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-11-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd,
    }) + '\n',
    'utf8',
  );
  if (opts.mtime) utimesSync(transcript, opts.mtime, opts.mtime);
  await upsertSessionPr(path.join(chatsDir(cwd), `${sessionId}.pr.json`), {
    number: opts.number ?? PR,
    url: opts.url ?? PR_URL,
    state: 'open',
    ...(opts.role !== undefined ? { role: opts.role } : {}),
  });
  if (opts.live !== false) {
    live.set(sessionId, {
      sessionId,
      workspaceCwd: cwd,
      createdAt: '2026-11-01T00:00:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    });
  }
  return sessionId;
}

/** Observed unbind: the sidecar tombstone the metadata route writes. （観測される紐付け解除: メタデータルートが書くサイドカーの墓標（tombstone）） */
function unbind(sessionId: string, cwd: string = ws): void {
  writeFileSync(
    path.join(chatsDir(cwd), `${sessionId}.pr.json`),
    JSON.stringify({ prs: [] }),
    'utf8',
  );
}

// 【補足】観測ティックを 1 回実行する（gh スタブを呼んで PR の状態を取り、遷移を pending に記録する）。
function observe(
  language?: 'en' | 'zh',
): Promise<{ claimed: boolean; observed: number }> {
  return runPrWatchObservationTick(
    allRuntimes(),
    {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      ...(language ? { language } : {}),
      log: (message) => logs.push(message),
    },
    { intervalMs: 60_000, sweepOffsets },
  );
}

// 【補足】ドレインティックを 1 回実行する。
function drain(): ReturnType<typeof runPrWatchDrainTick> {
  return runPrWatchDrainTick(allRuntimes(), drainDeps, drainState);
}

/**
 * The discriminated read: absence assertions must branch on `kind`, or a
 * corrupt/unreadable file would satisfy "the file was deleted" too.
 *
 * 日本語
 * 種別（kind）で区別できる読み取り: 不在のアサーションは `kind` で分岐しなければならない。
 * さもないと、壊れた／読めないファイルでも「ファイルは削除された」を満たしてしまう。
 */
function storedRead() {
  return readPrWatchStateSync(watchDir, {
    host: 'github.com',
    repo: REPO,
    number: PR,
  });
}

// 【補足】ウォッチファイルの中身（state）を返す。読めない・無い場合は undefined。
function stored() {
  const read = storedRead();
  return read.kind === 'state' ? read.state : undefined;
}

// 【補足】PR URL から識別子を求め、worktree を列挙して保証付け（vouch）したルートを順に見て、
// このセッション・このリポジトリの autofix-pr 状態ファイルが見つかれば pushedShas を返す。
/**
 * The self-push ledger composition the enablement increment provisions:
 * real worktree discovery, real vouching, real state reads. Kept here so the
 * scenario exercises the ledger format the drain's suppression relies on.
 *
 * 日本語
 * 有効化の増分が用意する、自己 push 台帳の組み立て: 本物の worktree 探索、本物の保証付け（vouching）、
 * 本物の状態読み取り。ドレインの抑止処理が依存する台帳形式をシナリオで実際に通すため、ここに置いている。
 */
async function ledgerHeads(
  recipient: PrWatchRecipient,
): Promise<ReadonlySet<string> | undefined> {
  const identity = prWatchIdentityFromUrl(recipient.url);
  if (!identity) return undefined;
  const [owner, repo] = identity.repo.split('/');
  const roots = vouchedScanRoots(
    await cloneWorktreesOf(recipient.workspaceCwd),
  );
  for (const scanRoot of roots) {
    let state: AutofixPrState | null;
    try {
      state = readState(autofixPrPaths(scanRoot, identity.number).statePath);
    } catch {
      continue;
    }
    if (!state || state.sessionId !== recipient.sessionId) continue;
    if (
      !sameRepository(
        { host: state.host, owner: state.owner, repo: state.repo },
        { host: identity.host, owner: owner!, repo: repo! },
      )
    ) {
      continue;
    }
    return new Set(state.pushedShas);
  }
  return undefined;
}

// 【補足】テスト内で実際の git コマンドを実行するヘルパー（-C で作業ディレクトリを指定）。
function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
}

// 【補足】PATH の先頭に binDir を足した effectiveEnv により、子プロセスの `gh` はスタブに解決される。
// sendPrompt は受け付けたプロンプトを enqueued に積み、onPromptAdmitted を呼んで受付完了を通知する。
/** A real workspace runtime; only the agent bridge is substituted. （本物のワークスペースランタイム。エージェントブリッジだけを差し替える） */
function makeRuntime(
  cwd: string,
  overrides: { trusted?: boolean; primary?: boolean } = {},
): WorkspaceRuntime {
  return {
    workspaceId: cwd,
    workspaceCwd: cwd,
    sessionRuntimeBaseDir: runtimeDir,
    trusted: overrides.trusted ?? true,
    primary: overrides.primary ?? false,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      },
    },
    generationGuard: createWorkspaceGenerationGuard(),
    bridge: {
      listWorkspaceSessions: (workspaceCwd: string) =>
        [...live.values()].filter((s) => s.workspaceCwd === workspaceCwd),
      sendPrompt: (
        sessionId: string,
        request: { prompt?: Array<{ type: string; text?: string }> },
        _signal: unknown,
        context: { onPromptAdmitted?: () => void },
      ) => {
        const text =
          request.prompt?.find((block) => block.type === 'text')?.text ?? '';
        enqueued.push({ sessionId, text });
        context.onPromptAdmitted?.();
        return Promise.resolve();
      },
      getSessionLastEventId: () => 0,
      getSessionEventEpoch: () => 'scenario-epoch',
    },
  } as unknown as WorkspaceRuntime;
}

/** A second covered workspace, scanned and drained by the same daemon. （同じ daemon が走査・ドレインする 2 つ目のワークスペース） */
function addWorkspace(
  overrides: { trusted?: boolean; primary?: boolean } = {},
): string {
  const cwd = mkdtempSync(path.join(root, 'work-'));
  extraRuntimes.push(makeRuntime(cwd, overrides));
  return cwd;
}

beforeEach(() => {
  // Canonicalise at the source: the gh child reports its physical cwd, and on
  // macOS os.tmpdir() (/var/folders/…) is a symlink to /private/var/folders/…
  // 日本語: 発生源で正規化（canonicalise）する: gh 子プロセスは物理的な cwd を報告し、macOS では
  // os.tmpdir()（/var/folders/…）が /private/var/folders/… へのシンボリックリンクになっているため。
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'pr-watch-scenario-')),
  );
  runtimeDir = path.join(root, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
  ws = mkdtempSync(path.join(root, 'work-'));
  watchDir = path.join(root, 'watch');
  viewsDir = path.join(root, 'views');
  mkdirSync(viewsDir, { recursive: true });
  ghLog = path.join(root, 'gh-calls.log');
  // A real executable on the child's PATH: `gh pr view <url> --json …`
  // answered from the scenario's view file, every invocation logged.
  // 日本語: 子プロセスの PATH 上に置く本物の実行ファイル: `gh pr view <url> --json …` に対して
  // シナリオのビューファイルの内容を返し、すべての呼び出しをログに記録する。
  // 【補足】$3 が PR の URL で、その末尾（PR 番号）を取り出して views/<番号>.json を cat する。
  binDir = path.join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    path.join(binDir, 'gh'),
    [
      '#!/bin/sh',
      `printf '%s|%s\\n' "$*" "$(pwd)" >> '${ghLog}'`,
      'url="$3"',
      'n="${url##*/}"',
      `cat '${viewsDir}/'"$n"'.json'`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  locks = new PathMutexRegistry();
  drainState = createPrWatchDrainState();
  sweepOffsets = new Map();
  live = new Map();
  admissions = [];
  enqueued = [];
  logs = [];
  beforeAdmit = undefined;
  admitImpl = admitSessionPrompt;
  extraRuntimes = [];
  runtime = makeRuntime(ws);
  // 【補足】ドレインの依存。scanBindings は本物の走査、admitPrompt は本物の admitSessionPrompt を呼んで
  // 結果を admissions に記録する。beforeAdmit は受付直前の障害注入（fault injection）ポイント。
  drainDeps = {
    watchDir,
    locks,
    scanBindings: async (scanned) => {
      const bindings: SessionPrBindingSummary[] = [];
      const partial = await scanWorkspaceBindings(scanned, bindings);
      return { bindings, partial };
    },
    resolveRuntime: (cwd) =>
      allRuntimes().find((candidate) => candidate.workspaceCwd === cwd),
    isSessionLive: (_runtime, sessionId) => live.has(sessionId),
    wakeSession: async () => ({ kind: 'unavailable' }),
    admitPrompt: async (target, sessionId, promptText, idempotencyKey) => {
      beforeAdmit?.();
      const admission = admitImpl(
        { archiveCoordinator: {} as SessionArchiveCoordinator },
        {
          runtime: target,
          sessionId,
          prompt: [{ type: 'text', text: promptText }],
          request: {},
          classification: {
            channelPrompt: false,
            requestedChannelPrompt: false,
          },
          idempotencyKey,
        },
      );
      admissions.push({
        sessionId,
        key: idempotencyKey,
        text: promptText,
        deduplicated: admission.deduplicated,
      });
      return { deduplicated: admission.deduplicated };
    },
    readPushedHeads: async () => undefined,
    log: (message) => logs.push(message),
  };
});

afterEach(() => {
  // A fault-injection scenario leaves the directory read-only; restore it so
  // the recursive cleanup can unlink its entries.
  // 日本語: 障害注入のシナリオはディレクトリを読み取り専用のまま残すので、再帰的な後片付けで
  // 中身を削除できるよう権限を戻す。
  if (existsSync(watchDir)) chmodSync(watchDir, 0o700);
  delete process.env['QWEN_RUNTIME_DIR'];
  rmSync(root, { recursive: true, force: true });
});

// The gh PATH stub is a /bin/sh script and the crash-window fault injection
// relies on POSIX permission bits, so the scenarios run on POSIX only.
// 日本語: gh の PATH スタブは /bin/sh スクリプトであり、クラッシュ窓の障害注入は POSIX の
// パーミッションビットに依存するため、これらのシナリオは POSIX でのみ実行する。
// 【補足】describe.skipIf(条件) は条件が真なら describe 全体をスキップする vitest の機能。
describe.skipIf(process.platform === 'win32')(
  'PR watch drain real scenarios',
  () => {
    // 【補足】基本シナリオ: 1 回目の観測は基準状態の記録だけで配信は 0。head 変更と CI 失敗を
    // 起こすと 2 件が同じセッションに 1 回ずつ配信され、再ドレイン・再観測では再配信されない。
    it('delivers detected transitions through the real admission path exactly once', async () => {
      const sessionId = await seedSession();
      writeView(HEAD_A, { checks: 'passing' });
      expect((await observe()).observed).toBe(1);
      expect((await drain()).delivered).toBe(0);
      expect(stored()?.pending).toBeUndefined();

      writeView(HEAD_B, { checks: 'failing' });
      expect((await observe()).observed).toBe(1);
      const result = await drain();
      expect(result.delivered).toBe(2);
      expect(admissions).toHaveLength(2);
      expect(enqueued).toHaveLength(2);
      expect(admissions.every((a) => a.sessionId === sessionId)).toBe(true);
      expect(admissions.every((a) => !a.deduplicated)).toBe(true);
      // The real admission enforces the 200-character idempotency cap.
      // 日本語: 本物の受付処理は冪等キーの 200 文字上限を強制する。
      expect(admissions.every((a) => a.key.length <= 200)).toBe(true);
      const headChange = admissions.find((a) =>
        a.text.includes('head changed'),
      );
      const ciFailure = admissions.find((a) => a.text.includes('CI failing'));
      expect(headChange?.text).toContain(`${HEAD_A} → ${HEAD_B}`);
      expect(ciFailure?.text).toContain('CI failing: CI / unit');
      expect(ciFailure?.text).toContain(REPO);
      expect(ciFailure?.text).toContain(`#${PR}`);
      expect(stored()?.pending).toBeUndefined();
      expect(stored()?.delivered).toHaveLength(2);
      // A real gh child ran, in the private watch directory, by URL.
      // 日本語: 本物の gh 子プロセスが、非公開のウォッチディレクトリで、URL 指定で実行された。
      expect(ghCalls().length).toBeGreaterThanOrEqual(2);
      expect(ghCalls()[0]).toContain(`pr view ${PR_URL} --json`);
      expect(ghCalls()[0]?.endsWith(`|${watchDir}`)).toBe(true);

      // Neither a re-drain nor a fresh observation of the same head re-delivers.
      // 日本語: 再ドレインでも、同じ head の新たな観測でも、再配信されない。
      expect((await drain()).delivered).toBe(0);
      expect((await observe()).observed).toBe(1);
      expect((await drain()).delivered).toBe(0);
      expect(enqueued).toHaveLength(2);
    });

    // 【補足】中国語（zh）設定では、遷移の要約と配信プロンプトの外枠（envelope）が中国語になる。
    it('delivers a zh prompt end to end through the real gh child and admission', async () => {
      await seedSession();
      drainDeps.language = 'zh';
      writeView(HEAD_A, { checks: 'passing' });
      expect((await observe('zh')).observed).toBe(1);

      writeView(HEAD_B, { checks: 'failing' });
      expect((await observe('zh')).observed).toBe(1);
      // Detection localized the summary before it was persisted.
      // 日本語: 検出時に要約がローカライズされてから永続化された。
      expect((stored()?.pending ?? []).map((p) => p.summary)).toEqual([
        `head 变更 ${HEAD_A} → ${HEAD_B}`,
        'CI 失败：CI / unit',
      ]);

      expect((await drain()).delivered).toBe(2);
      expect(admissions).toHaveLength(2);
      for (const a of admissions) {
        expect(a.text).toContain('由 daemon PR 状态监视检测。');
        expect(a.text).toContain('[本会话跟进的 PR 的 GitHub 事件]');
        expect(a.text).not.toContain('Detected by the daemon PR-state watch.');
        // Structural markers stay English in every language.
        // 日本語: 構造を示すマーカー（Repo:, PR: など）はどの言語でも英語のまま。
        expect(a.text).toContain(`Repo: ${REPO}`);
        expect(a.text).toContain(`PR: #${PR}`);
        expect(a.text).toContain('Event: ');
        expect(a.text).toContain('Summary: ');
      }
      expect(
        admissions.some((a) =>
          a.text.includes(`head 变更 ${HEAD_A} → ${HEAD_B}`),
        ),
      ).toBe(true);
      expect(
        admissions.some((a) => a.text.includes('CI 失败：CI / unit')),
      ).toBe(true);
      // A real gh child still ran: the language changes prose, not the plumbing.
      // 日本語: 本物の gh 子プロセスはやはり実行された: 言語が変えるのは文面であって配管ではない。
      expect(ghCalls().length).toBeGreaterThanOrEqual(2);
      expect(ghCalls()[0]).toContain(`pr view ${PR_URL} --json`);
    });

    it('keeps the persisted summary in its detection language when the locale changes before delivery', async () => {
      await seedSession();
      writeView(HEAD_A, { checks: 'passing' });
      expect((await observe('zh')).observed).toBe(1);
      writeView(HEAD_B, { checks: 'failing' });
      expect((await observe('zh')).observed).toBe(1);

      // The operator switches language before the drain runs. The persisted
      // summary keeps its detection language; only the envelope follows.
      // 日本語: ドレインが走る前に運用者が言語を切り替える。永続化された要約は検出時の言語のままで、
      // 外枠だけが新しい言語に従う。
      drainDeps.language = 'en';
      expect((await drain()).delivered).toBe(2);
      expect(admissions).toHaveLength(2);
      for (const a of admissions) {
        expect(a.text).toContain('Detected by the daemon PR-state watch.');
        expect(a.text).not.toContain('由 daemon PR 状态监视检测。');
      }
      expect(
        admissions.some((a) =>
          a.text.includes(`head 变更 ${HEAD_A} → ${HEAD_B}`),
        ),
      ).toBe(true);
      expect(
        admissions.some((a) => a.text.includes('CI 失败：CI / unit')),
      ).toBe(true);
    });

    // 【補足】ロール対応のアクション（review:/fix: 付きテンプレート）があると、ロールごとに別のセッションへ
    // 配信され、冪等キーの末尾にロールグループ（:review / :fix）が付く。%repo% / %pr% は置換される。
    it('fans out to real role bindings under group-suffixed keys', async () => {
      const reviewer = await seedSession({ role: 'review' });
      const fixer = await seedSession({ role: 'fix' });
      drainDeps.actionsForEvent = () =>
        new Map([
          ['review:ci_failure', 'Review %repo% #%pr%'],
          ['fix:ci_failure', 'Fix %repo% #%pr%'],
        ]);
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_A, { checks: 'failing' });
      await observe();
      expect((await drain()).delivered).toBe(2);
      expect(admissions).toHaveLength(2);
      const bySession = new Map(admissions.map((a) => [a.sessionId, a]));
      expect(bySession.get(reviewer)?.text).toContain(`Review ${REPO} #${PR}`);
      expect(bySession.get(fixer)?.text).toContain(`Fix ${REPO} #${PR}`);
      expect(bySession.get(reviewer)?.key.endsWith(':review')).toBe(true);
      expect(bySession.get(fixer)?.key.endsWith(':fix')).toBe(true);
      expect(stored()?.pending).toBeUndefined();
      expect(stored()?.delivered).toHaveLength(2);
    });

    // 【補足】単一勝者は最も最近アクティブ（トランスクリプトの mtime が新しい）なセッション。
    // mtime が入れ替わると次の遷移の受信者も入れ替わる。
    it('follows the real transcript recency when the winning binder changes', async () => {
      const older = await seedSession({
        mtime: new Date('2026-11-08T00:00:00.000Z'),
      });
      const newer = await seedSession({
        mtime: new Date('2026-11-08T01:00:00.000Z'),
      });
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'passing' });
      await observe();
      await drain();
      expect(admissions).toHaveLength(1);
      expect(admissions[0]?.sessionId).toBe(newer);

      // The idle follower becomes the most recently active session (a fixed
      // timestamp after the leader's, so the order never depends on the clock).
      // 日本語: 待機していたフォロワーが最も最近アクティブなセッションになる（リーダーより後の
      // 固定タイムスタンプなので、順序が時計に左右されない）。
      const now = new Date('2026-11-08T03:00:00.000Z');
      utimesSync(path.join(chatsDir(), `${older}.jsonl`), now, now);
      writeView(HEAD_C, { checks: 'passing' });
      await observe();
      await drain();
      expect(admissions).toHaveLength(2);
      expect(admissions[1]?.sessionId).toBe(older);
    });

    // 【補足】壊れたサイドカーがあると走査は部分的（partial）になり、「紐付けが無い」と断定できないので
    // ウォッチファイルを削除しない。完全な走査になって初めて、紐付けの無いファイルが削除される。
    it('keeps the watch file while a real corrupt sidecar makes the scan partial', async () => {
      const bound = await seedSession();
      const corrupt = await seedSession();
      writeFileSync(
        path.join(chatsDir(), `${corrupt}.pr.json`),
        '{not json',
        'utf8',
      );
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      expect(stored()?.lastBoundAt).toBeDefined();

      // The only binder unbinds, but the corrupt sidecar keeps the scan partial:
      // absence is unknown, so the file must survive.
      // 日本語: 唯一の紐付け元が紐付けを外すが、壊れたサイドカーのせいで走査は部分的なまま:
      // 不在かどうか分からないので、ファイルは残らなければならない。
      unbind(bound);
      const partial = await drain();
      expect(partial.deleted).toBe(0);
      expect(storedRead().kind).toBe('state');
      expect(admissions).toHaveLength(0);

      // Once the corrupt sidecar is a readable tombstone the scan is complete
      // and the unbound file is deleted.
      // 日本語: 壊れたサイドカーが読める墓標（tombstone）になれば走査は完全になり、
      // 紐付けの無いファイルは削除される。
      unbind(corrupt);
      const complete = await drain();
      expect(complete.deleted).toBe(1);
      expect(storedRead().kind).toBe('absent');
    });

    // 【補足】クラッシュ窓（受付後・記録書き込み前）の障害: 受付は済んだが記録に失敗した場合、
    // in-flight マーク（admitted: true）が残り、次のティックでは再受付せずに記録の書き込みだけを再試行する。
    it('retries only the recording write after a real EACCES at the crash window', async () => {
      await seedSession();
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'failing' });
      await observe();
      expect(stored()?.pending).toHaveLength(2);

      // The disk becomes unwritable between the admission and the recording
      // write: a real EACCES, not a mocked store.
      // 日本語: 受付と記録書き込みの間でディスクが書き込み不能になる: モックのストアではなく本物の EACCES。
      // 【補足】chmod 0o500 でディレクトリを読み取り＋実行のみにし、書き込みを失敗させている。
      beforeAdmit = () => chmodSync(watchDir, 0o500);
      const failed = await drain();
      beforeAdmit = undefined;
      expect(failed.delivered).toBe(2);
      expect(enqueued).toHaveLength(2);
      expect(logs.some((line) => line.includes('recording write failed'))).toBe(
        true,
      );
      expect(stored()?.pending).toHaveLength(2);
      expect(stored()?.delivered ?? []).toHaveLength(0);
      expect([...drainState.inFlight.values()].every((m) => m.admitted)).toBe(
        true,
      );

      chmodSync(watchDir, 0o700);
      const retried = await drain();
      expect(retried.delivered).toBe(0);
      expect(enqueued).toHaveLength(2);
      expect(admissions).toHaveLength(2);
      expect(drainState.inFlight.size).toBe(0);
      expect(stored()?.pending).toBeUndefined();
      expect(stored()?.delivered).toHaveLength(2);
    });

    // 【補足】自己 push の抑止: autofix-pr の台帳（pushedShas）に新しい head が載っているセッションには
    // その head_change を送らず、次の紐付け先へ回す。CI 失敗は抑止しない。実際に git リポジトリと
    // worktree を作り、本物の状態ファイルを書いて検証する。
    it('suppresses a self-pushed head against a real autofix-pr ledger', async () => {
      git(ws, 'init', '--quiet');
      git(ws, 'config', 'user.email', 'scenario@example.com');
      git(ws, 'config', 'user.name', 'Scenario');
      writeFileSync(path.join(ws, 'README.md'), 'scenario\n', 'utf8');
      git(ws, 'add', 'README.md');
      git(ws, 'commit', '--quiet', '-m', 'seed');
      const worktree = path.join(root, 'watch-worktree');
      git(
        ws,
        'worktree',
        'add',
        '--quiet',
        '-b',
        `qwen-autofix/pr-${PR}`,
        worktree,
      );

      const pusher = await seedSession({
        mtime: new Date('2026-11-08T02:00:00.000Z'),
      });
      const other = await seedSession({
        mtime: new Date('2026-11-08T00:00:00.000Z'),
      });
      const statePath = autofixPrPaths(worktree, PR).statePath;
      mkdirSync(path.dirname(statePath), { recursive: true });
      writeState(statePath, {
        version: 1,
        sessionId: pusher,
        host: 'github.com',
        owner: 'acme',
        repo: 'widgets',
        prNumber: PR,
        remote: 'origin',
        pushTarget: 'origin',
        headRefName: 'feature',
        baseRefName: 'main',
        branch: `qwen-autofix/pr-${PR}`,
        worktreePath: worktree,
        viewer: 'pusher',
        prAuthor: 'author',
        lastKnownHeadSha: HEAD_A,
        pushedShas: [HEAD_B],
        handledCommentIds: [],
        postedCommentIds: [],
      });
      drainDeps.readPushedHeads = ledgerHeads;

      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'failing' });
      await observe();
      expect((await drain()).delivered).toBe(2);
      expect(admissions).toHaveLength(2);
      const headChange = admissions.find((a) =>
        a.text.includes('head changed'),
      );
      const ciFailure = admissions.find((a) => a.text.includes('CI failing'));
      // The pusher's own head change goes to the next binder; the CI failure
      // is never suppressed by authorship.
      // 日本語: push した本人の head 変更は次の紐付け元へ行く。CI 失敗が作成者を理由に抑止されることはない。
      expect(headChange?.sessionId).toBe(other);
      expect(ciFailure?.sessionId).toBe(pusher);
      expect(
        logs.some((line) => line.includes('self-pushed head suppressed')),
      ).toBe(true);
    });

    // 【補足】マージ済み（MERGED）の PR は状態変化を配信した後、観測対象から外れ gh を呼ばなくなる。
    it('stops viewing a merged PR once its state change is delivered', async () => {
      await seedSession();
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_A, { state: 'MERGED' });
      await observe();
      expect((await drain()).delivered).toBe(1);
      expect(admissions[0]?.text).toContain('PR merged');
      const calls = ghCalls().length;
      expect((await observe()).observed).toBe(0);
      expect(ghCalls()).toHaveLength(calls);
      expect((await drain()).delivered).toBe(0);
    });

    // 【補足】休眠セッション（live: false）への配信: 復元（wakeSession）はティック外で非同期に進み、
    // 復元完了後に本物の受付経路で配信され、復元で得たクライアントは release される。
    it('restores a dormant recipient off-tick and admits through the real path', async () => {
      const sessionId = await seedSession({ live: false });
      let released = 0;
      let openGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      drainDeps.wakeSession = () =>
        gate.then(() => ({
          kind: 'restored' as const,
          release: async () => {
            released += 1;
          },
        }));
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'passing' });
      await observe();
      // A restore still in flight never lengthens the tick: it returns with the
      // entry pending and nothing admitted.
      // 日本語: 処理中の復元がティックを長引かせることはない: ティックはエントリを保留のまま、
      // 何も受け付けずに返る。
      const tick = await drain();
      expect(tick.delivered).toBe(0);
      expect(admissions).toHaveLength(0);
      expect(drainState.restoring.size).toBe(1);
      expect(stored()?.pending).toHaveLength(1);
      openGate();
      await vi.waitFor(() => {
        expect(drainState.restoring.size).toBe(0);
        expect(enqueued).toHaveLength(1);
      });
      expect(released).toBe(1);
      expect(admissions).toHaveLength(1);
      expect(admissions[0]?.sessionId).toBe(sessionId);
      expect(admissions[0]?.text).toContain('head changed');
      expect(stored()?.pending).toBeUndefined();
      expect(stored()?.delivered).toHaveLength(1);
    });

    // 【補足】同じ PR を 2 つのワークスペースのセッションが紐付けていても、受信者は daemon 全体で
    // 1 人（最も最近のもの）に決まり、gh の取得も PR ごとに 1 回で済む。
    it('resolves one recipient across two real workspaces, not one per workspace', async () => {
      const second = addWorkspace();
      const older = await seedSession({
        mtime: new Date('2026-11-08T00:00:00.000Z'),
      });
      const newer = await seedSession({
        cwd: second,
        mtime: new Date('2026-11-08T02:00:00.000Z'),
      });
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      // One view per PR per tick even though two workspaces bind it.
      // 日本語: 2 つのワークスペースが紐付けていても、1 ティックにつき PR ごとに view は 1 回。
      expect(ghCalls()).toHaveLength(1);
      writeView(HEAD_B, { checks: 'failing' });
      await observe();
      expect((await drain()).delivered).toBe(2);
      expect(enqueued).toHaveLength(2);
      // Both transitions go to the single most-recent binder across the daemon.
      // 日本語: 両方の遷移が daemon 全体で最も最近の紐付け元 1 人に届く。
      expect(admissions.every((a) => a.sessionId === newer)).toBe(true);
      expect(admissions.some((a) => a.sessionId === older)).toBe(false);
      expect(ghCalls()).toHaveLength(2);
    });

    // 【補足】プロセス内でドレイン状態だけを失った場合: 冪等性リングが温かいままなので、
    // 再受付は重複排除（deduplicated）になり新しいターンは増えない。
    it('deduplicates a re-admission after an in-process drain-state reset', async () => {
      await seedSession();
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'failing' });
      await observe();
      beforeAdmit = () => chmodSync(watchDir, 0o500);
      await drain();
      beforeAdmit = undefined;
      expect(enqueued).toHaveLength(2);
      expect(stored()?.pending).toHaveLength(2);
      chmodSync(watchDir, 0o700);

      // Losing only the drain state (the ring stays warm, as within one
      // process): the still-pending entries are admitted again and the real
      // idempotency ring turns each into a dedupe instead of a second turn.
      // 日本語: ドレイン状態だけを失う（1 プロセス内のようにリングは温かいまま）: まだ保留中のエントリは
      // 再度受け付けられ、本物の冪等性リングがそれぞれを 2 回目のターンではなく重複排除に変える。
      drainState = createPrWatchDrainState();
      const retried = await drain();
      expect(retried.delivered).toBe(2);
      expect(enqueued).toHaveLength(2);
      expect(admissions).toHaveLength(4);
      expect(admissions.slice(2).every((a) => a.deduplicated)).toBe(true);
      expect(stored()?.pending).toBeUndefined();
      expect(stored()?.delivered).toHaveLength(2);
    });

    // 【補足】本当の再起動（リングも消える）では、クラッシュ窓の配信は新しいターンとして再受付される。
    // つまり配信は「少なくとも 1 回（at-least-once）」の保証であることを確認する。
    it('re-admits as a fresh turn after a restart clears the admission ring', async () => {
      await seedSession();
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'failing' });
      await observe();
      beforeAdmit = () => chmodSync(watchDir, 0o500);
      await drain();
      beforeAdmit = undefined;
      expect(enqueued).toHaveLength(2);
      expect(stored()?.pending).toHaveLength(2);
      chmodSync(watchDir, 0o700);

      // A real restart loses BOTH the drain state and the process-global
      // idempotency ring (never persisted). Re-importing the admission module
      // gives the empty ring a new process starts with, so the crash window
      // re-admits as a fresh turn — the design's at-least-once guarantee.
      // 日本語: 本当の再起動ではドレイン状態とプロセス全体の冪等性リング（永続化されない）の両方が失われる。
      // 受付モジュールを import し直すと新しいプロセスが持つ空のリングが得られるので、クラッシュ窓の配信は
      // 新しいターンとして再受付される — 設計上の at-least-once 保証。
      // 【補足】vi.resetModules() はモジュールキャッシュを消し、次の import でモジュールを再評価させる。
      vi.resetModules();
      admitImpl = (await import('../routes/session-prompt-admission.js'))
        .admitSessionPrompt;
      drainState = createPrWatchDrainState();
      const retried = await drain();
      expect(retried.delivered).toBe(2);
      expect(admissions).toHaveLength(4);
      expect(admissions.slice(2).every((a) => !a.deduplicated)).toBe(true);
      expect(enqueued).toHaveLength(4);
      expect(storedRead().kind).toBe('state');
      expect(stored()?.pending).toBeUndefined();
      expect(stored()?.delivered).toHaveLength(2);
    });

    it('skips a non-regular watch entry and still drains the healthy PR', async () => {
      await seedSession();
      // A directory planted under another PR's watch-file name: a real
      // non-regular entry the enumeration must skip without reading it.
      // 日本語: 別の PR のウォッチファイル名の位置にディレクトリを置く: 列挙処理が読まずにスキップ
      // しなければならない、本物の「通常ファイルでない」エントリ。
      mkdirSync(
        prWatchFilePath(watchDir, {
          host: 'github.com',
          repo: REPO,
          number: PR + 1,
        }),
        { recursive: true },
      );
      writeView(HEAD_A, { checks: 'passing' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'failing' });
      await observe();
      expect((await drain()).delivered).toBe(2);
      expect(enqueued).toHaveLength(2);
      expect(logs.some((line) => line.includes('is not a regular file'))).toBe(
        true,
      );
    });

    it('admits a hashed transition key for a long repository name', async () => {
      // GitHub's longest owner (39) plus a long repository name pushes the raw
      // head-change key past the cap, so the observation hashes it; the real
      // admission must still accept the group-suffixed key.
      // 日本語: GitHub で最長の owner（39 文字）と長いリポジトリ名により、生の head 変更キーが上限を超えるので
      // 観測側はキーをハッシュ化する。本物の受付は、ロールグループ付きのキーでも受け付けなければならない。
      const longRepo = `${'a'.repeat(39)}/${'b'.repeat(60)}`;
      const longUrl = `https://github.com/${longRepo}/pull/${PR}`;
      await seedSession({ url: longUrl });
      drainDeps.actionsForEvent = () =>
        new Map([['default', 'Handle %repo% #%pr%']]);
      writeView(HEAD_A, { checks: 'passing', url: longUrl });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'passing', url: longUrl });
      await observe();
      expect((await drain()).delivered).toBe(1);
      expect(admissions).toHaveLength(1);
      expect(admissions[0]?.key.startsWith('pr-state:h:')).toBe(true);
      expect(admissions[0]?.key.length).toBeLessThanOrEqual(200);
      expect(admissions[0]?.text).toContain(longRepo);
      expect(enqueued).toHaveLength(1);
    });

    it('never suppresses a merge conflict by authorship', async () => {
      await seedSession();
      // The ledger names the new head: only head_change may be suppressed.
      // 日本語: 台帳は新しい head を記載している: 抑止されうるのは head_change だけ。
      drainDeps.readPushedHeads = async () => new Set([HEAD_B]);
      writeView(HEAD_A, { checks: 'passing', mergeable: 'MERGEABLE' });
      await observe();
      await drain();
      writeView(HEAD_B, { checks: 'passing', mergeable: 'CONFLICTING' });
      await observe();
      expect(stored()?.pending).toHaveLength(2);
      await drain();
      // The conflict reaches the binder. The self-pushed head change has no
      // eligible candidate left, so a complete scan drops it with a log line
      // instead of rewriting it every tick for the whole age horizon.
      // 日本語: コンフリクトは紐付け元に届く。自己 push の head 変更には適格な候補が残っていないので、
      // 完全な走査ではそれを、保留期限いっぱいまで毎ティック書き直すのではなく、ログを出して破棄する。
      expect(admissions).toHaveLength(1);
      expect(admissions[0]?.text).toContain('merge conflict detected');
      expect(enqueued).toHaveLength(1);
      expect(storedRead().kind).toBe('state');
      expect(stored()?.pending).toBeUndefined();
      expect(
        logs.some((line) => line.includes('dropping on complete scan')),
      ).toBe(true);
    });

    // 【補足】信頼されていない（untrusted）primary ワークスペースの受信者にも配信される
    // （primary は受信者の信頼ゲートの対象外）。
    it('delivers to a recipient in an untrusted primary workspace', async () => {
      const primaryWs = addWorkspace({ trusted: false, primary: true });
      const sessionId = await seedSession({ cwd: primaryWs });
      // Seed through the real store: the drain itself runs no gh, so the
      // untrusted primary's credential-free view path is not exercised here.
      // 日本語: 本物のストア経由で投入する: ドレイン自体は gh を実行しないので、信頼されていない primary の
      // 認証情報なしの view 経路はここでは検証されない。
      writePrWatchStateSync(
        watchDir,
        { host: 'github.com', repo: REPO, number: PR },
        {
          pr: { host: 'github.com', repo: REPO, number: PR },
          observedAt: new Date().toISOString(),
          state: 'open',
          headSha: HEAD_A,
          checks: 'passing',
          pending: [
            {
              type: 'ci_failure',
              key: 'pr-state:untrusted-primary:ci_failure',
              summary: 'CI failing',
              detectedAt: new Date().toISOString(),
            },
          ],
        },
      );
      expect((await drain()).delivered).toBe(1);
      expect(admissions).toHaveLength(1);
      expect(admissions[0]?.sessionId).toBe(sessionId);
      expect(enqueued).toHaveLength(1);
      expect(stored()?.pending).toBeUndefined();
    });
  },
);
