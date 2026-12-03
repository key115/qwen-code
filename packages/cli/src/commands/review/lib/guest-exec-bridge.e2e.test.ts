/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: firecracker microVM ブリッジを通した、レビューの build-test / test-delta / test-efficacy の
// 端から端まで（E2E）のテスト。実際の VM は起動せず、ホストの能力検査（sandbox-backends.ts の hostProbe）を
// 「KVM・firecracker・jailer あり」と偽装し、microVM 内のゲストエージェントの代わりに本物の UDS で話す子プロセス
// （SESSION_GUEST_AGENT_SCRIPT）を立てる。これにより Linux CI・macOS のどちらでも、次を確認できる:
//   - 外部フォークの PR の依存インストール（npm ci）→ ビルド → テストが、ホストの node_modules なしでゲストのセッション内で完結する
//   - ホストの秘密（HOST_GH_TOKEN）がゲストに渡らず、ホストの作業ツリーも変更されない
//   - ゲストのセッションの後片付け（C フレーム）が拒否されたとき、その理由が executionBoundary.note に出る
//   - インストールが「終了コード 0 だが完了の目印（lockfile completeness marker）なし」の場合を、成功ではなく未実行として扱う
//   - インストールに失敗したセッションでは、プローブ（テスト実行）を再試行・再実行しない
// 対象の本番コード: packages/cli/src/commands/review/build-test.ts（runBuildTest）、test-delta.ts（runTestDelta）、
// test-efficacy.ts（runControlMutant / testEfficacyCommand）、lib/guest-exec-bridge.ts（closeGuestSessionSync）。
import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ReviewBackendProbe } from './sandbox-backends.js';

const IS_WINDOWS = process.platform === 'win32';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る（vi.mock は import より前に巻き上げられるため、
// 通常の変数はファクトリ内から参照できない）。テストごとに probeOverride.current に偽のホスト能力を入れて切り替える。
const probeOverride = vi.hoisted(() => ({
  current: null as ReviewBackendProbe | null,
}));

// 【補足】sandbox-backends.js を部分モックする: 本物の実装をそのまま使い、selectReviewSandboxBackend の hostProbe だけを
// probeOverride.current で差し替える。これでバックエンド選択の本物のロジックを通しつつ、firecracker が使える環境を装える。
vi.mock('./sandbox-backends.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sandbox-backends.js')>();
  return {
    ...actual,
    selectReviewSandboxBackend: (
      opts: Parameters<typeof actual.selectReviewSandboxBackend>[0],
    ) =>
      actual.selectReviewSandboxBackend({
        ...opts,
        hostProbe: opts.hostProbe ?? probeOverride.current ?? undefined,
      }),
  };
});

import { isolateOperatorReviewSettings } from './test-utils.js';
import { runBuildTest } from '../build-test.js';
import { runTestDelta } from '../test-delta.js';
import { runControlMutant, testEfficacyCommand } from '../test-efficacy.js';
import { closeGuestSessionSync } from './guest-exec-bridge.js';

