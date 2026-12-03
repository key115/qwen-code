/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: OpenTUI 版 /memory ダイアログ OpenTuiMemoryDialog（./MemoryDialog.tsx）のテスト。
// このダイアログはメモリ（QWEN.md 等のユーザー/プロジェクト用メモファイル、および
// 管理された自動メモリ managed auto-memory のディレクトリ）を外部エディタやファイラーで開く操作と、
// 自動メモリ関連の 4 つの設定（auto-memory / auto-dream / auto-skill / auto-skill 確認）の切替を提供する。
// ファイルシステム（node:fs, node:fs/promises）、プロセス起動（node:child_process）、
// 設定・i18n・パス解決などはすべてモックにし、どのファイルに何を書き、どのコマンドを起動したかを検証する。
// 重点: 設定書き込み失敗時に状態を変えないこと、エディタ起動の前後で端末の制御を正しく
// 手放して戻すこと（suspend/resume）、セッションや Config が替わった後に古い非同期結果を反映しないこと。
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { OpenTuiAppHost } from './opentui-host.js';
import {
  catalogKey,
  catalogDeferred,
} from '../../test-utils/opentui-catalog.js';

// 【補足】全モックが共有する可変状態（キーハンドラー、端末サイズ、存在するファイル集合、
// 各 I/O 関数のスパイ）。vi.hoisted() で vi.mock() ファクトリより先に作る。
// rawHandlers は useKeyboard に登録された生のハンドラーを残し、古いハンドラーを後から直接呼ぶテストに使う。
const state = vi.hoisted(() => ({
  keyboard: [] as Array<(key: unknown) => void>,
  rawHandlers: [] as Array<(key: unknown) => void>,
  width: 120,
  height: 40,
  existing: new Set<string>(),
  read: vi.fn(),
  mkdir: vi.fn(),
  access: vi.fn(),
  write: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
  suspend: vi.fn(),
  resume: vi.fn(),
  release: vi.fn(),
  restore: vi.fn(),
  editor: vi.fn(),
  relative: vi.fn(),
}));
vi.mock(
  '@opentui/core',
  async () =>
    (await import('../../test-utils/opentui-catalog.js')).catalogNativeCore,
);
vi.mock('@opentui/react/jsx-runtime', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogRuntime(),
);
vi.mock('@opentui/react/jsx-dev-runtime', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogRuntime(),
);
// 【補足】useRenderer の suspend/resume は、外部エディタ実行中に OpenTUI が端末を手放す／取り戻す処理。
vi.mock('@opentui/react', async () => {
  const hooks = (
    await import('../../test-utils/opentui-catalog.js')
  ).catalogHooks(state.keyboard, [], () => ({
    width: state.width,
    height: state.height,
  }));
  return {
    ...hooks,
    useKeyboard: (handler: (key: unknown) => void) => {
      state.rawHandlers.push(handler);
      hooks.useKeyboard(handler);
    },
    useRenderer: () => ({ suspend: state.suspend, resume: state.resume }),
  };
});
// 【補足】ファイル I/O をモック化。existsSync は state.existing に登録したパスだけ「存在する」と答える。
vi.mock('node:fs/promises', () => ({
  default: {
    readFile: state.read,
    mkdir: state.mkdir,
    access: state.access,
    writeFile: state.write,
  },
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const existsSync = (file: string) => state.existing.has(file);
  return { ...actual, existsSync, default: { ...actual, existsSync } };
});
// 【補足】spawn（非同期起動: ファイラー用）と spawnSync（同期起動: エディタ用）をモック化。
vi.mock('node:child_process', () => ({
  spawn: state.spawn,
  spawnSync: state.spawnSync,
  default: { spawn: state.spawn, spawnSync: state.spawnSync },
}));
vi.mock('../../config/settings.js', () => ({
  SettingScope: { Workspace: 'Workspace' },
}));
vi.mock('../utils/formatters.js', () => ({
  formatRelativeTime: state.relative,
}));
vi.mock('./theme.js', () => ({
  C: { text: 'white', dim: 'gray', accent: 'cyan', red: 'red' },
}));
vi.mock('@qwen-code/qwen-code-core/config/storage.js', () => ({
  Storage: { getGlobalQwenDir: () => '/owned/user' },
}));
vi.mock('@qwen-code/qwen-code-core/utils/memory-constants.js', () => ({
  getAllMemoryFilenames: () => ['FIRST.md', 'SECOND.md'],
}));
vi.mock('@qwen-code/qwen-code-core/memory/paths.js', () => ({
  getUserAutoMemoryRoot: () => '/managed/user',
  AUTO_MEMORY_INDEX_FILENAME: 'MEMORY.md',
}));
vi.mock('@qwen-code/qwen-code-core/utils/editor.js', () => ({
  getEditorExecutable: state.editor,
}));
// 【補足】releaseProgramStatus/restoreProgramStatus は端末のプログラム状態（端末モード等）を
// 外部プログラム起動の前に解放し、終了後に復元する処理【推測】。
vi.mock('../../utils/program-status.js', () => ({
  releaseProgramStatus: state.release,
  restoreProgramStatus: state.restore,
}));
// 【補足】翻訳関数 t は {{name}} を変数で置換するだけの簡易版にする。
vi.mock('../../i18n/index.js', () => ({
  t: (text: string, variables?: Record<string, string>) =>
    text.replace(/{{(\w+)}}/g, (_, name: string) => variables?.[name] ?? name),
}));
import { OpenTuiMemoryDialog } from './MemoryDialog.js';

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});
// 【補足】各テスト前にモックを初期化する。spawn は 'spawn' イベント（起動成功）を
// マイクロタスクで発火する子プロセス風オブジェクトを返す。
beforeEach(() => {
  vi.clearAllMocks();
  state.keyboard.length = 0;
  state.rawHandlers.length = 0;
  state.width = 120;
  state.height = 40;
  state.existing.clear();
  state.read.mockResolvedValue('{}');
  state.mkdir.mockResolvedValue(undefined);
  state.access.mockResolvedValue(undefined);
  state.write.mockResolvedValue(undefined);
  state.editor.mockReturnValue('vim');
  state.relative.mockReturnValue('owned relative time');
  state.spawnSync.mockReturnValue({ status: 0 });
  state.suspend.mockImplementation(() => {});
  state.resume.mockImplementation(() => {});
  state.release.mockImplementation(() => {});
  state.restore.mockImplementation(() => {});
  state.spawn.mockImplementation(() => {
    const listeners = new Map<string, () => void>();
    queueMicrotask(() => listeners.get('spawn')?.());
    return {
      once: (name: string, callback: () => void) => {
        listeners.set(name, callback);
      },
      unref: vi.fn(),
    };
  });
});
// 【補足】テスト用の Config・設定（LoadedSettings）・ホストを作る。live の値を書き換えると
// Config のゲッターが返す値（セッション ID、cwd など）も変わるので、所有者の切替を再現できる。
// setValue は渡された guard() を先に呼んでから設定値を書き換える（実物の書き込み前チェックの再現）。
function fixture() {
  const live = {
    session: 'A',
    cwd: '/owned/project',
    project: '/project',
    managed: false,
    bare: false,
    safe: false,
  };
  const settings = {
    workspace: { path: '/owned/project/.qwen/settings.json' },
    merged: {
      memory: {
        enableManagedAutoMemory: true,
        enableManagedAutoDream: false,
        enableAutoSkill: false,
        autoSkillConfirm: true,
      },
      general: { preferredEditor: 'vim' },
    },
    setValue: vi.fn(),
  };
  settings.setValue.mockImplementation(
    (_scope, key: string, value: boolean, guard: () => void) => {
      guard();
      settings.merged.memory[
        key.slice('memory.'.length) as keyof typeof settings.merged.memory
      ] = value;
    },
  );
  const config = {
    getSessionId: () => live.session,
    getWorkingDir: () => live.cwd,
    getProjectRoot: () => live.project,
    getProjectAutoMemoryRoot: () => '/managed' + live.project,
    getBareMode: () => live.bare,
    isSafeMode: () => live.safe,
    isManagedMemoryAvailable: () => live.managed,
    setAutoSkillEnabled: vi.fn(),
  };
  const host = { config, settings };
  const onClose = vi.fn();
  const props = {
    config: config as unknown as Config,
    settings: settings as unknown as LoadedSettings,
    host: host as unknown as OpenTuiAppHost,
    onClose,
  };
  return { live, settings, config, host, onClose, props };
}
// 【補足】キー押下の再現と、ダイアログを描画して初期の非同期処理を流すヘルパー。
async function key(name: string, sequence = '') {
  await act(async () => {
    for (const handler of [...state.keyboard])
      handler(catalogKey(name, sequence));
  });
}
async function open(f = fixture(), availableTerminalHeight?: number) {
  const view = render(
    <OpenTuiMemoryDialog
      {...f.props}
      availableTerminalHeight={availableTerminalHeight}
    />,
  );
  await act(async () => {});
  return { ...f, ...view };
}

