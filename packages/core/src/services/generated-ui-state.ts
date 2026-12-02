/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Generated UI カード（LLM/ツールが生成し、クライアント側で表示される
// インタラクティブな UI カード）の「表示状態（view state）」を、セッションのトランスクリプト（会話記録）に
// 保存・復元するサービス。
// 【補足】主な利用箇所:
// - packages/cli/src/acp-integration/acpAgent.ts の bindGeneratedUiStateService() が
//   GeneratedUiStateService を生成し、load/persist/branchGeneration を ChatRecordingService・SessionService に接続する。
// - packages/core/src/services/sessionService.ts の readGeneratedUiStates() が restoreGeneratedUiStates() を呼ぶ。
// - packages/core/src/config/config.ts が getGeneratedUiStateService() でインスタンスを保持・提供する。
// 【補足】楽観的排他制御（optimistic concurrency control）: クライアントは baseRevision を渡して書き込み、
// 現在のリビジョンと異なれば 'stale' が返る（Java の JPA の @Version に近い考え方）。
import {
  isGeneratedUiStateRecord,
  selectActiveGeneratedUiStateRecordUuids,
  type TranscriptRecordInput,
} from '../utils/transcript-records.js';

/**
 * Persistent view state for Generated UI cards. Each save is a side record in
 * the session transcript, so state follows the conversation branch: a rewind
 * past a save drops it, and a fork carries the saves on the copied branch.
 *
 * 日本語
 * Generated UI カードの永続的な表示状態。保存のたびにセッショントランスクリプトへ副レコード
 * （side record）を 1 件書き込むので、状態は会話のブランチに追従する。保存より前の地点へ巻き戻す（rewind）と
 * その保存は無効になり、フォーク（fork）するとコピーされたブランチ上の保存がそのまま引き継がれる。
 */

/** Serialized UTF-8 size of one card's state. （カード 1 枚分の状態をシリアライズした UTF-8 サイズの上限） */
export const GENERATED_UI_STATE_MAX_BYTES = 16 * 1024;
/** Distinct cards with saved state in one session. （1 セッション内で状態を保存できるカードの種類数の上限） */
export const GENERATED_UI_STATE_MAX_CARDS = 128;
// 【補足】カード ID の形式は `gc_` + 16〜64 文字の英数字・`_`・`-`。不正な ID は assertGeneratedUiCardId() で弾く。
/** Card ids are minted by the Generated UI server and recorded in its result. （カード ID は Generated UI サーバーが発行し、その結果に記録される） */
export const GENERATED_UI_CARD_ID_PATTERN = /^gc_[A-Za-z0-9_-]{16,64}$/;

// 【補足】トランスクリプトの副レコード（systemPayload）として保存されるデータ形。
// `version: 1` はリテラル型で、値 1 以外を型レベルで許さない（将来の形式変更に備えたバージョン番号）。
export interface GeneratedUiStateRecordPayload {
  version: 1;
  cardId: string;
  revision: number;
  value: unknown;
}

export interface GeneratedUiStateSnapshot {
  cardId: string;
  /** 0 when the card has never been saved. （一度も保存されていないカードでは 0） */
  revision: number;
  /** `null` when the card has never been saved. （一度も保存されていないカードでは `null`） */
  value: unknown;
}

// 【補足】書き込み結果の判別可能ユニオン型（discriminated union）。`outcome` の値で分岐でき、
// TypeScript は分岐内で他のプロパティ（revision/value/limitBytes）の有無を推論する。
// - saved: 保存成功（新しい revision を返す）
// - stale: baseRevision が古い（現在の revision と値を返し、クライアントに再適用させる）
// - too_large: サイズ上限超過（例外ではなく通常の結果として返す）
export type GeneratedUiStateWriteResult =
  | { outcome: 'saved'; cardId: string; revision: number }
  | { outcome: 'stale'; cardId: string; revision: number; value: unknown }
  | { outcome: 'too_large'; cardId: string; limitBytes: number };

// 【補足】状態操作の失敗を表す例外。`code` はリテラル型のユニオンで、呼び出し側（ACP 層）が
// エラー種別ごとに応答を作り分けられるようにしている。`readonly code` はコンストラクタ引数に修飾子を付けた
// 「パラメータプロパティ」で、フィールド宣言と代入を同時に行う TypeScript 固有の構文。
export class GeneratedUiStateError extends Error {
  constructor(
    readonly code:
      | 'invalid_card_id'
      | 'invalid_state'
      | 'state_card_limit'
      | 'state_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'GeneratedUiStateError';
  }
}

export type GeneratedUiStateRestore =
  | {
      states: ReadonlyMap<string, { revision: number; value: unknown }>;
      /** The highest saved revision, including on abandoned branches. （放棄されたブランチ上のものも含めた、保存済みリビジョンの最大値） */
      maxRevision: number;
    }
  | { unavailable: true };
