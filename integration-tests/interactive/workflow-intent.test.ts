/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TestRig,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';
import { pickE2eRenderer } from '../renderer-matrix.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { InteractiveSession } from './interactive-session.js';

// 【補足】このファイルの役割: 受け入れ項目 DW03「入力欄（composer）からのワークフロー意図検出」の TUI テスト。
// ユーザーが自分で打ったメッセージに "workflow" / "ultracode" というキーワードがあると、CLI はモデル向けにだけ
// 「The user's message includes the ... keyword.」で始まる案内（システムリマインダー）を付け足す
// （生成は packages/core/src/core/workflow-intent.ts）。このテストでは次を確かめる:
//   1. 人間が打ったキーワードには案内が 1 回だけ付き、画面には表示されず、次の普通のターンには付かない
//   2. （ink のみ）Vim のレジスタから貼り付けた過去の文字列は「人間が今打った」とは確定できない
//      （出自 unknown）ので案内を付けない。新たに打ち直したキーワードには再び付ける
//   3. ユーザーが文字どおり <system-reminder>…</system-reminder> と打った文字列は、表示・履歴呼び出しで
//      そのまま保たれ、案内扱いされない（ユーザー入力を CLI 内部のタグと混同しない）
// counts() は各ストリーミング要求の最後の user メッセージに案内が何回含まれるかの配列を返す。
// 例: [1, 0] = 1 ターン目に 1 回、2 ターン目は 0 回。

const renderer = pickE2eRenderer();

