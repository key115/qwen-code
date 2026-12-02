/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: user-language.ts の registerUserLanguageRoutes() が登録する 2 つの UI 言語変更 API のテスト。
// - POST /workspaces/:workspace/language … 指定ワークスペースだけの UI 言語を workspace スコープの設定に保存し、
//   そのワークスペースのランタイム（ACP ブリッジ）にだけ反映する。出力言語（outputLanguage）の同期は不可。
// - POST /language … ユーザー（User）スコープの UI 言語を保存し、デーモン自身の i18n と信頼済み全ランタイムへ
//   反映（fan-out）する。syncOutputLanguage=true ならモデルの出力言語ファイルも更新する。
// 本番での登録元は packages/cli/src/serve/server.ts。ワークスペースレジストリ・ランタイム・ブリッジはすべて
// テスト内の偽物（makeRuntime / makeApp）で、実際の ACP 子プロセスは起動しない。
import { beforeEach, describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { registerUserLanguageRoutes } from './user-language.js';
import { loadSettings, SettingScope } from '../../config/settings.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { setLanguageAsync, getCurrentLanguage } from '../../i18n/index.js';
import { updateOutputLanguageFile } from '../../i18n/languageUtils.js';
import { FatalConfigError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】vi.mock() はモジュールを差し替える（vitest がファイル先頭へ巻き上げて import より先に実行する）。
// importOriginal で本物を読み込み、スプレッド `...actual` で残りはそのまま、一部の関数だけをモック関数 vi.fn() に置き換える。
// ここでは stderr への出力を記録だけするモックにして、ログ内容を検証できるようにする。
vi.mock('../../utils/stdioHelpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/stdioHelpers.js')>();
  return { ...actual, writeStderrLine: vi.fn() };
});

// 【補足】デーモン自身の UI 言語切り替え（setLanguageAsync）と現在言語の取得（getCurrentLanguage）をモック化する。
// getCurrentLanguage は常に 'zh' を返すので、'auto' を指定したときの「実際に解決された言語」は 'zh' になる。
vi.mock('../../i18n/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../i18n/index.js')>();
  return {
    ...actual,
    setLanguageAsync: vi.fn(async () => undefined),
    getCurrentLanguage: vi.fn(() => 'zh'),
  };
});

// 【補足】出力言語の解決（'zh' → 'Chinese'、それ以外はそのまま）と、出力言語ファイルへの書き込みをモック化する。
// 実際のファイル（~/.qwen 配下）に書き込まないため、および呼ばれたかどうかを検証するため。
vi.mock('../../i18n/languageUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../i18n/languageUtils.js')>();
  return {
    ...actual,
    resolveOutputLanguageOrPreserveAuto: vi.fn((value: string) =>
      value === 'zh' ? 'Chinese' : value,
    ),
    updateOutputLanguageFile: vi.fn(),
  };
});

// 【補足】このテストで「有効」とみなす言語コード一覧（ルートの deps.languageCodes に渡す）。
const LANGUAGE_CODES = ['en', 'zh', 'auto'];

// 【補足】settings の読み込み（loadSettings）をモック化。既定では general.language が未設定の設定を返し、
// 個別テストで「上位の設定で上書きされている」「再読み込みが失敗する」状況を作り分ける。
vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return {
    ...actual,
    loadSettings: vi.fn(() => ({ merged: { general: {} } })),
  };
});

// 【補足】偽のワークスペースランタイムを作る。trusted はフォルダー信頼済みか、workspaceCwd はワークスペースのパス、
// generationGuard.assertOpen はランタイムの世代（generation）がまだ有効かを確認する関数（閉じていれば例外を投げる）。
// bridge は ACP セッションブリッジの偽物で、既知クライアント ID・言語反映（setUserLanguage）・イベント配信を持つ。
function makeRuntime(overrides: {
  trusted: boolean;
  cwd: string;
  setUserLanguage?: (params: {
    language: string;
    syncOutputLanguage: boolean;
  }) => Promise<{ language: string; sessions: number; failed: number }>;
}) {
  return {
    trusted: overrides.trusted,
    workspaceCwd: overrides.cwd,
    generationGuard: { assertOpen: vi.fn() },
    bridge: {
      knownClientIds: vi.fn(() => new Set<string>()),
      setUserLanguage: vi.fn(
        overrides.setUserLanguage ??
          (async (params: { language: string }) => ({
            language: params.language,
            sessions: 0,
            failed: 0,
          })),
      ),
      publishWorkspaceEvent: vi.fn(),
    },
  };
}

