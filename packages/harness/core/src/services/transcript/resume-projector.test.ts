/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  getI18nService,
  initializeI18nService,
  resetI18nService,
} from '../../i18n/index.js';
import type { TranscriptMessage } from '../../protocol/transcript/entry.js';
import type { CompatibleTranscriptView } from './compatibility.js';
import type { TranscriptIndex } from './index.js';
import { projectTranscriptSession } from './resume-projector.js';
import { normalizeMessagesForAPI } from '../../protocol/provider/request-converter.js';
import { splitUserForSdk } from '../../engine/headless-projection.js';

// 【補足】このファイルの役割: resume-projector.ts の projectTranscriptSession() の単体テスト。
// この関数は、ディスクから読み込んで親子関係（parentUuid）を解決したトランスクリプトの
// メッセージ列（chain）を、セッション再開（resume）時に実際に使う状態へ「投影（projection）」する。
// 具体的には、壊れた添付エントリの除去、旧形式データの正規化、重複表示エラーの除去などを行う。
// 本番の呼び出し元は repository.ts（トランスクリプトリポジトリの読み込み処理）。
// 戻り値の chain は「ディスク上の元の履歴」、messages は「モデル/UI に渡す実行時メッセージ」で、
// 両者を区別して検証している点がポイント。

// 【補足】エラー表示文言の取得に i18n（多言語化）サービスを使うため、各テストの前後で初期化/リセットする。

beforeEach(() => initializeI18nService());
afterEach(() => resetI18nService());

// 【補足】全メッセージに共通するセッション項目。`as const` は値をリテラル型として固定する
// TypeScript の記法（Java の final より強く、型そのものが 'session-1' のような定数型になる）。
const SESSION_FIELDS = {
  cwd: '/tmp/project',
  sessionId: 'session-1',
  userType: 'external',
  version: '1.0.0',
  isSidechain: false,
} as const;

