import type React from 'react';

const POPUP_NAME = 'difit-link';

// Opens a link in one reusable popup window (centered, about 80% of the screen) instead of a
// new tab. Returns false when the browser blocked the popup.
export function openPopup(url: string): boolean {
  const width = Math.round(window.screen.availWidth * 0.8);
  const height = Math.round(window.screen.availHeight * 0.85);
  const left = Math.round((window.screen.availWidth - width) / 2);
  const top = Math.round((window.screen.availHeight - height) / 2);
  const popup = window.open(
    url,
    POPUP_NAME,
    `popup,width=${width},height=${height},left=${left},top=${top}`,
  );
  if (!popup) return false;
  popup.opener = null;
  popup.focus();
  return true;
}

// onClick for external <a> links: a plain click opens the popup; cmd/ctrl/shift/middle
// clicks keep the browser's usual tab or window behavior.
export function handlePopupLinkClick(event: React.MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  if (openPopup(event.currentTarget.href)) event.preventDefault();
}

// For a link only known after a request: opens the popup during the click (so the browser
// allows it), then points it at the URL. Returns a function taking the URL, or undefined on error.
export function openPopupLater(): (url: string | undefined) => void {
  const width = Math.round(window.screen.availWidth * 0.8);
  const height = Math.round(window.screen.availHeight * 0.85);
  const left = Math.round((window.screen.availWidth - width) / 2);
  const top = Math.round((window.screen.availHeight - height) / 2);
  const popup = window.open(
    'about:blank',
    POPUP_NAME,
    `popup,width=${width},height=${height},left=${left},top=${top}`,
  );
  return (url) => {
    if (!url) {
      popup?.close();
      return;
    }
    if (popup && !popup.closed) {
      popup.location.href = url;
      popup.focus();
    } else {
      window.open(url, '_blank', 'noopener');
    }
  };
}
