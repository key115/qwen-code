/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: environment-generators.ts の getEnvironmentAttachments() のテスト。
// environment 添付は「作業ディレクトリ・追加ディレクトリ・Git リポジトリか・worktree か・シェル」などの
// 環境情報をモデルに伝えるもので、初回はフル版（# Environment）、以降は前回告知から変わった項目だけを
// 差分（changes、# Environment update）として送る。前回告知の基準（baseline）は ctx の内部状態ではなく
// 会話履歴（messages）中の過去の添付から復元するため、再開・巻き戻し・圧縮・フォークでも正しく動くかを検証する。
// 実ファイルシステム上に一時ディレクトリを作り、Shell のカレントディレクトリ（cwd）を実際に移動させて確かめる。
// 本番では attachments/get-attachments.ts の getAttachmentMessages() から呼ばれる。
//
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { Message } from '../../protocol/transcript/message.js';
import { normalizeMessagesForAPI } from '../../protocol/provider/request-converter.js';
import { createPromptRenderInputs } from '../../prompts/render-inputs.js';
import { SystemPromptAssembler } from '../../prompts/system-prompt-assembler.js';
import {
  GitMetadataProbeTimeoutError,
  findGitRootAsync,
  resolveGitRepositoryLayout,
} from '../../utils/gitUtils.js';
import {
  getCwd,
  initializeShellSession,
  runWithCwdOverride,
  runWithShellSession,
  setCwd,
} from '../../utils/Shell.js';
import { WorkspaceContext } from '../../utils/workspaceContext.js';
import {
  createAttachmentContext,
  getAttachmentMessages,
} from '../get-attachments.js';
import { createAttachmentMessage } from '../factory.js';
import { normalizeAttachmentsForAPI } from '../normalize.js';
import { restoreAttachmentTranscriptState } from '../transcript-state.js';
import type { AttachmentToolUseContext } from '../types.js';
import { getEnvironmentAttachments } from './environment-generators.js';

// 【補足】Git の判定関数 2 つだけをモック（vi.fn()）に差し替え、それ以外は本物を使う部分モック。
// importOriginal で元モジュールを読み込み、スプレッド構文 `...` で残りのエクスポートをそのまま残す。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される点に注意。
vi.mock('../../utils/gitUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/gitUtils.js')>()),
  resolveGitRepositoryLayout: vi.fn(),
  findGitRootAsync: vi.fn(),
}));

// 【補足】ユーザーメッセージの本文を文字列として取り出すヘルパー。content は文字列か
// ブロック配列（テキスト・画像など）のどちらかなので、配列ならテキストブロックだけを連結する。
function userText(message: ModelStreamUserMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('');
}

