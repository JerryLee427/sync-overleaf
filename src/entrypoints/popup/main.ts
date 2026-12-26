document.querySelector('#open-console')?.addEventListener('click', () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('sync.html') });
});