describe('projectTranscriptSession', () => {
  // 【補足】テスト名の意味: 「旧形式のフォルダー添付メッセージを再開した後も、モデルへのリクエストと
  // SDK 出力に使え、元の履歴には添付が残ったままであること」。
  // 旧バージョンは content 配列に additional_folder ブロックを保存していた。これを API に送ると
  // 不正なブロックになるため、投影後の messages からは除かれテキストだけになることを確認する。
  // 一方 chain（元の履歴）と入力オブジェクト user は変更されていないこと（非破壊）も確認する。
  // structuredClone はオブジェクトのディープコピーを作る標準 API。
  it('旧文件夹消息恢复后可用于模型请求与 SDK 输出，原始历史仍保留附件', () => {
    const user = {
      ...SESSION_FIELDS,
      type: 'user',
      uuid: 'legacy-user',
      timestamp: '2026-07-20T08:00:00.000Z',
      parentUuid: null,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '继续分析文件夹 /workspace/extra' },
          { type: 'additional_folder', paths: ['/workspace/extra'] },
        ],
      },
    } as unknown as TranscriptMessage;
    const original = structuredClone(user);
    const index = { snapshots: [], contentReplacements: [] } as unknown as TranscriptIndex;
    const compatible: CompatibleTranscriptView = {
      messagesByUuid: new Map([[user.uuid, user]]),
      orderByUuid: new Map([[user.uuid, 0]]),
      diagnostics: [],
      hasCompactBoundary: false,
    };

    const projected = projectTranscriptSession(index, compatible, {
      leafUuid: user.uuid,
      messages: [user],
      diagnostics: [],
    });
    const content = [{ type: 'text', text: '继续分析文件夹 /workspace/extra' }];

    expect(normalizeMessagesForAPI(projected.messages)).toEqual([
      { role: 'user', content },
    ]);
    const resumed = projected.messages[0];
    // 【補足】type による型の絞り込み（narrowing）。これ以降 resumed は user メッセージ型として扱える。
    if (resumed.type !== 'user') throw new Error('应恢复用户消息');
    expect(splitUserForSdk(resumed, SESSION_FIELDS.sessionId)).toMatchObject([
      { type: 'user', message: { role: 'user', content } },
    ]);
    expect(projected.chain).toEqual([original]);
    expect(user).toEqual(original);
  });

  // 【補足】中身が null の壊れた attachment エントリが鎖の途中にあっても、その後ろの正常な
  // メッセージ（assistant）まで切り捨てずに、壊れたエントリだけを取り除くことを確認する。
  // 取り除いた後は assistant の parentUuid が user に付け替えられ、鎖がつながったままになる。
  // これが無いと、1 つの壊れた行のせいで以降の会話がすべて再開時に失われてしまう。
  it('drops malformed attachments without truncating valid descendants', () => {
    const user: TranscriptMessage = {
      ...SESSION_FIELDS,
      type: 'user',
      uuid: 'user',
      timestamp: '2026-07-20T08:00:00.000Z',
      parentUuid: null,
      message: { role: 'user', content: 'continue' },
    };
    const malformed = {
      ...SESSION_FIELDS,
      type: 'attachment',
      uuid: 'malformed-attachment',
      timestamp: '2026-07-20T08:00:00.001Z',
      parentUuid: user.uuid,
      attachment: null,
    } as unknown as TranscriptMessage;
    const assistant: TranscriptMessage = {
      ...SESSION_FIELDS,
      type: 'assistant',
      uuid: 'assistant',
      timestamp: '2026-07-20T08:00:00.002Z',
      parentUuid: malformed.uuid,
      message: {
        type: 'message',
        role: 'assistant',
        stop_sequence: null,
        container: null,
        context_management: null,
        id: 'assistant-message',

        model: 'test-model',
        stop_reason: 'end_turn',

        content: [{ type: 'text', text: 'done' }],
      },
    };
    const chain = [user, malformed, assistant];
    const index = {
      snapshots: [],
      contentReplacements: [],
    } as unknown as TranscriptIndex;
    const compatible: CompatibleTranscriptView = {
      messagesByUuid: new Map(chain.map((message) => [message.uuid, message])),
      orderByUuid: new Map(
        chain.map((message, index) => [message.uuid, index]),
      ),
      diagnostics: [],
      hasCompactBoundary: false,
    };

    const projected = projectTranscriptSession(index, compatible, {
      leafUuid: assistant.uuid,
      messages: chain,
      diagnostics: [],
    });

    expect(projected.chain.map((message) => message.uuid)).toEqual([
      user.uuid,
      assistant.uuid,
    ]);
    expect(projected.chain[1]?.parentUuid).toBe(user.uuid);
    expect(projected.messages.map((message) => message.uuid)).toEqual([
      user.uuid,
      assistant.uuid,
    ]);
    expect(projected.leafUuid).toBe(assistant.uuid);
  });

  // 【補足】旧形式のローカル TUI トランスクリプトは、API エラー発生時に
  //   (1) 技術的な合成（synthetic）エラーの assistant メッセージ と
  //   (2) 画面表示用の同文言の system エラー
  // の 2 つを保存していた。再開時は (2) を重複として messages から除き、(1) だけを残す。
  // ただし、文言が一致しない無関係な system エラー（ここでは 'Hook failed'）は残すこと、
  // chain（元の履歴）からは何も消さないことを確認する。
  it('removes only the legacy system error parented by a synthetic API error', () => {
    const syntheticError: TranscriptMessage = {
      ...SESSION_FIELDS,
      type: 'assistant',
      uuid: 'synthetic-api-error',
      timestamp: '2026-07-20T08:00:00.000Z',
      parentUuid: null,
      message: {
        type: 'message',
        role: 'assistant',
        stop_sequence: null,
        container: null,
        context_management: null,
        id: 'synthetic-message',

        model: '<synthetic>',
        stop_reason: null,

        content: [{ type: 'text', text: 'technical transport error' }],
      },
      isApiErrorMessage: true,
      displayErrorCode: 416,
      errorFallbackMessage: 'Session blocked',
    };
    const duplicateDisplayError: TranscriptMessage = {
      ...SESSION_FIELDS,
      type: 'system',
      uuid: 'legacy-display-error',
      timestamp: '2026-07-20T08:00:00.001Z',
      parentUuid: syntheticError.uuid,
      subtype: 'error',
      level: 'error',
      content: 'Session blocked',
    };
    const userMessage: TranscriptMessage = {
      ...SESSION_FIELDS,
      type: 'user',
      uuid: 'next-user-message',
      timestamp: '2026-07-20T08:00:01.000Z',
      parentUuid: duplicateDisplayError.uuid,
      message: { role: 'user', content: 'continue' },
    };
    const unrelatedSystemError: TranscriptMessage = {
      ...SESSION_FIELDS,
      type: 'system',
      uuid: 'unrelated-system-error',
      timestamp: '2026-07-20T08:00:01.001Z',
      parentUuid: syntheticError.uuid,
      subtype: 'error',
      level: 'error',
      content: 'Hook failed',
    };
    const chain = [
      syntheticError,
      duplicateDisplayError,
      userMessage,
      unrelatedSystemError,
    ];
    const index = {
      snapshots: [],
      contentReplacements: [],
    } as unknown as TranscriptIndex;
    const compatible: CompatibleTranscriptView = {
      messagesByUuid: new Map(chain.map((message) => [message.uuid, message])),
      orderByUuid: new Map(
        chain.map((message, index) => [message.uuid, index]),
      ),
      diagnostics: [],
      hasCompactBoundary: false,
    };

    const projected = projectTranscriptSession(index, compatible, {
      leafUuid: unrelatedSystemError.uuid,
      messages: chain,
      diagnostics: [],
    });

    expect(projected.chain.map((message) => message.uuid)).toEqual([
      'synthetic-api-error',
      'legacy-display-error',
      'next-user-message',
      'unrelated-system-error',
    ]);
    expect(projected.messages.map((message) => message.uuid)).toEqual([
      'synthetic-api-error',
      'next-user-message',
      'unrelated-system-error',
    ]);
    expect(projected.messages.at(-1)).toEqual(
      expect.objectContaining({
        type: 'system',
        subtype: 'error',
        content: 'Hook failed',
      }),
    );
    // New Provider records pass through without the legacy display lookup.
    // 新しい Provider 形式のレコード（modelError を持つもの）は、旧形式の表示文言照合を経ずにそのまま通る。
    // 【補足】vi.spyOn で i18n のエラー文言取得を監視し、一度も呼ばれないことで「照合処理を
    // スキップした」ことを確かめている。finally の mockRestore でスパイを元に戻す。
    const providerError: TranscriptMessage = {
      ...syntheticError,
      modelError: { kind: 'unknown' },
    };
    const providerChain = [providerError, ...chain.slice(1)];
    const textLookup = vi.spyOn(getI18nService(), 'getErrorCodeMessage');
    try {
      const resumed = projectTranscriptSession(index, compatible, {
        leafUuid: unrelatedSystemError.uuid,
        messages: providerChain,
        diagnostics: [],
      });
      expect(textLookup).not.toHaveBeenCalled();
      expect(resumed.messages.map((message) => message.uuid)).toEqual(
        providerChain.map((message) => message.uuid),
      );
    } finally {
      textLookup.mockRestore();
    }
  });
});
