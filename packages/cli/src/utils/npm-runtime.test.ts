/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectNpmBunHandoff } from './npm-runtime.js';
import { isInteractiveInvocation } from './interactive-mode.js';
import { NPM_RUNTIME_CONTEXT } from './env-provenance.js';
import { selectTuiRenderer } from '../ui/opentui/renderer-selection.js';

// 【補足】このファイルの役割: npm-runtime.ts の単体テスト。npm-runtime.ts は、npm 公開版として
// インストールされた qwen が OpenTUI レンダラーを使うとき、同梱の optionalDependencies にある
// Bun ランタイム（@oven/bun-<platform>-<arch>）へ処理を引き継いで再起動（handoff）するかを判定する
// selectNpmBunHandoff() と、Bun 上でも「npm を実行すべき元の Node.js」のパスを返す getNpmNodePath() を持つ。
// 呼び出し元は packages/cli/src/llm.tsx（起動時）と updateCheck.ts / handleAutoUpdate.ts（更新時）。
// テストの構成:
//   - 'npm Bun runtime admission': どの条件で Bun へ引き継ぐか／引き継がないか／strict モードで失敗するか
//   - 'npm interpreter identity': Bun に引き継いだ後も元の Node.js のパスを正しく保持できるか
//   - 'shared interactive mode': 対話モード判定 isInteractiveInvocation() の組み合わせ
// 実ファイルで偽の npm インストール構成（node_modules/@qwen-code/qwen-code など）を一時ディレクトリに作って検証する。

// 【補足】テスト中に書き換える process のプロパティを退避し、afterEach で元に戻す。
// roots は fixture() が作った一時ディレクトリの一覧で、各テスト後に削除する。
const roots: string[] = [];
const originalVersions = Object.getOwnPropertyDescriptor(process, 'versions')!;
const originalExecPath = process.execPath;
const originalArgv = process.argv;

afterEach(() => {
  process.execPath = originalExecPath;
  process.argv = originalArgv;
  Object.defineProperty(process, 'versions', originalVersions);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

// 【補足】実行権限（0o755）付きでファイルを作るヘルパー。既定内容は何もしないシェルスクリプト。
function file(path: string, content = '#!/bin/sh\nexit 0\n'): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o755 });
  return path;
}

// 【補足】npm でグローバルインストールされた状態を模したディレクトリ構成を作る。
//   <outer>/node_modules/@qwen-code/qwen-code/{package.json, cli.js, cli-entry.js}
//   <outer or root>/node_modules/@oven/bun-<platform>-<arch>/{package.json, bin/bun}
// nested=true なら Bun パッケージを qwen-code の内側の node_modules に置く（npm の配置の揺れを再現）。
// options は selectNpmBunHandoff() に渡す「引き継ぎ可能な」既定の入力（対話モード、OpenTUI 指定など）。
function fixture({ nested = false, platform = 'darwin', arch = 'arm64' } = {}) {
  const outer = mkdtempSync(join(tmpdir(), 'qwen-npm-runtime-'));
  roots.push(outer);
  const root = join(outer, 'node_modules', '@qwen-code', 'qwen-code');
  const name = `@oven/bun-${platform}-${arch === 'arm64' ? 'aarch64' : 'x64'}`;
  const manifest = {
    name: '@qwen-code/qwen-code',
    bin: { qwen: 'cli-entry.js' },
    optionalDependencies: { [name]: '1.3.14' },
  };
  file(join(root, 'package.json'), JSON.stringify(manifest));
  const script = file(join(root, 'cli.js'));
  file(join(root, 'cli-entry.js'));
  const dependency = join(nested ? root : outer, 'node_modules', name);
  file(
    join(dependency, 'package.json'),
    JSON.stringify({ name, version: '1.3.14' }),
  );
  const bun = file(join(dependency, 'bin', 'bun'));
  const options = {
    interactive: true,
    protocolMode: false,
    sandbox: false,
    env: { QWEN_TUI_RENDERER: 'opentui' },
    versions: { node: '24.19.0' },
    execArgv: [],
    platform,
    arch,
    script,
    glibc: true,
  };
  return { outer, root, script, name, bun, dependency, manifest, options };
}

