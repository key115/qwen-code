/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mem0CompatibleProviderConfig, Mem0PresetId } from './types.js';

// 【補足】このファイルの役割: Mem0 互換 API の「方言」をプリセット（preset）として表にまとめる。
// Mem0 には クラウド版（Platform v3）、セルフホスト版 REST サーバー、Aliyun PolarDB の管理 API などがあり、
// 認証ヘッダー・エンドポイントのパス・件数指定のフィールド名・scope の置き場所・応答形式が少しずつ違う。
// その違いをコードの分岐ではなくデータで表現し、providers.ts の Mem0CompatibleAdapter が参照する。
// 新しい Mem0 互換サービスに対応するときは、まずここにプリセットを追加する【推測】。

// 【補足】認証方式: `Authorization: Token xxx`、`Authorization: Bearer xxx`、`X-API-Key: xxx` のいずれか。
export type Mem0Authentication =
  | 'authorization-token'
  | 'authorization-bearer'
  | 'x-api-key';

// 【補足】scope（user_id 等）をリクエストのどこに置くか:
//   - body: リクエスト本文の直下（例: { query, user_id }）
//   - filters: 本文の filters オブジェクト内（例: { query, filters: { user_id } }）
//   - omit: 送らない
export type Mem0ScopePlacement = 'body' | 'filters' | 'omit';

// 【補足】scope 1 項目のルール。required は設定で必須か、search/write は各操作での置き場所。
interface Mem0ScopeRule {
  required: boolean;
  search: Mem0ScopePlacement;
  write: Mem0ScopePlacement;
}

// 【補足】プリセット 1 つ分の定義。
// - search.path / limitField: 検索 API のパスと、件数を指定するフィールド名（top_k か limit）
// - search.fixedBody: 毎回固定で付ける追加パラメータ（例: 類似度のしきい値 threshold）
// - search.idField / contentFields: 応答の各結果から ID と本文を取り出すフィールド名（先に見つかったものを使う）
// - search.directImportMessages: infer:false で直接登録した記憶が、メッセージ配列の JSON 文字列として
//   返ってくる API 向けのフラグ（providers.ts の parseDirectImportContent() で中身を取り出す）
// - write: 書き込み API（無ければ書き込み非対応）。response は応答形式で、
//   'async-status' は { status, event_id } 形式（非同期受付）、'results-id' は { results: [{ id }] } 形式
export interface Mem0Preset {
  authentication: Mem0Authentication;
  scope: {
    userId: Mem0ScopeRule;
    agentId: Mem0ScopeRule;
    appId: Mem0ScopeRule;
  };
  search: {
    path: string;
    limitField: 'top_k' | 'limit';
    fixedBody?: Readonly<Record<string, number | boolean>>;
    idField: 'id' | 'memory_id';
    contentFields: ReadonlyArray<'memory' | 'content' | 'text'>;
    directImportMessages?: boolean;
  };
  write?:
    | {
        path: string;
        response: 'async-status';
      }
    | {
        path: string;
        response: 'results-id';
        idField: 'id' | 'memory_id';
      };
}

// 【補足】「使わない scope」の共通定義（必須ではなく、検索でも書き込みでも送らない）。
const omittedScope: Mem0ScopeRule = {
  required: false,
  search: 'omit',
  write: 'omit',
};

