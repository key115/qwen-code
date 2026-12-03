/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsService } from '@qwen-code/resource';

import { Storage } from '../../config/storage.js';
import { BRAND_ENV_PREFIX } from '../../config/brand.js';
import { runLogger } from '../../utils/runLogger.js';
import { QODER_PROVIDER_ID } from '../modelProvider.js';

// 【補足】このファイルの役割: 「現在のセッションの主モデル（メイン会話で使うモデル）はどれか」を保持する小さな状態クラス。
// - 保持するのは Model オブジェクトそのものではなく (providerId, modelKey) の組（MainModelRef）だけ。
// - 唯一の利用者は modelProviderManager.ts の ModelProviderManager。実際の Model への解決や、
//   どのプロバイダーに問い合わせるかはそちらが行う。
// - 初期値の決定順: 環境変数 `<BRAND_ENV_PREFIX>MODEL` → settings の model.name → 'auto'。
// - 利用者のモデル切り替え操作（ModelProviderManager 経由）で switchTo / switchToKey が呼ばれ、persist=true ならユーザー settings の model.name に書き戻す。

/** 锚点存储形态：归属 providerId + 模型 key，选模对象由持有方按此兑换。 */
// （上の中国語コメントの訳）アンカーの保存形式: 所属 providerId + モデル key。実際のモデル選択オブジェクトへの変換は保持側が行う。
export interface MainModelRef {
  readonly providerId: string;
  readonly modelKey: string;
}

/** user scope settings 里 model 块的形状（anchor 只消费 name）。 */
// （上の中国語コメントの訳）ユーザースコープ settings の model ブロックの形（アンカーは name だけを使う）。
interface UserModelSettingsBlock {
  name?: string;
}

export interface CreateMainModelAnchorOptions {
  /** 项目根目录：求解 settings 档时用于定位 project / local scope；缺省则该档留空。 */
  // （上の中国語コメントの訳）プロジェクトのルートディレクトリ。settings の各段階を解決する際に project / local スコープの
  // 場所を特定するのに使う。省略時はその段階を空とする。
  projectPath?: string;
  /** 进程级 settings 服务：求解 settings 档并承载 persist 写回。 */
  // （上の中国語コメントの訳）プロセス全体で共有する settings サービス。settings の段階解決と、persist 時の書き戻しを担う。
  settingsService?: SettingsService;
}

/**
 * 主模型锚点：解析并维护“当前会话的主模型是谁”，存储形态是 MainModelRef
 * 二元组。职责三项：start() 时按档位求解并锚定默认模型（env >
 * merged settings model.name > 兜底 'auto'，归属按 key 首个斜杠还原），读
 * current()，写 switchTo()。完整 Model 对象与 persist 落盘由持有方
 * （ModelProviderManager）裁决。
 *
 * 日本語（上の中国語コメントの訳）
 * 主モデルのアンカー: 「現在のセッションの主モデルは誰か」を解決・維持する。保存形式は MainModelRef の 2 つ組。
 * 責務は 3 つ: start() で段階に従って既定モデルを解決して固定する（環境変数 > マージ済み settings の model.name >
 * 最終手段 'auto'。所属は key の最初のスラッシュで復元）、current() で読む、switchTo() で書く。
 * 完全な Model オブジェクトや persist によるディスク書き込みの判断は保持側（ModelProviderManager）が行う。
 */
export class MainModelAnchor {
  private readonly projectPath?: string;
  private readonly settingsService?: SettingsService;
  private anchor?: MainModelRef;

  constructor(options: CreateMainModelAnchorOptions) {
    this.projectPath = options.projectPath;
    this.settingsService = options.settingsService;
  }

  /**
   * 生命周期装载（由持有方 start() 调用）：按档位求解并锚定主模型。
   * 已锚定（resume 快照盖回早于 start）时跳过，幂等。
   *
   * 日本語（上の中国語コメントの訳）
   * ライフサイクルの読み込み（保持側の start() から呼ばれる）: 段階に従って主モデルを解決し固定する。
   * 既に固定済み（セッション再開（resume）のスナップショットが start より先に書き戻された）ならスキップする。冪等。
   */
  start(): void {
    // TODO: 初始化 ref 时还需消费 transcript（resume 快照盖回默认链），
    // 等具备 TranscriptManager 后补充。
    // （上の中国語コメントの訳）TODO: ref の初期化時には transcript（会話記録）も参照する必要がある（resume のスナップショットで
    // 既定の解決順を上書き）。TranscriptManager が用意できたら追加する。
    this.anchor ??= this.resolveDefaultRef();
  }

  /** 生命周期卸载：清空锚点与会话态，主模型选择不跨会话泄漏。 */
  // （上の中国語コメントの訳）ライフサイクルの解放: アンカーとセッション状態を消去し、主モデルの選択が別セッションへ漏れないようにする。
  stop(): void {
    this.anchor = undefined;
  }

  /** 读当前锚点；未锚定返回 undefined，由调用方决定是否必须存在。 */
  // （上の中国語コメントの訳）現在のアンカーを読む。未固定なら undefined を返し、必須かどうかは呼び出し側が判断する。
  current(): MainModelRef | undefined {
    return this.anchor;
  }

