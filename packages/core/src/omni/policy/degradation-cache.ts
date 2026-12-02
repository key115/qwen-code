/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { OmniJsonCacheFile } from '../json-cache-file.js';
import { OBJECT_EXTENSION_RE } from '../storage.js';
// 【補足】このファイルの役割: Omni の「劣化（degradation）結果キャッシュ」。例えば大きな動画を
// 縮小トランスコードした結果を `.qwen/omni/policy-cache.json` に (元オブジェクトの sha256,
// ポリシー指紋) → 派生オブジェクトの識別情報 として永続化し、同じポリシーを同じメディアに
// 再適用するとき数分かかる変換をスキップできるようにする。
// 呼び出し元: ./orchestrator.ts（キャッシュの参照・保存、computePolicyFingerprint）、
// ../gc.ts / ../recovery.ts（オブジェクト消失時の削除）、../index.ts（インスタンス生成）、
// ./model-call-collection.ts（設定ハッシュの計算に computePolicyFingerprint を流用）。
// ファイル I/O の直列化・アトミック書き込みは ../json-cache-file.ts の OmniJsonCacheFile が担う。

/**
 * Identity of one degradation result (decision D2): everything the
 * orchestrator needs to reuse a previously transcoded derivative without
 * re-running the tool — the derived object's content hash (locating it in
 * `objects/`), the extension it was stored under (storage.ts convention:
 * leading dot), and the disclosure text that must accompany the lossy
 * derivative on every delivery.
 *
 * 日本語
 * 劣化結果 1 件の識別情報（決定 D2）: ツールを再実行せずに、以前トランスコードした派生物を
 * オーケストレーターが再利用するのに必要なものすべて — 派生オブジェクトの内容ハッシュ
 * （`objects/` 内の位置を特定する）、保存時の拡張子（storage.ts の慣例: 先頭にドット）、そして
 * 非可逆な派生物を送るたびに必ず添える開示（disclosure）テキスト。
 */
export interface DegradationCacheEntry {
  degradedSha256: string;
  /** Object-store extension INCLUDING the leading dot (".jpg"). */
  /** 日本語: オブジェクトストアの拡張子。先頭のドットを「含む」（".jpg"）。 */
  extension: string;
  /** Disclosure the tool emitted (D8) — redelivered verbatim on reuse. */
  /** 日本語: ツールが出力した開示文（D8）— 再利用時にそのまま再送する。 */
  disclosure: string;
  mimeType: string;
  /** `metadata.omniRole` the tool stamped on the artifact, when any —
   * without it a cache hit would strip the role a fresh derivation
   * carries, changing downstream artifact matching between the first run
   * and every cached rerun. */
  /** 日本語: ツールが成果物に付けた `metadata.omniRole`（あれば）— これが無いと、キャッシュヒット時に
   * 新規の派生処理なら付くはずの役割（role）が落ち、初回実行とキャッシュ再実行とで下流の成果物照合が
   * 変わってしまう。 */
  role?: string;
  createdAt: string;
}

/** Ceiling on a cached disclosure's length. Disclosures are one-line
 * summaries (tens of characters in practice); the cache file is
 * workspace-shippable, and an unbounded field served verbatim into
 * model-visible content would hand a hostile repo an arbitrarily large
 * prompt-stuffing channel on every cache hit. */
/** 日本語: キャッシュされた開示文の長さの上限。開示文は 1 行の要約（実際は数十文字）である。
 * キャッシュファイルはワークスペースに含めて配布できてしまうので、上限のないフィールドを
 * モデルに見える内容へそのまま出すと、悪意あるリポジトリにキャッシュヒットのたびに任意の大きさの
 * プロンプト詰め込み（prompt-stuffing）経路を与えることになる。 */
export const MAX_CACHED_DISCLOSURE_LENGTH = 2048;

/** Io params are per-invocation plumbing, never policy identity: the same
 * policy applied to the same object must hit regardless of where the
 * source file sat or which staging dir the run used. `resourceId` joins
 * them for gated model calls — the session handle names the same bytes the
 * hash already keys, and it is freshly minted every session, so leaving it
 * in would make every session re-derive identical work. */
/** 日本語: io パラメーターは呼び出しごとの配管であり、ポリシーの識別情報ではない: 同じポリシーを
 * 同じオブジェクトに適用したら、元ファイルの場所や実行が使ったステージングディレクトリに関係なく
 * ヒットしなければならない。モデル呼び出しを伴う（gated）場合は `resourceId` もこれに加わる —
 * セッションハンドルはハッシュがすでにキーにしているのと同じバイト列を指し、しかもセッションごとに
 * 新規発行されるので、残すとセッションごとに同じ作業を再派生してしまう。 */
