#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-to-guest read-only input channel and loopback model-proxy bridge for
 * NIC-less hardware-isolated `/verify-pr` microVMs (D2/D3/D4/D8):
 *
 *   1. `createRoundInputBundle()` — packages ONLY two explicit commit OIDs
 *      (`baseRefOid`, `headRefOid`) from a trusted host checkout into a
 *      standalone git bundle using a disposable read-only alternates repo,
 *      never mutating the host repo or exposing other branches/config/secrets.
 *   2. `buildInputManifest()` — builds the canonical `verify-pr-input-v1`
 *      manifest containing per-round entropy, bundle digest/size, and
 *      ephemeral model-proxy bearer coordinates (never the real upstream key),
 *      returning a deterministic `trustedInputDigest`.
 *   3. `startInputServer()` — serves `GET manifest\n` and `GET bundle\n` over
 *      a private per-round Unix domain socket (virtio-vsock port 53 by
 *      default), enforcing read budget, live `token.json` revocation, and
 *      dev/ino + libuv `uv_pipe_close()` replacement protection.
 *   4. `fetchRoundInputFromSocket()`, `materializeTwoOidWorktrees()`, and
 *      `startLoopbackToUdsBridge()` — pure Node client/bridge helpers for
 *      guest verification and unit/integration testing.
 *
 * 日本語
 * ネットワークインターフェース（NIC）を持たない、ハードウェア分離された `/verify-pr` 用
 * microVM 向けに、「ホスト → ゲストへの読み取り専用の入力チャネル」と
 * 「ループバック（127.0.0.1）→ モデルプロキシへのブリッジ」を提供する（設計 D2/D3/D4/D8）。
 *
 *   1. `createRoundInputBundle()` — 信頼できるホスト側チェックアウトから、明示的に指定した
 *      2 つのコミット OID（`baseRefOid`, `headRefOid`）だけを、使い捨ての読み取り専用
 *      alternates リポジトリ経由で単独の git bundle に詰める。ホストのリポジトリを変更せず、
 *      他のブランチ・設定・シークレットも漏らさない。
 *   2. `buildInputManifest()` — 正規形の `verify-pr-input-v1` マニフェストを組み立てる。
 *      中身はラウンドごとのエントロピー（乱数）、bundle のダイジェストとサイズ、
 *      一時的なモデルプロキシ用 bearer 認証情報（本物の上流 API キーは含めない）。
 *      決定的な（同じ入力なら同じ値になる）`trustedInputDigest` を返す。
 *   3. `startInputServer()` — ラウンドごとに作るプライベートな Unix ドメインソケット
 *      （既定では virtio-vsock のポート 53 に対応）で `GET manifest\n` と `GET bundle\n`
 *      を配信する。読み取り回数の上限、`token.json` による即時失効（revocation）、
 *      dev/ino 比較と libuv の `uv_pipe_close()` によるソケットすり替え対策を行う。
 *   4. `fetchRoundInputFromSocket()`、`materializeTwoOidWorktrees()`、
 *      `startLoopbackToUdsBridge()` — ゲスト側の検証や単体/結合テストで使う、
 *      純粋な Node 製のクライアント/ブリッジ補助関数。
 */

// 【補足】このファイルの役割:
// `/verify-pr`（PR を隔離 microVM 内で検証する仕組み）のうち、ホスト → ゲスト間の
// 「入力の受け渡し」を担う。ゲスト VM はネットワークを持たないため、PR のコード（git bundle）と
// メタデータ（マニフェスト）は vsock（ホストとゲストを結ぶ仮想ソケット）越しに Unix ソケットで渡す。
// 主な利用元: scripts/verify-pr-vm-runner.mjs / scripts/verify-pr-vm-local.mjs（ホスト側で
// bundle 作成・サーバー起動）、テストは scripts/tests/verify-pr-vm-channel.test.js。
// 関連: scripts/verify-pr-model-proxy.mjs（トークン失効判定）、
// scripts/verify-pr-vm-collector.mjs（ゲスト → ホストの結果回収側）。
// 【補足】安全設計の要点: ゲストは信頼しない前提。ゲストに渡すのは検証に必要な最小限の
// データだけで、本物の API キーや GitHub トークンは決して渡さない（FORBIDDEN_MANIFEST_KEYS 参照）。

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  constants as fsConstants,
  createWriteStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  read,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { TextDecoder } from 'node:util';
import { isTokenFileRevoked } from './verify-pr-model-proxy.mjs';
import { validateSocketPathLength } from './verify-pr-vm-collector.mjs';

// 【補足】以下は公開定数（他スクリプトやテストから import される）。
// - *_VSOCK_PORT: ゲストから見た vsock ポート番号。53=入力チャネル、54=モデルプロキシ、
//   55=依存パッケージ取得ゲートウェイ（scripts/verify-pr-vm-dep-gateway.mjs）。
// - DEFAULT_MAX_*: 悪意ある/巨大な PR によるメモリ・ディスク枯渇を防ぐための上限値。
// - DEFAULT_MAX_INPUT_READS: 1 ラウンド中に manifest/bundle を読める合計回数の上限。
export const INPUT_SCHEMA_VERSION = 'verify-pr-input-v1';
export const DEFAULT_INPUT_VSOCK_PORT = 53;
export const DEFAULT_MODEL_VSOCK_PORT = 54;
export const DEFAULT_DEP_VSOCK_PORT = 55;
export const DEFAULT_MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_MANIFEST_BYTES = 256 * 1024;
export const DEFAULT_MAX_INPUT_READS = 4;
export const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_COMMAND_BYTES = 128;
export const DEFAULT_TRANSFER_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_PR_BODY_CHARS = 48 * 1024;
export const DEFAULT_MAX_PREVIOUS_REPORT_CHARS = 48 * 1024;
export const DEFAULT_MAX_PR_COMMITS = 100;
// Above this payload budget, `git bundle create` writes straight to the output
// file instead of being captured in one spawnSync stdout Buffer.
// （訳）bundle の上限がこの値を超える場合、`git bundle create` の出力を spawnSync の stdout
// Buffer に一括で取り込まず、出力ファイルへ直接書き込む（メモリを大量に確保しないため）。
export const IN_MEMORY_BUNDLE_CAP_BYTES = 128 * 1024 * 1024;

