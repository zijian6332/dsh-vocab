import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { Engine } from '../lib/host/engine.js';
import { Optimizer, trainingData } from '../lib/host/optimizer.js';
import { applyRating, LEVELS } from '../lib/core/scheduler.js';
import { StudyQueue } from '../lib/core/study_queue.js';

const epoch = 1780000000;
const id = 'cet6-dg';
async function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vocab-test-'));
  const config = {env: {DSH_VOCAB_DATA_DIR: dir}, now: () => epoch};
  let engine;
  t.after(async () => { await engine?.close(); rmSync(dir, {recursive: true, force: true}); });
  async function restart() {
    await engine?.close();
    engine = new Engine(config);
    return engine.ready();
  }
  async function act(type, payload = {}) {
    const result = await engine.applyAction({type, payload, rev: engine.doc.revision});
    assert.equal(result.ok, true, type + ' ' + result.message);
    return result.view;
  }
  return {engine: await restart(), restart, act};
}

test('FSRS initial steps and timed retry even at the end of a book', () => {
  const q = new StudyQueue([{w:'only'}], {}, {});
  const state = q.answer(q.next(epoch), false, epoch);
  assert.equal(state.due, epoch + 60);
  assert.equal(q.next(epoch + 59), null);
  assert.equal(q.next(epoch + 60).kind, 'review');
  assert.equal(applyRating(null,'known',epoch).due,epoch + 600);
  assert.equal(applyRating(null,'fuzzy',epoch).reviews[0][0], 2);
  assert.equal(applyRating(null,'fuzzy',epoch).due,epoch+330);
  const step = applyRating(null,'known',epoch);
  assert.equal(applyRating(step,'fuzzy',epoch+600).due,epoch+1200);
  assert.equal(applyRating(step,'known',epoch+86399).card.elapsed_days,0);
  assert.throws(() => applyRating(state,'known',epoch - 1));
});

test('simple mode: no permanent graduation and no loss of FSRS state', () => {
  let st = applyRating(null, 'fuzzy', epoch, 'simple');
  assert.equal(st.due, epoch + 300);
  for (const delay of [...LEVELS, LEVELS.at(-1)]) {
    const now = st.due;
    st = applyRating(st, 'known', now, 'simple');
    assert.equal(st.due - now, delay);
  }
  st = applyRating(st, 'unknown', st.due, 'simple');
  assert.equal(st.simple_level, 6);
  assert.equal(st.due - st.card.last_review/1000, 60);
  assert.equal(applyRating(st, 'known', st.due).card.reps, st.seen+1);
});

test('mixed, new-first and review-first respect held questions and exclusions', () => {
  for (const [order,expected] of [['mixed','acbd'],['new_first','cdab'],['review_first','abcd']]) {
    const words = Array.from('abcde', w => ({w}));
    const overdue = {st:'learning',lv:1,due:1};
    const states = {a:overdue,b:overdue};
    const record = {};
    let seen = '';
    for (let i=0;i<4;i++) {
      const q = new StudyQueue(words,states,record,{order,excluded:new Set(['e'])});
      const item=q.next(epoch);
      assert.equal(q.next(epoch).w.w,item.w.w);
      seen += item.w.w;
      q.answer(item,true,epoch);
      assert.throws(() => q.answer(item,true,epoch));
    }
    assert.equal(seen,expected);
  }
});

test('old pending retries, scheduled and mastered words survive an upgrade', async t => {
  const {engine,restart} = await sandbox(t);
  const doc = structuredClone(engine.doc);
  const p = doc.progress;
  delete p.scheduling_version;
  Object.assign(p,{book:id,book_confirmed:true,retry_gap:4});
  p.study_records[id]={new_count:1,pending:{glimpse:5}};
  p.states.glimpse={st:'new', lv:0,seen:1,lapse:1};
  p.states.glance={st:'learning',lv:3,due:epoch+42};
  p.states.drift={st:'mastered',lv:10,due:null};
  engine._store.save(doc);
  const fresh=await restart();
  assert.equal(fresh.view().word.w,'glimpse');
  assert.equal(fresh.view().studyStatus,'重考');
  assert.equal(fresh.doc.progress.states.glance.due,epoch+42);
  assert.equal(fresh.doc.progress.states.drift.st,'mastered');
  assert.equal(fresh.doc.progress.states.glance.reviews,undefined);
});

test('shuffled catalog matches study, grade correction and undo replace history', async t => {
  const {engine,act,restart} = await sandbox(t);
  await act('book',{id,order:'shuffle'});
  const cat=await act('catalog');
  await act('back');
  const first=await act('start');
  assert.equal(first.word.w,cat.rows[0].key);
  const key=first.word.w;
  const back=await act('answer',{action:'fuzzy'});
  assert.match(back.studyStatus,/分钟后/);
  assert.equal(back.canCorrect,true);
  assert.equal(engine.doc.progress.states[key].reviews[0][0],2);
  await act('correct');
  assert.deepEqual(engine.doc.progress.states[key].reviews,[[1,epoch*1000]]);
  assert.equal((await act('undo')).word.w,key);
  assert.equal(engine.doc.progress.states[key],undefined);
  await act('answer',{action:'remember'});
  const next=await act('next');
  assert.equal(next.word.w,cat.rows[1].key);
  assert.equal((await restart()).view().word.w,next.word.w);
});

