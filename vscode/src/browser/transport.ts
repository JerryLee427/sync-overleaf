import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  commitment, credential, exchangeKey, orderedFrames, secureChannel, validCredential, type SecureChannel,
} from '../../../src/browser/channel';
import {
  EXTENSION_ID, MAX_FRAME, MAX_HANDSHAKE_FRAME, MAX_WIRE_FRAME, PAIRING_TIMEOUT, PORTS, SOCKET_PATH, VERSION,
  HEALTH_PATH, HEALTH_VERSION_HEADER, allowedRequest, isScope, offered, uuid,
  validChoice, validTarget, validPage, validFile, objectId, wireRecord,
  type Choice, type Offer, type Outcome, type Request, type Scope, type Target, type TrustStore,
} from '../../../src/browser/protocol';

const disconnected = () => Error('浏览器已断开或文件已切换。若已写入，请先核对，勿重复发送。');
const trustPrefix = 'overleaf-sync.browser.v7.';
type Trust = { id: string; secret: string };
type Waiter = { id: string; finish: (value?: Outcome) => void };
type Options = {
  label: string;
  manual: boolean;
  paused?: boolean;
  targets: Target[];
  store: TrustStore;
  trustKey: string;
  confirm: (choice: Choice, comparison: string) => Promise<boolean>;
  onComparison?: (comparison?: string) => void;
};

async function loadTrust(store: TrustStore, trustKey: string): Promise<Trust | undefined> {
  const record = await store.get(trustPrefix + trustKey);
  if (!record) return;
  try {
    const { id, secret } = wireRecord(JSON.parse(record));
    if (uuid(id) && validCredential(secret)) return { id, secret };
  } catch { /* An invalid entry requires new manual authorization. */ }
}

export async function hasBrowserTrust(store: TrustStore, trustKey: string) {
  return !!await loadTrust(store, trustKey);
}

function validateOutcome(value: unknown, choice: Choice): Outcome {
  const result = wireRecord(value) as Outcome;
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
  if (
    (result.kind === 'page' && result.snapshot.projectId !== choice.projectId) ||
    ((result.kind === 'tree' || result.kind === 'asset-tree') && result.projectId !== choice.projectId)
  ) throw disconnected();
  return result;
}

