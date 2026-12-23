import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const preset = { width: 400, height: 400 };

function desktop(react = {}, timers = {}) {
  let ui;
  const attributes = new Set(['data-windows-titlebar']);
  const document = { documentElement: {
    hasAttribute: name => attributes.has(name),
    style: { getPropertyValue: () => '40px' },
  } };
  const window = {
    innerWidth: 1560, innerHeight: 1040,
    __ModuleLoader__: { load(spec) { ui = spec.factory(() => react).__testing; } },
  };
  vm.runInNewContext(client, { window, document, ...timers });
  return { ui, attributes, window };
}

test('a free card only docks within eight pixels of a usable edge', () => {
  const { ui } = desktop();
  const area = { width: 1560, height: 1040, top: 40 };
  for (const [x, y] of [[600, 400], [9, 400], [1151, 400], [500, 49], [500, 631]]) {
    assert.equal(ui.nearestDock({ x, y, w: 400, h: 400 }, area), null);
  }
});

test('release docks to the nearest edge and the strip stays within both panel sizes', () => {
  const { ui } = desktop();
  const area = { width: 1560, height: 1040, top: 40 };
  for (const [side, x, y] of [['left', 8, 400], ['right', 1152, 400], ['top', 500, 48], ['bottom', 500, 632]]) {
    const dock = ui.nearestDock({ x, y, w: 400, h: 400 }, area);
    assert.equal(dock.side, side);
    for (const size of [preset, { width: 356, height: 196 }]) {
      const { panel, strip } = ui.dockLayout(dock, size, area);
      assert.equal(Math.min(strip.w, strip.h), 10);
      assert.equal(Math.max(strip.w, strip.h), 64);
      assert.ok(panel.y >= area.top && panel.x >= 0);
      assert.ok(strip.x >= panel.x && strip.y >= panel.y);
      assert.ok(strip.x + strip.w <= panel.x + panel.w && strip.y + strip.h <= panel.y + panel.h);
      if (side === 'left') assert.equal(strip.x, 0);
      if (side === 'right') assert.equal(strip.x + strip.w, area.width);
      if (side === 'top') assert.equal(strip.y, area.top);
      if (side === 'bottom') assert.equal(strip.y + strip.h, area.height);
    }
  }
});

test('dragging and resizing respect the title bar only while visible', () => {
  const { ui, window, attributes } = desktop();
  const start = { x: 200, y: 200, w: 400, h: 400 };
  assert.equal(ui.movedGeometry(start, 0, -500).y, 48);
  window.innerWidth = 365;
  window.innerHeight = 360;
  const small = ui.fitGeometry(null, preset);
  assert.equal(small.w, 349);
  assert.equal(small.h, 304);
  attributes.add('data-fullscreen');
  assert.equal(ui.movedGeometry(start, 0, -500).y, 8);
  attributes.clear();
  assert.equal(ui.movedGeometry(start, 0, -500).y, 8);
});

test('only sustained mouse hover opens the entry, and leaving cancels it', () => {
  let pending;
  let opens = 0;
  const { ui } = desktop({
    useState: value => [value, () => {}],
    useRef: current => ({ current }),
    useEffect: () => {},
    createElement: (type, props) => props,
  }, {
    setTimeout(fn, ms) { pending = { fn, ms }; return 1; },
    clearTimeout() { pending = null; },
  });
  const entry = ui.ClosedEntry({ side: 'right', position: { x: 1550, y: 500, w: 10, h: 64 }, open: () => opens++ });
  entry.onPointerMove({ pointerType: 'touch', buttons: 0 });
  entry.onPointerMove({ pointerType: 'mouse', buttons: 1 });
  assert.equal(pending, undefined);
  entry.onPointerMove({ pointerType: 'mouse', buttons: 0 });
  assert.equal(pending.ms, 55);
  entry.onPointerLeave();
  assert.equal(pending, null);
  entry.onPointerMove({ pointerType: 'mouse', buttons: 0 });
  pending.fn();
  assert.equal(opens, 1);
  entry.onClick();
  assert.equal(opens, 2);
});
