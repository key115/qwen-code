/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/dualOutput/DualOutputBridge.ts のユニットテスト。
// DualOutputBridge は対話型 TUI を表示しながら、同じセッションのイベントを stream-json（1 行 1 JSON の
// JSONL）形式で別チャネル（--json-fd の fd、または --json-file のファイル/FIFO）にも書き出す仕組み。
// ここでは実際に一時ディレクトリへファイル/FIFO を作って書き込ませ、出力された JSONL を読み戻して
// 1) fd/ファイルの検証 2) session_start/session_end などのイベント内容 3) 権限確認（control_request/response）
// 4) バッファ溢れ・ストリームエラー時の自己無効化 5) FIFO（名前付きパイプ）でのノンブロッキング動作
// を確認する。出力先の異常で TUI 本体を壊さない（例外を投げず無効化する）ことが重要な設計要件。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
  HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
} from '../nonInteractive/io/headless-tool-result-text-projection.js';
import {
  DualOutputBridge,
  DUAL_OUTPUT_PROTOCOL_VERSION,
  SUPPORTED_EVENTS,
} from './DualOutputBridge.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】ブリッジが使う Config のメソッド（セッション ID・モデル名）だけを持つ最小モック。
// `as unknown as Config` は一度 unknown を経由して型を強制変換する TS の書き方（無検査キャスト）。
function createMockConfig(): Config {
  return {
    getSessionId: vi.fn().mockReturnValue('test-session'),
    getModel: vi.fn().mockReturnValue('test-model'),
  } as unknown as Config;
}

