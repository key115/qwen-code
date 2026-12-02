/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';

// 【補足】このファイルの役割: セッションの「最後のユーザープロンプト時刻（lastUserPromptAt）」を
// `<sessionId>.prompt-time.json` サイドカーにキャッシュし、セッション一覧などで巨大な
// トランスクリプト（JSONL）を毎回全走査しなくて済むようにする。
// - 読み書き: packages/core/src/services/chatRecordingService.ts（記録時の増分更新）と
//   packages/core/src/services/session-transcript-reader.ts（読み取り側の解決・再構築）。
// - キャッシュの妥当性検証のため、トランスクリプトのファイル識別情報（dev/ino）、
//   スナップショット時のサイズ、先頭部分の SHA-256、既出レコード UUID のブルームフィルタ
//   （Bloom filter）を一緒に保存する。追記分だけを読んで更新する際に、
//   (1) 先頭部分が書き換えられていないこと（SHA-256）、
//   (2) 追記レコードの UUID が既出と重複していないこと（Bloom filter で「確実に未出」を判定）
//   を確認し、満たさなければ全走査にフォールバックする。
// - ブルームフィルタ: 「含まれていない」は確実（偽陰性なし）、「含まれているかも」は誤検出
//   （偽陽性 FP）があり得る確率的データ構造。誤検出時は安全側（全走査）に倒れるだけ。

// 【補足】ISO 8601 形式（タイムゾーンオフセット付き可）のタイムスタンプを検証する zod スキーマと、
// 64 桁の小文字 16 進（SHA-256 ダイジェスト）を検証する正規表現。
const isoTimestampSchema = z.string().datetime({ offset: true });
const sha256HexSchema = /^[0-9a-f]{64}$/;

// 【補足】ブルームフィルタのサイズ・ハッシュ数の上下限。バイト長は 2 のべき乗に限定し、
// ビット位置を `& mask` で高速に求められるようにしている。
const PROMPT_UUID_BLOOM_MIN_BYTES = 256;
export const PROMPT_UUID_BLOOM_MAX_BYTES = 131_072; // 128 KiB (~100k records at <1% FP) （128 KiB。誤検出率 1% 未満で約 10 万レコード分）
const PROMPT_UUID_BLOOM_DEFAULT_HASHES = 7;
const PROMPT_UUID_BLOOM_MAX_HASHES = 16;
export const PROMPT_UUID_BLOOM_MAX_ITEMS = 120_000;

// 【補足】JSON に保存する形式のブルームフィルタ（ビット列は base64 文字列）。
export interface SessionPromptTimeUuidBloom {
  /** Canonical base64 bitset whose byte length is a power of 2 in [256, 131072]. （正規形の base64 ビット集合。バイト長は [256, 131072] の 2 のべき乗。） */
  bits: string;
  hashes: number;
  count: number;
}

// 【補足】メモリ上で操作するブルームフィルタ（ビット列は Buffer）。count は追加した要素数。
export interface PromptUuidBloomState {
  buffer: Buffer;
  hashes: number;
  count: number;
}

// 【補足】サイドカーの全フィールド:
// - fileIdentity / snapshotSize / lastUpdated: キャッシュ作成時のトランスクリプトの識別情報と
//   サイズ・更新時刻。ファイルの差し替えや追記を検知するのに使う。
// - lastUserPromptAt: キャッシュの本体。最後のユーザープロンプト時刻（無ければ null）。
// - leafUuid / anchorLeafUuid: スナップショット時点の末尾（leaf）。leafUuid はメタデータ再アンカー
//   レコードを親方向へ遡った会話レコードの UUID、anchorLeafUuid は遡る前の実際の末尾 UUID
//   （両者が異なる場合のみ。session-transcript-reader.ts の resolveSidecarLeaf() 参照）。
//   追記レコードがここから直線的に続いている（分岐していない）かの判定に使う。
// - firstRecordOwner: 先頭レコードのセッション ID と cwd（所有者の確認用）。
// - prefixSha256 / prefixUuidBloom: 増分更新の安全性検証用（上記の説明参照）。
// - managed: Managed Session（managed エンジン）のログかどうか。
// `?:` 付きはオプショナルプロパティ（省略可能。Java の Optional/null 許容フィールドに近い）。
export interface SessionPromptTimeSidecar {
  version: 1;
  fileIdentity: { dev: number; ino: number };
  snapshotSize: number;
  lastUpdated: string;
  lastUserPromptAt: string | null;
  leafUuid: string;
  anchorLeafUuid?: string;
  firstRecordOwner: { sessionId: string; cwd: string };
  prefixSha256?: string;
  prefixUuidBloom?: SessionPromptTimeUuidBloom;
  managed?: boolean;
}

