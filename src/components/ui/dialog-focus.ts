const focusable = 'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function dialogFocus(element: HTMLElement | null) {
  if (!element) return;
  const node = element;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const controls = () => Array.from(node.querySelectorAll<HTMLElement>(focusable)).filter(el => el.getClientRects().length && !el.closest('[inert]'));
  const focusFirst = () => (controls()[0] ?? node).focus();
  node.tabIndex = -1;
  if (!node.contains(document.activeElement)) focusFirst();
  function tab(event: KeyboardEvent) {
    if (event.key !== 'Tab') return;
    const list = controls();
    const first = list[0] ?? node;
    const last = list.at(-1) ?? node;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === node)) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    }
  }
  function contain(event: FocusEvent) {
    const dialogs = document.querySelectorAll('[aria-modal="true"],dialog[open]');
    if (!node.closest('[inert]') && dialogs[dialogs.length-1] === node && event.target instanceof Node && !node.contains(event.target)) focusFirst();
  }
  node.addEventListener('keydown', tab);
  document.addEventListener('focusin', contain);
  return () => {
    node.removeEventListener('keydown',tab);
    document.removeEventListener('focusin',contain);
    if (opener?.isConnected && (document.activeElement === document.body || node.contains(document.activeElement))) opener.focus();
  };
}