// 【補足】テスト用 Express アプリにルートを登録する。依存（deps）はすべて差し替え可能:
// - mutate: 変更系ルートのミドルウェア（本番では認可や書き込みロックを担う【推測】）。ここでは素通しで、引数だけ検証する。
// - persistSetting: 設定ファイルへの保存。
// - workspaceRegistry: ワークスペース ID（ここでは cwd 先頭の `/` を除いた名前）からランタイムを引く。entryState で
//   active 以外（draining 等）の状態を再現できる。`as never` は型検査を黙らせるためのキャスト（部分的な偽物のため）。
// - parseAndValidateClientId: ユーザーレベル /language 用のクライアント ID 検証。
function makeApp(
  overrides: {
    runtimes?: Array<ReturnType<typeof makeRuntime>>;
    persistSetting?: ReturnType<typeof vi.fn>;
    entryState?:
      | 'active'
      | 'draining'
      | 'transitioning'
      | 'blocked'
      | 'removed';
    parseAndValidateClientId?: (
      req: express.Request,
      res: express.Response,
    ) => string | undefined | null;
  } = {},
) {
  const app = express();
  app.use(express.json());

  const persistSetting =
    overrides.persistSetting ?? vi.fn(async () => undefined);
  const runtimes = overrides.runtimes ?? [];
  const mutate = vi.fn(
    (): express.RequestHandler => (_req, _res, next) => next(),
  );

  registerUserLanguageRoutes(app, {
    boundWorkspace: '/workspace',
    mutate,
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    languageCodes: LANGUAGE_CODES,
    persistSetting,
    workspaceRegistry: {
      list: () => runtimes,
      getEntryByWorkspaceId: (id: string) => {
        const runtime = runtimes.find((r) => r.workspaceCwd === `/${id}`);
        return runtime
          ? { state: overrides.entryState ?? 'active', current: { runtime } }
          : undefined;
      },
    } as never,
    parseAndValidateClientId:
      overrides.parseAndValidateClientId ?? (() => undefined),
  });

  return { app, persistSetting, runtimes, mutate };
}

// 【補足】各テストの前にモックの呼び出し履歴をクリアし、既定の戻り値を設定し直してテスト間の影響を無くす。
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockReturnValue({
    merged: { general: {} },
  } as ReturnType<typeof loadSettings>);
  vi.mocked(setLanguageAsync).mockReset().mockResolvedValue(undefined);
  vi.mocked(getCurrentLanguage).mockReturnValue('zh');
});

