/** Recompute seat order and range projections for the original exercises. */
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {withServer} from './build_preflop_library.mjs';
import {catalog} from './curriculum.mjs';
import {bookQuery,definition,publicLine} from './practice_catalog.mjs';
import {api} from './practice.mjs';

const {values:args}=parseArgs({options:{directory:{type:'string'},binary:{type:'string'},write:{type:'boolean'}}});
const table=new Map();
await withServer(args.binary,[],async url=>{
  for(const ref of catalog()){
    if(ref.paired) continue;
    const {values,board}=definition(ref.name);
    if(args.directory) assert(readFileSync(join(args.directory,ref.key+'.flop')).equals(ref.raw));
    const solved=await api(url,'/api/study/book_ranges',bookQuery(values,board));
    assert.equal(publicLine(ref.name,solved.version),ref.row.info.line);
    for(const k of ['board','oop','ip','pot','stack','min_bet']) assert.deepEqual(solved[k],ref.request[k]);
    const key=values.join('-')+'-'+solved.version;
    const item={oop:solved.oop_seat,ip:solved.ip_seat,exact:solved.projection.exact,adjustments:solved.projections};
    if(table.has(key)) assert.deepEqual(table.get(key),item,'Board-dependent projection');
    table.set(key,item);
  }
});
const script="'use strict';\n// Generated from the original solves with scripts/pack_origins.mjs.\n"+
 'window.riverFlopOrigins=Object.freeze({\n'+[...table.keys()].sort().map(k=>
 '  '+JSON.stringify(k)+':'+JSON.stringify(table.get(k))+',\n').join('')+'});\n';
const path=new URL('../apps/web/flop-origins.js',import.meta.url);
if(args.write) writeFileSync(path,script);
else assert.equal(readFileSync(path,'utf8').replaceAll('\r\n','\n'),script);
console.log('PASS 40 exercises and '+table.size+' preflop configurations');
