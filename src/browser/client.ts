import { openDB } from 'idb';
import { commitment, exchangeKey, fromBase64, orderedFrames, secureChannel, validCredential, type SecureChannel } from './channel';
import {
  MAX_FRAME, MAX_HANDSHAKE_FRAME, MAX_WIRE_FRAME, PAIRING_TIMEOUT, PORTS, SOCKET_PATH, VERSION,
  allowedRequest, isScope, offered, uuid, validChoice, validTarget, wireRecord,
  type Choice, type Offer, type Outcome, type Request, type TrustStore,
} from './protocol';

export { PORTS } from './protocol';
export type { Choice, Offer, Target, TrustStore } from './protocol';

export interface Candidate {
  readonly offer: Offer;
  readonly port: number;
  readonly connected: boolean;
  close(): void;
  connect(choice: Choice, confirm: (comparison: string) => Promise<boolean>,
    handle: (request: Request) => Promise<Outcome>, closed: (manual?: boolean) => void): Promise<void>;
  disconnect(): void;
}

let database: ReturnType<typeof openDB> | undefined;
function trustDatabase() {
  database ??= openDB('overleaf-sync', 1, { upgrade(db) { db.createObjectStore('trust'); } })
    .catch((error) => { database = undefined; throw error; });
  return database;
}
const browserTrust: TrustStore = {
  async get(id) { return (await trustDatabase()).get('trust', id); },
  async store(id, secret) { await (await trustDatabase()).put('trust', secret, id); },
};
const unavailable = () => Error('连接未完成。请检查 Chrome 项目页及 VS Code，再重新连接。');

function readOffer(message: Record<string, unknown>, trusted: boolean): Offer {
  if (
    message.kind !== 'offer' || message.trusted !== trusted || !uuid(message.windowId) ||
    typeof message.label !== 'string' ||
    !message.label || message.label.length > 100 || /[\p{Cc}\p{Cf}/\\]/u.test(message.label) ||
    typeof message.manual !== 'boolean' || typeof message.paused !== 'boolean' ||
    (!trusted && (!message.manual || message.paused)) || (message.manual && message.paused) ||
    !Array.isArray(message.targets) || !message.targets.every(validTarget) ||
    (!trusted && message.targets.length > 0) ||
    !Array.isArray(message.allowedScopes) || !message.allowedScopes.length ||
    !message.allowedScopes.every(isScope)
  ) throw unavailable();
  return {
    windowId: message.windowId, label: message.label, manual: message.manual, paused: message.paused, trusted,
    targets: message.targets, allowedScopes: message.allowedScopes,
  };
}

/** A probe grants no access to a tab. Only the owner of an accepted candidate
 * selects the exact project/scope and supplies one scoped request handler. */