const FINGERPRINT_EXCLUDED_KEYS = new Set([
  'inputPath',
  'outputDir',
  'resourceId',
]);

/** Deterministic JSON: objects serialized with sorted keys at every
 * depth, so `{a,b}` and `{b,a}` fingerprint identically. */
/** 日本語: 決定的な（deterministic）JSON: オブジェクトはすべての深さでキーをソートして直列化するので、
 * `{a,b}` と `{b,a}` は同じ指紋になる。
 * 【補足】JSON.stringify(undefined) は undefined を返すため `?? 'null'` で補っている。 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`)
      .join(',');
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * `policyFingerprint = sha256(toolName + normalized arguments + tool
 * version)` (decision D2). Arguments are normalized by dropping the
 * per-invocation io params and key-sorting the rest, so semantically
 * identical calls fingerprint identically. `toolVersion` exists to
 * invalidate cached results when a tool's transcode behavior changes
 * without any argument changing.
 *
 * 日本語
 * `policyFingerprint = sha256(toolName + 正規化した引数 + ツールのバージョン)`（決定 D2）。
 * 引数は、呼び出しごとの io パラメーターを除き、残りをキーでソートして正規化するので、意味的に
 * 同一の呼び出しは同じ指紋になる。`toolVersion` は、引数が変わらないままツールの変換の振る舞いが
 * 変わったときに、キャッシュ済み結果を無効化するために存在する。
 */
export function computePolicyFingerprint(
  toolName: string,
  args: Record<string, unknown>,
  toolVersion = '1',
): string {
  const tunables: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (!FINGERPRINT_EXCLUDED_KEYS.has(k) && v !== undefined) {
      tunables[k] = v;
    }
  }
  return createHash('sha256')
    .update(`${toolName}\n${stableStringify(tunables)}\n${toolVersion}`)
    .digest('hex');
}

/**
 * Persistent map from `(originalSha256, policyFingerprint)` to the
 * degraded derivative's identity (decision D2). Lives at
 * `.qwen/omni/policy-cache.json`; a hit whose object still exists in
 * `objects/` lets the orchestrator skip a minutes-long transcode. The
 * existence check is the orchestrator's job — this cache only answers
 * "what did this policy produce last time".
 *
 * File mechanics (serialized ops, atomic writes, corrupt backup+rebuild,
 * unreadable-file no-op) are shared with the upload cache via
 * {@link OmniJsonCacheFile}. Entries carry no TTL: identities are
 * content-addressed and never go stale — they are invalidated
 * explicitly when the underlying object disappears (GC/corruption).
 *
 * 日本語
 * `(originalSha256, policyFingerprint)` から劣化派生物の識別情報への永続マップ（決定 D2）。
 * `.qwen/omni/policy-cache.json` に置かれる。ヒットしたオブジェクトがまだ `objects/` に存在すれば、
 * オーケストレーターは数分かかるトランスコードを省略できる。存在確認はオーケストレーターの仕事で、
 * このキャッシュは「このポリシーが前回何を生成したか」に答えるだけ。
 *
 * ファイルの仕組み（操作の直列化、アトミック書き込み、破損時のバックアップ＋再構築、読めない
 * ファイルでの no-op）は {@link OmniJsonCacheFile} を通じてアップロードキャッシュと共有している。
 * エントリには TTL が無い: 識別情報は内容アドレス方式（content-addressed）で古くならない —
 * 元のオブジェクトが消えたとき（GC/破損）に明示的に無効化される。
 *
 * 【補足】file.access(初期値, コールバック) はファイルを読み込んでエントリ辞書をコールバックに渡し、
 * コールバックが `changed: true` を返したときだけ書き戻す（読み取り→変更→書き込みを直列化）。
 */
export class OmniDegradationCache {
  private readonly file: OmniJsonCacheFile<DegradationCacheEntry>;

  constructor(omniRootDir: string) {
    this.file = new OmniJsonCacheFile(
      path.join(omniRootDir, 'policy-cache.json'),
      'omni:policy-cache',
    );
  }

  // 【補足】キャッシュキーは「元 sha256|ポリシー指紋」の文字列連結。
  private key(originalSha256: string, policyFingerprint: string): string {
    return `${originalSha256}|${policyFingerprint}`;
  }

