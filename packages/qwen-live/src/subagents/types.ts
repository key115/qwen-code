/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント一覧機能でやり取りするデータの型・上限値・実行時検証関数の定義。
// - qwen-live（デーモン側）の subagents/ledger.ts と orchestrator/live-session.ts がデータを作り、
// - packages/live-host（デスクトップアプリ側）の main/daemon-connection.ts・main/subagents-windows.ts が
//   受け取る。両者はプロセス境界（HTTP/IPC）越しに JSON で通信するため、受信側は型を信用せず
//   parseSubagentsSnapshot() などで形と上限を検証してから使う。
// - TypeScript の型はコンパイル時にしか存在しない（Java と違い実行時に instanceof 検査できない）ので、
//   ここの validXxx 関数群が実行時の型チェック役を担う。

// 【補足】サブエージェントの状態一覧。`as const` で各要素をリテラル型として固定し、
// 下の `(typeof SUBAGENT_STATUSES)[number]` で 'queued' | 'starting' | … のユニオン型を作る。
// 値の配列（実行時の検証に使う）と型（コンパイル時）を 1 か所から生成する定番パターン（Java の enum の代わり）。
export const SUBAGENT_STATUSES = [
  'queued',
  'starting',
  'running',
  'monitoring',
  'waiting',
  'delivering',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export type SubagentStatus = (typeof SUBAGENT_STATUSES)[number];
// 【補足】タスクの履歴 1 件。at は発生時刻（epoch ミリ秒）、kind は種類
// （状態変化・モデルの発話・計画・ツール実行・観察・通知）、text は表示用テキスト（最大 1024 文字）。
export type SubagentActivity = {
  at: number;
  kind: 'status' | 'message' | 'plan' | 'tool' | 'observation' | 'notification';
  text: string;
};
// 【補足】サブエージェントがユーザーに求めている権限確認（例: コマンド実行の許可）1 件。
// requestHandle で応答先を特定し、choices に許可/拒否と適用範囲（今回のみ/常に）の選択肢を持つ。
// titleTruncated が true（内容が切り詰められて全文を確認できない）のときは、安全のため
// 'allow' の選択肢を出してはいけない（validPermissions で検査）。
export type SubagentPermission = {
  requestHandle: string;
  title: string;
  titleTruncated?: boolean;
  backend?: string;
  sessionId?: string;
  choices: Array<{
    decision: 'allow' | 'deny';
    scope?: 'once' | 'always';
  }>;
};
// 【補足】タスクを停止できない／停止中である理由（canStop と組で UI に表示）。
export const SUBAGENT_STOP_REASONS = [
  'stopping',
  'unsupported',
  'untracked',
  'ended',
] as const;
// 【補足】サブエージェントタスク 1 件の表示データ。主な項目:
// - kind: 'harness'（Qwen Code 等の外部エージェントへ委譲したジョブ）/ 'proactive'（定期・監視タスク）
// - request: 依頼内容、activity: 直近の進捗 1 行、output: 出力の末尾（最大 16384 文字）
// - triggerCount / pendingNotifications / notification / remainingSec: proactive タスク向けの発火回数や音声通知の状態
// - canStop / stopReason / permissions: 管理側（live-session.ts）がページ取得後に付け足す操作用情報
// `?:` はオプショナル（省略可能）プロパティ。
export type SubagentTask = {
  id: string;
  kind: 'harness' | 'proactive';
  title: string;
  status: SubagentStatus;
  createdAt: number;
  updatedAt: number;
  backend?: string;
  sessionId?: string;
  source?: string;
  request: string;
  activity: string;
  output: string;
  outputTruncated?: boolean;
  events: SubagentActivity[];
  triggerCount?: number;
  pendingNotifications?: number;
  notification?: 'queued' | 'speaking' | 'delivered';
  remainingSec?: number;
  canStop?: boolean;
  stopReason?: (typeof SUBAGENT_STOP_REASONS)[number];
  permissions?: SubagentPermission[];
  permissionsOmitted?: number;
};
// 【補足】一覧画面に送る全体スナップショット。revision は版番号（大きいほど新しい）、
// counts はカテゴリ別の総件数（表示されないタスクも含む）、tasks は今回表示する行、
// omitted は件数に含まれるが tasks に載らなかった件数。
export type SubagentsSnapshot = {
  revision: number;
  pendingUnassignedPermissions?: number;
  counts: {
    running: number;
    completed: number;
    needsAttention: number;
    failed: number;
    cancelled: number;
    interrupted: number;
  };
  tasks: SubagentTask[];
  omitted: number;
};
// 【補足】通信サイズの上限群。送信側（ledger.ts）はこれ以下に収め、受信側（parse 関数）は超えたら拒否する。
// 悪意ある/壊れた巨大データでメモリや UI が詰まるのを防ぐ。
export const MAX_SUBAGENTS_SNAPSHOT_BYTES = 240 * 1024;
export const MAX_SUBAGENT_TASKS = 32;
export const MAX_SUBAGENT_PERMISSIONS = 8;
export const MAX_SUBAGENTS_REQUEST_BYTES = 4 * 1024;
export const MAX_SUBAGENTS_CONTROL_BYTES = 1024 * 1024;

// 【補足】ページング付き一覧の応答。offset は開始位置、total は詳細を持つタスクの総数、
// selected は選択中タスクの完全な詳細、unassignedPermissions はどのタスクにも紐づかない権限確認。
export type SubagentsPage = {
  snapshot: SubagentsSnapshot;
  offset: number;
  total: number;
  selected?: SubagentTask;
  unassignedPermissions?: SubagentPermission[];
  unassignedPermissionsOmitted?: number;
};
// 【補足】UI からデーモンへの操作要求。action をタグにした判別可能ユニオン（discriminated union）で、
// action の値によって他に持つべき項目が決まる（list: ページ取得、stop: タスク停止、permission: 権限確認への回答）。
export type SubagentsControlRequest =
  | { action: 'list'; offset?: number; selectedId?: string }
  | { action: 'stop'; taskId: string }
  | {
      action: 'permission';
      requestHandle: string;
      decision: 'allow' | 'deny';
    };
export const SUBAGENTS_CONTROL_ERROR_CODES = [
  'unsupported',
  'unavailable',
  'invalid_request',
  'not_found',
  'not_stoppable',
  'permission_unavailable',
  'action_failed',
  'stale_instance',
] as const;
export type SubagentsControlErrorCode =
  (typeof SUBAGENTS_CONTROL_ERROR_CODES)[number];
// 【補足】操作要求への応答。type が 'page'（一覧）/'outcome'（停止や許可の結果）/'error'（失敗コード）のいずれか。
export type SubagentsControlResult =
  | { type: 'page'; page: SubagentsPage }
  | {
      type: 'outcome';
      outcome: 'stopping' | 'stopped' | 'already_ended' | 'allowed' | 'denied';
      taskId?: string;
      requestHandle?: string;
    }
  | { type: 'error'; code: SubagentsControlErrorCode };

// 【補足】以下は実行時検証用の小さな型ガード（type guard）群。戻り値型 `value is X` により、
// true を返した後の分岐では value が X 型として扱われる（Java の instanceof 後のキャストが不要になるイメージ）。
// record: 配列でない普通のオブジェクト / text: max 文字以下の文字列 / number: 0 以上の有限数 /
// integer: 0 以上の安全な整数 / identifier: 1〜128 文字の文字列（id 用）。
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;
const number = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const integer = (value: unknown): value is number =>
  number(value) && Number.isSafeInteger(value);
const identifier = (value: unknown): value is string =>
  text(value, 128) && value.length > 0;

// 【補足】JSON 化した UTF-8 バイト数が max 以下か。循環参照などで JSON 化に失敗したら false。
function fits(value: unknown, max: number): boolean {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length <= max;
  } catch {
    return false;
  }
}

