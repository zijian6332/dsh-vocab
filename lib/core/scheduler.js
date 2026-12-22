// Preserve old levels on upgrade. Advance both scheduling models on each answer.
import { createEmptyCard, fsrs, Rating, State, default_w } from 'ts-fsrs';

export const MIN = 60;
export const HOUR = 3600;
export const DAY = 86400;

export const LEVELS = Object.freeze([600, ...[1, 3, 7, 15, 30, 60, 120].map(d => d * DAY)]);
export const LEVEL_NAMES = Object.freeze(['10分钟', '1天', '3天', '7天', '15天', '30天', '60天', '120天']);
export const MASTERED = 10;
/** Python 里语义为「已完成/不需再学」的状态集合。 */
export const DONE = Object.freeze(['retired', 'mastered', 'learning', 'known']);
const TERMINAL = new Set(['retired', 'mastered', 'known']);

function nowValue(now) {
  // 0 是合法的固定时钟，不能用 `now || Date.now()/1000`。
  return now === null || now === undefined ? Date.now() / 1000 : now;
}

/** Python 真值语义（空对象为假）。 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/** Python int()：非法值抛出异常，由调用方决定回退。 */
function pyInt(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('cannot convert to integer');
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[+-]?\d+$/.test(text)) throw new TypeError('invalid literal for int()');
    const number = Number(text);
    if (!Number.isFinite(number)) throw new RangeError('integer too large');
    return Math.trunc(number);
  }
  throw new TypeError('int() argument must be a number or string');
}

function copyState(state) {
  // 状态是 JSON 安全的普通对象；structuredClone 深拷贝并保留未知字段。
  return structuredClone(state);
}

function assertStateObject(st, purpose) {
  if (st === null || st === undefined) return null;
  if (typeof st !== 'object' || Array.isArray(st)) {
    throw new TypeError(`${purpose} 需要状态对象`);
  }
  return st;
}

/** 0..10 的等级；非法 lv 按 0。 */
export function levelOf(st) {
  const state = assertStateObject(st, 'levelOf');
  if (!pyTruthy(state)) return 0;
  try {
    return Math.max(0, Math.min(MASTERED, pyInt(state.lv === undefined ? 0 : state.lv)));
  } catch {
    return 0;
  }
}

export function isNew(st) {
  const state = assertStateObject(st, 'isNew');
  if (!pyTruthy(state)) return true;
  const status = state.st === undefined ? 'new' : state.st;
  return status === 'new' && levelOf(state) === 0;
}

export function isLearning(st) {
  const state = assertStateObject(st, 'isLearning');
  if (!pyTruthy(state)) return false;
  return state.st === 'learning' && levelOf(state) >= 1 && levelOf(state) < MASTERED;
}

/** @returns {{lv:number,due:null,seen:number,lapse:number,streak:number,st:string}} */
export function newState(now = null) {
  void now; // 兼容旧调用的占位参数。
  return { lv: 0, due: null, seen: 0, lapse: 0, streak: 0, st: 'new' };
}

/**
 * 返回独立副本，把旧 0 基等级转换为 V1.3 的 1 基学习等级。
 * legacy 必须由调用方 memory_schema != 2 决定；现代状态幂等。
 */
export function migrateState(st, legacy = false) {
  const source = assertStateObject(st, 'migrateState');
  const out = pyTruthy(source) ? copyState(source) : newState();
  if ('retry_now' in out) delete out.retry_now;
  let lv = levelOf(out);
  let status = pyTruthy(out.st) ? out.st : (lv ? 'learning' : 'new');

  if (legacy) {
    if (status === 'new') {
      lv = 1;
      status = 'learning';
    } else if (status === 'learning') {
      lv = Math.min(MASTERED, lv + 1);
    } else if (status === 'mastered') {
      lv = MASTERED;
    }
  }

  if (status === 'mastered' || (lv === MASTERED && status !== 'retired' && status !== 'known')) {
    lv = MASTERED;
    status = 'mastered';
  } else if (status === 'new' || status === 'learning') {
    status = lv ? 'learning' : 'new';
  }

  out.lv = lv;
  out.st = status;
  if (!('due' in out)) out.due = null;
  if (TERMINAL.has(status) || (status === 'new' && lv === 0)) out.due = null;
  if (!('seen' in out)) out.seen = 0;
  if (!('lapse' in out)) out.lapse = 0;
  if (!('streak' in out)) out.streak = 0;
  return out;
}

/** 逐词迁移；原 states 和其中的状态均不修改。 */
export function migrateStates(states, legacy = false) {
  if (states === null || typeof states !== 'object' || Array.isArray(states)) {
    throw new TypeError('migrateStates 需要 states 对象');
  }
  const out = {};
  for (const key of Object.keys(states)) {
    out[key] = migrateState(states[key], legacy);
  }
  return out;
}

export function intervalText(seconds) {
  if (seconds >= DAY) return Math.round(seconds / DAY) + ' 天后';
  if (seconds >= HOUR) return Math.round(seconds / HOUR) + ' 小时后';
  return Math.max(1, Math.round(seconds / MIN)) + ' 分钟后';
}

