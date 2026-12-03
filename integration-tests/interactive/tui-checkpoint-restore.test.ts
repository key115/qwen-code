/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「チェックポイント（checkpoint）からの復元」機能の受け入れ E2E テスト（H11a）。
// approval-mode=default で edit ツールを使うと、CLI は承認ダイアログを出す前に「ツール呼び出し・会話履歴・
// 対象ファイル」をまとめたチェックポイント JSON を保存する（保存先は core の Storage の
// getProjectTempCheckpointsDir()）。/restore <名前> を実行すると会話とファイルをその時点に戻し、
// 保存されていたツール呼び出しをもう一度（承認付きで）実行し直す。
// このテストは本物の CLI プロセスを偽 OpenAI サーバーにつないで次を一続きで確認する:
//   1. 編集の承認待ちでチェックポイントが 1 つ作られる（中身・ファイルはまだ未変更）。
//   2. 承認すると編集され、元の内容がファイル履歴（file-history）にバックアップされる。
//   3. /restore（ホットリストア）でファイルが元に戻り、編集が承認付きでローカル再実行される。
//      再実行ではモデルへの新しいリクエストは発生しない。
//   4. 追加の質問を送ると、モデルへ送られる履歴に「復元前に捨てた会話」が蘇っていない。
//   5. CLI を終了し、同じセッション ID で --resume（コールドレジューム）しても同じ文脈が保たれる。
// PostToolUse フック（../fixtures/checkpoint-edit-marker.mjs）が初回と再実行で異なるマーカーを付けるので、
// どちらのツール結果がモデルへ送られたかを区別できる。結果の証跡（evidence）は .qwen/e2e-tests/ 配下に保存する。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { startFakeOpenAIServer, fakeToolCall } from '../fake-openai-server.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { createUntil } from './wait.js';
import {
  InteractiveSession,
  sendAboutUntilRendered,
} from './interactive-session.js';

// 【補足】リポジトリのルート。dist/cli.js や証跡の出力先を組み立てるのに使う。
const root = resolve(import.meta.dirname, '../..');
// 【補足】レンダラー（ink / opentui）と、それを動かす実行コマンド（node / bun）。テスト名にも入れる。
const renderer = pickE2eRenderer();
const runtime = resolveE2eCliCommand(renderer);
// 【補足】JSON を整形してファイルに書く小さなヘルパー（設定ファイルや証跡の保存に使う）。
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
// 【補足】条件が満たされるまでポーリングする待機関数（既定 15 秒、CI の速度に応じて伸縮。./wait.ts 参照）。
const until = createUntil(15_000);