// 【補足】権限確認の配列を検証する。件数上限、requestHandle の重複禁止、選択肢は最大 2 個で
// allow/deny の重複禁止、さらに「タイトルが切り詰められていたら allow 不可」を確認する
// （ユーザーが全文を見られない操作を許可させないための安全策）。
function validPermissions(value: unknown): value is SubagentPermission[] {
  if (!Array.isArray(value) || value.length > MAX_SUBAGENT_PERMISSIONS)
    return false;
  const handles = new Set<string>();
  for (const permission of value) {
    if (
      !record(permission) ||
      !identifier(permission['requestHandle']) ||
      handles.has(permission['requestHandle']) ||
      !text(permission['title'], 4096) ||
      (permission['titleTruncated'] !== undefined &&
        typeof permission['titleTruncated'] !== 'boolean') ||
      !Array.isArray(permission['choices']) ||
      permission['choices'].length > 2
    )
      return false;
    handles.add(permission['requestHandle']);
    for (const key of ['backend', 'sessionId'])
      if (permission[key] !== undefined && !text(permission[key], 256))
        return false;
    const decisions = new Set<string>();
    for (const choice of permission['choices']) {
      if (
        !record(choice) ||
        (permission['titleTruncated'] === true &&
          choice['decision'] === 'allow') ||
        (choice['decision'] !== 'allow' && choice['decision'] !== 'deny') ||
        decisions.has(choice['decision']) ||
        (choice['scope'] !== undefined &&
          choice['scope'] !== 'once' &&
          choice['scope'] !== 'always')
      )
        return false;
      decisions.add(choice['decision']);
    }
  }
  return true;
}

