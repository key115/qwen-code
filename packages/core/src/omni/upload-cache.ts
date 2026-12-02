/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DashScope にアップロード済みのメディアの一時 URL（oss://）を
// `.qwen/omni/upload-cache.json` にキャッシュする OmniUploadCache を提供する。同じ内容
// （sha256）を同じモデル・同じ認証スコープで再送するとき、再アップロードを省略できる。
// 利用元: omni/index.ts（配信パイプライン）、reactive-degrade.ts（URL → sha256 の逆引き）、
// recovery.ts（破損オブジェクトの連鎖削除）。ファイル I/O の詳細は json-cache-file.ts の
// OmniJsonCacheFile（直列化・アトミック書き込み・破損時のバックアップ）に委譲している。

import path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { OmniJsonCacheFile } from './json-cache-file.js';

const debugLogger = createDebugLogger('omni:upload-cache');

/** Default oss:// URL validity horizon: 47h (official 48h minus margin). （oss:// URL の既定の有効期限: 47 時間（公式の 48 時間から余裕分を引いた値）） */
export const DEFAULT_UPLOAD_CACHE_TTL_HOURS = 47;

/** Hard ceiling for any configured TTL: the server-side URL dies at 48h,
 * so a longer local TTL would confidently serve dead URLs.
 * （設定する TTL の絶対上限: サーバー側の URL は 48 時間で失効するので、それより長い
 * ローカル TTL だと失効した URL を自信満々に返してしまう。） */
const MAX_UPLOAD_CACHE_TTL_HOURS = 48;

interface UploadCacheEntry {
  ossUrl: string;
  uploadedAt: string;
  expiresAt: string;
}

/**
 * Persistent map from object identity to a still-valid DashScope temporary
 * URL: `(sha256, model, scope) → { ossUrl, uploadedAt, expiresAt }`
 * (storage design §8). Lives at `.qwen/omni/upload-cache.json`.
 *
 * File mechanics (serialized ops, atomic writes, corrupt backup+rebuild,
 * unreadable-file no-op) live in {@link OmniJsonCacheFile}. Entry
 * invariants:
 *
 * - the cache file is the ONLY place an oss:// URL is persisted by omni —
 *   the URL is a delivery cache, never an identity;
 * - keys include the model: the docs declare uploads model-bound (looser
 *   in practice, but honored conservatively);
 * - keys include a caller-supplied scope: the pipeline passes a
 *   fingerprint of (baseUrl, apiKey), so entries never cross endpoints or
 *   credentials. `invalidateByUrl` scans by URL and is scope-agnostic by
 *   design — the pipeline only knows the URL the server rejected, not
 *   which scope minted it. Pre-scope 2-part keys simply never match again
 *   and age out via TTL;
 * - expired entries are misses; they are pruned on read and swept
 *   wholesale on every {@link put} (so never-read-again entries cannot
 *   accumulate forever);
 * - writes are last-writer-wins across processes — acceptable for the
 *   experiment (worst case: a lost entry causes one extra re-upload).
 *
 * 日本語
 * オブジェクトの同一性から、まだ有効な DashScope の一時 URL への永続マップ:
 * `(sha256, model, scope) → { ossUrl, uploadedAt, expiresAt }`（ストレージ設計 §8）。
 * 置き場所は `.qwen/omni/upload-cache.json`。
 *
 * ファイルの仕組み（操作の直列化、アトミック書き込み、破損時のバックアップと再構築、
 * 読めないファイルなら何もしない）は {@link OmniJsonCacheFile} にある。エントリの不変条件:
 *
 * - キャッシュファイルは omni が oss:// URL を永続化する「唯一の」場所 —
 *   URL は配信用のキャッシュであって、決して識別子ではない;
 * - キーにはモデルを含める: ドキュメントではアップロードはモデルに紐付くとされている
 *   （実際はもっと緩いが、保守的にそれに従う）;
 * - キーには呼び出し元が与えるスコープを含める: パイプラインは (baseUrl, apiKey) の指紋を
 *   渡すので、エントリがエンドポイントや認証情報をまたぐことはない。`invalidateByUrl` は
 *   URL で走査し、設計上スコープを問わない — パイプラインはサーバーが拒否した URL しか知らず、
 *   どのスコープがそれを発行したかは知らないため。スコープ導入前の 2 要素のキーは単に
 *   二度と一致せず、TTL で消えていく;
 * - 期限切れのエントリはミス扱い。読み取り時に刈り取られ、{@link put} のたびに一括で
 *   掃除される（二度と読まれないエントリが永遠に溜まることはない）;
 * - 書き込みはプロセス間で後勝ち（last-writer-wins）— 実験段階としては許容範囲
 *   （最悪でも、失われたエントリのせいで再アップロードが 1 回増えるだけ）。
 *
 * 【補足】キー形式は `${sha256}|${model}|${scope}`（key() メソッド参照）。
 */
