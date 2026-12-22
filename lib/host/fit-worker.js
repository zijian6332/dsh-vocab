// Isolated Node worker: no word strings, definitions, file paths or network requests.
import { parentPort, workerData } from 'node:worker_threads';
import { default_w } from 'ts-fsrs';
import { FSRSBinding, FSRSBindingItem, FSRSBindingReview, computeParameters } from '@open-spaced-repetition/binding';

const { histories, weights } = workerData;
const rows = [];
for (const [id, history] of histories.entries()) {
  const reviews = [];
  let previous;
  for (const [rating, day, at] of history) {
    const delta = previous === undefined ? 0 : day - previous;
    previous = day;
    reviews.push(new FSRSBindingReview(rating, delta));
    if (delta > 0) rows.push({ id, at, item: new FSRSBindingItem([...reviews]) });
  }
}
rows.sort((a, b) => a.at - b.at);
const items = rows.map(row => row.item);
const cardIds = rows.map(row => row.id);
const candidate = await computeParameters(items, {
  modelVersion: 'FSRS-6', cardIds, enableShortTerm: true, numRelearningSteps: 1,
  trainingConfig: { numEpochs: 8, batchSize: 512, seed: 2023, learningRate: 0.04, maxSeqLen: 256, gamma: 1 },
});
if (candidate.length !== 21 || !candidate.every(Number.isFinite)) throw new Error('Invalid FSRS-6 result');
const loss = w => new FSRSBinding([...w]).evaluate(items, cardIds).logLoss;
const baseline = loss(default_w);
const current = weights ? loss(weights) : baseline;
const after = loss(candidate);
// Initialization-only fits can change just the initial stabilities. Never adopt those.
const trained = candidate.slice(4).some((v, i) => Math.abs(v - default_w[i + 4]) > 1e-5);
parentPort.postMessage({ trained, baseline, current, after,
  weights: trained && after < Math.min(baseline, current) ? candidate : null });
