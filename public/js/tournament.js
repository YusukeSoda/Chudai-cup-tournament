/*
 * 中大杯 大会ロジック
 *
 * 運営画面（operator.js）と表示画面（display.js）の両方で使います。
 *   derive(state)    保存されている状態から、順位・組み合わせ・いまの試合などを計算する
 *   act.〇〇(state)  運営の操作で状態を書き換える（呼び出す側で複製したものを渡す）
 *
 * 大会形式（かわロボ公式 競技規則を参考にした、中大杯のルール）
 *   予選   3〜4台のブロックで総当たり。1本勝負（2分・延長なし）。勝ち3点・引き分け1点
 *          同点は直接対決。それでも並んで進出に関わるときは、操縦者どうしのじゃんけん
 *   決勝T  予選を勝ち抜いた8台。3本勝負（2ラウンド先取）。3位決定戦は決勝の前
 */

export const SCHEMA = 1;
export const MIN_ROBOTS = 9;
export const MAX_ROBOTS = 32;
export const MAX_NAME = 20;
export const MAX_TITLE = 30; // 大会名（表示画面では、長いときは文字を細くして収める）
export const MAX_EDITION = 12; // 「第3回」の欄
export const STEPS = ['予選', '準々決勝', '準決勝', '3位決定戦', '決勝'];
export const FINAL_IDS = ['qf1', 'qf2', 'qf3', 'qf4', 'sf1', 'sf2', 'third', 'final'];

const BLOCK_NAMES = 'ABCDEFGH';

// 決勝トーナメントの各試合: [ラウンド名, 何試合目（1試合だけのときは 0）, 進行表示の段階]
const FINAL_INFO = {
  qf1: ['準々決勝', 1, 1], qf2: ['準々決勝', 2, 1], qf3: ['準々決勝', 3, 1], qf4: ['準々決勝', 4, 1],
  sf1: ['準決勝', 1, 2], sf2: ['準決勝', 2, 2], third: ['3位決定戦', 0, 3], final: ['決勝', 0, 4],
};
// 準々決勝より後の試合に出る2台（w = その試合の勝者、l = 敗者）
const FEEDS = {
  sf1: [['w', 'qf1'], ['w', 'qf2']],
  sf2: [['w', 'qf3'], ['w', 'qf4']],
  third: [['l', 'sf1'], ['l', 'sf2']],
  final: [['w', 'sf1'], ['w', 'sf2']],
};
// 勝者が変わったときに、記録を消す必要がある後の試合
const DOWNSTREAM = {
  qf1: ['sf1', 'third', 'final'], qf2: ['sf1', 'third', 'final'],
  qf3: ['sf2', 'third', 'final'], qf4: ['sf2', 'third', 'final'],
  sf1: ['third', 'final'], sf2: ['third', 'final'],
  third: [], final: [],
};
// ブロック内の総当たりを3巡に分ける（ブロックの何番目どうしが当たるか）。どのロボットも1巡に1試合まで
const ROUND_ROBIN = {
  4: [[[0, 1], [2, 3]], [[0, 2], [1, 3]], [[0, 3], [1, 2]]],
  3: [[[0, 1]], [[0, 2]], [[1, 2]]],
};

/* ---------- 状態 ---------- */

export function emptyState() {
  return {
    schema: SCHEMA,
    edition: '第3回',
    title: '中大杯',
    phase: 'setup',            // setup（準備）→ prelim（予選）→ final（決勝トーナメント）
    robots: [],                // {id, name}
    blocks: [],                // {name, robots: [id]}
    prelim: [],                // {id, block, turn, a, b, result: null | 'a' | 'b' | 'd'}  a = 赤, b = 青
    janken: {},                // 同順位をじゃんけんで決めた結果（キー → 勝った順の id）
    final: null,               // {seeds: [{id, label}] ×8, matches: {qf1: {rounds: [], judge: null}, ...}}
    current: null,             // 運営が選んだ「いまの試合」の id（null なら順番どおり）
    display: {screen: 'auto', theme: 'dark', rotate: true},
  };
}

const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const isId = x => typeof x === 'string' && x !== '';
const listOf = x => (Array.isArray(x) ? x : []);