test('preference changes preserve due and choice mistakes count once', async t => {
  const {engine,act} = await sandbox(t);
  await act('book',{id,order:'seq'});
  const first=await act('start');
  await act('answer',{action:'remember'});
  await act('next');
  await act('settings');
  await act('memoryMode',{key:'simple'});
  await act('studyOrder',{key:'review_first'});
  await act('studyMode',{key:'choice'});
  const choice=await act('back');
  assert.equal(choice.screen,'choice');
  assert.equal(engine.doc.progress.states[first.word.w].due,epoch+600);
  const back=await act('dontknow');
  assert.match(back.studyStatus,/1 分钟后/);
  assert.equal(engine.doc.progress.states[choice.word.w].seen,1);
  assert.equal(engine.doc.progress.states[choice.word.w].mode,'simple');
});

test('mouse ratings and undo stay available without keyboard handlers or focus calls', () => {
  let ui;
  const buttons = [];
  const actions = [];
  const react = {
    createElement(type, props, ...children) {
      if (type === 'button') buttons.push(props);
      return { type, props, children };
    },
  };
  const window = { __ModuleLoader__: { load(spec) { ui = spec.factory(() => react).__testing; } } };
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {window});
  assert.doesNotMatch(source, /onKey(Down|Press|Up)|addEventListener\(['"]key|\.focus\(|va-key/i);
  const view = {screen: 'front', canUndo: true};
  const api = {send: (type, payload) => actions.push([type, payload.action])};
  ui.renderScreen(view, api);
  ui.renderHeader(view, api);
  for (const button of buttons) {
    assert.equal(button.tabIndex, -1);
    if (button.key?.startsWith('front-') || button.key === 'undo') button.onClick();
  }
  assert.deepEqual(actions, [['answer','forget'], ['answer','fuzzy'], ['answer','remember'], ['undo',undefined]]);
  for (const tagName of ['BUTTON', 'DIV', 'INPUT']) {
    let prevented = false;
    ui.preserveHostFocus({button: 0, target: {tagName}, preventDefault() { prevented = true; }});
    assert.equal(prevented, tagName !== 'INPUT');
  }
});

test('4am local day boundary and training eligibility', () => {
  const a = new Date(2026,4,1,3,59).getTime(), b=a+60000;
  const raw=Array.from({length:63},()=>({reviews:[[3,a],[1,b]]}));
  assert.equal(trainingData(raw),null);
  raw[0].reviews.push([3,b+86400000]);
  const data=trainingData(raw);
  assert.equal(data.count,64);
  const opt=new Optimizer();
  opt.check({states:raw,memory_mode:'simple'},epoch);
  opt.check({states:raw,memory_mode:'fsrs',fsrs_auto:{samples:0,at:epoch-86399}},epoch);
  assert.equal(opt.worker,undefined);
  raw[0].reviews[0][1]=b;
  assert.equal(trainingData(raw),null);
});

test('real 21-parameter background fit on synthetic histories', {timeout:60000}, async t => {
  const histories=Array.from({length:160},(_,i)=>[[3,0,0],[i%3?3:1,1,86400000],[i%5?3:1,4,345600000]]);
  const worker=new Worker(new URL('../lib/host/fit-worker.js',import.meta.url),{workerData:{histories}});
  t.after(()=>worker.terminate());
  const [fit]=await once(worker,'message');
  assert.equal(fit.weights.length,21);
  assert.ok(fit.after<fit.baseline);
  assert.ok(applyRating(null,'known',epoch,'fsrs',fit.weights).card.stability>0);
});

test('background updates persist without invalidating a visible question or revision', async t => {
  const {engine, restart, act} = await sandbox(t);
  const doc = structuredClone(engine.doc);
  for(let i=0; i<160; i++) {
    doc.progress.states['example-'+i] = {st:'learning',lv:1,due:epoch,
      reviews:[[3,0],[i%3?3:1,86400000],[i%5?3:1,345600000]]};
  }
  engine._store.save(doc);
  const fresh = await restart();
  const before = fresh.state();
  await once(fresh._optimizer.worker,'message');
  await fresh.idle();
  assert.equal(fresh.doc.progress.fsrs_auto.weights.length,21);
  assert.deepEqual(fresh.state(),before);
  const saved = await restart();
  assert.equal(saved.doc.progress.fsrs_auto.samples,320);
  assert.ok(!saved._optimizer.worker);
  await act('book',{id,order:'seq'});
  await act('start');
  assert.match((await act('answer',{action:'remember'})).studyStatus,/10 分钟后/);
});

test('assessment can pause and resume without recording a flashcard', async t => {
  const {engine, act} = await sandbox(t);
  await act('book',{id});
  await act('start');
  await act('settings');
  await act('quizStart',{fresh:true});
  await engine.idle();
  assert.equal(engine.view().screen,'quiz');
  await act('quizDontknow');
  await act('next');
  await act('quizPause');
  assert.ok(engine.doc.progress.quiz_session);
  assert.equal((await act('quizStart',{fresh:false})).screen,'quiz');
  assert.deepEqual(engine.doc.progress.states,{});
});
