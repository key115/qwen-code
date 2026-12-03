/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: `qwen-live init` の対話型セットアップウィザード（init.ts の runInit()）のテスト。
// runInit() は prompts ライブラリで質問を順に表示し（UI 言語 → 既定バックエンド → API キー → Realtime API 名 →
// Memory 有効化 → Memory 用モデル → 作業ディレクトリ）、回答から config.json を組み立てて保存する。
// テストでは prompts と node:fs をモックし、実際の端末入力やファイル書き込みを行わずに
// 「どの質問が出るか」「保存される JSON の中身」「キャンセル時に書き込まないこと」を検証する。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoisting）られるため、普通の const をファクトリ内で参照すると
// 未初期化エラーになる。各テストで振る舞いを差し替えられるよう、モック関数をここにまとめる。
const mocks = vi.hoisted(() => ({
  prompt: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));

// 【補足】prompts（端末で質問するライブラリ）を差し替え、回答をテストから返せるようにする。
// node:fs は書き込み系と存在確認・読み込みだけをモックし、他は本物を使う（部分モック）。
// これで実ディスクの config.json に触れず、writeFileSync に渡された JSON を検査できる。
vi.mock('prompts', () => ({ default: mocks.prompt }));
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    existsSync: mocks.existsSync,
    readFileSync: mocks.readFileSync,
    mkdirSync: mocks.mkdirSync,
    writeFileSync: mocks.writeFileSync,
    renameSync: mocks.renameSync,
  };
});
// 【補足】インストール済みコーディングエージェントの検出結果を固定する（Qwen Code が 1 つだけ見つかる想定）。
// 実環境の PATH に依存せずテストが安定する。
vi.mock('./agent-detector.js', () => ({
  detectAgents: () => [
    {
      label: 'Qwen Code',
      name: 'qwen',
      command: '/usr/local/bin/qwen',
      args: ['--acp'],
      version: '1.0.0',
    },
  ],
}));
// 【補足】Live ホスト（Electron アプリ）のインストール確認を「インストール済み」に固定し、
// ダウンロード等の副作用を起こさないようにする。
vi.mock('./host/live-host-installer.js', () => ({
  LiveHostInstaller: class {
    refresh(): Promise<{ state: 'installed'; version: string }> {
      return Promise.resolve({ state: 'installed', version: '0.0.6' });
    }
  },
}));

import { runInit } from './init.js';
import { liveText } from './i18n/messages.js';

const originalApiKey = process.env['DASHSCOPE_API_KEY'];

// 【補足】各テスト前にモックを初期化し、「config.json は存在しない」状態と
// 環境変数 DASHSCOPE_API_KEY='sk-test' を用意する（ウィザードは環境変数のキーを使うか尋ねる）。
// console.log は出力を抑えつつ、呼び出し内容を検査できるよう spy にする。
// afterEach で spy を戻し、環境変数も元の値に復元する（他のテストへの影響を防ぐ）。
beforeEach(() => {
  mocks.prompt.mockReset();
  mocks.mkdirSync.mockReset();
  mocks.writeFileSync.mockReset();
  mocks.renameSync.mockReset();
  mocks.existsSync.mockReset().mockReturnValue(false);
  mocks.readFileSync.mockReset();
  process.env['DASHSCOPE_API_KEY'] = 'sk-test';
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalApiKey === undefined) delete process.env['DASHSCOPE_API_KEY'];
  else process.env['DASHSCOPE_API_KEY'] = originalApiKey;
});