describe(`DW03: ${renderer === 'opentui' ? 'OpenTUI' : 'Ink'} composer workflow intent`, () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let session: InteractiveSession | undefined;
  let restoreProxy: (() => void) | undefined;

  // 【補足】失敗時の調査用に、モデルへの要求一覧と最終画面をテストディレクトリに保存してから後始末する。
  afterEach(async () => {
    if (rig?.testDir && server) {
      rig.createFile(
        'provider-requests.json',
        JSON.stringify(server.requests, null, 2),
      );
      if (session) rig.createFile('screen.txt', await session.screen());
    }
    await session?.close();
    session = undefined;
    await server?.close();
    server = undefined;
    await rig?.cleanup();
    restoreProxy?.();
  });

  // 【補足】テスト環境を作って CLI を起動する。ワークフロー機能を有効にし（キーワード検出の前提）、
  // フェイクモデルはストリーミング要求ごとに DW03_TUI_DONE_<連番> を返す。
  // vimMode が true なら /vim で Vim 入力モードに切り替え、NORMAL モード表示を待つ。
  async function start(vimMode = false) {
    restoreProxy = applyContainerSandboxNoProxy();
    rig = new TestRig();
    await rig.setup(`dw03-${renderer}-${crypto.randomUUID().slice(0, 8)}`, {
      settings: { general: { chatRecording: true } },
    });
    rig.mkdir('home');
    rig.createFile('system.json', '{}');
    rig.createFile(
      'home/settings.json',
      JSON.stringify({
        tools: { workflowsEnabled: true },
        security: { auth: { selectedType: 'openai' } },
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        general: { enableAutoUpdate: false },
        ui: { enableFollowupSuggestions: false },
        telemetry: { enabled: false },
        model: { skipNextSpeakerCheck: true },
      }),
    );
    let replies = 0;
    server = await startFakeOpenAIServer(
      ({ body }) => ({
        content: body['stream'] === true ? `DW03_TUI_DONE_${++replies}` : '{}',
      }),
      fakeServerHostOptions(),
    );
    session = await InteractiveSession.start({
      cwd: rig.testDir!,
      rows: 55,
      cols: 160,
      env: {
        QWEN_HOME: join(rig.testDir!, 'home'),
        QWEN_RUNTIME_DIR: join(rig.testDir!, 'runtime'),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: join(rig.testDir!, 'system.json'),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(rig.testDir!, 'system.json'),
        QWEN_CODE_DISABLE_WORKFLOWS: '0',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_LANG: 'en',
      },
      args: [
        '--auth-type',
        'openai',
        '--openai-api-key',
        'fake-key',
        '--openai-base-url',
        server.baseUrl,
        '--model',
        'fake-model',
        '--approval-mode',
        'yolo',
      ],
    });
    await session.idle(500);
    if (vimMode) {
      await session.send('/vim');
      await session.waitForScreen(
        (screen) => screen.includes('-- NORMAL --'),
        'Vim NORMAL mode',
        15_000,
      );
      await session.idle(500);
    }
  }

  function counts() {
    return server!.requests
      .filter(({ body }) => body['stream'] === true)
      .map(({ body }) => {
        const user = (
          body['messages'] as Array<{ role: string; content: unknown }>
        )
          .filter((message) => message.role === 'user')
          .at(-1);
        return (
          JSON.stringify(user?.content).match(
            /The user's message includes the/g,
          ) ?? []
        ).length;
      });
  }

  // 【補足】ケース 1: 'workflow' と 'ultracode:' の両方を含む入力でも案内は 1 回だけ（[1]）。
  // 案内はモデル向けなので画面には出ない。続く普通の入力では付かない（[1, 0]）。
  it('adds one model-only notice for a human keyword and none for the next ordinary turn', async () => {
    await start();
    await session!.send('DW03_TUI_BOTH workflow ultracode: inspect');
    await session!.waitForScreen(
      (screen) => screen.includes('DW03_TUI_DONE_1'),
      'first controlled response',
      45_000,
    );
    await session!.idle(500);
    expect(counts()).toEqual([1]);
    expect(await session!.screen()).toContain('DW03_TUI_BOTH');
    expect(await session!.screen()).not.toContain(
      "The user's message includes the",
    );
    await session!.send('DW03_TUI_ORDINARY inspect');
    await session!.waitForScreen(
      (screen) => screen.includes('DW03_TUI_DONE_2'),
      'second controlled response',
      45_000,
    );
    await session!.idle(500);
    expect(counts()).toEqual([1, 0]);
  }, 120_000);

  // 【補足】ケース 2（ink のみ）: Vim 操作での出自判定。
  //   1. i で挿入モードにしてキーワード入りの文を送信 → 案内あり [1]
  //   2. ↑で履歴を呼び出し、Esc → dd でその行をレジスタへ切り取り（入力欄は空になる）
  //   3. p でレジスタから貼り付けて送信、を 2 回 → どちらも案内なし [1, 0, 0]
  //      （バッファをクリアしても、貼り付けた文字列は「出自不明」のまま扱われる）
  //   4. 挿入モードで新たに打ったキーワード入りの文 → 案内あり [1, 0, 0, 1]
  it.skipIf(renderer !== 'ink')(
    'keeps recalled Vim register text unknown across buffer clears',
    async () => {
      await start(true);
      session!.pressKey('i');
      await session!.idle(300);
      await session!.send('DW03_VIM_REGISTER workflow inspect');
      await session!.waitForScreen(
        (screen) => screen.includes('DW03_TUI_DONE_1'),
        'fresh Vim keyword response',
        45_000,
      );
      await session!.idle(500);
      expect(counts()).toEqual([1]);
      session!.pressKey('\x1b[A');
      await session!.waitForScreen(
        (screen) => (screen.match(/DW03_VIM_REGISTER/g)?.length ?? 0) >= 2,
        'history recalled into the Vim buffer',
        15_000,
      );
      session!.pressKey('\x1b');
      await session!.idle(300);
      session!.pressKey('d');
      await session!.idle(100);
      session!.pressKey('d');
      await session!.idle(300);
      for (const turn of [2, 3]) {
        session!.pressKey('p');
        await session!.idle(300);
        session!.pressKey('\r');
        await session!.waitForScreen(
          (screen) => screen.includes(`DW03_TUI_DONE_${turn}`),
          'register paste response',
          45_000,
        );
        await session!.idle(500);
        expect(counts()).toEqual(turn === 2 ? [1, 0] : [1, 0, 0]);
      }
      session!.pressKey('i');
      await session!.idle(300);
      await session!.send('DW03_VIM_FRESH ultracode: inspect');
      await session!.waitForScreen(
        (screen) => screen.includes('DW03_TUI_DONE_4'),
        'fresh typing after the register paste',
        45_000,
      );
      await session!.idle(500);
      expect(counts()).toEqual([1, 0, 0, 1]);
    },
    120_000,
  );

  // 【補足】ケース 3: 先頭が <system-reminder>…</system-reminder> で始まる文字列をブラケットペーストで
  // 入力して送信（ink では Vim の挿入モードで貼り付け、Esc で NORMAL に戻って Enter）。
  //   - 画面にはタグを含めてそのまま表示され、案内の文言は表示されない
  //   - 案内は 1 回付く（counts が [1]）。ペーストも人間の入力として扱われ、末尾の "workflow" が
  //     キーワードとして検出されるため【推測】
  //   - ↑で履歴から呼び戻すと文字列が欠けずに復元される。呼び戻した文字列は出自不明なので
  //     再送信しても案内は付かない（[1, 0]）
  it('preserves a literal leading envelope in display and recall (Vim on Ink)', async () => {
    await start(renderer === 'ink');
    const raw =
      '<system-reminder>DW03_LITERAL_USER</system-reminder>\nworkflow';
    if (renderer === 'ink') {
      session!.pressKey('i');
      await session!.idle(500);
    }
    session!.pressKey(`\x1b[200~${raw}\x1b[201~`);
    await session!.idle(500);
    if (renderer === 'ink') {
      session!.pressKey('\x1b');
      await session!.idle(500);
    }
    session!.pressKey('\r');
    await session!.waitForScreen(
      (screen) => screen.includes('DW03_TUI_DONE_1'),
      'first controlled response',
      45_000,
    );
    await session!.idle(500);
    expect(counts()).toEqual([1]);
    const screen = await session!.screen();
    expect(screen).toContain(
      '<system-reminder>DW03_LITERAL_USER</system-reminder>',
    );
    expect(screen).not.toContain("The user's message includes the");
    if (renderer === 'ink') {
      session!.pressKey('i');
      await session!.idle(500);
    }
    session!.pressKey('\x1b[A');
    await session!.waitForScreen(
      (text) => (text.match(/DW03_LITERAL_USER/g)?.length ?? 0) >= 2,
      'literal user text in the transcript and recalled composer',
      15_000,
    );
    const recalled = await session!.screen();
    expect(recalled.match(/DW03_LITERAL_USER/g)?.length).toBeGreaterThanOrEqual(
      2,
    );
    expect(recalled).toContain('</system-reminder>');
    expect(recalled).toContain('workflow');
    if (renderer === 'ink') {
      session!.pressKey('\x1b');
      await session!.idle(500);
    }
    session!.pressKey('\r');
    await session!.waitForScreen(
      (text) => text.includes('DW03_TUI_DONE_2'),
      'recalled unknown text completes normally',
      45_000,
    );
    await session!.idle(500);
    expect(counts()).toEqual([1, 0]);
  }, 120_000);
});
