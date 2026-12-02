/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni パイプラインにおけるメディアの「内容判定」を担う。
// - sniffMediaType(): ファイル先頭のマジックバイト（magic bytes）から MIME とモダリティを判定。
//   拡張子は信用しない（偽装された拡張子でもバイト列で判断する）。
// - sniffFileModality(): 例外を投げない軽量な事前判定（utils/fileUtils.ts が omni 経路か
//   従来経路かを決めるのに使う）。
// - recognizeMediaFile(): 判定＋ffprobe メタデータ取得。不明な入力は例外（フェイルクローズ）。
//   omni/index.ts、reactive-degrade.ts、policy/orchestrator.ts、各ポリシーツールから呼ばれる。
// - hashFileSha256() / extensionForMime(): オブジェクトストア（storage.ts）用の補助関数。

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { probeMediaMetadata, type MediaProbeResult } from './ffmpeg.js';

/** Media modality handled by the omni pipeline. （omni パイプラインが扱うメディアのモダリティ（種別）） */
export type OmniModality = 'image' | 'audio' | 'video';

/** Result of content recognition for a local media file. （ローカルのメディアファイルに対する内容判定の結果） */
export interface RecognizedMedia {
  /** Modality derived from the sniffed container type. （判定したコンテナ種別から導いたモダリティ） */
  modality: OmniModality;
  /** Authoritative MIME type detected from content (sniff), not extension. （拡張子ではなく内容（スニッフィング）から検出した、正とみなす MIME タイプ） */
  detectedMimeType: string;
  /** File size in bytes. （ファイルサイズ（バイト）） */
  sizeBytes: number;
  /** ffprobe/header metadata (fields populated per modality). （ffprobe/ヘッダー由来のメタデータ。モダリティに応じたフィールドが埋まる） */
  metadata: MediaProbeResult;
}

interface SniffedType {
  mimeType: string;
  modality: OmniModality;
}

// 【補足】ISO BMFF（MP4 系コンテナ）の ftyp ボックスにある major brand（4 文字）から種別を決める。
// 'qt  ' なら QuickTime(.mov)、'M4A '/'M4B ' なら音声、それ以外は MP4 動画とみなす。
function bmffBrandType(brand: string): SniffedType {
  if (brand.startsWith('qt')) {
    return { mimeType: 'video/quicktime', modality: 'video' };
  }
  // M4A/M4B audio brands inside ISO BMFF.
  // ISO BMFF 内の M4A/M4B 音声ブランド。
  if (brand.startsWith('M4A') || brand.startsWith('M4B')) {
    return { mimeType: 'audio/mp4', modality: 'audio' };
  }
  return { mimeType: 'video/mp4', modality: 'video' };
}

/**
 * Content-sniffed media type detection (magic bytes). Returns null when the
 * header does not match a supported container. Covers:
 * video — MP4/MOV (ISO BMFF), WebM/Matroska (EBML), AVI (RIFF);
 * image — JPEG, PNG, WebP (RIFF), GIF;
 * audio — MP3 (ID3 or frame sync), WAV (RIFF), FLAC, OGG, M4A (BMFF brand).
 *
 * 日本語
 * 内容のスニッフィングによるメディア種別判定（マジックバイト）。ヘッダーがサポート対象の
 * コンテナに一致しなければ null を返す。対象:
 * 動画 — MP4/MOV（ISO BMFF）、WebM/Matroska（EBML）、AVI（RIFF）;
 * 画像 — JPEG、PNG、WebP（RIFF）、GIF;
 * 音声 — MP3（ID3 またはフレーム同期）、WAV（RIFF）、FLAC、OGG、M4A（BMFF ブランド）。
 *
 * 【補足】判定はヘッダー長の大きい順（12 → 8 → 6 → 4 → 3 バイト）に進む。長いシグネチャを
 * 先に見ることで、短いシグネチャによる誤判定を避ける。'latin1' でデコードするのは、
 * 1 バイト = 1 文字の対応で生バイトを文字列比較するため。
 */
