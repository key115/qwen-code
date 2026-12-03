// 【補足】このファイルの役割: 入力欄（composer）の入力履歴（↑↓キーで過去の入力を呼び出す機能、
// Ctrl+R 風の逆方向検索）を管理するフック。履歴はブラウザの localStorage に
// ワークスペースごとのキーで保存し、さらに daemon 側の「正」の履歴（remote）と統合する。
// - 呼び出し元: client/hooks/useComposerCore.ts（プロンプト履歴とシェルコマンド履歴の 2 つを生成、
//   applyRemoteEntries で daemon 履歴を反映、pushInputHistoryEntry で遅延した受理の記録）
// - 上限値の共有: packages/core/src/utils/input-history.ts（CLI と同じ上限を使う）
// 【補足】localStorage 上のキー構成:
//   <key>                 … 履歴本体（古い→新しい順の文字列配列）
//   <key>:pending-remote  … 送信済みだが daemon の履歴でまだ確認できていない項目
//   <key>:remote-source   … 直近の統合で daemon 由来と判明した項目（由来の記録）
import { useCallback, useEffect, useRef } from 'react';
import {
  MAX_INPUT_HISTORY_ENTRIES,
  MAX_INPUT_HISTORY_ENTRY_CHARS,
} from '@qwen-code/qwen-code-core/utils/input-history.js';

const DEFAULT_STORAGE_KEY = 'qwen-web-shell-history';
const DEFAULT_SHELL_STORAGE_KEY = 'qwen-web-shell-command-history';
const MAX_HISTORY = MAX_INPUT_HISTORY_ENTRIES;
const MAX_PENDING_REMOTE_ENTRIES = MAX_HISTORY;
const MAX_MISSED_SNAPSHOTS = 2;
// 【補足】MAX_MISSED_SNAPSHOTS: 保留中の項目が daemon の新しい履歴リビジョンに何回現れなければ
// 「期限切れ」とみなすか。リビジョンが 2 回進んでも現れなければ破棄（または履歴に残す）。

// 【補足】ワークスペースのパスを URL エンコードしてキーに付け、ワークスペースごとに履歴を分ける。
export function getPromptHistoryStorageKey(workspaceCwd?: string): string {
  return workspaceCwd
    ? `${DEFAULT_STORAGE_KEY}:${encodeURIComponent(workspaceCwd)}`
    : DEFAULT_STORAGE_KEY;
}

export function getShellHistoryStorageKey(workspaceCwd?: string): string {
  return workspaceCwd
    ? `${DEFAULT_SHELL_STORAGE_KEY}:${encodeURIComponent(workspaceCwd)}`
    : DEFAULT_SHELL_STORAGE_KEY;
}

/**
 * Merges local entries with authoritative daemon entries (both oldest-to-newest).
 * Keeps unique local-only entries first so pre-existing browser history is not
 * lost, then appends canonical server entries at the newest tail.
 *
 * 日本語
 * ローカルの項目と、権威ある daemon の項目（どちらも古い→新しい順）を統合する。
 * 既存のブラウザ履歴が失われないよう、ローカルにしか無い一意の項目を先に残し、
 * その後ろ（最新側）にサーバーの正規の項目を追加する。
 * 【補足】previousRemoteEntries は前回 daemon 由来だった項目。これらはローカル専用とみなさず除外する。
 * null（由来不明）の場合は除外しない。結果は最大 MAX_HISTORY 件。
 */