// 【補足】タスク 1 件を検証する。必須項目の型と長さ（ledger.ts の clean() の上限と一致）、
// 任意項目の型、列挙値（status/stopReason/notification/イベント kind）が正しいかを順に確認する。
function validTask(task: unknown): task is SubagentTask {
  if (
    !record(task) ||
    !identifier(task['id']) ||
    typeof task['kind'] !== 'string' ||
    !['harness', 'proactive'].includes(task['kind']) ||
    !text(task['title'], 240) ||
    !SUBAGENT_STATUSES.includes(task['status'] as SubagentStatus) ||
    !number(task['createdAt']) ||
    !number(task['updatedAt']) ||
    !text(task['request'], 4096) ||
    !text(task['activity'], 1024) ||
    !text(task['output'], 16384) ||
    !Array.isArray(task['events']) ||
    task['events'].length > 24
  )
    return false;
  for (const key of ['backend', 'sessionId', 'source'])
    if (task[key] !== undefined && !text(task[key], 256)) return false;
  for (const key of [
    'triggerCount',
    'pendingNotifications',
    'permissionsOmitted',
  ])
    if (task[key] !== undefined && !integer(task[key])) return false;
  if (task['remainingSec'] !== undefined && !number(task['remainingSec']))
    return false;
  for (const key of ['outputTruncated', 'canStop'])
    if (task[key] !== undefined && typeof task[key] !== 'boolean') return false;
  if (
    task['stopReason'] !== undefined &&
    !SUBAGENT_STOP_REASONS.includes(
      task['stopReason'] as (typeof SUBAGENT_STOP_REASONS)[number],
    )
  )
    return false;
  if (
    task['permissions'] !== undefined &&
    !validPermissions(task['permissions'])
  )
    return false;
  if (
    task['notification'] !== undefined &&
    (typeof task['notification'] !== 'string' ||
      !['queued', 'speaking', 'delivered'].includes(task['notification']))
  )
    return false;
  return task['events'].every(
    (event) =>
      record(event) &&
      number(event['at']) &&
      typeof event['kind'] === 'string' &&
      [
        'status',
        'message',
        'plan',
        'tool',
        'observation',
        'notification',
      ].includes(event['kind']) &&
      text(event['text'], 1024),
  );
}

