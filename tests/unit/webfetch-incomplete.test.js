// A page whose server drops the connection part way through is never handed
// to the model as a whole page: it is either an error or marked incomplete.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const webfetch = require('../../src/webfetch');

test('a response cut off by the server is not reported as complete', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100000' });
    res.write('the first part of the page');
    setTimeout(() => res.socket.destroy(), 20);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/page';
  const res = await webfetch.fetchPage(url, { classify: () => ({ ok: true }) });
  assert.ok(!res.ok || res.incomplete === true, JSON.stringify(res).slice(0, 200));
});
