import { readFileSync, writeFileSync } from 'node:fs';

const output = new URL('../public/starter-templates/', import.meta.url);
const designs = [
  // Name, artwork, paper, accent, brick colors, alignment, title, preview event
  ['Prize Parade', 'rosette', '#faf8ff', '#5236bf', ['#7957ee','#b096ff','#ffbe31'], 'center', 'Certificate of Achievement', 'Creative Coding Festival'],
  ['Cloud Nine', 'rocket', '#f1faff', '#1756aa', ['#367bea','#78c8ff','#ffffff'], 'left', 'Certificate of Completion', 'Space Camp'],
  ['Golden Hour', 'star', '#fffaed', '#9d4412', ['#ffac21','#ffd659','#ff7050'], 'right', 'Award of Excellence', 'Design Challenge'],
  ['Fresh Start', 'sprout', '#f5fff5', '#106644', ['#19996b','#83d972','#ffc634'], 'center', 'Certificate of Participation', 'Community Garden Day'],
  ['High Score', 'cup', '#fff6f1', '#b33924', ['#fc6245','#ffad38','#6939d1'], 'left', 'Winner', 'Robotics Invitational'],
  ['Honor Roll', 'diploma', '#f7f7ff', '#4537b9', ['#5142cc','#8473fa','#b1bcff'], 'right', 'Certificate of Merit', 'Scholars Program'],
  ['Kind Hearts', 'heart', '#fff6fa', '#aa2458', ['#eb4774','#ff8baa','#ffbc5d'], 'center', 'Certificate of Appreciation', 'Volunteer Week'],
  ['Builder Club', 'blocks', '#fffcf5', '#274db5', ['#346ee7','#ff6451','#ffbf24'], 'left', 'Certificate of Achievement', 'Young Makers Workshop'],
  ['Peak Quest', 'flag', '#f0fcfc', '#09636e', ['#138a9a','#5acfc1','#ff8351'], 'right', 'Leadership Award', 'Outdoor Leadership Program'],
  ['Level Up', 'seal', '#f6fff9', '#10684f', ['#18ae80','#73daa9','#6652de'], 'center', 'Certificate of Completion', 'Digital Skills Academy'],
];

const sprites = {
  rocket: ['.....r.....','....rrr....','...rrrrr...','...wwwww...','...wbbbw...','...wbsbw...','...wbbbw...','..rwwwwwr..','.rrwwwwwrr.','rrrbbbbbrrr','rr..yyy..rr','r...yoy...r','.....o.....'],
  sprout: ['gggg.......','gllgg......','ggllgg..ggg','.ggggg.gllg','....gggllgg','.....gggg..','.....g.....','..ooooooo..', '..rrrrrrr..','...ooooo...','...ooooo...','....rrr....'],
  cup: ['..yyyyyyyyy..','yyyooyyyyyyyy','y.yoyyyyyyy.y','y.yoyyyyyyy.y','.yyoyyyyyyyy.','..yyyyyyyyy..','...yyyyyyy...','....oyyyo....','.....oyo.....','.....oyo.....','...ooooooo...','..ppppppppp..','..ppyyyyypp..','..ppppppppp..'],
  heart: ['..rrr...rrr..','.rhhhr.rrrrr.','rhwwhhrrrrrrr','rhwhhhrrrrrrr','rhhhhrrrrrrrr','rrrrrrrrrrrrr','.rrrrrrrrrrd.','..rrrrrrrrd..','...rrrrrrd...','....rrrrd....','.....rrd.....','......d......'],
  blocks: ['....yy.yy....','...yyyyyyy...','...yyyyyyy...','...yyyyyyy...','.rr.rr.bb.bb.','rrrrrrrbbbbbb','rrrrrrrbbbbbb','rrrrrrrbbbbbb','..pp.pp.gg.gg','pppppppgggggg','pppppppgggggg','pppppppgggggg'],
  flag: ['.....prrrrr..','.....prrrrrrr','.....prrrrrrr','.....p....rrr','.....p.......','.....p.......','....www......','...wwwww.....','..wwgwwww....','..ggggwwgg...','.gggggggggg..','gggggggggggg.'],
};
const colors = { r:'#fa5155', h:'#ff8797', d:'#c93763', b:'#3772eb', w:'#ffffff', s:'#85d9ff', g:'#13af82', l:'#86db62', y:'#ffcf33', o:'#f79326', p:'#644bdd' };
const repeat = (n, fn) => Array.from({length:n}, (_, i) => fn(i)).join('');