  /**
   * 切换主模型：盖回锚点二元组（从 Model 取权威二元组的动作由持有方
   * 完成）。persist 为 true 时同步把 modelKey 写回 settings model.name
   * （全局默认主模型）；默认只改本会话内存态。
   *
   * 日本語（上の中国語コメントの訳）
   * 主モデルを切り替える: アンカーの 2 つ組を上書きする（Model から正式な 2 つ組を取り出すのは保持側の仕事）。
   * persist が true なら modelKey を settings の model.name（全体の既定主モデル）に同期的に書き戻す。
   * 既定では、このセッションのメモリ上の状態だけを変える。
   * 【補足】戻り値は「書き戻しが必要な場合に成功したか」。persist 不要なら常に true。書き戻しに失敗しても
   * メモリ上の切り替えは有効のまま。
   */
  switchTo(ref: MainModelRef, persist?: boolean): boolean {
    this.anchor = ref;
    return !persist || this.persistModelName(ref.modelKey);
  }

  /**
   * 按 key 切换主模型：归属按 resolveRef 同一规则从 key 还原。用于目录里
   * 查不到对应 Model（空目录、未加载、待后端校验的透传 key）但仍须记住
   * 用户选择的场景。
   *
   * 日本語（上の中国語コメントの訳）
   * key で主モデルを切り替える: 所属は resolveRef と同じ規則で key から復元する。モデル一覧に対応する Model が
   * 見つからない（一覧が空、未読み込み、バックエンドでの検証待ちでそのまま通す key）が、利用者の選択は覚えておく
   * 必要がある場面で使う。
   */
  switchToKey(modelKey: string, persist?: boolean): boolean {
    return this.switchTo(this.resolveRef(modelKey), persist);
  }

  /**
   * persist 落盘：把 modelKey 写回 user scope settings 的 model.name。根
   * 未绑定时跳过写回而非抢先绑定；写失败只记日志，不影响已生效的会话态。
   *
   * 日本語（上の中国語コメントの訳）
   * persist の書き込み: modelKey をユーザースコープ settings の model.name に書き戻す。settings のルートが
   * まだ束縛されていなければ、先回りして束縛せずに書き戻しをスキップする。書き込み失敗はログに記録するだけで、
   * 既に有効になったセッション状態には影響させない。
   * 【補足】source.mutate は最新の settings 内容を受け取って書き換えるコールバック方式。false を返すと「変更なし」
   * として保存を省略する（同じ値なら無駄な書き込みをしない）。`??=` で model ブロックが無ければ作る。
   */
  private persistModelName(modelKey: string): boolean {
    try {
      const source = this.settingsService?.peekUserSettingsSource(
        Storage.getGlobalSettingsPath(),
      );
      if (!source) {
        runLogger.warn(
          '[main-model-anchor] persist skipped: user settings source is not bound',
        );
        return false;
      }
      source.mutate((latest) => {
        const block = (latest['model'] ??= {}) as Record<string, unknown>;
        if (block['name'] === modelKey) return false;
        block['name'] = modelKey;
        return true;
      });
      return true;
    } catch (error) {
      runLogger.warn(`[main-model-anchor] persist model name failed: ${error}`);
      return false;
    }
  }

  /**
   * 读 merged settings 的 model.name（含 project / local scope 覆盖）。构造材料
   * 缺失、服务未初始化或读失败一律返 undefined，不在锚定期报错。
   *
   * 日本語（上の中国語コメントの訳）
   * マージ済み settings の model.name を読む（project / local スコープによる上書きを含む）。必要な材料が無い、
   * サービスが未初期化、読み込み失敗のいずれでも undefined を返し、アンカー固定時にエラーにしない。
   */
  private readSettingsModelName(): string | undefined {
    if (!this.settingsService || !this.projectPath) return undefined;
    try {
      const settings = this.settingsService.resolve({
        projectPath: this.projectPath,
      });
      return (settings.merged.model as UserModelSettingsBlock | undefined)?.name;
    } catch (error) {
      runLogger.warn(`[main-model-anchor] read user settings failed: ${error}`);
      return undefined;
    }
  }

  /**
   * 按档位求解默认主模型：env > merged settings model.name > 兜底
   * 'auto'。
   *
   * 日本語（上の中国語コメントの訳）
   * 段階に従って既定の主モデルを解決する: 環境変数 > マージ済み settings の model.name > 最終手段 'auto'。
   * 【補足】`||` を使っているので、空文字の環境変数も「未設定」扱いになる。
   */
  private resolveDefaultRef(): MainModelRef {
    return this.resolveRef(
      process.env[`${BRAND_ENV_PREFIX}MODEL`] ||
        this.readSettingsModelName() ||
        'auto',
    );
  }

  /**
   * 从 model key 还原归属：custom provider 的 key 形如
   * `${providerId}/${modelId}`，按首个斜杠拆出归属；不带斜杠的（qoder
   * 官方域 key、兜底 'auto'）归 qoder 域。modelKey 本身保留前缀，跟
   * switchTo() 收到的 Model.key 形态一致。
   *
   * 日本語（上の中国語コメントの訳）
   * model key から所属を復元する: カスタムプロバイダーの key は `${providerId}/${modelId}` の形なので、最初の
   * スラッシュで所属を切り出す。スラッシュを含まない key（qoder 公式ドメインの key や最終手段 'auto'）は qoder 側に属する。
   * modelKey 自体は接頭辞付きのまま保持し、switchTo() が受け取る Model.key の形と一致させる。
   * 【補足】例: "my-openai/gpt-4o" → { providerId: "my-openai", modelKey: "my-openai/gpt-4o" }、
   * "auto" → { providerId: "qoder", modelKey: "auto" }。先頭が '/' の key（slash === 0）も qoder 扱い。
   */
  private resolveRef(modelKey: string): MainModelRef {
    const slash = modelKey.indexOf('/');
    return slash > 0
      ? { providerId: modelKey.slice(0, slash), modelKey }
      : { providerId: QODER_PROVIDER_ID, modelKey };
  }
}