// 【補足】`{ unavailable: true }` はトランスクリプトが壊れている等で状態を信頼して復元できない場合
// （sessionService.ts の readGeneratedUiStates() が history_gap や parent_cycle を検出したとき等）。

// 【補足】Pick<T, K> は型 T からプロパティ K だけを抜き出したユーティリティ型。
// 復元処理に必要な最小限のフィールドだけを要求し、テストなどで渡しやすくしている。
type StateRecordLike = Pick<
  TranscriptRecordInput,
  'type' | 'subtype' | 'uuid' | 'parentUuid' | 'systemPayload'
>;

// 【補足】外部入力（unknown 型）を検証して string として返す。不正なら invalid_card_id を投げる。
export function assertGeneratedUiCardId(cardId: unknown): string {
  if (typeof cardId !== 'string' || !GENERATED_UI_CARD_ID_PATTERN.test(cardId))
    throw new GeneratedUiStateError('invalid_card_id', 'Invalid card id');
  return cardId;
}

// 【補足】トランスクリプトから読んだ systemPayload を検証する型ガード的な関数。
// version=1・正しい cardId・1 以上の安全な整数の revision・value キーの存在をすべて満たさなければ null。
// 壊れた/想定外のレコードは例外にせず無視する（復元を止めないため）。
function parsePayload(value: unknown): GeneratedUiStateRecordPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    payload['version'] !== 1 ||
    typeof payload['cardId'] !== 'string' ||
    !GENERATED_UI_CARD_ID_PATTERN.test(payload['cardId']) ||
    !Number.isSafeInteger(payload['revision']) ||
    (payload['revision'] as number) < 1 ||
    !('value' in payload)
  )
    return null;
  return payload as unknown as GeneratedUiStateRecordPayload;
}

/** Restore active values and the revision floor from the entire transcript. （トランスクリプト全体から、有効な値とリビジョンの下限を復元する） */
// 【補足】手順:
// 1. selectActiveGeneratedUiStateRecordUuids()（utils/transcript-records.ts）で、現在のアクティブな
//    会話ブランチにぶら下がっている保存レコードの UUID だけを選ぶ。
// 2. 全保存レコードを順に走査し、maxRevision は放棄ブランチも含め全件から最大値を取る
//    （巻き戻し後に同じ revision 番号を再利用して混乱しないように単調増加を保証するため）。
// 3. アクティブなレコードだけを cardId ごとの状態として Map に入れる（後のレコードで上書き = 最新が残る）。
export function restoreGeneratedUiStates(
  records: readonly StateRecordLike[],
  activeRecordUuids: readonly string[],
) {
  const selected = new Set(
    selectActiveGeneratedUiStateRecordUuids(records, activeRecordUuids),
  );
  const states = new Map<string, { revision: number; value: unknown }>();
  let maxRevision = 0;
  for (const record of records) {
    if (!isGeneratedUiStateRecord(record)) continue;
    const payload = parsePayload(record.systemPayload);
    if (!payload) continue;
    maxRevision = Math.max(maxRevision, payload.revision);
    if (!selected.has(record.uuid)) continue;
    states.set(payload.cardId, {
      revision: payload.revision,
      value: payload.value,
    });
  }
  return { states, maxRevision };
}

// 【補足】JSON.stringify は undefined・関数・Symbol を渡すと undefined を返し、循環参照や BigInt では例外を投げる。
// どちらの場合も「JSON 値ではない」として invalid_state に統一する。
function serialize(value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (json === undefined)
    throw new GeneratedUiStateError(
      'invalid_state',
      'State must be a JSON value',
    );
  return json;
}

