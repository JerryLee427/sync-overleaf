// The extension tab owns the socket. Closing it ends the session even if the
// event worker was suspended. No credential or draft goes into chrome.storage.
chrome.action.onClicked.addListener(async (tab) => {
  if (tab.id !== undefined) await chrome.tabs.create({ url: chrome.runtime.getURL('pair.html#' + tab.id) });
});