describe('environment attachments', () => {
  let root: string;
  let child: string;
  let other: string;
  let ctx: AttachmentToolUseContext;
  let workspace: WorkspaceContext;

  // 【補足】各テストの前準備:
  // 1. OS の一時ディレクトリに root と、その下の child / other を作る（realpathSync で
  //    macOS の /var → /private/var のようなシンボリックリンクを解決し、パス比較を安定させる）。
  // 2. 添付コンテキストを作り、必要なメソッドだけを持つ Config のスタブを割り当てる。
  // 3. Shell セッションを初期化し（cwd = root）、Git 判定は既定で「Git ではない」（null）にする。
  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'environment-test-')),
    );
    child = path.join(root, 'child');
    other = path.join(root, 'other');
    mkdirSync(child);
    mkdirSync(other);
    workspace = new WorkspaceContext(root);
    ctx = createAttachmentContext(root);
    ctx.config = {
      getTargetDir: () => root,
      getWorkingDir: () => root,
      getWorkspaceContext: () => workspace,
      getGoalManager: () => undefined,
      getLanguage: () => undefined,
      isAsyncUserInteractionEnabled: () => false,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    } as unknown as Config;
    initializeShellSession(ctx.config, root);
    vi.mocked(resolveGitRepositoryLayout).mockReset().mockResolvedValue(null);
    vi.mocked(findGitRootAsync).mockReset().mockResolvedValue(null);
  });

  // 【補足】vi.stubEnv で書き換えた環境変数を戻し、一時ディレクトリを削除してテスト間の干渉を防ぐ。
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】環境添付を生成し、会話履歴に積める添付メッセージに変換するヘルパー。
  // 戻り値を次回呼び出しの messages に渡すと「モデルに届いた（delivered）」扱いになる。
  const announce = async (
    context: AttachmentToolUseContext,
    messages: Message[] = [],
  ) =>
    (await getEnvironmentAttachments(context, messages)).map(
      createAttachmentMessage,
    );

  // 【補足】そのセッションの Shell 上で cd したことにする（ユーザー/エージェントがシェルで移動した状況の再現）。
  function cd(directory: string) {
    runWithShellSession(ctx.config!, () => setCwd(directory));
  }

  // 【補足】シンボリックリンク経由のワークスペースでも、モックではなく本物の Git 判定で
  // Git リポジトリと認識できることを確認する。実際に git init し、リンクのパス（alias）のまま
  // findGitRootAsync が 1 回だけ、例外を投げるモード（throwOnError: true）で呼ばれることも検証する。
  it('detects Git from the real probe for a symlink workspace', async () => {
    const { symlink } = await import('node:fs/promises');
    const { execFileSync } = await import('node:child_process');
    const actual = await vi.importActual<typeof import('../../utils/gitUtils.js')>('../../utils/gitUtils.js');
    execFileSync('git', ['init', '--quiet', child], { env: actual.createGitCommandEnv() });
    const nested = path.join(child, 'src');
    const alias = path.join(root, 'workspace-alias');
    mkdirSync(nested);
    await symlink(nested, alias, process.platform === 'win32' ? 'junction' : 'dir');
    Object.assign(ctx.config!, { getTargetDir: () => alias });
    initializeShellSession(ctx.config!, alias);
    vi.mocked(findGitRootAsync).mockImplementation(actual.findGitRootAsync);
    const [attachment] = await getEnvironmentAttachments(ctx);
    expect(attachment.snapshot.isGitRepo).toBe(true);
    expect(findGitRootAsync).toHaveBeenCalledExactlyOnceWith(alias, { throwOnError: true });
  });

  // 【補足】Git 判定がタイムアウトや権限エラー（EACCES）で失敗しても添付生成全体は止めず、
  // 「Git ではない」として環境添付を出し続ける（フォールバック）ことを確認する。
  // it.each は配列の各要素で同じテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  it.each([
    new GitMetadataProbeTimeoutError(2000),
    Object.assign(new Error('denied'), { code: 'EACCES' }),
  ])('preserves the environment attachment fallback on %s', async (error) => {
    vi.mocked(findGitRootAsync).mockRejectedValue(error);
    const [attachment] = await getEnvironmentAttachments(ctx);
    expect(attachment.snapshot.isGitRepo).toBe(false);
    expect(findGitRootAsync).toHaveBeenCalledOnce();
  });

  // 【補足】一度 Git/worktree と判定できたら、その後の一時的な I/O エラーやタイムアウトで
  // 「Git ではなくなった」と誤って通知しないこと。判定結果はキャッシュされ、Git 判定関数は 1 回しか呼ばれない。
  it('keeps a successful Git/worktree discovery across later transient probe failures', async () => {
    vi.mocked(findGitRootAsync).mockResolvedValue(root);
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue({
      isWorktree: true,
    } as NonNullable<Awaited<ReturnType<typeof resolveGitRepositoryLayout>>>);
    const history = await announce(ctx);
    vi.mocked(findGitRootAsync).mockRejectedValue(new Error('late I/O error'));
    vi.mocked(resolveGitRepositoryLayout).mockRejectedValue(
      new GitMetadataProbeTimeoutError(2000),
    );
    expect(await announce(ctx, history)).toEqual([]);
    expect(findGitRootAsync).toHaveBeenCalledOnce();
    expect(resolveGitRepositoryLayout).toHaveBeenCalledOnce();
    const [restored] = await getEnvironmentAttachments(ctx);
    expect(restored.snapshot).toMatchObject({
      isGitRepo: true,
      isWorktree: true,
    });
  });

  // 【補足】worktree のメタデータ（commondir）が読めなくても、Git リポジトリである判定には影響しないこと。
  it('keeps Git detection independent of unreadable worktree metadata', async () => {
    vi.mocked(findGitRootAsync).mockResolvedValue(root);
    vi.mocked(resolveGitRepositoryLayout).mockRejectedValue(
      new Error('commondir unavailable'),
    );
    const [attachment] = await getEnvironmentAttachments(ctx);
    expect(attachment.snapshot).toMatchObject({
      isGitRepo: true,
      isWorktree: false,
    });
  });

  // 【補足】設定上の worktree 状態（getWorktreeSettings）は Git 判定とは独立に isWorktree へ反映され、
  // 設定が消えたら isWorktree の変化として差分通知されることを確認する。
  it('honors active worktree state independently of Git discovery and observes leaving it', async () => {
    const settings = vi.fn().mockReturnValue({ path: root, hookBased: true });
    Object.assign(ctx.config!, { getWorktreeSettings: settings });
    vi.mocked(findGitRootAsync).mockRejectedValue(new Error('unavailable'));
    const history = await announce(ctx);
    expect(history[0].attachment).toMatchObject({
      snapshot: { isGitRepo: false, isWorktree: true },
    });
    settings.mockReturnValue(undefined);
    const [left] = await getEnvironmentAttachments(ctx, history);
    expect(left.changes).toEqual([{ field: 'isWorktree' }]);
  });

  // 【補足】基本動作の確認:
  // 1. 初回はフル版（changes 無し）で、API 用に変換すると '# Environment' 見出しになる。
  // 2. 履歴に載せずに再度呼ぶ（＝前回分が未配信）とフル版をもう一度出す（未配信の候補を再送）。
  // 3. 前回分を履歴として渡すと、変化が無いので何も出さない（重複通知の抑制）。
  it('sends a full baseline, retries undelivered candidates, and suppresses unchanged announcements', async () => {
    const first = await announce(ctx);
    expect(first).toHaveLength(1);
    expect(first[0].attachment).toMatchObject({
      type: 'environment',
      snapshot: { workingDirectory: root, additionalWorkingDirectories: [] },
    });
    expect(first[0].attachment).not.toHaveProperty('changes');
    expect(normalizeAttachmentsForAPI(first)[0].content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('# Environment\n'),
    });
    expect(await announce(ctx)).toHaveLength(1);
    expect(await announce(ctx, first)).toEqual([]);
  });

  // 【補足】システムプロンプト（full/lean どちらのバンドルでも）には環境情報を含めず、
  // 初回の添付だけで 1 回だけ伝えることを確認する。実際にシステムプロンプトを組み立て、
  // リクエスト全体（system + messages）の JSON に '# Environment' が 1 回だけ現れることを数える。
  // 二重に書くとトークンの無駄になり、内容が食い違うとモデルが混乱するため。
  it.each(['full', 'lean'] as const)(
    'sends the initial environment only in attachments with the %s system prompt',
    async (bundle) => {
      const renderInputs = createPromptRenderInputs(
        {
          config: ctx.config,
          toolRegistry: { getAllToolNames: () => [] },
        } as unknown as AgentLoopContext,
        'default',
        'sdk',
        { owner: 'none' },
      );
      const system = await new SystemPromptAssembler({
        sessionId: `environment-${bundle}`,
      }).build({
        source: 'default',
        bundle,
        surface: 'sdk',
        enabledSectionGates: [],
        renderInputs,
      });
      const initial = await getAttachmentMessages(
        'start',
        ctx,
        [],
        null,
        { skipSkillDiscovery: true },
        undefined,
        undefined,
        [],
      );
      const systemText = system.join('\n\n');
      const request = JSON.stringify({
        system,
        messages: normalizeMessagesForAPI(initial),
      });
      expect(systemText).not.toContain('# Environment');
      expect(systemText).not.toContain('Primary working directory:');
      expect(request.match(/# Environment/g)).toHaveLength(1);
      expect(request.match(/Primary working directory:/g)).toHaveLength(1);
      expect(request).toContain(JSON.stringify(root).slice(1, -1));
    },
  );
// 【補足】差分の比較元は「最後にモデルへ届いた告知」であり、Config の作業ディレクトリや
// 未配信の候補スナップショットではないことを確認する:
// 1. child へ移動して差分を作るが履歴には載せない（未配信）。
// 2. other へ移動すると、比較元は依然 root（child ではない）なので from: root になる。
// 3. その差分を履歴に載せた後は変化なし → 空。root に戻ると from: other の差分が出る。
// ctx.cwd や Config.getWorkingDir() は変化しない（ライブな Shell の cwd を見ている）ことも検証する。

  it('diffs live Shell cwd against the last announced directory, not Config or candidate snapshots', async () => {
    const history = await announce(ctx);
    cd(child);
    const [undelivered] = await getEnvironmentAttachments(ctx, history);
    expect(undelivered.changes).toEqual([
      { field: 'workingDirectory', from: root },
    ]);
    cd(other);
    const [delivered] = await getEnvironmentAttachments(ctx, history);
    expect(delivered.changes).toEqual([
      { field: 'workingDirectory', from: root },
    ]);
    expect(delivered.snapshot.workingDirectory).toBe(other);
    expect(delivered.snapshot.additionalWorkingDirectories).toEqual([]);
    expect(ctx.cwd).toBe(root);
    expect(ctx.config!.getWorkingDir()).toBe(root);
    expect(userText(delivered.toUserMessages()[0])).toBe(
      `<system-reminder>\n# Environment update\n- Primary working directory: ${other} (was ${root})\n</system-reminder>`,
    );
    history.push(createAttachmentMessage(delivered));
    expect(await announce(ctx, history)).toEqual([]);
    cd(root);
    expect((await getEnvironmentAttachments(ctx, history))[0].changes).toEqual([
      { field: 'workingDirectory', from: other },
    ]);
  });

  // 【補足】次のリクエストまでに元の場所へ戻った一時的な移動（cd child → cd root）は通知しない。
  it('does not announce a transient directory change that returned before the next request', async () => {
    const history = await announce(ctx);
    cd(child);
    cd(root);
    expect(await announce(ctx, history)).toEqual([]);
  });

  // 【補足】履歴を JSON にシリアライズして復元しても（セッション再開 resume・巻き戻し rewind を想定）、
  // 基準が正しく復元され、余計な再告知をしないことを確認する。
  // restoreAttachmentTranscriptState() は保存済み履歴から添付の内部状態を組み立て直す関数。
  // 履歴を巻き戻した（history だけ渡す）場合は、巻き戻し先の基準との差分が出る。
  it('restores the baseline from serialized history for resume and rewind', async () => {
    const history = await announce(ctx);
    cd(child);
    const delta = await announce(ctx, history);
    const saved: Message[] = JSON.parse(JSON.stringify([...history, ...delta]));
    const restored = createAttachmentContext(root);
    restored.config = ctx.config;
    restoreAttachmentTranscriptState(restored, saved);
    expect(await announce(restored, saved)).toEqual([]);
    expect(
      (await getEnvironmentAttachments(restored, history))[0].changes,
    ).toEqual([{ field: 'workingDirectory', from: root }]);
    expect(normalizeMessagesForAPI(saved)).toEqual(
      normalizeMessagesForAPI([...history, ...delta]),
    );
  });
// 【補足】圧縮（compaction）で最初のフル版が履歴から消えたら、差分だけが残っていても
// フル版を再告知することを確認する。差分だけではモデルが全体像を知れないため。

  it('reannounces the full environment when compaction removes the baseline, even if a delta survives', async () => {
    const history = await announce(ctx);
    cd(child);
    const delta = await announce(ctx, history);
    for (const compacted of [[], delta]) {
      const [full] = await getEnvironmentAttachments(ctx, compacted);
      expect(full.changes).toBeUndefined();
      expect(full.snapshot.workingDirectory).toBe(child);
      expect(userText(full.toUserMessages()[0])).toContain('# Environment\n');
    }
  });
// 【補足】Git/worktree への出入りと追加ディレクトリの増減を差分として報告すること。
// 追加ディレクトリは集合として比較するので、順序が変わるだけ（setDirectories の並べ替え）では通知しない。
// 差分テキストに「worktree ではなくなった」「(was true)」などの説明が含まれることも確認する。

  it('reports Git/worktree transitions and additional directory additions/removals as sets', async () => {
    const history = await announce(ctx);
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue({
      isWorktree: true,
    } as NonNullable<Awaited<ReturnType<typeof resolveGitRepositoryLayout>>>);
    vi.mocked(findGitRootAsync).mockResolvedValue(child);
    cd(child);
    workspace.addDirectories([child, other]);
    const [entered] = await getEnvironmentAttachments(ctx, history);
    expect(entered.changes).toEqual([
      { field: 'workingDirectory', from: root },
      { field: 'isWorktree' },
      { field: 'isGitRepo' },
      {
        field: 'additionalWorkingDirectories',
        added: [child, other],
        removed: [],
      },
    ]);
    expect(userText(entered.toUserMessages()[0])).toContain(
      'This is a git worktree',
    );
    history.push(createAttachmentMessage(entered));
    workspace.setDirectories([other, root, child]);
    expect(await announce(ctx, history)).toEqual([]);
    workspace.setDirectories([root, other]);
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue(null);
    vi.mocked(findGitRootAsync).mockResolvedValue(null);
    cd(other);
    const [left] = await getEnvironmentAttachments(ctx, history);
    expect(left.changes).toEqual([
      { field: 'workingDirectory', from: child },
      { field: 'isWorktree' },
      { field: 'isGitRepo' },
      { field: 'additionalWorkingDirectories', added: [], removed: [child] },
    ]);
    const text = userText(left.toUserMessages()[0]);
    expect(text).toContain('no longer a git worktree');
    expect(text).toContain('Is a git repository: false (was true)');
    expect(text).toContain('Additional working directories removed:');
  });
// 【補足】シェル（$SHELL）が変わった場合は差分ではなくフル版を送り直すこと。
// vi.stubEnv はテスト中だけ環境変数を差し替える。

  it('sends a full environment when the shell changes', async () => {
    vi.stubEnv('SHELL', '/bin/bash');
    const history = await announce(ctx);
    vi.stubEnv('SHELL', '/bin/zsh');
    const [full] = await getEnvironmentAttachments(ctx, history);
    expect(full.changes).toBeUndefined();
    expect(full.snapshot.shell).toBe('/bin/zsh');
  });
// 【補足】セッション分離とフォークの確認:
// - 別セッション second の告知は、ctx 側で cd しても影響を受けない（Shell セッションが別）。
// - フォーク（isMainAgent: false のサブエージェント等）は親の履歴を引き継いで比較するので、
//   runWithCwdOverride で other を cwd にすると from: root の差分になる。
// - フォークの処理が親セッションの Shell cwd（child）を書き換えないことも確認する。

  it('isolates sessions and compares a fork against its inherited announcements', async () => {
    const history = await announce(ctx);
    const second = createAttachmentContext(other);
    second.config = {
      getTargetDir: () => other,
      getWorkspaceContext: () => new WorkspaceContext(other),
    } as unknown as Config;
    initializeShellSession(second.config, other);
    const secondHistory = await announce(second);
    cd(child);
    expect(await announce(second, secondHistory)).toEqual([]);
    const fork = createAttachmentContext(other, 'fork', { isMainAgent: false });
    fork.config = ctx.config;
    const [delta] = await runWithCwdOverride(other, () =>
      getEnvironmentAttachments(fork, history),
    );
    expect(delta.snapshot.workingDirectory).toBe(other);
    expect(delta.changes).toEqual([{ field: 'workingDirectory', from: root }]);
    expect(runWithShellSession(ctx.config!, getCwd)).toBe(child);
  });
// 【補足】履歴中の壊れた添付（スナップショット不正・空の差分）は API 変換時に捨てられ、
// 基準としても無視されて、新しいフル版を出し直すこと（壊れたデータに引きずられない）。

  it.each(['malformed snapshot', 'empty delta'])(
    'ignores %s during projection and establishes a fresh baseline',
    async (kind) => {
      const history = await announce(ctx);
      const invalid = JSON.parse(JSON.stringify(history[0]));
      if (kind === 'malformed snapshot') {
        invalid.attachment.snapshot.additionalWorkingDirectories = null;
      } else {
        invalid.attachment.changes = [];
      }
      expect(normalizeMessagesForAPI([invalid])).toEqual([]);
      const [full] = await getEnvironmentAttachments(ctx, [
        ...history,
        invalid,
      ]);
      expect(full.changes).toBeUndefined();
      expect(full.snapshot.workingDirectory).toBe(root);
    },
  // 【補足】実際の添付パイプライン getAttachmentMessages() 経由での結合的な確認。
  // 第 1 引数はユーザー入力（文字列 'start' なら人間のターン）で、null はツール実行後の続き（tool continuation）を表す。
  // どちらの経路でも環境添付は 1 件ずつ出て、変換後の内容に移動の差分が含まれ、
  // パイプラインが Shell の cwd を変更しないことを検証する。
  );

  it('uses the unified human-turn and tool-continuation pipeline without changing Shell cwd', async () => {
    const initial = await getAttachmentMessages(
      'start',
      ctx,
      [],
      null,
      { skipSkillDiscovery: true },
      undefined,
      undefined,
      [],
    );
    expect(
      initial.filter((message) => message.attachment.type === 'environment'),
    ).toHaveLength(1);
    cd(child);
    const delta = await getAttachmentMessages(
      null,
      ctx,
      [],
      null,
      { skipSkillDiscovery: true },
      undefined,
      undefined,
      initial,
    );
    expect(delta).toHaveLength(1);
    expect(delta[0].attachment.type).toBe('environment');
    const projected = normalizeMessagesForAPI([...initial, ...delta]);
    expect(JSON.stringify(projected)).toContain(
      JSON.stringify(`Primary working directory: ${child} (was ${root})`).slice(
        1,
        -1,
      ),
    );
    expect(runWithShellSession(ctx.config!, getCwd)).toBe(child);
    expect(
      await getAttachmentMessages(
        null,
        ctx,
        [],
        null,
        { skipSkillDiscovery: true },
        undefined,
        undefined,
        [...initial, ...delta],
      ),
    ).toEqual([]);
  });
});
