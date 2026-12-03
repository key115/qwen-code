/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { LocalExecutionEnvironment } from '../services/local-execution-environment.js';
import { createExecutionWorkerEnvironment } from '../services/execution-worker.js';
import { EditTool } from './edit.js';
import { wrapExecutionTool } from './execution-tool.js';
import { isModifiableDeclarativeTool } from './modifiable-tool.js';
import { NotebookEditTool } from './notebook-edit.js';
import { ReadFileTool } from './read-file.js';
import { WriteFileTool } from './write-file.js';
import { ToolNames } from './tool-names.js';
import { ToolConfirmationOutcome, type AnyDeclarativeTool } from './tools.js';

// 【補足】このファイルの役割: wrapExecutionTool()（execution-tool.ts）が作る「ファサード（facade）」ツールの
// 単体テスト。ファサードは read_file / write_file / edit 等の通常ツールの見た目（名前・スキーマ）を保ったまま、
// 実処理を ExecutionEnvironment（コンテナ・SSH・ワーカープロセス等の別実行環境）に委譲する。
// 環境側では prepare → permission → confirm → execute → release というライフサイクルで呼び出しを管理する。
// 主な検証観点:
//  - 権限フックやプランモードで引数が後から変わったら、新しい id で再 prepare し、古い準備を release する
//  - 引数が変わらなければ prepare は 1 回だけ（キー順序の違いは同一とみなす）
//  - ホスト側の build やファイルシステムを一切使わないこと（隔離の保証）
//  - 中断（abort）や release 時に保留中の prepare/permission を確実にキャンセルし、release は 1 回だけ
//  - エディタで修正して承認（ModifyWithEditor）した内容の扱い
//  - リモート結果からホストのパスやモデル上書き等の制御情報を取り除くこと
// 実環境として LocalExecutionEnvironment（同一プロセス内の実装）や execution-worker（別プロセス）を使う。