// Child-process writer for the streaming branch: it caps the file at
// `maxBundleBytes + 1`, kills the generator once the cap is crossed, and
// forwards generator stderr. Exit code 42 means the budget was crossed; 43
// means the output write failed.
//
// 日本語
// ストリーミング経路で使う子プロセス用の書き込みスクリプト。出力ファイルを
// `maxBundleBytes + 1` バイトで打ち切り、上限を超えたら生成側（git）を kill し、
// git の stderr はそのまま転送する。終了コード 42 は「上限超過」、43 は「書き込み失敗」。
// 【補足】これは文字列のソースコードで、`node -e` で別プロセスとして実行される
// （createRoundInputBundle() 内の spawnSync 参照）。spawnSync は同期 API なので、
// ストリームを途中で打ち切る処理を親プロセス内で書けない。そのため子 Node プロセスに任せている。
// CommonJS の require を使っているのは `node -e` の既定が CommonJS だから。
const CAPPED_BUNDLE_WRITER_SOURCE = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [outPath, maxText, ...gitArgs] = process.argv.slice(1);
const max = Number(maxText);
const out = fs.openSync(outPath, 'w', 0o600);
const child = spawn('git', gitArgs, {
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bytes = 0;
let capped = false;
let writeError = null;
child.stdout.on('data', (chunk) => {
  if (capped || writeError) return;
  const room = max + 1 - bytes;
  if (room <= 0) {
    capped = true;
    child.kill('SIGKILL');
    return;
  }
  const take = chunk.length > room ? chunk.subarray(0, room) : chunk;
  try {
    fs.writeSync(out, take);
    bytes += take.length;
  } catch (error) {
    writeError = error;
    child.kill('SIGKILL');
    return;
  }
  if (bytes > max) {
    capped = true;
    child.kill('SIGKILL');
  }
});
child.stderr.on('data', (chunk) => process.stderr.write(chunk));
child.on('close', (code) => {
  try { fs.closeSync(out); } catch (error) {}
  if (writeError) {
    process.stderr.write('capped-writer: ' + writeError.message + '\\n');
    process.exit(43);
  }
  if (capped) process.exit(42);
  process.exit(code === 0 ? 0 : code === null ? 1 : code);
});
`;

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const DEP_ROUTE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const PR_CONTEXT_ALLOWED_KEYS = new Set([
  'number',
  'title',
  'body',
  'author',
  'commits',
  'previousReport',
]);
const PYTHON_ONLY_BLANKS = new Set([
  '\u001c',
  '\u001d',
  '\u001e',
  '\u001f',
  '\u0085',
]);

// Match Python's blank credentials as well as JavaScript trim() semantics.
// （訳）JavaScript の trim() だけでなく、Python 側の「空白とみなす文字」でも空と判定する。
// 【補足】ゲスト側（Python 製の scripts/verify-pr-vm-guest-runner.py）と判定をそろえるため。
// Python の str.strip() は \x1c〜\x1f や \x85 も空白扱いするが JS の trim() はしないので、
// その差分を PYTHON_ONLY_BLANKS で補っている。
function isBlankCredential(value) {
  for (const character of value) {
    if (character.trim() !== '' && !PYTHON_ONLY_BLANKS.has(character)) {
      return false;
    }
  }
  return true;
}

// 【補足】マニフェストに絶対に含めてはならないキー（本物の API キー・上流 URL・GitHub トークン）。
// ゲストは信頼できない PR コードを実行するので、これらが渡ると漏洩につながる。
const FORBIDDEN_MANIFEST_KEYS = new Set([
  'apiKey',
  'api_key',
  'upstreamBaseUrl',
  'upstreamUrl',
  'REVIEW_OPENAI_API_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
]);

// 【補足】git 実行時に必ず先頭へ付ける `-c` 設定群。フック・fsmonitor・認証ヘルパー・
// file:// プロトコル・LFS フィルタなど、リポジトリ側設定経由で任意コマンドが走る経路を無効化する。
// これがないと、細工された .git/config やフックでホスト上のコードが実行される恐れがある。
const HARDENED_GIT_PREFIX = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'credential.helper=',
  '-c',
  'core.excludesFile=',
  '-c',
  'protocol.file.allow=never',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.clean=',
];

// 【補足】正規表現が「文字列全体」に一致するかを確認する。`$` は末尾の改行の直前にも
// 一致し得るため、一致部分が value と完全に等しいことまで確かめている。
function matchesExactPattern(regex, value) {
  return typeof value === 'string' && regex.exec(value)?.[0] === value;
}

function assertHex40(label, value) {
  if (!matchesExactPattern(HEX40, value)) {
    throw new Error(`${label} must be a 40-char lowercase hex commit OID`);
  }
}

function assertPositiveSafeInt(label, value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

// 【補足】ファイルを 256KiB ずつ読みながら SHA-256 を計算する（巨大な bundle を
// 丸ごとメモリに載せないため）。ダイジェストと総バイト数を返す。
function sha256FileChunked(filePath) {
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(256 * 1024);
  let total = 0;
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      total += n;
    }
  } finally {
    closeSync(fd);
  }
  return { digest: hash.digest('hex'), bytes: total };
}

// 【補足】HARDENED_GIT_PREFIX 付きで git を同期実行し、stdout を返す。
// GIT_TERMINAL_PROMPT=0 で認証プロンプト待ちのハングを防ぎ、GIT_CONFIG_NOSYSTEM=1 で
// システム全体の gitconfig を読ませない。maxBuffer 超過（ENOBUFS）は bundle サイズ上限エラーとして
// 呼び出し元に分かる形で投げ直す。終了コードが 0 以外なら例外。
function runHardenedGit(
  args,
  {
    cwd = undefined,
    env = process.env,
    maxBuffer = 16 * 1024 * 1024,
    payloadLimit = maxBuffer,
    encoding = 'utf8',
  } = {},
) {
  const res = spawnSync('git', [...HARDENED_GIT_PREFIX, ...args], {
    cwd,
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    encoding,
    maxBuffer,
  });
  if (res.error) {
    if (res.error.code === 'ENOBUFS') {
      // Preserve the public bundle-budget error while keeping the cause.
      // （訳）公開仕様としての「bundle サイズ超過」エラー文言を保ちつつ、元の原因（cause）も残す。
      const error = new Error(
        `ENOBUFS: bundle size or diagnostic output exceeds allowed range (1..${payloadLimit})`,
      );
      error.cause = res.error;
      error.code = res.error.code;
      throw error;
    }
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `git ${args[0] ?? ''} failed (exit ${res.status}): ${String(res.stderr || res.stdout || '').trim()}`,
    );
  }
  return res.stdout;
}

/**
 * Packages ONLY `baseRefOid` and `headRefOid` from a trusted host checkout
 * into a standalone git bundle without mutating `repoDir` or leaking other
 * branches, stashes, tags, or `.git/config` credentials.
 *
 * 日本語
 * 信頼できるホスト側チェックアウトから `baseRefOid` と `headRefOid` だけを単独の git bundle に
 * まとめる。`repoDir` は一切変更せず、他のブランチ・stash・タグ・`.git/config` 内の認証情報も漏らさない。
 *
 * 【補足】処理の流れ:
 *   1. 引数検証（OID は 40 桁小文字 16 進、上限値は正の整数）。outPath がシンボリックリンクや
 *      ディレクトリなら拒否（リンク先の上書き攻撃を防ぐ）。
 *   2. 両 OID が実在するコミットか `git cat-file -t` で確認。
 *   3. 一時ディレクトリに空の bare リポジトリを作り、`objects/info/alternates` に元リポジトリの
 *      objects を登録（オブジェクトをコピーせず参照だけする）。`refs/verify/base`・`refs/verify/head`
 *      の 2 つの ref だけを書き込むので、bundle に入るのはこの 2 コミットから辿れる履歴のみ。
 *   4. `git bundle create -` で bundle を生成。上限が小さければメモリに取り込み、大きければ
 *      CAPPED_BUNDLE_WRITER_SOURCE の子プロセスでファイルへストリーム書き込み。
 *   5. SHA-256 とサイズを計算し、0 バイトや上限超過ならエラー。
 *   6. 一時ファイルを rename で本来のパスへ置く（アトミックに置換）。一時 bare リポジトリは必ず削除。
 * 戻り値: `{ bundlePath, bundleSha256, bundleBytes }`。buildInputManifest() に渡される想定。
 */
export function createRoundInputBundle({
  repoDir,
  baseRefOid,
  headRefOid,
  outPath,
  maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES,
  inMemoryBundleCapBytes = IN_MEMORY_BUNDLE_CAP_BYTES,
}) {
  if (typeof repoDir !== 'string' || repoDir.trim() === '') {
    throw new Error('repoDir must be a non-empty path');
  }
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('outPath must be a non-empty path');
  }
  assertHex40('baseRefOid', baseRefOid);
  assertHex40('headRefOid', headRefOid);
  assertPositiveSafeInt('maxBundleBytes', maxBundleBytes);
  if (
    !Number.isSafeInteger(inMemoryBundleCapBytes) ||
    inMemoryBundleCapBytes < 0
  ) {
    throw new Error(
      'inMemoryBundleCapBytes must be a non-negative safe integer',
    );
  }

  try {
    const existing = lstatSync(outPath);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw new Error(`refusing to overwrite non-regular outPath ${outPath}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const absRepo = resolve(repoDir);
  const commonDir = runHardenedGit(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: absRepo },
  ).trim();

  for (const [label, oid] of [
    ['baseRefOid', baseRefOid],
    ['headRefOid', headRefOid],
  ]) {
    const type = runHardenedGit(['cat-file', '-t', oid], {
      cwd: absRepo,
    }).trim();
    if (type !== 'commit') {
      throw new Error(`${label} (${oid}) is not a commit (got ${type})`);
    }
  }

  const absOut = resolve(outPath);
  let scratchBare = null;
  let tmpOut = null;

  try {
    scratchBare = mkdtempSync(join(tmpdir(), 'qc-round-bundle-'));
    mkdirSync(dirname(absOut), { recursive: true, mode: 0o700 });
    tmpOut = `${absOut}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    runHardenedGit(['init', '--bare', '--quiet', scratchBare]);
    writeFileSync(
      join(scratchBare, 'objects', 'info', 'alternates'),
      `${join(commonDir, 'objects')}\n`,
    );
    mkdirSync(join(scratchBare, 'refs', 'verify'), { recursive: true });
    writeFileSync(
      join(scratchBare, 'refs', 'verify', 'base'),
      `${baseRefOid}\n`,
    );
    writeFileSync(
      join(scratchBare, 'refs', 'verify', 'head'),
      `${headRefOid}\n`,
    );
    const bundleArgs = [
      '--git-dir',
      scratchBare,
      'bundle',
      'create',
      '-',
      'refs/verify/base',
      'refs/verify/head',
    ];
    if (maxBundleBytes <= inMemoryBundleCapBytes) {
      const bundleBytes = runHardenedGit(bundleArgs, {
        // Bound stderr within the total spawnSync cap without enlarging the
        // payload.
        // （訳）bundle 本体の上限は増やさずに、stderr 分（64KiB）だけ spawnSync 全体の上限に余裕を持たせる。
        maxBuffer: maxBundleBytes + 64 * 1024,
        payloadLimit: maxBundleBytes,
        encoding: null,
      });
      writeFileSync(tmpOut, bundleBytes, { mode: 0o600 });
    } else {
      // Stream through a capped child: the writer stops at maxBundleBytes + 1
      // and kills the generator, so transient disk use is bounded by the
      // budget instead of the produced bundle. Exit 42 lets the explicit size
      // check below raise the public budget error.
      // （訳）上限付きの子プロセス経由でストリーム書き込みする。書き込み側は maxBundleBytes + 1 で
      // 止めて生成側を kill するため、一時的なディスク使用量は実際の bundle サイズではなく上限値で抑えられる。
      // 終了コード 42 は、下の明示的なサイズチェックで公開仕様のサイズ超過エラーを出させるために使う。
      const res = spawnSync(
        process.execPath,
        [
          '-e',
          CAPPED_BUNDLE_WRITER_SOURCE,
          tmpOut,
          String(maxBundleBytes),
          ...HARDENED_GIT_PREFIX,
          ...bundleArgs,
        ],
        {
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_NOSYSTEM: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
          encoding: 'utf8',
          maxBuffer: 64 * 1024,
        },
      );
      if (res.error) {
        if (res.error.code === 'ENOBUFS') {
          const error = new Error(
            `ENOBUFS: bundle size or diagnostic output exceeds allowed range (1..${maxBundleBytes})`,
          );
          error.cause = res.error;
          error.code = res.error.code;
          throw error;
        }
        throw res.error;
      }
      if (res.status !== 0 && res.status !== 42) {
        throw new Error(
          `git bundle failed (exit ${res.status}): ${String(res.stderr || '').trim()}`,
        );
      }
    }
    chmodSync(tmpOut, 0o600);
    const { digest, bytes } = sha256FileChunked(tmpOut);
    if (bytes === 0 || bytes > maxBundleBytes) {
      // Noisy diagnostics may avoid a native ENOBUFS while the payload still
      // exceeds its own cap; preserve the public budget error in either case.
      // （訳）診断出力が多いとネイティブの ENOBUFS が起きずに本体だけ上限を超えることがある。
      // どちらの経路でも同じ公開仕様のサイズ超過エラーを返す。
      const cause = new Error(`bundle byte budget ${maxBundleBytes} exceeded`);
      cause.code = bytes > maxBundleBytes ? 'ENOBUFS' : 'EMPTY_BUNDLE';
      const error = new Error(
        `bundle size ${bytes} bytes exceeds allowed range (1..${maxBundleBytes})`,
        { cause },
      );
      error.code = cause.code;
      throw error;
    }
    renameSync(tmpOut, absOut);
    return {
      bundlePath: absOut,
      bundleSha256: digest,
      bundleBytes: bytes,
    };
  } catch (error) {
    if (tmpOut !== null) {
      try {
        unlinkSync(tmpOut);
      } catch {
        // Ignore cleanup error.
        // （訳）後始末の失敗は無視する（元のエラーを優先して投げるため）。
      }
    }
    throw error;
  } finally {
    if (scratchBare !== null) {
      rmSync(scratchBare, { recursive: true, force: true });
    }
  }
}

// 【補足】UTF-8 のバイト数で maxBytes 以内に切り詰め、末尾に `...[truncated]` を付ける。
// 文字列でなければ空文字を返す。PR 本文など長文をゲストへ渡す前のサイズ制限に使う。
function truncateWithMarker(text, maxBytes) {
  if (typeof text !== 'string') return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n...[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const keepBytes = Math.max(0, maxBytes - suffixBytes);
  // Slice on UTF-8 byte budget without splitting a surrogate pair or multi-byte char.
  // （訳）サロゲートペアやマルチバイト文字を途中で切らないよう、1 文字ずつ UTF-8 バイト数を数えて切る。
  // 【補足】`for...of` は文字列をコードポイント単位で回す（Java の codePoints() に近い）。
  // ch.length は UTF-16 単位の長さ（サロゲートペアなら 2）なので slice の位置計算に使える。
  let used = 0;
  let endIdx = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > keepBytes) break;
    used += chBytes;
    endIdx += ch.length;
  }
  return `${text.slice(0, endIdx)}${suffix}`;
}

/**
 * Extracts only guest-safe PR metadata fields from a host context snapshot,
 * stripping host-only fields (such as `trustClassification`,
 * `executionApproval`, and host paths) and bounding large prose payloads.
 *
 * 日本語
 * ホスト側の PR コンテキスト（スナップショット）から、ゲストに渡して安全なメタデータだけを抜き出す。
 * ホスト専用の項目（`trustClassification`、`executionApproval`、ホスト上のパスなど）は除き、
 * 長文（本文・前回レポート）はサイズ上限で切り詰める。
 * 【補足】許可するのは PR_CONTEXT_ALLOWED_KEYS の項目（number/title/body/author/commits/
 * previousReport）のみの「許可リスト方式」。未知のフィールドは自動的に落ちる。
 */
export function sanitizePrContextForGuest(
  snapshot,
  {
    previousReport = null,
    maxBodyChars = DEFAULT_MAX_PR_BODY_CHARS,
    maxPreviousReportChars = DEFAULT_MAX_PREVIOUS_REPORT_CHARS,
    maxCommits = DEFAULT_MAX_PR_COMMITS,
  } = {},
) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('context snapshot must be an object');
  }
  assertPositiveSafeInt('maxBodyChars', maxBodyChars);
  assertPositiveSafeInt('maxPreviousReportChars', maxPreviousReportChars);
  assertPositiveSafeInt('maxCommits', maxCommits);

  const out = {};
  const rawNumber = snapshot.number ?? snapshot.pr;
  if (Number.isSafeInteger(rawNumber) && rawNumber > 0) {
    out.number = rawNumber;
  }
  if (typeof snapshot.title === 'string') {
    out.title = truncateWithMarker(snapshot.title, 2048);
  }
  if (typeof snapshot.body === 'string') {
    out.body = truncateWithMarker(snapshot.body, maxBodyChars);
  }
  if (typeof snapshot.author === 'string') {
    out.author = snapshot.author.slice(0, 256);
  } else if (
    snapshot.author &&
    typeof snapshot.author === 'object' &&
    !Array.isArray(snapshot.author) &&
    typeof snapshot.author.login === 'string'
  ) {
    out.author = { login: snapshot.author.login.slice(0, 256) };
  }
  if (Array.isArray(snapshot.commits)) {
    const commits = [];
    for (const item of snapshot.commits.slice(0, maxCommits)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const oid =
        typeof item.oid === 'string'
          ? item.oid.slice(0, 64)
          : typeof item.sha === 'string'
            ? item.sha.slice(0, 64)
            : '';
      const rawHeadline =
        typeof item.messageHeadline === 'string'
          ? item.messageHeadline
          : typeof item.message === 'string'
            ? item.message.split(/\r?\n/, 1)[0]
            : '';
      if (oid || rawHeadline) {
        commits.push({
          oid,
          messageHeadline: rawHeadline.slice(0, 512),
        });
      }
    }
    out.commits = commits;
  }
  const rawPrev =
    typeof previousReport === 'string'
      ? previousReport
      : typeof snapshot.previousReport === 'string'
        ? snapshot.previousReport
        : null;
  if (rawPrev !== null) {
    out.previousReport = truncateWithMarker(rawPrev, maxPreviousReportChars);
  }
  return out;
}

// 【補足】buildInputManifest() に渡された prContext を厳密に検証し、正規化したコピーを返す。
// sanitizePrContextForGuest() が「切り詰めて抜き出す」寛容な処理なのに対し、こちらは
// 許可外のキーや型違いがあれば onInvalid(フィールド名) を呼んで拒否する厳格な処理。
// 秘密情報キー（FORBIDDEN_MANIFEST_KEYS）は onInvalid とは別に必ず例外にする。
// 【補足】onInvalid は呼び出し側から渡されるコールバックで、例外を投げる想定
// （戻ってくると後続の処理が続いてしまうため）。
function validatePrContextObject(prContext, onInvalid) {
  if (!prContext || typeof prContext !== 'object' || Array.isArray(prContext)) {
    onInvalid('prContext');
  }
  const normalized = {};
  for (const key of Object.keys(prContext)) {
    if (FORBIDDEN_MANIFEST_KEYS.has(key)) {
      throw new Error(
        `refusing to embed forbidden secret field ${JSON.stringify(key)} in guest manifest`,
      );
    }
    if (!PR_CONTEXT_ALLOWED_KEYS.has(key)) {
      onInvalid(`prContext.${key}`);
    }
  }
  if (prContext.number !== undefined) {
    if (!Number.isSafeInteger(prContext.number) || prContext.number <= 0) {
      onInvalid('prContext.number');
    }
    normalized.number = prContext.number;
  }
  if (prContext.title !== undefined) {
    if (typeof prContext.title !== 'string') onInvalid('prContext.title');
    normalized.title = prContext.title;
  }
  if (prContext.body !== undefined) {
    if (typeof prContext.body !== 'string') onInvalid('prContext.body');
    normalized.body = prContext.body;
  }
  if (prContext.author !== undefined) {
    if (typeof prContext.author === 'string') {
      normalized.author = prContext.author;
    } else if (
      prContext.author &&
      typeof prContext.author === 'object' &&
      !Array.isArray(prContext.author) &&
      Object.keys(prContext.author).every((k) => k === 'login') &&
      typeof prContext.author.login === 'string'
    ) {
      normalized.author = { login: prContext.author.login };
    } else {
      onInvalid('prContext.author');
    }
  }
  if (prContext.commits !== undefined) {
    if (
      !Array.isArray(prContext.commits) ||
      prContext.commits.length > DEFAULT_MAX_PR_COMMITS
    ) {
      onInvalid('prContext.commits');
    }
    normalized.commits = prContext.commits.map((entry) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        Object.keys(entry).some(
          (k) => k !== 'oid' && k !== 'messageHeadline',
        ) ||
        typeof entry.oid !== 'string' ||
        typeof entry.messageHeadline !== 'string'
      ) {
        onInvalid('prContext.commits');
      }
      return { oid: entry.oid, messageHeadline: entry.messageHeadline };
    });
  }
  if (prContext.previousReport !== undefined) {
    if (typeof prContext.previousReport !== 'string') {
      onInvalid('prContext.previousReport');
    }
    normalized.previousReport = prContext.previousReport;
  }
  return normalized;
}

// 【補足】依存パッケージ取得ゲートウェイ（scripts/verify-pr-vm-dep-gateway.mjs、vsock 55）への
// 接続情報 `{ port, token, nonce, routes }` を検証する。routes はゲストが使ってよい
// レジストリ経路名（例: npm）の一覧で、1〜16 個・小文字英数とハイフンのみ。
// port の上限 0xfffffffe は vsock ポート番号（32 ビット、0xffffffff は予約）に合わせたもの【推測】。
function validateDepGatewayObject(depGateway, onInvalid) {
  if (
    !depGateway ||
    typeof depGateway !== 'object' ||
    Array.isArray(depGateway)
  ) {
    onInvalid('depGateway');
  }
  for (const key of Object.keys(depGateway)) {
    if (FORBIDDEN_MANIFEST_KEYS.has(key)) {
      throw new Error(
        `refusing to embed forbidden secret field ${JSON.stringify(key)} in guest manifest`,
      );
    }
    if (!['port', 'token', 'nonce', 'routes'].includes(key)) {
      onInvalid(`depGateway.${key}`);
    }
  }
  assertPositiveSafeInt('depGateway.port', depGateway.port);
  if (depGateway.port > 0xfffffffe) onInvalid('depGateway.port');
  for (const key of ['token', 'nonce']) {
    if (
      typeof depGateway[key] !== 'string' ||
      isBlankCredential(depGateway[key])
    ) {
      onInvalid(`depGateway.${key}`);
    }
  }
  if (
    !Array.isArray(depGateway.routes) ||
    depGateway.routes.length === 0 ||
    depGateway.routes.length > 16
  ) {
    onInvalid('depGateway.routes');
  }
  const routes = [];
  for (const r of depGateway.routes) {
    if (!matchesExactPattern(DEP_ROUTE_RE, r)) {
      onInvalid('depGateway.routes');
    }
    routes.push(r);
  }
  return {
    port: depGateway.port,
    token: depGateway.token,
    nonce: depGateway.nonce,
    routes,
  };
}

/**
 * Builds the canonical read-only input manifest delivered to the guest over
 * vsock port 53. Rejects any accidental upstream secret fields.
 *
 * 日本語
 * vsock ポート 53 経由でゲストへ渡す、正規形の読み取り専用入力マニフェストを組み立てる。
 * 上流の秘密情報フィールドが誤って含まれていたら拒否する。
 *
 * 【補足】
 * - entropyHex: ラウンドごとの 32 バイト乱数。省略時はここで生成。毎回異なる値を入れることで、
 *   ゲスト側の結果を「このラウンドの入力」に結び付け、使い回し（リプレイ）を見分けられるようにする。
 * - modelProxy: ゲストが LLM を呼ぶためのローカルプロキシの接続情報。token/nonce はラウンド限りの
 *   使い捨て値で、本物の上流 API キーではない（キーはホスト側のプロキシだけが持つ）。
 * - 戻り値の trustedInputDigest は manifestBytes（整形済み JSON + 改行）の SHA-256。
 *   ホストは後で結果回収時（scripts/verify-pr-vm-collector.mjs）にこの値で入力の同一性を照合する。
 * - `...(cond ? { key } : {})` はスプレッド構文で「条件を満たすときだけプロパティを追加する」書き方。
 */
export function buildInputManifest({
  runId,
  repo = '',
  prNumber = null,
  baseRefOid,
  headRefOid,
  bundleSha256,
  bundleBytes,
  modelProxy = null,
  depGateway = null,
  entropyHex = null,
  prContext = null,
}) {
  if (!matchesExactPattern(/^[A-Za-z0-9._-]{1,32}$/, runId)) {
    throw new Error('runId must match /^[A-Za-z0-9._-]{1,32}$/');
  }
  assertHex40('baseRefOid', baseRefOid);
  assertHex40('headRefOid', headRefOid);
  if (!matchesExactPattern(HEX64, bundleSha256)) {
    throw new Error('bundleSha256 must be a 64-char lowercase hex SHA-256');
  }
  assertPositiveSafeInt('bundleBytes', bundleBytes);

  const entropy = entropyHex ?? randomBytes(32).toString('hex');
  if (!matchesExactPattern(HEX64, entropy)) {
    throw new Error('entropyHex must be a 64-char lowercase hex string');
  }

  let safeModelProxy = null;
  if (modelProxy !== null) {
    if (typeof modelProxy !== 'object' || Array.isArray(modelProxy)) {
      throw new Error('modelProxy must be an object or null');
    }
    for (const key of Object.keys(modelProxy)) {
      if (FORBIDDEN_MANIFEST_KEYS.has(key)) {
        throw new Error(
          `refusing to embed forbidden secret field ${JSON.stringify(key)} in guest manifest`,
        );
      }
    }
    assertPositiveSafeInt('modelProxy.port', modelProxy.port);
    if (
      typeof modelProxy.token !== 'string' ||
      isBlankCredential(modelProxy.token)
    ) {
      throw new Error('modelProxy.token must be a non-empty string');
    }
    if (
      typeof modelProxy.nonce !== 'string' ||
      isBlankCredential(modelProxy.nonce)
    ) {
      throw new Error('modelProxy.nonce must be a non-empty string');
    }
    const basePath =
      typeof modelProxy.basePath === 'string' ? modelProxy.basePath : '';
    safeModelProxy = {
      port: modelProxy.port,
      basePath,
      token: modelProxy.token,
      nonce: modelProxy.nonce,
    };
    if (modelProxy.model !== undefined && modelProxy.model !== null) {
      if (!matchesExactPattern(MODEL_ID_RE, modelProxy.model)) {
        throw new Error(
          'modelProxy.model must be a single-line model identifier',
        );
      }
      safeModelProxy.model = modelProxy.model;
    }
  }

  let safeDepGateway = null;
  if (depGateway !== null && depGateway !== undefined) {
    safeDepGateway = validateDepGatewayObject(depGateway, (field) => {
      throw new Error(`invalid ${field}`);
    });
  }

  let safePrContext = null;
  if (prContext !== null && prContext !== undefined) {
    safePrContext = validatePrContextObject(prContext, (field) => {
      throw new Error(`invalid ${field}`);
    });
  }

  const manifest = {
    schemaVersion: INPUT_SCHEMA_VERSION,
    runId,
    repo: typeof repo === 'string' ? repo : '',
    prNumber: Number.isSafeInteger(prNumber) && prNumber > 0 ? prNumber : null,
    baseRefOid,
    headRefOid,
    bundleSha256,
    bundleBytes,
    entropyHex: entropy,
    modelProxy: safeModelProxy,
    ...(safeDepGateway !== null ? { depGateway: safeDepGateway } : {}),
    ...(safePrContext !== null ? { prContext: safePrContext } : {}),
  };
  const manifestBytes = Buffer.from(
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  if (manifestBytes.length > DEFAULT_MAX_MANIFEST_BYTES) {
    throw new Error(
      `manifest exceeds max size ${DEFAULT_MAX_MANIFEST_BYTES} bytes`,
    );
  }
  const trustedInputDigest = createHash('sha256')
    .update(manifestBytes)
    .digest('hex');

  return { manifest, manifestBytes, trustedInputDigest };
}

// 【補足】自分が作ったソケットファイルだけを削除する。lstat の dev/ino（デバイス番号と
// inode 番号）が listen 時に記録した値と一致する場合のみ unlink し、別物にすり替わっていたら
// 削除せず identityChanged=true を返す（他人が置いたファイルを誤って消さないため）。
// 例外は投げず `{ ok, identityChanged, error }` の結果オブジェクトで返す。
function removeOwnedInputSocket(socketPath, identity) {
  let st;
  try {
    st = lstatSync(socketPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { ok: true, identityChanged: false, error: null };
    }
    return {
      ok: false,
      identityChanged: false,
      error: `input-socket-stat-failed:${error.code}`,
    };
  }
  if (!st.isSocket() || st.dev !== identity.dev || st.ino !== identity.ino) {
    return {
      ok: false,
      identityChanged: true,
      error: 'input-socket-identity-changed',
    };
  }
  try {
    unlinkSync(socketPath);
    return { ok: true, identityChanged: false, error: null };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { ok: true, identityChanged: false, error: null };
    }
    return {
      ok: false,
      identityChanged: false,
      error: `input-socket-remove-failed:${error.code}`,
    };
  }
}

/**
 * Starts the host-side read-only input server on a private Unix domain socket
 * (Firecracker `v.sock_53` or vfkit `in.sock`).
 *
 * Wire protocol (one request per connection, strictly read-only):
 *   Client -> `GET manifest\n`  |  `GET bundle\n`
 *   Host   -> `OK <byteLength>\n<rawBytes>`  |  `ERR <reason>\n`
 *
 * 日本語
 * プライベートな Unix ドメインソケット（Firecracker なら `v.sock_53`、vfkit なら `in.sock`）上で、
 * ホスト側の読み取り専用入力サーバーを起動する。
 *
 * 通信プロトコル（1 接続につき 1 リクエスト、完全に読み取り専用）:
 *   クライアント -> `GET manifest\n` または `GET bundle\n`
 *   ホスト       -> `OK <バイト長>\n<生データ>` または `ERR <理由>\n`
 *
 * 【補足】主な防御:
 *   - maxReads: 成功した配信の合計回数の上限（超えたら ERR）。
 *   - tokenFile: model proxy の token.json が失効済みなら配信を拒否（ラウンド終了後の読み出しを防ぐ）。
 *   - commandTimeoutMs / maxCommandBytes: コマンド行を送らない・長すぎる接続を切る。
 *   - maxConcurrent: 同時処理数の上限。
 *   - bundle は起動時に 1 度だけ open して fd を保持し、配信は常にその fd から読む
 *     （パスのすり替えに影響されない）。
 *   - vmmUid/vmmGid: ソケットの所有者を VMM（Firecracker 等）の実行ユーザーにして、そのユーザーだけが接続できるようにする。
 * 戻り値はサーバー操作用オブジェクト（後半の return 参照）。呼び出し元は
 * scripts/verify-pr-vm-runner.mjs など。
 */
export function startInputServer({
  socketPath,
  manifest,
  manifestBytes = null,
  bundlePath,
  tokenFile = null,
  vmmUid = null,
  vmmGid = null,
  maxReads = DEFAULT_MAX_INPUT_READS,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  transferIdleTimeoutMs = DEFAULT_TRANSFER_IDLE_TIMEOUT_MS,
  maxCommandBytes = DEFAULT_MAX_COMMAND_BYTES,
  maxConcurrent = 4,
}) {
  assertPositiveSafeInt('maxReads', maxReads);
  assertPositiveSafeInt('commandTimeoutMs', commandTimeoutMs);
  assertPositiveSafeInt('transferIdleTimeoutMs', transferIdleTimeoutMs);
  assertPositiveSafeInt('maxCommandBytes', maxCommandBytes);
  assertPositiveSafeInt('maxConcurrent', maxConcurrent);
  if (
    tokenFile !== null &&
    (typeof tokenFile !== 'string' || tokenFile.trim() === '')
  ) {
    throw new Error('tokenFile must be a non-empty path when provided');
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    manifest.schemaVersion !== INPUT_SCHEMA_VERSION
  ) {
    throw new Error(
      `manifest must carry schemaVersion=${INPUT_SCHEMA_VERSION}`,
    );
  }
  if (typeof bundlePath !== 'string' || bundlePath.trim() === '') {
    throw new Error('bundlePath must be a non-empty path');
  }
  const lenCheck = validateSocketPathLength(socketPath);
  if (!lenCheck.ok) {
    throw new Error(`input-server: ${lenCheck.reason}`);
  }
  try {
    lstatSync(socketPath);
    throw new Error(
      `input-server: refusing existing socket path ${socketPath}`,
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // Open the validated bundle once with O_NOFOLLOW | O_NONBLOCK and hold the
  // read-only fd for the lifetime of the server. Keeping the inode pinned in
  // the kernel prevents the filesystem from reusing its inode number after an
  // unlink+recreate replacement (fstatSync(bundleFd).nlink drops to 0).
  //
  // 日本語
  // 検証済みの bundle を O_NOFOLLOW | O_NONBLOCK で 1 度だけ open し、その読み取り専用 fd を
  // サーバーの存続期間中ずっと保持する。inode がカーネル内で確保されたままになるため、
  // 削除→再作成によるすり替えが起きても同じ inode 番号が再利用されない
  // （すり替えられた場合は fstatSync(bundleFd).nlink が 0 になるので検出できる）。
  // 【補足】O_NOFOLLOW はシンボリックリンクを辿らない指定。nlink !== 1（ハードリンクが他にもある）
  // ファイルも拒否し、別名経由で内容を書き換えられる余地をなくしている。
  const preStat = lstatSync(bundlePath);
  if (
    preStat.isSymbolicLink() ||
    !preStat.isFile() ||
    preStat.nlink !== 1 ||
    preStat.size !== manifest.bundleBytes
  ) {
    throw new Error(
      'bundlePath must be a single-link regular file matching manifest.bundleBytes',
    );
  }
  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let bundleFd = openSync(bundlePath, openFlags);
  let activeReads = 0;
  let closeFdPending = false;
  // 【補足】bundle fd を閉じる。非同期 read が実行中（activeReads > 0）なら即座には閉じず、
  // closeFdPending を立てて最後の read 完了時に閉じる（読み取り中の fd を閉じると
  // 別ファイルが同じ fd 番号を再利用し、誤ったデータを読む恐れがあるため）。
  const closeBundleFd = () => {
    if (bundleFd === null) return;
    if (activeReads > 0) {
      closeFdPending = true;
      return;
    }
    const fd = bundleFd;
    bundleFd = null;
    closeFdPending = false;
    try {
      closeSync(fd);
    } catch {
      // Already closed.
      // （訳）すでに閉じられている。
    }
  };
  let bundleIdentity;
  try {
    const fStat = fstatSync(bundleFd);
    if (
      !fStat.isFile() ||
      fStat.nlink !== 1 ||
      fStat.size !== manifest.bundleBytes
    ) {
      throw new Error(
        'bundlePath must be a single-link regular file matching manifest.bundleBytes',
      );
    }
    bundleIdentity = { dev: fStat.dev, ino: fStat.ino };
  } catch (error) {
    closeBundleFd();
    throw error;
  }

  const encodedManifest =
    manifestBytes instanceof Buffer
      ? manifestBytes
      : Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // 【補足】配信/拒否の件数統計。テストや実行ログでどの理由で拒否されたかを確認するのに使う。
  // openSockets は全接続（close 時に一括破棄するため）、inFlightSockets は処理中の接続
  // （maxConcurrent の判定用）。
  const stats = {
    servedManifest: 0,
    servedBundle: 0,
    rejectedRevoked: 0,
    rejectedBudget: 0,
    rejectedInvalid: 0,
    rejectedBusy: 0,
  };
  const openSockets = new Set();
  const inFlightSockets = new Set();
  let socketIdentity = null;
  let closed = false;

  // Drain unread client bytes so close() never turns into an RST, and force a
  // full close shortly after the write side flushes: Apple VZ / vfkit vsock
  // bridges do not forward a one-way SHUT_WR half-close as guest EOF.
  //
  // 日本語
  // クライアントから届いた未読バイトを読み捨てて、close() が RST（強制切断）にならないようにする。
  // さらに書き込み側のフラッシュ完了（finish）から少し後（150ms）に完全に close する。
  // Apple Virtualization（VZ）/ vfkit の vsock ブリッジは、片方向の半クローズ（SHUT_WR）を
  // ゲスト側の EOF として伝えないため、完全に閉じないとゲストが応答の終わりを検知できない。
  const scheduleCloseAfterFinish = (socket) => {
    socket.resume();
    let guard = null;
    const armDestroy = () => {
      if (socket.destroyed) return;
      guard = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 150);
      guard.unref?.();
    };
    socket.once('close', () => {
      socket.off('finish', armDestroy);
      if (guard) clearTimeout(guard);
    });
    if (socket.writableFinished) {
      armDestroy();
    } else {
      socket.once('finish', armDestroy);
    }
  };

  // Bounds a peer that stops draining: the command timer is cleared before the
  // response starts, and the forced close above is gated on `finish`, which a
  // backpressured stream never reaches. Node resets this idle timer on I/O, so
  // a slow-but-progressing transfer is not cut.
  //
  // 日本語
  // 受信側が読み取りを止めた相手への対策。コマンド用タイマーは応答開始前に解除され、
  // 上の強制 close は `finish` を待つが、バックプレッシャーで詰まったストリームは finish に
  // 到達しない。そこでアイドルタイムアウトを設定する。Node は I/O のたびにこのタイマーを
  // リセットするので、遅くても進んでいる転送は切られない。
  const armTransferIdleTimeout = (socket) => {
    socket.setTimeout(transferIdleTimeoutMs, () => {
      socket.setTimeout(0);
      if (!socket.destroyed) socket.destroy();
    });
  };

  // Flush the rejection message cleanly before closing so the kernel does not
  // turn unread client bytes into an immediate RST/EPIPE. Release the
  // concurrency slot immediately so a half-closed socket cannot falsely reject
  // the next sequential request under maxConcurrent=1.
  //
  // 日本語
  // 拒否メッセージをきちんと送り切ってから閉じ、未読のクライアントデータが原因で
  // カーネルが即座に RST/EPIPE を返さないようにする。同時実行枠はすぐに解放するので、
  // 半クローズ状態のソケットが残っていても、maxConcurrent=1 のとき次の順次リクエストを
  // 誤って「混雑（busy）」で拒否しない。
  const endAndClose = (socket, message) => {
    inFlightSockets.delete(socket);
    socket.end(message);
    scheduleCloseAfterFinish(socket);
  };

  // 【補足】保持している bundle fd から、位置指定 read（pread 相当）で 64KiB ずつ読む
  // Readable ストリームを作る。fs.createReadStream(path) を使わないのは、パスを開き直すと
  // すり替え後のファイルを読んでしまうため。Readable の read() はストリームが
  // 「次のデータが欲しい」ときに呼ばれ、push(null) で終端を通知する（Java の InputStream と違い pull + push 型）。
  const createPinnedBundleStream = (fd, totalBytes) => {
    let offset = 0;
    const chunkBytes = 64 * 1024;
    return new Readable({
      read() {
        if (offset >= totalBytes) {
          this.push(null);
          return;
        }
        if (closeFdPending || bundleFd === null) {
          this.destroy(new Error('input server closed while streaming bundle'));
          return;
        }
        const toRead = Math.min(chunkBytes, totalBytes - offset);
        const buf = Buffer.allocUnsafe(toRead);
        activeReads += 1;
        read(fd, buf, 0, toRead, offset, (err, bytesRead) => {
          activeReads -= 1;
          if (closeFdPending && activeReads === 0) {
            closeBundleFd();
          }
          if (err) {
            this.destroy(err);
            return;
          }
          if (bytesRead <= 0) {
            this.destroy(new Error('bundle shrank while streaming'));
            return;
          }
          offset += bytesRead;
          this.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
        });
      },
    });
  };

  // 【補足】接続ごとの処理。流れ:
  //   1. 閉鎖中または同時実行数が上限なら `ERR busy`。
  //   2. commandTimeoutMs 以内に改行で終わるコマンド行が届かなければ `ERR timeout`。
  //   3. コマンド行を受け取ったら、トークン失効 → 読み取り回数上限の順にチェック。
  //   4. `GET manifest` ならメモリ上のマニフェストを、`GET bundle` なら fd と現在のパスの
  //      両方が起動時と同じファイルか（dev/ino/サイズ/nlink）を再確認してから送る。
  // allowHalfOpen: true は、クライアントが送信側を閉じても（EOF）こちらからの応答は送れるようにする設定。
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    openSockets.add(socket);
    socket.once('error', () => {
      inFlightSockets.delete(socket);
      openSockets.delete(socket);
      socket.destroy();
    });
    if (closed || inFlightSockets.size >= maxConcurrent) {
      stats.rejectedBusy += 1;
      socket.once('close', () => openSockets.delete(socket));
      endAndClose(socket, 'ERR busy\n');
      return;
    }
    inFlightSockets.add(socket);
    let handled = false;
    let buf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (!handled) {
        handled = true;
        stats.rejectedInvalid += 1;
        endAndClose(socket, 'ERR timeout\n');
      }
    }, commandTimeoutMs);
    timer.unref?.();

    const finish = () => {
      clearTimeout(timer);
      socket.setTimeout(0);
      inFlightSockets.delete(socket);
      openSockets.delete(socket);
    };
    socket.once('close', finish);

    const reject = (code, statKey) => {
      handled = true;
      clearTimeout(timer);
      stats[statKey] += 1;
      endAndClose(socket, `ERR ${code}\n`);
    };

    socket.once('end', () => {
      if (!handled) {
        reject('unexpected-eof', 'rejectedInvalid');
      }
    });

    socket.on('data', (chunk) => {
      if (handled) return;
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        if (buf.length > maxCommandBytes) {
          reject('command-too-long', 'rejectedInvalid');
        }
        return;
      }
      if (nl > maxCommandBytes) {
        reject('command-too-long', 'rejectedInvalid');
        return;
      }
      handled = true;
      clearTimeout(timer);
      const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');

      // 【補足】トークン失効チェックは接続ごとに毎回行う（ライブ失効）。ラウンド終了時に
      // ホストが token.json を失効させると、その後の読み出しは即座に拒否される。
      if (tokenFile !== null && isTokenFileRevoked(tokenFile)) {
        stats.rejectedRevoked += 1;
        endAndClose(socket, 'ERR token-revoked\n');
        return;
      }
      const totalServed = stats.servedManifest + stats.servedBundle;
      if (totalServed >= maxReads) {
        stats.rejectedBudget += 1;
        endAndClose(socket, 'ERR read-budget-exceeded\n');
        return;
      }

      if (line === 'GET manifest') {
        stats.servedManifest += 1;
        armTransferIdleTimeout(socket);
        socket.write(`OK ${encodedManifest.length}\n`);
        socket.end(encodedManifest, () => {
          inFlightSockets.delete(socket);
        });
        scheduleCloseAfterFinish(socket);
        return;
      }

      if (line === 'GET bundle') {
        if (bundleFd === null) {
          stats.rejectedInvalid += 1;
          endAndClose(socket, 'ERR bundle-unavailable\n');
          return;
        }
        let fdStat;
        let pathStat;
        try {
          fdStat = fstatSync(bundleFd);
          pathStat = lstatSync(bundlePath);
        } catch {
          stats.rejectedInvalid += 1;
          endAndClose(socket, 'ERR bundle-invalid\n');
          return;
        }
        if (
          !fdStat.isFile() ||
          fdStat.nlink !== 1 ||
          fdStat.size !== manifest.bundleBytes ||
          pathStat.isSymbolicLink() ||
          !pathStat.isFile() ||
          pathStat.nlink !== 1 ||
          pathStat.dev !== bundleIdentity.dev ||
          pathStat.ino !== bundleIdentity.ino ||
          pathStat.size !== manifest.bundleBytes
        ) {
          stats.rejectedInvalid += 1;
          endAndClose(socket, 'ERR bundle-invalid\n');
          return;
        }
        stats.servedBundle += 1;
        armTransferIdleTimeout(socket);
        socket.write(`OK ${fdStat.size}\n`);
        const rs = createPinnedBundleStream(bundleFd, fdStat.size);
        rs.on('end', () => {
          inFlightSockets.delete(socket);
        });
        rs.on('error', () => {
          inFlightSockets.delete(socket);
          socket.destroy();
        });
        socket.on('close', () => {
          rs.destroy();
        });
        scheduleCloseAfterFinish(socket);
        rs.pipe(socket);
        return;
      }

      stats.rejectedInvalid += 1;
      endAndClose(socket, 'ERR unknown-command\n');
    });
  });

  // 【補足】listen 完了で resolve する Promise。呼び出し元は `await server.ready` で待つ。
  // listen 直後にソケットファイルの dev/ino を記録し（後の安全な削除用）、権限を 0600 にして、
  // 指定があれば所有者を VMM ユーザーへ変更する。失敗時は自分のソケットだけを片付けて reject。
  const ready = new Promise((resolveReady, rejectReady) => {
    server.once('error', (err) => {
      closeBundleFd();
      rejectReady(err);
    });
    server.listen(socketPath, () => {
      try {
        const st = lstatSync(socketPath);
        socketIdentity = { dev: st.dev, ino: st.ino };
        chmodSync(socketPath, 0o600);
        if (Number.isInteger(vmmUid) && Number.isInteger(vmmGid)) {
          chownSync(socketPath, vmmUid, vmmGid);
        }
        resolveReady({ socketPath });
      } catch (error) {
        closeBundleFd();
        const cleanup = socketIdentity
          ? removeOwnedInputSocket(socketPath, socketIdentity)
          : { identityChanged: false };
        if (cleanup.identityChanged) {
          server.unref();
        } else {
          server.close();
        }
        rejectReady(error);
      }
    });
  });

  // 【補足】サーバーを停止する。全接続を破棄し、自分のソケットファイルを安全に削除し、
  // bundle fd を閉じる。複数回呼んでも安全（2 回目以降は何もしない）。
  async function close() {
    if (closed) {
      return { ok: true, identityChanged: false, error: null };
    }
    closed = true;
    for (const s of openSockets) {
      s.destroy();
    }
    openSockets.clear();
    inFlightSockets.clear();
    const cleanup = socketIdentity
      ? removeOwnedInputSocket(socketPath, socketIdentity)
      : { ok: true, identityChanged: false, error: null };
    if (server.listening) {
      if (cleanup.identityChanged) {
        // Avoid libuv uv_pipe_close() blind-unlinking the replacement entry.
        // （訳）libuv の uv_pipe_close() が、すり替えられた別のファイルを確認なしに unlink しないようにする。
        // 【補足】Node の server.close() は内部でソケットパスを unlink する。パスが別物に
        // 置き換わっている場合は close せず unref（イベントループの終了を妨げないようにするだけ）に留める。
        server.unref();
      } else {
        await new Promise((done) => {
          server.close(() => done());
        });
      }
    }
    closeBundleFd();
    return cleanup;
  }

  return {
    socketPath,
    ready,
    close,
    getStats: () => ({ ...stats }),
  };
}

// 【補足】入力サーバーへ接続して 1 コマンドを送り、`OK <長さ>\n<本体>` 形式の応答を受け取る
// クライアント側の関数。ゲスト側の取得処理やテストから使われる。
// - outFilePath を指定すると本体をファイルへストリーム書き込み（巨大な bundle 用）、
//   指定しなければメモリ上の Buffer として返す（マニフェスト用）。
// - 受信しながら SHA-256 を計算し、宣言長を超えたり足りなかったりしたら失敗にする。
// - ws.write() が false（書き込みバッファ満杯）を返したら client.pause() し、'drain' で再開する
//   （バックプレッシャー制御）。
// - settled フラグで resolve/reject が 1 回だけ呼ばれることを保証する。
function fetchOneFramedItem(
  socketPath,
  command,
  maxBytes,
  outFilePath = null,
  timeoutMs = 30_000,
) {
  return new Promise((resolveFetch, rejectFetch) => {
    const client = net.createConnection(socketPath);
    client.setTimeout(timeoutMs, () => {
      fail(new Error(`input-client: timed out after ${timeoutMs}ms`));
    });
    let headerBuf = Buffer.alloc(0);
    let expectedLength = null;
    let received = 0;
    const chunks = outFilePath ? null : [];
    const hash = createHash('sha256');
    let ws = null;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      client.setTimeout(0);
      if (ws) {
        // Cleanup must not run before a pending asynchronous open completes.
        // （訳）書き込みストリームの非同期 open が完了する前に後始末を走らせてはならない
        // （そのため 'close' を待ってから reject する）。
        ws.once('close', () => rejectFetch(err));
        ws.destroy();
      } else {
        rejectFetch(err);
      }
      client.destroy();
    };
    const succeed = () => {
      if (settled) return;
      client.setTimeout(0);
      if (ws) {
        // A write error may arrive after the end() completion callback.
        // （訳）書き込みエラーは end() の完了コールバックより後に届くことがあるので、'close' まで待って成功とする。
        ws.once('close', () => {
          if (settled) return;
          settled = true;
          resolveFetch({ bytes: received, sha256: hash.digest('hex') });
        });
        ws.end();
      } else {
        settled = true;
        resolveFetch({
          bytes: received,
          sha256: hash.digest('hex'),
          buffer: Buffer.concat(chunks),
        });
      }
    };

    const appendPayload = (slice) => {
      if (slice.length === 0) return;
      received += slice.length;
      if (received > expectedLength) {
        fail(
          new Error(
            `input-client: response exceeded declared ${expectedLength} bytes`,
          ),
        );
        return;
      }
      hash.update(slice);
      if (ws) {
        if (!ws.write(slice)) {
          client.pause();
          ws.once('drain', () => {
            if (!settled) client.resume();
          });
        }
      } else {
        chunks.push(slice);
      }
    };

    client.once('error', fail);
    client.once('connect', () => {
      client.write(`${command}\n`);
    });
    client.on('data', (chunk) => {
      if (settled) return;
      if (expectedLength === null) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const nl = headerBuf.indexOf(0x0a);
        if (nl === -1) {
          if (headerBuf.length > 256) {
            fail(new Error('input-client: response header too long'));
          }
          return;
        }
        if (nl > 256) {
          fail(new Error('input-client: response header too long'));
          return;
        }
        const line = headerBuf.subarray(0, nl).toString('utf8');
        const rest = headerBuf.subarray(nl + 1);
        headerBuf = null;
        if (line.startsWith('ERR ')) {
          fail(new Error(`input-server rejected ${command}: ${line.slice(4)}`));
          return;
        }
        const match = /^OK (\d+)$/.exec(line);
        if (!match) {
          fail(
            new Error(`input-client: malformed header ${JSON.stringify(line)}`),
          );
          return;
        }
        expectedLength = Number(match[1]);
        if (
          !Number.isSafeInteger(expectedLength) ||
          expectedLength < 0 ||
          expectedLength > maxBytes
        ) {
          fail(
            new Error(
              `input-client: payload length ${expectedLength} exceeds maxBytes ${maxBytes}`,
            ),
          );
          return;
        }
        if (outFilePath) {
          ws = createWriteStream(outFilePath, { mode: 0o600 });
          ws.on('error', fail);
        }
        appendPayload(rest);
      } else {
        appendPayload(chunk);
      }
    });
    client.once('end', () => {
      if (settled) return;
      if (expectedLength === null) {
        fail(new Error('input-client: unexpected EOF before header'));
        return;
      }
      if (received !== expectedLength) {
        fail(
          new Error(
            `input-client: truncated payload (${received}/${expectedLength} bytes)`,
          ),
        );
        return;
      }
      succeed();
    });
  });
}

// 【補足】ゲスト側で受け取ったマニフェストの形を厳密に検証する（未知のフィールドがあれば拒否）。
// ホスト側の buildInputManifest() と同じ規則で再検証することで、チャネル途中での改ざんや
// スキーマの食い違いを早期に検出する（fail-closed: 疑わしければ処理を止める）。
function assertInputManifestShape(manifest) {
  function invalid(field) {
    throw new Error(`input-client: invalid manifest field: ${field}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    invalid('object');
  }
  const allowed = new Set([
    'schemaVersion',
    'runId',
    'repo',
    'prNumber',
    'baseRefOid',
    'headRefOid',
    'bundleSha256',
    'bundleBytes',
    'entropyHex',
    'modelProxy',
    'depGateway',
    'prContext',
  ]);
  if (Object.keys(manifest).some((key) => !allowed.has(key))) {
    invalid('unknown-field');
  }
  if (manifest.schemaVersion !== INPUT_SCHEMA_VERSION) {
    throw new Error('input-client: unsupported manifest schema');
  }
  if (!matchesExactPattern(/^[A-Za-z0-9._-]{1,32}$/, manifest.runId)) {
    invalid('runId');
  }
  if (typeof manifest.repo !== 'string') invalid('repo');
  if (manifest.prNumber !== null && !Number.isSafeInteger(manifest.prNumber)) {
    invalid('prNumber');
  }
  if (manifest.prNumber !== null && manifest.prNumber <= 0) {
    invalid('prNumber');
  }
  assertHex40('baseRefOid', manifest.baseRefOid);
  assertHex40('headRefOid', manifest.headRefOid);
  if (!matchesExactPattern(HEX64, manifest.bundleSha256)) {
    invalid('bundleSha256');
  }
  if (!matchesExactPattern(HEX64, manifest.entropyHex)) {
    invalid('entropyHex');
  }
  assertPositiveSafeInt('bundleBytes', manifest.bundleBytes);

  const proxy = manifest.modelProxy;
  if (proxy !== null) {
    if (typeof proxy !== 'object' || Array.isArray(proxy)) {
      invalid('modelProxy');
    }
    if (
      Object.keys(proxy).some(
        (key) => !['port', 'basePath', 'token', 'nonce', 'model'].includes(key),
      )
    ) {
      invalid('modelProxy');
    }
    for (const key of ['token', 'nonce']) {
      if (typeof proxy[key] !== 'string' || isBlankCredential(proxy[key])) {
        invalid(`modelProxy.${key}`);
      }
    }
    assertPositiveSafeInt('modelProxy.port', proxy.port);
    const basePath = proxy.basePath ?? '';
    if (typeof basePath !== 'string') invalid('modelProxy.basePath');
    if (
      proxy.model !== undefined &&
      !matchesExactPattern(MODEL_ID_RE, proxy.model)
    ) {
      invalid('modelProxy.model');
    }
  }
  if (manifest.depGateway !== undefined) {
    validateDepGatewayObject(manifest.depGateway, invalid);
  }
  if (manifest.prContext !== undefined) {
    validatePrContextObject(manifest.prContext, invalid);
  }
}

