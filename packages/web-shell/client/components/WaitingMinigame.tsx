/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Gamepad2Icon } from 'lucide-react';
import { useI18n } from '../i18n';
import { isCoarsePointerDevice } from '../hooks/useIsTouchComposer';
import { formatContextTokens } from '../utils/formatTokenCount';
import {
  WAITING_ACTIVITY_CELLS,
  WAITING_ACTIVITY_DAYS,
  WAITING_ACTIVITY_WEEKS,
  type WaitingActivityDay,
  type WaitingTokenUsage,
} from '../utils/waitingActivity';
import {
  WAITING_MINIGAME_CLEAR_SCORE,
  WAITING_MINIGAME_COLS,
  WAITING_MINIGAME_ROWS,
  buildWaitingMinigameStartCluster,
  createWaitingMinigame,
  dropWaitingMinigamePiece,
  moveWaitingMinigamePiece,
  rotateWaitingMinigamePiece,
  setWaitingMinigamePaused,
  tickWaitingMinigame,
  toggleWaitingMinigamePause,
  waitingMinigameRenderGrid,
  waitingMinigameTickMs,
  type WaitingMinigameState,
} from '../utils/waitingMinigame';
import {
  createWaitingSnake,
  setWaitingSnakePaused,
  tickWaitingSnake,
  toggleWaitingSnakePause,
  turnWaitingSnake,
  waitingSnakeRenderGrid,
  waitingSnakeTickMs,
  type WaitingSnakeDirection,
  type WaitingSnakeState,
} from '../utils/waitingSnake';
import styles from './WaitingMinigame.module.css';

// 【補足】このファイルの役割: エージェントの応答待ち中に表示できる小さなカード UI。
// - 「アクティビティ」ビュー: GitHub の草（contribution graph）風のヒートマップで日ごとのメッセージ数を表示し、
//   セルをクリックすると該当メッセージへジャンプする。
// - 「トークン」ビュー: 入力/出力/キャッシュのトークン使用量とコンテキストウィンドウ使用率を表示する。
// - gamesEnabled のとき、一定時間後にヒートマップ上へゲーム開始ボタンが現れ、テトリス風ゲームか
//   スネークゲームをランダムに起動する（ゲームのロジック本体は ../utils/waitingMinigame.ts と
//   ../utils/waitingSnake.ts の純粋関数。このファイルはタイマー駆動・キー入力・描画を担当）。
// - 呼び出し元: client/App.tsx（WaitingMinigame と開閉ボタン WaitingMinigameButton）。
// - タッチ主体の端末（coarse pointer）では何も表示しない。

// 【補足】localStorage に保存するキー（ベストスコアとサウンド ON/OFF）と、ライン消去通知の表示時間。
const BEST_SCORE_KEY = 'qwen-code-web-shell-waiting-minigame-best';
const SNAKE_BEST_SCORE_KEY = 'qwen-code-web-shell-waiting-minigame-snake-best';
const SOUND_KEY = 'qwen-code-web-shell-waiting-minigame-sound';
const NOTICE_MS = 1_200;
const CELLS = Array.from(
  { length: WAITING_MINIGAME_ROWS * WAITING_MINIGAME_COLS },
  (_, index) => index,
);
// 【補足】ゲーム開始ボタンをヒートマップ上に置く既定のセル位置（中央）。実際は後述の effect で
// 最も活動の少ない日のセルにランダムで移動する。
const QWEN_CELL_INDEX = Math.floor(WAITING_ACTIVITY_CELLS / 2);
// 文字出现后整体飞向右侧堆，落定后再切到游戏面板
// （日本語訳: 文字が表示された後、全体が右側の積み上げ〔ブロックの山〕へ飛んでいき、着地してからゲーム画面に切り替える）
const INTRO_FLIGHT_MS = 750;
const INTRO_LAND_MS = 1_270;
const INTRO_MS = 1_700;
// 贪吃蛇没有右侧堆，文字停留后直接进入游戏
// （日本語訳: スネークゲームには右側の積み上げが無いので、文字をしばらく表示した後そのままゲームに入る）
const INTRO_SNAKE_MS = 1_250;
// 【補足】イントロで「QWEN CODE」を描くための 4×5 ドットフォント。'1' が点灯セル。
const INTRO_FONT: Record<string, readonly string[]> = {
  Q: ['1111', '1001', '1001', '1011', '1111'],
  W: ['1001', '1001', '1001', '1011', '1111'],
  E: ['1111', '1000', '1110', '1000', '1111'],
  N: ['1001', '1101', '1101', '1011', '1001'],
  C: ['0111', '1000', '1000', '1000', '0111'],
  O: ['0110', '1001', '1001', '1001', '0110'],
  D: ['1110', '1001', '1001', '1001', '1110'],
};

// 【補足】INTRO_FONT から「QWEN CODE」の点灯セルのインデックス集合（行×列数＋列）を作る。
// 左から 2 列目、上から 1 行下げて描き、文字間は 1 列、空白は 2 列空ける。
function buildIntroCells(): ReadonlySet<number> {
  const cells = new Set<number>();
  let col = 2;
  for (const char of 'QWEN CODE') {
    if (char === ' ') {
      col += 2;
      continue;
    }
    const rows = INTRO_FONT[char];
    if (!rows) continue;
    rows.forEach((row, rowIndex) => {
      for (let offset = 0; offset < row.length; offset++) {
        if (row[offset] === '1') {
          cells.add((rowIndex + 1) * WAITING_MINIGAME_COLS + col + offset);
        }
      }
    });
    col += rows[0]!.length + 1;
  }
  return cells;
}

const INTRO_CELLS = buildIntroCells();

/**
 * 每个字符方块飞向右侧堆里高度最接近的格子，保持大致水平移动，
 * 同高候选中按源列轮换，避免所有方块叠到同一格。
 *
 * 日本語
 * 各文字ブロックを、右側の積み上げの中で高さ（行）が最も近いセルへ飛ばし、おおむね水平に移動させる。
 * 同じ高さの候補が複数ある場合は元のセル番号に応じて順に割り振り、全ブロックが同じセルに重ならないようにする。
 * 【補足】戻り値は「元セル → 着地先セル」の Map。描画時に CSS 変数 --intro-dx/--intro-dy として使われる。
 */