// 【補足】ゲストエージェントの代役（ESM スクリプトをテンプレートリテラルで保持し、`node --input-type=module -e` で起動する）。
// 文字列内の `//` コメントは実行時の値の一部なので訳していない。その意味: close-refuse モードは「exec は受け付けるが後片付けは拒否する」
// 相手で、セッションが残るため、クライアントは理由を executionBoundary.note に出さなければならない。また fault-injection 用のモードでは、
// install が終了コード 0 で終わるのに完了の目印を書かない（pnpm の .modules.yaml 検査のテストでは npm の目印だけを偽装して書く）。
// 受け取った各実行要求（コマンド・種別・ワークスペースモード・セッション ID）を scratch/requests.ndjson に 1 行ずつ記録し、
// テストはそれを読んで「どのコマンドが何回、どのモードで送られたか」を検証する。
const SESSION_GUEST_AGENT_SCRIPT = `
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

const [socketPath, scratchBase, mode] = process.argv.slice(1);
const enc = (kind, payload) => {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const h = Buffer.allocUnsafe(5);
  h[0] = kind.charCodeAt(0);
  h.writeUInt32BE(body.length, 1);
  return Buffer.concat([h, body]);
};
const sha = (b) => createHash('sha256').update(b).digest('hex');

const server = createServer((sock) => {
  let buf = Buffer.alloc(0);
  let curFile = null;
  let fileChunks = [];
  const uploadedFiles = [];

  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 5) {
      const kind = String.fromCharCode(buf[0]);
      const len = buf.readUInt32BE(1);
      if (buf.length < 5 + len) break;
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);

      if (kind === 'H') {
        sock.write(enc('A', payload.toString('utf8')));
      } else if (kind === 'F') {
        curFile = JSON.parse(payload.toString('utf8'));
        fileChunks = [];
      } else if (kind === 'D') {
        fileChunks.push(Buffer.from(payload));
      } else if (kind === 'V') {
        const expected = payload.toString('utf8');
        const content = Buffer.concat(fileChunks);
        if (!curFile || sha(content) !== expected) {
          sock.write(enc('R', 'file digest mismatch'));
          sock.end();
          return;
        }
        uploadedFiles.push({ path: curFile.path, content });
        curFile = null;
        fileChunks = [];
      } else if (kind === 'C') {
        const closeRequest = JSON.parse(payload.toString('utf8'));
        const sid = closeRequest.workspaceSessionId;
        if (mode === 'close-refuse') {
          // Accept exec, refuse cleanup: the session survives and the client
          // must surface WHY in executionBoundary.note.
          sock.write(enc('R', 'cleanup refused by peer'));
          sock.end();
          return;
        }
        rmSync(join(scratchBase, 'session-' + sid), { recursive: true, force: true });
        sock.write(enc('Z', JSON.stringify({
          runId: closeRequest.runId,
          workspaceSessionId: sid,
          sessionSha256: sha(sid),
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutSha256: sha(Buffer.alloc(0)),
          stderrSha256: sha(Buffer.alloc(0)),
        })));
        sock.end();
        return;
      } else if (kind === 'X') {
        const req = JSON.parse(payload.toString('utf8'));
        const isSession = typeof req.workspaceSessionId === 'string' && req.workspaceSessionId.length > 0;
        const guestDir = isSession
          ? join(scratchBase, 'session-' + req.workspaceSessionId)
          : mkdtempSync(join(scratchBase, 'guest-'));
        const cleanup = () => {
          if (!isSession) rmSync(guestDir, { recursive: true, force: true });
        };

        if (isSession) {
          const wsMode = req.workspaceMode || 'replace';
          if (wsMode === 'replace') {
            rmSync(guestDir, { recursive: true, force: true });
            mkdirSync(guestDir, { recursive: true });
          } else if (!existsSync(guestDir)) {
            mkdirSync(guestDir, { recursive: true });
          }
        }
        if (req.workspaceMode !== 'reuse') {
          for (const f of uploadedFiles) {
            const dest = join(guestDir, f.path);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, f.content);
          }
        }

        // Optional fault-injection mode: install exits 0 but omits the completeness marker
        // (or writes only a decoy npm marker when testing pnpm's .modules.yaml check).
        const cmdToRun =
          mode === 'fake-install-no-marker' && req.kind === 'install'
            ? 'mkdir -p node_modules && echo FAKE_INSTALL_NO_MARKER'
            : mode === 'fake-pnpm-decoy-npm-marker' && req.kind === 'install'
              ? 'mkdir -p node_modules && echo "{}" > node_modules/.package-lock.json && echo FAKE_PNPM_DECOY'
              : mode === 'install-exit-1' && req.kind === 'install'
                ? 'exit 1'
                : req.command;
        try {
          appendFileSync(
            join(scratchBase, 'requests.ndjson'),
            JSON.stringify({
              command: req.command,
              kind: req.kind,
              workspaceMode: req.workspaceMode,
              workspaceSessionId: req.workspaceSessionId,
            }) + String.fromCharCode(10),
          );
        } catch {}

        const child = spawn('/bin/sh', ['-c', cmdToRun], {
          cwd: join(guestDir, req.workdir || '.'),
          env: { PATH: process.env.PATH || '/usr/bin:/bin', ...req.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const outParts = [];
        const errParts = [];
        const writeChunked = (k, b) => {
          for (let off = 0; off < b.length; off += 65536) {
            sock.write(enc(k, b.subarray(off, Math.min(off + 65536, b.length))));
          }
        };
        child.stdout.on('data', (d) => { outParts.push(d); writeChunked('O', d); });
        child.stderr.on('data', (d) => { errParts.push(d); writeChunked('E', d); });
        child.on('close', (code, sig) => {
          const outBuf = Buffer.concat(outParts);
          const errBuf = Buffer.concat(errParts);
          sock.write(enc('Z', JSON.stringify({
            exitCode: code,
            signal: sig,
            timedOut: false,
            stdoutSha256: sha(outBuf),
            stderrSha256: sha(errBuf),
          })));
          sock.end();
          cleanup();
        });
      }
    }
  });
});

server.listen(socketPath, () => process.stdout.write('READY\\n'));
`;

// 【補足】上のスクリプトを指定モードで子プロセスとして起動し、READY が出るまで最大 10 秒待つ。
async function startSessionGuestAgent(
  socketPath: string,
  scratchBase: string,
  mode:
    | 'normal'
    | 'fake-install-no-marker'
    | 'fake-pnpm-decoy-npm-marker'
    | 'install-exit-1'
    | 'close-refuse' = 'normal',
): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      SESSION_GUEST_AGENT_SCRIPT,
      socketPath,
      scratchBase,
      mode,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  await new Promise<void>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(
      () => reject(new Error(`guest agent start timeout: ${stderr}`)),
      10_000,
    );
    child.stdout?.on('data', (d: Buffer) => {
      if (d.toString('utf8').includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`guest agent exited (${code}): ${stderr}`));
    });
  });
  return child;
}

