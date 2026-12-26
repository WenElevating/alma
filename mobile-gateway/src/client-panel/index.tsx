// ZCode sidecar 的独立管理面板：把 client/ 的配对面板挂到浏览器，
// Owner RPC 走 fetch 直连本 sidecar 的 mobile.v1（owner Bearer）。
//
// 复用面：PairingStore（状态机）、createOwnerRemote（契约守卫）、RemotePanelPage
// （渲染）全部来自 client/，一字不改。这里只有两样新东西——
// ① FetchPairingGateway：包络 {type:'client-request', args} + {ok,value|error} 解包；
// ② /panel/session 引导：owner 令牌与手机可达入口由 sidecar 回环下发。
// 本页面只应从回环打开；LAN 代理只转发 /dsh-remote/，/panel 不可达。
import { createRoot } from 'react-dom/client';
import { createOwnerRemote } from '../client/remote.ts';
import { PairingStore } from '../client/store.ts';
import { RemotePanelPage } from '../client/view.tsx';

interface PanelSession {
    /** owner Bearer；只从回环的 /panel/session 下发。 */
    token: string;
    /** 手机能达的入口（可信入口就绪后是 https）；没有则手机转手动输入。 */
    endpoint?: string;
}

async function loadSession(): Promise<PanelSession> {
    const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
    if (ticket) history.replaceState(null, '', location.pathname);
    const response = await fetch(
        '/panel/session',
        ticket ? { method: 'POST', headers: { authorization: 'Bearer ' + ticket }, cache: 'no-store' } : { cache: 'no-store' }
    );
    if (!response.ok) throw new Error(`panel session unavailable: ${response.status}`);
    return (await response.json()) as PanelSession;
}

/** Owner RPC 的 fetch 载体：与 device-carrier 同一包络，错误归一成带 code 的 Error。 */
function createFetchGateway(session: PanelSession): { invoke(method: string, args: Record<string, unknown>): Promise<unknown> } {
    return {
        async invoke(method, args) {
            const response = await fetch(`/dsh-remote/api/mobile.v1/${method}`, {
                method: 'POST',
                headers: { authorization: `Bearer ${session.token}` },
                body: JSON.stringify({
                    type: 'client-request',
                    rpcId: `panel-${crypto.randomUUID()}`,
                    method: `mobile.v1/${method}`,
                    payload: { args },
                }),
            });
            const body = (await response.json().catch(() => null)) as {
                result?: { ok?: boolean; value?: unknown; error?: { code?: unknown; message?: unknown; details?: { code?: unknown } } };
            } | null;
            const result = body?.result;
            if (result === undefined) throw Object.assign(new Error(`panel rpc ${method}: transport failure`), { code: 'TRANSPORT' });
            if (result.ok === true) return result.value;
            const code =
                typeof result.error?.details?.code === 'string'
                    ? result.error.details.code
                    : typeof result.error?.code === 'string' && result.error.code !== 'mobile/error'
                      ? result.error.code
                      : 'INTERNAL_ERROR';
            throw Object.assign(new Error(typeof result.error?.message === 'string' ? result.error.message : code), { code });
        },
    };
}

const session = await loadSession();
const gateway = createFetchGateway(session);
const createStore = (): PairingStore =>
    new PairingStore({
        remote: createOwnerRemote(gateway),
        // 手机可达入口由 sidecar 给（可信入口的 https 地址）；没有就转手动输入。
        endpoint: () => session.endpoint,
    });
const root = document.getElementById('root');
if (root === null) throw new Error('#root missing');
createRoot(root).render(<RemotePanelPage createStore={createStore} />);