/**
 * Fetches `manifest` and `bundle` from a host input server UDS, verifies
 * `bundleSha256` and `bundleBytes` fail-closed, and writes `manifest.json`,
 * `round.bundle`, and `entropy.hex` into `outDir`.
 *
 * 日本語
 * ホストの入力サーバー（UDS）から `manifest` と `bundle` を取得し、`bundleSha256` と
 * `bundleBytes` を fail-closed で（一致しなければ必ず失敗として）照合したうえで、
 * `outDir` に `manifest.json`・`round.bundle`・`entropy.hex` を書き出す。
 *
 * 【補足】手順:
 *   1. manifest を取得し、厳格な UTF-8 デコード（fatal: true）と JSON.parse、形の検証を行う。
 *   2. bundle を一時ファイルへ取得し、サイズとハッシュがマニフェストと一致するか確認。
 *   3. 3 ファイルとも一時名で書いてから rename で本来の名前へ移す。途中で失敗したら、
 *      一時ファイルとすでに移したファイルの両方を消して「中途半端な出力」を残さない。
 */
export async function fetchRoundInputFromSocket({
  socketPath,
  outDir,
  maxManifestBytes = DEFAULT_MAX_MANIFEST_BYTES,
  maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES,
}) {
  assertPositiveSafeInt('maxBundleBytes', maxBundleBytes);
  assertPositiveSafeInt('maxManifestBytes', maxManifestBytes);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const manifestRes = await fetchOneFramedItem(
    socketPath,
    'GET manifest',
    maxManifestBytes,
  );
  let manifest;
  try {
    manifest = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        manifestRes.buffer,
      ),
    );
  } catch (error) {
    throw new Error(
      `input-client: invalid manifest JSON/UTF-8: ${error.message}`,
      { cause: error },
    );
  }
  assertInputManifestShape(manifest);
  if (manifest.bundleBytes > maxBundleBytes) {
    throw new Error(
      'input-client: manifest bundleBytes exceeds maxBundleBytes',
    );
  }
  const manifestPath = join(outDir, 'manifest.json');
  const bundlePath = join(outDir, 'round.bundle');
  const entropyPath = join(outDir, 'entropy.hex');
  const staged = [
    [join(outDir, `.round.bundle.tmp.${process.pid}`), bundlePath],
    [join(outDir, `.manifest.json.tmp.${process.pid}`), manifestPath],
    [join(outDir, `.entropy.hex.tmp.${process.pid}`), entropyPath],
  ];
  const tmpBundle = staged[0][0];
  const tmpManifest = staged[1][0];
  const tmpEntropy = staged[2][0];
  const promoted = [];
  try {
    const bundleRes = await fetchOneFramedItem(
      socketPath,
      'GET bundle',
      maxBundleBytes,
      tmpBundle,
    );
    if (
      bundleRes.bytes !== manifest.bundleBytes ||
      bundleRes.sha256 !== manifest.bundleSha256
    ) {
      throw new Error(
        `input-client: bundle integrity mismatch (got ${bundleRes.bytes}B/${bundleRes.sha256}, expected ${manifest.bundleBytes}B/${manifest.bundleSha256})`,
      );
    }
    writeFileSync(tmpManifest, manifestRes.buffer, { mode: 0o600 });
    writeFileSync(tmpEntropy, `${manifest.entropyHex}\n`, { mode: 0o600 });
    for (const [tmpPath, outputPath] of staged) {
      renameSync(tmpPath, outputPath);
      promoted.push(outputPath);
    }
  } catch (error) {
    for (const [tmpPath] of staged) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error.
        // （訳）後始末の失敗は無視する（元のエラーを優先して投げるため）。
      }
    }
    for (const outputPath of promoted) {
      try {
        unlinkSync(outputPath);
      } catch {
        // Ignore cleanup error.
        // （訳）後始末の失敗は無視する（元のエラーを優先して投げるため）。
      }
    }
    throw error;
  }
  return {
    manifest,
    manifestPath,
    bundlePath,
    entropyPath,
    manifestSha256: manifestRes.sha256,
  };
}

