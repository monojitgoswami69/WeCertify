import type { QrZone, TextBox } from '../types';
import catalog from '../../public/starter-templates/manifest.json';

export const starters = catalog;
export type Starter = typeof starters[number];

export function starterLayout(t: Starter, event: string) {
  const center = t.align === 'center';
  const x = center ? 300 : t.align === 'left' ? 140 : 830;
  const w = center ? 1400 : 1030;
  const top = center ? 350 : 270;
  const boxes: TextBox[] = [];
  function line(id: string, text: string, y: number, h: number, size: number, accent = false) {
    boxes.push({
      id: 'starter-' + id, x, w, y, h, fontSize: size,
      fontFamily: id === 'intro' ? 'monospace' : 'sans-serif',
      fontWeight: id === 'intro' ? 400 : 700,
      fontColor: accent ? t.accent : '#211e35',
      hAlign: center ? 'center' : 'left', vAlign: 'middle',
      ...(id === 'name' ? { kind: 'field', field: 'Name' } : { kind: 'static', field: '', staticText: text }),
    });
  }
  line('title', t.title, top, 160, 112, true);
  line('intro', 'PRESENTED TO', top + 187, 64, 38);
  line('name', '', top + 268, 200, 144);
  line('event', event, top + 500, 102, 62, true);
  const qrZones: QrZone[] = [{
    id: 'starter-qr', x: center ? 900 : x, y: top + 675, size: 200,
    style: { quietZone: true, bodyShape: 'square', patternColor: '#211e35', backgroundColor: '#ffffff' },
  }];
  return { boxes, qrZones };
}