export function mergeRemoteInputHistory(
  localEntries: readonly string[],
  remoteEntries: readonly string[],
  previousRemoteEntries: readonly string[] | null = [],
): string[] {
  const remoteSeen = new Set<string>();
  const remoteNewestFirst: string[] = [];
  for (let i = remoteEntries.length - 1; i >= 0; i--) {
    const entry = remoteEntries[i];
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      remoteSeen.has(entry)
    )
      continue;
    remoteSeen.add(entry);
    remoteNewestFirst.push(entry);
    if (remoteNewestFirst.length >= MAX_HISTORY) break;
  }
  const normalizedRemote = remoteNewestFirst.reverse();
  // Missing provenance makes the old window ambiguous. Never infer that all
  // its entries were remote and discard independent local history from text
  // overlap alone.
  // 由来（provenance）の記録が無いと、古い範囲がどこから来たか曖昧になる。その全項目が
  // remote 由来だったと推測し、テキストの重複だけを根拠に独立したローカル履歴を捨ててはならない。
  for (const entry of previousRemoteEntries ?? []) remoteSeen.add(entry);

  const localOnlyNewestFirst: string[] = [];
  for (let i = localEntries.length - 1; i >= 0; i--) {
    const entry = localEntries[i];
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      remoteSeen.has(entry)
    ) {
      continue;
    }
    remoteSeen.add(entry);
    localOnlyNewestFirst.push(entry);
    if (localOnlyNewestFirst.length >= MAX_HISTORY) break;
  }

  const local = localOnlyNewestFirst.reverse();
  const retainedLocals =
    normalizedRemote.length === 0
      ? local
      : local.slice(-Math.min(local.length, MAX_HISTORY - 1));
  const remoteSlots = MAX_HISTORY - retainedLocals.length;
  // Preserve independent local entries ahead of older remote entries, but
  // keep an incoming remote item visible when local history fills the window.
  // 独立したローカル項目は古い remote 項目より前に残すが、ローカル履歴が上限を埋めている場合でも
  // 新着の remote 項目が少なくとも 1 件は見えるようにする（retainedLocals を MAX_HISTORY-1 件に制限）。
  return [
    ...retainedLocals,
    ...normalizedRemote.slice(
      Math.max(0, normalizedRemote.length - remoteSlots),
    ),
  ];
}

// 【補足】戻り値: 正常なら配列（未保存なら空配列）、読み込み/解析に失敗したら null。
// null と [] を区別することで、呼び出し側が「読めなかった」場合に既存データを保持できる。
function readHistory(storageKey: string): string[] | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v) => typeof v === 'string')
      : [];
  } catch {
    return null;
  }
}

// 【補足】daemon での確認待ちの項目。seenRemoteRevision=送信時に見ていた daemon 履歴のリビジョン、
// missedRemoteSnapshots=新しいリビジョンに現れなかった回数、
// hadLocalBefore=送信前からローカル履歴にあった（期限切れでも消さない）。
interface PendingRemoteEntry {
  text: string;
  seenRemoteRevision?: string;
  missedRemoteSnapshots: number;
  hadLocalBefore?: boolean;
}

function getPendingRemoteStorageKey(storageKey: string): string {
  return `${storageKey}:pending-remote`;
}

function getRemoteSourceStorageKey(storageKey: string): string {
  return `${storageKey}:remote-source`;
}

function loadRemoteSource(storageKey: string): Set<string> | null {
  const sourceKey = getRemoteSourceStorageKey(storageKey);
  try {
    if (localStorage.getItem(sourceKey) === null) return null;
    const entries = readHistory(sourceKey);
    return entries === null ? null : new Set(entries);
  } catch {
    // Do not discard local history just because provenance cannot be read.
    // 由来の記録が読めないというだけで、ローカル履歴を捨ててはならない。
    return new Set();
  }
}

// 【補足】保存済みの保留項目を読み込み、検証・正規化する。旧形式（文字列のみ）にも対応し、
// 空文字・長すぎる項目は除外、同じテキストは後のものを優先して重複を除く。
function loadPendingRemoteHistory(storageKey: string): PendingRemoteEntry[] {
  try {
    const raw = localStorage.getItem(getPendingRemoteStorageKey(storageKey));
    if (!raw) return [];
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    const entries: PendingRemoteEntry[] = [];
    for (const value of data) {
      let entry: PendingRemoteEntry;
      if (typeof value === 'string') {
        entry = {
          text: value,
          missedRemoteSnapshots: 0,
          hadLocalBefore: true,
        };
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const candidate = value as Record<string, unknown>;
        if (typeof candidate['text'] !== 'string') continue;
        const missed = candidate['missedRemoteSnapshots'];
        entry = {
          text: candidate['text'],
          ...(candidate['hadLocalBefore'] === true
            ? { hadLocalBefore: true }
            : {}),
          ...(typeof candidate['seenRemoteRevision'] === 'string'
            ? { seenRemoteRevision: candidate['seenRemoteRevision'] }
            : {}),
          missedRemoteSnapshots:
            typeof missed === 'number' && Number.isFinite(missed)
              ? Math.min(
                  MAX_MISSED_SNAPSHOTS - 1,
                  Math.max(0, Math.floor(missed)),
                )
              : 0,
        };
      } else {
        continue;
      }
      const text = entry.text.trim();
      if (text.length === 0 || text.length > MAX_INPUT_HISTORY_ENTRY_CHARS) {
        continue;
      }
      const duplicate = entries.findIndex(
        (candidate) => candidate.text.trim() === text,
      );
      if (duplicate !== -1) entries.splice(duplicate, 1);
      if (entry.hadLocalBefore !== true) delete entry.hadLocalBefore;
      entries.push({ ...entry, text });
    }
    return entries.slice(-MAX_PENDING_REMOTE_ENTRIES);
  } catch {
    return [];
  }
}