/**
 * Materializes `baseRefOid` and `headRefOid` into two isolated directories
 * strictly from a local `round.bundle` (no host `.git` sharing, hooks and
 * filters disabled) and verifies both checked-out HEAD OIDs.
 *
 * 日本語
 * ローカルの `round.bundle` だけを使って（ホストの `.git` は共有せず、フックとフィルタは無効）、
 * `baseRefOid` と `headRefOid` をそれぞれ別のディレクトリに展開し、チェックアウト後の
 * HEAD の OID が期待どおりかを確認する。
 *
 * 【補足】base と head は差分比較などで別々に使われるため、両ディレクトリが同一または
 * 入れ子（一方が他方の中）になっていないことを、パスの相対関係と dev/ino（シンボリックリンク等の
 * 別名対策）の両面で確認してから展開する。各ディレクトリでは git init → bundle unbundle →
 * detached checkout → rev-parse HEAD で検証、の順に処理する。
 */
export function materializeTwoOidWorktrees({
  bundlePath,
  baseRefOid,
  headRefOid,
  baseDir,
  headDir,
}) {
  assertHex40('baseRefOid', baseRefOid);
  assertHex40('headRefOid', headRefOid);
  const absBundle = resolve(bundlePath);
  const dirs = [
    ['base', baseDir, baseRefOid],
    ['head', headDir, headRefOid],
  ].map(([label, dir, oid]) => {
    const absDir = resolve(dir);
    mkdirSync(absDir, { recursive: true, mode: 0o700 });
    const canonicalDir = realpathSync(absDir);
    return {
      label,
      oid,
      absDir,
      canonicalDir,
      identity: statSync(canonicalDir),
    };
  });
  const relations = [
    relative(dirs[0].canonicalDir, dirs[1].canonicalDir),
    relative(dirs[1].canonicalDir, dirs[0].canonicalDir),
  ];
  if (
    relations.some(
      (rel) =>
        rel === '' ||
        (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)),
    )
  ) {
    throw new Error(
      'baseDir and headDir must be distinct, non-nested directories',
    );
  }
  for (const [current, other] of [
    [dirs[0], dirs[1]],
    [dirs[1], dirs[0]],
  ]) {
    for (let ancestor = current.canonicalDir; ; ancestor = dirname(ancestor)) {
      const st = statSync(ancestor);
      if (st.dev === other.identity.dev && st.ino === other.identity.ino) {
        throw new Error(
          'baseDir and headDir must be distinct, non-nested directories',
        );
      }
      if (dirname(ancestor) === ancestor) break;
    }
  }
  for (const { label, absDir, oid } of dirs) {
    runHardenedGit(['init', '--quiet'], { cwd: absDir });
    runHardenedGit(['bundle', 'unbundle', absBundle], { cwd: absDir });
    runHardenedGit(['checkout', '--quiet', '--detach', '--force', oid], {
      cwd: absDir,
    });
    const actual = runHardenedGit(['rev-parse', 'HEAD'], {
      cwd: absDir,
    }).trim();
    if (actual !== oid) {
      throw new Error(
        `materialized ${label} HEAD ${actual} does not match expected ${oid}`,
      );
    }
  }
  return { baseDir: dirs[0].absDir, headDir: dirs[1].absDir };
}

