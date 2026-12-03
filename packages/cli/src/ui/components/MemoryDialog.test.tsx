/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
} from '@qwen-code/qwen-code-core';
import { MemoryDialog } from './MemoryDialog.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useLaunchEditor } from '../hooks/useLaunchEditor.js';
import { useKeypress } from '../hooks/useKeypress.js';

// 【補足】このファイルの役割: `/memory` コマンドで開くメモリーダイアログ
// （MemoryDialog.tsx、DialogManager.tsx から表示される）のテスト。主な検証内容:
//   1. 管理メモリー（managed memory: エージェントが自動で書き溜めるメモリーフォルダ）が
//      使える場合は、ユーザー用・プロジェクト用のフォルダ一覧を出し、選択すると
//      OS のファイルマネージャー（open / explorer / xdg-open）で開く。
//   2. GUI の無い Linux（DISPLAY 等が空）ではフォルダを開けないので、
//      代わりにインデックスファイルをエディタで開く。
//   3. 管理メモリーが使えない場合は従来どおり QWEN.md をエディタで開く。
//   4. Auto-skill などのトグル行のフォーカス移動・切り替えと、設定への保存。
// 外部への副作用（子プロセス起動・ファイル操作）はすべてモックし、
// 「どのコマンドを・どの引数で呼んだか」で振る舞いを検証する。

// 【補足】以下の vi.mock で React Context フック（useConfig / useSettings）、
// エディタ起動フック、キー入力フックを差し替える。useKeypress をモックすると、
// コンポーネントが登録したキー入力ハンドラーを mock.calls から取り出して
// 直接呼べるので、実際のキーボード入力なしにキー操作をシミュレートできる。
vi.mock('../contexts/ConfigContext.js', () => ({
  useConfig: vi.fn(),
}));

vi.mock('../contexts/SettingsContext.js', () => ({
  useSettings: vi.fn(),
}));

vi.mock('../hooks/useLaunchEditor.js', () => ({
  useLaunchEditor: vi.fn(),
}));

vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

// 【補足】ファイル操作のモック。importOriginal で本物のモジュールを取得し、
// access / mkdir / readFile / writeFile だけを差し替える（他の関数は本物のまま）。
// readFile は「ファイルが無い」扱いで常に失敗させる。
// ESM では `import fs from ...`（default）と名前付き import の両方があり得るため、
// default 側にも同じモックを入れておく。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const fsMock = {
    access: vi.fn(),
    mkdir: vi.fn(),
    readFile: vi.fn(() => Promise.reject(new Error('not found'))),
    writeFile: vi.fn(),
  };
  return {
    ...actual,
    ...fsMock,
    default: { ...actual, ...fsMock },
  };
});

// 【補足】子プロセス起動（spawn）のモック。実際にファイルマネージャーを起動しないよう、
// EventEmitter（Node.js のイベント発行オブジェクト）で偽の子プロセスを作って返す。
// queueMicrotask で「spawn 成功」イベントを少し後に発火させ、実物と同じく
// 非同期に起動完了が通知される流れを再現している。unref はプロセス切り離しの呼び出し確認用。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const spawnMock = vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      unref: ReturnType<typeof vi.fn>;
    };
    child.unref = vi.fn();
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  return {
    ...actual,
    spawn: spawnMock,
    default: { ...actual, spawn: spawnMock },
  };
});

const mockedUseConfig = vi.mocked(useConfig);
const mockedUseSettings = vi.mocked(useSettings);
const mockedUseLaunchEditor = vi.mocked(useLaunchEditor);
const mockedUseKeypress = vi.mocked(useKeypress);
const mockedSpawn = vi.mocked(spawn);
const mockedFs = vi.mocked(fs);
const originalPlatform = process.platform;

// 【補足】`EventEmitter & {...}` は交差型（intersection type）で、
// 「EventEmitter でもあり unref も持つ」型を表す（Java のインターフェース多重実装に近い）。
type MockSpawnChild = EventEmitter & { unref: ReturnType<typeof vi.fn> };
// 【補足】OS ごとのフォルダを開くコマンド。表に無い OS（Linux 等）は xdg-open を使う
// （expectedFolderOpenCommand の `??` は左辺が undefined/null のときだけ右辺を使う演算子）。
const folderOpenCommandByPlatform: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'open',
  win32: 'explorer',
};

