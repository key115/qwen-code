/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { Storage } from '../config/storage.js';
import {
  ChatRecordingService,
  type ChatRecord,
  type ChatRecordingRestoreState,
} from './chatRecordingService.js';
import {
  readSessionTitleSidecar,
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';
import { SessionService } from './sessionService.js';

// 【補足】このファイルの役割: ChatRecordingService（chatRecordingService.ts）が
// セッション一覧用の「タイトルサイドカー」（<sessionId>.title.json、session-title-sidecar.ts）を
// いつ・どの値で書くかを検証するテスト。サイドカーは sessionService.ts のセッション一覧表示で使われ、
// トランスクリプト（.jsonl）全体を読まずにタイトルを出すための派生キャッシュ。
// 表示名の優先順位（テストから読み取れるルール）:
//   1. ユーザーが明示的に付けた名前（manual）や自動命名（auto）＝明示タイトルが最優先
//   2. 明示タイトルが無ければ「最初のテキスト付きプロンプト」（source='prompt'）を表示名にする
//   3. 後続のプロンプトで上書きはしない（ただし最初のプロンプトが画像のみ等で文字が無い場合は次のテキストを採用）
// また、セッション再開（resume）時に既存トランスクリプトからサイドカーを再構成（seed）する挙動も確認する。
// モックは使わず、一時ディレクトリに実ファイルを書く。テスト文字列に中国語が多いのは
// マルチバイト文字でも正しく扱えるかを確かめるため。
// 【補足】テスト用の固定セッション ID。<SESSION_ID>.jsonl / <SESSION_ID>.title.json のファイル名になる。
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('ChatRecordingService - list title sidecar', () => {
  let root: string;
  let projectDir: string;
  let service: ChatRecordingService;
  let sessionService: SessionService;
  let sidecarPath: string;
  let transcriptPath: string;
  // 【補足】テスト内で作った全レコーダー。afterEach で flush（未完了の非同期書き込みを待つ）してから
  // 一時ディレクトリを消すために保持する。flush せずに消すと書き込み途中でエラーになり得る。
  const recorders: ChatRecordingService[] = [];

  // 【補足】ChatRecordingService が使う Config のメソッドだけを持つスタブを作る。
  // overrides で getSessionService や getResumedSessionData（再開データ）を差し替えられる。
  // `as unknown as Config` は必要なメソッドだけでテストするための二段キャスト。
  function makeConfig(overrides: Record<string, unknown> = {}): Config {
    return {
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test-model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getResumedSessionData: () => undefined,
      storage: {
        getProjectDir: () => projectDir,
        getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
      },
      ...overrides,
    } as unknown as Config;
  }

  // 【補足】レコーダーを作って recorders に登録するヘルパー。restoreState を渡すと
  // 「投影（projection）済みの状態から復元したセッション」として起動する。
  const newService = (
    config = makeConfig(),
    restoreState?: ChatRecordingRestoreState,
  ) => {
    const recorder = new ChatRecordingService(
      config,
      undefined,
      /* writerLeaseRequired（書き込みリース不要） */ false,
      restoreState,
    );
    recorders.push(recorder);
    return recorder;
  };

  // 【補足】セッション再開を再現するヘルパー。
  //   1. messages を JSONL（1 行 1 JSON）としてトランスクリプトファイルへ実際に書き出す
  //   2. getResumedSessionData がそのメッセージ列とファイルパスを返す Config でレコーダーを作る
  // `messages.at(-1)?.uuid ?? null` は「末尾要素の uuid、配列が空なら null」。
  // `?.` は null/undefined なら以降を評価せず undefined を返すオプショナルチェーン、`??` はその既定値指定。
  function resume(messages: ChatRecord[]): ChatRecordingService {
    writeFileSync(
      transcriptPath,
      messages.map((message) => JSON.stringify(message) + '\n').join(''),
    );
    return newService(
      makeConfig({
        getResumedSessionData: () => ({
          conversation: { messages },
          filePath: transcriptPath,
          lastCompletedUuid: messages.at(-1)?.uuid ?? null,
        }),
      }),
    );
  }

  // 【補足】実際の Storage / SessionService を使い、本番と同じ規則でプロジェクトディレクトリと
  // トランスクリプト・サイドカーのパスを求める（パス規則のずれをテストで検出できるようにするため）。
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-recording-title-'));
    const runtimeBaseDir = path.join(root, '.qwen');
    projectDir = new Storage(root, runtimeBaseDir).getProjectDir();
    sessionService = new SessionService(root, { runtimeBaseDir });
    mkdirSync(path.join(projectDir, 'chats'), { recursive: true });
    transcriptPath = sessionService.getSessionTranscriptPath(SESSION_ID);
    sidecarPath = sessionTitleSidecarPath(
      path.join(projectDir, 'chats'),
      SESSION_ID,
    );
    service = newService(
      makeConfig({ getSessionService: () => sessionService }),
    );
  });

  afterEach(async () => {
    try {
      await Promise.all(
        recorders.splice(0).map((recorder) => recorder.flush()),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】最初のプロンプトが前後の空白を除いて表示名になり、source='prompt' で保存される。
  it('persists the first prompt as the list label', () => {
    service.recordUserMessage([{ text: '  处理 CI 报错与复验  ' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '处理 CI 报错与复验',
      source: 'prompt',
    });
  });

  // 【補足】明示的な改名（manual）はプロンプト由来の表示名より優先され、サイドカーを置き換える。
  it('lets a rename replace the prompt label', async () => {
    service.recordUserMessage([{ text: '处理 CI 报错与复验' }]);
    await service.recordCustomTitle('CI 验证与复验', 'manual');

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  // 【補足】recordInitialTitle() は自動生成タイトル（source='auto'）を「一度だけ」設定する。
  // 2 回目は false。呼び出し元は packages/cli/src/acp-integration/acpAgent.ts。
  it('initializes the title once after the first prompt is recorded', async () => {
    service.recordUserMessage([{ text: 'Fix login!' }]);
    await service.flush();

    await expect(service.recordInitialTitle('Fix login')).resolves.toBe(true);
    await expect(service.recordInitialTitle('Retry title')).resolves.toBe(
      false,
    );

    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'Fix login',
      source: 'auto',
    });
  });

  // 【補足】手動改名の書き込みが進行中なら、自動タイトルは設定しない（ユーザーの意思を優先）。
  it('skips an initial title while a manual rename is pending', async () => {
    const rename = service.recordCustomTitle('My title');
    const initial = service.recordInitialTitle('First prompt');

    await expect(rename).resolves.toBe(true);
    await expect(initial).resolves.toBe(false);
    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'My title',
      source: 'manual',
    });
  });

  // 【補足】逆に自動タイトルの書き込み中に手動改名が来た場合、最終結果は手動タイトル。
  // コールバック（UI 通知）も手動タイトルの 1 回だけで、自動タイトルは通知されない。
  it('keeps the manual title when its write follows an in-flight initial title', async () => {
    const recordedTitles: string[] = [];
    service.setTitleRecordedCallback((title) => recordedTitles.push(title));
    const initial = service.recordInitialTitle('First prompt');
    const rename = service.recordCustomTitle('My title');

    await expect(initial).resolves.toBe(true);
    await expect(rename).resolves.toBe(true);
    expect(recordedTitles).toEqual(['My title']);
    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'My title',
      source: 'manual',
    });
  });

  // 【補足】別のレコーダーがディスクに手動タイトルを書いていれば、このレコーダーのメモリ上に
  // タイトルが無くても自動タイトルは設定しない（ディスク上の状態も確認している）。
  it('skips an initial title when a manual title exists on disk', async () => {
    await expect(newService().recordCustomTitle('My title')).resolves.toBe(
      true,
    );
    expect(service.getCurrentCustomTitle()).toBeUndefined();

    await expect(service.recordInitialTitle('First prompt')).resolves.toBe(
      false,
    );
    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'My title',
      source: 'manual',
    });
  });

  // 【補足】明示タイトルがある状態で後からプロンプトが来ても、表示名は変わらない。
  it('does not let a later prompt overwrite an explicit title', async () => {
    await service.recordCustomTitle('CI 验证与复验', 'manual');
    service.recordUserMessage([{ text: '继续看 CI' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  // 【補足】wire text は実際に LLM へ送る本文、displayText は UI に見せる文言。
  // 一覧の表示名には displayText を使う。
  it('prefers the prompt display text over the wire text', () => {
    service.recordUserMessage([{ text: 'wire-only text' }], undefined, {
      displayText: '列表展示文本',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '列表展示文本',
      source: 'prompt',
    });
  });

  // 【補足】画像だけのプロンプトからは表示名を作らない（サイドカー自体を作らない）。
  it('does not invent a label from a text-less first prompt', () => {
    service.recordUserMessage([
      { inlineData: { mimeType: 'image/png', data: 'AA==' } },
    ]);

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
  });

  // 【補足】200 文字を超える表示名は 200 文字＋'...' に切り詰める。一覧を読む側と同じ規則にすることで、
  // サイドカー有無で表示が変わらないようにしている。
  it('truncates by code point with an ellipsis like the list reader', () => {
    service.recordUserMessage([{ text: 'a'.repeat(201) }]);

    expect(readSessionTitleSidecar(sidecarPath)?.displayName).toBe(
      `${'a'.repeat(200)}...`,
    );
  });

  // 【補足】再開時、既存トランスクリプトのユーザーメッセージからサイドカーを作り直す（seed）。
  it('seeds the prompt label when a session is resumed', () => {
    const prompt = '恢复后的首条 prompt';
    const resumed: ChatRecord = {
      uuid: 'resumed-user',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: prompt }] },
      systemPayload: { displayText: prompt },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });
  });

  // 【補足】再開時に custom_title レコードがあれば、その明示タイトルでサイドカーを作る。
  it('seeds an explicit title when a session is resumed', () => {
    const title: ChatRecord = {
      uuid: 'resumed-title',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:01.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: { customTitle: '恢复的自定义标题', titleSource: 'manual' },
    };
    resume([title]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '恢复的自定义标题',
      source: 'manual',
    });
  });

  // 【補足】プロンプト由来の表示名は最初の 1 件で固定され、2 件目で上書きされない。
  it('does not replace a persisted prompt label with a later prompt', () => {
    service.recordUserMessage([{ text: '首条 prompt' }]);
    service.recordUserMessage([{ text: '第二条 prompt' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '首条 prompt',
      source: 'prompt',
    });
  });

  // 【補足】最初が画像のみで表示名が無い場合に限り、次のテキストプロンプトが表示名になる。
  it('lets a later text prompt label a session whose first prompt was image-only', () => {
    service.recordUserMessage([
      { inlineData: { mimeType: 'image/png', data: 'AA==' } },
    ]);
    service.recordUserMessage([{ text: '第二轮的文本 prompt' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '第二轮的文本 prompt',
      source: 'prompt',
    });
  });

  // 【補足】長いセッション（25 件）を再開しても、表示名は「メモリに保持している直近の範囲
  // （スライディングウィンドウ）の先頭」ではなく、セッション全体の最初のプロンプトであること。
  // 【推測】再開データは直近の一部だけを保持する場合があるため、その先頭を誤って採用しないかを確認している。
  it('seeds the first prompt of a long resumed session, not the sliding window head', () => {
    const messages: ChatRecord[] = Array.from({ length: 25 }, (_, index) => ({
      uuid: `resumed-${index}`,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: `prompt ${index + 1}` }] },
      systemPayload: { displayText: `prompt ${index + 1}` },
    }));
    resume(messages);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'prompt 1',
      source: 'prompt',
    });
  });

  // 【補足】旧形式のレコード等で displayText が無い場合は、message.parts のテキストを使う。
  it('seeds a resume prompt from its message text when no display text exists', () => {
    const prompt = '只有 message parts 的 prompt';
    const resumed: ChatRecord = {
      uuid: 'resumed-plain',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: prompt }] },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });
  });

  // 【補足】絵文字のような BMP 外（astral）の文字は UTF-16 では 2 コード単位（サロゲートペア）になる。
  // 切り詰めをコード単位で行うとペアが分断され、壊れた文字（\uFFFD）になる。
  // Array.from() はコードポイント単位に分割するので、200＋'...'(3)=203 個であることで正しく切れたと分かる。
  // `stored!` の `!` は非 null アサーション（null でないとコンパイラに伝える）。
  it('keeps an astral prompt intact through truncation and validation', () => {
    service.recordUserMessage([{ text: '😀'.repeat(300) }]);

    const stored = readSessionTitleSidecar(sidecarPath);
    expect(Array.from(stored!.displayName)).toHaveLength(203);
    expect(stored!.displayName.endsWith('...')).toBe(true);
    expect(stored!.displayName.includes('\uFFFD')).toBe(false);
  });

  // 【補足】displayText が明示的に空文字の場合は「そのターンは表示名なし」とみなし、
  // 次のテキストプロンプトで表示名が付く。
  it('treats an explicitly empty projection as no label for that turn', () => {
    service.recordUserMessage([{ text: 'wire-only text' }], undefined, {
      displayText: '',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();

    service.recordUserMessage([{ text: '后续的文本 prompt' }], undefined, {
      displayText: '后续的文本 prompt',
      hookContext: '',
    });
    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '后续的文本 prompt',
      source: 'prompt',
    });
  });

  // 【補足】Mod（拡張機能）経由のプロンプトでも、記録時と再開時の seed で同じ表示名になることを確認する。
  // 前半で記録時の値を確認し、サイドカーを消してから後半で再開時に再生成された値を比べる。
  it('writes the same label a resume seed derives for a Mod prompt', () => {
    const prompt = '检查这段代码';
    service.recordUserMessage([{ text: 'wire text' }], undefined, {
      displayText: prompt,
      hookContext: '',
      mod: 'lint',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });

    rmSync(sidecarPath, { force: true });
    const resumed: ChatRecord = {
      uuid: 'resumed-mod',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      provenance: 'mod_prompt',
      message: { role: 'user', parts: [{ text: 'wire text' }] },
      systemPayload: { displayText: prompt, hookContext: '', mod: 'lint' },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });
  });

  // 【補足】サイドカーにすでに手動名があれば、トランスクリプトにタイトルレコードが無い再開でも
  // プロンプト由来の名前で上書きしない（headless＝UI なし実行での再開を想定）。
  it('keeps an explicit sidecar name across a headless resume', () => {
    writeSessionTitleSidecar(sidecarPath, '手动名字', 'manual');
    const resumed: ChatRecord = {
      uuid: 'resumed-prompt-only',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: '首条 prompt' }] },
      systemPayload: { displayText: '首条 prompt', hookContext: '' },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '手动名字',
      source: 'manual',
    });
  });

  // 【補足】restoreState（投影済みの復元状態）に customTitle がある場合も、サイドカーへ明示タイトルを書く。
  it('seeds an explicit title when the projected restore runs', () => {
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        uuid: 'tail',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: '投影标题', titleSource: 'manual' },
      }) + '\n',
    );
    newService(makeConfig(), {
      lastCompletedUuid: 'tail',
      turnParentUuids: [null],
      customTitle: '投影标题',
      titleSource: 'manual',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '投影标题',
      source: 'manual',
    });
  });

  // 【補足】トランスクリプトファイルが存在しない（アクティブでない）場合は、投影状態のタイトルがあっても書かない。
  it('does not seed a projected title without an active transcript', () => {
    newService(makeConfig(), {
      lastCompletedUuid: 'tail',
      turnParentUuids: [null],
      customTitle: 'No active transcript',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
  });

  // 【補足】再開後の最初のプロンプトは「セッション最初のプロンプト」ではないので、表示名にしない。
  it('does not label a resumed session from its first post-resume prompt', () => {
    const recorder = newService(makeConfig(), {
      lastCompletedUuid: 'tail',
      turnParentUuids: [null],
    });

    recorder.recordUserMessage([{ text: '继续看 CI' }], undefined, {
      displayText: '继续看 CI',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
  });

  // 【補足】ただし再開元の最初のプロンプトが画像のみで表示名が無ければ、再開後のテキストを表示名に採用する。
  it('lets a later prompt label a resumed session whose first prompt had no text', () => {
    const imageOnly: ChatRecord = {
      uuid: 'resumed-image',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }],
      },
    };
    const resumed = resume([imageOnly]);
    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();

    resumed.recordUserMessage([{ text: '恢复后的文本 prompt' }], undefined, {
      displayText: '恢复后的文本 prompt',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '恢复后的文本 prompt',
      source: 'prompt',
    });
  });
});