// 【補足】日付付きの旧来の ID で定義されたプリセット群。
// - mem0-platform-v3: クラウド版 Mem0（api.mem0.ai）。app_id 必須、Token 認証、非同期書き込み
// - mem0-oss-rest-2026-08: セルフホストの Mem0 REST サーバー。user_id 必須、X-API-Key 認証
// - aliyun-polardb-mysql-2026-08: Aliyun PolarDB の Mem0 管理 API。user_id 必須、Token 認証
// 末尾の `satisfies Record<string, Mem0Preset>` は「型を満たすか検査するが、推論された具体的な型は保つ」
// TS 4.9 以降の構文。型注釈（`: Record<...>`）と違い、下で legacyPresets['mem0-platform-v3'] のように
// 個別キーへ安全にアクセスできる。
const legacyPresets = {
  'mem0-platform-v3': {
    authentication: 'authorization-token',
    scope: {
      userId: omittedScope,
      agentId: omittedScope,
      appId: { required: true, search: 'filters', write: 'body' },
    },
    search: {
      path: '/v3/memories/search/',
      limitField: 'top_k',
      fixedBody: { threshold: 0.1, rerank: false },
      idField: 'id',
      contentFields: ['memory'],
    },
    write: {
      path: '/v3/memories/add/',
      response: 'async-status',
    },
  },
  'mem0-oss-rest-2026-08': {
    authentication: 'x-api-key',
    scope: {
      userId: { required: true, search: 'filters', write: 'body' },
      agentId: { required: false, search: 'filters', write: 'body' },
      appId: omittedScope,
    },
    search: {
      path: '/search',
      limitField: 'top_k',
      idField: 'id',
      contentFields: ['memory', 'content'],
    },
    write: {
      path: '/memories',
      response: 'results-id',
      idField: 'id',
    },
  },
  'aliyun-polardb-mysql-2026-08': {
    authentication: 'authorization-token',
    scope: {
      userId: { required: true, search: 'filters', write: 'body' },
      agentId: { required: false, search: 'body', write: 'body' },
      appId: omittedScope,
    },
    search: {
      path: '/v2/memories/search',
      limitField: 'top_k',
      idField: 'id',
      contentFields: ['memory'],
    },
    write: {
      path: '/v1/memories',
      response: 'results-id',
      idField: 'id',
    },
  },
} satisfies Record<string, Mem0Preset>;

// 【補足】全プリセットの表。旧 ID に加えて、利用者向けの短い ID を別名として定義している:
// - mem0-v2: PolarDB プリセットをベースに、件数フィールドを limit に変え、directImportMessages を有効化
// - mem0-v3: mem0-platform-v3 の別名
// - mem0-oss-2026-08: mem0-oss-rest-2026-08 の別名
// `Record<Mem0PresetId, Mem0Preset>` なので、MEM0_PRESET_IDS（types.ts）の ID を 1 つでも定義し忘れると型エラーになる。
export const MEM0_PRESETS: Readonly<Record<Mem0PresetId, Mem0Preset>> = {
  ...legacyPresets,
  'mem0-v2': {
    ...legacyPresets['aliyun-polardb-mysql-2026-08'],
    search: {
      ...legacyPresets['aliyun-polardb-mysql-2026-08'].search,
      limitField: 'limit',
      directImportMessages: true,
    },
  },
  'mem0-v3': legacyPresets['mem0-platform-v3'],
  'mem0-oss-2026-08': legacyPresets['mem0-oss-rest-2026-08'],
};

export function getMem0Preset(id: Mem0PresetId): Mem0Preset {
  return MEM0_PRESETS[id];
}

// 【補足】設定の scope がプリセットのルールに合うか検証する。
// - required な項目は値が必須
// - 検索でも書き込みでも使わない項目（omit）は、値があってはいけない
//   （例: Platform v3 で user_id を指定しても送られないので、「絞り込めている」と誤解させないためエラーにする）
// - それ以外は任意
// config.ts の resolveConfig() と providers.ts の Mem0CompatibleAdapter のコンストラクターから呼ばれる。
// `Pick<T, K>` は型 T から K のプロパティだけを取り出した型（必要最小限の引数にするため）。
export function isValidMem0Scope(
  config: Pick<Mem0CompatibleProviderConfig, 'preset' | 'scope'>,
): boolean {
  const rules = getMem0Preset(config.preset).scope;
  return (['userId', 'agentId', 'appId'] as const).every((key) => {
    const rule = rules[key];
    const value = config.scope[key];
    if (rule.required) {
      return value !== undefined;
    }
    if (rule.search === 'omit' && rule.write === 'omit') {
      return value === undefined;
    }
    return true;
  });
}