// 【補足】個別テスト用の偽子プロセスを作る。event に 'error' を渡すと
// 「起動失敗」（例: コマンドが見つからない ENOENT）を再現できる。
function createMockSpawnChild(
  event: 'spawn' | 'error' = 'spawn',
  error?: Error,
): MockSpawnChild {
  const child = new EventEmitter() as MockSpawnChild;
  child.unref = vi.fn();
  queueMicrotask(() => {
    child.emit(event, error);
  });
  return child;
}

// 【補足】process.platform を書き換えて OS を偽装する（afterEach で元に戻す）。
function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

function expectedFolderOpenCommand(platform = process.platform): string {
  return folderOpenCommandByPlatform[platform] ?? 'xdg-open';
}

describe('MemoryDialog', () => {
  let setAutoSkillEnabled: ReturnType<typeof vi.fn>;

  // 【補足】各テスト前の共通準備。
  // 1. ホームディレクトリを /home/qwen に固定し、メモリーの保存先を環境変数
  //    （QWEN_HOME / QWEN_CODE_MEMORY_BASE_DIR）でテスト用パスへ向ける。
  // 2. DISPLAY=':99' で「GUI のある Linux」を装い、フォルダを開く経路を既定にする。
  // 3. clearAutoMemoryRootCache() で、前のテストで計算・キャッシュされた
  //    メモリールートのパスを捨てる（残っていると環境変数の変更が反映されない）。
  // 4. useConfig / useSettings の戻り値を「管理メモリー有効・各トグル off」で用意する。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(os, 'homedir').mockReturnValue(path.resolve('/home/qwen'));
    vi.stubEnv('DISPLAY', ':99');
    vi.stubEnv('QWEN_HOME', path.join(os.homedir(), '.qwen'));
    vi.stubEnv(
      'QWEN_CODE_MEMORY_BASE_DIR',
      path.join(os.homedir(), '.qwen-memory-test'),
    );
    clearAutoMemoryRootCache();

    setAutoSkillEnabled = vi.fn();
    mockedUseConfig.mockReturnValue({
      getWorkingDir: vi.fn(() => '/tmp/project'),
      getProjectRoot: vi.fn(() => '/tmp/project'),
      getProjectAutoMemoryRoot: () => getAutoMemoryRoot('/tmp/project'),
      getBareMode: vi.fn(() => false),
      isSafeMode: vi.fn(() => false),
      // Stale snapshot getters — the dialog must NOT read its toggle state
      // from these; it reads from the live merged settings instead.
      //
      // 日本語
      // 古いスナップショットを返す getter。ダイアログはトグルの状態をここから読んではならず、
      // 代わりに最新のマージ済み設定（merged settings）から読む。
      // 【補足】ここでは false を返し、merged 側と値を食い違わせることで
      // 「どちらを読んでいるか」をテストで判別できるようにしている。
      getManagedAutoMemoryEnabled: vi.fn(() => false),
      getManagedAutoDreamEnabled: vi.fn(() => false),
      getAutoSkillEnabled: vi.fn(() => false),
      isManagedMemoryAvailable: vi.fn(() => true),
      setAutoSkillEnabled,
    } as never);

    mockedUseSettings.mockReturnValue({
      setValue: vi.fn(),
      merged: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
          enableAutoSkill: false,
          autoSkillConfirm: true,
        },
      },
    } as never);
    mockedUseLaunchEditor.mockReturnValue(vi.fn());
  });

  // 【補足】OS 偽装・環境変数・spy をすべて元に戻し、テスト間の干渉を防ぐ。
  afterEach(() => {
    stubPlatform(originalPlatform);
    clearAutoMemoryRootCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // 【補足】管理メモリー有効時の一覧表示。ユーザー用（.../memories）と
  // プロジェクト用（.../memory）のフォルダが出て、QWEN.md の案内は出ないことを確認する。
  // `›` は現在選択中の行を示すマーカー。
  it('renders managed memory folders without advertising QWEN.md', () => {
    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    expect(lastFrame()).toContain('› 1. User memory');
    expect(lastFrame()).toContain('2. Project memory');
    expect(lastFrame()).toContain(`${path.sep}memories`);
    expect(lastFrame()).toContain(`${path.sep}memory`);
    expect(lastFrame()).not.toContain('QWEN.md');
    expect(lastFrame()).not.toContain('Open auto-memory folder');
  });

  // 【補足】Enter で 1 番目（ユーザーメモリー）を選ぶと、次の流れになることを確認する。
  //   1. フォルダが無い場合に備えて mkdir（recursive: true）で作る
  //   2. OS のコマンドでフォルダを開く。detached: true + unref() で CLI から切り離す
  //      （切り離さないと、開いたファイルマネージャーが CLI の終了を妨げる）
  //   3. エディタは起動しない
  //   4. ダイアログを閉じる（onClose）
  it('opens managed memory folders instead of launching an editor', async () => {
    const onClose = vi.fn();
    const launchEditor = vi.fn();
    mockedUseLaunchEditor.mockReturnValue(launchEditor);

    render(<MemoryDialog onClose={onClose} />);

    // 【補足】useKeypress モックへの最初の呼び出しの第 1 引数 = ダイアログのキー入力ハンドラー。
    // act() は React の状態更新を確定させてから検証するためのラッパー。
    // ハンドラー内部の非同期処理（mkdir → spawn）を進めるため、
    // Promise.resolve() を 2 回 await してマイクロタスクを消化している。
    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    await act(async () => {
      keypressHandler({ name: 'return' } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockedSpawn).toHaveBeenCalledWith(
      expectedFolderOpenCommand(),
      [path.join(os.homedir(), '.qwen-memory-test', 'memories')],
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    );
    expect(mockedFs.mkdir).toHaveBeenCalledWith(
      path.join(os.homedir(), '.qwen-memory-test', 'memories'),
      { recursive: true },
    );
    expect(
      (mockedSpawn.mock.results[0]?.value as MockSpawnChild).unref,
    ).toHaveBeenCalled();
    expect(launchEditor).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】macOS / Windows は DISPLAY 等の環境変数が無くても GUI があるので、
  // Linux 用の「GUI なし判定」に巻き込まれずフォルダを開けることを確認する。
  it.each(['darwin', 'win32'] as const)(
    'opens managed memory folders on %s without display variables',
    async (platform) => {
      stubPlatform(platform);
      vi.stubEnv('DISPLAY', '');
      vi.stubEnv('WAYLAND_DISPLAY', '');
      vi.stubEnv('MIR_SOCKET', '');
      const onClose = vi.fn();
      const launchEditor = vi.fn();
      mockedUseLaunchEditor.mockReturnValue(launchEditor);

      render(<MemoryDialog onClose={onClose} />);

      const keypressHandler = mockedUseKeypress.mock.calls[0][0];
      await act(async () => {
        keypressHandler({ name: 'return' } as never);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockedSpawn).toHaveBeenCalledWith(
        expectedFolderOpenCommand(platform),
        [path.join(os.homedir(), '.qwen-memory-test', 'memories')],
        expect.objectContaining({ detached: true, stdio: 'ignore' }),
      );
      expect(launchEditor).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    },
  );

  // 【補足】↓ キーで 2 番目（プロジェクトメモリー）へ移動して Enter すると、
  // プロジェクト用のメモリールート（getAutoMemoryRoot('/tmp/project')）を開くことを確認する。
  // 状態更新後はハンドラーが作り直されるので、最新の登録（mock.calls.at(-1)）を使う。
  it('opens the project managed memory folder after moving selection down', async () => {
    const onClose = vi.fn();
    const launchEditor = vi.fn();
    mockedUseLaunchEditor.mockReturnValue(launchEditor);
    const { lastFrame } = render(<MemoryDialog onClose={onClose} />);

    expect(lastFrame()).toContain('› 1. User memory');

    act(() => {
      mockedUseKeypress.mock.calls.at(-1)![0]({ name: 'down' } as never);
    });

    expect(lastFrame()).toContain('› 2. Project memory');

    await act(async () => {
      mockedUseKeypress.mock.calls.at(-1)![0]({ name: 'return' } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockedSpawn).toHaveBeenCalledWith(
      expectedFolderOpenCommand(),
      [getAutoMemoryRoot('/tmp/project')],
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    );
    expect(launchEditor).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】数字キー「2」で 2 番目の項目を直接開けること（番号ショートカット）を確認する。
  it('opens the second visible item with its numeric shortcut', async () => {
    const onClose = vi.fn();
    render(<MemoryDialog onClose={onClose} />);

    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    await act(async () => {
      keypressHandler({ name: '2', sequence: '2' } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockedSpawn).toHaveBeenCalledWith(
      expectedFolderOpenCommand(),
      [getAutoMemoryRoot('/tmp/project')],
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】GUI の無い Linux（SSH 接続先やコンテナなど。DISPLAY / WAYLAND_DISPLAY /
  // MIR_SOCKET がすべて空）では xdg-open が使えないので、spawn せずに
  // メモリーのインデックスファイル（AUTO_MEMORY_INDEX_FILENAME）の存在を fs.access で確認し、
  // それをエディタで開くことを確認する。
  it('opens the managed memory index in an editor on headless Linux', async () => {
    stubPlatform('linux');
    vi.stubEnv('DISPLAY', '');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('MIR_SOCKET', '');
    const onClose = vi.fn();
    const launchEditor = vi.fn();
    mockedUseLaunchEditor.mockReturnValue(launchEditor);

    render(<MemoryDialog onClose={onClose} />);

    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    await act(async () => {
      keypressHandler({ name: 'return' } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockedSpawn).not.toHaveBeenCalled();
    expect(mockedFs.access).toHaveBeenCalledWith(
      path.join(
        os.homedir(),
        '.qwen-memory-test',
        'memories',
        AUTO_MEMORY_INDEX_FILENAME,
      ),
    );
    expect(launchEditor).toHaveBeenCalledWith(
      path.join(
        os.homedir(),
        '.qwen-memory-test',
        'memories',
        AUTO_MEMORY_INDEX_FILENAME,
      ),
    );
    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】フォルダを開くコマンドの起動に失敗（ENOENT = コマンドが見つからない）したら、
  // エラーを画面に表示し、ダイアログは閉じない（ユーザーが失敗に気づけるように）。
  // mockImplementationOnce は次の 1 回だけ spawn の挙動を差し替える。
  it('shows an error when opening a managed memory folder fails', async () => {
    const onClose = vi.fn();
    mockedSpawn.mockImplementationOnce(
      () => createMockSpawnChild('error', new Error('ENOENT')) as never,
    );
    const { lastFrame } = render(<MemoryDialog onClose={onClose} />);

    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    await act(async () => {
      keypressHandler({ name: 'return' } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(lastFrame()).toContain('ENOENT');
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】readline（シェル等の行編集ライブラリ）流のキー割り当て Ctrl+N（次）/
  // Ctrl+P（前）でも選択を移動できることを確認する。
  // pressKey は「最新のキー入力ハンドラーを取り出して act() 内で呼ぶ」ヘルパー。
  it('moves selection with Ctrl+N/P readline aliases', () => {
    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    expect(lastFrame()).toContain('› 1. User memory');

    const pressKey = (key: { name: string; ctrl?: boolean }) => {
      const keypressHandler =
        mockedUseKeypress.mock.calls[
          mockedUseKeypress.mock.calls.length - 1
        ]![0];
      act(() => {
        keypressHandler(key as never);
      });
    };

    pressKey({ name: 'n', ctrl: true });
    expect(lastFrame()).toContain('› 2. Project memory');

    pressKey({ name: 'p', ctrl: true });
    expect(lastFrame()).toContain('› 1. User memory');
  });

  it('renders the Auto-skill row with the status from merged settings', () => {
    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    // beforeEach mocks merged.memory.enableAutoSkill => false
    // 日本語: beforeEach で merged.memory.enableAutoSkill を false にモックしている。
    expect(lastFrame()).toContain('Auto-skill: off');
  });

  // 【補足】ダイアログ内のフォーカス順序を確認する。一覧の先頭で ↑ を押すと、
  // 上にあるトグル行へ順に移り（autoSkillConfirm → autoSkill → autoDream）、
  // ↓ で同じ経路を戻って一覧の先頭に帰ってくる。順序が崩れると
  // キーボードだけで設定にたどり着けなくなるため固定している。
  it('chains focus list ↑ autoSkillConfirm ↑ autoSkill ↑ autoDream ↑ autoMemory and back down', () => {
    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    expect(lastFrame()).toContain('› 1. User memory');

    const pressKey = (key: { name: string }) => {
      const keypressHandler =
        mockedUseKeypress.mock.calls[
          mockedUseKeypress.mock.calls.length - 1
        ]![0];
      act(() => {
        keypressHandler(key as never);
      });
    };

    // list (index 0) ↑ → autoSkillConfirm
    // 日本語: 一覧（先頭）で ↑ → 「保存前に自動スキルを確認」行へ
    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› Confirm auto-skills before saving: on');

    // autoSkillConfirm ↑ → autoSkill
    // 日本語: 確認行で ↑ → Auto-skill 行へ
    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› Auto-skill: off');

    // autoSkill ↑ → autoDream
    // 日本語: Auto-skill 行で ↑ → Auto-dream 行へ
    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› Auto-dream:');

    // autoDream ↓ → autoSkill
    // 日本語: Auto-dream 行で ↓ → Auto-skill 行へ戻る
    pressKey({ name: 'down' });
    expect(lastFrame()).toContain('› Auto-skill: off');

    // autoSkill ↓ → autoSkillConfirm
    // 日本語: Auto-skill 行で ↓ → 確認行へ戻る
    pressKey({ name: 'down' });
    expect(lastFrame()).toContain('› Confirm auto-skills before saving: on');

    // autoSkillConfirm ↓ → list (index 0)
    // 日本語: 確認行で ↓ → 一覧の先頭へ戻る
    pressKey({ name: 'down' });
    expect(lastFrame()).toContain('› 1. User memory');
  });

  // 【補足】Auto-skill 行で Enter を押すと on/off が切り替わり、次の 2 か所に反映されることを確認する。
  //   1. setValue(スコープ, 'memory.enableAutoSkill', true) で settings.json に永続化
  //   2. config.setAutoSkillEnabled(true) で、実行中セッションの Config にも即時反映
  // 片方だけだと「保存されたが今のセッションでは効かない」等の不整合が起きる。
  it('toggles Auto-skill on Enter and persists to workspace settings', () => {
    const setValue = vi.fn();
    mockedUseSettings.mockReturnValue({
      setValue,
      merged: { memory: { enableAutoSkill: false, autoSkillConfirm: true } },
    } as never);

    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    const pressKey = (key: { name: string }) => {
      const keypressHandler =
        mockedUseKeypress.mock.calls[
          mockedUseKeypress.mock.calls.length - 1
        ]![0];
      act(() => {
        keypressHandler(key as never);
      });
    };

    expect(lastFrame()).toContain('Auto-skill: off');

    // navigate to the autoSkillConfirm row first, then up to autoSkill
    // 日本語: まず確認行（autoSkillConfirm）へ移り、さらに ↑ で Auto-skill 行へ移動する。
    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› Confirm auto-skills before saving: on');

    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› Auto-skill: off');

    // Enter toggles
    // 日本語: Enter で切り替える。
    pressKey({ name: 'return' });

    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'memory.enableAutoSkill',
      true,
    );
    // Also drives the live Config flag so it takes effect this session (and can
    // re-enable auto-skill after the review dialog's `t` disabled it).
    //
    // 日本語
    // 実行中の Config のフラグも更新するので、このセッション内ですぐに効く
    // （レビューダイアログの `t` で無効化された auto-skill を再び有効化することもできる）。
    expect(setAutoSkillEnabled).toHaveBeenCalledWith(true);
    expect(lastFrame()).toContain('› Auto-skill: on');
  });

  // 【補足】逆方向（on → off）の切り替え。設定と実行中 Config の両方が false になることを確認する。
  it('toggles Auto-skill back OFF on Enter (re-disable path)', () => {
    const setValue = vi.fn();
    mockedUseSettings.mockReturnValue({
      setValue,
      merged: { memory: { enableAutoSkill: true, autoSkillConfirm: true } },
    } as never);

    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    const pressKey = (key: { name: string }) => {
      const keypressHandler =
        mockedUseKeypress.mock.calls[
          mockedUseKeypress.mock.calls.length - 1
        ]![0];
      act(() => {
        keypressHandler(key as never);
      });
    };

    expect(lastFrame()).toContain('Auto-skill: on');

    // navigate to the autoSkillConfirm row first, then up to autoSkill
    // 日本語: まず確認行へ移り、さらに ↑ で Auto-skill 行へ移動する。
    pressKey({ name: 'up' });
    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› Auto-skill: on');

    pressKey({ name: 'return' });

    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'memory.enableAutoSkill',
      false,
    );
    // The live flag must go OFF too — this is the session-level disable, the
    // same path the review dialog's turn-off option relies on.
    //
    // 日本語
    // 実行中のフラグも OFF にならなければならない。これはセッション単位の無効化で、
    // レビューダイアログの「オフにする」選択肢が頼っているのと同じ経路。
    expect(setAutoSkillEnabled).toHaveBeenCalledWith(false);
    expect(lastFrame()).toContain('› Auto-skill: off');
  });

  // 【補足】「保存前に自動スキルを確認する」行（autoSkillConfirm）を Enter で
  // on → off に切り替え、'memory.autoSkillConfirm' として設定に保存されることを確認する。
  it('toggles autoSkillConfirm on Enter and persists to workspace settings', () => {
    const setValue = vi.fn();
    mockedUseSettings.mockReturnValue({
      setValue,
      merged: { memory: { enableAutoSkill: false, autoSkillConfirm: true } },
    } as never);

    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    const pressKey = (key: { name: string }) => {
      const keypressHandler =
        mockedUseKeypress.mock.calls[
          mockedUseKeypress.mock.calls.length - 1
        ]![0];
      act(() => {
        keypressHandler(key as never);
      });
    };

    expect(lastFrame()).toContain('Confirm auto-skills before saving: on');

    // navigate to the autoSkillConfirm row
    // 日本語: 確認行（autoSkillConfirm）へ移動する。
    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› Confirm auto-skills before saving: on');

    // Enter toggles
    // 日本語: Enter で切り替える。
    pressKey({ name: 'return' });

    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'memory.autoSkillConfirm',
      false,
    );
    expect(lastFrame()).toContain('› Confirm auto-skills before saving: off');
  });

  // 【補足】管理メモリーが使えない場合（isManagedMemoryAvailable() が false。
  // ここでは bare モード = 最小構成で起動した状態を想定）は、従来の QWEN.md
  // （~/.qwen/QWEN.md とプロジェクト直下の QWEN.md）を一覧に出し、
  // Enter でフォルダではなくエディタを起動することを確認する。
  it('keeps QWEN.md editor entries when managed memory is unavailable', async () => {
    const launchEditor = vi.fn();
    mockedUseLaunchEditor.mockReturnValue(launchEditor);
    mockedUseConfig.mockReturnValue({
      getWorkingDir: vi.fn(() => '/tmp/project'),
      getProjectRoot: vi.fn(() => '/tmp/project'),
      getProjectAutoMemoryRoot: () => getAutoMemoryRoot('/tmp/project'),
      getBareMode: vi.fn(() => true),
      isSafeMode: vi.fn(() => false),
      getManagedAutoMemoryEnabled: vi.fn(() => false),
      getManagedAutoDreamEnabled: vi.fn(() => false),
      getAutoSkillEnabled: vi.fn(() => false),
      isManagedMemoryAvailable: vi.fn(() => false),
    } as never);

    const { lastFrame } = render(<MemoryDialog onClose={vi.fn()} />);

    expect(lastFrame()).toContain('› 1. User memory');
    expect(lastFrame()).toContain(
      `Saved in ~${path.sep}.qwen${path.sep}QWEN.md`,
    );
    expect(lastFrame()).toContain('2. Project memory');
    expect(lastFrame()).toContain('Saved in QWEN.md');

    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    await act(async () => {
      keypressHandler({ name: 'return' } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(launchEditor).toHaveBeenCalledWith(
      expect.stringMatching(/[/\\]\.qwen[/\\]QWEN\.md$/),
    );
    expect(mockedSpawn).not.toHaveBeenCalled();
  });

  // 【補足】同じ条件で数字キー「2」を押すと、プロジェクト直下の QWEN.md をエディタで開く。
  it('opens the project QWEN.md editor entry when managed memory is unavailable', async () => {
    const launchEditor = vi.fn();
    mockedUseLaunchEditor.mockReturnValue(launchEditor);
    mockedUseConfig.mockReturnValue({
      getWorkingDir: vi.fn(() => '/tmp/project'),
      getProjectRoot: vi.fn(() => '/tmp/project'),
      getProjectAutoMemoryRoot: () => getAutoMemoryRoot('/tmp/project'),
      getBareMode: vi.fn(() => true),
      isSafeMode: vi.fn(() => false),
      getManagedAutoMemoryEnabled: vi.fn(() => false),
      getManagedAutoDreamEnabled: vi.fn(() => false),
      getAutoSkillEnabled: vi.fn(() => false),
      isManagedMemoryAvailable: vi.fn(() => false),
    } as never);

    render(<MemoryDialog onClose={vi.fn()} />);

    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    await act(async () => {
      keypressHandler({ name: '2', sequence: '2' } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(launchEditor).toHaveBeenCalledWith(
      path.join('/tmp/project', 'QWEN.md'),
    );
    expect(mockedSpawn).not.toHaveBeenCalled();
  });

  // 【補足】ダイアログを閉じて開き直したとき（コンポーネントの再マウント）、
  // 前回保存した値が表示されることを確認する。ダイアログが Config の古いスナップショット
  // （beforeEach で常に false を返す getter）を読んでいると、ここで「off」に戻ってしまう。
  it('reflects the persisted value when the dialog is reopened (remounted)', () => {
    // Emulate LoadedSettings: setValue writes through to the merged view,
    // exactly like the real saveSettings + recomputeMerged path.
    //
    // 日本語
    // LoadedSettings（設定の読み込み・保存を担うクラス）を模倣する: setValue が
    // マージ済みビュー（merged）にも書き込まれるようにする。本物の
    // saveSettings + recomputeMerged の流れとまったく同じ動き。
    const merged = {
      memory: {
        enableManagedAutoMemory: false,
        enableManagedAutoDream: false,
        enableAutoSkill: false,
        autoSkillConfirm: true,
      },
    };
    const setValue = vi.fn((_scope: unknown, key: string, value: boolean) => {
      if (key === 'memory.enableAutoSkill') {
        merged.memory.enableAutoSkill = value;
      }
    });
    mockedUseSettings.mockReturnValue({ setValue, merged } as never);

    const pressKey = (key: { name: string }) => {
      const keypressHandler =
        mockedUseKeypress.mock.calls[
          mockedUseKeypress.mock.calls.length - 1
        ]![0];
      act(() => {
        keypressHandler(key as never);
      });
    };

    // First open: toggle Auto-skill on, then close the dialog.
    // 日本語: 1 回目の表示: Auto-skill を on にしてからダイアログを閉じる。
    const first = render(<MemoryDialog onClose={vi.fn()} />);
    expect(first.lastFrame()).toContain('Auto-skill: off');
    pressKey({ name: 'up' }); // focus autoSkillConfirm （確認行にフォーカス）
    pressKey({ name: 'up' }); // focus the Auto-skill row （Auto-skill 行にフォーカス）
    pressKey({ name: 'return' }); // toggle on （on に切り替え）
    expect(first.lastFrame()).toContain('› Auto-skill: on');
    first.unmount();

    // Reopen: a fresh mount must read the persisted value, not a stale snapshot.
    // 日本語: 開き直す: 新しくマウントしたダイアログは、古いスナップショットではなく保存済みの値を読まなければならない。
    const second = render(<MemoryDialog onClose={vi.fn()} />);
    expect(second.lastFrame()).toContain('Auto-skill: on');
  });
});
