export interface ApprovalCard {
    approval_id: string;
    session_id: string;
    tool_name: string;
    call_id?: string;
    version: string;
    action_hash: string | null;
    expires_at: number;
    summary: string;
    can_allow: boolean;
}
export interface ApprovalDecision {
    command_id: string;
    session_id: string;
    approval_id: string;
    version: string;
    /** 不可绑定的卡片为 null；旧客户端省略该键时宿主同样按 null 处理。 */
    action_hash: string | null;
    decision: 'allow_once' | 'deny';
}
