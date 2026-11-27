/**
 * URLs where the user annotates live pages: a regular web page or the extension demo page (FR-008).
 * Only this single demo file is allowed; other extension pages (popup, editor, guide) do not pass.
 * The model does not know its own extension ID, so it validates the shape while the background
 * script decides which exact address may be opened.
 */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const DEMO_URL = /^chrome-extension:\/\/[a-p]{32}\/demo\.html(?:[?#]|$)/;
const WEB_PAGE = /^https?:\/\//;

export const isExtensionOrigin = (origin: string): boolean => EXTENSION_ORIGIN.test(origin);
export const isWebPage = (url: string): boolean => WEB_PAGE.test(url);
export const isWorkableUrl = (url: string): boolean => WEB_PAGE.test(url) || DEMO_URL.test(url);
