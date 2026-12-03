/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI slash-command registry against the ORIGINAL sources:
 *  - every dialog kind an original command can return is routed (the full
 *    `OpenDialogActionReturn['dialog']` union), matching the ink actions
 *  - the built-in route table covers exactly the commands registered by
 *    services/BuiltinCommandLoader.ts — names, aliases, and gates checked
 *    against the real loader output and command objects.
 *
 * 日本語
 * OpenTUI のスラッシュコマンド登録表を「オリジナルのソース」と突き合わせて検証する:
 *  - オリジナルのコマンドが返しうるすべてのダイアログ種別（`OpenDialogActionReturn['dialog']`
 *    ユニオン全体）がルーティングされ、ink 版のアクションと一致すること
 *  - 組み込みコマンドのルート表が services/BuiltinCommandLoader.ts の登録内容と過不足なく一致すること。
 *    名前・別名（alias）・ゲート（有効化条件）を、実際のローダー出力とコマンドオブジェクトで確認する。
 */

// 【補足】このファイルの役割:
// commands-registry.ts の 2 つの公開物をテストする。
//  1. routeDialogToOpenTui: コマンドが返した { type: 'dialog', dialog: 'theme' } のような要求を、
//     OpenTUI 側のダイアログ要求 { dialog: 'theme' } に変換する関数（commands-dispatch.ts から呼ばれる）。
//  2. OPEN_TUI_COMMAND_ROUTES / commandRouteFor: 組み込みコマンドの仕様表（名前・別名・結果種別・ゲート）。
// 新しいコマンドやダイアログが ink 側に追加されたのに OpenTUI 側の表を更新し忘れると、
// ここのテストが落ちて気付ける仕組みになっている。
// 実ローダー（slash-dispatch.ts の loadInteractiveCommands）を本物の Config の代わりにスタブで動かしている点に注意。

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import type { OpenDialogActionReturn } from '../commands/types.js';
import {
  commandRouteFor,
  OPEN_TUI_COMMAND_ROUTES,
  routeDialogToOpenTui,
  type InkDialogKind,
} from './commands-registry.js';
import { loadInteractiveCommands } from './slash-dispatch.js';

/**
 * Config stub with every BuiltinCommandLoader gate ON plus the checkpointing
 * flag the /restore factory needs — loading through it registers every
 * built-in command, so the route table can be checked by set equality
 * against the real loader output instead of a hand-maintained gate list.
 *
 * 日本語
 * BuiltinCommandLoader のゲート（機能フラグ）をすべて ON にし、さらに /restore の
 * ファクトリーが必要とするチェックポイント機能フラグも ON にした Config のスタブ。
 * これを使ってロードすると全組み込みコマンドが登録されるため、手で管理するゲート一覧ではなく、
 * 実際のローダー出力との集合比較でルート表を検証できる。
 *
 * 【補足】ローダーが呼ぶメソッドだけを持つ素のオブジェクトを `as unknown as Config` で
 * Config 型に見せかけている（TypeScript は構造的型付けなので、一度 unknown を経由すれば強制キャストできる）。
 * 足りないメソッドが呼ばれると実行時エラーになるので、ローダー側が新しいメソッドを使い始めたらここに追加が必要。
 */
function createAllGatesOnConfig(): Config {
  return {
    initialize: async () => {},
    getDisabledSlashCommands: () => [],
    setModelInvocableCommandsProvider: () => {},
    setModelInvocableCommandsExecutor: () => {},
    getBareMode: () => true,
    isWorkflowsEnabled: () => true,
    isManagedMemoryAvailable: () => true,
    getFolderTrust: () => true,
    getFolderTrustFeature: () => true,
    getFileCheckpointingEnabled: () => true,
    isLspEnabled: () => true,
    isCronEnabled: () => false,
    getMcpServers: () => ({}),
    getSkillManager: () => undefined,
    getDisabledSkillNames: () => new Set<string>(),
    getPermissionManager: () => undefined,
    getModel: () => undefined,
    getCliVersion: () => undefined,
    getProjectRoot: () => '/nonexistent-opentui-test-root',
  } as unknown as Config;
}

