// FORK 2026-12-20 (bug app-link-stopped-as-leave): where a page or a file of ours opens, in a browser and in the app.
//
// A browser has tabs, so it opens there. The Jarvis phone app's WebView has one window (TinkerScreen.kt
// setSupportMultipleWindows(false)): window.open() and a target=_blank link load in the Tinker page itself, where the
// leave guard stops them. In the app our own pages therefore open over the chat, in the reader layer that 📄 and Zen
// Mail already use; the phone's Back closes it and the chat was never left. Other sites go to the phone's browser
// (TinkerScreen.kt shouldOverrideUrlLoading), so they keep window.open.
//
// Links (<a>) need nothing from here: leave-guard.ts sends them to the same layer. Code that opens a page itself uses
// these functions in place of window.open (own-page.test.ts holds the rule).
// Changes when: the app learns to open a second window (onCreateWindow).
import { showPageOver } from "./phone/pdf-reader.js";

/** The page runs in the app's one-window WebView. */
export function inOneWindowApp(win: Window = window): boolean {
  return /\bJarvisApp\//.test(win.navigator?.userAgent ?? "");
}

function ours(url: string, win: Window): boolean {
  try {
    return new URL(url, win.location.href).origin === win.location.origin; // a blob: URL carries its page's origin
  } catch {
    return false;
  }
}

/** Open an address without leaving the chat. */
export function openInNewTab(url: string, win: Window = window): void {
  if (inOneWindowApp(win) && ours(url, win)) showPageOver(url, win.document);
  else win.open(url, "_blank", "noopener");
}

/** A tab for a file that is still being read: opened inside the click, since one opened after an await is blocked.
 *  null in the app, where a "new" window is the page itself and closing or steering it would hit the chat. */
export function claimTab(win: Window = window): Window | null {
  if (inOneWindowApp(win)) return null;
  const tab = win.open("", "_blank");
  if (tab) tab.opener = null;
  return tab;
}

/** Show the file (a blob: URL) in the tab claimed for it. */
export function showInTab(tab: Window | null, url: string, win: Window = window): void {
  if (tab) tab.location.href = url;
  else if (inOneWindowApp(win)) showPageOver(url, win.document);
  else win.open(url, "_blank");
}