  // 【補足】キャッシュを引く。壊れた・不正なエントリは削除して null（ミス）を返す。
  async get(
    originalSha256: string,
    policyFingerprint: string,
  ): Promise<DegradationCacheEntry | null> {
    return this.file.access<DegradationCacheEntry | null>(null, (entries) => {
      const key = this.key(originalSha256, policyFingerprint);
      const entry = entries[key];
      if (!entry) return { result: null };
      // The cache file sits inside the workspace (`.qwen/omni/`), so a
      // hostile repository can ship a crafted one. Entries are only
      // trusted when every field that later becomes a filesystem path or
      // a model-visible text is well-formed: the hash must be exactly
      // 64-hex (it addresses the object store), the extension a single
      // dotted component (no traversal segments), and the disclosure
      // non-empty (lossy reuse without disclosure would silently break
      // the D8 invariant) and bounded (an unbounded field served
      // verbatim into model-visible content is a prompt-stuffing
      // channel). Malformed entries are dropped, not served —
      // the orchestrator then re-derives and overwrites them.
      //
      // 日本語
      // キャッシュファイルはワークスペース内（`.qwen/omni/`）にあるので、悪意あるリポジトリが細工した
      // ものを同梱できる。後でファイルシステムのパスやモデルに見えるテキストになるすべてのフィールドが
      // 正しい形のときだけエントリを信頼する: ハッシュはちょうど 64 桁の 16 進（オブジェクトストアの
      // アドレスになる）、拡張子はドット付きの単一要素（パス走査の要素を含まない）、開示文は空でなく
      // （開示なしの非可逆再利用は D8 の不変条件を黙って壊す）かつ上限内（上限のないフィールドを
      // モデルに見える内容へそのまま出すとプロンプト詰め込み経路になる）。不正なエントリは提供せず削除し、
      // オーケストレーターはその後に再派生して上書きする。
      if (
        !/^[0-9a-f]{64}$/.test(entry.degradedSha256) ||
        typeof entry.extension !== 'string' ||
        !OBJECT_EXTENSION_RE.test(entry.extension) ||
        typeof entry.disclosure !== 'string' ||
        entry.disclosure.length === 0 ||
        entry.disclosure.length > MAX_CACHED_DISCLOSURE_LENGTH ||
        typeof entry.mimeType !== 'string' ||
        entry.mimeType.length === 0 ||
        (entry.role !== undefined &&
          (typeof entry.role !== 'string' || entry.role.length === 0))
      ) {
        delete entries[key];
        return { result: null, changed: true };
      }
      return { result: entry };
    });
  }

  // 【補足】派生結果を保存する。`Omit<T, 'createdAt'>` は T から createdAt を除いた型（作成時刻はここで付与）。
  async put(
    originalSha256: string,
    policyFingerprint: string,
    entry: Omit<DegradationCacheEntry, 'createdAt'>,
  ): Promise<void> {
    return this.file.access(undefined, (entries) => {
      entries[this.key(originalSha256, policyFingerprint)] = {
        ...entry,
        createdAt: new Date().toISOString(),
      };
      return { result: undefined, changed: true };
    });
  }

  /** Drop every policy result derived FROM the object (source object
   * gone/corrupt — GC cascade). */
  /** 日本語: そのオブジェクト「から」派生したすべてのポリシー結果を削除する（元オブジェクトが
   * 消失/破損 — GC の連鎖削除）。 */
  async removeByOriginalSha256(originalSha256: string): Promise<void> {
    return this.file.access(undefined, (entries) => {
      const prefix = `${originalSha256}|`;
      let changed = false;
      for (const k of Object.keys(entries)) {
        if (k.startsWith(prefix)) {
          delete entries[k];
          changed = true;
        }
      }
      return { result: undefined, changed };
    });
  }

  /** Drop every entry POINTING AT the derived object (derivative
   * gone/corrupt — the next run must re-transcode, not chase a missing
   * object). */
  /** 日本語: その派生オブジェクト「を指す」すべてのエントリを削除する（派生物が消失/破損 —
   * 次回の実行では欠けたオブジェクトを追うのではなく、トランスコードし直さなければならない）。 */
  async removeByDegradedSha256(degradedSha256: string): Promise<void> {
    return this.file.access(undefined, (entries) => {
      let changed = false;
      for (const [k, v] of Object.entries(entries)) {
        if (v.degradedSha256 === degradedSha256) {
          delete entries[k];
          changed = true;
        }
      }
      return { result: undefined, changed };
    });
  }
}