export function applyRating(st, feedback, now, mode = 'fsrs', weights = null) {
  const rating = {known: Rating.Good, fuzzy: Rating.Hard, unknown: Rating.Again}[feedback];
  if (!Number.isInteger(rating) || !['fsrs', 'simple'].includes(mode)) throw new Error('无效的复习选项');
  const out = migrateState(st);
  if (TERMINAL.has(out.st)) throw new Error('已排除的词不能作答');
  const date = new Date(nowValue(now) * 1000);
  const card = out.card ? { ...out.card, last_review: new Date(out.card.last_review), due: new Date(out.card.due) }
    : createEmptyCard(date);
  if (card.last_review > date) throw new Error('系统时间早于上次作答，未更新此题');
  // py-fsrs counts complete elapsed 24-hour periods. ts-fsrs compares UTC dates.
  // Align only the temporary input, retaining exact timestamps in the review log.
  if (card.last_review) {
    const days = Math.floor((date - card.last_review) / 86400000);
    card.last_review = new Date(date.getTime() - days * 86400000);
  }
  const model = fsrs({ request_retention: 0.9, enable_fuzz: false, w: weights || default_w,
    learning_steps: ['1m', '10m'], relearning_steps: ['10m'] });
  const next = model.next(card, date, rating).card;
  // The Windows learning steps average to 5m30s on Hard, without minute rounding.
  if (rating === Rating.Hard && [State.New, State.Learning].includes(card.state)) {
    next.due = new Date(date.getTime() + (card.learning_steps ? 600 : 330) * 1000);
  }
  let level = Math.min(LEVELS.length, out.simple_level ?? levelOf(out));
  if (rating === Rating.Good) level = Math.min(level + 1, LEVELS.length);
  if (rating === Rating.Again) level = Math.max(0, level - 2);
  const delay = rating === Rating.Again ? MIN : LEVELS[level - 1] ?? 5 * MIN;
  if (mode === 'simple') next.due = new Date(date.getTime() + delay * 1000);
  out.card = { ...next, due: next.due.getTime(), last_review: date.getTime() };
  out.st = 'learning';
  out.simple_level = level;
  out.lv = Math.max(1, level);
  out.mode = mode;
  out.due = out.card.due / 1000;
  out.seen++;
  if (rating === Rating.Again) out.lapse++;
  out.streak = rating === Rating.Again ? out.streak + 1 : 0;
  // Only observed responses, never reconstructed legacy history. Undo restores the prior state.
  (out.reviews ??= []).push([rating, date.getTime()]);
  return out;
}

export const onRemember = (st, now) => applyRating(st, 'known', now);
export const onForget = (st, now) => applyRating(st, 'unknown', now);
export const onFuzzy = (st, now) => applyRating(st, 'fuzzy', now);

/** 保留旧 API 的主动出库；不会再被新词或复习队列选中。 */
export function onRetire(st) {
  const out = migrateState(st);
  out.st = 'retired';
  out.due = null;
  return out;
}

function* dueEntries(words, states, now) {
  for (let idx = 0; idx < words.length; idx += 1) {
    const w = words[idx];
    const key = w && w.w;
    const st = states[key];
    if (isLearning(st) && st.due !== null && st.due !== undefined && st.due <= now) {
      yield { idx, w, st };
    }
  }
}

/**
 * 保留旧 (due, word, state) 结构，按传入词书顺序而不是 due 排序。
 * @returns {Array<[number, object, object]>}
 */
export function dueQueue(words, states, now = null) {
  const time = nowValue(now);
  const out = [];
  for (const { w, st } of dueEntries(words, states, time)) out.push([st.due, w, st]);
  return out;
}

/** 当前词书此刻的到期旧词；idx 是传入 words 的真实索引。 */
export function reviewItems(words, states, now = null) {
  const time = nowValue(now);
  const out = [];
  for (const { idx, w, st } of dueEntries(words, states, time)) {
    out.push({ kind: 'review', w, st, idx });
  }
  return out;
}

/**
 * 兼容旧的单步新词 API，返回 [item, cursor]，不修改 states。
 * 此 API 不管理重试间隔；完整学习流程使用 StudyQueue。
 * @returns {[object, number]}
 */
export function nextNew(words, states, cursor) {
  // Python int(cursor) 对非法输入抛错，不静默变 0；负游标按 0 处理。
  let i = Math.max(0, pyInt(cursor));
  if (!Number.isFinite(i)) i = 0;
  while (i < words.length) {
    const w = words[i];
    const key = w && w.w;
    const st = states[key];
    if (isNew(st)) {
      return [{ kind: 'new', w, st: st === undefined ? null : st, idx: i }, i];
    }
    i += 1;
  }
  return [null, i];
}

// 兼容 Python 同名导出（host 层优先使用 camelCase）。
export const new_state = newState;
export const migrate_state = migrateState;
export const migrate_states = migrateStates;
export const on_remember = onRemember;
export const on_forget = onForget;
export const on_fuzzy = onFuzzy;
export const on_retire = onRetire;
export const due_queue = dueQueue;
export const review_items = reviewItems;
export const next_new = nextNew;

export default {
  MIN,
  HOUR,
  DAY,
  LEVELS,
  LEVEL_NAMES,
  MASTERED,
  DONE,
  newState,
  migrateState,
  migrateStates,
  onRemember,
  onForget,
  onFuzzy,
  onRetire,
  dueQueue,
  reviewItems,
  nextNew,
};
