/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションが worktree（git worktree、またはフックで作られた作業ディレクトリ）に
// 「入る（enter）・出る（leave / exit）・再開時に戻る（restore）・別 worktree へ引き継ぐ（handoff）」一連の処理を、
// 本物の git リポジトリと一時ディレクトリを使って端から端まで検証する統合テスト（モックは障害注入にだけ使う）。
// 主な検証対象:
// - services/worktreeSessionService.ts（prepare / enter / leave / restore / finalize）
// - services/worktree-owner-state.ts（所有者メタデータ qwen-worktree.json の読み書き）
// - services/worktreeService.ts（サブエージェント用 worktree の作成・削除・期限切れ掃除）
// - tools/enter-worktree.ts / tools/exitWorktree.ts（LLM が呼び出すツール本体）
// 【補足】頻出用語:
// - lifecycle 'owner' / 'attached': owner は自分で作成した worktree（退出時に削除してよい）、
//   attached は既存 worktree に入っただけ（削除権限なし。退出は keep のみ）。
// - 所有者メタデータ（owner ファイル）: Git worktree では checkout から見えない私有 Git ディレクトリ
//   （例: .git/worktrees/<名前>/qwen-worktree.json）に、非 Git のフック製ディレクトリではルート直下の
//   隠しファイル .qwen-worktree.json に置く。「どのセッションが所有しているか」の唯一の永続的な証拠。
// - transcript（JSONL）: セッション記録ファイル。type: 'worktree-state' エントリに現在の worktree 状態を書き、
//   再開（resume）時にそれを読んで restore する。restore の結果は 'restored'（worktree に戻れた）/
//   'fallback'（元プロジェクトに戻った）/ 'failed'（証拠を残したまま中断）の 3 種類。
// - pendingExit: 退出処理の途中であることを示す印。pendingOwnerReleasePath: 前の worktree の所有権解放が
//   まだ済んでいない（引き継ぎの「負債」が残っている）ことを示すパス。
// - 予約（reservation）: 作成・削除中のパスに他セッション / 他プロセスが触れないようにするファイルロック
//   （proper-lockfile ライブラリを使用。services/worktree/creationReservation.ts）。
// 【補足】全体を通した設計方針: クラッシュや I/O 失敗が起きても所有権の証拠（owner ファイル・JSONL）を
// 失わない（fail closed: 判断できないときは安全側に倒して何も消さない）こと、そして他セッションの
// worktree やユーザーの未保存作業を誤って削除しないことを、多数の異常系で確かめている。
import { ENV_CONFIG_DIR } from "../config/brand.js";

