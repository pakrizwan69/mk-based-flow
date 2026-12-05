'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const OBSERVER_PATH = path.resolve(__dirname, '../../generation-observer.js');

function createHarness() {
  const code = fs.readFileSync(OBSERVER_PATH, 'utf8');
  const listeners = new Map();
  const posted = [];
  const timers = new Map();
  let nextTimerId = 1;
  let fetchImpl = async () => new Response('ok', { status: 200 });

  const windowObj = {
    fetch: (...args) => fetchImpl(...args),
    XMLHttpRequest: undefined,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    postMessage(data) {
      posted.push(data);
    }
  };
  windowObj.window = windowObj;

  const documentObj = {
    querySelectorAll() { return []; },
    addEventListener() {}
  };

  class MockMutationObserver {
    observe() {}
    disconnect() {}
  }

  const sandbox = {
    window: windowObj,
    document: documentObj,
    location: {
      hostname: 'flow.google.com',
      origin: 'https://flow.google.com',
      href: 'https://flow.google.com/project/11111111-1111-1111-1111-111111111111'
    },
    URL,
    URLSearchParams,
    FormData,
    Request,
    Response,
    Headers,
    TextDecoder,
    MutationObserver: MockMutationObserver,
    crypto: { randomUUID: () => crypto.randomUUID() },
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    Promise,
    Set,
    Map,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Error,
    Date,
    decodeURIComponent
  };

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'generation-observer.js' });

  // Simulate bridge-ready from flow-credits.js
  for (const fn of listeners.get('message') || []) {
    fn({
      source: windowObj,
      origin: 'https://flow.google.com',
      data: { channel: 'flowbymk-video-generation-v1', phase: 'bridge-ready' }
    });
  }
  posted.length = 0;

  return {
    windowObj,
    posted,
    setResponder(fn) {
      fetchImpl = fn;
    },
    async batchCall(rpcId, reqInner, respPayload) {
      const fReq = JSON.stringify([[[rpcId, JSON.stringify(reqInner), null, 'generic']]]);
      const body = new URLSearchParams({ 'f.req': fReq }).toString();
      const respText = `)]}'\n\n123\n${JSON.stringify([['wrb.fr', rpcId, JSON.stringify(respPayload), null, null, null, 'generic']])}\n`;
      fetchImpl = async () => ({
        ok: true,
        status: 200,
        clone() {
          return {
            text: async () => respText,
            json: async () => JSON.parse(respText)
          };
        }
      });
      await windowObj.fetch(
        `https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=${encodeURIComponent(rpcId)}`,
        { method: 'POST', body }
      );
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    },
    flushTimers() {
      for (const [id, entry] of [...timers.entries()]) {
        timers.delete(id);
        entry.fn();
      }
    }
  };
}

test('YhhmEf + Zzl0ze completes via mediaId even without prior jwpduf CAE', async () => {
  const h = createHarness();
  const mediaId = 'aaaaaaaa-1111-2222-3333-444444444444';
  const workflowId = 'bbbbbbbb-1111-2222-3333-444444444444';
  const projectId = '11111111-1111-1111-1111-111111111111';
  const assetId = 'cccccccc-1111-2222-3333-444444444444';
  const opId = 'dddddddd-1111-2222-3333-444444444444';

  await h.batchCall('YhhmEf', [[['abra_t2v_8s']]], [null, null, null, [[mediaId, projectId, workflowId, 'CAA']]]);
  assert.deepEqual(h.posted.map(m => m.phase), ['started', 'tracked']);

  await h.batchCall('Zzl0ze', [`projects/${projectId}`], [
    [assetId, null, null, ['xxx', [1700000000, 0], true, null, mediaId, opId, true], projectId]
  ]);
  const completed = h.posted.filter(m => m.phase === 'completed');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].operationId, workflowId);
});