export function sniffMediaType(header: Buffer): SniffedType | null {
  if (header.length >= 12) {
    if (header.subarray(4, 8).toString('latin1') === 'ftyp') {
      return bmffBrandType(header.subarray(8, 12).toString('latin1'));
    }
    const riff = header.subarray(0, 4).toString('latin1') === 'RIFF';
    if (riff) {
      const kind = header.subarray(8, 12).toString('latin1');
      if (kind === 'AVI ') {
        return { mimeType: 'video/x-msvideo', modality: 'video' };
      }
      if (kind === 'WAVE') {
        return { mimeType: 'audio/wav', modality: 'audio' };
      }
      if (kind === 'WEBP') {
        return { mimeType: 'image/webp', modality: 'image' };
      }
      return null;
    }
  }
  if (header.length >= 8) {
    // PNG
    // PNG（先頭 4 バイトが 0x89 'P' 'N' 'G'）
    if (header.readUInt32BE(0) === 0x89504e47) {
      return { mimeType: 'image/png', modality: 'image' };
    }
  }
  if (header.length >= 6) {
    // GIF: the full 6-byte GIF87a/GIF89a signature. Matching only the
    // 3-byte "GIF" prefix would classify plain text starting with "GIF"
    // (e.g. "GIF export notes.txt") as an image.
    // GIF: 6 バイトの GIF87a/GIF89a シグネチャ全体を照合する。先頭 3 バイトの "GIF" だけで
    // 照合すると、"GIF" で始まる単なるテキスト（例: "GIF export notes.txt"）を画像と誤判定してしまう。
    const gifSig = header.subarray(0, 6).toString('latin1');
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
      return { mimeType: 'image/gif', modality: 'image' };
    }
  }
  if (header.length >= 4) {
    // EBML (WebM/Matroska)
    // EBML（WebM/Matroska のコンテナ形式）
    if (header.readUInt32BE(0) === 0x1a45dfa3) {
      return { mimeType: 'video/webm', modality: 'video' };
    }
    // FLAC
    // FLAC（'fLaC' シグネチャ）
    if (header.subarray(0, 4).toString('latin1') === 'fLaC') {
      return { mimeType: 'audio/flac', modality: 'audio' };
    }
    // OGG
    // OGG（'OggS' シグネチャ）
    if (header.subarray(0, 4).toString('latin1') === 'OggS') {
      return { mimeType: 'audio/ogg', modality: 'audio' };
    }
  }
  if (header.length >= 3) {
    // JPEG
    // JPEG（SOI マーカー 0xFFD8 の後に 0xFF）
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return { mimeType: 'image/jpeg', modality: 'image' };
    }
    // MP3: ID3 tag or bare MPEG frame sync (0xFFEx/0xFFFx).
    // MP3: ID3 タグ、またはタグなしの MPEG フレーム同期（0xFFEx/0xFFFx）。
    if (header.subarray(0, 3).toString('latin1') === 'ID3') {
      return { mimeType: 'audio/mpeg', modality: 'audio' };
    }
    // 0xFF 0xFE is the UTF-16 LE BOM and also passes the sync mask
    // (0xFE & 0xE0 === 0xE0). Per the MPEG audio header 0xFF 0xFE is
    // technically VALID (version bits 11 = MPEG-1, layer bits 11 = Layer I,
    // CRC-protected) — the reserved encodings are version 01 and layer 00 —
    // so this exclusion deliberately trades away that rare shape
    // (CRC-protected Layer I) to keep UTF-16 LE text files from sniffing as
    // audio, preserving the "null for non-media" contract for callers
    // without a secondary modality gate.
    // 0xFF 0xFE は UTF-16 LE の BOM であり、同期マスクも通過してしまう（0xFE & 0xE0 === 0xE0）。
    // MPEG 音声ヘッダーとしては 0xFF 0xFE は技術的には「有効」（バージョンビット 11 = MPEG-1、
    // レイヤービット 11 = Layer I、CRC 保護あり）— 予約値はバージョン 01 とレイヤー 00 —
    // なので、この除外はその稀な形（CRC 保護付き Layer I）を意図的に切り捨てる代わりに、
    // UTF-16 LE のテキストファイルが音声と判定されるのを防ぎ、二次的なモダリティ判定を
    // 持たない呼び出し元に対して「メディアでなければ null」という契約を守っている。
    // 【補足】`header[1]!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。
    if (
      header[0] === 0xff &&
      header[1] !== 0xfe &&
      (header[1]! & 0xe0) === 0xe0
    ) {
      // Layer bits 00 are RESERVED in MPEG audio but mandatory in an ADTS
      // header — an .aac stream starts 0xFFF with layer 00, so this shape
      // is ADTS AAC, not MP3. Mislabeling it audio/mpeg would make the
      // transcribe tool announce `format: "mp3"` for AAC bytes.
      // レイヤービット 00 は MPEG 音声では「予約」だが、ADTS ヘッダーでは必須 — .aac ストリームは
      // 0xFFF + レイヤー 00 で始まるので、この形は MP3 ではなく ADTS AAC である。audio/mpeg と
      // 誤ってラベル付けすると、文字起こしツールが AAC のバイト列に対して `format: "mp3"` と
      // 宣言してしまう。
      if ((header[1]! & 0x06) === 0) {
        return { mimeType: 'audio/aac', modality: 'audio' };
      }
      return { mimeType: 'audio/mpeg', modality: 'audio' };
    }
  }
  return null;
}

