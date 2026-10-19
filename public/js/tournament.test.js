// 大会ロジックのテスト（test.html から実行）
import * as T from './tournament.js';

function assert(cond, msg = '条件を満たしていません') {
  if (!cond) throw new Error(msg);
}

function eq(actual, expected, msg = '') {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} 期待: ${e} / 実際: ${a}`);
}

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWith(random, list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function start(n) {
  const s = T.act.setRobots(T.emptyState(), Array.from({length: n}, (_, i) => `ロボ${i + 1}`));
  return T.act.startPrelim(s);
}

function match(s, x, y) {
  return s.prelim.find(m => (m.a === x && m.b === y) || (m.a === y && m.b === x));
}

function win(s, winner, loser) {
  const m = match(s, winner, loser);
  T.act.recordPrelim(s, m.id, m.a === winner ? 'a' : 'b');
}

function draw(s, x, y) {
  T.act.recordPrelim(s, match(s, x, y).id, 'd');
}

// 予選の残りの試合を、赤の勝ちで全部埋める
function fillRest(s) {
  for (const m of s.prelim) if (!m.result) T.act.recordPrelim(s, m.id, 'a');
}

// 1つの大会を最後までランダムに進める
function simulate(n, seed) {
  const random = mulberry32(seed);
  const s = start(n);
  for (const m of s.prelim) T.act.recordPrelim(s, m.id, random() < 0.15 ? 'd' : random() < 0.5 ? 'a' : 'b');
  for (let guard = 0; guard < 10; guard++) {
    const pending = T.derive(s).prelim.pending;
    if (!pending.length) break;
    // 運営画面と同じく、進出に必要な台数（need）だけじゃんけんで決める
    for (const p of pending) T.act.setJanken(s, p.key, shuffleWith(random, p.ids).slice(0, p.need));
  }
  const before = T.derive(s);
  assert(before.prelim.ready, `${n}台: じゃんけんを決めても予選が終わらない`);
  T.act.startFinal(s);
  for (let guard = 0; guard < 60; guard++) {
    const m = T.derive(s).current;
    if (!m) break;
    const x = random();
    if (m.needJudge) T.act.judge(s, m.id, x < 0.5 ? 'a' : 'b');
    else T.act.addRound(s, m.id, x < 0.2 ? 'd' : x < 0.6 ? 'a' : 'b');
  }
  return {s, v: T.derive(s), seeds: before.prelim.seeds, plan: before.plan};
}

export function run() {
  const lines = [];
  let failed = 0;
  let total = 0;
  const test = (name, fn) => {
    total += 1;
    try {
      fn();
      lines.push(`OK  ${name}`);
    } catch (e) {
      failed += 1;
      lines.push(`NG  ${name}\n    ${e.message}`);
    }
  };

  test('ブロック分けが説明どおり（11〜25台）', () => {
    // [ブロック数, 4台ブロックの数, そのまま進む台数, 比べて決める枠, 予選の試合数]
    const expected = {
      11: [3, 2, 2, 2, 15], 12: [4, 0, 2, 0, 12], 13: [4, 1, 2, 0, 15], 14: [4, 2, 2, 0, 18], 15: [4, 3, 2, 0, 21],
      16: [4, 4, 2, 0, 24], 17: [5, 2, 1, 3, 21], 18: [6, 0, 1, 2, 18], 19: [6, 1, 1, 2, 21], 20: [6, 2, 1, 2, 24],
      21: [7, 0, 1, 1, 21], 22: [7, 1, 1, 1, 24], 23: [7, 2, 1, 1, 27], 24: [8, 0, 1, 0, 24], 25: [8, 1, 1, 0, 27],
    };
    for (const [n, e] of Object.entries(expected)) {
      const p = T.blockPlan(Number(n));
      eq([p.g, p.fours, p.auto, p.wild, p.matches], e, `${n}台:`);
    }
  });

  test('9〜32台のどれでも、決勝トーナメントにちょうど8台が進む', () => {
    for (let n = T.MIN_ROBOTS; n <= T.MAX_ROBOTS; n++) {
      const p = T.blockPlan(n);
      assert(p, `${n}台の分け方がない`);
      eq(p.sizes.reduce((a, b) => a + b, 0), n, `${n}台: 合計`);
      assert(p.sizes.every(k => k === 3 || k === 4), `${n}台: ブロックは3台か4台`);
      eq(p.auto * p.g + p.wild, 8, `${n}台: 進出台数`);
      assert(p.wild >= 0 && p.wild <= p.g, `${n}台: 比べる枠の数`);
    }
    eq(T.blockPlan(8), null, '8台');
    eq(T.blockPlan(33), null, '33台');
  });

  test('予選の組み合わせ：総当たり・1巡に1試合・連戦なし', () => {
    for (let n = T.MIN_ROBOTS; n <= T.MAX_ROBOTS; n++) {
      const s = start(n);
      const plan = T.blockPlan(n);
      eq(s.prelim.length, plan.matches, `${n}台: 試合数`);
      for (const b of s.blocks) {
        for (const x of b.robots) {
          eq(s.prelim.filter(m => m.a === x || m.b === x).length, b.robots.length - 1, `${n}台 ${x}: 試合数`);
          for (const y of b.robots) if (x < y) eq(s.prelim.filter(m => (m.a === x && m.b === y) || (m.a === y && m.b === x)).length, 1, `${n}台 ${x}-${y}`);
        }
      }
      for (const t of [1, 2, 3]) {
        const ids = s.prelim.filter(m => m.turn === t).flatMap(m => [m.a, m.b]);
        eq(new Set(ids).size, ids.length, `${n}台 ${t}巡目に2試合するロボットがいる`);
      }
      for (let i = 1; i < s.prelim.length; i++) {
        const p = s.prelim[i - 1];
        const m = s.prelim[i];
        assert(![m.a, m.b].some(x => x === p.a || x === p.b), `${n}台: 第${i}試合と第${i + 1}試合が連戦`);
      }
    }
  });

  test('同じチームを続けて書くと別のブロックに分かれる', () => {
    const s = start(16);
    const blockOf = id => s.blocks.find(b => b.robots.includes(id)).name;
    for (let i = 1; i < 16; i++) assert(blockOf(`r${i}`) !== blockOf(`r${i + 1}`), `r${i} と r${i + 1} が同じブロック`);
  });

  test('直接対決で同点を分ける', () => {
    const s = start(16);
    const A = s.blocks[0].robots; // 4台ブロック
    const [r1, r2, r3, r4] = A;
    win(s, r1, r2); win(s, r3, r4); win(s, r1, r3); win(s, r2, r4); win(s, r4, r1); win(s, r2, r3);
    // r1・r2 が2勝1敗（r1 が r2 に勝ち）、r3・r4 が1勝2敗（r3 が r4 に勝ち）
    const block = T.derive(s).prelim.blocks[0];
    eq(block.rows.map(r => r.id), [r1, r2, r3, r4], '順番');
    eq(block.rows.map(r => r.rank), [1, 2, 3, 4], '順位');
    eq(block.pending.length, 0, 'じゃんけん');
  });

  test('三すくみ：ブロックが終わるまでは待ち、終わったらじゃんけん待ち', () => {
    const s = start(12); // 3台×4ブロック、各ブロック上位2台
    const [x, y, z] = s.blocks[0].robots;
    win(s, x, y); win(s, z, x);
    let v = T.derive(s);
    eq(v.prelim.blocks[0].pending.length, 0, 'ブロックの途中');
    win(s, y, z);
    v = T.derive(s);
    const block = v.prelim.blocks[0];
    eq(block.rows.map(r => r.rank), [1, 1, 1], '同順位');
    eq(block.pending.length, 1, 'じゃんけん待ち');
    assert(block.rows.every(r => r.jk && !r.q), 'じゃんけんの印');
    T.act.setJanken(s, block.pending[0].key, [z, x, y]);
    const after = T.derive(s).prelim.blocks[0];
    eq(after.rows.map(r => r.id), [z, x, y], 'じゃんけんの順');
    eq(after.rows.map(r => r.rank), [1, 2, 3], '順位');
    eq(after.rows.map(r => r.q), [true, true, false], '進出');
    eq(after.pending.length, 0, 'じゃんけん済み');
  });

  test('じゃんけんは進出に必要なところまで決めればよい', () => {
    const s = start(24); // 3台×8ブロック、各ブロック1位だけが進む
    const [x, y, z] = s.blocks[0].robots;
    win(s, x, y); win(s, z, x); win(s, y, z);
    let block = T.derive(s).prelim.blocks[0];
    eq(block.pending.length, 1, 'じゃんけん待ち');
    eq(block.pending[0].need, 1, '1位だけ決めればよい');
    T.act.setJanken(s, block.pending[0].key, [y]);
    block = T.derive(s).prelim.blocks[0];
    eq(block.pending.length, 0, 'じゃんけん済み');
    eq(block.rows[0].id, y, '1位');
    eq(block.rows.map(r => r.rank), [1, 2, 2], '残りは同順位のまま');
    eq(block.rows.map(r => r.q), [true, false, false], '進出');
  });

  test('同点でも両方進出するときは、じゃんけん不要', () => {
    const s = start(12);
    const [x, y, z] = s.blocks[0].robots;
    draw(s, x, y); win(s, x, z); win(s, y, z);
    const block = T.derive(s).prelim.blocks[0];
    eq(block.rows.map(r => r.rank), [1, 1, 3], '順位');
    eq(block.pending.length, 0, 'じゃんけん');
    eq(block.rows.map(r => r.q), [true, true, false], '進出');
  });

  test('引き分けで1位が並ぶとじゃんけん（各ブロック1位だけが進むとき）', () => {
    const s = start(18); // 3台×6ブロック、各ブロック1位＋2位の上位2台
    const [x, y, z] = s.blocks[0].robots;
    draw(s, x, y); win(s, x, z); win(s, y, z);
    const v = T.derive(s);
    eq(v.prelim.blocks[0].pending.length, 1, 'じゃんけん待ち');
    eq(v.prelim.blocks[0].pending[0].ids.slice().sort(), [x, y].sort(), '対象');
  });

  test('2位どうしの比較は1試合あたりの勝点で並ぶ', () => {
    const s = start(20); // A・B が4台ブロック、C〜F が3台ブロック
    fillRest(s);
    for (let guard = 0; guard < 5; guard++) {
      const pending = T.derive(s).prelim.pending;
      if (!pending.length) break;
      for (const p of pending) T.act.setJanken(s, p.key, p.ids);
    }
    const v = T.derive(s);
    const wild = v.prelim.wild;
    eq(wild.rows.length, 6, '候補の数');
    eq(wild.take, 2, '進出枠');
    for (let i = 1; i < wild.rows.length; i++) {
      const a = wild.rows[i - 1];
      const b = wild.rows[i];
      assert(a.pts / a.played >= b.pts / b.played, '平均勝点の順');
    }
    for (const r of wild.rows) {
      const block = v.prelim.blocks.find(b => b.name === r.block);
      eq(block.rows[1].id, r.id, `${r.block}ブロック2位`);
    }
  });

  test('比較枠：1試合平均の勝点が同じなら、勝ち数が違ってもじゃんけん', () => {
    const s = start(20); // A・B が4台ブロック、C〜F が3台ブロック。各ブロック1位＋2位のうち上位2台
    const [a1, a2, a3, a4] = s.blocks[0].robots;
    win(s, a1, a2); win(s, a1, a3); win(s, a1, a4); win(s, a2, a3); win(s, a3, a4); win(s, a4, a2); // a2〜a4 は1勝2敗で三すくみ
    const [b1, b2, b3, b4] = s.blocks[1].robots;
    draw(s, b1, b2); draw(s, b2, b3); draw(s, b2, b4); win(s, b1, b3); win(s, b1, b4); draw(s, b3, b4); // b2 は3引き分け
    const [c1, c2, c3] = s.blocks[2].robots;
    win(s, c1, c2); win(s, c1, c3); win(s, c2, c3); // c2 は1勝1敗（1試合平均1.5点）
    for (const b of s.blocks.slice(3)) {
      const [x, y, z] = b.robots;
      win(s, x, y); win(s, x, z); draw(s, y, z); // 2位は1試合平均0.5点
    }
    for (const p of T.derive(s).prelim.pending) T.act.setJanken(s, p.key, p.ids); // ブロックの中のじゃんけん
    const v = T.derive(s);
    eq(v.prelim.wild.rows.slice(0, 3).map(r => r.id), [c2, a2, b2], '比較の並び');
    eq(v.prelim.wild.rows.slice(0, 3).map(r => r.rank), [1, 2, 2], '1勝2敗と3引き分けは同じ1.00点');
    eq(v.prelim.pending.length, 1, 'じゃんけん待ち');
    eq(v.prelim.pending[0].ids.slice().sort(), [a2, b2].sort(), 'じゃんけんの対象');
    T.act.setJanken(s, v.prelim.pending[0].key, [b2]);
    const after = T.derive(s);
    assert(after.prelim.ready, '予選終了');
    const ids = after.prelim.seeds.map(x => x.id);
    assert(ids.includes(b2) && !ids.includes(a2), 'じゃんけんの勝者が進出');
  });

  test('比較枠：ブロックの中のじゃんけんがまだのときは、どの台が比べられるか未定と分かる', () => {
    const s = start(18); // 3台×6ブロック、各ブロック1位＋2位のうち上位2台
    const [x, y, z] = s.blocks[0].robots;
    win(s, x, y); win(s, y, z); win(s, z, x); // 三すくみ（1〜3位が同じ成績）
    fillRest(s);
    let w = T.derive(s).prelim.wild.rows.find(r => r.block === 'A');
    assert(w.undecided, 'じゃんけん待ち');
    const p = T.derive(s).prelim.pending.find(q => q.block === 'A');
    eq(p.need, 2, '1位と2位を決める');
    T.act.setJanken(s, p.key, [z, y]);
    w = T.derive(s).prelim.wild.rows.find(r => r.block === 'A');
    assert(!w.undecided, 'じゃんけん済み');
    eq(w.id, y, 'じゃんけん2番目の台が比較に回る');
  });

  test('1位が2台並んだまま2台とも進むときは、トーナメント表のラベルも2台とも1位', () => {
    const s = start(12); // 3台×4ブロック、各ブロック上位2台
    const [x, y, z] = s.blocks[0].robots;
    draw(s, x, y); win(s, x, z); win(s, y, z);
    fillRest(s);
    const v = T.derive(s);
    eq(v.prelim.blocks[0].rows.map(r => r.rank), [1, 1, 3], '順位表');
    eq(v.prelim.seeds.filter(e => e.id === x || e.id === y).map(e => e.label), ['A1', 'A1'], 'トーナメント表');
  });

  test('いまの試合を選ぶと、記録後は順番どおりに戻る', () => {
    const s = start(16);
    T.act.setCurrent(s, 'p3');
    let v = T.derive(s);
    eq(v.current.id, 'p3', 'いまの試合');
    eq(v.next.id, 'p1', '次の試合');
    T.act.recordPrelim(s, 'p3', 'a');
    v = T.derive(s);
    eq(v.current.id, 'p1', '記録後');
    eq(v.next.id, 'p2', '記録後の次');
  });

  test('決勝トーナメント：勝ち上がりと、結果を取り消したときの連動', () => {
    const s = start(16);
    fillRest(s);
    for (const p of T.derive(s).prelim.pending) T.act.setJanken(s, p.key, p.ids);
    T.act.startFinal(s);
    T.act.addRound(s, 'qf1', 'a');
    T.act.addRound(s, 'qf1', 'a');
    T.act.addRound(s, 'qf2', 'b');
    T.act.addRound(s, 'qf2', 'b');
    let v = T.derive(s);
    const sf1 = v.final.byId.sf1;
    eq(sf1.aId, s.final.seeds[0].id, '準決勝1の赤');
    eq(sf1.bId, s.final.seeds[3].id, '準決勝1の青');
    T.act.addRound(s, 'sf1', 'a');
    T.act.clearFinal(s, 'qf1');
    v = T.derive(s);
    assert(!v.final.byId.sf1.ready, '準々決勝を取り消したら準決勝は未定');
    eq(s.final.matches.sf1.rounds, [], '準決勝の記録も消える');
  });

  test('決勝トーナメントの勝敗（2ラウンド先取・延長・判定）', () => {
    eq(T.finalOutcome({rounds: ['a', 'a']}).winner, 'a', '2-0');
    eq(T.finalOutcome({rounds: ['a', 'b', 'b']}).winner, 'b', '1-2');
    eq(T.finalOutcome({rounds: ['a', 'd', 'b']}).winner, null, '1-1 引き分け1');
    eq(T.finalOutcome({rounds: ['d', 'd', 'a', 'd']}).winner, null, '延長でも決まらない');
    eq(T.finalOutcome({rounds: ['a', 'd', 'b', 'd'], judge: 'b'}), {wa: 1, wb: 1, winner: 'b', by: 'judge', played: 4}, '判定');
    const s = start(12);
    fillRest(s);
    for (const p of T.derive(s).prelim.pending) T.act.setJanken(s, p.key, p.ids);
    T.act.startFinal(s);
    for (const side of ['a', 'd', 'b']) T.act.addRound(s, 'qf1', side);
    eq(T.derive(s).current.sub, '3本勝負 ・ 延長ラウンド', '延長の表示');
    T.act.addRound(s, 'qf1', 'd');
    assert(T.derive(s).current.needJudge, '判定待ち');
    let threw = false;
    try { T.act.addRound(s, 'qf1', 'a'); } catch { threw = true; }
    assert(threw, '延長のあとはラウンドを増やせない');
    T.act.judge(s, 'qf1', 'b');
    eq(T.derive(s).final.byId.qf1.winner, 'b', '判定の勝者');
  });

  test('決勝トーナメント中は予選の結果を変えられない', () => {
    const s = start(12);
    fillRest(s);
    for (const p of T.derive(s).prelim.pending) T.act.setJanken(s, p.key, p.ids);
    T.act.startFinal(s);
    let threw = false;
    try { T.act.recordPrelim(s, 'p1', 'b'); } catch { threw = true; }
    assert(threw);
  });

  test('9〜32台で大会を最後まで進められる（ランダムに各5回）', () => {
    for (let n = T.MIN_ROBOTS; n <= T.MAX_ROBOTS; n++) {
      for (let seed = 1; seed <= 5; seed++) {
        const {v, seeds, plan} = simulate(n, n * 100 + seed);
        const ids = seeds.map(x => x.id);
        eq(new Set(ids).size, 8, `${n}台: 決勝トーナメントの8台が重複`);
        for (let i = 0; i < 4; i++) {
          if (plan.g === 4 || plan.g === 8) assert(seeds[2 * i].block !== seeds[2 * i + 1].block, `${n}台: 準々決勝${i + 1}が同じブロック`);
        }
        assert(v.champion && v.runnerUp && v.thirdPlace, `${n}台: 1〜3位が決まらない`);
        eq(new Set([v.champion.id, v.runnerUp.id, v.thirdPlace.id]).size, 3, `${n}台: 1〜3位が重複`);
        assert(ids.includes(v.champion.id), `${n}台: 優勝が決勝トーナメントの8台にいない`);
        eq(v.progress.done, v.progress.total, `${n}台: 試合数`);
        eq(v.current, null, `${n}台: 終わったあとに試合が残っている`);
      }
    }
  });

  test('準々決勝の同じブロックどうしは、できるだけ避ける', () => {
    let clashes = 0;
    for (let n = T.MIN_ROBOTS; n <= T.MAX_ROBOTS; n++) {
      for (let seed = 1; seed <= 5; seed++) {
        const {seeds} = simulate(n, n * 31 + seed);
        for (let i = 0; i < 4; i++) if (seeds[2 * i].block === seeds[2 * i + 1].block) clashes += 1;
      }
    }
    eq(clashes, 0, '同じブロックの対戦');
  });

  test('名前と台数のチェック', () => {
    eq(T.nameProblems(['A', 'B', 'A']).length, 1, '重複');
    eq(T.nameProblems(['あ'.repeat(21)]).length, 1, '長すぎる名前');
    eq(T.nameProblems(['ガンテツ', 'まめでっぽう']).length, 0, '正常');
    assert(T.countProblem(8), '8台');
    eq(T.countProblem(9), '', '9台');
    assert(T.countProblem(33), '33台');
    eq(T.parseNames(' A \n\n B\r\nC '), ['A', 'B', 'C'], '空行と空白');
  });

  test('特殊文字：文字の向きを変える記号は取り除き、壊れた文字は「�」に置き換える', () => {
    // 登録（1行に1台）。向きの記号だけの行は空行として無視する
    eq(T.parseNames('‮ボロ太郎\nロボ\uD83E\n⁦⁩\n‏ガンテツ‎\n🤖OK'), ['ボロ太郎', 'ロボ�', 'ガンテツ', '🤖OK'], '登録');
    // 絵文字（ペアになっているサロゲート）はそのまま
    eq(T.cleanText('👨‍👩‍👧 🇯🇵 𠮷'), '👨‍👩‍👧 🇯🇵 𠮷', '絵文字');
    // 名前の修正
    const s = start(12);
    T.act.renameRobots(s, {r1: '‮まめ\uDD16', r2: '‮'});
    eq([s.robots[0].name, s.robots[1].name], ['まめ�', 'ロボ2'], '名前の修正（記号だけの名前は変えない）');
    // 大会名
    T.act.setTitle(s, '第3回‮', '‮中大杯\uD800');
    eq([s.edition, s.title], ['第3回', '中大杯�'], '大会名');
    // ファイルから読み込んだデータ・前から保存されていたデータも、表示する前に直す
    const v = T.derive({...s, robots: s.robots.map((r, i) => (i === 1 ? {...r, name: '‮しろ\uD800'} : r)), edition: '⁧第3回', title: 'X‮'});
    eq([v.nameOf('r2'), v.edition, v.title], ['しろ�', '第3回', 'X'], '読み込んだデータ');
    // 向きの記号を取ると同じ名前になるときは、同じ名前として止める
    eq(T.nameProblems(T.parseNames('ボロ\n‮ボロ')).length, 1, '同じ名前');
  });

  test('大会名と「第○回」の長さの上限', () => {
    const s = T.emptyState();
    T.act.setTitle(s, 'い'.repeat(T.MAX_EDITION), 'あ'.repeat(T.MAX_TITLE));
    eq([[...s.edition].length, [...s.title].length], [T.MAX_EDITION, T.MAX_TITLE], '上限ちょうどは保存できる');
    const fails = (edition, title) => {
      try {
        T.act.setTitle(T.emptyState(), edition, title);
        return false;
      } catch {
        return true;
      }
    };
    assert(fails('第3回', 'あ'.repeat(T.MAX_TITLE + 1)), '長すぎる大会名は止める');
    assert(fails('い'.repeat(T.MAX_EDITION + 1), '中大杯'), '長すぎる「第○回」は止める');
    assert(!fails('第3回', '‮'.repeat(40) + '中大杯'), '取り除く記号は数えない');
  });

  test('壊れた・古いデータでも読める', () => {
    eq(T.normalize(null).phase, 'setup', 'null');
    eq(T.normalize({phase: 'final'}).phase, 'setup', 'ブロックなし');
    const s = start(12);
    s.final = null;
    s.phase = 'final';
    eq(T.normalize(s).phase, 'prelim', '決勝データなし');
    const v = T.derive({robots: [{id: 'r1', name: 'X'}]});
    eq(v.phase, 'setup');
  });

  test('形のおかしいデータ（手で書き換えたファイルなど）を読み込んでも止まらない', () => {
    const s = start(12);
    fillRest(s);
    const fin = T.act.startFinal(structuredClone(s));
    const broken = [
      {...s, robots: [null, 'X', ...s.robots]},
      {...s, blocks: [null, {name: 'Z'}, ...s.blocks]},
      {...s, prelim: [null, 5, ...s.prelim]},
      {...s, blocks: [...s.blocks, ...s.blocks]},
      {...s, janken: {'block:A|r1,r5': 'r1', x: [1, 2]}},
      {...fin, final: {seeds: fin.final.seeds}},
      {...fin, final: {...fin.final, matches: {qf1: {rounds: 'aa', judge: 'x'}, qf2: null}}},
      {...fin, final: {...fin.final, seeds: [null, ...fin.final.seeds.slice(1)]}},
      {...s, title: 123, edition: null, display: null, current: 5},
      'こわれたデータ',
    ];
    broken.forEach((b, i) => {
      let v;
      try {
        v = T.derive(structuredClone(b));
      } catch (e) {
        throw new Error(`${i}番目: ${e.message}`);
      }
      assert(['setup', 'prelim', 'final'].includes(v.phase), `${i}番目: phase`);
    });
    eq(T.normalize(broken[3]).phase, 'setup', 'ブロック分けが合わないデータは登録の段階に戻す');
    // 決勝の記録が欠けていても、続きを入力できる
    const f = T.normalize({...fin, final: {seeds: fin.final.seeds}});
    T.act.addRound(f, 'qf1', 'a');
    eq(f.final.matches.qf1.rounds, ['a'], '記録');
  });

  return {lines, failed, total};
}
