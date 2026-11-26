import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeHar } from '../src/analyze.mjs';
import { compareResults, formatComparisonMarkdown, publicComparison } from '../src/compare.mjs';

function call(start, time, bytes, trace, path = 'items') {
  return { startedDateTime: new Date(1_700_000_000_000 + start).toISOString(), time,
    request: { method: 'GET', url: 'https://fixture.example/' + path, cookies: [],
      headers: trace ? [{ name: 'traceparent', value: trace }] : [] },
    response: { status: 200, headers: [], _transferSize: bytes } };
}
const analyze = (entries, options) => analyzeHar({ log: { entries } }, options);
const compare = (left, right, options) => compareResults(analyze(left, options), analyze(right, options));

test('changing only trace instrumentation cannot prove an increase on the same resource', () => {
  const split = [call(0, 50, 100, 'span-a'), call(10, 50, 100, 'span-b')];
  const plain = [call(0, 50, 100), call(10, 50, 100)];
  const strict = compare(split, plain);
  assert.deepEqual([strict.rows[0].state, strict.rows[0].repeatDelta, strict.rows[0].overlapDelta,
    strict.rows[0].byteDelta, strict.traceMayHideIncrease], ['trace-unknown', null, null, null, true]);
  assert.equal(publicComparison(strict).counts.traceUnknown, 1);
  assert.equal(compare(split, plain, {ignoreTraceparent:true}).rows[0].state, 'unchanged');
  assert.equal(compare(split, plain.slice(0,1)).traceMayHideIncrease, undefined);
  assert.equal(compare(plain.slice(0,1), split).traceMayHideIncrease, true);
  assert.equal(compare(split, [...plain,call(20,50,100)]).rows[0].state, 'increased');
  assert.equal(compare(split, split).traceMayHideIncrease, true);
  const before = [...split, call(0,30,30,undefined,'other')];
  const after = [...plain, call(0,30,30,undefined,'other'), call(5,30,30,undefined,'other')];
  assert.equal(compare(before, after).counts.increased, 1);
});

test('trace bounds respect separated windows, private variants and navigation scope', () => {
  const a = call(0,50,100,'a'), b = call(10,50,100,'b');
  for (const [entries,options] of [
    [[a,b],{windowMs:2}], [[{...a,pageref:'page1'},{...b,pageref:'page2'}],{}],
    [[a,call(10,50,100,'b','items?group=2')],{}],
    [[{...a,response:{...a.response,headers:[{name:'Vary',value:'traceparent'}]}},b],{}],
  ]) {
    assert.equal(analyze(entries,options).traceSplit, undefined);
    assert.equal(compare(entries,entries,options).traceMayHideIncrease, undefined);
  }
  // A relaxed group bridges two separate strict clusters of the same trace.
  const linked = [call(0, 30, 1, 'a'),call(4, 30, 1, 'b'),call(8, 30, 1, 'a')];
  const stable = linked.map(r=>({...r,request:{...r.request,headers:[]}}));
  const result = compare(linked,stable,{windowMs:5});
  assert.equal(result.rows[0].state,'trace-unknown');
  assert.equal(result.before.traceOverlapSplit,true);
});

test('overlap and transfer evidence are invariant to the export order of tied starts', () => {
  const rows = [call(0,0,30),call(0,50,80)];
  for (const entries of [rows,[...rows].reverse()]) {
    const r=analyze(entries);
    assert.deepEqual([r.repeatCount,r.overlapCount,r.unknownOverlapCount,r.repeatBytes,r.unknownByteCount,
      r.tiedStarts,r.ambiguousTransfer],[1,0,1,30,0,true,true]);
    assert.ok(r.groups[0].requests.every(row=>row.tiedStart));
    const diff=compare(entries,[...entries].reverse());
    assert.deepEqual([diff.rows[0].state,diff.rows[0].repeatDelta,diff.rows[0].overlapDelta,diff.rows[0].byteDelta],
      ['timing-unknown',0,null,null]);
    assert.equal(publicComparison(diff).before.ambiguousTransfer,true);
    assert.match(formatComparisonMarkdown(diff),/lower bound/);
  }
  const certain = [call(0,50,20),call(0,30,20),call(0,60,20)];
  const group=analyze(certain).groups[0];
  assert.deepEqual([group.overlapCount,group.unknownOverlapCount,group.repeatBytes,group.ambiguousTransfer],
    [2,undefined,40,undefined]);
  const diff=compare(certain,[...certain].reverse()).rows[0];
  assert.deepEqual([diff.state,diff.overlapDelta,diff.byteDelta],['unchanged',0,0]);
});

test('a definitely active earlier request removes timing uncertainty at tied later starts', () => {
  const group=analyze([call(0,30,70),call(4,0,30),call(4,50,80)]).groups[0];
  assert.deepEqual([group.overlapCount,group.unknownOverlapCount,group.repeatBytes,group.ambiguousTransfer],
    [2,undefined,110,undefined]);
  assert.ok(group.requests.slice(1).every(row=>row.overlap && row.tiedStart));
  const unknown=analyze([call(0,0,undefined),call(0,30,80),call(2,1,15)]).groups[0];
  assert.deepEqual([unknown.repeatBytes,unknown.unknownByteCount,unknown.ambiguousTransfer],[15,1,true]);
  const bothUnknown=analyze([call(0,0,-1),call(0,30,-1)]).groups[0];
  assert.deepEqual([bothUnknown.repeatBytes,bothUnknown.unknownByteCount,bothUnknown.ambiguousTransfer],[0,1,undefined]);
});

