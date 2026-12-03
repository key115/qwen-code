#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One-command local hardware-isolated `/verify-pr` orchestrator (Phase 3B).
 *
 * Chains the existing host-owned verification building blocks end-to-end:
 *   1. `discoverLocalVmDefaults()` + `probeHostCapabilities()` + `selectBackend()`
 *   2. `verify-pr-prepare.mjs --execution microvm --context-out <host-path>`
 *   3. `verify-pr-guard.mjs --snapshot` (start)
 *   4. `runHardwareRound({ stageAssets: true, runChecker: true, verifyLivePid: true })`
 *      — launches Firecracker+jailer (Linux) or Seatbelt-confined vfkit (macOS),
 *      runs the guest `qwen` CLI workload over NIC-less vsock ports 52/53/54,
 *      destroys the VM, writes host-only `execution-record.json` and
 *      `boundary.json (mode: "microvm")`, and runs `verify-pr-check.mjs`
 *   5. `verify-pr-guard.mjs --snapshot` (end) + `--compare`
 *
 * Never silently downgrades `hardware-isolated` to `container` or bare `host`,
 * and never accepts model API keys on CLI argv.
 *
 * 日本語
 * ローカルマシン上で、ハードウェア分離（hardware-isolated: microVM）された `/verify-pr` を
 * 1 コマンドで実行するオーケストレーター（Phase 3B）。
 *
 * ホスト側が持つ既存の検証部品を端から端までつなぐ:
 *   1. `discoverLocalVmDefaults()` + `probeHostCapabilities()` + `selectBackend()`
 *      （既定のバイナリ/イメージを探し、ホストの能力を調べ、バックエンドを選ぶ）
 *   2. `verify-pr-prepare.mjs --execution microvm --context-out <host-path>`
 *      （PR 情報を集めたコンテキストスナップショットをホスト側に作る）
 *   3. `verify-pr-guard.mjs --snapshot`（開始時点の PR 状態を記録）
 *   4. `runHardwareRound({ stageAssets: true, runChecker: true, verifyLivePid: true })`
 *      — Firecracker+jailer（Linux）または Seatbelt で閉じ込めた vfkit（macOS）を起動し、
 *      NIC（ネットワークカード）を持たない VM 内で、vsock のポート 52/53/54 経由で
 *      ゲスト側の `qwen` CLI ワークロードを動かす。終了後 VM を破棄し、ホスト側にだけ
 *      `execution-record.json` と `boundary.json (mode: "microvm")` を書き、
 *      `verify-pr-check.mjs` を実行する。
 *   5. `verify-pr-guard.mjs --snapshot`（終了時）+ `--compare`
 *      （実行中に PR へ新しい push 等がなかったか比較）
 *
 * `hardware-isolated` を `container` や素の `host` 実行へ黙ってダウングレードすることは決してなく、
 * モデルの API キーをコマンドライン引数（argv）で受け取ることも決してない。
 */

// 【補足】このファイルの役割:
// verify-pr スキル（.qwen/skills/verify-pr/SKILL.md）が、信頼済みクローン上の
// `scripts/verify-pr-vm-local.mjs` を `--preflight`（準備確認）や PR 番号付きで呼び出す。
// 信頼できない PR のコードを、ホストから強く隔離された microVM の中で `qwen` に検証させるのが目的。
// 実際の VM 起動・入出力・後片付けは ./verify-pr-vm-runner.mjs の runHardwareRound() が担当し、
// このファイルは「引数解析 → 認証情報解決 → 事前確認 → prepare → guard → ラウンド実行 → guard 比較」
// という全体の段取りと、各段階での失敗の返し方（{ ok:false, stage, errors }）を担当する。
// 関連: ./verify-pr-vm-host.mjs（ホスト能力の調査）、./verify-pr-vm-dep-gateway.mjs（依存取得ゲートウェイ）、
// テスト: scripts/tests/verify-pr-vm-local.test.js。
// 【補足】API キーを argv で受け取らないのは、ps コマンド等で他ユーザーから見えたり、
// シェル履歴に残ったりするのを防ぐため。

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entry-point.js';
import {
  DEFAULT_ALLOWED_MIRRORS,
  DEFAULT_DEP_VSOCK_PORT,
} from './verify-pr-vm-dep-gateway.mjs';
import {
  canonicalizePreservingLeaf,
  discoverLocalVmDefaults,
  probeHostCapabilities,
} from './verify-pr-vm-host.mjs';
import {
  buildFirecrackerLaunchPlan,
  buildVfkitLaunchPlan,
  runHardwareRound,
  selectBackend,
} from './verify-pr-vm-runner.mjs';

// 【補足】同じ scripts/ ディレクトリにある補助スクリプトの絶対パス。
// `new URL('./x', import.meta.url)` は ESM で「このファイルからの相対パス」を得る定番の書き方
// （CommonJS の __dirname の代わり）。子プロセス `node <script>` として起動するのに使う。
const PREPARE_SCRIPT = fileURLToPath(
  new URL('./verify-pr-prepare.mjs', import.meta.url),
);
const GUARD_SCRIPT = fileURLToPath(
  new URL('./verify-pr-guard.mjs', import.meta.url),
);

// 【補足】入力検証用の正規表現と既定値。
// - MIN_FSIZE_BYTES / FSIZE_HEADROOM_BYTES: Firecracker の jailer に渡す「書き込めるファイルサイズ上限」
//   （rlimit fsize）。rootfs のコピーより小さいと VM が起動できないため、rootfs サイズ + 1GiB 以上、最低 4GiB にする。
// - HASH_CHUNK_BYTES: 大きな rootfs をメモリに全部載せずに SHA-256 を計算するための読み込み単位。
const SHA256_RE = /^[0-9a-f]{64}$/;
const REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const DEFAULT_CPUS = 2;
const DEFAULT_MEM_MIB = 2048;
const DEFAULT_WORKLOAD_TIMEOUT_SEC = 1800;
const DEFAULT_MAX_REQUESTS = 400;
const MIN_FSIZE_BYTES = 4 * 1024 * 1024 * 1024;
const FSIZE_HEADROOM_BYTES = 1024 * 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;

const HELP = `Usage:
  node scripts/verify-pr-vm-local.mjs --preflight [vm-options]
  node scripts/verify-pr-vm-local.mjs <pr> --repo <owner>/<repo> --pr-clone <dir> \\
    [--model <model-id>] [--upstream-url <url>] [--api-key-file <path>] \\
    [--out-dir <host-dir>] [--jail-base-dir <short-dir>] \\
    [--skip-prepare --context <path> --context-sha256 <64hex>] [--skip-guard] \\
    [--previous-report <file>] [--local-owner] [--sponsored] [vm-options]

VM options:
  --backend firecracker|vfkit   Preferred hardware backend (never downgrades)
  --kernel <path>               Golden Linux kernel (non-symlink regular file)
  --rootfs <path>               Golden ext4 rootfs (non-symlink regular file)
  --initramfs <path>            Golden initramfs (required for macOS vfkit)
  --manifest <path>             Golden image manifest JSON (pins imageSha256)
  --firecracker-bin <path>      Explicit firecracker binary (non-symlink)
  --jailer-bin <path>           Explicit jailer binary (non-symlink)
  --vfkit-bin <path>            Explicit vfkit binary (non-symlink)
  --vmm-uid <n>                 Linux non-root VMM UID (default: 65534)
  --vmm-gid <n>                 Linux non-root VMM GID (default: /dev/kvm group or 65534)
  --cpus <n>                    Guest vCPU count (default: ${DEFAULT_CPUS})
  --mem-mib <n>                 Guest RAM in MiB (default: ${DEFAULT_MEM_MIB})
  --workload-timeout <sec>      Guest workload timeout in seconds (default: ${DEFAULT_WORKLOAD_TIMEOUT_SEC})
  --max-requests <n>            Per-round model proxy request cap (default: ${DEFAULT_MAX_REQUESTS})
  --enable-dep-gateway          Enable opt-in host allowlist dependency gateway (vsock port 55)
  --dep-npm-mirror <url>        Override npm mirror URL for dependency gateway (implies --enable-dep-gateway)
  --dep-allow-host <host>       Additional allowlisted redirect/CDN hostname (implies --enable-dep-gateway)

Model API key is never accepted on CLI argv; provide REVIEW_OPENAI_API_KEY in
the environment or store it in a mode-600 file at --api-key-file /
REVIEW_OPENAI_KEY_FILE (default: ~/.config/qwen-verify/review-openai-key).
`;

