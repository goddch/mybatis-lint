import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnalyzerCallGraph } from '../src/analyzerTypes';
import { CallTree, summaryTitle } from '../src/callTree';
import { uiStrings } from '../src/language';

const method = (label: string, callers: string[], entryPoint?: { kind: string; label: string }, inferred: string[] = []) => ({
  label,
  uri: `file:///w/${label.split('.')[0]}.java`,
  line: 10,
  character: 5,
  ...(entryPoint ? { entryPoint } : {}),
  callers: [...callers.map((m) => ({ method: m })), ...inferred.map((m) => ({ method: m, inferred: true }))],
});

const GRAPH: AnalyzerCallGraph = {
  statements: [
    { namespace: 'a.UserMapper', id: 'findById', callers: [{ method: 'm' }] },
    { namespace: 'a.UserMapper', id: 'internal', callers: [{ method: 'm2' }] },
  ],
  methods: {
    m: method('UserMapper.findById', ['svc']),
    svc: method('UserServiceImpl.getUser', ['job', 'ctl', 'svc'], undefined, ['report']),
    ctl: method('UserController.show', [], { kind: 'http', label: 'GET /api/users/{id}' }),
    job: method('UserJob.run', [], { kind: 'scheduled', label: '@Scheduled' }),
    report: method('Report.build', []),
    m2: method('UserMapper.internal', ['helper']),
    helper: method('Helper.run', []),
  },
};

test('builds the tree from the statement up to the entry points', () => {
  const tree = new CallTree(GRAPH);
  const [mapper] = tree.statementChildren('a.UserMapper', 'findById');
  assert.equal(mapper.label, 'UserMapper.findById');
  assert.equal(mapper.line, 9);
  assert.equal(mapper.character, 4);

  const [service] = tree.children(mapper);
  assert.equal(service.label, 'UserServiceImpl.getUser');
  const callers = tree.children(service);
  assert.deepEqual(callers.map((node) => node.label), ['UserJob.run', 'UserController.show', 'UserServiceImpl.getUser', 'Report.build']);
  assert.equal(callers[1].entryPoint?.label, 'GET /api/users/{id}');
  // getUser calls itself: shown once more, marked as recursive and not expanded again.
  assert.equal(callers[2].cycle, true);
  assert.deepEqual(tree.children(callers[2]), []);
  assert.equal(callers[3].inferred, true);
});

test('summarizes the entry points with HTTP endpoints first', () => {
  const tree = new CallTree(GRAPH);
  const summary = tree.summary('a.UserMapper', 'findById');
  assert.deepEqual(summary.entryPoints.map((point) => point.label), ['GET /api/users/{id}', '@Scheduled']);
  assert.equal(summary.callerCount, 4);
  assert.equal(summaryTitle(summary, uiStrings('en')), 'Called from GET /api/users/{id} +1');
  assert.equal(summaryTitle(summary, uiStrings('ja')), '呼び出し元: GET /api/users/{id} ほか 1 件');
});

test('says how many methods call a statement when no entry point is reached', () => {
  const tree = new CallTree(GRAPH);
  const summary = tree.summary('a.UserMapper', 'internal');
  assert.deepEqual(summary.entryPoints, []);
  assert.equal(summaryTitle(summary, uiStrings('en')), 'Called from 1 methods');
  assert.equal(summaryTitle(summary, uiStrings('ja')), '呼び出し元: 1 件のメソッド');
});

test('lists URL endpoints before controller methods without one', () => {
  const graph: AnalyzerCallGraph = {
    statements: [{ namespace: 'a.M', id: 's', callers: [{ method: 'm' }] }],
    methods: {
      m: method('M.s', ['action', 'api']),
      action: method('UserListAction.execute', [], { kind: 'controller', label: 'UserListAction.execute' }),
      api: method('UserController.show', [], { kind: 'http', label: 'GET /api/users/{id}' }),
    },
  };
  const summary = new CallTree(graph).summary('a.M', 's');
  assert.deepEqual(summary.entryPoints.map((point) => point.label), ['GET /api/users/{id}', 'UserListAction.execute']);
  assert.equal(summaryTitle(summary, uiStrings('ja')), '呼び出し元: GET /api/users/{id} ほか 1 件');
});

test('shows nothing for statements the graph does not know', () => {
  const tree = new CallTree(GRAPH);
  assert.equal(tree.hasStatement('a.UserMapper', 'missing'), false);
  assert.deepEqual(tree.statementChildren('a.UserMapper', 'missing'), []);
  assert.equal(summaryTitle(tree.summary('a.UserMapper', 'missing'), uiStrings('en')), undefined);
});
