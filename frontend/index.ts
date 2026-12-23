/**
 * Steam Linux Transparency — Millennium plugin frontend.
 *
 * Steam creates every desktop window (main window, Settings, Friends List,
 * menus, modals, chat windows) by calling `window.open()` on a URL that
 * carries `?createflags=<Steam WindowFlags>`. Those flags decide whether CEF
 * gets an ARGB surface it can paint alpha into, which is what makes per-pixel
 * transparency possible.
 *
 *   WindowFlags.Composited              = 1 << 22 = 4194304
 *   WindowFlags.TransparentParentWindow = 1 << 8  = 256
 *
 * The flags are always *added* to the set Steam asked for, never replaced:
 * Steam's own bits carry the window type and focus behaviour, and dropping
 * them turns menus into opaque, resizable toplevels that tiling window
 * managers (karousel and friends) then try to tile.
 *
 * This frontend runs in Millennium's shared JS context, which is the context
 * that creates the main window. Child windows are created from the main
 * window's own JS context, so the hook is also installed into every popup's
 * window object, and into new ones as they appear.
 */

declare const g_PopupManager: any;

const WANT_FLAGS = (1 << 22) | (1 << 8);

/**
 * Toasts and in-game/VR overlays are composited by their host surface; forcing
 * transparency on them breaks them. These are Steam's own popup names.
 */
const SKIP_WINDOW_NAME = /^(notificationtoasts_|desktopoverlay_|gamepadoverlay|overlay_|vr_|RemoteVideo|VRNotification|contextmenu_)/i;

/** Windows whose background layers we make translucent: dialogs and lists. */
const DIALOG_WINDOW = /MillenniumWindow_(Settings|FriendsList)|ModalDialog|FriendsList/i;

/**
 * Context menus keep their own ARGB surface, but the glass theme tints them at
 * 20% — invisible when the compositor does not blur behind menus. `0` leaves
 * the theme value untouched.
 */
const MENU_WINDOW = /MillenniumWindow_ContextMenu|ContextMenuPopupBody|ContextMenuPopup/i;
const MENU_MIN_ALPHA = 0.38;

interface KlassState {
	glass?: boolean;
	lightness?: number;
	light?: boolean;
	palette?: Record<string, string>;
}

type AnyWindow = Window & typeof globalThis & Record<string, any>;

// Klass writes these files on every mode/theme switch. When present their CSS
// owns the Steam surfaces (Glass'd or opaque, following the lightness slider);
// the old inline transparency shaping stays as the fallback without Klass.
let klassState: KlassState | null = null;
let klassCss = '';
const trackedDocuments = new Set<Document>();
const trackedWindows = new Set<AnyWindow>();
const forcedInline = new Map<HTMLElement, { value: string; priority: string }>();
const hookToken = {};
let styleCounter = 0;
const styleOrderObservers = new WeakMap<Document, { root: Element; observer: MutationObserver }>();

function forceBackground(element: HTMLElement | null | undefined, value: string) {
	if (!element) return;
	if (!forcedInline.has(element)) {
		forcedInline.set(element, {
			value: element.style.getPropertyValue('background-color'),
			priority: element.style.getPropertyPriority('background-color'),
		});
	}
	element.style.setProperty('background-color', value, 'important');
}

function clearForcedInlineStyles(doc?: Document) {
	for (const [element, previous] of forcedInline) {
		if (doc && element.ownerDocument !== doc) continue;
		if (previous.value) element.style.setProperty('background-color', previous.value, previous.priority || '');
		else element.style.removeProperty('background-color');
		forcedInline.delete(element);
	}
}

function applyKlassDocument(doc: Document) {
	if (!doc || !doc.documentElement) return;
	const existing = doc.getElementById('stlt-klass-theme');
	if (!klassCss) {
		existing?.remove();
		return;
	}
	// Re-create the node with unique content every time. Popups are built with
	// document.write while Millennium injects its own <style>, and Chromium
	// reuses the stale CSSStyleSheet for identical text (wrong cascade order)
	// or keeps a sheet inserted during loading inert. Fresh unique text always
	// produces a new active sheet appended after every existing stylesheet.
	existing?.remove();
	const style = doc.createElement('style');
	style.id = 'stlt-klass-theme';
	style.textContent = `/* stlt:${++styleCounter} */\n${klassCss}`;
	doc.documentElement.appendChild(style);
	watchStyleOrder(doc);
	if (klassState && klassState.glass === false) clearForcedInlineStyles(doc);
}

