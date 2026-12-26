import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_TODO_CONTENT, MAX_TODO_ITEMS, SESSION_TODOS_CAPABILITY, capabilitiesFor, negotiate, parseTodos } from '../src/index.ts';

test('session todos are advertised only from minor 27', () => {
    assert.equal(capabilitiesFor(26).includes(SESSION_TODOS_CAPABILITY), false);
    assert.equal(capabilitiesFor(27).includes(SESSION_TODOS_CAPABILITY), true);
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
});

test('snapshot keeps the three statuses and collapses whitespace', () => {
    const snapshot = parseTodos([
        { content: '  先写协议\n再写测试  ', status: 'in_progress' },
        { content: '端口与服务', status: 'pending' },
        { content: '梳理批次', status: 'completed' },
    ]);
    assert.deepEqual(snapshot, {
        todos: [
            { content: '先写协议 再写测试', status: 'in_progress' },
            { content: '端口与服务', status: 'pending' },
            { content: '梳理批次', status: 'completed' },
        ],
    });
});

test('missing or non-array values mean "no information", not an empty list', () => {
    assert.equal(parseTodos(undefined), null);
    assert.equal(parseTodos(null), null);
    assert.equal(parseTodos({ todos: [] }), null);
    assert.deepEqual(parseTodos([]), { todos: [] });
});

test('broken entries are dropped one by one without inventing a status', () => {
    const snapshot = parseTodos([
        { content: '合法的一条', status: 'pending' },
        { content: '状态不对', status: 'running' },
        { content: '', status: 'pending' },
        { content: '   ', status: 'pending' },
        { status: 'pending' },
        { content: '缺状态' },
        'not-an-object',
        null,
    ]);
    assert.deepEqual(snapshot, { todos: [{ content: '合法的一条', status: 'pending' }] });
});

test('long content is truncated with an ellipsis at the contract limit', () => {
    const content = 'x'.repeat(MAX_TODO_CONTENT + 40);
    const snapshot = parseTodos([{ content, status: 'pending' }]);
    assert.ok(snapshot !== null);
    const item = snapshot.todos[0];
    assert.ok(item !== undefined);
    assert.equal(item.content.length, MAX_TODO_CONTENT);
    assert.ok(item.content.endsWith('…'));
});

test('item count is capped and the snapshot reports truncation', () => {
    const many = Array.from({ length: MAX_TODO_ITEMS + 5 }, (_, index) => ({
        content: `第 ${index + 1} 项`,
        status: 'pending',
    }));
    const snapshot = parseTodos(many);
    assert.ok(snapshot !== null);
    assert.equal(snapshot.todos.length, MAX_TODO_ITEMS);
    assert.equal(snapshot.truncated, true);
});