function brick(x, y, size, color) {
  return `<g transform="translate(${x} ${y}) scale(${size / 10})" fill="${color}"><path d="M0 0l3 -3h10v10l-3 3H0Z"/><path fill="#fff" opacity=".38" d="M0 0l3 -3h10l-3 3Z"/><path fill="#241440" opacity=".23" d="M10 0l3 -3v10l-3 3Z"/><path fill="#fff" opacity=".14" d="M0 0h10v.4H.4V10H0Z"/></g>`;
}

function icon(key, x, y, height) {
  const rows = sprites[key];
  if (!rows) {
    const svg = readFileSync(new URL('../public/art/voxel-' + key + '.svg', import.meta.url), 'utf8');
    const [, w, h] = svg.match(/viewBox="-1 -5 (\d+) (\d+)"/);
    return `<g transform="translate(${x - height * w / h / 2} ${y - height / 2}) scale(${height / h})">${svg.replace(/^<svg[^>]*>|<\/svg>\s*$/g, '')}</g>`;
  }
  const unit = height / rows.length;
  return rows.map((row, j) => [...row].map((c, i) => c === '.' ? '' :
    brick(x + (i - row.length / 2) * unit, y + (j - rows.length / 2) * unit, unit, colors[c])).join('')).join('');
}

const manifest = designs.map(([name, key, paper, accent, palette, align, title, sample]) => {
  const id = name.toLowerCase().replaceAll(' ', '-');
  const center = align === 'center';
  const x = center ? 1000 : align === 'left' ? 1580 : 403;
  const y = center ? 184 : 671;
  const [base, light, pop] = palette;
  let art = `<rect width="2000" height="1414" fill="${paper}"/>`;
  if (center) {
    const heights = {
      rosette: [6,4,4,3,1,2,0,1], sprout: [2,4,2,1,3,1,0,1],
      heart: [1,2,3,4,3,2,1], seal: [5,1,3,1,2,1],
    }[key];
    for (const side of [0, 1]) for (const end of [0, 1]) {
      art += heights.map((h, i) => repeat(h, j => brick(side ? 1948 - 48*i : 48*i-6,
        end ? 1370 - 48*j : 48*j, 48, palette[(i+j+end)%3]))).join('');
    }
    art += repeat(2, i => `<path stroke="${light}" stroke-width="4" stroke-dasharray="12 12" d="M${i ? 1180 : 410} 184h410"/>`);
  } else {
    const steps = {
      rocket: [1,1,3,4,3,2,1,0,1,3,5,4,2,2],
      star: [2,1,2,1,3,2,4,2,3,1,2,1,2,1],
      cup: [5,5,4,4,3,3,2,2,1,1,0,0,0,0],
      diploma: [1,1,1,1,1,1,1,1,1,1,1,1,1,1],
      blocks: [1,3,3,2,2,4,4,1,1,1,2,2,3,3],
      flag: [2,3,4,5,6,5,4,3,2,3,4,3,2,1],
    }[key];
    for (const end of [0, 1]) {
      art += steps.map((n, i) => repeat(n, j => brick(align === 'left' ? 1940 - 56*i : 56*i-8,
        end ? 1362 - 56*j : 56*j, 56, key === 'rocket' ? ['#ffffff',light,base][Math.min(j,2)] : palette[(j+Math.floor(i/3)+end)%3]))).join('');
      art += repeat(3, i => brick(align === 'left' ? 140+48*i : 1800-48*i, end ? 1280 : 100, 36, palette[i]));
    }
    art += `<circle cx="${x}" cy="${y}" r="312" fill="${light}" opacity=".14"/>`;
  }
  art += repeat(12, i => {
    const angle = i * Math.PI / 6;
    const dx = Math.round(Math.cos(angle) * (center ? 238 : 320));
    const dy = Math.round(Math.sin(angle) * (center ? 128 : 346));
    if (center && Math.abs(dx) < 120) return '';
    const size = i%3 ? 16 : 24;
    const c = i%2 ? pop : base;
    return brick(x+dx,y+dy,size,c) + (i%3 ? '' : [[-1,0],[1,0],[0,-1],[0,1]].map(([a,b]) => brick(x+dx+a*size,y+dy+b*size,size,c)).join(''));
  });
  art += icon(key, x, y, center ? 213 : 398);
  writeFileSync(new URL(id + '.svg', output), `<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1414" viewBox="0 0 2000 1414">${art}</svg>\n`);
  return { id, name, align, accent, title, sample };
});
writeFileSync(new URL('manifest.json', output), JSON.stringify(manifest, null, 2) + '\n');