export class OmniUploadCache {
  private readonly file: OmniJsonCacheFile<UploadCacheEntry>;
  private readonly ttlMs: number;
  private readonly scope: string;

  constructor(
    omniRootDir: string,
    ttlHours = DEFAULT_UPLOAD_CACHE_TTL_HOURS,
    scope = '',
  ) {
    this.file = new OmniJsonCacheFile(
      path.join(omniRootDir, 'upload-cache.json'),
      'omni:upload-cache',
    );
    // Positive TTLs are clamped to the 48h server URL lifetime — a
    // configured 168 must not outlive the URL. 0/negative still disables.
    // 正の TTL はサーバー URL の寿命 48 時間で頭打ちにする — 設定値 168 が URL より長生き
    // してはならない。0 や負の値は引き続きキャッシュ無効を意味する。
    this.ttlMs = Math.min(ttlHours, MAX_UPLOAD_CACHE_TTL_HOURS) * 3600_000;
    this.scope = scope;
  }

  /** TTL of 0 (or negative) disables the cache entirely. （TTL が 0（または負）ならキャッシュを完全に無効化する） */
  get enabled(): boolean {
    return this.ttlMs > 0;
  }

  private key(sha256: string, model: string): string {
    return `${sha256}|${model}|${this.scope}`;
  }

