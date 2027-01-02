import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { AgentSettingsOperationRequest } from '../shared/agent-settings-operation';
import {
    AgentSettingsOperations,
    parseAgentSettingsOperationRequest,
    parseAgentSettingsTarget,
    settingsOperationFingerprint,
    settingsOperationInputFromPut,
} from './agent-settings-operations';

const owner = 'a'.repeat(32);
const otherOwner = 'b'.repeat(32);
const operationId = 'set-0123456789abcdef';
const request: AgentSettingsOperationRequest = {
    operationId,
    expectedSettingsRevision: 0,
    target: { model: 'deepseek-harness-acp:["opencode-go","deepseek-v4.1-flash"]', reasoningEffort: 'high', permissionPreset: 'workspace-write' },
};

function fixture(options: { retentionMs?: number; ownerLimitPerMinute?: number } = {}) {
    const db = new DatabaseSync(':memory:');
    let clock = 1_000_000;
    const now = () => clock;
    const open = (opts: typeof options = {}) => new AgentSettingsOperations(db as never, { now, ...options, ...opts });
    return {
        db,
        open,
        journal: open(),
        advance: (ms: number) => {
            clock += ms;
        },
    };
}

describe('settings operation contract', () => {
    it('preserves an explicitly unbound first PUT and requires the observed revision', () => {
        const first = {
            operationId,
            model: request.target.model,
            agentContextMode: 'native',
            expectedSettingsRevision: 147243564493087,
            expectedAgentBinding: null,
            expectedPermissionRevision: 0,
        };
        const parsed = settingsOperationInputFromPut(first, operationId);
        expect(parsed).toEqual({
            operationId,
            expectedSettingsRevision: first.expectedSettingsRevision,
            target: { model: first.model, agentContextMode: 'native' },
            conditions: { expectedAgentBinding: null, expectedPermissionRevision: 0 },
        });
        expect(settingsOperationInputFromPut({ ...first, expectedSettingsRevision: undefined }, operationId)).toBeUndefined();
        expect(settingsOperationInputFromPut({ ...first, expectedAgentBinding: false }, operationId)).toBeUndefined();
        const { journal } = fixture();
        expect(journal.accept('t', owner, parsed!)).toMatchObject({ state: 'accepted' });
        expect(journal.accept('t', owner, { ...parsed!, conditions: { expectedPermissionRevision: 0 } })).toBe('OPERATION_CONFLICT');
    });

    it('accepts only whitelisted public target fields and a non-negative integer revision (0 valid)', () => {
        expect(
            parseAgentSettingsTarget({ model: 'p:m', reasoningEffort: null, permissionPreset: 'read-only', agentContextMode: 'native', fastMode: true })
        ).toEqual({ model: 'p:m', reasoningEffort: null, permissionPreset: 'read-only', agentContextMode: 'native', fastMode: true });
        expect(parseAgentSettingsTarget({})).toBeUndefined();
        for (const bad of [
            { model: 'no-colon' },
            { model: '' },
            { model: 'p:m\n' },
            { reasoningEffort: '' },
            { reasoningEffort: 3 },
            { permissionPreset: '' },
            { agentContextMode: 'other' },
            { fastMode: 'yes' },
            { cwd: '/tmp' },
            { command: 'rm' },
            { agentBinding: { providerId: 'p' } },
        ]) {
            expect(parseAgentSettingsTarget(bad), JSON.stringify(bad)).toBeUndefined();
        }
        expect(parseAgentSettingsOperationRequest(request)).toEqual(request);
        expect(parseAgentSettingsOperationRequest({ ...request, expectedSettingsRevision: -1 })).toBeUndefined();
        expect(parseAgentSettingsOperationRequest({ ...request, expectedSettingsRevision: '0' })).toBeUndefined();
        expect(parseAgentSettingsOperationRequest({ ...request, operationId: 'bad id' })).toBeUndefined();
        expect(parseAgentSettingsOperationRequest({ ...request, extra: true })).toBeUndefined();
        expect(parseAgentSettingsOperationRequest({ ...request, conditions: { confirmCurrent: true, expectedPermissionRevision: 0 } })).toMatchObject({
            conditions: { confirmCurrent: true, expectedPermissionRevision: 0 },
        });
        expect(parseAgentSettingsOperationRequest({ ...request, conditions: { confirmCurrent: 'yes' } })).toBeUndefined();
        expect(parseAgentSettingsOperationRequest({ ...request, conditions: { expectedPermissionRevision: -1 } })).toBeUndefined();
        expect(parseAgentSettingsOperationRequest({ ...request, conditions: { extra: 1 } })).toBeUndefined();
    });

    it('fingerprints target and expected revision independent of key order', () => {
        const a = settingsOperationFingerprint(0, { model: 'p:m', fastMode: true });
        const b = settingsOperationFingerprint(0, { fastMode: true, model: 'p:m' });
        expect(a).toBe(b);
        expect(settingsOperationFingerprint(1, { model: 'p:m', fastMode: true })).not.toBe(a);
        expect(settingsOperationFingerprint(0, { model: 'p:m', fastMode: false })).not.toBe(a);
        expect(settingsOperationFingerprint(0, { model: 'p:m', fastMode: true }, { confirmCurrent: true })).not.toBe(a);
    });
});

