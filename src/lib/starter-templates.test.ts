import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { starters, starterLayout } from './starter-templates';

it('ships only the ten gallery backgrounds', () => {
  expect(starters).toHaveLength(10);
  expect(readdirSync('public/starter-templates').filter(f => f.endsWith('.svg')).sort())
    .toEqual(starters.map(t => t.id + '.svg').sort());
});

it.each(starters)('$name separates editable text and QR from the artwork and sample data', t => {
  const svg = readFileSync(`public/starter-templates/${t.id}.svg`, 'utf8');
  expect(svg).toContain('viewBox="0 0 2000 1414"');
  expect(svg).not.toMatch(/<text|<script|href="(?!#)/i);
  const { boxes, qrZones } = starterLayout(t, 'Annual Showcase');
  expect(boxes.map(b => b.staticText ?? b.field)).toEqual([t.title, 'PRESENTED TO', 'Name', 'Annual Showcase']);
  expect(qrZones).toHaveLength(1);
  const layers = [...boxes, ...qrZones.map(q => ({ ...q, w: q.size, h: q.size }))];
  let bottom = 0;
  for (const layer of layers) {
    expect(layer.x >= 0 && layer.x + layer.w <= 2000).toBe(true);
    expect(layer.y).toBeGreaterThanOrEqual(bottom);
    bottom = layer.y + layer.h;
  }
  expect(bottom).toBeLessThanOrEqual(1414);
});
