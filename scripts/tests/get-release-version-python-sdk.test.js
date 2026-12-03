/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Python SDK（PyPI パッケージ qwen-code-sdk）のリリース版番号を決める
// packages/sdk-python/scripts/get-release-version.js の getVersion() を検証するテスト。
// このスクリプトは .github/workflows/release-sdk-python.yml から呼ばれ、出力 JSON
// （releaseTag / releaseVersion / packageVersion / publishChannel / previousReleaseTag /
// resumeExistingRelease）が後続の publish・タグ付け・GitHub Release 作成の入力になる。
// 外部への問い合わせは 3 種類あり、すべてモックに差し替えている:
//   - fetch: PyPI の JSON API（公開済みバージョン一覧）
//   - child_process.execSync: git tag -l / gh release view / git rev-parse
//   - fs.readFileSync: pyproject.toml（PyPI に何も無い初回リリースの基準バージョン）
// 版番号の 2 つの表記に注意:
//   releaseVersion（git タグ用、npm 風）: 0.1.1-preview.0 / 0.1.1-nightly.<時刻>.<hash>
//   packageVersion（PyPI 用、PEP 440）:   0.1.1rc0       / 0.1.1.dev<時刻>
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() は Vitest が import より先に実行（巻き上げ / hoisting）するが、ファクトリが
// 参照する変数はファイル先頭で定義済みでなければならない。ここではモジュールを動的 import
// （loadGetVersion）で読むので、通常の const で定義したモック関数を参照できている。
const fetchMock = vi.fn();
const execSyncMock = vi.fn();
const readFileSyncMock = vi.fn();

vi.mock('node:child_process', () => ({
  execSync: execSyncMock,
}));

vi.mock('node:fs', () => ({
  readFileSync: readFileSyncMock,
}));

// 【補足】Node.js 18+ の組み込み fetch をグローバルごと差し替え、PyPI への実通信を防ぐ。
global.fetch = fetchMock;

const modulePath = '../../packages/sdk-python/scripts/get-release-version.js';

// 【補足】テスト対象をクエリ文字列付き URL で毎回「別モジュール」として import する。
// ESM はモジュールをキャッシュするため、こうしないとモジュール初期化時の状態が
// テスト間で共有されてしまう。毎回新しく読み込むことで各テストを独立させている。
async function loadGetVersion() {
  const mod = await import(`${modulePath}?t=${Date.now()}-${Math.random()}`);
  return mod.getVersion;
}

// 【補足】fetch の戻り値（Response）のうち、スクリプトが使う status / ok / statusText / json() だけを持つ偽物。
function makeResponse({ status = 200, json = {}, statusText = 'OK' } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText,
    json: async () => json,
  };
}

// 【補足】execSync が失敗したとき投げる Error を模す。実物同様 stderr/stdout は Buffer、status は終了コード。
// スクリプトは「release not found」由来の正常な不在と、それ以外の失敗を区別するのでその判定材料になる。
function makeExecError(message, { stderr = '', stdout = '', status } = {}) {
  const error = new Error(message);
  if (stderr) {
    error.stderr = Buffer.from(stderr);
  }
  if (stdout) {
    error.stdout = Buffer.from(stdout);
  }
  if (status !== undefined) {
    error.status = status;
  }
  return error;
}

// 【補足】execSync の timeout オプション超過で投げられる Error を模す。スクリプトの isTimeoutError() が
// code === 'ETIMEDOUT' 等で判定し、原因が分かるタイムアウト専用メッセージに変換することを検証するため。
function makeTimeoutError(command) {
  const error = new Error(`Command failed: ${command}\nSIGTERM`);
  // Real Node.js execSync timeout shape (verified on Node 20+):
  // killed=undefined, signal='SIGTERM', code='ETIMEDOUT'
  // 実際の Node.js の execSync タイムアウト時のエラーの形（Node 20 以降で確認済み）:
  // killed=undefined, signal='SIGTERM', code='ETIMEDOUT'
  error.code = 'ETIMEDOUT';
  error.signal = 'SIGTERM';
  error.status = null;
  return error;
}

