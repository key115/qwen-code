import { RefreshCwIcon } from 'lucide-react';
import type { useModelRefresh } from '../hooks/useModelRefresh';
import { useI18n } from '../i18n';
import { Button } from './ui/button';

// 【補足】このファイルの役割: モデル一覧の再読み込み（refresh）ボタンと、その失敗表示を提供する。
// 状態は hooks/useModelRefresh.ts の useModelRefresh() が作り、呼び出し元
// （components/ChatEditor.tsx のモデル選択ポップオーバー、components/dialogs/ModelDialog.tsx）から
// state として渡される。デーモンが workspace_model_reload 機能を持たない場合 refresh は undefined となり、
// 両コンポーネントとも何も描画しない。

// 【補足】ReturnType<typeof useModelRefresh> はフックの戻り値の型をそのまま取り出す TypeScript の
// ユーティリティ型。上の `import type` は型だけを参照するため実行時には消える（Java の import とは異なり、
// 値の import と型の import が区別される）。
export type ModelRefreshState = ReturnType<typeof useModelRefresh>;

// 【補足】再読み込みボタン。実行中は disabled にし、アイコンを回転させる
// （motion-reduce: ユーザーが「視差効果を減らす」設定をしていればアニメーションしない）。
export function ModelRefreshControl({ state }: { state?: ModelRefreshState }) {
  const { t } = useI18n();
  if (!state?.refresh) return null;
  const label = t(state.refreshing ? 'model.refreshing' : 'model.refresh');
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      disabled={state.refreshing}
      aria-label={label}
      title={label}
      onClick={() => void state.refresh?.()}
    >
      <RefreshCwIcon
        aria-hidden="true"
        className={
          state.refreshing
            ? 'animate-spin motion-reduce:animate-none'
            : undefined
        }
      />
    </Button>
  );
}

// 【補足】直近の再読み込みが失敗したときのエラーメッセージ。role="alert" で支援技術に即時通知される。
export function ModelRefreshError({ state }: { state?: ModelRefreshState }) {
  const { t } = useI18n();
  if (!state?.refresh || !state.error) return null;
  return (
    <div role="alert" className="text-xs text-destructive">
      {t('model.refreshFailed', { error: state.error })}
    </div>
  );
}