/** Re-apply after Steam/Millennium adds a stylesheet later (e.g. QuickCSS). */
function watchStyleOrder(doc: Document) {
	const root = doc.documentElement;
	const view = doc.defaultView as AnyWindow | null;
	if (!root || !view?.MutationObserver) return;
	const previous = styleOrderObservers.get(doc);
	if (previous?.root === root) return;
	previous?.observer.disconnect();
	const observer = new view.MutationObserver((records: MutationRecord[]) => {
		let externalStyle = false;
		for (const record of records) {
			for (const node of Array.from(record.addedNodes)) {
				if (node.nodeType !== 1) continue;
				const element = node as HTMLElement;
				if (element.id === 'stlt-klass-theme') continue;
				if (element.tagName === 'STYLE' || (element.tagName === 'LINK' && (element as HTMLLinkElement).rel === 'stylesheet')) {
					externalStyle = true;
				}
			}
		}
		if (!externalStyle) return;
		try {
			applyKlassDocument(doc);
		} catch {
			/* a window may have gone away */
		}
	});
	observer.observe(root, { childList: true, subtree: true });
	styleOrderObservers.set(doc, { root, observer });
}


function registerDocument(doc: Document) {
	if (!doc) return;
	if (trackedDocuments.has(doc)) {
		applyKlassDocument(doc);
		return;
	}
	trackedDocuments.add(doc);
	applyKlassDocument(doc);
	styleDocument(doc);
}

function trackWindow(win: AnyWindow | null | undefined) {
	if (!win || trackedWindows.has(win)) return;
	trackedWindows.add(win);
	let attempts = 0;
	const attach = () => {
		if (attempts++ > 12) return;
		try {
			const doc = win.document;
			if (doc && doc.documentElement) {
				registerDocument(doc);
				if (doc.readyState === 'loading') {
					doc.addEventListener('DOMContentLoaded', () => registerDocument(doc), { once: true });
				}
			}
		} catch {
			/* cross-origin or not ready yet */
		}
		win.setTimeout(attach, attempts < 5 ? 250 : 1000);
	};
	attach();
}

function applyKlassThemeToAll() {
	for (const doc of trackedDocuments) {
		try {
			applyKlassDocument(doc);
		} catch {
			/* a window may have gone away */
		}
	}
}

function rewriteCreateFlags(url: unknown, name: unknown): unknown {
	if (typeof url !== 'string' || url.length === 0) return url;
	if (!/[?&]createflags=/.test(url)) return url;
	if (name && SKIP_WINDOW_NAME.test(String(name))) return url;

	return url.replace(/([?&]createflags=)(\d+)/, (_match, prefix, value) =>
		prefix + ((Number.parseInt(value, 10) | WANT_FLAGS) >>> 0),
	);
}

/** Install the createflags hook into a window object (same-origin windows only). */
function hookWindow(targetWindow: AnyWindow) {
	try {
		if (!targetWindow || targetWindow.__stltOpenHookedBy === hookToken) return;
		const nativeOpen = targetWindow.open;
		if (typeof nativeOpen !== 'function') return;

		const wrapped = function stltOpen(url?: string, name?: string, features?: string) {
			let target: any = url;
			try {
				target = rewriteCreateFlags(url, name);
			} catch (error) {
				console.warn('[STLT] createflags rewrite failed:', error);
			}
			const opened = nativeOpen.call(targetWindow, target, name, features);
			if (opened) {
				hookWindow(opened as AnyWindow);
				trackWindow(opened as AnyWindow);
			}
			return opened;
		};
		wrapped.__stltPatched = true;

		targetWindow.open = wrapped as typeof targetWindow.open;
		targetWindow.__stltOpenHookedBy = hookToken;
		targetWindow.__stltOpenHooked = true;
		trackWindow(targetWindow);
	} catch (error) {
		console.warn('[STLT] could not hook window.open:', error);
	}
}