export function probe(port: number, store: TrustStore = browserTrust): Promise<Candidate | undefined> {
  if (!(PORTS as readonly number[]).includes(port)) return Promise.resolve(undefined);
  return new Promise((found) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + SOCKET_PATH);
    type Stage = 'hello' | 'key' | 'offer' | 'idle' | 'selection' | 'confirming' | 'grant' | 'accepting' | 'ready';
    let stage: Stage = 'hello';
    let timer = setTimeout(close, 3000);
    let key: Awaited<ReturnType<typeof exchangeKey>>;
    let challenge = '', secret: string | undefined, id: string | undefined;
    let channel: SecureChannel;
    let offer: Offer;
    let connection: {
      choice: Choice;
      confirm: (comparison: string) => Promise<boolean>;
      handle: (request: Request) => Promise<Outcome>;
      closed: (manual?: boolean) => void;
      resolve: () => void;
      reject: (error: Error) => void;
    } | undefined;
    let busy = false, manual = false, ended = false;
    function close() {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      ws.close();
      found(undefined);
      connection?.reject(unavailable());
      connection?.closed(manual);
    }
    function sendWire(wire: string) {
      if (ended || ws.readyState !== WebSocket.OPEN) throw unavailable();
      ws.send(wire);
    }
    function send(value: unknown) {
      return channel.send(value, sendWire, stage === 'ready' ? MAX_FRAME : MAX_HANDSHAKE_FRAME);
    }
    const receive = orderedFrames(async (wire) => {
      if (ended) return;
      if (stage === 'hello' || stage === 'key') {
        if (wire.length > 1024) throw unavailable();
        const message = wireRecord(JSON.parse(wire));
        if (stage === 'hello') {
          if (message.kind !== 'hello' || message.version !== VERSION ||
              (message.id !== undefined && !uuid(message.id))) throw unavailable();
          fromBase64(message.commitment, 32);
          challenge = message.commitment as string;
          id = message.id;
          const saved = id ? await store.get(id) : undefined;
          if (saved !== undefined && !validCredential(saved)) throw unavailable();
          secret = saved;
          key = await exchangeKey();
          stage = 'key';
          sendWire(JSON.stringify({ kind: 'key', version: VERSION, publicKey: key.publicKey,
            nonce: key.nonce, trusted: !!secret }));
          return;
        }
        if (message.kind !== 'key' || typeof message.publicKey !== 'string' || !validCredential(message.nonce) ||
            await commitment(message.publicKey, message.nonce) !== challenge) throw unavailable();
        channel = await secureChannel('chrome', key.privateKey, message.publicKey,
          [challenge, message.publicKey, message.nonce, key.publicKey, key.nonce, id ?? '', !!secret], secret);
        stage = 'offer';
        await send({ kind: 'probe' });
        return;
      }
      const message = wireRecord(await channel.receive(wire, stage === 'ready' ? MAX_FRAME : MAX_HANDSHAKE_FRAME));
      if (ended) return;
      if (stage === 'offer') {
        offer = readOffer(message, !!secret);
        secret = undefined;
        clearTimeout(timer);
        timer = setTimeout(close, PAIRING_TIMEOUT);
        stage = 'idle';
        found({
          offer, port, close,
          get connected() { return stage === 'ready' && !ended; },
          connect(choice, confirm, handle, closed) {
            if (ended || stage !== 'idle') return Promise.reject(unavailable());
            if (!validChoice(choice) || !offered(offer, choice)) {
              close();
              closed(false);
              return Promise.reject(unavailable());
            }
            return new Promise<void>((resolve, reject) => {
              connection = { choice: { site: choice.site, projectId: choice.projectId,
                scope: choice.scope, ...(choice.resume ? { resume: true } : {}) }, confirm, handle, closed, resolve, reject };
              stage = 'selection';
              clearTimeout(timer);
              timer = setTimeout(close, PAIRING_TIMEOUT);
              void send({ kind: 'select', choice: connection.choice }).catch(close);
            });
          },
          disconnect() {
            if (ended || stage !== 'ready' || manual) return;
            manual = true;
            timer = setTimeout(close, 1500);
            void send({ kind: 'disconnect' }).catch(close);
          },
        });
        return;
      }
      if (!connection) throw unavailable();
      const selected = connection;
      if (stage === 'selection' && message.kind === 'confirm') {
        stage = 'confirming';
        // An open confirmation dialog cannot block end-of-session handling.
        void (async () => {
          const accepted = !offer.manual || await selected.confirm(
            offer.trusted ? '' : await channel.comparison(selected.choice),
          );
          if (ended) return;
          if (!accepted) {
            await send({ kind: 'cancel' });
            close();
            return;
          }
          stage = 'grant';
          await send({ kind: 'approve' });
        })().catch(close);
        return;
      }
      if (stage === 'grant' && message.kind === 'grant') {
        const remember = offer.manual && !offer.trusted && selected.choice.scope === 'project';
        if (remember) {
          if (!uuid(message.id) || !validCredential(message.secret)) throw unavailable();
          await store.store(message.id, message.secret);
        } else if (message.id !== undefined || message.secret !== undefined) throw unavailable();
        stage = 'accepting';
        await send({ kind: 'accept' });
        return;
      }
      if (stage === 'accepting' && message.kind === 'connected') {
        clearTimeout(timer);
        stage = 'ready';
        selected.resolve();
        return;
      }
      if (stage !== 'ready') throw unavailable();
      if (message.kind === 'disconnect') {
        manual = true;
        await send({ kind: 'bye' });
        close();
        return;
      }
      if (message.kind === 'ping' && uuid(message.id)) {
        if (!manual) await send({ kind: 'pong', id: message.id });
        return;
      }
      if (manual || message.kind !== 'request' || busy || !uuid(message.id) ||
          !allowedRequest(selected.choice.scope, message.request)) throw unavailable();
      const request = message.request;
      busy = true;
      void (async () => {
        const result = await selected.handle(request);
        if (!ended && !manual) await send({ kind: 'result', id: message.id, result });
        busy = false;
      })().catch(close);
    }, close);
    ws.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || data.length > MAX_WIRE_FRAME) close();
      else receive(data);
    });
    ws.addEventListener('error', close);
    ws.addEventListener('close', close);
  });
}