// 【補足】`--help` で表示する使い方の文字列（上）。
// 【補足】正の整数かを検証する。例外を投げず { value, error } を返す（呼び出し側で opts.error に積む方式）。
function parsePositiveInt(label, raw) {
  if (!/^[1-9]\d*$/.test(String(raw))) {
    return { value: null, error: `${label} must be a positive integer` };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { value: null, error: `${label} must be a positive safe integer` };
  }
  return { value: num, error: null };
}

// 【補足】コマンドライン引数を解析して opts オブジェクトを返す。
// エラーは例外ではなく opts.error に文字列で入れて即 return する（main() が exit 2 にする）。
// 処理の流れ:
//   1. 1 つずつ引数を見て対応するフィールドに格納（値を取るフラグは take() で次の要素を読む）
//   2. `--api-key` は値に関係なく即拒否（キーを argv に載せさせないため）
//   3. --preflight ならここで終了（PR 番号などは不要）
//   4. 通常実行では PR 番号・--repo・--pr-clone を必須とし、
//      --skip-prepare と --context/--context-sha256 の組み合わせ整合性を確認する
export function parseLocalCliArgs(argv) {
  const opts = {
    help: false,
    preflight: false,
    pr: null,
    repo: null,
    prClone: null,
    model: null,
    upstreamUrl: null,
    apiKeyFile: null,
    outDir: null,
    jailBaseDir: null,
    skipPrepare: false,
    contextPath: null,
    contextSha256: null,
    skipGuard: false,
    previousReportPath: null,
    localOwner: false,
    sponsored: false,
    preferredBackend: null,
    kernelPath: null,
    rootfsPath: null,
    initramfsPath: null,
    manifestPath: null,
    firecrackerBin: null,
    jailerBin: null,
    vfkitBin: null,
    vmmUid: null,
    vmmGid: null,
    cpus: DEFAULT_CPUS,
    memMib: DEFAULT_MEM_MIB,
    workloadTimeout: DEFAULT_WORKLOAD_TIMEOUT_SEC,
    maxRequests: DEFAULT_MAX_REQUESTS,
    enableDepGateway: false,
    depNpmMirror: null,
    depAllowedHosts: [],
    error: null,
  };

  // 【補足】フラグの次の要素を値として取り出す。値が無い・空・別のフラグ（--で始まる）なら
  // opts.error を設定して null を返す。呼び出し側は値を使ったあと i += 1 で読み飛ばす。
  const take = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val.trim() === '' || val.startsWith('--')) {
      opts.error = `missing value for ${flag}`;
      return null;
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      return opts;
    } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      opts.error =
        '--api-key is refused on CLI argv; pass REVIEW_OPENAI_API_KEY in env or use --api-key-file';
      return opts;
    } else if (arg === '--preflight') {
      opts.preflight = true;
    } else if (arg === '--skip-prepare') {
      opts.skipPrepare = true;
    } else if (arg === '--skip-guard') {
      opts.skipGuard = true;
    } else if (arg === '--local-owner') {
      opts.localOwner = true;
    } else if (arg === '--sponsored') {
      opts.sponsored = true;
    } else if (arg === '--enable-dep-gateway') {
      opts.enableDepGateway = true;
    } else if (arg === '--dep-npm-mirror') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.depNpmMirror = v;
      opts.enableDepGateway = true;
      i += 1;
    } else if (arg === '--dep-allow-host') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.depAllowedHosts.push(v);
      opts.enableDepGateway = true;
      i += 1;
    } else if (arg === '--repo') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.repo = v;
      i += 1;
    } else if (arg === '--pr-clone') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.prClone = v;
      i += 1;
    } else if (arg === '--model') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.model = v;
      i += 1;
    } else if (arg === '--upstream-url') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.upstreamUrl = v;
      i += 1;
    } else if (arg === '--api-key-file') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.apiKeyFile = v;
      i += 1;
    } else if (arg === '--out-dir') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.outDir = v;
      i += 1;
    } else if (arg === '--jail-base-dir') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.jailBaseDir = v;
      i += 1;
    } else if (arg === '--context') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.contextPath = v;
      i += 1;
    } else if (arg === '--context-sha256') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.contextSha256 = v;
      i += 1;
    } else if (arg === '--previous-report') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.previousReportPath = v;
      i += 1;
    } else if (arg === '--backend') {
      const v = take(arg, i);
      if (v === null) return opts;
      if (v !== 'firecracker' && v !== 'vfkit') {
        opts.error = '--backend must be firecracker | vfkit';
        return opts;
      }
      opts.preferredBackend = v;
      i += 1;
    } else if (arg === '--kernel') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.kernelPath = v;
      i += 1;
    } else if (arg === '--rootfs') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.rootfsPath = v;
      i += 1;
    } else if (arg === '--initramfs') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.initramfsPath = v;
      i += 1;
    } else if (arg === '--manifest') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.manifestPath = v;
      i += 1;
    } else if (arg === '--firecracker-bin') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.firecrackerBin = v;
      i += 1;
    } else if (arg === '--jailer-bin') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.jailerBin = v;
      i += 1;
    } else if (arg === '--vfkit-bin') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.vfkitBin = v;
      i += 1;
    } else if (arg === '--vmm-uid') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--vmm-uid', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.vmmUid = p.value;
      i += 1;
    } else if (arg === '--vmm-gid') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--vmm-gid', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.vmmGid = p.value;
      i += 1;
    } else if (arg === '--cpus') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--cpus', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.cpus = p.value;
      i += 1;
    } else if (arg === '--mem-mib') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--mem-mib', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.memMib = p.value;
      i += 1;
    } else if (arg === '--workload-timeout') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--workload-timeout', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.workloadTimeout = p.value;
      i += 1;
    } else if (arg === '--max-requests') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--max-requests', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.maxRequests = p.value;
      i += 1;
    } else if (/^[1-9]\d*$/.test(arg) && opts.pr === null) {
      opts.pr = Number(arg);
    } else {
      opts.error = `unexpected argument: ${arg}`;
      return opts;
    }
  }

  if (opts.preflight) {
    return opts;
  }

  if (!Number.isSafeInteger(opts.pr) || opts.pr <= 0) {
    opts.error = 'a positive PR number is required (or pass --preflight)';
    return opts;
  }
  if (!opts.repo || !REPO_RE.test(opts.repo)) {
    opts.error = '--repo <owner>/<repo> is required';
    return opts;
  }
  if (!opts.prClone) {
    opts.error = '--pr-clone <dir> is required';
    return opts;
  }
  // 【補足】--skip-prepare は「既に作ったコンテキストを使う」モード。改ざん検知のため、
  // パスと期待 SHA-256 の両方を必須にする。逆に prepare する場合にこれらを渡すのは矛盾なので拒否。
  if (opts.skipPrepare) {
    if (!opts.contextPath || !opts.contextSha256) {
      opts.error =
        '--skip-prepare requires both --context <path> and --context-sha256 <64hex>';
      return opts;
    }
    if (!SHA256_RE.test(opts.contextSha256)) {
      opts.error = '--context-sha256 must be a 64-char lowercase hex digest';
      return opts;
    }
  } else if (opts.contextPath || opts.contextSha256) {
    opts.error =
      '--context and --context-sha256 apply only with --skip-prepare';
    return opts;
  }
  return opts;
}