// 【補足】UUID 文字列から 32 ビットのハッシュ値を求める。FNV-1a 風の混合
// （0x01000193 は FNV の素数）の後、MurmurHash3 の finalizer（fmix32）で攪拌する。
// Math.imul は 32 ビット整数の乗算、`>>> 0` は符号なし 32 ビット整数への変換
// （JavaScript の数値は倍精度浮動小数なので、Java の int 演算を模倣するためのイディオム）。
function hashUuid32(uuid: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < uuid.length; i += 1) {
    h ^= uuid.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// 【補足】バイト長が上下限内かつ 2 のべき乗か（`(n & (n - 1)) === 0` は 2 のべき乗判定の定番）。
function isValidBloomByteLength(length: number): boolean {
  return (
    length >= PROMPT_UUID_BLOOM_MIN_BYTES &&
    length <= PROMPT_UUID_BLOOM_MAX_BYTES &&
    (length & (length - 1)) === 0
  );
}

// 【補足】想定要素数から、最小 256 B から倍々にして目標サイズ以上になる 2 のべき乗のバイト長を選ぶ。
// 想定要素数が不正または上限超過なら undefined（＝ブルームフィルタを作らない）。
function selectBloomByteLength(expectedItems: number): number | undefined {
  if (
    !Number.isSafeInteger(expectedItems) ||
    expectedItems < 0 ||
    expectedItems > PROMPT_UUID_BLOOM_MAX_ITEMS
  ) {
    return undefined;
  }
  // Target ~10 bits/item (1.25 bytes/item) so k=7 stays under ~0.8% FP while
  // keeping typical sessions to 256 B – 8 KiB.
  // 1 要素あたり約 10 ビット（1.25 バイト）を目標にする。こうするとハッシュ数 k=7 で
  // 誤検出率を約 0.8% 未満に抑えつつ、一般的なセッションのサイズを 256 B〜8 KiB に収められる。
  const targetBytes = Math.ceil(expectedItems * 1.25);
  let bytes = PROMPT_UUID_BLOOM_MIN_BYTES;
  while (bytes < targetBytes && bytes < PROMPT_UUID_BLOOM_MAX_BYTES) {
    bytes <<= 1;
  }
  return bytes;
}

// 【補足】空のブルームフィルタを作る（ハッシュ数は既定の 7）。サイズを決められなければ undefined。
export function createPromptUuidBloom(
  expectedItems: number,
): PromptUuidBloomState | undefined {
  const byteLength = selectBloomByteLength(expectedItems);
  if (byteLength === undefined) return undefined;
  return {
    buffer: Buffer.alloc(byteLength),
    hashes: PROMPT_UUID_BLOOM_DEFAULT_HASHES,
    count: 0,
  };
}

// 【補足】UUID をブルームフィルタに追加する。ダブルハッシュ法（double hashing）で
// i 番目のビット位置を `h1 + i * h2` として k 個求め、それぞれのビットを立てる。
// h2 を `| 1` で奇数にしているのは、2 のべき乗サイズで全ビット位置を巡回できるようにするため。
// `bit >>> 3` はバイト位置、`bit & 7` はバイト内のビット位置。
export function addPromptUuidToBloom(
  state: PromptUuidBloomState,
  uuid: string,
): void {
  const bitLength = state.buffer.length << 3;
  const mask = bitLength - 1;
  const h1 = hashUuid32(uuid, 0x811c9dc5);
  const h2 = hashUuid32(uuid, 0x9e3779b1) | 1;
  for (let i = 0; i < state.hashes; i += 1) {
    const bit = (h1 + Math.imul(i, h2)) & mask;
    state.buffer[bit >>> 3]! |= 1 << (bit & 7);
  }
  state.count += 1;
}

// 【補足】UUID が「含まれているかもしれない」か判定する。k 個のビットのうち 1 つでも 0 なら
// 確実に未追加（false）。全部 1 なら true（誤検出の可能性あり）。
// session-transcript-reader.ts では true のとき「UUID 重複の疑い」として増分更新を諦める。
export function promptUuidBloomMayContain(
  state: Pick<PromptUuidBloomState, 'buffer' | 'hashes'>,
  uuid: string,
): boolean {
  const bitLength = state.buffer.length << 3;
  const mask = bitLength - 1;
  const h1 = hashUuid32(uuid, 0x811c9dc5);
  const h2 = hashUuid32(uuid, 0x9e3779b1) | 1;
  for (let i = 0; i < state.hashes; i += 1) {
    const bit = (h1 + Math.imul(i, h2)) & mask;
    if ((state.buffer[bit >>> 3]! & (1 << (bit & 7))) === 0) {
      return false;
    }
  }
  return true;
}

export function encodePromptUuidBloom(
  state: PromptUuidBloomState,
): SessionPromptTimeUuidBloom | undefined {
  // Drop the Bloom once saturated past ~8 bits/item so the next append does
  // one lightweight scan and resizes to a larger power-of-two bitset.
  // 1 要素あたり約 8 ビットを下回るほど飽和したらブルームフィルタを捨てる。そうすれば次の追記時に
  // 軽量なスキャンを 1 回行い、より大きな 2 のべき乗サイズのビット集合に作り直される。
  // 【補足】条件 `count > buffer.length` は「要素数 > バイト数」＝ 1 要素あたり 8 ビット未満を意味する。
  if (
    !isValidBloomByteLength(state.buffer.length) ||
    state.count > state.buffer.length
  ) {
    return undefined;
  }
  return {
    bits: state.buffer.toString('base64'),
    hashes: state.hashes,
    count: state.count,
  };
}

// 【補足】UUID の列からブルームフィルタを一括構築し、保存形式で返す
// （session-transcript-reader.ts がインデックスのノード UUID から作る）。
// `Iterable<string>` は Map.keys() など for...of で回せるもの全般を受け取れる型。
export function buildPromptUuidBloom(
  uuids: Iterable<string>,
  expectedItems: number,
): SessionPromptTimeUuidBloom | undefined {
  const state = createPromptUuidBloom(expectedItems);
  if (!state) return undefined;
  for (const uuid of uuids) {
    addPromptUuidToBloom(state, uuid);
  }
  return encodePromptUuidBloom(state);
}

// 【補足】保存形式のブルームフィルタを検証する。base64 をデコードして再エンコードした結果が
// 元の文字列と一致すること（正規形 canonical であること）まで確認し、改ざんや余計な文字を弾く。
function parsePromptUuidBloom(
  raw: unknown,
): SessionPromptTimeUuidBloom | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const bits = obj['bits'];
  const hashes = obj['hashes'];
  const count = obj['count'];
  if (
    typeof bits !== 'string' ||
    bits.length === 0 ||
    typeof hashes !== 'number' ||
    !Number.isSafeInteger(hashes) ||
    hashes < 1 ||
    hashes > PROMPT_UUID_BLOOM_MAX_HASHES ||
    !isNonNegativeSafeInteger(count)
  ) {
    return undefined;
  }
  const decoded = Buffer.from(bits, 'base64');
  if (!isValidBloomByteLength(decoded.length)) return undefined;
  if (decoded.toString('base64') !== bits) return undefined;
  return { bits, hashes, count };
}