// 【補足】execSync の偽実装を作るファクトリ。コマンド文字列で分岐して疑似的な結果を返す:
//   - git rev-parse --short HEAD → gitHash（nightly 版番号の末尾に入る）
//   - git tag -l '<tag>'         → tags[<tag>]（無ければ空文字 = タグ無し）。tagError があれば投げる
//   - gh release view "<tag>"    → releases[<tag>] が文字列なら存在、Error なら投げる、無ければ「not found」
//   - それ以外                    → 想定外のコマンドとして例外（スクリプトが余計なコマンドを打たないことの確認にもなる）
function makeExecSyncMock({
  tags = {},
  tagError = null,
  releases = {},
  gitHash = 'abc1234',
} = {}) {
  return (command) => {
    if (command === 'git rev-parse --short HEAD') {
      return Buffer.from(gitHash);
    }

    const tagMatch = command.match(/^git tag -l '(.+)'$/);
    if (tagMatch) {
      if (tagError) {
        throw tagError;
      }
      return Buffer.from(tags[tagMatch[1]] ?? '');
    }

    const releaseMatch = command.match(
      /^gh release view "(.+)" --json tagName --jq \.tagName$/,
    );
    if (releaseMatch) {
      const releaseName = releaseMatch[1];
      const outcome = releases[releaseName];
      if (outcome instanceof Error) {
        throw outcome;
      }
      if (typeof outcome === 'string') {
        return Buffer.from(outcome);
      }
      throw makeExecError('release not found', { status: 1 });
    }

    throw new Error(`Unexpected execSync command: ${command}`);
  };
}

