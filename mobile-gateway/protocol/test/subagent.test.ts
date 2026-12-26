import assert from 'node:assert/strict';
import test from 'node:test';
import {
    capabilitiesFor,
    parseSubagentInterruptRequest,
    parseSubagentPromptRequest,
    parseSubagentsRequest,
    SUBAGENT_CONTROL_CAPABILITY,
    SUBAGENT_TREE_CAPABILITY,
    WIRE_MINOR,
} from '../src/index.ts';

/** 断言一次调用抛出指定协议错误的代码。 */
function codeOf(run: () => unknown): string {
    try {
        run();
    } catch (error) {
        return (error as { code?: string }).code ?? 'missing-code';
    }
    return 'no-error';
}

test('subagents request accepts one session id and rejects malformed ids', () => {
    assert.deepEqual(parseSubagentsRequest({ session_id: 'session-1' }), { session_id: 'session-1' });
    assert.equal(
        codeOf(() => parseSubagentsRequest({})),
        'INVALID_REQUEST'
    );
    assert.equal(
        codeOf(() => parseSubagentsRequest({ session_id: '' })),
        'INVALID_REQUEST'
    );
    assert.equal(
        codeOf(() => parseSubagentsRequest({ session_id: 'has space' })),
        'INVALID_REQUEST'
    );
});

test('subagent prompt requires a command, a child session and a known mode', () => {
    assert.deepEqual(
        parseSubagentPromptRequest({
            command_id: 'cmd-1',
            parent_session_id: 'session-parent',
            session_id: 'session-child',
            text: '再检查一下空值分支',
            mode: 'steer',
        }),
        {
            command_id: 'cmd-1',
            parent_session_id: 'session-parent',
            session_id: 'session-child',
            text: '再检查一下空值分支',
            mode: 'steer',
        }
    );
    assert.equal(
        codeOf(() =>
            parseSubagentPromptRequest({
                command_id: 'cmd-1',
                parent_session_id: 'session-parent',
                session_id: 'session-child',
                text: 'x',
                mode: 'later',
            })
        ),
        'INVALID_REQUEST'
    );
    assert.equal(
        codeOf(() =>
            parseSubagentPromptRequest({
                command_id: 'cmd-1',
                parent_session_id: 'session-parent',
                session_id: 'session-child',
                text: '',
                mode: 'queue',
            })
        ),
        'INVALID_REQUEST'
    );
});

test('subagent interrupt carries parent and child identity only', () => {
    assert.deepEqual(
        parseSubagentInterruptRequest({
            command_id: 'cmd-2',
            parent_session_id: 'session-parent',
            session_id: 'session-child',
        }),
        {
            command_id: 'cmd-2',
            parent_session_id: 'session-parent',
            session_id: 'session-child',
        }
    );
    assert.equal(
        codeOf(() => parseSubagentInterruptRequest({ command_id: 'cmd-2', session_id: 'session-child' })),
        'INVALID_REQUEST'
    );
});

test('wire minor 26 advertises both subagent capabilities and minor 25 does not', () => {
    assert.equal(WIRE_MINOR, 37);
    assert.equal(capabilitiesFor(26).includes(SUBAGENT_TREE_CAPABILITY), true);
    assert.equal(capabilitiesFor(26).includes(SUBAGENT_CONTROL_CAPABILITY), true);
    assert.equal(capabilitiesFor(25).includes(SUBAGENT_TREE_CAPABILITY), false);
    assert.equal(capabilitiesFor(25).includes(SUBAGENT_CONTROL_CAPABILITY), false);
});