/**
 * Transparent loopback TCP -> UDS tunnel used inside a NIC-less environment
 * so standard HTTP/OpenAI clients can reach a Unix-socket model proxy via
 * `http://127.0.0.1:<port>`.
 *
 * 日本語
 * NIC のない環境の中で使う、ループバック TCP → Unix ドメインソケット（UDS）の透過トンネル。
 * これにより、通常の HTTP / OpenAI 互換クライアントが `http://127.0.0.1:<port>` 宛てに通信するだけで、
 * Unix ソケット上のモデルプロキシに到達できる。
 * 【補足】TCP 接続 1 本ごとに UDS 接続を 1 本張り、pipe で双方向にバイト列を中継するだけ
 * （HTTP の中身は解釈しない）。listenPort=0 なら OS が空きポートを割り当て、戻り値の port で分かる。
 */
export async function startLoopbackToUdsBridge({
  upstreamSocketPath,
  listenHost = '127.0.0.1',
  listenPort = 0,
}) {
  if (typeof upstreamSocketPath !== 'string' || upstreamSocketPath === '') {
    throw new Error('upstreamSocketPath is required');
  }
  const active = new Set();
  const server = net.createServer((client) => {
    const upstream = net.createConnection(upstreamSocketPath);
    active.add(client);
    active.add(upstream);
    const cleanup = () => {
      active.delete(client);
      active.delete(upstream);
    };
    client.once('close', cleanup);
    upstream.once('close', cleanup);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(listenPort, listenHost, resolveListen);
  });
  const addr = server.address();
  return {
    host: listenHost,
    port: addr.port,
    close: async () => {
      for (const s of active) s.destroy();
      active.clear();
      if (server.listening) {
        await new Promise((done) => server.close(() => done()));
      }
    },
  };
}