// 【補足】1 本の長いシナリオテスト。途中で失敗しても finally で証跡を保存し、最後に失敗を投げ直す。
// タイムアウトは 120 秒（末尾の 120_000）。
it(`H11a real model edit creates, hot-restores and cold-resumes its product checkpoint without resurrecting discarded context (${runtime}+${renderer})`, async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-h11a-')));
  const workspace = join(scratch, 'workspace');
  const home = join(scratch, 'home');
  const runtimeDir = join(scratch, 'runtime');
  // 【補足】証跡（evidence）の出力先。環境変数で上書き可能。テスト後も残るので、失敗時の調査に使える。
  const output =
    process.env['QWEN_TUI_ACCEPTANCE_OUT'] ??
    join(root, '.qwen/e2e-tests/checkpoint-restore');
  for (const dir of [workspace, home, runtimeDir, output])
    mkdirSync(dir, { recursive: true });
  const evidence = mkdtempSync(join(output, `${runtime}-${renderer}-`));
  const file = join(workspace, 'owned-checkpoint.txt');
  const bytes = 'H11A_ORIGINAL_BYTES\n';
  const edited = 'H11A_EDITED_BYTES\n';
  const facts: Record<string, unknown> = {
    scope:
      'hot restore plus same-session cold resume; direct live Symbol IDs not directly observed',
  };
  // 【補足】PostToolUse フック（checkpoint-edit-marker.mjs）が呼び出し回数とイベントを書き込むディレクトリ。
  // フックは 1 回目に oldMarker、2 回目（/restore 後の再実行）に newMarker を追加コンテキストとして返す。
  const hookState = join(scratch, 'hook-state');
  mkdirSync(hookState);
  const oldMarker = 'H11A_REAL_EDIT_OLD1';
  const newMarker = 'H11A_REAL_EDIT_NEW2';
  // 【補足】フックが記録した events.jsonl を読み、各呼び出しの入力・回数・マーカーを返す。
  const hookEvents = (): Array<{
    input: { tool_call_id?: string; tool_name: string; tool_input: unknown };
    count: number;
    marker: string;
  }> =>
    existsSync(join(hookState, 'events.jsonl'))
      ? readFileSync(join(hookState, 'events.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const editArgs = {
    file_path: file,
    old_string: 'H11A_ORIGINAL_BYTES',
    new_string: 'H11A_EDITED_BYTES',
  };
  // 【補足】CLI がチェックポイント JSON を保存するディレクトリ。製品コードと同じ Storage クラスで
  // パスを計算するので、保存場所の仕様が変わってもテストが追従できる。
  const checkpointDir = new Storage(
    workspace,
    runtimeDir,
  ).getProjectTempCheckpointsDir();
  // 【補足】セッション記録（ランタイムディレクトリ配下の *.jsonl）の 1 行の形。このテストで読む
  // フィールドだけを宣言している（ローカルな type エイリアス。Java の内部クラスに近い使い方）。
  // - type='tool_result': ツール結果、type='user': ユーザー発話
  // - subtype='ui_telemetry': ツール呼び出しのテレメトリ、subtype='file_history_snapshot': バックアップの記録
  // - parentUuid: 会話ツリー上の親レコード（復元時に分岐した会話をたどるのに使う）
  type Journal = {
    uuid: string;
    sessionId: string;
    parentUuid?: string | null;
    type?: string;
    subtype?: string;
    message?: {
      parts?: Array<{ text?: string; functionResponse?: { name?: string } }>;
    };
    toolCallResult?: { callId?: string; status?: string };
    systemPayload?: {
      uiEvent?: {
        'event.name'?: string;
        call_id?: string;
        function_name?: string;
        function_args?: unknown;
        status?: string;
        execution_status?: string;
        success?: boolean;
        decision?: string;
      };
      snapshots?: Array<{
        promptId: string;
        trackedFileBackups: Record<string, { backupFileName: string | null }>;
      }>;
    };
  };
  const files = (directory: string): string[] =>
    existsSync(directory)
      ? readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
          const file = join(directory, entry.name);
          return entry.isDirectory() ? files(file) : [file];
        })
      : [];
  // 【補足】全セッション記録を読み込む。CLI が書き込み中の最終行（改行で終わっていない行）は
  // JSON として不完全な可能性があるので、最後の改行までだけを解析する。
  const journals = (): Journal[] =>
    files(runtimeDir)
      .filter((file) => file.endsWith('.jsonl'))
      .flatMap((file) => {
        const raw = readFileSync(file, 'utf8');
        return raw
          .slice(0, raw.lastIndexOf('\n') + 1)
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Journal);
      });
  // 【補足】edit ツールの結果レコードだけを抽出する。
  const editResults = () =>
    journals().filter(
      (record) =>
        record.type === 'tool_result' &&
        record.message?.parts?.some(
          (part) => part.functionResponse?.name === 'edit',
        ),
    );

  // 【補足】失敗を一旦ここに保存し、finally で証跡を書き出してから最後に投げ直す。
  let failure: unknown;
  let checkpoint: unknown;
  // 【補足】edit ツールの呼び出しテレメトリ（qwen-code.tool_call）を抽出する。初回の編集と
  // /restore 後の再実行を、それぞれ別の呼び出しとして数えるのに使う。
  const editCalls = () =>
    journals().filter(
      (record) =>
        record.type === 'system' &&
        record.subtype === 'ui_telemetry' &&
        record.systemPayload?.uiEvent?.['event.name'] ===
          'qwen-code.tool_call' &&
        record.systemPayload.uiEvent.function_name === 'edit',
    );
  let screen = '';
  // 【補足】偽モデルの台本（リクエスト番号ごとの応答）:
  //   0: read_file でファイルを読む → 1: edit で書き換える（承認待ちになる）→ 2: 初回編集の完了報告
  //   3: /restore 後の追加質問への応答 → 4: コールドレジューム後の質問への応答
  //   それ以外: 想定外の継続（来てはいけない。来ればリクエスト数の検査で失敗する）
  // /restore による編集の再実行はローカルで行われ、モデルへのリクエストは増えない点が重要。
  const server = await startFakeOpenAIServer(({ requestIndex }) => {
    if (requestIndex === 0)
      return {
        toolCalls: [
          fakeToolCall('read_file', { file_path: file }, 'h11a-read'),
        ],
      };
    if (requestIndex === 1)
      return { toolCalls: [fakeToolCall('edit', editArgs, 'h11a-edit')] };
    if (requestIndex === 2) return { content: 'H11A_INITIAL_EDIT_DONE' };
    if (requestIndex === 3) return { content: 'H11A_FOLLOWUP_DISTINCT_DONE' };
    if (requestIndex === 4) return { content: 'H11A_COLD_RESUME_DONE' };
    return { content: 'H11A_UNEXPECTED_CONTINUATION' };
  });
  let session: InteractiveSession | undefined;
  // 【補足】隔離環境で CLI を起動する。resume にセッション ID を渡すと `--resume <ID>` 付きで起動し、
  // 保存済みのセッションを再開する（コールドレジューム）。
  const start = async (resume?: string) =>
    InteractiveSession.start({
      cwd: workspace,
      cols: 100,
      rows: 50,
      inheritEnv: false,
      env: {
        H11A_HOOK_STATE: hookState,
        H11A_HOOK_FILE: file,
        PATH: process.env['PATH'],
        HOME: scratch,
        QWEN_HOME: home,
        QWEN_RUNTIME_DIR: runtimeDir,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: join(scratch, 'system.json'),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(scratch, 'defaults.json'),
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        QWEN_CODE_LANG: 'en',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
      },
      command: {
        bin: runtime,
        args: [
          join(root, 'dist/cli.js'),
          '--auth-type',
          'openai',
          '--openai-api-key',
          'fixture',
          '--openai-base-url',
          server.baseUrl,
          '--model',
          'qwen-vl-baseline',
          '--approval-mode',
          'default',
          ...(resume ? ['--resume', resume] : []),
        ],
      },
    });
  try {
    for (const name of ['system.json', 'defaults.json'])
      json(join(scratch, name), { $version: 4 });
    json(join(home, 'settings.json'), {
      $version: 4,
      security: {
        auth: { selectedType: 'openai' },
        folderTrust: { enabled: false },
      },
      general: { enableAutoUpdate: false, showSessionRecap: false },
      ui: { enableFollowupSuggestions: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      experimental: { mods: false },
      disableAllHooks: false,
      // 【補足】edit ツールの実行後（PostToolUse）にマーカーフックを走らせる設定。
      hooks: {
        PostToolUse: [
          {
            matcher: '^edit$',
            hooks: [
              {
                type: 'command',
                command: `node '${join(import.meta.dirname, '../fixtures/checkpoint-edit-marker.mjs')}'`,
                name: 'h11a-real-edit-marker',
                timeout: 5000,
              },
            ],
          },
        ],
      },
    });
    session = await start();
    await sendAboutUntilRendered(session);
    // Seed only real workspace bytes after startup; checkpoint stays product-owned.
    // 起動後に作るのは本物のワークスペースのファイルだけ。チェックポイントはテストが作らず、製品（CLI）に作らせる。
    // 【補足】この時点ではチェックポイントディレクトリが空であることも確認する。
    writeFileSync(file, bytes);
    expect(existsSync(checkpointDir) ? readdirSync(checkpointDir) : []).toEqual(
      [],
    );
    await session.idle(150, 750);
    // 【補足】ステップ 1: プロンプトを送り、edit の承認ダイアログが出るまで待つ。
    // この時点でモデルへのリクエストは 2 件（read_file と edit を返した分）、ファイルは未変更のはず。
    await session.send('H11A_CREATE_REAL_CHECKPOINT');
    screen = await session.waitForScreen(
      (value) =>
        value.includes('Apply this change?') &&
        value.includes('Yes, allow once'),
      'actual edit awaiting approval',
      30000,
    );
    expect(screen).toMatch(/✓\s+Read owned-checkpoint\.txt(?:\s|$)/);
    expect(screen).not.toMatch(/\bReadFile\s+owned-checkpoint\.txt/);
    expect(server.requests).toHaveLength(2);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    await until(
      () =>
        existsSync(checkpointDir) &&
        readdirSync(checkpointDir).some((name) => name.endsWith('.json')),
      'product creates a full edit checkpoint',
    );
    // 【補足】チェックポイントが 1 つだけ作られ、その中身（ツール呼び出し・対象ファイル・プロンプト ID・
    // UI 履歴と API 用履歴）が揃っていることを確認する。promptIds は clientHistory の各要素に対応する。
    const names = readdirSync(checkpointDir).filter((name) =>
      name.endsWith('.json'),
    );
    expect(names).toHaveLength(1);
    const saved = JSON.parse(
      readFileSync(join(checkpointDir, names[0]), 'utf8'),
    );
    checkpoint = saved;
    json(join(evidence, 'product-checkpoint.json'), {
      name: names[0],
      value: saved,
    });
    expect(saved.toolCall).toEqual({
      callId: 'h11a-edit',
      name: 'edit',
      args: editArgs,
    });
    expect(saved.filePath).toBe(file);
    expect(typeof saved.promptId).toBe('string');
    expect(saved.promptId.length).toBeGreaterThan(0);
    expect(Array.isArray(saved.history) && saved.history.length > 0).toBe(true);
    expect(
      Array.isArray(saved.clientHistory) && saved.clientHistory.length > 0,
    ).toBe(true);
    expect(saved.promptIds).toHaveLength(saved.clientHistory.length);
    expect(saved.promptIds).toContain(saved.promptId);
    expect(
      saved.history.some(
        (item: { type?: string; text?: string; promptId?: string }) =>
          item.type === 'user' &&
          item.text?.includes('H11A_CREATE_REAL_CHECKPOINT') &&
          item.promptId === saved.promptId,
      ),
    ).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(server.requests).toHaveLength(2);
    const checkpointPath = join(checkpointDir, names[0]);
    // 【補足】チェックポイントの元のバイト列。/restore の後も書き換えられていないことを後で確かめる。
    const originalCheckpoint = readFileSync(checkpointPath);
    // 【補足】全リクエストの HTTP 接続が正常に閉じた（レスポンスを最後まで書き終えた）か。
    const allClosed = () =>
      server.requests.every(
        (request) =>
          request.transport.closedAt !== undefined &&
          request.transport.writableEndedAtClose === true,
      );
    // 【補足】ステップ 2: Enter で編集を承認する。ファイルが書き換わり、モデルへ結果を返す 3 件目の
    // リクエストが完了するまで待つ。
    await session.idle();
    session.pressKey('\r');
    await until(
      () =>
        readFileSync(file, 'utf8') === edited &&
        server.requests.length === 3 &&
        allClosed(),
      'initial approved edit B and three completed model requests',
    );
    await session.waitForScreen(
      (value) =>
        value.includes('H11A_INITIAL_EDIT_DONE') &&
        !value.includes('Yes, allow once'),
      'initial edit completed with no active approval',
      15000,
    );
    await until(
      () => editResults().length === 1,
      'one actual initial edit result recorded',
    );
    const initialEdits = editResults();
    expect(initialEdits[0].toolCallResult?.status).toBe('success');
    expect(typeof initialEdits[0].toolCallResult?.callId).toBe('string');
    // 【補足】編集前の内容（bytes）のバックアップを探す。file_history_snapshot レコードのうち、
    // チェックポイントと同じ promptId のスナップショットが指すバックアップファイル
    // （<home>/file-history/<セッションID>/<名前>）が存在し、中身が元の内容と一致するものを見つける。
    let backup: { sessionId: string; path: string; name: string } | undefined;
    await until(() => {
      for (const record of journals()) {
        if (
          record.type !== 'system' ||
          record.subtype !== 'file_history_snapshot'
        )
          continue;
        for (const snapshot of record.systemPayload?.snapshots ?? []) {
          const name =
            snapshot.promptId === saved.promptId
              ? snapshot.trackedFileBackups[relative(workspace, file)]
                  ?.backupFileName
              : undefined;
          if (!name) continue;
          const path = join(home, 'file-history', record.sessionId, name);
          if (existsSync(path) && readFileSync(path, 'utf8') === bytes)
            backup = { sessionId: record.sessionId, path, name };
        }
      }
      return backup !== undefined;
    }, 'actual tracked-edit backup A under the same promptId');
    const initialEditCalls = editCalls();
    expect(initialEditCalls).toHaveLength(1);
    expect(initialEditCalls[0].systemPayload?.uiEvent?.call_id).toBe(
      initialEdits[0].toolCallResult?.callId,
    );
    expect(initialEditCalls[0].systemPayload?.uiEvent?.function_args).toEqual(
      editArgs,
    );
    expect(initialEditCalls[0].systemPayload?.uiEvent?.execution_status).toBe(
      'success',
    );
    const initialCallIds = new Set(
      initialEditCalls.map((record) => record.systemPayload?.uiEvent?.call_id),
    );
    facts.initialEditResults = initialEdits;
    facts.initialEditCalls = initialEditCalls;
    facts.backup = backup;
    json(join(evidence, 'initial-journal.json'), journals());
    // 【補足】ステップ 3: 引数なしの /restore で復元可能なチェックポイント一覧を表示させ、
    // 作られたチェックポイント名（拡張子 .json を除いたもの）が載っていることを確認する。
    await session.idle();
    await session.send('/restore');
    const listing = await session.waitForScreen(
      (value) => value.includes('Available tool calls to restore:'),
      'actual checkpoint listing',
      15000,
    );
    expect(listing.replace(/\s+/g, '')).toContain(names[0].slice(0, -5));
    expect(server.requests).toHaveLength(3);
    await session.idle();
    // 【補足】`/restore <名前>` を 1 文字ずつ入力し（Enter はまだ押さない）、Esc で補完候補を閉じても
    // 入力欄（composer）の内容が消えないことを確かめてから Enter で実行する。
    const restoreInput = '/restore ' + names[0].slice(0, -5);
    for (const char of restoreInput) {
      session.pressKey(char);
      await new Promise((done) => setTimeout(done, 5));
    }
    await session.idle();
    const composerBeforeDismiss = (await session.viewport())
      .split('\n')
      .findLast((line) => /^\s*>\s*\/restore\b/.test(line));
    facts.restoreComposerBeforeDismiss = composerBeforeDismiss;
    expect(composerBeforeDismiss?.trim().replace(/^>\s*/, '')).toBe(
      restoreInput,
    );
    session.pressKey('\x1b');
    await session.idle();
    const composerAfterDismiss = (await session.viewport())
      .split('\n')
      .findLast((line) => /^\s*>\s*\/restore\b/.test(line));
    facts.restoreComposerAfterDismiss = composerAfterDismiss;
    expect(composerAfterDismiss?.trim().replace(/^>\s*/, '')).toBe(
      restoreInput,
    );
    // 【補足】復元を実行すると、ファイルは元の内容に戻り、保存されていた edit 呼び出しが
    // もう一度承認ダイアログ付きで再実行（replay）される。モデルへのリクエストは 3 件のまま。
    session.pressKey('\r');
    const replayApproval = await session.waitForScreen(
      (value) =>
        value.includes('Apply this change?') &&
        value.includes('Yes, allow once'),
      'new replay awaiting approval after original edit completed',
      30000,
    );
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(server.requests).toHaveLength(3);
    facts.replayApproval = replayApproval;
    // 【補足】再実行を承認し、ファイルが再び編集後の内容になり、edit 呼び出しが合計 2 回
    // （初回 + 再実行。再実行は別の call_id を持つ）になったことを確認する。
    await session.idle();
    session.pressKey('\r');
    await until(
      () => readFileSync(file, 'utf8') === edited && editCalls().length === 2,
      'one local replay edit completion',
    );
    const replayEdits = editCalls().filter(
      (record) => !initialCallIds.has(record.systemPayload?.uiEvent?.call_id),
    );
    expect(replayEdits).toHaveLength(1);
    expect(replayEdits[0].systemPayload?.uiEvent?.status).toBe('success');
    expect(replayEdits[0].systemPayload?.uiEvent?.execution_status).toBe(
      'success',
    );
    expect(replayEdits[0].systemPayload?.uiEvent?.success).toBe(true);
    expect(replayEdits[0].systemPayload?.uiEvent?.function_args).toEqual(
      editArgs,
    );
    expect(typeof replayEdits[0].systemPayload?.uiEvent?.call_id).toBe(
      'string',
    );
    expect(replayEdits[0].uuid).not.toBe(initialEditCalls[0].uuid);
    // 【補足】復元後の画面には、捨てられた会話（初回編集の完了報告）が残っていないこと、
    // 再実行はモデルを呼ばないこと、チェックポイントファイル自体が変更・追加されていないことを確認する。
    await session.idle();
    expect(await session.viewport()).not.toContain('Yes, allow once');
    expect(await session.viewport()).not.toContain('H11A_INITIAL_EDIT_DONE');
    expect(server.requests).toHaveLength(3);
    expect(
      readdirSync(checkpointDir).filter((name) => name.endsWith('.json')),
    ).toEqual(names);
    expect(readFileSync(checkpointPath)).toEqual(originalCheckpoint);
    facts.replayEditResults = replayEdits;
    // 【補足】ステップ 4: 追加の質問を送り、4 件目のリクエストでモデルへ送られた履歴を検査する。
    // 復元した編集の結果は、元の呼び出し ID（h11a-edit）に対応する 1 件のツール結果として送られるはず。
    await session.send('H11A_EXPLICIT_FOLLOWUP');
    await session.waitForScreen(
      (value) => value.includes('H11A_FOLLOWUP_DISTINCT_DONE'),
      'one explicit followup response',
      30000,
    );
    await until(
      () => server.requests.length === 4 && allClosed(),
      'exactly four completed model transports',
    );
    const messages = server.requests[3].body['messages'] as Array<{
      role?: string;
      content?: unknown;
    }>;
    const originalEditId = 'h11a-edit';
    const restoredToolResults = (
      messages as Array<{
        role?: string;
        tool_call_id?: string;
        content?: unknown;
      }>
    ).filter(
      (message) =>
        message.role === 'tool' && message.tool_call_id === originalEditId,
    );
    const initialToolResults = (
      server.requests[2].body['messages'] as Array<{
        role?: string;
        tool_call_id?: string;
        content?: unknown;
      }>
    ).filter(
      (message) =>
        message.role === 'tool' && message.tool_call_id === originalEditId,
    );
    expect(initialToolResults).toHaveLength(1);
    expect(restoredToolResults).toHaveLength(1);
    // The real PostToolUse hook distinguishes initial and local replay output.
    // Normalizing that one marker must preserve every other actual payload field.
    // 本物の PostToolUse フックが、初回の出力とローカル再実行の出力を区別する（マーカーが異なる）。
    // そのマーカー 1 つを置き換えれば、それ以外のペイロードのフィールドはすべて一致しなければならない。
    // 【補足】つまり「モデルへ送られたのは再実行の結果（newMarker）であり、内容は初回と同等」を確認している。
    expect(JSON.stringify(initialToolResults[0].content)).toContain(
      `The file: ${file} has been updated.`,
    );
    const initialContent = JSON.stringify(initialToolResults[0].content);
    const replayContent = JSON.stringify(restoredToolResults[0].content);
    expect(initialContent.split(oldMarker)).toHaveLength(2);
    expect(initialContent).not.toContain(newMarker);
    expect(replayContent.split(newMarker)).toHaveLength(2);
    expect(replayContent).not.toContain(oldMarker);
    expect(JSON.parse(replayContent.replace(newMarker, oldMarker))).toEqual(
      initialToolResults[0].content,
    );
    const observedHooks = hookEvents();
    expect(observedHooks).toHaveLength(2);
    expect(observedHooks.map((event) => [event.count, event.marker])).toEqual([
      [1, oldMarker],
      [2, newMarker],
    ]);
    expect(observedHooks[0].input.tool_call_id).toBe(originalEditId);
    expect(observedHooks[1].input.tool_call_id).toBe(
      replayEdits[0].systemPayload?.uiEvent?.call_id,
    );
    expect(observedHooks[1].input.tool_call_id).not.toBe(originalEditId);
    for (const event of observedHooks) {
      expect(event.input.tool_name).toBe('edit');
      expect(event.input.tool_input).toEqual(editArgs);
    }
    facts.realPostToolHookEvents = observedHooks;
    json(join(evidence, 'real-post-tool-hook-events.json'), observedHooks);
    // 【補足】復元した結果が read_file の結果（'Showing lines'）と取り違えられていないこと、
    // 「ツール結果が記録されていない」という補填用のダミー結果が入っていないことを確認する。
    // さらに user 発話は各 1 回だけで、/restore コマンド自体はモデルへ送られていないこと。
    expect(JSON.stringify(restoredToolResults[0].content)).not.toContain(
      'Showing lines',
    );
    expect(JSON.stringify(messages)).not.toContain(
      'Tool execution result was not recorded',
    );
    expect(JSON.stringify(messages)).not.toContain(
      'Treat as failure and retry if needed',
    );
    facts.restoredOriginalCallResult = restoredToolResults[0];
    const userWire = messages
      .filter((message) => message.role === 'user')
      .map((message) => JSON.stringify(message.content))
      .join('\n');
    expect(userWire.split('H11A_CREATE_REAL_CHECKPOINT').length - 1).toBe(1);
    expect(userWire.split('H11A_EXPLICIT_FOLLOWUP').length - 1).toBe(1);
    expect(userWire).not.toContain('/restore');
    expect(readFileSync(file, 'utf8')).toBe(edited);
    expect(readFileSync(checkpointPath)).toEqual(originalCheckpoint);
    expect(
      readdirSync(checkpointDir).filter((name) => name.endsWith('.json')),
    ).toEqual(names);
    json(join(evidence, 'final-journal.json'), journals());
    // 【補足】/quit で正常終了（終了コード 0）させる。強制終了ではなく自然な終了でセッションを保存させるため。
    await session.idle();
    await session.send('/quit');
    await until(
      () => session!.exitResult() !== undefined,
      'natural quit before cleanup',
    );
    expect(session.exitResult()).toEqual({ exitCode: 0, signal: 0 });
    facts.naturalExitBeforeCleanup = session.exitResult();
    expect(server.requests).toHaveLength(4);
    expect(editCalls()).toHaveLength(2);
    expect(
      editCalls().filter(
        (record) => !initialCallIds.has(record.systemPayload?.uiEvent?.call_id),
      ),
    ).toHaveLength(1);

    // A second real product process uses the SAME recorded identity and owned roots.
    // 2 つ目の本物の CLI プロセスを、記録された同じセッション ID・同じディレクトリで起動する。
    // 【補足】ステップ 5（コールドレジューム）: --resume で再開した画面と、5 件目のリクエストで送られる
    // 履歴が、復元後の文脈（捨てた初回完了報告を含まない）を保っていることを確認する。
    const resumedSessionId = initialEdits[0].sessionId;
    expect(resumedSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
    facts.hotNaturalExit = session.exitResult();
    writeFileSync(join(evidence, 'hot-terminal.ansi'), session.output());
    json(join(evidence, 'pre-cold-journal.json'), journals());
    await session.close();
    session = await start(resumedSessionId);
    await sendAboutUntilRendered(session);
    expect(server.requests).toHaveLength(4);
    const resumedScreen = await session.viewport();
    facts.coldInitialScreen = resumedScreen;
    expect(resumedScreen).toMatch(/✓\s+Read owned-checkpoint\.txt(?:\s|$)/);
    expect(resumedScreen).not.toMatch(/\bReadFile\s+owned-checkpoint\.txt/);
    expect(readFileSync(file, 'utf8')).toBe(edited);
    expect(editCalls()).toHaveLength(2);
    await session.idle();
    await session.send('H11A_COLD_EXPLICIT_FOLLOWUP');
    await session.waitForScreen(
      (value) => value.includes('H11A_COLD_RESUME_DONE'),
      'one cold resumed explicit response',
      30000,
    );
    await until(
      () => server.requests.length === 5 && allClosed(),
      'exactly five completed model requests including cold resume',
    );
    const coldMessages = server.requests[4].body['messages'] as Array<{
      role?: string;
      tool_call_id?: string;
      content?: unknown;
    }>;
    json(join(evidence, 'cold-wire.json'), coldMessages);
    expect(resumedScreen).toContain('H11A_FOLLOWUP_DISTINCT_DONE');
    expect(resumedScreen).not.toContain('H11A_INITIAL_EDIT_DONE');
    const coldAssistant = coldMessages
      .filter((message) => message.role === 'assistant')
      .map((message) => JSON.stringify(message.content))
      .join('\n');
    expect(coldAssistant).not.toContain('H11A_INITIAL_EDIT_DONE');
    expect(coldAssistant.split('H11A_FOLLOWUP_DISTINCT_DONE').length - 1).toBe(
      1,
    );
    const coldUsers = coldMessages
      .filter((message) => message.role === 'user')
      .map((message) => JSON.stringify(message.content))
      .join('\n');
    for (const text of [
      'H11A_CREATE_REAL_CHECKPOINT',
      'H11A_EXPLICIT_FOLLOWUP',
      'H11A_COLD_EXPLICIT_FOLLOWUP',
    ])
      expect(coldUsers.split(text).length - 1).toBe(1);
    expect(coldUsers).not.toContain('/restore');
    const coldToolResults = coldMessages.filter(
      (message) =>
        message.role === 'tool' && message.tool_call_id === originalEditId,
    );
    expect(coldToolResults).toHaveLength(1);
    expect(coldToolResults[0].content).toEqual(restoredToolResults[0].content);
    // The edited bytes live in the original tool-call arguments; slim success
    // results must remain paired with that call through both restore paths.
    // 編集後の内容は元のツール呼び出しの引数に入っている。簡潔な成功結果は、ホットリストアと
    // コールドレジュームのどちらの経路でも、その呼び出しと対（tool_calls の id ↔ tool_call_id）に
    // なっていなければならない。
    // 【補足】対応が崩れると OpenAI 互換 API は「対応する呼び出しのないツール結果」としてエラーにする。
    for (const wire of [messages, coldMessages]) {
      const calls = (
        wire as Array<{
          role?: string;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        }>
      )
        .filter((message) => message.role === 'assistant')
        .flatMap((message) => message.tool_calls ?? [])
        .filter((call) => call.id === originalEditId);
      expect(calls).toHaveLength(1);
      expect(calls[0].function.name).toBe('edit');
      expect(JSON.parse(calls[0].function.arguments)).toEqual(editArgs);
    }

    expect(
      JSON.stringify(coldToolResults[0].content).split(newMarker),
    ).toHaveLength(2);
    expect(JSON.stringify(coldToolResults[0].content)).not.toContain(oldMarker);
    expect(hookEvents()).toHaveLength(2);
    expect(JSON.stringify(coldMessages)).not.toContain(
      'Tool execution result was not recorded',
    );
    expect(JSON.stringify(coldMessages)).not.toContain(
      'Treat as failure and retry if needed',
    );
    await until(
      () =>
        journals().some(
          (record) =>
            record.type === 'user' &&
            record.message?.parts?.some(
              (part) => part.text === 'H11A_COLD_EXPLICIT_FOLLOWUP',
            ),
        ),
      'actual cold resumed user journal record',
    );
    const persisted = journals();
    const coldRecords = persisted.filter(
      (record) =>
        record.type === 'user' &&
        record.message?.parts?.some(
          (part) => part.text === 'H11A_COLD_EXPLICIT_FOLLOWUP',
        ),
    );
    expect(coldRecords).toHaveLength(1);
    expect(coldRecords[0].sessionId).toBe(resumedSessionId);
    const recordsById = new Map(
      persisted
        .filter((record) => typeof record.uuid === 'string')
        .map((record) => [record.uuid, record]),
    );
    // 【補足】再開後のユーザー発話レコードから parentUuid をたどって会話の祖先（ancestry）を集める。
    // seen で同じレコードの再訪（循環）を検出し、親が必ず存在することも確認する。
    const ancestry: Journal[] = [];
    const seen = new Set<string>();
    let cursor: Journal | undefined = coldRecords[0];
    while (cursor) {
      expect(seen.has(cursor.uuid)).toBe(false);
      seen.add(cursor.uuid);
      ancestry.push(cursor);
      if (!cursor.parentUuid) break;
      expect(recordsById.has(cursor.parentUuid)).toBe(true);
      cursor = recordsById.get(cursor.parentUuid);
    }
    // Observe real parent pointers, without simulating or rewriting session reconstruction.
    // セッションの再構築をテスト側で模倣したり書き換えたりせず、本物の親ポインターを観察する。
    // 【補足】祖先に初回完了報告（H11A_INITIAL_EDIT_DONE）が無い＝復元で捨てた枝が有効な会話に戻っていない。
    expect(
      ancestry.some((record) =>
        record.message?.parts?.some(
          (part) => part.text === 'H11A_INITIAL_EDIT_DONE',
        ),
      ),
    ).toBe(false);
    json(join(evidence, 'cold-active-user-ancestry.json'), ancestry);
    facts.coldSessionId = resumedSessionId;
    facts.coldToolResult = coldToolResults[0];
    // The existing startup cleanup removes ephemeral command checkpoints.
    // Durable backup bytes and the active journal snapshot must survive it.
    // 既存の起動時クリーンアップは、一時的なコマンド用チェックポイントを削除する。
    // 永続的なバックアップの中身と、有効な記録上のスナップショットは削除されずに残らなければならない。
    expect(
      existsSync(checkpointDir)
        ? readdirSync(checkpointDir).filter((name) => name.endsWith('.json'))
        : [],
    ).toEqual([]);
    expect(backup).toBeDefined();
    expect(readFileSync(backup!.path, 'utf8')).toBe(bytes);
    expect(
      ancestry.some((record) =>
        record.systemPayload?.snapshots?.some(
          (snapshot) =>
            snapshot.promptId === saved.promptId &&
            snapshot.trackedFileBackups[relative(workspace, file)]
              ?.backupFileName === backup!.name,
        ),
      ),
    ).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(edited);
    expect(editCalls()).toHaveLength(2);
    await session.idle();
    await session.send('/quit');
    await until(
      () => session!.exitResult() !== undefined,
      'cold natural quit before cleanup',
    );
    expect(session.exitResult()).toEqual({ exitCode: 0, signal: 0 });
    facts.coldNaturalExit = session.exitResult();
    expect(server.requests).toHaveLength(5);
    expect(editCalls()).toHaveLength(2);
  } catch (error) {
    failure = error;
  } finally {
    // 【補足】後片付けと証跡の保存。セッション・サーバーの終了でエラーが出ても、元の失敗と
    // まとめて AggregateError にして失わないようにする。端末出力・フックイベント・セッション記録・
    // 結果サマリー（result.json）を証跡ディレクトリに書き出してから一時ディレクトリを消す。
    for (const close of [() => session?.close(), () => server.close()]) {
      try {
        await close();
      } catch (error) {
        failure = new AggregateError(
          [failure, error].filter(Boolean),
          'H11a creation or cleanup failed',
        );
      }
    }
    if (session)
      writeFileSync(join(evidence, 'terminal.ansi'), session.output());
    json(join(evidence, 'closing-real-hook-events.json'), hookEvents());
    if (existsSync(join(hookState, 'events.jsonl')))
      writeFileSync(
        join(evidence, 'raw-hook-events.jsonl'),
        readFileSync(join(hookState, 'events.jsonl')),
      );
    json(join(evidence, 'closing-journal.json'), journals());
    for (const [index, path] of files(runtimeDir)
      .filter((path) => path.endsWith('.jsonl'))
      .entries())
      writeFileSync(
        join(evidence, `raw-journal-${index}.jsonl`),
        readFileSync(path),
      );
    json(join(evidence, 'result.json'), {
      result: failure ? 'FAIL' : 'PASS',
      failure: failure && String(failure),
      runtime,
      renderer,
      checkpoint,
      facts,
      screen,
      fileBytes: existsSync(file) ? readFileSync(file, 'utf8') : null,
      requests: server.requests,
      cleanupExit: session?.exitResult(),
      scope:
        'actual product creation + approved edit + tracked backup A + hot restore to A + one local edit replay to B + explicit followup + naturalquit. same-session cold resume active context/ancestry,5HTTP/2naturalquit. Physical JSONL erasure/direct live Symbol IDs NOT_PROVEN',
    });
    rmSync(scratch, { recursive: true, force: true });
  }
  if (failure) throw failure;
}, 120_000);