function buildIntroFlight(
  targets: readonly number[],
): ReadonlyMap<number, number> {
  const flight = new Map<number, number>();
  if (targets.length === 0) return flight;
  for (const source of INTRO_CELLS) {
    const sourceRow = Math.floor(source / WAITING_MINIGAME_COLS);
    let bestDistance = Number.POSITIVE_INFINITY;
    const candidates: number[] = [];
    for (const target of targets) {
      const distance = Math.abs(
        Math.floor(target / WAITING_MINIGAME_COLS) - sourceRow,
      );
      if (distance < bestDistance) {
        bestDistance = distance;
        candidates.length = 0;
        candidates.push(target);
      } else if (distance === bestDistance) {
        candidates.push(target);
      }
    }
    flight.set(source, candidates[source % candidates.length]!);
  }
  return flight;
}

// 【補足】カードに表示中の画面。heatmap/tokens は情報表示、intro はゲーム開始前のアニメーション、
// tetris/snake はゲーム本体。
type CardView = 'heatmap' | 'tokens' | 'intro' | 'tetris' | 'snake';
type GameKind = 'tetris' | 'snake';

// 【補足】localStorage の読み書きは、プライベートブラウズや埋め込み環境で例外になり得るため、
// すべて try/catch で包み、失敗時は既定値（スコア 0、サウンド ON）に倒す。
function readBestScore(key: string): number {
  try {
    const raw = window.localStorage.getItem(key);
    const value = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch {
    return 0;
  }
}

function writeBestScore(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
    // （localStorage はプライベートモードや埋め込みコンテキストでは使えないことがある。）
  }
}

function readSoundEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(SOUND_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

function writeSoundEnabled(value: boolean): void {
  try {
    window.localStorage.setItem(SOUND_KEY, value ? '1' : '0');
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
    // （localStorage はプライベートモードや埋め込みコンテキストでは使えないことがある。）
  }
}

// 【補足】`new () => AudioContext` は「引数なしで new できるコンストラクタ」を表す型。
// 古い Safari はプレフィックス付きの webkitAudioContext しか持たないため、両方を探す。
type AudioContextConstructor = new () => AudioContext;

function audioContextConstructor(): AudioContextConstructor | undefined {
  const scope = window as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

// 【補足】キー入力の対象が入力欄・エディタ（CodeMirror の .cm-content、Lexical、ProseMirror など）か判定する。
// 入力中の矢印キーやスペースをゲーム操作として奪わないためのガード。
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="textbox"], .cm-content, [data-lexical-editor], .ProseMirror',
    ),
  );
}

function isVisibilityHidden(): boolean {
  return (
    typeof document !== 'undefined' && document.visibilityState === 'hidden'
  );
}

// 【補足】ヒートマップのセルの濃さ（0〜4）を、その日の件数と最大件数の比から求める。
// 件数 0 は 0（空）、それ以外は最低 1 にして「少しでも活動があった日」を見分けられるようにする。
function activityLevel(day: WaitingActivityDay, maxCount: number): number {
  if (day.count <= 0) return 0;
  if (maxCount <= 0) return 1;
  return Math.min(4, Math.max(1, Math.ceil((day.count / maxCount) * 4)));
}

// 【補足】スネークの操作キー（矢印キーまたは WASD）を進行方向に変換する。該当しなければ undefined。
function snakeDirectionForKey(key: string): WaitingSnakeDirection | undefined {
  switch (key) {
    case 'ArrowUp':
    case 'w':
    case 'W':
      return 'up';
    case 'ArrowDown':
    case 's':
    case 'S':
      return 'down';
    case 'ArrowLeft':
    case 'a':
    case 'A':
      return 'left';
    case 'ArrowRight':
    case 'd':
    case 'D':
      return 'right';
    default:
      return undefined;
  }
}

export interface WaitingMinigameProps {
  open: boolean;
  onClose: () => void;
  activity?: readonly WaitingActivityDay[];
  tokenUsage?: WaitingTokenUsage;
  /** Jump to the message that represents the clicked activity bucket. （クリックされたアクティビティの区間〔日〕を代表するメッセージへジャンプする） */
  onSelectActivity?: (messageId: string) => void;
  /** Game entry is opt-in; the activity and token views are always available. （ゲームの入口はオプトイン。アクティビティとトークンのビューは常に利用できる） */
  gamesEnabled?: boolean;
  /** Delay before the game entry appears; the product default is 5s. （ゲームの入口が現れるまでの遅延。製品の既定値は 5 秒） */
  entryDelayMs?: number;
}

