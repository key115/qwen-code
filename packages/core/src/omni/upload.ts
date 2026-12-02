/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DashScope の公式な一時アップロード経路のクライアント
// DashScopeUploader を提供する。手順は (1) getPolicy API で短命のアップロード資格情報
// （OSS の署名付きポリシー）を取得 → (2) OSS へ multipart/form-data で POST →
// (3) `oss://<key>` URL を返す。この URL を chat.completions のメディア URL として使うと
// DashScope がサーバー側で解決する。
// 利用元: omni/index.ts（配信パイプライン）、reactive-degrade.ts（劣化後の再アップロード）。
// OSS_URL_PREFIX は reactive-degrade.ts 等で oss:// メディアの判定に使われる。
// 要点: 資格情報はモジュールレベルで短時間キャッシュし、並行アップロードで共有する。
// エラー本文はモデルから見える可能性があるため、要約して返す（生の本文は出さない）。

import { createHash, randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import path from 'node:path';
import { combineAbortSignals } from '../utils/abortController.js';

/** Prefix all DashScope instant-upload URLs share. （DashScope の一時アップロード URL に共通する接頭辞） */
export const OSS_URL_PREFIX = 'oss://';

/** getPolicy response payload (subset we use). （getPolicy レスポンスのペイロード（使う部分のみ）） */
export interface DashScopeUploadPolicy {
  policy: string;
  signature: string;
  upload_dir: string;
  upload_host: string;
  oss_access_key_id: string;
  x_oss_object_acl: string;
  x_oss_forbid_overwrite: string;
  max_file_size_mb?: number;
}

/** Injectable fetch so tests never hit the network. （テストが実ネットワークに出ないよう注入可能にした fetch） */
export type FetchFn = typeof fetch;

export interface DashScopeUploaderOptions {
  /** DashScope API key (Bearer). （DashScope の API キー（Bearer 認証）） */
  apiKey: string;
  /**
   * Chat-completions base URL (e.g. https://dashscope.aliyuncs.com/compatible-mode/v1).
   * The uploads endpoint lives at `<origin>/api/v1/uploads`; only the origin
   * is used. Defaults to the official public endpoint when omitted — but the
   * production gate (isOmniDeliveryActive) requires a concrete DashScope
   * baseUrl, so the credential is never sent to an origin the user did not
   * configure for this provider.
   *
   * 日本語
   * chat-completions のベース URL（例: https://dashscope.aliyuncs.com/compatible-mode/v1）。
   * アップロードのエンドポイントは `<origin>/api/v1/uploads` にあり、使うのはオリジン部分だけ。
   * 省略時は公式の公開エンドポイントが既定値になる — ただし本番のゲート
   * （isOmniDeliveryActive）は具体的な DashScope の baseUrl を要求するので、ユーザーがこの
   * プロバイダー用に設定していないオリジンへ認証情報が送られることはない。
   */
  baseUrl?: string;
  fetchFn?: FetchFn;
}

// 【補足】既定オリジン、getPolicy のタイムアウト（30 秒）、アップロード本体のタイムアウト（15 分）。
const DEFAULT_ORIGIN = 'https://dashscope.aliyuncs.com';
const GET_POLICY_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;
/** Credential reuse window: official policy validity is 300s; 240s keeps
 * a safety margin for the slowest accepted upload start.
 * （資格情報の再利用期間: 公式のポリシー有効期間は 300 秒。240 秒にして、許容される
 * 最も遅いアップロード開始にも安全マージンを残す。） */
const CREDENTIAL_TTL_MS = 240_000;

interface CachedPolicy {
  policy: Promise<DashScopeUploadPolicy>;
  fetchedAt: number;
}

/** Module-level getPolicy cache: uploader instances are created per
 * delivery, so an instance-level cache would never hit. Keyed by
 * origin|model; in-flight promises are shared so N concurrent uploads
 * spawn one credential request (same pattern as the ffmpeg availability
 * cache). Rejections are evicted immediately.
 * （モジュールレベルの getPolicy キャッシュ: アップローダーのインスタンスは配信ごとに作られる
 * ので、インスタンス単位のキャッシュでは決してヒットしない。キーは origin|model（実際には
 * API キーのダイジェストも含む。getPolicy() 参照）。処理中の Promise を共有するので、N 件の
 * 並行アップロードでも資格情報リクエストは 1 回で済む（ffmpeg の利用可否キャッシュと同じ
 * パターン）。失敗（reject）は即座に追い出す。）
 * 【補足】Promise 自体をキャッシュすることで「同時に来たリクエストを 1 本にまとめる」
 * （single-flight / request coalescing）。 */
const credentialCache = new Map<string, CachedPolicy>();

/** Test-only. （テスト専用） */
export function resetCredentialCacheForTests(): void {
  credentialCache.clear();
}

/** Strip everything but safe filename characters for the OSS object key. （OSS のオブジェクトキー用に、安全なファイル名文字以外を取り除く。先頭のドットも除去し、末尾 100 文字に制限） */
function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(-100) : 'file';
}

