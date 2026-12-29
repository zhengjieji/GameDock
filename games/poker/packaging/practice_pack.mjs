/** Publish only the verified public exercises in a closed practice library. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {dist,version} from './release.mjs';
import {publish} from './stored.mjs';
import {parts,metadata} from './street_pack.mjs';
import {index} from '../scripts/curriculum.mjs';
import {CATALOG,definition,publicLine} from '../scripts/practice_catalog.mjs';

const {values:{directory,report,output}}=parseArgs({options:{
  directory:{type:'string'},report:{type:'string'},output:{type:'string'}
}});
assert(directory && report,'Supply --directory and --report');
const checks=JSON.parse(readFileSync(report));
const records=index(directory);
const names=Object.keys(CATALOG);
assert.equal(checks.length,names.length);
assert.equal(records.size,names.length);
assert.deepEqual(checks.map(c=>c.case).sort(),names.sort());
const inputs=await metadata(directory);
for(const item of records.values()){
  const row=item.info;
  const verified=checks.find(c=>c.entry.entry===row.entry);
  assert(verified,'Unverified entry '+row.entry);
  assert.deepEqual(row,verified.entry);
  assert.equal(verified.flop_sha256,verified.after[0].sha256);
  const {board}=definition(verified.case);
  const book=row.line.split('~')[0].match(/-(rrbook-\d+-[0-9a-f]{16})$/);
  assert(book && row.line===publicLine(verified.case,book[1]),'Unexpected public line');
  assert.deepEqual(row.board,board);
  assert(row.mean_gap_pct>=0 && row.mean_gap_pct<=.1 && row.mean_gap_pct===verified.reopened_gap_pct);
  assert(verified.scoring.flop.default_pool.scoreable>0);
  assert.deepEqual(verified.before,verified.after);
  inputs.push(...parts(directory,item).reverse());
}
await publish(output||join(dist,'PokerLab-v'+version+'-Practice-full.zip'),inputs);
