/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core';
import { DaemonDrainingError } from '../server/session-archive.js';
import { StandaloneSessionServiceError } from '../conversations/standalone-session-service.js';
import { WorkspaceRuntimeInitializationError } from '../workspace-runtime-coordinator.js';
import {
  AcpChildCapacityExceededError,
  BridgeChannelQuarantinedError,
  BridgeTimeoutError,
  InvalidSessionMetadataError,
  ManagedSessionBranchUnsupportedError,
  RequestedSessionIdRejectedError,
  RestoreInProgressError,
  SessionRestoreTimeoutError,
} from '../acp-session-bridge.js';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { SessionTranscriptSnapshotUnavailableError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { WorkspaceTrustGrantIneffectiveError } from '../workspace-service/types.js';
import { toRpcError } from './dispatch.js';
import { RPC } from './json-rpc.js';

// 【補足】このファイルの役割: dispatch.ts の toRpcError()（throw されたエラーを JSON-RPC のエラーオブジェクト
// { code, message, data } に変換する関数）の単体テスト。ACP over HTTP/WS の応答で使われる。
// 重要な観点:
// - data.httpStatus に REST API と同じ HTTP ステータス（400/409/503/504 など）を入れ、
//   SDK クライアントが REST と同じ基準でエラーを分類・再試行できること
// - data.errorKind に安定したエラー種別を入れること（クラスの instanceof が使えない別バンドルからのエラーや、
//   JSON で運ばれてきたエラーオブジェクトも、name / code / errorKind で判定する）
// - 分類できないエラーは内部情報を漏らさず汎用の 'Internal error' にまとめること

// 【補足】別バンドル（別モジュールインスタンス）で作られたエラーは instanceof が効かないため、
// name と code の「安定した契約」だけで分類できることを確認する。Object.assign で name/code を後付けした素の Error を使う。
describe('startup errors across bundle boundaries', () => {
  it.each([
    ['invalid_startup_config', 400, RPC.INVALID_PARAMS],
    // A rejected selection is caller input too — the JSON-RPC code agrees
    // with the REST 4xx classification, and data.httpStatus keeps the 422.
    // 拒否された選択も呼び出し側の入力の問題である。JSON-RPC のコードは REST の 4xx 分類と一致させ、
    // data.httpStatus には 422 をそのまま残す。
    ['startup_config_rejected', 422, RPC.INVALID_PARAMS],
  ] as const)(
    'maps %s by its stable contract',
    (errorKind, httpStatus, code) => {
      const error = Object.assign(new Error('startup rejected'), {
        name: 'SessionStartupConfigError',
        code: errorKind,
      });
      expect(toRpcError(error)).toEqual({
        code,
        message: 'startup rejected',
        data: { errorKind, httpStatus },
      });
    },
  );
});

// 【補足】ACP 子プロセスの同時起動数上限に達したエラー（503）が、上限値・使用数とともに伝わること。
// ワークスペースランタイム初期化エラーに包まれていても（wrapped=true）中身を取り出して同じ形にする。
describe('capacity RPC errors', () => {
  it.each([false, true])(
    'carries capacity through runtime wrapper=%s',
    (wrapped) => {
      const error = new AcpChildCapacityExceededError(6, 6);
      expect(
        toRpcError(
          wrapped ? new WorkspaceRuntimeInitializationError(error) : error,
        ),
      ).toEqual({
        code: RPC.INTERNAL_ERROR,
        message: error.message,
        data: {
          httpStatus: 503,
          errorKind: error.code,
          maxConcurrentChildren: 6,
          committedAcpChildren: 6,
        },
      });
    },
  );
  // 【補足】standalone セッション作成のロールバックエラーが容量不足を内包する場合、外側の分類（code）を保ちつつ capacity 情報も含めること。
  it('preserves standalone rollback classification with nested capacity', () => {
    const capacity = {
      code: 'acp_child_capacity_exhausted' as const,
      maxConcurrentChildren: 1,
      committedAcpChildren: 1,
    };
    expect(
      toRpcError(
        new StandaloneSessionServiceError(
          'standalone_creation_rolled_back',
          'id',
          'rollback',
          true,
          capacity,
        ),
      ),
    ).toMatchObject({
      data: {
        code: 'standalone_creation_rolled_back',
        httpStatus: 503,
        capacity,
        sessionId: 'id',
      },
    });
  });
});

// 【補足】ブリッジ（ACP 子プロセスとの橋渡し）層の拒否エラーと、REST 側の対応するステータスとの対応を検証する。
describe('paired Bridge rejections', () => {
  // 【補足】不正なセッション id 指定は 400。メッセージに入力値をそのまま含めない（反射型の情報混入を避けるため）。
  it('maps an invalid requested ID to 400 without echoing it', () => {
    expect(
      toRpcError(new RequestedSessionIdRejectedError('invalid_session_id')),
    ).toEqual({
      code: RPC.INVALID_PARAMS,
      message: 'Invalid params: Requested session ID is invalid',
      data: { httpStatus: 400, errorKind: 'invalid_session_id' },
    });
  });

  // 【補足】既に稼働中のセッション id を指定した場合は 409（競合）で、conflict: 'live' を付ける。
  it('maps a live requested ID to the shared 409 conflict shape', () => {
    expect(
      toRpcError(
        new RequestedSessionIdRejectedError('session_id_conflict', 'id'),
      ),
    ).toEqual({
      code: RPC.INVALID_PARAMS,
      message: 'Invalid params: Session id is already live',
      data: {
        httpStatus: 409,
        errorKind: 'session_id_conflict',
        sessionId: 'id',
        conflict: 'live',
      },
    });
  });

  // 【補足】Managed（管理型）実行エンジンのセッションでは未対応の分岐（branch）操作を要求された場合は 409。
  it('maps an unsupported Managed branch to 409', () => {
    const error = new ManagedSessionBranchUnsupportedError('id');
    expect(toRpcError(error)).toEqual({
      code: RPC.INVALID_PARAMS,
      message: error.message,
      data: {
        httpStatus: 409,
        errorKind: 'managed_session_branch_unsupported',
        sessionId: 'id',
      },
    });
  });

  // 【補足】セッションを現在の実行エンジンで再開できない場合、ホスト側で検出したエラーでも、ACP 子プロセスから
  // JSON-RPC エラーオブジェクト（code -32024）として返ってきた場合でも、同じ 409 の形にそろえること。
  it.each([
    ['host selection', new SessionExecutionEngineError('id', 'empty')],
    [
      'the ACP child',
      {
        code: -32024,
        message: 'belongs to managed',
        data: {
          errorKind: 'session_execution_engine_unavailable',
          sessionId: 'id',
        },
      },
    ],
  ])('maps an owner rejection from %s to 409', (_source, error) => {
    expect(toRpcError(error)).toEqual({
      code: RPC.INVALID_PARAMS,
      message:
        'This session cannot be resumed with the current execution engine.',
      data: {
        httpStatus: 409,
        errorKind: 'session_execution_engine_unavailable',
      },
    });
  });

  // 【補足】Managed エンジンの隔離（quarantine: ワーカー停止を確認できず一時的に受付を止めている状態）は、
  // 一時的な拒否として 503（後で再試行可）にする。再開不能の 409 と混同しないこと。
  it('maps a Managed engine quarantine to a temporary refusal, never the resume-conflict shape', () => {
    expect(
      toRpcError({
        code: -32024,
        message:
          "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
        data: { errorKind: 'managed_engine_quarantined' },
      }),
    ).toEqual({
      code: -32024,
      message:
        "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
      data: {
        httpStatus: 503,
        errorKind: 'managed_engine_quarantined',
      },
    });
  });

  it('answers the service-level quarantine code with httpStatus 503', () => {
    // After the bindAndRelease translation a liftable refusal arrives as a
    // StandaloneSessionServiceError; the ladder must keep 503=retry-later
    // instead of falling to the default 409 the ACP surface already avoids.
    // bindAndRelease での変換後、解除可能な拒否は StandaloneSessionServiceError として届く。
    // 判定の段（ladder）は、ACP 側ですでに避けている既定の 409 に落とさず、503（後で再試行）を保たなければならない。
    expect(
      toRpcError(
        new StandaloneSessionServiceError(
          'managed_engine_quarantined',
          'session-1',
          'The Managed engine is quarantined while a Runtime worker stop stays unproven; retry once it proves.',
          true,
        ),
      ),
    ).toMatchObject({
      data: {
        code: 'managed_engine_quarantined',
        errorKind: 'managed_engine_quarantined',
        httpStatus: 503,
        retryable: true,
      },
    });
  });
});

// 【補足】会話記録（transcript）のスナップショットが取得できないエラーを、デーモン内発生でも ACP 子プロセス由来でも REST と同じ 409 にする。
describe('transcript snapshot rejections', () => {
  it.each([
    [
      'the daemon',
      new SessionTranscriptSnapshotUnavailableError('id'),
      'Transcript snapshot is unavailable for session id',
    ],
    [
      'the ACP child',
      // What the ACP SDK rejects with: the JSON-RPC error object, not an Error.
      // ACP SDK が reject するときの値: Error インスタンスではなく JSON-RPC のエラーオブジェクト。
      {
        code: -32010,
        message: 'Transcript snapshot is unavailable for session id',
        data: { errorKind: 'transcript_snapshot_unavailable', sessionId: 'id' },
      },
      'Transcript snapshot is unavailable for session id',
    ],
  ])('maps one raised by %s to 409 like REST', (_source, error, message) => {
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message,
      data: { httpStatus: 409, errorKind: 'transcript_snapshot_unavailable' },
    });
  });
});