// 【補足】baseUrl からオリジン（scheme://host:port）だけを取り出す。未指定や不正な URL なら既定オリジン。
function uploadsOriginFromBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) return DEFAULT_ORIGIN;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

/**
 * Compact, injection-resistant summary of an upstream HTTP failure. The raw
 * body is deliberately NOT echoed (it can reach model-visible error text);
 * only the status plus parsed `code`/`message` fields survive, truncated.
 *
 * 日本語
 * 上流の HTTP 失敗を、コンパクトでインジェクションに強い形に要約する。生の本文は意図的に
 * そのまま返さない（モデルから見えるエラーテキストに届きうるため）。残すのはステータスと、
 * パースした `code`/`message` フィールドだけで、それも切り詰める（最大 160 文字）。
 * 【補足】ここでいうインジェクションはプロンプトインジェクション（上流の応答に仕込まれた
 * 指示文がモデルに読まれること）を想定している【推測】。
 */
async function summarizeHttpFailure(res: Response): Promise<string> {
  const body = await res.text().catch(() => '');
  try {
    const parsed = JSON.parse(body) as {
      code?: string;
      message?: string;
      error?: { code?: string; message?: string };
    };
    const code = parsed.code ?? parsed.error?.code;
    const message = parsed.message ?? parsed.error?.message;
    const detail = [code, message]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .join(': ')
      .slice(0, 160);
    if (detail) return `HTTP ${res.status} (${detail})`;
  } catch {
    // Non-JSON body: report the status only.
    // JSON でない本文: ステータスだけを報告する。
  }
  return `HTTP ${res.status}`;
}

/** Rethrow user aborts untouched so cancellation propagates as
 * cancellation instead of being wrapped into a generic failure. Timeout
 * aborts (combined signal fired without the user signal) are NOT
 * rethrown — a timeout is a failure, not a cancellation.
 * （ユーザーによる中断はそのまま再スローし、キャンセルが汎用的な失敗に包まれずキャンセルとして
 * 伝播するようにする。タイムアウトによる中断（ユーザーのシグナルは発火せず、合成シグナルだけが
 * 発火した場合）は再スローしない — タイムアウトはキャンセルではなく失敗だから。） */
function rethrowIfAborted(err: unknown, signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw err;
}

/** Abort-shaped rejection reason for a caller whose signal fired. （シグナルが発火した呼び出し元向けの、中断（AbortError）形式の reject 理由） */
function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException('This operation was aborted', 'AbortError')
  );
}

/**
 * Settle with `shared` unless `signal` aborts first. The shared promise is
 * never cancelled — it keeps running for the other cache consumers — while
 * this caller rejects with its own abort reason. The abort listener is
 * removed as soon as the shared promise settles, so racing against a
 * long-lived caller signal does not accumulate listeners.
 *
 * 日本語
 * `signal` が先に中断しない限り `shared` の結果で決着する。共有 Promise は決してキャンセル
 * されない — 他のキャッシュ利用者のために走り続ける — 一方で、この呼び出し元だけが自分の
 * 中断理由で reject される。abort リスナーは共有 Promise が決着した時点ですぐ外されるので、
 * 長寿命の呼び出し元シグナルと競争させてもリスナーが溜まっていかない。
 * 【補足】ジェネリクス `<T>` は Java のジェネリックメソッドと同じ考え方。
 */