// 【補足】ネットワークなしで `npm ci` できる最小の npm プロジェクトを wt に作る。依存はローカルの file:./dep で、
// その中に vitest の偽物（引数のテストファイルに QWEN-REVIEW-POSITIVE-CONTROL を含めば失敗と報告する）を bin として持つ。
// build スクリプトは依存の値を dist/built.txt に書き、test スクリプトはそれを読んで HOST_GH_TOKEN の有無も出力する。
function createOfflineInstallableFixture(wt: string): void {
  mkdirSync(join(wt, 'dep'), { recursive: true });
  mkdirSync(join(wt, 'src'), { recursive: true });
  writeFileSync(
    join(wt, 'dep', 'package.json'),
    JSON.stringify({
      name: 'local-dep',
      version: '1.0.0',
      main: 'index.cjs',
      bin: { vitest: './vitest.cjs' },
    }),
  );
  writeFileSync(
    join(wt, 'dep', 'index.cjs'),
    'module.exports = { greeting: "FROM_GUEST_INSTALLED_DEP" };\n',
  );
  // Offline local vitest stub installed by `npm ci` into guest node_modules/.bin/vitest
  // so `npx --no-install vitest` runs in milliseconds even under `--network none`.
  // `npm ci` でゲストの node_modules/.bin/vitest に入る、オフラインのローカル vitest の偽物。
  // `--network none` の下でも `npx --no-install vitest` がミリ秒で動く。
  writeFileSync(
    join(wt, 'dep', 'vitest.cjs'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const results = files.map((f) => {
  let failed = false;
  try {
    if (fs.readFileSync(f, 'utf8').includes('QWEN-REVIEW-POSITIVE-CONTROL')) failed = true;
  } catch { failed = true; }
  return { name: path.resolve(f), assertionResults: [{ status: failed ? 'failed' : 'passed' }] };
});
process.stdout.write(JSON.stringify({ success: results.every((r) => r.assertionResults[0].status === 'passed'), testResults: results }));
process.exit(results.every((r) => r.assertionResults[0].status === 'passed') ? 0 : 1);
`,
  );
  chmodSync(join(wt, 'dep', 'vitest.cjs'), 0o755);
  writeFileSync(
    join(wt, 'package.json'),
    JSON.stringify({
      name: 'fork-install-fixture',
      version: '1.0.0',
      dependencies: { 'local-dep': 'file:./dep' },
      scripts: {
        build:
          "node -e \"const d=require('local-dep'); const fs=require('fs'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/built.txt', d.greeting); console.log('BUILD:' + d.greeting)\"",
        test: "node -e \"const d=require('local-dep'); const fs=require('fs'); const b=fs.readFileSync('dist/built.txt','utf8'); console.log('TEST:' + b + ':' + d.greeting + ':secret=' + Boolean(process.env.HOST_GH_TOKEN))\"",
      },
    }),
  );
  writeFileSync(join(wt, 'src', 'index.ts'), 'export const x = 1;\n');
  // Generate a real package-lock.json offline without installing host node_modules.
  // ホストの node_modules をインストールせずに、オフラインで本物の package-lock.json を生成する。
  execFileSync('npm', ['install', '--package-lock-only', '--offline'], {
    cwd: wt,
    stdio: 'ignore',
    timeout: 30_000,
  });
  rmSync(join(wt, 'node_modules'), { recursive: true, force: true });
}

// 【補足】Windows 以外で実行する E2E のグループ。afterEach で偽のホスト能力・環境変数の差し替えを戻し、子プロセスと一時ディレクトリを片付ける。
// 各テストは isolateOperatorReviewSettings() で運用者のレビュー設定の影響を遮断し、finally で dispose() する。
describe.skipIf(IS_WINDOWS)(
  'firecracker microVM bridge cross-platform E2E (install -> build -> test & test-delta)',
  () => {
    const tmpDirs: string[] = [];
    const children: ChildProcess[] = [];

    afterEach(() => {
      probeOverride.current = null;
      vi.unstubAllEnvs();
      for (const c of children.splice(0)) {
        try {
          c.kill('SIGKILL');
        } catch {
          // Already exited.
          // すでに終了している。
        }
      }
      for (const d of tmpDirs.splice(0)) {
        rmSync(d, { recursive: true, force: true });
      }
    });

    // 【補足】正常系の全体の流れ: 外部フォークの PR（isCrossRepository: true, authorAssociation: NONE）を tiered 設定で runBuildTest し、
    // ゲストの永続セッション内で install → build → test が成功し、後片付けも clean になることを確認する。続けて runTestDelta でも
    // 同じブリッジを通り、ベースで成功・PR で失敗するテストが「新たな失敗（netNew）」として報告されることを確認する。
    it('installs dependencies, builds, and tests an external fork PR inside a persistent firecracker guest session with zero host node_modules', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-fc-e2e-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const wt = join(dir, 'fork-wt');
        mkdirSync(scratch, { recursive: true });
        createOfflineInstallableFixture(wt);
        expect(existsSync(join(wt, 'node_modules'))).toBe(false);

        const sockPath = join(dir, 'fc.sock');
        children.push(
          await startSessionGuestAgent(sockPath, scratch, 'normal'),
        );

        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };

        const planPath = join(dir, 'fork-plan.json');
        writeFileSync(
          planPath,
          JSON.stringify({
            prNumber: '901',
            isCrossRepository: true,
            authorAssociation: 'NONE',
            diffStat: { files: 1 },
            files: [{ path: 'src/index.ts', binary: false }],
          }),
        );

        vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');
        vi.stubEnv('HOST_GH_TOKEN', 'secret-must-stay-on-host');

        const rep = runBuildTest({
          plan: planPath,
          worktree: wt,
          out: join(dir, 'bt.json'),
          timeout: 60,
          install: true,
          buildOnly: false,
        });

        expect(rep.toolchain).toBe('npm');
        expect(rep.ok).toBe(true);
        expect(rep.install?.exitCode).toBe(0);
        expect(rep.build[0]?.output).toContain(
          'BUILD:FROM_GUEST_INSTALLED_DEP',
        );
        expect(rep.test[0]?.output).toContain(
          'TEST:FROM_GUEST_INSTALLED_DEP:FROM_GUEST_INSTALLED_DEP:secret=false',
        );
        expect(rep.executionBoundary).toMatchObject({
          policy: 'tiered',
          prTrust: 'external',
          executionClass: 'hardware-isolated',
          backend: 'firecracker',
          // build-test's OWN aggregated close status, not just the backend:
          // dropping the closeStatus aggregation must turn this red.
          // バックエンドの値だけでなく、build-test 自身が集約した後片付けの状態。closeStatus の集約を落とすとここが赤になる必要がある。
          teardownStatus: 'clean',
        });

        // Host worktree remained untouched (no RW mount) and guest session was cleaned up via 'C'.
        // ホストの作業ツリーは変更されておらず（読み書きマウントなし）、ゲストのセッションは 'C' で片付けられた。
        expect(existsSync(join(wt, 'node_modules'))).toBe(false);
        expect(existsSync(join(wt, 'dist'))).toBe(false);
        expect(
          readdirSync(scratch).filter((d) => d.startsWith('session-')),
        ).toEqual([]);

        // Also exercise runTestDelta through the firecracker bridge on Linux CI & macOS.
        // Use build-test's real emitter command (`npm test`), not `node -e`,
        // which is deliberately rejected by test-delta's execution grammar.
        // Linux CI と macOS で、runTestDelta も firecracker ブリッジ経由で動かす。`node -e` ではなく build-test の本物の出力コマンド（`npm test`）を使う。
        // `node -e` は test-delta の実行文法が意図的に拒否するからである。
        const failedBt = join(dir, 'failed-bt.json');
        writeFileSync(
          failedBt,
          JSON.stringify({
            ...rep,
            ok: false,
            note: 'forced failing test for the net-new control report',
            test: [
              {
                ...rep.test[0]!,
                exitCode: 1,
                output: 'FAIL src/index.test.ts',
                failingFiles: ['src/index.test.ts'],
              },
            ],
          }),
        );
        // A delta baseline is a BUILT base tree (as `base-tree` promises), not
        // merely the PR source: seed the fixture's build artifact too.
        // 差分のベースラインは（`base-tree` が保証するとおり）ビルド済みのベースツリーであり、PR のソースだけではない。テストデータのビルド成果物も用意する。
        mkdirSync(join(wt, 'dist'), { recursive: true });
        writeFileSync(
          join(wt, 'dist', 'built.txt'),
          'FROM_GUEST_INSTALLED_DEP',
        );
        const delta = runTestDelta({
          report: failedBt,
          baseline: wt,
          plan: planPath,
          timeout: 30,
        });
        expect(delta.executionBoundary).toMatchObject({
          policy: 'tiered',
          prTrust: 'external',
          executionClass: 'hardware-isolated',
          backend: 'firecracker',
          teardownStatus: 'clean',
        });
        expect(delta.entries).toHaveLength(1);
        expect(delta.entries[0]?.base.exitCode).toBe(0);
        expect(delta.netNew).toEqual(['src/index.test.ts']);
        const requests = readFileSync(join(scratch, 'requests.ndjson'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { command: string });
        expect(
          requests.filter((r) => r.command === 'npm ci --no-audit --no-fund')
            .length,
        ).toBeGreaterThanOrEqual(2);
        expect(requests.some((r) => r.command === 'npm test')).toBe(true);
        expect(
          readdirSync(scratch).filter((d) => d.startsWith('session-')),
        ).toEqual([]);
      } finally {
        settingsGuard.dispose();
      }
    }, 60_000);

    // 【補足】ゲストでの依存インストールが失敗（exit 1）したら、同じ VM セッションで runControlMutant を 2 回呼んでも
    // npm ci は 1 回しか送られず、vitest（プローブ）も一度も実行されないことを確認する。失敗したインストールの上でテストを走らせても
    // 意味のある結果にならず、時間を浪費するため。vmSession は呼び出しをまたいで状態（割り当て済み・インストール試行済み）を保持する。
    it('never retries or reruns probes after a failed guest dependency install', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-eff-fail-install-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const wt = join(dir, 'probe-wt');
        mkdirSync(scratch, { recursive: true });
        createOfflineInstallableFixture(wt);
        const probeFile = 'src/index.test.ts';
        writeFileSync(
          join(wt, probeFile),
          'import { it } from "vitest";\nit("dummy", () => {});\n',
        );
        // `runControlMutant`'s own tracked-tree guard intentionally precedes
        // the bridge: use a real Git worktree so the install path is reached.
        // `runControlMutant` 自身の「追跡されたツリー」のガードは意図的にブリッジより先に動く。インストールの経路に到達するよう、本物の Git の作業ツリーを使う。
        execFileSync('git', ['init', '-q'], { cwd: wt });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], {
          cwd: wt,
        });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wt });
        execFileSync('git', ['add', '.'], { cwd: wt });
        execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: wt });
        const sockPath = join(dir, 'eff-fail.sock');
        children.push(
          await startSessionGuestAgent(sockPath, scratch, 'install-exit-1'),
        );
        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };
        vi.stubEnv('QWEN_REVIEW_FORCE_HARDWARE', '1');
        const vmSession: Parameters<typeof runControlMutant>[7] = {
          sessionId: 'eff-failed-install-1',
          socketPath: sockPath,
          sessionAllocated: false,
          installAttempted: false,
        };
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(() =>
            runControlMutant(
              wt,
              probeFile,
              undefined,
              () => 1,
              wt,
              undefined,
              undefined,
              vmSession,
            ),
          ).toThrow(/microVM dependency install exited 1/);
        }
        expect(vmSession?.sessionAllocated).toBe(true);
        expect(vmSession?.installAttempted).toBe(true);
        const requests = readFileSync(join(scratch, 'requests.ndjson'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { command: string });
        expect(
          requests.filter((r) => r.command === 'npm ci --no-audit --no-fund'),
        ).toHaveLength(1);
        expect(requests.some((r) => r.command.includes('vitest'))).toBe(false);
        expect(closeGuestSessionSync(sockPath, 'eff-failed-install-1').ok).toBe(
          true,
        );
      } finally {
        settingsGuard.dispose();
      }
    }, 30_000);

    // 【補足】ゲストが後片付け（C）を拒否する close-refuse モードで、build-test と test-delta の executionBoundary が
    // teardownStatus: 'partial' になり、note に「後片付けを検証できなかった」理由が含まれることを確認する。
    it('surfaces the close failure reason in the build-test and test-delta boundary notes', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-close-note-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const wt = join(dir, 'wt');
        mkdirSync(scratch, { recursive: true });
        createOfflineInstallableFixture(wt);
        const sockPath = join(dir, 'refuse.sock');
        children.push(
          await startSessionGuestAgent(sockPath, scratch, 'close-refuse'),
        );
        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };
        const planPath = join(dir, 'plan.json');
        writeFileSync(
          planPath,
          JSON.stringify({
            prNumber: '903',
            isCrossRepository: true,
            authorAssociation: 'NONE',
            diffStat: { files: 1 },
            files: [{ path: 'src/index.ts', binary: false }],
          }),
        );
        vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');
        const rep = runBuildTest({
          plan: planPath,
          worktree: wt,
          out: join(dir, 'bt.json'),
          timeout: 60,
          install: true,
          buildOnly: false,
        });
        expect(rep.executionBoundary?.teardownStatus).toBe('partial');
        expect(rep.executionBoundary?.note).toContain(
          'cleanup could not be fully verified',
        );
        expect(rep.executionBoundary?.note).toContain(
          'no complete session-bound close ACK',
        );

        mkdirSync(join(wt, 'dist'), { recursive: true });
        writeFileSync(
          join(wt, 'dist', 'built.txt'),
          'FROM_GUEST_INSTALLED_DEP',
        );
        const failedBt = join(dir, 'failed.json');
        writeFileSync(
          failedBt,
          JSON.stringify({
            ...rep,
            ok: false,
            test: [
              {
                ...rep.test[0]!,
                exitCode: 1,
                output: 'FAIL src/index.test.ts',
                failingFiles: ['src/index.test.ts'],
              },
            ],
          }),
        );
        const delta = runTestDelta({
          report: failedBt,
          baseline: wt,
          plan: planPath,
          timeout: 30,
        });
        expect(delta.executionBoundary?.teardownStatus).toBe('partial');
        expect(delta.executionBoundary?.note).toContain(
          'cleanup could not be verified',
        );
        expect(delta.executionBoundary?.note).toContain(
          'no complete session-bound close ACK',
        );
      } finally {
        settingsGuard.dispose();
      }
    }, 60_000);

    // 【補足】同じく後片付けの拒否を、test-efficacy の CLI ハンドラー（testEfficacyCommand.handler）経由で確認する。
    // そのためにワークスペース構成のリポジトリを作り、base コミットと PR コミットを積んで、リンクされたワークツリーを用意している。
    it('surfaces the close failure reason in the test-efficacy boundary note', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-eff-close-note-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const repo = join(dir, 'repo');
        const wt = join(dir, 'wt');
        mkdirSync(scratch, { recursive: true });
        createOfflineInstallableFixture(repo);
        // `test-efficacy` probes workspace members (`isWorkspaceMember`).
        // `test-efficacy` はワークスペースのメンバーをプローブする（`isWorkspaceMember`）。そのため workspaces 設定を加える。
        const pkg = JSON.parse(
          readFileSync(join(repo, 'package.json'), 'utf8'),
        ) as Record<string, unknown>;
        pkg['workspaces'] = ['packages/*'];
        writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));
        mkdirSync(join(repo, 'packages', 'lib', 'src'), { recursive: true });
        writeFileSync(
          join(repo, 'packages', 'lib', 'package.json'),
          JSON.stringify({ name: '@fixture/lib', version: '1.0.0' }),
        );
        writeFileSync(
          join(repo, 'packages', 'lib', 'src', 'index.ts'),
          'export const x = 1;\n',
        );
        execFileSync('npm', ['install', '--package-lock-only', '--offline'], {
          cwd: repo,
          stdio: 'ignore',
          timeout: 30_000,
        });
        rmSync(join(repo, 'node_modules'), { recursive: true, force: true });
        const git = (...a: string[]) =>
          execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
        git('init', '-q', '-b', 'main');
        git('config', 'user.email', 't@e.com');
        git('config', 'user.name', 'T');
        git('add', '.');
        git('commit', '-q', '-m', 'base');
        const baseSha = git('rev-parse', 'HEAD').trim();

        writeFileSync(
          join(repo, 'packages', 'lib', 'src', 'index.ts'),
          'export const x = 2;\n',
        );
        writeFileSync(
          join(repo, 'packages', 'lib', 'src', 'index.test.ts'),
          'import { x } from "./index.js";\nimport { it, expect } from "vitest";\nit("t", () => expect(x).toBe(2));\n',
        );
        git('add', '.');
        git('commit', '-q', '-m', 'pr');
        git('worktree', 'add', '-q', '--detach', wt, 'HEAD');

        const sockPath = join(dir, 'eff-close-refuse.sock');
        children.push(
          await startSessionGuestAgent(sockPath, scratch, 'close-refuse'),
        );
        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };
        const planPath = join(dir, 'plan.json');
        writeFileSync(
          planPath,
          JSON.stringify({
            prNumber: '904',
            isCrossRepository: true,
            authorAssociation: 'NONE',
            diffStat: { files: 2 },
            files: [
              {
                path: 'packages/lib/src/index.ts',
                kind: 'source',
                binary: false,
              },
              {
                path: 'packages/lib/src/index.test.ts',
                kind: 'test',
                binary: false,
              },
            ],
          }),
        );
        const effOut = join(dir, 'efficacy.json');
        vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');

        const runHandler = testEfficacyCommand.handler as unknown as (a: {
          report: string;
          worktree: string;
          base: string;
          out: string;
        }) => Promise<void>;
        await runHandler({
          report: planPath,
          worktree: wt,
          base: baseSha,
          out: effOut,
        });

        const eff = JSON.parse(readFileSync(effOut, 'utf8')) as {
          executionBoundary?: {
            backend?: string;
            teardownStatus?: string;
            note?: string;
          };
        };
        expect(eff.executionBoundary?.backend).toBe('firecracker');
        expect(eff.executionBoundary?.teardownStatus).toBe('partial');
        expect(eff.executionBoundary?.note).toContain(
          'cleanup could not be fully verified',
        );
        expect(eff.executionBoundary?.note).toContain(
          'no complete session-bound close ACK',
        );
      } finally {
        settingsGuard.dispose();
      }
    }, 60_000);

    // 【補足】pnpm のプロジェクトでは、インストール完了の目印として npm の node_modules/.package-lock.json ではなく
    // node_modules/.modules.yaml を確認することを検証する。ゲストが npm の目印だけを偽装しても、未実行として失敗側に倒す。
    it('probes node_modules/.modules.yaml (not .package-lock.json) for pnpm test-efficacy installs', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-eff-pnpm-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const wt = join(dir, 'pnpm-wt');
        mkdirSync(scratch, { recursive: true });
        mkdirSync(join(wt, 'src'), { recursive: true });
        writeFileSync(
          join(wt, 'package.json'),
          JSON.stringify({ name: 'pnpm-fixture', version: '1.0.0' }),
        );
        writeFileSync(join(wt, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
        const probeFile = 'src/index.test.ts';
        writeFileSync(join(wt, probeFile), 'it("dummy", () => {});\n');
        execFileSync('git', ['init', '-q'], { cwd: wt });
        execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: wt });
        execFileSync('git', ['config', 'user.name', 'T'], { cwd: wt });
        execFileSync('git', ['add', '.'], { cwd: wt });
        execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: wt });

        const sockPath = join(dir, 'eff-pnpm.sock');
        children.push(
          await startSessionGuestAgent(
            sockPath,
            scratch,
            'fake-pnpm-decoy-npm-marker',
          ),
        );
        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };
        vi.stubEnv('QWEN_REVIEW_FORCE_HARDWARE', '1');
        const vmSession: Parameters<typeof runControlMutant>[7] = {
          sessionId: 'eff-pnpm-marker-1',
          socketPath: sockPath,
          sessionAllocated: false,
          installAttempted: false,
        };

        // Even though the guest created a decoy `node_modules/.package-lock.json`,
        // pnpm must check `node_modules/.modules.yaml` and fail closed as not-run.
        // ゲストが偽の `node_modules/.package-lock.json` を作っていても、pnpm では `node_modules/.modules.yaml` を確認し、未実行として失敗側に倒さなければならない。
        expect(() =>
          runControlMutant(
            wt,
            probeFile,
            undefined,
            () => 1,
            wt,
            undefined,
            undefined,
            vmSession,
          ),
        ).toThrow(/without the lockfile completeness marker/);

        const requests = readFileSync(join(scratch, 'requests.ndjson'), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { command: string });
        expect(
          requests.some((r) =>
            r.command.includes('corepack pnpm install --frozen-lockfile'),
          ),
        ).toBe(true);
        expect(
          requests.some(
            (r) => r.command === 'test -f node_modules/.modules.yaml',
          ),
        ).toBe(true);
        expect(requests.some((r) => r.command.includes('vitest'))).toBe(false);
        expect(closeGuestSessionSync(sockPath, 'eff-pnpm-marker-1').ok).toBe(
          true,
        );
      } finally {
        settingsGuard.dispose();
      }
    }, 30_000);

    // 【補足】依存をインストール済みのゲストセッションにプローブ用のツリーを送るとき、ワークスペースモードが overlay ではなく sync であることを確認する。
    it('syncs (not overlays) the probe tree once the guest session holds installed dependencies', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-eff-sync-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const wt = join(dir, 'probe-wt');
        mkdirSync(scratch, { recursive: true });
        createOfflineInstallableFixture(wt);
        const probeFile = 'src/index.test.ts';
        writeFileSync(join(wt, probeFile), 'it("dummy", () => {});\n');
        execFileSync('git', ['init', '-q'], { cwd: wt });
        execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: wt });
        execFileSync('git', ['config', 'user.name', 'T'], { cwd: wt });
        execFileSync('git', ['add', '.'], { cwd: wt });
        execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: wt });
        const sockPath = join(dir, 'eff-sync.sock');
        children.push(
          await startSessionGuestAgent(sockPath, scratch, 'normal'),
        );
        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };
        vi.stubEnv('QWEN_REVIEW_FORCE_HARDWARE', '1');
        const vmSession: Parameters<typeof runControlMutant>[7] = {
          sessionId: 'eff-sync-1',
          socketPath: sockPath,
          sessionAllocated: false,
          installAttempted: false,
        };
        // The probe verdict is irrelevant here: the WIRE MODE is the oracle.
        // A `sync` -> `overlay` mutation leaves stale PR-added files in the
        // guest, so the recorded mode must stay `sync` after install.
        // ここではプローブの判定結果は関係なく、通信上のモードが判定基準（oracle）である。
        // `sync` を `overlay` に変える変異があると、PR が追加した古いファイルがゲストに残るので、インストール後も記録されたモードは `sync` のままでなければならない。
        try {
          runControlMutant(
            wt,
            probeFile,
            undefined,
            () => 1,
            wt,
            undefined,
            undefined,
            vmSession,
          );
        } catch {
          // An unparseable probe result is fine; the request was still sent.
          // プローブの結果が解析できなくても構わない。要求自体は送られている。
        }
        const requests = readFileSync(join(scratch, 'requests.ndjson'), 'utf8')
          .trim()
          .split('\n')
          .map(
            (l) => JSON.parse(l) as { command: string; workspaceMode?: string },
          );
        const probeRequests = requests.filter((r) =>
          r.command.includes('vitest'),
        );
        expect(probeRequests.length).toBeGreaterThan(0);
        expect(probeRequests.map((r) => r.workspaceMode).join(',')).toBe(
          probeRequests.map(() => 'sync').join(','),
        );
        expect(closeGuestSessionSync(sockPath, 'eff-sync-1').ok).toBe(true);
      } finally {
        settingsGuard.dispose();
      }
    }, 30_000);

    // 【補足】test-efficacy のインストールが終了コード 0 でも完了の目印がなければ未実行として扱い、2 回呼んでもプローブ（vitest）を実行しないことを確認する。
    it('treats a zero-exit efficacy install without the completeness marker as not-run', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-eff-nomarker-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const wt = join(dir, 'probe-wt');
        mkdirSync(scratch, { recursive: true });
        createOfflineInstallableFixture(wt);
        const probeFile = 'src/index.test.ts';
        writeFileSync(join(wt, probeFile), 'it("dummy", () => {});\n');
        execFileSync('git', ['init', '-q'], { cwd: wt });
        execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: wt });
        execFileSync('git', ['config', 'user.name', 'T'], { cwd: wt });
        execFileSync('git', ['add', '.'], { cwd: wt });
        execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: wt });
        const sockPath = join(dir, 'eff-nomarker.sock');
        children.push(
          await startSessionGuestAgent(
            sockPath,
            scratch,
            'fake-install-no-marker',
          ),
        );
        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };
        vi.stubEnv('QWEN_REVIEW_FORCE_HARDWARE', '1');
        const vmSession: Parameters<typeof runControlMutant>[7] = {
          sessionId: 'eff-nomarker-1',
          socketPath: sockPath,
          sessionAllocated: false,
          installAttempted: false,
        };
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(() =>
            runControlMutant(
              wt,
              probeFile,
              undefined,
              () => 1,
              wt,
              undefined,
              undefined,
              vmSession,
            ),
          ).toThrow(/without the lockfile completeness marker/);
        }
        const requests = readFileSync(join(scratch, 'requests.ndjson'), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { command: string });
        expect(requests.some((r) => r.command.includes('vitest'))).toBe(false);
        expect(closeGuestSessionSync(sockPath, 'eff-nomarker-1').ok).toBe(true);
      } finally {
        settingsGuard.dispose();
      }
    }, 30_000);

    // 【補足】build-test でも同様に、npm ci が 0 で終わったのに目印がなければ ok: false とし、ビルドとテストを実行せず、
    // note で「使える node_modules がない」と正直に報告し、セッションも片付けることを確認する。
    it('fails install honestly when guest npm ci exits 0 without writing the lockfile completeness marker', async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-fc-nomark-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'scratch');
        const wt = join(dir, 'fork-wt');
        mkdirSync(scratch, { recursive: true });
        createOfflineInstallableFixture(wt);

        const sockPath = join(dir, 'fc-fake.sock');
        children.push(
          await startSessionGuestAgent(
            sockPath,
            scratch,
            'fake-install-no-marker',
          ),
        );

        probeOverride.current = {
          platform: 'linux',
          arch: 'x64',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          hasVfkit: false,
          hasSandboxExec: false,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sockPath,
        };

        const planPath = join(dir, 'fork-plan.json');
        writeFileSync(
          planPath,
          JSON.stringify({
            prNumber: '902',
            isCrossRepository: true,
            authorAssociation: 'NONE',
            diffStat: { files: 1 },
            files: [{ path: 'src/index.ts', binary: false }],
          }),
        );

        vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');

        const rep = runBuildTest({
          plan: planPath,
          worktree: wt,
          out: join(dir, 'bt.json'),
          timeout: 60,
          install: true,
          buildOnly: false,
        });

        expect(rep.install?.exitCode).toBe(0);
        expect(rep.ok).toBe(false);
        expect(rep.build).toEqual([]);
        expect(rep.test).toEqual([]);
        expect(rep.note).toContain('no usable `node_modules`');
        expect(
          readdirSync(scratch).filter((d) => d.startsWith('session-')),
        ).toEqual([]);
      } finally {
        settingsGuard.dispose();
      }
    }, 60_000);
  },
);