/** Every dialog kind from ui/commands/types.ts (checked exhaustively). （ui/commands/types.ts の全ダイアログ種別。網羅的に検証する） */
// 【補足】`readonly InkDialogKind[]` と型注釈しているため、ユニオンに存在しない文字列を書くとコンパイルエラーになる。
// 逆に新しい種別が追加された場合の漏れは型では検出できないので、追加時はこの配列も更新する必要がある。
const ALL_DIALOG_KINDS: readonly InkDialogKind[] = [
  'help',
  'arena_start',
  'arena_select',
  'arena_stop',
  'arena_status',
  'auth',
  'theme',
  'editor',
  'settings',
  'statusline',
  'memory',
  'model',
  'fast-model',
  'advisor-model',
  'voice-model',
  'vision-model',
  'compaction-model',
  'image-model',
  'subagent_create',
  'subagent_list',
  'skills_manage',
  'trust',
  'permissions',
  'approval-mode',
  'effort',
  'output-style',
  'resume',
  'delete',
  'branch',
  'extensions_manage',
  'hooks',
  'mcp',
  'rewind',
  'diff',
  'stats',
];

// 【補足】ダイアログ種別 → OpenTUI ダイアログ要求の変換が、ink 版の switch 文と同じ対応になっているかを検証する。
describe('routeDialogToOpenTui (ink dialog-switch parity)', () => {
  // 【補足】全種別（branch 以外）が何らかのダイアログに変換され、例外やエラー分岐に落ちないことを確認。
  it('routes every dialog kind; none falls through to the error case', () => {
    // 'branch' is the one exception: a host action both renderers intercept
    // before routing (asserted separately below).
    // 'branch' だけは例外: ルーティング前に両レンダラーが横取りして処理するホスト側アクション
    // （下のテストで個別に検証する）。
    const routable = ALL_DIALOG_KINDS.filter((d) => d !== 'branch');
    expect(routable).toHaveLength(ALL_DIALOG_KINDS.length - 1);
    for (const dialog of routable) {
      const request = routeDialogToOpenTui({
        type: 'dialog',
        dialog,
      } as OpenDialogActionReturn);
      expect(request).toBeTruthy();
      expect(request.dialog).toBeTruthy();
    }
  });

  it("throws on 'branch' — a host action that must never route to a dialog", () => {
    // If commands-dispatch ever drops its handleBranch interception, this
    // loud failure replaces a silently unrenderable dialog request.
    // もし commands-dispatch が handleBranch による横取りをやめてしまった場合、
    // 「描画できないダイアログ要求が黙って無視される」代わりに、ここで大きく失敗させる。
    // 【補足】toThrow(/host action/) は、投げられた例外メッセージが正規表現に一致することを確認する。
    expect(() =>
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'branch',
        name: 'wip',
      } as OpenDialogActionReturn),
    ).toThrow(/host action/);
  });

  it('maps each dialog kind onto its exact OpenTUI target', () => {
    // Pins the mapping itself, not just its existence: mis-routing one
    // dialog onto another (e.g. theme → settings) must fail here.
    // 対応先が「存在する」だけでなく、対応そのものを固定する: あるダイアログを
    // 別のダイアログへ誤ってルーティング（例: theme → settings）したらここで失敗する。
    // 【補足】配列の要素は [ink 種別, OpenTUI 側の dialog 名, 追加で付くフィールド（省略可）] のタプル。
    // 期待値は { dialog: target, ...extras } とスプレッド構文で組み立てている。
    const targets: Array<[InkDialogKind, string, object?]> = [
      ['help', 'help'],
      ['theme', 'theme'],
      ['editor', 'editor'],
      ['settings', 'settings'],
      ['statusline', 'statusline'],
      ['memory', 'memory'],
      // A command-opened auth dialog records its result; the boot auth-error
      // open does not (ink useAuth's openedViaCommandRef).
      // コマンドから開いた認証ダイアログは結果を記録するが、起動時の認証エラーで開いた場合は記録しない
      // （ink の useAuth にある openedViaCommandRef と同じ挙動）。
      ['auth', 'auth', { openedViaCommand: true }],
      ['trust', 'trust'],
      ['permissions', 'permissions'],
      ['approval-mode', 'approval-mode'],
      ['effort', 'effort'],
      ['output-style', 'output-style'],
      ['delete', 'delete'],
      ['resume', 'resume'],
      ['extensions_manage', 'extensions_manage'],
      ['hooks', 'hooks'],
      ['mcp', 'mcp'],
      ['rewind', 'rewind'],
      ['diff', 'diff'],
      ['stats', 'stats'],
    ];
    for (const [dialog, target, extras] of targets) {
      expect(
        routeDialogToOpenTui({
          type: 'dialog',
          dialog,
        } as OpenDialogActionReturn),
      ).toEqual({ dialog: target, ...extras });
    }
  });

  // 【補足】/model, /fast-model など 7 種類のモデル系ダイアログは、すべて単一の 'model' ダイアログに集約され、
  // どのモデル設定を変更するかは mode（primary/fast/...）で区別されることを確認。
  it('maps the model family onto the model dialog with the ink mode', () => {
    const cases: Array<[InkDialogKind, string]> = [
      ['model', 'primary'],
      ['fast-model', 'fast'],
      ['advisor-model', 'advisor'],
      ['voice-model', 'voice'],
      ['vision-model', 'vision'],
      ['compaction-model', 'compaction'],
      ['image-model', 'image'],
    ];
    for (const [dialog, mode] of cases) {
      const request = routeDialogToOpenTui({
        type: 'dialog',
        dialog,
      } as OpenDialogActionReturn);
      expect(request).toEqual({ dialog: 'model', mode });
    }
  });

  // 【補足】設定の保存先スコープ（workspace など）がダイアログ要求に引き継がれることを確認。
  it('carries persistScope for the model dialogs like openModelDialog', () => {
    expect(
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'model',
        persistScope: 'workspace',
      } as OpenDialogActionReturn),
    ).toEqual({ dialog: 'model', mode: 'primary', persistScope: 'workspace' });
  });

  // 【補足】arena（複数モデル/エージェントの比較実行機能）の 4 ダイアログが 'arena' + mode に集約されることを確認。
  it('maps the arena dialogs onto the arena dialog modes', () => {
    expect(
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'arena_start',
      } as OpenDialogActionReturn),
    ).toEqual({ dialog: 'arena', mode: 'start' });
    expect(
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'arena_select',
      } as OpenDialogActionReturn),
    ).toEqual({ dialog: 'arena', mode: 'select' });
    expect(
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'arena_stop',
      } as OpenDialogActionReturn),
    ).toEqual({ dialog: 'arena', mode: 'stop' });
    expect(
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'arena_status',
      } as OpenDialogActionReturn),
    ).toEqual({ dialog: 'arena', mode: 'status' });
  });

  // 【補足】/resume の検索結果（matchedSessions）は、指定されたときだけ要求に含まれることを確認。
  it('keeps resume matchedSessions payloads', () => {
    expect(
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'resume',
      } as OpenDialogActionReturn),
    ).toEqual({ dialog: 'resume' });
    expect(
      routeDialogToOpenTui({
        type: 'dialog',
        dialog: 'resume',
        matchedSessions: [],
      } as OpenDialogActionReturn),
    ).toEqual({ dialog: 'resume', matchedSessions: [] });
  });
});