function raceWithSignal<T>(
  shared: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return shared;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    shared.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Client for DashScope's official temporary upload channel:
 * getPolicy → OSS multipart form POST → `oss://` URL usable as a media
 * URL in chat completions when the request carries the
 * `X-DashScope-OssResourceResolve: enable` header.
 *
 * S1 scope: no credential cache and no upload cache — every call performs
 * a fresh getPolicy + upload (S3 adds both). Files are streamed from disk
 * via openAsBlob, never buffered whole in memory.
 *
 * 日本語
 * DashScope 公式の一時アップロード経路のクライアント:
 * getPolicy → OSS への multipart フォーム POST → リクエストが
 * `X-DashScope-OssResourceResolve: enable` ヘッダーを持つとき chat completions の
 * メディア URL として使える `oss://` URL。
 *
 * S1 の範囲: 資格情報キャッシュもアップロードキャッシュも無い — 毎回 getPolicy と
 * アップロードを新たに行う（S3 で両方を追加する）。ファイルは openAsBlob でディスクから
 * ストリームされ、メモリに丸ごと読み込まれることはない。
 * 【注意: 実装との差異】「資格情報キャッシュが無い」という S1 時点の記述は古い。現在は
 * モジュールレベルの credentialCache（240 秒）で getPolicy の結果を再利用しており、
 * アップロードキャッシュも別ファイル upload-cache.ts（OmniUploadCache）として存在する。
 */
export class DashScopeUploader {
  private readonly apiKey: string;
  private readonly origin: string;
  private readonly fetchFn: FetchFn;

  constructor(options: DashScopeUploaderOptions) {
    this.apiKey = options.apiKey;
    this.origin = uploadsOriginFromBaseUrl(options.baseUrl);
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /** Fetch a short-lived upload policy bound to `model`, reusing a cached
   * credential within its validity window.
   * （`model` に紐付いた短命のアップロードポリシーを取得する。有効期間内であれば
   * キャッシュ済みの資格情報を再利用する。） */
  async getPolicy(
    model: string,
    signal?: AbortSignal,
  ): Promise<DashScopeUploadPolicy> {
    // Include the credential identity: two API keys on the same origin
    // must not share upload policies (each policy scopes an account's
    // upload_dir).
    // 資格情報の識別子もキーに含める: 同じオリジン上の 2 つの API キーがアップロードポリシーを
    // 共有してはならない（各ポリシーはそのアカウントの upload_dir に限定される）。
    // 【補足】API キーそのものではなく sha256 の先頭 16 文字をキーに使い、メモリ上にも生のキーを残さない。
    const keyDigest = createHash('sha256')
      .update(this.apiKey)
      .digest('hex')
      .slice(0, 16);
    const cacheKey = `${this.origin}|${model}|${keyDigest}`;
    const cached = credentialCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < CREDENTIAL_TTL_MS) {
      return raceWithSignal(cached.policy, signal);
    }
    // The shared fetch runs under the internal timeout only — never a
    // caller's signal. A caller-owned signal aborting a shared promise
    // would poison it for every other caller awaiting the same entry;
    // instead each caller races the shared promise against its own
    // signal below, so an abort rejects that caller alone.
    // 共有の取得処理は内部タイムアウトだけで動かす — 呼び出し元のシグナルは決して使わない。
    // 呼び出し元所有のシグナルが共有 Promise を中断すると、同じエントリを待つ他のすべての
    // 呼び出し元にとってそれが汚染されてしまう。代わりに、各呼び出し元が下で共有 Promise と
    // 自分のシグナルを競争させるので、中断はその呼び出し元だけを reject する。
    const entry: CachedPolicy = {
      fetchedAt: Date.now(),
      policy: this.fetchPolicy(model),
    };
    credentialCache.set(cacheKey, entry);
    entry.policy.catch(() => {
      // Never cache a failed credential fetch. This handler also keeps an
      // abandoned shared rejection (all racers already aborted) from
      // surfacing as an unhandled rejection.
      // 失敗した資格情報の取得は決してキャッシュしない。このハンドラーは、見捨てられた共有の
      // reject（競争していた全員がすでに中断済み）が未処理の reject（unhandled rejection）として
      // 表面化するのも防ぐ。
      if (credentialCache.get(cacheKey) === entry) {
        credentialCache.delete(cacheKey);
      }
    });
    return raceWithSignal(entry.policy, signal);
  }

  /** Uncached policy fetch. Runs solely under the internal timeout; caller
   * signals are handled per-caller in getPolicy so one caller's abort never
   * contaminates the shared cached promise.
   * （キャッシュを介さないポリシー取得。内部タイムアウトのもとでのみ動く。呼び出し元の
   * シグナルは getPolicy で呼び出し元ごとに扱うので、ある呼び出し元の中断がキャッシュ済みの
   * 共有 Promise を汚染することはない。） */
  private async fetchPolicy(model: string): Promise<DashScopeUploadPolicy> {
    const url = new URL('/api/v1/uploads', this.origin);
    url.searchParams.set('action', 'getPolicy');
    url.searchParams.set('model', model);

    // The combined signal must stay live until the response BODY has been
    // consumed, not just until headers arrive — undici cancels in-flight
    // body reads through the request signal, so cleaning up earlier would
    // leave a stalled body read unabortable (no timeout, no ESC).
    // 合成シグナルはヘッダー到着までではなく、レスポンス「本文」を消費し終えるまで生かして
    // おかなければならない — undici（Node の fetch 実装）は処理中の本文読み込みをリクエストの
    // シグナル経由でキャンセルするので、早く後始末すると、止まった本文読み込みを中断できなく
    // なる（タイムアウトも ESC も効かない）。
    const combined = combineAbortSignals([], {
      timeoutMs: GET_POLICY_TIMEOUT_MS,
    });
    let failureSummary: string | undefined;
    let payload: { data?: Partial<DashScopeUploadPolicy> } | undefined;
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: combined.signal,
      });
      if (res.ok) {
        try {
          payload = (await res.json()) as typeof payload;
        } catch (err) {
          if (combined.signal.aborted) throw err;
          payload = undefined; // Malformed JSON → incomplete-payload error. （不正な JSON → 下で「不完全なペイロード」エラーになる）
        }
      } else {
        failureSummary = await summarizeHttpFailure(res);
      }
    } catch (err) {
      throw new Error(
        `DashScope upload getPolicy request failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      combined.cleanup();
    }
    if (failureSummary) {
      throw new Error(`DashScope upload getPolicy failed: ${failureSummary}`);
    }
    // 【補足】必須フィールドが 1 つでも欠けていればエラー（後段の OSS POST が必ず失敗するため）。
    const data = payload?.data;
    if (
      !data?.policy ||
      !data.signature ||
      !data.upload_dir ||
      !data.upload_host ||
      !data.oss_access_key_id ||
      !data.x_oss_object_acl ||
      !data.x_oss_forbid_overwrite
    ) {
      throw new Error(
        'DashScope upload getPolicy returned an incomplete policy payload.',
      );
    }
    return data as DashScopeUploadPolicy;
  }

  /**
   * Upload a local file under a fresh policy for `model`. Returns the
   * `oss://` URL DashScope resolves at inference time.
   *
   * 日本語
   * `model` 用の新しいポリシーのもとでローカルファイルをアップロードする。DashScope が
   * 推論時に解決する `oss://` URL を返す。
   * 【補足】実際には getPolicy() のキャッシュにより、有効期間内のポリシーが再利用されうる
   * （「新しい（fresh）」は厳密ではない）。オブジェクトキーは
   * `<upload_dir>/<UUID 先頭 8 文字>-<無害化したファイル名>` で、衝突を避けている。
   */
  async uploadFile(params: {
    filePath: string;
    model: string;
    mimeType: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const { filePath, model, mimeType, signal } = params;
    const policy = await this.getPolicy(model, signal);

    const key = `${policy.upload_dir}/${randomUUID().slice(0, 8)}-${sanitizeFileName(
      path.basename(filePath),
    )}`;

    const form = new FormData();
    // Field order mirrors the documented OSS PostObject contract: all
    // policy fields must precede the file part.
    // フィールドの順序は、文書化された OSS PostObject の取り決めに合わせる: ポリシー関連の
    // フィールドはすべてファイルパートより前に置かなければならない。
    form.append('OSSAccessKeyId', policy.oss_access_key_id);
    form.append('Signature', policy.signature);
    form.append('policy', policy.policy);
    form.append('x-oss-object-acl', policy.x_oss_object_acl);
    form.append('x-oss-forbid-overwrite', policy.x_oss_forbid_overwrite);
    form.append('key', key);
    form.append('success_action_status', '200');

    let blob: Blob;
    try {
      blob = await openAsBlob(filePath, { type: mimeType });
    } catch (err) {
      throw new Error(
        `Failed to open file for upload: ${path.basename(filePath)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    form.append('file', blob, path.basename(filePath));

    // Keep the combined signal live through the body handling (see
    // getPolicy for why cleanup must not run at headers-arrival time).
    // 合成シグナルを本文の処理が終わるまで生かしておく（ヘッダー到着時点で後始末してはならない
    // 理由は getPolicy を参照）。
    // 【補足】その説明は実際には getPolicy() ではなく fetchPolicy() 内のコメントにある。
    // こちらはユーザーのシグナルとタイムアウトの両方を合成する点が fetchPolicy() と異なる。
    const combined = combineAbortSignals([signal], {
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
    let failureSummary: string | undefined;
    try {
      const res = await this.fetchFn(policy.upload_host, {
        method: 'POST',
        body: form,
        signal: combined.signal,
      });
      if (res.ok) {
        // 【補足】成功時の本文は不要なので読み捨て（cancel）て接続資源を解放する。
        await res.body?.cancel().catch(() => {});
      } else {
        failureSummary = await summarizeHttpFailure(res);
      }
    } catch (err) {
      rethrowIfAborted(err, signal);
      throw new Error(
        `DashScope media upload failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      combined.cleanup();
    }
    if (failureSummary) {
      throw new Error(`DashScope media upload failed: ${failureSummary}`);
    }
    return `${OSS_URL_PREFIX}${key}`;
  }
}