  /** Valid cached URL or null. Expired entries are pruned on read. （有効なキャッシュ済み URL か null。期限切れのエントリは読み取り時に刈り取る）
   * 【補足】file.access() のコールバックは `{ result, changed }` を返し、changed が true の
   * ときだけファイルに書き戻される（json-cache-file.ts の access() の契約）。 */
  async get(sha256: string, model: string): Promise<string | null> {
    if (!this.enabled) return null;
    return this.file.access<string | null>(null, (entries) => {
      const k = this.key(sha256, model);
      const entry = entries[k];
      if (!entry) return { result: null };
      const expiresAtMs = Date.parse(entry.expiresAt);
      // Malformed timestamps (NaN) must expire, not live forever.
      // 不正なタイムスタンプ（NaN）は永遠に生き残らせず、期限切れとして扱う。
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
        delete entries[k];
        return { result: null, changed: true };
      }
      return { result: entry.ossUrl };
    });
  }

  // 【補足】アップロード直後に呼ばれ、URL と期限（現在 + TTL）を記録する。
  async put(sha256: string, model: string, ossUrl: string): Promise<void> {
    if (!this.enabled) return;
    return this.file.access(undefined, (entries) => {
      const now = Date.now();
      entries[this.key(sha256, model)] = {
        ossUrl,
        uploadedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.ttlMs).toISOString(),
      };
      // Wholesale sweep of expired entries: `get()` prunes only the key it
      // was asked about, so entries that are never read again would
      // otherwise accumulate forever — every load/save re-parses and
      // rewrites the whole table, monotonically slowing with dead history.
      // put() is the natural hook: it already holds the serialized write.
      // 期限切れエントリの一括掃除: `get()` は問い合わせられたキーしか刈り取らないので、
      // 二度と読まれないエントリは放っておくと永遠に溜まる — 毎回の読み書きでテーブル全体を
      // 再パース・再書き込みするため、死んだ履歴とともに単調に遅くなっていく。
      // put() はちょうど良いフック: すでに直列化された書き込みを保持しているから。
      for (const [k, v] of Object.entries(entries)) {
        const t = Date.parse(v.expiresAt);
        if (!Number.isFinite(t) || t <= now) delete entries[k];
      }
      return { result: undefined, changed: true };
    });
  }

  /**
   * Reverse lookup: the object hash behind a delivered oss:// URL.
   *
   * Serves the reactive server-limit fallback, which only knows the URL
   * embedded in the rejected request and must find the local object to
   * degrade. Scope-agnostic like {@link invalidateByUrl} (the caller
   * knows the URL, not the endpoint scope that minted it); expired
   * entries still resolve — the URL was just sent, so the object mapping
   * is trustworthy even if the cached URL is past its validity horizon.
   *
   * 日本語
   * 逆引き: 配信済みの oss:// URL の背後にあるオブジェクトのハッシュを返す。
   *
   * 事後対応型のサーバー上限フォールバック（reactive-degrade.ts）のためのもの。そこでは
   * 拒否されたリクエストに埋め込まれた URL しか分からず、劣化させるローカルのオブジェクトを
   * 見つける必要がある。{@link invalidateByUrl} と同様にスコープを問わない（呼び出し元は URL を
   * 知っているが、それを発行したエンドポイントのスコープは知らない）。期限切れのエントリも
   * 解決する — その URL はたった今送られたものなので、キャッシュ済み URL が有効期限を過ぎて
   * いてもオブジェクトとの対応は信頼できる。
   */
  async findSha256ByUrl(ossUrl: string): Promise<string | null> {
    return this.file.access<string | null>(null, (entries) => {
      for (const [k, v] of Object.entries(entries)) {
        if (v.ossUrl === ossUrl) {
          const sha256 = k.split('|', 1)[0];
          if (sha256) return { result: sha256 };
        }
      }
      return { result: null };
    });
  }

  /**
   * Drop every entry pointing at a server-side-invalidated URL.
   *
   * Deliberately ignores the `enabled` flag: even for ttlHours-0 users
   * this must clear stale entries persisted before the cache was
   * disabled, and it serves the recovery cascade. The URL scan is
   * scope-agnostic on purpose — the caller only knows the rejected URL,
   * not which endpoint scope minted it.
   *
   * 日本語
   * サーバー側で無効化された URL を指すエントリをすべて削除する。
   *
   * 意図的に `enabled` フラグを無視する: ttlHours が 0 のユーザーでも、キャッシュを無効化する
   * 前に永続化された古いエントリを消す必要があり、またリカバリの連鎖処理にも使われるため。
   * URL の走査がスコープを問わないのも意図的 — 呼び出し元は拒否された URL しか知らず、
   * それを発行したエンドポイントのスコープは知らない。
   */
  async invalidateByUrl(ossUrl: string): Promise<void> {
    return this.file.access(undefined, (entries) => {
      let changed = false;
      for (const [k, v] of Object.entries(entries)) {
        if (v.ossUrl === ossUrl) {
          delete entries[k];
          changed = true;
        }
      }
      if (changed) {
        debugLogger.debug(`invalidated upload cache entries for ${ossUrl}`);
      }
      return { result: undefined, changed };
    });
  }

  /**
   * Drop all entries for an object (GC/corruption cascade). Ignores the
   * `enabled` flag for the same reason as {@link invalidateByUrl}. The
   * prefix match spans models AND scopes — intended: a corrupt object is
   * corrupt for every endpoint.
   *
   * 日本語
   * あるオブジェクトのエントリをすべて削除する（GC/破損時の連鎖処理）。{@link invalidateByUrl} と
   * 同じ理由で `enabled` フラグを無視する。前方一致はモデルとスコープの「両方」をまたぐ —
   * 意図どおり: 破損したオブジェクトはどのエンドポイントにとっても破損しているから。
   */
  async removeBySha256(sha256: string): Promise<void> {
    return this.file.access(undefined, (entries) => {
      const prefix = `${sha256}|`;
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
}