import * as fs from 'node:fs/promises';
import nativeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND_NAME } from '../config/brand.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { Entry } from '../protocol/transcript/entry.js';
import { TranscriptStore } from '../services/transcript/store.js';
import type { TranscriptWriterHandle } from '../services/transcript/writer-handle.js';
import { getSessionTranscriptPath } from '../services/transcript-paths.js';
import {
  cleanupStaleAgentWorktrees,
  createAgentWorktree,
  removeAgentWorktree,
} from '../services/worktreeService.js';
import { currentCwdForTest, resetForTest } from '../utils/Shell.js';
import { resolveAgentWorktreeProjectRoot } from '../agents/run-agent.js';
import {
  claimWorktreeOwnership,
  readWorktreeOwnerState,
} from '../services/worktree-owner-state.js';
import { EnterWorktreeTool } from './enter-worktree.js';
import { ExitWorktreeTool } from './exitWorktree.js';
import { ShellTool } from './shell.js';
import {
  worktreeSessionService,
  toTranscriptWorktreeSession,
  releasePersistedWorktreeSessionOwnership,
} from '../services/worktreeSessionService.js';
import {
  resolveTranscriptSessionById,
  listTranscriptSessions,
} from '../services/transcriptSessionService.js';
import { TranscriptRepository } from '../services/transcript/repository.js';
// 【補足】同じモジュールを `import * as X`（名前空間インポート）でも読み込んでいるのは、
// vi.spyOn(X, '関数名') でエクスポート関数を差し替えて障害を注入するため。
import * as worktreeService from '../services/worktreeService.js';
import * as worktreeOwnerState from '../services/worktree-owner-state.js';
import { FileHistoryManager } from '../file-history/file-history.js';
import { resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { withWorktreeReservation } from '../services/worktree/creationReservation.js';
import * as worktreeReservation from '../services/worktree/creationReservation.js';
import { Storage } from '../config/storage.js';
import { SessionStateStore } from '../services/session-state-store.js';
import { resolveSelectedTranscriptSession } from '../services/worktree-discovery.js';
import { migrateLegacyWorktreeTranscript } from '../services/legacyWorktreeTranscriptMigration.js';

// 【補足】worktree への enter は process.chdir() でプロセスのカレントディレクトリを変えることがあるため、
// 各テスト後に元へ戻せるよう起動時の値を保存しておく。
const ORIGINAL_PROCESS_CWD = process.cwd();

describe('worktree session runtime integration', () => {
  // 【補足】各テストで共有する状態。tempRoot は一時ディレクトリ、repoRoot はその中に作る git リポジトリ
  // （テストによっては別パスに差し替える）、configHome は transcript の保存先ルート。
  // store / writer は createRuntime() が作る transcript 書き込み口で、afterEach で必ず閉じる。
  let tempRoot: string;
  let repoRoot: string;
  let configHome: string;
  let store: TranscriptStore | undefined;
  let writer: TranscriptWriterHandle | undefined;

  // 【補足】毎テスト、まっさらな一時ディレクトリに git リポジトリ（main ブランチ、README.md を 1 コミット）を作り、
  // そこを cwd にする。realpath() で macOS の /var → /private/var のようなシンボリックリンクを解決し、
  // 実装側が返す正規化済みパスと比較できるようにしている。resetForTest() は utils/Shell.js が保持する
  // シェル用 cwd をリセットするテスト用関数。
  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'worktree-runtime-integration-'),
    );
    tempRoot = await fs.realpath(tempRoot);
    repoRoot = path.join(tempRoot, 'repo');
    configHome = path.join(tempRoot, 'config');
    await fs.mkdir(repoRoot, { recursive: true });
    repoRoot = await fs.realpath(repoRoot);
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    await fs.writeFile(path.join(repoRoot, 'README.md'), '# fixture\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoRoot });
    execFileSync('git',
      [
        '-c',
        'user.name=Test User',
        '-c',
        'user.email=test-user@example.com',
        'commit',
        '-m',
        'initial',
      ],
      { cwd: repoRoot, stdio: 'ignore' },
    );

    process.chdir(repoRoot);
    resetForTest(repoRoot);
  });

  // 【補足】後片付け。多くのテストは CommonJS 側の fs オブジェクト（nativeFs.promises）の関数をスパイで差し替え、
  // syncBuiltinESMExports() で ESM 側（`node:fs/promises` の import）にも反映させている。
  // restoreAllMocks() で元に戻した後にも同期し直さないと、ESM 側に差し替え後の関数が残ってしまう。
  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    if (writer) {
      await writer.close().catch(() => undefined);
      writer = undefined;
    }
    if (store) {
      await store.close().catch(() => undefined);
      store = undefined;
    }
    process.chdir(ORIGINAL_PROCESS_CWD);
    resetForTest(ORIGINAL_PROCESS_CWD);
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  // 【補足】1 セッション分の実行環境を組み立てるヘルパー。
  // 1. transcript（JSONL）の保存パスを決め、TranscriptStore から書き込み口（writer）を取得する
  //    （flushIntervalMs: 0 で即時書き込みにし、テストから直後にファイルを読めるようにする）。
  // 2. makeFakeConfig() でテスト用 Config を作る。acpMode は 1 プロセスで複数セッションを扱う ACP モードか、
  //    enableHooks はフック（CwdChanged など）を有効にするか。
  // 3. registerSessionRuntimeBinding() で Config と writer を結びつける。実運用では CLI 側がこの結線を行い、
  //    worktree 状態の記録（recordWorktreeState）が transcript に流れるようになる。
  // 引数はすべて省略可能（TypeScript のデフォルト引数。前の引数の値を後の引数のデフォルトに使える）。
  async function createRuntime(
    sessionId: string = randomUUID(),
    acpMode = false,
    transcriptProjectRoot = repoRoot,
    enableHooks = acpMode,
  ) {
    const homeTranscriptPath = getSessionTranscriptPath(
      transcriptProjectRoot,
      sessionId,
      configHome,
    );
    store = new TranscriptStore({
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    writer = await store.acquireSessionWriter({
      filePath: homeTranscriptPath,
      sessionId,
      cwd: repoRoot,
      gitBranch: 'main',
      entrypoint: 'cli',
      version: 'integration-test',
    });
    const activeWriter = writer;
    const config = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
      transcriptStore: store,
      acpMode,
      enableHooks,
    });
    config.registerSessionRuntimeBinding({
      getTranscriptPath: () => activeWriter.getSessionFilePath(),
      refreshRuntimeContext: async () => undefined,
      synchronizeWorktreeRuntimeState: (state) =>
        activeWriter.synchronizeWorktreeRuntimeState(state),
      recordWorktreeState: async (state) => {
        await activeWriter.recordWorktreeState(state);
      },
    });
    return { config, homeTranscriptPath, sessionId };
  }

  // 【補足】projectRoot の中に「別の git リポジトリ（nested）」を作り、その linked worktree を target に作るヘルパー。
  // 外側プロジェクトとは無関係なリポジトリの worktree に入る / 誤認しないケースの検証に使う。
  async function createNestedCheckout(projectRoot: string, target: string) {
    const nestedRepo = path.join(projectRoot, 'nested');
    await fs.mkdir(nestedRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: nestedRepo,
      stdio: 'ignore',
    });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test User',
        '-c',
        'user.email=test-user@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'initial',
      ],
      { cwd: nestedRepo, stdio: 'ignore' },
    );
    execFileSync('git', ['worktree', 'add', '--detach', target, 'HEAD'], {
      cwd: nestedRepo,
      stdio: 'ignore',
    });
    return nestedRepo;
  }

  // 【補足】owner ファイルの書き込み途中（writeFile / sync / close のいずれか）で I/O エラー（EIO）が起きたとき、
  // enter が「所有権を検証できない」として失敗し、中途半端な owner が残らず（not-owned）、cwd も transcript も
  // 変わらないことを確認する。中途半端な owner が残ると、誰も所有していないのに削除も再利用もできない worktree になる。
  // モックの意図: fs.promises.open を包み、owner ファイルを 'wx'（存在すれば失敗する排他新規作成）で開いたときだけ、
  // 返したファイルハンドルの該当メソッドを失敗させる。writeFile は '{' だけ書いて壊れた JSON を残すケースも再現する。
  // it.each は配列の各要素でテストを繰り返す（タイトルの %s に値が入る）。`as const` で要素をリテラル型に固定している。
  it.each(['writeFile', 'sync', 'close'] as const)(
    'does not leave an owner after a partial metadata %s failure',
    async (failurePoint) => {
      const { config, homeTranscriptPath, sessionId } = await createRuntime(
        undefined,
        true,
      );
      await writer!.recordWorktreeState(null);
      await writer!.flush();
      const prepared = await worktreeSessionService.prepare(
        { sessionId },
        {
          kind: 'create',
          name: 'failed-claim',
          originalCwd: repoRoot,
          projectRoot: repoRoot,
          options: { baseRef: 'head' },
        },
      );
      const open = fs.open;
      vi.spyOn(nativeFs.promises, 'open').mockImplementation(
        async (...args) => {
          const handle = await open(...args);
          if (
            String(args[0]).endsWith('qwen-worktree.json') &&
            args[1] === 'wx'
          ) {
            const close = handle.close.bind(handle);
            const writeFile = handle.writeFile.bind(handle);
            vi.spyOn(handle, failurePoint).mockImplementation(async () => {
              if (failurePoint === 'writeFile') await writeFile('{', 'utf8');
              if (failurePoint === 'close') await close();
              throw Object.assign(new Error('owner metadata I/O failure'), {
                code: 'EIO',
              });
            });
          }
          return handle;
        },
      );
      syncBuiltinESMExports();

      await expect(
        worktreeSessionService.enter(
          {
            config,
            sessionId,
            phase: 'runtime',
            recordWorktreeState: (...args) =>
              writer!.recordWorktreeState(...args),
          },
          prepared,
        ),
      ).rejects.toThrow('Cannot verify worktree ownership');

      expect(
        await worktreeOwnerState.inspectWorktreeOwnership(
          prepared.settings.path,
          sessionId,
        ),
      ).toBe('not-owned');
      expect(config.getWorkingDir()).toBe(repoRoot);
      const index = await store!.repository().loadIndex(homeTranscriptPath);
      expect(index!.metadata.worktreeSessions.get(sessionId)).toBeNull();
    },
  );

  // 【補足】owner ファイルの sync が失敗し、さらにその後始末（unlink）も EACCES で失敗する二重障害のケース。
  // 書きかけの owner を消せない以上「無かったこと」にはできないため、enter は警告（checkout retained）付きで成功扱いとし、
  // transcript に owner として記録する。これにより後で restore したとき所有権を回収できる（証拠を孤立させない）。
  it('retains ownership recovery evidence when failed metadata writes cannot be cleaned up', async () => {
    const { config, homeTranscriptPath, sessionId } = await createRuntime(
      undefined,
      true,
    );
    const prepared = await worktreeSessionService.prepare(
      { sessionId },
      {
        kind: 'create',
        name: 'retained-claim',
        originalCwd: repoRoot,
        projectRoot: repoRoot,
        options: { baseRef: 'head' },
      },
    );
    const open = fs.open;
    const unlink = fs.unlink;
    vi.spyOn(nativeFs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('qwen-worktree.json') && args[1] === 'wx') {
        vi.spyOn(handle, 'sync').mockRejectedValue(
          Object.assign(new Error('owner sync failed'), { code: 'EIO' }),
        );
      }
      return handle;
    });
    vi.spyOn(nativeFs.promises, 'unlink').mockImplementation(async (file) => {
      if (String(file).endsWith('qwen-worktree.json')) {
        throw Object.assign(new Error('owner cleanup denied'), {
          code: 'EACCES',
        });
      }
      return unlink(file);
    });
    syncBuiltinESMExports();

    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        prepared,
      ),
    ).resolves.toMatchObject({
      worktreeCwd: prepared.settings.worktreeCwd,
      entryWarning: expect.stringMatching(/checkout retained/i),
    });

    const index = await store!.repository().loadIndex(homeTranscriptPath);
    const state = index!.metadata.worktreeSessions.get(sessionId);
    expect(state).toMatchObject({
      worktreePath: prepared.settings.path,
      sessionId,
      lifecycle: 'owner',
    });
    expect(config.getWorkingDir()).toBe(prepared.settings.worktreeCwd);
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await expect(
      worktreeSessionService.restore(
        {
          config,
          sessionId,
          phase: 'restore',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        state!,
      ),
    ).resolves.toMatchObject({
      status: 'restored',
      settings: { lifecycle: 'owner' },
    });
  });

  // 【補足】プロセスが本当にクラッシュした場合の回復テスト。
  // 1. spawnSync で子プロセス（tsx で TypeScript ソースを直接実行）を起動し、テンプレート文字列内のスクリプトで
  //    worktree への enter を実行させる。
  // 2. owner ファイル作成の直前（before-claim）または close 直後（after-claim）に自分自身へ SIGKILL を送る。
  //    同一プロセス内で例外を投げるだけだと catch の補償処理が走ってしまい、本物のクラッシュ窓を再現できないため。
  //    SIGKILL の前にロックファイルの更新時刻を 0 にし、予約ロックを「期限切れ」に見せて回復側が待たずに済むようにする。
  // 3. 親プロセスで同じセッションを再開し、transcript に残った状態から restore する。
  //    before-claim は owner ファイルが無いので attached、after-claim は owner として戻れることを確認し、
  //    最後に keep で抜けると owner ファイルが消えることまで確かめる。
  it.each(['before-claim', 'after-claim'] as const)(
    'recovers the checkout after a process dies %s without losing ownership evidence',
    async (crashPoint) => {
      const sessionId = randomUUID();
      const transcriptPath = getSessionTranscriptPath(
        repoRoot,
        sessionId,
        configHome,
      );
      const source = new URL('../', import.meta.url).href;
      // 在真实 owner 文件的创建/落盘边界杀死独立进程，避免 catch 补偿掩盖崩溃窗口。
      // 本物の owner ファイルの作成 / ディスク書き込みの境目で別プロセスを強制終了させる。
      // catch による補償処理でクラッシュの窓が隠れてしまうのを避けるため。
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          createRequire(import.meta.url).resolve('tsx'),
          '--input-type=module',
          '-e',
          `
          import fs from 'node:fs';
          import { createRequire, syncBuiltinESMExports } from 'node:module';
          import { makeFakeConfig } from ${JSON.stringify(source + 'test-utils/config.ts')};
          import { TranscriptStore } from ${JSON.stringify(source + 'services/transcript/store.ts')};
          import { worktreeSessionService } from ${JSON.stringify(source + 'services/worktreeSessionService.ts')};
          const project = ${JSON.stringify(repoRoot)};
          const sessionId = ${JSON.stringify(sessionId)};
          const store = new TranscriptStore({coordinatorOptions: {flushIntervalMs: 0}});
          const writer = await store.acquireSessionWriter({
            filePath: ${JSON.stringify(transcriptPath)}, sessionId, cwd: project,
            entrypoint: 'cli', gitBranch: 'main',
          });
          await writer.recordWorktreeState(null);
          await writer.flush();
          const config = makeFakeConfig({sessionId, targetDir: project, cwd: project, acpMode: true, transcriptStore: store});
          config.registerSessionRuntimeBinding({
            getTranscriptPath: () => writer.getSessionFilePath(),
            synchronizeWorktreeRuntimeState: state => writer.synchronizeWorktreeRuntimeState(state),
          });
          const prepared = await worktreeSessionService.prepare({sessionId}, {
            kind: 'create', name: 'crash-entry', originalCwd: project, projectRoot: project,
            options: {baseRef: 'head'},
          });
          const open = fs.promises.open;
          const crash = () => {
            // 模拟异常退出后已过租期；不让恢复测试真实等待一分钟。
            const { getLocks } = createRequire(${JSON.stringify(import.meta.url)})('proper-lockfile/lib/lockfile.js');
            for (const lockPath of Object.keys(getLocks())) fs.utimesSync(lockPath + '.lock', 0, 0);
            process.kill(process.pid, 'SIGKILL');
          };
          fs.promises.open = async (...args) => {
            const isOwner = String(args[0]).endsWith('qwen-worktree.json') && args[1] === 'wx';
            if (isOwner && ${JSON.stringify(crashPoint)} === 'before-claim') crash();
            const handle = await open(...args);
            if (isOwner) {
              const close = handle.close.bind(handle);
              handle.close = async () => {
                await close();
                crash();
              };
            }
            return handle;
          };
          syncBuiltinESMExports();
          await worktreeSessionService.enter({config, sessionId, phase: 'runtime',
            recordWorktreeState: (...args) => writer.recordWorktreeState(...args)}, prepared);
        `,
        ],
        { cwd: repoRoot, encoding: 'utf8', timeout: 20_000 },
      );
      expect(child).toMatchObject({ signal: 'SIGKILL' });

      const { config } = await createRuntime(sessionId, true);
      try {
        const index = await store!.repository().loadIndex(transcriptPath);
        const persisted = index!.metadata.worktreeSessions.get(sessionId);
        expect(persisted).toMatchObject({
          worktreePath: path.join(
            repoRoot,
            '.qwen',
            'worktrees',
            'crash-entry',
          ),
          sessionId,
        });
        const restored = await worktreeSessionService.restore(
          {
            config,
            sessionId,
            phase: 'restore',
            recordWorktreeState: (...args) =>
              writer!.recordWorktreeState(...args),
          },
          persisted!,
        );
        expect(restored).toMatchObject({
          status: 'restored',
          settings: {
            lifecycle: crashPoint === 'after-claim' ? 'owner' : 'attached',
          },
        });
        await worktreeSessionService.leave(
          {
            config,
            sessionId,
            phase: 'runtime',
            recordWorktreeState: (...args) =>
              writer!.recordWorktreeState(...args),
          },
          { action: 'keep' },
        );
        expect(
          await readWorktreeOwnerState(persisted!.worktreePath),
        ).toBeNull();
      } finally {
        await config.dispose();
      }
    },
  );

  it.each([
    'repository',
    'subdirectory',
    'non-git',
    'legacy-subdirectory',
  ] as const)(
    // 【補足】外側プロジェクトとは別のリポジトリ（nested）の worktree に EnterWorktreeTool で path 指定して入り、
    // keep で出た後、記録した状態から restore で再び戻れることを確認する。プロジェクト側の形態を 4 通り変える:
    // repository（git リポジトリ直下）/ subdirectory（リポジトリ内のサブディレクトリ）/ non-git（git 管理外）/
    // legacy-subdirectory（worktreeCwd を持たない旧形式の記録）。いずれも attached として戻り、
    // transcript のパスはホーム側のまま変わらないこと。
    'restores a nested repository checkout entered from a %s project',
    async (projectKind) => {
      if (projectKind !== 'repository') {
        repoRoot =
          projectKind === 'non-git'
            ? path.join(tempRoot, 'workspace')
            : path.join(repoRoot, 'apps');
        await fs.mkdir(repoRoot);
      }
      const target = path.join(tempRoot, 'nested-checkout');
      await createNestedCheckout(repoRoot, target);
      if (projectKind === 'legacy-subdirectory') {
        // 即使目标巧合地存在同名目录，也不能套用外层仓库的相对路径。
        // 移動先にたまたま同名のディレクトリ（apps）があっても、外側リポジトリでの相対パスを当てはめてはいけない。
        await fs.mkdir(path.join(target, 'apps'));
      }
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      try {
        const entered = await new EnterWorktreeTool(config)
          .build({ path: target })
          .execute(new AbortController().signal);
        expect(entered.error).toBeUndefined();
        expect(config.getWorkingDir()).toBe(target);
        const state = toTranscriptWorktreeSession(
          config.getWorktreeSettings()!,
          sessionId,
        );
        if (projectKind === 'legacy-subdirectory') delete state.worktreeCwd;
        const context = {
          config,
          sessionId,
          phase: 'runtime' as const,
          recordWorktreeState: (
            ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
          ) => writer!.recordWorktreeState(...args),
        };
        await worktreeSessionService.leave(context, { action: 'keep' });
        const restored = await worktreeSessionService.restore(
          { ...context, phase: 'restore' },
          state,
        );
        expect(restored).toMatchObject({ status: 'restored' });
        expect(config.getWorktreeSettings()).toMatchObject({
          originalCwd: repoRoot,
          worktreeCwd: target,
          lifecycle: 'attached',
        });
        expect(writer!.getSessionFilePath()).toBe(homeTranscriptPath);
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】前の checkout（previous）の所有権解放が保留（pendingOwnerReleasePath）のまま記録された attached 状態を
  // restore すると、その過程で previous の owner が解放され、保留フィールドも消える（引き継ぎ負債が清算される）ことを確認。
  it('settles a nested repository owner handoff when restoring an attached checkout', async () => {
    const previous = path.join(tempRoot, 'previous');
    const target = path.join(tempRoot, 'target');
    const nestedRepo = await createNestedCheckout(repoRoot, previous);
    execFileSync('git', ['worktree', 'add', '--detach', target, 'HEAD'], {
      cwd: nestedRepo,
      stdio: 'ignore',
    });
    const { config, sessionId } = await createRuntime();
    try {
      await claimWorktreeOwnership(previous, sessionId);
      const result = await worktreeSessionService.restore(
        {
          config,
          sessionId,
          phase: 'restore',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        {
          sessionId,
          originalCwd: repoRoot,
          worktreeName: 'target',
          worktreePath: target,
          worktreeCwd: target,
          lifecycle: 'attached',
          enteredExisting: true,
          pendingOwnerReleasePath: previous,
        },
      );
      expect(result).toMatchObject({ status: 'restored' });
      expect(await readWorktreeOwnerState(previous)).toBeNull();
      expect(config.getWorktreeSettings()).toMatchObject({
        lifecycle: 'attached',
      });
      expect(
        config.getWorktreeSettings()?.pendingOwnerReleasePath,
      ).toBeUndefined();
    } finally {
      await config.dispose();
    }
  });

  // 【補足】WorktreeCreate フックがシンボリックリンク（alias）のパスを返した場合のワークスペース整理。
  // ワークスペース（WorkspaceContext）は「ツールがアクセスしてよいディレクトリの集合」。worktree を keep で抜けるとき、
  // または別 worktree へ切り替える（switch）とき、旧 checkout とその子（nested）は alias 経由でも実パス経由でも
  // 取り除かれ、ユーザーが追加した extra だけが残ることを確認する。残ると、抜けた worktree を誤って編集できてしまう。
  // createHookAdapter はフック実行部分の差し替え口（本物のフック設定の代わりに、ここで git worktree add と symlink を行う）。
  it.each(['keep', 'switch'] as const)(
    '%s removes an aliased Hook checkout and its children from the runtime workspace',
    async (operation) => {
      const { config, sessionId } = await createRuntime();
      const checkout = path.join(tempRoot, 'hook-checkout');
      const alias = path.join(tempRoot, 'hook-alias');
      const extra = path.join(tempRoot, 'extra');
      await fs.mkdir(extra);
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: (
          ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
        ) => writer!.recordWorktreeState(...args),
      };
      try {
        const prepared = await worktreeSessionService.prepare(
          {
            sessionId,
            createHookAdapter: {
              hasWorktreeCreateHook: () => true,
              executeWorktreeCreateHook: async () => {
                execFileSync(
                  'git',
                  ['worktree', 'add', '--detach', checkout, 'HEAD'],
                  {
                    cwd: repoRoot,
                    stdio: 'ignore',
                  },
                );
                await fs.symlink(checkout, alias, 'dir');
                return { worktreePath: alias };
              },
            },
          },
          {
            kind: 'create',
            name: 'hook-alias',
            originalCwd: repoRoot,
            projectRoot: repoRoot,
          },
        );
        await worktreeSessionService.enter(context, prepared);
        const nested = path.join(checkout, 'nested');
        await fs.mkdir(nested);
        config.getWorkspaceContext().addDirectory(nested);
        config.getWorkspaceContext().addDirectory(extra);

        let expectedCwd = repoRoot;
        if (operation === 'keep') {
          await worktreeSessionService.leave(context, { action: 'keep' });
        } else {
          const next = await worktreeSessionService.prepare(
            { sessionId, activeWorktreeSettings: config.getWorktreeSettings() },
            {
              kind: 'create',
              name: 'next',
              originalCwd: repoRoot,
              projectRoot: repoRoot,
              options: { baseRef: 'head' },
            },
          );
          expectedCwd = (await worktreeSessionService.enter(context, next))
            .worktreeCwd;
        }
        expect(config.getWorkingDir()).toBe(expectedCwd);
        expect(config.getSessionArtifactProjectRoot()).toBe(repoRoot);
        expect(
          [...config.getWorkspaceContext().getDirectories()].sort(),
        ).toEqual([expectedCwd, extra].sort());
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】ユーザーが worktree ディレクトリを手動で rm した後に別 worktree へ切り替えるケース。
  // checkout は消えても Git の登録情報（.git/worktrees/<名前>/）は残っているので、そこにある旧 owner ファイルを
  // 清算（削除）でき、新しい worktree の owner として記録され、保留（pendingOwnerReleasePath）が残らないこと。
  it('settles the registered owner when switching away from a manually deleted checkout', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime(
      undefined,
      true,
    );
    try {
      const entered = await new EnterWorktreeTool(config)
        .build({ name: 'deleted-before-switch' })
        .execute(new AbortController().signal);
      expect(entered.error).toBeUndefined();
      const previous = config.getWorktreeSettings()!;
      const layout = (await resolveGitRepositoryLayout(previous.path))!;
      const ownerPath = path.join(layout.gitDir, 'qwen-worktree.json');
      await fs.rm(previous.path, { recursive: true });

      const prepared = await worktreeSessionService.prepare(
        { sessionId, activeWorktreeSettings: previous },
        {
          kind: 'create',
          name: 'after-deleted-checkout',
          originalCwd: repoRoot,
          projectRoot: repoRoot,
        },
      );
      const next = await worktreeSessionService.enter(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        prepared,
      );
      expect(next.lifecycle).toBe('owner');
      await expect(fs.stat(ownerPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(
        (await readEntries(homeTranscriptPath))
          .filter((entry) => entry.type === 'worktree-state')
          .at(-1)!.worktreeSession,
      ).toMatchObject({ worktreePath: next.path, lifecycle: 'owner' });
      expect(next.pendingOwnerReleasePath).toBeUndefined();
    } finally {
      await config.dispose();
    }
  });

  it.each([
    ['new', 'alias'],
    ['new', 'checkout'],
    ['legacy', 'alias'],
    ['legacy', 'checkout'],
    ['legacy', 'replaced-alias'],
  ] as const)(
    // 【補足】フック製 worktree（alias = シンボリックリンク経由）の記録形式と、何が消されたかの組み合わせで restore を検証。
    // - new 形式（実パスを記録）: alias が消えても実パスで restored。checkout が消えたら fallback し owner を清算。
    // - legacy 形式（alias パスを記録していた旧形式）: alias が無効だと本当の checkout を推測できないため failed とし、
    //   所有権の解放も拒否し、transcript も owner ファイルも一切変えない（証拠を保持して人間の判断に委ねる）。
    //   replaced-alias は alias の場所に無関係な普通のディレクトリが置かれたケース。
    'preserves owner recovery for a %s Hook session after its %s is deleted',
    async (format, removed) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime(
        undefined,
        true,
      );
      const checkout = path.join(tempRoot, 'hook-checkout');
      const alias = path.join(tempRoot, 'hook-alias');
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: (
          ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
        ) => writer!.recordWorktreeState(...args),
      };
      try {
        const prepared = await worktreeSessionService.prepare(
          {
            sessionId,
            createHookAdapter: {
              hasWorktreeCreateHook: () => true,
              executeWorktreeCreateHook: async () => {
                execFileSync(
                  'git',
                  ['worktree', 'add', '--detach', checkout, 'HEAD'],
                  {
                    cwd: repoRoot,
                    stdio: 'ignore',
                  },
                );
                await fs.symlink(checkout, alias, 'dir');
                return { worktreePath: alias };
              },
            },
          },
          {
            kind: 'create',
            name: 'hook-alias',
            originalCwd: repoRoot,
            projectRoot: repoRoot,
          },
        );
        const settings = await worktreeSessionService.enter(context, prepared);
        const state = toTranscriptWorktreeSession(settings, sessionId);
        // 历史记录保存别名和真实 cwd；别名失效时不能猜测根目录并清空证据。
        // 旧形式の記録は alias と実際の cwd を保存している。alias が無効になったとき、
        // ルートディレクトリを推測して証拠を消してしまってはいけない。
        if (format === 'legacy') state.worktreePath = alias;
        await writer!.recordWorktreeState(state);
        const layout = (await resolveGitRepositoryLayout(checkout))!;
        const ownerPath = path.join(layout.gitDir, 'qwen-worktree.json');
        if (removed === 'checkout') await fs.rm(checkout, { recursive: true });
        else {
          await fs.unlink(alias);
          if (removed === 'replaced-alias') await fs.mkdir(alias);
        }
        const before = await fs.readFile(homeTranscriptPath, 'utf8');
        const freshConfig = makeFakeConfig({
          sessionId,
          targetDir: repoRoot,
          cwd: repoRoot,
          acpMode: true,
        });
        try {
          const result = await worktreeSessionService.restore(
            { ...context, config: freshConfig, phase: 'restore' },
            state,
          );
          if (format === 'legacy') {
            expect(result.status).toBe('failed');
            await expect(
              releasePersistedWorktreeSessionOwnership(state, sessionId),
            ).rejects.toThrow(/worktree.*path|checkout.*identity/i);
            expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
            expect(
              JSON.parse(await fs.readFile(ownerPath, 'utf8')),
            ).toMatchObject({ ownerSessionId: sessionId });
          } else {
            expect(state.worktreePath).toBe(checkout);
            expect(result.status).toBe(
              removed === 'alias' ? 'restored' : 'fallback',
            );
            if (removed === 'checkout') {
              await expect(fs.stat(ownerPath)).rejects.toMatchObject({
                code: 'ENOENT',
              });
            } else {
              expect(freshConfig.getWorkingDir()).toBe(checkout);
              expect(await readWorktreeOwnerState(checkout)).toMatchObject({
                ownerSessionId: sessionId,
              });
            }
          }
        } finally {
          await freshConfig.dispose();
        }
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】フック製の linked worktree で、checkout 直下の .git ファイル（本体リポジトリの gitdir を指すポインタ）が
  // 消えた場合。resume（restore）は checkout を Git worktree と確認できないので failed とし、cwd は元のまま・owner は保持。
  // delete（セッション削除時の releasePersistedWorktreeSessionOwnership）は Git 側の登録情報から owner を辿って解放できる。
  // どちらも transcript を書き換えず、checkout 直下に非 Git 用の隠しマーカー（.qwen-worktree.json）を作らないこと。
  it.each(['resume', 'delete'] as const)(
    'preserves registered Hook ownership when %s encounters a missing Git pointer',
    async (operation) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      const checkout = path.join(tempRoot, 'hook-linked-checkout');
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: (
          ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
        ) => writer!.recordWorktreeState(...args),
      };
      try {
        const prepared = await worktreeSessionService.prepare(
          {
            sessionId,
            createHookAdapter: {
              hasWorktreeCreateHook: () => true,
              executeWorktreeCreateHook: async () => {
                execFileSync(
                  'git',
                  ['worktree', 'add', '--detach', checkout, 'HEAD'],
                  { cwd: repoRoot, stdio: 'ignore' },
                );
                return { worktreePath: checkout };
              },
            },
          },
          {
            kind: 'create',
            name: 'hook',
            originalCwd: repoRoot,
            projectRoot: repoRoot,
          },
        );
        const state = toTranscriptWorktreeSession(
          await worktreeSessionService.enter(context, prepared),
          sessionId,
        );
        const layout = (await resolveGitRepositoryLayout(checkout))!;
        const ownerPath = path.join(layout.gitDir, 'qwen-worktree.json');
        await fs.unlink(path.join(checkout, '.git'));
        const before = await fs.readFile(homeTranscriptPath, 'utf8');
        if (operation === 'resume') {
          const freshConfig = makeFakeConfig({
            sessionId,
            targetDir: repoRoot,
            cwd: repoRoot,
            acpMode: true,
          });
          try {
            expect(
              await worktreeSessionService.restore(
                { ...context, config: freshConfig, phase: 'restore' },
                state,
              ),
            ).toMatchObject({ status: 'failed' });
            expect(freshConfig.getWorkingDir()).toBe(repoRoot);
            expect(
              JSON.parse(await fs.readFile(ownerPath, 'utf8')),
            ).toMatchObject({
              ownerSessionId: sessionId,
            });
          } finally {
            await freshConfig.dispose();
          }
        } else {
          await releasePersistedWorktreeSessionOwnership(state, sessionId);
          await expect(fs.stat(ownerPath)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        }
        expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
        await expect(
          fs.stat(path.join(checkout, '.qwen-worktree.json')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】git 管理外のプロジェクトでフック製 worktree（first）に入り、新しい Config で resume した後、
  // 別のフック worktree（second）を作るケース。resume 後の Config から取った値を渡しても、元プロジェクト（repoRoot）が
  // 基準として保たれ、first の所有権は解放され second が owner になることを確認する。
  it('uses the non-Git original project when creating another Hook worktree after resume', async () => {
    repoRoot = path.join(tempRoot, 'non-git-project');
    await fs.mkdir(repoRoot);
    const { config, sessionId } = await createRuntime(undefined, true);
    const first = path.join(tempRoot, 'first-hook');
    const second = path.join(tempRoot, 'second-hook');
    const prepareContext = {
      sessionId,
      createHookAdapter: {
        hasWorktreeCreateHook: () => true,
        executeWorktreeCreateHook: async (name: string) => {
          const worktreePath = name === 'first' ? first : second;
          await fs.mkdir(worktreePath);
          return { worktreePath };
        },
      },
      removeHookAdapter: {
        executeWorktreeRemoveHook: async (worktreePath: string) => {
          await fs.rm(worktreePath, { recursive: true });
          return { status: 'removed' as const };
        },
      },
    };
    const context = {
      config,
      sessionId,
      phase: 'runtime' as const,
      recordWorktreeState: (
        ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
      ) => writer!.recordWorktreeState(...args),
    };
    const freshConfig = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
      acpMode: true,
    });
    try {
      const firstPrepared = await worktreeSessionService.prepare(prepareContext, {
        kind: 'create',
        name: 'first',
        originalCwd: repoRoot,
        projectRoot: repoRoot,
      });
      const state = toTranscriptWorktreeSession(
        await worktreeSessionService.enter(context, firstPrepared),
        sessionId,
      );
      expect(
        await worktreeSessionService.restore(
          { ...context, config: freshConfig, phase: 'restore' },
          state,
        ),
      ).toMatchObject({ status: 'restored' });
      // 即使调用方仍传旧运行根，非 Git Hook 的目录映射也必须以原项目为准。
      // 呼び出し側が古い実行ルートを渡してきても、非 Git フックのディレクトリ対応付けは元プロジェクトを基準にしなければならない。
      const next = await worktreeSessionService.prepare(prepareContext, {
        kind: 'create',
        name: 'second',
        originalCwd: freshConfig.getSessionArtifactProjectRoot(),
        projectRoot: freshConfig.getProjectRoot(),
      });
      await worktreeSessionService.enter(
        { ...context, config: freshConfig },
        next,
      );
      expect(freshConfig.getWorkingDir()).toBe(second);
      expect(freshConfig.getSessionArtifactProjectRoot()).toBe(repoRoot);
      expect(await readWorktreeOwnerState(first)).toBeNull();
      expect(await readWorktreeOwnerState(second)).toMatchObject({
        ownerSessionId: sessionId,
      });
    } finally {
      await freshConfig.dispose();
      await config.dispose();
    }
  });

  // 【補足】フックが `git clone --separate-git-dir` で作った checkout（Git ディレクトリが checkout の外にある）の所有権。
  // owner ファイルは checkout 外の gitDir に置かれるため、checkout が消えても証拠は残る。操作ごとの期待値:
  // - remove（通常のフック削除）: owner を清算し transcript の worktree 状態を null にする。
  // - resume（checkout 消失後）: fallback し、後片付け待ち（pendingExit）として記録を残す。
  // - delete（checkout 消失後）: .git ポインタが無く所有権を検証できないので例外。transcript は変えない。
  // resume / delete とも owner は保持され、.git ポインタを復元すれば、セッション記録に手を加えずに再試行で解放できる。
  it.each(['resume', 'delete', 'remove'] as const)(
    'retains verifiable separate Git ownership during Hook %s',
    async (operation) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime(
        undefined,
        true,
      );
      const checkout = path.join(tempRoot, 'hook-clone');
      const gitDir = path.join(tempRoot, 'hook-private-git');
      const ownerPath = path.join(gitDir, 'qwen-worktree.json');
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: (
          ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
        ) => writer!.recordWorktreeState(...args),
      };
      try {
        const prepared = await worktreeSessionService.prepare(
          {
            sessionId,
            createHookAdapter: {
              hasWorktreeCreateHook: () => true,
              executeWorktreeCreateHook: async () => {
                execFileSync(
                  'git',
                  ['clone', `--separate-git-dir=${gitDir}`, repoRoot, checkout],
                  { cwd: repoRoot, stdio: 'ignore' },
                );
                return { worktreePath: checkout };
              },
            },
          },
          {
            kind: 'create',
            name: 'hook-clone',
            originalCwd: repoRoot,
            projectRoot: repoRoot,
          },
        );
        const settings = await worktreeSessionService.enter(context, prepared);
        const state = toTranscriptWorktreeSession(settings, sessionId);
        if (operation === 'remove') {
          // 正常 Hook 删除不能因 checkout 消失而丢失独立 Git 目录中的 owner。
          // 通常のフック削除で checkout が消えても、独立した Git ディレクトリ内の owner を
          // 置き去りにしてはいけない（ここでは清算されて消えることを確認する）。
          const result = await worktreeSessionService.leave(
            {
              ...context,
              removeHookAdapter: {
                executeWorktreeRemoveHook: async () => {
                  await fs.rm(checkout, { recursive: true });
                  return { status: 'removed' };
                },
              },
            },
            { action: 'remove', force: true },
          );
          expect(result.cleanup).toBeUndefined();
          await expect(fs.stat(ownerPath)).rejects.toMatchObject({
            code: 'ENOENT',
          });
          expect(
            (await readEntries(homeTranscriptPath))
              .filter((entry) => entry.type === 'worktree-state')
              .at(-1)!.worktreeSession,
          ).toBeNull();
          return;
        }

        await fs.rm(checkout, { recursive: true });
        const before = await fs.readFile(homeTranscriptPath, 'utf8');
        if (operation === 'resume') {
          const freshConfig = makeFakeConfig({
            sessionId,
            targetDir: repoRoot,
            cwd: repoRoot,
            acpMode: true,
          });
          try {
            expect(
              await worktreeSessionService.restore(
                { ...context, config: freshConfig, phase: 'restore' },
                state,
              ),
            ).toMatchObject({
              status: 'fallback',
              pendingCleanup: expect.any(String),
            });
          } finally {
            await freshConfig.dispose();
          }
        } else {
          await expect(
            releasePersistedWorktreeSessionOwnership(state, sessionId),
          ).rejects.toThrow(/ownership/i);
        }
        if (operation === 'resume') {
          expect(
            (await readEntries(homeTranscriptPath))
              .filter((entry) => entry.type === 'worktree-state')
              .at(-1)!.worktreeSession,
          ).toMatchObject({ pendingExit: true, worktreePath: checkout });
        } else {
          expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
        }
        expect(JSON.parse(await fs.readFile(ownerPath, 'utf8'))).toMatchObject({
          ownerSessionId: sessionId,
        });
        // 恢复真实 Git 指针后仍可重试结算，不要求新增或手改会话字段。
        // 本物の Git ポインタ（.git ファイル）を戻せば、セッションのフィールドを追加・手修正しなくても清算を再試行できる。
        await fs.mkdir(checkout);
        await fs.writeFile(path.join(checkout, '.git'), `gitdir: ${gitDir}\n`);
        await releasePersistedWorktreeSessionOwnership(state, sessionId);
        await expect(fs.stat(ownerPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】フック製 worktree（linked worktree / clone / 普通のディレクトリ）が外部で削除された後の resume。
  // 1. 実際の JSONL から最新の worktree-state を読み直して restore する、を 2 回繰り返す。
  //    毎回 fallback（元プロジェクトに戻る）となり、後片付けの証拠（pendingCleanup）が残り続けることを確認。
  //    1 回目の fallback で証拠を消してしまうと、2 回目以降に清算できなくなる。
  // 2. fallback 後に記録したメッセージの cwd / gitBranch が元プロジェクトの値になっている（会話は継続できる）。
  // 3. まだ場所を特定できない owner が残っている間は、新たな Enter を拒否し、証拠が上書きされないこと。
  it.each(['linked', 'clone', 'directory'] as const)(
    'continues in the original project after an externally deleted Hook %s without losing cleanup evidence',
    async (kind) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime(
        undefined,
        true,
      );
      const checkout = path.join(tempRoot, 'external-hook');
      if (kind === 'linked') {
        execFileSync('git', ['worktree', 'add', '--detach', checkout], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
      } else if (kind === 'clone') {
        execFileSync('git', ['clone', repoRoot, checkout], { stdio: 'ignore' });
      } else {
        await fs.mkdir(checkout);
      }
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: (
          ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
        ) => writer!.recordWorktreeState(...args),
      };
      const prepared = await worktreeSessionService.prepare(
        {
          sessionId,
          createHookAdapter: {
            hasWorktreeCreateHook: () => true,
            executeWorktreeCreateHook: async () => ({ worktreePath: checkout }),
          },
        },
        {
          kind: 'create',
          name: 'external-hook',
          originalCwd: repoRoot,
          projectRoot: repoRoot,
        },
      );
      await worktreeSessionService.enter(context, prepared);
      if (kind === 'linked') {
        execFileSync('git', ['worktree', 'remove', '--force', checkout], {
          cwd: repoRoot,
        });
      } else {
        await fs.rm(checkout, { recursive: true });
      }
      const freshConfig = makeFakeConfig({
        sessionId,
        targetDir: repoRoot,
        cwd: repoRoot,
        acpMode: true,
        transcriptStore: store,
      });
      freshConfig.registerSessionRuntimeBinding({
        getTranscriptPath: () => homeTranscriptPath,
        refreshRuntimeContext: async () => undefined,
        recordWorktreeState: context.recordWorktreeState,
        synchronizeWorktreeRuntimeState: (state) =>
          writer!.synchronizeWorktreeRuntimeState(state),
      });
      try {
        // 从真实 JSONL 重新读取两次，保证回退后的下一次恢复仍可继续。
        // 本物の JSONL から 2 回読み直し、fallback した後の次回の復元も続行できることを保証する。
        for (let attempt = 0; attempt < 2; attempt++) {
          const state = (await readEntries(homeTranscriptPath))
            .filter((entry) => entry.type === 'worktree-state')
            .at(-1)!.worktreeSession!;
          expect(
            await worktreeSessionService.restore(
              { ...context, config: freshConfig, phase: 'restore' },
              state,
            ),
          ).toMatchObject({
            status: 'fallback',
            pendingCleanup: expect.any(String),
          });
          expect(freshConfig.getWorkingDir()).toBe(repoRoot);
          expect(freshConfig.getWorktreeSettings()).toBeUndefined();
          await writer!.recordMessages([createUserMessage('continue')]);
          await writer!.flush();
          expect(
            (await readEntries(homeTranscriptPath))
              .filter((entry) => entry.type === 'user')
              .at(-1),
          ).toMatchObject({ cwd: repoRoot, gitBranch: 'main' });
        }
        // 尚无法定位的 owner 不能被新 Enter 的状态覆盖。
        // まだ場所を特定できない owner の記録を、新しい Enter の状態で上書きしてはいけない。
        const result = await new EnterWorktreeTool(freshConfig)
          .build({ name: 'next' })
          .execute(new AbortController().signal);
        expect(result.error).toBeDefined();
        expect(
          (await readEntries(homeTranscriptPath))
            .filter((entry) => entry.type === 'worktree-state')
            .at(-1)!.worktreeSession,
        ).toMatchObject({ pendingExit: true, worktreePath: checkout });
      } finally {
        await freshConfig.dispose();
        await config.dispose();
      }
    },
  );

  // 【補足】元プロジェクトをシンボリックリンク（alias）経由で開いていた場合、worktree が消えている（missing）か
  // 退出途中（pending-exit）で fallback しても、セッション成果物の保存先（artifact bucket。
  // getSessionArtifactProjectRoot()）は alias のままであること。実パスに正規化されると保存先ディレクトリが変わり、
  // 既存の transcript などが見つからなくなる。
  it.each(['missing', 'pending-exit'] as const)(
    'preserves the original alias artifact bucket on %s fallback',
    async (reason) => {
      const canonicalRepo = repoRoot;
      const alias = path.join(tempRoot, 'repo-alias');
      const target = path.join(tempRoot, 'checkout');
      await fs.symlink(repoRoot, alias, 'dir');
      execFileSync('git', ['worktree', 'add', '--detach', target, 'HEAD'], {
        cwd: canonicalRepo,
        stdio: 'ignore',
      });
      repoRoot = alias;
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      try {
        if (reason === 'missing') {
          execFileSync('git', ['worktree', 'remove', '--force', target], {
            cwd: canonicalRepo,
            stdio: 'ignore',
          });
        }
        const result = await worktreeSessionService.restore(
          {
            config,
            sessionId,
            phase: 'restore',
            recordWorktreeState: (...args) =>
              writer!.recordWorktreeState(...args),
          },
          {
            sessionId,
            originalCwd: alias,
            worktreeName: 'checkout',
            worktreePath: target,
            worktreeCwd: target,
            lifecycle: 'attached',
            ...(reason === 'pending-exit'
              ? { pendingExit: true as const }
              : {}),
          },
        );
        expect(result.status).toBe('fallback');
        expect(config.getSessionArtifactProjectRoot()).toBe(alias);
        expect(config.getWorktreeSettings()).toBeUndefined();
        expect(writer!.getSessionFilePath()).toBe(homeTranscriptPath);
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】alias 経由で開いた元プロジェクトから worktree に enter / restore したとき、ワークスペースから元 checkout が
  // （実パスで見ても）外れ、worktree 内と extra だけがアクセス可能になること。一方で成果物ルートと originalCwd は
  // alias のまま保たれ、transcript も移動しないこと。元 checkout が残ると、隔離のための worktree の意味がなくなる。
  it.each(['enter', 'restore'] as const)(
    '%s removes the original checkout alias from the runtime workspace without moving session artifacts',
    async (operation) => {
      const canonicalOriginalRoot = repoRoot;
      const originalAlias = path.join(tempRoot, 'repo-alias');
      await fs.symlink(repoRoot, originalAlias, 'dir');
      const worktreePath = path.join(tempRoot, 'target');
      execFileSync(
        'git',
        ['worktree', 'add', '--detach', worktreePath, 'HEAD'],
        {
          cwd: repoRoot,
          stdio: 'ignore',
        },
      );
      const extraDirectory = path.join(tempRoot, 'extra');
      await fs.mkdir(extraDirectory);
      repoRoot = originalAlias;
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      config.getWorkspaceContext().addDirectory(extraDirectory);
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: (
          ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
        ) => writer!.recordWorktreeState(...args),
      };
      try {
        if (operation === 'enter') {
          const prepared = await worktreeSessionService.prepare(
            { sessionId },
            {
              kind: 'attach',
              path: worktreePath,
              originalCwd: originalAlias,
              launchRoot: originalAlias,
            },
          );
          await worktreeSessionService.enter(context, prepared);
        } else {
          const outcome = await worktreeSessionService.restore(
            { ...context, phase: 'restore' },
            {
              sessionId,
              lifecycle: 'attached',
              worktreeName: 'target',
              worktreePath,
              worktreeCwd: worktreePath,
              originalCwd: originalAlias,
            },
          );
          expect(outcome.status).toBe('restored');
        }
        const workspace = config.getWorkspaceContext();
        expect(
          workspace.isPathWithinWorkspace(
            path.join(canonicalOriginalRoot, 'README.md'),
          ),
        ).toBe(false);
        expect(
          workspace.isPathWithinWorkspace(path.join(worktreePath, 'README.md')),
        ).toBe(true);
        expect(workspace.isPathWithinWorkspace(extraDirectory)).toBe(true);
        expect(config.getSessionArtifactProjectRoot()).toBe(originalAlias);
        expect(config.getWorktreeSettings()?.originalCwd).toBe(originalAlias);
        expect(writer!.getSessionFilePath()).toBe(homeTranscriptPath);
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】セッション first が作成・所有している名前付き worktree に、別セッション second が同じ名前で create を要求したケース。
  // 新規作成ではなく attached として入り、そのとき second が指定した sparsePaths（一部のパスだけを展開する
  // sparse checkout 設定）で、持ち主の checkout の中身（omit/file.txt）を書き換えないこと。owner は first のまま。
  it('attaches to a named checkout without changing the live owner sparse checkout', async () => {
    await fs.mkdir(path.join(repoRoot, 'omit'));
    await fs.writeFile(
      path.join(repoRoot, 'omit', 'file.txt'),
      'owner content',
    );
    execFileSync('git', ['add', 'omit'], { cwd: repoRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'tracked nested file',
      ],
      { cwd: repoRoot, stdio: 'ignore' },
    );
    const { config: first, sessionId } = await createRuntime('first', true);
    const request = {
      kind: 'create' as const,
      name: 'shared',
      originalCwd: repoRoot,
      projectRoot: repoRoot,
    };
    const firstPrepared = await worktreeSessionService.prepare(
      { sessionId },
      request,
    );
    await worktreeSessionService.enter(
      {
        config: first,
        sessionId,
        phase: 'runtime',
        recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
      },
      firstPrepared,
    );
    const second = makeFakeConfig({
      sessionId: 'second',
      targetDir: repoRoot,
      cwd: repoRoot,
      acpMode: true,
    });
    const record = vi.fn();

    await expect(
      (async () => {
        const secondPrepared = await worktreeSessionService.prepare(
          { sessionId: 'second' },
          { ...request, options: { sparsePaths: ['include'] } },
        );
        await worktreeSessionService.enter(
          {
            config: second,
            sessionId: 'second',
            phase: 'runtime',
            recordWorktreeState: record,
          },
          secondPrepared,
        );
      })(),
    ).resolves.toBeUndefined();

    expect(
      await fs.readFile(
        path.join(firstPrepared.settings.path, 'omit', 'file.txt'),
        'utf8',
      ),
    ).toBe('owner content');
    expect(second.getWorkingDir()).toBe(firstPrepared.settings.worktreeCwd);
    expect(second.getWorktreeSettings()?.lifecycle).toBe('attached');
    expect(first.getWorkingDir()).toBe(firstPrepared.settings.worktreeCwd);
    expect(
      await readWorktreeOwnerState(firstPrepared.settings.path),
    ).toMatchObject({ ownerSessionId: 'first' });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ lifecycle: 'attached' }),
    );

    // 附着完成后必须释放预占，原 owner 仍可再次进入。
    // attach が終わったら予約を解放しなければならない。元の owner がもう一度入れることを確認する。
    const ownerPrepared = await worktreeSessionService.prepare(
      { sessionId },
      request,
    );
    const retained = await worktreeSessionService.enter(
      {
        config: first,
        sessionId,
        phase: 'runtime',
        recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
      },
      ownerPrepared,
    );
    expect(retained.lifecycle).toBe('owner');
  });

  // 【補足】作成予定の場所（.qwen/worktrees/foreign）に、別リポジトリの worktree が既にあるケース。
  // 名前が一致しても「元の Git リポジトリのものではない」として enter 前に拒否し、cwd もディレクトリもそのまま残すこと。
  it('rejects a named checkout from another repository before entering it', async () => {
    const { config, sessionId } = await createRuntime('foreign-checkout', true);
    const foreignRepo = path.join(tempRoot, 'foreign-repo');
    const target = path.join(repoRoot, '.qwen', 'worktrees', 'foreign');
    await fs.mkdir(foreignRepo);
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: foreignRepo,
      stdio: 'ignore',
    });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'foreign fixture',
      ],
      { cwd: foreignRepo, stdio: 'ignore' },
    );
    execFileSync('git', ['worktree', 'add', '-b', 'foreign', target], {
      cwd: foreignRepo,
      stdio: 'ignore',
    });

    await expect(
      (async () => {
        const prepared = await worktreeSessionService.prepare(
          { sessionId },
          {
            kind: 'create',
            name: 'foreign',
            originalCwd: repoRoot,
            projectRoot: repoRoot,
          },
        );
        await worktreeSessionService.enter(
          {
            config,
            sessionId,
            phase: 'runtime',
            recordWorktreeState: (...args) =>
              writer!.recordWorktreeState(...args),
          },
          prepared,
        );
      })(),
    ).rejects.toThrow(/original Git repository/i);
    expect(config.getWorkingDir()).toBe(repoRoot);
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });

  // 【補足】作成予定の場所に空ディレクトリが既にあっても、そこへ worktree を作成でき owner になれること
  // （空ディレクトリを「既存の衝突」と誤判定しない）。
  it('creates a named worktree in a pre-existing empty directory', async () => {
    const { config, sessionId } = await createRuntime('empty-directory', true);
    const target = path.join(repoRoot, '.qwen', 'worktrees', 'empty');
    await fs.mkdir(target, { recursive: true });
    const prepared = await worktreeSessionService.prepare(
      { sessionId },
      {
        kind: 'create',
        name: 'empty',
        originalCwd: repoRoot,
        projectRoot: repoRoot,
        options: { baseRef: 'head' },
      },
    );
    await worktreeSessionService.enter(
      {
        config,
        sessionId,
        phase: 'runtime',
        recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
      },
      prepared,
    );
    expect(await fs.readFile(path.join(target, 'README.md'), 'utf8')).toBe(
      '# fixture\n',
    );
    expect(await readWorktreeOwnerState(target)).toMatchObject({
      ownerSessionId: sessionId,
    });
  });

  // 【補足】存在しないパスへの attach はエラーになり、その際に親ディレクトリ（typo）を作らないこと。
  // パスの打ち間違いで余計なディレクトリ（予約ロック用など）が作られるのを防ぐ。
  it('rejects a missing attach without creating its parent directory', async () => {
    await expect(
      worktreeSessionService.prepare(
        { sessionId: 'missing-attach' },
        {
          kind: 'attach',
          path: '../typo/wt',
          originalCwd: repoRoot,
          launchRoot: repoRoot,
        },
      ),
    ).rejects.toThrow();
    await expect(fs.stat(path.join(tempRoot, 'typo'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】親ディレクトリが読み取り専用（chmod 0o555）でも、checkout 自体が書き込み可能なら attach できること
  // （予約ロックなどを親ディレクトリに書こうとしない）。Windows では chmod の意味が異なるため skipIf でスキップ。
  // finally で権限を戻すのは、afterEach の一時ディレクトリ削除が失敗しないようにするため。
  it.skipIf(process.platform === 'win32')(
    'attaches to a writable checkout under a read-only parent',
    async () => {
      const { config, sessionId } = await createRuntime(
        'readonly-parent',
        true,
      );
      const parent = path.join(tempRoot, 'readonly-parent');
      const target = path.join(parent, 'checkout');
      await fs.mkdir(parent);
      execFileSync(
        'git',
        ['worktree', 'add', '-b', 'readonly-parent', target],
        {
          cwd: repoRoot,
          stdio: 'ignore',
        },
      );
      await fs.chmod(parent, 0o555);
      try {
        const prepared = await worktreeSessionService.prepare(
          { sessionId },
          {
            kind: 'attach',
            path: target,
            originalCwd: repoRoot,
            launchRoot: repoRoot,
          },
        );
        await worktreeSessionService.enter(
          {
            config,
            sessionId,
            phase: 'runtime',
            recordWorktreeState: (state) => writer!.recordWorktreeState(state),
          },
          prepared,
        );
        expect(config.getWorkingDir()).toBe(target);
        expect(config.getWorktreeSettings()?.lifecycle).toBe('attached');
      } finally {
        await fs.chmod(parent, 0o755);
        await config.dispose();
      }
    },
  );

  // 【補足】予約（withWorktreeReservation）を保持したまま子プロセスが SIGKILL で死んだ場合。
  // 1. 予約ロックのファイルが checkout 側（repoRoot 配下）に残らないこと（ディレクトリ一覧が変わらない）。
  //    ユーザーのリポジトリにゴミファイルを残さないため。
  // 2. 子プロセス内でロックの更新時刻を 0 にして期限切れ（stale）にしてあるので、再試行時に回収して予約を取得できること。
  it('keeps crash-stale reservations outside the checkout and reclaims them on retry', async () => {
    const target = path.join(repoRoot, 'external-checkout');
    const entriesBefore = await fs.readdir(repoRoot);
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        createRequire(import.meta.url).resolve('tsx'),
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import { createRequire } from 'node:module';
        import { withWorktreeReservation } from ${JSON.stringify(new URL('../services/worktree/creationReservation.ts', import.meta.url).href)};
        await withWorktreeReservation(${JSON.stringify(target)}, async () => {
          const { getLocks } = createRequire(${JSON.stringify(import.meta.url)})('proper-lockfile/lib/lockfile.js');
          for (const lockPath of Object.keys(getLocks())) fs.utimesSync(lockPath + '.lock', 0, 0);
          process.kill(process.pid, 'SIGKILL');
        });
      `,
      ],
      { cwd: repoRoot, encoding: 'utf8', timeout: 20_000 },
    );
    try {
      expect(child).toMatchObject({ signal: 'SIGKILL' });
      expect(await fs.readdir(repoRoot)).toEqual(entriesBefore);
    } finally {
      await withWorktreeReservation(target, async (reservation) => {
        reservation.assertHeld();
      });
    }
  });

  // 【補足】prepare 済み・enter 前（checkout は作成済みだが owner 未書き込み）という競合しやすい瞬間に、
  // 別セッションが同じ checkout へ create / attach しようとしたら「準備中（in progress）」で拒否されることを確認。
  // ここで割り込みを許すと、owner の無い checkout に他セッションが入り込み、所有権が二重化する。
  // create のケースでは、別の設定ディレクトリ・一時ディレクトリを使う「別 CLI プロセス」からも拒否されることを確かめる。
  // 最後に finally で本来のセッションが enter を完了し、owner になれることも確認する。
  it.each(['create', 'attach'] as const)(
    'refuses %s while another session is preparing the same checkout',
    async (kind) => {
      const { config, sessionId } = await createRuntime('preparing', true);
      const request = {
        kind: 'create' as const,
        name: 'reserved',
        originalCwd: repoRoot,
        projectRoot: repoRoot,
        options: { baseRef: 'head' as const },
      };
      const prepared = await worktreeSessionService.prepare(
        { sessionId },
        request,
      );
      // 固定创建完成、owner 尚未写入的交错点，不依赖线程调度或延时。
      // 「作成は完了、owner はまだ書かれていない」という割り込み地点を、スレッドのスケジューリングや遅延（sleep）に頼らず固定する。
      try {
        if (kind === 'create') {
          // 独立进程也必须看到预占；进程内 Promise 锁不能通过此断言。
          // 独立したプロセスからも予約が見えなければならない。プロセス内だけの Promise ロックではこのアサーションを通らない。
          // 【補足】子プロセスは prepare が in progress / being prepared で失敗すれば exit(0)、
          // 成功してしまったら例外を投げて異常終了する。execFileSync は非ゼロ終了で例外になるのでテストが落ちる。
          execFileSync(
            process.execPath,
            [
              '--import',
              createRequire(import.meta.url).resolve('tsx'),
              '--input-type=module',
              '-e',
              `import { worktreeSessionService } from ${JSON.stringify(new URL('../services/worktreeSessionService.ts', import.meta.url).href)};
             try {
               await worktreeSessionService.prepare({ sessionId: 'other-process' }, ${JSON.stringify(request)});
             } catch (error) {
               if (/in progress|being prepared/i.test(error.message)) process.exit(0);
               throw error;
             }
             throw new Error('Another process entered the unclaimed checkout');`,
            ],
            {
              cwd: repoRoot,
              timeout: 20_000,
              stdio: 'pipe',
              // 配置与临时目录不同的 CLI 进程仍必须看到同一实际路径的预占。
              // 設定ディレクトリや一時ディレクトリが異なる CLI プロセスでも、同じ実パスへの予約は見えなければならない。
              // 【補足】つまり予約ロックの置き場所は設定ディレクトリや TMPDIR ではなく、対象パス（の Git 情報）から決まる必要がある。
              env: {
                ...process.env,
                [ENV_CONFIG_DIR]: path.join(tempRoot, 'other-config'),
                QODERCN_CONFIG_DIR: path.join(tempRoot, 'other-config-cn'),
                TMPDIR: tempRoot,
              },
            },
          );
        }
        await expect(
          worktreeSessionService.prepare(
            { sessionId: 'contender' },
            kind === 'create'
              ? request
              : {
                  kind: 'attach',
                  path: prepared.settings.path,
                  originalCwd: repoRoot,
                  launchRoot: repoRoot,
                },
          ),
        ).rejects.toThrow(/in progress|being prepared/i);
        expect(await readWorktreeOwnerState(prepared.settings.path)).toBeNull();
      } finally {
        await worktreeSessionService.enter(
          {
            config,
            sessionId,
            phase: 'runtime',
            recordWorktreeState: (...args) =>
              writer!.recordWorktreeState(...args),
          },
          prepared,
        );
      }
      expect(
        await readWorktreeOwnerState(prepared.settings.path),
      ).toMatchObject({
        ownerSessionId: sessionId,
      });
    },
  );

  // 【補足】prepare の失敗（不正な sparsePaths '..'）または enter の失敗（transcript 書き込みが disk full）の後に、
  // 作成用の予約が確実に解放され、同じ名前で再試行すれば owner として入れることを確認。
  // 解放漏れがあると、そのプロセスが生きている間ずっと「準備中」でブロックされてしまう。
  it.each(['prepare', 'enter'] as const)(
    'releases the creation reservation after %s fails',
    async (phase) => {
      const { config, sessionId } = await createRuntime('retry-create', true);
      const request = {
        kind: 'create' as const,
        name: 'retry-create',
        originalCwd: repoRoot,
        projectRoot: repoRoot,
        options: { baseRef: 'head' as const },
      };
      if (phase === 'prepare') {
        await expect(
          worktreeSessionService.prepare(
            { sessionId },
            {
              ...request,
              options: { ...request.options, sparsePaths: ['..'] },
            },
          ),
        ).rejects.toThrow(/Invalid worktree sparsePaths/);
      } else {
        const prepared = await worktreeSessionService.prepare(
          { sessionId },
          request,
        );
        await expect(
          worktreeSessionService.enter(
            {
              config,
              sessionId,
              phase: 'runtime',
              recordWorktreeState: async () => {
                throw new Error('disk full');
              },
            },
            prepared,
          ),
        ).rejects.toThrow('disk full');
      }

      const retry = await worktreeSessionService.prepare(
        { sessionId },
        request,
      );
      await worktreeSessionService.enter(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        retry,
      );
      expect(config.getWorktreeSettings()?.lifecycle).toBe('owner');
    },
  );

  // 【補足】フックが返す checkout（git worktree / 普通のディレクトリ）を、別名で要求する競合セッションから守る一連の検証。
  // 1. 準備中は別名でも同じパスなので in progress で拒否。enter 後は owned by another で拒否（git なら attach も拒否）。
  // 2. owner 判定は checkout のルート単位で、内部のサブディレクトリ（nested）を owner 付きと誤認しない。
  // 3. 記録からの restore で owner として戻れ、keep で抜けると owner は解放されるがディレクトリは残る。
  it.each(['git', 'plain'] as const)(
    'protects a %s hook checkout across competing names, restart and keep',
    async (kind) => {
      const { config, sessionId } = await createRuntime('hook-owner', true);
      const target = path.join(tempRoot, 'hook-checkout');
      if (kind === 'git') {
        execFileSync('git', ['worktree', 'add', '-b', 'hook', target], {
          cwd: repoRoot, stdio: 'ignore',
        });
      } else {
        await fs.mkdir(target);
      }
      const createHookAdapter = {
        hasWorktreeCreateHook: () => true,
        executeWorktreeCreateHook: async () => ({ worktreePath: target }),
      };
      const request = {
        kind: 'create' as const, name: 'hook',
        originalCwd: repoRoot, projectRoot: repoRoot,
      };
      const context = {
        config, sessionId, phase: 'runtime' as const,
        recordWorktreeState: (...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>) =>
          writer!.recordWorktreeState(...args),
      };
      const prepared = await worktreeSessionService.prepare(
        { sessionId, createHookAdapter }, request,
      );
      try {
        await expect(worktreeSessionService.prepare(
          { sessionId: 'competitor', createHookAdapter },
          { ...request, name: 'another-name' },
        )).rejects.toThrow(/in progress/i);
      } finally {
        await worktreeSessionService.enter(context, prepared);
      }
      await expect(worktreeSessionService.prepare(
        { sessionId: 'competitor', createHookAdapter },
        { ...request, name: 'another-name' },
      )).rejects.toThrow(/owned by another/i);
      if (kind === 'git') {
        await expect(worktreeSessionService.prepare(
          { sessionId: 'git-attach' },
          { kind: 'attach', path: target, originalCwd: repoRoot, launchRoot: repoRoot },
        )).rejects.toThrow(/owned by another/i);
      }
      expect(await readWorktreeOwnerState(target)).toMatchObject({ ownerSessionId: sessionId });
      const nested = path.join(target, 'nested');
      await fs.mkdir(nested);
      expect(await readWorktreeOwnerState(nested)).toBeNull();
      const state = toTranscriptWorktreeSession(config.getWorktreeSettings()!, sessionId);
      const restored = await worktreeSessionService.restore(context, state);
      expect(restored).toMatchObject({ status: 'restored', settings: { lifecycle: 'owner' } });
      await worktreeSessionService.leave(context, { action: 'keep' });
      expect(await readWorktreeOwnerState(target)).toBeNull();
      expect((await fs.stat(target)).isDirectory()).toBe(true);
    },
  );

  // 【補足】worktree A に入った後、A の .git ファイル（checkout marker）を消してから B へ切り替えようとするケース。
  // A の所有権を確実に解放できないので切り替え自体を拒否し（previous worktree ownership エラー）、
  // 現在の worktree は A のまま、transcript は不変、A の owner ファイルも残ることを確認する。
  // ここで A を「忘れて」B に進むと、A は誰も削除できない孤立した worktree になる。
  it('refuses to forget a Git owner when its checkout marker disappears', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime(
      'damaged-marker',
      true,
    );
    const context = {
      config,
      sessionId,
      phase: 'runtime' as const,
      recordWorktreeState: (
        state: Parameters<TranscriptWriterHandle['recordWorktreeState']>[0],
      ) => writer!.recordWorktreeState(state),
    };
    const request = {
      kind: 'create' as const,
      name: 'A',
      originalCwd: repoRoot,
      projectRoot: repoRoot,
      options: { baseRef: 'head' as const },
    };
    await worktreeSessionService.enter(
      context,
      await worktreeSessionService.prepare({ sessionId }, request),
    );
    const first = config.getWorktreeSettings()!;
    const layout = (await resolveGitRepositoryLayout(first.path))!;
    const before = await fs.readFile(homeTranscriptPath, 'utf8');
    const prepared = await worktreeSessionService.prepare(
      { sessionId },
      { ...request, name: 'B' },
    );
    await fs.unlink(path.join(first.path, '.git'));
    await expect(
      worktreeSessionService.enter(context, prepared),
    ).rejects.toThrow(/previous worktree ownership/i);
    expect(config.getWorktreeSettings()?.path).toBe(first.path);
    expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(layout.gitDir, 'qwen-worktree.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ ownerSessionId: sessionId });
  });

  it.each([
    'new',
    'legacy',
    'interrupted-migration',
    'copied-migration',
    'EXDEV',
    'EPERM',
    'ENOTSUP',
  ] as const)(
    // 【補足】フックが作った git clone の owner マーカーが、git add -A / stash -u / clean -fd の対象にならないこと
    // （ユーザーのコミットに混入したり、clean で消えて所有権が失われたりしない）。core.excludesFile=/dev/null で
    // グローバルな除外設定に頼らず検証している。ケース:
    // - new: 新規作成（最初から .git 内の私有マーカーを使う）。
    // - legacy: 旧形式の checkout 直下 .qwen-worktree.json があり、restore 時に .git 内へ移行される。
    // - interrupted-migration / copied-migration: 移行が途中（ハードリンク済み / コピー済み）で止まっていた状態。
    // - EXDEV / EPERM / ENOTSUP: ハードリンクが作れない環境（別デバイス・権限・非対応 FS）を link のモックで再現し、
    //   コピーへのフォールバックで移行できること。EXDEV では Git ディレクトリを checkout 外に置く。
    'keeps %s Hook clone ownership out of Git add, stash and clean',
    async (kind) => {
      const { config, sessionId } = await createRuntime('hook-clone', true);
      const target = path.join(tempRoot, 'hook-clone');
      execFileSync(
        'git',
        [
          'clone',
          ...(kind === 'EXDEV'
            ? [`--separate-git-dir=${path.join(tempRoot, 'private-git')}`]
            : []),
          repoRoot,
          target,
        ],
        { stdio: 'ignore' },
      );
      if (kind !== 'new') {
        await fs.writeFile(
          path.join(target, '.qwen-worktree.json'),
          JSON.stringify({
            version: 1,
            ownerSessionId: sessionId,
            originalCwd: repoRoot,
          }),
        );
        if (kind === 'interrupted-migration') {
          await fs.link(
            path.join(target, '.qwen-worktree.json'),
            path.join(target, '.git', 'qwen-worktree.json'),
          );
        }
        if (kind === 'copied-migration') {
          await fs.copyFile(
            path.join(target, '.qwen-worktree.json'),
            path.join(target, '.git', 'qwen-worktree.json'),
          );
        }
        if (kind === 'EXDEV' || kind === 'EPERM' || kind === 'ENOTSUP') {
          vi.spyOn(nativeFs.promises, 'link').mockRejectedValue(
            Object.assign(new Error('hard links unsupported'), { code: kind }),
          );
          syncBuiltinESMExports();
        }
        const restored = await worktreeSessionService.restore(
          {
            config,
            sessionId,
            phase: 'restore',
            recordWorktreeState: (state) => writer!.recordWorktreeState(state),
          },
          {
            worktreeName: 'hook-clone',
            worktreePath: target,
            worktreeCwd: target,
            originalCwd: repoRoot,
            sessionId,
            hookBased: true,
            lifecycle: 'owner',
          },
        );
        expect(restored.status).toBe('restored');
      } else {
        const prepared = await worktreeSessionService.prepare(
          {
            sessionId,
            createHookAdapter: {
              hasWorktreeCreateHook: () => true,
              executeWorktreeCreateHook: async () => ({ worktreePath: target }),
            },
          },
          {
            kind: 'create',
            name: 'hook-clone',
            originalCwd: repoRoot,
            projectRoot: repoRoot,
          },
        );
        await worktreeSessionService.enter(
          {
            config,
            sessionId,
            phase: 'runtime',
            recordWorktreeState: (state) => writer!.recordWorktreeState(state),
          },
          prepared,
        );
      }
      execFileSync('git', ['-c', 'core.excludesFile=/dev/null', 'add', '-A'], {
        cwd: target,
      });
      expect(
        execFileSync('git', ['diff', '--cached', '--name-only'], {
          cwd: target,
          encoding: 'utf8',
        }),
      ).toBe('');
      execFileSync(
        'git',
        ['-c', 'core.excludesFile=/dev/null', 'stash', '-u'],
        { cwd: target, stdio: 'ignore' },
      );
      execFileSync(
        'git',
        ['-c', 'core.excludesFile=/dev/null', 'clean', '-fd'],
        { cwd: target },
      );
      expect(await readWorktreeOwnerState(target)).toMatchObject({
        ownerSessionId: sessionId,
      });
      await worktreeSessionService.leave(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: (state) => writer!.recordWorktreeState(state),
        },
        { action: 'keep' },
      );
      expect(await readWorktreeOwnerState(target)).toBeNull();
    },
  );

  // 【補足】旧形式マーカーを .git 内へコピーで移行している最中に、別 owner の私有マーカーが割り込みで作られた競合ケース。
  // モック: link を EXDEV で失敗させてコピー経路に入れ、私有マーカーを 'wx' で開こうとした瞬間に先回りして
  // 別 owner のファイルを書く。claimWorktreeOwnership は 'unavailable' を返し、どちらのファイルも上書きしないこと。
  it('preserves both owners when a conflicting private marker appears during copy fallback', async () => {
    const target = path.join(tempRoot, 'copy-race');
    execFileSync('git', ['clone', repoRoot, target], { stdio: 'ignore' });
    const legacyPath = path.join(target, '.qwen-worktree.json');
    const privatePath = path.join(target, '.git', 'qwen-worktree.json');
    const legacy = JSON.stringify({
      version: 1,
      ownerSessionId: 'legacy-owner',
      originalCwd: repoRoot,
    });
    const foreign = JSON.stringify({
      version: 1,
      ownerSessionId: 'foreign-owner',
      originalCwd: repoRoot,
    });
    await fs.writeFile(legacyPath, legacy);
    vi.spyOn(nativeFs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('cross-device link'), { code: 'EXDEV' }),
    );
    const open = nativeFs.promises.open;
    vi.spyOn(nativeFs.promises, 'open').mockImplementation(
      async (...args) => {
        if (args[0] === privatePath && args[1] === 'wx') {
          await fs.writeFile(privatePath, foreign, { flag: 'wx' });
        }
        return Reflect.apply(open, nativeFs.promises, args);
      },
    );
    syncBuiltinESMExports();
    expect(await claimWorktreeOwnership(target, 'legacy-owner', repoRoot)).toBe(
      'unavailable',
    );
    expect(await fs.readFile(legacyPath, 'utf8')).toBe(legacy);
    expect(await fs.readFile(privatePath, 'utf8')).toBe(foreign);
  });

  // 【補足】旧形式マーカーと私有マーカーが別々のセッションを指している（矛盾している）場合、どちらが正しいか
  // 判断できないので 'unavailable' を返し、両方とも上書きしないこと。
  // zero-inode: inode / dev 番号が 0 を返すファイルシステム（同一ファイルかどうかを inode で判定できない環境）を
  // lstat のモックで再現し、その場合でも誤って「同じファイル＝移行済み」と判断しないことを確認する。
  it.each(['native', 'zero-inode'] as const)(
    'does not overwrite conflicting legacy and private Hook clone owners (%s)',
    async (kind) => {
      const target = path.join(tempRoot, 'conflicting-hook-clone');
      execFileSync('git', ['clone', repoRoot, target], { stdio: 'ignore' });
      const legacyPath = path.join(target, '.qwen-worktree.json');
      const privatePath = path.join(target, '.git', 'qwen-worktree.json');
      const legacy = JSON.stringify({
        version: 1,
        ownerSessionId: 'legacy-session',
        originalCwd: repoRoot,
      });
      const current = JSON.stringify({
        version: 1,
        ownerSessionId: 'current-session',
        originalCwd: repoRoot,
      });
      await fs.writeFile(legacyPath, legacy);
      await fs.writeFile(privatePath, current);
      if (kind === 'zero-inode') {
        const lstat = nativeFs.promises.lstat;
        vi.spyOn(nativeFs.promises, 'lstat').mockImplementation(
          async (...args) => {
            const stat = await Reflect.apply(lstat, nativeFs.promises, args);
            if ([legacyPath, privatePath].includes(String(args[0]))) {
              stat.ino = 0;
              stat.dev = 0;
            }
            return stat;
          },
        );
        syncBuiltinESMExports();
      }
      expect(
        await claimWorktreeOwnership(target, 'legacy-session', repoRoot),
      ).toBe('unavailable');
      expect(await fs.readFile(legacyPath, 'utf8')).toBe(legacy);
      expect(await fs.readFile(privatePath, 'utf8')).toBe(current);
    },
  );

  // 【補足】A → B への切り替え時に A の所有権解放を失敗させ（releaseWorktreeOwnershipForHandoff を 1 回だけ
  // 'unavailable' にするモック）、引き継ぎ負債（pendingOwnerReleasePath = A）を作る。その後 A の .git ファイルを消してから
  // restore すると、元リポジトリ側の登録情報（gitDir）経由で A の owner を清算でき、保留が消えて transcript にも
  // 反映されることを確認する。A のディレクトリ自体は削除しない（所有権の解放だけ）。
  it('settles pending Git ownership through the original registration when the old checkout marker disappears', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime(
      'damaged-handoff',
      true,
    );
    const context = {
      config,
      sessionId,
      phase: 'runtime' as const,
      recordWorktreeState: (
        state: Parameters<TranscriptWriterHandle['recordWorktreeState']>[0],
      ) => writer!.recordWorktreeState(state),
    };
    const request = {
      kind: 'create' as const,
      name: 'A',
      originalCwd: repoRoot,
      projectRoot: repoRoot,
      options: { baseRef: 'head' as const },
    };
    await worktreeSessionService.enter(
      context,
      await worktreeSessionService.prepare({ sessionId }, request),
    );
    const first = config.getWorktreeSettings()!.path;
    const layout = (await resolveGitRepositoryLayout(first))!;
    const prepared = await worktreeSessionService.prepare(
      { sessionId },
      { ...request, name: 'B' },
    );
    vi.spyOn(
      worktreeOwnerState,
      'releaseWorktreeOwnershipForHandoff',
    ).mockResolvedValueOnce('unavailable');
    await worktreeSessionService.enter(context, prepared);
    const state = toTranscriptWorktreeSession(
      config.getWorktreeSettings()!,
      sessionId,
    );
    await fs.unlink(path.join(first, '.git'));
    expect(await worktreeSessionService.restore(context, state)).toMatchObject({
      status: 'restored',
    });
    await expect(
      fs.stat(path.join(layout.gitDir, 'qwen-worktree.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      config.getWorktreeSettings()?.pendingOwnerReleasePath,
    ).toBeUndefined();
    const entries = await readEntries(homeTranscriptPath);
    expect(entries.at(-1)).toMatchObject({
      type: 'worktree-state',
      worktreeSession: { worktreePath: state.worktreePath },
    });
    expect((await fs.stat(first)).isDirectory()).toBe(true);
  });

  // 【補足】A → B 切り替えで A の解放が保留になった状態から、A へ attach で戻るケース。
  // 自分がすでに保持している予約を再利用して入れること（自分自身の予約で「準備中」と拒否されない）、
  // そして A に戻った時点で保留が清算され、A は attached（owner ファイルなし）になることを確認する。
  it('reenters the pending handoff target using the already held reservation', async () => {
    const { config, sessionId } = await createRuntime(
      'return-to-pending',
      true,
    );
    const context = {
      config,
      sessionId,
      phase: 'runtime' as const,
      recordWorktreeState: (
        state: Parameters<TranscriptWriterHandle['recordWorktreeState']>[0],
      ) => writer!.recordWorktreeState(state),
    };
    const request = {
      kind: 'create' as const,
      name: 'A',
      originalCwd: repoRoot,
      projectRoot: repoRoot,
      options: { baseRef: 'head' as const },
    };
    await worktreeSessionService.enter(
      context,
      await worktreeSessionService.prepare({ sessionId }, request),
    );
    const first = config.getWorktreeSettings()!.path;
    const preparedB = await worktreeSessionService.prepare(
      { sessionId },
      { ...request, name: 'B' },
    );
    vi.spyOn(
      worktreeOwnerState,
      'releaseWorktreeOwnershipForHandoff',
    ).mockResolvedValueOnce('unavailable');
    await worktreeSessionService.enter(context, preparedB);
    expect(config.getWorktreeSettings()?.pendingOwnerReleasePath).toBe(first);
    const preparedA = await worktreeSessionService.prepare(
      { sessionId, activeWorktreeSettings: config.getWorktreeSettings() },
      {
        kind: 'attach',
        path: first,
        originalCwd: repoRoot,
        launchRoot: repoRoot,
      },
    );
    await worktreeSessionService.enter(context, preparedA);
    expect(config.getWorktreeSettings()).toMatchObject({
      path: first,
      lifecycle: 'attached',
    });
    expect(
      config.getWorktreeSettings()?.pendingOwnerReleasePath,
    ).toBeUndefined();
    expect(await readWorktreeOwnerState(first)).toBeNull();
  });

  // 【補足】フック worktree first → second の引き継ぎ途中で失敗し、プロセス再起動（writer / Config を作り直す）後に
  // 清算できるかの検証。失敗の種類:
  // - release: first の所有権解放が 'unavailable'。
  // - confirmation: 解放後の「引き継ぎ完了」を transcript に書く処理が失敗（pendingOwnerReleasePath が残る）。
  // 再開後の記録には pendingOwnerReleasePath = first が残っていること。release の場合はさらに first の owner ファイルが
  // 読めない（EACCES）状態で restore → failed・transcript 不変・second の owner 保持を確認し、その後正常化して restored。
  // 最後に、保留マーカーが残った古い JSONL のままでもセッション削除時の所有権解放が成功することを確かめる。
  it.each(['release', 'confirmation'] as const)(
    'settles hook handoffs after a %s failure and restart',
    async (failure) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime(
        'hook-handoff',
        true,
      );
      const first = path.join(tempRoot, 'first-hook');
      const second = path.join(tempRoot, 'second-hook');
      await fs.mkdir(first);
      await fs.mkdir(second);
      const createHookAdapter = {
        hasWorktreeCreateHook: () => true,
        executeWorktreeCreateHook: async (name: string) => ({
          worktreePath: name === 'first' ? first : second,
        }),
      };
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: (
          ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
        ) => writer!.recordWorktreeState(...args),
      };
      for (const name of ['first', 'second']) {
        const prepared = await worktreeSessionService.prepare(
          { sessionId, createHookAdapter },
          {
            kind: 'create',
            name,
            originalCwd: repoRoot,
            projectRoot: repoRoot,
          },
        );
        if (name === 'second') {
          if (failure === 'release') {
            vi.spyOn(
              worktreeOwnerState,
              'releaseWorktreeOwnershipForHandoff',
            ).mockResolvedValueOnce('unavailable');
          } else {
            const record = writer!.recordWorktreeState.bind(writer!);
            vi.spyOn(writer!, 'recordWorktreeState').mockImplementation(
              async (...args) => {
                const state = args[0];
                if (
                  state?.worktreePath === second &&
                  !state.pendingOwnerReleasePath
                ) {
                  throw new Error('handoff confirmation write failed');
                }
                await record(...args);
              },
            );
          }
        }
        await worktreeSessionService.enter(context, prepared);
      }
      await writer!.close();
      await config.dispose();
      const resumed = await createRuntime(sessionId, true);
      const index = await store!.repository().loadIndex(homeTranscriptPath);
      const state = index!.metadata.worktreeSessions.get(sessionId)!;
      expect(state.pendingOwnerReleasePath).toBe(first);
      const resumeContext = { ...context, config: resumed.config };
      if (failure === 'release') {
        const before = await fs.readFile(homeTranscriptPath, 'utf8');
        const readFile = nativeFs.promises.readFile;
        const spy = vi
          .spyOn(nativeFs.promises, 'readFile')
          .mockImplementation(async (...args) => {
            if (String(args[0]) === path.join(first, '.qwen-worktree.json')) {
              throw Object.assign(new Error('owner metadata is inaccessible'), {
                code: 'EACCES',
              });
            }
            return Reflect.apply(readFile, nativeFs.promises, args);
          });
        syncBuiltinESMExports();
        try {
          expect(
            await worktreeSessionService.restore(resumeContext, state),
          ).toMatchObject({ status: 'failed' });
          await expect(
            releasePersistedWorktreeSessionOwnership(state, sessionId),
          ).rejects.toThrow();
        } finally {
          spy.mockRestore();
          syncBuiltinESMExports();
        }
        expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
        expect(resumed.config.getWorkingDir()).toBe(repoRoot);
        expect(await readWorktreeOwnerState(second)).toMatchObject({
          ownerSessionId: sessionId,
        });
      }
      await expect(
        worktreeSessionService.restore(resumeContext, state),
      ).resolves.toMatchObject({ status: 'restored' });
      expect(await readWorktreeOwnerState(first)).toBeNull();
      expect(
        resumed.config.getWorktreeSettings()?.pendingOwnerReleasePath,
      ).toBeUndefined();
      // 删除也必须接受尚未清除标记的旧 JSONL，不能要求先成功 Resume 一次。
      // 削除処理も、マーカーがまだ消えていない古い JSONL を受け付けなければならない（先に一度 Resume を成功させることを前提にしない）。
      await releasePersistedWorktreeSessionOwnership(state, sessionId);
      expect(await readWorktreeOwnerState(second)).toBeNull();
    },
  );

  // 【補足】owner-a が所有する Git worktree で、.git の lstat / open が EACCES になる（Git メタデータが読めない）場合。
  // 別セッション owner-b からの所有権確認・取得は 'unavailable' となり、Git worktree なのに非 Git 扱いして
  // checkout 直下に隠しマーカーを作る、といった誤った判断をしないこと。owner-a の所有権はそのまま残る。
  it.each(['lstat', 'open'] as const)(
    'refuses hook ownership when Git metadata %s is inaccessible',
    async (operation) => {
      const target = path.join(tempRoot, 'inaccessible-git-hook');
      execFileSync('git', ['worktree', 'add', '--detach', target, 'HEAD'], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      expect(await claimWorktreeOwnership(target, 'owner-a', repoRoot)).toBe(
        'owned',
      );
      const original = nativeFs.promises[operation];
      const spy = vi
        .spyOn(nativeFs.promises, operation)
        .mockImplementation(async (...args) => {
          if (String(args[0]) === path.join(target, '.git')) {
            throw Object.assign(new Error('Git metadata is inaccessible'), {
              code: 'EACCES',
            });
          }
          return Reflect.apply(original, nativeFs.promises, args);
        });
      syncBuiltinESMExports();
      try {
        expect(
          await worktreeOwnerState.inspectWorktreeOwnership(target, 'owner-b'),
        ).toBe('unavailable');
        expect(await claimWorktreeOwnership(target, 'owner-b', repoRoot)).toBe(
          'unavailable',
        );
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      expect(await readWorktreeOwnerState(target)).toMatchObject({
        ownerSessionId: 'owner-a',
      });
      await expect(
        fs.stat(path.join(target, '.qwen-worktree.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  // 【補足】Git 側の owner（owner-a）と、checkout 直下の隠しマーカー（owner-b）が同時に存在する曖昧な状態。
  // 所有確認・引き継ぎ解放はどちらも 'unavailable'、両ファイルとも保持され、restore は failed となり、
  // エラーメッセージに問題のマーカーのパスが含まれる（ユーザーが手で調べられるように）ことを確認する。
  it('refuses ambiguous Git and hook owner markers without releasing either owner', async () => {
    const { config } = await createRuntime('owner-a', true);
    const target = path.join(tempRoot, 'ambiguous-hook');
    execFileSync('git', ['worktree', 'add', '--detach', target, 'HEAD'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    expect(await claimWorktreeOwnership(target, 'owner-a', repoRoot)).toBe(
      'owned',
    );
    const layout = await resolveGitRepositoryLayout(target);
    const gitOwnerPath = path.join(layout!.gitDir, 'qwen-worktree.json');
    const hiddenOwnerPath = path.join(target, '.qwen-worktree.json');
    await fs.writeFile(
      hiddenOwnerPath,
      JSON.stringify({
        version: 1,
        ownerSessionId: 'owner-b',
        originalCwd: repoRoot,
      }),
    );
    expect(
      await worktreeOwnerState.inspectWorktreeOwnership(target, 'owner-b'),
    ).toBe('unavailable');
    expect(
      await worktreeOwnerState.releaseWorktreeOwnershipForHandoff(
        target,
        'owner-a',
      ),
    ).toBe('unavailable');
    expect(JSON.parse(await fs.readFile(gitOwnerPath, 'utf8'))).toMatchObject({
      ownerSessionId: 'owner-a',
    });
    expect(
      JSON.parse(await fs.readFile(hiddenOwnerPath, 'utf8')),
    ).toMatchObject({ ownerSessionId: 'owner-b' });
    const restored = await worktreeSessionService.restore(
      {
        config,
        sessionId: 'owner-a',
        phase: 'restore',
        recordWorktreeState: (state) => writer!.recordWorktreeState(state),
      },
      {
        sessionId: 'owner-a',
        originalCwd: repoRoot,
        worktreePath: target,
        worktreeCwd: target,
        worktreeName: 'ambiguous',
        lifecycle: 'owner',
      },
    );
    expect(restored).toMatchObject({
      status: 'failed',
      message: expect.stringContaining(hiddenOwnerPath),
    });
  });

  // 【補足】同じリポジトリに、無関係な壊れた worktree 登録（gitdir ファイルが無い / 空）があっても、
  // 検証できた正しい登録の引き継ぎ解放は成功（'released'）し、無関係な登録には一切触れないこと。
  // 他人の壊れた登録のせいで自分の清算ができなくなる、あるいは他人の登録を消してしまう、のどちらも防ぐ。
  it.each(['missing', 'malformed'] as const)(
    'settles a verified registration despite an unrelated %s gitdir record',
    async (kind) => {
      const target = path.join(tempRoot, 'registered-owner');
      execFileSync('git', ['worktree', 'add', '--detach', target, 'HEAD'], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      expect(await claimWorktreeOwnership(target, 'owner-a')).toBe('owned');
      const layout = (await resolveGitRepositoryLayout(target))!;
      const unrelated = path.join(
        layout.commonDir,
        'worktrees',
        'unrelated-broken',
      );
      await fs.mkdir(unrelated);
      if (kind === 'malformed')
        await fs.writeFile(path.join(unrelated, 'gitdir'), '');
      expect(
        await worktreeOwnerState.releaseWorktreeOwnershipForHandoff(
          target,
          'owner-a',
          repoRoot,
          false,
        ),
      ).toBe('released');
      await expect(
        fs.stat(path.join(layout.gitDir, 'qwen-worktree.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await fs.stat(unrelated)).isDirectory()).toBe(true);
    },
  );

  // 【補足】旧 checkout の .git ファイルが消え、代わりに（originalCwd が異なる）フック用隠しマーカーが置かれている
  // （= Git 登録が別のメタデータで「影になって」いる）場合、引き継ぎ解放を拒否し、隠しマーカーも Git 側の owner も残すこと。
  it('rejects registered handoffs shadowed by conflicting Hook metadata', async () => {
    const oldCheckout = path.join(tempRoot, 'shadowed-checkout');
    execFileSync('git', ['worktree', 'add', '--detach', oldCheckout, 'HEAD'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    expect(await claimWorktreeOwnership(oldCheckout, 'owner-a')).toBe('owned');
    const layout = (await resolveGitRepositoryLayout(oldCheckout))!;
    const shadow = JSON.stringify({
      version: 1,
      ownerSessionId: 'owner-a',
      originalCwd: tempRoot,
    });
    const hiddenPath = path.join(oldCheckout, '.qwen-worktree.json');
    await fs.unlink(path.join(oldCheckout, '.git'));
    await fs.writeFile(hiddenPath, shadow);
    const current = path.join(tempRoot, 'current-checkout');
    await fs.mkdir(current);
    await expect(
      releasePersistedWorktreeSessionOwnership(
        {
          sessionId: 'owner-a',
          originalCwd: repoRoot,
          worktreePath: current,
          worktreeCwd: current,
          worktreeName: 'current',
          lifecycle: 'attached',
          hookBased: true,
          pendingOwnerReleasePath: oldCheckout,
        },
        'owner-a',
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(hiddenPath, 'utf8')).toBe(shadow);
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(layout.gitDir, 'qwen-worktree.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ ownerSessionId: 'owner-a' });
  });

  // 【補足】フック worktree の作成元ディレクトリ（source = originalCwd）が削除された後でも、owner ファイルに記録された
  // 永続的な証拠（作成元パス）と transcript の記録が一致すれば、旧フック worktree の引き継ぎを清算できること。
  // owner だけ解放し、ディレクトリ自体は残す。
  it('settles a Hook handoff with durable source proof after its source directory was deleted', async () => {
    const source = path.join(tempRoot, 'deleted-hook-source');
    const oldHook = path.join(tempRoot, 'old-hook');
    const currentHook = path.join(tempRoot, 'current-hook');
    await fs.mkdir(source);
    await fs.mkdir(oldHook);
    await fs.mkdir(currentHook);
    expect(await claimWorktreeOwnership(oldHook, 'hook-session', source)).toBe(
      'owned',
    );
    await fs.rmdir(source);
    await expect(
      releasePersistedWorktreeSessionOwnership(
        {
          sessionId: 'hook-session',
          originalCwd: source,
          worktreePath: currentHook,
          worktreeName: 'current',
          worktreeCwd: currentHook,
          lifecycle: 'attached',
          hookBased: true,
          pendingOwnerReleasePath: oldHook,
        },
        'hook-session',
      ),
    ).resolves.toBeUndefined();
    expect(await readWorktreeOwnerState(oldHook)).toBeNull();
    expect((await fs.stat(oldHook)).isDirectory()).toBe(true);
  });

  // 【補足】WorktreeRemove フックが 'removed'（削除完了）を返したのに、実際にはディレクトリが残っているケース。
  // フックの報告を信じて owner を解放し、セッションの worktree 設定もクリアされること（所有権が宙に浮かない）。
  it('releases hook ownership when removal confirms cleanup but retains the directory', async () => {
    const { config, sessionId } = await createRuntime('hook-cleanup', true);
    const target = path.join(tempRoot, 'hook-cleanup');
    await fs.mkdir(target);
    const prepared = await worktreeSessionService.prepare({
      sessionId, createHookAdapter: {
        hasWorktreeCreateHook: () => true,
        executeWorktreeCreateHook: async () => ({ worktreePath: target }),
      },
    }, { kind: 'create', name: 'hook', originalCwd: repoRoot, projectRoot: repoRoot });
    const context = {
      config, sessionId, phase: 'runtime' as const,
      recordWorktreeState: (...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>) => writer!.recordWorktreeState(...args),
      removeHookAdapter: { executeWorktreeRemoveHook: async () => ({ status: 'removed' as const }) },
    };
    await worktreeSessionService.enter(context, prepared);
    await worktreeSessionService.leave(context, { action: 'remove', force: true });
    expect(await readWorktreeOwnerState(target)).toBeNull();
    expect(config.getWorktreeSettings()).toBeUndefined();
  });

  // 【補足】remove 処理の実行中に、所有権の清算や別セッションの attach が割り込めないことを確認する。
  // モックの意図: cleanupWorktreeSession を包み、呼ばれた時点で reached を解決し、gate が解決されるまで待たせる。
  // 「外から resolve できる Promise」を 2 つ使い、非同期処理を任意の地点で一時停止させる定番の手法
  // （Java でいう CountDownLatch に近い）。停止中に清算・attach が in progress で拒否され owner が残ることを確認し、
  // gate を開けて remove を完了させた後、checkout が消えていることを確かめる。
  it('blocks ownership settlement and attach until remove has finished', async () => {
    const { config, sessionId } = await createRuntime('removing-owner', true);
    const context = {
      config, sessionId, phase: 'runtime' as const,
      recordWorktreeState: (...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>) =>
        writer!.recordWorktreeState(...args),
    };
    const prepared = await worktreeSessionService.prepare({ sessionId }, {
      kind: 'create', name: 'remove-race', originalCwd: repoRoot, projectRoot: repoRoot,
      options: { baseRef: 'head' },
    });
    const settings = await worktreeSessionService.enter(context, prepared);
    const cleanup = worktreeService.cleanupWorktreeSession;
    let resumeCleanup!: () => void;
    let reachedCleanup!: () => void;
    const gate = new Promise<void>((resolve) => { resumeCleanup = resolve; });
    const reached = new Promise<void>((resolve) => { reachedCleanup = resolve; });
    vi.spyOn(worktreeService, 'cleanupWorktreeSession').mockImplementation(async (...args) => {
      reachedCleanup();
      await gate;
      return cleanup(...args);
    });
    const removing = worktreeSessionService.leave(context, { action: 'remove', force: true });
    await reached;
    try {
      await expect(releasePersistedWorktreeSessionOwnership(
        toTranscriptWorktreeSession(settings, sessionId), sessionId,
      )).rejects.toThrow(/in progress/i);
      await expect(worktreeSessionService.prepare({ sessionId: 'attaching' }, {
        kind: 'attach', path: settings.path, originalCwd: repoRoot, launchRoot: repoRoot,
      })).rejects.toThrow(/in progress/i);
      expect(await readWorktreeOwnerState(settings.path)).toMatchObject({ ownerSessionId: sessionId });
    } finally {
      resumeCleanup();
      await removing;
    }
    await expect(fs.stat(settings.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】enter の途中で予約ロックを失い（onCompromised: 他者にロックを奪われた等の通知）、さらに transcript への
  // 永続化も失敗（disk full）した場合。予約を失った以上、作った checkout を安全に削除できないので残し、
  // エラーメッセージに「checkout retained at <パス>」を含めてユーザーに知らせ、cwd は元に戻すことを確認する。
  it('reports the retained checkout when persistence fails after losing the reservation', async () => {
    const { config, sessionId } = await createRuntime('lost-lock', true);
    const prepared = await worktreeSessionService.prepare({ sessionId }, {
      kind: 'create', name: 'lost-lock', originalCwd: repoRoot, projectRoot: repoRoot,
      options: { baseRef: 'head' },
    });
    // 只注入锁库报告的失锁事件；创建、持久化失败补偿与目录检查走真实实现。
    // ロックライブラリが報告する「ロック喪失」イベントだけを注入する。作成・永続化失敗時の補償処理・ディレクトリ確認は本物の実装を通す。
    // 【補足】proper-lockfile 内部の getLocks() で保持中のロック一覧を取り出し、各ロックの onCompromised コールバックを直接呼ぶ。
    const lockfile = createRequire(import.meta.url)('proper-lockfile/lib/lockfile.js') as {
      getLocks(): Record<string, { options: { onCompromised(error: Error): void } }>;
    };
    await expect(worktreeSessionService.enter({
      config, sessionId, phase: 'runtime',
      recordWorktreeState: async () => {
        for (const held of Object.values(lockfile.getLocks())) {
          held.options.onCompromised(new Error('lost reservation'));
        }
        throw new Error('disk full');
      },
    }, prepared)).rejects.toThrow(new RegExp(`disk full.*[Cc]heckout retained at ${prepared.settings.path}`));
    expect((await fs.stat(prepared.settings.path)).isDirectory()).toBe(true);
    expect(config.getWorkingDir()).toBe(repoRoot);
  });

  // 【補足】ヘッドレス（非対話・非 ACP）起動で worktree に入ったとき、CwdChanged フック（作業ディレクトリ変更の通知）が
  // ちょうど 1 回、しかも worktree 状態が transcript に書き込まれた「後」に発火することを確認する。
  // フック内で transcript を読む利用者が、古い状態を見てしまわないための順序保証。
  // vi.waitFor() はフック呼び出しが非同期に行われるため、条件を満たすまで繰り返し確認するのに使う。
  it('notifies the Headless CwdChanged hook once after startup worktree state is committed', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime(
      undefined,
      false,
      repoRoot,
      true,
    );
    const cwdChanges: Array<{
      oldCwd: string;
      newCwd: string;
      writerCwd: string | undefined;
    }> = [];
    vi.spyOn(config.getHookSystem()!, 'fireCwdChangedEvent').mockImplementation(
      async (oldCwd, newCwd) => {
        const state = (await readEntries(homeTranscriptPath))
          .filter((entry) => entry.type === 'worktree-state')
          .at(-1)?.worktreeSession;
        cwdChanges.push({ oldCwd, newCwd, writerCwd: state?.worktreeCwd });
        return { success: true, allOutputs: [], errors: [], totalDuration: 0 };
      },
    );
    try {
      const prepared = await worktreeSessionService.prepare(
        { sessionId },
        {
          kind: 'create',
          name: 'headless-startup',
          originalCwd: repoRoot,
          projectRoot: repoRoot,
        },
      );
      await worktreeSessionService.enter(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
        },
        prepared,
      );
      await vi.waitFor(() =>
        expect(cwdChanges).toEqual([
          {
            oldCwd: repoRoot,
            newCwd: prepared.settings.worktreeCwd,
            writerCwd: prepared.settings.worktreeCwd,
          },
        ]),
      );
    } finally {
      await config.dispose();
    }
  });

  // 【補足】ACP モード（1 つのホストプロセスで複数セッションを動かす。例: エディタ連携）でのセッション間の分離を確認する。
  // 1. second だけが worktree に入っても、first のシェル（ShellTool）の pwd は元リポジトリのまま。CwdChanged フックも second だけ発火。
  // 2. first のシェルで `cd only-first` すると first の cwd だけが変わり、second には影響しない（並行実行でも混ざらない）。
  // 3. second が worktree を remove しても process.cwd()（ホストのカレントディレクトリ）は変わらない。
  it('keeps ACP shell cwd and cwd hooks isolated across worktree sessions', async () => {
    // ACP Host 的 cwd 不属于任一 Session，Enter 和 Remove 都不能修改它。
    // ACP ホストの cwd はどのセッションのものでもないので、Enter でも Remove でも変更してはいけない。
    process.chdir(tempRoot);
    const { config: second } = await createRuntime('second', true);
    const first = makeFakeConfig({
      sessionId: 'first',
      targetDir: repoRoot,
      cwd: repoRoot,
      acpMode: true,
      enableHooks: true,
    });
    const firstHook = vi
      .spyOn(first.getHookSystem()!, 'fireCwdChangedEvent')
      .mockResolvedValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
    const secondHook = vi
      .spyOn(second.getHookSystem()!, 'fireCwdChangedEvent')
      .mockResolvedValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
    const entered = await new EnterWorktreeTool(second)
      .build({ name: 'second-checkout' })
      .execute(new AbortController().signal);
    expect(entered.error).toBeUndefined();
    const worktreeCwd = second.getWorkingDir();
    const shell = async (config: typeof first, command: string) => {
      const result = await new ShellTool(config)
        .build({ command })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      return result.llmContent;
    };
    expect(await shell(first, 'pwd')).toContain(repoRoot);
    expect(await shell(first, 'pwd')).not.toContain(worktreeCwd);
    expect(firstHook).not.toHaveBeenCalled();
    expect(secondHook).toHaveBeenCalledWith(repoRoot, worktreeCwd);
    expect(process.cwd()).toBe(tempRoot);

    const subdirectory = path.join(repoRoot, 'only-first');
    await fs.mkdir(subdirectory);
    await shell(first, 'cd only-first');
    const [firstResult, secondResult] = await Promise.all([
      shell(first, 'pwd'),
      shell(second, 'pwd'),
    ]);
    expect(firstResult).toContain(subdirectory);
    expect(secondResult).toContain(worktreeCwd);
    expect(firstHook).toHaveBeenCalledWith(repoRoot, subdirectory);
    expect(secondHook).not.toHaveBeenCalledWith(repoRoot, subdirectory);

    const exited = await new ExitWorktreeTool(second)
      .build({ action: 'remove', discard_changes: true })
      .execute(new AbortController().signal);
    expect(exited.error).toBeUndefined();
    expect(second.getWorkingDir()).toBe(repoRoot);
    expect(process.cwd()).toBe(tempRoot);
    await expect(fs.stat(worktreeCwd)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await shell(first, 'pwd')).toContain(subdirectory);
  });

  // 【補足】transcript（JSONL: 1 行 1 JSON）を読み込み、空行を除いて各行をパースするヘルパー。
  // `.filter(Boolean)` は空文字列を除外する定番の書き方。関数宣言は巻き上げ（hoisting）されるので、
  // ここより上のテストからも呼べる。
  async function readEntries(filePath: string): Promise<Entry[]> {
    const content = await fs.readFile(filePath, 'utf8');
    return content
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  }

  // 【補足】まだ 1 件もメッセージを送っていない（最初のプロンプト前の）セッションで worktree に入っても、
  // worktree-state が transcript に保存され、セッション一覧（listTranscriptSessions）に現れ、ID 指定で選択して
  // owner として restore できることを確認する。メッセージ 0 件のセッションが一覧から漏れると、作った worktree を回収できない。
  it('persists an entered worktree before the first prompt and makes it resumable', async () => {
    const { config, homeTranscriptPath, sessionId } = await createRuntime();
    const result = await new EnterWorktreeTool(config)
      .build({ name: 'before-prompt' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(await readEntries(homeTranscriptPath)).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: expect.objectContaining({ lifecycle: 'owner' }),
      }),
    );
    const selected = await resolveTranscriptSessionById(
      repoRoot, sessionId, undefined,
      { projectDir: path.dirname(homeTranscriptPath) },
    );
    expect(selected).toMatchObject({
      sessionPath: homeTranscriptPath,
      sessionInfo: { id: sessionId, messageCount: 0 },
    });
    const freshConfig = makeFakeConfig({
      sessionId, targetDir: repoRoot, cwd: repoRoot,
    });
    expect(
      await worktreeSessionService.restore(
        {
          config: freshConfig, sessionId, phase: 'restore',
          recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
        },
        selected!.sessionInfo.worktreeSession!,
      ),
    ).toMatchObject({ status: 'restored', settings: { lifecycle: 'owner' } });
    expect(
      await listTranscriptSessions(repoRoot, undefined, {
        lightweight: true,
        projectDir: path.dirname(homeTranscriptPath),
      }),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: sessionId })]),
    );
  });

  // 【補足】セッション記録の永続化が無効（sessionPersistence: false）なら、checkout を作る前に enter を拒否すること。
  // 記録が残らないと再開時に worktree を回収・削除できないため、最初から作らせない。
  it('refuses runtime entry without session persistence before creating a checkout', async () => {
    const config = makeFakeConfig({
      targetDir: repoRoot,
      cwd: repoRoot,
      sessionPersistence: false,
    });
    config.registerSessionRuntimeBinding({
      refreshRuntimeContext: async () => undefined,
      recordWorktreeState: async () => undefined,
    });
    const result = await new EnterWorktreeTool(config)
      .build({ name: 'no-persistence' })
      .execute(new AbortController().signal);
    expect(result.error?.message).toMatch(/persistence/i);
    expect(config.getWorktreeSettings()).toBeUndefined();
    await expect(
      fs.stat(path.join(repoRoot, '.qwen/worktrees/no-persistence')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】transcript writer が結線されていない Config で recordWorktreeState を呼ぶと、黙って無視せず例外にする（fail closed）。
  it('fails closed when no runtime writer is bound', async () => {
    const config = makeFakeConfig({ targetDir: repoRoot, cwd: repoRoot });
    await expect(config.recordWorktreeState(null)).rejects.toThrow(
      /transcript/i,
    );
  });

  // 【補足】チェックポイント（FileHistoryManager: メッセージごとにファイルのバックアップを取り、後で巻き戻せる仕組み）が、
  // worktree への出入りと resume を挟んでも正しく機能することを確認する。
  // 1. 元 checkout で 1 回目の編集を記録 → worktree に入って keep で出る → 2 回目の編集を記録。
  // 2. writer / store を閉じ、transcript から復元した新しい FileHistoryManager で巻き戻す。
  // 3. first まで戻すと 'before-first-edit'、second まで戻すと 'after-first-edit' になる（どちらも失敗ファイル 0）。
  it('preserves earlier checkpoint contents after a worktree round trip and resume', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime();
    const checkpointRoot = path.join(tempRoot, 'checkpoints');
    const history = new FileHistoryManager({
      cwd: repoRoot,
      sessionId,
      checkpointRoot,
      recordSnapshot: (entry) => writer!.recordFileHistorySnapshot(entry),
    });
    config.setFileHistoryManager(history);
    const filePath = path.join(repoRoot, 'README.md');
    const first = createUserMessage('first edit');
    await fs.writeFile(filePath, 'before-first-edit');
    await writer!.recordMessages([first]);
    await history.makeSnapshot(first.uuid);
    await history.trackEdit(filePath, first.uuid);
    await fs.writeFile(filePath, 'after-first-edit');

    expect(
      (
        await new EnterWorktreeTool(config)
          .build({ name: 'checkpoint-round-trip' })
          .execute(new AbortController().signal)
      ).error,
    ).toBeUndefined();
    expect(
      (
        await new ExitWorktreeTool(config)
          .build({ action: 'keep' })
          .execute(new AbortController().signal)
      ).error,
    ).toBeUndefined();

    const second = createUserMessage('second edit in original checkout');
    await writer!.recordMessages([second]);
    await history.makeSnapshot(second.uuid);
    await history.trackEdit(filePath, second.uuid);
    await fs.writeFile(filePath, 'after-second-edit');
    await writer!.close();
    writer = undefined;
    await store!.close();
    store = undefined;

    const resumed = await new TranscriptRepository().resolveSession(
      homeTranscriptPath,
    );
    const restoredHistory = new FileHistoryManager({
      cwd: repoRoot,
      sessionId,
      checkpointRoot,
    });
    await restoredHistory.rehydrateFromResume({
      sourceSessionId: sessionId,
      snapshots: resumed!.fileHistorySnapshots,
    });
    expect(
      (await restoredHistory.rewindDetailed(first.uuid)).failedFiles,
    ).toEqual([]);
    expect(await fs.readFile(filePath, 'utf8')).toBe('before-first-edit');
    expect(
      (await restoredHistory.rewindDetailed(second.uuid)).failedFiles,
    ).toEqual([]);
    expect(await fs.readFile(filePath, 'utf8')).toBe('after-first-edit');
  });

  // 【補足】旧形式（legacy）のセッションの移行テスト。旧形式では transcript を worktree 側のバケット（保存先ディレクトリ）に
  // 置き、worktree 状態は JSONL ではなく sidecar（SessionStateStore の別ファイル）に保存していた。
  // 1. worktree が消えている状態で resume → fallback。interrupted=true では fallback 確認の書き込みを 1 回だけ失敗させ、
  //    再選択して再試行できることも確認する。
  // 2. migrateLegacyWorktreeTranscript() を実行しても transcript のパスは変わらない。
  // 3. 旧スナップショット（cwd を持たない = どの checkout のものか分からない）は再開後の巻き戻し対象から外れ、
  //    fallback 後の新しいスナップショットだけが残る。誤った checkout のファイルを巻き戻さないため。
  // 4. 2 回目の resume でも元プロジェクト（originalCwd）が保たれる。
  it.each([false, true])(
    'preserves the project and excludes unscoped snapshots on a second resume from a retained legacy bucket (interrupted=%s)',
    async (interrupted) => {
      vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(configHome);
      const worktreePath = path.join(
        repoRoot,
        '.qwen',
        'worktrees',
        'missing',
      );
      const { config, sessionId, homeTranscriptPath } = await createRuntime(
        undefined,
        false,
        worktreePath,
      );
      const legacyState = {
        originalCwd: repoRoot,
        worktreePath,
        worktreeName: 'missing',
        sessionId,
        lifecycle: 'owner' as const,
      };
      const sidecar = new SessionStateStore({
        projectRoot: worktreePath,
        sessionId,
        encryptPrivateSegments: false,
      });
      await sidecar.setSegment('worktreeSession', legacyState);
      writer!.synchronizeWorktreeRuntimeState(legacyState);
      const message = createUserMessage('legacy worktree edit');
      await writer!.recordMessages([message]);
      await writer!.recordFileHistorySnapshot({
        messageId: message.uuid,
        isSnapshotUpdate: false,
        snapshot: {
          messageId: message.uuid,
          timestamp: new Date(),
          trackedFileBackups: {
            'README.md': {
              backupFileName: null,
              version: 1,
              backupTime: new Date(),
            },
          },
        },
      });
      expect(
        (await new TranscriptRepository().resolveSession(homeTranscriptPath))!
          .fileHistorySnapshots,
      ).toHaveLength(1);
      const selected = await resolveSelectedTranscriptSession(
        (await resolveTranscriptSessionById(worktreePath, sessionId))!
          .sessionInfo,
      );
      let stateToRestore = selected.sessionInfo.worktreeSession!;
      let failConfirmation = interrupted;
      // JSONL 中尚无 worktree-state，原项目身份仅由 sidecar 提供。
      // JSONL にはまだ worktree-state が無く、元プロジェクトが何かは sidecar だけが知っている。
      const restore = () =>
        worktreeSessionService.restore(
          {
            config,
            sessionId,
            phase: 'restore',
            recordWorktreeState: async (...args) => {
              if (failConfirmation && args[0] === null) {
                failConfirmation = false;
                throw new Error('interrupted fallback confirmation');
              }
              await writer!.recordWorktreeState(...args);
            },
          },
          stateToRestore,
        );
      if (interrupted) {
        await expect(restore()).rejects.toThrow(
          'interrupted fallback confirmation',
        );
        const retry = await resolveSelectedTranscriptSession(
          (await resolveTranscriptSessionById(worktreePath, sessionId))!
            .sessionInfo,
        );
        stateToRestore = retry.sessionInfo.worktreeSession!;
      }
      await expect(restore()).resolves.toMatchObject({ status: 'fallback' });
      await migrateLegacyWorktreeTranscript({
        sessionId,
        selectedPath: homeTranscriptPath,
        originalCwd: repoRoot,
        relocate: (cwd) =>
          writer!.relocate({
            filePath: getSessionTranscriptPath(cwd, sessionId),
            cwd,
            worktreeSession: null,
          }),
      });
      expect(writer!.getSessionFilePath()).toBe(homeTranscriptPath);
      const newMessage = createUserMessage('ordinary edit after fallback');
      await writer!.recordMessages([newMessage]);
      await writer!.recordFileHistorySnapshot({
        messageId: newMessage.uuid,
        isSnapshotUpdate: false,
        snapshot: {
          messageId: newMessage.uuid,
          cwd: repoRoot,
          timestamp: new Date(),
          trackedFileBackups: {},
        },
      });
      await writer!.recordWorktreeState(null);
      await writer!.close();
      writer = undefined;
      await store!.close();
      store = undefined;
      const resumed = await new TranscriptRepository().resolveSession(
        homeTranscriptPath,
      );
      expect(
        resumed!.index.metadata.worktreeSessions.get(sessionId),
      ).toBeNull();
      const history = new FileHistoryManager({
        cwd: repoRoot,
        sessionId,
        checkpointRoot: path.join(tempRoot, 'checkpoints'),
      });
      history.restoreStateFromSnapshots(resumed!.fileHistorySnapshots);
      expect(
        resumed!.fileHistorySnapshots.map((snapshot) => snapshot.messageId),
      ).toEqual([newMessage.uuid]);
      await expect(history.rewindDetailed(message.uuid)).rejects.toThrow(
        message.uuid,
      );
      expect(await fs.readFile(path.join(repoRoot, 'README.md'), 'utf8')).toBe(
        '# fixture\n',
      );
      const secondResume = await resolveSelectedTranscriptSession(
        (await resolveTranscriptSessionById(worktreePath, sessionId))!
          .sessionInfo,
      );
      expect(secondResume.sessionInfo).toMatchObject({
        worktreeSession: null,
        originalCwd: repoRoot,
        transcriptProjectRoot: worktreePath,
      });
      await config.dispose();
    },
  );

  // 【補足】記録された linked worktree が git worktree remove で削除され、同じパスに普通のディレクトリが作られた場合、
  // restore は failed になること（パスが同じだけの偽物の checkout に入らない）。
  it('rejects a deleted linked checkout replaced with an ordinary directory inside the repository', async () => {
    const { config, sessionId } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'replaced' })
      .execute(new AbortController().signal);
    const state = toTranscriptWorktreeSession(
      config.getWorktreeSettings()!,
      sessionId,
    );
    process.chdir(repoRoot);
    execFileSync('git', ['worktree', 'remove', '--force', state.worktreePath], {
      cwd: repoRoot,
    });
    await fs.mkdir(state.worktreePath, { recursive: true });
    const restored = await worktreeSessionService.restore(
      {
        config,
        sessionId,
        phase: 'restore',
        recordWorktreeState: (value) => writer!.recordWorktreeState(value),
      },
      state,
    );
    expect(restored).toMatchObject({
      status: 'failed',
    });
  });

  // 【補足】pendingOwnerReleasePath（解放すべき旧 checkout）が現在の checkout の子ディレクトリを指している不正な記録。
  // これを信じて解放すると現在の checkout の owner を消してしまうため、restore は failed とし、owner も transcript も変えないこと。
  it('rejects a handoff to a child of the current checkout without releasing its owner', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'handoff-child' })
      .execute(new AbortController().signal);
    const state = toTranscriptWorktreeSession(
      config.getWorktreeSettings()!,
      sessionId,
    );
    const child = path.join(state.worktreePath, 'apps');
    await fs.mkdir(child);
    const before = await fs.readFile(homeTranscriptPath, 'utf8');
    const freshConfig = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
    });
    const result = await worktreeSessionService.restore(
      {
        config: freshConfig,
        sessionId,
        phase: 'restore',
        recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
      },
      { ...state, pendingOwnerReleasePath: child },
    );
    expect(result.status).toBe('failed');
    expect(await readWorktreeOwnerState(state.worktreePath)).toMatchObject({
      ownerSessionId: sessionId,
    });
    expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
    expect(freshConfig.getWorktreeSettings()).toBeUndefined();
  });

  // 【補足】owner ファイルが壊れていて（'{' だけ）検証できないとき、restore は failed とし transcript を変えない
  // （owner 権限の記録を消さない）。ファイルを元に戻せば、同じ記録から owner として restore できることも確認する。
  it('preserves persisted owner authority when owner metadata cannot be verified', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'unavailable-owner' })
      .execute(new AbortController().signal);
    const state = toTranscriptWorktreeSession(
      config.getWorktreeSettings()!,
      sessionId,
    );
    const layout = await resolveGitRepositoryLayout(state.worktreePath);
    const ownerFile = path.join(layout!.gitDir, 'qwen-worktree.json');
    const owner = await fs.readFile(ownerFile, 'utf8');
    const before = await fs.readFile(homeTranscriptPath, 'utf8');
    await fs.writeFile(ownerFile, '{');
    const freshConfig = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
    });
    const context = {
      config: freshConfig,
      sessionId,
      phase: 'restore' as const,
      recordWorktreeState: (
        ...args: Parameters<TranscriptWriterHandle['recordWorktreeState']>
      ) => writer!.recordWorktreeState(...args),
    };
    expect((await worktreeSessionService.restore(context, state)).status).toBe(
      'failed',
    );
    expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
    expect(freshConfig.getWorktreeSettings()).toBeUndefined();
    await fs.writeFile(ownerFile, owner);
    expect(await worktreeSessionService.restore(context, state)).toMatchObject({
      status: 'restored',
      settings: { lifecycle: 'owner' },
    });
  });

  // 【補足】leave（keep / remove）の書き込み順序の検証。recordWorktreeState が呼ばれるたびに、その時点の transcript と
  // owner ファイルの有無を checkpoints に記録する。
  // - 最初の書き込み: pendingExit: true（退出の意図）で、owner はまだ存在する。
  // - 最後の書き込み: worktreeSession: null で、owner は削除済み。
  // つまり「先に退出の意図を記録 → 片付け → 最後に記録をクリア」の順。途中でクラッシュしても再開時に退出を続行できる。
  it.each(['keep', 'remove'] as const)(
    'keeps a recoverable exit intent until %s cleanup has completed',
    async (action) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      await new EnterWorktreeTool(config)
        .build({ name: `exit-${action}` })
        .execute(new AbortController().signal);
      const worktreePath = config.getWorktreeSettings()!.path;
      const checkpoints: Array<{ state: unknown; ownerExists: boolean }> = [];
      await worktreeSessionService.leave(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: async (...args) => {
            await writer!.recordWorktreeState(...args);
            checkpoints.push({
              state: (await readEntries(homeTranscriptPath))
                .filter((entry) => entry.type === 'worktree-state')
                .at(-1),
              ownerExists:
                (await readWorktreeOwnerState(worktreePath)) !== null,
            });
          },
        },
        { action, force: false },
      );
      expect(checkpoints[0]).toMatchObject({
        state: { worktreeSession: { pendingExit: true, worktreePath } },
        ownerExists: true,
      });
      expect(checkpoints.at(-1)).toMatchObject({
        state: { worktreeSession: null },
        ownerExists: false,
      });
    },
  );

  // 【補足】remove が「部分的にしか成功しなかった」ケース。cleanupWorktreeSession を 1 回だけ差し替え、Git からは登録解除
  // されたが権限エラーでディレクトリ・壊れた .git ポインタ・ユーザーデータ（retained.txt）が残った状態を作る。
  // 結果は cleanup.status = 'partial' で、セッションは元プロジェクトに戻り、ユーザーデータは消えない。
  // failFinalWrite=true では最後の「記録クリア（null）」の書き込みも失敗させ、pendingExit が残ること、
  // そしてその記録から restore すると fallback して元プロジェクトで再開でき、記録が null になることを確認する。
  it.each([false, true])(
    'returns to the original project after partial Git removal (final write fails: %s)',
    async (failFinalWrite) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      await new EnterWorktreeTool(config)
        .build({ name: 'partial-removal' })
        .execute(new AbortController().signal);
      const worktreePath = config.getWorktreeSettings()!.path;
      const marker = await fs.readFile(path.join(worktreePath, '.git'));
      vi.spyOn(worktreeService, 'cleanupWorktreeSession').mockImplementationOnce(
        async () => {
          // 模拟 Git 已注销 checkout，却因权限错误留下目录和失效 .git 指针。
          // Git は checkout の登録を解除したが、権限エラーでディレクトリと無効になった .git ポインタが残った状況を再現する。
          execFileSync('git', ['worktree', 'remove', '--force', worktreePath], {
            cwd: repoRoot,
          });
          await fs.mkdir(worktreePath);
          await fs.writeFile(path.join(worktreePath, '.git'), marker);
          await fs.writeFile(
            path.join(worktreePath, 'retained.txt'),
            'user data',
          );
          return {
            removed: false,
            reason: 'cleanup-failed',
            message: 'Permission denied',
          };
        },
      );
      const result = await worktreeSessionService.leave(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: async (state) => {
            if (failFinalWrite && state === null)
              throw new Error('final write unavailable');
            await writer!.recordWorktreeState(state);
          },
        },
        { action: 'remove', force: true },
      );
      expect(result).toMatchObject({
        action: 'remove',
        cleanup: { status: 'partial' },
      });
      expect(config.getWorkingDir()).toBe(repoRoot);
      expect(config.getWorktreeSettings()).toBeUndefined();
      const state = (await readEntries(homeTranscriptPath))
        .filter((entry) => entry.type === 'worktree-state')
        .at(-1)!.worktreeSession;
      if (failFinalWrite) {
        expect(state).toMatchObject({ pendingExit: true });
        const freshConfig = makeFakeConfig({
          sessionId,
          targetDir: repoRoot,
          cwd: repoRoot,
        });
        expect(
          await worktreeSessionService.restore(
            {
              config: freshConfig,
              sessionId,
              phase: 'restore',
              recordWorktreeState: (...args) =>
                writer!.recordWorktreeState(...args),
            },
            state!,
          ),
        ).toMatchObject({ status: 'fallback' });
        expect(freshConfig.getWorkingDir()).toBe(repoRoot);
      } else {
        expect(state).toBeNull();
      }
      expect(
        await fs.readFile(path.join(worktreePath, 'retained.txt'), 'utf8'),
      ).toBe('user data');
      expect(
        (await readEntries(homeTranscriptPath))
          .filter((entry) => entry.type === 'worktree-state')
          .at(-1)!.worktreeSession,
      ).toBeNull();
    },
  );

  // 【補足】remove が部分失敗（.git ポインタだけ消えた）し、さらに所有権解放も 'unavailable' になったため、
  // pendingExit の記録と旧 owner ファイルが残った状態。そこから別の worktree に Enter すると、入る前に
  // 旧 owner を清算してから新しい worktree の状態を記録すること（旧 owner の証拠を失わずに片付ける）を確認する。
  it('settles a partial exit before entering another checkout without losing the old durable owner', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'unfinished-exit' })
      .execute(new AbortController().signal);
    const oldPath = config.getWorktreeSettings()!.path;
    const layout = (await resolveGitRepositoryLayout(oldPath))!;
    const ownerPath = path.join(layout.gitDir, 'qwen-worktree.json');
    vi.spyOn(worktreeService, 'cleanupWorktreeSession').mockImplementationOnce(
      async () => {
        // checkout 标记已删除，但 Git 登记和 owner 仍需后续结算。
        // checkout のマーカー（.git）は消えたが、Git の登録と owner は後で清算する必要がある。
        await fs.unlink(path.join(oldPath, '.git'));
        return {
          removed: false,
          reason: 'cleanup-failed',
          message: 'Partial removal',
        };
      },
    );
    vi.spyOn(
      worktreeOwnerState,
      'releaseWorktreeOwnershipForHandoff',
    ).mockResolvedValueOnce('unavailable');
    expect(
      await worktreeSessionService.leave(
        {
          config,
          sessionId,
          phase: 'runtime',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        { action: 'remove', force: true },
      ),
    ).toMatchObject({ cleanup: { status: 'partial' } });
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(JSON.parse(await fs.readFile(ownerPath, 'utf8'))).toMatchObject({
      ownerSessionId: sessionId,
    });
    expect(
      (await readEntries(homeTranscriptPath))
        .filter((entry) => entry.type === 'worktree-state')
        .at(-1)!.worktreeSession,
    ).toMatchObject({ pendingExit: true, worktreePath: oldPath });

    const result = await new EnterWorktreeTool(config)
      .build({ name: 'after-unfinished-exit' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    await expect(fs.stat(ownerPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      (await readEntries(homeTranscriptPath))
        .filter((entry) => entry.type === 'worktree-state')
        .at(-1)!.worktreeSession,
    ).toMatchObject({ worktreePath: config.getWorktreeSettings()!.path });
  });

  it.each([
    ['resume', false],
    ['delete', false],
    ['resume', true],
    ['delete', true],
  ] as const)(
    // 【補足】記録上の worktree パスが「親ディレクトリへのシンボリックリンク経由」になっており、checkout の実体は削除済みのケース。
    // resume（fallback して記録を null にする）でも delete（セッション削除時の所有権解放）でも、記録を捨てる前に
    // alias を実パスに解決して Git 登録を辿り、owner ファイルを清算できること。hook=true（フック製扱い）でも同様。
    'settles the registered owner through a parent alias before %s discards a missing checkout state (hook=%s)',
    async (operation, hookBased) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      await new EnterWorktreeTool(config)
        .build({ name: 'missing-owned-checkout' })
        .execute(new AbortController().signal);
      const state = {
        ...toTranscriptWorktreeSession(
          config.getWorktreeSettings()!,
          sessionId,
        ),
        hookBased,
      };
      const layout = (await resolveGitRepositoryLayout(state.worktreePath))!;
      const worktreeParentAlias = path.join(tempRoot, 'worktree-parent-alias');
      await fs.symlink(
        path.dirname(state.worktreePath),
        worktreeParentAlias,
        'dir',
      );
      const canonicalCheckout = state.worktreePath;
      state.worktreePath = path.join(
        worktreeParentAlias,
        path.basename(canonicalCheckout),
      );
      state.worktreeCwd = state.worktreePath;
      process.chdir(repoRoot);
      await fs.rm(canonicalCheckout, { recursive: true });

      if (operation === 'resume') {
        const freshConfig = makeFakeConfig({
          sessionId,
          targetDir: repoRoot,
          cwd: repoRoot,
        });
        await expect(
          worktreeSessionService.restore(
            {
              config: freshConfig,
              sessionId,
              phase: 'restore',
              recordWorktreeState: (...args) =>
                writer!.recordWorktreeState(...args),
            },
            state,
          ),
        ).resolves.toMatchObject({ status: 'fallback' });
        expect(freshConfig.getWorkingDir()).toBe(repoRoot);
        expect(
          (await readEntries(homeTranscriptPath))
            .filter((entry) => entry.type === 'worktree-state')
            .at(-1)!.worktreeSession,
        ).toBeNull();
      } else {
        await releasePersistedWorktreeSessionOwnership(state, sessionId);
      }
      await expect(
        fs.stat(path.join(layout.gitDir, 'qwen-worktree.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  // 【補足】checkout が消え、さらに Git 登録の gitdir ファイルも空（壊れている）ため、owner がどの checkout のものか
  // 特定できないケース。resume は failed、delete は「Cannot release worktree ownership」で失敗し、
  // transcript も owner ファイルも変えない（後で人間が調べられる証拠を残す）。
  it.each(['resume', 'delete'] as const)(
    'preserves recovery evidence when %s cannot identify a missing checkout owner',
    async (operation) => {
      const { config, sessionId, homeTranscriptPath } = await createRuntime();
      await new EnterWorktreeTool(config)
        .build({ name: 'unverifiable-missing-checkout' })
        .execute(new AbortController().signal);
      const state = toTranscriptWorktreeSession(
        config.getWorktreeSettings()!,
        sessionId,
      );
      const layout = (await resolveGitRepositoryLayout(state.worktreePath))!;
      process.chdir(repoRoot);
      await fs.rm(state.worktreePath, { recursive: true });
      await fs.writeFile(path.join(layout.gitDir, 'gitdir'), '');
      const before = await fs.readFile(homeTranscriptPath, 'utf8');

      if (operation === 'resume') {
        const freshConfig = makeFakeConfig({
          sessionId,
          targetDir: repoRoot,
          cwd: repoRoot,
        });
        await expect(
          worktreeSessionService.restore(
            {
              config: freshConfig,
              sessionId,
              phase: 'restore',
              recordWorktreeState: (...args) =>
                writer!.recordWorktreeState(...args),
            },
            state,
          ),
        ).resolves.toMatchObject({ status: 'failed' });
      } else {
        await expect(
          releasePersistedWorktreeSessionOwnership(state, sessionId),
        ).rejects.toThrow('Cannot release worktree ownership');
      }
      expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
      expect(
        JSON.parse(
          await fs.readFile(
            path.join(layout.gitDir, 'qwen-worktree.json'),
            'utf8',
          ),
        ),
      ).toMatchObject({ ownerSessionId: sessionId });
    },
  );

  // 【補足】退出途中（pendingExit: true）で中断し、checkout の .git ファイルも消えている状態から resume するケース。
  // 元リポジトリの登録情報経由で owner を清算して fallback すること。checkout の中身（README.md）は削除しない。
  it('settles an interrupted exit through the original repository when the checkout marker is gone', async () => {
    const { config, sessionId } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'missing-exit-marker' })
      .execute(new AbortController().signal);
    const state = {
      ...toTranscriptWorktreeSession(config.getWorktreeSettings()!, sessionId),
      pendingExit: true as const,
    };
    const layout = (await resolveGitRepositoryLayout(state.worktreePath))!;
    await writer!.recordWorktreeState(state);
    await fs.unlink(path.join(state.worktreePath, '.git'));
    const freshConfig = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
    });
    expect(
      await worktreeSessionService.restore(
        {
          config: freshConfig,
          sessionId,
          phase: 'restore',
          recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
        },
        state,
      ),
    ).toMatchObject({ status: 'fallback' });
    expect(freshConfig.getWorkingDir()).toBe(repoRoot);
    await expect(
      fs.stat(path.join(layout.gitDir, 'qwen-worktree.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      await fs.readFile(path.join(state.worktreePath, 'README.md'), 'utf8'),
    ).toBe('# fixture\n');
  });

  // 【補足】上のテストと同じ状況に加え、元リポジトリ側の登録（gitdir）も空で壊れているケース。
  // 清算先を検証できないので restore は failed とし、transcript も owner ファイルも残す。
  it('preserves exit recovery when the original Git registration is malformed', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'unverifiable-exit' })
      .execute(new AbortController().signal);
    const state = {
      ...toTranscriptWorktreeSession(config.getWorktreeSettings()!, sessionId),
      pendingExit: true as const,
    };
    const layout = (await resolveGitRepositoryLayout(state.worktreePath))!;
    await writer!.recordWorktreeState(state);
    await fs.unlink(path.join(state.worktreePath, '.git'));
    await fs.writeFile(path.join(layout.gitDir, 'gitdir'), '');
    const before = await fs.readFile(homeTranscriptPath, 'utf8');
    const freshConfig = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
    });
    expect(
      await worktreeSessionService.restore(
        {
          config: freshConfig,
          sessionId,
          phase: 'restore',
          recordWorktreeState: (...args) => writer!.recordWorktreeState(...args),
        },
        state,
      ),
    ).toMatchObject({ status: 'failed' });
    expect(await fs.readFile(homeTranscriptPath, 'utf8')).toBe(before);
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(layout.gitDir, 'qwen-worktree.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ ownerSessionId: sessionId });
  });

  // 【補足】pendingExit 付きの記録から resume すると、退出を完了させて fallback するが、checkout は削除しない
  // （owner だけ解放する）。中断前のユーザーの意図が keep か remove か分からない以上、データを残す安全側に倒す。
  it('finishes an interrupted exit without deleting the retained checkout on resume', async () => {
    const { config, sessionId } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'exit-resume' })
      .execute(new AbortController().signal);
    const state = {
      ...toTranscriptWorktreeSession(config.getWorktreeSettings()!, sessionId),
      pendingExit: true as const,
    };
    await writer!.recordWorktreeState(state);
    const freshConfig = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
    });
    expect(
      await worktreeSessionService.restore(
        {
          config: freshConfig,
          sessionId,
          phase: 'restore',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        state,
      ),
    ).toMatchObject({ status: 'fallback' });
    expect(freshConfig.getWorkingDir()).toBe(repoRoot);
    expect(await readWorktreeOwnerState(state.worktreePath)).toBeNull();
    expect((await fs.stat(state.worktreePath)).isDirectory()).toBe(true);
  });

  // 【補足】keep の後片付け（owner 解放）は成功したが、最後の記録クリア（null の書き込み）だけ失敗したケース。
  // 結果は partial で、セッションは元プロジェクトに戻り会話は続けられる（新メッセージの cwd は元プロジェクト）。
  // transcript には pendingExit が残るので、resume 時に退出を完了させて fallback し、記録が null になることを確認する。
  it('resumes the exit intent when cleanup succeeded but its final write failed', async () => {
    const { config, sessionId, homeTranscriptPath } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'exit-final-write' })
      .execute(new AbortController().signal);
    const worktreePath = config.getWorktreeSettings()!.path;
    const result = await worktreeSessionService.leave(
      {
        config,
        sessionId,
        phase: 'runtime',
        recordWorktreeState: async (state) => {
          if (state === null) throw new Error('final write unavailable');
          await writer!.recordWorktreeState(state);
        },
      },
      { action: 'keep' },
    );
    expect(result).toMatchObject({
      action: 'keep',
      cleanup: { status: 'partial' },
    });
    expect(config.getWorkingDir()).toBe(repoRoot);
    expect(await readWorktreeOwnerState(worktreePath)).toBeNull();
    await writer!.recordMessages([
      createUserMessage('continue after interrupted exit'),
    ]);
    await writer!.flush();
    expect(
      (await readEntries(homeTranscriptPath))
        .filter((entry) => entry.type === 'user')
        .at(-1),
    ).toMatchObject({ cwd: repoRoot, gitBranch: 'main' });
    const state = (await readEntries(homeTranscriptPath))
      .filter((entry) => entry.type === 'worktree-state')
      .at(-1)!.worktreeSession!;
    expect(state.pendingExit).toBe(true);
    const freshConfig = makeFakeConfig({
      sessionId,
      targetDir: repoRoot,
      cwd: repoRoot,
    });
    expect(
      await worktreeSessionService.restore(
        {
          config: freshConfig,
          sessionId,
          phase: 'restore',
          recordWorktreeState: (...args) =>
            writer!.recordWorktreeState(...args),
        },
        state,
      ),
    ).toMatchObject({ status: 'fallback' });
    expect(
      (await readEntries(homeTranscriptPath))
        .filter((entry) => entry.type === 'worktree-state')
        .at(-1)!.worktreeSession,
    ).toBeNull();
  });

  // 【補足】作業中のディレクトリが linked worktree（source）内のサブディレクトリ（apps/desktop）のとき、新しく作る worktree の
  // cwd も同じ相対位置（<新 worktree>/apps/desktop）に対応付けられること。メインの checkout ではなく linked worktree が
  // 起点でも、相対パスの計算がずれないことを確認する。
  it('maps the project subdirectory from a linked source checkout into the new checkout', async () => {
    await fs.mkdir(path.join(repoRoot, 'apps/desktop'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, 'apps/desktop/app.txt'), 'fixture');
    execFileSync('git', ['add', '.'], { cwd: repoRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'app',
      ],
      { cwd: repoRoot, stdio: 'ignore' },
    );
    const sourceRoot = path.join(tempRoot, 'source');
    execFileSync('git', ['worktree', 'add', '-b', 'source', sourceRoot], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    const originalCwd = path.join(sourceRoot, 'apps/desktop');
    const prepared = await worktreeSessionService.prepare(
      { sessionId: randomUUID() },
      {
        kind: 'create',
        name: 'from-linked',
        originalCwd,
        projectRoot: originalCwd,
      },
    );
    expect(prepared.settings.worktreeCwd).toBe(
      path.join(prepared.settings.path, 'apps/desktop'),
    );
  });

  // 【補足】基本シナリオ: EnterWorktreeTool で入り、ExitWorktreeTool の keep で出る。
  // - enter 後: lifecycle は owner、ブランチは worktree-<名前>、process.cwd() とシェルの cwd が worktree になる。
  // - transcript ファイルはホーム側から移動しない（relocated エントリも出ない）。各メッセージには記録時点の
  //   cwd / gitBranch が付く（enter 前は main、worktree 内は worktree-runtime-keep）。
  // - exit 後: cwd は元に戻り、worktree ディレクトリは残り、worktree 側に transcript は作られず、
  //   worktree-state: null が記録される。
  it('moves one session into and back out of a worktree without moving its JSONL', async () => {
    const { config, homeTranscriptPath, sessionId } = await createRuntime();
    await writer!.recordMessages([
      createUserMessage('before enter', {
        uuid: '00000000-0000-4000-8000-000000000001',
      }),
    ]);

    const enterResult = await new EnterWorktreeTool(config)
      .build({ name: 'runtime-keep' })
      .execute(new AbortController().signal);

    expect(enterResult.error).toBeUndefined();
    const settings = config.getWorktreeSettings();
    expect(settings).toMatchObject({
      lifecycle: 'owner',
      originalCwd: repoRoot,
      worktreeBranch: 'worktree-runtime-keep',
      sessionId,
    });
    const worktreePath = settings!.path;
    const worktreeTranscriptPath = getSessionTranscriptPath(
      worktreePath,
      sessionId,
      configHome,
    );
    expect(process.cwd()).toBe(worktreePath);
    expect(currentCwdForTest()).toBe(worktreePath);
    expect(writer!.filePath).toBe(homeTranscriptPath);

    await writer!.recordMessages([
      createUserMessage('inside worktree', {
        uuid: '00000000-0000-4000-8000-000000000002',
      }),
    ]);
    await writer!.flush();
    const insideEntries = await readEntries(homeTranscriptPath);
    expect(
      insideEntries.find(
        (entry) =>
          entry.type === 'user' &&
          entry.uuid === '00000000-0000-4000-8000-000000000001',
      ),
    ).toMatchObject({ cwd: repoRoot, gitBranch: 'main' });
    expect(
      insideEntries.find(
        (entry) =>
          entry.type === 'user' &&
          entry.uuid === '00000000-0000-4000-8000-000000000002',
      ),
    ).toMatchObject({
      cwd: worktreePath,
      gitBranch: 'worktree-runtime-keep',
    });
    expect(
      insideEntries.some((entry) => entry.type === 'relocated'),
    ).toBe(false);
    expect(insideEntries).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: expect.objectContaining({
          worktreePath,
          lifecycle: 'owner',
        }),
      }),
    );

    const exitResult = await new ExitWorktreeTool(config)
      .build({ action: 'keep' })
      .execute(new AbortController().signal);

    expect(exitResult.error).toBeUndefined();
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(currentCwdForTest()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
    await expect(fs.access(worktreePath)).resolves.toBeUndefined();
    await expect(fs.access(worktreeTranscriptPath)).rejects.toThrow();

    await writer!.recordMessages([
      createUserMessage('after exit', {
        uuid: '00000000-0000-4000-8000-000000000003',
      }),
    ]);
    await writer!.flush();
    const finalEntries = await readEntries(homeTranscriptPath);
    expect(
      finalEntries.find(
        (entry) =>
          entry.type === 'user' &&
          entry.uuid === '00000000-0000-4000-8000-000000000003',
      ),
    ).toMatchObject({ type: 'user', cwd: repoRoot, gitBranch: 'main' });
    expect(finalEntries).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: null,
      }),
    );
  });

  // 【補足】明示的な keep で owner が解放されるので、後から別セッションがその worktree に path 指定で attach できること
  // （attached / enteredExisting: true）。keep しても owner が残ると、二度と誰も入れない worktree になってしまう。
  it('releases ownership on explicit keep so a later session can attach', async () => {
    const firstRuntime = await createRuntime();
    const firstEnter = await new EnterWorktreeTool(firstRuntime.config)
      .build({ name: 'kept-for-attach' })
      .execute(new AbortController().signal);
    expect(firstEnter.error).toBeUndefined();
    const keptWorktreePath = firstRuntime.config.getWorktreeSettings()!.path;
    expect(await readWorktreeOwnerState(keptWorktreePath)).toMatchObject({
      ownerSessionId: firstRuntime.sessionId,
    });

    const firstExit = await new ExitWorktreeTool(firstRuntime.config)
      .build({ action: 'keep' })
      .execute(new AbortController().signal);
    expect(firstExit.error).toBeUndefined();
    expect(await readWorktreeOwnerState(keptWorktreePath)).toBeNull();

    await writer!.close();
    writer = undefined;
    await store!.close();
    store = undefined;

    const secondRuntime = await createRuntime();
    const secondEnter = await new EnterWorktreeTool(secondRuntime.config)
      .build({ path: keptWorktreePath })
      .execute(new AbortController().signal);
    expect(secondEnter.error).toBeUndefined();
    expect(secondRuntime.config.getWorktreeSettings()).toMatchObject({
      path: keptWorktreePath,
      lifecycle: 'attached',
      enteredExisting: true,
    });

    const secondExit = await new ExitWorktreeTool(secondRuntime.config)
      .build({ action: 'keep' })
      .execute(new AbortController().signal);
    expect(secondExit.error).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    await expect(fs.access(keptWorktreePath)).resolves.toBeUndefined();
  });

  // 【補足】ユーザーが手動で作った既存の worktree に入ると attached になり、remove は「worktree を所有していない」として
  // 拒否され（ディレクトリも cwd もそのまま）、keep だけが許されること。keep 後も Git 登録とディレクトリは残る。
  // 自分で作っていない worktree を AI が削除してユーザーの作業を失わせないための制約。
  it('enters an existing registered worktree as attached and only allows keep', async () => {
    const manualWorktreePath = path.join(tempRoot, 'manual-existing');
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'manual-existing', manualWorktreePath, 'HEAD'],
      { cwd: repoRoot, stdio: 'ignore' },
    );
    const canonicalManualPath = await fs.realpath(manualWorktreePath);
    const { config, homeTranscriptPath } = await createRuntime();

    const entered = await new EnterWorktreeTool(config)
      .build({ path: canonicalManualPath })
      .execute(new AbortController().signal);

    expect(entered.error).toBeUndefined();
    expect(entered.toolUseResult).toMatchObject({
      worktreePath: canonicalManualPath,
      worktreeBranch: 'manual-existing',
    });
    expect(config.getWorktreeSettings()).toMatchObject({
      path: canonicalManualPath,
      lifecycle: 'attached',
      enteredExisting: true,
      originalCwd: repoRoot,
    });
    expect(config.getWorktreeSettings()).not.toHaveProperty('sessionId');
    expect(process.cwd()).toBe(canonicalManualPath);
    expect(writer!.filePath).toBe(homeTranscriptPath);
    await writer!.flush();
    expect(await readEntries(homeTranscriptPath)).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: expect.objectContaining({
          worktreePath: canonicalManualPath,
          lifecycle: 'attached',
          enteredExisting: true,
        }),
      }),
    );

    const refused = await new ExitWorktreeTool(config)
      .build({ action: 'remove', discard_changes: true })
      .execute(new AbortController().signal);
    expect(refused.llmContent).toContain('does not own the worktree');
    expect(config.getWorktreeSettings()?.path).toBe(canonicalManualPath);
    expect(process.cwd()).toBe(canonicalManualPath);
    await expect(fs.access(canonicalManualPath)).resolves.toBeUndefined();

    const kept = await new ExitWorktreeTool(config)
      .build({ action: 'keep' })
      .execute(new AbortController().signal);
    expect(kept.error).toBeUndefined();
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
    await expect(fs.access(canonicalManualPath)).resolves.toBeUndefined();
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
    ).toContain(`worktree ${canonicalManualPath}`);
    expect(await readEntries(homeTranscriptPath)).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: null,
      }),
    );
  });

  // 【補足】git に worktree として登録されていない普通のディレクトリへの path 指定 Enter は拒否され、状態は何も変わらないこと。
  it('rejects an existing directory that is not a registered worktree', async () => {
    const ordinaryDirectory = path.join(repoRoot, 'ordinary-directory');
    await fs.mkdir(ordinaryDirectory);
    const { config, homeTranscriptPath } = await createRuntime();

    const result = await new EnterWorktreeTool(config)
      .build({ path: ordinaryDirectory })
      .execute(new AbortController().signal);

    expect(result.error).toMatchObject({ type: 'execution_failed' });
    expect(result.llmContent).toContain('is not registered by git');
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
  });

  // 【補足】別の CLI セッション（another-session）が所有中の worktree には入れない（owned by another active ... session）。
  // 同じ worktree を 2 つのセッションが同時に編集する事故を防ぐ。
  it('rejects an existing worktree owned by another CLI session', async () => {
    const managedPath = path.join(
      repoRoot,
      '.qwen',
      'worktrees',
      'other-owner',
    );
    await fs.mkdir(path.dirname(managedPath), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'worktree-other-owner', managedPath, 'HEAD'],
      { cwd: repoRoot, stdio: 'ignore' },
    );
    await expect(
      claimWorktreeOwnership(managedPath, 'another-session'),
    ).resolves.toBe('owned');
    const { config, homeTranscriptPath } = await createRuntime('this-session');

    const result = await new EnterWorktreeTool(config)
      .build({ path: managedPath })
      .execute(new AbortController().signal);

    expect(result.error).toMatchObject({ type: 'execution_failed' });
    expect(result.llmContent).toContain(`owned by another active ${BRAND_NAME} session`);
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
  });

  // 【補足】自分が owner の worktree から、既存の兄弟 worktree（.qwen/worktrees/ 配下）へ切り替えるケース。
  // 旧 worktree は削除されずに残り（結果メッセージにも保存場所が出る）、その owner は解放され、
  // 新しい方は attached として記録される。最後に keep で出ても両方のディレクトリが残ること。
  it('switches from an owned worktree to a managed sibling and preserves the old worktree', async () => {
    const siblingPath = path.join(
      repoRoot,
      '.qwen',
      'worktrees',
      'switch-target',
    );
    await fs.mkdir(path.dirname(siblingPath), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'worktree-switch-target', siblingPath, 'HEAD'],
      { cwd: repoRoot, stdio: 'ignore' },
    );
    const { config, homeTranscriptPath, sessionId } = await createRuntime();
    const firstEnter = await new EnterWorktreeTool(config)
      .build({ name: 'switch-owner' })
      .execute(new AbortController().signal);
    expect(firstEnter.error).toBeUndefined();
    const oldWorktreePath = config.getWorktreeSettings()!.path;
    expect(await readWorktreeOwnerState(oldWorktreePath)).toMatchObject({
      ownerSessionId: sessionId,
    });

    const switched = await new EnterWorktreeTool(config)
      .build({ path: siblingPath })
      .execute(new AbortController().signal);

    expect(switched.error).toBeUndefined();
    expect(switched.llmContent).toContain(
      `previous worktree is preserved at ${oldWorktreePath}`,
    );
    expect(config.getWorktreeSettings()).toMatchObject({
      path: siblingPath,
      lifecycle: 'attached',
      enteredExisting: true,
      originalCwd: repoRoot,
    });
    expect(process.cwd()).toBe(siblingPath);
    await expect(fs.access(oldWorktreePath)).resolves.toBeUndefined();
    await expect(readWorktreeOwnerState(oldWorktreePath)).resolves.toBeNull();
    expect(writer!.filePath).toBe(homeTranscriptPath);
    await writer!.flush();
    expect(await readEntries(homeTranscriptPath)).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: expect.objectContaining({
          worktreePath: siblingPath,
          enteredExisting: true,
        }),
      }),
    );

    const kept = await new ExitWorktreeTool(config)
      .build({ action: 'keep' })
      .execute(new AbortController().signal);
    expect(kept.error).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
    await expect(fs.access(oldWorktreePath)).resolves.toBeUndefined();
    await expect(fs.access(siblingPath)).resolves.toBeUndefined();
  });

  // 【補足】入ってはいけないパスの拒否をまとめて確認する:
  // 1. 現在の作業ディレクトリ自身（current working directory）。
  // 2. worktree 内にいるときのメインの checkout（main working tree）。メインを attached 扱いすると隔離の意味がない。
  // 3. `git worktree lock` でロックされた worktree（locked by another worktree owner）。
  // いずれも拒否後は現在の worktree のまま変わらず、最後に remove で正常に片付けられる。
  it('rejects the current checkout, main checkout, and a Git-locked worktree path', async () => {
    const lockedPath = path.join(
      repoRoot,
      '.qwen',
      'worktrees',
      'locked-existing',
    );
    await fs.mkdir(path.dirname(lockedPath), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'locked-existing', lockedPath, 'HEAD'],
      { cwd: repoRoot, stdio: 'ignore' },
    );
    execFileSync('git', ['worktree', 'lock', '--reason', 'test', lockedPath], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    const { config, homeTranscriptPath } = await createRuntime();

    const currentResult = await new EnterWorktreeTool(config)
      .build({ path: repoRoot })
      .execute(new AbortController().signal);
    expect(currentResult.error).toMatchObject({ type: 'execution_failed' });
    expect(currentResult.llmContent).toContain('current working directory');

    const entered = await new EnterWorktreeTool(config)
      .build({ name: 'validation-owner' })
      .execute(new AbortController().signal);
    expect(entered.error).toBeUndefined();
    const ownedPath = config.getWorktreeSettings()!.path;

    const mainResult = await new EnterWorktreeTool(config)
      .build({ path: repoRoot })
      .execute(new AbortController().signal);
    expect(mainResult.error).toMatchObject({ type: 'execution_failed' });
    expect(mainResult.llmContent).toContain('main working tree');

    const lockedResult = await new EnterWorktreeTool(config)
      .build({ path: lockedPath })
      .execute(new AbortController().signal);
    expect(lockedResult.error).toMatchObject({ type: 'execution_failed' });
    expect(lockedResult.llmContent).toContain('locked by another worktree owner');
    expect(config.getWorktreeSettings()?.path).toBe(ownedPath);
    expect(process.cwd()).toBe(ownedPath);

    const removed = await new ExitWorktreeTool(config)
      .build({ action: 'remove', discard_changes: true })
      .execute(new AbortController().signal);
    expect(removed.error).toBeUndefined();
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
  });

  // 【補足】finalize（セッション終了時の後片付け API）の検証。remote-base ブランチ（main より 1 コミット先行）を HEAD にして
  // worktree を作り、元 checkout を main に戻す。worktree ブランチは元 checkout より「先」にあるが、worktree 内で
  // 独自の変更はしていないので、inspect では変更 0・コミット 0 と判定され、remove でディレクトリ・Git 登録・
  // ブランチがすべて削除されること（元 checkout との単純比較で「未マージのコミットあり」と誤判定しない）。
  it('finalize removes a clean worktree branch ahead of the original checkout', async () => {
    const { config, sessionId } = await createRuntime();
    execFileSync('git', ['checkout', '-b', 'remote-base'], { cwd: repoRoot });
    execFileSync(
      'git',
      [
        '-c', 'user.name=Test User',
        '-c', 'user.email=test-user@example.com',
        'commit', '--allow-empty', '-m', 'remote advance',
      ],
      { cwd: repoRoot },
    );
    const prepared = await worktreeSessionService.prepare(
      { sessionId },
      {
        kind: 'create',
        name: 'clean-remove',
        originalCwd: repoRoot,
        projectRoot: repoRoot,
        options: { baseRef: 'head' },
      },
    );
    execFileSync('git', ['checkout', 'main'], { cwd: repoRoot });
    const context = {
      config,
      sessionId,
      phase: 'runtime' as const,
      recordWorktreeState: (
        ...args: Parameters<typeof config.recordWorktreeState>
      ) => config.recordWorktreeState(...args),
    };
    await worktreeSessionService.enter(context, prepared);
    const settings = config.getWorktreeSettings()!;
    await expect(
      worktreeSessionService.finalize(context, { action: 'inspect' }),
    ).resolves.toMatchObject({ changedFiles: 0, commits: 0 });

    await expect(
      worktreeSessionService.finalize(context, { action: 'remove', force: false }),
    ).resolves.toEqual({ action: 'remove' });

    await expect(fs.access(settings.path)).rejects.toThrow();
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], {
        cwd: repoRoot,
        encoding: 'utf-8',
      }),
    ).not.toContain(settings.path);
    expect(
      spawnSync(
        'git',
        ['show-ref', '--verify', '--quiet', `refs/heads/${settings.worktreeBranch}`],
        { cwd: repoRoot },
      ).status,
    ).toBe(1);
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
  });

  // 【補足】worktree のブランチを別の checkout（other-checkout）でも使っているため git branch -d が失敗するケース。
  // finalize は worktree ディレクトリは削除しつつ、結果を partial（ブランチ削除失敗のメッセージ付き）として報告し、
  // セッションは元プロジェクトに戻ること。
  it('finalize reports partial cleanup when another checkout prevents branch deletion', async () => {
    const { config, sessionId } = await createRuntime();
    await new EnterWorktreeTool(config)
      .build({ name: 'shared-branch-remove' })
      .execute(new AbortController().signal);
    const settings = config.getWorktreeSettings()!;
    execFileSync(
      'git',
      ['worktree', 'add', '--force', path.join(tempRoot, 'other-checkout'), settings.worktreeBranch!],
      { cwd: repoRoot },
    );

    const result = await worktreeSessionService.finalize(
      {
        config,
        sessionId,
        phase: 'runtime',
        recordWorktreeState: (...args) => config.recordWorktreeState(...args),
      },
      { action: 'remove', force: false },
    );

    expect(result).toMatchObject({
      action: 'remove',
      cleanup: {
        status: 'partial',
        message: expect.stringContaining(`git branch delete failed for ${settings.worktreeBranch}`),
      },
    });
    await expect(fs.access(settings.path)).rejects.toThrow();
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
  });

  // 【補足】未コミットのファイル（untracked.txt）がある worktree の remove は拒否され（uncommitted file(s)）、
  // 何も変わらない。discard_changes: true（変更を破棄してよいという明示的な指示）を付けたときだけ削除される。
  // LLM の判断だけでユーザーの未保存作業が消えないようにするための二段階確認。
  it('refuses dirty removal, then removes only after explicit discard', async () => {
    const { config, homeTranscriptPath } = await createRuntime();
    await writer!.recordMessages([createUserMessage('start dirty removal')]);
    const enterResult = await new EnterWorktreeTool(config)
      .build({ name: 'runtime-remove' })
      .execute(new AbortController().signal);
    expect(enterResult.error).toBeUndefined();
    const worktreePath = config.getWorktreeSettings()!.path;
    await fs.writeFile(path.join(worktreePath, 'untracked.txt'), 'keep me\n');

    const refused = await new ExitWorktreeTool(config)
      .build({ action: 'remove' })
      .execute(new AbortController().signal);

    expect(refused.llmContent).toContain('uncommitted file(s)');
    expect(config.getWorktreeSettings()?.path).toBe(worktreePath);
    expect(process.cwd()).toBe(worktreePath);
    expect(writer!.filePath).toBe(homeTranscriptPath);
    await expect(fs.access(worktreePath)).resolves.toBeUndefined();

    const removed = await new ExitWorktreeTool(config)
      .build({ action: 'remove', discard_changes: true })
      .execute(new AbortController().signal);

    expect(removed.error).toBeUndefined();
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
    await expect(fs.access(worktreePath)).rejects.toThrow();
    const entries = await readEntries(homeTranscriptPath);
    expect(entries).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: null,
      }),
    );
  });

  // 【補足】worktree 側のバケット（worktree パスを基準にした transcript 保存先）に、同じセッション ID の JSONL が
  // 既に存在していても（ここでは sentinel 行を書いたファイル）、exit 時にそれを上書き・マージしないこと。
  // 現在の transcript はホーム側に留まり、無関係なファイルを壊さない。
  it('does not merge or overwrite a conflicting JSONL in the worktree bucket', async () => {
    const { config, homeTranscriptPath, sessionId } = await createRuntime();
    await writer!.recordMessages([createUserMessage('start conflict check')]);
    const enterResult = await new EnterWorktreeTool(config)
      .build({ name: 'runtime-collision' })
      .execute(new AbortController().signal);
    expect(enterResult.error).toBeUndefined();
    const worktreePath = config.getWorktreeSettings()!.path;
    const worktreeTranscriptPath = getSessionTranscriptPath(
      worktreePath,
      sessionId,
      configHome,
    );
    await fs.mkdir(path.dirname(worktreeTranscriptPath), { recursive: true });
    await fs.writeFile(worktreeTranscriptPath, '{"sentinel":true}\n');

    const exited = await new ExitWorktreeTool(config)
      .build({ action: 'keep' })
      .execute(new AbortController().signal);

    expect(exited.error).toBeUndefined();
    expect(config.getWorktreeSettings()).toBeUndefined();
    expect(process.cwd()).toBe(repoRoot);
    expect(writer!.filePath).toBe(homeTranscriptPath);
    expect(await fs.readFile(worktreeTranscriptPath, 'utf8')).toBe(
      '{"sentinel":true}\n',
    );
    expect(await readEntries(homeTranscriptPath)).toContainEqual(
      expect.objectContaining({
        type: 'worktree-state',
        worktreeSession: null,
      }),
    );
  });

  // 【補足】親セッションが既に worktree 内にいるとき、子エージェント（サブエージェント）用 worktree の置き場所を検証する。
  // resolveAgentWorktreeProjectRoot()（agents/run-agent.ts）は、第 2 引数 false ならメインリポジトリを、true なら親 worktree を返す。
  // 子 worktree は「メインリポジトリの .qwen/worktrees/ 配下」に作られ（worktree の中に worktree を入れ子にしない）、
  // それでいて fromCwd に親 worktree を指定することで、HEAD は親 worktree のコミット（parent-only.txt を含む）になる。
  it('roots a child-agent worktree at the main repository when the parent is already isolated', async () => {
    const { config } = await createRuntime();
    const entered = await new EnterWorktreeTool(config)
      .build({ name: 'runtime-parent' })
      .execute(new AbortController().signal);
    expect(entered.error).toBeUndefined();
    const parentWorktreePath = config.getWorktreeSettings()!.path;

    const childRoot = await resolveAgentWorktreeProjectRoot(
      parentWorktreePath,
      false,
    );
    expect(childRoot).toBe(repoRoot);
    expect(
      await resolveAgentWorktreeProjectRoot(parentWorktreePath, true),
    ).toBe(parentWorktreePath);

    await fs.writeFile(
      path.join(parentWorktreePath, 'parent-only.txt'),
      'parent worktree commit\n',
    );
    execFileSync('git', ['add', 'parent-only.txt'], {
      cwd: parentWorktreePath,
    });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test User',
        '-c',
        'user.email=test-user@example.com',
        'commit',
        '-m',
        'parent worktree change',
      ],
      { cwd: parentWorktreePath, stdio: 'ignore' },
    );
    const parentHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: parentWorktreePath,
      encoding: 'utf8',
    }).trim();

    const child = await createAgentWorktree(
      'agent-general-purpose-integration',
      childRoot,
      { baseRef: 'head', fromCwd: parentWorktreePath },
    );
    expect(child.gitRoot).toBe(repoRoot);
    expect(child.headCommit).toBe(parentHead);
    expect(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: child.worktreePath,
        encoding: 'utf8',
      }).trim(),
    ).toBe(parentHead);
    await expect(
      fs.readFile(path.join(child.worktreePath, 'parent-only.txt'), 'utf8'),
    ).resolves.toBe('parent worktree commit\n');
    expect(child.worktreePath).toBe(
      path.join(repoRoot, '.qwen', 'worktrees', 'agent-general-purpose-integration'),
    );
    expect(child.worktreePath).not.toContain(
      path.join(parentWorktreePath, '.qwen', 'worktrees'),
    );

    expect(
      await removeAgentWorktree(
        child.worktreePath,
        child.worktreeBranch,
        child.gitRoot,
      ),
    ).toBe(true);
    const removedParent = await new ExitWorktreeTool(config)
      .build({ action: 'remove', discard_changes: true })
      .execute(new AbortController().signal);
    expect(removedParent.error).toBeUndefined();
  });

  // 【補足】期限切れ（更新時刻を 1970 年に設定）のエージェント worktree でも、未追跡ファイルがあれば
  // cleanupStaleAgentWorktrees()（期限切れ掃除）で削除しないこと。refs/remotes/origin/main を作っておくのは、
  // 掃除処理が「リモートにマージ済みか」を比較する基準を用意するため【推測】。
  it('preserves an expired agent worktree that contains untracked files', async () => {
    execFileSync(
      'git',
      ['update-ref', 'refs/remotes/origin/main', 'HEAD'],
      { cwd: repoRoot, stdio: 'ignore' },
    );
    const child = await createAgentWorktree(
      'agent-general-purpose-abcdef0',
      repoRoot,
    );
    const untrackedPath = path.join(child.worktreePath, 'generated.txt');
    await fs.writeFile(untrackedPath, 'must survive cleanup\n');
    const expired = new Date(0);
    await fs.utimes(child.worktreePath, expired, expired);

    await expect(
      cleanupStaleAgentWorktrees(new Date(), repoRoot),
    ).resolves.toBe(0);
    await expect(fs.readFile(untrackedPath, 'utf8')).resolves.toBe(
      'must survive cleanup\n',
    );

    expect(
      await removeAgentWorktree(
        child.worktreePath,
        child.worktreeBranch,
        child.gitRoot,
      ),
    ).toBe(true);
  });

  // 【補足】期限切れ掃除は、所有権の証拠が無い worktree だけを削除する。
  // owned（正しい owner ファイルあり）と incomplete（壊れた owner ファイル '{'）は残し、unowned だけ削除する。
  // 壊れていても「誰かが所有しようとした痕跡」があるなら消さない（fail closed）。
  it.each(['owned', 'incomplete', 'unowned'] as const)(
    'only sweeps expired worktrees without ownership evidence: %s',
    async (ownership) => {
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      const child = await createAgentWorktree(
        'agent-cleanup-abcdef0',
        repoRoot,
        { baseRef: 'head' },
      );
      const layout = await resolveGitRepositoryLayout(child.worktreePath);
      const ownerPath = path.join(layout!.gitDir, 'qwen-worktree.json');
      if (ownership === 'owned') {
        await claimWorktreeOwnership(child.worktreePath, 'persisted-session');
      } else if (ownership === 'incomplete') {
        await fs.writeFile(ownerPath, '{');
      }
      const expired = new Date(0);
      await fs.utimes(child.worktreePath, expired, expired);

      const removed = await cleanupStaleAgentWorktrees(new Date(), repoRoot);
      expect(removed).toBe(ownership === 'unowned' ? 1 : 0);
      if (ownership === 'unowned') {
        await expect(fs.stat(child.worktreePath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } else {
        await expect(
          fs.readFile(path.join(child.worktreePath, 'README.md'), 'utf8'),
        ).resolves.toBe('# fixture\n');
        expect(await fs.readFile(ownerPath, 'utf8')).toContain(
          ownership === 'owned' ? 'persisted-session' : '{',
        );
      }
    },
  );

  // 【補足】同じ名前（slug）でエージェント worktree を再作成するとき、既存の checkout を再利用してよいのは
  // セッション所有の証拠が無い場合だけ。owned / incomplete では ownership エラーで拒否し、owner ファイルも中身も残す。
  // セッションが使っている worktree をサブエージェントが横取りしないため。
  it.each(['owned', 'incomplete', 'unowned'] as const)(
    'only resumes an agent checkout without session ownership evidence: %s',
    async (ownership) => {
      const slug = 'agent-resume-abcdef0';
      const child = await createAgentWorktree(slug, repoRoot, {
        baseRef: 'head',
      });
      const layout = await resolveGitRepositoryLayout(child.worktreePath);
      const ownerPath = path.join(layout!.gitDir, 'qwen-worktree.json');
      if (ownership === 'owned') {
        await claimWorktreeOwnership(child.worktreePath, 'persisted-session');
      } else if (ownership === 'incomplete') {
        await fs.writeFile(ownerPath, '{');
      }

      const resumed = createAgentWorktree(slug, repoRoot, { baseRef: 'head' });
      if (ownership === 'unowned') {
        await expect(resumed).resolves.toMatchObject({
          worktreePath: child.worktreePath,
        });
      } else {
        await expect(resumed).rejects.toThrow(/ownership/i);
        expect(await fs.readFile(ownerPath, 'utf8')).toContain(
          ownership === 'owned' ? 'persisted-session' : '{',
        );
      }
      await expect(
        fs.readFile(path.join(child.worktreePath, 'README.md'), 'utf8'),
      ).resolves.toBe('# fixture\n');
    },
  );

  // 【補足】セッション側の遷移（enter / leave）がパスを予約している間は、エージェント worktree を作成しない（in progress）。
  // 予約が外れた後なら同じパスに作成できる。セッション用とエージェント用の処理が同じ予約の仕組みで排他されていることの確認。
  it('does not create an agent checkout while a session transition reserves its path', async () => {
    const slug = 'agent-create-abcdef0';
    const target = path.join(repoRoot, '.qwen', 'worktrees', slug);
    await withWorktreeReservation(target, async () => {
      await expect(
        createAgentWorktree(slug, repoRoot, { baseRef: 'head' }),
      ).rejects.toThrow(/in progress/i);
      await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    await expect(
      createAgentWorktree(slug, repoRoot, { baseRef: 'head' }),
    ).resolves.toMatchObject({ worktreePath: target });
  });

  it.each([
    ['stale', 'tracked edit'],
    ['stale', 'detached commit'],
    ['bridge', 'tracked edit'],
    ['bridge', 'detached commit'],
  ] as const)(
    // 【補足】掃除処理の TOCTOU（Time Of Check To Time Of Use: 確認時と実行時の間に状態が変わる競合）対策の検証。
    // 掃除の対象スキャン後・予約取得の瞬間に、worktree へ新しい作業（追跡ファイルの編集、または detached HEAD でのコミット）が
    // 入ったケースを作り、stale（期限切れ掃除）でも bridge（WorktreeService.maybeCleanup）でも削除されないことを確認する。
    // モックの意図: withWorktreeReservation を包み、本物の予約を取った直後・本来の処理の直前に変更を差し込む。
    // 変更後に更新時刻を再び古くしているので、「ディレクトリの古さ」ではなく予約取得後の再確認で守られていることが分かる。
    'preserves %s cleanup when a %s is made before its reservation',
    async (cleanup, change) => {
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      const child = await createAgentWorktree(
        'agent-concurrent-abcdef0',
        repoRoot,
        {
          baseRef: 'head',
        },
      );
      const expired = new Date(0);
      await fs.utimes(child.worktreePath, expired, expired);
      const reserve = worktreeReservation.withWorktreeReservation;
      vi.spyOn(worktreeReservation, 'withWorktreeReservation').mockImplementation(
        (target, operation, reservations) =>
          reserve(
            target,
            async (reservation) => {
              // 真实写入发生在扫描之后；目录年龄不能代表已有文件或 HEAD 未变化。
              // 本物の書き込みはスキャンの後に起きる。ディレクトリが古いからといって、既存ファイルや HEAD が変わっていない保証にはならない。
              await fs.writeFile(
                path.join(child.worktreePath, 'README.md'),
                'new work\n',
              );
              if (change === 'detached commit') {
                execFileSync('git', ['checkout', '--detach'], {
                  cwd: child.worktreePath,
                  stdio: 'ignore',
                });
                execFileSync(
                  'git',
                  [
                    '-c',
                    'user.name=Test User',
                    '-c',
                    'user.email=test-user@example.com',
                    'commit',
                    '-am',
                    'new work',
                  ],
                  {
                    cwd: child.worktreePath,
                    stdio: 'ignore',
                  },
                );
              }
              await fs.utimes(child.worktreePath, expired, expired);
              return operation(reservation);
            },
            reservations,
          ),
      );

      if (cleanup === 'stale') {
        await expect(
          cleanupStaleAgentWorktrees(new Date(), repoRoot),
        ).resolves.toBe(0);
      } else {
        const bridge = new worktreeService.WorktreeService(repoRoot);
        await expect(
          bridge.maybeCleanup({
            name: path.basename(child.worktreePath),
            path: child.worktreePath,
            baseSha: child.headCommit,
            worktreeBranch: child.worktreeBranch,
          }),
        ).resolves.toBe(false);
      }
      await expect(
        fs.readFile(path.join(child.worktreePath, 'README.md'), 'utf8'),
      ).resolves.toBe('new work\n');
    },
  );

  // 【補足】期限切れ掃除のスキャン（cutoff 時刻で判定）の後に、同じエージェント checkout が再利用された場合、
  // removeAgentWorktree に staleCutoff を渡すと削除時に改めて古さを確認し、再利用で新しくなった checkout は消さない（false）。
  it('preserves an agent checkout reused after the stale cleanup scan', async () => {
    const slug = 'agent-reused-abcdef0';
    const child = await createAgentWorktree(slug, repoRoot, {
      baseRef: 'head',
    });
    const cutoff = new Date(Date.now() - 1000);
    await fs.utimes(child.worktreePath, new Date(0), new Date(0));
    expect((await fs.stat(child.worktreePath)).mtimeMs).toBeLessThan(
      cutoff.getTime(),
    );
    await createAgentWorktree(slug, repoRoot, { baseRef: 'head' });

    await expect(
      removeAgentWorktree(
        child.worktreePath,
        child.worktreeBranch,
        repoRoot,
        { staleCutoff: cutoff },
      ),
    ).resolves.toBe(false);
    await expect(
      fs.readFile(path.join(child.worktreePath, 'README.md'), 'utf8'),
    ).resolves.toBe('# fixture\n');
  });

  // 【補足】セッション側が予約を保持している間は、エージェント worktree の削除が false（削除しない）を返し、
  // 予約が外れた後なら削除できること。遷移中の checkout を足元から消さないための排他。
  it('does not remove an agent checkout while a session transition holds its reservation', async () => {
    const child = await createAgentWorktree('agent-cleanup-abcdef0', repoRoot, {
      baseRef: 'head',
    });
    const remove = () =>
      removeAgentWorktree(
        child.worktreePath,
        child.worktreeBranch,
        child.gitRoot,
      );
    await withWorktreeReservation(child.worktreePath, async () => {
      await expect(remove()).resolves.toBe(false);
      await expect(fs.stat(child.worktreePath)).resolves.toBeDefined();
    });
    await expect(remove()).resolves.toBe(true);
    await expect(fs.stat(child.worktreePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】エージェント worktree のブランチにコミットした後、checkout を main の detached HEAD に切り替えた状態。
  // checkout 自体はクリーンなので期限切れ掃除で削除される（1 件）が、未マージのコミットを持つブランチは残すこと
  // （ブランチまで消すとコミットが参照されなくなり、作業が失われる）。
  it('preserves unmerged branch commits when sweeping a clean detached agent checkout', async () => {
    const child = await createAgentWorktree('agent-history-abcdef0', repoRoot, {
      baseRef: 'head',
    });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test User',
        '-c',
        'user.email=test-user@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'preserve this work',
      ],
      { cwd: child.worktreePath, stdio: 'ignore' },
    );
    const committed = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: child.worktreePath,
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['checkout', '--detach', 'main'], {
      cwd: child.worktreePath,
      stdio: 'ignore',
    });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'main'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    await fs.utimes(child.worktreePath, new Date(0), new Date(0));

    await expect(
      cleanupStaleAgentWorktrees(new Date(), repoRoot),
    ).resolves.toBe(1);
    const retainedBranch = spawnSync(
      'git',
      ['rev-parse', '--verify', `refs/heads/${child.worktreeBranch}`],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(retainedBranch.status).toBe(0);
    expect(retainedBranch.stdout.trim()).toBe(committed);
  });

  // 【補足】既存のエージェント checkout を再利用するとき、作成時のブランチ名ではなく「実際の」ブランチを報告すること。
  // ユーザーがリネームしていればその名前、detached HEAD なら undefined。古い名前を返すと、後の削除処理が
  // 無関係なブランチを消すおそれがある。
  it.each(['renamed', 'detached'] as const)(
    'reports the actual branch when reusing a %s checkout',
    async (headState) => {
      const child = await createAgentWorktree(
        'agent-branch-abcdef0',
        repoRoot,
        {
          baseRef: 'head',
        },
      );
      execFileSync(
        'git',
        headState === 'renamed'
          ? ['branch', '-m', 'user-renamed-branch']
          : ['checkout', '--detach'],
        { cwd: child.worktreePath, stdio: 'ignore' },
      );
      const resumed = await worktreeService.getOrCreateWorktree(
        repoRoot,
        'agent-branch-abcdef0',
        { baseRef: 'head' },
      );
      expect(resumed.worktreeBranch).toBe(
        headState === 'renamed' ? 'user-renamed-branch' : undefined,
      );
    },
  );

  // 【補足】ユーザーがリネームしたブランチ（user-kept-branch）は、クリーンなエージェント checkout を削除しても残すこと。
  // 自動生成ではない名前のブランチはユーザーの意図的な成果物とみなす【推測】。
  it('keeps a user-renamed branch after removing its clean agent checkout', async () => {
    const child = await createAgentWorktree('agent-renamed-abcdef0', repoRoot, {
      baseRef: 'head',
    });
    execFileSync('git', ['branch', '-m', 'user-kept-branch'], {
      cwd: child.worktreePath,
      stdio: 'ignore',
    });
    await expect(
      removeAgentWorktree(child.worktreePath, 'user-kept-branch', repoRoot),
    ).resolves.toBe(true);
    expect(
      spawnSync(
        'git',
        ['show-ref', '--verify', 'refs/heads/user-kept-branch'],
        {
          cwd: repoRoot,
          stdio: 'ignore',
        },
      ).status,
    ).toBe(0);
  });

  // 【補足】bridge（WorktreeService クラス。createWorktreeService() で生成される、worktree の作成・後片付けをまとめた入口）でも、
  // セッションが所有する worktree を守ること。setup の再実行は ownership エラー、maybeCleanup は false（削除しない）で、
  // cwd もそのまま、owner も中身も残る。
  it.each(['setup', 'cleanup'] as const)(
    'preserves session-owned worktrees in the bridge %s entry point',
    async (operation) => {
      const service = new worktreeService.WorktreeService(repoRoot);
      const info = await service.setup('bridge-owned', { baseRef: 'head' });
      await claimWorktreeOwnership(info.path, 'persisted-session');
      if (operation === 'setup') {
        await expect(
          service.setup('bridge-owned', { baseRef: 'head' }),
        ).rejects.toThrow(/ownership/i);
      } else {
        process.chdir(info.path);
        await expect(service.maybeCleanup(info)).resolves.toBe(false);
        expect(process.cwd()).toBe(info.path);
      }
      expect(await readWorktreeOwnerState(info.path)).toMatchObject({
        ownerSessionId: 'persisted-session',
      });
      await expect(
        fs.readFile(path.join(info.path, 'README.md'), 'utf8'),
      ).resolves.toBe('# fixture\n');
    },
  );

  // 【補足】bridge の setup / cleanup も、セッション側の予約中は動かない（setup は in progress で拒否、cleanup は false）。
  // 予約が外れた後なら cleanup で削除できる。
  it.each(['setup', 'cleanup'] as const)(
    'respects a concurrent session reservation in the bridge %s entry point',
    async (operation) => {
      const service = new worktreeService.WorktreeService(repoRoot);
      const info = await service.setup('bridge-reserved', { baseRef: 'head' });
      await withWorktreeReservation(info.path, async () => {
        if (operation === 'setup') {
          await expect(
            service.setup('bridge-reserved', { baseRef: 'head' }),
          ).rejects.toThrow(/in progress/i);
        } else {
          await expect(service.maybeCleanup(info)).resolves.toBe(false);
        }
        await expect(
          fs.readFile(path.join(info.path, 'README.md'), 'utf8'),
        ).resolves.toBe('# fixture\n');
      });
      await expect(service.maybeCleanup(info)).resolves.toBe(true);
    },
  );

  // 【補足】名前を指定しない bridge の setup では、自動生成された名前のディレクトリに HEAD から checkout が作られる。
  // その checkout の中に process.cwd() がある状態で maybeCleanup しても、削除前に cwd を元リポジトリへ戻すこと
  // （削除済みディレクトリが cwd のままだと、以降のファイル操作やコマンド実行が失敗する）。
  it('creates and cleans an unnamed bridge checkout without leaving cwd inside it', async () => {
    const service = new worktreeService.WorktreeService(repoRoot);
    const info = await service.setup(undefined, { baseRef: 'head' });
    expect(info.created).toBe(true);
    expect(path.basename(info.path)).toBe(info.name);
    expect(info.baseSha).toBe(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
    );
    process.chdir(info.path);
    await expect(service.maybeCleanup(info)).resolves.toBe(true);
    expect(process.cwd()).toBe(repoRoot);
    await expect(fs.stat(info.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】bridge の checkout に変更（README.md の編集）があれば、maybeCleanup は削除せず false を返すこと。
  it('preserves modified bridge checkout files', async () => {
    const service = new worktreeService.WorktreeService(repoRoot);
    const info = await service.setup('bridge-modified', { baseRef: 'head' });
    await fs.writeFile(path.join(info.path, 'README.md'), 'keep my edits\n');
    await expect(service.maybeCleanup(info)).resolves.toBe(false);
    await expect(
      fs.readFile(path.join(info.path, 'README.md'), 'utf8'),
    ).resolves.toBe('keep my edits\n');
  });

  // 【補足】エージェント worktree の作成先に、別リポジトリ（nested）が登録した worktree がある場合、
  // 作成（再利用）は ownership / repository エラーで拒否し、削除も false を返して中身（keep.txt）を残すこと。
  it('rejects an agent checkout registered by a different repository', async () => {
    const slug = 'agent-foreign-abcdef0';
    const target = path.join(repoRoot, '.qwen', 'worktrees', slug);
    await createNestedCheckout(repoRoot, target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'another repository\n');

    await expect(
      createAgentWorktree(slug, repoRoot, { baseRef: 'head' }),
    ).rejects.toThrow(/ownership|repository/i);
    await expect(
      removeAgentWorktree(target, undefined, repoRoot),
    ).resolves.toBe(false);
    await expect(
      fs.readFile(path.join(target, 'keep.txt'), 'utf8'),
    ).resolves.toBe('another repository\n');
  });
});
