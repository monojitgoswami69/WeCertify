#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';

const [manifestFile, inventoryFile, reportFile] = process.argv.slice(2);
if (!manifestFile || !inventoryFile) throw new Error('Usage: node scripts/check-artwork.mjs <snapshot manifest.json> <bucket inventory.json> [private report.json]');
const [manifest, inventory] = await Promise.all([manifestFile, inventoryFile].map(async file => JSON.parse(await readFile(file,'utf8'))));
if (!Array.isArray(manifest.artworkKeys) || !Number.isFinite(Date.parse(manifest.timestamp))) throw new Error('Use a version 2 WeCertify snapshot manifest.');
if (!Array.isArray(inventory.Contents) || inventory.IsTruncated || inventory.NextContinuationToken) throw new Error('Supply a complete list-objects-v2 inventory of designs/.');
const required = new Set(manifest.artworkKeys);
const objects = new Map(inventory.Contents.map(object => [object.Key,object]));
const missing = [...required].filter(key => !objects.has(key));
const cutoff = Date.parse(manifest.timestamp) - 7*24*60*60*1000;
const unreferenced = [...objects.values()].filter(object => /^designs\/[\da-f-]+\/[\da-f]{32}(?:-preview)?\.(png|jpg|webp)$/.test(object.Key)
  && !required.has(object.Key) && Date.parse(object.LastModified) < cutoff).map(object => object.Key);
if (reportFile) await writeFile(reportFile,JSON.stringify({ missing, unreferenced },null,2),{mode:0o600,flag:'wx'});
console.log(`${required.size} referenced artwork objects; ${missing.length} missing; ${unreferenced.length} older objects unreferenced by this snapshot.`);
if (missing.length) process.exitCode=1;