// 【補足】受信した未検証データ（unknown）をスナップショットとして検証する。
// 正しければ同じオブジェクトを型付けして返し、1 か所でも不正なら undefined（例外は投げない）。
// タスク id の重複と全体バイト数も確認する。
export function parseSubagentsSnapshot(
  value: unknown,
): SubagentsSnapshot | undefined {
  if (
    !record(value) ||
    !integer(value['revision']) ||
    (value['pendingUnassignedPermissions'] !== undefined &&
      !integer(value['pendingUnassignedPermissions'])) ||
    !integer(value['omitted']) ||
    !record(value['counts']) ||
    !Array.isArray(value['tasks']) ||
    value['tasks'].length > MAX_SUBAGENT_TASKS
  )
    return undefined;
  const counts = value['counts'];
  if (
    ![
      'running',
      'completed',
      'needsAttention',
      'failed',
      'cancelled',
      'interrupted',
    ].every((key) => integer(counts[key]))
  )
    return undefined;
  const ids = new Set<string>();
  for (const task of value['tasks']) {
    if (!validTask(task)) return undefined;
    if (ids.has(task['id'])) return undefined;
    ids.add(task['id']);
  }
  if (!fits(value, MAX_SUBAGENTS_SNAPSHOT_BYTES)) return undefined;
  return value as SubagentsSnapshot;
}

// 【補足】UI からの操作要求を検証する。action ごとに許可されたキー以外を含むものは拒否する
// （余計なフィールドを混ぜた要求を通さない厳格な検証）。
// 呼び出し元: qwen-live/src/daemon.ts（HTTP 受信時）、live-host/src/main/subagents-windows.ts 等。
export function parseSubagentsControlRequest(
  value: unknown,
): SubagentsControlRequest | undefined {
  if (!record(value) || !fits(value, MAX_SUBAGENTS_REQUEST_BYTES))
    return undefined;
  const keys = Object.keys(value);
  if (
    value['action'] === 'list' &&
    keys.every((key) => ['action', 'offset', 'selectedId'].includes(key)) &&
    (value['offset'] === undefined || integer(value['offset'])) &&
    (value['selectedId'] === undefined || identifier(value['selectedId']))
  )
    return value as SubagentsControlRequest;
  if (
    value['action'] === 'stop' &&
    keys.every((key) => ['action', 'taskId'].includes(key)) &&
    identifier(value['taskId'])
  )
    return value as SubagentsControlRequest;
  if (
    value['action'] === 'permission' &&
    keys.every((key) =>
      ['action', 'requestHandle', 'decision'].includes(key),
    ) &&
    identifier(value['requestHandle']) &&
    (value['decision'] === 'allow' || value['decision'] === 'deny')
  )
    return value as SubagentsControlRequest;
  return undefined;
}

// 【補足】デーモンからの操作応答を検証する（live-host/src/main/daemon-connection.ts が受信時に使う）。
// 'page' の場合は中のスナップショットに加え、offset ≤ total や行数がページ残数を超えないことも確認する。
export function parseSubagentsControlResult(
  value: unknown,
): SubagentsControlResult | undefined {
  if (!record(value) || !fits(value, MAX_SUBAGENTS_CONTROL_BYTES))
    return undefined;
  if (value['type'] === 'error')
    return SUBAGENTS_CONTROL_ERROR_CODES.includes(
      value['code'] as SubagentsControlErrorCode,
    )
      ? (value as SubagentsControlResult)
      : undefined;
  if (value['type'] === 'outcome') {
    if (
      (['stopping', 'stopped', 'already_ended'].includes(
        value['outcome'] as string,
      ) &&
        identifier(value['taskId'])) ||
      (['allowed', 'denied'].includes(value['outcome'] as string) &&
        identifier(value['requestHandle']))
    )
      return value as SubagentsControlResult;
    return undefined;
  }
  if (value['type'] !== 'page' || !record(value['page'])) return undefined;
  const page = value['page'];
  const snapshot = parseSubagentsSnapshot(page['snapshot']);
  if (
    !snapshot ||
    !integer(page['offset']) ||
    !integer(page['total']) ||
    page['offset'] > page['total'] ||
    snapshot.tasks.length > page['total'] - page['offset'] ||
    (page['selected'] !== undefined && !validTask(page['selected'])) ||
    (page['unassignedPermissions'] !== undefined &&
      !validPermissions(page['unassignedPermissions'])) ||
    (page['unassignedPermissionsOmitted'] !== undefined &&
      !integer(page['unassignedPermissionsOmitted']))
  )
    return undefined;
  return value as SubagentsControlResult;
}