// 【補足】組み込みコマンドの仕様表が、実際に登録されるコマンドと一致しているかを検証する。
describe('OPEN_TUI_COMMAND_ROUTES (built-in registry parity)', () => {
  // 【補足】vi.stubEnv で書き換えた環境変数を各テスト後に元へ戻し、テスト間の干渉を防ぐ。
  afterEach(() => vi.unstubAllEnvs());
  // 【補足】同じコマンド名が二重登録されていないこと（Set にするとサイズが減るかで判定）。
  it('has unique canonical names with no duplicate routes', () => {
    const names = OPEN_TUI_COMMAND_ROUTES.map((route) => route.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('covers exactly the commands the original loader registers', async () => {
    // Load with every gate ON plus the checkpointing flag the /restore
    // factory needs: every built-in registers, so route table and loader
    // output must be equal as sets — no hand-maintained gate list, no
    // escape hatches.
    // 全ゲート ON + /restore のファクトリーが必要とするチェックポイントフラグ ON でロードする:
    // すべての組み込みコマンドが登録されるので、ルート表とローダー出力は集合として等しくなければならない。
    // 手で管理するゲート一覧も、例外扱いの抜け道も設けない。
    // 【補足】DEV=true にすると開発者向けコマンドも登録される。両方向（ロード済み⊆ルート表、ルート表⊆ロード済み）を
    // チェックして集合の一致を確かめている。末尾の 30000 はテストのタイムアウト（ミリ秒）。
    vi.stubEnv('DEV', true);
    process.env['DEV'] = 'true';
    const loaded = await loadInteractiveCommands(createAllGatesOnConfig());
    const builtins = loaded.filter((cmd) => cmd.source === 'builtin-command');
    expect(builtins.length).toBeGreaterThan(0);

    const loadedNames = new Set(builtins.map((cmd) => cmd.name));
    const routeNames = new Set(OPEN_TUI_COMMAND_ROUTES.map((r) => r.name));

    for (const name of loadedNames) {
      expect(routeNames.has(name), `missing route for /${name}`).toBe(true);
    }
    for (const name of routeNames) {
      expect(
        loadedNames.has(name),
        `route /${name} is not a registered built-in`,
      ).toBe(true);
    }
    expect(routeNames.has('restore')).toBe(true);
  }, 30000);

  it('gated routes are genuinely gated — absent from a gates-off load', async () => {
    // A route claiming gatedBy must NOT register when the gates are off;
    // a bogus gate on an always-registered command fails here because that
    // command IS present in the null-config load.
    // gatedBy（有効化条件）を宣言しているルートは、ゲートが OFF のときに登録されてはならない。
    // 常に登録されるコマンドに誤ってゲートを付けていると、config なし（null）でのロードでも
    // そのコマンドが存在するため、ここで失敗する。
    vi.stubEnv('DEV', false);
    const off = await loadInteractiveCommands(null);
    const offNames = new Set(
      off.filter((cmd) => cmd.source === 'builtin-command').map((c) => c.name),
    );
    const gatedRoutes = OPEN_TUI_COMMAND_ROUTES.filter((r) => r.gatedBy);
    expect(gatedRoutes.length).toBeGreaterThan(0);
    for (const route of gatedRoutes) {
      expect(
        offNames.has(route.name),
        `/${route.name} declares gatedBy but registers with gates off`,
      ).toBe(false);
    }
  }, 30000);

  // 【補足】/restore は config から生成されるファクトリー型コマンドなので、個別に生成して別名がルート表と一致するか確認する。
  // `as never` は最小限のスタブを任意の型に渡すための強制キャスト。
  it('matches the config-built /restore factory command', async () => {
    const { restoreCommand } = await import('../commands/restoreCommand.js');
    const config = {
      getFileCheckpointingEnabled: () => true,
    } as never;
    const restored = restoreCommand(config);
    expect(restored).not.toBeNull();
    const route = commandRouteFor(restored?.name ?? '');
    expect(restored?.name).toBe('restore');
    expect(route, 'no route for /restore').toBeTruthy();
    expect([...(route?.altNames ?? [])].sort()).toEqual(
      [...(restored?.altNames ?? [])].sort(),
    );
  });

  // 【補足】すべての組み込みコマンドについて、ルート表の別名（altNames）が実コマンドの別名と一致することを確認。
  it('matches the real commands’ aliases', async () => {
    vi.stubEnv('DEV', true);
    process.env['DEV'] = 'true';
    const loaded = await loadInteractiveCommands(createAllGatesOnConfig());
    const builtins = loaded.filter((cmd) => cmd.source === 'builtin-command');
    for (const cmd of builtins) {
      const route = commandRouteFor(cmd.name);
      expect(route, `no route for /${cmd.name}`).toBeTruthy();
      expect([...(route?.altNames ?? [])].sort()).toEqual(
        [...(cmd.altNames ?? [])].sort(),
      );
    }
  }, 30000);

  // 【補足】ルート表に書かれたダイアログ名が、実在するダイアログ種別だけであること（タイプミス検出）。
  it('only lists dialog kinds that exist in the original union', () => {
    const known = new Set<string>(ALL_DIALOG_KINDS);
    for (const route of OPEN_TUI_COMMAND_ROUTES) {
      for (const dialog of route.dialogs ?? []) {
        expect(known.has(dialog)).toBe(true);
      }
    }
  });

  // 【補足】ダイアログを開くコマンドは、結果種別にも 'dialog' を含めていること（表の内部整合性チェック）。
  it('every command that opens a dialog declares the dialog result kind', () => {
    const dialogRoutes = OPEN_TUI_COMMAND_ROUTES.filter(
      (route) => (route.dialogs?.length ?? 0) > 0,
    );
    expect(dialogRoutes.length).toBeGreaterThan(0);
    for (const route of dialogRoutes) {
      expect(route.results).toContain('dialog');
    }
  });

  // 【補足】主要コマンドについて、返しうる結果種別（message / dialog / submit_prompt など）を具体的に抜き取り検査する。
  // submit_prompt は「コマンドが LLM へプロンプトを送る」、confirm_action は「ユーザー確認を挟む」結果を表す。
  it('spot-checks the headline commands from the parity list', () => {
    const expectations: Array<[string, readonly string[]]> = [
      ['help', ['dialog']],
      ['clear', ['message']],
      ['quit', ['quit']],
      ['config', ['message']],
      ['theme', ['dialog', 'message']],
      ['model', ['dialog', 'message', 'submit_prompt']],
      ['auth', ['dialog', 'message']],
      ['permissions', ['dialog']],
      ['compress', ['message', 'stream_messages']],
      ['context', ['message']],
      ['memory', ['dialog', 'message']],
      ['resume', ['dialog', 'message']],
      ['rewind', ['dialog']],
      ['fork', ['message']],
      ['diff', ['dialog', 'message']],
      ['export', ['message']],
      ['copy', ['message']],
      ['stats', ['dialog', 'message']],
      ['doctor', ['message']],
      ['skills', ['dialog', 'message']],
      ['extensions', ['dialog', 'message']],
      ['mcp', ['dialog', 'message']],
      ['plan', ['message', 'submit_prompt']],
      ['effort', ['dialog', 'message']],
      ['language', ['message']],
      ['vim', ['message']],
      ['settings', ['dialog']],
      ['history', ['message']],
      ['restore', ['message', 'tool']],
      ['setup-github', ['tool']],
      ['goal', ['goal_control', 'message']],
      ['cd', ['confirm_action', 'message']],
      ['init', ['confirm_action', 'message', 'submit_prompt']],
    ];
    for (const [name, results] of expectations) {
      const route = commandRouteFor(name);
      expect(route, `no route for /${name}`).toBeTruthy();
      expect([...(route?.results ?? [])].sort()).toEqual([...results].sort());
    }
  });
});
