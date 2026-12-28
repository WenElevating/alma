import { describe, expect, it } from 'vitest';
import { buildElicitationResponseContent, parseAskUserQuestionElicitation } from './acp-ask-user-question';

// agy acp's ask_question, as `agy acp` 1.5.22 sends it (Discord: tovelo).
const agyRequest = {
    mode: 'form',
    message: 'The agent has 2 questions.',
    requestedSchema: {
        type: 'object',
        properties: {
            q1: {
                type: 'string',
                title: '距离计算结果需要什么精度？',
                oneOf: [
                    { const: '1', title: '(Recommended) 保留 2 位小数' },
                    { const: '2', title: '保留 4 位小数' },
                ],
            },
            q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 距离计算结果需要什么精度？' },
            q2: {
                type: 'string',
                title: '结果希望使用哪种输出格式？',
                oneOf: [
                    { const: '1', title: '纯数字文本' },
                    { const: '2', title: 'JSON 格式' },
                ],
            },
            q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 结果希望使用哪种输出格式？' },
        },
    },
};

// acp-extension-claude's AskUserQuestion.
const claudeRequest = {
    mode: 'form',
    message: 'Which database?',
    requestedSchema: {
        type: 'object',
        properties: {
            question_0: {
                type: 'string',
                title: 'Database',
                oneOf: [
                    { const: 'SQLite', title: 'SQLite — embedded, one file' },
                    { const: 'Postgres', title: 'Postgres' },
                ],
            },
            question_0_custom: { type: 'string', title: 'Other' },
        },
    },
};

describe('agy ask_question elicitation', () => {
    it('shows each question and its options by their titles', () => {
        const parsed = parseAskUserQuestionElicitation(agyRequest)!;
        expect(parsed.questions.map(q => q.question)).toEqual(['距离计算结果需要什么精度？', '结果希望使用哪种输出格式？']);
        expect(parsed.questions.map(q => q.header)).toEqual(['', '']);
        expect(parsed.questions[0].options.map(o => o.label)).toEqual(['(Recommended) 保留 2 位小数', '保留 4 位小数']);
        expect(parsed.customFieldKeys).toEqual(['q1_other', 'q2_other']);
    });

    it("answers with the option's const, and a typed answer in the _other field", () => {
        const parsed = parseAskUserQuestionElicitation(agyRequest)!;
        const content = buildElicitationResponseContent(parsed, [{ selected: [], custom: '精度要 6 位小数' }, { selected: ['JSON 格式'] }]);
        // A typed answer in q1 is not one of its consts: agy records "User Skipped".
        expect(content).toEqual({ q1_other: '精度要 6 位小数', q2: '2' });
    });
});

describe('Claude AskUserQuestion elicitation', () => {
    it('keeps the const as the label and the titled description', () => {
        const parsed = parseAskUserQuestionElicitation(claudeRequest)!;
        expect(parsed.questions[0]).toMatchObject({ header: 'Database', question: 'Which database?' });
        expect(parsed.questions[0].options).toEqual([{ label: 'SQLite', description: 'embedded, one file' }, { label: 'Postgres' }]);
        expect(buildElicitationResponseContent(parsed, [{ selected: ['SQLite'] }])).toEqual({ question_0: 'SQLite' });
        expect(buildElicitationResponseContent(parsed, [{ selected: [], custom: 'DuckDB' }])).toEqual({ question_0_custom: 'DuckDB' });
    });
});

// @agentclientprotocol/codex-acp 2.x request_user_input_async: a form whose
// question texts are the property titles (no options may be present), with an
// optional <id>_note companion field for free text and async delivery metadata.
const codexAsyncRequest = {
    mode: 'form',
    message: '你希望谁收到用户写的问题？',
    requestedSchema: {
        type: 'object',
        description: 'Codex keeps working while you answer. Your answer continues the conversation.',
        properties: {
            question_0: {
                type: 'string',
                title: '你希望谁收到用户写的问题？',
                description: '反馈去向',
                oneOf: [
                    { const: 'paired', title: '配对的 Alma 桌面', description: '方便我自己集中排查' },
                    { const: 'dev', title: '开发者统一收件', description: '能收到不同用户的反馈' },
                    { const: 'None of the above', title: 'None of the above', description: 'Provide a different answer in the note field.' },
                ],
                _meta: { codex: { isOther: true, isSecret: false } },
            },
            question_0_note: {
                type: 'string',
                title: 'Additional answer or note',
                _meta: { codex: { questionId: 'question_0', role: 'user_note', isSecret: false } },
            },
        },
    },
    _meta: { codex: { delivery: 'async' } },
};

describe('Codex async request_user_input elicitation', () => {
    it('parses options, note field, header and descriptions', () => {
        const parsed = parseAskUserQuestionElicitation(codexAsyncRequest)!;
        expect(parsed.source).toBe('codex');
        expect(parsed.questions[0]).toMatchObject({ header: '反馈去向', question: '你希望谁收到用户写的问题？', allowCustomAnswer: true });
        expect(parsed.questions[0].options).toEqual([
            { label: '配对的 Alma 桌面', description: '方便我自己集中排查' },
            { label: '开发者统一收件', description: '能收到不同用户的反馈' },
        ]);
        expect(parsed.customFieldKeys).toEqual(['question_0_note']);
    });

    it('sends a selected option const or the typed note to its own field', () => {
        const parsed = parseAskUserQuestionElicitation(codexAsyncRequest)!;
        expect(buildElicitationResponseContent(parsed, [{ selected: ['配对的 Alma 桌面'] }])).toEqual({ question_0: 'paired' });
        expect(buildElicitationResponseContent(parsed, [{ selected: [], custom: '只在本地分析' }])).toEqual({ question_0_note: '只在本地分析' });
    });

    it('accepts a free-text-only Codex question and answers its own field', () => {
        const freeText = {
            mode: 'form',
            message: '项目目录是？',
            requestedSchema: {
                type: 'object',
                properties: {
                    question_0: {
                        type: 'string',
                        title: '项目目录是？',
                        description: '',
                        _meta: { codex: { isOther: false, isSecret: true } },
                    },
                },
            },
            _meta: { codex: { delivery: 'async' } },
        };
        const parsed = parseAskUserQuestionElicitation(freeText)!;
        expect(parsed.source).toBe('codex');
        expect(parsed.questions[0]).toMatchObject({ header: '', question: '项目目录是？', allowCustomAnswer: true, isSecret: true, options: [] });
        expect(buildElicitationResponseContent(parsed, [{ selected: [], custom: 'D:/proj' }])).toEqual({ question_0: 'D:/proj' });
    });

    it('gives each question its own title in a multi-question async form', () => {
        const multi = {
            mode: 'form',
            message: '第一个问题？ (+1 more)',
            requestedSchema: {
                type: 'object',
                properties: {
                    question_0: { type: 'string', title: '第一个问题？', _meta: { codex: { isOther: false } } },
                    question_1: {
                        type: 'string',
                        title: '第二个问题？',
                        oneOf: [{ const: 'a', title: '选 A' }],
                        _meta: { codex: { isOther: false } },
                    },
                },
            },
            _meta: { codex: { delivery: 'async' } },
        };
        const parsed = parseAskUserQuestionElicitation(multi)!;
        expect(parsed.questions.map(q => q.question)).toEqual(['第一个问题？', '第二个问题？']);
    });

    it('still declines a generic free-text MCP form without Codex metadata', () => {
        expect(
            parseAskUserQuestionElicitation({
                mode: 'form',
                requestedSchema: { type: 'object', properties: { name: { type: 'string', title: 'Your name' } } },
            })
        ).toBeNull();
    });
});