// 名前や大会名に混ざると困る文字を直す
//   ・文字の向きを変える記号（U+202E など）… 同じ行に並ぶほかの名前まで逆向きに見えてしまうので取り除く
//   ・ペアになっていないサロゲート（絵文字を途中で切ったかけら）… 保存できないので「�」に置き換える
const DIRECTION_MARKS = /[؜‎‏‪-‮⁦-⁩]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export function cleanText(value) {
  return String(value ?? '').replace(LONE_SURROGATE, '�').replace(DIRECTION_MARKS, '');
}

// 古いデータや一部が欠けた・壊れたデータ（手で書き換えたファイルなど）でも動くように、
// 足りない項目を補い、形のおかしい項目は捨てる
export function normalize(raw) {
  const base = emptyState();
  const src = isObj(raw) ? raw : {};
  const s = {...base, ...src};
  s.edition = typeof src.edition === 'string' ? cleanText(src.edition) : base.edition;
  const title = typeof src.title === 'string' ? cleanText(src.title) : '';
  s.title = title.trim() ? title : base.title;
  s.display = {...base.display, ...(isObj(src.display) ? src.display : {})};
  s.robots = listOf(src.robots).filter(r => isObj(r) && isId(r.id)).map(r => ({...r, name: cleanText(r.name)}));
  s.blocks = listOf(src.blocks).filter(isObj).map(b => ({...b, name: String(b.name ?? ''), robots: listOf(b.robots).filter(isId)}));
  s.prelim = listOf(src.prelim).filter(m => isObj(m) && isId(m.id)).map(m => ({...m, result: ['a', 'b', 'd'].includes(m.result) ? m.result : null}));
  s.janken = isObj(src.janken) ? Object.fromEntries(Object.entries(src.janken).filter(([, order]) => Array.isArray(order) && order.every(isId))) : {};
  if (!['setup', 'prelim', 'final'].includes(s.phase)) s.phase = 'setup';
  if (s.phase !== 'setup' && !blocksOk(s)) s.phase = 'setup';
  if (s.phase === 'setup') Object.assign(s, {blocks: [], prelim: []});
  if (s.phase === 'final' && !seedsOk(s)) s.phase = 'prelim';
  s.final = s.phase === 'final' ? cleanFinal(s.final) : null;
  if (!isId(s.current)) s.current = null;
  return s;
}

// ブロック分けが決まりどおりか（台数に合ったブロック数で、どのロボットも1つのブロックにだけいる）
function blocksOk(s) {
  const ids = s.blocks.flatMap(b => b.robots);
  const plan = blockPlan(ids.length);
  const known = new Set(s.robots.map(r => r.id));
  return !!plan && s.blocks.length === plan.g && s.blocks.every(b => ROUND_ROBIN[b.robots.length])
    && new Set(s.blocks.map(b => b.name)).size === s.blocks.length
    && new Set(ids).size === ids.length && ids.every(id => known.has(id));
}

function seedsOk(s) {
  const seeds = s.final?.seeds;
  const known = new Set(s.robots.map(r => r.id));
  return Array.isArray(seeds) && seeds.length === 8 && seeds.every(x => isObj(x) && known.has(x.id)) && new Set(seeds.map(x => x.id)).size === 8;
}

function cleanFinal(f) {
  const recs = isObj(f.matches) ? f.matches : {};
  const matches = Object.fromEntries(FINAL_IDS.map(id => {
    const rec = isObj(recs[id]) ? recs[id] : {};
    const rounds = listOf(rec.rounds).filter(r => ['a', 'b', 'd'].includes(r)).slice(0, 4);
    return [id, {rounds, judge: rec.judge === 'a' || rec.judge === 'b' ? rec.judge : null}];
  }));
  return {...f, seeds: f.seeds.map(x => ({...x, label: cleanText(x.label)})), matches};
}

/* ---------- 登録・ブロック分け ---------- */