function savePendingRemoteHistory(
  storageKey: string,
  pending: readonly PendingRemoteEntry[],
): void {
  try {
    localStorage.setItem(
      getPendingRemoteStorageKey(storageKey),
      JSON.stringify(pending.slice(-MAX_PENDING_REMOTE_ENTRIES)),
    );
  } catch {
    // Remote confirmation remains best-effort when browser storage is unavailable.
    // ブラウザのストレージが使えない場合、remote での確認はベストエフォートのままとする。
  }
}

function loadHistory(
  storageKey: string,
  fallbackStorageKey?: string,
): string[] | null {
  const history = readHistory(storageKey);
  return history?.length === 0 && fallbackStorageKey
    ? readHistory(fallbackStorageKey)
    : history;
}

function saveHistory(storageKey: string, history: string[]) {
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify(history.slice(-MAX_HISTORY)),
    );
    return true;
  } catch {
    // Ignore storage failures in private browsing or restricted contexts.
    // プライベートブラウジングや制限された環境でのストレージ失敗は無視する。
    return false;
  }
}

// 【補足】フックの外から履歴に 1 件追加する関数（直前と同じなら追加しない）。
// useComposerCore.ts で、送信の受理が遅れて届いた（ワークスペース切替後など）場合に使われる。
export function pushInputHistoryEntry(
  storageKey: string,
  text: string,
  fallbackStorageKey?: string,
): void {
  const history = loadHistory(storageKey, fallbackStorageKey) ?? [];
  if (history[history.length - 1] === text) {
    if (fallbackStorageKey && readHistory(storageKey)?.length === 0) {
      saveHistory(storageKey, history);
    }
    return;
  }
  history.push(text);
  if (history.length > MAX_HISTORY) history.shift();
  saveHistory(storageKey, history);
}

