async function openLibrary() {
  const ticket = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (window !== window.top || !/^[\w-]{43}$/.test(ticket)) throw new Error();
  const response = await fetch('/authorize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }), cache: 'no-store', redirect: 'error', credentials: 'omit',
  });
  if (!response.ok) throw new Error();
  const { session, documentUrl } = await response.json();
  const url = new URL(documentUrl);
  const local = ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (!local || url.protocol !== 'http:' || url.pathname !== '/' || url.origin === location.origin ||
      url.username || url.password || url.search || url.hash || !/^[\w-]{43}$/.test(session)) throw new Error();
  try {
    sessionStorage.setItem('crossnote.ssh.session', session);
  } catch {
    // Browsers that disable session storage can still use SSH password login.
  }
  location.replace(url.href);
}

openLibrary().catch(() => {
  document.querySelector('[role="status"]').textContent =
    '打开链接已失效。请从管理窗口重新打开文档库，或直接访问文档库并在终端标签中输入 SSH 密码。';
});
