import {
  ModelRefreshControl,
  ModelRefreshError,
  type ModelRefreshState,
} from '../ModelRefreshControl';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { dp } from './dialogStyles';
import styles from './ModelDialog.module.css';

// 【補足】このファイルの役割: /model 相当のモデル選択ダイアログの中身。
// 左側にモデル一覧（listbox）、右側にハイライト中モデルの詳細（対応モダリティ、コンテキストウィンドウ、
// Base URL、API キーの環境変数名）を表示し、クリックまたは Enter で onSelect(modelId) を呼ぶ。
// App.tsx で DialogShell の子として描画され、mode ごとに App.tsx 側の modelHandlers[mode] が
// 選択結果を処理する（メインモデル切替、fast/voice/vision/advisor/image 用モデルの設定など）。
// models を渡さない場合は useConnection() の connection.models（デーモンが報告するモデル一覧）を使う。

// 【補足】ダイアログの用途。main = 会話に使うメインモデル、fast = 軽量処理用、voice = 音声、
// vision = 画像理解、advisor = 助言役モデル、image = 画像生成【推測】。ユニオン型なので他の値は渡せない。
export type ModelDialogMode =
  | 'main'
  | 'fast'
  | 'voice'
  | 'vision'
  | 'advisor'
  | 'image';

interface ModelDialogProps {
  modelRefresh?: ModelRefreshState;
  mode?: ModelDialogMode;
  loading?: boolean;
  error?: Error;
  onSelect: (modelId: string) => void;
  models?: ModelDialogModel[];
  currentModelId?: string;
  filterModel?: (model: ModelDialogModel) => boolean;
}

// 【補足】一覧の 1 行分のモデル情報。id は選択時に onSelect へ渡す識別子で、末尾に "(authType)" が
// 付いた形式のこともある（getAuthType/getModelName がそれを解析する）。isRuntime は「ランタイム」バッジの
// 表示に使う（実行時に追加された、設定ファイル由来でないモデルを示す【推測】）。
export interface ModelDialogModel {
  id: string;
  baseModelId?: string;
  label?: string;
  authType?: string;
  contextWindow?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isRuntime?: boolean;
}

// 【補足】i18n の翻訳関数 t の型エイリアス（関数型）。ヘルパー関数の引数として受け渡すために定義している。
type T = (key: string, vars?: Record<string, string | number>) => string;

// 【補足】コンテキストウィンドウ（1 回のリクエストで扱える最大トークン数）を "131,072 tokens" のように
// ロケールに合わせた桁区切りで表示する。不明（undefined/0）なら「不明」表示。
function formatContextWindow(size: number | undefined, t: T): string {
  return size
    ? `${size.toLocaleString()} ${t('contextUsage.tokens')}`
    : t('model.contextWindow.unknown');
}

// 【補足】入力モダリティ（テキスト以外に画像/PDF/音声/動画を扱えるか）を "テキスト · 画像 · PDF" の
// ように連結した表示文字列を作る。情報が無い、またはどれも false なら「テキストのみ」。
// `ModelDialogModel['modalities']` はインデックスアクセス型で、そのプロパティの型を取り出す書き方。
function formatModalities(
  modalities: ModelDialogModel['modalities'],
  t: T,
): string {
  if (!modalities) return t('model.modality.textOnly');
  const parts: string[] = [];
  if (modalities.image) parts.push(t('model.modality.image'));
  if (modalities.pdf) parts.push(t('model.modality.pdf'));
  if (modalities.audio) parts.push(t('model.modality.audio'));
  if (modalities.video) parts.push(t('model.modality.video'));
  if (parts.length === 0) return t('model.modality.textOnly');
  return `${t('model.modality.text')} · ${parts.join(' · ')}`;
}

// 【補足】認証種別を返す。authType が無ければ id 末尾の括弧内を取り出す（例: "qwen3-coder(openai)" → "openai"）。
function getAuthType(model: ModelDialogModel): string | undefined {
  if (model.authType) return model.authType;
  const match = model.id.match(/\(([^()]+)\)$/);
  return match?.[1];
}

// 【補足】表示名を返す。label → baseModelId → id から末尾の "(authType)" を除いたもの、の優先順。
function getModelName(model: ModelDialogModel): string {
  if (model.label) return model.label;
  if (model.baseModelId) return model.baseModelId;
  return model.id.replace(/\([^()]+\)$/, '');
}