// 【補足】カード本体のコンポーネント。open=表示するか、onClose=閉じる要求、activity=日別の活動データ、
// tokenUsage=トークン使用量。状態は「表示中ビュー」「2 つのゲーム状態」「イントロ演出」「タイマー類」から成る。
export function WaitingMinigame({
  open,
  onClose,
  activity = [],
  tokenUsage = { input: 0, output: 0, cached: 0 },
  onSelectActivity,
  gamesEnabled = false,
  entryDelayMs = 5_000,
}: WaitingMinigameProps) {
  const { t, language } = useI18n();
  const [view, setView] = useState<CardView>('heatmap');
  const [game, setGame] = useState<WaitingMinigameState>(() =>
    createWaitingMinigame(),
  );
  // 【補足】ゲーム状態は useState（描画用）と useRef（最新値の参照用）の二重管理。setInterval や
  // keydown ハンドラのクロージャは古い state を掴んだままになる（stale closure）ため、
  // 常に ref から最新状態を読み、apply()/applySnake() で両方を同時に更新する。
  const gameRef = useRef(game);
  const [snake, setSnake] = useState<WaitingSnakeState>(() =>
    createWaitingSnake(),
  );
  const snakeRef = useRef(snake);
  const [best, setBest] = useState(() => readBestScore(BEST_SCORE_KEY));
  const [snakeBest, setSnakeBest] = useState(() =>
    readBestScore(SNAKE_BEST_SCORE_KEY),
  );
  const [sound, setSound] = useState(readSoundEnabled);
  const [notice, setNotice] = useState<{
    count: number;
    score: number;
  } | null>(null);
  const [documentVisible, setDocumentVisible] = useState(
    () => !isVisibilityHidden(),
  );
  const [introTargets, setIntroTargets] = useState<readonly number[]>([]);
  const [introSettling, setIntroSettling] = useState(false);
  const [introLanded, setIntroLanded] = useState(false);
  const [hoveredCell, setHoveredCell] = useState<number | null>(null);
  const [qwenCellIndex, setQwenCellIndex] = useState(QWEN_CELL_INDEX);
  const [qwenEntryReady, setQwenEntryReady] = useState(false);
  const entryTimer = useRef<number | undefined>(undefined);
  const noticeTimer = useRef<number | undefined>(undefined);
  const introTimer = useRef<number | undefined>(undefined);
  const introRevealTimer = useRef<number | undefined>(undefined);
  const introLandTimer = useRef<number | undefined>(undefined);
  const audioContext = useRef<AudioContext | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const soundRef = useRef(sound);
  // 【補足】previous* は直前の値を覚えておき、「ライン数が増えた」「ゲームオーバーになった瞬間」などの
  // 変化を検出して効果音や通知を出すために使う。
  const previousCleared = useRef(game.cleared);
  const previousOver = useRef(game.over);
  const previousSnakeScore = useRef(snake.score);
  const previousSnakeOver = useRef(snake.over);
  const previousOpen = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const coarsePointer = isCoarsePointerDevice();
  const gameView = view === 'tetris' || view === 'snake';
  const activityRef = useRef(activity);
  activityRef.current = activity;
  const introFlight = useMemo(
    () => buildIntroFlight(introTargets),
    [introTargets],
  );

  useEffect(() => {
    gameRef.current = game;
  }, [game]);

  useEffect(() => {
    snakeRef.current = snake;
  }, [snake]);

  useEffect(() => {
    soundRef.current = sound;
  }, [sound]);

  // 【補足】Web Audio API でサイン波の短い音を鳴らす（音源ファイル不要）。kind ごとに音階の並びが異なり、
  // 各音は 0.08 秒ずつずらして開始し、ゲインを指数的に立ち上げ・減衰させて「ピッ」という音にする。
  const playSound = useCallback((kind: 'clear' | 'over' | 'toggle') => {
    if (!soundRef.current) return;
    const context = audioContext.current;
    if (!context) return;
    const notes =
      kind === 'clear' ? [660, 880] : kind === 'over' ? [392, 294, 196] : [520];
    try {
      const now = context.currentTime;
      notes.forEach((frequency, index) => {
        const start = now + index * 0.08;
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.045, start + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.13);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(start);
        oscillator.stop(start + 0.15);
      });
    } catch {
      // Audio is decorative; a blocked context must not break the game.
      // （音は装飾にすぎないので、AudioContext がブロックされてもゲームを壊してはならない。）
    }
  }, []);

  // 【補足】ブラウザの自動再生ポリシーにより、AudioContext はユーザー操作（クリック等）の中で
  // 作成/resume する必要がある。そのためゲーム開始やサウンド切替のタイミングで呼ぶ。
  const ensureAudio = useCallback(() => {
    if (audioContext.current) {
      void audioContext.current.resume?.();
      return;
    }
    const Constructor = audioContextConstructor();
    if (!Constructor) return;
    try {
      audioContext.current = new Constructor();
    } catch {
      audioContext.current = undefined;
    }
  }, []);

  const apply = useCallback((next: WaitingMinigameState) => {
    const current = gameRef.current;
    if (next === current) return;
    gameRef.current = next;
    setGame(next);
  }, []);

  const applySnake = useCallback((next: WaitingSnakeState) => {
    const current = snakeRef.current;
    if (next === current) return;
    snakeRef.current = next;
    setSnake(next);
  }, []);

  // 【補足】イントロ演出用の 3 つのタイマーをすべて解除し、演出状態を初期化する。
  const cancelIntro = useCallback(() => {
    if (introTimer.current !== undefined) {
      window.clearTimeout(introTimer.current);
      introTimer.current = undefined;
    }
    if (introRevealTimer.current !== undefined) {
      window.clearTimeout(introRevealTimer.current);
      introRevealTimer.current = undefined;
    }
    if (introLandTimer.current !== undefined) {
      window.clearTimeout(introLandTimer.current);
      introLandTimer.current = undefined;
    }
    setIntroTargets([]);
    setIntroSettling(false);
    setIntroLanded(false);
  }, []);

  // 【補足】open が切り替わった時だけ動く。開いたらヒートマップから表示し、閉じたら進行中の
  // ゲームを一時停止する（閉じている間にゲームが進まないように）。
  useEffect(() => {
    if (previousOpen.current === open) return;
    previousOpen.current = open;
    cancelIntro();
    if (open) {
      setView('heatmap');
      return;
    }
    setQwenEntryReady(false);
    if (!gameRef.current.paused && !gameRef.current.over) {
      apply(setWaitingMinigamePaused(gameRef.current, true));
    }
    if (!snakeRef.current.paused && !snakeRef.current.over) {
      applySnake(setWaitingSnakePaused(snakeRef.current, true));
    }
  }, [open, apply, applySnake, cancelIntro]);

  useEffect(() => {
    if (view !== 'heatmap') setHoveredCell(null);
  }, [view]);

  // 【補足】ゲームループ: 表示中・タブが可視・非停止の間だけ setInterval で tick を進める。
  // 間隔は消去ライン数（スネークはスコア）に応じて短くなり、難易度が上がる。依存値が変わると
  // クリーンアップで古いインターバルを止めて張り直す。
  useEffect(() => {
    if (!open || !documentVisible || view !== 'tetris') return;
    if (game.paused || game.over) return;
    const timer = window.setInterval(() => {
      apply(tickWaitingMinigame(gameRef.current));
    }, waitingMinigameTickMs(game.cleared));
    return () => window.clearInterval(timer);
  }, [
    open,
    documentVisible,
    view,
    game.paused,
    game.over,
    game.cleared,
    apply,
  ]);

  useEffect(() => {
    if (!open || !documentVisible || view !== 'snake') return;
    if (snake.paused || snake.over) return;
    const timer = window.setInterval(() => {
      applySnake(tickWaitingSnake(snakeRef.current));
    }, waitingSnakeTickMs(snake.score));
    return () => window.clearInterval(timer);
  }, [
    open,
    documentVisible,
    view,
    snake.paused,
    snake.over,
    snake.score,
    applySnake,
  ]);

  // 【補足】ブラウザのタブが非表示になったら（visibilitychange）、進行中のゲームを自動で一時停止する。
  useEffect(() => {
    if (!open) return;
    const onVisibility = () => {
      const visibleNow = !isVisibilityHidden();
      setDocumentVisible(visibleNow);
      if (visibleNow) return;
      if (view === 'tetris') {
        const current = gameRef.current;
        if (!current.paused && !current.over) {
          apply(setWaitingMinigamePaused(current, true));
        }
      } else if (view === 'snake') {
        const current = snakeRef.current;
        if (!current.paused && !current.over) {
          applySnake(setWaitingSnakePaused(current, true));
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    onVisibility();
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [open, view, apply, applySnake]);

  // 【補足】カードを開いてから entryDelayMs 経過後にゲーム開始ボタンを出す（すぐには遊べない演出）。
  useEffect(() => {
    if (!open || !gamesEnabled) return;
    setQwenEntryReady(false);
    if (entryTimer.current !== undefined) {
      window.clearTimeout(entryTimer.current);
      entryTimer.current = undefined;
    }
    if (entryDelayMs <= 0) {
      setQwenEntryReady(true);
      return;
    }
    entryTimer.current = window.setTimeout(() => {
      entryTimer.current = undefined;
      setQwenEntryReady(true);
    }, entryDelayMs);
    return () => {
      if (entryTimer.current !== undefined) {
        window.clearTimeout(entryTimer.current);
        entryTimer.current = undefined;
      }
    };
  }, [open, gamesEnabled, entryDelayMs]);

  useEffect(() => {
    if (gamesEnabled) return;
    cancelIntro();
    setView('heatmap');
    setQwenEntryReady(false);
  }, [gamesEnabled, cancelIntro]);

  // 【補足】ゲーム開始ボタンの位置を、未来でない日のうち件数が最小の日（同数ならランダム）のセルに決める。
  useEffect(() => {
    if (!qwenEntryReady) return;
    const days = activityRef.current;
    if (days.length === 0) return;
    let coldest = Number.POSITIVE_INFINITY;
    const candidates: number[] = [];
    days.forEach((day, index) => {
      if (day.future) return;
      if (day.count < coldest) {
        coldest = day.count;
        candidates.length = 0;
        candidates.push(index);
      } else if (day.count === coldest) {
        candidates.push(index);
      }
    });
    const index = candidates[Math.floor(Math.random() * candidates.length)];
    if (index !== undefined) setQwenCellIndex(index);
  }, [qwenEntryReady]);

  // 【補足】ベストスコアの更新と localStorage への保存。
  useEffect(() => {
    if (game.score > best) {
      setBest(game.score);
      writeBestScore(BEST_SCORE_KEY, game.score);
    }
  }, [game.score, best]);

  useEffect(() => {
    if (snake.score > snakeBest) {
      setSnakeBest(snake.score);
      writeBestScore(SNAKE_BEST_SCORE_KEY, snake.score);
    }
  }, [snake.score, snakeBest]);

  // 【補足】ライン消去を検出したら「n ライン消去 +スコア」の通知を NOTICE_MS だけ表示し効果音を鳴らす。
  useEffect(() => {
    if (game.cleared > previousCleared.current) {
      const count = game.cleared - previousCleared.current;
      setNotice({ count, score: count * WAITING_MINIGAME_CLEAR_SCORE });
      if (noticeTimer.current !== undefined) {
        window.clearTimeout(noticeTimer.current);
      }
      noticeTimer.current = window.setTimeout(() => setNotice(null), NOTICE_MS);
      playSound('clear');
    }
    if (game.over && !previousOver.current) playSound('over');
    previousCleared.current = game.cleared;
    previousOver.current = game.over;
  }, [game.cleared, game.over, playSound]);

  useEffect(() => {
    if (snake.score > previousSnakeScore.current) playSound('clear');
    if (snake.over && !previousSnakeOver.current) playSound('over');
    previousSnakeScore.current = snake.score;
    previousSnakeOver.current = snake.over;
  }, [snake.score, snake.over, playSound]);

  // 【補足】アンマウント時の後始末: 残っているタイマーを全解除し、AudioContext を閉じる。
  useEffect(() => {
    return () => {
      if (noticeTimer.current !== undefined) {
        window.clearTimeout(noticeTimer.current);
      }
      if (introTimer.current !== undefined) {
        window.clearTimeout(introTimer.current);
      }
      if (introRevealTimer.current !== undefined) {
        window.clearTimeout(introRevealTimer.current);
      }
      if (introLandTimer.current !== undefined) {
        window.clearTimeout(introLandTimer.current);
      }
      try {
        void audioContext.current?.close?.();
      } catch {
        // Ignore teardown errors from an already-closed context.
        // （既に閉じられたコンテキストの後始末で出るエラーは無視する。）
      }
    };
  }, []);

  const restartTetris = useCallback(() => {
    apply(createWaitingMinigame());
    setNotice(null);
  }, [apply]);

  const restartSnake = useCallback(() => {
    applySnake(createWaitingSnake());
  }, [applySnake]);

  const startFreshGame = useCallback(
    (kind: GameKind, cluster: readonly number[]) => {
      if (kind === 'tetris') {
        apply(createWaitingMinigame({ initialSettled: cluster }));
        setNotice(null);
      } else {
        applySnake(createWaitingSnake());
      }
      ensureAudio();
      setView(kind);
    },
    [apply, applySnake, ensureAudio],
  );

  const restartActiveGame = useCallback(() => {
    if (view === 'snake') restartSnake();
    else if (view === 'tetris') restartTetris();
  }, [restartSnake, restartTetris, view]);

  // 【補足】イントロ演出からゲームを始める。
  // - スネーク: 文字を INTRO_SNAKE_MS 表示した後にゲーム開始。
  // - テトリス: (1) 初期ブロックの山（cluster）を生成 → (2) INTRO_FLIGHT_MS で文字が山へ飛び始める
  //   （settling）→ (3) INTRO_LAND_MS で着地表示（landed）→ (4) INTRO_MS で山を初期盤面としてゲーム開始。
  const beginIntroGame = useCallback(
    (kind: GameKind) => {
      cancelIntro();
      ensureAudio();
      setView('intro');
      if (kind === 'snake') {
        introTimer.current = window.setTimeout(() => {
          introTimer.current = undefined;
          startFreshGame('snake', []);
        }, INTRO_SNAKE_MS);
        return;
      }
      const cluster = buildWaitingMinigameStartCluster();
      setIntroTargets(cluster);
      setIntroSettling(false);
      setIntroLanded(false);
      introRevealTimer.current = window.setTimeout(() => {
        introRevealTimer.current = undefined;
        setIntroSettling(true);
      }, INTRO_FLIGHT_MS);
      introLandTimer.current = window.setTimeout(() => {
        introLandTimer.current = undefined;
        setIntroLanded(true);
      }, INTRO_LAND_MS);
      introTimer.current = window.setTimeout(() => {
        introTimer.current = undefined;
        startFreshGame(kind, cluster);
      }, INTRO_MS);
    },
    [cancelIntro, ensureAudio, startFreshGame],
  );

  const startRandomGame = useCallback(() => {
    beginIntroGame(Math.random() < 0.5 ? 'tetris' : 'snake');
  }, [beginIntroGame]);

  const toggleSound = useCallback(() => {
    const next = !sound;
    soundRef.current = next;
    setSound(next);
    writeSoundEnabled(next);
    if (next) {
      ensureAudio();
      playSound('toggle');
    }
  }, [ensureAudio, playSound, sound]);

  // 【補足】キーボード操作（window 全体の keydown を購読）:
  // - Escape: カードを閉じる。ただしダイアログ内で押された場合はダイアログ側に任せる。
  // - 修飾キー付き・入力欄内・カード内のボタン上での Space/Enter はゲーム操作にしない。
  // - Space: 一時停止/再開、Enter: ゲームオーバー時に再開始。
  // - テトリス: ↑↓で移動、→でハードドロップ、←で回転。重力が右（列の増える方向）へ働く「横向きテトリス」
  //   （../utils/waitingMinigame.ts 参照）なので、通常のテトリスとキー配置が 90 度回っている。
  // - スネーク: 矢印/WASD で方向転換。
  useEffect(() => {
    if (!open || coarsePointer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (
          event
            .composedPath()
            .some(
              (node) =>
                node instanceof Element &&
                node.matches(
                  '[data-web-shell-dialog], [role="dialog"], [role="alertdialog"]',
                ),
            )
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (!gameView || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const target = event.target;
      const nativeControl =
        target instanceof Element &&
        Boolean(rootRef.current?.contains(target)) &&
        Boolean(
          target.closest('button, a[href], [role="button"], [role="link"]'),
        );
      if (
        nativeControl &&
        (event.key === ' ' || event.code === 'Space' || event.key === 'Enter')
      ) {
        return;
      }
      if (event.key === ' ' || event.code === 'Space') {
        if (!event.repeat) {
          event.preventDefault();
          if (view === 'tetris') {
            apply(toggleWaitingMinigamePause(gameRef.current));
          } else {
            applySnake(toggleWaitingSnakePause(snakeRef.current));
          }
        }
        return;
      }
      if (event.key === 'Enter') {
        if (event.repeat) return;
        const active = view === 'tetris' ? gameRef.current : snakeRef.current;
        if (active.over) {
          event.preventDefault();
          restartActiveGame();
        }
        return;
      }
      if (view === 'tetris') {
        if (gameRef.current.paused || gameRef.current.over) return;
        switch (event.key) {
          case 'ArrowUp':
            event.preventDefault();
            apply(moveWaitingMinigamePiece(gameRef.current, -1));
            break;
          case 'ArrowDown':
            event.preventDefault();
            apply(moveWaitingMinigamePiece(gameRef.current, 1));
            break;
          case 'ArrowRight':
            event.preventDefault();
            apply(dropWaitingMinigamePiece(gameRef.current));
            break;
          case 'ArrowLeft':
            event.preventDefault();
            apply(rotateWaitingMinigamePiece(gameRef.current));
            break;
        }
        return;
      }
      if (snakeRef.current.paused || snakeRef.current.over) return;
      const direction = snakeDirectionForKey(event.key);
      if (!direction) return;
      event.preventDefault();
      applySnake(turnWaitingSnake(snakeRef.current, direction));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    open,
    coarsePointer,
    gameView,
    view,
    apply,
    applySnake,
    restartActiveGame,
  ]);

  // 【補足】UI 言語から日付表示用のロケールを決め、Intl.DateTimeFormat を useMemo でキャッシュする。
  const locale =
    language === 'zh-CN'
      ? 'zh-CN'
      : language === 'zh-TW'
        ? 'zh-TW'
        : language === 'ru'
          ? 'ru-RU'
          : 'en';
  const { formatDay, formatMonth } = useMemo(() => {
    const dayFormatter = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    const monthFormatter = new Intl.DateTimeFormat(locale, { month: 'short' });
    return {
      formatDay: (value: number) => dayFormatter.format(new Date(value)),
      formatMonth: (value: number) => monthFormatter.format(new Date(value)),
    };
  }, [locale]);

  if (!open || coarsePointer) return null;

  const days = activity;
  const maxCount = Math.max(
    1,
    ...days.filter((day) => !day.future).map((day) => day.count),
  );
  const tetrisGrid = waitingMinigameRenderGrid(game);
  const snakeGrid = waitingSnakeRenderGrid(snake);
  const dayLabel = (day: WaitingActivityDay) =>
    t('waitingGame.heatmapTooltip', {
      time: formatDay(day.startAt),
      count: day.count,
    });
  // 【補足】ヒートマップ下部の月ラベル。各週（列）について、前週から月が変わった、または週の途中で
  // 月が変わった場合にその月名を出す。最初の週は 1 週間後も同じ月なら月名を出す。
  const monthOf = (index: number) =>
    days[index] ? new Date(days[index]!.startAt).getMonth() : undefined;
  const monthLabels = Array.from(
    { length: WAITING_ACTIVITY_WEEKS },
    (_, week) => {
      const startIndex = week * WAITING_ACTIVITY_DAYS;
      if (!days[startIndex]) return '';
      if (week > 0 && monthOf(startIndex) !== monthOf(startIndex - 1)) {
        return formatMonth(days[startIndex]!.startAt);
      }
      for (let offset = 1; offset < WAITING_ACTIVITY_DAYS; offset++) {
        if (monthOf(startIndex + offset) !== monthOf(startIndex + offset - 1)) {
          return formatMonth(days[startIndex + offset]!.startAt);
        }
      }
      if (week === 0) {
        return monthOf(startIndex + 7) === monthOf(startIndex)
          ? formatMonth(days[startIndex]!.startAt)
          : '';
      }
      return '';
    },
  );
  const qwenColumn = Math.floor(qwenCellIndex / WAITING_ACTIVITY_DAYS);
  const qwenRow = qwenCellIndex % WAITING_ACTIVITY_DAYS;
  const hoveredDay = hoveredCell !== null ? days[hoveredCell] : undefined;
  const hoveredColumn =
    hoveredCell !== null ? Math.floor(hoveredCell / WAITING_ACTIVITY_DAYS) : 0;
  const totalTokens = tokenUsage.input + tokenUsage.output;
  const hasTokenUsage = totalTokens > 0 || tokenUsage.cached > 0;
  // 【補足】コンテキストウィンドウの使用率（%）。上限値が無いときは 0 にしてバーを表示しない。
  const contextPercent =
    tokenUsage.contextLimit && tokenUsage.contextLimit > 0
      ? Math.min(
          100,
          ((tokenUsage.context ?? 0) / tokenUsage.contextLimit) * 100,
        )
      : 0;

  // 【補足】描画構成: ヘッダー（戻る/閉じるボタン・タイトル・サウンド切替）→ タブ（ヒートマップ/トークン）
  // → 本体（view に応じて intro/heatmap/tokens/tetris/snake のいずれか）→ フッター（月ラベルやスコア）。
  // ゲーム盤面は CSS グリッドの各セルに data-state を付け、見た目は CSS 側で決める。
  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-component="waiting-minigame"
      role="group"
      tabIndex={-1}
      aria-label={t('waitingGame.region')}
    >
      <div className={styles.card}>
        <div className={styles.head}>
          <button
            type="button"
            className={styles.textButton}
            onClick={() => {
              if (view === 'heatmap' || view === 'tokens') onClose();
              else {
                cancelIntro();
                setView('heatmap');
              }
            }}
          >
            <span aria-hidden="true">←</span>
            <span>
              {view === 'heatmap' || view === 'tokens'
                ? t('waitingGame.collapse')
                : t('waitingGame.backToHeatmap')}
            </span>
          </button>
          <span className={styles.title}>
            {view === 'heatmap'
              ? t('waitingGame.activityTitle')
              : view === 'tokens'
                ? t('waitingGame.usageTitle')
                : t('waitingGame.title')}
          </span>
          {gameView ? (
            <button
              type="button"
              className={styles.iconButton}
              aria-pressed={sound}
              aria-label={
                sound ? t('waitingGame.mute') : t('waitingGame.unmute')
              }
              onClick={toggleSound}
            >
              <SoundIcon muted={!sound} />
            </button>
          ) : (
            <span className={styles.headSpacer} aria-hidden="true" />
          )}
        </div>

        <div
          className={styles.viewTabs}
          role={view === 'heatmap' || view === 'tokens' ? 'tablist' : undefined}
        >
          {(view === 'heatmap' || view === 'tokens') && (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={view === 'heatmap'}
                className={styles.viewTab}
                onClick={() => setView('heatmap')}
              >
                {t('waitingGame.heatmap')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === 'tokens'}
                className={styles.viewTab}
                onClick={() => setView('tokens')}
              >
                {t('waitingGame.tokens')}
              </button>
            </>
          )}
        </div>

        <div className={styles.body}>
          {view === 'intro' && (
            <div
              className={styles.board}
              data-intro="true"
              data-settling={introSettling ? 'true' : undefined}
              data-landed={introLanded ? 'true' : undefined}
              role="img"
              aria-label="Qwen Code"
            >
              <div
                className={styles.cells}
                style={{
                  gridTemplateColumns: `repeat(${WAITING_MINIGAME_COLS}, minmax(0, 1fr))`,
                }}
                aria-hidden="true"
              >
                {CELLS.map((index) => (
                  <span key={index} className={styles.cell} />
                ))}
              </div>
              <div
                className={`${styles.cells} ${styles.introCells}`}
                style={{
                  gridTemplateColumns: `repeat(${WAITING_MINIGAME_COLS}, minmax(0, 1fr))`,
                }}
                aria-hidden="true"
              >
                {CELLS.map((index) => {
                  const lit = INTRO_CELLS.has(index);
                  const state = introLanded
                    ? introTargets.includes(index)
                      ? 1
                      : 0
                    : lit
                      ? 2
                      : 0;
                  const target = introFlight.get(index) ?? index;
                  const sourceRow = Math.floor(index / WAITING_MINIGAME_COLS);
                  const sourceCol = index % WAITING_MINIGAME_COLS;
                  const targetRow = Math.floor(target / WAITING_MINIGAME_COLS);
                  const targetCol = target % WAITING_MINIGAME_COLS;
                  return (
                    <span
                      key={index}
                      className={styles.cell}
                      data-state={state}
                      style={
                        lit && !introLanded
                          ? ({
                              animationDelay: `${sourceCol * 6}ms`,
                              '--intro-dx': String(targetCol - sourceCol),
                              '--intro-dy': String(targetRow - sourceRow),
                            } as CSSProperties)
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            </div>
          )}

          {view === 'heatmap' && (
            <div className={styles.heatCalendar}>
              {qwenEntryReady && gamesEnabled && (
                <div
                  className={styles.heatGrid}
                  style={{
                    gridTemplateColumns: `repeat(${WAITING_ACTIVITY_WEEKS}, minmax(0, 1fr))`,
                    gridTemplateRows: `repeat(${WAITING_ACTIVITY_DAYS}, minmax(0, 1fr))`,
                  }}
                >
                  <button
                    type="button"
                    className={styles.gameStart}
                    data-component="waiting-minigame-start"
                    title={t('waitingGame.startGame')}
                    aria-label={t('waitingGame.startGame')}
                    style={{
                      gridColumn: qwenColumn + 1,
                      gridRow: qwenRow + 1,
                    }}
                    onClick={startRandomGame}
                  >
                    <Gamepad2Icon
                      className={styles.gameIcon}
                      strokeWidth={2.2}
                      aria-hidden
                    />
                  </button>
                </div>
              )}
              <div
                className={styles.heatColumns}
                style={{
                  gridTemplateColumns: `repeat(${WAITING_ACTIVITY_WEEKS}, minmax(0, 1fr))`,
                }}
              >
                {days.map((day, index) => {
                  if (day.future) {
                    return (
                      <span
                        key={index}
                        className={styles.heatCell}
                        data-level={0}
                        data-empty="true"
                        data-future="true"
                        aria-hidden="true"
                      />
                    );
                  }
                  const label = dayLabel(day);
                  return (
                    <button
                      key={index}
                      type="button"
                      className={styles.heatCell}
                      data-level={activityLevel(day, maxCount)}
                      data-day={index}
                      data-empty={day.messageId ? undefined : 'true'}
                      aria-label={
                        day.messageId
                          ? `${label}. ${t('waitingGame.jumpToMessage')}`
                          : label
                      }
                      aria-disabled={day.messageId ? undefined : true}
                      tabIndex={
                        index % WAITING_ACTIVITY_DAYS === 0 && day.messageId
                          ? 0
                          : -1
                      }
                      onMouseEnter={() => setHoveredCell(index)}
                      onMouseLeave={() =>
                        setHoveredCell((value) =>
                          value === index ? null : value,
                        )
                      }
                      onFocus={() => setHoveredCell(index)}
                      onBlur={() =>
                        setHoveredCell((value) =>
                          value === index ? null : value,
                        )
                      }
                      onClick={() => {
                        if (day.messageId) {
                          onSelectActivity?.(day.messageId);
                        }
                      }}
                    />
                  );
                })}
              </div>
              {hoveredDay && !hoveredDay.future && (
                <div
                  className={styles.heatTooltip}
                  data-align={
                    hoveredColumn < 4
                      ? 'start'
                      : hoveredColumn > WAITING_ACTIVITY_WEEKS - 5
                        ? 'end'
                        : 'center'
                  }
                  style={
                    hoveredColumn >= 4 &&
                    hoveredColumn <= WAITING_ACTIVITY_WEEKS - 5
                      ? {
                          left: `${((hoveredColumn + 0.5) / WAITING_ACTIVITY_WEEKS) * 100}%`,
                        }
                      : undefined
                  }
                  role="tooltip"
                >
                  <span>{dayLabel(hoveredDay)}</span>
                  {hoveredDay.messageId && (
                    <span className={styles.heatTooltipHint}>
                      {t('waitingGame.jumpToMessage')}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {view === 'tokens' && (
            <div className={styles.tokenView}>
              {hasTokenUsage ? (
                <div className={styles.tokenGrid}>
                  <div className={styles.tokenMetric}>
                    <span>{t('waitingGame.tokenTotal')}</span>
                    <strong title={String(totalTokens)}>
                      {formatContextTokens(totalTokens)}
                    </strong>
                  </div>
                  <div className={styles.tokenMetric}>
                    <span>{t('waitingGame.tokenInput')}</span>
                    <strong title={String(tokenUsage.input)}>
                      {formatContextTokens(tokenUsage.input)}
                    </strong>
                  </div>
                  <div className={styles.tokenMetric}>
                    <span>{t('waitingGame.tokenOutput')}</span>
                    <strong title={String(tokenUsage.output)}>
                      {formatContextTokens(tokenUsage.output)}
                    </strong>
                  </div>
                  <div className={styles.tokenMetric}>
                    <span>{t('waitingGame.tokenCached')}</span>
                    <strong title={String(tokenUsage.cached)}>
                      {formatContextTokens(tokenUsage.cached)}
                    </strong>
                  </div>
                </div>
              ) : (
                <div className={styles.tokenEmpty}>
                  {t('waitingGame.tokenEmpty')}
                </div>
              )}
              {contextPercent > 0 && (
                <div className={styles.context}>
                  <div className={styles.contextHead}>
                    <span>{t('waitingGame.tokenContext')}</span>
                    <span>
                      {formatContextTokens(tokenUsage.context ?? 0)} /{' '}
                      {formatContextTokens(tokenUsage.contextLimit ?? 0)}
                    </span>
                  </div>
                  <div className={styles.contextTrack}>
                    <span
                      className={styles.contextFill}
                      style={{ width: `${contextPercent}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {view === 'tetris' && (
            <>
              <div className={styles.board}>
                <div
                  className={styles.cells}
                  data-game="tetris"
                  style={{
                    gridTemplateColumns: `repeat(${WAITING_MINIGAME_COLS}, minmax(0, 1fr))`,
                  }}
                  aria-hidden="true"
                >
                  {CELLS.map((index) => (
                    <span
                      key={index}
                      className={styles.cell}
                      data-state={tetrisGrid[index] ?? 0}
                    />
                  ))}
                </div>
                {game.paused && !game.over && (
                  <div className={styles.overlay}>
                    <span className={styles.overlayTitle}>
                      {t('waitingGame.paused')}
                    </span>
                    <span className={styles.overlayHint}>
                      {t('waitingGame.pausedHint')}
                    </span>
                  </div>
                )}
                {game.over && (
                  <div className={styles.overlay}>
                    <span className={styles.overlayTitle}>
                      {t('waitingGame.gameOver')}
                    </span>
                    <button
                      type="button"
                      className={styles.restartButton}
                      onClick={restartTetris}
                    >
                      {t('waitingGame.restart')}
                    </button>
                  </div>
                )}
                {notice && (
                  <span className={styles.notice} aria-live="polite">
                    {t('waitingGame.cleared', notice)}
                  </span>
                )}
              </div>
            </>
          )}

          {view === 'snake' && (
            <>
              <div className={styles.board}>
                <div
                  className={styles.cells}
                  data-game="snake"
                  style={{
                    gridTemplateColumns: `repeat(${WAITING_MINIGAME_COLS}, minmax(0, 1fr))`,
                  }}
                  aria-hidden="true"
                >
                  {CELLS.map((index) => {
                    const state = snakeGrid[index] ?? 0;
                    return (
                      <span
                        key={index}
                        className={styles.cell}
                        data-state={state}
                      >
                        {state === 3 ? '🍎' : null}
                      </span>
                    );
                  })}
                </div>
                {snake.paused && !snake.over && (
                  <div className={styles.overlay}>
                    <span className={styles.overlayTitle}>
                      {t('waitingGame.paused')}
                    </span>
                    <span className={styles.overlayHint}>
                      {t('waitingGame.pausedHint')}
                    </span>
                  </div>
                )}
                {snake.over && (
                  <div className={styles.overlay}>
                    <span className={styles.overlayTitle}>
                      {t('waitingGame.gameOver')}
                    </span>
                    <button
                      type="button"
                      className={styles.restartButton}
                      onClick={restartSnake}
                    >
                      {t('waitingGame.restart')}
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        <div className={styles.foot}>
          {view === 'heatmap' && (
            <div
              className={styles.heatMonths}
              style={{
                gridTemplateColumns: `repeat(${WAITING_ACTIVITY_WEEKS}, minmax(0, 1fr))`,
              }}
              aria-hidden="true"
            >
              {monthLabels.map((label, week) => (
                <span key={week} className={styles.heatMonth}>
                  {label}
                </span>
              ))}
            </div>
          )}
          {view === 'tetris' && (
            <>
              <span className={styles.score} aria-live="polite">
                {t('waitingGame.score', { score: game.score })}
              </span>
              <span>{t('waitingGame.best', { score: best })}</span>
              <span className={styles.controls}>
                {t('waitingGame.controls')}
              </span>
            </>
          )}
          {view === 'snake' && (
            <>
              <span className={styles.score} aria-live="polite">
                {t('waitingGame.score', { score: snake.score })}
              </span>
              <span>{t('waitingGame.best', { score: snakeBest })}</span>
              <span className={styles.controls}>
                {t('waitingGame.snakeControls')}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export interface WaitingMinigameButtonProps {
  open: boolean;
  onToggle: () => void;
}

// 【補足】カードの開閉ボタン（ヒートマップ風アイコン）。タッチ主体の端末では表示しない。
export function WaitingMinigameButton({
  open,
  onToggle,
}: WaitingMinigameButtonProps) {
  const { t } = useI18n();
  if (isCoarsePointerDevice()) return null;
  return (
    <button
      type="button"
      className={styles.trigger}
      data-component="waiting-minigame-trigger"
      aria-label={t('waitingGame.openActivity')}
      aria-expanded={open}
      title={t('waitingGame.activityTitle')}
      onClick={onToggle}
    >
      <HeatmapIcon />
    </button>
  );
}

// 【補足】以下はインライン SVG のアイコン。SoundIcon は muted に応じて × 印か音波を描く。
function HeatmapIcon() {
  return (
    <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden>
      <g fill="currentColor">
        <rect x="2" y="2" width="4" height="4" rx="1" opacity="0.3" />
        <rect x="8" y="2" width="4" height="4" rx="1" opacity="0.85" />
        <rect x="14" y="2" width="4" height="4" rx="1" opacity="0.2" />
        <rect x="2" y="8" width="4" height="4" rx="1" opacity="0.6" />
        <rect x="8" y="8" width="4" height="4" rx="1" opacity="0.25" />
        <rect x="14" y="8" width="4" height="4" rx="1" opacity="0.9" />
        <rect x="2" y="14" width="4" height="4" rx="1" opacity="0.2" />
        <rect x="8" y="14" width="4" height="4" rx="1" opacity="0.55" />
        <rect x="14" y="14" width="4" height="4" rx="1" opacity="0.4" />
      </g>
    </svg>
  );
}

function SoundIcon({ muted }: { muted: boolean }) {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden>
      <path d="M3 8V12H6L10 15V5L6 8H3Z" fill="currentColor" />
      {muted ? (
        <path
          d="M13 7.5L17 12.5M17 7.5L13 12.5"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
        />
      ) : (
        <path
          d="M12.5 7.5C13.5 8.5 13.5 11.5 12.5 12.5M14.5 5.5C16.5 7.5 16.5 12.5 14.5 14.5"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="square"
        />
      )}
    </svg>
  );
}
