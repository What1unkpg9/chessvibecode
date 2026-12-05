/* =============================================================================
   Шахматы против Stockfish
   Чистый JavaScript. chess.js 0.13.4 + Stockfish 11 (single-thread WASM).
   ============================================================================= */

'use strict';

/* ---------------------------------------------------------------------------
   1. Константы
   --------------------------------------------------------------------------- */

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

// Для обеих сторон используем «заполненные» глифы: так силуэты фигур
// одинаковые на всех платформах, а цвет задаётся через CSS.
const GLYPHS = { k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F' };
const PIECE_NAMES = { k: 'король', q: 'ферзь', r: 'ладья', b: 'слон', n: 'конь', p: 'пешка' };
const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const CAPTURE_ORDER = ['q', 'r', 'b', 'n', 'p'];

const LEVELS = [
  { name: 'Новичок',  skill: 0,  depth: 1,  movetime: 150  },
  { name: 'Любитель', skill: 2,  depth: 3,  movetime: 350  },
  { name: 'Средний',  skill: 5,  depth: 5,  movetime: 700  },
  { name: 'Сложный',  skill: 9,  depth: 8,  movetime: 1400 },
  { name: 'Эксперт',  skill: 14, depth: 12, movetime: 2500 },
  { name: 'Мастер',   skill: 20, depth: 20, movetime: 4500 },
];

const STORAGE_KEY = 'chess-vs-stockfish';
const ENGINE_URL = 'vendor/stockfish/stockfish.js';

/* ---------------------------------------------------------------------------
   2. Звук (Web Audio API — без внешних файлов)
   --------------------------------------------------------------------------- */

const sfx = {
  ctx: null,
  master: null,
  noiseBuffer: null,
  enabled: true,

  init() {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return false;
    this.ctx = new AudioCtor();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.7;
    this.master.connect(this.ctx.destination);

    const length = Math.floor(this.ctx.sampleRate * 0.5);
    this.noiseBuffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
    const data = this.noiseBuffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
    return true;
  },

  ensure() {
    if (!this.enabled) return false;
    if (!this.ctx && !this.init()) return false;
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return true;
  },

  tone(freq, duration, options = {}) {
    if (!this.ensure()) return;
    const { type = 'sine', gain = 0.12, delay = 0, slideTo = null } = options;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + duration);

    env.gain.setValueAtTime(0.0001, t0);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + 0.01);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

    osc.connect(env).connect(this.master);
    osc.start(t0);
    osc.stop(t0 + duration + 0.03);
  },

  noise(duration, options = {}) {
    if (!this.ensure()) return;
    const { gain = 0.16, freq = 1200, q = 1, delay = 0, type = 'bandpass' } = options;
    const t0 = this.ctx.currentTime + delay;
    const src = this.ctx.createBufferSource();
    const filter = this.ctx.createBiquadFilter();
    const env = this.ctx.createGain();

    src.buffer = this.noiseBuffer;
    filter.type = type;
    filter.frequency.value = freq;
    filter.Q.value = q;

    env.gain.setValueAtTime(0.0001, t0);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

    src.connect(filter).connect(env).connect(this.master);
    src.start(t0);
    src.stop(t0 + duration + 0.02);
  },

  move() {
    this.noise(0.03, { gain: 0.14, freq: 1500, q: 0.8 });
    this.tone(195, 0.08, { type: 'sine', gain: 0.1, slideTo: 115 });
  },

  capture() {
    this.noise(0.085, { gain: 0.24, freq: 620, q: 0.7 });
    this.tone(140, 0.14, { type: 'triangle', gain: 0.16, slideTo: 65 });
  },

  castle() {
    this.noise(0.03, { gain: 0.13, freq: 1300, delay: 0 });
    this.tone(190, 0.07, { type: 'sine', gain: 0.09, delay: 0, slideTo: 120 });
    this.noise(0.03, { gain: 0.13, freq: 1200, delay: 0.1 });
    this.tone(175, 0.07, { type: 'sine', gain: 0.09, delay: 0.1, slideTo: 110 });
  },

  check() {
    this.tone(880, 0.1, { type: 'triangle', gain: 0.1 });
    this.tone(1174.66, 0.16, { type: 'triangle', gain: 0.085, delay: 0.1 });
  },

  promote() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, index) => {
      this.tone(freq, 0.16, { type: 'triangle', gain: 0.09, delay: index * 0.075 });
    });
  },

  gameOver(playerWon) {
    const notes = playerWon ? [392, 523.25, 659.25] : [392, 466.16, 554.37];
    notes.forEach((freq, index) => {
      this.tone(freq, 0.55, { type: 'triangle', gain: 0.085, delay: 0.18 + index * 0.11 });
    });
  },
};

