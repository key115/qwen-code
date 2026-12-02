/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネス（サーバー常駐のエージェント実行ホスト）に
// 「サイドクエリ（side query）」用の HTTP ルートを登録する。サイドクエリとは、本線の会話ターンとは
// 別に、確定済みの会話履歴をもとにモデルへ 1 回だけ問い合わせる処理で、種類は次の 2 つ:
// - btw: 会話の横道の質問（"by the way"）に答える
// - recap: これまでの会話の要約を生成する（<recap>...</recap> タグで返させる）
// 全体の流れ:
// 1. 管理サーバーが POST /side-queries で依頼（Submission）を投げる → 202 で即応答し、非同期実行
// 2. 実行側は依頼に含まれる Store（管理サーバー側の保存領域）の URL とトークンを使い、
//    凍結済み入力（/input）・モデル設定（/model-config）・会話ジャーナル（/transactions）を取得
// 3. ジャーナルの整合性（リビジョン連番・ダイジェスト）を検証し、モデルへのリクエストを組み立てて
//    Store に公開（/resources/stage, /input-ready）、/running で実行権を確定させる
// 4. モデルを呼び出し、ハートビート（/heartbeat）で所有権を確認しながら途中経過を /result に送る
// 5. 最終結果（完了・失敗・中断）を /result に書き込む
// 呼び出し元: packages/cli/src/serve/server.ts（Hosted ハーネス有効時に registerHostedSideQueryRoutes）。
// 関連: packages/core/src/managed-runtime/managed-side-query.ts（リクエスト組み立て）、
//       managed-side-query-model.ts（モデル呼び出し）。
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Application } from 'express';
import type { GenerateContentParameters } from '@google/genai';
import {
  parseStoredTransaction,
  describeTransaction,
  requireStoredTransactionMatches,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { scanManagedSessionJournal } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_SIDE_QUERY_MAX_BYTES,
  MANAGED_SIDE_QUERY_VERSION,
  ManagedSideQueryError,
  prepareManagedSideQuery,
  type ManagedSideQueryPair,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-side-query.js';
import {
  generateManagedSideQuery,
  type ManagedSideQueryResult,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-side-query-model.js';
import type { ContentGeneratorConfig } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { HostedHarnessContract } from './hosted-harness-contract.js';
import { parseHostedModelConfig } from './hosted-model-config.js';

// 【補足】実行権の主張（claim）。どのインスタンス・どの起動（bootId）・どの世代（generation）が
// このサイドクエリを担当しているかを表し、Store への全リクエストに添付される（フェンシング用）。
interface Claim {
  instanceId: string;
  bootId: string;
  generation: number;
  token: string;
}
// 【補足】POST /side-queries で受け取る依頼内容（検証済み）。store は結果の読み書き先。
interface Submission {
  queryId: string;
  sessionId: string;
  claim: Claim;
  store: { baseUrl: string; token: string; tenantId: string };
  modelConfigDigest: string;
  deadlineAt: number;
}
// 【補足】Store の /input から取得する「凍結済み入力」。依頼時点の会話状態（source）を固定し、
// その時点までのジャーナルだけを使ってクエリを組み立てる。
// - question: btw の質問（recap では null）
// - privateHistory: btw の非公開フォローアップ履歴（過去の質問と回答の組）
// - source.journalRevision / committedSequence / lastCommitDigest: 読むべきジャーナルの範囲と検証値
// - source.completedTurnSequence: 完了済みターンの上限（これ以降の会話は使わない）
interface FrozenInput {
  queryId: string;
  sessionId: string;
  tenantId: string;
  workspaceId: string;
  kind: 'btw' | 'recap';
  question: string | null;
  privateHistory: ManagedSideQueryPair[];
  processingVersion: string;
  modelConfigDigest: string;
  deadlineAt: number;
  source: {
    journalRevision: number;
    committedSequence: number;
    lastCommitDigest: string | null;
    completedTurnSequence: number;
  };
}
// 【補足】1 件のサイドクエリの実行状態。executions マップに queryId をキーとして保持される。
// state: accepted（受付済み）→ running（モデル呼び出し中）→ settled（終了）。
// active: 実行中かどうか（終了後 false。古い項目の掃除判定に使う）。
interface Execution {
  submission: Submission;
  abort: AbortController;
  state: 'accepted' | 'running' | 'settled';
  active: boolean;
}
// 【補足】Store の /result に送る結果更新の形。
interface ResultUpdate {
  status: string;
  outcome: string;
  text: string;
  usage?: Record<string, unknown>;
  errorCode?: string;
}

// 【補足】以下は入力検証用の小さなヘルパー群。不正値は ManagedSideQueryError を投げる。
// - digest: SHA-256 の 16 進文字列
// - object: プレーンオブジェクト（配列・null 以外）であることを確認
// - text: 空でなく max 文字以下、制御文字（\p{Cc}）を含まない文字列
// - counter: 0 以上の安全な整数（Number.isSafeInteger は 2^53-1 以下の整数か）
const digest = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedSideQueryError('invalid_side_query');
  return value as Record<string, unknown>;
};
const text = (value: unknown, max = 4096): string => {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > max ||
    /[\p{Cc}]/u.test(value)
  )
    throw new ManagedSideQueryError('invalid_side_query');
  return value;
};
const counter = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new ManagedSideQueryError('invalid_side_query');
  return Number(value);
};
function parseClaim(value: unknown): Claim {
  const raw = object(value);
  const generation = counter(raw['generation']);
  if (generation < 1) throw new ManagedSideQueryError('invalid_side_query');
  return {
    instanceId: text(raw['instanceId'], 128),
    bootId: text(raw['bootId'], 128),
    generation,
    token: text(raw['token'], 1024),
  };
}
// 【補足】2 つの claim が同一か比較する。トークンは SHA-256 してから timingSafeEqual で比較する
// （タイミング攻撃対策。長さを揃えるためにハッシュ化している）。
function sameClaim(first: Claim, second: Claim): boolean {
  return (
    first.instanceId === second.instanceId &&
    first.bootId === second.bootId &&
    first.generation === second.generation &&
    timingSafeEqual(
      createHash('sha256').update(first.token).digest(),
      createHash('sha256').update(second.token).digest(),
    )
  );
}
// 【補足】依頼本文を検証して Submission を作る。主な検証:
// - claim の bootId / instanceId がこのハーネスの契約（contract）と一致すること
//   （別インスタンス宛ての依頼を誤って処理しないため）
// - store.baseUrl が http(s) で、認証情報・クエリ・フラグメントを含まず、パスが
//   /sessions/<sessionId>/side-queries/<queryId> で終わること（任意 URL への送信を防ぐ）
// - 期限（deadlineAt）が現在から 5 分以内であること
// - modelConfigDigest が "sha256:<64 桁 16 進>" 形式であること
function parseSubmission(
  value: unknown,
  contract: HostedHarnessContract,
): Submission {
  const raw = object(value);
  const store = object(raw['store']);
  const claim = parseClaim(raw['claim']);
  if (
    claim.bootId !== contract.bootId ||
    claim.instanceId !== (contract.instanceId ?? contract.bootId)
  )
    throw new ManagedSideQueryError('side_query_claim_mismatch');
  const queryId = text(raw['queryId'], 128);
  const sessionId = text(raw['sessionId'], 128);
  const url = new URL(text(store['baseUrl']));
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith(
      `/sessions/${encodeURIComponent(sessionId)}/side-queries/${encodeURIComponent(queryId)}`,
    )
  )
    throw new ManagedSideQueryError('invalid_side_query_store');
  const deadlineAt = counter(raw['deadlineAt']);
  if (deadlineAt > Date.now() + 300_000)
    throw new ManagedSideQueryError('invalid_side_query_deadline');
  const modelConfigDigest = text(raw['modelConfigDigest'], 71);
  if (!/^sha256:[0-9a-f]{64}$/u.test(modelConfigDigest))
    throw new ManagedSideQueryError('invalid_side_query_model_digest');
  return {
    queryId,
    sessionId,
    claim,
    modelConfigDigest,
    deadlineAt,
    store: {
      baseUrl: url.toString().replace(/\/$/, ''),
      token: text(store['token']),
      tenantId: text(store['tenantId'], 128),
    },
  };
}

