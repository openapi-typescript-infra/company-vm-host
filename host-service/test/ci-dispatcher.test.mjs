import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chooseProfile, dispatchTarget, dispatchOptions} from '../src/ci-dispatcher.mjs';
const p = Object.fromEntries(Object.entries({'ios':['self-hosted','macOS','ARM64','vm','parktab'],'linux-docker':['self-hosted','Linux','ARM64','docker','parktab']}).map(([k,labels])=>[k,{recipes:{'github-runner':{github:{labels}}}}]));
const job=(labels,status='queued')=>({labels,status});
test('routes Docker and Apple jobs to matching workers',()=>{
 assert.equal(chooseProfile([job(['self-hosted','Linux','docker','parktab'])],p),'linux-docker');
 assert.equal(chooseProfile([job(['self-hosted','macOS','ARM64'])],p),'ios');
 assert.equal(chooseProfile([job(['self-hosted'])],p),'linux-docker');
});
test('does not boot for running, hosted, or unsupported jobs',()=>{
 assert.equal(chooseProfile([job(['self-hosted'],'in_progress'),job(['ubuntu-latest']),job(['self-hosted','flow-capture']),job(['self-hosted','X64'])],p),null);
});

const companies = Object.fromEntries(['parktab', 'holistic-sound'].map(company => [company, {
 tokenFile: `/private/${company}.token`,
 profiles: {ios: {recipes: {'github-runner': {github: {org: company, tokenFile: `/private/${company}.pat`}}}}},
}]));
test('keeps the existing default and selects company-specific credentials', () => {
 const first=dispatchTarget({companies});
 assert.equal(first.repo,'parktab/parktab');
 const second=dispatchTarget({companies},dispatchOptions(['--company','holistic-sound','--repo','holistic-sound/holistic-sound','--check']));
 assert.equal(second.tenant,companies['holistic-sound']);
 assert.equal(second.tokenFile,'/private/holistic-sound.pat');
 assert.equal(second.repo,'holistic-sound/holistic-sound');
});
test('rejects unknown companies and repositories outside the configured organization',()=>{
 assert.throws(()=>dispatchTarget({companies},{company:'missing'}),/Unknown/);
 assert.throws(()=>dispatchTarget({companies},{company:'holistic-sound',repo:'parktab/parktab'}),/owner/);
 assert.throws(()=>dispatchTarget({companies},{repo:'../parktab/parktab'}),/Invalid/);
 assert.throws(()=>dispatchOptions(['--company']),/Use/);
});