// A listener grants one live session. Reconnecting always starts a new
// listener after the binding owner has reassessed the workspace and project.
export async function listen(
  ready: () => void,
  closed: (old?: boolean, manualDisconnect?: boolean) => void,
  allowedScopes: readonly Scope[],
  options: Options,
) {
  const { manual, store, trustKey, confirm } = options;
  const paused = options.paused === true;
  if (!allowedScopes.length || !allowedScopes.every(isScope) || (manual && paused) ||
      !options.targets.every(validTarget) || (!manual && !options.targets.length))
    throw Error('连接范围无效。');
  const trust = await loadTrust(store, trustKey);
  if (!manual && !trust) throw Error('请先确认浏览器连接。');
  const scopes = [...new Set(allowedScopes)];
  const targets = options.targets.map(({ site, projectId }) => ({ site, projectId }));
  const label = options.label.replace(/[\p{Cc}\p{Cf}/\\]/gu, '').slice(0, 100).trim() || 'VS Code';
  const chromeOrigin = 'chrome-extension://' + EXTENSION_ID;
  const windowId = randomUUID();
  const http = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
    if (ended || socket || req.method !== 'HEAD' || req.url !== HEALTH_PATH ||
        req.headers.host !== '127.0.0.1:' + port || req.headers.origin !== chromeOrigin) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(204, {
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': chromeOrigin,
      'Access-Control-Expose-Headers': HEALTH_VERSION_HEADER,
      [HEALTH_VERSION_HEADER]: String(VERSION),
    }).end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_FRAME, perMessageDeflate: false });
  let chosen: Choice | undefined, socket: WebSocket | undefined, channel: SecureChannel | undefined;
  let waiter: Waiter | undefined, approval: WebSocket | undefined, comparing: WebSocket | undefined;
  let ping: string | undefined;
  let ended = false, manualDisconnect = false, port = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let closing: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  http.maxConnections = 12;
  http.setTimeout(6000, (s) => s.destroy());

  function dispose() {
    if (ended) return;
    ended = true;
    clearTimeout(expiry);
    clearTimeout(closing);
    clearInterval(heartbeat);
    waiter?.finish();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    http.close();
    http.closeAllConnections();
    closed(false, manualDisconnect);
  }

  http.on('upgrade', (req, stream, head) => {
    if (
      ended || socket || wss.clients.size >= 10 ||
      req.url !== SOCKET_PATH ||
      req.headers.host !== '127.0.0.1:' + port ||
      req.headers.origin !== chromeOrigin
    ) return stream.destroy();
    wss.handleUpgrade(req, stream, head, (ws) => {
      let stage: 'key' | 'probe' | 'select' | 'approve' | 'confirming' | 'accept' | 'ready' = 'key';
      let timeout = setTimeout(cancel, 4000);
      let key: Awaited<ReturnType<typeof exchangeKey>>;
      let challenge = '', trusted = false;
      let secure: SecureChannel;
      let selected: Choice;
      let grant: Trust | undefined;
      let comparison = '';
      function cancel() { ws.terminate(); }
      function insist() {
        if (ended || ws.readyState !== WebSocket.OPEN || (socket && ws !== socket)) throw disconnected();
      }
      function sendWire(wire: string) {
        insist();
        ws.send(wire, (error) => { if (error) cancel(); });
      }
      function send(value: unknown) {
        return secure.send(value, sendWire, stage === 'ready' ? MAX_FRAME : MAX_HANDSHAKE_FRAME);
      }
      ws.on('close', () => {
        clearTimeout(timeout);
        if (approval === ws) approval = undefined;
        if (comparing === ws) {
          comparing = undefined;
          options.onComparison?.();
        }
        if (ws === socket) dispose();
      });
      ws.on('error', cancel);
      const receive = orderedFrames(async (value) => {
        insist();
        if (stage === 'key') {
          if (!challenge || value.length > 1024) throw disconnected();
          const message = wireRecord(JSON.parse(value));
          if (message.kind !== 'key' || message.version !== VERSION ||
              typeof message.publicKey !== 'string' || !validCredential(message.nonce) ||
              typeof message.trusted !== 'boolean') throw disconnected();
          trusted = message.trusted;
          if (trusted ? !trust : !manual) throw disconnected();
          secure = await secureChannel('code', key.privateKey, message.publicKey,
            [challenge, key.publicKey, key.nonce, message.publicKey, message.nonce, trust?.id ?? '', trusted],
            trusted ? trust?.secret : undefined);
          stage = 'probe';
          sendWire(JSON.stringify({ kind: 'key', publicKey: key.publicKey, nonce: key.nonce }));
          return;
        }
        const message = wireRecord(await secure.receive(value, stage === 'ready' ? MAX_FRAME : MAX_HANDSHAKE_FRAME));
        insist();
        if (stage === 'probe' && message.kind === 'probe') {
          stage = 'select';
          clearTimeout(timeout);
          timeout = setTimeout(cancel, PAIRING_TIMEOUT);
          await send({
            kind: 'offer', windowId, label, manual, paused, trusted, targets: trusted ? targets : [], allowedScopes: scopes,
          });
          return;
        }
        if (stage === 'select' && message.kind === 'select' && validChoice(message.choice)) {
          const choice = message.choice;
          const offer: Offer = { windowId, label, manual, paused, trusted, targets, allowedScopes: scopes };
          if (!offered(offer, choice)) throw disconnected();
          selected = { site: choice.site, projectId: choice.projectId, scope: choice.scope,
            ...(choice.resume ? { resume: true } : {}) };
          if (manual && !trusted) {
            if (comparing) throw disconnected();
            comparing = ws;
            comparison = await secure.comparison(selected);
            insist();
            options.onComparison?.(comparison);
          }
          stage = 'approve';
          await send({ kind: 'confirm' });
          return;
        }
        if (stage === 'approve' && message.kind === 'cancel') {
          // An untrusted candidate can abandon only its own request.
          if (manual && trusted) dispose(); else cancel();
          return;
        }
        if (stage === 'approve' && message.kind === 'approve' && !approval) {
          approval = ws;
          stage = 'confirming';
          void (async () => {
            const accepted = await confirm(selected, comparison);
            insist();
            if (!accepted) {
              if (manual) dispose(); else cancel();
              return;
            }
            if (manual && !trusted && selected.scope === 'project')
              grant = { id: randomUUID(), secret: credential() };
            stage = 'accept';
            await send({ kind: 'grant', ...grant });
          })().catch(cancel);
          return;
        }
        if (stage === 'accept' && message.kind === 'accept' && approval === ws) {
          if (grant) await store.store(trustPrefix + trustKey, JSON.stringify(grant));
          insist();
          clearTimeout(timeout);
          clearTimeout(expiry);
          chosen = selected;
          socket = ws;
          channel = secure;
          if (comparing === ws) {
            comparing = undefined;
            options.onComparison?.();
          }
          stage = 'ready';
          for (const other of wss.clients) if (other !== ws) other.terminate();
          await send({ kind: 'connected' });
          insist();
          heartbeat = setInterval(() => {
            if (manualDisconnect) return;
            if (ping) { dispose(); return; }
            ping = randomUUID();
            void send({ kind: 'ping', id: ping }).catch(dispose);
          }, 15_000);
          ready();
          return;
        }
        if (stage !== 'ready') throw disconnected();
        if (message.kind === 'disconnect' || (message.kind === 'bye' && manualDisconnect)) {
          manualDisconnect = true;
          dispose();
          return;
        }
        if (message.kind === 'pong' && ping !== undefined && message.id === ping) {
          ping = undefined;
          return;
        }
        if (manualDisconnect || message.kind !== 'result' || !waiter || message.id !== waiter.id)
          throw disconnected();
        waiter.finish(validateOutcome(message.result, selected));
      }, cancel);
      ws.on('message', (data, binary) => {
        if (binary || !Buffer.isBuffer(data) || data.length > MAX_WIRE_FRAME) cancel();
        else receive(data.toString());
      });
      void (async () => {
        key = await exchangeKey();
        challenge = await commitment(key.publicKey, key.nonce);
        sendWire(JSON.stringify({ kind: 'hello', version: VERSION, commitment: challenge, id: trust?.id }));
      })().catch(cancel);
    });
  });
  for (const candidate of PORTS) {
    const available = await new Promise<boolean>((resolve, reject) => {
      const listening = () => { http.off('error', failure); resolve(true); };
      const failure = (error: NodeJS.ErrnoException) => {
        http.off('listening', listening);
        if (error.code === 'EADDRINUSE') resolve(false);
        else reject(error);
      };
      http.once('error', failure);
      http.once('listening', listening);
      http.listen(candidate, '127.0.0.1');
    });
    if (available) { port = candidate; break; }
  }
  if (!port) throw Error('本机连接端口已被占用，请关闭不再使用的 VS Code 窗口再重试。');
  if (manual) expiry = setTimeout(dispose, PAIRING_TIMEOUT);

  function request(request: Request) {
    const ws = socket, secure = channel;
    if (ended || manualDisconnect || !ws || ws.readyState !== WebSocket.OPEN || !secure || !chosen)
      throw disconnected();
    if (!allowedRequest(chosen.scope, request))
      throw Error('当前连接仅允许操作网页中选定的单个文件。');
    if (waiter) throw Error('正在核对浏览器，稍后再试。');
    const id = randomUUID();
    return new Promise<Outcome>((resolve, reject) => {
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
      void secure.send({ kind: 'request', id, request }, (wire) => {
        if (ended || manualDisconnect || ws.readyState !== WebSocket.OPEN) throw disconnected();
        ws.send(wire, (error) => { if (error) dispose(); });
      }, MAX_FRAME).catch(dispose);
    });
  }
  return {
    port, request, dispose,
    disconnect() {
      const ws = socket;
      manualDisconnect = true;
      if (ended || !channel || !ws) { dispose(); return; }
      waiter?.finish();
      closing = setTimeout(dispose, 1500);
      void channel.send({ kind: 'disconnect' }, (wire) => ws.send(wire), MAX_FRAME).catch(dispose);
    },
    get connected() { return !!socket && !ended && !manualDisconnect; },
    get site() { return chosen?.site; },
    get projectId() { return chosen?.projectId; },
    get scope() { return chosen?.scope; },
  };
}
export type Link = Awaited<ReturnType<typeof listen>>;