// 台数からブロックの分け方を決める
//   12〜16台 … 4ブロック。各ブロック上位2台が決勝トーナメントへ
//   24台以上 … 8ブロック。各ブロック1位が決勝トーナメントへ
//   それ以外 … (台数÷3)ブロック。各ブロック1位（9〜11台は上位2台）＋ 残りの枠は次の順位どうしを比べて決める
export function blockPlan(n) {
  if (!(n >= MIN_ROBOTS && n <= MAX_ROBOTS)) return null;
  const g = n >= 24 ? 8 : n >= 12 && n <= 16 ? 4 : Math.floor(n / 3);
  const fours = n - 3 * g;                 // 4台ブロックの数（残りは3台ブロック）
  const auto = g <= 4 ? 2 : 1;             // 各ブロックからそのまま進む台数
  const wild = 8 - auto * g;               // 各ブロックの次の順位どうしを比べて決める枠
  const sizes = Array.from({length: g}, (_, b) => (b < fours ? 4 : 3));
  const matches = sizes.reduce((sum, k) => sum + (k * (k - 1)) / 2, 0);
  return {n, g, fours, auto, wild, sizes, matches};
}

export function planText(plan) {
  const parts = [];
  if (plan.fours) parts.push(`4台×${plan.fours}`);
  if (plan.g - plan.fours) parts.push(`3台×${plan.g - plan.fours}`);
  const top = plan.auto === 2 ? '各ブロック上位2台' : '各ブロック1位';
  const advance = plan.wild ? `${top}＋各ブロック${plan.auto + 1}位のうち上位${plan.wild}台` : top;
  return {format: `${plan.g}ブロック（${parts.join('・')}）の総当たり`, advance: `${advance}が決勝トーナメントへ`};
}

export function parseNames(text) {
  return String(text ?? '').split(/\r?\n/).map(line => cleanText(line).trim()).filter(Boolean);
}

export function countProblem(n) {
  if (n < MIN_ROBOTS) return `ロボットは${MIN_ROBOTS}台以上必要です（いま${n}台）`;
  if (n > MAX_ROBOTS) return `ロボットは${MAX_ROBOTS}台までです（いま${n}台）`;
  return '';
}

export function nameProblems(names) {
  const problems = [];
  const seen = new Set();
  const dup = new Set();
  for (const name of names) (seen.has(name) ? dup : seen).add(name);
  if (dup.size) problems.push(`同じ名前があります：${[...dup].join('、')}`);
  const long = names.filter(name => [...name].length > MAX_NAME);
  if (long.length) problems.push(`名前は${MAX_NAME}文字までにしてください：${long.join('、')}`);
  return problems;
}