// 【補足】カード状態のメモリ内キャッシュ + 直列化された読み書きを提供するサービス。
// 状態は JSON 文字列で保持し（参照共有による意図しない変更を防ぐため取得時に毎回 JSON.parse で複製）、
// 書き込みは options.persist() でトランスクリプトに追記する。
// branchGeneration（ブランチ世代番号）が変わったら（巻き戻し等）キャッシュを破棄して load() し直す。
export class GeneratedUiStateService {
  // 【補足】loadedGeneration: キャッシュをどのブランチ世代で読み込んだか。undefined は「未読込/要再読込」。
  // queue: 操作を 1 つずつ順に実行するための Promise チェーン（簡易ミューテックス）。
  private states = new Map<string, { revision: number; json: string }>();
  private maxRevision = 0;
  private loadedGeneration: number | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      load: () => Promise<GeneratedUiStateRestore>;
      persist: (
        payload: GeneratedUiStateRecordPayload,
        generation: number,
      ) => Promise<void>;
      /** Changes whenever the active branch is replaced, e.g. by a rewind. （巻き戻しなどでアクティブなブランチが置き換わるたびに変化する値） */
      branchGeneration: () => number;
    },
  ) {}

  // 【補足】すべての get/set をこのキューで直列化する。Node.js はシングルスレッドだが、await を挟むと
  // 別の操作が割り込めるため、read-modify-write の整合性を保つにはこうした直列化が必要。
  // 手順:
  // 1. 前の操作の完了を待つ（this.queue.then）。
  // 2. 現在のブランチ世代がキャッシュと一致すればそのまま operation を実行。
  // 3. 不一致なら load() で再読込。読込中に世代が変わったら（for(;;) の continue で）やり直す。
  // 4. 読込不能なら state_unavailable を投げる。成功したらキャッシュを差し替えて operation を実行。
  // this.queue には catch 済みの Promise を入れ、1 つの操作の失敗で後続の操作が全部失敗しないようにする。
  private serial<T>(
    operation: (generation: number) => T | Promise<T>,
  ): Promise<T> {
    const result = this.queue.then(async () => {
      for (;;) {
        const generation = this.options.branchGeneration();
        if (this.loadedGeneration === generation) return operation(generation);
        let restored: GeneratedUiStateRestore;
        try {
          restored = await this.options.load();
        } catch {
          restored = { unavailable: true };
        }
        if (this.options.branchGeneration() !== generation) continue;
        if ('unavailable' in restored)
          throw new GeneratedUiStateError(
            'state_unavailable',
            'Saved view state could not be read',
          );
        this.states = new Map(
          [...restored.states].map(([cardId, state]) => [
            cardId,
            { revision: state.revision, json: serialize(state.value) },
          ]),
        );
        this.maxRevision = restored.maxRevision;
        this.loadedGeneration = generation;
        return operation(generation);
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  // 【補足】カードの現在状態を取得する。未保存なら revision=0・value=null を返す。
  get(cardId: unknown): Promise<GeneratedUiStateSnapshot> {
    const id = assertGeneratedUiCardId(cardId);
    return this.serial(() => {
      const state = this.states.get(id);
      return state
        ? {
            cardId: id,
            revision: state.revision,
            value: JSON.parse(state.json),
          }
        : { cardId: id, revision: 0, value: null };
    });
  }

  // 【補足】カードの状態を保存する（楽観的排他制御）。
  // - ID・baseRevision・JSON 化・サイズの検証はキューに入る前に同期的に行う（安価な検証を先に済ませる）。
  // - キュー内で baseRevision と現在 revision を比較し、不一致なら 'stale'。
  // - 新しい revision はカード単位ではなくセッション全体の maxRevision + 1（全カードで単調増加）。
  // - persist 成功後にだけキャッシュを更新する。
  set(
    cardId: unknown,
    baseRevision: unknown,
    value: unknown,
  ): Promise<GeneratedUiStateWriteResult> {
    const id = assertGeneratedUiCardId(cardId);
    if (!Number.isSafeInteger(baseRevision) || (baseRevision as number) < 0)
      throw new GeneratedUiStateError(
        'invalid_state',
        'baseRevision must be a non-negative integer',
      );
    const json = serialize(value);
    if (Buffer.byteLength(json, 'utf8') > GENERATED_UI_STATE_MAX_BYTES)
      return Promise.resolve({
        outcome: 'too_large',
        cardId: id,
        limitBytes: GENERATED_UI_STATE_MAX_BYTES,
      });
    return this.serial(async (generation) => {
      const current = this.states.get(id);
      const revision = current?.revision ?? 0;
      if (baseRevision !== revision)
        return {
          outcome: 'stale',
          cardId: id,
          revision,
          value: current ? JSON.parse(current.json) : null,
        };
      // Re-saving the same value acknowledges without growing the transcript.
      // 同じ値の再保存は、トランスクリプトを増やさずに成功として応答する。
      if (current && current.json === json)
        return { outcome: 'saved', cardId: id, revision };
      if (!current && this.states.size >= GENERATED_UI_STATE_MAX_CARDS)
        throw new GeneratedUiStateError(
          'state_card_limit',
          `At most ${GENERATED_UI_STATE_MAX_CARDS} cards can save state in one session`,
        );
      const next = this.maxRevision + 1;
      if (!Number.isSafeInteger(next))
        throw new GeneratedUiStateError(
          'state_unavailable',
          'View state revisions are exhausted',
        );
      try {
        await this.options.persist(
          {
            version: 1,
            cardId: id,
            revision: next,
            value: JSON.parse(json),
          },
          generation,
        );
      } catch {
        // The recorder may or may not have the record; reload before trusting
        // the cache again.
        // 記録側（recorder）にレコードが書かれたかどうか分からないので、キャッシュを再び信頼する前に再読込させる。
        // 【補足】loadedGeneration を undefined にすると、次回の serial() で必ず load() が走る。
        this.loadedGeneration = undefined;
        throw new GeneratedUiStateError(
          'state_unavailable',
          'View state could not be saved',
        );
      }
      this.states.set(id, { revision: next, json });
      this.maxRevision = next;
      return { outcome: 'saved', cardId: id, revision: next };
    });
  }
}
