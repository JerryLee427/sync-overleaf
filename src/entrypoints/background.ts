import { routeDiagnostic } from '../background';
export default defineBackground(() => {
  chrome.runtime.onMessage.addListener((input: unknown, sender, reply) => {
    void routeDiagnostic(input, sender, chrome.runtime.id,
      (id) => chrome.tabs.get(id),
      (id, message) => chrome.tabs.sendMessage(id, message, { frameId: 0 }),
    ).then(reply);
    return true;
  });
});