export function shuffle(list) {
  const out = [...list];
  const random = () => {
    const u = new Uint32Array(1);
    globalThis.crypto.getRandomValues(u);
    return u[0] / 2 ** 32;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// 並び順どおりに、A・B・C…と1台ずつ配る（同じチームのロボットを続けて書けば別々のブロックになる）
export function dealBlocks(ids, plan) {
  const blocks = plan.sizes.map((_, b) => ({name: BLOCK_NAMES[b], robots: []}));
  ids.forEach((id, i) => {
    const b = i < 3 * plan.g ? i % plan.g : i - 3 * plan.g;
    blocks[b].robots.push(id);
  });
  return blocks;
}

// 予選の対戦順。1巡目→2巡目→3巡目の順に、各巡でAブロックから並べる（同じロボットは連戦にならない）
export function makePrelim(blocks) {
  const list = [];
  for (let turn = 0; turn < 3; turn++) {
    for (const block of blocks) {
      for (const [i, j] of ROUND_ROBIN[block.robots.length][turn]) {
        list.push({id: `p${list.length + 1}`, block: block.name, turn: turn + 1, a: block.robots[i], b: block.robots[j], result: null});
      }
    }
  }
  return list;
}

// 所要時間の目安（分）。予選1試合4〜5分、決勝トーナメント1試合8〜10分、予選と決勝の間の休憩10〜15分
export function estimateMinutes(prelimMatches) {
  return [prelimMatches * 4 + 10 + 8 * 8, prelimMatches * 5 + 15 + 8 * 10];
}

export function formatMinutes(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}時間${m ? `${m}分` : ''}` : `${m}分`;
}

/* ---------- 計算（画面に出す情報） ---------- */

export function derive(input) {
  const s = normalize(input);
  const robotMap = new Map(s.robots.map(r => [r.id, r]));
  const nameOf = id => (id && robotMap.get(id)?.name) || '';
  const inBlocks = s.blocks.reduce((n, b) => n + b.robots.length, 0);
  const plan = blockPlan(s.phase === 'setup' ? s.robots.length : inBlocks);
  const v = {phase: s.phase, edition: s.edition, title: s.title, display: s.display, robots: s.robots, nameOf, plan, planText: plan ? planText(plan) : null};

  const prelimMatches = s.prelim.map((m, i) => ({
    ...m, kind: 'prelim', no: i + 1, aId: m.a, bId: m.b, done: !!m.result, ready: true,
    label: `予選 第${i + 1}試合`, short: `第${i + 1}試合`, sub: `${m.block}ブロック ・ 1本勝負`,
  }));
  v.final = s.phase === 'final' ? deriveFinal(s) : null;

  const list = s.phase === 'prelim' ? prelimMatches : v.final ? v.final.matches : [];
  const current = list.find(m => m.id === s.current && !m.done && m.ready) || list.find(m => !m.done && m.ready) || null;
  v.prelim = derivePrelim(s, plan, prelimMatches, s.phase === 'prelim' ? current?.id : null);
  const rest = list.filter(m => !m.done && m !== current);
  v.current = current;
  v.next = rest.find(m => m.ready) || rest[0] || null;
  v.later = rest.filter(m => m !== v.next).slice(0, 3);

  const finalDone = v.final ? v.final.matches.filter(m => m.done).length : 0;
  const prelimTotal = s.phase === 'setup' ? (plan ? plan.matches : 0) : s.prelim.length;
  v.progress = {done: prelimMatches.filter(m => m.done).length + finalDone, total: prelimTotal + FINAL_IDS.length};
  v.champion = v.final?.champion ?? null;
  v.runnerUp = v.final?.runnerUp ?? null;
  v.thirdPlace = v.final?.third ?? null;
  // 画面上部の進行表示（STEPS の何番目か。準備中は -1、全部終わったら STEPS.length）
  v.step = s.phase === 'prelim' ? 0 : s.phase === 'final' ? (current ? current.step : v.champion ? STEPS.length : 1) : -1;
  return v;
}

function derivePrelim(s, plan, matches, currentId) {
  const turns = [1, 2, 3].map(t => matches.filter(m => m.turn === t));
  if (!plan || !s.blocks.length) return {matches, turns, blocks: [], wild: null, allDone: false, pending: [], ready: false, seeds: null};
  const blocks = s.blocks.map((block, index) => computeBlock(s, block, index, plan, matches, currentId));
  const allDone = matches.length > 0 && matches.every(m => m.done);
  const pending = blocks.flatMap(b => b.pending);
  const wild = plan.wild > 0 ? computeWild(s, blocks, plan, allDone && pending.length === 0) : null;
  if (wild) pending.push(...wild.pending);
  const ready = allDone && pending.length === 0;
  return {matches, turns, blocks, wild, allDone, pending, ready, seeds: ready ? makeSeeds(blocks, wild, plan) : null};
}

// 1つのブロックの順位
function computeBlock(s, block, index, plan, allMatches, currentId) {
  const matches = allMatches.filter(m => m.block === block.name);
  const rows = block.robots.map((id, k) => ({id, k, w: 0, d: 0, l: 0, slots: []}));
  const byId = new Map(rows.map(r => [r.id, r]));
  for (const m of matches) {
    for (const [id, side] of [[m.a, 'a'], [m.b, 'b']]) {
      const r = byId.get(id);
      if (!r) continue;
      if (m.result) {
        const st = m.result === 'd' ? 'd' : m.result === side ? 'w' : 'l';
        r[st] += 1;
        r.slots.push(st);
      } else {
        r.slots.push(m.id === currentId ? 'live' : 'p');
      }
    }
  }
  for (const r of rows) {
    r.pts = 3 * r.w + r.d;
    r.played = r.w + r.d + r.l;
  }
  const beats = (x, y) => matches.some(m => (m.a === x && m.b === y && m.result === 'a') || (m.a === y && m.b === x && m.result === 'b'));
  rows.sort((x, y) => y.pts - x.pts || y.w - x.w || x.k - y.k);
  const done = matches.filter(m => m.done).length;
  const complete = done === matches.length;
  const scope = `block:${block.name}`;
  const tiers = orderTiers(rows, (x, y) => x.pts === y.pts && x.w === y.w, beats, ids => jankenOrder(s, scope, ids));
  // 進出に関わる順位の境目（そのまま進む台数と、次の順位どうしの比較に回る1台）
  const bounds = plan.wild > 0 ? [plan.auto, plan.auto + 1] : [plan.auto];
  const {list, pending} = layoutTiers(tiers, bounds, plan.auto, complete, {scope, block: block.name, label: `${block.name}ブロック`});
  return {name: block.name, index, size: block.robots.length, rows: list, total: matches.length, done, complete, live: matches.some(m => m.id === currentId), pending};
}

// 各ブロックの (auto+1) 位どうしの比較（試合数が違うので1試合あたりの勝点で比べる）。
// 表示しているのは1試合あたりの勝点だけなので、それが同じならじゃんけん（試合数が違うと勝ち数は比べられない）
function computeWild(s, blocks, plan, resolvable) {
  const cands = blocks.map(b => {
    const r = b.rows[plan.auto];
    // undecided: ブロックの中のじゃんけんがまだで、どのロボットがこの順位になるか決まっていない
    // （成績は同点の台どうしで同じなので、比較の並びは変わらない）
    return {...r, block: b.name, blockIndex: b.index, avg: r.played ? r.pts / r.played : 0, undecided: !!r.jk};
  });
  cands.sort((x, y) => y.avg - x.avg || x.blockIndex - y.blockIndex);
  const tiers = orderTiers(cands, (x, y) => x.avg === y.avg, null, ids => jankenOrder(s, 'wild', ids));
  const {list, pending} = layoutTiers(tiers, [plan.wild], plan.wild, resolvable, {scope: 'wild', label: `各ブロック${plan.auto + 1}位どうし`});
  return {rows: list, take: plan.wild, place: plan.auto + 1, pending};
}

// 並べた順に、同じ成績のグループ（同順位）ごとに分ける。直接対決で分けられるところは分け、
// じゃんけんの結果が記録されていればその順にする
function orderTiers(sorted, same, beats, janken) {
  const groups = [];
  for (const r of sorted) {
    const g = groups[groups.length - 1];
    if (g && same(g[0], r)) g.push(r);
    else groups.push([r]);
  }
  const tiers = beats ? groups.flatMap(g => splitByHeadToHead(g, beats)) : groups;
  return tiers.flatMap(t => {
    if (t.length < 2) return [t];
    const order = janken(t.map(r => r.id));
    if (!order) return [t];
    // じゃんけんで決めたのは上位の何台かだけのこともある（残りは同順位のまま）
    const rest = t.filter(r => !order.includes(r.id));
    return [...order.map(id => [t.find(r => r.id === id)]), ...(rest.length ? [rest] : [])];
  });
}

// 同じ成績のロボットどうしの直接対決で勝った数で並べる（三すくみなどは分けられないまま残る）
function splitByHeadToHead(group, beats) {
  if (group.length < 2) return [group];
  const wins = new Map(group.map(r => [r.id, group.filter(o => o !== r && beats(r.id, o.id)).length]));
  const levels = [...new Set(wins.values())].sort((x, y) => y - x);
  if (levels.length === 1) return [group];
  return levels.flatMap(n => splitByHeadToHead(group.filter(r => wins.get(r.id) === n), beats));
}

// 順位をつける。同順位が進出の境目をまたいでいたら、じゃんけん待ちにする
function layoutTiers(tiers, bounds, qualify, resolvable, meta) {
  const list = [];
  const pending = [];
  let pos = 0;
  for (const tier of tiers) {
    const start = pos;
    const end = pos + tier.length;
    const inside = tier.length > 1 ? bounds.filter(k => start < k && k < end) : [];
    const crossing = inside.length > 0;
    for (const r of tier) list.push({...r, rank: start + 1, pos: list.length, tierEnd: end, q: end <= qualify, jk: crossing && resolvable});
    if (crossing && resolvable) {
      // need = じゃんけんで上から何台を決めれば、進出の境目がはっきりするか
      pending.push({...meta, key: jankenKey(meta.scope, tier.map(r => r.id)), ids: tier.map(r => r.id), from: start + 1, to: end, need: Math.max(...inside) - start});
    }
    pos = end;
  }
  for (const r of list) r.cut = r.pos === qualify - 1 && r.tierEnd === qualify && qualify < list.length;
  return {list, pending};
}

export function jankenKey(scope, ids) {
  return `${scope}|${[...ids].sort().join(',')}`;
}

// じゃんけんで決めた順（勝った順。上位の何台かだけのこともある）
function jankenOrder(s, scope, ids) {
  const order = s.janken[jankenKey(scope, ids)];
  if (!Array.isArray(order) || !order.length || order.length > ids.length) return null;
  if (new Set(order).size !== order.length || !order.every(id => ids.includes(id))) return null;
  return order;
}

// 決勝トーナメントの8台を、準々決勝の並び（2台ずつ1試合）で返す。label は "A1"（Aブロック1位）など。
// 1位が2台並んだまま2台とも進むときは、順位表に合わせて2台とも "A1" にする
function makeSeeds(blocks, wild, plan) {
  const entry = (b, p) => {
    const r = b.rows[p];
    return {id: r.id, label: `${b.name}${r.rank}`, block: b.name, blockIndex: b.index, w: r.w, avg: r.played ? r.pts / r.played : 0};
  };
  if (plan.g === 4 && plan.wild === 0) {
    // 各ブロック1位と、別のブロックの2位を当てる。同じブロックの2台は決勝まで当たらない
    const [A, B, C, D] = blocks;
    return [entry(A, 0), entry(B, 1), entry(C, 0), entry(D, 1), entry(B, 0), entry(A, 1), entry(D, 0), entry(C, 1)];
  }
  const strength = (x, y) => y.avg - x.avg || y.w - x.w || x.blockIndex - y.blockIndex;
  const pool = [];
  for (let p = 0; p < plan.auto; p++) pool.push(...blocks.map(b => entry(b, p)).sort(strength));
  if (wild) pool.push(...wild.rows.slice(0, plan.wild).map(r => entry(blocks[r.blockIndex], plan.auto)));
  // 1番手-8番手、4-5、2-7、3-6
  const seeds = [0, 7, 3, 4, 1, 6, 2, 5].map(k => pool[k]);
  avoidSameBlock(seeds);
  return seeds;
}

const PERMUTATIONS = (() => {
  const out = [];
  const walk = (rest, acc) => {
    if (!rest.length) out.push(acc);
    rest.forEach((x, i) => walk([...rest.slice(0, i), ...rest.slice(i + 1)], [...acc, x]));
  };
  walk([0, 1, 2, 3], []);
  return out;
})();

// 準々決勝で同じブロックどうしが当たらないように、下側の4台を入れ替える。
// 入れ替えるなら、強さの順（シード）が近い台どうしにする
const BOTTOM_SEED = [7, 4, 6, 5]; // 下側の4台が、何番手のシードか
function avoidSameBlock(seeds) {
  const tops = [0, 2, 4, 6].map(i => seeds[i]);
  const bottoms = [1, 3, 5, 7].map(i => seeds[i]);
  const cost = p => p.reduce((n, j, i) => n + (tops[i].block === bottoms[j].block ? 100 : 0) + Math.abs(BOTTOM_SEED[i] - BOTTOM_SEED[j]), 0);
  const best = PERMUTATIONS.reduce((a, p) => (cost(p) < cost(a) ? p : a), [0, 1, 2, 3]);
  best.forEach((j, i) => { seeds[2 * i + 1] = bottoms[j]; });
}

function deriveFinal(s) {
  const byId = {};
  const matches = FINAL_IDS.map((id, k) => {
    const [round, no, step] = FINAL_INFO[id];
    const [a, b] = k < 4 ? [s.final.seeds[2 * k] || null, s.final.seeds[2 * k + 1] || null] : FEEDS[id].map(([wl, src]) => entrant(byId[src], wl));
    const rec = s.final.matches?.[id] || {rounds: [], judge: null};
    const ready = !!(a && b);
    const o = finalOutcome(rec);
    const winner = ready ? o.winner : null;
    const m = {
      id, kind: 'final', round, no, step, a, b, aId: a?.id ?? null, bId: b?.id ?? null, ready,
      rounds: ready ? [...rec.rounds] : [], judge: ready ? rec.judge || null : null,
      wa: ready ? o.wa : 0, wb: ready ? o.wb : 0, played: ready ? o.played : 0,
      winner, by: winner ? o.by : null, done: !!winner, needJudge: ready && !winner && o.played >= 4,
      label: no ? `${round} 第${no}試合` : round, short: no ? `${round} 第${no}試合` : round,
    };
    m.sub = `3本勝負 ・ ${roundLabel(m)}`;
    byId[id] = m;
    return m;
  });
  const f = byId.final;
  const t = byId.third;
  return {
    matches, byId,
    champion: f.done ? f[f.winner] : null,
    runnerUp: f.done ? f[other(f.winner)] : null,
    third: t.done ? t[t.winner] : null,
  };
}

const other = side => (side === 'a' ? 'b' : 'a');

function entrant(m, wl) {
  if (!m || !m.winner) return null;
  return m[wl === 'w' ? m.winner : other(m.winner)];
}

// 決勝トーナメントの1試合の勝敗。2ラウンド先に取ったほうの勝ち。判定（不戦勝なども）は judge に記録
export function finalOutcome(rec) {
  const rounds = Array.isArray(rec?.rounds) ? rec.rounds : [];
  const wa = rounds.filter(r => r === 'a').length;
  const wb = rounds.filter(r => r === 'b').length;
  let winner = null;
  let by = null;
  if (rec?.judge === 'a' || rec?.judge === 'b') { winner = rec.judge; by = 'judge'; }
  else if (wa >= 2) { winner = 'a'; by = 'rounds'; }
  else if (wb >= 2) { winner = 'b'; by = 'rounds'; }
  return {wa, wb, winner, by, played: rounds.length};
}

export function roundLabel(m) {
  if (m.done) return m.by === 'judge' ? '判定' : '終了';
  if (m.played < 3) return `ラウンド ${m.played + 1} / 3`;
  if (m.played === 3) return '延長ラウンド';
  return '判定';
}

export function downstreamOf(id) {
  return DOWNSTREAM[id] || [];
}

/* ---------- 運営の操作 ---------- */

export const act = {
  setTitle(s, edition, title) {
    const e = cleanText(edition).trim();
    const t = cleanText(title).trim() || '大会';
    if ([...e].length > MAX_EDITION) throw new Error(`「第○回」の欄は${MAX_EDITION}文字までにしてください`);
    if ([...t].length > MAX_TITLE) throw new Error(`大会名は${MAX_TITLE}文字までにしてください`);
    s.edition = e;
    s.title = t;
    return s;
  },

  setRobots(s, names) {
    if (s.phase !== 'setup') throw new Error('予選が始まったあとは登録を変えられません（ロボット名の修正は「設定」から）');
    const clean = names.map(name => cleanText(name).trim()).filter(Boolean);
    const problems = nameProblems(clean);
    if (problems.length) throw new Error(problems[0]);
    s.robots = clean.map((name, i) => ({id: `r${i + 1}`, name}));
    return s;
  },

  renameRobots(s, names) {
    const next = s.robots.map(r => {
      const name = cleanText(names[r.id]).trim();
      return name ? {...r, name} : r;
    });
    const problems = nameProblems(next.map(r => r.name));
    if (problems.length) throw new Error(problems[0]);
    s.robots = next;
    return s;
  },

  startPrelim(s) {
    if (s.phase !== 'setup') throw new Error('予選はもう始まっています');
    const problem = countProblem(s.robots.length) || nameProblems(s.robots.map(r => r.name))[0];
    if (problem) throw new Error(problem);
    const plan = blockPlan(s.robots.length);
    s.blocks = dealBlocks(s.robots.map(r => r.id), plan);
    s.prelim = makePrelim(s.blocks);
    Object.assign(s, {janken: {}, final: null, current: null, phase: 'prelim'});
    return s;
  },

  backToSetup(s) {
    Object.assign(s, {phase: 'setup', blocks: [], prelim: [], janken: {}, final: null, current: null});
    return s;
  },

  recordPrelim(s, id, result) {
    if (s.phase !== 'prelim') throw new Error('決勝トーナメントが始まっているので、予選の結果は変えられません（設定の「予選に戻る」から）');
    const m = s.prelim.find(x => x.id === id);
    if (!m) throw new Error('試合が見つかりません');
    if (![null, 'a', 'b', 'd'].includes(result)) throw new Error('結果の指定が正しくありません');
    m.result = result;
    if (s.current === id) s.current = null;
    return s;
  },

  setCurrent(s, id) {
    const list = s.phase === 'prelim' ? s.prelim.map(m => ({id: m.id, done: !!m.result, ready: true})) : s.phase === 'final' ? deriveFinal(s).matches : [];
    const m = list.find(x => x.id === id);
    if (!m) throw new Error('試合が見つかりません');
    if (m.done) throw new Error('この試合はもう結果が記録されています');
    if (!m.ready) throw new Error('対戦する2台がまだ決まっていません');
    s.current = id;
    return s;
  },

  setJanken(s, key, order) {
    s.janken = {...s.janken, [key]: [...order]};
    return s;
  },

  clearJanken(s, key) {
    const next = {...s.janken};
    delete next[key];
    s.janken = next;
    return s;
  },

  startFinal(s) {
    if (s.phase !== 'prelim') throw new Error('予選中ではありません');
    const v = derive(s);
    if (!v.prelim.ready) throw new Error(v.prelim.allDone ? 'じゃんけんで決める順位が残っています' : 'まだ終わっていない予選の試合があります');
    s.final = {
      seeds: v.prelim.seeds.map(({id, label}) => ({id, label})),
      matches: Object.fromEntries(FINAL_IDS.map(id => [id, {rounds: [], judge: null}])),
    };
    s.phase = 'final';
    s.current = null;
    return s;
  },

  backToPrelim(s) {
    Object.assign(s, {phase: 'prelim', final: null, current: null});
    return s;
  },

  addRound(s, id, side) {
    return editFinal(s, id, (rec, m) => {
      if (!m.ready) throw new Error('対戦する2台がまだ決まっていません');
      if (m.done) throw new Error('この試合はもう決着しています');
      if (m.played >= 4) throw new Error('延長ラウンドまで終わっています。判定で勝者を決めてください');
      if (!['a', 'b', 'd'].includes(side)) throw new Error('結果の指定が正しくありません');
      rec.rounds.push(side);
    });
  },

  undoRound(s, id) {
    return editFinal(s, id, rec => {
      if (rec.judge) rec.judge = null;
      else rec.rounds.pop();
    });
  },

  judge(s, id, side) {
    return editFinal(s, id, (rec, m) => {
      if (!m.ready) throw new Error('対戦する2台がまだ決まっていません');
      if (m.done) throw new Error('この試合はもう決着しています');
      if (!['a', 'b'].includes(side)) throw new Error('勝者の指定が正しくありません');
      rec.judge = side;
    });
  },

  clearFinal(s, id) {
    return editFinal(s, id, rec => {
      rec.rounds = [];
      rec.judge = null;
    });
  },

  setDisplay(s, patch) {
    s.display = {...s.display, ...patch};
    return s;
  },
};

// 決勝トーナメントの記録を書き換える。勝者が変わったら、その後の試合の記録は消す
function editFinal(s, id, change) {
  if (s.phase !== 'final' || !s.final) throw new Error('決勝トーナメントが始まっていません');
  const before = deriveFinal(s).byId[id];
  if (!before) throw new Error('試合が見つかりません');
  s.final.matches[id] = {rounds: [...(s.final.matches[id]?.rounds || [])], judge: s.final.matches[id]?.judge || null};
  change(s.final.matches[id], before);
  const after = deriveFinal(s).byId[id];
  const winnerId = m => (m.winner ? m[m.winner].id : null);
  if (winnerId(before) !== winnerId(after)) {
    for (const x of DOWNSTREAM[id]) s.final.matches[x] = {rounds: [], judge: null};
  }
  if (after.done && s.current === id) s.current = null;
  return s;
}