test('an omitted baseline entry cannot manufacture a regression when its timestamp is restored', () => {
  const original=[call(0,50,30),call(5,40,20)];
  const dropped={...original[1],startedDateTime:'unrecorded'};
  for (const [left,right] of [[[original[0],dropped],original],[original,[original[0],dropped]]]) {
    const diff=compare(left,right);
    assert.deepEqual([diff.rows[0].state,diff.rows[0].repeatDelta,diff.rows[0].overlapDelta,diff.rows[0].byteDelta],
      ['input-unknown',null,null,null]);
    assert.equal(publicComparison(diff).counts.inputUnknown,1);
    assert.match(formatComparisonMarkdown(diff),/Input-unknown/);
  }
  assert.equal(compare([original[0],dropped],[...original,call(8,20,15)]).rows[0].state,'increased');
  assert.equal(compare([original[0]],[...original,dropped]).rows[0].state,'increased');
  // An omitted call can bridge two previously disconnected bursts, increasing
  // repeats by two even though just one row was unavailable.
  const linked=[call(0,50,5),call(5,50,5),call(10,50,5)];
  const cut=[linked[0],{...linked[1],startedDateTime:'invalid'},linked[2]];
  assert.equal(compare(cut,linked,{windowMs:5}).rows[0].state,'input-unknown');
});

test('malformed entry scope follows the known method and complete URL', () => {
  const hit=call(0,25,30);
  const increase=[hit,call(5,25,30)];
  const malformed={...hit,startedDateTime:'unrecorded'};
  for (const error of [
    {...malformed,request:{...hit.request,url:hit.request.url+'?q=2'}},
    {...malformed,request:{...hit.request,method:'HEAD'}},
    {request:{method:'HEAD',url:'invalid'}},
  ]) assert.equal(compare([hit,error],increase).rows[0].state,'increased');
  for (const error of [malformed,{request:{method:'GET',url:'invalid'}},{}]) {
    assert.equal(compare([hit,error],increase).rows[0].state,'input-unknown');
  }
});

test('an omitted Vary signal cannot create a new regression by reassigning traced repeats', () => {
  const rows=[call(0,30,3),call(1,30,3,'a'),call(2,30,3,'a'),call(3,30,3,'b')];
  rows[3].response.headers=[{name:'Vary',value:'traceparent'}];
  const masked=rows.map((r,i)=>i===3?{...r,startedDateTime:'invalid'}:r);
  for(const ignoreTraceparent of [false,true]) {
    for(const [before,after] of [[rows,masked],[masked,rows]]) {
      const diff=compare(before,after,{ignoreTraceparent});
      assert.deepEqual([diff.counts.increased,diff.counts.mixed,diff.counts.reduced],[0,0,0]);
      assert.equal(diff.rows[0].repeatDelta,null);
    }
  }
});

test('readable Vary and status remain evidence when the request timestamp is unreadable', () => {
  const good=call(0,20,4);
  const after=[good,call(2,20,4),call(4,20,4),call(8,20,4)];
  const untimed={...good,startedDateTime:'unreadable'};
  for(const value of ['*','Accept-Language']) {
    const metadata={...untimed,response:{...good.response,headers:[{name:'Vary',value}]}};
    assert.equal(compare([good,metadata],after).rows[0].state,'coverage-changed');
    const unrelated={...metadata,request:{...good.request,headers:[{name:'X-Tenant',value:'another'}]}};
    assert.equal(compare([good,unrelated],after).rows[0].state,'increased');
  }
  const failed={...good,response:{...good.response,status:500}};
  assert.equal(compare([failed,untimed],after).rows[0].state,'increased');
  // A successful response is known for this signature even though its timing
  // was omitted. Four successful candidate calls exceed all baseline bounds.
  assert.equal(compare([failed],after).rows[0].state,'coverage-changed');
  const selection=[call(0,20,4,'a'),call(3,20,4,'b')];
  const policy={...call(5,20,4,'c'),startedDateTime:'unreadable',
    response:{status:200,headers:[{name:'Vary',value:'traceparent'}]}};
  const guarded=analyze([...selection,policy],{ignoreTraceparent:true});
  assert.deepEqual([guarded.repeatCount,guarded.overlapCount,guarded.unusableEntries],[0,0,1]);
  const unassigned={...policy,request:{...policy.request,cookies:null}};
  assert.equal(analyze([...selection,unassigned],{ignoreTraceparent:true}).overlapCount,0);
  const otherPath={...unassigned,request:{...unassigned.request,url:policy.request.url+'?other=1'}};
  assert.equal(analyze([...selection,otherPath],{ignoreTraceparent:true}).overlapCount,1);
});
