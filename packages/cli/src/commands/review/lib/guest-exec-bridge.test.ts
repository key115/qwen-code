/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: guest-exec-bridge.ts（PR のビルド/テストを隔離された microVM（firecracker / vfkit）内で
// 実行するための `guest-exec-v1` プロトコルのクライアント）のテスト。
// 検証の柱:
//   1. 純粋関数: UDS（Unix ドメインソケット）のパス長、フレームのエンコード/デコード、応答の評価（Z フレーム欠落・SHA-256 不一致・
//      出力上限超過はすべて失敗＝fail closed）、セッション ID と相対パスの検証、ワークスペースの梱包（シンボリックリンク・
//      パストラバーサル・予算超過を拒否）
//   2. reapVmWorker: VMM プロセスの終了処理が、argv の部分文字列ではなく実行ファイル名で本人確認すること
//   3. closeGuestSessionSync: ゲスト側セッションの後片付けで、不完全・送信元不一致の ACK を成功と認めないこと、
//      プロトコルのバージョン交渉（v2 を先に提示し、明示的な拒否 R のときだけ v1 に戻る）
//   4. 本物の UDS 上の子プロセスのゲストエージェント（下の GUEST_AGENT_CHILD_SCRIPT）を相手にした端から端までの実行
//   5. macOS arm64 限定: build-test.ts の runBuildTest と test-delta.ts の runTestDelta が、tiered サンドボックス設定で
//      外部フォークの PR を microVM ブリッジ経由で実行すること
// 本番の呼び出し元は lib/sandboxed-exec.ts（build-test.ts・test-efficacy.ts・test-delta.ts がそれ経由で使う）と lib/sandbox-backends.ts。
import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import {
  DARWIN_MAX_UDS_BYTES,
  GUEST_EXEC_PROTOCOL,
  GuestExecFrameDecoder,
  LINUX_MAX_UDS_BYTES,
  buildOutgoingWireBuffer,
  closeGuestSessionSync,
  encodeFrame,
  evaluateGuestResponseWire,
  executeViaGuestBridge,
  executeViaGuestBridgeSync,
  packWorkspaceFiles,
  reapVmWorker,
  sha256Hex,
  validateBridgeSocketEndpoint,
  validateUdsPathLength,
  validateWorkspaceRelativePath,
  validateWorkspaceSessionId,
} from './guest-exec-bridge.js';
import { isolateOperatorReviewSettings } from './test-utils.js';
import { runBuildTest } from '../build-test.js';
import { runTestDelta } from '../test-delta.js';

const IS_WINDOWS = process.platform === 'win32';

/**
 * Standalone child-process `guest-exec-v1` server running in its own Node
 * process over a real Unix domain socket. Unpacks uploaded files into an
 * isolated scratch directory (never touching the host worktree) and executes
 * commands in that scratch directory with only the received env allowlist.
 *
 * 日本語
 * 独立した子プロセスとして自分の Node プロセスで動き、本物の Unix ドメインソケット上で話す `guest-exec-v1` サーバー。
 * アップロードされたファイルを隔離された作業用ディレクトリに展開し（ホストの作業ツリーには決して触れない）、
 * 受け取った許可リストの環境変数だけを使って、その作業用ディレクトリでコマンドを実行する。
 *
 * 【補足】これは microVM 内のゲストエージェントの代役で、テンプレートリテラル（バッククォートの文字列）として書いた
 * ESM スクリプトを `node --input-type=module -e` で起動する。文字列の中の `//` コメントは実行時の値の一部なので訳していない。
 * 中のコメントの意味: close-r3-assert は「JSON の C 契約に更新済みだが H は基本トークンで検証する（版付きトークンは拒否）」相手、
 * close-old-peer は「版付け前の契約のまま、close のハンドシェイクにも exec のトークンで答える」相手、
 * close-old-echo は「以前のリポジトリ内の実装: H をそのまま返し、C の中身を素のセッション ID と見なし、runId/sid のない
 * 紐付けなしの Z を返す」相手、close-pretend-delete は「終了コード 0 で後片付けを主張するだけ」の相手を表す。
 * 実際のエージェントが使う、セッションに紐付いた完全な ACK の代わりにそれを受け入れてはならない。
 * mode 引数（normal / truncate / forged-digest / bad-ack / hang / close-*）で、正常系と各種の異常な振る舞いを切り替える。
 */
