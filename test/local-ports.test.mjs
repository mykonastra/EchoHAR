import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { analyzeHar } from '../src/analyze.mjs';
import { parseCaptureBytes } from '../src/capture.mjs';
import { publicComparison, formatComparisonMarkdown } from '../src/compare.mjs';
import { findLocalPortPair, comparePortPair } from '../src/local-ports.mjs';

const left = 'http://localhost:4317', right = 'http://localhost:8352';
function hit(origin, time, path = '/api/orders?view=open', vary = '') {
  const headers = [
    {name:'Host', value:new URL(origin).host}, {name:'Origin', value:origin},
    {name:'Referer', value:origin + '/tickets?from=/home'}, {name:'X-Account', value:'blue'},
  ];
  return {startedDateTime:new Date(1700000000000 + time).toISOString(), time:150,
    request:{method:'GET',url:origin + path,headers,cookies:[{name:'tenant',value:'blue'}]},
    response:{status:200,_transferSize:47,headers:vary ? [{name:'Vary',value:vary}] : []}};
}
const har = entries => ({log:{entries}});

test('shipped ticket captures reproduce their server receipts and paired comparison', async () => {
  const directory = new URL('../examples/local-ports/', import.meta.url);
  const receipts = JSON.parse(await readFile(new URL('receipts.json', directory), 'utf8'));
  const captures = [];
  for (const recording of receipts.recordings) {
    const capture = await parseCaptureBytes(await readFile(new URL(recording.filename, directory)));
    const calls = capture.log.entries.filter(entry => new URL(entry.request.url).pathname === '/api/availability');
    assert.equal(calls.length, recording.receipts);
    assert.ok(calls.every(entry => new URL(entry.request.url).origin === recording.origin));
    captures.push(capture);
  }
  const [before, after] = captures;
  const comparison = comparePortPair(analyzeHar(before), after, findLocalPortPair(before, after));
  assert.deepEqual(publicComparison(comparison), receipts.paired.report);
});
function paired(before, after) {
  const a=har(before), b=har(after), pair=findLocalPortPair(a,b);
  assert.ok(pair);
  return comparePortPair(analyzeHar(a), b, pair);
}

test('pairs exactly one approved loopback origin on either side with the same protocol and hostname', () => {
  const pick=(a,b)=>findLocalPortPair(har(a.map(s=>hit(s,0))),har(b.map(s=>hit(s,0))));
  for (const host of ['localhost','127.0.0.1','127.0.0.22','[::1]']) {
    assert.ok(pick(['http://'+host],['http://'+host+':8080']));
  }
  for (const peers of [[[left],[left]],[[left],[]],[[left],['https://localhost:8352']],
    [[left],['http://127.0.0.1:8352']],[[left,right],[right]],[[left],[right,'http://localhost:8353']],
    [['http://localhost.example:4317'],['http://localhost.example:8352']], [['https://site.example'],['https://preview.example']]]) {
    assert.equal(pick(...peers),null);
  }
});
test('paired ports retain original HARs, actual endpoint labels, consent and redaction', () => {
  const after=[hit(right,0),hit(right,20),hit(right,35)], saved=JSON.stringify(after);
  const comp=paired([hit(left,0)], after);
  assert.equal(JSON.stringify(after),saved);
  const row=comp.rows[0];
  assert.deepEqual([row.state,row.repeatDelta,row.overlapDelta,row.afterEndpoint],['increased',2,2,right+'/api/orders']);
  assert.equal(publicComparison(comp).pairedLocalPorts,true);
  assert.doesNotMatch(JSON.stringify(publicComparison(comp))+formatComparisonMarkdown(comp),/localhost|4317|8352|orders|blue/);
  assert.equal(publicComparison(comp,{includeEndpoints:true}).rows[0].afterEndpoint,right+'/api/orders');
  const newRoute=paired([hit(left,0,'/other')],after).rows[0];
  assert.equal(newRoute.endpoint,right+'/api/orders');
  assert.equal(newRoute.state,'candidate-only');
});

test('pairing ports preserves the candidate’s declared pages', () => {
  const before = har([hit(left, 0)]);
  const after = har([hit(right, 0), hit(right, 10)]);
  after.log.pages = [{ id: 'list' }, { id: 'checkout' }];
  const comparison = comparePortPair(analyzeHar(before), after, findLocalPortPair(before, after));
  assert.equal(comparison.after.unassignedPageEntries, 2);
  assert.equal(comparison.after.pageOverlapUncertain, true);
  assert.equal(comparison.counts.increased, 0);
});
test('port pairing retains credential, custom header, query, and external referer differences', () => {
  for (const change of [
    e=>{e.request.cookies[0].value='red';}, e=>{e.request.headers[3].value=right;},
    e=>{e.request.url+='&token='+encodeURIComponent(right);},
    e=>{e.request.headers[2].value='https://external.example/path';},
    e=>{e.request.headers[2].value+=right;},
  ]) {
    const after=[hit(right,0),hit(right,20)];
    after.forEach(change);
    const comp=paired([hit(left,0)],after);
    assert.equal(comp.coverage.sharedResources,0);
    assert.equal(comp.counts.increased,0);
  }
});
test('origin-sensitive Vary and cross-references protect the whole path without masking an independent route', () => {
  for (const vary of ['Origin','Host','Referer','*',':authority']) {
    for (const side of ['before','after']) {
      const before=[hit(left,0,'/safe'),hit(left,10,'/guard?a')];
      const after=[hit(right,0,'/safe'),hit(right,5,'/safe'),hit(right,10,'/guard?a'),hit(right,20,'/guard?a')];
      (side==='before'?before[1]:after[2]).response.headers=[{name:'Vary',value:vary}];
      const comp=paired(before,after);
      assert.equal(comp.rows.find(r=>r.endpoint.endsWith('/safe')).state,'increased');
      assert.equal(comp.rows.find(r=>r.endpoint.endsWith('/guard')).state,'candidate-only');
      assert.equal(comp.coverage.sharedResources,1);
    }
  }
  const a=hit(right,0),b=hit(right,10);
  b.request.headers[2].value=left+'/tickets?from=/home';
  const comp=paired([hit(left,0)],[a,b]);
  assert.equal(comp.coverage.sharedResources,0);
  assert.equal(comp.after.repeatCount,0);
});
