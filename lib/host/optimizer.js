import { Worker } from 'node:worker_threads';

function studyDay(ms) {
  const date = new Date(ms);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() - Number(date.getHours() < 4)) / 86400000;
}

export function trainingData(states) {
  const histories = [];
  let count = 0, followup = false;
  for (const state of Object.values(states)) {
    const raw = state?.reviews;
    if (!Array.isArray(raw) || raw.length < 2) continue;
    const history = [];
    let targets = 0;
    for (const pair of raw.slice(0, 256)) {
      if (!Array.isArray(pair) || ![1, 2, 3, 4].includes(pair[0]) || !Number.isSafeInteger(pair[1])
          || pair[1] < (history.at(-1)?.[2] ?? 0)) { targets = 0; break; }
      const [rating, at] = pair;
      const day = studyDay(at);
      if (day > history.at(-1)?.[1]) targets++;
      history.push([rating, day, at]);
    }
    if (targets) {
      histories.push(history);
      count += targets;
      if (targets > 1) followup = true;
    }
  }
  return count >= 64 && followup ? { histories, count } : null;
}

export class Optimizer {
  close() {
    if (this.worker) {
      this.worker.terminate().catch(() => {});
      this.worker = null;
    }
  }

  check(p, now, onResult, onError) {
    if (p.memory_mode !== 'fsrs') { this.close(); return; }
    const last = p.fsrs_auto;
    if (this.worker || now < (this.retryAt ?? 0) || (last && now - last.at < 86400)) return;
    const data = trainingData(p.states);
    if (!data || data.count <= (last?.samples ?? 0)) return;
    const fail = () => {
      this.retryAt = now + 3600;
      this.close();
      onError();
    };
    try {
      const worker = new Worker(new URL('./fit-worker.js', import.meta.url), {
        workerData: { histories: data.histories, weights: last?.weights }, execArgv: [],
      });
      this.worker = worker;
      worker.once('error', () => { if (this.worker === worker) fail(); });
      worker.once('exit', () => { if (this.worker === worker) fail(); });
      worker.once('message', result => {
        if (this.worker !== worker) return;
        this.close();
        onResult({ at: now, samples: data.count, weights: result.weights ?? last?.weights ?? null });
      });
    } catch { fail(); }
  }
}