// 【補足】ファイルの SHA-256 をチャンク（256KiB）単位で計算する。安全のため次を強制する:
//   - O_NOFOLLOW: シンボリックリンクなら開かない（ELOOP → 「symlink 不可」エラーに変換）
//   - O_NONBLOCK: FIFO（名前付きパイプ）などで open がブロックし続けるのを防ぐ
//   - 開いた fd に対して fstat し、通常ファイルかつハードリンク数 1 であることを確認
// 「確認したパス」と「読んだ実体」がすり替えられる TOCTOU（検査と使用の時間差）攻撃を避けるため、
// パスではなく開いた fd に対して検査している。戻り値は { sha256, bytes }。
function sha256ChunkedSingleLinkFile(filePath, label) {
  let fd;
  try {
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY |
        fsConstants.O_NOFOLLOW |
        (fsConstants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`${label} must be a regular file`);
    }
    if (st.nlink !== 1) {
      throw new Error(`${label} must be single-link (nlink=${st.nlink})`);
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let bytes = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      bytes += n;
      hash.update(buf.subarray(0, n));
    }
    return { sha256: hash.digest('hex'), bytes };
  } catch (error) {
    if (error.code === 'ELOOP') {
      throw new Error(`${label} must not be a symlink`);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// 【補足】VM のゴールデンイメージ（kernel / rootfs / initramfs）が使える状態かを調べる。
// 例外は投げず { ok, reason, path, bytes } を返し、reason（例: "rootfs-symlink-refused"）は
// preflight の missing 一覧にそのまま積まれる。symlink・非通常ファイル・ハードリンク・空ファイルを拒否する。
// ok のときの path は realpath 済みの実体パス。
function inspectRegularAsset(filePath, label) {
  if (!filePath) return { ok: false, reason: `${label}-missing`, bytes: 0 };
  const abs = resolve(filePath);
  let st;
  try {
    st = lstatSync(abs);
  } catch (error) {
    return {
      ok: false,
      reason: `${label}-unreadable:${error.code ?? 'ENOENT'}`,
      bytes: 0,
    };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: `${label}-symlink-refused`, bytes: 0 };
  }
  if (!st.isFile()) {
    return { ok: false, reason: `${label}-not-regular-file`, bytes: 0 };
  }
  if (st.nlink !== 1) {
    return {
      ok: false,
      reason: `${label}-hardlink-refused:${st.nlink}`,
      bytes: 0,
    };
  }
  if (st.size === 0) {
    return { ok: false, reason: `${label}-empty`, bytes: 0 };
  }
  return { ok: true, reason: null, path: realpathSync(abs), bytes: st.size };
}

/**
 * Resolves upstream URL, model identifier, and host-only API key from explicit
 * options, environment variables, or a mode-600 key file.
 *
 * 日本語
 * 上流（upstream）モデル API の URL、モデル識別子、そしてホスト側だけで保持する API キーを、
 * 明示オプション・環境変数・パーミッション 600 のキーファイルのいずれかから決定する。
 *
 * 【補足】優先順位:
 *   - URL: 引数 upstreamUrl → REVIEW_OPENAI_BASE_URL → OPENAI_BASE_URL（http/https のみ）
 *   - モデル: 引数 model → QWEN_VERIFY_MODEL → OPENAI_MODEL（MODEL_ID_RE で形式チェック）
 *   - キー: 環境変数 REVIEW_OPENAI_API_KEY → キーファイル（apiKeyFile → REVIEW_OPENAI_KEY_FILE →
 *     ~/.config/qwen-verify/review-openai-key）の 1 行目
 * キーファイルは symlink 不可・通常ファイル・グループ/他者が読めない（mode & 0o077 === 0）ことを要求する。
 * 戻り値の apiKeySource はキーの出どころ（値そのものではない）で、ログに出しても安全な情報。
 * ここで得た apiKey は VM には渡らず、ホスト側のモデルプロキシ（runHardwareRound の modelProxy）
 * だけが使う。ゲスト VM はキーを知らないままプロキシ経由で LLM を呼ぶ。
 */
export function resolveLocalModelCredentials({
  upstreamUrl = null,
  model = null,
  apiKeyFile = null,
  env = process.env,
  homeDir = null,
} = {}) {
  const resolvedUrl = (
    upstreamUrl ??
    env.REVIEW_OPENAI_BASE_URL ??
    env.OPENAI_BASE_URL ??
    ''
  ).trim();
  if (!resolvedUrl) {
    throw new Error(
      'upstream model URL is required (--upstream-url or REVIEW_OPENAI_BASE_URL)',
    );
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(resolvedUrl);
  } catch {
    throw new Error(`invalid upstream model URL: ${resolvedUrl}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `upstream model URL must use http: or https: (got ${parsedUrl.protocol})`,
    );
  }

  const resolvedModel = (
    model ??
    env.QWEN_VERIFY_MODEL ??
    env.OPENAI_MODEL ??
    ''
  ).trim();
  if (!resolvedModel || !MODEL_ID_RE.test(resolvedModel)) {
    throw new Error(
      'valid model identifier is required (--model, QWEN_VERIFY_MODEL, or OPENAI_MODEL)',
    );
  }

  const envKey =
    typeof env.REVIEW_OPENAI_API_KEY === 'string'
      ? env.REVIEW_OPENAI_API_KEY.trim()
      : '';
  if (envKey) {
    return {
      upstreamUrl: resolvedUrl,
      model: resolvedModel,
      apiKey: envKey,
      apiKeySource: 'env:REVIEW_OPENAI_API_KEY',
    };
  }

  let resolvedHome = homeDir;
  if (resolvedHome === null) {
    try {
      resolvedHome = homedir();
    } catch {
      resolvedHome = '';
    }
  }
  const keyPath = resolve(
    apiKeyFile ??
      env.REVIEW_OPENAI_KEY_FILE ??
      join(resolvedHome, '.config', 'qwen-verify', 'review-openai-key'),
  );
  let fd;
  try {
    fd = openSync(
      keyPath,
      fsConstants.O_RDONLY |
        fsConstants.O_NOFOLLOW |
        (fsConstants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`model API key file is not a regular file: ${keyPath}`);
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error(
        `model API key file must be mode 0600 (not group/world readable): ${keyPath}`,
      );
    }
    const raw = readFileSync(fd, 'utf8');
    const firstLine = raw.split(/\r?\n/, 1)[0].trim();
    if (!firstLine) {
      throw new Error(`model API key file is empty: ${keyPath}`);
    }
    return {
      upstreamUrl: resolvedUrl,
      model: resolvedModel,
      apiKey: firstLine,
      apiKeySource: `file:${keyPath}`,
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(
        `REVIEW_OPENAI_API_KEY is unset and key file does not exist: ${keyPath}`,
      );
    }
    if (error.code === 'ELOOP') {
      throw new Error(`model API key file must not be a symlink: ${keyPath}`);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// 【補足】verify-pr-prepare.mjs が標準出力に書く人間向けのサマリー
// （例: "  context /path/pr123.json"、"  context-sha256 <64桁hex>"）から、
// コンテキストファイルのパス・ハッシュ・成果物ディレクトリ・実行モードを抜き出す。
// 行頭が空白で始まる「キー 値」形式を前提にしており、見つからない項目は null のまま。
export function parsePrepareOutput(stdout) {
  const out = {
    contextPath: null,
    contextSha256: null,
    artifactsDir: null,
    execution: null,
  };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const ctx = line.match(/^\s+context\s+(.+)$/);
    if (ctx) out.contextPath = ctx[1].trim();
    const sha = line.match(/^\s+context-sha256\s+([0-9a-f]{64})$/);
    if (sha) out.contextSha256 = sha[1];
    const art = line.match(/^\s+artifacts\s+(.+)$/);
    if (art) out.artifactsDir = art[1].trim();
    const exe = line.match(/^\s+execution\s+(\S+)/);
    if (exe) out.execution = exe[1].trim();
  }
  return out;
}

/**
 * Probes local host hardware capabilities, discovers default binaries and
 * golden assets, and checks readiness for a hardware-isolated microVM round.
 *
 * 日本語
 * ローカルホストのハードウェア能力を調べ、既定のバイナリとゴールデンイメージ（golden assets）を探し、
 * ハードウェア分離 microVM ラウンドを実行できる状態かを確認する。
 *
 * 【補足】手順:
 *   1. discoverLocalVmDefaults(): firecracker/jailer/vfkit や kernel/rootfs の既定パスを探す
 *   2. probeCapabilities(): /dev/kvm が使えるか、vfkit/Seatbelt が使えるか等を実際に調べる
 *   3. selectBackend(): hardware-isolated を満たすバックエンド（firecracker / vfkit）を選ぶ
 *   4. kernel・rootfs（vfkit なら initramfs も）が使えるファイルかを検査する
 * 足りないものは missing 配列に理由文字列で積み、ready = missing が空かつバックエンド決定済み。
 * 引数の多くは既定値付きで、テストからプラットフォームや probe 関数を差し替えられるようにしている
 * （依存性注入: Java のコンストラクタインジェクションに近い使い方）。
 * `--preflight` 実行時（main）と runLocalMicrovmRound() の手順 2 から呼ばれる。
 */
export function preflightLocalMicrovm({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  homeDir = null,
  kvmDevice = '/dev/kvm',
  preferredBackend = null,
  firecrackerBin = null,
  jailerBin = null,
  vfkitBin = null,
  kernelPath = null,
  rootfsPath = null,
  initramfsPath = null,
  manifestPath = null,
  vmmUid = null,
  vmmGid = null,
  standardBinDirs = null,
  assetSearchDirs = null,
  probeCapabilities = probeHostCapabilities,
} = {}) {
  const defaults = discoverLocalVmDefaults({
    platform,
    arch,
    env,
    homeDir,
    kvmDevice,
    firecrackerBin,
    jailerBin,
    vfkitBin,
    kernelPath,
    rootfsPath,
    initramfsPath,
    manifestPath,
    vmmUid,
    vmmGid,
    standardBinDirs,
    assetSearchDirs,
  });

  const probe = probeCapabilities({
    platform,
    arch,
    kvmDevice,
    firecrackerBin: defaults.firecrackerBin,
    jailerBin: defaults.jailerBin,
    vmmUid: defaults.vmmUid,
    vmmGid: defaults.vmmGid,
    vfkitBin: defaults.vfkitBin,
  });

  const selection = selectBackend({
    executionClass: 'hardware-isolated',
    preferredBackend,
    platform,
    arch,
    kvmAvailable: probe.kvmAvailable,
    vfkitAvailable: probe.vfkitAvailable,
    seatbeltEnforcing: probe.seatbeltEnforcing,
    providerConfigured: false,
  });

  // 【補足】バックエンドを選べなかった場合、原因が分かるよう probe が挙げた理由も
  // プラットフォームごとに「firecracker:…」「vfkit:…」の形で追加する。
  const missing = [];
  if (selection.error || !selection.backend) {
    missing.push(selection.error ?? 'no hardware-isolated backend available');
    if (platform === 'linux' && probe.firecracker?.reasons?.length > 0) {
      for (const r of probe.firecracker.reasons) {
        missing.push(`firecracker:${r}`);
      }
    }
    if (platform === 'darwin' && probe.vfkit?.reasons?.length > 0) {
      for (const r of probe.vfkit.reasons) {
        missing.push(`vfkit:${r}`);
      }
    }
  }

  const kernelCheck = inspectRegularAsset(defaults.kernelPath, 'kernel');
  if (!kernelCheck.ok) missing.push(kernelCheck.reason);

  const rootfsCheck = inspectRegularAsset(defaults.rootfsPath, 'rootfs');
  if (!rootfsCheck.ok) missing.push(rootfsCheck.reason);

  // 【補足】initramfs は macOS の vfkit では必須。firecracker では任意なので、
  // 指定があれば検査はするが、不備があっても missing には積まない。
  let initramfsCheck = { ok: true, reason: null, path: null, bytes: 0 };
  if (selection.backend === 'vfkit') {
    initramfsCheck = inspectRegularAsset(defaults.initramfsPath, 'initramfs');
    if (!initramfsCheck.ok) missing.push(initramfsCheck.reason);
  } else if (defaults.initramfsPath) {
    initramfsCheck = inspectRegularAsset(defaults.initramfsPath, 'initramfs');
  }

  if (defaults.manifestError) {
    missing.push(defaults.manifestError);
  }

  return {
    ready: missing.length === 0 && selection.backend !== null,
    backend: selection.backend,
    platform,
    arch,
    missing,
    defaults,
    probe,
    assets: {
      kernelPath: kernelCheck.ok ? kernelCheck.path : defaults.kernelPath,
      kernelBytes: kernelCheck.bytes,
      rootfsPath: rootfsCheck.ok ? rootfsCheck.path : defaults.rootfsPath,
      rootfsBytes: rootfsCheck.bytes,
      initramfsPath: initramfsCheck.ok
        ? initramfsCheck.path
        : defaults.initramfsPath,
      manifestPath: defaults.manifestPath,
      expectedRootfsSha256: defaults.expectedRootfsSha256,
    },
  };
}

// 【補足】子プロセスを同期実行する既定の実装。runLocalMicrovmRound() の runCommand 引数で
// テスト用のスタブに差し替えられる。出力は最大 32MiB まで受け取る。
function defaultRunCommand(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
}

// 【補足】candidatePath が parentReal（realpath 済みのディレクトリ）と同じか、その配下かを判定する。
// 用途: 出力先や jail ディレクトリ等が PR クローンの中に置かれていないことの確認。
// PR クローンの中身は信頼できないコードが触れうる場所なので、ホスト専用ファイルをそこに置くと
// 改ざんや情報漏えいの危険がある。
// まだ存在しないパスにも対応するため:
//   1. 存在する祖先ディレクトリまでさかのぼり、残りのパス要素を suffix に貯める
//   2. 存在する祖先だけ realpath（シンボリックリンク解決）して suffix をつなぎ直す
//   3. 生のパスと正規化後のパスの両方で前方一致を確認する（symlink 経由のすり抜け防止）
function isSameOrInside(parentReal, candidatePath) {
  const abs = resolve(candidatePath);
  let cursor = abs;
  const suffix = [];
  while (!existsSync(cursor)) {
    const next = dirname(cursor);
    if (next === cursor) break;
    suffix.unshift(
      cursor.slice(next.endsWith(sep) ? next.length : next.length + 1),
    );
    cursor = next;
  }
  const canonical =
    suffix.length === 0
      ? canonicalizePreservingLeaf(abs)
      : join(realpathSync(cursor), ...suffix);
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return (
    abs === parentReal ||
    abs.startsWith(prefix) ||
    canonical === parentReal ||
    canonical.startsWith(prefix)
  );
}

// 【補足】子プロセス（prepare / guard）に渡す環境変数からモデル API キーを取り除く。
// これらのツールはキーを必要としないので、最小権限の原則で渡さない。
function stripModelKeyEnv(env) {
  const clean = { ...env };
  delete clean.REVIEW_OPENAI_API_KEY;
  delete clean.OPENAI_API_KEY;
  return clean;
}

// 【補足】UTC の "YYYYMMDD-HHMMSS" 形式文字列を作る（実行ディレクトリ名に使う）。
function formatTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

/**
 * Runs a complete local hardware-isolated `/verify-pr` round:
 * preflight -> prepare (--execution microvm) -> guard start ->
 * runHardwareRound (+ verify-pr-check) -> guard compare.
 *
 * 日本語
 * ローカルでハードウェア分離された `/verify-pr` を 1 ラウンド完全に実行する:
 * preflight → prepare（--execution microvm）→ guard 開始 →
 * runHardwareRound（+ verify-pr-check）→ guard 比較。
 *
 * 【補足】戻り値は常にオブジェクトで、失敗時も例外ではなく
 * `{ ok: false, stage: '<失敗した段階>', errors: [...], elapsedMs }` を返す。
 * stage は 'validate' / 'credentials' / 'preflight' / 'prepare' / 'select-backend' /
 * 'guard-start' / 'round' / 'guard-compare' / 'complete' のいずれか。
 * 成功時は verdict（判定結果）、レポート/コメントのパス、実行記録などを含む。
 * 引数の後半（runCommand, probeCapabilities, runRound, launchBackend, applyChown など）は
 * テスト用の差し替え口。async 関数なので Promise を返す（runRound が非同期のため）。
 */
export async function runLocalMicrovmRound({
  pr,
  repo,
  prClone,
  model = null,
  upstreamUrl = null,
  apiKeyFile = null,
  outDir = null,
  jailBaseDir = null,
  skipPrepare = false,
  contextPath = null,
  contextSha256 = null,
  skipGuard = false,
  previousReportPath = null,
  localOwner = false,
  sponsored = false,
  preferredBackend = null,
  kernelPath = null,
  rootfsPath = null,
  initramfsPath = null,
  manifestPath = null,
  firecrackerBin = null,
  jailerBin = null,
  vfkitBin = null,
  vmmUid = null,
  vmmGid = null,
  cpus = DEFAULT_CPUS,
  memMib = DEFAULT_MEM_MIB,
  workloadTimeout = DEFAULT_WORKLOAD_TIMEOUT_SEC,
  maxRequests = DEFAULT_MAX_REQUESTS,
  enableDepGateway = false,
  depNpmMirror = null,
  depAllowedHosts = [],
  depGatewayOptions = null,
  env = process.env,
  homeDir = null,
  platform = process.platform,
  arch = process.arch,
  kvmDevice = '/dev/kvm',
  standardBinDirs = null,
  assetSearchDirs = null,
  runCommand = defaultRunCommand,
  probeCapabilities = probeHostCapabilities,
  runRound = runHardwareRound,
  launchBackend = null,
  verifyLivePid = true,
  applyChown = null,
} = {}) {
  const startedAt = Date.now();
  const errors = [];

  // 1. Validate PR clone and model credentials before any side effects.
  // 1. 副作用（ディレクトリ作成や子プロセス起動）を起こす前に、PR クローンとモデル認証情報を検証する。
  const absClone = resolve(prClone);
  if (!existsSync(absClone) || !lstatSync(absClone).isDirectory()) {
    return {
      ok: false,
      stage: 'validate',
      errors: [`prClone does not exist or is not a directory: ${absClone}`],
      elapsedMs: Date.now() - startedAt,
    };
  }
  const realClone = realpathSync(absClone);

  let creds;
  try {
    creds = resolveLocalModelCredentials({
      upstreamUrl,
      model,
      apiKeyFile,
      env,
      homeDir,
    });
  } catch (error) {
    return {
      ok: false,
      stage: 'credentials',
      errors: [error.message],
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 【補足】前回ラウンドのレポート（任意）。再検証時に「前回からの差分」をゲストに伝えるため読む。
  // PR クローン外にあること・symlink でない通常ファイル・4MiB 以下であることを確認してから読み込む。
  let previousReport = null;
  if (previousReportPath) {
    const prevAbs = resolve(previousReportPath);
    if (isSameOrInside(realClone, prevAbs)) {
      return {
        ok: false,
        stage: 'validate',
        errors: [
          `--previous-report must reside outside --pr-clone (got ${prevAbs})`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    let prevFd;
    try {
      prevFd = openSync(
        prevAbs,
        fsConstants.O_RDONLY |
          fsConstants.O_NOFOLLOW |
          (fsConstants.O_NONBLOCK ?? 0),
      );
      const prevStat = fstatSync(prevFd);
      if (!prevStat.isFile()) {
        throw new Error('must be a regular file');
      }
      if (prevStat.size > 4 * 1024 * 1024) {
        throw new Error('exceeds 4 MiB safety limit');
      }
      previousReport = readFileSync(prevFd, 'utf8');
    } catch (error) {
      return {
        ok: false,
        stage: 'validate',
        errors: [`could not read --previous-report: ${error.message}`],
        elapsedMs: Date.now() - startedAt,
      };
    } finally {
      if (prevFd !== undefined) closeSync(prevFd);
    }
  }

  // 2. Host preflight (never silently downgrades).
  // 2. ホストの事前確認（決して黙ってダウングレードしない）。準備不足なら stage:'preflight' で失敗を返す。
  const preflight = preflightLocalMicrovm({
    platform,
    arch,
    env,
    homeDir,
    kvmDevice,
    preferredBackend,
    firecrackerBin,
    jailerBin,
    vfkitBin,
    kernelPath,
    rootfsPath,
    initramfsPath,
    manifestPath,
    vmmUid,
    vmmGid,
    standardBinDirs,
    assetSearchDirs,
    probeCapabilities,
  });
  if (!preflight.ready) {
    return {
      ok: false,
      stage: 'preflight',
      backend: preflight.backend,
      preflight,
      errors: [
        `local microVM host is not ready (refusing silent downgrade): ${preflight.missing.join('; ')}`,
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }

  // Pin golden rootfs digest if a manifest provided imageSha256.
  // マニフェストに imageSha256 があれば、ゴールデン rootfs のハッシュを照合して固定（pin）する。
  // 【補足】rootfs がすり替えられていれば、改ざんされたゲスト OS で検証してしまうのを防ぐ。
  if (preflight.assets.expectedRootfsSha256) {
    try {
      const actualRootfs = sha256ChunkedSingleLinkFile(
        preflight.assets.rootfsPath,
        'rootfs',
      );
      if (actualRootfs.sha256 !== preflight.assets.expectedRootfsSha256) {
        return {
          ok: false,
          stage: 'preflight',
          backend: preflight.backend,
          errors: [
            `golden rootfs SHA-256 mismatch against manifest: got ${actualRootfs.sha256}, expected ${preflight.assets.expectedRootfsSha256}`,
          ],
          elapsedMs: Date.now() - startedAt,
        };
      }
    } catch (error) {
      return {
        ok: false,
        stage: 'preflight',
        backend: preflight.backend,
        errors: [`failed to hash golden rootfs: ${error.message}`],
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  // 3. Allocate private host directories outside the PR clone.
  // 3. PR クローンの外側に、ホスト専用の非公開ディレクトリを確保する。
  // 【補足】
  //   - runId: "p<PR番号>-<ランダム6桁hex>"（jail パスやソケット名に使うので 32 文字以内に切る）
  //   - runRoot: 既定は ~/.cache/qwen-verify/microvm-pr<n>-<時刻>-<乱数>（--out-dir で変更可）
  //   - jail ベース: Linux は /tmp/qc-vm-jail、macOS は $TMPDIR/qc-vm。UNIX ソケットのパス長制限
  //     （約 104〜108 バイト）に収めるため短いパスにしている
  //   - どれも PR クローン内なら拒否し、作成したディレクトリは 0700（所有者のみ）にする
  let resolvedHome = homeDir;
  if (resolvedHome === null) {
    try {
      resolvedHome = homedir();
    } catch {
      resolvedHome = tmpdir();
    }
  }
  const randSuffix = randomBytes(3).toString('hex');
  const runId = `p${pr}-${randSuffix}`.slice(0, 32);
  const runRoot = resolve(
    outDir ??
      join(
        resolvedHome,
        '.cache',
        'qwen-verify',
        `microvm-pr${pr}-${formatTimestamp()}-${randSuffix}`,
      ),
  );
  if (isSameOrInside(realClone, runRoot)) {
    return {
      ok: false,
      stage: 'validate',
      errors: [
        `--out-dir must reside outside --pr-clone (got ${runRoot} inside ${realClone})`,
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }
  const defaultJailBase =
    platform === 'darwin' ? join(tmpdir(), 'qc-vm') : '/tmp/qc-vm-jail';
  const resolvedJailBase = resolve(
    jailBaseDir ?? env.QWEN_VERIFY_JAIL_BASE_DIR ?? defaultJailBase,
  );
  if (isSameOrInside(realClone, resolvedJailBase)) {
    return {
      ok: false,
      stage: 'validate',
      errors: [
        `--jail-base-dir must reside outside --pr-clone (got ${resolvedJailBase} inside ${realClone})`,
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }
  mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  chmodSync(runRoot, 0o700);
  const realRunRoot = realpathSync(runRoot);
  const hostToolEnv = stripModelKeyEnv(env);

  // 【補足】runRoot 配下のサブディレクトリ:
  //   context/  prepare が作るコンテキスト JSON
  //   launcher/ VM 起動用のファイル（runHardwareRound が使用）
  //   vault/    ゲストから回収した成果物（verdict.txt / report.md / comment.md など）
  //   guard/    guard のスナップショット（start.json / now.json）
  const contextDir = join(realRunRoot, 'context');
  const launcherDir = join(realRunRoot, 'launcher');
  const vaultDir = join(realRunRoot, 'vault');
  const guardDir = join(realRunRoot, 'guard');
  for (const dir of [contextDir, launcherDir, vaultDir, guardDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  // 4. Host prepare (--execution microvm) or validate pre-prepared host context.
  // 4. ホスト側で prepare（--execution microvm）を実行するか、事前に用意されたコンテキストを検証する。
  // 【補足】--skip-prepare 時は渡されたファイルのハッシュを自分で計算し、期待値と一致しなければ中止。
  // 通常時は verify-pr-prepare.mjs を PR クローンを cwd にして実行し、その出力から
  // コンテキストのパスとハッシュを読み取る（parsePrepareOutput）。
  let activeContextPath;
  let activeContextSha256;
  if (skipPrepare) {
    activeContextPath = resolve(contextPath);
    if (isSameOrInside(realClone, activeContextPath)) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          `--context must reside outside --pr-clone (got ${activeContextPath} inside ${realClone})`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    let actualCtx;
    try {
      actualCtx = sha256ChunkedSingleLinkFile(activeContextPath, 'context');
    } catch (error) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [`failed to verify --context: ${error.message}`],
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (actualCtx.sha256 !== contextSha256) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          `--context SHA-256 mismatch: got ${actualCtx.sha256}, expected ${contextSha256}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    activeContextSha256 = contextSha256;
  } else {
    const outContextPath = join(contextDir, `pr${pr}.json`);
    const prepArgs = [
      PREPARE_SCRIPT,
      String(pr),
      '--repo',
      repo,
      '--execution',
      'microvm',
      '--context-out',
      outContextPath,
      ...(localOwner ? ['--local-owner'] : []),
      ...(sponsored ? ['--sponsored'] : []),
    ];
    const prepRes = runCommand(process.execPath, prepArgs, {
      cwd: realClone,
      env: hostToolEnv,
      timeout: 120_000,
    });
    if (prepRes.error || prepRes.status !== 0) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          `verify-pr-prepare failed (exit ${prepRes.status ?? 'error'}): ${(prepRes.stderr || prepRes.stdout || prepRes.error?.message || '').trim()}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    const parsedPrep = parsePrepareOutput(prepRes.stdout);
    if (!parsedPrep.contextPath || !parsedPrep.contextSha256) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          'verify-pr-prepare did not print context and context-sha256 lines',
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    activeContextPath = resolve(parsedPrep.contextPath);
    activeContextSha256 = parsedPrep.contextSha256;
  }

  // 【補足】コンテキストスナップショットを読み、検証に必要な base/head のコミット ID があるか確認する。
  // executionApproval（ホスト上で直接実行する承認情報）が含まれていれば、microvm モードと
  // 矛盾する（別モードで prepare された）ので拒否する。
  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(activeContextPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      stage: 'prepare',
      errors: [`could not parse context snapshot JSON: ${error.message}`],
      elapsedMs: Date.now() - startedAt,
    };
  }
  if (!snapshot.baseRefOid || !snapshot.headRefOid) {
    return {
      ok: false,
      stage: 'prepare',
      errors: ['context snapshot missing baseRefOid or headRefOid'],
      elapsedMs: Date.now() - startedAt,
    };
  }
  if (snapshot.executionApproval) {
    return {
      ok: false,
      stage: 'prepare',
      errors: [
        'context snapshot contains executionApproval, which contradicts microvm mode; re-run prepare with --execution microvm',
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 【補足】prepare が PR の信頼度から決めた実行クラス（無ければ hardware-isolated）で、
  // preflight で選んだバックエンドが本当に使えるかを改めて確認する。
  const executionClass =
    snapshot.trustClassification?.executionClass ?? 'hardware-isolated';
  const backendChoice = selectBackend({
    executionClass,
    preferredBackend: preflight.backend,
    platform,
    arch,
    kvmAvailable: preflight.probe.kvmAvailable,
    vfkitAvailable: preflight.probe.vfkitAvailable,
    seatbeltEnforcing: preflight.probe.seatbeltEnforcing,
    providerConfigured: false,
  });
  if (backendChoice.error || !backendChoice.backend) {
    return {
      ok: false,
      stage: 'select-backend',
      errors: [backendChoice.error ?? 'backend selection failed'],
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 5. Pre-publish guard start snapshot.
  // 5. 公開前ガード（pre-publish guard）の開始時スナップショットを取る。
  // 【補足】検証中に PR へ新しいコミットやコメントが来ると、結果が古い head に対するものになる。
  // 開始時と終了時の PR 状態を比べ、変化があれば結果を「dirty」として扱うための記録。
  const guardStartPath = join(guardDir, 'start.json');
  const guardNowPath = join(guardDir, 'now.json');
  if (!skipGuard) {
    const startGuard = runCommand(
      process.execPath,
      [
        GUARD_SCRIPT,
        '--pr',
        String(pr),
        '--repo',
        repo,
        '--snapshot',
        guardStartPath,
      ],
      { cwd: realClone, env: hostToolEnv, timeout: 120_000 },
    );
    if (startGuard.error || startGuard.status !== 0) {
      return {
        ok: false,
        stage: 'guard-start',
        errors: [
          `verify-pr-guard start snapshot failed (exit ${startGuard.status ?? 'error'}): ${(startGuard.stderr || startGuard.stdout || startGuard.error?.message || '').trim()}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  // 6. Build launch plan with short socket paths and execute hardware round.
  // 6. 短いソケットパスで起動計画（launch plan）を作り、ハードウェアラウンドを実行する。
  // 【補足】vsock ポートの割り当て（ゲスト ⇔ ホストの通信路。VM には NIC が無いのでこれが唯一の経路）:
  //   52: ゲストからの結果出力の回収 / 53: ホストからの入力（リポジトリ・コンテキスト）配信 /
  //   54: モデルプロキシ（LLM 呼び出し）/ 55: 依存パッケージ取得ゲートウェイ（有効時のみ）
  // 【推測】52〜54 の用途は runner 側の vsockPort / inputVsockPort / modelVsockPort の名前から判断。
  mkdirSync(resolvedJailBase, { recursive: true, mode: 0o755 });
  const realJailBase = realpathSync(resolvedJailBase);

  // 【補足】依存取得ゲートウェイは明示的に有効化したときだけ使う（オプトイン）。
  // 関連オプションのどれかが指定されていれば有効とみなす。
  const depEnabled = Boolean(
    enableDepGateway ||
      depGatewayOptions ||
      depNpmMirror ||
      (Array.isArray(depAllowedHosts) && depAllowedHosts.length > 0),
  );

  // 【補足】バックエンドごとに起動計画を組み立てる。
  //   - firecracker（Linux/KVM）: jailer で chroot・非 root UID/GID・rlimit を掛けて起動する。
  //     bootArgs の init=/opt/poc/init がゲスト内の最初のプロセス、qwen.workload_timeout で
  //     ゲスト側ワークロードの制限時間を渡す。
  //   - vfkit（macOS）: Seatbelt プロファイル（vfkit.sb）で閉じ込め、カーネル等は jail 配下へコピーして使う。
  let plan;
  let backendVersion;
  if (backendChoice.backend === 'firecracker') {
    const maxFsizeBytes = Math.max(
      MIN_FSIZE_BYTES,
      preflight.assets.rootfsBytes + FSIZE_HEADROOM_BYTES,
    );
    plan = buildFirecrackerLaunchPlan({
      runId,
      jailBaseDir: realJailBase,
      firecrackerBin:
        preflight.probe.firecracker?.firecrackerBin ??
        preflight.defaults.firecrackerBin,
      jailerBin:
        preflight.probe.firecracker?.jailerBin ?? preflight.defaults.jailerBin,
      vmmUid: preflight.defaults.vmmUid,
      vmmGid: preflight.defaults.vmmGid,
      cpus,
      memMib,
      maxFsizeBytes,
      maxNoFile: 4096,
      guestCid: 3,
      vsockPort: 52,
      inputVsockPort: 53,
      modelVsockPort: 54,
      ...(depEnabled ? { depVsockPort: DEFAULT_DEP_VSOCK_PORT } : {}),
      bootArgs: `console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/opt/poc/init qwen.workload_timeout=${workloadTimeout}`,
    });
    backendVersion =
      preflight.probe.firecracker?.firecrackerVersion ?? 'firecracker';
  } else {
    const vfRunDir = join(realJailBase, runId);
    const vfSockDir = join(vfRunDir, 's');
    mkdirSync(vfSockDir, { recursive: true, mode: 0o700 });
    plan = buildVfkitLaunchPlan({
      runId,
      vfkitBin: preflight.probe.vfkit?.vfkitBin ?? preflight.defaults.vfkitBin,
      seatbeltProfile: join(vfRunDir, 'vfkit.sb'),
      pocDir: vfRunDir,
      socketDir: vfSockDir,
      kernelPath: join(vfRunDir, 'vmlinuz'),
      initramfsPath: join(vfRunDir, 'initramfs.img'),
      rootfsPath: join(vfRunDir, 'rootfs.ext4'),
      guestLogPath: join(vfRunDir, 'guest.log'),
      pidFile: join(vfRunDir, 'vfkit.pid'),
      homeDir: vfRunDir,
      tmpDir: vfRunDir,
      cpus,
      memMib,
      vsockPort: 52,
      inputVsockPort: 53,
      modelVsockPort: 54,
      ...(depEnabled ? { depVsockPort: DEFAULT_DEP_VSOCK_PORT } : {}),
      cmdline: `console=hvc0 root=/dev/vda rw init=/opt/poc/init reboot=k panic=1 qwen.workload_timeout=${workloadTimeout}`,
    });
    backendVersion = preflight.probe.vfkit?.vfkitVersion ?? 'vfkit';
  }

  // 【補足】依存取得ゲートウェイの設定を組み立てる。既定のミラー一覧（DEFAULT_ALLOWED_MIRRORS）を基に、
  // --dep-npm-mirror があれば npm ミラーを差し替える（https のみ、URL に認証情報埋め込み禁止）。
  // ゲートウェイは許可リスト（allowlist）のホストにしか接続しないので、リダイレクト先 CDN 等は
  // --dep-allow-host で追加する。
  let resolvedDepGateway = null;
  if (depEnabled) {
    const mirrors = {
      ...(depGatewayOptions?.mirrors ?? DEFAULT_ALLOWED_MIRRORS),
    };
    if (depNpmMirror) {
      let parsedNpm;
      try {
        parsedNpm = new URL(depNpmMirror);
      } catch {
        return {
          ok: false,
          stage: 'validate',
          errors: [`invalid --dep-npm-mirror URL: ${depNpmMirror}`],
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (
        parsedNpm.protocol !== 'https:' ||
        parsedNpm.username ||
        parsedNpm.password
      ) {
        return {
          ok: false,
          stage: 'validate',
          errors: [
            `--dep-npm-mirror must be an https:// URL without embedded credentials (got ${depNpmMirror})`,
          ],
          elapsedMs: Date.now() - startedAt,
        };
      }
      mirrors.npm = {
        baseUrl: depNpmMirror,
        allowedHosts: [parsedNpm.hostname, ...depAllowedHosts],
      };
    }
    resolvedDepGateway = {
      ...(depGatewayOptions ?? {}),
      mirrors,
      allowedHosts: [
        ...(depGatewayOptions?.allowedHosts ?? []),
        ...depAllowedHosts,
      ],
      ...(backendChoice.backend === 'firecracker'
        ? {
            vmmUid: preflight.defaults.vmmUid,
            vmmGid: preflight.defaults.vmmGid,
          }
        : {}),
    };
  }

  // 【補足】root で firecracker を使うときだけ、jail に置くファイルの所有者を VMM 用の
  // 非 root UID/GID に chown する（非 root の VMM プロセスが読めるようにするため）。
  const effectiveApplyChown =
    applyChown !== null
      ? applyChown
      : backendChoice.backend === 'firecracker' &&
        typeof process.getuid === 'function' &&
        process.getuid() === 0;

  // 【補足】ラウンド本体（verify-pr-vm-runner.mjs の runHardwareRound）を実行する。主な引数:
  //   - approvedRoots: ホストが書き込んでよいディレクトリの上限（この外への書き込みは拒否される）
  //   - stageAssets: ゴールデン kernel/rootfs を jail 内へコピーして使う（元ファイルは変更しない）
  //   - roundInput: ゲストに渡すリポジトリと base/head コミット、前回レポート
  //   - modelProxy: ホスト側の LLM プロキシ設定（API キーはここにだけ渡る）
  //   - collectorOptions: ゲストからの結果受信の待ち時間（ワークロード制限時間 + 120 秒以上）
  const roundResult = await runRound({
    contextPath: activeContextPath,
    contextSha256: activeContextSha256,
    launcherDir,
    vaultDir,
    approvedRoots: [realRunRoot, realJailBase],
    backendVersion,
    platform: `${platform}-${arch}`,
    sourceKernelPath: preflight.assets.kernelPath,
    sourceRootfsPath: preflight.assets.rootfsPath,
    ...(backendChoice.backend === 'vfkit'
      ? { sourceInitramfsPath: preflight.assets.initramfsPath }
      : {}),
    stageAssets: true,
    applyChown: effectiveApplyChown,
    plan,
    runChecker: true,
    verifyLivePid,
    roundInput: {
      repoDir: realClone,
      baseRefOid: snapshot.baseRefOid,
      headRefOid: snapshot.headRefOid,
      includePrContext: true,
      ...(previousReport !== null ? { previousReport } : {}),
    },
    modelProxy: {
      baseUrl: creds.upstreamUrl,
      apiKey: creds.apiKey,
      model: creds.model,
      maxRequests,
      ...(backendChoice.backend === 'firecracker'
        ? {
            vmmUid: preflight.defaults.vmmUid,
            vmmGid: preflight.defaults.vmmGid,
          }
        : {}),
    },
    ...(resolvedDepGateway ? { depGateway: resolvedDepGateway } : {}),
    collectorOptions: {
      acceptDeadlineMs: Math.max(120_000, (workloadTimeout + 120) * 1000),
      readDeadlineMs: 60_000,
    },
    ...(launchBackend ? { launchBackend } : {}),
  });

  if (!roundResult.ok) {
    for (const err of roundResult.errors ?? ['hardware round failed']) {
      errors.push(err);
    }
  }

  // 7. Pre-publish guard end snapshot & compare.
  // 7. 公開前ガードの終了時スナップショットを取り、開始時と比較する。
  // 【補足】guardStatus は 'skipped'（--skip-guard）/ 'clean'（変化なし）/ 'dirty'（変化あり or 失敗）。
  // ラウンドが失敗していても guard は実行する（状況を報告に含めるため）。
  let guardStatus = 'skipped';
  let guardOutput = '';
  if (!skipGuard) {
    const endSnap = runCommand(
      process.execPath,
      [
        GUARD_SCRIPT,
        '--pr',
        String(pr),
        '--repo',
        repo,
        '--snapshot',
        guardNowPath,
      ],
      { cwd: realClone, env: hostToolEnv, timeout: 120_000 },
    );
    if (endSnap.error || endSnap.status !== 0) {
      guardStatus = 'dirty';
      guardOutput = (
        endSnap.stderr ||
        endSnap.stdout ||
        endSnap.error?.message ||
        ''
      ).trim();
      errors.push(`verify-pr-guard end snapshot failed: ${guardOutput}`);
    } else {
      const cmp = runCommand(
        process.execPath,
        [
          GUARD_SCRIPT,
          '--compare',
          '--start',
          guardStartPath,
          '--now',
          guardNowPath,
        ],
        { cwd: realClone, env: hostToolEnv, timeout: 30_000 },
      );
      guardOutput = (cmp.stdout || cmp.stderr || '').trim();
      if (cmp.error || cmp.status !== 0) {
        guardStatus = 'dirty';
        errors.push(
          `verify-pr-guard reported PR activity during round: ${guardOutput}`,
        );
      } else {
        guardStatus = 'clean';
      }
    }
  }

  // 【補足】vault から判定結果を読み、最終結果オブジェクトを組み立てる。
  // ok はラウンド成功かつ guard が clean/skipped のときだけ true。
  // stage は失敗箇所: ラウンドは成功したが guard が dirty なら 'guard-compare'。
  const verdictPath = join(vaultDir, 'verdict.txt');
  const reportPath = join(vaultDir, 'report.md');
  const commentPath = join(vaultDir, 'comment.md');
  const verdict = existsSync(verdictPath)
    ? readFileSync(verdictPath, 'utf8').trim()
    : null;

  const ok =
    roundResult.ok === true &&
    (guardStatus === 'clean' || guardStatus === 'skipped');

  return {
    ok,
    stage: ok ? 'complete' : roundResult.ok ? 'guard-compare' : 'round',
    runId,
    backend: backendChoice.backend,
    executionClass,
    prTrust: snapshot.trustClassification?.prTrust ?? null,
    verdict,
    runRoot: realRunRoot,
    vaultDir,
    reportPath: existsSync(reportPath) ? reportPath : null,
    commentPath: existsSync(commentPath) ? commentPath : null,
    boundaryPath: roundResult.boundaryPath ?? null,
    executionRecordPath: roundResult.executionRecordPath ?? null,
    executionRecordSha256: roundResult.executionRecordSha256 ?? null,
    contextPath: activeContextPath,
    contextSha256: activeContextSha256,
    outputStatus: roundResult.outputStatus ?? null,
    teardownStatus: roundResult.teardownStatus ?? null,
    checkExitCode: roundResult.checkExitCode ?? null,
    sourceRootfsUnchanged: roundResult.sourceRootfsUnchanged ?? null,
    modelProxyStats: roundResult.modelProxyStats ?? null,
    depGatewayStats: roundResult.depGatewayStats ?? null,
    inputServerStats: roundResult.inputServerStats ?? null,
    guardStatus,
    guardOutput,
    errors,
    elapsedMs: Date.now() - startedAt,
  };
}

// 【補足】CLI のエントリーポイント。戻り値は終了コード:
//   0 = 成功（preflight なら ready）、1 = 失敗（未準備・ラウンド失敗・例外）、2 = 引数エラー。
// 結果は JSON で標準出力に書く（呼び出し元のスキルがそれを読む）。
async function main(argv) {
  const opts = parseLocalCliArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.error) {
    process.stderr.write(`verify-pr vm-local: ${opts.error}\n`);
    return 2;
  }
  if (opts.preflight) {
    try {
      const result = preflightLocalMicrovm({
        preferredBackend: opts.preferredBackend,
        firecrackerBin: opts.firecrackerBin,
        jailerBin: opts.jailerBin,
        vfkitBin: opts.vfkitBin,
        kernelPath: opts.kernelPath,
        rootfsPath: opts.rootfsPath,
        initramfsPath: opts.initramfsPath,
        manifestPath: opts.manifestPath,
        vmmUid: opts.vmmUid,
        vmmGid: opts.vmmGid,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ready ? 0 : 1;
    } catch (error) {
      process.stderr.write(`verify-pr vm-local preflight: ${error.message}\n`);
      return 1;
    }
  }

  try {
    const result = await runLocalMicrovmRound({
      pr: opts.pr,
      repo: opts.repo,
      prClone: opts.prClone,
      model: opts.model,
      upstreamUrl: opts.upstreamUrl,
      apiKeyFile: opts.apiKeyFile,
      outDir: opts.outDir,
      jailBaseDir: opts.jailBaseDir,
      skipPrepare: opts.skipPrepare,
      contextPath: opts.contextPath,
      contextSha256: opts.contextSha256,
      skipGuard: opts.skipGuard,
      previousReportPath: opts.previousReportPath,
      localOwner: opts.localOwner,
      sponsored: opts.sponsored,
      preferredBackend: opts.preferredBackend,
      kernelPath: opts.kernelPath,
      rootfsPath: opts.rootfsPath,
      initramfsPath: opts.initramfsPath,
      manifestPath: opts.manifestPath,
      firecrackerBin: opts.firecrackerBin,
      jailerBin: opts.jailerBin,
      vfkitBin: opts.vfkitBin,
      vmmUid: opts.vmmUid,
      vmmGid: opts.vmmGid,
      cpus: opts.cpus,
      memMib: opts.memMib,
      workloadTimeout: opts.workloadTimeout,
      maxRequests: opts.maxRequests,
      enableDepGateway: opts.enableDepGateway,
      depNpmMirror: opts.depNpmMirror,
      depAllowedHosts: opts.depAllowedHosts,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`verify-pr vm-local: ${error.message}\n`);
    return 1;
  }
}

// 【補足】直接実行されたときだけ main を動かす（テストから import されたときは動かない）。
// process.exit() ではなく process.exitCode を設定するのは、標準出力の書き込みが
// 終わる前にプロセスが強制終了されるのを避けるため。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`verify-pr vm-local: ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