/* -------------------------------------------------------------------------- *
 * Surface styling.
 *
 * Window surfaces are identified by role — the large opaque background layers —
 * instead of Steam's hashed CSS-module class names, so a client update degrades
 * to "no change" rather than to wrong colours.
 *
 * Styling is deliberately cheap: `getComputedStyle` over a whole menu on every
 * mutation is what makes menus stutter, so elements are styled once and
 * remembered, and menu documents are only scanned a fixed number of times.
 * -------------------------------------------------------------------------- */

const styledDocuments = new WeakSet<Document>();

function styleDocument(doc: Document) {
	if (!doc || !doc.documentElement || styledDocuments.has(doc)) return;
	// Klass opaque mode paints the whole surface itself. Keep the old inline
	// transparency shaping for Glass mode and for the no-Klass fallback.
	if (klassState !== null && klassState.glass === false) return;

	try {
		const win = doc.defaultView as AnyWindow | null;
		if (!win) return;

		const htmlClasses = doc.documentElement.className || '';
		const bodyClasses = doc.body?.className || '';
		const isMenu = MENU_WINDOW.test(htmlClasses) || MENU_WINDOW.test(bodyClasses);
		const isDialog = DIALOG_WINDOW.test(htmlClasses) || DIALOG_WINDOW.test(bodyClasses);
		if (!isMenu && !isDialog) return;

		styledDocuments.add(doc);

		const parseColor = (element: Element): [string, string, string, number] | null => {
			const match = win
				.getComputedStyle(element)
				.backgroundColor.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/);
			if (!match) return null;
			const [, r, g, b, alpha = '1'] = match;
			return [r, g, b, Number(alpha)];
		};

		const isBig = (element: Element) => {
			const rect = element.getBoundingClientRect();
			return rect.width * rect.height >= win.innerWidth * win.innerHeight * 0.25;
		};

		const styleMenuSurface = (element: Element) => {
			if (!MENU_MIN_ALPHA || !isBig(element)) return;
			const color = parseColor(element);
			if (!color) return;
			const [r, g, b, alpha] = color;
			if (alpha >= MENU_MIN_ALPHA) return;
			forceBackground(element as HTMLElement, `rgba(${r}, ${g}, ${b}, ${MENU_MIN_ALPHA})`);
		};

		const styleDialogSurface = (element: Element) => {
			if (!isBig(element)) return;
			const color = parseColor(element);
			if (!color) return;
			const [r, g, b, alpha] = color;
			if (alpha < 1) return; // already translucent
			forceBackground(element as HTMLElement, `rgba(${r}, ${g}, ${b}, 0.2)`);
		};

		const pass = (firstPass: boolean) => {
			if (doc !== (win.document ?? null)) return;
			// A mode switch to opaque must stop late timers/observers from
			// re-applying inline transparency over Klass's opaque CSS.
			if (klassState !== null && klassState.glass === false) return;

			if (firstPass && isDialog) {
				for (const element of [doc.documentElement, doc.body]) {
					forceBackground(element as HTMLElement | null, 'transparent');
				}
			}

			for (const element of Array.from(doc.querySelectorAll('body *, html, body'))) {
				const node = element as HTMLElement & { __stltDone?: boolean };
				if (node.__stltDone) continue;
				node.__stltDone = true;
				if (isMenu) styleMenuSurface(element);
				else styleDialogSurface(element);
			}
		};

		const firstPass = () => pass(true);
		if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', firstPass, { once: true });
		else firstPass();

		/* Menus repaint on hover; re-scanning on every mutation made them stutter. */
		for (const delay of [400, 1200, 2500]) win.setTimeout(() => pass(false), delay);

		/* Dialogs mount late and re-render; watch them, but debounced. */
		if (isDialog) {
			let queued = false;
			const root = doc.body || doc.documentElement;
			if (root) {
				new win.MutationObserver(() => {
					if (queued) return;
					queued = true;
					win.setTimeout(() => {
						queued = false;
						pass(false);
					}, 150);
				}).observe(root, { subtree: true, childList: true });
			}
		}
	} catch (error) {
		console.warn('[STLT] surface styling failed:', error);
	}
}