describe('python sdk get-release-version', () => {
  // 【補足】既定状態: pyproject.toml の version は 0.1.0、PyPI は空、git タグも GitHub Release も無し。
  // 時刻を 2026-04-30T03:15:16Z に固定するのは、nightly 版番号に UTC タイムスタンプ（20260430031516）が
  // 入るため。vi.resetAllMocks() で前のテストの mockImplementation 等を消してから設定し直す。
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-30T03:15:16.000Z'));
    readFileSyncMock.mockReturnValue('version = "0.1.0"\n');
    fetchMock.mockResolvedValue(
      makeResponse({
        json: { releases: {} },
      }),
    );
    execSyncMock.mockImplementation(makeExecSyncMock());
  });

  // 【補足】previousReleaseTag（リリースノートの差分起点）は stable のときだけ設定され、
  // preview / nightly では空文字になることを確認する。preview は既存の preview.0 があるので .1 に進む。
  it('returns empty previousReleaseTag for preview and nightly releases', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.1.1rc0': [{}],
            '0.1.1.dev20260429010101': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.1-preview.0': 'sdk-python-v0.1.1-preview.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseTag: 'v0.1.1-preview.1',
      previousReleaseTag: '',
    });

    await expect(getVersion({ type: 'nightly' })).resolves.toMatchObject({
      releaseTag: 'v0.1.1-nightly.20260430031516.abc1234',
      releaseVersion: '0.1.1-nightly.20260430031516.abc1234',
      packageVersion: '0.1.1.dev20260430031516',
      publishChannel: 'nightly',
      previousReleaseTag: '',
    });
  });

  // 【補足】ここから 4 件は「手動で版番号を指定（override）したのに既に存在する」場合。
  // 手動指定時は自動で番号をずらしたり再開（resume）したりせず、どこで衝突したか
  // （PyPI / git tags / GitHub releases）を列挙して失敗する。人の指定ミスを黙って補正しないため。
  it('fails when an explicit override conflicts with existing PyPI version', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.1rc0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.1-preview.0': 'sdk-python-v0.1.1-preview.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'preview',
        preview_version_override: 'v0.1.1-preview.0',
      }),
    ).rejects.toThrow(
      'Requested preview release 0.1.1-preview.0 already exists on PyPI, GitHub releases.',
    );
  });

  it('fails when an explicit preview override only conflicts with PyPI state', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.1rc0': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'preview',
        preview_version_override: 'v0.1.1-preview.0',
      }),
    ).rejects.toThrow(
      'Requested preview release 0.1.1-preview.0 already exists on PyPI.',
    );
  });

  it('fails when an explicit override conflicts with an existing git tag', async () => {
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        tags: {
          'sdk-python-v0.1.1-preview.0': 'sdk-python-v0.1.1-preview.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'preview',
        preview_version_override: 'v0.1.1-preview.0',
      }),
    ).rejects.toThrow(
      'Requested preview release 0.1.1-preview.0 already exists on git tags.',
    );
  });

  it('fails when an explicit override conflicts with an existing GitHub release', async () => {
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.1-preview.0': 'sdk-python-v0.1.1-preview.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'preview',
        preview_version_override: 'v0.1.1-preview.0',
      }),
    ).rejects.toThrow(
      'Requested preview release 0.1.1-preview.0 already exists on GitHub releases.',
    );
  });

  // 【補足】ここから 3 件は「fail closed（確認できなければ安全側に倒して止まる）」の検証。
  // 存在確認そのものが失敗したのに「存在しない」とみなすと、既存リリースを上書きする危険がある。
  // 特に gh の失敗は、真の「release not found」以外（403 レート制限、'host not found' 等）を不在扱いしない。
  it('fails closed when git tag conflict checks error', async () => {
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        tagError: new Error('git tag failed'),
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).rejects.toThrow(
      'Failed to check git tags for conflicts: git tag failed',
    );
  });

  it('fails if GitHub release lookup errors for reasons other than not found', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
          },
        },
      }),
    );
    const authError = new Error('HTTP 403 rate limited');
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.1-preview.0': authError,
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).rejects.toThrow(
      'Failed to check GitHub releases for conflicts: HTTP 403 rate limited',
    );
  });

  it('fails closed when unrelated lowercase not-found errors occur', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.1-preview.0': makeExecError('host not found'),
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).rejects.toThrow(
      'Failed to check GitHub releases for conflicts: host not found',
    );
  });

  // 【補足】再開（resume）シナリオ: 前回のワークフローが PyPI への公開までは成功し、GitHub Release 作成前に
  // 失敗した状態。PyPI は同じ版番号を二度と受け付けないので、新しい番号に進まず同じ番号で残り工程をやり直す
  // （resumeExistingRelease: true）。
  it('reuses a PyPI version when GitHub release finalization needs to resume', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.1.1rc0': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseTag: 'v0.1.1-preview.0',
      packageVersion: '0.1.1rc0',
      resumeExistingRelease: true,
    });
  });

  // 【補足】stable だけの特例: PyPI にも GitHub Release にもあるが、リリース後の後処理だけが残っている場合も
  // 同じ番号で再開する（preview なら次の番号に進む）。
  it('reuses a stable release when only post-release recovery steps remain', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.0': 'sdk-python-v0.1.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).resolves.toMatchObject({
      releaseTag: 'v0.1.0',
      packageVersion: '0.1.0',
      resumeExistingRelease: true,
    });
  });

  it('returns a manual stable override on the happy path', async () => {
    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'stable',
        stable_version_override: 'v0.2.0',
      }),
    ).resolves.toMatchObject({
      releaseVersion: '0.2.0',
      packageVersion: '0.2.0',
      publishChannel: 'latest',
    });
  });

  // 【補足】ただし手動 override の場合は、完了済みリリースと衝突したら再開せずに失敗する。
  it('fails when an explicit stable override conflicts with a completed release', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.0': 'sdk-python-v0.1.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'stable',
        stable_version_override: 'v0.1.0',
      }),
    ).rejects.toThrow(
      'Requested stable release 0.1.0 already exists on PyPI, GitHub releases.',
    );
  });

  // 【補足】stable の版番号は「最新 preview/nightly のベース版」（例: 0.1.1rc1 → 0.1.1）を昇格させて決める。
  // そのベースが既存の最新 stable（0.2.0）以下なら、版番号が逆行するので失敗させる。
  it('fails when the latest preview base is not newer than the latest stable', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.2.0': [{}],
            '0.1.1rc1': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).rejects.toThrow(
      'Latest preview base 0.1.1 is not newer than latest stable 0.2.0.',
    );
  });

  it('uses the latest nightly base for stable releases when no preview exists', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.2.0.dev20260429010101': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).resolves.toMatchObject({
      releaseTag: 'v0.2.0',
      releaseVersion: '0.2.0',
      packageVersion: '0.2.0',
      previousReleaseTag: 'v0.1.0',
      publishChannel: 'latest',
    });
  });

  it('prefers nightly base over preview when nightly is higher for stable releases', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.1.1rc0': [{}],
            '0.2.0.dev20260429010101': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).resolves.toMatchObject({
      releaseTag: 'v0.2.0',
      releaseVersion: '0.2.0',
      packageVersion: '0.2.0',
      previousReleaseTag: 'v0.1.0',
      publishChannel: 'latest',
    });
  });

  // 【補足】ここから 3 件: stable の候補版番号のタグが既にある場合、勝手にパッチ番号を上げて
  // 「予定と違う版」を出さず、エラーで止めて人に判断（stable_version_override の指定）を求める。
  it('fails instead of patch-bumping a stable release derived from preview when its tag already exists', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.1.1rc0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        tags: {
          'sdk-python-v0.1.1': 'sdk-python-v0.1.1',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).rejects.toThrow(
      'Stable release 0.1.1 derived from the latest preview already exists.',
    );
  });

  it('fails instead of patch-bumping a stable release derived from nightly when its tag already exists', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.2.0.dev20260429010101': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        tags: {
          'sdk-python-v0.2.0': 'sdk-python-v0.2.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).rejects.toThrow(
      'Stable release 0.2.0 derived from the latest nightly already exists.',
    );
  });

  it('fails instead of patch-bumping the current stable version when its tag already exists', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.0.9': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        tags: {
          'sdk-python-v0.1.0': 'sdk-python-v0.1.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).rejects.toThrow(
      'Stable release 0.1.0 already exists. Provide stable_version_override to release a different stable version.',
    );
  });

  it('returns the previous stable tag for stable releases', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.1.1rc0': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).resolves.toMatchObject({
      releaseTag: 'v0.1.1',
      previousReleaseTag: 'v0.1.0',
    });
  });

  // 【補足】タグ用の 0.1.1-preview.2 は、PyPI 用には PEP 440 形式 0.1.1rc2 に変換される。
  it('maps preview versions to PEP 440 package versions', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'preview',
        preview_version_override: 'v0.1.1-preview.2',
      }),
    ).resolves.toMatchObject({
      releaseVersion: '0.1.1-preview.2',
      packageVersion: '0.1.1rc2',
    });
  });

  it('continues the highest prerelease base for preview releases', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.2.0rc0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.2.0-preview.0': 'sdk-python-v0.2.0-preview.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseVersion: '0.2.0-preview.1',
      packageVersion: '0.2.0rc1',
    });
  });

  it('continues the highest nightly-only prerelease base for preview releases', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.2.0.dev20260429010101': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.2.0-preview.0': 'sdk-python-v0.2.0-preview.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseVersion: '0.2.0-preview.1',
      packageVersion: '0.2.0rc1',
    });
  });

  // 【補足】自動採番の preview は、PyPI・GitHub Release ともに使用済みの番号を飛ばし、未使用の番号
  // （ここでは preview.3）まで進む。getVersion() 内の while ループの動作確認。
  it('keeps bumping preview slots until it finds an unused iteration', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.1.1rc0': [{}],
            '0.1.1rc1': [{}],
            '0.1.1rc2': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.1-preview.0': 'sdk-python-v0.1.1-preview.0',
          'sdk-python-v0.1.1-preview.1': 'sdk-python-v0.1.1-preview.1',
          'sdk-python-v0.1.1-preview.2': 'sdk-python-v0.1.1-preview.2',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseVersion: '0.1.1-preview.3',
      packageVersion: '0.1.1rc3',
      resumeExistingRelease: false,
    });
  });

  // 【補足】nightly は時刻＋コミットハッシュで一意になるはずなので、衝突したら番号をずらさず異常として止める。
  it('throws on nightly conflicts instead of silently changing the timestamped version', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.1.dev20260430031516': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.1-nightly.20260430031516.abc1234':
            'sdk-python-v0.1.1-nightly.20260430031516.abc1234',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'nightly' })).rejects.toThrow(
      'Nightly version conflict for 0.1.1.dev20260430031516',
    );
  });

  // 【補足】PyPI API の 503 等は失敗として扱う（空一覧とみなすと既存版と衝突する番号を出しかねない）。
  // 一方 404 は「パッケージがまだ PyPI に無い＝初回リリース」として正常扱いする（次のテスト）。
  it('throws when PyPI metadata fetch is not ok', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        status: 503,
        statusText: 'Service Unavailable',
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).rejects.toThrow(
      'Failed to fetch PyPI metadata: 503 Service Unavailable',
    );
  });

  it('treats a PyPI 404 as a first-release scenario', async () => {
    fetchMock.mockResolvedValue(makeResponse({ status: 404 }));

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).resolves.toMatchObject({
      releaseTag: 'v0.1.0',
      releaseVersion: '0.1.0',
      packageVersion: '0.1.0',
      previousReleaseTag: '',
      publishChannel: 'latest',
    });
  });

  // 【補足】yanked（PyPI で取り下げ済み）のファイルしかない版は、ベース版や previousReleaseTag の計算から除外する。
  it('ignores fully yanked PyPI versions', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{ yanked: true }],
            '0.0.9': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'stable' })).resolves.toMatchObject({
      releaseTag: 'v0.1.0',
      releaseVersion: '0.1.0',
      packageVersion: '0.1.0',
      previousReleaseTag: 'v0.0.9',
    });
  });

  it('detects yanked versions as conflicts on PyPI', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{ yanked: true }],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    // 0.1.0 is yanked so base-version computation ignores it and derives 0.1.0
    // from pyproject.toml, but conflict detection sees it on PyPI. Since it has
    // no GitHub release, the script resumes the existing release.
    // 0.1.0 は yanked なのでベース版の計算では無視され、pyproject.toml から 0.1.0 が導かれる。
    // しかし衝突検出では PyPI 上に存在すると判定される。GitHub Release は無いので、
    // スクリプトは既存リリースの再開（resume）として扱う。
    // 【補足】PyPI は yanked 版でも同じ番号での再アップロードを許さないため、存在扱いが正しい。
    await expect(getVersion({ type: 'stable' })).resolves.toMatchObject({
      releaseTag: 'v0.1.0',
      packageVersion: '0.1.0',
      resumeExistingRelease: true,
    });
  });

  // 【補足】stable の手動指定が最新 stable より古ければ拒否。同じ版は「古い」扱いではないが、
  // 既存リリースとの衝突チェックで失敗する（次のテスト）。
  it('rejects stable_version_override that is older than latest stable', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.5.0': [{}],
          },
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(
      getVersion({
        type: 'stable',
        stable_version_override: 'v0.1.0',
      }),
    ).rejects.toThrow(
      'stable_version_override 0.1.0 is older than latest stable 0.5.0',
    );
  });

  it('allows stable_version_override equal to latest stable', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.5.0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.5.0': 'sdk-python-v0.5.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    // Equal version already exists, so the override conflict check fires
    // 同じ版が既に存在するので、override の衝突チェックで失敗する。
    await expect(
      getVersion({
        type: 'stable',
        stable_version_override: 'v0.5.0',
      }),
    ).rejects.toThrow(
      'Requested stable release 0.5.0 already exists on PyPI, GitHub releases.',
    );
  });

  // 【補足】PyPI に版が 1 つも無いときは pyproject.toml の version（0.1.0）を基準にする。
  it('uses pyproject.toml version for first preview release when PyPI has no versions', async () => {
    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseTag: 'v0.1.0-preview.0',
      releaseVersion: '0.1.0-preview.0',
      packageVersion: '0.1.0rc0',
    });
  });

  it('uses pyproject.toml version for first nightly release when PyPI has no versions', async () => {
    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'nightly' })).resolves.toMatchObject({
      releaseTag: 'v0.1.0-nightly.20260430031516.abc1234',
      releaseVersion: '0.1.0-nightly.20260430031516.abc1234',
      packageVersion: '0.1.0.dev20260430031516',
    });
  });

  // 【補足】pyproject.toml が 0.2.0 で、既存 preview も 0.2.0rc0 なら、同じベースのまま preview.1 に進む。
  it('continues the prerelease base when it equals the stable baseline', async () => {
    readFileSyncMock.mockReturnValue('version = "0.2.0"\n');
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.2.0rc0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.2.0-preview.0': 'sdk-python-v0.2.0-preview.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseVersion: '0.2.0-preview.1',
      packageVersion: '0.2.0rc1',
    });
  });

  // 【補足】orphan git tag: タグだけあって PyPI にも GitHub Release にも無い番号。その番号は飛ばすが、
  // 後で調査できるよう GitHub Actions の警告アノテーション（::warning::）を stderr に出すことを確認する。
  // vi.spyOn(console, 'error') で出力を横取りし、最後に mockRestore() で元に戻す。
  it('emits a warning when skipping a preview slot due to an orphan git tag', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        tags: {
          'sdk-python-v0.1.1-preview.0': 'sdk-python-v0.1.1-preview.0',
        },
      }),
    );

    const consoleSpy = vi.spyOn(console, 'error');
    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).resolves.toMatchObject({
      releaseVersion: '0.1.1-preview.1',
      packageVersion: '0.1.1rc1',
    });

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('::warning::Orphan git tag'),
    );
    consoleSpy.mockRestore();
  });

  // 【補足】再開時、今出そうとしている v0.2.0 自身を「前回のリリース」と誤認せず、v0.1.0 を返すこと。
  // 誤認するとリリースノートの差分が空になってしまう。
  it('excludes current release from previousReleaseTag on resume', async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        json: {
          releases: {
            '0.1.0': [{}],
            '0.2.0': [{}],
            '0.2.0rc0': [{}],
          },
        },
      }),
    );
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.2.0': 'sdk-python-v0.2.0',
        },
      }),
    );

    const getVersion = await loadGetVersion();

    const result = await getVersion({ type: 'stable' });
    expect(result).toMatchObject({
      releaseTag: 'v0.2.0',
      previousReleaseTag: 'v0.1.0',
      resumeExistingRelease: true,
    });
  });

  // 【補足】ここから 3 件: 各外部コマンドのタイムアウト（gh はネットワーク 30 秒、git はローカル 10 秒）が、
  // 汎用の「Failed to check ...」ではなく原因の分かる専用メッセージになることを確認する。
  it('throws a timeout error when gh release view times out', async () => {
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        releases: {
          'sdk-python-v0.1.0-preview.0': makeTimeoutError(
            'gh release view "sdk-python-v0.1.0-preview.0"',
          ),
        },
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).rejects.toThrow(
      'gh release view timed out after 30s checking "sdk-python-v0.1.0-preview.0" — GitHub API may be unavailable',
    );
  });

  it('throws a timeout error when git tag -l times out', async () => {
    execSyncMock.mockImplementation(
      makeExecSyncMock({
        tagError: makeTimeoutError('git tag -l'),
      }),
    );

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'preview' })).rejects.toThrow(
      'git tag -l timed out after 10s — local git may be unresponsive',
    );
  });

  it('throws a timeout error when git rev-parse times out', async () => {
    execSyncMock.mockImplementation((command) => {
      if (command === 'git rev-parse --short HEAD') {
        throw makeTimeoutError('git rev-parse --short HEAD');
      }
      return makeExecSyncMock()(command);
    });

    const getVersion = await loadGetVersion();

    await expect(getVersion({ type: 'nightly' })).rejects.toThrow(
      'git rev-parse timed out after 10s — local git may be unresponsive',
    );
  });
});