// 【補足】保存形式 → メモリ上の状態（Buffer）へ変換する。検証に失敗すれば undefined。
export function decodePromptUuidBloom(
  bloom: SessionPromptTimeUuidBloom,
): PromptUuidBloomState | undefined {
  const valid = parsePromptUuidBloom(bloom);
  if (!valid) return undefined;
  return {
    buffer: Buffer.from(valid.bits, 'base64'),
    hashes: valid.hashes,
    count: valid.count,
  };
}

export const SESSION_PROMPT_TIME_SIDECAR_SUFFIX = '.prompt-time.json';

export function sessionPromptTimeSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(
    chatsDir,
    `${sessionId}${SESSION_PROMPT_TIME_SIDECAR_SUFFIX}`,
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Windows Stats.ino can exceed Number.MAX_SAFE_INTEGER; match the reader's
// file-identity check rather than rejecting valid Windows inodes.
// Windows の Stats.ino は Number.MAX_SAFE_INTEGER を超えることがある。正当な Windows の
// inode を拒否しないよう、読み取り側のファイル識別チェックに合わせる（安全整数かは問わない）。
function isNonNegativeFileId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

// 【補足】サイドカー JSON を 1 フィールドずつ厳密に検証する。どれか 1 つでも不正なら
// サイドカー全体を無効（undefined）として扱い、呼び出し側は全走査にフォールバックする。
// 返却時のスプレッド構文 `...(cond ? { key } : {})` は「値があるときだけプロパティを含める」
// イディオムで、undefined のキーをオブジェクトに残さないためのもの。
function parseSessionPromptTimeSidecar(
  raw: string,
): SessionPromptTimeSidecar | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (record['version'] !== 1) return undefined;

  const rawIdentity = record['fileIdentity'];
  if (
    typeof rawIdentity !== 'object' ||
    rawIdentity === null ||
    Array.isArray(rawIdentity)
  ) {
    return undefined;
  }
  const identity = rawIdentity as Record<string, unknown>;
  if (
    !isNonNegativeFileId(identity['dev']) ||
    !isNonNegativeFileId(identity['ino'])
  ) {
    return undefined;
  }

  const snapshotSize = record['snapshotSize'];
  if (!isNonNegativeSafeInteger(snapshotSize) || snapshotSize === 0) {
    return undefined;
  }

  const lastUpdated = record['lastUpdated'];
  if (
    !isNonEmptyString(lastUpdated) ||
    !isoTimestampSchema.safeParse(lastUpdated).success
  ) {
    return undefined;
  }

  const lastUserPromptAt = record['lastUserPromptAt'];
  if (
    lastUserPromptAt !== null &&
    (!isNonEmptyString(lastUserPromptAt) ||
      !isoTimestampSchema.safeParse(lastUserPromptAt).success)
  ) {
    return undefined;
  }

  const leafUuid = record['leafUuid'];
  if (!isNonEmptyString(leafUuid)) return undefined;

  const anchorLeafUuid = record['anchorLeafUuid'];
  if (anchorLeafUuid !== undefined && !isNonEmptyString(anchorLeafUuid)) {
    return undefined;
  }

  const rawOwner = record['firstRecordOwner'];
  if (
    typeof rawOwner !== 'object' ||
    rawOwner === null ||
    Array.isArray(rawOwner)
  ) {
    return undefined;
  }
  const owner = rawOwner as Record<string, unknown>;
  if (
    !isNonEmptyString(owner['sessionId']) ||
    !isNonEmptyString(owner['cwd'])
  ) {
    return undefined;
  }

  const prefixSha256 = record['prefixSha256'];
  if (
    prefixSha256 !== undefined &&
    (typeof prefixSha256 !== 'string' || !sha256HexSchema.test(prefixSha256))
  ) {
    return undefined;
  }

  let prefixUuidBloom: SessionPromptTimeUuidBloom | undefined;
  if (record['prefixUuidBloom'] !== undefined) {
    prefixUuidBloom = parsePromptUuidBloom(record['prefixUuidBloom']);
    if (!prefixUuidBloom) return undefined;
  }

  const managed = record['managed'];
  if (managed !== undefined && typeof managed !== 'boolean') {
    return undefined;
  }

  return {
    version: 1,
    fileIdentity: { dev: identity['dev'], ino: identity['ino'] },
    snapshotSize,
    lastUpdated,
    lastUserPromptAt,
    leafUuid,
    ...(anchorLeafUuid !== undefined ? { anchorLeafUuid } : {}),
    firstRecordOwner: {
      sessionId: owner['sessionId'],
      cwd: owner['cwd'],
    },
    ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
    ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
    ...(managed !== undefined ? { managed } : {}),
  };
}