// 【補足】Bun への引き継ぎ（handoff）可否の判定を検証するグループ。
describe('npm Bun runtime admission', () => {
  it.each([
    ['darwin', 'arm64', false],
    ['darwin', 'x64', true],
    ['linux', 'arm64', true],
    ['linux', 'x64', false],
  ] as const)(
    // 【補足】各プラットフォーム／アーキテクチャで、インストール済みの Bun を選ぶこと。
    // 子プロセスの環境変数 NPM_RUNTIME_CONTEXT に {node, bun, cli} の実パスを JSON で渡すことも確認する
    // （Bun 側でこれを読んで元の Node.js を特定する）。
    'uses only the installed %s-%s runtime (nested=%s)',
    (platform, arch, nested) => {
      const f = fixture({ platform, arch, nested });
      const result = selectNpmBunHandoff(f.options);
      expect(result?.interpreter).toEqual({
        command: realpathSync(f.bun),
        runtime: 'bun',
      });
      expect(JSON.parse(result!.childEnv[NPM_RUNTIME_CONTEXT]!)).toEqual({
        node: realpathSync(process.execPath),
        bun: realpathSync(f.bun),
        cli: realpathSync(f.script),
      });
    },
  );

  it.each(['26.4.0', '27.0.0'])(
    // 【補足】新しい Node.js バージョン（26 / 27）でも同様に Bun へ引き継ぐこと。
    'hands Node %s npm OpenTUI to its installed private Bun',
    (node) => {
      const f = fixture();
      const result = selectNpmBunHandoff({
        ...f.options,
        versions: { node },
      });
      expect(result?.interpreter).toEqual({
        command: realpathSync(f.bun),
        runtime: 'bun',
      });
      expect(JSON.parse(result!.childEnv[NPM_RUNTIME_CONTEXT]!)).toEqual({
        node: realpathSync(process.execPath),
        bun: realpathSync(f.bun),
        cli: realpathSync(f.script),
      });
    },
  );

  // 【補足】「OpenTUI を使いたいが Bun へ引き継げない」ケースの一覧。Windows、未対応アーキテクチャ、
  // musl libc、再起動の無効化、Node 固有のフラグ（Bun へ安全に引き継げない）、
  // NODE_OPTIONS / BUN_OPTIONS（任意コードの preload につながる）など。
  // `Partial<Parameters<typeof selectNpmBunHandoff>[0]>` は「関数の第 1 引数の型の、全プロパティ省略可能版」。
  const unavailableCases: Array<
    [string, Partial<Parameters<typeof selectNpmBunHandoff>[0]>]
  > = [
    ['Windows', { platform: 'win32' }],
    ['unknown architecture', { arch: 'riscv64' }],
    ['musl report', { platform: 'linux', glibc: false }],
    ['musl override', { env: { OPENTUI_LIBC: 'musl' } }],
    ['disabled relaunch', { env: { QWEN_CODE_NO_RELAUNCH: 'true' } }],
    ['Node loader', { execArgv: ['--import', 'loader.js'] }],
    ['Node FFI flag', { execArgv: ['--experimental-ffi'] }],
    ['Node memory flag', { execArgv: ['--max-old-space-size=4096'] }],
    ['NODE_OPTIONS', { env: { NODE_OPTIONS: '--trace-warnings' } }],
    ['BUN_OPTIONS', { env: { BUN_OPTIONS: '--preload ./payload.mjs' } }],
  ];
  it.each([
    ['default renderer', { env: {} }],
    ['Ink', { env: { QWEN_TUI_RENDERER: 'ink' } }],
    ['unknown renderer', { env: { QWEN_TUI_RENDERER: 'other' } }],
    ['headless or pipe', { interactive: false }],
    ['ACP/SDK/IDE or dual-output protocol', { protocolMode: true }],
    ['whole-CLI sandbox', { sandbox: true }],
    ['inside sandbox', { env: { QWEN_TUI_RENDERER: 'opentui', SANDBOX: '1' } }],
    ['already Bun', { versions: { bun: '1.3.14', node: '24.3.0' } }],
    // 【補足】上の配列は「そもそも引き継ぐ必要がない」ケース（Ink レンダラー、非対話、ACP などの
    // プロトコルモード、サンドボックス、既に Bun 上など）。undefined（引き継がない）を返すこと。
  ])('does not hand off %s', (_name, override) => {
    const f = fixture();
    expect(selectNpmBunHandoff({ ...f.options, ...override })).toBeUndefined();
  });

  it.each(unavailableCases)(
    // 【補足】引き継げないケースでは、通常は undefined を返して Node.js のまま続行（フォールバック）し、
    // QWEN_TUI_RENDERER_STRICT=true のときは黙って妥協せず例外にすること。
    'falls back or fails strict for %s',
    (_name, override) => {
      const f = fixture();
      const options = {
        ...f.options,
        ...override,
        env: { ...f.options.env, ...override.env },
      };
      expect(selectNpmBunHandoff(options)).toBeUndefined();
      expect(() =>
        selectNpmBunHandoff({
          ...options,
          env: { ...options.env, QWEN_TUI_RENDERER_STRICT: 'true' },
        }),
      ).toThrow('OpenTUI npm Bun handoff unavailable');
    },
  );

  // 【補足】Node 26/27 で引き継げない場合、レンダラー選択 selectTuiRenderer() も OpenTUI ではなく
  // Ink を選ぶこと（両者の判断が食い違わないこと）、strict ではどちらも例外になることを確認する。
  // 【推測】この Node バージョンでは OpenTUI を Node 上で直接動かせないため、Bun が必須になる。
  for (const node of ['26.4.0', '27.0.0']) {
    it.each(unavailableCases)(
      `keeps Node ${node} out of OpenTUI when handoff is unavailable: %s`,
      (_name, override) => {
        const f = fixture();
        const options = {
          ...f.options,
          ...override,
          versions: { node },
          env: { ...f.options.env, ...override.env },
        };
        expect(selectNpmBunHandoff(options)).toBeUndefined();
        expect(
          selectTuiRenderer('opentui', options.versions, options.env).renderer,
        ).toBe('ink');
        const strictEnv = { ...options.env, QWEN_TUI_RENDERER_STRICT: 'true' };
        expect(() =>
          selectNpmBunHandoff({ ...options, env: strictEnv }),
        ).toThrow('OpenTUI npm Bun handoff unavailable');
        expect(() =>
          selectTuiRenderer('opentui', options.versions, strictEnv),
        ).toThrow('QWEN_TUI_RENDERER_STRICT');
      },
    );
  }

  it.each(['26.4.0', '27.0.0'])(
    // 【補足】Bun パッケージ自体が未インストールの場合も同様に Ink に落ちる。strict 時のメッセージは
    // 「optional dependency をインストールせよ」という対処法を示すもの。
    'keeps Node %s out of OpenTUI when its private Bun is missing',
    (node) => {
      const f = fixture();
      rmSync(f.dependency, { recursive: true });
      const options = { ...f.options, versions: { node } };
      expect(selectNpmBunHandoff(options)).toBeUndefined();
      expect(
        selectTuiRenderer('opentui', options.versions, options.env).renderer,
      ).toBe('ink');
      const strictEnv = { ...options.env, QWEN_TUI_RENDERER_STRICT: '1' };
      expect(() => selectNpmBunHandoff({ ...options, env: strictEnv })).toThrow(
        'install the published optional dependency',
      );
      expect(() =>
        selectTuiRenderer('opentui', options.versions, strictEnv),
      ).toThrow('QWEN_TUI_RENDERER_STRICT');
    },
  );

  // 【補足】process.report.getReport()（glibc/musl 判定に使える重い処理）を、
  // OpenTUI を使わない通常起動では呼ばないこと。起動時間を悪化させないため。
  it('does not probe the host report for an ordinary startup', () => {
    const report = vi.spyOn(process.report, 'getReport');
    const f = fixture();
    expect(
      selectNpmBunHandoff({
        ...f.options,
        glibc: undefined,
        platform: 'linux',
        env: {},
      }),
    ).toBeUndefined();
    expect(report).not.toHaveBeenCalled();
  });

  // 【補足】--expose-gc だけは許可リストにあり、引き継ぎを妨げないこと。
  it('accepts expose-gc without forwarding arbitrary Node flags', () => {
    const f = fixture();
    expect(
      selectNpmBunHandoff({ ...f.options, execArgv: ['--expose-gc'] })
        ?.interpreter.runtime,
    ).toBe('bun');
  });

  it.each(['missing', 'wrong version', 'wrong name', 'unpinned'])(
    // 【補足】Bun パッケージが無い・バージョン違い・名前違い・バージョンが固定されていない（^1.3.14）
    // 場合は信頼できないので使わないこと。改ざんや想定外のバイナリ実行を防ぐ。
    'rejects an optional runtime that is %s',
    (problem) => {
      const f = fixture();
      if (problem === 'missing') rmSync(f.dependency, { recursive: true });
      if (problem === 'wrong version' || problem === 'wrong name') {
        file(
          join(f.dependency, 'package.json'),
          JSON.stringify({
            name: problem === 'wrong name' ? '@other/bun' : f.name,
            version: problem === 'wrong version' ? '1.4.0' : '1.3.14',
          }),
        );
      }
      if (problem === 'unpinned') {
        file(
          join(f.root, 'package.json'),
          JSON.stringify({
            ...f.manifest,
            optionalDependencies: { [f.name]: '^1.3.14' },
          }),
        );
      }
      expect(selectNpmBunHandoff(f.options)).toBeUndefined();
      expect(() =>
        selectNpmBunHandoff({
          ...f.options,
          env: { ...f.options.env, QWEN_TUI_RENDERER_STRICT: '1' },
        }),
      ).toThrow('install the published optional dependency');
    },
  );

  // 【補足】実行権限の無い bun は使わないこと（Windows には実行ビットが無いのでスキップ）。
  it.skipIf(process.platform === 'win32')(
    'rejects a non-executable private runtime',
    () => {
      const f = fixture();
      chmodSync(f.bun, 0o644);
      expect(selectNpmBunHandoff(f.options)).toBeUndefined();
    },
  );

  // 【補足】qwen-code のインストール位置より上位の node_modules にある Bun を拾わないこと
  // （別プロジェクトの依存を誤って実行しないため）。
  it('does not use a dependency found above this installation', () => {
    const f = fixture();
    const nestedRoot = join(
      f.outer,
      'project',
      'node_modules',
      '@qwen-code',
      'qwen-code',
    );
    file(join(nestedRoot, 'package.json'), JSON.stringify(f.manifest));
    const script = file(join(nestedRoot, 'cli.js'));
    expect(selectNpmBunHandoff({ ...f.options, script })).toBeUndefined();
  });

  // 【補足】ソースのビルド出力（dist）やスタンドアロン版の配置は npm インストールとみなさず、
  // strict 指定でも例外にならず undefined を返すこと。
  it('does not turn source or standalone layouts into npm installs', () => {
    const f = fixture();
    for (const suffix of ['dist', 'standalone/lib']) {
      const root = join(f.outer, suffix);
      file(join(root, 'package.json'), JSON.stringify(f.manifest));
      const script = file(join(root, 'cli.js'));
      expect(
        selectNpmBunHandoff({
          ...f.options,
          script,
          env: { ...f.options.env, QWEN_TUI_RENDERER_STRICT: '1' },
        }),
      ).toBeUndefined();
    }
  });
});