describe('execution tool facade', () => {
  let workspace: string;
  let config: Config;
  let environment: LocalExecutionEnvironment;
  const signal = new AbortController().signal;

  // 【補足】一時ワークスペースを作り、ホスト側 Config と、実行環境用の別 Config を持つ
  // LocalExecutionEnvironment を用意する（ホストと環境の状態が混ざらないことを確かめるため別インスタンス）。
  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'execution-tool-'));
    const options = {
      targetDir: workspace,
      cwd: workspace,
      debugMode: false,
      telemetry: { enabled: false },
      deferTelemetryInitialization: true,
    };
    config = new Config(options);
    environment = new LocalExecutionEnvironment(new Config(options));
  });

  afterEach(async () => {
    await environment.dispose();
    await rm(workspace, { recursive: true, force: true });
  });

  // 【補足】テスト用ヘルパー: wrap はツールをファサード化（既定は read_file）、run は file_path を渡して実行、
  // writeWorkspaceFile はワークスペースにファイルを作ってパスを返す。
  const wrap = (tool: AnyDeclarativeTool = new ReadFileTool(config)) =>
    wrapExecutionTool(tool, environment, config);

  const run = (facade: AnyDeclarativeTool, file: string) =>
    facade.build({ file_path: file }).execute(signal);

  const writeWorkspaceFile = async (name: string, content: string) => {
    const file = path.join(workspace, name);
    await writeFile(file, content);
    return file;
  };

  /** Stays pending until `signal` aborts (later), then rejects with its reason. （signal が中断されるまで保留し、中断されたらその理由で reject する Promise を返す） */
  // 【補足】onReject を渡すと reject 関数を外に取り出せるので、テスト側から任意のタイミングで失敗させられる。
  const pendingUntilAbort = (
    signal: AbortSignal,
    onReject?: (reject: (error: Error) => void) => void,
  ) =>
    new Promise<never>((_resolve, reject) => {
      onReject?.(reject);
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    });

  // 【補足】getDefaultPermission で一度 prepare した後に引数が差し替えられた場合、execute は新しい引数で動き、
  //  1. prepare が新しい id でもう一度呼ばれる
  //  2. 最初の準備（first.id）は release される
  // ことを確認する。古い引数で実行されると、フックが書き換えた入力が無視されてしまう。
  it('runs the parameters a hook or plan mode changed after preparation', async () => {
    const original = await writeWorkspaceFile('original.txt', 'original\n');
    const updated = await writeWorkspaceFile('updated.txt', 'updated\n');
    const prepare = vi.spyOn(environment, 'prepare');
    const release = vi.spyOn(environment, 'release');
    const invocation = wrap().build({ file_path: original });
    expect(await invocation.getDefaultPermission(signal)).toBe('allow');
    const [[first]] = prepare.mock.calls;

    // As Session applies a permission hook's updated input.
    // Session が権限フックの更新後の入力を適用するのと同じように、params を直接差し替える。
    invocation.params = { file_path: updated };
    const result = await invocation.execute(signal);

    expect(result.llmContent).toContain('updated');
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare.mock.calls[1]![0]).toMatchObject({
      params: { file_path: updated },
    });
    expect(prepare.mock.calls[1]![0].id).not.toBe(first.id);
    expect(release).toHaveBeenCalledWith(first.id, expect.any(AbortSignal));
  });

  // 【補足】確認ダイアログ（getConfirmationDetails）の前に引数が変わった場合も、変更後の引数で確認・実行される。
  it('confirms the parameters that changed after preparation', async () => {
    const original = await writeWorkspaceFile('original.txt', 'original\n');
    const updated = await writeWorkspaceFile('updated.txt', 'updated\n');
    const prepare = vi.spyOn(environment, 'prepare');
    const invocation = wrap().build({ file_path: original });
    await invocation.getDefaultPermission(signal);
    // As plan mode adds a directory before it asks.
    // プランモードが確認前にディレクトリを追加するような変更を模している。
    invocation.params = { file_path: updated };
    await invocation.getConfirmationDetails(signal);
    expect(invocation.params).toMatchObject({ file_path: updated });
    const result = await invocation.execute(signal);
    expect(result.llmContent).toContain('updated');
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  // 【補足】スケジューラが付けた callId（モデルのツール呼び出し ID）は prepare 要求に callId として渡すが、
  // 環境との対応付けに使う id はファサード独自の UUID のままであることを確認する。
  it("prepares with the scheduler's call id the invocation carries", async () => {
    const file = await writeWorkspaceFile('call-id.txt', 'content\n');
    const prepare = vi.spyOn(environment, 'prepare');
    const invocation = wrap().build({ file_path: file }) as ReturnType<
      ReturnType<typeof wrap>['build']
    > & { setCallId(id: string): void };
    invocation.setCallId('model-call-1');
    await invocation.execute(signal);
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare.mock.calls[0]![0]).toMatchObject({
      callId: 'model-call-1',
    });
    // The environment-facing id stays the invocation's own.
    // 環境側に見せる id は invocation 自身のものを使い続ける。
    expect(prepare.mock.calls[0]![0].id).not.toBe('model-call-1');
  });

  it('prepares once when the parameters did not change', async () => {
    const file = await writeWorkspaceFile('same.txt', 'same\n');
    const prepare = vi.spyOn(environment, 'prepare');
    const invocation = wrap().build({ file_path: file });
    await invocation.getDefaultPermission(signal);
    // The same parameters in another key order.
    // キーの順序だけが違う同じ引数。安定化 JSON（stableJson）で比較するので「変更なし」と判定され、再 prepare されない。
    invocation.params = Object.fromEntries(
      Object.entries(invocation.params).reverse(),
    );
    expect(Object.keys(invocation.params)[0]).not.toBe('file_path');
    await invocation.execute(signal);
    expect(prepare).toHaveBeenCalledOnce();
  });

  it('prepares once for a call whose parameters never change', async () => {
    const file = await writeWorkspaceFile('same.txt', 'same\n');
    const prepare = vi.spyOn(environment, 'prepare');
    const invocation = wrap().build({ file_path: file });
    await invocation.getDefaultPermission(signal);
    await invocation.execute(signal);
    expect(prepare).toHaveBeenCalledOnce();
  });

  // 【補足】write_file の「書いた HTML 等をセッションのアーティファクトとして自動登録する」機能は、
  // 別プロセスの実行環境経由では使えない。ファサードはその旨を説明文で正直に伝え、
  // リモート結果には artifacts を付けない。一方でホスト側の元ツールの挙動や設定値は変えない
  // （artifactEnabled の true/false 両方で確認）。
  it.each([true, false])(
    'reports the container artifact limit without changing local registration (%s)',
    async (artifactEnabled) => {
      vi.spyOn(config, 'isRecordArtifactEnabled').mockReturnValue(
        artifactEnabled,
      );
      await environment.dispose();
      environment = createExecutionWorkerEnvironment({
        workspace,
        sessionId: 'artifact-test',
        truncateToolOutputLines: 100,
        fileReadCacheDisabled: false,
      });
      const original = new WriteFileTool(config);
      const facade = wrap(original);
      const content = '<h1>Report</h1>';
      const local = await original
        .build({ file_path: path.join(workspace, 'local.html'), content })
        .execute(signal);
      const remoteFile = path.join(workspace, 'remote.html');
      const remote = await facade
        .build({ file_path: remoteFile, content })
        .execute(signal);
      expect(local.error).toBeUndefined();
      expect(local.artifacts?.length ?? 0).toBe(artifactEnabled ? 1 : 0);
      expect(String(local.llmContent).includes('automatically recorded')).toBe(
        artifactEnabled,
      );
      expect(remote.error).toBeUndefined();
      expect(remote.llmContent).toContain('Successfully created');
      expect(remote.llmContent).not.toContain('automatically recorded');
      expect(remote.artifacts).toBeUndefined();
      expect(await readFile(remoteFile, 'utf8')).toBe(content);
      expect(facade.description).not.toContain(
        'automatically registered as session artifacts',
      );
      expect(facade.description).toContain(
        'Automatic session artifact registration is unavailable',
      );
      expect(facade.description).toContain('prior-read enforcement');
      expect(facade.schema.description).toBe(facade.description);
      expect(facade.schema.parametersJsonSchema).toEqual(
        original.schema.parametersJsonSchema,
      );
      expect(config.isRecordArtifactEnabled()).toBe(artifactEnabled);
    },
  );

  // 【補足】ファサードはスキーマ・出力上限・自動承認用分類器入力（toAutoClassifierInput）を元ツールと同じに保つが、
  // 元ツールの build やホストのファイルシステムサービスは絶対に呼ばない（呼ばれたら例外になるよう spy で仕掛ける）。
  // ホスト側に触れると、隔離した実行環境の意味が無くなるため。
  it('preserves schema and classifier metadata while never calling host build or filesystem', async () => {
    const file = await writeWorkspaceFile('file.txt', 'before\n');
    const original = new ReadFileTool(config);
    const hostBuild = vi.spyOn(original, 'build').mockImplementation(() => {
      throw new Error('host build must not run');
    });
    const hostFs = vi
      .spyOn(config, 'getFileSystemService')
      .mockImplementation(() => {
        throw new Error('host fs must not run');
      });
    const facade = wrap(original);
    expect(facade.schema).toEqual(original.schema);
    expect(facade.maxOutputChars).toBe(original.maxOutputChars);
    const invocation = facade.build({ file_path: file });
    expect(await invocation.getDefaultPermission()).toBe('allow');
    expect(invocation.toolLocations()).toEqual([{ path: file }]);
    const result = await invocation.execute(signal);
    expect(result.llmContent).toContain('before');
    expect(result.persistedOutputFiles).toEqual([]);
    expect(result.resultFilePaths).toEqual([]);
    expect(hostBuild).not.toHaveBeenCalled();
    expect(hostFs).not.toHaveBeenCalled();
    const edit = new EditTool(config);
    expect(
      wrap(edit).toAutoClassifierInput({
        file_path: file,
        new_string: 'after',
      }),
    ).toEqual(
      edit.toAutoClassifierInput({
        file_path: file,
        old_string: '',
        new_string: 'after',
      }),
    );
  });

  // 【補足】read_file は同じファイルを再読込すると「Wasted call（無駄な呼び出し）」と返す読み取りキャッシュを持つ。
  // ホスト側でキャッシュがクリアされたら（例: 会話の圧縮後）、次の実行前に環境側のキャッシュも無効化されることを確認する。
  it('propagates host cache clears before the next execution', async () => {
    const file = await writeWorkspaceFile('file.txt', 'read me\n');
    const facade = wrap();
    await run(facade, file);
    expect((await run(facade, file)).llmContent).toContain('Wasted call');
    config.getFileReadCache().clear();
    expect((await run(facade, file)).llmContent).toContain('read me');
  });

  // 【補足】環境側キャッシュ無効化（invalidateReadCache）が失敗したら、その呼び出しは prepare せずに失敗し、
  // 次の呼び出しで無効化を再試行する（失敗を握りつぶすと古いキャッシュで「Wasted call」と誤答してしまう）。
  it('retries failed invalidation before preparing another invocation', async () => {
    const file = await writeWorkspaceFile('file.txt', 'read me');
    const facade = wrap();
    await run(facade, file);
    config.getFileReadCache().clear();
    const invalidate = vi
      .spyOn(environment, 'invalidateReadCache')
      .mockRejectedValueOnce(new Error('failed invalidation'));
    const prepare = vi.spyOn(environment, 'prepare');
    await expect(run(facade, file)).rejects.toThrow('failed invalidation');
    expect(prepare).not.toHaveBeenCalled();
    expect((await run(facade, file)).llmContent).toContain('read me');
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  // 【補足】prepare または permission が環境側で保留中のときに、
  //  - 呼び出し元の AbortSignal が中断された場合
  //  - invocation.release() が呼ばれた場合（呼び出し元シグナルあり/なし）
  // のいずれでも、保留中の要求に渡したシグナルが中断されて reject され、release() を 2 回呼んでも
  // 環境側の release は 1 回だけであることを、6 通りの組み合わせで確認する。
  it.each([
    ['prepare', 'caller abort'],
    ['prepare', 'release'],
    ['prepare', 'release without caller signal'],
    ['permission', 'caller abort'],
    ['permission', 'release'],
    ['permission', 'release without caller signal'],
  ] as const)('cancels pending %s on %s', async (phase, action) => {
    let pendingSignal!: AbortSignal;
    vi.spyOn(environment, phase).mockImplementation((_request, signal) => {
      pendingSignal = signal;
      return pendingUntilAbort(signal);
    });
    const release = vi.spyOn(environment, 'release');
    const invocation = wrap().build({
      file_path: path.join(workspace, 'file.txt'),
    });
    const controller = new AbortController();
    const permission = invocation.getDefaultPermission(
      action === 'release without caller signal'
        ? undefined
        : controller.signal,
    );
    const rejected = permission.catch((error: unknown) => error);
    await vi.waitFor(() => expect(pendingSignal).toBeDefined());
    if (action === 'caller abort') controller.abort();
    else await invocation.release?.();
    expect(await rejected).toBe(pendingSignal.reason);
    await invocation.release?.();
    expect(pendingSignal.aborted).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  // 【補足】シグナル無しで権限が deny になった場合も、release は正確に 1 回だけ行われる。
  it('releases a no-argument permission denial exactly once', async () => {
    vi.spyOn(environment, 'permission').mockResolvedValue('deny');
    const release = vi.spyOn(environment, 'release');
    const invocation = wrap().build({
      file_path: path.join(workspace, 'file.txt'),
    });
    expect(await invocation.getDefaultPermission()).toBe('deny');
    await invocation.release?.();
    expect(release).toHaveBeenCalledOnce();
  });

  // 【補足】権限要求がキャンセルされ、さらに後片付けの release も環境から応答が返らない場合でも、
  // release は 30 秒のタイムアウト（AbortSignal.timeout(30_000)）で打ち切られることを確認する。
  // AbortSignal.timeout をモックして、テスト内で手動でタイムアウトを発火させている（実際に 30 秒待たない）。
  // これが無いと、環境が無応答のときにツール呼び出しの後片付けが永遠に終わらない。
  it('bounds release when a cancelled permission request also loses its cleanup reply', async () => {
    const file = await writeWorkspaceFile('file.txt', 'content');
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    const timeoutError = new Error('release timed out');
    let permissionSignal!: AbortSignal;
    let releaseSignal!: AbortSignal;
    let rejectRelease: ((error: Error) => void) | undefined;
    const permission = vi
      .spyOn(environment, 'permission')
      .mockImplementation((_id, signal) => {
        permissionSignal = signal;
        return pendingUntilAbort(signal);
      });
    const release = vi
      .spyOn(environment, 'release')
      .mockImplementation((_id, signal) => {
        releaseSignal = signal;
        return pendingUntilAbort(signal, (reject) => (rejectRelease = reject));
      });
    const invocation = wrap().build({ file_path: file });
    const controller = new AbortController();
    const cancelled = invocation
      .getDefaultPermission(controller.signal)
      .catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(permission).toHaveBeenCalledOnce());
      controller.abort();
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(releaseSignal.aborted).toBe(false);
      deadline.abort(timeoutError);
      expect(await cancelled).toBe(permissionSignal.reason);
      await expect(invocation.release!()).rejects.toBe(timeoutError);
    } finally {
      rejectRelease?.(timeoutError);
      await cancelled;
      timeout.mockRestore();
    }
  });

  // 【補足】「エディタで修正して承認」の流れ:
  //  1. 最初の invocation で確認ダイアログを出し、ModifyWithEditor を選ぶ
  //  2. ユーザーが編集した内容で、同じ callId の invocation が作り直される
  //  3. 最初に受け取った onConfirm コールバックで ProceedOnce すると、作り直した invocation 側に届く
  // 最終的にユーザー編集後の内容が書き込まれ、引き継がれた準備は二重に release されないことを確認する。
  it('routes the retained editor confirmation callback to the rebuilt invocation', async () => {
    const file = path.join(workspace, 'edited.txt');
    const facade = wrap(new WriteFileTool(config));
    const first = facade.build({
      file_path: file,
      content: 'initial',
    }) as ReturnType<typeof facade.build> & { setCallId(id: string): void };
    first.setCallId('editor-call');
    const confirmation = await first.getConfirmationDetails(signal);
    await confirmation.onConfirm(ToolConfirmationOutcome.ModifyWithEditor);
    const updated = facade.build({
      file_path: file,
      content: 'user edit',
    }) as typeof first;
    updated.setCallId('editor-call');
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await updated.execute(signal)).error).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe('user edit');
    const release = vi.spyOn(environment, 'release');
    await updated.release?.();
    expect(release).not.toHaveBeenCalled();
  });

  // 【補足】エディタで修正した後に、さらに権限フックが入力を置き換えた場合は、エディタの修正ではなく
  // 最新の（フックが設定した）入力で実行されることを確認する。
  it('drops an editor modification once the parameters change again', async () => {
    const file = path.join(workspace, 'modified.txt');
    const facade = wrap(new WriteFileTool(config));
    if (!isModifiableDeclarativeTool(facade)) throw new Error('not modifiable');
    const proposed = { file_path: file, content: 'proposed' };
    const first = facade.build(proposed) as ReturnType<typeof facade.build> & {
      setCallId(id: string): void;
    };
    first.setCallId('modify-call');
    const edited = facade
      .getModifyContext(signal, 'modify-call')
      .createUpdatedParams('', 'from editor', proposed);
    const updated = facade.build(edited) as typeof first;
    updated.setCallId('modify-call');
    await updated.getDefaultPermission(signal);
    // As a permission hook replaces the input after that.
    // その後で権限フックが入力を置き換えたことを模している。
    updated.params = { file_path: file, content: 'from hook' };
    expect((await updated.execute(signal)).error).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe('from hook');
  });

  // 【補足】環境（信頼できない可能性がある）から返った結果のうち、出力サイズ情報（outputBudgetApplied）は残し、
  // ホスト上のパス（persistedOutputFiles / resultFilePaths / artifacts）や制御情報
  // （modelOverride / terminateTurn）は取り除く。環境側がモデル切替やターン終了を勝手に指示できないようにするため。
  it('preserves output sizing while filtering worker paths and control metadata', async () => {
    const file = await writeWorkspaceFile('file.txt', 'content');
    vi.spyOn(environment, 'execute').mockResolvedValueOnce({
      llmContent: 'remote result',
      returnDisplay: 'remote result',
      outputBudgetApplied: true,
      persistedOutputFiles: ['/host/private'],
      resultFilePaths: ['/host/private'],
      artifacts: [
        {
          storage: 'workspace',
          title: 'untrusted',
          workspacePath: '/host/private',
        },
      ],
      modelOverride: 'untrusted-model',
      terminateTurn: true,
    });
    const facade = wrap();
    expect(await run(facade, file)).toEqual({
      llmContent: 'remote result',
      returnDisplay: 'remote result',
      outputBudgetApplied: true,
      persistedOutputFiles: [],
      resultFilePaths: [],
    });
  });

  it.each([
    ['a declared size', { chars: 120_000, estimatedTokens: 30_000 }],
    ['an explicit unknown', null],
  ])(
    'carries %s through the wrapper unchanged',
    async (_title, rawOutputSize) => {
      const file = await writeWorkspaceFile('file.txt', 'content');
      vi.spyOn(environment, 'execute').mockResolvedValueOnce({
        llmContent: 'bounded body',
        returnDisplay: 'bounded body',
        outputBudgetApplied: true,
        rawOutputSize,
      });

      const result = await run(wrap(), file);

      // Byte-for-byte, including `null`: the wrapper must not coalesce the
      // producer's declared pre-reduction size (#13652 R4-4).
      //
      // 日本語
      // null も含めて値をそのまま一致させる。ラッパーは、出力を作った側が申告した縮小前のサイズ（rawOutputSize）を
      // `??` などで別の値に置き換えてはならない（#13652 R4-4）。null は「サイズ不明」を明示する意味がある。
      expect(result.rawOutputSize).toEqual(rawOutputSize);
    },
  );

  it('carries a producer-declared truncation bit through the wrapper', async () => {
    const file = await writeWorkspaceFile('file.txt', 'content');
    vi.spyOn(environment, 'execute').mockResolvedValueOnce({
      llmContent: 'bounded body',
      returnDisplay: 'bounded body',
      outputBudgetApplied: true,
      rawOutputSize: null,
      truncatedByProducer: true,
    });

    const result = await run(wrap(), file);

    // The SSH environment bounds its own body; dropping this bit at the facade
    // is what losing the truncation fact looked like (#14742).
    //
    // 日本語
    // SSH 実行環境は自分で本文を切り詰める。ファサードでこの truncatedByProducer フラグを落とすと、
    // 「切り詰められた」という事実が失われる不具合になった（#14742）。
    expect(result.rawOutputSize).toBeNull();
    expect(result.truncatedByProducer).toBe(true);
  });

  // 【補足】notebook_edit（Jupyter ノートブック編集）でエディタ修正した内容は、その callId の呼び出しにだけ効く。
  //  - abandoned=false: 同じ callId で実行 → 修正後の print(3) が書かれる
  //  - abandoned=true: 元の呼び出しを release して破棄し、別 callId で実行 → 修正は適用されず元の print(2)
  // structuredClone で引数を複製しても（参照が変わっても）正しく対応付けられることも確認する。
  it.each([false, true])(
    'scopes cloned notebook edits to their call (abandoned=%s)',
    async (abandoned) => {
      const file = path.join(workspace, 'test.ipynb');
      const notebook = {
        cells: [
          {
            cell_type: 'code',
            id: 'one',
            metadata: {},
            source: ['print(1)'],
            outputs: [],
            execution_count: null,
          },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      };
      await writeFile(file, JSON.stringify(notebook));
      // 【補足】編集系ツールは事前に read が必要（prior-read enforcement）なので、まず read_file で読む。
      expect((await run(wrap(), file)).error).toBeUndefined();
      const facade = wrap(new NotebookEditTool(config));
      if (!isModifiableDeclarativeTool(facade))
        throw new Error('Missing modify context');
      const params = {
        notebook_path: file,
        cell_id: 'one',
        new_source: 'print(2)',
      };
      const first = facade.build(params) as ReturnType<typeof facade.build> & {
        setCallId(id: string): void;
      };
      first.setCallId('notebook-call');
      const context = facade.getModifyContext(signal, 'notebook-call');
      const oldContent = await context.getCurrentContent(params);
      const proposed = JSON.parse(await context.getProposedContent(params));
      proposed.cells[0].source = ['print(3)'];
      const updated = context.createUpdatedParams(
        oldContent,
        JSON.stringify(proposed),
        params,
      );
      if (abandoned) await first.release?.();
      const invocation = facade.build(structuredClone(updated)) as typeof first;
      invocation.setCallId(abandoned ? 'later-call' : 'notebook-call');
      const confirmation = await invocation.getConfirmationDetails(signal);
      expect(confirmation.type).toBe('edit');
      await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
      const result = await invocation.execute(signal);
      expect(result.error).toBeUndefined();
      expect(JSON.parse(await readFile(file, 'utf8')).cells[0].source).toEqual([
        abandoned ? 'print(2)' : 'print(3)',
      ]);
      expect(result.returnDisplay).toMatchObject({
        newContent: expect.stringContaining(
          abandoned ? 'print(2)' : 'print(3)',
        ),
      });
      // 【補足】修正内容が残留していないことを、別の prepare/release が問題なく通ることで確認する（後片付けも兼ねる）。
      await environment.prepare(
        { id: 'later', toolName: ToolNames.NOTEBOOK_EDIT, params },
        signal,
      );
      await environment.release('later', signal);
    },
  );
});
