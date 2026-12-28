/**
 * Alma 映射：ZCode ACP 的权限模式（build/guarded/plan/yolo）转成手机可读的权限项。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { toPermissionCatalog } from '../src/integrations/alma/mapping/session.ts';

test('ZCode ACP 会话模式映射为中文权限预设', () => {
    assert.deepEqual(toPermissionCatalog(['build', 'guarded', 'plan', 'yolo']).options, [
        { value: 'build', name: '修改前询问' },
        { value: 'guarded', name: '自主执行' },
        { value: 'plan', name: '仅规划' },
        { value: 'yolo', name: '完全权限' },
    ]);
});

test('Codex ACP 会话模式映射为中文权限预设', () => {
    assert.deepEqual(toPermissionCatalog(['read-only', 'workspace-write', 'agent', 'agent-full-access', 'external-sandbox']).options, [
        { value: 'read-only', name: '仅可查看' },
        { value: 'workspace-write', name: '工作区内修改' },
        { value: 'agent', name: '自动审查' },
        { value: 'agent-full-access', name: '完全权限' },
        { value: 'external-sandbox', name: '宿主沙箱' },
    ]);
});