// 【補足】その他の個別エラー種別の写像。
describe('toRpcError', () => {
  // 【補足】'request' は RequestError インスタンスのまま、'wire' は JSON で往復させてクラス情報を失った素のオブジェクト。
  // どちらでも、同じツール呼び出しの繰り返しで拒否された際の回復案内（/compress を試す）を保つこと。
  it.each(['request', 'wire'] as const)(
    'preserves repeated-tool-call recovery guidance from a %s error',
    (transport) => {
      const message = 'Provider rejected repeated tool calls. Try /compress.';
      const data = {
        errorKind: 'repetitive_tool_calls',
        details: message,
      };
      const source = new RequestError(RPC.INTERNAL_ERROR, message, data);
      const error: unknown =
        transport === 'request'
          ? source
          : JSON.parse(JSON.stringify(source.toErrorResponse()));

      expect(toRpcError(error)).toEqual({
        code: RPC.INTERNAL_ERROR,
        message,
        data,
      });
    },
  );

  // 【補足】ワークフローのパラメータ不正（workflow_invalid_params）はメッセージを保ち、400 を付ける。
  it.each(['request', 'wire'] as const)(
    'preserves workflow parameter details from a %s error',
    (transport) => {
      const source = RequestError.invalidParams(
        { errorKind: 'workflow_invalid_params' },
        '`sourceRef` must contain non-empty id and revision strings',
      );
      const error: unknown =
        transport === 'request'
          ? source
          : JSON.parse(JSON.stringify(source.toErrorResponse()));

      expect(toRpcError(error)).toEqual({
        code: RPC.INVALID_PARAMS,
        message: source.message,
        data: { errorKind: 'workflow_invalid_params', httpStatus: 400 },
      });
    },
  );

  // A run whose stored state rules out the action — no journal to resume,
  // args its snapshot could not keep — is not a daemon fault: the client
  // gets the reason and a status it can branch on.
  // 保存された状態のせいで操作できない実行（再開するジャーナルが無い、スナップショットに引数を残せなかった等）は
  // デーモンの障害ではない。クライアントには理由と、分岐に使えるステータス（409）を返す。
  it.each([
    'workflow_journal_unavailable',
    'workflow_args_unavailable',
    'workflow_run_live_elsewhere',
  ])('answers %s as a conflict that keeps its message', (errorKind) => {
    const source = RequestError.invalidParams(
      { errorKind },
      'Workflow run wf_1234abcd has no journal on disk',
    );

    expect(toRpcError(source)).toEqual({
      code: RPC.INVALID_PARAMS,
      message: source.message,
      data: { errorKind, httpStatus: 409 },
    });
  });

  // The grant is durably recorded but a higher-precedence signal still wins:
  // a conflict the client can branch on, matching the REST twin's 409.
  // 信頼の付与は永続的に記録されたが、より優先度の高い設定がまだ勝っている状態。
  // クライアントが分岐できる競合として、対応する REST API と同じ 409 を返す。
  it('answers an ineffective trust grant as a branchable 409', () => {
    const error = new WorkspaceTrustGrantIneffectiveError('untrusted', 'file');

    expect(toRpcError(error)).toEqual({
      code: RPC.INVALID_PARAMS,
      message: error.message,
      data: { errorKind: 'trust_grant_ineffective', httpStatus: 409 },
    });
  });

  // Nothing started, and the daemon is not at fault for it: the write that
  // keeps a second runner off this journal did not land. Retryable.
  // 何も始まっておらず、デーモンの落ち度でもない: 2 つ目の実行者がこのジャーナルを使わないようにするための
  // 書き込みが反映されなかった。再試行可能（503）。
  it('answers workflow_not_recorded as unavailable, with its message', () => {
    const source = RequestError.invalidParams(
      { errorKind: 'workflow_not_recorded' },
      'Could not record that workflow run wf_1234abcd is running again',
    );

    expect(toRpcError(source)).toEqual({
      code: RPC.INVALID_PARAMS,
      message: source.message,
      data: { errorKind: 'workflow_not_recorded', httpStatus: 503 },
    });
  });

  // 【補足】分類できないエラーは、元のメッセージや details を出さず、一律に 'Internal error' / errorKind: 'internal' にすること。
  // 4 つ目は errorKind が既知（repetitive_tool_calls）でも、メッセージが汎用の 'Internal error' なら内部エラー扱いになる例。
  it.each([
    new Error('Unexpected workflow failure'),
    RequestError.invalidParams(undefined, 'Unclassified parameter error'),
    RequestError.internalError(
      { errorKind: 'unknown_workflow_error', details: 'Internal details' },
      'Unexpected workflow failure',
    ),
    new RequestError(RPC.INTERNAL_ERROR, 'Internal error', {
      errorKind: 'repetitive_tool_calls',
      details: 'Internal details',
    }),
  ])('keeps unclassified errors as internal failures: %s', (error) => {
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: 'Internal error',
      data: { errorKind: 'internal' },
    });
  });

  // 【補足】デーモンが終了処理中（draining）でメンテナンス操作を受け付けない場合の写像。
  it('maps sealed maintenance to a JSON-RPC server error', () => {
    expect(toRpcError(new DaemonDrainingError())).toEqual({
      code: RPC.INTERNAL_ERROR,
      message:
        'The daemon is draining and no longer accepts session maintenance.',
      data: { errorKind: 'daemon_draining' },
    });
  });

  // 【補足】standalone セッションの作業ディレクトリが無い場合は 409 + retryable: true（ディレクトリが戻れば再試行できる）。
  it('maps a missing standalone directory as retryable', () => {
    const error = new StandaloneSessionServiceError(
      'working_directory_missing',
      'standalone-1',
      'The standalone working directory is missing.',
      true,
    );
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: error.message,
      data: {
        code: 'working_directory_missing',
        errorKind: 'working_directory_missing',
        httpStatus: 409,
        retryable: true,
        sessionId: 'standalone-1',
      },
    });
  });

  // 【補足】セッション復元のタイムアウトは 504 で、retryAfterSeconds（タイムアウト値から算出）など REST と同じ詳細を付ける。
  it('maps session restore timeouts with the REST-equivalent details', () => {
    const error = new SessionRestoreTimeoutError(
      'persisted-1',
      'resume',
      60_000,
    );
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: error.message,
      data: {
        code: 'session_restore_timeout',
        errorKind: 'restore_timeout',
        httpStatus: 504,
        retryable: true,
        retryAfterSeconds: 60,
        sessionId: 'persisted-1',
        action: 'resume',
        timeoutMs: 60_000,
      },
    });
  });

  // 【補足】セッション作成（newSession）のタイムアウトは 504 + 再試行の目安秒数を付けた公開の契約どおりに返すこと。
  it('maps session initialization timeouts with the public retry contract', () => {
    const error = new BridgeTimeoutError('newSession', 10_000);
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: error.message,
      data: {
        code: 'init_timeout',
        errorKind: 'init_timeout',
        httpStatus: 504,
        retryable: true,
        retryAfterSeconds: 10,
        timeoutMs: 10_000,
      },
    });
  });

  // 【補足】ブリッジのタイムアウトでも、セッション作成（newSession）以外の操作（initialize）は公開契約の対象外なので汎用の内部エラーにする。
  it('leaves non-session-initialization bridge timeouts on the generic path', () => {
    expect(toRpcError(new BridgeTimeoutError('initialize', 10_000))).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: 'Internal error',
      data: { errorKind: 'internal' },
    });
  });

  it('maps the abandoned-restore fence with its reason and hint', () => {
    // SDK transport negotiation prefers acp-ws and acp-http over REST, so
    // without this mapping the default arm turns a retryable fence into an
    // opaque internal 500 on exactly the transports most clients use.
    // SDK のトランスポート選択は REST より acp-ws と acp-http を優先する。この写像が無いと、既定の分岐が
    // 再試行可能な柵（fence: 放棄された復元の後片付け待ち）を、まさに大半のクライアントが使うトランスポート上で
    // 中身の分からない内部エラー 500 に変えてしまう。
    const error = new RestoreInProgressError('persisted-1', 'load', 'load', {
      reason: 'awaiting_abandoned_cleanup',
      retryAfterSeconds: 90,
    });
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: error.message,
      data: {
        code: 'restore_in_progress',
        errorKind: 'restore_in_progress',
        httpStatus: 409,
        retryable: true,
        reason: 'awaiting_abandoned_cleanup',
        retryAfterSeconds: 90,
        sessionId: 'persisted-1',
        activeAction: 'load',
        requestedAction: 'load',
      },
    });
  });

  // 【補足】復元の後片付けに失敗してチャネルが隔離された場合は、503 + 再試行目安 5 秒の「チャネル利用不可」として返す。
  it('maps restore cleanup quarantine as channel unavailable', () => {
    const error = new BridgeChannelQuarantinedError();
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: error.message,
      data: {
        code: 'acp_channel_unavailable',
        errorKind: 'acp_channel_unavailable',
        httpStatus: 503,
        retryable: true,
        reason: 'restore_cleanup_failed',
        retryAfterSeconds: 5,
      },
    });
  });

  // 【補足】チャネル隔離のすべての理由（復元/新規セッションの後片付け失敗・決着遅延）について、理由と待機秒数が伝わること。
  it('carries every quarantine reason and its backoff hint', () => {
    // A fresh-id request never reaches the same-id 409, so this payload is the
    // only operation-budget-scale backoff signal such a caller gets.
    // 新しい id での要求は同一 id 用の 409 には到達しないので、このペイロードが、そうした呼び出し側が得られる
    // 唯一の「操作の時間予算規模」の待機（backoff）の目安になる。
    for (const reason of [
      'restore_cleanup_failed',
      'restore_settlement_overdue',
      'new_session_cleanup_failed',
      'new_session_settlement_overdue',
    ] as const) {
      const error = new BridgeChannelQuarantinedError(reason, 90);
      expect(toRpcError(error)).toMatchObject({
        data: {
          reason,
          retryAfterSeconds: 90,
          httpStatus: 503,
        },
      });
    }
  });

  it('maps invalid session metadata to the REST-equivalent invalid_metadata contract', () => {
    // Without an arm, every invalid `pr`/`displayName` over ACP degrades to
    // an opaque -32603 Internal error and clients cannot tell their own bad
    // input from a daemon fault. REST maps the same error to 400
    // `invalid_metadata` with the offending `field`.
    // 専用の分岐が無いと、ACP 経由の不正な `pr`/`displayName` はすべて中身の分からない -32603 内部エラーになり、
    // クライアントは自分の入力ミスかデーモンの障害かを区別できない。REST は同じエラーを、問題の `field` 付きの
    // 400 `invalid_metadata` に写像している。
    const error = new InvalidSessionMetadataError(
      'pr',
      'must be an object with a positive integer `number`',
    );
    expect(toRpcError(error)).toEqual({
      code: RPC.INVALID_PARAMS,
      message: error.message,
      data: { httpStatus: 400, errorKind: 'invalid_metadata', field: 'pr' },
    });
  });

  // 【補足】保存済みセッションの id が大文字小文字の違いで衝突する場合（SessionIdCaseConflictError）は、
  // errorKind: 'session_conflict' とし、エラーの sessionId（第 1 引数）を data に入れて返すこと。
  it('maps persisted case conflicts to the session_conflict contract', () => {
    const error = new SessionIdCaseConflictError(
      '550e8400-e29b-41d4-a716-446655440149',
      '550E8400-E29B-41D4-A716-446655440149',
    );
    expect(toRpcError(error)).toEqual({
      code: RPC.INTERNAL_ERROR,
      message: error.message,
      data: {
        errorKind: 'session_conflict',
        sessionId: '550e8400-e29b-41d4-a716-446655440149',
      },
    });
  });
});