const GUEST_AGENT_CHILD_SCRIPT = `
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
        appendFileSync(join(scratchBase, 'handshakes.log'), payload.toString('utf8') + String.fromCharCode(10));
        if (mode === 'close-r3-assert') {
          // Updated to the JSON C contract, but still validates H against the
          // base token: refuse the versioned token, accept the base one.
          if (payload.toString('utf8') !== 'guest-exec-v1') {
            sock.write(enc('R', 'unknown protocol'));
            sock.end();
            return;
          }
          sock.write(enc('A', 'guest-exec-v1'));
          continue;
        }
        if (mode === 'bad-ack') {
          sock.write(enc('A', 'wrong-protocol'));
          sock.end();
          return;
        }
        if (mode === 'close-old-peer') {
          // A peer still speaking the pre-versioning contract answers the
          // exec token even for the close handshake.
          sock.write(enc('A', 'guest-exec-v1'));
          sock.end();
          return;
        }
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
        if (mode === 'close-old-echo') {
          // Previous in-repo peer behaviour: echoed H, treats C payload as a
          // bare session id, and returns an unbound Z frame without runId/sid.
          sock.write(enc('Z', JSON.stringify({
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdoutSha256: sha(Buffer.alloc(0)),
            stderrSha256: sha(Buffer.alloc(0)),
          })));
          sock.end();
          return;
        }
        const closeRequest = JSON.parse(payload.toString('utf8'));
        const sid = closeRequest.workspaceSessionId;
        if (mode === 'close-no-ack') {
          sock.end();
          return;
        }
        if (mode === 'close-truncated') {
          sock.write(enc('Z', '{"runId":').subarray(0, 3));
          sock.end();
          return;
        }
        const sessionDir = join(scratchBase, 'session-' + sid);
        try { rmSync(sessionDir, { recursive: true, force: true }); } catch {}
        if (mode === 'close-pretend-delete') {
          // The peer can merely claim cleanup by exiting 0. Never accept that
          // in place of the complete, session-bound ACK used by real agents.
          sock.end();
          return;
        }
        sock.write(enc('Z', JSON.stringify({
          runId: mode === 'close-wrong-sender' ? 'wrong-sender' : closeRequest.runId,
          workspaceSessionId: mode === 'close-wrong-sender' ? 'other-session' : sid,
          sessionSha256: sha(mode === 'close-wrong-sender' ? 'other-session' : sid),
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
          if (!isSession) {
            try { rmSync(guestDir, { recursive: true, force: true }); } catch {}
          }
        };

        if (isSession) {
          const wsMode = req.workspaceMode || 'replace';
          if (wsMode === 'replace') {
            rmSync(guestDir, { recursive: true, force: true });
            mkdirSync(guestDir, { recursive: true });
          } else if (wsMode === 'sync') {
            mkdirSync(guestDir, { recursive: true });
            for (const entry of readdirSync(guestDir)) {
              if (entry === 'node_modules') continue;
              rmSync(join(guestDir, entry), { recursive: true, force: true });
            }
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

        if (mode === 'truncate') {
          sock.write(enc('O', 'partial output before drop'));
          sock.end();
          cleanup();
          return;
        }
        if (mode === 'forged-digest') {
          sock.write(enc('O', 'hello'));
          sock.write(enc('Z', JSON.stringify({
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdoutSha256: '0'.repeat(64),
            stderrSha256: sha(Buffer.alloc(0)),
          })));
          sock.end();
          cleanup();
          return;
        }
        if (mode === 'hang') {
          return;
        }
        const child = spawn('/bin/sh', ['-c', req.command], {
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
        child.stdout.on('data', (d) => {
          outParts.push(d);
          writeChunked('O', d);
        });
        child.stderr.on('data', (d) => {
          errParts.push(d);
          writeChunked('E', d);
        });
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

server.listen(socketPath, () => {
  process.stdout.write('READY\\n');
});
`;

// 【補足】上のスクリプトを子プロセスとして起動し、標準出力に READY が出る（ソケットの listen 完了）まで待つ。
// 10 秒以内に準備できない、または早期に終了した場合は reject（Promise の失敗）にする。
async function startGuestAgentChild(
  socketPath: string,
  scratchBase: string,
  mode:
    | 'normal'
    | 'truncate'
    | 'forged-digest'
    | 'bad-ack'
    | 'hang'
    | 'close-no-ack'
    | 'close-truncated'
    | 'close-pretend-delete'
    | 'close-wrong-sender'
    | 'close-old-peer'
    | 'close-old-echo'
    | 'close-r3-assert' = 'normal',
): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      GUEST_AGENT_CHILD_SCRIPT,
      socketPath,
      scratchBase,
      mode,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  await new Promise<void>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(
      () =>
        reject(new Error(`guest-agent child timed out starting: ${stderr}`)),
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
      reject(new Error(`guest-agent child exited early (${code}): ${stderr}`));
    });
  });
  return child;
}