/* ---------------------------------------------------------------------------
   3. Состояние
   --------------------------------------------------------------------------- */

const state = {
  game: null,
  engine: null,
  playerColor: 'w',
  orientation: 'w',
  level: 3,
  selected: null,
  legalTargets: new Map(),
  lastMove: null,
  thinking: false,
  gameOver: false,
  engineBroken: false,
  generation: 0,
  promotion: null,
  drag: null,
  squares: {},
};

const els = {};

/* ---------------------------------------------------------------------------
   4. Утилиты
   --------------------------------------------------------------------------- */

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatNodes(nodes) {
  if (nodes >= 1e6) return `${(nodes / 1e6).toFixed(1).replace('.', ',')}M`;
  if (nodes >= 1e3) return `${Math.round(nodes / 1e3)}k`;
  return String(nodes);
}

function levelConfig() {
  return LEVELS[state.level] || LEVELS[3];
}

function otherColor(color) {
  return color === 'w' ? 'b' : 'w';
}

/* ---------------------------------------------------------------------------
   5. Запуск
   --------------------------------------------------------------------------- */

document.addEventListener('DOMContentLoaded', boot);

function boot() {
  cacheElements();
  state.game = new Chess();

  loadPrefs();
  buildBoard();
  bindEvents();
  syncControls();
  startNewGame({ notify: false });

  if (location.protocol === 'file:') {
    showToast('Откройте игру через локальный HTTP-сервер (python -m http.server) — иначе движок не загрузится.', 'error', 9000);
  }

  initEngine();
}

function cacheElements() {
  els.board = $('board');
  els.playerTop = $('playerTop');
  els.playerBottom = $('playerBottom');
  els.statusBar = $('statusBar');
  els.statusTitle = $('statusTitle');
  els.statusDetail = $('statusDetail');
  els.colorSeg = $('colorSeg');
  els.levelSelect = $('levelSelect');
  els.newGameBtn = $('newGameBtn');
  els.undoBtn = $('undoBtn');
  els.flipBtn = $('flipBtn');
  els.soundBtn = $('soundBtn');
  els.enginePill = $('enginePill');
  els.evalValue = $('evalValue');
  els.evalFill = $('evalFill');
  els.engineDepth = $('engineDepth');
  els.engineNodes = $('engineNodes');
  els.movesList = $('movesList');
  els.moveCount = $('moveCount');
  els.promotion = $('promotion');
  els.promotionChoices = $('promotionChoices');
  els.promotionCancel = $('promotionCancel');
  els.toast = $('toast');
}

/* ---------------------------------------------------------------------------
   6. Настройки в localStorage
   --------------------------------------------------------------------------- */

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (saved.color === 'w' || saved.color === 'b') state.playerColor = saved.color;
    if (Number.isInteger(saved.level) && saved.level >= 0 && saved.level < LEVELS.length) {
      state.level = saved.level;
    }
    if (typeof saved.sound === 'boolean') sfx.enabled = saved.sound;
  } catch (error) {
    /* повреждённые настройки — используем значения по умолчанию */
  }
  state.orientation = state.playerColor;
}

function savePrefs() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      color: state.playerColor,
      level: state.level,
      sound: sfx.enabled,
    }));
  } catch (error) {
    /* приватный режим / переполнение — не критично */
  }
}

