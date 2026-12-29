import { describe, expect, it } from 'vitest';
import type { UIMessage } from 'ai';

import { deriveThreadTitleFallback, isUntitledThreadTitle } from './thread-title';

describe('deriveThreadTitleFallback', () => {
    it('uses the first user message when the title model fails', () => {
        const messages: UIMessage[] = [
            { id: 'u1', role: 'user', parts: [{ type: 'text', text: '  ~/Downloads 下有多少文件夹  ' }] },
            { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: '我来检查。' }] },
        ];
        expect(deriveThreadTitleFallback(messages)).toBe('~/Downloads 下有多少文件夹');
    });

    it('truncates without issuing another model request', () => {
        const messages: UIMessage[] = [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: '1234567890' }] }];
        expect(deriveThreadTitleFallback(messages, 5)).toBe('12345…');
    });
});


describe('isUntitledThreadTitle', () => {
    it("treats Alma's sentinel and localized client placeholders as untitled", () => {
        for (const title of [null, undefined, '', 'New Chat', '新会话', '新对话']) {
            expect(isUntitledThreadTitle(title)).toBe(true);
        }
        expect(isUntitledThreadTitle('项目架构概述')).toBe(false);
    });
});
