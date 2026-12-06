/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/core';
import {
  createBestEffortNonInteractiveCommandService,
  createNonInteractiveCommandService,
} from './nonInteractiveCliCommands.js';
import {
  buildSdkCommandSnapshot,
  buildSdkSkillSnapshot,
  SdkCommandCatalogPublisher,
} from './sdkCommandCatalog.js';

// 【補足】このファイルの役割: sdkCommandCatalog.ts の単体テスト。SDK クライアントへ通知する
// スラッシュコマンド / スキル一覧（スナップショット）の作り方と、その変更配信クラス
// SdkCommandCatalogPublisher の直列化・重複抑止・破棄後の挙動を確認する。
// 一覧が誤ると、SDK 側の補完候補に隠しコマンドや使えないスキルが出たり、同じ一覧が何度も送られたりする。

// 【補足】@qwen-code/core はこのファイルで使う 2 つ（isAbortError, runLogger）だけのモックで置き換える。
// core 全体の評価を避けてテストを軽くし、警告ログの出力も抑える。

vi.mock('@qwen-code/core', () => ({
  isAbortError: () => false,
  runLogger: { warn: vi.fn() },
}));

// 【補足】CommandService の生成関数をモックし、テストごとに返すコマンド一覧を指定できるようにする。
vi.mock('./nonInteractiveCliCommands.js', () => ({
  createBestEffortNonInteractiveCommandService: vi.fn(),
  createNonInteractiveCommandService: vi.fn(),
}));

describe('buildSdkCommandSnapshot', () => {
  // 【補足】hidden: true のコマンドは除外され、残りは name / description / argumentHint の 3 項目だけに
  // 射影（projection）されることを確認する。`as never` はモックの戻り値の型チェックを黙らせるためのキャスト。
  it('projects visible commands and filters hidden commands', async () => {
    vi.mocked(createNonInteractiveCommandService).mockResolvedValue({
      getCommands: () => [
        { name: 'help', description: 'Show help', argumentHint: '' },
        {
          name: 'secret',
          description: 'Hidden command',
          argumentHint: '',
          hidden: true,
        },
      ],
    } as never);

    await expect(
      buildSdkCommandSnapshot({} as Config),
    ).resolves.toEqual([
      { name: 'help', description: 'Show help', argumentHint: '' },
    ]);
  });
});

describe('buildSdkSkillSnapshot', () => {
  // 【補足】4 種のスキルのうち、通常のスキル 'review' だけが残ることを確認する。除外理由はそれぞれ
  //   plugin-command: プラグインのコマンド型（kind で除外）
  //   hidden-by-setting: 表示設定（getSkillVisibilityOverride）が 'off'
  //   hidden-by-allowlist: メインセッションでの使用が許可されていない（isSkillAllowedForMainSession が false）
  it('projects only displayable skills allowed for the main session', () => {
    const config = {
      isSkillsSupportEnabled: () => true,
      getSkillManager: () => ({
        isAdminEnabled: () => true,
        getDisplayableSkills: () => [
          {
            name: 'review',
            description: 'Review code',
            argumentHint: '[path]',
            kind: 'skill',
          },
          {
            name: 'plugin-command',
            description: 'Plugin command',
            kind: 'plugin-command',
          },
          {
            name: 'hidden-by-setting',
            description: 'Hidden skill',
            kind: 'skill',
          },
          {
            name: 'hidden-by-allowlist',
            description: 'Skill outside the session allowlist',
            kind: 'skill',
          },
        ],
        getSkillVisibilityOverride: (name: string) =>
          name === 'hidden-by-setting' ? 'off' : undefined,
        isSkillAllowedForMainSession: (name: string) =>
          name !== 'hidden-by-allowlist',
      }),
    } as unknown as Config;

    expect(buildSdkSkillSnapshot(config)).toEqual([
      { name: 'review', description: 'Review code', argumentHint: '[path]' },
    ]);
  });
});

describe('SdkCommandCatalogPublisher', () => {
  // 【補足】競合状態（race）の対策: start() に渡した初期一覧（help）と、直後に load() で得た最新一覧（review）が
  // 違えば、start() 内の 1 回目の照合で publish されることを確認する。初期化中に一覧が変わっても取りこぼさない。
  // drain() は内部の Promise 連鎖が終わるまで待つためのテスト用フック。
  it('reconciles a command change that races with initialization', async () => {
    const publish = vi.fn();
    const changed = [
      { name: 'review', description: 'Review code', argumentHint: '' },
    ];
    const publisher = new SdkCommandCatalogPublisher(
      vi.fn().mockResolvedValue(changed),
      publish,
    );

    publisher.start([
      { name: 'help', description: 'Show help', argumentHint: '' },
    ]);
    await publisher.drain();

    expect(publish).toHaveBeenCalledWith(changed);
  });

  // 【補足】start() の照合 + notify() 2 回 = 合計 3 回の再取得が直列に実行されるが、内容が同じなので
  // publish は最初の 1 回だけになることを確認する（指紋 fingerprint の比較で重複送信を抑止）。
  it('serializes refreshes and suppresses identical command snapshots', async () => {
    const publish = vi.fn();
    const changed = [
      { name: 'review', description: 'Review code', argumentHint: '' },
    ];
    const load = vi.fn().mockResolvedValue(changed);
    const publisher = new SdkCommandCatalogPublisher(load, publish);

    publisher.start([
      { name: 'help', description: 'Show help', argumentHint: '' },
    ]);
    publisher.notify();
    publisher.notify();
    await publisher.drain();

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(changed);
  });

  // 【補足】load() の途中で dispose() された場合、その後に load が完了しても publish しないことを確認する。
  // resolveLoad で load の完了タイミングを手動制御し、`await Promise.resolve()` で 1 マイクロタスク進めて
  // load() が呼ばれた状態にしてから dispose() する。破棄済みセッションへ送信するとエラーや混線の原因になる。
  // `let resolveLoad!:` の `!` は「代入前に使わない」ことをコンパイラに伝える確定代入アサーション。
  it('does not publish a snapshot that finishes loading after disposal', async () => {
    const publish = vi.fn();
    let resolveLoad!: (
      commands: { name: string; description: string; argumentHint: string }[],
    ) => void;
    const load = vi.fn(
      () =>
        new Promise<
          { name: string; description: string; argumentHint: string }[]
        >((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const publisher = new SdkCommandCatalogPublisher(load, publish);

    publisher.start([
      { name: 'help', description: 'Show help', argumentHint: '' },
    ]);
    await Promise.resolve();
    publisher.dispose();
    resolveLoad([
      { name: 'review', description: 'Review code', argumentHint: '' },
    ]);
    await publisher.drain();

    expect(publish).not.toHaveBeenCalled();
  });
});

// 【補足】import したが使っていない値を参照するだけの文。未使用 import の警告（noUnusedLocals）を避けるため【推測】。
void createBestEffortNonInteractiveCommandService;