// 【補足】Bun に引き継いだ後のプロセスで、npm 実行用の Node.js パスを正しく求められるかを検証するグループ。
describe('npm interpreter identity', () => {
  // 【補足】Bun 上で起動した状態を再現するヘルパー。execPath / argv / versions.bun を偽装し、
  // NPM_RUNTIME_CONTEXT を設定してから vi.resetModules() でモジュールを読み直す。
  // npm-runtime.ts は読み込み時（boot 時）に一度だけ Node パスを確定するため、読み直しが必要。
  async function bootBun(context: string, f: ReturnType<typeof fixture>) {
    process.execPath = f.bun;
    process.argv = [f.bun, f.script];
    Object.defineProperty(process, 'versions', {
      value: { ...process.versions, bun: '1.3.14' },
      configurable: true,
    });
    vi.stubEnv(NPM_RUNTIME_CONTEXT, context);
    vi.resetModules();
    return import('./npm-runtime.js');
  }

  // 【補足】起動後に環境変数が書き換えられても、起動時に確定した元の Node パスを返し続けること。
  // また execPath / argv は Bun のまま変更しない（アプリの自己認識を壊さない）こと。
  it('captures original Node before env changes and keeps application identity intact', async () => {
    const f = fixture();
    const childEnv = selectNpmBunHandoff(f.options)!.childEnv;
    const runtime = await bootBun(childEnv[NPM_RUNTIME_CONTEXT]!, f);
    expect(runtime.getNpmNodePath()).toBe(realpathSync(originalExecPath));
    process.env[NPM_RUNTIME_CONTEXT] = JSON.stringify({
      node: f.bun,
      bun: f.bun,
      cli: f.script,
    });
    expect(runtime.getNpmNodePath()).toBe(realpathSync(originalExecPath));
    expect(process.execPath).toBe(f.bun);
    expect(process.argv[1]).toBe(f.script);
  });

  // 【補足】元の Node.js が削除されていても、そのパスを返す（Bun で npm を動かすような
  // 暗黙の切り替えをしない）こと。
  it('keeps a removed original Node path so npm cannot silently switch to Bun', async () => {
    const f = fixture();
    const removedNode = join(f.outer, 'removed-node');
    const runtime = await bootBun(
      JSON.stringify({
        node: removedNode,
        cli: realpathSync(f.script),
        bun: realpathSync(f.bun),
      }),
      f,
    );
    expect(runtime.getNpmNodePath()).toBe(removedNode);
  });

  it.each(['malformed', 'different CLI', 'different Bun'])(
    // 【補足】NPM_RUNTIME_CONTEXT が壊れている・CLI や Bun のパスが現在のプロセスと一致しない場合は
    // 信用せず、現在の実行ファイル（Bun）を返すこと。
    'does not accept %s context',
    async (problem) => {
      const f = fixture();
      const context = {
        node: originalExecPath,
        cli:
          problem === 'different CLI'
            ? join(f.outer, 'other.js')
            : realpathSync(f.script),
        bun:
          problem === 'different Bun' ? originalExecPath : realpathSync(f.bun),
      };
      const runtime = await bootBun(
        problem === 'malformed' ? 'invalid' : JSON.stringify(context),
        f,
      );
      expect(runtime.getNpmNodePath()).toBe(f.bun);
    },
  );
});

// 【補足】isInteractiveInvocation(args, tty) の判定表。[引数, TTY かどうか, 期待値] の組で、
// -p/--prompt や query 指定は非対話、-i/--prompt-interactive 指定は TTY なら対話になることを確認する。
describe('shared interactive mode', () => {
  it.each([
    [{}, true, true],
    [{}, false, false],
    [{ query: 'hello' }, true, false],
    [{ prompt: 'hello' }, true, false],
    [{ promptInteractive: 'hello' }, true, true],
    [{ prompt: 'hello', promptInteractive: 'continue' }, true, true],
    [{ promptInteractive: '' }, false, false],
  ] as const)(
    'matches configuration for %j / tty=%s',
    (args, tty, expected) => {
      expect(isInteractiveInvocation(args, tty)).toBe(expected);
    },
  );
});