// 【補足】1 件のサイドクエリ用の Store クライアント。依頼に含まれる baseUrl とトークンで
// 管理サーバー側の Store API を呼ぶ。fetchFn はテストで差し替えられるよう注入している。
class QueryStore {
  constructor(
    private readonly execution: Execution,
    private readonly fetchFn: typeof fetch,
  ) {}

  // 【補足】Store へ POST し、JSON レスポンスを返す共通処理。
  // - 本文には常に claim を添付（Store 側で所有権を検証させる）
  // - interruptible=true なら実行の中断シグナル（AbortSignal）とも連動し、false なら 10 秒の
  //   タイムアウトだけで打ち切る（結果書き込みやハートビートは中断後も送り切りたいため）
  // - AbortSignal.any は複数のシグナルのどれかが中断されたら中断される合成シグナル
  // - redirect: 'error' でリダイレクトを拒否（トークンを別ホストへ送らないため）
  // - 本文はストリームで読み、上限（MANAGED_SIDE_QUERY_MAX_BYTES の 2 倍）を超えたら打ち切る
  async request(
    path: string,
    body: Record<string, unknown> = {},
    interruptible = true,
  ): Promise<unknown> {
    const { submission, abort } = this.execution;
    const response = await this.fetchFn(`${submission.store.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${submission.store.token}`,
        'X-Qwen-Tenant-Id': submission.store.tenantId,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
      body: JSON.stringify({ ...body, claim: submission.claim }),
      signal: interruptible
        ? AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ManagedSideQueryError(`side_query_store_${response.status}`);
    }
    if (!response.body)
      throw new ManagedSideQueryError('invalid_side_query_store_response');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MANAGED_SIDE_QUERY_MAX_BYTES * 2) {
        await reader.cancel();
        throw new ManagedSideQueryError('context_too_large');
      }
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  }

  // 【補足】凍結入力が指すリビジョンまでの会話ジャーナルを 50 件ずつページングで取得し、検証する。
  // 1. 各トランザクションのリビジョンが 1 ずつ連番で、上限を超えないこと
  // 2. 記録バイト列のサイズと SHA-256 がトランザクション記述と一致すること
  // 3. 記録（改行区切り JSON）から記述子を再計算し、保存値と一致すること（requireStoredTransactionMatches）
  // 4. 全体を scanManagedSessionJournal で走査し、コミット数・最終コミットのダイジェストが凍結入力と
  //    一致し、未コミットのレコードが無いこと
  // 戻り値: ジャーナルのイベント列（prepareManagedSideQuery に渡す）。
  async journal(input: FrozenInput) {
    const chunks: Buffer[] = [];
    let revision = 0;
    let size = 0;
    let activationEpoch = 0;
    const key = {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
    };
    while (revision < input.source.journalRevision) {
      const page = object(
        await this.request('/transactions', {
          afterRevision: revision,
          limit: 50,
        }),
      );
      if (
        !Array.isArray(page['transactions']) ||
        page['transactions'].length === 0
      )
        throw new ManagedSideQueryError('invalid_frozen_journal');
      for (const raw of page['transactions']) {
        const transaction = parseStoredTransaction(raw);
        if (
          transaction.journalRevision !== revision + 1 ||
          transaction.journalRevision > input.source.journalRevision
        )
          throw new ManagedSideQueryError('invalid_frozen_journal');
        const bytes = Buffer.from(transaction.recordBytesBase64, 'base64');
        size += bytes.byteLength;
        if (size > MANAGED_SIDE_QUERY_MAX_BYTES)
          throw new ManagedSideQueryError('context_too_large');
        if (
          bytes.byteLength !== transaction.byteLength ||
          digest(bytes) !== transaction.recordDigest
        )
          throw new ManagedSideQueryError('invalid_frozen_journal');
        const records = bytes
          .toString('utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as unknown);
        const descriptor = describeTransaction(
          records,
          bytes,
          activationEpoch,
          key,
        );
        requireStoredTransactionMatches(transaction, descriptor);
        activationEpoch = transaction.activationEpoch;
        chunks.push(bytes);
        revision = transaction.journalRevision;
      }
    }
    const scan = scanManagedSessionJournal(Buffer.concat(chunks), key);
    if (
      scan.committed !== input.source.committedSequence ||
      scan.lastMarkerDigest !== input.source.lastCommitDigest ||
      scan.uncommitted !== 0
    )
      throw new ManagedSideQueryError('invalid_frozen_journal');
    return scan.events;
  }

  // 【補足】読み取り専用のリソースストアを返す（publish は常に拒否）。read は Store の
  // /resources/read から base64 のバイト列を受け取り、メタデータとダイジェストが参照（ref）と
  // 一致することを確認する。読み込み合計サイズにも上限を設ける。
  // 添付ファイルなど、会話中の大きなデータの参照解決に使われる【推測】。
  resources(): ManagedSessionResourceStore {
    let loadedBytes = 0;
    return {
      publish: async () => {
        throw new ManagedSideQueryError('side_query_read_only');
      },
      read: async (ref) => {
        const raw = object(
          await this.request('/resources/read', { resourceId: ref.resourceId }),
        );
        const bytes = Buffer.from(
          text(
            raw['bytes'] ?? raw['bytesBase64'],
            MANAGED_SIDE_QUERY_MAX_BYTES * 2,
          ),
          'base64',
        );
        loadedBytes += bytes.byteLength;
        if (loadedBytes > MANAGED_SIDE_QUERY_MAX_BYTES)
          throw new ManagedSideQueryError('context_too_large');
        if (
          raw['resourceId'] !== ref.resourceId ||
          raw['kind'] !== ref.kind ||
          raw['schemaVersion'] !== ref.schemaVersion ||
          raw['digest'] !== ref.digest ||
          raw['byteLength'] !== ref.byteLength ||
          bytes.byteLength !== ref.byteLength ||
          digest(bytes) !== ref.digest
        )
          throw new ManagedSideQueryError('invalid_side_query_resource');
        return bytes;
      },
    };
  }

  // 【補足】組み立てたモデルリクエストを Store に公開する（監査・再現用【推測】）。
  // - JSON が 64 KiB 以下ならそのまま 1 リソースとしてステージング
  // - 超える場合は 60 KiB ごとのチャンクに分けてステージングし、チャンク一覧・全体サイズ・
  //   ダイジェストを持つマニフェストをルートリソースとしてステージング
  // 最後に /input-ready でルートと全リソース ID を通知する。
  async publish(request: GenerateContentParameters): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(request));
    const refs: ManagedSessionDurableRef[] = [];
    const stage = async (
      kind: string,
      body: Buffer,
    ): Promise<ManagedSessionDurableRef> => {
      if (body.byteLength > 64 * 1024)
        throw new ManagedSideQueryError('context_too_large');
      const ref = {
        resourceId: randomUUID(),
        kind,
        schemaVersion: 1,
        byteLength: body.byteLength,
        digest: digest(body),
      };
      await this.request('/resources/stage', {
        resource: { ...ref, bytesBase64: body.toString('base64') },
      });
      refs.push(ref);
      return ref;
    };
    let root: ManagedSessionDurableRef;
    if (bytes.byteLength <= 64 * 1024)
      root = await stage('managed-side-query-input', bytes);
    else {
      const parts = [];
      for (let offset = 0; offset < bytes.byteLength; offset += 60 * 1024)
        parts.push(
          await stage(
            'managed-side-query-chunk',
            bytes.subarray(offset, offset + 60 * 1024),
          ),
        );
      root = await stage(
        'managed-side-query-input',
        Buffer.from(
          JSON.stringify({
            format: 'qwen-side-query-input/1',
            byteLength: bytes.byteLength,
            digest: digest(bytes),
            parts,
          }),
        ),
      );
    }
    await this.request('/input-ready', {
      publication: {
        resourceId: root.resourceId,
        digest: root.digest,
        resourceIds: refs.map((ref) => ref.resourceId),
      },
    });
  }
}