function syncControls() {
  els.colorSeg.querySelectorAll('[data-color]').forEach((btn) => {
    const active = btn.dataset.color === state.playerColor;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  els.levelSelect.value = String(state.level);
  updateSoundButton();
}

function updateSoundButton() {
  els.soundBtn.classList.toggle('muted', !sfx.enabled);
  els.soundBtn.setAttribute('aria-pressed', String(sfx.enabled));
  els.soundBtn.title = sfx.enabled ? 'Выключить звук' : 'Включить звук';
  els.soundBtn.setAttribute('aria-label', els.soundBtn.title);
}

/* ---------------------------------------------------------------------------
   7. Доска: построение и отрисовка
   --------------------------------------------------------------------------- */

function buildBoard() {
  const board = els.board;
  board.innerHTML = '';

  const ranks = state.orientation === 'w'
    ? ['8', '7', '6', '5', '4', '3', '2', '1']
    : ['1', '2', '3', '4', '5', '6', '7', '8'];
  const files = state.orientation === 'w' ? FILES.slice() : FILES.slice().reverse();

  for (let row = 0; row < 8; row += 1) {
    const rank = ranks[row];
    for (let col = 0; col < 8; col += 1) {
      const file = files[col];
      const square = file + rank;
      const isLight = (FILES.indexOf(file) + Number(rank)) % 2 === 0;

      const cell = document.createElement('div');
      cell.className = `square ${isLight ? 'light' : 'dark'}`;
      cell.dataset.square = square;
      cell.setAttribute('role', 'gridcell');

      if (row === 7) {
        const fileLabel = document.createElement('span');
        fileLabel.className = 'coord coord-file';
        fileLabel.textContent = file;
        cell.appendChild(fileLabel);
      }
      if (col === 0) {
        const rankLabel = document.createElement('span');
        rankLabel.className = 'coord coord-rank';
        rankLabel.textContent = rank;
        cell.appendChild(rankLabel);
      }

      board.appendChild(cell);
    }
  }

  state.squares = {};
  board.querySelectorAll('.square').forEach((cell) => {
    state.squares[cell.dataset.square] = cell;
  });

  renderPosition();
}

function renderPosition() {
  if (!state.game) return;

  for (const square in state.squares) {
    const cell = state.squares[square];
    cell.classList.remove('selected', 'last', 'check', 'legal', 'capture', 'drag-over');

    const staleHint = cell.querySelector('.hint');
    if (staleHint) staleHint.remove();

    const piece = state.game.get(square);
    let pieceEl = cell.querySelector('.piece');

    if (!piece) {
      if (pieceEl) pieceEl.remove();
      continue;
    }

    if (!pieceEl) {
      pieceEl = document.createElement('span');
      pieceEl.className = 'piece';
      cell.appendChild(pieceEl);
    }

    pieceEl.className = `piece ${piece.color}`;
    pieceEl.textContent = GLYPHS[piece.type];
    pieceEl.dataset.piece = piece.color + piece.type;
  }

  if (state.lastMove) {
    if (state.squares[state.lastMove.from]) state.squares[state.lastMove.from].classList.add('last');
    if (state.squares[state.lastMove.to]) state.squares[state.lastMove.to].classList.add('last');
  }

  if (state.selected && state.squares[state.selected]) {
    state.squares[state.selected].classList.add('selected');
  }

  state.legalTargets.forEach((move, target) => {
    const cell = state.squares[target];
    if (!cell) return;
    cell.classList.add('legal');
    if (move.captured || move.flags.indexOf('e') !== -1) cell.classList.add('capture');

    const hint = document.createElement('span');
    hint.className = 'hint';
    cell.appendChild(hint);
  });

  if (state.game.in_check()) {
    const kingSquare = findKing(state.game.turn());
    if (kingSquare && state.squares[kingSquare]) state.squares[kingSquare].classList.add('check');
  }
}

function findKing(color) {
  for (const square in state.squares) {
    const piece = state.game.get(square);
    if (piece && piece.type === 'k' && piece.color === color) return square;
  }
  return null;
}

/* ---------------------------------------------------------------------------
   8. Взаимодействие с доской (клик + перетаскивание)
   --------------------------------------------------------------------------- */

function bindEvents() {
  els.board.addEventListener('pointerdown', onBoardPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);

  els.board.addEventListener('contextmenu', (event) => event.preventDefault());

  document.addEventListener('pointerdown', () => sfx.ensure(), { once: true, passive: true });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.promotion) {
      cancelPromotion();
    } else {
      cancelDrag();
      clearSelection();
    }
  });

  els.colorSeg.addEventListener('click', onColorChoice);
  els.levelSelect.addEventListener('change', onLevelChange);
  els.newGameBtn.addEventListener('click', () => startNewGame({ notify: true }));
  els.undoBtn.addEventListener('click', undoMove);
  els.flipBtn.addEventListener('click', flipBoard);
  els.soundBtn.addEventListener('click', toggleSound);

  els.promotionCancel.addEventListener('click', cancelPromotion);
  els.promotion.addEventListener('click', (event) => {
    if (event.target === els.promotion) cancelPromotion();
  });
}

function onBoardPointerDown(event) {
  if (state.thinking || state.gameOver || state.promotion) return;
  if (event.button !== 0 && event.button !== undefined) return;

  const cell = event.target.closest('.square');
  if (!cell) return;

  event.preventDefault();
  sfx.ensure();

  const square = cell.dataset.square;
  const piece = state.game.get(square);
  const playerTurn = state.game.turn() === state.playerColor;

  if (piece && piece.color === state.playerColor && playerTurn) {
    selectSquare(square);
    const pieceEl = cell.querySelector('.piece');
    if (pieceEl) {
      state.drag = {
        from: square,
        startX: event.clientX,
        startY: event.clientY,
        ghost: null,
        origin: pieceEl,
        hover: null,
        moved: false,
      };
    }
    return;
  }

  if (state.selected && state.selected !== square) {
    if (state.legalTargets.has(square)) {
      attemptPlayerMove(state.selected, square);
    } else {
      clearSelection();
    }
    return;
  }

  if (state.selected === square) {
    clearSelection();
  }
}

