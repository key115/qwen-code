/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 計測付き（measured）ツール実行プロトコル v4 の HTTP ルート
// （/internal/managed-runtime/v4/execute・status・cancel・acknowledge）を登録する。
// v4 は「下位の実行プロトコル（executionProtocol）」として v2（汎用ツール）か v3（シェル結果キャプチャ）
// を選び、その実行結果に計測値（measurements）と結果ダイジェスト（resultDigest、正規化 JSON の
// SHA-256）を添えて返す薄い包み（wrapper）である。
// - 計測済みワークスペースのケイパビリティを持つワーカーでのみ有効（isMeasuredWorkspaceCapability）。
// - 呼び出し元: managed-context-worker.ts の registerManagedRuntimeToolV4Routes(app, boot, executor)。
// - ルート定義 MANAGED_RUNTIME_TOOL_V4_ROUTES は managed-runtime-worker-routes.ts のゲート用ルート一覧にも使われる。

import type { Application, Request, Response, NextFunction } from 'express';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  nameManagedRuntimeIncarnation,
  type ManagedRuntimeAttestationIdentity,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  parseManagedToolReference,
  parseManagedShellCapture,
  parseManagedToolReceipt,
} from './managed-runtime-tool-v3-routes.js';
import { isMeasuredWorkspaceCapability } from './managed-workspace-activation.js';
import type {
  ManagedToolExecutor,
  ManagedToolInvocationView,
  ManagedToolV3View,
} from './managed-runtime-tool-executor.js';
import {
  ManagedToolConflictError,
  ManagedToolInvalidError,
  ManagedToolUnavailableError,
} from './managed-runtime-tool-executor.js';

// 【補足】v4 ルート 4 本の定義。key は 'measured-execute' などの接頭辞付き名。本文上限は execute のみ
// 256KiB、他は 16KiB。`as const` によって method や cacheControl をリテラル型として固定している。
export const MANAGED_RUNTIME_TOOL_V4_ROUTES = (
  ['execute', 'status', 'cancel', 'acknowledge'] as const
).map((key) => ({
  key: 'measured-' + key,
  method: 'POST' as const,
  path: '/internal/managed-runtime/v4/' + key,
  protocolVersion: 4,
  requestBodyLimitBytes: key === 'execute' ? 256 * 1024 : 16 * 1024,
  responseBodyLimitBytes: 1024 * 1024 + 4096,
  cacheControl: 'no-store' as const,
}));

// 【補足】値が（配列でない）プレーンなオブジェクトならそのまま、そうでなければ null を返す小ヘルパー。
function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// 【補足】v2/v3 の実行状態ビューを v4 の応答形式に変換する。input が null なら state 'unknown'。
// 状態が settled で結果がある場合のみ、計測値と、{executionProtocol, result, measurements} の
// ダイジェスト（上限 2MiB）を resultDigest として付与する。呼び出し側は acknowledge 時にこの
// resultDigest を送り返し、受け取った結果と同一であることを証明する。
export function measuredToolView(
  executionProtocol: 2 | 3,
  input: ManagedToolInvocationView | ManagedToolV3View | null,
  measurements: ReturnType<ManagedToolExecutor['measurements']>,
): Record<string, unknown> {
  const view = input ?? { state: 'unknown' as const };
  const result: Record<string, unknown> = {
    protocolVersion: 4,
    executionProtocol,
    ...view,
  };
  if (view.state === 'settled' && view.result) {
    result['measurements'] = measurements;
    result['resultDigest'] = managedToolDigest(
      { executionProtocol, result: view.result, measurements },
      2 * 1024 * 1024,
    );
  }
  return result;
}

