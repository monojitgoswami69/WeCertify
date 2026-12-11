import { writeFile } from 'node:fs/promises';

const revision = '2fb60572daa44fb229ef8396b97279bcbd29671f';
const response = await fetch(`https://cdn.jsdelivr.net/gh/jonathantneal/google-fonts-complete@${revision}/google-fonts.json`, { signal: AbortSignal.timeout(20000) });
if (!response.ok) throw new Error(`Could not load the pinned font catalog (${response.status})`);
const registry = await response.json();
const byWeight = (a,b) => Number(a)-Number(b);
const catalog = Object.keys(registry).sort().map(family => {
  const { category, variants } = registry[family];
  const italicVariants = Object.keys(variants?.italic ?? {}).sort(byWeight);
  return { family, category: category ?? 'sans-serif', variants: [...new Set([...Object.keys(variants?.normal ?? {}), ...italicVariants])].sort(byWeight), italicVariants, popularity: 5 };
});
if (!catalog.length) throw new Error('The font catalog was empty');
await writeFile(new URL('../public/google-fonts.json',import.meta.url), JSON.stringify(catalog)+'\n');
console.log(`Saved ${catalog.length} font families from ${revision}.`);