function onPointerMove(event) {
  const drag = state.drag;
  if (!drag) return;

  if (!drag.moved) {
    const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    if (distance < 6) return;

    drag.moved = true;
    const rect = drag.origin.getBoundingClientRect();
    const ghost = drag.origin.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.style.fontSize = getComputedStyle(drag.origin).fontSize;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    document.body.appendChild(ghost);
    drag.ghost = ghost;
    drag.origin.style.opacity = '0.22';
  }

  drag.ghost.style.left = `${event.clientX}px`;
  drag.ghost.style.top = `${event.clientY}px`;

  const under = document.elementFromPoint(event.clientX, event.clientY);
  const cell = under ? under.closest('.square') : null;
  if (drag.hover && drag.hover !== cell) drag.hover.classList.remove('drag-over');
  if (cell) {
    cell.classList.add('drag-over');
    drag.hover = cell;
  } else {
    drag.hover = null;
  }
}

function onPointerUp(event) {
  const drag = state.drag;
  if (!drag) return;
  state.drag = null;

  if (drag.ghost) drag.ghost.remove();
  drag.origin.style.opacity = '';
  if (drag.hover) drag.hover.classList.remove('drag-over');

  if (!drag.moved) return;

  const under = document.elementFromPoint(event.clientX, event.clientY);
  const cell = under ? under.closest('.square') : null;

  if (!cell) {
    clearSelection();
    return;
  }

  const target = cell.dataset.square;
  if (target === drag.from) return;

  if (state.legalTargets.has(target)) {
    attemptPlayerMove(drag.from, target);
    return;
  }

  const targetPiece = state.game.get(target);
  if (targetPiece && targetPiece.color === state.playerColor) {
    selectSquare(target);
  } else {
    clearSelection();
  }
}

function selectSquare(square) {
  const piece = state.game.get(square);
  if (!piece || piece.color !== state.playerColor) return false;
  if (state.game.turn() !== state.playerColor) return false;

  state.selected = square;
  state.legalTargets = new Map();

  state.game.moves({ square, verbose: true }).forEach((move) => {
    if (!state.legalTargets.has(move.to)) state.legalTargets.set(move.to, move);
  });

  renderPosition();
  return true;
}

function clearSelection() {
  if (!state.selected && state.legalTargets.size === 0) return;
  state.selected = null;
  state.legalTargets = new Map();
  renderPosition();
}

function cancelDrag() {
  const drag = state.drag;
  if (!drag) return;
  state.drag = null;
  if (drag.ghost) drag.ghost.remove();
  if (drag.origin) drag.origin.style.opacity = '';
  if (drag.hover) drag.hover.classList.remove('drag-over');
}

/* ---------------------------------------------------------------------------
   9. Ходы и превращение
   --------------------------------------------------------------------------- */

function attemptPlayerMove(from, to) {
  if (state.thinking || state.gameOver) return false;
  if (state.game.turn() !== state.playerColor) return false;

  const candidates = state.game.moves({ square: from, verbose: true })
    .filter((move) => move.to === to);

  if (!candidates.length) return false;

  if (candidates.some((move) => move.promotion)) {
    openPromotion(from, to, candidates);
    return true;
  }

  return doMove(candidates[0]);
}

function doMove(move) {
  let result = null;
  try {
    result = state.game.move({ from: move.from, to: move.to, promotion: move.promotion });
  } catch (error) {
    result = null;
  }
  if (!result) return false;

  state.selected = null;
  state.legalTargets = new Map();
  state.lastMove = { from: result.from, to: result.to };

  renderPosition();
  animateMove(result.from, result.to);
  renderPlayers();
  renderMoveList();
  updateStatus();
  updateUndoButton();
  playMoveSound(result);

  if (state.game.game_over()) {
    state.gameOver = true;
    renderMoveList();
    updateStatus();
    const loser = state.game.turn();
    sfx.gameOver(loser !== state.playerColor);
    return true;
  }

  state.gameOver = false;
  maybeEngineTurn();
  return true;
}