/** S1-compat: video-only sniff. （S1 互換: 動画だけを判定する） */
export function sniffVideoMimeType(header: Buffer): string | null {
  const sniffed = sniffMediaType(header);
  return sniffed?.modality === 'video' ? sniffed.mimeType : null;
}

/** Map a detected MIME type to the canonical object-store extension. （検出した MIME タイプを、オブジェクトストアで使う正規の拡張子に対応付ける。未知なら .bin） */
export function extensionForMime(mimeType: string): string {
  const sniffTable: Record<string, string> = {
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'video/x-msvideo': '.avi',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'audio/mpeg': '.mp3',
    'audio/aac': '.aac',
    'audio/wav': '.wav',
    'audio/flac': '.flac',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
    // Non-media policy artifacts (transcripts) promoted into objects/.
    // objects/ に昇格されるメディア以外のポリシー成果物（文字起こし）。
    'text/plain': '.txt',
  };
  return sniffTable[mimeType] ?? '.bin';
}

/** @deprecated S1 name kept for existing imports. （既存の import のために残している S1 時代の名前） */
export const extensionForVideoMime = extensionForMime;

/** Stream a file through SHA-256 without loading it into memory. （ファイル全体をメモリに載せず、ストリームで流して SHA-256 を計算する）
 * 【補足】stream/promises の pipeline() は読み込みストリームをハッシュ（書き込み可能ストリーム）へ
 * 流し込み、完了で resolve、エラーや中断（signal）で reject する Promise を返す。 */
export async function hashFileSha256(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath, signal ? { signal } : {}), hash);
  return hash.digest('hex');
}

/** Number of header bytes read for content sniffing. （内容スニッフィングのために読むヘッダーのバイト数） */
const SNIFF_BYTES = 4096;

/**
 * Cheap pre-gate: sniff a file's header and report the detected modality,
 * or null when the content is not a supported media container. Used by
 * fileUtils to decide omni-vs-legacy BEFORE committing to the fail-closed
 * pipeline — a legitimate .bmp/.tiff (no sniff support) must fall back to
 * the baseline inline path, not hard-fail.
 *
 * 日本語
 * 安価な事前ゲート: ファイルのヘッダーをスニッフィングして検出したモダリティを返す。
 * サポート対象のメディアコンテナでなければ null を返す。fileUtils が、フェイルクローズの
 * パイプラインに乗せる「前」に omni 経路か従来（legacy）経路かを決めるために使う —
 * 正当な .bmp/.tiff（スニッフィング非対応）は失敗させず、基本のインライン経路へ
 * フォールバックさせなければならない。
 * 【補足】このため、この関数は例外を一切投げない契約（never-throws）になっている。
 */
