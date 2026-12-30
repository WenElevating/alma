import { describe, expect, it } from 'vitest';
import cases from '../shared/mobile-completion-cases.json';
import { allowCompletion, successfulReply, interactiveCompletionId } from './mobile-completion';

describe('Android completion policy', () => {
    for (const c of cases) {
        it(JSON.stringify(c), () => {
            expect(allowCompletion(c.mode, c.atDesk)).toBe(c.send);
        });
    }
    it('does not opt scheduled or internal notifications into interactive mode', () => {
        for (const source of ['heartbeat', 'cron', 'background-resume', 'team', 'recovery', 'telegram', 'lead-report']) {
            expect(interactiveCompletionId(source, 'turn')).toBeUndefined();
        }
        expect(interactiveCompletionId(undefined, 'turn')).toBe('turn');
        expect(interactiveCompletionId('mobile', 'turn')).toBe('turn');
    });
    it('only considers completed attempts', () => {
        for (const reason of ['error', 'tool-calls', 'length', 'cancelled', 'content-filter', 'max_tokens']) {
            expect(successfulReply(true, reason, undefined)).toBe(false);
            expect(successfulReply(true, 'stop', reason)).toBe(false);
        }
        expect(successfulReply(false, 'stop', undefined)).toBe(false);
        expect(successfulReply(true, 'stop', 'end_turn')).toBe(true);
        expect(successfulReply(true, undefined, undefined)).toBe(true);
    });
});