describe('runInit', () => {
  // 【補足】Memory を有効にしたときだけ「Memory 統合（consolidation）用モデル」を尋ねることを確認する。
  // it.each で enabled=false / true の 2 通りを実行する（%s に値が入る）。
  // 質問文（message）ごとに回答を返す switch で、想定外の質問が出たら例外にして検出する。
  // 検証内容:
  // - Memory 有効化の質問の初期値は true
  // - 有効時のみモデル質問が出て初期値は 'qwen3.7-plus'、無効時は質問自体が出ない
  // - 保存 JSON の memory.updater.model は、有効時は回答値、無効時は既定値 'qwen3.7-plus'
  // - observer には model を書かない（memory/config.ts の initialMemoryConfig() が意図的に除いており、
  //   未指定なら resolveMemoryConfig() が updater.model を引き継ぐため）
  it.each([false, true])(
    'asks for a consolidation model only when Memory is enabled (%s)',
    async (enabled) => {
      mocks.prompt.mockImplementation(
        async (question: { message?: string }) => {
          switch (question.message) {
            case liveText('en', 'language.choose'):
              return { value: true };
            case 'Which agent should be the default backend?':
              return { value: 'qwen' };
            case 'Use DASHSCOPE_API_KEY from the environment?':
              return { value: true };
            case 'DashScope Realtime API name:':
              return { value: 'qwen3.5-omni-plus-realtime' };
            case 'Enable Memory for cross-call recall?':
              return { value: enabled };
            case 'DashScope Memory consolidation model:':
              return { value: 'custom-memory-model' };
            case 'Default working directory for coding sessions:':
              return { value: '/tmp/memory-init' };
            default:
              throw new Error(`Unexpected prompt: ${question.message}`);
          }
        },
      );
      await runInit();
      const questions = mocks.prompt.mock.calls.map(
        ([question]) => question as Record<string, unknown>,
      );
      expect(
        questions.find(
          (question) =>
            question['message'] === 'Enable Memory for cross-call recall?',
        ),
      ).toMatchObject({ initial: true });
      const modelQuestion = questions.find(
        (question) =>
          question['message'] === 'DashScope Memory consolidation model:',
      );
      if (enabled)
        expect(modelQuestion).toMatchObject({ initial: 'qwen3.7-plus' });
      else expect(modelQuestion).toBeUndefined();
      const saved = JSON.parse(String(mocks.writeFileSync.mock.calls[0]?.[1]));
      expect(saved.memory.enabled).toBe(enabled);
      expect(saved.memory.updater.model).toBe(
        enabled ? 'custom-memory-model' : 'qwen3.7-plus',
      );
      expect(saved.memory.observer).not.toHaveProperty('model');
    },
  );

  // 【補足】Realtime API 名の質問が自由入力（type: 'text'）で初期値付きであること、
  // そして映像入力（visualInput）や能動応答（proactive）の設定は質問せず既定値で書き出すことを確認する。
  // toMatchObject は「期待値に書いたプロパティが含まれていれば OK」という部分一致の比較
  // （余分なプロパティがあっても失敗しない）。ここで config.json の既定構造を固定している。
  it('writes the selected API name without prompting for visual settings', async () => {
    mocks.prompt.mockImplementation(
      async (question: { message?: string }): Promise<{ value: unknown }> => {
        switch (question.message) {
          case liveText('en', 'language.choose'):
            return { value: true };
          case 'Which agent should be the default backend?':
            return { value: 'qwen' };
          case 'Use DASHSCOPE_API_KEY from the environment?':
            return { value: true };
          case 'DashScope Realtime API name:':
            return { value: 'qwen3.5-omni-plus-realtime' };
          case 'Enable Memory for cross-call recall?':
            return { value: true };
          case 'DashScope Memory consolidation model:':
            return { value: 'qwen3.7-plus' };
          case 'Default working directory for coding sessions:':
            return { value: '/tmp/qwen-live-project' };
          default:
            throw new Error(`Unexpected prompt: ${question.message}`);
        }
      },
    );

    await runInit();

    const modelQuestion = mocks.prompt.mock.calls
      .map(([question]) => question as Record<string, unknown>)
      .find(
        (question) => question['message'] === 'DashScope Realtime API name:',
      );
    expect(modelQuestion).toMatchObject({
      type: 'text',
      initial: 'qwen3.5-omni-plus-realtime',
    });

    const serialized = mocks.writeFileSync.mock.calls[0]?.[1];
    expect(typeof serialized).toBe('string');
    expect(JSON.parse(String(serialized))).toMatchObject({
      language: 'en',
      realtimeApiKey: 'sk-test',
      realtimeModel: 'qwen3.5-omni-plus-realtime',
      memory: {
        enabled: true,
        updater: { model: 'qwen3.7-plus' },
        observer: { enabled: false },
      },
      visualInput: {
        source: 'screen',
        mode: 'on-demand',
        fps: 1,
        cameraResolution: { width: 1280, height: 720 },
        cameraSnapshotResolution: 'native',
        liveResolution: { width: 1280, height: 720 },
        snapshotResolution: 'native',
      },
      proactive: {
        enabled: true,
        monitor: { sessionRecycleEvals: 60 },
        scheduler: {
          evalIntervalSec: 2,
          maxFailuresPerTask: 3,
          repeat: {
            cooldownSec: 3,
            maxWaitTtsSec: 30,
            clearBufferOnResume: true,
          },
        },
        vision: {
          fps: 1,
          windowSizeSec: 10,
          minEvalDurationSec: 0,
        },
        audio: { windowSizeSec: 60, minEvalDurationSec: 0 },
      },
      defaultCwd: '/tmp/qwen-live-project',
    });
  });

  // 【補足】最初に UI 言語を選ばせ、以降のすべての質問文・はい/いいえボタン・選択ヒント・最後の案内が
  // 選んだ言語で表示されることを確認する。
  // - 言語選択は toggle 型で、value=true が English（active）、false が 简体中文（inactive）
  // - 言語選択より前に console.log が呼ばれていない（言語確定前に何か表示してしまわない）
  // - 保存される language が選んだ値になる
  it.each(['en', 'zh-CN'] as const)(
    'localizes every fixed wizard prompt and saves %s after choosing language first',
    async (language) => {
      mocks.prompt.mockImplementation(
        async (question: { type: string; message: string }) => {
          if (question.message === liveText('en', 'language.choose')) {
            expect(console.log).not.toHaveBeenCalled();
            return { value: language === 'en' };
          }
          const choices = new Map<string, string | boolean>([
            [liveText(language, 'init.defaultAgent'), 'qwen'],
            [
              liveText(language, 'init.useEnv', { name: 'DASHSCOPE_API_KEY' }),
              true,
            ],
            [liveText(language, 'init.apiName'), 'fixture-realtime'],
            [liveText(language, 'init.memoryEnabled'), true],
            [liveText(language, 'init.memoryModel'), 'fixture-memory'],
            [liveText(language, 'init.cwd'), '/tmp/live-language'],
          ]);
          expect(choices.has(question.message)).toBe(true);
          return { value: choices.get(question.message) };
        },
      );
      await runInit();
      expect(mocks.prompt.mock.calls[0]?.[0]).toMatchObject({
        type: 'toggle',
        inactive: '简体中文',
        active: 'English',
        initial: false,
      });
      const questions = mocks.prompt.mock.calls.map(
        ([question]) => question as Record<string, unknown>,
      );
      for (const question of questions.filter(
        (entry) => entry['type'] === 'confirm',
      )) {
        expect(question['yes']).toBe(liveText(language, 'init.yes'));
        expect(question['no']).toBe(liveText(language, 'init.no'));
      }
      expect(
        questions.find((entry) => entry['type'] === 'select')?.['hint'],
      ).toBe(liveText(language, 'init.selectHint'));
      expect(
        JSON.parse(String(mocks.writeFileSync.mock.calls[0]?.[1])).language,
      ).toBe(language);
      expect(console.log).toHaveBeenCalledWith(
        `\n  ${liveText(language, 'init.run')}\n`,
      );
    },
  );

  // 【補足】既存の config.json がある場合:
  // 1. 保存済みの language（'en'）が言語選択の初期値（initial: true = English）になる
  // 2. ここで false（中国語）を選ぶと、次の「上書きしますか？」が中国語で出る
  // 3. 上書きを断れば writeFileSync も renameSync も呼ばれない（既存設定や API キーを壊さない）
  it('uses the saved language for the initial choice and leaves existing config intact when overwrite is declined', async () => {
    mocks.existsSync.mockReturnValue(true);
    mocks.readFileSync.mockReturnValue(
      '{"language":"en","realtimeApiKey":"private"}',
    );
    mocks.prompt
      .mockResolvedValueOnce({ value: false })
      .mockResolvedValueOnce({ value: false });
    await runInit();
    expect(mocks.prompt.mock.calls[0]?.[0]).toMatchObject({
      type: 'toggle',
      initial: true,
    });
    expect(mocks.prompt.mock.calls[1]?.[0]).toMatchObject({
      message: liveText('zh-CN', 'init.overwrite'),
    });
    expect(mocks.writeFileSync).not.toHaveBeenCalled();
    expect(mocks.renameSync).not.toHaveBeenCalled();
  });

  // 【補足】prompts は Ctrl+C などで中断されると回答オブジェクトが空（{}）になる。
  // 0〜6 番目のどの質問で中断しても config.json を書かないこと、そして中断した時点で
  // 以降の質問を出さずに終了すること（呼ばれた回数 = cancelAt + 1）を確認する。
  it.each([0, 1, 2, 3, 4, 5, 6])(
    'does not write config if prompt %s is cancelled',
    async (cancelAt) => {
      const answers = [
        true,
        'qwen',
        true,
        'fixture-model',
        true,
        'fixture-memory',
        '/tmp/live-language',
      ];
      let index = 0;
      mocks.prompt.mockImplementation(async () => {
        const current = index++;
        return current === cancelAt ? {} : { value: answers[current] };
      });
      await runInit();
      expect(mocks.writeFileSync).not.toHaveBeenCalled();
      expect(index).toBe(cancelAt + 1);
    },
  );
});