// 【補足】サイドクエリ用のルートを Express アプリに登録する。
// 引数:
// - contract: Hosted ハーネスの契約情報（bootId / instanceId の照合に使う）
// - instance: accepting() が false なら新規受付を拒否（停止中など）。beginOperation は実行中の
//   操作を登録し、戻り値の関数で終了を通知する（グレースフルシャットダウン用【推測】）
// - options.fetchFn / options.generate: テスト用の差し替え口
// 登録されるルート:
// - POST /side-queries: 依頼受付（同一 queryId の再送は冪等に扱う）
// - POST /side-queries/:id/status, /side-queries/:id/cancel: 状態取得・中断
export function registerHostedSideQueryRoutes(
  app: Application,
  contract: HostedHarnessContract,
  instance: { accepting(): boolean; beginOperation?: () => () => void },
  options: {
    fetchFn?: typeof fetch;
    generate?: (
      model: ContentGeneratorConfig,
      request: GenerateContentParameters,
      signal: AbortSignal,
      onProgress?: (text: string) => void,
    ) => Promise<ManagedSideQueryResult>;
  } = {},
): void {
  // 【補足】queryId → 実行状態。active は同時実行数（最大 4）。
  const executions = new Map<string, Execution>();
  let active = 0;
  const snapshot = (entry: Execution) => ({
    queryId: entry.submission.queryId,
    state: entry.state,
    active: entry.active,
  });
  // 【補足】1 件のサイドクエリを非同期に実行する本体（POST /side-queries から `void execute(entry)`
  // で起動され、await されない）。期限タイマーとハートビート（1 秒間隔）を並行して動かす。
  // partialText はモデルのストリーミング途中経過、publishedText は Store に送済みの途中経過。
  const execute = async (entry: Execution): Promise<void> => {
    const finish = instance.beginOperation?.();
    const store = new QueryStore(entry, options.fetchFn ?? globalThis.fetch);
    let startedAt = Date.now();
    let partialText = '';
    let publishedText = '';
    let heartbeatPending = false;
    let heartbeatFailures = 0;
    let heartbeatWork: Promise<void> | undefined;
    let deadlineWork: Promise<unknown> | undefined;
    // `interrupted` is reserved for ownership loss: transient heartbeat noise
    // must not discard a healthy or already-completed generation.
    // `interrupted` は所有権を失った場合のために取っておく: 一時的なハートビートの不調で、
    // 正常な、あるいはすでに完了した生成結果を捨ててはならない。
    // 【補足】abortCause は中断理由: deadline（期限切れ）/ revoked（所有権喪失）/
    // heartbeat（ハートビート 3 回連続失敗）。
    let abortCause: 'deadline' | 'revoked' | 'heartbeat' | undefined;
    const result = (update: ResultUpdate) =>
      store.request('/result', { update }, false);
    // 【補足】期限到達時: 中断理由を記録して実行を中断し、途中経過を 'interrupted' として書き込む。
    const deadline = setTimeout(
      () => {
        abortCause = 'deadline';
        entry.abort.abort();
        deadlineWork = result({
          status: 'interrupted',
          outcome: 'deadline_exceeded',
          text: partialText,
          errorCode: 'deadline_exceeded',
        }).catch(() => {});
      },
      Math.max(0, entry.submission.deadlineAt - Date.now()),
    );
    // 【補足】1 秒ごとのハートビート。前回が未完了なら送らない。
    // - Store が active=false を返す、または 404/409 なら所有権喪失として中断
    // - その他のエラーは 3 回連続で中断
    // - 所有権が確認でき、途中経過が増えていれば 'running' として途中結果を送る
    const heartbeat = setInterval(() => {
      if (heartbeatPending || entry.abort.signal.aborted) return;
      heartbeatPending = true;
      heartbeatWork = store
        .request('/heartbeat', {}, false)
        .then(async (value) => {
          heartbeatFailures = 0;
          if (object(value)['active'] !== true) {
            abortCause = 'revoked';
            entry.abort.abort();
            return;
          }
          if (
            entry.state === 'running' &&
            !entry.abort.signal.aborted &&
            partialText !== publishedText
          ) {
            publishedText = partialText;
            // Ownership was just confirmed; progress publication is best-effort.
            // 所有権は直前に確認済み。途中経過の公開はベストエフォート（失敗しても無視）。
            await result({
              status: 'running',
              outcome: 'pending',
              text: publishedText,
            }).catch(() => {});
          }
        })
        .catch((error: unknown) => {
          if (
            error instanceof ManagedSideQueryError &&
            (error.code === 'side_query_store_404' ||
              error.code === 'side_query_store_409')
          ) {
            abortCause = 'revoked';
            entry.abort.abort();
            return;
          }
          heartbeatFailures += 1;
          if (heartbeatFailures >= 3) {
            abortCause = 'heartbeat';
            entry.abort.abort();
          }
        })
        .finally(() => {
          heartbeatPending = false;
        });
    }, 1000);
    try {
      // 【補足】凍結入力を取得し、依頼内容と一致するか検証する（取り違え・バージョン不一致の防止）。
      const input = (await store.request('/input')) as FrozenInput;
      if (
        input.queryId !== entry.submission.queryId ||
        input.sessionId !== entry.submission.sessionId ||
        input.tenantId !== entry.submission.store.tenantId ||
        input.modelConfigDigest !== entry.submission.modelConfigDigest ||
        input.deadlineAt !== entry.submission.deadlineAt ||
        input.processingVersion !== MANAGED_SIDE_QUERY_VERSION ||
        !['btw', 'recap'].includes(input.kind) ||
        !Array.isArray(input.privateHistory)
      )
        throw new ManagedSideQueryError('invalid_frozen_input');
      // 【補足】モデル設定を取得し、ダイジェストを照合。タイムアウトは期限までの残り時間にする。
      const model = parseHostedModelConfig(
        await store.request('/model-config'),
        entry.submission.modelConfigDigest,
      );
      model.timeout = Math.max(1, input.deadlineAt - Date.now());
      const events = await store.journal(input);
      const request = await prepareManagedSideQuery(
        { ...input, throughSequence: input.source.completedTurnSequence },
        events,
        store.resources(),
        model,
      );
      // 【補足】使える会話が無ければ 'insufficient_context' で完了扱いにする。
      if (!request) {
        await result({
          status: 'completed',
          outcome: 'insufficient_context',
          text: '',
        });
        return;
      }
      await store.publish(request);
      entry.abort.signal.throwIfAborted();
      // 【補足】/running は Store 側での状態遷移（CAS: compare-and-swap）。started が true で
      // なければ（既に別の実行が開始済み・取り消し済みなど）何もせず終了する。
      const running = object(await store.request('/running'));
      if (running['started'] !== true) return;
      entry.state = 'running';
      entry.abort.signal.throwIfAborted();
      // All resource reads and attachment validation precede the running CAS.
      // リソース読み込みと添付ファイル検証はすべて running の CAS より前に済ませている。
      startedAt = Date.now();
      const response = await (options.generate ?? generateManagedSideQuery)(
        model,
        request,
        entry.abort.signal,
        (text) => {
          partialText = text;
        },
      );
      partialText = response.text;
      let answer = response.text;
      let outcome = response.outcome;
      // 【補足】recap は <recap>...</recap> で囲まれた本文だけを取り出す。囲まれていなければ
      // 'invalid_recap' として失敗扱い。
      if (input.kind === 'recap' && outcome === 'success') {
        const tagged = /^\s*<recap>([\s\S]+?)<\/recap>\s*$/iu.exec(answer);
        if (tagged?.[1]?.trim()) answer = tagged[1].trim();
        else outcome = 'invalid_recap';
      }
      // 【補足】ハートビート失敗による中断だけは、生成が完了していれば結果を書き込む
      // （上の英語コメントの方針）。期限切れ・所有権喪失なら中断扱い。進行中のハートビートの
      // 完了を待ってから再確認する（その間に revoked になる可能性があるため）。
      if (entry.abort.signal.aborted && abortCause !== 'heartbeat')
        throw new ManagedSideQueryError('interrupted');
      await heartbeatWork;
      if (entry.abort.signal.aborted && abortCause !== 'heartbeat')
        entry.abort.signal.throwIfAborted();
      await result({
        status: outcome === 'success' ? 'completed' : 'failed',
        outcome,
        text: answer,
        usage: {
          ...(response.usage ?? {}),
          model: model.model,
          purpose: input.kind,
          startedAt,
          completedAt: Date.now(),
        },
      });
    } catch (error) {
      // 【補足】失敗時のエラーコード決定: 既知のエラーならそのコード、中断済みなら 'interrupted'、
      // それ以外はモデル側のエラーとみなす。書き込み失敗は無視する。
      const code =
        error instanceof ManagedSideQueryError
          ? error.code
          : entry.abort.signal.aborted
            ? 'interrupted'
            : 'model_error';
      await result({
        status: entry.abort.signal.aborted ? 'interrupted' : 'failed',
        outcome: code,
        text: partialText,
        errorCode: code,
      }).catch(() => {});
    } finally {
      // 【補足】タイマーを止め、進行中のハートビート・期限処理の完了を待ってから状態を確定させる。
      clearTimeout(deadline);
      clearInterval(heartbeat);
      await heartbeatWork;
      await deadlineWork;
      entry.active = false;
      entry.state = 'settled';
      active -= 1;
      finish?.();
    }
  };

  // 【補足】依頼受付ルート。
  // - 同じ queryId の依頼が既にあれば、claim と内容が完全一致する場合のみ現在の状態を返す
  //   （再送に対する冪等性）。不一致は 409
  // - 受付停止中または同時実行 4 件以上なら 503
  // - 項目が 256 件以上なら、終了済み（active=false）の項目から削除して上限を保つ
  // - 実行は待たずに 202 Accepted を返す
  app.post('/side-queries', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const submission = parseSubmission(req.body, contract);
      const prior = executions.get(submission.queryId);
      if (prior) {
        if (
          !sameClaim(prior.submission.claim, submission.claim) ||
          JSON.stringify(prior.submission) !== JSON.stringify(submission)
        )
          return res.status(409).json({ code: 'side_query_claim_mismatch' });
        return res.status(202).json(snapshot(prior));
      }
      if (!instance.accepting() || active >= 4)
        return res.status(503).json({ code: 'side_query_unavailable' });
      for (const [id, entry] of executions) {
        if (executions.size < 256) break;
        if (!entry.active) executions.delete(id);
      }
      const entry: Execution = {
        submission,
        abort: new AbortController(),
        state: 'accepted',
        active: true,
      };
      executions.set(submission.queryId, entry);
      active += 1;
      void execute(entry);
      return res.status(202).json(snapshot(entry));
    } catch {
      return res.status(400).json({ code: 'invalid_side_query' });
    }
  });
  // 【補足】状態取得・中断ルート。claim が一致しない場合は存在を隠すため 404 を返す。
  // `as const` で配列要素を 'status' | 'cancel' のリテラル型として扱わせる。
  for (const operation of ['status', 'cancel'] as const)
    app.post(`/side-queries/:id/${operation}`, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const entry = executions.get(req.params['id']);
        const claim = parseClaim(object(req.body)['claim']);
        if (!entry || !sameClaim(entry.submission.claim, claim))
          return res.status(404).json({ code: 'side_query_not_found' });
        if (operation === 'cancel') entry.abort.abort();
        return res
          .status(operation === 'cancel' ? 202 : 200)
          .json(snapshot(entry));
      } catch {
        return res.status(400).json({ code: 'invalid_side_query' });
      }
    });
}