/* -------------------------------------------------------------------------- */

function handlePopup(popup: any) {
	if (!popup) return;
	if (!popup.window) {
		/* Some popups exist before their window object does. */
		setTimeout(() => handlePopup(popup), 300);
		return;
	}
	hookWindow(popup.window as AnyWindow);
	trackWindow(popup.window as AnyWindow);
	if (popup.window.document) registerDocument(popup.window.document);
}

/* 1. This context creates the main window at startup. */
hookWindow(window as AnyWindow);

/* 2. Adopt the windows Steam already created, and 3. every future one. */
try {
	const popupManager = typeof g_PopupManager !== 'undefined' ? g_PopupManager : (window as AnyWindow).opener?.g_PopupManager;
	if (popupManager) {
		const existing = popupManager.GetPopups?.();
		if (existing) for (const popup of Array.from(existing) as any[]) handlePopup(popup);

		popupManager.AddPopupCreatedCallback?.((popup: any) => handlePopup(popup));
	} else {
		console.warn('[STLT] popup manager unavailable; only this context is hooked');
	}
} catch (error) {
	console.warn('[STLT] popup manager hook failed:', error);
}

function resetFallbackStyling() {
	// Leaving opaque mode: clear the one-pass markers so the inline patch can
	// run again on documents that were registered while Klass owned them.
	for (const doc of trackedDocuments) {
		if (!doc || !doc.documentElement) continue;
		styledDocuments.delete(doc);
		for (const element of Array.from(doc.querySelectorAll('*'))) {
			const node = element as HTMLElement & { __stltDone?: boolean };
			delete node.__stltDone;
		}
	}
}

function applyKlassThemeState(nextState: KlassState | null, nextCss: string) {
	const wasOpaque = klassState !== null && klassState.glass === false;
	klassState = nextState;
	klassCss = nextCss;
	const nowOpaque = klassState !== null && klassState.glass === false;

	if (nowOpaque) {
		clearForcedInlineStyles();
	} else if (wasOpaque) {
		resetFallbackStyling();
	}

	applyKlassThemeToAll();

	if (!nowOpaque) {
		for (const doc of trackedDocuments) {
			try {
				styleDocument(doc);
			} catch {
				/* a window may have gone away */
			}
		}
	}
}

async function pollKlassTheme() {
	let ok = true;
	try {
		// @ts-ignore generated by starlight
		const rawState = await backend.klass_theme_json();
		// @ts-ignore generated by starlight
		const rawCss = await backend.klass_theme_css();
		let nextState: KlassState | null = null;
		if (rawState && typeof rawState === 'object') {
			// Millennium's FFI layer parses JSON-looking string returns into
			// objects before they reach the frontend.
			nextState = rawState as KlassState;
		} else if (rawState && String(rawState).trim()) {
			try {
				const parsed = JSON.parse(String(rawState));
				if (parsed && typeof parsed === 'object') nextState = parsed as KlassState;
			} catch {
				nextState = null;
			}
		}
		const nextCss = rawCss ? String(rawCss) : '';
		const stateChanged = JSON.stringify(nextState) !== JSON.stringify(klassState);
		const cssChanged = nextCss !== klassCss;
		if (stateChanged || cssChanged) applyKlassThemeState(nextState, nextCss);
	} catch {
		// Backend not ready yet (or a live plugin restart is in progress).
		// Keep the previous theme and retry less aggressively so the Steam
		// console is not flooded with rejected FFI calls.
		ok = false;
	}
	window.setTimeout(() => {
		void pollKlassTheme();
	}, ok ? 500 : 3000);
}

void pollKlassTheme();

console.log('[STLT] runtime transparency hook installed');

export default function steamLinuxTransparency() {
	return {};
}