export function registerManagedRuntimeToolV4Routes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity &
    Pick<
      ManagedRuntimeAttestationIdentity,
      'runtimeIncarnation' | 'capabilityDigest'
    >,
  executor: ManagedToolExecutor,
): void {
  // 【補足】計測済みワークスペースのケイパビリティでなければ何も登録しない。
  if (!isMeasuredWorkspaceCapability(identity.capabilityDigest)) return;
  // 【補足】frozen: 参照（reference）のダイジェスト → 確定済みの状態。ワーカーのメモリ内にのみ保持される。
  // - settled になった時点で value に応答のコピーを保存し、以後の status は同じ応答を返す（結果の固定）。
  // - acknowledge 後は value を持たないエントリ（resultDigest と receipt のダイジェストのみ）に置き換え、
  //   以後のリクエストには 'acknowledged' を返す（同じダイジェストでの acknowledge 再送は冪等に成功）。
  // - mode は最初に確定した実行プロトコル。異なる executionProtocol での要求は 409 にする。
  // requests: 参照ダイジェスト → 最初の execute 要求本文のダイジェスト。同じ参照で異なる内容の
  // execute が来たら 409（再送は同一内容のときだけ許可＝冪等性の担保）。
  const frozen = new Map<
    string,
    {
      mode: 2 | 3;
      digest: string;
      value?: Record<string, unknown>;
      receiptDigest?: string;
    }
  >();
  const requests = new Map<string, string>();
  for (const route of MANAGED_RUNTIME_TOOL_V4_ROUTES) {
    app.post(
      route.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(identity),
      nameManagedRuntimeIncarnation(identity),
      managedRuntimeJsonBody(route.requestBodyLimitBytes),
      async (req: Request, res: Response, next: NextFunction) => {
        // 【補足】1. 共通の本文検証。ルートごとに許可するキー（allowed）を組み立て、それ以外のキー、
        // protocolVersion !== 4、executionProtocol が 2/3 以外、不正な afterSequence を 400 で拒否する。
        const body = object(req.body);
        const reference = parseManagedToolReference(body?.['reference']);
        const mode = body?.['executionProtocol'];
        const execute = route.key === 'measured-execute';
        const acknowledge = route.key === 'measured-acknowledge';
        const allowed = [
          'protocolVersion',
          'executionProtocol',
          'reference',
          ...(execute
            ? ['toolName', 'input', ...(mode === 3 ? ['capture'] : [])]
            : []),
          ...(acknowledge
            ? ['resultDigest', ...(mode === 3 ? ['receipt'] : [])]
            : []),
          ...(route.key === 'measured-status' ? ['afterSequence'] : []),
        ];
        if (
          !body ||
          !reference ||
          body['protocolVersion'] !== 4 ||
          (mode !== 2 && mode !== 3) ||
          Object.keys(body).some((key) => !allowed.includes(key)) ||
          (body['afterSequence'] !== undefined &&
            (!Number.isSafeInteger(body['afterSequence']) ||
              Number(body['afterSequence']) < 0))
        ) {
          res.status(400).json({ code: 'managed_runtime_measurement_invalid' });
          return;
        }
        try {
          // 【補足】2. 参照のダイジェストをキーに、確定済み状態（frozen）とのプロトコル不一致を検出する。
          const identityKey = managedToolDigest(reference);
          const saved = frozen.get(identityKey);
          if (saved && saved.mode !== mode) {
            res.status(409).json({ code: 'managed_tool_result_conflict' });
            return;
          }
          if (execute) {
            if (
              !object(body['input']) ||
              typeof body['toolName'] !== 'string' ||
              !body['toolName'].length ||
              (mode === 3 && !parseManagedShellCapture(body['capture']))
            ) {
              res
                .status(400)
                .json({ code: 'managed_runtime_measurement_invalid' });
              return;
            }
            const requestDigest = managedToolDigest({
              executionProtocol: mode,
              toolName: body['toolName'],
              input: body['input'],
              capture: body['capture'] ?? null,
            });
            const original = requests.get(identityKey);
            if (original && original !== requestDigest) {
              res.status(409).json({ code: 'managed_tool_result_conflict' });
              return;
            }
            requests.set(identityKey, requestDigest);
          }
          // 【補足】3. 既に acknowledge 済み（value なし）の場合は executor を呼ばずに 'acknowledged' を返す。
          // acknowledge の再送では、resultDigest と receipt が初回と一致しなければ 409。
          if (saved && !saved.value) {
            if (
              acknowledge &&
              (body['resultDigest'] !== saved.digest ||
                managedToolDigest(body['receipt'] ?? null) !==
                  saved.receiptDigest)
            ) {
              res.status(409).json({ code: 'managed_tool_result_conflict' });
              return;
            }
            res.json({
              protocolVersion: 4,
              executionProtocol: mode,
              state: 'acknowledged',
            });
            return;
          }
          // 【補足】4. ルートごとの処理。execute は v2 なら execute()→status()、v3 なら executeV3() を
          // measure: true で呼ぶ。v3 の capture には、入力の is_background が true なら background、
          // ツールが monitor なら monitoring のフラグを追加する。
          let view: ManagedToolInvocationView | ManagedToolV3View | null;
          if (execute) {
            const input = object(body['input']);
            const toolName = body['toolName'];
            const capture =
              mode === 3
                ? parseManagedShellCapture(body['capture'])
                : undefined;
            if (
              !input ||
              typeof toolName !== 'string' ||
              !toolName.length ||
              (mode === 3 && !capture)
            ) {
              res
                .status(400)
                .json({ code: 'managed_runtime_measurement_invalid' });
              return;
            }
            if (mode === 2) {
              await executor.execute(reference, toolName, input, true);
              view = await executor.status(reference);
            } else {
              view = await executor.executeV3({
                reference,
                measure: true,
                toolName,
                input,
                capture: {
                  ...capture!,
                  ...(input['is_background'] === true
                    ? { background: true as const }
                    : {}),
                  ...(toolName === 'monitor'
                    ? { monitoring: true as const }
                    : {}),
                },
              });
            }
          } else if (acknowledge) {
            // 【補足】acknowledge: 現在の状態を取得し、unknown/acknowledged ならそのまま返す。settled で
            // かつ送られてきた resultDigest が（固定済みまたは再計算した）結果のダイジェストと一致する
            // 場合のみ、v2 は acknowledge()、v3 は受領証付きで acknowledgeV3() を呼び、frozen を
            // 「acknowledged（value なし）」の状態に置き換える。
            view =
              mode === 2
                ? await executor.status(reference)
                : executor.statusV3(reference);
            if (
              !view ||
              view.state === 'unknown' ||
              view.state === 'acknowledged'
            ) {
              res.json({
                protocolVersion: 4,
                executionProtocol: mode,
                state: view?.state ?? 'unknown',
              });
              return;
            }
            const measured =
              saved?.value ??
              measuredToolView(mode, view, executor.measurements(reference));
            if (
              view.state !== 'settled' ||
              body['resultDigest'] !== measured['resultDigest']
            ) {
              res.status(409).json({ code: 'managed_tool_result_conflict' });
              return;
            }
            if (mode === 2) view = executor.acknowledge(reference);
            else {
              const receipt = parseManagedToolReceipt(body['receipt']);
              if (!receipt) {
                res
                  .status(400)
                  .json({ code: 'managed_runtime_measurement_invalid' });
                return;
              }
              view = await executor.acknowledgeV3(reference, receipt);
            }
            frozen.set(identityKey, {
              mode,
              digest: String(measured['resultDigest']),
              receiptDigest: managedToolDigest(body['receipt'] ?? null),
            });
            res.json({
              protocolVersion: 4,
              executionProtocol: mode,
              state: 'acknowledged',
            });
            return;
          } else {
            view =
              route.key === 'measured-cancel'
                ? mode === 2
                  ? await executor.cancel(reference)
                  : executor.cancelV3(reference)
                : mode === 2
                  ? await executor.status(reference)
                  : executor.statusV3(reference);
          }
          // 【補足】5. execute/status/cancel の応答作成。処理中に acknowledge 済みになっていれば
          // 'acknowledged' を返す。初めて settled を観測したら応答を structuredClone（深いコピー）して
          // frozen に保存し、以後は同じ結果・同じダイジェストを返す。
          const current = frozen.get(identityKey);
          if (current && !current.value) {
            res.json({
              protocolVersion: 4,
              executionProtocol: mode,
              state: 'acknowledged',
            });
            return;
          }
          const measured =
            current?.value ??
            measuredToolView(mode, view, executor.measurements(reference));
          if (measured['state'] === 'settled' && !current)
            frozen.set(identityKey, {
              mode,
              digest: String(measured['resultDigest']),
              value: structuredClone(measured),
            });
          res.json(measured);
        } catch (error) {
          // 【補足】executor の例外を HTTP 応答へ変換。想定外の例外は next(error) で Express の
          // エラーハンドラ（handleManagedRuntimeJsonError）に渡す。
          if (error instanceof ManagedToolConflictError) {
            res.status(409).json({ code: error.code, error: error.message });
            return;
          }
          if (error instanceof ManagedToolInvalidError) {
            res.status(400).json({
              code: 'managed_runtime_measurement_invalid',
              error: error.message,
            });
            return;
          }
          if (error instanceof ManagedToolUnavailableError) {
            res.status(409).json({ code: error.code, error: error.message });
            return;
          }
          next(error);
        }
      },
      handleManagedRuntimeJsonError,
    );
  }
}