// 【補足】describe 名は 'POST /language' だが、前半はワークスペース単位ルート（/workspaces/:workspace/language）、
// 後半（'rejects an unknown language code...' 以降）はユーザーレベルの /language を検証している。
describe('POST /language', () => {
  // 【補足】ワークスペースが active 以外（停止処理中・遷移中・ブロック・削除済み）なら 503 で拒否し、
  // 設定保存もランタイムへの反映も一切行わないことを検証。it.each は配列の各要素でテストを繰り返す（%s に値が入る）。
  it.each(['draining', 'transitioning', 'blocked', 'removed'] as const)(
    'rejects a %s workspace without side effects',
    async (entryState) => {
      const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
      const { app, persistSetting } = makeApp({
        runtimes: [runtime],
        entryState,
      });
      const res = await request(app)
        .post('/workspaces/secondary/language')
        .send({ language: 'zh' });
      expect(res.status).toBe(503);
      expect(persistSetting).not.toHaveBeenCalled();
      expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    },
  );

  // 【補足】ランタイムの世代が既に閉じている（WorkspaceGenerationClosedError）場合、設定を書く前に 503 で止まることを検証。
  it('rejects a closed runtime generation before writing settings', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    runtime.generationGuard.assertOpen.mockImplementation(() => {
      throw new WorkspaceGenerationClosedError();
    });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .send({ language: 'zh' });
    expect(res.status).toBe(503);
    expect(persistSetting).not.toHaveBeenCalled();
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
  });

  // 【補足】設定保存の最中に世代が閉じた（ワークスペースが置き換えられた）場合、保存後の確認で 503 となり、
  // 古い世代のランタイムへ言語反映やイベント配信をしないことを検証。
  it('does not sync a replaced generation after persistence', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    const persistSetting = vi.fn(async () => {
      runtime.generationGuard.assertOpen.mockImplementation(() => {
        throw new WorkspaceGenerationClosedError();
      });
    });
    const { app } = makeApp({ runtimes: [runtime], persistSetting });
    expect(
      (
        await request(app)
          .post('/workspaces/secondary/language')
          .send({ language: 'zh' })
      ).status,
    ).toBe(503);
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // 【補足】言語反映（setUserLanguage）の最中に世代が閉じた場合、保存と反映は済んでいても
  // 言語変更イベントは publish せず 503 を返すことを検証。
  it('does not publish after the generation closes during language sync', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    runtime.bridge.setUserLanguage.mockImplementation(async ({ language }) => {
      runtime.generationGuard.assertOpen.mockImplementation(() => {
        throw new WorkspaceGenerationClosedError();
      });
      return { language, sessions: 1, failed: 0 };
    });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .send({ language: 'zh' });
    expect(res.status).toBe(503);
    expect(persistSetting).toHaveBeenCalledOnce();
    expect(runtime.bridge.setUserLanguage).toHaveBeenCalledOnce();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // 【補足】x-qwen-client-id ヘッダーのクライアントが、対象ワークスペースのブリッジに登録されていなければ
  // 400 invalid_client_id で拒否することを検証（他人のクライアント ID でなりすましてイベント発信元を偽らせない）。
  it('validates client ownership against the selected workspace', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .set('x-qwen-client-id', 'foreign-client')
      .send({ language: 'zh' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_client_id');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】クライアント ID の所属確認は「宛先のワークスペース（secondary）のブリッジ」に対して行うことを検証。
  // selected: secondary に登録済みのクライアント → 成功し、イベントに originatorClientId が付く。
  // sibling: 別ワークスペース（primary）に登録されたクライアント → 400。どちらでも primary 側には何も起きない。
  it.each(['selected', 'sibling'] as const)(
    'checks a known %s-workspace client against the addressed bridge',
    async (registration) => {
      const primary = makeRuntime({ trusted: true, cwd: '/primary' });
      const secondary = makeRuntime({ trusted: true, cwd: '/secondary' });
      const owner = registration === 'selected' ? secondary : primary;
      owner.bridge.knownClientIds.mockReturnValue(new Set(['client-1']));
      const { app, persistSetting } = makeApp({
        runtimes: [primary, secondary],
      });
      const res = await request(app)
        .post('/workspaces/secondary/language')
        .set('x-qwen-client-id', 'client-1')
        .send({ language: 'zh' });

      if (registration === 'selected') {
        expect(res.status).toBe(200);
        expect(persistSetting).toHaveBeenCalledOnce();
        expect(
          secondary.bridge.publishWorkspaceEvent,
        ).toHaveBeenCalledExactlyOnceWith({
          type: 'language_changed',
          data: { language: 'zh', outputLanguage: null },
          originatorClientId: 'client-1',
        });
      } else {
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_client_id');
        expect(persistSetting).not.toHaveBeenCalled();
        expect(secondary.bridge.setUserLanguage).not.toHaveBeenCalled();
        expect(secondary.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
      }
      expect(primary.bridge.setUserLanguage).not.toHaveBeenCalled();
      expect(primary.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    },
  );

  // 【補足】保存後に設定を再読み込みし、より優先度の高い設定（例: 別スコープで 'en'）で上書きされていれば、
  // 要求値 'zh' ではなく実効値 'en' を応答・ランタイム反映に使うことを検証。
  it('uses the effective workspace locale after a higher-priority override', async () => {
    vi.mocked(loadSettings).mockReturnValue({
      merged: { general: { language: 'en' } },
    } as ReturnType<typeof loadSettings>);
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    const { app } = makeApp({ runtimes: [runtime] });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .send({ language: 'zh' });
    expect(res.status).toBe(200);
    expect(res.body.language).toBe('en');
    expect(runtime.bridge.setUserLanguage).toHaveBeenCalledWith({
      language: 'en',
      syncOutputLanguage: false,
      scope: 'workspace',
    });
  });

  // 【補足】設定保存は成功しイベント配信だけが失敗した場合、保存済みの変更を失敗扱い（500）にしないことを検証。
  it('does not report a persisted write as failed when event delivery fails', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    runtime.bridge.publishWorkspaceEvent.mockImplementation(() => {
      throw new Error('closed listener');
    });
    const { app } = makeApp({ runtimes: [runtime] });
    expect(
      (
        await request(app)
          .post('/workspaces/secondary/language')
          .send({ language: 'zh' })
      ).status,
    ).toBe(200);
  });

  // 【補足】設定保存が失敗したら 500 を返し、ランタイムへの反映やイベント配信をしないこと、
  // さらに stderr ログにエラー内容とワークスペースパスが含まれることを検証。
  it('does not synchronize a locale when persistence fails', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    const { app } = makeApp({
      runtimes: [runtime],
      persistSetting: vi.fn().mockRejectedValue(new Error('disk full')),
    });
    expect(
      (
        await request(app)
          .post('/workspaces/secondary/language')
          .send({ language: 'zh' })
      ).status,
    ).toBe(500);
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('disk full'),
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('/secondary'),
    );
  });

  // 【補足】保存は成功したが、保存後の設定の再読み込み（loadSettings）が失敗した場合を検証。
  // 保存自体は確定しているので persist_error（500）にはせず 200 を返し、refresh.failed=1 で反映失敗だけを伝える。
  it('distinguishes a failed read-back from an already committed settings write', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });
    vi.mocked(loadSettings).mockImplementation(() => {
      throw new FatalConfigError('invalid post-write settings');
    });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .send({ language: 'zh' });

    expect(persistSetting).toHaveBeenCalledOnce();
    expect(res.status).toBe(200);
    expect(res.body.code).not.toBe('persist_error');
    expect(res.body).toMatchObject({
      language: 'zh',
      outputLanguage: null,
      refresh: { runtimes: 0, sessions: 0, failed: 1 },
    });
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('invalid post-write settings'),
    );
  });

  // 【補足】再読み込み失敗と同時に世代が閉じた場合は、上のケースの 200 ではなく世代チェックを優先して 503 を返すことを検証
  // （世代のフェンス（fence）を失わない）。
  it('keeps the generation fence when post-write settings reload fails', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });
    vi.mocked(loadSettings).mockImplementation(() => {
      runtime.generationGuard.assertOpen.mockImplementation(() => {
        throw new WorkspaceGenerationClosedError();
      });
      throw new FatalConfigError('invalid post-write settings');
    });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .send({ language: 'zh' });

    expect(res.status).toBe(503);
    expect(persistSetting).toHaveBeenCalledOnce();
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // 【補足】ランタイムへの反映で通信エラー（transport-error）や一部セッションの失敗（partial-refresh）が起きても、
  // 保存とイベント配信は 1 回ずつ行われ、200 と refresh の集計で失敗が報告されることを検証。
  // persistSetting の第 5 引数（expect.any(Function)）は保存中に世代を確認するためのコールバック（assertGenerationOpen）。
  it.each(['transport-error', 'partial-refresh'] as const)(
    'reports workspace %s without losing the persisted write or event',
    async (failure) => {
      const primary = makeRuntime({ trusted: true, cwd: '/primary' });
      const secondary = makeRuntime({ trusted: true, cwd: '/secondary' });
      if (failure === 'transport-error') {
        secondary.bridge.setUserLanguage.mockRejectedValue(
          new Error('transport closed'),
        );
      } else {
        secondary.bridge.setUserLanguage.mockResolvedValue({
          language: 'zh',
          sessions: 2,
          failed: 1,
        });
      }
      const { app, persistSetting } = makeApp({
        runtimes: [primary, secondary],
      });
      const res = await request(app)
        .post('/workspaces/secondary/language')
        .send({ language: 'zh' });

      expect(res.status).toBe(200);
      expect(res.body.refresh).toEqual({
        runtimes: failure === 'transport-error' ? 0 : 1,
        sessions: failure === 'transport-error' ? 0 : 2,
        failed: 1,
      });
      expect(persistSetting).toHaveBeenCalledExactlyOnceWith(
        '/secondary',
        SettingScope.Workspace,
        'general.language',
        'zh',
        expect.any(Function),
      );
      expect(
        secondary.bridge.publishWorkspaceEvent,
      ).toHaveBeenCalledExactlyOnceWith({
        type: 'language_changed',
        data: { language: 'zh', outputLanguage: null },
      });
      expect(primary.bridge.setUserLanguage).not.toHaveBeenCalled();
      expect(primary.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
      expect(updateOutputLanguageFile).not.toHaveBeenCalled();
    },
  );

  // 【補足】ワークスペース単位ルートの正常系: workspace スコープで保存し、mutate は strict モードで呼ばれ、
  // 対象ワークスペースのランタイムだけに反映・イベント配信し、ユーザー設定・出力言語ファイル・デーモン自身の言語・
  // 兄弟ワークスペース（primary）には触れないことを検証。
  it('persists a secondary workspace UI language without touching user settings or siblings', async () => {
    const primary = makeRuntime({ trusted: true, cwd: '/primary' });
    const secondary = makeRuntime({ trusted: true, cwd: '/secondary' });
    const { app, persistSetting, mutate } = makeApp({
      runtimes: [primary, secondary],
    });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .send({ language: 'zh' });
    expect(res.status).toBe(200);
    expect(mutate).toHaveBeenCalledWith({ strict: true });
    expect(persistSetting).toHaveBeenCalledExactlyOnceWith(
      '/secondary',
      SettingScope.Workspace,
      'general.language',
      'zh',
      expect.any(Function),
    );
    expect(secondary.bridge.setUserLanguage).toHaveBeenCalledWith({
      language: 'zh',
      syncOutputLanguage: false,
      scope: 'workspace',
    });
    expect(loadSettings).toHaveBeenCalledExactlyOnceWith('/secondary', {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    expect(
      secondary.bridge.publishWorkspaceEvent,
    ).toHaveBeenCalledExactlyOnceWith({
      type: 'language_changed',
      data: { language: 'zh', outputLanguage: null },
    });
    expect(primary.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(primary.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(updateOutputLanguageFile).not.toHaveBeenCalled();
    expect(setLanguageAsync).not.toHaveBeenCalled();
  });

  // 【補足】ACP チャネルが起動していない（cold な）ワークスペースでは SessionNotFoundError になるが、
  // これは失敗ではなく反映対象が無いだけなので 200（failed=0）とし、チャネルを新たに起動しないことを検証。
  it('accepts a cold workspace without starting an ACP channel', async () => {
    const runtime = makeRuntime({
      trusted: true,
      cwd: '/secondary',
      setUserLanguage: async () => {
        throw new SessionNotFoundError('user-language');
      },
    });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });
    const res = await request(app)
      .post('/workspaces/secondary/language')
      .send({ language: 'en' });
    expect(res.status).toBe(200);
    expect(res.body.refresh).toEqual({ runtimes: 0, sessions: 0, failed: 0 });
    expect(persistSetting).toHaveBeenCalledOnce();
  });

  // 【補足】信頼されていないフォルダーのワークスペースへの書き込みは 403 で拒否することを検証（セキュリティ上の境界）。
  it('rejects untrusted workspace writes', async () => {
    const { app, persistSetting } = makeApp({
      runtimes: [makeRuntime({ trusted: false, cwd: '/secondary' })],
    });
    expect(
      (
        await request(app)
          .post('/workspaces/secondary/language')
          .send({ language: 'en' })
      ).status,
    ).toBe(403);
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】存在しないワークスペース ID は 400 で拒否し、代わりに primary（既定）の設定へ書き込むことがないことを検証。
  it('rejects an unknown workspace instead of writing primary settings', async () => {
    const { app, persistSetting } = makeApp();
    expect(
      (
        await request(app)
          .post('/workspaces/missing/language')
          .send({ language: 'en' })
      ).status,
    ).toBe(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース単位ルートでは出力言語の同期をサポートしないため、syncOutputLanguage に false 以外
  // （true・文字列・null）を渡すと 400 invalid_sync_flag になることを検証。
  it.each([true, 'yes', null])(
    'rejects unsupported workspace output-language sync (%s)',
    async (syncOutputLanguage) => {
      const runtime = makeRuntime({ trusted: true, cwd: '/secondary' });
      const { app, persistSetting } = makeApp({ runtimes: [runtime] });
      const res = await request(app)
        .post('/workspaces/secondary/language')
        .send({ language: 'en', syncOutputLanguage });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_sync_flag');
      expect(res.body.error).toEqual(expect.any(String));
      expect(persistSetting).not.toHaveBeenCalled();
      expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
      expect(updateOutputLanguageFile).not.toHaveBeenCalled();
    },
  );

  // 【補足】不正な言語（未知のコード・未指定・数値）には 400 invalid_language と、許可される言語一覧（allowed）を返すことを検証。
  it.each(['xx', undefined, 123])(
    'reports the allowed workspace UI languages for invalid input (%s)',
    async (language) => {
      const { app, persistSetting } = makeApp({
        runtimes: [makeRuntime({ trusted: true, cwd: '/secondary' })],
      });
      const res = await request(app)
        .post('/workspaces/secondary/language')
        .send({ language });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_language');
      expect(res.body.allowed).toEqual(LANGUAGE_CODES);
      expect(res.body.error).toEqual(expect.any(String));
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
  // 【補足】ここからユーザーレベルの POST /language のテスト。未知の言語コードは保存せず 400 で拒否する。
  it('rejects an unknown language code without persisting', async () => {
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/language').send({ language: 'xx' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_language');
    expect(res.body.allowed).toEqual(LANGUAGE_CODES);
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】syncOutputLanguage が boolean 以外なら 400 invalid_sync_flag で拒否することを検証。
  it('rejects a non-boolean syncOutputLanguage', async () => {
    const { app, persistSetting } = makeApp();

    const res = await request(app)
      .post('/language')
      .send({ language: 'zh', syncOutputLanguage: 'yes' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_sync_flag');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】注入したクライアント ID 検証が自分で 400 応答を書いて null を返したら、ルートはそこで処理を止め
  // （二重に応答しない）、設定も保存しないことを検証。
  it('respects the client-id validation rejection', async () => {
    const { app, persistSetting } = makeApp({
      // Matches the real parseAndValidateWorkspaceClientId contract: it
      // writes the 400 response itself and returns null.
      // 本物の parseAndValidateWorkspaceClientId の約束事に合わせている: 400 応答を自分で書き込み、null を返す。
      parseAndValidateClientId: (_req, res) => {
        res
          .status(400)
          .json({ error: 'unknown client', code: 'invalid_client_id' });
        return null;
      },
    });

    const res = await request(app)
      .post('/language')
      .set('X-Qwen-Client-Id', 'unknown-client')
      .send({ language: 'zh' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_client_id');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】ランタイムが 0 個でも成功し、既定（syncOutputLanguage 未指定）では UI 言語だけを User スコープに保存、
  // デーモン自身の言語を切り替え、出力言語ファイルは更新しないことを検証。
  it('succeeds with zero runtimes and persists only the UI language by default', async () => {
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/language').send({ language: 'zh' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      language: 'zh',
      outputLanguage: null,
      refresh: { runtimes: 0, sessions: 0, failed: 0 },
    });
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'general.language',
      'zh',
    );
    expect(vi.mocked(setLanguageAsync)).toHaveBeenCalledWith('zh');
    expect(vi.mocked(updateOutputLanguageFile)).not.toHaveBeenCalled();
  });

  // 【補足】syncOutputLanguage=true なら、解決した出力言語（'zh' → 'Chinese'）も設定に保存し、
  // グローバルな出力言語ファイルにも書き込むこと（保存は計 2 回）を検証。
  it('persists the resolved output language and writes the global file when syncing', async () => {
    const { app, persistSetting } = makeApp();

    const res = await request(app)
      .post('/language')
      .send({ language: 'zh', syncOutputLanguage: true });

    expect(res.status).toBe(200);
    expect(res.body.outputLanguage).toBe('Chinese');
    expect(vi.mocked(updateOutputLanguageFile)).toHaveBeenCalledWith('Chinese');
    expect(persistSetting).toHaveBeenCalledTimes(2);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'general.language',
      'zh',
    );
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'general.outputLanguage',
      'Chinese',
    );
  });

  // 【補足】'auto' は特別な値として保存・反映される一方、応答の language は実際に解決された言語（モックでは 'zh'）になり、
  // 出力言語も 'auto' のまま保持されることを検証。イベントには userLevel: true が付く。
  it('accepts auto and preserves it when output language is synced', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/auto' });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });

    const res = await request(app)
      .post('/language')
      .send({ language: 'auto', syncOutputLanguage: true });

    expect(res.status).toBe(200);
    expect(res.body.language).toBe('zh');
    expect(res.body.outputLanguage).toBe('auto');
    expect(vi.mocked(updateOutputLanguageFile)).toHaveBeenCalledWith('auto');
    expect(persistSetting).toHaveBeenCalledTimes(2);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'general.language',
      'auto',
    );
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'general.outputLanguage',
      'auto',
    );
    expect(vi.mocked(setLanguageAsync)).toHaveBeenCalledWith('auto');
    expect(runtime.bridge.setUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: true,
    });
    expect(runtime.bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'language_changed',
        data: expect.objectContaining({
          language: 'zh',
          outputLanguage: 'auto',
          userLevel: true,
        }),
      }),
    );
  });

  // 【補足】設定保存が失敗したら 500 persist_error を返し、ランタイム反映・イベント配信・デーモン言語切り替えといった
  // 副作用を一切起こさないことを検証。
  it('returns 500 persist_error without side effects when persistence fails', async () => {
    const runtime = makeRuntime({ trusted: true, cwd: '/a' });
    const { app } = makeApp({
      runtimes: [runtime],
      persistSetting: vi.fn(async () => {
        throw new Error('disk full');
      }),
    });

    const res = await request(app).post('/language').send({ language: 'zh' });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('persist_error');
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(vi.mocked(setLanguageAsync)).not.toHaveBeenCalled();
  });

  // 【補足】UI 言語の保存後に出力言語ファイルの書き込みが失敗した場合も 500 persist_error とし、以降の副作用を起こさないことを検証。
  it('returns 500 persist_error when the output-language file write fails', async () => {
    vi.mocked(updateOutputLanguageFile).mockImplementationOnce(() => {
      throw new Error('read-only file system');
    });
    const runtime = makeRuntime({ trusted: true, cwd: '/a' });
    const { app, persistSetting } = makeApp({ runtimes: [runtime] });

    const res = await request(app)
      .post('/language')
      .send({ language: 'zh', syncOutputLanguage: true });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('persist_error');
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateOutputLanguageFile)).toHaveBeenCalledWith('Chinese');
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(vi.mocked(setLanguageAsync)).not.toHaveBeenCalled();
  });

  // 【補足】出力言語設定（general.outputLanguage）の保存だけが失敗した場合も 500 persist_error とし、副作用を起こさないことを検証。
  it('returns 500 persist_error when the output-language setting write fails', async () => {
    const persistSetting = vi.fn(
      async (
        _workspace: string,
        _scope: SettingScope,
        key: string,
      ): Promise<void> => {
        if (key === 'general.outputLanguage') {
          throw new Error('disk full');
        }
      },
    );
    const runtime = makeRuntime({ trusted: true, cwd: '/a' });
    const { app } = makeApp({ runtimes: [runtime], persistSetting });

    const res = await request(app)
      .post('/language')
      .send({ language: 'zh', syncOutputLanguage: true });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('persist_error');
    expect(persistSetting).toHaveBeenCalledTimes(2);
    expect(vi.mocked(updateOutputLanguageFile)).toHaveBeenCalledWith('Chinese');
    expect(runtime.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(runtime.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(vi.mocked(setLanguageAsync)).not.toHaveBeenCalled();
  });

  // 【補足】デーモン自身の i18n 切り替え（setLanguageAsync）が失敗しても、ランタイムへの反映とイベント配信は続行することを検証。
  // このとき出力言語の同期は行わず（syncOutputLanguage: false、outputLanguage: null）になる。
  it('still fans out and publishes without output sync when daemon i18n fails', async () => {
    vi.mocked(setLanguageAsync).mockRejectedValueOnce(new Error('boom'));
    const runtime = makeRuntime({ trusted: true, cwd: '/a' });

    const { app } = makeApp({ runtimes: [runtime] });
    const res = await request(app).post('/language').send({ language: 'auto' });

    expect(res.status).toBe(200);
    expect(res.body.language).toBe('zh');
    expect(runtime.bridge.setUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: false,
    });
    expect(runtime.bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'language_changed',
        data: { language: 'zh', outputLanguage: null, userLevel: true },
      }),
    );
  });

  // 【補足】ユーザーレベルの変更を全ランタイムへ反映（fan-out）する際の扱いを検証:
  // - 信頼済みで反映できたランタイムは runtimes/sessions/failed に合算（2 個、5 セッション、失敗 1+2=3）。
  // - 通信エラーのランタイムは failed に 1 加算（計 4）。ACP チャネルが無いランタイムは失敗に数えない。
  // - 信頼されていないランタイムには言語を反映しないが、言語変更イベントは全ランタイムに配信する。
  it('fans out to trusted runtimes, skipping untrusted and channel-less ones', async () => {
    const refreshed = makeRuntime({
      trusted: true,
      cwd: '/refreshed',
      setUserLanguage: async (params) => ({
        language: params.language,
        sessions: 2,
        failed: 1,
      }),
    });
    const refreshedSecond = makeRuntime({
      trusted: true,
      cwd: '/refreshed-second',
      setUserLanguage: async (params) => ({
        language: params.language,
        sessions: 3,
        failed: 2,
      }),
    });
    const noChannel = makeRuntime({
      trusted: true,
      cwd: '/no-channel',
      setUserLanguage: async () => {
        throw new SessionNotFoundError('user-language');
      },
    });
    const broken = makeRuntime({
      trusted: true,
      cwd: '/broken',
      setUserLanguage: async () => {
        throw new Error('transport closed');
      },
    });
    const untrusted = makeRuntime({ trusted: false, cwd: '/untrusted' });
    const { app } = makeApp({
      runtimes: [refreshed, refreshedSecond, noChannel, broken, untrusted],
      parseAndValidateClientId: () => 'client-1',
    });

    const res = await request(app)
      .post('/language')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ language: 'zh', syncOutputLanguage: true });

    expect(res.status).toBe(200);
    expect(res.body.refresh).toEqual({ runtimes: 2, sessions: 5, failed: 4 });
    expect(refreshed.bridge.setUserLanguage).toHaveBeenCalledWith({
      language: 'zh',
      syncOutputLanguage: true,
    });
    expect(refreshedSecond.bridge.setUserLanguage).toHaveBeenCalledWith({
      language: 'zh',
      syncOutputLanguage: true,
    });
    expect(untrusted.bridge.setUserLanguage).not.toHaveBeenCalled();
    expect(untrusted.bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'language_changed',
        data: expect.objectContaining({ userLevel: true }),
      }),
    );
    expect(refreshed.bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'language_changed',
        data: expect.objectContaining({
          language: 'zh',
          outputLanguage: 'Chinese',
          userLevel: true,
        }),
        originatorClientId: 'client-1',
      }),
    );
    expect(noChannel.bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'language_changed' }),
    );
    expect(broken.bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'language_changed' }),
    );
  });

  // 【補足】あるランタイムでイベント配信が失敗しても、後続のランタイムへの配信は継続されること（失敗の隔離）を検証。
  it('isolates workspace event publication failures', async () => {
    const brokenPublisher = makeRuntime({ trusted: true, cwd: '/broken' });
    brokenPublisher.bridge.publishWorkspaceEvent.mockImplementationOnce(() => {
      throw new Error('event bus closed');
    });
    const laterRuntime = makeRuntime({ trusted: true, cwd: '/later' });
    const { app } = makeApp({
      runtimes: [brokenPublisher, laterRuntime],
    });

    const res = await request(app).post('/language').send({ language: 'zh' });

    expect(res.status).toBe(200);
    expect(res.body.refresh).toEqual({ runtimes: 2, sessions: 0, failed: 0 });
    expect(laterRuntime.bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'language_changed' }),
    );
  });
});
