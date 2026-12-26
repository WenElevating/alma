// Local-only Android interoperability fixture. Pair only the isolated test application.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { RelayE2EResponder } from '../electron/relay-e2e-responder';

const code = randomBytes(32).toString('base64url');
const thread = { id: 'thread-lab', workspaceId: 'p', title: 'Android 联调', model: 'acp:lab', isGenerating: false };
const messages: unknown[] = [{ id: 'r1', threadId: thread.id, message: { id: 'm1', role: 'assistant', parts: [{ type: 'text', text: '已连接测试桌面' }] } }];
const api = createServer(async (req, res) => {
    const path = req.url?.split('?')[0];
    res.setHeader('content-type', 'application/json');
    switch (path) {
        case '/api/health':
            return res.end(JSON.stringify({ status: 'ok', deviceId: 'a11a000000001111', name: '测试电脑' }));
        case '/api/models':
            return res.end(JSON.stringify({ data: [{ providerId: 'acp', providerName: 'ACP', id: 'lab', name: 'Lab Agent' }] }));
        case '/api/workspaces':
            return res.end(JSON.stringify([{ id: 'p', name: '示例项目', path: '/project' }]));
        case '/api/threads':
            return res.end(JSON.stringify(req.method === 'POST' ? thread : [thread]));
        case '/api/threads/thread-lab':
            return res.end(JSON.stringify({ ...thread, messages, messagesOffset: 0 }));
        default:
            res.writeHead(404).end();
    }
});
const local = new WebSocketServer({ server: api, path: '/ws/threads' });
local.on('connection', socket => {
    socket.on('message', bytes => {
        const frame = JSON.parse(bytes.toString());
        const send = (type: string, data: unknown) => socket.send(JSON.stringify({ type, data }));
        if (frame.type === 'generate_response') {
            const row = { id: 'r2', threadId: thread.id, message: { ...frame.data.userMessage, id: 'm2' }, metadata: frame.data.userMessageMetadata };
            messages.push(row);
            send('message_added', row);
            thread.isGenerating = true;
            send('thread_generating', thread);
            const answer = { id: 'r3', threadId: thread.id, message: { id: 'm3', role: 'assistant', parts: [{ type: 'text', text: '流式' }] } };
            send('message_added', answer);
            send('message_delta', { threadId: thread.id, messageId: 'r3', deltas: [{ type: 'text_append', partType: 'text', partIndex: 0, text: '回复' }] });
            answer.message.parts[0].text += '回复';
            messages.push(answer);
        } else if (frame.type === 'stop_generation') {
            thread.isGenerating = false;
            send('generation_stopped', { threadId: thread.id });
        }
    });
});
api.listen(0, '127.0.0.1', () => {
    const addr = api.address();
    if (!addr || typeof addr === 'string') throw new Error('no test port');
    const host = createServer((req, res) => {
        if (req.url === '/fixture') return res.end(code);
        res.writeHead(404).end();
    });
    const sockets = new WebSocketServer({ server: host, path: '/__alma_e2e__' });
    sockets.on('connection', socket => {
        const responder = new RelayE2EResponder({
            code,
            localPort: addr.port,
            send: value => socket.send(value),
            onError: () => socket.close(),
        });
        socket.on('message', (data, binary) => responder.onMessage(binary ? new Uint8Array(data as Buffer) : data.toString()));
        socket.on('close', () => responder.destroy());
    });
    host.listen(29671, '127.0.0.1', () => console.log('Android fixture ready'));
});