// 【補足】サイドカーを非同期に読む。読めないときは（ENOENT 以外の I/O エラーも含めて）
// undefined を返す点が、他のサイドカーの async 版と異なる。中断時のみ AbortError を投げる。
export async function readSessionPromptTimeSidecarAsync(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionPromptTimeSidecar | undefined> {
  options.signal?.throwIfAborted();
  let raw: string;
  try {
    raw = options.signal
      ? await fsPromises.readFile(filePath, {
          encoding: 'utf8',
          signal: options.signal,
        })
      : await fsPromises.readFile(filePath, 'utf8');
  } catch {
    options.signal?.throwIfAborted();
    return undefined;
  }
  return parseSessionPromptTimeSidecar(raw);
}

// 【補足】サイドカーを書き込む。読み込み時と同じ検証を書き込み前にも行い、不正なデータなら
// 書かずに false。ベストエフォートなので I/O 失敗も false で返す。
// `Omit<SessionPromptTimeSidecar, 'version'>` は version を除いた型（version は関数側で 1 を付与）。
export function writeSessionPromptTimeSidecar(
  filePath: string,
  data: Omit<SessionPromptTimeSidecar, 'version'>,
): boolean {
  if (
    !isNonNegativeFileId(data.fileIdentity.dev) ||
    !isNonNegativeFileId(data.fileIdentity.ino) ||
    !isNonNegativeSafeInteger(data.snapshotSize) ||
    data.snapshotSize === 0 ||
    !isNonEmptyString(data.lastUpdated) ||
    !isoTimestampSchema.safeParse(data.lastUpdated).success ||
    (data.lastUserPromptAt !== null &&
      (!isNonEmptyString(data.lastUserPromptAt) ||
        !isoTimestampSchema.safeParse(data.lastUserPromptAt).success)) ||
    !isNonEmptyString(data.leafUuid) ||
    (data.anchorLeafUuid !== undefined &&
      !isNonEmptyString(data.anchorLeafUuid)) ||
    !isNonEmptyString(data.firstRecordOwner.sessionId) ||
    !isNonEmptyString(data.firstRecordOwner.cwd) ||
    (data.prefixSha256 !== undefined &&
      !sha256HexSchema.test(data.prefixSha256)) ||
    (data.prefixUuidBloom !== undefined &&
      !parsePromptUuidBloom(data.prefixUuidBloom))
  ) {
    return false;
  }
  const payload: SessionPromptTimeSidecar = {
    version: 1,
    fileIdentity: {
      dev: data.fileIdentity.dev,
      ino: data.fileIdentity.ino,
    },
    snapshotSize: data.snapshotSize,
    lastUpdated: data.lastUpdated,
    lastUserPromptAt: data.lastUserPromptAt,
    leafUuid: data.leafUuid,
    ...(data.anchorLeafUuid !== undefined
      ? { anchorLeafUuid: data.anchorLeafUuid }
      : {}),
    firstRecordOwner: {
      sessionId: data.firstRecordOwner.sessionId,
      cwd: data.firstRecordOwner.cwd,
    },
    ...(data.prefixSha256 !== undefined
      ? { prefixSha256: data.prefixSha256 }
      : {}),
    ...(data.prefixUuidBloom !== undefined
      ? { prefixUuidBloom: data.prefixUuidBloom }
      : {}),
    ...(data.managed !== undefined ? { managed: data.managed } : {}),
  };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}

export function removeSessionPromptTimeSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; the transcript is authoritative.
    // ベストエフォートな後片付け。トランスクリプトが正本。
  }
}

// 【補足】アーカイブ状態の移動に合わせてサイドカーを移す（EXDEV 時は copy + unlink）。
export function moveSessionPromptTimeSidecar(from: string, to: string): void {
  if (!fs.existsSync(from)) return;
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}