describe('Native Memory', () => {
  // 【補足】4 つの設定をそれぞれ切り替え、Workspace スコープの正確なキーへ（書き込み失敗時は例外を投げる
  // throwOnWriteFailure 付きで）保存すること、auto-skill だけは実行中の Config にも即反映することを検証。
  // 再度開いたときに保存済みの値が表示されることも確認する。
  it('persists all four exact Workspace keys and only drives successful auto-skill live', async () => {
    const f = await open();
    for (let index = 0; index < 4; index++) {
      await key('up');
      await key('return', '\r');
    }
    expect(
      f.settings.setValue.mock.calls.map((call) => [call[0], call[1], call[2]]),
    ).toEqual([
      ['Workspace', 'memory.autoSkillConfirm', false],
      ['Workspace', 'memory.enableAutoSkill', true],
      ['Workspace', 'memory.enableManagedAutoDream', true],
      ['Workspace', 'memory.enableManagedAutoMemory', false],
    ]);
    expect(
      f.settings.setValue.mock.calls.every(
        (call) => call[4]?.throwOnWriteFailure === true,
      ),
    ).toBe(true);
    expect(f.config.setAutoSkillEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(screen.getByText(/Auto-memory: off/)).toBeTruthy();
    f.unmount();
    await open(f);
    expect(
      screen.getByText(/Confirm auto-skills before saving: off/),
    ).toBeTruthy();
    expect(screen.getByText(/Auto-skill: on/)).toBeTruthy();
  });
  // 【補足】設定の書き込みが失敗したら、画面の状態も実行中の Config も変えずにエラーを表示することを検証。
  it('keeps local state and live Config unchanged when the settings writer rejects', async () => {
    const f = await open();
    f.settings.setValue.mockImplementation(() => {
      throw new Error('disk is read-only');
    });
    await key('up');
    await key('up');
    await key('return', '\r');
    expect(screen.getByText('disk is read-only')).toBeTruthy();
    expect(screen.getByText(/Auto-skill: off/)).toBeTruthy();
    expect(f.config.setAutoSkillEnabled).not.toHaveBeenCalled();
  });
  // 【補足】bare モード等の表示制限に従うこと、managed（自動メモリ）かどうかは起動時の Config の値で
  // 固定されることを検証。
  it('honors bare/safe display gates and leaves managed kind on the startup Config snapshot', async () => {
    const f = fixture();
    f.live.bare = true;
    f.live.managed = true;
    await open(f);
    expect(screen.getByText(/Auto-memory: off/)).toBeTruthy();
    expect(screen.getByText(/managed\/user/)).toBeTruthy();
    await key('up');
    await key('up');
    await key('up');
    await key('up');
    await key('return', '\r');
    expect(screen.getByText(/managed\/user/)).toBeTruthy();
  });
  // 【補足】ユーザー用メモファイルは設定された候補名のうち最初に存在するもの（SECOND.md）を開き、
  // エディタ起動の前後で端末を suspend→release→（エディタ）→restore→resume と正しく戻すことを検証。
  it('opens the first existing configured User filename and resumes the real terminal boundary', async () => {
    state.existing.add('/owned/user/SECOND.md');
    const f = await open();
    await key('return', '\r');
    expect(state.spawnSync).toHaveBeenCalledWith(
      'vim',
      ['/owned/user/SECOND.md'],
      { stdio: 'inherit', shell: false },
    );
    expect(state.suspend).toHaveBeenCalledOnce();
    expect(state.release).toHaveBeenCalledOnce();
    expect(state.restore).toHaveBeenCalledOnce();
    expect(state.resume).toHaveBeenCalledOnce();
    expect(f.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】数字キー 2 で Project を選ぶと、ファイルが無ければ候補先頭名の空ファイルを作ってから開くことを検証。
  it('numeric Project selection ensures its actual fallback file, without editing User', async () => {
    state.access.mockRejectedValue(new Error('ENOENT'));
    const f = await open();
    await key('2', '2');
    expect(state.write).toHaveBeenCalledExactlyOnceWith(
      '/owned/project/FIRST.md',
      '',
      'utf8',
    );
    expect(state.spawnSync).toHaveBeenCalledWith(
      'vim',
      ['/owned/project/FIRST.md'],
      expect.any(Object),
    );
    expect(f.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】エディタが異常終了したらパネル内にエラーを残し（閉じない）、状態復元でエラーが出ても
  // 必ず resume（端末の制御を戻す）することを検証。
  it('retains editor failures in the panel and always resumes after status restore errors', async () => {
    state.spawnSync.mockReturnValue({ status: 7 });
    const f = await open();
    await key('return', '\r');
    expect(screen.getByText('Editor exited with status 7')).toBeTruthy();
    expect(state.resume).toHaveBeenCalledOnce();
    expect(f.onClose).not.toHaveBeenCalled();
    state.restore.mockImplementation(() => {
      throw new Error('restore failed');
    });
    await key('return', '\r');
    expect(screen.getByText('restore failed')).toBeTruthy();
    expect(state.resume).toHaveBeenCalledTimes(2);
    await key('escape', '\x1b');
    expect(f.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】ファイラー（xdg-open 等）の起動自体が失敗したら、閉じずにエラーを表示することを検証。
  it('reports opener spawn failure without closing or pretending its exit was observed', async () => {
    vi.stubEnv('DISPLAY', ':owned');
    const f = fixture();
    f.live.managed = true;
    state.spawn.mockImplementation(() => {
      const callbacks = new Map<string, (error?: Error) => void>();
      queueMicrotask(() =>
        callbacks.get('error')?.(new Error('opener unavailable')),
      );
      return {
        once: (name: string, callback: (error?: Error) => void) =>
          callbacks.set(name, callback),
        unref: vi.fn(),
      };
    });
    await open(f);
    await key('return', '\r');
    expect(screen.getByText('opener unavailable')).toBeTruthy();
    expect(f.onClose).not.toHaveBeenCalled();
    expect(state.spawnSync).not.toHaveBeenCalled();
  });
  // 【補足】managed 自動メモリの場合、ユーザー/プロジェクトのディレクトリを OS 標準のファイラーで
  // 開き（detached で切り離して起動）、meta.json の最終 dream 時刻を相対時間で表示することを検証。
  it('opens both actual managed directories and loads their known dream metadata', async () => {
    vi.stubEnv('DISPLAY', ':owned');
    state.read.mockResolvedValue('{"lastDreamAt":"2020-01-01T00:00:00.000Z"}');
    const f = fixture();
    f.live.managed = true;
    const view = await open(f);
    expect(state.read).toHaveBeenCalledWith('/managed/meta.json', 'utf8');
    expect(state.relative).toHaveBeenCalledWith(
      Date.parse('2020-01-01T00:00:00.000Z'),
    );
    expect(screen.getByText(/Auto-dream:/).textContent).toContain(
      'owned relative time',
    );
    expect(screen.getByText(/Auto-dream:/).textContent).not.toContain('never');
    await key('return', '\r');
    const command =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'explorer'
          : 'xdg-open';
    expect(state.spawn).toHaveBeenCalledWith(command, ['/managed/user'], {
      detached: true,
      stdio: 'ignore',
    });
    expect(f.onClose).toHaveBeenCalledOnce();
    expect(state.spawnSync).not.toHaveBeenCalled();
    view.unmount();
    await open(f);
    await key('2', '2');
    expect(state.spawn).toHaveBeenLastCalledWith(
      command,
      ['/managed/project'],
      { detached: true, stdio: 'ignore' },
    );
  });
  // 【補足】meta.json が不正なら「never（未実行）」扱いにし、safe モードでは 4 つの設定の初期値をすべてオフにすることを検証。
  it('leaves invalid metadata as unknown/never and lets safe mode gate all four initial values', async () => {
    state.read.mockResolvedValue('not JSON');
    const f = fixture();
    f.live.safe = true;
    await open(f);
    expect(screen.getByText(/Auto-memory: off/)).toBeTruthy();
    expect(screen.getByText(/Auto-dream: off/).textContent).toContain('never');
    expect(
      screen.getByText(/Confirm auto-skills before saving: off/),
    ).toBeTruthy();
  });
  // 【補足】Linux でディスプレイ（GUI）が無い環境では、ファイラーではなく MEMORY.md をエディタで開くことを検証。
  // it.skipIf で Linux 以外ではスキップする。
  it.skipIf(process.platform !== 'linux')(
    'uses headless managed MEMORY.md and the existing editor rather than opening a temporary buffer',
    async () => {
      for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'MIR_SOCKET'])
        vi.stubEnv(name, '');
      const f = fixture();
      f.live.managed = true;
      state.access.mockRejectedValue(new Error('ENOENT'));
      await open(f);
      await key('return', '\r');
      expect(state.write).toHaveBeenCalledWith(
        '/managed/user/MEMORY.md',
        '',
        'utf8',
      );
      expect(state.spawnSync).toHaveBeenCalledWith(
        'vim',
        ['/managed/user/MEMORY.md'],
        expect.any(Object),
      );
    },
  );
  // 【補足】対象ファイルの確認中に Enter を連打しても、処理は 1 回しか走らないことを検証。
  it('suppresses repeated actions while resolving an existing target', async () => {
    const pending = catalogDeferred<void>();
    state.access.mockReturnValue(pending.promise);
    const f = await open();
    await key('return', '\r');
    await key('return', '\r');
    expect(state.access).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve();
    });
    expect(state.spawnSync).toHaveBeenCalledOnce();
    expect(f.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】確認中にセッションが A→B→A と替わった場合、元の A に戻っても古い操作のコールバックは
  // 永久に無効のままにし、新しい所有者（別の props）なら改めて操作できることを検証。
  it('permanently revokes getter-only A→B→A callbacks and permits a fresh replacement owner', async () => {
    const pending = catalogDeferred<void>();
    state.access.mockReturnValue(pending.promise);
    const f = await open();
    await key('return', '\r');
    f.live.session = 'B';
    await act(async () => {
      pending.resolve();
    });
    expect(state.spawnSync).not.toHaveBeenCalled();
    f.live.session = 'A';
    await key('return', '\r');
    expect(state.spawnSync).not.toHaveBeenCalled();
    const next = fixture();
    next.live.session = 'fresh';
    f.rerender(<OpenTuiMemoryDialog {...next.props} />);
    await act(async () => {});
    await key('return', '\r');
    expect(state.spawnSync).toHaveBeenCalledOnce();
    expect(next.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】Config が差し替わった後、古いメタデータ読み込みや古い操作の失敗を新しい画面に出さないことを検証。
  it('never publishes old metadata or late target failure into a replacement Config', async () => {
    const oldRead = catalogDeferred<string>();
    state.read.mockReturnValue(oldRead.promise);
    const pending = catalogDeferred<void>();
    state.mkdir.mockReturnValue(pending.promise);
    const f = await open();
    await key('return', '\r');
    const next = fixture();
    next.live.project = '/next';
    state.read.mockResolvedValue('{}');
    state.mkdir.mockResolvedValue(undefined);
    f.rerender(<OpenTuiMemoryDialog {...next.props} />);
    await act(async () => {
      oldRead.resolve('{"lastDreamAt":"2020-01-01"}');
      pending.reject(new Error('old mkdir failed'));
    });
    expect(screen.queryByText('old mkdir failed')).toBeNull();
    expect(state.spawnSync).not.toHaveBeenCalled();
    expect(next.onClose).not.toHaveBeenCalled();
  });
  // 【補足】設定書き込み時に渡した guard は、所有者（cwd）が一度でも変わったら、元に戻しても
  // 例外を投げ続けることを検証（古い書き込みが新しいワークスペースの設定を壊さないため）。
  it('rejects a retained settings commit guard after selected owner change', async () => {
    const f = await open();
    await key('up');
    await key('return', '\r');
    const guard = f.settings.setValue.mock.calls[0][3] as () => void;
    f.live.cwd = '/other';
    expect(guard).toThrow('Memory owner changed');
    f.live.cwd = '/owned/project';
    expect(guard).toThrow('Memory owner changed');
  });
  // 【補足】同じ読み取りで届いた「下矢印→Enter」が順に処理されること、キーを離した（release）
  // イベントは無視されることを検証。
  it('preserves same-read arrow→Enter selection and ignores release events', async () => {
    const f = await open();
    await act(async () => {
      for (const handler of [...state.keyboard]) {
        handler(catalogKey('down', '\x1b[B'));
        handler(catalogKey('return', '\r'));
      }
    });
    expect(state.spawnSync).toHaveBeenCalledWith(
      'vim',
      ['/owned/project/FIRST.md'],
      expect.any(Object),
    );
    f.onClose.mockClear();
    await act(async () => {
      for (const handler of [...state.keyboard])
        handler(catalogKey('escape', '\x1b', 'release'));
    });
    expect(f.onClose).not.toHaveBeenCalled();
  });
  // 【補足】高さ 0 や極端に狭い表示領域では操作を受け付けないが、Escape で閉じることはできることを検証。
  it('prevents actions in zero-height or unusably narrow regions and still permits Escape', async () => {
    const f = await open(fixture(), 0);
    await key('return', '\r');
    expect(state.mkdir).not.toHaveBeenCalled();
    state.width = 5;
    f.rerender(
      <OpenTuiMemoryDialog {...f.props} availableTerminalHeight={1} />,
    );
    await key('return', '\r');
    expect(state.mkdir).not.toHaveBeenCalled();
    await key('escape', '\x1b');
    expect(f.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】ホスト未指定（無効な状態の通知画面）で、古い Escape ハンドラーが差し替え後の画面を閉じたり、
  // アンマウント後に動いたりしないことを検証。
  it('does not let an old invalid Escape close a replacement or fire after unmount', async () => {
    const f = fixture();
    const view = render(<OpenTuiMemoryDialog {...f.props} host={undefined} />);
    const stale = state.rawHandlers[0];
    const next = fixture();
    view.rerender(<OpenTuiMemoryDialog {...next.props} />);
    await act(async () => {
      stale(catalogKey('escape', '\x1b'));
    });
    expect(next.onClose).not.toHaveBeenCalled();
    expect(f.onClose).not.toHaveBeenCalled();
    view.rerender(<OpenTuiMemoryDialog {...next.props} host={undefined} />);
    const invalid = state.rawHandlers[state.rawHandlers.length - 1];
    view.unmount();
    invalid(catalogKey('escape', '\x1b'));
    expect(next.onClose).not.toHaveBeenCalled();
  });
  // 【補足】同じ読み取りで Escape が連続しても、閉じる処理は 1 回だけであることを検証。
  it('closes the current invalid notice only once for a same-read Escape burst', async () => {
    const f = fixture();
    render(<OpenTuiMemoryDialog {...f.props} host={undefined} />);
    await act(async () => {
      for (const handler of [...state.keyboard]) {
        handler(catalogKey('escape', '\x1b'));
        handler(catalogKey('escape', '\x1b'));
      }
    });
    expect(f.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】一致するホストが無いときは process.cwd() に頼らず、安全側に倒して何もしない（fail closed）ことを検証。
  it('fails closed without a selected matching host instead of process.cwd fallback', async () => {
    const f = fixture();
    render(<OpenTuiMemoryDialog {...f.props} host={undefined} />);
    await act(async () => {});
    await key('return', '\r');
    expect(state.mkdir).not.toHaveBeenCalled();
    expect(f.settings.setValue).not.toHaveBeenCalled();
    await key('escape', '\x1b');
    expect(f.onClose).toHaveBeenCalledOnce();
  });
});