// 【補足】プロトコルと安全性の不変条件をまとめて検証する describe。afterEach で、起動した子プロセス・サーバー・一時ディレクトリを
// 必ず片付け、vi.stubEnv で差し替えた環境変数を戻す。
describe('guest-exec-bridge protocol & safety invariants', () => {
  const tmpDirs: string[] = [];
  const servers: Server[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const c of children.splice(0)) {
      try {
        c.kill('SIGKILL');
      } catch {
        // Already gone.
        // すでに終了している。
      }
    }
    for (const s of servers.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    for (const d of tmpDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  // 【補足】UDS のパスが OS ごとの sun_path の上限（Linux 107 / macOS 103 バイト）を超えるもの、空文字、NUL を含むものを拒否することを確認する。
  it('validates UDS sun_path limits per OS and rejects NUL/empty paths', () => {
    expect(validateUdsPathLength('', 'linux').ok).toBe(false);
    expect(validateUdsPathLength('/tmp/a\0b', 'linux').ok).toBe(false);
    expect(
      validateUdsPathLength('/' + 'a'.repeat(DARWIN_MAX_UDS_BYTES), 'darwin')
        .ok,
    ).toBe(false);
    expect(
      validateUdsPathLength('/' + 'a'.repeat(LINUX_MAX_UDS_BYTES), 'linux').ok,
    ).toBe(false);
    expect(validateUdsPathLength('/tmp/v.sock', 'darwin').ok).toBe(true);
  });

  // 【補足】フレーム（1 バイトの種別 + 4 バイトのビッグエンディアン長 + ペイロード）の符号化・復号の検証。
  // 不正な種別・上限超過・Z フレームなしの途中切れ・SHA-256 の偽造・矛盾した終了情報（exitCode と signal の両方）・出力上限の境界・
  // 不正なセッション ID・セッション ID のない reuse モード・不正なワークスペースモードをすべて拒否することを確認する。
  it('validates frame encoding/decoding and rejects oversized, invalid, or truncated frames', () => {
    expect(() => encodeFrame('O', Buffer.alloc(32), 16)).toThrow(
      /exceeds maxFrameBytes/,
    );

    const decoder = new GuestExecFrameDecoder(16, 64);
    const badKind = decoder.push(Buffer.from([0x3f, 0, 0, 0, 0]));
    expect(badKind.error).toContain('invalid guest-exec frame kind');

    const dec2 = new GuestExecFrameDecoder(8, 64);
    const headerOver = Buffer.alloc(5);
    headerOver[0] = 'O'.charCodeAt(0);
    headerOver.writeUInt32BE(99, 1);
    expect(dec2.push(headerOver).error).toContain('exceeds maxFrameBytes');

    const truncatedWire = Buffer.concat([
      encodeFrame('A', GUEST_EXEC_PROTOCOL),
      encodeFrame('O', 'hello'),
    ]);
    const truncRes = evaluateGuestResponseWire(truncatedWire);
    expect(truncRes.ok).toBe(false);
    expect(truncRes.protocolError).toContain('before end frame');

    const forgedWire = Buffer.concat([
      encodeFrame('A', GUEST_EXEC_PROTOCOL),
      encodeFrame('O', 'hello'),
      encodeFrame(
        'Z',
        JSON.stringify({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutSha256: 'a'.repeat(64),
          stderrSha256: sha256Hex(''),
        }),
      ),
    ]);
    const forgedRes = evaluateGuestResponseWire(forgedWire);
    expect(forgedRes.ok).toBe(false);
    expect(forgedRes.protocolError).toContain('digest mismatch');

    // Non-positive/non-safe-integer budgets and impossible exitCode+signal combos must fail closed.
    // 正でない・安全な整数でない予算や、ありえない exitCode と signal の組み合わせは、失敗側に倒さなければならない（fail closed）。
    expect(() => encodeFrame('O', 'hi', Number.NaN)).toThrow(
      /positive safe integer/,
    );
    expect(() => new GuestExecFrameDecoder(0, 64)).toThrow(
      /positive safe integer/,
    );
    const badEndWire = Buffer.concat([
      encodeFrame('A', GUEST_EXEC_PROTOCOL),
      encodeFrame(
        'Z',
        JSON.stringify({
          exitCode: 0,
          signal: 'SIGKILL',
          timedOut: false,
          stdoutSha256: sha256Hex(''),
          stderrSha256: sha256Hex(''),
        }),
      ),
    ]);
    expect(evaluateGuestResponseWire(badEndWire).protocolError).toContain(
      'malformed guest-exec end frame',
    );

    // Pin maxOutputBytes boundary (Finding 3 / M10): 5 bytes rejected, 4 bytes accepted.
    // maxOutputBytes の境界を固定する（Finding 3 / M10）: 合計 5 バイトは拒否、4 バイトは受け入れる（stdout と stderr の合計で数える）。
    const overOutputWire = Buffer.concat([
      encodeFrame('A', GUEST_EXEC_PROTOCOL),
      encodeFrame('O', '123'),
      encodeFrame('E', '45'),
      encodeFrame(
        'Z',
        JSON.stringify({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutSha256: sha256Hex('123'),
          stderrSha256: sha256Hex('45'),
        }),
      ),
    ]);
    const overOut = evaluateGuestResponseWire(overOutputWire, {
      maxOutputBytes: 4,
    });
    expect(overOut.ok).toBe(false);
    expect(overOut.protocolError).toContain('exceeded maxOutputBytes');

    const exactOutputWire = Buffer.concat([
      encodeFrame('A', GUEST_EXEC_PROTOCOL),
      encodeFrame('O', '12'),
      encodeFrame('E', '34'),
      encodeFrame(
        'Z',
        JSON.stringify({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutSha256: sha256Hex('12'),
          stderrSha256: sha256Hex('34'),
        }),
      ),
    ]);
    expect(
      evaluateGuestResponseWire(exactOutputWire, { maxOutputBytes: 4 }).ok,
    ).toBe(true);

    // Session ID validation rejects traversal/whitespace.
    // セッション ID の検証は、ディレクトリトラバーサル（..）や空白を拒否する。
    expect(validateWorkspaceSessionId('bt-1234abcd')).toBe(true);
    expect(validateWorkspaceSessionId('../escape')).toBe(false);
    expect(validateWorkspaceSessionId('bad id')).toBe(false);
    expect(validateWorkspaceSessionId('..')).toBe(false);

    const reuseWithoutSid = buildOutgoingWireBuffer({
      command: 'ls',
      kind: 'test',
      timeoutMs: 1_000,
      env: {},
      workspaceMode: 'reuse',
    });
    expect(reuseWithoutSid.ok).toBe(false);
    if (!reuseWithoutSid.ok) {
      expect(reuseWithoutSid.reason).toContain('requires workspaceSessionId');
    }
    const invalidMode = buildOutgoingWireBuffer({
      command: 'ls',
      kind: 'test',
      timeoutMs: 1_000,
      env: {},
      workspaceMode: 'invalid' as never,
    });
    expect(invalidMode.ok).toBe(false);
  });

  // 【補足】ワークスペースの梱包（packWorkspaceFiles）は通常ファイルの「内容」だけを送り、.git は除外し、
  // シンボリックリンク（ホストの /etc/passwd 等を指す）・親ディレクトリへの脱出・予算超過のツリーは拒否することを確認する。
  it('packs regular workspace files by content while refusing symlinks, traversal, and over-budget trees', () => {
    expect(validateWorkspaceRelativePath('src/app.ts')).toBe(true);
    expect(validateWorkspaceRelativePath('../secret')).toBe(false);
    expect(validateWorkspaceRelativePath('/etc/passwd')).toBe(false);
    expect(validateWorkspaceRelativePath('a\\b')).toBe(false);

    const dir = mkdtempSync(join('/tmp', 'qvm-pack-'));
    tmpDirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');

    const ok = packWorkspaceFiles(dir);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.files.map((f) => f.path)).toEqual(['src/a.ts']);
      expect(ok.files[0]?.sha256).toBe(sha256Hex('export const a = 1;\n'));
    }

    const overBudget = packWorkspaceFiles(dir, { maxTotalBytes: 4 });
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) {
      expect(overBudget.reason).toContain('total bytes exceeds budget');
    }

    if (!IS_WINDOWS) {
      symlinkSync('/etc/passwd', join(dir, 'src', 'escape.ts'));
      const withSymlink = packWorkspaceFiles(dir);
      expect(withSymlink.ok).toBe(false);
      if (!withSymlink.ok) {
        expect(withSymlink.reason).toContain('refusing symlink');
      }
    }
  });

  // 【補足】ブリッジのソケットパスは lstat で検査し、シンボリックリンク・ソケットでない通常ファイル・相対パスを拒否することを確認する。
  // `it.skipIf(条件)` は条件が真のとき（ここでは Windows）そのテストをスキップする vitest の機能。
  it.skipIf(IS_WINDOWS)(
    'rejects symlinked or non-socket bridge endpoints via lstat',
    async () => {
      const dir = mkdtempSync(join('/tmp', 'qvm-sock-'));
      tmpDirs.push(dir);
      const realSock = join(dir, 'real.sock');
      const server = createServer();
      servers.push(server);
      await new Promise<void>((r) => server.listen(realSock, r));

      expect(validateBridgeSocketEndpoint(realSock).ok).toBe(true);

      const linkSock = join(dir, 'link.sock');
      symlinkSync(realSock, linkSock);
      const linkCheck = validateBridgeSocketEndpoint(linkSock);
      expect(linkCheck.ok).toBe(false);
      if (!linkCheck.ok) {
        expect(linkCheck.reason).toContain('symlinked bridge socket');
      }

      const regularFile = join(dir, 'not-a-sock');
      writeFileSync(regularFile, 'hi');
      const fileCheck = validateBridgeSocketEndpoint(regularFile);
      expect(fileCheck.ok).toBe(false);
      if (!fileCheck.ok) {
        expect(fileCheck.reason).toContain('not a Unix domain socket');
      }

      const relCheck = validateBridgeSocketEndpoint('./relative.sock');
      expect(relCheck.ok).toBe(false);
      if (!relCheck.ok) {
        expect(relCheck.reason).toContain('must be absolute');
      }
    },
  );

  // 【補足】VMM ワーカーの強制終了（reapVmWorker）の安全性: 自分自身の PID は決して kill しない、シンボリックリンクの pid ファイルは拒否、
  // argv にだけ名前を含む偽物（decoy）は一致させない、実行ファイル名が一致すれば kill し、SIGTERM を無視するなら SIGKILL に格上げする、
  // 無関係なプロセス（canary）には触れない、の各点を実際のプロセスで確認する。
  it.skipIf(IS_WINDOWS)(
    'reapVmWorker matches executable identity only (never argv substrings), kills TERM-ignoring worker, and preserves canary',
    async () => {
      const dir = mkdtempSync(join('/tmp', 'qvm-reap-'));
      tmpDirs.push(dir);

      // Decoy has "firecracker" ONLY in argv, not in its executable name.
      // 偽物は「firecracker」を argv にだけ含み、実行ファイル名には含まない。
      const argvDecoy = spawn(
        '/bin/sh',
        ['-c', 'sleep 60 # firecracker-decoy'],
        { stdio: 'ignore' },
      );
      const canary = spawn('/bin/sh', ['-c', 'sleep 60'], { stdio: 'ignore' });
      children.push(argvDecoy, canary);
      expect(argvDecoy.pid).toBeGreaterThan(1);

      // Copy /bin/sleep to a uniquely named real binary so comm / argv[0] / /proc/exe carry its exact name.
      // /bin/sleep を一意の名前の実バイナリにコピーし、comm / argv[0] / /proc/exe がその名前を正確に持つようにする。
      const customBin = join(dir, 'qvm-reap-bin');
      copyFileSync('/bin/sleep', customBin);
      chmodSync(customBin, 0o755);
      const namedTarget = spawn(customBin, ['60'], { stdio: 'ignore' });
      children.push(namedTarget);
      expect(namedTarget.pid).toBeGreaterThan(1);

      const pidFile = join(dir, 'worker.pid');
      writeFileSync(pidFile, `${namedTarget.pid}\n`);

      // Self-PID must never be signalled.
      // 自分自身の PID には決してシグナルを送ってはならない。
      const selfRefused = reapVmWorker({
        pid: process.pid,
        expectedExeTokens: ['node'],
      });
      expect(selfRefused.status).toBe('failed');
      expect(selfRefused.detail).toContain('current host process');

      // Symlinked pid file must be refused.
      // シンボリックリンクの pid ファイルは拒否しなければならない。
      const linkPidFile = join(dir, 'link.pid');
      symlinkSync(pidFile, linkPidFile);
      expect(
        reapVmWorker({
          pidFile: linkPidFile,
          expectedExeTokens: ['qvm-reap-bin'],
        }).status,
      ).toBe('failed');

      // Finding 4: token appearing ONLY in argv must NOT match executable identity.
      // Finding 4: argv にだけ現れるトークンを、実行ファイルの本人確認に一致させてはならない。
      const decoyRefused = reapVmWorker({
        pid: argvDecoy.pid!,
        expectedExeTokens: ['firecracker-decoy'],
      });
      expect(decoyRefused.status).toBe('failed');
      expect(decoyRefused.detail).toContain('identity mismatch');
      expect(() => process.kill(argvDecoy.pid!, 0)).not.toThrow();

      // Exact executable name matches and kills the real binary worker.
      // 実行ファイル名が正確に一致すれば、本物のバイナリのワーカーを kill する。
      const reapedNamed = reapVmWorker({
        pidFile,
        expectedExeTokens: ['qvm-reap-bin'],
        killWaitMs: 500,
      });
      expect(reapedNamed.status).toBe('clean');

      // TERM-ignoring worker escalates SIGTERM -> SIGKILL when executable identity matches.
      // SIGTERM を無視するワーカーは、実行ファイルの本人確認が一致すれば SIGTERM から SIGKILL に格上げして終了させる。
      const termResistant = spawn('/bin/sh', ['-c', 'trap "" TERM; sleep 60'], {
        stdio: 'ignore',
      });
      children.push(termResistant);
      const reapedResistant = reapVmWorker({
        pid: termResistant.pid!,
        expectedExeTokens: ['sh'],
        killWaitMs: 150,
      });
      expect(reapedResistant.status).toBe('clean');

      // Unrelated canary & argv decoy remain untouched.
      // 無関係な canary と argv の偽物には触れずに残す（`process.kill(pid, 0)` は生存確認だけを行い、シグナルは送らない）。
      expect(() => process.kill(canary.pid!, 0)).not.toThrow();
      expect(() => process.kill(argvDecoy.pid!, 0)).not.toThrow();
    },
  );

  // 【補足】後片付けの ACK が「来ない」「途中で切れる」「別のセッション/送信元のもの」「終了コード 0 だけ」のいずれでも、
  // closeGuestSessionSync が成功（ok: true）を返さないことを確認する。後片付けの成功を誤って認めると、VM 内に PR のファイルが残り得るため。
  it.skipIf(IS_WINDOWS)(
    'rejects incomplete or unbound guest close acknowledgments instead of treating process exit 0 as proof',
    async () => {
      const dir = mkdtempSync(join('/tmp', 'qvm-close-ack-'));
      tmpDirs.push(dir);
      for (const mode of [
        'close-no-ack',
        'close-truncated',
        'close-wrong-sender',
        'close-pretend-delete',
      ] as const) {
        const sock = join(dir, `${mode}.sock`);
        children.push(await startGuestAgentChild(sock, dir, mode));
        expect(closeGuestSessionSync(sock, 'session-close-proof').ok).toBe(
          false,
        );
      }
    },
  );

  // 【補足】close のハンドシェイクに古い exec トークンで答える相手には、汎用の「未検証」ではなく「protocol skew（版のずれ）」と
  // 期待した版名（guest-exec-close-v2）を理由に含めて報告することを確認する。
  it.skipIf(IS_WINDOWS)(
    'reports guest peer protocol skew explicitly instead of a generic unverified cleanup',
    async () => {
      const dir = mkdtempSync(join('/tmp', 'qvm-close-skew-'));
      tmpDirs.push(dir);
      const sock = join(dir, 'old-peer.sock');
      children.push(await startGuestAgentChild(sock, dir, 'close-old-peer'));
      const closed = closeGuestSessionSync(sock, 'session-skew-proof');
      expect(closed.ok).toBe(false);
      expect(closed.reason).toContain('protocol skew');
      expect(closed.reason).toContain('guest-exec-close-v2');
    },
  );

  // 【補足】close のバージョン交渉: まず v2 を提示し、明示的な拒否（R フレーム）のときだけ基本トークン v1 で再試行する。
  // ゲストのスクリプトが handshakes.log に記録した H の履歴で、提示した順序を確認する。
  it.skipIf(IS_WINDOWS)(
    'opens the close exchange on the versioned token, and falls back to the base token only after an explicit refusal',
    async () => {
      const dir = mkdtempSync(join('/tmp', 'qvm-close-negotiate-'));
      tmpDirs.push(dir);
      const handshakes = (): string[] =>
        readFileSync(join(dir, 'handshakes.log'), 'utf8').trim().split('\n');

      // A current peer must be offered the versioned token first.
      // 現行の相手には、まず版付きのトークンを提示しなければならない。
      const okSock = join(dir, 'new.sock');
      children.push(await startGuestAgentChild(okSock, dir, 'normal'));
      expect(closeGuestSessionSync(okSock, 'session-negotiate-new').ok).toBe(
        true,
      );
      expect(handshakes()).toEqual(['guest-exec-close-v2']);

      // A round-3 collector that refuses v2 but speaks the JSON C contract on
      // the base token must still be closed cleanly, not stranded.
      // v2 を拒否するが基本トークン上で JSON の C 契約を話す round-3 の収集側も、取り残さずにきちんと閉じなければならない。
      rmSync(join(dir, 'handshakes.log'));
      const r3Sock = join(dir, 'r3.sock');
      children.push(await startGuestAgentChild(r3Sock, dir, 'close-r3-assert'));
      expect(closeGuestSessionSync(r3Sock, 'session-negotiate-r3').ok).toBe(
        true,
      );
      expect(handshakes()).toEqual(['guest-exec-close-v2', 'guest-exec-v1']);
      expect(existsSync(join(dir, 'session-session-negotiate-r3'))).toBe(false);

      // Only an explicit refusal (`R`) may trigger a retry: an echoing old peer
      // returning an unbound ACK must receive strictly one handshake (`v2`) and
      // report failure rather than retrying on `v1`.
      // 再試行のきっかけになるのは明示的な拒否（`R`）だけ: 紐付けのない ACK を返す、H をそのまま返す古い相手には、
      // ハンドシェイクを厳密に 1 回（`v2`）だけ送り、`v1` で再試行せずに失敗を報告しなければならない。
      rmSync(join(dir, 'handshakes.log'));
      const echoSock = join(dir, 'old-echo.sock');
      children.push(
        await startGuestAgentChild(echoSock, dir, 'close-old-echo'),
      );
      const echoRes = closeGuestSessionSync(echoSock, 'session-negotiate-echo');
      expect(echoRes.ok).toBe(false);
      expect(echoRes.reason).toContain('not bound');
      expect(handshakes()).toEqual(['guest-exec-close-v2']);
    },
  );

  // 【補足】Linux では実行中にバイナリが削除・置換されると ps の表示が「/opt/vm/firecracker (deleted)」になる。
  // psSpawn / signalProcess / sleepMs を注入したスタブで、その場合も実行ファイルのベース名で本人確認できることを確認する。
  it.skipIf(IS_WINDOWS)(
    'reapVmWorker accepts the executable basename of a deleted or replaced Linux binary',
    () => {
      let terminated = false;
      const result = reapVmWorker({
        pid: 12345,
        expectedExeTokens: ['firecracker'],
        psSpawn: ((_cmd: string, args: string[]) => {
          if (terminated) {
            return { status: 1, stdout: '', stderr: 'no such pid' };
          }
          if (args.includes('args=')) {
            return { status: 0, stdout: '/bin/sleep 60\n', stderr: '' };
          }
          return {
            status: 0,
            stdout: ' S /opt/vm/firecracker (deleted)\n',
            stderr: '',
          };
        }) as typeof import('node:child_process').spawnSync,
        signalProcess: () => {
          terminated = true;
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        },
        sleepMs: () => undefined,
      });
      expect(result.status).toBe('clean');
    },
  );

  // 【補足】本物の UDS 上の子プロセスのゲストエージェントを相手に、非同期版・同期版の実行を端から端まで確認する。
  // 番号付きコメントの 5 つの場面（正常・途中切れ・ダイジェスト偽造・ハング・永続セッション）を順に検証する。
  it.skipIf(IS_WINDOWS)(
    'executes commands end-to-end over a real UDS child guest-agent without touching host files and rejects truncation/forged digests/timeouts',
    async () => {
      const dir = mkdtempSync(join('/tmp', 'qvm-e2e-'));
      tmpDirs.push(dir);
      const scratch = join(dir, 'guest-scratch');
      const hostTree = join(dir, 'host-wt');
      mkdirSync(scratch, { recursive: true });
      mkdirSync(join(hostTree, 'src'), { recursive: true });
      writeFileSync(
        join(hostTree, 'src', 'hello.txt'),
        'original-host-bytes\n',
      );

      // 1. Normal execution: mutating files inside guest leaves host untouched.
      // 1. 通常の実行: ゲスト内でファイルを書き換えてもホストは変わらない。
      // 【補足】HOST_SECRET はゲストに渡していないので `${HOST_SECRET:-STRIPPED}` は既定値 STRIPPED になる（環境変数が許可リスト外は渡らないことの確認）。
      const sockOk = join(dir, 'ok.sock');
      children.push(await startGuestAgentChild(sockOk, scratch, 'normal'));
      const asyncRes = await executeViaGuestBridge(sockOk, {
        command:
          'cat src/hello.txt && echo MUTATED > src/hello.txt && echo SECRET=${HOST_SECRET:-STRIPPED}',
        kind: 'test',
        timeoutMs: 10_000,
        env: { CI: 'true' },
        workspaceDir: hostTree,
      });
      expect(asyncRes.ok).toBe(true);
      expect(asyncRes.exitCode).toBe(0);
      expect(asyncRes.stdout).toContain('original-host-bytes');
      expect(asyncRes.stdout).toContain('SECRET=STRIPPED');
      expect(readFileSync(join(hostTree, 'src', 'hello.txt'), 'utf8')).toBe(
        'original-host-bytes\n',
      );

      // Synchronous adapter used by build-test / test-efficacy / test-delta,
      // including multi-frame >512 KiB output to prove stdout drains cleanly
      // without truncating trailing frames.
      // build-test / test-efficacy / test-delta が使う同期版のアダプター。512 KiB を超える複数フレームの出力も含め、
      // 末尾のフレームを切り捨てずに標準出力をきれいに読み切れることを示す。
      const syncRes = executeViaGuestBridgeSync(sockOk, {
        command:
          "node -e \"process.stdout.write('A'.repeat(524288)); process.stdout.write('\\nSYNC_BRIDGE_OK\\n')\"",
        kind: 'test',
        timeoutMs: 10_000,
        env: { CI: 'true' },
        workspaceDir: hostTree,
      });
      expect(syncRes.ok).toBe(true);
      expect(syncRes.stdout.length).toBe(524288 + '\nSYNC_BRIDGE_OK\n'.length);
      expect(syncRes.stdout.endsWith('\nSYNC_BRIDGE_OK\n')).toBe(true);

      // 2. Truncated stream fails closed.
      // 2. 途中で切れたストリームは失敗側に倒す。
      const sockTrunc = join(dir, 'trunc.sock');
      children.push(await startGuestAgentChild(sockTrunc, scratch, 'truncate'));
      const truncRes = executeViaGuestBridgeSync(sockTrunc, {
        command: 'echo hi',
        kind: 'test',
        timeoutMs: 5_000,
        env: {},
      });
      expect(truncRes.ok).toBe(false);
      expect(truncRes.protocolError).toContain('before end frame');

      // 3. Forged SHA-256 digest fails closed.
      // 3. 偽造された SHA-256 ダイジェストは失敗側に倒す。
      const sockForge = join(dir, 'forge.sock');
      children.push(
        await startGuestAgentChild(sockForge, scratch, 'forged-digest'),
      );
      const forgeRes = executeViaGuestBridgeSync(sockForge, {
        command: 'echo hi',
        kind: 'test',
        timeoutMs: 5_000,
        env: {},
      });
      expect(forgeRes.ok).toBe(false);
      expect(forgeRes.protocolError).toContain('digest mismatch');

      // 4. Hung guest hits deadline and reports timedOut: true.
      // 4. 応答しないゲストは期限に達し、timedOut: true を報告する。
      const sockHang = join(dir, 'hang.sock');
      children.push(await startGuestAgentChild(sockHang, scratch, 'hang'));
      const hangRes = executeViaGuestBridgeSync(sockHang, {
        command: 'sleep 30',
        kind: 'test',
        timeoutMs: 300,
        env: {},
      });
      expect(hangRes.ok).toBe(false);
      expect(hangRes.timedOut).toBe(true);

      // 5. Persistent workspaceSessionId carries files across replace -> reuse -> overlay -> sync (deletions) -> close.
      // 5. 永続的な workspaceSessionId により、replace → reuse → overlay → sync（削除の反映）→ close をまたいでファイルが引き継がれる。
      // 【補足】replace で node_modules を作り、reuse ではファイルを送らずに前回の内容を使い、sync ではホストで消したファイルを
      // ゲストからも消しつつ node_modules は保つことを確認する。最後に close でセッションのディレクトリが消えることを確認する。
      const sid = 'sess-continuity-1';
      writeFileSync(join(hostTree, 'src', 'added.txt'), 'pr-added-file\n');
      const step1 = executeViaGuestBridgeSync(sockOk, {
        command: 'mkdir -p node_modules && echo dep-ok > node_modules/dep.txt',
        kind: 'install',
        timeoutMs: 5_000,
        env: {},
        workspaceDir: hostTree,
        workspaceSessionId: sid,
        workspaceMode: 'replace',
      });
      expect(step1.ok).toBe(true);
      const step2 = executeViaGuestBridgeSync(sockOk, {
        command:
          'cat node_modules/dep.txt && cat src/hello.txt && cat src/added.txt',
        kind: 'test',
        timeoutMs: 5_000,
        env: {},
        workspaceSessionId: sid,
        workspaceMode: 'reuse',
      });
      expect(step2.ok).toBe(true);
      expect(step2.stdout).toContain('dep-ok');
      expect(step2.stdout).toContain('original-host-bytes');
      expect(step2.stdout).toContain('pr-added-file');
      // Delete src/added.txt on host and run `sync`: guest must remove src/added.txt while preserving node_modules.
      // ホストで src/added.txt を削除して `sync` を実行する: ゲストは node_modules を残したまま src/added.txt を削除しなければならない。
      rmSync(join(hostTree, 'src', 'added.txt'));
      writeFileSync(join(hostTree, 'src', 'hello.txt'), 'synced-mutated\n');
      const step3 = executeViaGuestBridgeSync(sockOk, {
        command:
          'cat node_modules/dep.txt && cat src/hello.txt && test ! -e src/added.txt && echo DELETED_IN_GUEST',
        kind: 'test',
        timeoutMs: 5_000,
        env: {},
        workspaceDir: hostTree,
        workspaceSessionId: sid,
        workspaceMode: 'sync',
      });
      expect(step3.ok).toBe(true);
      expect(step3.stdout).toContain('dep-ok');
      expect(step3.stdout).toContain('synced-mutated');
      expect(step3.stdout).toContain('DELETED_IN_GUEST');
      expect(closeGuestSessionSync(sockOk, sid).ok).toBe(true);
      expect(readdirSync(scratch).some((d) => d === `session-${sid}`)).toBe(
        false,
      );
    },
  );

  // 【補足】macOS arm64（Apple Silicon）限定のテスト。vfkit を何もしないスタブにし、ダミーのカーネル/rootfs で前提条件を満たしたうえで、
  // tiered サンドボックス設定（QWEN_REVIEW_SANDBOX=tiered）と外部フォークの PR（isCrossRepository: true）の計画を与える。
  // runBuildTest / runTestDelta が microVM ブリッジ経由で実行し（executionClass: 'hardware-isolated', backend: 'vfkit'）、
  // ホストの秘密（HOST_GH_TOKEN）が VM 内に入らない（secret=false）ことを確認する。
  // isolateOperatorReviewSettings() は運用者のレビュー設定ファイルの影響を遮断する補助関数（test-utils.ts）。
  it.skipIf(
    IS_WINDOWS || !(process.platform === 'darwin' && process.arch === 'arm64'),
  )(
    'runs tiered external fork PR end-to-end through real vfkit UDS bridge in runBuildTest and runTestDelta',
    async () => {
      const settingsGuard = isolateOperatorReviewSettings();
      const dir = mkdtempSync(join('/tmp', 'qvm-bt-'));
      tmpDirs.push(dir);
      try {
        const scratch = join(dir, 'guest-scratch');
        const binDir = join(dir, 'bin');
        const wt = join(dir, 'external-wt');
        mkdirSync(scratch, { recursive: true });
        mkdirSync(binDir, { recursive: true });
        mkdirSync(join(wt, 'src'), { recursive: true });

        // Stub vfkit binary + readable kernel/rootfs so host prerequisites pass.
        // vfkit のスタブと読み取り可能なカーネル/rootfs を用意し、ホスト側の前提条件の検査を通す。
        const vfkitStub = join(binDir, 'vfkit');
        writeFileSync(vfkitStub, '#!/bin/sh\nexit 0\n');
        chmodSync(vfkitStub, 0o755);
        const kernel = join(dir, 'Image');
        const rootfs = join(dir, 'rootfs.img');
        writeFileSync(kernel, 'kernel-placeholder');
        writeFileSync(rootfs, 'rootfs-placeholder');

        const sockPath = join(dir, 'vf.sock');
        children.push(await startGuestAgentChild(sockPath, scratch, 'normal'));

        // Minimal npm single-package worktree (NOT under .qwen/tmp — proving no host mount needed).
        // 最小限の npm 単一パッケージの作業ツリー（.qwen/tmp の下ではない。ホストのマウントが不要であることを示す）。
        writeFileSync(
          join(wt, 'package.json'),
          JSON.stringify({
            name: 'ext-fork-pkg',
            version: '1.0.0',
            scripts: {
              build: 'node -e "console.log(\'VM_BUILD_OK\')"',
              test: 'node -e "console.log(\'VM_TEST_OK secret=\' + Boolean(process.env.HOST_GH_TOKEN))"',
            },
          }),
        );
        writeFileSync(
          join(wt, 'package-lock.json'),
          '{"name":"ext-fork-pkg","lockfileVersion":3}\n',
        );
        mkdirSync(join(wt, 'node_modules'), { recursive: true });
        writeFileSync(join(wt, 'node_modules', '.package-lock.json'), '{}');
        writeFileSync(join(wt, 'src', 'index.ts'), 'export const v = 1;\n');

        const planPath = join(dir, 'fork-plan.json');
        writeFileSync(
          planPath,
          JSON.stringify({
            prNumber: '888',
            isCrossRepository: true,
            authorAssociation: 'NONE',
            diffStat: { files: 1 },
            files: [{ path: 'src/index.ts', binary: false }],
          }),
        );

        vi.stubEnv('PATH', `${binDir}:${process.env['PATH'] ?? ''}`);
        vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');
        vi.stubEnv('QWEN_REVIEW_VM_KERNEL', kernel);
        vi.stubEnv('QWEN_REVIEW_VM_ROOTFS', rootfs);
        vi.stubEnv('QWEN_REVIEW_VM_BRIDGE_SOCKET', sockPath);
        vi.stubEnv('HOST_GH_TOKEN', 'must-not-enter-microvm');

        const btOut = join(dir, 'bt.json');
        const btReport = runBuildTest({
          plan: planPath,
          worktree: wt,
          out: btOut,
          timeout: 30,
          install: false,
          buildOnly: false,
        });
        expect(btReport.toolchain).toBe('npm');
        expect(btReport.ok).toBe(true);
        expect(btReport.build[0]?.output).toContain('VM_BUILD_OK');
        expect(btReport.test[0]?.output).toContain('VM_TEST_OK secret=false');
        expect(btReport.executionBoundary).toMatchObject({
          policy: 'tiered',
          prTrust: 'external',
          executionClass: 'hardware-isolated',
          backend: 'vfkit',
        });

        // Also prove runTestDelta executes inside the microVM bridge under tiered + fork PR.
        // tiered 設定とフォークの PR で、runTestDelta も microVM ブリッジ内で実行されることを示す。
        const failedBtPath = join(dir, 'failed-bt.json');
        writeFileSync(
          failedBtPath,
          JSON.stringify({
            toolchain: 'npm',
            affected: ['.'],
            buildSet: ['.'],
            widenedWith: [],
            install: null,
            build: [],
            test: [
              {
                command: 'npm test',
                exitCode: 1,
                seconds: 1,
                timedOut: false,
                output: 'FAIL src/index.test.ts',
                failingFiles: ['src/index.test.ts'],
              },
            ],
            timedOut: [],
            ok: false,
            note: 'failed',
          }),
        );
        const deltaReport = runTestDelta({
          report: failedBtPath,
          baseline: wt,
          plan: planPath,
          timeout: 30,
        });
        expect(deltaReport.executionBoundary).toMatchObject({
          policy: 'tiered',
          prTrust: 'external',
          executionClass: 'hardware-isolated',
          backend: 'vfkit',
        });
        expect(existsSync(btOut)).toBe(false); // runBuildTest returns report; CLI handler writes --out. （runBuildTest はレポートを返すだけで、--out への書き込みは CLI のハンドラーが行う）
      } finally {
        settingsGuard.dispose();
      }
    },
  );
});