test('YhhmEf + jwpduf CAE completes cleanly without needing Zzl0ze or <video>', async () => {
  const h = createHarness();
  const mediaId = '12121212-1111-2222-3333-444444444444';
  const workflowId = '34343434-1111-2222-3333-444444444444';
  const projectId = '11111111-1111-1111-1111-111111111111';

  await h.batchCall('YhhmEf', [[['abra_t2v_8s']]], [null, null, null, [[mediaId, projectId, workflowId, 'CAA']]]);
  await h.batchCall('jwpduf', [null, null, [[workflowId]]], [null, 50, [[workflowId, projectId, null, 'CAE', null, [null, null, null, null, null, null, null, null, [3]]]]]);
  assert.equal(h.posted.filter(m => m.phase === 'completed').length, 0);

  h.flushTimers();
  const completed = h.posted.filter(m => m.phase === 'completed');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].operationId, workflowId);
});

test('jwpduf CAE + Zzl0ze arriving before timer does not double-complete', async () => {
  const h = createHarness();
  const opId = 'eeeeeeee-1111-2222-3333-444444444444';
  const mediaId = 'ffffffff-1111-2222-3333-444444444444';
  const projectId = '11111111-1111-1111-1111-111111111111';
  const sceneId = '99999999-1111-2222-3333-444444444444';
  const assetId = '77777777-1111-2222-3333-444444444444';

  await h.batchCall('eb1hJf', [[['veo_3_1_i2v_lite']]], [null, null, [[opId, projectId, sceneId, 'CAA']]]);
  await h.batchCall('jwpduf', [null, null, [[opId]]], [null, 50, [[opId, projectId, sceneId, 'CAE']]]);
  await h.batchCall('Zzl0ze', [`projects/${projectId}`], [
    [assetId, null, null, ['prompt', [1700000000, 0], true, null, mediaId, opId, true], projectId]
  ]);
  h.flushTimers();

  const completed = h.posted.filter(m => m.phase === 'completed');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].operationId, opId);
});

test('jwpduf CAE with complaint [4,...] waits for actual media proof instead of auto-billing', async () => {
  const h = createHarness();
  const opId = 'abababab-1111-2222-3333-444444444444';
  const projectId = '11111111-1111-1111-1111-111111111111';
  const sceneId = 'cdcdcdcd-1111-2222-3333-444444444444';

  await h.batchCall('eb1hJf', [[['veo_3_1_i2v_lite']]], [null, null, [[opId, projectId, sceneId, 'CAA']]]);
  await h.batchCall('jwpduf', [null, null, [[opId]]], [
    null, 50, [[opId, projectId, sceneId, 'CAE', null, [null, null, null, null, null, null, null, null, [4, [null, 'Policy blocked']]]]]
  ]);
  h.flushTimers();
  assert.equal(h.posted.filter(m => m.phase === 'completed').length, 0);
});

test('dynamic unknown video RPC with video model key tracks & ignores image ogiZ0b', async () => {
  const h = createHarness();
  const projectId = '11111111-1111-2222-3333-444444444444';
  const mediaId = '55555555-1111-2222-3333-444444444444';
  const workflowId = '66666666-1111-2222-3333-444444444444';

  // Image generation must be completely ignored
  await h.batchCall('ogiZ0b', [[['BELUGA']]], [['img-id']]);
  assert.equal(h.posted.length, 0);

  // Unknown RPC carrying abra_t2v_8s must track & complete
  await h.batchCall('ZzNew1', [[['abra_t2v_8s']]], [null, null, null, [[mediaId, projectId, workflowId, 'CAA']]]);
  assert.deepEqual(h.posted.map(m => m.phase), ['started', 'tracked']);
  await h.batchCall('jwpduf', [null, null, [[workflowId]]], [null, 50, [[workflowId, projectId, null, 'CAE']]]);
  h.flushTimers();
  assert.equal(h.posted.filter(m => m.phase === 'completed').length, 1);
});