function animateMove(from, to) {
  const fromCell = state.squares[from];
  const toCell = state.squares[to];
  if (!fromCell || !toCell) return;

  const pieceEl = toCell.querySelector('.piece');
  if (!pieceEl || typeof pieceEl.animate !== 'function') return;

  const a = fromCell.getBoundingClientRect();
  const b = toCell.getBoundingClientRect();
  const dx = a.left - b.left;
  const dy = a.top - b.top;
  if (!dx && !dy) return;

  pieceEl.animate(
    [
      { transform: `translate(${dx}px, ${dy}px) translateY(1.2%)` },
      { transform: 'translate(0, 0) translateY(1.2%)' },
    ],
    { duration: 170, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' },
  );
}

function playMoveSound(move) {
  if (!sfx.enabled) return;

  const isPromotion = move.flags.indexOf('p') !== -1;
  const isCastle = move.flags.indexOf('k') !== -1 || move.flags.indexOf('q') !== -1;
  const isCapture = move.flags.indexOf('c') !== -1 || move.flags.indexOf('e') !== -1;

  if (isPromotion) {
    sfx.promote();
  } else if (isCastle) {
    sfx.castle();
  } else if (isCapture) {
    sfx.capture();
  } else {
    sfx.move();
  }

  if (state.game.in_check() && !state.game.in_checkmate()) {
    window.setTimeout(() => sfx.check(), 110);
  }
}

function openPromotion(from, to, candidates) {
  state.promotion = { from, to, candidates };
  els.promotionChoices.innerHTML = '';

  const color = state.game.turn();
  ['q', 'r', 'b', 'n'].forEach((type) => {
    const move = candidates.find((item) => item.promotion === type);
    if (!move) return;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'promo-btn';
    button.title = PIECE_NAMES[type];
    button.setAttribute('aria-label', PIECE_NAMES[type]);
    button.innerHTML = `<span class="piece ${color}">${GLYPHS[type]}</span>`;
    button.addEventListener('click', () => {
      hidePromotion();
      doMove(move);
    });
    els.promotionChoices.appendChild(button);
  });

  els.promotion.classList.remove('hidden');
}

function hidePromotion() {
  state.promotion = null;
  els.promotion.classList.add('hidden');
  els.promotionChoices.innerHTML = '';
  if (els.undoBtn) updateUndoButton();
}

function cancelPromotion() {
  hidePromotion();
  clearSelection();
}

/* ---------------------------------------------------------------------------
   10. Игроки, статус, список ходов
   --------------------------------------------------------------------------- */

function renderPlayers() {
  if (!state.game) return;
  const bottomColor = state.orientation;
  const topColor = otherColor(bottomColor);
  renderPlayerRow(els.playerTop, topColor);
  renderPlayerRow(els.playerBottom, bottomColor);
}

function capturedBy(color) {
  const captured = [];
  state.game.history({ verbose: true }).forEach((move) => {
    if (move.captured && move.color === color) captured.push(move.captured);
  });
  return captured.sort((a, b) => CAPTURE_ORDER.indexOf(a) - CAPTURE_ORDER.indexOf(b));
}

function materialDiff(color) {
  const mine = capturedBy(color).reduce((sum, type) => sum + PIECE_VALUES[type], 0);
  const theirs = capturedBy(otherColor(color)).reduce((sum, type) => sum + PIECE_VALUES[type], 0);
  return mine - theirs;
}

function renderPlayerRow(container, color) {
  if (!container) return;

  const isEngine = color !== state.playerColor;
  const captured = capturedBy(color);
  const advantage = materialDiff(color);
  const active = !state.game.game_over() && state.game.turn() === color;
  const thinking = isEngine && state.thinking;

  container.className = `player-row${active ? ' active' : ''}${thinking ? ' thinking' : ''}`;

  const capturedHtml = captured.length
    ? captured.map((type) => `<span class="cap ${otherColor(color)}">${GLYPHS[type]}</span>`).join('')
    : '<span class="cap-empty">нет взятий</span>';

  const dots = thinking
    ? '<span class="thinking-dots" aria-label="думает"><i></i><i></i><i></i></span>'
    : '';

  container.innerHTML = `
    <div class="player-badge ${color}" aria-hidden="true">${GLYPHS.k}</div>
    <div class="player-info">
      <div class="player-line">
        <strong>${isEngine ? 'Stockfish' : 'Вы'}</strong>
        <span class="player-color-label">${color === 'w' ? 'белые' : 'чёрные'}</span>
        ${dots}
      </div>
      <div class="captured" aria-label="Взятые фигуры">${capturedHtml}</div>
    </div>
    ${advantage > 0 ? `<span class="advantage">+${advantage}</span>` : ''}
  `;
}

function updateStatus() {
  if (!state.game) return;

  const game = state.game;
  let title = '';
  let detail = '';
  let tone = 'ok';

  if (game.in_checkmate()) {
    const winner = otherColor(game.turn());
    const playerWon = winner === state.playerColor;
    title = 'Мат!';
    detail = playerWon ? 'Вы победили Stockfish' : 'Победил Stockfish';
    tone = playerWon ? 'win' : 'lose';
  } else if (game.in_stalemate()) {
    title = 'Пат';
    detail = 'Ничья: у соперника нет ходов';
    tone = 'draw';
  } else if (game.in_threefold_repetition()) {
    title = 'Ничья';
    detail = 'Троекратное повторение позиции';
    tone = 'draw';
  } else if (game.insufficient_material()) {
    title = 'Ничья';
    detail = 'Недостаточно материала';
    tone = 'draw';
  } else if (game.in_draw()) {
    title = 'Ничья';
    detail = 'Правило 50 ходов';
    tone = 'draw';
  } else if (state.engineBroken && game.turn() !== state.playerColor) {
    title = 'Движок недоступен';
    detail = 'Перезапустите страницу через локальный сервер';
    tone = 'danger';
  } else if (state.thinking) {
    title = 'Stockfish думает…';
    detail = `Уровень: ${levelConfig().name}`;
    tone = 'think';
  } else if (game.in_check()) {
    const playerInCheck = game.turn() === state.playerColor;
    title = playerInCheck ? 'Вам шах!' : 'Шах!';
    detail = 'Защитите короля';
    tone = 'danger';
  } else {
    const playerTurn = game.turn() === state.playerColor;
    const moveNumber = game.fen().split(' ')[5];
    title = playerTurn ? 'Ваш ход' : 'Ход Stockfish';
    detail = `${game.turn() === 'w' ? 'Белые' : 'Чёрные'} · ход ${moveNumber}`;
    tone = 'ok';
  }

  els.statusBar.className = `status-bar tone-${tone}`;
  els.statusTitle.textContent = title;
  els.statusDetail.textContent = detail;
}

function renderMoveList() {
  const history = state.game.history({ verbose: true });

  if (!history.length) {
    els.movesList.innerHTML = '<p class="moves-empty">Сделайте первый ход</p>';
    els.moveCount.textContent = '0';
    return;
  }

  const rows = [];
  for (let i = 0; i < history.length; i += 2) {
    const number = i / 2 + 1;
    const whiteMove = history[i];
    const blackMove = history[i + 1];
    const whiteCurrent = i === history.length - 1;
    const blackCurrent = i + 1 === history.length - 1;

    rows.push(
      `<div class="move-row">`
      + `<span class="move-no">${number}.</span>`
      + `<span class="move-san${whiteCurrent ? ' current' : ''}">${escapeHtml(whiteMove.san)}</span>`
      + `<span class="move-san${blackCurrent ? ' current' : ''}">${blackMove ? escapeHtml(blackMove.san) : ''}</span>`
      + `</div>`,
    );
  }

  if (state.game.game_over()) {
    let result = '½–½';
    if (state.game.in_checkmate()) {
      result = state.game.turn() === 'w' ? '0–1' : '1–0';
    }
    rows.push(`<div class="result-row">${result}</div>`);
  }

  els.movesList.innerHTML = rows.join('');
  els.moveCount.textContent = String(Math.ceil(history.length / 2));
  els.movesList.scrollTop = els.movesList.scrollHeight;
}

function updateUndoButton() {
  const plies = state.game.history().length;
  const isOpeningAsBlack = state.playerColor === 'b' && plies === 1;
  els.undoBtn.disabled = plies === 0 || isOpeningAsBlack || Boolean(state.promotion);
}

/* ---------------------------------------------------------------------------
   11. Новая партия, отмена хода, переворот доски
   --------------------------------------------------------------------------- */

function startNewGame(options = {}) {
  state.generation += 1;
  if (state.engine) state.engine.cancel();
  state.promotion = null;
  if (els.promotion) {
    els.promotion.classList.add('hidden');
    els.promotionChoices.innerHTML = '';
  }

  state.game = new Chess();
  state.selected = null;
  state.legalTargets = new Map();
  state.lastMove = null;
  state.thinking = false;
  state.gameOver = false;
  state.orientation = state.playerColor;
  state.drag = null;

  document.querySelectorAll('.drag-ghost').forEach((ghost) => ghost.remove());

  buildBoard();
  hidePromotion();
  renderPlayers();
  renderMoveList();
  updateStatus();
  updateUndoButton();
  resetEval();

  if (options.notify) showToast('Новая партия');
  maybeEngineTurn();
}

function undoMove() {
  if (!state.game.history().length) return;

  state.generation += 1;
  state.thinking = false;
  if (state.engine) state.engine.cancel();

  let removed = 0;
  while (removed < 2 && state.game.history().length) {
    state.game.undo();
    removed += 1;
    if (state.game.turn() === state.playerColor) break;
  }

  state.selected = null;
  state.legalTargets = new Map();
  state.gameOver = false;
  state.promotion = null;
  hidePromotion();

  const history = state.game.history({ verbose: true });
  state.lastMove = history.length
    ? { from: history[history.length - 1].from, to: history[history.length - 1].to }
    : null;

  renderPosition();
  renderPlayers();
  renderMoveList();
  updateStatus();
  updateUndoButton();
  resetEval();

  if (state.game.turn() !== state.playerColor) maybeEngineTurn();
}

function flipBoard() {
  if (state.thinking) return;
  state.orientation = otherColor(state.orientation);
  clearSelection();
  buildBoard();
  renderPlayers();
}

/* ---------------------------------------------------------------------------
   12. Панель управления
   --------------------------------------------------------------------------- */

function onColorChoice(event) {
  const button = event.target.closest('[data-color]');
  if (!button) return;

  const color = button.dataset.color;
  if (color === state.playerColor) return;

  state.playerColor = color;
  savePrefs();
  syncControls();
  startNewGame();
  showToast(color === 'w' ? 'Вы играете белыми' : 'Вы играете чёрными');
}

function onLevelChange() {
  state.level = Number(els.levelSelect.value) || 0;
  savePrefs();
  updateStatus();
}

function toggleSound() {
  sfx.enabled = !sfx.enabled;
  updateSoundButton();
  savePrefs();
  if (sfx.enabled) sfx.move();
}

/* ---------------------------------------------------------------------------
   13. Движок Stockfish — обёртка над UCI
   --------------------------------------------------------------------------- */

class CancelledError extends Error {
  constructor() {
    super('search cancelled');
    this.name = 'CancelledError';
  }
}

class StockfishEngine {
  constructor(url) {
    this.url = url;
    this.worker = null;
    this.ready = false;
    this.waiters = [];
    this.search = null;
    this.onInfo = () => {};
  }

  async init(timeout = 25000) {
    this.worker = new Worker(this.url);
    this.worker.onmessage = (event) => this.handleMessage(event.data);
    this.worker.onerror = (event) => {
      this.fail(new Error(event.message || 'Ошибка загрузки Stockfish'));
    };

    this.send('uci');
    await this.waitFor((line) => line === 'uciok', timeout, 'uciok');
    this.send('isready');
    await this.waitFor((line) => line === 'readyok', timeout, 'readyok');
    this.ready = true;
  }

  send(command) {
    if (this.worker) this.worker.postMessage(command);
  }

  handleMessage(data) {
    if (typeof data !== 'string') return;

    data.split('\n').forEach((raw) => {
      const line = raw.trim();
      if (!line) return;

      for (const waiter of this.waiters.slice()) {
        if (waiter.test(line)) this.settle(waiter);
      }

      if (!this.search) return;

      if (line.indexOf('info ') === 0) {
        this.onInfo(parseInfoLine(line));
      } else if (line.indexOf('bestmove') === 0) {
        const parts = line.split(/\s+/);
        const search = this.search;
        this.search = null;
        if (search.timer) clearTimeout(search.timer);
        search.resolve(parts[1] || '(none)');
      }
    });
  }

  waitFor(test, timeout, label) {
    return new Promise((resolve, reject) => {
      const waiter = { test, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(new Error(`Таймаут ожидания ${label}`));
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  settle(waiter) {
    clearTimeout(waiter.timer);
    this.waiters = this.waiters.filter((item) => item !== waiter);
    waiter.resolve();
  }

  fail(error) {
    this.ready = false;
    this.waiters.slice().forEach((waiter) => {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    });
    this.waiters = [];
    if (this.search) {
      const search = this.search;
      this.search = null;
      if (search.timer) clearTimeout(search.timer);
      search.reject(error);
    }
  }

  async cancel() {
    if (!this.worker) return;

    if (this.search) {
      const search = this.search;
      this.search = null;
      if (search.timer) clearTimeout(search.timer);
      search.reject(new CancelledError());
    }

    if (!this.ready) return;

    this.send('stop');
    this.send('isready');
    try {
      await this.waitFor((line) => line === 'readyok', 4000, 'readyok');
    } catch (error) {
      /* движок мог уже завершиться — не страшно */
    }
  }

  async searchBestMove(fen, config) {
    if (!this.ready) throw new Error('Движок не готов');

    await this.cancel();

    const search = { resolve: null, reject: null, timer: null };
    const promise = new Promise((resolve, reject) => {
      search.resolve = resolve;
      search.reject = reject;
    });

    search.timer = setTimeout(() => {
      if (this.search === search) {
        this.search = null;
        this.send('stop');
        search.reject(new Error('Stockfish не ответил вовремя'));
      }
    }, config.movetime + 15000);

    this.search = search;
    this.send(`setoption name Skill Level value ${config.skill}`);
    this.send(`position fen ${fen}`);
    this.send(`go depth ${config.depth} movetime ${config.movetime}`);

    return promise;
  }
}

function parseInfoLine(line) {
  const depth = /(?:^|\s)depth\s+(\d+)/.exec(line);
  const nodes = /(?:^|\s)nodes\s+(\d+)/.exec(line);
  const cp = /score\s+cp\s+(-?\d+)/.exec(line);
  const mate = /score\s+mate\s+(-?\d+)/.exec(line);

  return {
    depth: depth ? Number(depth[1]) : null,
    nodes: nodes ? Number(nodes[1]) : null,
    cp: cp ? Number(cp[1]) : null,
    mate: mate ? Number(mate[1]) : null,
  };
}

function parseUciMove(uci) {
  if (typeof uci !== 'string') return null;
  const match = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/.exec(uci.trim());
  if (!match) return null;
  return { from: match[1], to: match[2], promotion: match[3] || undefined };
}

/* ---------------------------------------------------------------------------
   14. Инициализация и ход движка
   --------------------------------------------------------------------------- */

async function initEngine() {
  state.engine = new StockfishEngine(ENGINE_URL);
  state.engine.onInfo = onEngineInfo;
  setEnginePill('запуск…', 'busy');

  try {
    await state.engine.init();
    setEnginePill('готов', 'ok');
    maybeEngineTurn();
  } catch (error) {
    console.error('Stockfish init failed:', error);
    state.engineBroken = true;
    setEnginePill('ошибка', 'error');
    updateStatus();
    showToast('Не удалось запустить Stockfish. Проверьте, что игра открыта через http://localhost.', 'error', 9000);
  }
}

function maybeEngineTurn() {
  if (!state.engine || !state.engine.ready) return;
  if (state.thinking || state.gameOver) return;
  if (!state.game) return;
  if (state.game.turn() === state.playerColor) return;
  if (state.game.game_over()) return;

  runEngineTurn();
}

async function runEngineTurn() {
  if (state.thinking) return;

  const generation = state.generation;
  const config = levelConfig();

  state.thinking = true;
  state.engineBroken = false;
  state.selected = null;
  state.legalTargets = new Map();

  renderPosition();
  renderPlayers();
  updateStatus();
  setEnginePill('думает', 'busy');

  try {
    const best = await state.engine.searchBestMove(state.game.fen(), config);

    if (generation !== state.generation) return;
    if (!best || best === '(none)') {
      updateStatus();
      return;
    }

    const parsed = parseUciMove(best);
    const legalMoves = state.game.moves({ verbose: true });
    const matched = parsed && legalMoves.find((move) => (
      move.from === parsed.from
      && move.to === parsed.to
      && (move.promotion || null) === (parsed.promotion || null)
    ));

    // Страховка: если движок вернул что-то нелегальное — берём случайный ход.
    const chosen = matched || legalMoves[Math.floor(Math.random() * legalMoves.length)];
    if (!chosen) {
      updateStatus();
      return;
    }

    doMove(chosen);
  } catch (error) {
    if (error && error.name === 'CancelledError') return;

    console.error('Stockfish search failed:', error);
    if (generation === state.generation) {
      state.engineBroken = true;
      setEnginePill('ошибка', 'error');
      showToast('Stockfish не ответил. Начните новую партию или перезапустите страницу.', 'error', 6000);
    }
  } finally {
    if (generation === state.generation) {
      state.thinking = false;
      renderPlayers();
      updateStatus();
      updateUndoButton();
      if (!state.engineBroken) setEnginePill('готов', 'ok');
    }
  }
}

function onEngineInfo(info) {
  if (!state.thinking || !state.game) return;

  const sign = state.game.turn() === 'w' ? 1 : -1;
  let text = null;
  let percent = 50;

  if (info.mate !== null) {
    const mate = info.mate * sign;
    text = `${mate > 0 ? '+' : '-'}M${Math.abs(mate)}`;
    percent = mate > 0 ? 100 : 0;
  } else if (info.cp !== null) {
    const cp = info.cp * sign;
    text = `${cp >= 0 ? '+' : ''}${(cp / 100).toFixed(2)}`;
    percent = 100 / (1 + Math.pow(10, -cp / 400));
  }

  if (text !== null) {
    els.evalValue.textContent = text;
    els.evalFill.style.width = `${Math.max(2, Math.min(98, percent))}%`;
  }

  if (info.depth !== null) els.engineDepth.textContent = `глубина ${info.depth}`;
  if (info.nodes !== null) els.engineNodes.textContent = `${formatNodes(info.nodes)} узлов`;
}

function setEnginePill(text, kind) {
  els.enginePill.textContent = text;
  els.enginePill.className = `pill pill-${kind}`;
}

function resetEval() {
  els.evalValue.textContent = '0.00';
  els.evalFill.style.width = '50%';
  els.engineDepth.textContent = 'глубина —';
  els.engineNodes.textContent = '—';
}

/* ---------------------------------------------------------------------------
   15. Всплывающие сообщения
   --------------------------------------------------------------------------- */

let toastTimer = null;

function showToast(message, type = 'info', duration = 3200) {
  if (!els.toast) return;
  els.toast.textContent = message;
  els.toast.className = `toast show${type === 'error' ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('show');
  }, duration);
}