// 【補足】出力された JSONL ファイルを読み、空行を除いて各行を JSON オブジェクトに変換するヘルパー。
function readJsonl(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('DualOutputBridge', () => {
  let tmpDir: string;
  let target: string;
  let config: Config;
  let bridge: DualOutputBridge | null = null;

  // 【補足】テストごとに独立した一時ディレクトリと空の出力ファイル events.jsonl を用意し、
  // afterEach でブリッジを shutdown してからディレクトリごと削除する（テスト間の干渉を防ぐ）。
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-dual-output-'));
    target = path.join(tmpDir, 'events.jsonl');
    fs.writeFileSync(target, '');
    config = createMockConfig();
  });

  afterEach(async () => {
    await bridge?.shutdown();
    bridge = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】--json-fd で渡されたファイルディスクリプタ（fd）の検証。
  // 0/1/2 は標準入力/標準出力/標準エラーで TUI 自身が使うため予約済みとして拒否する。
  describe('--json-fd validation', () => {
    it.each([0, 1, 2])('rejects reserved fd %d', (fd) => {
      expect(() => new DualOutputBridge(config, { fd })).toThrow(/reserved/);
    });

    it('rejects an unopened fd with a clear message', () => {
      // 9999 is extremely unlikely to be open in the test process
      // テストプロセスで fd 9999 が開いている可能性はほぼないため、「未オープンの fd」として使う。
      expect(() => new DualOutputBridge(config, { fd: 9999 })).toThrow(
        /file descriptor is not open/,
      );
    });
  });

  // 【補足】--json-file（ファイルパス指定）で出力した場合の各種イベントの内容を検証する。
  describe('--json-file output', () => {
    // 【補足】会話記録（chat recording）の書き込み失敗を Config.onChatRecordingFailure で購読し、
    // 該当セッションの session_recording_degraded イベントとして出力すること、および shutdown 時に
    // 購読解除（unsubscribe）され、それ以降の失敗通知は出力されないことを確認する。
    it('emits recording failures for the affected session and unsubscribes on shutdown', async () => {
      let listener:
        | ((event: { sessionId: string; error: Error }) => void)
        | undefined;
      const unsubscribe = vi.fn();
      config = {
        ...createMockConfig(),
        onChatRecordingFailure: vi.fn((nextListener) => {
          listener = nextListener;
          return unsubscribe;
        }),
      } as unknown as Config;
      bridge = new DualOutputBridge(config, { filePath: target });

      listener?.({ sessionId: 'affected-session', error: new Error('EACCES') });
      await bridge.shutdown();

      expect(readJsonl(target)).toContainEqual(
        expect.objectContaining({
          type: 'system',
          subtype: 'session_recording_degraded',
          session_id: 'affected-session',
          data: expect.objectContaining({
            session_id: 'affected-session',
            reason: 'write_failed',
          }),
        }),
      );
      expect(unsubscribe).toHaveBeenCalledOnce();

      listener?.({ sessionId: 'late-session', error: new Error('ENOSPC') });
      expect(readJsonl(target)).not.toContainEqual(
        expect.objectContaining({ session_id: 'late-session' }),
      );
    });

    // 【補足】失敗通知の出力自体が例外を投げた（サイドカー＝出力先の読み手が切断した等）場合、
    // 例外を TUI 側へ伝播させず、ブリッジを無効化（isConnected=false）すること。
    // bridge['adapter'] のようにブラケット記法を使うと、private メンバーにもテストからアクセスできる。
    it('disables dual output when recording failure reporting throws', () => {
      let listener:
        | ((event: { sessionId: string; error: Error }) => void)
        | undefined;
      config = {
        ...createMockConfig(),
        onChatRecordingFailure: vi.fn((nextListener) => {
          listener = nextListener;
          return vi.fn();
        }),
      } as unknown as Config;
      bridge = new DualOutputBridge(config, { filePath: target });
      vi.spyOn(bridge['adapter'], 'emitMessage').mockImplementation(() => {
        throw new Error('sidecar disconnected');
      });

      listener?.({ sessionId: 'affected-session', error: new Error('ENOSPC') });

      expect(bridge.isConnected).toBe(false);
    });

    // 【補足】出力ファイルが存在しない（ENOENT）場合は自動作成して書き込めること。
    it('creates the file automatically when it does not exist (ENOENT fallback)', async () => {
      const newFile = path.join(tmpDir, 'does-not-exist.jsonl');
      // newFile is NOT pre-created — tests the ENOENT fallback path
      // newFile は事前に作成していない。ENOENT 時のフォールバック経路を検証するため。
      bridge = new DualOutputBridge(config, { filePath: newFile });
      await bridge.shutdown();

      const lines = readJsonl(newFile);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines[0]).toMatchObject({
        type: 'system',
        subtype: 'session_start',
      });
    });

    // 【補足】コンストラクタ実行直後に最初の行として session_start が出力されること。
    it('emits a session_start event immediately on construction', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      await bridge.shutdown();

      const lines = readJsonl(target);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines[0]).toMatchObject({
        type: 'system',
        subtype: 'session_start',
        data: { session_id: 'test-session' },
      });
    });

    // 【補足】session_start に機能ハンドシェイク（CLI バージョン、protocol_version、supported_events）が
    // 含まれること。利用者（外部ツール）はこれを見て対応機能を判定するため、プロトコル番号も 2 で固定確認する。
    it('session_start carries a capability handshake (version, protocol_version, supported_events)', async () => {
      bridge = new DualOutputBridge(
        config,
        { filePath: target },
        { version: '1.2.3' },
      );
      await bridge.shutdown();

      const lines = readJsonl(target);
      const start = lines.find(
        (l) => l['type'] === 'system' && l['subtype'] === 'session_start',
      );
      expect(start).toBeDefined();
      const data = (start as { data: Record<string, unknown> }).data;
      expect(data['version']).toBe('1.2.3');
      expect(data['protocol_version']).toBe(DUAL_OUTPUT_PROTOCOL_VERSION);
      expect(data['supported_events']).toEqual([...SUPPORTED_EVENTS]);
      expect(DUAL_OUTPUT_PROTOCOL_VERSION).toBe(2);
    });

    // 【補足】巨大なツール結果（約 100KB）をそのまま書かず、ヘッドレスモードと同じ上限
    // （HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET）まで切り詰め、切り詰めマーカーを含めること。
    // protocol_version 2 で導入された挙動。
    it('writes bounded tool result content to the sidecar file', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      const display = 'HEAD-' + 'x'.repeat(100_000) + '-TAIL';

      bridge.emitToolResult(
        {
          callId: 'tool-large',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
        {
          callId: 'tool-large',
          responseParts: [],
          resultDisplay: display,
          error: undefined,
          errorType: undefined,
        },
      );
      await bridge.shutdown();

      const user = readJsonl(target).find((line) => line['type'] === 'user');
      const content = (
        user as {
          message: { content: Array<{ content: string }> };
        }
      ).message.content[0].content;

      expect(
        Buffer.byteLength(JSON.stringify(content), 'utf8'),
      ).toBeLessThanOrEqual(HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET);
      expect(content).toContain(HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
      expect(content).not.toBe(display);
    });

    // 【補足】正常終了（shutdown）時に session_end が出力されること。
    it('emits session_end on shutdown for a clean termination signal', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      await bridge.shutdown();

      const lines = readJsonl(target);
      const end = lines.find(
        (l) => l['type'] === 'system' && l['subtype'] === 'session_end',
      );
      expect(end).toMatchObject({
        type: 'system',
        subtype: 'session_end',
        data: { session_id: 'test-session' },
      });
    });

    // 【補足】shutdown を 2 回呼んでも session_end は 1 回だけ（冪等性）。終了処理が複数経路から呼ばれても安全にするため。
    it('shutdown is idempotent — calling it twice emits session_end only once', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      await bridge.shutdown();
      await bridge.shutdown();

      const lines = readJsonl(target);
      const endEvents = lines.filter(
        (l) => l['type'] === 'system' && l['subtype'] === 'session_end',
      );
      expect(endEvents).toHaveLength(1);
    });

    // 【補足】不明な request_id などの制御エラーが control_response（subtype: 'error'）として出力されること。
    it('emitControlError routes through the adapter as a control_response error', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      bridge.emitControlError('req-missing', 'unknown request_id');
      await bridge.shutdown();

      const lines = readJsonl(target);
      const errorResponse = lines.find(
        (l) =>
          l['type'] === 'control_response' &&
          (l['response'] as { subtype?: string })?.subtype === 'error',
      );
      expect(errorResponse).toMatchObject({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: 'req-missing',
          error: 'unknown request_id',
        },
      });
    });

    // 【補足】ツール実行の権限確認が control_request（subtype: 'can_use_tool'）として、
    // ユーザーの回答が control_response（allowed: false など）として出力されること。
    // 外部ツールが TUI と同じ権限確認の流れを観測できるようにするための出力。
    it('routes permission requests + responses through the adapter', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      bridge.emitPermissionRequest(
        'req-1',
        'shell',
        'tu-1',
        { cmd: 'ls' },
        null,
        [
          {
            type: 'allow',
            label: 'Allow Command',
            description: 'Exact one-off approval required',
          },
        ],
      );
      bridge.emitControlResponse('req-1', false);
      await bridge.shutdown();

      const lines = readJsonl(target);
      const request = lines.find((l) => l['type'] === 'control_request');
      const response = lines.find((l) => l['type'] === 'control_response');
      expect(request).toMatchObject({
        type: 'control_request',
        request_id: 'req-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'shell',
          tool_use_id: 'tu-1',
          input: { cmd: 'ls' },
          permission_suggestions: [
            {
              type: 'allow',
              label: 'Allow Command',
              description: 'Exact one-off approval required',
            },
          ],
          blocked_path: null,
        },
      });
      expect(response).toMatchObject({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-1',
          response: { allowed: false },
        },
      });
    });

    // 【補足】shutdown 後は isConnected=false になり、以降の出力呼び出しは例外を投げずに黙って捨てられること。
    it('reports isConnected=false after shutdown and silently drops further events', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      await bridge.shutdown();
      expect(bridge.isConnected).toBe(false);

      // Should not throw
      // 例外を投げないこと。
      expect(() =>
        bridge!.emitPermissionRequest('req', 'tool', 'tu', {}),
      ).not.toThrow();
      expect(() => bridge!.emitControlResponse('req', true)).not.toThrow();
    });
  });

  // 【補足】書き込みバッファ溢れ対策の検証。読み手がデータを読まないと Node.js の WriteStream に
  // 未送信データが溜まり続けメモリを圧迫するため、1MB（MAX_BUFFERED_BYTES）を超えたら自ら無効化する。
  describe('buffer overflow guard', () => {
    it('disables itself when buffered data exceeds 1 MB', () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      expect(bridge.isConnected).toBe(true);

      // Simulate a bloated buffer by overriding writableLength
      // writableLength（未送信バイト数）を上書きして、バッファが膨れた状態を擬似的に作る。
      Object.defineProperty(bridge['stream'], 'writableLength', {
        value: 1024 * 1024 + 1,
      });

      // Any write method should trigger the guard
      // どの書き込みメソッドでもガードが発動するはず。
      bridge.emitSystemMessage('test', {});
      expect(bridge.isConnected).toBe(false);
    });

    // 【補足】溢れたらストリームを destroy し、読み手側に EOF（終端）が届くようにすること。
    it('destroys the stream on overflow so consumers receive EOF', () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      const destroySpy = vi.spyOn(bridge['stream'], 'destroy');

      Object.defineProperty(bridge['stream'], 'writableLength', {
        value: 1024 * 1024 + 1,
      });

      bridge.emitSystemMessage('test', {});
      expect(destroySpy).toHaveBeenCalled();
    });

    // 【補足】ストリーム破棄後の shutdown が、書き込み完了待ちでハングせずにすぐ完了すること。
    it('shutdown resolves immediately after buffer overflow destroys stream', async () => {
      bridge = new DualOutputBridge(config, { filePath: target });

      Object.defineProperty(bridge['stream'], 'writableLength', {
        value: 1024 * 1024 + 1,
      });
      bridge.emitSystemMessage('test', {});
      expect(bridge.isConnected).toBe(false);

      await expect(bridge.shutdown()).resolves.toBeUndefined();
    });

    // 【補足】ストリームの 'error' イベント（例: EAGAIN）を受けたら、例外を投げずに無効化すること。
    it('disables on ERR_SYSTEM_ERROR stream error', () => {
      bridge = new DualOutputBridge(config, { filePath: target });
      expect(bridge.isConnected).toBe(true);

      bridge['stream'].emit(
        'error',
        Object.assign(new Error('EAGAIN'), { code: 'ERR_SYSTEM_ERROR' }),
      );
      expect(bridge.isConnected).toBe(false);
    });
  });

  // 【補足】FIFO（名前付きパイプ、mkfifo で作る）を出力先にした場合の検証。Windows には mkfifo が無いため
  // describe.skipIf でスキップする。FIFO は読み手がいないと open がブロックしうるため、
  // 実装は O_NONBLOCK で開き、読み手不在（ENXIO）なら O_RDWR で開き直す。
  describe.skipIf(process.platform === 'win32')(
    'FIFO (named pipe) support',
    () => {
      let fifoPath: string;

      beforeEach(() => {
        fifoPath = path.join(tmpDir, 'events.fifo');
        execSync(`mkfifo "${fifoPath}"`);
      });

      // 【補足】読み手が接続していなくてもコンストラクタがブロックせず（500ms 以内）、接続状態になること。
      it('does not block when opened without a reader connected', () => {
        const start = Date.now();
        bridge = new DualOutputBridge(config, { filePath: fifoPath });
        const elapsed = Date.now() - start;

        expectWithinLatencyBudget(elapsed, 500);
        expect(bridge.isConnected).toBe(true);
      });

      // 【補足】ブリッジ作成後に読み手が接続しても、それまでに書いたイベント（session_start と test_event）を
      // 受け取れること。読み手が open した時点で shutdown し、'end'（EOF）までのデータを集めて検証する。
      it('delivers events to a reader that connects after construction', async () => {
        bridge = new DualOutputBridge(config, { filePath: fifoPath });
        bridge.emitSystemMessage('test_event', { key: 'value' });

        const received = await new Promise<string>((resolve) => {
          const chunks: Buffer[] = [];
          const reader = fs.createReadStream(fifoPath);
          reader.on('data', (chunk) => chunks.push(chunk as Buffer));
          reader.on('end', () => resolve(Buffer.concat(chunks).toString()));
          reader.on('open', () => bridge!.shutdown());
        });

        const lines = received
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        expect(lines[0]).toMatchObject({
          type: 'system',
          subtype: 'session_start',
        });
        const testEvent = lines.find(
          (l: Record<string, unknown>) =>
            l['type'] === 'system' && l['subtype'] === 'test_event',
        );
        expect(testEvent).toMatchObject({
          data: { key: 'value' },
        });
      });

      // 【補足】読み取り権限の無い FIFO ではわかりやすいエラーを投げること。root 実行などで
      // パーミッションビットが効かない環境ではスキップする。
      it.skipIf(!arePermissionBitsEnforced())(
        'throws actionable error when FIFO lacks read permission',
        () => {
          const noReadFifo = path.join(tmpDir, 'no-read.fifo');
          // chmod 0200 (write-only): first openSync(O_WRONLY) returns ENXIO
          // (no reader), retry with O_RDWR fails EACCES (no read permission)
          // chmod 0200（書き込み専用）: 最初の openSync(O_WRONLY) は読み手不在で ENXIO を返し、
          // O_RDWR での再試行は読み取り権限が無いため EACCES で失敗する。
          execSync(`mkfifo "${noReadFifo}" && chmod 0200 "${noReadFifo}"`);
          try {
            expect(
              () => new DualOutputBridge(config, { filePath: noReadFifo }),
            ).toThrow(/permission denied opening FIFO for read-write/);
          } finally {
            execSync(`chmod 644 "${noReadFifo}"`);
          }
        },
      );
    },
  );
});