export async function sniffFileModality(
  filePath: string,
): Promise<OmniModality | null> {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    const buf = Buffer.alloc(Math.min(SNIFF_BYTES, stat.size));
    await handle.read(buf, 0, buf.length, 0);
    return sniffMediaType(buf)?.modality ?? null;
  } catch {
    return null;
  } finally {
    // A rejecting close() (EIO/ESTALE on network mounts) must not break the
    // never-throws contract of this pre-gate.
    // close() の失敗（ネットワークマウント上の EIO/ESTALE など）で、この事前ゲートの
    // 「例外を投げない」契約を壊してはならない。
    await handle.close().catch(() => {});
  }
}

/**
 * Recognize a local media file: content sniff (magic bytes) and ffprobe
 * metadata. Throws when the content does not sniff as a supported media
 * container or when probing fails — the omni pipeline fails closed on
 * unrecognizable input. Error messages carry the file's basename only
 * (they can reach model-visible content).
 *
 * Hashing is deliberately NOT part of recognition: the token guard runs on
 * this result, and an input it rejects must not have paid a full-file
 * SHA-256 first. The pipeline hashes after the guard passes.
 *
 * When `expectedModality` is given, a successful sniff of a DIFFERENT
 * modality is rejected (e.g. an .mp3 that is actually an mp4 container).
 *
 * 日本語
 * ローカルのメディアファイルを判定する: 内容のスニッフィング（マジックバイト）と ffprobe の
 * メタデータ取得。内容がサポート対象のメディアコンテナとして判定できない場合や、プローブに
 * 失敗した場合は例外を投げる — omni パイプラインは判定できない入力に対してフェイルクローズする。
 * エラーメッセージにはファイルの basename だけを含める（モデルから見えるコンテンツに
 * 届きうるため。フルパスを漏らさない）。
 *
 * ハッシュ計算は意図的に判定処理に含めていない: トークン guard はこの結果に対して動き、
 * guard が拒否する入力のためにファイル全体の SHA-256 を先に払わせてはならない。
 * パイプラインは guard を通過した後でハッシュを計算する。
 *
 * `expectedModality` が指定された場合、スニッフィングは成功しても「異なる」モダリティなら
 * 拒否する（例: 実際は mp4 コンテナである .mp3）。
 */
export async function recognizeMediaFile(
  filePath: string,
  options?: { expectedModality?: OmniModality; signal?: AbortSignal },
): Promise<RecognizedMedia> {
  // 【補足】分割代入（destructuring）。options が undefined なら空オブジェクトから取り出す。
  const { expectedModality, signal } = options ?? {};
  const handle = await fs.open(filePath, 'r');
  let header: Buffer;
  let sizeBytes: number;
  try {
    const stat = await handle.stat();
    sizeBytes = stat.size;
    const buf = Buffer.alloc(Math.min(SNIFF_BYTES, stat.size));
    await handle.read(buf, 0, buf.length, 0);
    header = buf;
  } finally {
    await handle.close();
  }

  const sniffed = sniffMediaType(header);
  if (!sniffed) {
    throw new Error(
      `File content does not match a supported media container: ${path.basename(filePath)}`,
    );
  }
  if (expectedModality && sniffed.modality !== expectedModality) {
    throw new Error(
      `File content sniffs as ${sniffed.modality} (${sniffed.mimeType}) but was referenced as ${expectedModality}: ${path.basename(filePath)}`,
    );
  }

  const metadata = await probeMediaMetadata(filePath, sniffed.modality, signal);

  return {
    modality: sniffed.modality,
    detectedMimeType: sniffed.mimeType,
    sizeBytes,
    metadata,
  };
}