// 【補足】React の key 用の一意キー。同じ id でもプロバイダー（authType/baseUrl/envKey）が違えば別行なので、
// それらを NUL 文字（'\0'）区切りで連結して衝突を避ける。
function getModelKey(model: ModelDialogModel): string {
  return [
    model.authType ?? '',
    model.id,
    model.baseUrl ?? '',
    model.envKey ?? '',
  ].join('\0');
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.detailRow}>
      <span className={styles.detailLabel}>{label}</span>
      <span className={styles.detailValue}>{value}</span>
    </div>
  );
}

export function ModelDialog({
  modelRefresh,
  mode = 'main',
  loading = false,
  error,
  onSelect,
  models,
  currentModelId,
  filterModel,
}: ModelDialogProps) {
  const connection = useConnection();
  // 【補足】現在のモデル: 呼び出し側が明示した currentModelId を優先し、無ければ接続中セッションのモデル。
  // `??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
  const currentModel = currentModelId ?? connection.currentModel ?? '';
  const availableModels = useMemo(() => {
    const candidates =
      models ?? ((connection.models ?? []) as ModelDialogModel[]);
    return filterModel ? candidates.filter(filterModel) : candidates;
  }, [models, connection.models, filterModel]);
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const isFastMode = mode === 'fast';
  const isVoiceMode = mode === 'voice';
  const isVisionMode = mode === 'vision';
  const currentIdx = availableModels.findIndex((m) => m.id === currentModel);
  // 【補足】初期ハイライト位置: 現在のモデルが一覧にあればその位置。無い場合、fast/advisor/image モードで
  // 何らかのモデルが設定済みなら -1（ハイライトなし。一覧外のモデルが設定されているため先頭を誤って
  // 選ばせない）、それ以外は先頭（0）。
  const initialIndex =
    currentIdx >= 0
      ? currentIdx
      : (isFastMode || mode === 'advisor' || mode === 'image') && currentModel
        ? -1
        : 0;
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  // Follow the current model until the user first navigates: models arrive
  // asynchronously, and the current model itself can change while the dialog
  // is open (e.g. another client sharing the session switches models) — the
  // highlight, detail panel and Enter must track it. Once the user has moved
  // the highlight themselves, it is theirs and must not be stolen.
  //
  // 日本語
  // ユーザーが最初に操作するまでは現在のモデルに追従する: モデル一覧は非同期で届き、ダイアログを
  // 開いている間に現在のモデル自体が変わることもある（例: 同じセッションを共有する別クライアントが
  // モデルを切り替える）。ハイライト・詳細パネル・Enter はそれに追従しなければならない。
  // ユーザーが自分でハイライトを動かしたら、それはユーザーのものなので奪ってはいけない。
  // 【補足】useRef は再描画をまたいで値を保持するが、変更しても再描画を起こさない（フラグ向き）。
  const userNavigatedRef = useRef(false);
  useEffect(() => {
    if (userNavigatedRef.current || availableModels.length === 0) return;
    setActiveIndex(initialIndex);
  }, [availableModels.length, initialIndex]);

  // 【補足】ユーザー操作（キーボード/マウス移動）によるハイライト移動。以後は現在モデルへの追従をやめる。
  const moveHighlight = (index: number) => {
    userNavigatedRef.current = true;
    setActiveIndex(index);
  };

  // Keep the highlight in bounds if the model list refreshes/shrinks while open,
  // so aria-activedescendant, the detail panel and Enter all stay in sync.
  // 開いている間にモデル一覧が更新/縮小してもハイライトを範囲内に保ち、aria-activedescendant・
  // 詳細パネル・Enter の対象がすべて一致し続けるようにする。
  useEffect(() => {
    if (activeIndex >= availableModels.length && availableModels.length > 0) {
      setActiveIndex(availableModels.length - 1);
    }
  }, [availableModels.length, activeIndex]);

  const selectedModel = availableModels[activeIndex];

  // 【補足】確定処理。読み込み中やエラー時は選択を受け付けない（古い/不完全な一覧から選ばせないため）。
  const confirm = (index: number) => {
    const model = availableModels[index];
    if (model && !loading && !error) onSelect(model.id);
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: availableModels.length,
    activeIndex,
    onActiveIndexChange: moveHighlight,
    onConfirm: confirm,
  });

  // 【補足】ハイライト行が見えるようスクロールする。
  useEffect(() => {
    const el = listRef.current?.children[activeIndex] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  // 【補足】描画内容: モデル一覧（空なら読み込み中/エラー/モデルなしのメッセージ）、ハイライト中モデルの詳細、
  // （main モードのみ）モデル一覧の再取得ボタン。qwen-oauth 認証のモデルでは Base URL / API キー行を出さない
  // （OAuth で認証するため、利用者が設定する値ではないから【推測】）。
  return (
    <div className={styles.layout}>
      <div
        className={`${styles.list} ${keyboardMode ? styles.keyboardOnly : ''}`}
        ref={listRef}
        role="listbox"
        tabIndex={0}
        aria-activedescendant={
          activeIndex >= 0 && availableModels.length > 0
            ? `model-opt-${activeIndex}`
            : undefined
        }
        aria-label={
          isFastMode
            ? t('model.setFast')
            : isVoiceMode
              ? t('model.setVoice')
              : isVisionMode
                ? t('model.setVision')
                : mode === 'advisor'
                  ? t('model.setAdvisor')
                  : mode === 'image'
                    ? t('model.setImage')
                    : t('model.select')
        }
        data-web-shell-model-dialog
      >
        {availableModels.length === 0 ? (
          <div className={styles.empty} role={error ? 'alert' : 'status'}>
            {error?.message ??
              t(loading ? 'settings.models.loading' : 'model.none')}
          </div>
        ) : null}
        {availableModels.map((model, index) => {
          const selected = index === activeIndex;
          // Only the first id match is the "current" one. `currentModel` is just
          // an id string, so when two providers expose the same model id we
          // cannot tell them apart here — mark one, consistent with the initial
          // highlight (which also lands on `currentIdx`, the first match).
          // 「現在のモデル」とみなすのは id が最初に一致した行だけ。`currentModel` は単なる id 文字列なので、
          // 2 つのプロバイダーが同じモデル id を公開している場合ここでは区別できない。初期ハイライト
          // （これも最初の一致である `currentIdx` に置かれる）と一貫するよう、1 つだけに印を付ける。
          const isCurrent = index === currentIdx;
          const authType = getAuthType(model);
          return (
            <div
              key={getModelKey(model)}
              id={`model-opt-${index}`}
              role="option"
              // aria-selected marks the actual current model; the roving
              // keyboard highlight is conveyed by aria-activedescendant + the
              // visual `.selected` class, not by aria-selected.
              // aria-selected は実際の現在のモデルを示す。キーボードで動くハイライトは
              // aria-activedescendant と見た目の `.selected` クラスで伝え、aria-selected では表さない。
              aria-selected={isCurrent}
              className={`${styles.row} ${selected ? styles.selected : ''} ${
                isCurrent ? dp('dialog-current') : ''
              }`}
              data-web-shell-model-option
              data-model-id={model.id}
              onClick={() => confirm(index)}
              onMouseMove={() => moveHighlight(index)}
            >
              <span className={styles.number}>{index + 1}.</span>
              {authType ? (
                <span className={styles.provider}>[{authType}]</span>
              ) : null}
              <span className={styles.label}>{getModelName(model)}</span>
              {model.isRuntime ? (
                <span className={styles.badge}>{t('common.runtime')}</span>
              ) : null}
            </div>
          );
        })}
      </div>

      {selectedModel ? (
        <>
          <div className={styles.divider} />
          <div className={styles.detail}>
            <DetailRow
              label={t('model.modality')}
              value={formatModalities(selectedModel.modalities, t)}
            />
            <DetailRow
              label={t('model.contextWindow')}
              value={formatContextWindow(selectedModel.contextWindow, t)}
            />
            {getAuthType(selectedModel) !== 'qwen-oauth' ? (
              <>
                <DetailRow
                  label={t('model.baseUrl')}
                  value={selectedModel.baseUrl ?? t('model.default')}
                />
                <DetailRow
                  label={t('model.apiKey')}
                  value={selectedModel.envKey ?? t('model.notSet')}
                />
              </>
            ) : null}
          </div>
        </>
      ) : null}
      {modelRefresh?.refresh ? (
        <div className={styles.toolbar}>
          <ModelRefreshControl state={modelRefresh} />
          <ModelRefreshError state={modelRefresh} />
        </div>
      ) : null}
    </div>
  );
}