describe('settings operation journal', () => {
    it('deduplicates identical requests, rejects conflicting targets and returns existing state', () => {
        const { journal } = fixture();
        const accepted = journal.accept('t', owner, request);
        expect(accepted).toMatchObject({ operationId, kind: 'agent-settings', state: 'accepted', seq: 1, target: request.target });
        expect(journal.accept('t', owner, request, () => 'SHOULD_NOT_VALIDATE')).toMatchObject({ state: 'accepted', seq: 1 });
        expect(journal.accept('t', owner, { ...request, expectedSettingsRevision: 1 })).toBe('OPERATION_CONFLICT');
        expect(journal.accept('t', owner, { ...request, target: { ...request.target, reasoningEffort: 'low' } })).toBe('OPERATION_CONFLICT');
        expect(journal.read('t', otherOwner, operationId)).toBeUndefined();
        expect(journal.read('u', owner, operationId)).toBeUndefined();
        // Another pairing cannot start a competing operation while this thread is active.
        expect(journal.accept('t', otherOwner, request)).toBe('BUSY');
        expect(journal.accept('u', otherOwner, { ...request, operationId: 'set-other-owner' })).toMatchObject({
            state: 'accepted',
            seq: 1,
        });
    });

    it('records a proven validation rejection instead of accepting', () => {
        const { journal } = fixture();
        const rejected = journal.accept('t', owner, request, () => 'AGENT_SETTINGS_CONFLICT');
        expect(rejected).toMatchObject({ state: 'rejected', seq: 1, code: 'AGENT_SETTINGS_CONFLICT' });
        expect(journal.accept('t', owner, request, () => 'SHOULD_NOT_VALIDATE')).toMatchObject({ state: 'rejected', seq: 1, code: 'AGENT_SETTINGS_CONFLICT' });
        expect(journal.accept('t', owner, { ...request, operationId: 'set-invalid-code' }, () => 'bad code!')).toBe('INVALID_OPERATION');
        expect(journal.read('t', owner, 'set-invalid-code')).toBeUndefined();
    });

    it('retains an explicit refusal while another operation is applying', () => {
        const { journal } = fixture();
        journal.accept('t', owner, request);
        journal.start('t', owner, operationId);
        const next = { ...request, operationId: 'set-while-busy' };
        expect(journal.accept('t', owner, next, () => 'BUSY')).toMatchObject({ state: 'rejected', code: 'BUSY' });
        journal.applied('t', owner, operationId, 4);
        expect(journal.accept('t', owner, next)).toMatchObject({ state: 'rejected', code: 'BUSY' });
    });

    it('starts and applies only from the owning runner and records the resulting revision', () => {
        const { journal, open } = fixture();
        // A second live owner on an empty DB simulates another runner; never re-open after a write.
        const other = open();
        journal.accept('t', owner, request);
        expect(journal.applied('t', owner, operationId, 4)).toBeUndefined();
        expect(journal.start('t', owner, operationId)).toMatchObject({ state: 'applying', seq: 2 });
        expect(journal.start('t', owner, operationId)).toBeUndefined();
        expect(other.applied('t', owner, operationId, 4)).toBeUndefined();
        expect(other.reject('t', owner, operationId, 'AGENT_SETTINGS_CONFLICT')).toBeUndefined();
        expect(journal.applied('t', owner, operationId, -1)).toBeUndefined();
        expect(journal.applied('t', owner, operationId, 4)).toMatchObject({ state: 'applied', seq: 3, settingsRevision: 4 });
        expect(journal.applied('t', owner, operationId, 5)).toBeUndefined();
        expect(journal.reject('t', owner, operationId, 'BUSY')).toBeUndefined();
        expect(journal.accept('t', owner, request)).toMatchObject({ state: 'applied', seq: 3, settingsRevision: 4 });
    });

    it('rejects from accepted or applying, and frees the thread for the next operation', () => {
        const { journal } = fixture();
        journal.accept('t', owner, request);
        journal.start('t', owner, operationId);
        expect(journal.reject('t', owner, operationId, 'MODEL_UNAVAILABLE')).toMatchObject({ state: 'rejected', seq: 3, code: 'MODEL_UNAVAILABLE' });
        const next = { ...request, operationId: 'set-next' };
        expect(journal.accept('t', owner, next)).toMatchObject({ state: 'accepted', seq: 1 });
        expect(journal.start('t', owner, 'set-next')).toMatchObject({ state: 'applying' });
        const final = { ...request, operationId: 'set-final' };
        expect(journal.accept('t', otherOwner, final)).toBe('BUSY');
    });

    it('recovers accepted as not_dispatched and applying as unknown after a restart', () => {
        const { journal, open } = fixture();
        journal.accept('t', owner, request);
        journal.accept('u', owner, { ...request, operationId: 'set-applying' });
        journal.start('u', owner, 'set-applying');
        journal.accept('v', owner, { ...request, operationId: 'set-applied' });
        journal.start('v', owner, 'set-applied');
        journal.applied('v', owner, 'set-applied', 2);
        const restarted = open();
        restarted.recoverInterrupted();
        expect(restarted.read('t', owner, operationId)).toMatchObject({ state: 'rejected', seq: 2, code: 'not_dispatched' });
        expect(restarted.read('u', owner, 'set-applying')).toMatchObject({ state: 'unknown', seq: 3, code: 'outcome_unknown' });
        expect(restarted.read('v', owner, 'set-applied')).toMatchObject({ state: 'applied', seq: 3, settingsRevision: 2 });
        expect(journal.applied('u', owner, 'set-applying', 3)).toBeUndefined();
        expect(restarted.reject('u', owner, 'set-applying', 'BUSY')).toBeUndefined();
    });

    it('bounds owner throughput per minute', () => {
        const { journal } = fixture({ ownerLimitPerMinute: 2 });
        journal.accept('t', owner, request);
        journal.start('t', owner, operationId);
        journal.applied('t', owner, operationId, 1);
        journal.accept('u', owner, { ...request, operationId: 'set-second' });
        expect(journal.accept('v', owner, { ...request, operationId: 'set-third' })).toBe('BUSY');
    });

    it('prunes only old settled receipts and keeps unclosed unknown records', () => {
        const { journal, open, advance } = fixture({ retentionMs: 5000 });
        journal.accept('t', owner, request);
        journal.start('t', owner, operationId);
        journal.applied('t', owner, operationId, 1);
        journal.accept('x', owner, { ...request, operationId: 'set-accepted' });
        journal.accept('y', owner, { ...request, operationId: 'set-applying' });
        journal.start('y', owner, 'set-applying');
        advance(10_000);
        const later = open();
        later.recoverInterrupted();
        expect(later.read('t', owner, operationId)).toBeUndefined();
        expect(later.read('x', owner, 'set-accepted')).toMatchObject({ state: 'rejected', code: 'not_dispatched' });
        expect(later.read('y', owner, 'set-applying')).toMatchObject({ state: 'unknown', code: 'outcome_unknown' });
        advance(1_000_000);
        const muchLater = open();
        expect(muchLater.read('y', owner, 'set-applying')).toMatchObject({ state: 'unknown', code: 'outcome_unknown' });
    });
});

describe('explicit recovery lifecycle', () => {
    it('opening another instance does not settle a live executor operation', () => {
        const { journal, open } = fixture();
        expect(journal.accept('t', owner, request)).toMatchObject({ state: 'accepted', seq: 1 });
        const second = open();
        expect(second.read('t', owner, operationId)).toMatchObject({ state: 'accepted', seq: 1 });
        expect(journal.start('t', owner, operationId)).toMatchObject({ state: 'applying', seq: 2 });
        expect(second.read('t', owner, operationId)).toMatchObject({ state: 'applying', seq: 2 });
        expect(second.applied('t', owner, operationId, 4)).toBeUndefined();
        expect(journal.applied('t', owner, operationId, 4)).toMatchObject({ state: 'applied', seq: 3, settingsRevision: 4 });
        expect(second.read('t', owner, operationId)).toMatchObject({ state: 'applied', seq: 3 });
    });
});
