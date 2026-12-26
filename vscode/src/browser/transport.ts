import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  EXTENSION_ID,
  MAX_FRAME,
  SOCKET_PATH,
  SITE,
  allowedSite,
  transcript,
  uuid,
  validPage,
  validFile,
  objectId,
  type Outcome,
  type Request,
  type Scope,
} from '../../../src/browser/protocol';

const disconnected = () => Error('浏览器已断开或文件已切换，请重新配对。若已写入，请先核对，勿重复发送。');
type Waiter = { id: string; finish: (value?: Outcome) => void };

// One listener, one successful handshake, one in-flight request. No inbound
// command channel, reconnect, message queue or retry of a write.
export async function listen(ready: () => void, closed: (old?: boolean) => void, allowedScopes: readonly Scope[] = ['project', 'single']) {
  if (!allowedScopes.length || allowedScopes.some((scope) => scope !== 'project' && scope !== 'single'))
    throw Error('连接范围无效。');
  const http = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (_req, res) =>
    res.writeHead(404).end(),
  );
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  const secret = randomBytes(32).toString('hex');
  let socket: WebSocket | undefined, waiter: Waiter | undefined;
  let authenticatedSite: string | undefined;
  let authenticatedScope: Scope | undefined;
  let outdated = false;
  let ended = false,
    alive = false;
  http.maxConnections = 8;
  http.setTimeout(6000, (s) => s.destroy());
  const port = await new Promise<number>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      const addr = http.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(Error('无法启动本机连接。'));
    });
  });
  const expiry = setTimeout(dispose, 120_000);
  const heartbeat = setInterval(() => {
    if (!socket) return;
    if (!alive) {
      dispose();
      return;
    }
    alive = false;
    socket.ping();
  }, 15_000);
  function dispose() {
    if (ended) return;
    ended = true;
    clearTimeout(expiry);
    clearInterval(heartbeat);
    waiter?.finish();
    for (const s of wss.clients) s.terminate();
    wss.close();
    http.close();
    http.closeAllConnections();
    closed(outdated);
  }
  http.on('upgrade', (req, stream, head) => {
    if (
      ended ||
      socket ||
      req.url !== SOCKET_PATH ||
      req.headers.host !== '127.0.0.1:' + port ||
      req.headers.origin !== 'chrome-extension://' + EXTENSION_ID
    )
      return stream.destroy();
    wss.handleUpgrade(req, stream, head, (ws) => {
      const a = randomUUID();
      let b = '';
      let peerSite: string | undefined;
      let peerScope: Scope | undefined;
      const timeout = setTimeout(() => ws.terminate(), 7000);
      ws.on('close', () => {
        clearTimeout(timeout);
        if (ws === socket) dispose();
      });
      ws.on('error', () => ws.terminate());
      ws.on('pong', () => {
        if (ws === socket) alive = true;
      });
      ws.on('message', (bytes, binary) => {
        try {
          if (ended || binary || (ws !== socket && (!Buffer.isBuffer(bytes) || bytes.length > 1024)))
            throw disconnected();
          const msg = JSON.parse(bytes.toString());
          if (ws === socket) {
            if (!waiter || msg.id !== waiter.id) throw disconnected();
            const result = msg.result as Outcome;
            if (result.kind === 'page') {
              if (
                !validPage(result.snapshot) ||
                !['match', 'different', 'unavailable'].includes(result.snapshot.server)
              )
                throw disconnected();
            } else if (result.kind === 'tree') {
              if (
                !objectId(result.projectId) ||
                !Array.isArray(result.files) ||
                result.files.length > 10000 ||
                !result.files.every(validFile) ||
                !Number.isSafeInteger(result.excluded)
              )
                throw disconnected();
            } else if (result.kind === 'copy') {
              if (
                !validFile(result.file) ||
                typeof result.text !== 'string' ||
                result.text.length > 262144 ||
                typeof result.issue !== 'string' ||
                result.issue.length > 200
              )
                throw disconnected();
            } else if (result.kind === 'paused') {
              if (typeof result.reason !== 'string' || result.reason.length > 200) throw disconnected();
            } else if (result.kind === 'asset-tree') {
              if (!objectId(result.projectId) || !Array.isArray(result.files) || result.files.length > 10000 ||
                  !result.files.every(f => typeof f.path === 'string' && f.path.length <= 4096 &&
                    typeof f.version === 'string' && f.version.length <= 200 &&
                    (f.size === undefined || Number.isSafeInteger(f.size) && f.size >= 0)) ||
                  !Array.isArray(result.folders) || result.folders.length > 10000 ||
                  !result.folders.every(f => typeof f === 'string' && f.length <= 4096)) throw disconnected();
            } else if (result.kind === 'asset-opened') {
              if (!uuid(result.id) || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > 50 * 1024 * 1024) throw disconnected();
            } else if (result.kind === 'asset-data') {
              if (!uuid(result.id) || !Number.isSafeInteger(result.offset) || result.offset < 0 ||
                  typeof result.data !== 'string' || result.data.length > 262144 ||
                  !/^[A-Za-z0-9+/]*={0,2}$/.test(result.data) || typeof result.done !== 'boolean') throw disconnected();
            } else if (result.kind === 'asset-started') {
              if (!uuid(result.id)) throw disconnected();
            } else if (result.kind === 'asset-error') {
              if (typeof result.reason !== 'string' || result.reason.length > 200 ||
                  (result.uncertain !== undefined && typeof result.uncertain !== 'boolean')) throw disconnected();
            } else if (!['ok', 'stale', 'submitted', 'uncertain'].includes(result.kind)) throw disconnected();
            waiter.finish(result);
          } else if (socket) throw disconnected();
          else if (!b) {
            if (!uuid(msg.b) || typeof msg.proof !== 'string') throw disconnected();
            const site = msg.site === undefined ? SITE : msg.site;
            if (!allowedSite(site)) throw disconnected();
            const scope = msg.scope;
            if ((scope !== 'project' && scope !== 'single') || !allowedScopes.includes(scope)) throw disconnected();
            b = msg.b;
            const mac = (role: 'chrome' | 'code') =>
              createHmac('sha256', secret)
                .update(transcript(role, a, b, site, scope))
                .digest();
            if (!timingSafeEqual(mac('chrome'), Buffer.from(msg.proof, 'base64'))) throw disconnected();
            peerSite = site;
            peerScope = scope;
            ws.send(JSON.stringify({ proof: mac('code').toString('base64') }));
          } else {
            if (msg.ready !== b) throw disconnected();
            if (!peerSite || !peerScope) throw disconnected();
            if (msg.version !== 6) {
              outdated = true;
              dispose();
              return;
            }
            clearTimeout(expiry);
            clearTimeout(timeout);
            authenticatedSite = peerSite;
            authenticatedScope = peerScope;
            socket = ws;
            alive = true;
            http.close();
            for (const other of wss.clients) if (other !== ws) other.terminate();
            ready();
          }
        } catch {
          ws.terminate();
        }
      });
      ws.send(JSON.stringify({ hello: a, version: 6, allowedScopes }));
    });
  });
  function request(request: Request) {
    const ws = socket;
    if (ended || !ws || ws.readyState !== WebSocket.OPEN) throw disconnected();
    if (authenticatedScope === 'single' && request.kind !== 'read' && request.kind !== 'apply')
      throw Error('当前连接仅允许操作网页中选定的单个文件。');
    if (waiter) throw Error('正在核对浏览器，稍后再试。');
    const id = randomUUID(),
      raw = JSON.stringify({ id, request });
    if (Buffer.byteLength(raw) > MAX_FRAME) throw Error('消息超过限制。');
    return new Promise<Outcome>((resolve, reject) => {
      // A large upload plus read-only confirmation can take longer than a text
      // operation. Timing out does not trigger another write.
      const timer = setTimeout(dispose, request.kind === 'asset-commit' ? 120_000 : 32_000);
      waiter = {
        id,
        finish(value) {
          clearTimeout(timer);
          waiter = undefined;
          if (value) resolve(value);
          else reject(disconnected());
        },
      };
      ws.send(raw, (err) => {
        if (err) dispose();
      });
    });
  }
  return {
    code: 'OL1-' + port + '-' + secret,
    request,
    dispose,
    get connected() {
      return !!socket && !ended;
    },
    get site() {
      return authenticatedSite;
    },
    get scope() {
      return authenticatedScope;
    },
  };
}
export type Link = Omit<Awaited<ReturnType<typeof listen>>, 'site'> & { readonly site?: string };
