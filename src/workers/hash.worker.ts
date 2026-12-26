import { sha256Blob } from './hash';

const context = self as unknown as {
  onmessage: ((event: MessageEvent<{ id: number; blob: Blob }>) => void) | null;
  postMessage(message: unknown): void;
};
context.onmessage = (event) => {
  const { id, blob } = event.data;
  if (!Number.isSafeInteger(id) || !(blob instanceof Blob)) return;
  void sha256Blob(blob).then(
    (sha256) => context.postMessage({ id, sha256 }),
    () => context.postMessage({ id, error: 'Hash computation failed' }),
  );
};
