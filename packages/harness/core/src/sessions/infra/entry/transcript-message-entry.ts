/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A message entry persisted in the transcript, enriched with chain metadata.
 *
 * The embedded message payload is intentionally left as an opaque record so
 * the codec does not depend on the runtime Message union.
 *
 * 日本語
 * トランスクリプトに永続化されるメッセージエントリー。チェーン用のメタデータが付加されている。
 *
 * 埋め込まれたメッセージのペイロードは意図的に不透明なレコード（中身を解釈しない）としている。
 * コーデックが実行時の Message ユニオン型に依存しないようにするため。
 *
 * 【補足】このファイルの役割: JSONL 上の user/assistant/system/attachment 1 行の形。
 * session-transcript-writer-impl.ts の projectMessagesForTranscript() がこれを組み立てる。
 * 最後の `readonly [key: string]: unknown` はインデックスシグネチャで、「宣言外の任意のキーも持てる」ことを表す
 * （ペイロードを展開して書くため、ここに列挙していない項目も行に含まれ得る）。
 */
export interface TranscriptMessageEntry {
  readonly type: 'user' | 'assistant' | 'system' | 'attachment';
  readonly uuid: string;
  readonly timestamp: string;
  readonly parentUuid: string | null;
  readonly logicalParentUuid?: string | null;
  readonly isSidechain: boolean;
  readonly cwd: string;
  readonly sessionId: string;
  readonly userType: string;
  readonly version: string;
  readonly gitBranch?: string;
  readonly agentId?: string;
  readonly teamName?: string;
  readonly agentName?: string;
  readonly agentColor?: string;
  /** Identifier shared by all messages created for the same user turn. （同じユーザーターンで作られた全メッセージが共有する ID） */
  readonly promptId?: string;
  /** Request-set grouping key started by this human message, when applicable. （この人間のメッセージから始まるモデル要求群のグループキー。該当時のみ） */
  readonly requestSetId?: string;
  /** Fork provenance, present only for messages copied by a fork. （フォーク元情報。フォークでコピーされたメッセージにのみ存在） */
  readonly forkedFrom?: {
    readonly sessionId: string;
    readonly messageUuid: string;
  };
  /** Present for user / assistant / system entries. （user / assistant / system エントリーに存在する本体） */
  readonly message?: Record<string, unknown>;
  /** Present for attachment entries; payload is opaque to avoid runtime type coupling. （attachment エントリーに存在。実行時の型との結合を避けるため中身は不透明） */
  readonly attachment?: Record<string, unknown>;
  readonly [key: string]: unknown;
}