// 【補足】フック本体。引数: storageKey=保存先キー、fallbackStorageKey=保存先が空のときに読む旧キー、
// remoteHistoryEnabled=daemon 履歴との同期を行うか。
// 状態はすべて useRef で保持しており、履歴の変化自体は再描画を起こさない
// （呼び出し側が戻り値の文字列を入力欄に設定する）。
// indexRef: ↑↓ナビゲーション中の位置（-1=非ナビゲーション）、draftRef: ナビゲーション開始前の下書き、
// searchIndexRef: 逆方向検索の現在位置、mutationVersionRef: ローカル変更の世代番号。
export function useInputHistory(
  storageKey = DEFAULT_STORAGE_KEY,
  fallbackStorageKey?: string,
  remoteHistoryEnabled = false,
) {
  const storageKeyRef = useRef(storageKey);
  const fallbackStorageKeyRef = useRef(fallbackStorageKey);
  const loadedStorageKeyRef = useRef(storageKey);
  const loadedFallbackStorageKeyRef = useRef(fallbackStorageKey);
  storageKeyRef.current = storageKey;
  fallbackStorageKeyRef.current = fallbackStorageKey;
  const historyRef = useRef<string[]>([]);
  const historyLoadedRef = useRef(false);
  const unsavedHistoryRef = useRef(false);
  const pendingRemoteEntriesRef = useRef<PendingRemoteEntry[]>([]);
  const remoteSourceRef = useRef<Set<string> | null>(null);
  // 【補足】初回描画時に一度だけ localStorage から同期的に読み込む（useState の遅延初期化の代わり）。
  if (!historyLoadedRef.current) {
    historyRef.current = loadHistory(storageKey, fallbackStorageKey) ?? [];
    pendingRemoteEntriesRef.current = loadPendingRemoteHistory(storageKey);
    remoteSourceRef.current = loadRemoteSource(storageKey);
    historyLoadedRef.current = true;
  }
  const indexRef = useRef<number>(-1);
  const draftRef = useRef<string>('');
  const searchIndexRef = useRef<number>(-1);
  const mutationVersionRef = useRef<number>(0);
  const remoteHistoryEnabledRef = useRef(remoteHistoryEnabled);
  remoteHistoryEnabledRef.current = remoteHistoryEnabled;
  const seenRemoteRevisionRef = useRef<string | undefined>(undefined);

  // 【補足】保存先キー（＝ワークスペース）が変わったら、履歴とナビゲーション状態を読み直す。
  useEffect(() => {
    if (
      loadedStorageKeyRef.current === storageKey &&
      loadedFallbackStorageKeyRef.current === fallbackStorageKey
    ) {
      return;
    }
    loadedStorageKeyRef.current = storageKey;
    loadedFallbackStorageKeyRef.current = fallbackStorageKey;
    historyRef.current = loadHistory(storageKey, fallbackStorageKey) ?? [];
    unsavedHistoryRef.current = false;
    indexRef.current = -1;
    draftRef.current = '';
    searchIndexRef.current = -1;
    mutationVersionRef.current++;
    pendingRemoteEntriesRef.current = loadPendingRemoteHistory(storageKey);
    remoteSourceRef.current = loadRemoteSource(storageKey);
    seenRemoteRevisionRef.current = undefined;
  }, [fallbackStorageKey, storageKey]);

  // 【補足】保存に失敗した未保存の履歴があればメモリ上のものを、そうでなければ localStorage の
  // 最新値を読む（別タブでの追加も反映される）。
  const readCurrentHistory = useCallback(() => {
    if (unsavedHistoryRef.current) return historyRef.current;
    return (
      loadHistory(storageKeyRef.current, fallbackStorageKeyRef.current) ??
      historyRef.current
    );
  }, []);

  const getMutationVersion = useCallback(() => mutationVersionRef.current, []);

  // 【補足】送信した入力を履歴に追加する。daemon 同期が有効なら、確認待ち（pending）としても記録する。
  // keepLocalOnRemoteMiss=true なら、daemon で確認できなくてもローカル履歴から消さない。
  const push = useCallback(
    (text: string, { keepLocalOnRemoteMiss = false } = {}) => {
      const h = readCurrentHistory();
      mutationVersionRef.current++;
      if (remoteHistoryEnabledRef.current) {
        const normalized = text.trim();
        const previous = pendingRemoteEntriesRef.current.find(
          (entry) => entry.text === normalized,
        );
        const next = pendingRemoteEntriesRef.current.filter(
          (entry) => entry.text !== normalized,
        );
        if (
          normalized.length > 0 &&
          normalized.length <= MAX_INPUT_HISTORY_ENTRY_CHARS
        ) {
          next.push({
            ...previous,
            text: normalized,
            ...(keepLocalOnRemoteMiss ||
            (previous === undefined &&
              h.some((entry) => entry.trim() === normalized) &&
              remoteSourceRef.current?.has(normalized) !== true)
              ? { hadLocalBefore: true }
              : {}),
            seenRemoteRevision: seenRemoteRevisionRef.current,
            missedRemoteSnapshots: 0,
          });
        }
        pendingRemoteEntriesRef.current = next.slice(
          -MAX_PENDING_REMOTE_ENTRIES,
        );
        savePendingRemoteHistory(
          storageKeyRef.current,
          pendingRemoteEntriesRef.current,
        );
      }
      if (h[h.length - 1] === text) {
        if (
          unsavedHistoryRef.current ||
          (fallbackStorageKeyRef.current &&
            readHistory(storageKeyRef.current)?.length === 0)
        ) {
          unsavedHistoryRef.current = !saveHistory(storageKeyRef.current, h);
        }
        return;
      }
      historyRef.current = h;
      h.push(text);
      if (h.length > MAX_HISTORY) h.shift();
      unsavedHistoryRef.current = !saveHistory(storageKeyRef.current, h);
      indexRef.current = -1;
    },
    [readCurrentHistory],
  );

  // 【補足】daemon から受け取った履歴を統合する。戻り値は履歴が変化したかどうか。
  // 手順:
  // 1) expectedMutationVersion が現在と違えば（取得中にローカル変更があれば）適用しない
  // 2) 確認待ちの各項目を分類: daemon 履歴に現れた → 確認済み / 不正な長さ → 期限切れ /
  //    リビジョンが同じ → 継続 / リビジョンが進んだのに現れない → 回数を数え、上限で期限切れ
  // 3) 確認済み・期限切れ・確認待ちだった項目をローカル側から除き（送信前からあった項目は残す）、
  //    mergeRemoteInputHistory で統合し、末尾に確認待ちの項目を足す
  // 4) 由来の記録（remote-source）と履歴を保存する
  const applyRemoteEntries = useCallback(
    (
      remoteEntries: readonly string[],
      expectedMutationVersion?: number,
      remoteRevision?: string,
    ): boolean => {
      if (
        expectedMutationVersion !== undefined &&
        expectedMutationVersion !== mutationVersionRef.current
      ) {
        return false;
      }
      const current = readCurrentHistory();
      const normalizedRevision =
        typeof remoteRevision === 'string' ? remoteRevision.trim() : undefined;
      if (normalizedRevision) {
        seenRemoteRevisionRef.current = normalizedRevision;
      }
      const remoteSet = new Set(remoteEntries);
      const previouslyPendingSet = new Set(
        (remoteHistoryEnabledRef.current
          ? pendingRemoteEntriesRef.current
          : []
        ).map((entry) => entry.text),
      );
      const confirmedPending = new Set<string>();
      const expiredPending = new Set<string>();
      const preservedLocalExpired = new Set<string>();
      const pending: PendingRemoteEntry[] = [];
      if (remoteHistoryEnabledRef.current) {
        for (const entry of pendingRemoteEntriesRef.current) {
          if (remoteSet.has(entry.text)) {
            confirmedPending.add(entry.text);
            continue;
          }
          const entryLength = entry.text.trim().length;
          if (
            entryLength === 0 ||
            entryLength > MAX_INPUT_HISTORY_ENTRY_CHARS
          ) {
            if (!entry.hadLocalBefore) expiredPending.add(entry.text);
            else preservedLocalExpired.add(entry.text);
            continue;
          }
          if (
            !normalizedRevision ||
            !entry.seenRemoteRevision ||
            entry.seenRemoteRevision === normalizedRevision
          ) {
            pending.push({
              ...entry,
              seenRemoteRevision:
                entry.seenRemoteRevision || normalizedRevision,
            });
            continue;
          }
          if (entry.missedRemoteSnapshots + 1 < MAX_MISSED_SNAPSHOTS) {
            pending.push({
              ...entry,
              seenRemoteRevision: normalizedRevision,
              missedRemoteSnapshots: entry.missedRemoteSnapshots + 1,
            });
          } else if (!entry.hadLocalBefore) {
            expiredPending.add(entry.text);
          } else {
            preservedLocalExpired.add(entry.text);
          }
        }
        pendingRemoteEntriesRef.current = pending;
        savePendingRemoteHistory(storageKeyRef.current, pending);
      }
      const beforeMerge = current.filter(
        (entry) =>
          (!confirmedPending.has(entry.trim()) &&
            !expiredPending.has(entry.trim()) &&
            !previouslyPendingSet.has(entry.trim())) ||
          preservedLocalExpired.has(entry.trim()),
      );
      const merged = [
        ...mergeRemoteInputHistory(
          beforeMerge,
          remoteEntries,
          remoteSourceRef.current === null
            ? null
            : [...remoteSourceRef.current],
        ),
        ...pending.map((entry) => entry.text),
      ].slice(-MAX_HISTORY);
      // Remember only remote entries that survived into this bounded merged
      // window. Older entries evicted by the daemon must not become local-only.
      // 上限付きの統合結果に残った remote 項目だけを記録する。daemon から押し出された
      // 古い項目が、ローカル専用の項目に化けてはならない。
      remoteSourceRef.current = new Set(
        remoteEntries.filter((entry) => merged.includes(entry)),
      );
      saveHistory(getRemoteSourceStorageKey(storageKeyRef.current), [
        ...remoteSourceRef.current,
      ]);
      if (
        merged.length === current.length &&
        merged.every((entry, idx) => entry === current[idx])
      ) {
        return false;
      }
      const saved = saveHistory(storageKeyRef.current, merged);
      unsavedHistoryRef.current = !saved;
      if (indexRef.current === -1 || !saved) {
        historyRef.current = merged;
      }
      return true;
    },
    [readCurrentHistory],
  );

  const navigateUp = useCallback(
    (currentText: string): string | null => {
      if (indexRef.current === -1) {
        // A deferred acceptance can write history after the workspace changes.
        // 遅延した受理がワークスペース変更後に履歴を書き込むことがあるので、読み直す。
        historyRef.current = readCurrentHistory();
      }
      const h = historyRef.current;
      if (h.length === 0) return null;

      // 【補足】初回の↑で現在の入力を下書きとして退避し、最新の履歴へ。以降は 1 つずつ古い方へ。
      if (indexRef.current === -1) {
        draftRef.current = currentText;
        indexRef.current = h.length - 1;
      } else if (indexRef.current > 0) {
        indexRef.current--;
      } else {
        return null;
      }

      return h[indexRef.current];
    },
    [readCurrentHistory],
  );

  // 【補足】ナビゲーションを終了し、退避していた下書きを返す（↓で最新を越えたときなど）。
  const endNavigation = useCallback((): string | null => {
    if (indexRef.current === -1) return null;
    indexRef.current = -1;
    return draftRef.current;
  }, []);

  const navigateDown = useCallback((): string | null => {
    const h = historyRef.current;
    if (indexRef.current === -1) return null;

    if (indexRef.current < h.length - 1) {
      indexRef.current++;
      return h[indexRef.current];
    }
    return endNavigation();
  }, [endNavigation]);

  const isNavigating = useCallback(() => indexRef.current !== -1, []);

  const reset = useCallback(() => {
    indexRef.current = -1;
    searchIndexRef.current = -1;
  }, []);

  // 【補足】逆方向インクリメンタル検索（シェルの Ctrl+R 相当）。呼ぶたびに前回一致より古い項目から
  // 大文字小文字を無視した部分一致を探す。見つからなければ検索位置をリセットして null。
  const searchReverse = useCallback(
    (query: string): string | null => {
      if (searchIndexRef.current === -1 && indexRef.current === -1) {
        historyRef.current = readCurrentHistory();
      }
      const h = historyRef.current;
      if (h.length === 0 || !query) return null;

      const startIdx =
        searchIndexRef.current === -1
          ? h.length - 1
          : searchIndexRef.current - 1;

      if (startIdx < 0) {
        searchIndexRef.current = -1;
        return null;
      }

      const lowerQuery = query.toLowerCase();
      for (let i = startIdx; i >= 0; i--) {
        if (h[i].toLowerCase().includes(lowerQuery)) {
          searchIndexRef.current = i;
          return h[i];
        }
      }

      searchIndexRef.current = -1;
      return null;
    },
    [readCurrentHistory],
  );

  const getReverseMatches = useCallback(
    (query: string): string[] => {
      const lowerQuery = query.trim().toLowerCase();
      return readCurrentHistory()
        .slice()
        .reverse()
        .filter(
          (item) => !lowerQuery || item.toLowerCase().includes(lowerQuery),
        );
    },
    [readCurrentHistory],
  );

  const getLastEntry = useCallback(
    (filter?: (entry: string) => boolean): string | null => {
      const h = readCurrentHistory();
      if (!filter) return h.length > 0 ? h[h.length - 1] : null;
      for (let i = h.length - 1; i >= 0; i--) {
        if (filter(h[i])) return h[i];
      }
      return null;
    },
    [readCurrentHistory],
  );

  const resetSearch = useCallback(() => {
    searchIndexRef.current = -1;
  }, []);

  return {
    push,
    applyRemoteEntries,
    getMutationVersion,
    navigateUp,
    navigateDown,
    endNavigation,
    isNavigating,
    reset,
    searchReverse,
    getReverseMatches,
    getLastEntry,
    resetSearch,
  };
}
